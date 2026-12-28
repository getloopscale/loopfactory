import { Button } from '@getloopscale/ui'
import { MessageSquare } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useAgent } from 'loopzero/client'

import type { ChatMessageView, ChatModel } from '../../../shared/panel'
import {
  AGENT_PATH,
  chatApi,
  displayed,
  handedOver,
  handOver,
  hasReply,
  promptWith,
  textOf,
} from '../../lib/chat'
import { useChatgptConnection } from '../../lib/chatgpt-connection'
import { useChats } from '../../lib/chats'
import { useCopy } from '../../lib/copy'

import { NewJob, type CreatedJob } from '../NewJob'
import { ChatgptConnect } from './ChatgptConnect'
import { FollowScroll } from './FollowScroll'
import { ModelPicker } from './ModelPicker'
import { Messages } from './Messages'
import { Pending } from './Pending'
import { MessageBox } from './MessageBox'

// A stream can fail before the agent has requested approval for start_issue.
function requestsLabel(request: ChatMessageView | undefined) {
  if (!request) return false
  return /^(?:add|apply|adicionar|adicione|aplicar|aplique)\s+(?:(?:the|a)\s+)?(?:factory\s+label|(?:etiqueta|label)\s+factory)\b/i.test(
    textOf(request).trim(),
  )
}

/**
 * A conversation with the factory's assistant, or the empty one that starts a new. What was said before
 * comes from the database; what is said now streams from the agent. After every answer the whole thing is
 * kept, and a new conversation is created at that moment and gets its own address.
 */
