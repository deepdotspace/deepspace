const APP_MIGRATION_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/
const MAX_APP_MIGRATION_IDS = 256

/** Asset-layer misses became real 404s, and the worker owns the fallback. The
 *  config and the worker's fallback path have to move together. */
export const WORKER_OWNED_NOT_FOUND_MIGRATION_ID = '2026-08-worker-owned-not-found'

/** Room identity moved to internal headers and privileged room routes gained app-role checks. */
export const SECURE_ROOM_BOUNDARIES_MIGRATION_ID = '2026-08-secure-room-boundaries'

/** `ActionTools` gained `deleteWhere`, so the app's own tools factory — which
 *  declares that interface as its return type — has to supply it. */
export const ACTION_TOOLS_DELETE_WHERE_MIGRATION_ID = '2026-08-action-tools-delete-where'

/** The browser's app id moved off a scaffold-time literal onto a build-time
 *  define that `deepspace/build` reads from the wrangler config being built. */
export const BUILD_INJECTED_APP_ID_MIGRATION_ID = '2026-08-build-injected-app-id'

/** The action route refuses a call without a bearer token as 401 (a cookie
 *  session has none) instead of crashing on a non-null assertion, and the
 *  file states the trust model actions run under. */
export const ACTION_ROUTES_BEARER_GUARD_MIGRATION_ID = '2026-08-action-routes-bearer-guard'

/** The files proxy identifies a header-less same-origin read (an `<img>`,
 *  `<audio>`, or `<video>` load) by the app-origin session cookie, so private
 *  file URLs render for the signed-in user without tokens or signed URLs. */
export const FILES_SESSION_COOKIE_READS_MIGRATION_ID = '2026-09-files-session-cookie-reads'

/** The SDK moved to AI SDK 7 (`ai` 7, `@ai-sdk/anthropic` 4). Apps pin their
 *  own `ai`, and their chat route persists and streams through its API. */
export const AI_SDK_7_MIGRATION_ID = '2026-09-ai-sdk-7'

/** The integrations proxy requires a signed-in caller unless the app opts an
 *  integration into anonymous use, so visitors cannot spend the owner's credits. */
export const INTEGRATIONS_SIGN_IN_MIGRATION_ID = '2026-10-integrations-sign-in'

/** The app's tool factory gets a second argument from both assistant routes
 *  (the request's env and the verified caller), and an app with a record room
 *  per user or team can choose each caller's room. */
export const AGENT_TOOL_CONTEXT_MIGRATION_ID = '2026-10-agent-tool-context'

/** Older copied scaffolds need an explicit public-page indexing review. */
export const PUBLIC_PAGE_SEO_MIGRATION_ID = '2026-10-public-page-seo'

/** Composio defaulted to owner billing, which also ran every signed-in user's
 *  connection on the owner's account. Scaffolds now list it as 'user'. */
export const COMPOSIO_USER_BILLING_MIGRATION_ID = '2026-11-composio-user-billing'

/** The action route looked actions up with plain indexing, so `constructor`
 *  returned the handler argument (env secrets included), and the integration
 *  proxy built its api-worker path from decoded params, so `..%2F` reached
 *  other routes with the owner's token. Both now take own keys and plain
 *  identifiers only. */
export const ROUTE_PARAM_LOOKUPS_MIGRATION_ID = '2026-11-route-param-lookups'

/** `ActionTools` comes from the SDK's `createActionTools` instead of a factory
 *  copied into each app, so job, cron and webhook code can act as a member,
 *  and the interface can grow (`setRole`, `ifAbsent`, `ifUpdatedAt`) without
 *  breaking every app's own factory. */
export const SDK_ACTION_TOOLS_MIGRATION_ID = '2026-11-sdk-action-tools'

/** Jobs became private to their enqueuer; scaffolds admit admins to every
 *  job with `authorizeAllJobs`. */
export const JOB_VISIBILITY_MIGRATION_ID = '2026-11-job-visibility'

/** The scaffold's social sign-in routes come from the SDK
 *  (`socialSignInStart`, `socialSignInComplete`) and return a signed-in person
 *  to the page sign-in started on. */
export const SIGN_IN_RETURN_MIGRATION_ID = '2026-11-sign-in-return'

/** The integration proxy ran any integration a visitor named, unlisted ones
 *  on the owner's credits; scaffolds now forward only those listed in
 *  src/integrations.ts (or a `'*'` entry). Apps exposed to the action-route
 *  env leak can revoke the leaked owner token with `app rotate-credentials`. */
export const INTEGRATION_ALLOWLIST_MIGRATION_ID = '2026-12-integration-allowlist'

/** Scaffold UI fixes: the browser's blue focus ring after mouse clicks (and
 *  its clipping inside overflow-hidden parents), and portal popups whose
 *  clicks bubbled to the trigger's ancestors. Optional for existing apps. */
export const SCAFFOLD_FOCUS_AND_POPUPS_MIGRATION_ID = '2026-12-scaffold-focus-and-popups'

/** The app-owned record-room debug proxy is restricted to local dev/test. */
export const LOCAL_DEBUG_ROUTES_MIGRATION_ID = '2026-12-local-debug-routes'

/** Discovery metadata and worker entry hints live in app-owned scaffold files. */
export const AGENT_DISCOVERY_MIGRATION_ID = '2026-12-agent-discovery'

/** App-owned chat routes and panels control error disclosure and recovery. */
export const CHAT_STREAM_RECOVERY_MIGRATION_ID = '2026-12-chat-stream-recovery'

/** Static asset rules and viewport sizing live in each generated app. */
export const PREVIEW_VIEWPORT_MIGRATION_ID = '2026-12-preview-viewport'

/* Apps choose which record operations to expose to an agent. */
export const AGENT_RECEIPTS_MIGRATION_ID = '2026-12-agent-receipts'

export type AppMigrationIdsValidation =
  | { valid: true; ids: string[] }
  | { valid: false; reason: string }

/** Validate the small, provider-neutral migration manifest shipped with an app bundle. */
export function validateAppMigrationIds(value: unknown): AppMigrationIdsValidation {
  if (!Array.isArray(value)) {
    return { valid: false, reason: 'app migrations must be a JSON string array' }
  }
  if (value.length > MAX_APP_MIGRATION_IDS) {
    return {
      valid: false,
      reason: `app migrations cannot contain more than ${MAX_APP_MIGRATION_IDS} entries`,
    }
  }

  const ids: string[] = []
  const seen = new Set<string>()
  for (const valueId of value) {
    if (typeof valueId !== 'string' || !APP_MIGRATION_ID_RE.test(valueId)) {
      return { valid: false, reason: `invalid app migration id: ${String(valueId)}` }
    }
    if (seen.has(valueId)) {
      return { valid: false, reason: `duplicate app migration id: ${valueId}` }
    }
    seen.add(valueId)
    ids.push(valueId)
  }
  return { valid: true, ids }
}
