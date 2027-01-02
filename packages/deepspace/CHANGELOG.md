# deepspace

## 0.57.1

### Patch Changes

- DeepSpace now checks app access before issuing an app token. Callers without permission get `app_token_forbidden` immediately, unknown apps return `app_not_found`, and temporary access check failures return a retryable `app_access_unavailable`.

## 0.57.0

### Minor Changes

- Prepare one-use ZeroSettle replies with inline reply IDs, direct iMessage text styling and an optional plain-text fallback for a confirmed unsupported-format refusal. Direct and group replies check the sender, automation settings, opt-outs and applicable group membership before reservation. Direct channels and the signed webhook router can opt in to lowercase Apple Account email handles.

### Patch Changes

- Requests to apps' files are now charged with the daily Durable Objects and Workers Logs usage: $4.95 per million writes and $0.396 per million reads. A file up to 20 MiB uploads as one write; a larger one uploads in 20 MiB parts, each a write. Dashboard Billing shows the total as File requests
- `deepspace app domain attach` now says when a domain is still being set up instead of always reporting that it points at the app, and returns the domain's `status`.

## 0.56.0

### Minor Changes

- Raise native agent HTTP requests and responses to 1 MiB. Transfer up to 4 MiB through existing tools with resumable file input, UTF-8 fields and verified output to a new file. Keep model-facing limits and never automatically repeat tool execution.

### Patch Changes

- Isolate named app Git remotes and refuse conflicting destinations before pushing. Add --env to push and activity, show target and configuration differences in status and deploy, and report the confirmed live commit and readiness duration.

## 0.55.0

### Minor Changes

- Conversation agents can now accept new objectives from explicitly authorized contacts or verified group editors. Assignments persist with the original message, work with daily reminders and evidence, and require no change to delivery permissions. Existing conversations keep their fixed task lists unless configured to accept additions.

## 0.54.0

### Minor Changes

- New `records_createOnce`, `records_updateOnce` and `records_deleteOnce` agent tools require an `operationId` for matching retries within 24 hours. Keyed writes return compact receipts. Use `commitOnce` in custom SQLite Durable Objects. Existing apps can adopt the optional `2026-12-agent-receipts` migration. Check discovery before using these tools.

  Use `appFileReferences` to give a verified reader temporary access to one revision of a private file. Use `observeBinding` to correlate failed object calls with the deployment's `releaseOperationId` and binding diagnostics.

  The package includes a custom socket room example with public observers and an authenticated HTTPS handoff. See `PITFALLS.md` for setup and keyboard focus guidance.

  A busy dev or test port now suggests a free alternative. Playwright `users()` leases accounts per worker. Provide enough accounts for concurrent workers, run serially, or pass `shared: true` for tests that intentionally share an identity.

## 0.53.0

### Minor Changes

- Test streaming tool calls offline with `createAgentTestProvider` from `deepspace/testing/ai`. New apps include a runnable unit test. Chat now explains in-stream billing failures and returns failed prompts for review without resending them across chats. Existing apps can adopt the changes through the optional `2026-12-chat-stream-recovery` migration.

  New apps use dynamic viewport heights and apply static header and redirect rules in local development and browser tests. See migration `2026-12-preview-viewport`. Inline and opaque documents can import SDK helpers without initiating authentication. Keep sign-in in the app document.

  Use `probePageAssets` from `deepspace/testing` to check startup responses and edge locations in Playwright. New starter builds offer a manual retry when the entry module fails to load. Test fixtures verify sessions before caching them, including on cold WebKit loopback origins. Registered accounts sign in once to populate an ID-specific cache. For diagnostics pass `account.userId` as the third argument to `getStatePathForEmail` or use the path returned by `ensureStorageState`.

## 0.52.0

### Minor Changes

- Protect linked Git checkouts during first push and preserve confirmed push results when local bookkeeping fails. Add opt-in release checks for custom Durable Objects, tool limit and transport discovery, compact receipts for large record writes, checkout-scoped `dev stop`, and early dependency scanning for browser workers. The CLI no longer replays tool writes on HTTP 401. Stop dev before running tests or deploying from the same checkout.

## 0.51.0

### Minor Changes

- Start and operate ZeroSettle iMessage group conversations with verified membership, speaker-specific evidence, and separate routing for group and direct messages.

## 0.50.0

### Minor Changes

- Manage multiple recipients on one messaging line with a durable contact directory, signed ZeroSettle routing and exact, reviewed one-off texts.

## 0.49.0

### Minor Changes

- Add durable two-way conversation agents to `deepspace/worker` with a ZeroSettle adapter, a DeepSpace tool-loop planner, evidence-based daily checks, and per-message review controls.

## 0.48.1

### Patch Changes

- Prerendered pages now link their own CSS, so a visitor no longer sees unstyled markup until JavaScript loads. `deepspaceBuild()` adds the links at build time: existing apps get the fix by updating `deepspace` and redeploying, with no source change. `deepspace deploy` also shows warnings from the SDK's build plugins, which a passing build used to hide.

## 0.48.0

### Minor Changes

- Add GPT-6.3 Astra and move all OpenAI agent models to stateless Responses. Application functions can continue with reasoning enabled. The SDK no longer rewrites request bodies to force reasoning off.

  Requests for these models support inline text, structured text output and application-defined functions. Hosted tools, remote content and stored state are unavailable. Existing Chat Completions clients and direct-only models retain their endpoint.

### Patch Changes

- Update Better Auth to 1.7.16 to address GHSA-q747-mqgr-4gh7 in installed apps.

## 0.47.5

### Patch Changes

- `polymarket/price-history` works again. Polymarket retired the CLOB price history it read on 2026-12-11, so every call answered HTTP 410. It now reads Polymarket's Data API, with the same inputs and the same `{ history: [{ t, p }] }` result. Requests the Data API refuses are refused before any charge: a call takes `interval` or `startTs` (not both, and `endTs` needs `startTs`); `startTs` to `endTs`, or to now, spans at most 15 days (use `interval: '1m'` or `'max'` for longer); and `fidelity` is 1 to 1440 minutes, at least 10 with `1m` or `max` and 5 with `1w`. With `max`, a `fidelity` under 180 covers only the last 30 days. The last point is the latest price in the window, so it can fall between buckets.
- Add `verifyTimestampedWebhook` to `deepspace/worker` for verifying timestamped HMAC-SHA256 webhook deliveries against the raw request bytes. The `openai/chat-completion` integration now forwards `response_format` for JSON mode and structured outputs. Omitted and null formats keep the existing text behavior.

## 0.47.4

### Patch Changes

- From 2026-12-16, apps' Durable Objects and Workers Logs usage is charged, and when an owner's balance stays below zero for 24 hours after a warning email, their apps pause until they add credits and resume them
- Check whether an asset was stored before retrying an HTTP 503 during deploy. Report when a private app refuses the public readiness check and include the HTTP status in JSON output.
- Speed up searches for rare UTC cron schedules by skipping straight to midnight on days that cannot match.

## 0.47.3

### Patch Changes

- Keep CLI options in effect across command groups, reject conflicting or empty targets, and validate secrets before making changes. Concurrent first-use commands now share app registration and preserve Wrangler configuration edits. Deploy checks the build revision before pushing, keeps progress off JSON stdout, and offers recovery commands scoped to the selected app and environment.

## 0.47.2

### Patch Changes

- Keep live queries and room connections in sync across filter, room and user changes. Coalesce page refreshes, resume jobs on the next alarm, recover interrupted multipart uploads, validate deploys before pushing and repair partial feature registrations.

  Use the same app and secrets configuration for local development and tests. Reject blank environment names before startup. Isolate collaborative documents across readers. Show canvas edits to their authors and restore replaced shapes on undo. Reduce quota lookups during multipart uploads and check upload ownership when retrying cleanup.

  Keep shared records and writes in their original rooms across navigation and account changes. Reject invalid deploy and secrets selectors before authentication. Preserve aliased feature imports and prevent late upload parts from renewing released reservations.

## 0.47.1

### Patch Changes

- Documentation sites show Markdown images. `![alt](src)`, an image inside a link (such as a badge) and raw `<img>` now render as images; before, they were published as escaped `<img …>` text. Remote `https:` images work in all three forms. Local images from the documentation folder work only as inline `![alt](./path)`, not in raw `<img>` or reference-style images. An image with a `javascript:` or `data:` source is removed.
- App owners and collaborators can edit a deployed record room with `deepspace data sql --write`, query a read-only snapshot with `deepspace data sql`, or save it with `deepspace data export`. The platform checks membership on every request. App activity identifies who requested live SQL or downloaded a snapshot.

  Hosted apps retire `/api/debug`, including deployments with `ALLOW_DEBUG_ROUTES` enabled. Local diagnostics use `DEEPSPACE_DEV`. Existing apps can use the new CLI without redeploying.

## 0.47.0

### Minor Changes

- Integrations and the model catalog move to each provider's current models, priced from the providers' own pricing pages (read 2026-12-09).
  - `gemini/generate-image` no longer accepts `maxOutputTokens`. Google's image models refuse it (Nano Banana 3 returns an error) or stop before the image (`gemini-3.1-flash-lite-image` returned no image), so it is dropped from requests.
  - When an agent reaches its tool-call limit, the final reply is sent without the turn's thinking blocks, because Claude Fable 5.2 refuses replayed thinking once the tools are removed.
  - `gemini/generate-image` adds `gemini-nano-banana-3` (Nano Banana 3, up to 8K) and `gemini-3.1-flash-lite-image` (Nano Banana 2 Lite), the new default. `gemini-2.5-flash-image` works until Google retires it on 2027-03-15, then is refused with HTTP 410 `model_retired` naming `gemini-3.1-flash-lite-image`. The retired `gemini-3.1-flash-image-preview` now names `gemini-nano-banana-3` as its replacement, as Google does.
  - `openai/chat-completion` defaults to `gpt-6.2-sol`. `gpt-6.2-sol` and `gpt-6.2-astra` bill at their own Standard and Fast rates instead of the worst-case fallback, and join the model catalog for direct generation. `gpt-5`, `gpt-5-pro`, `o3` and `o3-pro`, which OpenAI retires on 2026-12-11, now name `gpt-6.2-sol` as their replacement. `gpt-5.1` and `gpt-5.4-nano` are refused from 2027-04-01.
  - `openai/generate-image` defaults to `gpt-image-2.6-sunburst`; `gpt-image-2` is refused from 2027-02-10.
  - `speech/speech-to-text` adds `gpt-transcribe` ($0.0045 a minute), the new default. `whisper-1`, `gpt-4o-transcribe` and `gpt-4o-mini-transcribe` are refused from 2027-02-26. Timestamped formats (`srt`, `vtt`, `verbose_json`) still default to `whisper-1`; asking another model for one, or asking after whisper-1 retires, is a 400 before any charge. Uploads are labelled by their real format, so MP3, WebM, OGG, FLAC and M4A transcribe with every model (M4A failed before), and a browser recording's `data:audio/webm;codecs=opus;base64,` URL is accepted.
  - `openai-realtime/create-session` uses `gpt-realtime-2.1`, OpenAI's replacement for `gpt-realtime` (retired 2027-01-20).
  - `anthropic/chat-completion` and the AI proxy price `claude-fable-5-2` ($8 / $40 per 1M tokens) instead of the fallback rate. Claude Fable 5.2 replaces Fable 5.1 in the model catalog; Fable 5.1 stays resolvable.
  - `elevenlabs/generate-speech` and `generate-speech-with-timestamps` add `eleven_v4` and `eleven_v4_turbo` (the new default). Prices follow ElevenLabs' current rates: $0.04 per 1,000 characters for v4 Turbo, Flash and the older Turbo models (was $0.05), $0.08 for v4, Multilingual v2 and v3 (was $0.10). `create-agent` defaults to `eleven_v4_turbo` in every language.

### Patch Changes

- Raise the default asset limit to 200 MiB per deploy and repository storage to 512 MiB per app. Show the 25 MiB file limit and the deduplicated deploy limit in `deepspace deploy --help`. Check for stored files after interrupted uploads and retry only missing content.

## 0.46.0

### Minor Changes

- `deepspace app resume`, and `app usage`/`app list` show owed credits and paused apps
- CLI and agents.
  - `deepspace integrations invoke` and `deepspace agent invoke` accept each other's spelling of the JSON body (`--body`/`--body-file` and `--input`/`--input-file`); giving both spellings at once is refused as `conflicting_option` instead of one being dropped.
  - `deepspace integrations invoke` reports a 2xx answer whose body is `null` or an array as `invalid_response` (the call may still have been billed) instead of crashing with a TypeError.
  - `deepSpaceAgentErrorSummary` adds `hint=provider_region_blocked` or `hint=provider_refused` when a provider refuses by region or policy.
  - `ResolvedDeepSpaceAgentModel` has `id`, the same catalog id `listDeepSpaceAgentModels` returns (`modelId` stays for existing callers).

- Machine credentials: scoped tokens are refused as sessions, and an app's credentials can be rotated.
  - A scope `verifyJwt` refuses now comes back as `reason: 'scope_not_accepted'` on the outcome, so a route can answer a named 403 instead of treating the token as invalid. The platform answers an app token on a route that doesn't take one with 403 `app_token_not_accepted`, and refuses it on integrations that act on a connected account (Google, Composio tool runs) unless the call is a Composio act-as (`callComposio(env, ..., { asUser })`).
  - `deepspace app rotate-credentials` (owner or admin) revokes an app's machine credentials after a leak by starting a new credentials generation, an integer per app that starts at 0. Owner tokens carry the generation they were minted in and the identity token is derived from it (`<n>.<hmac>` after the first rotation), and both are accepted only in the current generation. The live app's integration and file calls fail until the owner's next `deepspace deploy` or `deepspace rollback`; a collaborator's deploy or rollback installs the new identity token but keeps the revoked owner token, and answers with an `owner_redeploy_required` warning. Accepting an ownership transfer starts a new generation too. `verifyAppIdentityToken` from `deepspace/worker` checks the MAC before reading the registry, so forged tokens never reach it.

- Sockets wait on a paused app instead of retrying, and reconnect within about a minute of Resume; sockets to an undeployed app stop. New `useAppAvailability()` hook
- Records: field compare-and-set, blind updates, and confirmed writes on page load.
  - `records.update` takes `ifMatch` beside `ifUpdatedAt`: the update applies only if those fields still hold those values (compared as stored: `false` matches `0`, `null` an empty field, JSON ignores key order), checked and written in one step. A mismatch is refused with `code: 'conflict'`, as a stale `ifUpdatedAt` is, plus `details.current` for a caller who may read the record. Server actions and cron pass it as an update option (`tools.update(collection, id, data, { ifMatch })`), agent tools as a `records.update` parameter. A precondition named but undefined (`{ ifMatch: undefined }`) is refused instead of dropped, so it can't turn into an unconditional write. Failed `ToolResult`s may carry `details`, and `ToolErrorCode` names every refusal code; a failed cron record tool throws `CronToolError` with its `code` and `details`.
  - A role that may update a record but not read it (the claim pattern) still can, blind: the answer carries only the record id, `ifMatch` and `ifUpdatedAt` need read access, and any refusal after the permission check is one constant `UPDATE REFUSED` message, so no answer depends on a stored value the caller can't see (a duplicate under `uniqueOn` used to print the stored values). An update of a missing record and of one the caller may neither update nor read get the same `not_found` answer. Resending a field's stored value is not a change, compared as stored.
  - `createConfirmed`, `putConfirmed` and `removeConfirmed` take `{ waitForReady }` (`true` for 10 seconds, or milliseconds) to wait for the room's first connection instead of rejecting with `not_ready`. A waiting write belongs to the user and room it was made for: it moves to a new connection for the same pair, and is cancelled (`WriteCancelledError`) when either changes or the scope unmounts. `ConfirmedWriteOptions` is exported.
  - Record sockets reconnect with jittered backoff that resets only once a connection has stayed up for 10 seconds, so a room that accepts and drops a socket is not retried every second; write request ids come from `crypto.randomUUID()`.
  - A RecordRoom Yjs field whose change can't be stored is dropped and reloaded instead of relayed, and `yjs.setText` reports the failure.

- Room handler signatures, refusal codes, and agent tool errors.
  - Breaking for code that calls the room handlers from `deepspace/server` directly (apps built on `RecordRoom` are unaffected): the positional caller arguments are one object. `putRecord(ctx, caller, write)` takes a `RecordCaller` (`{ userId, role, rbac }`) and a `RecordWrite` (`{ collection, recordId, data, mode?, ifMatch?, ifUpdatedAt?, system? }`, where `mode: 'create'` is `ifAbsent`) instead of nine arguments ending in two booleans and an options object; `readRecord` and `deleteRecord` take `(ctx, caller, collection, recordId)`; `executeQuery(ctx, query, reader, options?)` takes the caller instead of `userId, userRole, skipUserRbac`; `recordMatchesSubscription({ collection, record }, query, reader, schema, permissions)`; `broadcastChange(ctx, { collection, record, changeType, previous? })`.
  - `registerUser(sql, { userId, name, email, imageUrl?, isAdmin, defaultRole? }, registry?)` takes one registration object and is synchronous. Without `defaultRole` a new user gets the users schema's `defaultRole`, else `member`; the tools API's `users.register` used to hardcode `member` whatever the schema said.
  - Every record refusal carries a code (`unknown_collection`, `not_found`, `denied`, `invalid`, `duplicate`, `conflict`, `refused`; `ToolErrorCode`), and the tools API maps status from the code alone (`not_found` 404, `conflict` 409) instead of matching the sentence.
  - An agent tool that throws a plain `Error` is logged as `[agent-tools] tool "<name>" threw (error <id>)` and the caller's `tool_execution_failed` carries the same id. `BUILT_IN_TOOLS` documents each tool's result shape, and `toolDescriptionForModel(tool)` adds it to the description the model reads; new scaffolds' `src/ai/tools.ts` uses it.
  - `getOrCreateYjsDoc` (from `deepspace/server`) no longer saves changes made on the document it returns: RecordRoom Yjs fields save through `changeYjsDoc(ctx, docKey, (doc) => ...)`, now exported, which stores the change and returns the update to relay. Code that edited the returned document directly must switch to `changeYjsDoc`, or its edits are lost when the room unloads.

- Scaffold security: the integration allowlist and a hardened sign-in return cookie.
  - The browser integration proxy reaches only integrations listed in `src/integrations.ts` (others answer 404 instead of running on the owner's credits; `'*': { billing: 'user' }` allows the rest on each caller's credits). The OAuth disconnect route takes only a plain-identifier provider (`SAFE_PATH_SEGMENT`). The proxy, server actions and cron share `callIntegration`, `integrationConfig` and `integrationHeaders` from `deepspace/worker`.
  - The social sign-in return page rides in a `__Host-` cookie (`SIGN_IN_RETURN_COOKIE` is now `__Host-ds_sign_in_return`, `Path=/`), so another app on the shared `app.space` domain can't plant it, and `signInReturnPath` refuses a value with control characters instead of letting URL parsing drop them. A sign-in already under way when an app updates lands on its home page instead of its starting page.
  - Existing apps keep their copied routes: `deepspace app update` lists `2026-12-integration-allowlist` (security, apply promptly; it includes when to run `deepspace app rotate-credentials`); new scaffolds have it recorded. The Composio migration's cleanup now runs with the owner's own session token, since the platform refuses the app's token on connected accounts.
  - Cron's `integrations.call` goes through the same `callIntegration` path and throws a `CronToolError` carrying the integration's `code`, `status` and `details`.

- Scaffold UI: the focus ring from the SDK, popups that keep their clicks, and sign-in without email by default.
  - The theme focus ring ships with the SDK, so later fixes arrive with an upgrade: `deepspace/focus.css` (the `focus-ring:` variant, `focus-ring-none`, and the base rules) and `installFocusSource` from `deepspace/focus`. It draws one ring inside every control (a `--color-ring` outline with a `--color-background` band inside it), so overflow-hidden parents can't clip it and it shows on any fill; click controls show it only when focus moved by keyboard, so a click and a shortcut no longer leave a ring behind. `focus-ring-none` opts an element out; the scaffold's Checkbox and Switch, too small for the band, draw it 2px outside. SDK features no longer draw their own rings.
  - Menus, popovers, selects and dialogs stop click and double-click from bubbling through the portal to the trigger's ancestors (`containClick`). Dialog content no longer widens with long unbroken text, and `public/_headers` drops the `document-domain` permissions policy Chrome warns about.
  - `AuthOverlay` offers GitHub and Google only by default; email/password sign-in, for accounts provisioned through the CLI or API, is opt-in (`emailSignIn`, or `?auth=email`). The default title is "Sign in", `poweredBy={false}` hides the attribution line, and `returnTo` sets the page social sign-in lands on (the current page by default).
  - New scaffolds pre-bundle every client component's dependencies (`optimizeDeps.entries`), so `deepspace dev` doesn't reload the page the first time a route imports a new package.

- YjsRoom: storage that scales, a server API, and deletion.
  - `YjsRoom` stores a snapshot plus an append-only update log, compacted every 200 updates or 512 KB, instead of rewriting the whole document on every keystroke. A snapshot that fits in one SQLite value is the `yjs_state` row older SDKs read, so a rollback still opens the document; a larger one is split into 1 MB `yjs_snapshot` rows. Every change takes one path (apply, store, relay), and a failed write closes the room's sockets with 1011 and reloads from storage.
  - Server code reaches a document through `readYjsState`, `readYjsDocument`, `applyYjsUpdate`, `editYjsDocument` and `clearYjsDocument` from `deepspace/worker`. Edits reach every connected client; an update built on changes the room doesn't have is refused whole (`YjsUpdateMissingDependenciesError`, 409). `refreshYjsDocumentAccess(env.YJS_ROOMS, docId)` reconnects every client so a removed editor's role check runs again.
  - `clearYjsDocument` deletes a document for good: the room keeps a tombstone and refuses sockets (close code `YJS_DOCUMENT_DELETED_CLOSE_CODE`, 4410) and writes (`YjsDocumentDeletedError`, 410) for that id, so a tab holding a copy can't push it back. `useYjsRoom` returns `deleted` and stops reconnecting. New scaffolds' `/ws/yjs/:docId` route answers an id with no documents record the same way (`yjsDocumentDeletedResponse()`), instead of a 403 the client retried forever. The close code, both errors and their status mapping live in the shared protocol, exported from `deepspace` and `deepspace/worker`.
  - Yjs awareness drops a peer that sends nothing for 30 seconds and re-sends the local state every 15 seconds (`new Awareness(doc, { outdatedTimeoutMs })`). Each client's awareness clock survives leaving, hibernation and StrictMode remounts, and the room hooks broadcast only local changes.

### Patch Changes

- CLI deploy and rollback report what actually happened, and the long CLI commands are split into named steps.
  - `deepspace deploy` no longer reports an edge confirmation for a release the platform returned without a URL (it says the platform returned no URL), and `deepspace rollback` no longer prints an unverified rollback as live.
  - `status`, `push`, `pull`, `activity`, `undeploy` and the `workspace` commands (`attach`, `drop`, `land`, `new`, `status`, `sync`) are restructured into named steps. Every message, code and action is unchanged; `land` and `drop` share one `cleanup_incomplete` refusal.

