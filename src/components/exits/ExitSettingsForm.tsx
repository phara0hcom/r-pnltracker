/**
 * The framework's tunables.
 *
 * Every one of these is a judgement the framework deliberately leaves open —
 * target 1.5–2.0 R, partial 33–50%, time stop 10–15 sessions — so none of them
 * is hardcoded. The hints carry the framework's own suggested ranges rather than
 * the input's hard limits, which are wider: the point is to say what is sensible,
 * not to prevent experimenting outside it.
 *
 * Saving re-evaluates every open position, because the levels are derived on
 * read rather than stored. What a change here cannot do is move a stop that is
 * already locked: each plan stores the stop and target multiples it was created
 * with, so those two fields apply to the next plan and never to one already
 * open. The rest — trail width, time stop, staleness — are path-dependent by
 * design and do take effect immediately, everywhere.
 */
import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import styles from './ExitSettingsForm.module.scss'
import { toFieldErrors } from './fieldErrors'
import { FormField } from '~/components/trades/FormField'
import { PendingButton } from '~/components/ui/Spinner'
import { cx } from '~/lib/cx'
import { TRAILING_METHODS, type TrailingMethod } from '~/lib/exit/types'
import { reportError } from '~/lib/observability/report'
import { saveExitSettings, type ExitSettingsView } from '~/server/exit'

const METHOD_LABEL: Record<TrailingMethod, string> = {
  ATR: 'ATR chandelier (highest close − k×ATR)',
  SMA10: 'SMA 10, while rising',
  SMA20: 'SMA 20, while rising',
}

export function ExitSettingsForm({
  settings,
  onSaved,
}: {
  settings: ExitSettingsView
  onSaved: () => void
}) {
  const [form, setForm] = useState<ExitSettingsView>(settings)
  const [errors, setErrors] = useState<Record<string, string>>({})

  // Re-seed when the loader returns different values (another tab, a refetch).
  const [previous, setPrevious] = useState(settings)
  if (previous !== settings) {
    setPrevious(settings)
    setForm(settings)
  }

  const save = useMutation({
    mutationFn: () =>
      saveExitSettings({
        data: {
          targetMultiple: form.targetMultiple,
          partialExitFraction: form.partialExitFraction,
          initialStopAtrMultiple: form.initialStopAtrMultiple,
          trailingAtrMultiple: form.trailingAtrMultiple,
          timeStopDays: form.timeStopDays,
          trailingMethod: form.trailingMethod,
          staleTradingDays: form.staleTradingDays,
          accountEquity: form.accountEquity?.trim() ? form.accountEquity.trim() : null,
        },
      }),
    onSuccess: () => {
      setErrors({})
      onSaved()
    },
    onError: (error: unknown) => {
      reportError(error, { mutation: 'saveExitSettings' })
      setErrors(toFieldErrors(error))
    },
  })

  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault()
        save.mutate()
      }}
    >
      <div className={styles.grid}>
        <FormField
          label="Target 1 multiple"
          error={errors.targetMultiple}
          hint="1.5–2.0 × R · new plans only"
        >
          <input
            className={styles.input}
            inputMode="decimal"
            value={form.targetMultiple}
            onChange={(event) => { setForm({ ...form, targetMultiple: event.target.value }) }}
          />
        </FormField>

        <FormField
          label="Partial exit fraction"
          error={errors.partialExitFraction}
          hint="0.33–0.50 of entry size"
        >
          <input
            className={styles.input}
            inputMode="decimal"
            value={form.partialExitFraction}
            onChange={(event) => { setForm({ ...form, partialExitFraction: event.target.value }) }}
          />
        </FormField>

        <FormField
          label="Initial stop ATR ×"
          error={errors.initialStopAtrMultiple}
          hint="Applies to new plans only"
        >
          <input
            className={styles.input}
            inputMode="decimal"
            value={form.initialStopAtrMultiple}
            onChange={(event) => { setForm({ ...form, initialStopAtrMultiple: event.target.value }) }}
          />
        </FormField>

        <FormField label="Trailing ATR ×" error={errors.trailingAtrMultiple} hint="3 is standard">
          <input
            className={styles.input}
            inputMode="decimal"
            value={form.trailingAtrMultiple}
            onChange={(event) => { setForm({ ...form, trailingAtrMultiple: event.target.value }) }}
          />
        </FormField>

        <FormField label="Time stop (sessions)" error={errors.timeStopDays} hint="10–15">
          <input
            className={styles.input}
            inputMode="numeric"
            value={String(form.timeStopDays)}
            onChange={(event) => {
              setForm({ ...form, timeStopDays: Number(event.target.value) || 0 })
            }}
          />
        </FormField>

        <FormField
          label="Stale after (sessions)"
          error={errors.staleTradingDays}
          hint="Missed payloads before warning"
        >
          <input
            className={styles.input}
            inputMode="numeric"
            value={String(form.staleTradingDays)}
            onChange={(event) => {
              setForm({ ...form, staleTradingDays: Number(event.target.value) || 0 })
            }}
          />
        </FormField>

        <FormField
          label="Default trailing method"
          error={errors.trailingMethod}
          hint="Overridable per plan"
        >
          <select
            className={styles.input}
            value={form.trailingMethod}
            onChange={(event) => {
              setForm({ ...form, trailingMethod: event.target.value as TrailingMethod })
            }}
          >
            {TRAILING_METHODS.map((method) => (
              <option key={method} value={method}>
                {METHOD_LABEL[method]}
              </option>
            ))}
          </select>
        </FormField>

        <FormField label="Account size (¥)" error={errors.accountEquity} hint="Prefills a new position's risk %">
          <input
            className={styles.input}
            inputMode="decimal"
            value={form.accountEquity ?? ''}
            onChange={(event) => { setForm({ ...form, accountEquity: event.target.value }) }}
          />
        </FormField>
      </div>

      {errors.form ? (
        <p className={styles.formError} role="alert">
          {errors.form}
        </p>
      ) : null}

      <div className={styles.actions}>
        {save.isSuccess && form === settings ? <span className={styles.saved}>Saved</span> : null}
        <PendingButton
          type="submit"
          className={cx(styles.primary, save.isPending && styles.busy)}
          pending={save.isPending}
        >
          {save.isPending ? 'Saving…' : 'Save settings'}
        </PendingButton>
      </div>
    </form>
  )
}
