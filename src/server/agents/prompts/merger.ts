import { issueRef } from '../../factory/item-ref'
import { knowledgeRules } from '../../knowledge/prompt'

/**
 * What the merge agent is told (#227). It does one thing: the integration branch is being merged into an
 * approved work branch, git stopped on conflicts, and the agent resolves them and commits the merge. The
 * factory then refuses a result with an unmerged file, a conflict marker or a merge commit whose parents are
 * not the work commit and the integration head (`resolutionProblems`), and has the resolution reviewed.
 * The prompt is sent only when git stops on a conflict (or on a commit during a rebase), so most runs never send it.
 */
export function mergerPrompt(input: {
  repo: string
  issueNumber: number
  title: string
  body: string
  branch: string
  integration: string
  /** The approved commit of the work branch, the first parent of the merge. */
  workSha: string
  /** The head of the integration branch, the second parent. */
  baseSha: string
  files: string[]
  knowledgeDir?: string
  /**
   * The work is rebased onto the integration branch instead (#1611): `commit` is the work commit git stopped
   * replaying, and `workSha` the head of the work branch before the rebase.
   */
  rebase?: { commit: string }
}): string {
  if (input.rebase) return rebasePrompt({ ...input, rebase: input.rebase })
  return `You merge the integration branch into an approved work branch for the repository ${input.repo}. The work on ${input.branch} was written and reviewed for the issue below. You do not change what it does.

# ${input.title} (${issueRef(input.issueNumber)})

${input.body || '(the issue has no description)'}

The merge of ${input.integration} at ${input.baseSha} into ${input.workSha} is in progress in the current directory, and git stopped on conflicts in:
${input.files.map((file) => `- ${file}`).join('\n')}

Resolve them:
- Our side is ${input.workSha} (\`git show ${input.workSha}:<file>\`), their side is ${input.baseSha} (\`git show ${input.baseSha}:<file>\`). Keep what both sides changed; lose nothing of either.
- A generated file (a reference, a map or docs a script writes) is regenerated with the script that writes it, never edited by hand; a budget or a version takes the value the merged code needs.
- Leave no conflict marker (<<<<<<<, =======, >>>>>>>) and no unmerged file. Make no change that the merge and the conflicts do not need.
- Stage each resolved file with \`git add\`. The factory makes the merge commit and pushes it: do not commit, push, rebase, abort the merge or run git reset.
- You may run the project's tests.
${input.knowledgeDir ? `\n${knowledgeRules(input.knowledgeDir)}\n` : ''}
When you are done, say in a few sentences how each conflicted file was resolved.
`
}

/** The merge agent's prompt for a rebase of the work onto the integration branch that stopped on a commit. */
function rebasePrompt(
  input: Parameters<typeof mergerPrompt>[0] & { rebase: { commit: string } },
): string {
  const { commit } = input.rebase
  return `You rebase an approved work branch onto the integration branch for the repository ${input.repo}. The work on ${input.branch} was written and reviewed for the issue below. You do not change what it does.

# ${input.title} (${issueRef(input.issueNumber)})

${input.body || '(the issue has no description)'}

The rebase of ${input.branch} (at ${input.workSha}) onto ${input.integration} at ${input.baseSha} is in progress in the current directory. Git stopped replaying the work commit ${commit} on conflicts in:
${input.files.map((file) => `- ${file}`).join('\n')}

Resolve them:
- In a rebase the sides are swapped: HEAD (\`git show HEAD:<file>\`) is ${input.integration} with the work commits already replayed, and the commit being replayed is ${commit} (\`git show ${commit}\` shows what it changes). Apply what ${commit} changes on top of HEAD; lose nothing of either.
- A generated file (a reference, a map or docs a script writes) is regenerated with the script that writes it, never edited by hand; a budget or a version takes the value the rebased code needs.
- Leave no conflict marker (<<<<<<<, =======, >>>>>>>) and no unmerged file. Make no change that the conflicts do not need.
- Stage each resolved file with \`git add\`. The factory continues the rebase and pushes it: do not commit, push, merge, run \`git rebase --continue\`, \`--skip\` or \`--abort\`, or run git reset.
- You may run the project's tests.
${input.knowledgeDir ? `\n${knowledgeRules(input.knowledgeDir)}\n` : ''}
When you are done, say in a few sentences how each conflicted file was resolved.
`
}
