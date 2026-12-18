import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { client, ServiceError, TRUST_TERMS } from '../api/client'
import type {
  AdvanceView,
  Asset,
  ObligationView,
  RelationshipView,
  SaleListItem,
  TermsProposalView,
} from '../api/client'
import { defaultAsset } from '../api/assets'
import { formatAmount, formatMoney } from '../api/money'
import { shortDateTime } from '../api/dates'
import { useLive, usePolling } from '../api/useLive'
import { useRelationshipPointer } from '../components/RelationshipPicker'
import { RequireSession } from '../components/AccountForm'
import { useSession } from '../api/session'
import { canActAs, requiredRoleCopy, roleCanChangeTerms, roleCanWrite, useProfileRoles, useRole } from '../api/roles'
import type { ScreenRole } from '../api/roles'
import {
  CADENCE_TEXT,
  ADVANCE_STATUS_TEXT,
  OBLIGATION_STATUS_TEXT,
  RELATIONSHIP_STATUS_TEXT,
  SALE_STATUS_TEXT,
} from '../types'
import type { RepaymentCadence, Terms } from '../types'
import { pointers } from '../api/store'
import { StatusChip } from '../components/StatusChip'
import { ConfirmSheet, SheetBackButton } from '../components/ConfirmSheet'
import { TestnetNote } from '../components/MoneyNotes'
import { BrandMark } from '../components/Brand'
import { ShopInviteEntry, TRUST_CLAUSES } from './Invites'
import {
  baseUnitsToField,
  checkFundsToKeep,
  DEFAULT_FUNDS_TO_KEEP,
  fiveUnitExample,
  normalizeTermsProposalState,
  readTermsProposals,
  termsProposalExpired,
  termsProposalExpiresAt,
  termsProposalStateWords,
  exampleCapDebt,
  retryRefusalWords,
  wholeUnitsBaseUnits,
} from '../api/split'
import type { TermsProposalState } from '../api/split'
import { fiveExampleWords, KeepExampleBox } from '../components/FundsKeep'
import '../home1to1.css'

const CADENCE_VALUES = Object.keys(CADENCE_TEXT) as RepaymentCadence[]

// Icons copied from the approved design: inline SVG, stroke style.
const ICON_PATHS: Record<string, string> = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  dots: '<circle cx="12" cy="5" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="19" r="1.6" fill="currentColor"/>',
  receipt: '<path d="M6 3h12v18l-2-1.6L14 21l-2-1.6L10 21l-2-1.6L6 21z"/><path d="M9 8h6M9 12h6"/>',
  bolt: '<path d="M13 2L4.5 13.5H11L9.5 22 19 10h-6.5z"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.6M20 3v5h-5"/>',
  inbox:
    '<path d="M4 13l2.5-8h11L20 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"/><path d="M4 13h5l1.5 2.5h3L15 13h5"/>',
  check: '<path d="M4.5 12.5l5 5L19.5 7"/>',
}

function Icon({ name, size = 22, width = 1.9 }: { name: string; size?: number; width?: number }) {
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

function startedWords(iso: string): string {
  const date = new Date(iso)
  return `started ${date.getDate()} ${date.toLocaleString('en-GB', { month: 'short' })}`
}

function tagClass(status: RelationshipView['status']): string {
  if (status === 'Active') return 'hm-active'
  if (status === 'Paused' || status === 'Closed') return 'hm-paused'
  return 'hm-waiting'
}

// The other side, by name where the record carries one.
function counterparty(
  relationship: RelationshipView,
  merchantId: string | undefined,
): { title: string; letter: string } {
  if (merchantId !== undefined && merchantId === relationship.retailerId) {
    const title = relationship.supplierName ?? 'Your supplier'
    return { title, letter: title.trim().charAt(0).toUpperCase() || 'S' }
  }
  if (merchantId !== undefined && merchantId === relationship.supplierId) {
    const title = relationship.retailerName ?? 'Your shop'
    return { title, letter: title.trim().charAt(0).toUpperCase() || 'S' }
  }
  const title = relationship.supplierName ?? relationship.retailerName ?? 'Your partner'
  return { title, letter: title.trim().charAt(0).toUpperCase() || 'P' }
}

function TermsForm({
  initial,
  advanceBaseUnits,
  onSubmit,
  busy,
  submitLabel,
}: {
  initial: Terms
  advanceBaseUnits: string
  onSubmit: (terms: Terms) => Promise<void>
  busy: boolean
  submitLabel: string
}) {
  const asset = defaultAsset()
  const [cadence, setCadence] = useState<RepaymentCadence>(initial.cadence)
  const [sharePercent, setSharePercent] = useState(String(initial.supplierShareBps / 100))
  // The proposed figure starts at 2 when the current figure is
  // over it, so a partnership trading on 10 proposes 10 to 2 in
  // one reading. A current figure at or under 2 stays as it is.
  // Either way the field carries a number to edit, never an
  // empty field with a silent meaning.
  const [floatAmount, setFloatAmount] = useState(() =>
    BigInt(initial.floatProtectionBaseUnits) > BigInt(wholeUnitsBaseUnits(2, asset.decimals))
      ? DEFAULT_FUNDS_TO_KEEP
      : baseUnitsToField(initial.floatProtectionBaseUnits, asset.decimals),
  )
  const [graceDays, setGraceDays] = useState(String(initial.graceDays))
  const [disputeWindowHours, setDisputeWindowHours] = useState(String(initial.disputeWindowHours))
  const [error, setError] = useState<string | null>(null)
  const shareBpsNow = Math.round(Math.max(0, Math.min(100, Number(sharePercent) || 0)) * 100)
  const exampleAdvance =
    BigInt(advanceBaseUnits) > 0n ? advanceBaseUnits : wholeUnitsBaseUnits(100, asset.decimals)
  const keepNow = checkFundsToKeep(floatAmount, asset, advanceBaseUnits, (baseUnits) =>
    formatMoney(baseUnits, asset),
  )
  const currentKeepWords = formatMoney(initial.floatProtectionBaseUnits, asset)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError(null)
    const share = Number(sharePercent)
    if (!Number.isFinite(share) || share < 0 || share > 100) {
      setError('Enter a supplier share between 0 and 100 percent.')
      return
    }
    if (!keepNow.ok) {
      setError(keepNow.error)
      return
    }
    const grace = Number(graceDays)
    const dispute = Number(disputeWindowHours)
    if (!Number.isInteger(grace) || grace < 0) {
      setError('Extra days after the due date is a whole number of days, 0 or more.')
      return
    }
    if (!Number.isInteger(dispute) || dispute < 0) {
      setError('Hours to raise a problem is a whole number of hours, 0 or more.')
      return
    }
    try {
      await onSubmit({
        cadence,
        supplierShareBps: Math.round(share * 100),
        floatProtectionBaseUnits: keepNow.baseUnits,
        graceDays: grace,
        disputeWindowHours: dispute,
      })
    } catch {
      setError('Your proposal could not be sent. Check your connection and try again. Nothing has changed yet.')
    }
  }

  return (
    <form onSubmit={submit} noValidate>
      <div className="field">
        <label htmlFor="terms-float">Funds to always keep ({asset.code})</label>
        <div className="amount-field">
          <input
            id="terms-float"
            name="terms-float"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            aria-describedby="terms-float-help"
            aria-invalid={!keepNow.ok}
            value={floatAmount}
            onChange={(event) => setFloatAmount(event.target.value)}
          />
          <span className="amount-suffix" aria-hidden="true">{asset.code}</span>
        </div>
        <p className="hint" id="terms-float-help">
          Currently {currentKeepWords}. At {currentKeepWords}, every sale of {currentKeepWords} or less is
          protected in full and the debt does not fall. The figure below shows exactly what the proposed amount
          does.
        </p>
        <KeepExampleBox
          rawKeep={floatAmount}
          supplierShareBps={shareBpsNow}
          advanceBaseUnits={exampleAdvance}
          validationAdvanceBaseUnits={advanceBaseUnits}
          asset={asset}
        />
        <div className="hm-kv fk-changed" style={{ marginTop: 14 }}>
          <span>Funds to always keep</span>
          <b>
            {currentKeepWords} now, {keepNow.ok ? formatMoney(keepNow.baseUnits, asset) : 'not set'} proposed
          </b>
        </div>
        <p className="hint">
          The other side sees this same card, current to proposed with the 5 {asset.code} sale consequence, and
          confirms or declines from it.
        </p>
      </div>
      <div className="field-row">
        <div className="field">
          <label htmlFor="terms-share">Supplier share, percent of each sale</label>
          <input
            id="terms-share"
            name="terms-share"
            type="number"
            min="0"
            max="100"
            step="1"
            inputMode="decimal"
            value={sharePercent}
            onChange={(event) => setSharePercent(event.target.value)}
            required
          />
          <p className="hint">Currently {shareWords(initial.supplierShareBps)}%. Enter a number from 0 to 100.</p>
        </div>
        <div className="field">
          <label htmlFor="terms-cadence">How repayment works</label>
          <select id="terms-cadence" value={cadence} onChange={(event) => setCadence(event.target.value as RepaymentCadence)}>
            {CADENCE_VALUES.map((option) => (
              <option key={option} value={option}>
                {CADENCE_TEXT[option]}
              </option>
            ))}
          </select>
          <p className="hint">Repayment follows what both sides agreed.</p>
        </div>
      </div>
      <div className="field-row">
        <div className="field">
          <label htmlFor="terms-grace">Extra days after the due date</label>
          <input
            id="terms-grace"
            name="terms-grace"
            type="number"
            min="0"
            step="1"
            inputMode="numeric"
            value={graceDays}
            onChange={(event) => setGraceDays(event.target.value)}
            required
          />
        </div>
        <div className="field">
          <label htmlFor="terms-window">Hours to raise a problem</label>
          <input
            id="terms-window"
            name="terms-window"
            type="number"
            min="0"
            step="1"
            inputMode="numeric"
            value={disputeWindowHours}
            onChange={(event) => setDisputeWindowHours(event.target.value)}
            required
          />
        </div>
      </div>
      {error && (
        <p className="hm-banner hm-err" role="alert">
          {error}
        </p>
      )}
      <button type="submit" disabled={busy}>
        {busy ? 'Sending…' : submitLabel}
      </button>
    </form>
  )
}

