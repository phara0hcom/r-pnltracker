import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchUsdTtb, hasQuotableTicker } from './providers'

describe('hasQuotableTicker', () => {
  it('accepts 東証 four-digit codes', () => {
    expect(hasQuotableTicker('8411', 'JP_EQUITY')).toBe(true)
    // ETFs are ordinary listed codes, not a special case.
    expect(hasQuotableTicker('1459', 'JP_EQUITY')).toBe(true)
  })

  it('accepts the alphanumeric codes issued since 2024', () => {
    expect(hasQuotableTicker('130A', 'JP_EQUITY')).toBe(true)
  })

  it('rejects funds outright, whatever they are named', () => {
    // The blocker is structural: Rakuten's exports carry no fund code, and no
    // free source resolves 基準価額 from a fund's name.
    expect(hasQuotableTicker('eMAXIS Slim 米国株式(S&P500)', 'FUND')).toBe(false)
    expect(hasQuotableTicker('楽天・プラス・日経225インデックス・ファンド', 'FUND')).toBe(false)
    // Even a fund whose name happens to look like a code stays excluded.
    expect(hasQuotableTicker('1234', 'FUND')).toBe(false)
  })

  it('rejects a JP name that is not a listing code', () => {
    expect(hasQuotableTicker('日経225', 'JP_EQUITY')).toBe(false)
    expect(hasQuotableTicker('', 'JP_EQUITY')).toBe(false)
    expect(hasQuotableTicker('84115', 'JP_EQUITY')).toBe(false)
  })

  it('accepts US tickers including a share class', () => {
    expect(hasQuotableTicker('AAPL', 'US_EQUITY')).toBe(true)
    expect(hasQuotableTicker('BRK B', 'US_EQUITY')).toBe(true)
    expect(hasQuotableTicker('KO', 'US_EQUITY')).toBe(true)
  })

  it('rejects a US company display name', () => {
    // The statement parser can mint instruments keyed by name; those must never
    // reach a provider.
    expect(hasQuotableTicker('ADVANCED M D INC', 'US_EQUITY')).toBe(false)
  })
})

describe('fetchUsdTtb', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const page = (asOf: string, tts: string, ttb: string) =>
    `<h2>As of ${asOf}\n</h2><td>US Dollar</td><td class="t_center">USD</td>\n` +
    `<td class="t_right">${tts} </td>\n<td class="t_right">${ttb} </td>`

  /** Answers as the site does: a day it has no rates for gets today's page. */
  const serve = (pages: Record<string, string>) => {
    const fetched = vi.fn((url: string) => {
      const id = /id=(\d+)/.exec(url)![1]!
      return Promise.resolve(new Response(pages[id] ?? page('December 24, 2026', '162.87', '160.87')))
    })
    vi.stubGlobal('fetch', fetched)
    return fetched
  }

  it('reads the TTB, not the TTS beside it', async () => {
    serve({ '261130': page('November 30, 2026', '160.52', '158.52') })
    expect(await fetchUsdTtb('2026-11-30')).toBe('158.52')
  })

  it('takes the last business day for a weekend, without asking for the weekend', async () => {
    const fetched = serve({ '261127': page('November 27, 2026', '160.40', '158.40') })
    expect(await fetchUsdTtb('2026-11-29')).toBe('158.40')
    expect(fetched).toHaveBeenCalledTimes(1)
  })

  it("does not take today's rate for a holiday the site answers with today's page", async () => {
    // 2026-11-23 is 勤労感謝の日, a Monday.
    serve({ '261120': page('November 20, 2026', '160.10', '158.10') })
    expect(await fetchUsdTtb('2026-11-23')).toBe('158.10')
  })

  it('gives up on a failed request rather than settling for an earlier day', async () => {
    const fetched = vi.fn(() => Promise.resolve(new Response('', { status: 503 })))
    vi.stubGlobal('fetch', fetched)
    expect(await fetchUsdTtb('2026-11-30')).toBeNull()
    expect(fetched).toHaveBeenCalledTimes(1)
  })
})
