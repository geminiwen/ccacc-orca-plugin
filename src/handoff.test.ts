import { assert, test } from 'orca/testing'
import {
  buildHandoff,
  makeRedactor,
  truncate,
  byteLength,
  OMITTED_NOTE,
  PLACEHOLDER_ACCOUNT,
  PLACEHOLDER_EMAIL,
  PLACEHOLDER_ORG,
  PLACEHOLDER_SESSION
} from './handoff.ts'

// Every identifier here is made up for the test.
const SESSION = '11111111-2222-4333-8444-555555555555'
const ACCOUNT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const ORG = '99999999-8888-4777-8666-555555555555'
const OAUTH_ACCOUNT = 'acc0acc0-0000-4000-8000-000000000001'
const OAUTH_ORG = '0a90a900-0000-4000-8000-000000000002'
const EMAIL = 'old.owner@example.test'
const LIST_EMAIL = 'listed-owner@example.test'
const OTHER_UUID = 'cccccccc-dddd-4eee-8fff-000000000000'

const META_MARKERS = [
  'REQ_META_MARKER',
  'MSG_META_MARKER',
  'PROMPT_META_MARKER',
  'UUID_META_MARKER',
  'PARENT_META_MARKER',
  'VERSION_META_MARKER',
  'ENTRY_META_MARKER',
  'USERTYPE_META_MARKER'
]
const DROPPED_MARKERS = [
  'THINKING_MARKER',
  'ATTACHMENT_MARKER',
  'COST_MARKER',
  'DATAFLOW_MARKER',
  'API_REQUEST_MARKER',
  'SUMMARY_MARKER',
  'SYSTEM_MARKER',
  'META_USER_MARKER'
]

function meta(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    sessionId: SESSION,
    uuid: 'UUID_META_MARKER',
    parentUuid: 'PARENT_META_MARKER',
    requestId: 'REQ_META_MARKER',
    promptId: 'PROMPT_META_MARKER',
    userType: 'USERTYPE_META_MARKER',
    entrypoint: 'ENTRY_META_MARKER',
    version: 'VERSION_META_MARKER',
    cwd: '/fake/worktree',
    ...extra
  }
}

function fixture(): string {
  const longResult = `${'x'.repeat(1990)} contact ${EMAIL} ${'y'.repeat(3000)}`
  const records = [
    { type: 'session-owner', sessionId: SESSION, accountUuid: ACCOUNT, organizationUuid: ORG, via: 'oauth' },
    { type: 'api-request', sessionId: SESSION, body: 'API_REQUEST_MARKER', accountUuid: ACCOUNT },
    { type: 'api-request-retry', sessionId: SESSION, note: 'API_REQUEST_MARKER' },
    { type: 'attachment', sessionId: SESSION, attachment: { content: 'ATTACHMENT_MARKER' } },
    { type: 'data-flow-records', records: ['DATAFLOW_MARKER'] },
    { type: 'cost-state', cost: 'COST_MARKER' },
    { type: 'summary', summary: 'SUMMARY_MARKER', leafUuid: OTHER_UUID },
    meta({ type: 'system', content: 'SYSTEM_MARKER' }),
    meta({ type: 'user', isMeta: true, message: { role: 'user', content: 'META_USER_MARKER' } }),
    meta({
      type: 'user',
      message: {
        role: 'user',
        content: `Please mail ${EMAIL.toUpperCase()} about session ${SESSION} and keep ${OTHER_UUID}.`
      }
    }),
    meta({
      type: 'assistant',
      message: {
        id: 'MSG_META_MARKER',
        role: 'assistant',
        model: 'claude-fake',
        content: [
          { type: 'thinking', thinking: `THINKING_MARKER ${ACCOUNT}`, signature: 'sig' },
          { type: 'text', text: `Your account is ${ACCOUNT} in org ${ORG}.` },
          {
            type: 'tool_use',
            id: 'toolu_fake',
            name: 'Bash',
            input: { command: `cat ~/.claude/projects/x/${SESSION}.jsonl # ${OAUTH_ORG}` }
          }
        ],
        usage: { input_tokens: 1 }
      }
    }),
    meta({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_fake', content: longResult }]
      },
      toolUseResult: { stdout: 'API_REQUEST_MARKER' }
    }),
    meta({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `Logged in as ${LIST_EMAIL} (${OAUTH_ACCOUNT}).` }]
      }
    })
  ]
  return `${records.map((r) => JSON.stringify(r)).join('\n')}\n{"torn": `
}

