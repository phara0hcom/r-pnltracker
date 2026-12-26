/**
 * Import server functions.
 *
 * Two phases: preview reports what a file would change without writing, commit
 * applies it. Both run the same `planImport`, so the preview can never disagree
 * with the result.
 */
import { createServerFn } from '@tanstack/react-start'
import { authed } from './middleware'
import { fillDividendRates } from '~/db/dividendRates.service'
import { commitImport, previewImport, type CarriedRows, type ImportResult } from '~/db/import.service'
import { idFor } from '~/db/mappers'
import { linkablePositions } from '~/db/playbook.service'
import { listTrades, setDayOrder, setExecutionTimes } from '~/db/trades.service'
import type { NormalizedTrade } from '~/lib/domain/types'
import { daysToOrder, type OrderCandidate } from '~/lib/import/dayOrder'
import { timedMarket } from '~/lib/import/executionTime'
import { figuresOf, orderFilesForImport, type StoredTrade } from '~/lib/import/plan'
import { reportError } from '~/lib/observability/report'
import { plainError } from '~/lib/plainError'
import { quotedPrice } from '~/lib/prices/quoteUnit'

export interface UploadPayload {
  filename: string
  /** Base64 — the CSVs are Shift-JIS, so raw bytes must survive the trip intact. */
  base64: string
}

/**
 * Base64 → bytes.
 *
 * Declared inside the server-only region rather than at module scope: this file
 * is split to produce a client stub, and a module-level reference to `Buffer`
 * — which does not exist in the browser — breaks that transform. The symptom is
 * obscure: the split module fails to load, so its server-function IDs never
 * register and every call returns "Invalid server function ID" as a 500.
 */
function decode(base64: string): Uint8Array {
  return Uint8Array.from(Buffer.from(base64, 'base64'))
}

/**
 * Ceiling on a single decoded file, and on one request's worth of them.
 *
 * The upload screen already refuses anything larger, but that check runs in the
 * browser and is therefore a convenience, not a limit — these handlers decode
 * whatever arrives straight into memory. A real Rakuten export is a few hundred
 * KB; anything near this is a mistake, and should come back as a message rather
 * than as an out-of-memory crash.
 */
const MAX_FILE_BYTES = 3 * 1024 * 1024
const MAX_FILES = 40

/** Decode an upload payload, refusing anything implausible for a CSV export. */
function decodeChecked(files: UploadPayload[]): { filename: string; bytes: Uint8Array }[] {
  if (files.length > MAX_FILES) {
    throw new Error(`Too many files at once (${String(files.length)}; limit is ${String(MAX_FILES)}).`)
  }
  return files.map((file) => {
    const bytes = decode(file.base64)
    if (bytes.byteLength > MAX_FILE_BYTES) {
      throw new Error(
        `${file.filename} is ${String(Math.round(bytes.byteLength / 1024))} KB, over the ${String(MAX_FILE_BYTES / 1024 / 1024)} MB limit — that is not a Rakuten export.`,
      )
    }
    return { filename: file.filename, bytes }
  })
}

export interface PreviewSummary {
  filename: string
  format: string
  summary: string
  newTrades: number
  newDividends: number
  /**
   * Stored rows Rakuten restated — re-dated, settled, re-rated, or regrouped
   * at settlement — updated or replaced, not added.
   */
  restated: number
  duplicates: number
  snapshots: number
  cash: number
  /** The CSV itself is not saved yet, even if every row in it is. */
  fileIsNew: boolean
  errors: { line: number; message: string }[]
}

/** One trade in a day the preview offers for ordering, or in its list of times. */
export interface PreviewOrderTrade {
  id: string
  symbol: string
  accountType: string
  side: 'BUY' | 'SELL' | 'REINVEST' | 'REDEEM'
  quantity: string
  /** Formatted with its currency; funds per 10,000 口, as Rakuten quotes them. */
  price: string
  /** Added or re-dated by this import, rather than already stored. */
  isNew: boolean
  /** 約定日 — what a JST time is read against. */
  tradeDate: string
  /** Whose session the time is checked against; null for a fund, which gets no time. */
  market: 'JP' | 'US' | null
  /** ISO instant, when already stored. A restated row keeps its time. */
  executedAt: string | null
}

export interface PreviewResult {
  files: PreviewSummary[]
  /**
   * Days where the import leaves a pool both bought and sold, in the order the
   * engine would take them. Rakuten exports carry no execution time, so the
   * user is shown them to put right before anything is written.
   */
  days: { date: string; trades: PreviewOrderTrade[] }[]
  /**
   * Equity trades the import adds or restates on days not offered for
   * ordering, for their optional execution time. Funds are left out.
   */
  trades: PreviewOrderTrade[]
}

