/**
 * Storage for the Playbook: setups, positions and their leg annotations.
 *
 * Only what the owner states is stored — the anchor that says which holding
 * streak a position is, and the annotations. Which trades belong to it, its
 * status and its result are derived from the trade history on every read by
 * `lib/playbook/streaks.ts`; this module only hands that function its inputs.
 *
 * Every query is scoped by `userId`, child tables included, so an id straight
 * from a request body that belongs to someone else matches nothing. An id
 * stored as a value matches no `where`, and the foreign keys do not know the
 * owner, so those are checked with `setupProblem` and `ownsTrade` before writing.
 */
import { randomUUID } from 'node:crypto'
import { waitUntil } from '@vercel/functions'
import Decimal from 'decimal.js'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import {
  correctedEntryFacts,
  createExitRule,
  ExitPlanRefused,
  listExitRules,
  type ExitRuleInput,
  type ExitRuleRecord,
} from './exit.service'
import { del, imageStoreMode, put } from './imageStore'
import { decOrNull, idFor, instrumentId, toInstrumentRow } from './mappers'
import { exitRules, instruments, journalEntries, journalImages, journalLegs, setups, trades } from './schema'
import { listTrades, setTradeJournal, type TradeRecord } from './trades.service'
import { db } from './index'
import type { AccountType, AssetClass, Currency } from '~/lib/domain/types'
import { reportError } from '~/lib/observability/report'
import { checkUpload, imagePathnames } from '~/lib/playbook/images'
import { sharedNotes, type SharedNote } from '~/lib/playbook/position'
import {
  holdingStreaks,
  isOpen,
  legsOf,
  linkCandidates,
  linkedPlanDate,
  pairTypedLegs,
  resolvePosition,
  streakOfPlan,
  type HoldingStreak,
  type StreakTrade,
} from '~/lib/playbook/streaks'
import type { Criterion, ExtraTarget, ImagePhase, JournalKind, LegSide } from '~/lib/playbook/types'
import { extraTargetsProblem, ratingProblem } from '~/lib/playbook/validate'

export type PlaybookResult<T = string> = { ok: true; value: T } | { ok: false; message: string }

const fail = (message: string): { ok: false; message: string } => ({ ok: false, message })

/**
 * Why a position cannot be filed under this setup, if it cannot: it is someone
 * else's, or archived. A position may stay under a setup archived since it was
 * filed, so saving its other fields is not refused; `journalId` names that position.
 */
export async function setupProblem(userId: string, setupId: string, journalId?: string): Promise<string | null> {
  const [setup] = await db
    .select({ archivedAt: setups.archivedAt })
    .from(setups)
    .where(and(eq(setups.userId, userId), eq(setups.id, setupId)))
  if (!setup) return 'That setup no longer exists.'
  if (!setup.archivedAt) return null
  if (journalId) {
    const [entry] = await db
      .select({ setupId: journalEntries.setupId })
      .from(journalEntries)
      .where(and(eq(journalEntries.userId, userId), eq(journalEntries.id, journalId)))
    if (entry?.setupId === setupId) return null
  }
  return 'That setup has been archived. Choose another.'
}

/** Soft-deleted rows count: a regrouped fill is still the owner's to refer to. */
async function ownsTrade(userId: string, id: string): Promise<boolean> {
  const [row] = await db
    .select({ id: trades.id })
    .from(trades)
    .where(and(eq(trades.userId, userId), eq(trades.id, id)))
  return row !== undefined
}

// ── Setups ──────────────────────────────────────────────────────────────────

export interface SetupRecord {
  id: string
  name: string
  description: string
  criteria: Criterion[]
  archivedAt: Date | null
}

export interface SetupInput {
  name: string
  description: string
  /** A criterion without an id is new; one with an id keeps its ticks. */
  criteria: { id?: string; text: string }[]
}

const newId = (kind: string) => idFor(kind, randomUUID())

function cleanCriteria(criteria: SetupInput['criteria']): Criterion[] {
  return criteria
    .map((criterion) => ({ id: criterion.id ?? newId('criterion'), text: criterion.text.trim() }))
    .filter((criterion) => criterion.text !== '')
}

export async function listSetups(userId: string, includeArchived = false): Promise<SetupRecord[]> {
  const conditions = [eq(setups.userId, userId)]
  if (!includeArchived) conditions.push(isNull(setups.archivedAt))
  const rows = await db
    .select()
    .from(setups)
    .where(and(...conditions))
    .orderBy(asc(setups.name))
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    criteria: row.criteria,
    archivedAt: row.archivedAt,
  }))
}

/**
 * Checked explicitly before writing, as `createExitRule` does, so a clash is a
 * message rather than a raw 23505 from the partial index. Two writes can still
 * race past this, which `isNameClash` catches.
 */
async function nameTaken(userId: string, name: string, exceptId?: string): Promise<boolean> {
  const rows = await db
    .select({ id: setups.id })
    .from(setups)
    .where(and(eq(setups.userId, userId), eq(setups.name, name), isNull(setups.archivedAt)))
  return rows.some((row) => row.id !== exceptId)
}

/** Drizzle wraps pg's error, so the constraint is on its cause. */
function isNameClash(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const cause = error.cause as { code?: string; constraint?: string } | undefined
  return cause?.code === '23505' && cause.constraint === 'setups_active_name_uq'
}

const nameClash = (name: string) => fail(`There is already a setup called ${name}.`)

export async function createSetup(userId: string, input: SetupInput): Promise<PlaybookResult> {
  const name = input.name.trim()
  if (name === '') return fail('A setup needs a name.')
  if (await nameTaken(userId, name)) return nameClash(name)
  const id = newId('setup')
  try {
    await db.insert(setups).values({
      id,
      userId,
      name,
      description: input.description.trim(),
      criteria: cleanCriteria(input.criteria),
    })
  } catch (error) {
    if (isNameClash(error)) return nameClash(name)
    throw error
  }
  return { ok: true, value: id }
}

