import { gzipSync } from 'node:zlib'

/** Below this many bytes gzip saves nothing worth a header: the answer goes as it is. */
const SMALLEST = 1024

/** True when `accept-encoding` lists gzip (or `*`) with a weight above zero. */
export function acceptsGzip(header: string | null): boolean {
  if (!header) return false
  return header.split(',').some((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(';')
    if (name !== 'gzip' && name !== '*') return false
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='))
    return q === undefined || Number(q.slice(2)) > 0
  })
}

/**
 * A panel answer as JSON, gzipped when the client accepts it (#1967). The list of tasks ran to a megabyte and
 * failed on a weak connection. LoopZero's file middleware runs before routing and cannot wrap a route's answer
 * (its README, "`next` is supported on one of the two paths"), so a route that answers a lot returns through this.
 */
export function jsonAnswer(request: Request, value: unknown): Response {
  const body = JSON.stringify(value)
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    vary: 'accept-encoding',
  })
  if (Buffer.byteLength(body) < SMALLEST || !acceptsGzip(request.headers.get('accept-encoding')))
    return new Response(body, { status: 200, headers })
  headers.set('content-encoding', 'gzip')
  return new Response(gzipSync(body), { status: 200, headers })
}
