import { expect, it } from 'vitest'
import { ConversationDirectory } from '..'

function fixture(failCommit = false) {
  let data = new Map<string, unknown>()
  let tail = Promise.resolve()
  const storage = {
    get: async (key: string) => structuredClone(data.get(key)),
    put: async (k: string, v: unknown) => {
      data.set(k, structuredClone(v))
    },
    list: async ({
      prefix,
      limit,
      startAfter = '',
    }: {
      prefix: string
      limit: number
      startAfter?: string
    }) =>
      new Map(
        [...data]
          .filter(([k]) => k.startsWith(prefix) && k > startAfter)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .slice(0, limit),
      ),
    transaction<T>(fn: (s: unknown) => Promise<T>) {
      const next = tail.then(async () => {
        const temp = new Map(data)
        const result = await fn({
          ...storage,
          put: async (k: string, v: unknown) => {
            if (failCommit && k.includes(':contact:')) throw Error('Interrupted')
            temp.set(k, structuredClone(v))
          },
        })
        data = temp
        return result
      })
      tail = next.then(
        () => {},
        () => {},
      )
      return next
    },
  }
  return (sender = 'line', assignment?: string) =>
    new ConversationDirectory(storage as unknown as DurableObjectStorage, sender, assignment)
}
const example = {
  recipient: '+12025550123',
  label: 'Reader',
  instructions: 'Follow up on the book',
  consentAt: 1,
}

it('persists separate contacts, denies duplicates and never enrolls a stranger on lookup', async () => {
  const open = fixture()
  const d = open()
  expect(await d.find(example.recipient)).toBeNull()
  const results = await Promise.allSettled([
    d.enroll(example),
    open().enroll({ ...example, label: 'Other' }),
  ])
  expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
  const reader = await open().find(example.recipient)
  const peer = await d.enroll({
    ...example,
    recipient: '+12025550199',
    daily: { hour: 10, timeZone: 'Asia/Tokyo' },
    objectives: [{ id: 'visit', description: 'Visit confirmed' }],
  })
  expect(reader?.since).toBeGreaterThan(example.consentAt)
  expect(peer.id).not.toBe(reader?.id)
  expect(await open().get(peer.id)).toEqual(peer)
  await expect(open('changed').get(peer.id)).rejects.toThrow()
  await expect(open('changed').enroll({ ...example, recipient: 'new' })).rejects.toThrow()
})
it('paginates by opaque id without exposing addresses or instructions', async () => {
  const d = fixture()()
  for (let i = 0; i < 53; i++)
    await d.enroll({ ...example, recipient: 'person-' + i + '@example.org' })
  const page = await d.list(),
    end = await d.list(page.next)
  expect(page.entries).toHaveLength(50)
  expect(end.entries).toHaveLength(3)
  expect(new Set([...page.entries, ...end.entries].map((e) => e.id)).size).toBe(53)
  expect(JSON.stringify(page)).not.toContain('example.org')
  expect(JSON.stringify(page)).not.toContain(example.instructions)
  expect(end.next).toBeUndefined()
})
it('refuses invalid routing, missing consent, expired permission and unusable schedules before persistence', async () => {
  const d = fixture()()
  for (const patch of [
    { recipient: 'line' },
    { recipient: ' x ' },
    { consentAt: 0 },
    { consentAt: Date.now() + 100000 },
    { until: 1 },
    { daily: { timeZone: 'UTC', hour: 1 } },
    {
      daily: { timeZone: 'unknown', hour: 10 },
      objectives: [{ id: 'topic', description: 'topic' }],
    },
    { objectives: [{ id: 'constructor', description: 'topic' }] },
    { objectives: Array(2).fill({ id: 'topic', description: 'topic' }) },
  ])
    await expect(d.enroll({ ...example, ...patch })).rejects.toThrow()
  expect((await d.list()).entries).toHaveLength(0)
})

it('retains stable identities across renewed consent and rejects assignment changes', async () => {
  const open = fixture()
  const d = open('line', 'a')
  const p = { ...example, recipient: 'abc', until: Date.now() + 1000 }
  const contact = await d.enroll(p)
  expect((await d.list()).entries[0].ending).toBeUndefined()
  await expect(open('line', 'b').get(contact.id)).rejects.toThrow()
  await expect(d.renew(contact.id, example)).rejects.toThrow()
  const time = Date.now
  try {
    Date.now = () => p.until + 1000
    await expect(d.renew(contact.id, { ...p, until: undefined })).rejects.toThrow()
    await expect(d.renew(contact.id, { ...example, consentAt: p.until })).rejects.toThrow()
    const renewed = await d.renew(contact.id, { ...p, until: undefined, consentAt: p.until })
    expect(renewed.id).toBe(contact.id)
    expect(renewed.since).toBeGreaterThan(contact.since)
  } finally {
    Date.now = time
  }
})

it('rolls back the address index if the contact write fails', async () => {
  const d = fixture(true)()
  await expect(d.enroll(example)).rejects.toThrow('Interrupted')
  expect(await d.find(example.recipient)).toBeNull()
})

it('retains explicit speaker restrictions on persisted objectives', async () => {
  const open = fixture()
  const objectives = [{id:'visit',description:'Visit confirmed',speakers:['alex']}]
  const enrolled = await open().enroll({...example,objectives})
  expect((await open().get(enrolled.id)).objectives).toEqual(objectives)
})
