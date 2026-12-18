import type { ReactNode } from 'react'
import type { Live } from '../api/useLive'
import { EmptyState, ErrorState, LoadingState } from './StateViews'

// Renders a live read: loading while it loads, the error view with
// a retry when the service cannot be reached, the empty view when
// there is nothing to show, and the children once data arrives.
// An error is never rendered as data.
export function LiveView<T>({
  live,
  what,
  emptyTitle,
  emptyBody,
  children,
}: {
  live: Live<T>
  what: string
  emptyTitle: string
  emptyBody: string
  children: (data: T) => ReactNode
}) {
  if (live.status === 'loading') return <LoadingState what={what} />
  if (live.status === 'error') {
    return (
      <ErrorState
        title="We could not load this screen"
        body="Your records are safe. Check your connection and try again."
        onRetry={live.reload}
      />
    )
  }
  if (live.data === null) return <EmptyState title={emptyTitle} body={emptyBody} />
  return <>{children(live.data)}</>
}
