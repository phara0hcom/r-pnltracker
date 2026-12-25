/**
 * Dividend account attribution and withholding reconstruction.
 *
 * The monthly statement's cash ledger reports dividends as a bare credit with
 * no account column — but tax treatment depends entirely on which account held
 * the units: 特定 is withheld at 20.315%, every NISA frame is exempt.
 *
 * Attribution works because distributions are strictly proportional to units
 * held. Where one instrument is held across several accounts, the statement
 * emits one ledger row per account, so sorting holdings and amounts by size and
 * pairing them recovers the split.
 *
 * Verified against the 2025-12-05 netWIN distribution, which pays ¥500.00 per
 * 10,000 口 to both accounts:
 *   旧NISA  437,094 口 → ¥21,855 exempt
 *   特定      18,535 口 → ¥927 gross → ¥142 income + ¥46 local → ¥739 net
 * The ¥927/¥142/¥46 triple matches the official 特定口座年間取引報告書 exactly.
 */
import Decimal from 'decimal.js'
import { createStatementResolver } from '../domain/instruments'
import {
  TAX_EXEMPT_ACCOUNTS,
  TAX_RATE_INCOME,
  TAX_RATE_LOCAL,
  TAX_RATE_TOTAL,
  ZERO,
  type AccountType,
  type AssetClass,
  type Currency,
  type NormalizedDividend,
  type NormalizedTrade,
} from '../domain/types'
import { toHalfWidth } from '../import/util'
import { runEngine } from '../pnl/engine'

const ROUND = Decimal.ROUND_HALF_UP

export interface AttributedDividend extends NormalizedDividend {
  /** Before withholding. Equals `netAmount` for tax-exempt accounts. */
  grossAmount: Decimal
  /** 所得税 + 復興特別所得税 (15.315%). Zero when exempt. */
  incomeTax: Decimal
  /** 住民税 (5%). Zero when exempt. */
  localTax: Decimal
  /** TTB for the pay date, and the withholding in yen at it. Dollar payouts only. */
  fxRate?: Decimal | null
  incomeTaxJpy?: Decimal | null
  localTaxJpy?: Decimal | null
  /** Tax withheld abroad, in yen. Null when the source does not say. */
  foreignTaxJpy?: Decimal | null
  /** The figures are Rakuten's own, not worked out here. */
  isStated?: boolean
  isTaxable: boolean
  /** False when the account was inferred: no holding was found, or it moved between accounts. */
  attributionConfident: boolean
}

/**
 * Reconstruct the pre-withholding amount from the credited figure.
 *
 * Rakuten reports dividends net. Japanese withholding is 15.315% income +
 * 5% local, each rounded independently, so the gross is recovered by dividing
 * by the combined rate and rounding to the currency's smallest unit: the yen,
 * or the cent for a payout in dollars.
 */
export function grossUpDividend(
  net: Decimal,
  currency: Currency = 'JPY',
): {
  gross: Decimal
  incomeTax: Decimal
  localTax: Decimal
} {
  const places = currency === 'USD' ? 2 : 0
  const unit = new Decimal(10).pow(-places)

  const withholdingFor = (gross: Decimal) => ({
    incomeTax: gross.mul(TAX_RATE_INCOME).toDecimalPlaces(places, ROUND),
    localTax: gross.mul(TAX_RATE_LOCAL).toDecimalPlaces(places, ROUND),
  })

  const estimate = net.div(new Decimal(1).sub(TAX_RATE_TOTAL)).toDecimalPlaces(places, ROUND)

  // The two taxes are rounded independently, so the naive estimate can miss the
  // exact gross by a unit or two. Probe the neighbourhood for the value whose
  // withholding reproduces the credited amount, so gross − tax always ties back
  // to what Rakuten actually paid.
  for (const delta of [0, 1, -1, 2, -2, 3, -3]) {
    const gross = estimate.add(unit.mul(delta))
    if (gross.lte(0)) continue
    const { incomeTax, localTax } = withholdingFor(gross)
    if (gross.sub(incomeTax).sub(localTax).eq(net)) return { gross, incomeTax, localTax }
  }

  // Unreachable net (rounding makes some values impossible) — return the
  // closest estimate rather than failing the import.
  return { gross: estimate, ...withholdingFor(estimate) }
}