interface RelationshipCard {
  relationship: RelationshipView
  asset: Asset | null
}

// Every relationship the account holds, for the card grid. Balances
// arrive without an asset attached, so each card's asset is read
// from its own advance records; a relationship with no records yet
// shows its empty balances plainly rather than a guessed asset.
async function loadCards(): Promise<RelationshipCard[]> {
  const relationships = await client.listRelationships()
  return Promise.all(
    relationships.map(async (relationship) => {
      let asset: Asset | null = null
      try {
        const advances = await client.listAdvances(relationship.id)
        asset = advances[0]?.asset ?? null
        if (asset === null) {
          const obligations = await client.listObligations(relationship.id)
          asset = obligations[0]?.asset ?? null
        }
      } catch {
        asset = null
      }
      return { relationship, asset }
    }),
  )
}

interface RelationshipData {
  relationship: RelationshipView
  advances: AdvanceView[]
  obligations: ObligationView[]
}

function loadRelationship(relationshipId: string): Promise<RelationshipData> {
  return Promise.all([
    client.getRelationship(relationshipId),
    client.listAdvances(relationshipId),
    client.listObligations(relationshipId),
  ]).then(([relationship, advances, obligations]) => ({ relationship, advances, obligations }))
}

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
      <p className="hm-loading-note">Loading your partners…</p>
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

function TrustPanel({
  card,
  merchantId,
  busy,
  run,
  onRecordSale,
}: {
  card: RelationshipCard
  merchantId: string | undefined
  busy: boolean
  run: (action: () => Promise<unknown>, done: string) => Promise<boolean>
  onRecordSale: (id: string) => void
}) {
  const [creditOpen, setCreditOpen] = useState(false)
  const { relationship, asset } = card
  const trust = relationship.trust
  if (!trust) return null
  const isSupplier = merchantId === relationship.supplierId
  const isRetailer = merchantId === relationship.retailerId
  const myAgreed = isSupplier ? trust.supplierAgreedAt : trust.retailerAgreedAt
  const outstanding = fmtAmt(relationship.balances.advanceBalanceRemaining, asset)
  const headings: Record<string, string> = {
    on_track: 'On track',
    no_sales_warning: `No Rovlo sale recorded in ${trust.daysSinceRecordedSale ?? trust.warningDays} days`,
    cash_share_due: 'Cash share due',
    advance_paused: 'Next advance paused',
    terms_pending: 'Stock terms to agree',
  }
  const bodies: Record<string, string> = {
    on_track: `Stock sells through Rovlo. ${outstanding} still owed. Clean history helps the next advance.`,
    no_sales_warning: `Check in, not proof. Rovlo cannot see a cash sale it never touches. ${outstanding} still owed, next advance at risk.`,
    cash_share_due: `${fmtAmt(trust.cashShareDueBaseUnits, asset)} supplier share is due from cash sales recorded outside the till split.`,
    advance_paused: `Supplier paused next stock${trust.advancePauseReason ? `: ${trust.advancePauseReason}` : ''}. Till still open, sales still split, ${outstanding} owed unchanged.`,
    terms_pending: trust.termsAgreed
      ? 'Both sides agreed the stock terms.'
      : 'Agree stock through Rovlo, cash share due, and supplier pause right.',
  }
  return (
    <div className={`hm-trust hm-trust-${trust.state}`}>
      <div className="hm-trust-head">
        <b>{headings[trust.state]}</b>
        <span>{trust.recordedSales} recorded sales</span>
      </div>
      <p>{bodies[trust.state]}</p>
      {trust.resumeRequestedAt && trust.state === 'advance_paused' && (
        <p className="hm-trust-note">Resume requested {shortDateTime(trust.resumeRequestedAt)}.</p>
      )}
      <div className="hm-card-actions">
        {!myAgreed && relationship.status !== 'Closed' && (
          <button type="button" className="hm-btn hm-lime hm-small" disabled={busy}
            onClick={() => void run(() => client.agreeTrustTerms(relationship.id), 'Stock terms agreed.')}>
            Agree stock terms
          </button>
        )}
        {isRetailer && relationship.status === 'Active' && (
          <button type="button" className="hm-btn hm-soft hm-small" onClick={() => onRecordSale(relationship.id)}>
            Record a cash sale
          </button>
        )}
        {trust.cashShareDueObligationId && (
          <button type="button" className="hm-btn hm-lime hm-small" disabled={busy}
            onClick={() => void run(() => client.retryObligation(trust.cashShareDueObligationId as string), 'Cash share payment sent. Receipt shows the result.')}>
            Pay {fmtAmt(trust.cashShareDueBaseUnits, asset)} share
          </button>
        )}
        {isSupplier && relationship.status === 'Active' && trust.state !== 'advance_paused' && (
          <button type="button" className="hm-btn hm-soft hm-small" disabled={busy}
            onClick={() => void run(() => client.pauseAdvances(relationship.id, 'No recorded sales check'), 'Next advance paused. Till sales still split.')}>
            Pause next advance
          </button>
        )}
        {isSupplier && trust.state === 'advance_paused' && (
          <button type="button" className="hm-btn hm-lime hm-small" disabled={busy}
            onClick={() => void run(() => client.resumeAdvances(relationship.id), 'Stock advances resumed.')}>
            Resume advances
          </button>
        )}
        {isRetailer && trust.state === 'advance_paused' && !trust.resumeRequestedAt && (
          <button type="button" className="hm-btn hm-soft hm-small" disabled={busy}
            onClick={() => void run(() => client.requestAdvanceResume(relationship.id), 'Resume requested from your supplier.')}>
            Ask to resume
          </button>
        )}
        <button type="button" className="hm-btn hm-soft hm-small" onClick={() => setCreditOpen(true)}>
          Credit history
        </button>
      </div>
      {creditOpen && (
        <div className="hm-overlay" role="dialog" aria-modal="true" aria-label="Credit history"
          onClick={(event) => { if (event.target === event.currentTarget) setCreditOpen(false) }}>
          <div className="hm-sheet">
            <div className="hm-grab" aria-hidden="true" />
            <div className="hm-sheet-head">
              <SheetBackButton onBack={() => setCreditOpen(false)} />
              <div style={{ flex: 1, minWidth: 0 }}><h2>Credit history</h2><p className="hm-sub">Read from recorded sales and settled shares only.</p></div>
              <button type="button" className="hm-xbtn" onClick={() => setCreditOpen(false)} aria-label="Close">×</button>
            </div>
            <div className="hm-kv-wrap">
              <div className="hm-kv"><span>Recorded sales</span><b>{trust.recordedSales}</b></div>
              <div className="hm-kv"><span>Paid at the till</span><b>{trust.fiberSales}</b></div>
              <div className="hm-kv"><span>Cash sales recorded</span><b>{trust.cashSales}</b></div>
              <div className="hm-kv"><span>Shares settled</span><b>{trust.settledShares}</b></div>
              <div className="hm-kv"><span>Repaid so far</span><b>{fmtAmt(trust.repaidBaseUnits, asset)}</b></div>
              <div className="hm-kv"><span>Cash shares paid</span><b>{fmtAmt(trust.cashSharePaidBaseUnits, asset)}</b></div>
              <div className="hm-kv"><span>Cash share due</span><b>{fmtAmt(trust.cashShareDueBaseUnits, asset)}</b></div>
              {trust.lastRecordedSaleAt && (
                <div className="hm-kv"><span>Last recorded sale</span><b>{shortDateTime(trust.lastRecordedSaleAt)}</b></div>
              )}
            </div>
            <p className="hm-terms-note">
              Cash share due is the supplier share from cash sales recorded outside the split. Clean history
              helps larger, faster restock. The supplier decides the next advance.
            </p>
          </div>
        </div>
      )}
    </div>
  )
}

