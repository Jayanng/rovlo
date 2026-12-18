import { useEffect, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { client, ServiceError } from '../api/client'
import type { AdvanceView, AuditEvent, ObligationDetail, ObligationView, Receipt, RelationshipView } from '../api/client'
import { formatMoney, parseAmountToBaseUnits } from '../api/money'
import { dueWords, shortDateTime } from '../api/dates'
import { useLive } from '../api/useLive'
import { LiveView } from '../components/LiveView'
import { RelationshipPicker, useRelationshipPointer } from '../components/RelationshipPicker'
import { RequireSession } from '../components/AccountForm'
import { StatusChip } from '../components/StatusChip'
import { ShortHash } from '../components/ShortHash'
import { SettlementRoute } from '../components/SettlementRoute'
import { TestnetNote } from '../components/MoneyNotes'
import { useSession } from '../api/session'
import { pointers } from '../api/store'
import { readAutoBackup } from '../api/lsp'
import type { AutoBackupRecord } from '../api/lsp'
import { OBLIGATION_STATUS_TEXT, SALE_STATUS_TEXT, CADENCE_TEXT } from '../types'
import { disputeReasonFromHistory } from './Obligations'
import { RVD_ASSET } from '../api/assets'
import {
  currentSubscription,
  disablePushOnThisDevice,
  enablePushOnThisDevice,
  getPushConfig,
  getPushPreferences,
  notificationPermission,
  postPushSubscription,
  postPushTest,
  pushSupport,
  putPushPreferences,
} from '../api/push'
import type { PushPreferenceKey, PushPreferences } from '../api/push'
import '../sales1to1.css'
import '../push1to1.css'
import { SheetBackButton } from '../components/ConfirmSheet'
import { readSplitSnapshot, recordedSplitReason } from '../api/split'

function Head({ label, title, sub, chip }: { label: string; title: string; sub?: string; chip?: string }) {
  return (
    <div className="vhead">
      <div>
        <div className="lbl">{label}</div>
        <h1>{title}</h1>
        {sub && <p>{sub}</p>}
      </div>
      {chip && <StatusChip word={chip} />}
    </div>
  )
}

function Empty({ icon, title, body, action }: { icon: string; title: string; body: string; action?: { label: string; href: string } }) {
  return (
    <div className="card">
      <div className="empty">
        <div className="ring" aria-hidden="true">{icon}</div>
        <h3>{title}</h3>
        <p>{body}</p>
        {action && (
          <p style={{ marginTop: 20 }}>
            <a className="btn-primary" href={action.href}>{action.label}</a>
          </p>
        )}
      </div>
    </div>
  )
}

export function Disputes() {
  return (
    <RequireSession heading="Disputes">
      <DisputesBody />
    </RequireSession>
  )
}

function DisputesBody() {
  const { merchant } = useSession()
  const isSupplier = merchant?.accountRole === 'supplier'
  const [relationshipId, setRelationshipId] = useRelationshipPointer()
  const live = useLive<ObligationView[]>(
    () => (relationshipId ? client.listObligations(relationshipId) : Promise.reject(new Error('No relationship opened yet.'))),
    [relationshipId],
  )
  return (
    <section aria-label="Disputes">
      <Head label="Disputes" title="Disagreements, with the record open." />
      <RelationshipPicker value={relationshipId} onChange={setRelationshipId} />
      {relationshipId !== null && (
        <LiveView live={live} what="disputes" emptyTitle="No disputes" emptyBody="Disputed shares appear here.">
          {(obligations) => {
            const rows = obligations.filter((o) => o.state === 'Disputed' || o.state === 'Adjusted')
            if (rows.length === 0) {
              return (
                <Empty
                  icon="◐"
                  title="No disputes"
                  body="Nothing is under review. If a share looks wrong, raise a dispute from its obligation receipt and the record freezes exactly as it stands."
                  action={{ label: isSupplier ? 'See amounts owed to you' : 'See what you owe', href: '#/retailer/obligations' }}
                />
              )
            }
            return (
              <div className="card">
                <ul className="rows">
                  {rows.map((o) => (
                    <li key={o.id}>
                      <a
                        className="money-row"
                        href="#/retailer/disputes/detail"
                        onClick={() => pointers.setObligationId(o.id)}
                      >
                        <span className={`ava ${o.state === 'Disputed' ? 'o' : 'g'}`} aria-hidden="true">
                          {o.state === 'Disputed' ? '◐' : '✓'}
                        </span>
                        <span className="row-main">
                          <span className="row-title">Supplier share of {formatMoney(o.amountBaseUnits, o.asset)}</span>
                          <span className="row-support" style={{ display: 'block' }}>
                            {dueWords(o.dueAt)} · {shortDateTime(o.createdAt)}
                          </span>
                        </span>
                        <StatusChip word={OBLIGATION_STATUS_TEXT[o.state]} />
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            )
          }}
        </LiveView>
      )}
      <p>
        <a className="btn-secondary" href="#/retailer/obligations">Raise a new dispute</a>
      </p>
      <TestnetNote />
    </section>
  )
}

interface ThreadData {
  detail: ObligationDetail
  receipt: Receipt | null
}

export function DisputeThread() {
  return (
    <RequireSession heading="Dispute">
      <DisputeThreadBody />
    </RequireSession>
  )
}

function DisputeThreadBody() {
  const [obligationId] = useState<string | null>(() => pointers.getObligationId())
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const live = useLive<ThreadData>(
    async () => {
      if (!obligationId) throw new Error('No dispute opened.')
      const detail = await client.getObligation(obligationId)
      let receipt: Receipt | null = null
      try {
        receipt = await client.getReceipt(detail.saleId)
      } catch {
        receipt = null
      }
      return { detail, receipt }
    },
    [obligationId],
  )

  async function run(action: () => Promise<unknown>, done: string) {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      await action()
      setMessage(done)
      live.reload()
    } catch (caught: unknown) {
      setError(caught instanceof ServiceError ? caught.message : 'The service could not be reached.')
    } finally {
      setBusy(false)
    }
  }

  if (!obligationId) {
    return (
      <section aria-label="Dispute">
        <Head label="Dispute" title="The share, in the open." />
        <Empty icon="◐" title="No dispute opened" body="Open a dispute from the disputes list and both sides read the same record here." action={{ label: 'See disputes', href: '#/retailer/disputes' }} />
      </section>
    )
  }

  return (
    <section aria-label="Dispute">
      <LiveView live={live} what="this dispute" emptyTitle="No dispute opened" emptyBody="Open a dispute from the disputes list.">
        {({ detail, receipt }) => {
          const disputeReason = disputeReasonFromHistory(detail.history)
          const proposal = detail.pendingProposal
          return (
            <>
              <Head
                label={receipt ? `Dispute · ${formatMoney(receipt.amountBaseUnits, receipt.asset)} sale` : 'Dispute'}
                title="The share, in the open."
                chip={OBLIGATION_STATUS_TEXT[detail.state]}
              />
              {message && <p role="status">{message}</p>}
              {error && <p role="alert">{error}</p>}
              <div className="card">
                {receipt && (
                  <div className="kvrow"><span>Sale</span><b>{formatMoney(receipt.amountBaseUnits, receipt.asset)}</b></div>
                )}
                <div className="kvrow">
                  <span>Share</span>
                  <b>{formatMoney(detail.amountBaseUnits, detail.asset)} · {OBLIGATION_STATUS_TEXT[detail.state]}</b>
                </div>
                <div className="kvrow"><span>Record</span><b>Frozen as it stands</b></div>
                <div className="thread" aria-label="Dispute record">
                  {disputeReason ? (
                    <div className="msg them">
                      {disputeReason}
                      <small>Reason given when the dispute was raised</small>
                    </div>
                  ) : (
                    <div className="msg them">
                      No reason is recorded on this entry yet.
                      <small>Both sides see the same numbers</small>
                    </div>
                  )}
                  {proposal && (
                    <div className="msg me">
                      Corrected share proposed: {formatMoney(proposal.newAmountBaseUnits, detail.asset)}. {proposal.reason}
                      <small>
                        Supplier {proposal.supplierConfirmed ? 'confirmed' : 'has not confirmed'} · Shop{' '}
                        {proposal.retailerConfirmed ? 'confirmed' : 'has not confirmed'}
                      </small>
                    </div>
                  )}
                  {detail.history
                    .filter((e) => e.type !== 'obligation.disputed')
                    .slice(-4)
                    .map((e) => (
                      <div className="msg them" key={e.id}>
                        Record updated
                        <small>{shortDateTime(e.createdAt)}</small>
                      </div>
                    ))}
                </div>
                {proposal && (
                  <button
                    type="button"
                    className="btn-acc"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () => client.confirmAdjustment(detail.id, proposal.id),
                        'Correction confirmed. The agreed remainder is now owed and both sides keep the full record.',
                      )
                    }
                  >
                    {busy ? 'Confirming…' : `Accept corrected share · ${formatMoney(proposal.newAmountBaseUnits, detail.asset)}`}
                  </button>
                )}
                <form
                  onSubmit={(event: FormEvent) => {
                    event.preventDefault()
                    void run(async () => {
                      const base = parseAmountToBaseUnits(amount, detail.asset, { allowNothingOwed: true })
                      await client.adjustObligation(detail.id, base, reason.trim(), detail.version)
                    }, 'Correction proposed. It applies only when the other side confirms it.')
                  }}
                >
                  <div className="field">
                    <label htmlFor="thread-amount">Corrected share ({detail.asset.code})</label>
                    <input id="thread-amount" inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} required />
                  </div>
                  <div className="field">
                    <label htmlFor="thread-reason">Reply with the reason</label>
                    <input id="thread-reason" autoComplete="off" value={reason} onChange={(e) => setReason(e.target.value)} required />
                    <p className="hint">Your words travel with the correction, so the other side reads exactly what you agreed.</p>
                  </div>
                  <button type="submit" className="btn-ink" disabled={busy}>
                    {busy ? 'Sending…' : 'Send correction'}
                  </button>
                </form>
              </div>
              <p>
                <a className="btn-secondary" href="#/retailer/disputes">Back to disputes</a>
              </p>
            </>
          )
        }}
      </LiveView>
      <TestnetNote />
    </section>
  )
}

