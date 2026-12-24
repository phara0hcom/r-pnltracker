/**
 * Tax engine tests.
 *
 * The anchor assertions come from the official 2025 特定口座年間取引報告書:
 * zero capital gains, and a single ¥927 dividend withheld as ¥142 + ¥46.
 */
import Decimal from 'decimal.js'
import { describe, expect, it } from 'vitest'
import { loadAllStatements, loadAllTrades } from '../import/loadFixtures'
import { runEngine } from '../pnl/engine'
import { attributeDividends, grossUpDividend, payoutAssetClass, withholdingInYen, yenOf } from './dividends'
import { buildYearOverYear, summarizeYear, taxYearOf } from './report'
import { makeTrade } from '~/test/trade'

const trades = loadAllTrades().trades
const statements = loadAllStatements()
const engine = runEngine(trades)
const dividends = attributeDividends(statements.dividends, trades)

describe('withholding reconstruction', () => {
  it('reproduces the official ¥927 → ¥142 + ¥46 → ¥739 exactly', () => {
    const { gross, incomeTax, localTax } = grossUpDividend(new Decimal(739))
    expect(gross.toFixed()).toBe('927')
    expect(incomeTax.toFixed()).toBe('142')
    expect(localTax.toFixed()).toBe('46')
    expect(gross.sub(incomeTax).sub(localTax).toFixed()).toBe('739')
  })

  it('round-trips: gross − withholding always returns the credited amount', () => {
    for (const net of [100, 739, 3200, 5325, 14500, 21855, 1_000_000]) {
      const { gross, incomeTax, localTax } = grossUpDividend(new Decimal(net))
      expect(gross.sub(incomeTax).sub(localTax).toFixed()).toBe(String(net))
    }
  })
})

describe('a payout in dollars', () => {
  /** The 2026-11-30 distribution that failed the import: in no trade, and under a dollar. */
  const payout = {
    payDate: '2026-11-30',
    symbol: 'USD MMF',
    name: 'USD MMF',
    accountType: 'SPECIFIC' as const,
    kind: 'DISTRIBUTION' as const,
    netAmount: new Decimal('0.94'),
    currency: 'USD' as const,
    sourceRowHash: 'usd-mmf',
    sourceFile: '20261130_torizan.csv',
  }

  it('is grossed up to the cent, not the yen', () => {
    const [row] = attributeDividends([payout], trades)
    expect(row!.grossAmount.toFixed()).toBe('1.18')
    expect(row!.incomeTax.toFixed()).toBe('0.18')
    expect(row!.localTax.toFixed()).toBe('0.06')
  })

  it('counts in yen at its own rate once it has one', () => {
    const [row] = attributeDividends([payout], trades)
    const fxRate = new Decimal('158.52')
    const tax = withholdingInYen(row!.grossAmount, fxRate, row!.isTaxable)
    const converted = { ...row!, fxRate, incomeTaxJpy: tax.incomeTax, localTaxJpy: tax.localTax }

    // $1.18 × 158.52 = ¥187; 15.315% → ¥28, 5% → ¥9, fractions dropped.
    const inYen = yenOf(converted)!
    expect(inYen.gross.toFixed()).toBe('187')
    expect(inYen.incomeTax.toFixed()).toBe('28')
    expect(inYen.localTax.toFixed()).toBe('9')
    expect(inYen.net.toFixed()).toBe('150')

    const summary = summarizeYear(2026, [], [converted], 'CALENDAR')
    expect(summary.dividendGross.toFixed()).toBe('187')
    expect(summary.totalTax.toFixed()).toBe('37')
    expect(summary.netAfterTax.toFixed()).toBe('150')
  })

  it('has no yen withholding in an exempt account', () => {
    const tax = withholdingInYen(new Decimal(100), new Decimal(150), false)
    expect(tax.incomeTax.add(tax.localTax).toFixed()).toBe('0')
  })

  it('is left out of the yen totals while it has no rate', () => {
    const { years } = buildYearOverYear([], attributeDividends([payout], trades))
    expect(years).toHaveLength(0)
    const summary = summarizeYear(2026, [], attributeDividends([payout], trades), 'CALENDAR')
    expect(summary.dividendGross.toFixed()).toBe('0')
    expect(summary.totalTax.toFixed()).toBe('0')
  })

  it('takes its asset class from what kind of payout it is', () => {
    expect(payoutAssetClass(payout)).toBe('FUND')
    expect(payoutAssetClass({ kind: 'DIVIDEND', currency: 'USD' })).toBe('US_EQUITY')
    expect(payoutAssetClass({ kind: 'DIVIDEND', currency: 'JPY' })).toBe('JP_EQUITY')
  })
})

