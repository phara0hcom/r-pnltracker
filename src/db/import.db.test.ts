/**
 * Import restatement against a real Postgres.
 *
 * The planning half is pure and is tested in `lib/import/plan.test.ts`. What
 * needs a server is the commit: a restatement rewrites `source_row_hash` on a
 * row that the unique index `(user_id, source_row_hash)` already covers, and
 * whether that lands — or trips the index, or silently matches nothing — is a
 * claim about Postgres. So is the thing the fix is actually for: that after
 * both exports have been imported the stored history holds *one* sell, and the
 * engine reading it back no longer warns `close with no open position`.
 *
 * Not part of `npm test` — see `vitest.config.ts`. Run with `npm run test:db`,
 * and it skips itself when no container runtime is present.
 */
import iconv from 'iconv-lite'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { runEngine } from '../lib/pnl/engine'
import type * as DividendRates from './dividendRates.service'
import type * as ImportService from './import.service'
import type * as ImportFiles from './importFiles.service'
import type * as StatementCheck from './statementCheck.service'
import type * as TradesService from './trades.service'
import {
  containerAvailable,
  startPostgres,
  stopPostgres,
  TEST_USER,
} from '~/test/postgres'

const fetchUsdTtb = vi.hoisted(() => vi.fn<(date: string) => Promise<string | null>>())
vi.mock('~/lib/prices/providers', () => ({ fetchUsdTtb }))

let sql: Pool | undefined
let dividendRates: typeof DividendRates | undefined
let imports: typeof ImportService | undefined
let files: typeof ImportFiles | undefined
let statementCheck: typeof StatementCheck | undefined
let tradesService: typeof TradesService | undefined

const USER = TEST_USER

beforeAll(async () => {
  sql = await startPostgres()
  if (!sql) return

  // Imported here, not at module scope: `db/index.ts` binds its pool to
  // DATABASE_URL on first load, which `startPostgres` has only just set.
  dividendRates = await import('./dividendRates.service')
  imports = await import('./import.service')
  files = await import('./importFiles.service')
  statementCheck = await import('./statementCheck.service')
  tradesService = await import('./trades.service')
})

afterAll(stopPostgres)

beforeEach(async () => {
  if (!containerAvailable) return
  await sql!.query('delete from journal_entries')
  await sql!.query('delete from trades')
  await sql!.query('delete from dividends')
  await sql!.query('delete from import_batches')
  await sql!.query('delete from import_files')
  await sql!.query('delete from position_snapshots')
  await sql!.query('delete from cash_movements')
  await sql!.query('delete from instruments')
})

const US_HEADER =
  '約定日,受渡日,ティッカー,銘柄名,口座,取引区分,売買区分,信用区分,弁済期限,決済通貨,' +
  '数量［株］,単価［USドル］,約定代金［USドル］,為替レート,手数料［USドル］,税金［USドル］,' +
  '受渡金額［USドル］,受渡金額［円］'

/** The production CAG rows, Shift-JIS encoded exactly as Rakuten writes them. */
const exportBytes = (rows: string[]): Uint8Array =>
  Uint8Array.from(iconv.encode([US_HEADER, ...rows].join('\r\n'), 'Shift_JIS'))

const buy = (tradeDate: string, settleDate: string, qty: string, price: string, jpy: string) =>
  `"${tradeDate}","${settleDate}","CAG","CONAGRA BRANDS","特定","現物","買付","-","-","円",` +
  `"${qty}","${price}","1,506.00","160.860","6.77","0.67","-","${jpy}"`

/** Only 約定日 and 為替レート differ between the two exports of this sell. */
const sell = (tradeDate: string, fxRate: string) =>
  `"${tradeDate}","2026/9/8","CAG","CONAGRA BRANDS","特定","現物","売付","-","-","ＵＳドル",` +
  `"250","15.8900","3,972.50","${fxRate}","17.96","1.78","3,952.76","-"`

const BUYS = [
  buy('2026/7/31', '2026/8/4', '100', '15.0600', '243,452.00'),
  buy('2026/7/31', '2026/8/4', '100', '15.0400', '243,128.00'),
  buy('2026/8/5', '2026/8/7', '50', '14.9150', '118,328.00'),
]
const BEFORE = 'tradehistory(US)_20260904.csv'
const AFTER = 'tradehistory(US)_20260910.csv'

const beforeSettlement = () => exportBytes([...BUYS, sell('2026/9/3', '155.340')])
const afterSettlement = () => exportBytes([...BUYS, sell('2026/9/4', '155.640')])

/** Live sells by default; `withDeleted` includes tombstones. */
async function storedSells({ withDeleted = false } = {}) {
  const { rows } = await sql!.query<{
    id: string
    trade_date: string
    net_amount_jpy: string
    source_row_hash: string
    source_file: string
    deleted_at: Date | null
  }>(
    `select id, to_char(trade_date, 'YYYY-MM-DD') as trade_date, net_amount_jpy,
            source_row_hash, source_file, deleted_at
       from trades
      where side = 'SELL' ${withDeleted ? '' : 'and deleted_at is null'}
      order by trade_date`,
  )
  return rows
}

