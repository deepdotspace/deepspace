import { describe, expect, it } from 'vitest'
import { deepSpaceAgentErrorSummary } from '../agent'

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
