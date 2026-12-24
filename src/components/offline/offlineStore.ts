/**
 * Whether the figures on screen came from the device, and whether an action
 * just failed for want of a network.
 *
 * A store, like `screen/pageTitle.ts`, because both facts arrive from outside
 * React — a service-worker message, the page's own render time read before
 * hydration, a failed mutation in the query client — and `OfflineBanner` reads
 * them back with `useSyncExternalStore`.
 */
import { useSyncExternalStore } from 'react'
import { isSavedCopyMessage, RENDERED_AT_META, savedPageTime } from '~/lib/offline/messages'
import { isSavedCopyCache } from '~/lib/offline/policy'

export interface OfflineState {
  /** The oldest saved copy behind the current screen; null while all of it is live. */
  savedAt: number | null
  /** Set for a few seconds after a mutation fails because no server answered. */
  actionFailed: 'offline' | 'unreachable' | null
}

const LIVE: OfflineState = { savedAt: null, actionFailed: null }
const NOTICE_MS = 8000

let state: OfflineState = LIVE
let noticeTimer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<() => void>()

/** A new object only when something changed — `useSyncExternalStore` compares by identity. */
function set(next: OfflineState): void {
  if (next.savedAt === state.savedAt && next.actionFailed === state.actionFailed) return
  state = next
  for (const listener of listeners) listener()
}

export function subscribeOffline(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const getOffline = (): OfflineState => state

/** The server only ever renders live figures. */
export const getServerOffline = (): OfflineState => LIVE

/**
 * Whether the router is between screens. A report outside that is a preload's —
 * a link hovered or touched — or a refetch, and either may be what the next
 * screen shows without asking again.
 */
let changingScreen = true
let early: { savedAt: number; at: number }[] = []
/** As long as the router uses a preload without loading again. */
const PRELOAD_MS = 30_000

/** A navigation started: the next screen is live but for what was already fetched for it. */
export function screenChanging(): void {
  changingScreen = true
  const usable = early.filter((report) => Date.now() - report.at < PRELOAD_MS)
  early = []
  set({ ...state, savedAt: usable.length ? Math.min(...usable.map((report) => report.savedAt)) : null })
}

export function screenShown(): void {
  changingScreen = false
}

/** Keeps the oldest: the banner has to cover the most out-of-date figure on screen. */
export function noteSavedCopy(savedAt: number): void {
  if (!changingScreen) early.push({ savedAt, at: Date.now() })
  set({ ...state, savedAt: state.savedAt === null ? savedAt : Math.min(state.savedAt, savedAt) })
}

export function resetSavedCopy(): void {
  early = []
  set({ ...state, savedAt: null })
}

export function noteActionFailed(reason: 'offline' | 'unreachable'): void {
  set({ ...state, actionFailed: reason })
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => {
    set({ ...state, actionFailed: null })
  }, NOTICE_MS)
}

/**
 * Loads the current screen again from the top, through the worker.
 *
 * An export of its own only so tests can stand in for it: jsdom cannot navigate.
 */
export function reloadScreen(): void {
  window.location.reload()
}

const SIGNED_OUT = 'pnl:signed-out'

/** Marks this tab, so a page the browser kept in memory is not shown again. */
export function noteSignedOut(): void {
  try {
    sessionStorage.setItem(SIGNED_OUT, '1')
  } catch {
    // No storage: the page is `no-store`, which most browsers do not keep.
  }
}

/**
 * Reloads a page brought back by Back or Forward when it cannot be trusted.
 *
 * The browser restores it whole, figures and all, with nothing asked of the
 * server — after a sign-out included. The sign-in page comes back with its
 * button still spinning.
 */
export function guardRestoredPages(): void {
  window.addEventListener('pageshow', (event) => {
    const onSignIn = window.location.pathname === '/signin'
    let signedOut = false
    try {
      signedOut = sessionStorage.getItem(SIGNED_OUT) !== null
      // Any other page loaded afresh was let through by the server: signed in again.
      if (!event.persisted && !onSignIn) sessionStorage.removeItem(SIGNED_OUT)
    } catch {
      // As above.
    }
    if (event.persisted && (signedOut || onSignIn)) reloadScreen()
  })
}

/**
 * Starts listening. Called once from the client entry, before hydration.
 *
 * Before, because the page's own age has to be read from the document the
 * server rendered, and the first loader may be answered from a saved copy
 * before any component has mounted to hear about it.
 */
export function startOfflineListener(): void {
  const marker = document.querySelector<HTMLMetaElement>(`meta[name="${RENDERED_AT_META}"]`)
  const renderedAt = marker ? Number(marker.content) : Number.NaN
  const savedAt = Number.isFinite(renderedAt) ? savedPageTime(renderedAt, Date.now()) : null
  if (savedAt !== null) noteSavedCopy(savedAt)

  if (!('serviceWorker' in navigator)) return
  navigator.serviceWorker.addEventListener('message', (event) => {
    const data: unknown = event.data
    if (isSavedCopyMessage(data)) noteSavedCopy(data.savedAt)
  })
}

/**
 * Installs the worker, in production builds only.
 *
 * Deferred to `load` so that installing — which downloads the whole build for
 * the precache — never competes with the first render.
 */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return

  const register = () => {
    navigator.serviceWorker.register('/sw.js').catch((error: unknown) => {
      console.warn('[offline] service worker registration failed', error)
    })
  }
  if (document.readyState === 'complete') register()
  else window.addEventListener('load', register, { once: true })
}

/**
 * Removes every saved figure from the device.
 *
 * Deletes the caches directly rather than asking the worker, because it has to
 * work with no worker running, with no network, and before sign-out has
 * finished — the point is that nothing is left behind if the rest fails.
 */
export async function clearSavedCopies(): Promise<void> {
  if (!('caches' in globalThis)) return
  const names = await caches.keys()
  await Promise.all(names.filter(isSavedCopyCache).map((name) => caches.delete(name)))
  resetSavedCopy()
}

function subscribeOnline(listener: () => void): () => void {
  window.addEventListener('online', listener)
  window.addEventListener('offline', listener)
  return () => {
    window.removeEventListener('online', listener)
    window.removeEventListener('offline', listener)
  }
}

/** The browser's own online flag. The server renders as online. */
export function useOnline(): boolean {
  return useSyncExternalStore(
    subscribeOnline,
    () => navigator.onLine,
    () => true,
  )
}
