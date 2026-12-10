/**
 * `deepspace rollback [release-id]` — restore a prior release, instantly.
 *
 * Re-ships the exact bundle that release deployed (retained server-side at
 * deploy time) — no rebuild, no local checkout needed. Secrets stay as they
 * are; only code moves. The rollback itself becomes the newest release, so
 * history is append-only and a rollback can be rolled back.
 *
 * With no argument, targets the release before the current one.
 *
 * Defined with the command runtime (lib/command.ts): `--json`, the envelope,
 * the slug, and the exit codes come from there, not from this file.
 */

import * as p from '@clack/prompts'
import { ensureToken } from '../auth'
import { DEPLOY_URL } from '../env'
import { resolveAppTarget, assertAppTargetResolvable, parseWranglerEnvArg } from '../lib/app-target'
import { apiFetch, ApiError } from '../lib/api'
import { isResumedRelease, mintIdempotencyKey, repoApi } from '../lib/repo-api'
import { createSpinner, type Spinner } from '../lib/spinner'
import { waitForLiveRelease, type ReleaseWait } from '../lib/edge-propagation'
import { defineDeepspaceCommand, Refusal } from '../lib/command'
import { requireConsent } from '../lib/consent'

const REL_ID_RE = /^rel_[0-9A-HJKMNP-TV-Z]{26}$/

export function unavailableDoGuardRefusal(message: string, detail?: unknown): Refusal {
  // The server's `detail` names the CF-side cause — "read failed (403)" means
  // a platform-token problem an operator must fix; "invalid body"/5xx means
  // retry really is the remedy. Without it a persistent refusal is
  // undiagnosable from the CLI.
  const cause = typeof detail === 'string' && detail !== '' ? `\nCause: ${detail}` : ''
  return new Refusal(
    `${message}${cause}\nRetry in a moment, or re-run with --allow-do-deletion to accept the risk.`,
    'do_guard_unavailable',
  )
}

/** How many recent releases the default target is picked from. Resumes are
 *  skipped, so this must cover a run of them. */
export const PREVIOUS_RELEASE_WINDOW = 20

/**
 * Pick the default rollback target (the release before the current one) from
 * the most recent releases, newest first. A resume re-ships the release that
 * was live before a billing pause, so it is skipped: rolling back to its
 * source would change nothing. Pure + exported for tests: the two rejection
 * states carry stable machine `code`s parallel to the explicit-id `not_found`,
 * so release automation distinguishes empty history from a single-release repo
 * without scraping the prose.
 */
export function pickPreviousRelease(
  recent: { id: string; kind?: string; config?: unknown }[],
): { releaseId: string } | { error: string; code: string } {
  if (recent.length === 0) {
    return { error: 'No releases recorded yet — nothing to roll back to.', code: 'no_releases' }
  }
  const releases = recent.filter((release) => !isResumedRelease(release))
  if (releases.length < 2) {
    return {
      error:
        releases.length === recent.length
          ? 'Only one release exists — nothing earlier to roll back to. Pass an explicit release id once more history accrues.'
          : 'Nothing earlier to roll back to: the other recent releases only resumed this one after a billing pause. Pass an explicit release id from `deepspace releases`.',
      code: 'no_previous_release',
    }
  }
  return { releaseId: releases[1].id }
}

