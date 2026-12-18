import type {
  AdvanceStatus,
  ApiScope,
  CustomerClaimState,
  ErrorCode,
  InvoiceStatus,
  MerchantRole,
  ObligationStatus,
  PayLinkFeeCoverStatus,
  PayLinkStatus,
  PaymentStatus,
  RelationshipStatus,
  RepaymentCadence,
  SupplierInviteStatus,
  SalePayLinkStatus,
  SaleStatus,
  WebhookEvent,
} from "./status.js";

// The side of the trade an account registered as. Registration
// asks once and stores it; sign-in never asks again. Accounts
// created before the choice existed carry null, and nothing is
// invented for them. The role in one relationship still comes
// from that relationship, so one person can trade on both sides.
export type AccountRole = "supplier" | "shop";

export interface Merchant {
  id: string;
  name: string;
  ownerName?: string | null;
  accountRole?: AccountRole | null;
  supplies?: string | null;
  shopLocation?: string | null;
  email: string;
  createdAt: string;
}

// One relationship role held by a merchant. Sign-in and the
// merchant profile carry the merchant's current assignments so
// the app can label screens from the same record the service
// enforces.
export interface RoleAssignment {
  relationshipId: string;
  role: MerchantRole;
}

export interface Till {
  id: string;
  merchantId: string;
  label: string;
  createdAt: string;
}

/**
 * The merchant profile read. Carries the merchant record, the
 * tills the merchant owns, and every relationship role the
 * merchant holds, so a client can render role-correct actions
 * without a second request.
 */
export interface MerchantProfile extends Merchant {
  tills: Till[];
  roles: RoleAssignment[];
}

export interface SessionResponse {
  token: string;
  merchant: Merchant;
  roles: RoleAssignment[];
}

// Public service configuration the app reads before sign-in.
// The explorer base is where chain links open; it is an https
// origin with no trailing slash, and the app appends the
// transaction or address path for the record it shows.
export interface PublicConfig {
  network: string;
  explorerBaseUrl: string;
}

export interface UdtTypeScript {
  codeHash: string;
  hashType: "type" | "data" | "data1" | "data2";
  args: string;
}

export interface Asset {
  code: string;
  decimals: number;
  // Present for UDT assets. The script identifies the asset on chain;
  // a receipt or QR payload naming a UDT without it is invalid.
  udtTypeScript?: UdtTypeScript;
}

export interface SettlementProof {
  paymentHash: string;
  // True only when the recipient invoice reached Paid, which means the
  // payment preimage was revealed. A payer-side Success alone is not proof.
  // The backend records this only after reading Paid on the recipient node.
  preimageRevealed: boolean;
  // The proof is bound to one settlement leg: amount, asset, chain, and
  // the side that received the funds. A proof that does not match the
  // obligation it claims to settle is invalid.
  amountBaseUnits: string;
  assetCode: string;
  chainHash: string;
  recipientRole: "merchant" | "supplier";
  settledAt: string;
}

export interface Money {
  amountBaseUnits: string;
  asset: Asset;
}

export interface ApiError {
  error: {
    code: ErrorCode;
    message: string;
    details: Record<string, unknown>;
    // True when the caller may safely retry the same request with the
    // same idempotency key. A timeout is never a definitive failure.
    retryable?: boolean;
  };
}

export interface QrPayload {
  v: 1;
  // CKB chain hash the invoice belongs to. A payload from another chain
  // is rejected so receipts can never cross networks.
  chainHash: string;
  tillId: string;
  saleId: string;
  amountBaseUnits: string;
  asset: Asset;
  invoice: string;
}

// One recorded hop of a settlement payment, captured only from
// the backend payer: the router the payer node reported for the
// payment, or the explicit router the backend itself submitted.
// A payment whose route was never reported carries no hops at
// all; a route is never reconstructed or guessed after the fact.
export interface SettlementHop {
  // Public key of the node this hop delivers to, bare compressed
  // hex as Fiber reports it.
  targetPubkey: string;
  // The channel the hop travelled over, by its funding outpoint.
  channelOutpoint: string;
  // What the target node received on this hop, in base units of
  // the settlement asset.
  amountReceivedBaseUnits: string;
  // The routing fee this hop accounts for, present only when the
  // recorded hop amounts add up to the settled attempt fee
  // exactly, so the per-hop figures never disagree with the total.
  feeBaseUnits?: string;
}

// Why a paid sale created no supplier share, stated on the
// obligation and the receipt so neither side has to guess.
// "protected": the sale was at or under Funds to always keep.
// "nothing_owed": no confirmed advance balance was left to repay.
// "rounded_to_zero": the share rounded down to nothing at the
// nearest 0.001 of the asset. "zero_share": the agreed supplier
// share is 0 percent, so no share arises on any sale. Absent when
// a share is owed, and absent on records made before the reason
// was stored when the stored record does not prove it.
export type ShareReason = "protected" | "nothing_owed" | "rounded_to_zero" | "zero_share";

// The split as it stood when one sale was paid, carried on the
// obligation and the receipt so the record keeps explaining
// itself after the terms change. Funds to always keep and the
// supplier share percent are the terms of that sale. The debt
// figures are the advance balance still open just before the
// sale, and that balance once this sale share has settled: the
// second is the first minus this share, exactly. While the share
// is Due the debt on record still stands at the first figure.
// Absent on records made before the snapshot was stored when the
// stored record does not prove the figures.
export interface SplitSnapshot {
  floatProtectionBaseUnits?: string;
  supplierShareBps?: number;
  debtBeforeBaseUnits?: string;
  debtAfterSettlementBaseUnits?: string;
}

export interface ReceiptObligation extends SplitSnapshot {
  id: string;
  amountBaseUnits: string;
  state: ObligationStatus;
  shareReason?: ShareReason;
  settlementPaymentHash?: string;
  settlementProof?: SettlementProof;
  // The exact routing fee of the settled attempt whose payment
  // hash matches the settlement proof, in base units of the
  // receipt asset. Present only on a settled obligation whose
  // settled attempt recorded a fee; absent when no fee was
  // recorded, never a guessed or estimated figure. This is the
  // supplier leg fee, distinct from the sale leg feeBaseUnits.
  settlementFeeBaseUnits?: string;
  // The recorded route of that same settled attempt, when the
  // backend payer captured one. Absent when no route was
  // recorded for the payment.
  settlementHops?: SettlementHop[];
  // Present when this obligation settled as part of one large
  // multi-part settlement. The fee named here is the total fee
  // of the whole large payment, never this sale share alone,
  // and the part count is routing detail, not proof. Proof is
  // the supplier confirmation behind settlementProof.
  largeSettlement?: LargeSettlementReceipt;
  pendingReason?: string;
  reversalReason?: string;
}