export function ObligationDetailScreen() {
  return (
    <RequireSession heading="Obligation receipt">
      <ObligationDetailBody />
    </RequireSession>
  )
}

function ObligationDetailBody() {
  const [obligationId] = useState<string | null>(() => pointers.getObligationId())
  const live = useLive<ThreadData & { relationship: RelationshipView | null }>(
    async () => {
      if (!obligationId) throw new Error('No obligation opened.')
      const detail = await client.getObligation(obligationId)
      let receipt: Receipt | null = null
      let relationship: RelationshipView | null = null
      try {
        receipt = await client.getReceipt(detail.saleId)
      } catch {
        receipt = null
      }
      try {
        relationship = await client.getRelationship(detail.relationshipId)
      } catch {
        relationship = null
      }
      return { detail, receipt, relationship }
    },
    [obligationId],
  )
  if (!obligationId) {
    return (
      <section aria-label="Obligation receipt">
        <Head label="Obligation receipt" title="Supplier share, settled exactly." />
        <Empty icon="▤" title="No obligation opened" body="Open a supplier share and both payments appear here, named plainly." action={{ label: 'See obligations', href: '#/retailer/obligations' }} />
      </section>
    )
  }
  return (
    <section aria-label="Obligation receipt">
      <LiveView live={live} what="this obligation" emptyTitle="No obligation opened" emptyBody="Open an obligation from the list.">
        {({ detail, receipt, relationship }) => {
          const settled = detail.state === 'Settled'
          const kept =
            receipt !== null
              ? (BigInt(receipt.amountBaseUnits) - BigInt(detail.amountBaseUnits)).toString()
              : null
          return (
            <>
              <Head
                label="Obligation receipt"
                title={settled ? 'Supplier share, settled exactly.' : 'Supplier share, in the open.'}
                chip={OBLIGATION_STATUS_TEXT[detail.state]}
              />
              <div className="grid2">
                <div className="card">
                  <div className="lbl">Customer to shop</div>
                  {receipt ? (
                    <>
                      <div className="total">
                        <span className="lbl">Customer paid</span>
                        <span className="amt">{formatMoney(receipt.amountBaseUnits, receipt.asset)}</span>
                      </div>
                      <div className="kvrow"><span>State</span><b>{SALE_STATUS_TEXT.Paid}</b></div>
                      <div className="kvrow"><span>Till</span><b>{receipt.tillId}</b></div>
                      <div className="kvrow">
                        <span>Payment</span>
                        <b>{receipt.paymentHash === null ? 'No payment reference on a cash sale' : <ShortHash value={receipt.paymentHash} label="Payment" />}</b>
                      </div>
                    </>
                  ) : (
                    <p style={{ color: 'var(--mut)', marginTop: 12 }}>
                      No receipt is recorded for this sale yet. It appears here once the customer payment is confirmed.
                    </p>
                  )}
                </div>
                <div className="card">
                  <div className="lbl">Shop to supplier</div>
                  <div className="total">
                    <span className="lbl">{settled ? 'Supplier received' : 'Supplier share'}</span>
                    <span className="amt">{formatMoney(detail.amountBaseUnits, detail.asset)}</span>
                  </div>
                  <div className="kvrow">
                    <span>Exact amount</span>
                    <b>{Number(detail.amountBaseUnits).toLocaleString('en-US')} base units</b>
                  </div>
                  <div className="kvrow">
                    <span>Confirmed by</span>
                    <b>{settled ? 'Supplier side, then marked settled' : 'Not confirmed yet'}</b>
                  </div>
                  {relationship && (
                    <div className="kvrow">
                      <span>Terms</span>
                      <b>
                        {relationship.terms.supplierShareBps / 100}% · {CADENCE_TEXT[relationship.terms.cadence]} ·
                        Funds to always keep {formatMoney(relationship.terms.floatProtectionBaseUnits, detail.asset)}
                      </b>
                    </div>
                  )}
                  {kept !== null && receipt && (
                    <div className="kvrow"><span>Shop kept</span><b>{formatMoney(kept, receipt.asset)}</b></div>
                  )}
                  <div className="kvrow"><span>Due</span><b>{dueWords(detail.dueAt)} · {shortDateTime(detail.dueAt)}</b></div>
                </div>
              </div>
              {receipt && (
                <div className="s1">
                  <SettlementRoute receipt={receipt} />
                </div>
              )}
              <div className="card">
                <div className="lbl">If something is wrong</div>
                <p style={{ color: 'var(--mut)', margin: '10px 0 16px' }}>
                  Raise a dispute and the record freezes exactly as it stands. Both sides see the same numbers.
                </p>
                <div className="row">
                  <a className="btn-secondary" href="#/retailer/disputes/detail">Raise a dispute</a>
                  <a className="btn-secondary" href="#/retailer/audit">See it in the audit trail</a>
                  <a className="btn-secondary" href="#/retailer/obligations">All actions for this obligation</a>
                </div>
              </div>
            </>
          )
        }}
      </LiveView>
      <TestnetNote />
    </section>
  )
}

interface AuditData {
  relationship: RelationshipView
  events: AuditEvent[]
  receipts: Receipt[]
  advances: AdvanceView[]
  obligations: ObligationView[]
}

export function AuditTrail() {
  return (
    <RequireSession heading="Audit trail">
      <AuditTrailBody />
    </RequireSession>
  )
}

function dataAmount(event: AuditEvent, key = 'amount'): string | null {
  const value = event.data[key]
  return typeof value === 'string' && /^-?\d+$/.test(value) ? value : null
}

