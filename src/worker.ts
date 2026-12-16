// The plugin's worker: lists ccacc accounts for the panel and runs the switch.
import type { OrcaWorkerApi } from 'orca/worker'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ListAnswer, SwitchAnswer, SwitchResult } from './protocol.ts'
import { expandHome, runProcess } from './run.ts'
import { listAccounts, performSwitch, summarize } from './switch.ts'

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

/** Claude Code's config folder, as Claude Code finds it: CLAUDE_CONFIG_DIR, else ~/.claude. */
export function claudePaths(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): { dir: string; json: string } {
  const configured = env.CLAUDE_CONFIG_DIR?.trim()
  if (configured) return { dir: configured, json: join(configured, '.claude.json') }
  return { dir: join(home, '.claude'), json: join(home, '.claude.json') }
}

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

export default function activate(orca: OrcaWorkerApi): void {
  let running: Promise<SwitchResult> | null = null
  let last: SwitchResult | null = null

  const settings = async () => {
    const all = (await orca.settings.get()) as Record<string, unknown>
    return {
      ccaccPath: expandHome(text(all.ccaccPath, DEFAULT_CCACC_PATH)),
      orcaPath: resolveOrcaPath(text(all.orcaPath, '')),
      handoffDir: expandHome(text(all.handoffDir, DEFAULT_HANDOFF_DIR))
    }
  }

  orca.panels.handle('ccacc.list', async (): Promise<ListAnswer> => {
    const busy = running !== null
    try {
      const { ccaccPath } = await settings()
      const listed = await listAccounts(runProcess, ccaccPath)
      return { ok: true, active: listed.active, accounts: listed.accounts, busy }
    } catch (error) {
      return { ok: false, error: (error as Error).message, busy }
    }
  })

  orca.panels.handle('ccacc.lastResult', async () => last)

  orca.panels.handle('ccacc.switch', async ({ name }): Promise<SwitchAnswer> => {
    if (typeof name !== 'string' || !name) return { started: false, reason: '没有选账号' }
    let currentStep = '准备切换'
    const config = await settings()
    // Checked after the last await, so two quick presses never start two switches.
    if (running) return { started: false, reason: '已经有一次切换在进行' }
    const claude = claudePaths()
    const job = performSwitch(
      {
        host: orca.host as unknown as { call(method: string, params?: unknown): Promise<unknown> },
        run: runProcess,
        ccaccPath: config.ccaccPath,
        orcaPath: config.orcaPath,
        handoffDir: config.handoffDir,
        claudeDir: claude.dir,
        claudeJsonPath: claude.json,
        progress: (step) => {
          currentStep = step
          orca.panels.post('ccacc.switch.progress', { step })
        },
        log: (message) => orca.log(message)
      },
      name
    ).catch(
      (error: unknown): SwitchResult => ({
        ok: false,
        account: name,
        error: `切换中途出错：${(error as Error).message}`,
        opened: 0,
        failures: [],
        leftOpen: [],
        finishedAt: Date.now()
      })
    )
    running = job
    // Orca stops a worker that is quiet for 5 minutes; a post counts as activity, and ccacc use
    // can take a while, so repeat the current step every minute until the switch ends.
    const heartbeat = setInterval(() => orca.panels.post('ccacc.switch.progress', { step: currentStep }), 60_000)
    // Not tied to the request's signal: the switch always runs to the end, and reports by post.
    void job.then(async (result) => {
      clearInterval(heartbeat)
      last = result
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