describe.skipIf(!containerAvailable)('a fill the broker re-dated after settlement', () => {
  it('updates the stored sell in place instead of storing a second one', async () => {
    await imports!.commitImport(USER, BEFORE, beforeSettlement())
    const [original] = await storedSells()
    expect(original!.trade_date).toBe('2026-09-03')

    const result = await imports!.commitImport(USER, AFTER, afterSettlement())
    expect(result.tradesInserted).toBe(0)
    expect(result.tradesRestated).toBe(1)

    const sells = await storedSells()
    expect(sells).toHaveLength(1)
    // Same row — so its memo, journal and any open URL survive the correction.
    expect(sells[0]!.id).toBe(original!.id)
    expect(sells[0]!.trade_date).toBe('2026-09-04')
    expect(sells[0]!.source_file).toBe(AFTER)
    // The settlement FX rate, not the provisional one: ¥614,022 → ¥615,208.
    expect(sells[0]!.net_amount_jpy).toBe('615208.00000000')
    // The hash moved with it, past the unique index it shares with every other
    // row — which is the half of this that only a real server can answer.
    expect(sells[0]!.source_row_hash).not.toBe(original!.source_row_hash)
  })

  it('leaves the engine with one sell and no warning', async () => {
    // The symptom the Sentry issue reported: the duplicate sell met an empty
    // pool, because the first copy had already consumed all 250 shares.
    await imports!.commitImport(USER, BEFORE, beforeSettlement())
    await imports!.commitImport(USER, AFTER, afterSettlement())

    const records = await tradesService!.listTrades(USER)
    const engine = runEngine(records.map((row) => row.trade))
    expect(engine.warnings).toEqual([])
    expect(engine.realized).toHaveLength(1)
    expect(engine.positions).toEqual([])
    // Realized on the settled proceeds, not the ones derived pre-settlement.
    expect(engine.realized[0]!.proceedsJpy.toFixed()).toBe('615208')
  })

  it('is idempotent — the settled export can be re-imported freely', async () => {
    await imports!.commitImport(USER, BEFORE, beforeSettlement())
    await imports!.commitImport(USER, AFTER, afterSettlement())

    const again = await imports!.commitImport(USER, AFTER, afterSettlement())
    expect(again.tradesInserted).toBe(0)
    expect(again.tradesRestated).toBe(0)
    expect(await storedSells()).toHaveLength(1)
  })

  it('does not revert when the older export is uploaded again afterwards', async () => {
    await imports!.commitImport(USER, BEFORE, beforeSettlement())
    await imports!.commitImport(USER, AFTER, afterSettlement())

    const stale = await imports!.commitImport(USER, BEFORE, beforeSettlement())
    expect(stale.tradesInserted).toBe(0)
    expect(stale.tradesRestated).toBe(0)

    const sells = await storedSells()
    expect(sells).toHaveLength(1)
    expect(sells[0]!.trade_date).toBe('2026-09-04')
    expect(sells[0]!.net_amount_jpy).toBe('615208.00000000')
  })

  it('never overwrites a hand-corrected row', async () => {
    await imports!.commitImport(USER, BEFORE, beforeSettlement())
    const [original] = await storedSells()
    await sql!.query('update trades set is_edited = true where id = $1', [original!.id])

    const result = await imports!.commitImport(USER, AFTER, afterSettlement())
    expect(result.tradesInserted).toBe(0)
    expect(result.tradesRestated).toBe(0)

    const sells = await storedSells()
    expect(sells).toHaveLength(1)
    expect(sells[0]!.trade_date).toBe('2026-09-03')
  })
})

/**
 * A fill that was deleted, then came back re-dated.
 *
 * Soft delete exists because a hard one lets the next import resurrect the row:
 * dedupe matches on `sourceRowHash`, and a hash that is no longer in the table
 * matches nothing. A restatement is the case that reaches past that guard on
 * its own — the fill returns under a *different* hash, so the tombstone cannot
 * recognise it however carefully it was kept.
 *
 * Which is why the restatement pass considers tombstoned rows at all, and why
 * the update leaves `deleted_at` alone: the deleted fill absorbs its own
 * restatement and stays deleted, instead of reappearing beside itself as a live
 * sell. That is the whole of the guarantee, and none of it is visible without a
 * database, so it is checked here.
 */
describe.skipIf(!containerAvailable)('a re-dated fill that was deleted', () => {
  /** Import the pre-settlement export, then delete the sell it brought in. */
  async function importThenDeleteTheSell(): Promise<string> {
    await imports!.commitImport(USER, BEFORE, beforeSettlement())
    const [sold] = await storedSells()
    await tradesService!.deleteTrade(USER, sold!.id)
    expect(await storedSells()).toHaveLength(0)
    return sold!.id
  }

  it('stays deleted when the settled export re-dates it', async () => {
    const deletedId = await importThenDeleteTheSell()

    const result = await imports!.commitImport(USER, AFTER, afterSettlement())
    // Absorbed by the tombstone, not inserted beside it.
    expect(result.tradesInserted).toBe(0)
    expect(result.tradesRestated).toBe(1)

    const all = await storedSells({ withDeleted: true })
    expect(all).toHaveLength(1)
    expect(all[0]!.id).toBe(deletedId)
    expect(all[0]!.deleted_at).not.toBeNull()
    // Re-dated in place, so the tombstone now carries the hash a later import
    // of the settled export will match — and the deletion goes on sticking.
    expect(all[0]!.trade_date).toBe('2026-09-04')
  })

  it('leaves the engine with the position still open', async () => {
    // The point of the deletion: 250 shares are held, not sold. A resurrected
    // sell would close the pool and book a gain the user said was not theirs.
    await importThenDeleteTheSell()
    await imports!.commitImport(USER, AFTER, afterSettlement())

    const records = await tradesService!.listTrades(USER)
    const engine = runEngine(records.map((row) => row.trade))
    expect(engine.warnings).toEqual([])
    expect(engine.realized).toEqual([])
    expect(engine.positions).toHaveLength(1)
    expect(engine.positions[0]!.quantity.toFixed()).toBe('250')
  })

  it('goes on sticking when either export is uploaded again', async () => {
    await importThenDeleteTheSell()
    await imports!.commitImport(USER, AFTER, afterSettlement())

    // The settled export matches the tombstone's new hash; the pre-settlement
    // one is a day earlier than it, which the plan reads as older evidence.
    for (const [name, bytes] of [
      [AFTER, afterSettlement()],
      [BEFORE, beforeSettlement()],
    ] as const) {
      const again = await imports!.commitImport(USER, name, bytes)
      expect(again.tradesInserted).toBe(0)
      expect(again.tradesRestated).toBe(0)
    }

    expect(await storedSells()).toHaveLength(0)
    expect(await storedSells({ withDeleted: true })).toHaveLength(1)
  })
})

