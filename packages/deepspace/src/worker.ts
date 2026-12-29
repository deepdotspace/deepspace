/**
 * deepspace/worker — DeepSpace Worker SDK
 *
 * Everything for Cloudflare Workers: RecordRoom, schemas, auth verification.
 *
 * import { RecordRoom, verifyJwt, CHANNELS_SCHEMA } from 'deepspace/worker'
 */
export * from './server/rooms'
export * from './server/schemas'
export * from './shared/protocol'
export * from './shared/ai-models'
export * from './shared/app-routing'
// Platform transport for deploy-worker routes that outlast a client's wait; not an app API.
export { HEARTBEAT_HEADER, heartbeatResponse } from './shared/heartbeat-response'
export * from './shared/platform-proxy'
export * from './shared/sandbox'
export { authenticatedRoomRequest } from './shared/room-identity-headers'
export { accountRoomId } from './shared/account-room'
export { lookupOwn, SAFE_PATH_SEGMENT } from './shared/lookup-own'
export {
  accountStores,
  registerAccountStoreRoute,
  type AccountStores,
  type AccountStoreEnv,
  type AccountStoreRouteEnv,
} from './server/account-stores'
export * from './server/utils'
export {
  registerDeepSpaceDocumentation,
  type DeepSpaceDocumentationRouteEnv,
  type DeepSpaceDocumentationRouteOptions,
} from './documentation/worker/routes'
export * from './server/auth'
export { SYSTEM_COLLECTIONS } from './server/handlers/yjs'
export { AGENT_HTTP_LIMITS, AGENT_FILE_LIMITS } from './shared/agent-tool-protocol'
export {
  registerAgentToolRoutes,
  registerAgentToolTransports,
  AgentToolError,
  type AgentToolTransportOptions,
  createUserToolExecutor,
  AGENT_TOOL_REQUEST_BODY_CAP,
  AGENT_TOOL_RESPONSE_BODY_CAP,
  type AgentToolAccessResult,
  type AgentToolContext,
  type AgentToolRouteEnv,
  type AgentToolRouteOptions,
  type UserToolExecutor,
  type UserToolExecutorEnv,
} from './server/agent-tools'
export {
  normalizeAgentTargetOrigin,
  PRODUCTION_OFFICIAL_AGENT_ORIGINS,
  type AgentTargetPolicy,
} from './server/agent-target'
export { SESSION_COOKIE } from './shared/auth-session'
export {
  nativeAuthStart,
  nativeAuthCallback,
  nativeAuthExchange,
  nativeAuthToken,
  nativeAuthMe,
  nativeAuthSignOut,
} from './server/expo-auth'
export type { ExpoAuthBridgeOptions, ExpoAuthWorkerEnv } from './server/expo-auth'
export { socialSignInStart, socialSignInComplete } from './server/social-sign-in'
export type { SocialSignInCompleteOptions } from './server/social-sign-in'
export { SIGN_IN_RETURN_COOKIE, signInReturnPath } from './shared/sign-in-return'
// Shared platform-error contract used by scaffolded server integrations.
// Keep server actions on the same human `error` / machine `code` shape as
// the browser integration client instead of maintaining a second decoder.
export { normalizeApiError } from './shared/api-error'
export type { ApiErrorIssue, NormalizedApiError } from './shared/api-error'
export { isLiveSqlResult, LIVE_SQL_PRECISION_WARNING } from './shared/live-sql'
export { BodyTooLargeError, readBoundedBodyText } from './shared/bounded-body'
// `deepspace logs` wire DTO — the single source of truth shared with the CLI,
// the dashboard, and the platform telemetry reader (deploy-worker).
export * from './shared/log-events'
// The one `app.onError` for Hono workers (template and platform alike).
export { workerErrorHandler } from './server/worker-error'
// Not routed through the files handler's re-export like the app-files limits:
// this one bounds the REPO store, a different allocation with a different
// writer (platform/deploy-worker/src/vc/storage-quota.ts).
export { parseByteRange, REPO_STORE_LIMIT_BYTES } from './shared/app-files'

// The same standard project config and raw artifact preparation serve CLI and hosted builds.
export {
  projectConfig,
  projectPath,
  identifyProject,
  rawProjectConfig,
  prepareRawProject,
  projectArtifactForm,
} from './shared/project-build'
export type { ProjectArtifact } from './shared/project-build'

export {
  agentCredentialFromEntropy,
  normalizeAgentCredential,
  agentCredentialBearer,
  AGENT_CREDENTIAL_INSTRUCTIONS,
} from './shared/agent-credential'
