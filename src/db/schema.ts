/**
 * Drizzle schema — Postgres (Neon).
 *
 * Money and quantity columns are `numeric`, never `real`/`double`. Fund unit
 * counts run to 7+ significant digits and cost basis compounds across hundreds
 * of trades, so binary floats would drift. Values round-trip through
 * `decimal.js` in the application layer.
 *
 * Every user-owned table carries `userId` even though this is a single-user
 * app: it costs nothing now and avoids a painful migration if that changes.
 */
import { relations, sql } from 'drizzle-orm'
import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core'

// ── Enums ───────────────────────────────────────────────────────────────────
export const accountTypeEnum = pgEnum('account_type', [
  'SPECIFIC',
  'NISA_OLD',
  'NISA_GROWTH',
  'NISA_TSUMITATE',
])
export const assetClassEnum = pgEnum('asset_class', ['JP_EQUITY', 'US_EQUITY', 'FUND'])
export const currencyEnum = pgEnum('currency', ['JPY', 'USD'])
export const tradeSideEnum = pgEnum('trade_side', ['BUY', 'SELL', 'REINVEST', 'REDEEM'])
export const dividendKindEnum = pgEnum('dividend_kind', ['DIVIDEND', 'DISTRIBUTION'])
/** Where a row came from. Manual rows are never touched by an import. */
export const originEnum = pgEnum('origin', ['IMPORT', 'MANUAL'])
export const cashKindEnum = pgEnum('cash_kind', ['DEPOSIT', 'WITHDRAWAL', 'TRANSFER'])
export const priceSourceEnum = pgEnum('price_source', ['FINNHUB', 'SCRAPE', 'MANUAL', 'STALE', 'FEED'])
/**
 * How a webhook delivery ended.
 *
 * `STORED` covers a bar that landed, whether or not its close was publishable —
 * a fund has no quotable price and a replayed bar is refused, and neither is a
 * failure of the delivery.
 */
export const feedDeliveryOutcomeEnum = pgEnum('feed_delivery_outcome', [
  'STORED',
  'UNKNOWN_TICKER',
  'INVALID_PAYLOAD',
])
/** How the exit-rule trailing stop is computed once Target 1 is taken. */
export const trailingMethodEnum = pgEnum('trailing_method', ['ATR', 'SMA10', 'SMA20'])
/** Mirrors `ExitActionKind` in `lib/exit/types.ts` — kept in sync by hand, like the enum above. */
export const exitActionKindEnum = pgEnum('exit_action_kind', [
  'HOLD',
  'TAKE_PARTIAL',
  'MOVE_TO_BREAKEVEN',
  'TRAIL_ACTIVE',
  'STOPPED_OUT',
  'STOPPED_OUT_GAP',
  'TIME_STOP',
  'DATA_STALE',
  'AWAITING_FEED',
  'POSITION_CLOSED',
  'PLAN_SUPERSEDED',
])

/** Mirror `JournalKind`, `LegSide` and `ImagePhase` in `lib/playbook/types.ts`, by hand. */
export const journalKindEnum = pgEnum('journal_kind', ['REAL', 'PAPER'])
export const journalLegSideEnum = pgEnum('journal_leg_side', ['ENTRY', 'EXIT'])
export const journalImagePhaseEnum = pgEnum('journal_image_phase', ['PLAN', 'ENTRY', 'DURING', 'EXIT'])

/** Monetary/quantity precision: 24 digits total, 8 decimal places. */
const money = (name: string) => numeric(name, { precision: 24, scale: 8 })

// ── Better Auth tables ──────────────────────────────────────────────────────
// Shapes are dictated by Better Auth's Drizzle adapter — regenerate with its
// CLI rather than editing by hand.

export const user = pgTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

