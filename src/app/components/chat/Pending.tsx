import { AgentErrorCard, ApprovalCard } from 'loopzero-ui'
import { Button } from '@getloopscale/ui'

import { OPENROUTER_CREDITS } from '../../../shared/panel'
import { openRouterProblem } from '../../lib/assist'
import type { RepositoriesView } from '../../../shared/panel'
import { describeApproval } from '../../lib/chat'
import { useCopy } from '../../lib/copy'
import { useResource } from '../../lib/live'

type Pending = { approvalId: string; toolName?: string; input?: unknown }

export type Conversation = {
  status: 'idle' | 'streaming' | 'done' | 'error'
  error?: Error
  pendingApprovals: Pending[]
  approve: (approvalId: string, decision: { approved: boolean }) => Promise<unknown> | void
}

function Card({
  call,
  conversation,
  repository,
}: {
  call: Pending
  conversation: Conversation
  repository?: RepositoriesView['repositories'][number]
}) {
  const { t } = useCopy()
  const text = describeApproval(call.toolName, call.input, repository, t.approvals)
  return (
    <div className="mb-3">
      <ApprovalCard
        title={text.title}
        request={
          <span className="block">
            <span className="block max-h-[40vh] overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
              {text.request}
            </span>
            <span className="mt-3 flex justify-end gap-2">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void conversation.approve(call.approvalId, { approved: false })}
              >
                {t.chat.reject}
              </Button>
              <Button
                size="sm"
                onClick={() => void conversation.approve(call.approvalId, { approved: true })}
              >
                {t.chat.approve}
              </Button>
            </span>
          </span>
        }
      />
    </div>
  )
}

/** A change to a repository shows what it replaces, so the settings are read when the card is asked for. */
function RepositoryCard({ call, conversation }: { call: Pending; conversation: Conversation }) {
  const { data } = useResource<RepositoriesView>('/api/panel/repositories', {
    stream: false,
    everyMs: 300_000,
  })
  const name = String((call.input as { repository?: string } | undefined)?.repository ?? '')
  const current = data?.repositories.find((r) => r.fullName.toLowerCase() === name.toLowerCase())
  return <Card call={call} conversation={conversation} repository={current} />
}

/** A refusal of the request itself, whose text names the server's internals (#1816). */
const REFUSED = /\bfailed: 40[13]\b|access denied by the policy/i

/** Any other failure of the request itself: its text carries the request path and the server's own reason (#1830). */
const TRANSPORT = /^Agent request to \S+ failed:/i

/**
 * The server hides why a model call failed behind a generic message, so what the owner is told is what
 * usually causes it and where to look, not the message itself. A request the panel refused tells the owner to
 * sign in again, and any other failed request asks them to try again, never the server's own words.
 */
function explain(error: Error | undefined, hint: string, signIn: string): string {
  const message = error?.message ?? ''
  if (REFUSED.test(message)) return signIn
  if (TRANSPORT.test(message)) return hint
  const generic = message === '' || /^an error occurred\.?$/i.test(message)
  return generic ? hint : message
}

/** What stands between the owner and the next answer: an error to read, or changes to approve. */
export function Pending({ conversation }: { conversation: Conversation }) {
  const { t } = useCopy()
  return (
    <>
      {conversation.status === 'error' ? (
        <div className="mb-3">
          <AgentErrorCard
            kind="network"
            title={t.chat.failedTitle}
            detail={
              openRouterProblem(conversation.error, t.assistProblems) ??
              explain(conversation.error, t.chat.failedHint, t.assistProblems.signIn)
            }
          />
          {conversation.error?.message === 'openrouter:credit' ? (
            <a className="underline" href={OPENROUTER_CREDITS} target="_blank" rel="noreferrer">
              {t.assistProblems.addCredit}
            </a>
          ) : null}
        </div>
      ) : null}
      {conversation.pendingApprovals.map((call) =>
        call.toolName === 'update_repository' ? (
          <RepositoryCard key={call.approvalId} call={call} conversation={conversation} />
        ) : (
          <Card key={call.approvalId} call={call} conversation={conversation} />
        ),
      )}
    </>
  )
}
