// Runs one call against Orca's internal chat RPCs, under Orca's own Node:
//   ELECTRON_RUN_AS_NODE=1 <Orca.app>/Contents/MacOS/Orca orca-bridge.cjs <outDir> <op> <argsJson> <answerPath>
// `outDir` is the app's app.asar.unpacked/out. The answer is written to <answerPath> as JSON
// before the process exits (stdout may be cut short at exit):
//   { ok: true, value } | { ok: false, interface: boolean, reason }
// `interface: true` means this Orca does not offer what the plugin expects (a module, an export or
// a method is missing, or the call's shape is refused): the plugin then falls back to a new chat.
//
// These are Orca internals (no public contract): every module and export is checked before use.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const [outDir, op, argsJson, answerPath] = process.argv.slice(2)

function finish(answer) {
  try {
    fs.writeFileSync(answerPath, JSON.stringify(answer), { mode: 0o600 })
  } finally {
    process.exit(0)
  }
}

function mismatch(reason) {
  return { ok: false, interface: true, reason }
}

function load(relative, names) {
  const file = path.join(outDir, relative)
  if (!fs.existsSync(file)) throw Object.assign(new Error(`没有 ${relative}`), { mismatch: true })
  const mod = require(file)
  for (const name of names) {
    if (mod[name] === undefined) throw Object.assign(new Error(`${relative} 没有导出 ${name}`), { mismatch: true })
  }
  return mod
}

function modules() {
  return {
    client: load('cli/runtime/client.js', ['RuntimeClient']),
    mutation: load('shared/agent-session/lifecycle/operations/structured-agent-session-mutation.js', [
      'createStructuredAgentSessionOperationId',
      'structuredAgentSessionPayloadFingerprint'
    ]),
    command: load('shared/agent-session/conversation-context/agent-session-conversation-command.js', [
      'agentSessionConversationCommandFields',
      'AGENT_SESSION_CONVERSATION_COMMAND_TIMEOUT_MS'
    ])
  }
}

// Codes that say the host does not know the method or refused the shape of the call.
const MISMATCH_CODES = new Set(['method_not_found', 'invalid_params', 'invalid_argument', 'incompatible_runtime', 'structured_agent_session_unsupported'])

function failure(error) {
  if (error && error.mismatch) return mismatch(error.message)
  const code = error && typeof error.code === 'string' ? error.code : ''
  const message = String((error && error.message) || error).slice(0, 400)
  if (MISMATCH_CODES.has(code) || MISMATCH_CODES.has(message)) return mismatch(code ? `${code}：${message}` : message)
  return { ok: false, interface: false, reason: code && code !== message ? `${code}：${message}` : message }
}

/** A mutation answer: `{ ok: true, value }`, or `{ ok: false, refusal }` when Orca refused it. */
function refusalText(result) {
  const refusal = result && result.refusal
  if (!refusal) return 'Orca 拒绝了这个操作'
  return [refusal.code, refusal.reason, refusal.message].filter((v) => typeof v === 'string' && v).join('：') || JSON.stringify(refusal).slice(0, 300)
}

function envelope(m, method, sessionId, fields) {
  return {
    sessionId,
    clientOperationId: m.mutation.createStructuredAgentSessionOperationId(() => crypto.randomUUID()),
    expectedRuntimeFence: null,
    payloadFingerprint: m.mutation.structuredAgentSessionPayloadFingerprint({ method, sessionId, fields })
  }
}

const PAGE_LIMIT = 200
/** A safety stop only: hitting it means the read is not complete, and the chat is not cleared. */
const MAX_PAGES = 2000
const MAX_RAW_CHARS = 256 * 1024 * 1024
/**
 * The handoff keeps the newest ~100 KB. Once the conversation text read so far is at least this many
 * characters (a lower bound of its UTF-8 size), everything older would be cut anyway: the read stops
 * there on purpose and still counts as complete.
 */
const ENOUGH_TEXT_CHARS = 150 * 1024

function isTooLarge(body) {
  return !!body && body.kind === 'status' && body.presentation === 'history-item-too-large'
}

function isContextCleared(item) {
  return item && item.body && item.body.kind === 'status' && item.body.presentation === 'context-cleared'
}