export const session = pgTable('session', {
  id: text('id').primaryKey(),
  expiresAt: timestamp('expires_at').notNull(),
  token: text('token').notNull().unique(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
})

export const account = pgTable('account', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: timestamp('access_token_expires_at'),
  refreshTokenExpiresAt: timestamp('refresh_token_expires_at'),
  scope: text('scope'),
  password: text('password'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

export const verification = pgTable('verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

// ── Instruments ─────────────────────────────────────────────────────────────

/**
 * `symbol` is the canonical identity: a 4-digit code for JP equities, a ticker
 * for US equities, and the fund name for 投信 (Rakuten's exports carry no fund
 * code). Renamed funds are folded onto one symbol before insert — see
 * `lib/domain/instruments.ts`.
 */
export const instruments = pgTable(
  'instruments',
  {
    id: text('id').primaryKey(),
    symbol: varchar('symbol', { length: 128 }).notNull(),
    name: text('name').notNull(),
    assetClass: assetClassEnum('asset_class').notNull(),
    currency: currencyEnum('currency').notNull(),
    exchange: varchar('exchange', { length: 32 }),
    isin: varchar('isin', { length: 12 }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [uniqueIndex('instruments_symbol_uq').on(table.symbol)],
)

// ── Trades ──────────────────────────────────────────────────────────────────

export const trades = pgTable(
  'trades',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    instrumentId: text('instrument_id')
      .notNull()
      .references(() => instruments.id),

    /** 約定日 — drives performance views and the calendar. */
    tradeDate: date('trade_date').notNull(),
    /** 受渡日 — drives tax-year attribution. */
    settleDate: date('settle_date').notNull(),

    accountType: accountTypeEnum('account_type').notNull(),
    side: tradeSideEnum('side').notNull(),

    quantity: money('quantity').notNull(),
    /** Per single unit — fund 基準価額 is divided by 10,000 at parse time. */
    unitPrice: money('unit_price').notNull(),
    currency: currencyEnum('currency').notNull(),

    fee: money('fee').notNull().default('0'),
    /** Consumption tax on commission (JP) or withholding (US) — NOT capital gains tax. */
    feeTax: money('fee_tax').notNull().default('0'),
    otherCost: money('other_cost').notNull().default('0'),

    /** USD→JPY on the trade; 1 for JPY-native instruments. */
    fxRate: money('fx_rate').notNull().default('1'),
    grossAmount: money('gross_amount').notNull(),
    netAmount: money('net_amount').notNull(),
    /** The value cost basis and realized P&L are tracked in. Always whole yen. */
    netAmountJpy: money('net_amount_jpy').notNull(),

    /** Rakuten points applied — informational, already inside `netAmount`. */
    pointsUsed: money('points_used'),
    /** False when 受渡金額 was "-" and the amount had to be derived. */
    isSettled: boolean('is_settled').notNull().default(true),

    /** Makes re-importing overlapping exports a no-op. */
    sourceRowHash: varchar('source_row_hash', { length: 64 }).notNull(),
    sourceFile: text('source_file').notNull(),
    importBatchId: text('import_batch_id').references(() => importBatches.id, {
      onDelete: 'set null',
    }),

    /** CSV import or hand-entered. Manual rows are never rewritten by an import. */
    origin: originEnum('origin').notNull().default('IMPORT'),
    /** True when an imported row has been hand-corrected; the edit is authoritative. */
    isEdited: boolean('is_edited').notNull().default(false),
    editedAt: timestamp('edited_at'),
    /**
     * Soft delete.
     *
     * Hard-deleting an imported trade would let the next CSV import resurrect
     * it, because dedupe works on `sourceRowHash` and the row would be gone.
     * Keeping a tombstone means the hash still matches and the deletion sticks.
     */
    deletedAt: timestamp('deleted_at'),
    /** Free-text note on the trade itself — rationale, thesis, mistake. */
    memo: text('memo'),
    /**
     * 1–5, how motivated you felt taking this specific trade.
     *
     * Separate from the daily journal score: a good day can contain one
     * impulsive trade, and averaging that away is exactly the signal worth
     * keeping.
     */
    motivation: smallint('motivation'),
    /**
     * Where this trade falls within its 約定日, set by hand from the calendar
     * or the import preview. Null until the day is ordered; see
     * `NormalizedTrade.daySequence`.
     */
    daySequence: integer('day_sequence'),
    /**
     * When it filled, as the owner entered it in JST — no export carries a time.
     *
     * An instant, not a time of day: a US fill viewed in JST falls after
     * midnight, so its JST date can be 約定日 + 1. The restatement and
     * settlement updates in `commitImport` name their columns explicitly and
     * leave this one out, which is how it survives them.
     */
    executedAt: timestamp('executed_at', { withTimezone: true }),

    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    // The idempotency guarantee: the DB, not the app, is the final arbiter.
    uniqueIndex('trades_user_hash_uq').on(table.userId, table.sourceRowHash),
    index('trades_user_trade_date_idx').on(table.userId, table.tradeDate),
    index('trades_user_settle_date_idx').on(table.userId, table.settleDate),
    // The engine walks pools keyed by (instrument, account) in date order.
    index('trades_pool_idx').on(table.userId, table.instrumentId, table.accountType, table.tradeDate),
    // Every read path filters out tombstones.
    index('trades_active_idx').on(table.userId, table.deletedAt),
  ],
)

// ── Dividends ───────────────────────────────────────────────────────────────

export const dividends = pgTable(
  'dividends',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    instrumentId: text('instrument_id').references(() => instruments.id),

    payDate: date('pay_date').notNull(),
    /** Resolved by matching holdings; the source statement has no account column. */
    accountType: accountTypeEnum('account_type').notNull(),
    kind: dividendKindEnum('kind').notNull(),

    /** Reconstructed from the credited amount. Equals `netAmount` when exempt. */
    grossAmount: money('gross_amount').notNull(),
    incomeTax: money('income_tax').notNull().default('0'),
    localTax: money('local_tax').notNull().default('0'),
    /** As credited by Rakuten — the only figure the statement actually reports. */
    netAmount: money('net_amount').notNull(),
    currency: currencyEnum('currency').notNull().default('JPY'),

    /**
     * For a payout in dollars: the bank's TTB for the pay date, and the
     * withholding in yen at it. Null on a yen payout, and on a dollar one whose
     * rate has not been fetched yet — see `dividendRates.service.ts`.
     */
    fxRate: money('fx_rate'),
    incomeTaxJpy: money('income_tax_jpy'),
    localTaxJpy: money('local_tax_jpy'),

    isTaxable: boolean('is_taxable').notNull(),
    /** False when the account was inferred (paid after the position closed). */
    attributionConfident: boolean('attribution_confident').notNull().default(true),

    sourceRowHash: varchar('source_row_hash', { length: 64 }).notNull(),
    sourceFile: text('source_file').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('dividends_user_hash_uq').on(table.userId, table.sourceRowHash),
    index('dividends_user_pay_date_idx').on(table.userId, table.payDate),
  ],
)

// ── Cash ledger ─────────────────────────────────────────────────────────────

export const cashMovements = pgTable(
  'cash_movements',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    date: date('date').notNull(),
    kind: cashKindEnum('kind').notNull(),
    description: text('description').notNull().default(''),
    amount: money('amount').notNull(),
    currency: currencyEnum('currency').notNull(),
    sourceRowHash: varchar('source_row_hash', { length: 64 }).notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('cash_user_hash_uq').on(table.userId, table.sourceRowHash),
    index('cash_user_date_idx').on(table.userId, table.date),
  ],
)

// ── Position snapshots (validation oracle) ──────────────────────────────────

/**
 * Month-end holdings straight from 取引残高報告書. Never used to compute
 * anything — held only so the engine's output can be reconciled against what
 * Rakuten actually reported holding.
 */
export const positionSnapshots = pgTable(
  'position_snapshots',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    instrumentId: text('instrument_id').references(() => instruments.id),
    asOf: date('as_of').notNull(),
    symbol: varchar('symbol', { length: 128 }).notNull(),
    accountType: accountTypeEnum('account_type').notNull(),
    quantity: money('quantity').notNull(),
    valuationJpy: money('valuation_jpy').notNull(),
  },
  (table) => [
    uniqueIndex('snapshot_uq').on(table.userId, table.asOf, table.symbol, table.accountType),
    index('snapshot_user_asof_idx').on(table.userId, table.asOf),
  ],
)

// ── Prices ──────────────────────────────────────────────────────────────────

/**
 * Durable last-known price per instrument.
 *
 * One row per instrument, updated in place: this is the cross-session stale
 * store that lets the app render when Finnhub's free-tier quota is exhausted.
 * TanStack Query handles in-session caching on top of it.
 */
export const priceCache = pgTable(
  'price_cache',
  {
    instrumentId: text('instrument_id')
      .primaryKey()
      .references(() => instruments.id, { onDelete: 'cascade' }),
    price: money('price').notNull(),
    currency: currencyEnum('currency').notNull(),
    /** Market timestamp the quote refers to — drives the staleness badge. */
    asOf: timestamp('as_of').notNull(),
    source: priceSourceEnum('source').notNull(),
    fetchedAt: timestamp('fetched_at').notNull().defaultNow(),
  },
  (table) => [index('price_cache_fetched_idx').on(table.fetchedAt)],
)

/**
 * Hand-entered prices, per user.
 *
 * Kept out of `price_cache` deliberately. A fetched quote is market data and is
 * the same for everyone, so caching it once is right; an override is one user's
 * judgement about an instrument no provider can price — funds, most JP tickers.
 * Storing the two in one row would make one user's correction silently rewrite
 * every other user's valuations, which is the one thing the `userId`-everywhere
 * rule at the top of this file exists to prevent.
 */
export const priceOverrides = pgTable(
  'price_overrides',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    instrumentId: text('instrument_id')
      .notNull()
      .references(() => instruments.id, { onDelete: 'cascade' }),
    price: money('price').notNull(),
    currency: currencyEnum('currency').notNull(),
    setAt: timestamp('set_at').notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.instrumentId] })],
)

