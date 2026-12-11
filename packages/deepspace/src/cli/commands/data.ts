import { defineCommand } from 'citty'
import { link, lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isLiveSqlResult, LIVE_SQL_PRECISION_WARNING } from '../../shared/live-sql'
import { ensureToken } from '../auth'
import { DEPLOY_URL } from '../env'
import { ApiError, apiFetch, apiFetchResponse } from '../lib/api'
import { displayText } from '../lib/cli-format'
import { resolveAppTarget } from '../lib/app-target'
import { defineDeepspaceCommand, Refusal } from '../lib/command'
import { unpackRoomSnapshot } from '../lib/room-snapshot'

const targetArgs = {
  app: { type: 'string', description: 'App id or live name (defaults to the current app)' },
  room: { type: 'string', description: 'Record room name (defaults to the app-wide room)' },
} as const

async function resolveDataTarget(args: Record<string, unknown>, endpoint: 'export' | 'sql') {
  const token = await ensureToken()
  const appId = await resolveAppTarget(DEPLOY_URL, token, args.app as string | undefined)
  const room = typeof args.room === 'string' ? args.room : null
  const search = room === null ? '' : `?${new URLSearchParams({ room })}`
  return { token, appId, room, url: `/api/apps/${appId}/data/${endpoint}${search}` }
}

async function withSnapshot<T>(
  args: Record<string, unknown>,
  operation: 'export' | 'sql',
  consume: (
    path: string,
    target: { appId: string; room: string | null; outputPath: string },
  ) => Promise<T>,
): Promise<T> {
  const { token, appId, room, url } = await resolveDataTarget(args, 'export')
  const outputPath = resolve(String(args.out ?? `${appId}.sqlite`))
  if (operation === 'export') {
    // A leftover SQLite journal next to a new main file could replay unrelated
    // data on the user's first open. Treat the entire destination as occupied.
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try {
        await lstat(outputPath + suffix)
        throw new Refusal(
          'The SQLite destination already exists. Choose a new path with --out.',
          'output_exists',
        )
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      }
    }
  }
  const dir = await mkdtemp(
    join(operation === 'export' ? dirname(outputPath) : tmpdir(), '.deepspace-data-'),
  )
  try {
    const response = await apiFetchResponse(DEPLOY_URL, token, url)
    const path = await unpackRoomSnapshot(response, dir)
    return await consume(path, { appId, room, outputPath })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const dataExport = defineDeepspaceCommand({
  meta: { name: 'export', description: 'Save a record room as a standalone SQLite database' },
  args: {
    ...targetArgs,
    out: { type: 'string', description: 'New file to create (default <appId>.sqlite)' },
  },
  run({ args }) {
    return withSnapshot(args, 'export', async (path, { appId, room, outputPath }) => {
      // Same filesystem: publish the complete database atomically without overwriting any file.
      try {
        await link(path, outputPath)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Refusal(
            'The output file already exists. Choose a new path with --out.',
            'output_exists',
          )
        }
        throw e
      }
      if (!args.json)
        console.log(displayText(`Exported ${room ?? 'app-wide room'} to ${outputPath}`))
      return { data: { appId, room, path: outputPath } }
    })
  },
})

function sqlOutcomeUnknown() {
  return new Refusal(
    'The service did not confirm the live SQL result. Check the affected rows with a live SELECT using data sql --write before repeating a write.',
    'sql_outcome_unknown',
  )
}

async function runLiveSql(args: Record<string, unknown>) {
  if (Array.isArray(args._) && args._.length > 1) {
    throw new Refusal('Supply one SQL statement as a single quoted argument.', 'invalid_query')
  }
  const { token, appId, room, url } = await resolveDataTarget(args, 'sql')
  let result: unknown
  try {
    // An unconfirmed write may have committed. Allow the usual pre-auth 401
    // refresh, but never replay the statement after a redirect or transport failure.
    result = await apiFetch<unknown>(DEPLOY_URL, token, url, {
      method: 'POST',
      redirect: 'error',
      body: JSON.stringify({ sql: args.query }),
    })
  } catch (err) {
    if (
      err instanceof ApiError &&
      err.apiPath === url &&
      (err.status === 0 || err.code === 'invalid_response' || err.code === 'server_error')
    ) {
      throw sqlOutcomeUnknown()
    }
    throw err
  }
  if (!isLiveSqlResult(result)) throw sqlOutcomeUnknown()
  const { columns, rows, rowsRead, rowsWritten, truncated, precisionWarning } = result
  if (!args.json) {
    if (columns.length) console.log(columns.map(displayText).join('\t'))
    for (const row of rows) {
      const cells = row.map((value) => {
        if (typeof value === 'string') return displayText(value)
        if (Array.isArray(value)) return `x'${Buffer.from(value).toString('hex')}'`
        return value === null ? 'NULL' : String(value)
      })
      console.log(cells.join('\t'))
    }
    console.log(`Rows read: ${rowsRead}  Rows written: ${rowsWritten}`)
    if (truncated) console.log('Result truncated.')
    if (precisionWarning) console.log(LIVE_SQL_PRECISION_WARNING)
  }
  return {
    data: { appId, room, columns, rows, rowsRead, rowsWritten, truncated, precisionWarning },
  }
}

const dataSql = defineDeepspaceCommand({
  meta: { name: 'sql', description: 'Query a read-only snapshot, or run live SQL with --write' },
  args: {
    ...targetArgs,
    write: {
      type: 'boolean',
      description: 'Execute one statement on the live record room, allowing writes',
    },
    query: { type: 'positional', required: true, description: 'One SQL statement' },
  },
  run({ args }) {
    if (args.write === true) return runLiveSql(args)
    return withSnapshot(args, 'sql', async (path, { appId, room }) => {
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
        // SQLite parses the input as a table-producing query. This also keeps
        // connection or filesystem commands out of this read-only CLI verb.
        const query = String(args.query).trim().replace(/;$/, '')
        const sql = `SELECT * FROM (\n${query}\n)`
        const stmt = db.prepare(sql)
        if (sql !== stmt.sourceSQL) {
          throw new Refusal('Supply one SQL statement.', 'invalid_query')
        }
        stmt.setReadBigInts(true)
        const rows: Record<string, unknown>[] = []
        let bytes = 0
        let truncated = false
        for (const record of stmt.iterate()) {
          const row = Object.fromEntries(
            Object.entries(record).map(([key, value]) => {
              if (typeof value === 'bigint') {
                const n = Number(value)
                return [key, Number.isSafeInteger(n) ? n : value.toString()]
              }
              return [
                key,
                value instanceof Uint8Array
                  ? { base64: Buffer.from(value).toString('base64') }
                  : value,
              ]
            }),
          )
          bytes += Buffer.byteLength(JSON.stringify(row))
          if (rows.length >= 1000 || bytes > 4 * 1024 * 1024) {
            truncated = true
            break
          }
          rows.push(row)
        }
        if (!args.json) {
          console.table(rows)
          if (truncated)
            console.log('Result truncated. Use data export to work with the full snapshot.')
        }
        return { data: { appId, room, rows, truncated } }
      } catch (e) {
        if (e instanceof Refusal) throw e
        throw new Refusal(e instanceof Error ? e.message : 'SQLite query failed.', 'invalid_query')
      } finally {
        db.close()
      }
    })
  },
})

export default defineCommand({
  meta: { name: 'data', description: 'Inspect, edit or export record rooms as an app owner or collaborator' },
  subCommands: { export: dataExport, sql: dataSql },
})