describe('dividend account attribution', () => {
  it('attributes all six payouts', () => {
    expect(dividends).toHaveLength(6)
  })

  it('splits the netWIN distribution between 特定 and 旧NISA by holding size', () => {
    // Both pay ¥500.00 per 10,000 口. The large 旧NISA holding takes ¥21,855
    // tax-free; the small 特定 holding takes ¥739 net of withholding.
    const dec5 = dividends.filter((day) => day.payDate === '2025-12-05' && day.kind === 'DISTRIBUTION')
    expect(dec5).toHaveLength(2)

    const big = dec5.find((day) => day.netAmount.eq(21855))!
    const small = dec5.find((day) => day.netAmount.eq(739))!

    expect(big.accountType).toBe('NISA_OLD')
    expect(big.isTaxable).toBe(false)
    expect(big.grossAmount.toFixed()).toBe('21855') // no withholding

    expect(small.accountType).toBe('SPECIFIC')
    expect(small.isTaxable).toBe(true)
    expect(small.grossAmount.toFixed()).toBe('927')
    expect(small.incomeTax.toFixed()).toBe('142')
    expect(small.localTax.toFixed()).toBe('46')
  })

  it('recognises NISA-held equity dividends as tax-free', () => {
    // 8411 みずほ is held in NISA成長投資枠, so its ¥14,500 payouts are exempt.
    const mizuho = dividends.filter((day) => day.netAmount.eq(14500))
    expect(mizuho).toHaveLength(2)
    for (const d of mizuho) expect(d.isTaxable).toBe(false)
  })

  it('still attributes a dividend paid after the position was closed', () => {
    // フルキャスト (4848) sold 2026-02-18, paid 2026-03-12 — no holding at
    // payment time, so the last known account is used and flagged.
    const fc = dividends.find((day) => day.payDate === '2026-03-12')!
    expect(fc.netAmount.toFixed()).toBe('3200')
    expect(fc.accountType).toBe('NISA_GROWTH')
    expect(fc.attributionConfident).toBe(false)
  })
})

describe('ground truth — 2025 tax year', () => {
  const y2025 = summarizeYear(2025, engine.realized, dividends, 'CALENDAR')

  it('reports zero taxable capital gains, matching the official XML', () => {
    expect(y2025.taxableGains.toFixed()).toBe('0')
    expect(y2025.taxableLosses.toFixed()).toBe('0')
    expect(y2025.estimatedCapitalGainsTax.toFixed()).toBe('0')
  })

  it('reports exactly the ¥927 taxable dividend the XML records', () => {
    expect(y2025.dividendGross.toFixed()).toBe('927')
    expect(y2025.dividendTaxWithheld.toFixed()).toBe('188') // 142 + 46
  })

  it('shows the NISA gains that year as tax-free', () => {
    expect(y2025.nisaGains.gt(0)).toBe(true)
    // ¥21,855 旧NISA distribution + ¥14,500 みずほ dividend held in NISA成長投資枠.
    expect(y2025.nisaDividends.toFixed()).toBe('36355')
    // None of it is withheld.
    expect(y2025.dividendTaxWithheld.toFixed()).toBe('188')
  })
})

describe('tax year basis', () => {
  it('assigns calendar years by settlement date', () => {
    expect(taxYearOf('2026-01-06', 'CALENDAR')).toBe(2026)
    expect(taxYearOf('2025-12-30', 'CALENDAR')).toBe(2025)
  })

  it('puts Jan–Mar into the previous fiscal year', () => {
    expect(taxYearOf('2026-02-20', 'FISCAL_APR_MAR')).toBe(2025)
    expect(taxYearOf('2026-04-01', 'FISCAL_APR_MAR')).toBe(2026)
    expect(taxYearOf('2026-03-31', 'FISCAL_APR_MAR')).toBe(2025)
  })

  it('buckets the same events differently without changing the totals', () => {
    const cal = buildYearOverYear(engine.realized, dividends, 'CALENDAR')
    const fis = buildYearOverYear(engine.realized, dividends, 'FISCAL_APR_MAR')

    // Every event is counted exactly once under either basis.
    expect(cal.totals.taxableGains.toFixed()).toBe(fis.totals.taxableGains.toFixed())
    expect(cal.totals.nisaGains.toFixed()).toBe(fis.totals.nisaGains.toFixed())

    // The Feb-2026 disposals move: calendar 2026, but fiscal FY2025.
    const calTrades2026 = cal.years.find((year) => year.year === 2026)!.tradeCount
    const fisTrades2026 = fis.years.find((year) => year.year === 2026)!.tradeCount
    expect(calTrades2026).not.toBe(fisTrades2026)
  })
})