/**
 * A JP day regrouped at settlement — the production 8729 sell of 2026-09-15.
 *
 * The intraday export listed the order's fills so far as 1,000 + 800 + 2,600
 * with no commission; the settled one lists the same 4,400 shares as 1,800 +
 * 2,600, commission split across them. What only a database can answer is
 * whether the commit leaves exactly the settled pair live, with the 2,600's
 * figures replaced in place and the partials tombstoned rather than removed.
 */
describe.skipIf(!containerAvailable)('a JP day regrouped at settlement', () => {
  const JP_HEADER =
    '約定日,受渡日,銘柄コード,銘柄名,市場名称,口座区分,取引区分,売買区分,信用区分,弁済期限,' +
    '数量［株］,単価［円］,手数料［円］,税金等［円］,諸費用［円］,税区分,受渡金額［円］,建約定日,' +
    '建単価［円］,建手数料［円］,建手数料消費税［円］,金利（支払）〔円〕,金利（受取）〔円〕,' +
    '逆日歩／特別空売り料（支払）〔円〕,逆日歩（受取）〔円〕,貸株料,事務管理費〔円〕（税抜）,' +
    '名義書換料〔円〕（税抜）'
  const jpBytes = (rows: string[]): Uint8Array =>
    Uint8Array.from(iconv.encode([JP_HEADER, ...rows].join('\r\n'), 'Shift_JIS'))
  const tail = '"-","0.0","0","0","0","0","0","0","0","0","0"'
  const bought = `"2026/9/14","2026/9/16","8729","ソニーフィナンシャルグループ","東証","特定","現物","買付","-","-","4,400","160.3","0","0","0","-","705,320",${tail}`
  const sold = (qty: string, fee: string, tax: string, amount: string) =>
    `"2026/9/15","2026/9/17","8729","ソニーフィナンシャルグループ","東証","特定","現物","売付","-","-","${qty}","163.2","${fee}","${tax}","0","源徴あり","${amount}",${tail}`
  const later = `"2026/9/18","2026/9/25","2502","アサヒＧＨＤ","東証","特定","現物","買付","-","-","200","1631.9","0","0","0","-","-",${tail}`

  const intraday = () =>
    jpBytes([bought, sold('1,000', '0', '0', '-'), sold('800', '0', '0', '-'), sold('2,600', '0', '0', '-')])
  const settled = () =>
    jpBytes([bought, sold('1,800', '198', '18', '293,544'), sold('2,600', '289', '30', '424,001'), later])

  async function sells(withDeleted = false) {
    const { rows } = await sql!.query<{ quantity: string; net_amount_jpy: string; is_settled: boolean; deleted_at: Date | null }>(
      `select quantity::float::text as quantity, net_amount_jpy::float::text as net_amount_jpy, is_settled, deleted_at
         from trades where side = 'SELL' ${withDeleted ? '' : 'and deleted_at is null'}
        order by trades.quantity`,
    )
    return rows
  }

  it('keeps the settled pair live, settles the 2,600 in place, and tombstones the partials', async () => {
    await imports!.commitImport(USER, 'tradehistory(JP)_20260915.csv', intraday())
    const result = await imports!.commitImport(USER, 'tradehistory(JP)_20260918.csv', settled())
    expect(result.tradesInserted).toBe(2) // the 1,800 and the later buy
    expect(result.tradesRestated).toBe(3) // the 2,600 settled, the 1,000 and 800 replaced

    expect(await sells()).toEqual([
      { quantity: '1800', net_amount_jpy: '293544', is_settled: true, deleted_at: null },
      { quantity: '2600', net_amount_jpy: '424001', is_settled: true, deleted_at: null },
    ])
    expect((await sells(true)).filter((row) => row.deleted_at != null).map((row) => row.quantity)).toEqual([
      '800',
      '1000',
    ])

    const records = await tradesService!.listTrades(USER)
    const engine = runEngine(records.map((row) => row.trade))
    expect(engine.warnings).toEqual([])
    // Both sells book, and between them they close the 4,400 bought.
    expect(engine.realized.map((close) => close.quantity.toFixed()).sort()).toEqual(['1800', '2600'])
    expect(engine.positions.filter((position) => position.symbol === '8729')).toEqual([])
  })

  it('does not bring the partials back when the intraday export is uploaded again', async () => {
    await imports!.commitImport(USER, 'tradehistory(JP)_20260915.csv', intraday())
    await imports!.commitImport(USER, 'tradehistory(JP)_20260918.csv', settled())
    const again = await imports!.commitImport(USER, 'tradehistory(JP)_20260915.csv', intraday())
    expect(again.tradesInserted).toBe(0)
    expect(again.tradesRestated).toBe(0)
    expect((await sells()).map((row) => row.quantity)).toEqual(['1800', '2600'])
  })

  async function timedSells() {
    const { rows } = await sql!.query<{ id: string; quantity: string; executed_at: Date | null }>(
      `select id, quantity::float::text as quantity, executed_at
         from trades where side = 'SELL' and deleted_at is null order by trades.quantity`,
    )
    return rows
  }

  async function timeIntraday(times: string[]) {
    const intradaySells = await timedSells()
    await tradesService!.setExecutionTimes(
      USER,
      new Map(intradaySells.map((row, index) => [row.id, new Date(times[index]!)])),
    )
  }

  it('carries a time all the regrouped fills shared to their replacement, and keeps the settled one', async () => {
    await imports!.commitImport(USER, 'tradehistory(JP)_20260915.csv', intraday())
    const at = '2026-09-15T01:05:00.000Z'
    await timeIntraday([at, at, at])
    await imports!.commitImport(USER, 'tradehistory(JP)_20260918.csv', settled())

    expect((await timedSells()).map((row) => [row.quantity, row.executed_at?.toISOString()])).toEqual([
      ['1800', at],
      ['2600', at],
    ])
  })

  it('carries nothing when the regrouped fills had different times', async () => {
    await imports!.commitImport(USER, 'tradehistory(JP)_20260915.csv', intraday())
    // In quantity order: the 800, the 1,000, the 2,600.
    await timeIntraday(['2026-09-15T01:05:00.000Z', '2026-09-15T02:30:00.000Z', '2026-09-15T05:00:00.000Z'])
    await imports!.commitImport(USER, 'tradehistory(JP)_20260918.csv', settled())

    expect((await timedSells()).map((row) => [row.quantity, row.executed_at?.toISOString() ?? null])).toEqual([
      ['1800', null],
      // Settled in place, so its own time stays.
      ['2600', '2026-09-15T05:00:00.000Z'],
    ])
  })
})

