// Turns a Claude Code transcript (`~/.claude/projects/*/<sessionId>.jsonl`) into the markdown
// handoff a new session reads after an account switch. Pure: no file system, no Orca.
//
// The file is a work record, not a dialogue: the user's requests, the tool calls and (truncated)
// results, and only the newest of Claude's replies. It is built from an allowlist: only those are
// copied, field by field. Every other record type and every
// metadata field is never read into the output. The old account's identifiers are then replaced
// in every copied string, before anything is truncated, so a cut can never leave half of one.

/** The old account's identifiers to scrub, plus the old session id. */
export interface OldIdentity {
  sessionId: string
  emails: readonly string[]
  accountIds: readonly string[]
  orgIds: readonly string[]
}

export interface HandoffOptions {
  /** Most bytes (UTF-8) of conversation kept, newest first. Default 100 KB. */
  maxConversationBytes?: number
  /** Most bytes (UTF-8) of one tool result. Default 2 KB. */
  maxToolResultBytes?: number
  /** Most bytes (UTF-8) of one tool call's input. Default 2 KB. */
  maxToolInputBytes?: number
  /** How many of Claude's newest replies are kept. Default 2. */
  keepReplies?: number
}

export const DEFAULT_MAX_CONVERSATION_BYTES = 100 * 1024
export const DEFAULT_MAX_TOOL_RESULT_BYTES = 2 * 1024
export const DEFAULT_MAX_TOOL_INPUT_BYTES = 2 * 1024
/** How many of Claude's replies are kept: the newest ones. Earlier replies are left out. */
export const DEFAULT_KEEP_REPLIES = 2

export const PLACEHOLDER_EMAIL = '[redacted-email]'
export const PLACEHOLDER_ACCOUNT = '[redacted-account-id]'
export const PLACEHOLDER_ORG = '[redacted-org-id]'
export const PLACEHOLDER_SESSION = '[redacted-session-id]'
/** Matches any placeholder above; redaction never looks inside one. */
const PLACEHOLDER_PATTERN = '\\[redacted-(?:email|account-id|org-id|session-id)\\]'

/**
 * The file only says what it is: a work record. What to do with it (carry on, or read and reply
 * 已接上) is in the prompt that names the file, never in the file.
 */
function header(where: string): string {
  return [
    `# Earlier work in ${where}`,
    '',
    `Notes from an earlier Claude Code session in ${where}: what the user asked for, the tool calls`,
    'made with the start of their output, and the latest replies. Long output is shortened, and',
    'values shown as [redacted-…] were removed.',
  ].join('\n')
}

export const HANDOFF_HEADER = header('this worktree')
export const CHAT_HANDOFF_HEADER = header('this chat')

export const OMITTED_NOTE = '(earlier work omitted)'
/** Where an earlier handoff (its prompt, the read of its file, the reply 已接上) was left out. */
export const EARLIER_HANDOFF_NOTE = '(work before this point was carried over from an earlier session and is not repeated here)'

/** The first prompt of a new terminal session. */
export function handoffPrompt(path: string): string {
  return `${path} holds notes from an earlier session in this worktree. Read it, then pick the work up from where it stopped.`
}

/** The message sent into a cleared chat. */
export function chatHandoffPrompt(path: string): string {
  return `这个聊天之前的工作记录在 ${path}，请读一下，读完只回复「已接上」。这一轮不要往飞书或其他外部渠道发消息。`
}

/** Prompts this plugin sends, current and earlier versions; group 1 is the file path. */
const PROMPT_PATTERNS = [
  /^(.+?\.md) holds notes from an earlier session in this worktree\./,
  /^这个聊天之前的工作记录在 (.+?\.md)，请读一下/,
  // 0.1.6 and earlier
  /^Read (.+?\.md) — it is the previous context of the work in this worktree/,
  /^这是账号切换后的上下文交接[\s\S]*?读取 (.+?\.md)（这个聊天在切换账号之前的对话记录）/
]

/** The handoff file a message names, when the message is one of this plugin's handoff prompts. */
export function handoffPathInPrompt(text: string): string | null {
  const trimmed = text.trim()
  for (const pattern of PROMPT_PATTERNS) {
    const match = pattern.exec(trimmed)
    if (match) return match[1]!
  }
  return null
}

