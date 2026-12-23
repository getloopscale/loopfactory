import type {
  AgentRole,
  ChatDetail,
  ChatMessageView,
  ChatModel,
  ChatSummary,
  RepositoryView,
} from '../../shared/panel'

import { del, get, post, put } from './api'
import { en, type Copy } from './copy/en'
import { ACTING, repoChanges, toolNameOf } from './guides'

/** The agents the owner can talk to, as the picker names them. */
export const MODELS: { id: ChatModel; name: string }[] = [
  { id: 'openrouter', name: 'OpenRouter' },
  { id: 'codex', name: 'ChatGPT' },
]

export const AGENT_PATH: Record<ChatModel, string> = {
  openrouter: '/api/agents/chat',
  codex: '/api/agents/chat-codex',
}

/**
 * The agent is asked one message at a time and keeps nothing between them, so the conversation travels
 * inside the message. This is what separates it from the new message, so the page can show only the latter.
 */
export const NEW_MESSAGE = 'Nova mensagem do dono:\n'

const HISTORY_MESSAGES = 20
const HISTORY_CHARS = 1500

/** The text of a message, whatever else its parts carry. */
export function textOf(message: Pick<ChatMessageView, 'parts'>): string {
  return message.parts
    .map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .join('')
}

const locationPrefix =
  /(?:in|on|em|no|na|for|para)\s+(?:(?:the|o|a)\s+)?(?:(?:repository|repo|repositório)\s+)?/i
const leadingLocation = new RegExp('^' + locationPrefix.source, 'i')

