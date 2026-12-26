import { posix } from 'node:path'

import { shellEscapePosix, type SandboxBackend } from 'loopzero-agents/sandbox'

/**
 * The private Go modules of a repository, made available without a credential in the sandbox during an agent pass
 * or a round of checks (getloopscale/loopfactory#1605). The module proxy cannot serve a private module, so during the
 * clone, while the GitHub gate holds a read token for those repositories, `go mod download` fetches them from
 * github.com into the sandbox's module cache. `GOPRIVATE` is then written to the sandbox's go env, so later go
 * commands read them from the cache and never ask the proxy, the checksum database or GitHub.
 */

/** A download takes as long as the modules are big; one that takes more than this has stalled. */
export const GO_DOWNLOAD_TIMEOUT_MS = 5 * 60_000

/** The step that holds the GitHub gate with `token` on the firewall, and takes it off after. */
export type ReadTokenStep = <T>(step: () => Promise<T>, token: string) => Promise<T>

/** A repository whose private Go module cannot be downloaded: the run fails before any agent starts. */
export class PrivateGoModuleError extends Error {
  constructor(
    message: string,
    readonly modules: string[],
  ) {
    super(message)
    this.name = 'PrivateGoModuleError'
  }
}

const withoutComment = (line: string) => line.replace(/\/\/.*$/, '').trim()
const unquoted = (word: string) => word.replace(/^["`](.*)["`]$/, '$1')

/** The lines of a go.mod or go.work directive (`require`, `use`, ...), one-line or in a block, without comments. */
function directive(text: string, name: string): string[] {
  const found: string[] = []
  let inBlock = false
  for (const raw of text.split('\n')) {
    const line = withoutComment(raw)
    if (inBlock) {
      if (line === ')') inBlock = false
      else if (line) found.push(line)
      continue
    }
    if (line === `${name} (`) inBlock = true
    else if (line.startsWith(`${name} `)) found.push(line.slice(name.length + 1).trim())
  }
  return found
}

/**
 * The modules of `owner` on github.com that a go.mod requires, or replaces another with at a version: the ones the
 * proxy cannot serve. A replacement by a local path is in the checkout already.
 */
export function privateGoModules(goMod: string, owner: string): string[] {
  const prefix = `github.com/${owner.toLowerCase()}/`
  const required = directive(goMod, 'require').map((line) => unquoted(line.split(/\s+/)[0] ?? ''))
  const replacing = directive(goMod, 'replace').flatMap((line) => {
    const target = line.split('=>')[1]?.trim().split(/\s+/) ?? []
    return target.length === 2 ? [unquoted(target[0]!)] : []
  })
  return [...new Set([...required, ...replacing])].filter((module) =>
    module.toLowerCase().startsWith(prefix),
  )
}

/** The module directories a go.work lists in its `use` directives. */
export function goWorkModules(goWork: string): string[] {
  return directive(goWork, 'use').map(unquoted)
}

/** The repository a module of github.com lives in: `github.com/o/contracts/v2/api` is in `contracts`. */
export const repositoryOf = (module: string): string => module.split('/')[2] ?? module

const read = async (backend: SandboxBackend, path: string): Promise<string> =>
  (await backend.execute(`cat ${shellEscapePosix(path)} 2>/dev/null || true`)).stdout

/** Each module directory of the checkout with the private modules its go.mod needs; empty for a repository with none. */
async function modulesByDirectory(backend: SandboxBackend, repoDir: string, owner: string) {
  const goWork = await read(backend, posix.join(repoDir, 'go.work'))
  const dirs = goWork.trim() ? goWorkModules(goWork) : ['.']
  const found: { dir: string; modules: string[] }[] = []
  for (const dir of dirs) {
    const path = posix.join(repoDir, dir)
    const modules = privateGoModules(await read(backend, posix.join(path, 'go.mod')), owner)
    if (modules.length) found.push({ dir: path, modules })
  }
  return found
}

const named = (modules: string[]) =>
  modules.length === 1 ? `module ${modules[0]}` : `modules ${modules.join(', ')}`

/**
 * Downloads the private Go modules of the checkout in `repoDir`, with a read token for their repositories on the
 * firewall (`mintRead`, held by `online`) for the download alone, and writes `GOPRIVATE` to the sandbox's go env. A
 * repository with no private module, or a sandbox with no `go`, gets nothing. Returns the modules downloaded.
 */
export async function downloadPrivateGoModules(
  backend: SandboxBackend,
  repoDir: string,
  owner: string,
  deps: { mintRead: (repositories: string[]) => Promise<string>; online: ReadTokenStep },
): Promise<string[]> {
  const found = await modulesByDirectory(backend, repoDir, owner)
  const modules = [...new Set(found.flatMap((entry) => entry.modules))]
  if (!modules.length) return []
  if ((await backend.execute('command -v go')).exitCode !== 0) return []

  let token: string
  try {
    token = await deps.mintRead([...new Set(modules.map(repositoryOf))])
  } catch (error) {
    throw new PrivateGoModuleError(
      `the GitHub App cannot read the private Go ${named(modules)}: ${error instanceof Error ? error.message : String(error)}`,
      modules,
    )
  }
  const goprivate = `github.com/${owner}/*`
  await deps.online(async () => {
    for (const { dir, modules: needed } of found) {
      const done = await backend.execute(
        `cd ${shellEscapePosix(dir)} && GOPRIVATE=${shellEscapePosix(goprivate)} GOFLAGS=-mod=mod go mod download`,
        { timeoutMs: GO_DOWNLOAD_TIMEOUT_MS },
      )
      if (done.exitCode !== 0) {
        const output = `${done.stderr}\n${done.stdout}`
        const failed = needed.filter((module) => output.includes(module))
        const blamed = failed.length ? failed : needed
        throw new PrivateGoModuleError(
          `could not download the private Go ${named(blamed)}: ${output.trim().slice(-1000)}`,
          blamed,
        )
      }
    }
  }, token)
  const written = await backend.execute(`go env -w GOPRIVATE=${shellEscapePosix(goprivate)}`)
  if (written.exitCode !== 0) {
    throw new Error(`could not set GOPRIVATE in the sandbox: ${written.stderr.trim()}`)
  }
  return modules
}
