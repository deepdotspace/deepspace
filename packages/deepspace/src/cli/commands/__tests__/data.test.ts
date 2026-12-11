import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import data from '../data'

vi.mock('../../auth', () => ({ ensureToken: async () => 'owner-token' }))
const app = 'app_01HZXYABCDEFGHJKMNPQRSTVWX'
const commands = data.subCommands as Record<
  'export' | 'sql',
  {
    run: (ctx: { args: Record<string, unknown> }) => Promise<void>
  }
>
let dir: string
let archive: Uint8Array<ArrayBuffer>
let request: ReturnType<typeof vi.fn>
async function run(name: 'export' | 'sql', args: Record<string, unknown>) {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  await commands[name].run({ args: { app, json: true, ...args } })
  return JSON.parse(output.mock.lastCall![0])
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'room-export-test-'))
  // inventory exists in main.sqlite. Its only row is in the committed WAL.
  archive = Uint8Array.from(await readFile(new URL('./fixtures/room-wal.zip', import.meta.url)))
  request = vi.fn(async () => new Response(archive))
  vi.stubGlobal('fetch', request)
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  process.exitCode = undefined
})

it('publishes one standalone file including committed WAL rows', async () => {
  const out = join(dir, 'data.sqlite')
  expect(await run('export', { out })).toMatchObject({
    ok: true,
    appId: app,
    room: null,
    path: out,
  })
  expect(new URL(request.mock.calls[0][0]).searchParams.has('room')).toBe(false)
  expect(await readdir(dir)).toEqual(['data.sqlite'])
  const db = new DatabaseSync(out, { readOnly: true })
  try {
    expect(db.prepare('SELECT name FROM inventory').get()).toEqual({ name: 'bolts' })
  } finally {
    db.close()
  }
})
it('preserves an existing output file', async () => {
  const out = join(dir, 'existing.sqlite')
  await writeFile(out, 'existing')
  expect(await run('export', { out })).toMatchObject({ code: 'output_exists' })
  expect(await readFile(out, 'utf8')).toBe('existing')
})
it('cleans up partial exports without publishing them', async () => {
  archive = Uint8Array.from(
    await readFile(new URL('./fixtures/room-incomplete.zip', import.meta.url)),
  )
  expect(await run('export', { out: join(dir, 'out.sqlite') })).toMatchObject({
    code: 'incomplete_snapshot',
  })
  expect(await readdir(dir)).toEqual([])
})
it('passes only the room to the server and preserves large SQLite integers', async () => {
  const room = 'chat:room+&one'
  expect(await run('sql', { room, query: 'SELECT * FROM inventory;' })).toMatchObject({
    ok: true,
    room,
    truncated: false,
    rows: [{ name: 'bolts', qty: '9007199254740993' }],
  })
  const url = new URL(request.mock.calls[0][0])
  expect(url.pathname).toBe(`/api/apps/${app}/data/export`)
  expect([...url.searchParams]).toEqual([['room', room]])
})
it('bounds local output and reports truncation', async () => {
  const result = await run('sql', {
    query:
      'WITH RECURSIVE t(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM t WHERE x < 1002) SELECT x FROM t',
  })
  expect(result.truncated).toBe(true)
  expect(result.rows).toHaveLength(1000)
})
it.each(['UPDATE inventory SET qty=0', 'SELECT 1; SELECT 2'])(
  'refuses a non-query or multiple statements',
  async (query) => {
    expect(await run('sql', { query })).toMatchObject({ code: 'invalid_query' })
  },
)

const writeResult = { columns: [], rows: [], rowsRead: 1, rowsWritten: 1, truncated: false }