describe.skipIf(!containerAvailable)('an execution time across a US restatement', () => {
  it('survives the re-dating and re-rating of the fill it was entered on', async () => {
    await imports!.commitImport(USER, BEFORE, beforeSettlement())
    const [before] = await storedSells()
    const at = new Date('2026-09-03T14:45:00.000Z')
    await tradesService!.setExecutionTimes(USER, new Map([[before!.id, at]]))

    await imports!.commitImport(USER, AFTER, afterSettlement())
    const { rows } = await sql!.query<{ id: string; trade_date: string; executed_at: Date | null }>(
      `select id, to_char(trade_date, 'YYYY-MM-DD') as trade_date, executed_at
         from trades where side = 'SELL' and deleted_at is null`,
    )
    expect(rows).toEqual([{ id: before!.id, trade_date: '2026-09-04', executed_at: at }])
  })

  it('is not marked edited by setting a time, so the restatement still applies', async () => {
    await imports!.commitImport(USER, BEFORE, beforeSettlement())
    const [before] = await storedSells()
    await tradesService!.setExecutionTimes(USER, new Map([[before!.id, new Date('2026-09-03T14:45:00.000Z')]]))
    const { rows } = await sql!.query<{ is_edited: boolean }>('select is_edited from trades where id = $1', [
      before!.id,
    ])
    expect(rows[0]!.is_edited).toBe(false)
  })
})

describe.skipIf(!containerAvailable)('a payout from something never traded', () => {
  const statement = () =>
    Uint8Array.from(
      iconv.encode(
        [
          '"取引明細（金銭及び有価証券の推移）"',
          '"受渡年月日","約定年月日","通貨名","取引","商品","摘要・銘柄名","数量","単位","単価","通貨","お預り金の減少","お預り金の増加"',
          '"","","【ＵＳドル　　（USD ）】","","","","","","","","",""',
          '"2026/11/30","","","分配金","","米ドルＭＭＦ","","","","","","0.94"',
        ].join('\r\n'),
        'Shift_JIS',
      ),
    )

  it('imports with an instrument of its own, and only once', async () => {
    // A dollar MMF is in no trade history and no equity or fund holding, so its
    // instrument did not exist and the foreign key refused the whole statement.
    const first = await imports!.commitImport(USER, '20261130_torizan.csv', statement())
    expect(first.dividendsInserted).toBe(1)

    const { rows } = await sql!.query(
      `select i.name, i.asset_class, d.currency, d.gross_amount, d.net_amount
         from dividends d join instruments i on i.id = d.instrument_id`,
    )
    expect(rows).toEqual([
      {
        name: '米ドルMMF',
        asset_class: 'FUND',
        currency: 'USD',
        gross_amount: '1.18000000',
        net_amount: '0.94000000',
      },
    ])

    const again = await imports!.commitImport(USER, '20261130_torizan.csv', statement())
    expect(again.dividendsInserted).toBe(0)
  })

  it('gets its yen tax at the pay-date rate, retried until there is one', async () => {
    await imports!.commitImport(USER, '20261130_torizan.csv', statement())
    const stored = async () =>
      (
        await sql!.query<{
          fx_rate: string | null
          income_tax_jpy: string | null
          local_tax_jpy: string | null
        }>('select fx_rate, income_tax_jpy, local_tax_jpy from dividends')
      ).rows

    fetchUsdTtb.mockReset().mockResolvedValueOnce(null).mockResolvedValue('158.52')
    expect(await dividendRates!.fillDividendRates(USER)).toBe(1)
    expect(await stored()).toEqual([{ fx_rate: null, income_tax_jpy: null, local_tax_jpy: null }])

    expect(await dividendRates!.fillDividendRates(USER)).toBe(0)
    expect(fetchUsdTtb).toHaveBeenLastCalledWith('2026-11-30')
    expect(await stored()).toEqual([
      { fx_rate: '158.52000000', income_tax_jpy: '28.00000000', local_tax_jpy: '9.00000000' },
    ])

    // Fixed once found: nothing is left to look up.
    await dividendRates!.fillDividendRates(USER)
    expect(fetchUsdTtb).toHaveBeenCalledTimes(2)
  })
})

