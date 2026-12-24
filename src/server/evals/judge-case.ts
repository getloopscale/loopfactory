import { randomUUID } from 'node:crypto'
import { basename } from 'node:path/posix'
import type { SandboxBackend } from 'loopzero-agents/sandbox'

import { DEFAULT_CHECK_MS } from '../factory/agent-time'
import { uploadChangesetCheck } from '../factory/changeset-check'
import { cloneRepository } from '../factory/clone'
import { INSTANCE, must } from '../factory/run-support'
import { createIsolatedSandbox, type IsolatedSandboxProvider } from '../factory/sandbox'
import { TEST_FILE } from '../factory/test-weakening'
import type { EvalCase } from './cases'

export type JudgeVerdict =
  | { status: 'unmeasured'; reason: string }
  | { status: 'unjudged' }
  | { status: 'passed' }
  | { status: 'too_slow'; command: string }
  | { status: 'failed'; command: string; exitCode: number }
  | { status: 'failed'; reason: string; command?: string }

const SHA = /^[0-9a-f]{40}$/
const ZERO = '0'.repeat(40)

/** The backend can cut a command even when its reported exit code is zero. */
async function prepare(backend: SandboxBackend, command: string) {
  const result = await must(backend, command)
  if (result.timedOut) throw new Error('Checkout preparation timed out')
  return result.stdout
}

/** Exact blob entries, including removals. Pass paths as literal, NUL-separated arguments. */
async function changes(
  backend: SandboxBackend,
  repoDir: string,
  base: string,
  head: string,
  eligible?: ReadonlySet<string>,
) {
  const diff = `git -C ${repoDir} --literal-pathspecs diff --raw --no-abbrev --no-renames -z ${base} ${head} --`
  let command = diff
  if (eligible) {
    // Restrict the delivery before the backend caps stdout. An empty path list would diff everything.
    if (!eligible.size) return new Map<string, string>()
    const list = `${repoDir}/.git/judge-paths`
    await backend.uploadFile(list, [...eligible].join('\0') + '\0')
    command = `xargs -0 ${diff} < ${list}`
  }
  const stdout = await prepare(backend, `${command} && printf END`)
  const fields = stdout.split('\0')
  if (fields.pop() !== 'END' || fields.length % 2) throw new Error('Incomplete Git diff')
  const entries = new Map<string, string>()
  for (let i = 0; i < fields.length; i += 2) {
    const [, mode, , sha] = fields[i].split(' ')
    const path = fields[i + 1]
    if (!path || !SHA.test(sha)) throw new Error('Invalid Git diff')
    // Reference paths are losslessly decoded, so a lossy delivery name can never match one.
    if (eligible && !eligible.has(path)) continue
    if (path.includes('\uFFFD') || entries.has(path)) throw new Error('Invalid Git path')
    entries.set(path, `${mode} ${sha}`)
  }
  return entries
}

const DEPENDENCY_FILES = [
  /(^|[._-])lock(b|ed|file)?([._-]|$)/i,
  /^(package\.(json5?|ya?ml|swift)|pnpm-workspace\.ya?ml|deno\.jsonc?)$/i,
  /^(npm-shrinkwrap\.json|shrinkwrap\.ya?ml|go\.(mod|sum|work(\.sum)?))$/i,
  /^(cargo\.toml|pyproject\.toml|pylock(\..+)?\.toml|pipfile|requirements.*\.txt|pubspec\.yaml)$/i,
  /\.(gemspec|nuspec|podspec)(\.json)?$/i,
  /^(gemfile|gems\.rb|composer\.json|mix\.exs|project\.clj|deps\.edn)$/i,
  /^(pom\.xml|.+\.(sbt|gradle(\.kts)?|versions\.toml))$/i,
  /^(.*proj|.+\.(props|targets)|paket\.dependencies|(project|global)\.json)$/i,
  /^(podfile|cartfile|.+\.resolved)$/i,
]

/** Screen the whole permitted overlay, even paths the delivery leaves alone. */
async function runnerPath(
  backend: SandboxBackend,
  repoDir: string,
  merged: string,
  paths: string[],
) {
  if (!paths.length) return
  for (const path of paths) {
    const name = basename(path)
    if (
      /config|setup/i.test(name) ||
      /(^|\/)(__tests?__|tests?|specs?|e2e)\//i.test(path) ||
      path.includes('\n')
    )
      return path
  }

  // Match basenames so relative references in nested packages count too. Keep paths out of the shell.
  const patterns = `${repoDir}/.git/judge-names`
  await backend.uploadFile(patterns, paths.map((path) => basename(path)).join('\n') + '\n')
  const matches = await prepare(
    backend,
    `git -C ${repoDir} grep -ahoF -f ${patterns} ${merged} -- ` +
      `':(glob,icase)**/package.json' ':(glob,icase)**/*config*' || { test "$?" = 1 && printf NO_MATCH; }`,
  )
  if (matches === 'NO_MATCH') return
  const names = new Set(matches.split('\n'))
  const path = paths.find((path) => names.has(basename(path)))
  if (!path) throw new Error('Incomplete reference search')
  return path
}

