import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { ROUTED_EVENTS } from '../ingest/decide'
import {
  appManifest,
  envFileContent,
  finishSetup,
  nextSteps,
  settingsUrl,
  setupOptions,
} from './github-app-setup'

describe('registering the GitHub App', () => {
  it('names the App for the account signed in to GitHub when nothing is set', () => {
    const options = setupOptions({})

    expect(options.name).toMatch(/^loopfactory-[0-9a-f]{6}$/)
    expect(settingsUrl(options.owner)).toBe('https://github.com/settings/apps/new')
  })

  it("sends the manifest to an organization's settings when one owns the App", () => {
    expect(settingsUrl('acme')).toBe('https://github.com/organizations/acme/settings/apps/new')
  })

  it('refuses an App name GitHub would not take', () => {
    expect(() => setupOptions({ APP_NAME: 'My Factory' })).toThrow(/not a slug/)
  })

  it('refuses a port that is not a number', () => {
    expect(() => setupOptions({ PORT: 'eighty' })).toThrow(/not a port/)
  })

  it('subscribes the App to every event the factory routes', () => {
    const manifest = appManifest(setupOptions({ APP_NAME: 'acme-factory' }))

    expect(manifest.default_events).toEqual([...ROUTED_EVENTS])
  })

  it('asks for the permissions the factory tokens use, workflows and reruns included', () => {
    const manifest = appManifest(setupOptions({ APP_NAME: 'acme-factory' }))

    expect(manifest.default_permissions).toMatchObject({
      contents: 'write',
      pull_requests: 'write',
      issues: 'write',
      checks: 'write',
      workflows: 'write',
      actions: 'write',
      statuses: 'read',
      metadata: 'read',
    })
  })

  it('leaves the webhook inactive until the factory has a public address', () => {
    const without = appManifest(setupOptions({ APP_NAME: 'acme-factory' }))
    const withUrl = appManifest(
      setupOptions({
        APP_NAME: 'acme-factory',
        WEBHOOK_URL: 'https://f.example/api/webhooks/github',
      }),
    )

    expect(without.hook_attributes.active).toBe(false)
    expect(withUrl.hook_attributes).toEqual({
      url: 'https://f.example/api/webhooks/github',
      active: true,
    })
  })

  it('writes the variables the factory reads for its App', () => {
    const content = envFileContent(
      {
        id: 7,
        slug: 'acme-factory',
        client_id: 'Iv1.x',
        pem: '-----BEGIN RSA PRIVATE KEY-----',
        webhook_secret: 'w',
      },
      99,
      '.secrets/acme-factory.pem',
    )

    expect(content.split('\n')).toEqual([
      'GITHUB_APP_ID=7',
      'GITHUB_APP_BOT_USER_ID=99',
      'GITHUB_APP_CLIENT_ID=Iv1.x',
      'GITHUB_APP_SLUG=acme-factory',
      'GITHUB_APP_PRIVATE_KEY_PATH=.secrets/acme-factory.pem',
      'GITHUB_WEBHOOK_SECRET=w',
      '',
    ])
    expect(content).not.toContain('BEGIN RSA')
  })
})

describe('finishing the registration once GitHub created the App', () => {
  const created = {
    id: 7,
    slug: 'acme-factory',
    client_id: 'Iv1.x',
    pem: '-----BEGIN RSA PRIVATE KEY-----',
    webhook_secret: 'w',
  }
  const answers =
    (bot: Response, seen: { url: string; auth: string | null }[] = []) =>
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      seen.push({ url, auth: new Headers(init?.headers).get('authorization') })
      return url.includes('/conversions') ? Response.json(created) : bot
    }

  it('keeps the private key and the variables when GitHub refuses to show the bot user', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'app-setup-'))

    const done = await finishSetup('code', {
      fetch: answers(new Response('rate limited', { status: 403 })),
      dir,
      envFile: '.env.acme-factory',
    })

    expect(readFileSync(join(dir, '.secrets/acme-factory.pem'), 'utf8')).toBe(created.pem)
    const env = readFileSync(join(dir, '.env.acme-factory'), 'utf8')
    expect(env).toContain('GITHUB_APP_ID=7')
    expect(env).toContain('GITHUB_APP_BOT_USER_ID=\n')
    expect(done.botError).toContain('403')
  })

  it('writes the variables to an absolute ENV_FILE where it points, outside the checkout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'app-setup-'))
    const elsewhere = join(mkdtempSync(join(tmpdir(), 'app-setup-env-')), 'staging.env')

    await finishSetup('code', {
      fetch: answers(Response.json({ id: 99 })),
      dir,
      envFile: elsewhere,
    })

    expect(readFileSync(elsewhere, 'utf8')).toContain('GITHUB_APP_ID=7')
  })

  it('writes the bot user id, asking with the token it was given', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'app-setup-'))
    const seen: { url: string; auth: string | null }[] = []

    const done = await finishSetup('code', {
      fetch: answers(Response.json({ id: 99 }), seen),
      dir,
      envFile: '.env.acme-factory',
      token: 'gho_example',
    })

    expect(done.botError).toBeUndefined()
    expect(readFileSync(join(dir, '.env.acme-factory'), 'utf8')).toContain(
      'GITHUB_APP_BOT_USER_ID=99\n',
    )
    expect(seen.find((s) => s.url.includes('/users/'))?.auth).toBe('Bearer gho_example')
  })

  it('writes nothing when GitHub refuses the manifest code', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'app-setup-'))
    const refused = async () => new Response('bad code', { status: 404 })

    await expect(finishSetup('code', { fetch: refused, dir, envFile: '.env.x' })).rejects.toThrow(
      /404 to the manifest conversion/,
    )
    expect(existsSync(join(dir, '.secrets'))).toBe(false)
  })
})

describe('what the command says once the App exists', () => {
  const app = {
    id: 7,
    slug: 'acme-factory',
    client_id: 'Iv1.x',
    pem: 'not-a-key',
    webhook_secret: 'shh',
  }
  const pemPath = '.secrets/acme-factory.pem'

  it('names the webhook secret among the lines to move, never its value', () => {
    const steps = nextSteps({ app, pemPath }, '.env.acme-factory')
    const move = steps.at(-1)!.text

    expect(move).toContain('.env.acme-factory')
    expect(move).toContain('GITHUB_WEBHOOK_SECRET')
    expect(steps.filter((s) => s.warn)).toEqual([])
    expect(steps.map((s) => s.text).join('\n')).not.toContain('shh')
  })

  it('warns that every delivery will be refused when GitHub gave no webhook secret', () => {
    const steps = nextSteps({ app: { ...app, webhook_secret: null }, pemPath }, '.env.x')

    expect(steps.filter((s) => s.warn).map((s) => s.text)).toEqual([
      expect.stringMatching(/^GITHUB_WEBHOOK_SECRET is empty.*every delivery is refused/),
    ])
  })

  it('still says how to fill the bot user id when GitHub would not show it', () => {
    const steps = nextSteps({ app, pemPath, botError: 'GitHub answered 403' }, '.env.x')

    expect(steps.filter((s) => s.warn).map((s) => s.text)).toEqual([
      expect.stringContaining('GITHUB_APP_BOT_USER_ID is empty: GitHub answered 403'),
    ])
  })
})
