// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  FindingView,
  HealthReport,
  InboxItem,
  MetricsReport,
  TaskCard,
  TaskDetail,
  WatchView,
} from '../shared/panel'

import { Conversation } from './components/Conversation'
import { TaskActions } from './components/TaskActions'
import { TaskDetailView } from './components/TaskDetail'
import { Transcript } from './components/Transcript'
import { CopyProvider, LANGUAGE_KEY } from './lib/copy'
import { en } from './lib/copy/en'
import { ptBR } from './lib/copy/pt-BR'
import HealthPage from './health/page'
import InboxPage from './inbox/page'
import { describeEvent, shortSha } from './lib/format'
import LoginPage from './login/page'
import SetupPage from './setup/page'
import TaskPage from './tasks/[id]/page'
import { WatchPanel } from './components/WatchPanel'
import { Card } from './components/Board'

const base: TaskCard = {
  id: 5,
  repository: 'paulo/app',
  issueNumber: 7,
  title: 'Add truncate',
  stage: 'done',
  column: 'review',
  pullRequestUrl: 'https://github.com/paulo/app/pull/9',
  headSha: 'abcdef123456',
  costUsd: 0.2,
  attempts: 2,
  createdAt: '2026-11-04T10:00:00Z',
  updatedAt: '2026-11-04T10:05:00Z',
  leadTime: { minutes: 5, status: 'on_track', running: true },
  approved: false,
  integrated: false,
  waitingForChecks: false,
  waitingOnBase: null,
  returned: null,
  queue: null,
  resolved: false,
  retryable: null,
  retryAt: null,
  preRelease: {
    tag: 'pre/7-abcdef1',
    url: 'https://github.com/paulo/app/releases/tag/pre%2F7-abcdef1',
  },
  release: null,
  mainRed: false,
  releaseWait: null,
  working: null,
  lastAgent: null,
}

const detail = (over: Partial<TaskDetail> = {}): TaskDetail => ({
  task: base,
  timeline: [
    {
      id: 1,
      stage: 'build',
      at: '2026-11-04T10:00:00Z',
      detail: { harness: 'claude-code', attempt: 1 },
    },
    {
      id: 2,
      stage: 'done',
      at: '2026-11-04T10:05:00Z',
      detail: { pullRequestUrl: base.pullRequestUrl },
    },
  ],
  evidence: [
    {
      id: 1,
      name: 'test',
      command: 'npm test',
      sha: 'abcdef123456',
      passed: true,
      exitCode: 0,
      timedOut: false,
      durationMs: 1500,
      output: '# pass 6',
      omitted: [],
      artifacts: [
        { id: 9, path: 'screenshots/home.png', contentType: 'image/png', sizeBytes: 2048 },
      ],
      at: '2026-11-04T10:03:00Z',
    },
  ],
  securityReviews: [],
  reviews: [
    {
      id: 1,
      round: 1,
      sha: 'abcdef123456',
      reviewer: 'claude-code',
      verdict: 'changes',
      summary: 'max=0 slips through',
      findings: [{ severity: 'major', file: 'src/t.js', issue: 'reject max below 1' }],
      at: '2026-11-04T10:04:00Z',
    },
  ],
  plans: [],
  questions: [],
  decisions: [],
  coordinatorActions: [],
  deliveries: [],
  watches: [],
  runs: [],
  messages: [],
  ...over,
})