export async function updateSetup(userId: string, id: string, input: SetupInput): Promise<PlaybookResult> {
  const name = input.name.trim()
  if (name === '') return fail('A setup needs a name.')
  if (await nameTaken(userId, name, id)) return nameClash(name)
  try {
    // An archived setup is history: its name is no longer reserved, so an edit
    // could not be checked against the live ones it would have to stand beside.
    const [row] = await db
      .update(setups)
      .set({ name, description: input.description.trim(), criteria: cleanCriteria(input.criteria), updatedAt: new Date() })
      .where(and(eq(setups.userId, userId), eq(setups.id, id), isNull(setups.archivedAt)))
      .returning({ id: setups.id })
    return row ? { ok: true, value: row.id } : fail('That setup no longer exists.')
  } catch (error) {
    if (isNameClash(error)) return nameClash(name)
    throw error
  }
}

/** Kept, not deleted: its positions still name it. Archiving frees the name. */
export async function archiveSetup(userId: string, id: string): Promise<void> {
  await db
    .update(setups)
    .set({ archivedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(setups.userId, userId), eq(setups.id, id), isNull(setups.archivedAt)))
}

// ── Positions ───────────────────────────────────────────────────────────────

export interface JournalLegRecord {
  id: string
  side: LegSide
  date: string
  firstTradeId: string | null
  executedAt: Date | null
  price: Decimal | null
  quantity: Decimal | null
  fee: Decimal | null
  rating: number | null
  note: string | null
}

export interface JournalEntryRecord {
  id: string
  kind: JournalKind
  setupId: string | null
  instrumentId: string
  symbol: string
  name: string
  assetClass: AssetClass
  currency: Currency
  accountType: AccountType | null
  entryDate: string
  anchorTradeId: string | null
  stopPrice: Decimal | null
  target1Price: Decimal | null
  extraTargets: ExtraTarget[]
  accountEquity: Decimal | null
  riskRatingOverride: number | null
  criteriaMet: string[]
  mistakes: string[]
  lessons: string
  archivedAt: Date | null
  legs: JournalLegRecord[]
}

function toLeg(row: typeof journalLegs.$inferSelect): JournalLegRecord {
  return {
    id: row.id,
    side: row.side,
    date: row.date,
    firstTradeId: row.firstTradeId,
    executedAt: row.executedAt,
    price: decOrNull(row.price),
    quantity: decOrNull(row.quantity),
    fee: decOrNull(row.fee),
    rating: row.rating,
    note: row.note,
  }
}

export async function listJournalEntries(
  userId: string,
  { includeArchived = false, ids }: { includeArchived?: boolean; ids?: string[] } = {},
): Promise<JournalEntryRecord[]> {
  const conditions = [eq(journalEntries.userId, userId)]
  if (!includeArchived) conditions.push(isNull(journalEntries.archivedAt))
  if (ids) {
    if (ids.length === 0) return []
    conditions.push(inArray(journalEntries.id, ids))
  }
  const rows = await db
    .select({ entry: journalEntries, instrument: instruments })
    .from(journalEntries)
    .innerJoin(instruments, eq(journalEntries.instrumentId, instruments.id))
    .where(and(...conditions))
    .orderBy(asc(journalEntries.entryDate))
  if (rows.length === 0) return []

  const legRows = await db
    .select()
    .from(journalLegs)
    .where(
      and(
        eq(journalLegs.userId, userId),
        inArray(
          journalLegs.journalId,
          rows.map((row) => row.entry.id),
        ),
      ),
    )
    .orderBy(asc(journalLegs.date), asc(journalLegs.createdAt))
  const legsBy = new Map<string, JournalLegRecord[]>()
  for (const row of legRows) {
    const list = legsBy.get(row.journalId) ?? []
    list.push(toLeg(row))
    legsBy.set(row.journalId, list)
  }

  return rows.map(({ entry, instrument }) => ({
    id: entry.id,
    kind: entry.kind,
    setupId: entry.setupId,
    instrumentId: entry.instrumentId,
    symbol: instrument.symbol,
    name: instrument.name,
    assetClass: instrument.assetClass,
    currency: instrument.currency,
    accountType: entry.accountType,
    entryDate: entry.entryDate,
    anchorTradeId: entry.anchorTradeId,
    stopPrice: decOrNull(entry.stopPrice),
    target1Price: decOrNull(entry.target1Price),
    extraTargets: entry.extraTargets,
    accountEquity: decOrNull(entry.accountEquity),
    riskRatingOverride: entry.riskRatingOverride,
    criteriaMet: entry.criteriaMet,
    mistakes: entry.mistakes,
    lessons: entry.lessons,
    archivedAt: entry.archivedAt,
    legs: legsBy.get(entry.id) ?? [],
  }))
}

export async function getJournalEntry(userId: string, id: string): Promise<JournalEntryRecord | null> {
  const [entry] = await listJournalEntries(userId, { includeArchived: true, ids: [id] })
  return entry ?? null
}

/** Stored trades as streaks read them: id, stored time and memo alongside each. */
export const toStreakTrades = (records: readonly TradeRecord[]): StreakTrade[] =>
  records.map((record) => ({
    id: record.id,
    trade: record.trade,
    executedAt: record.executedAt,
    memo: record.memo,
  }))

/** Every streak in the user's history, each trade carrying its stored time. */
export async function streaksFor(userId: string): Promise<HoldingStreak[]> {
  return holdingStreaks(toStreakTrades(await listTrades(userId)))
}

/**
 * The anchors of streaks that live real positions resolve to — by anchor or
 * by the entry-date fallback, which the partial unique index cannot see.
 */
export function claimedStreaks(
  entries: readonly JournalEntryRecord[],
  streaks: readonly HoldingStreak[],
  exceptId?: string,
): Set<string> {
  const claimed = new Set<string>()
  for (const entry of entries) {
    if (entry.id === exceptId || entry.kind !== 'REAL' || entry.archivedAt || !entry.accountType) continue
    const resolved = resolvePosition({ ...entry, accountType: entry.accountType }, streaks)
    if (resolved.kind === 'FOUND') claimed.add(resolved.streak.anchorId)
  }
  return claimed
}

