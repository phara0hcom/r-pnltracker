/**
 * Trade persistence: read, hand-create, edit, delete, restore.
 *
 * Every read filters out tombstones (`deletedAt IS NULL`), so a deleted trade
 * disappears from P&L, tax and NISA figures without being erased — which is
 * what keeps a later CSV import from resurrecting it.
 */
import { and, asc, eq, isNull } from 'drizzle-orm'
import type { NormalizedTrade } from '../lib/domain/types'
import { orderProblem } from '../lib/import/dayOrder'
import { poolKey } from '../lib/pnl/engine'
import {
  applyTradeEdit,
  buildManualTrade,
  type ManualTradeParsed,
} from '../lib/trades/manual'
import { fromTradeRow, toInstrumentRow, toTradeRow } from './mappers'
import { instruments, trades } from './schema'
import { db } from './index'

export interface TradeRecord {
  id: string
  trade: NormalizedTrade
  origin: 'IMPORT' | 'MANUAL'
  isEdited: boolean
  memo: string | null
  /** 1–5, recorded per trade rather than per day. */
  motivation: number | null
  /** When it filled, if the owner entered it. See `trades.executedAt`. */
  executedAt: Date | null
}

/** Every live trade, chronologically — the engine's input. */
export async function listTrades(userId: string): Promise<TradeRecord[]> {
  const rows = await db
    .select({ trade: trades, instrument: instruments })
    .from(trades)
    .innerJoin(instruments, eq(trades.instrumentId, instruments.id))
    .where(and(eq(trades.userId, userId), isNull(trades.deletedAt)))
    .orderBy(asc(trades.tradeDate), asc(trades.createdAt))

  return rows.map((row) => ({
    id: row.trade.id,
    trade: fromTradeRow(row.trade, {
      symbol: row.instrument.symbol,
      name: row.instrument.name,
      assetClass: row.instrument.assetClass,
    }),
    origin: row.trade.origin,
    isEdited: row.trade.isEdited,
    memo: row.trade.memo,
    motivation: row.trade.motivation,
    executedAt: row.trade.executedAt,
  }))
}

/**
 * Ensure the instrument exists before a trade references it.
 *
 * An existing one is renamed only when a name was typed. Statements identify
 * shares by name alone, so overwriting it with the ticker, or with another
 * company's, would leave later dividends matching no holding.
 */
async function upsertInstrument(trade: NormalizedTrade, named: boolean): Promise<void> {
  await db
    .insert(instruments)
    .values(toInstrumentRow(trade))
    .onConflictDoUpdate({
      target: instruments.symbol,
      // The symbol is the stable identity. Class and currency are refreshed rather than left alone so a
      // hand-entered trade can correct a row an import classified wrongly —
      // every trade the engine sees reads its asset class back from here.
      set: { ...(named ? { name: trade.name } : {}), assetClass: trade.assetClass, currency: trade.currency },
    })
}

/**
 * The first sequence salt whose hash is free, so entering the same fill twice on
 * purpose produces two distinct rows rather than a collision.
 *
 * Read from the hashes, not counted from the rows: an edited trade keeps the
 * hash of what was first entered, and a deleted one still holds its own.
 */
async function manualSequence(userId: string, input: ManualTradeParsed): Promise<number> {
  const rows = await db
    .select({ hash: trades.sourceRowHash })
    .from(trades)
    .where(and(eq(trades.userId, userId), eq(trades.origin, 'MANUAL')))
  const taken = new Set(rows.map((row) => row.hash))
  let seq = 0
  while (taken.has(buildManualTrade(input, seq).sourceRowHash)) seq++
  return seq
}

