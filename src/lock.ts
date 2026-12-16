// A lock file shared by every process that may run a switch. Orca stops a plugin worker without
// stopping its children (orca src/main/plugins/workers/parent-process/plugin-host-process.ts), so a
// ccacc started by a worker that has since restarted can still be running. The lock records the
// worker's pid and, once it starts, the ccacc child's pid; it counts as held while any of them lives.
import { mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export interface LockInfo {
  pids: number[]
  account: string
  startedAt: number
}

export interface HeldLock {
  /** Adds a process (the ccacc child) whose life keeps the lock held. */
  addPid(pid: number): Promise<void>
  release(): Promise<void>
}

/** Whether a process with this pid exists (EPERM: it exists but belongs to someone else). */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function parseLock(text: string): LockInfo | null {
  try {
    const value = JSON.parse(text) as Partial<LockInfo>
    if (!Array.isArray(value.pids) || typeof value.account !== 'string' || typeof value.startedAt !== 'number') return null
    return { pids: value.pids.filter((p): p is number => typeof p === 'number'), account: value.account, startedAt: value.startedAt }
  } catch {
    return null
  }
}

// A lock file another process just created may not hold its JSON yet.
const UNWRITTEN_GRACE_MS = 10_000

/** The lock's holder while one of its processes lives; null when there is no lock or it is stale. */
export async function liveLock(path: string): Promise<LockInfo | null> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return null
  }
  const info = parseLock(text)
  if (!info) {
    try {
      const age = Date.now() - (await stat(path)).mtimeMs
      return age < UNWRITTEN_GRACE_MS ? { pids: [], account: '', startedAt: Date.now() } : null
    } catch {
      return null
    }
  }
  return info.pids.some(pidAlive) ? info : null
}

/** Takes the lock (O_EXCL), clearing a stale one; returns the live holder when someone else has it. */
export async function acquireLock(
  path: string,
  account: string,
  pid: number = process.pid
): Promise<{ ok: true; lock: HeldLock } | { ok: false; holder: LockInfo }> {
  await mkdir(dirname(path), { recursive: true })
  const info: LockInfo = { pids: [pid], account, startedAt: Date.now() }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(path, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify(info))
      } finally {
        await handle.close()
      }
      return { ok: true, lock: heldLock(path, info) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const holder = await liveLock(path)
      if (holder) return { ok: false, holder }
      // Every process that held it has ended: the lock is stale.
      await rm(path, { force: true })
    }
  }
  const holder = await liveLock(path)
  return { ok: false, holder: holder ?? { pids: [], account: '', startedAt: Date.now() } }
}

function heldLock(path: string, info: LockInfo): HeldLock {
  const ours = async (): Promise<boolean> => {
    try {
      const current = parseLock(await readFile(path, 'utf8'))
      return current !== null && current.startedAt === info.startedAt && current.pids[0] === info.pids[0]
    } catch {
      return false
    }
  }
  return {
    async addPid(pid) {
      if (!(await ours())) return
      info.pids = [...info.pids, pid]
      await writeFile(path, JSON.stringify(info), { mode: 0o600 })
    },
    async release() {
      if (await ours()) await rm(path, { force: true })
    }
  }
}
