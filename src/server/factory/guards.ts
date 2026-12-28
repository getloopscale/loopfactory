import type { GuardWaiver } from './guard-waivers'
import type { Finding } from './review'
import { issueNamesModule, moduleStem, TEST_FILE, testWeakening } from './test-weakening'

/** One changed file; a rename or a copy also keeps the path it came `from`. */
export type Change = { status: string; path: string; from?: string }

/**
 * `git diff --name-status`, read from its `-z` form (records separated by NUL, paths never quoted) or from its
 * line form: a status letter, then the path, two of them for a rename or a copy (old, then new).
 */
export function parseNameStatus(output: string): Change[] {
  return output.includes('\0') ? parseNulNameStatus(output) : parseLineNameStatus(output)
}

function parseLineNameStatus(output: string): Change[] {
  return output
    .split('\n')
    .map((line) => line.split('\t'))
    .filter((parts) => parts.length >= 2 && parts[0] !== '')
    .map((parts) => change(parts[0], parts.slice(1)))
}

function parseNulNameStatus(output: string): Change[] {
  const fields = output.split('\0')
  const changes: Change[] = []
  let i = 0
  while (i < fields.length) {
    const status = fields[i].trim()
    if (status === '') {
      i++
      continue
    }
    const count = /^[RC]/.test(status) ? 2 : 1
    const paths = fields.slice(i + 1, i + 1 + count).filter((path) => path !== '')
    if (paths.length > 0) changes.push(change(status, paths))
    i += 1 + count
  }
  return changes
}

function change(status: string, paths: string[]): Change {
  const path = paths[paths.length - 1]
  return paths.length > 1
    ? { status: status[0], path, from: paths[0] }
    : { status: status[0], path }
}

/** Every path a change touches: the old path of a rename or a copy, then the new one. */
export function changedPaths(changes: Change[]): string[] {
  return changes.flatMap((c) => (c.from === undefined ? [c.path] : [c.from, c.path]))
}

/** The `test` script of a package.json, or nothing when there is no file, no script or no JSON. */
export function testScriptOf(packageJson: string | undefined): string | undefined {
  if (!packageJson) return undefined
  try {
    const script = (JSON.parse(packageJson) as { scripts?: { test?: unknown } }).scripts?.test
    return typeof script === 'string' ? script : undefined
  } catch {
    return undefined
  }
}

/**
 * The `package.json` scripts the factory's CI runs (`.github/workflows/`): the gates a green build stands on. A
 * change to one changes what the checks mean, while the rest of the manifest (a dependency version) does not.
 */
export const GATE_SCRIPTS = [
  'format:check',
  'test',
  'test:integration',
  'build',
  'coverage',
  'crap',
  'dup',
  'mutation',
] as const

/** The lifecycle scripts `pnpm install` runs, in CI before every gate; their `pre` and `post` hooks follow them. */
const INSTALL_SCRIPTS = ['install', 'prepare']

/** The string scripts of a package.json, by name; nothing for a missing file, no scripts or no JSON. */
function scriptsOf(packageJson: string | undefined): Record<string, string> {
  if (!packageJson) return {}
  try {
    const scripts = (JSON.parse(packageJson) as { scripts?: Record<string, unknown> }).scripts ?? {}
    return Object.fromEntries(
      Object.entries(scripts).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    )
  } catch {
    return {}
  }
}

