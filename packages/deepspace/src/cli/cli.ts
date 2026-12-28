/**
 * DeepSpace CLI
 *
 * Public hierarchy is defined by the grouped command table below and
 * documented in docs/platform/cli-contract.md. Keep app lifecycle under
 * `app`, sessions under `auth`, local development under `dev`, and testing
 * under `test`.
 */

import { defineCommand, renderUsage, type ArgsDef } from 'citty'
// cross-spawn, not node:child_process: on Windows `npx` is `npx.cmd`, and since
// Node's CVE-2024-27980 hardening a plain spawn/spawnSync refuses to exec a
// .cmd (ENOENT / EINVAL) unless shell:true is set — which we won't do (rawArgs
// would become a shell-injection surface). cross-spawn resolves the shim safely.
import { sync as spawnSync } from 'cross-spawn'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderCliError, InputError } from './lib/cli-errors'
import { forTerminal, humanCommand } from './lib/cli-format'
import { writeStreamText } from './lib/stdio'
import { executableAction, printAction, withSlug } from './lib/output'
import { parseCommandArgs, selectCommand } from './lib/invocation'
import {
  findUnknownCommand,
  type CommandTreeNode,
  type UnknownCommand,
} from './lib/command-suggestions'
import { DEEPSPACE_ENV } from './env'
import login from './commands/login'
import data from './commands/data'
import agentAccount from './commands/agent-account'
import logout from './commands/logout'
import dev, { stopDev } from './commands/dev'
import kill from './commands/kill'
import test from './commands/test'
import screenshot from './commands/screenshot'
import testAccounts from './commands/test-accounts'
import deploy from './commands/deploy'
import undeploy from './commands/undeploy'
import rotateCredentials from './commands/rotate-credentials'
import resume from './commands/resume'
import whoami from './commands/whoami'
import apps from './commands/apps'
import logs from './commands/logs'
import usage from './commands/usage'
import add from './commands/add'
import domain from './commands/domain'
import appFiles from './commands/app-files'
import collaborators from './commands/collaborators'
import transfer from './commands/transfer'
import integrations from './commands/integrations'
import agent from './commands/agent'
import feedback from './commands/feedback'
import secrets from './commands/secrets'
import init from './commands/init'
import status from './commands/status'
import push from './commands/push'
import pull from './commands/pull'
import clone from './commands/clone'
import releases from './commands/releases'
import rollback from './commands/rollback'
import workspace from './commands/workspace'
import activity from './commands/activity'
import gitCredential from './commands/git-credential'
import source from './commands/source'
import update from './commands/update'
import testflight from './commands/testflight'

// A reader that exits first (`deepspace secrets download | head`) closes the
// pipe under us; Node's default is an unhandled 'error' event and a stack
// trace. SWALLOW rather than exit: exiting 0 the moment a write fails reports
// SUCCESS for a long verb killed mid-operation, and every spinner tick goes to
// stdout. Dropping the write lets the command finish on its own verdict.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EPIPE') return
  throw error
})

// Read own version from package.json so the CLI banner stays in sync with publishes.
// __dirname of the bundled output is <pkg>/dist; package.json sits one level up.
const __dirname = dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'))

// workerd doesn't auto-discover system CAs in containers — outbound HTTPS to the
// auth/api workers fails with "TLS peer's certificate is not trusted" until we
// point it at the standard Debian/Ubuntu cert bundle. Harmless on macOS (path
// doesn't exist, env var not set).
if (
  process.platform === 'linux' &&
  !process.env.SSL_CERT_FILE &&
  existsSync('/etc/ssl/certs/ca-certificates.crt')
) {
  process.env.SSL_CERT_FILE = '/etc/ssl/certs/ca-certificates.crt'
}

const create = defineCommand({
  meta: {
    name: 'create',
    description: 'Create a new DeepSpace app (runs create-deepspace; all flags are forwarded)',
  },
  args: {
    name: {
      type: 'positional',
      description: 'App name',
      required: false,
    },
    interactive: {
      type: 'boolean',
      description: 'Prompt for options instead of using defaults',
    },
    template: {
      type: 'string',
      description: 'Starter template (default: starter)',
    },
    local: {
      type: 'string',
      description: 'Use a local SDK monorepo checkout instead of the published package',
    },
  },
  run({ rawArgs }) {
    // Forward EVERY argument verbatim and pin the scaffolder to this CLI's own
    // version — `npm create deepspace@latest` used to drop all flags and could
    // fetch a create-deepspace newer than the running CLI.
    const scaffolder = `create-deepspace@${pkg.version}`
    console.log(`Running: npx ${scaffolder} ${rawArgs.join(' ')}`.trimEnd() + '\n')
    const res = spawnSync('npx', ['-y', scaffolder, ...rawArgs], { stdio: 'inherit' })
    // Surface a spawn failure instead of exiting silently: with stdio:'inherit'
    // and a spawn error, res.status is null and `?? 1` would swallow the real
    // cause (npx missing from PATH, etc.) behind a bare exit 1.
    if (res.error) {
      const err = res.error as NodeJS.ErrnoException
      console.error(
        `Failed to run \`npx ${scaffolder}\`: ${err.message}` +
          (err.code === 'ENOENT' ? '\nIs Node.js (which provides npx) installed and on PATH?' : ''),
      )
      process.exitCode = 1
      return
    }
    process.exitCode = res.status ?? 1
  },
})

// ── command groups ──────────────────────────────────────────────────────────
// Command implementations keep their files; the key is the public name, and
// the spread re-stamps meta.name so group help renders the full tree.

