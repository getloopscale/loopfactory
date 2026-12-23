import { MessageSquare } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useAgent } from 'loopzero/client'

import type { ChatMessageView, ChatModel } from '../../../shared/panel'
import { activityOf } from '../../lib/activity'
import {
  AGENT_PATH,
  chatApi,
  displayed,
  handedOver,
  handOver,
  promptWith,
  textOf,
} from '../../lib/chat'
import { useChatgptConnection } from '../../lib/chatgpt-connection'
import { useChats } from '../../lib/chats'
import { useCopy } from '../../lib/copy'

import { ChatgptConnect } from './ChatgptConnect'
import { FollowScroll } from './FollowScroll'
import { ModelPicker } from './ModelPicker'
import { Messages } from './Messages'
import { Pending } from './Pending'
import { MessageBox } from './MessageBox'

/** Only the current turn can answer the latest request. A lookup alone gives no outcome. */
function hasAnswer(messages: ChatMessageView[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role === 'user') break
    if (message.role !== 'assistant') continue
    const { did, refused } = activityOf(message)
    if (textOf(message).trim() || did.length || refused.length) return true
  }
  return false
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
  const [unsaved, setUnsaved] = useState(false)
  const [stopped, setStopped] = useState(false)
  // A save can leave us on the new-chat page. Reuse its id on the next answer.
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
  const latest = useRef(messages)
  latest.current = messages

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
    async (snapshot: ChatMessageView[], open: boolean) => {
      try {
        let target = chatId ?? created.current
        if (!target) {
          target = (await chatApi.create(model)).id
          created.current = target
        }
        await chatApi.save(target, snapshot)
        setUnsaved(false)
        handOver(target, snapshot, model)
        reload()
        if (!chatId && open && latest.current === snapshot)
          void navigate(`/chat/${target}`, { replace: true })
      } catch {
        setUnsaved(true)
      }
    },
    [chatId, model, navigate, reload],
  )

  const pending = agent.pendingApprovals.length > 0
  const unanswered = agent.status === 'done' && !pending && !stopped && !hasAnswer(messages)
  const saving = useRef(Promise.resolve())
  const before = useRef(agent.status)
  useEffect(() => {
    const was = before.current
    before.current = agent.status
    if (
      was === 'streaming' &&
      (agent.status === 'done' || agent.status === 'error') &&
      latest.current.length > 0
    ) {
      // Navigating remounts useAgent and drops its live error or approval card.
      const open = agent.status === 'done' && !pending && !unanswered
      const snapshot = latest.current
      // Each PUT replaces the transcript. A slow failed turn must land before its retry.
      saving.current = saving.current.then(() => keep(snapshot, open))
    }
  }, [agent.status, keep, pending, unanswered])

  function send(text: string) {
    const trimmed = text.trim()
    if (trimmed === '' || agent.status === 'streaming') return
    // LoopZero drops a failed turn on send. Keep the whole thread here and clear
    // the client's committed prefix so earlier successful turns appear only once.
    if (agent.status === 'error') {
      setRestored(latest.current)
      agent.reset()
    }
    setStopped(false)
    agent.send({ message: promptWith(latest.current, trimmed) })
    setValue('')
  }

  /** A new model starts a new live stream, so what was said so far is folded into the kept part first. */
  function changeModel(next: ChatModel) {
    if (next === model) return
    setRestored(latest.current)
    setModel(next)
    if (chatId) void chatApi.patch(chatId, { model: next })
  }

  const empty = messages.length === 0
  const running = agent.status === 'streaming'

  const composer = (
    <div className="w-full">
      <Pending conversation={agent} />
      {unanswered ? (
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
      <MessageBox
        value={value}
        onValueChange={setValue}
        onSubmit={send}
        running={running}
        onStop={() => {
          setStopped(true)
          agent.abort()
        }}
        placeholder={t.chat.askFactory}
        trailing={<ModelPicker model={model} onChange={changeModel} />}
      />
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
              <button
                type="button"
                onClick={() => send(text)}
                className="flex w-full items-center gap-3 rounded-xl px-4 py-2 text-left text-[15px] text-foreground/55 transition-colors hover:bg-muted/60 hover:text-foreground"
              >
                <MessageSquare className="size-[18px] shrink-0" />
                {text}
              </button>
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