/** Characters of user and assistant text an item adds to the handoff (a lower bound). */
function textChars(body) {
  if (!body || body.kind !== 'message' || (body.role !== 'user' && body.role !== 'assistant') || !Array.isArray(body.blocks)) return 0
  let n = 0
  for (const block of body.blocks) if (block && block.type === 'text' && typeof block.text === 'string') n += block.text.length
  return n
}

async function history(m, client, sessionId) {
  // Pages arrive newest first; inside a page Orca gives items in order, and several items can share a
  // sequence (a group). Items are kept by itemId, in Orca's order.
  const pages = []
  const seen = new Set()
  let raw = 0
  let text = 0
  let cursor
  let first = null
  let stop = null
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES) {
      stop = { complete: false, reason: `翻了 ${MAX_PAGES} 页还没读到头` }
      break
    }
    const params = cursor ? { sessionId, direction: 'before', cursor, limit: PAGE_LIMIT } : { sessionId, direction: 'tail', limit: PAGE_LIMIT }
    const answer = (await client.call('agentSession.history', params)).result
    if (!answer || answer.ok === false) return { ok: false, interface: false, reason: refusalText(answer) }
    const p = answer.page
    if (!p || !Array.isArray(p.items) || !p.window) return mismatch('agentSession.history 的返回里没有 page.items')
    if (first === null) first = answer
    const kept = []
    let foundClear = false
    for (const item of p.items) {
      if (typeof item.sequence !== 'number' || !item.body) continue
      const id = typeof item.itemId === 'string' ? item.itemId : `${item.sequence}:${typeof item.sequenceIndex === 'number' ? item.sequenceIndex : kept.length}`
      if (seen.has(id)) continue
      seen.add(id)
      kept.push({ itemId: id, sequence: item.sequence, body: item.body, ...(item.shortened === true ? { shortened: true } : {}) })
      raw += JSON.stringify(item.body).length
      text += textChars(item.body)
      if (isContextCleared(item)) foundClear = true
    }
    pages.push(kept)
    if (foundClear) {
      stop = { complete: true, reason: 'clear' }
      break
    }
    if (!p.hasOlder) {
      stop = { complete: true, reason: 'start' }
      break
    }
    if (text >= ENOUGH_TEXT_CHARS) {
      stop = { complete: true, reason: 'enough' }
      break
    }
    if (raw > MAX_RAW_CHARS) {
      stop = { complete: false, reason: '记录太大，读到上限还没读到头' }
      break
    }
    const next = p.window.nextCursor
    if (!next) {
      stop = { complete: false, reason: 'Orca 没给下一页的位置' }
      break
    }
    if (cursor && JSON.stringify(next) === JSON.stringify(cursor)) {
      stop = { complete: false, reason: 'Orca 给的下一页位置没有往前走' }
      break
    }
    cursor = next
  }
  const items = pages.reverse().flat()
  items.forEach((item, index) => (item.order = index))
  // Orca puts a placeholder in place of a record too big to send (history-item-too-large), and cuts
  // a message it had to shorten: either after the last /clear means the conversation is not all here.
  if (stop.complete) {
    let start = 0
    items.forEach((item, index) => {
      if (isContextCleared(item)) start = index + 1
    })
    const missing = items.slice(start).find((item) => isTooLarge(item.body) || (item.shortened && item.body && item.body.kind === 'message'))
    if (missing) stop = { complete: false, reason: '有一条记录太大，Orca 没给出它的完整内容' }
  }
  const head = first.page
  const provider = first.providerSession
  return {
    ok: true,
    value: {
      items,
      complete: stop.complete,
      incompleteReason: stop.complete ? null : stop.reason,
      trimmed: stop.reason === 'enough',
      providerSessionId: provider && typeof provider.id === 'string' ? provider.id : null,
      working: head.working === true || (Array.isArray(head.queuedMessages) && head.queuedMessages.length > 0),
      newestSequence: head.window && head.window.newest ? head.window.newest.sequence : null
    }
  }
}