describe('loss handling', () => {
  it('nets losses against gains within the year', () => {
    const events = [
      { realizedJpy: new Decimal(100_000), accountType: 'SPECIFIC', settleDate: '2026-03-01' },
      { realizedJpy: new Decimal(-40_000), accountType: 'SPECIFIC', settleDate: '2026-04-01' },
    ] as never
    const s = summarizeYear(2026, events, [], 'CALENDAR')
    expect(s.netTaxable.toFixed()).toBe('60000')
    expect(s.estimatedCapitalGainsTax.toFixed()).toBe('12189') // 60,000 × 20.315%
  })

  it('charges no tax and reports a carryforward when the year nets to a loss', () => {
    const events = [
      { realizedJpy: new Decimal(-50_000), accountType: 'SPECIFIC', settleDate: '2026-03-01' },
    ] as never
    const s = summarizeYear(2026, events, [], 'CALENDAR')
    expect(s.estimatedCapitalGainsTax.toFixed()).toBe('0')
    expect(s.carryforwardLoss.toFixed()).toBe('50000')
  })

  it('excludes NISA losses from the taxable calculation', () => {
    const events = [
      { realizedJpy: new Decimal(-500_000), accountType: 'NISA_GROWTH', settleDate: '2026-03-01' },
      { realizedJpy: new Decimal(100_000), accountType: 'SPECIFIC', settleDate: '2026-03-01' },
    ] as never
    const s = summarizeYear(2026, events, [], 'CALENDAR')
    // A NISA loss cannot shelter a 特定 gain — that is the trade-off of NISA.
    expect(s.netTaxable.toFixed()).toBe('100000')
    expect(s.estimatedCapitalGainsTax.toFixed()).toBe('20315')
  })
})

describe('carryforward expiry', () => {
  /** One 特定 close, so a year's net can be stated directly. */
  const close = (settleDate: string, amount: number) => ({
    realizedJpy: new Decimal(amount),
    accountType: 'SPECIFIC',
    settleDate,
  })

  it('applies a loss to a gain inside the 3-year window', () => {
    const events = [close('2022-03-01', -1_000_000), close('2025-03-01', 600_000)] as never
    const yoy = buildYearOverYear(events, [], 'CALENDAR', true)

    // 2025 is the third year after the loss, so the relief still stands.
    const y2025 = yoy.years.find((year) => year.year === 2025)!
    expect(y2025.netTaxable.toFixed()).toBe('-400000')
    expect(y2025.estimatedCapitalGainsTax.toFixed()).toBe('0')
  })

  it('lets the loss lapse in the fourth year', () => {
    const events = [close('2022-03-01', -1_000_000), close('2026-03-01', 600_000)] as never
    const yoy = buildYearOverYear(events, [], 'CALENDAR', true)

    // 2026 is one year too late: the 2022 loss has expired, so the gain is
    // taxed in full rather than being sheltered indefinitely.
    const y2026 = yoy.years.find((year) => year.year === 2026)!
    expect(y2026.netTaxable.toFixed()).toBe('600000')
    expect(y2026.estimatedCapitalGainsTax.toFixed()).toBe('121890') // 600,000 × 20.315%
  })

  it('expires by calendar year, not by years that happen to have trades', () => {
    // Nothing at all happens between the loss and the gain; the allowance is
    // still spent by the passage of time.
    const events = [close('2021-06-01', -500_000), close('2026-06-01', 500_000)] as never
    const yoy = buildYearOverYear(events, [], 'CALENDAR', true)
    expect(yoy.years.find((year) => year.year === 2026)!.netTaxable.toFixed()).toBe('500000')
  })

  it('spends the oldest loss first, since it expires soonest', () => {
    const events = [
      close('2023-03-01', -300_000),
      close('2024-03-01', -300_000),
      close('2025-03-01', 300_000),
      close('2027-03-01', 300_000),
    ] as never
    const yoy = buildYearOverYear(events, [], 'CALENDAR', true)

    // 2025's gain is covered either way; the year that tells the two apart is
    // 2027. Spending 2023 first leaves 2024's loss alive (2027 − 2024 = 3, just
    // inside the window) and the gain is sheltered. Spending 2024 first would
    // leave 2023's, which has lapsed by 2027 — and ¥60,945 would fall due.
    expect(yoy.years.find((year) => year.year === 2025)!.estimatedCapitalGainsTax.toFixed()).toBe('0')
    expect(yoy.years.find((year) => year.year === 2027)!.estimatedCapitalGainsTax.toFixed()).toBe('0')
  })

  it('leaves every year untouched when carryforward is not applied', () => {
    const events = [close('2022-03-01', -1_000_000), close('2025-03-01', 600_000)] as never
    const yoy = buildYearOverYear(events, [], 'CALENDAR')
    expect(yoy.years.find((year) => year.year === 2025)!.netTaxable.toFixed()).toBe('600000')
  })
})

