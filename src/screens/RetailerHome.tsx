import { useEffect, useState } from 'react'
import { client } from '../api/client'
import type { AdvanceView, Asset, MerchantProfile, ObligationView, RelationshipView, SaleListItem } from '../api/client'
import { formatAmount, formatMoney } from '../api/money'
import { dueWords, shortDateTime } from '../api/dates'
import { useLive, usePolling } from '../api/useLive'
import { RelationshipPicker, useRelationshipPointer } from '../components/RelationshipPicker'
import { RequireSession } from '../components/AccountForm'
import { useSession } from '../api/session'
import { StatusChip } from '../components/StatusChip'
import { TestnetNote } from '../components/MoneyNotes'
import { BrandMark } from '../components/Brand'
import {
  GettingStarted,
  dismissGettingStarted,
  isGettingStartedDismissed,
} from '../components/GettingStarted'
import type { HelperStep } from '../components/GettingStarted'
import { getCachedReadiness, refreshReceivingReadiness } from '../api/lsp'
import type { ReceivingReadiness } from '../api/lsp'
import { RVD_ASSET } from '../api/assets'
import { pointers } from '../api/store'
import { ADVANCE_STATUS_TEXT, OBLIGATION_STATUS_TEXT, RELATIONSHIP_STATUS_TEXT, SALE_STATUS_TEXT, CADENCE_TEXT } from '../types'
import '../home1to1.css'
import { BalanceToggle } from '../components/BalancePay'
import { ShopInviteEntry } from './Invites'
import { readFundingCellCapacity } from '../api/chain'
import { CKB_ASSET } from '../api/assets'
import { exampleCapDebt, fiveUnitExample, readSplitSnapshot, recordedSplitReason, wholeUnitsBaseUnits } from '../api/split'
import { fiveExampleWords } from '../components/FundsKeep'

interface HomeData {
  relationship: RelationshipView
  obligations: ObligationView[]
  advances: AdvanceView[]
  sales: SaleListItem[]
  salePaid: boolean
}

async function loadHome(relationshipId: string): Promise<HomeData> {
  const [relationship, obligations, advances, sales] = await Promise.all([
    client.getRelationship(relationshipId),
    client.listObligations(relationshipId),
    client.listAdvances(relationshipId),
    client.listSales(relationshipId),
  ])
  let salePaid = false
  const saleId = pointers.getSaleId()
  if (saleId) {
    try {
      const sale = await client.getSale(saleId)
      salePaid = sale.status === 'Paid'
    } catch {
      salePaid = false
    }
  }
  return { relationship, obligations, advances, sales, salePaid }
}

// Icons copied from the approved design: inline SVG, stroke style.
const ICON_PATHS: Record<string, string> = {
  bolt: '<path d="M13 2L4.5 13.5H11L9.5 22 19 10h-6.5z"/>',
  users:
    '<circle cx="9" cy="8" r="3.5"/><path d="M3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5"/><path d="M16 5.2a3.5 3.5 0 0 1 0 6.3M18.5 14.9c1.7.8 2.5 2.4 2.5 5.1"/>',
  qr: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><path d="M14 14h3v3h-3zM20 14v.01M14 20v.01M17 20h3v-3"/>',
  shield: '<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/><path d="M9 12l2 2 4-4.5"/>',
  receipt: '<path d="M6 3h12v18l-2-1.6L14 21l-2-1.6L10 21l-2-1.6L6 21z"/><path d="M9 8h6M9 12h6"/>',
  arrow: '<path d="M4 12h15M13 5l7 7-7 7"/>',
  wallet:
    '<path d="M3 7a2 2 0 0 1 2-2h13a1 1 0 0 1 1 1v2"/><path d="M3 7v11a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1H6a3 3 0 0 1-3-3z"/><circle cx="16.5" cy="15" r="1.3" fill="currentColor"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.6M20 3v5h-5"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  split: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="12" r="3"/><path d="M8.5 7.5L15 11M8.5 16.5L15 13"/>',
}

