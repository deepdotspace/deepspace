import { z } from 'zod'
import { isConversationStop } from './state'
import { verifyTimestampedWebhook } from '../utils/timestamped-webhook'
import {
  ConversationWebhookError,
  type ConversationChannel,
  type ConversationDelivery,
  type ConversationMessage,
  type SendResult,
} from './contract'

const base = 'https://portal.zerosettle.io/api/imessage'
const phone = z.string().regex(/^\+[1-9]\d{7,14}$/)
const lineId = z.string().regex(/^ln_[a-f0-9]{16}$/)
const group = z.string().regex(/^lg_[a-f0-9]{16}$/)
const id = z.number().int().positive()
const assignment = z.object({ id: lineId, number: phone, group_id: group })
const scope = z.object({
  handle: z.string(),
  line: z.string().nullish(),
  line_id: z.string().nullish(),
  chat_id: z.unknown().nullish(),
})
const row = scope.extend({
  id,
  direction: z.enum(['in', 'out']),
  ts_ms: id,
  read_at_ms: id.nullish(),
  status: z.string(),
  kind: z.string().nullish(),
  test: z.unknown().optional(),
  text: z.string().nullish(),
  guid: z.string().nullish(),
  service: z.string().nullish(),
})
type Row = z.infer<typeof row>
const failure = z.object({
  error: z.object({ code: z.string() }),
  record: z
    .object({
      id,
      status: z.literal('failed'),
      guid: z.string().nullish(),
      service: z.string().nullish(),
    })
    .optional(),
})

export type ZeroSettleOptions = {
  token: string
  line: string
  /** Required for multi-line and recyclable assignments. Omit only on a legacy single line. */
  lineId?: string
  recipient: string
} & (
  | { webhookSecret: string; webhookUrl: string; pollingOnly?: false }
  | { pollingOnly: true; webhookSecret?: never; webhookUrl?: never }
)

async function call(
  token: string,
  path: string,
  body?: unknown,
  key?: string,
  method = body ? 'POST' : 'GET',
) {
  if (!token?.trim()) throw Error('Missing ZeroSettle token')
  const response = await fetch(base + path, {
    method,
    redirect: 'manual',
    signal: AbortSignal.timeout(
      path === '/typing' ? 1500 : path === '/line' ? 2800 : path === '/send' ? 80000 : 10000,
    ),
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const parsed = failure.safeParse(data)
    if (parsed.success && path === '/send') {
      const { error, record } = parsed.data
      if (error.code === 'recipient_opted_out') return { status: 'stopped' }
      if (
        !record &&
        [400, 403, 404, 409, 422, 429].includes(response.status) &&
        [
          'awaiting_reply',
          'new_contact_limit',
          'daily_limit',
          'line_replacement_pending',
          'invalid_line',
          'invalid_recipient',
          'line_suspended',
          'line_busy',
          'line_draining',
          'unknown_line',
          'managed_by_zerosettle',
          'invalid_request',
        ].includes(error.code)
      )
        return { status: 'refused', awaitingReply: error.code === 'awaiting_reply' }
      if (
        record &&
        !record.guid &&
        record.service !== 'SMS' &&
        ['phone_offline', 'line_busy', 'send_failed'].includes(error.code)
      )
        return {
          status: 'failed',
          id: record.id,
          transient: ['line_busy', 'phone_offline'].includes(error.code),
        }
    }
    throw Error('ZeroSettle request failed (' + response.status + ')')
  }
  return data
}

async function rawBytes(request: Request) {
  if (request.method !== 'POST') throw new ConversationWebhookError(405)
  const max = 128 * 1024
  if (Number(request.headers.get('content-length')) > max) throw new ConversationWebhookError(413)
  const reader = request.body?.getReader()
  if (!reader) throw new ConversationWebhookError(400)
  const bytes = new Uint8Array(max)
  let n = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    n += value.length
    if (n > max) {
      await reader.cancel()
      throw new ConversationWebhookError(413)
    }
    bytes.set(value, n - value.length)
  }
  return bytes.buffer.slice(0, n)
}