export const fxRates = pgTable(
  'fx_rates',
  {
    base: currencyEnum('base').notNull(),
    quote: currencyEnum('quote').notNull(),
    rate: money('rate').notNull(),
    asOf: timestamp('as_of').notNull(),
    fetchedAt: timestamp('fetched_at').notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.base, table.quote] })],
)

// ── Journal ─────────────────────────────────────────────────────────────────

/**
 * One entry per day. Mood and motivation are 1–5 so they can be correlated
 * against that day's realized P&L.
 */
export const notes = pgTable(
  'notes',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    date: date('date').notNull(),
    title: text('title').notNull().default(''),
    body: text('body').notNull().default(''),
    mood: smallint('mood'),
    motivation: smallint('motivation'),
    tags: jsonb('tags').$type<string[]>().notNull().default([]),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    // One note per day keeps the calendar unambiguous.
    uniqueIndex('notes_user_date_uq').on(table.userId, table.date),
    index('notes_user_date_idx').on(table.userId, table.date),
  ],
)

// ── Import audit ────────────────────────────────────────────────────────────

export const importBatches = pgTable('import_batches', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  filename: text('filename').notNull(),
  fileType: varchar('file_type', { length: 16 }).notNull(),
  rowsParsed: integer('rows_parsed').notNull().default(0),
  rowsInserted: integer('rows_inserted').notNull().default(0),
  rowsSkipped: integer('rows_skipped').notNull().default(0),
  /** Row-level parse failures, kept so a bad import can be diagnosed later. */
  errors: jsonb('errors').$type<{ line: number; message: string }[]>().notNull().default([]),
  importedAt: timestamp('imported_at').notNull().defaultNow(),
})