// One audit event in the event-trail shape: what happened,
// when, and the change it made to the advance outstanding. Only a
// confirmed advance raises that figure and only a settled share
// lowers it, so every other event honestly shows no delta.
function auditEventRow(
  event: AuditEvent,
  asset: { code: string; decimals: number },
  receiptsBySale: Map<string, Receipt>,
): { what: string; delta: string | null; deltaClass: string } {
  const amount = dataAmount(event)
  const money = amount !== null ? formatMoney(amount, asset) : null
  switch (event.type) {
    case 'advance.recorded':
      return { what: `Advance of ${money ?? 'stock'} recorded, waiting for confirmation`, delta: null, deltaClass: 's1-delta-none' }
    case 'advance.confirmed':
      return { what: `Advance of ${money ?? 'stock'} confirmed and opened`, delta: amount, deltaClass: 's1-delta-pos' }
    case 'advance.reconfirmed':
      return { what: `Advance of ${money ?? 'stock'} confirmed again`, delta: null, deltaClass: 's1-delta-none' }
    case 'advance.disputed':
      return { what: `Advance of ${money ?? 'stock'} under review`, delta: null, deltaClass: 's1-delta-none' }
    case 'sale.created':
      return { what: `Sale of ${money ?? 'goods'} recorded`, delta: null, deltaClass: 's1-delta-none' }
    case 'sale.paid': {
      const receipt = event.saleId ? receiptsBySale.get(event.saleId) : undefined
      if (receipt) {
        const kept = (BigInt(receipt.amountBaseUnits) - BigInt(receipt.obligation.amountBaseUnits)).toString()
        const snapshot = readSplitSnapshot(receipt)
        const reason = recordedSplitReason({
          amountBaseUnits: receipt.amountBaseUnits,
          supplierBaseUnits: receipt.obligation.amountBaseUnits,
          state: receipt.obligation.state,
          snapshot,
        })
        if (reason === 'protected') {
          const keepPart = snapshot.fundsToKeepBaseUnits
            ? ` (${formatMoney(snapshot.fundsToKeepBaseUnits, receipt.asset)})`
            : ''
          return {
            what: `Sale protected by Funds to always keep${keepPart}. Supplier share ${formatMoney(receipt.obligation.amountBaseUnits, receipt.asset)}, ${formatMoney(kept, receipt.asset)} kept, debt did not fall`,
            delta: null,
            deltaClass: 's1-delta-none',
          }
        }
        if (reason === 'nodebt') {
          return {
            what:
              snapshot.debtBeforeBaseUnits !== null && BigInt(snapshot.debtBeforeBaseUnits) > 0n
                ? `No new supplier share on this sale. ${formatMoney(kept, receipt.asset)} kept, earlier shares cover the advance left`
                : `Nothing owed on this sale. ${formatMoney(kept, receipt.asset)} kept, no advance balance was outstanding`,
            delta: null,
            deltaClass: 's1-delta-none',
          }
        }
        return {
          what: `Sale split ${formatMoney(receipt.obligation.amountBaseUnits, receipt.asset)} to supplier, ${formatMoney(kept, receipt.asset)} kept`,
          delta: null,
          deltaClass: 's1-delta-none',
        }
      }
      return { what: `Sale of ${money ?? 'goods'} paid`, delta: null, deltaClass: 's1-delta-none' }
    }
    case 'sale.cancelled':
      return { what: 'Sale cancelled before payment', delta: null, deltaClass: 's1-delta-none' }
    case 'sale.expired':
      return { what: 'Sale payment window closed', delta: null, deltaClass: 's1-delta-none' }
    case 'sale.invoice_reissued':
      return { what: 'Fresh payment code issued for a sale', delta: null, deltaClass: 's1-delta-none' }
    case 'sale.refund_started':
      return { what: `Refund of ${money ?? 'a sale'} started`, delta: null, deltaClass: 's1-delta-none' }
    case 'sale.refund_failed':
      return { what: 'Refund did not go through', delta: null, deltaClass: 's1-delta-none' }
    case 'sale.restored':
      return { what: 'Sale restored for payment on the app-held channel', delta: null, deltaClass: 's1-delta-none' }
    case 'obligation.created': {
      const keep = dataAmount(event, 'floatProtection') ?? dataAmount(event, 'floatProtectionBaseUnits')
      const shareReason =
        event.data && typeof event.data === 'object'
          ? (event.data as Record<string, unknown>).shareReason
          : null
      return {
        what:
          amount !== null && BigInt(amount) > 0n
            ? `Supplier share of ${money} created`
            : shareReason === 'nothing_owed'
              ? 'Nothing owed on this sale, no supplier share created'
              : shareReason === 'zero_share'
                ? 'Supplier share is 0 percent on these terms, no share created'
                : shareReason === 'rounded_to_zero'
                  ? 'Supplier share rounded down to nothing on this sale'
                  : keep !== null
                    ? `Sale protected by Funds to always keep (${formatMoney(keep, asset)}), nothing owed, debt did not fall`
                    : 'Sale protected in full, nothing owed, debt did not fall',
        delta: null,
        deltaClass: 's1-delta-none',
      }
    }
    case 'obligation.settled':
      return {
        what: `Supplier share of ${money ?? 'the sale'} settled over Fiber`,
        delta: amount !== null ? `-${amount}` : null,
        deltaClass: 's1-delta-neg',
      }
    case 'obligation.pending':
      return { what: 'Supplier share waiting to settle', delta: null, deltaClass: 's1-delta-none' }
    case 'obligation.disputed':
      return { what: `Supplier share of ${money ?? 'the sale'} under review`, delta: null, deltaClass: 's1-delta-none' }
    case 'obligation.adjustment_proposed': {
      const next = dataAmount(event, 'newAmount')
      return {
        what: `Corrected share of ${next !== null ? formatMoney(next, asset) : 'a new amount'} proposed`,
        delta: null,
        deltaClass: 's1-delta-none',
      }
    }
    case 'obligation.adjusted': {
      const next = dataAmount(event, 'newAmount')
      return {
        what: `Share adjusted by agreement to ${next !== null ? formatMoney(next, asset) : 'the agreed amount'}`,
        delta: null,
        deltaClass: 's1-delta-none',
      }
    }
    case 'liquidity.top_up_requested':
      return { what: 'Inbound top-up requested from the operator', delta: null, deltaClass: 's1-delta-none' }
    case 'invite.created':
      return { what: 'Supplier invite sent on the terms set', delta: null, deltaClass: 's1-delta-none' }
    case 'invite.accepted':
      return { what: 'Supplier invite accepted, terms agreed by both sides', delta: null, deltaClass: 's1-delta-none' }
    case 'invite.declined':
      return { what: 'Supplier invite declined', delta: null, deltaClass: 's1-delta-none' }
    case 'invite.revoked':
      return { what: 'Supplier invite revoked', delta: null, deltaClass: 's1-delta-none' }
    case 'invite.expired':
      return { what: 'Supplier invite expired', delta: null, deltaClass: 's1-delta-none' }
    case 'relationship.created':
      return { what: 'Supplier relationship opened on agreed terms', delta: null, deltaClass: 's1-delta-none' }
    case 'relationship.accepted':
      return { what: 'Supplier relationship accepted', delta: null, deltaClass: 's1-delta-none' }
    case 'relationship.paused':
      return { what: 'Relationship paused', delta: null, deltaClass: 's1-delta-none' }
    case 'relationship.resumed':
      return { what: 'Relationship resumed', delta: null, deltaClass: 's1-delta-none' }
    case 'relationship.closed':
      return { what: 'Relationship closed', delta: null, deltaClass: 's1-delta-none' }
    case 'terms.proposed':
      return { what: 'New terms proposed', delta: null, deltaClass: 's1-delta-none' }
    case 'terms.confirmed':
      return { what: 'Terms confirmed by one side', delta: null, deltaClass: 's1-delta-none' }
    case 'terms.applied':
      return { what: 'New terms agreed and applied', delta: null, deltaClass: 's1-delta-none' }
    case 'terms.declined':
      return { what: 'Terms proposal declined, current terms stand', delta: null, deltaClass: 's1-delta-none' }
    case 'terms.expired':
      return { what: 'Terms proposal expired, current terms stand', delta: null, deltaClass: 's1-delta-none' }
    case 'terms.superseded':
      return { what: 'Terms proposal replaced by a newer proposal', delta: null, deltaClass: 's1-delta-none' }
    default:
      return { what: event.type.replace(/[._-]+/g, ' '), delta: null, deltaClass: 's1-delta-none' }
  }
}

