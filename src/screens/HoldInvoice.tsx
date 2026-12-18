import { useEffect, useState } from 'react'
import { client } from '../api/client'
import type { HoldView, RelationshipView } from '../api/client'
import { formatMoney, parseAmountToBaseUnits } from '../api/money'
import { useLive } from '../api/useLive'
import { RelationshipPicker, useRelationshipPointer } from '../components/RelationshipPicker'
import { RequireSession } from '../components/AccountForm'
import { useSession } from '../api/session'
import { ConfirmSheet } from '../components/ConfirmSheet'
import { showToast } from '../components/StateViews'
import '../home1to1.css'
import '../largeSettlement.css'
import '../paymentFlows.css'

// Hold invoice, matched to the approved design: the
// supplier advance is held where both sides can see it,
// Rovlo holds the release key, and it only becomes the
// retailer's when the stock is confirmed in hand within a
// short confirmation window in hours. This is
// operator-trusted, not trustless escrow, stated plainly on
// every state. Expiry and cancel return the funds to the
// supplier. A dispute keeps the funds held while Rovlo
// works it with both sides. Release is all-or-nothing on
// one hold invoice. Every figure is live.

interface HoldData {
  relationship: RelationshipView
  view: HoldView
}

async function loadHold(relationshipId: string): Promise<HoldData> {
  const [relationship, view] = await Promise.all([
    client.getRelationship(relationshipId),
    client.getHoldInvoice(relationshipId),
  ])
  return { relationship, view }
}

export default function HoldInvoice() {
  return (
    <RequireSession heading="Held payment">
      <HoldBody />
    </RequireSession>
  )
}

function hoursLeft(expiresAt: string): string {
  const ms = Date.parse(expiresAt) - Date.now()
  if (ms <= 0) return 'the window has run out'
  const hours = Math.floor(ms / 3600000)
  const minutes = Math.floor((ms % 3600000) / 60000)
  if (hours >= 1) return `${hours} hour${hours === 1 ? '' : 's'}${minutes > 0 ? ` ${minutes} min` : ''} left`
  return `${Math.max(1, minutes)} min left`
}

