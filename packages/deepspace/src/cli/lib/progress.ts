import { AsyncLocalStorage } from 'node:async_hooks'
import * as p from '@clack/prompts'
import { displayLines } from './cli-format'

// Keep the progress channel local to the running command. In JSON mode even
// nested helpers and spinners must leave stdout to the result writer.
const machineProgress = new AsyncLocalStorage<boolean>()

export function withProgress<T>(json: boolean, run: () => T): T {
  return machineProgress.run(json, run)
}

export function progressToStderr(): boolean {
  return machineProgress.getStore() === true
}

function log(level: 'info' | 'warn' | 'success') {
  return (message: string) => {
    if (progressToStderr()) console.error(displayLines(message))
    else p.log[level](message)
  }
}

export const progress = { info: log('info'), warn: log('warn'), success: log('success') }
