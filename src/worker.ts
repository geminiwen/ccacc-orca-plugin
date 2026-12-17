// The plugin's worker: lists ccacc accounts for the panel and runs the switch.
import type { OrcaWorkerApi } from 'orca/worker'
import { accessSync, constants, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ClearAnswer, FocusAnswer, ListAnswer, SwitchAnswer, SwitchResult, SwitchState } from './protocol.ts'
import { childPath, expandHome, runProcess } from './run.ts'
import { liveLock } from './lock.ts'
import { listAccounts, lockHeldMessage, performSwitch, summarize } from './switch.ts'
import { listWorkingAgents } from './working.ts'
import { orcaAppPaths, orcaBridge } from './chat.ts'

export const DEFAULT_CCACC_PATH = '~/.local/bin/ccacc'
export const DEFAULT_HANDOFF_DIR = '/tmp/ccacc-handoff'

const ORCA_CLIS = ['/Applications/Orca.app/Contents/Resources/bin/orca', '/usr/local/bin/orca']

/** The configured orca CLI, else the one inside the app running this worker, else an installed one. */
export function resolveOrcaPath(configured: string, execPath: string = process.execPath): string {
  if (configured.trim()) return expandHome(configured.trim())
  const index = execPath.indexOf('.app/Contents/')
  if (index !== -1) {
    const own = `${execPath.slice(0, index)}.app/Contents/Resources/bin/orca`
    if (existsSync(own)) return own
  }
  return ORCA_CLIS.find((path) => existsSync(path)) ?? 'orca'
}

/**
 * Whether the ccacc setting names something the runner can start: a path that exists, or a bare
 * command name found on the PATH the runner gives its children.
 */
