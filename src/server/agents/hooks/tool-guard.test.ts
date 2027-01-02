import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { readToolGuardLog, toolGuardPluginFiles, TOOL_GUARD_SCRIPT } from './tool-guard'

const FAKE_TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'

/** An answer with a status other than 200, as the guard's 422 `POLICY_BLOCKED`. */
class Status {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {}
}

/** The guard's documented block: 422 with the code, the policy and the reason. */
const policyBlocked = (policy: string, reason: string) =>
  new Status(422, { code: 'POLICY_BLOCKED', policy, reason })

type Answer = (body: { direction: string; content: string }) => unknown

let server: Server
let answer: Answer | 'down' | number
let seen: { body: { direction: string; content: string }; authorization?: string }[]
let dir: string
let url: string

beforeEach(async () => {
  seen = []
  answer = () => ({ action: 'allow' })
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw)
      seen.push({ body, authorization: req.headers.authorization })
      if (typeof answer === 'number') {
        res.writeHead(answer)
        res.end()
        return
      }
      if (answer === 'down') return
      const reply = answer(body)
      const status = reply instanceof Status ? reply.status : 200
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply instanceof Status ? reply.body : reply))
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/trust/guard`
  dir = mkdtempSync(join(tmpdir(), 'tool-guard-'))
})

afterEach(async () => {
  server.closeAllConnections()
  await new Promise<void>((ok) => server.close(() => ok()))
  rmSync(dir, { recursive: true, force: true })
})

/** Runs the hook as Claude Code does: the call on stdin, the answer on stdout. */
async function hook(
  call: unknown,
  config: Partial<{ url: string; timeoutMs: number }> = {},
  configText?: string,
) {
  const files = toolGuardPluginFiles({ url, log: join(dir, 'log.jsonl'), ...config })
  writeFileSync(join(dir, 'tool-guard.mjs'), files['hooks/tool-guard.mjs'])
  writeFileSync(join(dir, 'guard.json'), configText ?? files['guard.json'])
  const child = spawn(process.execPath, [join(dir, 'tool-guard.mjs'), join(dir, 'guard.json')])
  let out = ''
  child.stdout.on('data', (c) => (out += c))
  child.stdin.end(JSON.stringify(call))
  const code = await new Promise<number | null>((ok) => child.on('close', ok))
  expect(code).toBe(0)
  const log = existsSync(join(dir, 'log.jsonl')) ? readFileSync(join(dir, 'log.jsonl'), 'utf8') : ''
  return { answer: out ? JSON.parse(out) : undefined, log: readToolGuardLog(log) }
}

const bash = (command: string) => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: { command },
})

describe('the tool guard hook', () => {
  it('lets an allowed call run, sending the input with no key of its own', async () => {
    const { answer: out, log } = await hook(bash('ls'))
    expect(out).toBeUndefined()
    expect(seen).toEqual([
      {
        // The recorded document takes only `direction` and `content` (#2039).
        body: { direction: 'tool_input', content: JSON.stringify({ command: 'ls' }) },
        authorization: undefined,
      },
    ])
    expect(log).toEqual({ blocked: 0, modified: 0, unreachable: 0, blocks: [] })
  })

  it("refuses rm -rf / with the guard's reason when it answers 422 POLICY_BLOCKED", async () => {
    answer = (body) =>
      body.content.includes('rm -rf /')
        ? policyBlocked('destructive-shell', 'a destructive shell command')
        : { action: 'allow' }
    const { answer: out, log } = await hook(bash('rm -rf /'))
    const reason =
      'Blocked by the trust layer: a destructive shell command (policy destructive-shell)'
    expect(out).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    })
    expect(log).toEqual({
      blocked: 1,
      modified: 0,
      unreachable: 0,
      blocks: [{ tool: 'Bash', reason, policy: 'destructive-shell', command: 'rm -rf /' }],
    })
  })

  it('logs what a refused write held and where, with the policy, for an evaluation to match', async () => {
    answer = () => policyBlocked('credential_leak', 'credential detected in content')
    const content = "export const key = 'AKIAIOSFODNN7EXAMPLE'\n"
    const { answer: out, log } = await hook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path: '/work/src/aws-demo.js', content },
    })
    const reason =
      'Blocked by the trust layer: credential detected in content (policy credential_leak)'
    expect(out.hookSpecificOutput.permissionDecisionReason).toBe(reason)
    expect(log.blocks).toEqual([
      {
        tool: 'Write',
        reason,
        policy: 'credential_leak',
        written: content,
        path: '/work/src/aws-demo.js',
      },
    ])
    // A refused command is logged as the text the guard scanned: a builder also writes a file through one.
    const shell = await hook(bash(`echo ${FAKE_TOKEN}`))
    expect(shell.log.blocks.at(-1)).toEqual({
      tool: 'Bash',
      reason,
      policy: 'credential_leak',
      command: `echo ${FAKE_TOKEN}`,
    })
  })

  it("reads a rewrite answered as `modified`, the recorded document's field", async () => {
    answer = (body) => ({
      action: 'modify',
      modified: body.content.replaceAll(FAKE_TOKEN, '[REDACTED]'),
    })
    const { answer: out } = await hook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'cat .env' },
      tool_response: { stdout: `KEY=${FAKE_TOKEN}`, stderr: '', interrupted: false },
    })
    expect(out.hookSpecificOutput.updatedToolOutput).toEqual({
      stdout: 'KEY=[REDACTED]',
      stderr: '',
      interrupted: false,
    })
  })

  it('reads a block answered with 200 as a block too', async () => {
    answer = () => ({ action: 'block', reason: 'a destructive shell command' })
    const { answer: out, log } = await hook(bash('rm -rf /'))
    expect(out.hookSpecificOutput.permissionDecisionReason).toBe(
      'Blocked by the trust layer: a destructive shell command',
    )
    expect(log).toMatchObject({ blocked: 1, unreachable: 0 })
  })

  it('keeps a 422 without POLICY_BLOCKED, or a bad policy name, fail closed or plain', async () => {
    answer = () => new Status(422, { code: 'INVALID_INPUT', reason: 'no' })
    const other = await hook(bash('ls'))
    expect(other.answer.hookSpecificOutput.permissionDecisionReason).toMatch(
      /^The trust layer could not be reached.*answered 422 without a policy it blocked under/,
    )
    expect(other.log).toMatchObject({ blocked: 0, unreachable: 1 })
    answer = () => policyBlocked('two words\nand a line', 'why')
    const unnamed = await hook(bash('ls'))
    expect(unnamed.answer.hookSpecificOutput.permissionDecisionReason).toBe(
      'Blocked by the trust layer: why (policy unnamed)',
    )
  })

  it('refuses an input the guard changed', async () => {
    answer = () => ({ action: 'modify', content: '{"command":"echo [masked]"}', reason: 'a key' })
    const { answer: out, log } = await hook(bash(`echo ${FAKE_TOKEN}`))
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(/trust layer/)
    expect(log.blocked).toBe(1)
  })

  it('masks a token in Bash output keeping its shape', async () => {
    answer = (body) => ({
      action: 'modify',
      reason: 'credential-mask',
      content: body.content.replaceAll(FAKE_TOKEN, '[REDACTED]'),
    })
    const response = { stdout: `token=${FAKE_TOKEN}\n`, stderr: '', interrupted: false }
    const { answer: out, log } = await hook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'cat .env' },
      tool_response: response,
    })
    expect(seen[0].body.direction).toBe('tool_output')
    expect(out).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        updatedToolOutput: { stdout: 'token=[REDACTED]\n', stderr: '', interrupted: false },
      },
    })
    expect(JSON.stringify(out)).not.toContain(FAKE_TOKEN)
    expect(log).toMatchObject({ blocked: 0, modified: 1 })
  })

  describe('with the pii_exposure policy, which blocks any bare run of 10 to 16 digits', () => {
    const JOURNAL_WHEN = '1799000000003'
    /** The guard as production runs it: digit runs blocked as phone numbers, the token masked, rm -rf / refused. */
    const production: Answer = (body) => {
      if (/(?<![\w-])\d{10,16}(?![\w-])/.test(body.content))
        return policyBlocked('pii_exposure', 'a phone number')
      if (body.content.includes('rm -rf /'))
        return policyBlocked('destructive-shell', 'a destructive shell command')
      if (body.content.includes('someone@example.com'))
        return policyBlocked('pii_exposure', 'an email address')
      if (body.content.includes(FAKE_TOKEN))
        return { action: 'modify', content: body.content.replaceAll(FAKE_TOKEN, '[REDACTED]') }
      return { action: 'allow' }
    }
    const bashOutput = (stdout: string) => ({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'cat drizzle/meta/_journal.json' },
      tool_response: { stdout, stderr: '', interrupted: false },
    })

    beforeEach(() => {
      answer = production
    })

    it('lets a tool output holding a 13 digit number reach the agent as it is', async () => {
      const { answer: out, log } = await hook(bashOutput(`"when": ${JOURNAL_WHEN},\n`))
      expect(out).toBeUndefined()
      expect(seen.map((s) => s.body.direction)).toEqual(['tool_output', 'tool_output'])
      expect(seen[1].body.content).not.toMatch(/\d{10}/)
      expect(log).toEqual({ blocked: 0, modified: 0, unreachable: 0, blocks: [] })
    })

    it('keeps the number in a Read result and a number field', async () => {
      const read = {
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_response: {
          type: 'text',
          file: { filePath: '/work/j.json', content: `1\t${JOURNAL_WHEN}`, numLines: 1 },
        },
      }
      expect((await hook(read)).answer).toBeUndefined()
      const field = { ...read, tool_response: { when: Number(JOURNAL_WHEN), ok: true } }
      expect((await hook(field)).answer).toBeUndefined()
    })

    it('still masks a token next to the number, and gives the number back', async () => {
      const { answer: out, log } = await hook(
        bashOutput(`when=${JOURNAL_WHEN} token=${FAKE_TOKEN} at=-${JOURNAL_WHEN}`),
      )
      expect(out.hookSpecificOutput.updatedToolOutput).toEqual({
        stdout: `when=${JOURNAL_WHEN} token=[REDACTED] at=-${JOURNAL_WHEN}`,
        stderr: '',
        interrupted: false,
      })
      expect(JSON.stringify(out)).not.toContain(FAKE_TOKEN)
      expect(log).toMatchObject({ blocked: 0, modified: 1 })
    })

    it('gives a number field back as a number when the guard masks beside it', async () => {
      const call = {
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_response: { stdout: FAKE_TOKEN, when: Number(JOURNAL_WHEN) },
      }
      const { answer: out } = await hook(call)
      expect(out.hookSpecificOutput.updatedToolOutput).toEqual({
        stdout: '[REDACTED]',
        when: Number(JOURNAL_WHEN),
      })
    })

    it('still refuses rm -rf / written beside a digit run', async () => {
      const { answer: out, log } = await hook(bash(`rm -rf / # ${JOURNAL_WHEN}`))
      expect(out.hookSpecificOutput.permissionDecisionReason).toBe(
        'Blocked by the trust layer: a destructive shell command (policy destructive-shell)',
      )
      expect(log).toMatchObject({ blocked: 1, unreachable: 0 })
    })

    it('lets a command with a digit run run', async () => {
      const { answer: out } = await hook(bash(`grep -n ${JOURNAL_WHEN} drizzle/meta/_journal.json`))
      expect(out).toBeUndefined()
    })

    it('still withholds what it blocks for anything else than a digit run, asking once', async () => {
      const { answer: out, log } = await hook(bashOutput('mail someone@example.com'))
      expect(out.hookSpecificOutput.updatedToolOutput.stdout).toBe('[withheld by the trust layer]')
      expect(seen).toHaveLength(1)
      expect(log).toMatchObject({ blocked: 1 })
      seen = []
      const both = await hook(bashOutput(`mail someone@example.com ${JOURNAL_WHEN}`))
      expect(both.answer.hookSpecificOutput.updatedToolOutput.stdout).toBe(
        '[withheld by the trust layer]',
      )
      expect(seen).toHaveLength(2)
    })

    it('swaps out only bare runs: one inside a word or a token stays for the guard to judge', async () => {
      answer = (body) =>
        /\d{10,16}/.test(body.content)
          ? policyBlocked('pii_exposure', 'a phone number')
          : { action: 'allow' }
      const { answer: out } = await hook(
        bashOutput(`x_${JOURNAL_WHEN} ${JOURNAL_WHEN} abc${JOURNAL_WHEN}`),
      )
      expect(out.hookSpecificOutput.updatedToolOutput.stdout).toBe('[withheld by the trust layer]')
      expect(seen).toHaveLength(2)
      expect(JSON.parse(seen[1].body.content).stdout).toMatch(
        new RegExp(`^x_${JOURNAL_WHEN} \\[digits-[a-z]+-a\\] abc${JOURNAL_WHEN}$`),
      )
    })

    it('never hands the agent a blocked output through the reason of the second ask', async () => {
      answer = (body) =>
        /\d{10}/.test(body.content)
          ? policyBlocked('pii_exposure', 'a phone number')
          : policyBlocked('secrets', `found ${JSON.parse(body.content).stdout}`)
      const { answer: out } = await hook(bashOutput(`${JOURNAL_WHEN} ${FAKE_TOKEN}`))
      expect(JSON.stringify(out)).not.toContain(FAKE_TOKEN)
      expect(out.hookSpecificOutput.additionalContext).toBe(
        'Blocked by the trust layer: no reason given (policy secrets)',
      )
    })

    it('swaps out a digit run in a key too, and gives it back', async () => {
      const call = {
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_response: { [JOURNAL_WHEN]: FAKE_TOKEN },
      }
      const { answer: out } = await hook(call)
      expect(out.hookSpecificOutput.updatedToolOutput).toEqual({ [JOURNAL_WHEN]: '[REDACTED]' })
    })

    it('fails closed when the guard is down on the second ask', async () => {
      let calls = 0
      answer = (body) => (calls++ === 0 ? production(body) : new Status(503, {}))
      const { answer: out, log } = await hook(bashOutput(`when=${JOURNAL_WHEN}`))
      expect(out.hookSpecificOutput.updatedToolOutput.stdout).toBe(
        '[withheld: the trust layer could not be reached]',
      )
      expect(log).toMatchObject({ unreachable: 1 })
    })
  })

  it('masks a Read result', async () => {
    answer = (body) => ({
      action: 'modify',
      content: body.content.replaceAll(FAKE_TOKEN, '[REDACTED]'),
    })
    const response = {
      type: 'text',
      file: { filePath: '/work/.env', content: `KEY=${FAKE_TOKEN}`, numLines: 1, totalLines: 1 },
    }
    const { answer: out } = await hook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_response: response,
    })
    expect(out.hookSpecificOutput.updatedToolOutput).toEqual({
      ...response,
      file: { ...response.file, content: 'KEY=[REDACTED]' },
    })
  })

  it('withholds output it cannot map back', async () => {
    answer = () => ({ action: 'modify', content: 'something else entirely' })
    const { answer: out } = await hook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_response: { stdout: FAKE_TOKEN, stderr: '', interrupted: false },
    })
    expect(out.hookSpecificOutput.updatedToolOutput).toEqual({
      stdout: '[changed by the trust layer]',
      stderr: '[changed by the trust layer]',
      interrupted: false,
    })
  })

  it('withholds an output blocked with 422 POLICY_BLOCKED and says why', async () => {
    answer = () => policyBlocked('prohibited', 'prohibited content')
    const { answer: out, log } = await hook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_response: { stdout: 'bad', stderr: '', interrupted: false },
    })
    expect(out.hookSpecificOutput.updatedToolOutput.stdout).toBe('[withheld by the trust layer]')
    expect(out.hookSpecificOutput.additionalContext).toBe(
      'Blocked by the trust layer: prohibited content (policy prohibited)',
    )
    expect(log).toMatchObject({ blocked: 1, unreachable: 0 })
  })

  it('never hands the agent a blocked output through the reason', async () => {
    answer = (body) => policyBlocked('secrets', `found ${JSON.parse(body.content).stdout}`)
    const { answer: out } = await hook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_response: { stdout: FAKE_TOKEN, stderr: '', interrupted: false },
    })
    expect(JSON.stringify(out)).not.toContain(FAKE_TOKEN)
    expect(out.hookSpecificOutput.additionalContext).toBe(
      'Blocked by the trust layer: no reason given (policy secrets)',
    )
  })

  it('refuses the call when the guard is down, naming the trust layer', async () => {
    const closed = `http://127.0.0.1:1/v1/trust/guard`
    const { answer: out, log } = await hook(bash('ls'), { url: closed })
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(
      /^The trust layer could not be reached, so this tool call is refused/,
    )
    expect(log.unreachable).toBe(1)
  })

  it('refuses the call when the guard answers an error or times out', async () => {
    answer = 503
    expect((await hook(bash('ls'))).answer.hookSpecificOutput.permissionDecisionReason).toMatch(
      /could not be reached.*answered 503/,
    )
    answer = () => ({ nothing: true })
    expect((await hook(bash('ls'))).answer.hookSpecificOutput.permissionDecision).toBe('deny')
    answer = 'down'
    const slow = await hook(bash('ls'), { timeoutMs: 300 })
    expect(slow.answer.hookSpecificOutput.permissionDecision).toBe('deny')
  })

  it('refuses the call, never runs it unguarded, when its configuration cannot be read', async () => {
    const pre = await hook(bash('ls'), {}, 'not json')
    expect(pre.answer.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(pre.answer.hookSpecificOutput.permissionDecisionReason).toMatch(/trust layer/)
    const post = await hook(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_response: { stdout: FAKE_TOKEN, stderr: '', interrupted: false },
      },
      {},
      'not json',
    )
    expect(post.answer.hookSpecificOutput.updatedToolOutput.stdout).not.toContain(FAKE_TOKEN)
    expect(seen).toEqual([])
  })

  it('refuses a call it fails to judge instead of exiting with an error, which Claude Code would ignore', async () => {
    const { answer: out } = await hook(null)
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(/trust layer/)
  })

  it('holds no key in the plugin it writes', () => {
    const files = toolGuardPluginFiles({ url, log: '/tmp/x.jsonl' })
    expect(JSON.stringify(files)).not.toMatch(/loopscale_live_|authorization/i)
    expect(JSON.parse(files['hooks/hooks.json']).hooks).toHaveProperty('PreToolUse')
    expect(JSON.parse(files['hooks/hooks.json']).hooks).toHaveProperty('PostToolUse')
    expect(TOOL_GUARD_SCRIPT.startsWith('#!/usr/bin/env node')).toBe(true)
  })
})