function chatNames(userDataPath, ids) {
  if (typeof userDataPath !== 'string' || !userDataPath) throw Object.assign(new Error('RuntimeClient 没有 userDataPath'), { mismatch: true })
  const path = require('path').join(userDataPath, 'agent-session-domain.db')
  if (!fs.existsSync(path)) throw Object.assign(new Error(`找不到 Orca 的会话记录 ${path}`), { mismatch: true })
  let sqlite
  try {
    sqlite = require('node:sqlite')
  } catch {
    throw Object.assign(new Error('这个 Orca 的 Node 没有 node:sqlite'), { mismatch: true })
  }
  const db = new sqlite.DatabaseSync(path, { readOnly: true })
  try {
    const query = db.prepare(
      "SELECT json_extract(record_json,'$.conversationName') AS name, json_extract(record_json,'$.conversationNameSource') AS source FROM agent_session_records WHERE session_id=? AND json_valid(record_json)"
    )
    const names = {}
    for (const id of ids) {
      const row = query.get(id)
      names[id] = row ? { name: typeof row.name === 'string' && row.name.trim() ? row.name : null, source: typeof row.source === 'string' ? row.source : null } : null
    }
    return names
  } catch (error) {
    throw Object.assign(new Error(`读 Orca 的会话记录失败：${error.message}`), { mismatch: /no such (table|column)/.test(String(error.message)) })
  } finally {
    db.close()
  }
}

async function main() {
  let args
  try {
    args = JSON.parse(argsJson || '{}')
  } catch {
    return finish({ ok: false, interface: false, reason: '参数不是 JSON' })
  }
  let m
  try {
    m = modules()
  } catch (error) {
    return finish(failure(error))
  }
  if (op === 'probe') return finish({ ok: true, value: null })
  try {
    const client = new m.client.RuntimeClient()
    if (op === 'history') return finish(await history(m, client, args.sessionId))
    if (op === 'clear') {
      const method = 'agentSession.conversationCommand'
      const fields = m.command.agentSessionConversationCommandFields('clear')
      const params = { envelope: envelope(m, method, args.sessionId, fields), ...fields }
      const answer = (await client.call(method, params, { timeoutMs: m.command.AGENT_SESSION_CONVERSATION_COMMAND_TIMEOUT_MS + 5000 })).result
      // Only an answer that says no is a refusal; a missing answer leaves it unknown, to be checked.
      if (answer && answer.ok === false) return finish({ ok: false, interface: false, refused: true, reason: refusalText(answer) })
      if (!answer) return finish({ ok: true, value: { state: null, replacementSessionId: null } })
      const value = answer.value || {}
      if (value.error && value.state !== 'unknown') return finish({ ok: false, interface: false, refused: true, reason: String(value.error).slice(0, 400) })
      // Only `completed` says the clear happened; anything else is passed on as it is, to be checked.
      return finish({
        ok: true,
        value: {
          state: typeof value.state === 'string' ? value.state : null,
          replacementSessionId: typeof value.replacementSessionId === 'string' ? value.replacementSessionId : null
        }
      })
    }
    if (op === 'send') {
      const method = 'agentSession.send'
      const fields = { body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: String(args.text) }] } }
      const params = { envelope: envelope(m, method, args.sessionId, fields), ...fields }
      const answer = (await client.call(method, params)).result
      if (answer && answer.ok === false) return finish({ ok: false, interface: false, refused: true, reason: refusalText(answer) })
      if (!answer) return finish({ ok: false, interface: false, reason: 'Orca 没有给出发送的结果' })
      return finish({ ok: true, value: null })
    }
    if (op === 'names') {
      // Each chat's own name, read-only from Orca's record store (agent-session-domain.db in Orca's
      // data folder, the one this client talks to). The listing's titles are not the chat's name:
      // a bot chat is listed under its bot's name.
      const ids = Array.isArray(args.sessionIds) ? args.sessionIds.filter((id) => typeof id === 'string') : []
      return finish({ ok: true, value: chatNames(client.userDataPath, ids) })
    }
    return finish({ ok: false, interface: true, reason: `不认识的操作 ${op}` })
  } catch (error) {
    return finish(failure(error))
  }
}

main().catch((error) => finish(failure(error)))
