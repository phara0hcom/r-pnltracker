import { useMutation, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link } from '@tanstack/react-router'
import { useState } from 'react'
import styles from './import.module.scss'
import { qty } from '~/components/format'
import { ExportGuide } from '~/components/import/ExportGuide'
import { SavedFiles } from '~/components/import/SavedFiles'
import { StatementCheck } from '~/components/import/StatementCheck'
import { PageHeader, Section, Table } from '~/components/screen'
import { DayOrderList } from '~/components/trades/DayOrderList'
import { ExecutionTimeInput } from '~/components/trades/ExecutionTimeInput'
import { ConfirmButton } from '~/components/ui/ConfirmButton'
import { PendingButton } from '~/components/ui/Spinner'
import { cx } from '~/lib/cx'
import {
  EMPTY_TIME,
  orderByTime,
  resolveExecutedAt,
  timeEdit,
  toTimeInput,
  type TimeInput,
} from '~/lib/import/executionTime'
import { reportError } from '~/lib/observability/report'
import {
  commitFiles,
  previewFiles,
  type CommitResult,
  type PreviewOrderTrade,
  type PreviewResult,
  type UploadPayload,
} from '~/server/uploads'

export const Route = createFileRoute('/_authed/import')({
  component: Import,
})

/**
 * Anything larger is not a Rakuten export, and Vercel refuses a request over
 * 4.5 MB, which base64 reaches from about 3.3 MB of files.
 *
 * Kept in step with the same ceiling in `server/uploads.ts`, which is the one
 * that actually enforces it — this check only saves the round trip.
 */
const MAX_FILE_BYTES = 3 * 1024 * 1024

/** Files are read as base64 so Shift-JIS bytes survive JSON transport unaltered. */
async function toPayload(file: File): Promise<UploadPayload> {
  const buf = await file.arrayBuffer()
  const bytes = new Uint8Array(buf)
  let binary = ''
  // Chunked rather than one call: String.fromCharCode(...bytes) blows the
  // argument limit on files of any size.
  const CHUNK = 8192
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + CHUNK))
  }
  return { filename: file.name, base64: btoa(binary) }
}

