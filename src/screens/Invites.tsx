import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { client, newIdempotencyKey, ServiceError, TRUST_TERMS } from '../api/client'
import type { ShopInvitePreview, SupplierInvite, Terms } from '../api/client'
import { defaultAsset, RVD_ASSET } from '../api/assets'
import { formatMoney, parseAmountToBaseUnits } from '../api/money'
import { shortDateTime } from '../api/dates'
import { usePolling } from '../api/useLive'
import { useSession } from '../api/session'
import { pointers } from '../api/store'
import { showToast } from '../components/StateViews'
import { ConfirmSheet } from '../components/ConfirmSheet'
import { TestnetNote } from '../components/MoneyNotes'
import { CADENCE_TEXT } from '../types'
import {
  checkFundsToKeep,
  DEFAULT_FUNDS_TO_KEEP,
  fiveUnitExample,
  wholeUnitsBaseUnits,
} from '../api/split'
import { fiveExampleWords, KeepExampleBox } from '../components/FundsKeep'
import type { RepaymentCadence } from '../types'
import '../home1to1.css'
import '../invite.css'

// The supplier invite, end to end. The supplier sets the terms
// once and generates one code and one join link per shop. The
// shop pastes the code once, or opens the link, reviews the
// exact terms, and accepts or declines. The shop never creates
// terms, and the supplier never pastes a shop code. A code works
// once: revoked, declined, expired and used codes stay dead and
// say so plainly, and a fresh code is always a brand new code.

export const TRUST_CLAUSES = [
  'Stock from this supplier sells through Rovlo, recorded at the till.',
  'A cash sale outside Rovlo still owes the supplier share. Record it and pay the share.',
  'The supplier may pause the next stock advance. Till sales still split while paused.',
]

const CADENCE_VALUES = Object.keys(CADENCE_TEXT) as RepaymentCadence[]

function shareWords(bps: number): string {
  const percent = bps / 100
  return Number.isInteger(percent) ? String(percent) : String(Math.round(percent * 100) / 100)
}

// A pasted join link carries the code after the join path. Take
// the code out of it, so pasting either one works the same.
export function cleanInviteCode(raw: string): string {
  const text = raw.trim()
  const marker = '#/join/'
  const at = text.indexOf(marker)
  if (at >= 0) {
    const rest = text.slice(at + marker.length).split(/[?#\s]/)[0]
    try {
      return decodeURIComponent(rest)
    } catch {
      return rest
    }
  }
  return text
}

export function joinLinkFor(code: string): string {
  return `${window.location.origin}${window.location.pathname}#/join/${encodeURIComponent(code)}`
}

// Every answer an invite can give, in plain words with the one
// clear next action. A dead code names its true state, never a
// generic wrong code.
export function inviteErrorCopy(caught: unknown): string {
  if (caught instanceof ServiceError) {
    const inviteStatus = caught.details?.inviteStatus
    if (caught.status === 409 && typeof inviteStatus === 'string') {
      if (inviteStatus === 'revoked') {
        return 'This invite was revoked by the supplier. The code is dead and cannot be revived. Ask your supplier for a fresh code.'
      }
      if (inviteStatus === 'declined') {
        return 'This invite was declined. The code is dead and cannot be revived. Ask your supplier for a fresh code if you want to trade.'
      }
      if (inviteStatus === 'expired') {
        return 'This invite has expired. The code is dead and cannot be revived. Ask your supplier for a fresh code.'
      }
      if (inviteStatus === 'accepted') {
        return 'This invite was already used. Each code works once. If that was you, your supplier is on your Partners screen. If it was not you, ask your supplier for a fresh code.'
      }
    }
    if (caught.status === 404) {
      return 'That code does not match a live invite. Check the code with your supplier and try again. Nothing was used up and nothing is owed.'
    }
    if (caught.status === 403) {
      return 'This account cannot accept a supplier invite. Supplier accounts send invites, they cannot accept one, not even their own link. The invite stays live and unused. Sign in with a shop account to paste a supplier code.'
    }
    if (caught.status === 409) {
      return 'You already trade with this supplier, so this invite cannot open a second partnership with them. Your agreed terms stand on your Partners screen.'
    }
    if (caught.status === 429) {
      return 'Too many tries with invite codes. Wait a little, then try again. Nothing was used up.'
    }
    return caught.message
  }
  return 'The service could not be reached. Check your connection and try again. Nothing was used up.'
}

async function copyText(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text)
    showToast(done)
  } catch {
    showToast('Copy did not work. Select the text and copy it by hand.', true)
  }
}

