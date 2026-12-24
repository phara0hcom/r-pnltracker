import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import styles from './settings.module.scss'
import { ExitSettingsForm } from '~/components/exits/ExitSettingsForm'
import { toFieldErrors } from '~/components/exits/fieldErrors'
import { EXIT_SETTINGS_ANCHOR } from '~/components/exits/settingsAnchor'
import { WebhookWarning } from '~/components/exits/WebhookWarning'
import { ASSET_LABEL } from '~/components/format'
import { InstrumentLink } from '~/components/InstrumentLink'
import { Empty, PageHeader, Section, Table } from '~/components/screen'
import { ConfirmButton } from '~/components/ui/ConfirmButton'
import { PendingButton } from '~/components/ui/Spinner'
import { cx } from '~/lib/cx'
import type { ProviderState } from '~/lib/prices/providers'
import { getFrameworkSettings } from '~/server/exit'
import {
  checkProviders,
  listPrices,
  refreshPrices,
  setManualPrice,
  type PriceEntry,
} from '~/server/prices'

export const Route = createFileRoute('/_authed/settings')({
  component: Settings,
  loader: () => getFrameworkSettings(),
})

const STATE_LABEL: Record<ProviderState, string> = {
  OK: 'Working',
  NO_KEY: 'No API key',
  BAD_KEY: 'Key rejected',
  RATE_LIMITED: 'Quota exhausted',
  UNREACHABLE: 'Unreachable',
}

/**
 * A fund price typed below this is almost certainly per single 口, the unit
 * this screen used to take: a 基準価額 starts at ¥10,000 and is rarely under
 * ¥1,000. Warned about rather than refused, so an outlier can still be entered.
 */
const FUND_PRICE_FLOOR = 100

const isFund = (entry: PriceEntry) => entry.assetClass === 'FUND'

/** As quoted, a fund's per 10,000 口 — the server sends it in that unit. */
function priceText(entry: PriceEntry, price: string): string {
  const figure =
    entry.currency === 'USD'
      ? `$${Number(price).toFixed(2)}`
      : `¥${Number(price).toLocaleString('en-US')}`
  return isFund(entry) ? `${figure}/万口` : figure
}