export interface Receipt {
  saleId: string;
  tillId: string;
  relationshipId: string;
  chainHash: string;
  amountBaseUnits: string;
  asset: Asset;
  // How the customer paid. Fiber receipts carry the payment hash of
  // the settled payment. A cash sale has no payment reference:
  // paymentHash is null and the fee is 0, and the receipt never
  // claims a Fiber payment.
  paymentMethod: "fiber" | "cash";
  paymentHash: string | null;
  invoiceStatus: InvoiceStatus;
  feeBaseUnits: string;
  obligation: ReceiptObligation;
  createdAt: string;
  paidAt: string;
}

// An adjustment changes an obligation amount by agreement. One party
// proposes; the other confirms. The proposal applies only when both
// sides have confirmed, and the original obligation becomes Adjusted
// with a new obligation carrying the agreed remainder.
export interface AdjustmentProposal {
  id: string;
  obligationId: string;
  newAmountBaseUnits: string;
  reason: string;
  proposedBy: string;
  supplierConfirmed: boolean;
  retailerConfirmed: boolean;
  status: "pending" | "applied" | "superseded";
  newObligationId?: string;
  createdAt: string;
  // A pending proposal expires 7 days after creation. An expired
  // proposal can no longer be confirmed and no longer blocks a new
  // proposal for the same obligation.
  expiresAt: string;
  effectiveAt?: string;
}

export interface Terms {
  cadence: RepaymentCadence;
  // Supplier share of each sale for the per-sale cadence, in basis
  // points (6000 means 60 percent). Batch cadences settle the same
  // share on their schedule.
  supplierShareBps: number;
  // Funds to always keep. A sale at or below this amount is
  // protected in full and creates no supplier share. A sale over
  // it splits on the whole sale amount, so the shop can keep less
  // than this figure on a sale just over the line: it is a
  // threshold, not a floor under every sale. The supplier share
  // rounds down to the nearest 0.001 of the asset and the
  // remainder stays with the shop. The figure must be stated: 0
  // protects no sale, and an empty or missing figure is invalid.
  // It may not pass the intended advance on an invite, or the
  // confirmed advance total on a terms proposal.
  floatProtectionBaseUnits: string;
  // Days after an obligation falls due before it reads as overdue.
  graceDays: number;
  disputeWindowHours: number;
}

export type TermsProposalStatus =
  | "pending"
  | "applied"
  | "declined"
  | "expired"
  | "superseded";

// One proposed change to the agreed terms. The side that proposes
// counts as confirmed. The other side confirms, and the new terms
// apply to new sales from that moment, or declines, and the
// current terms stand. A proposal left unanswered for 7 days
// expires and the current terms stand. A newer proposal replaces
// a waiting one, which then reads superseded and can no longer be
// confirmed. Closing a relationship supersedes a waiting
// proposal, so a proposal neither party confirms never blocks the
// close. Sales made while a proposal waits use the current terms.
export interface TermsProposal {
  id: string;
  relationshipId: string;
  terms: Terms;
  proposedBy: string;
  supplierConfirmed: boolean;
  retailerConfirmed: boolean;
  status: TermsProposalStatus;
  createdAt: string;
  // When a waiting proposal stops being answerable, 7 days after
  // it was proposed. Null only on a proposal made before expiry
  // existed: that proposal carries no expiry and none is invented
  // for it.
  expiresAt: string | null;
  // Who declined, and when. Present only on a declined proposal.
  declinedBy?: string;
  declinedAt?: string;
  effectiveAt?: string;
  // The terms in force when this proposal was made, so the card
  // reads current to proposed exactly even after a later change.
  // Absent only on a proposal made before the snapshot was
  // stored, where no earlier terms are invented for it.
  previousTerms?: Terms;
  // The newer proposal that replaced this one. Present only on a
  // superseded proposal replaced by a newer proposal, never on
  // one superseded by closing the relationship.
  supersededById?: string;
}

// Shop trust record: agreed stock terms, no-sale warning, cash
// share due, advance pause, and credit history read from stored
// sales and obligations. Rovlo cannot see a cash sale it never
// touches, so no field claims detection of unrecorded sales.
export interface RelationshipTrust {
  supplierAgreedAt: string | null;
  retailerAgreedAt: string | null;
  termsAgreed: boolean;
  warningDays: number;
  state: "terms_pending" | "on_track" | "no_sales_warning" | "cash_share_due" | "advance_paused";
  lastRecordedSaleAt: string | null;
  daysSinceRecordedSale: number | null;
  recordedSales: number;
  fiberSales: number;
  cashSales: number;
  settledShares: number;
  repaidBaseUnits: string;
  cashShareDueBaseUnits: string;
  cashShareDueObligationId: string | null;
  cashSharePaidBaseUnits: string;
  advancePausedAt: string | null;
  advancePauseReason: string | null;
  resumeRequestedAt: string | null;
}

export interface Relationship {
  id: string;
  supplierId: string;
  retailerId: string;
  // Business names of both sides, so each interface names the
  // other party without a second read. Null only if a record is
  // missing, never invented.
  supplierName: string | null;
  retailerName: string | null;
  status: RelationshipStatus;
  terms: Terms;
  supplierConfirmed: boolean;
  retailerConfirmed: boolean;
  createdAt: string;
  // The newest sale time on this relationship, or null before
  // the first sale. Relationship rows render from it without a
  // second read.
  lastSaleAt: string | null;
  // The terms proposal waiting on a confirmation, or null. A
  // proposal one party made reads here for the other party in
  // any later session until it is confirmed or superseded.
  pendingTermsProposal: TermsProposal | null;
  // The most recent terms proposal in any state, or null before
  // the first one. Both sides read the same outcome here:
  // waiting, applied, declined, expired, or replaced by a newer
  // proposal. The waiting one, when there is one, is the same
  // record pendingTermsProposal carries.
  latestTermsProposal: TermsProposal | null;
  // Every terms proposal on this relationship, oldest first, in
  // any state. A replaced, declined, expired, or applied proposal
  // stays readable on both sides after the waiting slot clears
  // and after either side reloads. The waiting and latest
  // records above are the same records as their entries here.
  termsProposalHistory: TermsProposal[];
  trust: RelationshipTrust;
}