// ── Exit rules ──────────────────────────────────────────────────────────────

/**
 * One swing-trade exit plan per open position.
 *
 * Every column here is a *locked entry fact*. The framework's whole premise is
 * that the stop and the risk unit R are fixed when the trade is sized and never
 * recomputed, so a later shift in support or volatility cannot retroactively
 * move the level that was accepted at entry. That is why `entry_price`,
 * `total_shares` and `entry_atr` are stored copies rather than reads of the
 * engine or the feed: the engine's moving-average cost basis drifts with every
 * subsequent buy, and the framework needs the price this particular swing was
 * entered at.
 *
 * Everything path-dependent — highest close, whether Target 1 was reached, the
 * ratcheting trail — is deliberately *not* stored. It is replayed from
 * `exit_feed_bars` on every read, so a corrected or backfilled payload yields
 * the right answer instead of permanently poisoning a high-water mark that only
 * ever moves one way.
 *
 * Shares remaining is likewise absent: it is the engine's pool quantity, so
 * importing the Target 1 sell moves the position on by itself.
 */
export const exitRules = pgTable(
  'exit_rules',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    instrumentId: text('instrument_id')
      .notNull()
      .references(() => instruments.id, { onDelete: 'cascade' }),
    /** Pools are keyed (symbol × account), and so is the exit plan over one. */
    accountType: accountTypeEnum('account_type').notNull(),

    entryDate: date('entry_date').notNull(),
    entryPrice: money('entry_price').notNull(),
    totalShares: money('total_shares').notNull(),
    /** Support identified at entry — the discretionary half of the initial stop. */
    supportLevel: money('support_level').notNull(),
    /**
     * ATR(14) from the entry-date payload.
     *
     * Null when no bar covered that day, which is the normal case for an alert
     * created after the position was opened. The initial stop then rests on
     * support alone and the screen says so, rather than silently substituting a
     * later ATR.
     */
    entryAtr: money('entry_atr'),
    /**
     * The multiples the stop and target were set with, copied from settings when
     * the plan was created.
     *
     * Stored rather than read live because otherwise "locked at entry" is not
     * true: editing the global ATR multiple would reprice the stop, R and
     * Target 1 of every plan already open, which is the retroactive
     * recalculation the framework exists to prevent. The path-dependent
     * settings (trail width, time stop, staleness) stay live by design.
     */
    entryStopAtrMultiple: money('entry_stop_atr_multiple').notNull().default('1.5'),
    entryTargetMultiple: money('entry_target_multiple').notNull().default('1.5'),
    /**
     * A Target 1 typed in by hand, locked like the entry facts above; null for
     * the computed one. Kept above `entry_price` by the service.
     */
    target1Override: money('target1_override'),
    /** The Playbook position this plan belongs to; null for plans that predate it. */
    journalId: text('journal_id').references(() => journalEntries.id, { onDelete: 'set null' }),

    /** 100 on 東証, 1 for US shares — no suggestion is ever a fractional lot. */
    lotSize: integer('lot_size').notNull().default(100),
    /** Per-position override; null defers to this user's global setting. */
    trailingMethod: trailingMethodEnum('trailing_method'),
    note: text('note'),

    /** Set when the plan is retired. Kept, not deleted, so the record survives. */
    archivedAt: timestamp('archived_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    // One live plan per pool. Partial, so re-entering the same name later is a
    // new plan rather than a constraint violation against the archived one.
    uniqueIndex('exit_rules_active_uq')
      .on(table.userId, table.instrumentId, table.accountType)
      .where(sql`archived_at is null`),
    // One plan per position, archived ones included: a position's plan is
    // archived with it, never replaced.
    uniqueIndex('exit_rules_journal_uq').on(table.journalId),
    index('exit_rules_user_idx').on(table.userId, table.archivedAt),
  ],
)