// The design's terms sheet: the agreed terms behind every split.
function TermsSheet({
  card,
  merchantId,
  onClose,
  onRecordSale,
}: {
  card: RelationshipCard
  merchantId: string | undefined
  onClose: () => void
  onRecordSale: (relationshipId: string) => void
}) {
  const { relationship, asset } = card
  const other = counterparty(relationship, merchantId)
  return (
    <div
      className="hm-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Partner terms"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="hm-sheet">
        <div className="hm-grab" aria-hidden="true" />
        <div className="hm-sheet-head">
          <SheetBackButton onBack={onClose} label="Back to Partners" />
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2>{other.title}</h2>
            <p className="hm-sub">The agreed terms behind every split.</p>
          </div>
          <button type="button" className="hm-xbtn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        <div className="hm-terms-card">
          <div className="hm-kv">
            <span>Advance</span>
            <b>{fmtAmt(relationship.balances.totalAdvancesConfirmed, asset)}</b>
          </div>
          <div className="hm-kv">
            <span>Outstanding</span>
            <b>{fmtAmt(relationship.balances.advanceBalanceRemaining, asset)}</b>
          </div>
          <div className="hm-kv">
            <span>Received back</span>
            <b>{fmtAmt(relationship.balances.totalSettled, asset)}</b>
          </div>
          <div className="hm-kv">
            <span>Supplier share</span>
            <b>{shareWords(relationship.terms.supplierShareBps)}% of each sale</b>
          </div>
          <div className="hm-kv">
            <span>Funds to always keep</span>
            <b>{fmtAmt(relationship.terms.floatProtectionBaseUnits, asset)}</b>
          </div>
          <div className="hm-kv">
            <span>Sales protected in full</span>
            <b>
              {BigInt(relationship.terms.floatProtectionBaseUnits) > 0n
                ? `Sales of ${fmtAmt(relationship.terms.floatProtectionBaseUnits, asset)} or less`
                : 'None. Every sale splits'}
            </b>
          </div>
          <div className="hm-kv">
            <span>On a 5 {(asset ?? defaultAsset()).code} sale</span>
            <b>
              {fiveExampleWords(
                fiveUnitExample({
                  fundsToKeepBaseUnits: relationship.terms.floatProtectionBaseUnits,
                  supplierShareBps: relationship.terms.supplierShareBps,
                  ...exampleCapDebt(relationship.balances, (asset ?? defaultAsset()).decimals),
                  decimals: (asset ?? defaultAsset()).decimals,
                }),
                asset ?? defaultAsset(),
              )}
            </b>
          </div>
          <div className="hm-kv">
            <span>Repayment</span>
            <b>{CADENCE_TEXT[relationship.terms.cadence]}</b>
          </div>
          <div className="hm-kv">
            <span>Status</span>
            <b>{RELATIONSHIP_STATUS_TEXT[relationship.status]}</b>
          </div>
          <div className="hm-kv">
            <span>Both sides confirmed</span>
            <b>{relationship.supplierConfirmed && relationship.retailerConfirmed ? 'Yes' : 'Not yet'}</b>
          </div>
        </div>
        <div className="hm-trust-clauses" aria-label="Stock terms">
          <b>Stock terms{relationship.trust?.termsAgreed ? ' · agreed by both sides' : ' · waiting for both sides'}</b>
          {TRUST_CLAUSES.map((clause) => <span key={clause}>{clause}</span>)}
          <span>No-sale check-in after {relationship.trust?.warningDays ?? 3} days. A warning is not proof.</span>
        </div>
        <p className="hm-terms-note">Changing a share or repayment needs both sides to agree again.</p>
        <div className="hm-actions">
          <button type="button" className="hm-btn hm-soft" onClick={onClose}>
            Close
          </button>
          {merchantId === relationship.retailerId && (
            <button
              type="button"
              className="hm-btn hm-lime"
              onClick={() => onRecordSale(relationship.id)}
            >
              Record a sale
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

export default function Relationships() {
  return (
    <RequireSession heading="Partners">
      <RelationshipsBody />
    </RequireSession>
  )
}

function RelationshipsBody() {
  const { merchant } = useSession()
  const [role] = useRole()
  const profileRoles = useProfileRoles()
  const [relationshipId, setRelationshipId] = useRelationshipPointer()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [proposal, setProposal] = useState<TermsProposalView | null>(null)
  const [replacedProposal, setReplacedProposal] = useState<TermsProposalView | null>(null)
  const [settledProposal, setSettledProposal] = useState<TermsProposalView | null>(null)
  const [confirming, setConfirming] = useState<'pause' | 'resume' | 'close' | null>(null)
  const [termsCard, setTermsCard] = useState<RelationshipCard | null>(null)
  const [menuId, setMenuId] = useState<string | null>(null)
  const [manageOpen, setManageOpen] = useState(false)
  // A close refusal names counts only, so the blocking records
  // are read from the record lists and named below, with a link to
  // each, the lists stay empty when the re-read fails, and the
  // counts still say what is open.
  const [closeBlockers, setCloseBlockers] = useState<{
    openObligations: number
    openAdvances: number
    openSales: number
    obligations: ObligationView[]
    advances: AdvanceView[]
    sales: SaleListItem[]
  } | null>(null)
  const cardsLive = usePolling<RelationshipCard[]>(() => loadCards(), true, 5000, [])
  const cards = cardsLive.status === 'ready' ? (cardsLive.data ?? []) : null
  // The open partnership re-reads itself, so a proposal the
  // other side confirms, declines, or replaces lands here
  // without a refresh, and both sides read the same state.
  const live = usePolling<RelationshipData>(
    () => (relationshipId ? loadRelationship(relationshipId) : Promise.reject(new Error('No relationship opened yet.'))),
    relationshipId !== null,
    5000,
    [relationshipId],
  )

  // Open the preferred relationship for the manage panel when none
  // is open, and replace a stored pointer outside this account.
  useEffect(() => {
    if (cards === null) return
    const relationships = cards.map((card) => card.relationship)
    if (relationshipId !== null && relationships.some((item) => item.id === relationshipId)) return
    const next = preferred(relationships)
    if (next !== null) setRelationshipId(next.id)
    else if (relationshipId !== null) setRelationshipId(null)
  }, [cards, relationshipId, setRelationshipId])

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setMenuId(null)
        setTermsCard(null)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  function reloadAll() {
    cardsLive.reload()
    live.reload()
  }

  async function run(action: () => Promise<unknown>, done: string): Promise<boolean> {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      await action()
      setMessage(done)
      reloadAll()
      return true
    } catch (caught: unknown) {
      const refusal =
        caught instanceof ServiceError
          ? retryRefusalWords(
              caught.detailsReason,
              typeof caught.details?.retryAt === 'string' ? caught.details.retryAt : null,
            )
          : null
      if (caught instanceof ServiceError && caught.requiredRole) {
        setError(requiredRoleCopy(caught.requiredRole) ?? 'That action is not for your side.')
      } else if (refusal !== null) {
        setError(refusal)
      } else {
        setError('That did not go through. Nothing was changed. Try again.')
      }
      return false
    } finally {
      setBusy(false)
      setConfirming(null)
    }
  }

  // Closing ends a relationship for good. A refusal while anything
  // is open names the open counts, and the blocking records are
  // then read fresh from the record lists and named with a link to
  // each, so the screen says exactly what still needs settling and
  // where it sits. The predicates match the service's own close
  // check: obligations Due, Pending, or Disputed; advances
  // Recorded or Disputed; sales waiting for payment or expired,
  // an expired sale counts as open until it is cancelled or a
  // fresh payment request is issued for it.
  async function close() {
    if (!relationshipId) return
    setBusy(true)
    setError(null)
    setMessage(null)
    setCloseBlockers(null)
    try {
      await client.closeRelationship(relationshipId)
      setMessage('Partnership closed. The records stay readable. No new sales, advances, or terms can be added.')
      reloadAll()
    } catch (caught: unknown) {
      if (caught instanceof ServiceError && caught.details) {
        const details = caught.details
        const counts = {
          openObligations: typeof details.openObligations === 'number' ? details.openObligations : 0,
          openAdvances: typeof details.openAdvances === 'number' ? details.openAdvances : 0,
          openSales: typeof details.openSales === 'number' ? details.openSales : 0,
        }
        if (counts.openObligations > 0 || counts.openAdvances > 0 || counts.openSales > 0) {
          try {
            const fresh = await loadRelationship(relationshipId)
            const freshSales = await client.listSales(relationshipId)
            setCloseBlockers({
              ...counts,
              obligations: fresh.obligations.filter(
                (item) => item.state === 'Due' || item.state === 'Pending' || item.state === 'Disputed',
              ),
              advances: fresh.advances.filter((item) => item.status === 'Recorded' || item.status === 'Disputed'),
              sales: freshSales.filter((item) => item.status === 'AwaitingPayment' || item.status === 'Expired'),
            })
          } catch {
            setCloseBlockers({ ...counts, obligations: [], advances: [], sales: [] })
          }
          setError('This partnership still has open records to settle.')
          return
        }
      }
      setError('That did not go through. Nothing was changed. Try again.')
    } finally {
      setBusy(false)
      setConfirming(null)
    }
  }

  function recordSale(id: string) {
    setRelationshipId(id)
    setMenuId(null)
    setTermsCard(null)
    window.location.hash = '#/retailer/sale'
  }

  const selectedCard =
    cards !== null && relationshipId !== null
      ? (cards.find((card) => card.relationship.id === relationshipId) ?? null)
      : null

  return (
    <section aria-label="Partners" className="hm">
      {merchant?.accountRole !== 'supplier' && (
        <ShopInviteEntry onAccepted={reloadAll} />
      )}

      {message !== null && (
        <p className="hm-banner hm-ok" role="status">
          {message}
        </p>
      )}
      {error !== null && (
        <p className="hm-banner hm-err" role="alert">
          {error}
        </p>
      )}

      {cardsLive.status === 'loading' && <LoadingGrid />}
      {cardsLive.status === 'error' && (
        <ErrorBox
          message="The connection dropped before your data arrived."
          onRetry={reloadAll}
        />
      )}

      {cards !== null && cards.length === 0 && (
        <div className="hm-empty">
          <div className="hm-art" aria-hidden="true">
            <span>
              <BrandMark dark size={36} />
            </span>
          </div>
          <h3>No supplier yet</h3>
          <p>
            Your supplier sends an invite code or join link with their terms. Paste the code above, review
            every term, and accept or decline. Nothing is owed until stock arrives and you confirm it.
          </p>
        </div>
      )}

      {cards !== null && cards.length > 0 && (
        <>
          <div className="hm-intro">
            <p>Terms agreed once, then every sale follows them. A new supplier joins by invite code above.</p>
          </div>
          {menuId !== null && (
            <button
              type="button"
              className="hm-menu-backdrop"
              aria-label="Close menu"
              onClick={() => setMenuId(null)}
            />
          )}
          <div className="hm-grid hm-cols2">
            {cards.map((card) => {
              const { relationship, asset } = card
              const other = counterparty(relationship, merchant?.id)
              const advanceTotal = BigInt(relationship.balances.totalAdvancesConfirmed)
              const settledTotal = BigInt(relationship.balances.totalSettled)
              const repaidPct =
                advanceTotal > 0n
                  ? Math.min(100, Number((settledTotal * 10000n) / advanceTotal) / 100)
                  : 0
              const canAccept =
                relationship.status === 'Invited' && canActAs(profileRoles, relationship.id, 'retailer')
              return (
                <article
                  key={relationship.id}
                  className={`hm-card${relationship.id === relationshipId ? ' hm-selected' : ''}`}
                >
                  <div className="hm-rel-head">
                    <span className="hm-avatar-dot hm-p" aria-hidden="true">
                      {other.letter}
                    </span>
                    <div className="hm-grow">
                      <h3>{other.title}</h3>
                      <p className="hm-rel-since">
                        {startedWords(relationship.createdAt)}
                        {relationship.lastSaleAt
                          ? ` · last sale ${shortDateTime(relationship.lastSaleAt)}`
                          : ''}
                      </p>
                    </div>
                    <span className={`hm-tag ${tagClass(relationship.status)}`}>
                      {RELATIONSHIP_STATUS_TEXT[relationship.status]}
                    </span>
                    <div className="hm-menu-wrap">
                      <button
                        type="button"
                        className="hm-xbtn"
                        aria-label="Partner actions"
                        aria-expanded={menuId === relationship.id}
                        onClick={() => setMenuId(menuId === relationship.id ? null : relationship.id)}
                      >
                        <Icon name="dots" size={18} />
                      </button>
                      {menuId === relationship.id && (
                        <div className="hm-menu" role="menu">
                          <button
                            type="button"
                            onClick={() => {
                              setRelationshipId(relationship.id)
                              setMenuId(null)
                              setTermsCard(card)
                            }}
                          >
                            <Icon name="receipt" size={18} /> View terms
                          </button>
{merchant?.accountRole !== 'supplier' && (
                            <button type="button" onClick={() => recordSale(relationship.id)}>
                              <Icon name="bolt" size={18} /> Record a sale
                            </button>
                          )}
                          {roleCanChangeTerms(role) && relationship.status === 'Active' && (
                            <button
                              type="button"
                              onClick={() => {
                                setRelationshipId(relationship.id)
                                setMenuId(null)
                                setManageOpen(true)
                                setConfirming('pause')
                              }}
                            >
                              <Icon name="refresh" size={18} /> Pause new advances
                            </button>
                          )}
                          {roleCanChangeTerms(role) && relationship.status === 'Paused' && (
                            <button
                              type="button"
                              onClick={() => {
                                setRelationshipId(relationship.id)
                                setMenuId(null)
                                setManageOpen(true)
                                setConfirming('resume')
                              }}
                            >
                              <Icon name="refresh" size={18} /> Resume new advances
                            </button>
                          )}
{merchant?.accountRole === 'supplier' ? (
                            <a href="#/supplier/shares" onClick={() => setMenuId(null)}>
                              <Icon name="inbox" size={18} /> See shares received
                            </a>
                          ) : (
                            <a href="#/retailer/receiving" onClick={() => setMenuId(null)}>
                              <Icon name="inbox" size={18} /> See receiving
                            </a>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="hm-kv-wrap">
                    <div className="hm-kv">
                      <span>Advance</span>
                      <b>{fmtAmt(relationship.balances.totalAdvancesConfirmed, asset)}</b>
                    </div>
                    <div className="hm-kv">
                      <span>Outstanding</span>
                      <b>{fmtAmt(relationship.balances.advanceBalanceRemaining, asset)}</b>
                    </div>
                    <div className="hm-kv">
                      <span>Received back</span>
                      <b>{fmtAmt(relationship.balances.totalSettled, asset)}</b>
                    </div>
                    <div className="hm-kv">
                      <span>Supplier share</span>
                      <b>{shareWords(relationship.terms.supplierShareBps)}% of each sale</b>
                    </div>
                    <div className="hm-kv">
                      <span>Repayment</span>
                      <b>{CADENCE_TEXT[relationship.terms.cadence]}</b>
                    </div>
                    <div className="hm-kv">
                      <span>Funds to always keep</span>
                      <b>{fmtAmt(relationship.terms.floatProtectionBaseUnits, asset)}</b>
                    </div>
                    {relationship.pendingTermsProposal && (
                      <div className="hm-kv">
                        <span>Terms change</span>
                        <b>
                          <span className="hm-tag hm-waiting">Waiting for confirmation</span>
                        </b>
                      </div>
                    )}
                  </div>
                  <div
                    className="hm-progress hm-on-light"
                    role="progressbar"
                    aria-valuenow={Math.round(repaidPct)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label="Share of the advance received back"
                  >
                    <i style={{ width: `${repaidPct}%` }} />
                  </div>
                  <TrustPanel card={card} merchantId={merchant?.id} busy={busy} run={run} onRecordSale={recordSale} />
                  <div className="hm-card-actions hm-spaced">
                    {merchant?.accountRole !== 'supplier' && (
                      <button
                        type="button"
                        className="hm-btn hm-small"
                        onClick={() => recordSale(relationship.id)}
                      >
                        Record a sale
                      </button>
                    )}
                    <button
                      type="button"
                      className="hm-btn hm-soft hm-small"
                      onClick={() => {
                        setRelationshipId(relationship.id)
                        setTermsCard(card)
                      }}
                    >
                      View terms
                    </button>
                    <button
                      type="button"
                      className="hm-btn hm-soft hm-small"
                      aria-expanded={relationship.id === relationshipId && manageOpen}
                      onClick={() => {
                        setRelationshipId(relationship.id)
                        setManageOpen(true)
                      }}
                    >
                      Manage
                    </button>
                    {canAccept && (
                      <button
                        type="button"
                        className="hm-btn hm-lime hm-small"
                        disabled={busy}
                        onClick={() => {
                          setRelationshipId(relationship.id)
                          void run(
                            () => client.acceptRelationship(relationship.id, TRUST_TERMS),
                            'Partnership accepted.',
                          )
                        }}
                      >
                        {busy ? 'Working…' : 'Accept invite'}
                      </button>
                    )}
                  </div>
                </article>
              )
            })}
          </div>

          {selectedCard !== null &&
            (manageOpen || selectedCard.relationship.pendingTermsProposal) && (
            <ManagePanel
              card={selectedCard}
              merchantId={merchant?.id}
              role={role}
              profileRoles={profileRoles}
              busy={busy}
              live={live}
              proposal={proposal}
              setProposal={setProposal}
              replacedProposal={replacedProposal}
              setReplacedProposal={setReplacedProposal}
              settledProposal={settledProposal}
              setSettledProposal={setSettledProposal}
              setMessage={setMessage}
              confirming={confirming}
              setConfirming={setConfirming}
              closeBlockers={closeBlockers}
              run={run}
              close={close}
            />
          )}
        </>
      )}

      {termsCard !== null && (
        <TermsSheet
          card={termsCard}
          merchantId={merchant?.id}
          onClose={() => setTermsCard(null)}
          onRecordSale={recordSale}
        />
      )}
      <TestnetNote />
    </section>
  )
}

// Everything the live app already does with the selected
// relationship, accept, pause, propose and confirm terms, close,
// kept under the card grid in the same dress.

// One terms proposal, read the same way by both sides. It
// leads with Funds to always keep, current to proposed, with
// the 5 unit sale consequence on both sides, so neither side
// confirms a change it cannot see. While it waits, the current
// terms keep applying to every sale.
function ProposalCard({
  proposal,
  relationship,
  merchantId,
  asset,
  busyAction,
  error,
  canAct,
  onConfirm,
  onDecline,
  onProposeNew,
}: {
  proposal: TermsProposalView
  relationship: RelationshipView
  merchantId: string | undefined
  asset: Asset
  busyAction: 'confirm' | 'decline' | null
  error: string | null
  canAct: boolean
  onConfirm: (proposal: TermsProposalView) => void
  onDecline: (proposal: TermsProposalView) => void
  onProposeNew: () => void
}) {
  const expired = termsProposalExpired(proposal, Date.now())
  const state: TermsProposalState = expired ? 'expired' : normalizeTermsProposalState(proposal.status)
  const mine = merchantId !== undefined && proposal.proposedBy === merchantId
  const previous =
    proposal.previousTerms ?? proposal.currentTerms ?? (state === 'waiting' ? relationship.terms : null)
  const exampleFigures = exampleCapDebt(relationship.balances, asset.decimals)
  const debt = exampleFigures.debtBaseUnits
  const fiveWords = (terms: Terms) => {
    const five = fiveUnitExample({
      fundsToKeepBaseUnits: terms.floatProtectionBaseUnits,
      supplierShareBps: terms.supplierShareBps,
      capBaseUnits: exampleFigures.capBaseUnits,
      debtBaseUnits: debt,
      decimals: asset.decimals,
    })
    if (five.reason === 'protected') {
      return `Shop keeps ${formatMoney(five.keptBaseUnits, asset)}, supplier ${formatMoney(five.supplierBaseUnits, asset)}, debt stays ${formatMoney(debt, asset)}`
    }
    return `Shop keeps ${formatMoney(five.keptBaseUnits, asset)}, supplier ${formatMoney(five.supplierBaseUnits, asset)}, debt to ${formatMoney(five.debtAfterSettlementBaseUnits, asset)}`
  }
  const currentKeep = formatMoney(relationship.terms.floatProtectionBaseUnits, asset)
  const proposedKeep = formatMoney(proposal.terms.floatProtectionBaseUnits, asset)
  const previousKeep = previous ? formatMoney(previous.floatProtectionBaseUnits, asset) : null
  const tagClass =
    state === 'waiting'
      ? 'hm-waiting'
      : state === 'applied'
        ? 'hm-settled'
        : state === 'declined'
          ? 'fk-tag-dead'
          : 'hm-paused'
  const expiresAt = state === 'waiting' ? termsProposalExpiresAt(proposal) : null
  return (
    <article className="hm-card" aria-label="Terms proposal">
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
        <h3>Terms proposal</h3>
        <span className={`hm-tag ${tagClass}`}>{termsProposalStateWords(state)}</span>
      </div>
      <p className="hm-hint" style={{ marginTop: 8 }}>
        Proposed by {mine ? 'you' : merchantId === relationship.retailerId ? 'your supplier' : 'your shop'}.{' '}
        {state === 'waiting' && 'Until both sides confirm, the current terms keep applying to every sale.'}
        {state === 'applied' &&
          'New sales use these terms from the moment both sides confirmed. Sales already made keep the terms they were made under.'}
        {state === 'declined' &&
          `The current terms stand, Funds to always keep ${currentKeep} included. A fresh proposal can be made at any time.`}
        {state === 'expired' &&
          'The open time ran out before both sides confirmed. The current terms stand. A fresh proposal can be made at any time.'}
        {state === 'replaced' &&
          'A newer proposal replaced this one, so it can no longer be confirmed. The current terms stand until the newer one is confirmed by both sides.'}
      </p>
      <div className="hm-kv-wrap">
        <div className="hm-kv fk-changed">
          <span>Funds to always keep</span>
          <b>
            {state === 'applied'
              ? previousKeep !== null
                ? `${previousKeep} before, ${proposedKeep} now`
                : `${proposedKeep} now`
              : `${previousKeep ?? currentKeep} now, ${proposedKeep} proposed`}
          </b>
        </div>
        {previous !== null && (
          <div className="hm-kv">
            <span>On a 5 {asset.code} sale {state === 'applied' ? 'before' : 'now'}</span>
            <b>{fiveWords(previous)}</b>
          </div>
        )}
        <div className="hm-kv">
          <span>On a 5 {asset.code} sale after</span>
          <b>{fiveWords(proposal.terms)}</b>
        </div>
        <div className="hm-kv">
          <span>Supplier share</span>
          <b>{shareWords(proposal.terms.supplierShareBps)}% of each sale</b>
        </div>
        <div className="hm-kv">
          <span>Repayment</span>
          <b>{CADENCE_TEXT[proposal.terms.cadence]}</b>
        </div>
        <div className="hm-kv">
          <span>Extra days after the due date</span>
          <b>
            {proposal.terms.graceDays} {proposal.terms.graceDays === 1 ? 'day' : 'days'}
          </b>
        </div>
        <div className="hm-kv">
          <span>Hours to raise a problem</span>
          <b>{proposal.terms.disputeWindowHours} hours</b>
        </div>
        <div className="hm-kv">
          <span>Supplier confirmed</span>
          <b>{proposal.supplierConfirmed ? 'Yes' : 'Not yet'}</b>
        </div>
        <div className="hm-kv">
          <span>Shop confirmed</span>
          <b>{proposal.retailerConfirmed ? 'Yes' : 'Not yet'}</b>
        </div>
        {expiresAt !== null && (
          <div className="hm-kv">
            <span>Open until</span>
            <b>{shortDateTime(expiresAt)}</b>
          </div>
        )}
      </div>
      {error !== null && state === 'waiting' && (
        <p className="hm-banner hm-err" role="alert" style={{ marginTop: 14 }}>
          {error}
        </p>
      )}
      {canAct && state === 'waiting' && !mine && (
        <>
          <div className="hm-card-actions">
            <button
              type="button"
              className="hm-btn hm-lime"
              disabled={busyAction !== null}
              onClick={() => onConfirm(proposal)}
            >
              {busyAction === 'confirm' ? 'Confirming…' : error !== null ? 'Try confirming again' : 'Confirm these terms'}
            </button>
            <button
              type="button"
              className="hm-btn hm-soft"
              disabled={busyAction !== null}
              onClick={() => onDecline(proposal)}
            >
              {busyAction === 'decline' ? 'Declining…' : 'Decline'}
            </button>
          </div>
          <p className="hm-hint">
            Confirming applies the new terms to new sales at once. Declining leaves the current terms standing.
          </p>
        </>
      )}
      {canAct && state === 'waiting' && mine && (
        <>
          <p className="fk-reason fk-warn" role="status">
            Waiting for {merchantId === relationship.retailerId ? 'your supplier' : 'the shop'} to confirm. Sales
            made while you wait still use Funds to always keep {currentKeep}.
          </p>
          <div className="hm-card-actions">
            <button type="button" className="hm-btn hm-soft" onClick={onProposeNew}>
              Propose different terms
            </button>
          </div>
          <p className="hm-hint">Proposing again replaces this waiting proposal.</p>
        </>
      )}
      {canAct && state !== 'waiting' && state !== 'applied' && (
        <div className="hm-card-actions">
          <button type="button" className="hm-btn hm-lime" onClick={onProposeNew}>
            Propose new terms
          </button>
        </div>
      )}
    </article>
  )
}

function ManagePanel({
  card,
  merchantId,
  role,
  profileRoles,
  busy,
  live,
  proposal,
  setProposal,
  replacedProposal,
  setReplacedProposal,
  settledProposal,
  setSettledProposal,
  setMessage,
  confirming,
  setConfirming,
  closeBlockers,
  run,
  close,
}: {
  card: RelationshipCard
  merchantId: string | undefined
  role: ScreenRole
  profileRoles: ReturnType<typeof useProfileRoles>
  busy: boolean
  live: ReturnType<typeof useLive<RelationshipData>>
  proposal: TermsProposalView | null
  setProposal: (proposal: TermsProposalView | null) => void
  replacedProposal: TermsProposalView | null
  setReplacedProposal: (proposal: TermsProposalView | null) => void
  settledProposal: TermsProposalView | null
  setSettledProposal: (proposal: TermsProposalView | null) => void
  setMessage: (message: string | null) => void
  confirming: 'pause' | 'resume' | 'close' | null
  setConfirming: (confirming: 'pause' | 'resume' | 'close' | null) => void
  closeBlockers: {
    openObligations: number
    openAdvances: number
    openSales: number
    obligations: ObligationView[]
    advances: AdvanceView[]
    sales: SaleListItem[]
  } | null
  run: (action: () => Promise<unknown>, done: string) => Promise<boolean>
  close: () => Promise<void>
}) {
  const other = counterparty(card.relationship, merchantId)
  return (
    <div className="hm-manage">
      <h2 className="hm-manage-title">
        Manage this partnership · {other.title.toLowerCase()}
      </h2>
      {live.status === 'loading' && live.data === null && <LoadingGrid />}
      {live.status === 'error' && (
        <ErrorBox
          message="The connection dropped before your data arrived."
          onRetry={live.reload}
        />
      )}
      {live.status === 'ready' && live.data !== null && live.data.relationship.id !== card.relationship.id && (
        <LoadingGrid />
      )}
      {live.status === 'ready' && live.data !== null && live.data.relationship.id === card.relationship.id && (
        <ManageContent
          data={live.data}
          merchantId={merchantId}
          role={role}
          profileRoles={profileRoles}
          busy={busy}
          proposal={proposal}
          setProposal={setProposal}
          replacedProposal={replacedProposal}
          setReplacedProposal={setReplacedProposal}
          settledProposal={settledProposal}
          setSettledProposal={setSettledProposal}
          setMessage={setMessage}
          setConfirming={setConfirming}
          closeBlockers={closeBlockers}
          run={run}
          close={close}
          reload={live.reload}
        />
      )}
      {(confirming === 'pause' || confirming === 'resume') && (
        <ConfirmSheet
          title={confirming === 'pause' ? 'Pause new advances' : 'Resume new advances'}
          body={
            confirming === 'pause'
              ? 'New stock advances stop until you resume them. Sales and repayments already on record keep running.'
              : 'Your supplier can record stock advances for you again.'
          }
          confirmLabel={confirming === 'pause' ? 'Pause new advances' : 'Resume new advances'}
          busy={busy}
          onCancel={() => setConfirming(null)}
          onConfirm={() =>
            void run(
              () =>
                confirming === 'pause'
                  ? client.pauseRelationship(card.relationship.id)
                  : client.resumeRelationship(card.relationship.id),
              confirming === 'pause' ? 'New advances paused.' : 'New advances resumed.',
            )
          }
        />
      )}
      {confirming === 'close' && (
        <ConfirmSheet
          title="Close this partnership"
          body="Closing ends the partnership for good. The records stay readable, but no new sales, advances, or terms can be added. A waiting terms proposal never blocks closing."
          confirmLabel="Close partnership"
          busy={busy}
          onCancel={() => setConfirming(null)}
          onConfirm={() => void close()}
        />
      )}
    </div>
  )
}

function ManageContent({
  data,
  merchantId,
  role,
  profileRoles,
  busy,
  proposal,
  setProposal,
  replacedProposal,
  setReplacedProposal,
  settledProposal,
  setSettledProposal,
  setMessage,
  setConfirming,
  closeBlockers,
  run,
  reload,
}: {
  data: RelationshipData
  merchantId: string | undefined
  role: ScreenRole
  profileRoles: ReturnType<typeof useProfileRoles>
  busy: boolean
  proposal: TermsProposalView | null
  setProposal: (proposal: TermsProposalView | null) => void
  replacedProposal: TermsProposalView | null
  setReplacedProposal: (proposal: TermsProposalView | null) => void
  settledProposal: TermsProposalView | null
  setSettledProposal: (proposal: TermsProposalView | null) => void
  setMessage: (message: string | null) => void
  setConfirming: (confirming: 'pause' | 'resume' | 'close' | null) => void
  closeBlockers: {
    openObligations: number
    openAdvances: number
    openSales: number
    obligations: ObligationView[]
    advances: AdvanceView[]
    sales: SaleListItem[]
  } | null
  run: (action: () => Promise<unknown>, done: string) => Promise<boolean>
  close: () => Promise<void>
  reload: () => void
}) {
  const { relationship, advances, obligations } = data
  const asset = advances[0]?.asset ?? obligations[0]?.asset ?? defaultAsset()
  const [changeCloseOpen, setChangeCloseOpen] = useState(false)
  const [proposalBusy, setProposalBusy] = useState<'confirm' | 'decline' | null>(null)
  const [proposalError, setProposalError] = useState<string | null>(null)
  const [decliningProposal, setDecliningProposal] = useState<TermsProposalView | null>(null)
  const [proposing, setProposing] = useState(false)

  // Every proposal this partnership carries, waiting first,
  // then the replaced and settled ones, each once. The waiting
  // proposal reads from the relationship record itself, so the
  // other side sees it in any session, and the record re-reads
  // itself while this panel is open.
  const waitingProposal: TermsProposalView | null =
    relationship.pendingTermsProposal ??
    (proposal !== null && normalizeTermsProposalState(proposal.status) === 'waiting' ? proposal : null)
  const proposalCards: TermsProposalView[] = []
  const seenProposalIds = new Set<string>()
  for (const item of [
    ...readTermsProposals<TermsProposalView>(relationship).filter(
      (entry) => waitingProposal === null || entry.id !== waitingProposal.id,
    ),
    replacedProposal,
    settledProposal,
    waitingProposal,
  ]) {
    if (item !== null && item !== undefined && !seenProposalIds.has(item.id)) {
      seenProposalIds.add(item.id)
      proposalCards.push(item)
    }
  }

  async function confirmProposal(item: TermsProposalView) {
    setProposalBusy('confirm')
    setProposalError(null)
    try {
      const confirmed = await client.confirmTerms(relationship.id, item.id)
      setSettledProposal({
        ...item,
        ...confirmed,
        status: 'applied',
        previousTerms: item.previousTerms ?? item.currentTerms ?? relationship.terms,
        supplierConfirmed: true,
        retailerConfirmed: true,
      })
      setProposal(null)
      setMessage('Terms confirmed by both sides. New sales use the new terms from now.')
      reload()
    } catch {
      setProposalError(
        'Your confirmation could not be sent. Check your connection and try again. Nothing has changed yet.',
      )
      reload()
    } finally {
      setProposalBusy(null)
    }
  }

  async function declineProposal(item: TermsProposalView) {
    setProposalBusy('decline')
    setProposalError(null)
    try {
      const declined = await client.declineTerms(relationship.id, item.id)
      setSettledProposal({
        ...item,
        ...declined,
        status: 'declined',
        previousTerms: item.previousTerms ?? item.currentTerms ?? relationship.terms,
      })
      setProposal(null)
      setMessage('Terms proposal declined. The current terms stand.')
      reload()
    } catch {
      setProposalError('Your answer could not be sent. Check your connection and try again. Nothing has changed yet.')
      reload()
    } finally {
      setProposalBusy(null)
      setDecliningProposal(null)
    }
  }
  return (
    <>
      <div className="hm-card">
        <h3>Terms in full</h3>
        <div className="hm-kv-wrap">
          <div className="hm-kv">
            <span>Supplier share</span>
            <b>{shareWords(relationship.terms.supplierShareBps)}% of each sale</b>
          </div>
          <div className="hm-kv">
            <span>Repayment</span>
            <b>{CADENCE_TEXT[relationship.terms.cadence]}</b>
          </div>
          <div className="hm-kv">
            <span>Funds to always keep</span>
            <b>{formatMoney(relationship.terms.floatProtectionBaseUnits, asset)}</b>
          </div>
          <div className="hm-kv">
            <span>Sales protected in full</span>
            <b>
              {BigInt(relationship.terms.floatProtectionBaseUnits) > 0n
                ? `Sales of ${formatMoney(relationship.terms.floatProtectionBaseUnits, asset)} or less`
                : 'None. Every sale splits'}
            </b>
          </div>
          <div className="hm-kv">
            <span>On a 5 {asset.code} sale</span>
            <b>
              {fiveExampleWords(
                fiveUnitExample({
                  fundsToKeepBaseUnits: relationship.terms.floatProtectionBaseUnits,
                  supplierShareBps: relationship.terms.supplierShareBps,
                  ...exampleCapDebt(relationship.balances, asset.decimals),
                  decimals: asset.decimals,
                }),
                asset,
              )}
            </b>
          </div>
          <div className="hm-kv">
            <span>Rounding</span>
            <b>Supplier share rounds down to the nearest 0.001 {asset.code}. The remainder stays with the shop</b>
          </div>
          <div className="hm-kv">
            <span>Extra days after the due date</span>
            <b>
              {relationship.terms.graceDays} {relationship.terms.graceDays === 1 ? 'day' : 'days'}
            </b>
          </div>
          <div className="hm-kv">
            <span>Hours to raise a problem</span>
            <b>{relationship.terms.disputeWindowHours} hours</b>
          </div>
          <div className="hm-kv">
            <span>Still owed on sales made</span>
            <b>{fmtAmt(relationship.balances.outstandingObligations, asset)}</b>
          </div>
          <div className="hm-kv">
            <span>State</span>
            <b>
              <StatusChip word={RELATIONSHIP_STATUS_TEXT[relationship.status]} />
            </b>
          </div>
          <div className="hm-kv">
            <span>Both sides confirmed</span>
            <b>{relationship.supplierConfirmed && relationship.retailerConfirmed ? 'Yes' : 'Not yet'}</b>
          </div>
        </div>
      </div>
      <div className="hm-card">
        <h3>History</h3>
        <div className="hm-list" style={{ marginTop: 12 }}>
          <a
            className="hm-row-card"
            href="#/retailer/advances"
            aria-label={`Stock advances, ${advances.length} recorded. Double tap to open.`}
          >
            <span className="hm-grow">
              <span className="hm-title">Stock advances</span>
              <span className="hm-meta">
                {advances.length === 0 ? 'No advances recorded yet.' : `${advances.length} recorded.`}
              </span>
            </span>
            <span aria-hidden="true">›</span>
          </a>
          <a
            className="hm-row-card"
            href="#/retailer/obligations"
            aria-label={`Amounts owed, ${obligations.length} on record. Double tap to open.`}
          >
            <span className="hm-grow">
              <span className="hm-title">Amounts owed</span>
              <span className="hm-meta">
                {obligations.length === 0 ? 'Nothing owed right now.' : `${obligations.length} on record.`}
              </span>
            </span>
            <span aria-hidden="true">›</span>
          </a>
        </div>
      </div>

      {proposalCards.map((item) => (
        <ProposalCard
          key={item.id}
          proposal={item}
          relationship={relationship}
          merchantId={merchantId}
          asset={asset}
          busyAction={proposalBusy}
          error={waitingProposal !== null && item.id === waitingProposal.id ? proposalError : null}
          canAct={roleCanChangeTerms(role)}
          onConfirm={(target) => void confirmProposal(target)}
          onDecline={(target) => setDecliningProposal(target)}
          onProposeNew={() => setChangeCloseOpen(true)}
        />
      ))}
      <div className="hm-row-actions">
        <button
          type="button"
          className="hm-btn hm-soft"
          aria-expanded={changeCloseOpen}
          onClick={() => setChangeCloseOpen((open) => !open)}
        >
          Change or close
        </button>
      </div>
      {roleCanChangeTerms(role) ? (
        <>
          <div className="hm-row-actions">
            {relationship.status === 'Invited' &&
              (canActAs(profileRoles, relationship.id, 'retailer') ? (
                <button
                  type="button"
                  className="hm-btn hm-lime"
                  disabled={busy}
                  onClick={() => void run(() => client.acceptRelationship(relationship.id), 'Partnership accepted.')}
                >
                  {busy ? 'Working…' : 'Accept terms'}
                </button>
              ) : (
                <p className="hm-hint">Accepting the terms is for the shop in this partnership.</p>
              ))}
            {relationship.status === 'Active' && (
              <button
                type="button"
                className="hm-btn hm-soft"
                disabled={busy}
                onClick={() => setConfirming('pause')}
              >
                Pause new advances
              </button>
            )}
            {relationship.status === 'Paused' && (
              <button
                type="button"
                className="hm-btn hm-soft"
                disabled={busy}
                onClick={() => setConfirming('resume')}
              >
                Resume new advances
              </button>
            )}
          </div>

          {changeCloseOpen && (
            <>
              <h3 className="hm-sub-title">Propose a change</h3>
              <p className="hm-body">
                A change to terms needs confirmation from both sides. Until both sides confirm, the old terms keep
                applying, and sales already made never change. The side that proposes counts as confirmed.
              </p>
              <div className="hm-card">
                <TermsForm
                  key={`${relationship.id}-${relationship.terms.floatProtectionBaseUnits}-${relationship.terms.supplierShareBps}`}
                  initial={relationship.terms}
                  advanceBaseUnits={
                    BigInt(relationship.balances.totalAdvancesConfirmed) > 0n
                      ? relationship.balances.totalAdvancesConfirmed
                      : advances
                          .reduce((sum, advance) => sum + BigInt(advance.amountBaseUnits), 0n)
                          .toString()
                  }
                  busy={busy || proposing}
                  submitLabel="Propose new terms"
                  onSubmit={async (terms) => {
                    setProposing(true)
                    try {
                      const created = await client.proposeTerms(relationship.id, terms)
                      if (waitingProposal !== null && waitingProposal.id !== created.id) {
                        setReplacedProposal({
                          ...waitingProposal,
                          status: 'superseded',
                          previousTerms:
                            waitingProposal.previousTerms ?? waitingProposal.currentTerms ?? relationship.terms,
                        })
                        setMessage(
                          'Your new proposal replaced the one still waiting. The other side confirms these terms before they apply.',
                        )
                      } else {
                        setMessage('Terms proposed. The other side confirms them before they apply.')
                      }
                      setSettledProposal(null)
                      setProposal({ ...created, previousTerms: created.previousTerms ?? relationship.terms })
                      setProposalError(null)
                      reload()
                    } finally {
                      setProposing(false)
                    }
                  }}
                />
              </div>
            </>
          )}
        </>
      ) : (
        <p className="hm-hint">
          Accepting terms, pausing advances, and changing terms are for the owner.{' '}
          {role === 'supplier' ? 'You are viewing only.' : 'Switch to the owner above to use them.'}
        </p>
      )}

      {/* Closing is for either party, so it sits outside the
          owner-only actions above. A supplier viewer on this device
          still only reads. */}
      {relationship.status !== 'Closed' && roleCanWrite(role) && changeCloseOpen && (
        <>
          <h3 className="hm-sub-title">Close this partnership</h3>
          <p className="hm-body">
            Closing ends the partnership for good. The records stay readable, but no new sales, advances, or
            terms can be added.
          </p>
          <button
            type="button"
            className="hm-btn hm-soft"
            disabled={busy}
            onClick={() => setConfirming('close')}
          >
            Close partnership
          </button>
          {closeBlockers !== null && (
            <div role="alert" className="hm-stack">
              <p className="hm-body">
                Still to settle before closing: {closeBlockers.openObligations} amount
                {closeBlockers.openObligations === 1 ? '' : 's'} owed, {closeBlockers.openAdvances} advance
                {closeBlockers.openAdvances === 1 ? '' : 's'}, {closeBlockers.openSales} open sale
                {closeBlockers.openSales === 1 ? '' : 's'}.
              </p>
              {closeBlockers.sales.length > 0 && (
                <>
                  <h3 className="hm-sub-title">Open sales</h3>
                  <div className="hm-list">
                    {closeBlockers.sales.map((sale) => (
                      <a
                        key={sale.id}
                        className="hm-row-card"
                        href="#/retailer/sale"
                        onClick={() => pointers.setSaleId(sale.id)}
                        aria-label={`Open sale, ${formatMoney(sale.amountBaseUnits, sale.asset)}, ${SALE_STATUS_TEXT[sale.status]}. Double tap to open.`}
                      >
                        <span className="hm-grow">
                          <span className="hm-title">{formatMoney(sale.amountBaseUnits, sale.asset)}</span>
                          <span className="hm-meta">
                            {SALE_STATUS_TEXT[sale.status]}
                            {sale.status === 'Expired'
                              ? ' Cancel it or ask for a fresh payment request on the sale screen.'
                              : ''}
                            {sale.description ? ` · ${sale.description}` : ''}
                          </span>
                        </span>
                        <span aria-hidden="true">›</span>
                      </a>
                    ))}
                  </div>
                </>
              )}
              {closeBlockers.obligations.length > 0 && (
                <>
                  <h3 className="hm-sub-title">Amounts still owed</h3>
                  <div className="hm-list">
                    {closeBlockers.obligations.map((obligation) => (
                      <a
                        key={obligation.id}
                        className="hm-row-card"
                        href="#/retailer/obligations"
                        onClick={() => pointers.setObligationId(obligation.id)}
                        aria-label={`Amount still owed, ${formatMoney(obligation.amountBaseUnits, obligation.asset)}, ${OBLIGATION_STATUS_TEXT[obligation.state]}. Double tap to open.`}
                      >
                        <span className="hm-grow">
                          <span className="hm-title">
                            {formatMoney(obligation.amountBaseUnits, obligation.asset)}
                          </span>
                          <span className="hm-meta">
                            {OBLIGATION_STATUS_TEXT[obligation.state]}
                            {obligation.pendingReason ? ` · ${obligation.pendingReason}` : ''}
                          </span>
                        </span>
                        <span aria-hidden="true">›</span>
                      </a>
                    ))}
                  </div>
                </>
              )}
              {closeBlockers.advances.length > 0 && (
                <>
                  <h3 className="hm-sub-title">Open advances</h3>
                  <div className="hm-list">
                    {closeBlockers.advances.map((advance) => (
                      <a
                        key={advance.id}
                        className="hm-row-card"
                        href="#/retailer/advances"
                        aria-label={`Open advances, ${advance.description}, ${formatMoney(advance.amountBaseUnits, advance.asset)}, ${ADVANCE_STATUS_TEXT[advance.status]}. Double tap to open.`}
                      >
                        <span className="hm-grow">
                          <span className="hm-title">
                            {formatMoney(advance.amountBaseUnits, advance.asset)}
                          </span>
                          <span className="hm-meta">
                            {advance.description} · {ADVANCE_STATUS_TEXT[advance.status]}
                            {advance.disputeReason ? ` · ${advance.disputeReason}` : ''}
                          </span>
                        </span>
                        <span aria-hidden="true">›</span>
                      </a>
                    ))}
                  </div>
                </>
              )}
              {closeBlockers.sales.length === 0 &&
                closeBlockers.obligations.length === 0 &&
                closeBlockers.advances.length === 0 && (
                  <p className="hm-body">
                    The open records could not be re-read just now. Open the sales, amounts owed, and advances
                    lists to find them.
                  </p>
                )}
            </div>
          )}
        </>
      )}
      {decliningProposal !== null && (
        <ConfirmSheet
          title="Decline these terms?"
          body={`The current terms stand, Funds to always keep ${formatMoney(relationship.terms.floatProtectionBaseUnits, asset)} included. The other side will see that you declined, and a fresh proposal can be made at any time.`}
          confirmLabel="Decline"
          busy={proposalBusy === 'decline'}
          danger
          onCancel={() => setDecliningProposal(null)}
          onConfirm={() => void declineProposal(decliningProposal)}
        />
      )}
    </>
  )
}
