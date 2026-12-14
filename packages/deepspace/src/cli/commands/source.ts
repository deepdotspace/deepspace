/**
 * `deepspace app source` — report the app's source authority.
 *
 * Read-only: source is never declared manually. The first source-producing
 * action latches it permanently: a deploy from a checkout with a GitHub remote
 * picks GitHub, while the first push or a deploy without one picks DeepSpace.
 * There is nothing to set here, so this command only answers.
 */

import { findAppDir } from '../lib/app-context'
import { readAppId } from '../lib/app-identity'
import { prepareAppTarget } from '../lib/app-target'
import { authenticateTarget, APP_ARG } from '../lib/command-target'
import { defineDeepspaceCommand, Refusal } from '../lib/command'
import { getAppSource, type AppSourceState } from '../lib/source-api'
import { deployBaseUrl } from '../lib/vc-remote'

export default defineDeepspaceCommand({
  meta: {
    name: 'source',
    description: 'Show the app’s permanent source authority (latched on first source use)',
  },
  args: {
    provider: {
      type: 'positional',
      description: 'No longer accepted — source latches on first use, not by declaration',
      required: false,
    },
    app: APP_ARG,
  },
  async run({ args }) {
    if (typeof args.provider === 'string' && args.provider.trim()) {
      // The old setter. Refuse with the model instead of guessing at intent:
      // there is no declaration left to make, and the two ways an app gets a
      // source are both ordinary commands.
      throw new Refusal(
        "Source is no longer declared — it latches at the app's first source use, permanently: " +
          'a first deploy from a checkout with a GitHub remote fixes GitHub source, and a ' +
          'first `deepspace push` (or a first deploy without one) fixes DeepSpace source. ' +
          'This command only reports.',
        'source_inferred',
      )
    }
    // Only source reports a local unregistered app as a successful result.
    const appDir = args.app === undefined ? findAppDir() : null
    const localId = appDir ? readAppId(appDir) : null
    if (appDir && !localId) {
      if (!args.json) {
        console.log('App: not registered yet — it registers on first use (deploy, secrets, dev…)')
        console.log(
          'Source: unclaimed — first source use latches permanently: a deploy with a GitHub remote claims GitHub; a first push or deploy without one claims DeepSpace.',
        )
      }
      return { data: { appId: null, source: null, revision: 0, registered: false } }
    }
    const deployUrl = deployBaseUrl()
    const target = localId ? { appId: localId } : prepareAppTarget(args.app)
    const { token, appId } = await authenticateTarget(target, deployUrl)
    const state = await getAppSource(deployUrl, token, appId)
    reportSource(appId, state, args.json)
    return {
      data: {
        appId: state.appId,
        source: state.source,
        revision: state.revision,
        registered: state.registered,
      },
    }
  },
})

function reportSource(appId: string, state: AppSourceState, json: boolean): void {
  if (json) return
  console.log(`App: ${appId}`)
  if (state.source?.provider === 'github') {
    console.log(`Source: GitHub · ${state.source.repository}`)
  } else if (state.source?.provider === 'deepspace') {
    console.log('Source: DeepSpace')
  } else {
    console.log(
      'Source: unclaimed — first source use latches permanently: a deploy with a GitHub remote claims GitHub; a first push or deploy without one claims DeepSpace.',
    )
  }
  console.log(`Revision: ${state.revision}`)
  // Parity with --json's `registered` (2026-08-28 lifecycle AX F1: every
  // fact the machine document carries appears in the sentences too).
  console.log(`Registered: ${state.registered ? 'yes' : 'no'}`)
}
