import { evaluationHandoff, localHandoff } from './evaluation-handoff'
import { evaluateCommit, refused, type Evaluation } from './evaluation-runner'
import { enterMerge, pendingEvaluation, saveEvaluation, type EvaluationInput } from './merge-task'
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
  attempt = 1,
) {
  const pending = await pendingEvaluation(deps.db, input)
  if (!pending) return
  signal.throwIfAborted()
  const { work, evaluation } = pending
  let result = work.evaluationResult
  if (!result) {
    const measured =
      attempt > 1
        ? refused('The evaluation worker stopped. Run pnpm evals:check again')
        : evaluationMode() === 'off'
          ? refused('Automatic evaluation is off. Run pnpm evals:check')
          : await run(input.sha, signal).catch(() =>
              refused(
                'The evaluation could not start. Check the host setup and run pnpm evals:check',
              ),
            )
    signal.throwIfAborted()
    result = await saveEvaluation(deps.db, input, measured)
    if (!result) return
  }
  signal.throwIfAborted()
  const report = evaluationReport(result)
  if (
    !evaluation.delivery &&
    evaluation.mode === 'auto' &&
    evaluationMode() === 'auto' &&
    result.passed &&
    result.receipt &&
    result.comparison?.ok &&
    result.reasons.length === 0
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
  try {
    await evaluationHandoff(deps, input, result, report)
  } catch (error) {
    if (attempt < 2) throw error
    await localHandoff(
      deps.db,
      input,
      'GitHub handover delivery failed twice. The evaluation is recorded on this task',
    )
  }
}