function signedMoney(delta: string, asset: { code: string; decimals: number }): string {
  const value = BigInt(delta)
  if (value > 0n) return `+${formatMoney(value.toString(), asset)}`
  if (value < 0n) return `-${formatMoney((-value).toString(), asset)}`
  return formatMoney('0', asset)
}

// The audit export carries the trail on screen and nothing
// secret: any invite code, token or secret field is stripped
// before the file is made, whatever the record holds.
function auditExportSafe(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(auditExportSafe)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (/code|token|secret|password/i.test(key)) continue
      out[key] = auditExportSafe(entry)
    }
    return out
  }
  return value
}

function AuditTrailBody() {
  const { merchant } = useSession()
  const isSupplier = merchant?.accountRole === 'supplier'
  const [relationshipId, setRelationshipId] = useRelationshipPointer()
  const live = useLive<AuditData>(
    async () => {
      if (!relationshipId) throw new Error('No relationship opened yet.')
      const [relationship, events, receipts, advances, obligations] = await Promise.all([
        client.getRelationship(relationshipId),
        client.listAuditEvents(relationshipId),
        client.listReceipts(relationshipId),
        client.listAdvances(relationshipId),
        client.listObligations(relationshipId),
      ])
      // Own book only: events for any other relationship never
      // render here, even if a read returns them.
      const ownEvents = events.filter(
        (event) => event.relationshipId === undefined || event.relationshipId === relationshipId,
      )
      return { relationship, events: ownEvents, receipts, advances, obligations }
    },
    [relationshipId],
  )
  const [exported, setExported] = useState(false)
  const [checkStep, setCheckStep] = useState(-1)
  const [checked, setChecked] = useState(false)

  // The cross-check recomputes the figures here from the advances
  // and obligations themselves, confirmed advances minus settled
  // shares, then compares them with the balances the service
  // shows. Audit events are counted on record, not replayed.
  useEffect(() => {
    if (checkStep < 0 || checkStep > 3) return undefined
    const timer = window.setTimeout(
      () => {
        if (checkStep === 3) {
          setCheckStep(4)
          setChecked(true)
        } else {
          setCheckStep(checkStep + 1)
        }
      },
      checkStep === 3 ? 450 : 550,
    )
    return () => window.clearTimeout(timer)
  }, [checkStep])

  return (
    <section aria-label="Audit trail" className="s1">
      <RelationshipPicker
        value={relationshipId}
        onChange={setRelationshipId}
        emptyState={
          <div className="s1-empty">
            <div className="s1-art" aria-hidden="true">
              <span>
                <S1Icon name="shield" size={26} />
              </span>
            </div>
            <h3>No audit events yet</h3>
            <p>
              Every advance, sale, and split writes an event here once a supplier relationship is open.
              The audit cross-checks confirmed advances minus settled shares against the outstanding figure shown.
            </p>
            {isSupplier ? (
              <a className="s1-btn s1-lime" href="#/supplier/invite">
                Invite a shop
              </a>
            ) : (
              <a className="s1-btn s1-lime" href="#/retailer/relationships">
                Enter supplier invite code
              </a>
            )}
          </div>
        }
      />
      {relationshipId !== null && (
        <LiveView live={live} what="the audit trail" emptyTitle="No audit events yet" emptyBody="Every advance, sale, and split writes an event here.">
          {({ relationship, events, receipts, advances, obligations }) => {
            if (events.length === 0 && receipts.length === 0 && advances.length === 0) {
              return (
                <div className="s1-empty">
                  <div className="s1-art" aria-hidden="true">
                    <span>
                      <S1Icon name="shield" size={26} />
                    </span>
                  </div>
                  <h3>No audit events yet</h3>
                  <p>Every advance, sale, and split writes an event here. The audit cross-checks confirmed advances minus settled shares against the outstanding figure shown.</p>
                  {isSupplier ? (
                    <a className="s1-btn s1-lime" href="#/supplier/invite">
                      Invite a shop
                    </a>
                  ) : (
                    <a className="s1-btn s1-lime" href="#/retailer/relationships">
                      Enter supplier invite code
                    </a>
                  )}
                </div>
              )
            }
            const asset = advances[0]?.asset ?? receipts[0]?.asset ?? obligations[0]?.asset ?? RVD_ASSET
            const confirmed = advances.filter((advance) => advance.confirmedAt)
            const settledShares = obligations.filter((obligation) => obligation.state === 'Settled')
            const advanceTotal = confirmed.reduce((sum, advance) => sum + BigInt(advance.amountBaseUnits), 0n)
            const settledTotal = settledShares.reduce((sum, obligation) => sum + BigInt(obligation.amountBaseUnits), 0n)
            const checkedOutstanding = advanceTotal - settledTotal
            const shownOutstanding = BigInt(relationship.balances.advanceBalanceRemaining)
            const difference = checkedOutstanding > shownOutstanding
              ? checkedOutstanding - shownOutstanding
              : shownOutstanding - checkedOutstanding
            const receiptsBySale = new Map(receipts.map((receipt) => [receipt.saleId, receipt]))
            const steps = [
              'Counting audit events on record…',
              `Adding ${formatMoney(advanceTotal.toString(), asset)} of confirmed advances…`,
              'Subtracting settled shares…',
              'Comparing against shown outstanding…',
            ]
            const running = checkStep >= 0 && checkStep <= 3
            return (
              <div className="s1-grid s1-cols2 bal-audit" style={{ alignItems: 'start' }}>
                <div className="s1-card bal-audit-check">
                  <h3>Cross-check the balances</h3>
                  <p className="s1-card-sub">
                    Add confirmed advances, subtract settled shares, and compare the result with the
                    outstanding figure shown. Audit events are counted on record, not replayed.
                  </p>
                  <div style={{ marginTop: 16 }} aria-live="polite">
                    {running ? (
                      steps.map((step, index) => (
                        <div className="s1-audit-step" key={step}>
                          {index < checkStep ? (
                            <span className="s1-tick">
                              <S1Icon name="check" size={13} width={3} />
                            </span>
                          ) : (
                            <span className="s1-spin" aria-hidden="true" />
                          )}
                          {index < checkStep ? step.replace('…', '') : step}
                        </div>
                      ))
                    ) : checked ? (
                      <>
                        <div className="s1-kv">
                          <span>Cross-checked outstanding</span>
                          <b>{signedMoney(checkedOutstanding.toString(), asset).replace(/^\+/, '')}</b>
                        </div>
                        <div className="s1-kv">
                          <span>Shown outstanding</span>
                          <b>{formatMoney(shownOutstanding.toString(), asset)}</b>
                        </div>
                        <div className="s1-kv">
                          <span>Difference</span>
                          <b style={{ color: difference === 0n ? 'var(--s1-green)' : 'var(--s1-amber)' }}>
                            {formatMoney(difference.toString(), asset)}
                            {difference === 0n
                              ? ', balances match'
                              : ', the trail and the shown balance differ; check the events beside this card'}
                          </b>
                        </div>
                        <p className="s1-note">
                          Cross-checked from {confirmed.length} confirmed{' '}
                          {confirmed.length === 1 ? 'advance' : 'advances'} minus {settledShares.length} settled{' '}
                          {settledShares.length === 1 ? 'share' : 'shares'}, with {events.length} audit events
                          on record. Any number in Rovlo can be checked this way.
                        </p>
                      </>
                    ) : (
                      <>
                        <div className="s1-kv">
                          <span>Shown outstanding</span>
                          <b>{formatMoney(shownOutstanding.toString(), asset)}</b>
                        </div>
                        <div className="s1-kv">
                          <span>Events on record</span>
                          <b>{events.length}</b>
                        </div>
                      </>
                    )}
                  </div>
                  <div className="s1-actions-row" style={{ marginTop: 20 }}>
                    <button
                      type="button"
                      className="s1-btn s1-lime"
                      disabled={running}
                      onClick={() => {
                        setChecked(false)
                        setCheckStep(0)
                      }}
                    >
                      <S1Icon name="refresh" size={18} /> {running ? 'Checking…' : checked ? 'Cross-check again' : 'Cross-check balances'}
                    </button>
                    <button
                      type="button"
                      className="s1-btn s1-soft s1-small"
                      onClick={() => {
                        const text = JSON.stringify(auditExportSafe({ relationship, receipts, events, advances, obligations }), null, 2)
                        const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
                        const a = document.createElement('a')
                        a.href = url
                        a.download = 'rovlo-audit-trail.json'
                        a.click()
                        URL.revokeObjectURL(url)
                        setExported(true)
                      }}
                    >
                      Export the trail
                    </button>
                  </div>
                  {exported && (
                    <p className="s1-status" role="status">
                      Audit export prepared. It carries every entry on this screen.
                    </p>
                  )}
                  {checked && difference === 0n && (
                    <p className="s1-status" role="status">
                      Audit complete. Cross-checked balances match.
                    </p>
                  )}
                </div>
                <HandoffDivider />
                <div className="s1-card hz-audit-trail">
                  <h3>Event trail</h3>
                  <div style={{ marginTop: 8 }}>
                    {events.map((event) => {
                      const row = auditEventRow(event, asset, receiptsBySale)
                      return (
                        <div className="s1-kv" key={event.id}>
                          <span className="s1-event">
                            {row.what}
                            <br />
                            <small>
                              {event.id.length > 12 ? `${event.id.slice(0, 8)}…${event.id.slice(-4)}` : event.id} ·{' '}
                              {shortDateTime(event.createdAt)}
                              {event.saleId ? (
                                <>
                                  {' · '}
                                  <ShortHash value={event.saleId} label="Sale" />
                                </>
                              ) : null}
                            </small>
                          </span>
                          {row.delta !== null && <b className={row.deltaClass}>{signedMoney(row.delta, asset)}</b>}
                        </div>
                      )
                    })}
                  </div>
                  <p className="s1-note">
                    Routing fees run on CKB, the chain under Fiber. The fee on each receipt is the fee that
                    payment actually paid.
                  </p>
                </div>
              </div>
            )
          }}
        </LiveView>
      )}
      <TestnetNote />
    </section>
  )
}

