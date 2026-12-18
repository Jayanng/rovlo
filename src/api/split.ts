// The one split rule, shared by every screen that previews,
// explains, or records a sale split. Money is whole base units
// in BigInt, as everywhere in the app.
//
// The rule, in plain words: a sale at or under Funds to always
// keep is protected in full. The supplier share is 0, the shop
// keeps the full amount, and the debt does not fall. A sale over
// that line splits on the whole amount: the supplier share is
// the agreed percent of the whole sale, rounded down to the
// nearest 0.001 of the asset, and never more than the debt
// still open. The remainder stays with the shop. When no debt
// is open, nothing is owed and the shop keeps the full amount.
//
// This file carries no imports, so the node test runner can read
// it directly, the same way it reads paylink.ts.

export const DEFAULT_FUNDS_TO_KEEP = '2'
export const TERMS_PROPOSAL_OPEN_DAYS = 7

export interface SplitAsset {
  code: string
  decimals: number
}

export type SplitReason = 'normal' | 'protected' | 'capped' | 'nodebt' | 'rounded' | 'none'

export interface SaleSplit {
  reason: SplitReason
  supplierBaseUnits: string
  keptBaseUnits: string
  // The debt once this share has settled. While the share is
  // Due, the debt on record still stands at the figure before
  // the sale, and the screens say both figures plainly.
  debtAfterSettlementBaseUnits: string
}

function toBig(value: string | bigint | null | undefined): bigint {
  if (typeof value === 'bigint') return value
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim())
  return 0n
}

// The supplier share rounds down to the nearest 0.001 of the
// asset. In base units that step is 10 to the power of
// decimals minus 3, and never less than one base unit.
export function shareQuantumBaseUnits(decimals: number): bigint {
  return decimals >= 3 ? 10n ** BigInt(decimals - 3) : 1n
}

export function splitSale(input: {
  amountBaseUnits: string
  fundsToKeepBaseUnits: string
  supplierShareBps: number
  debtBaseUnits: string
  // The advance balance still uncommitted, when it differs from
  // the debt still open because earlier shares are recorded and
  // Due. The recorded share is capped by this figure, while the
  // debt figures beside it still read from the debt still open.
  capBaseUnits?: string
  decimals: number
}): SaleSplit {
  const amount = toBig(input.amountBaseUnits)
  const keep = toBig(input.fundsToKeepBaseUnits)
  const debt = toBig(input.debtBaseUnits)
  const cap = input.capBaseUnits === undefined ? debt : toBig(input.capBaseUnits)
  const bps = BigInt(Math.max(0, Math.min(10000, Math.round(input.supplierShareBps || 0))))
  if (amount <= 0n) {
    return {
      reason: 'none',
      supplierBaseUnits: '0',
      keptBaseUnits: '0',
      debtAfterSettlementBaseUnits: (debt > 0n ? debt : 0n).toString(),
    }
  }
  if (cap <= 0n) {
    return {
      reason: 'nodebt',
      supplierBaseUnits: '0',
      keptBaseUnits: amount.toString(),
      debtAfterSettlementBaseUnits: (debt > 0n ? debt : 0n).toString(),
    }
  }
  if (amount <= keep) {
    return {
      reason: 'protected',
      supplierBaseUnits: '0',
      keptBaseUnits: amount.toString(),
      debtAfterSettlementBaseUnits: debt.toString(),
    }
  }
  if (bps === 0n) {
    return {
      reason: 'none',
      supplierBaseUnits: '0',
      keptBaseUnits: amount.toString(),
      debtAfterSettlementBaseUnits: debt.toString(),
    }
  }
  const quantum = shareQuantumBaseUnits(input.decimals)
  const raw = ((amount * bps) / 10000n / quantum) * quantum
  if (raw === 0n) {
    return {
      reason: 'rounded',
      supplierBaseUnits: '0',
      keptBaseUnits: amount.toString(),
      debtAfterSettlementBaseUnits: debt.toString(),
    }
  }
  if (raw >= cap) {
    return {
      reason: 'capped',
      supplierBaseUnits: cap.toString(),
      keptBaseUnits: (amount - cap).toString(),
      debtAfterSettlementBaseUnits: (debt - cap).toString(),
    }
  }
  return {
    reason: 'normal',
    supplierBaseUnits: raw.toString(),
    keptBaseUnits: (amount - raw).toString(),
    debtAfterSettlementBaseUnits: (debt - raw).toString(),
  }
}

