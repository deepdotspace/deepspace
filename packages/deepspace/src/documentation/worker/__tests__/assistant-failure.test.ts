import { describe, expect, it } from 'vitest'
import { deepSpaceAgentErrorMessage } from '../../../server/utils/agent-errors'

describe('documentation assistant failure messages', () => {
  it('identifies wrapped billing failures without attributing a specific payer', () => {
    const direct = { name: 'AI_APICallError', statusCode: 402 }
    const retried = { name: 'AI_RetryError', lastError: { statusCode: 402 } }
    const wrapped = new Error('stream failed', { cause: { errors: [{ statusCode: 402 }] } })
    for (const error of [direct, retried, wrapped]) {
      expect(deepSpaceAgentErrorMessage(error, 'documentation')).toMatch(/billing.*402/)
    }
  })

  it('keeps the generic message for every other failure', () => {
    expect(deepSpaceAgentErrorMessage({ statusCode: 503 }, 'documentation')).toBe(
      'The documentation assistant could not complete this response.',
    )
    expect(deepSpaceAgentErrorMessage(new Error('boom'), 'documentation')).toBe(
      'The documentation assistant could not complete this response.',
    )
  })
})
