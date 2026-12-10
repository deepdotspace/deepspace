import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import postcss, { type Rule } from 'postcss'
import tailwind from '@tailwindcss/postcss'
import { beforeAll, describe, expect, it } from 'vitest'

const PACKAGE_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const FOCUS_CSS = `${PACKAGE_ROOT}focus.css`

// focus.css compiled the way an app's build compiles it (Tailwind, then its
// production optimizer), and checked on the rules that come out.
describe('deepspace/focus.css', () => {
  let rules: Array<{ selector: string; css: string }>
  beforeAll(async () => {
    const input = [
      '@import "tailwindcss" source(none);',
      `@import "${FOCUS_CSS}";`,
      '@theme { --color-ring: #2563eb; --color-background: #ffffff; }',
      '@source inline("focus-ring:underline focus-ring-none outline-none");',
    ].join('\n')
    const out = await postcss([tailwind({ base: PACKAGE_ROOT, optimize: { minify: false } })]).process(input, {
      from: `${PACKAGE_ROOT}app.css`,
    })
    rules = []
    postcss.parse(out.css).walkRules((rule: Rule) => {
      rules.push({ selector: rule.selector, css: rule.nodes.map((node) => node.toString()).join('; ') })
    })
  }, 30_000)

  const matching = (test: (selector: string) => boolean) => rules.filter((rule) => test(rule.selector))

  it('compiles to plain rules: nothing nested is left for a browser to drop', () => {
    expect(rules.length).toBeGreaterThan(0)
    for (const rule of rules) expect(rule.selector, rule.css).not.toContain('&')
  })

  it('sets the outline and its offset outside :focus-visible, so focus only turns its style on', () => {
    const atRest = matching((selector) => selector.includes('a[href]') || selector.includes('textarea')).filter((rule) =>
      rule.css.includes('outline-offset: -2px'),
    )
    expect(atRest).toHaveLength(2)
    for (const rule of atRest) {
      expect(rule.selector).not.toContain(':focus-visible')
      expect(rule.css).toContain('outline: 2px none var(--color-ring)')
    }
  })

  it('draws the ring and its band on click controls only for keyboard focus, on text fields for any focus', () => {
    const clickRing = matching((selector) => selector.includes('a[href]') && selector.includes('html:not([data-pointer-focus])'))
    expect(clickRing).toHaveLength(1)
    expect(clickRing[0].css).toContain('outline-style: solid')
    expect(clickRing[0].css).toContain('--tw-inset-ring-shadow: inset 0 0 0 4px')
    const clickPointer = matching((selector) => selector.includes('a[href]') && selector.endsWith(':focus-visible') && !selector.includes('data-pointer-focus'))
    expect(clickPointer).toHaveLength(1)
    expect(clickPointer[0].css).toBe('outline-style: none')
    const fieldRing = matching((selector) => selector.includes('textarea') && selector.includes(':focus-visible'))
    expect(fieldRing).toHaveLength(1)
    expect(fieldRing[0].selector).not.toContain('data-pointer-focus')
    expect(fieldRing[0].css).toContain('outline-style: solid')
  })

  it('offers the focus-ring variant and a focus-ring-none utility that clears outline and band', () => {
    const variant = matching((selector) => selector.startsWith('.focus-ring\\:underline'))
    expect(variant).toHaveLength(1)
    expect(variant[0].selector).toContain(':where(html:not([data-pointer-focus]) *):focus-visible')
    const none = matching((selector) => selector === '.focus-ring-none')
    expect(none).toHaveLength(1)
    expect(none[0].css).toContain('outline: none')
    expect(none[0].css).toContain('--tw-inset-ring-shadow: 0 0 #0000')
  })

  it('is published at deepspace/focus.css, next to its script at deepspace/focus', () => {
    const manifest = JSON.parse(readFileSync(`${PACKAGE_ROOT}package.json`, 'utf8')) as {
      exports: Record<string, unknown>
      files: string[]
    }
    expect(manifest.exports['./focus.css']).toBe('./focus.css')
    expect(manifest.exports['./focus']).toMatchObject({ import: './dist/focus.js' })
    expect(manifest.files).toContain('focus.css')
  })
})
