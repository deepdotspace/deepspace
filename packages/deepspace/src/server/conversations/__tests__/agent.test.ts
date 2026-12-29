import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  ConversationAgent,
  type ConversationChannel,
  type ConversationEvent,
  type ConversationMessage,
  type ConversationOptions,
  type ConversationPlan,
  type ConversationTurn,
  type ConversationSendResult,
} from '..'

const start = Date.parse('2026-11-01T05:15:00Z')
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(start)
})
afterEach(() => vi.useRealTimers())

// Roll back thrown transactions, clone on both boundaries, and serialize only local I/O.
function memory() {
  let value: unknown
  let alarm: number | null = null
  let last = Promise.resolve()
  const storage = {
    get: async () => structuredClone(value),
    transaction<T>(fn: (tx: unknown) => Promise<T>) {
      const run = last.then(async () => {
        let saved = value,
          wake = alarm
        const result = await fn({
          get: async () => structuredClone(value),
          put: async (_k: string, data: unknown) => {
            saved = structuredClone(data)
          },
          getAlarm: async () => alarm,
          setAlarm: async (ms: number) => {
            wake = ms
          },
        })
        value = saved
        alarm = wake
        return result
      })
      last = run.then(
        () => {},
        () => {},
      )
      return run
    },
  } as unknown as DurableObjectStorage
  return { storage, wake: () => alarm }
}

const advance = (ms: number) => vi.setSystemTime(Date.now() + ms)
function inbound(id: number, text = 'Hello', service = 'iMessage'): ConversationMessage {
  return { direction: 'in', id, at: Date.now(), status: 'received', text, service }
}
function sent(id: number, text: string): ConversationMessage {
  return { direction: 'out', id, text, at: Date.now(), status: 'sent' }
}
const reply: ConversationPlan = { changes: [], reply: 'What changed?', handoff: false }

function fixture(overrides: Partial<ConversationOptions> = {}, speakers?: string[]) {
  const { storage, wake } = memory()
  const rows: ConversationMessage[] = []
  const send = vi.fn(async (text: string): Promise<ConversationSendResult> => {
    const id = 100 + rows.length
    rows.push(sent(id, text))
    return { status: 'accepted', id }
  })
  const channel: ConversationChannel = {
    identity: 'route',
    recipient: 'peer',
    speakers,
    ready: async () => 'ready',
    send,
    verify: async (request) => (await request.json()) as ConversationEvent,
    typing: vi.fn(async () => {}),
    receipt: async () => 'handoff',
    history: async (after) => {
      const messages = rows.filter((r) => r.id > after)
      return { messages, through: messages.at(-1)?.id ?? after, more: false }
    },
  }
  const plan = vi.fn(async (_turn: ConversationTurn) => reply)
  const options: ConversationOptions = {
    name: 'Alex',
    channel,
    plan,
    consent: { since: start - 5000 },
    objectives: [{ id: 'a', description: 'Parcel arrived' }],
    mode: 'automatic',
    ...overrides,
  }
  const reboot = () => new ConversationAgent(storage, options)
  const agent = reboot()
  const event = async (e: ConversationEvent) => {
    const response = await agent.webhook(
      new Request('https://example.org', { method: 'POST', body: JSON.stringify(e) }),
    )
    expect(response.status).toBe(204)
  }
  const say = (id: number, text?: string, service?: string) =>
    event({ type: 'message', message: inbound(id, text, service) })
  let started = false
  async function tick(after = 0) {
    if (!started && options.daily && options.consent) {
      await agent.start()
      started = true
    }
    advance(after)
    await agent.tick()
  }
  return { agent, channel, tick, plan, send, rows, event, say, wake, reboot, options }
}
const daily = { timeZone: 'America/New_York', hour: 1, minute: 10 }

const editors = { editors: ['lead'], assignees: ['reader', 'driver'] }
const roster = ['lead', 'reader', 'driver']
const request = 'Add the library card and the library book for the reader'
const additions = ['library card', 'library book'].map((description) => ({
  messageId: 9,
  quote: description,
  description,
  speaker: 'reader',
}))
const createPlan = { ...reply, additions, reply: 'Added both.' }
const groupMessage = (speaker = 'lead', id = 9, text = request) =>
  ({ type: 'message', message: { ...inbound(id, text), speaker } }) as const

it('previews the same handoff without consuming the batch, creating a draft, or persisting additions', async () => {
  const f = fixture({ intake: editors }, roster)
  await f.event(groupMessage())
  await expect(f.agent.previewHandoff([9])).rejects.toThrow()
  f.plan.mockResolvedValueOnce({ reply: null, handoff: true, changes: [] })
  await f.tick(8000)
  const before = await f.agent.status()
  await expect(f.agent.previewHandoff([8])).rejects.toThrow()
  f.plan.mockResolvedValueOnce(createPlan)
  await expect(f.agent.previewHandoff([9])).resolves.toEqual(createPlan)
  expect(await f.reboot().status()).toEqual(before)
  f.plan.mockImplementationOnce(async () => {
    await f.event(groupMessage('driver', 10, 'Wait'))
    return createPlan
  })
  await expect(f.agent.previewHandoff([9])).rejects.toThrow()
  expect(f.send).not.toHaveBeenCalled()
})

it('persists two tasks and one draft together, survives reboot, and tracks each separately', async () => {
  const f = fixture({ intake: editors, daily }, roster)
  await f.agent.recordEvidence('a', { at: start, status: 'done', quote: 'confirmed' })
  f.plan.mockResolvedValueOnce(createPlan)
  const event = groupMessage()
  await f.event(event)
  await f.event(event)
  await f.tick(8000)
  const after = await f.reboot().status()
  expect(f.plan.mock.calls[0][0].intake).toEqual({
    messageIds: [9],
    assignees: ['reader', 'driver'],
    capacity: 8,
  })
  expect(after.additions?.map((t) => [t.description, t.speakers, t.requestedBy])).toEqual([
    ['library card', ['reader'], 'lead'],
    ['library book', ['reader'], 'lead'],
  ])
  expect(after.draft?.text).toBe('Added both.')
  await f.event(event)
  await f.tick(14000)
  expect(f.send).toHaveBeenCalledExactlyOnceWith('Added both.')
  const [card, book] = after.additions!
  await f.event(groupMessage('reader', 110, 'Collected card'))
  f.plan.mockResolvedValueOnce({
    reply: null,
    handoff: false,
    changes: [{ objective: card.id, status: 'done', messageId: 110, quote: 'Collected card' }],
  })
  await f.tick(8000)
  expect((await f.agent.status()).evidence[card.id]?.speaker).toBe('reader')
  expect(f.plan.mock.calls.at(-1)![0].intake).toBeUndefined()
  // Local 01:15 the day after the fall-back transition is 25 hours later.
  await f.tick(25 * 3600000)
  expect(f.plan.mock.calls.at(-1)![0].reason).toBe('daily')
  expect(f.plan.mock.calls.at(-1)![0].objectives).toContainEqual(book)
  await f.reboot().recordEvidence(book.id, { at: Date.now(), status: 'done', quote: 'recorded' })
  await f.tick(86400000)
  expect(f.plan).toHaveBeenCalledTimes(3)
})