/**
 * The asset class of a payout whose name matched no trade.
 *
 * The cash ledger does not state one. 分配金 is what a fund pays — a dollar MMF
 * is never in the trade history, so its payouts always land here — and 配当金 is
 * a share's, whose market follows the ledger it was credited to.
 */
export function payoutAssetClass(payout: Pick<NormalizedDividend, 'kind' | 'currency' | 'stated'>): AssetClass {
  if (payout.stated) return payout.stated.assetClass
  if (payout.kind === 'DISTRIBUTION') return 'FUND'
  return payout.currency === 'USD' ? 'US_EQUITY' : 'JP_EQUITY'
}

/** A payout's figures in yen. */
export interface YenPayout {
  gross: Decimal
  incomeTax: Decimal
  localTax: Decimal
  foreignTax: Decimal
  net: Decimal
}

/**
 * Withholding on a dollar payout, in yen.
 *
 * Tax on foreign-currency income is worked out in yen: the gross is converted at
 * TTB — the rate the bank buys dollars at — for the day it was paid, then taxed,
 * with fractions of a yen dropped. That is how SBI and Sony describe theirs for
 * a dollar MMF; Rakuten's own rate and rounding are not in any export, so this
 * can differ from its figure by a yen or so.
 */
export function withholdingInYen(
  gross: Decimal,
  ttb: Decimal,
  isTaxable: boolean,
): { incomeTax: Decimal; localTax: Decimal } {
  if (!isTaxable) return { incomeTax: ZERO, localTax: ZERO }
  const grossJpy = gross.mul(ttb).floor()
  return {
    incomeTax: grossJpy.mul(TAX_RATE_INCOME).floor(),
    localTax: grossJpy.mul(TAX_RATE_LOCAL).floor(),
  }
}

/**
 * A payout as the yen totals count it, or null for a dollar one with no rate —
 * which must be left out rather than added as though $1 were ¥1.
 */
export function yenOf(payout: AttributedDividend): YenPayout | null {
  const foreignTax = payout.foreignTaxJpy ?? ZERO
  if (payout.currency === 'JPY') {
    const { grossAmount: gross, incomeTax, localTax, netAmount: net } = payout
    return { gross, incomeTax, localTax, foreignTax, net }
  }
  const { fxRate, incomeTaxJpy, localTaxJpy } = payout
  if (!fxRate || !incomeTaxJpy || !localTaxJpy) return null
  const gross = payout.grossAmount.mul(fxRate).floor()
  return {
    gross,
    incomeTax: incomeTaxJpy,
    localTax: localTaxJpy,
    foreignTax,
    net: gross.sub(incomeTaxJpy).sub(localTaxJpy).sub(foreignTax),
  }
}

/** Foreign tax in the payout's own currency: what the domestic taxes leave unexplained. */
export function foreignTaxOf(payout: AttributedDividend): Decimal {
  if (!payout.foreignTaxJpy?.gt(0)) return ZERO
  return payout.grossAmount.sub(payout.incomeTax).sub(payout.localTax).sub(payout.netAmount)
}

/** Units held per account for one instrument, as of a date (settlement basis). */
function holdingsAt(
  trades: NormalizedTrade[],
  symbol: string,
  asOf: string,
): { accountType: AccountType; quantity: Decimal }[] {
  const settledByThen = trades.filter((trade) => trade.settleDate <= asOf)
  return runEngine(settledByThen)
    .positions.filter((position) => position.symbol === symbol && position.quantity.gt(0))
    .map((position) => ({ accountType: position.accountType, quantity: position.quantity }))
    // Largest holding first — the caller pairs this against payments sorted the
    // same way, so the order is part of the contract, not presentation.
    .sort((left, right) => right.quantity.cmp(left.quantity))
}

/**
 * The last account that held an instrument before a date.
 *
 * Needed because a dividend's record date precedes its payment date: フルキャスト
 * was sold on 2026-02-18 but paid out on 2026-03-12, so there is no holding at
 * payment time even though the dividend is genuinely owed to that account.
 */
function lastKnownAccount(
  trades: NormalizedTrade[],
  symbol: string,
  before: string,
): AccountType | null {
  // Newest first, so the first entry is the most recent holder.
  const priorTrades = trades
    .filter((trade) => trade.symbol === symbol && trade.tradeDate <= before)
    .sort((left, right) => (left.tradeDate < right.tradeDate ? 1 : -1))
  return priorTrades[0]?.accountType ?? null
}

