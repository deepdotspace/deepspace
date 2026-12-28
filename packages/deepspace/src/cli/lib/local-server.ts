/** Coordinate the commands that own Vite and .dev.vars in one checkout.
 * Stop is cooperative: only the supervisor touches its own ChildProcess.
 * A stale, copied or forged record must never cause us to signal a PID.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { appStateDir } from './app-state'
import { Refusal } from './cli-errors'
import { processAlive } from './install-status'

function owners(dir: string) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((file) => {
    const match = /^(dev|test|deploy)-(\d+)-([a-f0-9-]{36})-(\d+)(?:-(\d+))?\.running$/.exec(file)
    if (!match) return []
    const request = join(dir, match[3] + '.stop')
    const supervisor = Number(match[2])
    const orphan = !processAlive(supervisor)
    const pid = orphan ? Number(match[5]) : supervisor
    if (orphan && (!match[5] || !processAlive(pid))) {
      // A crashed process cannot reuse this random filename.
      rmSync(join(dir, file), { force: true })
      rmSync(request, { force: true })
      return []
    }
    return [{ command: match[1], pid, orphan, port: Number(match[4]), path: join(dir, file), request }]
  })
}

export function claimLocalServer(appDir: string, command: 'dev' | 'test' | 'deploy', port: number) {
  const dir = appStateDir(appDir)
  // Publish before checking peers. Even simultaneous starts cannot both win.
  // Each owner removes only its own marker, including on preflight failures.
  const id = randomUUID()
  const marker = (n: number, child?: number) =>
    join(dir, `${command}-${process.pid}-${id}-${n}${child ? '-' + child : ''}.running`)
  const request = join(dir, id + '.stop')
  let path = marker(port)
  writeFileSync(path, '', { flag: 'wx' })
  let timer: ReturnType<typeof setInterval> | undefined
  function release() {
    clearInterval(timer)
    rmSync(path, { force: true })
    rmSync(request, { force: true })
  }
  try {
    const other = owners(dir).find((owner) => owner.path !== path)
    if (other) {
      const dev = other.command === 'dev'
      const owner = other.orphan ? 'Vite' : dev ? 'deepspace dev start'
        : other.command === 'test' ? 'deepspace test run' : 'deepspace deploy'
      const address = other.port ? ', port ' + other.port : ''
      throw new Refusal(
        `${owner} (pid ${other.pid}${address}) owns this checkout. ` +
          (other.orphan ? 'Its supervisor exited. Verify and stop the Vite process'
            : dev ? 'Stop it with `deepspace dev stop` here' : 'Wait for it to finish') +
          ' or use a separate checkout. Changing ports alone still shares Vite state and .dev.vars. ' +
          'Only if the owner has exited, remove .deepspace/' + basename(other.path) + '.',
        'local_server_in_use',
        { extra: { owner, pid: other.pid, ...(other.port && { port: other.port }) } },
      )
    }
  } catch (error) {
    release()
    throw error
  }
  return {
    appDir,
    get port() { return port },
    // A Claude preview entry can move us past another reserved port.
    // Keep the stop request tied to the original session throughout.
    setPort(next: number) {
      if (next === port) return
      renameSync(path, marker(next))
      path = marker(next)
      port = next
    },
    // A killed supervisor cannot run its disposer. Keep the claim until
    // both processes are gone, including while Vite is shutting down.
    setChild(pid: number | undefined) {
      const next = marker(port, pid)
      if (next !== path) renameSync(path, next)
      path = next
    },
    onStop(stop: () => void) {
      timer = setInterval(() => {
        if (!existsSync(request)) return
        clearInterval(timer)
        stop()
      }, 200)
      timer.unref()
    },
    [Symbol.dispose]: release,
  }
}

export async function stopLocalDev(appDir: string) {
  const owner = owners(join(appDir, '.deepspace')).find(({ command }) => command === 'dev')
  if (!owner) return { stopped: false }
  if (owner.orphan) {
    throw new Refusal(
      `The supervisor exited but Vite may still be running (pid ${owner.pid}, port ${owner.port}). Verify the process before stopping it. Only if it exited, remove .deepspace/${basename(owner.path)}.`,
      'dev_stop_pending',
    )
  }
  const { request } = owner
  try {
    writeFileSync(request, '', { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const deadline = Date.now() + 10_000
  while (owners(join(appDir, '.deepspace')).some((entry) => entry.request === request)) {
    if (Date.now() >= deadline) {
      throw new Refusal(
        `Stop requested but deepspace dev start (pid ${owner.pid}) has not exited. Check its terminal. Only if it exited, remove .deepspace/${basename(owner.path)}.`,
        'dev_stop_pending',
      )
    }
    await delay(100)
  }
  rmSync(request, { force: true })
  return { stopped: true, pid: owner.pid, port: owner.port }
}