it.each([
  'disabled',
  'wrong editor',
  'wrong assignee',
  'wrong message',
  'invented quote',
  'handoff',
  'unconfirmed',
  'capacity',
])('rejects %s atomically', async (reason) => {
  const f = fixture(
    {
      intake: reason === 'disabled' ? undefined : editors,
      ...(reason === 'capacity'
        ? {
            objectives: Array.from({ length: 31 }, (_, i) => ({
              id: 'o' + i,
              description: 'existing ' + i,
            })),
          }
        : {}),
    },
    roster,
  )
  await f.event(groupMessage(reason === 'wrong editor' ? 'reader' : 'lead'))
  const proposal = structuredClone(createPlan)
  if (reason === 'wrong assignee') proposal.additions[1].speaker = 'lead'
  if (reason === 'wrong message') proposal.additions[1].messageId = 111
  if (reason === 'invented quote') proposal.additions[1].quote = 'invented'
  if (reason === 'handoff') proposal.handoff = true
  f.plan.mockResolvedValue({ ...proposal, reply: reason === 'unconfirmed' ? null : proposal.reply })
  await f.tick(8000)
  await f.tick(14000)
  const status = await f.agent.status()
  expect(status.additions).toBeUndefined()
  expect(status.pending).toEqual([9])
  expect(status.issue).toBe('model')
  expect(f.send).not.toHaveBeenCalled()
})

it('only offers direct intake to an opted-in single contact and resets on renewal', async () => {
  expect(() => fixture({ intake: 'recipient' }, roster)).toThrow()
  expect(() => fixture({ intake: editors })).toThrow()
  const f = fixture({ intake: 'recipient', mode: 'review' })
  await f.say(9, request)
  f.plan.mockResolvedValueOnce({
    ...createPlan,
    additions: [{ messageId: 9, quote: 'library book', description: 'Library book' }],
  })
  await f.tick(8000)
  const first = await f.agent.status()
  expect(first.additions).toHaveLength(1)
  expect(first.draft?.approved).toBe(false)
  f.options.intake = undefined
  expect((await f.reboot().status()).additions).toEqual(first.additions)
  f.options.consent = { since: Date.now() }
  expect((await f.reboot().status()).additions).toBeUndefined()
  expect(f.send).not.toHaveBeenCalled()
})

it('ignores stale plans after a pause and does not repropose an accepted message during composition', async () => {
  const f = fixture({ intake: editors }, roster)
  f.plan.mockImplementationOnce(async () => {
    await f.agent.pause()
    return createPlan
  })
  await f.event(groupMessage())
  await f.tick(8000)
  expect((await f.agent.status()).additions).toBeUndefined()
  await f.agent.resume()
  f.plan.mockResolvedValueOnce(createPlan)
  await f.tick()
  await f.event(groupMessage('lead', 10, 'Also add the library book'))
  f.plan.mockResolvedValueOnce({
    ...reply,
    additions: [
      { messageId: 10, speaker: 'reader', quote: 'library book', description: 'Library Book!' },
    ],
  })
  await f.tick(8000)
  expect(f.plan.mock.calls.at(-1)![0].intake?.messageIds).toEqual([10])
  expect((await f.agent.status()).additions).toHaveLength(2)
  await f.event({ type: 'stop' })
  await f.tick(15000)
  expect(f.send).not.toHaveBeenCalled()
})

it('commits the inbox and wake-up before ACK, batches shuffled rows and survives restart', async () => {
  const f = fixture()
  await Promise.all([f.say(3), f.say(1), f.say(2), f.say(2)])
  expect(f.wake()).toBe(start + 100)
  await f.tick(7999)
  expect(f.plan).not.toHaveBeenCalled()
  advance(1)
  await Promise.all([f.agent.tick(), f.reboot().tick()])
  expect(f.plan).toHaveBeenCalledTimes(1)
  expect(f.plan.mock.calls[0][0].messages.map((m) => m.id)).toEqual([1, 2, 3])
  await f.say(1)
  await f.tick(4000)
  expect(f.send).toHaveBeenCalledTimes(1)
  await f.tick()
  expect((await f.agent.status()).lastDelivery?.status).toBe('handoff')
  f.channel.receipt = async () => 'read'
  await f.tick()
  expect((await f.agent.status()).lastDelivery?.status).toBe('read')
})

it('observes the local window once across a repeated hour, restart and overlapping alarms', async () => {
  const f = fixture({ daily })
  await f.agent.start()
  expect(f.wake()).toBe(start + 1)
  await Promise.all([f.agent.tick(), f.reboot().tick()])
  await f.tick(3600000)
  expect(f.send).toHaveBeenCalledTimes(1)
  await f.tick(86400000)
  expect(f.send).toHaveBeenCalledTimes(2)
})

it('requires exact approval, rechecks history and forgets a superseded draft', async () => {
  const f = fixture({ daily, mode: undefined })
  await f.tick()
  const d = (await f.agent.status()).draft!
  expect(f.send).not.toHaveBeenCalled()
  await expect(f.agent.approve(d.id, 'other', d.text)).rejects.toThrow()
  await expect(f.agent.approve(d.id, d.recipient, 'changed')).rejects.toThrow()
  await f.agent.approve(d.id, d.recipient, d.text)
  await expect(f.agent.approve(d.id, d.recipient, d.text)).rejects.toThrow()
  f.rows.push(inbound(1))
  await f.tick(1)
  expect((await f.agent.status()).draft).toBeUndefined()
  await f.tick(8000)
  const updated = (await f.agent.status()).draft!
  expect(updated.approved).toBe(false)
  await f.agent.approve(updated.id, updated.recipient, updated.text)
  await f.tick()
  await f.tick(4000)
  expect(f.send).toHaveBeenCalledExactlyOnceWith(updated.text)
})

