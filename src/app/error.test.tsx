// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'

import ErrorPage from './error'
import { en } from './lib/copy/en'

afterEach(cleanup)

/** A page that throws while it draws, under the error page as the router mounts it. */
function failWith(error: unknown) {
  const Broken = () => {
    throw error
  }
  const router = createMemoryRouter([
    { path: '/', errorElement: <ErrorPage />, children: [{ index: true, element: <Broken /> }] },
  ])
  render(<RouterProvider router={router} />)
}

describe('the error page', () => {
  it('says what failed and offers a reload and the health page', () => {
    failWith(new Error('board answered 500'))

    expect(screen.getByRole('heading', { name: en.errorPage.title })).toBeTruthy()
    expect(screen.getByText('board answered 500')).toBeTruthy()
    expect(screen.getByRole('button', { name: en.errorPage.reload })).toBeTruthy()
    expect(screen.getByRole('link', { name: en.errorPage.health }).getAttribute('href')).toBe(
      '/health',
    )
  })

  it('shows no empty detail when the error carries no text', () => {
    failWith('plain')

    expect(screen.getByRole('heading', { name: en.errorPage.title })).toBeTruthy()
    expect(document.querySelector('p.font-mono')).toBeNull()
  })
})
