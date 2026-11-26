export type StartupSessionDecision = 'claim' | 'allow' | 'replaced'

function decodeBase64UrlUtf8(value: string): string {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')
  const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

export function extractSessionId(accessToken: string): string | null {
  try {
    const parts = accessToken.split('.')
    if (parts.length !== 3) return null
    const payload = JSON.parse(decodeBase64UrlUtf8(parts[1])) as { session_id?: unknown }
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