it('refuses an expired approval or cross-conversation storage reuse', async () => {
  const f = fixture({ daily, mode: 'review' })
  await f.tick()
  const d = (await f.agent.status()).draft!
  advance(3600000)
  await expect(f.agent.approve(d.id, d.recipient, d.text)).rejects.toThrow()
  f.options.channel = { ...f.channel, identity: 'other' }
  await expect(f.reboot().status()).rejects.toThrow()
})

it.each(['STOP', 'Please stop. Thanks', 'Wrong number, sorry', 'do not text me', 'opt-out'])(
  'honors %s even while composing',
  async (text) => {
    const f = fixture()
    await f.say(1)
    await f.tick(8000)
    expect(f.channel.typing).toHaveBeenCalledWith(true)
    await f.say(2, text)
    expect(f.channel.typing).toHaveBeenLastCalledWith(false)
    await f.say(3, 'START')
    await f.tick(12000)
    await expect(f.agent.resume()).rejects.toThrow()
    expect((await f.agent.status()).stopped).toBe(true)
    expect(f.send).not.toHaveBeenCalled()
  },
)

it('yields to typing, ignores stale starts, times out a missing stop and keeps a prepared reply', async () => {
  const f = fixture()
  await f.say(1)
  await f.tick(8000)
  await f.event({ type: 'typing', active: true, at: Date.now() })
  await f.tick(55000)
  expect(f.send).not.toHaveBeenCalled()
  await f.event({ type: 'typing', active: true, at: start })
  await f.tick(5100)
  expect(f.send).toHaveBeenCalledTimes(1)
  expect(f.plan).toHaveBeenCalledTimes(1)
})

it('never shows iMessage dots on SMS, and a correction during composition wins', async () => {
  const f = fixture()
  await f.say(1, 'yes', 'SMS')
  await f.tick(8000)
  expect(f.channel.typing).not.toHaveBeenCalled()
  await f.say(2, 'actually no', 'SMS')
  await f.tick(4000)
  expect(f.send).not.toHaveBeenCalled()
  await f.tick(4000)
  expect(f.plan.mock.calls.at(-1)![0].messages.at(-1)?.text).toBe('actually no')
})

it('discards a superseded generation and rejects STOP inside final line check', async () => {
  const f = fixture()
  f.plan.mockImplementationOnce(async () => {
    await f.say(2, 'correction')
    return reply
  })
  await f.say(1)
  await f.tick(8000)
  expect((await f.agent.status()).draft).toBeUndefined()
  await f.tick(8000)
  let checks = 0
  f.channel.ready = async () => {
    if (++checks === 2) await f.event({ type: 'stop' })
    return 'ready'
  }
  await f.tick(4000)
  expect(f.send).not.toHaveBeenCalled()
})

it('records quoted inbound progress and a later correction, without chasing completed items', async () => {
  const f = fixture({ daily })
  f.plan.mockResolvedValueOnce({
    changes: [{ objective: 'a', quote: 'arrived', messageId: 1, status: 'done' }],
    reply: null,
    handoff: false,
  })
  await f.say(1, 'it arrived')
  await f.tick(8000)
  expect((await f.agent.status()).evidence.a.status).toBe('done')
  await f.tick(25 * 3600000)
  expect(f.plan).toHaveBeenCalledTimes(1)
  f.plan.mockResolvedValueOnce({
    changes: [{ objective: 'a', quote: 'wrong parcel', messageId: 2, status: 'open' }],
    reply: null,
    handoff: false,
  })
  await f.say(2, 'wrong parcel')
  await f.tick(8000)
  expect((await f.agent.status()).evidence.a.status).toBe('open')
})

it('never uses an invented quote or unknown task, or sends a fallback after two failures', async () => {
  const f = fixture()
  f.plan.mockResolvedValue({
    changes: [{ objective: 'a', quote: 'arrived', messageId: 1, status: 'done' }],
    reply: 'Thanks',
    handoff: false,
  })
  await f.say(1)
  await f.tick(8000)
  await f.tick(10000)
  await f.tick(10000)
  expect(f.plan).toHaveBeenCalledTimes(2)
  expect((await f.agent.status()).evidence).toEqual({})
  expect(f.send).not.toHaveBeenCalled()
  f.plan.mockResolvedValue(reply)
  await f.say(2)
  await f.tick(8000)
  expect(f.plan).toHaveBeenCalledTimes(3)
})

it('keeps crossed messages when the send has a higher ID and the webhook is missing', async () => {
  const f = fixture({ daily })
  f.send.mockImplementationOnce(async (text) => {
    f.rows.push(inbound(2), sent(3, text))
    return { status: 'accepted', id: 3 }
  })
  await f.tick()
  await f.tick(10)
  await f.say(2)
  await f.tick(8000)
  expect(f.plan.mock.calls[1][0].pending).toEqual([2])
  expect(f.plan.mock.calls[1][0].messages.map((m) => m.id)).toEqual([2, 3])
  expect(f.send).toHaveBeenCalledTimes(1)
})

it('does not replay a timeout after restart and recovers only a matching reserved send', async () => {
  const f = fixture({ daily })
  f.send.mockRejectedValueOnce(Error('timeout'))
  await f.tick()
  await f.reboot().tick()
  expect((await f.agent.status()).issue).toBe('uncertain')
  f.rows.push(sent(9, reply.reply!))
  await f.tick(1000)
  expect((await f.agent.status()).lastDelivery).toMatchObject({ id: 9, status: 'handoff' })
  expect(f.send).toHaveBeenCalledTimes(1)
})

it.each([true, false])(
  'at most one proven transient reply retry, no fallback replay (proof %s)',
  async (proof) => {
    const f = fixture()
    f.channel.receipt = async () => (proof ? 'failed' : 'handoff')
    f.send.mockImplementation(async (text) => {
      const id = 10 + f.rows.length
      f.rows.push({ ...sent(id, text), status: 'failed', noHandoff: true })
      return { status: 'failed', id, transient: true }
    })
    await f.say(1)
    await f.tick(8000)
    await f.tick(4000)
    await f.tick(2000)
    await f.tick(2000)
    expect(f.send).toHaveBeenCalledTimes(proof ? 2 : 1)
    expect(f.plan).toHaveBeenCalledTimes(1)
    expect((await f.agent.status()).lastDelivery?.status).toBe('failed')
  },
)

