import { describe, expect, it } from 'vitest'
import { deepSpaceAgentErrorMessage, deepSpaceAgentErrorSummary } from '../agent-errors'

const providerError = (body: unknown, statusCode = 403) =>
  Object.assign(new Error('provider error'), { name: 'AI_APICallError', statusCode, responseBody: JSON.stringify(body) })

describe('deepSpaceAgentErrorSummary', () => {
  it('names a region block instead of leaving it to look like an auth error', () => {
    const summary = deepSpaceAgentErrorSummary(providerError({ error: { code: 'unsupported_country_region_territory', message: 'Country, region, or territory not supported' } }))
    expect(summary).toContain('upstreamCode=unsupported_country_region_territory')
    expect(summary).toContain('hint=provider_region_blocked')
  })

  it('suggests a policy block for a bare forbidden', () => {
    const summary = deepSpaceAgentErrorSummary(providerError({ error: { type: 'forbidden', message: 'Request not allowed' } }))
    expect(summary).toContain('hint=provider_refused')
  })

  it('adds no hint for other provider errors', () => {
    const summary = deepSpaceAgentErrorSummary(providerError({ error: { type: 'overloaded_error', message: 'Overloaded' } }, 529))
    expect(summary).not.toContain('hint=')
  })

  it('does not call any mention of a region a region block', () => {
    const summary = deepSpaceAgentErrorSummary(
      providerError({ error: { type: 'invalid_request_error', message: 'Model not deployed in region us-east5' } }, 400),
    )
    expect(summary).not.toContain('hint=')
  })
})

describe('safe model failure messages', () => {
  it('bounds cycles and very wide retry lists before inspecting provider details', () => {
    const error = { name: 'AI_RetryError', errors: Array(200_000).fill({ statusCode: 500 }) }
    error.errors[0] = error
    error.errors[1] = { statusCode: 402 }
    expect(deepSpaceAgentErrorMessage(error)).toMatch(/billing.*402/)
    expect(deepSpaceAgentErrorSummary(error)).toContain('status=402')
  })

  it.each([
    'private detail',
    new Error('private detail'),
    Object.assign(new Error('private detail'), { name: 'AI_TypeValidationError' }),
    Object.assign(new Error('private detail'), { name: 'AI_StreamProviderError' }),
  ])('does not copy arbitrary provider messages to logs or SSE', (error) => {
    expect(deepSpaceAgentErrorMessage(error)).toBe('The assistant could not complete this response.')
    expect(deepSpaceAgentErrorSummary(error)).not.toContain('private detail')
  })

  it('identifies wrapped 402s without including balances or naming a payer', () => {
    const error = new Error('retry exhausted', { cause: providerError({ available: 99 }, 402) })
    const message = deepSpaceAgentErrorMessage(error)
    expect(message).toContain('402')
    expect(message).not.toMatch(/99|retry exhausted|your account/)
  })
})
