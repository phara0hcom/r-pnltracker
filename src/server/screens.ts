/**
 * Server functions backing the analysis screens.
 *
 * Each returns a flat, already-formatted shape so the client does no financial
 * arithmetic — `Decimal` values cross the wire as strings and are only ever
 * formatted for display, never recomputed.
 */
import { createServerFn } from '@tanstack/react-start'
import Decimal from 'decimal.js'
import { eq } from 'drizzle-orm'
import { engineFor } from './engine'
import { authed } from './middleware'
import { db } from '~/db'
import { fromDividendRow, instrumentId } from '~/db/mappers'
import { listNotes } from '~/db/notes.service'
import { sharedNotesFor } from '~/db/playbook.service'
import { usdJpyRate } from '~/db/prices.service'
import {
  dividends as dividendsTable,
  instruments,
  priceCache,
  priceOverrides,
} from '~/db/schema'
import { accountFilterInput } from '~/lib/accountScope'
import { summarizeMonth, type MonthSummary } from '~/lib/calendar/monthSummary'
import {
  matchesAccountFilter,
  OPENING_SIDES,
  ZERO,
  type AccountType,
  type AssetClass,
  type NormalizedTrade,
  type TradeSide,
} from '~/lib/domain/types'
import { todayFor } from '~/lib/exit/calendar'
import { orderContradictsTimes } from '~/lib/import/executionTime'
import { todayLocal } from '~/lib/localDate'
import { positionsInput } from '~/lib/marketScope'
import { monthWeeks } from '~/lib/monthGrid'
import { daysUntilYearEnd } from '~/lib/nisa/daysLeft'
import {
  ANNUAL_GROWTH_LIMIT,
  ANNUAL_TOTAL_LIMIT,
  ANNUAL_TSUMITATE_LIMIT,
  buildNisaReport,
  legacyNisaBookValue,
} from '~/lib/nisa/quota'
import { costPerUnit } from '~/lib/pnl/costPerUnit'
import { orderedPoolDays, poolKey } from '~/lib/pnl/engine'
import { attributeFx } from '~/lib/pnl/fxAttribution'
import { holdingWindows, longestHoldBySymbol } from '~/lib/pnl/holdings'
import { splitByDay, splitByMarket, toSplitView, type MarketSplitView } from '~/lib/pnl/markets'
import {
  positionsView,
  type AccountTotal,
  type ClassTotal,
  type GroupTotal,
  type PositionSummary,
  type PositionTotal,
} from '~/lib/pnl/positionSummary'
import { valuePosition, type PositionValue } from '~/lib/pnl/positionValue'
import { usdResult, type UsdResult } from '~/lib/pnl/usdResult'
import { quotedPrice } from '~/lib/prices/quoteUnit'
import { bySymbol, computeStats, dailyPnl } from '~/lib/stats/stats'
import { foreignTaxOf, yenOf } from '~/lib/tax/dividends'
import { findReinvestment } from '~/lib/tax/reinvestment'
import { buildYearOverYear, CARRYFORWARD_YEARS, type TaxYearBasis } from '~/lib/tax/report'

/** This user's hand-entered prices, keyed by instrument id. */
async function overridesFor(userId: string) {
  const rows = await db
    .select({ instrumentId: priceOverrides.instrumentId, price: priceOverrides.price, setAt: priceOverrides.setAt })
    .from(priceOverrides)
    .where(eq(priceOverrides.userId, userId))
  return new Map(rows.map((row) => [row.instrumentId, row]))
}

/** Attributed dividends, read back from storage rather than re-derived. */
async function dividendsFor(userId: string) {
  const rows = await db
    .select()
    .from(dividendsTable)
    .where(eq(dividendsTable.userId, userId))
  return rows.map(fromDividendRow)
}

/**
 * A price as the instrument is quoted: a fund's per 10,000 口, anything else as
 * stored, to the precision each shows at. Positions and the calendar both quote
 * through this, so a holding's prices read alike on the two screens.
 */
const quoted = (price: Decimal, assetClass: AssetClass): string =>
  quotedPrice(price, assetClass).toFixed(assetClass === 'FUND' ? 0 : assetClass === 'US_EQUITY' ? 2 : 1)

// ── Positions ───────────────────────────────────────────────────────────────

/** Valuation fields come from `valuePosition` — see `lib/pnl/positionValue.ts`. */
export interface PositionRow extends PositionValue {
  symbol: string
  name: string
  assetClass: AssetClass
  accountType: AccountType
  quantity: string
  costBasisJpy: string
  avgCostPerUnit: string
  avgPriceNative: string
  avgFxRate: string
  currency: 'JPY' | 'USD'
  /** Null when no price is cached — the app never invents a valuation. */
  currentPrice: string | null
  priceAsOf: string | null
  priceSource: string | null
  /**
   * Average cost and price as the instrument is quoted: dollars a share, yen a
   * share, or for a fund yen per 10,000 口 (基準価額) — the figure Rakuten
   * shows, where `avgCostPerUnit` holds it per single 口.
   */
  avgPriceQuoted: string
  priceQuoted: string | null
  /** Share of the book's value. Null without a price. */
  weight: number | null
}

export interface PositionsData {
  /** Largest value first; holdings with no price last, by cost. */
  rows: PositionRow[]
  total: PositionTotal
  /** One per account holding anything, largest value first. */
  accounts: AccountTotal[]
  /**
   * The table's blocks: one per account, each with its per-market totals inside
   * (`markets`, JP before US) — or, when the account is not split, one block for
   * the whole book, `accountType` null. See `splitFor` and `GroupTotal`.
   */
  groups: GroupTotal[]
  classes: ClassTotal[]
  highlights: PositionSummary['highlights']
  /** The rate a US holding's yen figures use, when one is held. */
  usdJpy: string | null
}

