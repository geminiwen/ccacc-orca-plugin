// The real orca-bridge.cjs, run under plain Node against a fake Orca `out` folder.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { orcaAppPaths, orcaBridge } from '../src/chat.ts'
import { runProcess } from '../src/run.ts'

/** A fake out folder whose RuntimeClient answers from `pages` and logs every call to calls.jsonl. */
function fakeOrca(options: { pages?: unknown[]; clear?: unknown; send?: unknown; throwOn?: string; drop?: string; userData?: string } = {}) {
  const out = mkdtempSync(join(tmpdir(), 'ccacc-fake-orca-'))
  const log = join(out, 'calls.jsonl')
  const files: Record<string, string> = {
    'cli/runtime/client.js': `
const fs = require('fs')
const pages = ${JSON.stringify(options.pages ?? [])}
let page = 0
class RuntimeClient {
  constructor() { this.userDataPath = ${JSON.stringify(options.userData ?? '')} }
  async call(method, params, opts) {
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method, params, opts }) + '\\n')
    if (method === ${JSON.stringify(options.throwOn ?? '')}) throw Object.assign(new Error('method_not_found'), { code: 'method_not_found' })
    if (method === 'agentSession.history') return { result: pages[page++] }
    if (method === 'agentSession.conversationCommand') return { result: ${JSON.stringify('clear' in options ? options.clear : { ok: true, value: { command: 'clear', state: 'completed' } })} }
    if (method === 'agentSession.close') return { result: { ok: true } }
    if (method === 'agentSession.send') return { result: ${JSON.stringify('send' in options ? options.send : { ok: true, value: {} })} }
  }
}
exports.RuntimeClient = RuntimeClient`,
    'shared/agent-session/lifecycle/operations/structured-agent-session-mutation.js': `
exports.createStructuredAgentSessionOperationId = (make) => 'op-' + make()
exports.structuredAgentSessionPayloadFingerprint = (x) => 'fp:' + x.method + ':' + JSON.stringify(x.fields)`,
    'shared/agent-session/conversation-context/agent-session-conversation-command.js': `
exports.agentSessionConversationCommandFields = (command) => ({ command })
exports.AGENT_SESSION_CONVERSATION_COMMAND_TIMEOUT_MS = 1000`
  }
  for (const [path, text] of Object.entries(files)) {
    if (options.drop === path) continue
    mkdirSync(join(out, path, '..'), { recursive: true })
    writeFileSync(join(out, path), text)
  }
  const bridge = orcaBridge(runProcess, { node: process.execPath, out })
  const calls = () => {
    try {
      return readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    } catch {
      return []
    }
  }
  return { bridge, calls }
}

const item = (sequence: number, body: unknown) => ({ itemId: `i${sequence}`, sequence, body })
const page = (items: unknown[], hasOlder: boolean, extra: Record<string, unknown> = {}) => ({
  ok: true,
  providerSession: { key: 'session_id', id: 'claude-1' },
  page: {
    items,
    hasOlder,
    window: { oldest: { sequence: 1 }, newest: { sequence: 99 }, nextCursor: { epoch: 'e', sequence: (items[0] as { sequence: number })?.sequence ?? 1 } },
    working: false,
    queuedMessages: [],
    ...extra
  }
})

test('bridge: probe finds a missing module and calls it an interface mismatch', async () => {
  const { bridge } = fakeOrca({ drop: 'shared/agent-session/conversation-context/agent-session-conversation-command.js' })
  const answer = await bridge.probe()
  assert.equal(answer.ok, false)
  assert.ok(!answer.ok && answer.interface)
  assert.match(!answer.ok ? answer.reason : '', /agent-session-conversation-command/)
})

test('bridge: history pages back until it meets a /clear, and reports the provider session and busy state', async () => {
  const msg = (n: number) => item(n, { kind: 'message', role: 'user', blocks: [{ type: 'text', text: `m${n}` }] })
  const { bridge, calls } = fakeOrca({
    pages: [
      page([msg(5), msg(6)], true, { working: true }),
      page([item(3, { kind: 'status', presentation: 'context-cleared' }), msg(4)], true),
      page([msg(1), msg(2)], false)
    ]
  })
  const answer = await bridge.history('sess-1')
  assert.ok(answer.ok)
  if (!answer.ok) return
  assert.deepEqual(answer.value.items.map((i) => i.sequence), [3, 4, 5, 6])
  assert.equal(answer.value.complete, true)
  assert.equal(answer.value.providerSessionId, 'claude-1')
  assert.equal(answer.value.working, true)
  const sent = calls().map((c) => c.params)
  assert.equal(sent.length, 2, 'stops at the clear, never reads the third page')
  assert.deepEqual(sent[0], { sessionId: 'sess-1', direction: 'tail', limit: 200 })
  assert.deepEqual(sent[1], { sessionId: 'sess-1', direction: 'before', cursor: { epoch: 'e', sequence: 5 }, limit: 200 })
})

