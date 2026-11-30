import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureFreshSession } from './session'
import { getAuthService } from './service'

vi.mock('./service', () => ({
  getAuthService: vi.fn(),
  toTokens: (session: { access_token: string; refresh_token: string; expires_at?: number }) => ({
    accessToken: session.access_token,
    refreshToken: session.refresh_token,
    expiresAt: session.expires_at ?? 0
  })
}))

describe('ensureFreshSession', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('window', {
      api: {
        auth: {
          clearSession: vi.fn().mockResolvedValue(undefined),
          setSession: vi.fn().mockResolvedValue(undefined)
        }
      }
    })
  })

  it('refreshes only once when callers arrive concurrently', async () => {
    let releaseRefresh!: () => void
    const refresh = vi.fn(
      () =>
        new Promise<{ access_token: string; refresh_token: string; expires_at: number }>((resolve) => {
          releaseRefresh = () => resolve({ access_token: 'new-access', refresh_token: 'new-refresh', expires_at: 200 })
        })
    )
    const auth = {
      getSession: vi.fn().mockResolvedValue({ expires_at: 100 }),
      refreshSession: refresh
    }
    vi.mocked(getAuthService).mockReturnValue(auth as never)

    const first = ensureFreshSession()
    const second = ensureFreshSession()
    await Promise.resolve()
    await Promise.resolve()
    expect(refresh).toHaveBeenCalledTimes(1)

    releaseRefresh()
    await expect(Promise.all([first, second])).resolves.toEqual([
      { ok: true, refreshed: true },
      { ok: true, refreshed: true }
    ])
  })
})
