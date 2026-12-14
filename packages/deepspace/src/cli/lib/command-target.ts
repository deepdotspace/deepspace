import { ensureToken } from '../auth'
import { DEPLOY_URL } from '../env'
import {
  prepareAppTarget,
  resolveAppTarget,
  type AppTarget,
  type AppTargetOptions,
} from './app-target'

export const APP_OPTION = {
  type: 'string',
  description:
    'App id or subdomain name (default: DEEPSPACE_APP_ID from the nearest wrangler.toml)',
  required: false,
} as const

export const APP_ARG = { ...APP_OPTION, alias: 'a' } as const

export const ENV_ARG = {
  type: 'string',
  alias: 'e',
  description: "wrangler.toml [env.<name>] slot — selects that environment's app id",
  required: false,
} as const

/** Commands with additional local checks can prepare the target before authenticating. */
export async function authenticateTarget(target: AppTarget, deployUrl = DEPLOY_URL) {
  const token = await ensureToken()
  const appId = await resolveAppTarget(deployUrl, token, target)
  return { token, appId, wranglerEnv: target.wranglerEnv }
}

export async function commandTarget(
  app: unknown,
  options: AppTargetOptions & { deployUrl?: string } = {},
) {
  return authenticateTarget(prepareAppTarget(app, options), options.deployUrl)
}
