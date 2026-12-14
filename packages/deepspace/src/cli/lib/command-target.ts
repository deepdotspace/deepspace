import { hasWranglerConfig, readAppIdVar, readWranglerConfig } from './wrangler-env'
import { wranglerEnvArgs } from './cli-format'
import { InputError } from './cli-errors'
import { readAppId } from './app-identity'
import type { CliAction } from './output'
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
  return { token, appId, wranglerEnv: target.wranglerEnv } as const
}

export async function commandTarget(
  app: unknown,
  options: AppTargetOptions & { deployUrl?: string } = {},
) {
  return authenticateTarget(prepareAppTarget(app, options), options.deployUrl)
}

/** Destructive owner operations use an explicit selector or this exact
 * directory. Never walk up to an enclosing app for an implicit takedown. */
export async function ownerTarget(name: unknown, env: unknown) {
  const cwd = process.cwd()
  const appDir = hasWranglerConfig(cwd) ? cwd : null
  const target = prepareAppTarget(name, { appDir, wranglerEnv: env })
  const { wranglerEnv } = target
  const local = 'appId' in target && appDir ? readWranglerConfig(appDir) : undefined
  if (local && 'appId' in target && readAppIdVar(local, wranglerEnv) !== target.appId) {
    throw new InputError(
      'The selected app changed. Review wrangler.toml and retry.',
      'config_changed',
    )
  }
  const label =
    'selector' in target
      ? target.selector
      : wranglerEnv
        ? local?.env?.[wranglerEnv]?.name
        : local?.name
  const resolved = await authenticateTarget(target)
  return {
    ...resolved,
    label: label && label !== resolved.appId ? `${label} (${resolved.appId})` : resolved.appId,
    appDir: local ? appDir : null,
  } as const
}

/** An explicit remote selector alone proves nothing about the checkout.
 * Never turn a successful operation into a failure if the config has moved. */
export function localDeployAction(
  appDir: string | null,
  appId: string,
  wranglerEnv?: string,
): CliAction | undefined {
  if (!appDir) return
  try {
    if (readAppId(appDir, wranglerEnv) !== appId) return
  } catch {
    return
  }
  return {
    cwd: appDir,
    argv: ['deepspace', 'deploy', ...wranglerEnvArgs(wranglerEnv)],
  }
}