/** A live plan opened with a position: same transaction, `journal_id` set. */
export interface LivePlanInput {
  rule: Omit<ExitRuleInput, 'journalId'>
  multiples: { stopAtr: string; target: string }
}

export interface TypedLegInput {
  side: LegSide
  date: string
  executedAt: Date | null
  price: string
  quantity: string
  fee: string
  rating: number | null
  note: string | null
}

export interface JournalEntryInput {
  kind: JournalKind
  setupId: string | null
  symbol: string
  /** Used only to create the instrument when no import has yet. */
  name: string
  assetClass: AssetClass
  accountType: AccountType | null
  entryDate: string
  /** A streak's first opening trade — from a holding or a past trade. */
  anchorTradeId: string | null
  stopPrice: string | null
  target1Price: string | null
  extraTargets: ExtraTarget[]
  accountEquity: string | null
  /** Typed-in fills: a position awaiting import, or a paper one. */
  legs: TypedLegInput[]
}

function typedLegProblem(leg: TypedLegInput): string | null {
  for (const [label, value] of [
    ['price', leg.price],
    ['quantity', leg.quantity],
  ] as const) {
    try {
      if (!new Decimal(value).gt(0)) return `Each leg needs a ${label} above zero.`
    } catch {
      return `Each leg needs a ${label} above zero.`
    }
  }
  return ratingProblem(leg.rating)
}

/**
 * File a position.
 *
 * From a holding or a past trade it is anchored to that streak, which must be
 * one no other live position resolves to. From scratch it is awaiting import
 * and carries typed legs; a paper one carries typed legs and never reaches
 * the engine. Either way the instrument row is ensured, with the id a later
 * import will use, so that import corrects anything typed by hand.
 */
