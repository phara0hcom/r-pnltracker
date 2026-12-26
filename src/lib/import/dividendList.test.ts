/**
 * The 配当金・分配金・利金 list. Rows are copied from a real export, whose taxes
 * are Rakuten's own: they are what the split and the pairing have to agree with.
 */
import { describe, expect, it } from 'vitest'
import type { NormalizedDividend, ParseResult } from '../domain/types'
import { attributeDividends, foreignTaxOf, yenOf } from '../tax/dividends'
import { parseDividendList } from './dividendList'
import { planImport, type StoredDividend } from './plan'
import { parseTorizan } from './torizan'
import { detectFormat } from './tradeHistory'

const HEAD = [
  '配当金・分配金・利金一覧',
  '入金日(受渡日),商品,口座,銘柄コード,銘柄,受取通貨,単価[円/現地通貨],数量[株/口/額面],' +
    '配当金・分配金・利金合計(税引前)[円/現地通貨],外国税額[円],為替レート,申告レート,国内税額合計[円],受取金額(税引後)[円/現地通貨]',
]
const MMF_NAME = 'ノーザン・トラスト・米ドル・リクイディティ・ファンド(楽天・米ドルMMF)'
const SOXL =
  '"2026/10/01","米国株式","特定・一般","SOXL","DRX SEMICON BL3X","USドル","0.0929","29","2.69","42","157.12","156.46","75","1.95"'
const NISA =
  '"2026/06/08","国内株式","NISA成長投資枠","8411","みずほフィナンシャルＧ","円","-","200","14,500","-","-","-","0","14,500"'
const SEVEN =
  '"2026/11/13","国内株式","特定・一般","3382","セブン＆アイ・ＨＬＤＧＳ","円","30.00","800","24,000","-","-","-","4,875","19,125"'
const mmf = (day: string, gross: string, rate: string, tax: string, net: string) =>
  `"${day}","外貨建MMF","特定・一般","","${MMF_NAME}","USドル","-","94","${gross}","-","-","${rate}","${tax}","${net}"`
const MMF = mmf('2026/11/30', '1.16', '158.39', '37', '0.94')

const list = (...rows: string[]) => parseDividendList([...HEAD, ...rows].join('\n'), 'dividendlist_20261225.csv')
const statement = (...rows: string[]) =>
  parseTorizan(
    ['"取引明細（金銭及び有価証券の推移）"', '"受渡年月日","約定年月日","通貨名","取引"', ...rows].join('\n'),
    '20261130_torizan.csv',
  )
const STATEMENT_ROWS = [
  '"2026/11/13","","【円】","配当金","","セブン＆アイ・ＨＬＤＧＳ　　","","","","","","19,125"',
  '"","","【ＵＳドル　　　　（USD ）】","","","","","","","","",""',
  '"2026/11/30","","【ＵＳドル　　　　（USD ）】","分配金","","楽天米ドルＭＭＦ　　","","","","","","0.94"',
]

/** As an import would leave them stored. */
const stored = (payouts: NormalizedDividend[]): StoredDividend[] =>
  payouts.map((payout) => ({
    id: `row-${payout.sourceRowHash}`,
    sourceRowHash: payout.sourceRowHash,
    symbol: payout.symbol,
    payDate: payout.payDate,
    accountType: payout.accountType,
    kind: payout.kind,
    currency: payout.currency,
    netAmount: payout.netAmount.toFixed(),
    isStated: payout.stated !== undefined,
  }))

/** Attributed with no trades at all: a stated payout needs none. */
const only = (parsed: ParseResult) => attributeDividends(parsed.dividends, [])[0]!