function Settings() {
  const initial = Route.useLoaderData()
  const queryClient = useQueryClient()
  const { data: framework } = useQuery({
    queryKey: ['exit-settings'],
    queryFn: () => getFrameworkSettings(),
    initialData: initial,
  })
  const [drafts, setDrafts] = useState<Record<string, string>>({})

  const { data: prices = [], isPending } = useQuery({
    queryKey: ['prices'],
    queryFn: () => listPrices(),
  })

  const refresh = useMutation({
    mutationFn: () => refreshPrices(),
    // On failure too: prices are written one by one, so some may have landed.
    onSettled: () => {
      void queryClient.invalidateQueries()
    },
  })

  const check = useMutation({
    mutationFn: () => checkProviders(),
  })

  const save = useMutation({
    // `via` only says which button to spin: Save with an empty box clears too.
    mutationFn: ({ symbol, price }: { symbol: string; price: string | null; via?: 'clear' }) =>
      setManualPrice({ data: { symbol, price } }),
    onSuccess: (_result, { symbol }) => {
      // The box goes back to showing what is stored.
      setDrafts(({ [symbol]: _saved, ...rest }) => rest)
      void queryClient.invalidateQueries()
    },
  })

  /** The symbol whose price is being written; every row's buttons wait for it. */
  const saving = save.isPending ? save.variables.symbol : undefined

  const unpriced = prices.filter((entry) => entry.price == null && entry.manualOverride == null)

  return (
    <>
      <PageHeader
        title="Settings"
        meta="Prices update when you refresh them here, or when a TradingView bar arrives — never on their own."
      >
        <PendingButton
          className={styles.primary}
          pending={refresh.isPending}
          onClick={() => {
            refresh.mutate()
          }}
        >
          {refresh.isPending ? 'Refreshing…' : 'Refresh prices'}
        </PendingButton>
      </PageHeader>

      {refresh.isError ? (
        <p className={styles.status} role="alert">
          The refresh did not finish. Prices it had already fetched are kept — try again for the rest.
        </p>
      ) : null}
      {refresh.data ? (
        <p className={styles.status}>
          Tried {refresh.data.attempted} · updated {refresh.data.updated} · failed{' '}
          {refresh.data.failed}
          {refresh.data.noSource > 0 ? (
            <span title="Funds are named, not coded, in every Rakuten export, and no free source publishes 基準価額 by name. These are skipped rather than attempted — not a failure.">
              {' · '}
              {refresh.data.noSource} with no source
            </span>
          ) : null}
          {refresh.data.fxUpdated ? ' · USD/JPY updated' : ''}
        </p>
      ) : null}

      <Section
        title="Prices"
        description="Finnhub covers US equities on the free tier. JP equities use a best-effort source that often fails, and funds have none — so those need a manual price."
      >
        {isPending ? (
          <Empty>Loading…</Empty>
        ) : prices.length === 0 ? (
          <Empty>No open positions to price.</Empty>
        ) : (
          <Table>
            <thead>
              <tr>
                <th scope="col">Instrument</th>
                <th scope="col">Class</th>
                <th scope="col" data-numeric>Current</th>
                <th scope="col">Source</th>
                <th scope="col">As of</th>
                <th scope="col">Manual override</th>
              </tr>
            </thead>
            <tbody>
              {prices.map((entry, index) => {
                const draft = drafts[entry.symbol] ?? entry.manualOverride ?? ''
                const looksPerKuchi =
                  isFund(entry) && draft.trim() !== '' && Number(draft) > 0 && Number(draft) < FUND_PRICE_FLOOR
                const hintId = `price-hint-${String(index)}`
                return (
                  <tr key={entry.symbol}>
                    <td>
                      <InstrumentLink symbol={entry.symbol} name={entry.name} assetClass={entry.assetClass} />
                    </td>
                    <td>{ASSET_LABEL[entry.assetClass] ?? entry.assetClass}</td>
                    <td data-numeric>{entry.price == null ? '—' : priceText(entry, entry.price)}</td>
                    <td>
                      {entry.source ? (
                        <span className={cx(styles.tag, entry.source === 'MANUAL' && styles.tagManual)}>
                          {entry.source}
                        </span>
                      ) : (
                        <span className={styles.tagMissing}>none</span>
                      )}
                    </td>
                    <td className={styles.dim}>
                      {entry.asOf ? new Date(entry.asOf).toLocaleDateString() : '—'}
                    </td>
                    <td>
                      <div className={styles.overrideCell}>
                        <span className={styles.inputWrap}>
                          <input
                            inputMode="decimal"
                            className={styles.input}
                            value={draft}
                            placeholder={isFund(entry) ? '基準価額' : entry.needsManual ? 'set price' : 'auto'}
                            onChange={(event) => {
                              setDrafts((previous) => ({ ...previous, [entry.symbol]: event.target.value }))
                            }}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' && saving === undefined) {
                                save.mutate({ symbol: entry.symbol, price: draft || null })
                              }
                            }}
                            aria-label={
                              isFund(entry)
                                ? `Manual price for ${entry.symbol}, per 10,000 口`
                                : `Manual price for ${entry.symbol}`
                            }
                            aria-describedby={looksPerKuchi ? hintId : undefined}
                          />
                          {isFund(entry) ? (
                            <span className={styles.unit} aria-hidden="true">
                              /万口
                            </span>
                          ) : null}
                        </span>
                        <PendingButton
                          className={styles.small}
                          pending={saving === entry.symbol && save.variables?.via !== 'clear'}
                          disabled={saving !== undefined}
                          onClick={() => {
                            save.mutate({ symbol: entry.symbol, price: draft || null })
                          }}
                        >
                          Save
                        </PendingButton>
                        {entry.manualOverride ? (
                          <ConfirmButton
                            confirmLabel="Clear?"
                            pending={saving === entry.symbol && save.variables?.via === 'clear'}
                            disabled={saving !== undefined}
                            onConfirm={() => {
                              save.mutate({ symbol: entry.symbol, price: null, via: 'clear' })
                            }}
                          >
                            Clear
                          </ConfirmButton>
                        ) : null}
                      </div>
                      {save.isError && save.variables.symbol === entry.symbol ? (
                        <p className={styles.unitHint} role="alert">
                          Not saved: {Object.values(toFieldErrors(save.error)).join(' ')}
                        </p>
                      ) : null}
                      {looksPerKuchi ? (
                        <p id={hintId} className={styles.unitHint}>
                          That reads as a price per 口. Enter the 基準価額 per 10,000 口, as Rakuten
                          shows it.
                        </p>
                      ) : null}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </Table>
        )}

        {unpriced.length > 0 ? (
          <p className={styles.note}>
            {unpriced.length} holding{unpriced.length === 1 ? ' has' : 's have'} no price at all, so
            they show no market value or unrealized P&L anywhere in the app. Entering a manual price
            fixes that — a manual value always wins over a fetched one.
          </p>
        ) : null}
      </Section>

      <Section
        title="Data sources"
        description="Check tests each source live. Nothing here is cached — it reflects the state right now."
      >
        <div className={styles.checkBar}>
          <PendingButton
            className={styles.small}
            pending={check.isPending}
            onClick={() => {
              check.mutate()
            }}
          >
            {check.isPending ? 'Checking…' : 'Check connections'}
          </PendingButton>
          {check.isError ? (
            <span className={styles.tagMissing}>Check failed to run.</span>
          ) : null}
        </div>

        {check.data ? (
          <ul className={styles.checks}>
            {check.data.map((check) => (
              <li key={check.provider} className={styles.checkRow}>
                <span className={cx(styles.dot, styles[`dot${check.state}`])} aria-hidden="true" />
                <strong className={styles.checkName}>{check.provider}</strong>
                <span className={styles.checkState}>{STATE_LABEL[check.state]}</span>
                <span className={styles.checkDetail}>{check.detail}</span>
              </li>
            ))}
          </ul>
        ) : null}

        <div className={styles.info}>
          <dl>
            <dt>US equities</dt>
            <dd>Finnhub free tier — 60 calls/minute, US only.</dd>
            <dt>JP equities</dt>
            <dd>Best-effort; blocked frequently. Manual entry is the reliable path.</dd>
            <dt>Funds</dt>
            <dd>
              No free source for 基準価額. Manual entry only, per 10,000 口 as Rakuten shows it.
            </dd>
            <dt>USD/JPY</dt>
            <dd>open.er-api.com — free, no key, updated daily.</dd>
            <dt>US dividends</dt>
            <dd>
              Not in the trade-history or 取引残高報告書 exports. Rakuten publishes them in a
              separate 外国株式配当金計算書.
            </dd>
          </dl>
        </div>
      </Section>

      <Section
        id={EXIT_SETTINGS_ANCHOR}
        title="Exit framework"
        description="The stop and Target 1 multiples are frozen into each plan when it is created, so changing them affects new plans only. Trail width, time stop and staleness are path-dependent and apply everywhere on the next read."
      >
        {framework.webhookConfigured ? null : <WebhookWarning />}
        <ExitSettingsForm
          settings={framework.settings}
          // Everything, not a named list: a plan's levels and the Open position
          // prefill on every Playbook screen are read through these.
          onSaved={() => {
            void queryClient.invalidateQueries()
          }}
        />
      </Section>
    </>
  )
}
