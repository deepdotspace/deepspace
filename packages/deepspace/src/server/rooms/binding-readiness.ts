import type { Hono } from 'hono'
import { BINDING_READINESS_PATH } from '../../shared/app-routing'

const OPERATION_HEADER = 'X-DeepSpace-Release-Operation'
const NO_STORE = { 'Cache-Control': 'no-store' }

interface ReleaseEnv {
  DEEPSPACE_RELEASE_OPERATION_ID?: string
}

const ACTIONS = ['read', 'write', 'connect', 'tool', 'probe'] as const
type BindingAction = (typeof ACTIONS)[number]

function failureKind(error: unknown) {
  try {
    if (error instanceof Error && error.message === 'Worker not found.') return 'worker_not_found'
    if (error instanceof Error && error.message === 'Durable Object Namespace was deleted')
      return 'namespace_deleted'
  } catch {
    // A thrown value can have getters.
  }
  return 'exception'
}

function diagnostic(env: ReleaseEnv, binding: string, action: BindingAction, request?: Request) {
  const started = Date.now()
  return (failure: string, httpStatus?: number) => {
    try {
      const colo = request?.cf?.colo
      const operation = env.DEEPSPACE_RELEASE_OPERATION_ID
      // Never serialize exceptions, caller data, paths, arguments or bodies.
      const evidence = {
        binding:
          typeof binding === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_-]{0,255}$/.test(binding)
            ? binding
            : 'unknown',
        operation:
          typeof operation === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(operation)
            ? operation
            : null,
        action: ACTIONS.includes(action) ? action : 'unknown',
        failure,
        httpStatus,
        elapsedMs: Math.max(0, Date.now() - started),
        location: typeof colo === 'string' && /^[A-Z]{3}$/.test(colo) ? colo : undefined,
      }
      console.warn(
        `[binding-${action === 'probe' ? 'readiness' : 'operation'}] ${JSON.stringify(evidence)}`,
      )
    } catch {
      // Diagnostics must never mask the call's original outcome.
    }
  }
}

/** Wrap one call, including namespace lookup. The binding and action must be
 * app constants. Never retries, consumes the response or changes an exception. */
export async function observeBinding<T>(
  env: ReleaseEnv & { DEEPSPACE_APP_ID: string },
  options: { binding: string; action: Exclude<BindingAction, 'probe'>; request?: Request },
  run: () => Promise<T>,
): Promise<T> {
  const { binding, action, request } = options
  const report = diagnostic(env, binding, action, request)
  let result: T
  try {
    result = await run()
  } catch (error) {
    report(failureKind(error))
    throw error
  }
  try {
    if (result instanceof Response) {
      const status = result.status
      if (Number.isInteger(status) && status >= 500 && status < 600) report('http_error', status)
    }
  } catch {
    // A custom response can have fallible getters.
  }
  return result
}

/** Return from a custom DO's GET /internal/readiness after initialization. */
export function bindingReadinessResponse(env: ReleaseEnv): Response {
  const operation = env.DEEPSPACE_RELEASE_OPERATION_ID
  return operation
    ? new Response(null, { status: 204, headers: { [OPERATION_HEADER]: operation } })
    : new Response(null, { status: 503 })
}

/**
 * Opt a fixed set of custom namespaces into public, read-only deploy probes.
 * Only the synthetic object is reachable. Never forward caller headers, paths,
 * object names, or the object's response body.
 */
export function registerBindingReadiness<
  Name extends string,
  Env extends ReleaseEnv & { DEEPSPACE_APP_ID: string } & Record<Name, DurableObjectNamespace>,
>(app: Hono<{ Bindings: Env }>, bindings: readonly Name[]): void {
  app.get(`${BINDING_READINESS_PATH}/:binding`, async (c) => {
    const requested = c.req.param('binding')
    const binding = bindings.find((name) => name === requested)
    if (!binding) return new Response(null, { status: 404, headers: NO_STORE })
    const operation = c.env.DEEPSPACE_RELEASE_OPERATION_ID
    const report = diagnostic(c.env, binding, 'probe', c.req.raw)
    if (operation) {
      try {
        const namespace = c.env[binding]
        const stub = namespace.get(namespace.idFromName('deepspace:readiness'))
        const response = await stub.fetch('https://internal/internal/readiness')
        if (response.status === 204 && response.headers.get(OPERATION_HEADER) === operation) {
          return Response.json(
            { ok: true, appId: c.env.DEEPSPACE_APP_ID, binding, operation },
            { headers: NO_STORE },
          )
        }
        report(
          response.status === 204 ? 'release_mismatch' : 'unexpected_response',
          response.status,
        )
        await response.body?.cancel().catch(() => {})
      } catch (error) {
        report(failureKind(error))
      }
    } else report('missing_operation')
    return new Response(null, { status: 503, headers: NO_STORE })
  })
}
