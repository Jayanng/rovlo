// Customer pay link: the shop code carries one link for one sale.
// Shop, till, amount and expiry are read from the sale record the
// link names, never from text inside the link itself, so editing
// the link can only reach the true sale or a plain not-found.
//
// Money is whole base units in BigInt, as everywhere in the app.
// The bound invoice is exactly the amount the shop entered. A
// routing fee of up to 1 RVD may leave the ready channel with
// that payment, then Rovlo covers the verified fee back to the
// same channel. The customer net deduction is the shop amount
// only once the fee cover reads covered. A fresh claim makes
// 100 RVD ready, so it can start a sale of at most 99.50248756 RVD while
// the ready balance first carries the sale plus exact routing-fee headroom, 0.5 percent capped at 1 RVD.

export const PAY_LINK_BASE = 'https://rovlo-app.vercel.app'
export const PAY_LINK_LIFETIME_SECONDS = 60 * 60
export const FEE_CAP_BASE_UNITS = 100000000n
export const CLAIM_RVD_BASE_UNITS = 10000000000n
export const CLAIM_CKB_BASE_UNITS = 17000000000n
export function feeHeadroomBaseUnits(amountBaseUnits: bigint): bigint {
  const exact = (amountBaseUnits * 5n + 999n) / 1000n
  return exact < FEE_CAP_BASE_UNITS ? exact : FEE_CAP_BASE_UNITS
}
export const FRESH_CLAIM_MAX_PAY_BASE_UNITS = 9950248756n
// Payment stops when the link has less than this left, so a
// payment is never sent into an expiry that is already closing.
export const PAY_EXPIRY_MARGIN_MS = 60000

// Claim and tenant registration move on chain and can run
// well past the ordinary request wait. They get a long wait,
// and a lost answer is unknown state, never proof that
// nothing arrived: the page polls the standing claim state.
export const LONG_REQUEST_TIMEOUT_MS = 120000
export const CLAIM_UNKNOWN_WORDS =
  'The claim answer was lost, so whether it landed is not known yet. Do not claim again. This page keeps reading your claim state and balance while it settles.'

export async function pollClaimAfterUnknown<T extends { status: string | null }>(
  readState: () => Promise<T | null>,
  options: {
    timeoutMs?: number
    intervalMs?: number
    sleep?: (ms: number) => Promise<void>
    now?: () => number
    readBalance?: () => Promise<boolean>
  } = {},
): Promise<T | null> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = options.now ?? Date.now
  const deadline = now() + (options.timeoutMs ?? 180000)
  for (;;) {
    const state = await readState().catch(() => null)
    if (options.readBalance && (await options.readBalance().catch(() => false))) {
      return state ?? ({ status: 'sent' } as T)
    }
    if (state !== null && state.status !== null && state.status !== 'unknown') return state
    if (now() >= deadline) return state
    await sleep(options.intervalMs ?? 3000)
  }
}

export const TRIAL_CLAIM_UNKNOWN_WORDS =
  'The claim answer was lost, so whether it landed is not known yet. Do not claim again for this wallet until you check its balance. If the trial RVD and CKB are not there after a short while, come back and claim then.'

export type PayLinkStatus =
  | 'waiting'
  | 'opened'
  | 'reserved'
  | 'checking'
  | 'paid'
  | 'expired'
  | 'cancelled'

// What the latest recipient-side read of the bound invoice
// proved, when the answer ran one. Null when it ran none.
export type PayLinkReconcileOutcome = 'paid' | 'not-paid' | 'unknown'

export interface PayLinkView {
  shopName: string
  tillLabel: string
  description: string | null
  amountBaseUnits: string
  assetCode: string
  status: PayLinkStatus
  opened: boolean
  expiresAt: string | null
  openedAt: string | null
  paidAt: string | null
  // The bound invoice hash, present only while the link is
  // payable or in the reserve answer to the payer holding it.
  paymentHash: string | null
  invoice: string | null
  invoicePaymentHash: string | null
  // The confirmed payment hash, present only once paid.
  proofHash: string | null
  paymentFeeCapBaseUnits: string
  feeCover: {
    bearer: 'rovlo'
    capBaseUnits: string
  }
  reservationExpiresAt: string | null
  reconcileOutcome: PayLinkReconcileOutcome | null
  trialClaim: {
    amountRvdBaseUnits: string
    amountCkbBaseUnits: string
    freshWalletMaxClearBaseUnits: string
  }
}

export function payLinkUrl(token: string): string {
  return `${PAY_LINK_BASE}/#/pay/${encodeURIComponent(token)}`
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function text(sources: Record<string, unknown>[], keys: string[]): string | null {
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key]
      if (typeof value === 'string' && value.length > 0) return value
    }
  }
  return null
}

function amountText(sources: Record<string, unknown>[]): string | null {
  for (const source of sources) {
    for (const key of ['amountBaseUnits', 'saleAmountBaseUnits', 'totalBaseUnits']) {
      const value = source[key]
      if (typeof value === 'string' && /^\d+$/.test(value)) return value
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        return BigInt(Math.round(value)).toString()
      }
    }
  }
  return null
}

export function normalizePayLinkStatus(raw: string | null): PayLinkStatus {
  const value = (raw ?? '').trim().toLowerCase()
  if (value === 'paid' || value === 'settled' || value === 'complete') return 'paid'
  if (value === 'checking' || value === 'confirming' || value === 'received' || value === 'in-progress') {
    return 'checking'
  }
  if (value === 'reserved') return 'reserved'
  if (value === 'opened' || value === 'open') return 'opened'
  if (value === 'expired' || value === 'superseded') return 'expired'
  if (value === 'cancelled' || value === 'canceled') return 'cancelled'
  return 'waiting'
}

// The pay answer carries exactly the customer fields: shop,
// till, description, amount, asset, status, expiry, the one
// bound payment request while payable, the proof hash once
// paid, the fee cap, and the claim a fresh wallet can make.
// Anything missing stays null and the screen says so plainly
// instead of inventing a figure.
export function normalizeReconcileOutcome(value: unknown): PayLinkReconcileOutcome | null {
  return value === 'paid' || value === 'not-paid' || value === 'unknown' ? value : null
}

