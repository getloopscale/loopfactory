import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

import { agentRun, decision, evidence, question, review } from './schema'

// Each of these is read by task and had only its primary key (#823).
const TABLES: [string, PgTable][] = [
  ['evidence', evidence],
  ['review', review],
  ['agent_run', agentRun],
  ['decision', decision],
  ['question', question],
]

describe('the per-task index of the tables read by task', () => {
  it.each(TABLES)('is declared on %s by task and id, in that order', (name, table) => {
    const index = getTableConfig(table).indexes.find((i) => i.config.name === `${name}_task_id_id`)
    expect(index?.config.columns.map((c) => (c as { name: string }).name)).toEqual([
      'task_id',
      'id',
    ])
  })
})
