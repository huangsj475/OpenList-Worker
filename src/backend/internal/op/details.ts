// 存储容量（mount_details）最小实现，对齐 Go 版 model.StorageDetails。
// 仅对实现了 getDetails() 的驱动返回容量；结果在实例内存中短缓存，避免频繁打上游 API。

export interface MountDetails {
  total_space: number
  used_space: number
}

const DETAILS_TTL_MS = 60_000
const DETAILS_TIMEOUT_MS = 4_000
const detailsCache = new Map<
  string,
  { at: number; value: MountDetails | null }
>()
const detailsInflight = new Map<string, Promise<MountDetails | null>>()

export function normalizeMountDetails(raw: any): MountDetails | null {
  if (!raw || typeof raw !== "object") return null
  const total = Number(raw.total_space ?? raw.totalSpace ?? raw.total ?? 0) || 0
  const used = Number(raw.used_space ?? raw.usedSpace ?? raw.used ?? 0) || 0
  if (!(total > 0)) return null
  return { total_space: total, used_space: Math.max(0, used) }
}

export async function getMountDetails(
  storage: any,
  opts?: { refresh?: boolean },
): Promise<MountDetails | null> {
  if (!storage || storage.disabled) return null
  const key = `${storage.id ?? ""}|${storage.mount_path ?? ""}`
  const hit = detailsCache.get(key)
  if (!opts?.refresh && hit && Date.now() - hit.at < DETAILS_TTL_MS) {
    return hit.value
  }
  const running = detailsInflight.get(key)
  if (running) return running
  const task = (async (): Promise<MountDetails | null> => {
    let value: MountDetails | null = null
    try {
      const { getDriver } = await import("./storage")
      const driver: any = await getDriver(storage.driver, storage)
      if (driver && typeof driver.getDetails === "function") {
        const raw: any = await Promise.race([
          Promise.resolve().then(() => driver.getDetails()),
          new Promise((resolve) =>
            setTimeout(() => resolve(null), DETAILS_TIMEOUT_MS),
          ),
        ])
        value = normalizeMountDetails(raw)
      }
    } catch {
      value = null
    } finally {
      detailsCache.set(key, { at: Date.now(), value })
      detailsInflight.delete(key)
    }
    return value
  })()
  detailsInflight.set(key, task)
  return task
}

export async function getMountDetailsByPath(
  path: string,
): Promise<MountDetails | null> {
  try {
    const { resolvePath } = await import("../model/db")
    const resolved: any = await resolvePath(path)
    if (!resolved || !resolved.storage) return null
    return await getMountDetails(resolved.storage)
  } catch {
    return null
  }
}

function settingFlag(settings: any, key: string): boolean {
  const item = (settings || []).find((s: any) => s && s.key === key)
  return String(item?.value ?? "").toLowerCase() === "true"
}

/** 给「列出目录」结果里的挂载点子目录附加 mount_details（对齐 Go GetStorageVirtualFilesWithDetailsByPath） */
export async function attachMountDetailsToChildren(
  items: any[],
  storages: any[],
  listedPath: string,
  db?: any,
): Promise<void> {
  if (!items || items.length === 0 || !storages || storages.length === 0) return
  if (db && settingFlag(db.settings, "hide_storage_details")) return
  const prefix = listedPath === "/" ? "/" : listedPath + "/"
  const matched: Array<{ item: any; storage: any }> = []
  for (const s of storages) {
    if (!s || s.disabled) continue
    const mount =
      "/" + String(s.mount_path || "").split("/").filter(Boolean).join("/")
    if (!mount.startsWith(prefix)) continue
    const name = mount.slice(prefix.length).split("/").filter(Boolean)[0]
    if (!name || prefix + name !== mount) continue
    const item = items.find((i: any) => i && i.name === name && i.is_dir)
    if (item) matched.push({ item, storage: s })
  }
  if (matched.length === 0) return
  await Promise.all(
    matched.map(async ({ item, storage }) => {
      const d = await getMountDetails(storage)
      if (d) item.mount_details = d
    }),
  )
}

/** 管理后台存储列表/详情：附加 mount_details（对齐 Go makeStorageResp） */
export async function withManageDetails(
  db: any,
  storages: any[],
): Promise<any[]> {
  if (!storages || storages.length === 0) return storages || []
  if (settingFlag(db?.settings, "hide_storage_details_in_manage_page")) {
    return storages
  }
  const copies = storages.map((s: any) => ({ ...s }))
  await Promise.all(
    copies.map(async (s: any) => {
      const d = await getMountDetails(s)
      if (d) s.mount_details = d
    }),
  )
  return copies
}