async function signedEnvelope(request: Request, webhookSecret: string) {
  if (!webhookSecret?.trim()) throw new ConversationWebhookError(401)
  const raw = await rawBytes(request)
  if (
    !(await verifyTimestampedWebhook(
      raw,
      request.headers.get('x-zerosettle-signature'),
      webhookSecret,
    ))
  )
    throw new ConversationWebhookError(401)
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(raw))
  } catch {
    throw new ConversationWebhookError(400)
  }
  const parsed = z
    .object({
      event: z.string(),
      test: z.unknown().optional(),
      contact: z.unknown().optional(),
      typing: z.unknown().optional(),
      message: z.unknown().optional(),
    })
    .safeParse(value)
  if (!parsed.success || parsed.data.test || request.headers.has('x-zerosettle-test')) return null
  return { event: parsed.data, raw }
}

/** One trusted owner-managed line, any number of direct conversations. Verify
 * before lookup. Only forward to an existing conversation's webhook, which
 * rechecks the original bytes, line, assignment, peer and event semantics. */
export async function routeZeroSettleWebhook(
  request: Request,
  options: { webhookSecret: string; line: string; lineId?: string },
  route: (recipient: string, request: Request) => Promise<Response | null>,
): Promise<Response> {
  const ignored = () => new Response(null, { status: 204 })
  try {
    const { webhookSecret, line, lineId: assigned } = options
    phone.parse(line)
    if (assigned !== undefined) lineId.parse(assigned)
    const envelope = await signedEnvelope(request, webhookSecret)
    if (!envelope) return ignored()
    const { raw, event } = envelope
    const stop = event.event === 'contact.opted_out'
    const target = stop
      ? event.contact
      : ['typing.started', 'typing.stopped'].includes(event.event)
        ? event.typing
        : ['message.received', 'message.sent', 'message.read'].includes(event.event)
          ? event.message
          : null
    const parsed = scope
      .extend({ test: z.unknown().optional(), kind: z.string().nullish() })
      .safeParse(target)
    if (!parsed.success) return ignored()
    const peer = parsed.data
    if (
      !phone.safeParse(peer.handle).success ||
      peer.handle === line ||
      peer.chat_id != null ||
      peer.test ||
      peer.kind === 'reaction' ||
      peer.kind === 'tapback'
    )
      return ignored()
    // A contact opt-out is account wide. The receiving channel checks retired assignments.
    if (
      !stop &&
      ((peer.line != null && peer.line !== line) || (peer.line_id ?? undefined) !== assigned)
    )
      return ignored()
    const forwarded = new Request(request.url, {
      method: 'POST',
      body: raw,
      headers: {
        'x-zerosettle-signature': request.headers.get('x-zerosettle-signature')!,
        'content-type': 'application/json',
      },
    })
    const response = await route(peer.handle, forwarded)
    // The callback response must never include private routing data.
    return response ? new Response(null, { status: response.status }) : ignored()
  } catch (error) {
    return new Response(null, {
      status: error instanceof ConversationWebhookError ? error.status : 503,
    })
  }
}

function message(m: Row): ConversationMessage | null {
  if (m.test || m.kind === 'reaction' || m.kind === 'tapback') return null
  const incoming = m.direction === 'in'
  if (incoming ? m.status !== 'received' : !['sent', 'failed'].includes(m.status))
    throw Error('Unexpected message status')
  const unsupported =
    !!(m.kind && !['text', 'message'].includes(m.kind)) || !m.text?.trim() || m.text.length > 4096
  return {
    id: m.id,
    direction: m.direction,
    at: m.ts_ms,
    text: unsupported ? '' : m.text!,
    status: incoming ? 'received' : m.status === 'failed' ? 'failed' : 'sent',
    unsupported,
    service: m.service ?? 'iMessage',
    ...(!incoming && m.read_at_ms && m.read_at_ms >= m.ts_ms && m.read_at_ms <= Date.now()
      ? { delivery: 'read' as const, confirmedAt: m.read_at_ms }
      : {}),
    noHandoff: m.status === 'failed' && !m.guid && m.service !== 'SMS',
  }
}

