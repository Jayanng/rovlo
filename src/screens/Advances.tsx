import { useState } from 'react'
import type { FormEvent } from 'react'
import { client, ServiceError } from '../api/client'
import type { AdvanceView, RelationshipView } from '../api/client'
import { RVD_ASSET } from '../api/assets'
import { formatAmount, formatMoney, parseAmountToBaseUnits } from '../api/money'
import { shortDateTime } from '../api/dates'
import { usePolling } from '../api/useLive'
import { LiveView } from '../components/LiveView'
import { RelationshipPicker, useRelationshipPointer } from '../components/RelationshipPicker'
import { RequireSession } from '../components/AccountForm'
import { useSession } from '../api/session'
import { canActAs, requiredRoleCopy, roleCanWrite, useProfileRoles, useRole } from '../api/roles'
import { ADVANCE_STATUS_TEXT } from '../types'
import { StatusChip } from '../components/StatusChip'
import { RVD_EXPLAINER, TestnetNote } from '../components/MoneyNotes'

interface AdvancesData {
  relationship: RelationshipView
  advances: AdvanceView[]
}

function loadAdvances(relationshipId: string): Promise<AdvancesData> {
  return Promise.all([client.getRelationship(relationshipId), client.listAdvances(relationshipId)]).then(
    ([relationship, advances]) => ({ relationship, advances }),
  )
}

export default function Advances() {
  return (
    <RequireSession heading="Stock advances">
      <AdvancesBody />
    </RequireSession>
  )
}

