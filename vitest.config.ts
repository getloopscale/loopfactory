import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Half the cores, not all but one: the files share the host with whatever else runs (`tsc`, a build), and with
    // every core taken the slowest tests waited past their limit, different ones each run (#1105). The CLI's
    // `--maxWorkers` still overrides it.
    maxWorkers: '50%',
    projects: [
      {
        test: {
          name: 'unit',
          // The suite runs its files in parallel, one per core, and a slow file only waits for a core: on a host
          // that is busy (a build, `tsc`) the default five seconds failed tests that were only waiting, with
          // different ones each run, and a test that timed out left its work running into the next (#1105).
          testTimeout: 20_000,
          hookTimeout: 30_000,
          include: ['src/**/*.test.{ts,tsx}'],
          exclude: [
            'src/**/*.integration.test.ts',
            'src/**/*.e2e.test.ts',
            'src/**/*.evals.test.ts',
            'src/**/*.looptrace.test.ts',
          ],
          setupFiles: [
            'src/test/quiet-jsdom-css.ts',
            'src/test/jsdom-resize-observer.ts',
            'src/test/no-real-docker.ts',
          ],
        },
      },
      {
        test: {
          name: 'integration',
          include: ['src/**/*.integration.test.ts'],
          // Never the factory's own database: these suites truncate their tables.
          setupFiles: ['src/test/use-test-database.ts', 'src/test/no-real-docker.ts'],
        },
      },
      {
        // A real LoopTrace, the published image run with Docker (`src/test/real-looptrace.ts`), and the same
        // Postgres as the integration suite. Only GitHub is a fake. Needs Docker and DATABASE_URL, and fails
        // without either.
        test: {
          name: 'looptrace',
          include: ['src/**/*.looptrace.test.ts'],
          testTimeout: 360_000,
          hookTimeout: 300_000,
          setupFiles: ['src/test/use-test-database.ts'],
        },
      },
      {
        // Real GitHub, real Vercel Sandbox, real Postgres. Costs a little and needs credentials.
        test: {
          name: 'e2e',
          include: ['src/**/*.e2e.test.ts'],
          testTimeout: 300_000,
          hookTimeout: 60_000,
          setupFiles: ['src/test/use-test-database.ts'],
        },
      },
      {
        // Real agents on past tasks, against the factory's own database (read only). Costs money.
        test: {
          name: 'evals',
          include: ['src/**/*.evals.test.ts'],
          testTimeout: 4 * 60 * 60_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
})