export function createZeroSettleChannel(options: ZeroSettleOptions): ConversationChannel {
  const {
    token,
    webhookSecret,
    webhookUrl,
    line,
    lineId: assigned,
    recipient,
    pollingOnly,
  } = options
  phone.parse(line)
  phone.parse(recipient)
  if (assigned !== undefined) lineId.parse(assigned)
  if (
    line === recipient ||
    !token?.trim() ||
    (pollingOnly === true
      ? webhookUrl !== undefined || webhookSecret !== undefined
      : !webhookSecret?.trim() || new URL(webhookUrl).protocol !== 'https:')
  )
    throw Error('Invalid ZeroSettle configuration')
  const selector: Record<string, string> = assigned ? { line_id: assigned, line } : { line }
  const api = (path: string, body?: unknown) => call(token, path, body)
  const matches = (m: z.infer<typeof scope>) =>
    m.handle === recipient &&
    m.chat_id == null &&
    (m.line == null || m.line === line) &&
    (assigned ? m.line_id === assigned : m.line_id == null)
  async function account() {
    const info = z
      .object({
        handle: z.string(),
        line_id: z.string().nullish(),
        lines: z.array(assignment).optional(),
        suspension_status: z.literal('active'),
        webhook_url: pollingOnly ? z.union([z.null(), z.literal('')]) : z.literal(webhookUrl),
        optout_events: pollingOnly ? z.boolean() : z.literal(true),
        instant_typing: z.literal(false),
        typing_events: pollingOnly ? z.boolean() : z.literal(true),
      })
      .parse(await api('/line'))
    const entry = info.lines?.find((l) => l.id === assigned && l.number === line)
    const single = info.handle === line && (info.line_id ?? undefined) === assigned
    if (info.lines?.length ? !entry : !single) throw Error('ZeroSettle assignment changed')
    return entry?.group_id
  }
  async function optOuts() {
    return z
      .object({ opt_outs: z.array(z.object({ handle: z.string() })) })
      .parse(await api('/opt-outs'))
      .opt_outs.some((o) => o.handle === recipient)
  }
  async function delivery(ids: number[]) {
    const checked = z.array(id).min(1).max(100).parse(ids)
    const result = z
      .object({
        messages: z.array(
          z.object({
            id,
            status: z.string(),
            source: z.string().nullish(),
            delivered_at_ms: id.nullish(),
            read_at_ms: id.nullish(),
          }),
        ),
      })
      .parse(await api('/messages/delivery?ids=' + checked.join(',')))
    const reports = new Map<number, ConversationDelivery>()
    for (const m of result.messages) {
      if (!checked.includes(m.id)) continue
      if (reports.has(m.id)) throw Error('Duplicate receipt')
      let report: ConversationDelivery = 'unconfirmed'
      if (m.source === 'handoff') report = 'handoff'
      else if (!m.source && m.status === 'failed' && !m.delivered_at_ms && !m.read_at_ms)
        report = 'failed'
      else if (!m.source && m.status === 'delivered_as_junk') report = 'junk'
      else if (!m.source && m.status === 'delivered') {
        const delivered =
          m.delivered_at_ms && m.delivered_at_ms <= Date.now() ? m.delivered_at_ms : undefined
        if (m.read_at_ms && m.read_at_ms <= Date.now())
          report = { status: 'read', at: Math.min(delivered ?? Infinity, m.read_at_ms) }
        else if (delivered) report = { status: 'delivered', at: delivered }
      }
      reports.set(m.id, report)
    }
    return reports
  }
  return {
    identity: JSON.stringify(['zerosettle', line, assigned, recipient]),
    recipient,
    async ready() {
      const sender = await account()
      const [agent, blocked] = await Promise.all([
        api('/agent' + (sender ? '?group=' + sender : '')),
        optOuts(),
      ])
      z.object({
        managed_by: z.literal('api'),
        response_time: z.literal('dont_reply'),
        group_chat_mode: z.literal('disabled'),
        triggers: z.array(z.object({ enabled: z.literal(false) })),
      }).parse(agent)
      return blocked ? 'stopped' : 'ready'
    },
    async verify(request) {
      if (pollingOnly) throw new ConversationWebhookError(405)
      const verified = await signedEnvelope(request, webhookSecret)
      if (!verified) return null
      const { event } = verified
      if (event.event === 'contact.opted_out') {
        const contact = scope.safeParse(event.contact)
        // STOP applies to the whole account, including sibling lines.
        if (!contact.success || contact.data.handle !== recipient || contact.data.chat_id != null)
          return null
        if (contact.data.line_id && contact.data.line_id !== assigned) {
          // A sibling's STOP is account-wide, but a retired assignment can be replayed.
          const info = z.object({ lines: z.array(assignment).optional() }).parse(await api('/line'))
          if (!info.lines?.some((l) => l.id === contact.data.line_id)) {
            const list = await optOuts()
            if (!list) return null
          }
        }
        return { type: 'stop' }
      }
      if (event.event === 'typing.started' || event.event === 'typing.stopped') {
        const active = event.event === 'typing.started'
        const t = scope
          .extend({
            state: z.literal(active ? 'start' : 'stop'),
            ts_ms: id,
            direction: z.literal('in'),
          })
          .safeParse(event.typing)
        if (!t.success || !matches(t.data) || Math.abs(t.data.ts_ms - Date.now()) >= 60000)
          return null
        if (!assigned && !t.data.line) await account()
        return { type: 'typing', active, at: t.data.ts_ms }
      }
      const outbound = event.event === 'message.sent' || event.event === 'message.read'
      if (!outbound && event.event !== 'message.received') return null
      const m = row.safeParse(event.message)
      if (
        !m.success ||
        !matches(m.data) ||
        m.data.direction !== (outbound ? 'out' : 'in') ||
        m.data.status !== (outbound ? 'sent' : 'received')
      )
        return null
      const item = message(m.data)
      if (!item) return null
      if (!outbound && isConversationStop(item.text)) return { type: 'stop' }
      if (!assigned && !m.data.line) await account()
      return { type: outbound ? 'outbound' : 'message', message: item }
    },
    async history(after) {
      const params = new URLSearchParams({
        handle: recipient,
        ...selector,
        after_id: String(after),
        limit: '100',
      })
      const page = z
        .object({ messages: z.array(row).max(100), next_after_id: z.number().int().nonnegative() })
        .parse(await api('/messages?' + params))
      let through = after
      const messages: ConversationMessage[] = []
      for (const m of page.messages) {
        if (!matches(m) || m.id <= through) throw Error('Unscoped or unordered history')
        through = m.id
        const item = message(m)
        if (item) messages.push(item)
      }
      if (through !== page.next_after_id) throw Error('Incomplete history')
      return { messages, through, more: page.messages.length === 100 }
    },
    async send(text): Promise<SendResult> {
      const result = await api('/send', { ...selector, to: recipient, text })
      const refused = z
        .union([
          z.object({ status: z.literal('stopped') }),
          z.object({ status: z.literal('refused'), awaitingReply: z.boolean() }),
          z.object({ status: z.literal('failed'), id, transient: z.boolean() }),
        ])
        .safeParse(result)
      if (refused.success) return refused.data
      const ok = z
        .object({
          ok: z.literal(true),
          status: z.literal('message_sent'),
          id,
          record: scope.extend({ id, text: z.string(), direction: z.literal('out') }).optional(),
        })
        .parse(result)
      if (ok.record && (!matches(ok.record) || ok.record.text !== text || ok.record.id !== ok.id))
        throw Error('Unverified send')
      return { status: 'accepted', id: ok.id }
    },
    async receipt(messageId) {
      return (await delivery([messageId])).get(messageId) ?? 'unconfirmed'
    },
    async receipts(rows) {
      const reports = await delivery(rows.map((m) => m.id))
      // SMS fallback updates the same ID. after_id cannot see that mutation.
      const possible = rows.filter(
        (m) =>
          m.service !== 'SMS' &&
          (reports.get(m.id) === 'failed' || reports.get(m.id) === 'unconfirmed'),
      )
      if (possible.length) {
        const page = await this.history(Math.min(...possible.map((m) => m.id)) - 1)
        for (const m of page.messages) {
          if (
            m.direction !== 'out' ||
            m.status !== 'sent' ||
            !possible.some((r) => r.id === m.id && r.text === m.text)
          )
            continue
          if (m.service === 'SMS') reports.set(m.id, { status: 'unconfirmed', service: 'SMS' })
          else if (m.delivery === 'read' && m.confirmedAt)
            reports.set(m.id, { status: 'read', at: m.confirmedAt })
        }
      }
      return reports
    },
    async typing(active) {
      await api('/typing', {
        to: recipient,
        ...selector,
        state: active ? 'start' : 'stop',
        ttl_s: active ? 20 : undefined,
      })
    },
  }
}

