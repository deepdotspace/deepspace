import type { Hono } from 'hono'
import { BINDING_READINESS_PATH } from '../../shared/app-routing'

const OPERATION_HEADER = 'X-DeepSpace-Release-Operation'
const NO_STORE = { 'Cache-Control': 'no-store' }

interface ReleaseEnv {
  DEEPSPACE_RELEASE_OPERATION_ID?: string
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
        await response.body?.cancel()
      } catch (error) {
        // Keep arbitrary errors and application data out of a public route.
        // Record only the deployment identity and a fixed failure category.
        const failure = error instanceof Error && error.message === 'Worker not found.'
          ? 'worker_not_found'
          : 'probe_failed'
        console.warn('[binding-readiness]', { binding, operation, failure })
      }
    }
    return new Response(null, { status: 503, headers: NO_STORE })
  })
}