describe.skipIf(!containerAvailable)('a statement imported before its trades', () => {
  const sjis = (lines: string[]) => Uint8Array.from(iconv.encode(lines.join('\r\n'), 'Shift_JIS'))
  const statement = () =>
    sjis([
      '"取引明細（金銭及び有価証券の推移）"',
      '"受渡年月日","約定年月日","通貨名","取引","商品","摘要・銘柄名","数量","単位","単価","通貨","お預り金の減少","お預り金の増加"',
      '"2026/06/08","","【円】","配当金","","みずほフィナンシャルＧ","","","","","","14,500"',
    ])
  const trades = () =>
    sjis([
      '約定日,受渡日,銘柄コード,銘柄名,市場名称,口座区分,取引区分,売買区分,信用区分,弁済期限,' +
        '数量［株］,単価［円］,手数料［円］,税金等［円］,諸費用［円］,税区分,受渡金額［円］,建約定日,' +
        '建単価［円］,建手数料［円］,建手数料消費税［円］,金利（支払）〔円〕,金利（受取）〔円〕,' +
        '逆日歩／特別空売り料（支払）〔円〕,逆日歩（受取）〔円〕,貸株料,事務管理費〔円〕（税抜）,' +
        '名義書換料〔円〕（税抜）',
      '"2026/1/15","2026/1/19","8411","みずほフィナンシャルG","東証","NISA成長投資枠","現物","買付","-","-",' +
        '"200","5000","0","0","0","-","1,000,000","-","0.0","0","0","0","0","0","0","0","0","0"',
    ])

  it('has its dividend put right when the trades arrive', async () => {
    const stored = async () =>
      (
        await sql!.query<Record<string, unknown>>(
          `select i.symbol, d.account_type, d.is_taxable, d.gross_amount, d.income_tax, d.attribution_confident
             from dividends d join instruments i on i.id = d.instrument_id`,
        )
      ).rows

    await imports!.commitImport(USER, '20260630_torizan.csv', statement())
    expect(await stored()).toMatchObject([{ is_taxable: true, attribution_confident: false }])

    await imports!.commitImport(USER, 'tradehistory(JP)_20260701.csv', trades())
    expect(await stored()).toMatchObject([
      {
        symbol: '8411',
        account_type: 'NISA_GROWTH',
        is_taxable: false,
        gross_amount: '14500.00000000',
        income_tax: '0.00000000',
        attribution_confident: true,
      },
    ])
  })
})

describe.skipIf(!containerAvailable)('month-end holdings', () => {
  const statement = () =>
    Uint8Array.from(
      iconv.encode(
        [
          '"お預り残高"',
          '"商品等","口座","銘柄名（銘柄コード）","数量","単位","口／額面","評価単価","通貨","評価金額","通貨","備考"',
          '"外国株式","特定","ＣＯＮＡＧＲＡ　ＢＲＡＮＤＳ","250","株","","15","ＵＳドル","600,000","円",""',
          '"外国株式","特定","ＴＥＮＡＢＬＥ　ＨＬＤ","10","株","","30","ＵＳドル","45,000","円",""',
        ].join('\r\n'),
        'Shift_JIS',
      ),
    )

  it('point at the traded instrument, and never create one under the printed name', async () => {
    await imports!.commitImport(USER, BEFORE, beforeSettlement())
    await imports!.commitImport(USER, '20260731_torizan.csv', statement())

    const holdings = await sql!.query(
      `select s.symbol as printed, i.symbol from position_snapshots s
         left join instruments i on i.id = s.instrument_id order by 1`,
    )
    expect(holdings.rows).toEqual([
      { printed: 'CONAGRA BRANDS', symbol: 'CAG' },
      { printed: 'TENABLE HLD', symbol: null },
    ])
    const instruments = await sql!.query('select symbol from instruments')
    expect(instruments.rows).toEqual([{ symbol: 'CAG' }])
  })

  it('are counted as added once, with the cash, and not on a second import', async () => {
    const withCash = () =>
      Uint8Array.from([
        ...statement(),
        ...iconv.encode(
          [
            '',
            '-----',
            '"取引明細（金銭及び有価証券の推移）"',
            '"受渡年月日","約定年月日","通貨名","取引","商品","摘要・銘柄名","数量","単位","単価","通貨","お預り金の減少","お預り金の増加"',
            '"2026/07/10","","【円】","入金","","","","","","","","100,000"',
          ].join('\r\n'),
          'Shift_JIS',
        ),
      ])
    const previewed = async (filename = '20260731_torizan.csv') => {
      const { snapshotCount, cashCount } = await imports!.previewImport(USER, filename, withCash())
      return { snapshotCount, cashCount }
    }
    expect(await previewed()).toEqual({ snapshotCount: 2, cashCount: 1 })
    const first = await imports!.commitImport(USER, '20260731_torizan.csv', withCash())
    expect(first).toMatchObject({ snapshotsInserted: 2, cashInserted: 1 })
    expect(await previewed()).toEqual({ snapshotCount: 0, cashCount: 0 })
    const again = await imports!.commitImport(USER, '20260731_torizan.csv', withCash())
    expect(again).toMatchObject({ snapshotsInserted: 0, cashInserted: 0 })

    // Another month's holdings beside a cash row already stored: only they count.
    expect(await previewed('20260831_torizan.csv')).toEqual({ snapshotCount: 2, cashCount: 0 })
    const next = await imports!.commitImport(USER, '20260831_torizan.csv', withCash())
    expect(next).toMatchObject({ snapshotsInserted: 2, cashInserted: 0 })
  })
})