const accountSnapshot = z.object({
  handle: phone,
  created_at: z.string().min(1),
  line_id: lineId.nullish(),
  lines: z.array(assignment).optional(),
})
async function snapshot(token: string) {
  const { handle, created_at, line_id, lines } = accountSnapshot.parse(await call(token, '/line'))
  return {
    handle,
    created_at,
    line_id: line_id ?? null,
    lines: (lines ?? []).sort((a, b) => a.id.localeCompare(b.id)),
  }
}
const quote = z.object({
  account: accountSnapshot,
  count: z.literal(1),
  plan: z.string(),
  today_cents: z.number().int().nonnegative(),
  monthly_cents: z.number().int().nonnegative(),
  available: z.boolean(),
  billing_cycle: z.string(),
  renews_at: z.string(),
  new_contacts_per_day: z.number().int().optional(),
  independent_billing: z.boolean().optional(),
})
export type ZeroSettleQuote = z.infer<typeof quote>
const pending = z.object({ pending: z.literal(true), action_url: z.string().nullable() })
export async function quoteZeroSettleLine(token: string) {
  const account = await snapshot(token)
  const data = await call(token, '/lines/quote?count=1')
  const waiting = pending.safeParse(data)
  if (waiting.success) return waiting.data
  return quote.parse({ ...z.object({}).passthrough().parse(data), account })
}

