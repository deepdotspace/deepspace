/**
 * `deepspace activity` — the app's coordination feed: pushes, workspace
 * lifecycle and releases, merged and cursored. This is how an
 * agent answers "did trunk move / did a workspace land / did someone
 * deploy?" without cloning anything.
 *
 *   deepspace activity [--since <cursor|now>] [--limit N] [--json]
 *   deepspace activity --follow          # poll loop (Ctrl-C to stop)
 *
 * Agents own their cursor: keep the returned value and pass it back as
 * `--since`. Follow starts at "now" unless an explicit cursor is supplied,
 * then streams one NDJSON record per fact. There is deliberately no shared
 * machine cursor for sibling agents to consume from each other.
 *
 * Defined with the command runtime (lib/command.ts): `--json`, the envelope,
 * the slug, and the exit codes come from there, not from this file. The one
 * exception is `--follow --json`, a documented NDJSON *stream* that never
 * returns — it emits a ready frame, then one frame per activity or transport
 * error.
 */

import * as p from '@clack/prompts'
import { displayText } from '../lib/cli-format'
import { ensureToken } from '../auth'
import { resolveAppTarget, assertAppTargetResolvable } from '../lib/app-target'
import { deployBaseUrl } from '../lib/vc-remote'
import { releaseSourceLabel, repoApi, type RemoteActivityEvent } from '../lib/repo-api'
import { actorLabels } from '../lib/actor-labels'
import { parseLimitArg, parseCursorArg } from '../lib/citty-args'
import { defineDeepspaceCommand, Refusal } from '../lib/command'
import { errorCode } from '../lib/cli-errors'
import { createSpinner, type Spinner } from '../lib/spinner'

const FOLLOW_INTERVAL_MS = 5_000

/** landedOid → workspace id for a page of events. A land reaches the feed as
 *  a trunk `push` followed by `workspace.landed`, and the undifferentiated
 *  push reads as someone pushing directly to trunk (a live study's only
 *  misreading of shared state). Correlating within the page labels it. */
export function landIndex(events: RemoteActivityEvent[]): Map<string, string> {
  const m = new Map<string, string>()
  for (const e of events) {
    if (e.kind !== 'workspace.landed') continue
    const s = (e.summary ?? {}) as Record<string, unknown>
    if (typeof s.landedOid === 'string' && e.subjectId) m.set(s.landedOid, e.subjectId)
  }
  return m
}

type EventSummary = Record<string, unknown>
type EventDetail = (e: RemoteActivityEvent, s: EventSummary, lands?: Map<string, string>) => string

const shortOid = (oid: unknown) => (typeof oid === 'string' ? oid.slice(0, 10) : '?')
// The all-zero OID is git's deletion sentinel, not a commit tip.
const isZeroOid = (oid: unknown) => typeof oid === 'string' && /^0{40}$/.test(oid)
const quotedTask = (s: EventSummary) => `"${String(s.task ?? '')}"`

function pushDetail(_e: RemoteActivityEvent, s: EventSummary, lands?: Map<string, string>): string {
  const refs = Array.isArray(s.refs) ? (s.refs as Array<{ ref?: string; newOid?: string }>) : []
  const moved = refs
    .map((r) => {
      const name = String(r.ref ?? '').replace('refs/heads/', '')
      return isZeroOid(r.newOid) ? `deleted ${name}` : `${name} → ${shortOid(r.newOid)}`
    })
    .join(', ')
  const landWs = refs
    .map((r) => (typeof r.newOid === 'string' ? lands?.get(r.newOid) : undefined))
    .find(Boolean)
  return landWs ? `${moved} (land of ${landWs})` : moved
}

/**
 * Names WHICH workspace (the event's SUBJECT — the same source landIndex
 * reads) and what it is FOR (`task`, recorded since 0.28.2; older events lack
 * it). Changed-file counts are client-side diffs by design.
 */
function syncedDetail(e: RemoteActivityEvent, s: EventSummary): string {
  const subject = e.subjectId ? `${e.subjectId} ` : ''
  const task = typeof s.task === 'string' && s.task ? `"${s.task}" ` : ''
  return `${subject}${task}→ ${shortOid(s.headOid)}`
}

/**
 * The feed event carries the same source the release row does, so a
 * GitHub-source release reads as its repository instead of the bare `?` a
 * null commitOid used to print.
 */
