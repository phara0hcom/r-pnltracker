/**
 * Rakuten's month-end holdings against what the trades say was held.
 *
 * Both ways round: a holding sold in full is simply not printed, so one the app
 * still counts shows only as missing from the statement. That is how the dollar
 * MMF read 907,316 口 after its name split into two pools and nothing said so.
 *
 * By 受渡日, as a custody balance is: a trade made on the 30th and settled on
 * the 2nd is not in the month's figure.
 */
import Decimal from 'decimal.js'
import { createHoldingResolver } from '../domain/instruments'
import type { AccountType, NormalizedTrade, PositionSnapshot } from '../domain/types'
import { toHalfWidth } from '../import/util'
import { runEngine } from './engine'

export interface HoldingMismatch {
  name: string
  accountType: AccountType
  /** Units on the statement; zero when it does not list the holding. */
  statement: Decimal
  /** Units the settled trades leave. */
  app: Decimal
}

export function checkHoldings(
  trades: readonly NormalizedTrade[],
  holdings: readonly PositionSnapshot[],
  asOf: string,
): HoldingMismatch[] {
  // Resolved over every trade, not only the settled ones: a name is a name.
  const symbolOf = createHoldingResolver([...trades], toHalfWidth)
  const rows = new Map<string, HoldingMismatch>()
  const rowFor = (symbol: string, name: string, accountType: AccountType) => {
    const key = `${symbol}\0${accountType}`
    const row = rows.get(key) ?? { name, accountType, statement: new Decimal(0), app: new Decimal(0) }
    rows.set(key, row)
    return row
  }

  for (const position of runEngine(trades.filter((trade) => trade.settleDate <= asOf)).positions) {
    const row = rowFor(position.symbol, position.name || position.symbol, position.accountType)
    row.app = row.app.add(position.quantity)
  }
  for (const holding of holdings) {
    // Unmatched, it keeps the printed name: a holding with no trade behind it.
    const row = rowFor(symbolOf(holding.symbol) ?? holding.symbol, toHalfWidth(holding.name), holding.accountType)
    row.statement = row.statement.add(holding.quantity)
  }
  return [...rows.values()].filter((row) => !row.statement.eq(row.app))
}