// Whole units of the asset in base units, for the worked
// examples the screens show, such as a 5 RVD sale.
export function wholeUnitsBaseUnits(units: number, decimals: number): string {
  return (BigInt(units) * 10n ** BigInt(decimals)).toString()
}

// The 5 unit example on a set of terms, capped by the advance
// or debt named, so it never promises a share larger than the
// amount left to repay.
export function fiveUnitExample(input: {
  fundsToKeepBaseUnits: string
  supplierShareBps: number
  capBaseUnits: string
  debtBaseUnits?: string
  decimals: number
}): SaleSplit {
  return splitSale({
    amountBaseUnits: wholeUnitsBaseUnits(5, input.decimals),
    fundsToKeepBaseUnits: input.fundsToKeepBaseUnits,
    supplierShareBps: input.supplierShareBps,
    debtBaseUnits: input.debtBaseUnits ?? input.capBaseUnits,
    capBaseUnits: input.capBaseUnits,
    decimals: input.decimals,
  })
}

// The advance balance still uncommitted: confirmed advances
// minus every share already recorded against them. This is the
// cap a new share is recorded under, which can sit below the
// debt still open while earlier shares are Due.
// Cap and debt for a worked example on a live relationship. With
// debt still open both figures are the real ones. With no debt
// open the example runs on a named 100 unit advance, the same
// hypothetical the terms screens have always shown, and the
// words beside it name that figure where a debt is stated.
export function exampleCapDebt(
  balances: {
    totalAdvancesConfirmed: string
    totalObligations: string
    advanceBalanceRemaining: string
  },
  decimals: number,
): { capBaseUnits: string; debtBaseUnits: string } {
  if (BigInt(balances.advanceBalanceRemaining) > 0n) {
    return {
      capBaseUnits: uncommittedBaseUnits(balances),
      debtBaseUnits: balances.advanceBalanceRemaining,
    }
  }
  const example = wholeUnitsBaseUnits(100, decimals)
  return { capBaseUnits: example, debtBaseUnits: example }
}

export function uncommittedBaseUnits(balances: {
  totalAdvancesConfirmed: string
  totalObligations: string
}): string {
  const left = toBig(balances.totalAdvancesConfirmed) - toBig(balances.totalObligations)
  return (left > 0n ? left : 0n).toString()
}

// What state the supplier share reads in once the sale is paid.
// A per-sale payment code share settles as the sale lands, so it
// reads Settled once confirmed. A cash share, and a share on
// any other repayment rhythm, reads Due until it is paid or
// settles on its rhythm. A share of 0 owes nothing.
export type ShareStateWord = 'Settled' | 'Due' | 'Nothing owed'

export function shareStateWord(input: {
  supplierBaseUnits: string
  paymentMethod: 'fiber' | 'cash'
  cadence: string
}): ShareStateWord {
  if (toBig(input.supplierBaseUnits) <= 0n) return 'Nothing owed'
  if (input.paymentMethod === 'cash' || input.cadence !== 'per_sale') return 'Due'
  return 'Settled'
}

// Funds to always keep, read from what a person typed. Empty
// never silently means 0, and never silently keeps an older
// figure: the form asks for a number, and typing 0 is allowed
// and explained. Words, a figure under 0, more than two decimal
// places, and a figure larger than the advance are refused in
// plain words.
export type FundsToKeepCheck =
  | { ok: true; baseUnits: string }
  | { ok: false; error: string }