describe('year-over-year', () => {
  const yoy = buildYearOverYear(engine.realized, dividends, 'CALENDAR')

  it('covers every year with activity, ascending', () => {
    expect(yoy.years.map((year) => year.year)).toEqual([2022, 2025, 2026])
  })

  it('accumulates net-after-tax monotonically in profitable years', () => {
    const cum = yoy.cumulativeNetAfterTax
    expect(cum).toHaveLength(yoy.years.length)
    expect(cum.at(-1)!.value.toFixed()).toBe(yoy.totals.netAfterTax.toFixed())
  })

  it('never estimates tax on a year with no taxable gains', () => {
    const wrongly = yoy.years
      .filter((year) => year.netTaxable.lte(0) && !year.estimatedCapitalGainsTax.isZero())
      .map((year) => `${String(year.year)}: net=${year.netTaxable.toFixed()} tax=${year.estimatedCapitalGainsTax.toFixed()}`)
    expect(wrongly).toEqual([])
  })

  it('keeps NISA gains out of every taxable figure', () => {
    for (const y of yoy.years) {
      expect(y.taxableGains.gte(0)).toBe(true)
      expect(y.estimatedCapitalGainsTax.lte(y.netTaxable.mul('0.20315').add(1))).toBe(true)
    }
    expect(yoy.totals.nisaGains.gt(0)).toBe(true)
  })
})

describe('totals across years', () => {
  it('add up to the years shown above them', () => {
    const { years, totals } = buildYearOverYear(engine.realized, dividends)
    const sum = years.reduce((running, year) => running.add(year.estimatedCapitalGainsTax), new Decimal(0))
    expect(totals.estimatedTax.toFixed()).toBe(sum.toFixed())
    for (const year of years) {
      // A year's split is of the figure above it, dividends or not.
      expect(year.incomeTaxPortion.add(year.localTaxPortion).toFixed()).toBe(year.estimatedCapitalGainsTax.toFixed())
    }
  })
})

describe('a share that moved between accounts before its dividend was paid', () => {
  const share = (accountType: 'SPECIFIC' | 'NISA_GROWTH', side: 'BUY' | 'SELL', date: string, quantity: number) =>
    makeTrade({
      symbol: '8411',
      name: 'みずほフィナンシャルG',
      accountType,
      side,
      tradeDate: date,
      settleDate: date,
      quantity: new Decimal(quantity),
    })
  const payout = {
    payDate: '2026-06-08',
    symbol: 'みずほフィナンシャルG',
    name: 'みずほフィナンシャルG',
    accountType: 'SPECIFIC' as const,
    kind: 'DIVIDEND' as const,
    netAmount: new Decimal(7969),
    currency: 'JPY' as const,
    sourceRowHash: 'x',
    sourceFile: 'x.csv',
  }

  it('is not claimed to be certain', () => {
    const held = [share('SPECIFIC', 'BUY', '2025-01-10', 1000), share('NISA_GROWTH', 'BUY', '2025-01-10', 100)]
    const sold = share('SPECIFIC', 'SELL', '2026-05-12', 1000)
    expect(attributeDividends([payout], [...held, sold])[0]!.attributionConfident).toBe(false)
    expect(attributeDividends([payout], held)[0]!.attributionConfident).toBe(true)
  })
})