it('blocks unconsented, expired and paused sessions, and defers to a human outbound', async () => {
  for (const consent of [null, { since: start - 5000, until: start }]) {
    const f = fixture({ daily, consent })
    await f.say(1)
    await expect(f.agent.start()).rejects.toThrow('Enrollment required')
    advance(10000)
    await f.agent.tick()
    expect(f.plan).not.toHaveBeenCalled()
  }
  const f = fixture({ daily })
  await f.agent.pause()
  await f.tick()
  await f.agent.resume()
  f.rows.push(sent(12, 'I will take it from here'))
  await f.tick()
  expect(f.plan).not.toHaveBeenCalled()
  expect((await f.agent.status()).issue).toBe('intervention')
})

it('fails closed during a provider outage and resumes from the durable inbox', async () => {
  const f = fixture()
  await f.say(1)
  f.channel.ready = async () => {
    throw Error('offline')
  }
  await f.tick(8000)
  expect(f.plan).not.toHaveBeenCalled()
  f.channel.ready = async () => 'ready'
  await f.tick()
  expect(f.plan).toHaveBeenCalledTimes(1)
})

it('cancels a pending daily reminder after a trusted outside update', async () => {
  const f = fixture({ daily, mode: 'review' })
  await f.tick()
  await f.agent.recordEvidence('a', { status: 'done', at: start, quote: 'Confirmed by owner' })
  await f.tick()
  expect((await f.agent.status()).draft).toBeUndefined()
  expect(f.plan).toHaveBeenCalledTimes(1)
})

it('supports future enrollment after a compact pre-enrollment callback and preserves STOP across configuration changes', async () => {
  const f = fixture({ consent: null, daily })
  await f.say(1)
  f.options.consent = { since: start + 1000 }
  await f.reboot().start()
  expect(f.wake()).toBe(start + 1000)
  f.rows.push(inbound(2, 'STOP'))
  advance(1000)
  const enrolled = f.reboot()
  await enrolled.tick()
  expect(f.send).toHaveBeenCalledTimes(1)
  await f.event({ type: 'stop' })
  f.options.consent = { since: start + 2000 }
  await expect(f.reboot().start()).rejects.toThrow()
  expect((await f.agent.status()).stopped).toBe(true)
})
it('retains the question through a new owner fact while awaiting approval', async () => {
  const f = fixture({ mode: 'review' })
  await f.say(7, 'Where do I go?')
  await f.tick(8000)
  const original = (await f.agent.status()).draft!
  await f.agent.recordEvidence('a', { at: Date.now(), status: 'done', quote: 'Collected.' })
  await f.tick()
  expect(f.plan.mock.calls[1][0].pending).toEqual([7])
  expect((await f.agent.status()).draft?.id).not.toBe(original.id)
})
it('preserves original evidence across two planner failures and a later message', async () => {
  const f = fixture()
  f.plan.mockRejectedValueOnce(Error()).mockRejectedValueOnce(Error())
  await f.say(1, 'collected')
  await f.tick(8000)
  await f.tick(10000)
  await f.tick(10000)
  expect(f.plan).toHaveBeenCalledTimes(2)
  await f.say(2, 'yesterday')
  await f.tick(8000)
  expect(f.plan.mock.calls[2][0].pending).toEqual([1, 2])
})
it('keeps overflow behind the history cursor and allows exact human drain', async () => {
  const f = fixture()
  for (let i = 1; i <= 41; i++) f.rows.push(inbound(i))
  await f.tick()
  const status = await f.agent.status()
  expect(status.issue).toBe('limit')
  expect(status.pending.length).toBe(40)
  await expect(f.agent.acknowledge([1])).rejects.toThrow()
  await f.agent.acknowledge(status.pending)
  await f.agent.resume()
  await f.tick()
  expect((await f.agent.status()).pending).toEqual([41])
})
it('looks for STOP before slicing a full page', async () => {
  const f = fixture()
  for (let i = 1; i <= 41; i++) f.rows.push(inbound(i))
  f.rows.push(inbound(42, 'Stop'))
  await f.tick()
  expect((await f.agent.status()).stopped).toBe(true)
})
it('closes an unknown reservation only by its ID, without replaying the previous send', async () => {
  const f = fixture({ daily })
  f.send.mockRejectedValueOnce(Error('offline'))
  await f.tick()
  await f.say(3, 'hello?')
  await f.tick(8000)
  const held = (await f.agent.status()).held!
  await expect(f.agent.closeHeld('wrong')).rejects.toThrow()
  await f.agent.closeHeld(held.id)
  await f.tick()
  expect(f.plan.mock.calls[1][0].pending).toEqual([3])
  expect(f.send).toHaveBeenCalledTimes(1)
})
it('accepts a fresh inbound after a refused send and suppresses further unanswered bursts', async () => {
  const f = fixture({ daily })
  f.send.mockResolvedValueOnce({ status: 'refused', awaitingReply: true })
  await f.tick()
  await f.tick(25 * 3600000)
  expect(f.plan).toHaveBeenCalledTimes(1)
  await f.say(1)
  await f.tick(8000)
  expect(f.plan).toHaveBeenCalledTimes(2)
})
it('excludes failed outbound from the exchange shown to the next plan', async () => {
  const f = fixture({ daily })
  await f.tick()
  f.channel.receipt = async () => 'failed'
  f.rows.push(inbound(101, 'hi'))
  await f.tick()
  await f.tick(8000)
  expect(f.plan.mock.calls[1][0].messages.map((row) => row.id)).toEqual([101])
})
it('expires daily drafts across a spring forward and permits overnight daily windows', async () => {
  vi.setSystemTime(Date.parse('2027-03-14T06:45:00Z'))
  const f = fixture({ daily: { ...daily, minute: 45 }, mode: 'review' })
  await f.tick()
  const d = (await f.agent.status()).draft!
  await f.agent.approve(d.id, d.recipient, d.text)
  await f.tick(30 * 60000)
  expect(f.send).not.toHaveBeenCalled()
  vi.setSystemTime(Date.parse('2027-03-15T04:12:00Z'))
  const g = fixture({ daily: { ...daily, hour: 23, minute: 30 } })
  await g.tick()
  expect(g.send).toHaveBeenCalledTimes(1)
})