- Raise the `cross-spawn` floor to ^7.1.2 in the CLI and the scaffolder (GHSA-ghv9-86vm-4v8m). On Windows, the CLI runs `npx`, `npm` and other `.cmd` shims through `cross-spawn`, and versions before 7.1.0 could let an argument inject a command when the target is a batch file. macOS and Linux behave as before.
- Fixes in the shipped features, found while splitting their largest components.
  - Documents feature: the library sorts and dates by last modification ("Last modified", from `updatedAt`) instead of creation; Enter or Space typed in a card's rename field no longer opens the document; a failed rename, move, delete, folder change or title save shows a toast instead of being dropped; a query error reads "Documents could not load" instead of "No documents yet".
  - Tasks feature: Claim is offered to members only (a viewer's claim was a refused write), an empty filter names itself ("No claimed challenges", not "No mine challenges"), and failed writes show a toast.
  - Topbar feature: the user menu closes when an item is chosen or on Escape, and only listens for outside clicks while open. Messaging: the message toolbar also shows on keyboard focus, and its emoji buttons are named for screen readers.
  - AI chat (feature and copilot template, still identical): the chat panel is split into model, kept-chat-id, messages, stick-to-bottom and autosize hooks with composer, turn and error components; behavior unchanged.
  - `PITFALLS.md` ships with the `deepspace` package, matching the installed version, and every scaffold's AGENTS.md links it.

- The default active-app limits are now 3 on the free plan (was 1) and 5 on Starter (was 4). `DEPLOYED_APPS_DEFAULTS` carries the new numbers; the platform's `DEPLOYED_APPS_*_LIMIT` vars still override them.
- `openai/generate-image` and `gemini/generate-image` bill each kind of token at the model's own price. They used to bill every token at the image-output price.
  - Prompt tokens: $5 per 1M on the GPT Image models (was $30), and $0.30, $1.50 and $2.00 per 1M on `gemini-2.5-flash-image`, `gemini-nano-banana-2.1` and `gemini-3-pro-image` (was $30, $30 and $120).
  - Gemini thinking tokens, and output tokens Google labels as text: $2.50, $7.50 and $12 per 1M on those models (was $30, $30 and $120).
  - Image output, and any Gemini output token without a label, keeps the image-output price. All prices are before markup.

  Responses now include `costUsd`, what the provider charged for the call before markup; `usage` is unchanged. The integration catalog lists both endpoints as metered at the provider's actual cost.

- `RegistryClientError` carries `activeApps` on an active-app `quota_exceeded` refusal: the count the registry decided on. It is `undefined` on every other registry error.
- `speech/text-to-speech` moves to Google Gemini 3.8 TTS, because OpenAI retires `tts-1`, `tts-1-hd` and `gpt-4o-mini-tts` on 2027-01-06.
  - New models `gemini-3.8-flash-tts` (the default, which reads long text completely) and `gemini-3.8-flash-lite-tts` (two-thirds of the audio price, but it can skip lines in long, repetitive text such as lists). Both take any of Google's prebuilt voices: the 30 studio voices (such as `Kore`, `Puck` and `Zephyr`), or a voice from Google's larger library by its id (such as `en-us-advisor-1`). Google checks the name; an unknown one is a 400 with no charge. `instructions` becomes Gemini's style prompt.
  - Gemini returns WAV (the default), `mp3` or raw PCM, at any length. A request for `opus`, `aac` or `flac` returns WAV, labelled `response_format: "wav"`, with a `warning`. Gemini has no speed setting, so a `speed` other than 1 is sent as a style hint to speak slowly or quickly, with a `warning`.
  - Long text is spoken in pieces split at sentence ends and returned as one clip. One response carries at most 10 minutes of audio; longer audio stops early, at a sentence end where the text has one, and a `warning` says which character to continue from.
  - Until 2027-01-06, requests that name an OpenAI model or voice, or name neither a model nor a voice, still use OpenAI, at the same price, and the response carries a `warning` saying what changes. From then:
    - An OpenAI model is refused with HTTP 410 `model_retired`, naming `gemini-3.8-flash-tts` as its replacement.
    - An OpenAI voice is refused with HTTP 410 `voice_retired`, which points to Google's voices.
    - A request naming neither a model nor a voice uses `gemini-3.8-flash-tts` with voice `Kore`.
    - Refusals happen before any charge.
  - Billing follows the provider's reported usage. Responses add `costUsd`, and `warning` when there is one. The endpoint's input fields and response fields are otherwise unchanged.

## 0.45.0

### Minor Changes

- Boolean columns (`interpretation: { kind: 'boolean' }`) now read back as `true`/`false` from `useQuery`, `tools.query`, `tools.get` and every other record read, instead of the `1`/`0` they are stored as. Filters compare in stored form, so `where: { done: true }` works on the initial query and on live updates (it used to throw or match nothing), and existing `where: { done: 1 }` filters keep matching. Re-sending an unchanged boolean, as `true`/`false` or as the `1`/`0` older code read back, no longer trips `writableFields` or `immutable` or fires a `timestampTrigger`. If your app compares a boolean column with `=== 1` or `=== 0`, compare with `true`/`false` instead.
- The chat-history helpers work with extended chat schemas. `createChat(stub, userId, { extra })`, `updateChat(stub, chatId, userId, { extra })` and `appendMessage(stub, { …, extra })` write the columns your app added to `ai-chats` or `ai-messages` (for example `projectId`, `runState`, `usage`), and `getChat`, `createChat` and `loadMessages` return them as `row.extra`. `extra` cannot set a base column such as the owner or the chat id. `updateChat` now returns `false`, instead of throwing, when the chat is deleted between its ownership check and the write.
- Worker code can now read and cancel background jobs. `getJob(env.JOB_ROOMS, roomId, jobId)` returns a job's status, progress, result or error (poll it to wait for a job a server action enqueued), and `cancelJob(env.JOB_ROOMS, roomId, jobId)` cancels it. Both sit next to `enqueueJob`. Canceling a running job fires its handler's `ctx.signal`.
- Background jobs are now private to the user who enqueued them. A `JobRoom` used to broadcast every job's type, payload, progress, result and error to every member, and let any member cancel or retry anyone's job. Now `useJobs` shows each user only their own jobs (`job.enqueuedBy`), and cancel and retry are refused for anyone else's. The new `authorizeAllJobs` option admits users to every job, including jobs server code enqueued without `enqueuedBy`; new scaffolds admit admins. To keep a queue shared by design, pass `authorizeAllJobs: () => true`. The new `clientJobTypes` option limits which job types clients may enqueue over the socket, while worker code can still enqueue any type; a refused `enqueue()` rejects with the room's reason. `job.enqueuedBy` is now documented as the identity a handler should authorize against, because `payload` is whatever the caller sent.
- A job whose handler decides a failure is final now fails at once, with the handler's own message. JobRoom decided whether to retry from the job row as it was before the handler ran, so a handler that lowered `max_attempts` during its run (to stop retrying, say, after running out of credits) still got one more run, and that run's different error replaced the real reason. The retry check now reads the row after the run. There is also a supported way to say so: `throw new NonRetryableJobError(message)` from `deepspace/worker` fails the job immediately, whatever attempts remain, without writing to the `jobs` table. A manual retry still runs it again.
- `createActionTools(env, { userId })` from `deepspace/worker` builds the same `ActionTools` server actions get, so job handlers, cron tasks and webhook routes can read and write as a specific member without copying the scaffold's private factory. Records they create are stamped with that member, both in `userBound` columns and in `createdBy`. Pass `enforcePermissions: true` to apply that member's read and write rules, and `integrations` (the app's `src/integrations.ts`) to call integrations: without it every integration call is refused (`code: 'integrations_config_required'`), and without a `callerJwt` the user-billed ones are refused (`code: 'caller_token_required'`), so neither is billed to the owner. `ActionTools` also gains `setRole(userId, role)` for server-side role changes, and `query` now types `offset` and `nextOffset`. New scaffolds build action tools with it. Existing apps that type-check their own `ActionTools` factory should switch to it, as described by `deepspace update` (migration `2026-11-sdk-action-tools`).
- Server record writes can state what they expect. `tools.create(collection, data, { recordId, ifAbsent: true })` refuses with `code: 'conflict'` instead of replacing a record that already has that id, and `tools.update(collection, id, data, { ifUpdatedAt })` refuses with `code: 'conflict'` when another write has landed since the record was read (compare-and-set). The precondition is checked after the record's own permission, so a writer the record refuses gets the usual denial, not its `updatedAt`, and before field permissions, so a stale copy is answered with the conflict. Successful writes return the stored `record`, including its new `updatedAt`. A missing record is now reported with `code: 'not_found'` from `get`, `update` and `delete`, and the message names the collection and id. `updatedAt` now strictly increases on every write to a record, even for two writes within one millisecond.
- GitHub and Google sign-in started with `signIn.social(...)` now finish. Before, it posted through the app's `/api/auth` proxy, Better Auth's state cookie landed on the app's host, and every attempt ended on "Sign-in didn't finish". `signIn.social` (and `authClient.signIn.social`) now navigates to the app's `/api/auth/social-redirect`, the path `<AuthOverlay />` already used, so there is one way to sign in with a provider. It accepts `provider`, `callbackURL` (a page on this app) and `disableRedirect`; other Better Auth options were never honored and are no longer in its type.

  A signed-in person now returns to the page sign-in started on, not always `/home`. `deepspace/worker` adds `socialSignInStart` and `socialSignInComplete` for the two routes, and new scaffolds use them with `home: '/home'` as the landing page when sign-in named none. The return page is checked with `signInReturnPath`, also exported, which accepts only a path on the app's own origin: it refuses other hosts in every spelling (`//host`, `/\host`, and dot segments such as `/.//host` that normalize to it) and `/api` paths, percent-encoded or not. Existing apps: `deepspace update` lists migration `2026-11-sign-in-return`.

- `writableFields` can now be keyed by the writer's relationship to the record: `writableFields: { own: ['name', 'settings', 'body'], collaborator: ['body'] }` lets a shared project's owner edit its settings while its collaborators edit only its content, all within the same role. The keys are `own` (the owner; every create counts as `own`), `collaborator`, and `other` (anyone else the role's `update` level admits). A relationship you do not list may write no fields. A plain list works as before.

### Patch Changes

- The sign-in overlay's GitHub and Google buttons work again after you press Back from the provider's page. Before, the browser could restore the overlay from its back/forward cache with every button still disabled.
- One invalid cron task no longer stops every scheduled task. `CronRoom` used to throw from its constructor on the first bad entry in `src/cron.ts`, so the room never started and none of the app's tasks ran, with the cause only in the worker log. Each task is now validated on its own. An invalid or duplicate task is logged as `[cron] task "…" is not scheduled: …`, appears in `useCronMonitor` with a `configError` (the cron feature's log page shows the reason), and is not run, while the other tasks run normally. Task names may now use letters, digits, `.`, `_`, `:` and `-` (for example `automations.tick`), still 1-64 characters.
- When a deploy goes live but the platform has not finished recording it, `deploy` now sends the same request again up to 3 times, waiting 5, 10 and 20 seconds, before reporting `release_reconciliation_pending`. The platform also no longer locks an app when that last step fails: a first deploy has nothing left to check after its upload, and any later deploy, rollback, undeploy or transfer finishes an unrecorded release once it is 5 minutes old. Before, only rerunning the identical deploy could, which never worked for the first deploy of a GitHub-source app. A deploy or rollback that another command overtakes before its upload now answers `release_superseded` instead of saying it may be live. A `rollback` that finds an unrecorded release records it and answers `release_recorded`: run it again to roll back from that release.
- `deploy` no longer fails on apps with many static files while the platform is still finishing. The platform copies an app's files to Cloudflare several at a time instead of one by one (8,000 small files took about 2 minutes instead of over 10), and `deploy` and `rollback` now stay connected however long that takes, giving up on an attempt only if the platform goes silent for a minute or it passes 20 minutes. Before, `deploy` gave up after 4 minutes and `rollback` after 5. A long deploy keeps its lock on the app and on the project folder for as long as it runs, and if the platform stops before answering, `deploy` says so instead of rerunning the whole commit and printing `terminated`. Static files are also served with the same content types wrangler gives them, so `.mjs` files load as JavaScript (module workers such as MapLibre's no longer break), and `.wasm`, `.glb`, `.mp3`, `.pdf` and other common types are no longer served as generic binary. An app's next deploy re-sends all its files to Cloudflare once, which also corrects the type of files uploaded before.
- `deepspace dev` and `deepspace test` now set `DEEPSPACE_DEV=true` in the local Worker env, so app code can tell a local run from a deployed one (for example to allow a mock webhook endpoint only in tests). Deployed Workers never receive it: the name is reserved, so it cannot be set as an app secret or binding. Apps had been borrowing `ALLOW_DEBUG_ROUTES` for this, but a deployed app can turn that on.
- Declaring managed knowledge (`[[ai_search]] instance_name = "auto"`) no longer stops `deepspace dev` and `deepspace test` from starting. The Cloudflare Vite plugin used to request a remote preview of an instance named "auto" (API code 10360). The binding exists only for deploy to provision, and the platform never forwards it into the Worker, so local runs now use a generated config without it. `knowledge(env)` works locally against the app's deployed instance, and `deploy` is unchanged.
- A failed dev-server restart no longer leaves a server that answers 404. When Vite restarts in place (after a `wrangler.toml` or `.dev.vars` change) while the Worker cannot load, it kept the old server without its Worker runtime, and every request 404ed even after the file was fixed. `deepspaceBuild()` now detects the failed restart. Under `deepspace dev` it stops that server, and `deepspace dev` starts a fresh one on the next file change; under plain `vite` it says what happened. Edits to `wrangler.toml` now also reach a running `deepspace dev` that uses a generated config (an `--env` run, or an app with managed knowledge).
- `deepspace dev start` keeps a shared dev server alive. When a server that has been serving stops, `deepspace dev` now waits for the next file change and starts it again instead of ending; a server that never came up still fails with `dev_server_failed`. `deepspace dev start --force` rebuilds Vite's dependency cache, for page loads stuck on `/node_modules/.vite/deps/…` after a new dependency.
- `deepspace dev start` no longer refuses to start when auth.deep.space or the deploy service cannot be reached. If an earlier start wrote `.dev.vars`, the server starts on that file with a warning that names when it was written. Secrets changed since then are not loaded, and sign-in, AI and integration calls still need the network. `--json` reports `offline: true` and `devVarsWrittenAt`. A refusal from a service that answered (logged out, no access, unknown app), or an outage with no `.dev.vars` yet, still stops the start. So does a `.dev.vars` holding another secrets config's or another app's secrets (for example an `--env staging` start after a production one), which is refused with `network_error` rather than run on the wrong secrets. `deepspace test run` still needs the network.
- The documentation reader keeps working in `deepspace dev` after you edit a page. Each rebuild writes new hashed script chunks, and the dev server used to answer 404 for them until it restarted. The page still rendered, but search, the assistant and the theme toggle silently stopped working. A broken documentation page no longer stops the dev server either: the error is logged, the app keeps running, and the documentation rebuilds once the page is fixed (`vite build` and `deploy` still fail on it). Build errors now say what is wrong as well as where, for example "navigation lists "integrations/connectors", but no page exists for it" instead of "documentation.json: integrations/connectors".
- Documentation fixes. With `theme.logo` set, the header now shows the site's own `name` next to the logo, not a fixed English "Documentation" label. When the asker is out of AI credits, the documentation assistant now says so instead of showing the generic "could not complete this response". `deepspace add documentation` and `deepspace add --info documentation` now list the `wrangler.toml` changes the feature makes, including that `assets.run_worker_first = true` sends every request to the Worker first.
- ElevenLabs integrations follow the retirement of ElevenLabs' Default voices on 2026-12-31.
  - The default voice of `elevenlabs/generate-speech`, `elevenlabs/generate-speech-with-timestamps` and `elevenlabs/create-agent` is Eldrin (`6WwXjDDEMyNmFG95zycZ`), ElevenLabs' suggested replacement for George (`JBFqnCBsd6RMkjVDRZzb`).
  - From 2026-12-31, a call naming one of the 19 retired Default voices answers HTTP 410 with `code: 'voice_retired'` and the voice ElevenLabs suggests in its place (none for Callum, whose suggested replacement does not exist), before any charge. Until then such a call still works, and its response carries a `warning` naming the replacement.
  - `elevenlabs/create-agent` defaults its LLM to `gemini-3.5-flash` (was `gemini-2.0-flash-001`, retired by Google) and its TTS model to `eleven_flash_v2` for English and `eleven_flash_v2_5` for other languages (was the deprecated, English-only `eleven_turbo_v2`, which ElevenLabs refused for agents in other languages).

- `deepspace integrations list` and `deepspace integrations info` ride out a flaky network. A transient catalog failure (unreachable, timeout, rate limit, 5xx) is retried twice. If it still fails, the copy cached by the last successful fetch is shown, with a warning saying when it was fetched, so discovering an integration's request shape no longer depends on one network call.
- Integrations follow their providers' retirements and API changes.
  - Retired models answer HTTP 410 naming the replacement, before any charge (through the proxies with `code: 'model_retired'`, `retiredOn` and `replacement`; through the chat-completion and image integrations with `error: 'model_retired'` and the replacement in `message`): Claude Sonnet 4.5 (Opus 4.5 from 2027-01-22); OpenAI chat and image models shut down since July 2026 or by 2027-01-14, including `gpt-image-1-mini` and `gpt-image-1.5` (from 2026-12-01) and `gpt-5`, `gpt-5-mini`, `gpt-5-nano` and `o3` (from 2026-12-11); and Gemini's `gemini-3-pro-image-preview` and `gemini-3.1-flash-image-preview`. `openai/generate-image` adds `gpt-image-2.6-sunburst` and `gpt-image-2.6-flare`; `gemini/generate-image` adds `gemini-3-pro-image` and `gemini-nano-banana-2.1`.
  - The OpenAI proxy accepts `service_tier: "fast"` (and `"priority"`) for models it has OpenAI's Fast price for, and bills them at that price; other models and tiers it can't price answer 400 `unsupported_service_tier`.
  - GPT-5.6 Sol bills at OpenAI's price since its promotion ended on 2026-11-30: $5 input and $30 output per million tokens (was $4 and $20), and $10 and $60 in Fast mode.
  - `websearch/advanced-search` summarizes with `gpt-6-luna`, returns `summaryError` when the summary step fails, and releases its charge when SerpApi answers none of its searches.
  - Shotstack renders bill at the credits they use, $0.20 a credit, including AI-generated assets.
  - `polymarket/search` searches by keyword (it returned unrelated events), `tag` filters events and markets, `event_slug` returns that event's markets (open ones unless `closed` is set), and `polymarket/price` and `polymarket/prices` take `side` in any case and default it to `BUY`.
  - `exa/search` sends `research paper` and `linkedin profile` as `publication` and `people` (`linkedin profile` stays as sent with `excludeDomains` or a published-date filter, which `people` refuses), and refuses the removed `tweet` category.
  - `newsapi/top-headlines` works with `sources` (it always added `country`, which NewsAPI refuses with `sources`).
  - Inputs the providers refuse are refused before any charge: more than 50 `tweet_ids` or a search query over 512 characters (twitterapi), more than 5 decision maker categories or a GeoLead radius over 25 km (Anymail Finder, whose radius now also takes decimals such as 2.5), a NASA APOD `count` over 25, and `offset` with `search` in `apify/search-actors`.

- When another release of the app is still uploading to Cloudflare, or its upload got no clear answer, `deploy` now shows the platform's message instead of saying the other deploy "is committing now". The message says to try again shortly, or what is holding that deploy up and when that ends. The platform now clears such a lock 30 minutes after the upload started if the upload never landed; before, the app stayed locked indefinitely.
- Streaming tools (an `execute` that yields, used for example to stream a sub-agent's progress) now behave correctly end to end. `decodeAiStreamChunk` no longer finalizes a tool call on its first preliminary result, so the call stays running until its final result. Pass `{ toolProgress: true }` to receive preliminary results as a new `update-tool-progress` action; reducers that omit the option never receive it. On the server, `streamDeepSpaceAgent` now caps a streaming tool's final result at the same model-facing size limit as any other tool. Preliminary results still reach the UI unchanged.
- `useR2Files().upload(file, name, { onProgress })` now reports real progress for files sent in one request (up to the 20 MiB part size). They used to jump from 0% to 100% because `fetch` has no upload progress. With `onProgress` set, such uploads go over `XMLHttpRequest`; without it, nothing changes.
- User rows now get the same strictly increasing `updatedAt` as other records when a user reconnects or their role changes. Before, two such writes in one millisecond (production Workers freeze the clock between I/O) left `updatedAt` unchanged, so an `ifUpdatedAt` check on a `users` row could match a version that had since changed.
- The record room's `users.register` tool is now gated like `users.setRole`: it runs for app actions (the default server tools) and admin callers, and is refused for a member's own permissions (`createActionTools(env, { userId, enforcePermissions: true })`). Before, any caller without app-action authority could register with `isAdmin: true` and become an admin, or rewrite another user's email and name.
- Importing WebAssembly through a package export in Worker code (for example `import wasm from '@jitl/quickjs-wasmfile-release-sync/wasm?module'`) now works in `deepspace dev`. The Cloudflare Vite plugin recognizes wasm only by specifiers that end in `.wasm`. A package-export specifier built fine but crashed the dev server at boot with "Failed to parse source for import analysis … .wasm?module". `deepspaceBuild()` now resolves such an import to the package's `.wasm` file and hands it to the Cloudflare plugin as a compiled module, so apps no longer need a `node_modules/…/x.wasm` path import.

## 0.44.2

### Patch Changes

- Security: close two holes in the scaffold's routes that any signed-in DeepSpace user could reach, and stop accepting an app's owner token as a sign-in. The scaffold's action route looked actions up with `actions[name]`, so `POST /api/actions/constructor` ran `Object` and returned the handler argument, including `env` with `APP_OWNER_JWT`, `APP_IDENTITY_TOKEN` and every app secret. The integrations proxy built its api-worker path from decoded route params, so `/api/integrations/..%2F..%2Fapi%2Fusers/me` reached other api-worker routes with the owner's token. New apps look actions and integration configs up by own key (`lookupOwn`) and forward only plain identifiers (`integrationPath`, `splitIntegrationEndpoint`, `SAFE_PATH_SEGMENT`), all exported from `deepspace/worker`. Existing apps: `deepspace app update` lists the change (migration `2026-11-route-param-lookups`); the platform also refuses both request patterns, and any request presenting an app token, in front of every deployed app, so apps are covered before they update. Cron's `integrations.call` and `callComposio` refuse an endpoint that is not plain identifiers.

  `verifyJwt` now refuses a token that carries a `scope` claim unless the new `acceptScope` option accepts it. Sign-in sessions never carry a scope; an app's `APP_OWNER_JWT` carries `app:<appId>`, so app routes built on `verifyJwt` (the scaffold's `resolveAuth`, realtime routes, files reads) no longer treat it as the owner signed in. Pass `acceptScope: isAppTokenScope` only on a route that is meant to take app server credentials. `verifyAgentToken` is unchanged for callers.

## 0.44.1

### Patch Changes

- The CLI keeps the files it generates inside a project, `.dev.vars` and the `.deepspace/` state directory (including the deploy lock), out of Git when the project does not already ignore them. A cloned raw app now deploys instead of refusing `dirty_worktree` and asking to commit its credentials. App agent tools now report a refused SDK tool result (`{ success: false, error }`) as an error: HTTP 422 `tool_failed`, MCP `isError: true`, and an error from `agent invoke` and WebMCP. Tools defined with `jsonSchema()` and no validator are checked against the schema they publish, with `format` read as an annotation, and their `execute` receives the input exactly as sent.

## 0.44.0

### Minor Changes

- Composio from server code: `composioTools` now sends the app's identity, so it finds the connections users made inside the app instead of reporting them as not connected. Its env now needs `DEEPSPACE_APP_ID` (every app has it), and `ComposioToolsOptions` takes either `authToken` or the new `asUser`. `asUser` and the new `callComposio` helper let background code such as a cron job act for one of the app's users, billed to the app owner. New apps default Composio to `billing: 'user'`, so each signed-in user connects their own account rather than the owner's, and server actions' `tools.integration` now sends the app identity on Composio calls, so an action finds the same connections. Existing apps: `deepspace app update` lists the change (migration `2026-11-composio-user-billing`).
- Documentation sites can publish translations. Add a `locales` block to `documentation.json` and put each language's pages in a folder named for its code (`documentation/es/`, `documentation/zh-hans/`), mirroring the default-language paths. Each language version gets its own URL, `lang`, self-canonical, and reciprocal `hreflang` links in the page head and sitemap, plus its own navigation, search index, and `llms.txt`, and readers switch languages from the sidebar. A translation records the `sourceHash` of the page it was translated from; when that page changes, the build warns with `translation_stale` and the translation shows a notice linking to the original. Sites without `locales` build exactly as before.

### Patch Changes

- Update `better-auth` from 1.6.23 to 1.7.14. This clears four advisories published 2026-10-27 that fail the packed-scaffold audit (OAuth Proxy, Magic Link, device authorization, and Postgres rate limits); DeepSpace uses none of those features. The auth tables are unchanged, so no schema migration is needed. One stored value does change: Better Auth 1.7 identifies a Microsoft account by its ID token's `oid` claim, where 1.6 used `sub`. Apps that sign in through DeepSpace's auth service need no action. If you call `createDeepSpaceAuth` with Microsoft sign-in yourself, set each Microsoft account row's `accountId` to the `oid` in that row's stored `idToken` right after deploying; otherwise a returning Microsoft user is refused with `account_not_linked`, or gets a second account row if both sides mark the email verified. `zod` now requires `^4.5.4`, the floor better-auth 1.7 needs, so an app resolves a single copy. Better Auth 1.7's per-instance database schema check is turned off, because Workers create an auth instance per request and the check would add a query per table to each one. ID-token sign-in, which DeepSpace disables, is now refused with 404 `ID_TOKEN_NOT_SUPPORTED` instead of 401.
- `CronRoom` now records each run before calling `onTask`: it sets `last_run_at`, moves `next_run_at` to the task's next slot, opens the run's history row, and waits for that to reach disk. Before, nothing was written until the task returned, so a task that crashed its Durable Object mid-run (for example by hitting the memory limit) was still due on restart and re-ran every few seconds, and the tasks after it in the same alarm never ran.

  Now a run that never finishes is not retried; it waits for its next slot. This applies to any reset during a run, including a deploy that restarts the room, so work that must not be skipped should be enqueued from the task as a job (which retries) rather than done inside it. The unfinished run is recorded as failed with `interrupted (the run never finished)` and logged as `[cron] <task> interrupted`, when the room restarts or, if the room stayed up, on the first alarm 16 minutes after the run started (a manual `trigger` run still going by then is briefly shown as interrupted, and its row is corrected when it finishes). History (`useCronMonitor().history` and `cron.status`) still lists finished runs only. Due tasks run longest overdue first, so a task whose runs keep dying cannot block the others, and a task triggered by hand while an alarm is running is not run again by that alarm.

  Scheduled tasks are now evaluated in milliseconds instead of scanning every minute of the coming year, which could take seconds of CPU per call for a yearly schedule, and a schedule up to eight years out (such as Feb 29) is found. A new scheduled task first runs at its scheduled time; before, it ran early on whichever alarm another task fired first. A task whose schedule, interval or timezone changed in a deploy gets a new slot when the room starts, instead of waiting for the one its old schedule set (an interval task runs at once). A schedule with no matching time (such as `0 0 30 2 *`) is never run and logs `[cron] <task> never runs` when the room starts, instead of running on every alarm.

- `deepspace push` answers a `push_too_large` refusal with no file over the per-file cap by suggesting smaller pushes, instead of asking you to remove a file
- `deepspace push` explains a `repo_full` refusal as the cloud repo's object limit and suggests a shorter history, and asks you to retry a `thin_pack` refusal in a minute instead of retrying with `--no-thin`, which git ignores over HTTPS
- `deepspace push` explains a full app storage refusal (`storage_full`): the limit is the same on every plan, DeepSpace is clearing history no branch uses, and a push a minute later can succeed.
- Retire integrations and endpoints whose providers stopped serving the platform. The `f1/*`, `api-football/*`, `api-basketball/*`, `api-baseball/*` and `api-american-football/*` endpoints now answer HTTP 410 with `code: 'integration_retired'`: F1's data service rate-limits the network the platform calls from, and the API-Sports plan served only the 2022 to 2024 seasons. `alphavantage/search-symbols` answers 410 naming its replacement, the new `finnhub/search-symbols` (`{ query, exchange? }`). `exa/research` and `exa/get-research` answer 410 because Exa retired its Research API; use `exa/search` with `type: "deep"`. `scholar/search-authors` answers 410 because SerpApi discontinued Google Scholar Profiles; take an `author_id` from `scholar/search-papers` results (`publication_info.authors`) and call `scholar/get-author-details`. `deepspace integrations info` and `invoke` now print the retirement message for a retired endpoint of an integration that is still available, not only for a retired integration.
- Retire the Freepik integration. Freepik, now Magnific, discontinued the pay-per-use API plan the integration ran on, so its endpoints were already failing. Every `freepik/*` endpoint now answers HTTP 410 with `code: 'integration_retired'`, and the `error` message names the replacement: `fal/run-model` with `pixelcut/background-removal` for background removal, `fal-ai/recraft/upscale/crisp` for upscaling, `fal-ai/iclight-v2` for relighting, `fal-ai/flux-2-pro/outpaint` for expanding an image, or an image-to-image model such as `fal-ai/flux/dev/image-to-image` for style transfer. The stock icon, image, and video downloads have no replacement. Freepik no longer appears in `deepspace integrations list` or the integration catalog; `deepspace integrations info` and `invoke` on a `freepik/*` endpoint now print the same retirement message (`integration_retired`) instead of "Unknown integration".
- Raise the `sanitize-html` floor to ^2.18.1 for the documentation build (GHSA-cv27-6wvh-8x7j, GHSA-x3q4-9hxx-gx8m, GHSA-374f-7chj-9948)
- Bump smol-toml to 1.9.1 and raise the SDK and mobile-feature floor to ^1.9.1 so `wrangler.toml` parsing is linear in the number of keys (GHSA-r4xh-jqrq-34v2)

## 0.43.0

### Minor Changes

- Add independent staging agent accounts with portable twelve-word credentials, math verification, renewal and recovery. Return the account phrase for private chat by default; private storage can suppress the receipt. Keep management and app-scoped tokens separate and preserve account identity across containers.

  Publish ordinary raw JavaScript and SDK projects through shared Wrangler build and deployment contracts. Provide a public-board scaffold with server-enforced text limits, confirmed writes and reconnect feedback. Keep prototype scaffolds on their matching immutable SDK distribution and make skill installation opt-in.

  Expose selected app actions through HTTP, MCP, Markdown discovery and conditional browser WebMCP using one implementation and existing app permissions. Enable the adapters in new scaffolds and remove browser tool registrations when the app session changes.

  Preserve complete CLI help when agents capture piped output. Improve restricted-container development and testing with loopback servers, a parent-process outbound bridge, an optional existing Chromium executable, workspace-local Wrangler state and explicit app secret configuration. Confirm deployments against bounded, proxy-aware checks of release markers and JavaScript/CSS asset bytes before reporting them ready.

### Patch Changes

- Keep agent tool results consistent with their declared schemas, omit unsupported MCP input schemas, and avoid waiting for readiness endpoints that raw Workers and older apps do not implement.
- Allow recovered raw Worker apps to deploy without installing SDK dependencies. Preserve the ordinary dependency preflight for SDK projects.

  Keep MCP tool discovery valid when a tool declares a primitive or array output schema, while preserving its HTTP response contract.

- Callers without an identity (HTTP requests that carry no user) no longer count as owners of records other identity-less callers wrote, for `own`, `collaborator`, `team`, `published` and `shared` permission checks and for `own` and `team` queries.
- The email integration (`email/send`) now always sends from `DeepSpace Apps <notifications@updates.app.space>`. A supplied `from` is ignored and `From`, `Sender` or `Return-Path` headers are refused; set `reply_to` so recipients' replies reach you.
- Remove cached records from connected clients when a record update revokes their read access, without sending private record contents.

## 0.42.4

### Patch Changes

- `streamDeepSpaceAgent` accepts `effort` (`low` to `max`) to set how much a Claude model thinks and writes, and now runs Claude Sonnet 5.5 at `medium` by default, matching Opus 5.5 and Haiku 5.5. Each catalog model that supports effort lists its default as `agentEffort`. The AI SDK's `reasoning` call option is removed from `streamDeepSpaceAgent`'s options; use `effort`.
- `streamDeepSpaceAgent` accepts `maxToolCalls` (1 to 100, default 20) for the application profile, so an in-app assistant that does bulk work can make more tool calls per turn. When a turn reaches its limit, the agent now replies with what it did and what is left instead of returning an empty answer.

  `DeepSpaceAgentProfile` no longer has `maxSteps`; a turn always allows `maxToolCalls + 1` steps. The new `maxToolCallsCeiling` is the highest override a profile accepts.

- Refresh the model lineup: Claude Sonnet 5.5 and Claude Haiku 5.5 replace Claude Sonnet 5 and Haiku 4.5 in the model picker, and GPT-6.1 Sol is available for direct generation (its tool calling needs the Responses API, which the proxy does not serve). Claude Sonnet 5 and Haiku 4.5 leave the picker but still resolve by id on the server, so apps that pass them keep working. The default chat summarizer now uses Claude Haiku 5.5 at low effort.
- Keep noindex pages crawlable so search engines can read their exclusion, enforce the scaffold's site-wide noindex policy, omit excluded pages from its sitemap, and mark client-side not-found pages noindex. Add read-only SEO adoption guidance for existing app-owned scaffolds.

  Keep the Node-only prerender regression test beside the build plugin so fresh app TypeScript checks do not require Node types in the browser/Worker project.

## 0.42.3

### Patch Changes

- Document the planned autonomous agent account and permanent full-stack hosting
  experience, including McAPI integration access. This release records the
  product direction; autonomous registration remains in development.

## 0.42.2

### Patch Changes

- Guard native session changes against late token refreshes, slow storage writes, and cross-account request retries. Renew private-file credentials before expiry and when the file changes, keeping bearers bound to their app client; complete the browser native client's sign-in, refresh, and identity methods. Stop replaying sent confirmed writes before the server forgets their outcome, including after system-clock changes, reporting uncertainty instead of resending stale data. Apply the record-query scan budget to skipped rows as well as returned rows.

## 0.42.1

### Patch Changes

- Platform fix: requests to deployed apps no longer hang when the platform's route lookup stalls. Each wait on a route-table refresh is now bounded, so an app keeps serving from its last known routes instead of leaving some requests with no response. No app code changes are needed.

## 0.42.0

### Minor Changes

- `createScopedR2Handler` and `useR2Files` take a validated `basePath`, so the files protocol (multipart upload, Range reads, listing) can serve an app-owned R2 binding at its own route. The handler now answers 404 for paths outside its mount instead of reading them as keys, so a handler served at the site root must be mounted at a route (or have requests rewritten to `/api/files`)
- Billing: the server helpers accept the app's own Hono context without a cast; `useSubscription` makes no request while signed out, re-reads when the user changes, never shows one user's tier to the next, and `subscribe`/`openPortal` reject with `unauthorized` while signed out

## 0.41.1

### Patch Changes

- Follow-ups to the 0.41 mobile app kit.
  - **Dropped queued writes say what happened.** A confirmed write still waiting to be sent when the signed-in account changes or its scope unmounts now rejects with the new `WriteCancelledError` (`code: 'cancelled'`). Before, it got `RecordRoomNotReadyError`, and `onWriteError` reported "still connecting" with advice to wait for `ready`, which could not help. A confirmed write made after its scope unmounted rejects the same way. `onWriteError` still reports these with `kind: 'not_ready'`, under their own title.
  - **The web `Alert` keeps focus.** Tab and Shift-Tab cycle through its buttons without leaving the dialog. Focus returns to where it was when the last alert closes.
  - **`isPointerPrimary`** is the new name for `pointerInput` in `deepspace/native`, so it reads as the boolean it is. `pointerInput` remains as a deprecated alias.

## 0.41.0

### Minor Changes

- Expo apps get what each one used to build for itself.
  - **Keyboard and pointer in `deepspace/native`:** `useKeyboardShortcuts` works on iPhone, iPad, the iPad app on a Mac and the web. Shortcuts work with nothing focused, so Space or a number key acts at once. `{ modal: true }` lets a dialog take every key. `ContextMenu`, `isIOSAppOnMac` and `pointerInput` are also new. The SDK now ships an Expo module (`DeepSpaceKeyboard`, `DeepSpaceContextMenu`) that autolinks; rebuild the app binary to include it.
  - **`deepspace/native` on the web:** a browser build lets one Expo app also be the app's web page, using the browser SDK's cookie session. There, `Alert` is an in-page dialog with all of its buttons, `openIntegrationConsent` resolves when the consent window closes, and the client's `getSession` and `subscribe` follow the cookie session. `expoWeb()` in `deepspace/build` exports it at `vite build`. Debug iOS builds also accept a `-DeepSpaceSessionToken` launch argument for simulator tests.
  - **Confirmed writes survive a dropped connection:** `createConfirmed`, `putConfirmed` and `removeConfirmed` no longer reject with "WebSocket disconnected" or "Mutation confirmation timed out". A write made while reconnecting waits and is sent, in order, once the room is back. The room applies a resent write at most once and answers a repeat with the first outcome, so a create resent into an append-only collection no longer comes back as refused. These writes reject when the server refuses them; with the new `WriteUnconfirmedError` when the room leaves one unanswered on three fresh connections; or with `not_ready` before the room's first connection. Waiting offline never rejects them. RecordRoom gains an internal `_confirmed_writes` table; redeploy the Worker.
  - **One private store per account:** `accountStores({ prefix })`, `registerAccountStoreRoute` and `accountRoomId` give each account its own RecordRoom, chosen from the verified token, for the WebSocket and the agent tools.
  - **`deepspace testflight <ipa>`:** uploads a signed iOS build and waits until TestFlight offers it. It finds the app from the IPA's bundle id and reads the API key from the variables `eas build` uses.
  - **`servePreview` and `testState()`:** browser tests can run against the production build, with their own data and a test account as owner.

## 0.40.0

### Minor Changes

- The model-facing 30 KB tool-result cap now applies where a result reaches a model, not inside the record executor. `streamDeepSpaceAgent` caps every tool's output (app-defined tools included, which the in-app assistant previously passed through uncapped), and the local agent route trims an oversized page the same way, refusing with `tool_result_too_large` (which now states the size and the limit) only a result with nothing to trim. `createUserToolExecutor` therefore returns whole results, so tool code can read a whole collection and return its own answer; existing apps need no change to stay bounded. `records.query` pages: it takes `offset` and returns `offset` plus `nextOffset` when more records match, a page trimmed by the cap moves `nextOffset` back to the first record it dropped, and equal sort keys are ordered by record id so pages never repeat or skip a record. It now refuses an unknown `orderBy`, an `orderDir` other than asc/desc, and a `limit` or `offset` that is not a whole number in range (`limit: 0` used to mean no limit). `buildTools` receives a second argument from both assistant routes, `AgentToolContext` (`env`, the verified `userId`, `request`). An app that keeps a record room per user or team can choose it for the verified caller: `resolveAppMembership(env, userId, signal, { room })` checks membership there, the access grant returns it (`{ ok: true, auth, room }`), and both assistant routes run the caller's tools in the room the grant names (`createUserToolExecutor(env, userId, signal, { room })`); the template's `registerAgent({ room })` does all three. Existing apps can adopt the context and the room through `deepspace app update` (migration `2026-10-agent-tool-context`).

  Private media now has a supported path from every side. `deepspace app files put|list|get|rm --private` address the caller's own private folder in the app, the files the app's `/api/files?scope=self` serves to that signed-in user only, so an owner or an agent signed in as them can store screenshots and recordings the app shows privately; `put` prints the stored key the app should record. Worker code (agent tools, crons, actions) gets `appFiles(env, { scope, userId })` from `deepspace/worker`, which uploads, downloads, lists and deletes through the app's own identity and throws `AppFileError`, instead of hand-building `/internal/files` requests. React Native apps get `useFileSource(key, { scope })` from `deepspace/native`, the `{ uri, headers }` source `<Image>` and expo-video need for a private file. The owner files route refuses an unknown `scope` (`invalid_scope`) rather than reading it as the public app scope.

  `resolveAppMembership` now reports only a missing users row as "not a member"; any other refusal from the room returns null (could not verify), so the assistant routes answer a retryable 503 instead of a 403.

### Patch Changes

- The template's integrations proxy now requires a signed-in caller for every integration. Before, signed-out visitors could call any integration not set to user billing, charged to the app owner. Set `anonymous: true` on a developer-billed integration in `src/integrations.ts` to allow signed-out callers on purpose. Existing apps: `deepspace app update` lists the change (migration `2026-10-integrations-sign-in`).

## 0.39.3

### Patch Changes

- Fix: Google sign-in from a native app could end on "Sign-in didn't finish" when the iOS sign-in sheet dropped the auth service's cookies between the provider and the callback. A native sign-in (one with a PKCE challenge) no longer uses cookies: the auth worker finds the flow by its OAuth state, keeps the new session on the flow, and sends a one-time code only to the return URL it validated at the start, which only the app holding the PKCE verifier can redeem. Browser sign-ins keep their cookie binding. The fix is in the auth worker, so existing apps need no redeploy. `createDeepSpaceAuth` gains a `skipStateCookieCheck` option for a single callback that is bound another way.

## 0.39.2

### Patch Changes

- Fix: native sign-out still did not revoke the session for an app reached through a custom domain. 0.39.1 sent the app's own origin, which the auth worker trusts for `*.app.space` but not for custom domains, so it refused the sign-out while the app cleared its stored session. `nativeAuthSignOut` now sends the auth worker's own origin, which it always trusts, as `deepspace auth logout` does. Its 502 means the auth worker refused the sign-out. `deepspace auth logout` now reports `revoked` in its JSON output and warns when the auth service did not accept the sign-out, instead of always reporting success.

## 0.39.1

### Patch Changes

- Fix: signing out of a native app (`nativeAuthSignOut`, behind the Expo and React Native clients' `signOut`) and `deepspace auth logout` did not revoke the session on the auth worker. Better Auth refuses a cookie-bearing sign-out without a JSON body (415) and a trusted `Origin` (403), and both requests omitted the body, the native one also the `Origin`, so the session stayed valid until it expired. Both now send them. The native route sends the app's own origin, as the browser does through the app's `/api/auth/sign-out` proxy, and answers 502 when the auth worker does not revoke the session; the client still clears its stored session either way. Apps get the native fix on their next deploy.

## 0.39.0

### Minor Changes

- Add `deepspace/native`, React Native bindings for Expo SDK 57 apps: `DeepSpaceNativeProvider`, `useDeepSpace`, `useAuth`, `RecordProvider`, `RecordScope`, `useQuery`, `useMutations`, the user and presence hooks, the messaging hooks, `integration`, and `callAction` for server actions, plus everything in `deepspace/expo`. `RecordScope` reconnects when the app returns to the foreground. `react-native` is a new optional peer. The Expo client's `getAuthToken` now refreshes a bearer that has expired or expires within 30 seconds (previously it returned a stored bearer until a request failed with 401), concurrent refreshes share one request, and the client gains `subscribe(listener)` and `origin`. Browser behavior is unchanged: the record socket and integration client now take the app origin from one platform module, which still answers the page origin.

  `deepspace add mobile` writes an Expo client to `mobile/` that pins the app's `deepspace` version and reads its identity from `wrangler.toml`. `consentUrlOf` and `openIntegrationConsent` handle per-user integration consent (for example `google/*`) from a native app.

  Fix: the Expo client's default SecureStore key contained `%` and `:` from the encoded base URL, which iOS SecureStore rejects, so a client created without `storageKey` could never read or save a session on a device. The default key now escapes those characters. No stored session is lost: the old key could never have been written.

## 0.38.0

### Minor Changes

- Remove the DeepSpace Medical plane and native ID-token sign-in. `DEEPSPACE_ENV` accepts only `production` and `staging` again, the `Environment` type and `detectEnvironment()` no longer include `'medical'`, pages on deepspacemedical.app and deepspacemedical.com fall back to production like any unknown host, and the sign-in overlay links to deep.space/privacy. `deepspace/worker` no longer exports `PLANES`, `PlaneName`, `PlaneUrls`, `isRestrictedPlane` or `nativeAuthIdToken`; `deepspace/expo` drops `signInWithIdToken`, `NativeIdTokenOptions` and `paths.idToken`; `createDeepSpaceAuth` drops `nativeIdTokenAudiences`; and the app template no longer registers `POST /api/auth/native-id-token`. Expo sign-in through the system browser is unchanged.

  `createDeepSpaceAuth` now refuses Better Auth's ID-token sign-in (`idToken` on `/sign-in/social` and `/link-social`) for Google, Microsoft and Apple. No DeepSpace client signs in that way, and a posted ID token could be replayed until it expires; the normal OAuth flow is unaffected.

## 0.37.0

### Minor Changes

- Expo apps can sign in with their own Google Sign-In or Sign in with Apple and hand the ID token to DeepSpace (`signInWithIdToken` on the Expo client, `nativeAuthIdToken` on the worker), so consent screens show the app's name. A plane accepts an app's client ids through `GOOGLE_ID_TOKEN_AUDIENCES` and `APPLE_ID_TOKEN_AUDIENCES`.

## 0.36.0

### Minor Changes

- `createDeepSpaceAuth` takes an `errorURL` for OAuth failures that can't be tied back to their flow, so they land on the app's own page instead of Better Auth's error page.

### Patch Changes

- Recover interrupted JobRoom jobs promptly after a room restart.

## 0.35.0

### Minor Changes

- `deepspace/expo`: closing the sign-in sheet now throws `DeepSpaceSignInCancelledError` (`code: 'sign_in_cancelled'`), so apps can tell it apart from a failed sign-in and skip the error message.
- Add the `medical` plane: `DEEPSPACE_ENV=medical` selects DeepSpace Medical's services on deepspacemedical.com, pages on deepspacemedical.app and deepspacemedical.com resolve to the medical plane instead of production, and the sign-in overlay links to the plane's own privacy policy. Every plane's URLs now come from one table, exported from `deepspace/worker` as `PLANES` along with `isRestrictedPlane`. The CLI omits the dashboard line on a plane without a dashboard.

### Patch Changes

- Use neutral example values (`myapp://auth/callback`, `example.app.space`) in the Expo client's docs and the app template's native-callback comments.

## 0.34.0

### Minor Changes

- Give Claude Anthropic's hosted code-execution sandbox through the DeepSpace proxy, so an agent can read, edit and create real files (Word, Excel, PowerPoint, PDF, charts). New `deepspace/worker` helpers: `codeExecutionTool()`, `callableFromSandbox(tool)` (sandbox code may call the app's own tool), `sandboxUpload(file)`, `reuseSandbox(containerId)`, `forwardSandboxContainer`, `sandboxOutputs(steps)`, and `sandboxFiles(env)` for upload/download/list/delete. Files and containers are private to the calling user by default, or shared across the app with `createDeepSpaceAI(env, 'anthropic', { sandboxScope: 'app' })`; another app can never reach them. `createDeepSpaceAI` now sends the app's identity with every call.

  **Breaking:** the SDK moves to AI SDK 7 (`ai` 7.0.107, `@ai-sdk/anthropic` 4, `@ai-sdk/openai` 4, `@ai-sdk/openai-compatible` 3). Apps must bump their own `ai` to the same version and migrate their AI code; `deepspace app update` lists the steps (migration `2026-09-ai-sdk-7`).

- Add the `deepspace/expo` client entry for Expo 57 with PKCE-protected OAuth,
  SecureStore-backed sessions, JWT refresh, authenticated app requests, and
  scaffolded native auth routes.
- Refresh the model lineup: Claude Opus 5.5 (now the default for agents and direct generation), Claude Fable 5.1, GPT-6 Sol and GPT-6 Luna join Claude Sonnet 5 and Haiku 4.5 in the model picker; GPT-6 Astra and Cerebras Qwen 3.8 27B are available for direct generation. Claude Opus 5, Claude Fable 5 and GPT-5.6 Sol/Terra/Luna leave the picker but still resolve by id on the server, so apps that pass them keep working; a chat panel whose saved choice was one of them falls back to the default. The new default costs more per token than Sonnet 5 ($4/$20 vs $2/$10 per million); pass a model id to keep Sonnet 5. The platform's `anthropic/chat-completion` and `openai/chat-completion` integrations now default to Claude Opus 5.5 and GPT-6 Sol and bill each token class at its own rate instead of the output rate.

### Patch Changes

- `deepspace agent invoke` now carries the structured `detail` an app attaches to any refused call (for example which of two 409s a conflict is, or a 503's retry guidance) in both the human line and the `--json` failure envelope, redacted, so an agent can act on the app's stated reason.
- Display token-priced integrations as readable per-million-token rates in the CLI.
- Raise two dependency floors for the September 2026 security advisories. hono moves to ^4.13.7 in the SDK's dependencies and the scaffold template: 4.13.5 is the first release fixing query parsing past the URL fragment, `toSSG()` path containment, and unbounded dot-notation nesting in `parseBody()`, and 4.13.7 adds the `hono/jsx` escaping fix. smol-toml moves to ^1.7.1 in the SDK's dependencies, the first release fixing the `parse()` infinite loop on a trailing comment inside an array or inline table (GHSA-7w5x-hrqm-74c2); the CLI parses `wrangler.toml` with it.
- Documents feature: an ordinary member who owns a document can now share it by email — the invite dialog resolves the address through a new owner-only server action (`documents-find-invitee`, installed with the feature) instead of a client-side read that only ever worked for the app owner, and its "People with access" list is drawn from the roster so member owners can manage collaborators. Bulleted and numbered lists in the editor render their markers again, and a refused "New document" write is reported instead of being an unhandled rejection.

  Runtime (every app on this release): the record room's `user.update` frame is now only the presence heartbeat it always was on the SDK client — it no longer takes an `email`, `name`, or `imageUrl`; those are the identity the auth plane verified at connect (`email` is the key invites resolve on, `name`/`imageUrl` are what a share dialog shows about a collaborator), so a member can no longer be resolved in, or pose as, another user — and `registerUser` / the `users.register` tool store the email trimmed and lowercased so exact-match lookups agree with what the auth plane writes.

  Reach: new installs, and re-installs of the feature. `deepspace add documents` on an app that already has it adds the action and the lookup module and registers the action, but keeps every feature file that already exists — delete the copied documents files you have not customized before re-running it — at least `src/pages/documents/InviteDialog.tsx` (member sharing), `src/pages/documents/documents-ui.css` (list markers) and `src/pages/documents/index.tsx` (refused-create toast), which are the three files these fixes change.

- Show free-tier and paid-tier integration prices in the CLI cost prompt.
- Allow selected JobRoom job types to run beyond the 15-minute alarm limit using `backgroundJobTypes`.
- `createDeepSpaceAI` fixes for the AI SDK 7 providers. GPT-6 Sol and Luna agents work again: `@ai-sdk/openai` 4 drops `reasoningEffort: 'none'` for GPT-6, and OpenAI refuses function tools on Chat Completions without it, so the SDK restores it for GPT-5.6/GPT-6 Sol, Terra and Luna tool calls that carry no effort.

  Anthropic calls with no `maxOutputTokens` now default to 64K output tokens instead of the model's ceiling (128K for Claude 5), reducing upfront credit holds. Billing still uses actual usage. Explicit `maxOutputTokens` values override the SDK default.

  Adaptive thinking shares this limit with the response. With `thinking.type: 'enabled'`, the provider adds `budgetTokens` to the output allowance, capped at the model's ceiling.

- SEO-ready scaffolds. New apps prerender their public pages to static HTML at `vite build` — the same build-time approach deep.space uses, now shipped as app code: `prerender.ts` at the app root and an explicit page list in `src/prerender-entry.tsx`. The build stamps each page's title, description, canonical, and Open Graph tags from `src/seo.ts`, writes `sitemap.xml` and a plain `_spa.html` shell for client routes, and appends the `Sitemap:` line to `public/robots.txt` (or publishes `Disallow: /` when `noindex` is set), so crawlers that do not execute JavaScript (Bing, link unfurlers, AI answer engines) read real content. `src/main.tsx` hydrates a prerendered page instead of repainting it, and the worker's client-route fallback serves the shell before `/`. The `<Seo>` head component ships in the app as well (`src/components/Seo.tsx`), keeping the SDK client chunk out of the landing bundle. `deepspace deploy` passes `DEEPSPACE_SITE_ORIGIN` to the build so staging resolves canonical URLs to `spacestest.com`. Existing apps are unchanged: the prerender is scaffold code, copied into new apps only, and the SDK build path is untouched.
- Allow auth workers to declare server-owned user fields and populate them in a before-create hook.

## 0.33.1

### Patch Changes

- Use automatic HTTP certificate validation for newly attached external domains to avoid conflicts with existing Cloudflare certificates, and recover duplicate custom hostname creation using the documented provider error code.

## 0.33.0

### Minor Changes

- Connect domains registered elsewhere with `app domain attach --external` and `app domain verify`, including caller-bound DNS ownership checks, delegated certificate renewal, and registrar-aware status and detach commands.

## 0.32.1

### Patch Changes

- Export the bounded request-body reader for Worker integrations that proxy streamed responses.
- Require npm 11.6+ and check the selected npm before creating project files, avoiding older npm's peer-resolution crash. Keep dependency installation on the same npm executable that launched the scaffold, declare the npm requirement in generated apps, and keep install-failure advice on the app's selected package manager.

  Fix creator typechecking for tests that import browser template code and run the creator's typecheck in CI.

  Update sanitize-html to 2.17.7 to include the upstream SVG SMIL URI-list sanitization fix.

- Fix Yarn 4 scaffolding by unpacking the creator's templates and configuring generated apps to use node_modules for build and CLI compatibility.

  Declare the documents feature's Tiptap collaboration peer dependencies explicitly so Yarn installs can build the editor.

## 0.32.0

### Minor Changes

- Add viewer-relative release and activity attribution, remove misleading Cloudflare upload ETags from public JSON, preserve app ids in source-authority refusals, and bind the first completed release to its winning source revision without mutating routes on a lost source race.

## 0.31.2

## 0.31.1

### Patch Changes

- CLI failures now preserve their actual recovery path: auth-service outages retain their transport or service code, and local credential-store failures report `credential_unreadable` or `credential_unwritable` instead of suggesting another login. Deploy's post-upload refusals now use the standard envelope and exit tiers, while platform URL resolution, integrations routing, and deploy failure handling each have one shared implementation.

## 0.31.0

### Minor Changes

- Private (`scope=self`) file URLs now render in `<img>`, `<audio>`, and `<video>` for the signed-in user — no tokens in URLs and no signed-URL scheme to build: the files proxy identifies a same-origin GET/HEAD by the app-origin session cookie via the new `resolveSessionReadAuth` helper (bearer still wins; uploads and deletes stay bearer-only; sibling `*.app.space` apps are refused by the `Sec-Fetch-Site` gate). The files API also gains bodiless `HEAD` responses and GET byte ranges (`206`/`416`, with a stale or concurrently replaced `If-Range` representation falling back to a whole `200`) so media elements can seek. Existing apps adopt it via the `2026-09-files-session-cookie-reads` migration.

## 0.30.2

### Patch Changes

- Surface integration provider errors consistently from browser calls and server actions.
- Allow the agent CLI and token minter to target the exact Admin origin for the selected deployment plane.
- `deepspace workspace list` no longer computes the advisory overlap report: the listing was paying a trunk fetch plus an all-peer-objects fetch plus a refs API call (4–6 extra HTTP round-trips) on every non-empty listing run from inside the app's clone — silently skipped elsewhere — for a marker nothing acts on. The `⚠` glyph, the indented `overlaps ws_…:` lines, and the undocumented `overlaps` field in `workspace list --json` are gone; `list` itself is now one repo-API call (the listing; the human-readable path adds an api-worker roster lookup for actor names, and `-a <name>` still resolves the app first) and does no local git work. The page-truncation signal is unrelated and stays: `--json` output still carries `truncated`, and the human listing still warns when the page is partial. The overlap report itself is unchanged where it can affect a decision — `workspace status` and `workspace sync` still fetch live peer tips and print/emit it exactly as documented.

## 0.30.1

### Patch Changes

- The deploy-worker no longer accepts the retired value-bearing `userSecrets` deploy field — v0.27.1's one-release transition arm for pre-cutover CLIs. Any deploy request still carrying it (or missing `secretsConfig`) now refuses `410 cli_outdated` before the commit route mutates anything; the refusal directs users through the package-manager-aware upgrade guide with `npx deepspace@latest app update`. CLIs 0.27.1 and later already send only the config name and are unaffected. With the arm gone, no request shape can deliver secret values to the platform at all: the secrets store is the single authority, read server-side at commit, and `validateUserSecrets` plus its size constants — the last server-side duplicate of the store's validation rules — are deleted with it (the CLI keeps its intentional pre-flight copy).

## 0.30.0

### Minor Changes

- Remove `deepspace secrets pull`. It was a manual trigger for a mechanism that
  already runs automatically at every point `.dev.vars` matters: `dev start`,
  `test`, and `deploy` each refresh the cache themselves, and the hint after
  `secrets set` already says to restart the dev server. Bulk export remains
  `secrets download`; single values remain `secrets get --plain`.
- `deepspace rollback` now runs through the same consent gate as `undeploy`: it
  prompts with the exact release about to ship (the auto-picked previous release
  included), `--yes`/`-y` skips the prompt, and `--json`/non-interactive runs
  without `--yes` refuse with `confirmation_required` instead of silently
  rolling production back. Scripts that relied on an unconfirmed `rollback`
  must add `--yes`.

### Patch Changes

- An interrupted deploy no longer strands the next one: `deploy` reclaims a
  deploy lock whose holder process is provably dead or whose lock file has
  outlived the ten-minute deploy ceiling, instead of refusing with advice to
  wait; and a SIGINT/SIGTERM during a locked deploy now releases the lock, says
  so on stderr, and still emits the `--json` crash envelope.
- Deploy and undeploy now verify what they claim: `app undeploy` waits (bounded)
  until independent fresh connections agree the host answers 404 and reports
  `released` in its envelope, and `deploy` follows its edge confirmation with a
  data-plane probe of the app's room namespace, reported as a separate
  `dataPlane` field with a warning when Durable Object bindings are still
  propagating after a redeploy.
- Secret and binding names are bounded at 256 characters at write time — a
  longer name used to be accepted and then fail every later deploy at
  Cloudflare's binding-name limit. When Cloudflare deterministically rejects a
  worker upload, the deploy error now leads with Cloudflare's own sentence
  under `worker_upload_rejected` instead of misdiagnosing it as a Cloudflare
  incident and prescribing retry.
- `test run` now reports runner-level skips: a new `skippedTests` field carries
  each skipped test with its authored `test.skip(cond, reason)` sentence, and a
  summary line prints the distinct reasons. The `not_authenticated` refusal
  ships its `auth login` action only where the bare command can succeed (an
  interactive terminal, or headless with `$DEEPSPACE_EMAIL`/`$DEEPSPACE_PASSWORD`
  set); otherwise the action is omitted and the message names the headless form.

## 0.29.1

### Patch Changes

- Harden the integration catalog fetch used by `deepspace integrations
list/info/invoke`: the request is now bounded by a 15-second timeout, and an
  unreachable service, invalid JSON, or a wrong response envelope surfaces as a
  clean `catalog_unavailable` / `invalid_catalog` refusal instead of a raw
  network or parse error. One shared fetcher now serves the CLI and the
  repo-only integration-health scanner.

## 0.29.0

### Minor Changes

- Add `logEventText(event)` to the log-events module: one event's plain-text body (what the event says, without colors, tags, timestamps, or stack frames), shared by the CLI line formatter and the dashboard log rows and search. CLI output is byte-identical; this is the extraction of the wording both renderers already produced independently. The platform logs endpoint also retires its never-used `until` query param — the window always ends at request time, and an explicit `until` is ignored (no released client ever sent one).
- New `loggableError(err)` export (shared, both entries): renders an error as the string form that survives Workers Logs ingestion — the telemetry pipeline keeps only a logged Error OBJECT's stack frames, dropping its message, so uncaught route errors showed in `deepspace logs` as bare frames. The SDK's own error logs now go through it — the room runtime (BaseRoom/RecordRoom/CronRoom/JobRoom message, task, job, and websocket error logs), Yjs doc loads, the auth glue's Apple-secret/onUserCreated logs, chat compaction, the files quota/multipart paths, and the documentation MCP worker — so those messages come back for every app on upgrade + redeploy. Output is bounded: causes are walked to a fixed depth and the rendered text is capped at the exported `MAX_LOG_TEXT_LENGTH` (8 KB, the same budget the platform's log reader truncates at), so a hostile or enormous error can't flood the log store. App code should follow the same rule: log `loggableError(err)`, never a bare Error object.
- Remove the opt-in client-side error forwarding subsystem (`installClientErrorReporter`, `reportClientError`, `registerClientErrorRoute`, `handleClientErrorReport`, `CLIENT_LOG_MARKER`, and the `ClientErrorReport`/`ClientErrorKind`/`ClientErrorReporterOptions` types), and with it the `source: 'client'` field on `AppLogEvent` and the `CLIENT` tag in `deepspace logs` and the dashboard. Shipped in 0.7.0, it was never wired anywhere — not the scaffold, the skill, or the site manual — so it has been ~900 lines of dormant surface, including an anonymous ingestion endpoint (`POST /_deepspace/client-errors`) in every app that opted in. Browser JS errors are therefore invisible to `deepspace logs` again (they never invoke the Worker); the tenant-safe design is recorded in `docs/platform/app-logs.md` and observability gap A7 for resurrection — scaffold-wired by default — if demand appears. Apps that did call the removed APIs must drop those calls when upgrading; reports POSTed by already-deployed apps now surface as plain marker-prefixed log lines instead of `CLIENT`-tagged events.
- New `workerErrorHandler(prefix, respond?)` export (`deepspace/worker`): the one Hono `app.onError` — a response-bearing error (`HTTPException`) keeps its own answer, everything else is logged as one string (`[prefix] METHOD /path: message, frames, bounded cause chain`, via `loggableError`) and answered with a generic 500 (or the worker's own `respond` shape). The scaffold template and the deploy/auth/platform workers now register it instead of carrying hand-copied handler bodies (api-worker's own handler is the billing owner's area, unchanged). Also exported: `truncateLogText(s)`, the single budget-inclusive, surrogate-safe truncation both `loggableError` (write side) and the platform log reader (read side) use — a capped field never exceeds `MAX_LOG_TEXT_LENGTH` anymore. And `--search` now matches the shared `logEventText` rendering (the same corpus the dashboard searches and both renderers display), so an exception's name/message and a request's method/path/status match — not just the raw message field.

### Patch Changes

- `logs --follow` no longer retries a 400 forever. The flags are constant for the life of a tail (a bad `--since` already failed on the first fetch, before the loop), so a mid-tail 400 means the platform stopped accepting a shape it used to — exactly what removing a param does to an older CLI. Resending the identical request cannot succeed; the tail now ends with the error. 429 (the route's own throttle) and 5xx still back off and retry.

## 0.28.2

### Patch Changes

- Every fixable finding from the 2026-08-28 five-lane v0.28.1 AX pass (summary
  and dispositions: `docs/audits/2026-08-28-v0281-ax-summary.md`). Agent-loop
  killers: the server's `stale_base` sentence names all three recoveries
  (`workspace land` included — the old text prescribed the exact `pull` loop the
  0.28.0 action removal closed); a quota-blocked first-use registration refuses
  with the quota's own code instead of `app_not_initialized` plus an `app init`
  action the CLI had just been told cannot succeed (one `registerForLocalRun`
  chokepoint; existing-id checkouts keep local-first warn-and-continue). Agent
  tools: `invalid_tool_input` states the validator's cause; the published
  `additionalProperties: false` is enforced at the invoke route (a typo'd key
  refuses naming it instead of silently succeeding); `tool_not_found` lists the
  available tools; `forbidden` names the one-step remedy; the agent-endpoint 404
  distinguishes "wrong app" from "no registerAgent"; `user_current` explains the
  no-users-row state instead of "User not found". Source latch edges: the
  `--new-id` fork warns that it inherits the wrangler `name` (its first deploy
  targets the ORIGINAL subdomain until `name` changes); pre-latch `status` names
  the repository the latch would record; the claimed-GitHub sentence is
  byte-identical CLI and server. Sessions and test accounts: a present-but-
  undecodable token file reports `sessionError` (`status` no longer calls a
  garbage session healthy); `recover --json` carries `savedTo`; recovered
  accounts keep their real `createdAt` (the credential endpoint returns it);
  remedy joins no longer double the period; the internal docs teach
  `--password-stdin` and retrieval-based `recover`. Operations: a live install
  is reported before `not_authenticated` on dev/test (the heal stays after
  auth); `port_in_use` carries the `dev kill --port <n>` machine action the
  contract documents; `workspace.synced` events record the task and the
  activity feed prints it; `workspace new -t` refuses a flag-shaped task
  instead of creating a workspace named `--json`; `whoami`/`app source` human
  output carries `expiresAt`/`registered` (JSON parity); `app usage` help points
  at `app files list` for storage; the scaffold's Next steps warn about
  committing the `__APP_ID__` placeholder; `behind_trunk`/`vc_diverged` are
  documented beside `stale_base`.

## 0.28.1

### Patch Changes

- Let apps share one authenticated tool set between their in-app assistant and local assistants through stateless `deepspace agent` commands.

## 0.28.0

### Minor Changes

- Every confirmed finding from the v0.27.0 AX round-1 pass. Records: `records.update` (and the action-tools `tools.update` built on it) is an UPDATE, never an upsert — a typo'd or stringified-undefined recordId used to silently create a phantom record and report success; it now refuses naming `records.create` as the spelling that creates. Source: it now LATCHES at the app's first release, permanently — the first `deepspace push` claims DeepSpace at the pack POST, the first deploy latches GitHub or DeepSpace from the checkout's selected remote, and every later check is one registry field. No flag and no consent gate; the latch is announced on stderr at the moment it happens, and a wrong latch is escaped like every wrong-source state, with `deepspace app init --new-id`. `pull` on an empty cloud repo refuses `no_cloud_repo` before writing the `space` remote or git identity (it used to mutate, then say `branch_not_found`/"push first" — and now matches `clone`'s code for the same state), and `pull` gains `--env`. Collaboration: `app collaborators list` names the OWNER (`owner: {userId, emailDisplay}` + an `OWNER:` line) — five refusals say "ask the owner" and no surface said who that was; the raw `Failed: <upstream>` family from `test accounts` maps to real refusals (`test_account_cap` with the freeing commands; a dead session says re-login instead of "Unauthorized"). Install healing: a zombie installer pid (containers whose PID 1 does not reap) no longer holds `install_in_progress` for 30 minutes — the sentinel age bound is 6 minutes, just past the install's own 5-minute timeout; if `npx deepspace` ITSELF fails `not found` after an interrupted install, run the package manager's `install` directly (npx cannot resolve a half-installed tree — documented in the contract). First deploy's unborn-HEAD commit says what it does ("Initial commit (DeepSpace scaffold + working tree)", with the file count on stderr) instead of silently labeling the user's own code "scaffold". `app_not_found` appends its staging paragraph only when DEEPSPACE_DEPLOY_URL is actually overridden. Scaffolder: `--no-register` prints a one-line deprecation note instead of silence. Docs: `computeHmacHex`/`timingSafeEqualHex` documented for webhook authors; `test run`'s `skippedSpecs` semantics (suite-level file selection, not runner-level test.skip) stated in the contract; developer deletion documented as auth-side only (registered apps are retained — undeploy first).
- Every confirmed finding from the v0.27.0 AX round-2 pass (workspaces, operations, testing lanes). Agent-loop killers: `stale_base` ships NO action — its old `deepspace pull` action looped forever after a workspace-branch release (pull answered `up_to_date`; the live commit sits on a ws/\* ref trunk can never fast-forward to; two lanes hit it independently) — the refusal now names the real choices (integrate, land, or `--ignore-stale`); `port_in_use`'s action always says `dev kill --port <n>` explicitly, because bare `dev kill` resolves through dev's own port precedence and could free a different port than the one that refused (`dev kill --help` now describes that precedence honestly). `workspace land` (and the sync recovery path) detect an unresolved merge and refuse with the merge-aware code instead of `dirty_worktree` advice that would commit `<<<<<<<` markers. `workspace attach`'s failed re-materialization hands back `git worktree prune` as the action (the verified one-step fix for a stale registration). `activity`'s human line names WHICH workspace synced (the JSON always did). Consent and honesty: `test accounts recover` is now a RETRIEVAL (the platform stores the credential for these synthetic QA identities), so `--all` from a second machine no longer invalidates the first machine's pool and needs no confirmation; only a pre-storage account rotates, once, reported via `rotated`. The rename prompt defaults to No (Enter must not move a live URL). `undeploy`'s consent text says app files survive too. Storage/billing truth: reported `usedBytes` re-measures when the summary is dirty, so deletes show up in the number users see (admission always self-healed at the refusal boundary; reporting lied at a 26 MB high-water mark indefinitely); a failed integration invoke's 502 says what happened to the money (`billing: 'released' | 'retained'` — retained means the upstream outcome is unknown and the worst-case pre-charge stands). Testing: `test run tests/<file>.spec.ts` with no such file refuses `spec_not_found` instead of `tests_failed`; `test screenshot --wait-for-selector` is wall-bounded (`screenshot_timeout` names the selector that never matched); duplicate test-account emails refuse `test_account_email_taken` stating the GLOBAL namespace; `secrets set/upload --json` carries `devRestartRequired` (the dev-restart fact only the human path stated). Scaffolder: the page `<title>` is the app's name, not "DeepSpace App"; `docs/migrations/` ships a README so `app update`'s `guidanceUrl` stops 404ing on the public mirror.
- Structural complexity reductions across five surfaces:
  - One destructive-consent gate (`cli/lib/consent.ts` `requireConsent`) replaces
    the six hand-rolled copies in `app undeploy`, `secrets configs delete`,
    `domain buy`/`detach`, `test accounts clear`, and (before its deletion) the
    `recover --all` gate; `domain`'s bespoke raw-stdin prompt is deleted, and an
    interactive decline now uniformly refuses (exit 1) — `domain buy`/`detach`
    and `test accounts clear` previously exited 0 with `cancelled: true`.
  - The `install.pid` sentinel and its liveness check are gone: "still
    installing" is `install.started` with no terminal sentinel and younger
    than 6 minutes; the scaffolder's installer (which has no hard timeout)
    keeps the sentinel's mtime fresh while it runs, bounded at 30 minutes so
    a hung-but-alive package manager cannot hold `install_in_progress`
    forever. The pid check's own-pid, recycled-pid, and zombie-pid bugs go
    with it; a crashed install heals after the age bound instead of
    immediately. The test harness's pid-ledger cleanup guard (which watched
    for a detached installer that no longer exists) is deleted too.
  - Test-account credentials are stored server-side (synthetic QA identities,
    on purpose), so `test accounts recover` is a retrieval: other machines'
    credentials stay valid, `--all` needs no confirmation and loses its
    `--yes`. Pre-storage accounts rotate once (reported via `rotated`), then
    are stored.
  - The auth-worker's test-account endpoints return machine `code` fields
    (`test_account_cap`, `test_account_email_taken`, `not_authenticated`, …);
    the CLI keys remedies on the code alone.
  - One dev-server port precedence (`resolveDevServerPort` in `cli/lib/port.ts`)
    shared by `dev start`, `test run`, and `dev kill`, replacing `kill`'s
    duplicated `pickKillPort`.
  - Source LATCHES at the app's FIRST release, permanently — either DeepSpace
    or GitHub, decided once, server-side, then one registry field forever:
    the first `deepspace push` claims DeepSpace at the pack POST; the first
    deploy latches from the checkout's selected GitHub remote (present ⇒
    GitHub with the repository recorded, absent ⇒ DeepSpace) at the deploy
    commit route, announced on stderr at the moment it happens. `push`'s
    `--claim-source` flag and its pre-push refusal are deleted, and so is the
    whole evidence-inference apparatus: no verb consults the release ledger
    anymore — `pull`/`clone`/`workspace new` refusals on a GitHub app are the
    server's field check (`source_managed_by_github`), which raw `git pull`
    against a leftover remote gets too. Admin pushes
    stay refused on every unclaimed app, and admin on-behalf deploys never
    latch. A first release that latched from an accidental remote is escaped
    the same way as every wrong-source state: `deepspace app init --new-id`.
    Apps that deployed from GitHub before this release and never pushed are
    simply still unclaimed — their next deploy latches GitHub.

