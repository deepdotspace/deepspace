# DeepSpace pitfalls

Things that work but surprise people the first time, each with the pattern
that works. This file ships with the installed `deepspace` package, so it
matches the version in `node_modules/deepspace`.

## Data and storage

**Deleting related records.** A record delete removes only that record. To
delete what belongs to it (a project's chats, events, library entries), use a
server action that checks ownership and drains each related collection with
`tools.deleteWhere(collection, where, limit)`. Repeat the call until
`deleted` is below `limit`. Browser code can't do this cascade: it can't see
other users' rows. `deleteWhere` refuses unknown `where` keys, so it can't
wipe a whole collection by mistake.

**Storing user code.** The file gateway serves HTML, SVG, XML and JavaScript
as downloads (`application/octet-stream`, an attachment, sandboxed), never
rendered in the app's origin. Apps whose product is code (templates, programs, notebooks)
should store it as opaque blobs (`application/octet-stream`, keyed by content
hash) in an app-owned R2 binding, and run it only inside an opaque-origin
sandbox iframe, never in the app's origin.

**Running user-authored pages.** Use a dedicated origin without app cookies
and an iframe with only `sandbox="allow-scripts"`. Keep the compiler and
imports on an explicit allowlist. Restrict network access with a response
CSP that starts with `default-src 'none'` and allows only the resources the
renderer needs. Never send tokens or private records to the frame. Send a
minimal view model. Bind messages to the expected frame and a fresh channel
for each load. Opaque origins can all report `"null"`, so that string alone
cannot identify a sender. Validate the message shape, cap resize requests,
and authorize every action again in the parent and on the server. Keep a
fallback outside the frame. Browser isolation provides no hard CPU or
memory budget. See MDN on [iframe sandboxing](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe#sandbox)
and [message validation](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage#security_concerns).

**`"auto"` R2 bindings in local dev.** `deepspace dev start` simulates them
(Miniflare exposes a local bucket named `auto`), so uploads work locally with
no setup. Production provisions the real bucket on first deploy.

**Collaborative documents on the server.** Actions, agent tools and cron can
read and edit `YjsRoom` documents with `readYjsDocument`, `editYjsDocument`
and `applyYjsUpdate` from `deepspace/worker`; edits reach every connected
client. `editYjsDocument` edits a snapshot, so an edit computed from what it
read (a counter, an insert at the end) can race a client doing the same.
Deleting a document's record does not delete the document: call
`clearYjsDocument` too. That is permanent: the room refuses sockets and
writes for that id from then on, so a tab holding a copy (offline, asleep)
can't push it back. To empty a document but keep it, delete its content with
`editYjsDocument`; to start over, use a new id.

**Revoking access to a document.** Roles are checked when a socket connects.
After removing someone from a record's editors, call
`refreshYjsDocumentAccess(env.YJS_ROOMS, docId)` so every client reconnects
and the role check runs again.

**Relaying between users' clients.** A record with a `collaboratorsField`
(a JSON array of user ids) lets one user's client hand work to another's with
no server action: the queuing user owns the row and the target is a
collaborator. If only the server may authorize the hand-off, set
`create: false` for members and create the row from an action or agent tool.

**Charged async jobs.** Integrations such as `fal/run-model` return a job id
the browser then polls. That id is a bearer token: store
`{ jobId, userId, cost, status }` in a server-only collection when starting,
check ownership on every poll, and refund once on failure or timeout. Settle
with `tools.update('jobs', id, { status: 'failed' }, { ifMatch: { status: 'running' } })`
and refund only when that succeeds: two tabs may poll the same job, and only
one of them wins the compare-and-set. The loser gets `code: 'conflict'`.
Cron's `records.update` takes the same `ifMatch`.

**Updating what you can't read.** A role may update records it can't read
(`read: 'own', update: 'unclaimed-or-own'` to claim a code by its id). Such an
update is blind: it answers with the record id only, `ifMatch` needs read
access, and an immutable or non-writable field is refused whatever value you
send.

**Writes right after page load.** Writes before the room's first connection
reject with `not_ready`. For actions people take immediately ("New project"),
use `createConfirmed(data, { waitForReady: true })`.

## Styling

**Component classes and Tailwind utilities.** CSS written outside a layer beats
every Tailwind utility, so `className="h-6"` silently does nothing on an
element that also has your `.btn` class. Put custom component classes in
`@layer components { ... }`.

**Menus inside clickable cards.** React delivers events from a portal to the
components that rendered it. The scaffold's `DropdownMenuContent`,
`PopoverContent`, `SelectContent` and `DialogContent` stop click propagation;
custom portals inside clickable parents need the same (`containClick`).

**Focus rings.** `deepspace/focus.css` (imported by the scaffold's
styles.css, with `installFocusSource` from `deepspace/focus` in main.tsx)
draws one theme ring (`--color-ring`, with a background-colored band inside
it) inside each control, so overflow-hidden parents can't clip it and it
shows on any fill, and hides it on click controls after mouse input. Don't
add your own (`focus:ring-*`, `focus:outline-none`): outside rings are
clipped by any scrolling or overflow-hidden parent, and `outline-none` alone
leaves the band. Where focus shows another way (a highlighted menu row, a
borderless field inside a box that shows focus), use `focus-ring-none`. For a
custom focus style on a click control, use the `focus-ring:` variant:
`focus-visible:` still matches after a click and a shortcut key. Checkbox and
Switch, too small for the band, draw the ring 2px outside: give them that
much room inside an overflow-hidden parent.

For a custom keyboard indicator, scope the replacement to the control.
For example, pair `focus-ring-none` on a text field with
`focus-within:inset-ring-2 focus-within:inset-ring-ring` on its wrapper.
Keep a contrasting indicator in high-contrast mode too. A native dialog
opened with `showModal()` enters the browser's top layer. Mount and open
it only after the screen is ready, close it on cleanup and restore focus.

**WebGPU.** TypeScript's DOM types don't include WebGPU. Add `@webgpu/types`
to `devDependencies` and to `types` in `tsconfig.json`, check `navigator.gpu`
at runtime, and keep a non-GPU fallback.

## Agent tools

**Starter routes.** The current starter already calls `registerAgent` in
`worker.ts`. Add tools in `src/ai/tools.ts`. Website chat depends on the
chat schema. `resolveAuth` and `resolveAgentAuth` live in
`src/server/http-routes.ts`. Run `deepspace agent tools <app> --json` for
registered transports and limits. A `membershipRequired` hint means to
sign in to the app in a browser once.

**Errors.** Throw `AgentToolError(code, message)` for anything the caller
should read. Any other thrown error answers `tool_execution_failed` with an
error id; the cause is in the worker log (`deepspace logs`, or the
`deepspace dev` terminal) under the same id.

**Request size.** Check `deepspace agent tools <app> --json`. Native HTTP
accepts 1 MiB of serialized UTF-8 including `{"input":...}` and escapes. When
discovery includes `files`, use `--input-file input.json` or
`--text-file source=page.tsx` for up to 4 MiB. Use `-` for stdin. The CLI
automatically uploads larger requests in parts and verifies the digest before
execution. Repeat identical input after an interrupted part. Check the saved
state before retrying an uncertain execution. A new upload replaces the
same user's pending input in that app. Unfinished parts expire after ten
minutes of inactivity. The tool's own schema and storage limits still apply.

**Large text inputs.** Owners and collaborators can use `deepspace app
files put page.txt --private --key drafts/unique.txt --json`. Pass
`storedKey` to a tool that expects it. Read it with
`appFiles(context.env, { scope: 'self', userId: context.userId }).download(key)`.
Use `readBoundedBodyText` with an app-specific limit and verify a digest
before applying a change. Read back with `app files get` and the relative
key in the same private scope. Remove temporary objects after use.

**Scoped private files.** A trusted app tool can issue a reference for a
private stored key. Authenticate and authorize each request before using
`appFileReferences` from `deepspace/worker`. Choose the purpose in app code.
Use the verified uploader at issue time and the verified reader at read time.
Keep credentials, private paths and the reference in the trusted parent.
Pass only approved bytes into an isolated view.

```ts
const purpose = 'draft-preview'
const files = appFileReferences(env, { userId: uploaderId, purpose })
const reference = await files.issue(storedKey, { readerId, ttlSeconds: 300 })
// In the authorized reader's handler
const reader = appFileReferences(env, { userId: verifiedReaderId, purpose })
const bytes = await reader.read(reference)
```

The default reader is the issuer. The default lifetime is five minutes and
the maximum is one hour. Reads verify the app, purpose, reader, expiry,
R2 version, size and SHA-256 before returning up to 1 MiB. Deleting or
overwriting the source revokes all its references. Check current access
in the app for earlier per-reader revocation. A deployed app identity is
required. Treat returned bytes as untrusted input.

**Write receipts.** Check the deployed tool's input schema for `operationId`.
Choose a fresh UUID per intended mutation. Save it and the input before
calling `records_createOnce`, `records_updateOnce`, `records_deleteOnce`, or an
explicitly enabled `records_deleteWhereOnce`. Older apps can enable these tools
with the optional `2026-12-agent-receipts` migration. Never fall back to an
unkeyed write after an uncertain result. Within 24 hours, resend identical input under the same
account, in the same room and with the same operation ID after losing a reply.
Use a new ID for each intentional batch. A keyed write returns a compact
receipt with the ID and record ID or deletion count. A readable write includes
its original `updatedAt`. Fetch current data separately. Different input or
a different tool under the same key returns `conflict`. A refusal saves no
receipt. After 24 hours reconcile with the store before attempting a write.

For older deployments give `records_create` a stable `recordId` and
`ifAbsent: true`. On conflict check the authorized record. In either case
guard updates with `ifUpdatedAt`.

For a custom SQLite Durable Object, import `commitOnce` from `deepspace/worker`.
Authorize the caller first, including retries. Bind every write parameter in
`input`. Only use synchronous SQL on this object's storage in the callback.

```ts
const receipt = await commitOnce(this.ctx.storage, {
  userId: verifiedUserId, operation: 'rename', operationId, input: { id, name },
}, ({ id, name }) => {
  const row = this.ctx.storage.sql.exec(
    'UPDATE items SET name = ?, revision = revision + 1 WHERE id = ? RETURNING revision',
    name, id,
  ).one()
  return { id, revision: Number(row.revision) }
})
```

Use plain JSON input up to 1 MiB and receipts up to 4 KiB. Throw to roll
back. Keep receipts free of secrets and row data. Authorize any later read
separately. Notify subscribers only after commit. External side effects
need their provider's idempotency support.

**Result size.** Native HTTP returns up to 1 MiB including the envelope.
Use `--output-file result.json` for up to 4 MiB including the envelope.
Add `--output-field data.source` for the raw text of a returned string.
Choose a new destination. The CLI verifies the response and prints the
size and SHA-256. Oversized exports fail with `tool_result_too_large`.
MCP, browser tools and in-app chat retain their default 30,000-byte result
budget. Ordinary lists can be trimmed. A successful `records_create` or `records_update`
with oversized readback returns `data.recordId` and `data.truncated: true`.
Verify any other write before retrying.

**Record tool results.** Results arrive as `{ success, data }`, and the
shapes differ: `records.get` gives `data.record`, `records.query` gives
`data.records` (plus `count` and `nextOffset`). `BUILT_IN_TOOLS` in
`deepspace/worker` lists every built-in tool's `returns` shape, and
`ActionTools` types them for server actions.

**A chat HTTP 200 opens a stream.** Read it to completion. A provider can
decline billing (HTTP 402) after a tool has already saved changes. Handle
`stream-error` and `abort` from `readAiStream(response.body)`, retain completed tool
results and reconcile the saved state before another send. Never replay a
whole turn automatically. Treat EOF without a terminal marker and an
`other` finish as unconfirmed. For chat tools, throw `AgentToolError` only
with a message safe for the user, the model and future history. Ordinary
exceptions are masked. Tool return values and progress are still visible.

**Test the model loop offline.** Run `npm run test:agent` in a new starter.
Adapt `src/ai/agent.test.ts` for your tools. With `createAgentTestProvider`
from `deepspace/testing/ai`, pass `provider.env` and `provider.modelId` to
`streamDeepSpaceAgent`. Each model request consumes one scripted step.
Try a `tool-call` followed by `insufficient-credits` to simulate a failure
after a write. The provider uses an in-memory API binding. Tools still run,
so use synthetic records and fake any external effects. A passing test
does not establish a live account's access, credit balance or model quality.

**Cold browser sign-in.** The `users` fixture signs in with Playwright's
request context and verifies the session before caching cookies. This
avoids relying on a page accepting Secure cookies over loopback HTTP.
Keep the returned `ensureStorageState` path private. If deriving it for
diagnostics, call `getStatePathForEmail(account.email, baseURL, account.userId)`.

**Model access for tests.** Standard test accounts start without AI credits
and cannot request or receive credit gifts. Keep provider acceptance separate
from fixture tests. Use only an explicitly funded, authorized QA identity
with a spending limit. Never fall back to the app owner's credentials.

**Testing tools as a test account.** `deepspace agent invoke` always runs as
the CLI login. To call a tool as a signed-in Playwright test account, POST to
`/_deepspace/agent/browser/tools/<name>` with that account's bearer token
(`getAuthToken()` in the page).

## Credentials

**The app's owner token.** `APP_OWNER_JWT` acts for the app. The platform
accepts it only for integration calls (`POST /api/integrations/...`) and the
AI proxy; every other platform route answers 403 `app_token_not_accepted`.
Platform calls made for a person need that person's token. That includes
integrations that act on someone's connected account (Google, Composio tool
runs): they need the signed-in user's token (`billing: 'user'`), so cron and
developer billing can't call them.

**Leaked credentials.** If `APP_OWNER_JWT` or the app identity token leaks (a
log line, a response body, a commit), run `deepspace app rotate-credentials`,
and have the owner deploy (or roll back) right away. The app's existing
owner tokens stop working and the identity token changes, so the live
app's integration and file calls fail until then; a collaborator's deploy
restores files but not owner-billed calls. Anyone who ran `deepspace dev`
holds the identity token, which reads and writes every user's files: rotate
after removing such a collaborator. A transfer rotates on its own.

## Custom room sockets with public observers

Copy `node_modules/deepspace/examples/custom-room.ts` into `src/server/`.
In `worker.ts`, append `{ binding: 'LIVE', className: 'CustomRoom', sqlite: true }`
to `__DO_MANIFEST__` for production and the typed environment. In
`wrangler.toml`, append `{ name = "LIVE", class_name = "CustomRoom" }` to
the existing `[durable_objects]` bindings for local development. Add a fresh
`[[migrations]]` block with a unique tag and
`new_sqlite_classes = ["CustomRoom"]`. Keep previous migrations intact.

Use the starter's existing `resolveAuth` import. Register this route before
`registerPlatformProxyRoutes(app)`. The example requires HTTPS. Choose
which rooms expose public state and check membership in your app.

```ts
import { roomRoute } from './src/server/custom-room.js'
export { CustomRoom } from './src/server/custom-room.js'

app.all('/api/live/:room/:action', (c) =>
  roomRoute(c.req.raw, c.env.LIVE, async (request, roomId) => {
    const auth = await resolveAuth(request, c.env)
    if (!auth || !(await canJoin(auth.userId, roomId))) return null
    const expiresAt = (auth.claims.exp ?? 0) * 1000
    return { userId: auth.userId, expiresAt }
  }),
)
```

Implement `canJoin` with your own authorization policy. In a browser, open
`/api/live/demo/watch` for an observer. To join, confirm the challenge sent
to that exact socket via a same-origin HTTPS POST. A browser cannot add
an Authorization header to its WebSocket upgrade.

```ts
import { getAuthToken } from 'deepspace'

const socket = new WebSocket('/api/live/demo/join')
socket.addEventListener('message', async ({ data }) => {
  try {
    const token = await getAuthToken()
    if (!token || typeof data !== 'string') throw new Error('Sign in required')
    const response = await fetch('/api/live/demo/confirm', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'X-Room-Challenge': data },
      redirect: 'error',
    })
    if (!response.ok) socket.close()
  } catch {
    socket.close()
  }
}, { once: true })
```

Wait for the server's `member` message before enabling member actions.
A challenge expires in 30 seconds and works once, on its pending socket
in its own room. Only confirm a challenge received directly from your
own socket. Keep it and the account token out of URLs and logs. Start
again on reconnect, close on sign-out, and recheck current permissions
for protected actions and broadcasts. The example exposes a single
public status and a private acknowledgment. It grants no business writes.

## Custom Durable Objects after deploy

`deploy --json` reports a committed release separately from its readiness.
`serving` covers the edge and assets. `dataPlane` checks the app record room
only. To probe a custom namespace, import `registerBindingReadiness` and
`bindingReadinessResponse` from `deepspace/worker`. Older apps should add
`DEEPSPACE_RELEASE_OPERATION_ID?: string` to their Worker `Env` type.

```ts
// In worker.ts BEFORE registerPlatformProxyRoutes(app), for a declared TASKS binding
registerBindingReadiness(app, ['TASKS'])

// Inside the custom object's fetch(request), after initialization
if (request.method === 'GET' && new URL(request.url).pathname === '/internal/readiness') {
  return bindingReadinessResponse(this.env)
}
```

Run `deepspace deploy --probe-bindings TASKS --json`. Check the
`bindingReadiness` entry for `TASKS` alongside the `releaseId` before
writing. The public route probes only a fixed synthetic object named
`deepspace:readiness`. Reserve this name and keep initialization and the
handler safe to repeat without business writes. Confirmation samples the
current Worker and object version from this client. Other regions and
objects may still be rolling out.

Match `releaseOperationId` in deploy JSON to `operation` and `binding` in
`[binding-readiness]` and `[binding-operation]` warnings in `deepspace logs`.
Keep the first failure even if a later probe confirms readiness. Compare
elapsed time and available edge locations. A matching location alone cannot
prove the requests reached the same machine. Wrap custom calls explicitly
with `observeBinding` from `deepspace/worker`, using fixed labels.

```ts
return observeBinding(env, { binding: 'TASKS', action: 'write', request }, async () => {
  const stub = env.TASKS.get(env.TASKS.idFromName(taskId))
  return stub.fetch(internalRequest)
})
```

The helper logs thrown failures and HTTP 5xx responses and preserves the
original outcome. A failed response leaves a write's outcome unknown.

## Testing and local development

**Preview policy.** The starter's Cloudflare Vite plugin reads
`public/_headers` and `public/_redirects` with
`experimental: { headersAndRedirectsDevModeSupport: true }`. Older apps can
enable the same option in `vite.config.ts`. The default frame policy blocks
embedding another app route, even on the same origin. Keep it intact.
An inline preview can import client helpers, but sign-in and session access
belong in the parent. Never give a sandbox the parent's credentials.

**Startup during rollout.** In a fresh Playwright page, use
`await probePageAssets(page, url)` from `deepspace/testing` on an authorized,
read-only route. It navigates the page and runs its scripts. Inspect `ok`
for HTTP and MIME checks and `sameLocation` separately. A null location
result means missing evidence. Matching Cloudflare locations cannot prove
a single server handled all requests. Assert visible app behavior too.
The starter's `prerender.ts` adds a manual retry on entry module load
failure. A custom CSP may need a hash or nonce for this inline listener.

**Phone layouts.** Resize every full-height wrapper together. Use `100dvh`,
`h-dvh` or `min-h-dvh` through `html`, `body`, `#root`, `_app.tsx` and
the route layout. Match the root canvas background to the active theme,
including the first-paint style in `index.html`. Check short views with
visible browser controls, then scroll a long page.

**One run per checkout.** Run `deepspace dev stop` here before
`deepspace test run` (including unit tests) or `deepspace deploy`. Changing ports still shares Vite state and
`.dev.vars`. For older CLIs, interrupt the original `dev start` command.
Stopping only its Vite child can trigger a restart. Use separate checkouts
and ports for parallel servers.

**Drafts reset on first browser worker use.** Vite can discover imports
late and reload the page. Name client workers `src/**/*.worker.ts` for
the current starter's dependency scan, or add their entries to
`optimizeDeps.entries` in `vite.config.ts`. For dynamically loaded packages,
list the actual dependency names in `optimizeDeps.include`. Check with a
cold dev cache and a filled form.

**Busy port.** If `port_in_use` reports a `suggestedPort`, retry the same
command with that port. Availability can change. Stop only a dev server you own with
`deepspace dev stop` in its checkout.

**Parallel tests.** `users(n)` leases identities to Playwright workers that
share the local state directory, auth scope and app origin. Different ports
or aliases can reach the same data. Choose disjoint labels or named accounts
across those runs. Provide enough test accounts or set `workers: 1` in the
Playwright config. For intentional sharing, `{ shared: true }` bypasses leases.
Test data persists across runs. Reset only your own fixtures.

**Driving a running dev server from a script.** The `users()` fixture only
works inside `deepspace test`. For exploratory scripts against
`deepspace dev` or a deployed URL:

```ts
import { chromium } from '@playwright/test'
import { chromiumLaunchOptions, newSignedInContext, pickTestAccounts } from 'deepspace/testing'

const browser = await chromium.launch(chromiumLaunchOptions())
const context = await newSignedInContext(browser, pickTestAccounts(1)[0], 'http://localhost:5173')
```

**Response headers.** `public/_headers` applies to static assets in production
and in current starter previews. Set headers for Worker responses in the
Worker. Verify framing and CSP on a deployed URL. Never host executable uploads in the app origin. To frame a trusted,
app-authored static file, add a rule for that path with
`! X-Frame-Options`, `! Content-Security-Policy`, and a CSP with
`frame-ancestors 'self'`; a client route can't be framed that way. A strict
`script-src` that reaches dev pages some other way (a header set in worker
code) blocks the inline React refresh script Vite injects, and the page stays
blank.

**Outbound requests from the worker.** If a provider refuses requests from
your region, you see the provider's code (often `forbidden`), which can read
like an auth error. Requests reach providers through the platform from the
region they entered Cloudflare, so the deployed app is refused the same way
for callers in that region; compare with a call from another region before
debugging credentials.

**Outbound requests that never answer.** A worker `fetch` has no default
timeout, and nothing is logged while it waits: a host that is blocked from
your network (a font CDN, say) just looks like a slow route. Pass
`signal: AbortSignal.timeout(ms)` and log the host when it fails, then fall
back.

**Which CLI runs.** Inside an app, `npx deepspace <command>` runs the copy in
`node_modules`, the version the app builds against. `npx deepspace@latest`
asks the registry and may install a fresh copy on every call, so keep it for
`app update` (which targets the newest release) and `npm create
deepspace@latest`.