export function normalizePayLink(answer: unknown): PayLinkView {
  const root = record(answer)
  const sources = [root]
  const assetRecord = record(root.asset)
  const trialClaim = record(root.trialClaim)
  const feeCover = record(root.feeCover)
  const paymentHash = text(sources, ['paymentHash'])
  const amount = (value: unknown, fallback: string): string =>
    typeof value === 'string' && /^\d+$/.test(value) ? value : fallback
  return {
    shopName: text(sources, ['shopName']) ?? 'The shop',
    tillLabel: text(sources, ['tillLabel']) ?? 'Till',
    description: text(sources, ['description']),
    amountBaseUnits: amountText(sources) ?? '0',
    assetCode: text([assetRecord], ['code']) ?? 'RVD',
    status: normalizePayLinkStatus(text(sources, ['status'])),
    opened: root.opened === true,
    expiresAt: text(sources, ['expiresAt']),
    openedAt: text(sources, ['openedAt']),
    paidAt: text(sources, ['paidAt']),
    paymentHash,
    invoice: text(sources, ['invoice']),
    invoicePaymentHash: paymentHash,
    proofHash: text(sources, ['proofHash']),
    paymentFeeCapBaseUnits: amount(root.paymentFeeCapBaseUnits, FEE_CAP_BASE_UNITS.toString()),
    feeCover: {
      bearer: 'rovlo',
      capBaseUnits: amount(feeCover.capBaseUnits, FEE_CAP_BASE_UNITS.toString()),
    },
    reservationExpiresAt: text(sources, ['reservationExpiresAt']),
    reconcileOutcome: normalizeReconcileOutcome(root.reconcileOutcome),
    trialClaim: {
      amountRvdBaseUnits: amount(trialClaim.amountRvdBaseUnits, CLAIM_RVD_BASE_UNITS.toString()),
      amountCkbBaseUnits: amount(trialClaim.amountCkbBaseUnits, CLAIM_CKB_BASE_UNITS.toString()),
      freshWalletMaxClearBaseUnits: amount(
        trialClaim.freshWalletMaxClearBaseUnits,
        FRESH_CLAIM_MAX_PAY_BASE_UNITS.toString(),
      ),
    },
  }
}

export interface CustomerClaimState {
  tenantId: string | null
  status: string | null
  available: boolean | null
  serviceAvailable: boolean | null
  nextClaimAt: string | null
  txHash: string | null
  explorerUrl: string | null
  claimedAt: string | null
}

export interface CustomerSession {
  token: string
  address: string
  expiresAt: string | null
  tenantId: string | null
  claim: CustomerClaimState
}

// One ready-balance identity per proved customer wallet. The
// service tenant binding is authoritative when it names one.
// A wallet with no binding yet registers its own tenant on this
// device, even when another wallet tenant is already stored.
// The device map only bridges the visit where registration just
// finished and the older session answer still says no tenant.
export interface CustomerTenantIdentity {
  address: string
  tenantId: string | null
}

export type CustomerTenantSelection =
  | { kind: 'existing'; tenantId: string }
  | { kind: 'register' }
  | { kind: 'missing-local'; tenantId: string }

export function selectCustomerTenant(
  localTenantIds: readonly string[],
  mappedTenantId: string | null,
  sessionTenantId: string | null,
): CustomerTenantSelection {
  if (sessionTenantId) {
    return localTenantIds.includes(sessionTenantId)
      ? { kind: 'existing', tenantId: sessionTenantId }
      : { kind: 'missing-local', tenantId: sessionTenantId }
  }
  if (mappedTenantId && localTenantIds.includes(mappedTenantId)) {
    return { kind: 'existing', tenantId: mappedTenantId }
  }
  return { kind: 'register' }
}

// A session stored before the tenant binding was carried reads
// tenantId null even for a returning wallet. Refresh the binding
// from the service before registering, so that wallet
// reuses its tenant instead of registering a second one. A
// failed refresh keeps null and the register path stays open for
// a genuinely new wallet.
export async function refreshCustomerTenantIdentity(
  identity: CustomerTenantIdentity,
  readClaimState: () => Promise<CustomerClaimState>,
): Promise<CustomerTenantIdentity> {
  if (identity.tenantId) return identity
  const state = await readClaimState().catch(() => null)
  return state?.tenantId ? { address: identity.address, tenantId: state.tenantId } : identity
}

export function parseCustomerTenantMap(raw: string | null): Record<string, string> {
  try {
    const parsed = raw ? (JSON.parse(raw) as unknown) : null
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const map: Record<string, string> = {}
    for (const [address, tenantId] of Object.entries(parsed as Record<string, unknown>)) {
      if (!address || typeof tenantId !== 'string' || !tenantId) continue
      const key = address.toLowerCase()
      // One wallet address in two spellings naming two tenants
      // is ambiguous: drop the entry and let the service
      // binding decide, never pick one by spelling order.
      if (map[key] !== undefined && map[key] !== tenantId) delete map[key]
      else map[key] = tenantId
    }
    return map
  } catch {
    return {}
  }
}

export function customerTenantMismatchWords(): string {
  return 'This wallet ready balance was set up on another device or browser, so it cannot open here. Import your recovery backup from Help with paying, switch to the device where it was set up, or use a wallet with no ready balance yet. Nothing moved.'
}

export function normalizeClaimState(answer: unknown): CustomerClaimState {
  const root = record(answer)
  const claim = record(root.claim)
  const sources = [claim, root]
  const canClaim = claim.canClaim
  const tenant = record(root.tenant)
  return {
    tenantId: text([tenant], ['tenantId']),
    status: text(sources, ['status']),
    available: typeof canClaim === 'boolean' ? canClaim : null,
    serviceAvailable: typeof claim.serviceAvailable === 'boolean' ? claim.serviceAvailable : null,
    nextClaimAt: text(sources, ['nextClaimAt']),
    txHash: text(sources, ['txHash']),
    explorerUrl: text(sources, ['explorerUrl']),
    claimedAt: text(sources, ['claimedAt']),
  }
}

// The verify answer carries the session token once, the wallet
// it is bound to, and the claim state for that wallet.
export function normalizeCustomerSession(answer: unknown, address: string): CustomerSession {
  const root = record(answer)
  const wallet = record(root.wallet)
  return {
    token: text([root], ['token']) ?? '',
    address: text([wallet], ['address']) ?? address,
    expiresAt: text([root], ['tokenExpiresAt']),
    tenantId: normalizeClaimState(answer).tenantId,
    claim: normalizeClaimState(answer),
  }
}