export function ChatView({ chatId }: { chatId?: string }) {
  const navigate = useNavigate()
  const { t } = useCopy()
  const { reload } = useChats()
  // The conversation this page continues, when the page before it kept it a moment ago: nothing to load.
  const [handed] = useState(() => handedOver(chatId))
  const [model, setModel] = useState<ChatModel>(handed?.model ?? 'openrouter')
  const [restored, setRestored] = useState<ChatMessageView[]>(handed?.messages ?? [])
  const [loading, setLoading] = useState(chatId !== undefined && !handed)
  const [loadError, setLoadError] = useState(false)
  const [value, setValue] = useState('')
  const [repository, setRepository] = useState('')
  const [typed, setTyped] = useState<string>()
  const [issueRequestId, setIssueRequestId] = useState<string>()
  const [recovered, setRecovered] = useState<{ requestId: string; job: CreatedJob }>()
  const [saving, setSaving] = useState(false)
  const [unsaved, setUnsaved] = useState(false)
  // Reuse the conversation if a failed save or agent error kept us on the new chat page.
  const created = useRef<string | undefined>(undefined)
  const { needsConnection, recheck: checkConnection } = useChatgptConnection(model)

  const agent = useAgent<{ message: string }>(AGENT_PATH[model], {
    headers: { 'x-loopzero-action': '1' },
  })

  const messages = useMemo<ChatMessageView[]>(
    () =>
      [
        ...restored,
        ...agent.thread.map((m) => ({
          id: m.id,
          role: m.role,
          parts: m.parts as Record<string, unknown>[],
        })),
      ].map(displayed),
    [restored, agent.thread],
  )
  // Navigation remounts useAgent. Only messages survive it, so keep live approvals and errors here.
  const finished = agent.status === 'done' && agent.pendingApprovals.length === 0
  const answered = finished && hasReply(messages)
  const canNavigate = useRef(answered)
  canNavigate.current = answered
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    if (!chatId || handed) return
    let alive = true
    chatApi
      .load(chatId)
      .then((detail) => {
        if (!alive) return
        setRestored(detail.messages)
        setModel(detail.chat.model)
      })
      .catch(() => alive && setLoadError(true))
      .finally(() => alive && setLoading(false))
    return () => {
      alive = false
    }
  }, [chatId, handed])

  /**
   * Keeps the conversation: creates it the first time, and sends the owner to its address once it is saved.
   * A request that fails leaves the answer on the page with a message; the next answer tries again.
   */
  const keep = useCallback(
    async (snapshot: ChatMessageView[], complete: boolean) => {
      setSaving(true)
      try {
        let target = chatId ?? created.current
        if (!target) {
          target = (await chatApi.create(model)).id
          created.current = target
        }
        await chatApi.save(target, snapshot)
        reload()
        if (!mounted.current) return
        setUnsaved(false)
        if (!complete || !canNavigate.current) {
          setSaving(false)
          return
        }
        handOver(target, snapshot, model)
        if (chatId) setSaving(false)
        else await navigate(`/chat/${target}`, { replace: true })
      } catch {
        setSaving(false)
        setUnsaved(true)
      }
    },
    [chatId, model, navigate, reload],
  )

  const request = messages.filter((message) => message.role === 'user').at(-1)
  // Older chats could be saved with only the request. Reopening starts an idle agent.
  const restoredUnanswered =
    agent.status === 'idle' &&
    agent.pendingApprovals.length === 0 &&
    restored.some((message) => message.role === 'user') &&
    !hasReply(restored)
  const wasAnswered = useRef(answered)
  const before = useRef(agent.status)
  useEffect(() => {
    const wasStreaming = before.current === 'streaming'
    before.current = agent.status
    if (saving) return
    if (answered && !wasAnswered.current) void keep(messages, true)
    wasAnswered.current = answered

    // Keep a stopped label request in place. Let an immediate retry or approval result supersede it.
    const awaitingLabel =
      agent.status === 'done' && agent.pendingApprovals.some((a) => a.toolName === 'start_issue')
    const failedLabel = agent.status === 'error' && requestsLabel(request)
    if (wasStreaming && messages.length && (failedLabel || awaitingLabel)) {
      let current = true
      queueMicrotask(() => {
        if (current) void keep(messages, false)
      })
      return () => {
        current = false
      }
    }
  }, [agent.status, agent.pendingApprovals, answered, keep, messages, request, saving])

  const locked = saving || agent.pendingApprovals.length > 0

  function send(text: string) {
    const trimmed = text.trim()
    if (locked || trimmed === '' || agent.status === 'streaming') return
    setIssueRequestId(undefined)
    setTyped(text)
    agent.send({ message: promptWith(messages, trimmed) })
    setValue('')
  }

  /** A new model starts a new live stream, so what was said so far is folded into the kept part first. */
  function changeModel(next: ChatModel) {
    if (locked || next === model) return
    setRestored(messages)
    setModel(next)
    if (chatId) void chatApi.patch(chatId, { model: next })
  }

  const empty = messages.length === 0
  const running = agent.status === 'streaming'

  const unanswered =
    request !== undefined &&
    !locked &&
    (agent.status === 'done' || agent.status === 'error') &&
    !hasReply(messages, agent.status)
  const createdIssue = unanswered && recovered?.requestId === request.id ? recovered.job : undefined
  const canRecover = unanswered && !createdIssue

  const composer = (
    <div className="w-full">
      {createdIssue ? (
        <a className="mb-2 block text-sm underline" href={createdIssue.url}>
          {t.chat.issueCreated} #{createdIssue.number}
        </a>
      ) : (
        <Pending conversation={agent} />
      )}
      {canRecover && issueRequestId === request.id ? (
        <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
          {t.chat.checkIssue}
          <NewJob
            key={request.id}
            draft={typed ?? textOf(request)}
            repository={repository}
            onRepositoryChange={setRepository}
            label={t.chat.createManually}
            onCreated={(job) => setRecovered({ requestId: request.id, job })}
          />
        </div>
      ) : null}
      {((finished && !answered) || restoredUnanswered) && !createdIssue ? (
        <p role="alert" className="mb-2 text-sm">
          {t.chat.noAnswer}
        </p>
      ) : null}
      {unsaved ? (
        <p role="alert" className="mb-2 text-sm text-destructive">
          {t.chat.notSaved}
        </p>
      ) : null}
      {needsConnection ? <ChatgptConnect onConnected={checkConnection} /> : null}
      <fieldset disabled={locked} className="min-w-0 disabled:opacity-60">
        <MessageBox
          value={value}
          onValueChange={setValue}
          onUseLastMessage={
            canRecover && issueRequestId !== request.id
              ? () => setIssueRequestId(request.id)
              : undefined
          }
          onSubmit={send}
          running={running}
          onStop={() => {
            if (!locked) agent.abort()
          }}
          placeholder={t.chat.askFactory}
          trailing={<ModelPicker model={model} onChange={changeModel} />}
        />
      </fieldset>
    </div>
  )

  if (loading) return <p className="p-6 text-sm text-foreground/60">{t.chat.loading}</p>
  if (loadError) {
    return (
      <p role="alert" className="p-6 text-sm text-destructive">
        {t.chat.notFound}
      </p>
    )
  }

  if (empty) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-4 sm:px-6 pb-24">
        <h1 className="mb-8 text-[26px] font-normal tracking-tight">{t.chat.ready}</h1>
        <div className="w-full max-w-[770px]">{composer}</div>
        <ul className="mt-6 w-full max-w-[770px] space-y-1">
          {t.chat.suggestions.map((text) => (
            <li key={text}>
              <Button
                variant="ghost"
                type="button"
                onClick={() => send(text)}
                className="h-auto w-full justify-start gap-3 px-4 py-2 text-left text-[15px] whitespace-normal text-muted-foreground hover:text-foreground"
              >
                <MessageSquare className="size-[18px] shrink-0" />
                {text}
              </Button>
            </li>
          ))}
        </ul>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <FollowScroll count={messages.length} watch={messages} className="min-h-0 flex-1">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 sm:px-6 py-6">
          <Messages
            messages={messages}
            running={running}
            model={model === 'codex' ? 'ChatGPT' : 'OpenRouter'}
          />
        </div>
      </FollowScroll>
      <div className="mx-auto w-full max-w-3xl px-4 sm:px-6 pb-5">{composer}</div>
    </div>
  )
}
