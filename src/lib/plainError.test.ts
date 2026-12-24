import { describe, expect, it } from 'vitest'
import { plainError } from './plainError'

describe('plainError', () => {
  it('replaces a failed query with a sentence that carries none of its values', () => {
    const shown = plainError(new Error('Failed query: insert into "dividends" values ($1)\nparams: 19125'))
    expect((shown as Error).message).not.toMatch(/insert|19125/)
  })

  it('leaves every other error alone, a redirect included', () => {
    const refused = new Error('Those trades are not all on 2026-11-27.')
    const redirect = { to: '/signin' }
    expect(plainError(refused)).toBe(refused)
    expect(plainError(redirect)).toBe(redirect)
  })
})