export function checkFundsToKeep(
  raw: string,
  asset: SplitAsset,
  advanceBaseUnits?: string | null,
  formatAdvance?: (baseUnits: string) => string,
): FundsToKeepCheck {
  const text = String(raw ?? '').trim()
  if (text.length === 0) {
    return { ok: false, error: 'Enter Funds to always keep. Type 0 to protect no sale.' }
  }
  if (!/^-?\d+(\.\d+)?$/.test(text)) {
    return {
      ok: false,
      error: 'Funds to always keep is a number, like 2 or 2.5. Letters and symbols cannot be read.',
    }
  }
  const negative = text.startsWith('-')
  const [whole, fraction = ''] = text.replace(/^-/, '').split('.')
  if (negative && (BigInt(whole) > 0n || /[1-9]/.test(fraction))) {
    return { ok: false, error: 'Funds to always keep cannot be under 0. Type 0 to protect no sale.' }
  }
  if (fraction.length > 2) {
    return { ok: false, error: 'Funds to always keep takes at most two decimal places, like 2.50.' }
  }
  if (fraction.length > asset.decimals && /[1-9]/.test(fraction.slice(asset.decimals))) {
    return { ok: false, error: 'Funds to always keep takes at most two decimal places, like 2.50.' }
  }
  const baseUnits =
    BigInt(whole) * 10n ** BigInt(asset.decimals) +
    BigInt(fraction.slice(0, asset.decimals).padEnd(asset.decimals, '0') || '0')
  if (baseUnits > 100000n * 10n ** BigInt(asset.decimals)) {
    return { ok: false, error: 'That figure is too large to be Funds to always keep. Check it and try again.' }
  }
  const advance = advanceBaseUnits ? toBig(advanceBaseUnits) : 0n
  if (advance > 0n && baseUnits > advance) {
    const advanceWords = formatAdvance ? formatAdvance(advance.toString()) : `${advance.toString()} base units`
    return {
      ok: false,
      error: `Funds to always keep is larger than the ${advanceWords} advance. No sale could ever repay it. Lower it to ${advanceWords} or less.`,
    }
  }
  return { ok: true, baseUnits: baseUnits.toString() }
}

// Base units back to the plain figure a form field carries,
// without the asset code, so a current amount can sit in the
// field ready to edit.
export function baseUnitsToField(baseUnits: string, decimals: number): string {
  const units = toBig(baseUnits)
  const scale = 10n ** BigInt(decimals)
  const whole = units / scale
  const rest = units % scale
  if (rest === 0n) return whole.toString()
  const fraction = rest.toString().padStart(decimals, '0').replace(/0+$/, '')
  return `${whole.toString()}.${fraction}`
}

// The live example under the Funds to always keep field: the
// same figures whichever form carries it, invite or terms
// change, worked from what is typed right now.
export interface KeepExample {
  check: FundsToKeepCheck
  five: SaleSplit | null
  three: SaleSplit | null
  one: SaleSplit | null
}

export function keepExample(input: {
  rawKeep: string
  supplierShareBps: number
  advanceBaseUnits: string
  // The advance the figure is checked against, when it differs
  // from the advance the example sales run against. A terms
  // change with no advance yet checks against nothing, while
  // the example still runs on a named advance.
  validationAdvanceBaseUnits?: string | null
  asset: SplitAsset
  formatAdvance?: (baseUnits: string) => string
}): KeepExample {
  const check = checkFundsToKeep(
    input.rawKeep,
    input.asset,
    input.validationAdvanceBaseUnits === undefined ? input.advanceBaseUnits : input.validationAdvanceBaseUnits,
    input.formatAdvance,
  )
  if (!check.ok) return { check, five: null, three: null, one: null }
  const at = (units: number) =>
    splitSale({
      amountBaseUnits: wholeUnitsBaseUnits(units, input.asset.decimals),
      fundsToKeepBaseUnits: check.baseUnits,
      supplierShareBps: input.supplierShareBps,
      debtBaseUnits: input.advanceBaseUnits,
      decimals: input.asset.decimals,
    })
  return { check, five: at(5), three: at(3), one: at(1) }
}

