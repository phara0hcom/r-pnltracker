/**
 * Persists a parse result to the database.
 *
 * Two-phase by design: `previewImport` reports exactly what would change
 * without writing anything, and `commitImport` applies it. The preview uses the
 * same `planImport` the commit does, so the numbers shown can never disagree
 * with what actually happens.
 *
 * Everything runs in a single transaction. A file that fails halfway leaves the
 * database untouched rather than half-imported, which matters because a partial
 * trade history produces confidently wrong cost basis.
 */
import * as Sentry from '@sentry/tanstackstart-react'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { canonicalSymbol, createStatementResolver, fundAliases } from '../lib/domain/instruments'
import { emptyParseResult, type NormalizedDividend, type ParseResult } from '../lib/domain/types'
import { decodeShiftJis } from '../lib/import/decode'
import { parseDividendList } from '../lib/import/dividendList'
import { carriedTimes } from '../lib/import/executionTime'
import {
  describePlan,
  figuresOf,
  planImport,
  type ImportPlan,
  type StoredDividend,
  type StoredTrade,
} from '../lib/import/plan'
import { parseTorizan } from '../lib/import/torizan'
import { detectFormat, parseTradeHistory } from '../lib/import/tradeHistory'
import { toHalfWidth } from '../lib/import/util'
import { attributeDividends, payoutAssetClass } from '../lib/tax/dividends'
import { isFileSaved, saveImportFile } from './importFiles.service'
import {
  dec,
  fromTradeRow,
  idFor,
  toCashRow,
  fromDividendRow,
  toDividendRow,
  toInstrumentRow,
  toSnapshotRow,
  toTradeRow,
} from './mappers'
import {
  cashMovements,
  dividends,
  importBatches,
  instruments,
  journalEntries,
  positionSnapshots,
  priceOverrides,
  trades,
} from './schema'
import { db } from './index'

export interface ImportPreview {
  filename: string
  format: string
  plan: ImportPlan
  summary: string
  /** New ones, not the file's total: re-importing a statement adds none. */
  snapshotCount: number
  cashCount: number
  /** An importable file whose CSV is not held yet: worth committing if only to keep it. */
  fileIsNew: boolean
}

/**
 * Statement rows earlier files in one upload would add, by the key that stops
 * them being stored twice. `previewImport` reads it and adds the file's own.
 */
export interface CarriedRows {
  /** As stored rows, by id: a list can restate a payout an earlier file adds. */
  dividends: Map<string, StoredDividend>
  cash: Set<string>
  snapshots: Set<string>
}

/** Which of a statement's cash movements and month-end holdings are not stored yet. */
async function newStatementRows(userId: string, parsed: ParseResult, carried: CarriedRows) {
  const cash = [...new Set(parsed.cashMovements.map((movement) => movement.sourceRowHash))]
  const snapshots = [...new Set(parsed.snapshots.map((snapshot) => toSnapshotRow(userId, snapshot, null).id))]
  const [storedCash, storedSnapshots] = await Promise.all([
    cash.length
      ? db
          .select({ key: cashMovements.sourceRowHash })
          .from(cashMovements)
          .where(and(eq(cashMovements.userId, userId), inArray(cashMovements.sourceRowHash, cash)))
      : [],
    snapshots.length
      ? db.select({ key: positionSnapshots.id }).from(positionSnapshots).where(inArray(positionSnapshots.id, snapshots))
      : [],
  ])
  const added = (keys: string[], stored: { key: string }[], seen: Set<string>) => {
    const known = new Set(stored.map((row) => row.key))
    const fresh = keys.filter((key) => !known.has(key) && !seen.has(key))
    for (const key of fresh) seen.add(key)
    return fresh.length
  }
  return {
    cash: added(cash, storedCash, carried.cash),
    snapshots: added(snapshots, storedSnapshots, carried.snapshots),
  }
}