// The stock-through-Rovlo agreement both sides make. All three
// clauses stand together: stock moves through Rovlo, a cash sale
// outside Rovlo still owes the supplier share, and the supplier
// may pause the next advance. The warning window names how many
// days without a recorded sale raise the check-in.
export interface TrustTermsAgreement {
  stockThroughRovlo: true;
  cashShareDue: true;
  supplierMayPause: true;
  warningDays?: number;
}

// One supplier invite a shop can answer with its code. The code
// itself is shown once, when the invite is created, and never
// appears here: the hint carries only its last four characters,
// enough for the supplier to tell their invites apart. The
// intended advance names the stock the supplier plans to send
// first. It is a plan carried on the invite, never a debt: no
// advance and no obligation exist until the supplier records a
// real advance on the accepted relationship.
export interface SupplierInvite {
  id: string;
  status: SupplierInviteStatus;
  codeHint: string;
  terms: Terms;
  trustWarningDays: number;
  intendedAdvanceBaseUnits: string;
  asset: Asset;
  intendedGoods: string | null;
  expiresAt: string;
  createdAt: string;
  acceptedRelationshipId: string | null;
}

export interface CreateSupplierInviteRequest {
  terms: Terms;
  trustTerms: TrustTermsAgreement;
  intendedAdvanceBaseUnits: string;
  asset: Asset;
  intendedGoods?: string;
  // Days the code stays open, 1 to 30. Absent means 7.
  expiryDays?: number;
}

// The create answer is the one place the full code appears. The
// same code is the join link token the app builds its link from.
export interface SupplierInviteCreated {
  invite: SupplierInvite;
  code: string;
}

export interface SupplierInviteList {
  items: SupplierInvite[];
  nextCursor: string | null;
}

// What a shop reads before answering: the invite terms and the
// supplier behind them. Reading changes nothing; the invite
// still waits until the shop accepts or declines.
export interface SupplierInvitePreview {
  invite: SupplierInvite;
  supplier: {
    name: string;
    supplies: string | null;
  };
}

export interface ShopInviteCodeRequest {
  code: string;
}

export interface AcceptSupplierInviteRequest {
  code: string;
  trustTerms: TrustTermsAgreement;
}

export interface SupplierInviteAccepted {
  relationship: Relationship;
  invite: SupplierInvite;
}

export interface Advance {
  id: string;
  relationshipId: string;
  description: string;
  amountBaseUnits: string;
  asset: Asset;
  status: AdvanceStatus;
  // The retailer's stated reason when the advance stands disputed.
  // The dispute call requires a reason, and the record keeps the
  // latest one so both parties read the same words.
  disputeReason?: string;
  createdAt: string;
}

export interface PaymentAttempt {
  // The Fiber payment hash. Null on a cash sale, which has no
  // payment reference.
  paymentHash: string | null;
  // For an app-held attempt the service observed the recipient
  // side only: a succeeded delivery proves the payer side
  // completed, so payerStatus reads Success with invoiceStatus
  // Paid as the recipient-side read behind it.
  payerStatus: PaymentStatus;
  invoiceStatus: InvoiceStatus;
  feeBaseUnits?: string;
  error?: string;
  createdAt: string;
}

export interface Sale {
  id: string;
  tillId: string;
  relationshipId: string;
  amountBaseUnits: string;
  asset: Asset;
  description?: string;
  status: SaleStatus;
  paymentMethod: "fiber" | "cash";
  // Where a Fiber payment for this sale is received: "backend" on
  // the merchant node invoice the service issued, or "app-held"
  // on the retailer's own channel through the hosted LSP node.
  // Recording an app-held payment moves the sale to "app-held"
  // and supersedes the backend invoice. Cash sales read
  // "backend".
  receiving: "backend" | "app-held";
  attempts: PaymentAttempt[];
  // Optimistic concurrency: every mutation increments version, and a
  // write carrying a stale version is rejected as a conflict.
  version: number;
  createdAt: string;
  paidAt?: string;
  // The live backend invoice and its QR payload on the
  // single-sale response while the sale waits. The list
  // response carries neither.
  invoice?: string;
  qrPayload?: QrPayload | null;
  // The customer pay link on this sale, for the retailer who
  // owns the sale. Null when the sale carries no link, and
  // absent on a supplier read: whether a customer opened the
  // link is the shop's business alone. The token appears only
  // in the response that minted it, never on a later read.
  payLink?: SalePayLink | null;
}

// The pay link as the retailer reads it on the sale record.
// The state is the narrow shop state: waiting, opened, paid,
// expired, or cancelled. The token is the secret the customer
// link carries; it is shown once when minted and only its hash
// is stored, so no later read can return it.
export interface SalePayLink {
  status: SalePayLinkStatus;
  openedAt: string | null;
  expiresAt: string;
  paidAt: string | null;
  token?: string;
}

// One row of the sales list: the sale's state and attempts,
// with no invoice string and no QR payload. The parties read
// those on the single-sale response. The fields are spelled
// out rather than inherited, so the list shape can never grow
// an invoice by accident.
export interface SaleListItem {
  id: string;
  tillId: string;
  relationshipId: string;
  amountBaseUnits: string;
  asset: Asset;
  description?: string;
  status: SaleStatus;
  paymentMethod: "fiber" | "cash";
  receiving: "backend" | "app-held";
  attempts: PaymentAttempt[];
  version: number;
  createdAt: string;
  paidAt?: string;
  qrPayload: null;
  // The narrow pay link state, retailer reads only, as on the
  // single-sale response. The token never appears in a list.
  payLink?: SalePayLink | null;
}

