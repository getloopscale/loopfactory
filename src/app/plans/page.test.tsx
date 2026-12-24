// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router'
import { it, expect, afterEach } from 'vitest'
import Plans from './page'
import Plan from './[planId]/page'
afterEach(cleanup)

function Destination() {
  const { pathname, search } = useLocation()
  return <p>{pathname + search}</p>
}

it.each([
  ['/plans', '/requests'],
  ['/plans/3', '/requests?plan=3'],
])('redirects %s to Requests', async (from, to) => {
  render(
    <MemoryRouter initialEntries={[from]}>
      <Routes>
        <Route path="/plans" element={<Plans />} />
        <Route path="/plans/:planId" element={<Plan />} />
        <Route path="/requests" element={<Destination />} />
      </Routes>
    </MemoryRouter>,
  )
  expect(await screen.findByText(to)).toBeDefined()
})
