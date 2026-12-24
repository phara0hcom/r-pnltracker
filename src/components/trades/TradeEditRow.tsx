/**
 * One trade's cells turned into inputs.
 *
 * Saving posts the whole row through the same zod schema and `updateTrade`
 * service that hand-entered trades use, so validation cannot diverge between the
 * two paths. Amount, realized and return are not editable — they are engine
 * output, recomputed from the fields above.
 */
import { useMutation } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { ACCOUNT_LABEL } from './accountLabel'
import { ExecutionTimeInput } from './ExecutionTimeInput'
import styles from './TradesTable.module.scss'
import { PendingButton } from '~/components/ui/Spinner'
import { cx } from '~/lib/cx'
import {
  timedMarket,
  timeEdit,
  toTimeInput,
  type TimeInput,
} from '~/lib/import/executionTime'
import { saveTrade, type TradeRow } from '~/server/trades'

/** The editable form fields. Strings throughout — never `number`, to keep precision. */
interface Draft {
  tradeDate: string
  settleDate: string
  symbol: string
  quantity: string
  unitPrice: string
  fee: string
  feeTax: string
  fxRate: string
  memo: string
}

export function TradeEditRow({
  row,
  visible,
  onCancel,
  onSaved,
}: {
  row: TradeRow
  /** Which columns to render — the same set the header and read rows use. */
  visible: ReadonlySet<string>
  onCancel: () => void
  onSaved: () => void
}) {
  const [draft, setDraft] = useState<Draft>({
    tradeDate: row.tradeDate,
    settleDate: row.settleDate,
    symbol: row.symbol,
    quantity: row.quantity,
    unitPrice: row.displayPrice,
    fee: row.fee,
    feeTax: row.feeTax,
    fxRate: row.fxRate,
    memo: row.memo ?? '',
  })
  const [initial] = useState<Draft>(draft)
  const market = timedMarket(row.assetClass)
  const [time, setTime] = useState<TimeInput>(() =>
    toTimeInput(row.tradeDate, row.executedAt ? new Date(row.executedAt) : null),
  )
  const [errors, setErrors] = useState<Record<string, string>>({})
  const firstField = useRef<HTMLInputElement>(null)

  // Focus the first field on entering edit mode so keyboard users are not left
  // hunting for where the row became editable.
  useEffect(() => {
    firstField.current?.focus()
  }, [])

  const save = useMutation({
    mutationFn: () => {
      // The memo is left out: a note is not a correction of Rakuten's figures, and
      // on a Playbook trade it is the leg's note, not this row's.
      const changed = (Object.keys(draft) as (keyof Draft)[]).some(
        (key) => key !== 'memo' && draft[key] !== initial[key],
      )
      return saveTrade({
        data: {
          id: row.id,
          // Read against the date being saved, so moving the date keeps the time.
          executedAt: market ? timeEdit(row, draft.tradeDate, time) : undefined,
          note: draft.memo !== initial.memo ? draft.memo.trim() || null : undefined,
          patch: changed ? {
            symbol: draft.symbol,
            name: row.name,
            assetClass: row.assetClass,
            accountType: row.accountType,
            side: row.side,
            tradeDate: draft.tradeDate,
            settleDate: draft.settleDate,
            quantity: draft.quantity,
            unitPrice: draft.unitPrice,
            fee: draft.fee || undefined,
            feeTax: draft.feeTax || undefined,
            fxRate: row.currency === 'USD' ? draft.fxRate : undefined,
          } : undefined,
        },
      })
    },
    onSuccess: (result) => {
      if (result.ok) {
        setErrors({})
        onSaved()
      } else {
        setErrors(result.errors ?? { _: 'Could not save.' })
      }
    },
    onError: (error) => {
      setErrors({ _: error.message || 'Could not save.' })
    },
  })

  const set = (key: keyof Draft) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setDraft((current) => ({ ...current, [key]: e.target.value }))
  }

  /** Enter saves, Escape cancels — expected of any inline editor. */
  const onKeyDown = (e: React.KeyboardEvent) => {
    // A button does its own thing on Enter: on Cancel this used to save.
    if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault()
      if (!save.isPending) save.mutate()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      onCancel()
    }
  }

  const err = (field: string) => errors[field]

  return (
    <>
      <tr className={styles.editing} onKeyDown={onKeyDown}>
        {visible.has('tradeDate') && (
          <td>
            <input
              ref={firstField}
              type="date"
              className={cx(styles.cellInput, err('tradeDate') && styles.inputError)}
              value={draft.tradeDate}
              onChange={set('tradeDate')}
              aria-label="Trade date"
            />
          </td>
        )}
        {visible.has('settleDate') && (
          <td>
            <input
              type="date"
              className={cx(styles.cellInput, err('settleDate') && styles.inputError)}
              value={draft.settleDate}
              onChange={set('settleDate')}
              aria-label="Settlement date"
            />
          </td>
        )}
        {visible.has('symbol') && (
          <td>
            <input
              type="text"
              className={cx(styles.cellInput, styles.wide, err('symbol') && styles.inputError)}
              value={draft.symbol}
              onChange={set('symbol')}
              aria-label="Symbol"
            />
          </td>
        )}
        {visible.has('account') && (
          <td>
            <span className={styles.readonlyCell}>{ACCOUNT_LABEL[row.accountType]}</span>
          </td>
        )}
        {visible.has('side') && (
          <td>
            <span className={styles.readonlyCell}>{row.side}</span>
          </td>
        )}
        {visible.has('quantity') && (
          <td>
            <input
              type="text"
              inputMode="decimal"
              className={cx(styles.cellInput, styles.num, err('quantity') && styles.inputError)}
              value={draft.quantity}
              onChange={set('quantity')}
              aria-label="Quantity"
            />
          </td>
        )}
        {visible.has('price') && (
          <td>
            <input
              type="text"
              inputMode="decimal"
              className={cx(styles.cellInput, styles.num, err('unitPrice') && styles.inputError)}
              value={draft.unitPrice}
              onChange={set('unitPrice')}
              aria-label={row.assetClass === 'FUND' ? 'Price per 10,000 units' : 'Unit price'}
            />
          </td>
        )}
        {visible.has('fee') && (
          <td>
            <input
              type="text"
              inputMode="decimal"
              className={cx(styles.cellInput, styles.num, err('fee') && styles.inputError)}
              value={draft.fee}
              onChange={set('fee')}
              aria-label="Fee"
            />
          </td>
        )}
        {visible.has('fx') && (
          <td>
            {row.currency === 'USD' ? (
              <input
                type="text"
                inputMode="decimal"
                className={cx(styles.cellInput, styles.num, err('fxRate') && styles.inputError)}
                value={draft.fxRate}
                onChange={set('fxRate')}
                aria-label="USD/JPY rate"
              />
            ) : (
              <span className={styles.readonlyCell}>—</span>
            )}
          </td>
        )}
        {visible.has('amount') && (
          <td className={styles.numeric}>
            <span className={styles.recalcHint}>recalc</span>
          </td>
        )}
        {visible.has('realized') && (
          <td className={styles.numeric}>
            <span className={styles.recalcHint}>recalc</span>
          </td>
        )}
        {visible.has('returnPct') && (
          <td className={styles.numeric}>
            <span className={styles.recalcHint}>recalc</span>
          </td>
        )}
        {visible.has('actions') && (
          <td className={styles.actions}>
            <div className={styles.actions}>
              <PendingButton
                className={cx(styles.action, styles.primary)}
                onClick={() => {
                  save.mutate()
                }}
                pending={save.isPending}
              >
                {save.isPending ? 'Saving…' : 'Save'}
              </PendingButton>
              <button type="button" className={styles.action} onClick={onCancel}>
                Cancel
              </button>
            </div>
          </td>
        )}
      </tr>

      <tr className={styles.editingAux} onKeyDown={onKeyDown}>
        <td colSpan={visible.size}>
          <div className={styles.auxRow}>
            <label className={styles.memoField}>
              <span className={styles.memoLabel}>{row.journalId ? 'Note (shared with its Playbook leg)' : 'Memo'}</span>
              <input
                type="text"
                className={styles.memoInput}
                value={draft.memo}
                onChange={set('memo')}
                placeholder="Rationale, thesis, mistake…"
              />
            </label>

            {market ? (
              <span className={styles.memoField}>
                <span className={styles.memoLabel}>Time</span>
                <ExecutionTimeInput
                  tradeDate={draft.tradeDate}
                  market={market}
                  value={time}
                  label={`${row.side} ${row.symbol}`}
                  onChange={setTime}
                />
              </span>
            ) : null}

            {row.assetClass === 'FUND' ? (
              <span className={styles.note}>
                Price is 基準価額 per 10,000 口, as Rakuten shows it.
              </span>
            ) : null}

            {Object.keys(errors).length > 0 ? (
              <ul className={styles.errorList} role="alert">
                {Object.entries(errors).map(([field, message]) => (
                  <li key={field}>{field === '_' ? message : `${field}: ${message}`}</li>
                ))}
              </ul>
            ) : (
              <span className={styles.note}>Enter saves · Escape cancels</span>
            )}
          </div>
        </td>
      </tr>
    </>
  )
}