export const getPositions = createServerFn({ method: 'GET' })
  .middleware([authed])
  .validator(positionsInput)
  .handler(async ({ data, context }): Promise<PositionsData> => {
    const { engine } = await engineFor(context.userId, data.account, data.market)

    const [priced, overrides, liveFx] = await Promise.all([
      db
        .select({ price: priceCache, instrument: instruments })
        .from(priceCache)
        .innerJoin(instruments, eq(priceCache.instrumentId, instruments.id)),
      overridesFor(context.userId),
      // Only a US holding is valued in dollars; a JP-only view has none.
      data.market === 'JP' ? null : usdJpyRate(),
    ])
    const priceBySymbol = new Map(priced.map((row) => [row.instrument.symbol, row.price]))

    // Both filters were applied to the trades, so everything summed below —
    // weights included — is of the holdings shown.
    const rows = engine.positions
      .map((position) => {
        const avgCost = position.costBasisJpy.div(position.quantity)
        const cached = priceBySymbol.get(position.symbol)
        const override = overrides.get(instrumentId(position.symbol)) ?? null
        // A manual override always wins over a fetched quote.
        const currentPrice = override?.price ?? cached?.price ?? null
        const isUsd = position.assetClass === 'US_EQUITY'

        return {
          symbol: position.symbol,
          name: position.name,
          assetClass: position.assetClass,
          accountType: position.accountType,
          quantity: position.quantity.toFixed(),
          costBasisJpy: position.costBasisJpy.toFixed(0),
          avgCostPerUnit: avgCost.toFixed(4),
          avgPriceNative: position.avgPriceNative.toFixed(4),
          avgFxRate: position.avgFxRate.toFixed(2),
          currency: isUsd ? ('USD' as const) : ('JPY' as const),
          currentPrice,
          // Of the price shown: a typed one is as old as the typing, not the quote it hides.
          priceAsOf: (override?.setAt ?? cached?.asOf)?.toISOString() ?? null,
          priceSource: override ? 'MANUAL' : (cached?.source ?? null),
          avgPriceQuoted: quoted(isUsd ? position.avgPriceNative : avgCost, position.assetClass),
          priceQuoted: currentPrice == null ? null : quoted(new Decimal(currentPrice), position.assetClass),
          ...valuePosition(position, currentPrice, liveFx),
        }
      })
      // Value first, the screen's default order; a holding with no price has
      // none to rank by, so it follows the priced ones, largest cost first.
      .sort((left, right) =>
        left.marketValueJpy == null || right.marketValueJpy == null
          ? Number(left.marketValueJpy == null) - Number(right.marketValueJpy == null) ||
            new Decimal(right.costShownJpy).cmp(left.costShownJpy)
          : new Decimal(right.marketValueJpy).cmp(left.marketValueJpy),
      )

    return {
      ...positionsView(rows, data),
      usdJpy: rows.find((row) => row.usdJpy != null)?.usdJpy ?? null,
    }
  })

// ── NISA ────────────────────────────────────────────────────────────────────

export interface NisaScreenData {
  year: number
  lifetimeUsed: string
  lifetimeLimit: string
  lifetimeRemaining: string
  lifetimeUtilization: number
  growthUsed: string
  growthSubCap: string
  growthRemaining: string
  tsumitateUsed: string
  pendingRestoration: string
  restorationDate: string
  legacyBookValue: string
  /** Days from today to 31 December — the current year's annual frames expire then. */
  daysLeftInYear: number
  /** Left in both of this year's frames, one with no buys yet counted whole. */
  yearRemaining: string
  annual: {
    year: number
    frame: 'NISA_GROWTH' | 'NISA_TSUMITATE'
    limit: string
    used: string
    remaining: string
    utilization: number
    isMaxed: boolean
  }[]
  contributions: { year: number; growth: string; tsumitate: string }[]
}

export const getNisa = createServerFn({ method: 'GET' })
  .middleware([authed])
  .handler(async ({ context }): Promise<NisaScreenData> => {
    const { trades: list, engine } = await engineFor(context.userId)
    // The day in Japan: the server's UTC clock is a day behind it until 09:00.
    const today = todayFor('JP')
    const year = Number(today.slice(0, 4))
    const report = buildNisaReport(list, engine.realized, year)

    return {
      year,
      lifetimeUsed: report.lifetime.used.toFixed(0),
      lifetimeLimit: report.lifetime.limit.toFixed(0),
      lifetimeRemaining: report.lifetime.remaining.toFixed(0),
      lifetimeUtilization: report.lifetime.utilization,
      growthUsed: report.lifetime.growthUsed.toFixed(0),
      growthSubCap: report.lifetime.growthSubCap.toFixed(0),
      growthRemaining: report.lifetime.growthRemaining.toFixed(0),
      tsumitateUsed: report.lifetime.tsumitateUsed.toFixed(0),
      pendingRestoration: report.lifetime.pendingRestoration.toFixed(0),
      restorationDate: report.lifetime.restorationDate,
      legacyBookValue: legacyNisaBookValue(engine.positions).toFixed(0),
      daysLeftInYear: daysUntilYearEnd(today),
      yearRemaining: report.annual
        .filter((frame) => frame.year === year)
        .reduce((left, frame) => left.sub(frame.limit).add(frame.remaining), ANNUAL_TOTAL_LIMIT)
        .toFixed(0),
      annual: report.annual.map((frame) => ({
        year: frame.year,
        frame: frame.frame,
        limit: frame.limit.toFixed(0),
        used: frame.used.toFixed(0),
        remaining: frame.remaining.toFixed(0),
        utilization: frame.utilization,
        isMaxed: frame.isMaxed,
      })),
      contributions: report.contributionsByYear.map((contribution) => ({
        year: contribution.year,
        growth: contribution.growth.toFixed(0),
        tsumitate: contribution.tsumitate.toFixed(0),
      })),
    }
  })