export interface CustomerClaim {
  status: string | null
  available: boolean | null
  serviceAvailable: boolean | null
  address: string
  amountRvdBaseUnits: string
  amountCkbBaseUnits: string
  txHash: string | null
  explorerUrl: string | null
  claimedAt: string | null
  nextClaimAt: string | null
}

// The claim answer is the standing claim state for the session
// wallet: sent, already claimed inside the window, or unknown
// when the send could not be confirmed.
export function normalizeCustomerClaim(answer: unknown, address: string): CustomerClaim {
  const root = record(answer)
  const claim = record(root.claim)
  const wallet = record(root.wallet)
  const state = normalizeClaimState(answer)
  const amount = (value: unknown, fallback: string): string =>
    typeof value === 'string' && /^\d+$/.test(value) ? value : fallback
  return {
    status: state.status,
    available: state.available,
    serviceAvailable: state.serviceAvailable,
    address: text([wallet], ['address']) ?? address,
    amountRvdBaseUnits: amount(claim.amountRvdBaseUnits, CLAIM_RVD_BASE_UNITS.toString()),
    amountCkbBaseUnits: amount(claim.amountCkbBaseUnits, CLAIM_CKB_BASE_UNITS.toString()),
    txHash: state.txHash,
    explorerUrl: state.explorerUrl,
    claimedAt: state.claimedAt,
    nextClaimAt: state.nextClaimAt,
  }
}

// The ready balance one payment needs before it can start: the
// sale amount plus the full routing fee cap, on a single
// channel. Balances across channels are never combined for one
// payment. Rovlo covers the verified fee back after the shop
// confirms, so this is starting headroom, not the net cost.
export function readyNeededBaseUnits(amountBaseUnits: bigint): bigint {
  return amountBaseUnits + feeHeadroomBaseUnits(amountBaseUnits)
}

// The ready balance to open for this sale. A claim-sized wallet
// balance moves together, up to the claim amount, so the rest
// stays ready for the next sale instead of sitting loose in a
// cell whose CKB capacity cannot split again. A larger wallet
// still leaves the excess behind, with change returned.
export function plannedReadyBaseUnits(
  neededBaseUnits: bigint,
  fundingBaseUnits: bigint,
  walletBaseUnits: bigint,
  claimBaseUnits: bigint = CLAIM_RVD_BASE_UNITS,
): bigint {
  const available = fundingBaseUnits + walletBaseUnits
  const claimSized = available < claimBaseUnits ? available : claimBaseUnits
  return neededBaseUnits > claimSized ? neededBaseUnits : claimSized
}

// Every amount one make-ready attempt uses, from the one planned
// ready balance: the tenant is ensured for it, the wallet moves
// the shortfall up to it, the channel opens funded with it, and
// the service accepts that exact amount, never the smaller
// sale-plus-fee figure, which would leave a claim-sized opening
// waiting unmatched.
export interface MakeReadyAmounts {
  plannedReadyBaseUnits: bigint
  moveBaseUnits: bigint
  acceptanceBaseUnits: bigint
}

export function makeReadyAmounts(
  neededBaseUnits: bigint,
  fundingBaseUnits: bigint,
  walletBaseUnits: bigint,
  claimBaseUnits: bigint = CLAIM_RVD_BASE_UNITS,
): MakeReadyAmounts {
  const planned = plannedReadyBaseUnits(neededBaseUnits, fundingBaseUnits, walletBaseUnits, claimBaseUnits)
  return {
    plannedReadyBaseUnits: planned,
    moveBaseUnits: fundingBaseUnits >= planned ? 0n : planned - fundingBaseUnits,
    acceptanceBaseUnits: planned,
  }
}

// CKB capacity the funding wallet must hold before the channel
// opens. The funding transaction builder needs about 185 CKB of
// capacity for the channel cells, and the leftover must still
// form a plain change cell of at least 61 CKB. A funding wallet
// at 196 CKB failed opening with only 10.99999503 CKB left for
// change. The target carries opening need, change minimum and
// spare, and never drops below the service minimum plus spare.
export const CHANNEL_FUNDING_CKB_TARGET_BASE_UNITS = 257n * 100000000n
export const RVD_CELL_CAPACITY_BASE_UNITS = 150n * 100000000n
export const MAKE_READY_FEE_SPARE_BASE_UNITS = 10n * 100000000n
const PLAIN_CELL_MINIMUM_BASE_UNITS = 61n * 100000000n
const TOP_UP_FEE_SPARE_BASE_UNITS = 2n * 100000000n

export interface MakeReadyCkbPlan {
  targetBaseUnits: bigint
  shortfallBaseUnits: bigint
  // Capacity on the output the wallet signs toward the funding
  // wallet: the RVD cell when RVD moves, a plain CKB cell when
  // only a top-up moves, 0 when capacity already stands.
  moveCapacityBaseUnits: bigint
  changeReserveBaseUnits: bigint
  // Wallet capacity the check runs before signing. With an RVD
  // move this is total wallet capacity for the funding cell, the
  // change cell and fee spare. Parked, it is plain wallet CKB
  // for the top-up cell and its fee, because capacity locked in
  // a wallet RVD cell cannot pay a plain top-up.
  walletCapacityNeededBaseUnits: bigint
}

