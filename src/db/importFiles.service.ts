/**
 * The CSVs behind the imports: saved with each one, listed, handed back, deleted.
 */
import { createHash } from 'node:crypto'
import { and, desc, eq } from 'drizzle-orm'
import { idFor } from './mappers'
import { importFiles } from './schema'
import { db } from './index'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

const fileIdFor = (userId: string, bytes: Uint8Array) => {
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return { id: idFor('file', userId, sha256), sha256 }
}

/** Saves a file inside the import that reads it, unless it is already held. */
export async function saveImportFile(
  tx: Tx,
  userId: string,
  file: { filename: string; fileType: string; bytes: Uint8Array },
): Promise<string> {
  const { id, sha256 } = fileIdFor(userId, file.bytes)
  await tx
    .insert(importFiles)
    .values({
      id,
      userId,
      sha256,
      filename: file.filename,
      fileType: file.fileType,
      size: file.bytes.byteLength,
      content: Buffer.from(file.bytes),
    })
    .onConflictDoNothing()
  return id
}

export async function isFileSaved(userId: string, bytes: Uint8Array): Promise<boolean> {
  const rows = await db
    .select({ id: importFiles.id })
    .from(importFiles)
    .where(eq(importFiles.id, fileIdFor(userId, bytes).id))
  return rows.length > 0
}

export interface SavedFile {
  id: string
  filename: string
  fileType: string
  size: number
  savedAt: Date
}

export function listImportFiles(userId: string): Promise<SavedFile[]> {
  return db
    .select({
      id: importFiles.id,
      filename: importFiles.filename,
      fileType: importFiles.fileType,
      size: importFiles.size,
      savedAt: importFiles.savedAt,
    })
    .from(importFiles)
    .where(eq(importFiles.userId, userId))
    .orderBy(desc(importFiles.savedAt), importFiles.filename)
}

export async function readImportFile(
  userId: string,
  id: string,
): Promise<{ filename: string; content: Buffer } | null> {
  const [row] = await db
    .select({ filename: importFiles.filename, content: importFiles.content })
    .from(importFiles)
    .where(and(eq(importFiles.userId, userId), eq(importFiles.id, id)))
  return row ?? null
}

/** The saved monthly statements, latest upload first. */
export function readStatementFiles(userId: string): Promise<{ filename: string; content: Buffer }[]> {
  return db
    .select({ filename: importFiles.filename, content: importFiles.content })
    .from(importFiles)
    .where(and(eq(importFiles.userId, userId), eq(importFiles.fileType, 'TORIZAN')))
    .orderBy(desc(importFiles.savedAt))
}

/** Only the file goes; the trades and dividends read from it stay. */
export async function deleteImportFile(userId: string, id: string): Promise<void> {
  await db.delete(importFiles).where(and(eq(importFiles.userId, userId), eq(importFiles.id, id)))
}