function Icon({ name, size = 22 }: { name: string; size?: number }) {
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
      dangerouslySetInnerHTML={{ __html: ICON_PATHS[name] ?? '' }}
    />
  )
}

function shareWords(bps: number): string {
  const percent = bps / 100
  return Number.isInteger(percent) ? String(percent) : String(Math.round(percent * 100) / 100)
}

// An empty balance with no asset on record yet is just 0; a
// non-empty figure without an asset stays in base units, plainly.
function fmtAmt(amountBaseUnits: string, asset: Asset | null): string {
  if (asset !== null) return formatMoney(amountBaseUnits, asset)
  return amountBaseUnits === '0' ? '0' : formatAmount(amountBaseUnits, null)
}

// The relationship home opens on its own: an Active one first, then
// the newest, matching the picker's own choice.
function preferred(items: RelationshipView[]): RelationshipView | null {
  if (items.length === 0) return null
  const sorted = [...items].sort((a, b) => {
    const activeRank = (item: RelationshipView) => (item.status === 'Active' ? 0 : 1)
    if (activeRank(a) !== activeRank(b)) return activeRank(a) - activeRank(b)
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  })
  return sorted[0]
}

function LoadingGrid() {
  return (
    <div className="hm-grid hm-cols2" aria-label="Loading">
      {[1, 2, 3, 4].map((item) => (
        <div className="hm-skel" key={item} aria-hidden="true">
          <i style={{ width: '42%' }} />
          <i style={{ width: '78%' }} />
          <i style={{ width: '60%', marginBottom: 0 }} />
        </div>
      ))}
      <p className="hm-loading-note">Loading your shop…</p>
    </div>
  )
}

function ErrorBox({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="hm-errorbox" role="alert">
      <div className="hm-art" aria-hidden="true">!</div>
      <h3>We could not load this page</h3>
      <p>
        {message} Nothing was changed. Your balances and receipts are as they were.
      </p>
      <button type="button" className="hm-btn hm-lime" onClick={onRetry}>
        <Icon name="refresh" size={18} /> Try again
      </button>
    </div>
  )
}

export default function RetailerHome() {
  return (
    <RequireSession heading="Your shop, at a glance">
      <RetailerHomeBody />
    </RequireSession>
  )
}

