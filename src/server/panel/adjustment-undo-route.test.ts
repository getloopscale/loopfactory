import { executeWebRequest } from 'loopzero/server/http'
import { describe, expect, it, vi } from 'vitest'

const undo = vi.hoisted(() => vi.fn(async () => ({ id: 3, state: 'undone' as const })))
vi.mock('./overlay-adjustments', () => ({ undoAdjustmentByOwner: undo }))
vi.mock('../db', () => ({ getDb: () => ({}) }))

import * as routes from '../routes/panel/repositories/[owner]/[name]/adjustments/[id]/undo'

const request = (id?: string) =>
  executeWebRequest(
    new Request('http://localhost/api/panel/repositories/paulo/app/adjustments/3/undo', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loopzero-action': '1' },
    }),
    routes,
    {
      params: { owner: 'paulo', name: 'app', id: '3' },
      middleware: [
        async (_request, context, next) => {
          if (id) context.subject = { id }
          return next()
        },
      ],
    },
  )

describe('POST /api/panel/repositories/:owner/:name/adjustments/:id/undo', () => {
  it('answers 403 to an anonymous caller and to a person who is not the owner, and undoes nothing', async () => {
    for (const id of [undefined, 'person:9']) expect((await request(id)).status).toBe(403)
    expect(undo).not.toHaveBeenCalled()
  })

  it('undoes the adjustment for the owner', async () => {
    const response = await request('owner')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ id: 3, state: 'undone' })
    expect(undo).toHaveBeenCalledWith({}, 'paulo/app', 3)
  })
})
