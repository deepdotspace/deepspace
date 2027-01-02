import { createHmac } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import {
  createZeroSettleChannel,
  createZeroSettleGroup,
  createZeroSettleGroupChannel,
  findZeroSettleGroup,
  routeZeroSettleWebhook,
  configureZeroSettleSender,
  purchaseZeroSettleLine,
  quoteZeroSettleLine,
  reconcileZeroSettlePurchase,
} from '..'

const line = '+12025550101',
  recipient = '+12025550102',
  lineId = 'ln_1234567890abcdef'
const options = {
  line,
  lineId,
  recipient,
  token: 'fixture',
  webhookSecret: 'fixture',
  webhookUrl: 'https://example.org/events',
}
const channel = createZeroSettleChannel(options)
const assignment = { number: line, id: lineId, group_id: 'lg_1234567890abcdef' }
const billing = { handle: line, created_at: '2026-01-01', line_id: null, lines: [] }
const account = {
  handle: line,
  lines: [assignment],
  webhook_url: options.webhookUrl,
  suspension_status: 'active',
  optout_events: true,
  instant_typing: false,
  typing_events: true,
}
const manual = {
  managed_by: 'api',
  group_chat_mode: 'disabled',
  response_time: 'dont_reply',
  triggers: [],
}
const message = {
  line,
  line_id: lineId,
  handle: recipient,
  id: 12,
  ts_ms: Date.now(),
  direction: 'in',
  text: 'hello 🍏',
  status: 'received',
}
const signed = (value: unknown, append = '') => {
  const t = Math.floor(Date.now() / 1000)
  const raw = JSON.stringify(value)
  const signature = createHmac('sha256', options.webhookSecret)
    .update(t + '.' + raw)
    .digest('hex')
  return new Request(options.webhookUrl, {
    method: 'POST',
    headers: { 'x-zerosettle-signature': 't=' + t + ',v1=' + signature },
    body: raw + append,
  })
}
function mock(...responses: unknown[]) {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => {
    const response = responses.shift()
    if (!response) throw Error('Unexpected call')
    return response instanceof Response ? response : Response.json(response)
  })
  vi.stubGlobal('fetch', fetcher)
  return fetcher
}
afterEach(() => vi.unstubAllGlobals())
it('verifies exact bytes before parsing and caps streamed bodies', async () => {
  const payload = { event: 'message.received', message }
  expect(await channel.verify(signed(payload))).toMatchObject({
    type: 'message',
    message: { id: 12, text: message.text },
  })
  await expect(channel.verify(signed(payload, ' '))).rejects.toMatchObject({ status: 401 })
  await expect(channel.verify(signed(' '.repeat(131072)))).rejects.toMatchObject({ status: 413 })
})
it.each([
  { handle: line },
  { chat_id: 'group' },
  { line_id: null },
  { line: recipient },
  { line_id: 'ln_abcdef1234567890' },
  { kind: 'tapback' },
  { direction: 'out' },
  { status: 'sent' },
  { id: 0 },
])('ignores non-direct and non-message deliveries %j', async (delta) => {
  expect(
    await channel.verify(signed({ event: 'message.received', message: { ...message, ...delta } })),
  ).toBeNull()
})
it('handles account opt-outs, fresh inbound typing, and synthetic events separately', async () => {
  expect(
    await channel.verify(signed({ event: 'contact.opted_out', contact: { handle: recipient } })),
  ).toEqual({ type: 'stop' })
  const typing = { ...message, state: 'start', ts_ms: Date.now() }
  expect(await channel.verify(signed({ event: 'typing.started', typing }))).toMatchObject({
    active: true,
  })
  expect(
    await channel.verify(signed({ event: 'typing.started', typing: { ...typing, ts_ms: 1 } })),
  ).toBeNull()
  expect(
    await channel.verify(signed({ event: 'message.received', test: true, message })),
  ).toBeNull()
})
it('independently checks compact single-line events and refuses reassignment', async () => {
  const single = createZeroSettleChannel({ ...options, lineId: undefined })
  const payload = {
    event: 'message.received',
    message: { ...message, line_id: undefined, line: undefined },
  }
  mock({ ...account, lines: undefined }, account)
  expect(await single.verify(signed(payload))).toMatchObject({ type: 'message' })
  await expect(single.verify(signed(payload))).rejects.toThrow()
})
it('requires the right group, no hosted automation and a clear account opt-out list', async () => {
  const calls = mock(
    account,
    manual,
    { opt_outs: [] },
    account,
    { ...manual, triggers: [{ enabled: true }] },
    { opt_outs: [] },
    account,
    manual,
    { opt_outs: [{ handle: recipient }] },
  )
  expect(await channel.ready()).toBe('ready')
  expect(calls.mock.calls[1][0]).toContain('/agent?group=' + assignment.group_id)
  await expect(channel.ready()).rejects.toThrow()
  expect(await channel.ready()).toBe('stopped')
})
it('checks every history record and pins the assigned line on read, send and presence', async () => {
  const calls = mock(
    { messages: [message], next_after_id: 12 },
    { ok: true, status: 'message_sent', id: 14 },
    { ok: true },
    { messages: [{ ...message, line: recipient }], next_after_id: 12 },
  )
  expect((await channel.history(1)).through).toBe(12)
  expect(calls.mock.calls[0][0]).toContain('handle=%2B12025550102&line_id=' + lineId)
  expect(await channel.send('Hello')).toEqual({ status: 'accepted', id: 14 })
  await channel.typing!(true)
  for (const [, init] of calls.mock.calls.slice(1))
    expect(JSON.parse(String(init.body))).toMatchObject({ to: recipient, line_id: lineId })
  await expect(channel.history(1)).rejects.toThrow()
})
it('rejects redirects and never calls a fallback endpoint', async () => {
  const calls = mock(
    new Response(null, { status: 307, headers: { location: 'https://example.org' } }),
  )
  await expect(channel.send('test')).rejects.toThrow()
  expect(calls.mock.calls[0][1].redirect).toBe('manual')
  expect(calls).toHaveBeenCalledTimes(1)
})
it('distinguishes handoff, delivery, read, unrelated receipt and a recorded failure', async () => {
  const delivered = { id: 3, status: 'delivered', delivered_at_ms: Date.now() }
  mock(
    ...[
      { ...delivered, source: 'handoff' },
      delivered,
      { ...delivered, read_at_ms: Date.now() },
      { ...delivered, id: 5 },
      { id: 3, status: 'failed' },
    ].map((record) => ({ messages: [record] })),
  )
  for (const status of ['handoff', 'delivered', 'read', 'unconfirmed', 'failed']) {
    const receipt = await channel.receipt(3)
    expect(typeof receipt === 'object' ? receipt.status : receipt).toBe(status)
  }
})
it('rejects a changed quote before purchase and scopes configuration to a singleton group', async () => {
  const quote = {
    plan: 'fixture',
    count: 1 as const,
    today_cents: 100,
    monthly_cents: 100,
    billing_cycle: 'per_line',
    available: true,
    renews_at: '2027-01-01',
  }
  const calls = mock(
    billing,
    quote,
    billing,
    { ...quote, today_cents: 101 },
    billing,
    quote,
    { ok: true, lines: [assignment] },
    account,
    manual,
    { ...account, lines: [assignment, assignment] },
  )
  const approved = await quoteZeroSettleLine(options.token)
  await expect(purchaseZeroSettleLine(options.token, approved, 'once')).rejects.toThrow()
  expect(calls).toHaveBeenCalledTimes(4)
  await purchaseZeroSettleLine(options.token, approved, 'once')
  expect(calls.mock.calls[6][1].headers).toMatchObject({ 'Idempotency-Key': 'once' })
  await configureZeroSettleSender(options.token, assignment)
  expect(calls.mock.calls[8][0]).toContain('/agent?group=' + assignment.group_id)
  await expect(configureZeroSettleSender(options.token, assignment)).rejects.toThrow()
})

