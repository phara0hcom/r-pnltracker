/**
 * Price refresh and manual overrides.
 *
 * Refresh runs when the owner presses the button in Settings, never on a visit
 * or a cron, because the Finnhub free tier is quota-limited. Only open positions are fetched, and
 * only when the stored quote is older than the TTL.
 */
import { createServerFn } from '@tanstack/react-start'
import Decimal from 'decimal.js'
import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { authed } from './middleware'
import { db } from '~/db'
import { fillDividendRates } from '~/db/dividendRates.service'
import { instrumentId } from '~/db/mappers'
import { cacheQuote } from '~/db/prices.service'
import { fxRates as schemaFx, instruments, priceCache, priceOverrides } from '~/db/schema'
import { listTrades } from '~/db/trades.service'
import type { AssetClass } from '~/lib/domain/types'
import { reportError, reportWarning } from '~/lib/observability/report'
import { runEngine, type PositionState } from '~/lib/pnl/engine'
import {
  checkFinnhub,
  checkFx,
  checkJpScrape,
  fetchQuote,
  fetchUsdJpy,
  hasQuotableTicker,
  type ProviderCheck,
} from '~/lib/prices/providers'
import { quotedPrice, storedPrice } from '~/lib/prices/quoteUnit'

/**
 * One open position per instrument. The engine keeps one per account, and a
 * price is the instrument's: a stock in 特定 and NISA was fetched, counted and
 * listed twice.
 */
const heldInstruments = (positions: readonly PositionState[]): PositionState[] => [
  ...new Map(positions.map((position) => [position.symbol, position])).values(),
]

/** Intraday TTL. A quote younger than this is not re-fetched. */
const TTL_MS = 15 * 60_000

export interface RefreshResult {
  /** Positions a provider was actually asked about — excludes `noSource`. */
  attempted: number
  updated: number
  /** A provider was asked and could not answer. Worth surfacing; may be transient. */
  failed: number
  /**
   * Positions with no quotable ticker, so no provider was contacted at all.
   *
   * Kept apart from `failed` because it is not an error: funds are named, not
   * coded, in every Rakuten export and no free source publishes 基準価額 by name.
   * Counting them as failures made a working refresh look broken.
   */
  noSource: number
  fxUpdated: boolean
  /** Symbols with no usable price — these need a manual entry in Settings. */
  needsManual: string[]
}

