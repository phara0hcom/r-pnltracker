/**
 * The navigation itself: links, the signed-in user, and sign out.
 *
 * Split out of `AppShell` because it is rendered twice — in the desktop sidebar
 * and inside the mobile drawer. Ten links plus the `scope`-carrying active-link
 * logic duplicated across two branches would drift the first time one is
 * touched.
 *
 * `collapsed` is the desktop icon rail. The drawer never passes it: it opens
 * over the whole screen, where there is no width to save.
 */
import * as Tooltip from '@radix-ui/react-tooltip'
import { Link, useRouterState } from '@tanstack/react-router'
import { useState } from 'react'
import { NAV_ICONS, type NavRoute } from './icons/NavIcons'
import styles from './SidebarNav.module.scss'
import { clearSavedCopies, noteSignedOut } from '~/components/offline/offlineStore'
import { useAccountFilter } from '~/components/ui/AccountSwitch'
import { useRememberedMarketParam } from '~/components/ui/rememberedMarket'
import { Spinner } from '~/components/ui/Spinner'
import { signOut } from '~/lib/auth-client'
import { cx } from '~/lib/cx'
import type { SessionUser } from '~/lib/session'

/**
 * Order down the sidebar. The icon comes from `NAV_ICONS`, keyed by the route.
 * `remembersMarket` puts back the market last picked there — see
 * `rememberedMarket`.
 */
const NAV: { to: NavRoute; label: string; remembersMarket?: true }[] = [
  { to: '/dashboard', label: 'Dashboard' },
  { to: '/trades', label: 'Trades' },
  { to: '/positions', label: 'Positions', remembersMarket: true },
  { to: '/playbook', label: 'Playbook' },
  { to: '/playbook/setups', label: 'Setups' },
  { to: '/dividends', label: 'Dividends' },
  { to: '/calendar', label: 'Calendar' },
  { to: '/stats', label: 'Stats' },
  { to: '/nisa', label: 'NISA' },
  { to: '/tax', label: 'Tax' },
  { to: '/import', label: 'Import' },
  { to: '/settings', label: 'Settings' },
]

const isUnder = (pathname: string, to: string) => pathname === to || pathname.startsWith(`${to}/`)

/**
 * Whether a deeper entry of the nav owns `pathname`, so `to` must not light up
 * as well. Playbook matches `/playbook/setups` by prefix, and two current links
 * — two `aria-current="page"` — say nothing about where you are. Only then is
 * the match made exact: a position page, under Playbook and under nothing
 * deeper, still marks Playbook.
 */
const shadowed = (pathname: string, to: NavRoute) =>
  NAV.some((other) => other.to !== to && other.to.startsWith(`${to}/`) && isUnder(pathname, other.to))

/**
 * Wraps a control in a tooltip only while the rail is collapsed.
 *
 * Expanded, the label is right there and a tooltip repeating it is noise.
 * Radix rather than `title` for the keyboard-focus and ARIA handling — an icon
 * rail is unusable if the only way to identify anything is to hover it.
 */
function RailLabel({
  label,
  collapsed,
  children,
}: {
  label: string
  collapsed: boolean
  children: React.ReactNode
}) {
  if (!collapsed) return children

  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className={styles.tooltip} side="right" sideOffset={8}>
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}

export function SidebarNav({
  user,
  collapsed = false,
}: {
  user: SessionUser
  collapsed?: boolean
}) {
  const [account] = useAccountFilter()
  const market = useRememberedMarketParam()
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  // Never reset: every path out of sign-out ends in a full-page redirect.
  const [signingOut, setSigningOut] = useState(false)
  const [signOutFailed, setSignOutFailed] = useState(false)

  return (
    /*
     * The provider lives here rather than in `AppShell`: this component owns
     * the only tooltips in the nav, and depending on an ancestor to supply the
     * context made it unrenderable anywhere else — which its own test found
     * immediately.
     *
     * Delay 0: on an icon rail the tooltip is the label, not a hint.
     */
    <Tooltip.Provider delayDuration={0}>
      <ul className={styles.navList}>
        {NAV.map((item) => {
          const Icon = NAV_ICONS[item.to]
          return (
            <li key={item.to}>
              <RailLabel label={item.label} collapsed={collapsed}>
                <Link
                  to={item.to}
                  /*
                   * Carried on every link, including the screens that do not
                   * use it. Those declare `scope` purely so it survives the trip
                   * — dropping it on Trades meant a detour there silently reset
                   * the switch, which is the whole reason it has its own key
                   * rather than sharing Trades' `account`.
                   */
                  search={{
                    scope: account !== 'ALL' ? account : undefined,
                    ...(item.remembersMarket && market ? { market } : {}),
                  }}
                  // Active by path alone. The search a link carries is where it
                  // would take you back to, not what the screen must show for
                  // the link to be the current one — Positions on JP is still
                  // Positions when the remembered market is US.
                  activeOptions={{ includeSearch: false, exact: shadowed(pathname, item.to) }}
                  className={cx(styles.navLink, collapsed && styles.navLinkRail)}
                  activeProps={{
                    className: cx(
                      styles.navLink,
                      collapsed && styles.navLinkRail,
                      styles.navLinkActive,
                    ),
                  }}
                >
                  <Icon className={styles.navIcon} />
                  {/* Hidden, never removed. The tooltip is a *description* —
                      Radix wires it up only while it is open — so dropping the
                      text leaves the link with no accessible name at all, and a
                      screen reader announces ten identical "link"s. */}
                  <span className={collapsed ? 'visually-hidden' : undefined}>{item.label}</span>
                </Link>
              </RailLabel>
            </li>
          )
        })}
      </ul>

      <div className={styles.footer}>
        {collapsed ? null : (
          <div className={styles.user}>
            <span className={styles.userName}>{user.name}</span>
            <span className={styles.userEmail}>{user.email}</span>
          </div>
        )}
        {signOutFailed ? (
          <p className={styles.signOutFailed} role="alert">
            Still signed in: the server could not be reached. Try again with a connection.
          </p>
        ) : null}
        <RailLabel label={`Sign out — ${user.name}`} collapsed={collapsed}>
          <button
            type="button"
            className={cx(styles.signOut, collapsed && styles.signOutRail)}
            disabled={signingOut}
            aria-busy={signingOut || undefined}
            onClick={() => {
              setSigningOut(true)
              setSignOutFailed(false)
              /*
               * The saved figures go first, and are not held up by sign-out:
               * with no network it fails, and the device must still be left
               * clean. But only the server can end the session — its cookie is
               * out of this page's reach — so a failure is said, not hidden
               * behind a sign-in page that would let the next visitor in.
               */
              void clearSavedCopies()
                .catch(() => undefined)
                .then(() => signOut())
                .then(({ error }) => {
                  if (error) throw new Error(error.message)
                  noteSignedOut()
                  window.location.replace('/signin')
                })
                .catch(() => {
                  setSigningOut(false)
                  setSignOutFailed(true)
                })
            }}
          >
            {signingOut ? (
              <span className={cx(styles.navIcon, styles.navIconBusy)}>
                <Spinner />
              </span>
            ) : (
            <svg
              className={styles.navIcon}
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M6 14H3.5A1.5 1.5 0 0 1 2 12.5v-9A1.5 1.5 0 0 1 3.5 2H6" />
              <path d="M10.5 11 14 8l-3.5-3M14 8H6" />
            </svg>
            )}
            <span className={collapsed ? 'visually-hidden' : undefined}>Sign out</span>
          </button>
        </RailLabel>
      </div>
    </Tooltip.Provider>
  )
}