export async function createJournalEntry(
  userId: string,
  given: JournalEntryInput,
  live: LivePlanInput | null = null,
): Promise<PlaybookResult> {
  let input = given
  const problem =
    extraTargetsProblem(input.extraTargets) ??
    input.legs.map(typedLegProblem).find((message) => message !== null) ??
    null
  if (problem) return fail(problem)
  if (input.kind === 'PAPER' && input.accountType !== null) return fail('A paper position has no account.')
  if (input.kind === 'PAPER' && input.anchorTradeId !== null) return fail('A paper position has no trades.')
  if (input.kind === 'REAL' && input.accountType === null) return fail('Choose the account it was traded in.')
  const setup = input.setupId === null ? null : await setupProblem(userId, input.setupId)
  if (setup) return fail(setup)
  if (input.anchorTradeId === null && !input.legs.some((leg) => leg.side === 'ENTRY')) {
    return fail('Enter the buy, or file it from a holding.')
  }

  if (input.kind === 'REAL' && input.anchorTradeId !== null) {
    const streaks = await streaksFor(userId)
    const streak = streaks.find((candidate) => candidate.anchorId === input.anchorTradeId)
    if (streak?.symbol !== input.symbol || streak.accountType !== input.accountType) {
      return fail('Those trades are no longer a position — reload and try again.')
    }
    const claimed = claimedStreaks(await listJournalEntries(userId), streaks)
    if (claimed.has(streak.anchorId)) return fail(`${input.symbol} from ${streak.entryDate} is already in the Playbook.`)
    // The anchor's fallback key is the streak's start, not a date typed for the plan.
    input = { ...input, entryDate: streak.entryDate }
  }

  const retiring = live && (await finishedPlanOnPool(userId, input))

  const id = newId('journal')
  try {
    await db.transaction(async (tx) => {
      await insertEntry(tx, userId, id, input)
      // Together with the new plan, or the old one is either stranded beside it
      // or archived for a position that never got opened.
      if (retiring) {
        await tx
          .update(exitRules)
          .set({ archivedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(exitRules.userId, userId), eq(exitRules.id, retiring)))
      }
      if (live) {
        await createExitRule(userId, { ...live.rule, journalId: id }, live.multiples, tx)
      }
    })
  } catch (error) {
    if (error instanceof ExitPlanRefused) return fail(error.message)
    throw error
  }
  return { ok: true, value: id }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

async function insertEntry(tx: Tx, userId: string, id: string, input: JournalEntryInput): Promise<void> {
  // Weak insert: an import's upsert overwrites name, class and currency.
  await tx
    .insert(instruments)
    .values(
      toInstrumentRow({
        symbol: input.symbol,
        name: input.name,
        assetClass: input.assetClass,
        currency: input.assetClass === 'US_EQUITY' ? 'USD' : 'JPY',
      }),
    )
    .onConflictDoNothing()
  await tx.insert(journalEntries).values({
    id,
    userId,
    setupId: input.setupId,
    kind: input.kind,
    instrumentId: instrumentId(input.symbol),
    accountType: input.accountType,
    entryDate: input.entryDate,
    anchorTradeId: input.anchorTradeId,
    stopPrice: input.stopPrice,
    target1Price: input.target1Price,
    extraTargets: input.extraTargets,
    accountEquity: input.accountEquity,
  })
  if (input.legs.length > 0) {
    await tx.insert(journalLegs).values(
      input.legs.map((leg) => ({
        id: newId('leg'),
        journalId: id,
        userId,
        side: leg.side,
        date: leg.date,
        executedAt: leg.executedAt,
        price: leg.price,
        quantity: leg.quantity,
        fee: leg.fee,
        rating: leg.rating,
        note: leg.note,
      })),
    )
  }
}

/**
 * Bought, not exported yet — so nothing about this pool can be holding units or
 * already waiting for the same export. Those are "from a holding", and a linked
 * streak could then be claimed by only one of the two.
 */
export async function scratchProblem(
  userId: string,
  input: Pick<JournalEntryInput, 'symbol' | 'accountType'>,
): Promise<string | null> {
  const streaks = await streaksFor(userId)
  const held = streaks.some(
    (streak) => streak.symbol === input.symbol && streak.accountType === input.accountType && isOpen(streak),
  )
  if (held) return `You already hold ${input.symbol} in that account — open it from the holding instead.`
  const entries = await listJournalEntries(userId)
  const waiting = entries.some(
    (entry) =>
      entry.kind === 'REAL' &&
      entry.anchorTradeId === null &&
      entry.symbol === input.symbol &&
      entry.accountType === input.accountType,
  )
  return waiting ? `${input.symbol} already has a position awaiting import in that account.` : null
}

/**
 * The pool's live plan, when the position it describes is over.
 *
 * Decided here rather than on a read — the Playbook's Needs action only ever lists such plans,
 * because archiving during a load would put a write on a read path. A plan still
 * describing an open position stays, and `createExitRule` refuses the new one.
 */
async function finishedPlanOnPool(userId: string, input: JournalEntryInput): Promise<string | null> {
  const plan = (await listExitRules(userId)).find(
    (rule) => rule.symbol === input.symbol && rule.accountType === input.accountType,
  )
  if (!plan) return null
  const streaks = await streaksFor(userId)
  const streak = await streakBehindPlan(userId, plan, streaks)
  if (streak === 'WAITING') return null
  return streak === null || !isOpen(streak) ? plan.id : null
}

/** A plan's streak: its position's if it has one, otherwise by its dates. */
async function streakBehindPlan(
  userId: string,
  plan: ExitRuleRecord,
  streaks: readonly HoldingStreak[],
): Promise<HoldingStreak | null | 'WAITING'> {
  if (!plan.journalId) return streakOfPlan(plan, streaks)
  const entry = await getJournalEntry(userId, plan.journalId)
  if (!entry?.accountType) return streakOfPlan(plan, streaks)
  const resolved = resolvePosition({ ...entry, accountType: entry.accountType }, streaks)
  if (resolved.kind === 'UNLINKED') return 'WAITING'
  return resolved.kind === 'FOUND' ? resolved.streak : null
}

export interface JournalEntryPatch {
  setupId?: string | null
  stopPrice?: string | null
  target1Price?: string | null
  extraTargets?: ExtraTarget[]
  accountEquity?: string | null
  riskRatingOverride?: number | null
  criteriaMet?: string[]
  mistakes?: string[]
  lessons?: string
}

/**
 * Ticks are kept only for criteria the position's setup still has. The page resends
 * the whole list on every click, so an id left by a removed criterion would otherwise
 * stay for good and, added up, reach the schema's cap and refuse the save.
 */
async function currentTicks(
  userId: string,
  id: string,
  ticks: readonly string[],
  patchedSetupId: string | null | undefined,
): Promise<string[]> {
  let setupId = patchedSetupId
  if (setupId === undefined) {
    const [entry] = await db
      .select({ setupId: journalEntries.setupId })
      .from(journalEntries)
      .where(and(eq(journalEntries.userId, userId), eq(journalEntries.id, id)))
    setupId = entry?.setupId ?? null
  }
  if (setupId === null) return []
  const [setup] = await db
    .select({ criteria: setups.criteria })
    .from(setups)
    .where(and(eq(setups.userId, userId), eq(setups.id, setupId)))
  const known = new Set(setup?.criteria.map((criterion) => criterion.id))
  return ticks.filter((tick) => known.has(tick))
}

/** The owner's review and static plan. Symbol, account and anchor are not editable here. */
export async function updateJournalEntry(userId: string, id: string, patch: JournalEntryPatch): Promise<PlaybookResult> {
  const problem =
    (patch.extraTargets ? extraTargetsProblem(patch.extraTargets) : null) ??
    (patch.riskRatingOverride !== undefined ? ratingProblem(patch.riskRatingOverride) : null)
  if (problem) return fail(problem)
  const setup = patch.setupId ? await setupProblem(userId, patch.setupId, id) : null
  if (setup) return fail(setup)
  const criteriaMet = patch.criteriaMet && (await currentTicks(userId, id, patch.criteriaMet, patch.setupId))
  // Built explicitly: spreading the patch would pass any extra field through.
  const [row] = await db
    .update(journalEntries)
    .set({
      ...(patch.setupId !== undefined && { setupId: patch.setupId }),
      ...(patch.stopPrice !== undefined && { stopPrice: patch.stopPrice }),
      ...(patch.target1Price !== undefined && { target1Price: patch.target1Price }),
      ...(patch.extraTargets !== undefined && { extraTargets: patch.extraTargets }),
      ...(patch.accountEquity !== undefined && { accountEquity: patch.accountEquity }),
      ...(patch.riskRatingOverride !== undefined && { riskRatingOverride: patch.riskRatingOverride }),
      ...(criteriaMet !== undefined && { criteriaMet }),
      ...(patch.mistakes !== undefined && { mistakes: patch.mistakes }),
      ...(patch.lessons !== undefined && { lessons: patch.lessons }),
      updatedAt: new Date(),
    })
    .where(and(eq(journalEntries.userId, userId), eq(journalEntries.id, id)))
    .returning({ id: journalEntries.id })
  return row ? { ok: true, value: row.id } : fail('That position no longer exists.')
}

/** Archives the position and its live exit plan together. The trades stay in Trades. */
export async function archiveJournalEntry(userId: string, id: string): Promise<void> {
  const now = new Date()
  await db.transaction(async (tx) => {
    await tx
      .update(journalEntries)
      .set({ archivedAt: now, updatedAt: now })
      .where(and(eq(journalEntries.userId, userId), eq(journalEntries.id, id)))
    await tx
      .update(exitRules)
      .set({ archivedAt: now, updatedAt: now })
      .where(and(eq(exitRules.userId, userId), eq(exitRules.journalId, id), isNull(exitRules.archivedAt)))
  })
}

/**
 * Removes the position and its annotations. A plan it owned outlives it, unlinked
 * and archived: left live it would go on giving recommendations for a position
 * that no longer exists. The trades stay, and their memos show again.
 *
 * Its images' rows go with it by cascade, which would strand their blobs, so the
 * pathnames are read first and discarded once the delete has committed. The row
 * lock is what makes that list complete: an upload in flight either inserted
 * before it, or fails its foreign key after and cleans up its own files.
 */
export async function deleteJournalEntry(userId: string, id: string): Promise<void> {
  const now = new Date()
  const stored = await db.transaction(async (tx) => {
    await tx
      .select({ id: journalEntries.id })
      .from(journalEntries)
      .where(and(eq(journalEntries.userId, userId), eq(journalEntries.id, id)))
      .for('update')
    const images = await tx
      .select({ pathname: journalImages.pathname, thumbPathname: journalImages.thumbPathname })
      .from(journalImages)
      .where(and(eq(journalImages.userId, userId), eq(journalImages.journalId, id)))
    await tx
      .update(exitRules)
      .set({ archivedAt: now, updatedAt: now })
      .where(and(eq(exitRules.userId, userId), eq(exitRules.journalId, id), isNull(exitRules.archivedAt)))
    await tx.delete(journalEntries).where(and(eq(journalEntries.userId, userId), eq(journalEntries.id, id)))
    return images
  })
  discardStored(stored.flatMap(pathnamesOf))
}

/** A trade's shared note, for each trade in a live real position. Skips the reads when there are none. */
export async function sharedNotesFor(
  userId: string,
  records: readonly TradeRecord[],
): Promise<Map<string, SharedNote>> {
  const entries = await listJournalEntries(userId)
  if (!entries.some((entry) => entry.kind === 'REAL')) return new Map()
  return sharedNotes(entries, holdingStreaks(toStreakTrades(records)))
}

/**
 * Write a trade's note wherever it now lives: its leg's, when the trade belongs
 * to a position, so the Calendar, the Trades screen and the position page all
 * edit one note. Never marks a trade edited — a note is not a correction.
 *
 * An emptied leg note is stored as `''`, so its fills' memos do not reappear.
 */
export async function saveTradeNote(userId: string, tradeId: string, note: string | null): Promise<void> {
  const shared = (await sharedNotesFor(userId, await listTrades(userId))).get(tradeId)
  if (!shared) {
    await setTradeJournal(userId, tradeId, { memo: note })
    return
  }
  // The Calendar sends the note it shows even when only the motivation changed,
  // and writing it back would copy a fill's memos into the leg.
  if ((note ?? '') === shared.note.trim()) return
  const result = await setLegAnnotation(userId, shared.journalId, {
    legId: shared.annotationId ?? undefined,
    side: shared.side,
    date: shared.date,
    firstTradeId: shared.firstTradeId,
    note: note ?? '',
  })
  if (!result.ok) throw new Error(result.message)
}

// ── Legs ────────────────────────────────────────────────────────────────────

export interface AnnotationInput {
  side: LegSide
  date: string
  /** The derived leg's first fill; null for a typed leg. */
  firstTradeId: string | null
  /** Left alone when absent, so saving a note cannot clear a rating or the reverse. */
  rating?: number | null
  note?: string | null
}

/**
 * Rate or note a leg. A linked leg's annotation is found by its first fill and
 * created on first use; `legId` addresses a typed or unattached one directly.
 */
export async function setLegAnnotation(
  userId: string,
  journalId: string,
  input: AnnotationInput & { legId?: string },
): Promise<PlaybookResult> {
  const problem = ratingProblem(input.rating ?? null)
  if (problem) return fail(problem)
  const [entry] = await db
    .select({ id: journalEntries.id })
    .from(journalEntries)
    .where(and(eq(journalEntries.userId, userId), eq(journalEntries.id, journalId)))
  if (!entry) return fail('That position no longer exists.')

  const target = input.legId
    ? eq(journalLegs.id, input.legId)
    : input.firstTradeId
      ? eq(journalLegs.firstTradeId, input.firstTradeId)
      : null
  if (target) {
    const [row] = await db
      .update(journalLegs)
      .set({
        ...(input.rating !== undefined && { rating: input.rating }),
        ...(input.note !== undefined && { note: input.note }),
        updatedAt: new Date(),
      })
      .where(and(eq(journalLegs.userId, userId), eq(journalLegs.journalId, journalId), target))
      .returning({ id: journalLegs.id })
    if (row) return { ok: true, value: row.id }
    if (input.legId) return fail('That leg no longer exists.')
  }
  if (input.firstTradeId !== null && !(await ownsTrade(userId, input.firstTradeId))) {
    return fail('Those trades are no longer a position — reload and try again.')
  }
  // Two quick changes to an unrated leg both find no row above. The second to
  // arrive updates the first's rather than colliding with it.
  const [row] = await db
    .insert(journalLegs)
    .values({
      id: newId('leg'),
      journalId,
      userId,
      side: input.side,
      date: input.date,
      firstTradeId: input.firstTradeId,
      rating: input.rating ?? null,
      note: input.note ?? null,
    })
    .onConflictDoUpdate({
      target: [journalLegs.journalId, journalLegs.firstTradeId],
      targetWhere: sql`first_trade_id is not null`,
      set: {
        ...(input.rating !== undefined && { rating: input.rating }),
        ...(input.note !== undefined && { note: input.note }),
        updatedAt: new Date(),
      },
    })
    .returning({ id: journalLegs.id })
  if (!row) throw new Error('failed to save leg annotation')
  return { ok: true, value: row.id }
}

/**
 * A linked leg's time, written through to its fills that have none yet. A time
 * already entered on import or on the Trades screen wins, as it does on linking.
 */
export async function setLegTime(
  userId: string,
  journalId: string,
  firstTradeId: string,
  executedAt: Date | null,
): Promise<PlaybookResult> {
  const entry = await getJournalEntry(userId, journalId)
  if (!entry?.accountType) return fail('That position no longer exists.')
  const resolved = resolvePosition({ ...entry, accountType: entry.accountType }, await streaksFor(userId))
  if (resolved.kind !== 'FOUND') return fail('That position has no trades to set a time on.')
  const leg = legsOf(resolved.streak).find((candidate) => candidate.firstTradeId === firstTradeId)
  if (!leg) return fail('That leg no longer exists — reload and try again.')
  await db
    .update(trades)
    .set({ executedAt, updatedAt: new Date() })
    .where(
      and(
        eq(trades.userId, userId),
        inArray(
          trades.id,
          leg.fills.map((fill) => fill.id),
        ),
        isNull(trades.executedAt),
      ),
    )
  return { ok: true, value: journalId }
}

/**
 * Replace a position's typed legs — awaiting import and paper only; a linked
 * position's figures come from its trades. Legs named by id keep their rating and
 * note, and the position's entry date follows the earliest typed entry — its live
 * plan's too, since the plan replays bars from that date and has no other way to
 * have it corrected.
 */
export async function replaceTypedLegs(
  userId: string,
  journalId: string,
  legs: readonly (Omit<TypedLegInput, 'rating' | 'note'> & { id?: string })[],
): Promise<PlaybookResult> {
  const entry = await getJournalEntry(userId, journalId)
  if (!entry) return fail('That position no longer exists.')
  if (entry.kind === 'REAL' && entry.anchorTradeId !== null) return fail('These legs come from the trades.')
  const problem = legs.map((leg) => typedLegProblem({ ...leg, rating: null, note: null })).find((message) => message)
  if (problem) return fail(problem)
  const entries = legs.filter((leg) => leg.side === 'ENTRY')
  if (entries.length === 0) return fail('A position needs at least one buy.')
  const entryDate = entries.map((leg) => leg.date).sort()[0]!

  const kept = new Set(legs.flatMap((leg) => (leg.id ? [leg.id] : [])))
  const stored = new Set(entry.legs.map((leg) => leg.id))
  const plan = (await listExitRules(userId)).find((rule) => rule.journalId === journalId)
  await db.transaction(async (tx) => {
    for (const leg of entry.legs) {
      if (kept.has(leg.id)) continue
      await tx.delete(journalLegs).where(and(eq(journalLegs.userId, userId), eq(journalLegs.id, leg.id)))
    }
    for (const leg of legs) {
      const values = {
        side: leg.side,
        date: leg.date,
        executedAt: leg.executedAt,
        price: leg.price,
        quantity: leg.quantity,
        fee: leg.fee,
      }
      if (leg.id && stored.has(leg.id)) {
        await tx
          .update(journalLegs)
          .set({ ...values, updatedAt: new Date() })
          .where(and(eq(journalLegs.userId, userId), eq(journalLegs.id, leg.id)))
      } else {
        await tx.insert(journalLegs).values({ ...values, id: newId('leg'), journalId, userId })
      }
    }
    await tx
      .update(journalEntries)
      .set({ entryDate, updatedAt: new Date() })
      .where(and(eq(journalEntries.userId, userId), eq(journalEntries.id, journalId)))
    if (plan && plan.entryDate !== entryDate) {
      await tx
        .update(exitRules)
        .set({ ...(await correctedEntryFacts(plan.instrumentId, entryDate, tx)), updatedAt: new Date() })
        .where(and(eq(exitRules.userId, userId), eq(exitRules.id, plan.id)))
    }
  })
  return { ok: true, value: journalId }
}

/** Points an unattached annotation at a leg again, by that leg's first fill. */
export async function reattachAnnotation(
  userId: string,
  legId: string,
  leg: { firstTradeId: string; side: LegSide; date: string },
): Promise<PlaybookResult> {
  if (!(await ownsTrade(userId, leg.firstTradeId))) {
    return fail('Those trades are no longer a position — reload and try again.')
  }
  const [row] = await db
    .update(journalLegs)
    .set({ firstTradeId: leg.firstTradeId, side: leg.side, date: leg.date, updatedAt: new Date() })
    .where(and(eq(journalLegs.userId, userId), eq(journalLegs.id, legId)))
    .returning({ id: journalLegs.id })
  return row ? { ok: true, value: row.id } : fail('That leg no longer exists.')
}

// ── Linking ─────────────────────────────────────────────────────────────────

/**
 * Streaks a position may be linked to: one awaiting import, or one that has lost
 * its trades and offers a relink. Empty for any other position.
 */
export async function candidatesFor(userId: string, journalId: string): Promise<HoldingStreak[]> {
  const entry = await getJournalEntry(userId, journalId)
  if (entry?.kind !== 'REAL' || !entry.accountType) return []
  const streaks = await streaksFor(userId)
  const resolved = resolvePosition({ ...entry, accountType: entry.accountType }, streaks)
  if (resolved.kind === 'FOUND') return []
  const claimed = claimedStreaks(await listJournalEntries(userId), streaks, journalId)
  return linkCandidates({ ...entry, accountType: entry.accountType }, streaks, claimed)
}

/**
 * Link a position awaiting import to the streak the owner picked.
 *
 * The import never does this; it only reports that matching trades exist. The
 * typed legs become annotations of the derived legs — by side, then in order
 * — keeping their ratings and notes, and each typed time is written to its
 * fills that have none yet. Typed legs with no counterpart stay, unattached.
 */
export async function linkJournalEntry(
  userId: string,
  journalId: string,
  anchorTradeId: string,
  { correctPlan = false }: { correctPlan?: boolean } = {},
): Promise<PlaybookResult> {
  const entry = await getJournalEntry(userId, journalId)
  if (!entry) return fail('That position no longer exists.')
  const streak = (await candidatesFor(userId, journalId)).find((candidate) => candidate.anchorId === anchorTradeId)
  if (!streak) return fail('Those trades are not a match for this position — reload and try again.')

  const plan = correctPlan ? (await listExitRules(userId)).find((rule) => rule.journalId === journalId) : undefined
  if (plan?.supportLevel.gte(streak.entryPrice)) {
    return fail('The plan’s support sits above the imported entry price — edit the plan first.')
  }
  if (plan?.target1Override?.lte(streak.entryPrice)) {
    return fail('The plan’s Target 1 sits at or below the imported entry price — edit the plan first.')
  }

  const typed = entry.legs.filter((leg) => leg.firstTradeId === null)
  const { pairs, times } = pairTypedLegs(
    typed.map((leg) => ({ id: leg.id, side: leg.side, quantity: leg.quantity, executedAt: leg.executedAt })),
    legsOf(streak),
  )

  await db.transaction(async (tx) => {
    await tx
      .update(journalEntries)
      .set({ anchorTradeId, entryDate: streak.entryDate, updatedAt: new Date() })
      .where(and(eq(journalEntries.userId, userId), eq(journalEntries.id, journalId)))
    for (const { typedId, leg } of pairs) {
      // Its figures now come from the trades, so the typed copies go.
      await tx
        .update(journalLegs)
        .set({
          firstTradeId: leg.firstTradeId,
          date: leg.date,
          executedAt: null,
          price: null,
          quantity: null,
          fee: null,
          updatedAt: new Date(),
        })
        .where(and(eq(journalLegs.userId, userId), eq(journalLegs.id, typedId)))
    }
    for (const [tradeId, executedAt] of times) {
      await tx
        .update(trades)
        .set({ executedAt, updatedAt: new Date() })
        .where(and(eq(trades.userId, userId), eq(trades.id, tradeId), isNull(trades.executedAt)))
    }
    if (plan) {
      // The typo-correction path: fixing the record is not the market moving it.
      const entryDate = linkedPlanDate(plan, streak.entryDate)
      await tx
        .update(exitRules)
        .set({
          entryPrice: streak.entryPrice.toFixed(),
          totalShares: streak.sharesBought.toFixed(),
          ...(entryDate !== plan.entryDate && (await correctedEntryFacts(plan.instrumentId, entryDate, tx))),
          updatedAt: new Date(),
        })
        .where(and(eq(exitRules.userId, userId), eq(exitRules.id, plan.id)))
    }
  })
  return { ok: true, value: journalId }
}

/** How many positions awaiting import have trades to link — what an import reports. */
export async function linkablePositions(userId: string): Promise<number> {
  const entries = await listJournalEntries(userId)
  const waiting = entries.filter((entry) => entry.kind === 'REAL' && entry.anchorTradeId === null)
  if (waiting.length === 0) return 0
  const streaks = await streaksFor(userId)
  const claimed = claimedStreaks(entries, streaks)
  return waiting.filter(
    (entry) => entry.accountType && linkCandidates({ ...entry, accountType: entry.accountType }, streaks, claimed).length > 0,
  ).length
}

// ── Filing existing plans ───────────────────────────────────────────────────

/** One plan that predates the Playbook, and whether it has a streak to file under. */
export interface UnfiledPlan {
  plan: ExitRuleRecord
  /** Null when no unclaimed streak matches: it can only be archived. */
  streak: HoldingStreak | null
}

export function unfiledPlans(
  plans: readonly ExitRuleRecord[],
  streaks: readonly HoldingStreak[],
  claimed: ReadonlySet<string>,
): UnfiledPlan[] {
  return plans
    .filter((plan) => plan.journalId === null && plan.archivedAt === null)
    .map((plan) => {
      const streak = streakOfPlan(plan, streaks)
      return { plan, streak: streak && !claimed.has(streak.anchorId) ? streak : null }
    })
}

/**
 * Give every live plan that predates the Playbook a position anchored to its
 * streak, so nothing is managed from two places. No setup yet, and no account
 * size: both are the owner's to add. Each is its own transaction, so one bad plan
 * cannot leave the rest unfiled.
 */
export async function fileExistingPlans(userId: string): Promise<{ filed: number; skipped: number }> {
  const [plans, entries, streaks] = await Promise.all([
    listExitRules(userId),
    listJournalEntries(userId),
    streaksFor(userId),
  ])
  const pending = unfiledPlans(plans, streaks, claimedStreaks(entries, streaks))
  let filed = 0
  for (const { plan, streak } of pending) {
    if (!streak) continue
    const id = newId('journal')
    await db.transaction(async (tx) => {
      await tx.insert(journalEntries).values({
        id,
        userId,
        kind: 'REAL',
        instrumentId: plan.instrumentId,
        accountType: plan.accountType,
        entryDate: streak.entryDate,
        anchorTradeId: streak.anchorId,
      })
      await tx
        .update(exitRules)
        .set({ journalId: id, updatedAt: new Date() })
        .where(and(eq(exitRules.userId, userId), eq(exitRules.id, plan.id)))
    })
    filed += 1
  }
  return { filed, skipped: pending.length - filed }
}

// ── Images ──────────────────────────────────────────────────────────────────

export interface JournalImageRecord {
  id: string
  journalId: string
  phase: ImagePhase
  timeframe: string | null
  caption: string
  pathname: string
  thumbPathname: string | null
  contentType: string
  width: number | null
  height: number | null
}

const imageColumns = {
  id: journalImages.id,
  journalId: journalImages.journalId,
  phase: journalImages.phase,
  timeframe: journalImages.timeframe,
  caption: journalImages.caption,
  pathname: journalImages.pathname,
  thumbPathname: journalImages.thumbPathname,
  contentType: journalImages.contentType,
  width: journalImages.width,
  height: journalImages.height,
}

const pathnamesOf = (image: { pathname: string; thumbPathname: string | null }): string[] =>
  image.thumbPathname ? [image.pathname, image.thumbPathname] : [image.pathname]

/**
 * Removes stored files after the answer has gone. A leftover file costs a few
 * hundred KB and a row pointing at nothing is a broken image, so this only ever
 * runs once the rows are gone, and a failure is reported rather than surfaced.
 */
function discardStored(pathnames: readonly string[]): void {
  if (pathnames.length === 0) return
  waitUntil(
    del(pathnames).catch((error: unknown) => {
      reportError(error, { route: 'playbook.images', phase: 'delete', count: pathnames.length })
    }),
  )
}

export async function listJournalImages(userId: string, journalId: string): Promise<JournalImageRecord[]> {
  return db
    .select(imageColumns)
    .from(journalImages)
    .where(and(eq(journalImages.userId, userId), eq(journalImages.journalId, journalId)))
    .orderBy(asc(journalImages.position), asc(journalImages.createdAt))
}

/**
 * The images of many positions in one query, so a page of them costs no more than
 * one. Grouped by position, each in its gallery order.
 */
export async function listJournalImagesFor(
  userId: string,
  journalIds: readonly string[],
  phases: readonly ImagePhase[],
): Promise<Map<string, JournalImageRecord[]>> {
  const byJournal = new Map<string, JournalImageRecord[]>()
  if (journalIds.length === 0) return byJournal
  const rows = await db
    .select(imageColumns)
    .from(journalImages)
    .where(
      and(
        eq(journalImages.userId, userId),
        inArray(journalImages.journalId, [...journalIds]),
        inArray(journalImages.phase, [...phases]),
      ),
    )
    .orderBy(asc(journalImages.position), asc(journalImages.createdAt))
  for (const row of rows) {
    const list = byJournal.get(row.journalId) ?? []
    list.push(row)
    byJournal.set(row.journalId, list)
  }
  return byJournal
}

/** Null both for a missing image and for someone else's: existence does not leak. */
export async function getJournalImage(userId: string, id: string): Promise<JournalImageRecord | null> {
  const [row] = await db
    .select(imageColumns)
    .from(journalImages)
    .where(and(eq(journalImages.userId, userId), eq(journalImages.id, id)))
  return row ?? null
}

export interface ImageFields {
  phase: ImagePhase
  timeframe: string | null
  caption: string
}

export interface ImageUpload extends ImageFields {
  journalId: string
  image: { base64: string; contentType: string; width: number; height: number }
  thumb: { base64: string; contentType: string; width: number; height: number }
}

/** After the phase's last image; the same subquery whichever way one arrives there. */
const nextPosition = (userId: string, journalId: string, phase: ImagePhase) =>
  sql<number>`(
    select coalesce(max(${journalImages.position}), -1) + 1 from ${journalImages}
    where ${journalImages.userId} = ${userId}
      and ${journalImages.journalId} = ${journalId}
      and ${journalImages.phase} = ${phase}
  )`

/**
 * Store an image and write its row, in one request, so a failed second call
 * cannot strand a file. Whatever was put is removed again if the rest fails.
 *
 * The type stored is what the bytes prove (`checkUpload`), never what was declared.
 */
export async function addJournalImage(userId: string, upload: ImageUpload): Promise<PlaybookResult> {
  if (imageStoreMode() === 'DISABLED') return fail('Image storage is not configured.')
  const image = Buffer.from(upload.image.base64, 'base64')
  const thumb = Buffer.from(upload.thumb.base64, 'base64')
  const checked = checkUpload(
    { bytes: image, declared: upload.image.contentType },
    { bytes: thumb, declared: upload.thumb.contentType },
  )
  if ('problem' in checked) return fail(checked.problem)

  const [entry] = await db
    .select({ id: journalEntries.id })
    .from(journalEntries)
    .where(and(eq(journalEntries.userId, userId), eq(journalEntries.id, upload.journalId)))
  if (!entry) return fail('That position no longer exists.')

  const { pathname, thumbPathname } = imagePathnames(userId, upload.journalId, randomUUID(), checked.type)
  const id = newId('image')
  const stored: string[] = []
  try {
    await put(pathname, image, checked.type)
    stored.push(pathname)
    await put(thumbPathname, thumb, checked.type)
    stored.push(thumbPathname)
    await db.insert(journalImages).values({
      id,
      userId,
      journalId: upload.journalId,
      phase: upload.phase,
      timeframe: upload.timeframe,
      caption: upload.caption,
      pathname,
      thumbPathname,
      contentType: checked.type,
      width: upload.image.width,
      height: upload.image.height,
      // What it costs in the store, for reading against the quota.
      bytes: image.byteLength + thumb.byteLength,
      position: nextPosition(userId, upload.journalId, upload.phase),
    })
  } catch (error) {
    discardStored(stored)
    // The driver's error, not Drizzle's: that one's message quotes every parameter,
    // the caption included, and a message reaches Sentry as it stands.
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error
    reportError(cause, { route: 'playbook.images', phase: 'upload', stored: stored.length })
    return fail(stored.length === 2 ? 'The image could not be saved.' : 'Image storage is unavailable, so the image was not saved.')
  }
  return { ok: true, value: id }
}

/** A change of phase moves it to the end of its new group. */
export async function updateJournalImage(userId: string, id: string, fields: ImageFields): Promise<PlaybookResult> {
  const current = await getJournalImage(userId, id)
  if (!current) return fail('That image no longer exists.')
  await db
    .update(journalImages)
    .set({
      phase: fields.phase,
      timeframe: fields.timeframe,
      caption: fields.caption,
      ...(fields.phase !== current.phase && { position: nextPosition(userId, current.journalId, fields.phase) }),
    })
    .where(and(eq(journalImages.userId, userId), eq(journalImages.id, id)))
  return { ok: true, value: id }
}

export async function deleteJournalImage(userId: string, id: string): Promise<void> {
  const removed = await db
    .delete(journalImages)
    .where(and(eq(journalImages.userId, userId), eq(journalImages.id, id)))
    .returning({ pathname: journalImages.pathname, thumbPathname: journalImages.thumbPathname })
  discardStored(removed.flatMap(pathnamesOf))
}
