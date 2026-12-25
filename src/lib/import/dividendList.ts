/**
 * 配当金・分配金・利金一覧 — `dividendlist_*.csv`
 *
 * Every payout with the account, gross, tax and exchange rate Rakuten itself
 * used, US share dividends included. The monthly statement has only the credited
 * amount and leaves the rest to be worked out, so where both name a payout this
 * one's figures stand — see `planImport`.
 *
 * Taxes are in yen on every row, whatever the payout is in. 申告レート is the rate
 * domestic tax is worked out at; 為替レート only converted the foreign tax.
 */
import Decimal from 'decimal.js'
import { canonicalSymbol } from '../domain/instruments'
import {
  emptyParseResult,
  TAX_EXEMPT_ACCOUNTS,
  TAX_RATE_LOCAL,
  ZERO,
  type AssetClass,
  type Currency,
  type ParseResult,
} from '../domain/types'
import {
  jtrim,
  makeOccurrenceCounter,
  parseAccountType,
  parseDate,
  parseNum,
  parseNumOrZero,
  rowHash,
  splitCsvLine,
  toHalfWidth,
} from './util'

/** 商品. Bond interest (利金) has nowhere to go: the app holds no bonds. */
function assetClassOf(product: string): AssetClass | null {
  if (product.includes('国内株式')) return 'JP_EQUITY'
  if (product.includes('米国株式')) return 'US_EQUITY'
  if (product.includes('投信') || product.includes('投資信託') || product.includes('MMF')) return 'FUND'
  return null
}

function currencyOf(label: string): Currency | null {
  if (label === '円') return 'JPY'
  if (label.includes('USドル') || label.includes('米ドル')) return 'USD'
  return null
}

/**
 * 国内税額 is one figure for two taxes. 住民税 is 5% with the fraction dropped,
 * and the rest is income tax: checked against every taxable row of a real list.
 */
function splitDomestic(total: Decimal, base: Decimal, places: number) {
  const localTax = Decimal.min(total, base.mul(TAX_RATE_LOCAL).toDecimalPlaces(places, Decimal.ROUND_DOWN))
  return { localTax, incomeTax: total.sub(localTax) }
}

/** Rakuten rounds the dollar tax its own way, up to a cent or two from the yen figure. */
const DOLLAR_SLACK = new Decimal('0.03')

export function parseDividendList(text: string, sourceFile: string): ParseResult {
  const result = emptyParseResult()
  const occurrence = makeOccurrenceCounter()

  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const cols = splitCsvLine(line)
    const payDate = parseDate(cols[0])
    // The title and the header; nothing else lacks a date.
    if (!payDate) continue

    const refuse = (message: string) => {
      result.errors.push({ file: sourceFile, line: index + 1, message, raw: line.slice(0, 200) })
    }
    const product = toHalfWidth(cols[1] ?? '')
    const assetClass = assetClassOf(product)
    const accountType = parseAccountType(cols[2])
    const code = toHalfWidth(cols[3] ?? '')
    const name = jtrim(cols[4])
    const currency = currencyOf(toHalfWidth(cols[5] ?? ''))
    const gross = parseNum(cols[8])
    const net = parseNum(cols[13])
    if (!assetClass) {
      refuse(`${product || 'this kind of product'} is not supported`)
      continue
    }
    if (!currency) {
      refuse(`payout in an unsupported currency (${jtrim(cols[5])})`)
      continue
    }
    if (!accountType || !name || !gross || !net) {
      refuse('missing required field (account/name/amount)')
      continue
    }
    // A dollar fund sold in small lots lists payouts of $0.00.
    if (gross.isZero()) continue

    const foreignTaxJpy = parseNumOrZero(cols[9])
    const domesticJpy = parseNumOrZero(cols[12])
    const rate = parseNum(cols[11])
    if (currency === 'USD' && !rate?.gt(0)) {
      refuse('dollar payout with no exchange rate')
      continue
    }

    // Guards the reading of the columns, not Rakuten's sums: which currency a
    // gross is in is only said in a header shared by both.
    const taxJpy = foreignTaxJpy.add(domesticJpy)
    const expected = gross.sub(rate && currency === 'USD' ? taxJpy.div(rate) : taxJpy)
    if (expected.sub(net).abs().gt(currency === 'USD' ? DOLLAR_SLACK : 1)) {
      refuse('gross less tax does not come to the amount received')
      continue
    }

    const inDollars = currency === 'USD' && rate !== null
    // In the payout's own currency, tied to the credited amount rather than to
    // the converted yen, so that gross less the taxes is what arrived.
    const foreignTax = inDollars
      ? foreignTaxJpy.div(parseNum(cols[10]) ?? rate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
      : foreignTaxJpy
    const native = splitDomestic(
      Decimal.max(ZERO, gross.sub(foreignTax).sub(net)),
      gross.sub(foreignTax),
      inDollars ? 2 : 0,
    )
    const inYen = inDollars
      ? splitDomestic(domesticJpy, gross.mul(rate).floor().sub(foreignTaxJpy), 0)
      : null

    const symbol = canonicalSymbol(code || name)
    const identity = [payDate, symbol, accountType, parseNumOrZero(cols[7]).toFixed(), gross.toFixed(), net.toFixed()]
    result.dividends.push({
      payDate,
      symbol,
      name: canonicalSymbol(name),
      accountType,
      kind: assetClass === 'FUND' ? 'DISTRIBUTION' : 'DIVIDEND',
      netAmount: net,
      currency,
      sourceRowHash: rowHash(['DIVLIST', ...identity, occurrence(identity.join('|'))]),
      sourceFile,
      stated: {
        assetClass,
        grossAmount: gross,
        incomeTax: native.incomeTax,
        localTax: native.localTax,
        isTaxable: !TAX_EXEMPT_ACCOUNTS.includes(accountType),
        fxRate: inDollars ? rate : null,
        incomeTaxJpy: inYen?.incomeTax ?? null,
        localTaxJpy: inYen?.localTax ?? null,
        foreignTaxJpy,
      },
    })
  }

  return result
}