function HoldBody() {
  const { merchant } = useSession()
  const [relationshipId, setRelationshipId] = useRelationshipPointer()
  const [amount, setAmount] = useState('100')
  const [windowHours, setWindowHours] = useState('6')
  const [formError, setFormError] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmingStock, setConfirmingStock] = useState(false)
  const [confirmAction, setConfirmAction] = useState<null | 'cancel' | 'release'>(null)
  const [hashOpen, setHashOpen] = useState(false)
  const [freshTerms, setFreshTerms] = useState(false)
  const live = useLive<HoldData>(
    () => (relationshipId ? loadHold(relationshipId) : Promise.reject(new Error('No relationship opened yet.'))),
    [relationshipId],
  )
  const view = live.data?.view ?? null
  const record = view?.hold ?? null
  const state = freshTerms ? 'terms' : (view?.state ?? 'terms')
  const inFlight = state === 'funding' || state === 'releasing'

  useEffect(() => {
    if (!inFlight) return
    const timer = window.setInterval(() => {
      if (!document.hidden) live.reload()
    }, 4000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inFlight])

  const isRetailer = merchant?.id === live.data?.relationship.retailerId
  const isSupplier = merchant?.id === live.data?.relationship.supplierId
  const supplierName = view?.supplierName ?? (isSupplier ? (merchant?.name ?? 'You') : 'your supplier')
  const asset = view?.asset ?? { code: 'RVD', decimals: 8 }
  const money = (value: string) => formatMoney(value, asset)
  const holdAmount = record ? money(record.amountBaseUnits) : money('10000000000')
  const sharePercent = view?.supplierShareBps !== undefined ? view.supplierShareBps / 100 : null

  async function run(action: () => Promise<HoldView>, done: string) {
    if (busy) return
    setBusy(true)
    try {
      const next = await action()
      setFreshTerms(false)
      setConfirmingStock(false)
      setConfirmAction(null)
      showToast(done)
      if (next.state === 'released') showToast('Released. The advance is open.')
      live.reload()
    } catch (caught) {
      showToast('That action could not be completed. Nothing was changed. Try again.', true)
      live.reload()
    } finally {
      setBusy(false)
    }
  }

  function create() {
    if (!relationshipId || !view) return
    let base: string
    try {
      base = parseAmountToBaseUnits(amount, asset)
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : 'Enter a hold amount greater than 0.')
      return
    }
    if (BigInt(base) > BigInt(view.maxAmountBaseUnits)) {
      setFormError(`That hold amount is larger than Rovlo will hold on one invoice. The limit here is ${money(view.maxAmountBaseUnits)}.`)
      return
    }
    const hours = Number(windowHours)
    if (!Number.isInteger(hours) || hours < 1 || hours > 24) {
      setFormError('The confirmation window is a whole number of hours, from 1 to 24.')
      return
    }
    setFormError('')
    void run(
      () => client.createHoldInvoice(relationshipId, base, hours),
      `Hold requested. Ask ${supplierName} to fund it.`,
    )
  }

  const steps: Array<[string, string]> = [
    ['terms', 'Terms agreed'],
    ['funding', 'Supplier funds the hold'],
    ['held', record ? `${holdAmount} held` : 'Advance held'],
    ['confirm', 'Shop confirms stock'],
    ['released', 'Released, advance opens'],
  ]
  const order: Record<string, number> = {
    terms: 0, funding: 1, held: 2, dispute: 3, releasing: 4, released: 4, cancelled: 2, expired: 2,
  }
  const stepIndex = confirmingStock ? 3 : (order[state] ?? 0)

  return (
    <div className="hm ls">
      <div className="ls-hero">
        <span className="hm-tag hm-example">Live · testnet</span>
        <h2>Advance release, held until stock lands.</h2>
        <p>
          The supplier advance is held where both sides can see it, and it only becomes the
          shop's when the stock is confirmed in hand within a short window. RVD is a testnet
          trial unit with no cash value.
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
        <div className="hm-card ls-card">
          <div className="ls-head">
            <div>
              <h3>Advance release, held until stock lands</h3>
              <p className="ls-muted">
                {record
                  ? `The supplier's ${holdAmount} is held where both sides can see it. It only becomes the shop's when the stock is confirmed in hand within a short window.`
                  : isSupplier
                    ? 'Lock the advance until the stock lands. Both sides can see it while it is held, and no debt opens before the shop confirms.'
                    : 'Ask the supplier to lock the advance until the stock lands. Both sides can see it while it is held.'}
              </p>
            </div>
            <span className="hm-tag hm-example">Live · testnet</span>
          </div>

          <div className="hm-kv-wrap">
            <div className="hm-kv">
              <span>{record ? 'Held amount' : 'Example amount'}</span>
              <b>{record ? holdAmount : `${holdAmount} example`}</b>
            </div>
            <div className="hm-kv">
              <span>From</span>
              <b>{supplierName}</b>
            </div>
            <div className="hm-kv">
              <span>Releases when</span>
              <b>Shop confirms stock</b>
            </div>
            <div className="hm-kv">
              <span>Confirmation window</span>
              <b>
                {record ? `${record.windowHours} hours` : `${view.defaultWindowHours} hours`}
                {record && ['funding', 'held'].includes(state) ? ` · ${hoursLeft(record.expiresAt)}` : ''}
              </b>
            </div>
            <div className="hm-kv">
              <span>Release key</span>
              <b>Held by Rovlo · operator-trusted</b>
            </div>
          </div>

          <ol className="sf-timeline">
            {steps.map(([id, label], index) => (
              <li
                key={id}
                className={index < stepIndex || (state === 'released' && index === 4) ? 'done' : index === stepIndex ? 'now' : ''}
              >
                <span className="sf-tdot">{index < stepIndex || (state === 'released' && index === 4) ? '✓' : ''}</span>
                <span>
                  <b>{label}</b>
                  {id === 'held' && state === 'dispute' && <p>Dispute open. Funds stay held.</p>}
                  {id === 'held' && (state === 'cancelled' || state === 'expired') && (
                    <p>Hold {state}. Funds returned.</p>
                  )}
                </span>
              </li>
            ))}
          </ol>

          {state === 'terms' && (
            <>
              <div className="sf-check">
                <span className="ls-cdot">1</span>
                <span>
                  <b>Supplier locks the advance into a hold invoice.</b> Both sides can see it. It
                  is not the retailer's yet.
                </span>
              </div>
              <div className="sf-check">
                <span className="ls-cdot">2</span>
                <span>
                  <b>Stock travels, inside a short confirmation window</b> in hours. The shop
                  owes nothing while the payment sits held, and expiry returns the funds to the
                  supplier.
                </span>
              </div>
              <div className="sf-check">
                <span className="ls-cdot">3</span>
                <span>
                  <b>The shop confirms the stock arrived,</b> and only then does the advance
                  release and open.
                  {sharePercent !== null
                    ? ` From there each sale sends ${sharePercent}% back to the supplier by the relationship terms.`
                    : ''}
                </span>
              </div>
              {isRetailer ? (
                <>
                  {formError && (
                    <div className="ls-banner ls-wait" role="alert">
                      <span className="ls-cdot">!</span>
                      <span>{formError}</span>
                    </div>
                  )}
                  <form
                    style={{ marginTop: 16 }}
                    onSubmit={(event) => {
                      event.preventDefault()
                      create()
                    }}
                  >
                    <div className="hm-field">
                      <label htmlFor="holdAmt">Hold amount ({asset.code})</label>
                      <input
                        id="holdAmt"
                        type="number"
                        min="0.01"
                        step="0.01"
                        value={amount}
                        onChange={(event) => setAmount(event.target.value)}
                      />
                      <p className="hm-hint">
                        Example amount. Change it to the stock advance the supplier will lock in,
                        up to {money(view.maxAmountBaseUnits)}.
                      </p>
                    </div>
                    <div className="hm-field">
                      <label htmlFor="holdWindow">Confirmation window (hours)</label>
                      <input
                        id="holdWindow"
                        type="number"
                        min="1"
                        max="24"
                        step="1"
                        value={windowHours}
                        onChange={(event) => setWindowHours(event.target.value)}
                      />
                      <p className="hm-hint">
                        Short, in hours. If the stock is not confirmed inside the window, the hold
                        expires and the funds return to the supplier.
                      </p>
                    </div>
                    <div className="ls-actions">
                      <button type="submit" className="hm-btn hm-lime" disabled={busy}>
                        Ask supplier to fund the hold
                      </button>
                    </div>
                  </form>
                </>
              ) : (
                <div className="ls-banner ls-wait">
                  <span className="ls-cdot">i</span>
                  <span>
                    <b>You are viewing this as the supplier.</b> The shop asks for the hold here,
                    then you fund it. Rovlo holds the release key, so this is operator-trusted,
                    not trustless escrow.
                  </span>
                </div>
              )}
            </>
          )}

          {state === 'funding' && record && (
            <>
              <div className="ls-status">
                <span className="ls-spin" aria-hidden="true" />
                <span>
                  <b>Waiting for {supplierName} to fund the hold.</b> Share the hold reference
                  below. The {holdAmount} is not locked until they pay into it, and no debt exists
                  yet.
                </span>
              </div>
              <div className="sf-addr">
                <span className="sf-mono">
                  {record.reference} · {holdAmount} · confirmation window {record.windowHours}{' '}
                  hours
                </span>
                <button
                  type="button"
                  className="hm-btn hm-lime hm-small"
                  onClick={() => {
                    void navigator.clipboard?.writeText(record.reference)
                    showToast('Hold reference copied.')
                  }}
                >
                  Copy
                </button>
              </div>
              <div className="ls-actions">
                {isSupplier && (
                  <button
                    type="button"
                    className="hm-btn hm-lime"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () => client.holdInvoiceAction(relationshipId!, 'fund'),
                        `${holdAmount} is held and visible to both sides.`,
                      )
                    }
                  >
                    {busy ? 'Funding…' : `Fund the hold · ${holdAmount}`}
                  </button>
                )}
                <button type="button" className="hm-btn hm-soft" onClick={live.reload}>
                  Check status
                </button>
                <button
                  type="button"
                  className="hm-btn hm-soft"
                  disabled={busy}
                  onClick={() => setConfirmAction('cancel')}
                >
                  Cancel the request
                </button>
              </div>
            </>
          )}

          {state === 'held' && record && !confirmingStock && (
            <>
              <div className="ls-banner ls-ok">
                <span className="ls-cdot">✓</span>
                <span>
                  <b>{holdAmount} is held and visible to both sides.</b> Rovlo holds the release
                  key, so this is operator-trusted, not trustless escrow: you trust Rovlo to
                  release only when the stock is confirmed, and to return the {holdAmount} to the
                  supplier if the short confirmation window runs out ({hoursLeft(record.expiresAt)}
                  ).
                </span>
              </div>
              <div className="ls-actions">
                {isRetailer && (
                  <button type="button" className="hm-btn hm-lime" onClick={() => setConfirmingStock(true)}>
                    Stock has arrived. Check it
                  </button>
                )}
                <button
                  type="button"
                  className="hm-btn hm-soft"
                  disabled={busy}
                  onClick={() =>
                    void run(
                      () => client.holdInvoiceAction(relationshipId!, 'dispute', 'Something is wrong with this delivery.'),
                      'Dispute open. The funds stay held.',
                    )
                  }
                >
                  Something is wrong
                </button>
                <button
                  type="button"
                  className="hm-btn hm-soft"
                  disabled={busy}
                  onClick={() => setConfirmAction('cancel')}
                >
                  Cancel and return {holdAmount}
                </button>
              </div>
            </>
          )}

          {state === 'held' && record && confirmingStock && (
            <>
              <div className="sf-check">
                <span className="ls-cdot">✓</span>
                <span>
                  Count the delivery against the order: <b>{holdAmount} of stock</b> agreed.
                </span>
              </div>
              <div className="sf-check">
                <span className="ls-cdot">✓</span>
                <span>Check condition. Confirming releases the full {holdAmount} and opens the advance.</span>
              </div>
              <div className="ls-actions">
                <button
                  type="button"
                  className="hm-btn hm-lime"
                  disabled={busy}
                  onClick={() => setConfirmAction('release')}
                >
                  Stock is complete. Release {holdAmount}
                </button>
                <button
                  type="button"
                  className="hm-btn hm-soft"
                  disabled={busy}
                  onClick={() =>
                    void run(
                      () => client.holdInvoiceAction(relationshipId!, 'dispute', 'Delivery is short.'),
                      'Dispute open. The funds stay held.',
                    )
                  }
                >
                  Delivery is short
                </button>
              </div>
            </>
          )}

          {state === 'releasing' && record && (
            <>
              <div className="ls-status">
                <span className="ls-spin" aria-hidden="true" />
                <span>
                  <b>Releasing {holdAmount}.</b> The held payment is on its way to the shop. The
                  advance opens the moment it lands.
                  
                </span>
              </div>
              <div className="ls-actions">
                <button type="button" className="hm-btn hm-lime" onClick={live.reload}>
                  Check release
                </button>
              </div>
            </>
          )}

          {state === 'released' && record && (
            <>
              <div className="ls-banner ls-ok">
                <span className="ls-cdot">✓</span>
                <span>
                  <b>{holdAmount} released. The advance is open.</b>
                  {sharePercent !== null
                    ? ` From here every sale sends ${sharePercent}% back to the supplier by the relationship terms, until ${holdAmount} clears.`
                    : ` From here sales repay the supplier by the relationship terms, until ${holdAmount} clears.`}
                </span>
              </div>
              <div className="ls-hash">
                <div className="ls-hlab">Release hash</div>
                <div className="ls-hval">
                  {hashOpen ? record.paymentHash : `${record.paymentHash.slice(0, 18)}…${record.paymentHash.slice(-6)}`}
                </div>
                <div className="ls-hash-actions">
                  <button
                    type="button"
                    className="hm-btn hm-soft hm-small"
                    onClick={() => {
                      void navigator.clipboard?.writeText(record.paymentHash)
                      showToast('Release hash copied.')
                    }}
                  >
                    Copy hash
                  </button>
                  <button type="button" className="hm-btn hm-soft hm-small" onClick={() => setHashOpen((open) => !open)}>
                    {hashOpen ? 'Show short hash' : 'Show full hash'}
                  </button>
                </div>
              </div>
              <div className="ls-actions">
                <a className="hm-btn hm-lime" href={isSupplier ? '#/supplier/shops' : '#/retailer/relationships'}>
                  {isSupplier ? 'See your shops' : 'See your supplier'}
                </a>
                {isRetailer && (
                  <button type="button" className="hm-btn hm-soft" onClick={() => setFreshTerms(true)}>
                    Start a fresh hold
                  </button>
                )}
              </div>
            </>
          )}

          {state === 'dispute' && record && (
            <>
              <div className="ls-banner ls-wait">
                <span className="ls-cdot">!</span>
                <span>
                  <b>Dispute open. The {holdAmount} stays held.</b>{' '}
                  {record.disputeReason ? `${record.disputeReason} ` : ''}
                  The funds stay held while Rovlo, who holds the release key, works the dispute
                  with both sides. That operator trust is stated plainly, not dressed up as
                  trustless escrow. One hold invoice releases in full or returns in full: a short
                  delivery is settled by returning this hold and opening a fresh hold for the
                  agreed amount.
                </span>
              </div>
              <div className="ls-actions">
                {isRetailer && (
                  <button
                    type="button"
                    className="hm-btn hm-lime"
                    disabled={busy}
                    onClick={() => setConfirmAction('release')}
                  >
                    Stock is complete. Release {holdAmount}
                  </button>
                )}
                <button
                  type="button"
                  className="hm-btn hm-soft"
                  disabled={busy}
                  onClick={() => setConfirmAction('cancel')}
                >
                  Cancel and return all {holdAmount}
                </button>
                <button
                  type="button"
                  className="hm-btn hm-soft"
                  disabled={busy}
                  onClick={() =>
                    void run(
                      () => client.holdInvoiceAction(relationshipId!, 'dispute', 'Rovlo asked to step in on this dispute.'),
                      'Rovlo has the dispute record. The funds stay held.',
                    )
                  }
                >
                  Ask Rovlo to step in
                </button>
              </div>
            </>
          )}

          {state === 'cancelled' && record && (
            <>
              <div className="ls-banner ls-wait">
                <span className="ls-cdot">!</span>
                <span>
                  <b>
                    {record.fundedAt
                      ? `Hold cancelled. ${holdAmount} returned to the supplier.`
                      : 'Cancelled before funding. Nothing was locked.'}
                  </b>{' '}
                  No advance opened and no debt was created. Either side can start a fresh hold
                  when they are ready.
                </span>
              </div>
              <div className="ls-actions">
                {isRetailer && (
                  <button type="button" className="hm-btn hm-lime" onClick={() => setFreshTerms(true)}>
                    Start a fresh hold
                  </button>
                )}
                <a className="hm-btn hm-soft" href={isSupplier ? '#/supplier/shops' : '#/retailer/relationships'}>
                  {isSupplier ? 'See your shops' : 'See your supplier'}
                </a>
              </div>
            </>
          )}

          {state === 'expired' && record && (
            <>
              <div className="ls-banner ls-wait">
                <span className="ls-cdot">!</span>
                <span>
                  <b>The hold expired and {holdAmount} returned to the supplier.</b> The stock was
                  not confirmed within the short {record.windowHours}-hour window, so the hold
                  expired and returned to the supplier. No advance opened and no debt was created.
                </span>
              </div>
              <div className="ls-actions">
                {isRetailer && (
                  <button type="button" className="hm-btn hm-lime" onClick={() => setFreshTerms(true)}>
                    Ask for a fresh hold
                  </button>
                )}
                <a className="hm-btn hm-soft" href={isSupplier ? '#/supplier/shops' : '#/retailer/relationships'}>
                  {isSupplier ? 'See your shops' : 'See your supplier'}
                </a>
              </div>
            </>
          )}

        </div>
      )}

      {confirmAction === 'cancel' && record && (
        <ConfirmSheet
          title={record.fundedAt ? `Cancel and return ${holdAmount}?` : 'Cancel before funding?'}
          body={
            record.fundedAt
              ? `The held ${holdAmount} returns to ${supplierName}. No advance opens and no debt is created.`
              : 'Nothing was locked yet. No advance opens and no debt is created.'
          }
          confirmLabel={record.fundedAt ? `Return ${holdAmount}` : 'Cancel the request'}
          busy={busy}
          onConfirm={() =>
            void run(
              () => client.holdInvoiceAction(relationshipId!, 'cancel'),
              record.fundedAt ? `${holdAmount} returned to the supplier.` : 'Cancelled before funding. Nothing was locked.',
            )
          }
          onCancel={() => setConfirmAction(null)}
        />
      )}
      {confirmAction === 'release' && record && (
        <ConfirmSheet
          title={`Release ${holdAmount}?`}
          body={`Confirming the stock is complete releases the full ${holdAmount} and opens the advance. Rovlo holds the release key and releases only on this confirmation.`}
          confirmLabel={`Release ${holdAmount}`}
          busy={busy}
          onConfirm={() =>
            void run(() => client.holdInvoiceAction(relationshipId!, 'confirm'), 'Releasing the hold.')
          }
          onCancel={() => setConfirmAction(null)}
        />
      )}
    </div>
  )
}
