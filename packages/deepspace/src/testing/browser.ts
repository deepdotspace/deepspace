import type { Page, Request, Response } from '@playwright/test'
import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

/**
 * Share this with the CLI preflight so a container's existing Chromium can be
 * used without downloading Playwright's browser. Older app configs can adopt
 * it with `use: { launchOptions: chromiumLaunchOptions() }`.
 */
export function chromiumLaunchOptions(): { executablePath?: string } {
  const executablePath = process.env.DEEPSPACE_TEST_BROWSER_EXECUTABLE_PATH
  if (!executablePath) return {}

  try {
    if (!isAbsolute(executablePath) || !statSync(executablePath).isFile()) throw new Error()
    accessSync(executablePath, constants.X_OK)
  } catch {
    throw new Error(
      'DEEPSPACE_TEST_BROWSER_EXECUTABLE_PATH must name an existing executable file using an absolute path. ' +
        'Point it to your installed Chromium/Chrome, or unset it to use the Playwright-managed browser.',
    )
  }
  return { executablePath }
}

/**
 * Navigate a fresh Playwright page and inspect the responses for its actual
 * HTML, entry modules and stylesheets. This runs the app. Use a public,
 * read-only route. The result omits URLs, query strings and response bodies.
 * A matching CF-Ray suffix identifies a location, not a single machine.
 */
export async function probePageAssets(page: Page, url: string) {
  // Track actual main-frame requests, including transitive module imports
  // which never appear in the DOM. Headers alone can precede a broken body.
  const assets = new Map<Request, Response | null>()
  function observe(request: Request, response: Response | null) {
    if (!['script', 'stylesheet'].includes(request.resourceType())) return
    if (request.serviceWorker() || request.frame() !== page.mainFrame()) return
    assets.set(request, response ?? assets.get(request) ?? null)
  }
  const received = (response: Response) => observe(response.request(), response)
  const failed = (request: Request) => observe(request, null)
  page.on('response', received)
  page.on('requestfailed', failed)
  try {
    const documentResponse = await page.goto(url, { waitUntil: 'load' })
    const entryFailed = await page.locator('[data-entry-failed]').count() > 0
    const references = await page.locator('script[type="module"][src], link[rel~="stylesheet"][href]').evaluateAll(
      (elements) => elements.map((element) => element instanceof HTMLScriptElement
        ? { kind: 'script' as const, url: element.src }
        : { kind: 'style' as const, url: (element as HTMLLinkElement).href }),
    )
    const checks = [assetCheck('document', documentResponse)]
    // Fragments distinguish module identities in the DOM, but never go on
    // the wire. Preserve query strings, which can select different bytes.
    const requestUrl = (value: string) => value.split('#', 1)[0]
    const observed = new Set<string>()
    for (const [request, response] of assets) {
      if (request.redirectedTo()) continue
      for (let source: Request | null = request; source; source = source.redirectedFrom()) {
        observed.add(requestUrl(source.url()))
      }
      checks.push(assetCheck(request.resourceType() === 'script' ? 'script' : 'style', response))
    }
    for (const ref of references) {
      if (!observed.has(requestUrl(ref.url))) checks.push(assetCheck(ref.kind, null))
    }
    const locations = new Set(checks.map((check) => check.location).filter(Boolean))
    const sameLocation = locations.size > 1 ? false : checks.some((check) => !check.location) ? null : true
    return {
      ok: !entryFailed && references.some(({ kind }) => kind === 'script') && checks.every((check) => check.ok),
      sameLocation,
      checks,
    }
  } finally {
    page.off('response', received)
    page.off('requestfailed', failed)
  }
}

function assetCheck(kind: 'document' | 'script' | 'style', response: Response | null) {
  const headers = response?.headers()
  const location = /-([A-Z]{3})$/.exec(headers?.['cf-ray'] ?? '')?.[1] ?? null
  const mime = headers?.['content-type']?.split(';')[0].trim().toLowerCase()
  const typeMatches = kind === 'script'
    ? /^(text|application)\/(javascript|ecmascript)$/.test(mime ?? '')
    : mime === (kind === 'style' ? 'text/css' : 'text/html')
  const status = response?.status() ?? null
  return { kind, status, location, ok: status === 200 && typeMatches && !response?.request().failure() }
}