// The exact terms on an invite, read the same way by the
// supplier who set them and the shop who reviews them.
export function InviteTermsRows({
  terms,
  warningDays,
  intendedAdvanceBaseUnits,
  intendedGoods,
  asset,
}: {
  terms: Terms
  warningDays: number
  intendedAdvanceBaseUnits?: string
  intendedGoods?: string
  asset?: SupplierInvite['asset']
}) {
  const rowAsset = asset ?? RVD_ASSET
  const cap =
    intendedAdvanceBaseUnits !== undefined && BigInt(intendedAdvanceBaseUnits) > 0n
      ? intendedAdvanceBaseUnits
      : '0'
  const five = fiveUnitExample({
    fundsToKeepBaseUnits: terms.floatProtectionBaseUnits,
    supplierShareBps: terms.supplierShareBps,
    capBaseUnits: cap,
    decimals: rowAsset.decimals,
  })
  const keepBaseUnits = BigInt(terms.floatProtectionBaseUnits)
  return (
    <div className="hm-kv-wrap">
      <div className="hm-kv">
        <span>Supplier share</span>
        <b>{shareWords(terms.supplierShareBps)}% of each sale</b>
      </div>
      <div className="hm-kv">
        <span>On a 5 {rowAsset.code} sale</span>
        <b>{fiveExampleWords(five, rowAsset)}</b>
      </div>
      <div className="hm-kv">
        <span>Repayment</span>
        <b>{CADENCE_TEXT[terms.cadence]}</b>
      </div>
      <div className="hm-kv">
        <span>Funds to always keep</span>
        <b>{formatMoney(terms.floatProtectionBaseUnits, rowAsset)}</b>
      </div>
      <div className="hm-kv">
        <span>Sales protected in full</span>
        <b>
          {keepBaseUnits > 0n
            ? `Sales of ${formatMoney(terms.floatProtectionBaseUnits, rowAsset)} or less`
            : 'None. Every sale splits'}
        </b>
      </div>
      <div className="hm-kv">
        <span>Rounding</span>
        <b>Supplier share rounds down to the nearest 0.001 {rowAsset.code}. The remainder stays with the shop</b>
      </div>
      <div className="hm-kv">
        <span>Extra days after the due date</span>
        <b>
          {terms.graceDays} {terms.graceDays === 1 ? 'day' : 'days'}
        </b>
      </div>
      <div className="hm-kv">
        <span>Hours to raise a problem</span>
        <b>{terms.disputeWindowHours} hours</b>
      </div>
      <div className="hm-kv">
        <span>No-sale check-in</span>
        <b>
          After {warningDays} days with no sale. A check-in warning is not proof of a sale or of wrongdoing.
        </b>
      </div>
      {intendedAdvanceBaseUnits !== undefined && BigInt(intendedAdvanceBaseUnits) > 0n && (
        <div className="hm-kv">
          <span>Intended first advance</span>
          <b>
            {formatMoney(intendedAdvanceBaseUnits, asset ?? RVD_ASSET)}
            {intendedGoods ? ` of ${intendedGoods}` : ''}
          </b>
        </div>
      )}
    </div>
  )
}

export function StockClausesList() {
  return (
    <div className="hm-trust-clauses" aria-label="Stock clauses">
      <b>Stock clauses</b>
      {TRUST_CLAUSES.map((clause, index) => (
        <span key={clause}>
          Clause {index + 1}: {clause}
        </span>
      ))}
    </div>
  )
}

function inviteStatusWords(invite: SupplierInvite): string {
  switch (invite.status) {
    case 'waiting':
      return 'Waiting for the shop'
    case 'accepted':
      return 'Accepted'
    case 'declined':
      return 'Declined'
    case 'expired':
      return 'Expired'
    case 'revoked':
      return 'Revoked'
  }
}

function inviteTagClass(invite: SupplierInvite): string {
  if (invite.status === 'accepted') return 'hm-active'
  if (invite.status === 'waiting') return 'hm-waiting'
  return 'hm-paused'
}

// How long an invite was open for, read back from its own
// dates, so a brand new code carries the same open time.
function expiryDaysOf(invite: SupplierInvite): number {
  const days = Math.round((Date.parse(invite.expiresAt) - Date.parse(invite.createdAt)) / 86400000)
  if (days <= 2) return 2
  if (days >= 30) return 30
  return 7
}

interface InviteDraft {
  sharePercent: string
  cadence: RepaymentCadence
  floatAmount: string
  graceDays: string
  disputeWindowHours: string
  warningDays: string
  advanceAmount: string
  goods: string
  expiryDays: number
}

const DEFAULT_DRAFT: InviteDraft = {
  sharePercent: '60',
  cadence: 'per_sale',
  floatAmount: DEFAULT_FUNDS_TO_KEEP,
  graceDays: '1',
  disputeWindowHours: '48',
  warningDays: '3',
  advanceAmount: '100',
  goods: '',
  expiryDays: 7,
}

