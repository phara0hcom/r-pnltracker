/**
 * Every saved monthly statement, checked against the trades as they stand now.
 *
 * Read from the files rather than `position_snapshots`: a holding the parser
 * once skipped is missing there for good, and would read as a mismatch.
 */
import { toHalfWidth } from '../lib/import/util'
import { checkHoldings, type HoldingMismatch } from '../lib/pnl/statementCheck'
import { parseFile } from './import.service'
import { readStatementFiles } from './importFiles.service'
import { listTrades } from './trades.service'

export interface StatementCheck {
  asOf: string
  mismatches: HoldingMismatch[]
  /** Holdings that could not be read, and so could not be checked. */
  unread: string[]
}

export async function checkStatements(userId: string): Promise<StatementCheck[]> {
  const files = await readStatementFiles(userId)
  if (files.length === 0) return []
  const trades = (await listTrades(userId)).map((record) => record.trade)

  const checks = new Map<string, StatementCheck>()
  for (const file of files) {
    // A statement's date is only in its filename.
    const day = /(\d{4})(\d{2})(\d{2})/.exec(toHalfWidth(file.filename))
    if (!day) continue
    const asOf = `${day[1]!}-${day[2]!}-${day[3]!}`
    // Latest upload first, so an earlier copy of the same month is passed over.
    if (checks.has(asOf)) continue
    const parsed = parseFile(file.filename, new Uint8Array(file.content))
    checks.set(asOf, {
      asOf,
      mismatches: checkHoldings(trades, parsed.snapshots, asOf),
      unread: parsed.errors.map((error) => error.message),
    })
  }
  return [...checks.values()].sort((a, b) => b.asOf.localeCompare(a.asOf))
}
