import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join, relative } from 'node:path'
import * as p from '@clack/prompts'
import spawn from 'cross-spawn'
import { npmCommand, type InstallCommand } from './install-cmd'
import type { PreparedProject, Progress } from './project-template'

// This focused upstream installer intentionally floats: pinning it would make
// every installer fix require a create-deepspace release.
const SKILLS_INSTALLER_PACKAGE = 'skills@latest'
const SKILL_REPOSITORY = 'deepdotspace/deepspace-skill'

interface InstallerCommand {
  command: string
  args: string[]
}

/** Avoid a nested `npx` shim when the creator itself is running under npm exec. */
export function agentSkillInstallerCommand(
  environment: Readonly<Record<string, string | undefined>> = process.env,
  skillSource = SKILL_REPOSITORY,
): InstallerCommand {
  const args = [
    'exec',
    '--yes',
    `--package=${SKILLS_INSTALLER_PACKAGE}`,
    '--',
    'skills',
    'add',
    skillSource,
    '-y',
    // Pin the canonical universal target (.agents/skills). On a host with no
    // detected agents, `-y` alone installs to EVERY agent the installer
    // knows, including eve's `agent/skills` variant that rewrites the
    // frontmatter — leaving a second, divergent skill copy in the scaffold
    // (AX C4, docs/audits/2026-09-01). Claude reads the canonical copy
    // through the `.claude` symlink made below.
    '--agent',
    'codex',
  ]
  return npmCommand(args, environment)
}

export function createProgress(): Progress {
  // Clack repaints a TTY spinner with carriage returns. In agent/CI logs those
  // become thousands of lines, so non-TTY callers get one line per phase.
  if (process.stdout.isTTY) return p.spinner()
  return {
    start: (message) => {
      if (message) console.log(message)
    },
    stop: (message) => {
      if (message) console.log(message)
    },
  }
}

export async function completeProjectSetup(
  project: PreparedProject,
  progress: Progress,
  install: InstallCommand,
  skillSource = SKILL_REPOSITORY,
  withSkill = false,
): Promise<void> {
  if (withSkill) await installAgentSkill(project.appDir, progress, skillSource)
  await installDependencies(project.appDir, install)
  // A scaffold comes out IDENTITY-LESS, always. `wrangler.toml` keeps the
  // `__APP_ID__` placeholder and the repo keeps its unborn HEAD; the first
  // verb that needs an id (deploy, dev, secrets…) mints one under the login
  // that shell holds and stamps it there — the ONLY place the id lives.
  // Registering here instead would spend an app slot before the user has run
  // a single command, and would bind the app to whatever login happened to be
  // ambient during `npm create`.
  printNextSteps(project)
}

