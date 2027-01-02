import { z } from 'zod'
import {
  activeGroups,
  chatId,
  emailHandle,
  onLine,
  parseCreated,
  roster,
  sentFields,
  type ZeroSettleGroupOpening,
  type ZeroSettleMember,
} from './groups'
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
  group_event: z.object({ type: z.string() }).nullish(),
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

type ZeroSettleLine = {
  token: string
  line: string
  /** Required for multi-line and recyclable assignments. Omit only on a legacy single line. */
  lineId?: string
} & (
  | { webhookSecret: string; webhookUrl: string; pollingOnly?: false }
  | { pollingOnly: true; webhookSecret?: never; webhookUrl?: never }
)

export type ZeroSettleOptions = ZeroSettleLine & {
  recipient: string
  /** Allow canonical, lowercase Apple Account handles for direct iMessages. */
  allowEmail?: boolean
}
export type ZeroSettleGroupOptions = ZeroSettleLine & { members: readonly ZeroSettleMember[] }

const replyText = z
  .string()
  .min(1)
  .max(4000)
  .refine((text) => !!text.trim())
const replySchema = z.strictObject({
  text: replyText,
  replyTo: id.optional(),
  formatting: z
    .array(
      z.strictObject({
        start: z.int().nonnegative(),
        length: id,
        styles: z
          .array(z.enum(['bold', 'italic', 'underline', 'strikethrough']))
          .min(1)
          .max(4),
      }),
    )
    .min(1)
    .max(100)
    .optional(),
  plainText: replyText.optional(),
})
export type ZeroSettleReply = z.infer<typeof replySchema>
export interface ZeroSettleChannel extends ConversationChannel {
  /** Check the current audience, then reserve locally before consuming the one-use dispatch. */
  prepareReply(reply: ZeroSettleReply): Promise<'stopped' | (() => Promise<SendResult>)>
}

function validateReply(value: ZeroSettleReply, isGroup: boolean) {
  const reply = replySchema.parse(value)
  if ((isGroup && reply.formatting) || (reply.plainText && !reply.formatting))
    throw Error('Unexpected reply formatting')
  let previous = 0
  for (const { start, length, styles } of reply.formatting ?? []) {
    const end = start + length
    const splitsPair = (i: number) =>
      /[\uD800-\uDBFF]/.test(reply.text.charAt(i - 1)) &&
      /[\uDC00-\uDFFF]/.test(reply.text.charAt(i))
    if (
      start < previous ||
      end > reply.text.length ||
      splitsPair(start) ||
      splitsPair(end) ||
      new Set(styles).size !== styles.length
    )
      throw Error('Invalid reply formatting')
    previous = end
  }
  return reply
}

// Only a definite refusal can authorize another request. Unknown or
// contradictory success fields leave the reservation unconfirmed.
const noSend = z.strictObject({
  detail: z.string().optional(),
  error: z.object({ code: z.string() }),
  ok: z.literal(false).optional(),
  delivered: z.literal(false).optional(),
  status: z.enum(['failed', 'error']).optional(),
})
class FormattingUnsupported extends Error {}

