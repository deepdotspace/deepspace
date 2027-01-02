import { z } from 'zod'

/** Group members are addresses on the provider and stable aliases inside the planner. */
export interface ZeroSettleMember {
  id: string
  address: string
}

export const chatId = z
  .string()
  .max(128)
  .regex(/^iMessage;\+;[^;\s]+$/)
export const emailHandle = z
  .string()
  .max(128)
  .email()
  .refine((s) => s === s.toLowerCase())
const member = z.object({
  id: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,80}$/)
    .refine((v) => !Object.hasOwn(Object.prototype, v)),
  address: z.union([z.string().regex(/^\+[1-9]\d{7,14}$/), emailHandle]),
})
const groupInfo = z.object({
  chat_id: chatId,
  participants: z.array(z.string()),
  line: z.string().nullish(),
  line_id: z.string().nullish(),
  left: z.boolean().optional(),
})
export const sentFields = {
  test: z.literal(false).nullish(),
  kind: z.enum(['message', 'text']).nullish(),
  status: z.literal('sent'),
  ts_ms: z.number().int().positive(),
}
const created = z.object({
  test: z.literal(false).nullish(),
  ok: z.literal(true),
  status: z.literal('message_sent'),
  id: z.number().int().positive(),
  chat: groupInfo,
  record: z.object({
    id: z.number().int().positive(),
    chat_id: chatId,
    handle: z.string(),
    direction: z.literal('out'),
    text: z.string(),
    ...sentFields,
    line: z.string().nullish(),
    line_id: z.string().nullish(),
  }),
})

export function roster(line: string, members: readonly ZeroSettleMember[]) {
  const list = z.array(member).min(2).max(31).parse(members)
  const byAddress = new Map(list.map((m) => [m.address, m.id]))
  if (
    byAddress.has(line) ||
    byAddress.size !== list.length ||
    new Set(byAddress.values()).size !== list.length
  )
    throw Error('Invalid group members')
  return byAddress
}

type Scope = { line: string; lineId?: string }
type Room = z.infer<typeof groupInfo>
export function onLine(config: Scope, item: { line?: string | null; line_id?: string | null }) {
  return (
    (item.line == null || item.line === config.line) &&
    (item.line_id ?? undefined) === config.lineId
  )
}
function sameMembers(expected: ReadonlyMap<string, string>, room: Room) {
  const actual = new Set(room.participants)
  return (
    !room.left &&
    actual.size === room.participants.length &&
    actual.size === expected.size &&
    [...actual].every((x) => expected.has(x))
  )
}

export function activeGroups(data: unknown, config: Scope, expected: ReadonlyMap<string, string>) {
  const { groups } = z.object({ groups: z.array(groupInfo) }).parse(data)
  if (
    config.lineId &&
    groups.some(
      (g) => !g.line_id && (!g.line || g.line === config.line) && sameMembers(expected, g),
    )
  )
    throw Error('Missing group assignment')
  if (groups.some((g) => new Set(g.participants).size !== g.participants.length))
    throw Error('Ambiguous participants')
  if (new Set(groups.map((g) => g.chat_id)).size !== groups.length) throw Error('Ambiguous group')
  return groups
    .filter((room) => onLine(config, room) && sameMembers(expected, room))
    .map((room) => room.chat_id)
}

export type ZeroSettleGroupOpening = {
  chatId: string
  opening: { id: number; text: string; at: number }
}

/** A malformed success can still represent a real send. Never retry it. */
export function parseCreated(
  value: unknown,
  config: Scope,
  expected: ReadonlyMap<string, string>,
  text: string,
): ZeroSettleGroupOpening | null {
  const result = created.safeParse(value)
  if (!result.success) return null
  const { chat, record, id } = result.data
  if (
    !sameMembers(expected, chat) ||
    !onLine(config, chat) ||
    !onLine(config, record) ||
    record.text !== text ||
    record.id !== id ||
    record.chat_id !== chat.chat_id ||
    record.handle !== chat.chat_id
  )
    return null
  return { chatId: chat.chat_id, opening: { id, at: record.ts_ms, text } }
}
