/**
 * How Rakuten re-dates a US fill when it settles.
 *
 * Shared by the importer, which must recognise the fill, and the Playbook, whose
 * positions and plans keep the date they were made against. The two disagreeing
 * is how linking a Friday position once moved its locked plan to the Monday.
 */
import { isTradingDay, tradingDaysBetween } from '../exit/calendar'

/**
 * Whether `to` is where a US fill dated `from` moves on settlement.
 *
 * Either the next calendar day — an export can still date a Friday fill by its
 * JST Saturday — or the next day Tokyo is open, however far that is. Never the
 * same date: that is a further execution of a split order.
 */
export function isRestatement(from: string, to: string): boolean {
  if (to <= from) return false
  if (Date.parse(to) - Date.parse(from) === 86_400_000) return true
  return isTradingDay(to, 'JP') && tradingDaysBetween(from, to, 'JP') === 1
}