export const NISA_ANNUAL_LIMITS = {
  growth: ANNUAL_GROWTH_LIMIT.toFixed(0),
  tsumitate: ANNUAL_TSUMITATE_LIMIT.toFixed(0),
}

// ── Tax ─────────────────────────────────────────────────────────────────────

export interface TaxScreenData {
  basis: TaxYearBasis
  years: {
    year: number
    taxableGains: string
    taxableLosses: string
    netTaxable: string
    estimatedTax: string
    incomePortion: string
    localPortion: string
    dividendGross: string
    dividendWithheld: string
    nisaGains: string
    nisaDividends: string
    carryforwardLoss: string
    tradeCount: number
    winRate: number | null
    netAfterTax: string
    /** `estimatedTax / taxableGains`, as a share of *gross* gains. Null when there were none. */
    effectiveRate: number | null
  }[]
  totals: {
    taxableGains: string
    estimatedTax: string
    nisaGains: string
    netAfterTax: string
  }
  /**
   * The most recent losing year still inside its three-year 繰越控除, or null.
   * Whether later gains have already absorbed it is not tracked — the screen
   * says it applies only if a return is filed.
   */
  carryforward: { year: number; loss: string } | null
  cumulative: { year: number; value: string }[]
  dividends: {
    payDate: string
    kind: string
    accountType: string
    currency: 'JPY' | 'USD'
    grossAmount: string
    tax: string
    netAmount: string
    /** The same three in yen; null for a dollar payout with no rate yet. */
    yen: { gross: string; tax: string; net: string } | null
    isTaxable: boolean
    confident: boolean
  }[]
}

export const getTax = createServerFn({ method: 'GET' })
  .middleware([authed])
  .validator((data: { basis?: TaxYearBasis } | undefined) => data ?? {})
  .handler(async ({ data, context }): Promise<TaxScreenData> => {
    const basis: TaxYearBasis = data.basis ?? 'CALENDAR'
    const { engine } = await engineFor(context.userId)
    const divs = await dividendsFor(context.userId)
    const yoy = buildYearOverYear(engine.realized, divs, basis)
    const latest = yoy.years.at(-1)?.year ?? 0
    const losing = yoy.years.findLast(
      (summary) => summary.carryforwardLoss.gt(0) && latest - summary.year <= CARRYFORWARD_YEARS,
    )

    return {
      basis,
      years: yoy.years.map((summary) => ({
        year: summary.year,
        taxableGains: summary.taxableGains.toFixed(0),
        taxableLosses: summary.taxableLosses.toFixed(0),
        netTaxable: summary.netTaxable.toFixed(0),
        estimatedTax: summary.estimatedCapitalGainsTax.toFixed(0),
        incomePortion: summary.incomeTaxPortion.toFixed(0),
        localPortion: summary.localTaxPortion.toFixed(0),
        dividendGross: summary.dividendGross.toFixed(0),
        dividendWithheld: summary.dividendTaxWithheld.toFixed(0),
        nisaGains: summary.nisaGains.toFixed(0),
        nisaDividends: summary.nisaDividends.toFixed(0),
        carryforwardLoss: summary.carryforwardLoss.toFixed(0),
        tradeCount: summary.tradeCount,
        winRate: summary.winRate,
        netAfterTax: summary.netAfterTax.toFixed(0),
        effectiveRate: summary.taxableGains.gt(0)
          ? summary.estimatedCapitalGainsTax.div(summary.taxableGains).toNumber()
          : null,
      })),
      totals: {
        taxableGains: yoy.totals.taxableGains.toFixed(0),
        estimatedTax: yoy.totals.estimatedTax.toFixed(0),
        nisaGains: yoy.totals.nisaGains.toFixed(0),
        netAfterTax: yoy.totals.netAfterTax.toFixed(0),
      },
      carryforward: losing ? { year: losing.year, loss: losing.carryforwardLoss.toFixed(0) } : null,
      cumulative: yoy.cumulativeNetAfterTax.map((point) => ({
        year: point.year,
        value: point.value.toFixed(0),
      })),
      // Newest first, as on Dividends; storage order means nothing.
      dividends: [...divs].sort((left, right) => right.payDate.localeCompare(left.payDate)).map((payout) => {
        const inYen = yenOf(payout)
        return {
        payDate: payout.payDate,
        kind: payout.kind,
        accountType: payout.accountType,
        currency: payout.currency,
        grossAmount: payout.grossAmount.toFixed(payout.currency === 'USD' ? 2 : 0),
        tax: payout.incomeTax.add(payout.localTax).add(foreignTaxOf(payout)).toFixed(payout.currency === 'USD' ? 2 : 0),
        netAmount: payout.netAmount.toFixed(payout.currency === 'USD' ? 2 : 0),
        yen: inYen && {
          gross: inYen.gross.toFixed(0),
          tax: inYen.incomeTax.add(inYen.localTax).add(inYen.foreignTax).toFixed(0),
          net: inYen.net.toFixed(0),
        },
        isTaxable: payout.isTaxable,
        confident: payout.attributionConfident,
        }
      }),
    }
  })

// ── Dividends ───────────────────────────────────────────────────────────────

