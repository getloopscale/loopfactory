import { evaluationHandoff } from './evaluation-handoff'
import { evaluateCommit, refused, type Evaluation } from './evaluation-runner'
import { enterMerge, pendingEvaluation, type EvaluationInput } from './merge-task'
import { plain } from './public-text'
import type { RunTaskDeps } from './run-types'

export function evaluationMode(value = process.env.FACTORY_EVALUATION_MODE) {
  return value === 'off' || value === 'auto' ? value : ('trial' as const)
}

export function evaluationReport(result: Evaluation) {
  const c = result.comparison
  return [
    `### Agent evaluation — ${result.passed ? 'passed' : 'held'}`,
    ...(c
      ? [
          `Passed ${c.now.passed}/${c.now.cases} cases against ${c.before.passed}/${c.before.cases} in the baseline. Regressions: ${c.regressions.length}. Improvements: ${c.improvements.length}. Unmeasured: ${c.unmeasured.length}.`,
        ]
      : result.passed
        ? ['Reused a matching deploy receipt.']
        : []),
    ...result.reasons.map(plain),
    ...result.costNotes.map(plain),
  ]
    .join('\n\n')
    .slice(0, 8000)
}

export async function evaluateChange(
  deps: RunTaskDeps,
  input: EvaluationInput,
  signal: AbortSignal,
  run = evaluateCommit,
) {
  const pending = await pendingEvaluation(deps.db, input)
  if (!pending) return
  signal.throwIfAborted()
  const { work, evaluation } = pending
  const result =
    evaluationMode() === 'off'
      ? refused('Automatic evaluation is off. Run pnpm evals:check')
      : await run(input.sha, signal).catch(() => refused('The evaluation could not start'))
  signal.throwIfAborted()
  const report = evaluationReport(result)
  if (
    evaluation.mode === 'auto' &&
    evaluationMode() === 'auto' &&
    result.passed &&
    result.receipt
  ) {
    await enterMerge(
      input.taskId,
      {
        ...work,
        evaluationResult: result,
        pullRequestBody: work.pullRequestBody + '\n\n' + report,
        reviewRecord: [work.reviewRecord, report].join('\n\n'),
      },
      input.eventId,
    )
    return
  }
  await evaluationHandoff(deps, input, result, report)
}
