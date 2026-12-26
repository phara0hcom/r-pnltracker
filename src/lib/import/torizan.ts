/**
 * 取引残高報告書 (`*_torizan.csv`) — the monthly statement.
 *
 * This file is not a single table. It is ~8 sections, each with its own header
 * row, separated by `-----` rules, so it is walked as a state machine rather
 * than parsed as CSV.
 *
 * Two sections matter:
 *   お預り残高                        → month-end holdings (validation oracle)
 *   取引明細（金銭及び有価証券の推移）  → cash ledger, the ONLY source of dividends
 *
 * The cash ledger is further split by currency with `【円】` / `【ＵＳドル…】`
 * marker rows, so the active currency is tracked while walking.
 */
import type Decimal from 'decimal.js'
import {
  emptyParseResult,
  FUND_UNIT_DIVISOR,
  type AssetClass,
  type CashMovementKind,
  type Currency,
  type DividendKind,
  type ParseResult,
} from '../domain/types'
import {
  extractCode,
  isBlank,
  isSeparator,
  jtrim,
  parseAccountType,
  parseDate,
  parseNum,
  rowHash,
  splitCsvLine,
  toHalfWidth,
} from './util'

type Section = 'NONE' | 'HOLDINGS' | 'CASH_LEDGER' | 'OTHER'

const SECTION_TITLES: Record<string, Section> = {
  お預り残高: 'HOLDINGS',
  '取引明細（金銭及び有価証券の推移）': 'CASH_LEDGER',
}

/** 商品等 column in the holdings table → asset class. */
function holdingAssetClass(shohin: string): AssetClass | null {
  const label = jtrim(shohin)
  if (label.includes('国内株式')) return 'JP_EQUITY'
  if (label.includes('外国株式')) return 'US_EQUITY'
  // 外国累積投資 is the dollar MMF. Its 数量 is in the same 口 as its trades.
  if (label.includes('国内投信') || label.includes('外国投信') || label.includes('外国累積投資')) return 'FUND'
  return null // 金銭等 (cash), 債券, etc.
}

/** Currency marker rows look like `【円】` or `【ＵＳドル　　（USD ）】`. */
function currencyFromMarker(cell: string): Currency | null {
  const normalized = toHalfWidth(cell)
  if (!normalized.includes('【')) return null
  if (normalized.includes('USD') || normalized.includes('ドル')) return 'USD'
  if (normalized.includes('円')) return 'JPY'
  return null
}

function cashKind(torihiki: string): CashMovementKind | null {
  const t = jtrim(torihiki).replace(/\s|　/g, '')
  if (t === '入金') return 'DEPOSIT'
  if (t === '出金') return 'WITHDRAWAL'
  if (t === '振替' || t === '振替出金' || t === '振替入金') return 'TRANSFER'
  return null
}

function dividendKind(torihiki: string): DividendKind | null {
  const t = jtrim(torihiki).replace(/\s|　/g, '')
  if (t === '配当金') return 'DIVIDEND'
  if (t === '分配金') return 'DISTRIBUTION'
  return null
}

export function parseTorizan(text: string, sourceFile: string): ParseResult {
  const result = emptyParseResult()
  const lines = text.split(/\r?\n/)

  // Statement is dated by filename: `20260630_torizan.csv`.
  const fnMatch = /(\d{4})(\d{2})(\d{2})/.exec(sourceFile)
  const asOf = fnMatch ? `${fnMatch[1]!}-${fnMatch[2]!}-${fnMatch[3]!}` : null

  let section: Section = 'NONE'
  let sawHeader = false
  let ledgerCurrency: Currency = 'JPY'

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (jtrim(line) === '') continue

    if (isSeparator(line)) {
      section = 'NONE'
      sawHeader = false
      continue
    }

    const cols = splitCsvLine(line)
    const first = jtrim(cols[0]);

    // A lone cell on a line is a section title.
    if (cols.filter((cell) => jtrim(cell) !== '').length === 1 && first !== '') {
      section = SECTION_TITLES[first] ?? 'OTHER'
      sawHeader = false
      continue
    }

    if (section === 'NONE' || section === 'OTHER') continue

    // First row after a section title is its column header.
    if (!sawHeader) {
      sawHeader = true
      continue
    }

    if (section === 'HOLDINGS') {
      parseHoldingRow(cols, asOf, sourceFile, result, i + 1)
    } else {
      const marker = currencyFromMarker(cols[2] ?? '')
      if (marker && isBlank(cols[0])) {
        // Currency divider row — switches the ledger's active currency.
        ledgerCurrency = marker
        continue
      }
      parseLedgerRow(cols, ledgerCurrency, sourceFile, result, i + 1)
    }
  }

  distinguishRepeats(result.dividends)
  distinguishRepeats(result.cashMovements)
  return result
}

/**
 * Gives a row identical to an earlier one in the same statement its own hash.
 *
 * Equal holdings in two exempt accounts are paid the same amount on the same
 * day, one ledger row each; sharing a hash, the second was dropped as already
 * imported. Only the repeats change, so hashes stored before this still match.
 */