/** A chat's reply to a handoff prompt that says nothing else. */
function isBareAck(text: string): boolean {
  return /^已接上[。.!！]?$/.test(text.trim())
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type JsonObject = { [key: string]: Json }

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Parses JSONL text; lines that are not JSON objects are skipped. */
export function parseTranscript(text: string): JsonObject[] {
  const records: JsonObject[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const value: unknown = JSON.parse(trimmed)
      if (isObject(value)) records.push(value)
    } catch {
      // A torn last line (the session was writing) or junk: skip it.
    }
  }
  return records
}

/**
 * The account ids Claude Code's `session-owner` records state: their top-level `accountUuid`,
 * `organizationUuid` and `emailAddress`. Nothing else in the transcript is read as identity, so a
 * tool result's `email` or `displayName` field never becomes a word to scrub.
 */
export function identifiersInTranscript(records: readonly JsonObject[]): {
  accountIds: string[]
  orgIds: string[]
  emails: string[]
} {
  const accountIds = new Set<string>()
  const orgIds = new Set<string>()
  const emails = new Set<string>()
  for (const record of records) {
    if (record.type !== 'session-owner') continue
    if (typeof record.accountUuid === 'string' && record.accountUuid) accountIds.add(record.accountUuid)
    if (typeof record.organizationUuid === 'string' && record.organizationUuid) orgIds.add(record.organizationUuid)
    if (typeof record.emailAddress === 'string' && record.emailAddress) emails.add(record.emailAddress)
  }
  return { accountIds: [...accountIds], orgIds: [...orgIds], emails: [...emails] }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** The spellings an identifier can take in a transcript: as written, URL-encoded (component and form), and a UUID without hyphens. */
export function variants(value: string): string[] {
  const out = new Set([value])
  try {
    out.add(encodeURIComponent(value))
  } catch {
    // a lone surrogate: no encoded form
  }
  out.add(value.replace(/@/g, '%40'))
  // application/x-www-form-urlencoded, as URLSearchParams writes it: ' → %27, + → %2B, space → +.
  out.add(new URLSearchParams({ v: value }).toString().slice(2))
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    out.add(value.replace(/-/g, ''))
  }
  return [...out]
}

/**
 * Replaces every identifier (in every spelling `variants` gives) with its placeholder, ignoring
 * case. Longest first, so no id hides in another. Idempotent: text already inside a placeholder is
 * matched as that placeholder first and left as it is, so a second pass changes nothing.
 */
export function makeRedactor(identity: OldIdentity): (text: string) => string {
  const pairs: { value: string; placeholder: string }[] = []
  const add = (values: readonly string[], placeholder: string): void => {
    for (const value of values) {
      const trimmed = value.trim()
      if (trimmed.length < 3) continue
      for (const spelling of variants(trimmed)) pairs.push({ value: spelling, placeholder })
    }
  }
  add(identity.emails, PLACEHOLDER_EMAIL)
  add(identity.accountIds, PLACEHOLDER_ACCOUNT)
  add(identity.orgIds, PLACEHOLDER_ORG)
  add([identity.sessionId], PLACEHOLDER_SESSION)
  pairs.sort((a, b) => b.value.length - a.value.length)
  if (pairs.length === 0) return (text) => text
  const byLower = new Map<string, string>()
  for (const pair of pairs) {
    if (!byLower.has(pair.value.toLowerCase())) byLower.set(pair.value.toLowerCase(), pair.placeholder)
  }
  const pattern = new RegExp(
    `(${PLACEHOLDER_PATTERN})|${pairs.map(({ value }) => escapeRegExp(value)).join('|')}`,
    'gi'
  )
  return (text) =>
    text.replace(pattern, (match, placeholder: string | undefined) =>
      placeholder ? placeholder : (byLower.get(match.toLowerCase()) ?? match)
    )
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function byteLength(text: string): number {
  return encoder.encode(text).length
}

/** The first `maxBytes` bytes of `text`, never splitting a character. */
function headBytes(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text)
  if (bytes.length <= maxBytes) return text
  return decoder.decode(bytes.subarray(0, maxBytes)).replace(/�+$/, '')
}

/** The last `maxBytes` bytes of `text`, never splitting a character. */
function tailBytes(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text)
  if (bytes.length <= maxBytes) return text
  return decoder.decode(bytes.subarray(bytes.length - maxBytes)).replace(/^�+/, '')
}