const identity = {
  sessionId: SESSION,
  emails: [EMAIL, LIST_EMAIL],
  accountIds: [OAUTH_ACCOUNT],
  orgIds: [OAUTH_ORG]
}

test('no fake identifier survives anywhere in the output, in any case', () => {
  const { markdown } = buildHandoff(fixture(), identity)
  const lower = markdown.toLowerCase()
  for (const secret of [SESSION, ACCOUNT, ORG, OAUTH_ACCOUNT, OAUTH_ORG, EMAIL, LIST_EMAIL]) {
    assert.ok(!lower.includes(secret.toLowerCase()), `${secret} leaked`)
  }
  assert.ok(markdown.includes(PLACEHOLDER_EMAIL))
  assert.ok(markdown.includes(PLACEHOLDER_ACCOUNT))
  assert.ok(markdown.includes(PLACEHOLDER_ORG))
  assert.ok(markdown.includes(PLACEHOLDER_SESSION))
  // Other UUIDs stay.
  assert.ok(markdown.includes(OTHER_UUID))
})

test('ids found only in the transcript are scrubbed too', () => {
  const { markdown } = buildHandoff(fixture(), { sessionId: SESSION, emails: [], accountIds: [], orgIds: [] })
  assert.ok(!markdown.includes(ACCOUNT))
  assert.ok(!markdown.includes(ORG))
})