/** Positive proof that group creation was refused without a dispatch. */
export class ZeroSettleGroupRefusal extends Error {
  constructor(readonly code: string) {
    super('ZeroSettle declined group creation: ' + code)
  }
}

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
      path === '/typing'
        ? 1500
        : path === '/line'
          ? 2800
          : path === '/send' || (path === '/groups' && body)
            ? 80000
            : 10000,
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
    if (
      path === '/groups' &&
      body &&
      parsed.success &&
      !parsed.data.record &&
      [403, 409, 422, 429].includes(response.status) &&
      [
        'client_update_required',
        'recipient_opted_out',
        'new_contact_limit',
        'not_on_imessage',
        'invalid_request',
        'daily_limit',
      ].includes(parsed.data.error.code)
    )
      throw new ZeroSettleGroupRefusal(parsed.data.error.code)
    if (parsed.success && path === '/send') {
      const { error, record } = parsed.data
      if (
        !record &&
        response.status === 409 &&
        error.code === 'text_formatting_unsupported' &&
        noSend.safeParse(data).success
      )
        throw new FormattingUnsupported()
      if (
        noSend.safeParse(data).success &&
        ((response.status === 409 && error.code === 'reply_unsupported') ||
          (response.status === 404 && error.code === 'reply_target_not_found') ||
          (response.status === 422 && error.code === 'invalid_reply_to'))
      )
        return { status: 'refused', awaitingReply: false }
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
          'unknown_chat',
          'client_update_required',
          'not_on_imessage',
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
  options: { webhookSecret: string; line: string; lineId?: string; allowEmail?: boolean },
  route: (recipient: string, request: Request) => Promise<Response | null>,
  routeGroup?: (chatId: string, request: Request) => Promise<Response | null>,
  /** Also route a signed account opt-out to all enrolled groups containing this member. */
  routeMemberStop?: (member: string, request: Request) => Promise<Response | null>,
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
        : ['message.received', 'message.sent', 'message.read', 'group.event'].includes(event.event)
          ? event.message
          : null
    const parsed = scope
      .extend({ test: z.unknown().optional(), kind: z.string().nullish() })
      .safeParse(target)
    if (!parsed.success) return ignored()
    const peer = parsed.data
    const isGroup = peer.chat_id != null
    if (isGroup && (stop || !routeGroup || !chatId.safeParse(peer.chat_id).success))
      return ignored()
    const direct =
      phone.safeParse(peer.handle).success ||
      (options.allowEmail === true && emailHandle.safeParse(peer.handle).success)
    if (
      !isGroup &&
      (event.event === 'group.event' ||
        peer.handle === line ||
        (!direct && !(stop && routeMemberStop && emailHandle.safeParse(peer.handle).success)))
    )
      return ignored()
    if (peer.test || peer.kind === 'reaction' || peer.kind === 'tapback') return ignored()
    // A contact opt-out is account wide. The receiving channel checks retired assignments.
    if (
      !stop &&
      ((peer.line != null && peer.line !== line) || (peer.line_id ?? undefined) !== assigned)
    )
      return ignored()
    const forward = () =>
      new Request(request.url, {
        method: 'POST',
        body: raw,
        headers: {
          'x-zerosettle-signature': request.headers.get('x-zerosettle-signature')!,
          'content-type': 'application/json',
        },
      })
    const [response, memberStop] = await Promise.all([
      isGroup
        ? routeGroup!(chatId.parse(peer.chat_id), forward())
        : direct
          ? route(peer.handle, forward())
          : null,
      stop && routeMemberStop ? routeMemberStop(peer.handle, forward()) : null,
    ])
    if (memberStop && !memberStop.ok) return new Response(null, { status: 503 })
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
    ...(!incoming &&
    !m.chat_id &&
    m.read_at_ms &&
    m.read_at_ms >= m.ts_ms &&
    m.read_at_ms <= Date.now()
      ? { delivery: 'read' as const, confirmedAt: m.read_at_ms }
      : {}),
    noHandoff: m.status === 'failed' && !m.guid && m.service !== 'SMS',
  }
}