/** At most `maxBytes` bytes, the cut note included. */
export function truncate(text: string, maxBytes: number): string {
  const size = byteLength(text)
  if (size <= maxBytes) return text
  // The note's length depends on the number it carries; size it for the largest possible cut.
  const noteBytes = byteLength(`\n… (${size} more bytes cut)`)
  const head = headBytes(text, Math.max(0, maxBytes - noteBytes))
  return `${head}\n… (${size - byteLength(head)} more bytes cut)`
}

/** Text of a tool result's `content`: a string, or text blocks (images become a marker). */
function toolResultText(content: Json | undefined): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!isObject(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[image]')
  }
  return parts.join('\n')
}

function compactJson(value: Json | undefined): string {
  try {
    return JSON.stringify(value ?? {}) ?? '{}'
  } catch {
    return '{}'
  }
}

/** A fenced block whose fence is longer than any backtick run inside. */
export function fenced(text: string): string {
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}\n${text}\n${fence}`
}

/** One piece of the record, already scrubbed, before it is rendered. */
type Piece = { kind: 'request' | 'reply' | 'tool' | 'note'; text: string }
/** One rendered piece of the record. */
type Chunk = string

/**
 * Leaves out every reply but the newest `keepReplies`, and renders the rest, oldest first. A run of
 * tool pieces gets one "## Actions" heading, on its first piece.
 */
export function renderPieces(pieces: readonly Piece[], keepReplies: number = DEFAULT_KEEP_REPLIES): Chunk[] {
  const replies = pieces.filter((p) => p.kind === 'reply')
  const dropped = new Set(replies.slice(0, Math.max(0, replies.length - keepReplies)))
  const chunks: Chunk[] = []
  let previous: Piece['kind'] | null = null
  for (const piece of pieces) {
    if (dropped.has(piece)) continue
    if (piece.kind === 'request') chunks.push(`## Request\n\n${piece.text}`)
    else if (piece.kind === 'reply') chunks.push(`## Reply\n\n${piece.text}`)
    else if (piece.kind === 'tool') chunks.push(previous === 'tool' ? piece.text : `## Actions\n\n${piece.text}`)
    else chunks.push(piece.text)
    previous = piece.kind
  }
  return chunks
}

/**
 * Tracks this plugin's own earlier handoffs inside a record, so they are left out, not nested: the
 * prompt, any tool call whose input names its file (and that call's result), and a bare 已接上.
 * One note marks where each was.
 */
function earlierHandoffs() {
  const paths: string[] = []
  return {
    /** True when `text` is a handoff prompt: it is left out and a note piece takes its place. */
    isPrompt(text: string): boolean {
      const path = handoffPathInPrompt(text)
      if (path === null) return false
      paths.push(path)
      return true
    },
    readsFile(input: Json | undefined): boolean {
      if (paths.length === 0) return false
      const json = compactJson(input)
      return paths.some((path) => json.includes(JSON.stringify(path).slice(1, -1)))
    },
    isAck(text: string): boolean {
      return paths.length > 0 && isBareAck(text)
    }
  }
}

const NOTE_PIECE: Piece = { kind: 'note', text: EARLIER_HANDOFF_NOTE }

/**
 * The record's pieces, oldest first. Allowlist: `type: "user"` records (prompt text and tool
 * results) and `type: "assistant"` records (text and tool calls). Meta user records (Claude Code's
 * own injected notes) and thinking blocks are skipped.
 */