type Call = { url: string; method: string; body?: unknown; csrf?: string }
function serve(routes: Record<string, unknown | (() => Response)>) {
  const calls: Call[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      calls.push({
        url,
        method,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        csrf: (init.headers as Record<string, string> | undefined)?.['x-loopzero-action'],
      })
      const answer = routes[`${method} ${url}`]
      if (answer === undefined)
        return new Response(JSON.stringify({ message: 'no route' }), { status: 404 })
      return typeof answer === 'function'
        ? (answer as () => Response)()
        : new Response(JSON.stringify(answer), { status: 200 })
    }),
  )
  return calls
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function renderTask(id = 5) {
  render(
    <MemoryRouter initialEntries={[`/tasks/${id}`]}>
      <Routes>
        <Route path="/tasks/:id" element={<TaskPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('the side of the task page', () => {
  const frame = () => document.querySelector('[data-layout="workbench"]')

  it('keeps saved review notes disabled while only the waiting question can be sent back', async () => {
    const waiting = detail({ task: { ...base, stage: 'waiting' }, sendBackQuestionId: 17 })
    const calls = serve({
      'GET /api/panel/tasks/5': waiting,
      'GET /api/panel/tasks/5/diff': { state: 'no_pull_request' },
    })
    localStorage.setItem(
      'review-notes:5',
      JSON.stringify([{ id: '1', path: 'a.ts', line: 1, body: 'Rename' }]),
    )
    try {
      renderTask()
      expect(await screen.findByRole('button', { name: 'Ask for changes' })).toBeTruthy()
      fireEvent.click(screen.getByRole('tab', { name: /^Changes/ }))
      const review = await screen.findByRole('button', { name: 'Review and send' })
      expect((review as HTMLButtonElement).disabled).toBe(true)
      fireEvent.click(review)
      expect(screen.queryByRole('button', { name: 'Send back' })).toBeNull()
      expect(calls.some((call) => call.method === 'POST')).toBe(false)
    } finally {
      localStorage.removeItem('review-notes:5')
    }
  })

  it('takes more of the width while it shows the changes, and gives it back on another tab', async () => {
    serve({ 'GET /api/panel/tasks/5': detail() })
    renderTask()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Add truncate' })).toBeDefined())
    expect(frame()?.getAttribute('data-side')).toBe('narrow')

    fireEvent.click(screen.getByRole('tab', { name: /^Changes/ }))
    expect(frame()?.getAttribute('data-side')).toBe('wide')

    fireEvent.click(screen.getByRole('tab', { name: /^Runs/ }))
    expect(frame()?.getAttribute('data-side')).toBe('narrow')
  })

  it('closes on its button and opens again on the tab it was showing', async () => {
    serve({ 'GET /api/panel/tasks/5': detail() })
    renderTask()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Add truncate' })).toBeDefined())
    fireEvent.click(screen.getByRole('tab', { name: /^Runs/ }))

    fireEvent.click(screen.getByRole('button', { name: 'Hide the details' }))
    expect(frame()?.getAttribute('data-side')).toBe('closed')
    expect(screen.queryByRole('tab', { name: /^Runs/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Show the details' }))
    expect(frame()?.getAttribute('data-side')).toBe('narrow')
    expect(screen.getByRole('tab', { name: /^Runs/ }).getAttribute('aria-selected')).toBe('true')
  })

  it('keeps every tab label on one line and scrolls the bar instead, in Portuguese (#1121)', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    serve({ 'GET /api/panel/tasks/5': detail() })
    render(
      <MemoryRouter initialEntries={['/tasks/5']}>
        <CopyProvider>
          <Routes>
            <Route path="/tasks/:id" element={<TaskPage />} />
          </Routes>
        </CopyProvider>
      </MemoryRouter>,
    )
    const timeline = await screen.findByRole('tab', { name: /^Linha do tempo/ })
    window.localStorage.clear()
    expect(frame()?.getAttribute('data-side')).toBe('narrow')
    expect(screen.getByRole('tablist').className).toContain('overflow-x-auto')
    for (const tab of screen.getAllByRole('tab')) {
      expect(tab.className).toContain('whitespace-nowrap')
      expect(tab.className).toContain('shrink-0')
      expect(tab.className).not.toContain('flex-1')
    }
    expect(timeline.getAttribute('aria-selected')).toBe('true')
    fireEvent.click(screen.getByRole('tab', { name: /^Execuções/ }))
    expect(screen.getByRole('tab', { name: /^Execuções/ }).getAttribute('aria-selected')).toBe(
      'true',
    )
  })
})

describe("the task's session in LoopTrace (#1898)", () => {
  it('links the session when the server gives its address', async () => {
    const url = 'http://lt/observability/sessions?session=task%3A5'
    serve({ 'GET /api/panel/tasks/5': detail({ traceSessionUrl: url }) })
    renderTask()
    const link = await screen.findByRole('link', { name: 'LoopTrace session' })
    expect(link.getAttribute('href')).toBe(url)
    expect(link.getAttribute('target')).toBe('_blank')
  })

  it('shows no link without the address', async () => {
    serve({ 'GET /api/panel/tasks/5': detail({ traceSessionUrl: null }) })
    renderTask()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Add truncate' })).toBeDefined())
    expect(screen.queryByRole('link', { name: 'LoopTrace session' })).toBeNull()
  })
})

describe('the task page when only the id in the address changes', () => {
  function Go({ to }: { to: string }) {
    const navigate = useNavigate()
    return <button onClick={() => void navigate(to)}>go</button>
  }

  it('shows none of the note or the draft written for the task before', async () => {
    serve({
      'GET /api/panel/tasks/5': detail(),
      'GET /api/panel/tasks/6': detail({ task: { ...base, id: 6, title: 'Fix the parser' } }),
    })
    render(
      <MemoryRouter initialEntries={['/tasks/5']}>
        <Go to="/tasks/6" />
        <Routes>
          <Route path="/tasks/:id" element={<TaskPage />} />
        </Routes>
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Add truncate' })).toBeDefined())
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'A draft for task 5.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ask for changes' }))
    const note = screen
      .getAllByRole('textbox')
      .find((box) => (box as HTMLTextAreaElement).value === '')!
    fireEvent.change(note, { target: { value: 'A note for task 5.' } })

    fireEvent.click(screen.getByRole('button', { name: 'go' }))

    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Fix the parser' })).toBeDefined(),
    )
    const values = screen.getAllByRole('textbox').map((box) => (box as HTMLTextAreaElement).value)
    expect(values).not.toContain('A draft for task 5.')
    expect(values).not.toContain('A note for task 5.')
  })
})

describe('task page', () => {
  it('shows the timeline, the evidence with its output, and the review with its findings', async () => {
    serve({ 'GET /api/panel/tasks/5': detail() })
    renderTask()

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Add truncate' })).toBeDefined())
    expect(screen.getByText('claude-code, attempt 1')).toBeDefined()
    expect(screen.getByText('npm test')).toBeDefined()
    expect(screen.getByText('Passed')).toBeDefined()
    expect(screen.getByText('# pass 6')).toBeDefined()
    expect(screen.getByText('Attempt 1: changes')).toBeDefined()
    expect(screen.getByText(/reject max below 1/)).toBeDefined()
    expect(screen.getByText('abcdef1')).toBeDefined()
    expect(screen.getByRole('link', { name: 'Pull request' }).getAttribute('href')).toBe(
      base.pullRequestUrl,
    )
  })

  it('shows earlier failures and the summary when failed evidence is expanded', async () => {
    const output = [
      'not ok 1 - missing greeting',
      'not ok 5 - incorrect title',
      'ok 6 - passing test\n'.repeat(250),
      'not ok 21 - release check intentionally fails',
      '# tests 41\n# pass 38\n# fail 3',
    ].join('\n')
    const task = detail()
    serve({
      'GET /api/panel/tasks/5': detail({
        evidence: [{ ...task.evidence[0], passed: false, exitCode: 1, output }],
      }),
    })
    renderTask()

    const summary = await screen.findByText(en.task.output, { selector: 'summary' })
    fireEvent.click(summary)
    const disclosure = summary.closest('details')
    expect(disclosure?.open).toBe(true)
    expect(disclosure?.querySelector('pre')?.textContent).toBe(output)
  })

  describe('a check that failed (#1593)', () => {
    const failing = (stage: TaskCard['stage']) => {
      const ok = detail().evidence[0]
      return detail({
        task: { ...base, stage },
        evidence: [
          { ...ok, id: 1, name: 'install', command: 'npm ci', sha: 'c5357c3aa', output: '' },
          {
            ...ok,
            id: 2,
            sha: 'c5357c3aa',
            passed: false,
            exitCode: 1,
            output: 'ok 71 - fine\nnot ok 72 - always red\n# fail 1',
            artifacts: [],
          },
        ],
        questions: [
          {
            id: 1,
            body: 'Should I preserve the required failing test?',
            askedAt: '2026-11-04T10:04:00Z',
            answer: null,
            answeredBy: null,
            answeredAt: null,
          },
        ],
      })
    }

    it('is said on the conversation tab with its output and the next step', async () => {
      serve({ 'GET /api/panel/tasks/5': failing('waiting') })
      render(
        <MemoryRouter>
          <TaskDetailView id={5} tabbed />
        </MemoryRouter>,
      )
      const block = await screen.findByRole('region', { name: en.task.failedChecks })
      expect(
        screen.getByRole('tab', { name: en.task.tabs.conversation }).getAttribute('aria-selected'),
      ).toBe('true')
      expect(block.closest('.hidden')).toBeNull()
      const inside = within(block)
      expect(inside.getByText('npm test')).toBeDefined()
      expect(inside.queryByText('npm ci')).toBeNull()
      expect(inside.getByText(/exit 1/)).toBeDefined()
      expect(inside.getByText('not ok 72 - always red')).toBeDefined()
      expect(block.querySelector('pre')?.textContent).toContain('# fail 1')
      expect(inside.getByText(en.task.failedCheckNext.waiting)).toBeDefined()
      expect(screen.getByText('Should I preserve the required failing test?')).toBeDefined()

      fireEvent.click(inside.getByRole('button', { name: en.task.openEvidence }))
      expect(
        screen
          .getByRole('tab', { name: new RegExp(en.task.tabs.evidence) })
          .getAttribute('aria-selected'),
      ).toBe('true')
    })

    it('is not said once the task is done', async () => {
      serve({ 'GET /api/panel/tasks/5': failing('done') })
      renderTask()
      await screen.findByRole('heading', { name: 'Add truncate' })
      expect(screen.queryByRole('region', { name: en.task.failedChecks })).toBeNull()
    })

    it('is not said when the latest checks passed', async () => {
      serve({ 'GET /api/panel/tasks/5': detail({ task: { ...base, stage: 'waiting' } }) })
      renderTask()
      await screen.findByRole('heading', { name: 'Add truncate' })
      expect(screen.queryByRole('region', { name: en.task.failedChecks })).toBeNull()
    })
  })

  it('shows the outcome of the test proof beside the checks', async () => {
    serve({
      'GET /api/panel/tasks/5': detail({
        testProofs: [
          {
            id: 1,
            sha: 'abcdef1234',
            outcome: 'proven',
            detail: 'unit',
            files: ['a.test.ts'],
            at: '2026-11-25T10:00:00Z',
          },
          {
            id: 2,
            sha: '1234567abc',
            outcome: 'not_run',
            detail: 'no such commit',
            files: [],
            at: '2026-11-25T10:00:00Z',
          },
        ],
      }),
    })
    renderTask()

    await waitFor(() =>
      expect(screen.getByText('Proven: the tests fail on the base')).toBeDefined(),
    )
    expect(screen.getByText('unit')).toBeDefined()
    expect(screen.getByText('Not run')).toBeDefined()
    expect(screen.getByText('no such commit')).toBeDefined()
  })

  it('shows a question and what to do about it, then the answer when there is one', async () => {
    serve({
      'GET /api/panel/tasks/5': detail({
        task: { ...base, stage: 'waiting', column: 'waiting', headSha: null },
        questions: [
          {
            id: 1,
            body: 'A or B?',
            askedAt: '2026-11-04T10:00:00Z',
            answer: null,
            answeredBy: null,
            answeredAt: null,
          },
          {
            id: 2,
            body: 'And C?',
            askedAt: '2026-11-04T10:10:00Z',
            answer: 'Yes',
            answeredBy: 'paulo',
            answeredAt: '2026-11-04T10:11:00Z',
          },
        ],
      }),
    })
    renderTask()
    await waitFor(() => expect(screen.getByText('A or B?')).toBeDefined())
    expect(screen.getByText(/Reply in a comment on the issue/)).toBeDefined()
    expect(screen.getByText('paulo answered: Yes')).toBeDefined()
  })

  describe('an open question with no checks run (#1693)', () => {
    const asking = () =>
      detail({
        task: { ...base, stage: 'waiting', column: 'waiting', headSha: null },
        evidence: [],
        questions: [
          {
            id: 1,
            body: 'Earlier?',
            askedAt: '2026-11-04T10:00:00Z',
            answer: 'Yes',
            answeredBy: 'paulo',
            answeredAt: '2026-11-04T10:01:00Z',
          },
          {
            id: 7,
            body: 'Proceed with docs/status.md?',
            askedAt: '2026-11-04T10:10:00Z',
            answer: null,
            answeredBy: null,
            answeredAt: null,
          },
        ],
      })

    it('answers the waiting question from the task page', async () => {
      const calls = serve({
        'GET /api/panel/tasks/5': asking(),
        'POST /api/requests/5/answer': { taskId: 5, questionId: 7, commentId: '1' },
      })
      renderTask()
      await screen.findByText('Proceed with docs/status.md?')
      // One box, for the open question only.
      const boxes = screen.getAllByRole('textbox', { name: en.requests.answerLabel })
      expect(boxes).toHaveLength(1)
      fireEvent.change(boxes[0]!, { target: { value: 'Keep it unchanged' } })
      fireEvent.click(screen.getByRole('button', { name: en.requests.send }))
      expect(await screen.findByText(en.requests.answered)).toBeDefined()
      const sent = calls.find((c) => c.method === 'POST')
      expect(sent?.url).toBe('/api/requests/5/answer')
      expect(sent?.body).toEqual({ questionId: 7, text: 'Keep it unchanged' })
    })

    it('says no check ran because the agent asked, on the question and in Evidence', async () => {
      serve({ 'GET /api/panel/tasks/5': asking() })
      renderTask()
      const questions = await screen.findByRole('region', { name: en.task.questions })
      expect(within(questions).getByText(en.task.noChecksAsked)).toBeDefined()
      const evidence = screen.getByRole('region', { name: en.task.evidence })
      expect(within(evidence).getByText(en.task.noChecksAsked)).toBeDefined()
      expect(within(evidence).queryByText(en.task.noChecks)).toBeNull()
    })

    // A block squeezed in a column of fixed height cut the actions and the answer box (#1793): each keeps
    // its height, and the column scrolls instead.
    const keepsItsHeight = async () => {
      await screen.findByText('Proceed with docs/status.md?')
      expect(screen.getByRole('button', { name: en.taskActions.askChanges })).toBeDefined()
      const actions = screen.getByRole('region', { name: en.taskActions.title })
      const questions = screen.getByRole('region', { name: en.task.questions })
      expect(actions.className).toContain('shrink-0')
      expect(questions.className).toContain('shrink-0')
      expect(
        within(questions).getByRole('textbox', { name: en.requests.answerLabel }),
      ).toBeDefined()
      expect(actions.parentElement?.className).toContain('overflow-y-auto')
    }

    it('keeps the actions and the answer box whole on the task page (#1793)', async () => {
      serve({ 'GET /api/panel/tasks/5': { ...asking(), sendBackQuestionId: 7 } })
      renderTask()
      await keepsItsHeight()
      expect(document.querySelector('[data-layout="workbench"]')).not.toBeNull()
    })

    it('keeps the actions and the answer box whole in the inbox pane (#1793)', async () => {
      serve({ 'GET /api/panel/tasks/5': { ...asking(), sendBackQuestionId: 7 } })
      render(
        <MemoryRouter>
          <TaskDetailView id={5} tabbed />
        </MemoryRouter>,
      )
      await keepsItsHeight()
      expect(document.querySelector('[data-layout="tabbed"]')).not.toBeNull()
    })

    it('offers no answer box once the task is not waiting', async () => {
      serve({
        'GET /api/panel/tasks/5': { ...asking(), task: { ...base, stage: 'failed' } },
      })
      renderTask()
      await screen.findByText('Proceed with docs/status.md?')
      expect(screen.queryByRole('textbox', { name: en.requests.answerLabel })).toBeNull()
      expect(screen.queryByText(en.task.noChecksAsked)).toBeNull()
      expect(screen.getByText(en.task.noChecks)).toBeDefined()
    })
  })

  it('puts the question before the conversation', async () => {
    serve({
      'GET /api/panel/tasks/5': detail({
        task: { ...base, stage: 'waiting', column: 'waiting', headSha: null },
        questions: [
          {
            id: 1,
            body: 'A or B?',
            askedAt: '2026-11-04T10:00:00Z',
            answer: null,
            answeredBy: null,
            answeredAt: null,
          },
        ],
      }),
    })
    renderTask()
    const question = await screen.findByText('A or B?')
    const transcript = screen.getByRole('region', { name: en.conversation.heading })
    expect(
      question.compareDocumentPosition(transcript) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('says it could not load a task that is not there', async () => {
    serve({})
    renderTask(99)
    // It names the task that is missing and leads back, instead of the bare status (#1603).
    expect(await screen.findByText(en.task.notFound.title(99))).toBeDefined()
    expect(screen.getByText(en.task.notFound.body)).toBeDefined()
    expect(screen.getByRole('link', { name: en.task.notFound.back }).getAttribute('href')).toBe(
      '/inbox',
    )
    expect(screen.queryByText('no route')).toBeNull()
  })
})

describe('task actions', () => {
  const noop = () => {}

  it('approves the commit, with the header the server asks for', async () => {
    const calls = serve({ 'POST /api/panel/tasks/5/approve': { sha: 'abc' } })
    const onDone = vi.fn()
    render(<TaskActions detail={detail()} onDone={onDone} />)

    fireEvent.click(screen.getByRole('button', { name: 'Approve this commit' }))

    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('Approved at this commit.'),
    )
    // The commit the person saw goes with the approval, so a head that moved since is refused (#1685).
    expect(calls).toEqual([
      {
        url: '/api/panel/tasks/5/approve',
        method: 'POST',
        csrf: '1',
        body: { sha: 'abcdef123456' },
      },
    ])
    expect(onDone).toHaveBeenCalled()
  })

  it('asks for the integration branch to be merged, only where the server allows it', async () => {
    const calls = serve({ 'POST /api/panel/tasks/5/merge-base': { queued: true } })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<TaskActions detail={detail()} onDone={noop} />)
    fireEvent.click(screen.getByRole('button', { name: 'Merge the integration branch' }))
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe(
        'Merge of the integration branch queued.',
      ),
    )
    expect(calls).toEqual([{ url: '/api/panel/tasks/5/merge-base', method: 'POST', csrf: '1' }])
  })

  it('does not offer the merge of the integration branch for integrated work', () => {
    render(<TaskActions detail={detail({ task: { ...base, integrated: true } })} onDone={noop} />)
    expect(screen.queryByRole('button', { name: 'Merge the integration branch' })).toBeNull()
  })

  it('shows an approved commit as approved and does not offer it again', () => {
    render(<TaskActions detail={detail({ task: { ...base, approved: true } })} onDone={noop} />)
    expect((screen.getByRole('button', { name: 'Approved' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  it('offers Ask for changes while the builder waits after a failed check', () => {
    const task = { ...base, stage: 'waiting' as const, pullRequestUrl: null }
    const { rerender } = render(<TaskActions detail={detail({ task })} onDone={noop} />)
    expect(screen.queryByText('Ask for changes')).toBeNull()
    rerender(<TaskActions detail={detail({ task, sendBackQuestionId: 17 })} onDone={noop} />)
    expect(screen.getByRole('button', { name: 'Ask for changes' })).toBeTruthy()
    expect(screen.queryByText('Approve')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Ask for changes' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'For the first question' } })
    rerender(<TaskActions detail={detail({ task, sendBackQuestionId: 18 })} onDone={noop} />)
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('offers Ask for changes before the first push without check results', async () => {
    const calls = serve({ 'POST /api/panel/tasks/5/changes': { decisionId: 1 } })
    const waiting = detail({
      task: { ...base, stage: 'waiting', attempts: 1, headSha: null, pullRequestUrl: null },
      evidence: [],
      sendBackQuestionId: 18,
    })
    render(<TaskActions detail={waiting} onDone={noop} />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask for changes' }))
    const note = screen.getByRole('textbox')
    fireEvent.change(note, { target: { value: 'Check that the assertion throws.' } })
    fireEvent.keyDown(note, { key: 'Enter' })
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0].body).toEqual({ note: 'Check that the assertion throws.', questionId: 18 })
  })

  it('sends the change note for the waiting question', async () => {
    const calls = serve({ 'POST /api/panel/tasks/5/changes': { decisionId: 1 } })
    const waiting = detail({
      task: { ...base, stage: 'waiting', pullRequestUrl: null },
      sendBackQuestionId: 17,
    })
    render(<TaskActions detail={waiting} onDone={noop} />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask for changes' }))
    const note = screen.getByRole('textbox')
    fireEvent.change(note, { target: { value: '   ' } })
    expect((screen.getByRole('button', { name: 'Send back' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    fireEvent.change(note, { target: { value: 'Make the test pass.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send back' }))
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0].body).toEqual({ note: 'Make the test pass.', questionId: 17 })
  })

  it('sends changes back only with a note', async () => {
    const calls = serve({ 'POST /api/panel/tasks/5/changes': { decisionId: 1 } })
    render(<TaskActions detail={detail()} onDone={noop} />)
    // The form waits behind its button, so the actions stay one row.
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Ask for changes' }))
    const send = screen.getByRole('button', { name: 'Send back' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Rename the helper.' } })
    expect(send.disabled).toBe(false)
    fireEvent.click(send)

    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toMatchObject({
      url: '/api/panel/tasks/5/changes',
      body: { note: 'Rename the helper.' },
    })
  })

  it('waives an acceptance id of the latest plan with the send-back (#1684)', async () => {
    const calls = serve({ 'POST /api/panel/tasks/5/changes': { decisionId: 1 } })
    const plan = {
      id: 1,
      baseSha: 'abc',
      harness: 'claude-code',
      acceptance: [
        { id: 'A1', statement: 'it truncates', evidence: 'x' },
        { id: 'A17', statement: 'the CI workflow runs the tests', evidence: 'ci.yml' },
      ],
      files: [],
      order: [],
      risks: [],
      proof: [],
      outOfScope: [],
      at: '2026-11-04T10:01:00Z',
    }
    render(<TaskActions detail={detail({ plans: [plan] })} onDone={noop} />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask for changes' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Deliver without CI.' } })
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: 'Accept the work without A17: the CI workflow runs the tests',
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Send back' }))
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0].body).toEqual({ note: 'Deliver without CI.', waive: ['A17'] })
  })

  it('shows the reason when the server refuses', async () => {
    serve({
      'POST /api/panel/tasks/5/approve': () =>
        new Response(
          JSON.stringify({
            error: 'refused',
            message: 'only a task with a pull request can be approved',
          }),
          { status: 409 },
        ),
    })
    render(<TaskActions detail={detail()} onDone={noop} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve this commit' }))
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toMatch(/only a task with a pull request/),
    )
  })

  it('marks a failed task resolved another way only with a note saying where', async () => {
    const failed = detail({
      task: { ...base, stage: 'failed', column: 'attention', headSha: null },
    })
    const calls = serve({ 'POST /api/panel/tasks/5/resolve': { decisionId: 3, sha: 'h' } })
    render(<TaskActions detail={failed} onDone={noop} />)
    fireEvent.click(screen.getByRole('button', { name: 'Resolved another way' }))
    const mark = screen.getByRole('button', { name: 'Mark as resolved' }) as HTMLButtonElement
    expect(mark.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText(/Resolved another way/), {
      target: { value: 'Fixed by hand in #1389.' },
    })
    fireEvent.click(mark)

    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toMatchObject({
      url: '/api/panel/tasks/5/resolve',
      body: { note: 'Fixed by hand in #1389.' },
    })
  })

  it('cancels a handed-over task that will not be done, only with a reason (#1732)', async () => {
    const handoff = detail({
      task: { ...base, stage: 'handoff', column: 'attention', headSha: null },
    })
    const calls = serve({
      'POST /api/panel/tasks/5/cancel': { taskId: 5, closedPullRequest: 9 },
    })
    render(<TaskActions detail={handoff} onDone={noop} />)
    fireEvent.click(screen.getByRole('button', { name: 'Will not be done' }))
    const confirm = screen.getByRole('button', { name: 'Cancel the task' }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText(/Will not be done/), {
      target: { value: 'The owner decided against it.' },
    })
    fireEvent.click(confirm)

    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toMatchObject({
      url: '/api/panel/tasks/5/cancel',
      body: { note: 'The owner decided against it.' },
    })
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('Task cancelled: it will not be done.'),
    )
  })

  it('offers a retry for a failed task, asks first, and has nothing for a running one', async () => {
    const failed = detail({
      task: { ...base, stage: 'failed', column: 'attention', headSha: null },
    })
    const calls = serve({ 'POST /api/panel/tasks/5/retry': { decisionId: 2 } })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    render(<TaskActions detail={failed} onDone={noop} />)

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(calls).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('button', { name: 'Approve this commit' })).toBeNull()
    // After a withdrawal the failed task can be sent back again with the right note.
    expect(screen.getByRole('button', { name: 'Ask for changes' })).toBeTruthy()

    cleanup()
    const running = detail({ task: { ...base, stage: 'build', column: 'working', headSha: null } })
    const { container } = render(<TaskActions detail={running} onDone={noop} />)
    expect(container.textContent).toBe('')
  })
})

describe('withdrawing a send-back from the panel', () => {
  it('offers the withdrawal only for a send-back that waits in intake, and asks first', async () => {
    const waiting = {
      ...detail({ task: { ...base, stage: 'intake', column: 'working', headSha: 'abc' } }),
      sendBackPending: true,
    }
    const calls = serve({ 'POST /api/panel/tasks/5/withdraw': { decisionId: 3 } })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    render(<TaskActions detail={waiting} onDone={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: 'Withdraw send-back' }))
    expect(calls).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw send-back' }))
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(confirm).toHaveBeenCalledTimes(2)

    cleanup()
    const plain = detail({ task: { ...base, stage: 'intake', column: 'working', headSha: null } })
    const { container } = render(<TaskActions detail={plain} onDone={() => {}} />)
    expect(container.textContent).toBe('')
  })
})

describe('releasing from the panel', () => {
  const noop = () => {}

  it('offers a release for a delivered commit, asks first, and sends the version to bump', async () => {
    const calls = serve({ 'POST /api/panel/tasks/5/release': { tag: 'v1.3.0' } })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    render(<TaskActions detail={detail()} onDone={noop} />)

    fireEvent.change(screen.getByLabelText('Version bump'), { target: { value: 'minor' } })
    fireEvent.click(screen.getByRole('button', { name: 'Release' }))
    expect(calls).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Release' }))

    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toMatchObject({
      url: '/api/panel/tasks/5/release',
      body: { bump: 'minor' },
      csrf: '1',
    })
    expect(confirm).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Released.'))
  })

  it('offers to start again a done task whose pull request was never merged, and only that one', () => {
    render(<TaskActions detail={detail()} onDone={noop} />)
    expect(screen.getByRole('button', { name: 'Try again' })).toBeDefined()
    expect(screen.queryByText('Resolved another way')).toBeNull()
    for (const task of [
      { ...base, integrated: true },
      { ...base, resolved: true },
    ]) {
      cleanup()
      render(<TaskActions detail={detail({ task })} onDone={noop} />)
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    }
  })

  it('says which checks a task waits for on the integration branch', () => {
    const waitingOnBase = {
      branch: 'workspace',
      checks: ['lint', 'test'],
      since: '2026-11-17T00:00:00Z',
    }
    render(
      <TaskActions
        detail={detail({ task: { ...base, waitingForChecks: true, waitingOnBase } })}
        onDone={noop}
      />,
    )
    expect(
      screen.getByText(/waits for lint, test to pass on the integration branch workspace/),
    ).toBeDefined()
  })

  it('says GitHub merges a pull request that waits for the repository checks', () => {
    render(
      <TaskActions detail={detail({ task: { ...base, waitingForChecks: true } })} onDone={noop} />,
    )
    expect(
      screen.getByText(/merges this pull request once the repository's required checks pass/),
    ).toBeDefined()
    cleanup()
    render(<TaskActions detail={detail()} onDone={noop} />)
    expect(screen.queryByText(/required checks pass/)).toBeNull()
  })

  it('does not offer to ask for changes on work that is already integrated', () => {
    const integrated = detail({ task: { ...base, integrated: true } })
    render(<TaskActions detail={integrated} onDone={noop} />)
    expect(screen.queryByText('Ask for changes')).toBeNull()
    expect(screen.getByRole('button', { name: 'Release' })).toBeDefined()
    cleanup()
    render(<TaskActions detail={detail()} onDone={noop} />)
    expect(screen.getByText('Ask for changes')).toBeDefined()
  })

  it('says a release promotes the pre-release branch, not a pull request', async () => {
    serve({ 'POST /api/panel/tasks/5/release': { tag: 'v1.0.0' } })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    render(<TaskActions detail={detail()} onDone={noop} />)
    fireEvent.click(screen.getByRole('button', { name: 'Release' }))
    expect(confirm.mock.calls[0][0]).toContain('pre-release branch')
  })

  it('does not offer a release without a pre-release, or once released', () => {
    const none = detail({ task: { ...base, preRelease: null } })
    render(<TaskActions detail={none} onDone={noop} />)
    expect(screen.queryByRole('button', { name: 'Release' })).toBeNull()
    cleanup()
    const released = detail({
      task: {
        ...base,
        stage: 'released',
        column: 'released',
        release: { tag: 'v0.1.0', url: 'u' },
      },
    })
    const { container } = render(<TaskActions detail={released} onDone={noop} />)
    expect(container.textContent).toBe('')
  })

  it('says the release waits for the release branch checks, and offers no second release meanwhile', () => {
    const releaseWait = {
      status: 'waiting' as const,
      pullRequestUrl: 'https://github.com/paulo/app/pull/381',
      checks: ['CI', 'SonarCloud Code Analysis'],
      reason: null,
    }
    render(
      <TaskActions
        detail={detail({ task: { ...base, integrated: true, releaseWait } })}
        onDone={noop}
      />,
    )
    expect(
      screen.getByText(/waits for the required checks of the release branch: CI, SonarCloud/),
    ).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Release' })).toBeNull()
  })

  it('shows why the last release did not happen, and offers it again', () => {
    const releaseWait = {
      status: 'refused' as const,
      pullRequestUrl: 'https://github.com/paulo/app/pull/381',
      checks: ['CI'],
      reason: 'the required check of main failed on the release pull request: CI',
    }
    render(
      <TaskActions
        detail={detail({ task: { ...base, integrated: true, releaseWait } })}
        onDone={noop}
      />,
    )
    expect(
      screen.getByText(
        /The last release did not happen: the required check of main failed on the release pull request: CI/,
      ),
    ).toBeDefined()
    expect(screen.getByRole('button', { name: 'Release' })).toBeDefined()
  })

  it('says the release waits when the server answers that it does', async () => {
    serve({
      'POST /api/panel/tasks/5/release': {
        awaitingChecks: ['CI'],
        pullRequestUrl: 'https://github.com/paulo/app/pull/381',
      },
    })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<TaskActions detail={detail()} onDone={noop} />)
    fireEvent.click(screen.getByRole('button', { name: 'Release' }))
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe(
        'The release waits for the checks of the release branch (CI): GitHub merges it once they pass.',
      ),
    )
  })

  it('shows the refusal when GitHub or the checks do not allow it', async () => {
    serve({
      'POST /api/panel/tasks/5/release': () =>
        new Response(
          JSON.stringify({
            error: 'refused',
            message: 'the pull request is a draft: mark it ready first',
          }),
          { status: 409 },
        ),
    })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<TaskActions detail={detail()} onDone={noop} />)
    fireEvent.click(screen.getByRole('button', { name: 'Release' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/is a draft/))
  })

  it('shows the latest plan the builder wrote, with its files and what it left out', async () => {
    const plan = {
      id: 1,
      baseSha: 'base000111',
      harness: 'codex',
      files: [{ path: 'src/old.js', why: 'x' }],
      order: [],
      risks: [],
      proof: [],
      outOfScope: [],
      at: '2026-11-04T10:01:00Z',
    }
    serve({
      'GET /api/panel/tasks/5': detail({
        plans: [
          plan,
          {
            ...plan,
            id: 2,
            files: [{ path: 'src/truncate.js', why: 'the function' }],
            order: ['test first'],
            outOfScope: ['the CLI flag'],
          },
        ],
      }),
    })
    renderTask()
    const region = await waitFor(() => screen.getByRole('region', { name: 'Plan' }))
    expect(region.textContent).toContain('src/truncate.js: the function')
    expect(region.textContent).toContain('the CLI flag')
    expect(region.textContent).toContain('the latest of 2')
    expect(region.textContent).not.toContain('src/old.js')
  })

  it('says when a task has no plan', async () => {
    serve({ 'GET /api/panel/tasks/5': detail() })
    renderTask()
    const region = await waitFor(() => screen.getByRole('region', { name: 'Plan' }))
    expect(region.textContent).toContain('No plan was written')
  })

  it('shows the pre-release and the release on the task page, with who made each', async () => {
    serve({
      'GET /api/panel/tasks/5': detail({
        task: {
          ...base,
          release: { tag: 'v0.1.0', url: 'https://github.com/paulo/app/releases/tag/v0.1.0' },
        },
        deliveries: [
          {
            id: 1,
            kind: 'prerelease',
            tag: 'pre/7-abcdef1',
            url: 'https://x/pre',
            sha: 'abcdef123456',
            actor: 'factory',
            at: '2026-11-04T10:05:00Z',
          },
          {
            id: 2,
            kind: 'release',
            tag: 'v0.1.0',
            url: 'https://x/rel',
            sha: 'merge0001',
            actor: 'human',
            at: '2026-11-04T10:30:00Z',
          },
        ],
      }),
    })
    renderTask()
    await waitFor(() => expect(screen.getByRole('region', { name: 'Deliveries' })).toBeDefined())
    expect(screen.getByRole('link', { name: 'Release v0.1.0' })).toBeDefined()
    expect(screen.getByRole('link', { name: /Pre-release pre\/7-abcdef1/ })).toBeDefined()
    expect(screen.getByText(/by human/)).toBeDefined()
    expect(screen.getByText(/by factory/)).toBeDefined()
    expect(screen.queryByText('Issue closed at release')).toBeNull()
    expect(screen.queryByText('Comment posted on the issue')).toBeNull()
  })

  const posted = 'Available in `v0.1.0` (https://x/rel).'
  async function releaseActivity(outcome: Record<string, unknown>, tags = ['v0.1.0']) {
    const at = '2026-11-04T10:30:00Z'
    const sha = 'merge0001'
    const tag = tags.join(', ')
    serve({
      'GET /api/panel/tasks/5': detail({
        task: { ...base, stage: 'released', release: { tag: tags[0], url: 'https://x/rel' } },
        deliveries: tags.map((name, id) => ({
          id,
          kind: 'release' as const,
          tag: name,
          url: 'https://x/rel',
          sha,
          actor: 'human',
          at,
        })),
        timeline: [
          {
            id: 2,
            stage: 'released',
            at,
            detail: { tag, mergeSha: 'older', issueComment: 'Older release' },
          },
          {
            id: 3,
            stage: 'released',
            at,
            detail: { tag, mergeSha: sha, publishing: 'tag' },
          },
          { id: 4, stage: 'released', at, detail: { tag, mergeSha: sha, ...outcome } },
        ],
      }),
    })
    renderTask()
    return within(await screen.findByRole('region', { name: 'Deliveries' }))
  }

  it('shows the closed issue and version comment after the tag workflow finishes', async () => {
    const activity = await releaseActivity({ issueClosed: true, issueComment: posted })
    expect(activity.getByText('Issue closed at release')).toBeDefined()
    expect(activity.getByText('Comment posted on the issue')).toBeDefined()
    expect(activity.getByText(posted)).toBeDefined()
  })

  it('shows the matching comment once across the tags of one release', async () => {
    const issueComment = 'Available in `a@1.0.0` and `b@2.0.0`.'
    const activity = await releaseActivity({ issueComment }, ['a@1.0.0', 'b@2.0.0'])
    expect(activity.getByText(issueComment)).toBeDefined()
    expect(activity.queryByText('Older release')).toBeNull()
  })

  it('makes no claims for a legacy release without issue evidence', async () => {
    const activity = await releaseActivity({})
    expect(activity.queryByText('Comment posted on the issue')).toBeNull()
    expect(activity.queryByText('Issue closed at release')).toBeNull()
  })

  it('shows the posted comment and closure failure after the tag workflow finishes', async () => {
    const activity = await releaseActivity({ issueError: '#7: refused', issueComment: posted })
    expect(activity.getByText(/Issue update failed.*#7: refused/)).toBeDefined()
    expect(activity.getByText(posted)).toBeDefined()
    expect(activity.queryByText('Issue closed at release')).toBeNull()
  })

  it('shows a comment failure after the tag workflow without claiming success', async () => {
    const activity = await releaseActivity({ issueError: '#7: refused' })
    expect(activity.getByText(/Issue update failed.*#7: refused/)).toBeDefined()
    expect(activity.queryByText('Comment posted on the issue')).toBeNull()
    expect(activity.queryByText('Issue closed at release')).toBeNull()
  })
})

const watchView = (over: Partial<WatchView> = {}): WatchView => ({
  id: 3,
  sha: 'merge0001abcd',
  tag: 'v0.1.0',
  status: 'red',
  revertUrl: 'https://github.com/paulo/app/pull/9',
  detail: 'failing: ci',
  startedAt: '2026-11-04T10:30:00Z',
  endedAt: '2026-11-04T10:35:00Z',
  acknowledged: false,
  ...over,
})

describe('the default branch after a release', () => {
  it('shows a red one with the revert pull request, and says it was dealt with when asked', async () => {
    const calls = serve({ 'POST /api/panel/watches/3/handled': { watchId: 3 } })
    const onDone = vi.fn()
    render(<WatchPanel watches={[watchView()]} onDone={onDone} />)

    expect(screen.getByText('the default branch went red')).toBeDefined()
    expect(screen.getByText('failing: ci')).toBeDefined()
    expect(screen.getByRole('link', { name: 'Revert pull request' }).getAttribute('href')).toBe(
      'https://github.com/paulo/app/pull/9',
    )
    fireEvent.click(screen.getByRole('button', { name: 'I dealt with it' }))

    await waitFor(() => expect(onDone).toHaveBeenCalled())
    expect(calls).toEqual([{ url: '/api/panel/watches/3/handled', method: 'POST', csrf: '1' }])
  })

  it('says plainly when no revert could be opened, and has no button once it was dealt with', () => {
    render(
      <WatchPanel
        watches={[watchView({ revertUrl: null, acknowledged: true })]}
        onDone={() => {}}
      />,
    )
    expect(screen.getByText('No revert pull request could be opened.')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'I dealt with it' })).toBeNull()
    expect(screen.getByText('dealt with')).toBeDefined()
  })

  it('shows a green or silent watch without actions, and nothing when there is none', () => {
    const { container, rerender } = render(<WatchPanel watches={[]} onDone={() => {}} />)
    expect(container.textContent).toBe('')
    rerender(
      <WatchPanel
        watches={[watchView({ status: 'green', revertUrl: null, detail: null })]}
        onDone={() => {}}
      />,
    )
    expect(screen.getByText('the default branch stayed green')).toBeDefined()
    expect(screen.queryByRole('button')).toBeNull()
    rerender(
      <WatchPanel
        watches={[watchView({ status: 'silent', detail: 'no check reported' })]}
        onDone={() => {}}
      />,
    )
    expect(screen.getByText('no verdict: the checks never reported')).toBeDefined()
  })

  describe('the GitHub checks of the pull request', () => {
    const check = (
      name: string,
      state: 'running' | 'passed' | 'failed',
      url: string | null = null,
    ) => ({
      name,
      state,
      url,
    })
    const cardWith = (ci: TaskCard['ci']) =>
      render(
        <MemoryRouter>
          <Card task={{ ...base, ci }} />
        </MemoryRouter>,
      )

    it('says how many checks finished while one runs', () => {
      cardWith({
        state: 'running',
        done: 2,
        total: 3,
        failed: [],
        checks: [
          check('check', 'passed'),
          check('quality', 'passed'),
          check('mutation', 'running'),
        ],
      })
      expect(screen.getByText('CI 2/3')).toBeDefined()
    })

    it('names the failed check, or the first one and how many more', () => {
      cardWith({ state: 'failed', done: 1, total: 1, failed: ['quality'], checks: [] })
      expect(screen.getByText('CI failed: quality')).toBeDefined()
      cleanup()
      cardWith({ state: 'failed', done: 2, total: 2, failed: ['check', 'quality'], checks: [] })
      expect(screen.getByText('CI failed: check and 1 more')).toBeDefined()
    })

    it('says nothing without a state', () => {
      cardWith(null)
      expect(screen.queryByText(/^CI/)).toBeNull()
    })

    it('lists each check in the detail with a link to its run', async () => {
      serve({
        'GET /api/panel/tasks/5': detail({
          task: {
            ...base,
            ci: {
              state: 'running',
              done: 1,
              total: 2,
              failed: [],
              checks: [
                check('check', 'passed', 'https://github.com/paulo/app/runs/1'),
                check('mutation', 'running'),
              ],
            },
          },
        }),
      })
      renderTask()
      await waitFor(() => expect(screen.getByText('GitHub checks')).toBeDefined())
      expect(screen.getByText('mutation')).toBeDefined()
      expect(screen.getByText('check').closest('a')?.getAttribute('href')).toBe(
        'https://github.com/paulo/app/runs/1',
      )
    })
  })

  it('marks the card of a task whose release broke the default branch', () => {
    render(
      <MemoryRouter>
        <Card task={{ ...base, mainRed: true }} />
      </MemoryRouter>,
    )
    expect(screen.getByText('main is red after the release')).toBeDefined()
  })

  it('lists a red default branch in the inbox', async () => {
    serve({
      'GET /api/panel/inbox': {
        items: [
          {
            task: base,
            kind: 'main_red',
            summary: 'The default branch went red after v0.1.0.',
            at: '2026-11-04T10:35:00Z',
          },
        ],
      },
    })
    render(
      <MemoryRouter>
        <InboxPage />
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText('The default branch is red')).toBeDefined())
  })
})

const report = (over: Partial<HealthReport> = {}): HealthReport => ({
  cost: {
    last24HoursUsd: 0.42,
    last7DaysUsd: 1.5,
    totalUsd: 3.2,
    tasks: 4,
    avgPerTaskUsd: 0.8,
    groups: [
      {
        harness: 'claude-code',
        role: 'builder',
        runs: 5,
        reportedRuns: 5,
        costUsd: 2.1,
        avgDurationMs: 31_000,
        failed: 1,
        quota: 0,
      },
      {
        harness: 'codex',
        role: 'reviewer',
        runs: 3,
        reportedRuns: 0,
        costUsd: 0,
        avgDurationMs: 12_000,
        failed: 0,
        quota: 2,
      },
    ],
  },
  findings: [],
  assistProviders: [],
  servedCommit: null,
  selfDeploys: [],
  ...over,
})

const found = (over: Partial<FindingView>): FindingView => ({
  id: 1,
  kind: 'stalled',
  subject: 'run',
  taskId: 5,
  taskTitle: 'Add truncate',
  ref: null,
  detail: 'in build and silent for 50 minutes',
  firstSeenAt: '2026-11-04T10:00:00Z',
  lastSeenAt: '2026-11-04T10:50:00Z',
  ...over,
})

const metricsReport: MetricsReport = {
  rows: [
    {
      metric: 'cost_per_delivery',
      label: 'Cost per delivered run',
      unit: 'usd',
      worse: 'up',
      repository: '*',
      day: '2026-11-08',
      value: 5,
      samples: 3,
      mean: 1,
      sd: 0.1,
      band: 'act',
      rules: ['beyond_3_sigma'],
    },
    {
      metric: 'first_pass_checks',
      label: 'First-pass checks',
      unit: 'share',
      worse: 'down',
      repository: 'paulo/app',
      day: '2026-11-08',
      value: 0.75,
      samples: 4,
      mean: null,
      sd: null,
      band: 'no_baseline',
      rules: [],
    },
  ],
  signals: [
    {
      metric: 'cost_per_delivery',
      label: 'Cost per delivered run',
      repository: '*',
      day: '2026-11-08',
      rule: 'beyond_3_sigma',
      tier: 'act',
      value: 5,
      mean: 1,
      sd: 0.1,
      issueUrl: 'https://github.com/getloopscale/loopfactory/issues/40',
      error: null,
    },
  ],
}

describe('health metrics', () => {
  it('shows each indicator against its band and links the issue a signal opened', async () => {
    serve({ 'GET /api/panel/health': report(), 'GET /api/panel/metrics': metricsReport })
    render(
      <MemoryRouter>
        <HealthPage />
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByText('issue opened')).toBeDefined())
    expect(screen.getAllByText('Cost per delivered run')).toHaveLength(2)
    expect(screen.getAllByText('All repositories').length).toBeGreaterThan(0)
    expect(screen.getByText('$1.00 ± $0.10')).toBeDefined()
    expect(screen.getByText('75%')).toBeDefined()
    expect(screen.getByText('no baseline yet')).toBeDefined()
    expect(screen.getByRole('link', { name: 'issue' }).getAttribute('href')).toBe(
      'https://github.com/getloopscale/loopfactory/issues/40',
    )
  })

  it('says when there is nothing to measure yet', async () => {
    serve({
      'GET /api/panel/health': report(),
      'GET /api/panel/metrics': { rows: [], signals: [] },
    })
    render(
      <MemoryRouter>
        <HealthPage />
      </MemoryRouter>,
    )

    await waitFor(() =>
      expect(screen.getByText('Not enough finished work to measure yet.')).toBeDefined(),
    )
  })
})

const setupReady = {
  ready: true,
  items: [{ id: 'webhook', label: 'Webhook', status: 'warn', detail: '' }],
}
const setupMissing = {
  ready: false,
  items: [{ id: 'app', label: 'GitHub App', status: 'missing', detail: '' }],
}

function renderHealth() {
  render(
    <MemoryRouter>
      <HealthPage />
    </MemoryRouter>,
  )
}

describe('health and the setup', () => {
  it('points to Setup instead of the all-clear when the setup is not ready', async () => {
    serve({ 'GET /api/panel/health': report(), 'GET /api/panel/setup': setupMissing })
    renderHealth()
    await waitFor(() => expect(screen.getByText('The setup is not ready')).toBeDefined())
    expect(screen.getByRole('link', { name: 'Open Setup' }).getAttribute('href')).toBe('/setup')
    expect(screen.queryByText('Nothing is wrong with the factory right now.')).toBeNull()
  })

  it('points to Setup alongside the other findings', async () => {
    serve({
      'GET /api/panel/health': report({ findings: [found({})] }),
      'GET /api/panel/setup': setupMissing,
    })
    renderHealth()
    await waitFor(() => expect(screen.getByText('The setup is not ready')).toBeDefined())
    expect(screen.getByText(en.health.kind.run)).toBeDefined()
  })

  it('keeps the all-clear for a ready setup, even with optional warnings', async () => {
    serve({ 'GET /api/panel/health': report(), 'GET /api/panel/setup': setupReady })
    renderHealth()
    await waitFor(() =>
      expect(screen.getByText('Nothing is wrong with the factory right now.')).toBeDefined(),
    )
    expect(screen.queryByText('The setup is not ready')).toBeNull()
  })

  it('says nothing is wrong only once Setup was read: not while it loads, nor after it failed', async () => {
    serve({
      'GET /api/panel/health': report(),
      'GET /api/panel/setup': () => new Promise(() => {}),
    })
    renderHealth()
    await waitFor(() => expect(screen.getByText(en.health.setupUnknown)).toBeDefined())
    expect(screen.queryByText('Nothing is wrong with the factory right now.')).toBeNull()
    cleanup()

    serve({ 'GET /api/panel/health': report() })
    renderHealth()
    await waitFor(() => expect(screen.getByText(en.health.setupUnknown)).toBeDefined())
    expect(screen.queryByText('Nothing is wrong with the factory right now.')).toBeNull()
  })
})

describe('a finding on Saúde (#1818)', () => {
  it('shows its whole title and the snapshot it names, wrapped instead of cut', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    serve({
      'GET /api/panel/health': report({
        findings: [
          found({
            kind: 'orphaned',
            subject: 'snapshot',
            taskId: null,
            taskTitle: null,
            ref: 'snap-0123456789abcdef',
          }),
        ],
      }),
      'GET /api/panel/setup': setupReady,
    })
    render(
      <CopyProvider>
        <MemoryRouter>
          <HealthPage />
        </MemoryRouter>
      </CopyProvider>,
    )

    const title = await screen.findByText(ptBR.health.kind.snapshot)
    expect(title.className).not.toContain('truncate')
    const id = screen.getByText(ptBR.health.snapshot('snap-0123456789abcdef'))
    expect(id.closest('.truncate')).toBeNull()
    expect(screen.getByRole('button', { name: ptBR.health.actions.snapshot.label })).toBeDefined()
    window.localStorage.removeItem(LANGUAGE_KEY)
  })
})

describe('setup and the sample run (#1107)', () => {
  const renderSetup = () =>
    render(
      <MemoryRouter>
        <SetupPage />
      </MemoryRouter>,
    )

  it('offers to replay the sample run while the setup is not ready', async () => {
    serve({ 'GET /api/panel/setup': setupMissing })
    renderSetup()
    await waitFor(() => expect(screen.getByText(en.setup.sampleTitle)).toBeDefined())
    expect(screen.getByRole('link', { name: en.setup.watchSample }).getAttribute('href')).toBe(
      '/sample',
    )
  })

  it('offers no sample once the factory can run its own tasks', async () => {
    serve({ 'GET /api/panel/setup': setupReady })
    renderSetup()
    await waitFor(() => expect(screen.getByText(en.setup.readyTitle)).toBeDefined())
    expect(screen.queryByRole('link', { name: en.setup.watchSample })).toBeNull()
  })
})

describe('health', () => {
  it('shows what the factory costs, per agent and role, and says when an agent reports no cost', async () => {
    serve({ 'GET /api/panel/health': report(), 'GET /api/panel/setup': setupReady })
    render(
      <MemoryRouter>
        <HealthPage />
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByText('$0.42')).toBeDefined())
    expect(screen.getByText('$3.20')).toBeDefined()
    expect(screen.getByText('Per task (4)')).toBeDefined()
    expect(screen.getByText('claude-code')).toBeDefined()
    expect(screen.getByText('$2.10')).toBeDefined()
    expect(screen.getByText('31.0 s')).toBeDefined()
    expect(screen.getByText('not reported')).toBeDefined()
    expect(screen.getByText('Nothing is wrong with the factory right now.')).toBeDefined()
  })

  it('shows a finding with its task and detail, and resolves it with the action for its kind', async () => {
    const calls = serve({
      'GET /api/panel/health': report({ findings: [found({})] }),
      'POST /api/panel/findings/1/resolve': { findingId: 1 },
    })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(
      <MemoryRouter>
        <HealthPage />
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByText('A run stopped moving')).toBeDefined())
    expect(screen.getByText('in build and silent for 50 minutes')).toBeDefined()
    expect(screen.getByRole('link', { name: 'Add truncate' }).getAttribute('href')).toBe('/tasks/5')
    fireEvent.click(screen.getByRole('button', { name: 'Start again' }))

    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true))
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({
      url: '/api/panel/findings/1/resolve',
      body: { action: 'retry' },
      csrf: '1',
    })
  })

  it('sends a finding action once when it is clicked twice, and offers it again after a failure', async () => {
    let answer: (r: Response) => void = () => undefined
    const calls = serve({
      'GET /api/panel/health': report({ findings: [found({})] }),
      'POST /api/panel/findings/1/resolve': () =>
        new Promise<Response>((resolve) => (answer = resolve)) as unknown as Response,
    })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(
      <MemoryRouter>
        <HealthPage />
      </MemoryRouter>,
    )

    const button = (await screen.findByRole('button', { name: 'Start again' })) as HTMLButtonElement
    fireEvent.click(button)
    fireEvent.click(button)
    await waitFor(() => expect(button.disabled).toBe(true))
    fireEvent.click(button)
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1)

    answer(new Response(JSON.stringify({ message: 'the provider is down' }), { status: 500 }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('the provider is down'))
    expect(button.disabled).toBe(false)
    fireEvent.click(button)
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2))
  })

  it('shows a conflicting back-merge with its link on GitHub and no button, since it is resolved there', async () => {
    serve({
      'GET /api/panel/health': report({
        findings: [
          found({
            id: 6,
            subject: 'back_merge',
            taskId: null,
            taskTitle: null,
            ref: 'https://github.com/o/r/pull/9',
            detail: 'the back-merge #9 from main into workspace conflicts with workspace',
          }),
        ],
      }),
    })
    render(
      <MemoryRouter>
        <HealthPage />
      </MemoryRouter>,
    )

    await waitFor(() =>
      expect(screen.getByText('A back-merge conflicts and nothing will merge it')).toBeDefined(),
    )
    expect(screen.getByRole('link', { name: 'Open it on GitHub' }).getAttribute('href')).toBe(
      'https://github.com/o/r/pull/9',
    )
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('shows held work the App merged with its pull request on GitHub and a button that accepts the merge (#1073, #1081)', async () => {
    const calls = serve({
      'POST /api/panel/findings/7/resolve': { findingId: 7 },
      'GET /api/panel/health': report({
        findings: [
          found({
            id: 7,
            subject: 'handoff_merge',
            taskId: 5,
            taskTitle: 'Hold the gates',
            ref: 'https://github.com/o/r/pull/12',
            detail:
              "This work was held for a person to read and merge, and the factory's own App merged it",
          }),
        ],
      }),
    })
    render(
      <MemoryRouter>
        <HealthPage />
      </MemoryRouter>,
    )

    await waitFor(() =>
      expect(
        screen.getByText('Work held for a person was merged, and not by a person'),
      ).toBeDefined(),
    )
    expect(screen.getByRole('link', { name: 'Open it on GitHub' }).getAttribute('href')).toBe(
      'https://github.com/o/r/pull/12',
    )
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    fireEvent.click(screen.getByRole('button', { name: 'Accept the merge' }))

    await waitFor(() =>
      expect(calls).toContainEqual(
        expect.objectContaining({
          method: 'POST',
          url: '/api/panel/findings/7/resolve',
          body: { action: 'accept_merge' },
        }),
      ),
    )
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Read the pull request on GitHub'))
    confirm.mockRestore()
  })

  it('shows a review GitHub kept from being sent back with its pull request and no button (#1083)', async () => {
    serve({
      'GET /api/panel/health': report({
        findings: [
          found({
            id: 8,
            kind: 'orphaned',
            subject: 'review_send_back',
            taskId: 5,
            taskTitle: 'Hold the gates',
            ref: 'https://github.com/o/r/pull/12',
            detail: 'alice asked for changes on the pull request, and the task was not sent back',
          }),
        ],
      }),
    })
    render(
      <MemoryRouter>
        <HealthPage />
      </MemoryRouter>,
    )

    await waitFor(() =>
      expect(
        screen.getByText(
          'A review asked for changes, and GitHub kept the task from being sent back',
        ),
      ).toBeDefined(),
    )
    expect(screen.getByRole('link', { name: 'Open it on GitHub' }).getAttribute('href')).toBe(
      'https://github.com/o/r/pull/12',
    )
    expect(screen.getByRole('link', { name: 'Hold the gates' }).getAttribute('href')).toBe(
      '/tasks/5',
    )
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('does not act when the person declines the confirmation', async () => {
    const calls = serve({
      'GET /api/panel/health': report({
        findings: [
          found({
            id: 2,
            kind: 'orphaned',
            subject: 'snapshot',
            taskId: null,
            taskTitle: null,
            ref: 'snap-1',
            detail: 'a snapshot of 823 MB',
          }),
        ],
      }),
    })
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    render(
      <MemoryRouter>
        <HealthPage />
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText('A snapshot nothing needs')).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: 'Delete the snapshot' }))
    expect(calls.filter((c) => c.method === 'POST')).toEqual([])
  })

  it('names the snapshot of each snapshot finding, in Portuguese, and in its confirmation (#1604)', async () => {
    const snapshotFinding = (id: number, ref: string) =>
      found({
        id,
        kind: 'orphaned',
        subject: 'snapshot',
        taskId: null,
        taskTitle: null,
        ref,
        detail: 'a snapshot that no waiting question needs',
      })
    serve({
      'GET /api/panel/health': report({
        findings: [snapshotFinding(2, 'snap-a'), snapshotFinding(3, 'snap-b')],
      }),
    })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    window.localStorage.setItem(LANGUAGE_KEY, 'pt-BR')
    try {
      render(
        <MemoryRouter>
          <CopyProvider>
            <HealthPage />
          </CopyProvider>
        </MemoryRouter>,
      )
      await waitFor(() => expect(screen.getByText(ptBR.health.snapshot('snap-a'))).toBeDefined())
      expect(screen.getByText(ptBR.health.snapshot('snap-b'))).toBeDefined()
      expect(
        screen.getAllByText('um instantâneo de que nenhuma pergunta em espera precisa'),
      ).toHaveLength(2)
      expect(screen.queryByText(/orphaned|no waiting question/)).toBeNull()
      expect(screen.getAllByText(new RegExp(ptBR.health.findingKind.orphaned))).toHaveLength(2)
      const buttons = screen.getAllByRole('button', { name: ptBR.health.actions.snapshot.label })
      fireEvent.click(buttons[1])
      expect(confirm).toHaveBeenCalledWith(ptBR.health.confirmSnapshot('snap-b'))
    } finally {
      window.localStorage.clear()
    }
  })

  it('offers each kind of finding its own action, and shows a refusal', async () => {
    serve({
      'GET /api/panel/health': report({
        findings: [
          found({
            id: 3,
            kind: 'orphaned',
            subject: 'answer_resume',
            ref: '4',
            detail: 'answered long ago',
          }),
          found({ id: 4, kind: 'orphaned', subject: 'revert', detail: 'never confirmed' }),
          found({ id: 5, kind: 'orphaned', subject: 'queued_run', detail: 'no job' }),
        ],
      }),
      'POST /api/panel/findings/3/resolve': () =>
        new Response(
          JSON.stringify({ error: 'refused', message: 'this question has nothing to resume' }),
          { status: 409 },
        ),
    })
    render(
      <MemoryRouter>
        <HealthPage />
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByRole('button', { name: 'Resume again' })).toBeDefined())
    expect(screen.getByRole('button', { name: 'Show it as red' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Start again' })).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Resume again' }))
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('this question has nothing to resume'),
    )
  })

  it('lists the production deploys and the releases not deployed, with their commits and why (#1188)', async () => {
    const before = 'a'.repeat(40)
    const target = 'b'.repeat(40)
    serve({
      'GET /api/panel/health': report({
        servedCommit: 'c'.repeat(40),
        selfDeploys: [
          {
            id: 2,
            tag: 'v0.31.0',
            mode: 'auto',
            outcome: 'rolled_back',
            reason: 'production serves commit cccccccccccc; production is back at aaaaaaaaaaaa',
            commitBefore: before,
            commitTarget: target,
            commitAfter: before,
            at: '2026-12-22T10:00:00Z',
            endedAt: '2026-12-22T10:20:00Z',
          },
          {
            id: 1,
            tag: 'v0.30.0',
            mode: 'trial',
            outcome: 'blocked',
            reason: 'the release check round of v0.30.0 ended found, not passed',
            commitBefore: before,
            commitTarget: 'd'.repeat(40),
            commitAfter: null,
            at: '2026-12-21T10:00:00Z',
            endedAt: '2026-12-21T10:00:00Z',
          },
        ],
      }),
    })
    render(
      <MemoryRouter>
        <HealthPage />
      </MemoryRouter>,
    )
    const d = en.health.selfDeploy
    await waitFor(() => expect(screen.getByText(d.title)).toBeDefined())
    expect(screen.getByText(d.serving('cccccccccccc'))).toBeDefined()
    expect(screen.getByText(`v0.31.0: ${d.outcome.rolled_back}`)).toBeDefined()
    expect(screen.getByText(`v0.30.0: ${d.outcome.blocked}`)).toBeDefined()
    expect(screen.getByText(/production is back at aaaaaaaaaaaa/)).toBeDefined()
    expect(
      screen.getByText('the release check round of v0.30.0 ended found, not passed'),
    ).toBeDefined()
    expect(screen.getByText(new RegExp(d.commits('aaaaaaaaaaaa', 'bbbbbbbbbbbb')))).toBeDefined()
    expect(screen.getByText(new RegExp(d.after('aaaaaaaaaaaa')))).toBeDefined()
  })

  it.each([false, true])(
    'shows one OpenRouter finding with recorded refusal %s',
    async (refused) => {
      serve({
        'GET /api/panel/health': report({
          openRouter: {
            id: 'assistant_provider',
            status: 'blocked',
            cause: 'OpenRouter is low',
            repair: 'Add credit',
            link: 'https://openrouter.ai/settings/credits',
            canRepair: false,
          },
          assistProviders: refused
            ? [
                {
                  provider: 'openrouter',
                  reason: 'credit',
                  since: '2026-11-28T10:00:00Z',
                  lastAt: '2026-11-28T10:40:00Z',
                  assistants: ['chat', 'assist-business'],
                },
              ]
            : [],
        }),
      })
      render(
        <MemoryRouter>
          <HealthPage />
        </MemoryRouter>,
      )
      expect(
        await screen.findAllByRole('link', { name: en.assistProblems.addCredit }),
      ).toHaveLength(1)
      expect(Boolean(screen.queryByText('OpenRouter is low'))).toBe(!refused)
    },
  )

  it.each(['credit', 'auth'] as const)(
    'keeps the missing model in the same health row as a recorded %s refusal',
    async (reason) => {
      serve({
        'GET /api/panel/health': report({
          openRouter: {
            id: 'assistant_provider',
            status: 'blocked',
            cause: 'missing',
            repair: 'choose',
            canRepair: false,
            say: { code: 'openrouter_model', values: { model: 'example/gone' } },
            link: 'https://openrouter.ai/models',
          },
          assistProviders: [
            {
              provider: 'openrouter',
              reason,
              since: '2026-11-28T10:00:00Z',
              lastAt: '2026-11-28T10:40:00Z',
              assistants: ['chat'],
            },
          ],
        }),
      })
      render(
        <MemoryRouter>
          <HealthPage />
        </MemoryRouter>,
      )
      expect(await screen.findByText(/example\/gone/)).toBeDefined()
      expect(screen.getByText(/Choose an available model/)).toBeDefined()
      expect(screen.getAllByText(en.health.assistProvider.title)).toHaveLength(1)
    },
  )

  it('reports a provider that refuses the assistants for credit once, and nothing once it answers again', async () => {
    serve({
      'GET /api/panel/health': report({
        assistProviders: [
          {
            provider: 'anthropic',
            reason: 'credit',
            since: '2026-11-28T10:00:00Z',
            lastAt: '2026-11-28T10:40:00Z',
            assistants: [],
          },
        ],
      }),
    })
    render(
      <MemoryRouter>
        <HealthPage />
      </MemoryRouter>,
    )

    await waitFor(() =>
      expect(screen.getAllByText("The assistants' model provider is refusing calls")).toHaveLength(
        1,
      ),
    )
    expect(screen.getByText(/Anthropic refuses the panel's assistants/)).toBeDefined()
    expect(screen.getByText(/no credit left/)).toBeDefined()
    expect(screen.queryByText('Nothing is wrong with the factory right now.')).toBeNull()
    cleanup()

    serve({
      'GET /api/panel/health': report({ assistProviders: [] }),
      'GET /api/panel/setup': setupReady,
    })
    render(
      <MemoryRouter>
        <HealthPage />
      </MemoryRouter>,
    )
    await waitFor(() =>
      expect(screen.getByText('Nothing is wrong with the factory right now.')).toBeDefined(),
    )
    expect(screen.queryByText("The assistants' model provider is refusing calls")).toBeNull()
  })

  it('reports a refused key apart from a refusal for credit, one row per provider', async () => {
    serve({
      'GET /api/panel/health': report({
        assistProviders: [
          {
            provider: 'anthropic',
            reason: 'credit',
            since: '2026-11-28T10:00:00Z',
            lastAt: '2026-11-28T10:40:00Z',
            assistants: [],
          },
          {
            provider: 'openrouter',
            reason: 'auth',
            since: '2026-12-12T08:00:00Z',
            lastAt: '2026-12-15T08:00:00Z',
            assistants: ['scorer-efficiency', 'readiness-judge'],
          },
        ],
      }),
    })
    render(
      <MemoryRouter>
        <HealthPage />
      </MemoryRouter>,
    )

    await waitFor(() =>
      expect(screen.getAllByText("The assistants' model provider is refusing calls")).toHaveLength(
        2,
      ),
    )
    expect(screen.getByText(/OpenRouter refuses the key itself \(HTTP 401\)/)).toBeDefined()
    expect(screen.getByText('Refused: scorer-efficiency, readiness-judge.')).toBeDefined()
    expect(screen.getByText(/Anthropic refuses the panel's assistants/)).toBeDefined()
  })

  it('shows a stalled queue with what holds it, and no action, since it resolves once its runs start', async () => {
    serve({
      'GET /api/panel/health': report({
        findings: [
          found({
            id: 6,
            kind: 'stalled',
            subject: 'queue',
            ref: 'getloopscale/loopzero',
            detail: '58 queued runs of getloopscale/loopzero, none started for 70 minutes',
          }),
        ],
      }),
    })
    render(
      <MemoryRouter>
        <HealthPage />
      </MemoryRouter>,
    )

    await waitFor(() =>
      expect(screen.getByText('Queued runs of a repository are not starting')).toBeDefined(),
    )
    expect(screen.getByText(/58 queued runs of getloopscale\/loopzero/)).toBeDefined()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('shows the executions of a task, and a cost that was not reported as such', async () => {
    serve({
      'GET /api/panel/tasks/5': detail({
        runs: [
          {
            id: 1,
            skills: [{ name: 'migrate', source: 'team/guide', commit: 'abc123' }],
            role: 'builder',
            harness: 'claude-code',
            model: null,
            effort: null,
            tokensIn: null,
            tokensOut: null,
            attempt: 1,
            costUsd: 0.12,
            durationMs: 31_500,
            ok: true,
            quota: false,
            at: '2026-11-04T10:00:00Z',
          },
          {
            id: 2,
            role: 'reviewer',
            harness: 'codex',
            model: null,
            effort: null,
            tokensIn: null,
            tokensOut: null,
            attempt: 1,
            costUsd: null,
            durationMs: 9_000,
            ok: false,
            quota: true,
            at: '2026-11-04T10:01:00Z',
          },
        ],
      }),
    })
    renderTask()
    await waitFor(() => expect(screen.getByRole('region', { name: 'Executions' })).toBeDefined())
    expect(screen.getByText('abc123').closest('td')?.textContent).toContain('migrate team/guide')
    expect(screen.getByText('No skill history')).toBeDefined()
    expect(screen.getByText('$0.12')).toBeDefined()
    expect(screen.getByText('31.5 s')).toBeDefined()
    // The reviewer's cost, and the tokens of both passes.
    expect(screen.getAllByText('not reported')).toHaveLength(3)
    expect(screen.getByText('out of quota')).toBeDefined()
    expect(screen.getByText('finished')).toBeDefined()
  })

  it('shows the saved skill pin on a failed pass and none when the next launch stopped in setup', async () => {
    const failed = {
      role: 'builder' as const,
      harness: 'claude-code',
      model: null,
      effort: null,
      tokensIn: null,
      tokensOut: null,
      costUsd: null,
      durationMs: 500,
      ok: false,
      quota: false,
      at: '2026-11-04T10:00:00Z',
    }
    serve({
      'GET /api/panel/tasks/5': detail({
        runs: [
          {
            ...failed,
            id: 1,
            attempt: 1,
            skills: [{ name: 'migrate', source: 'team/guide', commit: 'abc123' }],
          },
          { ...failed, id: 2, attempt: 2, skills: [] },
        ],
      }),
    })
    renderTask()
    const runs = await screen.findByRole('region', { name: 'Executions' })
    const rows = within(runs).getAllByRole('row')
    expect(rows[1].textContent).toContain('migrate team/guide abc123')
    expect(rows[1].textContent).toContain('failed')
    expect(within(rows[2]).getByText('None')).toBeDefined()
    expect(rows[2].textContent).not.toContain('migrate')
  })

  it('shows which agent, model and effort built and reviewed, and the tokens each used', async () => {
    const run = {
      attempt: 1,
      costUsd: null,
      durationMs: 1000,
      ok: true,
      quota: false,
      at: '2026-11-04T10:00:00Z',
    }
    serve({
      'GET /api/panel/tasks/5': detail({
        reviews: [
          {
            id: 1,
            round: 1,
            sha: 'abcdef123456',
            reviewer: 'codex',
            verdict: 'approve',
            summary: 'fine',
            findings: [],
            at: '2026-11-04T10:04:00Z',
          },
        ],
        runs: [
          {
            ...run,
            id: 1,
            role: 'builder',
            harness: 'claude-code',
            model: 'opus',
            effort: 'high',
            tokensIn: 1200,
            tokensOut: 300,
          },
          {
            ...run,
            id: 2,
            role: 'reviewer',
            harness: 'codex',
            model: 'gpt-6.1-sol',
            effort: 'medium',
            tokensIn: null,
            tokensOut: null,
          },
        ],
      }),
    })
    renderTask()
    const runs = await screen.findByRole('region', { name: 'Executions' })
    const rows = within(runs).getAllByRole('row')
    expect(rows[1].textContent).toContain('claude-code')
    expect(rows[1].textContent).toContain('opus, high')
    expect(rows[1].textContent).toContain('1200 / 300')
    expect(rows[2].textContent).toContain('codex')
    expect(rows[2].textContent).toContain('gpt-6.1-sol, medium')
    const reviews = screen.getByRole('region', { name: 'Reviews' })
    expect(reviews.textContent).toContain('codex on abcdef1')
    expect(reviews.textContent).toContain('gpt-6.1-sol, medium')
  })

  it('says a pass whose model was not recorded is unknown', async () => {
    const run = {
      role: 'builder' as const,
      harness: 'claude-code',
      tokensIn: null,
      tokensOut: null,
      attempt: 1,
      costUsd: null,
      durationMs: 1000,
      ok: true,
      quota: false,
      at: '2026-11-04T10:00:00Z',
    }
    serve({
      'GET /api/panel/tasks/5': detail({
        runs: [
          { ...run, id: 1, model: null, effort: null },
          { ...run, id: 2, model: 'gpt-6.1-sol', effort: 'high' },
        ],
      }),
    })
    renderTask()
    const runs = await screen.findByRole('region', { name: 'Executions' })
    const rows = within(runs).getAllByRole('row')
    expect(rows[1].textContent).toContain('not recorded')
    expect(rows[2].textContent).toContain('gpt-6.1-sol, high')
    expect(rows[2].textContent).not.toContain('not recorded')
  })

  it('gives each review the model of its own pass, also after a retry restarted the attempts', async () => {
    const run = {
      role: 'reviewer' as const,
      harness: 'codex',
      effort: null,
      tokensIn: null,
      tokensOut: null,
      attempt: 1,
      costUsd: null,
      durationMs: 1000,
      ok: true,
      quota: false,
    }
    const review = (id: number, at: string, sha: string) => ({
      id,
      round: 1,
      sha,
      reviewer: 'codex',
      verdict: 'approve' as const,
      summary: 'fine',
      findings: [],
      at,
    })
    serve({
      'GET /api/panel/tasks/5': detail({
        reviews: [
          review(1, '2026-11-04T10:04:00Z', 'aaaaaaa1111'),
          review(2, '2026-11-05T10:04:00Z', 'bbbbbbb2222'),
        ],
        runs: [
          { ...run, id: 1, model: 'gpt-6.1-terra', at: '2026-11-04T10:03:00Z' },
          { ...run, id: 2, model: 'gpt-6.1-sol', at: '2026-11-05T10:03:00Z' },
        ],
      }),
    })
    renderTask()
    const reviews = await screen.findByRole('region', { name: 'Reviews' })
    const [first, second] = within(reviews).getAllByRole('listitem')
    expect(first.textContent).toContain('gpt-6.1-terra')
    expect(first.textContent).not.toContain('gpt-6.1-sol')
    expect(second.textContent).toContain('gpt-6.1-sol')
  })

  it('says the model of a review is not recorded when no pass of its attempt and run matches', async () => {
    const pass = {
      role: 'reviewer' as const,
      harness: 'codex',
      model: 'gpt-6.1-terra',
      effort: null,
      tokensIn: null,
      tokensOut: null,
      costUsd: null,
      durationMs: 1000,
      ok: true,
      quota: false,
    }
    const review = (id: number, round: number, at: string) => ({
      id,
      round,
      sha: `sha${id}0000000`,
      reviewer: 'codex',
      verdict: 'changes' as const,
      summary: 'fix',
      findings: [],
      at,
    })
    serve({
      'GET /api/panel/tasks/5': detail({
        timeline: [
          { id: 1, stage: 'intake', at: '2026-11-04T09:00:00Z', detail: null },
          { id: 2, stage: 'intake', at: '2026-11-05T09:00:00Z', detail: null },
        ],
        reviews: [review(1, 2, '2026-11-04T10:04:00Z'), review(2, 1, '2026-11-05T10:04:00Z')],
        // Round 1 of the earlier run is the only pass: the first review is of attempt 2, the second of a later run.
        runs: [{ ...pass, id: 1, attempt: 1, at: '2026-11-04T10:03:00Z' }],
      }),
    })
    renderTask()
    const reviews = await screen.findByRole('region', { name: 'Reviews' })
    const [first, second] = within(reviews).getAllByRole('listitem')
    expect(first.textContent).toContain('not recorded')
    expect(first.textContent).not.toContain('gpt-6.1-terra')
    expect(second.textContent).toContain('not recorded')
    expect(second.textContent).not.toContain('gpt-6.1-terra')
  })
})

describe('inbox', () => {
  it('offers one kind at a time once the list is long, and opens the first task beside it', async () => {
    const items: InboxItem[] = Array.from({ length: 9 }, (_, i) => ({
      task: { ...base, id: i + 1, title: `Waiting ${i + 1}`, stage: i < 2 ? 'waiting' : 'failed' },
      kind: i < 2 ? 'question' : 'failed',
      summary: `Why ${i + 1}`,
      coordinatorReason: null,
      at: '2026-11-04T10:00:00Z',
    }))
    serve({ 'GET /api/panel/inbox': { items } })
    render(
      <MemoryRouter>
        <InboxPage />
      </MemoryRouter>,
    )
    const filter = await screen.findByRole('group', { name: 'Show only' })
    expect(screen.getByText('Waiting 9')).toBeDefined()
    // The first item is the one open beside the list.
    expect(screen.getByRole('link', { name: /Waiting 1/ }).getAttribute('aria-current')).toBe(
      'true',
    )

    fireEvent.click(within(filter).getByRole('button', { name: /Answer a question/ }))

    expect(screen.getByText('Waiting 2')).toBeDefined()
    expect(screen.queryByText('Waiting 9')).toBeNull()
    fireEvent.click(within(filter).getByRole('button', { name: /All/ }))
    expect(screen.getByText('Waiting 9')).toBeDefined()
  })

  it('lists what waits for a person with why, and says so when nothing does', async () => {
    const items: InboxItem[] = [
      {
        task: { ...base, id: 1, stage: 'waiting' },
        kind: 'question',
        summary: 'Should max count the ellipsis?',
        coordinatorReason: null,
        at: '2026-11-04T10:00:00Z',
      },
      {
        task: { ...base, id: 2, stage: 'failed' },
        kind: 'failed',
        summary: 'Out of quota. resets tomorrow',
        coordinatorReason: null,
        at: '2026-11-04T10:01:00Z',
      },
    ]
    serve({ 'GET /api/panel/inbox': { items } })
    render(
      <MemoryRouter>
        <InboxPage />
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText('Answer a question')).toBeDefined())
    expect(screen.getByText('Should max count the ellipsis?')).toBeDefined()
    expect(screen.getByText('Failed')).toBeDefined()

    cleanup()
    serve({ 'GET /api/panel/inbox': { items: [] } })
    render(
      <MemoryRouter>
        <InboxPage />
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText('Nothing waits for you.')).toBeDefined())
  })

  it('lists a refused key of the assistants, with no task, leading to the health page', async () => {
    serve({
      'GET /api/panel/inbox': {
        items: [],
        alerts: [
          {
            provider: 'openrouter',
            reason: 'auth',
            since: '2026-12-12T08:00:00Z',
            lastAt: '2026-12-15T08:00:00Z',
            assistants: [],
          },
        ],
      },
    })
    render(
      <MemoryRouter>
        <InboxPage />
      </MemoryRouter>,
    )
    const row = await screen.findByRole('link', { name: /An assistant's key is refused/ })
    expect(row.getAttribute('href')).toBe('/health')
    expect(row.textContent).toContain('OpenRouter refuses the key of the assistants')
    expect(screen.queryByText('Nothing waits for you.')).toBeNull()
  })
})

describe('login', () => {
  it('offers only the configured accounts and sends no token (#1756)', async () => {
    const calls = serve({
      'GET /api/panel/login': { configured: true, providers: ['github'] },
    })
    render(
      <MemoryRouter>
        <LoginPage />
      </MemoryRouter>,
    )
    const github = await screen.findByRole('link', { name: 'Sign in with GitHub' })
    expect(github.getAttribute('href')).toBe('/api/panel/auth/github/start')
    expect(screen.queryByLabelText('Panel token')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })
})

describe('describing events', () => {
  it('turns what the factory recorded into one line', () => {
    const at = '2026-11-04T10:00:00Z'
    const line = (stage: never, detail: Record<string, unknown> | null) =>
      describeEvent({ id: 1, stage, at, detail })
    expect(line('failed' as never, { quota: true, resetsAt: 'Nov 5th' })).toBe(
      'out of quota, resets Nov 5th',
    )
    expect(line('failed' as never, { failedAt: 'verify', error: 'no pull request' })).toBe(
      'verify: no pull request',
    )
    expect(line('verify' as never, { sha: 'abcdef123456', attempt: 2 })).toBe('abcdef1, attempt 2')
    expect(line('build' as never, { harness: 'codex', attempt: 2, rework: true })).toBe(
      'codex, attempt 2, rework',
    )
    expect(line('intake' as never, { decision: 'request_changes', note: 'rename it' })).toBe(
      'a person request changes: rename it',
    )
    expect(line('push' as never, null)).toBe('')
    expect(line('released' as never, { tag: 'v0.1.0', actor: 'human' })).toBe('v0.1.0 by human')
    expect(line('released' as never, { actor: 'human', releaseError: 'boom' })).toContain(
      'merged by human, but the release could not be created: boom',
    )
    expect(line('done' as never, { pullRequestUrl: 'u', preRelease: 'pre/7-abcdef1' })).toBe(
      'u\npre-release pre/7-abcdef1',
    )
    expect(shortSha(null)).toBe('')
  })
})

describe('the task page in two languages', () => {
  const inLanguage = (language: 'en' | 'pt-BR', ui: React.ReactNode) => {
    window.localStorage.setItem(LANGUAGE_KEY, language)
    return render(
      <MemoryRouter>
        <CopyProvider>{ui}</CopyProvider>
      </MemoryRouter>,
    )
  }
  afterEach(() => window.localStorage.clear())

  for (const [language, t] of [
    ['en', en],
    ['pt-BR', ptBR],
  ] as const) {
    it(`shows the section headings of ${language}`, async () => {
      serve({
        'GET /api/panel/tasks/5': detail({ runs: [], deliveries: [] }),
        'GET /api/panel/tasks/5/transcript?after=0': { events: [], more: false },
      })
      inLanguage(language, <TaskDetailView id={5} />)
      await waitFor(() =>
        expect(screen.getByRole('heading', { name: t.task.timeline })).toBeDefined(),
      )
      for (const name of [t.conversation.heading, t.task.evidence, t.task.reviews]) {
        expect(screen.getByRole('heading', { name })).toBeDefined()
      }
      expect(screen.queryByRole('heading', { name: t.task.transcript })).toBeNull()
      expect(screen.getAllByRole('region', { name: t.conversation.heading })).toHaveLength(1)
      expect(screen.getByText(t.taskActions.approve)).toBeDefined()
    })

    it(`shows the empty transcript of ${language}`, async () => {
      serve({ 'GET /api/panel/tasks/5/transcript?after=0': { events: [], more: false } })
      inLanguage(language, <Transcript taskId={5} live={false} />)
      await waitFor(() => expect(screen.getByText(t.transcript.none)).toBeDefined())
      cleanup()
      inLanguage(language, <Transcript taskId={5} live />)
      await waitFor(() => expect(screen.getByText(t.transcript.waitingFirst)).toBeDefined())
    })
  }

  it('labels every action button of a handoff in Portuguese', () => {
    const handoff = detail({ task: { ...base, stage: 'handoff', column: 'attention' } })
    inLanguage('pt-BR', <TaskActions detail={handoff} onDone={() => {}} />)
    const t = ptBR.taskActions
    for (const name of [t.approve, t.retry, t.askChanges, t.resolvedAnotherWay]) {
      expect(screen.getByRole('button', { name })).toBeDefined()
    }
    expect(screen.getByText(t.heading)).toBeDefined()
    expect(screen.getByText(t.handoffHelp)).toBeDefined()
    expect(t.handoffHelp).toContain(t.mergeBase)
  })

  it('says on a handoff what approving does and that the merge-base button merges no pull request', () => {
    const handoff = detail({ task: { ...base, stage: 'handoff', column: 'attention' } })
    render(<TaskActions detail={handoff} onDone={() => {}} />)
    const t = en.taskActions
    const help = screen.getByText(t.handoffHelp)
    expect(help.textContent).toMatch(/takes this commit to the integration branch/)
    expect(help.textContent).toMatch(/releases nothing/)
    expect(t.handoffHelp).toContain(t.mergeBase)
  })

  it('does not explain the handoff on a done task or on integrated work', () => {
    render(<TaskActions detail={detail({ task: base })} onDone={() => {}} />)
    expect(screen.queryByText(en.taskActions.handoffHelp)).toBeNull()
    cleanup()
    const merged = {
      ...base,
      stage: 'handoff' as const,
      column: 'attention' as const,
      integrated: true,
    }
    render(<TaskActions detail={detail({ task: merged })} onDone={() => {}} />)
    expect(screen.queryByText(en.taskActions.handoffHelp)).toBeNull()
  })
})

describe('writing to the agent of a stopped task', () => {
  const noop = () => {}

  it('sends the message and its mode with the action header, and clears the box', async () => {
    const calls = serve({
      'POST /api/panel/tasks/5/messages': { messageId: 1, delivery: 'pending' },
    })
    render(<Conversation detail={detail()} onDone={noop} />)
    const send = screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Why a map?' } })
    fireEvent.click(send)

    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toMatchObject({
      url: '/api/panel/tasks/5/messages',
      body: { text: 'Why a map?', mode: 'ask' },
      csrf: '1',
    })
    await waitFor(() => expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(''))
  })

  it('sends in guide mode when the owner picks it', async () => {
    const calls = serve({
      'POST /api/panel/tasks/5/messages': { messageId: 2, delivery: 'delivered' },
    })
    render(<Conversation detail={detail()} onDone={noop} />)
    fireEvent.change(screen.getByLabelText('How to talk'), { target: { value: 'guide' } })
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Use a Set.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toMatchObject({ body: { text: 'Use a Set.', mode: 'guide' } })
  })

  it('shows the thread, with the answer and why a delivery failed', async () => {
    const message = {
      author: 'owner',
      mode: 'ask' as const,
      costUsd: null,
      at: '2026-11-25T10:00:00Z',
      answeredAt: null,
    }
    render(
      <Conversation
        detail={detail({
          messages: [
            {
              ...message,
              id: 1,
              text: 'First?',
              delivery: 'delivered',
              reason: null,
              answer: 'Yes.',
            },
            {
              ...message,
              id: 2,
              text: 'Second?',
              delivery: 'failed',
              reason: 'it broke',
              answer: null,
            },
            { ...message, id: 3, text: 'Third?', delivery: 'pending', reason: null, answer: null },
          ],
        })}
        onDone={noop}
      />,
    )
    // The agent's words are Markdown, drawn once its renderer has loaded.
    expect(await screen.findByText('Yes.')).toBeTruthy()
    expect(screen.getByText('Not delivered: it broke')).toBeTruthy()
    expect(screen.getByText('Waiting for the agent to read it…')).toBeTruthy()
  })

  it('offers no way to write to an agent that is planning, and says why', () => {
    const planning = detail({ task: { ...base, stage: 'plan', column: 'working' } })
    render(<Conversation detail={planning} onDone={noop} />)
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true)
    expect(screen.getByText(/takes no message while the task is in plan/)).toBeTruthy()
  })

  it('shows what the answer to a message cost', () => {
    const m = {
      id: 1,
      author: 'owner',
      mode: 'ask' as const,
      text: 'Why?',
      delivery: 'delivered' as const,
      reason: null,
      answer: 'Because.',
      costUsd: 0.42,
      at: '2026-11-25T10:00:00Z',
      answeredAt: null,
    }
    render(<Conversation detail={detail({ messages: [m] })} onDone={noop} />)
    expect(screen.getByText('cost $0.42')).toBeTruthy()
  })

  it('shows the box disabled, with the reason, in a stage that takes no message', () => {
    const merging = detail({ task: { ...base, stage: 'merge', column: 'working' } })
    render(<Conversation detail={merging} onDone={noop} />)
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/takes no message while the task is in merge/)).toBeTruthy()
  })

  const step = (seq: number, role: 'builder' | 'reviewer', kind: string, tool: string | null) =>
    ({
      seq,
      role,
      attempt: 1,
      kind,
      tool,
      content: kind === 'tool_result' ? 'output of it' : `${role} ${kind}`,
      at: `2026-11-25T10:00:0${seq}Z`,
    }) as never

  it('has a tab for each agent and shows only the rows of the one picked', async () => {
    const events = [step(1, 'builder', 'message', null), step(2, 'reviewer', 'message', null)]
    render(<Conversation detail={detail()} events={events} onDone={noop} />)
    expect(screen.getAllByRole('tab').map((x) => x.textContent)).toEqual(['Builder', 'Reviewer'])
    expect(await screen.findByText(/builder message/)).toBeTruthy()
    expect(screen.queryByText(/reviewer message/)).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Reviewer' }))
    expect(await screen.findByText(/reviewer message/)).toBeTruthy()
    expect(screen.queryByText(/builder message/)).toBeNull()
  })

  it('opens a folded work row on a click and shows its steps', () => {
    const events = [
      step(1, 'builder', 'tool_use', 'Read'),
      step(2, 'builder', 'tool_result', null),
      step(3, 'builder', 'tool_use', 'Bash'),
      step(4, 'builder', 'tool_result', null),
    ]
    const working = detail({ task: { ...base, stage: 'build', column: 'working' } })
    render(<Conversation detail={working} events={events} onDone={noop} />)
    expect(screen.queryByText(/builder tool_use/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /read 1 file, ran 1 command/ }))
    expect(screen.getAllByText(/builder tool_use/).length).toBe(2)
  })

  it('offers a box to a working builder, with no mode, and sends it as a question', async () => {
    const calls = serve({
      'POST /api/panel/tasks/5/messages': { messageId: 3, delivery: 'pending' },
    })
    const working = detail({ task: { ...base, stage: 'build', column: 'working' } })
    render(<Conversation detail={working} onDone={noop} />)
    expect(screen.queryByLabelText('How to talk')).toBeNull()
    expect(screen.queryByText(/stops the step/)).toBeNull()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Use a Set.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toMatchObject({ body: { text: 'Use a Set.', mode: 'ask' } })
  })

  it('says before sending that a message to a working Codex stops its step', () => {
    const run = { id: 1, role: 'builder', harness: 'codex', ok: true } as never
    const working = detail({ task: { ...base, stage: 'build', column: 'working' }, runs: [run] })
    render(<Conversation detail={working} onDone={noop} />)
    expect(screen.getByText(/stops the step it is running/)).toBeTruthy()
  })
})