export interface DividendRow {
  payDate: string
  symbol: string
  name: string
  assetClass: AssetClass
  accountType: string
  /** DIVIDEND = equity 配当金; DISTRIBUTION = fund 分配金. */
  kind: string
  /** What the four amounts below are in. */
  currency: 'JPY' | 'USD'
  grossAmount: string
  incomeTax: string
  localTax: string
  /** Withheld by the country it was paid from. */
  foreignTax: string
  /** All three taxes, summed here so the screen only prints it. */
  totalTax: string
  netAmount: string
  /** The same in yen, which totals add; null for a dollar payout with no rate yet. */
  yen: { gross: string; incomeTax: string; localTax: string; foreignTax: string; net: string } | null
  /** What a dollar payout was converted at: Rakuten's rate, or a bank's TTB until that is known. */
  fxRate: string | null
  /** Rakuten's own figures, rather than worked out from the amount credited. */
  isStated: boolean
  isTaxable: boolean
  /**
   * False when the paying account had to be inferred — the statement's cash
   * ledger has no account column, so a payment arriving after the position
   * closed cannot be tied back with certainty.
   */
  confident: boolean
  /**
   * The 再投資 trade this distribution was rolled into, when one matches.
   * A fund distribution is income *and* a cost-basis-bearing buy; showing only
   * the income half is what makes fund P&L look overstated.
   */
  reinvestedJpy: string | null
  reinvestedUnits: string | null
}

export interface DividendScreenData {
  rows: DividendRow[]
  totals: {
    gross: string
    tax: string
    net: string
    /** Received into NISA — no withholding, and none is ever owed. */
    taxFreeGross: string
    taxableGross: string
    /** Payments the yen figures above add up. */
    count: number
    /** Net of dollar payments still without a rate, so not in the figures above. */
    unconvertedUsd: string | null
  }
  byYear: { year: number; gross: string; tax: string; net: string; count: number }[]
  bySymbol: {
    symbol: string
    name: string
    assetClass: AssetClass
    currency: 'JPY' | 'USD'
    gross: string
    net: string
    count: number
    lastPaid: string
  }[]
  /** True when any row's account was inferred rather than matched. */
  hasInferred: boolean
  /**
   * US trading shape, for the "no US income recorded" note.
   *
   * Whether US dividends are actually missing or were simply never earned is not
   * answerable from the exports, so the note reports holding periods and lets
   * the reader judge — a position closed inside a month rarely crosses a
   * quarterly record date.
   */
  usHoldings: {
    tickerCount: number
    /** Tickers held long enough to plausibly span a quarterly record date. */
    quarterSpanning: { symbol: string; days: number }[]
  }
}