export function transcriptPieces(
  records: readonly JsonObject[],
  redact: (text: string) => string,
  options: HandoffOptions = {}
): Piece[] {
  const maxResult = options.maxToolResultBytes ?? DEFAULT_MAX_TOOL_RESULT_BYTES
  const maxInput = options.maxToolInputBytes ?? DEFAULT_MAX_TOOL_INPUT_BYTES
  const earlier = earlierHandoffs()
  const droppedCalls = new Set<string>()
  const pieces: Piece[] = []
  const request = (text: string): void => {
    if (!text.trim()) return
    if (earlier.isPrompt(text)) pieces.push(NOTE_PIECE)
    else pieces.push({ kind: 'request', text: redact(text) })
  }
  const reply = (text: string): void => {
    if (!text.trim() || earlier.isAck(text)) return
    pieces.push({ kind: 'reply', text: redact(text) })
  }
  for (const record of records) {
    const type = record.type
    if (type !== 'user' && type !== 'assistant') continue
    if (record.isMeta === true) continue
    const message = record.message
    if (!isObject(message)) continue
    const content = message.content
    if (type === 'user') {
      if (typeof content === 'string') {
        request(content)
        continue
      }
      if (!Array.isArray(content)) continue
      const texts: string[] = []
      for (const block of content) {
        if (!isObject(block)) continue
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          texts.push(block.text)
        } else if (block.type === 'tool_result') {
          if (typeof block.tool_use_id === 'string' && droppedCalls.has(block.tool_use_id)) continue
          const body = truncate(redact(toolResultText(block.content)), maxResult)
          const label = block.is_error === true ? 'Tool error' : 'Tool result'
          pieces.push({ kind: 'tool', text: `**${label}**\n\n${fenced(body)}` })
        }
      }
      if (texts.length > 0) request(texts.join('\n\n'))
      continue
    }
    // assistant
    if (typeof content === 'string') {
      reply(content)
      continue
    }
    if (!Array.isArray(content)) continue
    const texts: string[] = []
    for (const block of content) {
      if (!isObject(block)) continue
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        texts.push(block.text)
      } else if (block.type === 'tool_use') {
        if (earlier.readsFile(block.input)) {
          if (typeof block.id === 'string') droppedCalls.add(block.id)
          continue
        }
        const name = typeof block.name === 'string' ? redact(block.name) : 'tool'
        const input = truncate(redact(compactJson(block.input)), maxInput)
        pieces.push({ kind: 'tool', text: `**Tool call** \`${name}\`\n\n${fenced(input)}` })
      }
      // thinking, redacted_thinking and anything else: skipped.
    }
    if (texts.length > 0) reply(texts.join('\n\n'))
  }
  return pieces
}

/** The rendered chunks of a transcript, see transcriptPieces and renderPieces. */
export function conversationChunks(
  records: readonly JsonObject[],
  redact: (text: string) => string,
  options: HandoffOptions = {}
): Chunk[] {
  return renderPieces(transcriptPieces(records, redact, options), options.keepReplies)
}

/** Keeps the newest chunks within `maxBytes`, cutting from the oldest side at a message boundary. */
export function keepNewest(chunks: readonly Chunk[], maxBytes: number): { kept: Chunk[]; omitted: boolean } {
  const separator = byteLength('\n\n')
  const kept: Chunk[] = []
  let total = 0
  for (let i = chunks.length - 1; i >= 0; i--) {
    const chunk = chunks[i]!
    const size = byteLength(chunk) + separator
    if (total + size > maxBytes) {
      if (kept.length === 0) {
        // The newest message alone is too big: keep its end.
        kept.unshift(tailBytes(chunk, Math.max(0, maxBytes - separator)))
      }
      return { kept, omitted: true }
    }
    kept.unshift(chunk)
    total += size
  }
  return { kept, omitted: false }
}

/** The whole handoff markdown for one transcript. */
export function buildHandoff(
  transcriptText: string,
  identity: OldIdentity,
  options: HandoffOptions = {}
): { markdown: string; messages: number; omitted: boolean } {
  const records = parseTranscript(transcriptText)
  const found = identifiersInTranscript(records)
  const redact = makeRedactor({
    sessionId: identity.sessionId,
    emails: [...identity.emails, ...found.emails],
    accountIds: [...identity.accountIds, ...found.accountIds],
    orgIds: [...identity.orgIds, ...found.orgIds]
  })
  const chunks = conversationChunks(records, redact, options)
  const { kept, omitted } = keepNewest(
    chunks,
    options.maxConversationBytes ?? DEFAULT_MAX_CONVERSATION_BYTES
  )
  // Every copied string was redacted before it was cut; the joins add only fixed text. No final
  // pass over the whole body: it could only grow already-capped tool results.
  const body = [HANDOFF_HEADER, ...(omitted ? [OMITTED_NOTE] : []), ...kept].join('\n\n')
  return { markdown: `${body}\n`, messages: kept.length, omitted }
}

// ---------------------------------------------------------------------------------------------
// Orca chat history (agentSession.history items) instead of a Claude transcript

/** One item of an Orca chat's stored history: its sequence and its body as Orca keeps it. */
export interface ChatHistoryItem {
  sequence: number
  body: unknown
  itemId?: string
  /** Its place in Orca's order; several items can share a sequence. */
  order?: number
}

/** Whether an item is the divider Orca writes when the chat's context is cleared (/clear). */
export function isContextCleared(item: ChatHistoryItem): boolean {
  return isObject(item.body) && item.body.kind === 'status' && item.body.presentation === 'context-cleared'
}