function RetailerHomeBody() {
  const { merchant } = useSession()
  const [relationshipId, setRelationshipId] = useRelationshipPointer()
  const [readiness, setReadiness] = useState<ReceivingReadiness | null>(() => getCachedReadiness())
  const [helperDismissed, setHelperDismissed] = useState(() => isGettingStartedDismissed())
  // Poll while visible so a supplier recording an advance
  // appears on the shop home without a refresh, matching the
  // Advances screen sync.
  const live = usePolling<HomeData>(
    () => (relationshipId ? loadHome(relationshipId) : Promise.reject(new Error('No relationship opened yet.'))),
    true,
    4000,
    [relationshipId],
  )
  // The account's own relationships and tills, read from the
  // service: the home opens the right relationship itself, the
  // helper shows while there are none, and the till step reads the
  // account's tills, not the till pointer on this device, which
  // says nothing about the account.
  const relationshipsLive = usePolling<RelationshipView[]>(() => client.listRelationships(), true, 5000, [])
  const profileLive = useLive<MerchantProfile>(
    () => (merchant ? client.getMerchant(merchant.id) : Promise.reject(new Error('Sign in to see your account.'))),
    [merchant?.id],
  )
  const relationships = relationshipsLive.status === 'ready' ? (relationshipsLive.data ?? []) : null
  const tills = profileLive.data?.tills ?? null

  // Open the preferred relationship when none is open, and replace a
  // stored pointer that is not in this account's list. The picker
  // below only appears when there is a choice to make or an
  // invitation to accept, so this opening cannot wait for it.
  useEffect(() => {
    if (relationships === null) return
    if (relationshipId !== null && relationships.some((item) => item.id === relationshipId)) return
    const next = preferred(relationships)
    if (next !== null) setRelationshipId(next.id)
    else if (relationshipId !== null) setRelationshipId(null)
  }, [relationships, relationshipId, setRelationshipId])

  useEffect(() => {
    let liveCheck = true
    void refreshReceivingReadiness().then((next) => {
      if (liveCheck) setReadiness(next)
    })
    return () => {
      liveCheck = false
    }
  }, [])

  const tillId = pointers.getTillId()
  const saleId = pointers.getSaleId()
  // The till is set up when the account has a till on the service.
  // The device pointer is only the fallback while the profile is
  // still loading, so an account with a till never reads as
  // "not set up" here.
  const tillDone = tills !== null ? tills.length > 0 : tillId !== null
  const capacityLine =
    readiness?.state === 'ready'
      ? `You can receive up to ${formatMoney(readiness.capacityBaseUnits.toString(), RVD_ASSET)}`
      : ''
  function helperSteps(termsAgreed: boolean, salePaid: boolean): HelperStep[] {
    return [
      {
        id: 'till',
        title: 'Set up your till',
        body: 'Give your shop a till so customers see where they are paying.',
        done: tillDone,
        actionLabel: 'Set up your till',
        actionHref: '#/account',
      },
      {
        id: 'supplier',
        title: 'Enter your supplier invite code',
        body: 'Your supplier sends a code or join link. Paste it once, review their terms, and accept.',
        done: relationshipId !== null,
        actionLabel: 'Enter supplier invite code',
        actionHref: '#/retailer/relationships',
      },
      {
        id: 'terms',
        title: 'Agree your terms',
        body: 'Both sides confirm the supplier share and when repayment is due.',
        done: termsAgreed,
        actionLabel: 'Review your terms',
        actionHref: '#/retailer/relationships',
      },
      {
        id: 'sale',
        title: 'Make your first sale',
        body: 'Create a sale and show the customer the payment code.',
        done: saleId !== null,
        actionLabel: 'Make your first sale',
        actionHref: '#/retailer/sale',
      },
      {
        id: 'receive',
        title: 'Receive your first payment',
        body: 'Make one outgoing payment, for example your first supplier repayment, and receiving opens up.',
        done: salePaid,
        actionLabel: 'Open Receiving',
        actionHref: '#/retailer/receiving',
        capacityFigure: capacityLine,
      },
    ]
  }

  const selected =
    relationships !== null && relationshipId !== null
      ? (relationships.find((item) => item.id === relationshipId) ?? null)
      : null
  const showPicker =
    relationships !== null &&
    relationships.length > 0 &&
    (relationships.length > 1 || selected?.status === 'Invited')

  return (
    <section aria-label="Home" className="hm">
      <div className="hm-card account-role-banner">
        <div>
          <span className="tag active">Shop owner account</span>
          <h3>Your shop</h3>
          <p>Stock today, settle every sale. Your supplier share leaves inside each payment.</p>
        </div>
        <a className="hm-btn hm-soft" href="#/retailer/relationships">
          Enter supplier invite code
        </a>
      </div>

      {relationshipsLive.status === 'loading' && <LoadingGrid />}
      {relationshipsLive.status === 'error' && (
        <ErrorBox
          message="The connection dropped before your data arrived."
          onRetry={() => {
            relationshipsLive.reload()
            live.reload()
          }}
        />
      )}

      {relationships !== null && relationships.length === 0 && (
        <>
          <div className="hm-empty">
            <div className="hm-art" aria-hidden="true">
              <span>
                <BrandMark dark size={36} />
              </span>
            </div>
            <h3>Your shop is ready. Nothing here yet.</h3>
            <p>
              Your supplier sends an invite code or join link with their terms. Paste the code below, review
              every term, and accept or decline. Your home fills up from there.
            </p>
          </div>
          <div className="hm-stack">
            <ShopInviteEntry onAccepted={() => relationshipsLive.reload()} />
          </div>
          {!helperDismissed && (
            <div className="hm-stack">
              <GettingStarted
                steps={helperSteps(false, false)}
                onDismiss={() => {
                  dismissGettingStarted()
                  setHelperDismissed(true)
                }}
              />
            </div>
          )}
        </>
      )}

      {relationships !== null && relationships.length > 0 && relationshipId === null && <LoadingGrid />}

      {relationships !== null && relationships.length > 0 && relationshipId !== null && (
        <>
          {showPicker && <RelationshipPicker value={relationshipId} onChange={setRelationshipId} />}
          {live.status === 'loading' && live.data === null && <LoadingGrid />}
          {live.status === 'error' && (
            <ErrorBox
              message="The connection dropped before your data arrived."
              onRetry={live.reload}
            />
          )}
          {live.status === 'ready' && live.data !== null && live.data.relationship.id !== relationshipId && (
            <LoadingGrid />
          )}
          {live.status === 'ready' && live.data !== null && live.data.relationship.id === relationshipId && (
            <HomeContent
              data={live.data}
              onReload={live.reload}
              tills={tills}
              readiness={readiness}
              helper={
                !helperDismissed &&
                !helperSteps(
                  live.data.relationship.supplierConfirmed && live.data.relationship.retailerConfirmed,
                  live.data.salePaid,
                ).every((step) => step.done) ? (
                  <GettingStarted
                    steps={helperSteps(
                      live.data.relationship.supplierConfirmed && live.data.relationship.retailerConfirmed,
                      live.data.salePaid,
                    )}
                    onDismiss={() => {
                      dismissGettingStarted()
                      setHelperDismissed(true)
                    }}
                  />
                ) : null
              }
            />
          )}
        </>
      )}
      <TestnetNote />
    </section>
  )
}