it('binds approval to the original route when options are reused', async () => {
  const f = fixture({ mode: 'review', daily })
  await f.tick()
  const d = (await f.agent.status()).draft!
  const other = vi.fn(async () => ({ status: 'accepted' as const, id: 987 }))
  f.options.channel = { ...f.channel, recipient: 'other', identity: 'other', send: other }
  await f.agent.approve(d.id, d.recipient, d.text)
  await f.tick()
  expect(other).not.toHaveBeenCalled()
  expect(f.send).toHaveBeenCalledExactlyOnceWith(d.text)
})
it('keeps owner facts across first enrollment and descriptive changes', async () => {
  const f = fixture({ consent: null, daily })
  await f.agent.recordEvidence('a', { at: start, status: 'done', quote: 'Confirmed pickup' })
  f.options.consent = { since: start }
  f.options.objectives = [{ id: 'a', description: 'Parcel collected' }]
  const enrolled = f.reboot()
  await enrolled.start()
  await enrolled.tick()
  expect((await enrolled.status()).evidence.a.status).toBe('done')
  expect(f.send).not.toHaveBeenCalled()
})
it('preserves expired unanswered questions for review without generation loops', async () => {
  const f = fixture({ mode: 'review' })
  await f.say(1)
  await f.tick(8000)
  await f.tick(3600001)
  await f.tick(10000)
  expect(await f.agent.status()).toMatchObject({ pending: [1], paused: true, issue: 'expired' })
  expect(f.plan).toHaveBeenCalledTimes(1)
  await f.agent.resume()
  await f.tick()
  expect(f.plan).toHaveBeenCalledTimes(2)
})
it('preserves a sent question even before history catches up, with confirmation time for crossed replies', async () => {
  const f = fixture({ daily })
  f.send.mockResolvedValueOnce({ status: 'accepted', id: 2 })
  await f.tick()
  advance(10)
  await f.say(3, 'Yes')
  f.channel.receipt = async () => ({ status: 'delivered', at: start + 5000 })
  await f.tick(8000)
  expect(f.plan.mock.calls[1][0].messages[0]).toMatchObject({
    id: 2,
    text: reply.reply,
    confirmedAt: start + 5000,
  })
})
it('holds even fresh automatic replies for approval while an uncertain dispatch is unresolved', async () => {
  const f = fixture({ daily })
  f.send.mockRejectedValueOnce(Error('offline'))
  await f.tick()
  await f.say(1, 'Did you get that?')
  await f.tick(121000)
  const { draft, held } = await f.agent.status()
  expect(draft?.approved).toBe(false)
  await expect(f.agent.approve(draft!.id, 'peer', draft!.text)).rejects.toThrow()
  await f.agent.closeHeld(held!.id)
  await f.tick()
  expect(f.send).toHaveBeenCalledTimes(1)
})
it('blocks a signed takeover during final history and accepts an own echo during and after dispatch', async () => {
  const f = fixture({ daily })
  let count = 0
  f.channel.history = async () => {
    if (++count === 2) await f.event({ type: 'outbound', message: sent(10, 'taking over') })
    return { messages: [], through: 0, more: false }
  }
  await f.tick()
  expect(f.send).not.toHaveBeenCalled()
  expect((await f.agent.status()).paused).toBe(true)
  const g = fixture({ daily })
  g.send.mockImplementationOnce(async (text) => {
    await g.event({ type: 'outbound', message: sent(12, text) })
    return { status: 'accepted', id: 12 }
  })
  await g.tick()
  await g.event({ type: 'outbound', message: sent(12, reply.reply!) })
  expect((await g.agent.status()).paused).toBe(false)
  expect((await g.agent.status()).messages).toHaveLength(1)
})
it('does not add a second daily send when a reply crosses into the local window', async () => {
  const f = fixture({ daily: { ...daily, minute: 16 } })
  await f.say(1)
  await f.tick(59000)
  await f.tick(4000)
  await f.tick(2000)
  expect(f.send).toHaveBeenCalledTimes(1)
})

it('arms daily outreach explicitly and disarms it across consent changes', async () => {
  const f = fixture({
    daily,
    objectives: [
      { id: 'a', description: 'a' },
      { id: 'b', description: 'b' },
    ],
  })
  await f.event({ type: 'typing', active: false, at: start })
  await f.agent.recordEvidence('a', { at: start, status: 'done', quote: 'collected' })
  advance(1000)
  await f.agent.tick()
  expect(f.plan).not.toHaveBeenCalled()
  await f.agent.start()
  await f.agent.tick()
  expect(f.send).toHaveBeenCalledTimes(1)
  f.options.consent = { since: Date.now() + 100 }
  advance(25 * 3600000)
  const renewed = f.reboot()
  await renewed.tick()
  expect((await renewed.status()).dailyArmed).toBe(false)
  expect(f.send).toHaveBeenCalledTimes(1)
})

it('holds stale inbound work after downtime, leaving newer messages available', async () => {
  const f = fixture()
  await f.say(1)
  advance(48 * 3600000)
  await f.say(2)
  await f.tick(8000)
  expect(await f.agent.status()).toMatchObject({ issue: 'expired', paused: true, pending: [1, 2] })
  expect(f.plan).not.toHaveBeenCalled()
  await f.agent.acknowledge([1])
  await f.agent.resume()
  await f.tick()
  expect(f.plan.mock.calls[0][0].pending).toEqual([2])
})

it('quarantines clock-skewed history without losing unseen work', async () => {
  const f = fixture()
  f.rows.push({ ...inbound(1), at: Date.now() + 61000 })
  await f.tick()
  expect(await f.agent.status()).toMatchObject({ paused: true, issue: 'clock', pending: [1] })
  await f.tick(75000)
  expect(f.plan).not.toHaveBeenCalled()
  await f.agent.resume()
  await f.tick()
  expect(f.plan.mock.calls[0][0].pending).toEqual([1])
})

it('holds an ambiguous send despite a matching failed history row after restart', async () => {
  const f = fixture({ daily })
  f.send.mockRejectedValueOnce(Error('timeout'))
  await f.tick()
  f.rows.push({ ...sent(10, reply.reply!), status: 'failed', noHandoff: true })
  await f.reboot().tick()
  expect((await f.agent.status()).held).toBeDefined()
  await f.tick(25 * 3600000)
  expect(f.send).toHaveBeenCalledTimes(1)
})

