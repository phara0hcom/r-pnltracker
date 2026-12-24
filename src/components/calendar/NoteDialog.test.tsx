import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NoteDialog, type NotePayload } from './NoteDialog'
import type { CalendarDay } from '~/server/screens'

const { saveTradeJournal } = vi.hoisted(() => ({ saveTradeJournal: vi.fn(() => Promise.resolve({ ok: true })) }))
vi.mock('~/server/notes', () => ({ saveTradeJournal }))
vi.mock('~/server/trades', () => ({ reorderDay: vi.fn() }))
vi.mock('~/server/screens', () => ({}))
vi.mock('~/components/InstrumentLink', () => ({ InstrumentLink: ({ symbol }: { symbol: string }) => <span>{symbol}</span> }))
vi.mock('~/components/ui/useIsMobile', () => ({ useIsMobile: () => false }))
vi.mock('~/components/ui/useDialogHistory', () => ({ useDialogHistory: vi.fn() }))

const day = {
  date: '2026-11-13',
  realizedJpy: null,
  markets: null,
  tradeCount: 1,
  paidJpy: '1000',
  receivedJpy: '0',
  ordered: false,
  orderContradictsTimes: false,
  note: null,
  trades: [
    {
      id: 't1',
      symbol: '8411',
      name: 'みずほ',
      assetClass: 'JP_EQUITY',
      accountType: 'SPECIFIC',
      side: 'BUY',
      quantity: '10',
      unitPrice: '100',
      currency: 'JPY',
      amountJpy: '1000',
      realizedJpy: null,
      realizedUsd: null,
      memo: null,
      motivation: null,
      executedAt: null,
      journalId: null,
    },
  ],
} as unknown as CalendarDay

function open(unsaved: NotePayload | null = null) {
  const calls = { onSave: vi.fn(), onClose: vi.fn(), onDelete: vi.fn() }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NoteDialog day={day} unsaved={unsaved} scope="ALL" {...calls} />
    </QueryClientProvider>,
  )
  return calls
}

beforeEach(() => {
  saveTradeJournal.mockClear()
})

describe('NoteDialog', () => {
  it('saves a trade note still being typed when the day is saved', async () => {
    open()
    fireEvent.click(screen.getByRole('button', { name: /Add a note for buy 8411/ }))
    fireEvent.change(screen.getByPlaceholderText(/Why this trade/), { target: { value: 'Breakout' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save entry' }))

    await vi.waitFor(() => {
      expect(saveTradeJournal).toHaveBeenCalledWith({ data: { tradeId: 't1', memo: 'Breakout', motivation: null } })
    })
  })

  it('writes no entry for a day with nothing filled in', () => {
    const { onSave, onClose } = open()
    fireEvent.click(screen.getByRole('button', { name: 'Save entry' }))
    expect(onSave).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })

  it('opens with what was typed when saving it failed', () => {
    open({ date: day.date, title: 'Chased it', body: 'Again' })
    expect(screen.getByDisplayValue('Chased it')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toMatch(/could not be saved/)
  })
})
