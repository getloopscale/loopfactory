import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { getStorageManager } from 'loopzero/server/storage'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { getDb, getPool, readDatabaseUrl } from '../db'
import { storageFromUrl } from '../db/config'
import { repository, setting } from '../db/schema'
import { ActionRefused } from '../panel/actions'
import { changeAgentSettings } from '../panel/agent-settings'

import { saveCodexLogin } from './codex-auth'
import { refreshCodexModels } from './codex-models'
import { CODEX_VERSION } from './harness-codex'
import { agentsView } from './agent-view'
import {
  agentSettings,
  effectiveEnv,
  listSettingChanges,
  loadChosen,
  saveChosen,
  SETTINGS_LOCK,
  SettingRefused,
} from './settings'
import { optionsFor } from './engine-models'

beforeAll(async () => {
  getStorageManager().configure(storageFromUrl(readDatabaseUrl()))
  await migrate(getDb(), { migrationsFolder: 'drizzle' })
})
beforeEach(async () => {
  await getPool().query(
    'truncate table setting, agent_setting_change, repository restart identity cascade',
  )
})
afterAll(() => getStorageManager().dispose())

const ready = {
  CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x',
  FACTORY_CODEX_AUTH: 'api-key',
  OPENAI_API_KEY: 'sk-x',
}

describe('the choice of agent, kept in the panel', () => {
  it('starts with nothing chosen, so the environment decides', async () => {
    expect(await loadChosen(getDb())).toEqual({
      builder: null,
      planner: null,
      reviewer: null,
      merger: null,
      security: null,
      lens: null,
    })
    const env = await effectiveEnv(getDb(), { FACTORY_HARNESS: 'codex' })
    expect(env.FACTORY_HARNESS).toBe('codex')
  })

  it('lays a choice over the environment, for that role only', async () => {
    await saveChosen(getDb(), { builder: 'claude-code' }, ready)
    const env = await effectiveEnv(getDb(), {
      FACTORY_HARNESS: 'codex',
      FACTORY_REVIEWER: 'codex',
      PATH: '/bin',
    })
    expect(env.FACTORY_HARNESS).toBe('claude-code')
    expect(env.FACTORY_REVIEWER).toBe('codex')
    expect(env.PATH).toBe('/bin')
    expect(env.FACTORY_PLANNER).toBeUndefined()
  })

  it('changes a choice, keeps the others, and goes back to the environment on null', async () => {
    await saveChosen(getDb(), { builder: 'codex', reviewer: 'claude-code' }, ready)
    await saveChosen(getDb(), { builder: 'claude-code' }, ready)
    expect(await loadChosen(getDb())).toEqual({
      builder: 'claude-code',
      planner: null,
      reviewer: 'claude-code',
      merger: null,
      security: null,
      lens: null,
    })
    await saveChosen(getDb(), { reviewer: null }, ready)
    expect(await loadChosen(getDb())).toEqual({
      builder: 'claude-code',
      planner: null,
      reviewer: null,
      merger: null,
      security: null,
      lens: null,
    })
    await saveChosen(getDb(), {}, ready)
    expect((await loadChosen(getDb())).builder).toBe('claude-code')
  })

  it('refuses an agent the factory does not know, and one that could not start, and saves nothing', async () => {
    await expect(saveChosen(getDb(), { builder: 'gpt-9' }, ready)).rejects.toThrow(
      'not an agent the factory knows',
    )
    await expect(
      saveChosen(
        getDb(),
        { builder: 'claude-code' },
        {
          FACTORY_CLAUDE_TOKEN_FILE: '/nonexistent/claude-oauth-token',
        },
      ),
    ).rejects.toThrow(/claude-code cannot start/)
    await expect(
      saveChosen(getDb(), { builder: 'claude-code', planner: 'gpt-9' }, ready),
    ).rejects.toBeInstanceOf(SettingRefused)
    expect(await loadChosen(getDb())).toEqual({
      builder: null,
      planner: null,
      reviewer: null,
      merger: null,
      security: null,
      lens: null,
    })
  })

  it('turns a refusal into one the panel can show', async () => {
    await expect(changeAgentSettings(getDb(), { planner: 'nope' }, ready)).rejects.toBeInstanceOf(
      ActionRefused,
    )
  })

  it('says what stands: the options, what was chosen, what runs, and who has an agent of their own', async () => {
    await getDb()
      .insert(repository)
      .values([
        { fullName: 'o/own', enabled: true, harness: 'codex' },
        { fullName: 'o/plain', enabled: true },
        { fullName: 'o/off', enabled: false, harness: 'codex' },
      ])
    await saveChosen(getDb(), { reviewer: 'codex' }, ready)
    const settings = await agentSettings(getDb(), { ...ready, FACTORY_HARNESS: 'claude-code' })
    expect(settings.options.map((o) => [o.id, o.ready])).toEqual([
      ['claude-code', true],
      ['codex', true],
      // Listed like the others, and not ready: this environment holds no key for it.
      ['loopcode', false],
    ])
    expect(settings.chosen).toEqual({
      builder: null,
      planner: null,
      reviewer: 'codex',
      merger: null,
      security: null,
      lens: null,
    })
    expect(settings.effective).toEqual({
      builder: 'claude-code',
      planner: 'codex',
      reviewer: 'codex',
      merger: 'claude-code',
      security: 'claude-code',
      lens: 'codex',
    })
    expect(settings.repositoriesWithOwn).toEqual([
      { repository: 'o/own', builder: 'codex', reviewer: null },
    ])
  })

  it('uses one settings snapshot for the catalog and the model selector during a save', async () => {
    let reads = 0
    const db = {
      select: () => ({
        from: (table: unknown) => ({
          where: async () =>
            table === setting
              ? [
                  {
                    key: 'agent.builder.model',
                    value: ++reads === 1 ? 'claude-code:sonnet' : 'claude-code:opus',
                  },
                ]
              : [],
        }),
      }),
    } as unknown as ReturnType<typeof getDb>
    const page = await agentsView(db, ready, () => 'CONTEXT')
    expect(page.agents.find((agent) => agent.id === 'merger')?.engine.value).toContain(
      'claude-code · sonnet',
    )
    expect(page.settings.effectiveModel.merger).toBe('sonnet')
    expect(reads).toBe(1)
    expect(JSON.stringify(page)).not.toContain(ready.OPENAI_API_KEY)
  })

  it('shows the catalog with the agents as they work now, and the settings beside it', async () => {
    await saveChosen(getDb(), { builder: 'codex', planner: 'claude-code' }, ready)
    const view = await agentsView(getDb(), ready, () => 'CONTEXT')
    expect(view.agents.find((a) => a.id === 'builder')?.engine.value).toBe('codex · modelo padrão')
    expect(view.agents.find((a) => a.id === 'planner')?.engine.value).toBe(
      'claude-code · modelo padrão',
    )
    expect(view.settings.effective.builder).toBe('codex')
    expect(view.shared[0].text).toBe('CONTEXT')
  })
})

