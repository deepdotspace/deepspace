import { describe, expect, it } from 'vitest'
import { assistantFailureMessage } from '../assistant-routes'

describe('assistantFailureMessage', () => {
  it('tells an asker who is out of credits so, wherever the 402 sits in the error chain', () => {
    const direct = { name: 'AI_APICallError', statusCode: 402 }
    const retried = { name: 'AI_RetryError', lastError: { statusCode: 402 } }
    const wrapped = new Error('stream failed', { cause: { errors: [{ statusCode: 402 }] } })
    for (const error of [direct, retried, wrapped]) {
      expect(assistantFailureMessage(error)).toMatch(/out of AI credits/)
    }
  })

  it('keeps the generic message for every other failure', () => {
    expect(assistantFailureMessage({ statusCode: 503 })).toBe(
      'The documentation assistant could not complete this response.',
    )
    expect(assistantFailureMessage(new Error('boom'))).toBe(
      'The documentation assistant could not complete this response.',
    )
  })
})
