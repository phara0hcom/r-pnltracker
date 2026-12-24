/**
 * A loading ring for a control waiting on the server.
 *
 * `PendingButton` is the button every server write goes through: disabled while
 * the call is in flight, so a second press cannot send it twice, with the ring
 * inside so the press visibly registered. It takes the screen's own class, so
 * each button keeps its look.
 */
import styles from './Spinner.module.scss'
import { cx } from '~/lib/cx'

export function Spinner({ className }: { className?: string }) {
  return <span className={cx(styles.spinner, className)} aria-hidden="true" />
}

export function PendingButton({
  pending,
  disabled,
  className,
  children,
  type = 'button',
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { pending: boolean }) {
  return (
    <button
      {...rest}
      type={type}
      disabled={pending || disabled === true}
      aria-busy={pending || undefined}
      className={cx(className, pending && styles.button)}
    >
      {pending ? <Spinner /> : null}
      {children}
    </button>
  )
}
