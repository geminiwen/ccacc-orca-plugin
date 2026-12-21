# ccacc-orca-plugin

An [Orca](https://github.com/stablyai/orca) sidebar panel for switching the Claude Code login
saved by [ccacc](https://github.com/geminiwen/ccacc), with each open Claude conversation handed
over under the new account: Orca chats (bot chats included) are cleared and handed the context in the same chat, terminal
sessions in a new terminal that replaces the old one.

## What it does

The panel ("ccacc 账号切换") shows a picker with every account `ccacc` has saved, labelled
`<name> · <plan>` (the logged-in one starts with `●` and ends in `(当前)`), then, in the same row,
a refresh button, a **允许交接** checkbox (checked by default) and the **确认切换** button.

Checked, the switch hands every open Claude session over under the new account, as described
below. Unchecked, it only runs `ccacc use <name> --close-claude`: no handoff files, no new
sessions, no chat is read, cleared or sent to, and old panes and chat tabs stay as they are; the
result says 这次没有交接.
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
2. **Handoff files.** This happens before the switch, because the switch moves the old account's
   Claude history into its backup. Files go to `/tmp/ccacc-handoff/` (folder mode 700, file mode
   600).
   - **Orca chats** (Claude chats on this Mac, from `orca agent list --json`: bot chats and ordinary
     chat tabs; Antigravity, Codex and other agents' chats, and chats on SSH or paired hosts, are
     never touched): the plugin reads the chat's history from Orca itself
     (`agentSession.history`), keeps only what follows the chat's last `/clear` (Orca keeps the
     records from before it; they are what you chose to drop), scrubs it and writes
     `chat-<orcaSessionId>-<YYYYMMDD-HHMMSS>.md` (a new file each switch). Items are kept by Orca
     item id, in Orca's order (several items can share one sequence), exactly as Orca has them. In a
     chat handed over by an earlier switch, that switch's prompt, the read of its file and a bare reply
     已接上 are left out, with one line saying earlier work was carried over; the earlier file is not
     read. The scrub covers the logged-in account and every
     account the chat's Claude session records (its transcript's `session-owner` lines), as for
     terminal sessions; it is worked out once, before the switch, and reused after it, when ccacc has
     moved those records away. Nothing about the chat changes yet. A chat with nothing after its last
     `/clear` needs no handoff and is left alone. A chat whose history cannot be read in full (Orca
     gave no next page, the read hit its safety limit, or Orca put a "too large" placeholder or a
     shortened message in place of something after the last `/clear`), or whose file cannot be
     written, is reported and never cleared. A long chat is read back only until it has
     more text than the handoff keeps (about 100 KB); that is complete, and the file says older
     conversation was left out.
   - **Terminal sessions**: it reads the transcript
     `~/.claude/projects/*/<sessionId>.jsonl` and writes `<sessionId>.md`.
3. **Switch.** It runs `ccacc use <name> --close-claude`, which closes every `claude` process,
   swaps the login and moves the history. If that fails, the panel and a notification show the
   error and nothing is opened or closed. A switch always runs to the end once started: the plugin
   never stops `ccacc use`, however long it takes, because stopping it midway could leave the login
   half switched. The panel shows the switch as running and keeps the lock until ccacc exits on its
   own, then reports the result. Only read-only commands (`ccacc list --json`, the `orca` CLI calls)
   have a time limit; past it their whole process group gets SIGTERM, then SIGKILL 10 seconds later.
4. **New terminal sessions.** For every terminal handoff it starts a new Claude session in the
   same workspace, in a terminal, whose first prompt is: `/tmp/ccacc-handoff/<sessionId>.md holds notes from an earlier session in
   this worktree. Read it, then pick the work up from where it stopped.` A session counts as handed over only when
   Orca reports the prompt as delivered (`handed-to-terminal`); otherwise it is listed as a failure with the prompt to send by hand, and its old pane
   stays open.