export const getDividends = createServerFn({ method: 'GET' })
  .middleware([authed])
  .validator(accountFilterInput)
  .handler(async ({ data, context }): Promise<DividendScreenData> => {
    const [allRows, { trades: scopedTrades, unfilteredTrades }] = await Promise.all([
      db
        .select({ d: dividendsTable, instrument: instruments })
        .from(dividendsTable)
        .leftJoin(instruments, eq(dividendsTable.instrumentId, instruments.id))
        .where(eq(dividendsTable.userId, context.userId)),
      engineFor(context.userId, data.account),
    ])

    // Dividends carry their own attributed account, so they are filtered on
    // that rather than inherited from the trade filter — a payment can land in
    // an account whose position has since been closed.
    const rows = allRows.filter((row) => matchesAccountFilter(row.d.accountType, data.account))

    const out: DividendRow[] = rows.map(({ d: payout, instrument }) => {
      const places = payout.currency === 'USD' ? 2 : 0
      const attributed = fromDividendRow(payout)
      const inYen = yenOf(attributed)
      const netAmount = ZERO.add(payout.netAmount).toFixed(places)
      const symbol = instrument?.symbol ?? ''
      // Matched against *every* trade, deliberately not `scopedTrades`: Rakuten
      // can file the 再投資 under a different account than the payment, and
      // scoping the search drops one half of a real pair.
      const reinvested =
        payout.kind === 'DISTRIBUTION' && payout.currency === 'JPY'
          ? findReinvestment(unfilteredTrades, symbol, payout.payDate, netAmount)
          : null

      return {
        payDate: payout.payDate,
        symbol,
        name: instrument?.name ?? symbol,
        assetClass: instrument?.assetClass ?? 'JP_EQUITY',
        accountType: payout.accountType,
        kind: payout.kind,
        currency: payout.currency,
        grossAmount: ZERO.add(payout.grossAmount).toFixed(places),
        incomeTax: ZERO.add(payout.incomeTax).toFixed(places),
        localTax: ZERO.add(payout.localTax).toFixed(places),
        foreignTax: foreignTaxOf(attributed).toFixed(places),
        totalTax: ZERO.add(payout.incomeTax).add(payout.localTax).add(foreignTaxOf(attributed)).toFixed(places),
        netAmount,
        yen: inYen && {
          gross: inYen.gross.toFixed(0),
          incomeTax: inYen.incomeTax.toFixed(0),
          localTax: inYen.localTax.toFixed(0),
          foreignTax: inYen.foreignTax.toFixed(0),
          net: inYen.net.toFixed(0),
        },
        fxRate: payout.fxRate == null ? null : ZERO.add(payout.fxRate).toFixed(2),
        isStated: payout.isStated,
        isTaxable: payout.isTaxable,
        confident: payout.attributionConfident,
        reinvestedJpy: reinvested ? reinvested.netAmountJpy.toFixed(0) : null,
        reinvestedUnits: reinvested ? reinvested.quantity.toFixed() : null,
      }
    })

    // Newest first.
    out.sort((left, right) =>
      left.payDate === right.payDate ? 0 : left.payDate < right.payDate ? 1 : -1,
    )

    const sumRows = (rows: DividendRow[], pick: (row: DividendRow) => string) =>
      rows.reduce((running, row) => running.add(pick(row)), ZERO)

    // Totals are yen. A dollar payment with no rate yet stays out of them.
    const inYen = out.filter((row) => row.yen !== null)
    const unconverted = out.filter((row) => row.yen === null)

    /** Groups rows in place; the push form avoids rebuilding the array per row. */
    const groupBy = <K,>(from: DividendRow[], keyOf: (row: DividendRow) => K) => {
      const groups = new Map<K, DividendRow[]>()
      for (const row of from) {
        const key = keyOf(row)
        const existing = groups.get(key)
        if (existing) existing.push(row)
        else groups.set(key, [row])
      }
      return groups
    }

    const byYear = groupBy(inYen, (row) => Number(row.payDate.slice(0, 4)))
    const bySymbolKey = groupBy(out, (row) => `${row.symbol}\0${row.yen ? 'JPY' : 'USD'}`)

    return {
      rows: out,
      totals: {
        gross: sumRows(inYen, (row) => row.yen?.gross ?? '0').toFixed(0),
        tax: sumRows(inYen, (row) => row.yen?.incomeTax ?? '0')
          .add(sumRows(inYen, (row) => row.yen?.localTax ?? '0'))
          .add(sumRows(inYen, (row) => row.yen?.foreignTax ?? '0'))
          .toFixed(0),
        net: sumRows(inYen, (row) => row.yen?.net ?? '0').toFixed(0),
        taxFreeGross: sumRows(
          inYen.filter((row) => !row.isTaxable),
          (row) => row.yen?.gross ?? '0',
        ).toFixed(0),
        taxableGross: sumRows(
          inYen.filter((row) => row.isTaxable),
          (row) => row.yen?.gross ?? '0',
        ).toFixed(0),
        count: inYen.length,
        unconvertedUsd: unconverted.length ? sumRows(unconverted, (row) => row.netAmount).toFixed(2) : null,
      },
      byYear: [...byYear.entries()]
        // Newest year first, matching the row order above.
        .sort(([left], [right]) => right - left)
        .map(([year, rows]) => ({
          year,
          gross: sumRows(rows, (row) => row.yen?.gross ?? '0').toFixed(0),
          tax: sumRows(rows, (row) => row.yen?.incomeTax ?? '0')
            .add(sumRows(rows, (row) => row.yen?.localTax ?? '0'))
            .add(sumRows(rows, (row) => row.yen?.foreignTax ?? '0'))
            .toFixed(0),
          net: sumRows(rows, (row) => row.yen?.net ?? '0').toFixed(0),
          count: rows.length,
        })),
      bySymbol: [...bySymbolKey.values()]
        .map((rows) => {
          const first = rows[0]!
          const converted = first.yen !== null
          const places = converted ? 0 : 2
          return {
            symbol: first.symbol,
            name: first.name,
            assetClass: first.assetClass,
            currency: converted ? ('JPY' as const) : ('USD' as const),
            gross: sumRows(rows, (row) => row.yen?.gross ?? row.grossAmount).toFixed(places),
            net: sumRows(rows, (row) => row.yen?.net ?? row.netAmount).toFixed(places),
            count: rows.length,
            // Rows are already newest-first, so the first is the latest payment.
            lastPaid: first.payDate,
          }
        })
        // Unconverted payers after the yen ones: the two are not comparable by size.
        .sort((left, right) =>
          left.currency === right.currency
            ? Number(right.gross) - Number(left.gross)
            : left.currency === 'JPY'
              ? -1
              : 1,
        ),
      hasInferred: out.some((row) => !row.confident),
      usHoldings: (() => {
        const longestBySymbol = longestHoldBySymbol(
          holdingWindows(
            // Scoped, unlike the 再投資 lookup above: this describes how long
            // the selected accounts held US names, so it must follow the switch.
            scopedTrades.filter((trade) => trade.assetClass === 'US_EQUITY'),
            todayLocal(),
          ),
        )
        const entries = [...longestBySymbol.entries()]
        const A_QUARTER = 90
        return {
          tickerCount: entries.length,
          quarterSpanning: entries
            .filter(([, days]) => days >= A_QUARTER)
            .map(([symbol, days]) => ({ symbol, days }))
            .sort((left, right) => right.days - left.days),
        }
      })(),
    }
  })

// ── Stats ───────────────────────────────────────────────────────────────────

export interface StatsScreenData {
  tradeCount: number
  winCount: number
  lossCount: number
  winRate: number | null
  grossProfit: string
  grossLoss: string
  netPnl: string
  avgWin: string | null
  avgLoss: string | null
  payoffRatio: number | null
  profitFactor: number | null
  maxDrawdown: string
  maxDrawdownPct: number | null
  longestWinStreak: number
  longestLossStreak: number
  avgHoldingDays: number | null
  medianHoldingDays: number | null
  equityCurve: { date: string; value: string }[]
  byAccount: { key: string; tradeCount: number; winRate: number | null; netPnl: string; profitFactor: number | null }[]
  byAssetClass: { key: string; tradeCount: number; winRate: number | null; netPnl: string; profitFactor: number | null }[]
  symbols: { symbol: string; name: string; tradeCount: number; netPnl: string; winRate: number }[]
  fx: {
    closes: number
    stockEffect: string
    fxEffect: string
    costEffect: string
    total: string
    fxShare: number | null
    avgEntryFx: string
    avgExitFx: string
  }
  /** Realized P&L per day, paired with that day's journal entry. */
  moodCorrelation: { mood: number; days: number; totalPnl: string; avgPnl: string }[]
  motivationCorrelation: { motivation: number; days: number; totalPnl: string; avgPnl: string }[]
  /**
   * Every close, oldest first — the trade-distribution section's own data.
   *
   * Sent whole rather than per period so paging through months or weeks costs
   * no round-trip, the same trade the dashboard's monthly chart makes. It is
   * also what lets the circle and axis scales be fixed to the full history:
   * a window-at-a-time feed could only ever scale to what it could see.
   */
  closes: StatsClose[]
}

