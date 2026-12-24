import { it, expect } from 'vitest'
import { redirectPlans } from '../middleware/plans-redirect'

it('redirects legacy plan pages without intercepting the API', () => {
  const get = (path: string) => redirectPlans(new Request('http://localhost' + path))
  expect(get('/plans')?.status).toBe(302)
  expect(get('/plans')?.headers.get('location')).toBe('/requests')
  expect(get('/plans/3/')?.headers.get('location')).toBe('/requests?plan=3')
  expect(get('/api/panel/plans')).toBeUndefined()
})
