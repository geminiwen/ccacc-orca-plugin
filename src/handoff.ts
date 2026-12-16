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
  /** The login's display and full names (`oauthAccount.displayName`, `fullName`). */
  names?: readonly string[]
  /** `oauthAccount.organizationName`. */
  orgNames?: readonly string[]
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
export const PLACEHOLDER_NAME = '[old-account-name]'
export const PLACEHOLDER_ORG_NAME = '[old-org-name]'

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
 * The account identifiers the transcript itself records (Claude Code's session-owner records carry
 * `accountUuid` and `organizationUuid`; some carry an `emailAddress`). Read from any record,
 * at any depth, so a new record shape still contributes its ids.
 */
export function identifiersInTranscript(records: readonly JsonObject[]): {
  accountIds: string[]
  orgIds: string[]
  emails: string[]
  names: string[]
  orgNames: string[]
} {
  const accountIds = new Set<string>()
  const orgIds = new Set<string>()
  const emails = new Set<string>()
  const names = new Set<string>()
  const orgNames = new Set<string>()
  const visit = (value: Json, depth: number): void => {
    if (depth > 8) return
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    if (!isObject(value)) return
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === 'string' && child) {
        if (key === 'accountUuid') accountIds.add(child)
        else if (key === 'organizationUuid') orgIds.add(child)
        else if (key === 'emailAddress' || key === 'email') emails.add(child)
        else if (key === 'displayName' || key === 'fullName') names.add(child)
        else if (key === 'organizationName') orgNames.add(child)
      } else if (key !== 'message') {
        // Conversation bodies are not identity sources: an email someone typed is not the account's.
        visit(child, depth + 1)
      }
    }
  }
  for (const record of records) visit(record, 0)
  return {
    accountIds: [...accountIds],
    orgIds: [...orgIds],
    emails: [...emails],
    names: [...names],
    orgNames: [...orgNames]
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** The spellings an identifier can take in a transcript: as written, URL-encoded, and a UUID without hyphens. */
export function variants(value: string): string[] {
  const out = new Set([value])
  try {
    out.add(encodeURIComponent(value))
  } catch {
    // a lone surrogate: no encoded form
  }
  out.add(value.replace(/@/g, '%40'))
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    out.add(value.replace(/-/g, ''))
  }
  return [...out]
}

// Names are matched as whole words against Latin letters and digits, so a name such as "Max" never
// eats "Math.max" or "maximum", while a CJK name next to other CJK text is still replaced.
const WORD_BEFORE = '(?<![A-Za-z0-9_])'
const WORD_AFTER = '(?![A-Za-z0-9_])'

/**
 * Replaces every identifier (in every spelling `variants` gives) with its placeholder, ignoring
 * case. Longest first, so no id hides in another.
 */
export function makeRedactor(identity: OldIdentity): (text: string) => string {
  const pairs: { value: string; placeholder: string; word: boolean }[] = []
  const add = (values: readonly string[] | undefined, placeholder: string, word = false): void => {
    for (const value of values ?? []) {
      const trimmed = value.trim()
      // Names are word-bounded, so a two-character name (common in Chinese) is safe to match.
      if (trimmed.length < (word ? 2 : 3)) continue
      for (const spelling of variants(trimmed)) pairs.push({ value: spelling, placeholder, word })
    }
  }
  add(identity.emails, PLACEHOLDER_EMAIL)
  add(identity.accountIds, PLACEHOLDER_ACCOUNT)
  add(identity.orgIds, PLACEHOLDER_ORG)
  add([identity.sessionId], PLACEHOLDER_SESSION)
  add(identity.orgNames, PLACEHOLDER_ORG_NAME, true)
  add(identity.names, PLACEHOLDER_NAME, true)
  pairs.sort((a, b) => b.value.length - a.value.length)
  if (pairs.length === 0) return (text) => text
  const byLower = new Map<string, string>()
  for (const pair of pairs) {
    if (!byLower.has(pair.value.toLowerCase())) byLower.set(pair.value.toLowerCase(), pair.placeholder)
  }
  const pattern = new RegExp(
    pairs
      .map(({ value, word }) => (word ? `${WORD_BEFORE}${escapeRegExp(value)}${WORD_AFTER}` : escapeRegExp(value)))
      .join('|'),
    'giu'
  )
  return (text) => text.replace(pattern, (match) => byLower.get(match.toLowerCase()) ?? match)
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
    orgIds: [...identity.orgIds, ...found.orgIds],
    names: [...(identity.names ?? []), ...found.names],
    orgNames: [...(identity.orgNames ?? []), ...found.orgNames]
  })
  const chunks = conversationChunks(records, redact, options)
  const { kept, omitted } = keepNewest(
    chunks,
    options.maxConversationBytes ?? DEFAULT_MAX_CONVERSATION_BYTES
  )
  const body = [HANDOFF_HEADER, ...(omitted ? [OMITTED_NOTE] : []), ...kept].join('\n\n')
  // A last pass over everything: the header is fixed text, but this keeps the guarantee simple.
  return { markdown: `${redact(body)}\n`, messages: kept.length, omitted }
}