export function makeReadyCkbPlan(input: {
  fundingCkbBaseUnits: bigint
  minCkbBaseUnits: bigint
  rvdMoveBaseUnits: bigint
  walletRvdBaseUnits: bigint
  plainCellMinimumBaseUnits?: bigint
}): MakeReadyCkbPlan {
  const serviceTarget = input.minCkbBaseUnits + MAKE_READY_FEE_SPARE_BASE_UNITS
  const target =
    serviceTarget > CHANNEL_FUNDING_CKB_TARGET_BASE_UNITS
      ? serviceTarget
      : CHANNEL_FUNDING_CKB_TARGET_BASE_UNITS
  const shortfall =
    input.fundingCkbBaseUnits >= target ? 0n : target - input.fundingCkbBaseUnits
  if (input.rvdMoveBaseUnits > 0n) {
    const moveCapacity =
      shortfall > RVD_CELL_CAPACITY_BASE_UNITS ? shortfall : RVD_CELL_CAPACITY_BASE_UNITS
    const changeReserve =
      input.walletRvdBaseUnits > input.rvdMoveBaseUnits ? RVD_CELL_CAPACITY_BASE_UNITS : 0n
    return {
      targetBaseUnits: target,
      shortfallBaseUnits: shortfall,
      moveCapacityBaseUnits: moveCapacity,
      changeReserveBaseUnits: changeReserve,
      walletCapacityNeededBaseUnits:
        moveCapacity + changeReserve + MAKE_READY_FEE_SPARE_BASE_UNITS,
    }
  }
  // Parked RVD never moves again. Only a plain CKB top-up cell
  // is signed, raised to the plain cell minimum when the raw
  // shortfall sits below it, so the funding wallet ends above
  // target instead of stalling on the same shortfall.
  const plainMinimum = input.plainCellMinimumBaseUnits ?? PLAIN_CELL_MINIMUM_BASE_UNITS
  const moveCapacity = shortfall === 0n ? 0n : shortfall > plainMinimum ? shortfall : plainMinimum
  return {
    targetBaseUnits: target,
    shortfallBaseUnits: shortfall,
    moveCapacityBaseUnits: moveCapacity,
    changeReserveBaseUnits: 0n,
    walletCapacityNeededBaseUnits:
      moveCapacity === 0n ? 0n : moveCapacity + TOP_UP_FEE_SPARE_BASE_UNITS,
  }
}

// The ready balance after the sale and the Rovlo fee cover:
// before minus the shop amount exactly. This figure stands
// only once the fee cover reads covered.
export function balanceAfterExact(readyBaseUnits: bigint, amountBaseUnits: bigint): bigint {
  const after = readyBaseUnits - amountBaseUnits
  return after > 0n ? after : 0n
}

export type PayLinkFeeCoverStatus = 'invoice_needed' | 'sending' | 'covered' | 'unavailable'

export interface PayLinkFeeCover {
  status: PayLinkFeeCoverStatus
  saleAmountBaseUnits: string
  feeBaseUnits: string | null
  capBaseUnits: string
  bearer: 'rovlo'
  paymentHash: string | null
  reimbursementPaymentHash: string | null
  coveredAt: string | null
}

export function normalizePayLinkFeeCover(answer: unknown): PayLinkFeeCover {
  const root = record(answer)
  const rawStatus = text([root], ['status'])
  const status: PayLinkFeeCoverStatus =
    rawStatus === 'invoice_needed' || rawStatus === 'sending' || rawStatus === 'covered'
      ? rawStatus
      : 'unavailable'
  const amount = (value: unknown): string | null =>
    typeof value === 'string' && /^\d+$/.test(value) ? value : null
  return {
    status,
    saleAmountBaseUnits: amount(root.saleAmountBaseUnits) ?? '0',
    feeBaseUnits: amount(root.feeBaseUnits),
    capBaseUnits: amount(root.capBaseUnits) ?? FEE_CAP_BASE_UNITS.toString(),
    bearer: 'rovlo',
    paymentHash: text([root], ['paymentHash']),
    reimbursementPaymentHash: text([root], ['reimbursementPaymentHash']),
    coveredAt: text([root], ['coveredAt']),
  }
}

export function freshClaimCovers(amountBaseUnits: bigint): boolean {
  return amountBaseUnits <= FRESH_CLAIM_MAX_PAY_BASE_UNITS
}