export default defineDeepspaceCommand({
  meta: {
    name: 'rollback',
    description:
      "Re-deploy a prior release's exact bundle (no rebuild); the live secrets are kept, not the release's",
  },
  args: {
    release: {
      type: 'positional',
      description: 'Release id (rel_…) from `deepspace releases` (default: the previous release)',
      required: false,
    },
    app: {
      type: 'string',
      alias: 'a',
      description: 'App id or subdomain name (default: the surrounding app directory)',
      required: false,
    },
    env: {
      type: 'string',
      alias: 'e',
      description: "wrangler.toml [env.<name>] slot — selects that environment's app id",
      required: false,
    },
    'allow-do-deletion': {
      type: 'boolean',
      description:
        'Proceed even though the target release declares fewer Durable Object classes than ' +
        'the current one — THEIR STORED DATA IS DELETED.',
      default: false,
    },
    yes: {
      type: 'boolean',
      alias: 'y',
      description: 'Skip the confirmation (required for --json / non-interactive)',
      default: false,
    },
  },
  async run({ args }) {
    const appArg = args.app as string | undefined
    const envArg = args.env as string | undefined
    const requested = requestedReleaseId(args.release)
    // Blank --app / missing app context is a client-side error — reject it
    // BEFORE the token read so it never surfaces as not_authenticated.
    assertAppTargetResolvable(appArg, { wranglerEnv: envArg })
    const { wranglerEnv } = parseWranglerEnvArg(envArg)
    const spinner = createSpinner({ quiet: Boolean(args.json) })
    spinner.start('Preparing rollback…')
    const token = await ensureToken()
    const appId = await resolveAppTarget(DEPLOY_URL, token, appArg, { wranglerEnv: envArg })
    const releaseId = requested ?? (await previousReleaseId(repoApi(DEPLOY_URL, token, appId)))

    // Rollback mutates the live release and must never run on Enter alone
    // (a bare `deepspace rollback` probe once rolled production back). Asked
    // after the target resolves, so the prompt names the release that ships.
    spinner.stop(`Rollback target: ${releaseId}`)
    await requireConsent({
      yes: Boolean(args.yes),
      json: Boolean(args.json),
      message: `This re-deploys release ${releaseId} as the live release of ${appId} (live secrets are kept, not the release's).`,
      prompt: `Roll ${appId} back to ${releaseId}?`,
      extra: { appId, releaseId },
    })
    spinner.start(`Rolling back to ${releaseId}…`)
    const result = await postRollback(token, appId, releaseId, args['allow-do-deletion'] === true)
    const rolledBackTo = result.rolledBackTo ?? releaseId
    const serving = await waitForServing(result, spinner)
    spinner.stop(`Rolled back to ${rolledBackTo}${SERVING_NOTE[serving]}`)
    // --allow-do-deletion bypassed the DO-class check: the platform never
    // checked this rollback against the live Durable Object classes.
    const doClassGuard = result.doClassGuard === 'unverified' ? ('unverified' as const) : undefined
    if (!args.json) reportRollback(result, serving, doClassGuard)
    return {
      data: {
        appId,
        rolledBackTo,
        newReleaseId: result.releaseId ?? null,
        bundleRetained: result.bundleRetained ?? null,
        url: result.url ?? null,
        wranglerEnv: wranglerEnv ?? null,
        // Always present, matching `deploy`: one field to branch on.
        serving,
        ...(doClassGuard ? { doClassGuard } : {}),
        ...(result.warning ? { warning: result.warning } : {}),
      },
    }
  },
})

/**
 * The release id the caller named, validated, or undefined to roll back to
 * the previous release. An explicitly blank one is refused: an unset
 * `rollback "$VAR"` must not auto-pick a target for a mutating command.
 */
function requestedReleaseId(value: unknown): string | undefined {
  if (value === undefined) return undefined
  const releaseId = String(value).trim()
  if (!releaseId) {
    throw new Refusal(
      '--release was given an empty release id — pass a rel_… id, or omit it to roll back to the previous release.',
      'invalid_release',
    )
  }
  if (!REL_ID_RE.test(releaseId)) throw new Refusal(`Invalid release id: ${releaseId} (expected rel_<ULID>).`, 'invalid_release')
  return releaseId
}

const SERVING_NOTE: Record<ReleaseWait, string> = {
  confirmed: '.',
  unconfirmed: ' — the edge is still rolling it out.',
  unverifiable: ' — serving could not be verified from here.',
}

