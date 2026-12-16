// Turns a Claude Code transcript (`~/.claude/projects/*/<sessionId>.jsonl`) into the markdown
// handoff a new session reads after an account switch. Pure: no file system, no Orca.
//
// The output is built from an allowlist: only user prompts, assistant text, assistant tool calls
// and (truncated) tool results are copied, field by field. Every other record type and every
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
}

export const DEFAULT_MAX_CONVERSATION_BYTES = 100 * 1024
export const DEFAULT_MAX_TOOL_RESULT_BYTES = 2 * 1024
export const DEFAULT_MAX_TOOL_INPUT_BYTES = 2 * 1024

export const PLACEHOLDER_EMAIL = '[old-account-email]'
export const PLACEHOLDER_ACCOUNT = '[old-account-id]'
export const PLACEHOLDER_ORG = '[old-org-id]'
export const PLACEHOLDER_SESSION = '[old-session-id]'
/** Matches any placeholder above; redaction never looks inside one. */
const PLACEHOLDER_PATTERN = '\\[old-(?:account-email|account-id|org-id|session-id)\\]'

export const OMITTED_NOTE = '(earlier conversation omitted)'

export const HANDOFF_HEADER = [
  '# previous context',
  '',
  'This is the earlier conversation in this worktree, handed over from another session.',
  'Read it, then continue the work from where it left off. Tool results are shortened and',
  'some identifiers are replaced with placeholders in square brackets.',
  ''
].join('\n')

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
function fenced(text: string): string {
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}\n${text}\n${fence}`
}

/** One rendered message of the conversation, already scrubbed. */
type Chunk = string

/**
 * Renders the conversation chunks, oldest first. Allowlist: `type: "user"` records (prompt text and
 * tool results) and `type: "assistant"` records (text and tool calls). Meta user records (Claude
 * Code's own injected notes) and thinking blocks are skipped.
 */
export function conversationChunks(
  records: readonly JsonObject[],
  redact: (text: string) => string,
  options: HandoffOptions = {}
): Chunk[] {
  const maxResult = options.maxToolResultBytes ?? DEFAULT_MAX_TOOL_RESULT_BYTES
  const maxInput = options.maxToolInputBytes ?? DEFAULT_MAX_TOOL_INPUT_BYTES
  const chunks: Chunk[] = []
  for (const record of records) {
    const type = record.type
    if (type !== 'user' && type !== 'assistant') continue
    if (record.isMeta === true) continue
    const message = record.message
    if (!isObject(message)) continue
    const content = message.content
    if (type === 'user') {
      if (typeof content === 'string') {
        if (content.trim()) chunks.push(`## User\n\n${redact(content)}`)
        continue
      }
      if (!Array.isArray(content)) continue
      const texts: string[] = []
      const results: string[] = []
      for (const block of content) {
        if (!isObject(block)) continue
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          texts.push(redact(block.text))
        } else if (block.type === 'tool_result') {
          const body = truncate(redact(toolResultText(block.content)), maxResult)
          const label = block.is_error === true ? 'Tool error' : 'Tool result'
          results.push(`**${label}**\n\n${fenced(body)}`)
        }
      }
      if (texts.length > 0) chunks.push(`## User\n\n${texts.join('\n\n')}`)
      if (results.length > 0) chunks.push(results.join('\n\n'))
      continue
    }
    // assistant
    if (typeof content === 'string') {
      if (content.trim()) chunks.push(`## Assistant\n\n${redact(content)}`)
      continue
    }
    if (!Array.isArray(content)) continue
    const parts: string[] = []
    for (const block of content) {
      if (!isObject(block)) continue
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        parts.push(redact(block.text))
      } else if (block.type === 'tool_use') {
        const name = typeof block.name === 'string' ? redact(block.name) : 'tool'
        const input = truncate(redact(compactJson(block.input)), maxInput)
        parts.push(`**Tool call** \`${name}\`\n\n${fenced(input)}`)
      }
      // thinking, redacted_thinking and anything else: skipped.
    }
    if (parts.length > 0) chunks.push(`## Assistant\n\n${parts.join('\n\n')}`)
  }
  return chunks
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
