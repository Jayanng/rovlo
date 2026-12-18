import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { ObligationStatus, ScreenState } from '../types'
import { OBLIGATION_STATUS_TEXT } from '../types'
import { StatusChip } from './StatusChip'
import { BrandMark } from './Brand'

export function ObligationBadge({ state }: { state: ObligationStatus }) {
  return <StatusChip word={OBLIGATION_STATUS_TEXT[state]} />
}

// Loading, empty and error follow the approved design state views: skeleton
// cards while records load, the dotted empty art with one clear
// action, and the error box with Try again. An error is never
// rendered as data.
export function LoadingState({ what }: { what: string }) {
  return (
    <div className="skel-grid" role="status" aria-live="polite" aria-label={`Loading ${what}`}>
      {[0, 1, 2, 3].map((card) => (
        <div className="skel" key={card} aria-hidden="true">
          <i style={{ width: '42%' }} />
          <i style={{ width: '78%' }} />
          <i style={{ width: '60%', marginBottom: 0 }} />
        </div>
      ))}
      <p className="loading-note">Loading {what}…</p>
    </div>
  )
}

export function EmptyState({ title, body, action }: { title: string; body: string; action?: ReactNode }) {
  return (
    <div className="empty">
      <div className="art" aria-hidden="true">
        <span>
          <BrandMark dark size={36} />
        </span>
      </div>
      <h3>{title}</h3>
      <p>{body}</p>
      {action}
    </div>
  )
}

export function ErrorState({ title, body, onRetry }: { title: string; body: string; onRetry: () => void }) {
  return (
    <div className="errorbox" role="alert">
      <div className="art" aria-hidden="true">
        !
      </div>
      <h3>{title}</h3>
      <p>{body}</p>
      <button type="button" className="btn lime" onClick={onRetry}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M20 12a8 8 0 1 1-2.3-5.6M20 3v5h-5" />
        </svg>
        Try again
      </button>
    </div>
  )
}

export function ScreenBody({
  state,
  what,
  emptyTitle,
  emptyBody,
  children,
}: {
  state: ScreenState
  what: string
  emptyTitle: string
  emptyBody: string
  children: ReactNode
}) {
  if (state === 'loading') return <LoadingState what={what} />
  if (state === 'error')
    return (
      <ErrorState
        title="We could not load this page"
        body="The connection dropped before your data arrived. Nothing was changed. Your balances and receipts are as they were."
        onRetry={() => window.location.reload()}
      />
    )
  if (children) return <>{children}</>
  return <EmptyState title={emptyTitle} body={emptyBody} />
}

// Toasts follow the approved design: a dark pill with a lime tick, or a red
// mark for an error, gone after a few seconds. Any screen can raise
// one with showToast; the shell renders the host once.
const TOAST_EVENT = 'rovlo:toast'

export function showToast(message: string, error = false) {
  window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { message, error } }))
}

interface ToastItem {
  id: number
  message: string
  error: boolean
  leaving: boolean
}

export function ToastHost() {
  const [toasts, setToasts] = useState<ToastItem[]>([])

  useEffect(() => {
    let nextId = 1
    function onToast(event: Event) {
      const detail = (event as CustomEvent<{ message: string; error: boolean }>).detail
      const id = nextId++
      setToasts((current) => [...current.slice(-2), { id, message: detail.message, error: detail.error, leaving: false }])
      window.setTimeout(() => {
        setToasts((current) => current.map((toast) => (toast.id === id ? { ...toast, leaving: true } : toast)))
        window.setTimeout(() => {
          setToasts((current) => current.filter((toast) => toast.id !== id))
        }, 320)
      }, 4200)
    }
    window.addEventListener(TOAST_EVENT, onToast)
    return () => window.removeEventListener(TOAST_EVENT, onToast)
  }, [])

  return (
    <div id="toasts" aria-live="polite">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`toast${toast.error ? ' err' : ''}${toast.leaving ? ' leaving' : ''}`}
          role={toast.error ? 'alert' : 'status'}
        >
          <span className="tic" aria-hidden="true">
            {toast.error ? '!' : '✓'}
          </span>
          <span>{toast.message}</span>
        </div>
      ))}
    </div>
  )
}