/** The formats `parseFile` reads. The rest are refused, so their files are not kept. */
const isImportable = (format: ReturnType<typeof detectFormat>) =>
  format === 'JP' || format === 'US' || format === 'INVST' || format === 'TORIZAN' || format === 'DIVIDENDS'

/** Parse a single uploaded file. Never throws on a bad row. */
export function parseFile(filename: string, bytes: Uint8Array): ParseResult {
  const text = decodeShiftJis(bytes)
  const format = detectFormat(text)

  switch (format) {
    case 'JP':
    case 'US':
    case 'INVST':
      return parseTradeHistory(text, filename)
    case 'TORIZAN':
      return parseTorizan(text, filename)
    case 'DIVIDENDS':
      return parseDividendList(text, filename)
    case 'TORIHOU':
    case 'GAIKABU':
    case null:
    default: {
      // Daily reports duplicate the trade history; accepting them would add
      // nothing and risk double-counting under a different hash.
      const result = emptyParseResult()
      result.errors.push({
        file: filename,
        line: 0,
        message:
          format === null
            ? 'Unrecognised file. Expected a Rakuten tradehistory, 配当金・分配金・利金 or 取引残高報告書 CSV.'
            : `${format} files duplicate the trade history and are not imported.`,
      })
      return result
    }
  }
}

/**
 * What is already stored, tombstones included, so deletions are respected.
 *
 * Trades come back as whole identities rather than bare hashes because the
 * planner has to recognise a fill Rakuten has re-dated, whose hash therefore
 * no longer matches. See the restatement note in `lib/import/plan.ts`.
 */
