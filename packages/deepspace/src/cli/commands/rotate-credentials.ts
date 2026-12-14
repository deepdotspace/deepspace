/**
 * deepspace app rotate-credentials
 *
 * Revokes the app's machine credentials after a leak by starting a new
 * credentials generation: its APP_OWNER_JWTs stop working at the api-worker,
 * and the app identity token changes. The live app keeps the old ones until the owner's next deploy or
 * rollback, which issues both afresh, so the command ends by pointing at
 * `deepspace deploy`. A collaborator's deploy restores the identity token
 * but keeps the revoked owner token, and says so.
 */

import * as p from '@clack/prompts'
import { DEPLOY_URL } from '../env'
import { ownerTarget, ENV_ARG, localDeployAction } from '../lib/command-target'
import { defineDeepspaceCommand, Refusal } from '../lib/command'
import { requireConsent } from '../lib/consent'

export default defineDeepspaceCommand({
  meta: {
    name: 'rotate-credentials',
    description: "Revoke the app's owner token and identity token; the next deploy issues new ones",
  },
  args: {
    name: {
      type: 'positional',
      description: 'App id or subdomain name (reads DEEPSPACE_APP_ID from wrangler.toml if omitted)',
      required: false,
    },
    env: ENV_ARG,
    yes: {
      type: 'boolean',
      alias: 'y',
      description: 'Skip the confirmation (required for --json / non-interactive)',
      default: false,
    },
  },
  async run({ args }) {
    const { token, appId, appDir, wranglerEnv } = await ownerTarget(args.name, args.env)
    await requireConsent({
      yes: args.yes === true,
      json: args.json === true,
      message: `Rotating ${appId} revokes its owner token and identity token now. Until its owner deploys again, its integrations, AI calls and files fail.`,
      prompt: `Revoke ${appId}'s owner token and identity token? Integrations, AI calls and files fail until the owner redeploys.`,
      declineMessage: 'Rotation cancelled.',
      declineCode: 'rotate_declined',
      extra: { appId },
    })

    const res = await fetch(`${DEPLOY_URL}/api/apps/${encodeURIComponent(appId)}/rotate-credentials`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    })
    const body = (await res.json().catch(() => ({}))) as {
      credentialsGeneration?: number
      error?: string
      code?: string
    }
    if (!res.ok) {
      throw new Refusal(body.error ?? `Rotation failed (${res.status})`, body.code ?? 'rotate_failed', {
        extra: { appId },
      })
    }
    const action = localDeployAction(appDir, appId, wranglerEnv)
    if (!args.json) {
      p.outro(
        `Revoked. The app's owner must redeploy the matching checkout now so ${appId} gets new credentials ` +
          "(a collaborator's deploy restores files and user-billed calls, but owner-billed calls wait for the owner).",
      )
    }
    return {
      data: { appId, credentialsGeneration: body.credentialsGeneration ?? null, redeployRequired: true },
      action,
    }
  },
})
