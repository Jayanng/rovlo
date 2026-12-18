import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { client, ServiceError } from '../api/client'
import type { AdjustmentProposalView, AuditEvent, ObligationDetail, ObligationView, RelationshipView } from '../api/client'
import { requiredRoleCopy, roleCanWrite, useRole } from '../api/roles'
import { formatMoney, parseAmountToBaseUnits } from '../api/money'
import { RVD_ASSET } from '../api/assets'
import { dueWords, shortDateTime } from '../api/dates'
import { useLive } from '../api/useLive'
import { LiveView } from '../components/LiveView'
import { RelationshipPicker, useRelationshipPointer } from '../components/RelationshipPicker'
import { RequireSession } from '../components/AccountForm'
import { useSession } from '../api/session'
import { OBLIGATION_STATUS_TEXT, CADENCE_TEXT } from '../types'
import { StatusChip } from '../components/StatusChip'
import { ProgressPopup } from '../components/ProgressPopup'
import { TestnetNote } from '../components/MoneyNotes'
import { pointers } from '../api/store'
import { readSplitSnapshot, recordedSplitReason, retryRefusalWords } from '../api/split'
import '../fundsKeep.css'

type Filter = 'All' | 'Due' | 'Pending' | 'Settled' | 'Protected' | 'Disputed'

const FILTERS: { key: Filter; label: string; state?: string }[] = [
  { key: 'All', label: 'All' },
  { key: 'Due', label: OBLIGATION_STATUS_TEXT.Due, state: 'Due' },
  { key: 'Pending', label: OBLIGATION_STATUS_TEXT.Pending, state: 'Pending' },
  { key: 'Settled', label: OBLIGATION_STATUS_TEXT.Settled, state: 'Settled' },
  { key: 'Protected', label: 'Protected', state: 'Waived' },
  { key: 'Disputed', label: OBLIGATION_STATUS_TEXT.Disputed, state: 'Disputed' },
]

// The reason an obligation stands disputed lives in the audit
// record: the dispute call writes it on the `obligation.disputed`
// event, and the obligation itself carries no reason field. The
// latest such event is the reason both sides read.
export function disputeReasonFromHistory(history: AuditEvent[]): string | null {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const event = history[i]
    if (event.type === 'obligation.disputed' && typeof event.data.reason === 'string') {
      return event.data.reason
    }
  }
  return null
}

function obligationReasonWords(obligation: ObligationView): string | null {
  const snapshot = readSplitSnapshot(obligation)
  const amount = obligation.saleAmountBaseUnits ?? null
  const reason = recordedSplitReason({
    amountBaseUnits: amount ?? obligation.amountBaseUnits,
    supplierBaseUnits: obligation.amountBaseUnits,
    state: obligation.state,
    snapshot,
  })
  if (reason === 'protected') {
    return snapshot.fundsToKeepBaseUnits
      ? `Sale protected by Funds to always keep (${formatMoney(snapshot.fundsToKeepBaseUnits, obligation.asset)}). Supplier share 0, debt did not fall.`
      : 'Sale protected by Funds to always keep. Supplier share 0, debt did not fall.'
  }
  if (reason === 'nodebt') {
    return snapshot.debtBeforeBaseUnits !== null && BigInt(snapshot.debtBeforeBaseUnits) > 0n
      ? 'Earlier shares already cover the advance left, so this sale created no new supplier share.'
      : 'Nothing owed. No advance balance was outstanding.'
  }
  if (reason === 'none' && obligation.amountBaseUnits === '0') {
    return 'The supplier share on these terms is 0 percent, so no share arose.'
  }
  if (reason === 'capped') {
    return snapshot.debtAfterSettlementBaseUnits !== null &&
      BigInt(snapshot.debtAfterSettlementBaseUnits) > 0n
      ? `Share capped by the advance left uncommitted. Debt falls to ${formatMoney(snapshot.debtAfterSettlementBaseUnits, obligation.asset)} once the recorded shares settle.`
      : 'Share capped by the advance left. The debt clears once it settles.'
  }
  return null
}

