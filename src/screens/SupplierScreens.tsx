import { useState } from 'react'
import { client } from '../api/client'
import type { ObligationView, RelationshipView } from '../api/client'
import { formatMoney } from '../api/money'
import { RVD_ASSET } from '../api/assets'
import { shortDateTime } from '../api/dates'
import { usePolling } from '../api/useLive'
import { pointers } from '../api/store'
import { showToast } from '../components/StateViews'
import { TestnetNote } from '../components/MoneyNotes'
import '../home1to1.css'
import { readSplitSnapshot, recordedSplitReason } from '../api/split'
import { OBLIGATION_STATUS_TEXT } from '../types'

// Supplier interface. A supplier account never records sales and
// holds no till: these screens read the shops it supplies, the
// shares that landed, and the credit standing of each shop. Every
// figure comes from the stored relationship balances and trust
// records, summed across the supplier's own relationships only.

interface SupplierBook {
  relationships: RelationshipView[]
  names: Record<string, string>
  settled: Array<{ obligation: ObligationView; relationship: RelationshipView }>
  shares: Array<{ obligation: ObligationView; relationship: RelationshipView }>
}

async function loadBook(withShares: boolean): Promise<SupplierBook> {
  const relationships = await client.listRelationships('supplier')
  const names: Record<string, string> = {}
  for (const relationship of relationships) {
    if (relationship.retailerName) names[relationship.id] = relationship.retailerName
  }
  let settled: SupplierBook['settled'] = []
  let shares: SupplierBook['shares'] = []
  if (withShares) {
    const perShop = await Promise.all(
      relationships.map(async (relationship) => {
        const obligations = await client.listObligations(relationship.id)
        return obligations.map((obligation) => ({ obligation, relationship }))
      }),
    )
    shares = perShop
      .flat()
      .filter(({ obligation }) =>
        ['Settled', 'Due', 'Pending', 'Waived'].includes(obligation.state),
      )
      .sort((a, b) => new Date(b.obligation.createdAt).getTime() - new Date(a.obligation.createdAt).getTime())
    settled = shares.filter(({ obligation }) => obligation.state === 'Settled')
  }
  return { relationships, names, settled, shares }
}

function sum(values: string[]): string {
  return values.reduce((total, value) => total + BigInt(value), 0n).toString()
}

function money(baseUnits: string): string {
  return formatMoney(baseUnits, RVD_ASSET)
}

function shopName(book: SupplierBook, relationship: RelationshipView): string {
  return book.names[relationship.id] ?? 'Your shop'
}

function trustWords(relationship: RelationshipView): string {
  switch (relationship.trust.state) {
    case 'on_track':
      return 'On track'
    case 'no_sales_warning':
      return 'Check in'
    case 'cash_share_due':
      return 'Cash share due'
    case 'advance_paused':
      return 'Next advance paused'
    default:
      return 'Terms pending'
  }
}

function totals(book: SupplierBook) {
  const rows = book.relationships
  return {
    shops: rows.length,
    advancesOut: sum(rows.map((row) => row.balances.totalAdvancesConfirmed)),
    sharesReceived: sum(rows.map((row) => row.balances.totalSettled)),
    sharesDue: sum(rows.map((row) => row.balances.outstandingObligations)),
    owed: sum(rows.map((row) => row.balances.advanceBalanceRemaining)),
    cashDue: sum(rows.map((row) => row.trust.cashShareDueBaseUnits)),
    atRisk: rows.filter(
      (row) => row.trust.state === 'no_sales_warning' || row.trust.state === 'advance_paused',
    ).length,
  }
}

function Loading() {
  return (
    <div className="hm-grid hm-cols2" aria-label="Loading">
      {[1, 2, 3, 4].map((item) => (
        <div className="hm-skel" key={item} aria-hidden="true">
          <i style={{ width: '42%' }} />
          <i style={{ width: '78%' }} />
          <i style={{ width: '60%', marginBottom: 0 }} />
        </div>
      ))}
      <p className="hm-loading-note">Loading your shops…</p>
    </div>
  )
}

function ErrorBox({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="hm-errorbox" role="alert">
      <div className="hm-art" aria-hidden="true">!</div>
      <h3>We could not load this page</h3>
      <p>{message} Nothing was changed.</p>
      <button type="button" className="hm-btn hm-lime" onClick={onRetry}>
        Try again
      </button>
    </div>
  )
}

