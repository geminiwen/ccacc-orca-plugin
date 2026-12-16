// Shared fixtures for the switch tests. Every id, email and path here is made up.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const RUNNING = '10000000-0000-4000-8000-000000000001'
export const SLEEPING = '20000000-0000-4000-8000-000000000002'
export const CHAT = '30000000-0000-4000-8000-000000000003'
export const MISSING = '40000000-0000-4000-8000-000000000004'

export const OLD_EMAIL = 'old.owner@example.test'
export const OLD_ACCOUNT = 'aaaaaaaa-0000-4000-8000-0000000000aa'
export const OLD_ORG = 'bbbbbbbb-0000-4000-8000-0000000000bb'

export const WORKSPACES = {
  workspaces: [
    { id: 'repo1::/fake/wt-one', kind: 'worktree', name: 'wt-one', path: '/fake/wt-one', branch: 'main', hostId: 'local' },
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
      { terminalId: null, title: 'Lost one', agent: 'claude', state: 'done', stateStartedAt: 1, sessionId: MISSING },
      { terminalId: 'term_none', title: 'No session', agent: 'claude', state: 'working', stateStartedAt: 1, sessionId: null }
    ]
  },
  'repo9::/remote/wt': {
    agents: [{ terminalId: 'term_remote', title: 'Remote', agent: 'claude', state: 'working', stateStartedAt: 1, sessionId: '60000000-0000-4000-8000-000000000006' }]
  }
}

function transcript(sessionId: string, entrypoint: string, words: string): string {
  return [
    { type: 'session-owner', sessionId, accountUuid: OLD_ACCOUNT, organizationUuid: OLD_ORG },
    { type: 'user', sessionId, entrypoint, uuid: 'u1', message: { role: 'user', content: `${words} — ping ${OLD_EMAIL} re ${sessionId}` } },
    { type: 'assistant', sessionId, entrypoint, uuid: 'u2', message: { role: 'assistant', content: [{ type: 'text', text: `Done for ${OLD_ACCOUNT}.` }] } }
  ]
    .map((r) => JSON.stringify(r))
    .join('\n')
}

export interface FakeEnv {
  root: string
  claudeDir: string
  claudeJson: string
  handoffDir: string
}

/** A temp Claude config folder with transcripts for RUNNING, SLEEPING and CHAT (MISSING has none). */
export function makeClaudeDir(): FakeEnv {
  const root = mkdtempSync(join(tmpdir(), 'ccacc-switcher-test-'))
  const claudeDir = join(root, 'claude')
  mkdirSync(join(claudeDir, 'projects', '-fake-wt-one'), { recursive: true })
  mkdirSync(join(claudeDir, 'projects', '-fake-wt-two'), { recursive: true })
  writeFileSync(join(claudeDir, 'projects', '-fake-wt-one', `${RUNNING}.jsonl`), transcript(RUNNING, 'cli', 'running work'))
  writeFileSync(join(claudeDir, 'projects', '-fake-wt-one', `${SLEEPING}.jsonl`), transcript(SLEEPING, 'cli', 'sleeping work'))
  writeFileSync(join(claudeDir, 'projects', '-fake-wt-two', `${CHAT}.jsonl`), transcript(CHAT, 'orca', 'chat work'))
  const claudeJson = join(claudeDir, '.claude.json')
  writeFileSync(
    claudeJson,
    JSON.stringify({ oauthAccount: { emailAddress: OLD_EMAIL, accountUuid: OLD_ACCOUNT, organizationUuid: OLD_ORG } })
  )
  return { root, claudeDir, claudeJson, handoffDir: join(root, 'handoff') }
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
 * a `fail-use` file exists beside it; orca answers like `orca agent launch --json`.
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
echo '{"ok":true,"result":{"outcome":{"kind":"terminal","handle":"term_new"}}}'
`
  )
  chmodSync(ccacc, 0o755)
  chmodSync(orca, 0o755)
  return { ccacc, orca, log }
}
