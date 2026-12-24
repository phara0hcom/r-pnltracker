/**
 * Sign-in. Google is the only provider, and the allowlist is enforced
 * server-side — a successful Google login from another account is still refused.
 */
import { createFileRoute, redirect } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import styles from './signin.module.scss'
import { GoogleMark } from '~/components/icons/GoogleMark'
import { clearSavedCopies } from '~/components/offline/offlineStore'
import { PendingButton } from '~/components/ui/Spinner'
import { signIn } from '~/lib/auth-client'
import { getSessionUser } from '~/lib/session'

export const Route = createFileRoute('/signin')({
  validateSearch: z.object({
    redirect: z.string().optional(),
    error: z.string().optional(),
  }),
  beforeLoad: async () => {
    // Already signed in — skip the form.
    const user = await getSessionUser()
    if (user) throw redirect({ to: '/dashboard' })
  },
  component: SignIn,
})

function SignIn() {
  const { redirect: redirectTo, error } = Route.useSearch()
  const [starting, setStarting] = useState(false)

  // Rendering at all means there is no session — signed out here or elsewhere,
  // expired, or refused — so nothing saved under the last one stays behind.
  useEffect(() => {
    void clearSavedCopies()
  }, [])

  return (
    <div className={styles.page}>
      <main className={styles.card}>
        <div className={styles.brand}>
          <span className={styles.brandMark} aria-hidden="true">
            ¥
          </span>
          <h1 className={styles.title}>PnL Tracker</h1>
        </div>
        <p className={styles.subtitle}>Rakuten Securities portfolio &amp; trading journal</p>

        {error ? (
          <p className={styles.error} role="alert">
            {error === 'unauthorised'
              ? 'That account is not authorised to sign in.'
              : 'Sign-in failed. Please try again.'}
          </p>
        ) : null}

        <PendingButton
          className={styles.googleButton}
          pending={starting}
          onClick={() => {
            setStarting(true)
            // Success leaves for Google, so only a refusal needs the button back.
            signIn
              .social({ provider: 'google', callbackURL: redirectTo ?? '/dashboard' })
              .then((result) => {
                if (result.error) setStarting(false)
              })
              .catch(() => {
                setStarting(false)
              })
          }}
        >
          {starting ? null : <GoogleMark />}
          Continue with Google
        </PendingButton>

        <p className={styles.note}>Access is restricted to a single authorised account.</p>
      </main>
    </div>
  )
}