/**
 * Daily indicator bars pushed by the TradingView alert, one row per session.
 *
 * Unscoped by user, exactly like `price_cache` and `fx_rates` above: a closing
 * price and its SMA are market data, identical for everyone, and the webhook
 * arrives bearing a shared secret rather than a session. This is also what lets
 * the endpoint stay stateless about who is asking.
 *
 * Every payload is kept rather than overwriting "today's row", because the
 * rules need history: the highest close since entry and the last five MACD
 * histogram readings are both windows over the past, and the trailing ratchet
 * has to be replayable from the beginning to be correctable at all.
 */
export const exitFeedBars = pgTable(
  'exit_feed_bars',
  {
    instrumentId: text('instrument_id')
      .notNull()
      .references(() => instruments.id, { onDelete: 'cascade' }),
    /**
     * Session date in the *exchange's* timezone.
     *
     * Derived from the payload's `time` rather than stored raw: TradingView
     * sends the bar-open instant in UTC milliseconds, which for a 東証 daily bar
     * lands on the previous calendar day once converted naively. Getting this
     * wrong shifts every bar a day and quietly breaks the staleness check.
     */
    tradingDay: date('trading_day').notNull(),
    /** The raw `time` field, kept for diagnosing a timezone dispute. */
    barTime: timestamp('bar_time').notNull(),
    exchange: varchar('exchange', { length: 32 }),

    close: money('close').notNull(),
    sma10: money('sma10').notNull(),
    sma20: money('sma20').notNull(),
    rsi14: money('rsi14').notNull(),
    macd: money('macd').notNull(),
    macdSignal: money('macd_signal').notNull(),
    macdHist: money('macd_hist').notNull(),
    atr14: money('atr14').notNull(),

    receivedAt: timestamp('received_at').notNull().defaultNow(),
  },
  (table) => [
    // Re-sending a session's payload corrects it rather than duplicating it.
    primaryKey({ columns: [table.instrumentId, table.tradingDay] }),
    index('exit_feed_day_idx').on(table.tradingDay),
  ],
)