export function countdownWords(expiresAt: string | null, nowMs: number): string | null {
  if (expiresAt === null) return null
  const ms = Date.parse(expiresAt) - nowMs
  if (!Number.isFinite(ms)) return null
  if (ms <= 0) return '0:00'
  const seconds = Math.ceil(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return `${minutes}:${String(rest).padStart(2, '0')}`
}

export function isWalletRejection(error: unknown): boolean {
  const textValue = error instanceof Error ? error.message : String(error ?? '')
  return /reject|denied|declin|cancel/i.test(textValue)
}

// A refusal raised before anything was sent, typed so the pay
// page can tell it apart from a send whose result is unknown:
// a typed nothing-sent refusal releases the sale hold and reads
// as cannot-start, and never enters checking. Anything not
// carrying this type could have come after a send.
export class NothingSentError extends Error {
  readonly nothingSent = true
  constructor(message: string) {
    super(message)
    this.name = 'NothingSentError'
  }
}

export function isNothingSentError(error: unknown): boolean {
  if (error instanceof NothingSentError) return true
  if (error === null || typeof error !== 'object') return false
  const shaped = error as { name?: unknown; nothingSent?: unknown }
  return shaped.name === 'NothingSentError' && shaped.nothingSent === true
}

// The exact channel balance refusal the payment library raises
// before it asks for confirmation, before it stores a payment
// record, and before anything is sent. The match is exact,
// name, code and message together; a near miss could have come
// after a send, so it never counts as nothing sent.
export function isInsufficientSpendableRefusal(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const refusal = error as { name?: unknown; code?: unknown; message?: unknown }
  return (
    refusal.name === 'FiberLspError' &&
    refusal.code === 'INVALID_ARGUMENT' &&
    refusal.message === 'Insufficient spendable channel balance'
  )
}

// One payment refusal is safe to try once more on a different
// channel: the exact balance refusal above, when the channel
// was picked from a balance read moments earlier and the
// balance has since moved. It only counts when the first pick
// came from that earlier read. Every other error could have
// come after a send, so it is never tried again.
export function canRetryOnFreshChannel(error: unknown, usedCachedPick: boolean): boolean {
  if (!usedCachedPick) return false
  return isInsufficientSpendableRefusal(error)
}

// Three refusals the payment library raises before confirmation,
// before a payment record is stored, and before anything is sent:
// the picked balance is still settling, or an earlier record still
// stands. The match is exact, name, code and message together.
// Only these may sync and try the same payment again. A near miss
// could have come after a send, so it never counts.
export type PreSendRefusalKind = 'settling' | 'incomplete'

export function preSendRefusalKind(error: unknown): PreSendRefusalKind | null {
  if (error === null || typeof error !== 'object') return null
  const refusal = error as { name?: unknown; code?: unknown; message?: unknown }
  if (refusal.name !== 'FiberLspError') return null
  if (
    refusal.code === 'NOT_READY' &&
    (refusal.message === 'Selected channel is not ready' ||
      refusal.message === 'Commitment lanes are not fully settled')
  ) {
    return 'settling'
  }
  if (
    refusal.code === 'CONFLICT' &&
    refusal.message ===
      'Resolve the existing payment or invoice before starting another operation'
  ) {
    return 'incomplete'
  }
  return null
}

export function settlingPaymentWords(settlingBaseUnits: bigint | null): string {
  const named =
    settlingBaseUnits !== null && settlingBaseUnits > 0n
      ? `${rvdWords(settlingBaseUnits)} is in your ready balance and still settling. `
      : ''
  return `${named}Your ready balance is still settling, so this payment cannot start yet. Nothing was sent. Keep this page open for a short while, then tap Pay again. Your RVD is safe.`
}

export interface BoundPaymentPrepare {
  channelId: string | null
  usedCachedPick: boolean
  settlingBaseUnits: bigint
  cannotStartWords: string
}

// One bound payment, tried again only on refusals proven to be
// before sending. Every try after the first reads fresh and picks
// again, the invoice and fee never change because the send step
// closes over them, and the whole wait stays inside the expiry
// margin. An unknown error stops at once and hands back exactly
// as it arrived, so it still reads as checking, never as a retry.
export async function runBoundPaymentAttempts<T>(input: {
  prepare: (attempt: number) => Promise<BoundPaymentPrepare>
  send: (channelId: string) => Promise<T>
  onSendError: () => void
  expiryMarginOk: () => boolean
  maxAttempts?: number
  waitMs?: number
  pollMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}): Promise<T> {
  const maxAttempts = input.maxAttempts ?? 4
  const waitMs = input.waitMs ?? 45000
  const pollMs = input.pollMs ?? 2000
  const now = input.now ?? Date.now
  const sleep =
    input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const deadline = now() + waitMs
  let refusedBeforeSend = false
  let lastSettling: bigint | null = null
  let attempt = 0
  for (;;) {
    let prepared: BoundPaymentPrepare
    try {
      prepared = await input.prepare(attempt)
    } catch (error) {
      // A fresh read that cannot start yet, after a refusal proven
      // before sending, waits inside the same bound. Before any
      // refusal it hands back at once, as before.
      if (!refusedBeforeSend || !isNothingSentError(error)) throw error
      if (now() + pollMs > deadline || !input.expiryMarginOk()) throw error
      await sleep(pollMs)
      continue
    }
    lastSettling = prepared.settlingBaseUnits > 0n ? prepared.settlingBaseUnits : lastSettling
    if (prepared.channelId === null) {
      if (
        refusedBeforeSend &&
        prepared.settlingBaseUnits > 0n &&
        now() + pollMs <= deadline &&
        input.expiryMarginOk()
      ) {
        await sleep(pollMs)
        continue
      }
      throw new NothingSentError(
        refusedBeforeSend && prepared.settlingBaseUnits > 0n
          ? settlingPaymentWords(prepared.settlingBaseUnits)
          : prepared.cannotStartWords,
      )
    }
    if (!input.expiryMarginOk()) {
      throw new NothingSentError(
        'This code is about to expire. Ask the shop for a new code. Nothing was sent.',
      )
    }
    try {
      return await input.send(prepared.channelId)
    } catch (error) {
      input.onSendError()
      const kind = preSendRefusalKind(error)
      if (kind !== null) {
        refusedBeforeSend = true
        if (attempt + 1 >= maxAttempts || now() + pollMs > deadline) {
          throw new NothingSentError(settlingPaymentWords(lastSettling))
        }
        if (!input.expiryMarginOk()) {
          throw new NothingSentError(
            'This code is about to expire. Ask the shop for a new code. Nothing was sent.',
          )
        }
        attempt += 1
        await sleep(pollMs)
        continue
      }
      if (isInsufficientSpendableRefusal(error)) {
        if (
          prepared.usedCachedPick &&
          attempt + 1 < maxAttempts &&
          now() + pollMs <= deadline &&
          input.expiryMarginOk()
        ) {
          refusedBeforeSend = true
          attempt += 1
          await sleep(pollMs)
          continue
        }
        throw new NothingSentError(prepared.cannotStartWords)
      }
      throw error
    }
  }
}

// A reserved link is this device's own hold only when a reserve
// answer for this attempt actually came back reserved and that
// success was marked on the attempt. An attempt stored before
// the reserve call, or left from an earlier visit with no
// marker, proves nothing: a reserved link beside it is another
// payer holding the sale.
export interface ReserveAttemptShape {
  paymentHash: string | null
  reserveHeld?: boolean
}

export function isOwnReserve(
  status: PayLinkStatus | null | undefined,
  attempt: ReserveAttemptShape | null,
): boolean {
  return (
    status === 'reserved' &&
    attempt !== null &&
    attempt.paymentHash == null &&
    attempt.reserveHeld === true
  )
}

// What the checking page does on its own when the link state
// moves: a terminal state clears the checking step, and an
// expired code with a payment sent keeps its reference for
// the shop. A checking hold that ended with the link waiting
// again releases the attempt only when the recipient-side
// read proved the bound invoice not-paid. The hold ending
// alone, a failed read, or any other outcome keeps the
// attempt and its reference, with caution words, because the
// payment may still have landed. Anything else waits for
// the next read.
export type CheckingReconcileAction =
  | 'none'
  | 'clear-step'
  | 'release-attempt'
  | 'keep-reference'
  | 'expired-unconfirmed'

export function checkingReconcileAction(input: {
  status: PayLinkStatus
  hasPaymentHash: boolean
  reservationExpiresAt: string | null
  nowMs: number
  reconcileOutcome?: PayLinkReconcileOutcome | null
}): CheckingReconcileAction {
  if (input.status === 'paid' || input.status === 'cancelled') return 'clear-step'
  if (input.status === 'expired') {
    return input.hasPaymentHash ? 'expired-unconfirmed' : 'clear-step'
  }
  if (input.status === 'waiting' || input.status === 'opened') {
    if (!input.hasPaymentHash) return 'clear-step'
    const leaseEnded =
      input.reservationExpiresAt === null ||
      Date.parse(input.reservationExpiresAt) <= input.nowMs
    if (!leaseEnded) return 'none'
    return input.reconcileOutcome === 'not-paid' ? 'release-attempt' : 'keep-reference'
  }
  return 'none'
}

// A stored payment resumes as checking only while the sale can
// still change. A paid, expired, or cancelled sale is finished:
// resuming it as checking would hide the finished state and,
// for a cancelled sale, bounce between idle and checking.
export function shouldResumeChecking(input: {
  status: PayLinkStatus
  hasPaymentHash: boolean
  step: string
}): boolean {
  if (!input.hasPaymentHash || input.step !== 'idle') return false
  return input.status !== 'paid' && input.status !== 'expired' && input.status !== 'cancelled'
}

// The finished view a sale shows even when a stored payment
// left this page in the checking step. Expired and cancelled
// render above checking, so a finished sale never reads as
// still checking.
export function terminalPayLinkView(
  status: PayLinkStatus,
): 'expired' | 'cancelled' | null {
  if (status === 'expired') return 'expired'
  if (status === 'cancelled') return 'cancelled'
  return null
}

// Channel acceptance is re-issued while the ready balance
// opens, on this spacing, until the channel reads ready: an
// acceptance sent before the opening existed can miss it, and
// one acceptance alone then leaves the opening waiting.
export const ACCEPTANCE_REISSUE_MS = 25000

export function acceptanceReissueDue(
  lastIssuedAtMs: number | null,
  nowMs: number,
  intervalMs: number = ACCEPTANCE_REISSUE_MS,
): boolean {
  if (lastIssuedAtMs === null) return true
  return nowMs - lastIssuedAtMs >= intervalMs
}

// One acceptance at a time. Re-issuing while an acceptance is
// still running returns that same run instead of starting a
// second call against the same opening, and only the latest
// run can set or clear the kept error, so a late failure can
// never overwrite a newer result.
export interface AcceptanceIssuer {
  issue: () => Promise<void>
  readonly lastIssuedAtMs: number | null
  readonly error: unknown
  readonly inFlight: boolean
}

export function createAcceptanceIssuer(
  send: () => Promise<unknown>,
  options: {
    nowMs?: () => number
    onError?: (error: unknown) => void
  } = {},
): AcceptanceIssuer {
  const nowMs = options.nowMs ?? Date.now
  let inFlightRun: Promise<void> | null = null
  let lastIssuedAtMs: number | null = null
  let error: unknown = null
  let sequence = 0
  return {
    get lastIssuedAtMs() {
      return lastIssuedAtMs
    },
    get error() {
      return error
    },
    get inFlight() {
      return inFlightRun !== null
    },
    issue(): Promise<void> {
      if (inFlightRun !== null) return inFlightRun
      sequence += 1
      const mine = sequence
      lastIssuedAtMs = nowMs()
      const run = (async (): Promise<void> => {
        try {
          await send()
          if (mine === sequence) error = null
        } catch (caught: unknown) {
          if (mine === sequence) {
            error = caught
            options.onError?.(caught)
          }
        }
      })()
      inFlightRun = run
      void run.finally(() => {
        if (inFlightRun === run) inFlightRun = null
      })
      return run
    },
  }
}

// Fixed plain words for a failed acceptance step on the
// customer page. The service detail itself stays in the
// console, never on this page.
export function acceptanceFailureWords(error: unknown): string {
  if (error === null || error === undefined) return ''
  const reason =
    error !== null && typeof error === 'object' && 'detailsReason' in error
      ? (error as { detailsReason?: unknown }).detailsReason
      : null
  if (reason === 'customer_tenant_missing') {
    return 'This wallet has no ready balance set up yet. Tap Make it ready to pay again so this wallet sets up its own. Your RVD does not move again.'
  }
  return 'The opening step did not finish yet.'
}

// Fixed plain words when the ready balance itself could not
// be read before a payment. This is not a balance refusal:
// the balance is unknown, so no balance figure is named.
export function channelReadFailedWords(): string {
  return 'Your ready balance could not be read right now, so this payment cannot start yet. Nothing was sent. Wait a short while and try again.'
}

// Plain reason a ready balance cannot start one payment, from
// the channel list the pick just read: the largest single ready
// balance against the sale plus fee cover it must carry. A
// payment leaves through one channel, so a total spread across
// channels can read enough while no single balance can start it.
export interface ReadyChannelShape {
  ready: boolean
  closed: boolean
  channelId: string | null
  localBalance: bigint
  state?: string
  failureReason?: string | null
}

// A balance that is open and whole but still settling: it cannot
// pay yet, and it must never read as absent or short. The largest
// one is what the page names while it waits.
export function largestSettlingBalance(channels: ReadyChannelShape[]): bigint {
  return channels
    .filter(
      (channel) =>
        channel.state === 'ChannelReady' &&
        !channel.ready &&
        !channel.closed &&
        !channel.failureReason &&
        channel.channelId !== null,
    )
    .reduce((best, channel) => (channel.localBalance > best ? channel.localBalance : best), 0n)
}

export type CustomerBalanceChoice = 'ready' | 'settling' | 'other'

export function customerBalanceChoice(input: {
  readyBestBaseUnits: bigint | null
  settlingBestBaseUnits: bigint | null
  neededBaseUnits: bigint
}): CustomerBalanceChoice {
  if (input.readyBestBaseUnits !== null && input.readyBestBaseUnits >= input.neededBaseUnits) {
    return 'ready'
  }
  if (
    input.settlingBestBaseUnits !== null &&
    input.settlingBestBaseUnits >= input.neededBaseUnits
  ) {
    return 'settling'
  }
  return 'other'
}

function rvdWords(baseUnits: bigint): string {
  const scale = 100000000n
  const whole = baseUnits / scale
  const rest = baseUnits % scale
  if (rest === 0n) return `${whole.toString()} RVD`
  return `${whole.toString()}.${rest.toString().padStart(8, '0').replace(/0+$/, '')} RVD`
}

export function cannotStartPaymentWords(
  channels: ReadyChannelShape[],
  amountBaseUnits: bigint,
  maxFeeBaseUnits: bigint,
): string {
  const needed = amountBaseUnits + maxFeeBaseUnits
  const ready = channels.filter((channel) => channel.ready && !channel.closed && channel.channelId !== null)
  const largest = ready.reduce((best, channel) => (channel.localBalance > best ? channel.localBalance : best), 0n)
  const settling = largestSettlingBalance(channels)
  if (largest < needed && settling >= needed) {
    return settlingPaymentWords(settling)
  }
  if (ready.length === 0) {
    return `Your ready balance cannot start this payment right now: no ready balance is open yet, and this payment needs ${rvdWords(needed)} including the fee cover. Nothing was sent.`
  }
  if (largest < needed) {
    return `Your ready balance cannot start this payment right now: the largest ready balance is ${rvdWords(largest)}, and this payment needs ${rvdWords(needed)} including the fee cover. Nothing was sent.`
  }
  return `Your ready balance cannot start this payment right now: the largest ready balance is ${rvdWords(largest)} against ${rvdWords(needed)} needed, so it may still be settling. Wait a short while and try again. Nothing was sent.`
}

// Readiness polling that cannot hang on one stalled read. Each
// read races a short deadline, a failed or timed out read is
// retried until the overall deadline, and the newest opening
// wins over an old failed channel. The overall deadline is
// honoured even when a read never answers.
export interface OpeningChannelShape extends ReadyChannelShape {
  failureReason?: string | null
}

export async function pollReadyChannels<T extends OpeningChannelShape>(
  list: () => Promise<T[]>,
  onUpdate: (channels: T[]) => void,
  options: { timeoutMs?: number; readTimeoutMs?: number; intervalMs?: number } = {},
): Promise<T | null> {
  const timeoutMs = options.timeoutMs ?? 120000
  const readTimeoutMs = options.readTimeoutMs ?? 12000
  const intervalMs = options.intervalMs ?? 1000
  const deadline = Date.now() + timeoutMs
  let last: T | null = null
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return last
    try {
      const channels = await Promise.race([
        list(),
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error('ready balance read timed out')), Math.min(readTimeoutMs, remaining))
        }),
      ])
      onUpdate(channels)
      const ready = channels.find((channel) => channel.ready && !channel.closed) ?? null
      if (ready) return ready
      const open = channels.filter((channel) => !channel.closed)
      last = open[open.length - 1] ?? last
      if (last?.failureReason) return last
    } catch {
      // A stalled or failed read is retried until the deadline.
      // The opening itself is untouched by a read.
    }
    const wait = Math.min(intervalMs, deadline - Date.now())
    if (wait <= 0) return last
    await new Promise((resolve) => setTimeout(resolve, wait))
  }
}

