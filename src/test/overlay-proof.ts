import type { Database } from '../server/db'
import type { CheckSpec } from '../server/factory/evidence'
import { FakeSandbox } from '../server/factory/fake-sandbox'
import { runProof, startProof, type ProofJob } from '../server/panel/prove'
import { FakeGithub } from './fake-github'

/** Exercise the same proof writer as the panel. Only GitHub and the sandbox are fake. */
export async function proveOverlayCheck(db: Database, name: string, check: CheckSpec) {
  const api = new FakeGithub()
  api.repo(name).prepare()
  const jobs: ProofJob[] = []
  await startProof(
    {
      db,
      inTransaction: (work) => db.transaction((tx) => work(tx, async (job) => void jobs.push(job))),
    },
    name,
    { overlay: [check] },
  )
  const sandbox = new FakeSandbox((command) =>
    command.includes('rev-parse HEAD') ? { stdout: 'b'.repeat(40) + '\n' } : undefined,
  )
  await runProof({ db, github: api.appClient(), api, sandbox }, jobs[0])
}