/**
 * One row per webhook delivery that got past the secret.
 *
 * The feed is invisible by design — TradingView reports a delivery failure as a
 * status code and nothing else, and the endpoint answers a machine, so there is
 * no screen where a slow or refused call would otherwise show up. This is that
 * screen's data: when the call arrived, how long the server spent on it, and
 * whether the bar was actually stored. The question it exists to answer is the
 * one that cannot be answered from `exit_feed_bars` alone — whether a delivery
 * was *processed* and merely answered too late for TradingView to wait.
 *
 * Unscoped by user, like the bars and prices it describes.
 *
 * **Only authenticated deliveries are recorded.** A wrong secret is answered
 * with a 404 and no write at all: this table is reachable from an endpoint
 * anyone can POST to, and logging rejected probes would let one fill it.
 */
export const exitFeedDeliveries = pgTable(
  'exit_feed_deliveries',
  {
    id: text('id').primaryKey(),
    /** When the handler took the request, from the server's own clock. */
    receivedAt: timestamp('received_at').notNull(),
    /**
     * Server-side handling time: the work, measured to just before this row is
     * written. It excludes writing the row itself, which is the cost of
     * observing rather than of the delivery, and it cannot include the response
     * travelling back — no server can measure that.
     */
    durationMs: integer('duration_ms').notNull(),
    outcome: feedDeliveryOutcomeEnum('outcome').notNull(),
    /** The HTTP status actually returned, so a 4xx is visible as such. */
    status: smallint('status').notNull(),

    /** As sent. Kept even when it matches no instrument — that is the finding. */
    ticker: varchar('ticker', { length: 128 }),
    exchange: varchar('exchange', { length: 32 }),
    instrumentId: text('instrument_id').references(() => instruments.id, {
      onDelete: 'set null',
    }),
    tradingDay: date('trading_day'),
    /** Plans whose entry ATR this bar completed; null when nothing was stored. */
    backfilled: integer('backfilled'),
    /** Whether the close became the instrument's current price. */
    priced: boolean('priced'),
    /**
     * Why a payload was refused, or why a stored bar's close was not published.
     * The second case used to reach the console only, where nobody was looking.
     */
    detail: text('detail'),
  },
  // Every read of this table is "the most recent deliveries", newest first.
  (table) => [index('exit_feed_deliveries_received_idx').on(table.receivedAt)],
)

/**
 * The framework's tunables, per user.
 *
 * Stored rather than hardcoded because every one of them is a judgement the
 * framework explicitly leaves open — target multiple 1.5–2.0, partial 33–50%,
 * time stop 10–15 days. A row is created on first save; its absence means the
 * defaults in `lib/exit/types.ts` apply.
 */