// ----------------------------------------------------------------
// Ready-balance gathering, close bounds, fee-cover resume, and
// claim cover choices. These are pure choices so the page
// and the channel layer share one rule and the rule can be
// checked without a wallet.

// A ready channel is closed to gather its balance only when
// gathering is the only way this sale can start: no single
// ready channel carries the sale, and the wallet plus parked
// funding alone cannot open a channel that does. When wallet
// plus funding can open a full channel, that channel opens
// without closing a ready one first. When even gathering
// cannot reach the sale, nothing closes either.
export type GatheringChoice = 'already-ready' | 'gather' | 'open-fresh' | 'cannot-reach'

export function gatheringChoice(input: {
  readyBalancesBaseUnits: readonly bigint[]
  neededBaseUnits: bigint
  fundingBaseUnits: bigint
  walletBaseUnits: bigint
}): GatheringChoice {
  const readyTotal = input.readyBalancesBaseUnits.reduce((sum, value) => sum + value, 0n)
  const best = input.readyBalancesBaseUnits.reduce((top, value) => (value > top ? value : top), 0n)
  if (best >= input.neededBaseUnits) return 'already-ready'
  const loose = input.fundingBaseUnits + input.walletBaseUnits
  if (readyTotal === 0n) return loose >= input.neededBaseUnits ? 'open-fresh' : 'cannot-reach'
  if (loose >= input.neededBaseUnits) return 'open-fresh'
  if (readyTotal + loose >= input.neededBaseUnits) return 'gather'
  return 'cannot-reach'
}