const cache = JSON.stringify({
  models: [
    {
      slug: 'gpt-6.1-sol',
      display_name: 'GPT-6.1-Sol',
      visibility: 'list',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
    },
    {
      slug: 'gpt-6-luna',
      display_name: 'GPT-6-Luna',
      visibility: 'list',
      supported_reasoning_levels: [{ effort: 'low' }],
    },
  ],
})
const read = () => cache

describe('models of reused harnesses on the Agents page', () => {
  const claudeOnly = {
    CLAUDE_CODE_OAUTH_TOKEN: ready.CLAUDE_CODE_OAUTH_TOKEN,
    FACTORY_CODEX_AUTH: 'api-key',
  }
  it.each(['merger', 'planner', 'reviewer', 'lens'] as const)(
    'shows the builder model for a reused %s harness',
    async (role) => {
      const db = getDb()
      await saveChosen(
        db,
        {
          builder: 'claude-code',
          models: { builder: 'sonnet', merger: 'opus', planner: 'opus', reviewer: 'opus' },
        },
        claudeOnly,
        read,
      )
      const page = await agentsView(db, claudeOnly, () => 'CTX')
      expect(page.settings.chosenModel[role]).toBe(role === 'lens' ? null : 'opus')
      expect(page.settings.effectiveModel[role]).toBe('sonnet')
      expect(page.agents.find((agent) => agent.id === role)?.engine.value).toContain(
        'claude-code · sonnet',
      )
    },
  )

  it('distinguishes an explicit same-engine planner from independently built reviewers and mergers', async () => {
    const db = getDb()
    const settings = await changeAgentSettings(
      db,
      {
        builder: 'claude-code',
        planner: 'claude-code',
        reviewer: 'claude-code',
        merger: 'claude-code',
        models: { builder: 'sonnet', planner: 'opus', merger: 'opus', reviewer: 'opus' },
      },
      ready,
      read,
    )
    expect(settings.effectiveModel).toMatchObject({
      planner: 'sonnet',
      merger: 'opus',
      reviewer: 'opus',
      lens: 'opus',
    })
  })
})