interface Staged {
  file: File
  problem?: string
}

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`

const poolOf = (trade: PreviewOrderTrade) => `${trade.symbol}\0${trade.accountType}`
const describe = (trade: PreviewOrderTrade) => `${trade.side} ${qty(trade.quantity)} ${trade.symbol}`

/** The times a preview starts with: whatever is already stored. */
function storedTimes(preview: PreviewResult): Record<string, TimeInput> {
  const out: Record<string, TimeInput> = {}
  for (const trade of [...preview.days.flatMap((day) => day.trades), ...preview.trades]) {
    if (trade.market) out[trade.id] = toTimeInput(trade.tradeDate, trade.executedAt ? new Date(trade.executedAt) : null)
  }
  return out
}

/** Only the times changed in the preview, as ISO instants — null where one was cleared. */
function changedTimes(
  preview: PreviewResult,
  times: Record<string, TimeInput>,
): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  for (const trade of [...preview.days.flatMap((day) => day.trades), ...preview.trades]) {
    const entry = times[trade.id]
    if (!trade.market || !entry) continue
    const at = timeEdit(trade, trade.tradeDate, entry)
    if (at !== undefined) out[trade.id] = at
  }
  return out
}

function Import() {
  const queryClient = useQueryClient()
  /** Chosen but not yet sent. Nothing leaves the browser until Upload is clicked. */
  const [staged, setStaged] = useState<Staged[]>([])
  const [preview, setPreview] = useState<PreviewResult | null>(null)
  const [payloads, setPayloads] = useState<UploadPayload[]>([])
  const [result, setResult] = useState<CommitResult | null>(null)
  /**
   * Days whose order the user has changed in the preview. Only these are sent:
   * a day left alone keeps the engine's default rather than being frozen in it.
   */
  const [dayOrders, setDayOrders] = useState<Record<string, PreviewOrderTrade[]>>({})
  /** Execution times as typed, keyed by row id. Only changed ones are sent. */
  const [times, setTimes] = useState<Record<string, TimeInput>>({})
  const [dragging, setDragging] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  const doPreview = useMutation({
    mutationFn: (files: UploadPayload[]) => previewFiles({ data: { files } }),
    onSuccess: (result) => {
      setPreview(result)
      setDayOrders({})
      setTimes(storedTimes(result))
      setResult(null)
      setFailure(null)
    },
    // Without this a server error renders nothing at all and the screen simply
    // looks inert — which is exactly how this failed before.
    onError: (error: Error) => {
      reportError(error, { mutation: 'previewFiles' })
      setFailure(
        `${error.message || 'The server rejected the upload.'} — if this persists, reload the page: a stale tab can hold a client build the dev server no longer recognises.`,
      )
    },
  })

  const doCommit = useMutation({
    mutationFn: (files: UploadPayload[]) =>
      commitFiles({
        data: {
          files,
          order: Object.entries(dayOrders).map(([date, trades]) => ({
            date,
            ids: trades.map((trade) => trade.id),
          })),
          executedAt: preview ? changedTimes(preview, times) : {},
        },
      }),
    onSuccess: (result) => {
      setResult(result)
      setPreview(null)
      setDayOrders({})
      setPayloads([])
      if (result.failed) {
        // The files stay chosen: uploading them all again skips what is in.
        setFailure(
          `${result.failed.filename} — ${result.failed.message} ` +
            'Files listed under Imported are saved; that one and any after it are not. Upload again to retry: nothing is stored twice.',
        )
      } else {
        setStaged([])
        setFailure(null)
      }
    },
    onError: (error: Error) => {
      reportError(error, { mutation: 'commitFiles' })
      // No answer came back, so how far it got is not known; the preview is no
      // longer a promise of what importing would change.
      setPreview(null)
      setFailure(
        `${error.message || 'The import did not finish.'} Some files may have been saved. Upload again to see what is left: nothing is stored twice.`,
      )
    },
    onSettled: () => {
      void queryClient.invalidateQueries()
    },
  })

  const busy = doPreview.isPending || doCommit.isPending

  /** Stage files locally. Deliberately does not send anything. */
  const stage = (fileList: FileList | null) => {
    // The preview on its way back describes the files already sent.
    if (!fileList?.length || busy) return
    setFailure(null)
    setPreview(null)
    setResult(null)

    const next = Array.from(fileList).map((file): Staged => {
      if (file.size === 0) return { file, problem: 'empty file' }
      if (file.size > MAX_FILE_BYTES) return { file, problem: 'too large' }
      if (!file.name.toLowerCase().endsWith('.csv')) return { file, problem: 'not a .csv' }
      return { file }
    })

    // Adding to the existing selection rather than replacing it, so several
    // drops can be combined before uploading.
    setStaged((prev) => {
      const seen = new Set(prev.map((staged) => `${staged.file.name}:${String(staged.file.size)}`))
      return [...prev, ...next.filter((staged) => !seen.has(`${staged.file.name}:${String(staged.file.size)}`))]
    })
  }

  const upload = async () => {
    const usable = staged.filter((staged) => !staged.problem)
    if (usable.length === 0) return
    if (usable.reduce((total, staged) => total + staged.file.size, 0) > MAX_FILE_BYTES) {
      setFailure('Those files are over 3 MB together, more than one upload can carry. Upload them in smaller groups.')
      return
    }
    setFailure(null)
    try {
      const list = await Promise.all(usable.map((staged) => toPayload(staged.file)))
      setPayloads(list)
      doPreview.mutate(list)
    } catch (error) {
      setFailure(`Could not read the file: ${(error as Error).message}`)
    }
  }

  const usableCount = staged.filter((staged) => !staged.problem).length
  const totalNew = preview?.files.reduce((running, file) => running + file.newTrades + file.newDividends, 0) ?? 0
  const totalRestated = preview?.files.reduce((running, file) => running + file.restated, 0) ?? 0
  const totalDupes = preview?.files.reduce((running, file) => running + file.duplicates, 0) ?? 0
  // A file can be worth importing while adding nothing: an export taken after
  // settlement re-dates fills it already holds and corrects their FX.
  // Nor does a statement need a dividend: its cash and month-end holdings count.
  const totalStatement = preview?.files.reduce((running, file) => running + file.snapshots + file.cash, 0) ?? 0
  const totalChanges = totalNew + totalRestated + totalStatement
  // An old export with nothing new in it can still be sent to be kept.
  const unsavedFiles = preview?.files.filter((file) => file.fileIsNew).length ?? 0

  const timeOf = (trade: PreviewOrderTrade) =>
    resolveExecutedAt(trade.tradeDate, times[trade.id] ?? EMPTY_TIME)
  const timeInput = (trade: PreviewOrderTrade) =>
    trade.market ? (
      <ExecutionTimeInput
        tradeDate={trade.tradeDate}
        market={trade.market}
        value={times[trade.id] ?? EMPTY_TIME}
        label={describe(trade)}
        commitOnBlur
        onChange={(next) => {
          setTimes((prev) => ({ ...prev, [trade.id]: next }))
        }}
      />
    ) : null

  return (
    <>
      <PageHeader
        title="Import"
        meta="Trades, dividends and monthly statements from Rakuten, as CSV. Re-importing is safe — duplicates are skipped."
      />

      {/* Drag-and-drop is an enhancement; the file input inside is the real,
          keyboard-accessible control, so this wrapper is only a drop target. */}
      <div
        className={cx(styles.drop, dragging && styles.dropActive)}
        role="presentation"
        onDragOver={(event) => {
          event.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => {
          setDragging(false)
        }}
        onDrop={(event) => {
          event.preventDefault()
          setDragging(false)
          stage(event.dataTransfer.files)
        }}
      >
        <p className={styles.dropText}>Drop CSV files here</p>
        <label className={styles.fileButton}>
          <input
            type="file"
            multiple
            disabled={busy}
            accept=".csv"
            className="visually-hidden"
            onChange={(event) => {
              stage(event.target.files)
              // Reset so re-choosing the same file still fires a change event.
              event.target.value = ''
            }}
          />
          Choose files
        </label>
        <p className={styles.dropHint}>
          Nothing is sent until you press Upload, and nothing is written until you confirm.
        </p>
      </div>

      <ExportGuide />

      {failure ? (
        <div className={styles.failure} role="alert">
          <strong>{result?.failed ? 'Import stopped.' : 'That did not work.'}</strong> {failure}
        </div>
      ) : null}

      {staged.length > 0 ? (
        <Section title="Selected files">
          <ul className={styles.stagedList}>
            {staged.map((staged) => (
              <li key={`${staged.file.name}:${String(staged.file.size)}`} className={styles.stagedItem}>
                <span className={styles.stagedName}>{staged.file.name}</span>
                <span className={styles.stagedSize}>{kb(staged.file.size)}</span>
                {staged.problem ? <span className={styles.stagedProblem}>{staged.problem}</span> : null}
                <button
                  type="button"
                  className={styles.removeButton}
                  aria-label={`Remove ${staged.file.name}`}
                  disabled={busy}
                  onClick={() => {
                    setStaged((prev) => prev.filter((item) => item.file !== staged.file))
                    setPreview(null)
                  }}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>

          <div className={styles.actions}>
            <span className={styles.summary}>
              {usableCount} file{usableCount === 1 ? '' : 's'} ready
              {staged.length - usableCount > 0
                ? `, ${String(staged.length - usableCount)} skipped`
                : ''}
            </span>
            <ConfirmButton
              confirmLabel="Clear all?"
              disabled={busy}
              onConfirm={() => {
                setStaged([])
                setPreview(null)
                setFailure(null)
              }}
            >
              Clear
            </ConfirmButton>
            <PendingButton
              className={styles.primary}
              pending={doPreview.isPending}
              disabled={usableCount === 0 || busy}
              onClick={() => {
                void upload()
              }}
            >
              {doPreview.isPending ? 'Uploading…' : 'Upload'}
            </PendingButton>
          </div>
        </Section>
      ) : null}

      {preview ? (
        <Section
          title="Preview"
          description="Nothing has been written yet. This is exactly what importing would change."
        >
          <Table>
            <thead>
              <tr>
                <th scope="col">File</th>
                <th scope="col">Format</th>
                <th scope="col" data-numeric>New trades</th>
                <th scope="col" data-numeric>New dividends</th>
                <th scope="col" data-numeric>Restated</th>
                <th scope="col" data-numeric>Duplicates</th>
                <th scope="col" data-numeric>Holdings</th>
                <th scope="col" data-numeric>Cash</th>
                <th scope="col" data-numeric>Errors</th>
              </tr>
            </thead>
            <tbody>
              {preview.files.map((filePreview) => (
                <tr key={filePreview.filename}>
                  <td>{filePreview.filename}</td>
                  <td>{filePreview.format}</td>
                  <td data-numeric>{filePreview.newTrades}</td>
                  <td data-numeric>{filePreview.newDividends}</td>
                  <td data-numeric>{filePreview.restated}</td>
                  <td data-numeric className={styles.dim}>{filePreview.duplicates}</td>
                  <td data-numeric>{filePreview.snapshots}</td>
                  <td data-numeric>{filePreview.cash}</td>
                  <td data-numeric className={filePreview.errors.length ? styles.loss : undefined}>
                    {filePreview.errors.length}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>

          {totalRestated > 0 ? (
            <p className={styles.dropHint}>
              Restated: fills Rakuten has changed since the export they first arrived in. Once a
              trade settles, a Japanese fill gains its commission and settled amount, a US fill
              its settled FX rate — and is re-dated from its US day to the JST one — and a day
              Rakuten regroups replaces the part-fills an earlier export listed. They update the
              trades already held rather than being added again. A dividend first read from a monthly
              statement takes the exact figures of the dividend list.
            </p>
          ) : null}

          {preview.files.some((filePreview) => filePreview.errors.length > 0) ? (
            <div className={styles.errors}>
              <h3 className={styles.errorTitle}>Unreadable rows</h3>
              <ul>
                {preview.files.flatMap((filePreview) =>
                  filePreview.errors.slice(0, 8).map((rowError, index) => (
                    <li key={`${filePreview.filename}-${String(index)}`}>
                      <code>{filePreview.filename}</code>
                      {rowError.line > 0 ? ` line ${String(rowError.line)}` : ''}: {rowError.message}
                    </li>
                  )),
                )}
              </ul>
              <p className={styles.dropHint}>
                These rows are skipped; everything else still imports.
              </p>
            </div>
          ) : null}

          {preview.days.length > 0 ? (
            <div className={styles.dayOrders}>
              <h3 className={styles.errorTitle}>Order within the day</h3>
              <p className={styles.dropHint}>
                Rakuten exports carry no execution time, so trades on the same day are taken buys
                first. Where a sale came between two buys that changes the average it is measured
                against. Move each day into the order it happened — first trade at the top — or
                leave it as it is. Once every trade of a stock that day has a time, its rows start
                in time order.
              </p>
              {preview.days.map((day) => {
                const chosen = dayOrders[day.date]
                const byTime = chosen ? null : orderByTime(day.trades, poolOf, timeOf)
                const suggested =
                  byTime?.some((trade, index) => trade.id !== day.trades[index]?.id) ? byTime : null
                return (
                  <div key={day.date} className={styles.dayOrder}>
                    <h4 className={styles.dayOrderDate}>
                      {day.date}
                      {chosen ? (
                        <button
                          type="button"
                          className={styles.secondary}
                          onClick={() => {
                            setDayOrders(({ [day.date]: _reset, ...rest }) => rest)
                          }}
                        >
                          Reset
                        </button>
                      ) : null}
                      {suggested ? (
                        <button
                          type="button"
                          className={styles.secondary}
                          onClick={() => {
                            setDayOrders((prev) => ({ ...prev, [day.date]: suggested }))
                          }}
                        >
                          Confirm order
                        </button>
                      ) : null}
                    </h4>
                    {suggested ? (
                      <p className={styles.timeHint}>
                        In time order, not yet applied. Confirming moves this day&apos;s figures
                        away from Rakuten&apos;s, which counts a day&apos;s buys first.
                      </p>
                    ) : null}
                    <DayOrderList
                      items={chosen ?? suggested ?? day.trades}
                      label={`Order of trades on ${day.date}`}
                      extra={timeInput}
                      onChange={(next) => {
                        setDayOrders((prev) => ({ ...prev, [day.date]: next }))
                      }}
                    />
                  </div>
                )
              })}
            </div>
          ) : null}

          {preview.trades.length > 0 ? (
            <details className={styles.times}>
              <summary className={styles.timesSummary}>
                Execution times (optional) · {preview.trades.length} trade
                {preview.trades.length === 1 ? '' : 's'}
              </summary>
              <p className={styles.dropHint}>
                In JST, as the order screen showed it. A US fill after midnight JST may need +1
                day — check it against the New York time beside it.
              </p>
              <ul className={styles.timesList}>
                {preview.trades.map((trade) => (
                  <li key={trade.id} className={styles.timesRow}>
                    <span className={styles.timesDate}>{trade.tradeDate}</span>
                    <span className={styles.timesWhat}>
                      {trade.side} {trade.symbol} {qty(trade.quantity)} @ {trade.price}
                    </span>
                    {timeInput(trade)}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}

          <div className={styles.actions}>
            <span className={styles.summary}>
              {totalNew} new record{totalNew === 1 ? '' : 's'}
              {totalRestated > 0 ? `, ${String(totalRestated)} restated` : ''}
              {totalStatement > 0 ? `, ${String(totalStatement)} month-end holdings and cash movements` : ''}
              {totalDupes > 0 ? `, ${String(totalDupes)} already imported` : ''}
            </span>
            <button
              type="button"
              className={styles.secondary}
              onClick={() => {
                setPreview(null)
              }}
            >
              Back
            </button>
            <PendingButton
              className={styles.primary}
              pending={doCommit.isPending}
              disabled={busy || (totalChanges === 0 && unsavedFiles === 0)}
              onClick={() => {
                doCommit.mutate(payloads)
              }}
            >
              {doCommit.isPending
                ? 'Importing…'
                : totalChanges > 0
                  ? `Import ${String(totalChanges)}`
                  : unsavedFiles > 0
                    ? `Save ${String(unsavedFiles)} file${unsavedFiles === 1 ? '' : 's'}`
                    : 'Nothing new to import'}
            </PendingButton>
          </div>
        </Section>
      ) : null}

      {result ? (
        <Section title="Imported">
          {result.positionsToLink > 0 ? (
            <p>
              Trades found for {result.positionsToLink} position
              {result.positionsToLink === 1 ? '' : 's'} awaiting import —{' '}
              <Link to="/playbook">link {result.positionsToLink === 1 ? 'it' : 'them'} in the Playbook</Link>.
            </p>
          ) : null}
          {result.orderProblems.length > 0 ? (
            <div className={styles.errors} role="alert">
              <h3 className={styles.errorTitle}>Order not applied</h3>
              <ul>
                {result.orderProblems.map((problem) => (
                  <li key={problem}>{problem}</li>
                ))}
              </ul>
              <p className={styles.dropHint}>
                The trades imported; those days keep buys first. Set their order from the calendar.
              </p>
            </div>
          ) : null}
          <Table>
            <thead>
              <tr>
                <th scope="col">File</th>
                <th scope="col" data-numeric>Trades</th>
                <th scope="col" data-numeric>Restated</th>
                <th scope="col" data-numeric>Dividends</th>
                <th scope="col" data-numeric>Holdings</th>
                <th scope="col" data-numeric>Cash</th>
                <th scope="col" data-numeric>Skipped</th>
              </tr>
            </thead>
            <tbody>
              {result.files.map((result) => (
                <tr key={result.filename}>
                  <td>{result.filename}</td>
                  <td data-numeric>{result.tradesInserted}</td>
                  <td data-numeric>{result.restated}</td>
                  <td data-numeric>{result.dividendsInserted}</td>
                  <td data-numeric>{result.snapshotsInserted}</td>
                  <td data-numeric>{result.cashInserted}</td>
                  <td data-numeric className={styles.dim}>{result.duplicatesSkipped}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Section>
      ) : null}

      <StatementCheck />
      <SavedFiles />
    </>
  )
}
