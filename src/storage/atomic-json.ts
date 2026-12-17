/**
 * Atomic JSON file persistence (`tmp` + `wx` + `rename` + cleanup) and cache directory resolution.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir as osHomedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

function isTransientRenameError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : ''
  return TRANSIENT_FS_CODES.has(code)
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  const delays = [15, 30, 60]
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      if (attempt >= delays.length || !isTransientRenameError(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]))
    }
  }
}

function renameSyncWithRetry(from: string, to: string): void {
  const delays = [10, 25, 50]
  const sab = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : undefined
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      if (attempt >= delays.length || !isTransientRenameError(error)) throw error
      if (sab) Atomics.wait(sab, 0, 0, delays[attempt])
    }
  }
}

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
    await renameWithRetry(temp, filePath)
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
    renameSyncWithRetry(temp, filePath)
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