export interface Obligation extends SplitSnapshot {
  id: string;
  relationshipId: string;
  saleId: string;
  amountBaseUnits: string;
  asset: Asset;
  state: ObligationStatus;
  // Why no share arose. Present on a waived share the record can
  // explain. The sale amount and the split snapshot sit beside it.
  shareReason?: ShareReason;
  saleAmountBaseUnits?: string;
  pendingReason?: string;
  settlementPaymentHash?: string;
  settlementProof?: SettlementProof;
  reversalReason?: string;
  // When settlement falls due under the cadence that created the
  // obligation. Batch cadences carry a future due time.
  dueAt: string;
  // The adjustment proposal currently waiting on the other party,
  // when one is pending and unexpired. The obligation detail
  // response carries it so the app can show the proposed amount
  // and who must answer. Absent when no proposal is pending.
  pendingProposal?: AdjustmentProposal;
  version: number;
  createdAt: string;
}

export interface AuditEvent {
  id: string;
  type: string;
  saleId?: string;
  relationshipId?: string;
  data: Record<string, unknown>;
  createdAt: string;
}

export interface ChannelSummary {
  channelId: string;
  state: string;
  localBalanceShannons: string;
  remoteBalanceShannons: string;
  isUdt: boolean;
}

export interface NodeHealth {
  role: string;
  reachable: boolean;
  info?: {
    nodeName: string;
    pubkey: string;
    peersCount: number;
    channelCount: number;
    pendingChannelCount: number;
  };
  channels?: ChannelSummary[];
  error?: string;
}

export interface HealthResponse {
  ok: boolean;
  // True when some but not all nodes are reachable. The body still
  // carries per-node detail so callers can tell which node is down.
  degraded: boolean;
  service: string;
  nodes: NodeHealth[];
}

export interface CreateApiKeyRequest {
  label: string;
  scopes: ApiScope[];
}