export async function createManualTrade(
  userId: string,
  input: ManualTradeParsed,
): Promise<TradeRecord> {
  const trade = buildManualTrade(input, await manualSequence(userId, input))
  await upsertInstrument(trade, Boolean(input.name?.trim()))

  const [row] = await db
    .insert(trades)
    .values(
      toTradeRow({
        userId,
        trade,
        origin: 'MANUAL',
        memo: input.memo ?? null,
      }),
    )
    .returning()

  if (!row) throw new Error('failed to insert trade')
  return {
    id: row.id,
    trade,
    origin: 'MANUAL',
    isEdited: false,
    memo: row.memo,
    motivation: row.motivation,
    executedAt: row.executedAt,
  }
}

/**
 * Correct an existing trade.
 *
 * `sourceRowHash` is preserved by `applyTradeEdit`, so an imported row stays
 * recognisable to future imports of the same CSV and the correction is not
 * reverted. Edits are marked so the UI can show which figures are no longer
 * exactly what Rakuten reported.
 */
export async function updateTrade(
  userId: string,
  tradeId: string,
  input: ManualTradeParsed,
): Promise<TradeRecord> {
  const existing = await getTrade(userId, tradeId)
  if (!existing) throw new Error(`trade ${tradeId} not found`)

  const edited = applyTradeEdit(existing.trade, input)
  // The form sends the old name whatever the symbol becomes, and a corrected
  // symbol is a different company's.
  const updated = edited.symbol === existing.trade.symbol ? edited : { ...edited, name: edited.symbol }
  await upsertInstrument(updated, false)

  const row = toTradeRow({
    userId,
    trade: updated,
    origin: existing.origin,
    isEdited: true,
    memo: input.memo ?? existing.memo,
  })

  const [saved] = await db
    .update(trades)
    .set({
      instrumentId: row.instrumentId,
      tradeDate: row.tradeDate,
      settleDate: row.settleDate,
      accountType: row.accountType,
      side: row.side,
      quantity: row.quantity,
      unitPrice: row.unitPrice,
      currency: row.currency,
      fee: row.fee,
      feeTax: row.feeTax,
      otherCost: row.otherCost,
      fxRate: row.fxRate,
      grossAmount: row.grossAmount,
      netAmount: row.netAmount,
      netAmountJpy: row.netAmountJpy,
      isSettled: row.isSettled,
      isEdited: true,
      editedAt: new Date(),
      memo: row.memo,
      // A place in one day's order means nothing on another day.
      daySequence:
        row.tradeDate === existing.trade.tradeDate ? (existing.trade.daySequence ?? null) : null,
      updatedAt: new Date(),
    })
    .where(and(eq(trades.userId, userId), eq(trades.id, tradeId)))
    .returning()

  if (!saved) throw new Error(`trade ${tradeId} not found`)
  return {
    id: saved.id,
    trade: updated,
    origin: saved.origin,
    isEdited: true,
    memo: saved.memo,
    motivation: saved.motivation,
    executedAt: saved.executedAt,
  }
}

export async function getTrade(userId: string, tradeId: string): Promise<TradeRecord | null> {
  const [row] = await db
    .select({ trade: trades, instrument: instruments })
    .from(trades)
    .innerJoin(instruments, eq(trades.instrumentId, instruments.id))
    .where(and(eq(trades.userId, userId), eq(trades.id, tradeId)))

  if (!row) return null
  return {
    id: row.trade.id,
    trade: fromTradeRow(row.trade, {
      symbol: row.instrument.symbol,
      name: row.instrument.name,
      assetClass: row.instrument.assetClass,
    }),
    origin: row.trade.origin,
    isEdited: row.trade.isEdited,
    memo: row.trade.memo,
    motivation: row.trade.motivation,
    executedAt: row.trade.executedAt,
  }
}

/**
 * Soft delete.
 *
 * The row is kept so its `sourceRowHash` still participates in import dedupe.
 * A hard delete would let the next import of the same CSV bring the trade back.
 */
export async function deleteTrade(userId: string, tradeId: string): Promise<void> {
  await db
    .update(trades)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(trades.userId, userId), eq(trades.id, tradeId)))
}

