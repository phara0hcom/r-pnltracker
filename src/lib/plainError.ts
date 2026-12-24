/**
 * The error a server function sends to the browser.
 *
 * Drizzle's names the whole statement and every value bound to it — amounts,
 * dates, the user id — and the screens show an error's message as it is. The
 * original is what gets reported; the browser gets a sentence.
 *
 * Matched on the message, not the class: this module is reached from
 * `start.ts`, which is in the client bundle, and Drizzle must not be.
 */
export function plainError(error: unknown): unknown {
  if (!(error instanceof Error) || !error.message.startsWith('Failed query:')) return error
  return new Error('The database did not accept that, or could not be reached. Try again in a moment.')
}
