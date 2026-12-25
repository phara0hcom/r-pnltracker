/**
 * Core domain types shared by parsers, the P&L engine, and the UI.
 *
 * Money and quantities are carried as `Decimal` (decimal.js) everywhere inside
 * the engine. Fund unit counts run to 7+ significant digits (e.g. 1,032,403 口)
 * and binary floats accumulate visible drift across 300+ trades, so floats are
 * never used for value-bearing arithmetic.
 */
import Decimal from 'decimal.js'

/** Rakuten tax-shelter buckets. Cost-basis pools are keyed per account type. */
export type AccountType =
  | 'SPECIFIC' // 特定       — taxable, 20.315% withheld at source
  | 'NISA_OLD' // 旧NISA     — legacy NISA, separate from the ¥18M lifetime cap
  | 'NISA_GROWTH' // NISA成長投資枠 — ¥2.4M/yr
  | 'NISA_TSUMITATE' // NISAつみたて投資枠 — ¥1.2M/yr

/** New-NISA frames only. 旧NISA is deliberately excluded — separate system. */
export const NEW_NISA_ACCOUNTS = ['NISA_GROWTH', 'NISA_TSUMITATE'] as const

export const TAX_EXEMPT_ACCOUNTS: readonly AccountType[] = [
  'NISA_OLD',
  'NISA_GROWTH',
  'NISA_TSUMITATE',
]

/**
 * The account split offered on the analysis screens.
 *
 * Three buckets rather than the four `AccountType`s, because the question being
 * asked is "taxed or not". All three NISA frames — including 旧NISA, which is a
 * separate system for *quota* purposes — are alike here: tax-free. Isolating a
 * single NISA frame is a quota question, which the NISA screen answers.
 */
export type AccountFilter = 'ALL' | 'NISA' | 'SPECIFIC'

export const ACCOUNT_FILTERS: readonly AccountFilter[] = ['ALL', 'NISA', 'SPECIFIC']

export function matchesAccountFilter(account: AccountType, filter: AccountFilter): boolean {
  switch (filter) {
    case 'ALL':
      return true
    case 'NISA':
      return TAX_EXEMPT_ACCOUNTS.includes(account)
    case 'SPECIFIC':
      return !TAX_EXEMPT_ACCOUNTS.includes(account)
  }
}

export type AssetClass = 'JP_EQUITY' | 'US_EQUITY' | 'FUND'

/**
 * Which of Rakuten's two accounts a holding sits in: the yen one (Japanese
 * stocks *and* funds) or the dollar one (US stocks). The same split
 * `lib/pnl/markets.ts` totals realized results through, so a figure on one
 * screen is never filed under a different market on another.
 */
export const MARKETS = ['JP', 'US'] as const

export type Market = (typeof MARKETS)[number]

/**
 * The one place an asset class is assigned a market. `lib/pnl/markets.ts` and
 * the exit-rule trading calendars ask this rather than repeating the test.
 */
export const marketOf = (assetClass: AssetClass): Market => (assetClass === 'US_EQUITY' ? 'US' : 'JP')

/**
 * The market switch: both, or one. Orthogonal to `AccountFilter`. Derived from
 * `MARKETS` so the URL schema built from it cannot fall behind a new market.
 */
export const MARKET_FILTERS = ['ALL', ...MARKETS] as const

export type MarketFilter = (typeof MARKET_FILTERS)[number]

export const matchesMarketFilter = (assetClass: AssetClass, filter: MarketFilter): boolean =>
  filter === 'ALL' || marketOf(assetClass) === filter

export type Currency = 'JPY' | 'USD'

/**
 * BUY/SELL are cash trades. REINVEST is a fund distribution reinvested into
 * units — it adds units *and* cost basis with no external cash movement.
 * REDEEM (解約) is a fund redemption; economically identical to SELL.
 */
export type TradeSide = 'BUY' | 'SELL' | 'REINVEST' | 'REDEEM'

/** Sides that increase a position. */
export const OPENING_SIDES: readonly TradeSide[] = ['BUY', 'REINVEST']
/** Sides that decrease a position and realize P&L. */
export const CLOSING_SIDES: readonly TradeSide[] = ['SELL', 'REDEEM']

export interface Instrument {
  /** Ticker for equities (`8411`, `AMD`); fund name for投信 (no code in exports). */
  symbol: string
  name: string
  assetClass: AssetClass
  /** Currency the instrument is *quoted* in, not the settlement currency. */
  currency: Currency
  exchange?: string
}

/**
 * One normalized trade. Every parser emits this shape regardless of which of
 * the five Rakuten formats it came from.
 *
 * All amounts are in the instrument's native currency, EXCEPT `netAmountJpy`
 * which is the JPY-converted settlement value used for cost basis.
 */
