import { describe, expect, it } from 'vitest'

import { en } from './copy/en'
import { describeCron } from './cron'

const every = en.automations.every

describe('describeCron', () => {
  it.each([
    ['* * * * *', 'every minute'],
    ['*/10 * * * *', 'every 10 min'],
    ['3-59/10 * * * *', 'every 10 min'],
    ['17 * * * *', 'hourly at :17'],
    ['5 * * * *', 'hourly at :05'],
    ['17 4 * * *', 'daily at 04:17 UTC'],
    ['37 3 * * *', 'daily at 03:37 UTC'],
  ])('says %s as %s', (expression, words) => {
    expect(describeCron(expression, every)).toBe(words)
  })

  it.each(['0 9 * * 1', '0 0 1 * *', '*/5 9-17 * * *', 'not a cron', '1,31 * * * *'])(
    'keeps %s as written when it is not one of the shapes it knows',
    (expression) => {
      expect(describeCron(expression, every)).toBe(expression)
    },
  )
})
