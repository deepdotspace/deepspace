import { expect, test } from '@playwright/test'

test('an interrupted answer stays out of the next documentation request', async ({ page }) => {
  const history: unknown[] = []
  await page.route('**/docs/api/ai', async (route) => {
    history.push(route.request().postDataJSON().messages)
    const body = history.length === 1
      ? 'data: {"type":"text-delta","delta":"Partial"}\n\ndata: {"type":"finish","finishReason":"error"}\n\n'
      : 'data: {"type":"text-delta","delta":"Complete answer"}\n\ndata: [DONE]\n\n'
    await route.fulfill({ contentType: 'text/event-stream', body })
  })
  await page.goto('/docs')
  await expect(page.locator('#deepspace-documentation-root')).toHaveAttribute('data-documentation-hydrated', 'true')
  const launcher = page.locator('.documentation-assistant-launcher input')
  await launcher.fill('First question')
  await launcher.press('Enter')
  await expect(page.locator('.documentation-assistant-message.is-error')).toContainText('Stream error')
  const composer = page.getByLabel('Ask a documentation question')
  await composer.fill('Next question')
  await composer.press('Enter')
  await expect(page.locator('.documentation-assistant-message').last()).toContainText('Complete answer')
  expect(history).toEqual([[], []])
})
