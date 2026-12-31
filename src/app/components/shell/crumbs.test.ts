import { describe, expect, it } from 'vitest'

import { en } from '../../lib/copy/en'
import { ptBR } from '../../lib/copy/pt-BR'

import { crumbs } from './crumbs'

describe('the crumbs of the automations page (#1099)', () => {
  it('put it under Operations, in both languages', () => {
    expect(crumbs('/automations', en)).toEqual([en.menu.groups.operation, en.places.automations])
    expect(crumbs('/automations', ptBR)).toEqual([
      ptBR.menu.groups.operation,
      ptBR.places.automations,
    ])
  })
})

describe('the crumbs of the requests and history pages', () => {
  it('name the menu group and the page, as every other page does', () => {
    expect(crumbs('/requests', en)).toEqual([en.menu.groups.operation, en.places.requests])
    expect(crumbs('/history', ptBR)).toEqual([ptBR.menu.groups.factory, ptBR.places.history])
  })
})

describe('the crumbs of the trust page (#1959)', () => {
  it('put it under Operations, in both languages', () => {
    expect(crumbs('/trust', en)).toEqual([en.menu.groups.operation, en.places.trust])
    expect(crumbs('/trust', ptBR)).toEqual([ptBR.menu.groups.operation, ptBR.places.trust])
  })
})
