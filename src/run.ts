// Child processes for the worker: ccacc and the orca CLI. No shell, stdin ignored.
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'

export interface RunResult {
  code: number | null
  stdout: string
  stderr: string
  /** Set when the process could not start or was stopped for taking too long. */
  failure?: string
}

export interface RunOptions {
  /**
   * How long a read-only command may run before its whole process group is stopped (default 60 s).
   * `null`: no limit, never killed. `ccacc use` runs this way: it is a Bash script with
   * subshells, and stopping it midway could leave the login half switched.
   */
  timeoutMs?: number | null
  /** Called with the child's pid as soon as it starts. */
  onSpawn?: (pid: number) => void
  /** After a timeout's SIGTERM to the process group, how long to wait before SIGKILL. Default 10 s. */
  killGraceMs?: number
  /** Extra environment for the child, on top of childEnv(). */
  env?: NodeJS.ProcessEnv
}

export type Runner = (command: string, args: readonly string[], options?: RunOptions) => Promise<RunResult>

const MAX_OUTPUT = 4 * 1024 * 1024

/** A fixed PATH: Orca's worker may start with a minimal one, and ccacc calls jq, security, pkill. */
export function childPath(home: string = homedir()): string {
  return [`${home}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':')
}

export function childEnv(home: string = homedir()): NodeJS.ProcessEnv {
  return { ...process.env, HOME: process.env.HOME ?? home, PATH: childPath(home), NO_COLOR: '1' }
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI, '')
}

/** `~/x` → the home directory. */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === '~') return home
  return path.startsWith('~/') ? `${home}${path.slice(1)}` : path
}

export const runProcess: Runner = (command, args, options = {}) => {
  const timeoutMs = options.timeoutMs === undefined ? 60_000 : options.timeoutMs
  return new Promise<RunResult>((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (result: RunResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      resolve(result)
    }
    let child: ReturnType<typeof spawn>
    try {
      // A command that may be stopped gets its own process group, so the stop reaches its
      // children too (a Bash script's subshells), not only the script itself.
      child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...childEnv(), ...options.env }, detached: timeoutMs !== null })
    } catch (error) {
      resolve({ code: null, stdout, stderr, failure: `无法运行 ${command}：${(error as Error).message}` })
      return
    }
    const pid = child.pid
    if (pid !== undefined) options.onSpawn?.(pid)
    let timedOut = false
    const timeoutFailure = () => `${command} 超过 ${Math.max(1, Math.round((timeoutMs ?? 0) / 1000))} 秒没有结束，已被停止`
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        if (pid !== undefined) process.kill(-pid, signal)
      } catch {
        // the group is already gone
      }
    }
    if (timeoutMs !== null) {
      timer = setTimeout(() => {
        timedOut = true
        killGroup('SIGTERM')
        killTimer = setTimeout(() => killGroup('SIGKILL'), options.killGraceMs ?? 10_000)
      }, timeoutMs)
    }
    child.on('exit', (code) => {
      // After a stop, end once the command itself is gone; output pipes may linger in a grandchild.
      if (timedOut) {
        // Whatever of the group survived SIGTERM goes too.
        killGroup('SIGKILL')
        finish({ code, stdout, stderr, failure: timeoutFailure() })
      }
    })
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk
    })
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk
    })
    child.on('error', (error) => finish({ code: null, stdout, stderr, failure: `无法运行 ${command}：${error.message}` }))
    child.on('close', (code) => finish(timedOut ? { code, stdout, stderr, failure: timeoutFailure() } : { code, stdout, stderr }))
  })
}

/** The short reason a failed run gives: its stderr (ANSI stripped), else stdout, else the exit code. */
export function failureText(result: RunResult): string {
  if (result.failure) return result.failure
  const text = stripAnsi(result.stderr).trim() || stripAnsi(result.stdout).trim()
  const lastLines = text.split('\n').slice(-6).join('\n').slice(0, 600)
  return lastLines || `退出码 ${result.code}`
}
