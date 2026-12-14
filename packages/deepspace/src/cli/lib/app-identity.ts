/**
 * App identity (docs/proposals/app-identity-registry.md).
 *
 * Every app carries an immutable id in wrangler.toml:
 *
 *   [vars]
 *   DEEPSPACE_APP_ID = "app_01JG8QK…"      # server-minted at `app init`
 *
 *   [env.staging.vars]
 *   DEEPSPACE_APP_ID = "app_01JG8QM…"      # each env is its own app
 *
 * The wrangler `name` field is just the subdomain label the next deploy
 * claims; identity is the id. Ids are minted by the deploy worker's
 * authenticated `POST /api/apps/mint` — registered to the caller the moment
 * they exist — so this module only reads and writes them; it never invents
 * one.
 */

import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { appInitCommand } from './cli-format'
import { randomUUID } from 'node:crypto'
import { parseTOML, type AST } from 'toml-eslint-parser'
import { join, resolve } from 'node:path'
import {
  hasWranglerConfig,
  readAppIdVar,
  parseWranglerConfig,
  readWranglerConfig,
  WranglerConfigError,
  type WranglerConfig,
} from './wrangler-env'

// Single source: the shared registry client owns the id shape. Import-then-
// re-export (not a bare `export from`) because readAppId uses it locally too.
import { APP_ID_RE } from '../../server/utils/registry-client'
export { APP_ID_RE }

/**
 * EVERY app id this checkout declares — top-level and every `[env.<name>]`.
 *
 * A wrangler env is a separate app, and they share one working tree. Anything
 * asking "does this checkout own that app?" has to consider all of them:
 * comparing against the top-level id alone makes `deploy --env staging`
 * structurally impossible, with advice ("run from that app's own checkout")
 * that cannot be followed because the env has no separate checkout.
 *
 * Empty set when there is no readable config — callers read that as "cannot
 * prove a mismatch", never as "mismatch".
 */
export function declaredAppIds(cwd: string = process.cwd()): Set<string> {
  const appDir = resolve(cwd)
  if (!hasWranglerConfig(appDir)) return new Set()
  let cfg: WranglerConfig
  try {
    cfg = readWranglerConfig(appDir)
  } catch {
    // A half-edited wrangler.toml is not evidence of anything.
    return new Set()
  }
  const sections = [cfg.vars, ...Object.values(cfg.env ?? {}).map((env) => env?.vars)]
  return new Set(
    sections
      .map((vars) => vars?.DEEPSPACE_APP_ID)
      .filter((id): id is string => typeof id === 'string' && APP_ID_RE.test(id)),
  )
}

/** The value a fresh scaffold carries until `deepspace app init` registers it. */
export const APP_ID_PLACEHOLDER = '__APP_ID__'

/**
 * Read DEEPSPACE_APP_ID for the given wrangler env (top-level when omitted).
 *
 * `null` means ABSENT: no app here, no `DEEPSPACE_APP_ID` in the section, or
 * the scaffold's `__APP_ID__` placeholder — the states `deepspace app init`
 * heals. A value that is present but is not an app id THROWS (`invalid_app_id`)
 * instead: ids are server-minted, so a malformed one was hand-edited or
 * corrupted, and reporting it as "no id" sent every command's recovery
 * (`app init`) off to mint a fresh id over the top of it — orphaning the app
 * the directory belonged to and burning a quota slot. A wrangler.toml that is
 * unreadable, malformed TOML, or gives one id to two sections throws
 * `WranglerConfigError` from the shared reader in the same way.
 */
export function readAppId(cwd: string = process.cwd(), wranglerEnv?: string): string | null {
  return readAppIdentity(cwd, wranglerEnv).appId
}

/** Decide both identity and first-use eligibility from the same file read. */
export function readAppIdentity(cwd: string, env?: string) {
  const appDir = resolve(cwd)
  const slot = hasWranglerConfig(appDir) ? readAppIdVar(readWranglerConfig(appDir), env) : undefined
  return { appId: validateAppId(slot, appDir, env), placeholder: slot === APP_ID_PLACEHOLDER }
}

/** Apply the same identity checks to a single, already-read config snapshot. */
export function validateAppId(id: unknown, appDir: string, wranglerEnv?: string): string | null {
  if (id === undefined || id === APP_ID_PLACEHOLDER) return null
  if (typeof id === 'string' && APP_ID_RE.test(id)) return id
  const section = wranglerEnv ? `[env.${wranglerEnv}.vars]` : '[vars]'
  throw new WranglerConfigError(
    join(appDir, 'wrangler.toml'),
    `wrangler.toml: ${section} DEEPSPACE_APP_ID = ${JSON.stringify(id)} is not an app id ` +
      `(expected app_ followed by 26 characters). Ids are server-minted at \`deepspace app init\` ` +
      `and never hand-written — restore the id this app was registered under (\`deepspace app list\` ` +
      `shows your apps' ids), or run \`${appInitCommand(wranglerEnv, true)}\` to register this directory as a ` +
      `separate app (new data, secrets, and registration).`,
    'invalid_app_id',
  )
}