describe.skipIf(!containerAvailable)('saved statements against the trades', () => {
  const holding = (quantity: string, product = '外国株式') =>
    `"${product}","特定","ＣＯＮＡＧＲＡ　ＢＲＡＮＤＳ","${quantity}","株","","15","ＵＳドル","600,000","円",""`
  const statement = (...rows: string[]) =>
    Uint8Array.from(
      iconv.encode(
        [
          '"お預り残高"',
          '"商品等","口座","銘柄名（銘柄コード）","数量","単位","口／額面","評価単価","通貨","評価金額","通貨","備考"',
          ...rows,
        ].join('\r\n'),
        'Shift_JIS',
      ),
    )
  const units = (check: StatementCheck.StatementCheck) =>
    check.mismatches.map((row) => [row.statement.toFixed(), row.app.toFixed()])

  it('are checked newest month first, by the latest copy uploaded of each', async () => {
    await imports!.commitImport(USER, AFTER, afterSettlement())
    await imports!.commitImport(USER, '20260831_torizan.csv', statement(holding('249')))
    await imports!.commitImport(USER, '20260930_torizan.csv', statement(holding('1')))
    await imports!.commitImport(USER, '20260831_torizan.csv', statement(holding('248')))

    const checks = await statementCheck!.checkStatements(USER)
    expect(checks.map((check) => [check.asOf, units(check)])).toEqual([
      ['2026-09-30', [['1', '0']]],
      ['2026-08-31', [['248', '250']]],
    ])
  })

  it('name a holding that could not be read', async () => {
    await imports!.commitImport(USER, '20260831_torizan.csv', statement(holding('250', '国内債券')))
    const [check] = await statementCheck!.checkStatements(USER)
    expect(check!.unread).toHaveLength(1)
    expect(check!.unread[0]).toContain('国内債券')
  })

  it('are only the owner’s own', async () => {
    await imports!.commitImport(USER, '20260831_torizan.csv', statement(holding('250')))
    expect(await statementCheck!.checkStatements('someone-else')).toEqual([])
  })

  it('reports a mismatch until the missing trades are imported', async () => {
    await imports!.commitImport(USER, '20260831_torizan.csv', statement(holding('250')))
    const [before] = await statementCheck!.checkStatements(USER)
    expect(before!.mismatches.map((row) => [row.name, row.statement.toFixed(), row.app.toFixed()])).toEqual([
      ['CONAGRA BRANDS', '250', '0'],
    ])

    // The sell settles on 8 September, so August still holds all 250.
    await imports!.commitImport(USER, AFTER, afterSettlement())
    expect(await statementCheck!.checkStatements(USER)).toEqual([
      { asOf: '2026-08-31', mismatches: [], unread: [] },
    ])
  })
})

describe.skipIf(!containerAvailable)('the file behind an import', () => {
  it('is kept byte for byte, once, whatever it is called', async () => {
    const bytes = beforeSettlement()
    expect((await imports!.previewImport(USER, BEFORE, bytes)).fileIsNew).toBe(true)
    await imports!.commitImport(USER, BEFORE, bytes)
    expect((await imports!.previewImport(USER, BEFORE, bytes)).fileIsNew).toBe(false)
    await imports!.commitImport(USER, 'copy.csv', bytes)

    const saved = await files!.listImportFiles(USER)
    expect(saved).toMatchObject([{ filename: BEFORE, fileType: 'US', size: bytes.byteLength }])
    const read = await files!.readImportFile(USER, saved[0]!.id)
    expect(Buffer.from(bytes).equals(read!.content)).toBe(true)
    expect(await files!.readImportFile('someone-else', saved[0]!.id)).toBeNull()
  })

  it('can be deleted without touching the trades, and saved again', async () => {
    await imports!.commitImport(USER, BEFORE, beforeSettlement())
    const [saved] = await files!.listImportFiles(USER)
    await files!.deleteImportFile('someone-else', saved!.id)
    expect(await files!.listImportFiles(USER)).toHaveLength(1)

    await files!.deleteImportFile(USER, saved!.id)
    expect(await files!.listImportFiles(USER)).toHaveLength(0)
    const stored = await sql!.query<{ count: string }>('select count(*) from trades')
    expect(stored.rows[0]?.count).toBe('4')

    const again = await imports!.commitImport(USER, BEFORE, beforeSettlement())
    expect(again.tradesInserted).toBe(0)
    expect(await files!.listImportFiles(USER)).toHaveLength(1)
  })

  it('is not kept when the format is refused', async () => {
    await imports!.commitImport(USER, 'other.csv', new TextEncoder().encode('a,b\n1,2'))
    expect(await files!.listImportFiles(USER)).toHaveLength(0)
  })
})