// ----------------------------------------------------------------
// Reading the split reason back off a recorded sale.
//
// The record of a sale carries the reason its share came out as
// it did, so a sale made under older terms still explains
// itself after the terms change. The screens read that snapshot
// first and fall back to the figures on the record itself. The
// field names read here are the ones the service is expected to
// carry; older records without them still read honestly from
// the amount, the share, and the state.
// ----------------------------------------------------------------

export interface SplitSnapshot {
  reason: SplitReason | null
  fundsToKeepBaseUnits: string | null
  debtBeforeBaseUnits: string | null
  debtAfterSettlementBaseUnits: string | null
  supplierShareBps: number | null
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function textField(sources: Record<string, unknown>[], keys: string[]): string | null {
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key]
      if (typeof value === 'string' && value.length > 0) return value
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    }
  }
  return null
}

function baseUnitsField(sources: Record<string, unknown>[], keys: string[]): string | null {
  const value = textField(sources, keys)
  return value !== null && /^\d+$/.test(value) ? value : null
}

export function normalizeSplitReason(value: unknown): SplitReason | null {
  if (typeof value !== 'string') return null
  const word = value.trim().toLowerCase().replace(/[\s-]+/g, '_')
  if (word === 'protected' || word === 'float_protected' || word === 'funds_to_keep' || word === 'waived_protected') {
    return 'protected'
  }
  if (word === 'capped' || word === 'debt_capped' || word === 'advance_capped') return 'capped'
  if (word === 'nodebt' || word === 'no_debt' || word === 'nothing_owed' || word === 'advance_repaid') return 'nodebt'
  if (word === 'rounded' || word === 'rounded_to_zero' || word === 'rounds_to_zero') return 'rounded'
  if (word === 'zero_share') return 'none'
  if (word === 'normal' || word === 'split') return 'normal'
  return null
}

// Reads the split snapshot off a receipt, an obligation, or any
// record that nests one under obligation or split.
export function readSplitSnapshot(value: unknown): SplitSnapshot {
  const root = recordOf(value)
  const sources = [root, recordOf(root.obligation), recordOf(root.split), recordOf(root.obligationSplit)]
  const reasonText = textField(sources, ['splitReason', 'reason', 'shareReason', 'obligationReason'])
  const bpsText = textField(sources, ['supplierShareBps', 'shareBps'])
  const bps = bpsText !== null && /^\d+$/.test(bpsText) ? Number(bpsText) : null
  return {
    reason: normalizeSplitReason(reasonText),
    fundsToKeepBaseUnits: baseUnitsField(sources, [
      'floatProtectionBaseUnits',
      'fundsToKeepBaseUnits',
      'fundsToAlwaysKeepBaseUnits',
      'keepBaseUnits',
    ]),
    debtBeforeBaseUnits: baseUnitsField(sources, [
      'debtBeforeBaseUnits',
      'advanceBalanceBeforeBaseUnits',
      'debtBeforeSaleBaseUnits',
    ]),
    debtAfterSettlementBaseUnits: baseUnitsField(sources, [
      'debtAfterSettlementBaseUnits',
      'debtAfterBaseUnits',
      'advanceBalanceAfterBaseUnits',
      'debtAfterSaleBaseUnits',
    ]),
    supplierShareBps: bps,
  }
}

