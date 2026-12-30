// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { METRIC_NAMES, METRICS } from '../../server/metrics/config'
import type { MetricRow, MetricsReport } from '../../shared/panel'
import { CopyProvider, LANGUAGE_KEY } from '../lib/copy'
import { en } from '../lib/copy/en'
import { ptBR } from '../lib/copy/pt-BR'

import { MetricsSection } from './MetricsSection'

const report = (extra: Partial<MetricsReport>): MetricsReport => ({
  rows: [],
  signals: [],
  ...extra,
})

function answer(body: MetricsReport) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })),
  )
}

beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the builder sessions a conflict started', () => {
  it('says how many ran in the last 14 days and in the 14 before', async () => {
    answer(report({ conflictSessions: { last14Days: 2, previous14Days: 14 } }))

    render(<MetricsSection />)

    const line = await screen.findByText(/Builder sessions started by a conflict/)
    expect(line.textContent).toContain('2 in the last 14 days')
    expect(line.textContent).toContain('14 in the 14 before')
  })

  it('says nothing when the report has no count', async () => {
    answer(report({}))

    render(<MetricsSection />)

    await screen.findByText(/Not enough finished work/)
    expect(screen.queryByText(/Builder sessions started by a conflict/)).toBeNull()
  })
})

const row = (over: Partial<MetricRow>): MetricRow => ({
  metric: 'first_pass_checks',
  label: 'Checks green on the first verification',
  unit: 'share',
  worse: 'down',
  repository: 'paulo/app',
  day: '2026-12-29',
  value: 0.75,
  samples: 4,
  mean: null,
  sd: null,
  band: 'no_baseline',
  rules: [],
  ...over,
})

function inPortuguese() {
  localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
  render(
    <CopyProvider>
      <MetricsSection />
    </CopyProvider>,
  )
}

describe("an indicator's name (#1818)", () => {
  it('is in the language of the panel, in the table and in its signals', async () => {
    answer(
      report({
        rows: [row({})],
        signals: [
          {
            metric: 'rework_rounds',
            label: 'Rework rounds per run',
            repository: '*',
            day: '2026-12-29',
            rule: 'beyond_3_sigma',
            tier: 'show',
            value: 3,
            mean: 1,
            sd: 0.2,
            issueUrl: null,
            error: null,
          },
        ],
      }),
    )

    inPortuguese()

    await screen.findByText(ptBR.metrics.labels.first_pass_checks)
    expect(screen.getByText(ptBR.metrics.labels.rework_rounds)).toBeDefined()
    expect(screen.queryByText('Checks green on the first verification')).toBeNull()
    expect(screen.queryByText('Rework rounds per run')).toBeNull()
  })

  it("is the server's when the panel has none for the indicator", async () => {
    answer(report({ rows: [row({ metric: 'retired_metric', label: 'A retired indicator' })] }))

    inPortuguese()

    await screen.findByText('A retired indicator')
  })

  it('exists in every language for every indicator the factory measures', () => {
    for (const metric of METRIC_NAMES) {
      expect(en.metrics.labels[metric], metric).toBe(METRICS[metric].label)
      expect(ptBR.metrics.labels[metric], metric).toBeTruthy()
    }
    expect(Object.keys(ptBR.metrics.labels).sort()).toEqual([...METRIC_NAMES].sort())
  })
})

describe('the table of indicators (#1818)', () => {
  it('has four columns, with the repository and the day under the name', async () => {
    answer(report({ rows: [row({})] }))

    inPortuguese()

    const name = await screen.findByText(ptBR.metrics.labels.first_pass_checks)
    const headers = screen.getAllByRole('columnheader')
    expect(headers.map((h) => h.textContent)).toEqual([
      'Indicador',
      'Valor',
      'Linha de base',
      'Faixa',
    ])
    const cell = name.closest('td')
    expect(cell?.textContent).toContain('paulo/app')
    expect(cell?.textContent).toContain('2026-12-29')
  })

  it('keeps the headers of the short columns and the band on one line', async () => {
    answer(report({ rows: [row({})] }))

    inPortuguese()

    const band = await screen.findByText('sem linha de base ainda')
    expect(band.closest('td')?.className).toContain('whitespace-nowrap')
    for (const header of screen.getAllByRole('columnheader').slice(1)) {
      expect(header.className).toContain('whitespace-nowrap')
    }
  })
})