function distinguishRepeats(rows: { sourceRowHash: string }[]): void {
  const seen = new Map<string, number>()
  for (const row of rows) {
    const nth = seen.get(row.sourceRowHash) ?? 0
    seen.set(row.sourceRowHash, nth + 1)
    if (nth > 0) row.sourceRowHash = rowHash([row.sourceRowHash, nth])
  }
}

/**
 * Holdings row:
 * 商品等, 口座, 銘柄名（銘柄コード）, 数量, 単位, 口／額面, 評価単価, 通貨, 評価金額, 通貨, 備考
 */
function parseHoldingRow(
  cols: string[],
  asOf: string | null,
  sourceFile: string,
  result: ParseResult,
  lineNo: number,
): void {
  if (!asOf) return
  // A holding left out would read as sold when the statement is checked against
  // the trades, so it is reported. The dollar MMF was dropped here unnoticed.
  const refuse = (message: string) => {
    result.errors.push({ file: sourceFile, line: lineNo, message })
  }
  const product = jtrim(cols[0])
  if (product === '' || product.includes('金銭等')) return
  const assetClass = holdingAssetClass(product)
  if (!assetClass) {
    refuse(`holding of an unsupported kind (${product})`)
    return
  }

  // This table alone writes 旧NISA as a bare `NISA`; the two new frames are
  // Ｎ成長 and Ｎ積立. Unread, those holdings were left out without a word.
  const label = toHalfWidth(cols[1] ?? '')
  const accountType = label === 'NISA' ? 'NISA_OLD' : parseAccountType(label)
  if (!accountType) {
    refuse(`holding in an unknown account (${label})`)
    return
  }

  const { name, code } = extractCode(cols[2] ?? '')
  const quantity = parseNum(cols[3])
  const valuation = parseNum(cols[8])
  if (!quantity || !valuation) {
    refuse('holding with no quantity or value')
    return
  }

  // Equities carry a (code); funds have none, so the name is the identity —
  // matching how the fund trade history identifies them.
  const symbol = code ? toHalfWidth(code) : normalizeFundName(name)

  result.snapshots.push({
    asOf,
    symbol,
    name: jtrim(name),
    assetClass,
    accountType,
    quantity,
    valuationJpy: valuation,
  })
}

/**
 * The statement abbreviates fund names (`楽天Ｐ日経２２５`) while the trade
 * history spells them out (`楽天・プラス・日経225インデックス・ファンド…`).
 * Snapshots are only used for validation, so the abbreviated form is kept and
 * reconciled by a lookup table in the validation test rather than guessed here.
 */
function normalizeFundName(name: string): string {
  return toHalfWidth(name).replace(/再投資コース$/, '').trim()
}

/**
 * Cash ledger row:
 * 受渡年月日, 約定年月日, 通貨名, 取引, 商品, 摘要・銘柄名, 数量, 単位,
 * 単価, 通貨（単価）, お預り金の減少, お預り金の増加
 */
function parseLedgerRow(
  cols: string[],
  currency: Currency,
  sourceFile: string,
  result: ParseResult,
  lineNo: number,
): void {
  const date = parseDate(cols[0])
  const torihiki = jtrim(cols[3])
  if (!date || torihiki === '') return

  const decrease = parseNum(cols[10])
  const increase = parseNum(cols[11])

  const dk = dividendKind(torihiki)
  if (dk) {
    // Dividends land as a credit; Rakuten reports the post-withholding figure.
    const amount = increase ?? decrease
    if (!amount) {
      result.errors.push({
        file: sourceFile,
        line: lineNo,
        message: `dividend row with no amount (${torihiki})`,
      })
      return
    }
    const name = normalizeFundName(jtrim(cols[5]))
    result.dividends.push({
      payDate: date,
      symbol: name,
      name,
      // The ledger does not carry an account column; attribution is resolved
      // later by matching the instrument against held positions.
      accountType: 'SPECIFIC',
      kind: dk,
      netAmount: amount,
      currency,
      sourceRowHash: rowHash(['DIV', date, name, dk, amount, currency]),
      sourceFile,
    })
    return
  }

  const ck = cashKind(torihiki)
  if (ck) {
    const amount = increase ?? decrease?.neg()
    if (!amount) return
    result.cashMovements.push({
      date,
      kind: ck,
      description: jtrim(cols[5]),
      amount,
      currency,
      sourceRowHash: rowHash(['CASH', date, torihiki, jtrim(cols[5]), amount, currency]),
    })
  }
  // Trade rows (特定買付 / Ｎ積立買付 / 特定再投資 / …) are intentionally ignored:
  // `tradehistory` is authoritative for trades and already covers them.
}

/** Exposed for the validation test that reconciles snapshots against the engine. */
export const FUND_UNIT_DIVISOR_FOR_SNAPSHOTS = FUND_UNIT_DIVISOR
export type { Decimal }
