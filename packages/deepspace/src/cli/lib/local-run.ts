import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { DEPLOY_URL } from '../env'
import { findAppDir, findChildApps } from './app-context'
import { registerForLocalRun } from './app-registration'
import { parseWranglerEnvArg } from './app-target'
import { Refusal, isNetworkFailure } from './cli-errors'
import { writeDevVars } from './dev-vars'
import { refreshSecretsCache, resolveSecretsConfigName } from './secrets'
import { devVarsPathFor } from './wrangler-env'

export const LOCAL_RUN_ARGS = {
  env: {
    type: 'string',
    alias: 'e',
    description:
      'wrangler.toml [env.<name>] block to run (e.g. --env staging). ' +
      "Applies the env's overrides at build time.",
    required: false,
  },
  'secrets-config': {
    type: 'string',
    description:
      'App secrets config to materialize (default: the --env name, or "prd"). ' +
      'Use this when the service plane and Wrangler app slot are intentionally different.',
    required: false,
  },
} as const

export interface DevSelection {
  secretsConfig: string
  wranglerEnv?: string
}

function noAppDirRefusal(start: string): Refusal {
  const children = findChildApps(start)
  const lines = [`No wrangler.toml found at or above ${start}.`]
  if (children.length > 0) {
    lines.push('Did you mean to run inside one of these app directories?')
    for (const c of children) lines.push(`  cd ${c}`)
  } else {
    lines.push('Run from a DeepSpace app directory (one containing wrangler.toml).')
  }
  return new Refusal(lines.join('\n'), 'not_in_app_repo')
}

export function localRunTarget(args: Record<string, unknown>, dir = '.') {
  const { wranglerEnv, error } = parseWranglerEnvArg(args.env)
  if (error) throw new Refusal(error, 'invalid_env')
  const secretsConfig = resolveSecretsConfigName(args['secrets-config'], wranglerEnv)
  const start = resolve(dir)
  const appDir = findAppDir(start)
  if (!appDir) throw noAppDirRefusal(start)
  return { appDir, wranglerEnv, secretsConfig }
}

/** Keep the secrets cache and the local identity tokens on the same app and config. */
export async function prepareLocalRun(
  { appDir, wranglerEnv, secretsConfig }: DevSelection & { appDir: string },
  token: string,
  ownerId: string,
  mode: 'dev' | 'test',
  say: (line: string) => void,
): Promise<void> {
  const appId = await registerForLocalRun(appDir, token, wranglerEnv)
  let generatedSecretsCache: string | undefined
  if (appId) {
    try {
      const refreshed = await refreshSecretsCache(
        DEPLOY_URL,
        token,
        appId,
        wranglerEnv,
        secretsConfig,
      )
      generatedSecretsCache = refreshed.rendered
      if (refreshed.summary) say(refreshed.summary)
    } catch (err) {
      // Only dev may reuse a matching .dev.vars during an outage. Its caller
      // checks which app and config wrote that file before starting offline.
      if (mode === 'dev' && isNetworkFailure(err) && existsSync(devVarsPathFor(appDir))) throw err
      throw new Refusal(
        `Failed to refresh app secrets: ${err instanceof Error ? err.message : String(err)}`,
        'secrets_refresh_failed',
      )
    }
  }
  // Without an id, writeDevVars owns the env-aware app init refusal.
  await writeDevVars(appDir, ownerId, token, wranglerEnv, {
    appId: appId ?? undefined,
    generatedSecretsCache,
  })
}
