/** Wire-size limits shared by the app Worker and the stateless CLI bridge. */

/** Compact model and admin transport. Native app HTTP has its own budget. */
export const AGENT_TOOL_REQUEST_BODY_CAP = 64 * 1024

/** Maximum JSON response accepted or emitted by the discovery bridge. */
export const AGENT_TOOL_RESPONSE_BODY_CAP = 1024 * 1024

// Keep the complete response, including {"ok":true,"result":...}, readable by
// existing CLI versions. Extra capacity requires explicit file output.
const envelope = '{"ok":true,"result":}'.length
export const AGENT_HTTP_LIMITS = {
  requestBytes: 1024 * 1024,
  resultBytes: AGENT_TOOL_RESPONSE_BODY_CAP - envelope,
}
export const AGENT_FILE_LIMITS = {
  requestBytes: 4 * 1024 * 1024,
  resultBytes: 4 * 1024 * 1024 - envelope,
  chunkBytes: 512 * 1024,
  retentionSeconds: 600,
}
export const AGENT_FILE_RESPONSE_BYTES = AGENT_FILE_LIMITS.resultBytes + envelope

/** Limits count UTF-8 bytes of serialized JSON, including the request envelope. */
export interface AgentToolDiscovery {
  limits: { requestBytes: number; resultBytes: number }
  files?: typeof AGENT_FILE_LIMITS
  transports: { http: true; mcp: true; browser?: boolean; inApp?: boolean }
}
