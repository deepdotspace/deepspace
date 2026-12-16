/** Pure cron task validation and schedule evaluation tests. */

import { describe, expect, it } from 'vitest'
import { nextCronFire, parseCronExpression, validateTask, validateTasks } from '../cron-schedule'

describe('parseCronExpression', () => {
  it('parses a simple every-minute expression', () => {
    const parsed = parseCronExpression('* * * * *')
    expect(parsed.minute.size).toBe(60)
    expect(parsed.hour.size).toBe(24)
    expect(parsed.dayOfMonth.size).toBe(31)
    expect(parsed.month.size).toBe(12)
    expect(parsed.dayOfWeek.size).toBe(7)
  })

  it('parses ranges, lists, and step expressions', () => {
    const parsed = parseCronExpression('0 9-17 * * 1-5')
    expect(Array.from(parsed.minute)).toEqual([0])
    expect(Array.from(parsed.hour).sort((a, b) => a - b)).toEqual([
      9, 10, 11, 12, 13, 14, 15, 16, 17,
    ])
    expect(Array.from(parsed.dayOfWeek).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5])
  })

  it('throws on the wrong number of fields', () => {
    expect(() => parseCronExpression('* * * *')).toThrow(/5 fields/)
    expect(() => parseCronExpression('* * * * * *')).toThrow(/5 fields/)
  })

  it('throws on out-of-range literals', () => {
    expect(() => parseCronExpression('60 * * * *')).toThrow(/minute/)
    expect(() => parseCronExpression('* 25 * * *')).toThrow(/hour/)
    expect(() => parseCronExpression('* * 0 * *')).toThrow(/day-of-month/)
  })

  it('throws on non-numeric garbage', () => {
    expect(() => parseCronExpression('foo * * * *')).toThrow()
  })
})

describe('nextCronFire', () => {
  it('finds the next minute boundary that matches', () => {
    const from = new Date('2026-04-28T08:50:00Z')
    const next = nextCronFire('0 9 * * 1-5', 'UTC', from)
    expect(next?.toISOString()).toBe('2026-04-28T09:00:00.000Z')
  })

  it('handles DST spring-forward in America/New_York', () => {
    // On 2026-03-08, 02:00 EST jumps to 03:00 EDT. The next valid 2 AM
    // wall-clock match is therefore the following day at 06:00 UTC.
    const from = new Date('2026-03-08T05:00:00Z')
    const next = nextCronFire('0 2 * * *', 'America/New_York', from)
    expect(next?.toISOString()).toBe('2026-03-09T06:00:00.000Z')
  })
})