async function existingRows(userId: string): Promise<{
  trades: StoredTrade[]
  dividends: StoredDividend[]
}> {
  const [tradeRows, dividendRows] = await Promise.all([
    db
      .select({
        id: trades.id,
        sourceRowHash: trades.sourceRowHash,
        symbol: instruments.symbol,
        accountType: trades.accountType,
        side: trades.side,
        quantity: trades.quantity,
        unitPrice: trades.unitPrice,
        tradeDate: trades.tradeDate,
        settleDate: trades.settleDate,
        isEdited: trades.isEdited,
        origin: trades.origin,
        isSettled: trades.isSettled,
        deletedAt: trades.deletedAt,
        fee: trades.fee,
        feeTax: trades.feeTax,
        otherCost: trades.otherCost,
        fxRate: trades.fxRate,
        grossAmount: trades.grossAmount,
        netAmount: trades.netAmount,
        netAmountJpy: trades.netAmountJpy,
      })
      .from(trades)
      .innerJoin(instruments, eq(trades.instrumentId, instruments.id))
      .where(eq(trades.userId, userId)),
    db
      .select({
        id: dividends.id,
        sourceRowHash: dividends.sourceRowHash,
        symbol: instruments.symbol,
        payDate: dividends.payDate,
        accountType: dividends.accountType,
        kind: dividends.kind,
        currency: dividends.currency,
        netAmount: dividends.netAmount,
        isStated: dividends.isStated,
      })
      .from(dividends)
      .leftJoin(instruments, eq(dividends.instrumentId, instruments.id))
      .where(eq(dividends.userId, userId)),
  ])
  return {
    // `numeric(24,8)` comes back as `250.00000000` while the parser's Decimal
    // renders `250`. Both sides are normalised here or the planner's key never
    // matches and every restatement looks like a new trade.
    trades: tradeRows.map((row) => ({
      id: row.id,
      sourceRowHash: row.sourceRowHash,
      // As `foldRenamedFunds` will leave it, so the preview plans what the commit does.
      symbol: canonicalSymbol(row.symbol),
      accountType: row.accountType,
      side: row.side,
      quantity: dec(row.quantity).toFixed(),
      unitPrice: dec(row.unitPrice).toFixed(),
      tradeDate: row.tradeDate,
      settleDate: row.settleDate,
      isEdited: row.isEdited,
      origin: row.origin,
      isSettled: row.isSettled,
      isDeleted: row.deletedAt != null,
      figures: figuresOf({
        fee: dec(row.fee),
        feeTax: dec(row.feeTax),
        otherCost: dec(row.otherCost),
        fxRate: dec(row.fxRate),
        grossAmount: dec(row.grossAmount),
        netAmount: dec(row.netAmount),
        netAmountJpy: dec(row.netAmountJpy),
      }),
    })),
    dividends: dividendRows.map((row) => ({
      ...row,
      symbol: canonicalSymbol(row.symbol ?? ''),
      netAmount: dec(row.netAmount).toFixed(),
    })),
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * Moves what is stored under a fund's old name onto the name it goes by now.
 *
 * The parsers apply `fundAliases` to every file they read, but a row stored
 * before its alias was written keeps the name it came with. The next export then
 * files new trades under the other name and the pool splits: the dollar MMF, in
 * December 2026, held 907,316 口 under one and had sold them all under the other.
 *
 * Done here because only an import can bring the second name in. The old
 * instrument row stays, empty: nothing lists instruments by themselves.
 */
async function foldRenamedFunds(tx: Tx, userId: string): Promise<void> {
  const renamed = await tx
    .select()
    .from(instruments)
    .where(inArray(instruments.symbol, Object.keys(fundAliases)))

  for (const old of renamed) {
    const current = toInstrumentRow({ ...old, symbol: canonicalSymbol(old.symbol) })
    await tx.insert(instruments).values(current).onConflictDoNothing()

    for (const table of [trades, dividends, positionSnapshots, journalEntries]) {
      await tx
        .update(table)
        .set({ instrumentId: current.id })
        .where(and(eq(table.userId, userId), eq(table.instrumentId, old.id)))
    }

    // One manual price per instrument: one already typed under the new name stands.
    const [price] = await tx
      .delete(priceOverrides)
      .where(and(eq(priceOverrides.userId, userId), eq(priceOverrides.instrumentId, old.id)))
      .returning()
    if (price) {
      await tx.insert(priceOverrides).values({ ...price, instrumentId: current.id }).onConflictDoNothing()
    }
  }
}

/** Every stored trade, as the attribution of a dividend needs them. */
async function tradeHistory(tx: Tx, userId: string) {
  const rows = await tx
    .select({ trade: trades, instrument: instruments })
    .from(trades)
    .innerJoin(instruments, eq(trades.instrumentId, instruments.id))
    .where(and(eq(trades.userId, userId), isNull(trades.deletedAt)))
  return rows.map((row) =>
    fromTradeRow(row.trade, {
      symbol: row.instrument.symbol,
      name: row.instrument.name,
      assetClass: row.instrument.assetClass,
    }),
  )
}

/**
 * Works out again which account earned the dividends whose account was guessed.
 *
 * A statement imported before the trades it pays on names its shares only by
 * display name, so its payouts are filed under that name and as taxable. Their
 * hashes are stored from then on, so importing the statement again skips them:
 * the arrival of the trades is the one chance to put them right.
 */
async function reattributeDividends(tx: Tx, userId: string): Promise<void> {
  const stored = await tx
    .select({ payout: dividends, instrument: instruments })
    .from(dividends)
    .innerJoin(instruments, eq(dividends.instrumentId, instruments.id))
    .where(eq(dividends.userId, userId))

  // Whole groups: payments of one instrument on one day are shared out together.
  const groupOf = (row: (typeof stored)[number]) => `${row.instrument.id}|${row.payout.payDate}`
  const guessed = new Set(stored.filter((row) => !row.payout.attributionConfident).map(groupOf))
  const rows = stored.filter((row) => !row.payout.isStated && guessed.has(groupOf(row)))
  if (rows.length === 0) return

  const history = await tradeHistory(tx, userId)
  const traded = new Set(history.map((trade) => trade.symbol))
  const byHash = new Map(rows.map((row) => [row.payout.sourceRowHash, row.payout]))
  const attributed = attributeDividends(
    rows.map(({ payout, instrument }) => ({
      ...fromDividendRow(payout),
      // By name, as the statement gave it: that is what resolves to a trade.
      symbol: instrument.name,
      name: instrument.name,
    })),
    history,
  )

  for (const payout of attributed) {
    const before = byHash.get(payout.sourceRowHash)
    if (!before || !traded.has(payout.symbol)) continue
    const row = toDividendRow(userId, payout)
    if (
      row.instrumentId === before.instrumentId &&
      row.accountType === before.accountType &&
      row.attributionConfident === before.attributionConfident
    ) {
      continue
    }
    await tx
      .update(dividends)
      .set({
        instrumentId: row.instrumentId,
        accountType: row.accountType,
        grossAmount: row.grossAmount,
        incomeTax: row.incomeTax,
        localTax: row.localTax,
        isTaxable: row.isTaxable,
        attributionConfident: row.attributionConfident,
        // Worked out from the old gross and account; filled in again afterwards.
        fxRate: null,
        incomeTaxJpy: null,
        localTaxJpy: null,
      })
      .where(and(eq(dividends.userId, userId), eq(dividends.id, before.id)))
  }
}

/** Dry run — reports what a commit would do, writing nothing. */
export async function previewImport(
  userId: string,
  filename: string,
  bytes: Uint8Array,
  /**
   * Rows earlier files in the same upload would add, planned as if stored —
   * which by the time the commit reaches this file, they are. Without them a
   * fill exported both before and after settlement in one upload is previewed
   * as two new trades, where the commit inserts one and restates it.
   */
  pending: readonly StoredTrade[] = [],
  carried: CarriedRows = { dividends: new Map(), cash: new Set(), snapshots: new Set() },
): Promise<ImportPreview> {
  return Sentry.startSpan(
    { name: 'previewImport', op: 'import.preview', attributes: { bytes: bytes.length } },
    async (span) => {
      /*
       * `parseFile` decodes Shift-JIS and parses; `detectFormat` below decodes a
       * second time. Both are CPU over the whole file and neither is measured
       * anywhere else, so they get their own spans — a 40-file upload is 40
       * sequential passes through here and it is worth knowing what that costs
       * before deciding whether the duplicated decode matters.
       */
      const parsed = Sentry.startSpan({ name: 'parseFile', op: 'import.parse' }, () =>
        parseFile(filename, bytes),
      )
      const existing = await Sentry.startSpan({ name: 'existingRows', op: 'db.query' }, () =>
        existingRows(userId),
      )
      const pendingIds = new Set(pending.map((row) => row.id))
      const plan = planImport(
        parsed,
        [...existing.trades.filter((row) => !pendingIds.has(row.id)), ...pending],
        [...existing.dividends.filter((row) => !carried.dividends.has(row.id)), ...carried.dividends.values()],
      )
      const carry = (id: string, payout: NormalizedDividend) =>
        carried.dividends.set(id, {
          id,
          sourceRowHash: payout.sourceRowHash,
          symbol: payout.symbol,
          payDate: payout.payDate,
          accountType: payout.accountType,
          kind: payout.kind,
          currency: payout.currency,
          netAmount: payout.netAmount.toFixed(),
          isStated: payout.stated !== undefined,
        })
      for (const payout of plan.newDividends) carry(idFor('dividend', userId, payout.sourceRowHash), payout)
      for (const { id, payout } of plan.restatedDividends) carry(id, payout)
      const fresh = await newStatementRows(userId, parsed, carried)

      span.setAttribute('newTrades', plan.newTrades.length)
      span.setAttribute('restatedTrades', plan.restatedTrades.length)
      span.setAttribute('settledTrades', plan.settledTrades.length)
      span.setAttribute('supersededTrades', plan.supersededTrades.length)
      span.setAttribute('duplicateTrades', plan.duplicateTrades)

      const format = detectFormat(decodeShiftJis(bytes))
      return {
        filename,
        format: format ?? 'UNKNOWN',
        plan,
        summary: describePlan(plan),
        snapshotCount: fresh.snapshots,
        cashCount: fresh.cash,
        fileIsNew: isImportable(format) && !(await isFileSaved(userId, bytes)),
      }
    },
  )
}

export interface ImportResult {
  batchId: string
  tradesInserted: number
  /**
   * Stored rows the broker restated — re-dated, settled, re-rated, or
   * regrouped at settlement — updated or replaced rather than added.
   */
  tradesRestated: number
  dividendsInserted: number
  /** Payouts already stored, now with Rakuten's own figures. */
  dividendsRestated: number
  snapshotsInserted: number
  cashInserted: number
  duplicatesSkipped: number
  errors: number
}

/**
 * Apply an import.
 *
 * Dividends are attributed to accounts before insert, which requires the full
 * trade history — including anything this same file just added — so the trades
 * are written first and then re-read inside the transaction.
 */
export async function commitImport(
  userId: string,
  filename: string,
  bytes: Uint8Array,
): Promise<ImportResult> {
  const parsed = Sentry.startSpan({ name: 'parseFile', op: 'import.parse' }, () =>
    parseFile(filename, bytes),
  )
  const existing = await Sentry.startSpan({ name: 'existingRows', op: 'db.query' }, () =>
    existingRows(userId),
  )
  const plan = planImport(parsed, existing.trades, existing.dividends)

  const detected = detectFormat(decodeShiftJis(bytes))
  const format = detected ?? 'UNKNOWN'
  const batchId = idFor('batch', userId, filename, new Date().toISOString())

  /*
   * One span for the whole transaction rather than one per statement.
   *
   * The statements inside are not independently interesting — they succeed or the
   * transaction rolls back together — but the transaction holds a pooled
   * connection to a database ~75ms away for its entire duration, and it re-reads
   * every trade inside itself when dividends are present. That total is the
   * number that decides whether a 40-file upload is tolerable.
   */
  return Sentry.startSpan(
    {
      name: 'commitImport.transaction',
      op: 'db.transaction',
      attributes: { format, newTrades: plan.newTrades.length },
    },
    () => db.transaction(async (tx) => {
    const fileId = isImportable(detected)
      ? await saveImportFile(tx, userId, { filename, fileType: format, bytes })
      : null
    await tx.insert(importBatches).values({
      id: batchId,
      userId,
      filename,
      fileType: format,
      fileId,
      rowsParsed: parsed.trades.length + parsed.dividends.length,
      rowsInserted: plan.newTrades.length + plan.newDividends.length,
      rowsSkipped: plan.duplicateTrades + plan.duplicateDividends,
      errors: plan.errors.map((error) => ({ line: error.line, message: error.message })),
    })

    await foldRenamedFunds(tx, userId)

    // Instruments first — the trades reference them. The trade history carries
    // full metadata, so it overwrites what a dividend's name alone gave a row.
    const dedupe = <T extends { id: string }>(rows: T[]): T[] => {
      const seen = new Set<string>()
      return rows.filter((row) => (seen.has(row.id) ? false : (seen.add(row.id), true)))
    }

    const fromTrades = dedupe(
      plan.newTrades.map((trade) =>
        toInstrumentRow({
          symbol: trade.symbol,
          name: trade.name,
          assetClass: trade.assetClass,
          currency: trade.currency,
        }),
      ),
    )
    if (fromTrades.length) {
      await tx
        .insert(instruments)
        .values(fromTrades)
        .onConflictDoUpdate({
          target: instruments.symbol,
          set: {
            name: sql`excluded.name`,
            assetClass: sql`excluded.asset_class`,
            currency: sql`excluded.currency`,
          },
        })
    }

    if (plan.newTrades.length) {
      await tx
        .insert(trades)
        .values(
          plan.newTrades.map((trade) =>
            toTradeRow({ userId, trade, importBatchId: batchId, origin: 'IMPORT' }),
          ),
        )
        // A stored hash never reaches here — the plan routes it to
        // `settledTrades` or counts it a duplicate — so a conflict is only a
        // concurrent import of the same file, and the first one stands.
        .onConflictDoNothing()
    }

    /*
     * Rows the file states at their final figures: a JP fill now settled, with
     * its commission and 受渡金額, or a US fill at the day's settled rate.
     *
     * Only the money moves. The date, hash and day order stay, being the same
     * execution on the same day. `isEdited` and `deletedAt` are re-checked in
     * the WHERE for the reason given on the restatements below.
     */
    for (const settled of plan.settledTrades) {
      const row = toTradeRow({ userId, trade: settled.trade, importBatchId: batchId, origin: 'IMPORT' })
      await tx
        .update(trades)
        .set({
          fee: row.fee,
          feeTax: row.feeTax,
          otherCost: row.otherCost,
          fxRate: row.fxRate,
          grossAmount: row.grossAmount,
          netAmount: row.netAmount,
          netAmountJpy: row.netAmountJpy,
          pointsUsed: row.pointsUsed,
          isSettled: row.isSettled,
          sourceFile: row.sourceFile,
          importBatchId: batchId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(trades.userId, userId),
            eq(trades.id, settled.id),
            eq(trades.isEdited, false),
            isNull(trades.deletedAt),
          ),
        )
    }

    /*
     * Intraday fills the settled export has regrouped: soft-deleted, so the
     * hash stays claimed and the intraday export cannot bring them back. Only
     * a row still unsettled and untouched by hand qualifies, re-checked here.
     */
    const supersededIds = plan.supersededTrades.map((row) => row.id)
    if (supersededIds.length) {
      await tx
        .update(trades)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(trades.userId, userId),
            inArray(trades.id, supersededIds),
            eq(trades.isSettled, false),
            eq(trades.isEdited, false),
            isNull(trades.deletedAt),
          ),
        )

      // Their replacements are new rows, so a time entered on the intraday
      // fills would otherwise be lost — see `carriedTimes` for when it carries.
      const timeById = new Map(
        (
          await tx
            .select({ id: trades.id, executedAt: trades.executedAt })
            .from(trades)
            .where(and(eq(trades.userId, userId), inArray(trades.id, supersededIds)))
        ).map((row) => [row.id, row.executedAt]),
      )
      if ([...timeById.values()].some(Boolean)) {
        const carried = carriedTimes(
          plan.supersededTrades.map((row) => ({ ...row, executedAt: timeById.get(row.id) ?? null })),
          plan.newTrades.map((trade) => ({
            ...trade,
            id: idFor('trade', userId, trade.sourceRowHash),
          })),
        )
        for (const [id, executedAt] of carried) {
          await tx
            .update(trades)
            .set({ executedAt })
            .where(and(eq(trades.userId, userId), eq(trades.id, id), isNull(trades.executedAt)))
        }
      }
    }

    /*
     * Fills the broker re-dated: updated in place, never inserted.
     *
     * `onConflictDoUpdate` above cannot reach these — its target is the hash,
     * and the hash is exactly what a restatement changes. The new hash is
     * written along with the rest so re-importing the *same* file afterwards
     * is an ordinary duplicate, and the row id is deliberately left alone so
     * its memo, journal and any open URL survive.
     *
     * `isEdited` is re-checked in the WHERE rather than trusted from the plan:
     * the plan was made outside this transaction, and a hand-correction made
     * in between must still win.
     */
    for (const restated of plan.restatedTrades) {
      const row = toTradeRow({
        userId,
        trade: restated.trade,
        importBatchId: batchId,
        origin: 'IMPORT',
      })
      await tx
        .update(trades)
        .set({
          tradeDate: row.tradeDate,
          settleDate: row.settleDate,
          fee: row.fee,
          feeTax: row.feeTax,
          otherCost: row.otherCost,
          // The settlement rate, replacing the provisional one the
          // pre-settlement export carried — and with it the JPY cost basis.
          fxRate: row.fxRate,
          grossAmount: row.grossAmount,
          netAmount: row.netAmount,
          netAmountJpy: row.netAmountJpy,
          pointsUsed: row.pointsUsed,
          isSettled: row.isSettled,
          sourceRowHash: row.sourceRowHash,
          sourceFile: row.sourceFile,
          importBatchId: batchId,
          // Its place was in the old day's order; the new day has to be
          // ordered with it in, which the import preview offers.
          daySequence: null,
          updatedAt: new Date(),
        })
        .where(
          and(eq(trades.userId, userId), eq(trades.id, restated.id), eq(trades.isEdited, false)),
        )
    }

    if (plan.newTrades.length) await reattributeDividends(tx, userId)

    // Attribution needs every trade, not just this file's, to resolve which
    // account held the units on the pay date.
    if (plan.newDividends.length || plan.restatedDividends.length) {
      const history = await tradeHistory(tx, userId)
      const added = attributeDividends(plan.newDividends, history)
      const restated = plan.restatedDividends.map(({ id, payout }) => ({
        id,
        payout: attributeDividends([payout], history)[0]!,
      }))
      const attributed = [...added, ...restated.map((row) => row.payout)]

      // A payout can name something no trade has — a dollar MMF — and
      // `instrument_id` is a foreign key, so without its own row that one payout
      // fails the whole statement. Weak, because an instrument already stored
      // knows more than the cash ledger does.
      await tx
        .insert(instruments)
        .values(
          dedupe(
            attributed.map((payout) =>
              toInstrumentRow({
                symbol: payout.symbol,
                name: payout.name,
                assetClass: payoutAssetClass(payout),
                currency: payout.currency,
              }),
            ),
          ),
        )
        .onConflictDoNothing()

      if (added.length) {
        await tx
          .insert(dividends)
          .values(added.map((payout) => toDividendRow(userId, payout)))
          .onConflictDoNothing()
      }
      for (const { id, payout } of restated) {
        // The row takes the list's hash too, so the list matches it from now on;
        // the statement still does, by amount.
        const { id: _own, userId: _owner, ...figures } = toDividendRow(userId, payout)
        await tx
          .update(dividends)
          .set(figures)
          .where(and(eq(dividends.userId, userId), eq(dividends.id, id)))
      }
    }

    // Counted from what the insert returns, as the preview counts them: a
    // statement imported a second time adds none.
    let snapshotsInserted = 0
    let cashInserted = 0

    if (parsed.snapshots.length) {
      // Matched to a traded instrument, never given one of its own: a statement
      // prints `TENABLE HLD` for TENB, which filed every US share and fund held
      // a second time under its shortened name.
      const history = await tradeHistory(tx, userId)
      const traded = new Set(history.map((trade) => trade.symbol))
      const resolve = createStatementResolver(history, toHalfWidth)
      const symbolOf = (name: string) => {
        const symbol = traded.has(name) ? name : resolve(name)
        return symbol !== null && traded.has(symbol) ? symbol : null
      }
      const added = await tx
        .insert(positionSnapshots)
        .values(parsed.snapshots.map((snapshot) => toSnapshotRow(userId, snapshot, symbolOf(snapshot.symbol))))
        .onConflictDoNothing()
        .returning({ id: positionSnapshots.id })
      snapshotsInserted = added.length
    }

    if (parsed.cashMovements.length) {
      const added = await tx
        .insert(cashMovements)
        .values(parsed.cashMovements.map((movement) => toCashRow(userId, movement)))
        .onConflictDoNothing()
        .returning({ id: cashMovements.id })
      cashInserted = added.length
    }

    return {
      batchId,
      tradesInserted: plan.newTrades.length,
      tradesRestated:
        plan.restatedTrades.length + plan.settledTrades.length + plan.supersededTrades.length,
      dividendsInserted: plan.newDividends.length,
      dividendsRestated: plan.restatedDividends.length,
      snapshotsInserted,
      cashInserted,
      duplicatesSkipped: plan.duplicateTrades + plan.duplicateDividends,
      errors: plan.errors.length,
    }
    }),
  )
}