function HomeContent({
  data,
  onReload,
  tills,
  readiness,
  helper,
}: {
  data: HomeData
  onReload: () => void
  tills: MerchantProfile['tills'] | null
  readiness: ReceivingReadiness | null
  helper: React.ReactNode
}) {
  const { relationship, obligations, advances, sales } = data
  const asset: Asset | null = advances[0]?.asset ?? obligations[0]?.asset ?? sales[0]?.asset ?? null
  const share = shareWords(relationship.terms.supplierShareBps)
  const advanceTotal = BigInt(relationship.balances.totalAdvancesConfirmed)
  const settledTotal = BigInt(relationship.balances.totalSettled)
  const repaidPct =
    advanceTotal > 0n ? Math.min(100, Number((settledTotal * 10000n) / advanceTotal) / 100) : 0
  const outstandingWords = fmtAmt(relationship.balances.advanceBalanceRemaining, asset)
  const outstandingFigure =
    asset !== null && outstandingWords.endsWith(` ${asset.code}`)
      ? outstandingWords.slice(0, -asset.code.length - 1)
      : outstandingWords
  const termsAgreed = relationship.supplierConfirmed && relationship.retailerConfirmed
  const pendingAdvances = advances.filter(
    (advance) => advance.status === 'Recorded' || advance.status === 'Disputed',
  )
  const [advanceBusyId, setAdvanceBusyId] = useState<string | null>(null)
  const [advanceMessage, setAdvanceMessage] = useState<string | null>(null)
  const [advanceError, setAdvanceError] = useState<string | null>(null)
  const [disputingAdvanceId, setDisputingAdvanceId] = useState<string | null>(null)
  const [disputeReason, setDisputeReason] = useState('')

  async function confirmPendingAdvance(id: string) {
    setAdvanceBusyId(id)
    setAdvanceError(null)
    setAdvanceMessage(null)
    try {
      await client.confirmAdvance(id)
      setAdvanceMessage('Stock confirmed. The advance now counts as debt on both sides.')
      onReload()
    } catch {
      setAdvanceError('That advance could not be confirmed. Nothing changed. Try again.')
    } finally {
      setAdvanceBusyId(null)
    }
  }

  async function disputePendingAdvance(id: string) {
    if (disputeReason.trim().length === 0) {
      setAdvanceError('Write the reason for the dispute first.')
      return
    }
    setAdvanceBusyId(id)
    setAdvanceError(null)
    setAdvanceMessage(null)
    try {
      await client.disputeAdvance(id, disputeReason.trim())
      setAdvanceMessage('Advance flagged. It stays visible with the reason until both sides agree a correction.')
      setDisputeReason('')
      setDisputingAdvanceId(null)
      onReload()
    } catch {
      setAdvanceError('That advance could not be flagged. Nothing changed. Try again.')
    } finally {
      setAdvanceBusyId(null)
    }
  }

  // The split card works the design's 5-unit example on this
  // relationship's real terms, in the relationship's real asset.
  // The supplier share rounds down and the remainder stays with
  // the shop, the same rule a real sale follows.
  const exampleAsset = asset ?? RVD_ASSET
  const exampleSplit = fiveUnitExample({
    fundsToKeepBaseUnits: relationship.terms.floatProtectionBaseUnits,
    supplierShareBps: relationship.terms.supplierShareBps,
    ...exampleCapDebt(relationship.balances, exampleAsset.decimals),
    decimals: exampleAsset.decimals,
  })
  const exampleSupplier = BigInt(exampleSplit.supplierBaseUnits)
  const exampleRetailer = BigInt(exampleSplit.keptBaseUnits)
  const exampleTotal = wholeUnitsBaseUnits(5, exampleAsset.decimals)

  const now = new Date()
  const needsAttention = obligations.filter(
    (item) => item.state === 'Due' || (item.state === 'Pending' && new Date(item.dueAt) < now),
  )
  const latestSales = [...sales]
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 3)
  const obligationBySale = new Map(obligations.map((item) => [item.saleId, item]))
  const tillLabel = (tillId: string) =>
    tills?.find((till) => till.id === tillId)?.label ?? 'Till'
  const readyChannels = readiness?.state === 'ready' ? readiness.channels.filter((channel) => channel.ready && !channel.closed) : []
  const rvdChannelBalance = readyChannels.reduce((sum, channel) => sum + channel.localBalance, 0n)
  const [ckbCapacity, setCkbCapacity] = useState<bigint | null>(null)
  const [ckbCapacityRead, setCkbCapacityRead] = useState(false)
  const readyKey = readyChannels.map((channel) => `${channel.channelId ?? ''}:${channel.localBalance}`).join('|')
  useEffect(() => {
    let live = true
    setCkbCapacityRead(false)
    if (readyChannels.length === 0) { setCkbCapacity(null); setCkbCapacityRead(true); return }
    void (async () => {
      let total = 0n
      for (const channel of readyChannels) {
        const outpoint = channel.raw?.channel_outpoint
        if (typeof outpoint !== 'string') { if (live) { setCkbCapacity(null); setCkbCapacityRead(true) } return }
        const capacity = await readFundingCellCapacity(outpoint)
        if (capacity === null) { if (live) { setCkbCapacity(null); setCkbCapacityRead(true) } return }
        total += capacity
      }
      if (live) { setCkbCapacity(total); setCkbCapacityRead(true) }
    })()
    return () => { live = false }
    // readyKey identifies the ready channel set.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readyKey])
  const balanceFiguresReady =
    readiness?.state === 'ready' && ckbCapacityRead && ckbCapacity !== null
  const rvdBalanceWords = formatMoney(rvdChannelBalance.toString(), RVD_ASSET)
  const ckbBalanceWords =
    ckbCapacity !== null ? formatMoney(ckbCapacity.toString(), CKB_ASSET) : ''

  return (
    <>
      {!termsAgreed && (
        <div className="hm-notice" style={{ marginTop: 0, marginBottom: 16 }}>
          <h3>
            {relationship.status === 'Invited'
              ? 'Invite waiting'
              : 'Terms waiting for both sides to confirm'}
          </h3>
          <p>
            This partnership is {RELATIONSHIP_STATUS_TEXT[relationship.status].toLowerCase()}. Both sides confirm
            the terms before it is used for sales or repayments.{' '}
            <a href="#/retailer/relationships">Review your terms</a>
          </p>
        </div>
      )}
      {pendingAdvances.length > 0 && (
        <div className="hm-notice" style={{ marginTop: 0, marginBottom: 16 }}>
          <h3>Stock waiting for your confirmation</h3>
          <p>
            Your supplier recorded this stock for your shop. No debt yet. Confirm only when the stock
            arrived, or flag it if it did not arrive or is wrong.
          </p>
          {advanceMessage && <p role="status">{advanceMessage}</p>}
          {advanceError && <p role="alert">{advanceError}</p>}
          <div className="hm-list" style={{ marginTop: 12 }}>
            {pendingAdvances.map((advance) => (
              <div key={advance.id} className="hm-row-card" style={{ cursor: 'default' }}>
                <span className="hm-avatar-dot hm-p">
                  <Icon name="receipt" />
                </span>
                <span className="hm-grow">
                  <span className="hm-title">
                    {advance.description} · {formatMoney(advance.amountBaseUnits, advance.asset)}
                  </span>
                  <span className="hm-meta">
                    {relationship.supplierName ?? 'Your supplier'} · {shortDateTime(advance.createdAt)}
                    {advance.dueAt ? ` · Due ${shortDateTime(advance.dueAt)}` : ''}
                    {advance.disputeReason ? ` · Flagged: ${advance.disputeReason}` : ''}
                    {' · No debt yet.'}
                  </span>
                  <span className="row-actions">
                    <button
                      type="button"
                      className="btn-inline"
                      disabled={advanceBusyId !== null}
                      onClick={() => void confirmPendingAdvance(advance.id)}
                    >
                      {advanceBusyId === advance.id ? 'Confirming…' : 'Confirm stock received'}
                    </button>
                    {advance.status === 'Recorded' && (
                      <button
                        type="button"
                        className="btn-inline destructive"
                        disabled={advanceBusyId !== null}
                        onClick={() =>
                          setDisputingAdvanceId(disputingAdvanceId === advance.id ? null : advance.id)
                        }
                      >
                        Dispute
                      </button>
                    )}
                    <a className="btn-inline" href="#/retailer/advances">
                      Open Advances
                    </a>
                  </span>
                  {disputingAdvanceId === advance.id && advance.status === 'Recorded' && (
                    <span className="row-actions">
                      <input
                        type="text"
                        autoComplete="off"
                        aria-label="Reason for the dispute"
                        value={disputeReason}
                        onChange={(event) => setDisputeReason(event.target.value)}
                      />
                      <button
                        type="button"
                        className="btn-inline destructive"
                        disabled={advanceBusyId !== null || disputeReason.trim().length === 0}
                        onClick={() => void disputePendingAdvance(advance.id)}
                      >
                        {advanceBusyId === advance.id ? 'Flagging…' : 'Flag this advance'}
                      </button>
                    </span>
                  )}
                </span>
                <StatusChip word={ADVANCE_STATUS_TEXT[advance.status]} />
              </div>
            ))}
          </div>
        </div>
      )}
      <div className="hm-home-grid">
        <div className="hm-grid">
          <div className="hm-balance-hero">
            <div className="hm-lab">Advance outstanding</div>
            <div className="hm-big">
              {outstandingFigure} {asset !== null && <small>{asset.code}</small>}
            </div>
            <p className="hm-sub">
              {advanceTotal > 0n
                ? `Owed to your supplier from a ${fmtAmt(relationship.balances.totalAdvancesConfirmed, asset)} advance. Sales over Funds to always keep send ${share}% back until it clears, and small sales stay with you in full.`
                : pendingAdvances.length > 0
                  ? `A recorded advance is waiting for your confirmation below. No debt yet. Sales over Funds to always keep send ${share}% to your supplier once stock is confirmed.`
                  : `No advance recorded yet. Sales over Funds to always keep send ${share}% to your supplier once stock moves. RVD is a trial unit with no cash value.`}
            </p>
            <div
              className="hm-progress"
              role="progressbar"
              aria-valuenow={Math.round(repaidPct)}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Share of the advance repaid"
            >
              <i style={{ width: `${repaidPct}%` }} />
            </div>
            <div className="hm-hero-stats">
              <div>
                <b>{fmtAmt(relationship.balances.totalSettled, asset)}</b>
                <span>repaid so far</span>
              </div>
              <div>
                <b>{share}%</b>
                <span>supplier share</span>
              </div>
              <div>
                <b>{CADENCE_TEXT[relationship.terms.cadence]}</b>
                <span>Repayment</span>
              </div>
            </div>
          </div>
          <div className="hm-quick">
            <a href="#/retailer/sale">
              <span className="hm-qicon">
                <Icon name="bolt" />
              </span>
              <span>
                Record a sale
                <small>
                  See the split before the code
                </small>
              </span>
            </a>
            <a href="#/retailer/relationships">
              <span className="hm-qicon hm-p">
                <Icon name="users" />
              </span>
              <span>
                Partners
                <small>Agree terms with a supplier</small>
              </span>
            </a>
            <a href="#/account">
              <span className="hm-qicon hm-p">
                <Icon name="qr" />
              </span>
              <span>
                New till
                <small>Get a QR for the counter</small>
              </span>
            </a>
            <a href="#/retailer/obligations">
              <span className="hm-qicon">
                <Icon name="shield" />
              </span>
              <span>
                What you owe
                <small>Amounts due and settled</small>
              </span>
            </a>
          </div>
          {balanceFiguresReady && (
            <BalanceToggle
              title="Shop balance"
              rvd={rvdBalanceWords}
              ckb={ckbBalanceWords}
              rvdNote="Balance you can send."
              ckbNote="For fees. Shown as CKB, never converted from RVD."
              debtNote={`Debt stays counted in RVD: ${fmtAmt(relationship.balances.advanceBalanceRemaining, asset)} outstanding.`}
            />
          )}
        </div>
        <div>
          <div className="hm-card">
            <div className="hm-split-head">
              <h3>How your next sale splits</h3>
              <span className="hm-tag hm-example">Example</span>
            </div>
            <div className="hm-split-amt">5 {exampleAsset.code}</div>
            <div className="hm-splitbar" aria-hidden="true">
              <div
                className="hm-s-sup"
                style={{
                  width: `${Number((exampleSupplier * 10000n) / BigInt(exampleTotal)) / 100}%`,
                }}
              />
              <div
                className="hm-s-ret"
                style={{
                  width: `${100 - Number((exampleSupplier * 10000n) / BigInt(exampleTotal)) / 100}%`,
                }}
              />
            </div>
            <div className="hm-split-legend">
              <span>
                <b>{formatMoney(exampleSupplier.toString(), exampleAsset)}</b>
                to your supplier
              </span>
              <span className="hm-r">
                <b>{formatMoney(exampleRetailer.toString(), exampleAsset)}</b>
                you keep
              </span>
            </div>
            <p className="hm-hint" style={{ marginTop: 12 }}>
              {fiveExampleWords(exampleSplit, exampleAsset)}. Funds to always keep is{' '}
              {formatMoney(relationship.terms.floatProtectionBaseUnits, exampleAsset)}, so sales of that amount
              or less are protected in full.
            </p>
          </div>
        </div>
      </div>

      {needsAttention.length > 0 && (
        <div className="hm-notice">
          <h3>Needs attention</h3>
          <div className="hm-list" style={{ marginTop: 12 }}>
            {needsAttention.map((item) => (
              <a
                key={item.id}
                className="hm-row-card"
                href="#/retailer/obligations"
                onClick={() => pointers.setObligationId(item.id)}
                aria-label={`Amount due, ${formatMoney(item.amountBaseUnits, item.asset)}, ${OBLIGATION_STATUS_TEXT[item.state]}, ${dueWords(item.dueAt)}. Double tap to open.`}
              >
                <span className="hm-avatar-dot hm-p">
                  <Icon name="receipt" />
                </span>
                <span className="hm-grow">
                  <span className="hm-title">
                    {formatMoney(item.amountBaseUnits, item.asset)} · {dueWords(item.dueAt)}
                  </span>
                  <span className="hm-meta">
                    Repayment under your agreed terms.
                  </span>
                </span>
                <StatusChip word={OBLIGATION_STATUS_TEXT[item.state]} />
              </a>
            ))}
          </div>
        </div>
      )}

      <div className="hm-sec-row">
        <h2>Latest sales</h2>
        <a href="#/retailer/receipts">All sales</a>
      </div>
      {latestSales.length === 0 ? (
        <div className="hm-empty">
          <div className="hm-art" aria-hidden="true">
            <span>
              <BrandMark dark size={36} />
            </span>
          </div>
          <h3>No sales yet</h3>
          <p>
            When a customer pays your till code, the sale and its supplier share appear here. Nothing is owed
            until stock moves.
          </p>
        </div>
      ) : (
        <div className="hm-list">
          {latestSales.map((sale) => {
            const obligation = obligationBySale.get(sale.id)
            const settled = obligation?.state === 'Settled'
            const tagWord = obligation
              ? OBLIGATION_STATUS_TEXT[obligation.state]
              : SALE_STATUS_TEXT[sale.status]
            const kept =
              obligation !== undefined
                ? (BigInt(sale.amountBaseUnits) - BigInt(obligation.amountBaseUnits)).toString()
                : null
            return (
              <a
                key={sale.id}
                className="hm-row-card"
                href="#/retailer/receipts"
                onClick={() => pointers.setSaleId(sale.id)}
                aria-label={`${formatMoney(sale.amountBaseUnits, sale.asset)} sale, ${tagWord}. Double tap to open receipts.`}
              >
                <span className={`hm-avatar-dot ${settled ? 'hm-l' : 'hm-p'}`}>
                  <Icon name="receipt" />
                </span>
                <span className="hm-grow">
                  <span className="hm-title">
                    {formatMoney(sale.amountBaseUnits, sale.asset)} sale · {tillLabel(sale.tillId)}
                  </span>
                  <span className="hm-meta">
                    {shortDateTime(sale.createdAt)}
                    <br />
                    {obligation !== undefined && kept !== null
                      ? recordedSplitReason({
                            amountBaseUnits: sale.amountBaseUnits,
                            supplierBaseUnits: obligation.amountBaseUnits,
                            state: obligation.state,
                            snapshot: readSplitSnapshot(obligation),
                            currentFundsToKeepBaseUnits: relationship.terms.floatProtectionBaseUnits,
                          }) === 'protected'
                        ? `Supplier share ${formatMoney(obligation.amountBaseUnits, obligation.asset)} · You kept ${formatMoney(kept, sale.asset)} · Protected by Funds to always keep`
                        : `Supplier ${formatMoney(obligation.amountBaseUnits, obligation.asset)} · You kept ${formatMoney(kept, sale.asset)}`
                      : (sale.description ?? SALE_STATUS_TEXT[sale.status])}
                  </span>
                </span>
                <span className={`hm-tag ${settled ? 'hm-settled' : 'hm-waiting'}`}>{tagWord}</span>
              </a>
            )
          })}
        </div>
      )}
      {helper !== null && <div className="hm-stack">{helper}</div>}
    </>
  )
}