describe('model loss when another role changes engine', () => {
  it('refuses a builder switch atomically and names every affected follower', async () => {
    const db = getDb()
    await saveChosen(
      db,
      { builder: 'claude-code', models: { security: 'sonnet', merger: 'opus' } },
      ready,
      read,
    )
    const history = await listSettingChanges(db)
    await expect(changeAgentSettings(db, { builder: 'codex' }, ready, read)).rejects.toThrow(
      /merger.*opus.*security.*sonnet/,
    )
    expect(await listSettingChanges(db)).toEqual(history)
    expect((await agentSettings(db, ready, read)).effective.security).toBe('claude-code')
    await expect(
      saveChosen(db, { builder: 'codex', models: { merger: null, security: '' } }, ready, read),
    ).rejects.toThrow(/plain model/)
  })

  it.each(['gpt-6.1-sol', null])('accepts an explicit security choice of %s', async (security) => {
    const db = getDb()
    await saveChosen(db, { builder: 'claude-code', models: { security: 'sonnet' } }, ready, read)
    await expect(saveChosen(db, { builder: 'codex' }, ready, read)).rejects.toThrow(
      /security.*sonnet/,
    )
    const settings = await changeAgentSettings(
      db,
      { builder: 'codex', models: { security } },
      ready,
      read,
    )
    expect(settings.effective.security).toBe('codex')
    expect(settings.chosenModel.security).toBe(security)
    expect(settings.effectiveModel.security).toBe(security ?? 'gpt-6.1-terra')
  })

  it('protects a lens following the reviewer and allows unrelated saves', async () => {
    const db = getDb()
    await saveChosen(db, { reviewer: 'claude-code', models: { lens: 'opus' } }, ready, read)
    await saveChosen(db, { builder: 'codex' }, ready, read)
    await expect(saveChosen(db, { reviewer: 'codex' }, ready, read)).rejects.toThrow(/lens.*opus/)
    const settings = await changeAgentSettings(
      db,
      { reviewer: 'codex', models: { reviewer: 'gpt-6-luna', lens: null } },
      ready,
      read,
    )
    expect(settings.effectiveModel.lens).toBe('gpt-6-luna')
    expect(settings.chosenModel.lens).toBeNull()
  })
})

