// Shared fixtures for the switch tests. Every id, email and path here is made up.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const RUNNING = '10000000-0000-4000-8000-000000000001'
export const SLEEPING = '20000000-0000-4000-8000-000000000002'
export const CHAT = '30000000-0000-4000-8000-000000000003'
export const MISSING = '40000000-0000-4000-8000-000000000004'

export const OLD_EMAIL = 'old.owner@example.test'

export const WORKSPACES = {
  workspaces: [
    { id: 'repo1::/fake/wt-one', kind: 'worktree', name: 'wt-one', project: 'ccacc', path: '/fake/wt-one', branch: 'main', hostId: 'local' },
    { id: 'identity:fake-two', kind: 'worktree', name: 'wt-two', path: '/fake/wt-two', branch: 'dev', hostId: null },
    { id: 'repo9::/remote/wt', kind: 'worktree', name: 'remote', path: '/remote/wt', branch: 'x', hostId: 'ssh:box' }
  ],
  truncated: false
}

export const AGENTS: Record<string, unknown> = {
  'repo1::/fake/wt-one': {
    agents: [
      { terminalId: 'term_running', title: 'Fix login', agent: 'claude', state: 'working', stateStartedAt: 1, sessionId: RUNNING },
      { terminalId: null, title: 'Old plan', agent: 'claude', state: 'done', stateStartedAt: 1, sessionId: SLEEPING },
      { terminalId: 'term_codex', title: 'Codex', agent: 'codex', state: 'working', stateStartedAt: 1, sessionId: '50000000-0000-4000-8000-000000000005' }
    ]
  },
  'identity:fake-two': {
    agents: [
      { terminalId: null, title: 'Chat about docs', agent: 'claude', state: 'done', stateStartedAt: 1, sessionId: CHAT },
      { terminalId: null, title: 'Lost one', agent: 'claude', state: 'done', stateStartedAt: 1, sessionId: MISSING }
    ]
  },
  'repo9::/remote/wt': {
    agents: [{ terminalId: 'term_remote', title: 'Remote', agent: 'claude', state: 'working', stateStartedAt: 1, sessionId: '60000000-0000-4000-8000-000000000006' }]
  }
}

export function transcript(sessionId: string, entrypoint: string, cwd: string): string {
  return [
    { type: 'session-owner', sessionId },
    { type: 'user', sessionId, entrypoint: 'cli', cwd, message: { role: 'user', content: 'ping' } },
    { type: 'assistant', sessionId, entrypoint, cwd: `${cwd}/src`, message: { role: 'assistant', content: [{ type: 'text', text: 'pong' }] } }
  ]
    .map((r) => JSON.stringify(r))
    .join('\n')
}

export interface FakeEnv {
  /** The temporary home folder. */
  root: string
  claudeDir: string
}

/** A temp home with transcripts for RUNNING, SLEEPING and CHAT (MISSING has none). */
export function makeClaudeDir(): FakeEnv {
  const root = mkdtempSync(join(tmpdir(), 'ccacc-switcher-test-'))
  const claudeDir = join(root, '.claude')
  const one = join(claudeDir, 'projects', '-fake-wt-one')
  const two = join(claudeDir, 'projects', '-fake-wt-two')
  mkdirSync(one, { recursive: true })
  mkdirSync(two, { recursive: true })
  writeFileSync(join(one, `${RUNNING}.jsonl`), transcript(RUNNING, 'cli', '/fake/wt-one'))
  writeFileSync(join(one, `${SLEEPING}.jsonl`), transcript(SLEEPING, 'cli', '/fake/wt-one'))
  writeFileSync(join(two, `${CHAT}.jsonl`), transcript(CHAT, 'orca', '/fake/wt-two'))
  return { root, claudeDir }
}

export const LIST_JSON = {
  version: 1,
  active: 'work',
  accounts: [
    { name: 'work', email: OLD_EMAIL, plan: 'Max', weeklyResetAt: 1797000000, loginExpiresAt: 1798000000, surge: null, timezone: 'Asia/Tokyo', active: true },
    { name: 'home', email: 'new.owner@example.test', plan: 'Pro', weeklyResetAt: null, loginExpiresAt: null, surge: { Claude: 'P' }, timezone: null, active: false }
  ]
}

/**
 * Fake `ccacc` and `orca` shell scripts that log every call to `calls.log`. ccacc `use` fails when
 * a `fail-use` file exists beside it, and its help lacks `--allow-handoff` when a `no-handoff` file does.
 */
export function makeFakeClis(root: string): { ccacc: string; orca: string; log: string } {
  const bin = join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  const log = join(bin, 'calls.log')
  const listFile = join(bin, 'list.json')
  writeFileSync(listFile, JSON.stringify(LIST_JSON))
  const ccacc = join(bin, 'ccacc')
  writeFileSync(
    ccacc,
    `#!/bin/bash
dir="$(cd "$(dirname "$0")" && pwd)"
echo "ccacc $*" >> "$dir/calls.log"
if [ "$1" = list ]; then cat "$dir/list.json"; exit 0; fi
if [ "$1" = help ]; then
  echo "  use <name> --close-claude"
  if [ ! -e "$dir/no-handoff" ]; then echo "  use <name> --allow-handoff"; fi
  exit 0
fi
if [ "$1" = use ]; then
  if [ -e "$dir/fail-use" ]; then printf '\\033[31mccacc: no such account\\033[0m\\n' >&2; exit 2; fi
  exit 0
fi
exit 64
`
  )
  const orca = join(bin, 'orca')
  writeFileSync(
    orca,
    `#!/bin/bash
dir="$(cd "$(dirname "$0")" && pwd)"
echo "orca $*" >> "$dir/calls.log"
if [ "$1" = account ]; then echo '{"ok":true,"result":{"accounts":[],"activeAccountId":null,"activeAccountIdsByRuntime":{"host":null,"wsl":{}}}}'; exit 0; fi
if [ "$1" = terminal ] && [ "$2" = show ]; then echo '{"ok":true,"result":{"terminal":{"connected":false,"incarnationId":"inc-1","lastOutputAt":1}}}'; exit 0; fi
if [ "$1" = terminal ]; then echo '{"ok":true,"result":{}}'; exit 0; fi
exit 64
`
  )
  chmodSync(ccacc, 0o755)
  chmodSync(orca, 0o755)
  return { ccacc, orca, log }
}

/** A fake ccacc that notes the SIGTERM it gets, ignores it, and keeps running. */
export function stubbornScript(dir: string): { path: string; marker: string; subshellPidFile: string } {
  const marker = join(dir, 'term.log')
  const subshellPidFile = join(dir, 'subshell.pid')
  const path = join(dir, 'stubborn')
  // Like ccacc: a Bash script with a subshell. Both ignore SIGTERM; the script notes it.
  writeFileSync(
    path,
    [
      '#!/bin/bash',
      `trap 'echo term >> "${marker}"' TERM`,
      `( trap '' TERM; while true; do sleep 0.05; done ) &`,
      `echo $! > "${subshellPidFile}"`,
      'while true; do sleep 0.05; done',
      ''
    ].join('\n')
  )
  chmodSync(path, 0o755)
  return { path, marker, subshellPidFile }
}