function releaseDetail(_e: RemoteActivityEvent, s: EventSummary): string {
  const source =
    s.sourceProvider === 'github' && typeof s.sourceRepository === 'string'
      ? { provider: 'github' as const, repository: s.sourceRepository }
      : s.sourceProvider === 'deepspace'
        ? { provider: 'deepspace' as const }
        : null
  return `#${Number(s.seq ?? 0)} ${releaseSourceLabel({
    commitOid: typeof s.commitOid === 'string' ? s.commitOid : null,
    source,
    sourceDirty: typeof s.sourceDirty === 'boolean' ? s.sourceDirty : null,
  })}`
}

/** A Map, not an object: `kind` is server data, and a plain lookup would also find inherited keys. */
const EVENT_DETAIL = new Map<string, EventDetail>([
  ['push', pushDetail],
  ['data.sql.requested', (e) => e.subjectId ?? 'app-wide room'],
  ['data.export', (e) => e.subjectId ?? 'app-wide room'],
  ['workspace.created', (_e, s) => `${quotedTask(s)} from ${shortOid(s.baseOid)}`],
  ['workspace.synced', syncedDetail],
  [
    'workspace.landed',
    (_e, s) => `${quotedTask(s)} → ${shortOid(s.landedOid)} on ${String(s.into ?? 'trunk')}`,
  ],
  ['workspace.dropped', (_e, s) => quotedTask(s)],
  ['release.deploy', releaseDetail],
  ['release.rollback', releaseDetail],
])

export function formatEvent(
  e: RemoteActivityEvent,
  lands?: Map<string, string>,
  actors?: Map<string, string>,
): string {
  // Unknown kinds still print their kind + actor — never crash the feed.
  const detail = EVENT_DETAIL.get(e.kind)?.(e, (e.summary ?? {}) as EventSummary, lands) ?? ''
  const who =
    typeof e.actor === 'string' ? (actors?.get(e.actor) ?? e.actor) : String(e.actor ?? '?')
  // Sanitised at the single exit: `detail` is assembled from server-stored
  // fields — tasks, titles, branch names — that a PEER wrote. Raw, an
  // `ESC[2K\r` in any of them erases this row and reprints whatever the peer
  // chose, so one seat can forge another seat's output.
  return displayText(`#${e.seq}  ${e.createdAt}  ${e.kind}  ${who}  ${detail}`.trimEnd())
}

export default defineDeepspaceCommand({
  meta: {
    name: 'activity',
    description: "The app's coordination feed (pushes, workspaces, releases, room data access)",
  },
  args: {
    since: {
      type: 'string',
      description:
        'Events after this cursor, or "now". One-shot defaults to 0; follow defaults to now',
      required: false,
    },
    limit: { type: 'string', description: 'Max events per page (default 50)', required: false },
    follow: {
      type: 'boolean',
      description: 'Keep polling for new events (Ctrl-C to stop)',
      default: false,
    },
    app: {
      type: 'string',
      alias: 'a',
      description:
        'App id or subdomain name (default: DEEPSPACE_APP_ID from the nearest wrangler.toml)',
      required: false,
    },
  },
  async run({ args }) {
    const appArg = typeof args.app === 'string' ? args.app : undefined
    const query = activityQuery(args.since, args.limit)
    // Blank --app / missing app context is a client-side error — reject it
    // BEFORE the token read so it never surfaces as not_authenticated.
    assertAppTargetResolvable(appArg)
    const follow = Boolean(args.follow)
    const json = Boolean(args.json)
    const spinner = createSpinner({ quiet: json })
    spinner.start(follow ? 'Starting activity feed…' : 'Loading activity…')
    const token = await ensureToken()
    // Activity is a pure server read — usable from anywhere with -a; the
    // wrangler.toml default applies when run inside an app dir.
    const appId = await resolveAppTarget(deployBaseUrl(), token, appArg)
    // A follower starts after the latest committed event unless the caller
    // supplied a cursor. The tail read and later activity writes serialize in
    // the same repo DO, so an event cannot slip through the handoff.
    const cursor =
      query.fromNow || (follow && args.since === undefined)
        ? (await repoApi(deployBaseUrl(), token, appId).listActivity({ tail: true })).cursor
        : query.startCursor
    // Human view only: resolve actor ids to emails once per invocation — raw
    // ids stay in --json (stable surface).
    const feed: Feed = {
      appId,
      token,
      limit: query.limit,
      json,
      actors: json ? undefined : await actorLabels(token, appId),
    }
    if (!follow) return readOnce(feed, cursor, spinner)
    spinner.stop(`Following activity after #${cursor} (Ctrl-C to stop).`)
    if (json) console.log(JSON.stringify({ type: 'ready', appId, cursor }))
    return followFeed(feed, cursor)
  },
})

