/**
 * Multi-user Playwright fixture for DeepSpace apps.
 *
 * Usage:
 *
 *   import { test, expect } from 'deepspace/testing'
 *
 *   test('A sends, B sees', async ({ users }) => {
 *     const [a, b] = await users(2)
 *     await a.page.goto('/chat')
 *     await b.page.goto('/chat')
 *     await a.page.getByTestId('message-input').fill('hi')
 *     await a.page.getByTestId('send-message-btn').click()
 *     await expect(b.page.getByText('hi')).toBeVisible()
 *   })
 *
 * `users(N)` leases N available test accounts per worker from
 * `~/.deepspace/test-accounts.json` (created via
 * `deepspace test accounts create`). `users(['Alice', 'Bob'])` picks
 * specific accounts by name.
 *
 * Each user gets a separate browser context with cached storageState
 * (per-account JSON in `~/.deepspace/playwright-states/`). Sign-in
 * happens once per account, not once per test, staying below the auth
 * worker's password sign-in limit.
 *
 * Contexts are auto-closed when the test finishes.
 */

import { test as baseTest, type Browser, type BrowserContext, type Page } from '@playwright/test'
import {
  type TestAccount,
  matchingAccounts,
  findTestAccountByName,
} from './accounts'
import { WorkerAccounts } from './account-leases'
import { ensureStorageState, type EnsureStorageStateOptions } from './storage-state'

export interface MultiplayerUser {
  context: BrowserContext
  page: Page
  email: string
  name: string
  /** Test account user ID, if known from the accounts registry. */
  userId?: string
}

/**
 * Fixture function signature. Pass either a count (`users(2)`) or an
 * array of account names (`users(['Alice', 'Bob'])`). Returns one entry
 * per requested user.
 */
export type UsersFixture = (
  selector: number | string[],
  options?: {
    label?: string
    /** Deliberately reuse the same identities across workers (e.g. read-only tests). */
    shared?: boolean
    /** Sign in again even if the cached session still validates. */
    force?: boolean
  },
) => Promise<MultiplayerUser[]>

interface MultiplayerFixtures {
  users: UsersFixture
}

async function buildUser(
  browser: Browser,
  account: TestAccount,
  baseURL: string,
  options: EnsureStorageStateOptions = {},
): Promise<{ user: MultiplayerUser; cleanup: () => Promise<void> }> {
  const statePath = await ensureStorageState(browser, account, baseURL, options)
  const context = await browser.newContext({ storageState: statePath, baseURL })
  const page = await context.newPage().catch(async (error) => {
    await context.close().catch(() => {})
    throw error
  })
  return {
    user: {
      context,
      page,
      email: account.email,
      name: account.name ?? account.email.split('@')[0],
      userId: account.userId,
    },
    cleanup: async () => {
      await context.close()
    },
  }
}

export const test = baseTest.extend<MultiplayerFixtures, { workerAccounts: WorkerAccounts }>({
  workerAccounts: [async ({}, use) => {
    const pool = new WorkerAccounts()
    try {
      await use(pool)
    } finally {
      pool.close()
    }
  }, { scope: 'worker' }],
  users: async ({ browser, baseURL, workerAccounts }, use) => {
    if (!baseURL) {
      throw new Error(
        '`users` fixture requires a baseURL. Set it on your Playwright config ' +
          '(e.g. `use: { baseURL: "http://localhost:5173" }`) or via the ' +
          'webServer.url shortcut.',
      )
    }

    const cleanups: Array<() => Promise<void>> = []

    const usersFn: UsersFixture = async (selector, options) => {
      const candidates = Array.isArray(selector)
        ? selector.map((name) => findTestAccountByName(name))
        : matchingAccounts(selector, options)
      const count = typeof selector === 'number' ? selector : selector.length
      const accounts = options?.shared
        ? candidates.slice(0, count)
        : workerAccounts.take(candidates, count, baseURL, Array.isArray(selector))

      const results = await Promise.allSettled(
        accounts.map((acct) => buildUser(browser, acct, baseURL, { force: options?.force })),
      )
      for (const result of results) {
        if (result.status === 'fulfilled') cleanups.push(result.value.cleanup)
      }
      return results.map((result) => {
        if (result.status === 'rejected') throw result.reason
        return result.value.user
      })
    }

    try {
      await use(usersFn)
    } finally {
      for (const cleanup of cleanups) await cleanup().catch(() => {})
    }
  },
})

export { expect } from '@playwright/test'