// The reason a recorded share came out as it did, from the
// snapshot when the record carries one, and otherwise from the
// figures on the record: a share of 0 that reads Nothing owed
// on a sale at or under the Funds to always keep on record is
// protected, and a share of 0 with no debt behind it owes
// nothing because the advance is repaid.
export function recordedSplitReason(input: {
  amountBaseUnits: string
  supplierBaseUnits: string
  state: string
  snapshot: SplitSnapshot
  currentFundsToKeepBaseUnits?: string | null
}): SplitReason {
  const explicit = normalizeSplitReason(input.snapshot.reason)
  if (explicit !== null) return explicit
  const amount = toBig(input.amountBaseUnits)
  const supplier = toBig(input.supplierBaseUnits)
  if (supplier > 0n) {
    const debtBefore = input.snapshot.debtBeforeBaseUnits
    if (debtBefore !== null && supplier >= toBig(debtBefore) && toBig(debtBefore) > 0n) return 'capped'
    return 'normal'
  }
  const keepText = input.snapshot.fundsToKeepBaseUnits ?? input.currentFundsToKeepBaseUnits ?? null
  if (keepText !== null && amount > 0n && amount <= toBig(keepText)) return 'protected'
  if (input.snapshot.debtBeforeBaseUnits !== null && toBig(input.snapshot.debtBeforeBaseUnits) <= 0n) {
    return 'nodebt'
  }
  // A share of 0 that reads Nothing owed, with no snapshot on
  // the record, is a protected sale from before the snapshot
  // existed, made under the terms of its day. It keeps that
  // explanation even after the terms change.
  if (input.state === 'Waived') return 'protected'
  return 'normal'
}

// ----------------------------------------------------------------
// Terms proposals.
//
// A proposal waits for the other side, and the current terms
// keep applying while it waits. The other side confirms or
// declines. A waiting proposal expires after the open time, and
// a newer proposal replaces the one still waiting. These
// readers take the proposal record as the service returns it,
// in whichever wrapping it arrives, and name its state in the
// words the screens use.
// ----------------------------------------------------------------

export type TermsProposalState = 'waiting' | 'applied' | 'declined' | 'expired' | 'replaced'

export function normalizeTermsProposalState(value: unknown): TermsProposalState {
  if (typeof value !== 'string') return 'waiting'
  const word = value.trim().toLowerCase()
  if (word === 'applied' || word === 'confirmed' || word === 'accepted') return 'applied'
  if (word === 'declined' || word === 'rejected') return 'declined'
  if (word === 'expired') return 'expired'
  if (word === 'superseded' || word === 'replaced') return 'replaced'
  return 'waiting'
}

export function termsProposalStateWords(state: TermsProposalState): string {
  switch (state) {
    case 'applied':
      return 'Confirmed by both sides'
    case 'declined':
      return 'Declined'
    case 'expired':
      return 'Expired'
    case 'replaced':
      return 'Replaced'
    default:
      return 'Waiting for confirmation'
  }
}

// A proposal answer may carry the proposal itself, or wrap it
// beside the relationship. Either way the proposal is the
// record with terms and an id.
export function unwrapTermsProposal<T>(answer: unknown): T | null {
  const root = recordOf(answer)
  const candidates = [root, recordOf(root.proposal), recordOf(root.termsProposal), recordOf(root.pendingTermsProposal)]
  for (const candidate of candidates) {
    if (typeof candidate.id === 'string' && recordOf(candidate.terms).cadence !== undefined) {
      return candidate as T
    }
  }
  return null
}

// Every proposal a relationship record carries: the waiting
// one, the latest settled one, and any history list, read
// defensively so declined, expired, and replaced proposals stay
// readable after the waiting slot clears.
export function readTermsProposals<T extends { id: string }>(relationship: unknown): T[] {
  const root = recordOf(relationship)
  const found: T[] = []
  const seen = new Set<string>()
  const add = (value: unknown) => {
    const proposal = unwrapTermsProposal<T>(value)
    if (proposal !== null && !seen.has(proposal.id)) {
      seen.add(proposal.id)
      found.push(proposal)
    }
  }
  for (const key of ['termsProposalHistory', 'termsProposals', 'proposalHistory']) {
    const list = root[key]
    if (Array.isArray(list)) for (const item of list) add(item)
  }
  add(root.pendingTermsProposal)
  add(root.latestTermsProposal)
  add(root.lastTermsProposal)
  add(root.termsProposal)
  return found
}

