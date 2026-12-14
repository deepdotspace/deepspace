/**
 * The shared command-output boundary. Command bodies return content or throw
 * a {@link Refusal}; this runtime owns JSON envelopes, human slugs and optional
 * actions, plus the 0/1/2 exit convention.
 */

import { defineCommand, type ArgsDef, type CommandDef } from 'citty'
import { withProgress } from './progress'
import { stopActiveSpinner } from './spinner'
import { executableAction, printAction, type CliAction } from './output'
import {
  Refusal,
  renderCliError,
  withoutReservedKeys,
} from './cli-errors'

export { cliAction } from './output'
// The refusal class lives with the error renderer (lib/cli-errors) so a plain
// citty command's escaped Refusal renders identically; re-exported here because
// every command imports it from the runtime.
export { Refusal }

/** What a command body returns: the machine payload plus its follow-ups. */
export interface CommandResult {
  /** Merged into the `--json` envelope. Omit for commands with no payload. */
  data?: Record<string, unknown>
  /** One executable follow-up: the `Next:` line and envelope's `action`. */
  action?: CliAction
}

/**
 * Record the exit code and hand control back, letting Node exit naturally once
 * the event loop drains. Never process.exit(): on Windows, exiting after a
 * successful built-in fetch() trips libuv's
 * `!(handle->flags & UV_HANDLE_CLOSING)` assertion (src/win/async.c) and
 * aborts the process (0xC0000409) AFTER the result was printed. Natural exit
 * still guarantees stdout lands whole: `console.log` on a PIPE is asynchronous
 * past the OS buffer (64 KiB on Linux/macOS), but a queued stdout write is an
 * active libuv handle, so Node drains it before the loop empties — no
 * flush-then-exit dance needed for large `--json` payloads.
 */
function finishCommand(code: number): void {
  // A live spinner's repaint interval would keep the naturally-exiting
  // process alive forever; stop it (idempotent) before handing the loop back.
  stopActiveSpinner()
  process.exitCode = code
}

export interface DeepspaceCommandDef<A extends ArgsDef> {
  meta: { name: string; description: string }
  args?: A
  /** Override when a command streams child output before its final envelope. */
  jsonDescription?: string
  /** Print human output yourself; return the machine payload. Throw a
   *  {@link Refusal} for an actionable failure. */
  run: (ctx: { args: Record<string, unknown> & { json: boolean } }) => Promise<CommandResult | void>
}

/**
 * The value of an option two commands spell differently: `integrations
 * invoke` says `--body`, `agent invoke` says `--input`, and each accepts the
 * other's spelling. Both are declared as separate options, so the parser
 * keeps both values, and a call that gives both is refused rather than one
 * value being dropped.
 */
export function oneSpelling(args: Record<string, unknown>, primary: string, other: string): string | undefined {
  const first = args[primary]
  const second = args[other]
  if (typeof first === 'string' && typeof second === 'string') {
    throw new Refusal(`--${primary} and --${other} are two spellings of one option; pass only one.`, 'conflicting_option')
  }
  return typeof first === 'string' ? first : typeof second === 'string' ? second : undefined
}

/**
 * Wrap a command body in the contract. Injects `--json`, renders both output
 * paths, and owns the exit codes — a body never calls process.exit itself.
 */
export function defineDeepspaceCommand<A extends ArgsDef>(def: DeepspaceCommandDef<A>): CommandDef {
  // The injected `json` arg widens citty's inferred ArgsDef generic, which no
  // longer matches the bare `CommandDef` the registry holds. The runtime reads
  // args dynamically, so the erasure is safe and keeps every command in the
  // tree one uniform type.
  const declaredArgs: ArgsDef = {
    ...(def.args ?? ({} as A)),
    json: {
      type: 'boolean',
      description: def.jsonDescription ?? 'Emit a single-line JSON result for scripts/agents',
      default: false,
    },
  }
  return defineCommand({
    meta: def.meta,
    args: declaredArgs,
    async run({ args }) {
      const json = Boolean((args as { json?: boolean }).json)
      try {
        const commandArgs = args as unknown as Record<string, unknown> & { json: boolean }
        const out = (await withProgress(json, () => def.run({ args: commandArgs }))) ?? {}
        // Success-path actions honor the same contract refusal actions do:
        // executable exactly as given, in the stated cwd — which means the
        // interpreter must be pinned (a linked worktree has no `deepspace`
        // on PATH and no node_modules of its own).
        if (out.action) out.action = executableAction(out.action)
        if (json) {
          console.log(
            JSON.stringify({
              ok: true,
              ...withoutReservedKeys(out.data ?? {}),
              ...(out.action ? { action: out.action } : {}),
            }),
          )
        } else if (out.action) {
          printAction(out.action)
        }
        finishCommand(0)
      } catch (err) {
        renderCliError(err, json, true)
      }
    },
  }) as CommandDef
}