/** Read-only recovery. New rows are candidates for manual reconciliation, never proof of billing. */
export async function reconcileZeroSettlePurchase(token: string, approved: ZeroSettleQuote) {
  const prior = quote.parse(approved).account
  const current = await snapshot(token)
  if (
    current.handle !== prior.handle ||
    current.created_at !== prior.created_at ||
    (prior.line_id &&
      prior.line_id !==
        (current.line_id ?? current.lines.find((l) => l.number === current.handle)?.id))
  )
    throw Error('ZeroSettle account changed')
  return current.lines.filter(
    (l) => l.number !== prior.handle && !prior.lines?.some((p) => p.id === l.id),
  )
}

/** Paid operation. Use an owner key only in an offline provisioning process.
 * Retain the same idempotency key across interruptions. Never reset a shared webhook. */
export async function purchaseZeroSettleLine(
  token: string,
  approved: Awaited<ReturnType<typeof quoteZeroSettleLine>>,
  idempotencyKey: string,
) {
  const key = z.string().trim().min(1).max(255).parse(idempotencyKey)
  const prior = quote.parse(approved)
  const current = await quoteZeroSettleLine(token)
  if ('pending' in current) return current
  // A per-line renewal timestamp is an estimate based on the instant of quoting.
  const terms = (q: ZeroSettleQuote) =>
    JSON.stringify({ ...q, renews_at: q.billing_cycle === 'per_line' ? undefined : q.renews_at })
  if (!current.available || terms(current) !== terms(prior)) throw Error('Review a new quote')
  return z
    .union([
      z.object({ ok: z.literal(true), lines: z.tuple([assignment]) }),
      pending,
      z
        .object({ ok: z.literal(false), action_url: z.string().nullable() })
        .transform((p) => ({ pending: true as const, action_url: p.action_url })),
    ])
    .parse(await call(token, '/lines', { new_group: true }, key))
}

/** Only for a newly purchased, isolated sender. Does not change the account-wide webhook. */
export async function configureZeroSettleSender(
  token: string,
  created: z.infer<typeof assignment>,
) {
  const line = assignment.parse(created)
  const info = z.object({ lines: z.array(assignment) }).parse(await call(token, '/line'))
  const members = info.lines.filter((l) => l.group_id === line.group_id)
  if (members.length !== 1 || members[0].id !== line.id || members[0].number !== line.number)
    throw Error('Expected an isolated sender')
  await call(
    token,
    '/agent?group=' + line.group_id,
    { managed_by: 'api', response_time: 'dont_reply', group_chat_mode: 'disabled', triggers: [] },
    undefined,
    'PUT',
  )
}
