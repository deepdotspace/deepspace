import { afterEach, describe, expect, it, vi } from 'vitest'

// Force the real (clack) spinner branch and capture its calls: createSpinner
// only uses p.spinner() when stdout is a TTY, and the Windows abort this guard
// prevents is specific to that real spinner.
const stub = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn(), message: vi.fn() }))
vi.mock('@clack/prompts', () => ({ spinner: () => stub }))

import { createSpinner, stopActiveSpinner } from '../spinner'
import { progress, withProgress } from '../progress'

const origIsTTY = process.stdout.isTTY
function forceTTY(): void {
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
}

afterEach(() => {
  Object.defineProperty(process.stdout, 'isTTY', { value: origIsTTY, configurable: true })
  stub.start.mockClear()
  stub.stop.mockClear()
  stub.message.mockClear()
})

describe('stopActiveSpinner (Windows clean-exit guard)', () => {
  it('stops the spinner that is currently painting so exit() cannot abort', () => {
    forceTTY()
    const s = createSpinner()
    s.start('working…')
    expect(stub.start).toHaveBeenCalledWith('working…')
    stopActiveSpinner()
    expect(stub.stop).toHaveBeenCalledTimes(1)
  })

  it('is a no-op once the spinner has already been stopped (idempotent)', () => {
    forceTTY()
    const s = createSpinner()
    s.start()
    s.stop('done')
    stub.stop.mockClear()
    stopActiveSpinner()
    expect(stub.stop).not.toHaveBeenCalled()
  })

  it('does nothing and never throws when no spinner is active', () => {
    expect(() => stopActiveSpinner()).not.toThrow()
  })
})

describe('non-TTY progress', () => {
  it('prints one bounded line per phase so agent/CI logs receive live feedback', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
    const lines: string[] = []
    const log = vi.spyOn(console, 'log').mockImplementation((value?: unknown) => {
      lines.push(String(value))
    })
    try {
      const progress = createSpinner()
      progress.start('Preparing…')
      progress.message('Transferring…')
      progress.stop('Done.')
    } finally {
      log.mockRestore()
    }
    expect(lines).toEqual(['Preparing…', 'Transferring…', 'Done.'])
  })

  it('sends JSON progress to stderr only for the active command, even in a TTY', async () => {
    forceTTY()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await withProgress(true, async () => {
        const spinner = createSpinner()
        spinner.start('Preparing…')
        await Promise.resolve()
        progress.warn('Retrying…')
        spinner.stop('Done.')
      })
      expect(stub.start).not.toHaveBeenCalled()
      expect(log.mock.calls).toEqual([['Preparing…'], ['Retrying…'], ['Done.']])
      createSpinner().start('human')
      expect(stub.start).toHaveBeenCalledWith('human')
      stopActiveSpinner()
    } finally {
      log.mockRestore()
    }
  })
})
