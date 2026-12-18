import { useCallback, useEffect, useRef, useState } from 'react'
import { ServiceError } from './client'

export type LiveStatus = 'loading' | 'ready' | 'error'

export interface Live<T> {
  status: LiveStatus
  data: T | null
  error: ServiceError | null
  reload: () => void
}

// Loads live data once, and reports loading, ready, and error states
// the screens render directly. Nothing is shown until the service
// answers, and an error never renders as data. Lists also re-read
// when the app returns to the foreground, so balances, statuses,
// and lists update themselves without merchant action.
export function useLive<T>(load: () => Promise<T>, deps: unknown[]): Live<T> {
  const [status, setStatus] = useState<LiveStatus>('loading')
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<ServiceError | null>(null)
  const [tick, setTick] = useState(0)
  const loadRef = useRef(load)
  loadRef.current = load
  const dataRef = useRef<T | null>(null)
  dataRef.current = data
  const reload = useCallback(() => setTick((current) => current + 1), [])
  const reloadRef = useRef(reload)
  reloadRef.current = reload

  useEffect(() => {
    function onReturn() {
      if (!document.hidden) reloadRef.current()
    }
    document.addEventListener('visibilitychange', onReturn)
    window.addEventListener('focus', onReturn)
    return () => {
      document.removeEventListener('visibilitychange', onReturn)
      window.removeEventListener('focus', onReturn)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    setStatus((current) => (current === 'ready' ? current : 'loading'))
    loadRef
      .current()
      .then((result) => {
        if (cancelled) return
        setData(result)
        setError(null)
        setStatus('ready')
      })
      .catch((caught: unknown) => {
        if (cancelled) return
        setError(
          caught instanceof ServiceError
            ? caught
            : new ServiceError('The service could not be reached. Check your connection and try again.', 'service_unreachable', 0, true),
        )
        // A failed refresh keeps the last good read on screen.
        // Only a first load with nothing to show is an error
        // state, so polling never flashes an error over data.
        setStatus(dataRef.current !== null ? 'ready' : 'error')
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick])

  return { status, data, error, reload }
}

// Re-reads live data on an interval while `active` holds and the
// screen is visible, for payment progress and for screens waiting
// on the other side, such as a supplier invite or a stock
// confirmation. A failed poll leaves the last good read on
// screen, and the next poll tries again. Stops the moment the
// caller switches it off, and pauses while the tab is hidden.
export function usePolling<T>(load: () => Promise<T>, active: boolean, intervalMs: number, deps: unknown[]): Live<T> {
  const live = useLive<T>(load, [...deps, active])
  const reloadRef = useRef(live.reload)
  reloadRef.current = live.reload
  useEffect(() => {
    if (!active) return undefined
    const timer = window.setInterval(() => {
      if (!document.hidden) reloadRef.current()
    }, intervalMs)
    return () => window.clearInterval(timer)
  }, [active, intervalMs])
  return live
}