it('does not wait for a compact line lookup on signed STOP', async () => {
  const single = createZeroSettleChannel({ ...options, lineId: undefined })
  const calls = mock()
  expect(
    await single.verify(
      signed({
        event: 'message.received',
        message: { ...message, line: undefined, line_id: undefined, text: 'STOP' },
      }),
    ),
  ).toEqual({ type: 'stop' })
  expect(calls).not.toHaveBeenCalled()
})
it('distinguishes definite refusals, uncertain sends, and contradictory delivery evidence', async () => {
  const failure = (status: number, code: string) => Response.json({ error: { code } }, { status })
  mock(
    failure(403, 'awaiting_reply'),
    failure(429, 'new_contact_limit'),
    failure(503, 'phone_timeout'),
    { messages: [{ id: 1, status: 'failed', delivered_at_ms: 1 }] },
    { messages: [{ id: 1, status: 'delivered_as_junk' }] },
  )
  expect(await channel.send('hello')).toEqual({ status: 'refused', awaitingReply: true })
  expect(await channel.send('hello')).toEqual({ status: 'refused', awaitingReply: false })
  await expect(channel.send('hello')).rejects.toThrow()
  expect(await channel.receipt(1)).not.toBe('failed')
  expect(await channel.receipt(1)).not.toBe('failed')
})
it('handles pending quotes, per-line renewal estimates and pending card actions without a second charge', async () => {
  const q = {
    account: billing,
    plan: 'fixture',
    count: 1 as const,
    today_cents: 100,
    monthly_cents: 100,
    billing_cycle: 'per_line',
    available: true,
    renews_at: '2027-01-01',
  }
  const calls = mock(
    billing,
    { ...q, renews_at: '2027-01-02' },
    Response.json({ ok: false, action_url: 'https://example.org' }, { status: 202 }),
    billing,
    { pending: true, action_url: null },
  )
  expect(await purchaseZeroSettleLine(options.token, q, 'once')).toEqual({
    pending: true,
    action_url: 'https://example.org',
  })
  expect(await purchaseZeroSettleLine(options.token, q, 'once')).toEqual({
    pending: true,
    action_url: null,
  })
  expect(calls).toHaveBeenCalledTimes(5)
})
it('ignores nested provider probes even on STOP and recognizes manual sender activity', async () => {
  expect(
    await channel.verify(
      signed({ event: 'message.received', message: { ...message, text: 'STOP', test: true } }),
    ),
  ).toBeNull()
  expect(await channel.verify(signed({ event: 'message.received', message }))).toMatchObject({
    message: { service: 'iMessage' },
  })
  expect(
    await channel.verify(
      signed({ event: 'message.sent', message: { ...message, direction: 'out', status: 'sent' } }),
    ),
  ).toMatchObject({ type: 'outbound' })
  mock({ messages: [{ ...message, test: true }], next_after_id: 12 })
  expect((await channel.history(0)).messages).toEqual([])
})