/** One realized close, as the trade-distribution table and chart render it. */
export interface StatsClose {
  /** Trade date of the sale, `YYYY-MM-DD`. Not the settlement date: this is a
   *  behavioural view of when you traded, not a tax one. */
  date: string
  symbol: string
  name: string
  accountType: string
  quantity: string
  /** JPY cost of exactly the units sold. */
  costJpy: string
  realizedJpy: string
  /**
   * Realized ÷ cost basis of the units sold.
   *
   * Null when that basis is zero — a pool built entirely from 再投資 rows can
   * close with nothing to measure the return against. Such a close still
   * appears in the table; it has no height on the chart, so it is left out
   * there and counted in the note beneath it.
   */
  returnPct: number | null
  holdingDays: number
}

export const getStats = createServerFn({ method: 'GET' })
  .middleware([authed])
  .validator(accountFilterInput)
  .handler(async ({ data, context }): Promise<StatsScreenData> => {
    const { engine } = await engineFor(context.userId, data.account)
    const stats = computeStats(engine.realized)
    const fx = attributeFx(engine.realized)
    const daily = dailyPnl(engine.realized)
    const journal = await listNotes(context.userId)

    /** Same stats recomputed per bucket, dropping buckets with no closes. */
    const group = (keys: string[], filterFor: (key: string) => Parameters<typeof computeStats>[1]) =>
      keys
        .map((key) => {
          const bucketStats = computeStats(engine.realized, filterFor(key))
          return {
            key,
            tradeCount: bucketStats.tradeCount,
            winRate: bucketStats.winRate,
            netPnl: bucketStats.netPnl.toFixed(0),
            profitFactor: bucketStats.profitFactor,
          }
        })
        .filter((bucketStats) => bucketStats.tradeCount > 0)

    /** Bucket each journalled day's realized P&L by its 1–5 score. */
    const bucket = (field: 'mood' | 'motivation') => {
      const byScore = new Map<number, { days: number; total: typeof ZERO }>()
      for (const note of journal) {
        const score = note[field]
        if (score == null) continue
        const dayPnl = daily.get(note.date)
        if (!dayPnl) continue
        const running = byScore.get(score) ?? { days: 0, total: ZERO }
        byScore.set(score, { days: running.days + 1, total: running.total.add(dayPnl) })
      }
      return [...byScore.entries()]
        .sort(([lowerScore], [higherScore]) => lowerScore - higherScore)
        .map(([score, totals]) => ({
          [field]: score,
          days: totals.days,
          totalPnl: totals.total.toFixed(0),
          avgPnl: totals.total.div(totals.days).toFixed(0),
        }))
    }

    return {
      tradeCount: stats.tradeCount,
      winCount: stats.winCount,
      lossCount: stats.lossCount,
      winRate: stats.winRate,
      grossProfit: stats.grossProfit.toFixed(0),
      grossLoss: stats.grossLoss.toFixed(0),
      netPnl: stats.netPnl.toFixed(0),
      avgWin: stats.avgWin?.toFixed(0) ?? null,
      avgLoss: stats.avgLoss?.toFixed(0) ?? null,
      payoffRatio: stats.payoffRatio,
      profitFactor: stats.profitFactor,
      maxDrawdown: stats.maxDrawdown.toFixed(0),
      maxDrawdownPct: stats.maxDrawdownPct,
      longestWinStreak: stats.longestWinStreak,
      longestLossStreak: stats.longestLossStreak,
      avgHoldingDays: stats.avgHoldingDays,
      medianHoldingDays: stats.medianHoldingDays,
      equityCurve: stats.equityCurve.map((point) => ({
        date: point.date,
        value: point.value.toFixed(0),
      })),
      byAccount: group(['SPECIFIC', 'NISA_GROWTH', 'NISA_TSUMITATE', 'NISA_OLD'], (accountType) => ({
        accountTypes: [accountType as 'SPECIFIC'],
      })),
      byAssetClass: group(['JP_EQUITY', 'US_EQUITY', 'FUND'], (assetClass) => ({
        assetClasses: [assetClass as 'JP_EQUITY'],
      })),
      symbols: bySymbol(engine.realized).map((performance) => ({
        symbol: performance.symbol,
        name: performance.name,
        tradeCount: performance.tradeCount,
        netPnl: performance.netPnl.toFixed(0),
        winRate: performance.winRate,
      })),
      fx: {
        closes: fx.events.length,
        stockEffect: fx.stockEffectJpy.toFixed(0),
        fxEffect: fx.fxEffectJpy.toFixed(0),
        costEffect: fx.costEffectJpy.toFixed(0),
        total: fx.totalJpy.toFixed(0),
        fxShare: fx.fxShare,
        avgEntryFx: fx.avgEntryFx.toFixed(2),
        avgExitFx: fx.avgExitFx.toFixed(2),
      },
      moodCorrelation: bucket('mood') as StatsScreenData['moodCorrelation'],
      motivationCorrelation: bucket('motivation') as StatsScreenData['motivationCorrelation'],
      // Already chronological — the engine emits closes in the order it
      // processes them — so the client can take the first and last as the range
      // it may page over without sorting again.
      closes: engine.realized.map((close) => ({
        date: close.tradeDate,
        symbol: close.symbol,
        name: close.name,
        accountType: close.accountType,
        quantity: close.quantity.toFixed(),
        costJpy: close.costJpy.toFixed(0),
        realizedJpy: close.realizedJpy.toFixed(0),
        returnPct: close.costJpy.gt(0) ? close.realizedJpy.div(close.costJpy).toNumber() : null,
        holdingDays: close.holdingDays,
      })),
    }
  })

