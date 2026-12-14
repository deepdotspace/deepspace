/**
 * deepspace app undeploy
 *
 * Removes a deployed app from *.app.space via the deploy worker.
 *
 * Defined with the command runtime (lib/command.ts): `--json`, the envelope,
 * the slug and the exit codes come from there. Undeploy is TERMINAL — it emits
 * no `Next:` line (the human outro already says a redeploy brings it back).
 */

import * as p from '@clack/prompts'
import { createSpinner, type Spinner } from '../lib/spinner'
import { DEPLOY_URL } from '../env'
import { listApps } from '../lib/app-target'
import { ownerTarget, ENV_ARG } from '../lib/command-target'
import { cliAction, defineDeepspaceCommand, Refusal } from '../lib/command'
import { requireConsent } from '../lib/consent'
import { waitForHostReleased } from '../lib/edge-propagation'

export default defineDeepspaceCommand({
  meta: {
    name: 'undeploy',
    description: 'Remove a deployed DeepSpace app',
  },
  args: {
    name: {
      type: 'positional',
      description:
        'App id or subdomain name to undeploy (reads DEEPSPACE_APP_ID from wrangler.toml if omitted)',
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
    const { token, appId, label: target } = await ownerTarget(args.name, args.env)
    await refuseCollaborator(token, appId, target)

    // The most destructive app command, so consent is never implicit — the
    // shared gate (lib/consent.ts): --yes, or refuse under --json/non-TTY, or
    // a default-No prompt. The sentence must match what undeploy does (docs:
    // app-identity guide): the worker and its Durable Objects go, so the
    // app's data goes with them; secrets, app files, and the registration stay.
    await requireConsent({
      yes: args.yes === true,
      json: args.json === true,
      message: `Undeploying ${target} takes its URL offline immediately and destroys its live data — records, messages, canvas state, cron history — with the worker (secrets, app files, and the registration stay).`,
      prompt: `Take ${target} offline now? Its URL stops serving immediately and its data — records, messages, canvas state, cron history — is destroyed with the worker. Secrets, app files, and the registration stay (the name is reserved for you for 30 days).`,
      declineMessage: 'Undeploy cancelled.',
      declineCode: 'undeploy_declined',
      extra: { appId },
    })
    if (!args.json) p.intro(`Undeploying ${target}`)
    const s = createSpinner({ quiet: Boolean(args.json) })
    s.start('Removing...')
    const hosts = await deleteDeployment(token, appId, s)
    // The registry released no route: nothing was serving — the app was
    // already undeployed (or never deployed). Say so, the way `auth logout`
    // reports `alreadyLoggedOut`, instead of claiming a takedown that did not
    // happen; the exit code alone could not tell success from no-op.
    const alreadyUndeployed = hosts.length === 0
    // Deploy waits until the edge serves the release; the takedown gets the
    // symmetric wait, since returning while the URL still answered 200
    // through route-table propagation made "success" unverifiable. Same
    // caveat as deploy: this proves the edge THIS machine reaches, not global
    // convergence.
    if (!alreadyUndeployed) s.message('Waiting for the edge to release the host...')
    const released = alreadyUndeployed ? null : await waitForHostReleased(`https://${hosts[0]}`, 90_000)
    s.stop(alreadyUndeployed ? 'Nothing to remove' : RELEASED_STOP_LINE[released ?? 'unconfirmed'])
    if (!args.json) p.outro(undeployOutro(target, hosts, released))
    return { data: { appId, releasedHosts: hosts, alreadyUndeployed, released } }
  },
})

/**
 * Ownership BEFORE consent: the consent refusal says "re-run with --yes", and
 * saying that to a collaborator invites a non-owner to re-run the most
 * destructive verb with the destructive flag attached — only to hit the
 * server's not_app_owner. One list read settles it; an app not in the
 * caller's list at all is left to the server's authoritative check (admin and
 * race cases), and the listing failing is advisory too.
 */
async function refuseCollaborator(token: string, appId: string, target: string): Promise<void> {
  const mine = await listApps(DEPLOY_URL, token).catch(() => [])
  if (mine.find((app) => app.appId === appId)?.role !== 'collaborator') return
  throw new Refusal(
    `Only the app owner can undeploy ${target} — you are a collaborator. Ask the owner to undeploy it.`,
    'not_app_owner',
    { extra: { appId } },
  )
}

/** The hosts the takedown released; a refusal when the platform didn't take it down. */
async function deleteDeployment(token: string, appId: string, s: Spinner): Promise<string[]> {
  const res = await fetch(`${DEPLOY_URL}/api/deploy/${appId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  })
  const body = (await res.json().catch(() => ({}))) as {
    success?: boolean
    error?: string
    code?: string
    releasedHosts?: string[]
  }
  if (res.ok && body.success) return body.releasedHosts ?? []
  s.stop('Failed')
  if (body.code === 'registry_takedown_failed') {
    throw new Refusal(body.error ?? 'Registry takedown failed after the cloud script was removed.', body.code, {
      actionRequired: true,
      action: cliAction('deepspace', 'app', 'undeploy', appId),
      extra: { appId },
    })
  }
  throw new Refusal(body.error ?? `Undeploy error (${res.status})`, body.code ?? 'undeploy_failed')
}

const RELEASED_STOP_LINE: Record<'confirmed' | 'unconfirmed', string> = {
  confirmed: 'Removed (edge confirmed the takedown)',
  unconfirmed: 'Removed — the edge is still releasing the host',
}

function undeployOutro(target: string, hosts: string[], released: 'confirmed' | 'unconfirmed' | null): string {
  if (hosts.length === 0) {
    return `${target} was already offline — no URL was serving, so nothing changed. The app keeps its id; redeploy to bring it back.`
  }
  const cached = released === 'confirmed' ? '' : ' (cached edges may answer 200 for a short while yet)'
  return `${hosts.join(', ')} taken down${cached}. The app keeps its id — redeploy to bring it back.`
}