export function commandExists(command: string, path: string = childPath()): boolean {
  if (command.includes('/')) return existsSync(command)
  return path.split(':').some((dir) => {
    if (!dir) return false
    try {
      accessSync(join(dir, command), constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

/** Claude Code's config folder, as Claude Code finds it: CLAUDE_CONFIG_DIR, else ~/.claude. */
export function claudePaths(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): { dir: string; json: string } {
  const configured = env.CLAUDE_CONFIG_DIR?.trim()
  if (configured) return { dir: configured, json: join(configured, '.claude.json') }
  return { dir: join(home, '.claude'), json: join(home, '.claude.json') }
}

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

/** Where the worker keeps the switch state, so a restarted worker (or a reopened panel) knows it. */
export const STATE_KEY = 'switchState'

interface StoredState {
  running: boolean
  account: string
  startedAt: number
  result: SwitchResult | null
}

function isStoredState(value: unknown): value is StoredState {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as StoredState).running === 'boolean' &&
    typeof (value as StoredState).account === 'string' &&
    typeof (value as StoredState).startedAt === 'number'
  )
}

/** The result recorded for a switch whose worker stopped before it finished. */
export function interruptedResult(stored: StoredState, now = Date.now()): SwitchResult {
  return {
    ok: false,
    account: stored.account,
    error:
      '上一次切换没有正常结束：插件进程在切换途中退出了。请先确认当前登录的是哪个账号（ccacc list）、哪些 Claude 会话还开着，再决定要不要重试。',
    opened: 0,
    failures: [],
    leftOpen: [],
    finishedAt: now
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  // The running switch lives in this process: a worker that restarts has none, whatever storage says.
  let running: { job: Promise<SwitchResult>; account: string; startedAt: number; step: string } | null = null

  const settings = async () => {
    const all = (await orca.settings.get()) as Record<string, unknown>
    return {
      ccaccPath: expandHome(text(all.ccaccPath, DEFAULT_CCACC_PATH)),
      orcaPath: resolveOrcaPath(text(all.orcaPath, '')),
      handoffDir: expandHome(text(all.handoffDir, DEFAULT_HANDOFF_DIR))
    }
  }
  /** Beside the handoff folder, shared by every worker process (see lock.ts). */
  const lockPathFor = (handoffDir: string) => `${handoffDir.replace(/\/+$/, '')}.lock`
  const heldBySomeoneElse = async () => (running ? null : liveLock(lockPathFor((await settings()).handoffDir)))

  const save = async (state: StoredState): Promise<void> => {
    try {
      await orca.storage.set(STATE_KEY, state as unknown as Parameters<typeof orca.storage.set>[1])
    } catch (error) {
      orca.log(`saving the switch state failed: ${(error as Error).message}`)
    }
  }

  /** The stored state; a record still marked running without a switch in this process was cut short. */
  const currentState = async (): Promise<SwitchState> => {
    if (running) {
      return { running: true, account: running.account, startedAt: running.startedAt, step: running.step, result: null }
    }
    // A switch another worker process started (this one restarted since) still runs while its lock lives.
    const holder = await heldBySomeoneElse()
    if (holder) {
      return {
        running: true,
        account: holder.account || null,
        startedAt: holder.startedAt,
        step: '上一个插件进程启动的切换还在进行',
        result: null
      }
    }
    let stored: unknown = null
    try {
      stored = await orca.storage.get(STATE_KEY)
    } catch {
      stored = null
    }
    if (!isStoredState(stored)) return { running: false, account: null, startedAt: null, step: null, result: null }
    if (stored.running && !running) {
      const result = interruptedResult(stored)
      await save({ ...stored, running: false, result })
      return { running: false, account: stored.account, startedAt: stored.startedAt, step: null, result }
    }
    return { running: false, account: stored.account, startedAt: stored.startedAt, step: null, result: stored.result }
  }

  orca.panels.handle('ccacc.list', async (): Promise<ListAnswer> => {
    const busy = running !== null || (await heldBySomeoneElse().catch(() => null)) !== null
    try {
      const { ccaccPath } = await settings()
      if (!commandExists(ccaccPath)) {
        return {
          ok: false,
          missing: true,
          error: `在 ${ccaccPath} 没有找到 ccacc。请先安装 ccacc 1.3.3 或更新版本（https://github.com/geminiwen/ccacc），装在别处的话在插件设置里改「ccacc 路径」。`,
          busy
        }
      }
      const listed = await listAccounts(runProcess, ccaccPath)
      return { ok: true, active: listed.active, accounts: listed.accounts, busy }
    } catch (error) {
      return { ok: false, error: (error as Error).message, busy }
    }
  })

  orca.panels.handle('ccacc.state', () => currentState())

  orca.panels.handle('ccacc.clear', async (): Promise<ClearAnswer> => {
    if (running || (await heldBySomeoneElse())) return { ok: false, reason: '切换还在进行，结束后才能清除' }
    let stored: unknown = null
    try {
      stored = await orca.storage.get(STATE_KEY)
    } catch {
      stored = null
    }
    // Checked again after the awaits: a switch that started meanwhile keeps its record.
    if (running) return { ok: false, reason: '切换还在进行，结束后才能清除' }
    if (isStoredState(stored)) await save({ running: false, account: stored.account, startedAt: stored.startedAt, result: null })
    return { ok: true }
  })

  const host = orca.host as unknown as { call(method: string, params?: unknown): Promise<unknown> }

  orca.panels.handle('ccacc.working', () => listWorkingAgents(host))

  orca.panels.handle('ccacc.focus', async ({ workspaceId, terminalId }): Promise<FocusAnswer> => {
    const hasWorkspace = typeof workspaceId === 'string' && workspaceId !== ''
    if (typeof terminalId === 'string' && terminalId) {
      try {
        const answer = (await host.call('terminal.focus', { terminalId })) as { focused?: boolean } | null
        if (answer?.focused === false) return { ok: false, reason: '没能跳到它的终端，Orca 没有切过去，请再按一次或手动打开' }
        return { ok: true }
      } catch (error) {
        // The terminal is gone (closed since the list was read, or a chat whose status still names
        // an old terminal): open its workspace instead, as for a chat.
        if (!hasWorkspace) return { ok: false, reason: `没能跳到它的终端：${(error as Error).message}` }
      }
    } else if (!hasWorkspace) {
      return { ok: false, reason: '不知道它在哪个工作区' }
    }
    try {
      await host.call('workspace.open', { workspaceId })
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: `没能打开它所在的工作区：${(error as Error).message}` }
    }
  })

  orca.panels.handle('ccacc.switch', async ({ name, force, inherit }): Promise<SwitchAnswer> => {
    if (typeof name !== 'string' || !name) return { started: false, reason: '没有选账号' }
    if (running) return { started: false, reason: '已经有一次切换在进行' }
    // Checked now, not from what the panel last showed: a switch would interrupt these agents, so
    // it goes ahead only when the person has seen them and pressed again (force).
    // A workspace that could not be read counts as unknown, never as idle.
    if (force !== true) {
      const working = await listWorkingAgents(host)
      if (working.agents.length > 0 || working.unchecked.length > 0) {
        const parts = []
        if (working.agents.length > 0) parts.push(`有 ${working.agents.length} 个 Claude 正在工作，切换会打断它们`)
        if (working.unchecked.length > 0) parts.push(`读不到这些工作区的 agent 列表：${working.unchecked.join('、')}`)
        return { started: false, reason: parts.join('；'), working }
      }
    }
    const config = await settings()
    // Checked after the last await, so two quick presses never start two switches.
    if (running) return { started: false, reason: '已经有一次切换在进行' }
    const holder = await liveLock(lockPathFor(config.handoffDir))
    // Checked again after that await: performSwitch takes the lock itself, atomically.
    if (running) return { started: false, reason: '已经有一次切换在进行' }
    if (holder) return { started: false, reason: lockHeldMessage(holder) }
    const claude = claudePaths()
    const startedAt = Date.now()
    const current = { job: null as unknown as Promise<SwitchResult>, account: name, startedAt, step: '准备切换' }
    running = current
    const saved = save({ running: true, account: name, startedAt, result: null })
    current.job = performSwitch(
      {
        host,
        run: runProcess,
        ccaccPath: config.ccaccPath,
        orcaPath: config.orcaPath,
        handoffDir: config.handoffDir,
        claudeDir: claude.dir,
        claudeJsonPath: claude.json,
        lockPath: lockPathFor(config.handoffDir),
        // CCACC_ORCA_EXEC: tests point it at an app that is not there, so no real Orca is touched.
        chats: orcaBridge(runProcess, orcaAppPaths(process.env.CCACC_ORCA_EXEC || process.execPath)),
        progress: (step) => {
          current.step = step
          orca.panels.post('ccacc.switch.progress', { step })
        },
        log: (message) => orca.log(message)
      },
      name,
      { inherit: inherit !== false }
    ).catch(
      (error: unknown): SwitchResult => ({
        ok: false,
        account: name,
        inherited: inherit !== false,
        error: `切换中途出错：${(error as Error).message}`,
        opened: 0,
        failures: [],
        leftOpen: [],
        finishedAt: Date.now()
      })
    )
    // Orca stops a worker that is quiet for 5 minutes; a post counts as activity, and ccacc use
    // can take a while, so repeat the current step every minute until the switch ends.
    const heartbeat = setInterval(() => orca.panels.post('ccacc.switch.progress', { step: current.step }), 60_000)
    // Not tied to the request's signal: the switch always runs to the end, and reports by post.
    void current.job.then(async (result) => {
      clearInterval(heartbeat)
      await saved
      await save({ running: false, account: name, startedAt, result })
      running = null
      orca.panels.post('ccacc.switch.finished', result)
      try {
        await orca.host.call('notifications.show', {
          title: result.ok ? 'Claude 账号已切换' : 'Claude 账号切换失败',
          body: summarize(result)
        })
      } catch (error) {
        orca.log(`notification failed: ${(error as Error).message}`)
      }
    })
    return { started: true }
  })
}