// When a waiting proposal stops being open: the time on the
// record when it carries one, otherwise the open time counted
// from when it was proposed.
export function termsProposalExpiresAt(proposal: {
  createdAt?: string
  expiresAt?: string | null
}): string | null {
  if (typeof proposal.expiresAt === 'string' && proposal.expiresAt.length > 0) return proposal.expiresAt
  // Null is stated on the record: a proposal made before expiry
  // existed carries no expiry, and none is invented for it. Only
  // a record with no expiry field at all reads the open time
  // counted from when it was proposed.
  if (proposal.expiresAt === null) return null
  const created = proposal.createdAt ? Date.parse(proposal.createdAt) : Number.NaN
  if (!Number.isFinite(created)) return null
  return new Date(created + TERMS_PROPOSAL_OPEN_DAYS * 86400000).toISOString()
}

export function termsProposalExpired(
  proposal: { status?: string; createdAt?: string; expiresAt?: string | null },
  nowMs: number,
): boolean {
  if (normalizeTermsProposalState(proposal.status) !== 'waiting') return false
  const expiresAt = termsProposalExpiresAt(proposal)
  return expiresAt !== null && Date.parse(expiresAt) <= nowMs
}

// The waiting banner on a receipt follows the reason the share
// is waiting. Only a payment already sent waits on the supplier
// side to confirm; a share not due yet, queued, or held by the
// settlement switch says that reason instead.
export function settlementWaitingWords(
  pendingReason: string | undefined,
  share: string,
): { headline: string; body: string } {
  const reason = pendingReason?.trim()
  if (reason && /supplier side to confirm|supplier to confirm/i.test(reason)) {
    return {
      headline: 'Waiting for the supplier to confirm.',
      body: `The supplier side has not confirmed the ${share} yet, so this receipt does not read Settled.`,
    }
  }
  if (reason) {
    return {
      headline: 'Supplier share waiting.',
      body: `${reason} The share is ${share}, and this receipt does not read Settled yet.`,
    }
  }
  return {
    headline: 'Supplier share waiting.',
    body: `The ${share} share has not settled yet, so this receipt does not read Settled.`,
  }
}

// Why a settlement retry sent nothing, from the reason the
// service named on its refusal. Null when the refusal named no
// known reason, so the screen falls back to its plain words.
export function retryRefusalWords(
  reason: string | null | undefined,
  retryAt?: string | null,
): string | null {
  switch (reason) {
    case 'settlement_attempt_cap':
      return 'This share has reached the settlement attempt limit, so no new attempt was sent. It needs attention before it can settle.'
    case 'settlement_backoff': {
      const when =
        retryAt && Number.isFinite(Date.parse(retryAt))
          ? ` The next try can go after ${new Date(retryAt).toLocaleString('en-GB', {
              day: 'numeric',
              month: 'short',
              hour: '2-digit',
              minute: '2-digit',
            })}.`
          : ''
      return `A recent settlement attempt failed, so the next try is still waiting. No new attempt was sent yet.${when}`
    }
    case 'settlement_inflight':
      return 'A settlement payment for this share is already in flight, so no new attempt was sent. It settles when the supplier side confirms.'
    case 'settlement_large_inflight':
      return 'This share is part of a large settlement already in flight, so no new attempt was sent.'
    case 'settlement_switched_off':
      return 'Settlement is switched off right now, so no new attempt was sent. This share settles when settlement is switched back on.'
    case 'settlement_not_due':
      return 'This share is not due yet, so no new attempt was sent. It settles on its due date.'
    case 'settlement_not_waiting':
      return 'This share is no longer waiting for settlement, so no new attempt was sent.'
    default:
      return null
  }
}
