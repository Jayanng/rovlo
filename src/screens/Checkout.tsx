import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { client } from '../api/client'
import type { Receipt, SaleView, TillPublicView } from '../api/client'
import { formatMoney } from '../api/money'
import { usePolling } from '../api/useLive'
import { useSession } from '../api/session'
import { parseQrPayload } from '../../contract/src/index.ts'
import type { QrPayload } from '../../contract/src/index.ts'
import { INVOICE_STATUS_TEXT, SALE_STATUS_TEXT } from '../types'
import { StatusChip } from '../components/StatusChip'
import { QrCode } from '../components/QrCode'
import { ShortHash } from '../components/ShortHash'
import { ProgressPopup } from '../components/ProgressPopup'
import type { ProgressStage } from '../components/ProgressPopup'
import { ConfirmationPopup } from '../components/ConfirmationPopup'
import { TestnetNote } from '../components/MoneyNotes'
import { payLinkUrl } from '../api/paylink'

// The shop sale screen. This screen stays with the shop; only the
// payment code is turned to the customer. The customer sees the
// amount, the shop they are paying, the till, and the code, and
// nothing about how the shop settles behind the till.
export default function Checkout() {
  const { signedIn } = useSession()
  const [tillId, setTillId] = useState('')
  const [till, setTill] = useState<TillPublicView | null>(null)
  const [tillError, setTillError] = useState<string | null>(null)
  const [tillBusy, setTillBusy] = useState(false)
  const [payloadText, setPayloadText] = useState('')
  const [payload, setPayload] = useState<QrPayload | null>(null)
  const [payloadError, setPayloadError] = useState<string | null>(null)
  const [saleId, setSaleId] = useState('')
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  const [receiptError, setReceiptError] = useState<string | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [showConfirmation, setShowConfirmation] = useState(false)
  const confirmationShownRef = useRef<string | null>(null)
  // The pay link token stands only in the answer that minted
  // it, never on a sale read, so this screen holds it only
  // after the shop makes a fresh link here.
  const [mintedLink, setMintedLink] = useState<{ saleId: string; token: string } | null>(null)
  const [mintBusy, setMintBusy] = useState(false)
  const [mintError, setMintError] = useState<string | null>(null)
  const confirmationDismissedRef = useRef<string | null>(null)

  const saleLive = usePolling<SaleView>(
    () => (signedIn && saleId.trim() ? client.getSale(saleId.trim()) : Promise.reject(new Error('Sign in to follow a sale.'))),
    signedIn && saleId.trim().length > 0,
    2000,
    [saleId, signedIn],
  )
  const sale = saleLive.data
  const salePaid = sale !== null && sale.status === 'Paid'
  const saleExpired = sale !== null && sale.status === 'Expired'

  useEffect(() => {
    if (!salePaid || !sale) return
    // Once per paid sale id: polling re-reads the sale every 2
    // seconds, and Back dismisses for that sale.
    if (confirmationShownRef.current === sale.id || confirmationDismissedRef.current === sale.id) return
    confirmationShownRef.current = sale.id
    setShowConfirmation(true)
  }, [salePaid, sale])

  // The receipt is read as soon as the sale is paid, so the
  // confirmation can carry the payment reference.
  useEffect(() => {
    if (!salePaid || !sale) return
    let liveCheck = true
    void client
      .getReceipt(sale.id)
      .then((found) => {
        if (liveCheck) setReceipt(found)
      })
      .catch(() => {
        // The receipt appears once the service answers; the
        // manual load below stays available.
      })
    return () => {
      liveCheck = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [salePaid])

  async function loadTill(event: FormEvent) {
    event.preventDefault()
    setTillError(null)
    setTillBusy(true)
    try {
      const found = await client.getTillPublic(tillId.trim())
      setTill(found)
    } catch {
      setTill(null)
      setTillError('The till could not be found. Check the till ID and try again.')
    } finally {
      setTillBusy(false)
    }
  }

  function checkPayload(event: FormEvent) {
    event.preventDefault()
    setPayloadError(null)
    setConfirmed(false)
    setReceipt(null)
    setReceiptError(null)
    setShowConfirmation(false)
    try {
      const parsed = parseQrPayload(payloadText.trim())
      if (till && parsed.tillId !== till.tillId) {
        setPayloadError('This payment request belongs to a different till. Check the till and the amount before you pay.')
        setPayload(null)
        setSaleId('')
        return
      }
      setPayload(parsed)
      // The sale in the payment request is the sale this screen
      // follows, so progress and the receipt arrive on their own.
      setSaleId(parsed.saleId)
    } catch {
      setPayload(null)
      setSaleId('')
      setPayloadError('That payment request could not be read. Ask the till to show it again.')
    }
  }

  // Make a fresh pay link for the waiting sale. The old link
  // stops working, so this is a tap, never automatic.
  async function mintLink() {
    if (!sale || mintBusy) return
    setMintBusy(true)
    setMintError(null)
    try {
      const minted = await client.mintPayLink(sale.id)
      if (minted.payLink?.token) {
        setMintedLink({ saleId: minted.id, token: minted.payLink.token })
      } else {
        setMintError('The fresh pay link could not be read. Try again.')
      }
      saleLive.reload()
    } catch (caught: unknown) {
      setMintError(
        caught instanceof Error
          ? caught.message
          : 'The fresh pay link could not be made. Try again.',
      )
    } finally {
      setMintBusy(false)
    }
  }

  async function loadReceipt() {
    if (!sale) return
    setReceiptError(null)
    try {
      setReceipt(await client.getReceipt(sale.id))
    } catch {
      setReceiptError('The receipt could not be loaded yet. Try again in a short while.')
    }
  }

  const shopName = till ? till.merchantName : 'the shop'
  const progressStages: ProgressStage[] = [
    { label: 'You check the amount', state: confirmed ? 'done' : 'running' },
    { label: 'Customer approves in their wallet', state: confirmed && !salePaid ? 'running' : salePaid ? 'done' : 'waiting' },
    { label: 'Waiting for the payment to confirm', state: salePaid ? 'done' : 'waiting' },
    { label: 'Payment confirmed', state: salePaid ? 'done' : 'waiting' },
  ]

  return (
    <section aria-labelledby="checkout-title">
      <div className="resp-checkout-wrap" style={{ maxWidth: 460, margin: '0 auto' }}>
      <div className="vhead">
        <div>
          <div className="lbl">Shop sale</div>
          <h1 id="checkout-title">Sale</h1>
          <p>This screen stays with the shop. Turn only the payment code to the customer.</p>
          <p>One payment, for the amount on the till.</p>
        </div>
      </div>

      {payload !== null && (
        <article className="card">
          <p className="eyebrow">Scan to pay</p>
          <div className="kvrow"><span>Paid to</span><b>{till ? till.merchantName : 'The shop till'}</b></div>
          <div className="total">
            <span className="lbl">Sale amount</span>
            <span className="amt">{formatMoney(payload.amountBaseUnits, payload.asset)}</span>
          </div>
          <p>You pay {formatMoney(payload.amountBaseUnits, payload.asset)} to {shopName}.</p>
          <p className="hint">RVD is a testnet trial unit with no cash value.</p>
          <div className="qr-box" style={{ border: 0, padding: 0, margin: '16px 0 0' }}>
            {sale !== null && mintedLink !== null && mintedLink.saleId === sale.id ? (
              <>
                <QrCode
                  value={payLinkUrl(mintedLink.token)}
                  copyText={payLinkUrl(mintedLink.token)}
                  copyLabel="Copy link"
                  copiedLabel="Link copied"
                  alt="Pay code. Ask the customer to scan it with their phone camera."
                />
                <p className="qr-guide">Ask the customer to scan with their phone camera.</p>
                {sale.payLink?.status === 'opened' && (
                  <p role="status">Customer opened the link. Waiting for payment.</p>
                )}
              </>
            ) : (
              <>
                <p role="status">
                  No pay code is shown until a fresh pay link is made for this sale. Making one
                  stops the old link.
                </p>
                {mintError !== null && <p role="alert">{mintError}</p>}
                <button
                  type="button"
                  disabled={!signedIn || sale === null || sale.status !== 'AwaitingPayment' || mintBusy}
                  onClick={() => void mintLink()}
                >
                  {mintBusy ? 'Working…' : 'Make a fresh pay link'}
                </button>
                {!signedIn && <p className="hint">Sign in as the shop to make the pay link.</p>}
              </>
            )}
          </div>
        </article>
      )}

      <h2>1. Check the till</h2>
      <form onSubmit={loadTill}>
        <div className="field">
          <label htmlFor="checkout-till">Till ID</label>
          <input
            id="checkout-till"
            name="checkout-till"
            type="text"
            autoComplete="off"
            value={tillId}
            onChange={(event) => setTillId(event.target.value)}
            required
          />
          <p className="hint">Enter the till ID shown on the shop till.</p>
        </div>
        <button type="submit" disabled={tillBusy}>
          {tillBusy ? 'Finding…' : 'Find till'}
        </button>
      </form>
      {tillError && <p role="alert">{tillError}</p>}
      {till && (
        <p role="status">
          {till.label}, {till.merchantName}
        </p>
      )}

      <h2>2. Check the sale</h2>
      <p>Paste the payment request from the sale code.</p>
      <form onSubmit={checkPayload}>
        <div className="field">
          <label htmlFor="checkout-payload">Payment request</label>
          <textarea
            id="checkout-payload"
            name="checkout-payload"
            rows={3}
            value={payloadText}
            onChange={(event) => setPayloadText(event.target.value)}
          />
          <p className="hint">Paste the payment request shown on the till.</p>
        </div>
        <button type="submit">Check payment request</button>
      </form>
      {payloadError && <p role="alert">{payloadError}</p>}

      {payload !== null && (
        <>
          <h2>Before the customer pays</h2>
          {confirmed ? (
            <p>
              Amount checked. Turn only the payment code above to the customer. This screen does not take
              money. The customer approves in their own wallet, and the till confirms the payment.
            </p>
          ) : (
            <>
              <button type="button" disabled={till === null} onClick={() => setConfirmed(true)}>
                I have checked the amount
              </button>
              {till === null && (
                <p className="btn-caption">Find the till above first, so the amount is checked against the right shop.</p>
              )}
            </>
          )}
        </>
      )}

      {(confirmed || sale !== null) && (
        <>
          <h2>Payment progress</h2>
          {sale !== null && (
            <p>
              <StatusChip word={SALE_STATUS_TEXT[sale.status]} />
            </p>
          )}
          {saleExpired && (
            <div className="card" role="alert">
              <p className="eyebrow">Payment window closed</p>
              <h2 className="card-headline">This payment request has expired</h2>
              <p>Do not pay it. Ask the till for a fresh one. The till can issue a fresh payment request in one tap.</p>
            </div>
          )}
          {confirmed && !salePaid && !saleExpired && (
            <>
              <ProgressPopup title="Waiting for payment" stages={progressStages} />
              <p className="hint">
                Waiting for the customer to approve in their wallet. Do not treat the payment as paid until
                it confirms here.
              </p>
            </>
          )}
        </>
      )}

      {(receipt !== null || salePaid) && (
        <>
          <h2>Receipt</h2>
          {receipt === null ? (
            <>
              {salePaid && (
                <button type="button" onClick={() => void loadReceipt()}>
                  Load the receipt
                </button>
              )}
              {receiptError && <p role="alert">{receiptError}</p>}
            </>
          ) : (
            <article className="card">
              <p className="eyebrow">Payment confirmed</p>
              <p>Thank you.</p>
              <dl className="kv">
                <dt>You paid</dt>
                <dd>{formatMoney(receipt.amountBaseUnits, receipt.asset)}</dd>
                <dt>Paid to</dt>
                <dd>{till ? till.merchantName : 'The shop'}</dd>
                <dt>When</dt>
                <dd>{new Date(receipt.paidAt).toLocaleString()}</dd>
                <dt>Status</dt>
                <dd>{INVOICE_STATUS_TEXT[receipt.invoiceStatus]}</dd>
                <dt>Payment reference</dt>
                <dd>
                  {receipt.paymentMethod === 'cash' || receipt.paymentHash === null ? (
                    'No payment reference on a cash sale'
                  ) : (
                    <ShortHash value={receipt.paymentHash} label="Payment reference" />
                  )}
                </dd>
              </dl>
            </article>
          )}
        </>
      )}
      {showConfirmation && salePaid && sale !== null && (
        <ConfirmationPopup
          heading={sale.paymentMethod === 'cash' ? 'Cash payment recorded' : 'Payment confirmed'}
          subheading={
            sale.paymentMethod === 'cash'
              ? 'Thank you. Paid in cash.'
              : 'Thank you. Recipient confirmed Paid.'
          }
          amount={formatMoney(sale.amountBaseUnits, sale.asset)}
          counterparty={till ? till.merchantName : 'The shop'}
          counterpartyLabel="Paid to"
          time={new Date(sale.paidAt ?? sale.createdAt).toLocaleString()}
          paymentReference={sale.paymentMethod === 'cash' ? undefined : (receipt?.paymentHash ?? undefined)}
          noReferenceNote={
            sale.paymentMethod === 'cash' ? 'No payment reference on a cash sale.' : undefined
          }
          doneLabel="Back"
          onDone={() => {
            if (sale) confirmationDismissedRef.current = sale.id
            setShowConfirmation(false)
          }}
        />
      )}
      <TestnetNote />
      </div>
    </section>
  )
}
