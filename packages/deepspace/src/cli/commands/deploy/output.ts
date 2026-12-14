import * as p from '@clack/prompts'
import { CliExit, failureEnvelope, Refusal } from '../../lib/cli-errors'
import { executableAction, printAction, withSlug, type CliAction } from '../../lib/output'

type DeployFailureOptions = {
  action?: CliAction
  actionRequired?: boolean
  extra?: Record<string, unknown>
}

export interface DeployOutput {
  readonly json: boolean
  readonly nonInteractive: boolean
  emitJson(value: unknown): void
  showIntro(): void
  die(message: string, code: string, opts?: DeployFailureOptions): never
}

/** Deploy's JSON refusal, with the same reserved-field boundary as every
 * other CLI failure envelope. Server/refusal details are data; they cannot
 * turn a failure into success or inject an executable action. */
export function deployFailureEnvelope(
  message: string,
  code: string,
  opts: DeployFailureOptions = {},
): Record<string, unknown> {
  return failureEnvelope(new Refusal(message, code, opts))
}

/** Owns deploy's human/JSON output contract and its single pre-upload exit door. */
export function createDeployOutput(json: boolean): DeployOutput {
  const nonInteractive = json || !process.stdin.isTTY
  let emitted = false
  let introShown = false
  const crash = (code: number) => {
    if (code !== 0) emitJson(deployFailureEnvelope('Deploy exited before reporting a result.', 'deploy_failed'))
  }
  const emitJson = (value: unknown): void => {
    if (emitted) return
    emitted = true
    process.off('exit', crash)
    process.stdout.write(`${JSON.stringify(value)}\n`)
  }
  if (json) process.once('exit', crash)

  return {
    json,
    nonInteractive,
    emitJson,
    showIntro() {
      introShown = true
    },
    die(message, code, opts = {}) {
      // Deploy's own exit door, so it owns the pinning the command runtime
      // applies elsewhere — a bare `deepspace` argv must never leave here.
      const action = opts.action ? executableAction(opts.action) : undefined
      if (json) {
        emitJson(deployFailureEnvelope(message, code, { ...opts, action }))
      } else {
        if (introShown && opts.actionRequired) p.log.warn(withSlug(message, code))
        else if (introShown) p.cancel(withSlug(message, code))
        else console.error(withSlug(message, code))
        if (action) printAction(action)
      }
      // Throw, never process.exit(): deploy has completed fetch() requests by
      // the time most refusals fire, and exiting after one aborts on Windows
      // (see lib/command.ts). The sentinel unwinds to renderCliError, which records the exit code without re-rendering.
      throw new CliExit(opts.actionRequired ? 2 : 1)
    },
  }
}