const rename = <T extends { meta?: unknown }>(cmd: T, name: string): T =>
  ({ ...cmd, meta: { ...((cmd.meta ?? {}) as Record<string, unknown>), name } }) as T

const auth = defineCommand({
  meta: { name: 'auth', description: 'Session: login, logout, whoami' },
  subCommands: { login, logout, whoami, agent: agentAccount },
})

const app = defineCommand({
  meta: {
    name: 'app',
    description:
      'The app itself: create, init, list, files, source, update, undeploy, resume, transfer, collaborators, domain, usage, rotate-credentials',
  },
  subCommands: {
    create,
    init,
    list: rename(apps, 'list'),
    files: appFiles,
    undeploy,
    resume,
    transfer,
    'rotate-credentials': rotateCredentials,
    collaborators,
    domain,
    usage,
    source,
    update,
  },
})

const devGroup = defineCommand({
  meta: { name: 'dev', description: 'Local development' },
  subCommands: { start: rename(dev, 'start'), stop: stopDev, kill },
})
const testGroup = defineCommand({
  meta: { name: 'test', description: 'App tests and test tooling' },
  subCommands: {
    run: rename(test, 'run'),
    screenshot,
    accounts: rename(testAccounts, 'accounts'),
  },
})

const main = defineCommand({
  meta: {
    name: 'deepspace',
    version: pkg.version,
    description: 'DeepSpace SDK CLI',
  },
  subCommands: {
    status,
    data,
    activity,
    // Production log tail (arrived from main after the re-tree; a top-level
    // observability verb alongside `activity`, not an `app` subcommand — it
    // is a daily agent verb, and its --follow NDJSON stream is the same
    // documented exception `activity --follow` holds).
    logs,
    push,
    pull,
    clone,
    workspace,
    releases,
    rollback,
    deploy,
    testflight,
    dev: devGroup,
    test: testGroup,
    add,
    secrets,
    integrations,
    agent,
    auth,
    app,
    feedback,
    'git-credential': gitCredential,
  },
})

function commandTree(): Record<string, CommandTreeNode> {
  return (main.subCommands ?? {}) as Record<string, CommandTreeNode>
}

function unknownCommandMessage(unknown: UnknownCommand): string {
  // humanCommand, not join(' '): a token containing spaces has to render
  // quoted, or `deepspace "auth whoami"` reports itself as its own suggestion.
  return (
    `Unknown command: ${humanCommand(unknown.attemptedPath)} — ` +
    `did you mean \`${humanCommand(unknown.suggestion)}\`?` +
    (unknown.quotedToken
      ? ' The whole command arrived as one quoted argument; pass each word separately.'
      : '')
  )
}

async function execute(argv: string[], help: boolean, json: boolean): Promise<void> {
  if (DEEPSPACE_ENV === 'invalid') {
    throw new InputError(
      `Invalid DEEPSPACE_ENV=${JSON.stringify(process.env.DEEPSPACE_ENV)}. Use staging, production or unset it.`,
      'invalid_environment',
    )
  }
  if (argv.length === 1 && ['--version', '-v'].includes(argv[0])) {
    console.log(pkg.version)
    return
  }

  const { command, path, rawArgs } = selectCommand(main, argv)
  if (!command) {
    const unknown = findUnknownCommand([...path, ...rawArgs], commandTree())
    if (!unknown) throw new InputError('Unknown command.', 'unknown_command')
    const error = unknownCommandMessage(unknown)
    const action = unknown.executable
      ? executableAction({
          cwd: process.cwd(),
          argv: [...unknown.suggestion, ...(json ? ['--json'] : [])],
        })
      : undefined
    if (json) console.log(JSON.stringify({ ok: false, code: 'unknown_command', error, action }))
    else {
      console.error(
        withSlug(
          error + '\nRun `' + unknown.helpPath.join(' ') + ' --help` for the command list.',
          'unknown_command',
        ),
      )
      if (action) printAction(action)
    }
    process.exitCode = 1
    return
  }
  if (help || (!command.run && rawArgs.length === 0)) {
    // Citty renders only the immediate parent. Give it the complete prefix
    // so nested usage lines are executable as printed.
    const parent = path.length
      ? { meta: { name: ['deepspace', ...path.slice(0, -1)].join(' '), version: pkg.version } }
      : undefined
    await writeStreamText(
      process.stdout,
      forTerminal(await renderUsage(command, parent)) + '\n\n',
    )
    return
  }
  if (!command.run) {
    parseCommandArgs(path.join(' ') || 'deepspace', rawArgs, { json: { type: 'boolean' } })
    throw new InputError('No command specified.', 'no_command')
  }

  // Only the scaffolder owns its own parser. It receives the original options.
  if (command === create && json) {
    throw new InputError(
      'The app create scaffolder has no JSON mode. Run it without --json.',
      'invalid_flags',
    )
  }
  const args = parseCommandArgs(
    path.join(' '),
    command === create ? [] : rawArgs,
    (command.args ?? {}) as ArgsDef,
  )
  await command.run({ cmd: command, args, rawArgs })
}

const argv = process.argv.slice(2)
// Even dispatch and validation failures must use the requested channel.
// Tokens after -- are data, including literal --help and --json.
const options = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv
const help = options.includes('--help') || options.includes('-h')
const json = !help && (options.includes('--json') || options.includes('--json=true'))
execute(argv, help, json).catch((err) => renderCliError(err, json))
