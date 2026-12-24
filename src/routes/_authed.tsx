/**
 * Auth guard layout.
 *
 * `beforeLoad` runs before any child loader, so an unauthenticated visitor is
 * redirected without a single query touching the database.
 */
import { createFileRoute, Outlet, redirect } from '@tanstack/react-router'
import { useEffect } from 'react'
import { AppShell } from '~/components/AppShell'
import { isNetworkFailure } from '~/lib/offline/messages'
import { getSessionUser, type SessionUser } from '~/lib/session'

/** Who was signed in on this page last. Only ever set in the browser. */
let lastUser: SessionUser | null = null

/**
 * Asked on every navigation, a sort or a page of a table included. With no
 * network and no saved answer it rejects, and that took down a screen whose
 * figures were all in memory; the server still checks every request that
 * reaches it.
 */
async function currentUser(): Promise<SessionUser | null> {
  if (typeof window === 'undefined') return getSessionUser()
  try {
    lastUser = await getSessionUser()
    return lastUser
  } catch (error) {
    if (lastUser && isNetworkFailure(error)) return lastUser
    throw error
  }
}

export const Route = createFileRoute('/_authed')({
  beforeLoad: async ({ location }) => {
    const user = await currentUser()
    if (!user) {
      throw redirect({
        to: '/signin',
        // Preserved so sign-in returns to the page that was requested. Without
        // its hash: Better Auth refuses a return address that has one.
        search: { redirect: `${location.pathname}${location.searchStr}` },
      })
    }
    return { user }
  },
  component: AuthedLayout,
})

function AuthedLayout() {
  const { user } = Route.useRouteContext()
  // The first one comes with the page, not from the call above.
  useEffect(() => {
    lastUser = user
  }, [user])
  return (
    <AppShell user={user}>
      <Outlet />
    </AppShell>
  )
}