export const previewFiles = createServerFn({ method: 'POST' })
  .middleware([authed])
  .validator((data: { files: UploadPayload[] }) => data)
  .handler(async ({ data, context }): Promise<PreviewResult> => {
    /*
     * Logged so a failed upload leaves a trace in the dev server output rather
     * than only in the browser.
     *
     * The filenames stay. They are how you tell which of forty files failed, and
     * they are Rakuten's export names rather than anything about the account.
     * What made them a question was Sentry's console integration, which would
     * have turned this line into a breadcrumb on the next unrelated event — that
     * is switched off in `instrument.server.ts`, which fixes the whole class
     * rather than this one line. The base64 length is gone: it described the
     * upload's size and answered nothing.
     */
    console.warn(
      `[import] preview ${String(data.files.length)} file(s): ` +
        data.files.map((file) => file.filename).join(', '),
    )
    const out: PreviewSummary[] = []
    // Keyed by row id: overlapping exports in one upload carry the same fill,
    // which the commit will insert once.
    const incoming = new Map<string, OrderCandidate>()
    // Previewed in the order they will actually be committed, so the summary
    // describes the run the user is about to approve.
    // What earlier files will have written by the time the commit reaches the
    // next one, keyed by row id.
    const pending = new Map<string, StoredTrade>()
    // The same for a statement's rows, which only ever arrive once.
    const carried: CarriedRows = { dividends: new Map(), cash: new Set(), snapshots: new Set() }
    // Stored rows a settled export regroups away, which the commit deletes.
    const removed = new Set<string>()
    const asStored = (id: string, trade: NormalizedTrade): StoredTrade => ({
      id,
      sourceRowHash: trade.sourceRowHash,
      symbol: trade.symbol,
      accountType: trade.accountType,
      side: trade.side,
      quantity: trade.quantity.toFixed(),
      unitPrice: trade.unitPrice.toFixed(),
      tradeDate: trade.tradeDate,
      settleDate: trade.settleDate,
      isEdited: false,
      origin: 'IMPORT',
      isSettled: trade.isSettled,
      isDeleted: false,
      figures: figuresOf(trade),
    })
    for (const file of orderFilesForImport(decodeChecked(data.files))) {
      const preview = await previewImport(
        context.userId,
        file.filename,
        file.bytes,
        [...pending.values()],
        carried,
      )
      for (const trade of preview.plan.newTrades) {
        // The id the commit will insert it under — see `toTradeRow`.
        const id = idFor('trade', context.userId, trade.sourceRowHash)
        incoming.set(id, { id, trade, incoming: true })
        pending.set(id, asStored(id, trade))
      }
      // A deleted row takes the new date so it stays recognised, and stays
      // deleted: to the owner it is a trade already dealt with, not a change.
      const shown = preview.plan.restatedTrades.filter((restated) => !restated.isDeleted)
      for (const restated of preview.plan.restatedTrades) {
        // A restatement keeps the row id, including one an earlier file adds.
        if (!restated.isDeleted) {
          incoming.set(restated.id, { id: restated.id, trade: restated.trade, incoming: true })
        }
        pending.set(restated.id, { ...asStored(restated.id, restated.trade), isDeleted: restated.isDeleted })
      }
      for (const settled of preview.plan.settledTrades) {
        pending.set(settled.id, asStored(settled.id, settled.trade))
      }
      for (const superseded of preview.plan.supersededTrades) {
        pending.set(superseded.id, { ...superseded, isDeleted: true })
        // Out of the day being offered for ordering, as the commit removes it.
        incoming.delete(superseded.id)
        removed.add(superseded.id)
      }
      out.push({
        filename: preview.filename,
        format: preview.format,
        summary: preview.summary,
        newTrades: preview.plan.newTrades.length,
        newDividends: preview.plan.newDividends.length,
        restated:
          shown.length +
          preview.plan.settledTrades.length +
          preview.plan.restatedDividends.length +
          preview.plan.supersededTrades.length,
        duplicates:
          preview.plan.duplicateTrades +
          preview.plan.duplicateDividends +
          (preview.plan.restatedTrades.length - shown.length),
        snapshots: preview.snapshotCount,
        cash: preview.cashCount,
        fileIsNew: preview.fileIsNew,
        errors: preview.plan.errors.map((error) => ({ line: error.line, message: error.message })),
      })
    }

    const records = (await listTrades(context.userId)).filter((record) => !removed.has(record.id))
    const storedTime = new Map(records.map((record) => [record.id, record.executedAt]))
    const stored = records.map(
      (record): OrderCandidate => ({ id: record.id, trade: record.trade, incoming: false }),
    )
    const toPreview = ({ id, trade, incoming: isNew }: OrderCandidate): PreviewOrderTrade => ({
      id,
      symbol: trade.symbol,
      accountType: trade.accountType,
      side: trade.side,
      quantity: trade.quantity.toFixed(),
      price: `${trade.currency === 'USD' ? '$' : '¥'}${quotedPrice(trade.unitPrice, trade.assetClass).toFixed()}`,
      isNew,
      tradeDate: trade.tradeDate,
      market: timedMarket(trade.assetClass),
      executedAt: storedTime.get(id)?.toISOString() ?? null,
    })
    const days = daysToOrder(stored, [...incoming.values()]).map((day) => ({
      date: day.date,
      trades: day.trades.map(toPreview),
    }))
    const onDays = new Set(days.flatMap((day) => day.trades.map((trade) => trade.id)))
    const timed = [...incoming.values()]
      .filter((candidate) => !onDays.has(candidate.id) && timedMarket(candidate.trade.assetClass))
      .sort(
        (left, right) =>
          left.trade.tradeDate.localeCompare(right.trade.tradeDate) ||
          left.trade.symbol.localeCompare(right.trade.symbol),
      )
      .map(toPreview)
    return { files: out, days, trades: timed }
  })