test('bridge: clear and send build the envelope and pass Orca refusals on', async () => {
  const ok = fakeOrca()
  assert.deepEqual(await ok.bridge.clear('sess-1'), { ok: true, value: { state: 'completed', replacementSessionId: null } })
  assert.deepEqual(await ok.bridge.send('sess-1', 'hello'), { ok: true, value: null })
  const [clear, send] = ok.calls()
  assert.equal(clear.method, 'agentSession.conversationCommand')
  assert.equal(clear.params.command, 'clear')
  assert.equal(clear.params.envelope.sessionId, 'sess-1')
  assert.equal(clear.params.envelope.expectedRuntimeFence, null)
  assert.equal(clear.params.envelope.payloadFingerprint, 'fp:agentSession.conversationCommand:{"command":"clear"}')
  assert.equal(send.method, 'agentSession.send')
  assert.deepEqual(send.params.body, { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'hello' }] })

  assert.equal((ok.bridge as { close?: unknown }).close, undefined, 'the plugin never closes a chat')

  const refused = fakeOrca({ send: { ok: false, refusal: { code: 'agent_send_unverified_lineage' } } })
  const answer = await refused.bridge.send('sess-1', 'x')
  assert.ok(!answer.ok && !answer.interface)
  assert.match(!answer.ok ? answer.reason : '', /agent_send_unverified_lineage/)

  const failedClear = fakeOrca({ clear: { ok: true, value: { command: 'clear', state: 'failed', error: 'agent busy' } } })
  const cleared = await failedClear.bridge.clear('sess-1')
  assert.ok(!cleared.ok && cleared.refused && /agent busy/.test(cleared.reason))
})

test('bridge: a method Orca does not know is an interface mismatch', async () => {
  const { bridge } = fakeOrca({ throwOn: 'agentSession.conversationCommand' })
  const answer = await bridge.clear('sess-1')
  assert.ok(!answer.ok && answer.interface)
})

test('orcaAppPaths finds the app the worker runs in', () => {
  assert.deepEqual(orcaAppPaths('/nowhere/Foo.app/Contents/MacOS/Foo'), {
    node: '/nowhere/Foo.app/Contents/MacOS/Foo',
    out: '/nowhere/Foo.app/Contents/Resources/app.asar.unpacked/out'
  })
  assert.equal(orcaAppPaths('/usr/local/bin/node').out, '/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out')
})

test('bridge P1-2: a read cut short by a missing or stuck cursor is reported incomplete', async () => {
  const msg = (n: number) => item(n, { kind: 'message', role: 'user', blocks: [{ type: 'text', text: `m${n}` }] })
  const noCursor = page([msg(5)], true)
  ;(noCursor.page.window as { nextCursor: unknown }).nextCursor = null
  const missing = await fakeOrca({ pages: [noCursor] }).bridge.history('s')
  assert.ok(missing.ok && !missing.value.complete)
  assert.match(missing.ok ? missing.value.incompleteReason ?? '' : '', /没给下一页的位置/)

  const stuck = page([msg(5)], true)
  const again = await fakeOrca({ pages: [stuck, stuck, stuck] }).bridge.history('s')
  assert.ok(again.ok && !again.value.complete)
  assert.match(again.ok ? again.value.incompleteReason ?? '' : '', /没有往前走/)
})

test('bridge P1-2: a long chat read up to enough text is complete and marked trimmed', async () => {
  const long = (n: number) => item(n, { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: 'x'.repeat(100 * 1024) }] })
  const { bridge, calls } = fakeOrca({ pages: [page([long(9)], true), page([long(8)], true), page([long(7)], false)] })
  const answer = await bridge.history('s')
  assert.ok(answer.ok && answer.value.complete && answer.value.trimmed)
  assert.equal(calls().length, 2, 'stops once older content would be cut anyway')
})

