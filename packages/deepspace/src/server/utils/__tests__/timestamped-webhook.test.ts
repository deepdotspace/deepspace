import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { verifyTimestampedWebhook } from '../timestamped-webhook'

const time = 1_800_000_000
const secret = 'fixture-signing-secret'
const body = new TextEncoder().encode('{"text": "你好 🌎"}\n').buffer
function header(at: number, bytes = body) {
  const digest = createHmac('sha256', secret)
    .update(`${at}.`)
    .update(new Uint8Array(bytes))
    .digest('hex')
  return `t=${at},v1=${digest}`
}

describe('verifyTimestampedWebhook', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('checks the unmodified bytes against a separately signed delivery', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(time * 1000)
    expect(await verifyTimestampedWebhook(body, header(time), secret)).toBe(true)
    expect(await verifyTimestampedWebhook(body.slice(0, -1), header(time), secret)).toBe(false)
    expect(await verifyTimestampedWebhook(body, header(time), 'wrong')).toBe(false)
    expect(await verifyTimestampedWebhook(body, header(time), undefined)).toBe(false)
    expect(await verifyTimestampedWebhook(body, header(time), '   ')).toBe(false)
    const changed = header(time).replace(String(time), String(time + 1))
    expect(await verifyTimestampedWebhook(body, changed, secret)).toBe(false)
  })

  it('verifies opaque bytes without decoding and leaves replay detection to the caller', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(time * 1000)
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0xff, 0, 13, 10]).buffer
    const signature = header(time, bytes).replace(',', ', \t')
    expect(await verifyTimestampedWebhook(bytes, signature, secret)).toBe(true)
    expect(await verifyTimestampedWebhook(bytes, signature, secret)).toBe(true)
    const reencoded = new TextEncoder().encode(new TextDecoder().decode(bytes)).buffer
    expect(await verifyTimestampedWebhook(reencoded, signature, secret)).toBe(false)
  })

  it('bounds clock skew in both directions', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(time * 1000)
    for (const offset of [-301, -300, -299, 299, 300, 301]) {
      expect(await verifyTimestampedWebhook(body, header(time + offset), secret)).toBe(
        Math.abs(offset) < 300,
      )
    }
  })

  it('rejects missing, ambiguous and malformed headers', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(time * 1000)
    for (const invalid of [
      null,
      '',
      't=NaN,v1=abc',
      header(time).replace(',', ',\r\n '),
      header(time).replace(',', ',\u00a0'),
      header(time) + ',v2=ignored',
      header(time).slice(0, -2),
      header(time) + ',t=' + time,
      header(time) + ',v1=' + 'a'.repeat(64),
      header(time).replace('v1=', 'v1=z').slice(0, -1),
    ]) {
      expect(await verifyTimestampedWebhook(body, invalid, secret)).toBe(false)
    }
  })
})