const ID_KEY = 'DEEPSPACE_APP_ID'

/** Edit exactly the value token. Preserve comments, formatting, other
 * environments and strings that happen to contain TOML-looking text. */
function editId(source: string, env: string | undefined, id: string): string {
  const table = env ? ['env', env, 'vars'] : ['vars']
  const same = (a: (string | number)[], b: string[]) =>
    a.length === b.length && b.every((key, i) => a[i] === key)
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const key = (k: string) => (/^[\w-]+$/.test(k) ? k : JSON.stringify(k))
  const line = ID_KEY + ' = "' + id + '"'
  const ast = parseTOML(source, { tomlVersion: '1.1' })
  let insert: string | undefined
  function entry(node: AST.TOMLKeyValue, prefix: (string | number)[]): string | undefined {
    const keys = node.key.keys.map((k) => (k.type === 'TOMLBare' ? k.name : k.value))
    const path = [...prefix, ...keys]
    const [start, end] = node.value.range
    if (same(path, [...table, ID_KEY])) {
      return source.slice(0, start) + JSON.stringify(id) + source.slice(end)
    }
    // A dotted definition already owns its parent table. Reopening it with
    // a new [vars] header would make the TOML invalid.
    if (
      prefix.length < table.length &&
      same(path.slice(0, table.length), table) &&
      path.length > table.length &&
      node.parent.type !== 'TOMLInlineTable'
    ) {
      const offset = node.range[0]
      const dotted = [...table.slice(prefix.length).map(key), line].join('.')
      insert =
        source.slice(0, offset) +
        dotted +
        eol +
        ' '.repeat(node.loc.start.column) +
        source.slice(offset)
    }
    if (node.value.type === 'TOMLInlineTable') {
      if (same(path, table.slice(0, path.length))) {
        const offset = start + 1
        const dotted = [...table.slice(path.length).map(key), line].join('.')
        insert =
          source.slice(0, offset) +
          dotted +
          (node.value.body.length ? ', ' : '') +
          source.slice(offset)
      }
      for (const pair of node.value.body) {
        const edited = entry(pair, path)
        if (edited) return edited
      }
    }
    return undefined
  }
  for (const node of ast.body[0].body) {
    if (node.type === 'TOMLKeyValue') {
      const edited = entry(node, [])
      if (edited) return edited
      continue
    }
    if (same(node.resolvedKey, table)) {
      const newline = source.indexOf('\n', node.key.range[1])
      insert =
        newline < 0
          ? source + eol + line + eol
          : source.slice(0, newline + 1) + line + eol + source.slice(newline + 1)
    }
    for (const pair of node.body) {
      const edited = entry(pair, node.resolvedKey)
      if (edited) return edited
    }
  }
  const header = table.map(key).join('.')
  return insert ?? source + eol + '[' + header + ']' + eol + line + eol
}

/** Plan and parse the edit BEFORE spending a quota slot. Recheck the exact
 * input after the request so concurrent user edits never get overwritten. */
export function planAppIdWrite(cwd: string, wranglerEnv?: string, force = false) {
  const path = realpathSync(join(cwd, 'wrangler.toml'))
  const source = readFileSync(path, 'utf8')
  const current = readAppIdVar(parseWranglerConfig(source, path), wranglerEnv)
  const existing = force ? null : validateAppId(current, cwd, wranglerEnv)
  function render(id: string): string {
    try {
      const next = editId(source, wranglerEnv, id)
      if (readAppIdVar(parseWranglerConfig(next, path), wranglerEnv) !== id) {
        throw new Error('The edited section does not contain the intended id.')
      }
      return next
    } catch (error) {
      if (error instanceof WranglerConfigError) throw error
      throw new WranglerConfigError(
        path,
        'Cannot edit the app id in wrangler.toml safely.',
        'invalid_config',
        error,
      )
    }
  }
  if (!existing) render(APP_ID_PLACEHOLDER)
  return {
    current,
    existing,
    write(appId: string) {
      if (typeof appId !== 'string' || !APP_ID_RE.test(appId)) {
        throw new WranglerConfigError(
          path,
          'Registration returned an invalid app id.',
          'invalid_response',
        )
      }
      if (existing === appId) return
      if (existing) throw new Error('The app id is immutable. Use --new-id only to fork this repo.')
      const next = render(appId)
      const temp = path + '.' + randomUUID() + '.tmp'
      try {
        writeFileSync(temp, next, { flag: 'wx', mode: statSync(path).mode })
        if (
          realpathSync(join(cwd, 'wrangler.toml')) !== path ||
          readFileSync(path, 'utf8') !== source
        ) {
          throw new WranglerConfigError(
            path,
            'wrangler.toml changed during registration.',
            'config_changed',
          )
        }
        renameSync(temp, path)
      } finally {
        rmSync(temp, { force: true })
      }
    },
  }
}

export function writeAppId(
  cwd: string,
  appId: string,
  opts: { wranglerEnv?: string; force?: boolean } = {},
) {
  planAppIdWrite(cwd, opts.wranglerEnv, opts.force).write(appId)
}