test('bridge P1-3: items sharing one sequence are kept by itemId, in Orca order, each once', async () => {
  const reply = (i: number) => ({ itemId: `r${i}`, sequence: 7, sequenceIndex: i, body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: `part ${i}` }] } })
  const user = item(6, { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'q' }] })
  const first = page([reply(0), reply(1), reply(2)], true)
  first.page.window.nextCursor = { epoch: 'e', sequence: 7 }
  const second = page([user, reply(0)], false)
  const answer = await fakeOrca({ pages: [first, second] }).bridge.history('s')
  assert.ok(answer.ok)
  if (!answer.ok) return
  assert.deepEqual(answer.value.items.map((i) => i.itemId), ['i6', 'r0', 'r1', 'r2'])
  assert.deepEqual(answer.value.items.map((i) => i.order), [0, 1, 2, 3])
})

test('bridge P3: a clear without `completed` is passed on as it is; a refusal is marked refused', async () => {
  const unknown = await fakeOrca({ clear: { ok: true, value: { command: 'clear', state: 'unknown' } } }).bridge.clear('s')
  assert.ok(unknown.ok)
  assert.equal(unknown.ok ? unknown.value.state : null, 'unknown')
  const refused = await fakeOrca({ clear: { ok: false, refusal: { code: 'agent_session_busy' } } }).bridge.clear('s')
  assert.ok(!refused.ok && refused.refused && !refused.interface)
})

test('bridge R2 P2-3: a record Orca replaced as too large, after the last /clear, makes the read incomplete', async () => {
  const msg = (n: number) => item(n, { kind: 'message', role: 'user', blocks: [{ type: 'text', text: `m${n}` }] })
  const tooLarge = (n: number) => item(n, { kind: 'status', text: 'This part of the chat was too large to show.', presentation: 'history-item-too-large' })
  const after = await fakeOrca({ pages: [page([item(3, { kind: 'status', presentation: 'context-cleared' }), tooLarge(4), msg(5)], true)] }).bridge.history('s')
  assert.ok(after.ok && !after.value.complete)
  assert.match(after.ok ? after.value.incompleteReason ?? '' : '', /有一条记录太大/)
  // A shortened message is the same.
  const short = { ...msg(4), shortened: true }
  const cut = await fakeOrca({ pages: [page([short, msg(5)], false)] }).bridge.history('s')
  assert.ok(cut.ok && !cut.value.complete)
  // Before the last /clear it does not matter.
  const before = await fakeOrca({ pages: [page([tooLarge(2), item(3, { kind: 'status', presentation: 'context-cleared' }), msg(5)], true)] }).bridge.history('s')
  assert.ok(before.ok && before.value.complete)
})

test('bridge R2 P3: only an answer that says no is a refusal; a missing result is not', async () => {
  const none = await fakeOrca({ clear: null }).bridge.clear('s')
  assert.deepEqual(none, { ok: true, value: { state: null, replacementSessionId: null } })
  const unknown = await fakeOrca({ clear: { ok: true, value: { command: 'clear', state: 'unknown', error: 'timed out' } } }).bridge.clear('s')
  assert.ok(unknown.ok && unknown.value.state === 'unknown')
  const sendNone = await fakeOrca({ send: null }).bridge.send('s', 'x')
  assert.ok(!sendNone.ok && !sendNone.refused && !sendNone.interface)
})

test('bridge: names reads each chat’s own name, read-only, from Orca’s record store', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'ccacc-fake-userdata-'))
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(userData, 'agent-session-domain.db'))
  db.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT)')
  const insert = db.prepare('INSERT INTO agent_session_records VALUES (?, ?)')
  insert.run('bot-home', JSON.stringify({ conversationName: 'Home', conversationNameSource: 'user' }))
  insert.run('chat-auto', JSON.stringify({ conversationName: '修登录' }))
  insert.run('chat-unnamed', JSON.stringify({}))
  db.close()
  const { bridge } = fakeOrca({ userData })
  const answer = await bridge.names(['bot-home', 'chat-auto', 'chat-unnamed', 'missing'])
  assert.deepEqual(answer, {
    ok: true,
    value: {
      'bot-home': { name: 'Home', source: 'user' },
      'chat-auto': { name: '修登录', source: null },
      'chat-unnamed': { name: null, source: null },
      missing: null
    }
  })
  // No record store there: an interface mismatch, so nothing is named after a guess.
  const none = await fakeOrca({ userData: join(userData, 'nope') }).bridge.names(['x'])
  assert.ok(!none.ok && none.interface)
})