it('holds HTTP timeouts even with a failed record and never treats junk as retry proof', async () => {
  mock(
    Response.json(
      { error: { code: 'phone_timeout' }, record: { id: 1, status: 'failed' } },
      { status: 503 },
    ),
    { messages: [{ id: 1, status: 'delivered_as_junk' }] },
  )
  await expect(channel.send('Hi')).rejects.toThrow()
  expect(await channel.receipt(1)).toBe('junk')
})
it('accepts scoped native read updates, preserving delivery time and in-place SMS fallback', async () => {
  const t = Date.now() - 1000
  const previous = { ...message, direction: 'out', status: 'sent', ts_ms: t }
  const calls = mock(
    {
      messages: [
        { id: 12, status: 'unconfirmed' },
        { id: 13, status: 'delivered', delivered_at_ms: t + 2, read_at_ms: t + 7 },
      ],
    },
    { messages: [{ ...previous, service: 'SMS' }], next_after_id: 12 },
  )
  const m = {
    ...previous,
    at: t,
    direction: 'out' as const,
    status: 'sent' as const,
    delivery: 'failed' as const,
  }
  const result = await channel.receipts!([m, { ...m, id: 13 }])
  expect(calls.mock.calls[0][0]).toContain('ids=12,13')
  expect(result.get(12)).toEqual({ status: 'unconfirmed', service: 'SMS' })
  expect(result.get(13)).toEqual({ status: 'read', at: t + 2 })
  expect(
    await channel.verify(
      signed({ event: 'message.read', message: { ...previous, read_at_ms: t + 7 } }),
    ),
  ).toMatchObject({ type: 'outbound', message: { delivery: 'read', confirmedAt: t + 7 } })
})
it('scopes charges to the quoted account and reconciles activation without another POST', async () => {
  const terms = {
    plan: 'fixture',
    count: 1,
    today_cents: 100,
    monthly_cents: 100,
    billing_cycle: 'per_line',
    available: true,
    renews_at: '2027-01-01',
  }
  const other = { ...billing, handle: recipient }
  const newLine = { ...assignment, number: recipient }
  const calls = mock(billing, terms, other, terms, { ...billing, lines: [assignment, newLine] })
  const approved = await quoteZeroSettleLine('A')
  if ('pending' in approved) throw Error()
  await expect(purchaseZeroSettleLine('B', approved, 'one')).rejects.toThrow()
  expect(await reconcileZeroSettlePurchase('A', approved)).toEqual([newLine])
  expect(calls.mock.calls.every(([, request]) => request.method === 'GET')).toBe(true)
})
it('does not import retired assignment opt-outs, but observes a current sibling STOP', async () => {
  const sibling = { ...assignment, id: 'ln_aaaaaaaaaaaaaaaa' }
  const event = { event: 'contact.opted_out', contact: { handle: recipient, line_id: sibling.id } }
  mock(account, { opt_outs: [] }, { ...account, lines: [assignment, sibling] })
  expect(await channel.verify(signed(event))).toBeNull()
  expect(await channel.verify(signed(event))).toEqual({ type: 'stop' })
})