export default function Obligations() {
  return (
    <RequireSession heading="What you owe">
      <ObligationsBody />
    </RequireSession>
  )
}

function ObligationsBody() {
  const { merchant } = useSession()
  const isSupplier = merchant?.accountRole === 'supplier'
  const [role] = useRole()
  const [relationshipId, setRelationshipId] = useRelationshipPointer()
  const [filter, setFilter] = useState<Filter>('All')
  const [detailId, setDetailId] = useState<string | null>(() => pointers.getObligationId())
  const [reason, setReason] = useState('')
  const [adjustAmount, setAdjustAmount] = useState('')
  const [proposal, setProposal] = useState<AdjustmentProposalView | null>(null)
  const [busy, setBusy] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [retryOutcome, setRetryOutcome] = useState<'done' | 'failed' | null>(null)
  const [retryFailure, setRetryFailure] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [somethingWrongOpen, setSomethingWrongOpen] = useState(false)

  // A row opened from another screen (for example Needs attention
  // on Home) opens its detail once, then the pointer is cleared.
  useEffect(() => {
    pointers.setObligationId(null)
  }, [])

  // Whether this account has any relationship at all, so the
  // no-relationship state reads as an honest empty state instead
  // of a blank area under the filters.
  const relationshipsLive = useLive<RelationshipView[]>(() => client.listRelationships(), [])
  const relationshipCount = relationshipsLive.data?.length ?? null
  const activeFilter = FILTERS.find((item) => item.key === filter) ?? FILTERS[0]
  const live = useLive<ObligationView[]>(
    () =>
      relationshipId
        ? client.listObligations(relationshipId, activeFilter.state)
        : Promise.reject(new Error('No relationship opened yet.')),
    [relationshipId, filter],
  )
  const detailLive = useLive<ObligationDetail>(
    () => (detailId ? client.getObligation(detailId) : Promise.reject(new Error('No obligation opened.'))),
    [detailId],
  )
  const termsLive = useLive<RelationshipView>(
    () => (relationshipId ? client.getRelationship(relationshipId) : Promise.reject(new Error('No relationship opened yet.'))),
    [relationshipId],
  )

  async function act(action: () => Promise<unknown>, done: string) {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      await action()
      setMessage(done)
      live.reload()
      if (detailId) detailLive.reload()
    } catch (caught: unknown) {
      // The record changed since this screen read it. Re-read it
      // first, then let the user check the new figures and try
      // again, never overwrite a newer record with an old one.
      if (caught instanceof ServiceError && caught.code === 'version_conflict') {
        live.reload()
        if (detailId) detailLive.reload()
        setError('This amount changed since you opened it. It has been re-read. Check the new figures above and try again.')
      } else if (caught instanceof ServiceError && caught.requiredRole) {
        setError(requiredRoleCopy(caught.requiredRole) ?? 'That action is not for your side.')
      } else {
        setError('That did not go through. Nothing was changed. Try again.')
      }
    } finally {
      setBusy(false)
    }
  }

  async function retryById(id: string) {
    setRetrying(true)
    setRetryOutcome(null)
    setRetryFailure(null)
    try {
      await client.retryObligation(id)
      setRetryOutcome('done')
      setMessage('Retry started. The payment is checked first, so a retry never pays twice.')
      live.reload()
      if (detailId) detailLive.reload()
    } catch (caught: unknown) {
      setRetryOutcome('failed')
      const refusal =
        caught instanceof ServiceError
          ? retryRefusalWords(
              caught.detailsReason,
              typeof caught.details?.retryAt === 'string' ? caught.details.retryAt : null,
            )
          : null
      const copy =
        caught instanceof ServiceError && caught.requiredRole
          ? requiredRoleCopy(caught.requiredRole) ?? 'That action is not for your side.'
          : refusal ?? 'Trying again did not go through. Nothing was paid twice.'
      setRetryFailure(copy)
      setError(copy)
    } finally {
      setRetrying(false)
    }
  }

  async function retry() {
    if (!detailLive.data) return
    await retryById(detailLive.data.id)
  }

  async function adjust(event: FormEvent) {
    event.preventDefault()
    if (!detailLive.data) return
    const obligation = detailLive.data
    try {
      // A corrected amount of 0 is allowed here only: when
      // nothing is owed any more, the proposal carries 0, and
      // once the other side confirms it the original entry reads
      // Adjusted by agreement with a remainder of Nothing owed.
      const newAmountBaseUnits = parseAmountToBaseUnits(adjustAmount, obligation.asset, { allowNothingOwed: true })
      setBusy(true)
      setError(null)
      setMessage(null)
      const created = await client.adjustObligation(
        obligation.id,
        newAmountBaseUnits,
        reason.trim(),
        obligation.version,
      )
      setProposal(created)
      setMessage('Correction proposed. It applies only when the other side confirms it.')
      live.reload()
      detailLive.reload()
    } catch (caught: unknown) {
      if (caught instanceof ServiceError && caught.code === 'version_conflict') {
        live.reload()
        detailLive.reload()
        setError('This amount changed since you opened it. It has been re-read. Check the new figures above and try again.')
      } else {
        setError('That correction could not be saved. Check the amount and reason, then try again.')
      }
    } finally {
      setBusy(false)
    }
  }

  async function confirmProposal() {
    const detail = detailLive.data
    const pending = detail?.pendingProposal ?? proposal
    if (!detail || !pending) return
    await act(
      () => client.confirmAdjustment(detail.id, pending.id),
      'Correction confirmed. The original entry stays readable, and the agreed remainder is now owed.',
    )
    setProposal(null)
  }

  return (
    <section aria-labelledby="obligations-title">
      <div className="vhead">
        <div>
          <div className="lbl">{isSupplier ? 'Owed to you' : 'What you owe'}</div>
          <h1 id="obligations-title">
            {isSupplier ? 'Owed to you, and what already settled.' : 'What you owe, and what already settled.'}
          </h1>
        </div>
      </div>
      <RelationshipPicker value={relationshipId} onChange={setRelationshipId} />
      {termsLive.data && (
        <div className="card" aria-label="Totals">
          <p className="hint">
            {isSupplier ? 'Owed to you, and what already settled.' : 'What you owe, and what already settled.'}{' '}
            Funds to always keep is{' '}
            {formatMoney(
              termsLive.data.terms.floatProtectionBaseUnits,
              live.data?.[0]?.asset ?? RVD_ASSET,
            )}
            , so sales of that amount or less create no supplier share.
          </p>
          <div className="kvrow" style={{ marginTop: 10 }}>
            <span>Settled</span>
            <b>
              {formatMoney(
                termsLive.data.balances.totalSettled,
                live.data?.[0]?.asset ?? RVD_ASSET,
              )}
            </b>
          </div>
          <div className="kvrow">
            <span>Due</span>
            <b>
              {formatMoney(
                termsLive.data.balances.outstandingObligations,
                live.data?.[0]?.asset ?? RVD_ASSET,
              )}
            </b>
          </div>
          <div className="kvrow">
            <span>Debt still open</span>
            <b>
              {formatMoney(
                termsLive.data.balances.advanceBalanceRemaining,
                live.data?.[0]?.asset ?? RVD_ASSET,
              )}
            </b>
          </div>
          <p className="hint">
            A protected sale records supplier share 0 with the reason beside it, so the record always says why
            nothing was owed. Cash shares and slower rhythms read Due until they settle, and the debt falls only
            then.
          </p>
        </div>
      )}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      {relationshipId !== null && relationshipCount !== 0 && (
      <>
      <div className="filters" role="group" aria-label="Show amounts by state">
        {FILTERS.map((option) => (
          <button
            key={option.key}
            type="button"
            className="filter-chip"
            aria-pressed={filter === option.key}
            onClick={() => {
              setFilter(option.key)
              setDetailId(null)
            }}
          >
            {option.label}
          </button>
        ))}
      </div>
      </>
      )}
      {relationshipId !== null && relationshipCount !== 0 && (
        <LiveView
          live={live}
          what={isSupplier ? 'amounts owed to you' : 'what you owe'}
          emptyTitle="Nothing here"
          emptyBody={
            isSupplier
              ? 'Amounts owed to you and amounts already settled appear here.'
              : 'Amounts you owe and amounts already settled appear here.'
          }
        >
          {(obligations) =>
            obligations.length === 0 ? (
              <div className="state-box">
                <div className="empty">
                  <div className="ring" aria-hidden="true">▤</div>
                  <h3>Nothing here</h3>
                  <p>Nothing matches this view yet. Settled shares appear here the moment a sale lands.</p>
                </div>
              </div>
            ) : (
              <ul className="rows">
                {obligations.map((obligation) => (
                  <li key={obligation.id}>
                    <a
                      className="money-row"
                      href="#/retailer/obligations/detail"
                      onClick={() => pointers.setObligationId(obligation.id)}
                      aria-label={`Amount owed, ${formatMoney(obligation.amountBaseUnits, obligation.asset)}, ${OBLIGATION_STATUS_TEXT[obligation.state]}, ${dueWords(obligation.dueAt)}. Double tap to open.`}
                    >
                      <span className="row-main">
                        <span className="row-title">{formatMoney(obligation.amountBaseUnits, obligation.asset)}</span>
                        <span className="row-support" style={{ display: 'block' }}>
                          {dueWords(obligation.dueAt)}
                          {obligation.pendingReason && (
                            <>
                              <br />
                              {obligation.pendingReason}
                            </>
                          )}
                          {obligationReasonWords(obligation) !== null && (
                            <>
                              <br />
                              {obligationReasonWords(obligation)}
                            </>
                          )}
                        </span>
                      </span>
                      <span className="row-side">
                        <StatusChip
                          word={
                            obligationReasonWords(obligation)?.startsWith('Sale protected')
                              ? 'Protected'
                              : OBLIGATION_STATUS_TEXT[obligation.state]
                          }
                        />
                      </span>
                      <span className="row-chevron" aria-hidden="true">
                        ›
                      </span>
                    </a>
                    {obligation.state === 'Pending' && roleCanWrite(role) && (
                      <div className="row-actions" style={{ padding: '0 16px 12px' }}>
                        <button
                          type="button"
                          className="btn-inline secondary"
                          disabled={busy}
                          onClick={() => {
                            setDetailId(obligation.id)
                            void retryById(obligation.id)
                          }}
                        >
                          {busy ? 'Retrying…' : 'Try again'}
                        </button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )
          }
        </LiveView>
      )}

      {detailId !== null && (
        <LiveView
          live={detailLive}
          what="this amount"
          emptyTitle="Nothing opened"
          emptyBody="Open an amount above to see its details and actions."
        >
          {(detail) => (
            <section aria-label="Amount owed detail">
              <article className="card">
                <p className="lbl">Amount owed</p>
                <p className="receipt-headline">{formatMoney(detail.amountBaseUnits, detail.asset)}</p>
                <p>
                  <StatusChip word={OBLIGATION_STATUS_TEXT[detail.state]} />
                </p>
                <dl className="kv">
                  <dt>Sale</dt>
                  <dd>
                    <a href="#/retailer/receipts" onClick={() => pointers.setSaleId(detail.saleId)}>
                      View sale receipt
                    </a>
                  </dd>
                  <dt>Due</dt>
                  <dd>
                    {dueWords(detail.dueAt)} · {shortDateTime(detail.dueAt)}
                  </dd>
                  {termsLive.data && (
                    <>
                      <dt>Terms applied</dt>
                      <dd>
                        {termsLive.data.terms.supplierShareBps / 100}% of each sale ·{' '}
                        {CADENCE_TEXT[termsLive.data.terms.cadence]} · Funds to always keep{' '}
                        {formatMoney(termsLive.data.terms.floatProtectionBaseUnits, detail.asset)}
                      </dd>
                    </>
                  )}
                  {obligationReasonWords(detail) !== null && (
                    <>
                      <dt>Why this share</dt>
                      <dd>{obligationReasonWords(detail)}</dd>
                    </>
                  )}
                  {detail.pendingReason && (
                    <>
                      <dt>Why it is waiting</dt>
                      <dd>{detail.pendingReason}</dd>
                    </>
                  )}
                  {(() => {
                    const reason = disputeReasonFromHistory(detail.history)
                    return detail.state === 'Disputed' && reason !== null ? (
                      <>
                        <dt>Why it is under review</dt>
                        <dd>{reason}</dd>
                      </>
                    ) : null
                  })()}
                  {detail.reversalReason && (
                    <>
                      <dt>Why it was reversed</dt>
                      <dd>{detail.reversalReason}</dd>
                    </>
                  )}
                </dl>
              </article>
              {detail.state === 'Disputed' && (
                <p className="hint">
                  Settlement on this entry is paused while it is under review. To resolve it, propose a
                  correction below. It applies only when the other side confirms it. The original entry stays
                  readable.
                </p>
              )}
              {/* The proposal waiting on the other side, read from
                  the record itself: it stays visible across
                  sessions until it is confirmed, superseded, or
                  expires, and an expired one reads as nothing and
                  no longer blocks a new proposal. */}
              {(() => {
                const pending = detail.pendingProposal ?? proposal
                return pending ? (
                <div className="card">
                  <h3>Correction waiting for confirmation</h3>
                  <dl className="kv">
                    <dt>New amount</dt>
                    <dd>{formatMoney(pending.newAmountBaseUnits, detail.asset)}</dd>
                    <dt>Reason</dt>
                    <dd>{pending.reason}</dd>
                    <dt>Supplier confirmed</dt>
                    <dd>{pending.supplierConfirmed ? 'Yes' : 'Not yet'}</dd>
                    <dt>Shop confirmed</dt>
                    <dd>{pending.retailerConfirmed ? 'Yes' : 'Not yet'}</dd>
                    <dt>Expires</dt>
                    <dd>{shortDateTime(pending.expiresAt)}</dd>
                  </dl>
                  <p className="hint">
                    This proposal stays on the record until the other side answers it. It is still here if
                    you come back later.
                  </p>
                  {roleCanWrite(role) && (
                    <button type="button" disabled={busy} onClick={() => void confirmProposal()}>
                      {busy ? 'Confirming…' : 'Confirm this correction'}
                    </button>
                  )}
                </div>
                ) : null
              })()}
              {roleCanWrite(role) ? (
                <>
                  <div className="row">
                    {(detail.state === 'Pending' || detail.state === 'Due') && (
                      <button type="button" className="secondary" disabled={busy} onClick={() => void retry()}>
                        {busy ? 'Trying again…' : 'Try settling again'}
                      </button>
                    )}
                  </div>
                  {(detail.state === 'Pending' || detail.state === 'Due') && (
                    <p className="hint">Trying again checks the payment first, so it never pays twice.</p>
                  )}
                </>
              ) : (
                <p className="hint">You are viewing only. Trying again, flagging, and corrections are for the shop.</p>
              )}
              {roleCanWrite(role) &&
                (detail.state === 'Due' ||
                  detail.state === 'Pending' ||
                  detail.state === 'Disputed' ||
                  detail.state === 'Settled' ||
                  detail.state === 'Reversed') && (
                  <>
                    <div className="row">
                      <button
                        type="button"
                        className="secondary"
                        aria-expanded={somethingWrongOpen}
                        onClick={() => setSomethingWrongOpen((open) => !open)}
                      >
                        Something wrong?
                      </button>
                    </div>
                    {somethingWrongOpen && (
                      <>
                        {detail.state !== 'Disputed' && (
                  <form
                    onSubmit={(event) => {
                      event.preventDefault()
                      if (!reason.trim()) {
                        setError('Write what is wrong.')
                        return
                      }
                      void act(
                        () => client.disputeObligation(detail.id, reason.trim(), detail.version),
                        'Flagged for review. Settlement on this amount is paused.',
                      )
                    }}
                  >
                    <div className="field">
                      <label htmlFor="dispute-reason">What is wrong?</label>
                      <input
                        id="dispute-reason"
                        name="dispute-reason"
                        type="text"
                        autoComplete="off"
                        value={reason}
                        onChange={(event) => setReason(event.target.value)}
                      />
                      <p className="hint">Write what is wrong, in plain words.</p>
                    </div>
                    <button type="submit" disabled={busy}>
                      {busy ? 'Flagging…' : 'Flag this amount'}
                    </button>
                  </form>
                        )}
                        {detail.state !== 'Settled' && (
                  <form onSubmit={adjust}>
                    <div className="field-row">
                      <div className="field">
                        <label htmlFor="adjust-amount">Corrected amount ({detail.asset.code})</label>
                        <div className="amount-field">
                          <input
                            id="adjust-amount"
                            name="adjust-amount"
                            type="number"
                            min="0"
                            step="0.01"
                            inputMode="decimal"
                            value={adjustAmount}
                            onChange={(event) => setAdjustAmount(event.target.value)}
                            required
                          />
                          <span className="amount-suffix" aria-hidden="true">{detail.asset.code}</span>
                        </div>
                      </div>
                      <div className="field">
                        <label htmlFor="adjust-reason">Reason for the correction</label>
                        <input
                          id="adjust-reason"
                          name="adjust-reason"
                          type="text"
                          autoComplete="off"
                          value={reason}
                          onChange={(event) => setReason(event.target.value)}
                          required
                        />
                      </div>
                    </div>
                    <p className="hint">
                      A correction applies only when the other side confirms it. The original entry stays readable.
                      Enter 0 when nothing is owed any more. Once confirmed, the original entry reads Adjusted
                      by agreement and the remainder reads Nothing owed.
                    </p>
                    <button type="submit" disabled={busy}>
                      {busy ? 'Proposing…' : 'Propose correction'}
                    </button>
                  </form>
                        )}
                      </>
                    )}
                  </>
                )}
            </section>
          )}
        </LiveView>
      )}
      {(retrying || retryOutcome !== null) && (
        <ProgressPopup
          title="Settling supplier share"
          stages={
            retryOutcome === 'done'
              ? [
                  { label: 'Checking the payment first', state: 'done' },
                  { label: 'Sending the supplier share', state: 'done' },
                  { label: 'Supplier confirms receipt', state: 'done' },
                ]
              : retryOutcome === 'failed'
                ? [
                    { label: 'Checking the payment first', state: 'failed', detail: retryFailure ?? 'The retry did not go through.' },
                    { label: 'Sending the supplier share', state: 'waiting' },
                    { label: 'Supplier confirms receipt', state: 'waiting' },
                  ]
                : [
                    { label: 'Checking the payment first', state: 'running' },
                    { label: 'Sending the supplier share', state: 'waiting' },
                    { label: 'Supplier confirms receipt', state: 'waiting' },
                  ]
          }
          failedAction={
            retryOutcome === 'failed'
              ? {
                  label: 'Close',
                  onClick: () => {
                    setRetryOutcome(null)
                    setRetryFailure(null)
                  },
                }
              : undefined
          }
        />
      )}

      <TestnetNote />
    </section>
  )
}
