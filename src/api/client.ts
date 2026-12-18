import type {
  Advance,
  ApiError,
  ApiKey,
  ApiKeyCreated,
  ApiScope,
  AppHeldPaymentResult,
  Asset,
  AuditEvent,
  CreateApiKeyRequest,
  CreateWebhookRequest,
  HealthResponse,
  InvoiceStatus,
  HoldView,
  LargeSettlementView,
  LiquidityChannel,
  LiquidityResponse,
  LiquidityTopUpRecord,
  LiquidityTopUpRequest,
  LspNetworkConfig,
  LspRegistration,
  LspRegistrationRequest,
  MerchantProfile,
  Obligation as ContractObligation,
  PaymentAttempt,
  PaymentStatus,
  PublicConfig,
  QrPayload,
  Receipt as ContractReceipt,
  Relationship,
  RelationshipTrust,
  RoleAssignment,
  CustomerChannelAcceptResult,
  CustomerLspRegistration,
  Sale,
  SaleListItem,
  SalePayLink,
  SessionResponse,
  SettlementHop,
  SettlementProof,
  Terms,
  TermsProposal as ContractTermsProposal,
  WebhookEvent,
  WebhookSubscription,
  WebhookSubscriptionCreated,
} from '../../contract/src/index.ts'
import { validateHold, validateLargeSettlement, validateLiquidityResponse, validateLiquidityTopUpRecord, validatePublicConfig } from '../../contract/src/index.ts'
import {
  normalizeClaimState,
  normalizeCustomerClaim,
  normalizeCustomerSession,
  normalizePayLink,
  normalizePayLinkFeeCover,
  LONG_REQUEST_TIMEOUT_MS,
} from './paylink'
import type { CustomerClaim, CustomerClaimState, CustomerSession, PayLinkFeeCover, PayLinkView } from './paylink'
import { unwrapTermsProposal } from './split'

export type { CustomerClaim, CustomerClaimState, CustomerSession, PayLinkFeeCover, PayLinkView } from './paylink'
export type { PayLinkStatus } from './paylink'

// The service address. Point the app at a running backend with
// VITE_ROVLO_BACKEND_URL; the local default matches the backend's
// own default port.
export function apiBase(): string {
  const fromEnv = import.meta.env.VITE_ROVLO_BACKEND_URL as string | undefined
  const base = (fromEnv ?? '').trim()
  return base.length > 0 ? base.replace(/\/+$/, '') : 'http://127.0.0.1:8787'
}

// Sign-in survives restarts and refreshes: the token and merchant
// live in local storage, and the session ends only on explicit
// sign-out or expiry.
const TOKEN_KEY = 'rovlo.session.token'
const MERCHANT_KEY = 'rovlo.session.merchant'

export function getToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

export function setToken(token: string | null): void {
  try {
    if (token === null) window.localStorage.removeItem(TOKEN_KEY)
    else window.localStorage.setItem(TOKEN_KEY, token)
  } catch {
    // A browser that blocks storage still runs the app for this visit.
  }
}

export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  return `key-${Date.now()}-${Math.floor(Math.random() * 1000000)}`
}

export class ServiceError extends Error {
  readonly code: string
  readonly status: number
  readonly retryable: boolean
  // Seconds to wait before retrying, when the service names one
  // (a rate-limit answer carries a Retry-After header).
  readonly retryAfterSeconds: number | null
  // The refusal reason the service carries in error.details.reason,
  // when it names one (for example merchant_tenant_mismatch).
  readonly detailsReason: string | null
  // The whole error.details object, when the service carries one:
  // a close refusal names the open counts here
  // (openObligations, openAdvances, openSales), and a role
  // refusal names the role the call needed.
  readonly details: Record<string, unknown> | null
  // The role a 403 answer says the call needed, from
  // error.details.requiredRole, when the service names one.
  readonly requiredRole: string | null

  constructor(
    message: string,
    code: string,
    status: number,
    retryable: boolean,
    retryAfterSeconds: number | null = null,
    detailsReason: string | null = null,
    details: Record<string, unknown> | null = null,
  ) {
    super(message)
    this.name = 'ServiceError'
    this.code = code
    this.status = status
    this.retryable = retryable
    this.retryAfterSeconds = retryAfterSeconds
    this.detailsReason = detailsReason
    this.details = details
    const required = details?.requiredRole
    this.requiredRole = typeof required === 'string' ? required : null
  }
}

// The sign-in has ended (the service answered 401): the session
// is cleared here, in the client, so no screen can keep calling
// with a dead token. The session provider registers the handler
// that clears its own state and returns the merchant to sign-in.
let sessionExpiredHandler: (() => void) | null = null

export function setSessionExpiredHandler(handler: (() => void) | null): void {
  sessionExpiredHandler = handler
}

// A 403 that names the role the call needed: the session provider
// registers the handler that re-reads the merchant profile, so the
// roles on screen catch up with what the service enforces.
let roleRefreshHandler: (() => void) | null = null

export function setRoleRefreshHandler(handler: (() => void) | null): void {
  roleRefreshHandler = handler
}

function sessionExpired(): void {
  setToken(null)
  try {
    window.localStorage.removeItem(MERCHANT_KEY)
  } catch {
    // A browser that blocks storage still runs the app for this visit.
  }
  if (sessionExpiredHandler) sessionExpiredHandler()
}

function serviceUnreachable(): ServiceError {
  return new ServiceError(
    'The service could not be reached. Check your connection and try again.',
    'service_unreachable',
    0,
    true,
  )
}

