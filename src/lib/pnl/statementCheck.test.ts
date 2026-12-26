/** The month-end check, against the real exports and with one trade taken away. */
import { describe, expect, it } from 'vitest'
import { createStatementResolver } from '../domain/instruments'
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

  it('are reported when they cannot be read, not dropped', () => {
    const { snapshots: held, errors } = read('"国内債券","特定","個人向け国債","10","口","","100","円","1,000","円",""')
    expect(held).toEqual([])
    expect(errors).toHaveLength(1)
  })
})
