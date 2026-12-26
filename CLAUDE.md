# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev          # Vite dev server on :3000
npm run build        # production build → .output/ (Nitro; Vercel consumes this)
npm start            # serve the build (node .output/server/index.mjs)

npm test             # vitest run — the fast suite, run after every change
npm run test:watch
npm run test:db      # real Postgres in a container; needs Docker or Podman
npm run check:offline  # builds, then drives the service worker in Chromium; needs .env
npm run typecheck    # tsc --noEmit
npm run lint         # eslint . (type-aware; must be clean)
npm run lint:fix

npm run db:generate  # drizzle-kit generate — after editing db/schema.ts
npm run db:push      # apply to DATABASE_URL
npm run db:studio
```

`drizzle/meta/` is committed on purpose — it is the snapshot `db:generate` diffs
against, and ignoring it is what let the folder drift until `generate` proposed
recreating tables that already existed. `drizzle/0000_baseline.sql` is the
current schema, already applied; `drizzle/archive/` holds the superseded files.
The database is built by `db:push`, not by replaying migrations — there is no
`__drizzle_migrations` table.

Single test file / single test:

```bash
npm test -- src/lib/pnl/engine.test.ts
npm test -- -t "uses moving weighted average, not FIFO"
```

One-off scripts run through `vite-node` (or `npx tsx --env-file=.env`) so the `~` alias
and `.env` resolve: `npm run report`, `npm run seed`, and the ad-hoc reports in
`src/scripts/`.

**Verification loop for any change: `npm run typecheck && npm run lint && npm test`.**
All three must pass, and lint must be warning-free — `npx eslint src --max-warnings=0`
is the check actually used. `npm run lint:fix` handles import ordering, which is the
usual source of warnings.

`npm run test:db` is separate on purpose. `*.db.test.ts` starts a throwaway
Postgres via testcontainers and builds it from `drizzle/0000_baseline.sql`, which
takes seconds rather than milliseconds — the verification loop above is run after
every change and has to stay fast enough that nobody skips it. Those tests cover
what only a real server can answer, chiefly whether `on conflict … do update …
where` actually refuses a stale write. They **skip themselves** when no container
runtime is present, so the command is safe to run anywhere. Podman needs no
configuration: the socket is found and `DOCKER_HOST` set automatically, and Ryuk
is disabled because its socket bind-mount cannot work on macOS.

### Tests depend on real, gitignored data

`csv/` holds the owner's actual Rakuten exports and is gitignored. `src/lib/import/loadFixtures.ts`
reads it directly — these are the only meaningful fixtures, because synthetic data does not
reproduce the quirks the code exists to handle. **Without `csv/`, 62 tests across 12 files fail.**
A fresh clone cannot run the suite until those exports are restored.

## Architecture

Data flows one way, and the engine is the single source of truth:

```
Shift-JIS CSV → parser → NormalizedTrade[] → runEngine() → server fn → route loader → UI
```

**`src/lib/` is pure and DB-free.** Parsers, the P&L engine, NISA quota, tax, and stats are
plain functions over plain data with no database or network access. This is what makes them
testable against the real CSVs without a DB. Keep it that way.

**The UI never does financial arithmetic.** Server functions in `src/server/` return
already-formatted strings (`Decimal` → string) and the components only render them.
`src/components/format.ts` is display-only — the comment there is load-bearing.

### Key modules

| Path | Role |
|---|---|
| `src/lib/domain/types.ts` | `NormalizedTrade`, `AccountType`, `TradeSide`, shared constants |
| `src/lib/import/tradeHistory.ts` | `detectFormat` + the three trade parsers |
| `src/lib/import/torizan.ts` | month-end statements: dividends, snapshots, cash |
| `src/lib/pnl/engine.ts` | `runEngine` — cost basis and realized events |
| `src/lib/pnl/markets.ts` | the JPY-account / USD-account split the dashboard and calendar total through |
| `src/db/import.service.ts` | two-phase `previewImport` / `commitImport` |
| `src/db/importFiles.service.ts` | the imported CSVs themselves, saved in the import's transaction, one per distinct content |
| `src/lib/pnl/statementCheck.ts` / `src/db/statementCheck.service.ts` | saved statements' month-end holdings against the trades, on the Import page |
| `src/server/screens.ts` | one server fn per screen; calls `runEngine` via `engineFor()` |
| `src/server/engine.ts` | `engineFor` — trades + engine, kept out of client-reachable modules |
| `src/lib/exit/rules.ts` | swing-trade exit framework — stops, targets, trail, recommendation |
| `src/lib/exit/calendar.ts` | JP/US trading-day calendars, derived from the statutory rules |
| `src/routes/api/tv/$secret.ts` | TradingView webhook — the only unauthenticated route |
| `src/server/middleware.ts` | `authed` (composes `sameOrigin`) — supplies typed `context.userId` |
| `src/start.ts` | global request/function middleware — **holds CSRF**, plus tracing and the slow-call alarm |
| `src/lib/observability/scrub.ts` | the single gate for everything reported to Sentry — pure, unit-tested |
| `src/lib/offline/policy.ts` | what the service worker saves, never touches, and expires — pure, unit-tested |
| `src/sw/sw.ts` | the service worker's event glue; bundled by the `serviceWorker()` plugin |
| `src/lib/playbook/streaks.ts` | holding streaks — what a Playbook position *is*; anchors, legs, linking |
| `src/lib/playbook/score.ts` / `stats.ts` / `paper.ts` | position score, setup statistics, paper results — never stored |
| `src/db/playbook.service.ts` | setups, positions and leg annotations; only anchors and annotations are stored |
| `src/lib/playbook/position.ts` | one position as the screens read it — status, result, R, score — and the shared note |
| `src/lib/playbook/plan.ts` | a plan's levels before there is a plan: the dialog's preview and every static plan |
| `src/server/playbookView.ts` | the Playbook's reads, kept out of client-reachable modules like `server/engine.ts` |
| `src/components/playbook/SetupFields.tsx` / `SetupDialog.tsx` | a setup's form, one row per criterion so a rename keeps its id; create, edit and archive |
| `src/components/playbook/RankedTrades.tsx` | a setup's best and worst trades, one `ImageGallery` per trade |
| `src/server/exitPosition.ts` | a plan's holding facts and `evaluateExitRule`, for the Playbook |
| `src/db/imageStore.ts` | the one place that stores images: `put` / `get` / `del` over Blob, local disk or disabled |
| `src/lib/playbook/images.ts` | magic bytes, the upload cap, pathnames, grouping, placeholder wording — pure and client-safe |
| `src/server/imageResponse.ts` | what `/api/images/$id` answers: session, ownership, headers |
| `src/components/playbook/heldImages.ts` | images waiting to upload or that failed; shared by the dialog and the position page, memory only |
| `src/components/playbook/ImageGallery.tsx` / `ImageLightbox.tsx` | thumbnails and the lightbox layer; know nothing about positions |
| `src/components/playbook/LivePlanFigures.tsx` | a live plan's levels and facts in full, on the position page |
| `src/components/exits/` | what the Playbook and Settings share from the framework: `ExitLadder`, `ExitFlags`, `ExitSettingsForm`, `WebhookWarning` |
| `src/routes/_authed/exits.tsx` | a redirect to `/playbook`, for bookmarks and notifications already sent |

Every server function touching user data must `.middleware([authed])`. The typed
`context.userId` means a handler that forgets the check does not compile.

**A module exporting a server function must not export anything else that touches the
database, and nothing reachable from a `.validator()` may import a server-only module.**
Start strips handler bodies from the client stub, but an exported helper is not droppable
and validators run in the browser by design — and Rollup then preserves the imported
module's side effects regardless. One exported helper put `pg`, `drizzle-orm` and the
schema in the client bundle; `iconv-lite` arrived the same way through a validator and
crashed every page on `Buffer`. `noServerCodeInClient()` in `vite.config.ts` fails the
client build if it recurs. See `docs/server-only-modules.md`.

Routes are file-based under `src/routes/`. `_authed.tsx` guards its children in `beforeLoad`,
so an unauthenticated visitor is redirected before any loader hits the database. Filter and
sort state lives in typed search params, not component state.

## Domain rules that are easy to get wrong

These cost real debugging time and are enforced by tests — read `PLAN.md` for the full
derivation and sources.

- **Cost basis is 移動平均法** (moving weighted average), which Japanese tax rules require.
  FIFO produces different, and for filing purposes wrong, numbers. There is consequently
  **no link between an individual buy and an individual sell** — units are fungible within a pool.
- **A Japanese stock's average cost per share is rounded *up* to the whole yen** (1円未満切り上げ)
  once each day's buys are in, and the pool carries the rounded figure. Every September 2026
  JP sell matches Rakuten's 実現損益 to the yen with it; at ¥160 a share it was ¥2,930 on one
  sell without. Funds and US stocks stay exact — unverified against the broker.
- **Pools are keyed `(symbol × accountType)`.** The same ticker in 特定 and NISA is two
  independent tax lots; commingling corrupts both P&L and the NISA quota.
- **Money is `Decimal` (decimal.js) everywhere, never a float.** `Decimal.set({ precision: 40 })`
  in the engine. DB columns are `numeric(24,8)`. JPY results are rounded to whole yen via `toYen`.
- **Fund prices (基準価額) are quoted per 10,000 口** and divided down at parse time. Display
  code multiplies back up.
- **`税金等` in the JP CSV is consumption tax on commission, not capital gains tax.**
  Capital-gains withholding appears in no export and is estimated.
- **Tax year is the calendar year on a 受渡日 (settlement-date) basis**, not the trade date and
  not April–March. Rate is 20.315%.
- **Unsettled rows carry `受渡金額 = "-"`** — the amount must be derived and `isSettled` set false.
- **`再投資` rows are zero-cash buys** that add units *and* cost basis.
- **Within one 約定日 the engine takes opens first**, because no export carries an
  execution time. A user can set the real order of a day from the calendar or
  the import preview (`trades.day_sequence`). It is honoured per pool-day, only
  when *every* trade of that pool on that date has one — per pool, so the
  account filter cannot change the result — and a re-dated, date-edited or
  restored trade loses its place. An order that leaves a day's closes shorter
  of units than before is refused before writing. Rakuten itself counts a day's
  buys first (SOXL and 5713 in September 2026 both show it), so a hand-set order
  moves a day's figures away from the broker's.
- **`trades.executed_at` is an optional instant the owner types in JST** on the
  import preview or the Trades edit row (`lib/import/executionTime.ts`) — never
  for funds. It only *suggests* a day's order: the order is still confirmed by
  hand and stored in `day_sequence`, which the engine alone reads. An input is
  written only if the owner changed it (`timeEdit`), and a restated time before
  midnight JST reads as −1 day against its new 約定日. It survives
  restatement and settlement because those updates name their columns; a day
  regrouped at settlement carries it over only when every replaced fill shared it.
- **A Playbook position is one holding streak; its trades, status and result are derived on
  read, never stored.** Only the anchor (the streak's first opening trade id) and the owner's
  annotations are. A regrouped-away anchor falls back to the pool's streak starting on the stored
  `entryDate` (or where Rakuten re-dates it, for US — `isRestatement`); failing both the position says so rather than guessing.
  `openEntryStreaks` reads off the same `holdingStreaks`, so "flat" has one definition.
- **Chart images are private and online-only.** Bytes decide the type (`checkUpload`), never the
  declared one, and image plus thumbnail cap at 3 MB decoded, so base64 stays under Vercel's 4.5 MB
  body limit; `MAX_FILE_BYTES` would not. `/api/images/$id` is `private, no-store`, because the
  browser's HTTP cache cannot be wiped on sign-out, and answers a missing image and someone else's
  identically. Row deletes run first and `del()` follows in `waitUntil`, including for a position's
  cascade, whose pathnames are read in the transaction: a leftover file costs a few hundred KB, a
  row pointing at nothing is a broken image. Archiving keeps them. Only the route touches the store,
  so a storage outage is a placeholder in a slot and never a failed render.
- **A filed plan reads its own position, not its pool.** `holdingFacts` takes shares from the
  position's streak once linked and its typed legs while awaiting import (`planShares`), for all
  callers of `evaluateExitRule`. Otherwise a position opened from scratch reads
  `POSITION_CLOSED` until its trades arrive.
- **Setup statistics count live positions only, and real and paper apart.** An archived position
  counts nowhere and shows on no screen, as on `/playbook`. An archived setup leaves the Setups page
  and takes no new positions, but its positions keep it, and its name is free for a new one: the
  lists that choose a setup offer it as `Name (archived)` only where a position is still under it. A
  real result is compared in yen, so a dollar gain the currency took back is not a win.
- **A trade's note in a live real position is its leg's** (`sharedNotes`, `saveTradeNote`). It reads
  as its fills' memos until the owner writes one, nothing is copied, and an emptied note is stored
  as `''` so the memos do not come back. Archiving or deleting the position shows the memo again.
  Writing a note never marks a trade edited — on Trades too, where the memo no longer goes through
  `updateTrade`.
- **A position's account size is in its own currency**, because the risk rating compares it with
  prices. Settings holds yen; a US position's prefill converts at today's rate and locks when filed.
- **A US close is shown in dollars as Rakuten shows it**: the sale (約定代金) less
  the cost of those shares *including* buy commission, sell commission not taken
  off (`lib/pnl/usdResult.ts`) — all nine September 2026 US closes match to the
  cent. Its yen, in brackets, is the engine's: each trade at its own day's rate,
  currency move and both commissions included. **Totals are in that yen**: the
  dashboard and calendar split through `lib/pnl/markets.ts` into the JPY account
  (JP stocks and funds, yen) and the USD account (dollars, with its yen), and add
  the two yen figures. An open US position is still valued at today's rate
  (`lib/pnl/positionValue.ts`) — it has no sale rate yet.
- **A dollar dividend's tax is worked out in yen at MUFG's TTB for its pay date**
  (`withholdingInYen`, `fetchUsdTtb`), stored with the rate by `db/dividendRates.service.ts` after
  the import commits, never inside it. The site answers a day it has no rates for with *today's*
  page, so its "As of" date is always checked. A payout with no rate yet is out of every yen total
  (`yenOf` is null) and retried on the next import or price refresh.
- **A NISA frame belongs to the year a buy settles in** (受渡日), as Rakuten counts it: a December
  buy that settles in January is charged to the new year (`quotaDate`).
- **旧NISA is a separate system** and is excluded from the ¥18M lifetime cap.
- **Exit-rule entry facts are locked**: `initialStop`, R and Target 1 are fixed from the
  entry-date ATR *and the stop/target multiples stored on the plan*, never re-read from
  settings — otherwise changing a multiple reprices every open position. Everything
  path-dependent (highest close, Target 1 latch, the ratcheting trail) is *replayed* from
  stored bars rather than mutated — a poisoned high-water mark on a one-way ratchet is
  uncorrectable. Trading-day maths compares exchange-local dates on both sides. See
  `docs/exit-rules.md`.

`src/lib/pnl/reconcile.test.ts` replays the engine against 10 month-end 取引残高報告書
snapshots. It is the strongest correctness check in the repo — a cost-basis or ordering bug
that would survive an end-state comparison fails here at the month it starts.

## Import pipeline

`detectFormat` classifies by header row into six formats, and they are **not** interchangeable:

- `JP` / `US` / `INVST` — the `tradehistory` exports. **The only source of trades.**
- `DIVIDENDS` — the 配当金・分配金・利金 list, `dividendlist_*.csv` (マイメニュー → 配当金・分配金・利金). Every payout with
  Rakuten's own account, gross, tax and rate, US shares included; the only source of those.
- `TORIZAN` — 取引残高報告書. Position snapshots and cash, plus the net of most dividends.
- `TORIHOU` / `GAIKABU` — daily statements. **Deliberately rejected**; they duplicate the trade
  history. Uploading one yields 0 trades and an explanatory error.

The 取引残高報告書 comes from 楽天証券 → マイメニュー → 取引報告書等（電子書面）, with
書面の種類 set to **取引残高報告書** — one CSV per month, not the PDF. The other kinds on
that menu are not imported: 特定口座年間取引報告書 is the yearly tax summary, and
外国株式 [配当金・還付金]のお知らせ is the US dividend notice.

**A payout can arrive from both the dividend list and a statement**, which share no key.
`planImport` pairs them on pay date, kind, currency and net amount: the list updates the
statement's row in place (`is_stated`), and a statement arriving later adds nothing. A stated row
is never attributed or given a rate again. 外国税額 is `foreign_tax_jpy`, always yen, and is taken in
NISA too, so a net is gross less all three taxes.

Dedupe is `sourceRowHash`, unique per `(userId, sourceRowHash)`. The hash includes a **per-file
occurrence ordinal** because one order is often filled as several byte-identical executions —
without it, real trades silently collapse into one. Re-importing an overlapping export is safe.

**Rakuten restates US fills after settlement**, and the trade date is in that hash. A US trade
exported before it settles is dated by its *US* trading day and priced at a provisional FX rate;
later exports date the same fill by the JST day, moved to a Tokyo business day, and carry the settlement rate. The
hash therefore stops matching and the fill is stored twice — which is how CAG, BABA and SEDG
each ended up with two identical sells in September 2026, and how the engine came to warn
`close with no open position` on the copy. `planImport` makes a second pass for this: a row
whose hash is unknown but which matches a stored row on symbol, account, side, quantity, price
and **受渡日**, whose 約定日 is the next day or the next Tokyo business day (a Friday session is
re-dated to the Monday, past a holiday if there is one), is the same execution and *updates* that
row rather than being inserted. 受渡日 is the anchor because settlement is T+n business days
from the trade date, so two genuinely distinct fills cannot share one. The later date wins; an
older export arriving afterwards is skipped rather than allowed to revert the row.

**A matched hash is not always a duplicate.** A row exported before it settles is provisional:
a JP row has no commission and `受渡金額 = "-"`, a US row the rate of the moment rather than
the day's settled one. When a later file is final for a stored row — settled in the file and
not in storage, or exported after its 受渡日 with different figures — `planImport` returns it in
`settledTrades` and the commit updates its money in place. Settlement can also regroup a day's
fills (8729 on 2026-09-15: 1,000 + 800 + 2,600 intraday, 1,800 + 2,600 settled); where a file
lists a day's fills as settled, stored fills of that day still unsettled that it no longer
lists are `supersededTrades`, soft-deleted. Until this, 34 JP rows sat at ¥0 commission.

**A fund has no code, so its name is its identity**, folded by `fundAliases` as a file is parsed. An alias
does not reach rows already stored, so each commit first moves them (`foldRenamedFunds`); without it the
dollar MMF split into two pools, one holding 907,316 口 the other had sold.

**Every imported CSV is kept** (`import_files`), byte for byte, until the owner deletes it on the
Import page; an old export with nothing new in it can be uploaded just to be kept. Downloading one
is a POST, because the service worker saves GETs. A statement's holdings never create an instrument:
they point at the traded one their shortened name resolves to, or at none.

**The Import page checks every saved statement against the trades**, by 受渡日 and both ways: a holding sold in
full is not printed, so only the reverse look finds one the app still counts. It re-reads the files, not
`position_snapshots`, which lacks whatever an older parser skipped. A holding row that cannot be read is an
error, never dropped, because it would read as sold.

Deletes are soft (`deletedAt`), because a hard delete would let the next import resurrect the
row via a hash that no longer exists. Manual trades are salted `MANUAL` so an import can never
match one; editing an imported trade keeps its original hash so a re-import does not revert
the correction.

## Conventions

- Import alias `~/*` → `src/*` (tsconfig + vitest + vite all configured).
- **SCSS Modules + Radix primitives.** No Tailwind, no shadcn. Dark theme only.
  All color goes through `var(--color-*)` / `var(--chart-*)` tokens in `src/styles/_tokens.scss`
  — no hardcoded hex in `*.module.scss`. Money columns use the `tabular-nums` mixin.
- ESLint is **pinned to 9** (react + jsx-a11y do not support 10) and runs type-aware rules:
  `no-unsafe-*` and `no-floating-promises` are errors. a11y rules are errors, not warnings.
- Comments explain *why*, especially where a subtle domain rule or a past bug drove the code.
  Match that density; do not add narration.

## Environment

See `SETUP.md` for the full checklist. `.env` keys: `DATABASE_URL` (Neon **pooled** `-pooler`
host), `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
`ALLOWED_EMAIL` (hard allowlist — empty fails closed), `FINNHUB_API_KEY`,
`TRADINGVIEW_WEBHOOK_SECRET` (24+ chars; forms the `/api/tv/<secret>` path — unset disables
the exit-rules feed rather than failing), `SENTRY_DSN` / `VITE_SENTRY_DSN` (unset disables
reporting; the `VITE_` half is inlined at build time, so changing it on Vercel needs a
redeploy), `BLOB_STORE_ID` (set by connecting the private Blob store; authenticates by OIDC on Vercel, and
nothing goes in `.env`) or `BLOB_READ_WRITE_TOKEN` (optional static token, to reach the real store
from a local run — never `vercel env pull`, which replaces `.env`). With neither, images go to a
gitignored `.images/` locally and are disabled on Vercel,
and build-only `SENTRY_ORG` / `SENTRY_PROJECT` / `SENTRY_AUTH_TOKEN` for source maps.

Price providers degrade rather than throw: Finnhub (US only) → JP scrape (Yahoo, then
kabutan) → manual override → stale cache. Nothing in `src/lib/prices/providers.ts` may
throw; a pricing outage must never break a render. Yahoo rate-limits by IP and returns
429 under light use, so the second JP source is load-bearing, not decorative.
`hasQuotableTicker` gates the whole chain — funds are named, not coded, in every Rakuten
export, so they are skipped rather than attempted and never count as a provider failure. Settings → *Check connections* probes each source live and
distinguishes a missing key from a rate limit.

## Observability

Errors and slow paths go to **Sentry**, never to Postgres. Vercel is on the hobby
plan, where runtime logs last one hour — see `docs/observability.md` for the full
rationale.

- **Unset `SENTRY_DSN` disables it**, exactly as `TRADINGVIEW_WEBHOOK_SECRET`
  disables the feed. Nothing in `src/lib/observability/report.ts` may throw, the
  same contract `lib/prices/providers.ts` has: reporting a failure must not become
  one, least of all on the TradingView route where a 5xx is retried.
- **Everything reported passes through `src/lib/observability/scrub.ts`**, wired
  into all four hooks — `beforeSend`, `beforeSendTransaction`, `beforeBreadcrumb`
  and `beforeSendMetric`.
  No bodies, cookies, headers, user, `extra`, or URL query strings (filter state
  describes the holdings). The TradingView secret is in the URL *path*, so it is
  redacted by path segment — Sentry names transactions after the URL and it would
  otherwise appear in issue titles. Never put a monetary amount in a tag, span
  attribute or message; amounts are excluded by construction, not by a filter.
- **`src/start.ts` now owns CSRF protection.** `createStartHandler` applies its
  own CSRF middleware *only* while no start instance exists, so creating that file
  moved the responsibility to us for all 28 server functions — and dropping it is
  silent in production. Keep the `filter`, or `/api/tv/$secret` starts answering
  403 to every delivery. `src/start.test.ts` guards both.
- **There are no automatic database spans.** Nitro inlines `pg`, so OpenTelemetry
  has nothing to patch. Database and engine time is measured by hand in
  `src/server/engine.ts`; if you want a new hot path visible, add the span.
- Tracing is sampled at 5% to fit the span quota. Durations are **not** spans:
  every server function and every web vital is a `metrics.distribution`, and
  metrics are off unless `enableMetrics: true` is set in both instrument files.
  Metric items are *not* aggregated — volume scales 1:1 with calls, and it fits
  only because that quota is counted in bytes. The threshold alarms in
  `src/start.ts` and `VitalsAlarm` stay as error events on top, because a chart
  does not page anyone.

## Offline (PWA)

The app installs to a home screen and keeps a copy of each screen opened, for
reading offline. Holdings stored on a device are a privacy decision, so the
rules are strict:

- **`src/lib/offline/policy.ts` decides, and is unit-tested**; `src/sw/sw.ts`
  is event glue. Only GET page loads and GET `/_serverFn` calls are saved.
  POSTs and `/api/*` (Better Auth, the TradingView webhook) are never
  intercepted, and a redirect is never saved — it would file the sign-in page
  under a screen.
- **A saved copy is used only when the fetch rejects**, never for a slow or 5xx
  answer, and whatever it shows must say so. `OfflineBanner` shows the saved
  time. Data learns it from a worker message; a page, which the worker serves
  unmodified, from the render time the root loader puts in every page
  (`pnl-rendered-at`) — read before hydration, a page rendered over two minutes
  ago by the phone's clock is a saved copy.
- **Saved copies are wiped** on sign-out (before calling `signOut`, so it works
  with no network), whenever `/signin` renders, whenever the app's code changes
  (cache names carry a hash of the build's asset list), and past 30 days — swept
  each time the worker starts, and refused on read.
- **Edits fail offline rather than queue.** Mutations use `networkMode:
  'always'` and the `MutationCache` in `router.tsx` announces the failure.
  Queries use `'offlineFirst'` so they reach the worker instead of pausing, and
  one with no saved copy and no data throws to `ErrorPage`, which says the
  screen was not saved — rendering on would show a false empty state — and
  reloads it when the connection returns.
- **The worker is its own bundle**, emitted by the `serviceWorker()` plugin in
  `vite.config.ts`, with its own `src/sw/tsconfig.json` for WebWorker types —
  `npm run typecheck` checks both. It is not registered under `npm run dev`;
  try it with `npm run build && npm start` on localhost.
- **`npm run check:offline` is the worker's end-to-end check**, and manual for
  the reason `test:db` is: it builds, serves `.output` with `.env`, and drives
  Chromium (`npx playwright install chromium` once), stopping the server
  mid-run so offline is a real refused connection. The unit tests pin the
  policy; only this shows the worker applying it — run it after touching
  `src/sw/`, `src/lib/offline/` or the plugin.
- Icons are drawn by `npm run icons` (`scripts/generate-icons.mjs`). Change the
  mark there, not in the PNGs.

`PLAN.md` is the original design document with the full rationale and validation strategy.