// ── Calendar ────────────────────────────────────────────────────────────────

/** One trade as the calendar day dialog shows it. */
export interface CalendarTrade {
  id: string
  symbol: string
  name: string
  accountType: string
  /** Drives the TradingView venue prefix — funds have no chart to link to. */
  assetClass: AssetClass
  side: TradeSide
  quantity: string
  /** Per unit, in the instrument's own currency. Funds are per 10,000 口. */
  unitPrice: string
  currency: string
  /** Cash paid on a buy, or received on a sell. Always JPY. */
  amountJpy: string
  /**
   * Null on opening trades — a buy has no realized P&L. The engine's yen, so
   * on a US close it includes the currency move.
   */
  realizedJpy: string | null
  /** A US close's dollar result as Rakuten shows it — see `lib/pnl/usdResult.ts`. */
  realizedUsd: string | null
  /** The same after commission on both sides. */
  netUsd: string | null
  /** In dollars for a US close, matching the figure shown. */
  returnPct: number | null
  /**
   * What each unit sold cost, buy costs included: the figure the result is
   * measured against. Dollars on a US close, a fund's per 10,000 口 — see
   * `lib/pnl/costPerUnit.ts`.
   *
   * There is no link back to an individual buy: 移動平均法 pools units, so a
   * sell closes against the pool's average rather than an identified lot.
   */
  avgCost: string | null
  /** Days from the quantity-weighted mean acquisition date to this sale. */
  holdingDays: number | null
  /** Its leg's note when it belongs to a Playbook position, else its own memo. */
  memo: string | null
  /** The Playbook position it belongs to, if any. */
  journalId: string | null
  motivation: number | null
  /** Its place in the day's hand-set order, or null while the day has none. */
  daySequence: number | null
  /** ISO instant the owner entered, or null — see `lib/import/executionTime.ts`. */
  executedAt: string | null
}

export interface CalendarDay {
  date: string
  /**
   * The day's realized result in yen, the currency move on US closes included
   * — `markets.totalJpy`, repeated here for tinting and sorting.
   */
  realizedJpy: string | null
  /**
   * The same split as Rakuten's app splits it: yen side in yen, US side in
   * dollars with its yen beside it. Null on a day with no closes.
   */
  markets: MarketSplitView | null
  tradeCount: number
  /** Cash paid for the day's buys, in yen. */
  paidJpy: string
  /** Cash received for the day's sells. */
  receivedJpy: string
  /** True when every trade shown is in an order set by hand, and listed in it. */
  ordered: boolean
  /** A hand-set order puts a later execution time before an earlier one. */
  orderContradictsTimes: boolean
  trades: CalendarTrade[]
  note: {
    title: string
    body: string
    mood: number | null
    motivation: number | null
    tags: string[]
  } | null
}

/** One Monday-first week of the month, clipped to it. */
export interface CalendarWeek {
  from: string
  to: string
  /** The week's closes, split as the days are. Null when nothing closed. */
  markets: MarketSplitView | null
  tradeCount: number
}

/** One month of the calendar: its days, weeks, and the month's totals. */
export interface CalendarMonth {
  days: CalendarDay[]
  weeks: CalendarWeek[]
  /** Every close in the month, split as the days are. Null when nothing closed. */
  markets: MarketSplitView | null
  summary: MonthSummary
}