// Supplier side: Invite a shop. Set the terms, review what the
// shop will see, generate the code and link, then watch the
// waiting list update on its own. Inviting another shop never
// touches the shops and invites already there.
export function SupplierInvitePage() {
  const { merchant } = useSession()
  const [step, setStep] = useState<'form' | 'review' | 'sent'>('form')
  const [draft, setDraft] = useState<InviteDraft>(DEFAULT_DRAFT)
  const [clauses, setClauses] = useState<boolean[]>([false, false, false])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState<{ invite: SupplierInvite; code: string } | null>(null)
  const [revoking, setRevoking] = useState<SupplierInvite | null>(null)
  const [regenerating, setRegenerating] = useState<string | null>(null)
  const asset = defaultAsset()

  // The waiting list checks every few seconds while this screen
  // is open and visible, so an acceptance lands here on its own.
  const invitesLive = usePolling<SupplierInvite[]>(() => client.listSupplierInvites(), true, 4000, [])
  const invites = invitesLive.data ?? []
  const sentNow = sent ? (invites.find((invite) => invite.id === sent.invite.id) ?? sent.invite) : null

  function set<K extends keyof InviteDraft>(key: K, value: InviteDraft[K]) {
    setDraft((current) => ({ ...current, [key]: value }))
  }

  function buildTerms(): { terms: Terms; warningDays: number; intendedAdvanceBaseUnits: string } | null {
    const share = Number(draft.sharePercent)
    if (!Number.isFinite(share) || share < 0 || share > 100) {
      setError('Enter a supplier share between 0% and 100% of each sale.')
      return null
    }
    const grace = Number(draft.graceDays)
    const dispute = Number(draft.disputeWindowHours)
    const warning = Number(draft.warningDays)
    if (!Number.isInteger(grace) || grace < 0) {
      setError('Extra days after the due date is a whole number of days, 0 or more.')
      return null
    }
    if (!Number.isInteger(dispute) || dispute < 0) {
      setError('Hours to raise a problem is a whole number of hours, 0 or more.')
      return null
    }
    if (!Number.isInteger(warning) || warning < 1) {
      setError('The no-sale check-in is a whole number of days, 1 or more.')
      return null
    }
    if (draft.goods.trim().length === 0) {
      setError('Name the goods for the intended first advance, so the shop knows what stock is coming.')
      return null
    }
    let advanceBaseUnits: string
    try {
      advanceBaseUnits = parseAmountToBaseUnits(draft.advanceAmount, asset)
    } catch {
      setError('Enter the intended first advance as an amount above zero.')
      return null
    }
    const keepCheck = checkFundsToKeep(draft.floatAmount, asset, advanceBaseUnits, (baseUnits) =>
      formatMoney(baseUnits, asset),
    )
    if (!keepCheck.ok) {
      setError(keepCheck.error)
      return null
    }
    try {
      return {
        terms: {
          cadence: draft.cadence,
          supplierShareBps: Math.round(share * 100),
          floatProtectionBaseUnits: keepCheck.baseUnits,
          graceDays: grace,
          disputeWindowHours: dispute,
        },
        warningDays: warning,
        intendedAdvanceBaseUnits: advanceBaseUnits,
      }
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : 'Those figures could not be read. Check them and try again.')
      return null
    }
  }

  function review(event: FormEvent) {
    event.preventDefault()
    setError(null)
    if (!clauses.every(Boolean)) {
      setError('Agree all three stock clauses before generating the invite.')
      return
    }
    if (buildTerms() !== null) setStep('review')
  }

  async function generate() {
    const built = buildTerms()
    if (built === null) {
      setStep('form')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const created = await client.createSupplierInvite({
        terms: built.terms,
        trustTerms: { ...TRUST_TERMS, warningDays: built.warningDays },
        intendedAdvanceBaseUnits: built.intendedAdvanceBaseUnits,
        asset,
        intendedGoods: draft.goods.trim(),
        expiryDays: draft.expiryDays,
      })
      setSent(created)
      setStep('sent')
      invitesLive.reload()
    } catch (caught: unknown) {
      setError(
        caught instanceof ServiceError && caught.status === 403
          ? 'This account cannot send supplier invites. Invites come from a supplier account. Sign in as the supplier to invite a shop.'
          : inviteErrorCopy(caught),
      )
    } finally {
      setBusy(false)
    }
  }

  async function regenerate(invite: SupplierInvite) {
    setRegenerating(invite.id)
    setError(null)
    try {
      const created = await client.createSupplierInvite({
        terms: invite.terms,
        trustTerms: { ...TRUST_TERMS, warningDays: invite.trustWarningDays },
        intendedAdvanceBaseUnits: invite.intendedAdvanceBaseUnits,
        asset: invite.asset,
        intendedGoods: invite.intendedGoods,
        expiryDays: expiryDaysOf(invite),
      })
      setSent(created)
      setStep('sent')
      invitesLive.reload()
      showToast('A brand new code is ready. The old code stays dead.')
    } catch (caught: unknown) {
      setError(inviteErrorCopy(caught))
    } finally {
      setRegenerating(null)
    }
  }

  async function revoke(invite: SupplierInvite) {
    setBusy(true)
    setError(null)
    try {
      await client.revokeSupplierInvite(invite.id)
      setRevoking(null)
      invitesLive.reload()
      showToast('Invite revoked. That code is dead forever.')
    } catch (caught: unknown) {
      setRevoking(null)
      setError(inviteErrorCopy(caught))
      invitesLive.reload()
    } finally {
      setBusy(false)
    }
  }

  function inviteAnother() {
    setSent(null)
    setDraft(DEFAULT_DRAFT)
    setClauses([false, false, false])
    setError(null)
    setStep('form')
  }

  function advanceFor(invite: SupplierInvite) {
    if (invite.acceptedRelationshipId) pointers.setRelationshipId(invite.acceptedRelationshipId)
    window.location.hash = '#/retailer/advances'
  }

  async function shareInvite(code: string) {
    const link = joinLinkFor(code)
    const text = `Join me on Rovlo. Your invite code is ${code}. Open ${link} and review the terms before you accept.`
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Rovlo supplier invite', text, url: link })
        return
      } catch {
        // Sharing was closed or refused: copy instead, below.
      }
    }
    await copyText(text, 'Invite copied. Paste it to the shop owner.')
  }

  const built = step === 'review' ? buildTermsQuiet(draft, asset) : null

  // The 5 RVD example beside the share follows Funds to always
  // keep as typed, and stays quiet while that figure cannot be
  // read, so no split is promised beside an unreadable figure.
  const shareBpsNow = Math.round(Math.max(0, Math.min(100, Number(draft.sharePercent) || 0)) * 100)
  let advanceNow = wholeUnitsBaseUnits(100, asset.decimals)
  let advanceReadable = true
  try {
    advanceNow = parseAmountToBaseUnits(draft.advanceAmount, asset)
  } catch {
    advanceReadable = false
  }
  const keepNow = checkFundsToKeep(
    draft.floatAmount,
    asset,
    advanceReadable ? advanceNow : null,
    (baseUnits) => formatMoney(baseUnits, asset),
  )
  const shareHint = !advanceReadable
    ? 'Enter the intended first advance first. The 5 RVD example appears once that figure can be read.'
    : keepNow.ok
    ? (() => {
        const five = fiveUnitExample({
          fundsToKeepBaseUnits: keepNow.baseUnits,
          supplierShareBps: shareBpsNow,
          capBaseUnits: advanceNow,
          decimals: asset.decimals,
        })
        return `At ${shareWords(shareBpsNow)}%, a 5 ${asset.code} sale sends ${formatMoney(five.supplierBaseUnits, asset)} to you and the shop keeps ${formatMoney(five.keptBaseUnits, asset)}.${five.reason === 'protected' ? ' This sale is protected, so the debt does not fall.' : ''}`
      })()
    : 'Fix Funds to always keep below first. The 5 RVD example appears once that figure can be read.'

  return (
    <section aria-label="Invite a shop" className="hm inv">
      <div className="hm-card account-role-banner">
        <div>
          <span className="tag active" style={{ background: '#ede9fe', color: '#6d28d9', border: '1px solid #ddd6fe' }}>
            SUPPLIER
          </span>
          <h3>Invite a shop</h3>
          <p>
            Set your terms once. Rovlo generates one code and one link. Send either to the shop owner. The shop
            reviews these exact terms and accepts or declines. The shop cannot change them.
            {merchant?.name ? ` The invite carries ${merchant.name} as the supplier.` : ''}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <a className="hm-btn hm-soft" href="#/supplier/shops">
            See your shops
          </a>
          <a className="hm-btn hm-soft" href="#/retailer/advances">
            Advance stock
          </a>
        </div>
      </div>

      {error !== null && (
        <p className="hm-banner hm-err" role="alert">
          {error}
        </p>
      )}

      {step === 'form' && (
        <form className="hm-card inv-band" onSubmit={review} noValidate>
          <h3>Your terms for this shop</h3>
          <p className="hm-hint" style={{ marginTop: 6 }}>
            Shops and invites you already have are untouched. Each invite carries its own terms.
          </p>
          <div className="hm-field-row" style={{ marginTop: 16 }}>
            <div className="hm-field">
              <label htmlFor="inv-share">Supplier share of each sale (%)</label>
              <input
                id="inv-share"
                type="number"
                min="0"
                max="100"
                step="1"
                inputMode="decimal"
                value={draft.sharePercent}
                onChange={(event) => set('sharePercent', event.target.value)}
              />
              <p className="hm-hint">{shareHint}</p>
            </div>
            <div className="hm-field">
              <label htmlFor="inv-cadence">Repayment rhythm</label>
              <select
                id="inv-cadence"
                value={draft.cadence}
                onChange={(event) => set('cadence', event.target.value as RepaymentCadence)}
              >
                {CADENCE_VALUES.map((option) => (
                  <option key={option} value={option}>
                    {CADENCE_TEXT[option]}
                  </option>
                ))}
              </select>
              <p className="hm-hint">After each sale splits at the till. Other choices gather the shares.</p>
            </div>
          </div>
          <div className="hm-field-row">
            <div className="hm-field">
              <label htmlFor="inv-advance">Intended first advance ({asset.code})</label>
              <input
                id="inv-advance"
                type="number"
                min="0"
                step="0.01"
                inputMode="decimal"
                value={draft.advanceAmount}
                onChange={(event) => set('advanceAmount', event.target.value)}
              />
              <p className="hm-hint">
                Named in the invite, recorded later with its edited amount, goods and due date. It is not debt
                until the shop confirms the stock arrived.
              </p>
            </div>
            <div className="hm-field">
              <label htmlFor="inv-goods">Goods for the first advance</label>
              <input
                id="inv-goods"
                type="text"
                autoComplete="off"
                placeholder="What stock"
                value={draft.goods}
                onChange={(event) => set('goods', event.target.value)}
              />
              <p className="hm-hint">What the first stock advance will carry.</p>
            </div>
          </div>
          <div className="hm-field">
              <label htmlFor="inv-float">Funds to always keep ({asset.code})</label>
              <input
                id="inv-float"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                aria-describedby="inv-float-help"
                aria-invalid={!keepNow.ok}
                value={draft.floatAmount}
                onChange={(event) => set('floatAmount', event.target.value)}
              />
              <p className="hm-hint" id="inv-float-help">
                Small sales stay with the shop in full. A sale at or under this amount creates no supplier share
                and the debt does not fall. The starting figure is 2 {asset.code}, so a normal 5 {asset.code}{' '}
                sale still repays part of the advance.
              </p>
              <KeepExampleBox
                rawKeep={draft.floatAmount}
                supplierShareBps={shareBpsNow}
                advanceBaseUnits={advanceNow}
                validationAdvanceBaseUnits={advanceReadable ? advanceNow : null}
                asset={asset}
              />
          </div>
          <div className="hm-field-row">
            <div className="hm-field">
              <label htmlFor="inv-expiry">Invite open for</label>
              <select
                id="inv-expiry"
                value={draft.expiryDays}
                onChange={(event) => set('expiryDays', Number(event.target.value))}
              >
                <option value={2}>48 hours</option>
                <option value={7}>7 days</option>
                <option value={30}>30 days</option>
              </select>
              <p className="hm-hint">After that the code is dead forever. Generate a brand new one if it lapses.</p>
            </div>
            <div className="hm-field">
              <label htmlFor="inv-grace">Extra days after the due date</label>
              <input
                id="inv-grace"
                type="number"
                min="0"
                step="1"
                inputMode="numeric"
                value={draft.graceDays}
                onChange={(event) => set('graceDays', event.target.value)}
              />
            </div>
          </div>
          <div className="hm-field-row">
            <div className="hm-field">
              <label htmlFor="inv-dispute">Hours to raise a problem</label>
              <input
                id="inv-dispute"
                type="number"
                min="0"
                step="1"
                inputMode="numeric"
                value={draft.disputeWindowHours}
                onChange={(event) => set('disputeWindowHours', event.target.value)}
              />
            </div>
            <div className="hm-field">
              <label htmlFor="inv-warning">No-sale check-in after (days)</label>
              <input
                id="inv-warning"
                type="number"
                min="1"
                step="1"
                inputMode="numeric"
                value={draft.warningDays}
                onChange={(event) => set('warningDays', event.target.value)}
              />
              <p className="hm-hint">
                Defaults are the real product defaults: grace 1 day, dispute window 48 hours, no-sale check-in
                after 3 days. A check-in warning is not proof of a sale or of wrongdoing.
              </p>
            </div>
          </div>
          <fieldset className="hm-trust-clauses">
            <legend>Stock clauses, all three required</legend>
            {TRUST_CLAUSES.map((clause, index) => (
              <label key={clause}>
                <input
                  type="checkbox"
                  checked={clauses[index]}
                  onChange={(event) =>
                    setClauses(clauses.map((value, i) => (i === index ? event.target.checked : value)))
                  }
                />
                <span>{clause}</span>
              </label>
            ))}
          </fieldset>
          <div className="hm-card-actions">
            <button type="submit" className="hm-btn hm-lime">
              Review what the shop will see
            </button>
          </div>
        </form>
      )}

      {step === 'review' && built !== null && (
        <div className="hm-card inv-band">
          <span className="hm-tag hm-example">What the shop will see</span>
          <h3 style={{ marginTop: 12 }}>Review these terms</h3>
          <p className="hm-hint">
            This is the exact screen the shop reviews before accepting. Nothing here is hidden from them.
          </p>
          <InviteTermsRows
            terms={built.terms}
            warningDays={built.warningDays}
            intendedAdvanceBaseUnits={built.intendedAdvanceBaseUnits}
            intendedGoods={draft.goods.trim()}
            asset={asset}
          />
          <div className="hm-kv">
            <span>Invite open for</span>
            <b>{draft.expiryDays === 2 ? '48 hours' : `${draft.expiryDays} days`}</b>
          </div>
          <StockClausesList />
          <p className="hm-terms-note">
            Going back keeps every value above, including the expiry choice. Generating creates one code and one
            link for this shop only.
          </p>
          <div className="hm-card-actions">
            <button type="button" className="hm-btn hm-soft" disabled={busy} onClick={() => setStep('form')}>
              Back
            </button>
            <button type="button" className="hm-btn hm-lime" disabled={busy} onClick={() => void generate()}>
              {busy ? 'Generating…' : 'Generate code and link'}
            </button>
          </div>
        </div>
      )}

      {step === 'sent' && sent !== null && sentNow !== null && (
        <div className="hm-card inv-band">
          {sentNow.status === 'accepted' ? (
            <>
              <span className="hm-tag hm-active">Accepted</span>
              <h3 style={{ marginTop: 12 }}>The shop accepted your terms</h3>
              <p className="hm-hint">
                The partnership is open on the terms you set, Funds to always keep{' '}
                {formatMoney(sentNow.terms.floatProtectionBaseUnits, sentNow.asset)} included. Advance stock next,
                with the edited amount, goods and due date. Debt starts only when the shop confirms the stock
                arrived.
              </p>
              <div className="hm-card-actions">
                <button type="button" className="hm-btn hm-lime" onClick={() => advanceFor(sentNow)}>
                  Advance stock
                </button>
                <button type="button" className="hm-btn hm-soft" onClick={inviteAnother}>
                  Invite another shop
                </button>
                <a className="hm-btn hm-soft" href="#/supplier/shops">
                  See your shops
                </a>
              </div>
            </>
          ) : sentNow.status === 'waiting' ? (
            <>
              <span className="hm-tag hm-waiting">Waiting for the shop</span>
              <h3 style={{ marginTop: 12 }}>Send this to the shop owner</h3>
              <p className="hm-hint">
                One use only. Open until {shortDateTime(sentNow.expiresAt)}. The shop pastes the code or opens the
                link, reviews your terms and accepts. This screen checks every few seconds while it is open, so
                acceptance appears here on its own.
              </p>
              <div className="inv-code" aria-label="Invite code">
                {sent.code}
              </div>
              <div className="inv-link">{joinLinkFor(sent.code)}</div>
              <p className="hm-hint">
                The code is shown once, here. Copy or share it now. If it is lost, revoke this invite below and
                generate a brand new code.
              </p>
              <div className="hm-card-actions">
                <button type="button" className="hm-btn hm-lime" onClick={() => void copyText(sent.code, 'Invite code copied.')}>
                  Copy code
                </button>
                <button
                  type="button"
                  className="hm-btn hm-soft"
                  onClick={() => void copyText(joinLinkFor(sent.code), 'Join link copied.')}
                >
                  Copy join link
                </button>
                <button type="button" className="hm-btn hm-soft" onClick={() => void shareInvite(sent.code)}>
                  Share invite
                </button>
                <button type="button" className="hm-btn hm-soft" onClick={inviteAnother}>
                  Invite another shop
                </button>
              </div>
            </>
          ) : (
            <>
              <span className="hm-tag hm-paused">{inviteStatusWords(sentNow)}</span>
              <h3 style={{ marginTop: 12 }}>This invite is dead</h3>
              <p className="hm-hint">
                {sentNow.status === 'declined'
                  ? 'The shop declined these terms. That code stays dead forever.'
                  : sentNow.status === 'expired'
                    ? 'The open time ran out before acceptance. That code stays dead forever.'
                    : 'You revoked this invite. That code stays dead forever.'}{' '}
                Generate a brand new code on the same terms, or invite with new terms.
              </p>
              <div className="hm-card-actions">
                <button
                  type="button"
                  className="hm-btn hm-lime"
                  disabled={regenerating === sentNow.id}
                  onClick={() => void regenerate(sentNow)}
                >
                  {regenerating === sentNow.id ? 'Generating…' : 'Generate a brand new code'}
                </button>
                <button type="button" className="hm-btn hm-soft" onClick={inviteAnother}>
                  Invite with new terms
                </button>
              </div>
            </>
          )}
          <h3 style={{ marginTop: 22 }}>Terms on this invite</h3>
          <InviteTermsRows
            terms={sentNow.terms}
            warningDays={sentNow.trustWarningDays}
            intendedAdvanceBaseUnits={sentNow.intendedAdvanceBaseUnits}
            intendedGoods={sentNow.intendedGoods}
            asset={sentNow.asset}
          />
          <StockClausesList />
        </div>
      )}

      <div className="inv-divider" aria-hidden="true">
        <span className="inv-dots" />
        <span className="inv-leg">r</span>
        <span className="inv-dot" />
        <span className="inv-dots" />
      </div>

      <div className="hm-card inv-band">
        <div className="hm-intro" style={{ marginBottom: 6 }}>
          <div>
            <h3>Your invites</h3>
            <p>Waiting, accepted and dead invites, newest first. This list updates on its own while you watch it.</p>
          </div>
          <button type="button" className="hm-btn hm-lime" onClick={inviteAnother}>
            Invite another shop
          </button>
        </div>
        {invitesLive.status === 'loading' && invites.length === 0 && <p className="hm-hint">Loading your invites…</p>}
        {invitesLive.status === 'error' && invites.length === 0 && (
          <>
            <p className="hm-hint" role="alert">
              Your invites could not be loaded. Nothing was changed.
            </p>
            <div className="hm-card-actions">
              <button type="button" className="hm-btn hm-soft" onClick={invitesLive.reload}>
                Try again
              </button>
            </div>
          </>
        )}
        {invitesLive.status === 'ready' && invites.length === 0 && (
          <p className="hm-hint">No invites yet. Generate your first code above and send it to a shop owner.</p>
        )}
        {invites.map((invite) => (
          <div className="hm-kv inv-row" key={invite.id}>
            <span>
              Code ending {invite.codeHint} · {shareWords(invite.terms.supplierShareBps)}% share · Funds to
              always keep {formatMoney(invite.terms.floatProtectionBaseUnits, invite.asset)} · intended{' '}
              {formatMoney(invite.intendedAdvanceBaseUnits, invite.asset)}
              {invite.intendedGoods ? ` of ${invite.intendedGoods}` : ''} ·{' '}
              {invite.status === 'waiting'
                ? `open until ${shortDateTime(invite.expiresAt)}`
                : `sent ${shortDateTime(invite.createdAt)}`}
            </span>
            <span className="inv-row-actions">
              <span className={`hm-tag ${inviteTagClass(invite)}`}>{inviteStatusWords(invite)}</span>
              {invite.status === 'waiting' && (
                <button type="button" className="hm-btn hm-soft hm-small" onClick={() => setRevoking(invite)}>
                  Revoke
                </button>
              )}
              {invite.status === 'accepted' && (
                <button type="button" className="hm-btn hm-lime hm-small" onClick={() => advanceFor(invite)}>
                  Advance stock
                </button>
              )}
              {(invite.status === 'revoked' || invite.status === 'declined' || invite.status === 'expired') && (
                <button
                  type="button"
                  className="hm-btn hm-soft hm-small"
                  disabled={regenerating === invite.id}
                  onClick={() => void regenerate(invite)}
                >
                  {regenerating === invite.id ? 'Generating…' : 'Generate a brand new code'}
                </button>
              )}
            </span>
          </div>
        ))}
      </div>

      {revoking !== null && (
        <ConfirmSheet
          title="Revoke this invite?"
          body="The code dies at once and stays dead forever. The shop will read that it was revoked if they paste it. You can generate a brand new code on the same terms."
          confirmLabel="Revoke invite"
          busy={busy}
          onCancel={() => setRevoking(null)}
          onConfirm={() => void revoke(revoking)}
        />
      )}
      <TestnetNote />
    </section>
  )
}

