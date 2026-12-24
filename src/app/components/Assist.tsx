import { Button, Input } from '@getloopscale/ui'
import { useAgent } from 'loopzero/client'
import { useEffect, useState } from 'react'

import { OPENROUTER_CREDITS } from '../../shared/panel'
import type { AssistProviderRefusal, HealthReport } from '../../shared/panel'
import { get } from '../lib/api'
import {
  agentFor,
  BUSINESS_KINDS,
  assistProblem,
  buildMessage,
  proposalOf,
  type AssistKind,
  type Proposal,
} from '../lib/assist'
import { useCopy } from '../lib/copy'

/** A text box with nothing in it is only worth helping with when the assistant can look at the project. */
const NEEDS_WORDS: Record<AssistKind, boolean> = {
  goal: true,
  job: true,
  issue: true,
  changes: true,
  resolution: true,
  pr_title: true,
  pr_description: true,
  scorer: true,
  setup: false,
  request_bug: true,
  request_feature: true,
  request_other: true,
  answer: false,
}

/**
 * Legacy fallback for a masked error. Only an owner can read health. A classified turn needs no lookup.
 */
function useProviderRefusal(
  failed: Error | undefined,
  readsHealth: boolean,
): AssistProviderRefusal | null | undefined {
  const [refusal, setRefusal] = useState<AssistProviderRefusal | null>()
  useEffect(() => {
    setRefusal(undefined)
    if (!failed) return
    if (!readsHealth) return
    let live = true
    get<HealthReport>('/api/panel/health').then(
      (report) => {
        // A masked turn cannot be an OpenRouter credit error. Never guess among providers.
        const candidates = report.assistProviders?.filter(
          (r) => r.provider !== 'openrouter' || r.reason !== 'credit',
        )
        if (live) setRefusal(candidates?.length === 1 ? candidates[0] : null)
      },
      () => live && setRefusal(null),
    )
    return () => {
      live = false
    }
  }, [failed, readsHealth])
  return readsHealth ? refusal : null
}

/**
 * The assistant under a text box. The owner says what they want in their own words, the assistant
 * writes what the factory needs, and nothing changes until the owner presses "Use this". It is the same
 * under every box, so a person who is not a programmer learns it once.
 */
export function Assist({
  kind,
  text,
  repository,
  context,
  setupField,
  fallbackChecks,
  onUse,
}: {
  kind: AssistKind
  /** What the owner has typed so far. */
  text: string
  repository?: string
  /** What the assistant should know about where the text goes (for example the pull request). */
  context?: string
  setupField?: 'checks' | 'integration'
  /** Only the primary repository checks box offers a local suggestion on failure. */
  fallbackChecks?: string
  onUse: (proposal: Proposal) => void
}) {
  const { t, language } = useCopy()
  const agent = useAgent<{ message: string }>(agentFor(kind), {
    headers: { 'x-loopzero-action': '1' },
  })
  const [instruction, setInstruction] = useState('')
  const suggested = proposalOf(agent.thread)
  // Only recover the masked stream failure. A failure in the closing sentence can
  // arrive after propose succeeded, so check this turn before looking up commands.
  const maskedSetupError =
    kind === 'setup' && repository && setupField && agent.error?.message === 'An error occurred.'
      ? agent.error
      : undefined
  const answered = maskedSetupError && suggested && proposalOf(agent.messages)
  const fallbackError = !suggested ? maskedSetupError : undefined
  // A null field rejects the doctor's suggestion. An unavailable lookup leaves it usable.
  const [fallback, setFallback] = useState<{ error: Error; text: string | null | undefined }>()
  useEffect(() => {
    if (!fallbackError || !setupField) return
    let live = true
    get<Record<'checks' | 'integration', string | null> | null>(
      `/api/panel/repositories/${repository}/setup`,
    ).then(
      (result) => live && setFallback({ error: fallbackError, text: result?.[setupField] }),
      () => live && setFallback({ error: fallbackError, text: undefined }),
    )
    return () => {
      live = false
    }
  }, [fallbackError, repository, setupField])
  const recovered = fallbackError && fallback?.error === fallbackError ? fallback : undefined
  const localText =
    recovered?.text === undefined && agent.error && !suggested ? fallbackChecks : recovered?.text
  const localProposal: Proposal | undefined = localText
    ? { text: localText, notes: t.assist.fallbackChecks }
    : undefined
  const proposal = suggested ?? localProposal
  const working = agent.status === 'streaming' || Boolean(fallbackError && !recovered)
  const refusal = useProviderRefusal(
    agent.error,
    !BUSINESS_KINDS.includes(kind) && agent.error?.message === 'An error occurred.',
  )
  // The cause is told once it is known, so the owner never reads the framework's "An error occurred." first.
  const problem =
    refusal === undefined ||
    ((localProposal || answered) && !refusal && agent.error?.message === 'An error occurred.')
      ? undefined
      : assistProblem(agent.error, t.assistProblems, refusal)
  const ready = !NEEDS_WORDS[kind] || text.trim().length >= 3

  const ask = (change?: string) =>
    agent.send({
      message: buildMessage({
        kind,
        language,
        repository,
        context,
        text,
        instruction: change,
      }),
    })

  return (
    <div className="space-y-2 text-sm">
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          disabled={working || !ready}
          onClick={() => {
            agent.reset()
            ask()
          }}
        >
          {t.assist.label[kind]}
        </Button>
        {working ? (
          <span role="status" className="text-muted-foreground">
            {t.assist.working}
          </span>
        ) : null}
        {!working && !proposal && !problem && NEEDS_WORDS[kind] && !ready ? (
          <span className="text-muted-foreground">{t.assist.needsWords}</span>
        ) : null}
      </div>
      {problem && !working ? (
        <p role="alert" className="text-destructive">
          {problem}
          {agent.error?.message === 'openrouter:credit' ? (
            <>
              {' '}
              <a className="underline" href={OPENROUTER_CREDITS} target="_blank" rel="noreferrer">
                {t.assistProblems.addCredit}
              </a>
            </>
          ) : null}
        </p>
      ) : null}
      {proposal && !working ? (
        <section
          aria-label={t.assist.suggestion}
          className="space-y-2 rounded-xl border border-border bg-muted/40 px-4 py-3"
        >
          {proposal.title ? <p className="font-medium text-foreground">{proposal.title}</p> : null}
          <p className="whitespace-pre-wrap text-foreground">{proposal.text}</p>
          {proposal.domains && proposal.domains.length > 0 ? (
            <p className="text-muted-foreground">
              {t.assist.extraDomains(proposal.domains.join(', '))}
            </p>
          ) : null}
          {proposal.notes ? <p className="text-muted-foreground">{proposal.notes}</p> : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              onClick={() => {
                onUse(proposal)
                agent.reset()
                setInstruction('')
              }}
            >
              {t.assist.use}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                agent.reset()
                setInstruction('')
              }}
            >
              {t.assist.dismiss}
            </Button>
          </div>
          {!localProposal ? (
            <div className="flex items-center gap-2">
              <Input
                aria-label={t.assist.askChange}
                value={instruction}
                placeholder={t.assist.changePlaceholder}
                onChange={(e) => setInstruction(e.target.value)}
                className="flex-1"
              />
              <Button
                size="sm"
                variant="secondary"
                disabled={instruction.trim() === ''}
                onClick={() => {
                  ask(instruction.trim())
                  setInstruction('')
                }}
              >
                {t.assist.change}
              </Button>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}
