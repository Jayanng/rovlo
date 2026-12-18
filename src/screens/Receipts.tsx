import { useEffect, useState } from 'react'
import { client } from '../api/client'
import type { Receipt, RelationshipView, SaleView } from '../api/client'
import { formatMoney } from '../api/money'
import { shortDateTime } from '../api/dates'
import { useLive } from '../api/useLive'
import { pointers } from '../api/store'
import { useSession } from '../api/session'
import { LiveView } from '../components/LiveView'
import { RelationshipPicker, useRelationshipPointer } from '../components/RelationshipPicker'
import { RequireSession } from '../components/AccountForm'
import { CADENCE_TEXT, INVOICE_STATUS_TEXT, OBLIGATION_STATUS_TEXT, SALE_STATUS_TEXT } from '../types'
import { readSplitSnapshot, recordedSplitReason } from '../api/split'
import { recordedReceiptWords } from '../components/FundsKeep'
import { ShortHash } from '../components/ShortHash'
import { SettlementRoute } from '../components/SettlementRoute'
import { TestnetNote } from '../components/MoneyNotes'
import { SheetBackButton } from '../components/ConfirmSheet'
import '../sales1to1.css'

// Sales and receipts, matched to the approved design: filter chips and
// a record action on top, one row card per sale, and the receipt in a
// sheet with the split bar and the what-happened timeline. Every
// figure is the real receipt record; nothing here is an example.

export default function Receipts() {
  return (
    <RequireSession heading="Sales & receipts">
      <ReceiptsBody />
    </RequireSession>
  )
}

type SaleFilter = 'all' | 'settled' | 'waiting' | 'protected'

const FILTERS: { value: SaleFilter; label: string }[] = [
  { value: 'all', label: 'All sales' },
  { value: 'settled', label: 'Settled' },
  { value: 'waiting', label: 'Due' },
  { value: 'protected', label: 'Protected' },
]

function receiptReason(receipt: Receipt) {
  return recordedSplitReason({
    amountBaseUnits: receipt.amountBaseUnits,
    supplierBaseUnits: receipt.obligation.amountBaseUnits,
    state: receipt.obligation.state,
    snapshot: readSplitSnapshot(receipt),
  })
}

function matchesFilter(receipt: Receipt, filter: SaleFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'settled') return receipt.obligation.state === 'Settled'
  if (filter === 'protected') {
    const reason = receiptReason(receipt)
    return reason === 'protected' || reason === 'nodebt'
  }
  return receipt.obligation.state === 'Due' || receipt.obligation.state === 'Pending'
}

function tagClass(receipt: Receipt): string {
  if (receiptReason(receipt) === 'protected') return 's1-tag fk-tag-protected'
  if (receipt.obligation.state === 'Settled') return 's1-tag s1-settled'
  if (receipt.obligation.state === 'Due' || receipt.obligation.state === 'Pending') return 's1-tag s1-waiting'
  if (receipt.obligation.state === 'Disputed') return 's1-tag s1-review'
  return 's1-tag s1-paused'
}

function shortRef(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id
}

function keptBaseUnits(receipt: Receipt): string {
  return (BigInt(receipt.amountBaseUnits) - BigInt(receipt.obligation.amountBaseUnits)).toString()
}

function splitPercent(receipt: Receipt): number {
  const total = BigInt(receipt.amountBaseUnits)
  if (total <= 0n) return 0
  return Number((BigInt(receipt.obligation.amountBaseUnits) * 10000n) / total) / 100
}

function ReceiptIcon({ size = 22 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 3h12v18l-2-1.6L14 21l-2-1.6L10 21l-2-1.6L6 21z" />
      <path d="M9 8h6M9 12h6" />
    </svg>
  )
}

function PlusIcon() {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  )
}

function CopyIcon() {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V6a2 2 0 0 1 2-2h9" />
    </svg>
  )
}

interface SalesData {
  receipts: Receipt[]
  relationship: RelationshipView
  tillLabels: Map<string, string>
}