it('fences an in-flight plan when a lost send is reconciled by a late echo', async () => {
  const f = fixture({ daily })
  f.send.mockRejectedValueOnce(Error('timeout'))
  await f.tick()
  await f.say(1, 'Are you there?')
  f.plan.mockImplementationOnce(async () => {
    await f.event({ type: 'outbound', message: sent(2, reply.reply!) })
    return reply
  })
  await f.tick(121000)
  expect((await f.agent.status()).draft).toBeUndefined()
  expect((await f.agent.status()).pending).toEqual([1])
  await f.tick()
  expect(f.plan.mock.calls.at(-1)![0].messages.map((m) => m.id)).toEqual([1, 2])
})

it('does not consume a question on a definite refusal and forces review on recovery', async () => {
  const f = fixture()
  f.send.mockResolvedValueOnce({ status: 'refused', awaitingReply: false })
  await f.say(1)
  await f.tick(8000)
  await f.tick(4000)
  expect(await f.agent.status()).toMatchObject({ pending: [1], paused: true, issue: 'refused' })
  await f.agent.resume()
  await f.tick()
  expect((await f.agent.status()).draft?.approved).toBe(false)
  expect(f.send).toHaveBeenCalledTimes(1)
})

it('never reuses an exact approval on a proven transient failure', async () => {
  const f = fixture({ mode: 'review' })
  f.channel.receipt = async () => 'failed'
  f.send.mockImplementationOnce(async (text) => {
    f.rows.push({ ...sent(2, text), status: 'failed', noHandoff: true })
    return { status: 'failed', id: 2, transient: true }
  })
  await f.say(1)
  await f.tick(8000)
  const d = (await f.agent.status()).draft!
  await f.agent.approve(d.id, d.recipient, d.text)
  await f.tick()
  await f.tick(4000)
  await f.tick(2000)
  const next = (await f.agent.status()).draft!
  expect(next.approved).toBe(false)
  expect(next.id).not.toBe(d.id)
  expect(f.send).toHaveBeenCalledTimes(1)
  await f.agent.approve(next.id, next.recipient, next.text)
  await f.tick()
  expect(f.send).toHaveBeenCalledTimes(2)
})

it('keeps watching the first text after the next send and retains the earliest delivery time', async () => {
  const f = fixture({ daily })
  await f.tick()
  await f.say(99, 'B')
  await f.tick(8000)
  await f.tick(4000)
  expect(f.send).toHaveBeenCalledTimes(2)
  const now = Date.now()
  f.channel.receipts = async (rows) => {
    expect(rows.map((m) => m.id)).toEqual([100, 101])
    return new Map<number, import('..').ConversationDelivery>([
      [100, 'failed'],
      [101, { status: 'delivered', at: now }],
    ])
  }
  await f.say(102, 'C')
  await f.tick(8000)
  const messages = f.plan.mock.calls.at(-1)![0].messages
  expect(messages.some((m) => m.direction === 'out' && m.id === 100)).toBe(false)
  await f.event({
    type: 'outbound',
    message: { ...sent(101, reply.reply!), delivery: 'read', confirmedAt: Date.now() },
  })
  expect(
    (await f.agent.status()).messages.find((m) => m.direction === 'out' && m.id === 101),
  ).toMatchObject({ delivery: 'read', confirmedAt: now })
})

it('imports the morning update before one reviewed check-in, then reviews an evening reply', async () => {
  vi.setSystemTime(Date.parse('2026-12-30T14:30:00Z'))
  const f = fixture({
    mode: 'review',
    daily: { timeZone: 'America/New_York', hour: 10, windowMinutes: 120 },
    objectives: [
      { id: 'a', description: 'First parcel' },
      { id: 'b', description: 'Second parcel' },
    ],
  })
  await f.agent.start()
  await f.agent.recordEvidence('a', { at: Date.now(), status: 'done', quote: 'Already collected.' })
  await f.agent.tick()
  expect(f.plan).not.toHaveBeenCalled()
  await f.tick(40 * 60000)
  expect(f.plan.mock.calls[0][0].evidence.a.status).toBe('done')
  const draft = (await f.agent.status()).draft!
  expect(draft.expiresAt).toBe(Date.parse('2026-12-30T17:00:00Z'))
  expect(f.send).not.toHaveBeenCalled()
  await f.agent.approve(draft.id, draft.recipient, draft.text)
  await f.tick()
  await f.tick(600000)
  expect(f.send).toHaveBeenCalledTimes(1)
  advance(8 * 3600000)
  await f.say(110, 'Second parcel delayed')
  await f.tick(8000)
  expect((await f.agent.status()).draft).toMatchObject({ reason: 'reply', approved: false })
  expect(f.send).toHaveBeenCalledTimes(1)
})

it('never moves confirmation later on a read or accepts a timestamp before the send', async () => {
  const f = fixture({ daily })
  await f.tick()
  f.channel.receipt = async () => ({ status: 'delivered', at: start - 1 })
  await f.tick(1000)
  expect((await f.agent.status()).messages[0].confirmedAt).toBeUndefined()
  f.channel.receipt = async () => ({ status: 'delivered', at: start + 2000 })
  await f.tick(1000)
  f.channel.receipt = async () => ({ status: 'read', at: start + 7000 })
  await f.tick(5000)
  expect((await f.agent.status()).messages[0]).toMatchObject({
    delivery: 'read',
    confirmedAt: start + 2000,
  })
})

it('requires exact approval for owner-authored texts on unscheduled automatic channels', async () => {
  const f = fixture({ objectives: [] })
  const first = await f.agent.prepareText('Can you meet at noon?')
  expect(first).toMatchObject({ reason: 'outreach', approved: false })
  await f.tick()
  expect(f.send).not.toHaveBeenCalled()
  await expect(f.agent.prepareText('Different')).rejects.toThrow()
  await expect(f.agent.approve(first.id, 'another', first.text)).rejects.toThrow()
  await expect(f.agent.approve(first.id, 'peer', first.text + '!')).rejects.toThrow()
  await f.reboot().approve(first.id, 'peer', first.text)
  await Promise.all([f.agent.tick(), f.reboot().tick()])
  expect(f.send).toHaveBeenCalledExactlyOnceWith(first.text)
  await expect(f.agent.approve(first.id, 'peer', first.text)).rejects.toThrow()
  expect(f.plan).not.toHaveBeenCalled()
})

