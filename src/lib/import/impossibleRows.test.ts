/**
 * Rows the database's checks would refuse. A refusal there rolls back the whole
 * import, so the parsers report the row and carry on. Synthetic, unlike the
 * other parser tests: Rakuten has never exported one of these.
 */
import { describe, expect, it } from 'vitest'
import { parseFundTradeHistory, parseJpTradeHistory, parseUsTradeHistory } from './tradeHistory'

const file = (rows: string[]) => ['header', ...rows].join('\n')

describe('impossible rows', () => {
  it('are reported by line, and the good row beside them is kept', () => {
    const row = (dates: string, quantity: string, price: string) =>
      `${dates},7203,トヨタ自動車,東証,特定,現物,買付,-,-,${quantity},${price},0,0,0,-,-`
    const dates = '2026/9/1,2026/9/3'
    const result = parseJpTradeHistory(
      file([
        row(dates, '0', '2800'),
        row(dates, '▲100', '2800'),
        row(dates, '100', '▲2800'),
        row('2026/9/3,2026/9/1', '100', '2800'),
        row(dates, '100', '2800'),
      ]),
      'jp.csv',
    )
    expect(result.trades).toHaveLength(1)
    expect(result.errors.map((error) => [error.line, error.message])).toEqual([
      [2, 'quantity must be above zero'],
      [3, 'quantity must be above zero'],
      [4, 'price is negative'],
      [5, 'settles before its trade date'],
    ])
  })

  it('include a US trade with no real exchange rate', () => {
    const row = (fx: string) =>
      `2026/9/3,2026/9/8,CAG,CONAGRA,特定,現物,買付,-,-,円,10,15.89,158.90,${fx},0,0,-,-`
    const result = parseUsTradeHistory(file([row('0'), row('155.34')]), 'us.csv')
    expect(result.trades).toHaveLength(1)
    expect(result.errors.map((error) => error.message)).toEqual(['exchange rate must be above zero'])
  })

  it('include a fund trade of no units', () => {
    const row = '2026/9/1,2026/9/3,テストファンド,-,特定,買付,-,0,20830,0,-,-,-'
    const result = parseFundTradeHistory(file([row]), 'fund.csv')
    expect(result.trades).toHaveLength(0)
    expect(result.errors.map((error) => error.message)).toEqual(['quantity must be above zero'])
  })
})