export const refreshPrices = createServerFn({ method: 'POST' })
  .middleware([authed])
  .handler(async ({ context }): Promise<RefreshResult> => {
    const records = await listTrades(context.userId)
    const positions = heldInstruments(runEngine(records.map((record) => record.trade)).positions)

    const [cached, overridden] = await Promise.all([
      db.select().from(priceCache),
      db
        .select({ instrumentId: priceOverrides.instrumentId })
        .from(priceOverrides)
        .where(eq(priceOverrides.userId, context.userId)),
    ])
    const byId = new Map(cached.map((row) => [row.instrumentId, row]))
    const overriddenIds = new Set(overridden.map((row) => row.instrumentId))
    const now = Date.now()

    let updated = 0
    let failed = 0
    let attempted = 0
    let noSource = 0
    const needsManual: string[] = []
    /*
     * Which symbols no provider would answer for.
     *
     * Collected rather than reported per symbol: a refresh that fails for twelve
     * tickers is one fault — the chain is down, or the key is exhausted — not
     * twelve, and twelve events would say the same thing twelve times against a
     * 5,000-a-month budget.
     */
    const providerFailures: string[] = []

    for (const position of positions) {
      const id = instrumentId(position.symbol)
      const existing = byId.get(id)

      // A manual override is authoritative; never spend quota refreshing a
      // price this user has already decided for themselves.
      if (overriddenIds.has(id)) continue

      // Nothing to ask: no provider quotes an instrument that has no ticker.
      // Checked before the TTL so the count is stable regardless of cache age.
      if (!hasQuotableTicker(position.symbol, position.assetClass)) {
        noSource++
        if (!existing) needsManual.push(position.symbol)
        continue
      }

      // Still fresh — skip to protect the quota.
      if (existing && now - existing.fetchedAt.getTime() < TTL_MS) continue

      attempted++
      const quote = await fetchQuote({ symbol: position.symbol, assetClass: position.assetClass })
      if (!quote) {
        failed++
        /*
         * The whole chain declined: Finnhub, then Yahoo, then kabutan. Nothing in
         * `lib/prices/providers.ts` may throw, so every one of those failures
         * returned null silently — which is how the feed could look healthy while
         * no price ever updated. This is the first place that fact is recorded.
         *
         * Note this is *not* the `noSource` branch above. Funds are named rather
         * than coded in every Rakuten export, so `hasQuotableTicker` skips them
         * deliberately and they must never count as a provider failure.
         */
        providerFailures.push(position.symbol)
        if (!existing) needsManual.push(position.symbol)
        continue
      }

      // Unguarded on purpose — see `cacheQuote`. A press of the button always
      // writes, so this always counts.
      if (await cacheQuote({ instrumentId: id, ...quote })) updated++
    }

    const fx = await fetchUsdJpy()

    if (providerFailures.length > 0) {
      reportWarning(
        `price providers failed for ${String(providerFailures.length)} of ${String(attempted)} symbols`,
        { symbols: providerFailures.join(','), failed: providerFailures.length, attempted },
        ['price-provider-failure'],
      )
    }
    if (!fx) {
      // The FX rate is not per-symbol and has its own chain, so it fails on its own.
      reportWarning('USD/JPY rate unavailable', {}, ['fx-unavailable'])
    }
    if (fx) {
      await db
        .insert(schemaFx)
        .values({ base: 'USD', quote: 'JPY', rate: fx.rate, asOf: fx.asOf })
        .onConflictDoUpdate({
          target: [schemaFx.base, schemaFx.quote],
          set: { rate: fx.rate, asOf: fx.asOf, fetchedAt: new Date() },
        })
    }

    // Dollar dividends whose rate could not be had when they were imported.
    await fillDividendRates(context.userId).catch((error: unknown) => {
      reportError(error, { phase: 'dividend-rates' })
    })

    return {
      attempted,
      updated,
      failed,
      noSource,
      fxUpdated: fx != null,
      needsManual,
    }
  })

/**
 * Live status of each price source.
 *
 * POST because it makes outbound calls — this must never run as part of a page
 * loader, only when the button is pressed.
 */
export const checkProviders = createServerFn({ method: 'POST' })
  .middleware([authed])
  .handler(async (): Promise<ProviderCheck[]> => {
    // Run together: three sequential 6s timeouts would be a 18s wait on the
    // worst path, and they are independent.
    return Promise.all([checkFinnhub(), checkFx(), checkJpScrape()])
  })

/**
 * Every held instrument with its current price state, for the Settings screen.
 *
 * Prices are in the unit they are quoted in — a fund's per 10,000 口, as the
 * 基準価額 Rakuten shows — and `setManualPrice` takes them back in that unit.
 * See `lib/prices/quoteUnit.ts`.
 */
export interface PriceEntry {
  symbol: string
  name: string
  assetClass: AssetClass
  price: string | null
  currency: string | null
  source: string | null
  asOf: string | null
  manualOverride: string | null
  /** True when no provider can price this — funds and most JP tickers. */
  needsManual: boolean
}

