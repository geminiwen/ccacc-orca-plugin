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

/**
 * A session the switch could not hand over, or an old pane or tab left for the person. `reason`
 * says what happened, `todo` what to do about it.
 */
export interface SessionNote {
  title: string
  workspace: string
  reason: string
  /** What the person should do; missing in results from before 0.1.3. */
  todo?: string
  /** The start of the session id, to tell sessions with the same title apart. */
  id?: string
  /** What Orca or the plugin said, for the plugin log only: never shown to the person. */
  detail?: string
  /** The Orca project its workspace belongs to (0.1.4 on). */
  project?: string | null
  /** Which session and what happened, in one plain line (0.1.4 on), such as 「ccacc 的 main 工作区里，有一个 Claude 终端没有交接」. */
  heading?: string
  /** What it is (「Claude 终端」) and what happened (「没有交接」), for the heading. */
  noun?: string
  event?: string
}

/**
 * What happened to one Orca chat (Claude, kind chat). `sent`: cleared and sent the handoff prompt;
 * the plugin does not watch what follows. `not-sent`: the handoff did not reach it (see `what`), and
 * `todo` says what to do, with `prompt` the text to send.
 */
export interface ChatNote {
  /** Which chat, readable on its own: bot or workspace, title, start of the Orca session id. */
  label: string
  title: string
  workspace: string
  bot: boolean
  orcaSessionId: string
  status: 'sent' | 'not-sent'
  /** What happened, in full sentences. */
  what: string
  /** What the person should do ("不用处理。" when nothing). */
  todo: string
  handoffPath?: string
  /** The prompt to send by hand, when the person has to. */
  prompt?: string
  /** What Orca or the plugin said, for the plugin log only: never shown to the person. */
  detail?: string
}

/** The todo of a note that asks nothing of the person. */
export const NOTHING_TO_DO = '不用处理。'

/** Where a chat goes in the notification and the panel. A result from before 0.1.4 maps by its todo. */
export type ChatGroup = 'sent' | 'not-sent'

export function chatGroup(chat: Pick<ChatNote, 'status' | 'todo'>): ChatGroup {
  if (chat.status === 'sent' || chat.status === 'not-sent') return chat.status
  return chat.todo === NOTHING_TO_DO ? 'sent' : 'not-sent'
}

/** A new terminal session that took over an old one. */
export interface OpenedSession {
  title: string
  workspace: string
  /** The start of the old session id. */
  id: string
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
  /** The new terminal sessions that opened (0.1.4 on): which old session each one took over. */
  openedSessions?: OpenedSession[]
  /** One note per Orca chat handled in place (0.1.3 on). */
  chats?: ChatNote[]
  /** Before 0.1.4: set when chats got new chats instead. */
  chatFallback?: string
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

export type ClearAnswer = { ok: true } | { ok: false; reason: string }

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
    /** Forgets the last switch's outcome, so the panel stops showing it. Refused while a switch runs. */
    'ccacc.clear': { output: ClearAnswer }
  }
  interface PluginPanelEvents {
    /** What the running switch is doing now. */
    'ccacc.switch.progress': { step: string }
    'ccacc.switch.finished': SwitchResult
  }
}
