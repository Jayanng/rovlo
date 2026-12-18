import { useEffect, useRef } from 'react'

// Round back arrow at the top left of every sheet, as in the
// approved design. In a multi-step sheet it returns one step;
// in a single sheet it closes to the page behind. The close
// button stays top right.
export function SheetBackButton({
  onBack,
  label = 'Back',
  disabled,
}: {
  onBack: () => void
  label?: string
  disabled?: boolean
}) {
  return (
    <button type="button" className="backbtn icon-only sheet-back" aria-label={label} title={label} disabled={disabled} onClick={onBack}>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M20 12H5M11 5l-7 7 7 7" />
      </svg>
    </button>
  )
}

// Sheet behaviour shared by every overlay, as in the approved design: the
// page behind stops scrolling, Escape closes, focus lands in the
// sheet and returns to where it was when the sheet goes away.
export function useSheetBehaviour(onEscape: () => void, enabled = true) {
  const sheetRef = useRef<HTMLDivElement | null>(null)
  const escapeRef = useRef(onEscape)
  escapeRef.current = onEscape

  useEffect(() => {
    if (!enabled) return
    const previouslyFocused = document.activeElement as HTMLElement | null
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const focusTimer = window.setTimeout(() => {
      const target = sheetRef.current?.querySelector<HTMLElement>('input, select, .xbtn, button.btn')
      target?.focus({ preventScroll: true })
    }, 60)
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') escapeRef.current()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      window.clearTimeout(focusTimer)
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = previousOverflow
      previouslyFocused?.focus?.({ preventScroll: true })
    }
  }, [enabled])

  return sheetRef
}

// Confirmation sheet for actions that change or end a record, in
// the approved design shape: grab handle, title with a close button, the
// change in plain words, Not yet beside the confirm button.
// Nothing behind a sheet happens until the merchant confirms it.
export function ConfirmSheet({
  title,
  body,
  confirmLabel,
  onConfirm,
  onCancel,
  busy,
  danger,
}: {
  title: string
  body: string
  confirmLabel: string
  onConfirm: () => void
  onCancel: () => void
  busy?: boolean
  danger?: boolean
}) {
  const sheetRef = useSheetBehaviour(() => {
    if (!busy) onCancel()
  })
  // Closing or deleting a record reads red, as in the approved design.
  // Anything else confirms in lime.
  const isDanger = danger ?? /^(close|delete|remove)\b/i.test(title)

  return (
    <div
      className="overlay on"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(event) => {
        if (!busy && event.target === event.currentTarget) onCancel()
      }}
    >
      <div className="sheet" ref={sheetRef}>
        <div className="grab" aria-hidden="true" />
        <div className="sheet-head">
          <SheetBackButton onBack={onCancel} disabled={busy} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2>{title}</h2>
          </div>
          <button type="button" className="xbtn" aria-label="Close" disabled={busy} onClick={onCancel}>
            ✕
          </button>
        </div>
        <p style={{ color: 'var(--ink2)', lineHeight: 1.6, fontSize: 15.5 }}>{body}</p>
        <div className="actions">
          <button type="button" className="btn soft" disabled={busy} onClick={onCancel}>
            Not yet
          </button>
          <button
            type="button"
            className={`btn ${isDanger ? 'danger' : 'lime'}`}
            disabled={busy}
            onClick={onConfirm}
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