const S1_ICON_PATHS: Record<string, ReactNode> = {
  shield: (
    <>
      <path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" />
      <path d="M9 12l2 2 4-4.5" />
    </>
  ),
  check: <path d="M4.5 12.5l5 5L19.5 7" />,
  refresh: <path d="M20 12a8 8 0 1 1-2.3-5.6M20 3v5h-5" />,
  lock: (
    <>
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </>
  ),
  back: <path d="M20 12H5M11 5l-7 7 7 7" />,
  arrow: <path d="M4 12h15M13 5l7 7-7 7" />,
  bell: (
    <>
      <path d="M18 9a6 6 0 1 0-12 0c0 6-2.5 7-2.5 7h17S18 15 18 9" />
      <path d="M10 20a2.2 2.2 0 0 0 4 0" />
    </>
  ),
}

function S1Icon({ name, size = 22, width = 1.9 }: { name: string; size?: number; width?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={width}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {S1_ICON_PATHS[name]}
    </svg>
  )
}

export function Settings() {
  return (
    <RequireSession heading="Settings">
      <SettingsBody />
    </RequireSession>
  )
}

type PushSheetKind = 'prompt' | 'iphone' | 'preview' | 'blocked-how' | null

const PUSH_ROWS: { key: PushPreferenceKey; title: string; support: string }[] = [
  {
    key: 'saleSettled',
    title: 'Sale settled',
    support: 'Shop: you kept 2 RVD. Supplier: 3 RVD received. Tap opens the receipt.',
  },
  {
    key: 'advance',
    title: 'Advance received',
    support: 'When a supplier advance lands, for example 100 RVD from Example Supplier Co.',
  },
  {
    key: 'liquidityLow',
    title: 'Receiving is low',
    support: 'When room to receive is low, so you can top up soon.',
  },
  {
    key: 'invites',
    title: 'Supplier invites',
    support: 'When a shop accepts your invite, or a supplier invite reaches your shop.',
  },
  {
    key: 'weeklySummary',
    title: 'Weekly summary',
    support:
      'Outstanding, received, and sales for the week, sent on Monday morning.',
  },
]

const PUSH_EXAMPLES: { title: string; body: string; tap: string }[] = [
  {
    title: 'Rovlo · Sale settled',
    body: '5 RVD sale settled. You kept 2 RVD, Example Supplier Co. received 3 RVD.',
    tap: 'Tap to open receipt RCPT-1042',
  },
  {
    title: 'Rovlo · Supplier share received',
    body: '3 RVD received from Example Retail Shop. Outstanding is now 85 RVD.',
    tap: 'Tap to open receipt RCPT-1042',
  },
  {
    title: 'Rovlo · Advance received',
    body: '100 RVD advance from Example Supplier Co. is open. Sales split 60% to supplier.',
    tap: 'Tap to view relationship',
  },
  {
    title: 'Rovlo · Receiving is low',
    body: 'Room to receive is low. Request a top-up before shares queue.',
    tap: 'Tap to open Receiving',
  },
  {
    title: 'Rovlo · Supplier invite',
    body: 'Example Retail Shop accepted your invite and agreed 100 RVD at 60% per sale.',
    tap: 'Tap to view relationship',
  },
]

function PushExampleLock({ examples }: { examples: typeof PUSH_EXAMPLES }) {
  return (
    <div className="s1-push-lock" aria-label="Example notifications">
      <div className="s1-push-lock-day">Example · today</div>
      <div className="s1-push-lock-time">09:41</div>
      {examples.map((example) => (
        <div className="s1-push-notif" key={example.title}>
          <img src="/icon-192.png" alt="" />
          <div className="s1-push-notif-main">
            <div className="s1-push-notif-top">
              <b>{example.title}</b>
              <span>now</span>
            </div>
            <p>{example.body}</p>
            <p className="s1-push-tap">{example.tap}</p>
          </div>
        </div>
      ))}
    </div>
  )
}

