import { execSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { LocalBackend } from '../../test/local-backend'

import { commitAuthorProblem, rewriteAuthors } from './commit-author'

const OWNER = { name: 'Paulo Owner', email: 'paulo@example.com' }

describe('commitAuthorProblem', () => {
  it('takes a name and an email', () => {
    expect(commitAuthorProblem(OWNER)).toBeUndefined()
    expect(commitAuthorProblem({ name: "Ana O'Neil-Silva", email: 'a+b@x.co' })).toBeUndefined()
  })

  it.each([
    ['', 'a@x.co'],
    ['two\nlines', 'a@x.co'],
    ['Ana <a@x.co>', 'a@x.co'],
    ['say "hi"', 'a@x.co'],
    ['x'.repeat(101), 'a@x.co'],
  ])('refuses the name %j', (name, email) => {
    expect(commitAuthorProblem({ name, email })).toMatch(/name/)
  })

  it.each(['', 'nobody', 'a@b', 'a b@x.co', 'a@x.co\n', '<a@x.co>'])(
    'refuses the email %j',
    (email) => {
      expect(commitAuthorProblem({ name: 'Ana', email })).toMatch(/not an email/)
    },
  )
})

describe('rewriteAuthors', () => {
  let dir = ''
  const bot = `git -c user.name=bot -c user.email=bot@example.com -C `
  const git = () => `${bot}${dir}`
  const run = (args: string, as = git()) =>
    execSync(`${as} ${args}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const stranger = () => `git -c user.name=agent -c user.email=agent@sandbox -C ${dir}`
  const commit = (file: string, text: string, message: string, as = git()) => {
    writeFileSync(join(dir, file), text)
    run(`add ${file}`, as)
    run(`commit -q -m "${message}"`, as)
    return run('rev-parse HEAD')
  }
  const show = (sha: string, format: string) => run(`log -1 --format='${format}' ${sha}`)
  const rewrite = (exclude: string[]) => rewriteAuthors(new LocalBackend(), git(), OWNER, exclude)

  let base = ''
  let integration = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'commit-author-'))
    run('init -q -b workspace')
    base = commit('a.txt', 'a\n', 'start', stranger())
    run('switch -q -c factory/7')
    run('switch -q workspace')
    integration = commit('b.txt', 'b\n', 'the base moves', stranger())
    run('switch -q factory/7')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it("gives the agent's own commit and merge the author, and keeps tree, message, date and the base", async () => {
    const work = commit('c.txt', 'c\n', 'the work', stranger())
    run(`merge -q --no-edit ${integration}`, stranger())
    const merge = run('rev-parse HEAD')
    const tree = show(merge, '%T')
    const date = show(work, '%ad')

    expect(await rewrite([base, integration])).toBe(2)

    const head = run('rev-parse HEAD')
    expect(head).not.toBe(merge)
    expect(show(head, '%an <%ae>|%cn <%ce>|%s|%T')).toBe(
      `Paulo Owner <paulo@example.com>|bot <bot@example.com>|Merge commit '${integration}' into factory/7|${tree}`,
    )
    expect(show(head, '%(trailers)')).toBe('')
    const [first, second] = run('rev-list --parents -n 1 HEAD').split(' ').slice(1)
    // The integration branch's commit is still the second parent, untouched.
    expect(second).toBe(integration)
    expect(show(integration, '%an')).toBe('agent')
    expect(show(first!, '%an <%ae>|%s|%ad')).toBe(
      `Paulo Owner <paulo@example.com>|the work|${date}`,
    )
    expect(show(first!, '%B')).toBe('the work')
    expect(run(`rev-parse ${first}^`)).toBe(base)
    expect(run('status --porcelain')).toBe('')
  })

  it('keeps every commit, and HEAD, when they already have the author', async () => {
    const owner = `git -c user.name="${OWNER.name}" -c user.email=${OWNER.email} -C ${dir}`
    commit('c.txt', 'c\n', 'the work', owner)
    const head = run('rev-parse HEAD')
    expect(await rewrite([base, integration])).toBe(0)
    expect(run('rev-parse HEAD')).toBe(head)
  })

  it('leaves alone what the head GitHub has already holds', async () => {
    const pushed = commit('c.txt', 'c\n', 'pushed before', stranger())
    commit('d.txt', 'd\n', 'new', stranger())
    expect(await rewrite([pushed, base, 'not-a-sha', 'f'.repeat(40)])).toBe(1)
    expect(run('rev-parse HEAD^')).toBe(pushed)
    expect(show('HEAD', '%an|%s')).toBe('Paulo Owner|new')
  })
})