/** The ack means accepted, not serving: wait for the edge, as deploy does. */
async function waitForServing(result: RollbackResult, spinner: Spinner): Promise<ReleaseWait> {
  if (!result.url) return 'unverifiable'
  spinner.message('Waiting for the edge to serve this release...')
  return waitForLiveRelease(result.url, result.releaseStamp, 90_000)
}

async function previousReleaseId(api: ReturnType<typeof repoApi>): Promise<string> {
  const { releases } = await api.listReleases(PREVIOUS_RELEASE_WINDOW)
  const picked = pickPreviousRelease(releases)
  if ('error' in picked) throw new Refusal(picked.error, picked.code)
  return picked.releaseId
}

interface RollbackResult {
  success: boolean
  url?: string
  rolledBackTo?: string
  releaseId?: string
  bundleRetained?: boolean
  releaseStamp?: string
  /** 'unverified' when --allow-do-deletion bypassed the DO-class guard. */
  doClassGuard?: string
  /** A rollback that succeeded but leaves something broken (`owner_redeploy_required`). */
  warning?: { code: string; message: string }
}

async function postRollback(token: string, appId: string, releaseId: string, allowDoDeletion: boolean): Promise<RollbackResult> {
  let result: RollbackResult
  try {
    // A rollback re-uploads any asset Cloudflare lacks, which for a large app
    // can take minutes, so it asks for a heartbeat answer. A plain answer
    // gets five minutes.
    result = await apiFetch(DEPLOY_URL, token, `/api/deploy/${appId}/rollback`, {
      heartbeat: { timeoutMs: 300_000 },
      method: 'POST',
      body: JSON.stringify({
        releaseId,
        idempotencyKey: mintIdempotencyKey(),
        ...(allowDoDeletion ? { allowDoClassDeletion: true } : {}),
      }),
    })
  } catch (err) {
    // Data-loss consent is a user decision, never an executable action.
    if (err instanceof ApiError && err.code === 'do_class_deletion') {
      throw new Refusal(`${err.message}\nRe-run with --allow-do-deletion to accept the data loss.`, err.code)
    }
    // The platform couldn't verify which Durable Object classes are live, so
    // it refused rather than risk deleting one's data.
    if (err instanceof ApiError && err.code === 'do_guard_unavailable') {
      throw unavailableDoGuardRefusal(err.message, err.details?.detail)
    }
    // The service stopped mid-work (a bodiless 502) or went silent past our
    // time limit. Either can happen after the rollback already went live.
    if (err instanceof ApiError && (err.code === 'timeout' || (err.status === 502 && err.code === 'server_error'))) {
      throw new ApiError(
        'The deploy service did not finish answering this rollback, so it may already be live. ' +
          'Run `deepspace releases` to check, and roll back again if it is not there.',
        err.status,
        err.code,
        err.apiPath,
      )
    }
    throw err
  }
  // A 2xx that isn't a rollback ack (a wrong service answering 200 {}) must
  // not read as a successful, mutating rollback.
  if (!result.success) {
    throw new Refusal(
      'The deploy service returned an unexpected response to the rollback — check DEEPSPACE_DEPLOY_URL (is this the service the app lives on?).',
      'invalid_response',
    )
  }
  return result
}

function reportRollback(result: RollbackResult, serving: ReleaseWait, doClassGuard: 'unverified' | undefined): void {
  if (result.url) {
    if (serving === 'confirmed') p.log.success(`Live at: ${result.url}`)
    else p.log.warn(`URL: ${result.url} (accepted; serving not yet verified)`)
  }
  if (result.bundleRetained === false) {
    p.log.warn('The rollback is live, but its bundle was concurrently retired and is not available for a future rollback.')
  }
  if (doClassGuard) {
    p.log.warn(
      'DO-class guard bypassed (--allow-do-deletion): this rollback was NOT checked against the ' +
        "live Durable Object classes — any class the target doesn't declare has been deleted with its data.",
    )
  }
  if (result.warning) p.log.warn(result.warning.message)
  p.log.info('This rollback is itself the newest release — `deepspace releases` shows the full history.')
}