function AdvancesBody() {
  const { merchant } = useSession()
  const isSupplier = merchant?.accountRole === 'supplier'
  const [role] = useRole()
  const profileRoles = useProfileRoles()
  const [relationshipId, setRelationshipId] = useRelationshipPointer()
  const [goods, setGoods] = useState('')
  const [amount, setAmount] = useState('')
  const [dueDate, setDueDate] = useState('')
  const [disputeReason, setDisputeReason] = useState('')
  const [disputingId, setDisputingId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Recording an advance is for the supplier in this relationship;
  // confirming or disputing one is for the retailer. The screen
  // role still controls the form for a supplier viewer.
  const canRecordAdvance = roleCanWrite(role) && canActAs(profileRoles, relationshipId, 'supplier')
  const canAnswerAdvance = roleCanWrite(role) && canActAs(profileRoles, relationshipId, 'retailer')
  const live = usePolling<AdvancesData>(
    () => (relationshipId ? loadAdvances(relationshipId) : Promise.reject(new Error('No relationship opened yet.'))),
    true,
    4000,
    [relationshipId],
  )
  const asset = RVD_ASSET

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!relationshipId) return
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const amountBaseUnits = parseAmountToBaseUnits(amount, asset)
      const dueAt = dueDate ? new Date(`${dueDate}T00:00:00.000Z`).toISOString() : undefined
      await client.createAdvance(relationshipId, goods.trim(), amountBaseUnits, asset, dueAt)
      setMessage('Advance recorded. No debt yet. The shop confirms the stock arrived before it counts.')
      setGoods('')
      setAmount('')
      live.reload()
    } catch (caught: unknown) {
      setError(
        caught instanceof ServiceError && caught.requiredRole
          ? requiredRoleCopy(caught.requiredRole) ?? caught.message
          : caught instanceof ServiceError
            ? caught.message
            : caught instanceof Error
              ? caught.message
              : 'The service could not be reached.',
      )
    } finally {
      setBusy(false)
    }
  }

  async function act(id: string, action: 'confirm' | 'dispute', doneMessage?: string) {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      if (action === 'confirm') {
        await client.confirmAdvance(id)
        setMessage(doneMessage ?? 'Stock confirmed. The advance now counts as debt.')
      } else {
        if (disputeReason.trim().length === 0) {
          setError('Write the reason for the dispute first.')
          return
        }
        await client.disputeAdvance(id, disputeReason.trim())
        setMessage('Advance flagged. It stays visible with the reason until both sides agree a correction.')
        setDisputeReason('')
        setDisputingId(null)
      }
      live.reload()
    } catch (caught: unknown) {
      setError(
        caught instanceof ServiceError && caught.requiredRole
          ? requiredRoleCopy(caught.requiredRole) ?? caught.message
          : caught instanceof ServiceError
            ? caught.message
            : 'The service could not be reached.',
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <section aria-labelledby="advances-title">
      <div className="vhead">
        <div>
          <div className="lbl">{isSupplier ? 'Supplier' : 'Shop owner'}</div>
          <h1 id="advances-title">{isSupplier ? 'Advance stock' : 'Stock advances'}</h1>
          <p>Stock advanced first, settled share by share.</p>
        </div>
      </div>
      <p className="lede">
        {isSupplier
          ? 'Stock you advanced to your shops before full payment: what was supplied, when, and how much is still owed to you. An advance is not debt until the shop confirms the stock arrived.'
          : 'Goods your supplier gave you before full payment: what was supplied, when, and how much is still owed for it. Debt is zero until you confirm the stock arrived.'}
      </p>
      <RelationshipPicker value={relationshipId} onChange={setRelationshipId} />
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      {relationshipId !== null && (
        <LiveView
          live={live}
          what="stock advances"
          emptyTitle="No stock advances recorded"
          emptyBody={
            isSupplier
              ? 'Record the first advance below with its edited amount, goods and due date. It is not debt until the shop confirms the stock arrived.'
              : 'Advances arrive here when your supplier records stock for you. Debt is zero until you confirm the stock arrived.'
          }
        >
          {({ relationship, advances }) => {
            const totalsAsset = advances[0]?.asset ?? null
            return (
              <>
                <article className="card">
                  <p className="eyebrow">Totals</p>
                  <div className="stat-grid" style={{ marginBottom: 0 }}>
                    <div>
                      <p className="figure-label">Stock received</p>
                      <p className="figure-value">{formatAmount(relationship.balances.totalAdvancesConfirmed, totalsAsset)}</p>
                    </div>
                    <div>
                      <p className="figure-label">Still to repay</p>
                      <p className="figure-value">{formatAmount(relationship.balances.outstandingObligations, totalsAsset)}</p>
                    </div>
                  </div>
                </article>
                {advances.length === 0 ? (
                  <div className="state-box">
                    <h2>No stock advances yet</h2>
                    <p>
                      {isSupplier
                        ? 'Record the first advance below. It is not debt until the shop confirms the stock arrived.'
                        : 'Advances arrive here when your supplier records stock for you. Debt is zero until you confirm the stock arrived.'}
                    </p>
                  </div>
                ) : (
                  <ul className="rows">
                    {advances.map((advance) => (
                      <li key={advance.id}>
                        <div className="money-row" style={{ cursor: 'default' }} aria-label={`Stock advance, ${formatMoney(advance.amountBaseUnits, advance.asset)}, ${ADVANCE_STATUS_TEXT[advance.status]}. Double tap to open.`}>
                          <span className="row-main">
                            <span className="row-title">{advance.description}</span>
                            <span className="row-support" style={{ display: 'block' }}>
                              {shortDateTime(advance.createdAt)}
                              {advance.dueAt ? ` · Due ${shortDateTime(advance.dueAt)}` : ''}
                              {advance.disputeReason ? ` · Flagged: ${advance.disputeReason}` : ''}
                              {advance.status === 'Recorded'
                                ? isSupplier
                                  ? ' · Waiting for shop confirmation. No debt yet.'
                                  : ' · Confirm the stock arrived before this counts as debt.'
                                : ''}
                            </span>
                            {advance.status === 'Recorded' && canAnswerAdvance && (
                              <span className="row-actions">
                                <button type="button" className="btn-inline" disabled={busy} onClick={() => void act(advance.id, 'confirm')}>
                                  {busy ? 'Confirming…' : 'Confirm stock received'}
                                </button>
                                <button type="button" className="btn-inline destructive" disabled={busy} onClick={() => setDisputingId(disputingId === advance.id ? null : advance.id)}>
                                  Dispute
                                </button>
                              </span>
                            )}
                            {advance.status === 'Recorded' && !canAnswerAdvance && roleCanWrite(role) && (
                              <span className="row-support" style={{ display: 'block' }}>
                                Confirming or flagging an advance is for the shop in this relationship.
                              </span>
                            )}
                            {advance.status === 'Disputed' && canAnswerAdvance && (
                              <span className="row-actions">
                                <button
                                  type="button"
                                  className="btn-inline"
                                  disabled={busy}
                                  onClick={() =>
                                    void act(advance.id, 'confirm', 'Dispute resolved. The advance is confirmed and the record keeps the reason.')
                                  }
                                >
                                  {busy ? 'Confirming…' : 'Confirm stock received'}
                                </button>
                              </span>
                            )}
                            {advance.status === 'Disputed' && !canAnswerAdvance && roleCanWrite(role) && (
                              <span className="row-support" style={{ display: 'block' }}>
                                Confirming a flagged advance is for the shop in this relationship.
                              </span>
                            )}
                            {disputingId === advance.id && advance.status === 'Recorded' && canAnswerAdvance && (
                              <span className="row-actions">
                                <input
                                  type="text"
                                  autoComplete="off"
                                  aria-label="Reason for the dispute"
                                  value={disputeReason}
                                  onChange={(event) => setDisputeReason(event.target.value)}
                                />
                                <button type="button" className="btn-inline destructive" disabled={busy || disputeReason.trim().length === 0} onClick={() => void act(advance.id, 'dispute')}>
                                  {busy ? 'Flagging…' : 'Flag this advance'}
                                </button>
                              </span>
                            )}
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
              </>
            )
          }}
        </LiveView>
      )}

      {relationshipId !== null && <h2>Record a stock advance</h2>}
      {relationshipId === null ? null : !canRecordAdvance ? (
        <p className="hint">
          {roleCanWrite(role)
            ? 'Recording an advance is for the supplier in this relationship. Your part is confirming the stock arrived, above.'
            : 'You are viewing only. Recording an advance is for the supplier.'}
        </p>
      ) : (
      <form onSubmit={submit}>
        <div className="field">
          <label htmlFor="goods">Goods supplied</label>
          <input id="goods" name="goods" type="text" autoComplete="off" value={goods} onChange={(event) => setGoods(event.target.value)} required />
          <p className="hint">Enter what was supplied, edited to the real goods if they changed since the invite.</p>
        </div>
        <div className="field-row">
          <div className="field">
            <label htmlFor="advance-amount">Amount due</label>
            <div className="amount-field">
              <input
                id="advance-amount"
                name="advance-amount"
                type="number"
                min="0"
                step="0.01"
                inputMode="decimal"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                required
              />
              <span className="amount-suffix" aria-hidden="true">{asset.code}</span>
            </div>
            <p className="hint">Edit this to the real amount due in {asset.code}. It becomes debt only when the shop confirms the stock arrived.</p>
          </div>
          <div className="field">
            <label>Unit</label>
            <p className="hint">Debt stays counted in RVD. {RVD_EXPLAINER}</p>
          </div>
        </div>
        <div className="field-row">
          <div className="field">
            <label htmlFor="advance-date">Due date, if any</label>
            <input id="advance-date" name="advance-date" type="date" value={dueDate} onChange={(event) => setDueDate(event.target.value)} />
          </div>
        </div>
        <button type="submit" disabled={busy || relationshipId === null}>
          {busy ? 'Recording…' : 'Record advance'}
        </button>
      </form>
      )}
      <h2>Confirmation</h2>
      <p>
        An advance counts as debt only when the shop confirms the stock arrived. Until then the debt for it is
        zero. If the shop flags it, the record stays visible with the reason until both sides agree a
        correction.
      </p>
      <p className="hint">
        A flag is recorded with the reason the shop wrote, and both sides read the same words on the record.
      </p>
      <TestnetNote />
    </section>
  )
}