describe('the dividend list', () => {
  it('is told apart from a Japanese trade history, which also has 銘柄コード', () => {
    expect(detectFormat([...HEAD, NISA].join('\n'))).toBe('DIVIDENDS')
  })

  it('reads a US dividend with both countries’ tax', () => {
    const payout = only(list(SOXL))
    expect(payout).toMatchObject({ symbol: 'SOXL', kind: 'DIVIDEND', accountType: 'SPECIFIC', attributionConfident: true })
    const inYen = yenOf(payout)!
    expect(inYen.foreignTax.toFixed()).toBe('42')
    expect(inYen.incomeTax.toFixed()).toBe('57')
    expect(inYen.localTax.toFixed()).toBe('18')
    // $2.69 at 156.46, less ¥42 and ¥75.
    expect(inYen.net.toFixed()).toBe('303')
    expect(foreignTaxOf(payout).toFixed()).toBe('0.27')
  })

  it('takes the gross and tax as stated, not worked out from the net', () => {
    const payout = only(list(SEVEN))
    expect(payout.grossAmount.toFixed()).toBe('24000')
    expect([payout.incomeTax.toFixed(), payout.localTax.toFixed()]).toEqual(['3675', '1200'])
  })

  it('leaves a NISA payout untaxed', () => {
    expect(only(list(NISA))).toMatchObject({ accountType: 'NISA_GROWTH', isTaxable: false })
  })

  it('skips $0.00, and keeps two payouts of one day apart', () => {
    const parsed = list(MMF, MMF, mmf('2026/11/30', '0.00', '158.39', '0', '0.00'))
    expect(parsed.errors).toEqual([])
    expect(new Set(parsed.dividends.map((payout) => payout.sourceRowHash)).size).toBe(2)
  })

  it('refuses a row whose figures do not agree, or that it cannot place', () => {
    const parsed = list(
      SEVEN.replace('24,000', '240.00'),
      SEVEN.replace('国内株式', '国内債券'),
      SOXL.replace('USドル', '香港ドル'),
      NISA,
    )
    expect(parsed.dividends).toHaveLength(1)
    expect(parsed.errors.map((error) => error.line)).toEqual([3, 4, 5])
  })
})

describe('one payout in both the list and a statement', () => {
  it('is updated by the list, whatever name the statement gave it', () => {
    const before = stored(statement(...STATEMENT_ROWS).dividends)
    expect(before).toHaveLength(2)
    const plan = planImport(list(SEVEN, MMF, SOXL), [], before)
    expect(plan.restatedDividends.map((row) => row.id)).toEqual(before.map((row) => row.id))
    expect(plan.newDividends.map((payout) => payout.symbol)).toEqual(['SOXL'])
  })

  it('is not added again by a statement arriving after the list', () => {
    const plan = planImport(statement(...STATEMENT_ROWS), [], stored(list(SEVEN, MMF).dividends))
    expect(plan.newDividends).toEqual([])
    expect(plan.restatedDividends).toEqual([])
    expect(plan.duplicateDividends).toBe(2)
  })

  it('is not changed by importing the list again', () => {
    const plan = planImport(list(SEVEN, MMF), [], stored(list(SEVEN, MMF).dividends))
    expect(plan.duplicateDividends).toBe(2)
    expect(plan.newDividends).toEqual([])
  })

  it('pairs one for one, so a second equal payout is still added', () => {
    const plan = planImport(list(MMF, MMF), [], stored(statement(...STATEMENT_ROWS.slice(1)).dividends))
    expect(plan.restatedDividends).toHaveLength(1)
    expect(plan.newDividends).toHaveLength(1)
  })
})

describe('a payout the list stored under a name since given an alias', () => {
  // The alias is in the hash the list gives now, not in the one stored then.
  const before = () => stored(list(MMF).dividends).map((row) => ({ ...row, sourceRowHash: 'before-the-alias' }))

  it('is not stored a second time', () => {
    const plan = planImport(list(MMF), [], before())
    expect(plan.newDividends).toEqual([])
    expect(plan.duplicateDividends).toBe(1)
  })

  it('stands for one payout only, and only in its own account', () => {
    expect(planImport(list(MMF, MMF), [], before()).newDividends).toHaveLength(1)
    const elsewhere = before().map((row) => ({ ...row, accountType: 'NISA_GROWTH' as const }))
    expect(planImport(list(MMF), [], elsewhere).newDividends).toHaveLength(1)
  })
})