export interface CommitSummary {
  filename: string
  tradesInserted: number
  restated: number
  dividendsInserted: number
  snapshotsInserted: number
  cashInserted: number
  duplicatesSkipped: number
  errors: number
}

export interface CommitResult {
  files: CommitSummary[]
  /**
   * The file that could not be saved, if one could not. Each file is its own
   * transaction, so those listed above are in, and any after it were not tried.
   */
  failed: { filename: string; message: string } | null
  /** Days whose order was refused, with why. The trades themselves imported. */
  orderProblems: string[]
  /**
   * Playbook positions awaiting import that now have matching trades. Only
   * reported: the owner links, the import never does.
   */
  positionsToLink: number
}

export const commitFiles = createServerFn({ method: 'POST' })
  .middleware([authed])
  .validator(
    (data: {
      files: UploadPayload[]
      order?: { date: string; ids: string[] }[]
      /** ISO instants keyed by row id; null clears a stored time. */
      executedAt?: Record<string, string | null>
    }) => data,
  )
  .handler(async ({ data, context }): Promise<CommitResult> => {
    const out: CommitSummary[] = []
    // Sequential, not parallel: dividend attribution reads the trade history,
    // so a trade file must be committed before a statement that references it.
    // `orderFilesForImport` guarantees that order rather than assuming it.
    console.warn(`[import] commit ${String(data.files.length)} file(s)`)
    let failed: CommitResult['failed'] = null
    for (const file of orderFilesForImport(decodeChecked(data.files))) {
      let result: ImportResult
      try {
        result = await commitImport(context.userId, file.filename, file.bytes)
      } catch (error) {
        reportError(error, { phase: 'commit-file' })
        const shown = plainError(error)
        failed = {
          filename: file.filename,
          message: shown instanceof Error ? shown.message : 'It could not be saved.',
        }
        // A statement needs the trades before it, so nothing after is tried.
        break
      }
      out.push({
        filename: file.filename,
        tradesInserted: result.tradesInserted,
        restated: result.tradesRestated + result.dividendsRestated,
        dividendsInserted: result.dividendsInserted,
        snapshotsInserted: result.snapshotsInserted,
        cashInserted: result.cashInserted,
        duplicatesSkipped: result.duplicatesSkipped,
        errors: result.errors,
      })
    }

    // After every file, so a row added by any of them has its time — and after
    // the carry-over a regrouping makes, so a time typed here wins over it.
    const times = new Map<string, Date | null>()
    for (const [id, iso] of Object.entries(data.executedAt ?? {})) {
      const at = iso === null ? null : new Date(iso)
      if (at && Number.isNaN(at.getTime())) throw new Error(`Unreadable execution time for ${id}.`)
      times.set(id, at)
    }
    // The trades are in by now, so nothing from here on may report that they are not.
    const orderProblems: string[] = []
    await setExecutionTimes(context.userId, times).catch((error: unknown) => {
      reportError(error, { phase: 'execution-times' })
      orderProblems.push('The execution times could not be saved. Add them on Trades.')
    })

    // After every file, because an order can span rows from several of them.
    // Each day is its own write: one refused order must not undo the import.
    for (const day of data.order ?? []) {
      const applied = await setDayOrder(context.userId, day.date, day.ids).catch((error: unknown) => {
        reportError(error, { phase: 'day-order' })
        return { ok: false as const, message: 'the order could not be saved.' }
      })
      if (!applied.ok) orderProblems.push(`${day.date}: ${applied.message}`)
    }
    // Only a reminder, read after the commit: failing here would report trades
    // that did import as an error.
    const positionsToLink = await linkablePositions(context.userId).catch((error: unknown) => {
      reportError(error, { phase: 'linkable-positions' })
      return 0
    })
    // Last, because it waits on a bank's website: everything the owner entered is
    // saved by now. A rate that cannot be had is retried on the next import.
    await fillDividendRates(context.userId).catch((error: unknown) => {
      reportError(error, { phase: 'dividend-rates' })
    })
    return { files: out, failed, orderProblems, positionsToLink }
  })