function PushCard() {
  const { merchant } = useSession()
  const isSupplier = merchant?.accountRole === 'supplier'
  const support = pushSupport()
  const [permission, setPermission] = useState(notificationPermission)
  const [subscribed, setSubscribed] = useState<boolean | null>(null)
  const [configEnabled, setConfigEnabled] = useState<boolean | null>(null)
  const [prefs, setPrefs] = useState<PushPreferences | null>(null)
  const [sheet, setSheet] = useState<PushSheetKind>(null)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null)

  useEffect(() => {
    let live = true
    getPushConfig()
      .then((config) => {
        if (live) setConfigEnabled(config.enabled && Boolean(config.publicKey))
      })
      .catch(() => {
        if (live) setConfigEnabled(null)
      })
    getPushPreferences()
      .then((loaded) => {
        if (live) setPrefs(loaded)
      })
      .catch(() => {
        if (live) {
          setStatus({ text: 'Your saved alert choices could not be loaded. Toggles stay as shown until the service answers.', error: true })
        }
      })
    currentSubscription()
      .then(async (subscription) => {
        if (!live) return
        setSubscribed(Boolean(subscription))
        setPermission(notificationPermission())
        // Keep the backend pointing at the signed-in shop: the same
        // browser may have subscribed under another shop before.
        if (subscription) {
          try {
            await postPushSubscription(subscription)
          } catch {
            // The next visit retries; the device state shown is real.
          }
        }
      })
      .catch(() => {
        if (live) setSubscribed(false)
      })
    return () => {
      live = false
    }
  }, [])

  // Coming back from the browser site settings can change the
  // permission under us; re-read it instead of showing a stale state.
  useEffect(() => {
    function onFocus() {
      setPermission(notificationPermission())
      currentSubscription()
        .then((subscription) => setSubscribed(Boolean(subscription)))
        .catch(() => undefined)
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  useEffect(() => {
    if (sheet === null) return
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setSheet(null)
    }
    document.addEventListener('keydown', onKey)
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = ''
    }
  }, [sheet])

  async function togglePref(key: PushPreferenceKey, title: string) {
    if (!prefs || busy) return
    const next = { ...prefs, [key]: !prefs[key] }
    setPrefs(next)
    setBusy(true)
    try {
      const saved = await putPushPreferences(next)
      setPrefs(saved)
      setStatus({ text: `${title} ${next[key] ? 'on' : 'off'}, saved for your shop.`, error: false })
    } catch (error) {
      setPrefs(prefs)
      setStatus({
        text: error instanceof Error ? error.message : 'That choice could not be saved, so it was put back.',
        error: true,
      })
    } finally {
      setBusy(false)
    }
  }

  async function turnOn() {
    setBusy(true)
    setStatus(null)
    try {
      await enablePushOnThisDevice()
      setSubscribed(true)
      setPermission(notificationPermission())
      setSheet(null)
      setStatus({ text: 'Notifications are on for this device.', error: false })
      const loaded = await getPushPreferences().catch(() => null)
      if (loaded) setPrefs(loaded)
    } catch (error) {
      setPermission(notificationPermission())
      if (error instanceof Error && error.message === 'permission-denied') {
        setSheet(null)
      } else if (error instanceof Error && error.message === 'permission-dismissed') {
        setSheet(null)
        setStatus({ text: 'No permission was given, so notifications stay off. You can turn them on any time.', error: false })
      } else {
        setStatus({
          text: error instanceof Error ? error.message : 'Notifications could not be turned on.',
          error: true,
        })
      }
    } finally {
      setBusy(false)
    }
  }

  async function turnOff() {
    setBusy(true)
    setStatus(null)
    try {
      await disablePushOnThisDevice()
      setSubscribed(false)
      setStatus({ text: 'Notifications are off on this device. Other subscribed devices keep theirs.', error: false })
      const loaded = await getPushPreferences().catch(() => null)
      if (loaded) setPrefs(loaded)
    } catch (error) {
      setStatus({
        text: error instanceof Error ? error.message : 'Notifications could not be turned off.',
        error: true,
      })
    } finally {
      setBusy(false)
    }
  }

  async function sendTest() {
    setBusy(true)
    setStatus(null)
    try {
      const result = await postPushTest()
      if (result.sent > 0) {
        setStatus({
          text: `Test sent to ${result.sent} ${result.sent === 1 ? 'device' : 'devices'}. Check your notifications.`,
          error: false,
        })
      } else {
        setStatus({
          text: 'No device received the test. Turn notifications on for this device, then try again.',
          error: true,
        })
      }
    } catch (error) {
      setStatus({
        text: error instanceof Error ? error.message : 'The test could not be sent.',
        error: true,
      })
    } finally {
      setBusy(false)
    }
  }

  const on = support === 'supported' && subscribed === true && permission === 'granted'
  const devices = prefs?.subscribedDevices
  if (configEnabled === false) return null

  return (
    <div className="s1-card">
      <h3 className="s1-push-head">
        <S1Icon name="bell" size={19} />
        Push notifications
      </h3>
      {support === 'ios-needs-home-screen' ? (
        <div className="s1-push-banner s1-push-off">
          <span className="s1-push-ico" aria-hidden="true">
            <S1Icon name="bell" size={20} />
          </span>
          <div>
            <b>Add Rovlo to your Home Screen first</b>
            <p>
              On iPhone, push only works after Rovlo is added to the Home Screen. Tap Share, then Add to Home
              Screen, open Rovlo from there, and turn notifications on.
            </p>
            <button type="button" className="s1-btn s1-lime s1-small" onClick={() => setSheet('iphone')}>
              <S1Icon name="bell" size={16} />
              iPhone steps
            </button>
          </div>
        </div>
      ) : support === 'unsupported' ? (
        <div className="s1-push-banner s1-push-blocked">
          <span className="s1-push-ico" aria-hidden="true">
            <S1Icon name="bell" size={20} />
          </span>
          <div>
            <b>This browser cannot do push</b>
            <p>
              Push needs a newer browser. Try Chrome on Android or a desktop browser. In-app alerts
              still show while Rovlo is open.
            </p>
          </div>
        </div>
      ) : permission === 'denied' ? (
        <div className="s1-push-banner s1-push-blocked">
          <span className="s1-push-ico" aria-hidden="true">
            <S1Icon name="bell" size={20} />
          </span>
          <div>
            <b>Notifications are blocked</b>
            <p>
              This browser said no, so Rovlo cannot ask again from inside the app. Open the browser site settings for{' '}
              {window.location.host}, allow notifications, then come back.
            </p>
            <button type="button" className="s1-btn s1-soft s1-small" onClick={() => setSheet('blocked-how')}>
              Show me how
            </button>
          </div>
        </div>
      ) : on ? (
        <div className="s1-push-banner s1-push-on">
          <span className="s1-push-ico" aria-hidden="true">
            <S1Icon name="bell" size={20} />
          </span>
          <div>
            <b>Notifications are on for this device</b>
            <p>
              {isSupplier
                ? 'Sale settled, advance and invite alerts can reach this device.'
                : 'Sale settled, advance, receiving and invite alerts can reach this device.'}
              {typeof devices === 'number'
                ? ` ${devices} ${devices === 1 ? 'device is' : 'devices are'} subscribed for this account.`
                : ''}
            </p>
            <button type="button" className="s1-btn s1-soft s1-small" onClick={turnOff} disabled={busy}>
              Turn off on this device
            </button>
          </div>
        </div>
      ) : (
        <div className="s1-push-banner s1-push-off">
          <span className="s1-push-ico" aria-hidden="true">
            <S1Icon name="bell" size={20} />
          </span>
          <div>
            <b>Notifications are off</b>
            <p>Turn them on and Rovlo can tell you when a sale settles, even when the app is closed.</p>
            <button
              type="button"
              className="s1-btn s1-lime s1-small"
              onClick={() => setSheet('prompt')}
              disabled={busy || subscribed === null}
            >
              <S1Icon name="bell" size={16} />
              Turn on notifications
            </button>
          </div>
        </div>
      )}
      {PUSH_ROWS.filter((row) => !isSupplier || row.key !== 'liquidityLow').map((row) => (
        <div className="s1-setrow" key={row.key}>
          <div className="s1-grow">
            <b>{isSupplier && row.key === 'advance' ? 'Advance confirmed' : row.title}</b>
            <p>
              {isSupplier && row.key === 'advance'
                ? 'When a shop confirms stock arrived, for example 100 RVD of textiles.'
                : isSupplier && row.key === 'invites'
                  ? 'When a shop accepts or declines your invite.'
                  : !isSupplier && row.key === 'invites'
                    ? 'When a supplier invite reaches your shop.'
                    : row.support}
            </p>
          </div>
          <button
            type="button"
            className="s1-toggle"
            role="switch"
            aria-checked={prefs ? prefs[row.key] : row.key !== 'weeklySummary'}
            aria-label={row.title}
            disabled={!prefs || busy}
            onClick={() => togglePref(row.key, row.title)}
          />
        </div>
      ))}
      <div className="s1-setrow">
        <div className="s1-grow">
          <b>{isSupplier ? 'Shops can view receipts' : 'Supplier can view receipts'}</b>
          <p>
            {isSupplier
              ? 'Each shop sees receipts for sales splitting toward you. Always on: both sides read the same record.'
              : 'Your supplier sees receipts for sales splitting toward them. Always on: both sides read the same record.'}
          </p>
        </div>
      </div>
      <p className="s1-note">
        Choices save to your Rovlo account and apply to every subscribed device
        {typeof devices === 'number' ? ` (${devices} subscribed)` : ''}. Each device still needs notifications
        turned on for itself.
      </p>
      <div className="s1-push-actions">
        <button type="button" className="s1-btn s1-lime" onClick={sendTest} disabled={busy || !on}>
          Send test notification
        </button>
        <button type="button" className="s1-btn s1-soft" onClick={() => setSheet('preview')}>
          See what notifications look like
        </button>
      </div>
      {status && (
        <p className={`s1-push-status${status.error ? ' s1-push-err' : ''}`} role="status">
          {status.text}
        </p>
      )}
      {sheet !== null && (
        <div
          className="s1-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={
            sheet === 'prompt'
              ? 'Turn on notifications'
              : sheet === 'iphone'
                ? 'iPhone: add Rovlo first'
                : sheet === 'preview'
                  ? 'What notifications look like'
                  : 'Allow notifications in this browser'
          }
          onClick={(event) => {
            if (event.target === event.currentTarget) setSheet(null)
          }}
        >
          <div className="s1-sheet s1-push-sheet">
            <div className="s1-grab" aria-hidden="true" />
            {sheet === 'prompt' && (
              <>
                <div className="s1-sheet-head">
                  <SheetBackButton onBack={() => setSheet(null)} label="Back to Settings" />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <h2>Know the moment a sale settles</h2>
                    <p className="s1-sub">
                      Rovlo will ask your browser for permission next. Nothing is sent until you allow it.
                    </p>
                  </div>
                  <button type="button" className="s1-xbtn" onClick={() => setSheet(null)} aria-label="Close" autoFocus>
                    ✕
                  </button>
                </div>
                <PushExampleLock examples={PUSH_EXAMPLES.slice(0, 1)} />
                <ul className="s1-push-points">
                  <li>
                    <b>Sale settled:</b> you kept 2 RVD, supplier received 3 RVD.
                  </li>
                  <li>
                    <b>Advance and invites:</b> 100 RVD advance, invite accepted.
                  </li>
                  <li>
                    <b>Receiving is low:</b> warned before a share queues.
                  </li>
                </ul>
                <span className="s1-push-example">Example notification</span>
                {status?.error && (
                  <p className="s1-push-status s1-push-err" role="alert">
                    {status.text}
                  </p>
                )}
                <div className="s1-actions">
                  <button type="button" className="s1-btn s1-soft" onClick={() => setSheet(null)} disabled={busy}>
                    Not now
                  </button>
                  <button type="button" className="s1-btn s1-lime" onClick={turnOn} disabled={busy}>
                    {busy ? 'Asking your browser…' : 'Continue'}
                  </button>
                </div>
              </>
            )}
            {sheet === 'iphone' && (
              <>
                <div className="s1-sheet-head">
                  <SheetBackButton onBack={() => setSheet(null)} label="Back to Settings" />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <h2>iPhone: add Rovlo first</h2>
                    <p className="s1-sub">Apple only allows push for web apps on the Home Screen.</p>
                  </div>
                  <button type="button" className="s1-xbtn" onClick={() => setSheet(null)} aria-label="Close" autoFocus>
                    ✕
                  </button>
                </div>
                <ol className="s1-push-steps">
                  <li>
                    <b>1.</b> Open {window.location.host} in Safari.
                  </li>
                  <li>
                    <b>2.</b> Tap Share, then <b>Add to Home Screen</b>.
                  </li>
                  <li>
                    <b>3.</b> Open Rovlo from the new Home Screen icon and sign in.
                  </li>
                  <li>
                    <b>4.</b> Go to Settings and tap <b>Turn on notifications</b>.
                  </li>
                </ol>
                <div className="s1-push-banner s1-push-off">
                  <span className="s1-push-ico" aria-hidden="true">
                    <S1Icon name="bell" size={20} />
                  </span>
                  <div>
                    <b>Until then</b>
                    <p>Alerts still show inside Rovlo while it is open. Nothing reaches the lock screen.</p>
                  </div>
                </div>
                <div className="s1-actions">
                  <button type="button" className="s1-btn s1-lime s1-full" onClick={() => setSheet(null)}>
                    Got it
                  </button>
                </div>
              </>
            )}
            {sheet === 'preview' && (
              <>
                <div className="s1-sheet-head">
                  <SheetBackButton onBack={() => setSheet(null)} label="Back to Settings" />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <h2>What notifications look like</h2>
                    <p className="s1-sub">Example lock screen. Tap any notification and Rovlo opens the right screen.</p>
                  </div>
                  <button type="button" className="s1-xbtn" onClick={() => setSheet(null)} aria-label="Close" autoFocus>
                    ✕
                  </button>
                </div>
                <PushExampleLock examples={PUSH_EXAMPLES} />
                <span className="s1-push-example">Example notifications</span>
                <div className="s1-actions">
                  <button type="button" className="s1-btn s1-lime s1-full" onClick={() => setSheet(null)}>
                    Got it
                  </button>
                </div>
              </>
            )}
            {sheet === 'blocked-how' && (
              <>
                <div className="s1-sheet-head">
                  <SheetBackButton onBack={() => setSheet(null)} label="Back to Settings" />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <h2>Allow notifications in this browser</h2>
                    <p className="s1-sub">
                      Rovlo cannot ask again from inside the app. The browser setting is the only way back.
                    </p>
                  </div>
                  <button type="button" className="s1-xbtn" onClick={() => setSheet(null)} aria-label="Close" autoFocus>
                    ✕
                  </button>
                </div>
                <ol className="s1-push-steps">
                  <li>
                    <b>1.</b> Open the site settings for {window.location.host} in this browser, usually from the icon
                    beside the address.
                  </li>
                  <li>
                    <b>2.</b> Set <b>Notifications</b> to <b>Allow</b>.
                  </li>
                  <li>
                    <b>3.</b> Come back here and tap <b>Turn on notifications</b>.
                  </li>
                </ol>
                <div className="s1-actions">
                  <button type="button" className="s1-btn s1-lime s1-full" onClick={() => setSheet(null)}>
                    Got it
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function HandoffDivider() {
  return (
    <div className="hz-divider" aria-hidden="true">
      <svg viewBox="0 0 64 44" focusable="false">
        <path className="hz-divider-leg" d="M32 2 C25 13 39 19 32 30" />
      </svg>
      <span className="hz-divider-dot" />
    </div>
  )
}

function SettingsBody() {
  const { merchant } = useSession()

  return (
    <section aria-label="Settings" className="s1">
      <div className="bal-settings hz-settings">
        <div className="bal-col hz-band hz-band-1">
          <div className="bal-label">
            {merchant?.accountRole === 'supplier' ? 'Your business and safety' : 'Your shop and safety'}
          </div>
          <div className="s1-card bal-profile">
            <h3>{merchant?.accountRole === 'supplier' ? 'Supplier profile' : 'Shop profile'}</h3>
            <div style={{ marginTop: 12 }}>
              <div className="s1-kv">
                <span>{merchant?.accountRole === 'supplier' ? 'Business' : 'Shop'}</span>
                <b>{merchant?.name ?? 'Your shop'}</b>
              </div>
              {merchant?.accountRole ? (
                <div className="s1-kv">
                  <span>Account</span>
                  <b>{merchant.accountRole === 'supplier' ? 'Supplier' : 'Shop owner'}</b>
                </div>
              ) : null}
              {merchant?.supplies ? (
                <div className="s1-kv">
                  <span>Supplies</span>
                  <b>{merchant.supplies}</b>
                </div>
              ) : null}
              {merchant?.shopLocation ? (
                <div className="s1-kv">
                  <span>Location</span>
                  <b>{merchant.shopLocation}</b>
                </div>
              ) : null}
              {merchant?.ownerName ? (
                <div className="s1-kv">
                  <span>Owner</span>
                  <b>{merchant.ownerName}</b>
                </div>
              ) : null}
              {merchant?.email ? (
                <div className="s1-kv">
                  <span>Email</span>
                  <b>{merchant.email}</b>
                </div>
              ) : null}
              <div className="s1-kv">
                <span>Sign-in</span>
                <b>Email code, password, or linked wallet</b>
              </div>
            </div>
          </div>
        </div>
        <HandoffDivider />
        <div className="bal-col hz-band hz-band-2">
          <div className="bal-label">Alerts</div>
          <div className="bal-push">
            <PushCard />
          </div>
        </div>
      </div>
      <TestnetNote />
    </section>
  )
}

export function BackupRestore() {
  return (
    <RequireSession heading="Backup and restore">
      <BackupRestoreBody />
    </RequireSession>
  )
}

function BackupRestoreBody() {
  const [auto, setAuto] = useState<AutoBackupRecord | null>(null)
  const [read, setRead] = useState(false)
  useEffect(() => {
    let liveCheck = true
    void readAutoBackup()
      .then((record) => {
        if (liveCheck) setAuto(record)
      })
      .catch(() => {
        if (liveCheck) setAuto(null)
      })
      .finally(() => {
        if (liveCheck) setRead(true)
      })
    return () => {
      liveCheck = false
    }
  }, [])
  return (
    <section aria-label="Backup and restore">
      <Head label="Backup and restore" title="Lose the phone. Keep the shop." />
      <div className="grid2">
        <div className="card">
          <div className="lbl">Current backup</div>
          <div className="kvrow">
            <span>Refreshed</span>
            <b>{!read ? 'Checking…' : auto ? `${new Date(auto.createdAt).toLocaleString()}, automatically` : 'No automatic backup on this device yet'}</b>
          </div>
          <div className="kvrow"><span>Protected by</span><b>Your backup password</b></div>
          <div className="kvrow"><span>If this phone is lost</span><b>Restore, then receiving works again</b></div>
          <p style={{ marginTop: 18 }}>
            <a className="btn-primary" href="#/retailer/receiving">Refresh backup now</a>
          </p>
          <p className="hint">Refreshing asks for your password on the Receiving screen, where your keys live.</p>
        </div>
        <div className="card">
          <div className="lbl">Restore on this device</div>
          <p style={{ color: 'var(--mut)', margin: '12px 0 16px' }}>
            Paste your backup text on the Receiving screen and open it with your backup password. A wrong password
            opens nothing, and the screen says so plainly.
          </p>
          <a className="btn-secondary" href="#/retailer/receiving">Restore shop</a>
        </div>
      </div>
      <TestnetNote />
    </section>
  )
}

const SHOP_HELP: { title: string; support: string; body: string; action?: { label: string; href: string } }[] = [
  {
    title: 'How do I join my supplier?',
    support: 'Invite code or join link',
    body: 'Your supplier sends an invite code or a join link. Paste the code once on Partners, review the supplier and every term, then accept or decline. The shop never creates terms, and looking uses nothing up.',
    action: { label: 'Enter supplier invite code', href: '#/retailer/relationships' },
  },
  {
    title: 'What if the code does not work?',
    support: 'Every state named plainly',
    body: 'The screen says exactly why: wrong code, revoked, declined, expired or already used. A dead code stays dead forever. Ask your supplier for a fresh code.',
  },
  {
    title: 'Make your first sale',
    support: 'Guided, step by step',
    body: 'Tap New sale, enter the amount, and check the split shown before the code. Show the code to your customer. The customer pays you, then the supplier share settles, and settled appears only when the supplier confirms.',
    action: { label: 'Start a sale', href: '#/retailer/sale' },
  },
  {
    title: 'Why two payments?',
    support: 'The honest settlement story',
    body: 'Customer to shop and shop to supplier are two real payments on Fiber. Rovlo names both instead of dressing them up as one. If the supplier share is still moving, the screen says waiting to settle, never settled.',
  },
  {
    title: 'What is CKB doing here?',
    support: 'Receiving costs',
    body: 'CKB pays the receiving costs on testnet. Your shop money is counted in RVD so a debt never changes size while it waits. Your CKB balance shows on the Receiving screen.',
    action: { label: 'Open receiving', href: '#/retailer/receiving' },
  },
  {
    title: 'Is this real money?',
    support: 'Testnet, stated plainly',
    body: 'Not yet. Rovlo runs on the Fiber Network testnet and RVD is a trial unit with no cash value. The settlement mechanics are real and measured; the money is not.',
  },
]

const SUPPLIER_HELP: { title: string; support: string; body: string; action?: { label: string; href: string } }[] = [
  {
    title: 'How does a shop join me?',
    support: 'Invite a shop',
    body: 'Invite a shop, set your terms, generate the code and link, and send either one. The shop pastes it once, reviews your exact terms and accepts or declines. The waiting list updates on its own while you watch it.',
    action: { label: 'Invite a shop', href: '#/supplier/invite' },
  },
  {
    title: 'What if a code is revoked, declined or expired?',
    support: 'Dead codes stay dead',
    body: 'It stays dead forever and shows its true state if pasted. Generate a brand new code on the same terms, or invite with new terms. Old codes are never reissued.',
    action: { label: 'Open your invites', href: '#/supplier/invite' },
  },
  {
    title: 'When does an advance become debt?',
    support: 'Shop confirmation first',
    body: 'You record the advance with its edited amount, goods and due date. Debt starts only when the shop confirms the stock arrived, at the recorded amount. Until then the debt for it is zero.',
    action: { label: 'Advance stock', href: '#/retailer/advances' },
  },
  {
    title: 'Why two payments?',
    support: 'The honest settlement story',
    body: 'Customer to shop and shop to supplier are two real payments on Fiber. Rovlo names both instead of dressing them up as one. Your share reads settled only when your side confirms it.',
  },
  {
    title: 'Is this real money?',
    support: 'Testnet, stated plainly',
    body: 'Not yet. Rovlo runs on the Fiber Network testnet and RVD is a trial unit with no cash value. The settlement mechanics are real and measured; the money is not.',
  },
]

export function Help() {
  const { merchant } = useSession()
  const items = merchant?.accountRole === 'supplier' ? SUPPLIER_HELP : SHOP_HELP
  const [open, setOpen] = useState<number | null>(null)
  return (
    <RequireSession heading="Help">
      <section aria-label="Help">
        <Head label="Help" title="Plain answers, guided steps." />
        <div className="card">
          <ul className="rows">
            {items.map((item, index) => (
              <li key={item.title}>
                <button
                  type="button"
                  className="money-row"
                  aria-expanded={open === index}
                  onClick={() => setOpen(open === index ? null : index)}
                >
                  <span className="row-main">
                    <span className="row-title">{item.title}</span>
                    <span className="row-support" style={{ display: 'block' }}>{item.support}</span>
                  </span>
                  <span className="row-chevron" aria-hidden="true">{open === index ? '−' : '→'}</span>
                </button>
                {open === index && (
                  <div style={{ padding: '0 4px 18px' }}>
                    <p style={{ color: 'var(--mut)' }}>{item.body}</p>
                    {item.action && (
                      <p>
                        <a className="btn-primary" href={item.action.href} style={{ width: 'auto', padding: '11px 20px' }}>
                          {item.action.label}
                        </a>
                      </p>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
        <TestnetNote />
      </section>
    </RequireSession>
  )
}
