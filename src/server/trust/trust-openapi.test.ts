import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  RECORDED_TRUST,
  recordedTrustOpenapiFile,
  TRUST_ROUTES,
  trustServicePath,
  type TrustRoute,
} from './contract'

/**
 * The trust layer's published `openapi.json`, recorded unedited from the build production runs (`RECORDED_TRUST`),
 * against which every entry of `TRUST_ROUTES` is checked, as `looptrace-openapi.test.ts` does for LoopTrace (#1961).
 * A new call the factory makes goes into `TRUST_ROUTES`, and this test fails until the recorded document lists it.
 */

type Schema = {
  $ref?: string
  type?: string
  properties?: Record<string, Schema>
  items?: Schema
  oneOf?: Schema[]
  anyOf?: Schema[]
  allOf?: Schema[]
}

type Media = { content?: Record<string, { schema?: Schema }> }

type Operation = { requestBody?: Media; responses?: Record<string, Media> }

type OpenApiDocument = {
  paths: Record<string, Record<string, Operation>>
  components?: { schemas?: Record<string, Schema> }
}

/** `{id}` and `{validatorId}` name the same segment: a path is compared with its parameter names left out. */
const shape = (path: string) => path.replace(/\{[^}]+\}/g, '{}')

function operationOf(document: OpenApiDocument, route: TrustRoute): Operation | undefined {
  const wanted = shape(trustServicePath(route.path))
  const path = Object.keys(document.paths).find((p) => shape(p) === wanted)
  return path ? document.paths[path]![route.method.toLowerCase()] : undefined
}

function resolve(document: OpenApiDocument, schema: Schema, seen = new Set<string>()): Schema {
  if (!schema.$ref) return schema
  const name = schema.$ref.replace('#/components/schemas/', '')
  const target = document.components?.schemas?.[name]
  if (!target || seen.has(name)) throw new Error(`${schema.$ref} is not in the document`)
  return resolve(document, target, new Set([...seen, name]))
}

/** Every property a schema can have: an `allOf` has all of its parts', a `oneOf` or `anyOf` any branch's. */
function propertiesOf(document: OpenApiDocument, schema: Schema): Set<string> {
  const s = resolve(document, schema)
  const out = new Set(Object.keys(s.properties ?? {}))
  for (const part of [...(s.allOf ?? []), ...(s.oneOf ?? []), ...(s.anyOf ?? [])]) {
    for (const key of propertiesOf(document, part)) out.add(key)
  }
  return out
}

const jsonSchema = (media: Media | undefined) => media?.content?.['application/json']?.schema

/**
 * What is wrong with a route against a document, empty when nothing: the method and path are not there, it sends a
 * field the request body does not accept, or it reads a field none of the documented JSON answers declares (the
 * guard reads `code`, `policy` and `reason` from its 422).
 */
function routeProblems(document: OpenApiDocument, route: TrustRoute): string[] {
  const operation = operationOf(document, route)
  const name = `${route.method} ${trustServicePath(route.path)}`
  if (!operation) return [`${name} is not in the document`]
  const problems: string[] = []
  if (route.sends?.length) {
    const body = jsonSchema(operation.requestBody)
    if (!body) problems.push(`${name} documents no JSON request body`)
    else {
      const accepted = propertiesOf(document, body)
      for (const field of route.sends) {
        if (!accepted.has(field)) problems.push(`${name} does not accept ${field}`)
      }
    }
  }
  if (route.reads?.length) {
    const declared = new Set<string>()
    for (const answer of Object.values(operation.responses ?? {})) {
      const schema = jsonSchema(answer)
      if (schema) for (const key of propertiesOf(document, schema)) declared.add(key)
    }
    for (const field of route.reads) {
      if (!declared.has(field)) problems.push(`${name} does not declare ${field}`)
    }
  }
  return problems
}

const routes = Object.entries(TRUST_ROUTES) as [string, TrustRoute][]

const recordedDir = join(__dirname, '../../test/recorded')

/** The recorded trust layer documents in a folder, by file name. */
const trustRecordings = (dir: string) =>
  readdirSync(dir).filter((f) => /^trust-.+-openapi\.json$/.test(f))

/**
 * The recorded document of the build `recorded` names, or undefined while no build is named. A named build whose file
 * is not in `dir` throws, so the suite fails instead of checking nothing. Older recordings may stay beside it: a newer
 * trust layer is a new file and a new `RECORDED_TRUST`, never an edit.
 */
function recordedTrustDocument(
  recorded: { gitSha: string } | null,
  dir: string,
): OpenApiDocument | undefined {
  if (!recorded) return undefined
  const file = recordedTrustOpenapiFile(recorded.gitSha)
  if (!trustRecordings(dir).includes(file)) {
    throw new Error(`RECORDED_TRUST names ${file}, which is not in ${dir}`)
  }
  return JSON.parse(readFileSync(join(dir, file), 'utf8')) as OpenApiDocument
}