/**
 * Cheap args, validated before any auth or network round-trip. A malformed
 * cursor must FAIL, not silently coerce — an agent with a corrupted saved
 * cursor would otherwise replay full history and mistake it for new activity
 * (parseCursorArg also rejects a fractional cursor rather than flooring it to
 * an earlier page).
 */
function activityQuery(since: unknown, limitArg: unknown) {
  const fromNow = since === 'now'
  const { cursor: startCursor, error: cursorError } = fromNow
    ? { cursor: 0, error: null }
    : parseCursorArg(since)
  if (cursorError) throw new Refusal(cursorError, 'invalid_cursor')
  const { limit, error: limitError } = parseLimitArg(limitArg)
  if (limitError) throw new Refusal(limitError, 'invalid_limit')
  return { fromNow, startCursor, limit }
}

interface Feed {
  appId: string
  token: string
  limit: ReturnType<typeof parseLimitArg>['limit']
  json: boolean
  actors: Map<string, string> | undefined
}

function printEvents(events: RemoteActivityEvent[], actors: Map<string, string> | undefined): void {
  const lands = landIndex(events)
  for (const e of events) console.log(formatEvent(e, lands, actors))
}

/**
 * Exactly one JSON document per one-shot invocation; the caller pages
 * explicitly while hasMore is true. A feed reports facts only: recovery
 * actions belong to the command that actually refuses an operation.
 */
async function readOnce(feed: Feed, cursor: number, spinner: Spinner) {
  const page = await repoApi(deployBaseUrl(), feed.token, feed.appId).listActivity({
    since: cursor,
    limit: feed.limit,
  })
  spinner.stop(`Loaded ${page.events.length} ${page.events.length === 1 ? 'event' : 'events'}.`)
  if (!feed.json) {
    printEvents(page.events, feed.actors)
    if (page.events.length === 0) {
      p.log.info(cursor > 0 ? `No activity after #${cursor}.` : 'No activity yet.')
    } else {
      p.log.info(
        `Cursor: ${page.cursor}` +
          (page.hasMore
            ? ` · more available (next page: --since ${page.cursor})`
            : ` (resume later with --since ${page.cursor})`),
      )
    }
  }
  return { data: { events: page.events, cursor: page.cursor, hasMore: page.hasMore } }
}

/**
 * Follow is an NDJSON stream under --json: one fact per line lets an agent
 * react immediately without unpacking page envelopes. A follower drains its
 * backlog before sleeping, and a transport error is reported and retried.
 */
async function followFeed(feed: Feed, start: number): Promise<never> {
  let cursor = start
  for (;;) {
    try {
      // Refresh through the normal session path each iteration. A follow
      // process commonly outlives the short JWT it started with.
      const api = repoApi(deployBaseUrl(), await ensureToken(), feed.appId)
      const page = await api.listActivity({ since: cursor, limit: feed.limit })
      if (!feed.json) printEvents(page.events, feed.actors)
      else
        for (const event of page.events)
          console.log(
            JSON.stringify({ type: 'activity', appId: feed.appId, cursor: event.seq, event }),
          )
      cursor = page.cursor
      if (page.hasMore) continue
    } catch (error) {
      reportInterruption(feed, cursor, errorCode(error) ?? 'network_error')
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, FOLLOW_INTERVAL_MS))
  }
}

function reportInterruption(feed: Feed, cursor: number, code: string): void {
  if (!feed.json) {
    p.log.warn(`Activity feed interrupted (${code}); retrying in 5s.`)
    return
  }
  console.log(
    JSON.stringify({
      type: 'transport',
      appId: feed.appId,
      state: 'retrying',
      cursor,
      retryInMs: FOLLOW_INTERVAL_MS,
      code,
    }),
  )
}