function connection(
  options: ZeroSettleLine,
  destinations: ReadonlyMap<string, string>,
  groupChat: boolean,
) {
  const { token, webhookSecret, webhookUrl, line, lineId: assigned, pollingOnly } = options
  phone.parse(line)
  if (assigned !== undefined) lineId.parse(assigned)
  if (
    !token?.trim() ||
    (pollingOnly === true
      ? webhookUrl !== undefined || webhookSecret !== undefined
      : !webhookSecret?.trim() || new URL(webhookUrl).protocol !== 'https:')
  )
    throw Error('Invalid ZeroSettle configuration')
  const api = (path: string, body?: unknown) => call(token, path, body)
  async function account() {
    const info = z
      .object({
        handle: z.string(),
        group_chats: z.boolean().optional(),
        line_id: z.string().nullish(),
        lines: z.array(assignment).optional(),
        suspension_status: z.literal('active'),
        webhook_url: pollingOnly ? z.union([z.null(), z.literal('')]) : z.literal(webhookUrl),
        optout_events: pollingOnly ? z.boolean() : z.literal(true),
        instant_typing: z.literal(false),
        typing_events: pollingOnly ? z.boolean() : z.literal(true),
      })
      .parse(await api('/line'))
    if (groupChat && info.group_chats !== true) throw Error('Group chats unavailable')
    const entry = info.lines?.find((l) => l.id === assigned && l.number === line)
    const single = info.handle === line && (info.line_id ?? undefined) === assigned
    if (info.lines?.length ? !entry : !single) throw Error('ZeroSettle assignment changed')
    return entry?.group_id
  }
  async function optOuts() {
    return z
      .object({ opt_outs: z.array(z.object({ handle: z.string() })) })
      .parse(await api('/opt-outs'))
      .opt_outs.some((o) => destinations.has(o.handle))
  }

  return {
    api,
    account,
    optOuts,
    groups: async () =>
      activeGroups(await api('/groups'), { line, lineId: assigned }, destinations),
    async ready(): Promise<'ready' | 'stopped'> {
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
  }
}

/** Read-only preflight for an owner-facing confirmation. Creation checks again. */
export async function checkZeroSettleGroup(options: ZeroSettleGroupOptions) {
  const client = connection(options, roster(options.line, options.members), true)
  if ((await client.ready()) !== 'ready') return 'stopped' as const
  if ((await client.groups()).length) return 'existing' as const
  return 'ready' as const
}

/** Call only after reserving one approved opener in durable storage. Creation
 * sends a message. An unconfirmed result or exception after POST is a hold,
 * never permission to start another group. */
export async function createZeroSettleGroup(
  options: ZeroSettleGroupOptions,
  opener: { text: string; name?: string },
): Promise<ZeroSettleGroupOpening | { pendingId: number } | null> {
  const { line, lineId: assigned } = options
  const { client, payload, text, members } = await (async () => {
    try {
      const members = roster(line, options.members)
      const { text, name } = z
        .object({
          text: z
            .string()
            .min(1)
            .max(4000)
            .refine((v) => v === v.trim()),
          name: z.string().trim().min(1).max(60).optional(),
        })
        .parse(opener)
      const client = connection(options, members, true)
      if ((await client.ready()) !== 'ready')
        throw new ZeroSettleGroupRefusal('recipient_opted_out')
      if ((await client.groups()).length) throw new ZeroSettleGroupRefusal('existing_group')
      const payload = { to: [...members.keys()], text, name, line, line_id: assigned }

      return { client, payload, text, members }
    } catch (error) {
      if (error instanceof ZeroSettleGroupRefusal) throw error
      throw new ZeroSettleGroupRefusal('preflight_unavailable')
    }
  })()
  const result = await client.api('/groups', payload)
  const pending = z
    .object({
      ok: z.literal(true),
      status: z.literal('group_unconfirmed'),
      record: z.object({
        id,
        text: z.literal(text),
        direction: z.literal('out'),
        ...sentFields,
        line: z.string().nullish(),
        line_id: z.string().nullish(),
      }),
    })
    .safeParse(result)
  if (pending.success && onLine({ line, lineId: assigned }, pending.data.record))
    return { pendingId: pending.data.record.id }
  return parseCreated(result, { line, lineId: assigned }, members, text)
}

/** Read-only reconciliation. Confirm the exact chat, roster, line, first sent
 * text and reservation interval. Never infer a match from a label. */
export async function findZeroSettleGroup(
  options: ZeroSettleGroupOptions,
  reservation: { text: string; since: number; until: number; pendingId?: number },
): Promise<ZeroSettleGroupOpening | null> {
  const { line, lineId: assigned } = options
  const { text, since, until, pendingId } = z
    .object({ text: z.string().min(1), since: id, until: id, pendingId: id.optional() })
    .parse(reservation)
  const members = roster(line, options.members)
  const client = connection(options, members, true)
  if ((await client.ready()) !== 'ready') return null
  const rooms = await client.groups()
  if (rooms.length !== 1) return null
  const room = rooms[0]
  const params = new URLSearchParams({ chat_id: room, after_id: '0', limit: '100' })
  const page = z
    .object({ messages: z.array(row).max(100), next_after_id: z.number().int().nonnegative() })
    .parse(await client.api('/messages?' + params))
  let last = 0
  for (const r of page.messages) {
    if (
      r.id <= last ||
      r.chat_id !== room ||
      !onLine({ line, lineId: assigned }, r) ||
      r.ts_ms < since ||
      (r.kind !== 'group_event' &&
        (r.direction === 'in'
          ? !members.has(r.handle) || r.status !== 'received'
          : r.handle !== room || !['sent', 'failed'].includes(r.status))) ||
      (r.kind === 'group_event' &&
        !['renamed', 'photo_changed'].includes(r.group_event?.type ?? ''))
    )
      return null
    last = r.id
  }
  if (page.next_after_id !== last) return null
  const m = page.messages.find((r) => r.kind !== 'group_event' && !r.test)
  if (
    !m ||
    (m.kind && !['message', 'text'].includes(m.kind)) ||
    m.direction !== 'out' ||
    m.status !== 'sent' ||
    m.chat_id !== room ||
    m.handle !== room ||
    m.text !== text ||
    (pendingId !== undefined && m.id !== pendingId) ||
    m.ts_ms < since ||
    m.ts_ms > until ||
    !onLine({ line, lineId: assigned }, m)
  )
    return null
  return { chatId: room, opening: { id: m.id, at: m.ts_ms, text } }
}

export function createZeroSettleChannel(options: ZeroSettleOptions): ZeroSettleChannel {
  const recipient =
    options.allowEmail === true
      ? z.union([phone, emailHandle]).parse(options.recipient)
      : phone.parse(options.recipient)
  if (recipient === options.line) throw Error('Invalid ZeroSettle configuration')
  return channel(options, recipient)
}

export function createZeroSettleGroupChannel(
  options: ZeroSettleGroupOptions & ZeroSettleGroupOpening,
): ZeroSettleChannel {
  const opening = z.object({ id, at: id, text: z.string().min(1).max(4000) }).parse(options.opening)
  return channel(
    options,
    chatId.parse(options.chatId),
    roster(options.line, options.members),
    Object.freeze(opening),
  )
}

function channel(
  options: ZeroSettleLine,
  recipient: string,
  members?: Map<string, string>,
  opening?: ZeroSettleGroupOpening['opening'],
): ZeroSettleChannel {
  const { line, lineId: assigned, pollingOnly, webhookSecret } = options
  const session = connection(options, members ?? new Map([[recipient, recipient]]), !!members)
  const { api, account, optOuts } = session
  const selector: Record<string, string> = assigned ? { line_id: assigned, line } : { line }
  const target = members ? { chat_id: recipient } : { ...selector, to: recipient }
  const matches = (m: z.infer<typeof scope>, out = false) =>
    onLine({ line, lineId: assigned }, m) &&
    (members
      ? m.chat_id === recipient && (out ? m.handle === recipient : members.has(m.handle))
      : m.handle === recipient && m.chat_id == null)
  const decode = (m: Row) => {
    const item = message(m)
    if (members && item?.direction === 'in') item.speaker = members.get(m.handle)
    return item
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
  async function ready(): Promise<'ready' | 'stopped'> {
    if ((await session.ready()) === 'stopped') return 'stopped'
    if (members && !(await session.groups()).includes(recipient)) return 'stopped'
    return 'ready'
  }
  async function prepareReply(value: ZeroSettleReply) {
    const { text, replyTo, formatting, plainText } = validateReply(value, !!members)
    if ((await ready()) === 'stopped') return 'stopped' as const
    let used = false
    return async () => {
      if (used) throw Error('Dispatch already consumed')
      used = true
      try {
        return await dispatch(formatting ? text : text.trim(), replyTo, formatting)
      } catch (error) {
        // A definite unsupported-format refusal created no row. Never retry an ambiguous send.
        if (!(error instanceof FormattingUnsupported) || !formatting || !plainText) throw error
        return dispatch(plainText.trim(), replyTo)
      }
    }
  }
  async function dispatch(
    text: string,
    replyTo?: number,
    formatting?: ZeroSettleReply['formatting'],
  ): Promise<SendResult> {
    const result = await api('/send', {
      ...target,
      text,
      reply_to: replyTo,
      text_formatting: formatting,
    })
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
        test: z.literal(false).nullish(),
        record: scope
          .extend({
            id,
            text: z.string(),
            direction: z.literal('out'),
            status: z.literal('sent').optional(),
            test: z.literal(false).nullish(),
            reply_to: z.object({ id: id.nullish() }).nullish(),
          })
          .optional(),
      })
      .parse(result)
    if (
      members &&
      !z
        .object({ test: z.literal(false).nullish(), record: z.object(sentFields) })
        .safeParse(result).success
    )
      throw Error('Invalid group send receipt')
    if (replyTo !== ok.record?.reply_to?.id) throw Error('Unverified reply target')
    if (
      ok.record &&
      (!matches(ok.record, true) || ok.record.text !== text || ok.record.id !== ok.id)
    )
      throw Error('Unverified send')
    return { status: 'accepted', id: ok.id }
  }
  return {
    identity: members
      ? JSON.stringify([
          'zerosettle-group',
          line,
          assigned,
          recipient,
          [...members].sort(([a], [b]) => (a < b ? -1 : 1)),
          opening,
        ])
      : JSON.stringify(['zerosettle', line, assigned, recipient]),
    ...(members ? { speakers: Object.freeze([...members.values()]), opening } : {}),
    recipient,
    ready,
    prepareReply,
    ...(members ? { prepareSend: (text: string) => prepareReply({ text }) } : {}),
    async verify(request) {
      if (pollingOnly) throw new ConversationWebhookError(405)
      const verified = await signedEnvelope(request, webhookSecret)
      if (!verified) return null
      const { event } = verified
      if (event.event === 'contact.opted_out') {
        const contact = scope.safeParse(event.contact)
        // STOP applies to the whole account, including sibling lines.
        if (
          !contact.success ||
          (members ? !members.has(contact.data.handle) : contact.data.handle !== recipient) ||
          contact.data.chat_id != null
        )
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
        return {
          type: 'typing',
          active,
          at: t.data.ts_ms,
          ...(members ? { speaker: members.get(t.data.handle) } : {}),
        }
      }
      if (members && event.event === 'group.event') {
        const m = row.safeParse(event.message)
        if (
          !m.success ||
          m.data.chat_id !== recipient ||
          !onLine({ line, lineId: assigned }, m.data) ||
          m.data.test ||
          m.data.kind !== 'group_event' ||
          m.data.ts_ms < opening!.at
        )
          return null
        if (['renamed', 'photo_changed'].includes(m.data.group_event?.type ?? '')) return null
        return { type: 'stop' }
      }
      const outbound = event.event === 'message.sent' || event.event === 'message.read'
      if (!outbound && event.event !== 'message.received') return null
      const m = row.safeParse(event.message)
      if (
        !m.success ||
        !matches(m.data, outbound) ||
        m.data.direction !== (outbound ? 'out' : 'in') ||
        m.data.status !== (outbound ? 'sent' : 'received')
      )
        return null
      const item = decode(m.data)
      if (!item) return null
      if (!outbound && isConversationStop(item.text)) return { type: 'stop' }
      if (!assigned && !m.data.line) await account()
      return { type: outbound ? 'outbound' : 'message', message: item }
    },
    async history(after) {
      const params = new URLSearchParams({
        ...(members ? { chat_id: recipient } : { handle: recipient, ...selector }),
        after_id: String(after),
        limit: '100',
      })
      const page = z
        .object({ messages: z.array(row).max(100), next_after_id: z.number().int().nonnegative() })
        .parse(await api('/messages?' + params))
      let through = after
      const messages: ConversationMessage[] = []
      for (const m of page.messages) {
        if (m.id <= through) throw Error('Unordered history')
        through = m.id
        if (
          members &&
          m.kind === 'group_event' &&
          m.chat_id === recipient &&
          onLine({ line, lineId: assigned }, m)
        ) {
          if (
            !m.test &&
            m.ts_ms >= opening!.at &&
            !['renamed', 'photo_changed'].includes(m.group_event?.type ?? '')
          )
            return { messages: [], through: after, more: false, stopped: true }
          continue
        }
        if (!matches(m, m.direction === 'out')) throw Error('Unscoped history')
        if (
          opening &&
          m.id === opening.id &&
          (m.direction !== 'out' || m.text !== opening.text || m.status !== 'sent')
        )
          throw Error('Opening mismatch')
        const item = decode(m)
        if (item) messages.push(item)
      }
      if (through !== page.next_after_id) throw Error('Incomplete history')
      return { messages, through, more: page.messages.length === 100 }
    },
    async send(text) {
      if (members && (await ready()) !== 'ready') return { status: 'stopped' }
      return dispatch(text)
    },
    async receipt(messageId) {
      if (members) return 'unconfirmed'
      return (await delivery([messageId])).get(messageId) ?? 'unconfirmed'
    },
    async receipts(rows) {
      // The delivery API excludes group messages. Acceptance is the last
      // provider proof available. Never infer that every member read it.
      if (members) return new Map()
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
        ...target,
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