5. **Cleanup.** The plugin closes the old pane of every terminal session whose new session got
   its prompt, so nothing is left for you to close. A running pane is closed by its handle. A
   sleeping pane (it could never resume: its transcript moved with the old account) is found
   through `orca agent show` (its Orca session and pane) and `orca terminal list`, which lists
   sleeping panes too, and closed by its handle, only when exactly one terminal is that pane and it
   is still asleep. Which terminal, workspace and surface a session has comes from the last session
   check before the switch. A pane is closed only if that check still shows the session in the
   terminal it was in when its transcript was read. A running pane is closed only when it ended
   with Claude: `orca terminal show` says nothing runs in it any more (`connected: false`; Orca
   started Claude there with `exec`). A pane where something still runs, typically the shell you
   started `claude` from, is yours: the plugin neither closes it nor lists it in the result (one
   line goes to the plugin log), and the same goes for a pane Orca cannot answer for. A sleeping
   pane is closed only when Orca says plainly it is not connected. Only what the plugin cannot settle safely is
   left for you, and the result says which session, what happened and what to do: a session that
   moved to another terminal (or woke up in one) before the switch, a pane Orca refused to close.
   A sleeping pane the plugin could not close is not listed (one line in the plugin log). A session whose new session did not open
   keeps its old pane and is listed among the failures.
