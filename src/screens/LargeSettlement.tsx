import { useEffect, useState } from 'react'
import { client } from '../api/client'
import type { LargeSettlementView, RelationshipView } from '../api/client'
import { formatMoney } from '../api/money'
import { useLive } from '../api/useLive'
import { RelationshipPicker, useRelationshipPointer } from '../components/RelationshipPicker'
import { RequireSession } from '../components/AccountForm'
import { useSession } from '../api/session'
import { ConfirmSheet, SheetBackButton } from '../components/ConfirmSheet'
import { showToast } from '../components/StateViews'
import '../home1to1.css'
import '../largeSettlement.css'

// Big amount: every supplier share currently owed, paid in
// parts when one payment cannot carry it. The supplier
// receives the full amount, and Settled waits for the
// supplier side to confirm. The payment hash is the proof.

function SplitIcon({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="6" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="12" r="3" />
      <path d="M8.5 7.5L15 11M8.5 16.5L15 13" />
    </svg>
  )
}

interface LargeData {
  relationship: RelationshipView
  view: LargeSettlementView
  supplierName: string
}

async function loadLarge(relationshipId: string): Promise<LargeData> {
  const [relationship, view] = await Promise.all([
    client.getRelationship(relationshipId),
    client.getLargeSettlement(relationshipId),
  ])
  const supplierName = view.supplierName ?? 'your supplier'
  return { relationship, view, supplierName }
}

export default function LargeSettlement() {
  return (
    <RequireSession heading="Big amount">
      <LargeSettlementBody />
    </RequireSession>
  )
}

