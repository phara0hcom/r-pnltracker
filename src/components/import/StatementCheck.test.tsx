import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { StatementCheck } from './StatementCheck'
import type { StatementCheckRow } from '~/server/importFiles'

const server = vi.hoisted(() => ({ checkSavedStatements: vi.fn<() => Promise<StatementCheckRow[]>>() }))
vi.mock('~/server/importFiles', () => server)

const matching = (asOf: string): StatementCheckRow => ({ asOf, mismatches: [], unread: [] })

function show(...checks: StatementCheckRow[]) {
  server.checkSavedStatements.mockResolvedValue(checks)
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <StatementCheck />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  server.checkSavedStatements.mockReset()
})

describe('StatementCheck', () => {
  it('shows nothing when no statement is saved', async () => {
    const { container } = show()
    await waitFor(() => {
      expect(server.checkSavedStatements).toHaveBeenCalled()
    })
    expect(container.textContent).toBe('')
  })

  it('says every statement matches, with no table', async () => {
    show(matching('2026-11-30'), matching('2026-10-31'))
    expect(await screen.findByText('2 of 2 statements match your trades.')).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('lists a difference with both figures, under its month and account', async () => {
    show(matching('2026-11-30'), {
      asOf: '2026-10-31',
      mismatches: [{ name: '楽天米ドルMMF', accountType: 'SPECIFIC', statement: '0', app: '907316' }],
      unread: [],
    })
    expect(await screen.findByText('1 of 2 statements matches your trades.')).toBeTruthy()
    const [, row] = within(screen.getByRole('table')).getAllByRole('row')
    expect(within(row!).getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
      '2026-10-31',
      '楽天米ドルMMF',
      '特定',
      '0',
      '907,316',
    ])
  })

  it('does not count a statement it could not fully read as matching', async () => {
    show({ asOf: '2026-11-30', mismatches: [], unread: ['holding in an unknown account (信用)'] })
    expect(await screen.findByText('0 of 1 statement match your trades.')).toBeTruthy()
    expect(screen.getByText('2026-11-30: holding in an unknown account (信用)')).toBeTruthy()
  })
})
