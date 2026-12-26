/** The month-end check, against the real exports and with one trade taken away. */
import { describe, expect, it } from 'vitest'
import { createHoldingResolver, createStatementResolver } from '../domain/instruments'
import { loadAllStatements, loadAllTrades } from '../import/loadFixtures'
import { parseTorizan } from '../import/torizan'
import { toHalfWidth } from '../import/util'
import { checkHoldings } from './statementCheck'

const trades = loadAllTrades().trades
const { snapshots } = loadAllStatements()
const months = [...new Set(snapshots.map((row) => row.asOf))].sort()
const heldAt = (asOf: string) => snapshots.filter((row) => row.asOf === asOf)

const HEAD = ['"お預り残高"', '"商品等","口座","銘柄名（銘柄コード）","数量","単位","口／額面","評価単価","通貨","評価金額","通貨","備考"']
const read = (...rows: string[]) => parseTorizan([...HEAD, ...rows].join('\n'), '20261130_torizan.csv')

describe('the month-end check', () => {
  it.each(months)('finds nothing wrong at %s, in either direction', (asOf) => {
    expect(checkHoldings(trades, heldAt(asOf), asOf)).toEqual([])
  })

  it('reports a holding the statement no longer lists', () => {
    const asOf = months.at(-1)!
    const [sold, ...rest] = heldAt(asOf)
    const found = checkHoldings(trades, rest, asOf)
    expect(found).toHaveLength(1)
    expect(found[0]!.statement.toFixed()).toBe('0')
    expect(found[0]!.app.toFixed()).toBe(sold!.quantity.toFixed())
  })

  it('reports a holding with no trades behind it', () => {
    const asOf = months.at(-1)!
    const found = checkHoldings([], heldAt(asOf).slice(0, 1), asOf)
    expect(found).toHaveLength(1)
    expect(found[0]!.app.toFixed()).toBe('0')
  })

  it('keeps accounts apart, so units in the wrong one do not cancel out', () => {
    const asOf = months.at(-1)!
    const [holding, ...rest] = heldAt(asOf).filter((row) => row.accountType === 'SPECIFIC')
    const others = heldAt(asOf).filter((row) => row.accountType !== 'SPECIFIC')
    const misfiled = { ...holding!, accountType: 'NISA_OLD' as const }
    const found = checkHoldings(trades, [misfiled, ...rest, ...others], asOf)
    const units = holding!.quantity.toFixed()
    expect(found.map((row) => [row.accountType, row.statement.toFixed(), row.app.toFixed()]).sort()).toEqual([
      ['NISA_OLD', units, '0'],
      ['SPECIFIC', '0', units],
    ])
  })

  it('adds up a holding the statement prints on two rows', () => {
    const asOf = months.at(-1)!
    const [holding, ...rest] = heldAt(asOf)
    const part = { ...holding!, quantity: holding!.quantity.sub(1) }
    const one = { ...holding!, quantity: holding!.quantity.sub(part.quantity) }
    expect(checkHoldings(trades, [part, one, ...rest], asOf)).toEqual([])
  })
})

describe('the holdings a statement lists', () => {
  it('match a traded name whose punctuation is printed full-width', () => {
    const resolve = createStatementResolver(
      [
        { symbol: 'KO', name: 'COCA COLA CO.' },
        { symbol: 'LLY', name: 'ELI LILLY & CO.' },
      ],
      toHalfWidth,
    )
    expect(resolve('ＣＯＣＡ　ＣＯＬＡ　ＣＯ．')).toBe('KO')
    expect(resolve('ＥＬＩ　ＬＩＬＬＹ　＆　ＣＯ．')).toBe('LLY')
  })

  it('include the dollar MMF, in the units it trades in', () => {
    const { snapshots: held, errors } = read(
      '"金銭等","―","お預り金","0","円","","","","0","円",""',
      '"外国累積投資","特定","楽天米ドルＭＭＦ　　　","640,989","口","１口あたり","0.01","USD","1,022,505","円","159.52円/USD"',
    )
    expect(errors).toEqual([])
    expect(held).toMatchObject([{ symbol: '楽天米ドルMMF', assetClass: 'FUND', accountType: 'SPECIFIC' }])
    expect(held[0]!.quantity.toFixed()).toBe('640989')
  })

  it('are matched to nothing when the name fits two stocks, or a fund never traded', () => {
    const traded = [
      { symbol: 'GOOGL', name: 'ALPHABET INC CL A' },
      { symbol: 'GOOG', name: 'ALPHABET INC CL C' },
    ]
    const resolve = createHoldingResolver(traded, toHalfWidth)
    expect(resolve('ALPHABET INC CL')).toBeNull()
    expect(resolve('ALPHABET INC CL A')).toBe('GOOGL')
    expect(resolve('GOOG')).toBe('GOOG')
    // The statement's short name is known, but its fund is not in these trades.
    expect(resolve('MUAM純金ファンド')).toBeNull()
  })

  it.each([
    ['of a kind the app does not hold', '"国内債券","特定","個人向け国債","10","口","","100","円","1,000","円",""', '国内債券'],
    ['in an unknown account', '"国内株式","信用","みずほ（8411）","10","株","","100","円","1,000","円",""', '信用'],
    ['with no quantity', '"国内株式","特定","みずほ（8411）","-","株","","100","円","1,000","円",""', 'quantity'],
    ['with no value', '"国内株式","特定","みずほ（8411）","10","株","","100","円","-","円",""', 'value'],
  ])('are reported, not dropped, when %s', (_case, row, reason) => {
    const { snapshots: held, errors } = read(row)
    expect(held).toEqual([])
    expect(errors).toMatchObject([{ file: '20261130_torizan.csv', line: 3 }])
    expect(errors[0]!.message).toContain(reason)
  })
})
