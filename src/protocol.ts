// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.

/** One account `ccacc list --json` reports. Times are Unix seconds; any field but name/active may be null. */
export interface Account {
  name: string
  email: string | null
  plan: string | null
  weeklyResetAt: number | null
  loginExpiresAt: number | null
  active: boolean
}

export type ListAnswer =
  | { ok: true; active: string | null; accounts: Account[]; busy: boolean }
  | { ok: false; error: string; busy: boolean }

/** A session the switch could not hand over, or an old tab left for the person to close. */
export interface SessionNote {
  title: string
  workspace: string
  reason: string
}

export interface SwitchResult {
  ok: boolean
  /** The account switched to (on success) or asked for. */
  account: string
  /** Set when ccacc itself failed: nothing was opened. */
  error?: string
  opened: number
  failures: SessionNote[]
  leftOpen: SessionNote[]
  finishedAt: number
}

export type SwitchAnswer = { started: true } | { started: false; reason: string }

/** Whether a switch is running now, and the last one's outcome. */
export interface SwitchState {
  running: boolean
  account: string | null
  startedAt: number | null
  step: string | null
  result: SwitchResult | null
}

declare module 'orca' {
  interface PluginRequests {
    /** Accounts from `ccacc list --json`. */
    'ccacc.list': { output: ListAnswer }
    /** Starts the switch; the outcome arrives as `ccacc.switch.finished`. */
    'ccacc.switch': { input: { name: string }; output: SwitchAnswer }
    /** Whether a switch runs now and the last one's outcome, for a panel opened (or reopened) later. */
    'ccacc.state': { output: SwitchState }
  }
  interface PluginPanelEvents {
    /** What the running switch is doing now. */
    'ccacc.switch.progress': { step: string }
    'ccacc.switch.finished': SwitchResult
  }
}
