/**
 * Atomic JSON file persistence (`tmp` + `wx` + `rename` + cleanup) and cache directory resolution.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir as osHomedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export async function writeAtomicText(filePath: string, content: string, mode = 0o600): Promise<void> {
  const dir = dirname(filePath)
  const temp = join(dir, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`)
  let ownsTemp = false
  try {
    await mkdir(dir, { recursive: true })
    const handle = await open(temp, 'wx', mode)
    ownsTemp = true
    try {
      await handle.writeFile(content, 'utf8')
    } finally {
      await handle.close()
    }
    await rename(temp, filePath)
    ownsTemp = false
  } finally {
    if (ownsTemp) await unlink(temp).catch(() => undefined)
  }
}

export async function writeAtomicJson(filePath: string, payload: unknown, mode = 0o600): Promise<void> {
  await writeAtomicText(filePath, `${JSON.stringify(payload, null, 2)}\n`, mode)
}

export function resolvePluginCacheDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = osHomedir(),
): string | null {
  const explicit = env.DSH_STARAPI_CACHE_DIR?.trim()
  if (explicit === 'memory') return null
  if (explicit) return explicit
  const profileDir = env.DSH_PROFILE_DIR?.trim()
  if (profileDir) {
    return join(profileDir, '.cache', 'dsh-starapi')
  }
  const dshHome = env.DSH_HOME?.trim() || join(home, '.dsh')
  return join(dshHome, 'cache', 'dsh-starapi')
}

export function writeAtomicJsonSync(filePath: string, payload: unknown, mode = 0o600): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = join(dir, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`)
  const body = `${JSON.stringify(payload, null, 2)}\n`
  try {
    writeFileSync(temp, body, { encoding: 'utf8', mode, flag: 'wx' })
    JSON.parse(readFileSync(temp, 'utf8'))
    renameSync(temp, filePath)
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* preserve original error */ }
    throw error
  }
}

export function readJsonIfExistsSync<T>(filePath: string): T | undefined {
  try {
    const raw = readFileSync(filePath, 'utf8')
    return JSON.parse(raw) as T
  } catch {
    return undefined
  }
}