it('allows explicit poll-only operation without a public listener and refuses an existing callback', async () => {
  const poll = createZeroSettleChannel({
    line,
    lineId,
    recipient,
    token: 'fixture',
    pollingOnly: true,
  })
  mock(
    { ...account, webhook_url: null, optout_events: false, typing_events: false },
    manual,
    { opt_outs: [] },
    account,
  )
  expect(await poll.ready()).toBe('ready')
  await expect(poll.verify(signed({ event: 'message.received', message }))).rejects.toMatchObject({
    status: 405,
  })
  await expect(poll.ready()).rejects.toThrow()
})

it('authenticates exact bytes before directory lookup and rechecks the scoped peer', async () => {
  const other = '+12025550198'
  const lookup = vi.fn(async (peer: string, req: Request) => {
    if (peer !== recipient) return null
    const event = await channel.verify(req)
    return new Response(null, { status: event ? 202 : 204 })
  })
  const run = (m: unknown) =>
    routeZeroSettleWebhook(signed({ event: 'message.received', message: m }), options, lookup)
  const event = { event: 'message.received', message }
  expect((await routeZeroSettleWebhook(signed(event, '!'), options, lookup)).status).toBe(401)
  expect((await routeZeroSettleWebhook(signed('a'.repeat(140000)), options, lookup)).status).toBe(
    413,
  )
  for (const overrides of [
    { test: true },
    { line: other },
    { line_id: null },
    { kind: 'tapback' },
    { chat_id: 'room' },
    { handle: 'email' },
    { handle: line },
  ]) {
    expect((await run({ ...message, ...overrides })).status).toBe(204)
  }
  expect(lookup).not.toHaveBeenCalled()
  expect((await run({ ...message, handle: other })).status).toBe(204)
  expect((await run(message)).status).toBe(202)
  expect(lookup.mock.calls.map(([p]) => p)).toEqual([other, recipient])
  const stopped = signed({ event: 'contact.opted_out', contact: { handle: recipient } })
  expect((await routeZeroSettleWebhook(stopped, options, lookup)).status).toBe(202)
  const failure = async () => {
    throw Error('directory unavailable')
  }
  expect((await routeZeroSettleWebhook(signed(event), options, failure)).status).toBe(503)
})

const chat = 'iMessage;+;chat123456789'
const peer = '+13035550102'
const config = {
  ...options,
  members: [
    { id: 'alex', address: recipient },
    { id: 'jo', address: peer },
  ],
}
const group = { chat_id: chat, participants: [peer, recipient], line, line_id: lineId }
const lineWithGroups = { ...account, group_chats: true }
const ready = [lineWithGroups, manual, { opt_outs: [] }]
const opening = { id: 10, at: message.ts_ms, text: 'Hello group' }
const first = {
  ...message,
  id: 10,
  text: opening.text,
  direction: 'out',
  status: 'sent',
  chat_id: chat,
  handle: chat,
}
const created = { ok: true, status: 'message_sent', id: 10, record: first, chat: group }
const room = () => createZeroSettleGroupChannel({ ...config, chatId: chat, opening })
const notice = { ...message, chat_id: chat }
const send = {
  ok: true,
  status: 'message_sent',
  id: 13,
  record: { ...first, id: 13, text: 'Welcome' },
}