6. **Orca chats in place.** Up to 4 chats at once, with no pause between them (the progress line
   counts finished chats: 正在交接聊天（已完成 5/17）), the plugin does two things to each, in this
   order, and nothing else:
   1. It clears the chat (`agentSession.conversationCommand`, `clear`): the chat stays where it is,
      and its next message starts a new Claude session instead of resuming the old one, whose
      transcript is gone.
   2. If Orca did not answer the clear with an error, it sends the handoff prompt
      (`agentSession.send`, to the replacement chat when Orca names one): `这个聊天之前的工作记录在
      <path>，请读一下，读完只回复「已接上」。这一轮不要往飞书或其他外部渠道发消息。`

   It does not look at the chat before the clear or after the send, and it does not wait for a
   reply: whether the chat carried on is for you to see. A clear or send that Orca refused or that
   failed is reported, never worked around, with the text to send by hand; the other chats go on.
   The result lists chats in their original order, not in the order they finished.

   The plugin never renames or closes a chat, and never opens a new chat in place of one. A name
   you gave the chat (Orca's name source `user`, which includes a bot's Home chat) survives the
   clear, so whatever reaches the chat by name (a bot's Feishu bridge, for example) still does. A
   name Orca made up itself is reset by the clear, and Orca may name the chat again from the
   handoff prompt; that is accepted.

   Chats are named by their own names everywhere (progress, result, panel): a bot chat by its title
   in `orca bot chats --bot <bot> --all --json`, any other by the name in Orca's record store
   (`agent-session-domain.db` in Orca's data folder, read-only through the bridge). The titles of
   `orca agent list` and `orca agent show` are never used: there a bot chat shows its bot's name. A
   chat neither source names is shown as 一个没有名字的聊天 with the start of its id.

   `agentSession.*` are Orca internals with no public contract. The plugin reaches them through
   `src/orca-bridge.cjs`, run as `ELECTRON_RUN_AS_NODE=1 <Orca.app>/Contents/MacOS/Orca
   orca-bridge.cjs …` with Orca's own `RuntimeClient`, after checking that every module and export
   it uses is there. When they are missing, or Orca cannot be reached, no chat is cleared: each one
   is listed as not sent, with its handoff file (built from the transcript then) and the text to
   send by hand.
7. **Result.** The worker keeps the switch state in its storage, so a panel opened later, or after
   the worker restarted, shows it; a switch whose worker stopped midway is shown as interrupted
   instead of leaving the panel busy. A notification and the panel show the account switched to and
   how many new sessions opened, and put each chat in one of two groups: 已发交接 (cleared and sent
   the prompt) or 没发出去 (the clear or the send failed or was refused, or the handoff could not be
   made). A chat with nothing after its last `/clear` is left alone and not listed. Every line that
   asks something of you says in plain words which chat or session (by its own name, its workspace
   or bot), what happened (with what Orca said, if anything) and what to do, for a chat: open it,
   type `/clear`, and send the text shown under it. What Orca said in full also goes to the plugin
   log.

   The panel puts one line on top (for example 已切换到 cg-jp1。16 个聊天已发交接，2 个没发出去。),
   then folds the lists, all closed at first: one section per chat not sent (titled by its name,
   with the reason underneath; opened, what to do and the text to send), one for the chats sent
   (their names) and one for the new terminal sessions. Sessions that need you are listed open.
   Each session that needs you has three lines: where it is and what happened (「autory-service 的
   master 工作区里，有一个 Claude 终端没有交接」: the Orca project and workspace, with the tab title
   only when several in one workspace need telling apart, never an id), 原因 (why, and what it
   means), and 你要做的 (an instruction to follow, such as 打开这个终端，跟 Claude 简单说一下之前在做什么).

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
- Orca chats are listed separately, by their Orca session id (`orca agent list --json`, kind
  `chat`, agent `claude`, host `local`), and handed over in place. The Claude session each one
  resumes from comes from its history (`providerSession`); those sessions are taken out of the
  terminal path. A chat the plan did not take (no Orca internals, or not in the list yet) never
  gets a new chat: it is matched to its Orca chat through `orca agent show <claude session id>`,
  which answers with the chat's Orca session id (after the switch), and listed as not sent.
- To tell a sleeping pane from a chat tab the plugin reads the transcript's most recent `entrypoint`. Orca starts its native
  Claude chats with `CLAUDE_CODE_ENTRYPOINT=orca` (Orca source
  `src/shared/agent-launch/startup/claude-chat-entrypoint.ts`), which Claude Code records on every
  transcript line; terminal panes run the plain CLI and record `cli`. So `orca` means **chat tab**,
  anything else means **sleeping terminal pane**.
- New terminal sessions are started with `orca agent launch --agent claude --worktree <selector>
  --surface terminal --prompt <text> --json`. Old panes are closed with `orca terminal close --terminal <handle>`, because the worker
  host's `terminal.close` only reaches the focused workspace and terminals the plugin opened.

## The handoff file

For an Orca chat, the file is built from Orca's stored chat history instead of the transcript,
from the same allowlist: your messages, Claude's replies, Claude's tool calls and the start of
their output (Orca keeps only a head of it). Reasoning, status rows, turn markers, agent starts and
sender and device fields are never copied. Only what follows the last `/clear` is used. The rules
below apply to both.

- It is a work record, not a dialogue. It starts with `# Earlier work in this worktree` (or `in
  this chat`) and a short English note saying what it holds. The file never says what to do with
  it: the prompt that names it does (carry on, or read and reply 已接上).
- It holds your requests (`## Request`), Claude's tool calls (name and compact JSON input, up to
  2 KB) with their results (up to 2 KB each) under `## Actions`, and only Claude's **two newest**
  replies (`## Reply`). Earlier replies and thinking blocks are skipped. A verbatim
  `## User` / `## Assistant` transcript fed back in, with headers about an account switch and
  `[old-account-…]` placeholders, made Claude Code's classifier flag the handoff as reasoning
  extraction; this shape is what a person would write when handing work over.
- An earlier handoff found in the record (this plugin's prompt, current or from 0.1.6 and before,
  any tool call whose input names its file, and a bare 已接上) is left out, with one line where it
  was, so handoffs never nest.
  The output is built from an allowlist, so every other record type (session owner, API requests,
  attachments, cost state, …) and every metadata field (session id, uuids, request ids, message ids,
  version, entrypoint, cwd, …) never reaches it.
- The old account's email, account id and organization id are replaced with
  `[redacted-email]`, `[redacted-account-id]` and `[redacted-org-id]`, and the old session id with
  `[redacted-session-id]`. They come from `~/.claude.json` `oauthAccount`, ccacc's backup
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
  `(earlier work omitted)` where it was cut.

### Limits

- The new session sees a summary-free work record, without most of Claude's earlier replies, not the old session's real state: open
  todo lists, plan mode, background shells and subagent transcripts are not carried over.
- Identifiers split across lines or escaped in other ways (for example inside a JSON string with
  `\u` escapes) are not replaced, and names are never replaced (see above).
- The handoff file name and the new session's first prompt contain the old session id (a chat's
  file name holds its Orca session id, which stays the same).
- In-place chat handover uses Orca internals (`agentSession.history`, `conversationCommand`,
  `send`); an Orca update may change them. The plugin checks for them and otherwise lists every
  chat as not sent, but a change that keeps the shape and alters the meaning would not be caught.
- The plugin does not check that a chat it sent the prompt to replied 已接上.
- A chat with nothing after its last `/clear` but still tied to an old Claude session (for example
  only reasoning or status rows since) is left alone and will fail to resume after the switch.
- A Claude tab with no transcript at all (typically one asleep for weeks, its records under another
  account) is skipped: no handoff, not in the result or the notification, one line in the plugin
  log. Claude agents mid-turn still stop the switch first, as described above.
- Sessions whose transcript is found twice, and sessions on SSH or paired hosts, are not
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
