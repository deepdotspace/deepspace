import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import sdkPackage from '../../../../package.json'
import { APP_ID_ADOPTION_EDITS, APP_ID_ADOPTION_TOGETHER } from '../../../build/app-id'
import {
  ACTION_ROUTES_BEARER_GUARD_MIGRATION_ID,
  ACTION_TOOLS_DELETE_WHERE_MIGRATION_ID,
  AGENT_DISCOVERY_MIGRATION_ID,
  AGENT_RECEIPTS_MIGRATION_ID,
  AGENT_TOOL_CONTEXT_MIGRATION_ID,
  AI_SDK_7_MIGRATION_ID,
  BUILD_INJECTED_APP_ID_MIGRATION_ID,
  CHAT_STREAM_RECOVERY_MIGRATION_ID,
  COMPOSIO_USER_BILLING_MIGRATION_ID,
  FILES_SESSION_COOKIE_READS_MIGRATION_ID,
  INTEGRATION_ALLOWLIST_MIGRATION_ID,
  INTEGRATIONS_SIGN_IN_MIGRATION_ID,
  JOB_VISIBILITY_MIGRATION_ID,
  LOCAL_DEBUG_ROUTES_MIGRATION_ID,
  PREVIEW_VIEWPORT_MIGRATION_ID,
  PUBLIC_PAGE_SEO_MIGRATION_ID,
  ROUTE_PARAM_LOOKUPS_MIGRATION_ID,
  SCAFFOLD_FOCUS_AND_POPUPS_MIGRATION_ID,
  SECURE_ROOM_BOUNDARIES_MIGRATION_ID,
  SDK_ACTION_TOOLS_MIGRATION_ID,
  SIGN_IN_RETURN_MIGRATION_ID,
  WORKER_OWNED_NOT_FOUND_MIGRATION_ID,
  validateAppMigrationIds,
} from '../../../shared/protocol/app-migrations'
import { Refusal } from '../../lib/command'

export const APP_MIGRATIONS_MANIFEST = 'deepspace.migrations.json'

/**
 * Source migrations are app-owned changes, so the CLI describes them instead
 * of guessing at arbitrary repository files. After applying and validating a
 * change, the developer records its id in the app's migration manifest.
 */
export interface AppMigrationGuidance {
  id: string
  description: string
  files: readonly string[]
  guidance: string
}