it('invalidates an outreach draft on intervening messages, expiry or a changed decision', async () => {
  for (const change of ['inbox', 'expiry', 'pause', 'stop'] as const) {
    const f = fixture({ mode: 'review' })
    const draft = await f.agent.prepareText('Hello')
    await f.agent.approve(draft.id, 'peer', draft.text)
    if (change === 'inbox') f.rows.push(inbound(13))
    if (change === 'expiry') advance(3600000)
    if (change === 'pause') await f.agent.pause()
    if (change === 'stop') await f.event({ type: 'stop' })
    await f.tick()
    expect(f.send).not.toHaveBeenCalled()
    expect((await f.agent.status()).draft?.id).not.toBe(draft.id)
    if (change !== 'expiry') await expect(f.agent.prepareText('Hello')).rejects.toThrow()
  }
  await expect(fixture({ consent: null }).agent.prepareText('Hello')).rejects.toThrow()
  await expect(fixture().agent.prepareText(' ')).rejects.toThrow()
})

it('never replays a held one-off or a confirmed transient opener failure', async () => {
  for (const lost of [false, true]) {
    const f = fixture()
    if (lost) f.send.mockRejectedValueOnce(Error('timeout'))
    else f.send.mockResolvedValueOnce({ status: 'failed', id: 1, transient: true })
    const d = await f.agent.prepareText('One-time request')
    await f.agent.approve(d.id, 'peer', d.text)
    await f.tick()
    advance(64000)
    await f.reboot().tick()
    expect(f.send).toHaveBeenCalledTimes(1)
    await expect(f.agent.prepareText('Another')).rejects.toThrow()
    if (lost) await f.agent.closeHeld(d.id)
    else await f.agent.resume()
    const newDraft = await f.agent.prepareText('An unrelated new request')
    expect(newDraft.id).not.toBe(d.id)
    expect(newDraft.approved).toBe(false)
    await expect(f.agent.approve(d.id, 'peer', d.text)).rejects.toThrow()
    await f.tick()
    expect(f.send).toHaveBeenCalledTimes(1)
  }
})

it('keeps a reviewed exact follow-up when an earlier receipt gains a confirmation time', async () => {
  const f = fixture()
  const first = await f.agent.prepareText('First')
  await f.agent.approve(first.id, 'peer', first.text)
  await f.tick()
  advance(5000)
  const next = await f.agent.prepareText('Second')
  await f.agent.approve(next.id, 'peer', next.text)
  f.channel.receipt = async () => ({ status: 'delivered', at: start + 1000 })
  await f.tick()
  expect(f.send.mock.calls).toEqual([['First'], ['Second']])
})

it('rejects late work from an expired instance after the same route is renewed', async () => {
  const f = fixture({ consent: { since: start - 100, until: start + 1 }, daily })
  await f.agent.start()
  advance(1000)
  f.options.consent = { since: Date.now() }
  const renewed = f.reboot()
  await renewed.start()
  const post = (agent: ConversationAgent, id: number) =>
    agent.webhook(
      new Request('https://example.org', {
        method: 'POST',
        body: JSON.stringify({ type: 'message', message: inbound(id) }),
      }),
    )
  expect((await post(renewed, 1)).status).toBe(204)
  expect((await post(f.agent, 2)).status).toBe(503)
  await expect(f.agent.tick()).rejects.toThrow('Stale')
  expect(await renewed.status()).toMatchObject({ pending: [1], dailyArmed: true })
})

it('protects active work from stale pre-consent events while accepting late STOP on that route', async () => {
  for (const old of [null, { since: start - 10, until: start }]) {
    const f = fixture({ consent: old, daily, mode: 'review' })
    f.options.consent = { since: start }
    const active = f.reboot()
    await active.start()
    const draft = await active.prepareText('Exact')
    await active.approve(draft.id, 'peer', draft.text)
    const post = async (event: ConversationEvent) =>
      f.agent.webhook(
        new Request('https://example.org', { method: 'POST', body: JSON.stringify(event) }),
      )
    expect((await post({ type: 'typing', active: true, at: start })).status).toBe(503)
    expect(await active.status()).toMatchObject({
      dailyArmed: true,
      draft: { id: draft.id, approved: true },
    })
    expect((await post({ type: 'message', message: inbound(15, 'Please stop!') })).status).toBe(204)
    await active.tick()
    expect((await active.status()).stopped).toBe(true)
    expect(f.send).not.toHaveBeenCalled()
  }
})

it('does not import completion of another task reusing the same objective ID at renewal', async () => {
  const f = fixture({ daily })
  await f.agent.recordEvidence('a', { at: start, status: 'done', quote: 'First parcel' })
  advance(100)
  f.options.consent = { since: Date.now() }
  f.options.objectives = [{ id: 'a', description: 'Another parcel' }]
  const next = f.reboot()
  await next.start()
  await next.tick()
  expect(f.plan.mock.calls[0][0].evidence).toEqual({})
})

it('keeps a handoff batch available for explicit human acknowledgment', async () => {
  const f = fixture()
  f.plan.mockResolvedValueOnce({ reply: null, handoff: true, changes: [] })
  await f.say(1)
  await f.say(2)
  await f.tick(8000)
  expect(await f.agent.status()).toMatchObject({ paused: true, pending: [1, 2], issue: 'handoff' })
  await f.agent.acknowledge([1, 2])
  expect((await f.agent.status()).pending).toEqual([])
})

it.each(['failed', 'refused', 'late receipt'])(
  'does not replace owner outreach with a scheduled send on %s',
  async (kind) => {
    const f = fixture({ daily: { ...daily, minute: 16 } })
    await f.agent.start()
    if (kind === 'failed')
      f.send.mockResolvedValueOnce({ status: 'failed', id: 1, transient: false })
    if (kind === 'refused')
      f.send.mockResolvedValueOnce({ status: 'refused', awaitingReply: false })
    const prepare = async (text: string) => {
      const d = await f.agent.prepareText(text)
      await f.agent.approve(d.id, 'peer', text)
    }
    await prepare('Owner message')
    await f.tick(59000)
    if (kind === 'late receipt') {
      f.channel.receipt = async () => 'failed'
      await prepare('Owner follow-up')
    }
    await f.tick(2000)
    expect(f.send).toHaveBeenCalledExactlyOnceWith('Owner message')
    expect(f.plan).not.toHaveBeenCalled()
    expect((await f.agent.status()).issue).toBe(kind === 'refused' ? 'refused' : 'failed')
  },
)