async function checkout(backend: SandboxBackend, c: EvalCase, bundle: Buffer) {
  const base = c.baseSha
  const merged = c.original.mergedSha
  if (!SHA.test(base) || !SHA.test(merged)) throw new Error('Invalid reference commit')
  const { repoDir } = await cloneRepository(backend, {
    repoUrl: `https://github.com/${c.repository}.git`,
    ref: c.integrationBranch,
    instanceId: INSTANCE,
  })
  const git = `git -C ${repoDir}`
  await prepare(
    backend,
    `${git} fetch origin ${base} ${merged} && ${git} checkout --detach ${base}`,
  )
  const reference = await changes(backend, repoDir, base, merged)

  // A manifest can itself match TEST_FILE (for example pylock.test.toml).
  const paths = [...reference.keys()]
  const dependency = paths.find((path) =>
    DEPENDENCY_FILES.some((pattern) => pattern.test(basename(path))),
  )
  const eligible = paths.filter((path) => !TEST_FILE.test(path))
  const runner = dependency ?? (await runnerPath(backend, repoDir, merged, eligible))
  if (runner)
    return { status: 'unmeasured' as const, reason: `Could configure the runner: ${runner}` }

  // Unbundle objects without installing any of the delivered refs in the trusted clone.
  const file = `${repoDir}/.git/delivery.bundle`
  await backend.uploadFile(file, bundle)
  const refs = await prepare(backend, `${git} bundle unbundle ${file} && printf END`)
  if (!refs.endsWith('\nEND')) throw new Error('Incomplete bundle listing')
  const heads = new Set(
    refs
      .slice(0, -4)
      .split('\n')
      .map((line) => line.split(' ')[0]),
  )
  const [head] = heads
  if (heads.size !== 1 || !SHA.test(head)) throw new Error('Expected one delivered head')
  await prepare(backend, `${git} cat-file -e ${head}^{commit}`)
  const delivered = await changes(backend, repoDir, base, head, new Set(eligible))
  const selected = new Map<string, string>()
  for (const [path, original] of reference) {
    // Deleted tests stay on the base. A candidate that left a path alone also gets the base version.
    const withheld = TEST_FILE.test(path)
    if (withheld && original.startsWith('000000 ')) continue
    const entry = withheld ? original : delivered.get(path)
    if (!entry) continue
    if (!/^(100644|100755|000000) /.test(entry)) throw new Error('Unsupported Git entry')
    selected.set(path, entry)
  }

  await applyEntries(backend, repoDir, base, selected)
  return repoDir
}

async function applyEntries(
  backend: SandboxBackend,
  repoDir: string,
  base: string,
  selected: Map<string, string>,
) {
  const git = `git -C ${repoDir}`
  // Construct the tree in a separate index. Reject file/directory collisions that would silently
  // remove another base file before materialising any of the selected blobs.
  const list = `${repoDir}/.git/judge-entries`
  await backend.uploadFile(
    list,
    [...selected].map(([path, entry]) => `${entry}\t${path}\0`).join(''),
  )
  const tree = (
    await prepare(
      backend,
      `export GIT_INDEX_FILE=${repoDir}/.git/judge-index && ${git} read-tree ${base} && ` +
        `${git} update-index -z --index-info < ${list} && ${git} write-tree`,
    )
  ).trim()
  if (!SHA.test(tree)) throw new Error('Invalid judgment tree')
  const actual = await changes(backend, repoDir, base, tree)
  if (
    actual.size !== selected.size ||
    [...selected].some(([path, entry]) => actual.get(path) !== entry)
  )
    throw new Error('Unexpected paths in judgment tree')
  // Recorded checks compare HEAD with its parent or the integration branch. Give them the
  // verified tree and only the case's history, even when the selected change is empty.
  await prepare(
    backend,
    `head=$(${git} -c user.name=Judge -c user.email=judge@example.invalid ` +
      `commit-tree ${tree} -p ${base} -m "Evaluation case") && ${git} checkout --detach "$head"`,
  )
}

/** Judge one delivery independently. Only the recorded commands run, each at most once. */
export async function judgeCase(
  deps: { sandbox: IsolatedSandboxProvider; checkMs?: number },
  c: EvalCase,
  bundle: Buffer,
): Promise<JudgeVerdict> {
  if (c.original.mergedSha === ZERO) return { status: 'unmeasured', reason: 'No reference merge' }
  if (!c.checks.length) return { status: 'unjudged' }

  let command: string | undefined
  try {
    const sandbox = await createIsolatedSandbox(deps.sandbox, {
      owner: { owner: 'eval', caseId: c.id, runId: randomUUID() },
      timeoutMs: Math.min(deps.sandbox.maxSessionMs ?? Infinity, 90 * 60_000),
      egress: ['github.com', 'registry.npmjs.org', ...c.egress].map((domain) => ({ domain })),
    })
    let passed = false
    try {
      const repoDir = await checkout(sandbox.backend, c, bundle)
      if (typeof repoDir !== 'string') return repoDir
      await uploadChangesetCheck(sandbox.backend, c.checks)
      for (const check of c.checks) {
        command = check.command
        const result = await sandbox.backend.execute(`cd ${repoDir} && ${command}`, {
          timeoutMs: deps.checkMs ?? DEFAULT_CHECK_MS,
        })
        if (result.timedOut) return { status: 'too_slow', command }
        if (result.exitCode !== 0) return { status: 'failed', command, exitCode: result.exitCode }
      }
      passed = true
      return { status: 'passed' }
    } finally {
      try {
        await sandbox.stop()
      } catch (error) {
        // Cleanup can invalidate a pass, but must preserve the first failure or timeout.
        if (passed) {
          command = undefined
          throw error
        }
        console.warn('Could not stop evaluation sandbox', c.id, error)
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { status: 'failed', reason, ...(command && { command }) }
  }
}
