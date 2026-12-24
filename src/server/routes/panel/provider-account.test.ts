import { executeWebRequest } from 'loopzero/server/http'
import { afterEach, expect, it, vi } from 'vitest'
import * as routes from './provider-account'

const secret = 'private-candidate'
const request = (method: string, id?: string, key = secret) =>
  executeWebRequest(
    new Request('http://localhost/api/panel/provider-account', {
      method,
      headers: { 'content-type': 'application/json', 'x-loopzero-action': '1' },
      body: method === 'POST' ? JSON.stringify({ provider: 'openai', key }) : undefined,
    }),
    routes,
    {
      middleware: [
        async (_request, context, next) => {
          if (id) context.subject = { id }
          return next()
        },
      ],
    },
  )

afterEach(() => vi.unstubAllGlobals())
it.each(['GET', 'POST'])(
  'returns 403 on %s for anonymous callers and non-owners',
  async (method) => {
    for (const id of [undefined, 'person:9']) expect((await request(method, id)).status).toBe(403)
  },
)
it('validates owner input and never returns a key echoed by the provider', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({ error: { message: 'invalid ' + secret } }, { status: 401 }),
  )
  const invalid = await request('POST', 'owner', secret + ' invalid')
  expect(invalid.status).toBe(400)
  expect(await invalid.text()).not.toContain(secret)
  const response = await request('POST', 'owner')
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ state: 'refused', status: 401, said: 'invalid [key]' })
})
