# ccacc-orca-plugin

An [Orca](https://github.com/stablyai/orca) sidebar panel for switching the Claude Code login
saved by [ccacc](https://github.com/geminiwen/ccacc). It can also move the current account's Claude
sessions to the new account and reopen the ones that were open in Orca terminals.

## What it does

The panel ("ccacc 账号切换") shows a picker with every account `ccacc` has saved, labelled
`<name> · <plan>` (the logged-in one starts with `●` and ends in `(当前)`), then, in the same row,
a refresh button, a **允许交接** checkbox and the **确认切换** button. Below are the selected
account's email, when its weekly limit resets and when its login expires. The button is disabled
while a switch runs and when the current account is selected.

A switch closes every running Claude process on this Mac, including ones outside Orca.

### 允许交接 (hand sessions over)

Unchecked, the plugin runs `ccacc use <name> --close-claude`. Conversations already under way, Orca
chats included, stay with the old account and can only be continued after switching back.
The result says so.

Checked, it adds `--allow-handoff`, and ccacc moves the old account's sessions to the new one. The
panel sums this up in one line once the box is checked, because ccacc does not ask again:

- **all** of the current account's session history moves, not only the sessions that are open;
- the admins of the new account's organisation may be able to read it;
- it does not come back by itself when you switch back.

The checkbox starts unchecked, and is unchecked again after every switch and whenever you choose
another account. If the installed ccacc has no `--allow-handoff` (the plugin looks for it in
`ccacc help`), the checkbox is disabled and the panel says to update ccacc.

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

1. **Checks that refuse the switch before anything is closed.** The switch does not start when:
   - another switch is still running, in this worker or in one Orca restarted since: a lock file
     (`~/Library/Caches/ccacc-switcher/switch.lock`) records the worker's and the ccacc process's
     pids, and counts as held while either lives;
   - Orca starts Claude under an Orca-managed account instead of the system default login
     (`orca account list --agent claude --json` names an active account), or that cannot be read.
     ccacc only swaps the system default login;
   - with 允许交接, Orca's session list may be incomplete: the workspace list is truncated, or
     `agents.list` fails for a local workspace or returns Orca's 50-row cap. The error names the
     workspace.
2. **Note the open terminals** (only with 允许交接). For every Claude session running in an Orca
   terminal on this Mac, the plugin notes its session id, workspace and terminal.
3. **Switch.** It runs `ccacc use`. If that fails, the panel and a notification show the error and
   nothing is reopened. The plugin never stops `ccacc use`, however long it takes, because stopping
   it midway could leave the login half switched. Read-only commands have a time limit.
4. **Reopen** (only with 允许交接). Each noted session is resumed by its own session id in a new
   terminal of the same workspace, through Orca's `agent.resume`. A session that was started in
   another folder than the workspace's is only found by Claude from that folder, so it gets a
   terminal running `cd <folder> && claude --resume <id>` instead.
5. **Close the old pane** of a reopened session, only when it ended with Claude (`orca terminal show`
   says `connected: false`). A pane where something still runs, typically the shell you started
   `claude` from, is left as it is.
6. **Result.** The panel and a notification say how many terminals were reopened. A session that was
   not reopened is listed with the reason and what to do, with the `claude --resume <id>` command when
   there is one: it had no conversation yet, ccacc did not move it, the folder it was started in is
   gone, or Orca could not open it. Its old pane is kept.

The worker keeps the switch state in its storage, so a panel opened later shows it. A switch whose
worker stopped midway is shown as interrupted.

### Not handled by the plugin

- **Switches typed in a terminal.** After `ccacc use <name> --allow-handoff` in a terminal, the plugin
  reopens nothing. Run `claude --resume` in the folder you were working in.
- **Orca chats and sleeping terminals.** The plugin does nothing to them. After a handoff the session
  id and transcript path are unchanged, so by Orca's source a chat resumes with its next message, and a
  sleeping terminal when it is woken. A chat that was in the middle of a turn has that turn cut off.
  Without a handoff, or when ccacc did not move the session, the new account does not have the record
  and the chat cannot resume until you switch back.
- **Claude outside Orca** is closed by the switch and not reopened, and neither is a session opened in
  the moment between the plugin's note and ccacc closing Claude.
- **SSH and paired hosts.** ccacc only acts on this Mac.

## Requirements

- Orca 1.4.300 or newer.
- ccacc 1.3.3 or newer: the plugin needs `ccacc list --json` and
  `ccacc use <name> --close-claude`, added in ccacc 1.3.3. 允许交接 needs 1.3.7 or newer (1.3.6 has the option, but can lose sessions if a switch is interrupted). With a ccacc older than 1.3.3 the panel shows "ccacc list --json 的输出不是 JSON".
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
`agent:read` (list their agents and hear their status changes), `agent:launch` (resume a session in a
new terminal), `history:read` (a chat tab's title
from Agent Session History, read once per session), `notifications:show`,
`settings:own` and `storage:own` (the switch state).

### Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| ccacc 路径 (`ccaccPath`) | `~/.local/bin/ccacc` | Where ccacc is. |
| orca 命令行路径 (`orcaPath`) | empty | The `orca` CLI used to check Orca's Claude account and close panes; empty means the CLI inside the Orca app running the plugin. |

Child processes get `PATH=~/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`
and `NO_COLOR=1`, and no stdin.

## Limits

- A `ccacc use` that hangs keeps the switch running and the lock held until it is ended by hand.
- The lock counts as held while any process id it records is alive. If the system gives a recorded id
  to an unrelated process, delete `~/Library/Caches/ccacc-switcher/switch.lock` by hand.

## Privacy

The plugin sends nothing anywhere and copies no conversation. It reads transcripts under
`~/.claude/projects` and in the old account's ccacc folder only to see whether a session has one, which folder it started in and whether it
was last used in an Orca chat. With 允许交接, ccacc makes the old account's sessions part of the new
account, and resuming one sends its conversation to Claude under that account.

## Development

```sh
orca plugin test . --json
orca plugin check . --json
orca plugin validate . --json
```

`test/` drives the switch with fake `ccacc` and `orca` scripts; no test runs the real ccacc.
With Orca 1.4.311 the CLI's Bun runtime looks for its plugin files under the build machine's path;
prefix these commands with `ORCA_DISABLE_BUN_AOT_RUNTIME=1` if they fail with `ENOENT … /Users/runner/…`.
