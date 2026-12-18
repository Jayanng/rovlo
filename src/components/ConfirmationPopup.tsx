import { useState } from 'react'
import { SheetBackButton, useSheetBehaviour } from './ConfirmSheet'
import '../fundsKeep.css'

// Confirmation sheet in the approved design success shape: lime tick,
// a heading and subheading in the words of what actually happened
// (a Fiber sale, a cash sale, and a refund each read differently,
// and none of them is an on-chain transaction), receipt summary
// with the split (sale, supplier share, and what the retailer
// keeps), an explorer link only when a real chain transaction hash
// is known, the payment reference with copy when only a Fiber
// payment hash exists, and a Done button. It stays until the
// merchant closes it, never on a timer. The screen behind it has
// already updated.
export function ConfirmationPopup({
  heading,
  subheading,
  amount,
  counterparty,
  counterpartyLabel = 'Paid to',
  time,
  fee,
  feeLabel = 'Fee for sending the supplier share',
  split,
  reason,
  extraRows,
  explorerUrl,
  paymentReference,
  noReferenceNote,
  doneLabel = 'Done',
  onDone,
}: {
  // What happened, in contract words, from the caller that knows:
  // "Customer payment received", "Cash payment recorded", "Sale
  // refunded". The defaults stay honest for a payment with no
  // caller wording: on chain is claimed only with an explorer link.
  heading?: string
  subheading?: string
  amount: string
  counterparty: string
  counterpartyLabel?: string
  time: string
  fee?: string
  // Whose fee the fee row shows. The only caller that passes a fee
  // passes the supplier share settlement fee, so that is the
  // default label; a caller with a different fee names it here.
  feeLabel?: string
  // The split of this payment, from the receipt: the sale and its
  // word, the supplier share and its word, and what the retailer
  // keeps after the supplier share. The fee stays its own row.
  split?: {
    sale: { amount: string; word: string }
    supplier: { amount: string; word: string }
    kept: string
  }
  // Why the split came out as it did, in plain words: a
  // protected sale, a share capped by the debt left, nothing
  // owed, or a share Due on its rhythm. The tone follows the
  // reason, blue for protected, amber for Due, green for good.
  reason?: { text: string; tone: string } | null
  // Debt figures beside the split, when the record carries
  // them: debt now, and debt after the share settles.
  extraRows?: { label: string; value: string }[]
  explorerUrl?: string
  paymentReference?: string
  // A cash sale carries no payment reference, and the receipt
  // says so instead of showing a reference that is not one.
  noReferenceNote?: string
  doneLabel?: string
  onDone: () => void
}) {
  const sheetRef = useSheetBehaviour(onDone)
  const [copied, setCopied] = useState(false)
  const title = heading ?? 'Payment received'
  const subtitle = subheading ?? (explorerUrl ? 'Confirmed on chain' : 'Confirmed by the receiving side')

  async function copyReference() {
    if (!paymentReference) return
    try {
      await navigator.clipboard.writeText(paymentReference)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="overlay on" role="dialog" aria-modal="true" aria-label={title}>
      <div className="sheet" ref={sheetRef}>
        <div className="grab" aria-hidden="true" />
        <div className="sheet-head" style={{ marginBottom: 0 }}>
          <SheetBackButton onBack={onDone} label="Back to the page behind" />
          <button type="button" className="xbtn" aria-label="Close" onClick={onDone}>
            ✕
          </button>
        </div>
        <div className="center" style={{ paddingTop: 8 }}>
          <div className="success-art" aria-hidden="true">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4.5 12.5l5 5L19.5 7" />
            </svg>
          </div>
          <h2>{title}</h2>
          <p className="sub" style={{ maxWidth: 400, margin: '10px auto 0' }}>
            {subtitle}
          </p>
        </div>
        <div className="card" style={{ marginTop: 22 }}>
          <dl className="receipt-rows">
            <div className="receipt-row">
              <span className="receipt-label">Amount</span>
              <span className="receipt-value">{amount}</span>
            </div>
            <div className="receipt-row">
              <span className="receipt-label">{counterpartyLabel}</span>
              <span className="receipt-value">{counterparty}</span>
            </div>
            <div className="receipt-row">
              <span className="receipt-label">When</span>
              <span className="receipt-value">{time}</span>
            </div>
            {split !== undefined && (
              <>
                <div className="receipt-row">
                  <span className="receipt-label">Supplier share</span>
                  <span className="receipt-value">
                    {split.supplier.amount}: {split.supplier.word}
                  </span>
                </div>
                <div className="receipt-row">
                  <span className="receipt-label">You keep</span>
                  <span className="receipt-value">{split.kept}</span>
                </div>
              </>
            )}
            {fee !== undefined && (
              <div className="receipt-row">
                <span className="receipt-label">{feeLabel}</span>
                <span className="receipt-value">{fee}</span>
              </div>
            )}
            {extraRows?.map((row) => (
              <div className="receipt-row" key={row.label}>
                <span className="receipt-label">{row.label}</span>
                <span className="receipt-value">{row.value}</span>
              </div>
            ))}
          </dl>
          {reason && (
            <p className={`fk-reason ${reason.tone}`} role="status">
              {reason.text}
            </p>
          )}
        </div>
        {explorerUrl && (
          <p style={{ textAlign: 'center' }}>
            <a href={explorerUrl} target="_blank" rel="noreferrer">
              View on chain explorer
            </a>
          </p>
        )}
        {paymentReference ? (
          <p style={{ textAlign: 'center', overflowWrap: 'anywhere' }}>
            Payment reference: <code>{paymentReference}</code>{' '}
            <button type="button" className="linkbtn" onClick={() => void copyReference()}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          </p>
        ) : noReferenceNote ? (
          <p className="hint" style={{ textAlign: 'center' }}>
            {noReferenceNote}
          </p>
        ) : null}
        <div className="actions">
          <button type="button" className="btn lime full" onClick={onDone}>
            {doneLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