// A key record never carries its secret. The secret appears once,
// in the creation response, and cannot be read back afterwards.
export interface ApiKey {
  id: string;
  label: string;
  scopes: ApiScope[];
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

export interface ApiKeyCreated extends ApiKey {
  secret: string;
}

export interface CreateWebhookRequest {
  url: string;
  events: WebhookEvent[];
}

export interface WebhookSubscription {
  id: string;
  url: string;
  events: WebhookEvent[];
  createdAt: string;
  // Set when the owner disables the subscription. A disabled
  // subscription receives no new deliveries and its pending
  // deliveries close without sending. The record stands so the
  // owner can read the history.
  disabledAt?: string;
}

// The subscription secret appears once, in the creation response.
// Receivers keep it to check delivery signatures.
export interface WebhookSubscriptionCreated extends WebhookSubscription {
  secret: string;
}

// One webhook delivery body. The id is the delivery identifier and
// stays the same across retries, so a receiver can drop repeats.
export interface WebhookPayload {
  id: string;
  event: WebhookEvent;
  createdAt: string;
  data: Record<string, unknown>;
}

// App-held receiving channels. A retailer app holds its own Fiber
// channel keys and opens channels through the hosted LSP node. The
// backend registers the retailer's tenant identity with the LSP node
// and serves the network values the app needs, so the app and the
// node can never drift apart.

// One cell dependency of a Fiber funding transaction, resolved to a
// concrete out point the app can place in a transaction unchanged.
export interface LspCellDep {
  outPoint: {
    txHash: string;
    index: string;
  };
  depType: "code" | "dep_group";
}

// One UDT asset the LSP node accepts for app-held channels. The
// commitment cell dep count differs per asset because a UDT channel
// carries the asset's own cell dependencies next to the commitment
// lock dependencies. The backend computes the count from the node
// configuration for every asset it serves.
export interface LspUdtAsset {
  code: string;
  typeScript: UdtTypeScript;
  commitmentCellDeps: number;
  // Largest funding amount the node accepts without manual approval,
  // in base units of the asset.
  autoAcceptAmountBaseUnits: string;
}

export interface LspNetwork {
  currency: "Fibb" | "Fibt" | "Fibd";
  fundingLock: UdtTypeScript;
  commitmentLock: UdtTypeScript;
  // Commitment cell dep count for a native CKB channel. UDT assets
  // carry their own count in udtAssets.
  commitmentCellDeps: number;
  epochDurationMs: number;
  minimumShutdownFeeBaseUnits: string;
  fundingCellDeps: LspCellDep[];
  udtAssets: LspUdtAsset[];
}

// Terms the LSP node applies when an app opens a channel: the lock
// the node funds from and the smallest CKB funding it accepts.
export interface LspFundingTerms {
  defaultFundingLockScript: UdtTypeScript;
  minCkbFundingBaseUnits: string;
}

export interface LspNetworkConfig {
  rpcUrl: string;
  wsUrl?: string;
  nodePublicKey: string;
  network: LspNetwork;
  fundingTerms: LspFundingTerms;
}

// The signed registration request the app produces from its tenant
// root key. The signature is the LSP protocol registration
// signature over the request identifier and signing time, verified
// by the LSP node; signedAt is Unix epoch milliseconds in
// canonical CKB Uint64 hex, and the node rejects a stale signing
// time, so every attempt carries a fresh request identifier. Only
// the holder of the root key can register or refresh the tenant
// identity the request names.
export interface LspRegistrationRequest {
  rootSignerPubkey: string;
  requestId: string;
  signedAt: string;
  signature: string;
}

export interface LspTenantChannel {
  channelId: string;
  fundingUdtTypeScript?: UdtTypeScript;
  online: boolean;
}

// The tenant as the LSP node reports it. The app needs the invoice
// public key and channel list to finish setting up its tenant
// client, so registration returns the full status.
export interface LspTenantStatus {
  tenantId: string;
  rootSignerPubkey: string;
  invoicePubkey: string;
  channels: LspTenantChannel[];
  createdAt: string;
  runtimeStatus: "cold" | "active";
}

// A registration binds one LSP tenant to the signed-in merchant,
// and the binding runs both ways: one tenant identity binds to one
// merchant. The access token is a secret: it appears only in this
// response, is never stored by the backend, and cannot be read
// back. Calling registration again with the same tenant identity
// returns the same tenant with a fresh token, so a lost response
// is recovered by registering again. A different tenant identity
// for a merchant that already has one is refused, and so is an
// identity already bound to another merchant.
export interface LspRegistration {
  merchantId: string;
  accessToken: string;
  accessTokenExpiresAt: string;
  tenant: LspTenantStatus;
}

// Recording an app-held payment. The retailer app creates the
// sale first, then asks its tenant client for an invoice on the
// retailer's own channel and shows that invoice to the customer.
// Once the tenant client reports the payment received, the app
// records it with the service so the shared record carries the
// sale, the obligation forms under the cadence, and settlement
// proceeds. The app's report alone never marks a sale Paid: the
// service reads the payment on the LSP node, which is the
// recipient side of the retailer's channel, and records Paid
// only when the node shows the payment delivered to the bound
// tenant's channel. Amount, asset, payee, tenant, channel, and
// payment hash are all bound to the sale before anything is
// recorded, and a mismatch is refused with a machine-readable
// reason from AppHeldPaymentReason.
export interface AppHeldPaymentRequest {
  // The tenant invoice the customer paid, exactly as the tenant
  // client produced it.
  invoice: string;
  // The payment hash of the invoice, when the app has it. The
  // service reads the hash from the invoice and refuses a
  // request whose stated hash disagrees.
  paymentHash?: string;
}

// The recorded state after an app-held payment is accepted: the
// sale reads Paid and the obligation it created rides along.
// Recording the same payment again returns the same recorded
// state and never creates a second obligation.
export interface AppHeldPaymentResult {
  sale: Sale;
  obligation: Obligation;
}


// Liquidity health. Every figure is read live from a node or the
// chain at checkedAt; nothing is estimated. Outbound is the
// balance on the reading node's side of a channel, inbound is
// the balance on the other side, which is the room left to
// receive. CKB capacity is the funding cell capacity read on
// chain. Fee reserve is stated only where it can be derived
// exactly: on a CKB channel it is the capacity left after both
// balances. On a UDT channel the reserve split is not reported
// by the node, so the field is null and clients say so instead
// of showing a number. The receiving service figures are
// aggregates only: no tenant, channel, or peer detail for
// app-held channels ever leaves the service.
export type LiquidityPeer = "merchant" | "supplier" | "receiving-service" | "public-relay" | "external";

export interface LiquidityChannel {
  channelId: string;
  peer: LiquidityPeer;
  peerPubkey: string;
  // RVD and CKB are named exactly. Any other UDT on the hub is
  // listed as other-UDT and never counted in RVD or CKB totals.
  assetCode: "RVD" | "CKB" | "other-UDT";
  state: string;
  ready: boolean;
  enabled: boolean;
  isPublic: boolean;
  outboundBaseUnits: string;
  inboundBaseUnits: string;
  ckbCapacityBaseUnits: string | null;
  feeReserveBaseUnits: string | null;
}

export interface LiquidityAssetTotal {
  assetCode: "RVD" | "CKB";
  readyChannels: number;
  outboundBaseUnits: string;
  inboundBaseUnits: string;
}

export type LiquidityRouteState = "healthy" | "low" | "critical" | "unknown";

export interface LiquidityResponse {
  checkedAt: string;
  // The retailer inbound alert line the app holds its own
  // channel against, in RVD base units.
  retailerAlertLineBaseUnits: string;
  hub: {
    reachable: boolean;
    channels: LiquidityChannel[];
    totals: LiquidityAssetTotal[];
    // Sums over the hub channels whose funding cell could be
    // read on chain. Null when no capacity could be read, so a
    // missing read never reads as zero capacity.
    ckbCapacityBaseUnits: string | null;
    capacityChannelsRead: number;
    // Sum over CKB channels only, where the reserve derives
    // exactly. Null when no CKB channel reserve could be read.
    feeReserveBaseUnits: string | null;
    feeReserveChannelsRead: number;
  };
  receivingService: {
    reachable: boolean;
    readyChannels: number;
    // Aggregate outbound across every ready channel the
    // receiving service holds, by asset.
    aggregateOutbound: LiquidityAssetTotal[];
    // Aggregate outbound on the receiving service route to the
    // hub, the route tenant payments travel. This is the
    // figure the route alert and critical lines judge.
    routeToHubOutbound: LiquidityAssetTotal[];
    routeAlertLineBaseUnits: string;
    routeCriticalLineBaseUnits: string;
    routeState: LiquidityRouteState;
  };
}

// An inbound top-up request. Recording a request never clears
// the alert: the alert clears only when a fresh channel read
// shows inbound at or above the alert line. The request is the
// honest record that the operator was asked.
export interface LiquidityTopUpRequest {
  inboundBaseUnits: string;
  alertLineBaseUnits: string;
  requestedTopUpBaseUnits: string;
}

export interface LiquidityTopUpRecord extends LiquidityTopUpRequest {
  id: string;
  merchantId: string;
  minimumToClearBaseUnits: string;
  state: "requested";
  createdAt: string;
}

// Web push notifications. A merchant subscribes each browser or
// device once; the service sends to every subscribed device when
// an event the merchant opted into happens. Preferences are per
// merchant, not per device: turning a kind off stops it on every
// device. The test kind is sent only when the merchant asks for
// it and is never governed by preferences.
export type PushKind =
  | "saleSettled"
  | "advance"
  | "liquidityLow"
  | "invites"
  | "weeklySummary"
  | "test";

export type PushPreferenceKind = Exclude<PushKind, "test">;

// Whether push sending is configured on this server, and the
// public VAPID key a browser subscribes with. The public key is
// null while sending is not configured, so an app never
// subscribes a device the server cannot reach. The private key
// never leaves the server.
export interface PushConfig {
  enabled: boolean;
  publicKey: string | null;
}

export interface PushPreferences {
  saleSettled: boolean;
  advance: boolean;
  liquidityLow: boolean;
  invites: boolean;
  weeklySummary: boolean;
  // How many devices currently hold a subscription for this
  // merchant. Read-only: it is counted from the subscriptions,
  // never set by a preferences update.
  subscribedDevices: number;
}

// A preferences update carries any subset of the five kinds;
// kinds it leaves out keep their current value.
export type PushPreferencesUpdate = Partial<
  Pick<PushPreferences, PushPreferenceKind>
>;

// One device subscription, in the shape a browser PushSubscription
// serializes to: the push service endpoint and the two keys the
// service encrypts each message with.
export interface PushSubscriptionRequest {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface PushSubscriptionDeleteRequest {
  endpoint: string;
}

export interface PushSubscriptionResult {
  subscribed: boolean;
  subscribedDevices: number;
}

// The outcome of a test send, counted across the merchant's
// subscribed devices.
export interface PushTestResult {
  sent: number;
  failed: number;
}

// The JSON body of one push message. The service worker shows
// title and body and opens url when the notification is tapped.
// Record identifiers ride along so the app can open the exact
// record the notification names.
export interface PushNotificationPayload {
  kind: PushKind;
  title: string;
  body: string;
  url?: string;
  tag?: string;
  saleId?: string;
  relationshipId?: string;
  advanceId?: string;
  obligationId?: string;
}

// A large settlement pays every supplier share currently owed
// on one relationship in a single native supplier invoice. The
// invoice allows multi-part payment and the payer sends with a
// part limit, so one large amount can travel in parts across
// routes when no single route carries it. Shop receiving is
// never split this way: till sales arrive whole. The supplier
// side confirming the invoice Paid is the only settlement
// proof; how many parts the payment travelled in is routing
// detail, never proof, and a part amount is shown only when
// the payer node recorded the part routes.
export type LargeSettlementState =
  | "ready"
  | "sending"
  | "partial"
  | "failed"
  | "cancelled"
  | "settled";

export interface LargeSettlementPart {
  // What the supplier side received on this part, in base
  // units, from the recorded part route.
  amountBaseUnits: string;
  hops: SettlementHop[];
}

export interface LargeSettlementRecord {
  id: string;
  relationshipId: string;
  state: Exclude<LargeSettlementState, "ready">;
  amountBaseUnits: string;
  asset: Asset;
  // The supplier shares this one payment covers. Each settles
  // in full when the supplier side confirms, and none settles
  // before that confirmation.
  obligationIds: string[];
  paymentHash: string | null;
  // The part limit the payer sent with. The node decides how
  // many parts actually travel, up to this limit.
  maxParts: number;
  // Recorded part routes from the payer node, when it reported
  // them. Absent means the part routes were not recorded; the
  // part count is then unknown and never guessed.
  parts?: LargeSettlementPart[];
  // The exact total routing fee of the whole payment, present
  // only once the payer node reported it for a settled
  // payment. Absent is never read as zero.
  totalFeeBaseUnits?: string;
  supplierConfirmed: boolean;
  error?: string;
  createdAt: string;
  updatedAt: string;
  settledAt?: string;
}

export interface LargeSettlementView {
  relationshipId: string;
  state: LargeSettlementState;
  // The amount a send now would pay: every supplier share
  // currently owed and not under dispute. While a payment is
  // in flight or settled, this is that payment amount.
  amountBaseUnits: string;
  asset: Asset;
  obligationCount: number;
  advanceTotalBaseUnits: string;
  alreadyRepaidBaseUnits: string;
  // Advance balance still owed after this payment settles.
  stillOwedAfterBaseUnits: string;
  maxParts: number;
  // The supplier shop name, read for the parties to the
  // relationship so the screen names who is being paid.
  supplierName?: string;
  settlement: LargeSettlementRecord | null;
}

export interface LargeSettlementSendRequest {
  // The amount the retailer confirmed on screen. When present,
  // the service refuses with a conflict if the amount owed has
  // changed since, instead of sending a different amount.
  expectedAmountBaseUnits?: string;
}

export interface LargeSettlementReceipt {
  id: string;
  totalAmountBaseUnits: string;
  totalFeeBaseUnits?: string;
  partCount?: number;
  supplierConfirmed: true;
}

// A keysend payout pays a supplier node public key directly,
// with no invoice. It travels a single route, so it is for
// small payouts only: large payouts stay on a supplier
// invoice, where multi-part payment and recipient
// confirmation exist. Keysend gives no recipient
// confirmation, so none is ever claimed. The evidence is the
// payment hash plus the payer channel balance change recorded
// around the send.
export type KeysendState = "form" | "sending" | "sent" | "failed";

export interface KeysendRecord {
  id: string;
  relationshipId: string;
  state: Exclude<KeysendState, "form">;
  targetPubkey: string;
  amountBaseUnits: string;
  asset: Asset;
  paymentHash: string | null;
  // Exact routing fee from the payer node record, present only
  // once the payment succeeded. Absent is never read as zero.
  feeBaseUnits?: string;
  // Payer channel balance in this asset before and after the
  // send, read from the payer node. The change is the second
  // minus the first; it is recorded evidence, not a recipient
  // confirmation.
  balanceBeforeBaseUnits?: string;
  balanceAfterBaseUnits?: string;
  // Always false: keysend has no recipient confirmation.
  recipientConfirmed: false;
  error?: string;
  createdAt: string;
  updatedAt: string;
  sentAt?: string;
}

export interface KeysendView {
  relationshipId: string;
  state: KeysendState;
  asset: Asset;
  // The largest keysend payout allowed. Anything larger stays
  // on a supplier invoice.
  maxAmountBaseUnits: string;
  supplierName?: string;
  // The supplier node public key, read live from the supplier
  // node so the form starts with the real key. The retailer
  // can replace it with another key they checked directly.
  supplierNodePubkey?: string;
  payout: KeysendRecord | null;
}

export interface KeysendSendRequest {
  targetPubkey: string;
  amountBaseUnits: string;
}

// A hold invoice holds a supplier advance until the retailer
// confirms the stock arrived, inside a short confirmation
// window in hours. Rovlo holds the release key, so this is
// operator-trusted, not trustless escrow: both sides trust
// Rovlo to release only on confirmation and to return the
// funds to the supplier on expiry or cancel. Release is
// all-or-nothing on one hold invoice; a short delivery is
// settled by returning the hold and opening a fresh hold for
// the agreed amount, never by a partial release claim.
export type HoldState =
  | "terms"
  | "funding"
  | "held"
  | "releasing"
  | "released"
  | "dispute"
  | "cancelled"
  | "expired";

export interface HoldRecord {
  id: string;
  relationshipId: string;
  state: Exclude<HoldState, "terms">;
  // Short reference both sides share, for example HOLD-100-AB12.
  reference: string;
  amountBaseUnits: string;
  asset: Asset;
  windowHours: number;
  paymentHash: string;
  // Always true, stated plainly on every screen: Rovlo holds
  // the release key.
  operatorTrusted: true;
  releaseKeyHolder: "Rovlo";
  expiresAt: string;
  fundedAt?: string;
  releasedAt?: string;
  // The advance opened when the hold released. Present only
  // once released.
  advanceId?: string;
  disputeReason?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface HoldView {
  relationshipId: string;
  state: HoldState;
  asset: Asset;
  maxAmountBaseUnits: string;
  defaultWindowHours: number;
  supplierName?: string;
  retailerName?: string;
  // The supplier share from the relationship terms, so the
  // released screen states the split that repays the advance.
  supplierShareBps?: number;
  hold: HoldRecord | null;
}

export interface HoldCreateRequest {
  amountBaseUnits: string;
  windowHours: number;
}

// Trial claim from the landing page. A customer wallet claims
// trial RVD and testnet CKB once per wallet every 24 hours,
// opens a ready channel with the claimed funds, and pays a demo
// till sale. Customers never enter the main app: the claim
// returns a trial token, and every later trial call carries it
// as a bearer token. The token is a secret shown once in the
// claim response; the service stores only its hash. The demo
// till runs on its own supplier and shop records with a 60
// percent supplier share and a confirmed 100 RVD stock advance,
// so a paid 5 RVD demo sale owes exactly 3 RVD and settles the
// same way a shop sale settles.
export interface TrialClaimRequest {
  // A CKB testnet address the claimed funds are sent to.
  address: string;
}

export interface TrialClaimResult {
  trialToken: string;
  address: string;
  amountRvdBaseUnits: string;
  amountCkbBaseUnits: string;
  txHash: string;
  // When the same wallet may claim again, 24 hours after this
  // claim. The trial token stops working at the same time.
  nextClaimAt: string;
  // Chain explorer link for the claim transaction, built from
  // the configured explorer base.
  explorerUrl: string;
}

// The debt figures behind one demo sale, read from the stored
// records. The supplier share is what this sale owes once paid;
// outstanding and settled are the demo relationship totals.
export interface TrialDemoDebt {
  supplierShareBps: number;
  advanceBaseUnits: string;
  saleAmountBaseUnits: string;
  supplierShareBaseUnits: string;
  outstandingBaseUnits: string;
  settledBaseUnits: string;
  advanceBalanceRemainingBaseUnits: string;
}

// The supplier settlement leg of a demo sale. State and proof
// stay null until the paid sale creates its obligation and the
// settlement lands; proofHash is the settlement payment hash
// the recipient side confirmed, never a payer-side claim.
export interface TrialDemoSettlement {
  state: ObligationStatus | null;
  paymentHash: string | null;
  proofHash: string | null;
  proof: SettlementProof | null;
}

export interface TrialDemoSale {
  id: string;
  sale: Sale;
  // The live Fiber invoice for the demo sale, and its QR
  // payload while the sale waits for payment. The QR payload
  // reads null once the sale is paid or closed.
  invoice: string | null;
  qrPayload: QrPayload | null;
  status: SaleStatus;
  amountBaseUnits: string;
  asset: Asset;
  supplierShareBps: number;
  supplierShareBaseUnits: string;
  shopShareBaseUnits: string;
  debtBeforeBaseUnits: string;
  debtAfterBaseUnits: string;
  tillLabel: string;
  shopName: string;
  supplierName: string;
  proofUrl: string | null;
  debt: TrialDemoDebt;
  obligation: Obligation | null;
  settlement: TrialDemoSettlement;
  // The demo sale invoice payment hash, and the supplier
  // settlement proof hash once settlement lands.
  paymentHash: string | null;
  proofHash: string | null;
  // True when this answer returned the demo sale already
  // waiting for payment instead of creating a new one.
  reused: boolean;
  createdAt: string;
  paidAt: string | null;
}

// A customer pay link: one shop sale the customer pays from a
// link, with no Rovlo account. The shop creates the sale with
// payLink true, or mints a link on a waiting sale, and shares
// the link once. The link carries one bound backend invoice
// for 60 minutes. The customer page reads only what concerns
// the customer: the shop, the till, the amount, and the state.
// The supplier, the split, the debt, and every relationship
// record stay behind the counter and never appear here.
export interface CreateSalePayLink {
  // True asks for a customer pay link on the new sale. The
  // sale must be a Fiber sale in RVD received on the backend
  // invoice, and that invoice carries exactly the 60-minute
  // link window. Absent or false keeps the sale exactly as
  // before, with no link.
  payLink?: boolean;
}

// The customer view of one pay link. The invoice and its
// payment hash appear only while the link is payable: waiting
// or opened with no payer holding it, or in the reserve answer
// to the payer who holds it. While another payer holds the
// link, or a payment is checking, or the link has closed, both
// read null so no second payment can start from this page.
// Paid carries the proof hash of the payment the receiving
// side confirmed, and no state before paid carries one.
// What the latest recipient-side read of the bound invoice
// proved, when this answer ran one: paid, not-paid (the
// invoice read open, expired, or cancelled), or unknown (the
// read failed or named no settled state). Null when this
// answer ran no read. A checking hold ending proves nothing
// on its own: only a not-paid read lets the page release the
// attempt and say the earlier payment did not land.
export type PayLinkReconcileOutcome = "paid" | "not-paid" | "unknown";

export interface PayLinkView {
  shopName: string;
  tillLabel: string;
  description: string | null;
  amountBaseUnits: string;
  asset: Asset;
  status: PayLinkStatus;
  opened: boolean;
  openedAt: string | null;
  expiresAt: string;
  paidAt: string | null;
  proofHash: string | null;
  invoice: string | null;
  paymentHash: string | null;
  // The routing fee cap in base units of the sale asset. Up to
  // this much may leave the customer channel with the sale
  // payment before Rovlo covers the verified fee back. The
  // customer net deduction is the sale amount only once the
  // fee cover reads covered.
  paymentFeeCapBaseUnits: string;
  // Who bears the routing fee. Rovlo covers the verified fee,
  // capped here, back to the customer channel. The shop sale,
  // supplier share, and debt stay based on the shop amount.
  feeCover: {
    bearer: "rovlo";
    capBaseUnits: string;
  };
  // When the current payer lease ends, while reserved or
  // checking. Null in every other state.
  reservationExpiresAt: string | null;
  reconcileOutcome: PayLinkReconcileOutcome | null;
  // The trial claim a fresh wallet can make toward this sale,
  // and the largest sale that claim alone can start while the
  // ready balance first carries the sale plus the fee cap. A
  // larger sale needs balance already held, or a second
  // channel for the full amount needed.
  trialClaim: {
    amountRvdBaseUnits: string;
    amountCkbBaseUnits: string;
    freshWalletMaxClearBaseUnits: string;
  };
}

// One payer attempt on a pay link. The attempt identifier is
// made by the customer page, one per payment try, and names
// the payer lease: reserving, releasing, and reporting the
// payment all carry it, so a repeat call from the same try is
// the same attempt and another try cannot take its lease.
export interface PayLinkAttemptRequest {
  attemptId: string;
  // The customer channel that will pay, when the page knows it.
  // Reserve binds it with the customer session so the later fee
  // cover returns to the same channel.
  channelId?: string;
}

// Reporting a payment the customer sent. The payment hash
// must be the bound invoice hash the link issued; any other
// hash is refused and changes nothing. The answer reads paid
// only when the receiving side confirms the invoice Paid.
export interface PayLinkPaymentRequest {
  attemptId: string;
  paymentHash: string;
  // The customer channel that sent the payment, when known.
  channelId?: string;
}

// Rovlo fee cover after a pay link reads paid. The first call
// may carry no invoice: the service reads the verified payer
// fee from the hosted payment record and answers the exact fee
// the customer channel invoice must carry. The next call
// carries that one invoice and channel. Repeating the call is
// safe: one cover record stands per paid link and payment
// hash, and a covered answer sends nothing again.
export interface PayLinkFeeCoverRequest {
  invoice?: string;
  channelId?: string;
}

export interface PayLinkFeeCoverView {
  status: PayLinkFeeCoverStatus;
  // The shop amount the customer net deduction must equal.
  saleAmountBaseUnits: string;
  // The verified routing fee Rovlo covers, once read. Null
  // while the fee record cannot be verified.
  feeBaseUnits: string | null;
  capBaseUnits: string;
  bearer: "rovlo";
  paymentHash: string;
  // The fee cover payment hash, once an invoice is bound.
  reimbursementPaymentHash: string | null;
  coveredAt: string | null;
}

// A customer wallet session. The customer proves the wallet by
// signing a one-time challenge, the same wallet machinery the
// shop sign-in uses, and the service binds the session to that
// wallet lock and address for 30 days. The session is not a
// merchant session: it opens the customer claim and channel
// routes only, and no merchant record. Only the token hash is
// stored, and the token appears once, in the verify answer.
export interface CustomerWalletChallenge {
  challengeId: string;
  message: string;
  expiresAt: string;
}

export interface CustomerWalletProofRequest {
  challengeId: string;
  address: string;
  walletName?: string;
  signature: {
    signature: string;
    identity: string;
    signType: string;
  };
}

export interface CustomerWallet {
  address: string;
  signType: string;
  walletName: string | null;
}

// The claim state for one customer wallet. The amounts are
// the fixed claim amounts. The transaction and explorer link
// appear once a claim was sent or its send is unconfirmed.
// nextClaimAt names when the wallet may claim again and reads
// null while a claim is available now. serviceAvailable reads
// false when claims are not configured on this server, so the
// page can say so plainly instead of offering a claim that
// cannot send.
export interface CustomerClaimStatus {
  status: CustomerClaimState;
  canClaim: boolean;
  serviceAvailable: boolean;
  amountRvdBaseUnits: string;
  amountCkbBaseUnits: string;
  freshWalletMaxClearBaseUnits: string;
  txHash: string | null;
  explorerUrl: string | null;
  claimedAt: string | null;
  nextClaimAt: string | null;
}

// The customer tenant binding, once the wallet has registered
// its channel tenant. Null before registration. The tenant is
// bound to this wallet alone; another wallet presenting the
// same tenant identity is refused.
export interface CustomerTenantBinding {
  tenantId: string;
  invoicePubkey: string | null;
}

export interface CustomerSession {
  token: string;
  tokenExpiresAt: string;
  wallet: CustomerWallet;
  claim: CustomerClaimStatus;
  tenant: CustomerTenantBinding | null;
}

// The claim and tenant state a signed-in customer reads, and
// the answer a claim call returns. Claiming when the wallet
// already claimed inside 24 hours returns this same state
// with the next claim time, and sends nothing again.
export interface CustomerClaimView {
  wallet: CustomerWallet;
  claim: CustomerClaimStatus;
  tenant: CustomerTenantBinding | null;
}

// Registering the customer channel tenant answers with the
// tenant and a fresh access token, the same shape the shop
// registration answers with, bound to the customer wallet
// instead of a merchant. The token appears only here.
export interface CustomerLspRegistration {
  wallet: CustomerWallet;
  accessToken: string;
  accessTokenExpiresAt: string;
  tenant: LspTenantStatus;
}

// Accepting a customer channel opening names the exact amount
// the customer wallet funded, between 1 and 1000 RVD. The
// service accepts only the waiting opening for this wallet's
// tenant at that exact amount, with no contribution from the
// receiving service. When a ready channel for the tenant
// already holds at least that amount, the answer reuses it
// and accepts nothing new. A top-up for a larger sale opens a
// second channel for the full amount needed and accepts that
// amount the same way.
export interface CustomerChannelAcceptRequest {
  amountBaseUnits: string;
}

export interface CustomerChannelAcceptResult {
  channelId: string;
  amountBaseUnits: string;
  // True when a ready channel already held the amount and no
  // new opening was accepted. False when this call accepted
  // the waiting opening; the channel then finishes opening on
  // chain and the wallet client reads it ready.
  reused: boolean;
}
