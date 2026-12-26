import { useQuery } from '@tanstack/react-query'
import styles from './StatementCheck.module.scss'
import { ACCOUNT_LABEL, qty } from '~/components/format'
import { Section, Table } from '~/components/screen'
import { checkSavedStatements } from '~/server/importFiles'

/** Whether each saved statement's month-end holdings agree with the trades. */
export function StatementCheck() {
  const { data: checks = [] } = useQuery({
    queryKey: ['statement-check'],
    queryFn: () => checkSavedStatements(),
  })
  if (checks.length === 0) return null

  const mismatches = checks.flatMap((check) => check.mismatches.map((row) => ({ ...row, asOf: check.asOf })))
  const unread = checks.flatMap((check) => check.unread.map((message) => `${check.asOf}: ${message}`))
  const agreed = checks.filter((check) => check.mismatches.length === 0 && check.unread.length === 0).length

  return (
    <Section
      title="Check against Rakuten"
      description="Units held at each month end on your saved statements, compared with your trades settled by then."
    >
      <p className={styles.summary}>
        {agreed} of {checks.length} statement{checks.length === 1 ? '' : 's'} match
        {agreed === 1 ? 'es' : ''} your trades.
      </p>
      {unread.length > 0 ? (
        <ul className={styles.unread}>
          {unread.map((message, index) => (
            <li key={`${message}-${String(index)}`}>{message}</li>
          ))}
        </ul>
      ) : null}
      {mismatches.length > 0 ? (
        <>
          <p className={styles.hint}>
            Usually a trade history export is missing. Import one covering the month, and this updates.
          </p>
          <Table>
            <thead>
              <tr>
                <th scope="col">Month end</th>
                <th scope="col">Holding</th>
                <th scope="col">Account</th>
                <th scope="col" data-numeric>Rakuten</th>
                <th scope="col" data-numeric>App</th>
              </tr>
            </thead>
            <tbody>
              {mismatches.map((row) => (
                <tr key={`${row.asOf}-${row.name}-${row.accountType}`}>
                  <td>{row.asOf}</td>
                  <td>{row.name}</td>
                  <td>{ACCOUNT_LABEL[row.accountType] ?? row.accountType}</td>
                  <td data-numeric>{qty(row.statement)}</td>
                  <td data-numeric>{qty(row.app)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </>
      ) : null}
    </Section>
  )
}