it('reports expired enrollment at start and resume rather than claiming an inactive schedule', async () => {
  for (const consent of [null, { since: start - 1000, until: start }]) {
    const f = fixture({ consent })
    await expect(f.agent.start()).rejects.toThrow()
    await expect(f.agent.resume()).rejects.toThrow()
    expect((await f.agent.status()).dailyArmed).toBe(false)
  }
})

it('binds the group opener to history and records only the assigned speaker’s evidence', async () => {
  const f = fixture()
  const channel = {
    ...f.channel,
    identity: 'group',
    speakers: ['alex', 'jo'],
    opening: { id: 1, at: start, text: 'Hello' },
  }
  const options = {
    ...f.options,
    channel,
    objectives: [{ id: 'a', description: 'Confirmed', speakers: ['jo'] }],
  }
  const { storage } = memory()
  const group = new ConversationAgent(storage, options)
  expect(
    () =>
      new ConversationAgent(storage, {
        ...options,
        objectives: [{ ...options.objectives[0], speakers: ['third'] }],
      }),
  ).toThrow()
  f.rows.push(sent(1, 'Hello'), { ...inbound(2, 'I collected it.'), speaker: 'alex' })
  await group.start()
  await group.tick()
  expect((await group.status()).paused).toBe(false)
  f.plan.mockResolvedValueOnce({
    reply: 'Done',
    handoff: false,
    changes: [{ objective: 'a', quote: 'I collected it.', status: 'done', messageId: 2 }],
  })
  advance(10000)
  await group.tick()
  expect((await group.status()).evidence).toEqual({})
  expect(f.send).not.toHaveBeenCalled()
  f.rows.push({ ...inbound(3, 'I collected it.'), speaker: 'jo' })
  await group.tick()
  f.plan.mockResolvedValueOnce({
    reply: null,
    handoff: false,
    changes: [{ objective: 'a', quote: 'I collected it.', status: 'done', messageId: 3 }],
  })
  advance(10000)
  await group.tick()
  expect((await group.status()).evidence.a).toMatchObject({
    speaker: 'jo',
    messageId: 3,
    status: 'done',
  })
  expect((await group.status()).messages.map((m) => m.id)).toEqual([1, 2, 3])
  const changed = new ConversationAgent(storage, {
    ...options,
    objectives: [{ ...options.objectives[0], speakers: ['alex'] }],
  })
  expect((await changed.status()).evidence).toEqual({})
})

it.each(['stop', 'pause', 'timeout', 'correction'])(
  'cancels dispatch during final preflight: %s',
  async (event) => {
    const f = fixture({ daily })
    f.channel.prepareSend = async () => {
      if (event === 'timeout') throw Error('offline')
      if (event === 'stop') await f.event({ type: 'stop' })
      if (event === 'pause') await f.agent.pause()
      if (event === 'correction') await f.say(2, 'Please wait')
      return () => f.send('stale')
    }
    await f.tick()
    expect(f.send).not.toHaveBeenCalled()
    expect((await f.agent.status()).held).toBeUndefined()
  },
)
it('stops permanently on a membership event found only in polled history', async () => {
  const f = fixture({ daily })
  f.channel.history = async () => ({ messages: [], through: 0, more: false, stopped: true })
  await f.tick()
  expect((await f.agent.status()).stopped).toBe(true)
  expect(f.plan).not.toHaveBeenCalled()
})
it('does not echo an opener sent during the current daily window', async () => {
  const f = fixture({ daily })
  Object.assign(f.channel, { speakers: ['alex', 'jo'], opening: { id: 1, at: start, text: 'Hi' } })
  f.rows.push(sent(1, 'Hi'))
  await f.tick()
  expect(f.plan).not.toHaveBeenCalled()
})
it('preserves a due check-in through unrelated silent group conversation and overlapping typing', async () => {
  const f = fixture({ daily })
  Object.assign(f.channel, { speakers: ['alex', 'jo'] })
  await f.event({ type: 'typing', active: true, at: start, speaker: 'jo' })
  await f.event({ type: 'message', message: { ...inbound(1), speaker: 'alex' } })
  f.plan.mockResolvedValueOnce({ ...reply, reply: null })
  await f.tick(8500)
  expect(f.plan).not.toHaveBeenCalled()
  await f.event({ type: 'typing', active: false, at: Date.now(), speaker: 'jo' })
  await f.tick(1200)
  expect(f.plan.mock.calls[0][0].reason).toBe('reply')
  expect(f.wake()).toBeLessThanOrEqual(Date.now() + 1000)
  await f.tick(1100)
  expect(f.plan.mock.calls[1][0].reason).toBe('daily')
  expect(f.send).toHaveBeenCalledTimes(1)
})
it('holds a conflicting webhook and history speaker before planning', async () => {
  const f = fixture()
  Object.assign(f.channel, { speakers: ['alex', 'jo'] })
  await f.event({ type: 'message', message: { ...inbound(1), speaker: 'alex' } })
  f.rows.push({ ...inbound(1), speaker: 'jo' })
  await f.tick(9000)
  expect((await f.agent.status()).issue).toBe('intervention')
  await expect(f.agent.resume()).rejects.toThrow()
  await f.agent.acknowledge([1])
  await f.agent.resume()
  await f.tick(1000)
  expect((await f.agent.status()).evidence).toEqual({})
  expect(f.plan).not.toHaveBeenCalled()
})

it('resumes a due daily draft interrupted by silent chatter during preflight', async () => {
  const f = fixture({ daily })
  Object.assign(f.channel, { speakers: ['alex', 'jo'] })
  let first = true
  f.channel.prepareSend = async (text) => {
    if (first) {
      first = false
      await f.event({ type: 'message', message: { ...inbound(2), speaker: 'alex' } })
    }
    return () => f.send(text)
  }
  await f.tick()
  f.plan.mockResolvedValueOnce({ ...reply, reply: null })
  await f.tick(9000)
  await f.tick(2000)
  await f.tick(60000)
  expect(f.plan.mock.calls.map(([turn]) => turn.reason)).toEqual(['daily', 'reply', 'daily'])
  expect(f.send).toHaveBeenCalledTimes(1)
})
it('fences old profile instances without dropping a delayed stop', async () => {
  const f = fixture({ revision: 1 })
  await f.agent.start()
  f.options.revision = 2
  f.options.mode = 'review'
  const current = f.reboot()
  await current.pause()
  await current.resume()
  await expect(f.agent.tick()).rejects.toThrow('Stale conversation policy')
  await f.event({ type: 'stop' })
  expect((await current.status()).stopped).toBe(true)
})