/** Orca's order: by sequence, then by the order Orca gave items that share one. */
function inOrcaOrder(items: readonly ChatHistoryItem[]): ChatHistoryItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.sequence - b.item.sequence || (a.item.order ?? a.index) - (b.item.order ?? b.index))
    .map(({ item }) => item)
}

/**
 * The items after the last context-cleared divider, in Orca's order. Orca keeps the records from
 * before a /clear; they are what the person chose to drop, so they never reach a handoff.
 */
export function itemsAfterLastClear(items: readonly ChatHistoryItem[]): ChatHistoryItem[] {
  const sorted = inOrcaOrder(items)
  let start = 0
  sorted.forEach((item, index) => {
    if (isContextCleared(item)) start = index + 1
  })
  return sorted.slice(start)
}

/** The sequence of the last context-cleared divider, or null. */
export function lastClearSequence(items: readonly ChatHistoryItem[]): number | null {
  let last: number | null = null
  for (const item of items) if (isContextCleared(item) && (last === null || item.sequence > last)) last = item.sequence
  return last
}

function blockTexts(blocks: Json | undefined): string[] {
  if (!Array.isArray(blocks)) return []
  const out: string[] = []
  for (const block of blocks) {
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) out.push(block.text)
  }
  return out
}

/**
 * Renders chat items like a transcript, from an allowlist: user and assistant messages (text
 * blocks), and tool calls (name, compact input, the start of their output). Reasoning, status rows,
 * turn markers, agent starts and every other kind are skipped; sender and device fields are never read.
 * An earlier handoff in the chat is left out, with a note where it was (see earlierHandoffs).
 */
export function chatChunks(
  items: readonly ChatHistoryItem[],
  redact: (text: string) => string,
  options: HandoffOptions = {}
): Chunk[] {
  const maxResult = options.maxToolResultBytes ?? DEFAULT_MAX_TOOL_RESULT_BYTES
  const maxInput = options.maxToolInputBytes ?? DEFAULT_MAX_TOOL_INPUT_BYTES
  const earlier = earlierHandoffs()
  const pieces: Piece[] = []
  for (const item of items) {
    const body = item.body
    if (!isObject(body)) continue
    if (body.kind === 'message') {
      const text = blockTexts(body.blocks).join('\n\n')
      if (!text.trim()) continue
      if (body.role === 'user') {
        if (earlier.isPrompt(text)) pieces.push(NOTE_PIECE)
        else pieces.push({ kind: 'request', text: redact(text) })
      } else if (body.role === 'assistant') {
        if (!earlier.isAck(text)) pieces.push({ kind: 'reply', text: redact(text) })
      }
      // reasoning and any other role: skipped, like thinking blocks in a transcript.
      continue
    }
    if (body.kind === 'tool-call') {
      if (earlier.readsFile(body.input)) continue
      const name = typeof body.name === 'string' ? redact(body.name) : 'tool'
      const input = truncate(redact(compactJson(body.input)), maxInput)
      const parts = [`**Tool call** \`${name}\`\n\n${fenced(input)}`]
      const output = isObject(body.output) ? body.output.head : body.output
      if (typeof output === 'string' && output.trim()) {
        parts.push(`**Tool result**\n\n${fenced(truncate(redact(output), maxResult))}`)
      }
      pieces.push({ kind: 'tool', text: parts.join('\n\n') })
    }
  }
  return renderPieces(pieces, options.keepReplies)
}

/**
 * The handoff markdown for an Orca chat: only what follows the last /clear, scrubbed like a
 * transcript handoff and cut to the newest ~100 KB. `messages` 0 means there is nothing to hand
 * over. A chat handed over before has that handoff left out, with a note where it was; the earlier
 * file is not read.
 */
export function buildChatHandoff(
  items: readonly ChatHistoryItem[],
  identity: OldIdentity,
  options: HandoffOptions & { omittedBefore?: boolean } = {}
): { markdown: string; messages: number; omitted: boolean } {
  const redact = makeRedactor(identity)
  const chunks = chatChunks(itemsAfterLastClear(items), redact, options)
  const kept = keepNewest(chunks, options.maxConversationBytes ?? DEFAULT_MAX_CONVERSATION_BYTES)
  const omitted = kept.omitted || options.omittedBefore === true
  const body = [CHAT_HANDOFF_HEADER, ...(omitted ? [OMITTED_NOTE] : []), ...kept.kept].join('\n\n')
  return { markdown: `${body}\n`, messages: kept.kept.length, omitted }
}
