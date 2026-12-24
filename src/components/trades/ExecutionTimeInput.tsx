/**
 * An optional execution time in JST, with what it resolves to.
 *
 * Shared by the import preview and the Trades edit row. A US fill gets a day
 * selector — its JST date can be either side of its stored 約定日, depending on
 * midnight and on whether the export was taken before settlement — and shows
 * the instant in New York time, so the owner can see which session it falls
 * in. A time outside every session warns; it never blocks.
 *
 * With `commitOnBlur` the time is reported only once it is whole and the
 * field is left (or Enter is pressed). On the import preview a reported time
 * reorders the day's rows, and a native time input reports a value as soon as
 * both segments hold a digit — so typing 09:35 moved the row at 09:03, out
 * from under the cursor. The Trades edit row keeps reporting every keystroke:
 * its Enter saves from the state of the last render, which a time held back
 * until blur would miss.
 */
import { useId, useState } from 'react'
import styles from './ExecutionTimeInput.module.scss'
import {
  formatEt,
  formatJst,
  resolveExecutedAt,
  sessionWarning,
  type DayOffset,
  type TimeInput,
} from '~/lib/import/executionTime'

const DAY_OFFSETS: { value: DayOffset; label: string }[] = [
  { value: -1, label: '−1 day' },
  { value: 0, label: 'Same day' },
  { value: 1, label: '+1 day' },
]

/** The usual three, plus the stored one where a restatement moved 約定日 over a weekend. */
const offsetsWith = (current: DayOffset) =>
  DAY_OFFSETS.some((offset) => offset.value === current)
    ? DAY_OFFSETS
    : [{ value: current, label: `−${String(Math.abs(current))} days` }, ...DAY_OFFSETS]

export function ExecutionTimeInput({
  tradeDate,
  market,
  value,
  onChange,
  label,
  commitOnBlur = false,
}: {
  tradeDate: string
  market: 'JP' | 'US'
  value: TimeInput
  onChange: (next: TimeInput) => void
  /** Names the input for screen readers, e.g. "BUY 100 8729". */
  label: string
  commitOnBlur?: boolean
}) {
  const hintId = useId()
  /** The time as typed while the field has focus; null shows `value`. */
  const [typing, setTyping] = useState<string | null>(null)
  const shown = typing ?? value.time
  // The hint follows what is typed, so the New York time is there to check
  // before the field is left — it is display only and reorders nothing.
  const at = resolveExecutedAt(tradeDate, { ...value, time: shown })
  const warning = at ? sessionWarning(at, market) : null

  return (
    <span className={styles.field}>
      <input
        type="time"
        className={styles.time}
        value={shown}
        aria-label={`Time (JST) of ${label}`}
        aria-describedby={at ? hintId : undefined}
        onChange={(event) => {
          if (commitOnBlur) setTyping(event.target.value)
          else onChange({ ...value, time: event.target.value })
        }}
        onBlur={(event) => {
          if (!commitOnBlur) return
          // A half-typed time reads as '' with badInput set: leaving it is not
          // clearing the stored time, so nothing is reported.
          const next = event.target.value
          if (!event.target.validity.badInput && next !== value.time) onChange({ ...value, time: next })
          setTyping(null)
        }}
        onKeyDown={(event) => {
          if (commitOnBlur && event.key === 'Enter') event.currentTarget.blur()
        }}
      />
      {market === 'US' ? (
        <select
          className={styles.day}
          value={value.dayOffset}
          aria-label={`Day of ${label}, relative to its trade date`}
          onChange={(event) => {
            onChange({ ...value, dayOffset: Number(event.target.value) })
          }}
        >
          {offsetsWith(value.dayOffset).map((offset) => (
            <option key={offset.value} value={offset.value}>
              {offset.label}
            </option>
          ))}
        </select>
      ) : null}
      {at ? (
        <span id={hintId} className={warning ? styles.warning : styles.resolved}>
          {market === 'US' ? `${formatJst(at)} = ${formatEt(at)}` : formatJst(at)}
          {warning ? ` · ${warning}` : ''}
        </span>
      ) : null}
    </span>
  )
}
