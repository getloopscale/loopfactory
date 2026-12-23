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

// Both ends must be token boundaries. Never take two segments out of a longer path or URL.
const repositoryToken = new RegExp(
  String.raw`(?<!\S)(${locationPrefix.source}|(?:or|ou)\s+)?` +
    /["'`“<]?(?:https:\/\/github\.com\/)?([\w-]+\/[\w.-]*[\w-])\/?["'`”>]?[.,;:!?]?(?=\s|$)/.source,
  'gi',
)

function existingIssue(starter: string, details: string) {
  // "Open issue 42" navigates, but a number after an explicit creation request
  // can start the problem description. An explicit reference (#42, URL) still wins.
  const creating = /\b(?:create|file|crie|criar|new|nova)\b/i.test(starter)
  if (!creating && /^\d+\b/.test(details)) return !/^\d+\s+(?:errors?|erros?)\b/i.test(details)
  const reference = details.replace(leadingLocation, '').replace(/^["'`“<]/, '')
  if (/^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/issues\/\d+\b/i.test(reference)) return true
  const number = reference.replace(
    /^(?:https:\/\/github\.com\/)?[\w-]+\/[\w.-]+["'`”>]?[,:;\s]*/i,
    '',
  )
  return /^(?:#|(?:nº|número|number)\s*#?)\s*\d+\b/i.test(number)
}

const titleMarker =
  /\b(?:(?:titled|called|intitulada)\b|(?:with|com)\s+(?:(?:the|o)\s+)?(?:title|título)\b(?:\s*:)?|(?:title|título)\s*:)/gi
const separatedTitle = new RegExp(
  String.raw`(?:[,;\n]|\b(?:and|e)\s)\s*` + titleMarker.source,
  'gi',
)
const leadingTitle = new RegExp(String.raw`^(?:(?:and|e)\s+)?` + titleMarker.source, 'i')
const hasTitle = new RegExp(titleMarker.source, 'i')
const leadingRepository = new RegExp('^' + repositoryToken.source, 'i')

/** A quoted term can start a longer sentence. Require a complete destination
 * or a title field immediately after the quote before leaving the body. */
function followsQuotedBody(suffix: string, allowTitle: boolean) {
  const after = suffix.replace(/^[,;.\s]+/, '').replace(/^(?:and|e)\s+/i, '')
  const title = allowTitle && leadingTitle.exec(after)
  if (
    title &&
    (/\b(?:titled|intitulada)$/i.test(title[0]) ||
      title[0].endsWith(':') ||
      /^\s*["“'`]/.test(after.slice(title[0].length)))
  )
    return true
  const destination = leadingRepository.exec(after)
  if (!destination?.[1]) return false
  const rest = after.slice(destination[0].length).trim()
  return !rest || (allowTitle && leadingTitle.test(rest))
}

/** Keep field offsets into the original request. Only a closing quote or a separate
 * title field ends body prose, even when it mentions a repository or another issue. */
function withoutBodyText(details: string, fields: string, bodies: RegExpExecArray[]) {
  let result = ''
  let cursor = 0
  for (const body of bodies) {
    if (body.index < cursor) continue
    const start = body.index + body[0].length
    const quoted = /^\s*:?\s*(?:"[^"]*"|“[^”]*”|'[^']*'|`[^`]*`)/.exec(details.slice(start))
    // When the request already supplied a title, words like "called" inside the
    // description cannot introduce a second title or expose a repository in its prose.
    const allowTitle = !hasTitle.test(result + fields.slice(cursor, body.index))
    const complete =
      quoted && followsQuotedBody(details.slice(start + quoted[0].length), allowTitle)
    let end = fields.length
    if (quoted && complete) {
      end = start + quoted[0].length
    } else if (allowTitle) {
      // In prose, "called" can describe something else. Look for a quoted
      // value or an explicit title label, skipping ambiguous mentions.
      for (const next of fields.slice(start).matchAll(separatedTitle)) {
        const value = details.slice(start + next.index + next[0].length)
        if (/\b(?:title|título)\b/i.test(next[0]) || /^\s*["“'`]/.test(value)) {
          end = start + next.index
          break
        }
      }
    }
    result += fields.slice(cursor, start) + ' '.repeat(end - start)
    cursor = end
  }
  return result + fields.slice(cursor)
}

/** A failed request is a draft for review. Leave uncertain fields for the owner. */
export function issueDraft(request: string) {
  const text = request.trim()
  const starter =
    /^(?:(?:please|por favor|can you|could you|você pode|pode|i want to|quero),?\s+)?(?:create|open|file|crie|criar|abra|abrir)\s+(?:(?:a|an|uma|um|small|simple|new|github|pequena|simples|nova)\s+)*issue\b/i.exec(
      text,
    )
  if (!starter) return
  const details = text.slice(starter[0].length).trim()
  if (existingIssue(starter[0], details)) return

  // Keep clause boundaries outside quoted titles, even if they contain words like "body".
  const fields = details.replace(/"[^"\n]*"|“[^”\n]*”|'[^'\n]*'|`[^`\n]*`/g, (value) =>
    /^(?:https:\/\/github\.com\/)?[\w-]+\/[\w.-]+\/?$/i.test(value.slice(1, -1))
      ? value
      : ' '.repeat(value.length),
  )
  const bodies = [
    ...fields.matchAll(
      /\b(?:with|com|and|e)\s+(?:(?:the|a|o)\s+)?(?:body|description|descrição|corpo)\b|\b(?:body|description|descrição|corpo)\s*:/gi,
    ),
  ]
  const requestFields = withoutBodyText(details, fields, bodies)
  const titles = [...requestFields.matchAll(titleMarker)]
  const first = Math.min(titles[0]?.index ?? fields.length, bodies[0]?.index ?? fields.length)
  const repositories = new Set<string>()
  const destinations: number[] = []
  for (const match of requestFields.matchAll(repositoryToken)) {
    const [, location, name] = match
    if (match.index >= first && !location) continue
    if (location) destinations.push(match.index)
    repositories.add(name)
  }
  const repository = repositories.size === 1 ? [...repositories][0]! : ''
  if (titles.length !== 1) return { repository, title: '' }

  const marker = titles[0]!
  const start = marker.index + marker[0].length
  const end = Math.min(
    bodies.find((part) => part.index >= start)?.index ?? fields.length,
    destinations.find((index) => index >= start) ?? fields.length,
  )
  const raw = details.slice(start, end).trim()
  const value = (end < fields.length ? raw.replace(/\s+(?:and|e)$/i, '') : raw)
    .replace(/[,;.]$/, '')
    .trim()
  // A quoted title has a clear end even if the following destination is invalid.
  const quoted = /^(?:"[^"]+"|“[^”]+”|'[^']+'|`[^`]+`)/.exec(value)
  if (quoted) {
    const rest = value.slice(quoted[0].length).trim()
    const title = !rest || leadingLocation.test(rest) ? quoted[0].slice(1, -1).trim() : ''
    return { repository, title }
  }
  return { repository, title: /["“”`\n/]|^'/.test(value) ? '' : value }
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