export async function restoreTrade(userId: string, tradeId: string): Promise<void> {
  await db
    .update(trades)
    // Its old place may have been reused while it was deleted; unplaced, its
    // pool-day falls back to opens-first until it is ordered again.
    .set({ deletedAt: null, daySequence: null, updatedAt: new Date() })
    .where(and(eq(trades.userId, userId), eq(trades.id, tradeId)))
}

/**
 * Per-trade journal: a memo and how motivated the trade felt.
 *
 * Deliberately separate from `updateTrade`: journalling must never touch the
 * numbers, so this cannot mark a row `isEdited` or disturb its cost basis.
 */
export async function setTradeJournal(
  userId: string,
  tradeId: string,
  input: { memo?: string | null; motivation?: number | null },
): Promise<void> {
  await db
    .update(trades)
    .set({
      ...(input.memo !== undefined ? { memo: input.memo } : {}),
      ...(input.motivation !== undefined ? { motivation: input.motivation } : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(trades.userId, userId), eq(trades.id, tradeId)))
}

/**
 * Set or clear execution times, keyed by row id.
 *
 * Separate from `updateTrade` for the reason `setTradeJournal` is: a time is
 * the owner's record of when, not a correction of Rakuten's figures, so it
 * never marks a row `isEdited`. An id that is not this user's matches nothing.
 */
export async function setExecutionTimes(
  userId: string,
  times: ReadonlyMap<string, Date | null>,
): Promise<void> {
  if (times.size === 0) return
  await db.transaction(async (tx) => {
    for (const [id, executedAt] of times) {
      await tx
        .update(trades)
        .set({ executedAt, updatedAt: new Date() })
        .where(and(eq(trades.userId, userId), eq(trades.id, id)))
    }
  })
}

export type DayOrderResult = { ok: true } | { ok: false; message: string }

/**
 * Fix the order of one 約定日's trades, as the user says they happened.
 *
 * `ids` may be a subset of the day — the calendar can be filtered to one
 * account — but must hold every trade of each pool it touches: the order is
 * honoured per pool-day (see `orderedPoolDays`), and a pool half-ordered would
 * silently fall back. Only these rows are written, so a pool the user could
 * not see keeps whatever order it had.
 *
 * Refused, writing nothing, when the order would sell units the pool does not
 * hold at that point: the engine would clamp the sale and every figure after
 * it would be wrong in a way no screen could explain.
 */
export async function setDayOrder(
  userId: string,
  date: string,
  ids: readonly string[],
): Promise<DayOrderResult> {
  const records = await listTrades(userId)
  const onDay = records.filter((record) => record.trade.tradeDate === date)
  const byId = new Map(onDay.map((record) => [record.id, record]))

  if (new Set(ids).size !== ids.length || ids.some((id) => !byId.has(id))) {
    return { ok: false, message: `Those trades are not all on ${date} — reload and try again.` }
  }

  const given = new Set(ids)
  const pools = new Set(ids.map((id) => poolKey(byId.get(id)!.trade.symbol, byId.get(id)!.trade.accountType)))
  const missing = onDay.find(
    (record) =>
      !given.has(record.id) && pools.has(poolKey(record.trade.symbol, record.trade.accountType)),
  )
  if (missing) {
    return {
      ok: false,
      message: `${missing.trade.symbol} has another trade on ${date} that was not in the list — reload and try again.`,
    }
  }

  const sequence = new Map(ids.map((id, index) => [id, index]))

  // Replayed before it is written: the proposed order must not leave any
  // close on this date shorter of units than it already was.
  const problem = orderProblem(records, date, sequence)
  if (problem) return { ok: false, message: problem }

  await db.transaction(async (tx) => {
    for (const [id, position] of sequence) {
      await tx
        .update(trades)
        .set({ daySequence: position, updatedAt: new Date() })
        .where(and(eq(trades.userId, userId), eq(trades.id, id)))
    }
  })
  return { ok: true }
}
