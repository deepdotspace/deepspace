/**
 * deepspace app list
 *
 * Lists every app registered to the logged-in user — deployed or not — with
 * its id, live URL, and deploy state. This is the answer to "which app do I
 * undeploy?" when the deploy quota message names an id you've lost track of,
 * and the discovery surface for a second checkout / lost app dir.
 *
 * It is also where an incoming ownership transfer surfaces: an offered app is
 * not yours until you accept, so it is in no other listing, and its id would
 * otherwise have to reach you out of band.
 *
 * `--json` emits the entries for scripts, under `apps` (and `pendingTransfers`)
 * in the standard `{ ok, … }` envelope.
 *
 * Defined with the command runtime (lib/command.ts): `--json`, the envelope,
 * the slug, and the exit codes come from there, not from this file.
 */

import { ensureToken } from '../auth'
import { DEPLOY_URL } from '../env'
import { defineDeepspaceCommand } from '../lib/command'
import { appStateLabel, listAppsPage, liveAppUrl, type AppListEntry } from '../lib/app-target'

export default defineDeepspaceCommand({
  meta: {
    name: 'apps',
    description: 'List your apps (deployed and registered)',
  },
  async run({ args }) {
    const token = await ensureToken()
    const { apps, pendingTransfers } = await listAppsPage(DEPLOY_URL, token)

    if (!args.json) {
      if (!apps.length && !pendingTransfers.length) {
        console.log('No apps yet. Create one with `npx create-deepspace <name>` and `deepspace deploy`.')
      } else if (apps.length) {
        // Active apps hold quota slots — list them first so "which app do I
        // undeploy?" is answerable without scanning released registrations.
        const rows = [...apps].sort(
          (left, right) =>
            Number(right.status !== 'undeployed') - Number(left.status !== 'undeployed'),
        )
        // A newer CLI against an older deploy worker gets rows with no `role`;
        // reading `.length` off that crashed the whole listing.
        const roleOf = (a: (typeof rows)[number]) => a.role ?? 'owner'
        const roleWidth = Math.max(4, ...rows.map((a) => roleOf(a).length))
        const nameWidth = Math.max(4, ...rows.map((a) => nameCell(a).length))
        const statusWidth = Math.max(6, ...rows.map((a) => appStateLabel(a).length))
        const idWidth = Math.max(6, ...rows.map((a) => a.appId.length))
        console.log(
          `${'NAME'.padEnd(nameWidth)}  ${'STATUS'.padEnd(statusWidth)}  ${'ROLE'.padEnd(roleWidth)}  ${'APP ID'.padEnd(idWidth)}  URL`,
        )
        for (const a of rows) {
          const url = liveAppUrl(a) ?? '(not deployed)'
          console.log(
            `${nameCell(a).padEnd(nameWidth)}  ${appStateLabel(a).padEnd(statusWidth)}  ${roleOf(a).padEnd(roleWidth)}  ${a.appId.padEnd(idWidth)}  ${url}`,
          )
        }
        // The one remedy the STATUS column can't carry.
        if (rows.some((a) => a.pauseState && roleOf(a) === 'owner')) {
          console.log(
            "\nPaused apps keep their data. Once your account owes nothing, run `deepspace app resume <APP ID>`.",
          )
        }
        // A reserved name is nobody else's to take until it lapses — the one
        // fact the table can't carry. A renamed app holds its old name while
        // serving the new one, so this is keyed on the reservation, not on
        // the app lacking a live name.
        const reserved = rows.filter((a) => a.reservedName && a.reservedUntil)
        if (reserved.length) {
          console.log('\nReserved names return to the open pool when they expire:')
          for (const a of reserved) {
            console.log(
              `  ${a.reservedName} — held for you until ${a.reservedUntil}${a.name ? ` (${a.appId} now serves ${a.name})` : ''}`,
            )
          }
        }
      }
      // Offered apps are not yours yet, so they are in no row above.
      if (pendingTransfers.length) {
        console.log('\nTransfer offers waiting for you:')
        for (const offer of pendingTransfers) {
          console.log(`  ${offer.appId} — expires ${offer.expiresAt}`)
        }
        console.log(
          '  Accept with `deepspace app transfer accept --app <APP ID>`; ' +
            '`deepspace app transfer status --app <APP ID>` names the offerer.',
        )
      }
    }
    // No `next`: a listing is terminal — which app you act on, and how, is the
    // caller's choice.
    return { data: { apps, pendingTransfers } }
  },
})

/** An app with no live route still shows the name it holds, marked as held. */
function nameCell(app: AppListEntry): string {
  if (app.name) return app.name
  return app.reservedName ? `${app.reservedName} (reserved)` : '—'
}
