import { AgentStreaming, ChatMessage, ChatThread } from 'loopzero-ui'
import { Check, Search, X } from 'lucide-react'
import { Fragment, type ComponentType } from 'react'

import type { ChatMessageView } from '../../../shared/panel'
import { openedIssue, textOf } from '../../lib/chat'
import { useCopy } from '../../lib/copy'
import { activityOf, withoutTools } from '../../lib/activity'
import { toRenderable } from '../../lib/renderable'

/** Compare complete URLs in prose or Markdown, so issue 420 cannot stand in for 42. */
function mentionsIssue(reply: string, url: string): boolean {
  const links = reply.matchAll(
    /(?:^|\s|\]\()[(<]?(https:\/\/github\.com\/[^\s)<>]+\d)[)>]?[.,!;:]?(?=\s|$)/g,
  )
  for (const [, link] of links) {
    if (link === url) return true
  }
  return false
}

function Line({
  icon: Icon,
  label,
  items,
}: {
  icon: ComponentType<{ className?: string }>
  label: string
  items: string[]
}) {
  if (items.length === 0) return null
  return (
    <p className="mb-1 flex items-center gap-1.5 px-1 text-xs text-foreground/50">
      <Icon className="size-3.5 shrink-0" />
      {label}: {items.join(', ')}
    </p>
  )
}

/**
 * A conversation as the owner reads it. A call to a tool is not drawn as a card with its name and its raw
 * data: it becomes a quiet line saying what was looked at or done, and the answer comes after it.
 */
export function Messages({
  messages,
  running,
  model,
}: {
  messages: ChatMessageView[]
  running: boolean
  model: string
}) {
  const { t } = useCopy()
  return (
    <ChatThread>
      {messages.map((m) => {
        const said = withoutTools(m)
        const issues = m.role === 'assistant' ? m.parts.map(openedIssue) : []
        const { looked, did, refused } = activityOf(m, t.activity)
        return (
          <Fragment key={m.id}>
            <Line icon={Search} label={t.chat.looked} items={looked} />
            <Line icon={Check} label={t.chat.did} items={did} />
            <Line icon={X} label={t.chat.refused} items={refused} />
            {issues.map((url) =>
              url && !mentionsIssue(textOf(said), url) ? (
                <a key={url} href={url} className="text-sm underline">
                  {t.chat.issueCreated} {url}
                </a>
              ) : null,
            )}
            {said.parts.length > 0 ? <ChatMessage message={toRenderable(said as never)} /> : null}
          </Fragment>
        )
      })}
      {running ? <AgentStreaming model={model} /> : null}
    </ChatThread>
  )
}