it('creates one group and pins the exact line, roster and sent opener', async () => {
  const calls = mock(...ready, { groups: [] }, created)
  expect(await createZeroSettleGroup(config, { text: opening.text, name: 'Pickup' })).toEqual({
    chatId: chat,
    opening,
  })
  expect(calls.mock.calls.filter(([, r]) => r.method === 'POST')).toHaveLength(1)
  expect(JSON.parse(String(calls.mock.calls.at(-1)?.[1].body))).toEqual({
    to: [recipient, peer],
    line,
    line_id: lineId,
    name: 'Pickup',
    text: opening.text,
  })
})
it.each([
  { ...created, status: 'group_unconfirmed', chat: null, record: null },
  { ...created, id: 500 },
  { ...created, chat: { ...group, participants: [peer, peer] } },
  { ...created, record: { ...first, text: 'other' } },
])('never retries an ambiguous creation', async (value) => {
  const calls = mock(...ready, { groups: [] }, value)
  expect(await createZeroSettleGroup(config, { text: opening.text })).toBeNull()
  expect(calls).toHaveBeenCalledTimes(5)
})
it('reconciles via the exact sent opener and a single matching group without writing', async () => {
  const reservation = { text: opening.text, since: opening.at - 100, until: opening.at + 100 }
  const calls = mock(
    ...ready,
    { groups: [group] },
    { messages: [first], next_after_id: first.id },
    ...ready,
    { groups: [group] },
    { messages: [{ ...first, ts_ms: opening.at - 200 }], next_after_id: first.id },
    ...ready,
    { groups: [group, { ...group, chat_id: chat + '2' }] },
  )
  expect(await findZeroSettleGroup(config, reservation)).toEqual({ chatId: chat, opening })
  expect(await findZeroSettleGroup(config, reservation)).toBeNull()
  expect(await findZeroSettleGroup(config, reservation)).toBeNull()
  expect(calls.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
})
it('rejects an ambiguous roster, duplicate group, missing capability and opt-out before any POST', async () => {
  const calls = mock(...ready, { groups: [group] }, account, lineWithGroups, manual, {
    opt_outs: [{ handle: peer }],
  })
  for (const address of [line, recipient])
    await expect(
      createZeroSettleGroup(
        { ...config, members: [config.members[0], { id: 'other', address }] },
        { text: 'Hi' },
      ),
    ).rejects.toThrow()
  await expect(createZeroSettleGroup(config, { text: 'Hi' })).rejects.toThrow('existing_group')
  await expect(createZeroSettleGroup(config, { text: 'Hi' })).rejects.toThrow('unavailable')
  await expect(createZeroSettleGroup(config, { text: 'Hi' })).rejects.toThrow('recipient_opted_out')
  expect(calls.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
})
it('uses the group ID for scoped history, presence and sending, with aliases instead of addresses', async () => {
  const calls = mock(
    { messages: [first, notice], next_after_id: 12 },
    { ok: true },
    ...ready,
    { groups: [group] },
    send,
  )
  const channel = room()
  const page = await channel.history(0)
  expect(page.messages[1]).toMatchObject({ speaker: 'alex', text: message.text })
  expect(JSON.stringify(page)).not.toContain(recipient)
  const url = new URL(calls.mock.calls[0][0])
  expect(url.searchParams.get('chat_id')).toBe(chat)
  expect(url.searchParams.has('handle')).toBe(false)
  await channel.typing?.(true)
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toMatchObject({
    chat_id: chat,
    state: 'start',
  })
  expect(await channel.send('Welcome')).toEqual({ status: 'accepted', id: 13 })
  expect(JSON.parse(String(calls.mock.calls.at(-1)?.[1].body))).toEqual({
    chat_id: chat,
    text: 'Welcome',
  })
})
it.each([
  { participants: [recipient] },
  { participants: [peer, recipient, line] },

  { line_id: 'ln_abcdef1234567890' },
  { left: true },
])('stops before sending if the verified group changes %j', async (delta) => {
  const calls = mock(...ready, { groups: [{ ...group, ...delta }] })
  expect(await room().send('Hello')).toEqual({ status: 'stopped' })
  expect(calls.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
})
it('preserves signed group bytes and never routes them as a direct message', async () => {
  const direct = vi.fn(async () => null)
  const target = vi.fn(async (key: string, r: Request) => {
    expect(key).toBe(chat)
    expect(await room().verify(r)).toMatchObject({ type: 'message', message: { speaker: 'alex' } })
    return new Response('private')
  })
  const body = { event: 'message.received', message: notice }
  const ok = await routeZeroSettleWebhook(signed(body), options, direct, target)
  expect(await ok.text()).toBe('')
  expect((await routeZeroSettleWebhook(signed(body, ' '), options, direct, target)).status).toBe(
    401,
  )
  await routeZeroSettleWebhook(signed(body), options, direct)
  expect(target).toHaveBeenCalledTimes(1)
  expect(direct).not.toHaveBeenCalled()
})
it('ignores messages for other threads and rejects mixed pages and unverified group sends', async () => {
  for (const delta of [
    { chat_id: null },
    { chat_id: chat + '2' },
    { handle: line },
    { line: peer },
  ]) {
    const incoming = { ...notice, ...delta }
    expect(await room().verify(signed({ event: 'message.received', message: incoming }))).toBeNull()
    mock({ messages: [incoming], next_after_id: incoming.id })
    await expect(room().history(0)).rejects.toThrow()
  }
  mock(...ready, { groups: [group] }, { ...send, record: { ...send.record, chat_id: chat + '2' } })
  await expect(room().send('Welcome')).rejects.toThrow()
})
it('distinguishes membership changes, renames, STOP and direct opt-outs', async () => {
  const event = (type: string) =>
    signed({
      event: 'group.event',
      message: { ...notice, kind: 'group_event', group_event: { type } },
    })
  expect(await room().verify(event('renamed'))).toBeNull()
  expect(await room().verify(event('member_added'))).toEqual({ type: 'stop' })
  expect(
    await room().verify(
      signed({ event: 'message.received', message: { ...notice, text: 'STOP' } }),
    ),
  ).toEqual({ type: 'stop' })
  expect(
    await room().verify(signed({ event: 'contact.opted_out', contact: { handle: peer } })),
  ).toEqual({ type: 'stop' })
})
it('does not start a duplicate group on ambiguous assignment', async () => {
  const calls = mock(...ready, { groups: [{ ...group, line: undefined, line_id: undefined }] })
  await expect(createZeroSettleGroup(config, { text: 'test' })).rejects.toThrow(
    'preflight_unavailable',
  )
  expect(calls.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
})
it('reports only proven group refusals, never a participant address', async () => {
  mock(
    ...ready,
    { groups: [] },
    Response.json({ error: { code: 'not_on_imessage', handle: peer } }, { status: 422 }),
  )
  await expect(createZeroSettleGroup(config, { text: 'test' })).rejects.toMatchObject({
    code: 'not_on_imessage',
  })
})
it('dispatches once after preflight without further reads and does not poll direct receipts', async () => {
  const calls = mock(...ready, { groups: [group] }, send)
  const channel = room()
  const post = await channel.prepareSend!('Welcome')
  if (post === 'stopped') throw Error('stopped')
  expect(await post()).toEqual({ status: 'accepted', id: 13 })
  await expect(post()).rejects.toThrow()
  expect(await channel.receipt(13)).toBe('unconfirmed')
  expect((await channel.receipts!([])).size).toBe(0)
  expect(calls).toHaveBeenCalledTimes(5)
})
it('stops on polled membership change even after restoration', async () => {
  mock({
    messages: [{ ...notice, kind: 'group_event', group_event: { type: 'member_removed' } }],
    next_after_id: notice.id,
  })
  expect((await room().history(0)).stopped).toBe(true)
})
it('preserves unconfirmed opening IDs and rejects a different sent message', async () => {
  mock(
    ...ready,
    { groups: [] },
    { ...created, status: 'group_unconfirmed', chat: null },
    ...ready,
    { groups: [group] },
    { messages: [{ ...first, id: 11 }], next_after_id: 11 },
  )
  expect(await createZeroSettleGroup(config, { text: opening.text })).toEqual({
    pendingId: first.id,
  })
  expect(
    await findZeroSettleGroup(config, {
      text: opening.text,
      since: opening.at - 1,
      until: opening.at + 1,
      pendingId: first.id,
    }),
  ).toBeNull()
})
it('fans a verified member opt-out to enrolled groups and preserves the direct request', async () => {
  const check = vi.fn(async (handle: string, req: Request) => {
    expect(handle).toBe(peer)
    expect(await room().verify(req)).toEqual({ type: 'stop' })
    return null
  })
  const optOut = { event: 'contact.opted_out', contact: { handle: peer } }
  expect(
    (await routeZeroSettleWebhook(signed(optOut), options, check, undefined, check)).status,
  ).toBe(204)
  expect(check).toHaveBeenCalledTimes(2)
})
it('separates failed preflight reads from uncertain creation posts', async () => {
  for (const result of [
    new Response(null, { status: 503 }),
    { groups: [{ ...group, participants: [peer, peer, recipient] }] },
  ]) {
    const calls = mock(...ready, result)
    await expect(createZeroSettleGroup(config, { text: 'Hi' })).rejects.toMatchObject({
      code: 'preflight_unavailable',
    })
    expect(calls.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
  }
  mock(...ready, { groups: [] }, new Response(null, { status: 503 }))
  await expect(createZeroSettleGroup(config, { text: 'Hi' })).rejects.toThrow('request failed')
})
it.each([{ test: true }, { status: 'failed' }, { kind: 'reaction' }, { ts_ms: 0 }])(
  'rejects contradictory group creation and send receipts %j',
  async (delta) => {
    mock(
      ...ready,
      { groups: [] },
      { ...created, record: { ...first, ...delta } },
      ...ready,
      { groups: [group] },
      { ...send, record: { ...send.record, ...delta } },
    )
    expect(await createZeroSettleGroup(config, { text: opening.text })).toBeNull()
    await expect(room().send('Welcome')).rejects.toThrow()
  },
)
it('rejects a mixed reconciliation page', async () => {
  mock(
    ...ready,
    { groups: [group] },
    { messages: [first, { ...notice, handle: line }], next_after_id: notice.id },
  )
  expect(
    await findZeroSettleGroup(config, {
      text: opening.text,
      since: opening.at - 1,
      until: opening.at + 1,
    }),
  ).toBeNull()
})

it('prepares a single threaded group reply without a second preflight after reservation', async () => {
  const calls = mock(
    ...ready,
    { groups: [group] },
    { ...send, record: { ...send.record, reply_to: { id: notice.id } } },
  )
  const dispatch = await room().prepareReply({ text: 'Welcome', replyTo: notice.id })
  if (dispatch === 'stopped') throw Error()
  expect(calls.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
  expect(await dispatch()).toEqual({ status: 'accepted', id: 13 })
  await expect(dispatch()).rejects.toThrow('consumed')
  expect(calls).toHaveBeenCalledTimes(5)
  expect(JSON.parse(String(calls.mock.calls[4][1].body))).toEqual({
    chat_id: chat,
    reply_to: notice.id,
    text: 'Welcome',
  })
})

const styled = {
  text: '🍏 lunch',
  replyTo: 12,
  plainText: 'Lunch',
  formatting: [{ start: 3, length: 5, styles: ['bold' as const] }],
}
it('pins the target and formatting and falls back only on an explicit refusal', async () => {
  const calls = mock(
    account,
    manual,
    { opt_outs: [] },
    Response.json(
      { error: { code: 'text_formatting_unsupported', message: 'Refused' }, detail: 'Refused' },
      { status: 409 },
    ),
    {
      ok: true,
      status: 'message_sent',
      id: 17,
      record: {
        ...message,
        id: 17,
        text: 'Lunch',
        direction: 'out',
        status: 'sent',
        reply_to: { id: 12 },
      },
    },
  )
  const input = structuredClone(styled)
  const dispatch = await channel.prepareReply(input)
  if (dispatch === 'stopped') throw Error()
  input.formatting[0].start = 0
  expect(await dispatch()).toEqual({ status: 'accepted', id: 17 })
  const target = { line, line_id: lineId, to: recipient, reply_to: 12 }
  expect(calls.mock.calls.slice(3).map(([, init]) => JSON.parse(String(init.body)))).toEqual([
    { ...target, text: styled.text, text_formatting: styled.formatting },
    { ...target, text: styled.plainText },
  ])
})
it.each([
  { error: { code: 'send_unconfirmed' } },
  { error: { code: 'text_formatting_unsupported' }, record: { id: 1, status: 'failed' } },
  { error: { code: 'text_formatting_unsupported' }, id: 1 },
  { error: { code: 'text_formatting_unsupported' }, status: 'message_sent', delivered: true },
  { error: { code: 'text_formatting_unsupported' }, delivered: true },
])('does not replay a styled send after ambiguous response %j', async (body) => {
  const calls = mock(account, manual, { opt_outs: [] }, Response.json(body, { status: 409 }))
  const dispatch = await channel.prepareReply(styled)
  if (dispatch === 'stopped') throw Error()
  await expect(dispatch()).rejects.toThrow()
  await expect(dispatch()).rejects.toThrow('consumed')
  expect(calls).toHaveBeenCalledTimes(4)
})
it('rejects unsafe ranges, group styles and invalid targets before any request', async () => {
  const calls = mock()
  const range = styled.formatting[0]
  for (const formatting of [
    [{ ...range, start: 1 }],
    [{ ...range, length: 6 }],
    [range, range],
    [{ ...range, styles: [...range.styles, ...range.styles] }],
  ])
    await expect(channel.prepareReply({ ...styled, formatting })).rejects.toThrow()
  await expect(room().prepareReply(styled)).rejects.toThrow()
  await expect(channel.prepareReply({ ...styled, replyTo: 0 })).rejects.toThrow()
  expect(calls).not.toHaveBeenCalled()
})
it('blocks a prepared direct reply when the recipient opted out', async () => {
  const calls = mock(account, manual, { opt_outs: [{ handle: recipient }] })
  expect(await channel.prepareReply(styled)).toBe('stopped')
  expect(calls.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
})

it('opts in to a separate canonical email peer for signed direct messages and opt-outs', async () => {
  const handle = 'reader+support@example.org'
  const config = { ...options, allowEmail: true, recipient: handle }
  const mail = createZeroSettleChannel(config)
  expect(() => createZeroSettleChannel({ ...options, recipient: handle })).toThrow()
  expect(() => createZeroSettleChannel({ ...config, recipient: handle.toUpperCase() })).toThrow()
  const delivery = { event: 'message.received', message: { ...message, handle } }
  const lookup = vi.fn(async (peer: string, request: Request) => {
    expect(peer).toBe(handle)
    const event = await mail.verify(request)
    return new Response(null, {
      status: event?.type === 'message' ? 202 : event?.type === 'stop' ? 204 : 400,
    })
  })
  await routeZeroSettleWebhook(signed(delivery), options, lookup)
  expect(lookup).not.toHaveBeenCalled()
  expect((await routeZeroSettleWebhook(signed(delivery), config, lookup)).status).toBe(202)
  const stop = { event: 'contact.opted_out', contact: { handle } }
  expect((await routeZeroSettleWebhook(signed(stop), config, lookup)).status).toBe(204)
  expect(lookup).toHaveBeenCalledTimes(2)
  const calls = mock(
    account,
    manual,
    { opt_outs: [{ handle }] },
    account,
    manual,
    { opt_outs: [] },
    { ok: true, status: 'message_sent', id: 18 },
  )
  expect(await mail.ready()).toBe('stopped')
  const dispatch = await mail.prepareReply({ text: 'Hi' })
  if (dispatch === 'stopped') throw Error()
  expect(await dispatch()).toEqual({ status: 'accepted', id: 18 })
  expect(JSON.parse(String(calls.mock.calls.at(-1)?.[1].body))).toEqual({
    line,
    line_id: lineId,
    to: handle,
    text: 'Hi',
  })
})

it('keeps a report of a wrong number of items distinct from a wrong contact', async () => {
  const verify = (text: string) =>
    room().verify(signed({ event: 'message.received', message: { ...notice, text } }))
  expect((await verify('The wrong number of lines appears'))?.type).toBe('message')
  expect((await verify('Sorry, wrong number!'))?.type).toBe('stop')
})

const sentReply = {
  ...message,
  direction: 'out',
  id: 21,
  status: 'sent',
  text: 'Hello',
  reply_to: { id: 12 },
}
it.each([{ test: true }, { status: 'failed' }, { reply_to: { id: 11 } }, { reply_to: null }])(
  'holds contradictory reply receipts %j',
  async (delta) => {
    const calls = mock(
      account,
      manual,
      { opt_outs: [] },
      { ok: true, status: 'message_sent', id: 21, record: { ...sentReply, ...delta } },
    )
    const post = await channel.prepareReply({ text: 'Hello', replyTo: 12 })
    if (post === 'stopped') throw Error()
    await expect(post()).rejects.toThrow()
    expect(calls).toHaveBeenCalledTimes(4)
  },
)
it('trims plain replies before sending and checking their echo', async () => {
  const calls = mock(
    account,
    manual,
    { opt_outs: [] },
    { ok: true, status: 'message_sent', id: 21, record: sentReply },
  )
  const post = await channel.prepareReply({ text: ' Hello\n', replyTo: 12 })
  if (post === 'stopped') throw Error()
  expect(await post()).toEqual({ status: 'accepted', id: 21 })
  expect(JSON.parse(String(calls.mock.calls[3][1].body)).text).toBe('Hello')
})
it.each([
  [409, 'reply_unsupported'],
  [404, 'reply_target_not_found'],
  [422, 'invalid_reply_to'],
] as const)('records %s %s without an unthreaded retry', async (status, code) => {
  const calls = mock(
    account,
    manual,
    { opt_outs: [] },
    Response.json({ error: { code, message: 'Refused' }, detail: 'Refused' }, { status }),
  )
  const post = await channel.prepareReply(styled)
  if (post === 'stopped') throw Error()
  expect(await post()).toEqual({ status: 'refused', awaitingReply: false })
  expect(calls).toHaveBeenCalledTimes(4)
})