async function request<T>(
  path: string,
  init: { method?: string; body?: unknown; auth?: boolean; idempotent?: boolean; idempotencyKey?: string; bearerToken?: string; timeoutMs?: number } = {},
): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const token = getToken()
  // A named bearer token (the trial token) replaces the merchant
  // session for that call only, so a customer with no Rovlo
  // account never sends, or clears, a shop session.
  if (init.bearerToken) headers.Authorization = `Bearer ${init.bearerToken}`
  else if (init.auth !== false && token) headers.Authorization = `Bearer ${token}`
  // Writes carry an idempotency key so a repeat returns the first
  // result instead of applying twice. Two creates sit outside that
  // storage — making an API key or a webhook subscription — because
  // their answers carry a secret that must never be read back from
  // a stored response. Those pass idempotent: false and get no key.
  // A caller that retries after a lost response passes the same key
  // back in, so the repeat answers with the first result.
  if (init.method && init.method !== 'GET' && init.idempotent !== false) {
    headers['Idempotency-Key'] = init.idempotencyKey ?? newIdempotencyKey()
  }
  let response: Response
  try {
    response = await fetch(`${apiBase()}${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(init.timeoutMs ?? 15000),
    })
  } catch {
    throw serviceUnreachable()
  }
  let data: unknown = null
  let bodyReadable = true
  try {
    data = await response.json()
  } catch {
    // A body that is not JSON must not skip the session cleanup
    // below: the service always answers JSON, but a 401 with a
    // plain body still ends the session.
    bodyReadable = false
  }
  if (!response.ok) {
    // The sign-in has ended: clear the session and return to
    // sign-in, instead of leaving a signed-in screen looping on
    // errors. The in-flight call still reports the failure.
    if (response.status === 401 && init.auth !== false && !init.bearerToken) sessionExpired()
    // A role refusal says which role the call needed: refresh the
    // profile roles, so the screen stops offering an action this
    // merchant cannot take in this relationship.
    if (response.status === 403 && roleRefreshHandler) roleRefreshHandler()
    if (!bodyReadable) {
      throw new ServiceError('The service gave an answer the app could not read.', 'bad_response', response.status, true)
    }
    // A rate-limit answer names how long to wait, in seconds.
    let retryAfterSeconds: number | null = null
    if (response.status === 429) {
      const raw = response.headers.get('Retry-After')
      const parsed = raw === null ? Number.NaN : Number.parseInt(raw, 10)
      if (Number.isFinite(parsed) && parsed >= 0) retryAfterSeconds = parsed
    }
    const maybeError = (data as { error?: ApiError['error'] } | null)?.error
    if (maybeError && typeof maybeError.message === 'string') {
      const details = (
        maybeError.details !== null && typeof maybeError.details === 'object' && !Array.isArray(maybeError.details)
          ? (maybeError.details as Record<string, unknown>)
          : null
      )
      const reason = typeof details?.reason === 'string' ? details.reason : null
      throw new ServiceError(
        maybeError.message,
        maybeError.code,
        response.status,
        maybeError.retryable === true,
        retryAfterSeconds,
        reason,
        details,
      )
    }
    throw new ServiceError('The service could not complete that request.', 'request_failed', response.status, false, retryAfterSeconds)
  }
  if (!bodyReadable) {
    throw new ServiceError('The service gave an answer the app could not read.', 'bad_response', response.status, true)
  }
  return data as T
}

// Wire shapes, as the backend returns them. The shared contract
// defines the record shapes; these views add the fields the backend
// returns alongside them (balances, tills, attempts, history).

export type AccountRole = 'supplier' | 'shop'

export interface MerchantView {
  id: string
  name: string
  ownerName?: string | null
  // The side chosen at registration. Null on accounts created
  // before the choice existed; sign-in never asks again.
  accountRole?: AccountRole | null
  supplies?: string | null
  shopLocation?: string | null
  email: string
  createdAt: string
}

export interface TillView {
  id: string
  merchantId: string
  label: string
  createdAt: string
}

export interface TillPublicView {
  tillId: string
  merchantName: string
  label: string
}

export interface RelationshipBalances {
  totalAdvancesConfirmed: string
  totalObligations: string
  totalSettled: string
  outstandingObligations: string
  advanceBalanceRemaining: string
}

export type { RelationshipTrust }

export interface TrustTermsAgreement {
  stockThroughRovlo: true
  cashShareDue: true
  supplierMayPause: true
  warningDays?: number
}

export const TRUST_TERMS: TrustTermsAgreement = {
  stockThroughRovlo: true,
  cashShareDue: true,
  supplierMayPause: true,
  warningDays: 3,
}

export interface RelationshipView extends Relationship {
  termsVersion: number
  version: number
  balances: RelationshipBalances
}

// A supplier invite: the supplier sets the terms and generates
// one code and one join link per shop. The plain code comes back
// once, in the creation answer only. Lists carry the code hint,
// never the code, so a dead or waiting invite can be named
// without exposing the secret again.
export type SupplierInviteStatus = 'waiting' | 'accepted' | 'declined' | 'expired' | 'revoked'

export interface SupplierInvite {
  id: string
  status: SupplierInviteStatus
  codeHint: string
  terms: Terms
  trustWarningDays: number
  intendedAdvanceBaseUnits: string
  asset: Asset
  intendedGoods: string
  expiresAt: string
  createdAt: string
  acceptedRelationshipId: string | null
}

export interface SupplierInviteCreate {
  terms: Terms
  trustTerms: TrustTermsAgreement
  intendedAdvanceBaseUnits: string
  asset: Asset
  intendedGoods: string
  expiryDays: number
}

export interface ShopInvitePreview {
  invite: SupplierInvite
  supplier: { name: string; supplies: string | null }
}

export interface AdvanceView extends Advance {
  dueAt: string
  confirmedAt?: string
}

export interface SaleView extends Sale {
  qrPayload: QrPayload | null
  invoice?: string
  // The customer pay link on this sale, retailer reads only.
  // The shop reads waiting, opened, paid, expired, or cancelled
  // and nothing about the payer. The token stands only in the
  // answer that minted it, never on a later read, so the screen
  // holds it from that answer alone.
  payLink?: SalePayLink | null
}

// The split snapshot a recorded share carries, so a sale made
// under older terms still explains itself after the terms
// change: why the share came out as it did, the Funds to
// always keep it was made under, and the debt before and after
// settlement. Older records may not carry these fields yet;
// the screens read them defensively and fall back to the
// figures on the record.
export interface SplitSnapshotFields {
  splitReason?: string
  floatProtectionBaseUnits?: string
  fundsToKeepBaseUnits?: string
  debtBeforeBaseUnits?: string
  debtAfterSettlementBaseUnits?: string
  supplierShareBps?: number
  saleAmountBaseUnits?: string
}

export interface ObligationView extends ContractObligation, SplitSnapshotFields {
  termsVersion: number
  version: number
}

export type ReceiptObligationView = ContractReceipt['obligation'] & SplitSnapshotFields

export type ReceiptView = Omit<ContractReceipt, 'obligation'> &
  SplitSnapshotFields & { obligation: ReceiptObligationView }

// Screens read Receipt for the receipt record as the service
// returns it, split snapshot included when present.
export type Receipt = ReceiptView
export type Obligation = ObligationView

export interface SettlementAttemptView {
  id: string
  obligationId: string
  // Null when the attempt failed before submission, so no payment
  // hash exists: the screen renders a plain line instead of a
  // reference for those attempts.
  paymentHash: string | null
  payerStatus: PaymentStatus
  invoiceStatus: InvoiceStatus
  feeBaseUnits?: string
  // The recorded route of this attempt, when the backend payer
  // captured one. Absent when no route was reported.
  hops?: SettlementHop[]
  error?: string
  createdAt: string
}

export interface ObligationDetail extends ObligationView {
  settlementAttempts: SettlementAttemptView[]
  history: AuditEvent[]
}

export interface PaymentView {
  paymentHash: string
  kind: 'sale' | 'settlement' | 'refund'
  stored: Record<string, unknown>
  live: { payerStatus?: string | null; invoiceStatus?: string | null; feeBaseUnits?: string; error?: string }
}

export interface Page<T> {
  items: T[]
  nextCursor: string | null
}

export interface TermsProposalView extends ContractTermsProposal {
  currentTerms?: Terms
}

export interface AdjustmentProposalView {
  id: string
  obligationId: string
  newAmountBaseUnits: string
  reason: string
  proposedBy: string
  supplierConfirmed: boolean
  retailerConfirmed: boolean
  status: string
  createdAt: string
  expiresAt: string
  newObligationId?: string
  effectiveAt?: string
}

async function listAll<T>(path: string): Promise<T[]> {
  const items: T[] = []
  let cursor: string | null = null
  for (let page = 0; page < 10; page += 1) {
    const query: string = cursor ? `${path}${path.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}` : path
    const result: Page<T> = await request<Page<T>>(query)
    items.push(...result.items)
    cursor = result.nextCursor
    if (!cursor) break
  }
  return items
}


// ----------------------------------------------------------------
// Trial claim: a customer with no Rovlo account claims trial
// RVD and testnet CKB to their own wallet from the landing
// footer. The claim is a faucet only and pays nothing: paying
// happens on the shop pay page after scanning the shop QR
// code and connecting the same wallet there.
// ----------------------------------------------------------------

export interface TrialClaim {
  trialToken: string
  address: string
  amountRvdBaseUnits: string
  amountCkbBaseUnits: string
  txHash: string
  nextClaimAt: string
}

export const client = {
  getHealth: () => request<HealthResponse & { settlementEnabled?: boolean }>('/health', { auth: false }),

  // Public service configuration: network and chain explorer base.
  // Needs no credential. Read once at startup; chain links are
  // built from the served explorer base, never from a host written
  // into the app.
  getPublicConfig: () => request<PublicConfig>('/config', { auth: false }),

  signIn: (email: string, password: string) =>
    request<SessionResponse>('/auth/session', { method: 'POST', body: { email, password }, auth: false }),

  // Email sign-in codes. Requesting a code never says whether an
  // account exists for the email: the answer is the same either
  // way. A code lives 10 minutes and takes at most 5 verify
  // attempts; a fresh code waits out a 60-second cooldown. Verify
  // returns the same session shape as password sign-in, and a
  // first verify creates the account, so registration and sign-in
  // are one path. A code request while mail is down answers 503
  // with reason mail_unavailable.
  requestOtpCode: (email: string) =>
    request<{ message: string; expiresInSeconds: number }>('/auth/otp/request', {
      method: 'POST',
      body: { email },
      auth: false,
    }),

  verifyOtpCode: (email: string, code: string) =>
    request<SessionResponse>('/auth/otp/verify', { method: 'POST', body: { email, code }, auth: false }),

  walletChallenge: (purpose: 'signin' | 'link') =>
    request<{ challengeId: string; message: string; expiresAt: string }>(
      purpose === 'link' ? '/auth/wallet/link-challenge' : '/auth/wallet/challenge',
      { method: 'POST', body: { purpose }, auth: purpose === 'link' },
    ),

  walletVerify: (body: {
    challengeId: string
    address: string
    walletName?: string
    name?: string
    accountRole?: AccountRole
    supplies?: string
    shopLocation?: string
    signature: { signature: string; identity: string; signType: string }
  }) => request<SessionResponse>('/auth/wallet/verify', { method: 'POST', body, auth: false }),

  linkWallet: (body: {
    challengeId: string
    address: string
    walletName?: string
    signature: { signature: string; identity: string; signType: string }
  }) => request<{ wallets: unknown[] }>('/auth/wallet/link', { method: 'POST', body }),

  createMerchant: (
    name: string,
    email: string,
    password: string,
    ownerName?: string,
    accountRole?: AccountRole,
    detail?: string,
  ) =>
    request<MerchantView>('/merchants', {
      method: 'POST',
      body: {
        name,
        email,
        password,
        ...(ownerName ? { ownerName } : {}),
        ...(accountRole ? { accountRole } : {}),
        ...(accountRole === 'supplier' && detail ? { supplies: detail } : {}),
        ...(accountRole === 'shop' && detail ? { shopLocation: detail } : {}),
      },
      auth: false,
    }),

  // Footer notify list. The service stores the address and answers
  // whether it was already there, so the confirmation is real.
  joinWaitlist: (email: string) =>
    request<{ email: string; joined: boolean; alreadyJoined: boolean }>('/waitlist', {
      method: 'POST',
      body: { email },
      auth: false,
    }),

  // The merchant profile carries the tills and every relationship
  // role the merchant holds, so screens render role-correct
  // actions from the same record the service enforces.
  getMerchant: (id: string) => request<MerchantProfile>(`/merchants/${encodeURIComponent(id)}`),

  createTill: (merchantId: string, label: string) =>
    request<TillView>(`/merchants/${encodeURIComponent(merchantId)}/tills`, { method: 'POST', body: { label } }),

  getTillPublic: (tillId: string) => request<TillPublicView>(`/tills/${encodeURIComponent(tillId)}`, { auth: false }),

  // Supplier invites. Creation answers with the plain code once,
  // so it is sent without an idempotency key, like the other
  // secret-bearing creates: a stored answer must never replay it.
  createSupplierInvite: (body: SupplierInviteCreate) =>
    request<{ invite: SupplierInvite; code: string }>('/supplier/invites', {
      method: 'POST',
      body,
      idempotent: false,
    }),

  listSupplierInvites: async (): Promise<SupplierInvite[]> => {
    const answer = await request<{ items: SupplierInvite[] }>('/supplier/invites')
    return answer.items
  },

  revokeSupplierInvite: (id: string) =>
    request<SupplierInvite>(`/supplier/invites/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
      body: {},
    }),

  // Shop side of the same invite. Preview reads the supplier and
  // the exact terms without using the code up. A dead code
  // answers 409 with the true state in error.details.inviteStatus,
  // an unknown code answers 404, and a supplier account answers
  // 403. Accept and decline take a caller-held idempotency key so
  // a retry after a lost answer returns the first result.
  previewShopInvite: (code: string) =>
    request<ShopInvitePreview>('/shop/invites/preview', {
      method: 'POST',
      body: { code },
      idempotent: false,
    }),

  acceptShopInvite: (code: string, trustTerms: TrustTermsAgreement, idempotencyKey?: string) =>
    request<{ relationship: RelationshipView; invite: SupplierInvite }>('/shop/invites/accept', {
      method: 'POST',
      body: { code, trustTerms },
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }),

  declineShopInvite: (code: string, idempotencyKey?: string) =>
    request<SupplierInvite>('/shop/invites/decline', {
      method: 'POST',
      body: { code },
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }),

  createRelationship: (retailerId: string, terms: Terms, trustTerms?: TrustTermsAgreement) =>
    request<RelationshipView>('/relationships', {
      method: 'POST',
      body: { retailerId, terms, ...(trustTerms ? { trustTerms } : {}) },
    }),

  // The caller's relationships, newest activity first in the
  // service order, with role and status filters. Each row carries
  // lastSaleAt for the supplier retailer rows and the terms
  // proposal waiting on a confirmation, when one is waiting.
  listRelationships: (role?: 'supplier' | 'retailer', status?: string) => {
    const query = new URLSearchParams()
    if (role) query.set('role', role)
    if (status) query.set('status', status)
    query.set('limit', '100')
    return listAll<RelationshipView>(`/relationships?${query.toString()}`)
  },

  acceptRelationship: (id: string, trustTerms?: TrustTermsAgreement) =>
    request<RelationshipView>(`/relationships/${encodeURIComponent(id)}/accept`, {
      method: 'POST',
      body: trustTerms ? { trustTerms } : {},
    }),

  agreeTrustTerms: (id: string) =>
    request<RelationshipView>(`/relationships/${encodeURIComponent(id)}/trust-terms`, {
      method: 'POST',
      body: { trustTerms: TRUST_TERMS },
    }),

  pauseAdvances: (id: string, reason?: string) =>
    request<RelationshipView>(`/relationships/${encodeURIComponent(id)}/advance-pause`, {
      method: 'POST',
      body: reason ? { reason } : {},
    }),

  resumeAdvances: (id: string) =>
    request<RelationshipView>(`/relationships/${encodeURIComponent(id)}/advance-resume`, { method: 'POST', body: {} }),

  requestAdvanceResume: (id: string) =>
    request<RelationshipView>(`/relationships/${encodeURIComponent(id)}/advance-resume-request`, {
      method: 'POST',
      body: {},
    }),

  getRelationship: (id: string) => request<RelationshipView>(`/relationships/${encodeURIComponent(id)}`),

  // Closing ends a relationship for good. Either party may close.
  // A refusal while anything is open names the open counts in the
  // error details, so the screen can say exactly what still needs
  // settling; a waiting terms proposal never blocks closing.
  closeRelationship: (id: string) =>
    request<RelationshipView>(`/relationships/${encodeURIComponent(id)}/close`, { method: 'POST', body: {} }),

  // Terms changes need both sides. Either side proposes, the
  // side that proposed counts as confirmed, and the other side
  // confirms or declines from the proposal card. The current
  // terms keep applying while a proposal waits, a newer
  // proposal replaces the one still waiting, and a waiting
  // proposal expires after its open time. Each answer is read
  // defensively: the proposal itself, or the proposal wrapped
  // beside the relationship.
  proposeTerms: async (id: string, terms: Terms): Promise<TermsProposalView> => {
    const answer = await request<unknown>(`/relationships/${encodeURIComponent(id)}/terms`, {
      method: 'POST',
      body: { terms },
    })
    const proposal = unwrapTermsProposal<TermsProposalView>(answer)
    if (proposal === null) {
      throw new ServiceError('The terms proposal could not be read back. Nothing was changed on screen. Check Partners and try again.', 'bad_response', 0, true)
    }
    return proposal
  },

  confirmTerms: async (id: string, proposalId: string): Promise<TermsProposalView> => {
    const answer = await request<unknown>(
      `/relationships/${encodeURIComponent(id)}/terms/${encodeURIComponent(proposalId)}/confirm`,
      { method: 'POST', body: {} },
    )
    const proposal = unwrapTermsProposal<TermsProposalView>(answer)
    if (proposal === null) {
      throw new ServiceError('Your confirmation could not be read back. Check Partners before trying again.', 'bad_response', 0, true)
    }
    return proposal
  },

  declineTerms: async (id: string, proposalId: string): Promise<TermsProposalView> => {
    const answer = await request<unknown>(
      `/relationships/${encodeURIComponent(id)}/terms/${encodeURIComponent(proposalId)}/decline`,
      { method: 'POST', body: {} },
    )
    const proposal = unwrapTermsProposal<TermsProposalView>(answer)
    if (proposal === null) {
      throw new ServiceError('Your answer could not be read back. Check Partners before trying again.', 'bad_response', 0, true)
    }
    return proposal
  },

  pauseRelationship: (id: string) =>
    request<RelationshipView>(`/relationships/${encodeURIComponent(id)}/pause`, { method: 'POST', body: {} }),

  resumeRelationship: (id: string) =>
    request<RelationshipView>(`/relationships/${encodeURIComponent(id)}/resume`, { method: 'POST', body: {} }),

  createAdvance: (relationshipId: string, description: string, amountBaseUnits: string, asset: Asset, dueAt?: string) =>
    request<AdvanceView>('/advances', {
      method: 'POST',
      body: { relationshipId, description, amountBaseUnits, asset, ...(dueAt ? { dueAt } : {}) },
    }),

  confirmAdvance: (id: string) =>
    request<AdvanceView>(`/advances/${encodeURIComponent(id)}/confirm`, { method: 'POST', body: {} }),

  disputeAdvance: (id: string, reason: string) =>
    request<AdvanceView>(`/advances/${encodeURIComponent(id)}/dispute`, { method: 'POST', body: { reason } }),

  listAdvances: (relationshipId: string) =>
    listAll<AdvanceView>(`/advances?relationshipId=${encodeURIComponent(relationshipId)}&limit=100`),

  createSale: (input: {
    tillId: string
    relationshipId: string
    amountBaseUnits: string
    asset: Asset
    paymentMethod: 'fiber' | 'cash'
    description?: string
    // True asks for a customer pay link on the new sale. The
    // answer carries the link token once; no later read does.
    payLink?: boolean
  }) => request<SaleView>('/sales', { method: 'POST', body: input }),

  // Mint or rotate the pay link on a waiting sale. The answer
  // carries the new token once and the old link stops working,
  // so the call is sent without an idempotency key: its answer
  // is never stored for replay.
  mintPayLink: (id: string) =>
    request<SaleView>(`/sales/${encodeURIComponent(id)}/pay-link`, {
      method: 'POST',
      body: {},
      idempotent: false,
    }),

  getSale: (id: string) => request<SaleView>(`/sales/${encodeURIComponent(id)}`),

  // The relationship sales, newest first, with an optional status
  // filter. List items carry no invoice string: read the single
  // sale for the payment request.
  listSales: (relationshipId: string, status?: string) => {
    const query = new URLSearchParams({ relationshipId, limit: '100' })
    if (status) query.set('status', status)
    return listAll<SaleListItem>(`/sales?${query.toString()}`)
  },

  cancelSale: (id: string) => request<SaleView>(`/sales/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} }),

  reissueInvoice: (id: string) =>
    request<SaleView>(`/sales/${encodeURIComponent(id)}/invoice`, { method: 'POST', body: {} }),

  refundSale: (id: string, invoice: string, expectedVersion?: number) =>
    request<SaleView>(`/sales/${encodeURIComponent(id)}/refund`, {
      method: 'POST',
      body: { invoice, ...(expectedVersion !== undefined ? { expectedVersion } : {}) },
    }),

  recordCashPayment: (id: string, expectedVersion?: number) =>
    request<SaleView>(`/sales/${encodeURIComponent(id)}/cash-payment`, {
      method: 'POST',
      body: { ...(expectedVersion !== undefined ? { expectedVersion } : {}) },
    }),

  // Record a payment received on the retailer's app-held channel.
  // The service reads the payment on the LSP node itself — the
  // app's report alone never marks a sale Paid — and checks
  // amount, asset, payee, tenant, channel, and payment hash
  // against the sale. The same key is passed on retries after a
  // lost response, so a repeat answers with the first result.
  // Refusals name their reason in error.details.reason; see
  // recordAppHeldPaymentWithRetry in lsp.ts for the branches.
  recordAppHeldPayment: (id: string, invoice: string, paymentHash?: string, idempotencyKey?: string) =>
    request<AppHeldPaymentResult>(`/sales/${encodeURIComponent(id)}/app-held-payment`, {
      method: 'POST',
      body: { invoice, ...(paymentHash ? { paymentHash } : {}) },
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }),

  getPayment: (paymentHash: string) => request<PaymentView>(`/payments/${encodeURIComponent(paymentHash)}`),

  listObligations: (relationshipId: string, state?: string) =>
    listAll<ObligationView>(
      `/obligations?relationshipId=${encodeURIComponent(relationshipId)}&limit=100${
        state ? `&state=${encodeURIComponent(state)}` : ''
      }`,
    ),

  getObligation: (id: string) => request<ObligationDetail>(`/obligations/${encodeURIComponent(id)}`),

  retryObligation: (id: string) =>
    request<ObligationView>(`/obligations/${encodeURIComponent(id)}/retry`, { method: 'POST', body: {} }),

  // One large multi-part settlement for every supplier share
  // currently owed. The answer is checked against the contract
  // before the screen trusts it: settled must carry the
  // supplier confirmation, and recorded parts must add up.
  getLargeSettlement: async (relationshipId: string): Promise<LargeSettlementView> => {
    const view = await request<LargeSettlementView>(
      `/relationships/${encodeURIComponent(relationshipId)}/large-settlement`,
    )
    const problems = validateLargeSettlement(view)
    if (problems.length > 0) {
      throw new ServiceError('The large settlement record could not be read.', 'invalid_response', 0, true)
    }
    return view
  },

  sendLargeSettlement: async (
    relationshipId: string,
    expectedAmountBaseUnits?: string,
  ): Promise<LargeSettlementView> => {
    const view = await request<LargeSettlementView>(
      `/relationships/${encodeURIComponent(relationshipId)}/large-settlement`,
      {
        method: 'POST',
        body: expectedAmountBaseUnits ? { expectedAmountBaseUnits } : {},
      },
    )
    const problems = validateLargeSettlement(view)
    if (problems.length > 0) {
      throw new ServiceError('The large settlement record could not be read.', 'invalid_response', 0, true)
    }
    return view
  },

  cancelLargeSettlement: async (relationshipId: string): Promise<LargeSettlementView> => {
    const view = await request<LargeSettlementView>(
      `/relationships/${encodeURIComponent(relationshipId)}/large-settlement/cancel`,
      { method: 'POST', body: {} },
    )
    const problems = validateLargeSettlement(view)
    if (problems.length > 0) {
      throw new ServiceError('The large settlement record could not be read.', 'invalid_response', 0, true)
    }
    return view
  },

  // One hold invoice: a supplier advance held until the
  // retailer confirms stock, inside a short window in hours.
  // Rovlo holds the release key, so the answer is checked to
  // state that operator trust plainly before the screen
  // trusts it.
  getHoldInvoice: async (relationshipId: string): Promise<HoldView> => {
    const view = await request<HoldView>(`/relationships/${encodeURIComponent(relationshipId)}/hold-invoice`)
    if (validateHold(view).length > 0) {
      throw new ServiceError('The hold record could not be read.', 'invalid_response', 0, true)
    }
    return view
  },

  createHoldInvoice: async (
    relationshipId: string,
    amountBaseUnits: string,
    windowHours: number,
  ): Promise<HoldView> => {
    const view = await request<HoldView>(`/relationships/${encodeURIComponent(relationshipId)}/hold-invoice`, {
      method: 'POST',
      body: { amountBaseUnits, windowHours },
    })
    if (validateHold(view).length > 0) {
      throw new ServiceError('The hold record could not be read.', 'invalid_response', 0, true)
    }
    return view
  },

  holdInvoiceAction: async (
    relationshipId: string,
    action: 'fund' | 'confirm' | 'cancel' | 'dispute',
    reason?: string,
  ): Promise<HoldView> => {
    const view = await request<HoldView>(
      `/relationships/${encodeURIComponent(relationshipId)}/hold-invoice/${action}`,
      { method: 'POST', body: reason ? { reason } : {} },
    )
    if (validateHold(view).length > 0) {
      throw new ServiceError('The hold record could not be read.', 'invalid_response', 0, true)
    }
    return view
  },

  disputeObligation: (id: string, reason: string, expectedVersion?: number) =>
    request<ObligationView>(`/obligations/${encodeURIComponent(id)}/dispute`, {
      method: 'POST',
      body: { reason, ...(expectedVersion !== undefined ? { expectedVersion } : {}) },
    }),

  adjustObligation: (id: string, newAmountBaseUnits: string, reason: string, expectedVersion?: number) =>
    request<AdjustmentProposalView>(`/obligations/${encodeURIComponent(id)}/adjust`, {
      method: 'POST',
      body: { newAmountBaseUnits, reason, ...(expectedVersion !== undefined ? { expectedVersion } : {}) },
    }),

  confirmAdjustment: (id: string, proposalId: string) =>
    request<AdjustmentProposalView>(`/obligations/${encodeURIComponent(id)}/adjust/${encodeURIComponent(proposalId)}/confirm`, {
      method: 'POST',
      body: {},
    }),

  getReceipt: (saleId: string) => request<ReceiptView>(`/receipts/${encodeURIComponent(saleId)}`),

  // The relationship receipts, newest first, in the same shape as
  // the single receipt. No sale ID is needed to open the list.
  listReceipts: (relationshipId: string) =>
    listAll<ReceiptView>(`/receipts?relationshipId=${encodeURIComponent(relationshipId)}&limit=100`),

  listAuditEvents: (relationshipId?: string, saleId?: string) => {
    const query = new URLSearchParams()
    if (relationshipId) query.set('relationshipId', relationshipId)
    if (saleId) query.set('saleId', saleId)
    query.set('limit', '100')
    return listAll<AuditEvent>(`/audit-events?${query.toString()}`)
  },

  // Business software calls the same records through scoped API
  // keys, and webhooks push record changes to a receiver the
  // merchant controls. Both creates carry a secret that appears
  // once, in the creation answer, and can never be read back —
  // so these two creates are sent without an idempotency key.
  createApiKey: (label: string, scopes: ApiScope[]) =>
    request<ApiKeyCreated>('/api-keys', {
      method: 'POST',
      body: { label, scopes } satisfies CreateApiKeyRequest,
      idempotent: false,
    }),

  revokeApiKey: (id: string) =>
    request<{ id: string }>(`/api-keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // The caller's own keys, including revoked ones with revokedAt.
  // A listed key never carries its secret.
  listApiKeys: () => listAll<ApiKey>('/api-keys?limit=100'),

  createWebhook: (url: string, events: WebhookEvent[]) =>
    request<WebhookSubscriptionCreated>('/webhooks', {
      method: 'POST',
      body: { url, events } satisfies CreateWebhookRequest,
      idempotent: false,
    }),

  // The caller's own subscriptions, including disabled ones with
  // disabledAt. Secrets are never listed.
  listWebhooks: () => listAll<WebhookSubscription>('/webhooks?limit=100'),

  // Disabling stops deliveries and closes pending ones as failed.
  // Disabling twice returns the same record.
  disableWebhook: (id: string) =>
    request<WebhookSubscription>(`/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // App-held receiving channels. Both calls need the signed-in
  // merchant session; API keys are refused by the service. The
  // configuration is read fresh before each channel open, because
  // every value is generated from the running node on each call.
  getLspConfig: () => request<LspNetworkConfig>('/lsp/config'),

  // Live liquidity health: hub channels and the receiving
  // service aggregate, read by the service on every call. The
  // answer is validated before any figure is shown; a malformed
  // answer is an error, never a panel of invented numbers.
  getLiquidity: async () => {
    const answer = await request<LiquidityResponse>('/liquidity')
    if (validateLiquidityResponse(answer).length > 0) {
      throw new ServiceError('Liquidity health could not be read right now.', 'bad_response', 502, true)
    }
    return answer
  },

  // Records an inbound top-up request with the operator. The
  // record never clears the alert by itself: only a fresh
  // channel read at or above the alert line does that.
  requestLiquidityTopUp: async (body: LiquidityTopUpRequest, idempotencyKey?: string) => {
    const answer = await request<LiquidityTopUpRecord>('/liquidity/top-up-requests', {
      method: 'POST',
      body,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    })
    if (validateLiquidityTopUpRecord(answer).length > 0) {
      throw new ServiceError('The top-up request could not be read back right now.', 'bad_response', 502, true)
    }
    return answer
  },

  // Registration carries a secret-bearing answer, so it is sent
  // without an idempotency key: its answer is never stored for
  // replay, and every attempt carries a fresh signed request.
  registerLspTenant: (body: LspRegistrationRequest) =>
    request<LspRegistration>('/lsp/registration', { method: 'POST', body, idempotent: false, timeoutMs: LONG_REQUEST_TIMEOUT_MS }),
  // Trial claim to a wallet address. No account, no session.
  // The claim is a faucet only; it pays nothing.
  claimTrial: (address: string) =>
    request<TrialClaim>('/trial/claim', { method: 'POST', body: { address }, auth: false, idempotent: false, timeoutMs: LONG_REQUEST_TIMEOUT_MS }),

  // Customer pay link. Reading the link needs no account: the
  // token names one sale and the answer carries only the shop,
  // till, amount, expiry, status, and the one bound payment
  // request while payable. Reserve holds the sale for one
  // payment attempt so two people cannot both pay it, and its
  // answer carries the bound request to the payer holding it.
  // Payment reports the sent payment for recipient
  // confirmation, and the page then polls the read: there is
  // no separate check call. Paid only ever comes back from
  // the service, never from the payer side.
  getPayLink: async (token: string): Promise<PayLinkView> =>
    normalizePayLink(
      await request<unknown>(`/pay/${encodeURIComponent(token)}`, { auth: false, idempotent: false }),
    ),

  // Reserve and payment report carry the customer session when
  // the page holds one. That binds the paying wallet, tenant,
  // and channel, so Rovlo can cover the verified routing fee
  // back to the same channel after the shop confirms.
  reservePayLink: async (
    token: string,
    attemptId: string,
    customerToken?: string | null,
    channelId?: string | null,
  ): Promise<PayLinkView> =>
    normalizePayLink(
      await request<unknown>(`/pay/${encodeURIComponent(token)}/reserve`, {
        method: 'POST',
        body: { attemptId, ...(channelId ? { channelId } : {}) },
        auth: false,
        ...(customerToken ? { bearerToken: customerToken } : {}),
        idempotent: false,
      }),
    ),

  releasePayLink: async (token: string, attemptId: string): Promise<PayLinkView> =>
    normalizePayLink(
      await request<unknown>(`/pay/${encodeURIComponent(token)}/release`, {
        method: 'POST',
        body: { attemptId },
        auth: false,
        idempotent: false,
      }),
    ),

  reportPayLinkPayment: async (
    token: string,
    attemptId: string,
    paymentHash: string,
    customerToken?: string | null,
    channelId?: string | null,
  ): Promise<PayLinkView> =>
    normalizePayLink(
      await request<unknown>(`/pay/${encodeURIComponent(token)}/payment`, {
        method: 'POST',
        body: { attemptId, paymentHash, ...(channelId ? { channelId } : {}) },
        auth: false,
        ...(customerToken ? { bearerToken: customerToken } : {}),
        idempotent: false,
      }),
    ),

  // Rovlo fee cover after paid. The first call reads the exact
  // verified routing fee. The next call carries one invoice for
  // that exact fee on the channel that paid. Repeating the call
  // is safe: one cover stands per paid link.
  payLinkFeeCover: async (
    token: string,
    customerToken: string,
    body: { invoice?: string; channelId?: string } = {},
  ): Promise<PayLinkFeeCover> =>
    normalizePayLinkFeeCover(
      await request<unknown>(`/pay/${encodeURIComponent(token)}/fee-cover`, {
        method: 'POST',
        body,
        auth: false,
        bearerToken: customerToken,
        idempotent: false,
      }),
    ),

  // Customer session: the wallet signs a one-time challenge, the
  // same shape as wallet sign-in, and the answer carries a
  // customer token plus the claim state for that wallet. The
  // claim and the channel calls run under that token, so a claim
  // can only go to a wallet its owner proved, and a ready
  // balance stays reachable after the claim day has passed.
  customerWalletChallenge: () =>
    request<{ challengeId: string; message: string; expiresAt: string }>(
      '/customer/wallet/challenge',
      { method: 'POST', body: {}, auth: false },
    ),

  customerWalletVerify: async (body: {
    challengeId: string
    address: string
    walletName?: string
    signature: { signature: string; identity: string; signType: string }
  }): Promise<CustomerSession> =>
    normalizeCustomerSession(
      await request<unknown>('/customer/wallet/verify', {
        method: 'POST',
        body,
        auth: false,
        idempotent: false,
      }),
      body.address,
    ),

  getCustomerClaimState: async (customerToken: string): Promise<CustomerClaimState> =>
    normalizeClaimState(
      await request<unknown>('/customer/claim', { auth: false, bearerToken: customerToken }),
    ),

  // The claim goes only to the session wallet, so the body
  // names no address. The answer is the standing claim state:
  // sent, already claimed inside the window, or unknown.
  claimCustomer: async (customerToken: string, address: string): Promise<CustomerClaim> =>
    normalizeCustomerClaim(
      await request<unknown>('/customer/claim', {
        method: 'POST',
        body: {},
        auth: false,
        bearerToken: customerToken,
        idempotent: false,
        timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      }),
      address,
    ),

  getCustomerLspConfig: (customerToken: string) =>
    request<LspNetworkConfig>('/customer/lsp/config', {
      method: 'POST',
      body: {},
      auth: false,
      bearerToken: customerToken,
    }),

  // The answer binds the tenant to the customer wallet, not a
  // merchant: wallet, access token, expiry, and tenant status.
  registerCustomerLspTenant: (customerToken: string, body: LspRegistrationRequest) =>
    request<CustomerLspRegistration>('/customer/lsp/registration', {
      method: 'POST',
      body,
      auth: false,
      bearerToken: customerToken,
      idempotent: false,
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    }),

  // Accept the waiting channel opening for the exact amount this
  // sale needs ready, which is not always the full claim amount.
  acceptCustomerChannel: (customerToken: string, amountBaseUnits: string) =>
    request<CustomerChannelAcceptResult>('/customer/lsp/accept-channel', {
      method: 'POST',
      body: { amountBaseUnits },
      auth: false,
      bearerToken: customerToken,
      timeoutMs: 100000,
    }),
}

export function readMerchant(): MerchantView | null {
  try {
    const raw = window.localStorage.getItem(MERCHANT_KEY)
    return raw ? (JSON.parse(raw) as MerchantView) : null
  } catch {
    return null
  }
}

// The public service configuration, read once at startup and
// kept for the visit. Chain links are built from the served
// explorer base only; no explorer host is written into the app.
let cachedPublicConfig: PublicConfig | null = null

export async function loadPublicConfig(): Promise<PublicConfig> {
  if (cachedPublicConfig !== null) return cachedPublicConfig
  const config = await client.getPublicConfig()
  const problems = validatePublicConfig(config)
  if (problems.length > 0) {
    throw new Error('The service configuration could not be read, so chain links are not shown.')
  }
  cachedPublicConfig = config
  return config
}

export function getCachedPublicConfig(): PublicConfig | null {
  return cachedPublicConfig
}

export function explorerTxUrl(paymentHash: string): string | null {
  if (cachedPublicConfig === null) return null
  return `${cachedPublicConfig.explorerBaseUrl}/transaction/${paymentHash}`
}

export function explorerAddressUrl(address: string): string | null {
  if (cachedPublicConfig === null) return null
  return `${cachedPublicConfig.explorerBaseUrl}/address/${address}`
}

export function storeMerchant(merchant: MerchantView | null): void {
  try {
    if (merchant === null) window.localStorage.removeItem(MERCHANT_KEY)
    else window.localStorage.setItem(MERCHANT_KEY, JSON.stringify(merchant))
  } catch {
    // A browser that blocks storage still runs the app for this visit.
  }
}

export type {
  Advance,
  ApiKey,
  ApiKeyCreated,
  ApiScope,
  AppHeldPaymentResult,
  Asset,
  AuditEvent,
  HealthResponse,
  InvoiceStatus,
  HoldView,
  LargeSettlementView,
  LiquidityChannel,
  LiquidityResponse,
  LiquidityTopUpRecord,
  LiquidityTopUpRequest,
  LspNetworkConfig,
  LspRegistration,
  LspRegistrationRequest,
  MerchantProfile,
  PaymentAttempt,
  PaymentStatus,
  PublicConfig,
  QrPayload,
  Relationship,
  RoleAssignment,
  Sale,
  SaleListItem,
  SessionResponse,
  SettlementProof,
  Terms,
  WebhookEvent,
  WebhookSubscription,
  WebhookSubscriptionCreated,
}
