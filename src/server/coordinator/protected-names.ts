import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { CHECK_IMPLEMENTATION } from '../evals/check-receipt'
import { AGENT_CONFIGURATION, QUALITY_GATES } from '../evals/cases'

/**
 * The names a design change may never use (#1354), read from the protected sources themselves: the quality gates and
 * the test guard (`QUALITY_GATES`), the implementation of the evaluation check (`CHECK_IMPLEMENTATION`) and the security
 * review with its scan, role and judge. A hand-kept list of identifiers is never complete as that code grows; what the
 * code declares is. The only module of the redesign that reads anything.
 */

/** The protected sources whose names are read: TypeScript files, since a folder or a JSON file declares none. */
export const PROTECTED_SOURCES: readonly string[] = [
  ...new Set(
    [
      ...QUALITY_GATES,
      ...CHECK_IMPLEMENTATION,
      ...AGENT_CONFIGURATION.filter((path) => path.includes('security')),
    ].filter((path) => path.endsWith('.ts')),
  ),
]

export type ProtectedNames =
  | {
      ok: true
      /** Identifiers distinctive enough to mean the code wherever they appear, lowercased. */
      identifiers: Set<string>
      /** `class.method` of every method of a protected class, lowercased: `run.secured`. */
      qualified: Set<string>
    }
  | { ok: false; error: string }

/** A name prose never uses by chance: camel case, snake case or a constant, of six letters or more. */
const distinctive = (name: string) => name.length >= 6 && /[a-z][A-Z]|_|^[A-Z0-9]+$/.test(name)

const DECLARED = /\b(?:function\*?|const|let|var|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g
const CLASS = /^(?:export\s+)?(?:abstract\s+)?class\s+(\w+)/
const METHOD =
  /^ {2}(?:(?:private|protected|public|static|readonly|async|override|get|set)\s+)*\*?([A-Za-z_$][\w$]*)\s*[(<=]/
const SETTING = /\bFACTORY_[A-Z0-9_]+\b/g

/** The names one source declares: its declarations, the methods of its classes and the settings it reads. */
export function namesIn(source: string): { identifiers: string[]; qualified: string[] } {
  const identifiers = [...source.matchAll(DECLARED)].map((m) => m[1])
  identifiers.push(...(source.match(SETTING) ?? []))
  const qualified: string[] = []
  let owner: string | undefined
  for (const line of source.split('\n')) {
    const opened = CLASS.exec(line)
    if (opened) owner = opened[1]
    else if (line.startsWith('}')) owner = undefined
    const method = owner ? METHOD.exec(line)?.[1] : undefined
    if (owner && method && method !== 'constructor') {
      qualified.push(`${owner}.${method}`)
      identifiers.push(method)
    }
  }
  return { identifiers: identifiers.filter(distinctive), qualified }
}

const cache = new Map<string, ProtectedNames>()

/**
 * The protected names of the checkout at `root` (the process's own, by default), read once. A source that cannot be
 * read makes them unknown, and the design change is then refused: what cannot be read is never called safe.
 */
export function protectedNames(root: string = process.cwd()): ProtectedNames {
  const known = cache.get(root)
  if (known) return known
  let names: ProtectedNames
  try {
    const identifiers = new Set<string>()
    const qualified = new Set<string>()
    for (const path of PROTECTED_SOURCES) {
      const found = namesIn(readFileSync(join(root, path), 'utf8'))
      for (const name of found.identifiers) identifiers.add(name.toLowerCase())
      for (const name of found.qualified) qualified.add(name.toLowerCase())
    }
    names = { ok: true, identifiers, qualified }
  } catch (error) {
    // Not kept: the next design change reads the sources again.
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  cache.set(root, names)
  return names
}