test('only conversation content is copied: metadata and other records are dropped', () => {
  const { markdown } = buildHandoff(fixture(), identity)
  for (const marker of [...META_MARKERS, ...DROPPED_MARKERS]) {
    assert.ok(!markdown.includes(marker), `${marker} leaked`)
  }
  assert.ok(markdown.startsWith('# Earlier work in this worktree\n'))
  assert.match(markdown, /Notes from an earlier Claude Code session in this worktree/)
  assert.match(markdown, /## Request\n\nPlease mail \[redacted-email\] about session \[redacted-session-id\]/)
  assert.match(markdown, /## Reply\n\nYour account is \[redacted-account-id\] in org \[redacted-org-id\]\./)
  assert.match(markdown, /\*\*Tool call\*\* `Bash`/)
  assert.ok(!markdown.includes('/fake/worktree'), 'cwd metadata leaked')
})

test('tool results are cut to about 2 KB, after scrubbing', () => {
  const { markdown } = buildHandoff(fixture(), identity)
  const result = /\*\*Tool result\*\*\n\n(`+)\n([\s\S]*?)\n\1/.exec(markdown)
  assert.ok(result, 'tool result block missing')
  const body = result[2]!
  assert.match(body, /more bytes cut/)
  assert.ok(byteLength(body) < 2200, `tool result is ${byteLength(body)} bytes`)
  // The email straddled the 2 KB cut: scrubbed first, so no fragment of it remains.
  assert.ok(!body.includes('old.owner'))
})

test('keeps only the newest ~100 KB, cut at a message boundary', () => {
  const lines: string[] = []
  for (let i = 0; i < 300; i++) {
    lines.push(
      JSON.stringify(
        meta({ type: 'user', message: { role: 'user', content: `message-${String(i).padStart(3, '0')} ${'z'.repeat(1000)}` } })
      )
    )
  }
  const { markdown, omitted } = buildHandoff(lines.join('\n'), identity)
  assert.equal(omitted, true)
  assert.ok(markdown.includes(OMITTED_NOTE))
  assert.ok(markdown.includes('message-299'))
  assert.ok(!markdown.includes('message-000'))
  assert.ok(byteLength(markdown) <= 100 * 1024 + 1024, `output is ${byteLength(markdown)} bytes`)
  // Every kept message is whole.
  const kept = markdown.split('## Request\n\n').slice(1)
  for (const message of kept) assert.match(message.trim(), /^message-\d{3} z{1000}$/)
})

test('a short conversation is kept whole without the omitted note', () => {
  const { markdown, omitted, messages } = buildHandoff(fixture(), identity)
  assert.equal(omitted, false)
  assert.ok(!markdown.includes(OMITTED_NOTE))
  // request, reply, tool call, tool result, reply
  assert.equal(messages, 5)
})

test('a newest message larger than the cap keeps its end', () => {
  const big = JSON.stringify(meta({ type: 'user', message: { role: 'user', content: `START ${'q'.repeat(5000)} END` } }))
  const { markdown, omitted } = buildHandoff(big, identity, { maxConversationBytes: 1000 })
  assert.equal(omitted, true)
  assert.ok(markdown.includes('END'))
  assert.ok(!markdown.includes('START'))
})

test('other spellings of the ids are scrubbed; names are not', () => {
  const redact = makeRedactor({ sessionId: SESSION, emails: [EMAIL], accountIds: [ACCOUNT], orgIds: [ORG] })
  const out = redact(
    [
      `mailto:${encodeURIComponent(EMAIL)} or ${EMAIL.replace('@', '%40').toUpperCase()}`,
      `ids ${ACCOUNT.replace(/-/g, '')} ${ORG.replace(/-/g, '').toUpperCase()} ${SESSION.replace(/-/g, '')}`,
      'Math.max(a, b); Will Example; git worktree list'
    ].join('\n')
  )
  assert.equal(
    out,
    [
      'mailto:[redacted-email] or [redacted-email]',
      'ids [redacted-account-id] [redacted-org-id] [redacted-session-id]',
      'Math.max(a, b); Will Example; git worktree list'
    ].join('\n')
  )
})

test('only session-owner records are identity sources', () => {
  const lines = [
    JSON.stringify({ type: 'session-owner', accountUuid: ACCOUNT, organizationUuid: ORG, emailAddress: EMAIL }),
    // A tool result's own `email` / `displayName` / `accountUuid` fields are conversation, not identity.
    JSON.stringify(
      meta({
        type: 'user',
        toolUseResult: { displayName: 'git', email: 'teammate@example.test', accountUuid: OTHER_UUID },
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't', content: `git worktree list by teammate@example.test ${OTHER_UUID} owner ${ACCOUNT} ${ORG} ${EMAIL}` }]
        }
      })
    )
  ]
  const { markdown } = buildHandoff(lines.join('\n'), { sessionId: SESSION, emails: [], accountIds: [], orgIds: [] })
  assert.ok(markdown.includes(`git worktree list by teammate@example.test ${OTHER_UUID} owner [redacted-account-id] [redacted-org-id] [redacted-email]`))
})

test('redaction never rewrites placeholders, so a second pass changes nothing', () => {
  // Ids that also occur inside the placeholder words.
  const redact = makeRedactor({ sessionId: 'account', emails: ['email'], accountIds: ['redacted-org'], orgIds: [] })
  const once = redact('[redacted-email] [redacted-org-id] account email redacted-org')
  assert.equal(once, '[redacted-email] [redacted-org-id] [redacted-session-id] [redacted-email] [redacted-account-id]')
  assert.equal(redact(once), once)
  const { markdown } = buildHandoff(fixture(), identity)
  const full = makeRedactor(identity)
  assert.equal(full(markdown), markdown)
})

test('a tool result stays within 2 KB when placeholders are longer than the ids they replace', () => {
  const short = 'a@b.io'
  const line = JSON.stringify(
    meta({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: `${short} `.repeat(1000) }] } })
  )
  const { markdown } = buildHandoff(line, { sessionId: SESSION, emails: [short], accountIds: [], orgIds: [] })
  const result = /\*\*Tool result\*\*\n\n(`+)\n([\s\S]*?)\n\1/.exec(markdown)
  assert.ok(result)
  assert.ok(byteLength(result[2]!) <= 2048, `${byteLength(result[2]!)} bytes`)
  assert.ok(!result[2]!.includes(short))
})

test('the tool-result cap includes the cut note', () => {
  for (const size of [2049, 2100, 5000, 100000]) {
    const out = truncate('a'.repeat(size), 2048)
    assert.ok(byteLength(out) <= 2048, `${size} → ${byteLength(out)} bytes`)
    assert.match(out, /more bytes cut\)$/)
  }
  const multi = truncate('字'.repeat(2000), 2048)
  assert.ok(byteLength(multi) <= 2048)
  assert.equal(truncate('short', 2048), 'short')
})

test('an email is also scrubbed in its form-urlencoded spelling', () => {
  const email = "o'brien+tag@example.test"
  const redact = makeRedactor({ sessionId: SESSION, emails: [email], accountIds: [], orgIds: [] })
  const form = new URLSearchParams({ q: email }).toString().slice(2)
  assert.equal(form, 'o%27brien%2Btag%40example.test')
  assert.equal(redact(`?q=${form}&x=${encodeURIComponent(email)} ${form.toLowerCase()}`), '?q=[redacted-email]&x=[redacted-email] [redacted-email]')
})

test('chat history: only what follows the last context-cleared divider, reasoning and status rows skipped', async () => {
  const { buildChatHandoff, itemsAfterLastClear } = await import('./handoff.ts')
  const cleared = (sequence: number) => ({ sequence, body: { kind: 'status', presentation: 'context-cleared' } })
  const say = (sequence: number, role: string, text: string) => ({ sequence, body: { kind: 'message', role, blocks: [{ type: 'text', text }] } })
  const items = [say(1, 'user', 'a'), cleared(2), say(3, 'user', 'b'), cleared(4), say(6, 'assistant', 'd'), say(5, 'user', 'c')]
  assert.deepEqual(itemsAfterLastClear(items).map((i) => i.sequence), [5, 6])
  assert.deepEqual(itemsAfterLastClear([say(1, 'user', 'x'), cleared(2)]), [])
  const { markdown, messages } = buildChatHandoff(
    [...items, say(7, 'reasoning', 'secret thoughts'), { sequence: 8, body: { kind: 'status', text: 'note' } }],
    { sessionId: 's', emails: [], accountIds: [], orgIds: [] }
  )
  assert.equal(messages, 2)
  assert.match(markdown, /## Request\n\nc/)
  assert.match(markdown, /## Reply\n\nd/)
  assert.ok(!markdown.includes('secret thoughts') && !markdown.includes('note') && !markdown.includes('\n\na\n'))
  assert.equal(buildChatHandoff([cleared(1)], { sessionId: 's', emails: [], accountIds: [], orgIds: [] }).messages, 0)
})

test('only the newest two replies are kept; requests and tool calls all stay, under plain headings', async () => {
  const { buildChatHandoff } = await import('./handoff.ts')
  const say = (sequence: number, role: string, text: string) => ({ sequence, body: { kind: 'message', role, blocks: [{ type: 'text', text }] } })
  const tool = (sequence: number, command: string) => ({ sequence, body: { kind: 'tool-call', name: 'Bash', input: { command }, output: { head: `out ${command}` } } })
  const items = [say(1, 'user', 'ask one'), say(2, 'assistant', 'reply one'), tool(3, 'ls'), tool(4, 'pwd'), say(5, 'user', 'ask two'), say(6, 'assistant', 'reply two'), say(7, 'assistant', 'reply three')]
  const { markdown } = buildChatHandoff(items, { sessionId: 's', emails: [], accountIds: [], orgIds: [] })
  assert.ok(!markdown.includes('reply one'))
  for (const kept of ['ask one', 'ask two', 'reply two', 'reply three', 'out ls', 'out pwd']) assert.ok(markdown.includes(kept), kept)
  // One Actions heading for the run of two tool calls.
  assert.equal(markdown.split('## Actions').length - 1, 1)
  assert.doesNotMatch(markdown, /## (User|Assistant)|account switch|old-account|previous context/)
})

test('an earlier handoff in the record is left out, with one note where it was', async () => {
  const { buildChatHandoff, chatHandoffPrompt, handoffPrompt, handoffPathInPrompt, EARLIER_HANDOFF_NOTE } = await import('./handoff.ts')
  const legacyChat = '这是账号切换后的上下文交接，这一轮只做一件事：\n读取 /tmp/h dir/chat-a.md（这个聊天在切换账号之前的对话记录），读完只回复一句「已接上」。\n这一轮不要往飞书或其他外部渠道发任何消息。'
  const legacyTerminal = 'Read /tmp/h/x.md — it is the previous context of the work in this worktree — then continue from where it left off.'
  assert.equal(handoffPathInPrompt(legacyChat), '/tmp/h dir/chat-a.md')
  assert.equal(handoffPathInPrompt(legacyTerminal), '/tmp/h/x.md')
  assert.equal(handoffPathInPrompt(chatHandoffPrompt('/tmp/h/c.md')), '/tmp/h/c.md')
  assert.equal(handoffPathInPrompt(handoffPrompt('/tmp/h/t.md')), '/tmp/h/t.md')
  assert.equal(handoffPathInPrompt('please read /tmp/h/x.md'), null)

  const say = (sequence: number, role: string, text: string) => ({ sequence, body: { kind: 'message', role, blocks: [{ type: 'text', text }] } })
  const items = [
    say(1, 'user', chatHandoffPrompt('/tmp/h/c.md')),
    { sequence: 2, body: { kind: 'tool-call', name: 'Read', input: { file_path: '/tmp/h/c.md' }, output: { head: 'EARLIER FILE' } } },
    say(3, 'assistant', '已接上'),
    say(4, 'user', 'new work')
  ]
  const { markdown, messages } = buildChatHandoff(items, { sessionId: 's', emails: [], accountIds: [], orgIds: [] })
  assert.equal(messages, 2)
  assert.ok(markdown.includes(EARLIER_HANDOFF_NOTE))
  for (const gone of ['EARLIER FILE', '/tmp/h/c.md', '已接上']) assert.ok(!markdown.includes(gone), gone)
  assert.match(markdown, /## Request\n\nnew work/)
  // Only the earlier handoff: still something to hand over, so the chat is cleared and keeps working.
  assert.equal(buildChatHandoff(items.slice(0, 3), { sessionId: 's', emails: [], accountIds: [], orgIds: [] }).messages, 1)

  const lines = [
    { type: 'user', message: { role: 'user', content: legacyTerminal } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/tmp/h/x.md' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'EARLIER FILE' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'carrying on' }, { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'ls' } }] } }
  ].map((r) => JSON.stringify(r)).join('\n')
  const terminal = buildHandoff(lines, { sessionId: 's', emails: [], accountIds: [], orgIds: [] }).markdown
  assert.ok(terminal.includes(EARLIER_HANDOFF_NOTE))
  assert.ok(!terminal.includes('EARLIER FILE') && !terminal.includes('/tmp/h/x.md'))
  assert.match(terminal, /carrying on/)
  assert.match(terminal, /\*\*Tool call\*\* `Bash`/)
})