/** How long before a share's dividend is paid its record date can be. */
const RECORD_DATE_WINDOW_DAYS = 120

/**
 * Whether trades since a possible record date moved an instrument between accounts.
 *
 * Entitlement is fixed on the record date, which no statement gives and which
 * comes months before payment, while a payment is matched to the holdings on the
 * day it is paid. If only one account traded or held it in between, both days
 * name the same account; if two did, the match is a guess and must say so.
 */
function accountsShifted(trades: NormalizedTrade[], symbol: string, payDate: string): boolean {
  const from = new Date(Date.parse(payDate) - RECORD_DATE_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10)
  const moved = trades.some(
    (trade) => trade.symbol === symbol && trade.settleDate > from && trade.settleDate <= payDate,
  )
  if (!moved) return false
  const accounts = [...holdingsAt(trades, symbol, from), ...holdingsAt(trades, symbol, payDate)]
  return new Set(accounts.map((holding) => holding.accountType)).size > 1
}

/**
 * Assign each dividend to the account that earned it and compute withholding.
 *
 * Dividends for the same instrument and date are matched to accounts by size:
 * the largest holding receives the largest payment, because the per-unit rate
 * is identical across accounts.
 */
export function attributeDividends(
  dividends: NormalizedDividend[],
  trades: NormalizedTrade[],
): AttributedDividend[] {
  // Statements name instruments; the engine keys on codes and canonical fund
  // names. Without this bridge no dividend matches a holding.
  const resolve = createStatementResolver(trades, toHalfWidth)

  // One group per (instrument, pay date) — the payments that must be shared out
  // between accounts.
  const byInstrumentAndDate = new Map<string, NormalizedDividend[]>()
  const attributed: AttributedDividend[] = []
  const traded = new Set(trades.map((trade) => trade.symbol))
  for (const payout of dividends) {
    if (payout.stated) {
      const { assetClass, ...figures } = payout.stated
      // A share comes with its code; a fund only with a name.
      const symbol =
        assetClass === 'FUND' && !traded.has(payout.symbol) ? (resolve(payout.name) ?? payout.symbol) : payout.symbol
      attributed.push({ ...payout, ...figures, symbol, isStated: true, attributionConfident: true })
      continue
    }
    const key = `${payout.symbol}|${payout.payDate}`
    const existing = byInstrumentAndDate.get(key)
    if (existing) existing.push(payout)
    else byInstrumentAndDate.set(key, [payout])
  }

  for (const [, payouts] of byInstrumentAndDate) {
    const first = payouts[0]!
    const resolvedSymbol = resolve(first.symbol)
    const holdings = resolvedSymbol ? holdingsAt(trades, resolvedSymbol, first.payDate) : []
    // Largest payment ↔ largest holding; both lists are sorted descending, so
    // position `rank` in one lines up with `rank` in the other.
    const shifted =
      first.kind === 'DIVIDEND' && resolvedSymbol !== null && accountsShifted(trades, resolvedSymbol, first.payDate)
    const largestFirst = [...payouts].sort((left, right) => right.netAmount.cmp(left.netAmount))

    largestFirst.forEach((payout, rank) => {
      let account = holdings[rank]?.accountType ?? null
      let confident = account != null && !shifted

      if (!account && resolvedSymbol) {
        // Paid after the position closed — a dividend's record date precedes
        // its payment date, so fall back to whoever last held it.
        account = lastKnownAccount(trades, resolvedSymbol, payout.payDate)
        confident = false
      }

      const accountType: AccountType = account ?? 'SPECIFIC'
      const isTaxable = !TAX_EXEMPT_ACCOUNTS.includes(accountType)

      const { gross, incomeTax, localTax } = isTaxable
        ? grossUpDividend(payout.netAmount, payout.currency)
        : { gross: payout.netAmount, incomeTax: ZERO, localTax: ZERO }

      attributed.push({
        ...payout,
        symbol: resolvedSymbol ?? payout.symbol,
        accountType,
        grossAmount: gross,
        incomeTax,
        localTax,
        isTaxable,
        attributionConfident: confident,
      })
    })
  }

  return attributed.sort((left, right) =>
    left.payDate < right.payDate ? -1 : left.payDate > right.payDate ? 1 : 0,
  )
}