describe("the security role's effort", () => {
  it('accepts a discovered Codex security model and refuses an unlisted one', async ({
    onTestFinished,
  }) => {
    const home = mkdtempSync(join(tmpdir(), 'settings-models-'))
    onTestFinished(() => rmSync(home, { recursive: true, force: true }))
    const env = { FACTORY_CODEX_AUTH: 'subscription', FACTORY_CODEX_HOME: home }
    await saveCodexLogin(
      { access: 'test', refresh: 'test', idToken: 'test', expires: Date.now() + 9 * 86_400_000 },
      env,
    )
    await refreshCodexModels(
      home,
      CODEX_VERSION,
      async () => ({ accessToken: 'test', idToken: 'test' }),
      async () => new Response(cache),
    )
    await saveChosen(getDb(), { security: 'codex', models: { security: 'gpt-6.1-sol' } }, env)
    expect((await agentSettings(getDb(), env)).chosenModel.security).toBe('gpt-6.1-sol')
    const switched = { ...ready, FACTORY_CODEX_HOME: home }
    const readFactory = (path: string) =>
      path.startsWith(home + '/') ? readFileSync(path, 'utf8') : ''
    expect((await agentSettings(getDb(), switched, readFactory)).engines.codex.models).toEqual([])
    await expect(
      saveChosen(getDb(), { models: { security: 'gpt-6.1-sol' } }, switched, readFactory),
    ).rejects.toThrow(/not a model codex offers/)
    await expect(saveChosen(getDb(), { models: { security: 'unlisted' } }, env)).rejects.toThrow(
      /not a model codex offers/,
    )
  })

  it('refuses an effort below the highest the agent offers, and stores none', async () => {
    await expect(
      saveChosen(getDb(), { efforts: { security: 'low' } }, ready, read),
    ).rejects.toBeInstanceOf(SettingRefused)
    await expect(
      changeAgentSettings(getDb(), { efforts: { security: 'medium' } }, ready, read),
    ).rejects.toBeInstanceOf(ActionRefused)
    expect(await getDb().select().from(setting)).toEqual([])
  })

  it('takes the highest effort as it is, without storing a choice for it', async () => {
    await saveChosen(getDb(), { efforts: { security: 'high' } }, ready, read)
    const settings = await agentSettings(getDb(), ready, read)
    expect(settings.chosenEffort.security).toBeNull()
    expect(settings.effective.security).toBe(settings.effective.builder)
  })

  it('is never told an effort from an environment, so it cannot be lowered there either', () => {
    expect(
      optionsFor(
        { FACTORY_EFFORT_SECURITY: 'claude-code:low', FACTORY_EFFORT_BUILDER: 'claude-code:low' },
        'security',
        'claude-code',
      ),
    ).toEqual({ model: 'sonnet' })
  })
})