describe.skipIf(!containerAvailable)('a dividend list over a statement', () => {
  const sjis = (lines: string[]) => Uint8Array.from(iconv.encode(lines.join('\r\n'), 'Shift_JIS'))
  const statement = () =>
    sjis([
      '"取引明細（金銭及び有価証券の推移）"',
      '"受渡年月日","約定年月日","通貨名","取引","商品","摘要・銘柄名","数量","単位","単価","通貨","お預り金の減少","お預り金の増加"',
      '"","","【ＵＳドル　　　　（USD ）】","","","","","","","","",""',
      '"2026/11/30","","【ＵＳドル　　　　（USD ）】","分配金","","楽天米ドルＭＭＦ　　","","","","","","0.94"',
    ])
  const list = () =>
    sjis([
      '配当金・分配金・利金一覧',
      '入金日(受渡日),商品,口座,銘柄コード,銘柄,受取通貨',
      '"2026/10/01","米国株式","特定・一般","SOXL","DRX SEMICON BL3X","USドル","0.0929","29","2.69","42","157.12","156.46","75","1.95"',
      '"2026/11/30","外貨建MMF","特定・一般","","ノーザン・トラスト・米ドル・リクイディティ・ファンド(楽天・米ドルMMF)","USドル","-","94","1.16","-","-","158.39","37","0.94"',
    ])
  const stored = async () =>
    (
      await sql!.query<Record<string, unknown>>(
        `select i.symbol, i.asset_class, d.gross_amount::float8 gross, d.fx_rate::float8 rate,
                d.foreign_tax_jpy::float8 abroad, d.is_stated, d.attribution_confident confident
           from dividends d join instruments i on i.id = d.instrument_id order by d.pay_date`,
      )
    ).rows
  const FINAL = [
    { symbol: 'SOXL', asset_class: 'US_EQUITY', gross: 2.69, rate: 156.46, abroad: 42, is_stated: true, confident: true },
    { symbol: '楽天米ドルMMF', asset_class: 'FUND', gross: 1.16, rate: 158.39, abroad: 0, is_stated: true, confident: true },
  ]

  it('corrects the stored payout, adds the rest, and stays put on re-import', async () => {
    await imports!.commitImport(USER, '20261130_torizan.csv', statement())
    const first = await imports!.commitImport(USER, 'dividendlist_20261225.csv', list())
    expect(first).toMatchObject({ dividendsInserted: 1, dividendsRestated: 1 })
    expect(await stored()).toEqual(FINAL)

    await imports!.commitImport(USER, '20261130_torizan.csv', statement())
    await imports!.commitImport(USER, 'dividendlist_20261225.csv', list())
    expect(await stored()).toEqual(FINAL)
  })

  it('ends the same when the list comes first, and never looks up a rate', async () => {
    await imports!.commitImport(USER, 'dividendlist_20261225.csv', list())
    await imports!.commitImport(USER, '20261130_torizan.csv', statement())
    expect(await stored()).toEqual(FINAL)
    fetchUsdTtb.mockReset()
    expect(await dividendRates!.fillDividendRates(USER)).toBe(0)
    expect(fetchUsdTtb).not.toHaveBeenCalled()
  })
})

