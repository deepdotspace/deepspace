/// <reference types="@cloudflare/workers-types" />
import { z } from 'zod'
import { clock } from './state'

const address = z.string().trim().min(1).max(180)
const profile = z
  .object({
    recipient: address,
    label: z.string().trim().min(1).max(100),
    instructions: z.string().trim().min(1).max(4000),
    consentAt: z.number().int().positive(),
    until: z.number().int().positive().optional(),
    objectives: z
      .array(
        z.object({
          id: z
            .string()
            .regex(/^[a-zA-Z0-9_-]{1,80}$/)
            .refine((k) => !Object.hasOwn(Object.prototype, k)),
          description: z.string().trim().min(1).max(1000),
          speakers: z
            .array(
              z
                .string()
                .regex(/^[a-zA-Z0-9_-]{1,80}$/)
                .refine((k) => !Object.hasOwn(Object.prototype, k)),
            )
            .min(1)
            .max(31)
            .optional(),
        }),
      )
      .max(32)
      .optional(),
    daily: z
      .object({
        timeZone: z.string().min(1).max(128),
        hour: z.number().int().min(0).max(23),
        minute: z.number().int().min(0).max(59).optional(),
        windowMinutes: z.number().int().min(5).max(1440).optional(),
      })
      .optional(),
  })
  .strict()
export type ConversationEnrollment = z.input<typeof profile>
export type ConversationContact = ConversationEnrollment & {
  id: string
  sender: string
  assignment?: string
  since: number
}

const prefix = 'deepspace:directory:v1:'
const lookup = prefix + 'recipient:'
const contacts = prefix + 'contact:'
const scopeKey = prefix + 'sender'
const uuid = z.string().uuid()

/** One private directory DO per sender. Keep each conversation and its alarm
 * in a separate DO keyed by the returned opaque ID. Never enroll on inbound. */
export class ConversationDirectory {
  constructor(
    private readonly storage: Pick<DurableObjectStorage, 'transaction' | 'get' | 'list'>,
    private readonly sender: string,
    private readonly assignment?: string,
  ) {
    if (assignment !== undefined && address.parse(assignment) !== assignment)
      throw Error('Invalid assignment')
    if (address.parse(sender) !== sender) throw Error('Invalid sender')
  }
  /** Owner only. Capture affirmative consent separately from the prospective
   * history boundary. A repeated address never replaces a route or clears a stop. */
  async enroll(input: ConversationEnrollment): Promise<ConversationContact> {
    return this.save(input)
  }
  /** Renew only after expiry and fresh permission. Same address and ID retain STOP, holds and channel ownership. */
  async renew(id: string, input: ConversationEnrollment) {
    return this.save(input, uuid.parse(id))
  }
  private async save(
    input: ConversationEnrollment,
    renewId?: string,
  ): Promise<ConversationContact> {
    const p = profile.parse(input)
    const now = Date.now()
    const objectives = p.objectives ?? []
    if (
      p.recipient !== input.recipient ||
      p.recipient === this.sender ||
      p.consentAt > now ||
      (p.until !== undefined && p.until <= now) ||
      new Set(objectives.map((o) => o.id)).size !== objectives.length ||
      (p.daily && !objectives.length)
    )
      throw Error('Invalid enrollment')
    if (p.daily) clock({ daily: p.daily }, now)
    const identity = JSON.stringify([this.sender, this.assignment])
    const contact = {
      ...p,
      sender: this.sender,
      assignment: this.assignment,
      id: renewId ?? crypto.randomUUID(),
      since: now,
    }
    return this.storage.transaction(async (tx) => {
      const owner = await tx.get<string>(scopeKey)
      if (owner !== undefined && owner !== identity) throw Error('Sender changed')
      const found = await tx.get<string>(lookup + p.recipient)
      if (renewId) {
        const old = await tx.get<ConversationContact>(contacts + renewId)
        if (
          found !== renewId ||
          !old?.until ||
          old.recipient !== p.recipient ||
          old.until > now ||
          p.consentAt < old.until ||
          p.consentAt <= old.consentAt
        )
          throw Error('Cannot renew contact')
      } else if (found) throw Error('Contact already exists')
      await tx.put(scopeKey, identity)
      await tx.put(lookup + p.recipient, contact.id)
      await tx.put(contacts + contact.id, contact)
      return contact
    })
  }
  async get(id: string) {
    const contact = await this.storage.get<ConversationContact>(contacts + uuid.parse(id))
    if (
      !contact ||
      contact.id !== id ||
      contact.sender !== this.sender ||
      contact.assignment !== this.assignment
    )
      throw Error('Unknown contact')
    return contact
  }
  async find(recipient: string) {
    if (address.parse(recipient) !== recipient) throw Error('Invalid recipient')
    const id = await this.storage.get<string>(lookup + recipient)
    if (!id) return null
    const contact = await this.get(id)
    if (contact.recipient !== recipient) throw Error('Contact changed')
    return contact
  }
  /** Opaque cursor, never an address. Summaries exclude instructions and full addresses. */
  async list(after?: string) {
    const rows = await this.storage.list<ConversationContact>({
      prefix: contacts,
      limit: 51,
      ...(after ? { startAfter: contacts + uuid.parse(after) } : {}),
    })
    const entries = [...rows.values()]
      .slice(0, 50)
      .map(({ sender, assignment, id, label, recipient, since, until }) => {
        if (sender !== this.sender || assignment !== this.assignment) throw Error('Sender changed')
        return {
          id,
          label,
          ending: /^\+[1-9]\d{7,14}$/.test(recipient) ? recipient.slice(-4) : undefined,
          since,
          until,
        }
      })
    return { entries, next: rows.size > 50 ? entries.at(-1)?.id : undefined }
  }
}
