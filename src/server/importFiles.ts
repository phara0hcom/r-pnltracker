/**
 * The saved CSVs on the Import page.
 */
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { authed } from './middleware'
import { deleteImportFile, listImportFiles, readImportFile } from '~/db/importFiles.service'
import { checkStatements } from '~/db/statementCheck.service'
import { todayFor } from '~/lib/exit/calendar'

export interface SavedFileRow {
  id: string
  filename: string
  fileType: string
  size: number
  /** The day it was imported, in Japan. */
  savedOn: string
}

export interface StatementCheckRow {
  asOf: string
  mismatches: { name: string; accountType: string; statement: string; app: string }[]
  unread: string[]
}

const byId = (data: unknown) => z.object({ id: z.string().min(1).max(200) }).parse(data)

export const listSavedFiles = createServerFn({ method: 'GET' })
  .middleware([authed])
  .handler(async ({ context }): Promise<SavedFileRow[]> => {
    const files = await listImportFiles(context.userId)
    return files.map(({ savedAt, ...file }) => ({ ...file, savedOn: todayFor('JP', savedAt) }))
  })

export const checkSavedStatements = createServerFn({ method: 'GET' })
  .middleware([authed])
  .handler(async ({ context }): Promise<StatementCheckRow[]> => {
    const checks = await checkStatements(context.userId)
    return checks.map((check) => ({
      ...check,
      mismatches: check.mismatches.map((row) => ({
        ...row,
        statement: row.statement.toFixed(),
        app: row.app.toFixed(),
      })),
    }))
  })

/**
 * POST although it only reads: the service worker keeps a copy of every GET, and
 * a whole trade history is not something to leave on a phone.
 */
export const downloadSavedFile = createServerFn({ method: 'POST' })
  .middleware([authed])
  .validator(byId)
  .handler(async ({ data, context }) => {
    const file = await readImportFile(context.userId, data.id)
    if (!file) throw new Error('That file is no longer saved.')
    return { filename: file.filename, base64: file.content.toString('base64') }
  })

export const deleteSavedFile = createServerFn({ method: 'POST' })
  .middleware([authed])
  .validator(byId)
  .handler(async ({ data, context }) => {
    await deleteImportFile(context.userId, data.id)
    return { ok: true as const }
  })