describe('the model and the effort, kept in the panel', () => {
  it('saves a model and an effort for a role, and a run is told them for that agent', async () => {
    await saveChosen(
      getDb(),
      { builder: 'codex', models: { builder: 'gpt-6.1-sol' }, efforts: { builder: 'high' } },
      ready,
      read,
    )
    const env = await effectiveEnv(getDb(), { ...ready })
    expect(env.FACTORY_MODEL_BUILDER).toBe('codex:gpt-6.1-sol')
    expect(env.FACTORY_EFFORT_BUILDER).toBe('codex:high')
    expect(optionsFor(env, 'builder', 'codex')).toEqual({ model: 'gpt-6.1-sol', effort: 'high' })
    expect(optionsFor(env, 'builder', 'claude-code')).toEqual({})
    expect(optionsFor(env, 'planner', 'codex')).toEqual({ model: 'gpt-6.1-sol', effort: 'high' })
  })

  it('refuses a model the agent does not offer, one of the other agent, and one that is not a plain name', async () => {
    await expect(
      saveChosen(getDb(), { builder: 'codex', models: { builder: 'opus' } }, ready, read),
    ).rejects.toThrow(/"opus" is not a model codex offers \(gpt-6.1-sol, gpt-6-luna\)/)
    await expect(
      saveChosen(
        getDb(),
        { builder: 'claude-code', models: { builder: 'gpt-6.1-sol' } },
        ready,
        read,
      ),
    ).rejects.toThrow(/not a model claude-code offers/)
    await expect(
      saveChosen(getDb(), { builder: 'codex', models: { builder: 'a;b' } }, ready, read),
    ).rejects.toThrow(/not a plain model name/)
    expect(await loadChosen(getDb())).toEqual({
      builder: null,
      planner: null,
      reviewer: null,
      merger: null,
      security: null,
      lens: null,
    })
  })

  it('refuses an effort the model does not take, and takes any level of the agent when no model is chosen', async () => {
    await expect(
      saveChosen(
        getDb(),
        { builder: 'codex', models: { builder: 'gpt-6-luna' }, efforts: { builder: 'high' } },
        ready,
        read,
      ),
    ).rejects.toThrow(/not an effort codex offers \(low\)/)
    await saveChosen(getDb(), { builder: 'codex', efforts: { builder: 'high' } }, ready, read)
    expect((await effectiveEnv(getDb(), ready)).FACTORY_EFFORT_BUILDER).toBe('codex:high')
    await expect(
      saveChosen(getDb(), { efforts: { builder: 'ultra' } }, ready, read),
    ).rejects.toThrow(/not an effort/)
  })

  it('checks a model against the agent the role will use once saved, even when it is saved together', async () => {
    await saveChosen(
      getDb(),
      {
        builder: 'claude-code',
        reviewer: 'codex',
        models: { builder: 'opus', reviewer: 'gpt-6-luna' },
      },
      ready,
      read,
    )
    const env = await effectiveEnv(getDb(), ready)
    expect(env.FACTORY_MODEL_BUILDER).toBe('claude-code:opus')
    expect(env.FACTORY_MODEL_REVIEWER).toBe('codex:gpt-6-luna')
  })

  it("saves the lens apart from the reviewer, and checks a lens that follows the reviewer against the reviewer's agent (#701)", async () => {
    await saveChosen(getDb(), { reviewer: 'codex' }, ready, read)
    await saveChosen(
      getDb(),
      { models: { lens: 'gpt-6-luna' }, efforts: { lens: 'low' } },
      ready,
      read,
    )
    let env = await effectiveEnv(getDb(), ready)
    expect(env.FACTORY_MODEL_LENS).toBe('codex:gpt-6-luna')
    expect(env.FACTORY_EFFORT_LENS).toBe('codex:low')
    expect(optionsFor(env, 'lens', 'codex')).toEqual({ model: 'gpt-6-luna', effort: 'low' })
    await expect(saveChosen(getDb(), { models: { lens: 'opus' } }, ready, read)).rejects.toThrow(
      /not a model codex offers/,
    )
    await saveChosen(getDb(), { lens: 'claude-code', models: { lens: 'opus' } }, ready, read)
    env = await effectiveEnv(getDb(), ready)
    expect(env.FACTORY_LENS).toBe('claude-code')
    expect(env.FACTORY_REVIEWER).toBe('codex')
    expect((await loadChosen(getDb())).lens).toBe('claude-code')
    const changes = (await listSettingChanges(getDb())).filter((c) => c.role === 'lens')
    expect(changes.map((c) => [c.field, c.newValue])).toEqual([
      ['model', 'codex:gpt-6-luna'],
      ['effort', 'codex:low'],
      ['engine', 'claude-code'],
      ['model', 'claude-code:opus'],
    ])
  })

  it("checks a planner that follows the builder against the builder's agent", async () => {
    await saveChosen(getDb(), { builder: 'codex' }, ready, read)
    await saveChosen(getDb(), { models: { planner: 'gpt-6-luna' } }, ready, read)
    expect((await effectiveEnv(getDb(), ready)).FACTORY_MODEL_PLANNER).toBe('codex:gpt-6-luna')
    await expect(saveChosen(getDb(), { models: { planner: 'opus' } }, ready, read)).rejects.toThrow(
      /not a model codex offers/,
    )
  })

  it("goes back to the agent's own default on null, and leaves what it was not asked to touch", async () => {
    await saveChosen(
      getDb(),
      { builder: 'codex', models: { builder: 'gpt-6.1-sol' }, efforts: { builder: 'high' } },
      ready,
      read,
    )
    await saveChosen(getDb(), { models: { builder: null } }, ready, read)
    const env = await effectiveEnv(getDb(), ready)
    expect(env.FACTORY_MODEL_BUILDER).toBeUndefined()
    expect(env.FACTORY_EFFORT_BUILDER).toBe('codex:high')
    await saveChosen(getDb(), { efforts: { builder: null } }, ready, read)
    expect((await effectiveEnv(getDb(), ready)).FACTORY_EFFORT_BUILDER).toBeUndefined()
  })

  it('keeps a model and an effort with their agent: another agent is not told them, and the page does not show them', async () => {
    await saveChosen(
      getDb(),
      { builder: 'codex', models: { builder: 'gpt-6.1-sol' }, efforts: { builder: 'high' } },
      ready,
      read,
    )
    await saveChosen(getDb(), { builder: 'claude-code' }, ready, read)
    const settings = await agentSettings(getDb(), ready, read)
    expect(settings.effective.builder).toBe('claude-code')
    expect(settings.chosenModel.builder).toBeNull()
    expect(settings.chosenEffort.builder).toBeNull()
    expect(optionsFor(await effectiveEnv(getDb(), ready), 'builder', 'claude-code')).toEqual({})
    await saveChosen(getDb(), { builder: 'codex' }, ready, read)
    expect((await agentSettings(getDb(), ready, read)).chosenModel.builder).toBe('gpt-6.1-sol')
  })

  it('says to the page which models and levels each agent offers, and what is chosen', async () => {
    await saveChosen(getDb(), { builder: 'codex', models: { builder: 'gpt-6-luna' } }, ready, read)
    const settings = await agentSettings(getDb(), ready, read)
    expect(settings.engines.codex.models.map((m) => m.id)).toEqual(['gpt-6.1-sol', 'gpt-6-luna'])
    expect(settings.engines['claude-code'].models.map((m) => m.id)).toEqual([
      'sonnet',
      'opus',
      'fable',
    ])
    expect(settings.chosenModel).toEqual({
      builder: 'gpt-6-luna',
      planner: null,
      reviewer: null,
      merger: null,
      security: null,
      lens: null,
    })
  })

  it('shows the catalog with the model in use', async () => {
    await saveChosen(
      getDb(),
      { builder: 'codex', models: { builder: 'gpt-6.1-sol' }, efforts: { builder: 'high' } },
      ready,
      read,
    )
    const view = await agentsView(getDb(), ready, () => 'CTX')
    expect(view.agents.find((a) => a.id === 'builder')?.engine.value).toBe(
      'codex · gpt-6.1-sol · esforço high',
    )
  })
})