## 0.27.1

### Patch Changes

- App-token failures during `dev`/`deploy` now carry their HTTP status and server code, and an app id the platform cannot resolve refuses loudly with `app_not_found` instead of silently writing `.dev.vars` without `APP_IDENTITY_TOKEN` — which made every platform call fail verification at runtime with nothing printed. Deploy's `--json` envelope distinguishes these failures too: a token/`.dev.vars` failure that is not an `ApiError` and not a refreshed-cache failure now reports its own `dev_vars_failed` code instead of riding `secrets_refresh_failed`.
- Deploy no longer uploads secret values: the deploy form names the secrets config (`secretsConfig`, `wranglerEnv ?? 'prd'`) and the platform reads its own store at commit — one authority, no plaintext values on the deploy wire. Store-side, the config-missing refusal is now enforced server-side (409 `secrets_config_missing`, with the same executable `secrets configs create` fix) where it cannot be bypassed, an uninitialized store deploys as authoritative-empty exactly as before, and a store read failure fails closed (503, nothing deployed). The CLI still refuses early — before build and uploads — and still rewrites `.dev.vars` for dev parity; it now also hard-requires the `secretsSource: 'store-read-v1'` capability from the deploy service so it can never deploy against an older server that would misread the new shape as an upload with no secret bindings and strip every live user secret from an owner deploy. One check moved later: a stored secret whose name is reserved or collides with a declared wrangler binding is now refused by the platform at commit (after asset upload) rather than by the CLI before build — the price of retiring the client-side copy of that check. For one release the server also accepts the legacy `userSecrets` field from pre-0.24 CLIs (mutually exclusive with `secretsConfig`; sending both is refused), so existing installs keep deploying through the transition; the legacy arm is removed in 0.25 — update to keep deploying after that.
- Feature installer: drop the never-used `css` integration area and per-file `overwrite` flag (no feature has ever declared either), and remove the internal `presence-test` feature.
- Remove dead client-era wire riders: `retagged` is gone from `POST /api/apps/:appId/transfer/accept` responses, `GET /api/deploy/:appId` (deployment-status read, no live consumer) is gone, and the GitHub-source `stale_base` guard plus the `baseReleaseId` deploy field (always null from every shipped CLI) are gone.
- Deploy/rollback contract fixes from review: a same-key deploy retry that straddles a concurrent `secrets set` now supersedes the still-prepared reservation and proceeds (instead of dying `idempotency_key_reused`; after activation the mismatch stays a hard refusal). Rollback's not-active refusal is now coded `app_undeployed` (was `app_suspended` — the suspended status was retired, and stale registry rows are normalized to `undeployed` on schema init). Rollback's `do_guard_unavailable` refusal now carries the Cloudflare-side cause as `detail`, which the CLI renders as its `Cause:` line. The CLI's dead `bindings_read_unavailable` passthrough (no server ever emits it) is removed.
- `/api/secrets/*` error contract: internal faults (registry down, binding missing) keep answering a generic 500 with no internal error text echoed to the client — unchanged — but the fault's own message is now logged server-side as a string, so those 500s stop being undiagnosable from Workers Logs. Also: `deploy`'s `secrets_config_missing` refusal now carries `actionRequired: true` with its executable `secrets configs create` action, matching the sibling refusals.