function ReceiptsBody() {
  const { merchant } = useSession()
  const [relationshipId, setRelationshipId] = useRelationshipPointer()
  const [filter, setFilter] = useState<SaleFilter>('all')
  const [openSaleId, setOpenSaleId] = useState<string | null>(() => new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('sale'))

  const listLive = useLive<SalesData>(
    async () => {
      if (!relationshipId) throw new Error('No relationship opened yet.')
      const [receipts, relationship] = await Promise.all([
        client.listReceipts(relationshipId),
        client.getRelationship(relationshipId),
      ])
      const tillLabels = new Map<string, string>()
      if (merchant) {
        try {
          const profile = await client.getMerchant(merchant.id)
          for (const till of profile.tills) tillLabels.set(till.id, till.label)
        } catch {
          // Till labels are a nicety; the till reference still shows.
        }
      }
      return { receipts, relationship, tillLabels }
    },
    [relationshipId, merchant?.id],
  )

  function openReceipt(saleId: string) {
    pointers.setSaleId(saleId)
    setOpenSaleId(saleId)
  }

  const openReceiptRecord =
    openSaleId !== null ? (listLive.data?.receipts.find((item) => item.saleId === openSaleId) ?? null) : null

  return (
    <section aria-label="Sales & receipts" className="s1">
      <RelationshipPicker value={relationshipId} onChange={setRelationshipId} />
      {relationshipId !== null && (
        <LiveView
          live={listLive}
          what="sales"
          emptyTitle="No sales recorded yet"
          emptyBody="Record a sale at any till. The receipt shows both shares."
        >
          {({ receipts, relationship, tillLabels }) => {
            const list = receipts.filter((item) => matchesFilter(item, filter))
            const keptLabel =
              merchant && relationship.retailerId === merchant.id ? `Kept by ${merchant.name}` : 'Kept by the shop'
            if (receipts.length === 0) {
              return (
                <div className="s1-empty">
                  <div className="s1-art" aria-hidden="true">
                    <span>
                      <ReceiptIcon size={26} />
                    </span>
                  </div>
                  <h3>No sales recorded yet</h3>
                  <p>
                    Record a sale at any till. The receipt shows both shares.
                  </p>
                  <a className="s1-btn s1-lime" href="#/retailer/sale">
                    Record your first sale
                  </a>
                </div>
              )
            }
            return (
              <>
                <div className="s1-top">
                  <div className="s1-chips" role="group" aria-label="Filter sales">
                    {FILTERS.map((item) => (
                      <button
                        key={item.value}
                        type="button"
                        className={filter === item.value ? 's1-on' : undefined}
                        aria-pressed={filter === item.value}
                        onClick={() => setFilter(item.value)}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                  <a className="s1-btn s1-lime" href="#/retailer/sale">
                    <PlusIcon /> Record a sale
                  </a>
                </div>
                <p className="s1-lede">Tap any sale for its receipt. New sales you record join the top.</p>
                {list.length > 0 ? (
                  <div className="s1-list">
                    {list.map((item) => {
                      const till = tillLabels.get(item.tillId) ?? item.tillId
                      return (
                        <button
                          key={item.saleId}
                          type="button"
                          className="s1-row-card"
                          onClick={() => openReceipt(item.saleId)}
                          aria-label={`${formatMoney(item.amountBaseUnits, item.asset)} sale at ${till}, ${OBLIGATION_STATUS_TEXT[item.obligation.state]}. Open its receipt.`}
                        >
                          <span
                            className={`s1-avatar-dot ${item.obligation.state === 'Settled' ? 's1-l' : 's1-p'}`}
                            aria-hidden="true"
                          >
                            <ReceiptIcon />
                          </span>
                          <span className="s1-grow">
                            <span className="s1-title">
                              {formatMoney(item.amountBaseUnits, item.asset)} sale · {till}
                            </span>
                            <span className="s1-meta">
                              {shortRef(item.saleId)} · {shortDateTime(item.paidAt || item.createdAt)}
                              <br />
                              {receiptReason(item) === 'protected'
                                ? `Supplier share ${formatMoney(item.obligation.amountBaseUnits, item.asset)} · You kept ${formatMoney(keptBaseUnits(item), item.asset)} · Protected by Funds to always keep`
                                : receiptReason(item) === 'nodebt'
                                  ? `Supplier share ${formatMoney(item.obligation.amountBaseUnits, item.asset)} · You kept ${formatMoney(keptBaseUnits(item), item.asset)} · Nothing owed`
                                  : `Supplier ${formatMoney(item.obligation.amountBaseUnits, item.asset)} · You kept ${formatMoney(keptBaseUnits(item), item.asset)}`}
                            </span>
                          </span>
                          <span className={tagClass(item)}>
                            {receiptReason(item) === 'protected'
                              ? 'Protected'
                              : OBLIGATION_STATUS_TEXT[item.obligation.state]}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                ) : (
                  <div className="s1-empty">
                    <div className="s1-art" aria-hidden="true">
                      <span>
                        <ReceiptIcon size={26} />
                      </span>
                    </div>
                    <h3>No sales in this state</h3>
                    <p>
                      {filter === 'waiting'
                        ? 'Nothing is Due right now. A cash share, or a share on a slower rhythm, lands here until it settles.'
                        : filter === 'protected'
                          ? 'No protected sale yet. A sale at or under Funds to always keep lands here with supplier share 0 and the reason beside it.'
                          : 'Nothing has settled yet. A sale lands here once the supplier side confirms its share.'}
                    </p>
                    <a className="s1-btn s1-lime" href="#/retailer/sale">
                      Record a sale
                    </a>
                  </div>
                )}
                {openReceiptRecord !== null && (
                  <ReceiptSheet
                    stillOwedBaseUnits={relationship.balances.outstandingObligations}
                    currentFundsToKeepBaseUnits={relationship.terms.floatProtectionBaseUnits}
                    cadenceWords={CADENCE_TEXT[relationship.terms.cadence]}
                    receipt={openReceiptRecord}
                    tillLabel={tillLabels.get(openReceiptRecord.tillId) ?? openReceiptRecord.tillId}
                    keptLabel={keptLabel}
                    onClose={() => setOpenSaleId(null)}
                  />
                )}
              </>
            )
          }}
        </LiveView>
      )}
      <TestnetNote />
    </section>
  )
}

function ReceiptSheet({
  receipt,
  stillOwedBaseUnits,
  currentFundsToKeepBaseUnits,
  cadenceWords,
  tillLabel,
  keptLabel,
  onClose,
}: {
  receipt: Receipt
  stillOwedBaseUnits: string
  currentFundsToKeepBaseUnits: string
  cadenceWords: string
  tillLabel: string
  keptLabel: string
  onClose: () => void
}) {
  const [sale, setSale] = useState<SaleView | null>(null)
  const [saleError, setSaleError] = useState<string | null>(null)
  const [refundReference, setRefundReference] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)

  const waiting = receipt.obligation.state === 'Due' || receipt.obligation.state === 'Pending'
  const supplierPct = splitPercent(receipt)
  const amountText = formatMoney(receipt.amountBaseUnits, receipt.asset)
  const amountNumber = amountText.replace(new RegExp(`\\s*${receipt.asset.code}$`), '')

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = ''
    }
  }, [onClose])

  // The sale record behind the receipt: its status, and the refund
  // payment reference when the sale was refunded.
  useEffect(() => {
    let liveCheck = true
    setSale(null)
    setSaleError(null)
    setRefundReference(null)
    void (async () => {
      try {
        const loaded = await client.getSale(receipt.saleId)
        if (!liveCheck) return
        setSale(loaded)
        if (loaded.status === 'Refunded') {
          for (const attempt of loaded.attempts) {
            if (attempt.paymentHash === null) continue
            try {
              const payment = await client.getPayment(attempt.paymentHash)
              if (liveCheck && payment.kind === 'refund') {
                setRefundReference(attempt.paymentHash)
                return
              }
            } catch {
              // A payment that cannot be read yet is skipped.
            }
          }
        }
      } catch {
        if (liveCheck) setSaleError('The sale record behind this receipt could not be loaded. The receipt above is as recorded.')
      }
    })()
    return () => {
      liveCheck = false
    }
  }, [receipt.saleId])

  async function copyRef() {
    try {
      await navigator.clipboard.writeText(receipt.saleId)
      setNote(`Copied ${shortRef(receipt.saleId)}.`)
    } catch {
      setNote(receipt.saleId)
    }
  }

  async function shareReceipt() {
    const text = [
      `Receipt, ${amountText}`,
      sale ? `Sale: ${SALE_STATUS_TEXT[sale.status]}` : null,
      `Till: ${tillLabel}`,
      shortDateTime(receipt.createdAt),
    ]
      .filter((line): line is string => line !== null)
      .join('\n')
    try {
      if (typeof navigator !== 'undefined' && 'share' in navigator) {
        await navigator.share({ title: 'Receipt', text })
        setNote('Receipt shared.')
        return
      }
      throw new Error('Share is not available here.')
    } catch {
      try {
        await navigator.clipboard.writeText(text)
        setNote('Receipt copied.')
      } catch {
        setNote('Sharing is not available on this device.')
      }
    }
  }

  return (
    <div
      className="s1-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`Receipt ${shortRef(receipt.saleId)}`}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="s1-sheet">
        <div className="s1-grab" aria-hidden="true" />
        <div className="s1-sheet-head">
          <SheetBackButton onBack={onClose} label="Back to Sales" />
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2>Receipt {shortRef(receipt.saleId)}</h2>
          </div>
          <button type="button" className="s1-xbtn" onClick={onClose} aria-label="Close" autoFocus>
            ✕
          </button>
        </div>
        <div className="s1-receipt">
          <div className="s1-receipt-head">
            <div>
              <div className="s1-receipt-lab">Sale amount</div>
              <div className="s1-receipt-amt">
                {amountNumber} <small>{receipt.asset.code}</small>
              </div>
            </div>
            <span className={tagClass(receipt)}>
              {receiptReason(receipt) === 'protected'
                ? 'Protected'
                : OBLIGATION_STATUS_TEXT[receipt.obligation.state]}
            </span>
          </div>
          <div className="s1-splitbar" aria-hidden="true">
            <div className="s1-s-sup" style={{ width: `${supplierPct}%` }} />
            <div className="s1-s-ret" style={{ width: `${100 - supplierPct}%` }} />
          </div>
          <div style={{ marginTop: 6 }}>
            <div className="s1-kv">
              <span>To supplier</span>
              <b>{formatMoney(receipt.obligation.amountBaseUnits, receipt.asset)}</b>
            </div>
            <div className="s1-kv">
              <span>{keptLabel}</span>
              <b>{formatMoney(keptBaseUnits(receipt), receipt.asset)}</b>
            </div>
            <div className="s1-kv">
              <span>Still owed on sales made</span>
              <b>{formatMoney(stillOwedBaseUnits, receipt.asset)}</b>
            </div>
            {recordedReceiptWords({
              amountBaseUnits: receipt.amountBaseUnits,
              supplierBaseUnits: receipt.obligation.amountBaseUnits,
              state: receipt.obligation.state,
              stateWord: OBLIGATION_STATUS_TEXT[receipt.obligation.state],
              paymentMethod: receipt.paymentMethod,
              cadenceWords,
              asset: receipt.asset,
              snapshot: readSplitSnapshot(receipt),
              currentFundsToKeepBaseUnits,
            }).debtRows.map((row) => (
              <div className="s1-kv" key={row.label}>
                <span>{row.label}</span>
                <b>{row.value}</b>
              </div>
            ))}
            <div className="s1-kv">
              <span>Till</span>
              <b>{tillLabel}</b>
            </div>
            <div className="s1-kv">
              <span>When</span>
              <b>{shortDateTime(receipt.paidAt || receipt.createdAt)}</b>
            </div>
            <div className="s1-kv">
              <span>Customer paid</span>
              <b>
                {receipt.paymentMethod === 'cash' ? 'Cash, recorded at the till' : INVOICE_STATUS_TEXT[receipt.invoiceStatus]}
                {sale ? ` · ${SALE_STATUS_TEXT[sale.status]}` : ''}
              </b>
            </div>
            {receipt.paymentMethod === 'cash' || receipt.paymentHash === null ? (
              <div className="s1-kv">
                <span>Payment reference</span>
                <b>No payment reference on a cash sale</b>
              </div>
            ) : (
              <div className="s1-kv">
                <span>Payment reference</span>
                <b>
                  <ShortHash value={receipt.paymentHash} label="Payment reference" />
                </b>
              </div>
            )}
            {refundReference !== null && (
              <div className="s1-kv">
                <span>Refund payment reference</span>
                <b>
                  <ShortHash value={refundReference} label="Refund payment reference" />
                </b>
              </div>
            )}
            {receipt.obligation.pendingReason && (
              <div className="s1-kv">
                <span>Why it is waiting</span>
                <b>{receipt.obligation.pendingReason}</b>
              </div>
            )}
          </div>
          {(() => {
            const recorded = recordedReceiptWords({
              amountBaseUnits: receipt.amountBaseUnits,
              supplierBaseUnits: receipt.obligation.amountBaseUnits,
              state: receipt.obligation.state,
              stateWord: OBLIGATION_STATUS_TEXT[receipt.obligation.state],
              paymentMethod: receipt.paymentMethod,
              cadenceWords,
              asset: receipt.asset,
              snapshot: readSplitSnapshot(receipt),
              currentFundsToKeepBaseUnits,
            })
            return recorded.words !== null ? (
              <p className={`fk-reason ${recorded.words.tone}`} role="status">
                {recorded.words.text}
              </p>
            ) : null
          })()}
        </div>
        <SettlementRoute receipt={receipt} tillLabel={tillLabel} />
        {saleError && (
          <p className="s1-note" role="alert">
            {saleError}
          </p>
        )}
        {waiting && (
          <p className="s1-note">
            The supplier share is waiting to settle. Retry it from what is owed:{' '}
            <a
              href="#/retailer/obligations"
              onClick={() => {
                pointers.setObligationId(receipt.obligation.id)
                onClose()
              }}
            >
              Open what is owed
            </a>
          </p>
        )}
        {note && (
          <p className="s1-status" role="status">
            {note}
          </p>
        )}
        <div className="s1-actions">
          <button type="button" className="s1-btn s1-soft" onClick={() => void copyRef()}>
            <CopyIcon /> Copy receipt ref
          </button>
          <button type="button" className="s1-btn s1-soft" onClick={() => void shareReceipt()}>
            Share
          </button>
          <button type="button" className="s1-btn s1-lime s1-full" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  )
}