// The exact close this page asked for. The confirmation
// callback approves a close only when tenant, channel, local
// amount, shutdown script, asset script, and fee all match
// the bound intent. Any other close is refused, so a stray
// request can never close a ready balance.
export interface CloseChannelIntent {
  tenantId: string
  channelId: string
  localAmountBaseUnits: bigint
  shutdownScript: { codeHash: string; hashType: string; args: string }
  udtTypeScript: { codeHash: string; hashType: string; args: string } | null
  maxFeeBaseUnits: bigint
}

export interface CloseChannelRequestShape {
  tenantId: string
  channelId?: string | null
  feeBaseUnits: bigint
  localAmountBaseUnits: bigint
  remoteAmountBaseUnits: bigint
  shutdownScript: { code_hash: string; hash_type: string; args: string }
  udtTypeScript: { code_hash: string; hash_type: string; args: string } | null
}

function scriptMatches(
  expected: { codeHash: string; hashType: string; args: string } | null,
  actual: { code_hash: string; hash_type: string; args: string } | null,
): boolean {
  if (expected === null || actual === null) return expected === null && actual === null
  return (
    expected.codeHash.toLowerCase() === actual.code_hash.toLowerCase() &&
    expected.hashType === actual.hash_type &&
    expected.args.toLowerCase() === actual.args.toLowerCase()
  )
}

export function closeConfirmationAllowed(
  intents: readonly CloseChannelIntent[],
  request: CloseChannelRequestShape,
): boolean {
  if (!request.channelId) return false
  if (request.remoteAmountBaseUnits < 0n || request.localAmountBaseUnits < 0n) return false
  return intents.some(
    (intent) =>
      intent.tenantId === request.tenantId &&
      intent.channelId.toLowerCase() === request.channelId!.toLowerCase() &&
      intent.localAmountBaseUnits === request.localAmountBaseUnits &&
      request.feeBaseUnits >= 0n &&
      request.feeBaseUnits <= intent.maxFeeBaseUnits &&
      scriptMatches(intent.shutdownScript, request.shutdownScript) &&
      scriptMatches(intent.udtTypeScript, request.udtTypeScript),
  )
}

// One unfinished local payment or invoice, classified by what
// the page can do about it. A reusable open fee-cover invoice
// is the resume path, not a blocker. An expired incoming
// invoice is clearing. A failed record whose TLC has not
// cleared yet is settling. Anything else still settling
// blocks a new operation inside the payment library, so the
// page names it plainly instead of walking into the refusal.
export interface CustomerPaymentShape {
  direction: string
  status: string
  complete: boolean
  channelId: string
  amountBaseUnits: bigint
  invoice?: string | null
  invoiceExpiresAtMs?: number | null
}