describe.skipIf(!containerAvailable)('a fund stored before its name was folded', () => {
  const LONG = 'ノーザン・トラスト・米ドル・リクイディティ・ファンド(楽天・米ドルMMF)'
  const SHORT = '楽天米ドルMMF'
  const BUY = `"2026/12/1","2026/12/2","${LONG}","累積投資","特定","買付","","903,605","0.01","0.00","160.62","9,036.05","1,445,496","米ドル"`
  const SOLD = `"2026/12/7","2026/12/8","${LONG}","累積投資","特定","解約","","903,605","0.01","0.00","159.81","9,040.10","1,444,698","米ドル"`
  const funds = (...rows: string[]) =>
    Uint8Array.from(
      iconv.encode(
        [
          '約定日,受渡日,ファンド名,分配金,口座,取引,買付方法,数量［口］,単価,経費,為替レート,受付金額[現地通貨],受渡金額/(ポイント利用)[円],決済通貨',
          ...rows,
        ].join('\r\n'),
        'Shift_JIS',
      ),
    )

  /** The buy as an import before the alias left it: under the long name. */
  async function storeUnderLongName(file = funds(BUY), filename = 'tradehistory(INVST)_20261205.csv') {
    await imports!.commitImport(USER, filename, file)
    await sql!.query('update instruments set symbol = $1 where symbol = $2', [LONG, SHORT])
    // The id is made from the symbol, so it has to be the long name's too.
    await sql!.query(
      `insert into instruments (id, symbol, name, asset_class, currency)
         select 'long-name', symbol || '-', name, asset_class, currency from instruments`,
    )
    await sql!.query(`update trades set instrument_id = 'long-name'`)
    await sql!.query(`update dividends set instrument_id = 'long-name'`)
    await sql!.query('delete from instruments where symbol = $1', [LONG])
    await sql!.query(`update instruments set symbol = $1 where id = 'long-name'`, [LONG])
  }

  const priceLongName = (price: string) =>
    sql!.query(
      `insert into price_overrides (user_id, instrument_id, price, currency) values ($1, 'long-name', $2, 'JPY')`,
      [USER, price],
    )
  const prices = async () =>
    (
      await sql!.query<{ symbol: string; price: number }>(
        `select i.symbol, p.price::float8 price from price_overrides p join instruments i on i.id = p.instrument_id`,
      )
    ).rows

  it('is one pool again once the next export arrives', async () => {
    await storeUnderLongName()
    await priceLongName('1.6')
    const next = funds(BUY, SOLD)
    expect((await imports!.previewImport(USER, 'tradehistory(INVST)_20261225.csv', next)).plan).toMatchObject({
      newTrades: [{ side: 'REDEEM' }],
      duplicateTrades: 1,
    })
    await imports!.commitImport(USER, 'tradehistory(INVST)_20261225.csv', next)

    const stored = (await tradesService!.listTrades(USER)).map((row) => row.trade)
    expect(stored.map((trade) => trade.symbol)).toEqual([SHORT, SHORT])
    const { positions, warnings } = runEngine(stored)
    expect(positions).toEqual([])
    expect(warnings).toEqual([])
    expect(await prices()).toEqual([{ symbol: SHORT, price: 1.6 }])
  })

  it('leaves another user’s rows alone', async () => {
    await storeUnderLongName()
    await priceLongName('1.6')
    await sql!.query(`insert into "user" (id, name, email) values ('other', 'o', 'o@example.com') on conflict do nothing`)
    await imports!.commitImport('other', 'tradehistory(INVST)_20261225.csv', funds(SOLD))
    expect((await tradesService!.listTrades(USER)).map((row) => row.trade.symbol)).toEqual([LONG])
    expect(await prices()).toEqual([{ symbol: LONG, price: 1.6 }])
  })

  it('takes its dividends, month-end holdings and Playbook positions along', async () => {
    await storeUnderLongName()
    await sql!.query(
      `insert into dividends (id, user_id, instrument_id, pay_date, account_type, kind, gross_amount, net_amount,
                              currency, is_taxable, source_row_hash, source_file)
         values ('d', $1, 'long-name', '2026-11-30', 'SPECIFIC', 'DISTRIBUTION', 1.16, 0.94, 'USD', true, 'd', 'x.csv')`,
      [USER],
    )
    await sql!.query(
      `insert into position_snapshots (id, user_id, instrument_id, as_of, symbol, account_type, quantity, valuation_jpy)
         values ('s', $1, 'long-name', '2026-11-30', $2, 'SPECIFIC', 903605, 1445496)`,
      [USER, SHORT],
    )
    await sql!.query(
      `insert into journal_entries (id, user_id, kind, instrument_id, entry_date)
         values ('j', $1, 'PAPER', 'long-name', '2026-12-01')`,
      [USER],
    )
    await imports!.commitImport(USER, 'tradehistory(INVST)_20261225.csv', funds(BUY, SOLD))

    const { rows } = await sql!.query(
      `select 'dividend' as kept, i.symbol from dividends t join instruments i on i.id = t.instrument_id
       union all
       select 'holding', i.symbol from position_snapshots t join instruments i on i.id = t.instrument_id
       union all
       select 'position', i.symbol from journal_entries t join instruments i on i.id = t.instrument_id`,
    )
    expect(rows).toEqual([
      { kept: 'dividend', symbol: SHORT },
      { kept: 'holding', symbol: SHORT },
      { kept: 'position', symbol: SHORT },
    ])
  })

  it('folds again on a later import, and a price typed under the new name stands', async () => {
    await storeUnderLongName()
    await priceLongName('1.6')
    await imports!.commitImport(USER, 'tradehistory(INVST)_20261225.csv', funds(BUY, SOLD))
    // The old instrument is still there, and so is the new one now.
    await priceLongName('1.5')
    await imports!.commitImport(USER, 'tradehistory(INVST)_20261226.csv', funds(BUY, SOLD))
    expect(await prices()).toEqual([{ symbol: SHORT, price: 1.6 }])
  })

  it('has its unsettled fills recognised by the preview when they settle regrouped', async () => {
    const unsettled = BUY.replace('"1,445,496"', '"-"')
    await storeUnderLongName(funds(unsettled))
    const half = (quantity: string) => BUY.replace('903,605', quantity)
    const { plan } = await imports!.previewImport(
      USER,
      'tradehistory(INVST)_20261225.csv',
      funds(half('900,000'), half('3,605')),
    )
    expect(plan.newTrades).toHaveLength(2)
    expect(plan.supersededTrades).toMatchObject([{ symbol: SHORT, quantity: '903605' }])
  })

  it('does not have a listed payout stored twice', async () => {
    const list = Uint8Array.from(
      iconv.encode(
        [
          '配当金・分配金・利金一覧',
          '入金日(受渡日),商品,口座,銘柄コード,銘柄,受取通貨',
          `"2026/11/30","外貨建MMF","特定・一般","","${LONG}","USドル","-","94","1.16","-","-","158.39","37","0.94"`,
        ].join('\r\n'),
        'Shift_JIS',
      ),
    )
    await storeUnderLongName(list, 'dividendlist_20261205.csv')
    // The list hashes the folded name, so a row from before the alias has another.
    await sql!.query(`update dividends set source_row_hash = 'before-the-alias'`)

    const { plan } = await imports!.previewImport(USER, 'dividendlist_20261225.csv', list)
    expect(plan).toMatchObject({ newDividends: [], duplicateDividends: 1 })
    await imports!.commitImport(USER, 'dividendlist_20261225.csv', list)
    const { rows } = await sql!.query('select i.symbol from dividends d join instruments i on i.id = d.instrument_id')
    expect(rows).toEqual([{ symbol: SHORT }])
  })
})
