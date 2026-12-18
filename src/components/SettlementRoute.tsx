import type { Receipt } from '../api/client'
import { formatMoney } from '../api/money'
import { shortDateTime } from '../api/dates'
import { settlementWaitingWords } from '../api/split'

// The supplier share on a receipt, in plain words: whether the
// supplier side confirmed it, and the one fee row when a fee was
// charged. Route proof lives in Audit, linked below.

function CheckIcon() {
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.5 12.5l5 5L19.5 7" />
    </svg>
  )
}

export function SettlementRoute({ receipt }: { receipt: Receipt; tillLabel?: string }) {
  const obligation = receipt.obligation
  const settled = obligation.state === 'Settled'
  const waiting = obligation.state === 'Due' || obligation.state === 'Pending'
  if (!settled && !waiting) return null

  const proof = obligation.settlementProof
  const confirmed = settled && proof?.preimageRevealed === true
  const share = formatMoney(obligation.amountBaseUnits, receipt.asset)
  const fee = settled ? obligation.settlementFeeBaseUnits : undefined
  const largeFee = settled ? obligation.largeSettlement?.totalFeeBaseUnits : undefined
  const shownFee = fee ?? largeFee
  const waitingWords = settlementWaitingWords(obligation.pendingReason, share)

  return (
    <div className="s1-route">
      {confirmed && proof ? (
        <div className="s1-route-banner s1-route-ok" role="status">
          <span className="s1-route-banner-icon">
            <CheckIcon />
          </span>
          <p>
            <b>Supplier share confirmed.</b> The supplier side confirmed receiving <b>{share}</b> ·{' '}
            {shortDateTime(proof.settledAt)}.
          </p>
        </div>
      ) : (
        <div className="s1-route-banner s1-route-wait" role="status">
          <span className="s1-route-banner-icon">
            <span className="s1-spin s1-small" aria-hidden="true" />
          </span>
          <p>
            <b>{waitingWords.headline}</b> {waitingWords.body}
          </p>
        </div>
      )}
      {shownFee !== undefined && (
        <div className="s1-route-rows">
          <div className="s1-kv">
            <span>Fee</span>
            <b>
              {BigInt(shownFee) === 0n
                ? 'No fee was charged'
                : `${formatMoney(shownFee, receipt.asset)}, from your balance, not the supplier share`}
            </b>
          </div>
        </div>
      )}
      <div className="s1-route-actions">
        <a className="s1-btn s1-soft s1-small" href="#/retailer/audit">
          View route proof in Audit
        </a>
      </div>
    </div>
  )
}
