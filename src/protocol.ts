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
  | { ok: false; error: string; busy: boolean; /** No ccacc at the configured path: it is not installed. */ missing?: boolean }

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
  /** False when the switch did not carry context over: no handoffs, no new sessions. Missing means true. */
  inherited?: boolean
  /** Set when ccacc itself failed: nothing was opened. */
  error?: string
  opened: number
  failures: SessionNote[]
  leftOpen: SessionNote[]
  finishedAt: number
}

/**
 * A Claude agent in the middle of a turn (`working`, or `blocked` waiting for a person's OK): a
 * switch would interrupt it. `terminalId` is null for an Orca chat tab.
 */
export interface WorkingAgent {
  /** Empty for a bot's chat with no title. */
  title: string
  /** Runs in an Orca bot's chat: `workspace` is then the bot's name. */
  bot: boolean
  /** The Orca project (repository or folder) the workspace belongs to; null when Orca names none. */
  project: string | null
  workspace: string
  workspaceId: string
  terminalId: string | null
  state: 'working' | 'blocked'
}

/**
 * Claude agents mid-turn, and the workspaces whose agents could not be read (so they may hold more).
 * Either one non-empty means a switch needs the person's second press.
 */
export interface WorkingList {
  agents: WorkingAgent[]
  unchecked: string[]
}

/**
 * `working` is set when the switch was refused because Claude agents are still working, or some
 * workspaces could not be checked: pressing again with `force` goes ahead.
 */
export type SwitchAnswer = { started: true } | { started: false; reason: string; working?: WorkingList }

export type FocusAnswer = { ok: true } | { ok: false; reason: string }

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
    /**
     * Starts the switch; the outcome arrives as `ccacc.switch.finished`. Without `force` it refuses
     * while Claude agents are working, and lists them. `inherit: false` skips the handoff.
     */
    'ccacc.switch': { input: { name: string; force?: boolean; /** Hand each session over (default true). */ inherit?: boolean }; output: SwitchAnswer }
    /** Claude agents in local workspaces that are mid-turn now. */
    'ccacc.working': { output: WorkingList }
    /** Shows an agent: focuses its terminal pane, or opens its workspace for a chat. */
    'ccacc.focus': { input: { workspaceId: string; terminalId: string | null }; output: FocusAnswer }
    /** Whether a switch runs now and the last one's outcome, for a panel opened (or reopened) later. */
    'ccacc.state': { output: SwitchState }
  }
  interface PluginPanelEvents {
    /** What the running switch is doing now. */
    'ccacc.switch.progress': { step: string }
    'ccacc.switch.finished': SwitchResult
  }
}
