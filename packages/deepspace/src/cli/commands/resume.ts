/**
 * deepspace app resume [app]
 *
 * Brings back an app the platform paused because its owner's account owed
 * credits. The deploy worker re-activates the release that was live before
 * the pause: no rebuild, and the live secrets are kept. Only the owner (or a
 * platform admin) may resume, and only once the account owes nothing.
 *
 * Defined with the command runtime (lib/command.ts): `--json`, the envelope,
 * the slug, and the exit codes come from there, not from this file.
 */

import * as p from '@clack/prompts'
import { ensureToken } from '../auth'
import { DEPLOY_URL } from '../env'
import { apiFetch, ApiError } from '../lib/api'
import { assertAppTargetResolvable, resolveAppTarget } from '../lib/app-target'
import { defineDeepspaceCommand, Refusal } from '../lib/command'
import { createSpinner } from '../lib/spinner'

type ResumeResponse = {
  success?: boolean
  resumed?: boolean
  releaseId?: string
  url?: string | null
}

export default defineDeepspaceCommand({
  meta: {
    name: 'resume',
    description: 'Resume an app paused while your account owed credits',
  },
  args: {
    app: {
      type: 'positional',
      description: 'App id or subdomain name (default: the surrounding app directory)',
      required: false,
    },
    env: {
      type: 'string',
      alias: 'e',
      description: "wrangler.toml [env.<name>] slot — selects that environment's app id",
      required: false,
    },
  },
  async run({ args }) {
    const appArg = args.app as string | undefined
    const envArg = args.env as string | undefined
    // A missing or blank target is a client-side error: refuse before the token read.
    assertAppTargetResolvable(appArg, { wranglerEnv: envArg })
    const token = await ensureToken()
    const appId = await resolveAppTarget(DEPLOY_URL, token, appArg, { wranglerEnv: envArg })

    const spinner = args.json ? null : createSpinner()
    spinner?.start(`Resuming ${appId}…`)
    let result: ResumeResponse
    try {
      // Resume re-uploads the stored release, which can take minutes for a
      // large app, so it asks for a heartbeat answer like rollback does.
      result = await apiFetch<ResumeResponse>(DEPLOY_URL, token, `/api/deploy/${appId}/resume`, {
        heartbeat: { timeoutMs: 300_000 },
        method: 'POST',
      })
    } catch (err) {
      spinner?.stop('Not resumed')
      // 503 means the platform could not finish this time; the same command is the remedy.
      if (err instanceof ApiError && err.status === 503) {
        throw new ApiError(
          `${err.message}\nRun \`deepspace app resume ${appId}\` again in a moment.`,
          err.status,
          err.code,
          err.apiPath,
          err.details,
        )
      }
      throw err
    }
    if (result.success !== true || typeof result.resumed !== 'boolean') {
      spinner?.stop('Not resumed')
      throw new Refusal(
        'The deploy service returned an unexpected response to the resume — check DEEPSPACE_DEPLOY_URL (is this the service the app lives on?).',
        'invalid_response',
      )
    }

    if (!result.resumed) {
      spinner?.stop(`${appId} is not paused. Nothing to resume.`)
      return { data: { appId, resumed: false } }
    }
    spinner?.stop(`Resumed ${appId}.`)
    if (!args.json) {
      if (result.url) p.log.success(`Live at: ${result.url}`)
      p.log.info('The resume is recorded as a release — `deepspace releases` shows it.')
    }
    return {
      data: {
        appId,
        resumed: true,
        releaseId: result.releaseId ?? null,
        url: result.url ?? null,
      },
    }
  },
})
