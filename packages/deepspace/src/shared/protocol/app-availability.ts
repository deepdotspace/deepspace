/**
 * Wire contract between the dispatcher and the SDK's sockets when an app
 * cannot be reached: paused for billing, or not deployed
 * (docs/platform/app-pausing.md, "What open clients do").
 *
 * A browser cannot read the status of a refused WebSocket upgrade, so an
 * HTTP 503 or 404 tells an open tab nothing. These travel over an accepted
 * socket instead, which a client can read.
 */

/** Query parameter an SDK socket sends (value `1`) to be held, not refused,
 *  while its app is paused. Sockets without it get the plain HTTP answer. */
export const APP_WAIT_PARAM = 'ds_wait'

/** `type` of the one frame a held socket receives: the app is paused. */
export const APP_PAUSED_TYPE = 'app_paused'

/** The held socket's frame, as sent. */
export const APP_PAUSED_FRAME = JSON.stringify({ type: APP_PAUSED_TYPE })

/** Close code on a held socket once the app runs again: reconnect now.
 *  4000–4999 are reserved for applications (RFC 6455 §7.4.2), so an app may
 *  send these codes too: the SDK trusts this one only on a held socket. */
export const CLOSE_APP_RESUMED = 4100
export const CLOSE_APP_RESUMED_REASON = 'app_resumed'

/** Close code when no app is deployed at the host: stop reconnecting. The
 *  SDK trusts it on a held socket, or with this reason. */
export const CLOSE_APP_NOT_FOUND = 4404
export const CLOSE_APP_NOT_FOUND_REASON = 'app_not_found'