describe('the history of the agent settings', () => {
  it('keeps both changes of the reviewer, in order, with their times and what each replaced', async () => {
    const before = Date.now()
    await changeAgentSettings(getDb(), { reviewer: 'claude-code' }, ready)
    await changeAgentSettings(
      getDb(),
      { reviewer: 'codex', models: { reviewer: 'gpt-6-luna' } },
      ready,
      read,
    )

    const changes = (await listSettingChanges(getDb())).filter((c) => c.role === 'reviewer')

    expect(changes.map((c) => [c.field, c.oldValue, c.newValue])).toEqual([
      ['engine', null, 'claude-code'],
      ['engine', 'claude-code', 'codex'],
      ['model', null, 'codex:gpt-6-luna'],
    ])
    const times = changes.map((c) => Date.parse(c.at))
    expect(times[0]).toBeGreaterThanOrEqual(before - 1000)
    expect(times).toEqual([...times].sort((a, b) => a - b))
  })

  it('records nothing for a save that changes nothing, and a reset to the default as a null', async () => {
    await changeAgentSettings(getDb(), { reviewer: 'codex' }, ready)
    await changeAgentSettings(getDb(), { reviewer: 'codex' }, ready)
    await changeAgentSettings(getDb(), { reviewer: null }, ready)

    expect((await listSettingChanges(getDb())).map((c) => [c.oldValue, c.newValue])).toEqual([
      [null, 'codex'],
      ['codex', null],
    ])
  })

  it('dates a save that waited for the lock after the change it waited for', async () => {
    const holder = await getPool().connect()
    try {
      await holder.query('begin')
      await holder.query('select pg_advisory_xact_lock($1)', [SETTINGS_LOCK])
      const waiting = saveChosen(getDb(), { reviewer: 'codex' }, ready)
      await new Promise((resolve) => setTimeout(resolve, 300))
      const released = Date.now()
      await holder.query('commit')
      await waiting

      const [change] = await listSettingChanges(getDb())
      expect(Date.parse(change.at)).toBeGreaterThanOrEqual(released - 5)
    } finally {
      holder.release()
    }
  })

  it('keeps two concurrent changes of the reviewer, in the order they were applied', async () => {
    await Promise.all([
      changeAgentSettings(getDb(), { reviewer: 'claude-code' }, ready),
      changeAgentSettings(getDb(), { reviewer: 'codex' }, ready),
    ])

    const changes = await listSettingChanges(getDb())

    expect(changes).toHaveLength(2)
    // Applied one after the other: the second replaced what the first set, and it is dated no earlier.
    expect(changes[0].oldValue).toBeNull()
    expect(changes[1].oldValue).toBe(changes[0].newValue)
    expect(new Set(changes.map((c) => c.newValue))).toEqual(new Set(['claude-code', 'codex']))
    expect(Date.parse(changes[1].at)).toBeGreaterThanOrEqual(Date.parse(changes[0].at))
    const [stored] = await getDb().select().from(setting).where(eq(setting.key, 'agent.reviewer'))
    expect(stored.value).toBe(changes[1].newValue)
  })
})