export interface NormalizedTrade {
  tradeDate: string // 約定日, YYYY-MM-DD
  settleDate: string // 受渡日, YYYY-MM-DD — tax attribution uses this
  symbol: string
  name: string
  assetClass: AssetClass
  accountType: AccountType
  side: TradeSide
  /** Shares, or 口 for funds (already in raw units, not per-10,000). */
  quantity: Decimal
  /** Per *single* unit. Fund 基準価額 is quoted per 10,000 口 and is divided down at parse time. */
  unitPrice: Decimal
  currency: Currency
  /** Brokerage commission, native currency. */
  fee: Decimal
  /** Consumption tax on the commission (JP) or withholding (US). NOT capital gains tax. */
  feeTax: Decimal
  /** 諸費用 / SEC fee. */
  otherCost: Decimal
  /** USD→JPY rate on the trade. 1 for natively-JPY instruments. */
  fxRate: Decimal
  /** qty × unitPrice, native currency, before fees. */
  grossAmount: Decimal
  /** Cash actually paid (buy) or received (sell), native currency. */
  netAmount: Decimal
  /** `netAmount × fxRate`. The value cost basis and realized P&L are tracked in. */
  netAmountJpy: Decimal
  /** False when 受渡金額 was "-" (trade not yet settled); amount was derived. */
  isSettled: boolean
  /** Rakuten points applied to the purchase. Informational — already inside `netAmount`. */
  pointsUsed?: Decimal
  /**
   * Position within its 約定日, when the order of that day has been set by hand.
   *
   * Rakuten exports no execution time, so without this a day's trades are
   * ordered opens-first. That is safe but not always true — buy 29, sell 20,
   * buy 2, sell 11 is averaged as if all 31 were bought first, which moves
   * realized P&L between the two sells. Only honoured when every trade on the
   * date carries one; see `sortTradesForEngine`.
   */
  daySequence?: number
  /** sha256 of the identifying fields — makes re-importing overlapping exports idempotent. */
  sourceRowHash: string
  sourceFile: string
}

export type DividendKind = 'DIVIDEND' | 'DISTRIBUTION' // 配当金 | 分配金

export interface NormalizedDividend {
  payDate: string
  symbol: string
  name: string
  accountType: AccountType
  kind: DividendKind
  /** As credited. Rakuten's statement reports the post-withholding figure. */
  netAmount: Decimal
  currency: Currency
  sourceRowHash: string
  sourceFile: string
  /** Rakuten's own figures, from the 配当金・分配金・利金 list. A statement gives none. */
  stated?: StatedPayout
}

/** What the statement leaves to be worked out and the dividend list states. */
export interface StatedPayout {
  assetClass: AssetClass
  grossAmount: Decimal
  /** Domestic tax in the payout's own currency. */
  incomeTax: Decimal
  localTax: Decimal
  isTaxable: boolean
  /** 申告レート, and the domestic tax in yen. Null on a yen payout. */
  fxRate: Decimal | null
  incomeTaxJpy: Decimal | null
  localTaxJpy: Decimal | null
  /** 外国税額: what the US withheld, in yen. Taken even in a NISA account. */
  foreignTaxJpy: Decimal
}

/** Month-end holdings from 取引残高報告書 — used purely to validate the engine. */
export interface PositionSnapshot {
  asOf: string
  symbol: string
  name: string
  /**
   * Taken from the statement's own section header (国内株式 / 外国株式 / 投信).
   *
   * Carried rather than inferred at insert time: a statement imported before
   * its trade history is otherwise the row that creates the instrument, and a
   * guess there is permanent — nothing later corrects it.
   */
  assetClass: AssetClass
  accountType: AccountType
  quantity: Decimal
  valuationJpy: Decimal
}

export type CashMovementKind = 'DEPOSIT' | 'WITHDRAWAL' | 'TRANSFER'

export interface NormalizedCashMovement {
  date: string
  kind: CashMovementKind
  description: string
  amount: Decimal
  currency: Currency
  sourceRowHash: string
}

/** Everything one source file can yield. */
export interface ParseResult {
  trades: NormalizedTrade[]
  dividends: NormalizedDividend[]
  snapshots: PositionSnapshot[]
  cashMovements: NormalizedCashMovement[]
  /** Non-fatal row-level problems. Parsing never throws on a single bad row. */
  errors: ParseError[]
}

export interface ParseError {
  file: string
  line: number
  message: string
  raw?: string
}

export const emptyParseResult = (): ParseResult => ({
  trades: [],
  dividends: [],
  snapshots: [],
  cashMovements: [],
  errors: [],
})

export const ZERO = new Decimal(0)
export const ONE = new Decimal(1)

/** Japanese capital gains: 15% income + 0.315% reconstruction + 5% local. */
export const TAX_RATE_TOTAL = new Decimal('0.20315')
export const TAX_RATE_INCOME = new Decimal('0.15315')
export const TAX_RATE_LOCAL = new Decimal('0.05')

/** Fund 基準価額 is quoted per 10,000 口. */
export const FUND_UNIT_DIVISOR = new Decimal(10_000)