async function installAgentSkill(
  appDir: string,
  progress: Progress,
  skillSource: string,
): Promise<void> {
  progress.start('Installing DeepSpace agent skill')
  try {
    assertClaudeSkillLinkAvailable(appDir)
    // Upstream currently needs .claude/ to exist before a project-local install
    // or it can silently skip Claude Code's symlink.
    mkdirSync(join(appDir, '.claude'), { recursive: true })
    await new Promise<void>((resolve, reject) => {
      const installer = agentSkillInstallerCommand(process.env, skillSource)
      const child = spawn(installer.command, installer.args, {
        cwd: appDir,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const maxCapture = 64 * 1024
      let captured = ''
      let truncated = false
      const capture = (chunk: Buffer) => {
        if (truncated) return
        if (captured.length + chunk.length > maxCapture) {
          captured += chunk.toString('utf8').slice(0, maxCapture - captured.length)
          truncated = true
        } else {
          captured += chunk.toString('utf8')
        }
      }
      child.stdout?.on('data', capture)
      child.stderr?.on('data', capture)
      child.on('close', (code) => {
        if (code === 0) {
          resolve()
          return
        }
        const output = captured.trim() + (truncated ? '\n…(truncated)' : '')
        reject(
          new Error(
            `skills add exited with code ${code}` +
              (output ? `\n--- skills output ---\n${output}` : ''),
          ),
        )
      })
      child.on('error', reject)
    })
    ensureClaudeSkillLink(appDir)
    progress.stop('DeepSpace agent skill installed')
  } catch (error) {
    progress.stop(
      'Skill install failed — see .deepspace/skill.err, then run ' +
        `\`npx -y ${SKILLS_INSTALLER_PACKAGE} add ${skillSource} -y --agent codex\``,
    )
    try {
      mkdirSync(join(appDir, '.deepspace'), { recursive: true })
      const message = error instanceof Error ? error.message : String(error)
      writeFileSync(
        join(appDir, '.deepspace', 'skill.err'),
        message.endsWith('\n') ? message : message + '\n',
      )
    } catch {
      // The progress message still tells the user how to recover.
    }
  }
}

/** Refuse before the external installer can touch a user-owned Claude skill. */
export function assertClaudeSkillLinkAvailable(appDir: string): void {
  const link = join(appDir, '.claude', 'skills', 'deepspace')
  if (!lstatExists(link) || lstatSync(link).isSymbolicLink()) return
  throw new Error(
    '.claude/skills/deepspace already exists and is not a symlink; it was preserved. ' +
      'Move or merge that directory, then rerun the skills installer.',
  )
}

/** Keep every supported agent pointed at the one portable project skill. */
export function ensureClaudeSkillLink(appDir: string): void {
  const source = join(appDir, '.agents', 'skills', 'deepspace')
  if (!existsSync(source))
    throw new Error('skills installer did not create .agents/skills/deepspace')
  const link = join(appDir, '.claude', 'skills', 'deepspace')
  mkdirSync(join(link, '..'), { recursive: true })
  if (existsSync(link) || lstatExists(link)) {
    if (lstatSync(link).isSymbolicLink()) return
    throw new Error(
      '.claude/skills/deepspace already exists and is not a symlink; refusing to replace it.',
    )
  }
  symlinkSync(
    process.platform === 'win32' ? source : '../../.agents/skills/deepspace',
    link,
    process.platform === 'win32' ? 'junction' : 'dir',
  )
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

async function installDependencies(appDir: string, install: InstallCommand): Promise<void> {
  const sentinelDirectory = join(appDir, '.deepspace')
  mkdirSync(sentinelDirectory, { recursive: true })
  // A fresh attempt clears the previous failure sentinel — the same protocol
  // the CLI heal follows, so err beside started always means "the attempt
  // that wrote started has failed".
  rmSync(join(sentinelDirectory, 'install.err'), { force: true })
  const startedPath = join(sentinelDirectory, 'install.started')
  writeFileSync(startedPath, new Date().toISOString() + '\n')

  const { cmd, args, display } = install
  p.log.step(`Installing dependencies (${display})…`)
  // The CLI reads install.started's AGE as the liveness signal (younger
  // than 6 minutes = a live install; there is no pid protocol). This
  // install has no hard timeout — a cold cache on a slow link can
  // legitimately exceed 6 minutes — so keep the sentinel's mtime fresh
  // while the child runs, or a concurrent `deepspace dev` would heal a
  // second package manager into the same node_modules mid-install. BOUNDED
  // at 30 minutes: a hung-but-alive package manager must not hold
  // `install_in_progress` forever — past the cap the mtime goes stale, the
  // CLI's age bound takes over, and the refusal frees itself.
  const heartbeatDeadline = Date.now() + 30 * 60 * 1000
  const heartbeat = setInterval(() => {
    if (Date.now() > heartbeatDeadline) {
      clearInterval(heartbeat)
      return
    }
    try {
      const now = new Date()
      utimesSync(startedPath, now, now)
    } catch {
      // Sentinel gone (dir removed?) — nothing to keep fresh.
    }
  }, 30_000)
  let result: { status: number | null; error?: Error }
  try {
    result = await new Promise((resolveDone) => {
      const child = spawn(cmd, args, { cwd: appDir, stdio: 'inherit' })
      child.on('close', (status) => resolveDone({ status }))
      child.on('error', (error) => resolveDone({ status: null, error }))
    })
  } finally {
    clearInterval(heartbeat)
  }
  if (result.error || result.status !== 0) {
    const message = result.error
      ? `${display} failed to start: ${result.error.message}`
      : `${display} exited with code ${result.status}`
    writeFileSync(join(sentinelDirectory, 'install.err'), message + '\n')
    p.log.error(`Dependency install failed — run \`${display}\` in the app dir, then retry.`)
    throw new Error(message)
  } else {
    writeFileSync(join(sentinelDirectory, 'install.done'), new Date().toISOString() + '\n')
    const sdkVersion = installedSdkVersion(appDir)
    // Name the SDK this app actually runs on, read off disk after the install.
    // The manifest asks for the creator's own version exactly, so this is
    // normally that number — and when it isn't (a `--local` tarball, a
    // resolution the package manager overrode) the scaffold says so instead of
    // leaving the runtime version to be guessed from the creator's.
    p.log.success(`Dependencies installed${sdkVersion ? ` — deepspace ${sdkVersion}` : ''}`)
  }
}

/** The `deepspace` version this scaffold ended up with, straight from the
 *  installed package. Null only if the install left no manifest to read. */
export function installedSdkVersion(appDir: string): string | null {
  const manifest = join(appDir, 'node_modules', 'deepspace', 'package.json')
  if (!existsSync(manifest)) return null
  try {
    const parsed = JSON.parse(readFileSync(manifest, 'utf-8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : null
  } catch {
    return null // an unreadable manifest is "unknown", and the outro says so
  }
}

/**
 * The Next-steps list. Pure + exported for its unit test. There is no
 * registration branch left: every scaffold leaves here id-less, so the list is
 * the same for a signed-in and a signed-out shell. The one thing worth saying
 * out loud is WHOSE app it becomes — registration follows the login that
 * shell holds at the moment of first use, not the one that ran `npm create`.
 *
 * The `cd` names the directory the app was written to, relative to `cwd`:
 * with `--name` that is the positional directory, not the app name.
 */
export function nextStepsLines(
  project: Pick<PreparedProject, 'appDir' | 'isInPlace'>,
  cwd = process.cwd(),
): string[] {
  return [
    ...(project.isInPlace ? [] : [`cd ${shellWord(relative(cwd, project.appDir) || '.')}`]),
    '# First use registers this app to the selected account. Check it:',
    'npx deepspace auth whoami',
    '# Register the app before committing its app id:',
    'npx deepspace app init --json',
    '# Before deploying, review git status and commit your app changes.',
    '# A new repository gets its initial commit at registration; an existing',
    '# repository keeps your changes uncommitted for review.',
    '',
    'Develop locally:',
    '  npx deepspace dev start',
    '',
    'Deploy:',
    '  npx deepspace deploy',
    '',
    'Add features:',
    '  npx deepspace add --list',
    '  npx deepspace add messaging',
  ]
}

/** `path` as one shell word: bare when it is plain, double-quoted otherwise. */
function shellWord(path: string): string {
  return /^[\w./\\-]+$/u.test(path) ? path : JSON.stringify(path)
}

function printNextSteps(project: PreparedProject): void {
  p.note(nextStepsLines(project).join('\n'), 'Next steps')
  p.outro(`${project.appName} is ready — it registers on first use (deploy, dev, secrets…)`)
}