describe('nextCronFire for rare and impossible schedules', () => {
  it('finds a leap day more than a year away', () => {
    const next = nextCronFire('0 0 29 2 *', 'UTC', new Date('2026-11-11T12:00:00Z'))
    expect(next?.toISOString()).toBe('2028-02-29T00:00:00.000Z')
  })

  it('returns null for a day that no month has', () => {
    expect(nextCronFire('0 0 30 2 *', 'UTC', new Date('2026-11-11T12:00:00Z'))).toBeNull()
  })

  it('lands on the first eligible UTC midnight across a year boundary', () => {
    const from = new Date('2026-12-30T23:27:35Z')
    expect(nextCronFire('0 0 1 1 *', 'UTC', from)?.toISOString()).toBe('2027-01-01T00:00:00.000Z')
  })

  it('searches eight years quickly', () => {
    const started = performance.now()
    // Feb 29 on a Monday: none until 2044, past the search window.
    expect(nextCronFire('0 0 29 2 1', 'UTC', new Date('2026-11-11T12:00:00Z'))).toBeNull()
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('does not skip past a clock change on a quarter hour (Chatham, 2:45 to 3:45)', () => {
    const next = nextCronFire('50 3 * * *', 'Pacific/Chatham', new Date('2026-09-26T13:00:00Z'))
    expect(next?.toISOString()).toBe('2026-09-26T14:05:00.000Z')
  })

  it('does not jump past midnight on a day the clocks go forward', () => {
    // New York springs forward on Sunday 2026-03-08; Monday midnight is next.
    const ny = nextCronFire('0 0 * * 1', 'America/New_York', new Date('2026-03-08T05:30:00Z'))
    expect(ny?.toISOString()).toBe('2026-03-09T04:00:00.000Z')
    // Troll jumps two hours (+00 to +02) early on Sunday 2026-03-29.
    const troll = nextCronFire('30 0 * * 1', 'Antarctica/Troll', new Date('2026-03-27T12:00:00Z'))
    expect(troll?.toISOString()).toBe('2026-03-29T22:30:00.000Z')
  })

  it('handles half-hour and quarter-hour offsets', () => {
    const from = new Date('2026-11-11T12:00:00Z')
    expect(nextCronFire('0 9 * * *', 'Asia/Kathmandu', from)?.toISOString()).toBe(
      '2026-11-12T03:15:00.000Z',
    )
    expect(nextCronFire('30 2 * * *', 'Australia/Lord_Howe', from)?.toISOString()).toBe(
      '2026-11-11T15:30:00.000Z',
    )
  })
})

describe('validateTask', () => {
  it('accepts a valid interval task', () => {
    expect(() => validateTask({ name: 'heartbeat', intervalMinutes: 1 })).not.toThrow()
  })

  it('accepts a valid cron task', () => {
    expect(() =>
      validateTask({ name: 'daily', schedule: '0 9 * * *', timezone: 'America/New_York' }),
    ).not.toThrow()
  })

  it('rejects ambiguous configs', () => {
    expect(() =>
      validateTask({ name: 'bad', intervalMinutes: 5, schedule: '0 * * * *', timezone: 'UTC' }),
    ).toThrow(/cannot mix/)
  })

  it('rejects a missing schedule or interval', () => {
    expect(() => validateTask({ name: 'empty' })).toThrow(/either intervalMinutes or schedule/)
  })

  it('rejects a schedule without a timezone', () => {
    expect(() => validateTask({ name: 'tz-missing', schedule: '0 9 * * *' })).toThrow()
  })

  it('rejects a malformed expression at validation time', () => {
    expect(() => validateTask({ name: 'bad-cron', schedule: '* * * *', timezone: 'UTC' })).toThrow(
      /5 fields/,
    )
  })

  it('accepts namespaced task names', () => {
    for (const name of ['automations.tick', 'daily-report', 'sync_kingdee', 'OA:pull', 'Reindex2']) {
      expect(() => validateTask({ name, intervalMinutes: 1 }), name).not.toThrow()
    }
  })

  it('rejects names that are not a plain identifier', () => {
    for (const name of ['with space', 'a/b', 'tick?', 'x'.repeat(65), '']) {
      expect(() => validateTask({ name, intervalMinutes: 1 }), name).toThrow()
    }
  })

  it('still accepts every name the old lowercase-and-hyphen rule did', () => {
    for (const name of ['heartbeat', 'daily-report', '-leading', '0', 'a'.repeat(64)]) {
      expect(() => validateTask({ name, intervalMinutes: 1 }), name).not.toThrow()
    }
  })

  it('rejects out-of-range intervals', () => {
    expect(() => validateTask({ name: 'too-low', intervalMinutes: 0 })).toThrow()
    expect(() => validateTask({ name: 'too-high', intervalMinutes: 99999 })).toThrow()
  })
})

describe('validateTasks', () => {
  it('keeps every valid task and refuses each bad or duplicate one with its reason', () => {
    const { valid, refused } = validateTasks([
      { name: 'automations.tick', intervalMinutes: 1 },
      { name: 'bad-cron', schedule: '* * * *', timezone: 'UTC' },
      { name: 'daily', schedule: '0 9 * * *', timezone: 'Asia/Shanghai' },
      { name: 'daily', intervalMinutes: 5 },
      { name: 'with space', intervalMinutes: 1 },
    ])
    expect(valid.map((task) => task.name)).toEqual(['automations.tick', 'daily'])
    expect(refused.map((task) => task.name)).toEqual(['bad-cron', 'daily', 'with space'])
    expect(refused[0].error).toMatch(/5 fields/)
    expect(refused[1].error).toMatch(/more than once/)
  })
})
