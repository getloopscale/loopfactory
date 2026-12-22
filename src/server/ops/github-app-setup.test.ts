import { describe, expect, it } from 'vitest'

import { ROUTED_EVENTS } from '../ingest/decide'
import { appManifest, envFileContent, settingsUrl, setupOptions } from './github-app-setup'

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
