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

/** Reads a file of the repository by its path inside it; empty when it is not there. */
type Reader = (path: string) => Promise<string>

const output = async (backend: SandboxBackend, command: string) =>
  (await backend.execute(`${command} 2>/dev/null || true`)).stdout

/** The files of the checkout as they are on disk: the branch the run works on. */
const checkoutReader =
  (backend: SandboxBackend, repoDir: string): Reader =>
  (path) =>
    output(backend, `cat ${shellEscapePosix(posix.join(repoDir, path))}`)

/** The files of the checkout at `ref`, a commit nobody in the sandbox wrote. */
const commitReader =
  (backend: SandboxBackend, repoDir: string, ref: string): Reader =>
  (path) =>
    output(
      backend,
      `git -C ${shellEscapePosix(repoDir)} show ${shellEscapePosix(`${ref}:${path}`)}`,
    )

/** A directory of a go.work inside the checkout, as a path in it; undefined for one outside it. */
function inside(dir: string): string | undefined {
  const path = posix.normalize(dir)
  return path.startsWith('/') || path === '..' || path.startsWith('../') ? undefined : path
}

/**
 * Each module directory of the repository, as a path inside it, with the private modules its go.mod needs; empty for
 * a repository with none. A go.work directory outside the repository is left out.
 */
async function modulesByDirectory(read: Reader, owner: string) {
  const goWork = await read('go.work')
  const dirs = goWork.trim() ? goWorkModules(goWork) : ['.']
  /**
   * A go.work that uses a directory outside the checkout (one CI checks out beside it) fails every go command in
   * workspace mode in a sandbox, so each module is downloaded on its own, from its go.mod.
   */
  const workspaceOff = dirs.some((listed) => inside(listed) === undefined)
  const found: { dir: string; modules: string[] }[] = []
  for (const listed of dirs) {
    const dir = inside(listed)
    if (dir === undefined) continue
    const modules = privateGoModules(await read(posix.join(dir, 'go.mod')), owner)
    if (modules.length) found.push({ dir, modules })
  }
  return { found, workspaceOff }
}

const named = (modules: string[]) =>
  modules.length === 1 ? `module ${modules[0]}` : `modules ${modules.join(', ')}`

/**
 * Downloads the private Go modules of the checkout in `repoDir`, with a read token for their repositories on the
 * firewall (`mintRead`, held by `online`) for the download alone, and writes `GOPRIVATE` to the sandbox's go env. A
 * repository with no private module, or a sandbox with no `go`, gets nothing. Returns the modules downloaded.
 *
 * Which repositories the token may read is decided by the go.mod files at `trustedRef`, the integration branch's
 * commit, never by the checkout: a branch an agent wrote could otherwise name any repository of the owner and have
 * the factory read it into the sandbox. A module the checkout needs beyond them fails the run, before any token.
 */
export async function downloadPrivateGoModules(
  backend: SandboxBackend,
  repoDir: string,
  owner: string,
  deps: {
    trustedRef: string
    mintRead: (repositories: string[]) => Promise<string>
    online: ReadTokenStep
  },
): Promise<string[]> {
  const { found, workspaceOff } = await modulesByDirectory(checkoutReader(backend, repoDir), owner)
  const modules = [...new Set(found.flatMap((entry) => entry.modules))]
  if (!modules.length) return []
  if ((await backend.execute('command -v go')).exitCode !== 0) return []

  const { found: trusted } = await modulesByDirectory(
    commitReader(backend, repoDir, deps.trustedRef),
    owner,
  )
  const allowed = new Set(trusted.flatMap((entry) => entry.modules.map(repositoryOf)))
  const beyond = modules.filter((module) => !allowed.has(repositoryOf(module)))
  if (beyond.length) {
    throw new PrivateGoModuleError(
      `the private Go ${named(beyond)} ${beyond.length === 1 ? 'is' : 'are'} not required on the integration branch, so the factory does not read ${beyond.length === 1 ? 'it' : 'them'} for this run: merge the requirement first`,
      beyond,
    )
  }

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
        `cd ${shellEscapePosix(posix.join(repoDir, dir))} && ${workspaceOff ? 'GOWORK=off ' : ''}GOPRIVATE=${shellEscapePosix(goprivate)} GOFLAGS=-mod=mod go mod download`,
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
