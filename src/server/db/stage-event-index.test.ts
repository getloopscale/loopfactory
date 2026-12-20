import { getTableConfig } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

import { stageEvent } from './schema'

describe('stage_event task index', () => {
  it('is declared on task, stage and id, in that order', () => {
    const index = getTableConfig(stageEvent).indexes.find(
      (i) => i.config.name === 'stage_event_task_stage_id',
    )
    expect(index?.config.columns.map((c) => (c as { name: string }).name)).toEqual([
      'task_id',
      'stage',
      'id',
    ])
  })
})
