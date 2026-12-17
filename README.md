# ccacc-orca-plugin

An [Orca](https://github.com/stablyai/orca) sidebar panel for switching the Claude Code login
saved by [ccacc](https://github.com/geminiwen/ccacc), with each open Claude conversation handed
over to a new session under the new account.

## What it does

The panel ("ccacc 账号切换") shows a picker with every account `ccacc` has saved, labelled
`<name> · <plan>` (the logged-in one starts with `●` and ends in `(当前)`), then, in the same row,
a refresh button, a **继承上下文** checkbox (checked by default) and the **确认切换** button.

Checked, the switch hands every open Claude session over to a new one under the new account, as
described below. Unchecked, it only runs `ccacc use <name> --close-claude`: no handoff files, no
new sessions, and old panes and chat tabs stay as they are; the result says 没有继承上下文.
Under it you see the selected account's email, when its weekly limit resets and when its login
expires, and a warning that switching closes every running Claude process on this Mac, including
ones outside Orca. The button is disabled while a switch runs and when the current account is
selected.

If ccacc is not found at the configured path (a bare name such as `ccacc` is looked up on the PATH
the plugin gives its child processes), the panel says so ("没有安装 ccacc") and points to
ccacc's install page and the ccacc 路径 setting.

### Claude agents still working

A switch closes every Claude process, so a Claude agent in the middle of a turn would be cut off.
The panel lists the Claude agents in local workspaces whose state is `working` or `blocked` (waiting
for you to approve something) in a warning "有 N 个 Claude 正在工作". Each agent is a small card of
labelled rows, the same style as the account details: 项目 (the Orca project, `—` for a workspace
with none), 工作区 (cut to 24 characters), 任务 (the agent's title: a terminal pane's title, or for an
Orca chat tab, which has no terminal, its title in Agent Session History, the start of its first
message; "Claude" when neither is there), and 状态 等待确认 only when it waits
for approval; under it a **查看** button. A Claude chat run by an Orca bot is listed too: its card
says **Bot** with the bot's name in place of 项目 / 工作区, and leaves out 任务 when the chat has no
title. The plugin knows a bot by its home: a folder workspace directly under `~/.orca/bots`, where
Orca keeps every bot. 查看 focuses that agent's terminal pane
(`terminal.focus`); an Orca chat tab has no terminal, so it opens the chat's workspace instead
(`workspace.open`). Agents that are `waiting` or `done` are between turns and are not listed.

The list is loaded when the panel opens, when you press the refresh button, and again whenever Orca
reports an agent status change (`agent.status.changed`, which the panel subscribes to while it is
open; Orca sends it for terminal panes and for chat tabs). When a chat tab is closed, Orca only drops
its row and sends no status change, so it may stay in the list until you refresh.

If Orca cannot list the agents of a workspace (or the workspace list itself), the plugin does not
assume nobody is working there: the warning names the workspaces it could not check, and the switch
also needs the second press. A 查看 that Orca could not carry out (for example it did not move to
the terminal) is shown under the list.

When you press **确认切换**, the worker checks the agents again at that moment. If any Claude is
working, the switch does not start: the panel shows the list and the button turns into
**仍然切换**. Pressing it starts the switch anyway, to the account you were warned about: choosing
another account or refreshing the list asks again from the start. If none is working, the switch
starts at once.

Pressing **确认切换** (or **仍然切换**) runs these steps in order:

0. **Checks that refuse the switch before anything is closed.** The switch does not start when:
   - another switch is still running, in this worker or in one Orca restarted since: a lock file
     beside the handoff folder (`/tmp/ccacc-handoff.lock`) records the worker's and the ccacc
     process's pids, and counts as held while either lives;
   - the logged-in account's email, account id (`accountUuid`) or organization id
     (`organizationUuid`) is unknown. They are read from `~/.claude.json` `oauthAccount`. ccacc's
     backup `~/.claude/accounts/<active>.json` only fills a field the live login lacks, and only when
     the backup's email is the live email (ignoring case); a backup of another email is never used.
     Without all three the handoff files could not be cleaned. The error names what is missing;
   - Orca starts Claude under an Orca-managed account instead of the system default login
     (`orca account list --agent claude --json` names an active account), or that cannot be read.
     ccacc only swaps the system default login, so new sessions would not use the new account;
   - Orca's session list may be incomplete: the workspace list is truncated, `agents.list` fails for
     a local workspace or returns Orca's 50-row cap, or a Claude session that is mid-turn (`working`
     or `blocked`) has no session id yet. Such sessions would be closed by the switch without a
     handoff. The error names the workspace. A stopped Claude session without a session id does not
     hold the switch back: it has nothing running, so closing it loses nothing, and it is not handed
     over.
1. **Snapshot.** The plugin lists every local workspace (`workspace.list`) and its agents
   (`agents.list`), and keeps the Claude sessions that have a session id. Each one is a running
   terminal pane, a sleeping terminal pane or an Orca chat tab (see "How sessions are classified").
   SSH and paired-host workspaces are skipped: ccacc only acts on this Mac. After the handoff files
   are written, the plugin lists the sessions once more, ids only, right before ccacc runs. Every
   session in that list must have a handoff file: one without (new since the last look, or whose
   transcript was missing or unwritable) gets one more try, and the list is checked again (at most
   three checks). If new sessions keep appearing it refuses the switch. A session in the final list
   that still has no handoff is listed as not handed over; one that is gone by then is not
   relaunched.
2. **Handoff files.** For each session it reads the transcript
   `~/.claude/projects/*/<sessionId>.jsonl` and writes a sanitized markdown copy to
   `/tmp/ccacc-handoff/<sessionId>.md` (folder mode 700, file mode 600). This happens before the
   switch, because the switch moves the old account's Claude history into its backup.
3. **Switch.** It runs `ccacc use <name> --close-claude`, which closes every `claude` process,
   swaps the login and moves the history. If that fails, the panel and a notification show the
   error and nothing is opened or closed. A switch always runs to the end once started: the plugin
   never stops `ccacc use`, however long it takes, because stopping it midway could leave the login
   half switched. The panel shows the switch as running and keeps the lock until ccacc exits on its
   own, then reports the result. Only read-only commands (`ccacc list --json`, the `orca` CLI calls)
   have a time limit; past it their whole process group gets SIGTERM, then SIGKILL 10 seconds later.
4. **New sessions.** For every handoff it starts a new Claude session in the same workspace, on
   the same kind of surface (a terminal for terminal panes, a chat for chat tabs), whose first
   prompt is: `Read /tmp/ccacc-handoff/<sessionId>.md — it is the previous context of the work in
   this worktree — then continue from where it left off.` A session counts as handed over only when
   Orca reports the prompt as delivered (`journaled` for a chat, `handed-to-terminal` for a
   terminal); otherwise it is listed as a failure with the prompt to send by hand, and its old pane
   stays open.
5. **Cleanup.** Old running terminal panes whose new session got its prompt are closed. Sleeping
   panes and old chat tabs are left alone (touching them would wake them) and listed in the result
   for you to close. A sleeping pane cannot resume after the switch, because its transcript moved
   with the old account, so close it rather than waking it. Which terminal, workspace and surface a
   session has comes from the last session check before the switch. A pane is closed only if that
   check still shows the session in the terminal it was in when its transcript was read; a session
   that moved to another terminal (or woke up in one) meanwhile keeps every pane open and is listed
   for you to close, because its old terminal handle may run something else by then.
6. **Result.** The worker keeps the switch state in its storage, so a panel opened later, or after
   the worker restarted, shows it; a switch whose worker stopped midway is shown as interrupted
   instead of leaving the panel busy. A notification and the panel show the account switched to, how many new sessions
   opened, the sessions that could not be handed over (with the reason) and the old tabs to close.

Sessions are not resumed: after the switch the old account's history is gone from
`~/.claude/projects`, and resuming would show the old account's identity to the new one.

## Requirements

- Orca 1.4.300 or newer (host API 1.7+).
- ccacc 1.3.3 or newer: the plugin needs `ccacc list --json` and
  `ccacc use <name> --close-claude`, added in ccacc 1.3.3. With an older ccacc the panel shows "ccacc list --json 的输出不是 JSON".
- macOS. The plugin starts `ccacc` and Orca's own `orca` command line as child processes.

## Install

From a clone of this repository:

```sh
orca plugin dev load /path/to/ccacc-orca-plugin --json   # prints the access to approve
orca plugin dev load /path/to/ccacc-orca-plugin --approve <fingerprint> --json
orca plugin open local.ccacc-switcher --panel ccacc-switcher
```

or install it from Git with `orca plugin install https://github.com/geminiwen/ccacc-orca-plugin`.

The plugin asks for: running its own Node worker, `workspace:read` (list workspaces),
`workspace:write` (the 查看 button: focus an agent's terminal pane or open its workspace),
`agent:read` (list their agents and hear their status changes), `history:read` (a chat tab's title
from Agent Session History, read once per session), `notifications:show`,
`settings:own` and `storage:own` (the switch state).

### Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| ccacc 路径 (`ccaccPath`) | `~/.local/bin/ccacc` | Where ccacc is. |
| orca 命令行路径 (`orcaPath`) | empty | The `orca` CLI used to open sessions and close panes; empty means the CLI inside the Orca app running the plugin. |
| 交接文件目录 (`handoffDir`) | `/tmp/ccacc-handoff` | Where handoff files go. |

Child processes get `PATH=~/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`
and `NO_COLOR=1`, and no stdin.

## How sessions are classified

- `agents.list` gives each agent's `terminalId` (the `term_…` handle) and Claude's own `sessionId`.
  A row with a `terminalId` is a **running terminal pane**. Rows without one are either a sleeping
  pane or a chat tab: Orca's plugin projection sets `terminalId` to null whenever no live terminal
  matches the pane.
- To tell those two apart the plugin reads the transcript's most recent `entrypoint`. Orca starts its native
  Claude chats with `CLAUDE_CODE_ENTRYPOINT=orca` (Orca source
  `src/shared/agent-launch/startup/claude-chat-entrypoint.ts`), which Claude Code records on every
  transcript line; terminal panes run the plain CLI and record `cli`. So `orca` means **chat tab**,
  anything else means **sleeping terminal pane**.
- New sessions are started with `orca agent launch --agent claude --worktree <selector>
  --surface chat|terminal --prompt <text> --json`. The worker host's `agent.launch` always opens a
  terminal (it passes `surface: 'terminal'`), so it cannot reopen a chat; the CLI's `--surface`
  can. Old panes are closed with `orca terminal close --terminal <handle>`, because the worker
  host's `terminal.close` only reaches the focused workspace and terminals the plugin opened.

## The handoff file

- It starts with `# previous context` and a short English note telling the new session that this is
  the earlier conversation in this worktree and that it should continue the work.
- It holds only conversation content: your prompts, Claude's replies, Claude's tool calls (name and
  compact JSON input, up to 2 KB) and tool results (up to 2 KB each). Thinking blocks are skipped.
  The output is built from an allowlist, so every other record type (session owner, API requests,
  attachments, cost state, …) and every metadata field (session id, uuids, request ids, message ids,
  version, entrypoint, cwd, …) never reaches it.
- The old account's email, account id and organization id are replaced with
  `[old-account-email]`, `[old-account-id]` and `[old-org-id]`, and the old session id with
  `[old-session-id]`. They come from `~/.claude.json` `oauthAccount`, ccacc's backup
  `~/.claude/accounts/<active>.json` and the transcript's own `session-owner` records; no other field
  of the transcript is read as identity. Matching ignores case and also covers URL-encoded forms
  (`encodeURIComponent`, and form encoding as in `URLSearchParams`: `%40`, `%2B`, `%27`, space as
  `+`) and UUIDs written without hyphens. It happens before anything is shortened, so a cut never
  leaves part of one, and it never touches a placeholder, so running it twice changes nothing.
  Other UUIDs are kept.
- Names are **not** replaced: the login's display name, full name and organization name stay in
  the text. Replacing them broke code and commands (a name like "Max" or "Will" turned up inside
  `Math.max(a, b)`).
- Only the newest ~100 KB of conversation is kept, cut at a message boundary, with
  `(earlier conversation omitted)` where it was cut.

### Limits

- The new session sees a summary-free transcript excerpt, not the old session's real state: open
  todo lists, plan mode, background shells and subagent transcripts are not carried over.
- Identifiers split across lines or escaped in other ways (for example inside a JSON string with
  `\u` escapes) are not replaced, and names are never replaced (see above).
- The handoff file name and the new session's first prompt contain the old session id.
- Sessions whose transcript is missing or found twice, and sessions on SSH or paired hosts, are not
  handed over; the result lists the local ones.
- Orca only lists sessions it knows about. A Claude process started outside Orca is closed by the
  switch without a handoff.
- The last session check and ccacc's kill are not one atomic step: a Claude session opened in the
  moment between them is closed without a handoff.
- If two Orca workers find the same stale lock at the same instant, both may clear it and both may
  start a switch.
- ccacc's backup is matched to the live login by email only. A backup with the same email but a
  different account id or organization id still fills in a field the live login lacks.
- A `ccacc use` that hangs keeps the switch running and the lock held until it is ended by hand.
- The lock counts as held while any process id it records is alive. If the system gives a recorded
  id to an unrelated process after the switch's own process ended, the lock stays held until that
  process exits; delete `/tmp/ccacc-handoff.lock` by hand to clear it.
- `/tmp` is cleared on reboot, so handoff files do not outlive the next restart.

## Privacy

Handoff files are written only to this Mac, readable only by your user, and contain the
conversation text of your own sessions. Nothing is sent anywhere by the plugin; the new Claude
session reads the file like any other file in your workspace, so its content does go to the new
account's Claude conversation.

## Development

```sh
orca plugin test . --json
orca plugin check . --json
orca plugin validate . --json
```

`test/` drives the switch with fake `ccacc` and `orca` scripts; no test runs the real ccacc.
With Orca 1.4.311 the CLI's Bun runtime looks for its plugin files under the build machine's path;
prefix these commands with `ORCA_DISABLE_BUN_AOT_RUNTIME=1` if they fail with `ENOENT … /Users/runner/…`.