// The review step reads the same figures the form validated,
// without writing an error over the review.
function buildTermsQuiet(
  draft: InviteDraft,
  asset: ReturnType<typeof defaultAsset>,
): { terms: Terms; warningDays: number; intendedAdvanceBaseUnits: string } | null {
  try {
    const share = Number(draft.sharePercent)
    if (!Number.isFinite(share) || share < 0 || share > 100) return null
    const intendedAdvanceBaseUnits = parseAmountToBaseUnits(draft.advanceAmount, asset)
    const keepCheck = checkFundsToKeep(draft.floatAmount, asset, intendedAdvanceBaseUnits, (baseUnits) =>
      formatMoney(baseUnits, asset),
    )
    if (!keepCheck.ok) return null
    return {
      terms: {
        cadence: draft.cadence,
        supplierShareBps: Math.round(share * 100),
        floatProtectionBaseUnits: keepCheck.baseUnits,
        graceDays: Number(draft.graceDays),
        disputeWindowHours: Number(draft.disputeWindowHours),
      },
      warningDays: Number(draft.warningDays),
      intendedAdvanceBaseUnits,
    }
  } catch {
    return null
  }
}

// Shop side: paste the supplier code once, review the supplier
// and the exact terms, then accept or decline. Nothing here
// creates terms.
export function ShopInviteEntry({
  initialCode = '',
  autoPreview = false,
  onAccepted,
}: {
  initialCode?: string
  autoPreview?: boolean
  onAccepted?: () => void
}) {
  const [code, setCode] = useState(initialCode)
  const [preview, setPreview] = useState<ShopInvitePreview | null>(null)
  const [clauses, setClauses] = useState<boolean[]>([false, false, false])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'preview' | 'accept' | 'decline' | null>(null)
  const [done, setDone] = useState<'accepted' | 'declined' | null>(null)
  const [declineOpen, setDeclineOpen] = useState(false)
  const acceptKey = useRef(newIdempotencyKey())
  const declineKey = useRef(newIdempotencyKey())
  const previewedFor = useRef<string | null>(null)

  async function runPreview(raw: string) {
    const cleaned = cleanInviteCode(raw)
    if (cleaned.length === 0) {
      setError('Paste the invite code your supplier sent you, then review the terms.')
      return
    }
    setBusy('preview')
    setError(null)
    setDone(null)
    try {
      const answer = await client.previewShopInvite(cleaned)
      setCode(cleaned)
      setPreview(answer)
      setClauses([false, false, false])
      acceptKey.current = newIdempotencyKey()
      declineKey.current = newIdempotencyKey()
    } catch (caught: unknown) {
      setPreview(null)
      setError(inviteErrorCopy(caught))
    } finally {
      setBusy(null)
    }
  }

  useEffect(() => {
    if (!autoPreview || initialCode.length === 0) return
    if (previewedFor.current === initialCode) return
    previewedFor.current = initialCode
    void runPreview(initialCode)
    // The join link previews once on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPreview, initialCode])

  async function accept() {
    if (!preview) return
    if (!clauses.every(Boolean)) {
      setError('Agree all three stock clauses before accepting. They are part of these terms.')
      return
    }
    setBusy('accept')
    setError(null)
    try {
      const answer = await client.acceptShopInvite(
        cleanInviteCode(code),
        { ...TRUST_TERMS, warningDays: preview.invite.trustWarningDays },
        acceptKey.current,
      )
      pointers.setRelationshipId(answer.relationship.id)
      setDone('accepted')
      setPreview(null)
      showToast('Supplier connected. The agreed terms now stand.')
      onAccepted?.()
    } catch (caught: unknown) {
      setError(inviteErrorCopy(caught))
    } finally {
      setBusy(null)
    }
  }

  async function decline() {
    if (!preview) return
    setBusy('decline')
    setError(null)
    try {
      await client.declineShopInvite(cleanInviteCode(code), declineKey.current)
      setDone('declined')
      setPreview(null)
      showToast('Invite declined. Nothing is owed.')
    } catch (caught: unknown) {
      setError(inviteErrorCopy(caught))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="hm-card inv-band" aria-label="Enter supplier invite code">
      <h3>Enter supplier invite code</h3>
      <p className="hm-hint" style={{ marginTop: 6 }}>
        Your supplier sends the code or the join link. Paste it once, review the supplier and every term, then
        accept or decline. Looking uses nothing up.
      </p>
      {error !== null && (
        <p className="hm-banner hm-err" role="alert" style={{ marginTop: 14 }}>
          {error}
        </p>
      )}
      {done === 'accepted' && (
        <>
          <p className="hm-banner hm-ok" role="status" style={{ marginTop: 14 }}>
            You are connected. Your supplier, the agreed terms and the intended first advance now stand on your
            Partners screen. Debt starts only when stock arrives and you confirm it.
          </p>
          <div className="hm-card-actions">
            <a className="hm-btn hm-lime" href="#/retailer/relationships">
              See your supplier
            </a>
            <a className="hm-btn hm-soft" href="#/retailer/advances">
              Stock advances
            </a>
          </div>
        </>
      )}
      {done === 'declined' && (
        <>
          <p className="hm-banner hm-ok" role="status" style={{ marginTop: 14 }}>
            You declined these terms. That code is dead now and nothing is owed. If you change your mind, ask
            your supplier for a fresh code.
          </p>
          <div className="hm-card-actions">
            <button
              type="button"
              className="hm-btn hm-soft"
              onClick={() => {
                setDone(null)
                setCode('')
              }}
            >
              Enter another code
            </button>
          </div>
        </>
      )}
      {done === null && preview === null && (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void runPreview(code)
          }}
          noValidate
        >
          <div className="hm-field" style={{ marginTop: 16 }}>
            <label htmlFor="shop-invite-code">Supplier invite code</label>
            <input
              id="shop-invite-code"
              type="text"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="Paste the code or join link"
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
            <p className="hm-hint">Paste the code, or the whole join link. Either one works.</p>
          </div>
          <div className="hm-card-actions">
            <button type="submit" className="hm-btn hm-lime" disabled={busy !== null}>
              {busy === 'preview' ? 'Checking…' : 'Review invite'}
            </button>
            {error !== null && code.trim().length > 0 && (
              <button
                type="button"
                className="hm-btn hm-soft"
                disabled={busy !== null}
                onClick={() => {
                  setCode('')
                  setError(null)
                }}
              >
                Enter another code
              </button>
            )}
          </div>
        </form>
      )}
      {done === null && preview !== null && (
        <>
          <div className="hm-kv-wrap" style={{ marginTop: 16 }}>
            <div className="hm-kv">
              <span>Supplier</span>
              <b>{preview.supplier.name}</b>
            </div>
            {preview.supplier.supplies && (
              <div className="hm-kv">
                <span>Supplies</span>
                <b>{preview.supplier.supplies}</b>
              </div>
            )}
            <div className="hm-kv">
              <span>Invite open until</span>
              <b>{shortDateTime(preview.invite.expiresAt)}</b>
            </div>
          </div>
          <InviteTermsRows
            terms={preview.invite.terms}
            warningDays={preview.invite.trustWarningDays}
            intendedAdvanceBaseUnits={preview.invite.intendedAdvanceBaseUnits}
            intendedGoods={preview.invite.intendedGoods}
            asset={preview.invite.asset}
          />
          {(() => {
            const previewAsset = preview.invite.asset
            const five = fiveUnitExample({
              fundsToKeepBaseUnits: preview.invite.terms.floatProtectionBaseUnits,
              supplierShareBps: preview.invite.terms.supplierShareBps,
              capBaseUnits: preview.invite.intendedAdvanceBaseUnits,
              decimals: previewAsset.decimals,
            })
            const keepWords = formatMoney(preview.invite.terms.floatProtectionBaseUnits, previewAsset)
            return (
              <p className="hm-terms-note">
                {five.reason === 'protected' ? (
                  <>
                    On a 5 {previewAsset.code} sale you keep the full{' '}
                    {formatMoney(five.keptBaseUnits, previewAsset)} and the supplier share is{' '}
                    {formatMoney(five.supplierBaseUnits, previewAsset)}, because Funds to always keep is{' '}
                    {keepWords} and sales of {keepWords} or less are protected in full. The debt does not fall
                    on those sales.
                  </>
                ) : (
                  <>
                    On every 5 {previewAsset.code} sale you keep {formatMoney(five.keptBaseUnits, previewAsset)}{' '}
                    and the supplier share is {formatMoney(five.supplierBaseUnits, previewAsset)}, so a{' '}
                    {formatMoney(preview.invite.intendedAdvanceBaseUnits, previewAsset)} debt falls to{' '}
                    {formatMoney(five.debtAfterSettlementBaseUnits, previewAsset)} once the share settles. Sales
                    of {keepWords} or less are protected in full and the debt does not fall on them.
                  </>
                )}{' '}
                The intended {formatMoney(preview.invite.intendedAdvanceBaseUnits, previewAsset)} advance becomes
                debt only after stock arrives and you confirm it.
              </p>
            )
          })()}
          <fieldset className="hm-trust-clauses">
            <legend>Stock clauses, agree all three to accept</legend>
            {TRUST_CLAUSES.map((clause, index) => (
              <label key={clause}>
                <input
                  type="checkbox"
                  checked={clauses[index]}
                  onChange={(event) =>
                    setClauses(clauses.map((value, i) => (i === index ? event.target.checked : value)))
                  }
                />
                <span>{clause}</span>
              </label>
            ))}
          </fieldset>
          <div className="hm-card-actions">
            <button type="button" className="hm-btn hm-lime" disabled={busy !== null} onClick={() => void accept()}>
              {busy === 'accept' ? 'Accepting…' : 'Accept these terms'}
            </button>
            <button
              type="button"
              className="hm-btn hm-soft"
              disabled={busy !== null}
              onClick={() => setDeclineOpen(true)}
            >
              {busy === 'decline' ? 'Declining…' : 'Decline'}
            </button>
            <button
              type="button"
              className="hm-btn hm-soft"
              disabled={busy !== null}
              onClick={() => {
                setPreview(null)
                setError(null)
              }}
            >
              Use a different code
            </button>
          </div>
        </>
      )}
      {declineOpen && preview !== null && (
        <ConfirmSheet
          title="Decline these terms?"
          body="The code dies and nothing is owed. If you change your mind, your supplier can send a fresh code."
          confirmLabel="Decline"
          busy={busy === 'decline'}
          danger
          onCancel={() => setDeclineOpen(false)}
          onConfirm={() => {
            setDeclineOpen(false)
            void decline()
          }}
        />
      )}
    </div>
  )
}

// The join link, however a person meets it. Signed out, it asks
// for shop registration or sign in first, then shows the terms.
// A supplier account is refused in plain words and the invite
// stays live. A shop account goes straight to the review, where
// a dead link shows its true state, expired included.
export function JoinPage({ code }: { code: string }) {
  const { merchant, signedIn } = useSession()

  function goAuth(mode: 'register' | 'signin') {
    try {
      window.sessionStorage.setItem('rovlo-register-role', 'shop')
      window.sessionStorage.setItem('rovlo.returnTo', `#/join/${encodeURIComponent(code)}`)
    } catch {
      // Storage blocked: registration still works, the return is lost.
    }
    window.location.hash = mode === 'register' ? '#/register' : '#/signin'
  }

  if (!signedIn) {
    return (
      <section aria-label="Supplier invite" className="hm inv inv-join">
        <div className="hm-card inv-band">
          <span className="hm-tag hm-example">Supplier invite</span>
          <h3 style={{ marginTop: 12 }}>You opened a supplier invite link</h3>
          <p className="hm-hint">
            Register your shop or sign in as a shop owner, then the supplier and the full terms show here before
            anything is agreed. Looking uses nothing up, and no debt starts from opening this link.
          </p>
          <div className="hm-card-actions">
            <button type="button" className="hm-btn hm-lime" onClick={() => goAuth('register')}>
              Register my shop
            </button>
            <button type="button" className="hm-btn hm-soft" onClick={() => goAuth('signin')}>
              Sign in as shop owner
            </button>
          </div>
          <p className="hm-terms-note">
            This link is for a shop account. If you are the supplier who sent it, sign in as the supplier and
            open Invite a shop to see the waiting invite.
          </p>
        </div>
        <TestnetNote />
      </section>
    )
  }

  if (merchant?.accountRole === 'supplier') {
    return (
      <section aria-label="Supplier invite" className="hm inv">
        <div className="hm-card inv-band">
          <span className="hm-tag hm-paused">Supplier account</span>
          <h3 style={{ marginTop: 12 }}>This is a supplier account</h3>
          <p className="hm-hint">
            Supplier accounts send invites. They cannot accept one, not even their own link. The invite stays
            live and unused. Sign in with a shop account to paste a supplier code.
          </p>
          <div className="hm-card-actions">
            <a className="hm-btn hm-lime" href="#/retailer">
              Back to supplier home
            </a>
            <a className="hm-btn hm-soft" href="#/supplier/invite">
              Open Invite a shop
            </a>
          </div>
        </div>
        <TestnetNote />
      </section>
    )
  }

  return (
    <section aria-label="Supplier invite" className="hm inv">
      <ShopInviteEntry initialCode={code} autoPreview />
      <TestnetNote />
    </section>
  )
}