describe("the routes the factory calls are in the trust layer's OpenAPI document", () => {
  // Until a person records the build production runs (the sandbox cannot reach the Console), no build is named and no
  // recording may sit there unchecked. Once one is named, its file missing fails here, at collection.
  const document = recordedTrustDocument(RECORDED_TRUST, recordedDir)

  it('records a document only for a build RECORDED_TRUST names', () => {
    if (!RECORDED_TRUST) expect(trustRecordings(recordedDir)).toEqual([])
    else
      expect(trustRecordings(recordedDir)).toContain(
        recordedTrustOpenapiFile(RECORDED_TRUST.gitSha),
      )
  })

  if (!document) return

  it.each(routes)('%s', (_, route) => {
    expect(routeProblems(document, route)).toEqual([])
  })
})

describe('the recorded document RECORDED_TRUST names', () => {
  const made: string[] = []
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const folder = (files: Record<string, OpenApiDocument>) => {
    const dir = mkdtempSync(join(tmpdir(), 'trust-recorded-'))
    made.push(dir)
    for (const [name, doc] of Object.entries(files))
      writeFileSync(join(dir, name), JSON.stringify(doc))
    return dir
  }

  it('is none while no build is named', () => {
    expect(recordedTrustDocument(null, folder({}))).toBeUndefined()
  })

  it('fails when the named build is not recorded, rather than checking nothing', () => {
    const dir = folder({ 'trust-old-openapi.json': sample() })
    expect(() => recordedTrustDocument({ gitSha: 'new' }, dir)).toThrow(
      /RECORDED_TRUST names trust-new-openapi\.json, which is not in/,
    )
  })

  it('reads the named build, an older recording kept beside it', () => {
    const newer = sample()
    delete newer.paths['/v1/validators/{validatorId}']
    const dir = folder({ 'trust-old-openapi.json': sample(), 'trust-new-openapi.json': newer })
    expect(recordedTrustDocument({ gitSha: 'new' }, dir)).toEqual(newer)
  })
})

/** A document written for this test, not a recording: it shows the check turns red on each kind of drift. */
const sample = (): OpenApiDocument => ({
  paths: {
    '/v1/guard': {
      post: {
        requestBody: {
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/GuardRequest' } },
          },
        },
        responses: {
          '200': {
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/GuardAnswer' } },
            },
          },
          '422': {
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Blocked' } } },
          },
        },
      },
    },
    '/v1/validators/{validatorId}': { delete: { responses: { '204': {} } } },
  },
  components: {
    schemas: {
      GuardRequest: { type: 'object', properties: { direction: {}, content: {} } },
      GuardAnswer: {
        oneOf: [
          { type: 'object', properties: { action: {} } },
          { type: 'object', properties: { action: {}, content: {} } },
        ],
      },
      Blocked: {
        allOf: [{ properties: { code: {} } }, { properties: { policy: {}, reason: {} } }],
      },
    },
  },
})

describe('the check against a document', () => {
  it('passes a route the document describes, whatever it names a path parameter', () => {
    expect(routeProblems(sample(), TRUST_ROUTES.guard)).toEqual([])
    expect(routeProblems(sample(), TRUST_ROUTES.deleteValidator)).toEqual([])
  })

  it('fails a method or a path the document does not have', () => {
    expect(routeProblems(sample(), TRUST_ROUTES.version)).toEqual([
      'GET /v1/version is not in the document',
    ])
    expect(routeProblems(sample(), { ...TRUST_ROUTES.guard, method: 'GET' })).toEqual([
      'GET /v1/guard is not in the document',
    ])
  })

  it('fails when a field the factory sends is removed from the request body', () => {
    const document = sample()
    delete document.components!.schemas!.GuardRequest!.properties!.content
    expect(routeProblems(document, TRUST_ROUTES.guard)).toEqual([
      'POST /v1/guard does not accept content',
    ])
  })

  it('fails when a field the factory reads is removed from every answer', () => {
    const document = sample()
    delete document.components!.schemas!.Blocked!.allOf![1]!.properties!.policy
    expect(routeProblems(document, TRUST_ROUTES.guard)).toEqual([
      'POST /v1/guard does not declare policy',
    ])
  })

  it('fails a route that sends a body when the document takes none', () => {
    const document = sample()
    delete document.paths['/v1/guard']!.post!.requestBody
    expect(routeProblems(document, TRUST_ROUTES.guard)).toEqual([
      'POST /v1/guard documents no JSON request body',
    ])
  })
})
