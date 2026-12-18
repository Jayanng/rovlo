import { client } from '../api/client'
import type { AdvanceView, AuditEvent, ObligationView, RelationshipView } from '../api/client'
import { formatAmount, formatMoney } from '../api/money'
import { RVD_ASSET } from '../api/assets'
import { shortDateTime } from '../api/dates'
import { useLive } from '../api/useLive'
import { LiveView } from '../components/LiveView'
import { RelationshipPicker, useRelationshipPointer } from '../components/RelationshipPicker'
import { RequireSession } from '../components/AccountForm'
import { ADVANCE_STATUS_TEXT, OBLIGATION_STATUS_TEXT, RELATIONSHIP_STATUS_TEXT } from '../types'
import { StatusChip } from '../components/StatusChip'
import { TestnetNote } from '../components/MoneyNotes'
import { pointers } from '../api/store'

interface SupplierData {
  relationship: RelationshipView
  advances: AdvanceView[]
  obligations: ObligationView[]
  // The dispute reason per obligation, from the audit record: the
  // dispute call writes it on the `obligation.disputed` event, and
  // the obligation itself carries no reason field. The latest event
  // per obligation wins, so both sides read the same words.
  disputeReasons: Record<string, string>
}

export function disputeReasonsByObligation(events: AuditEvent[]): Record<string, string> {
  const reasons: Record<string, string> = {}
  for (const event of events) {
    if (
      event.type === 'obligation.disputed' &&
      typeof event.data.obligationId === 'string' &&
      typeof event.data.reason === 'string'
    ) {
      reasons[event.data.obligationId] = event.data.reason
    }
  }
  return reasons
}

function loadSupplier(relationshipId: string): Promise<SupplierData> {
  return Promise.all([
    client.getRelationship(relationshipId),
    client.listAdvances(relationshipId),
    client.listObligations(relationshipId),
    client.listAuditEvents(relationshipId),
  ]).then(([relationship, advances, obligations, events]) => ({
    relationship,
    advances,
    obligations,
    disputeReasons: disputeReasonsByObligation(events),
  }))
}

export default function SupplierView() {
  return (
    <RequireSession heading="Supplier view">
      <SupplierViewBody />
    </RequireSession>
  )
}