function EmptyBook() {
  return (
    <div className="hm-empty">
      <h3>No shops yet</h3>
      <p>
        Invite your first shop. Set the share, repayment rhythm and intended first advance, generate one code
        and link, and send either to the shop owner.
      </p>
      <a className="hm-btn hm-lime" href="#/supplier/invite">
        Invite a shop
      </a>
    </div>
  )
}

function SupplierPill() {
  return (
    <span
      className="tag active"
      style={{ background: '#ede9fe', color: '#6d28d9', border: '1px solid #ddd6fe' }}
    >
      SUPPLIER
    </span>
  )
}

function StatCard({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <article className="hm-card">
      <div className="lbl">{label}</div>
      <h3 style={{ fontSize: 28, margin: '6px 0' }}>{value}</h3>
      <p style={{ color: '#6b7280', margin: 0 }}>{note}</p>
    </article>
  )
}

export function SupplierHome() {
  const live = usePolling<SupplierBook>(() => loadBook(true), true, 5000, [])
  const book = live.data
  return (
    <section aria-label="Supplier home" className="hm">
      <div className="hm-card account-role-banner">
        <div>
          <SupplierPill />
          <h3>Shops you supply</h3>
          <p>Advance stock, watch shares arrive sale by sale, pause the next advance if a shop goes quiet.</p>
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {book !== null && book.relationships.length === 0 ? (
            <a className="hm-btn hm-lime" href="#/supplier/invite">
              Invite a shop first
            </a>
          ) : (
            <>
              <a className="hm-btn hm-lime" href="#/retailer/advances">
                Advance stock
              </a>
              <a className="hm-btn hm-soft" href="#/supplier/invite">
                {book !== null && book.relationships.length > 0 ? 'Invite another shop' : 'Invite a shop'}
              </a>
            </>
          )}
        </div>
      </div>
      {live.status === 'loading' && <Loading />}
      {live.status === 'error' && (
        <ErrorBox message="The connection dropped before your data arrived." onRetry={live.reload} />
      )}
      {book !== null && book.relationships.length === 0 && <EmptyBook />}
      {book !== null && book.relationships.length > 0 && (
        <div className="resp-two">
          {(() => {
            const total = totals(book)
            const repaidPct =
              BigInt(total.advancesOut) > 0n
                ? Math.min(100, Number((BigInt(total.sharesReceived) * 10000n) / BigInt(total.advancesOut)) / 100)
                : 0
            return (
              <>
                <article className="hm-card" style={{ background: '#101014', color: '#fff' }}>
                  <div className="lbl" style={{ color: '#c6f24e' }}>OWED TO YOU</div>
                  <h3 style={{ fontSize: 44, margin: '8px 0' }}>{money(total.owed)}</h3>
                  <p style={{ color: '#b9b9c4' }}>
                    From {money(total.advancesOut)} advanced. Each recorded sale sends your share back inside
                    the payment until a shop clears.
                  </p>
                  <div className="splitbar" aria-hidden="true">
                    <div className="s-sup" style={{ width: `${repaidPct}%` }} />
                    <div className="s-ret" style={{ width: `${100 - repaidPct}%` }} />
                  </div>
                  <div className="hm-kv-wrap">
                    <div className="hm-kv">
                      <span>Shops you supply</span>
                      <b>{total.shops}</b>
                    </div>
                    <div className="hm-kv">
                      <span>Received so far</span>
                      <b>{money(total.sharesReceived)}</b>
                    </div>
                    <div className="hm-kv">
                      <span>Shops to check on</span>
                      <b>{total.atRisk}</b>
                    </div>
                    <div className="hm-kv">
                      <span>Cash share due</span>
                      <b>{money(total.cashDue)}</b>
                    </div>
                  </div>
                  <p style={{ color: '#b9b9c4' }}>
                    Cash share due is your share from cash sales recorded outside the split.
                  </p>
                </article>
              </>
            )
          })()}
          {book.settled.length > 0 && (
            <article className="hm-card">
              <h3>Latest shares in</h3>
              {book.settled.slice(0, 3).map(({ obligation, relationship }) => (
                <div className="hm-kv" key={obligation.id}>
                  <span>
                    {money(obligation.amountBaseUnits)} share · {shopName(book, relationship)} ·{' '}
                    {shortDateTime(obligation.createdAt)}
                  </span>
                  <b>Settled</b>
                </div>
              ))}
              <a className="hm-btn hm-soft" href="#/supplier/shares">
                All shares
              </a>
            </article>
          )}
        </div>
      )}
      <TestnetNote />
    </section>
  )
}

