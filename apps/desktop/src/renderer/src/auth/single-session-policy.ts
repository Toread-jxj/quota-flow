export type StartupSessionDecision = 'claim' | 'allow' | 'replaced'

export function extractSessionId(accessToken: string): string | null {
  try {
    const parts = accessToken.split('.')
    if (parts.length !== 3) return null
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { session_id?: unknown }
    return typeof payload.session_id === 'string' && payload.session_id ? payload.session_id : null
  } catch {
    return null
  }
}

export function decideStartupSession(activeSessionId: string | null, currentSessionId: string): StartupSessionDecision {
  if (!activeSessionId) return 'claim'
  return activeSessionId === currentSessionId ? 'allow' : 'replaced'
}

export function shouldExitForSessionUpdate(currentSessionId: string, activeSessionId: string | null): boolean {
  return Boolean(activeSessionId && activeSessionId !== currentSessionId)
}
