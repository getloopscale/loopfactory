import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { engineRoutePath, TRACE_ROUTES, type TraceRoute } from './contract'
import { listItemSchema } from './search'

/**
 * LoopTrace's own `/openapi.json`, served by its Hono app at loop-trace `7408a5fb` (develop, 2026-12-28), with the
 * experiment routes mounted: `createApp` registers them only when it is given their dependencies, so the recording
 * passed a stub for those as it did for the span repository. A new call the factory makes goes into `TRACE_ROUTES`,
 * and this test fails until the recorded document lists it.
 */
const document = JSON.parse(
  readFileSync(
    join(__dirname, '../../test/recorded/looptrace-7408a5fb-2026-12-28-openapi.json'),
    'utf8',
  ),
) as {
  paths: Record<string, Record<string, unknown>>
  components: { schemas: Record<string, Schema> }
}

type Schema = {
  $ref?: string
  type?: string
  properties?: Record<string, Schema>
  items?: Schema
}

const resolve = (schema: Schema): Schema =>
  schema.$ref
    ? resolve(document.components.schemas[schema.$ref.replace('#/components/schemas/', '')]!)
    : schema

/** The properties of the object at `at` under a component, stepping into arrays. */
function propertiesAt(component: string, at: readonly string[]): string[] {
  let schema = resolve({ $ref: `#/components/schemas/${component}` })
  for (const key of at) {
    schema = resolve(schema.properties![key]!)
    if (schema.type === 'array') schema = resolve(schema.items!)
  }
  return Object.keys(schema.properties ?? {})
}

const routes = Object.entries(TRACE_ROUTES) as [string, TraceRoute][]

describe("the routes the factory calls are in LoopTrace's OpenAPI document", () => {
  it.each(routes)('%s', (_, route) => {
    const operations = document.paths[engineRoutePath(route.path)]
    expect(operations, `${route.path} is not a path of LoopTrace`).toBeDefined()
    expect(operations![route.method.toLowerCase()], `${route.method} ${route.path}`).toBeDefined()
  })

  it.each(routes.filter(([, r]) => r.reads))('%s answers every field the factory reads', (_, r) => {
    const ok = (
      document.paths[engineRoutePath(r.path)]![r.method.toLowerCase()] as {
        responses: { '200': { content: { 'application/json': { schema: Schema } } } }
      }
    ).responses['200'].content['application/json'].schema
    // A route the document gives no schema for is read against the component LoopTrace builds its answer from.
    if (ok.$ref) expect(ok.$ref).toBe(`#/components/schemas/${r.reads!.component}`)
    const documented = propertiesAt(r.reads!.component, r.reads!.at)
    const missing = r.reads!.fields.filter((f) => !documented.includes(f))
    expect(missing).toEqual([...(r.reads!.undocumented ?? [])])
  })

  it('the list is read with exactly the fields the contract declares', () => {
    expect(Object.keys(listItemSchema.shape).sort()).toEqual(
      [...TRACE_ROUTES.list.reads.fields].sort(),
    )
  })
})