export function SupplierShops() {
  const live = usePolling<SupplierBook>(() => loadBook(false), true, 5000, [])
  const book = live.data
  const [busy, setBusy] = useState<string | null>(null)

  async function togglePause(relationship: RelationshipView) {
    setBusy(relationship.id)
    try {
      if (relationship.trust.state === 'advance_paused') {
        await client.resumeAdvances(relationship.id)
        showToast('Next advance resumed. Till sales kept splitting while paused.')
      } else {
        await client.pauseAdvances(relationship.id)
        showToast('Next advance paused. Till sales still split and what is owed does not change.')
      }
      live.reload()
    } catch (error) {
      showToast('That did not go through. Nothing was changed.', true)
    } finally {
      setBusy(null)
    }
  }

  return (
    <section aria-label="Shops you supply" className="hm">
      <div className="hm-card account-role-banner">
        <div>
          <SupplierPill />
          <h3>Every shop you supply</h3>
          <p>What each shop owes you, and whether it is recording sales.</p>
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {book !== null && book.relationships.length === 0 ? (
            <a className="hm-btn hm-lime" href="#/supplier/invite">
              Invite a shop first
            </a>
          ) : (
            <>
              <a className="hm-btn hm-lime" href="#/retailer/advances">
                Advance stock
              </a>
              <a className="hm-btn hm-soft" href="#/supplier/invite">
                {book !== null && book.relationships.length > 0 ? 'Invite another shop' : 'Invite a shop'}
              </a>
            </>
          )}
        </div>
      </div>
      {live.status === 'loading' && <Loading />}
      {live.status === 'error' && (
        <ErrorBox message="The connection dropped before your data arrived." onRetry={live.reload} />
      )}
      {book !== null && book.relationships.length === 0 && <EmptyBook />}
      {book !== null && book.relationships.length > 0 && (
        <div className="hm-grid hm-cols2">
          {book.relationships.map((relationship) => (
            <article className="hm-card" key={relationship.id}>
              <div className="hm-rel-head">
                <div className="hm-grow">
                  <h3>{shopName(book, relationship)}</h3>
                  <p className="hm-rel-since">
                    {relationship.lastSaleAt
                      ? `Last recorded sale ${shortDateTime(relationship.lastSaleAt)}`
                      : 'No recorded sale yet'}
                  </p>
                </div>
                <span className="hm-tag">{trustWords(relationship)}</span>
              </div>
              <div className="hm-kv-wrap">
                <div className="hm-kv">
                  <span>Advance out</span>
                  <b>{money(relationship.balances.totalAdvancesConfirmed)}</b>
                </div>
                <div className="hm-kv">
                  <span>Owed to you</span>
                  <b>{money(relationship.balances.advanceBalanceRemaining)}</b>
                </div>
                <div className="hm-kv">
                  <span>Shares received</span>
                  <b>{money(relationship.balances.totalSettled)}</b>
                </div>
                <div className="hm-kv">
                  <span>Your share</span>
                  <b>{relationship.terms.supplierShareBps / 100}% of each sale</b>
                </div>
                <div className="hm-kv">
                  <span>Sales recorded</span>
                  <b>
                    {relationship.trust.recordedSales} ({relationship.trust.fiberSales} paid at the till,{' '}
                    {relationship.trust.cashSales} cash)
                  </b>
                </div>
              </div>
              {relationship.trust.state === 'no_sales_warning' && (
                <p role="status">
                  No recorded sale in {relationship.trust.daysSinceRecordedSale ?? relationship.trust.warningDays}{' '}
                  days. Rovlo cannot see cash sales, so this is a check-in, not proof. What is owed still stands.
                </p>
              )}
              <div className="hm-card-actions">
                <button
                  type="button"
                  className="hm-btn hm-soft"
                  onClick={() => {
                    pointers.setRelationshipId(relationship.id)
                    window.location.hash = '#/retailer/advances'
                  }}
                >
                  Advance stock
                </button>
                <button
                  type="button"
                  className="hm-btn hm-soft"
                  onClick={() => {
                    pointers.setRelationshipId(relationship.id)
                    window.location.hash = '#/supplier'
                  }}
                >
                  Shop detail
                </button>
                <button
                  type="button"
                  className="hm-btn hm-soft"
                  disabled={busy === relationship.id}
                  onClick={() => void togglePause(relationship)}
                >
                  {relationship.trust.state === 'advance_paused' ? 'Resume next advance' : 'Pause next advance'}
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
      <TestnetNote />
    </section>
  )
}

function shareReasonWords(obligation: ObligationView, relationship: RelationshipView): string {
  const snapshot = readSplitSnapshot(obligation)
  const reason = recordedSplitReason({
    amountBaseUnits: obligation.saleAmountBaseUnits ?? obligation.amountBaseUnits,
    supplierBaseUnits: obligation.amountBaseUnits,
    state: obligation.state,
    snapshot,
    currentFundsToKeepBaseUnits: relationship.terms.floatProtectionBaseUnits,
  })
  if (reason === 'protected') {
    const keepPart = snapshot.fundsToKeepBaseUnits ? ` (${money(snapshot.fundsToKeepBaseUnits)})` : ''
    return `Share ${money(obligation.amountBaseUnits)} · sale protected by Funds to always keep${keepPart} · debt did not fall`
  }
  if (reason === 'nodebt') {
    return snapshot.debtBeforeBaseUnits !== null && BigInt(snapshot.debtBeforeBaseUnits) > 0n
      ? `Share ${money(obligation.amountBaseUnits)} · earlier shares cover the advance left`
      : `Share ${money(obligation.amountBaseUnits)} · nothing owed, no advance balance was outstanding`
  }
  if (reason === 'none' && obligation.amountBaseUnits === '0') {
    return `Share ${money(obligation.amountBaseUnits)} · supplier share is 0 percent on these terms`
  }
  if (obligation.state === 'Due' || obligation.state === 'Pending') {
    return `${money(obligation.amountBaseUnits)} share Due · debt falls once it settles`
  }
  return `${money(obligation.amountBaseUnits)} share received`
}

export function SupplierShares() {
  const live = usePolling<SupplierBook>(() => loadBook(true), true, 5000, [])
  const book = live.data
  return (
    <section aria-label="Shares received" className="hm">
      {live.status === 'loading' && <Loading />}
      {live.status === 'error' && (
        <ErrorBox message="The connection dropped before your data arrived." onRetry={live.reload} />
      )}
      {book !== null && book.relationships.length === 0 && <EmptyBook />}
      {book !== null && book.relationships.length > 0 && (
        <>
          {(() => {
            const total = totals(book)
            return (
              <div className="hm-grid hm-cols2">
                <StatCard label="SETTLED" value={money(total.sharesReceived)} note="Confirmed on the receiving side" />
                <StatCard label="DUE" value={money(total.sharesDue)} note="Recorded, not settled yet" />
                <StatCard label="STILL OWED TO YOU" value={money(total.owed)} note="Debt stays counted in RVD" />
                <StatCard label="CASH SHARE DUE" value={money(total.cashDue)} note="From cash sales recorded outside the split" />
                <StatCard label="SHOPS SUPPLIED" value={String(total.shops)} note="Shops you supply" />
              </div>
            )
          })()}
          <article className="hm-card">
            <h3>Receiving your shares</h3>
            <p>
              Shares land as sales split, confirmed on the receiving side before they count as received. A
              protected sale shows share 0 with its reason, and a cash or slower rhythm share reads Due until it
              settles. CKB is for fees and is never converted from RVD.
            </p>
            <div className="hm-card-actions">
              <a className="hm-btn hm-lime" href="#/retailer/audit">
                See audit proof
              </a>
              <a className="hm-btn hm-soft" href="#/supplier/credit">
                Credit and trust
              </a>
            </div>
          </article>
          <article className="hm-card">
            <h3>Shares in, latest first</h3>
            {book.shares.length === 0 && (
              <p>No share recorded yet. The first recorded sale lands here, settled, Due, or protected.</p>
            )}
            {book.shares.map(({ obligation, relationship }) => (
              <div className="hm-kv" key={obligation.id}>
                <span>
                  {shareReasonWords(obligation, relationship)} · {shopName(book, relationship)} ·{' '}
                  {shortDateTime(obligation.createdAt)}
                </span>
                <b>
                  {shareReasonWords(obligation, relationship).includes('protected')
                    ? 'Protected'
                    : OBLIGATION_STATUS_TEXT[obligation.state]}
                </b>
              </div>
            ))}
          </article>
        </>
      )}
      <TestnetNote />
    </section>
  )
}

export function SupplierCredit() {
  const live = usePolling<SupplierBook>(() => loadBook(false), true, 5000, [])
  const book = live.data
  const [busy, setBusy] = useState<string | null>(null)

  async function togglePause(relationship: RelationshipView) {
    setBusy(relationship.id)
    try {
      if (relationship.trust.state === 'advance_paused') {
        await client.resumeAdvances(relationship.id)
        showToast('Next advance resumed.')
      } else {
        await client.pauseAdvances(relationship.id)
        showToast('Next advance paused. Sales keep splitting and what is owed does not change.')
      }
      live.reload()
    } catch (error) {
      showToast('That did not go through. Nothing was changed.', true)
    } finally {
      setBusy(null)
    }
  }

  return (
    <section aria-label="Credit and trust" className="hm">
      <div className="hm-card account-role-banner">
        <div>
          <SupplierPill />
          <h3>Trust is agreed terms, not watching</h3>
          <p>
            Stock under an advance sells through the shop till. A cash sale outside still owes your share. If a
            shop goes quiet, you may pause the next advance only: the till keeps working, sales keep splitting,
            and what is owed does not change. Rovlo cannot see cash it never touches, so a quiet shop is a
            check-in, never proof.
          </p>
        </div>
      </div>
      {live.status === 'loading' && <Loading />}
      {live.status === 'error' && (
        <ErrorBox message="The connection dropped before your data arrived." onRetry={live.reload} />
      )}
      {book !== null && book.relationships.length === 0 && <EmptyBook />}
      {book !== null && book.relationships.length > 0 && (
        <div className="hm-grid hm-cols2">
          {book.relationships.map((relationship) => {
            const cleared =
              BigInt(relationship.balances.totalAdvancesConfirmed) > 0n &&
              BigInt(relationship.balances.advanceBalanceRemaining) === 0n
            return (
              <article className="hm-card" key={relationship.id}>
                <div className="hm-rel-head">
                  <div className="hm-grow">
                    <h3>{shopName(book, relationship)}</h3>
                    <p className="hm-rel-since">
                      {relationship.trust.lastRecordedSaleAt
                        ? `Last recorded sale ${shortDateTime(relationship.trust.lastRecordedSaleAt)}`
                        : 'No recorded sale yet'}
                    </p>
                  </div>
                  <span className="hm-tag">{cleared ? 'Cleared' : trustWords(relationship)}</span>
                </div>
                <div className="hm-kv-wrap">
                  <div className="hm-kv">
                    <span>Sales recorded</span>
                    <b>
                      {relationship.trust.recordedSales} ({relationship.trust.fiberSales} paid at the till,{' '}
                      {relationship.trust.cashSales} cash)
                    </b>
                  </div>
                  <div className="hm-kv">
                    <span>Owed to you</span>
                    <b>{money(relationship.balances.advanceBalanceRemaining)}</b>
                  </div>
                  <div className="hm-kv">
                    <span>Shares paid back</span>
                    <b>{money(relationship.trust.repaidBaseUnits)}</b>
                  </div>
                  <div className="hm-kv">
                    <span>Cash share due</span>
                    <b>{money(relationship.trust.cashShareDueBaseUnits)}</b>
                  </div>
                  <p>Cash share due is your share from cash sales recorded outside the split.</p>
                  <div className="hm-kv">
                    <span>Next advance</span>
                    <b>
                      {relationship.trust.state === 'advance_paused'
                        ? 'Paused by you'
                        : cleared
                          ? 'Ready, cleared in full'
                          : 'Open on agreed terms'}
                    </b>
                  </div>
                </div>
                {relationship.trust.resumeRequestedAt && relationship.trust.state === 'advance_paused' && (
                  <p role="status">
                    This shop asked to resume on {shortDateTime(relationship.trust.resumeRequestedAt)}.
                  </p>
                )}
                <div className="hm-card-actions">
                  <button
                    type="button"
                    className="hm-btn hm-soft"
                    onClick={() => {
                      pointers.setRelationshipId(relationship.id)
                      window.location.hash = '#/supplier'
                    }}
                  >
                    Credit history
                  </button>
                  <button
                    type="button"
                    className="hm-btn hm-soft"
                    disabled={busy === relationship.id}
                    onClick={() => void togglePause(relationship)}
                  >
                    {relationship.trust.state === 'advance_paused' ? 'Resume next advance' : 'Pause next advance'}
                  </button>
                </div>
              </article>
            )
          })}
        </div>
      )}
      <TestnetNote />
    </section>
  )
}