function existingIssue(starter: string, details: string) {
  // A bare number can identify an issue to open. A numeric description can
  // start with any number, including an HTTP status.
  const bare = /^\d+\b[.,!?;:]?\s*/.exec(details)
  if (bare && !/\b(?:create|file|crie|criar|new|nova)\b/i.test(starter)) {
    // “Open issue N” and “abra a issue N” identify an existing issue
    // regardless of what the owner wants to do with it.
    if (!/\b(?:an|uma|um)\s/i.test(starter)) return true
    const rest = details.slice(bare[0].length)
    if (!rest || /^(?:and|e|please|por favor)\b/i.test(rest) || leadingRepository.test(rest))
      return true
  }
  const reference = details.replace(leadingLocation, '').replace(/^["'`“<]/, '')
  if (/^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/issues\/\d+\b/i.test(reference)) return true
  const number = reference.replace(
    /^(?:https:\/\/github\.com\/)?[\w-]+\/[\w.-]+["'`”>]?[,:;\s]*/i,
    '',
  )
  return /^(?:#|(?:nº|número|number)\s*#?)\s*\d+\b/i.test(number)
}

const quoted = /"(?:\\.|[^"\\])*"|“[^”]*”|(?<!\w)'(?:\\.|[^'\\]|(?<=\w)'(?=\w))*'|`[^`]*`/
const completeQuote = new RegExp('^(?:' + quoted.source + ')$')
const quotedValue = new RegExp('^(?:' + quoted.source + ')')
const titleMarker =
  /\b(?:(?:titled|called|intitulada)\b|(?:with|com)\s+(?:(?:the|o)\s+)?(?:title|título)\b(?:\s*:)?|(?:title|título)\s*:)/
const bodyMarker =
  /\b(?:(?:with|com)\s+(?:(?:the|a|o)\s+)?(?:body|description|descrição|corpo)\b\s*:?|(?:and|e)\s+(?:body|description|descrição|corpo)\b(?=\s*["“'`])|(?:body|description|descrição|corpo)\s*:)/
const repositoryMarker = /(?<!\S)(?:repository|repo|repositório)\s*:/
// Quoted values are atomic. Only field markers outside them can start a new field.
const fieldToken = new RegExp(
  `(?:${quoted.source})|(${bodyMarker.source})|(${titleMarker.source})|(${repositoryMarker.source})`,
  'gi',
)
const repoName = /["'`“<]?(?:https:\/\/github\.com\/)?([\w-]+\/[\w.-]*[\w-])\/?["'`”>]?/
const completeRepository = new RegExp(`^${repoName.source}[.!?]?$`, 'i')
const leadingRepository = new RegExp(
  `^(?:${locationPrefix.source})?${repoName.source}(?=[,;.?!]?(?:\\s|$))`,
  'i',
)
const destination = new RegExp(
  `(?:^|\\s)${locationPrefix.source}${repoName.source}(?:\\s+(?:or|ou)\\s+${repoName.source})?[.,;:!?]?$`,
  'i',
)
const closedBody = new RegExp(
  `^(?:${quoted.source})(?:\\s+${locationPrefix.source}${repoName.source})?[.,;!?]?$`,
  'i',
)

type IssueField = 'request' | 'body' | 'title' | 'repository'

const fieldLabel =
  /^(?:(repository|repo|repositório)|(title|título)|body|description|corpo|descrição)\s*:\s*(.*)$/i

const separator = new RegExp(`(?:${quoted.source})|([,;]\\s*)`, 'g')

function* labelledFields(line: string) {
  let start = 0
  for (const token of line.matchAll(separator)) {
    if (!token[1]) continue
    const next = token.index + token[0].length
    if (!fieldLabel.test(line.slice(next))) continue
    yield line.slice(start, token.index).trim()
    start = next
  }
  yield line.slice(start)
}

// After prose, a separator alone cannot turn "with title text missing" into
// a field. Require a label, a complete quoted value, or a joined title clause.
function endsBody(before: string, marker: string, after: string) {
  const closed = closedBody.test(before.replace(/\s+(?:and|e)\s*$/i, '').trim())
  const joined = /\b(?:and|e)\s+$/i.test(before)
  if (!closed && !joined && !/[,;]\s*$/.test(before)) return false
  if (marker.endsWith(':')) return true
  if (/^(?:titled|intitulada)$/i.test(marker))
    return closed || completeQuote.test(after.trim().replace(/[.!?]$/, ''))
  if (!/^(?:with|com)\s/i.test(marker)) return false
  const value = after.trim()
  const literal = quotedValue.exec(value)?.[0]
  if (!literal) return joined && (closed || !destination.test(value))
  const tail = value.slice(literal.length).trim()
  return (
    /^[.!?]?$/.test(tail) ||
    destination.exec(tail)?.index === 0 ||
    (/^[,;]/.test(tail) && fieldLabel.test(tail.slice(1).trimStart()))
  )
}

// Keep the body marker and its quoted value on one logical line so that
// embedded labels never reach the line parser.
function requestLines(text: string) {
  let result = ''
  let cursor = 0
  for (const token of text.matchAll(fieldToken)) {
    if (!token[1]) continue
    const start = token.index + token[0].length
    const value = text.slice(start).trimStart()
    if (!/^["“'`]/.test(value) || value.startsWith('```')) continue
    const literal = quotedValue.exec(value)?.[0]
    result += text.slice(cursor, start)
    // An unfinished quote owns the rest of the request.
    if (!literal) return result.split(/\r?\n/)
    cursor = text.length - value.length + literal.length
    result += text.slice(start, cursor).replace(/\r?\n/g, ' ')
  }
  return (result + text.slice(cursor)).split(/\r?\n/)
}

/** A failed request is a draft for review. Leave uncertain fields for the owner. */
export function issueDraft(request: string) {
  const text = request.trim()
  const starter =
    /^(?:(?:please|por favor|can you|could you|você pode|pode|i want to|quero),?\s+)*(?:create|open|file|crie|criar|abra|abrir)\s+(?:(?:a|an|uma|um|small|simple|new|github|pequena|simples|nova)\s+)*issue\b/i.exec(
      text,
    )
  if (!starter) return
  const remainder = text.slice(starter[0].length)
  const details = remainder.trim()
  if (existingIssue(starter[0], details)) return

  const lines = requestLines(remainder)
  const inline: string[] = []
  const fence = /^(?:```|~~~)/
  const explicit = { repository: '', title: '' }
  const afterBody = { repository: '', title: '' }
  let bodyIndent: number | undefined
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    const indent = i === 0 ? 0 : lines[i].search(/\S/)
    if (fence.test(line) || (bodyIndent !== undefined && indent > bodyIndent)) break
    if (!fieldLabel.test(line)) {
      if (bodyIndent !== undefined) break
      inline.push(line)
      if ([...line.matchAll(fieldToken)].some((token) => token[1])) {
        if (/```|~~~/.test(line)) break
        bodyIndent = indent
      }
      continue
    }
    for (const part of labelledFields(line)) {
      const [, repo, heading, value] = fieldLabel.exec(part)!
      if (!repo && !heading) {
        bodyIndent = indent
        if (quotedValue.test(value) && !fence.test(value)) inline.push(part)
        continue
      }
      const next = lines[i + 1]?.trim()
      let field = value
      if (!value && next && !fieldLabel.test(next) && !fence.test(next)) {
        field = next
        i++
      }
      // Labels after the body may supply missing fields, never replace a request.
      const target = bodyIndent === undefined ? explicit : afterBody
      if (repo) target.repository ||= completeRepository.exec(field)?.[1] ?? ''
      else target.title ||= completeQuote.test(field) ? field.slice(1, -1) : field
    }
    if (bodyIndent !== undefined && /```|~~~/.test(line)) break
  }
  const draft = inlineDraft(inline.join(' '), explicit.repository, afterBody.repository)
  return {
    repository: explicit.repository || draft.repository,
    title: explicit.title || draft.title || afterBody.title,
  }
}

function inlineDraft(details: string, repository: string, labelledRepository: string) {
  let bodyDestination = ''
  let ambiguousTitle = false
  let titleField = ''
  let field: IssueField = 'request'
  let start = 0

  function readField(raw: string, kind: IssueField) {
    const value = raw.trim()
    if (kind === 'body') {
      bodyDestination = closedBody.exec(value)?.[1] ?? ''
      return
    }
    if (kind === 'repository') {
      repository = completeRepository.exec(value)?.[1] ?? ''
      return
    }
    if (kind === 'request') {
      if (!/\s(?:or|ou)\s/i.test(value))
        repository ||= leadingRepository.exec(value)?.[1] ?? destination.exec(value)?.[1] ?? ''
      return
    }

    titleField = value
  }

  for (const token of details.matchAll(fieldToken)) {
    const [, body, heading, repo] = token
    if (!body && !heading && !repo) continue
    const before = details.slice(start, token.index)
    const next = token.index + token[0].length
    if (field === 'body') {
      if (body || (heading && titleField) || (repo && repository)) continue
      if (!endsBody(before, token[0], details.slice(next))) continue
    }
    if (field === 'title' && heading) {
      if (/\b(?:or|ou)\s*$/i.test(before)) ambiguousTitle = true
      continue
    }
    const value = before
      .trimEnd()
      .replace(/\s+(?:and|e)$/i, '')
      .replace(/[,;]$/, '')
    readField(value, field)
    field = body ? 'body' : heading ? 'title' : 'repository'
    start = next
  }
  readField(details.slice(start), field)

  // Resolve the title last. An explicit destination anywhere in the request
  // leaves a phrase like "in owner/repo" inside the title intact.
  const literal = quotedValue.exec(titleField)?.[0]
  const rest = titleField.slice(literal?.length ?? 0).trim()
  if (literal && /^(?:or|ou)\b/i.test(rest)) ambiguousTitle = true
  repository ||= labelledRepository || bodyDestination
  const suffix = !repository && destination.exec(rest)
  if (suffix && !suffix[2] && (!literal || ambiguousTitle || suffix.index === 0))
    repository = suffix[1]
  if (ambiguousTitle) return { repository, title: '' }
  if (literal) return { repository, title: literal.slice(1, -1) }
  const title = suffix ? titleField.slice(0, suffix.index).trim() : titleField
  return { repository, title: /^["“'`]|\n/.test(title) ? '' : title }
}

/** Only the latest request counts. Looking something up alone is not an answer. */
export function hasReply(messages: ChatMessageView[], status: 'done' | 'error' = 'done'): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role === 'user') break
    if (message.role !== 'assistant') continue
    // A failed stream may have printed progress before reaching an approval.
    if (status === 'done' && textOf(message).trim()) return true
    if (
      message.parts.some(
        (part) =>
          ACTING.has(toolNameOf(part) ?? '') &&
          (part.state === 'output-available' || part.state === 'output-denied'),
      )
    )
      return true
  }
  return false
}

/** Extract only the GitHub link from startJobTool's confirmation, never arbitrary tool output. */
export function openedIssue(part: Record<string, unknown>): string | undefined {
  if (
    toolNameOf(part) !== 'start_job' ||
    part.state !== 'output-available' ||
    typeof part.output !== 'string'
  )
    return undefined
  return /^Opened (https:\/\/github\.com\/[\w-]+\/[\w.-]+\/issues\/[1-9]\d*) and started the factory on it\.$/.exec(
    part.output,
  )?.[1]
}

/**
 * What to send to the agent: the end of the conversation so far, then what the owner just wrote. A
 * `preface` (where the owner is, for a guide) always goes first, set apart from the new message.
 */
export function promptWith(history: ChatMessageView[], text: string, preface?: string): string {
  const lines = history
    .filter((m) => m.role !== 'system')
    .map((m) => ({ who: m.role === 'user' ? 'dono' : 'assistente', text: textOf(m).trim() }))
    .filter((m) => m.text !== '')
    .slice(-HISTORY_MESSAGES)
    .map((m) => `[${m.who}]: ${m.text.slice(0, HISTORY_CHARS)}`)
  if (lines.length === 0 && !preface) return text
  const before =
    lines.length === 0 ? '' : `Conversa até aqui, a mais antiga primeiro:\n${lines.join('\n')}\n\n`
  return `${preface ? `${preface}\n\n` : ''}${before}${NEW_MESSAGE}${text}`
}

/** A message as the owner should see it: a user message loses the history that rode along with it. */
export function displayed<M extends { role: string; parts: Record<string, unknown>[] }>(
  message: M,
): M {
  if (message.role !== 'user') return message
  return {
    ...message,
    parts: message.parts.map((part) => {
      if (part.type !== 'text' || typeof part.text !== 'string') return part
      const at = part.text.lastIndexOf(NEW_MESSAGE)
      return at === -1 ? part : { ...part, text: part.text.slice(at + NEW_MESSAGE.length) }
    }),
  }
}

/** The pinned conversations and the others, each the one touched last first. */
export function groupChats(chats: ChatSummary[], filter = '', untitled = en.menu.newChat) {
  const needle = filter.trim().toLowerCase()
  const shown = chats.filter(
    (c) => needle === '' || (c.title || untitled).toLowerCase().includes(needle),
  )
  return { pinned: shown.filter((c) => c.pinned), recent: shown.filter((c) => !c.pinned) }
}

// A reopened page must wait for the previous page's full transcript write before reading it.
const pendingSaves = new Map<string, Promise<ChatSummary>>()

export const chatApi = {
  create: (model: ChatModel) => post<ChatSummary>('/api/panel/chats', { model }),
  load: async (id: string) => {
    // The writer reports any error. In either case, read the last committed transcript.
    const pending = pendingSaves.get(id)
    if (pending) await Promise.allSettled([pending])
    return get<ChatDetail>(`/api/panel/chats/${id}`)
  },
  save: async (id: string, messages: ChatMessageView[]) => {
    if (handed?.id === id) handed = undefined
    const write = put<ChatSummary>(`/api/panel/chats/${id}/messages`, { messages })
    pendingSaves.set(id, write)
    try {
      return await write
    } finally {
      if (pendingSaves.get(id) === write) pendingSaves.delete(id)
    }
  },
  patch: (id: string, patch: { title?: string; pinned?: boolean; model?: ChatModel }) =>
    put<ChatSummary>(`/api/panel/chats/${id}`, patch),
  remove: (id: string) => del<{ removed: boolean }>(`/api/panel/chats/${id}`),
}

/**
 * The conversation the page just kept, for the page that opens at its address. A new conversation gets its
 * address once its first answer is finished, and the page there is another one: without this it would start by
 * loading, and the answer the owner was reading would vanish and come back.
 */
let handed: { id: string; messages: ChatMessageView[]; model: ChatModel } | undefined

export const handOver = (id: string, messages: ChatMessageView[], model: ChatModel) => {
  handed = { id, messages, model }
}

/** What was handed over for this conversation, if it is the one just kept. */
export const handedOver = (id: string | undefined) =>
  handed && handed.id === id ? handed : undefined

export type Connection = {
  connected: boolean
  login:
    | { status: 'idle' }
    | { status: 'waiting'; userCode: string; verificationUri: string }
    | { status: 'error'; message: string }
}

type Approval = { title: string; request: string }
type Args = Record<string, unknown>
type Approvals = Copy['approvals']

const text = (v: unknown) => String(v ?? '')

/** What each tool that changes something says to the owner before it runs. */
const APPROVALS: Record<string, (a: Args, t: Approvals, repo?: RepositoryView) => Approval> = {
  retry_task: (a, t) => ({
    title: t.retryTask.title,
    request: t.retryTask.request(String(a.id)),
  }),
  request_changes: (a, t) => ({
    title: t.requestChanges.title,
    request: t.requestChanges.request(String(a.id), text(a.note)),
  }),
  start_issue: (a, t) => ({
    title: t.startIssue.title,
    request: t.startIssue.request(String(a.repository), String(a.issueNumber)),
  }),
  start_job: (a, t) => ({
    title: t.startJob.title,
    request: t.startJob.request(String(a.repository), String(a.title), text(a.body).slice(0, 600)),
  }),
  approve_task: (a, t) => ({
    title: t.approveTask.title,
    request: t.approveTask.request(String(a.id)),
  }),
  update_repository: (a, t, repo) => {
    const { repository, ...patch } = a
    const lines = repoChanges(repo, patch, t.fields)
    return {
      title: t.updateRepository.title,
      request: t.updateRepository.request(
        String(repository),
        lines.length > 0 ? lines.map((l) => `- ${l}`).join('\n') : t.nothingChanges,
      ),
    }
  },
  create_plan: (a, t) => ({
    title: t.createPlan.title,
    request: t.createPlan.request(String(a.repository), text(a.goal).slice(0, 600)),
  }),
  create_plan_issues: (a, t) => ({
    title: t.createPlanIssues.title,
    request: t.createPlanIssues.request(String(a.planId), Boolean(a.start)),
  }),
  resolve_finding: (a, t) => ({
    title: t.resolveFinding.title,
    request:
      t.resolveFinding.actions[text(a.action)] ??
      t.resolveFinding.other(text(a.action), String(a.id)),
  }),
  update_agent_settings: (a, t) => {
    const roles = Object.keys(t.updateAgentSettings.roles) as AgentRole[]
    const name = (role: AgentRole) => t.updateAgentSettings.roles[role]
    const lines = roles
      .filter((role) => role in a && a[role] !== undefined)
      .map((role) =>
        a[role] === null
          ? t.updateAgentSettings.backToDefault(name(role))
          : t.updateAgentSettings.chosen(name(role), String(a[role])),
      )
    const extra = roles.flatMap((role) =>
      (['models', 'efforts'] as const).flatMap((kind) => {
        const map = a[kind] as Record<string, unknown> | undefined
        if (!map || map[role] === undefined) return []
        const what = kind === 'models' ? t.updateAgentSettings.model : t.updateAgentSettings.effort
        return [
          t.updateAgentSettings.detail(
            name(role),
            what,
            map[role] === null ? null : String(map[role]),
          ),
        ]
      }),
    )
    const all = [...lines, ...extra]
    return {
      title: t.updateAgentSettings.title,
      request: t.updateAgentSettings.request(all.length > 0 ? all.join('\n') : t.nothingChanges),
    }
  },
  acknowledge_watch: (a, t) => ({
    title: t.acknowledgeWatch.title,
    request: t.acknowledgeWatch.request(String(a.id)),
  }),
}

/**
 * What the owner is asked to approve, in words, for the tools that change something. `repo` is the
 * repository's current settings, when known, so a save can show what it changes as "before → after".
 */
export function describeApproval(
  toolName: string | undefined,
  input: unknown,
  repo?: RepositoryView,
  t: Approvals = en.approvals,
): Approval {
  const args = (input && typeof input === 'object' ? input : {}) as Args
  const describe = toolName ? APPROVALS[toolName] : undefined
  return describe
    ? describe(args, t, repo)
    : { title: toolName ?? t.fallbackTitle, request: JSON.stringify(input, null, 2) ?? '' }
}
