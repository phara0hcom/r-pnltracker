/**
 * What the Import page says a statement added, before and after importing it.
 *
 * Lives here, not beside the route: the router's file generator treats every
 * file under `src/routes` as a route.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { Route } from '~/routes/_authed/import'
import type { CommitResult, PreviewResult } from '~/server/uploads'

const uploads = vi.hoisted(() => ({ previewFiles: vi.fn(), commitFiles: vi.fn() }))
vi.mock('~/server/uploads', () => uploads)
vi.mock('~/components/import/SavedFiles', () => ({ SavedFiles: () => null }))
vi.mock('~/components/import/StatementCheck', () => ({ StatementCheck: () => null }))
vi.mock('~/components/import/ExportGuide', () => ({ ExportGuide: () => null }))

const FILENAME = '20260731_torizan.csv'

beforeAll(() => {
  // `PageHeader` watches its title scroll under the bar.
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe = () => undefined
      disconnect = () => undefined
    },
  )
})
afterAll(() => {
  vi.unstubAllGlobals()
})

/** The file's row, by column heading. */
async function shownRow(): Promise<Record<string, string | null>> {
  const table = await screen.findByRole('table')
  const cells = within(within(table).getByText(FILENAME).closest('tr')!).getAllByRole('cell')
  const headings = within(table).getAllByRole('columnheader')
  return Object.fromEntries(headings.map((heading, index) => [heading.textContent, cells[index]!.textContent]))
}

it('shows a statement’s holdings and cash, as previewed and as imported', async () => {
  uploads.previewFiles.mockResolvedValue({
    files: [
      {
        filename: FILENAME,
        format: 'TORIZAN',
        summary: '',
        newTrades: 0,
        newDividends: 0,
        restated: 0,
        duplicates: 0,
        snapshots: 7,
        cash: 3,
        fileIsNew: true,
        errors: [],
      },
    ],
    days: [],
    trades: [],
  } satisfies PreviewResult)
  uploads.commitFiles.mockResolvedValue({
    files: [
      {
        filename: FILENAME,
        tradesInserted: 0,
        restated: 0,
        dividendsInserted: 0,
        snapshotsInserted: 6,
        cashInserted: 2,
        duplicatesSkipped: 0,
        errors: 0,
      },
    ],
    failed: null,
    orderProblems: [],
    positionsToLink: 0,
  } satisfies CommitResult)

  const root = createRootRoute()
  root.addChildren([
    Route.update({ id: '/_authed/import', path: '/import', getParentRoute: () => root } as never),
  ])
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/import'] }) })
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )

  const user = userEvent.setup()
  await user.upload(await screen.findByLabelText('Choose files'), new File(['x'], FILENAME, { type: 'text/csv' }))
  await user.click(screen.getByRole('button', { name: /^Upload/ }))
  expect(await shownRow()).toMatchObject({ Holdings: '7', Cash: '3' })

  await user.click(screen.getByRole('button', { name: 'Import 10' }))
  await screen.findByRole('columnheader', { name: 'Skipped' })
  expect(await shownRow()).toMatchObject({ Holdings: '6', Cash: '2' })
})
