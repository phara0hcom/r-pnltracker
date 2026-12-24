/**
 * The schema's checks against a real Postgres.
 *
 * Whether a check refuses a row is a claim about the server, and so is the easy
 * mistake: a null must pass, because an unscored day is not a score of zero.
 *
 * Not part of `npm test` — see `vitest.config.ts`. Run with `npm run test:db`.
 */
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { containerAvailable, startPostgres, stopPostgres, TEST_USER } from '~/test/postgres'

let sql: Pool | undefined

beforeAll(async () => {
  sql = await startPostgres()
  await sql?.query(
    `insert into instruments (id, symbol, name, asset_class, currency)
     values ('i-1', '7203', 'トヨタ自動車', 'JP_EQUITY', 'JPY')`,
  )
})

afterAll(stopPostgres)

type Row = Record<string, string | number | null>

let next = 0

/** Inserts one row: a valid one with `overrides` applied. */
async function insert(table: string, valid: Row, overrides: Row = {}) {
  const id = `row-${String(next++)}`
  const row: Row = { id, ...valid, ...overrides }
  if (table === 'trades') row.source_row_hash = id
  const columns = Object.keys(row)
  const slots = columns.map((_, at) => '$' + String(at + 1))
  await sql!.query(
    `insert into ${table} (${columns.join(', ')}) values (${slots.join(', ')})`,
    Object.values(row),
  )
}

const TRADE: Row = {
  user_id: TEST_USER,
  instrument_id: 'i-1',
  trade_date: '2026-09-01',
  settle_date: '2026-09-03',
  account_type: 'SPECIFIC',
  side: 'BUY',
  quantity: '100',
  unit_price: '2800',
  currency: 'JPY',
  gross_amount: '280000',
  net_amount: '280000',
  net_amount_jpy: '280000',
  source_file: 'test',
}

const POSITION: Row = {
  user_id: TEST_USER,
  instrument_id: 'i-1',
  kind: 'REAL',
  account_type: 'SPECIFIC',
  entry_date: '2026-09-01',
}

describe.skipIf(!containerAvailable)('schema checks', () => {
  it('accepts valid rows, with optional values left empty', async () => {
    await insert('trades', TRADE)
    await insert('trades', TRADE, { unit_price: '0', motivation: 5 })
    await insert('trades', TRADE, { currency: 'USD', fx_rate: '155.34' })
    await insert('notes', { user_id: TEST_USER, date: '2026-09-01' })
    await insert('journal_entries', POSITION)
    await insert('journal_entries', POSITION, { kind: 'PAPER', account_type: null })
    const { rows } = await sql!.query<{ count: string }>('select count(*) from trades')
    expect(rows[0]?.count).toBe('3')
  })

  it.each<[string, Row]>([
    ['trades_quantity_positive', { quantity: '0' }],
    ['trades_unit_price_not_negative', { unit_price: '-1' }],
    ['trades_fx_rate_valid', { currency: 'USD', fx_rate: '0' }],
    ['trades_fx_rate_valid', { fx_rate: '155.34' }],
    ['trades_settle_not_before_trade', { settle_date: '2026-08-31' }],
    ['trades_motivation_range', { motivation: 6 }],
  ])('refuses a trade: %s %o', async (constraint, overrides) => {
    await expect(insert('trades', TRADE, overrides)).rejects.toMatchObject({ constraint })
  })

  it('refuses a mood off the scale', async () => {
    const note = { user_id: TEST_USER, date: '2026-09-02', mood: 0 }
    await expect(insert('notes', note)).rejects.toMatchObject({ constraint: 'notes_mood_range' })
  })

  it.each<[string, Row]>([
    ['journal_entries_account_matches_kind', { account_type: null }],
    ['journal_entries_account_matches_kind', { kind: 'PAPER' }],
    ['journal_entries_risk_rating_range', { risk_rating_override: 11 }],
  ])('refuses a position: %s %o', async (constraint, overrides) => {
    await expect(insert('journal_entries', POSITION, overrides)).rejects.toMatchObject({ constraint })
  })
})