export const APP_MIGRATION_GUIDANCE: readonly AppMigrationGuidance[] = [
  {
    id: PUBLIC_PAGE_SEO_MIGRATION_ID,
    description: 'Review public-page indexing and adopt the scaffold SEO build where appropriate',
    files: ['index.html', 'vite.config.ts', 'prerender.ts', 'src/seo.ts', 'src/prerender-entry.tsx', 'src/components/Seo.tsx', 'src/main.tsx', 'src/server/http-routes.ts', 'public/robots.txt'],
    guidance:
      `Optional for private apps. A dependency upgrade does not replace copied scaffold files. Follow https://github.com/deepdotspace/deepspace/blob/v${sdkPackage.version}/docs/migrations/public-page-seo.md: explicitly choose which pages may be indexed before removing any noindex, then adopt prerendering, per-page metadata, the canonical origin, sitemap and plain SPA shell together. Keep authentication and private-route exclusions. noindex pages must remain crawlable for search engines to read the directive, and must stay out of the sitemap. Validate built HTML and browser hydration before recording this id; record it as not applicable when the app intentionally stays private.`,
  },
  {
    id: WORKER_OWNED_NOT_FOUND_MIGRATION_ID,
    description: 'Let the worker answer misses, so deleted files 404 instead of serving HTML',
    files: ['wrangler.toml', 'worker.ts or the app-owned HTTP route file'],
    guidance:
      'Set assets.not_found_handling to "none". In the worker asset fallback, return 404 when the last path segment names a file (contains a dot), and fetch "/" for client routes instead of "/index.html".',
  },
  {
    id: SECURE_ROOM_BOUNDARIES_MIGRATION_ID,
    description: 'Secure room identity, job mutations, and local debug routes',
    files: ['app-owned room proxy', 'AppJobRoom', 'debug-route handler'],
    guidance:
      'Forward verified room identity with authenticatedRoomRequest() rather than URL query parameters. Give AppJobRoom an authorizeWrite role check, and require verified admin access inside local debug routes.',
  },
  {
    id: ACTION_TOOLS_DELETE_WHERE_MIGRATION_ID,
    description: 'Add the deleteWhere method required by ActionTools',
    files: ['src/server/action-routes.ts, when the app has an ActionTools factory'],
    guidance:
      "Add `deleteWhere: (collection, where, limit) => execTool('records.deleteWhere', { collection, where, limit })` to the object returned as ActionTools. If the app has no ActionTools factory, record this migration as not applicable.",
  },
  {
    id: BUILD_INJECTED_APP_ID_MIGRATION_ID,
    description: "Read the browser's app id from the wrangler config selected for the build",
    files: ['src/constants.ts', 'vite.config.ts', 'vitest.config.ts when present'],
    guidance: `${APP_ID_ADOPTION_EDITS['src/constants.ts']} ${APP_ID_ADOPTION_EDITS['vite.config.ts']} ${APP_ID_ADOPTION_EDITS['vitest.config.ts']} ${APP_ID_ADOPTION_TOGETHER}`,
  },
  {
    id: ACTION_ROUTES_BEARER_GUARD_MIGRATION_ID,
    description: 'Refuse action calls without a bearer token and document their trust boundary',
    files: ['src/server/action-routes.ts, when the app has server actions'],
    guidance:
      "After resolveAuth, read `const authHeader = c.req.header('Authorization') ?? ''`, accept only its `Bearer ` token, and return 401 when absent. Document that X-App-Action bypasses per-record RBAC, so each action must authorize record ownership itself. If the app has no server action route, record this migration as not applicable.",
  },
  {
    id: FILES_SESSION_COOKIE_READS_MIGRATION_ID,
    description: 'Let private file URLs render in <img>/<audio>/<video> for the signed-in user',
    files: ['the app-owned HTTP route file that proxies /api/files/*'],
    guidance:
      "In the /api/files/* proxy only, replace `const auth = await resolveAuth(c.req.raw, c.env)` with `const auth = (await resolveAuth(c.req.raw, c.env)) ?? (await resolveSessionReadAuth(c.req.raw, c.env))`, importing resolveSessionReadAuth from 'deepspace/worker'. It identifies same-origin GET/HEAD by the app-origin session cookie and returns null for everything else. Do not add it to resolveAuth, which also gates writes. In the same route, skip the JSON URL rewrite for HEAD: change `if (contentType.includes('application/json'))` to `if (contentType.includes('application/json') && c.req.method !== 'HEAD')`, because a HEAD answer carries the content-type but no body and parsing it would turn every failed media probe into a 500.",
  },
  {
    id: AI_SDK_7_MIGRATION_ID,
    description: "Move the app's own AI code to AI SDK 7",
    files: ['src/ai/chat-routes.ts', 'every other file importing from "ai"'],
    guidance:
      "Run `npx @ai-sdk/codemod v7 src` and review its diff: it renames `system` to `instructions` in ANY object, including non-AI-SDK request bodies, so revert those. Then by hand: in the chat route's `onEnd` (formerly `onFinish`), persist `responseMessages` — `response.messages` now holds only the final step, which drops earlier tool calls — and since `onEnd` no longer runs after an abort, also persist in `onAbort({ steps })` from the completed steps' `response.messages`. Replace `result.toUIMessageStreamResponse(options)` with `createUIMessageStreamResponse({ headers, stream: toUIMessageStream({ stream: result.stream, ...options }) })` imported from 'ai'. A tool's `execute` options now include `context`. `role: 'system'` messages inside `messages` are rejected unless the call sets `allowSystemInMessages: true`.",
  },
  {
    id: INTEGRATIONS_SIGN_IN_MIGRATION_ID,
    description: "Stop signed-out visitors from calling integrations billed to the app owner",
    files: ['src/server/http-routes.ts', 'src/integrations.ts'],
    guidance:
      "In the /api/integrations/:name/:endpoint proxy, read `const config = integrations[integrationName]` and change the sign-in check from `if (!auth && billingMode === 'user')` to `if (!auth && (billingMode === 'user' || !config?.anonymous))`. In src/integrations.ts, add `anonymous?: boolean` to the config type. Every integration then needs sign-in; set `anonymous: true` only on a 'developer' integration that signed-out visitors must reach, knowing the owner pays for their calls.",
  },
  {
    id: AGENT_TOOL_CONTEXT_MIGRATION_ID,
    description: "Give the app's tools the request's env and caller, and let the app choose each caller's room",
    files: ['src/ai/agent.ts', 'src/ai/chat-routes.ts'],
    guidance:
      "Optional; nothing breaks without it. The executor passed to `buildTools` now returns whole record results, and `streamDeepSpaceAgent` and the local agent route cap each tool's result for the model instead, so existing tools stay bounded. To give tools the request: in both files, replace `type ToolFactory = typeof buildTools` with `type ToolFactory = AgentToolRouteOptions<Env>['buildTools']`, importing `AgentToolRouteOptions` from 'deepspace/worker'. In chat-routes.ts, pass `{ env: c.env, userId: auth.userId, request: c.req.raw }` as the second argument where it calls `buildTools(createUserToolExecutor(...))`; the local agent route already passes it. A tool then declares `buildTools(executor, context)` and uses `context.env` (for example `appFiles(context.env, { scope: 'self', userId: context.userId })`). Only for an app that keeps a record room per user or team: add `room?: (userId: string, env: Env) => string` to RegisterAgentOptions in agent.ts; in createAccessResolver compute `const room = options.room?.(auth.userId, env)`, pass `{ room }` as the fourth argument of `resolveAppMembership`, and return `{ ok: true, auth, room }`. The local agent route then runs tools in that room. In chat-routes.ts, have `requireAccess` return the whole grant (`if (access.ok) return access`), read `const { auth } = access` in each route, and pass `{ room: access.room }` as the fourth argument of `createUserToolExecutor`.",
  },
  {
    id: COMPOSIO_USER_BILLING_MIGRATION_ID,
    description: "Give each signed-in user their own Composio connection instead of the owner's",
    files: ['src/integrations.ts', 'src/server/action-routes.ts, when server actions call Composio'],
    guidance:
      "Only for apps that call Composio through /api/integrations or a server action's `tools.integration`. Add `composio: { billing: 'user' }` next to `google` in src/integrations.ts. Without it the proxy forwards the owner's token, so every user connects and acts on the owner's account; users who already connected must reconnect afterwards, and their old connections stay filed under the owner. If server actions call Composio, also have `callIntegration` in src/server/action-routes.ts send `x-app-identity-token: env.APP_IDENTITY_TOKEN` and `x-app-id: env.DEEPSPACE_APP_ID` on Composio calls when the token is set, as the /api/integrations proxy does; without them an action looks for the user's connection in a different namespace and reports it as not connected. Clean up the old connections from a server action the owner runs while signed in to the app, since the CLI looks in a different namespace and the platform refuses the app's own token (APP_OWNER_JWT) on connected accounts: call `callComposio(env, 'list-connections', {}, { authToken: callerJwt })`, then `callComposio(env, 'disconnect', { connectedAccountId }, { authToken: callerJwt })` for every connection it returns. The list does not say who made each connection, so the owner's own are removed too; the owner reconnects afterwards. Server code that acts for a user in the background uses `callComposio(env, endpoint, params, { asUser })` from 'deepspace/worker'.",
  },
  {
    id: ROUTE_PARAM_LOOKUPS_MIGRATION_ID,
    description: 'Look up actions and integrations by own key and plain identifier only',
    files: ['src/server/action-routes.ts', 'src/server/http-routes.ts', 'any other route that puts a URL parameter into a lookup or an api-worker path'],
    guidance:
      "Apply promptly; both holes are reachable by any signed-in user. In action-routes.ts, replace `actions[name]` with `lookupOwn(actions, name)` from 'deepspace/worker': plain indexing resolves `constructor`, which returns the handler argument, env secrets included, as the response. In the same file's `callIntegration`, replace the `endpoint.split('/')` and `/api/integrations/${endpoint}` path with `const target = splitIntegrationEndpoint(endpoint)` (null unless it is exactly two plain identifiers; return a failed ActionResult with code 'invalid_integration_endpoint' when null), read billing with `lookupOwn(integrations, target.name)`, and fetch `target.path`. In http-routes.ts, in /api/integrations/:name/:endpoint, build the target with `integrationPath(name, endpoint)` from 'deepspace/worker' and return 404 when it is null, before resolving auth; read the config with `lookupOwn(integrations, name)`. Params arrive decoded, so without this `..%2F..%2Fapi%2Fusers/me` reaches another api-worker route with the owner's token. Check any other route that puts a URL parameter into an api-worker path with `SAFE_PATH_SEGMENT`. The platform now blocks both patterns in front of every deployed app, but the app's own code should not depend on that.",
  },
  {
    id: SDK_ACTION_TOOLS_MIGRATION_ID,
    description: "Build server actions' tools with the SDK's createActionTools",
    files: ['src/server/action-routes.ts, when the app has an ActionTools factory', 'any job, cron or webhook code that copied that factory'],
    guidance:
      "Required when the app type-checks its own ActionTools factory: ActionTools gained `setRole`, `create(collection, data, { recordId, ifAbsent })`, `update(..., { ifUpdatedAt })` and typed `query` paging, so a copied factory no longer satisfies it. In action-routes.ts, delete the local `createActionTools` function and build the tools with `createActionTools(c.env, { userId: auth.userId, callerJwt, integrations })` from 'deepspace/worker' (keep `integrations` from '../integrations.js'). Code outside a request (jobs, cron tasks, webhook routes) acts as a member with `createActionTools(env, { userId, integrations })`; pass `job.enqueuedBy` in a job, never a user id from the payload. Without `callerJwt`, integrations configured `billing: 'user'` are refused with code 'caller_token_required' instead of being billed to the owner; without `integrations`, every integration call is refused with code 'integrations_config_required'. Add `enforcePermissions: true` when the tools should apply that member's read and write rules. If the app has no ActionTools factory, record this migration as not applicable.",
  },
  {
    id: JOB_VISIBILITY_MIGRATION_ID,
    description: 'Decide who besides its enqueuer may see and manage a background job',
    files: ['worker.ts (AppJobRoom)', 'src/jobs.ts'],
    guidance:
      "Nothing breaks, but behavior changed: a JobRoom now shows each user only the jobs they enqueued and refuses cancel or retry of anyone else's, so job payloads and results stay private. To keep an operator view for admins, add `authorizeAllJobs: async (user) => !user.userId.startsWith('anon-') && (await resolveAppRole(env, user.userId)) === 'admin'` to AppJobRoom's config; for a queue that is shared by design, `authorizeAllJobs: () => true`. Jobs enqueued from worker code without `enqueuedBy` are visible only to authorizeAllJobs readers, so pass `{ enqueuedBy: userId }` to `enqueueJob` for work a member should follow. In job handlers, read the acting user from `job.enqueuedBy`, never from the payload, and consider `clientJobTypes` for types that must only start from a server action.",
  },
  {
    id: SIGN_IN_RETURN_MIGRATION_ID,
    description: 'Return a person signed in with GitHub or Google to the page sign-in started on',
    files: ['src/server/http-routes.ts', 'any custom sign-in button'],
    guidance:
      "Recommended; nothing breaks without it, but a signed-in person keeps landing on the page hardcoded in oauth-complete. In http-routes.ts, make the `/api/auth/social-redirect` route `(c) => socialSignInStart(c.req.raw, c.env)`, and in `/api/auth/oauth-complete`, after the `redirect_uri` branch that calls nativeAuthCallback, return `socialSignInComplete(c.req.raw, c.env, { home: '/home' })`, both from 'deepspace/worker'. Set `home` to the app's signed-in landing page (`/` when the app's home is there); it is used only when sign-in started without a page to return to. `signIn.social(...)` and `<AuthOverlay />` now send the starting page as `next`. Custom GitHub or Google buttons should call `signIn.social({ provider })` from 'deepspace', which navigates through social-redirect; remove any `fetch` or form post to `/api/auth/sign-in/social`, which can never finish because the provider returns to the auth host.",
  },
  {
    id: INTEGRATION_ALLOWLIST_MIGRATION_ID,
    description:
      'Security: run only the integrations src/integrations.ts lists, and revoke an owner token that may have leaked',
    files: ['src/server/http-routes.ts', 'src/integrations.ts'],
    guidance:
      "Apply promptly; any signed-in visitor could run an unlisted integration on the owner's credits. Apply 2026-11-route-param-lookups first. In http-routes.ts, in /api/integrations/:name/:endpoint, read the entry with `integrationConfig(integrations, name)` (own keys, then a `'*'` entry) instead of `lookupOwn`, and return 404 when the path or the entry is missing. Build the forwarded headers with `integrationHeaders(c.env, billingMode, callerJwt, contentType)` and answer 401 (user billing) or 503 (developer billing, no APP_OWNER_JWT yet) when it returns null; both helpers come from 'deepspace/worker'. Check `provider` with `SAFE_PATH_SEGMENT` in the OAuth disconnect route. Then list every integration the app calls in src/integrations.ts (`useVoiceAgent` needs 'openai-realtime'), or add `'*': { billing: 'user' }` to keep allowing unlisted ones on the caller's credits. If the app was deployed before 2026-11-16 with `actions[name]` in action-routes.ts, any signed-in user could have read its env, APP_OWNER_JWT included: run `deepspace app rotate-credentials` and redeploy, and rotate any provider keys the app keeps in its secrets.",
  },
  {
    id: LOCAL_DEBUG_ROUTES_MIGRATION_ID,
    description: 'Keep the record-room debug proxy local to dev and test',
    files: ['src/server/http-routes.ts or the app-owned debug proxy', 'worker.ts'],
    guidance:
      "In the /api/debug/* proxy, return 404 unless c.env.DEEPSPACE_DEV === 'true'. Keep the existing sign-in and admin checks. Declare DEEPSPACE_DEV?: string in the Worker env type and remove ALLOW_DEBUG_ROUTES if no app code uses it. If the proxy was its only consumer, delete the unused ALLOW_DEBUG_ROUTES secret in each affected config. For deployed data, use `deepspace data sql --write` or `deepspace data export`.",
  },
  {
    id: AGENT_DISCOVERY_MIGRATION_ID,
    description: 'Optional: report assistant access and scan browser worker dependencies before first use',
    files: ['src/ai/agent.ts', 'worker.ts', 'vite.config.ts'],
    guidance:
      "Keep a single registerAgent call. In src/ai/agent.ts pass inApp: options.inApp !== false to registerAgentToolRoutes. On a missing membership row return membershipRequired: true alongside status: 403. Use false for a policy denial. If you use custom Durable Objects, see PITFALLS.md for opt-in readiness. For browser workers add './src/**/*.worker.ts' and '!./src/server/**/*.worker.ts' to optimizeDeps.entries, adjusting the paths to your client code.",
  },
  {
    id: AGENT_RECEIPTS_MIGRATION_ID,
    description: 'Optional: enable retryable record tools with 24-hour receipts',
    files: ['src/ai/tools.ts', 'src/ai/chat-routes.ts'],
    guidance:
      "Add records.createOnce, records.updateOnce and records.deleteOnce to ALLOWED_TOOL_NAMES only for operations you already authorize. Keep the original entries for existing clients. Use z.strictObject(shape) for the top-level tool validator so an operationId supplied to the wrong tool is refused. Keep nested records open. Update the prompt to use one new operationId per intended write and never retry through another tool. Pass request: c.req.raw to createUserToolExecutor options for location diagnostics. Redeploy, then check tool discovery for the Once tools before using them.",
  },
  {
    id: PREVIEW_VIEWPORT_MIGRATION_ID,
    description: 'Optional: test static headers and redirects locally and size full-screen layouts to the visible viewport',
    files: ['package.json', 'vite.config.ts', 'prerender.ts', 'src/styles.css', 'src/pages/_app.tsx', 'src/pages/(app)/_layout.tsx', 'src/pages/index.tsx', 'src/pages/[...all].tsx', 'src/pages/landing.tsx if installed'],
    guidance:
      "The starter's @cloudflare/vite-plugin ^1.33.0 already supports this option. In the cloudflare plugin options set experimental: { headersAndRedirectsDevModeSupport: true } so dev and test read public/_headers and _redirects. Review any custom redirect rules before enabling. Keep sign-in in the app document. Replace 100vh, min-h-screen and h-screen with 100dvh, min-h-dvh and h-dvh across full-viewport wrappers and fallbacks. Keep the root canvas background aligned with the page theme. Check a short phone viewport and a normal desktop page. Compare the latest prerender.ts for a manual retry when the entry module fails. Use probePageAssets from deepspace/testing on an authorized read-only page to check delivery.",
  },
  {
    id: CHAT_STREAM_RECOVERY_MIGRATION_ID,
    description: 'Optional: restore drafts after chat failures and avoid replaying completed tools',
    files: ['src/ai/chat-routes.ts', 'src/components/chat/ChatPanel* or src/components/ChatPanel*'],
    guidance:
      "For apps with chat, use `deepSpaceAgentErrorMessage(error)` from `deepspace/worker` in toUIMessageStream.onError. Log bounded diagnostics with deepSpaceAgentErrorSummary. Track any stream onError even if a normal finish follows. On that failure or a finishReason of 'error' or 'other', store empty text and call buildUiParts(responseMessages, { includeText: false }) to retain completed tool pairs. An empty continuation can skip onEnd and onAbort. Follow the starter chat route to collect completed steps in onStepEnd and save them once on NoOutputGeneratedError. Skip empty turns. Use readAiStream(response.body) to handle remote aborts, failed finishes and interrupted streams. Compare your ChatPanel files with the current ai-chat feature. Scope failed prompts to the same user and chat, preserve newer drafts, and let the user review saved changes before resending. For offline tests see `deepspace/testing/ai` in PITFALLS.md.",
  },
  {
    id: SCAFFOLD_FOCUS_AND_POPUPS_MIGRATION_ID,
    description:
      'Optional: a theme focus ring that is never clipped or left behind by a mouse click, and popups that keep their clicks',
    files: ['src/styles.css', 'src/main.tsx', 'src/themes.css', 'src/lib/utils.ts', 'src/components/ui/*'],
    guidance: `Optional; record it as applied or not applicable. Follow https://github.com/deepdotspace/deepspace/blob/v${sdkPackage.version}/docs/migrations/scaffold-focus-and-popups.md. In short: import \`deepspace/focus.css\` in src/styles.css after the theme and remove the app's own focus outline rules, call \`installFocusSource()\` from \`deepspace/focus\` in src/main.tsx, keep each theme's ring and fills at 3:1 contrast, drop the components' own focus rings (\`focus-ring-none\` where focus shows another way, the ring 2px outside on Checkbox and Switch), stop click propagation out of portal popups with \`containClick\`, and keep long text from widening DialogContent.`,
  },
]

export const APP_MIGRATION_DEFINITIONS = APP_MIGRATION_GUIDANCE.map(({ id, description }) => ({
  id,
  description,
}))

/** Read the provider-neutral migration ledger shipped with an app bundle. */
export function readAppliedAppMigrations(appDir: string): string[] {
  const path = join(appDir, APP_MIGRATIONS_MANIFEST)
  if (!existsSync(path)) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Refusal(
      `${APP_MIGRATIONS_MANIFEST} must contain valid JSON`,
      'invalid_migration_manifest',
    )
  }
  const validation = validateAppMigrationIds(parsed)
  if (!validation.valid) {
    throw new Refusal(
      `${APP_MIGRATIONS_MANIFEST}: ${validation.reason}`,
      'invalid_migration_manifest',
    )
  }
  return validation.ids
}

/** The guidance still outstanding according to the app-owned ledger. */
export function pendingAppMigrationGuidance(appDir: string): AppMigrationGuidance[] {
  const applied = new Set(readAppliedAppMigrations(appDir))
  return APP_MIGRATION_GUIDANCE.filter(({ id }) => !applied.has(id))
}