export type IncompletePaymentAction =
  | { kind: 'clear' }
  | { kind: 'reusable'; index: number }
  | { kind: 'wait'; reason: 'incoming' | 'outgoing' | 'failed' | 'expired-incoming' | 'unknown' }

export function incompletePaymentAction(
  payments: readonly CustomerPaymentShape[],
  options: {
    nowMs: number
    reusableFeeInvoice?: { channelId: string; amountBaseUnits: bigint } | null
  },
): IncompletePaymentAction {
  const unfinished = payments
    .map((payment, index) => ({ payment, index }))
    .filter(({ payment }) => !payment.complete)
  if (unfinished.length === 0) return { kind: 'clear' }
  const reusable = options.reusableFeeInvoice ?? null
  if (reusable !== null && unfinished.length === 1) {
    const { payment, index } = unfinished[0]
    if (
      payment.direction === 'incoming' &&
      (payment.status === 'Open' || payment.status === 'Creating') &&
      payment.channelId.toLowerCase() === reusable.channelId.toLowerCase() &&
      payment.amountBaseUnits === reusable.amountBaseUnits &&
      typeof payment.invoice === 'string' &&
      payment.invoice.length > 0 &&
      payment.invoiceExpiresAtMs !== null &&
      payment.invoiceExpiresAtMs !== undefined &&
      payment.invoiceExpiresAtMs > options.nowMs + 75000
    ) {
      return { kind: 'reusable', index }
    }
  }
  const first = unfinished[0].payment
  if (first.status === 'Failed') return { kind: 'wait', reason: 'failed' }
  if (first.direction === 'incoming') {
    if (
      first.invoiceExpiresAtMs !== null &&
      first.invoiceExpiresAtMs !== undefined &&
      first.invoiceExpiresAtMs <= options.nowMs
    ) {
      return { kind: 'wait', reason: 'expired-incoming' }
    }
    return { kind: 'wait', reason: 'incoming' }
  }
  if (first.direction === 'outgoing') return { kind: 'wait', reason: 'outgoing' }
  return { kind: 'wait', reason: 'unknown' }
}

export function incompletePaymentWords(reason: 'incoming' | 'outgoing' | 'failed' | 'expired-incoming' | 'unknown'): string {
  if (reason === 'incoming') {
    return 'A routing fee cover is still settling on this ready balance. Wait a short while, then try again. Nothing new was sent.'
  }
  if (reason === 'expired-incoming') {
    return 'An earlier routing fee cover request has expired and is clearing. Wait a short while, then try again. Nothing new was sent.'
  }
  if (reason === 'failed') {
    return 'An earlier payment failed and is still clearing on this ready balance. Wait a short while, then try again. Nothing new was sent.'
  }
  return 'An earlier payment is still settling on this ready balance. Wait a short while, then try again. Nothing new was sent.'
}

// A stored fee-cover invoice is reused only while it still
// matches the verified fee, the channel that paid, and an
// expiry margin the service can still send inside. Anything
// else is dropped and a fresh invoice is made.
export function storedFeeInvoiceUsable(input: {
  invoiceAmountBaseUnits: bigint | null
  feeBaseUnits: bigint
  invoiceExpiresAtMs: number | null
  nowMs: number
  storedChannelId: string | null
  channelId: string
}): boolean {
  return (
    input.invoiceAmountBaseUnits !== null &&
    input.invoiceAmountBaseUnits === input.feeBaseUnits &&
    input.invoiceExpiresAtMs !== null &&
    input.invoiceExpiresAtMs > input.nowMs + 75000 &&
    input.storedChannelId !== null &&
    input.storedChannelId.toLowerCase() === input.channelId.toLowerCase()
  )
}

// Whether one claim plus what this wallet already holds can
// start this sale. Balances not read yet are unknown, never
// zero: the claim button stays open and the claim itself
// reads again before sending. A claim that is not available
// adds nothing.
export type ClaimCoverChoice = 'cover' | 'short' | 'unknown'

export function claimCoverChoice(input: {
  walletPlusFundingBaseUnits: bigint | null
  readyTotalBaseUnits: bigint | null
  claimAvailable: boolean | null
  claimServiceAvailable: boolean | null
  claimBaseUnits: bigint
  neededBaseUnits: bigint
}): ClaimCoverChoice {
  if (input.walletPlusFundingBaseUnits === null || input.readyTotalBaseUnits === null) {
    return 'unknown'
  }
  const claim =
    input.claimAvailable === false || input.claimServiceAvailable === false
      ? 0n
      : input.claimBaseUnits
  return input.walletPlusFundingBaseUnits + input.readyTotalBaseUnits + claim >=
    input.neededBaseUnits
    ? 'cover'
    : 'short'
}

// The legacy shared funding key moves to one wallet only when
// that wallet was already bound on this device before this
// visit, or the legacy owner record already names it. A
// wallet registering for the first time on an upgraded device
// never inherits another wallet parked funds.
export function legacyFundingMoveAllowed(input: {
  owner: string
  legacyOwner: string | null
  boundOnDeviceBeforeVisit: boolean
}): boolean {
  const owner = input.owner.toLowerCase()
  if (input.legacyOwner !== null) return input.legacyOwner.toLowerCase() === owner
  return input.boundOnDeviceBeforeVisit
}

// A pending-registration marker adopts a tenant only when it
// is fresh, names this wallet, and the tenant appeared after
// the marker was written. A stale marker, or one written
// before tenant lists were recorded, adopts nothing.
export function pendingTenantAdoption(input: {
  markerAddress: string | null
  markerStartedAtMs: number | null
  markerTenantIdsBefore: readonly string[] | null
  address: string
  unmappedTenantIds: readonly string[]
  nowMs: number
}): string | null {
  if (input.markerAddress === null || input.markerStartedAtMs === null) return null
  if (input.markerTenantIdsBefore === null) return null
  if (input.markerAddress.toLowerCase() !== input.address.toLowerCase()) return null
  if (input.nowMs - input.markerStartedAtMs > 30 * 60 * 1000) return null
  if (input.markerStartedAtMs > input.nowMs + 60000) return null
  const before = new Set(input.markerTenantIdsBefore)
  const appeared = input.unmappedTenantIds.filter((tenantId) => !before.has(tenantId))
  return appeared.length === 1 ? appeared[0] : null
}