function LargeSettlementBody() {
  const { merchant } = useSession()
  const [relationshipId, setRelationshipId] = useRelationshipPointer()
  const [confirming, setConfirming] = useState(false)
  const [whyOpen, setWhyOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [hashOpen, setHashOpen] = useState(false)
  const live = useLive<LargeData>(
    () => (relationshipId ? loadLarge(relationshipId) : Promise.reject(new Error('No relationship opened yet.'))),
    [relationshipId],
  )
  const view = live.data?.view ?? null
  const inFlight = view?.state === 'sending' || view?.state === 'partial'

  // While parts are in flight the screen re-reads on its own,
  // so Settled lands here the moment the supplier confirms.
  useEffect(() => {
    if (!inFlight) return
    const timer = window.setInterval(() => live.reload(), 3000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inFlight])

  async function send() {
    if (!relationshipId || busy) return
    setBusy(true)
    try {
      const next = await client.sendLargeSettlement(relationshipId, view?.amountBaseUnits)
      setConfirming(false)
      showToast(
        next.state === 'settled'
          ? `Settled in full: ${formatMoney(next.amountBaseUnits, next.asset)} confirmed by the supplier.`
          : 'Sent in parts. The supplier is only marked paid when every part lands.',
      )
      live.reload()
    } catch (caught) {
      showToast(
        'The payment could not be sent. Nothing was taken. Try again.',
        true,
      )
      live.reload()
    } finally {
      setBusy(false)
    }
  }

  async function cancel() {
    if (!relationshipId || busy) return
    setBusy(true)
    try {
      await client.cancelLargeSettlement(relationshipId)
      showToast('Cancelled before it was sent. Nothing was taken.')
      live.reload()
    } catch (caught) {
      showToast(
        'Parts on their way cannot be cancelled. Settled parts stay settled, and parts that fail return.',
        true,
      )
      live.reload()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="hm ls">
      <div className="ls-hero">
        <span className="hm-tag hm-example">Live · testnet</span>
        <h2>One big amount, paid in parts.</h2>
        <p>
          When one payment cannot carry the full amount, it travels in parts at the same time.
          The supplier receives the full amount. RVD is a testnet trial unit with no cash value.
          The supplier is only marked paid when the full amount confirms on the supplier side.
        </p>
      </div>

      <RelationshipPicker value={relationshipId} onChange={setRelationshipId} />

      {live.status === 'loading' && !live.data && (
        <div className="hm-card" aria-label="Loading">
          <p className="ls-muted">Loading…</p>
        </div>
      )}
      {live.status === 'error' && !live.data && (
        <div className="hm-card" role="alert">
          <h3>We could not load this page</h3>
          <p className="ls-muted" style={{ marginTop: 8 }}>
            The service could not be reached. Nothing was changed.
          </p>
          <div className="ls-actions">
            <button type="button" className="hm-btn hm-lime" onClick={live.reload}>
              Try again
            </button>
          </div>
        </div>
      )}

      {live.data && view && (
        <LargeCard
          canSend={merchant?.id === live.data.relationship.retailerId}
          data={live.data}
          busy={busy}
          hashOpen={hashOpen}
          onToggleHash={() => setHashOpen((open) => !open)}
          onSend={() => setConfirming(true)}
          onWhy={() => setWhyOpen(true)}
          onCheck={live.reload}
          onCancel={() => void cancel()}
        />
      )}

      {confirming && view && (
        <ConfirmSheet
          title={`Send ${formatMoney(view.amountBaseUnits, view.asset)} in parts?`}
          body={`This pays ${formatMoney(view.amountBaseUnits, view.asset)} in up to ${view.maxParts} parts, covering ${view.obligationCount} supplier ${view.obligationCount === 1 ? 'share' : 'shares'} currently owed. Fees do not come out of the supplier share, so the supplier receives the full amount. The supplier is only marked paid when every part lands and the supplier side confirms.`}
          confirmLabel="Send in parts"
          busy={busy}
          onConfirm={() => void send()}
          onCancel={() => setConfirming(false)}
        />
      )}
      {whyOpen && (
        <div
          className="overlay on"
          role="dialog"
          aria-modal="true"
          aria-label="Why split it?"
          onClick={(event) => {
            if (event.target === event.currentTarget) setWhyOpen(false)
          }}
        >
          <div className="sheet">
            <div className="grab" aria-hidden="true" />
            <div className="sheet-head">
              <SheetBackButton onBack={() => setWhyOpen(false)} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <h2>Why split it?</h2>
                <p>One payment can only carry so much at once.</p>
              </div>
              <button type="button" className="xbtn" aria-label="Close" onClick={() => setWhyOpen(false)}>
                ✕
              </button>
            </div>
            <ul className="ls-notes">
              <li>
                <b>A big amount may not fit in one payment.</b> Splitting it into parts lets the
                full amount travel at the same time.
              </li>
              <li>
                <b>The supplier receives the full amount.</b> Fees do not come out of the supplier
                share.
              </li>
              <li>
                <b>Part count is not proof.</b> The supplier confirmation and the payment hash are
                the proof.
              </li>
              <li>
                <b>Partly paid is a real state.</b> If a part fails, it is tried again. Nothing
                reads Settled until the supplier side confirms the full amount, and a payment
                that fails in full returns every part.
              </li>
            </ul>
            <div className="ls-actions">
              <button type="button" className="hm-btn hm-lime hm-full" onClick={() => setWhyOpen(false)}>
                Understood
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function LargeCard({
  canSend,
  data,
  busy,
  hashOpen,
  onToggleHash,
  onSend,
  onWhy,
  onCheck,
  onCancel,
}: {
  canSend: boolean
  data: LargeData
  busy: boolean
  hashOpen: boolean
  onToggleHash: () => void
  onSend: () => void
  onWhy: () => void
  onCheck: () => void
  onCancel: () => void
}) {
  const { view, supplierName } = data
  const asset = view.asset
  const money = (amount: string) => formatMoney(amount, asset)
  const record = view.settlement
  const parts = view.state === 'ready' ? null : (record?.parts ?? null)
  const settledByPayment = view.state === 'settled' ? view.amountBaseUnits : '0'
  const sharePercent = data.relationship.terms.supplierShareBps / 100
  const shareWords = Number.isInteger(sharePercent) ? String(sharePercent) : String(sharePercent)

  return (
    <div className="hm-card ls-card">
      <div className="ls-head">
        <div>
          <h3>Pay a big amount in parts</h3>
          <p className="ls-muted">
            {view.state === 'settled'
              ? `${money(view.amountBaseUnits)} was owed to ${supplierName} from sales already made`
              : `${money(view.amountBaseUnits)} is owed to ${supplierName} from sales already made`}
            {BigInt(view.advanceTotalBaseUnits) > 0n
              ? ` on ${money(view.advanceTotalBaseUnits)} of advances`
              : ''}
            . Till sales still arrive whole, then split {shareWords}% to the supplier by the
            agreed terms.
          </p>
        </div>
        <span className="hm-tag hm-example">Live · testnet</span>
      </div>

      <div className="hm-kv-wrap">
        <div className="hm-kv">
          <span>Supplier invoice · {supplierName}</span>
          <b>{money(view.amountBaseUnits)}</b>
        </div>
        <div className="hm-kv">
          <span>{view.state === 'settled' ? 'Repaid in total' : 'Already repaid sale by sale'}</span>
          <b>{money(view.alreadyRepaidBaseUnits)}</b>
        </div>
        {view.state !== 'ready' && (
          <div className="hm-kv">
            <span>Settled by this payment so far</span>
            <b>{money(settledByPayment)}</b>
          </div>
        )}
        <div className="hm-kv">
          <span>Still owed after this payment</span>
          <b>{money(view.stillOwedAfterBaseUnits)}</b>
        </div>
        {record?.totalFeeBaseUnits !== undefined && (
          <div className="hm-kv">
            <span>Fee</span>
            <b>{money(record.totalFeeBaseUnits)}, not taken from the supplier share</b>
          </div>
        )}
        <div className="hm-kv">
          <span>Supplier shares covered</span>
          <b>{view.obligationCount}</b>
        </div>
      </div>

      {parts ? (
        parts.map((part, index) => (
          <div className="ls-part" key={`${part.amountBaseUnits}-${index}`}>
            <span className={`hm-avatar-dot ${view.state === 'settled' ? 'hm-l' : 'hm-p'}`}>
              <SplitIcon />
            </span>
            <span className="ls-grow">
              <b>
                Part {index + 1} of {parts.length}
              </b>
              <p>{view.state === 'settled' ? 'Landed with the supplier' : 'On its way to the supplier'}</p>
            </span>
            <span className="ls-amt">{money(part.amountBaseUnits)}</span>
            <span
              className={`hm-tag ${
                view.state === 'settled'
                  ? 'hm-settled'
                  : view.state === 'failed' || view.state === 'cancelled'
                    ? 'ls-tag-error'
                    : 'hm-waiting'
              }`}
            >
              {view.state === 'settled'
                ? 'Settled'
                : view.state === 'failed'
                  ? 'Failed'
                  : view.state === 'cancelled'
                    ? 'Cancelled'
                    : 'In flight'}
            </span>
          </div>
        ))
      ) : view.state === 'ready' ? (
        <div className="ls-part">
          <span className="hm-avatar-dot hm-p">
            <SplitIcon />
          </span>
          <span className="ls-grow">
            <b>{`Up to ${view.maxParts} parts`}</b>
            <p>Part amounts show here once sending starts.</p>
          </span>
          <span className="ls-amt">{money(view.amountBaseUnits)}</span>
          <span className="hm-tag hm-waiting">Ready to send</span>
        </div>
      ) : null}

      {!canSend && (
        <div className="ls-banner ls-wait">
          <span className="ls-cdot">i</span>
          <span>
            <b>You are viewing this as the supplier.</b> The shop sends this payment. You can
            follow its state here, and it only reads Settled when your side confirms the full
            amount.
          </span>
        </div>
      )}

      {view.state === 'ready' && BigInt(view.amountBaseUnits) > 0n && (
        <>
          <div className="ls-banner ls-wait">
            <span className="ls-cdot">!</span>
            <span>
              <b>This amount may travel in parts.</b> Paying {money(view.amountBaseUnits)} can
              split into up to {view.maxParts} parts. The supplier receives the full amount.
            </span>
          </div>
          <div className="ls-actions">
            {canSend && (
              <button type="button" className="hm-btn hm-lime" disabled={busy} onClick={onSend}>
                Send {money(view.amountBaseUnits)} in parts
              </button>
            )}
            <button type="button" className="hm-btn hm-soft" onClick={onWhy}>
              Why split it?
            </button>
          </div>
        </>
      )}

      {view.state === 'ready' && BigInt(view.amountBaseUnits) === 0n && (
        <div className="ls-banner ls-ok">
          <span className="ls-cdot">✓</span>
          <span>
            <b>Nothing is owed right now.</b> When supplier shares build up from sales, they can
            be settled here in one big payment in parts.
          </span>
        </div>
      )}

      {(view.state === 'sending' || view.state === 'partial') && (
        <>
          <div className="ls-status">
            <span className="ls-spin" aria-hidden="true" />
            <span>
              <b>
                {view.state === 'partial'
                  ? 'Partly on its way. A part failed and is being tried again.'
                  : 'Parts are in flight.'}
              </b>{' '}
              The supplier is only marked paid when every part lands and the supplier side
              confirms the full amount. You can leave this screen. The payment keeps its own
              record.
            </span>
          </div>
          <div className="ls-actions">
            <button type="button" className="hm-btn hm-lime" onClick={onCheck}>
              Check status
            </button>
            {canSend && (
              <button type="button" className="hm-btn hm-soft" disabled={busy} onClick={onCancel}>
                Cancel payment
              </button>
            )}
          </div>
        </>
      )}

      {view.state === 'failed' && (
        <>
          <div className="ls-banner ls-wait">
            <span className="ls-cdot">!</span>
            <span>
              <b>Nothing settled, and nothing was taken.</b> The payment failed in full, so the
              full {money(view.amountBaseUnits)} is still owed and every part returned.
            </span>
          </div>
          <div className="ls-actions">
            {canSend && (
              <button type="button" className="hm-btn hm-lime" disabled={busy} onClick={onSend}>
                Try the parts again
              </button>
            )}
            <a className="hm-btn hm-soft" href="#/retailer/receiving">
              Check receiving
            </a>
          </div>
        </>
      )}

      {view.state === 'cancelled' && (
        <>
          <div className="ls-banner ls-wait">
            <span className="ls-cdot">!</span>
            <span>
              <b>This payment was cancelled before it landed.</b> Nothing settled, so the full{' '}
              {money(view.amountBaseUnits)} is still owed. A fresh send issues a new supplier
              invoice.
            </span>
          </div>
          <div className="ls-actions">
            {canSend && (
              <button type="button" className="hm-btn hm-lime" disabled={busy} onClick={onSend}>
                Send {money(view.amountBaseUnits)} in parts
              </button>
            )}
            <button type="button" className="hm-btn hm-soft" onClick={onWhy}>
              Why split it?
            </button>
          </div>
        </>
      )}

      {view.state === 'settled' && record && (
        <>
          <div className="ls-banner ls-ok">
            <span className="ls-cdot">✓</span>
            <span>
              <b>
                Settled in full. {supplierName} confirmed {money(view.amountBaseUnits)} received.
              </b>{' '}
              {money(view.alreadyRepaidBaseUnits)} has now been repaid in total
              {BigInt(view.stillOwedAfterBaseUnits) > 0n
                ? `, and ${money(view.stillOwedAfterBaseUnits)} is still owed on the advance as more sales land.`
                : ', and the advance is cleared.'}
            </span>
          </div>
          <div className="hm-kv-wrap">
            <div className="hm-kv">
              <span>Proof of payment</span>
              <b>Supplier confirmation and payment hash</b>
            </div>
          </div>
          {record.paymentHash && (
            <div className="ls-hash">
              <div className="ls-hlab">Payment hash</div>
              <div className="ls-hval">
                {hashOpen
                  ? record.paymentHash
                  : `${record.paymentHash.slice(0, 18)}…${record.paymentHash.slice(-6)}`}
              </div>
              <div className="ls-hash-actions">
                <button
                  type="button"
                  className="hm-btn hm-soft hm-small"
                  onClick={() => {
                    void navigator.clipboard?.writeText(record.paymentHash ?? '')
                    showToast('Payment hash copied.')
                  }}
                >
                  Copy hash
                </button>
                <button type="button" className="hm-btn hm-soft hm-small" onClick={onToggleHash}>
                  {hashOpen ? 'Show short hash' : 'Show full hash'}
                </button>
              </div>
            </div>
          )}
          <div className="ls-actions">
            <a className="hm-btn hm-lime" href="#/retailer/receipts">
              See the receipts
            </a>
            <a className="hm-btn hm-soft" href="#/retailer/audit">
              See the audit trail
            </a>
          </div>
        </>
      )}

    </div>
  )
}