## 0.27.0

### Minor Changes

- Every confirmed finding from the v0.26.0 three-lane AX pass is fixed. First-use healing: an INTERRUPTED dependency install no longer reads as ready (npm writes `node_modules/deepspace/package.json` long before it links `.bin`; readiness now also requires no started-without-done sentinel evidence, so a killed install retries on the next command instead of failing later as `vitest: not found`). A committed `__APP_ID__` placeholder now refuses with its own diagnosis (`placeholder_committed`, action `deepspace app init [--env <name>]`, scoped to the SECTION being targeted so a real top-level id with a committed staging placeholder heals the right thing) instead of "this does not look like a DeepSpace app" — the state every GitHub-lane scaffold enters by pushing itself to GitHub; the plain `app_not_initialized` refusal now ships the `app init` action too. GitHub-inferred apps: `pull`, `clone`, and `workspace new` on an intentionally-empty cloud repo now consult the release ledger (ledger evidence ONLY — a mirror remote on a never-released app is not evidence and does not refuse) and refuse `source_managed_by_github` naming the repository — previously all three prescribed `deepspace push`, the PERMANENT DeepSpace claim; `pull` and `workspace new` also no longer write the `space` remote or the checkout's git identity before refusing, and `status` stops inventing a cloud trunk for such checkouts (`trunk.state: "external"`, marked `inferred`). `deploy --json` carries the source evidence the human stream announces (`source: {provider, repository?, inferred?} | null`). Suggestions: `auth status` now suggests `status` (the shallowest exact match wins; requiring a globally unique leaf sent it to the fuzzy — and destructive — `logout`). Collaboration: a never-deployed app's `owner_jwt_missing` tells the collaborator the owner must deploy once first (not "redeploy" an app that never deployed); `undeploy` checks ownership before its consent gate (a collaborator is no longer told to re-run the most destructive verb with `--yes`); collaborators can READ `app collaborators list` (mutations stay owner-only; PENDING invites stay visible to the owner alone — unaccepted invitees' emails are not roster data); deploy tells a collaborator they are shipping someone else's app; the `not_app_owner` hint no longer presumes the reader is a current collaborator; `transfer offer --json` carries `onAcceptance` (the loss-of-all-access consequence only the human path printed); deleting a developer account now cascades to the test accounts they created (their user rows and signup attribution included). Secrets: `deepspace secrets set KEY --stdin` pipes a value without putting it on argv (the CLI's own rule, previously satisfiable only via `secrets upload`); an empty piped value refuses `empty_input` rather than silently storing "". Tests: `test run all` re-asserts the port between vitest and Playwright so a winding-down runtime server is never adopted (the cold-start phantom-404 race), and the default suite's skipped-specs correction prints on stderr where captures see it. First-use registration announces the ACCOUNT EMAIL, not "your account". `pull`'s unborn-checkout advice names `git reset --mixed` instead of steering into a divergent second root; the deploy-lock refusal says to judge liveness by start time, not pid (container zombies read as alive). Scaffolder: `create-deepspace` no longer registers at scaffold time — every app registers on first use, logged in or not, so a spare `npm create` no longer burns a quota slot (`--no-register` is a deprecated no-op — it asks for what now always happens, and refusing it would exit-1 existing scripts); `--yes`/`-y` are accepted as no-ops instead of exiting 1; the template's toast viewport no longer swallows clicks under it (`pointer-events-none`); the template's `/api` 404 guard answers JSON on every method, not only GET; the template's collab spec skips itself (naming `test accounts create --password-stdin`) when the account pool is empty instead of failing a cold machine's first run.

### Patch Changes

- Widen the deploy app-id guard's documentation exclusion to the whole
  `_documentation*` output family (`_documentation/` and, for root-mounted
  docs sites, `_documentation-root/`): 0.26.2 excluded only the compiled MDX
  chunks, but the prerendered per-page HTML and the root-mounted variant
  carry the same `__DEEPSPACE_APP_ID__` sample text and still refused the
  deploy. The subtree is generated entirely by the SDK's docs builder;
  app-owned assets stay scanned.

## 0.26.2

### Patch Changes

- Fix the deploy app-id guard refusing sites whose documentation merely
  mentions the pattern: compiled `documentation-page-*` MDX chunks are
  excluded from the `__DEEPSPACE_APP_ID__`/foreign-id scan, since their code
  samples carry those tokens as text, not evaluated identifiers. The
  documentation runtime's own chunks stay scanned.

## 0.26.1

### Patch Changes

- Remove the unused platform-owned conversation, directory, and inbox stack,
  including its hooks, schemas, routes, bindings, Durable Object class, and
  dead client platform context/WebSocket helpers.

  Make the bundled messaging feature honest and smaller by supporting public
  channels only, confirming membership writes, and removing duplicate multi-chat,
  DM, private-group, invitation, and unread-state implementations. Remove the
  overbuilt sidebar feature and reduce search to a controlled inline component
  plus local ranking.

  Make generated Playwright runs own their test server and refuse busy ports
  (`port_in_use`, after a bounded grace for a server still shutting down), gate
  suite readiness on the auth plane, settle screenshots before capture (with
  opt-in `--wait-for-selector`), add the router hydration fallback, bound deploy
  JSON progress, and label `app usage` as account-wide.

  Migration for existing apps: removed `deepspace` exports include
  `useConversation`, the `client/directory` hooks (`useConversations`,
  `useCommunities`, `usePosts`), the client platform context
  (`PlatformProvider`, `usePlatformWS`), `ChannelInvitation`,
  `CHANNEL_INVITATIONS_SCHEMA`, `CONVERSATION_SCHEMAS`, `VOTING_SCHEMAS`,
  `DIRECTORY_SCHEMAS`, and the messaging display utils
  (`formatMessageTime`, `groupReactionsForMessage`, `parseMessageMetadata`, …).
  Apps that installed the pre-0.27 messaging feature should delete the copied
  `chat-multi/` components, `ChatMultiPage`, and `useMultiChannel` (they import
  the removed exports), and drop `channel-invitations` from their schemas. The
  bundled `channels` schema now admits only `type: 'public'`: existing
  `private`/`dm` rows keep reading but fail validation on writes that echo the
  old value — delete those rows or keep an app-local schema that still declares
  them.

## 0.26.0

### Minor Changes

- Source authority is inferred from use, never registered, and the 0.25.0 AX-pass defects are fixed. Nothing is declared "at the beginning": the `source_unclaimed` deploy refusal is gone — an unclaimed app whose checkout has a GitHub remote deploys as GitHub automatically (no git gates, no credential probe; `github_credentials_required` no longer exists), and each release records the observed repository. The first `deepspace push` (or an unclaimed app's deploy sync) claims DeepSpace source at the git receive path, once, permanently — and now says so on stderr at the moment it happens. The claim fires on the pack POST rather than the ref advert, so a `git push --dry-run` or an abandoned push never pins the app — and an admin-tier push to an unclaimed app refuses (`admin_cannot_claim`): support must neither claim an app nor create history on an unclaimed one. `deepspace app source` is now read-only (`source_inferred` refuses the old setter, and reporting an unregistered checkout never mints); the server's `POST /source` route and the transfer protocol (ref/release proofs, `github_push_required`, the transfer-preparation `source_changed` checks — deploy's own `source_changed` race check remains — the owner-only import receive path and its `X-DeepSpace-Source-Revision` header) are removed. A claimed GitHub app's stale `space` git remote is now removed by `deploy` (the old claim command did this). Releases also record the dirty flag on commit-bearing `--no-push` deploys (`commit abc123 (dirty worktree)`), and a rollback carries its TARGET release's source evidence and dirty flag instead of losing them. App registration is also no longer an upfront step: apps register on FIRST USE. Any verb that USES the app — `secrets set`/`upload`/`pull` before the first deploy, `dev start`, `test run`, `deploy`, and `push` once the repo has commits — mints and stamps its id through the one resolver chokepoint when wrangler.toml has none (same registration `app init` performs, announced on stderr with the plane and account; the initial scaffold commit is made by `app init` and `deploy` only). A wrangler.toml whose COMMITTED content still carries the `__APP_ID__` placeholder refuses (a shared repo must not mint one app per clone), a typo'd `--env` name still refuses (`no_app_id_for_env`) — minting only fills a declared env block or the top level — and a malformed existing id still refuses (`invalid_app_id`), never minted over. Healing is scoped twice: only a wrangler.toml that DECLARES `DEEPSPACE_APP_ID` (the scaffold's placeholder) can mint — an unrelated Cloudflare Workers repo refuses as before — and only the verbs whose purpose is building or using the app register (`deploy`, `dev`, `test`, `push`, and the `secrets` WRITE verbs); read and ownership verbs (`secrets list/get/download`, `logs`, `releases`, `collaborators`, `transfer`, …) keep the `app_not_initialized` refusal rather than consuming a quota slot as a side effect. Only `app init`/`deploy` create the initial scaffold commit (the resolver never authors git commits). Dependencies also install on first use: a fresh clone's `dev`/`test`/`deploy`/`add` runs the detected package manager itself (streamed to `.deepspace/install.log`, bounded at 5 minutes, retried on the next command after a failure, `DEEPSPACE_NO_INSTALL=1` restores the old `deps_missing` refusal — note this includes workspace worktrees, which get their own install). Collaborator pushes now claim DeepSpace source like the owner's (the old owner-only claim would have left collaborator-built apps unclaimed — with claiming and pushing at the same receive path, an app with cloud history is always claimed), and inferred-GitHub evidence travels as its own field so a 0.25.0 worker's stale-base guard is never skipped by it; the retired `POST /source` answers 410 `source_inferred` instead of a misleading 404. `npm create` → any command works with no intermediate step; a logged-out scaffold exits 0; `app init` remains the explicit spelling and the only path that can replace an id (`--new-id`). `app undeploy` automation must pass `--yes` (the repo's own reaper and harness scripts updated). Consent: `app undeploy` under `--json` or a non-TTY stdin now refuses `confirmation_required` without `--yes` instead of treating the command as consent. Releases: a deploy records `sourceDirty` — whether the shipped working tree carried uncommitted changes — and `releases`/`status` label a dirty GitHub-source release (`GitHub · owner/repo, dirty worktree`), so a rollback no longer picks between clean and dirty releases blind. `push` over a dirty worktree now warns and carries `uncommitted` in `--json` (push publishes committed history only). `test accounts create` accepts `--password-stdin` (argv passwords discouraged). `test run` refuses a zombie dev server (`port_in_use`, bounded wait) instead of letting Playwright adopt a dying one mid-run. `not_app_owner` refusals name the recoveries (ask the owner, `app transfer offer`, `app init --new-id`). An unknown subcommand that exactly names a command elsewhere in the tree is suggested there (`auth status` → `status`, not `auth logout`).

## 0.25.0

### Minor Changes

- CLI and platform fixes ported from the reviews branch on their own. Behavior a script may notice: `secrets configs delete` now asks for confirmation (new — there was none) and `--json` requires `--yes`; `app create --json` refuses `invalid_flags` (it used to die on the scaffolder's own option parser with no envelope); `secrets get --plain --json` and `secrets download --json` refuse `invalid_flags`; `workspace drop` requires `--abandon-unseen` whenever this seat does not hold the workspace's published tip (no checkout, or the branch was never materialised locally) and reports `discardedTip`; a `-a <other-app>` from a checkout that declares a different app refuses `app_checkout_mismatch` instead of re-aiming the `space` remote; `push --force` is refused for a tip this checkout did not publish with `deepspace push` (the push record is written only when a push actually lands, no longer on `up_to_date`); a `push` refused for a committed secret no longer hands back a `git rm --cached` action and lists the `files`; a push transport failure carries `gitError`; every escaped refusal can now exit 2 with an `action` (`status`, `logs`, `secrets` included); `push` and `pull` configure a repo-local git identity when the checkout has none (they hand back committing recoveries); `logs` bounded output's `meta` frame gains `appId`/`retentionDays`; `workspace list --json` gains `truncated`; `workspace land --json` gains `localTrunkBehind` and its pull action names the branch and app; `workspace sync` on a finished workspace hands back a drop action; `secrets` validation refusals carry codes (`invalid_config_name`, `invalid_secret_name`, `reserved_secret_name`, `secret_too_large`, `invalid_format`). Fixes: `secrets` refusals render through the one CLI renderer (`configs delete` confirms and takes `--yes`; `get --plain --json` and `download --json` refuse `invalid_flags`; piped stdin reads asynchronously; upload file errors carry `file_not_found`/`file_unreadable`); `push` no longer records a fast-forwarded peer commit as your own last push (which let a later `--force` drop it), distinguishes strictly-behind from diverged, offers `--force` only for a rewrite of your own line, scans the whole push range for secret files (and stops handing back a `git rm --cached` action that never resolved the refusal), and codes `push_too_large`/`repo_full`; `status` reports `loggedIn` from either credential and a `sessionError` instead of asserting an identity off an expired token; `workspace status`/`list`/`drop`/`land`/`sync` classify sync by ancestry (a strictly-behind checkout is no longer "healthy"), fetch the published tip when it is absent, mark truncated lists, prune phantom worktrees, refuse to drop unseen commits (`workspace_behind`, `--abandon-unseen`), and name the checkout that should pull after a land; `logs --follow --json` opens with a `ready` record; every refusal envelope carries its code and action from one renderer; a vanished cwd is `worktree_missing`; command suggestions understand transpositions and aliases and never carry flag values into `action.argv`; `deepspace` refuses to re-aim the `space` remote at a different app than the checkout declares, and configures a repo-local git identity in that one place; peer-authored text (refs, tasks, log lines) is neutralised at the constructors that render it. Platform: annotated tags resolve in the code browser and history, the activity cursor can no longer park past the tail, `isAncestor` walks first parents first, workspace tasks are validated by code point, and `listWorkspaces` reports truncation.
- Push refusals are structured end to end. The cloud repo now prefixes every `ng <ref> <reason>` line with a machine code (`<code>: <sentence>[ — <detail>]`) from one table — `push_too_large`, `repo_full`, `secret_committed`, `stale_ref`, `missing_objects`, `thin_pack`, `not_attempted`, `bad_tip`, `funny_refname`, `internal_ref`, `workspace_creator`, `unpacker_error`, `push_failed` — a busy repo is still an HTTP 503 with `Retry-After`, not an `ng` line — so `deepspace push`, `workspace sync`, and `workspace land` classify a refusal by its code instead of matching the server's prose. Every prose regex in the CLI is gone; an atomic push's `not_attempted` siblings no longer mask the real refusal; the CLI names the committed secret files the server reports; new `--json` slugs `missing_objects`, `thin_pack`, `funny_refname`, `internal_ref`, `bad_tip`, `unpacker_error`, `workspace_creator`. Rollout: a new CLI against an older worker sees untagged reasons and reports them as `rejected` with the server's own sentence; an OLDER CLI against the new worker loses its automatic `--no-thin` retry and its oversized-blob naming until upgraded — the refusal sentence itself still says what to do (`git push --no-thin`, remove or LFS the object). Plain `git push` still receives its refusals in-band on the `ng` line; the sentences are reworded (`stale ref, fetch first`; `not attempted, the push is atomic and another ref was refused`; the size figures move into the detail) and now carry the leading code.

### Patch Changes

- Raise the hono floor to ^4.12.34, the minimum release carrying the fixes for the 2026 hono security advisories (CORS credential reflection, bodyLimit bypass, cookie-name validation, and related middleware issues), in the SDK's dependencies and the scaffold template.

## 0.24.1

### Patch Changes

- Read piped CLI input asynchronously, refresh authentication and retry safe platform operations during long deploys, secrets setup, and log access, allow constrained links more time for replayable asset uploads, and preserve split Worker modules plus app-declared non-secret variables.
- Report password sign-in throttling consistently in the test helper and CLI.

## 0.24.0

### Minor Changes

- Admin direct gifts: admins can gift bonus credits straight to an existing user by email from the dashboard's admin Credits page (renamed from "Credit Requests"). Each gift is recorded as an already-approved `kind='gift'` row in `credit_requests` — it shows tagged in the admin list and as "Gift from the DeepSpace team" in the recipient's Billing history, and the grant shares the same expiring-bonus semantics as approvals and promo redemptions. The credits dialogs were also hardened: API errors always surface curated copy (raw server/transport messages never render), and Esc/backdrop can't dismiss a dialog while its request is in flight.
- Managed knowledge base: an app can declare one `[[ai_search]]` binding with `instance_name = "auto"` and get an isolated Cloudflare AI Search instance, provisioned on deploy and torn down on undeploy like any other `"auto"` resource. The new `knowledge(env)` helper on `deepspace/worker` and `deepspace/server` exposes `add` / `list` / `remove` / `search`, plus `scoped({ folder })` for a handle whose folder a caller cannot widen — safe to hand to an agent as a tool. Folders are recursive prefix scopes; oversized text files are split at UTF-8-safe boundaries and oversized binaries are refused rather than corrupted.

  The resolved binding is control-plane metadata only: it is stripped before the Workers-for-Platforms upload, so no Cloudflare token, instance id, or `ai_search` binding ever reaches the customer Worker, and `ai_search_namespaces` is refused outright. Every operation is authenticated per app and charged in the API worker, so calling the route directly is billed exactly like the helper. Search is charged up front, ingestion reserves and settles against the real indexed-token count, and storage is sampled daily — all at the existing 10% platform binding markup (third-party integrations are unchanged at 30%) and surfaced in the dashboard's Binding Usage card. Available on every plan.

- Add `--viewport WIDTHxHEIGHT` to `deepspace test screenshot`. The helper normalizes the dimensions for Playwright's installed Chromium browser, enabling reliable mobile captures without selecting a device profile backed by an uninstalled browser.
- Promo codes: admins (and Beacon, via app identity + owner JWT) can bulk-mint single-use codes that grant expiring bonus credits — idempotent per (campaign, email) when a campaign is given — and users redeem them from a new "Redeem Code" card on the dashboard Billing page. Includes an admin mint dialog on the Credits page and a rate-limited, race-safe redeem endpoint. Each code also carries a clickable claim link (dashboard `/claim/<token>`): signed-out recipients see the offer, sign in, and the credits auto-apply — the grant attaches to the claim, not to signup, so pre-existing accounts and any click/signup order work.
- Remove the `workspace:default` shared scope — the one platform-wide Durable Object that held "cross-app shared business data" for every app. The `WORKSPACE_SCHEMAS` export (`deepspace/schema`), the `workspace` entry in `GLOBAL_DO_TYPES`, and the platform worker's acceptance of `workspace:default` as a global scope id are gone; the platform now answers `400 Invalid global scopeId` for it. Cross-app data is an app's own `dir:{appId}` room or a `conv:{convId}` room, never a single DO shared by all apps. Team-scoped RBAC (`teamField` / a `team_members` collection) is unchanged and remains available to any app's own rooms.

### Patch Changes

- Stop gating source selection and transfers on unrelated local Git state. Initial GitHub claims and direct GitHub repository changes now require only remote reachability, matching deploys that intentionally ship dirty and unpushed bytes; provider transfers still verify the authoritative refs and release lineage before flipping authority.
- Stop credit-request approvals from resurrecting a user's expired bonus credits: when the existing bonus allocation has already expired, approving a grant now resets the balance to just the newly granted credits instead of adding to the stale amount and refreshing its expiry.
- `deepspace app update` now reports the secure-room-boundaries blocker wherever the legacy room proxy lives, not only at `src/server/realtime-routes.ts`. An app that had moved its WebSocket proxy and still forwarded identity in the URL passed `app update` clean, then reached the room as anonymous on every connection — RBAC filtered every row and signed-in users saw an empty app. The blocker scan is keyed on content (a file that forwards a request and sets `userId`/`role`… on its URL) instead of on the file path; the auto-rewrite is unchanged. Rooms also log a warning when a connection carries `?userId=` with no `x-user-id` header, so the pre-0.19 proxy shape names itself in `wrangler tail`.
- Return a stable duplicate result when an update violates a collection's `uniqueOn` constraint.
- Fixes from the v0.23.2 production AX pass. Server: the `user.list` assistant tool now returns exactly what the socket roster gives the caller (admins full rows through the read policy; everyone else the public identity projection, honouring `read: false` and `roster: 'read-policy'`; app actions keep full rows) — it used to hand every member every user's email; the public identity projection now carries `lastSeenAt`, so `usePresence()` works for non-admins (it was always offline for everyone but the owner); `timestampTrigger` writes canonical epoch seconds on a `storage: 'number'` date/datetime column instead of an ISO string that stored the year or milliseconds inconsistent with explicit writes; an empty string written to a text column is stored as `''` (it was folded into NULL, so the field read back absent and a `default: ''` never materialized); `where` on `records.query`/`deleteWhere` refuses arrays and non-objects at the one shared chokepoint; `deleteWhere` authorizes with delete permission independently of read permission; the client's `writableFields` refusal names the role and field again. CLI: `deploy` states on both surfaces that a rename does not carry the display name (`src/constants.ts` and `wrangler.toml [vars] APP_NAME`) and the `--rename` success envelope carries `renamedFrom`/`staleDisplayName`; `collaborators add` discloses that a collaborator can read and change every secret (`grants` in `--json`); the false "attributed to the app's owner" warning on collaborator deploys is gone (the ledger records the collaborator); `app source github` removes a stale `space` git remote (`spaceRemote` in `--json`), refuses stale import writes after an authority flip, rechecks GitHub after import, and preserves a successful flip when local remote reconciliation fails; `push`/`pull`/`clone` share one GitHub-source refusal with `repository` and `appId` as fields (`apiFetch` now keeps every server-provided field on `ApiError.details`); `push`'s uninitialized-scaffold refusal is `actionRequired` (exit 2) like `deploy`'s; `releases`/`status`/`activity` name a GitHub-source release's source instead of "(no source recorded)"; a GitHub-source deploy reports its branch and whether the tree was dirty (both surfaces); `app update` is now a successful read-only guide tied to the running CLI version: it reads only explicit app manifests and never rewrites source, stamps migrations, runs an installer, scans unrelated packages, imposes DeepSpace Git transport checks, or treats outstanding work as a command failure; local/file/workspace/VCS SDK specs report `dependency_unverified` instead of a false aligned state, and malformed migration ledgers refuse with `invalid_migration_manifest`; `test run --json` routes the Playwright dependency preflight to stderr through the same chokepoint as the suite and says up front when it will run `apt-get`; the `unknown_suite` refusal mentions `--grep` and single-spec paths; `test accounts create` no longer prints the password (it is saved locally; `list --reveal` shows it); `ActionTools` gains `deleteWhere` (template + upgrade guidance). Deploy locking no longer reclaims stale paths automatically, and release callbacks delete only the lock they own. Scaffolder: `create-deepspace@X` pins `deepspace` to exactly `X` (a caret let a pinned scaffolder install the newest SDK) and prints the SDK version it installed.

  Second round (wave 2 of the pass — recovery, upgrade, observability). CLI: a present-but-malformed `DEEPSPACE_APP_ID` is refused as `invalid_app_id` at the one id resolver (it was reported as "no app id" and the offered `app init` orphaned the app; `app init` now refuses to overwrite it without `--new-id`); the "no app dir" vs "app dir without an id" states get one code each (`not_in_app_repo` / `app_not_initialized`) across `deploy`, `secrets`, `test`, `dev`; `secrets` and `auth login` refusals go through the shared envelope (`not_authenticated` with its action, `network_error` naming the service and env var, `file_not_found`, `invalid_credentials`); `not_authenticated` names the selected plane vs the plane holding a session (`DEEPSPACE_ENV`/`DEEPSPACE_AUTH_URL`) and the headless login form; `push`/`pull`/`deploy` refuse `merge_in_progress` mid-merge instead of pushing the pre-merge commit; `deploy` takes a local `.deepspace/deploy.lock` (`deploy_in_progress` names the other run) so two deploys in one directory no longer race on `dist/`, `release_in_progress` explains itself and carries a retry action, `forbidden` names the signed-in account and the app, and after the edge confirms a release `deploy` wakes the worker once; `undeploy`'s confirmation says what is destroyed (the app's Durable Objects: records, messages, canvas state, cron history — the old sentence said "data stays") and what stays (secrets, registration), names the app, and a second undeploy reports `alreadyUndeployed`; `logs` on a never-deployed app refuses `app_not_deployed`; `app init --json` reports the plane as `env` (the wrangler slot is `wranglerEnv`); `test accounts list --json` prints passwords only with `--reveal`; `status --help` names `env`/`services`; `integrations invoke` refuses a paid call outside a terminal or under `--json` without `--yes` (`cost_confirmation_required`; the interactive prompt defaults to No) and `integrations info` synthesizes an example body from the schema's required keys; `app update` reports guidance for the build-injected app id and action-route bearer guard without mutating the checkout; `app init`'s `app_not_registered` refusal ships the `--new-id` action; `workspace land` pins its follow-up to the surviving primary checkout instead of the managed worktree it just removed. Server: a cron schedule arms on the worker's first request (`armCronRoom`, wired in the template) instead of waiting for its Durable Object to be fetched by a visitor, and rejected or non-2xx wake attempts remain retryable; cron and job runs log one structured line each; the template's `app.onError` logs a thrown error's message (Hono's default rendered only the stack frames, so `deepspace logs` never carried it). Platform (ships with the next worker deploy): a created-never-written secrets config answers `{}` instead of "Project DEK not found"; non-request log invocations (alarms) are labelled with their entrypoint; the integrations catalog discloses the customer price after markup and currency conversion (`null` for metered `per_actual_cost` endpoints, `variesWithInput` where multipliers apply), and `integrations list`/`info`/the consent prompt label an input-dependent figure as a base rate that can move lower or higher instead of falsely calling it a floor. Template: the action route logs `[action] <name> caller=<userId>` (the platform request log carries no user), with upgrade guidance for existing apps.

## 0.23.2

### Patch Changes

- Fixes from the v0.23.1 production AX pass: `create-deepspace` exits nonzero when its registration step fails (and says "scaffolded, no app id yet" instead of "is ready"), renders the CLI's refusal sentence instead of a raw JSON envelope, offers `auth login` only when the failure was a missing login, names the account and plane it registered on, and takes `--no-register` (plus a hint that `--yes` is unnecessary); `records.query` refuses a `where` key that names no field (an ignored key returned the whole readable collection as if filtered — the same class `deleteWhere` refuses); `deepspace pull` checks the cloud repo before writing the `space` git remote, so a GitHub-source refusal no longer leaves the push-capable remote behind; `deploy --json` reports a stray server refusal under its real code instead of `deploy_failed` wrapping the JSON as text; `app undeploy` confirms at an interactive terminal (`--yes` skips; scripts and `--json` are never prompted); `test run --json` streams the suite on stderr so stdout is the single JSON line; `status` always states the environment (`env`, `services` in `--json`); the rename prompt says the display `APP_NAME` does not travel, and lives in one place for both the pre-build and commit-time paths.

## 0.23.1

### Patch Changes

- Chat writes can no longer resurrect a deleted chat, the delete cascade is bounded, and cookie-only server-action calls get a 401 instead of a 500. `updateChat` and `appendMessage` now re-check the chat through `getChat` and return `false` instead of writing when it is gone (`records.update`/`records.create` are upserts, so an unguarded post-stream write recreated a deleted chat as a title-less ghost). New `records.deleteWhere` tool on the room tools API — `{ collection, where, limit }` → `{ deleted }`, bounded per call, same delete permission check as `records.delete` and refusing the whole page if any match is denied — lets `deleteChatCascade` spend one subrequest per page instead of one per message. The scaffolded `POST /api/actions/:name` reads the bearer token defensively: an authenticated caller with no `Authorization` header is now refused 401 rather than throwing, and the file carries the trust-model note that action tools execute as the caller with RBAC off.
- CLI honesty pass: `deepspace test run`'s default suite now names every spec file it skipped (prose line + `skippedSpecs` in `--json`); `push` refuses a GitHub-sourced app in its preflight, naming the repository, instead of reconstructing a repository-less sentence from git's discarded 422; `push`'s `no_commits` refusal and `app init --new-id` both name their next step; and a scaffold whose identity registered no longer tells you to `auth login`.
- `deploy` settles two refusals before it builds and uploads: a collaborator whose app has no live `APP_OWNER_JWT` is refused with the platform's own sentence and a new `owner_jwt_missing` code (the deploy worker's commit-time 409 now carries that code too), and a changed wrangler `name` is confirmed or refused (`rename_required`) from the registered host instead of after the upload.
- Verification-pass fixes: `records.deleteWhere` refuses a `where` whose keys name no field (an unknown key used to be silently dropped, deleting an unfiltered page), refuses schemaless collections and non-numeric limits, and pages after the RBAC read filter; a users schema with an explicit `read: false` keeps an empty roster for that role, and a role change now refreshes every connected roster; the scaffold's chat route stops (rather than continuing) when a mid-stream delete makes `appendMessage` return `false`, and `PATCH /api/ai/chats/:id` answers 404 for a write that never landed; the build plugin's `.dev.vars` sweep clears every worker dir before reporting an unsafe one; a missing `wrangler.toml` is `not_in_app_repo` with a remedy instead of `invalid_config`, and `detectAppName` shares the one reader; `push`'s `no_commits` names the `__APP_ID__` case only when the placeholder is present (with the `app init` action); `app init` ships a `git commit … wrangler.toml` action when it did not commit; secrets refusals keep the server's `code` in `--json`; `app list` shows a renamed app's reserved old name.
- AX-pass fixes: `secrets` reads on an unregistered app id refuse `app_not_registered` instead of answering an empty list; the scaffold registers its AI chat routes only when the copilot schemas are present (they could only 500 without them) and names the valid model ids (`unknown_model`) on a bad `modelId`; `create-deepspace` says which plane it registered the app on and which id; deploy/push/pull/update/workspace share one `not_in_app_repo` sentence; `lintSchemas` warns when a role uses the `'team'` level with no `team_members` collection; an implausible command guess is no longer handed back as an executable `action` and `logout` counts as destructive; `transfer accept` names collaborators inherited from the previous owner; `secrets set/upload/delete --json` carry `appliesAtDeploy: true`; `rollback --help` states secrets are kept; `app update` leaves a `file:`/`link:` deepspace spec alone.
- Review follow-ups: `executeQuery`'s `limit` now counts the records the caller receives — when a per-row read filter applies it scans in bounded batches (a 5,000-row scan budget per call — worst case one batch of `max(limit, 200)` rows past it, and a `limit` above the budget is honored as asked — reported to callers that ask, so `limit` stays a bound on work) instead of letting a SQL `LIMIT` end the result early, and `read: 'own'` / `read: true` push into SQL like `'team'` already did (only when the declared field resolves to a real column — a misdeclared one falls back to the per-row check instead of throwing) (so `records.deleteWhere` pages boundedly under RBAC, and a partially-failed page is refused rather than read as "no more matches"); a new `roster: 'read-policy'` users-schema option scopes the `user.list` roster to the caller's read policy for tenant/team-partitioned apps; ranked command guesses are never handed back as executable actions (only an exact quoted path is); `classifyPushTransportFailure` keeps a last-resort 422 → `source_managed_by_github` fallback; `transfer accept` reports `inheritedCollaborators` on replays too; `app init` offers its `git commit` action only when wrangler.toml is actually uncommitted; one anonymous-identity helper (`isAnonymousUserId`).
- The users roster (`useUsers()`) now updates live: a room pushes `user.list` to every other connected socket when a user registers for the first time or changes name, avatar, or role — the client only asked once per connection, so a peer who joined after a tab connected rendered as "Unknown" there until reload.
- `app list` now surfaces incoming ownership offers and an undeployed app's reserved name, `transfer accept` reports a replayed acceptance as a replay instead of a fresh handshake, and `transfer status`/`offer` name the offerer and say that acceptance ends the offerer's access
- Fix `useUsers()` returning an empty roster (chat authors rendered as "Unknown") in rooms without an app `users` schema: the users list now returns every registered user's public identity to non-admin callers instead of filtering by the schema's row policy, which still guards full-row reads.
- One wrangler.toml reader behind the CLI and `deepspace/build` — one error shape (`WranglerConfigError`; a missing file is `not_in_app_repo`, a broken one `invalid_config`). **New refusal, `duplicate_app_id`:** a wrangler.toml that sets the same `DEEPSPACE_APP_ID` under more than one section (`[vars]` and `[env.<name>.vars]`) is refused by every CLI command and by `vite build` — each environment is its own app; run `deepspace app init --env <name>` to mint one for it. `test accounts recover` restores the display name the platform now returns.

## 0.23.0

### Minor Changes

- Fix the six top findings from the five-app AX audit: enforce chat ownership in `getChat` (a signed-in user could rename, delete, or write another user's AI chat), make failed writes observable instead of silently succeeding (system-managed column updates, queries against a collection the room does not carry, and writes attempted before the room is ready — now a `not_ready` `WriteError`), key the Playwright storage-state cache by origin and validate the session before reuse (raising `TestSignInError` rather than returning a signed-out context), resolve the browser bundle's app id from the wrangler config being built so `deploy --env` cannot ship a bundle wired to another environment, add `deepspace test accounts recover` so pool accounts created on another machine are usable, and ship a scaffold whose `collab.spec.ts` passes on a fresh app.

  **Upgrading — apps scaffolded on 0.21.0–0.22.1.** Those scaffolds baked a literal app id into `src/constants.ts` and carry no `deepspace/build` wiring. They keep working untouched: plain `deploy` passes (the new bundle guard refuses only a FOREIGN id), and already-deployed apps are unaffected. What changes: `deploy --env <name>` is now **refused** (`app_id_env_mismatch`) instead of silently shipping that environment's worker against production's rooms — the refusal lists the three file edits that adopt the build-time id (`vite.config.ts` → `deepspaceBuild()`, `vitest.config.ts` → `appIdDefine()` if present, `src/constants.ts` → `__DEEPSPACE_APP_ID__`); there is deliberately no automatic migration for these app-owned files. Relatedly, `app init` no longer stamps ids into source files at all — wrangler.toml is the id's only home, and the client resolves it at build time. (The unknown-collection suffix below applies to the `resolveCollection` paths — subscription queries, record tools, and Yjs collection checks.)

  **Upgrading.** Two signatures changed: `getStatePathForEmail` and `readCachedState` from `deepspace/testing` now take `(email, baseURL)`, since the cache is keyed by origin as well as account. `WriteError.kind` gains `'not_ready'`, which only breaks an exhaustive `switch` over the union.

  **Two changes reach code the SDK cannot upgrade for you**, because worker routes are vendored into your repo at scaffold time. First, the unknown-collection error text gained a suffix naming the room and the collections it serves; it now reads `Schema not registered for collection: <name> — Room '<scope>' serves only: …`. The shipped template and the data-boundary migration guide both match it with `startsWith`, so supported code is unaffected, but a vendored route comparing with `===` stops matching and falls through to its error branch — in `getDocumentForAccess` that is a 403 on every Yjs document room. Change any such comparison to `startsWith`. Second, `records.query` against a collection the room does not carry now returns `{ success: false }` instead of `{ success: true, records: [] }`; since `executeTool` throws on `!success`, a cron handler or server action querying an optional collection now fails its job rather than seeing an empty list. Guard those call sites, or register the collection in the room.

  **Scope of the system-column refusal.** It covers the `users` columns you can mean to set — `email`, `name`, `imageUrl` and `role`. The server-maintained timestamps `createdAt` and `lastSeenAt` are still preserved silently: the server rewrites `lastSeenAt` on every connect and every presence heartbeat without broadcasting, so a whole-record echo carries a stale value the caller never chose and has no way to refresh. Sending any system column at its current stored value still succeeds, and `null`, `''` and omitting the field are treated as the one stored state they are.

## 0.22.1

### Patch Changes

- Unregistered or foreign app ids now get real recovery paths instead of dead ends: `app init` verifies registration (and ownership) before answering "already initialized" and names `app init --new-id` when that is the remedy; `deploy` and `push` refuse up front with the same guidance instead of raw git errors; secrets errors carry the server's machine code; the deploy refusal ships an executable action; the scaffolder's failure guidance no longer assumes the not-signed-in case.

## 0.22.0

### Minor Changes

- App ids are now server-minted and owned from birth: `deepspace app init` (logged in) asks the platform for an id that is registered to your account the moment it exists, the scaffolder runs `app init` as its final step, and `deepspace deploy` refuses an app with no id instead of minting one locally. The platform no longer registers unknown ids on first deploy (previews included), push, or secrets write (`app_not_registered`) — so nobody can claim an app id out of your wrangler.toml before you do. The initial scaffold commit moved with the identity: `app init` commits a still-unborn scaffold repo, so a logged-out scaffold stays uncommitted until login + `app init` heal it.

### Patch Changes

- The tracked-secret-files deploy warning no longer promises the deploy will continue: without the skipped push the release carries no source lineage, and the server refuses it as stale when the live release has one (`--ignore-stale` overrides). The server's `stale_base` message now lists the secret-file skip among its causes.

## 0.21.0

### Minor Changes

- Cron mutation receipts: `useCronMonitor`'s trigger/pause/resume now resolve a typed `CronMutationResult` over a new `cron.ack` frame (a trigger resolves once the run completes; its execution record arrives via `history`), and the hook surfaces previously dropped server ERROR frames as `lastError`. Pause/resume of an unknown task now rejects with `unknown_task` (and a missing `taskName` with `failed`) instead of acking success.
- The files round trip works and failures are visible. `upload`/`uploadBase64` accept `{ key }` to place an object at an exact location within the scope (slashes allowed, upsert semantics — the server contract the CLI already used), so `upload` then `list(prefix)` finds what you stored; `name` stays display metadata. `list()` now throws a humanized error on auth/server failures instead of silently returning an empty directory, accepts `{ limit, cursor }`, and the new `listPage()` returns `{ files, cursor, truncated }` for real pagination past the server cap. Entries and upload results carry `relativeKey` (the key within your scope). Also fixes a cross-page listing bug where a cursor continuation could re-list keys earlier pages already returned. The file-manager feature renders list failures with a retry instead of an empty grid.
- Integration failures arrive typed and human at the same time. `IntegrationResponse.error` is now the human-readable message (it was the machine slug — which is why raw `insufficient_credits` reached product copy); the slug moves to `code`, with `status` and structured `details` (for example `availableCredits`/`requiredCredits` on a 402) preserved instead of discarded. `useCheckout`/`useSubscription` surface the same typed `code` (so `owner_connect_not_ready` is branchable, not string-matched), and `integrations invoke` prints the human line while carrying the real slug in its refusal. Chat completions that spend the entire token budget on reasoning before any visible output now fail typed as `output_budget_exhausted` with the budget in the message, instead of returning an empty string. On `output_budget_exhausted` the worst-case pre-charge stands (no reconciliation), the same as any other handler failure.
- Testing stops lying to you. Cached Playwright sign-in state is validated against the target app before reuse (session probe plus identity match, keyed by auth scope + app origin + email) instead of trusted for seven days on file age alone — a fresh-but-dead state file can no longer poison every protected test. `test accounts list` now shows the fixture selector name and a `usableByFixture` flag (with `--usable` to filter and passwords masked behind `--reveal` in human output; `--json` still carries them for automation), and accounts created without `--name` default it from the email so they are always selectable. `test run` accepts `--grep`, `--project`, and `--headed`. `dev start` no longer lets Vite clear the terminal over the CLI's own preflight output. The new `deepspace/testing/mcp` subpath ships a dependency-free MCP wire client (initialize/listTools/callTool/notify) used by the SDK's own new wire tests. Breaking for test-harness code that reached into the cache internals: `readCachedState` is removed from `deepspace/testing` (validation replaced age-based reuse), `getStatePathForEmail` now requires a `baseURL` second argument because cache identity is keyed by auth scope + app origin + email, and `EnsureStorageStateOptions.maxAgeMs` is gone.

### Patch Changes

- ChatPanel's first chat can no longer vanish. When mounted with `chatId={null}`, the panel now keeps the chat it creates (prop changes still win, including back to null for "new chat"), so messages render and persist without requiring the parent to wire `onChatCreated` — previously the screen stayed permanently empty and every further send leaked another chat record. `onChatCreated` is a plain notification again. The AI chat page also stops offering "Retry" (which created a new chat) after a failed delete, and surfaces rename failures instead of logging them.
- Brandable AuthOverlay (title/description/logo props, `--ds-auth-backdrop` var), an in-page signed-out fallback for the scaffold's protected routes, Modal long-string wrapping, integration-test catalog error/retry states, and a token-styled cron log page.
- Fix agent-reported workspace continuations, file metadata and generated file-manager behavior, collaborator recovery guidance, documentation theme strict mode, and source-mode guidance.
- Deploys are bounded, faster, and tell you where the time went. Every deploy HTTP call now carries an explicit per-attempt timeout (60s; the commit POST gets 240s and retries once instead of three times, since each re-POST records a release) — a hung deploy service surfaces as a fast retryable failure instead of a silent multi-minute stall. Asset uploads run 16-wide instead of 4-wide, which matters exactly on many-small-file first deploys where per-request round trips, not bandwidth, dominate. The CLI now prints phase durations — `Built (Ns)`, `Uploaded N file(s) in Ns`, `Platform commit: Ns`, `Deployed! (edge confirmed in Ns)` — so a slow deploy names its slow phase instead of demanding forensics.
- Native documentation gains `theme.density: "compact"` — one config key that tightens type scale, measure, padding, header, and sidebar through new geometry tokens (`--documentation-font-size`, `--documentation-line-height`, `--documentation-content-width`, `--documentation-reader-pad`), so matching a compact host no longer takes hundreds of lines of custom CSS. Unknown `theme` keys now warn instead of silently vanishing, and the config input type now carries exactly the settable keys — `preset` (never implemented) is gone, and resolved-only keys (`backgroundDark`, `backgroundDecoration`, the font fields, `codeBlockMode`, `eyebrowStyle`, `logoHref`) moved to the new `ResolvedDocumentationTheme` type (Mintlify normalization is unaffected). Documentation output now records the `deepspace` version that built it — in the manifest and as a small footer line — so a docs site can't silently describe an older SDK. The machine surfaces get honest edges: `documentation_search` flags weak matches with an explicit notice instead of returning confidently-scored misses, `documentation_read` accepts slash-less routes and returns just the requested `#fragment` section (whole page plus a notice when the fragment is unknown), and a missing `.md` page answers with a one-line plain-text 404 instead of the styled HTML page.
- The integration catalog now tells you what each endpoint does before you call it: `deepspace integrations list` prints a one-line description per endpoint (with an OAuth tag where the platform manages the OAuth connection), and `integrations info` adds the description, a Requires-OAuth explanation of the retry flow, and a curated output schema for endpoints whose success shape the platform defines. `--json` carries the same fields.

## 0.20.0

### Minor Changes

- Harden and simplify app-file storage with race-safe quota summaries, fixed-layout recoverable multipart reservations, strict public/private scope isolation, bounded request bodies, and safe downloadable HTML/SVG/JavaScript attachments. Quota-enabled custom handlers must now provide a coordination key.

## 0.19.5

### Patch Changes

- The CLI's documentation pointer follows the docs cutover: `deepspace app update` guidance and the npm README now link https://docs.deep.space (documentation.deep.space is retired).

## 0.19.4

### Patch Changes

- Documentation feature quality pass. Navigation is a hard cut: the view-transition machinery is deleted outright, a route swap commits in one synchronous frame with scroll applied in the same commit (from a settled scroll exactly [oldY, 0] is observable — cross-page hash arrivals included), and a failed popstate restore reloads instead of leaving stale content. The Ask AI launcher is a single glass input row (the "Ask AI" chip is gone), stays present through the end of the article, and no longer paints a gradient band over content; the composer auto-grows to a 160px cap with no visible scrollbar below it; send buttons share one circular spec with readable ink on the accent in both themes; assistant errors render as callouts. Dark mode gets a readable accent via the new theme.accentDark option (also mapped from Mintlify's colors.light) with an automatic lightened fallback. The outline highlight follows every click, including short last sections (reading-line scroll spy). Sidebar active state, callouts, and the navigation progress bar are flat — no gradients, no glow. Code blocks: the language label becomes a hover chip (reclaiming 38px per block), filename fences render a title bar on both content paths, and fence options like {1,3-4} or wrap no longer masquerade as titles. Anchors land at a single scroll-padding clearance. Chrome spawns no native drag ghosts, never selects its labels, and its inputs never invite autofill; og:image now pairs with twitter:image; the unused navigation.global config field is removed.

## 0.19.3

### Patch Changes

- Publish the manual app-update migration guides in the public release mirror and link each updater result to its version-matched guide.

## 0.19.2

### Patch Changes

- Harden post-release upgrade and scaffold behavior: pin only real package
  dependencies, expose PresenceRoom offline state, restrict fresh user rows to
  their owners, wire feature roles and cron tasks correctly, and remove generated
  build-preview secrets from deploy output while guiding existing Vite configs.

## 0.19.1

### Patch Changes

- Enforce `users` read permissions in user-list responses and `writableFields`
  on record creation. Reauthorize job snapshots and live events so revoked users
  cannot retain queue access. Generated canvas and cron routes forward current
  app roles without removing anonymous read-only access. Generic authenticated
  Yjs rooms remain available when no `documents` schema exists, while a missing
  document in a documents-backed app fails closed. Existing apps can apply the
  documented app-owned route edits manually; `deepspace app update` does not
  rewrite them.
- Let CLI commands exit naturally after releasing their handles, make Windows
  `dev kill` handle free ports correctly, apply scaffold migrations in CRLF
  checkouts, and report partial Git worktree removals accurately.
- Fix the clear post-release AX issues: avoid anonymous presence token failures,
  remove direct-build secret artifacts and secure existing credential files, make the
  Documents feature honor mutation readiness and confirmed ACL writes, and pin
  the AI SDK family away from its moderate/high advisory path. Keep anonymous
  RecordRooms from exposing the user directory, and limit non-admin user lists to
  the public identity fields required for collaboration. Keep an app's direct AI
  SDK dependency on the compatible version when `app update` advances DeepSpace.

## 0.19.0

### Minor Changes

- Block paid app checkout until the owner can accept charges and payouts; require
  current app roles for direct job mutations and enabled production debug routes;
  disconnect role-changed sockets; remove email/avatar data from ephemeral
  presence; refresh ordered/limited live-query snapshots; and clean Yjs awareness
  per subscribed document. Also retain the earlier claimable-ownership, room
  identity, log-sanitization, generated-artifact, and first-run agent-DX fixes.

  Existing beta apps must run `npx deepspace@latest app update` with this release
  so the migration is run by the target CLI. It moves verified room identity from
  URL parameters to internal headers and installs the stock job-role/debug-route
  checks using the SDK's shared app-role lookup. Customized seams receive a
  precise manual blocker; no legacy runtime compatibility branch is retained.

  Generated apps also drop unused model-provider packages and the legacy
  Documents editor migration. Record writes expose existing room readiness and
  fail with a stable `not_ready` error before connection; Yjs rooms expose current
  transport connectivity. Testing sign-in keeps safe server error codes,
  workspace land returns the deterministic pull action when needed, and generated
  Documents code is typechecked from the packed release artifact.

## 0.18.0

### Minor Changes

- **Deploy no longer reads `.dev.vars`. The secret store is the only source.**

  Deploy used to compare hand-edited `.dev.vars` keys against the store and
  refuse (`secrets_not_uploaded`) or warn when they differed — a guard that
  inferred intent from a local file. It also broke its own escape hatch: the
  refusal pointed at `secrets upload .dev.vars` while that same deploy had
  already written the SDK-managed block into that file, whose keys the upload
  then rejected, with no code and no action to recover from. An agent that hit
  it had no way forward.

  `.dev.vars` keeps its real job — deploy WRITES it so `deepspace dev` sees the
  same values — and is never read back to decide anything.

  **Removed:** the `--allow-missing-secrets` flag and the `secrets_not_uploaded`
  refusal code, which only existed to escape that guard.

  Deploy now distinguishes a missing config from an explicitly created empty
  config. A missing config regenerates the local cache without app secrets and
  refuses before build, Git push, or upload, with an executable
  `secrets configs create` action. An existing empty config is explicit
  delete-all intent. The deploy server independently preserves live bindings
  when an older client omits secret authority, making the rollout safe in both
  directions.

  Authoritative deletion is part of release finalization, not a best-effort log.
  The server retries Cloudflare reconciliation three times and retains the
  per-app release fence on failure. Replaying the exact deploy retries deletion
  without issuing a second Worker activation; a release is recorded only after
  stale bindings, including `ALLOW_DEBUG_ROUTES`, are gone.

  If the original CLI process exits after that partial result, a fresh deploy key
  can resume only when the complete Worker, secret, attribution, and source
  lineage hash matches the live operation. The server first proves that exact
  operation is live at Cloudflare; different input stays fenced. Malformed
  successful Cloudflare secret-list envelopes also fail closed.

  The per-app release transaction is now reserved before route registration,
  binding auto-provisioning, or rate-limit allocation. Losing concurrent deploys
  therefore return without renaming the production app or creating provider
  resources. An incomplete reservation cannot activate; an exact retry may
  atomically take ownership and finish its resolved rollback metadata. Durable
  key aliases keep displaced processes from reclaiming the operation and replay
  the successor after finalization; a safe pre-activation abort removes the
  aliases with the fence. A compare-and-set transition grants exactly one request
  permission to issue the Worker PUT. That winner is bound to a request-scoped
  claim nonce: it can clear its own committed-but-lost claim response before the
  PUT begins, while an uncertain concurrent request cannot clear the winner's
  activation fence.

- **`.dev.vars` is now fully generated. Hand edits do not survive.**

  The file used to be three zones — an SDK section, a hand-edited section
  preserved across runs, and a store cache — which required a divider grammar, a
  dotenv parser to read the file back, and reconciliation between the two
  sources. That made `.dev.vars` a second source of truth, and historically a
  de-facto deploy input (docs/proposals/secrets-source-of-truth.md).

  Now it is a materialization: rewritten whole on every `dev`, `test`, `deploy`,
  and `secrets pull` run from platform values plus the app's secret store, with
  a header saying so. Nothing reads it back.

  **If you hand-edited `.dev.vars`, put required values in the store before
  updating** (`deepspace secrets set KEY=value`). The next dev/test/pull run
  overwrites the file. There is no legacy import or compatibility path; beta
  consumers must update their configuration.

  All Wrangler environments now share the one generated `.dev.vars`. Missing
  configs materialize as empty, so a successful refresh cannot leave stale local
  values behind.

  Also removed: `secrets upload` no longer strips a generated block (there is no
  block to strip — uploading the generated file is not a flow; use
  `secrets download` for backups).

### Patch Changes

- Remove stale lint suppressions from the Messaging and Documents feature
  sources so an app containing every public feature builds without unused-rule
  warnings.
- Support the maintained Node 22 (22.15+), 24, and 26 release lines. Reject
  end-of-life odd-numbered releases explicitly instead of allowing installs that
  can fail inside their frozen npm dependency resolver.

  Because npm treats `engines` as a warning by default, `create-deepspace` also
  checks the runtime before prompts, file copies, identity minting, or Git
  initialization. Help and version remain available for diagnosis.

- `deepspace pull` no longer traps an agent when local work is simply unpushed.

  Local-ahead — the ordinary state after `commit` — was classified as divergence.
  `pull` exited 2 with `actionRequired: true` and handed back
  `git merge refs/remotes/space/<branch>`, which answers "Already up to date" and
  changes nothing. An agent honouring the exit-2 contract re-ran `pull` forever;
  only `push` clears the state, and `push` was not the pinned action.

  It is now `status: "local_ahead"` on a successful (exit 0) pull. Human output
  names `deepspace push`, and JSON carries that same targeted push as its
  executable success action. `deepspace status` has always classified this
  correctly — the two now agree.

- Typo'd flags are now refused instead of silently ignored.

  citty hardcodes its parser to `strict: false`, so an unknown flag was never
  rejected — it was dropped and the command ran with the caller's intent
  discarded. `deepspace releases --limitt 1` swallowed the flag _and_ its value
  and returned every release with exit 0; `--jsonn` printed human prose to stdout
  while the caller waited for JSON. Unknown subcommands and bad flag _values_
  were already rejected; only flag names went unchecked.

  One check at the shared command boundary now rejects them with
  `code: "unknown_option"` before any side effect, naming the options that verb
  accepts. Aliases, hyphenated names, and `--no-<flag>` are unaffected.

- Collaborative apps no longer show stale data as live when the connection dies
  quietly.

  A peer that stops answering without closing leaves the socket ESTABLISHED — no
  packets are lost, so nothing retransmits, so no close event ever arrives.
  Measured against a peer frozen mid-conversation, an unprobed connection stayed
  open indefinitely. That is a hung Durable Object, a broken relay, or a
  blackholed path; the browser's `offline` event fires for none of them, because
  the machine's own network is fine.

  Everything downstream already handled this correctly and was simply never
  called: `useRecordContext().status` flips to `'disconnected'`, every live query
  resets to loading while keeping its records on screen, and the socket
  reconnects with backoff. The client now probes a connection once it has gone
  quiet and closes it after 45s of silence, so those run when they should.

  The probe costs nothing on the server: `BaseRoom` already registers a
  `WebSocketRequestResponsePair('ping','pong')`, so the Cloudflare runtime
  answers it while the Durable Object stays hibernated. An app already receiving
  updates is never probed. Liveness is probe-based: a quiet socket sends a ping
  after 15 seconds and closes only when that outstanding probe receives no
  inbound answer for a further 30 seconds. A backgrounded timer's first resumed
  callback therefore probes instead of falsely disconnecting a healthy socket.
  If suspension occurs after a ping was sent, the first delayed callback also
  discards that pre-suspension judgment and sends a fresh probe before applying
  the normal deadline.

## 0.17.0

### Minor Changes

- **`deepspace deploy --claim-released` lets a platform admin take a name still inside its 30-day cooldown.** Undeploying releases a hostname into a hold reserved for its previous owner, and `released_by` records the app's **owner** — not whoever ran the undeploy. So an admin taking down an abandoned or abusive app could not then put anything on that name for a month: the reservation belongs to the absent owner, and the admin's own app matches neither the releasing-owner nor the releasing-app leg that normally allows a reclaim. The name was stranded by the mechanism meant to protect it.

  The flag is explicit rather than an implicit admin bypass. The override is absolute — it beats a release made seconds ago and permanently discards the reservation rather than pausing it — so a routine admin deploy must not be able to seize a held name by accident. This is the same reasoning that makes a rename require `--rename`. Non-admin accounts are refused with `admin_required`, and because the tier lookup fails closed, a billing outage refuses rather than grants.

  Two records are written, because neither side knows the whole story: the deploy worker logs the acting admin (it cannot name the displaced owner, since only released rows carry `released_by` and no by-host lookup returns them), and the registry logs the displaced owner and the app that lost the name at the moment the row is replaced.

- **Removed: GameRoom, document mode, and the identity-migration wire.** These
  landed in #240 and #241 without a changeset, so this declares them rather than
  letting a release drop public exports silently.

  Gone from the public surface:
  - `useGameRoom`, and the `GameRoom` durable object with `GameRoomConfig`,
    `GamePlayer`, `UseGameRoomResult`, `Player`, and `GameInput`. No in-repo app
    used it, and it failed the authorization, hibernation, and scheduling
    invariants every other room holds. Use `RecordRoom` for shared state.
  - `CANONICAL_APP_IDENTITY_MIGRATION_ID` and the `MSG.GAME_*` protocol
    constants, which had no producer or consumer once the room went.
  - The RecordRoom document-mode migrations, verified unused across every repo
    in the org before deletion.

  An app that imported any of these will fail to build. Nothing in the templates
  or the feature catalog referenced them.

### Patch Changes

- Fix a set of version-control lifecycle and honesty defects found by
  black-box agent live-testing of multi-checkout collaboration — cases where
  a verb prescribed recovery that deterministically failed, reported work it
  did not do, or handed out a command that could not run where it pointed.
  - **Recovery actions execute verbatim.** Every `action.argv` that re-invokes
    this CLI is pinned to the running interpreter and entry (resolved through
    the `node_modules/.bin` symlink) instead of the bare word `deepspace`,
    which is not on PATH in a linked worktree, a bare clone, or an `npx`
    invocation. One door (`executableAction`) applies it to refusal actions,
    success-path actions, the unknown-command suggestion, and `deploy`'s own
    exit envelope; consumers must not assume `argv[0] === 'deepspace'`.
  - **A checkout can follow its own advice.** `deepspace clone`, `workspace
new`, `workspace attach`, `workspace sync`, and `workspace land` fill
    whichever half of the checkout's repo-local git identity is missing from
    the session token — previously the `git pull` a divergence refusal handed
    back (and any first commit) died on `unable to auto-detect email address`
    in a container with no global git config, or with a half-configured one.
    The divergence recovery also pins `git pull --no-rebase` (a fresh clone
    has no reconcile config) and exits 2 from workspace publishes exactly as
    it does from `push`.
  - **A second checkout of a landed workspace is no longer a dead end.**
    `workspace drop` cleans up the stale local worktree and branch of a
    workspace another clone landed or dropped — proving publication against a
    freshly fetched trunk tip when the landed ref is gone — and reports
    whether the remote drop actually happened (`json.remoteDropped`) instead
    of claiming a fresh drop on a replay. `workspace status` states the right
    fact per state (landed/dropped → drop cleans up; behind → fast-forward;
    diverged → integrate first) instead of prescribing a `workspace sync` that
    would refuse, and `--json` gains `syncRelation` so machine callers see the
    same distinction. `workspace land` and `workspace sync` on a finished
    workspace report `workspace_not_active` (with the `workspace drop` cleanup
    action) ahead of a checkout mismatch whose attach advice could not
    succeed; drop's own unsynced refusal stops prescribing the publish path
    once the workspace is finished — nothing can publish those commits, and
    the message says so. The server returns `workspace_not_active` (over the
    generic `conflict`) for sync/land/drop against a finished workspace — a
    worker-side change that reaches existing CLIs on deploy; no released CLI
    branches on the old slug, and this CLI tolerates both.
  - **`workspace attach` is idempotent.** Attaching an already-attached
    workspace points at the existing worktree instead of refusing
    `branch_exists` — reporting the LOCAL tip and, when it differs from the
    published tip, the recovery that relation actually admits (`workspace
sync` when ahead; `git pull --no-rebase` first when behind or diverged,
    since sync would refuse) — and re-materializes a worktree that `git
worktree remove` or a failed cleanup deleted.
  - **Land refusals carry their resume action, and a recorded merge is never
    reported as a bare failure.** `merge_conflict`, `conflict_markers` (now
    naming the offending files), `validation_failed`, and
    `validation_mutated_tree` carry the exact re-run action; when the trunk
    push succeeded and only recording the land failed, `land_unrecorded`
    states that the merge IS on trunk and resumes by re-running instead of
    implying nothing happened. When a concurrent land or drop finished the
    workspace mid-merge, land answers `workspace_not_active` at exit 2 with
    `pushed: true` and the `workspace drop` cleanup action — the merge is on
    trunk, and re-running could never record it.
  - **`status` stops labeling a feature branch's sync line "Trunk".** A
    non-default branch renders as `Branch sync`, and `json.trunk` gains
    `branch`/`isTrunk` (`isTrunk: null` when the default branch is unknown —
    GitHub-owned source or an unborn cloud repo — never a guess), so
    `trunk.state: "in_sync"` on a feature branch can no longer read as "local
    trunk matches cloud trunk". `activity` (CLI and dashboard) stops printing
    a fabricated "(0 files vs base)" changed-file count on workspace syncs —
    the event never carried one.

- `deepspace workspace drop` and `land` no longer treat the generic `conflict`
  error as "already finished".

  The server refuses a finished workspace with `workspace_not_active`; `conflict`
  was the pre-rename slug, and the CLI accepted both. Platform workers deploy
  ahead of the CLI release, so nothing still answers with the old slug — and
  `conflict` remains live for workspace-id clashes, which were being re-read as
  "already finished" instead of surfacing. An id clash now raises immediately.

## 0.16.0

### Minor Changes

- **Storage is now a per-ACCOUNT total, and the schedule is much larger.** free 128 MiB → **1 GiB**, starter 512 MiB → **10 GiB**, premium 2 GiB → **30 GiB**, admin 10 GiB → **100 GiB**.

  The number was per app, which meant an owner at their cap could create another app and keep writing — so the figure on the billing page described nothing enforceable. It is now the total across every app an owner holds: admission sums the owner's apps rather than only the one being written to, and a listing reports that same account total, so the number a caller sees is the number they are held to. Prefixes are swept concurrently, so the cost is the slowest single app rather than the sum, and an owner with one app — the common case — pays exactly what they did before. If the owner's apps cannot be enumerated the write fails closed, for the same reason a failed limit lookup does: an allocation that cannot be measured must not be written against.

  **The repo store no longer rides the customer schedule.** Git packs, retained rollback bundles, and stored deploy assets are admitted against a flat 256 MiB per app, the same for every tier. They are platform bookkeeping, not something a customer buys, so the tier was never the right input — and tying them together meant every raise to the advertised number silently multiplied platform-side storage per app. It also put a **billing lookup on the path of every push, deploy, and rollback**, one that could degrade and refuse the write outright; that failure mode is gone with it. An app that cannot fit its source plus a few rollback bundles in 256 MiB has something in the wrong place: user uploads belong in the app-files allocation, which is what the account schedule sizes.

  The dashboard advertised 5 GB while the platform enforced 128 MiB — a 40× overstatement that survived for months because they were two numbers instead of one. The billing page now reads the enforced schedule directly and cannot claim capacity the platform will not honor. `ACCOUNT_STORAGE_LIMIT_BYTES`, `storageLimitForTier`, and `formatBytes` are exported from the browser entry for that reason; `APP_STORAGE_LIMIT_BYTES` is renamed to `ACCOUNT_STORAGE_LIMIT_BYTES`, since what it means changed.

  **An app still on a legacy name-shaped id can reach its own files again.** `/internal/files/*` shape-checked the caller's `x-app-id` against the public-id pattern — a pre-filter STRICTER than the registry action it feeds, which matches `app_id` OR `resource_id`. Apps registered before canonical ids resolve fine in the registry but never got the chance to ask, so their file storage answered 401 with no way out: they cannot redeploy either. It also caught any app in the window between migrating and its next deploy, whose worker still carries the old id in its `DEEPSPACE_APP_ID` binding. Authority is unchanged — the constant-time HMAC, then a registry lookup that fails closed for anything unregistered.

  **A long AI stream is no longer cut short mid-completion.** The proxy's streaming pump ran inside `ctx.waitUntil` while the client read the other side of a TransformStream, and the runtime cancels that work on its own budget — independent of the client's read loop. Long completions died mid-stream, and the failure was invisible from the app: a cleanly ended SSE with no terminal event and no error. The body now pipes through an identity transform that accumulates the billing transcript as the client pulls, so delivery and invocation lifetime are the same thing and the stream lives exactly as long as its reader. Settlement moves to `flush()`: a completed stream settles actual usage as before, while a client that disconnects mid-stream leaves the bounded worst-case pre-charge standing rather than collecting a refund for bytes it never read — and upstream teardown stops paying the provider for tokens nobody receives.

## 0.15.0

### Minor Changes

- **`deepspace app migrate` is removed**, replaced by `deepspace app update` (below). It existed for one historical cutover — moving an app from a name-shaped id to a canonical one. The platform migration endpoints were subsequently removed too; an unexpected legacy-id app now requires operator-owned recovery. Do not downgrade to run the old command.

  A file that no longer exists now answers `404`, not the app's HTML. Deploys configured the asset layer with `not_found_handling: "single-page-application"`, so it answered EVERY unmatched path with `index.html` at 200 — correct for a client route, wrong for a file. A deploy replaces the hashed build chunks, so a tab still holding the previous `index.html` requested one and got HTML where JavaScript belonged: the script tag parsed it, failed, and the page went white with no error in any log, monitor, or network panel. The same answer went to agents probing `/llms.txt` and `/.well-known/mcp`, telling them the app publishes a manifest it does not have.

  The asset layer cannot tell a route from a file. The app's worker can — it knows `/assets/*` is build output — so the decision moves there: `not_found_handling: "none"` makes the binding report a real miss, and the worker serves the shell for a route or 404s a file. This is what the scaffold's route handler was written for all along; the config had made every branch under its `status === 404` check unreachable, which is why the reservation shipped in 0.13.0 never worked.

  **That setting is now the app's to declare, and the platform honors it.** It was first shipped as a platform-wide override, on the reasoning that every deployed app's catch-all already branched on a 404. The branch did exist — but it asked the asset layer for `/index.html`, which redirects to `/`. Under the old setting that branch never ran, so nothing showed; under a forced one it ran on every client route and handed the browser a 307 off the URL it asked for. An app built from the published template lost every deep link. A deploy that declares nothing keeps exactly the behavior the platform used to force, so an un-upgraded CLI cannot be broken by this release.

  `deepspace app update` moves an existing app onto it, and replaces `deepspace migrate`. An app's worker is a copy its author owns, so a platform change that needs different app code reaches nobody without a command that carries those copies forward. It pins the SDK, applies the source edits that are deterministic, and for anything it cannot safely touch prints the file, the line, and the change required — output an agent can execute. Edits still land when such a change is outstanding, because withholding them would leave the app on the old behavior for the sake of an edit someone else has to make; what is withheld is the recorded-as-done stamp, so the next run looks again. A version gap too wide to carry in one step points at the upgrade guide rather than half-migrating.

  Verified on a real deployment, not in a mock, on both sides of the change: an unmigrated `create-deepspace@0.13.0` app deploys and still serves `/settings` at 200 with no redirect, and the same app after `deepspace app update` answers a missing hashed chunk with `404 application/json` (including with a browser's `Sec-Fetch-Dest: script`), 404s `/llms.txt`, still serves `/favicon.ico`, and still serves a deep link at 200 **on the URL that was asked for**. A tab that outlives a deploy also now reloads itself once on Vite's `vite:preloadError` rather than leaving a lazily-loaded route silently dead.

  An app's `compatibility_date` is honored instead of silently discarded. `wrangler.toml` declared one runtime and the deploy hardcoded another, so local dev and production could run different semantics with nothing reporting the divergence. The declared date is now used, floored at the platform minimum (an app may move forward onto semantics it has tested, never backward onto ones the platform no longer supports) and clamped if it is in the future. The date a release ran on is recorded in its bundle, so a rollback restores that runtime rather than today's. The navigation-routing flag is now stated explicitly in the upload rather than inherited from that date, so the routing contract cannot be silently undone the day the platform pin moves.

  Make `deploy` and `rollback` mean it when they say a release is live. The wait polled with `fetch`, which keeps one connection alive — so every poll re-interviewed the single edge machine that answered first, agreed with itself instantly, and printed `Deployed!` while a quarter of fresh connections still served the previous release for up to 95 seconds. Each probe now opens its own connection and the wait succeeds only after ten independent ones agree. What cannot be verified is said plainly instead of implied: `--json` carries `serving: "confirmed" | "unconfirmed" | "unverifiable"`, and the human output distinguishes "the edge is still rolling this release out" from "serving could not be verified from here". The old reachability probe is gone — it proved the app answered, never which release did.

  Also: `collaborators accept` now points at `clone`, the command that works when you have just been granted access and have no checkout (`pull` failed with `not_in_app_repo`); accepting an invite you already accepted reports that you are a member instead of sending you to ask the owner for another billed invite; `collaborators add --json` no longer prints the invite's `/join` token into terminals and CI logs; `collaborators invites` drops the `appName` field that echoed the app id under a name it did not have; a refused upload carries its numbers into `--json` (`usedBytes`, `limitBytes`) rather than leaving them in prose; and `app undeploy` refuses with `not_app_owner` like every other owner-only surface.

  Internally, the routing decisions these fixes depend on now live in one place (`shared/app-routing.ts`) that the deploy worker, the CLI and the scaffold all read, replacing two hand-maintained copies of the reserved-path list whose divergence nothing would have reported. The scaffold's TOML cannot import a constant, so a test pins it to the same values — that is what keeps `deepspace dev` routing like production. `docs/platform/app-platform-contract.md` states the rules this boundary follows, including why a fix moves the platform to match app code rather than the reverse.

## 0.14.0

### Minor Changes

- Enforce the per-tier storage quota on app files. An app's file allocation had per-file, per-part and per-request ceilings but no admission against the owner's plan, so a free-tier app could hold 202 MiB against a 128 MiB limit with every upload reporting success and no surface reporting usage. One per-tier table now serves both storage allocations (the repo store and app files), and the shared files handler admits every write: the single-request upload before the put, a chunked upload against its declared total at init, and again against the object R2 actually assembled at complete — an over-limit assembly is deleted rather than left in the allocation. An upsert is charged only for the bytes it adds. The owner's tier caps the allocation whoever writes, so an app writing at runtime and its owner's CLI meet the same limit; a billing lookup that fails refuses writes rather than admitting unmetered storage, and leaves reads working. Refusals answer `storage_quota_exceeded` with the used and limit byte counts and name the recovery, and `deepspace app files list` now prints storage used against the limit.
- `deepspace deploy` and `deepspace rollback` now wait for the release they just published, not merely for the app to answer. Every upload carries a synthetic `/.well-known/deepspace/release.json` asset naming its own version, injected by the platform at upload time — so this holds for every app already deployed, including rollbacks of bundles that predate the change, with no app code and no redeploy. Cloudflare serves assets atomically with the version, so the CLI polls that path until the edge returns the release it shipped; without a stamp (an older platform, or a resumed activation) it falls back to the previous reachability probe. "Deployed!" previously landed 30–60 seconds before the edge agreed, which made any deploy-then-assert script flaky by construction.

  Invites can now be accepted without the emailed link. `deepspace app collaborators invites` lists the invites waiting for your signed-in email and `deepspace app collaborators accept <app-id>` accepts one — the same authority the `/join` page enforces (the signed-in email must match the invited address), reachable from a terminal. Previously an invitee who had never signed in could reach a state with no way forward: signing in did not grant access, the CLI said it would, and only the emailed link could complete it. That CLI message now describes what actually happens.

## 0.13.0

### Minor Changes

- Raise the app-files ceiling to 1 GiB by giving uploads the same streaming
  discipline the deploy asset transport already has.

  **The 25 MiB per-file limit was never a product decision.** It was the size of
  one HTTP request leaking out as a rule about files: the handler read the whole
  body into a ~128 MiB isolate, so the body had to be small. Media above it had
  nowhere to live — deploy assets refuse it by design and named app files as its
  home, which app files then also refused.

  **App files now upload the way deploy assets do.** A file above the part size
  is uploaded through R2's native multipart API: `POST /api/files/multipart` →
  `PUT /api/files/multipart/part` × N → `POST /api/files/multipart/complete`,
  with `DELETE /api/files/multipart` abandoning one. Every part is piped into R2
  through a `FixedLengthStream` with a required `Content-Length`, so the worker
  holds no more than one chunk of one part and a truncated body fails the write
  instead of landing a corrupt object. An upload is therefore bounded by the size
  of one request, never by the size of the file. There is no second upload
  system: the same shared handler, the same validation, and both mounts — the
  app's `/api/files` and the owner's `/api/app-files/:appId`.

  **A request that declares no length is refused with 411.** `Number(null)` is
  `0`, so a chunked body would otherwise clear every size bound as "empty" and
  then be read unbounded — and R2 cannot size a write it has no length for. One
  helper asks that question for the control bodies and the part path alike.

  **Small files still take one round trip.** The single-request path is
  unchanged below the part size, and its behaviour on both mounts is covered by
  regression tests.

  **Limits now say which question they answer.** `MAX_APP_FILE_BYTES` is 1 GiB
  (the largest file, checked at init against the declared total and again at
  complete against what R2 assembled — an over-ceiling object is deleted, not
  kept). `MAX_UPLOAD_REQUEST_BYTES` is 25 MiB (the most one request body may
  carry). `UPLOAD_PART_BYTES` is 20 MiB — both the part size init advertises and
  the hard bound on a part, because `MAX_UPLOAD_PARTS` (52) is computed against
  it: admitting 25 MiB parts would have made the real in-flight bound 1300 MiB
  while the advertised ceiling stayed 1 GiB.

  **Both clients chunk automatically, with peak memory bounded by the part size
  rather than by the file** — roughly 40 MB for a file of any size. `deepspace
app files put` reports progress per part; `useR2Files().upload` takes an
  optional `onProgress`. Parts go sequentially, a retryable failure (429, 5xx, a
  dropped connection) is retried **once** with the range re-read so a transient
  on part 40 of 52 does not discard a gibibyte, and any other failure abandons
  the session — so a retry never leaves parts holding the app's quota.

  `uploadBase64` stays single-request, and its client-side budget is now derived
  from the ENCODED body (`MAX_BASE64_UPLOAD_BYTES`, ~18.75 MiB decoded). Measured
  against the decoded size it accepted payloads whose bodies were a third larger
  than the server would ever take — a check that green-lit uploads guaranteed to 413.

  **Failures are classified rather than relayed.** R2's multipart error codes
  become honest answers: an unknown or expired session is a 404 telling the
  caller to start a new upload, parts that cannot assemble are a 400 saying why,
  a missing `Content-Length` is a 411, and only genuine faults are 5xx. A stolen
  `uploadId` is inert — every call rebuilds the R2 key from the caller's own
  authenticated prefix, so a session id from another app names an upload that
  does not exist there.

### Patch Changes

- Fix a set of CLI honesty defects found by two independent agent-experience
  audits against 0.12.0 — cases where a command reported something the platform
  was not doing.

  Patch, not minor: every item is a bug fix. `dev start --host` is a new flag on
  an existing command and `dev start --json` now emits the readiness envelope it
  already advertised, so neither adds API surface a caller could not already ask
  for. Under this repo's 0.x policy that stays patch-appropriate.
  - **`status` no longer reports a live release for an undeployed app.** Liveness
    came from the append-only release log, which undeploy never touches, so
    `status` printed `Live release #4 · https://…` while the edge 404'd and
    `app list` said `undeployed`. Both commands now read one predicate over the
    registry row, and `app list` reports collaborated apps (with a ROLE column)
    instead of hiding the apps a collaborator can deploy but never discover.
  - **The scaffolder persists its git identity.** It committed with `git -c
user.name=… -c user.email=…` and wrote nothing to `.git/config`, so the next
    commit — the one `deploy` requires — died `unable to auto-detect email
address` in any container without global git config.
  - **`--help` is ANSI-free when stdout is not a terminal.** citty freezes its
    no-color decision at module load and only honors `NO_COLOR=1`, never
    consulting stdout; help now renders through one chokepoint that strips SGR
    escapes off a pipe and leaves a terminal coloured.
  - **`dev start --json` emits a real readiness envelope** the moment the port
    answers, instead of nothing until the server exits, and gains `--host` for
    binding a specific interface. Readiness and the port pre-check both probe by
    CONNECTING: a bind probe answers "can I bind this address", which on
    macOS/BSD reports 127.0.0.1 free while vite serves 0.0.0.0. A readiness
    timeout emits `{"ok":false,"code":"dev_server_not_ready"}` rather than
    nothing, so a caller blocking on that line cannot hang.
  - **Generated apps reserve the agent-protocol paths.** `/llms.txt`,
    `/llms-full.txt`, `/.well-known/mcp`, `/.well-known/mcp.json` and
    `/.well-known/mcp/*` fell through to the SPA shell, so a probe read the
    homepage as a published manifest. They are now in the deploy worker's
    `run_worker_first` baseline (the only list that reaches Cloudflare — the
    CLI's reserved list is a deny-list that strips them from the app's own
    config), and the app's static fallback withholds the SPA shell for them. A
    real `public/llms.txt` still serves; only the shell standing in for one is
    withheld.
  - **`rollback` waits for edge propagation** before claiming a URL is live,
    reusing deploy's wait — now one implementation instead of a private copy.
  - **Human output no longer prints raw user ids.** `whoami` drops the `UserID:`
    line, `releases` resolves actors to emails the way `activity` already did,
    and the on-behalf deploy notice states the attribution instead of an opaque
    id. All ids stay in `--json`.
  - **The oversize-push recipe works when executed verbatim.** `git reset --soft`
    leaves the file STAGED, so the documented re-commit re-added the same blob and
    the push failed identically; the recipe now includes `git restore --staged`,
    says to MOVE the file out of `public/` (`.gitignore` does not exclude it from
    the deploy bundle), and is covered by a test that runs the shipped sentence
    step by step against a real remote.
  - **Deploy validates asset sizes before it pushes.** The commit reached the
    cloud repo first, so the repo advanced onto a release the platform then
    refused; the refusal now names the file and its size in MiB rather than a
    SHA-256 and a raw byte count. Only the PER-FILE cap is checked locally, from
    a constant the deploy worker now imports rather than duplicates — the
    per-deploy total is env-configurable and the server dedupes by content hash
    before summing, so any local total would be a guess doing different
    arithmetic.
  - **`app files put` refuses active content.** `.svg`, `.html`, `.htm`, `.js`
    and `.mjs` were missing from the type map, uploaded as
    `application/octet-stream`, and were stored past the server's own 415 — then
    served un-renderable under a `✓`. `.xml` is deliberately left unmapped so
    sitemaps and RSS feeds keep working exactly as before.
  - **`app files rm` reports a missing key** instead of printing `✓ deleted` for
    a name that was never there. The HTTP contract is unchanged — DELETE stays
    idempotent and 200, now carrying `existed`, because deployed apps branch on
    `res.ok`; the refusal is the CLI's. The oversize code is `too_large` on both
    sides rather than `too_large` from the worker and `file_too_large` from the
    client for one condition.
  - **Ceilings appear in `--help`** for `deploy`, `push` and `app files put`,
    read from the constants rather than restated.
  - **The unknown-command suggester withholds the executable action when the
    guess is destructive** (`rm` → `app files rm`, `delete` → `secrets delete`).
    The suggestion still appears in prose; only the runnable `action` is dropped.
    A whole command passed as ONE quoted token (`deepspace "auth whoami"`, which
    a shell that does not word-split produces) is now recognised and reported as
    a quoting problem, instead of suggesting a command that printed identically
    to what was typed.
  - **The collaborator-invite failure says what actually failed** — email
    delivery, with the invite not created and the charge voided — instead of a
    bare "please try again" that loops forever on an undeliverable address.
  - **MCP discovery advertises every protocol version the handshake accepts.**
    The handshake itself was already spec-correct (a server MUST echo a supported
    version the client requested); the card advertising only the newest is what
    made the two look like they disagreed.

- Fix documentation sites built from MDX crashing on every client-side navigation. The article's imperative code-block pass reparented each compiled `pre`, which is invisible on the default runtime but detaches a React-owned node on the executable runtime, so the next route swap threw `NotFoundError: The node to be removed is not a child of this node` and tore the article out of the page. The prose subtree now names its single writer and the imperative passes cannot reach React-rendered nodes; MDX gets the same code-block and tab-group structure from React components instead. Also fixes the assistant chip clipping the site name, the search trigger rendering at the reading scale instead of the chrome scale, and the theme control buttons sitting edge to edge.

## 0.12.0

### Minor Changes

- Add `deepspace app files`, and make oversized pushes and uploads fail fast with
  advice that actually works.

  **`deepspace app files put|list|get|rm`** reaches the app's own R2 allocation
  from the command line, so images and media can be published without a deploy
  and without living in Git history. Keys are relative to the app; the platform
  owns the physical prefix and validates every key against it.

  **An oversized push now fails fast and correctly.** A push refused with HTTP
  413 is classified as `push_too_large` and names both ceilings (20 MiB per file,
  32 MiB of compressed history per push) plus any local file over the per-file
  cap. `deploy` renders a rejection with the same text `push` does, instead of a
  bare "resolve the rejection".

  **The oversize remediation was wrong and is fixed.** It advised `git rm
--cached` + `.gitignore` + re-commit, which provably does not work: the blob
  stays reachable from the earlier commit and the push is rejected identically.
  The advice now says to drop the file from the commits that carry it (or rewrite
  history if already pushed), states that untracking alone is insufficient, and
  points at `deepspace app files put` as media's real home. Both facts are
  covered by tests that run the recipes against a real repository.

  **No git call can hang the CLI any more.** `deepspace deploy` could sit
  silently for minutes on a push the server had already refused, because
  `spawnSync` had no timeout. Every git invocation is now bounded, and the
  deploy push-retry loop has a wall-clock budget rather than only an attempt
  count.

  **Oversized uploads report their size, not a JSON parse error.** An upload past
  the edge's request limit returns an HTML error page; the browser hook and the
  CLI both fed that to `JSON.parse` and surfaced `Unexpected token '<' … is not
valid JSON`. Both now read failures as text first, and the 25 MiB ceiling is
  enforced by the shared upload handler — so it binds hand-rolled requests too,
  not just SDK callers. `uploadBase64` is measured on decoded bytes.

  **The owner files endpoint takes human sessions only.** `APP_OWNER_JWT` (the
  ten-year token baked into every deployed app) and preview tokens carry the
  owner as `sub` on the same issuer and audience, so they verify. Accepting them
  would have let any app read and overwrite files in every other app its owner
  has; tokens carrying a `scope` claim are now refused there.

## 0.11.0

### Minor Changes

- Replace the base64 deploy asset transport with a content-addressed one. The CLI now hashes the build output locally, asks the platform which files it is missing, and streams only those into the app's release store; unchanged files are never re-uploaded, and no deploy ever serializes its assets into a JSON payload. This removes the "Worker exceeded memory limit" failure that surfaced as a misleading Cloudflare-incident 503 on asset-heavy deploys, and a deploy-service resource limit is now reported distinctly from a genuine Cloudflare API incident.

  **This release requires an updated deploy service and is required to deploy.** The old grouped-upload endpoints are gone: an older CLI is answered with a clear "update to deploy" instruction, and this CLI refuses to start against a deploy service that does not advertise the new transport. Releases recorded before the cutover can no longer be rolled back to directly — redeploy that commit instead.

## 0.10.3

### Patch Changes

- Documentation polish: Mintlify-parity UI pass (self-hosted fonts, type scale, sticky launcher, docked assistant, accessible syntax palette, heading-level search), navigation no longer fades over the assistant, MDX imports honor tsconfig path aliases, deploy quota errors name the apps holding slots, scaffolds install with the invoking package manager, and the retired community library publish command is removed.

## 0.10.2

### Patch Changes

- Restore the optional `documentation` feature removed by the 0.10.1 rollback, rebuilt on sound boundaries: compile app-owned Markdown/MDX and OpenAPI into a customizable documentation site at `/docs`, with SPA navigation, search, contextual copy/agent actions, a shared-agent assistant, MCP and Agent Skills discovery, same-release deployment, and explicit custom-domain root mounts.

  Also harden clean package execution, release version integrity, workspace-token verification, browser/Worker schema boundaries, and persisted test-account reconciliation.

## 0.10.1

### Patch Changes

- Withdraw the agent-native documentation release while its CLI packaging and
  workspace-token integration are rebuilt and verified end to end.

## 0.10.0

### Minor Changes

- Add repository-native public documentation: deterministic Markdown/MDX and
  OpenAPI builds, local search, SEO and LLM artifacts, a grounded read-only docs
  assistant profile, agent-friendly `deepspace docs` commands, same-release
  deployment and rollback, explicit docs route surfaces, and docs starters in new
  apps. Publish a stateless, read-only MCP search/read endpoint from the same
  compiled corpus and docs subdomain for external agents. Add a configurable,
  responsive native page-action menu for copying Markdown, viewing source,
  opening the shared docs assistant, and copying the MCP server URL. Consolidate
  app and docs assistants onto one capability-aware, versioned model catalog and
  one SDK agent runner, with provider provenance and build-time compatibility
  validation. Consolidate routing, contextual-action defaults, docs worker setup,
  and the scaffolded agent UI onto single SDK-owned authorities, while splitting
  the runtime, config, CLI, stylesheet, and MCP internals into focused modules.
  Derive docs-owned worker-first routes during deployment so app configuration
  stays minimal and raw Markdown remains directly browser-readable at the edge.
  Expose shared user-schema columns from the browser-safe package root so
  scaffolded schemas do not pull Worker-only modules into client bundles.
  Rank conversational docs questions with cached, proximity-aware lexical
  normalization so grounded commands remain discoverable without another search
  service or agent implementation.

## 0.9.3

### Patch Changes

- Prevent workspace cleanup from deleting unpublished or concurrently advanced commits.

## 0.9.2

### Patch Changes

- Restore traditional manual deployment for GitHub-authoritative apps: ordinary
  deploys now ship the local working tree, including uncommitted changes, without
  Git verification, commits, pushes, or recoverable commit lineage. Commit-first
  sync and workspace lineage remain exclusive to DeepSpace source.

  Track versioned app migrations in `deepspace.migrations.json` and carry that
  manifest in normal deploy bundles and release metadata. Migration completion is
  now independent of Git commit lineage, so the same `deepspace app migrate`
  workflow works for manual GitHub deploys and packaged DeepSpace-source deploys.
  Legacy identity orchestration now lives under the migration command/control
  plane: prepared journals can be canceled, committed cutovers recover forward,
  and ordinary deploy, rollback, ownership, source, and deployment-recording
  paths carry no migration-specific state hooks.

  Bind the bundled messaging schemas' owner fields to the authenticated caller,
  and avoid false-positive owner-field warnings for collections ordinary clients
  cannot create. New apps use Vitest 4 with a standalone unit-test configuration
  so Vite's Cloudflare Worker plugin cannot leak into the Node test runner, and
  include the current app-migration manifest.

## 0.9.1

### Patch Changes

- Keep `deepspace app migrate` as the permanent ordered app-upgrade runner and
  repair obsolete `x-app-name` platform identity wiring before a canonical app
  deployment, without changing retained `APP_NAME` data namespaces. Track
  source-only migration commits against live release lineage so both GitHub and
  DeepSpace apps are guided through the required deploy.

## 0.9.0

### Minor Changes

- Require canonical app ids at normal backend and runtime boundaries while retaining the owner-only `deepspace app migrate` workflow and permanent physical-resource continuity.
- Add first-class single-authority GitHub and DeepSpace source control, including
  manual GitHub verification, provider-aware deploys, and reversible branch/tag
  transfers through `deepspace app source`.
- Add the resumable `deepspace app migrate` workflow for GitHub-owned legacy
  apps. Migrations mint a canonical immutable app id while preserving existing
  Workers, Durable Objects, files, secrets, releases, billing history, routes,
  collaborators, and other physical resources in place.
  Dry-run returns an exact, non-mutating registry re-key inventory, and
  `--cancel` / `--rollback` provide GitHub-first recovery before any canonical
  deployment begins.

### Patch Changes

- Report GitHub-owned cloud Git operations as source-policy refusals instead of app-quota errors.
- Build every SDK entry from one pre-cleaned output directory so concurrent declaration generation cannot remove sibling entry artifacts.
- Install the AI SDK runtime and provider packages used by `deepspace/worker` as
  real dependencies. Apps that do not use the AI helpers no longer fail to bundle
  the Worker because optional provider peers are absent, and an app-owned AI SDK
  v4 install no longer prevents DeepSpace's v5 provider runtime from installing.
  Calls that consume `createDeepSpaceAI` models still use the documented v5 API.
- Keep managed workspace dependencies inside their own Git checkout and roll back a newly created worktree if its private ownership marker cannot be recorded.

## 0.8.2

### Patch Changes

- Publish the SDK after verifying its packed artifacts across the supported Node 22.15, 24, and 26 Linux runtimes.
- Install the AI SDK runtime and provider packages used by `deepspace/worker` as real dependencies, so apps can bundle the Worker without manually installing optional provider peers and an app-owned AI SDK v4 install no longer prevents DeepSpace's v5 provider runtime from installing. Calls that consume `createDeepSpaceAI` models still use the documented v5 API.

## 0.8.1

### Patch Changes

- Align the CLI's esbuild dependency with Vite 8 and pre-approve the required esbuild and workerd install scripts in generated npm 11 apps.
- Make Codex, Claude, and ordinary Git worktrees first-class. DeepSpace now validates Claude paths against Git metadata, isolates ports for every linked checkout, retains externally managed worktrees, creates managed worktrees outside the invoking client checkout without shared dependency links, refuses lineage-losing detached deploys, and scopes ephemeral credential helpers per worktree. Fresh scaffolds finish dependency installation before their initial commit, preserve existing agent metadata and launch configuration, and keep neutral agent instructions canonical.

## 0.8.0

### Minor Changes

- Git-native version control for DeepSpace apps.

  Every app now has a cloud git repo the CLI (and plain git) can talk to over the real Git smart-HTTP protocol, with auth injected automatically:
  - **Sync** — `deepspace clone <app>` materializes the repo; `deepspace push` / `deepspace pull` sync branches; a host-scoped credential helper (`deepspace git-credential`) makes bare `git push space` / `git fetch space` work from any terminal after first use. This removes the GitHub dependency for collaborator code sync.
  - **Versioned deploys** — `deepspace deploy` is commit-first: it auto-pushes the branch, refuses to ship a checkout that is stale or strictly behind the cloud trunk (`--ignore-stale` to override), and refuses a dirty worktree (`dirty_worktree`, exit 2) so every sourced release points at a commit the cloud repo holds. Commit the changes — to a workspace branch when it's WIP — or pass `--no-push` to deploy without version-control sync (the release then records no lineage). `deepspace releases` lists the append-only release ledger and `deepspace rollback` re-ships any prior release whose bundle is still retained.
  - **Workspaces** — the one unit of in-progress work. `deepspace workspace new/attach/sync/list/status/land/drop` gives each parallel agent a durable, named line of work (a hidden ref + task metadata) that survives any sandbox, is resumable from any machine (`attach`), and lands through an ordinary merge. Workspace refs are fast-forward-only, overlap warnings are computed from live peer tips, and land/drop clean up the local worktree by default (`--keep-worktree` opts out). WIP belongs in commits on the workspace branch; it becomes durable when synced and remains reachable through the land merge.
  - **Validate** — `workspace land --validate` runs the project's `validate` script against the merged tree and aborts the land (exit 2) if it fails.
  - **Activity** — `deepspace activity` is a stateless, cursored coordination feed (pushes, workspace lifecycle, releases) so an agent can answer "did trunk move / did a workspace land / did someone deploy" without cloning anything. Callers retain and resubmit cursors: one-shot reads default to cursor `0`, while follow mode defaults to the current tail. `activity --follow --json` emits NDJSON `ready`, `activity`, and retrying `transport` frames.
  - **Bounded storage** — each app has one fixed Git-plus-rollback budget by owner tier: test 0, free 128 MiB, starter 512 MiB, premium 2 GiB, and admin 10 GiB. Accounting covers active Git packs plus distinct retained release bundles. Pushes over the irreducible Git floor are refused; bundle admission evicts the oldest rollback payloads, and a durable purge queue retries R2 cleanup. If a concurrent post-deploy admission can no longer retain the new bundle, the live release is recorded with `bundleRetained: false` instead of re-deploying or discarding older rollback history.
  - **Screenshot boundary** — screenshot capture stays deliberately small and deprioritized. It enforces the configured DeepSpace host boundary on the submitted main-frame URL and every main-frame redirect; subresource policy remains the browser/network boundary's responsibility.

  The CLI surface is agent-first and static: session verbs live under `auth`, app lifecycle under `app`, local development under `dev start|kill`, tests under `test run|screenshot|accounts`, and direct integration calls under `integrations invoke`. There are no compatibility aliases or tombstones for the unshipped tree. `status` reports present-tense facts only. A command that knows one executable follow-up owns exactly one `action: { cwd, argv }`; human output renders the same value as `Next:`. Terminal commands and input-dependent decisions emit no filler action.

  Everything is designed for non-interactive use: commands support `--json`, mutations are idempotency-keyed, and failures carry a stable machine-readable `code` (for example `conflict`, `not_found`, `behind_trunk`, `stale_base`, and `no_releases`). A safe stop that still requires the command's executable local action exits 2 with `actionRequired: true`; failures without one deterministic action exit 1.

### Patch Changes

- Install Framer Motion only when adding the landing-page feature instead of including it in every new app.
- createDeepSpaceAuth: add optional `onUserCreated` observer hook, wired to better-auth's `databaseHooks.user.create.after`. Fires once per new user with the originating endpoint context (request headers/cookies when the signup came over HTTP, null for server-side creations); exceptions are caught and logged so a failing observer can never break signup.
- Windows support fixes. `deepspace create` now runs the scaffolder correctly (it exec's `npx.cmd` via cross-spawn instead of exiting 1 with no output) and reports a spawn failure instead of swallowing it. Scaffolded dependency installs are reliable and observable on Windows: the install runs in the foreground rather than a detached worker that the terminal's job object could kill mid-install, and the log-tail hint is PowerShell-aware (`Get-Content -Wait`) off Windows and `tail -f` elsewhere. CLI error paths (workspace/deploy/pull/push/clone and any escaped error) now stop the active progress spinner before exiting, so an expected error exits cleanly instead of aborting with a libuv assertion. Cross-platform path and process spawning throughout.

## 0.7.0

### Minor Changes

- Remove the legacy single-scope `RecordProvider` API (`roomId`, `schemas`, and
  `wsUrl`). `RecordProvider` now owns only shared auth and scope registration;
  every RecordRoom connection is declared with `RecordScope`. This removes a
  second, drifting WebSocket lifecycle and the silently ignored `schemas` prop.

- Client-side error reporting (opt-in) for `deepspace logs`. Browser JS errors never invoke the Worker, so they never reached Workers Logs. New `installClientErrorReporter()` (client) hooks `window` 'error'/'unhandledrejection' and forwards each to the app's own Worker via `registerClientErrorRoute(app)` (`POST /_deepspace/client-errors`), which logs them so they appear in `deepspace logs` and the dashboard tagged `CLIENT`. Also exports `reportClientError()` for React error boundaries. Off by default (no starter wiring); anonymous ingestion is size-capped, deduped, and throttled, and — because the route runs in the tenant's own Worker — a browser can only ever write to its own app's log stream.

  Also exports the `deepspace logs` wire DTO as a single source of truth (`AppLogEvent`, `AppLogsResponse`, `LogLevel`, `LOG_LEVELS`, `APP_LOG_EVENT_KEYS`) from both `deepspace` and `deepspace/worker`, so the CLI, dashboard, and platform reader share one definition instead of hand-mirrored copies. The client-error module's public surface is limited to the user-facing entry points — `installClientErrorReporter` / `reportClientError` (from `deepspace`) and `registerClientErrorRoute` / `handleClientErrorReport` / `CLIENT_LOG_MARKER` (from `deepspace/worker`), plus the `ClientErrorReport` type; the wire-protocol internals are no longer exported. (Those internals were only ever exported by this same, still-unreleased feature, so no released consumer is affected — this stays a `minor`.)

- New `deepspace logs` command: read a deployed app's production logs (console output, request summaries, exceptions with stacks) from Workers Logs — no Cloudflare dashboard needed. Defaults to the last 15 minutes; `--follow` tails by polling (~3s), `--since/--level/--search/--limit` narrow the window, `--json` emits NDJSON for agents. Logs appear within ~1 minute of a request and are retained for 7 days.
- Rework the scaffolder around a clean starter and a template system.
  - The starter template is rebuilt on a Base UI-backed primitive kit (Dialog/Modal, Select, DropdownMenu, Popover, Tooltip, Tabs, and form controls) with a minimal, unopinionated shell, so scaffolded apps start from a neutral base and design their own look.
  - `npx create-deepspace` now assembles apps from a shared base plus per-template overlays. Choose a template with `--template <name>` (or `-i` for an interactive picker); `starter` remains the default.
  - New `copilot` template: a three-panel shell (collapsible sidebar, a main content panel, and an AI chat dock) with light and dark themes.

## 0.6.2

### Patch Changes

- RecordRoom now gates its HTTP debug API (`/api/debug/*`) behind `ALLOW_DEBUG_ROUTES` at the Durable Object's own ingress, matching the app-worker proxy gate. Enforcement lives at the one place every caller funnels through, so it can no longer be bypassed by a caller that forgets to gate. The platform's shared-data rooms hard-disable the debug API entirely. No change for apps that already gate via the proxy.
- Refresh the AI chat model lineup to the current generation. ChatPanel's default picker and the scaffolded starter's `ALLOWED_MODELS` now offer Claude Sonnet 5 (new default), Claude Opus 4.8, Claude Haiku 4.5, and the GPT-5.6 family (Sol / Terra / Luna) alongside GPT-OSS 120B; the retired-generation entries (Sonnet 4.6, Opus 4.7, the GPT-5.4 picker rows) are dropped from the picker, while their ids stay server-allowlisted. The scaffolded chat route now sends `reasoningEffort: 'none'` for OpenAI models — GPT-5.6 on /v1/chat/completions rejects function tools otherwise ("Function tools with reasoning_effort are not supported"). Apps scaffolded before this release that upgrade `deepspace` must add the new model ids to their `ALLOWED_MODELS` in `src/ai/chat-routes.ts` AND add the same `providerOptions: { openai: { reasoningEffort: 'none' } }` to their `streamText` call for OpenAI models (or pass their own `models` prop to `ChatPanel`) — otherwise the picker's new ids are rejected with a 400 by design, and GPT-5.6 turns with tools error.
- Add `BaseRoom.disconnectAllSockets({ code?, reason? })` and a built-in internal
  `POST /internal/disconnect-sockets` endpoint (every room type, `RecordRoom`
  included). Use it after an out-of-band, server-side write (admin import,
  migration script, cron, server action) to close every live WebSocket (default
  close 1012 / `state-refresh`) so clients reconnect and fully resync — no more
  stale editors autosaving over server-side writes. Internal-only: reachable via
  DO stub fetch from the app worker, same trust model as `/api/tools/execute`.
  The client already reconnects and re-subscribes on any close, so `useQuery`
  consumers get fresh data automatically.
- Add `deepspace usage` — credit balance, quota headroom (per-bucket breakdown with renewal/expiry dates), and per-integration spend for the last 30 days, from the platform's billing ledger. `--json` emits the raw summary for scripts and agents. Previously the only balance surface was the web dashboard, which agents driving `deepspace invoke` can't read.

## 0.6.1

### Patch Changes

- Make silent failures visible. `RecordProvider` now accepts an `onWriteError` prop (`(error: WriteError) => void`, where `WriteError` is `{ kind: 'permission' | 'validation', title, detail }`) — previously the friendly-error pipeline (server rejection → `parseServerError` → callback) was unreachable from the public API, so a denied or invalid optimistic write looked like a success with no signal anywhere. Unhandled rejections fall back to a loud `console.error` explaining how to wire real UI (note: this fires in production too — existing apps that never wired a handler will start logging rejected writes to the console; each unique error logs once, repeats are suppressed), and the starter template routes `onWriteError` to its toast system out of the box (permission → warning toast, validation → error toast). On localhost, a signed-out `RecordProvider` without `allowAnonymous` renders a visible diagnostic instead of a blank page (production still renders nothing), and passing `schemas` alongside `roomId` (where it's ignored) warns once; both diagnostics can be forced on or off via `globalThis.DEEPSPACE_DEV = true | false` (LAN/tunnel previews, consumer test suites). `deepspace dev` and `deepspace deploy` now run schema lint up front and print findings (e.g. a `visibilityField` no role enforces) in the terminal, capped at 5 with an overflow count — previously these only appeared in the worker console after a client connected.

## 0.6.0

### Minor Changes

- `deepspace collaborators add <email>` can now invite someone who isn't a DeepSpace user yet: it sends them an email invitation (billed to the app owner) and they become a collaborator when they sign in and accept it. The new `deepspace collaborators cancel <email>` rescinds a pending invite, and `collaborators list` now shows outstanding invites alongside active collaborators.

### Patch Changes

- `deepspace deploy` on a repo without `DEEPSPACE_APP_ID` no longer silently mints a fresh id destined for a route-claim collision when the name belongs to an existing app. Adoption now also recognizes legacy name-as-id apps the caller deploys on-behalf (collaborator or admin): adopting an app you own stays automatic; adopting one you _don't_ own asks for confirmation (or `--adopt` for non-interactive runs); a name owned by an app you can't deploy fails up front with the real reason.

## 0.5.7

### Patch Changes

- 7301e30: Relicense to Apache-2.0 (from the next release onward), add LICENSE files, repository/homepage/bugs metadata, alpha notices, and a README for create-deepspace. Source is now published to the public mirror repo at https://github.com/deepdotspace/deepspace on every release.