export const listPrices = createServerFn({ method: 'GET' })
  .middleware([authed])
  .handler(async ({ context }): Promise<PriceEntry[]> => {
    const records = await listTrades(context.userId)
    const positions = heldInstruments(runEngine(records.map((record) => record.trade)).positions)
    const ids = positions.map((position) => instrumentId(position.symbol))
    if (ids.length === 0) return []

    const [cacheRows, overrideRows] = await Promise.all([
      db.select().from(priceCache).where(inArray(priceCache.instrumentId, ids)),
      db
        .select()
        .from(priceOverrides)
        .where(
          and(eq(priceOverrides.userId, context.userId), inArray(priceOverrides.instrumentId, ids)),
        ),
    ])
    const byId = new Map(cacheRows.map((row) => [row.instrumentId, row]))
    const overrideById = new Map(overrideRows.map((row) => [row.instrumentId, row]))

    return positions
      .map((position) => {
        const id = instrumentId(position.symbol)
        const cached = byId.get(id)
        const override = overrideById.get(id)
        // An override wins, exactly as it does in `getPositions` — reading the
        // cache alone showed "—" for every hand-priced fund, because a fund
        // has no cache row at all. That is the one case the override exists
        // for, so the screen denied having saved the value the user just typed.
        const price = override?.price ?? cached?.price ?? null
        const asQuoted = (stored: string | null) =>
          stored == null ? null : quotedPrice(stored, position.assetClass).toFixed()
        return {
          symbol: position.symbol,
          name: position.name,
          assetClass: position.assetClass,
          price: asQuoted(price),
          currency: override?.currency ?? cached?.currency ?? null,
          source: override ? 'MANUAL' : (cached?.source ?? null),
          asOf: (override?.setAt ?? cached?.asOf)?.toISOString() ?? null,
          manualOverride: asQuoted(override?.price ?? null),
          // Only instruments no provider can quote at all — funds. JP equities
          // scrape reliably, so flagging them here sent the user to type prices
          // the app was already fetching.
          needsManual: !hasQuotableTicker(position.symbol, position.assetClass),
        }
      })
      .sort((left, right) => left.symbol.localeCompare(right.symbol))
  })

/**
 * A price typed into Settings.
 *
 * Validated rather than passed straight through: this string lands in a
 * `numeric` column, so anything non-numeric would surface as a database error
 * and a 500 rather than a message the user can act on.
 */
const manualPriceSchema = z.object({
  symbol: z.string().trim().min(1).max(128),
  /** Null clears the override and hands the instrument back to the providers. */
  price: z
    .string()
    .trim()
    // As this screen and Rakuten print it: ¥12,345.
    .transform((raw) => raw.replace(/[¥$,]/g, ''))
    .refine((raw) => {
      try {
        const parsed = new Decimal(raw)
        return parsed.isFinite() && parsed.gt(0)
      } catch {
        return false
      }
    }, 'must be a positive number')
    .nullable(),
})

export const setManualPrice = createServerFn({ method: 'POST' })
  .middleware([authed])
  .validator((data: unknown) => manualPriceSchema.parse(data))
  .handler(async ({ data, context }) => {
    const id = instrumentId(data.symbol)
    const [inst] = await db.select().from(instruments).where(eq(instruments.id, id))
    if (!inst) throw new Error(`unknown instrument ${data.symbol}`)

    if (data.price === null) {
      // Clearing removes the row entirely, so the provider chain takes over
      // again and whatever the shared cache last held is served.
      await db
        .delete(priceOverrides)
        .where(and(eq(priceOverrides.userId, context.userId), eq(priceOverrides.instrumentId, id)))
      return { ok: true as const }
    }

    const currency = inst.assetClass === 'US_EQUITY' ? ('USD' as const) : ('JPY' as const)
    // Typed as quoted — a fund's per 10,000 口 — and stored per 口, the unit the
    // engine values a holding in.
    const price = storedPrice(data.price, inst.assetClass).toFixed()

    await db
      .insert(priceOverrides)
      .values({ userId: context.userId, instrumentId: id, price, currency })
      .onConflictDoUpdate({
        target: [priceOverrides.userId, priceOverrides.instrumentId],
        set: { price, currency, setAt: new Date() },
      })

    return { ok: true as const }
  })