it('sends an explicit write once using the selected room and owner credential', async () => {
  const room = 'team:room+&one'
  const query = "UPDATE inventory SET name='fasteners' WHERE name='bolts'"
  request.mockResolvedValueOnce(Response.json(writeResult))
  expect(await run('sql', { room, write: true, query })).toEqual({
    ok: true,
    appId: app,
    room,
    ...writeResult,
  })
  expect(request).toHaveBeenCalledTimes(1)
  const [target, init] = request.mock.calls[0]
  const url = new URL(target)
  expect(url.pathname).toBe(`/api/apps/${app}/data/sql`)
  expect([...url.searchParams]).toEqual([['room', room]])
  expect(init).toMatchObject({
    method: 'POST',
    headers: { Authorization: 'Bearer owner-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql: query }),
    redirect: 'error',
  })
})

it('executes an explicit live SELECT and preserves duplicate column names in JSON', async () => {
  const result = {
    columns: ['x', 'x'],
    rows: [[null, [0, 255]]],
    rowsRead: 0,
    rowsWritten: 0,
    truncated: false,
  }
  request.mockResolvedValueOnce(Response.json(result))
  expect(await run('sql', { write: true, query: "SELECT NULL AS x, x'00ff' AS x" })).toEqual({
    ok: true,
    appId: app,
    room: null,
    ...result,
  })
  expect(new URL(request.mock.calls[0][0]).search).toBe('')
})

it('reports precision loss while preserving the successful write result', async () => {
  const result = {
    ...writeResult,
    columns: ['n'],
    rows: [[2 ** 53]],
    precisionWarning: 'Server warning',
  }
  const query = 'UPDATE inventory SET qty=qty+1 RETURNING qty'
  request.mockResolvedValueOnce(Response.json(result))
  expect(await run('sql', { write: true, query })).toEqual({
    ok: true,
    appId: app,
    room: null,
    ...result,
  })

  request.mockResolvedValueOnce(Response.json(result))
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  await commands.sql.run({ args: { app, query, write: true } })
  expect(log.mock.calls.slice(-2)).toEqual([
    ['Rows read: 1  Rows written: 1'],
    [
      'Live SQL may round large numeric results. Use CAST(column AS TEXT) in a SELECT for exact integers.',
    ],
  ])
})

it('rejects extra positional arguments before a live write', async () => {
  const query = 'UPDATE inventory SET qty=qty+1'
  expect(await run('sql', { write: true, query, _: [query, 'WHERE', 'qty=0'] })).toMatchObject({
    ok: false,
    code: 'invalid_query',
  })
  expect(request).not.toHaveBeenCalled()
})

it('prints the write counts for a statement without result rows', async () => {
  request.mockResolvedValueOnce(Response.json(writeResult))
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  await commands.sql.run({ args: { app, query: 'UPDATE inventory SET qty=0', write: true } })
  expect(log.mock.calls).toEqual([['Rows read: 1  Rows written: 1']])
})

it('escapes server text in column names and values for human output', async () => {
  request.mockResolvedValueOnce(
    Response.json({
      columns: ['x\nname', 'blob'],
      rows: [['one\rline', [0, 255]]],
      rowsRead: 7,
      rowsWritten: 0,
      truncated: true,
    }),
  )
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  await commands.sql.run({ args: { app, query: 'SELECT * FROM inventory', write: true } })
  expect(log.mock.calls).toEqual([
    ['x\\x0aname\tblob'],
    ["one\\x0dline\tx'00ff'"],
    ['Rows read: 7  Rows written: 0'],
    ['Result truncated.'],
  ])
})

it.each([
  () => Promise.reject(new TypeError('socket closed')),
  () => Promise.resolve(new Response('gateway error', { status: 502 })),
  () => Promise.resolve(new Response('not JSON')),
  () => Promise.resolve(Response.json({})),
])('reports an ambiguous outcome without repeating the write', async (reply) => {
  request.mockImplementationOnce(reply)
  expect(await run('sql', { query: 'UPDATE inventory SET qty=qty+1', write: true })).toMatchObject({
    ok: false,
    code: 'sql_outcome_unknown',
  })
  expect(request).toHaveBeenCalledTimes(1)
})

it('preserves a membership refusal from the live service', async () => {
  request.mockResolvedValueOnce(
    Response.json(
      { code: 'not_app_owner_or_collaborator', error: 'Room data requires app owner or collaborator access.' },
      { status: 403 },
    ),
  )
  expect(await run('sql', { query: 'UPDATE inventory SET qty=1', write: true })).toMatchObject({
    ok: false,
    code: 'not_app_owner_or_collaborator',
  })
  expect(request).toHaveBeenCalledTimes(1)
})