export const exitSettings = pgTable('exit_settings', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  /** Target 1 = entry + this × R. */
  targetMultiple: money('target_multiple').notNull().default('1.5'),
  /** Fraction of the position sold at Target 1. */
  partialExitFraction: money('partial_exit_fraction').notNull().default('0.5'),
  /** Initial stop = entry − this × ATR(14) at entry. */
  initialStopAtrMultiple: money('initial_stop_atr_multiple').notNull().default('1.5'),
  /** Chandelier width: highest close − this × ATR(14). */
  trailingAtrMultiple: money('trailing_atr_multiple').notNull().default('3'),
  timeStopDays: integer('time_stop_days').notNull().default(12),
  trailingMethod: trailingMethodEnum('trailing_method').notNull().default('ATR'),
  /** Trading days without a payload before the feed is called stale. */
  staleTradingDays: integer('stale_trading_days').notNull().default(3),
  /** Account size that prefills the Open Position dialog; null means it asks. */
  accountEquity: money('account_equity'),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

// ── Playbook ────────────────────────────────────────────────────────────────
//
// A position is one holding streak of one pool. Its trades, status and result
// are derived from the trade history on read, never stored — only the anchor
// (which streak) and the owner's annotations are. See `lib/playbook/streaks.ts`.

export const setups = pgTable(
  'setups',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** Ids survive a rename, so ticks recorded against a criterion survive too. */
    criteria: jsonb('criteria').$type<{ id: string; text: string }[]>().notNull().default([]),
    archivedAt: timestamp('archived_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    // Partial, like `exit_rules_active_uq`, so archiving a setup frees its name.
    uniqueIndex('setups_active_name_uq').on(table.userId, table.name).where(sql`archived_at is null`),
  ],
)

/** One row per position. No stored status: a real position with no anchor is awaiting import. */
export const journalEntries = pgTable(
  'journal_entries',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    setupId: text('setup_id').references(() => setups.id, { onDelete: 'set null' }),
    kind: journalKindEnum('kind').notNull(),
    /** Symbol, name, class and currency come from the join — no copies to drift. */
    instrumentId: text('instrument_id')
      .notNull()
      .references(() => instruments.id),
    /** Null for paper. */
    accountType: accountTypeEnum('account_type'),
    /** The streak's start as known when filed — and the anchor's fallback. */
    entryDate: date('entry_date').notNull(),
    /**
     * The streak's first opening trade. Null while awaiting import, and for
     * paper. Trades are soft-deleted, so this outlives a regrouped anchor and
     * the fallback on `entry_date` takes over.
     */
    anchorTradeId: text('anchor_trade_id').references(() => trades.id, { onDelete: 'set null' }),
    /** A static plan — paper positions and past trades; null where a live plan exists. */
    stopPrice: money('stop_price'),
    target1Price: money('target1_price'),
    /** Display-only targets beyond Target 1; never fed to `assess()`. */
    extraTargets: jsonb('extra_targets').$type<{ price: string; fraction: string }[]>().notNull().default([]),
    /** Locked when filed, so the risk rating rates the trade as it was sized. */
    accountEquity: money('account_equity'),
    riskRatingOverride: smallint('risk_rating_override'),
    /** Criterion ids from the setup that held at entry. */
    criteriaMet: jsonb('criteria_met').$type<string[]>().notNull().default([]),
    mistakes: jsonb('mistakes').$type<string[]>().notNull().default([]),
    lessons: text('lessons').notNull().default(''),
    archivedAt: timestamp('archived_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    // One position per streak, or setup statistics count it twice. The
    // fallback case is invisible to an index; the service checks it.
    uniqueIndex('journal_entries_anchor_uq')
      .on(table.userId, table.anchorTradeId)
      .where(sql`anchor_trade_id is not null and archived_at is null`),
    index('journal_entries_user_idx').on(table.userId, table.archivedAt),
    index('journal_entries_setup_idx').on(table.setupId),
  ],
)

/**
 * The owner's annotations on a position's legs, plus the typed-in fills of
 * paper positions and of positions awaiting import. A linked leg's figures
 * always come from its trades; only its rating and note live here.
 */
export const journalLegs = pgTable(
  'journal_legs',
  {
    id: text('id').primaryKey(),
    journalId: text('journal_id')
      .notNull()
      .references(() => journalEntries.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    side: journalLegSideEnum('side').notNull(),
    date: date('date').notNull(),
    /** With `date`, keys the annotation to its derived leg on a linked position. */
    firstTradeId: text('first_trade_id').references(() => trades.id, { onDelete: 'set null' }),
    /** Typed-in legs only; a linked leg's time is its fills' `executed_at`. */
    executedAt: timestamp('executed_at', { withTimezone: true }),
    price: money('price'),
    quantity: money('quantity'),
    fee: money('fee'),
    /** 1–10: the execution, not the outcome. */
    rating: smallint('rating'),
    note: text('note'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('journal_legs_first_trade_uq')
      .on(table.journalId, table.firstTradeId)
      .where(sql`first_trade_id is not null`),
    index('journal_legs_journal_idx').on(table.journalId),
  ],
)

/** Chart screenshots, stored in a private Blob store and served only after sign-in. */
export const journalImages = pgTable(
  'journal_images',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    journalId: text('journal_id')
      .notNull()
      .references(() => journalEntries.id, { onDelete: 'cascade' }),
    legId: text('leg_id').references(() => journalLegs.id, { onDelete: 'set null' }),
    phase: journalImagePhaseEnum('phase').notNull(),
    /** 1D, 1h, 5m… */
    timeframe: varchar('timeframe', { length: 8 }),
    caption: text('caption').notNull().default(''),
    pathname: text('pathname').notNull(),
    thumbPathname: text('thumb_pathname'),
    contentType: text('content_type').notNull(),
    width: integer('width'),
    height: integer('height'),
    bytes: integer('bytes').notNull(),
    position: integer('position').notNull().default(0),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [index('journal_images_journal_idx').on(table.journalId, table.phase, table.position)],
)

// ── Push notifications ──────────────────────────────────────────────────────

/**
 * One row per subscribed browser.
 *
 * Primary-keyed by the endpoint itself rather than a synthetic id: the Push
 * API already hands out a globally unique URL per subscription, and nothing
 * ever needs to reference a subscription by anything else. Multiple rows
 * share a `userId` when the same person subscribes from more than one device.
 */
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    endpoint: text('endpoint').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    /** Informational only — lets a future screen show "iPhone", "Chrome" etc. */
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [index('push_subscriptions_user_idx').on(table.userId)],
)

/**
 * The action kind an exit plan last had a push sent for.
 *
 * Deliberately its own table rather than a column on `exitRules`: that
 * table's own header says every column there is a locked entry fact, edited
 * only through the deliberate typo-correction path in `updateExitRule`. This
 * value is the opposite of that — expected to change on nearly every webhook
 * delivery for every open plan — and keeping it structurally apart means
 * nothing in `lib/exit/rules.ts`'s `assess()` input path can ever join to it
 * by accident, which is what the framework's "replayed, never re-read" rule
 * for path-dependent state depends on. An absent row means "never evaluated",
 * the honest state for a plan created before this shipped or whose first bar
 * has not landed — a nullable sentinel column would express the same fact
 * less directly.
 */
export const exitActionState = pgTable('exit_action_state', {
  exitRuleId: text('exit_rule_id')
    .primaryKey()
    .references(() => exitRules.id, { onDelete: 'cascade' }),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  lastActionKind: exitActionKindEnum('last_action_kind').notNull(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
})

// ── Relations ───────────────────────────────────────────────────────────────

export const userRelations = relations(user, ({ many }) => ({
  trades: many(trades),
  dividends: many(dividends),
  notes: many(notes),
  importBatches: many(importBatches),
}))

export const instrumentRelations = relations(instruments, ({ many, one }) => ({
  trades: many(trades),
  dividends: many(dividends),
  price: one(priceCache, {
    fields: [instruments.id],
    references: [priceCache.instrumentId],
  }),
}))

export const tradeRelations = relations(trades, ({ one }) => ({
  instrument: one(instruments, {
    fields: [trades.instrumentId],
    references: [instruments.id],
  }),
  user: one(user, { fields: [trades.userId], references: [user.id] }),
  batch: one(importBatches, {
    fields: [trades.importBatchId],
    references: [importBatches.id],
  }),
}))

export const dividendRelations = relations(dividends, ({ one }) => ({
  instrument: one(instruments, {
    fields: [dividends.instrumentId],
    references: [instruments.id],
  }),
}))

export type DbTrade = typeof trades.$inferSelect
export type NewDbTrade = typeof trades.$inferInsert
export type DbInstrument = typeof instruments.$inferSelect
export type DbDividend = typeof dividends.$inferSelect
export type DbNote = typeof notes.$inferSelect
export type NewDbNote = typeof notes.$inferInsert
export type DbPriceCache = typeof priceCache.$inferSelect
export type DbPriceOverride = typeof priceOverrides.$inferSelect
export type DbExitRule = typeof exitRules.$inferSelect
export type NewDbExitRule = typeof exitRules.$inferInsert
export type DbExitFeedBar = typeof exitFeedBars.$inferSelect
export type DbExitFeedDelivery = typeof exitFeedDeliveries.$inferSelect
export type DbExitSettings = typeof exitSettings.$inferSelect
export type DbPushSubscription = typeof pushSubscriptions.$inferSelect
export type DbExitActionState = typeof exitActionState.$inferSelect
