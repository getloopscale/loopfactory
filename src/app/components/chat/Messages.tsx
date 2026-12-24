import { AgentStreaming, ChatMessage, ChatThread } from 'loopzero-ui'
import { Check, Search, X } from 'lucide-react'
import { Fragment, useEffect, useState, type ComponentType } from 'react'

import type { ChatMessageView } from '../../../shared/panel'
import { get } from '../../lib/api'
import { openedIssue, panelIssue, textOf } from '../../lib/chat'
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

type IssueDetails = {
  title: string
  body: string
  labels: string[]
  comments: { author: string; body: string }[]
}

/** Keep GitHub text local to this view, outside the transcript and Markdown renderer. */
function Issue({ repository, issueNumber }: { repository: string; issueNumber: string }) {
  const { t } = useCopy()
  const copy = t.chat.issueDetail
  const [issue, setIssue] = useState<IssueDetails | null>()
  useEffect(() => {
    let current = true
    const query = new URLSearchParams({ repository, issueNumber })
    void get<IssueDetails>(`/api/panel/chat/issue?${query}`).then(
      (data) => {
        if (current) setIssue(data)
      },
      () => {
        if (current) setIssue(null)
      },
    )
    return () => {
      current = false
    }
  }, [repository, issueNumber])

  return (
    <section className="space-y-2 whitespace-pre-wrap break-words rounded-lg border p-4 text-sm">
      <strong>
        {repository}#{issueNumber}
      </strong>
      {issue ? (
        <>
          <p className="font-medium">{issue.title}</p>
          <dl>
            <dt className="font-medium">{copy.description}</dt>
            <dd>{issue.body || copy.empty}</dd>
            <dt className="mt-2 font-medium">{copy.labels}</dt>
            <dd>{issue.labels.join(', ') || copy.empty}</dd>
            <dt className="mt-2 font-medium">{copy.comments}</dt>
            {issue.comments.length ? (
              issue.comments.map((comment, index) => (
                <dd className="mt-1" key={index}>
                  <strong>{comment.author}</strong>
                  <p>{comment.body}</p>
                </dd>
              ))
            ) : (
              <dd>{copy.empty}</dd>
            )}
          </dl>
        </>
      ) : (
        <p>{issue === null ? copy.failed : t.chat.loading}</p>
      )}
    </section>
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
            {m.role === 'assistant' &&
              m.parts.map((part, index) => {
                const ref = panelIssue(part)
                return ref ? (
                  <Issue key={`${index}-${ref.repository}#${ref.issueNumber}`} {...ref} />
                ) : null
              })}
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
