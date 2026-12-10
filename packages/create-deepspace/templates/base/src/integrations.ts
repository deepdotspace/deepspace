/**
 * Integration Billing Config
 *
 * Configure who pays for each integration's API calls.
 *
 * - 'developer': The app owner pays (default).
 * - 'user': The calling user pays.
 *
 * Every integration requires a signed-in caller. Set `anonymous: true` on a
 * 'developer' integration to let signed-out visitors call it too — the owner
 * then pays for anyone who can reach the app.
 *
 * Only integrations listed here can be called from the browser
 * (`integration.post(...)`); others answer 404. Server code is not limited by
 * this list: an action's `tools.integration(...)` bills by the entry here
 * (unlisted ones bill the owner), and cron always bills the owner.
 * A `'*'` entry applies to every unlisted integration, e.g.
 * `'*': { billing: 'user' }`.
 *
 * IMPORTANT: any integration that acts on a connected account (Google,
 * Composio tool runs) must be 'user': it runs as the signed-in caller, on
 * their own account. With 'developer' (or a developer `'*'` entry) the
 * app's token would be sent, and the platform refuses it for these. Server
 * code that acts for a user in the background (e.g. a cron job) uses
 * `callComposio(env, ..., { asUser })` from 'deepspace/worker' instead.
 */

export const integrations: Record<
  string,
  { billing: 'developer' | 'user'; anonymous?: boolean }
> = {
  google: { billing: 'user' },
  composio: { billing: 'user' },
  // openai: { billing: 'developer', anonymous: true },
}