export const getCalendar = createServerFn({ method: 'GET' })
  .middleware([authed])
  .validator((data: { month: string; account?: string }) => ({
    month: data.month,
    ...accountFilterInput(data),
  }))
  .handler(async ({ data, context }): Promise<CalendarMonth> => {
    // `month` is YYYY-MM; build the inclusive day range for it.
    const [y, m] = data.month.split('-').map(Number)
    const year = y ?? new Date().getFullYear()
    const month = m ?? new Date().getMonth() + 1
    const first = `${String(year)}-${String(month).padStart(2, '0')}-01`
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
    const last = `${String(year)}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`

    const { engine, records } = await engineFor(context.userId, data.account)
    const shared = await sharedNotesFor(context.userId, records)

    // Each close carries the trade that made it, so a row finds its own close
    // even when another sell that day shares its symbol, account and size.
    const realizedBy = new Map<
      NormalizedTrade,
      {
        realized: string
        usd: UsdResult | null
        pct: number | null
        avgCost: string
        holdingDays: number
      }
    >()
    // Day totals through the same split the dashboard uses, so the two screens
    // cannot disagree about a day.
    const daily = splitByDay(engine.realized)
    for (const close of engine.realized) {
      const usd = usdResult(close)
      realizedBy.set(close.trade, {
        realized: close.realizedJpy.toFixed(0),
        usd,
        pct: usd
          ? usd.returnPct
          : close.costJpy.gt(0)
            ? close.realizedJpy.div(close.costJpy).toNumber()
            : null,
        // Quoted as the sale price beside it is, so the two compare directly —
        // and the cost, not the average buy price, so they give back the result.
        avgCost: quoted(costPerUnit(close), close.assetClass),
        holdingDays: close.holdingDays,
      })
    }

    const byDate = new Map<string, CalendarTrade[]>()
    for (const record of records) {
      const trade = record.trade
      if (trade.tradeDate < first || trade.tradeDate > last) continue
      if (!matchesAccountFilter(trade.accountType, data.account)) continue
      const isClose = trade.side === 'SELL' || trade.side === 'REDEEM'
      const realized = realizedBy.get(trade)
      const dayTrades = byDate.get(trade.tradeDate) ?? []
      dayTrades.push({
        id: record.id,
        symbol: trade.symbol,
        name: trade.name,
        accountType: trade.accountType,
        assetClass: trade.assetClass,
        side: trade.side,
        quantity: trade.quantity.toFixed(),
        // Funds are stored per single 口 but quoted per 10,000, so display the
        // figure Rakuten shows rather than the internal one.
        unitPrice: quoted(trade.unitPrice, trade.assetClass),
        currency: trade.currency,
        amountJpy: trade.netAmountJpy.toFixed(0),
        realizedJpy: isClose ? (realized?.realized ?? null) : null,
        realizedUsd: isClose ? (realized?.usd?.gainUsd ?? null) : null,
        netUsd: isClose ? (realized?.usd?.netUsd ?? null) : null,
        returnPct: isClose ? (realized?.pct ?? null) : null,
        avgCost: isClose ? (realized?.avgCost ?? null) : null,
        holdingDays: isClose ? (realized?.holdingDays ?? null) : null,
        memo: shared.has(record.id) ? shared.get(record.id)!.note || null : record.memo,
        journalId: shared.get(record.id)?.journalId ?? null,
        motivation: record.motivation,
        daySequence: trade.daySequence ?? null,
        executedAt: record.executedAt?.toISOString() ?? null,
      })
      byDate.set(trade.tradeDate, dayTrades)
    }

    // Rakuten's exports carry no execution time — only 約定日 — so unless the
    // day's order has been set by hand there is no true intraday order to
    // restore. Group by instrument instead, opens before closes, which puts a
    // same-day round trip on adjacent rows and matches the order the engine
    // processed that pool in.
    const ordered = orderedPoolDays(
      records.map((record) => record.trade).filter((trade) => trade.tradeDate >= first && trade.tradeDate <= last),
    )
    const placed = (trade: CalendarTrade, date: string) =>
      ordered.has(`${date}\0${poolKey(trade.symbol, trade.accountType as AccountType)}`)
    for (const [date, dayTrades] of byDate) {
      if (dayTrades.every((trade) => placed(trade, date))) {
        dayTrades.sort((left, right) => (left.daySequence ?? 0) - (right.daySequence ?? 0))
        continue
      }
      dayTrades.sort((left, right) => {
        if (left.symbol !== right.symbol) return left.symbol.localeCompare(right.symbol)
        if (left.accountType !== right.accountType)
          return left.accountType.localeCompare(right.accountType)
        // Within a pool the user has ordered, their order; the engine agrees.
        if (placed(left, date)) return (left.daySequence ?? 0) - (right.daySequence ?? 0)
        const leftOpens = OPENING_SIDES.includes(left.side) ? 0 : 1
        const rightOpens = OPENING_SIDES.includes(right.side) ? 0 : 1
        return leftOpens - rightOpens
      })
    }

    const journal = new Map(
      (await listNotes(context.userId, first, last)).map((note) => [note.date, note]),
    )

    const inMonth = engine.realized.filter((close) => close.tradeDate >= first && close.tradeDate <= last)
    // Summed from the rows' own whole-yen amounts, so the day's total is the
    // sum of the figures the dialog lists above it.
    const cashOf = (list: readonly CalendarTrade[], opening: boolean) =>
      list
        // A 再投資 buys units with a distribution: no cash leaves the account.
        .filter((trade) => trade.side !== 'REINVEST' && OPENING_SIDES.includes(trade.side) === opening)
        .reduce((sum, trade) => sum.add(trade.amountJpy), ZERO)
        .toFixed(0)
    const days: CalendarDay[] = []
    for (let dayOfMonth = 1; dayOfMonth <= lastDay; dayOfMonth++) {
      const date = `${String(year)}-${String(month).padStart(2, '0')}-${String(dayOfMonth).padStart(2, '0')}`
      const split = daily.get(date)
      const note = journal.get(date)
      const dayTrades = byDate.get(date) ?? []
      days.push({
        date,
        realizedJpy: split ? split.totalJpy.toFixed(0) : null,
        markets: split ? toSplitView(split) : null,
        tradeCount: dayTrades.length,
        paidJpy: cashOf(dayTrades, true),
        receivedJpy: cashOf(dayTrades, false),
        ordered: dayTrades.length > 0 && dayTrades.every((trade) => placed(trade, date)),
        // Only pools the owner ordered are compared: elsewhere the list is the
        // engine's grouping, which says nothing about time.
        orderContradictsTimes: orderContradictsTimes(
          dayTrades.filter((trade) => placed(trade, date)),
          (trade) => poolKey(trade.symbol, trade.accountType as AccountType),
          (trade) => (trade.executedAt ? new Date(trade.executedAt) : null),
        ),
        trades: dayTrades,
        note: note
          ? {
              title: note.title,
              body: note.body,
              mood: note.mood,
              motivation: note.motivation,
              tags: note.tags,
            }
          : null,
      })
    }
    // Each week's closes through the same split as its days, so a week and
    // the days in it cannot disagree.
    const weeks = monthWeeks(first.slice(0, 7)).map((dates): CalendarWeek => {
      const from = dates[0] ?? first
      const to = dates.at(-1) ?? last
      const closes = inMonth.filter((close) => close.tradeDate >= from && close.tradeDate <= to)
      return {
        from,
        to,
        markets: closes.length ? toSplitView(splitByMarket(closes)) : null,
        tradeCount: days
          .filter((day) => day.date >= from && day.date <= to)
          .reduce((count, day) => count + day.tradeCount, 0),
      }
    })

    return {
      days,
      weeks,
      markets: inMonth.length ? toSplitView(splitByMarket(inMonth)) : null,
      summary: summarizeMonth(days),
    }
  })
