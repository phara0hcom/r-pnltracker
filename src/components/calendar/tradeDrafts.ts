/**
 * The trade notes being edited inside a day's dialog, so the dialog can save
 * them with the day.
 *
 * Each row owns its own draft, and the dialog's Save is the larger button: a
 * note typed on a trade was discarded when that was pressed instead of the
 * row's own.
 */
import { createContext, useContext, useEffect } from 'react'

export type TradeDrafts = Map<string, () => void>

export const TradeDraftsContext = createContext<TradeDrafts | null>(null)

/** Keeps the dialog's list holding `save` for as long as the draft has changes. */
export function useTradeDraft(tradeId: string, unsaved: boolean, save: () => void): void {
  const drafts = useContext(TradeDraftsContext)
  useEffect(() => {
    if (!drafts || !unsaved) return
    drafts.set(tradeId, save)
    return () => {
      drafts.delete(tradeId)
    }
  })
}