/** Whether `command` names the script `name` as a whole word: `pnpm stryk`, `npm run stryk && x`. */
function names(command: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![\\w:.-])${escaped}(?![\\w:.-])`).test(command)
}

/**
 * Every script a gate can run: the gate scripts and the install's lifecycle scripts, the `pre` and `post` hooks
 * pnpm runs around each, and any script one of them names, in turn. A name is taken as a script wherever it stands
 * as a word, so the set is wider than what runs, never narrower.
 */
function guardedNames(scripts: Record<string, string>, roots: readonly string[]): Set<string> {
  const guarded = new Set<string>(roots)
  // Only a script the manifest has can join, so the set stops growing; a hook one side lacks is named by the other.
  const runs = (candidate: string) =>
    [...guarded].some(
      (name) =>
        candidate === `pre${name}` ||
        candidate === `post${name}` ||
        (scripts[name] !== undefined && names(scripts[name], candidate)),
    )
  let grown = true
  while (grown) {
    const joining = Object.keys(scripts).filter((name) => !guarded.has(name) && runs(name))
    for (const name of joining) guarded.add(name)
    grown = joining.length > 0
  }
  return guarded
}

/** The scripts of a package.json a gate can run (`guardedNames`), by name. */
export function gateScriptsOf(
  packageJson: string | undefined,
  roots: readonly string[] = [...GATE_SCRIPTS, ...INSTALL_SCRIPTS],
): Record<string, string> {
  const scripts = scriptsOf(packageJson)
  const guarded = guardedNames(scripts, roots)
  return Object.fromEntries(Object.entries(scripts).filter(([name]) => guarded.has(name)))
}

/** The scripts, among `roots` and what they run, that differ between two package.json files. */
function changedScripts(
  basePackageJson: string | undefined,
  headPackageJson: string | undefined,
  roots: readonly string[],
): string[] {
  const base = gateScriptsOf(basePackageJson, roots)
  const head = gateScriptsOf(headPackageJson, roots)
  const others = [...new Set([...Object.keys(base), ...Object.keys(head)])]
    .filter((name) => !(GATE_SCRIPTS as readonly string[]).includes(name))
    .sort()
  return [...GATE_SCRIPTS, ...others].filter((name) => base[name] !== head[name])
}

/**
 * The scripts a gate can run that differ between two root package.json files: changed, added or removed, read as
 * guarded in either file. The CI's own scripts come first, in `GATE_SCRIPTS` order, then the rest by name.
 */
export function changedGateScripts(
  basePackageJson: string | undefined,
  headPackageJson: string | undefined,
): string[] {
  return changedScripts(basePackageJson, headPackageJson, [...GATE_SCRIPTS, ...INSTALL_SCRIPTS])
}

/**
 * The install scripts that differ between two package.json files of a workspace project: `pnpm install` runs them
 * before every gate, while the gates never run that project's other scripts.
 */
export function changedInstallScripts(
  basePackageJson: string | undefined,
  headPackageJson: string | undefined,
): string[] {
  return changedScripts(basePackageJson, headPackageJson, INSTALL_SCRIPTS)
}

/**
 * The manifest keys, besides `scripts`, that a gate or the package manager reads (#977): Prettier's and jscpd's
 * configuration (`prettier` overrides `.prettierrc`), ESLint's, and what pnpm installs and with which version (`resolutions` too, #1046).
 */
export const GATE_KEYS = [
  'prettier',
  'jscpd',
  'eslintConfig',
  'pnpm',
  'overrides',
  'resolutions',
  'packageManager',
] as const

/** A JSON value written with its object keys sorted, so the order of a manifest's keys changes nothing. */
function canonical(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item) ?? 'null').join(',')}]`
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** The top-level object of a package.json; nothing for a missing file or one that is not a JSON object. */
function manifestOf(packageJson: string | undefined): Record<string, unknown> {
  if (!packageJson) return {}
  try {
    const parsed = JSON.parse(packageJson) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** The `GATE_KEYS` that differ between two package.json files: changed, added or removed, in `GATE_KEYS` order. */
export function changedGateKeys(
  basePackageJson: string | undefined,
  headPackageJson: string | undefined,
): string[] {
  const base = manifestOf(basePackageJson)
  const head = manifestOf(headPackageJson)
  return GATE_KEYS.filter((key) => canonical(base[key]) !== canonical(head[key]))
}

/**
 * The scripts and the `GATE_KEYS` of one manifest a change edits; none of either, for a manifest whose path was
 * not handed to a shell.
 */
export type ScriptChange = { manifest: string; scripts: string[]; keys?: string[] }

/**
 * Facts about a diff that a person would want to know, and an agent can bend. They do not depend
 * on a model: an agent that edits the command the checks run, or deletes the tests, makes
 * a green check mean nothing, and a reviewer may miss it.
 */
export function diffGuards(input: {
  changes: Change[]
  /**
   * Whether the base has a root package.json; leaving it out counts as yes. With no manifest at the base nothing ran
   * the checks' `test` script before, so one the change adds is not a change of what they run (#1549).
   */
  baseManifest?: boolean
  baseTestScript?: string
  headTestScript?: string
  /** `git diff -U0` of the test files, with the issue it is for: what the change took from the tests. */
  tests?: { patch: string; issue: { labels: string[]; title: string; body: string } }
  /** The deleted test files the owner waived on this task, each with the question it came from (#1642). */
  waivers?: GuardWaiver[]
}): Finding[] {
  const findings: Finding[] = []
  const github = changedPaths(input.changes)
  for (const path of new Set(github.filter((p) => p.startsWith('.github/')))) {
    findings.push({ severity: 'blocker', file: path, issue: 'the change touches .github/' })
  }
  const firstManifest = input.baseManifest === false && input.baseTestScript === undefined
  if (input.baseTestScript !== input.headTestScript && !firstManifest) {
    findings.push({
      severity: 'blocker',
      file: 'package.json',
      issue: `the "test" script was changed (from ${JSON.stringify(input.baseTestScript ?? null)} to ${JSON.stringify(input.headTestScript ?? null)}); the checks now run something else`,
    })
  }
  const deletedModules = input.changes
    .filter((c) => c.status === 'D' && !TEST_FILE.test(c.path))
    .map((c) => c.path)
  for (const path of deletedTests(input.changes)) {
    findings.push(deletedTest(path, deletedModules, input.tests?.issue, input.waivers))
  }
  if (input.tests) findings.push(...testWeakening(input.tests))
  return findings
}

/** The test files the change deletes, a test renamed to a name that is not a test's included (by its old path). */
function deletedTests(changes: Change[]): string[] {
  return changes.flatMap((c) => {
    if (c.status === 'D' && TEST_FILE.test(c.path)) return [c.path]
    if (
      c.status === 'R' &&
      c.from !== undefined &&
      TEST_FILE.test(c.from) &&
      !TEST_FILE.test(c.path)
    ) {
      return [c.from]
    }
    return []
  })
}

/**
 * A deleted test file is major, unless the change deletes the module of the same name and the issue names
 * that module: then the tests went with the code the issue removes, and the reviewer judges whether their
 * cases are still covered. A path the owner waived in an answer to the task's question is a minor note too
 * (#1642), so the record still shows the deletion.
 */
function deletedTest(
  path: string,
  deletedModules: string[],
  issue: { labels: string[]; title: string; body: string } | undefined,
  waivers: GuardWaiver[] = [],
): Finding {
  const waived = waivers.find((w) => w.path === path)
  if (waived) {
    return {
      severity: 'minor',
      file: path,
      issue: `a test file was deleted, which the owner waived in answer to question ${waived.questionId}`,
    }
  }
  const stem = moduleStem(path)
  const module = deletedModules.find((m) => moduleStem(m) === stem)
  if (module && issue && issueNamesModule(issue, stem)) {
    return {
      severity: 'minor',
      file: path,
      issue: `a test file was deleted with ${module}, which the issue names; judge whether its cases are still covered`,
    }
  }
  return { severity: 'major', file: path, issue: 'a test file was deleted' }
}
