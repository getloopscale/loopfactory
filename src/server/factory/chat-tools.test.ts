import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../db'

import { ACTING_TOOLS, CHAT_SPEC, CHAT_TOOLS } from './chat-agent'
import { backlogProgress, describeTask, summarizeFeed } from './chat-tools'

const taskDetail = vi.hoisted(() => vi.fn())
vi.mock('../panel/queries', () => ({ taskDetail }))

describe('the tools of the assistant', () => {
  it('directs existing issue replies to the approved answer action even for file changes', () => {
    expect(CHAT_SPEC.tools.answer_issue).toBeDefined()
    expect(CHAT_SPEC.asks.answer_issue).toContain('existing issue')
    expect(CHAT_SPEC.system).toContain(
      'use answer_issue, even if the answer describes a file change',
    )
    expect(CHAT_SPEC.system).toContain(
      'Never substitute start_job, create_issue or start_issue for a reply',
    )
    expect(CHAT_SPEC.system).toContain('Ask for any missing or ambiguous target or answer')
  })

  it('exposes only the latest unanswered question of a waiting task', async () => {
    const detail = {
      task: { id: 114, stage: 'waiting', title: 'Greeting' },
      questions: [
        { id: 7, body: 'Earlier?', answer: null },
        { id: 8, body: 'Which greeting?', answer: null as string | null },
      ],
      timeline: [],
      evidence: [],
      reviews: [],
    }
    taskDetail.mockResolvedValue(detail)
    const read = () => describeTask({} as Database, 114)
    expect(await read()).toMatchObject({ waitingQuestion: { id: 8, body: 'Which greeting?' } })
    detail.questions[1].answer = 'Welcome!'
    expect(await read()).toMatchObject({ waitingQuestion: null })
    detail.questions[1].answer = null
    detail.task.stage = 'build'
    expect(await read()).toMatchObject({ waitingQuestion: null })
  })

  it('explains how to label an existing issue without offering to create another one', () => {
    expect(CHAT_SPEC.system).toContain('cannot change labels on an existing issue')
    expect(CHAT_SPEC.system).toContain('select the factory label under Labels on GitHub')
    expect(CHAT_SPEC.system).toContain('Do not offer start_job as a substitute')
  })

  it('reads issues without approval and reserves start_issue for explicit changes', () => {
    expect(CHAT_SPEC.tools.issue_detail).toBeDefined()
    expect(CHAT_SPEC.asks).not.toHaveProperty('issue_detail')
    expect(CHAT_SPEC.asks.start_issue).toContain('factory label')
    expect(CHAT_SPEC.system).toContain('use issue_detail')
    expect(CHAT_SPEC.system).toContain('even after the owner declines')
    expect(CHAT_SPEC.system).toContain('If the read fails')
    expect(CHAT_SPEC.system).toContain('Use start_issue only when the owner explicitly asks')
  })

  it('acts only through tools it declares, and asks the owner about every one that changes something', () => {
    for (const tool of ACTING_TOOLS) expect(CHAT_TOOLS).toContain(tool)
    expect(ACTING_TOOLS).toEqual([
      'retry_task',
      'request_changes',
      'start_job',
      'create_issue',
      'start_issue',
      'answer_issue',
      'answer_question',
    ])
  })

  it('asks before opening an issue, whether or not the factory starts on it', () => {
    expect(CHAT_SPEC.asks.start_job).toMatch(/start the factory/)
    expect(CHAT_SPEC.asks.create_issue).toMatch(/without starting the factory/)
    expect(CHAT_SPEC.tools.create_issue).toBeDefined()
  })

  it('reads the factory with tools that cannot change it', () => {
    const reading = CHAT_TOOLS.filter((t) => !(ACTING_TOOLS as readonly string[]).includes(t))
    expect(reading).toEqual([
      'factory_status',
      'list_tasks',
      'task_detail',
      'issue_detail',
      'read_issue',
      'backlog_progress',
      'history_search',
      'history_read',
    ])
  })

  it('has no shell, file or network tool of its own', () => {
    for (const tool of CHAT_TOOLS) expect(tool).not.toMatch(/shell|file|fetch|exec|write|bash/)
  })
})

describe('summarizeFeed', () => {
  it('counts how items ended, and lists the ones that need attention with where they are', () => {
    const summary = summarizeFeed({
      'B-1': { outcome: 'integrated' },
      'B-2': { outcome: 'integrated' },
      'B-3': { outcome: 'failed', reason: 'the agent\nmade no change', repo: 'o/r', issue: 7 },
      'B-4': { outcome: 'handoff', reason: 'review asked again' },
      'B-5': {},
    })
    expect(summary.itemsTried).toBe(5)
    expect(summary.outcomes).toEqual({ integrated: 2, failed: 1, handoff: 1, 'in-progress': 1 })
    expect(summary.needAttention).toEqual([
      { item: 'B-3', outcome: 'failed', reason: 'the agent made no change', issue: 'o/r#7' },
      { item: 'B-4', outcome: 'handoff', reason: 'review asked again', issue: '' },
    ])
  })

  it('keeps the list of what needs attention short', () => {
    const items = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`B-${i}`, { outcome: 'failed' }]),
    )
    expect(summarizeFeed(items).needAttention).toHaveLength(20)
  })
})

describe('backlogProgress', () => {
  const file = (text: string) => {
    const path = join(mkdtempSync(join(tmpdir(), 'feed-')), 'state.json')
    writeFileSync(path, text)
    return path
  }

  it('reads the feeder state file', () => {
    const progress = backlogProgress(
      file(JSON.stringify({ items: { 'B-1': { outcome: 'integrated' } } })),
    )
    expect(progress).toMatchObject({ itemsTried: 1, outcomes: { integrated: 1 } })
  })

  it('has nothing to say when the feeder never ran, or left a file it cannot read', () => {
    expect(backlogProgress(join(tmpdir(), 'no-such-dir-xyz', 'state.json'))).toBeNull()
    expect(backlogProgress(file('not json'))).toBeNull()
    expect(backlogProgress(file('{}'))).toMatchObject({ itemsTried: 0 })
  })
})
