import { describe, expect, it } from 'vitest'
import { decideStartupSession, extractSessionId, shouldExitForSessionUpdate } from './single-session-policy'

function jwt(payload: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `header.${encoded}.signature`
}

describe('single session policy', () => {
  it('extracts session_id from access token', () => {
    expect(extractSessionId(jwt({ sub: 'u1', session_id: 's1' }))).toBe('s1')
  })

  it('rejects tokens without session_id', () => {
    expect(extractSessionId(jwt({ sub: 'u1' }))).toBeNull()
    expect(extractSessionId('invalid')).toBeNull()
  })

  it('claims only when the user has no active-session row yet', () => {
    expect(decideStartupSession(null, 's1')).toBe('claim')
    expect(decideStartupSession('s1', 's1')).toBe('allow')
    expect(decideStartupSession('s2', 's1')).toBe('replaced')
  })

  it('exits only when realtime announces a different session', () => {
    expect(shouldExitForSessionUpdate('s1', 's2')).toBe(true)
    expect(shouldExitForSessionUpdate('s1', 's1')).toBe(false)
    expect(shouldExitForSessionUpdate('s1', null)).toBe(false)
  })
})
