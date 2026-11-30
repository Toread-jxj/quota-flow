import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(process.cwd(), 'src/renderer/src')

function read(relativePath: string): string {
  return readFileSync(resolve(root, relativePath), 'utf8')
}

describe('desktop auth lifecycle policy', () => {
  it('allows useAuth only at the application root', () => {
    const files = [
      'App.tsx',
      'hooks/useJobs.ts',
      'hooks/useProviders.ts',
      'components/Dashboard.tsx',
      'components/Providers.tsx',
      'components/History.tsx'
    ]
    const callers = files.filter((file) => /\buseAuth\(\)/.test(read(file)))
    expect(callers).toEqual(['App.tsx'])
  })

  it('routes the auth timer through the shared session refresh lock', () => {
    const useAuth = read('hooks/useAuth.ts')
    expect(useAuth).not.toContain('await auth.refreshSession()')
    expect(useAuth).toContain('await ensureFreshSession()')
  })
})
