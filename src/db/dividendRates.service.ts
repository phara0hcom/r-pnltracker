/**
 * Puts a yen figure on dividends paid in dollars.
 *
 * Separate from the import on purpose. The rate comes from a bank's website, and
 * fetching it inside the import's transaction would hold a database connection
 * on it and fail the statement when it is down. Rows are stored without a rate
 * and filled in afterwards; whatever is still missing is tried again on the next
 * import or price refresh.
 */
import { and, eq, isNull, lt } from 'drizzle-orm'
import { dec, num } from './mappers'
import { dividends } from './schema'
import { db } from './index'
import { reportWarning } from '~/lib/observability/report'
import { fetchUsdTtb } from '~/lib/prices/providers'
import { withholdingInYen } from '~/lib/tax/dividends'

/** Today in Japan, whatever the server's own zone. */
const todayInJapan = (): string =>
  new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10)

/** Returns how many dollar payouts are still without a rate. */
export async function fillDividendRates(userId: string): Promise<number> {
  const missing = await db
    .select()
    .from(dividends)
    .where(
      and(
        eq(dividends.userId, userId),
        eq(dividends.currency, 'USD'),
        isNull(dividends.fxRate),
        // Today's rate may not be out yet, and the lookup would settle for
        // yesterday's.
        lt(dividends.payDate, todayInJapan()),
      ),
    )

  const rates = new Map<string, string>()
  let filled = 0
  for (const row of missing) {
    const rate = rates.get(row.payDate) ?? (await fetchUsdTtb(row.payDate))
    // The site is down or has changed, so the other dates would fail too, each
    // after its own timeout with the owner waiting on the import.
    if (!rate) break
    rates.set(row.payDate, rate)
    const tax = withholdingInYen(dec(row.grossAmount), dec(rate), row.isTaxable)
    await db
      .update(dividends)
      .set({ fxRate: rate, incomeTaxJpy: num(tax.incomeTax), localTaxJpy: num(tax.localTax) })
      .where(and(eq(dividends.id, row.id), eq(dividends.userId, userId)))
    filled++
  }

  const unfilled = missing.length - filled
  if (unfilled > 0) {
    reportWarning('dividend exchange rate unavailable', { payouts: unfilled }, ['dividend-fx-unavailable'])
  }
  return unfilled
}
