// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router'
import { afterEach, it, expect } from 'vitest'
import PlansPage from './page'
import PlanPage from './[planId]/page'

afterEach(cleanup)
function Destination() {
  const { pathname, search } = useLocation()
  return <p>{pathname + search}</p>
}
it.each([
  ['/plans', '/requests'],
  ['/plans/42', '/requests?plan=42'],
  ['/plans/bad', '/requests'],
])('redirects %s to Requests', async (from, to) => {
  render(
    <MemoryRouter initialEntries={[from]}>
      <Routes>
        <Route path="/plans" element={<PlansPage />} />
        <Route path="/plans/:planId" element={<PlanPage />} />
        <Route path="/requests" element={<Destination />} />
      </Routes>
    </MemoryRouter>,
  )
  expect(await screen.findByText(to)).toBeDefined()
})