function SupplierViewBody() {
  const [relationshipId, setRelationshipId] = useRelationshipPointer()
  const live = useLive<SupplierData>(
    () => (relationshipId ? loadSupplier(relationshipId) : Promise.reject(new Error('No relationship opened yet.'))),
    [relationshipId],
  )
  // Whether this account has any relationship at all, so the
  // no-relationship state shows the same balance and shops layout
  // with honest zeros instead of a sparse empty box.
  const relationshipsLive = useLive<RelationshipView[]>(() => client.listRelationships(), [])
  const relationshipCount = relationshipsLive.data?.length ?? null

  return (
    <section aria-labelledby="supplier-title">
      <div className="vhead">
        <div>
          <div className="lbl">Supplier view</div>
          <h1 id="supplier-title">What your supplier sees.</h1>
          <p>The same record, from their side.</p>
        </div>
      </div>
      <RelationshipPicker value={relationshipId} onChange={setRelationshipId} viewpoint="supplier" />
      {relationshipId !== null && relationshipCount !== 0 && (
        <LiveView
          live={live}
          what="the supplier view"
          emptyTitle="No supplier records yet"
          emptyBody="Deliveries you record appear here, with the shop, the goods, and the amount due for each one."
        >
          {(data) => {
            const settled = data.obligations.filter((item) => item.state === 'Settled')
            const pending = data.obligations.filter((item) => item.state === 'Pending')
            const disputed = data.obligations.filter((item) => item.state === 'Disputed')
            const flagged = data.advances.filter((item) => item.status === 'Disputed')
            const unconfirmed = data.advances.filter((item) => item.status === 'Recorded')
            const asset = data.advances[0]?.asset ?? data.obligations[0]?.asset ?? null
            const lastSaleAt = data.relationship.lastSaleAt
            return (
              <>
                <div className="balance">
                  <div className="lbl">Received from shops · testnet</div>
                  <div className="amt">{formatAmount(data.relationship.balances.totalSettled, asset)}</div>
                  <div style={{ color: '#b8b0a2', fontSize: 14 }}>
                    Repayments the shop side has confirmed as received.
                  </div>
                  <div className="row">
                    <div>
                      <span>Advance out</span>
                      <b>{formatAmount(data.relationship.balances.totalAdvancesConfirmed, asset)}</b>
                    </div>
                    <div>
                      <span>Still owed</span>
                      <b>{formatAmount(data.relationship.balances.outstandingObligations, asset)}</b>
                    </div>
                    <div>
                      <span>Share</span>
                      <b>{data.relationship.terms.supplierShareBps / 100}%</b>
                    </div>
                    <div>
                      <span>Receiving costs</span>
                      <b>Paid in CKB</b>
                    </div>
                  </div>
                </div>
                <div className="card">
                  <div className="lbl">Shops on credit</div>
                <ul className="rows">
                  <li>
                    <a
                      className="money-row"
                      href="#/retailer/obligations"
                      aria-label={`Retailer ${data.relationship.retailerId}, ${RELATIONSHIP_STATUS_TEXT[data.relationship.status]}, ${formatAmount(data.relationship.balances.outstandingObligations, asset)} still owed. Double tap to open.`}
                    >
                      <span className="row-main">
                        <span className="row-title">{data.relationship.retailerId}</span>
                        <span className="row-support" style={{ display: 'block' }}>
                          {lastSaleAt ? `Last sale ${shortDateTime(lastSaleAt)}` : 'No sales yet.'}
                        </span>
                      </span>
                      <span className="row-side">
                        <span className="row-amount">{formatAmount(data.relationship.balances.outstandingObligations, asset)}</span>
                        <StatusChip word={RELATIONSHIP_STATUS_TEXT[data.relationship.status]} />
                      </span>
                      <span className="row-chevron" aria-hidden="true">
                        ›
                      </span>
                    </a>
                  </li>
                </ul>

                  <p style={{ marginTop: 18 }}>
                    <a className="btn-primary" href="#/retailer/advances" style={{ width: 'auto', padding: '11px 20px' }}>
                      Advance more stock
                    </a>
                  </p>
                </div>

                <h2>Deliveries</h2>
                {data.advances.length === 0 ? (
                  <p>No deliveries recorded yet.</p>
                ) : (
                  <ul className="rows">
                    {data.advances.map((advance) => (
                      <li key={advance.id}>
                        <div className="money-row" style={{ cursor: 'default' }}>
                          <span className="row-main">
                            <span className="row-title">{advance.description}</span>
                            <span className="row-support" style={{ display: 'block' }}>
                              {shortDateTime(advance.createdAt)}
                            </span>
                          </span>
                          <span className="row-side">
                            <span className="row-amount">{formatMoney(advance.amountBaseUnits, advance.asset)}</span>
                            <StatusChip word={ADVANCE_STATUS_TEXT[advance.status]} />
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

                <h2>Repayments received</h2>
                {settled.length === 0 ? (
                  <p>No repayments received yet. Repayments appear here only after you confirm receipt.</p>
                ) : (
                  <ul className="rows">
                    {settled.map((obligation) => (
                      <li key={obligation.id}>
                        <a
                          className="money-row"
                          href="#/retailer/obligations"
                          onClick={() => pointers.setObligationId(obligation.id)}
                          aria-label={`Repayment received, ${formatMoney(obligation.amountBaseUnits, obligation.asset)}, Settled, ${shortDateTime(obligation.createdAt)}. Double tap to open.`}
                        >
                          <span className="row-main">
                            <span className="row-title">{formatMoney(obligation.amountBaseUnits, obligation.asset)}</span>
                            <span className="row-support" style={{ display: 'block' }}>
                              {shortDateTime(obligation.createdAt)}
                            </span>
                          </span>
                          <span className="row-side">
                            <StatusChip word={OBLIGATION_STATUS_TEXT[obligation.state]} />
                          </span>
                          <span className="row-chevron" aria-hidden="true">
                            ›
                          </span>
                        </a>
                      </li>
                    ))}
                  </ul>
                )}

                <h2>Needs your attention</h2>
                {pending.length === 0 && disputed.length === 0 && flagged.length === 0 && unconfirmed.length === 0 ? (
                  <p>Nothing needs your attention.</p>
                ) : (
                  <ul className="rows">
                    {pending.map((obligation) => (
                      <li key={obligation.id}>
                        <a
                          className="money-row"
                          href="#/retailer/obligations"
                          onClick={() => pointers.setObligationId(obligation.id)}
                          aria-label={`Repayment waiting to settle, ${formatMoney(obligation.amountBaseUnits, obligation.asset)}. Double tap to open.`}
                        >
                          <span className="row-main">
                            <span className="row-title">{formatMoney(obligation.amountBaseUnits, obligation.asset)}</span>
                            <span className="row-support" style={{ display: 'block' }}>
                              Waiting to settle{obligation.pendingReason ? `, ${obligation.pendingReason}` : ''}
                            </span>
                          </span>
                          <span className="row-side">
                            <StatusChip word={OBLIGATION_STATUS_TEXT[obligation.state]} />
                          </span>
                          <span className="row-chevron" aria-hidden="true">
                            ›
                          </span>
                        </a>
                      </li>
                    ))}
                    {disputed.map((obligation) => (
                      <li key={obligation.id}>
                        <a
                          className="money-row"
                          href="#/retailer/obligations"
                          onClick={() => pointers.setObligationId(obligation.id)}
                          aria-label={`Obligation under review, ${formatMoney(obligation.amountBaseUnits, obligation.asset)}. Double tap to open.`}
                        >
                          <span className="row-main">
                            <span className="row-title">{formatMoney(obligation.amountBaseUnits, obligation.asset)}</span>
                            <span className="row-support" style={{ display: 'block' }}>
                              Under review
                              {data.disputeReasons[obligation.id] ? `, ${data.disputeReasons[obligation.id]}` : ''}
                            </span>
                          </span>
                          <span className="row-side">
                            <StatusChip word={OBLIGATION_STATUS_TEXT[obligation.state]} />
                          </span>
                          <span className="row-chevron" aria-hidden="true">
                            ›
                          </span>
                        </a>
                      </li>
                    ))}
                    {flagged.map((advance) => (
                      <li key={advance.id}>
                        <div className="money-row" style={{ cursor: 'default' }}>
                          <span className="row-main">
                            <span className="row-title">{advance.description}</span>
                            <span className="row-support" style={{ display: 'block' }}>
                              Advance flagged as wrong
                              {advance.disputeReason ? `: ${advance.disputeReason}` : ''}
                            </span>
                          </span>
                          <span className="row-side">
                            <span className="row-amount">{formatMoney(advance.amountBaseUnits, advance.asset)}</span>
                            <StatusChip word={ADVANCE_STATUS_TEXT[advance.status]} />
                          </span>
                        </div>
                      </li>
                    ))}
                    {unconfirmed.map((advance) => (
                      <li key={advance.id}>
                        <div className="money-row" style={{ cursor: 'default' }}>
                          <span className="row-main">
                            <span className="row-title">{advance.description}</span>
                            <span className="row-support" style={{ display: 'block' }}>
                              Advance waiting for the shop to confirm
                            </span>
                          </span>
                          <span className="row-side">
                            <span className="row-amount">{formatMoney(advance.amountBaseUnits, advance.asset)}</span>
                            <StatusChip word={ADVANCE_STATUS_TEXT[advance.status]} />
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {disputed.length > 0 && (
                  <p className="hint">
                    To answer a dispute, open What is owed and propose a correction, it applies only when both
                    sides confirm it.
                  </p>
                )}
              </>
            )
          }}
        </LiveView>
      )}
      {relationshipId === null && relationshipCount === 0 && (
        <>
          <div className="balance">
            <div className="lbl">Received from shops · testnet</div>
            <div className="amt">{formatMoney('0', RVD_ASSET)}</div>
            <div style={{ color: '#b8b0a2', fontSize: 14 }}>
              Repayments the shop side has confirmed as received.
            </div>
            <div className="row">
              <div>
                <span>Advance out</span>
                <b>{formatMoney('0', RVD_ASSET)}</b>
              </div>
              <div>
                <span>Still owed</span>
                <b>{formatMoney('0', RVD_ASSET)}</b>
              </div>
              <div>
                <span>Share</span>
                <b>Not agreed yet</b>
              </div>
              <div>
                <span>Capacity and fees</span>
                <b>Run on CKB</b>
              </div>
            </div>
          </div>
          <div className="card">
            <div className="lbl">Shops on credit</div>
            <div className="empty">
              <div className="ring" aria-hidden="true">◎</div>
              <h3>No shops on credit yet</h3>
              <p>
                Invite a shop, and once they accept, the shops trading on credit appear here with what they
                still owe.
              </p>
              <p style={{ marginTop: 20 }}>
                <a className="btn-primary" href="#/supplier/invite">
                  Invite a shop
                </a>
              </p>
            </div>
          </div>
        </>
      )}
      <TestnetNote />
    </section>
  )
}
