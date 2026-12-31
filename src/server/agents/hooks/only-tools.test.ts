import { describe, expect, it } from 'vitest'

import { enforcementEventSchema, type EnforcementEvent } from '../../trust/enforcement'

import { onlyTools } from './only-tools'

type Hook = (ctx: {
  name: string
  args: Record<string, unknown>
  runId: string
  toolUseId?: string
}) => unknown
const hook = (allowed: string[], report?: (e: EnforcementEvent) => void) =>
  onlyTools(allowed, report).pre_tool_call as unknown as Hook
const call = (name: string) => ({ name, args: {}, runId: 'r' })

describe('onlyTools', () => {
  it('lets through the tools it names and nothing else', () => {
    const check = hook(['propose', 'repo_file'])
    expect(check(call('propose'))).toBeUndefined()
    expect(check(call('repo_file'))).toBeUndefined()
    expect(check(call('shell'))).toMatchObject({ block: true })
    expect(check(call('write_file'))).toMatchObject({ block: true })
    expect(check(call('Propose'))).toMatchObject({ block: true })
  })

  it('tells the model which tools it may use, so it stops asking for the others', () => {
    const veto = hook(['propose', 'repo_files'])(call('shell')) as { message: string }
    expect(veto.message).toContain('"shell" is not available')
    expect(veto.message).toContain('propose, repo_files')
  })

  it('refuses everything when nothing is allowed', () => {
    expect(hook([])(call('propose'))).toMatchObject({ block: true })
  })

  it('reports one block event per refused call, with no tool name or arguments', () => {
    const events: EnforcementEvent[] = []
    const check = hook(['propose'], (e) => events.push(e))
    check(call('propose'))
    expect(events).toEqual([])
    check({
      name: 'shell_exec',
      args: { command: 'cat /etc/secret-file' },
      runId: 'run-7',
      toolUseId: 'toolu_1',
    })
    expect(events).toHaveLength(1)
    expect(enforcementEventSchema.parse(events[0])).toEqual(events[0])
    expect(events[0]).toMatchObject({
      kind: 'block',
      policy: 'only_tools',
      source: 'loopfactory',
      sessionId: 'run-7',
      idempotencyKey: 'only_tools/run-7/toolu_1',
    })
    const sent = JSON.stringify(events[0])
    expect(sent).not.toContain('shell_exec')
    expect(sent).not.toContain('secret-file')
  })

  it('still refuses when reporting the refusal fails', () => {
    const check = hook(['propose'], () => {
      throw new Error('queue down')
    })
    expect(check(call('shell'))).toMatchObject({ block: true })
  })
})
