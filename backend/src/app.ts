// HTTP surface for the Rovlo ledger service.
// Handlers return a status and a body; the dispatcher owns sessions,
// idempotency records, and error shaping so every route behaves the
// same way. Health reporting reads the Fiber nodes live and keeps
// the exact shape the service has always returned.

import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash, randomBytes, randomInt } from "node:crypto";
import type { Config } from "./config.js";
import { FiberClient, type ChannelSummary, type NodeInfo } from "./fiber.js";
import {
  appendAudit,
  getAdjustmentProposal,
  getAdvance,
  getApiKey,
  getLspTenant,
  getLspTenantByPubkey,
  getLspTenantByTenantId,
  insertLspTenantReservation,
  completeLspTenant,
  deleteLspTenantReservation,
  setLspTenantInvoicePubkey,
  getCustomerLspTenant,
  getCustomerLspTenantByPubkey,
  getCustomerLspTenantByTenantId,
  getCustomerWalletByIdentityLock,
  getMerchant,
  getMerchantByEmail,
  getPayLinkBySale,
  getPayLinkByTokenHash,
  getPayLinkFeeCoverByLink,
  getPayLinkFeeCoverByReimbursementHash,
  getObligation,
  getPaymentAttemptByHash,
  getPendingAdjustmentProposal,
  getRefundAttemptByHash,
  ensureRelationshipTrust,
  getRelationship,
  getRelationshipTrust,
  updateRelationshipTrust,
  getSale,
  getSupplierInvite,
  getSupplierInviteByTokenHash,
  queuePushDeliveries,
  getSettlementAttemptByHash,
  getTermsProposal,
  getTill,
  getWebhookSubscription,
  insertApiCallLog,
  insertPaymentAttempt,
  updatePaymentAttempt,
  listAttempts,
  listSettlementAttempts,
  newId,
  sendingLargeSettlementForObligation,
  nowIso,
  openDatabase,
  withImmediateTransaction,
  withTransaction,
  type AdvanceRow,
  type AdjustmentProposalRow,
  type CustomerLspTenantRow,
  type CustomerWalletRow,
  type ApiKeyRow,
  type Db,
  type IdempotencyRow,
  type MerchantRow,
  type ObligationRow,
  type OtpCodeRow,
  type PayLinkFeeCoverRow,
  type PayLinkRow,
  type RelationshipRow,
  type SaleRow,
  type SupplierInviteRow,
  type TillRow,
  type TrialClaimRow,
  type WebhookSubscriptionRow,
} from "./db.js";
import {
  TRIAL_CKB_BASE_UNITS,
  TRIAL_CLAIM_WINDOW_MS,
  TRIAL_DEMO_ADVANCE_BASE_UNITS,
  TRIAL_DEMO_SALE_BASE_UNITS,
  TRIAL_RVD_BASE_UNITS,
  TRIAL_SUPPLIER_SHARE_BPS,
  TrialSendError,
  createTrialSender,
  decodeTrialAddress,
  type TrialAddress,
  type TrialClaimSender,
} from "./trial.js";
import { Reconciler, settlementRetryStarted } from "./reconciler.js";
import {
  attemptHash,
  checkingExpiryFromNow,
  customerPayLinkView,
  isPayLinkAsset,
  mintPayLink,
  payLinkExpiryFromNow,
  payLinkState,
  payLinkTokenHash,
  reservationExpiryFromNow,
  retailerSaleListView,
  retailerSaleView,
} from "./paylink.js";
import {
  authenticateCustomer,
  createCustomerSession,
  customerAddressBound,
  customerClaimStatus,
  customerTenantView,
  customerWalletView,
  newCustomerWalletId,
  standingClaim,
} from "./customer.js";
import {
  RETAILER_ALERT_LINE_BASE_UNITS,
  ROUTE_ALERT_LINE_BASE_UNITS,
  ROUTE_CRITICAL_LINE_BASE_UNITS,
  RVD_TYPE_SCRIPT,
  hubSection,
  readCellCapacity,
  routeStateFor,
  unreachableHub,
  unreachableReceivingService,
} from "./liquidity.js";
import { LspError, LspService } from "./lsp.js";
import { RateLimiter } from "./ratelimit.js";
import { WebhookWorker, isLoopbackHostname, webhookAddressRefusal } from "./webhooks.js";
import {
  API_KEY_PREFIX,
  authenticate,
  authenticateApiKey,
  bearerToken,
  createApiKeySecret,
  createSession,
  createSignInCode,
  hashPassword,
  hashSignInCode,
  sha256Hex,
  verifyPassword,
  verifySignInCode,
} from "./auth.js";
import * as ccc from "@ckb-ccc/core";
import { MailUnavailableError, mailConfigured, sendSignInCode } from "./mailer.js";
import {
  deletePushSubscription,
  notifyMerchant,
  pushConfigView,
  pushEnabled,
  pushPreferencesView,
  queueLiquidityLow,
  updatePushPreferences,
  upsertPushSubscription,
  type PushSender,
} from "./push.js";

export { notifyMerchant } from "./push.js";
import {
  adjustmentProposalView,
  advanceView,
  apiKeyView,
  balances,
  assertObligationConsistent,
  assertSaleConsistent,
  auditEventView,
  balanceFigures,
  buildReceipt,
  expireTermsProposals,
  insertObligation,
  isDisputeWithinWindow,
  isProposalExpired,
  holdView,
  keysendView,
  largeSettlementView,
  relationshipAsset,
  markAppHeldSalePaid,
  merchantRoleIn,
  merchantView,
  normalizeTerms,
  obligationView,
  parseAsset,
  parseTerms,
  plainSettlementReason,
  processSalePaid,
  proposalView,
  receiptObligation,
  refundAttemptView,
  relationshipView,
  rolesForMerchant,
  saleListView,
  saleView,
  settlementAttemptView,
  tillView,
  updateSaleRow,
  webhookSubscriptionView,
} from "./ledger.js";
import {
  AppHeldPaymentReason,
  ENDPOINTS,
  ErrorCode,
  PAY_LINK_FEE_CAP_BASE_UNITS,
  payLinkFeeCapBaseUnits,
  canTransitionAdvance,
  canTransitionObligation,
  canTransitionRelationship,
  canTransitionSale,
  isBaseUnits,
  isIsoTimestamp,
  isRetryableError,
  validateApiScopes,
  validateAppHeldPaymentRequest,
  validateCustomerChannelAcceptRequest,
  validateCustomerChannelAcceptResult,
  validateCustomerClaimView,
  validateCustomerLspRegistration,
  validateCustomerSession,
  validateCustomerWalletProofRequest,
  validatePayLinkAttemptRequest,
  validatePayLinkFeeCoverRequest,
  validatePayLinkFeeCoverView,
  validatePayLinkPaymentRequest,
  validatePayLinkView,
  validateAsset,
  validateLiquidityResponse,
  validateLiquidityTopUpRecord,
  validateLspNetworkConfig,
  validateLspRegistrationRequest,
  validateMoney,
  validatePushConfig,
  validatePushPreferences,
  validatePushPreferencesUpdate,
  validatePushSubscriptionDeleteRequest,
  validatePushSubscriptionRequest,
  validatePushTestResult,
  validateReceipt,
  validateTerms,
  validateTrialClaimRequest,
  validateTrialClaimResult,
  validateTrialDemoSale,
  validateWebhookEvents,
  validateWebhookUrl,
  type Asset,
  type CustomerClaimView,
  type CustomerLspRegistration,
  type CustomerSession,
  type EndpointRole,
  type LiquidityResponse,
  type LiquidityTopUpRecord,
  type ObligationStatus,
  type PayLinkFeeCoverView,
  type PayLinkReconcileOutcome,
  type PayLinkView,
  type PushPreferencesUpdate,
  type PushSubscriptionRequest,
  type QrPayload,
  type Terms,
  type TrialClaimResult,
  type TrialDemoSale,
} from "rovlo-contract";

interface HandlerResult {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  // The body stored for idempotent replay, when it differs
  // from the answer itself. A sale answer carrying a pay link
  // token stores the same sale with no token, so the secret is
  // shown once and never sits in the replay record.
  replayBody?: unknown;
}

interface Context {
  db: Db;
  merchant: MerchantRow | null;
  // The API key behind the call, when the caller used one. The
  // merchant is the key owner, so record access rules run the same
  // way for key calls and session calls.
  apiKey: { id: string; scopes: string[] } | null;
  params: Record<string, string>;
  query: URLSearchParams;
  body: Record<string, unknown>;
  readChainHash: () => Promise<string>;
  merchantClient: FiberClient;
  supplierClient: FiberClient;
  hubClient: FiberClient;
  reconciler: Reconciler;
  lsp: LspService;
  config: Config;
  // The bearer token the caller presented, exactly as sent.
  // Trial routes are public at the dispatcher and check the
  // trial token inside the handler, so they read it here.
  bearerToken: string;
  // The trial claim sender this deployment runs, or null when
  // trial claims are not configured.
  trialSender: TrialClaimSender | null;
  // An injected push sender for tests. Production leaves it
  // unset and the push module sends through the push services.
  pushSender?: PushSender;
}

class ApiFailure extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;
  readonly headers?: Record<string, string>;
  constructor(
    status: number,
    code: ErrorCode,
    message: string,
    details: Record<string, unknown> = {},
    headers?: Record<string, string>,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

function fail(
  status: number,
  code: ErrorCode,
  message: string,
  details: Record<string, unknown> = {},
  headers?: Record<string, string>,
): never {
  throw new ApiFailure(status, code, message, details, headers);
}

function errorBody(code: ErrorCode, message: string, details: Record<string, unknown>) {
  return { error: { code, message, details, retryable: isRetryableError(code) } };
}

function failureResult(failure: ApiFailure): HandlerResult {
  return {
    status: failure.status,
    body: errorBody(failure.code, failure.message, failure.details),
    ...(failure.headers ? { headers: failure.headers } : {}),
  };
}

function sendJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(text);
}

// Cross-origin reads for a hosted app served apart from this
// service. Only the exact origins named in the configuration are
// answered, and the answer echoes the caller's own origin, never
// a wildcard: the app sends session and key headers, so read
// access belongs to the named app origin alone. Retry-After is
// exposed because the app reads it to time its retries, and a
// browser hides response headers cross-origin unless they are
// named here.
function corsHeaders(request: IncomingMessage, config: Config): Record<string, string> {
  if (config.corsOrigins.length === 0) return {};
  const origin = request.headers.origin;
  // The response depends on the caller's origin whenever origins
  // are configured, grant or no grant, so Vary names Origin on
  // every response: a cache must never reuse a response shaped
  // for one origin when answering another.
  if (typeof origin !== "string" || !config.corsOrigins.includes(origin)) {
    return { Vary: "Origin" };
  }
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Expose-Headers": "Retry-After",
    Vary: "Origin",
  };
}

// Handler headers and cross-origin headers merge here. A Vary
// value from either side survives: dropping one would let a
// cache reuse a response across the boundary it names.
export function mergeHeaders(
  crossOrigin: Record<string, string>,
  handler: Record<string, string> | undefined,
): Record<string, string> {
  const merged: Record<string, string> = {};
  const varyParts: string[] = [];
  // Header names are case-insensitive, and Node keeps only one
  // entry per name when writing the response, so every Vary
  // spelling from either side folds into a single combined
  // value instead of competing keys.
  for (const source of [crossOrigin, handler ?? {}]) {
    for (const [name, value] of Object.entries(source)) {
      if (name.toLowerCase() === "vary") {
        for (const part of value.split(",")) {
          const trimmed = part.trim();
          if (trimmed.length > 0 && !varyParts.includes(trimmed)) varyParts.push(trimmed);
        }
      } else {
        merged[name] = value;
      }
    }
  }
  if (varyParts.length > 0) merged.Vary = varyParts.join(", ");
  return merged;
}

// A browser preflight asks permission before the real call. It
// carries no credential and runs no handler, so it is answered
// here, before routing, sessions, and rate limits. An origin
// outside the configured list gets a plain 204 with no
// cross-origin grant, and the browser stops the call there.
function answerPreflight(request: IncomingMessage, response: ServerResponse, config: Config): boolean {
  // With no origins configured the service is same-origin only,
  // and every request, preflight-shaped or not, follows the
  // ordinary path exactly as before this setting existed.
  if (config.corsOrigins.length === 0) return false;
  if (request.method !== "OPTIONS") return false;
  if (typeof request.headers.origin !== "string") return false;
  if (typeof request.headers["access-control-request-method"] !== "string") return false;
  const granted = corsHeaders(request, config);
  if (!("Access-Control-Allow-Origin" in granted)) {
    response.writeHead(204, { "Content-Length": "0", Vary: "Origin" });
    response.end();
    return true;
  }
  response.writeHead(204, {
    ...granted,
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Idempotency-Key, X-Api-Key",
    "Access-Control-Max-Age": "600",
    "Content-Length": "0",
    Vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
  });
  response.end();
  return true;
}

// Body field readers. Each reader raises a validation error naming
// the field, so clients can point at the exact input to fix.

function readString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(400, ErrorCode.ValidationError, `The ${field} field is required.`, { field });
  }
  return value as string;
}

function readOptionalString(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    fail(400, ErrorCode.ValidationError, `The ${field} field must be text.`, { field });
  }
  return value as string;
}

function readTerms(body: Record<string, unknown>): Terms {
  const raw = body.terms;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail(400, ErrorCode.ValidationError, "The terms field is required.", { field: "terms" });
  }
  const problems = validateTerms(raw as Terms);
  if (problems.length > 0) {
    fail(400, ErrorCode.ValidationError, "The terms are not valid.", { problems });
  }
  return normalizeTerms(raw as Terms);
}

// Funds to always keep may not pass the advance it is measured
// against: no sale could ever repay an advance smaller than the
// amount every sale is protected up to. The refusal names both
// figures in base units so the form can point at the field.
function requireFloatWithinAdvance(terms: Terms, advanceBaseUnits: string, advanceLabel: string): void {
  if (BigInt(terms.floatProtectionBaseUnits) > BigInt(advanceBaseUnits)) {
    fail(
      400,
      ErrorCode.ValidationError,
      `Funds to always keep is larger than the ${advanceLabel}. No sale could ever repay it. Lower it to the ${advanceLabel} or less.`,
      {
        field: "terms.floatProtectionBaseUnits",
        floatProtectionBaseUnits: terms.floatProtectionBaseUnits,
        advanceBaseUnits,
      },
    );
  }
}

// Funds to always keep takes at most two decimal places, the
// same figure the forms accept, so a figure typed in the app and
// a figure sent to the service are read exactly the same way.
// 2.555 is refused here just as the form refuses it. A waiting
// invite or proposal made before this rule keeps its figure:
// the check runs only where a new figure is set.
function requireFloatPrecision(terms: Terms, assetDecimals: number): void {
  if (assetDecimals <= 2) return;
  const step = 10n ** BigInt(assetDecimals - 2);
  if (BigInt(terms.floatProtectionBaseUnits) % step !== 0n) {
    fail(
      400,
      ErrorCode.ValidationError,
      "Funds to always keep takes at most two decimal places, like 2.50.",
      { field: "terms.floatProtectionBaseUnits", floatProtectionBaseUnits: terms.floatProtectionBaseUnits },
    );
  }
}

// The advance a terms proposal is measured against: the
// confirmed advance total, or, before any stock is confirmed,
// the recorded advances still waiting for confirmation. With no
// advance recorded at all there is nothing to measure against
// yet, and the check runs again when the proposal is confirmed.
function termsAdvanceBaseUnits(ctx: Context, relationshipId: string): string | null {
  const confirmed = balanceFigures(ctx.db, relationshipId).totalAdvancesConfirmed;
  if (confirmed > 0n) return confirmed.toString();
  const recorded = ctx.db
    .prepare("SELECT amount_base_units FROM advances WHERE relationship_id = ?")
    .all(relationshipId) as unknown as Array<{ amount_base_units: string }>;
  const total = recorded.reduce((sum, row) => sum + BigInt(row.amount_base_units), 0n);
  return total > 0n ? total.toString() : null;
}

// Stock-through-Rovlo agreement. All three clauses must be true;
// a partial agreement is refused plainly, never stored half-agreed.
function readTrustTerms(body: Record<string, unknown>): { warningDays: number } | null {
  const raw = body.trustTerms;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    fail(400, ErrorCode.ValidationError, "The trustTerms field must be an object.", { field: "trustTerms" });
  }
  const terms = raw as Record<string, unknown>;
  for (const field of ["stockThroughRovlo", "cashShareDue", "supplierMayPause"]) {
    if (terms[field] !== true) {
      fail(400, ErrorCode.ValidationError, "All three stock terms must be agreed.", { field: `trustTerms.${field}` });
    }
  }
  const warningDays = terms.warningDays === undefined ? 3 : terms.warningDays;
  if (!Number.isInteger(warningDays) || (warningDays as number) < 1 || (warningDays as number) > 30) {
    fail(400, ErrorCode.ValidationError, "The warning window must be 1 to 30 days.", { field: "trustTerms.warningDays" });
  }
  return { warningDays: warningDays as number };
}

function readAsset(body: Record<string, unknown>): Asset {
  const problems = validateAsset(body.asset);
  if (problems.length > 0) {
    fail(400, ErrorCode.ValidationError, "The asset is not valid.", { problems });
  }
  const raw = body.asset as Asset;
  const asset: Asset = { code: raw.code, decimals: raw.decimals };
  if (raw.udtTypeScript) {
    asset.udtTypeScript = {
      codeHash: raw.udtTypeScript.codeHash,
      hashType: raw.udtTypeScript.hashType,
      args: raw.udtTypeScript.args,
    };
  }
  return asset;
}

function establishedRelationshipAsset(ctx: Context, relationshipId: string): Asset | null {
  const advance = ctx.db
    .prepare("SELECT asset_json FROM advances WHERE relationship_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(relationshipId) as { asset_json: string } | undefined;
  if (advance) return JSON.parse(advance.asset_json) as Asset;
  const sale = ctx.db
    .prepare("SELECT asset_json FROM sales WHERE relationship_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(relationshipId) as { asset_json: string } | undefined;
  return sale ? (JSON.parse(sale.asset_json) as Asset) : null;
}

function requireRelationshipAsset(ctx: Context, relationshipId: string, asset: Asset, kind: string): void {
  const established =
    establishedRelationshipAsset(ctx, relationshipId) ??
    ({ code: "RVD", decimals: 8, udtTypeScript: RVD_TYPE_SCRIPT } as Asset);
  const sameScript = JSON.stringify(established.udtTypeScript ?? null) === JSON.stringify(asset.udtTypeScript ?? null);
  if (established.code !== asset.code || established.decimals !== asset.decimals || !sameScript) {
    fail(
      400,
      ErrorCode.ValidationError,
      `${kind} asset does not match the relationship unit (${established.code}). Agree a conversion rate with the other side before paying in ${asset.code}; no rate is guessed.`,
      { field: "asset", relationshipAsset: established.code },
    );
  }
}

function readAmount(body: Record<string, unknown>, field = "amountBaseUnits"): string {
  const problems = validateMoney(body[field]);
  if (problems.length > 0) {
    fail(400, ErrorCode.ValidationError, "The amount must be a positive whole number of base units.", {
      field,
      problems,
    });
  }
  return body[field] as string;
}

function checkVersion(body: Record<string, unknown>, currentVersion: number): void {
  const expected = body.expectedVersion;
  if (expected === undefined) return;
  if (!Number.isInteger(expected)) {
    fail(400, ErrorCode.ValidationError, "The expectedVersion field must be a whole number.", {
      field: "expectedVersion",
    });
  }
  if (expected !== currentVersion) {
    fail(409, ErrorCode.VersionConflict, "The record changed since it was read. Read it again and retry.", {
      currentVersion,
    });
  }
}

function caller(ctx: Context): MerchantRow {
  if (!ctx.merchant) fail(401, ErrorCode.Unauthorized, "A valid session token is required.");
  return ctx.merchant as MerchantRow;
}

function loadRelationship(ctx: Context, id: string): RelationshipRow {
  const relationship = getRelationship(ctx.db, id);
  if (!relationship) fail(404, ErrorCode.NotFound, "The requested record was not found.");
  return relationship as RelationshipRow;
}

// Role enforcement. The role comes from the relationship record:
// the supplier records advances, the retailer confirms, sells, and
// records payments, and either party reads and negotiates. A party
// calling in the wrong role is refused with the required role
// named, and the refusal is written to the relationship audit
// trail so both parties can see the attempt. A merchant who is
// not a party is answered as if the record did not exist and
// writes nothing to that trail, so record identifiers cannot be
// probed and outsiders cannot write into a relationship's
// history. An API key acts as its owner on the endpoints its
// scopes allow, so the same checks bind key calls.
// A wrong-role refusal always lands on the audit trail. The
// audit write is not best-effort: if it cannot land, the
// request fails as a server error instead of answering a
// refusal with no record.
function roleRejection(ctx: Context, relationship: RelationshipRow, requiredRole: string): never {
  const merchant = caller(ctx);
  // A closed relationship takes no further writes, audit
  // events included: the closed check and the audit write land
  // in one immediate transaction, so a concurrent close cannot
  // slip between them. The refusal still answers 403 either
  // way.
  withImmediateTransaction(ctx.db, () => {
    const fresh = ctx.db.prepare("SELECT status FROM relationships WHERE id = ?").get(relationship.id) as
      | { status: string }
      | undefined;
    if (fresh?.status === "Closed") return;
    appendAudit(ctx.db, {
      type: "merchant.role_rejected",
      relationshipId: relationship.id,
      actorId: merchant.id,
      data: { requiredRole, heldRole: merchantRoleIn(relationship, merchant.id) },
    });
  });
  return fail(403, ErrorCode.Forbidden, "This account cannot act on that record.", { requiredRole });
}

function ownerRejection(ctx: Context): never {
  const merchant = caller(ctx);
  appendAudit(ctx.db, {
    type: "merchant.role_rejected",
    actorId: merchant.id,
    data: { requiredRole: "owner", heldRole: null },
  });
  return fail(403, ErrorCode.Forbidden, "This account cannot act on that record.", { requiredRole: "owner" });
}

function requireRelationshipRole(
  ctx: Context,
  relationship: RelationshipRow,
  role: "supplier" | "retailer" | "party",
): void {
  const merchant = caller(ctx);
  const held = merchantRoleIn(relationship, merchant.id);
  if (!held) fail(404, ErrorCode.NotFound, "The requested record was not found.");
  if (role === "party") return;
  if (held !== role) roleRejection(ctx, relationship, role);
}

function loadRelationshipParty(ctx: Context, id: string): RelationshipRow {
  const relationship = loadRelationship(ctx, id);
  requireRelationshipRole(ctx, relationship, "party");
  return relationship;
}

function loadSale(ctx: Context, id: string): SaleRow {
  const sale = getSale(ctx.db, id);
  if (!sale) fail(404, ErrorCode.NotFound, "The requested record was not found.");
  return sale as SaleRow;
}

function loadSaleParty(ctx: Context, id: string): { sale: SaleRow; relationship: RelationshipRow } {
  const sale = loadSale(ctx, id);
  const relationship = loadRelationshipParty(ctx, sale.relationship_id);
  return { sale, relationship };
}

function loadObligationParty(ctx: Context, id: string): { obligation: ObligationRow; relationship: RelationshipRow } {
  const obligation = getObligation(ctx.db, id);
  if (!obligation) fail(404, ErrorCode.NotFound, "The requested record was not found.");
  const relationship = loadRelationshipParty(ctx, (obligation as ObligationRow).relationship_id);
  return { obligation: obligation as ObligationRow, relationship };
}

function transitionConflict(from: string, to: string): never {
  return fail(409, ErrorCode.Conflict, "That change is not allowed from the current state.", { from, to });
}

// A closed relationship is terminal: its records stay readable,
// and every write on them refuses. Closing already required
// every obligation settled, so no write path needs to run after
// it; this guard keeps that true.
function requireRelationshipLive(relationship: RelationshipRow): void {
  if (relationship.status === "Closed") {
    fail(409, ErrorCode.Conflict, "This relationship is closed.", { relationshipStatus: relationship.status });
  }
}

// The same guard read fresh from the database, called inside
// the write transaction. A handler that awaited a node call
// between its first check and its write revalidates here, so a
// close that committed during the wait still refuses the write.
function requireRelationshipLiveFresh(ctx: Context, relationshipId: string): void {
  const row = ctx.db.prepare("SELECT status FROM relationships WHERE id = ?").get(relationshipId) as
    | { status: string }
    | undefined;
  if (!row || row.status === "Closed") {
    fail(409, ErrorCode.Conflict, "This relationship is closed.", { relationshipStatus: row?.status ?? "Closed" });
  }
}

// Lifecycle transitions validate the expected current state
// fresh inside the write transaction, so a stale handler can
// never overwrite a newer lifecycle state.
function requireRelationshipTransitionFresh(ctx: Context, relationshipId: string, to: string): void {
  const row = ctx.db.prepare("SELECT status FROM relationships WHERE id = ?").get(relationshipId) as
    | { status: string }
    | undefined;
  if (!row || !canTransitionRelationship(row.status as never, to as never)) {
    transitionConflict(row?.status ?? "Closed", to);
  }
}

function requireRelationshipActiveFresh(ctx: Context, relationshipId: string): void {
  const row = ctx.db.prepare("SELECT status FROM relationships WHERE id = ?").get(relationshipId) as
    | { status: string }
    | undefined;
  if (!row || row.status !== "Active") {
    fail(409, ErrorCode.Conflict, "This relationship is not active.", { relationshipStatus: row?.status ?? "Closed" });
  }
}

// Cursor pagination. The cursor carries the last returned record's
// creation time and identifier, so pages stay stable while new
// records arrive.

interface PageRequest {
  limit: number;
  cursor: { createdAt: string; id: string } | null;
}

function parsePagination(query: URLSearchParams): PageRequest {
  let limit = 50;
  const rawLimit = query.get("limit");
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      fail(400, ErrorCode.ValidationError, "The limit must be a whole number between 1 and 100.", { field: "limit" });
    }
    limit = Number.parseInt(rawLimit, 10);
    if (limit < 1) {
      fail(400, ErrorCode.ValidationError, "The limit must be a whole number between 1 and 100.", { field: "limit" });
    }
    if (limit > 100) limit = 100;
  }
  let cursor: PageRequest["cursor"] = null;
  const rawCursor = query.get("cursor");
  if (rawCursor) {
    try {
      const parsed = JSON.parse(Buffer.from(rawCursor, "base64url").toString("utf8")) as Record<string, unknown>;
      if (typeof parsed.createdAt !== "string" || typeof parsed.id !== "string") throw new Error("bad cursor");
      cursor = { createdAt: parsed.createdAt, id: parsed.id };
    } catch {
      fail(400, ErrorCode.ValidationError, "The cursor is not valid.", { field: "cursor" });
    }
  }
  return { limit, cursor };
}

function cursorClause(page: PageRequest): { sql: string; params: string[] } {
  if (!page.cursor) return { sql: "", params: [] };
  return {
    sql: " AND (created_at > ? OR (created_at = ? AND id > ?))",
    params: [page.cursor.createdAt, page.cursor.createdAt, page.cursor.id],
  };
}

// Newest-first pages for history reads (sales, receipts): the
// cursor walks backward from the newest record, so the first
// page carries the latest activity.
function descCursorClause(page: PageRequest): { sql: string; params: string[] } {
  if (!page.cursor) return { sql: "", params: [] };
  return {
    sql: " AND (created_at < ? OR (created_at = ? AND id < ?))",
    params: [page.cursor.createdAt, page.cursor.createdAt, page.cursor.id],
  };
}

function pageResult<T extends { created_at: string; id: string }>(
  rows: T[],
  limit: number,
  view: (row: T) => unknown,
): HandlerResult {
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && last
      ? Buffer.from(JSON.stringify({ createdAt: last.created_at, id: last.id })).toString("base64url")
      : null;
  return { status: 200, body: { items: pageRows.map(view), nextCursor } };
}

// Route handlers.

// The side an account registers as. Only the two named sides
// are stored; anything else is refused plainly instead of being
// guessed. Absent stays null for older callers and for a first
// email-code sign-in, which never asks.
function readAccountRole(ctx: Context): "supplier" | "shop" | null {
  const raw = readOptionalString(ctx.body, "accountRole");
  if (raw === undefined || raw === null || raw === "") return null;
  if (raw === "supplier" || raw === "shop") return raw;
  fail(400, ErrorCode.ValidationError, "The accountRole field must be supplier or shop.", { field: "accountRole" });
}

function readRegistrationDetail(ctx: Context, field: "supplies" | "shopLocation"): string | null {
  return readOptionalString(ctx.body, field)?.trim().slice(0, 160) || null;
}

async function createMerchant(ctx: Context): Promise<HandlerResult> {
  const name = readString(ctx.body, "name").trim();
  const ownerName = readOptionalString(ctx.body, "ownerName")?.trim().slice(0, 120) || null;
  const accountRole = readAccountRole(ctx);
  const supplies = accountRole === "supplier" ? readRegistrationDetail(ctx, "supplies") : null;
  const shopLocation = accountRole === "shop" ? readRegistrationDetail(ctx, "shopLocation") : null;
  const email = readString(ctx.body, "email").trim().toLowerCase();
  const password = readString(ctx.body, "password");
  if (!email.includes("@")) {
    fail(400, ErrorCode.ValidationError, "The email field must be a valid email address.", { field: "email" });
  }
  if (getMerchantByEmail(ctx.db, email)) {
    fail(409, ErrorCode.Conflict, "A merchant with this email already exists.", { field: "email" });
  }
  const merchant: MerchantRow = {
    id: newId("mer_"),
    name,
    owner_name: ownerName,
    account_role: accountRole,
    supplies,
    shop_location: shopLocation,
    email,
    password_hash: hashPassword(password),
    created_at: nowIso(),
  };
  withTransaction(ctx.db, () => {
    ctx.db
      .prepare("INSERT INTO merchants (id, name, owner_name, account_role, supplies, shop_location, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(merchant.id, merchant.name, merchant.owner_name, merchant.account_role, merchant.supplies, merchant.shop_location, merchant.email, merchant.password_hash, merchant.created_at);
    appendAudit(ctx.db, { type: "merchant.created", actorId: merchant.id, data: { merchantId: merchant.id } });
  });
  return { status: 201, body: merchantView(merchant) };
}

// Footer notify list. The address is stored once; joining again
// answers alreadyJoined instead of storing a second row, so the
// page confirmation always matches the record.
async function joinWaitlist(ctx: Context): Promise<HandlerResult> {
  const email = readString(ctx.body, "email").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) {
    fail(400, ErrorCode.ValidationError, "The email field must be a valid email address.", { field: "email" });
  }
  const existing = ctx.db.prepare("SELECT id FROM waitlist WHERE email = ?").get(email) as { id: string } | undefined;
  if (!existing) {
    ctx.db
      .prepare("INSERT INTO waitlist (id, email, created_at) VALUES (?, ?, ?)")
      .run(newId("wait_"), email, nowIso());
  }
  return { status: existing ? 200 : 201, body: { email, joined: true, alreadyJoined: Boolean(existing) } };
}

async function createSessionHandler(ctx: Context): Promise<HandlerResult> {
  const email = readString(ctx.body, "email").trim().toLowerCase();
  const password = readString(ctx.body, "password");
  const merchant = getMerchantByEmail(ctx.db, email);
  if (!merchant || !verifyPassword(password, merchant.password_hash)) {
    fail(401, ErrorCode.Unauthorized, "The email or password is incorrect.");
  }
  const token = createSession(ctx.db, (merchant as MerchantRow).id);
  return {
    status: 200,
    body: { token, merchant: merchantView(merchant as MerchantRow), roles: rolesForMerchant(ctx.db, (merchant as MerchantRow).id) },
  };
}

// Email sign-in codes. A code lives 10 minutes, takes at most 5
// verify attempts, works once, and a fresh code for the same
// email waits out a 60-second cooldown. At most 5 codes go to
// one email in an hour. The request answer never says whether
// an account exists, and a code request inside the cooldown or
// past the hourly cap receives the same answer with no new
// code sent.
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const OTP_HOURLY_CAP = 5;

function readEmailField(ctx: Context): string {
  const email = readString(ctx.body, "email").trim().toLowerCase();
  if (!email.includes("@")) {
    fail(400, ErrorCode.ValidationError, "The email field must be a valid email address.", { field: "email" });
  }
  return email;
}

function latestOtpCode(db: Db, email: string): OtpCodeRow | undefined {
  return db
    .prepare("SELECT * FROM otp_codes WHERE email = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(email) as OtpCodeRow | undefined;
}

async function requestSignInCode(ctx: Context): Promise<HandlerResult> {
  const email = readEmailField(ctx);
  if (!mailConfigured(ctx.config)) {
    fail(503, ErrorCode.InternalError, "Email sign-in is not available right now. Use your password, or try again later.", {
      reason: "mail_unavailable",
    });
  }
  const answer: HandlerResult = {
    status: 200,
    body: { message: "If this email can sign in, a code is on its way.", expiresInSeconds: OTP_TTL_MS / 1000 },
  };
  const now = Date.now();
  const latest = latestOtpCode(ctx.db, email);
  if (latest && now - Date.parse(latest.created_at) < OTP_RESEND_COOLDOWN_MS) {
    return answer;
  }
  const hourAgo = new Date(now - 60 * 60 * 1000).toISOString();
  const sentThisHour = ctx.db
    .prepare("SELECT COUNT(*) AS n FROM otp_codes WHERE email = ? AND created_at > ?")
    .get(email, hourAgo) as { n: number };
  if (sentThisHour.n >= OTP_HOURLY_CAP) {
    return answer;
  }
  const code = createSignInCode();
  const row: OtpCodeRow = {
    id: newId("otp_"),
    email,
    code_hash: hashSignInCode(code),
    expires_at: new Date(now + OTP_TTL_MS).toISOString(),
    attempts: 0,
    consumed_at: null,
    created_at: nowIso(),
  };
  withTransaction(ctx.db, () => {
    // A fresh code replaces any live one, so only the newest
    // code in the inbox can sign in.
    ctx.db.prepare("UPDATE otp_codes SET consumed_at = ? WHERE email = ? AND consumed_at IS NULL").run(row.created_at, email);
    ctx.db
      .prepare("INSERT INTO otp_codes (id, email, code_hash, expires_at, attempts, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, row.email, row.code_hash, row.expires_at, row.attempts, row.consumed_at, row.created_at);
  });
  try {
    await sendSignInCode(ctx.config, email, code);
  } catch (error) {
    if (error instanceof MailUnavailableError) {
      // The code never left, so its row goes too: the caller can
      // ask again at once instead of waiting out a cooldown for
      // an email that never arrived.
      ctx.db.prepare("DELETE FROM otp_codes WHERE id = ?").run(row.id);
      fail(503, ErrorCode.InternalError, "Email sign-in is not available right now. Use your password, or try again later.", {
        reason: "mail_unavailable",
      });
    }
    throw error;
  }
  return answer;
}

function displayNameForEmail(email: string): string {
  const local = email.split("@")[0].replace(/[._-]+/g, " ").trim();
  return local.length > 0 ? local : "Rovlo merchant";
}

async function verifySignInCodeHandler(ctx: Context): Promise<HandlerResult> {
  const email = readEmailField(ctx);
  const code = readString(ctx.body, "code").trim();
  if (!/^\d{6}$/.test(code)) {
    fail(400, ErrorCode.ValidationError, "The code field must be the 6-digit code from the email.", { field: "code" });
  }
  const row = latestOtpCode(ctx.db, email);
  if (!row || row.consumed_at) {
    fail(401, ErrorCode.Unauthorized, "The code is not correct. Check the email and try again.", { reason: "invalid_code" });
  }
  const live = row as OtpCodeRow;
  if (live.expires_at <= nowIso()) {
    fail(401, ErrorCode.Unauthorized, "The code has expired. Ask for a new code.", { reason: "expired_code" });
  }
  if (live.attempts >= OTP_MAX_ATTEMPTS) {
    fail(401, ErrorCode.Unauthorized, "Too many tries with this code. Ask for a new code.", { reason: "too_many_attempts" });
  }
  if (!verifySignInCode(code, live.code_hash)) {
    ctx.db.prepare("UPDATE otp_codes SET attempts = attempts + 1 WHERE id = ?").run(live.id);
    fail(401, ErrorCode.Unauthorized, "The code is not correct. Check the email and try again.", { reason: "invalid_code" });
  }
  const merchant = withTransaction(ctx.db, () => {
    ctx.db.prepare("UPDATE otp_codes SET consumed_at = ? WHERE id = ?").run(nowIso(), live.id);
    const existing = getMerchantByEmail(ctx.db, email);
    if (existing) return existing;
    // A first code sign-in creates the account. The stored
    // password hash belongs to a random secret nobody holds, so
    // password sign-in stays closed until the merchant sets a
    // password of their own.
    const created: MerchantRow = {
      id: newId("mer_"),
      name: displayNameForEmail(email),
      owner_name: null,
      account_role: null,
      supplies: null,
      shop_location: null,
      email,
      password_hash: hashPassword(randomBytes(32).toString("hex")),
      created_at: nowIso(),
    };
    ctx.db
      .prepare("INSERT INTO merchants (id, name, owner_name, account_role, supplies, shop_location, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(created.id, created.name, created.owner_name, created.account_role, created.supplies, created.shop_location, created.email, created.password_hash, created.created_at);
    appendAudit(ctx.db, { type: "merchant.created", actorId: created.id, data: { merchantId: created.id } });
    return created;
  });
  const token = createSession(ctx.db, merchant.id);
  return {
    status: 200,
    body: { token, merchant: merchantView(merchant), roles: rolesForMerchant(ctx.db, merchant.id) },
  };
}


// Wallet sign-in. A one-time challenge is signed by the wallet and
// verified with the CCC signature rules for that wallet type. The
// identity key is the sign type plus the verified identity, so the
// same wallet always reaches the same shop. A wallet first seen at
// sign-in creates its own shop with a wallet-only email record that
// can never receive mail or password sign-in; linking from inside a
// signed-in shop attaches the wallet to that shop instead, and a
// wallet already linked elsewhere is refused, never moved silently.
const WALLET_CHALLENGE_TTL_MS = 10 * 60 * 1000;

type WalletPurpose = "signin" | "link" | "customer";

function issueWalletChallenge(ctx: Context, purpose: WalletPurpose): HandlerResult {
  const id = newId("wch_");
  const nonce = randomBytes(24).toString("hex");
  const expiresAt = new Date(Date.now() + WALLET_CHALLENGE_TTL_MS).toISOString();
  const purposeText =
    purpose === "link"
      ? "link wallet to your shop"
      : purpose === "customer"
        ? "prove this wallet to pay a shop link and claim trial funds"
        : "sign in";
  const message = [
    purpose === "customer" ? "Pay with Rovlo" : "Sign in to Rovlo",
    "",
    "This signature proves you hold this wallet. It moves no funds.",
    `Purpose: ${purposeText}`,
    `Challenge: ${id}`,
    `Nonce: ${nonce}`,
    `Expires: ${expiresAt}`,
  ].join("\n");
  ctx.db.prepare("INSERT INTO wallet_challenges (id, message, purpose, merchant_id, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, message, purpose, purpose === "link" ? (ctx.merchant as MerchantRow).id : null, expiresAt, null, nowIso());
  return {
    status: 200,
    ...(purpose === "customer" ? { headers: { "Cache-Control": "no-store", Pragma: "no-cache" } } : {}),
    body: { challengeId: id, message, expiresAt },
  };
}

async function walletChallengeHandler(ctx: Context): Promise<HandlerResult> {
  const purpose = readOptionalString(ctx.body, "purpose") === "link" ? "link" : "signin";
  if (purpose === "link" && !ctx.merchant) fail(401, ErrorCode.Unauthorized, "A valid session token is required.");
  return issueWalletChallenge(ctx, purpose);
}

async function customerWalletChallengeHandler(ctx: Context): Promise<HandlerResult> {
  return issueWalletChallenge(ctx, "customer");
}

interface WalletProof { address: string; identityKey: string; signType: string; walletName: string | null }

async function verifyWalletProof(ctx: Context, purpose: WalletPurpose): Promise<WalletProof> {
  const challengeId = readString(ctx.body, "challengeId").trim();
  const address = readString(ctx.body, "address").trim();
  const raw = ctx.body.signature;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(400, ErrorCode.ValidationError, "The signature field is required.", { field: "signature" });
  const sig = raw as Record<string, unknown>;
  const signature = typeof sig.signature === "string" ? sig.signature : "";
  const identity = typeof sig.identity === "string" ? sig.identity : "";
  const signType = typeof sig.signType === "string" ? sig.signType : "";
  if (!signature || !identity || !signType) fail(400, ErrorCode.ValidationError, "The signature is incomplete.", { field: "signature" });
  const row = ctx.db.prepare("SELECT * FROM wallet_challenges WHERE id = ?").get(challengeId) as
    | { message: string; purpose: string; merchant_id: string | null; expires_at: string; consumed_at: string | null }
    | undefined;
  if (!row || row.consumed_at || row.purpose !== purpose) fail(401, ErrorCode.Unauthorized, "That wallet challenge is no longer live. Try again.");
  const live = row as { message: string; merchant_id: string | null; expires_at: string };
  if (live.expires_at <= nowIso()) fail(401, ErrorCode.Unauthorized, "That wallet challenge has expired. Try again.");
  if (purpose === "link" && live.merchant_id !== (ctx.merchant as MerchantRow).id) {
    fail(401, ErrorCode.Unauthorized, "That wallet challenge belongs to another shop.");
  }
  let valid = false;
  try {
    valid = await ccc.Signer.verifyMessage(live.message, new ccc.Signature(signature, identity, signType as ccc.SignerSignType));
  } catch { valid = false; }
  if (!valid) fail(401, ErrorCode.Unauthorized, "The wallet signature did not verify. Try again.");
  ctx.db.prepare("UPDATE wallet_challenges SET consumed_at = ? WHERE id = ?").run(nowIso(), challengeId);
  const walletName = readOptionalString(ctx.body, "walletName")?.trim().slice(0, 80) || null;
  return { address, identityKey: `${signType}:${identity}`, signType, walletName };
}

function walletLinkView(row: { address: string; sign_type: string; wallet_name: string | null; created_at: string }) {
  return { address: row.address, signType: row.sign_type, walletName: row.wallet_name, createdAt: row.created_at };
}

async function walletVerifyHandler(ctx: Context): Promise<HandlerResult> {
  const proof = await verifyWalletProof(ctx, "signin");
  const merchant = withTransaction(ctx.db, () => {
    const link = ctx.db.prepare("SELECT * FROM wallet_links WHERE identity_key = ?").get(proof.identityKey) as { merchant_id: string } | undefined;
    if (link) return getMerchant(ctx.db, link.merchant_id) as MerchantRow;
    const accountRole = readAccountRole(ctx);
    const name = readOptionalString(ctx.body, "name")?.trim().slice(0, 120) || (accountRole === "supplier" ? "Rovlo supplier" : "Rovlo shop");
    const created: MerchantRow = {
      id: newId("mer_"), name, owner_name: null,
      account_role: accountRole,
      supplies: accountRole === "supplier" ? readRegistrationDetail(ctx, "supplies") : null,
      shop_location: accountRole === "shop" ? readRegistrationDetail(ctx, "shopLocation") : null,
      email: `wallet-${createHash("sha256").update(proof.identityKey).digest("hex").slice(0, 24)}@wallet.rovlo.invalid`,
      password_hash: hashPassword(randomBytes(32).toString("hex")), created_at: nowIso(),
    };
    ctx.db.prepare("INSERT INTO merchants (id, name, owner_name, account_role, supplies, shop_location, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(created.id, created.name, created.owner_name, created.account_role, created.supplies, created.shop_location, created.email, created.password_hash, created.created_at);
    ctx.db.prepare("INSERT INTO wallet_links (identity_key, merchant_id, address, sign_type, wallet_name, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(proof.identityKey, created.id, proof.address, proof.signType, proof.walletName, nowIso());
    appendAudit(ctx.db, { type: "merchant.created", actorId: created.id, data: { merchantId: created.id, via: "wallet" } });
    return created;
  });
  const token = createSession(ctx.db, merchant.id);
  const links = ctx.db.prepare("SELECT * FROM wallet_links WHERE merchant_id = ? ORDER BY created_at").all(merchant.id) as never[];
  return { status: 200, body: { token, merchant: merchantView(merchant), roles: rolesForMerchant(ctx.db, merchant.id), wallets: links.map(walletLinkView) } };
}

async function walletLinkHandler(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const proof = await verifyWalletProof(ctx, "link");
  const existing = ctx.db.prepare("SELECT * FROM wallet_links WHERE identity_key = ?").get(proof.identityKey) as { merchant_id: string } | undefined;
  if (existing && existing.merchant_id !== merchant.id) {
    fail(409, ErrorCode.Conflict, "That wallet is already linked to another shop. Sign in with that wallet instead.");
  }
  if (!existing) {
    ctx.db.prepare("INSERT INTO wallet_links (identity_key, merchant_id, address, sign_type, wallet_name, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(proof.identityKey, merchant.id, proof.address, proof.signType, proof.walletName, nowIso());
  }
  const links = ctx.db.prepare("SELECT * FROM wallet_links WHERE merchant_id = ? ORDER BY created_at").all(merchant.id) as never[];
  return { status: 200, body: { wallets: links.map(walletLinkView) } };
}

async function walletLinksHandler(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const links = ctx.db.prepare("SELECT * FROM wallet_links WHERE merchant_id = ? ORDER BY created_at").all(merchant.id) as never[];
  return { status: 200, body: { wallets: links.map(walletLinkView) } };
}

async function getMerchantHandler(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  if (ctx.params.id !== merchant.id) ownerRejection(ctx);
  const tills = ctx.db
    .prepare("SELECT * FROM tills WHERE merchant_id = ? ORDER BY created_at, id")
    .all(merchant.id) as unknown as Parameters<typeof tillView>[0][];
  return {
    status: 200,
    body: { ...merchantView(merchant), tills: tills.map(tillView), roles: rolesForMerchant(ctx.db, merchant.id) },
  };
}

async function createTill(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  if (ctx.params.id !== merchant.id) ownerRejection(ctx);
  const label = readString(ctx.body, "label").trim();
  const till = { id: newId("till_"), merchant_id: merchant.id, label, created_at: nowIso() };
  withTransaction(ctx.db, () => {
    ctx.db
      .prepare("INSERT INTO tills (id, merchant_id, label, created_at) VALUES (?, ?, ?, ?)")
      .run(till.id, till.merchant_id, till.label, till.created_at);
    appendAudit(ctx.db, { type: "till.created", actorId: merchant.id, data: { tillId: till.id } });
  });
  return { status: 201, body: tillView(till) };
}

async function getTillPublic(ctx: Context): Promise<HandlerResult> {
  const till = getTill(ctx.db, ctx.params.tillId);
  if (!till) fail(404, ErrorCode.NotFound, "The requested record was not found.");
  const merchant = getMerchant(ctx.db, (till as NonNullable<typeof till>).merchant_id);
  return {
    status: 200,
    body: {
      tillId: (till as NonNullable<typeof till>).id,
      merchantName: merchant?.name ?? "",
      label: (till as NonNullable<typeof till>).label,
    },
  };
}

async function createRelationship(ctx: Context): Promise<HandlerResult> {
  const supplier = requireAccountSide(ctx, "supplier");
  const retailerId = readString(ctx.body, "retailerId");
  const terms = readTerms(ctx.body);
  const trustTerms = readTrustTerms(ctx.body);
  if (retailerId === supplier.id) {
    fail(400, ErrorCode.ValidationError, "The retailer must be a different merchant.", { field: "retailerId" });
  }
  const retailer = getMerchant(ctx.db, retailerId);
  if (!retailer) {
    fail(400, ErrorCode.ValidationError, "The retailer was not found.", { field: "retailerId" });
  }
  // A supplier account cannot be invited as the shop. An account
  // that never chose a side may still be invited, so older
  // accounts keep working exactly as they did.
  if ((retailer as MerchantRow).account_role === "supplier") {
    fail(400, ErrorCode.ValidationError, "That account is registered as a supplier, not a shop.", {
      field: "retailerId",
      accountRole: "supplier",
    });
  }
  const relationship: RelationshipRow = {
    id: newId("rel_"),
    supplier_id: supplier.id,
    retailer_id: retailerId,
    status: "Invited",
    terms_json: JSON.stringify(terms),
    supplier_confirmed: 1,
    retailer_confirmed: 0,
    terms_version: 1,
    version: 1,
    created_at: nowIso(),
  };
  withTransaction(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO relationships (id, supplier_id, retailer_id, status, terms_json, supplier_confirmed,
           retailer_confirmed, terms_version, version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        relationship.id,
        relationship.supplier_id,
        relationship.retailer_id,
        relationship.status,
        relationship.terms_json,
        relationship.supplier_confirmed,
        relationship.retailer_confirmed,
        relationship.terms_version,
        relationship.version,
        relationship.created_at,
      );
    if (trustTerms) {
      const trust = ensureRelationshipTrust(ctx.db, relationship.id);
      trust.supplier_agreed_at = nowIso();
      trust.warning_days = trustTerms.warningDays;
      updateRelationshipTrust(ctx.db, trust);
    }
    appendAudit(ctx.db, {
      type: "relationship.created",
      relationshipId: relationship.id,
      actorId: supplier.id,
      newState: "Invited",
      data: { supplierId: supplier.id, retailerId, terms },
    });
  });
  return { status: 201, body: relationshipView(ctx.db, relationship) };
}

function updateRelationship(db: Db, relationship: RelationshipRow): void {
  db.prepare(
    `UPDATE relationships SET status = ?, terms_json = ?, supplier_confirmed = ?, retailer_confirmed = ?,
       terms_version = ?, version = ? WHERE id = ?`,
  ).run(
    relationship.status,
    relationship.terms_json,
    relationship.supplier_confirmed,
    relationship.retailer_confirmed,
    relationship.terms_version,
    relationship.version,
    relationship.id,
  );
}

async function acceptRelationship(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const trustTerms = readTrustTerms(ctx.body);
  const relationship = loadRelationship(ctx, ctx.params.id);
  requireRelationshipRole(ctx, relationship, "retailer");
  if (!canTransitionRelationship(relationship.status as never, "Active")) {
    transitionConflict(relationship.status, "Active");
  }
  let updated = relationship;
  withImmediateTransaction(ctx.db, () => {
    const fresh = getRelationship(ctx.db, relationship.id) as RelationshipRow;
    if (!canTransitionRelationship(fresh.status as never, "Active")) {
      transitionConflict(fresh.status, "Active");
    }
    const prior = fresh.status;
    fresh.status = "Active";
    fresh.retailer_confirmed = 1;
    fresh.version += 1;
    updateRelationship(ctx.db, fresh);
    if (trustTerms) {
      const trust = ensureRelationshipTrust(ctx.db, fresh.id);
      trust.retailer_agreed_at = nowIso();
      trust.warning_days = trustTerms.warningDays;
      updateRelationshipTrust(ctx.db, trust);
    }
    appendAudit(ctx.db, {
      type: "relationship.accepted",
      relationshipId: fresh.id,
      actorId: merchant.id,
      priorState: prior,
      newState: "Active",
      data: {},
    });
    updated = fresh;
  });
  return { status: 200, body: relationshipView(ctx.db, updated) };
}

async function getRelationshipHandler(ctx: Context): Promise<HandlerResult> {
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  return { status: 200, body: relationshipView(ctx.db, relationship) };
}

const RELATIONSHIP_STATES = ["Invited", "Active", "Paused", "Closed"];

// The caller's own relationships, in creation order.
// A merchant sees only relationships they are a party to; the role
// filter narrows to the relationships where the caller holds that
// role, and the status filter to one lifecycle state.
async function listRelationships(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const role = ctx.query.get("role");
  if (role !== null && role !== "supplier" && role !== "retailer") {
    fail(400, ErrorCode.ValidationError, "The role query field must be supplier or retailer.", { field: "role" });
  }
  const status = ctx.query.get("status");
  if (status !== null && !RELATIONSHIP_STATES.includes(status)) {
    fail(400, ErrorCode.ValidationError, "The status query field is not a known relationship status.", { field: "status" });
  }
  const page = parsePagination(ctx.query);
  const clause = cursorClause(page);
  // A row naming the same merchant on both sides is malformed
  // and carries no honest role, so it never lists.
  const filters: string[] = ["supplier_id <> retailer_id"];
  const params: Array<string | number> = [];
  if (role === "supplier") {
    filters.push("supplier_id = ?");
    params.push(merchant.id);
  } else if (role === "retailer") {
    filters.push("retailer_id = ?");
    params.push(merchant.id);
  } else {
    filters.push("(supplier_id = ? OR retailer_id = ?)");
    params.push(merchant.id, merchant.id);
  }
  if (status) {
    filters.push("status = ?");
    params.push(status);
  }
  params.push(...clause.params, page.limit + 1);
  const rows = ctx.db
    .prepare(`SELECT * FROM relationships WHERE ${filters.join(" AND ")}${clause.sql} ORDER BY created_at, id LIMIT ?`)
    .all(...params) as unknown as RelationshipRow[];
  return pageResult(rows, page.limit, (row) => relationshipView(ctx.db, row));
}

// Supplier invites. A supplier account creates a code carrying
// its terms and the first advance it intends to send. A shop
// account reads the offer, then accepts or declines it. The
// code is shown once at creation; only its hash is stored, so
// no later read can hand it back. Accepting starts the
// relationship active with both sides confirmed and the stock
// terms agreed. It creates no advance and no debt: the intended
// advance stays a plan on the invite until the supplier records
// a real advance on the relationship.

const INVITE_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

// The side an account registered as decides who may create and
// who may answer an invite. An account from before the choice
// existed carries no side and is asked to choose, plainly,
// instead of being guessed into one.
function requireAccountSide(ctx: Context, side: "supplier" | "shop"): MerchantRow {
  const merchant = caller(ctx);
  if (merchant.account_role === side) return merchant;
  if (merchant.account_role !== "supplier" && merchant.account_role !== "shop") {
    fail(403, ErrorCode.Forbidden, "Choose whether this account is a supplier or a shop before doing this.", {
      requiredAccountRole: side,
      accountRole: null,
    });
  }
  fail(
    403,
    ErrorCode.Forbidden,
    side === "supplier"
      ? "Only a supplier account can do this. This account is registered as a shop."
      : "Only a shop account can do this. This account is registered as a supplier.",
    { requiredAccountRole: side, accountRole: merchant.account_role },
  );
}

function supplierInviteView(row: SupplierInviteRow) {
  return {
    id: row.id,
    status: row.status,
    codeHint: row.code_hint,
    terms: JSON.parse(row.terms_json) as Terms,
    trustWarningDays: row.trust_warning_days,
    intendedAdvanceBaseUnits: row.intended_advance_base_units,
    asset: parseAsset(row.intended_asset_json),
    intendedGoods: row.intended_goods,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    acceptedRelationshipId: row.accepted_relationship_id,
  };
}

// A code reads the same however it was typed: letter case,
// spaces, and dashes do not matter, and the ROVLO word itself
// may be left off. The normalized form is what gets hashed. A
// code that cannot be an invite code answers the same as one
// that was never issued, so answers teach nothing about which
// codes exist.
function readInviteCodeHash(ctx: Context): string {
  const raw = ctx.body.code;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    fail(400, ErrorCode.ValidationError, "The code field is required.", { field: "code" });
  }
  const compact = (raw as string).toUpperCase().replace(/[^A-Z0-9]/g, "");
  const body = compact.startsWith("ROVLO") ? compact.slice("ROVLO".length) : compact;
  if (body.length !== 8 || ![...body].every((character) => INVITE_CODE_ALPHABET.includes(character))) {
    fail(404, ErrorCode.NotFound, "That invite code was not found.");
  }
  return sha256Hex(`ROVLO${body}`);
}

function newInviteCode(): { code: string; tokenHash: string; codeHint: string } {
  let body = "";
  for (let index = 0; index < 8; index++) {
    body += INVITE_CODE_ALPHABET[randomInt(0, INVITE_CODE_ALPHABET.length)];
  }
  return {
    code: `ROVLO-${body.slice(0, 4)}-${body.slice(4)}`,
    tokenHash: sha256Hex(`ROVLO${body}`),
    codeHint: body.slice(4),
  };
}

// A waiting invite past its expiry reads expired from the first
// touch after the window closes. The record is marked then, so
// every later read agrees without a cleanup job.
function expireSupplierInvite(ctx: Context, row: SupplierInviteRow): SupplierInviteRow {
  if (row.status === "waiting" && row.expires_at <= nowIso()) {
    const updatedAt = nowIso();
    ctx.db
      .prepare("UPDATE supplier_invites SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'waiting'")
      .run(updatedAt, row.id);
    row.status = "expired";
    row.updated_at = updatedAt;
  }
  return row;
}

function loadSupplierInviteByCode(ctx: Context): SupplierInviteRow {
  const row = getSupplierInviteByTokenHash(ctx.db, readInviteCodeHash(ctx));
  if (!row) fail(404, ErrorCode.NotFound, "That invite code was not found.");
  return expireSupplierInvite(ctx, row as SupplierInviteRow);
}

// A closed invite stays closed. The answer names its state, so
// the shop reads why the code no longer works instead of a
// bare refusal.
function requireWaitingSupplierInvite(row: SupplierInviteRow): void {
  if (row.status === "waiting") return;
  const messages: Record<string, string> = {
    accepted: "This invite was already accepted.",
    declined: "This invite was declined.",
    expired: "This invite has expired. Ask the supplier for a new code.",
    revoked: "The supplier cancelled this invite. Ask the supplier for a new code.",
  };
  fail(409, ErrorCode.Conflict, messages[row.status] ?? "This invite can no longer be used.", {
    inviteStatus: row.status,
  });
}

async function createSupplierInvite(ctx: Context): Promise<HandlerResult> {
  const supplier = requireAccountSide(ctx, "supplier");
  const terms = readTerms(ctx.body);
  const trustTerms = readTrustTerms(ctx.body);
  if (!trustTerms) {
    fail(400, ErrorCode.ValidationError, "All three stock terms must be agreed.", { field: "trustTerms" });
  }
  const intendedAdvance = ctx.body.intendedAdvanceBaseUnits;
  if (!isBaseUnits(intendedAdvance)) {
    fail(400, ErrorCode.ValidationError, "The intended advance must be a whole number of base units.", {
      field: "intendedAdvanceBaseUnits",
    });
  }
  const asset = readAsset(ctx.body);
  requireFloatPrecision(terms, asset.decimals);
  requireFloatWithinAdvance(terms, intendedAdvance as string, "intended advance");
  const intendedGoods = readOptionalString(ctx.body, "intendedGoods")?.trim().slice(0, 240) || null;
  const expiryDays = ctx.body.expiryDays === undefined ? 7 : ctx.body.expiryDays;
  if (!Number.isInteger(expiryDays) || (expiryDays as number) < 1 || (expiryDays as number) > 30) {
    fail(400, ErrorCode.ValidationError, "The invite window must be 1 to 30 days.", { field: "expiryDays" });
  }
  const createdAt = nowIso();
  const invite: SupplierInviteRow = {
    id: newId("inv_"),
    supplier_id: supplier.id,
    token_hash: "",
    code_hint: "",
    terms_json: JSON.stringify(terms),
    trust_warning_days: (trustTerms as NonNullable<typeof trustTerms>).warningDays,
    intended_advance_base_units: intendedAdvance as string,
    intended_asset_json: JSON.stringify(asset),
    intended_goods: intendedGoods,
    status: "waiting",
    expires_at: new Date(Date.now() + (expiryDays as number) * 24 * 60 * 60 * 1000).toISOString(),
    accepted_by: null,
    accepted_relationship_id: null,
    declined_by: null,
    created_at: createdAt,
    updated_at: createdAt,
  };
  let code = "";
  withImmediateTransaction(ctx.db, () => {
    // A fresh code is drawn until its hash is unused. The code
    // itself never enters the record or the audit trail.
    for (let attempt = 0; attempt < 10 && code.length === 0; attempt++) {
      const drawn = newInviteCode();
      if (!getSupplierInviteByTokenHash(ctx.db, drawn.tokenHash)) {
        invite.token_hash = drawn.tokenHash;
        invite.code_hint = drawn.codeHint;
        code = drawn.code;
      }
    }
    if (code.length === 0) {
      fail(500, ErrorCode.InternalError, "The invite code could not be created. Try again.");
    }
    ctx.db
      .prepare(
        `INSERT INTO supplier_invites (id, supplier_id, token_hash, code_hint, terms_json, trust_warning_days,
           intended_advance_base_units, intended_asset_json, intended_goods, status, expires_at, accepted_by,
           accepted_relationship_id, declined_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        invite.id,
        invite.supplier_id,
        invite.token_hash,
        invite.code_hint,
        invite.terms_json,
        invite.trust_warning_days,
        invite.intended_advance_base_units,
        invite.intended_asset_json,
        invite.intended_goods,
        invite.status,
        invite.expires_at,
        invite.accepted_by,
        invite.accepted_relationship_id,
        invite.declined_by,
        invite.created_at,
        invite.updated_at,
      );
    appendAudit(ctx.db, {
      type: "supplier_invite.created",
      actorId: supplier.id,
      newState: "waiting",
      data: {
        inviteId: invite.id,
        codeHint: invite.code_hint,
        terms,
        trustWarningDays: invite.trust_warning_days,
        intendedAdvanceBaseUnits: invite.intended_advance_base_units,
        asset,
        intendedGoods,
        expiresAt: invite.expires_at,
      },
    });
  });
  return { status: 201, body: { invite: supplierInviteView(invite), code } };
}

async function listSupplierInvites(ctx: Context): Promise<HandlerResult> {
  const supplier = requireAccountSide(ctx, "supplier");
  const page = parsePagination(ctx.query);
  const clause = descCursorClause(page);
  const now = nowIso();
  ctx.db
    .prepare(
      "UPDATE supplier_invites SET status = 'expired', updated_at = ? WHERE supplier_id = ? AND status = 'waiting' AND expires_at <= ?",
    )
    .run(now, supplier.id, now);
  const rows = ctx.db
    .prepare(
      `SELECT * FROM supplier_invites WHERE supplier_id = ?${clause.sql} ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(supplier.id, ...clause.params, page.limit + 1) as unknown as SupplierInviteRow[];
  return pageResult(rows, page.limit, supplierInviteView);
}

async function revokeSupplierInvite(ctx: Context): Promise<HandlerResult> {
  const supplier = requireAccountSide(ctx, "supplier");
  const found = getSupplierInvite(ctx.db, ctx.params.id);
  if (!found || found.supplier_id !== supplier.id) {
    fail(404, ErrorCode.NotFound, "The requested record was not found.");
  }
  expireSupplierInvite(ctx, found as SupplierInviteRow);
  let updated = found as SupplierInviteRow;
  withImmediateTransaction(ctx.db, () => {
    const fresh = getSupplierInvite(ctx.db, (found as SupplierInviteRow).id) as SupplierInviteRow;
    requireWaitingSupplierInvite(fresh);
    fresh.status = "revoked";
    fresh.updated_at = nowIso();
    ctx.db
      .prepare("UPDATE supplier_invites SET status = ?, updated_at = ? WHERE id = ?")
      .run(fresh.status, fresh.updated_at, fresh.id);
    appendAudit(ctx.db, {
      type: "supplier_invite.revoked",
      actorId: supplier.id,
      priorState: "waiting",
      newState: "revoked",
      data: { inviteId: fresh.id, codeHint: fresh.code_hint },
    });
    updated = fresh;
  });
  return { status: 200, body: supplierInviteView(updated) };
}

async function previewShopInvite(ctx: Context): Promise<HandlerResult> {
  requireAccountSide(ctx, "shop");
  const invite = loadSupplierInviteByCode(ctx);
  requireWaitingSupplierInvite(invite);
  const supplier = getMerchant(ctx.db, invite.supplier_id);
  return {
    status: 200,
    body: {
      invite: supplierInviteView(invite),
      supplier: { name: supplier?.name ?? "", supplies: supplier?.supplies ?? null },
    },
  };
}

async function acceptShopInvite(ctx: Context): Promise<HandlerResult> {
  const shop = requireAccountSide(ctx, "shop");
  const trustTerms = readTrustTerms(ctx.body);
  if (!trustTerms) {
    fail(400, ErrorCode.ValidationError, "All three stock terms must be agreed.", { field: "trustTerms" });
  }
  const found = loadSupplierInviteByCode(ctx);
  requireWaitingSupplierInvite(found);
  const accepted: { relationship: RelationshipRow | null } = { relationship: null };
  let invite = found;
  // The invite state, the duplicate check, the relationship,
  // the agreed stock terms, and both audit events land in one
  // immediate transaction, so two answers to one code can never
  // both open a relationship.
  withImmediateTransaction(ctx.db, () => {
    const fresh = getSupplierInvite(ctx.db, found.id) as SupplierInviteRow;
    if (fresh.status === "waiting" && fresh.expires_at <= nowIso()) {
      fresh.status = "expired";
    }
    requireWaitingSupplierInvite(fresh);
    const duplicate = ctx.db
      .prepare(
        `SELECT * FROM relationships WHERE supplier_id = ? AND retailer_id = ?
           AND status IN ('Invited', 'Active', 'Paused') ORDER BY created_at, id LIMIT 1`,
      )
      .get(fresh.supplier_id, shop.id) as RelationshipRow | undefined;
    if (duplicate) {
      fail(409, ErrorCode.Conflict, "You already trade with this supplier on Rovlo.", {
        duplicate: true,
        relationshipId: duplicate.id,
        relationshipStatus: duplicate.status,
      });
    }
    const created: RelationshipRow = {
      id: newId("rel_"),
      supplier_id: fresh.supplier_id,
      retailer_id: shop.id,
      status: "Active",
      terms_json: fresh.terms_json,
      supplier_confirmed: 1,
      retailer_confirmed: 1,
      terms_version: 1,
      version: 1,
      created_at: nowIso(),
    };
    ctx.db
      .prepare(
        `INSERT INTO relationships (id, supplier_id, retailer_id, status, terms_json, supplier_confirmed,
           retailer_confirmed, terms_version, version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        created.id,
        created.supplier_id,
        created.retailer_id,
        created.status,
        created.terms_json,
        created.supplier_confirmed,
        created.retailer_confirmed,
        created.terms_version,
        created.version,
        created.created_at,
      );
    // Both sides agreed the stock terms: the supplier when the
    // invite was created, the shop in this answer. The warning
    // window is the one the invite carried and the shop read.
    const trust = ensureRelationshipTrust(ctx.db, created.id);
    trust.supplier_agreed_at = fresh.created_at;
    trust.retailer_agreed_at = nowIso();
    trust.warning_days = fresh.trust_warning_days;
    updateRelationshipTrust(ctx.db, trust);
    fresh.status = "accepted";
    fresh.accepted_by = shop.id;
    fresh.accepted_relationship_id = created.id;
    fresh.updated_at = nowIso();
    ctx.db
      .prepare(
        "UPDATE supplier_invites SET status = ?, accepted_by = ?, accepted_relationship_id = ?, updated_at = ? WHERE id = ?",
      )
      .run(fresh.status, fresh.accepted_by, fresh.accepted_relationship_id, fresh.updated_at, fresh.id);
    appendAudit(ctx.db, {
      type: "supplier_invite.accepted",
      relationshipId: created.id,
      actorId: shop.id,
      priorState: "waiting",
      newState: "accepted",
      data: {
        inviteId: fresh.id,
        codeHint: fresh.code_hint,
        supplierId: fresh.supplier_id,
        retailerId: shop.id,
        intendedAdvanceBaseUnits: fresh.intended_advance_base_units,
        asset: parseAsset(fresh.intended_asset_json),
        intendedGoods: fresh.intended_goods,
      },
    });
    appendAudit(ctx.db, {
      type: "relationship.accepted",
      relationshipId: created.id,
      actorId: shop.id,
      newState: "Active",
      data: { inviteId: fresh.id },
    });
    accepted.relationship = created;
    invite = fresh;
  });
  return {
    status: 201,
    body: {
      relationship: relationshipView(ctx.db, accepted.relationship as RelationshipRow),
      invite: supplierInviteView(invite),
    },
  };
}

async function declineShopInvite(ctx: Context): Promise<HandlerResult> {
  const shop = requireAccountSide(ctx, "shop");
  const found = loadSupplierInviteByCode(ctx);
  requireWaitingSupplierInvite(found);
  let updated = found;
  withImmediateTransaction(ctx.db, () => {
    const fresh = getSupplierInvite(ctx.db, found.id) as SupplierInviteRow;
    if (fresh.status === "waiting" && fresh.expires_at <= nowIso()) {
      fresh.status = "expired";
    }
    requireWaitingSupplierInvite(fresh);
    fresh.status = "declined";
    fresh.declined_by = shop.id;
    fresh.updated_at = nowIso();
    ctx.db
      .prepare("UPDATE supplier_invites SET status = ?, declined_by = ?, updated_at = ? WHERE id = ?")
      .run(fresh.status, fresh.declined_by, fresh.updated_at, fresh.id);
    appendAudit(ctx.db, {
      type: "supplier_invite.declined",
      actorId: shop.id,
      priorState: "waiting",
      newState: "declined",
      data: { inviteId: fresh.id, codeHint: fresh.code_hint, supplierId: fresh.supplier_id },
    });
    // The supplier hears the answer on their subscribed devices
    // through the same invites preference as an acceptance. A
    // push problem never turns the decline itself into a failure.
    try {
      const shopName = shop.name.trim().length > 0 ? shop.name.trim().slice(0, 60) : "A shop";
      queuePushDeliveries(
        ctx.db,
        fresh.supplier_id,
        "invites",
        {
          title: "Invite declined",
          body: `${shopName} declined your invite.`,
          url: "/#/supplier/shops",
          tag: `supplier-invite-${fresh.id}`,
          inviteId: fresh.id,
        },
        `supplier-invite-declined:${fresh.id}:${fresh.supplier_id}:invites`,
      );
    } catch (error) {
      console.error("Invite decline push queue failed:", error);
    }
    updated = fresh;
  });
  return { status: 200, body: supplierInviteView(updated) };
}

async function proposeTerms(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  if (relationship.status !== "Active" && relationship.status !== "Paused") {
    fail(409, ErrorCode.Conflict, "Terms can only change on a live relationship.", { relationshipStatus: relationship.status });
  }
  const terms = readTerms(ctx.body);
  requireFloatPrecision(
    terms,
    (establishedRelationshipAsset(ctx, relationship.id) ?? { code: "RVD", decimals: 8 }).decimals,
  );
  const createdAt = nowIso();
  const proposal = {
    id: newId("prop_"),
    relationship_id: relationship.id,
    terms_json: JSON.stringify(terms),
    proposed_by: merchant.id,
    supplier_confirmed: relationship.supplier_id === merchant.id ? 1 : 0,
    retailer_confirmed: relationship.retailer_id === merchant.id ? 1 : 0,
    status: "pending",
    created_at: createdAt,
    effective_at: null,
    // A proposal left unanswered for 7 days expires and the
    // current terms stand.
    expires_at: new Date(Date.parse(createdAt) + 7 * 24 * 60 * 60 * 1000).toISOString(),
    declined_by: null,
    declined_at: null,
    previous_terms_json: null as string | null,
    superseded_by_id: null as string | null,
  };
  withImmediateTransaction(ctx.db, () => {
    requireRelationshipLiveFresh(ctx, relationship.id);
    const fresh = getRelationship(ctx.db, relationship.id) as RelationshipRow;
    if (fresh.status !== "Active" && fresh.status !== "Paused") {
      fail(409, ErrorCode.Conflict, "Terms can only change on a live relationship.", { relationshipStatus: fresh.status });
    }
    // One waiting proposal at a time: a new proposal replaces
    // the one still waiting, so the pending read always names
    // the current offer. A waiting proposal already past its
    // expiry reads expired, never replaced, so each record keeps
    // the outcome that actually happened.
    // The cap and the previous terms read the fresh row under
    // the write lock, so the card shows the terms this proposal
    // actually replaced.
    const advanceBaseUnits = termsAdvanceBaseUnits(ctx, relationship.id);
    if (advanceBaseUnits !== null) {
      requireFloatWithinAdvance(terms, advanceBaseUnits, "confirmed advance");
    }
    proposal.previous_terms_json = JSON.stringify(parseTerms(fresh));
    expireTermsProposals(ctx.db, relationship.id);
    ctx.db
      .prepare(
        "UPDATE terms_proposals SET status = 'superseded', superseded_by_id = ? WHERE relationship_id = ? AND status = 'pending'",
      )
      .run(proposal.id, relationship.id);
    ctx.db
      .prepare(
        `INSERT INTO terms_proposals (id, relationship_id, terms_json, proposed_by, supplier_confirmed,
           retailer_confirmed, status, created_at, effective_at, expires_at, declined_by, declined_at,
           previous_terms_json, superseded_by_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        proposal.id,
        proposal.relationship_id,
        proposal.terms_json,
        proposal.proposed_by,
        proposal.supplier_confirmed,
        proposal.retailer_confirmed,
        proposal.status,
        proposal.created_at,
        proposal.effective_at,
        proposal.expires_at,
        proposal.declined_by,
        proposal.declined_at,
        proposal.previous_terms_json,
        proposal.superseded_by_id,
      );
    appendAudit(ctx.db, {
      type: "terms.proposed",
      relationshipId: relationship.id,
      actorId: merchant.id,
      data: { proposalId: proposal.id, terms },
    });
  });
  return { status: 201, body: proposalView(proposal) };
}

async function confirmTerms(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  requireRelationshipLive(relationship);
  const proposal = getTermsProposal(ctx.db, ctx.params.proposalId);
  if (!proposal || proposal.relationship_id !== relationship.id) {
    fail(404, ErrorCode.NotFound, "The requested record was not found.");
  }
  const found = proposal as NonNullable<typeof proposal>;
  if (found.status === "applied") {
    return { status: 200, body: proposalView(found) };
  }
  let result = found;
  withImmediateTransaction(ctx.db, () => {
    const freshRelationship = getRelationship(ctx.db, relationship.id) as RelationshipRow;
    requireRelationshipLiveFresh(ctx, relationship.id);
    const freshProposal = getTermsProposal(ctx.db, found.id) as NonNullable<typeof proposal>;
    if (freshProposal.status === "applied") {
      result = freshProposal;
      return;
    }
    if (
      freshProposal.status === "pending" &&
      freshProposal.expires_at !== null &&
      freshProposal.expires_at <= nowIso()
    ) {
      freshProposal.status = "expired";
      ctx.db
        .prepare("UPDATE terms_proposals SET status = 'expired' WHERE id = ? AND status = 'pending'")
        .run(freshProposal.id);
      appendAudit(ctx.db, {
        type: "terms.expired",
        relationshipId: relationship.id,
        actorId: merchant.id,
        priorState: "pending",
        newState: "expired",
        data: { proposalId: freshProposal.id },
      });
    }
    if (freshProposal.status !== "pending") {
      const messages: Record<string, string> = {
        declined: "This terms proposal was declined. The current terms stand. A fresh proposal can be made at any time.",
        expired: "This terms proposal has expired. The current terms stand. A fresh proposal can be made at any time.",
        superseded: "A newer proposal replaced this one, so it can no longer be confirmed.",
      };
      fail(409, ErrorCode.Conflict, messages[freshProposal.status] ?? "This terms proposal can no longer be confirmed.", {
        proposalId: freshProposal.id,
        proposalStatus: freshProposal.status,
      });
    }
    const callerAlreadyConfirmed =
      (freshRelationship.supplier_id === merchant.id && freshProposal.supplier_confirmed === 1) ||
      (freshRelationship.retailer_id === merchant.id && freshProposal.retailer_confirmed === 1);
    if (callerAlreadyConfirmed) {
      result = freshProposal;
      return;
    }
    // Funds to always keep is checked against the advance again
    // at the moment the new terms would take effect, so a
    // proposal made before any stock was confirmed cannot apply
    // a figure larger than the advance that followed. The
    // proposal stays waiting: it can be declined or replaced.
    const advanceBaseUnits = termsAdvanceBaseUnits(ctx, relationship.id);
    if (advanceBaseUnits !== null) {
      requireFloatWithinAdvance(
        JSON.parse(freshProposal.terms_json) as Terms,
        advanceBaseUnits,
        "confirmed advance",
      );
    }
    if (freshRelationship.supplier_id === merchant.id) freshProposal.supplier_confirmed = 1;
    if (freshRelationship.retailer_id === merchant.id) freshProposal.retailer_confirmed = 1;
    const applied = freshProposal.supplier_confirmed === 1 && freshProposal.retailer_confirmed === 1;
    const current = freshProposal;
    const currentRelationship = freshRelationship;
    if (applied) {
      current.status = "applied";
      current.effective_at = nowIso();
      currentRelationship.terms_json = current.terms_json;
      currentRelationship.terms_version += 1;
      currentRelationship.version += 1;
      updateRelationship(ctx.db, currentRelationship);
      appendAudit(ctx.db, {
        type: "terms.applied",
        relationshipId: currentRelationship.id,
        actorId: merchant.id,
        data: { proposalId: current.id, terms: JSON.parse(current.terms_json), termsVersion: currentRelationship.terms_version },
      });
    } else {
      appendAudit(ctx.db, {
        type: "terms.confirmed",
        relationshipId: currentRelationship.id,
        actorId: merchant.id,
        data: { proposalId: current.id },
      });
    }
    ctx.db
      .prepare(
        "UPDATE terms_proposals SET supplier_confirmed = ?, retailer_confirmed = ?, status = ?, effective_at = ? WHERE id = ?",
      )
      .run(current.supplier_confirmed, current.retailer_confirmed, current.status, current.effective_at, current.id);
    result = current;
  });
  return { status: 200, body: proposalView(result) };
}

// The side that did not propose answers a waiting proposal by
// declining it. The current terms stand, sales keep using them,
// and a fresh proposal can be made at any time. Declining again
// answers the same record, so a retried answer never fails.
async function declineTerms(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  requireRelationshipLive(relationship);
  const proposal = getTermsProposal(ctx.db, ctx.params.proposalId);
  if (!proposal || proposal.relationship_id !== relationship.id) {
    fail(404, ErrorCode.NotFound, "The requested record was not found.");
  }
  const found = proposal as NonNullable<typeof proposal>;
  let result = found;
  withImmediateTransaction(ctx.db, () => {
    requireRelationshipLiveFresh(ctx, relationship.id);
    const freshProposal = getTermsProposal(ctx.db, found.id) as NonNullable<typeof proposal>;
    if (freshProposal.status === "declined" && freshProposal.declined_by === merchant.id) {
      result = freshProposal;
      return;
    }
    if (
      freshProposal.status === "pending" &&
      freshProposal.expires_at !== null &&
      freshProposal.expires_at <= nowIso()
    ) {
      freshProposal.status = "expired";
      ctx.db
        .prepare("UPDATE terms_proposals SET status = 'expired' WHERE id = ? AND status = 'pending'")
        .run(freshProposal.id);
      appendAudit(ctx.db, {
        type: "terms.expired",
        relationshipId: relationship.id,
        actorId: merchant.id,
        priorState: "pending",
        newState: "expired",
        data: { proposalId: freshProposal.id },
      });
    }
    if (freshProposal.status !== "pending") {
      const messages: Record<string, string> = {
        applied: "These terms were already confirmed by both sides and now apply.",
        declined: "This terms proposal was already declined. The current terms stand.",
        expired: "This terms proposal has expired. The current terms stand. A fresh proposal can be made at any time.",
        superseded: "A newer proposal replaced this one, so it can no longer be answered.",
      };
      fail(409, ErrorCode.Conflict, messages[freshProposal.status] ?? "This terms proposal can no longer be answered.", {
        proposalId: freshProposal.id,
        proposalStatus: freshProposal.status,
      });
    }
    const callerAlreadyConfirmed =
      (relationship.supplier_id === merchant.id && freshProposal.supplier_confirmed === 1) ||
      (relationship.retailer_id === merchant.id && freshProposal.retailer_confirmed === 1);
    if (callerAlreadyConfirmed) {
      fail(
        409,
        ErrorCode.Conflict,
        "You proposed these terms, so the other side answers them. Propose different terms to replace this proposal.",
        { proposalId: freshProposal.id, proposalStatus: freshProposal.status },
      );
    }
    freshProposal.status = "declined";
    freshProposal.declined_by = merchant.id;
    freshProposal.declined_at = nowIso();
    ctx.db
      .prepare("UPDATE terms_proposals SET status = ?, declined_by = ?, declined_at = ? WHERE id = ?")
      .run(freshProposal.status, freshProposal.declined_by, freshProposal.declined_at, freshProposal.id);
    appendAudit(ctx.db, {
      type: "terms.declined",
      relationshipId: relationship.id,
      actorId: merchant.id,
      priorState: "pending",
      newState: "declined",
      data: { proposalId: freshProposal.id },
    });
    result = freshProposal;
  });
  return { status: 200, body: proposalView(result) };
}

async function pauseRelationship(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  if (!canTransitionRelationship(relationship.status as never, "Paused")) {
    transitionConflict(relationship.status, "Paused");
  }
  let updated = relationship;
  withImmediateTransaction(ctx.db, () => {
    const fresh = getRelationship(ctx.db, relationship.id) as RelationshipRow;
    if (!canTransitionRelationship(fresh.status as never, "Paused")) {
      transitionConflict(fresh.status, "Paused");
    }
    const prior = fresh.status;
    fresh.status = "Paused";
    fresh.version += 1;
    updateRelationship(ctx.db, fresh);
    appendAudit(ctx.db, {
      type: "relationship.paused",
      relationshipId: fresh.id,
      actorId: merchant.id,
      priorState: prior,
      newState: "Paused",
      data: {},
    });
    updated = fresh;
  });
  return { status: 200, body: relationshipView(ctx.db, updated) };
}

async function resumeRelationship(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  if (!canTransitionRelationship(relationship.status as never, "Active")) {
    transitionConflict(relationship.status, "Active");
  }
  let updated = relationship;
  withImmediateTransaction(ctx.db, () => {
    const fresh = getRelationship(ctx.db, relationship.id) as RelationshipRow;
    if (!canTransitionRelationship(fresh.status as never, "Active")) {
      transitionConflict(fresh.status, "Active");
    }
    const prior = fresh.status;
    fresh.status = "Active";
    fresh.version += 1;
    updateRelationship(ctx.db, fresh);
    appendAudit(ctx.db, {
      type: "relationship.resumed",
      relationshipId: fresh.id,
      actorId: merchant.id,
      priorState: prior,
      newState: "Active",
      data: {},
    });
    updated = fresh;
  });
  return { status: 200, body: relationshipView(ctx.db, updated) };
}

async function agreeTrustTerms(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  requireRelationshipLive(relationship);
  const trustTerms = readTrustTerms(ctx.body);
  if (!trustTerms) {
    fail(400, ErrorCode.ValidationError, "All three stock terms must be agreed.", { field: "trustTerms" });
  }
  const agreed = trustTerms as NonNullable<typeof trustTerms>;
  let updated = relationship;
  withImmediateTransaction(ctx.db, () => {
    requireRelationshipLiveFresh(ctx, relationship.id);
    const fresh = getRelationship(ctx.db, relationship.id) as RelationshipRow;
    const trust = ensureRelationshipTrust(ctx.db, fresh.id);
    if (fresh.supplier_id === merchant.id) trust.supplier_agreed_at = trust.supplier_agreed_at ?? nowIso();
    if (fresh.retailer_id === merchant.id) trust.retailer_agreed_at = trust.retailer_agreed_at ?? nowIso();
    trust.warning_days = agreed.warningDays;
    updateRelationshipTrust(ctx.db, trust);
    appendAudit(ctx.db, {
      type: "relationship.trust_terms_agreed",
      relationshipId: fresh.id,
      actorId: merchant.id,
      data: { role: merchantRoleIn(fresh, merchant.id), warningDays: agreed.warningDays },
    });
    updated = fresh;
  });
  return { status: 200, body: relationshipView(ctx.db, updated) };
}

async function pauseAdvances(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationship = loadRelationship(ctx, ctx.params.id);
  requireRelationshipRole(ctx, relationship, "supplier");
  requireRelationshipLive(relationship);
  const reason = readOptionalString(ctx.body, "reason")?.trim().slice(0, 240) || null;
  let updated = relationship;
  withImmediateTransaction(ctx.db, () => {
    requireRelationshipLiveFresh(ctx, relationship.id);
    const fresh = getRelationship(ctx.db, relationship.id) as RelationshipRow;
    const trust = ensureRelationshipTrust(ctx.db, fresh.id);
    trust.advance_paused_at = trust.advance_paused_at ?? nowIso();
    trust.advance_pause_reason = reason;
    trust.resume_requested_at = null;
    updateRelationshipTrust(ctx.db, trust);
    appendAudit(ctx.db, {
      type: "relationship.advances_paused",
      relationshipId: fresh.id,
      actorId: merchant.id,
      data: { reason },
    });
    updated = fresh;
  });
  return { status: 200, body: relationshipView(ctx.db, updated) };
}

async function resumeAdvances(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationship = loadRelationship(ctx, ctx.params.id);
  requireRelationshipRole(ctx, relationship, "supplier");
  requireRelationshipLive(relationship);
  let updated = relationship;
  withImmediateTransaction(ctx.db, () => {
    requireRelationshipLiveFresh(ctx, relationship.id);
    const fresh = getRelationship(ctx.db, relationship.id) as RelationshipRow;
    const trust = ensureRelationshipTrust(ctx.db, fresh.id);
    trust.advance_paused_at = null;
    trust.advance_pause_reason = null;
    trust.resume_requested_at = null;
    updateRelationshipTrust(ctx.db, trust);
    appendAudit(ctx.db, {
      type: "relationship.advances_resumed",
      relationshipId: fresh.id,
      actorId: merchant.id,
      data: {},
    });
    updated = fresh;
  });
  return { status: 200, body: relationshipView(ctx.db, updated) };
}

async function requestAdvanceResume(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationship = loadRelationship(ctx, ctx.params.id);
  requireRelationshipRole(ctx, relationship, "retailer");
  requireRelationshipLive(relationship);
  let updated = relationship;
  withImmediateTransaction(ctx.db, () => {
    requireRelationshipLiveFresh(ctx, relationship.id);
    const fresh = getRelationship(ctx.db, relationship.id) as RelationshipRow;
    const trust = ensureRelationshipTrust(ctx.db, fresh.id);
    if (!trust.advance_paused_at) {
      fail(409, ErrorCode.Conflict, "Stock advances are not paused.", {});
    }
    trust.resume_requested_at = nowIso();
    updateRelationshipTrust(ctx.db, trust);
    appendAudit(ctx.db, {
      type: "relationship.advance_resume_requested",
      relationshipId: fresh.id,
      actorId: merchant.id,
      data: {},
    });
    updated = fresh;
  });
  return { status: 200, body: relationshipView(ctx.db, updated) };
}

// Closing ends a relationship for good. Either party may close,
// and closing never strands work in flight: it refuses while an
// obligation is unsettled (Due, Pending, or Disputed), an advance
// is unconfirmed or disputed, or a sale is still open. The
// refusal names the open counts, so the app can point at what
// still needs settling. A waiting terms proposal does not block
// the close: closing supersedes it in the same transaction, so
// a proposal neither party confirms can never deadlock the end
// of a relationship. The guard counts, the supersede, and the
// state change land in one immediate transaction, so nothing
// opens between the check and the close. A closed relationship
// takes no new sales, advances, or terms; its records stay
// readable by both parties.
async function closeRelationship(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  if (!canTransitionRelationship(relationship.status as never, "Closed")) {
    transitionConflict(relationship.status, "Closed");
  }
  let updated = relationship;
  withImmediateTransaction(ctx.db, () => {
    const fresh = getRelationship(ctx.db, relationship.id) as RelationshipRow;
    if (!canTransitionRelationship(fresh.status as never, "Closed")) {
      transitionConflict(fresh.status, "Closed");
    }
    const prior = fresh.status;
    const count = (sql: string): number =>
      (ctx.db.prepare(sql).get(relationship.id) as { n: number }).n;
    const openObligations = count(
      "SELECT COUNT(*) AS n FROM obligations WHERE relationship_id = ? AND state IN ('Due', 'Pending', 'Disputed')",
    );
    const openAdvances = count(
      "SELECT COUNT(*) AS n FROM advances WHERE relationship_id = ? AND status IN ('Recorded', 'Disputed')",
    );
    const openSales = count(
      "SELECT COUNT(*) AS n FROM sales WHERE relationship_id = ? AND status IN ('AwaitingPayment', 'Expired')",
    );
    const openHolds = count(
      "SELECT COUNT(*) AS n FROM hold_invoices WHERE relationship_id = ? AND status IN ('funding','held','releasing','dispute','cancelling')",
    );
    if (openObligations > 0 || openAdvances > 0 || openSales > 0 || openHolds > 0) {
      fail(409, ErrorCode.Conflict, "This relationship still has open records to settle.", {
        openObligations,
        openAdvances,
        openSales,
        openHolds,
      });
    }
    expireTermsProposals(ctx.db, relationship.id);
    const superseded = ctx.db
      .prepare("SELECT id FROM terms_proposals WHERE relationship_id = ? AND status = 'pending'")
      .all(relationship.id) as unknown as Array<{ id: string }>;
    ctx.db
      .prepare("UPDATE terms_proposals SET status = 'superseded' WHERE relationship_id = ? AND status = 'pending'")
      .run(relationship.id);
    fresh.status = "Closed";
    fresh.version += 1;
    updateRelationship(ctx.db, fresh);
    appendAudit(ctx.db, {
      type: "relationship.closed",
      relationshipId: fresh.id,
      actorId: merchant.id,
      priorState: prior,
      newState: "Closed",
      data: {
        closedByRole: merchantRoleIn(fresh, merchant.id),
        supersededTermsProposalIds: superseded.map((row) => row.id),
      },
    });
    updated = fresh;
  });
  return { status: 200, body: relationshipView(ctx.db, updated) };
}

async function createAdvance(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationshipId = readString(ctx.body, "relationshipId");
  const relationship = loadRelationship(ctx, relationshipId);
  requireRelationshipRole(ctx, relationship, "supplier");
  if (merchant.account_role === "shop") {
    fail(403, ErrorCode.Forbidden, "Only a supplier account can record a stock advance. This account is registered as a shop.", {
      requiredAccountRole: "supplier",
      accountRole: "shop",
    });
  }
  if (relationship.status !== "Active") {
    fail(409, ErrorCode.Conflict, "Advances need an active relationship.", { relationshipStatus: relationship.status });
  }
  if (getRelationshipTrust(ctx.db, relationship.id)?.advance_paused_at) {
    fail(409, ErrorCode.Conflict, "The supplier paused the next stock advance. Till sales still split.", {
      advancePaused: true,
    });
  }
  const description = readString(ctx.body, "description");
  const amount = readAmount(ctx.body);
  const asset = readAsset(ctx.body);
  requireRelationshipAsset(ctx, relationship.id, asset, "Advance");
  const dueAtInput = readOptionalString(ctx.body, "dueAt");
  if (dueAtInput !== undefined && !isIsoTimestamp(dueAtInput)) {
    fail(400, ErrorCode.ValidationError, "The dueAt field must be an ISO timestamp.", { field: "dueAt" });
  }
  const advance: AdvanceRow = {
    id: newId("adv_"),
    relationship_id: relationship.id,
    description,
    amount_base_units: amount,
    asset_json: JSON.stringify(asset),
    status: "Recorded",
    due_at: dueAtInput ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    created_at: nowIso(),
    confirmed_at: null,
    dispute_reason: null,
  };
  withImmediateTransaction(ctx.db, () => {
    requireRelationshipActiveFresh(ctx, relationship.id);
    ctx.db
      .prepare(
        `INSERT INTO advances (id, relationship_id, description, amount_base_units, asset_json, status, due_at, created_at, confirmed_at, dispute_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        advance.id,
        advance.relationship_id,
        advance.description,
        advance.amount_base_units,
        advance.asset_json,
        advance.status,
        advance.due_at,
        advance.created_at,
        advance.confirmed_at,
        advance.dispute_reason,
      );
    appendAudit(ctx.db, {
      type: "advance.recorded",
      relationshipId: relationship.id,
      actorId: merchant.id,
      newState: "Recorded",
      data: { advanceId: advance.id, amount, asset },
    });
  });
  return { status: 201, body: advanceView(advance) };
}

function loadAdvanceRetailer(ctx: Context, id: string): { advance: AdvanceRow; relationship: RelationshipRow } {
  caller(ctx);
  const advance = getAdvance(ctx.db, id);
  if (!advance) fail(404, ErrorCode.NotFound, "The requested record was not found.");
  const found = advance as AdvanceRow;
  const relationship = loadRelationship(ctx, found.relationship_id);
  requireRelationshipRole(ctx, relationship, "retailer");
  requireRelationshipLive(relationship);
  return { advance: found, relationship };
}

function updateAdvance(db: Db, advance: AdvanceRow): void {
  db.prepare("UPDATE advances SET status = ?, confirmed_at = ?, dispute_reason = ? WHERE id = ?").run(
    advance.status,
    advance.confirmed_at,
    advance.dispute_reason,
    advance.id,
  );
}

// The first confirmation stamps the confirmation time and the advance
// enters the confirmed pool. Confirming again after a dispute keeps
// the original confirmation time, so the pool membership and the
// dispute window never reset.
async function confirmAdvance(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const { advance, relationship } = loadAdvanceRetailer(ctx, ctx.params.id);
  if (!canTransitionAdvance(advance.status as never, "Confirmed")) {
    transitionConflict(advance.status, "Confirmed");
  }
  let updated = advance;
  withImmediateTransaction(ctx.db, () => {
    requireRelationshipLiveFresh(ctx, relationship.id);
    const fresh = getAdvance(ctx.db, advance.id) as AdvanceRow;
    if (!canTransitionAdvance(fresh.status as never, "Confirmed")) {
      transitionConflict(fresh.status, "Confirmed");
    }
    const prior = fresh.status;
    const firstConfirmation = fresh.confirmed_at === null;
    fresh.status = "Confirmed";
    if (firstConfirmation) fresh.confirmed_at = nowIso();
    updateAdvance(ctx.db, fresh);
    appendAudit(ctx.db, {
      type: firstConfirmation ? "advance.confirmed" : "advance.reconfirmed",
      relationshipId: relationship.id,
      actorId: merchant.id,
      priorState: prior,
      newState: "Confirmed",
      data: { advanceId: fresh.id, amount: fresh.amount_base_units, confirmedAt: fresh.confirmed_at },
    });
    updated = fresh;
  });
  return { status: 200, body: advanceView(updated) };
}

// A recorded advance can be disputed at any time. A confirmed
// advance can be disputed only inside the dispute window the terms
// set, counted from its confirmation time. A dispute never removes
// a confirmed advance from the pool while the dispute is reviewed.
// The retailer states a reason; the record keeps the latest reason
// so both parties read the same words.
async function disputeAdvance(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const { advance, relationship } = loadAdvanceRetailer(ctx, ctx.params.id);
  const reason = readString(ctx.body, "reason").trim();
  if (!canTransitionAdvance(advance.status as never, "Disputed")) {
    transitionConflict(advance.status, "Disputed");
  }
  if (advance.status === "Confirmed") {
    const terms = parseTerms(relationship);
    const withinWindow =
      advance.confirmed_at !== null && isDisputeWithinWindow(advance.confirmed_at, terms.disputeWindowHours, new Date());
    if (!withinWindow) {
      fail(409, ErrorCode.Conflict, "The dispute window for this advance has closed.", {
        disputeWindowHours: terms.disputeWindowHours,
        confirmedAt: advance.confirmed_at,
      });
    }
  }
  let updated = advance;
  withImmediateTransaction(ctx.db, () => {
    requireRelationshipLiveFresh(ctx, relationship.id);
    const fresh = getAdvance(ctx.db, advance.id) as AdvanceRow;
    if (!canTransitionAdvance(fresh.status as never, "Disputed")) {
      transitionConflict(fresh.status, "Disputed");
    }
    if (fresh.status === "Confirmed") {
      const terms = parseTerms(getRelationship(ctx.db, relationship.id) as RelationshipRow);
      const withinWindow =
        fresh.confirmed_at !== null && isDisputeWithinWindow(fresh.confirmed_at, terms.disputeWindowHours, new Date());
      if (!withinWindow) {
        fail(409, ErrorCode.Conflict, "The dispute window for this advance has closed.", {
          disputeWindowHours: terms.disputeWindowHours,
          confirmedAt: fresh.confirmed_at,
        });
      }
    }
    const prior = fresh.status;
    fresh.status = "Disputed";
    fresh.dispute_reason = reason;
    updateAdvance(ctx.db, fresh);
    appendAudit(ctx.db, {
      type: "advance.disputed",
      relationshipId: relationship.id,
      actorId: merchant.id,
      priorState: prior,
      newState: "Disputed",
      data: { advanceId: fresh.id, amount: fresh.amount_base_units, confirmedAt: fresh.confirmed_at, reason },
    });
    updated = fresh;
  });
  return { status: 200, body: advanceView(updated) };
}

async function listAdvances(ctx: Context): Promise<HandlerResult> {
  const relationshipId = ctx.query.get("relationshipId");
  if (!relationshipId) {
    fail(400, ErrorCode.ValidationError, "The relationshipId query field is required.", { field: "relationshipId" });
  }
  loadRelationshipParty(ctx, relationshipId);
  const page = parsePagination(ctx.query);
  const clause = cursorClause(page);
  const rows = ctx.db
    .prepare(`SELECT * FROM advances WHERE relationship_id = ?${clause.sql} ORDER BY created_at, id LIMIT ?`)
    .all(relationshipId, ...clause.params, page.limit + 1) as unknown as AdvanceRow[];
  return pageResult(rows, page.limit, advanceView);
}

async function qrPayloadFor(ctx: Context, sale: SaleRow): Promise<QrPayload | null> {
  if (sale.payment_method !== "fiber" || sale.status !== "AwaitingPayment" || !sale.invoice) return null;
  let chainHash = "";
  try {
    chainHash = await ctx.readChainHash();
  } catch {
    chainHash = "";
  }
  if (!chainHash) return null;
  return {
    v: 1,
    chainHash,
    tillId: sale.till_id,
    saleId: sale.id,
    amountBaseUnits: sale.amount_base_units,
    asset: JSON.parse(sale.asset_json) as Asset,
    invoice: sale.invoice,
  };
}

// Cancels an invoice whose sale write was refused after the
// node issued it, so no live invoice stays untracked. The
// invoice also carries a short expiry as the backstop, and
// the reconciler keeps cancelling from the durable attempt
// record until the node reads it cancelled or expired.
async function cancelOrphanInvoice(ctx: Context, paymentHash: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await ctx.merchantClient.cancelInvoice(paymentHash);
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  console.error("Orphan invoice cancellation failed; the reconciler keeps cancelling from the attempt record.");
  return false;
}

// Records an invoice the node issued for a sale that could not
// take it, then cancels it. The attempt row lands first, so
// the hash is durably tracked even if cancellation fails here:
// the reconciler reads the attempt, retries the cancellation,
// and records the outcome if the invoice is ever paid. The
// invoice string itself never leaves the service on this
// path, so no customer ever holds a payable copy of it.
async function settleOrphanInvoice(ctx: Context, saleId: string, paymentHash: string): Promise<void> {
  withImmediateTransaction(ctx.db, () => {
    if (!getPaymentAttemptByHash(ctx.db, paymentHash)) {
      insertPaymentAttempt(ctx.db, {
        id: newId("pay_"),
        sale_id: saleId,
        payment_hash: paymentHash,
        payer_status: "Created",
        invoice_status: "Open",
        fee_base_units: null,
        error: "The invoice was issued for a sale that could not take it. Cancellation is pending.",
        created_at: nowIso(),
      });
    }
  });
  const cancelled = await cancelOrphanInvoice(ctx, paymentHash);
  if (!cancelled) return;
  withImmediateTransaction(ctx.db, () => {
    const attempt = getPaymentAttemptByHash(ctx.db, paymentHash);
    if (attempt && attempt.invoice_status === "Open") {
      attempt.invoice_status = "Cancelled";
      attempt.error = null;
      updatePaymentAttempt(ctx.db, attempt);
    }
  });
}

// Cancels a reserved sale whose invoice could not attach.
function cancelReservedSale(ctx: Context, sale: SaleRow, actorId: string, reason: string): void {
  try {
    withImmediateTransaction(ctx.db, () => {
      const fresh = getSale(ctx.db, sale.id) as SaleRow;
      if (fresh.status !== "AwaitingPayment") return;
      fresh.status = "Cancelled";
      fresh.version += 1;
      updateSaleRow(ctx.db, fresh);
      // A reserved sale blocks closing, so the relationship is
      // live here in every reachable state; the guard keeps a
      // closed relationship free of further writes regardless.
      const rel = getRelationship(ctx.db, fresh.relationship_id);
      if (rel && rel.status !== "Closed") {
        appendAudit(ctx.db, {
          type: "sale.cancelled",
          saleId: fresh.id,
          relationshipId: fresh.relationship_id,
          actorId,
          priorState: "AwaitingPayment",
          newState: "Cancelled",
          data: { reason },
        });
      }
    });
  } catch {
    console.error("Reserved sale cancellation failed.");
  }
}

async function createSale(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const tillId = readString(ctx.body, "tillId");
  const relationshipId = readString(ctx.body, "relationshipId");
  const till = getTill(ctx.db, tillId);
  if (!till) fail(404, ErrorCode.NotFound, "The requested record was not found.");
  if ((till as NonNullable<typeof till>).merchant_id !== merchant.id) ownerRejection(ctx);
  const relationship = loadRelationship(ctx, relationshipId);
  requireRelationshipRole(ctx, relationship, "retailer");
  if (relationship.status !== "Active") {
    fail(409, ErrorCode.Conflict, "Sales need an active relationship.", { relationshipStatus: relationship.status });
  }
  const amount = readAmount(ctx.body);
  const asset = readAsset(ctx.body);
  requireRelationshipAsset(ctx, relationship.id, asset, "Sale");
  const description = readOptionalString(ctx.body, "description");
  const paymentMethod = readString(ctx.body, "paymentMethod");
  if (paymentMethod !== "fiber" && paymentMethod !== "cash") {
    fail(400, ErrorCode.ValidationError, "The paymentMethod field must be fiber or cash.", { field: "paymentMethod" });
  }
  // A customer pay link rides on the sale only when the shop
  // asks for one. The link binds the backend invoice for
  // exactly 60 minutes, so the sale must be a Fiber sale in
  // RVD; anything else is refused plainly before a sale or an
  // invoice exists.
  const payLink = ctx.body.payLink === undefined ? false : ctx.body.payLink;
  if (typeof payLink !== "boolean") {
    fail(400, ErrorCode.ValidationError, "The payLink field must be true or false.", { field: "payLink" });
  }
  if (payLink && paymentMethod !== "fiber") {
    fail(400, ErrorCode.ValidationError, "A customer pay link needs a Fiber sale. Cash sales carry no link.", {
      field: "payLink",
      reason: "pay_link_needs_fiber",
    });
  }
  if (payLink && !isPayLinkAsset(asset)) {
    fail(400, ErrorCode.ValidationError, "A customer pay link is paid in RVD. This sale asset cannot carry one.", {
      field: "payLink",
      reason: "pay_link_needs_rvd",
    });
  }
  const { sale, qrPayload, payLinkToken } = await createFiberSaleCore(ctx, {
    merchant,
    tillId,
    relationship,
    amount,
    asset,
    description: description ?? null,
    paymentMethod,
    payLink: payLink as boolean,
  });
  const body = retailerSaleView(ctx.db, sale, qrPayload, payLinkToken);
  return {
    status: 201,
    ...(payLinkToken
      ? {
          headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
          replayBody: retailerSaleView(ctx.db, sale, qrPayload),
        }
      : {}),
    body,
  };
}

// Creates one sale and, for a Fiber sale, its invoice. The
// shop sale endpoint and the trial demo till both land here,
// so a demo sale is a real sale on the same records, with the
// same invoice, obligation, and settlement path as a shop
// sale. The caller has already checked the till, the
// relationship role, and the asset.
async function createFiberSaleCore(
  ctx: Context,
  input: {
    merchant: MerchantRow;
    tillId: string;
    relationship: RelationshipRow;
    amount: string;
    asset: Asset;
    description: string | null;
    paymentMethod: string;
    payLink?: boolean;
  },
): Promise<{ sale: SaleRow; qrPayload: QrPayload | null; payLinkToken?: string }> {
  const { merchant, tillId, relationship, amount, asset, description, paymentMethod } = input;
  const withPayLink = input.payLink === true;
  // A link sale invoice carries exactly the 60-minute link
  // window, whatever the general invoice window is set to, so
  // the link and its one bound invoice die together.
  const invoiceExpirySeconds = withPayLink ? 3600 : ctx.config.invoiceExpirySeconds;
  const sale: SaleRow = {
    id: newId("sale_"),
    till_id: tillId,
    relationship_id: relationship.id,
    amount_base_units: amount,
    asset_json: JSON.stringify(asset),
    description: description ?? null,
    status: "AwaitingPayment",
    payment_method: paymentMethod,
    receiving: "backend",
    invoice: null,
    payment_hash: null,
    invoice_expires_at: null,
    version: 1,
    created_at: nowIso(),
    paid_at: null,
  };
  // The sale row lands first, under the write lock with the
  // relationship revalidated, so an invoice is only ever
  // created for a tracked sale. The invoice then attaches in a
  // second transaction; if that attach is refused (the
  // relationship closed or the sale moved meanwhile), the
  // invoice is cancelled on the node and the reserved sale is
  // cancelled with it, leaving no live untracked invoice.
  withImmediateTransaction(ctx.db, () => {
    requireRelationshipActiveFresh(ctx, relationship.id);
    ctx.db
      .prepare(
        `INSERT INTO sales (id, till_id, relationship_id, amount_base_units, asset_json, description, status,
           payment_method, receiving, invoice, payment_hash, invoice_expires_at, version, created_at, paid_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sale.id,
        sale.till_id,
        sale.relationship_id,
        sale.amount_base_units,
        sale.asset_json,
        sale.description,
        sale.status,
        sale.payment_method,
        sale.receiving,
        sale.invoice,
        sale.payment_hash,
        sale.invoice_expires_at,
        sale.version,
        sale.created_at,
        sale.paid_at,
      );
    // The creation event lands with the sale row itself, so the
    // audit trail can never show a cancellation without a
    // creation, or a creation after the relationship closed.
    appendAudit(ctx.db, {
      type: "sale.created",
      saleId: sale.id,
      relationshipId: relationship.id,
      actorId: merchant.id,
      newState: "AwaitingPayment",
      data: { amount, paymentMethod },
    });
  });
  let chainHash = "";
  let payLinkToken: string | undefined;
  if (paymentMethod === "fiber") {
    let created: { invoice: string; paymentHash: string };
    try {
      chainHash = await ctx.readChainHash();
      if (!chainHash) throw new Error("chain hash unavailable");
      created = await ctx.merchantClient.newInvoice(amount, asset.udtTypeScript, invoiceExpirySeconds);
      if (!created.invoice || !created.paymentHash) throw new Error("invoice incomplete");
    } catch {
      cancelReservedSale(ctx, sale, merchant.id, "The Fiber node could not create an invoice.");
      fail(503, ErrorCode.InternalError, "The Fiber node could not create an invoice. Try again.");
    }
    try {
      withImmediateTransaction(ctx.db, () => {
        requireRelationshipActiveFresh(ctx, relationship.id);
        const fresh = getSale(ctx.db, sale.id) as SaleRow;
        if (fresh.status !== "AwaitingPayment" || fresh.invoice !== null) {
          fail(409, ErrorCode.Conflict, "This sale can no longer take an invoice.", { saleStatus: fresh.status });
        }
        fresh.invoice = created.invoice;
        fresh.payment_hash = created.paymentHash;
        fresh.invoice_expires_at = new Date(Date.now() + invoiceExpirySeconds * 1000).toISOString();
        fresh.version += 1;
        updateSaleRow(ctx.db, fresh);
        insertPaymentAttempt(ctx.db, {
          id: newId("pay_"),
          sale_id: fresh.id,
          payment_hash: created.paymentHash,
          payer_status: "Created",
          invoice_status: "Open",
          fee_base_units: null,
          error: null,
          created_at: nowIso(),
        });
        if (withPayLink) {
          // The link lands in the same transaction as the
          // invoice it binds, so no live invoice exists without
          // its link and no link points at an invoice the sale
          // does not hold.
          payLinkToken = mintPayLink(ctx.db, {
            sale: fresh,
            invoicePaymentHash: created.paymentHash,
            expiresAt: fresh.invoice_expires_at,
            actorId: merchant.id,
          }).token;
        }
        Object.assign(sale, fresh);
      });
    } catch (error) {
      await settleOrphanInvoice(ctx, sale.id, created.paymentHash);
      cancelReservedSale(ctx, sale, merchant.id, "The sale could not take the invoice it reserved.");
      throw error;
    }
  }
  const qrPayload: QrPayload | null =
    paymentMethod === "fiber" && sale.invoice
      ? {
          v: 1,
          chainHash,
          tillId: sale.till_id,
          saleId: sale.id,
          amountBaseUnits: sale.amount_base_units,
          asset,
          invoice: sale.invoice,
        }
      : null;
  return { sale, qrPayload, ...(payLinkToken ? { payLinkToken } : {}) };
}

const SALE_STATES = ["AwaitingPayment", "Paid", "Cancelled", "Refunded", "Expired"];

// Sale history for one relationship, newest first. List items
// carry the sale state without the invoice string or QR payload;
// the parties read those on the single-sale response.
async function listSales(ctx: Context): Promise<HandlerResult> {
  const relationshipId = ctx.query.get("relationshipId");
  if (!relationshipId) {
    fail(400, ErrorCode.ValidationError, "The relationshipId query field is required.", { field: "relationshipId" });
  }
  const relationship = loadRelationshipParty(ctx, relationshipId);
  const status = ctx.query.get("status");
  if (status !== null && !SALE_STATES.includes(status)) {
    fail(400, ErrorCode.ValidationError, "The status query field is not a known sale status.", { field: "status" });
  }
  const page = parsePagination(ctx.query);
  const clause = descCursorClause(page);
  const statusClause = status ? " AND status = ?" : "";
  const params: Array<string | number> = [relationshipId];
  if (status) params.push(status);
  params.push(...clause.params, page.limit + 1);
  const rows = ctx.db
    .prepare(`SELECT * FROM sales WHERE relationship_id = ?${statusClause}${clause.sql} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(...params) as unknown as SaleRow[];
  const isRetailer = merchantRoleIn(relationship, caller(ctx).id) === "retailer";
  return pageResult(rows, page.limit, (row) =>
    isRetailer ? retailerSaleListView(ctx.db, row) : saleListView(ctx.db, row),
  );
}

async function getSaleHandler(ctx: Context): Promise<HandlerResult> {
  const loaded = loadSaleParty(ctx, ctx.params.id);
  const relationship = loaded.relationship;
  let sale = loaded.sale;
  // An open link sale reconciles against the receiving side
  // before the shop reads it, throttled inside reconcilePayLink,
  // so the shop screen shows Paid as soon as the recipient
  // confirms, even when the customer page has closed. Paid is
  // never inferred here; only the recipient read moves it.
  if (sale.status === "AwaitingPayment" && sale.payment_method === "fiber" && sale.payment_hash) {
    const link = getPayLinkBySale(ctx.db, sale.id);
    if (link) {
      await reconcilePayLink(ctx, link, false);
      sale = getSale(ctx.db, sale.id) as SaleRow;
    }
  }
  const qrPayload = await qrPayloadFor(ctx, sale);
  const isRetailer = merchantRoleIn(relationship, caller(ctx).id) === "retailer";
  return {
    status: 200,
    body: isRetailer ? retailerSaleView(ctx.db, sale, qrPayload) : saleView(ctx.db, sale, qrPayload),
  };
}

// A link a customer is holding or paying through cannot be
// rotated, cancelled under them, or reissued until the lease
// ends. The refusal names when to try again; the lease is at
// most the reservation or checking window.
function requirePayLinkNotHeld(ctx: Context, sale: SaleRow): void {
  const link = getPayLinkBySale(ctx.db, sale.id);
  if (!link) return;
  const state = payLinkState(ctx.db, link, sale);
  if (state.held) {
    fail(409, ErrorCode.Conflict, "A customer is paying this link right now. Wait a short while and try again.", {
      reason: "pay_link_in_use",
      heldUntil: state.heldUntil,
    });
  }
}

function loadSaleRetailer(ctx: Context, id: string): { sale: SaleRow; relationship: RelationshipRow } {
  const { sale, relationship } = loadSaleParty(ctx, id);
  requireRelationshipRole(ctx, relationship, "retailer");
  requireRelationshipLive(relationship);
  return { sale, relationship };
}

function updateSale(db: Db, sale: SaleRow): void {
  db.prepare("UPDATE sales SET status = ?, version = ?, paid_at = ? WHERE id = ?").run(
    sale.status,
    sale.version,
    sale.paid_at,
    sale.id,
  );
}

async function cancelSale(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const { sale, relationship } = loadSaleRetailer(ctx, ctx.params.id);
  checkVersion(ctx.body, sale.version);
  if (!canTransitionSale(sale.status as never, "Cancelled")) {
    transitionConflict(sale.status, "Cancelled");
  }
  requirePayLinkNotHeld(ctx, sale);
  let updated = sale;
  withImmediateTransaction(ctx.db, () => {
    requireRelationshipLiveFresh(ctx, relationship.id);
    const fresh = getSale(ctx.db, sale.id) as SaleRow;
    checkVersion(ctx.body, fresh.version);
    if (!canTransitionSale(fresh.status as never, "Cancelled")) {
      transitionConflict(fresh.status, "Cancelled");
    }
    requirePayLinkNotHeld(ctx, fresh);
    const prior = fresh.status;
    fresh.status = "Cancelled";
    fresh.version += 1;
    updateSale(ctx.db, fresh);
    appendAudit(ctx.db, {
      type: "sale.cancelled",
      saleId: fresh.id,
      relationshipId: relationship.id,
      actorId: merchant.id,
      priorState: prior,
      newState: "Cancelled",
      data: {},
    });
    updated = fresh;
  });
  // The cancelled sale's invoice is cancelled on the node too,
  // so it stops being payable at once instead of at its
  // expiry. The attempt record stays, and the reconciler
  // backstops the cancellation if the node refuses here.
  if (updated.payment_hash) {
    await settleOrphanInvoice(ctx, updated.id, updated.payment_hash);
  }
  return { status: 200, body: retailerSaleView(ctx.db, updated, null) };
}

// Issues a fresh invoice for a sale whose payment window closed.
// The sale returns to AwaitingPayment with a new payment attempt;
// the expired attempt stays on record.
async function reissueInvoice(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const { sale, relationship } = loadSaleRetailer(ctx, ctx.params.id);
  if (sale.payment_method !== "fiber") {
    fail(409, ErrorCode.Conflict, "This sale does not take a Fiber payment.", { paymentMethod: sale.payment_method });
  }
  checkVersion(ctx.body, sale.version);
  const windowClosed =
    sale.status === "Expired" ||
    (sale.status === "AwaitingPayment" && sale.invoice_expires_at !== null && Date.now() > Date.parse(sale.invoice_expires_at));
  if (!windowClosed) {
    fail(409, ErrorCode.Conflict, "This sale still has a live invoice.", { saleStatus: sale.status });
  }
  requirePayLinkNotHeld(ctx, sale);
  const expectedVersion = ctx.body.expectedVersion;
  const { sale: updated, payLinkToken } = await reissueInvoiceCore(ctx, {
    merchant,
    sale,
    relationship,
    expectedVersion: Number.isInteger(expectedVersion) ? (expectedVersion as number) : undefined,
  });
  const qrPayload = await qrPayloadFor(ctx, updated);
  return {
    status: 200,
    ...(payLinkToken
      ? {
          headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
          replayBody: retailerSaleView(ctx.db, updated, qrPayload),
        }
      : {}),
    body: retailerSaleView(ctx.db, updated, qrPayload, payLinkToken),
  };
}

// Issues a fresh invoice for a sale whose payment window
// closed. The shop endpoint and the trial demo till both land
// here; the caller has already checked the role and that the
// window closed, and the checks run again on fresh rows
// inside the transaction.
async function reissueInvoiceCore(
  ctx: Context,
  input: {
    merchant: MerchantRow;
    sale: SaleRow;
    relationship: RelationshipRow;
    expectedVersion?: number;
  },
): Promise<{ sale: SaleRow; payLinkToken?: string }> {
  const { merchant, sale, relationship, expectedVersion } = input;
  const asset = parseAsset(sale.asset_json);
  // A sale carrying a customer pay link reissues onto a fresh
  // 60-minute invoice and the link rotates onto it in the same
  // transaction, so the old link dies with the old invoice. A
  // sale with no link reissues exactly as before.
  const rotatePayLink = getPayLinkBySale(ctx.db, sale.id) !== undefined;
  const invoiceExpirySeconds = rotatePayLink ? 3600 : ctx.config.invoiceExpirySeconds;
  let created: { invoice: string; paymentHash: string };
  try {
    const chainHash = await ctx.readChainHash();
    if (!chainHash) throw new Error("chain hash unavailable");
    created = await ctx.merchantClient.newInvoice(sale.amount_base_units, asset.udtTypeScript, invoiceExpirySeconds);
    if (!created.invoice || !created.paymentHash) throw new Error("invoice incomplete");
  } catch {
    fail(503, ErrorCode.InternalError, "The Fiber node could not create an invoice. Try again.");
  }
  let updated = sale;
  let payLinkToken: string | undefined;
  const superseded: { hash: string | null } = { hash: null };
  try {
    withImmediateTransaction(ctx.db, () => {
    requireRelationshipLiveFresh(ctx, relationship.id);
    const fresh = getSale(ctx.db, sale.id) as SaleRow;
    if (expectedVersion !== undefined && expectedVersion !== fresh.version) {
      fail(409, ErrorCode.VersionConflict, "The record changed since it was read. Read it again and retry.", {
        currentVersion: fresh.version,
      });
    }
    if (fresh.status !== "Expired" && fresh.status !== "AwaitingPayment") {
      transitionConflict(fresh.status, "AwaitingPayment");
    }
    const stillClosed =
      fresh.status === "Expired" ||
      (fresh.status === "AwaitingPayment" && fresh.invoice_expires_at !== null && Date.now() > Date.parse(fresh.invoice_expires_at));
    if (!stillClosed) {
      fail(409, ErrorCode.Conflict, "This sale still has a live invoice.", { saleStatus: fresh.status });
    }
    requirePayLinkNotHeld(ctx, fresh);
    const prior = fresh.status;
    superseded.hash = fresh.payment_hash;
    fresh.invoice = created.invoice;
    fresh.payment_hash = created.paymentHash;
    fresh.invoice_expires_at = new Date(Date.now() + invoiceExpirySeconds * 1000).toISOString();
    fresh.status = "AwaitingPayment";
    fresh.version += 1;
    updateSaleRow(ctx.db, fresh);
    insertPaymentAttempt(ctx.db, {
      id: newId("pay_"),
      sale_id: fresh.id,
      payment_hash: created.paymentHash,
      payer_status: "Created",
      invoice_status: "Open",
      fee_base_units: null,
      error: null,
      created_at: nowIso(),
    });
    if (rotatePayLink) {
      payLinkToken = mintPayLink(ctx.db, {
        sale: fresh,
        invoicePaymentHash: created.paymentHash,
        expiresAt: fresh.invoice_expires_at,
        actorId: merchant.id,
      }).token;
    }
    appendAudit(ctx.db, {
      type: "sale.invoice_reissued",
      saleId: fresh.id,
      relationshipId: relationship.id,
      actorId: merchant.id,
      priorState: prior,
      newState: "AwaitingPayment",
      data: { paymentHash: created.paymentHash, invoiceExpiresAt: fresh.invoice_expires_at },
    });
    updated = fresh;
    });
  } catch (error) {
    await settleOrphanInvoice(ctx, sale.id, created.paymentHash);
    throw error;
  }
  // The invoice this reissue replaced may still read open on
  // the node inside the expiry skew. Cancel it at once; the
  // reconciler keeps cancelling from the attempt record
  // until the node confirms, and a payment landing on it in
  // the meantime is recorded without settling the sale.
  if (superseded.hash && superseded.hash.toLowerCase() !== created.paymentHash.toLowerCase()) {
    await settleOrphanInvoice(ctx, sale.id, superseded.hash);
  }
  return { sale: updated, ...(payLinkToken ? { payLinkToken } : {}) };
}


// Mints or rotates the customer pay link on a waiting sale
// the shop already holds, so a sale created before links
// existed can still be sent to the customer. The link binds
// the sale invoice standing now and dies with it: the window
// ends at the earlier of 60 minutes and the invoice expiry.
// Rotating replaces the token at once and the old link stops
// working. The token is shown once, in this answer, and the
// answer is never stored for replay.
async function mintSalePayLink(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const { sale } = loadSaleRetailer(ctx, ctx.params.id);
  const refuse = (message: string, reason: string): never =>
    fail(409, ErrorCode.Conflict, message, { reason, saleStatus: sale.status });
  if (sale.payment_method !== "fiber" || sale.receiving !== "backend") {
    refuse("Only a sale received on the Rovlo shop invoice can carry a customer pay link.", "pay_link_needs_backend_invoice");
  }
  if (sale.status !== "AwaitingPayment") {
    refuse("Only a sale still waiting for payment can carry a customer pay link.", "pay_link_sale_not_waiting");
  }
  if (!sale.invoice || !sale.payment_hash) {
    refuse("This sale has no live invoice yet. Wait a moment and try again.", "pay_link_no_invoice");
  }
  if (!isPayLinkAsset(parseAsset(sale.asset_json))) {
    refuse("A customer pay link is paid in RVD. This sale asset cannot carry one.", "pay_link_needs_rvd");
  }
  const invoiceExpiresAt = sale.invoice_expires_at ? Date.parse(sale.invoice_expires_at) : Number.NaN;
  if (!Number.isFinite(invoiceExpiresAt) || invoiceExpiresAt <= Date.now()) {
    refuse("This sale invoice has expired. Issue a fresh invoice first, then mint the link.", "pay_link_invoice_expired");
  }
  requirePayLinkNotHeld(ctx, sale);
  let token = "";
  let updated = sale;
  withImmediateTransaction(ctx.db, () => {
    const fresh = getSale(ctx.db, sale.id) as SaleRow;
    if (
      fresh.status !== "AwaitingPayment" ||
      fresh.receiving !== "backend" ||
      !fresh.invoice ||
      !fresh.payment_hash ||
      fresh.payment_hash.toLowerCase() !== (sale.payment_hash as string).toLowerCase()
    ) {
      fail(409, ErrorCode.Conflict, "This sale changed while the link was being made. Read it again and retry.", {
        reason: "pay_link_sale_changed",
        saleStatus: fresh.status,
      });
    }
    requirePayLinkNotHeld(ctx, fresh);
    const expiresAt = new Date(Math.min(Date.now() + 3600_000, invoiceExpiresAt)).toISOString();
    token = mintPayLink(ctx.db, {
      sale: fresh,
      invoicePaymentHash: fresh.payment_hash as string,
      expiresAt,
      actorId: merchant.id,
    }).token;
    updated = fresh;
  });
  return {
    status: 200,
    headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
    body: retailerSaleView(ctx.db, updated, await qrPayloadFor(ctx, updated), token),
  };
}

// The public pay link routes. The token in the path is the
// only credential; an unknown token answers the same plain
// not found as a record that does not exist, so link tokens
// cannot be probed apart from any other missing record.
// Every answer carries no-store, because a link state is
// live money state and no shared cache may hold it.

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" } as const;

function payLinkNotFound(): never {
  fail(404, ErrorCode.NotFound, "This payment link was not found.", {}, { ...NO_STORE });
}

function loadPayLink(ctx: Context): { link: PayLinkRow; sale: SaleRow } {
  const token = ctx.params.token ?? "";
  if (!/^rvp_[A-Za-z0-9_-]{32,}$/.test(token)) payLinkNotFound();
  const link = getPayLinkByTokenHash(ctx.db, payLinkTokenHash(token));
  if (!link) payLinkNotFound();
  const sale = getSale(ctx.db, (link as PayLinkRow).sale_id);
  if (!sale) payLinkNotFound();
  return { link: link as PayLinkRow, sale: sale as SaleRow };
}

// Recipient-side reconciliation for one link, throttled on
// plain reads so a polling page cannot lean on the node, and
// forced when a payment is reported or a lease is asked for.
// A node failure leaves the last state standing; paid is
// never inferred here.
async function reconcilePayLink(
  ctx: Context,
  link: PayLinkRow,
  force: boolean,
): Promise<PayLinkReconcileOutcome | null> {
  if (!force && link.last_reconciled_at && Date.now() - Date.parse(link.last_reconciled_at) < 400) {
    return null;
  }
  return ctx.reconciler.reconcileSaleInvoice(link.sale_id, link.invoice_payment_hash);
}

function payLinkResult(
  ctx: Context,
  link: PayLinkRow,
  sale: SaleRow,
  includeInvoice = false,
  reconcileOutcome: PayLinkReconcileOutcome | null = null,
): HandlerResult {
  const freshLink = getPayLinkBySale(ctx.db, sale.id) as PayLinkRow;
  const freshSale = getSale(ctx.db, sale.id) as SaleRow;
  const body: PayLinkView = customerPayLinkView(ctx.db, freshLink, freshSale, {
    includeInvoice,
    reconcileOutcome,
  });
  if (validatePayLinkView(body).length > 0) {
    fail(503, ErrorCode.InternalError, "This payment link is not available right now.", {}, { ...NO_STORE });
  }
  return { status: 200, headers: { ...NO_STORE }, body };
}

// Marks the link opened the first time the customer reads or
// holds it while it can still be paid. A closed link never
// gains an opened stamp from a late read.
function markPayLinkOpened(ctx: Context, link: PayLinkRow, sale: SaleRow): void {
  if (link.opened_at) return;
  const state = payLinkState(ctx.db, link, sale);
  if (state.status !== "waiting" && state.status !== "opened" && state.status !== "reserved") return;
  const now = nowIso();
  ctx.db
    .prepare("UPDATE pay_links SET opened_at = COALESCE(opened_at, ?), updated_at = ? WHERE id = ?")
    .run(now, now, link.id);
}


// The payer binding for Rovlo fee cover. Reserve and payment
// report are public link calls, but the customer page sends
// its customer session with them. A presented bearer token
// must be that session; no token means no binding, and a later
// fee cover cannot be claimed on trust by whoever holds the
// link after payment.
function optionalCustomerForPayLink(ctx: Context): CustomerWalletRow | null {
  if (!ctx.bearerToken) return null;
  return requireCustomer(ctx);
}

interface PayLinkPayerBinding {
  walletId: string | null;
  tenantId: string | null;
  channelId: string | null;
}

function payLinkPayerBinding(ctx: Context, channelId: unknown): PayLinkPayerBinding {
  const wallet = optionalCustomerForPayLink(ctx);
  if (!wallet) return { walletId: null, tenantId: null, channelId: null };
  const tenant = getCustomerLspTenant(ctx.db, wallet.id);
  return {
    walletId: wallet.id,
    tenantId: tenant?.tenant_id ?? null,
    channelId: typeof channelId === "string" ? channelId.toLowerCase() : null,
  };
}

// Merges a payer binding into the stored link fields. The
// bound wallet stands while its reservation or checking lease
// is live, and for the same attempt after that lease runs
// out, so the payer who paid keeps the fee cover. The same
// wallet may fill in its tenant and channel as they become
// known. A new attempt that takes the link after the earlier
// lease ran out binds its own wallet, tenant, and channel in
// place of the earlier payer; a new attempt with no wallet
// clears the earlier binding instead of leaving it claimable
// by a payer who never paid.
function mergedPayerBinding(
  link: PayLinkRow,
  binding: PayLinkPayerBinding,
  attemptHashValue: string,
): PayLinkPayerBinding {
  const stored: PayLinkPayerBinding = {
    walletId: link.payer_customer_wallet_id,
    tenantId: link.payer_tenant_id,
    channelId: link.payer_channel_id,
  };
  if (!stored.walletId) return binding;
  if (binding.walletId === stored.walletId) {
    return {
      walletId: stored.walletId,
      tenantId: binding.tenantId ?? stored.tenantId,
      channelId: binding.channelId ?? stored.channelId,
    };
  }
  const priorAttemptHash = link.reservation_attempt_hash ?? link.checking_attempt_hash;
  const leaseLive =
    (link.reservation_expires_at !== null && Date.parse(link.reservation_expires_at) > Date.now()) ||
    (link.checking_expires_at !== null && Date.parse(link.checking_expires_at) > Date.now());
  if (leaseLive || priorAttemptHash === attemptHashValue) return stored;
  return binding;
}

async function getPayLink(ctx: Context): Promise<HandlerResult> {
  const { link, sale } = loadPayLink(ctx);
  // A held or closed link reconciles on every read, so a
  // payment landing while the page polls reads paid at once.
  // A waiting or opened link reconciles on the throttle,
  // because nothing is in flight yet.
  const before = payLinkState(ctx.db, link, sale).status;
  // A checking hold that has ended still forces a fresh
  // recipient-side read: the page may only release its
  // attempt on a not-paid outcome from that read, never on
  // the hold ending alone.
  const checkingEnded =
    link.checking_attempt_hash !== null &&
    link.checking_expires_at !== null &&
    Date.parse(link.checking_expires_at) <= Date.now();
  const reconcileOutcome = await reconcilePayLink(
    ctx,
    link,
    before !== "waiting" && before !== "opened" ? true : checkingEnded,
  );
  const freshLink = getPayLinkBySale(ctx.db, sale.id) as PayLinkRow;
  const freshSale = getSale(ctx.db, sale.id) as SaleRow;
  markPayLinkOpened(ctx, freshLink, freshSale);
  return payLinkResult(ctx, freshLink, freshSale, false, reconcileOutcome);
}

// One payer holds the link for 120 seconds. The holder reads
// the invoice in this answer; a second payer is refused
// plainly until the lease ends, so two customers cannot pay
// one link at the same time. A link that already closed
// answers its closed state instead of a lease.
async function reservePayLink(ctx: Context): Promise<HandlerResult> {
  const problems = validatePayLinkAttemptRequest(ctx.body);
  if (problems.length > 0) {
    fail(400, ErrorCode.ValidationError, "The attemptId field is required.", { field: "attemptId" }, { ...NO_STORE });
  }
  const attemptId = ctx.body.attemptId as string;
  const binding = payLinkPayerBinding(ctx, ctx.body.channelId);
  const { link, sale } = loadPayLink(ctx);
  const reconcileOutcome = await reconcilePayLink(ctx, link, true);
  let conflict: { reason: string; heldUntil: string | null; status: string } | null = null;
  withImmediateTransaction(ctx.db, () => {
    const freshLink = getPayLinkBySale(ctx.db, sale.id) as PayLinkRow;
    const freshSale = getSale(ctx.db, sale.id) as SaleRow;
    const state = payLinkState(ctx.db, freshLink, freshSale);
    if (state.status === "paid" || state.status === "expired" || state.status === "cancelled") return;
    const mine = attemptHash(attemptId);
    if (state.status === "checking") {
      if (freshLink.checking_attempt_hash === mine) return;
      conflict = { reason: "pay_link_checking", heldUntil: state.heldUntil, status: state.status };
      return;
    }
    if (
      state.status === "reserved" &&
      freshLink.reservation_attempt_hash !== mine
    ) {
      conflict = { reason: "pay_link_reserved", heldUntil: state.heldUntil, status: state.status };
      return;
    }
    const now = nowIso();
    const payer = mergedPayerBinding(freshLink, binding, mine);
    ctx.db
      .prepare(
        `UPDATE pay_links SET opened_at = COALESCE(opened_at, ?),
           reservation_attempt_hash = ?, reservation_expires_at = ?,
           payer_customer_wallet_id = ?, payer_tenant_id = ?, payer_channel_id = ?,
           updated_at = ?
         WHERE id = ?`,
      )
      .run(
        now,
        mine,
        reservationExpiryFromNow(),
        payer.walletId,
        payer.tenantId,
        payer.channelId,
        now,
        freshLink.id,
      );
  });
  if (conflict) {
    const held = conflict as { reason: string; heldUntil: string | null; status: string };
    fail(
      409,
      ErrorCode.Conflict,
      "Someone else is paying this link right now. Wait a short while and check again.",
      { reason: held.reason, status: held.status, reservationExpiresAt: held.heldUntil },
      { ...NO_STORE },
    );
  }
  const freshLink = getPayLinkBySale(ctx.db, sale.id) as PayLinkRow;
  const freshSale = getSale(ctx.db, sale.id) as SaleRow;
  const state = payLinkState(ctx.db, freshLink, freshSale);
  return payLinkResult(ctx, freshLink, freshSale, state.status === "reserved", reconcileOutcome);
}

// Releasing frees the payer lease at once. A payment already
// checking keeps its checking window: releasing can never
// call back a payment in flight or free the link beside it.
async function releasePayLink(ctx: Context): Promise<HandlerResult> {
  const problems = validatePayLinkAttemptRequest(ctx.body);
  if (problems.length > 0) {
    fail(400, ErrorCode.ValidationError, "The attemptId field is required.", { field: "attemptId" }, { ...NO_STORE });
  }
  const attemptId = ctx.body.attemptId as string;
  const { link, sale } = loadPayLink(ctx);
  withImmediateTransaction(ctx.db, () => {
    const freshLink = getPayLinkBySale(ctx.db, sale.id) as PayLinkRow;
    const freshSale = getSale(ctx.db, sale.id) as SaleRow;
    const state = payLinkState(ctx.db, freshLink, freshSale);
    if (state.status !== "reserved") return;
    if (freshLink.reservation_attempt_hash !== attemptHash(attemptId)) {
      fail(
        409,
        ErrorCode.Conflict,
        "Someone else is paying this link right now. Wait a short while and check again.",
        { reason: "pay_link_reserved", status: state.status, reservationExpiresAt: state.heldUntil },
        { ...NO_STORE },
      );
    }
    const now = nowIso();
    ctx.db
      .prepare(
        `UPDATE pay_links SET reservation_attempt_hash = NULL, reservation_expires_at = NULL,
           payer_customer_wallet_id = NULL, payer_tenant_id = NULL, payer_channel_id = NULL,
           updated_at = ? WHERE id = ?`,
      )
      .run(now, freshLink.id);
  });
  return payLinkResult(ctx, link, sale);
}

// The customer page reports the payment it sent. The hash
// must be the bound invoice hash; any other hash is refused
// and changes nothing. The link marks checking, the receiving
// side is read at once, and the answer reads paid only when
// that read confirms the invoice Paid.
async function reportPayLinkPayment(ctx: Context): Promise<HandlerResult> {
  const problems = validatePayLinkPaymentRequest(ctx.body);
  if (problems.length > 0) {
    fail(
      400,
      ErrorCode.ValidationError,
      "The attemptId and paymentHash fields are required.",
      { fields: problems },
      { ...NO_STORE },
    );
  }
  const attemptId = ctx.body.attemptId as string;
  const paymentHash = (ctx.body.paymentHash as string).toLowerCase();
  const binding = payLinkPayerBinding(ctx, ctx.body.channelId);
  const { link, sale } = loadPayLink(ctx);
  if (paymentHash !== link.invoice_payment_hash.toLowerCase()) {
    fail(
      400,
      ErrorCode.ValidationError,
      "That payment does not belong to this link. Pay the invoice this link shows.",
      { reason: "pay_link_payment_mismatch" },
      { ...NO_STORE },
    );
  }
  let conflict: { heldUntil: string | null; status: string } | null = null;
  withImmediateTransaction(ctx.db, () => {
    const freshLink = getPayLinkBySale(ctx.db, sale.id) as PayLinkRow;
    const freshSale = getSale(ctx.db, sale.id) as SaleRow;
    const state = payLinkState(ctx.db, freshLink, freshSale);
    const mine = attemptHash(attemptId);
    if (state.status === "paid") {
      // A payment can land before the page reports it. The same
      // attempt may still bind its wallet and channel for fee
      // cover; a new attempt on a paid link binds nothing.
      if (
        binding.walletId &&
        (freshLink.checking_attempt_hash === mine || freshLink.reservation_attempt_hash === mine)
      ) {
        const payer = mergedPayerBinding(freshLink, binding, mine);
        ctx.db
          .prepare(
            `UPDATE pay_links SET payer_customer_wallet_id = ?, payer_tenant_id = ?,
               payer_channel_id = ?, updated_at = ? WHERE id = ?`,
          )
          .run(payer.walletId, payer.tenantId, payer.channelId, nowIso(), freshLink.id);
      }
      return;
    }
    if (state.status === "cancelled") return;
    const heldByOther =
      (state.status === "reserved" && freshLink.reservation_attempt_hash !== mine) ||
      (state.status === "checking" && freshLink.checking_attempt_hash !== mine);
    if (heldByOther) {
      conflict = { heldUntil: state.heldUntil, status: state.status };
      return;
    }
    if (state.status === "expired") {
      // A payment sent at the expiry boundary can still be in
      // flight. The checking window stands briefly past expiry
      // so the recipient read below can confirm it; a link
      // long expired takes no new checking window.
      const expiredForMs = Date.now() - Date.parse(freshLink.expires_at);
      if (expiredForMs > 180_000) return;
    }
    const now = nowIso();
    const payer = mergedPayerBinding(freshLink, binding, mine);
    ctx.db
      .prepare(
        `UPDATE pay_links SET opened_at = COALESCE(opened_at, ?),
           reservation_attempt_hash = NULL, reservation_expires_at = NULL,
           checking_attempt_hash = ?, checking_at = COALESCE(checking_at, ?),
           checking_expires_at = ?, payer_customer_wallet_id = ?,
           payer_tenant_id = ?, payer_channel_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        now,
        mine,
        now,
        checkingExpiryFromNow(),
        payer.walletId,
        payer.tenantId,
        payer.channelId,
        now,
        freshLink.id,
      );
  });
  if (conflict) {
    const held = conflict as { heldUntil: string | null; status: string };
    fail(
      409,
      ErrorCode.Conflict,
      "Someone else is paying this link right now. Wait a short while and check again.",
      { reason: "pay_link_in_use", status: held.status, reservationExpiresAt: held.heldUntil },
      { ...NO_STORE },
    );
  }
  const reconcileOutcome = await reconcilePayLink(
    ctx,
    getPayLinkBySale(ctx.db, sale.id) as PayLinkRow,
    true,
  );
  return payLinkResult(ctx, link, sale, false, reconcileOutcome);
}


// Rovlo routing fee cover. The bound sale invoice is exactly
// the amount the shop entered. The customer channel may first
// send that amount plus a routing fee capped at 1 RVD. Once
// the receiving side reads Paid, Rovlo reads the exact payer
// fee from the hosted payment record, then pays that exact fee
// back to one invoice on the same customer channel from the
// hub node. Rovlo bears both routing fees. The shop sale,
// supplier share, and debt stay based on the shop amount, and
// the customer net deduction is that amount only once this
// cover reads covered. One record stands per paid link, so a
// repeated call never sends the fee twice.
function payLinkFeeCoverView(
  row: PayLinkFeeCoverRow | null,
  sale: SaleRow,
  paymentHash: string,
): HandlerResult {
  const body: PayLinkFeeCoverView = {
    status: (row?.status as PayLinkFeeCoverView["status"]) ?? "unavailable",
    saleAmountBaseUnits: sale.amount_base_units,
    feeBaseUnits: row?.fee_base_units ?? null,
    capBaseUnits: payLinkFeeCapBaseUnits(sale.amount_base_units),
    bearer: "rovlo",
    paymentHash,
    reimbursementPaymentHash: row?.reimbursement_payment_hash ?? null,
    coveredAt: row?.covered_at ?? null,
  };
  if (validatePayLinkFeeCoverView(body).length > 0) {
    fail(503, ErrorCode.InternalError, "The routing fee cover could not be read just now. Try again shortly.", {}, { ...NO_STORE });
  }
  return { status: 200, body, headers: { ...NO_STORE } };
}

function updatePayLinkFeeCover(
  ctx: Context,
  id: string,
  fields: Partial<{
    channel_id: string | null;
    fee_base_units: string | null;
    status: string;
    reimbursement_invoice: string | null;
    reimbursement_payment_hash: string | null;
    payer_fee_base_units: string | null;
    attempts: number;
    last_error_reason: string | null;
    covered_at: string | null;
  }>,
): PayLinkFeeCoverRow {
  const current = ctx.db
    .prepare("SELECT * FROM pay_link_fee_covers WHERE id = ?")
    .get(id) as unknown as PayLinkFeeCoverRow;
  // A poll that changes nothing writes nothing. Rewriting
  // updated_at on every poll kept the hourly attempt reset
  // and the backoff clock from ever maturing.
  const entries = Object.entries(fields).filter(
    ([column, value]) =>
      (current as unknown as Record<string, unknown>)[column] !== value,
  );
  if (entries.length > 0) {
    const sets = entries.map(([column]) => `${column} = ?`).join(", ");
    ctx.db
      .prepare(`UPDATE pay_link_fee_covers SET ${sets}, updated_at = ? WHERE id = ?`)
      .run(...entries.map(([, value]) => value), nowIso(), id);
    return ctx.db
      .prepare("SELECT * FROM pay_link_fee_covers WHERE id = ?")
      .get(id) as unknown as PayLinkFeeCoverRow;
  }
  return current;
}

function ensurePayLinkFeeCover(
  ctx: Context,
  input: {
    link: PayLinkRow;
    sale: SaleRow;
    paymentHash: string;
    walletId: string;
    tenantId: string;
    channelId: string | null;
  },
): PayLinkFeeCoverRow {
  return withImmediateTransaction(ctx.db, () => {
    const existing = getPayLinkFeeCoverByLink(ctx.db, input.link.id);
    if (existing) {
      if (
        existing.sale_id !== input.sale.id ||
        existing.payment_hash.toLowerCase() !== input.paymentHash.toLowerCase() ||
        existing.customer_wallet_id !== input.walletId ||
        existing.tenant_id !== input.tenantId
      ) {
        fail(
          403,
          ErrorCode.Forbidden,
          "This routing fee cover belongs to the wallet that paid this link.",
          { reason: "pay_link_fee_cover_payer_mismatch" },
          { ...NO_STORE },
        );
      }
      if (input.channelId && existing.channel_id && existing.channel_id !== input.channelId) {
        fail(
          409,
          ErrorCode.Conflict,
          "The routing fee cover must return to the channel that paid this link.",
          { reason: "pay_link_fee_cover_channel_mismatch" },
          { ...NO_STORE },
        );
      }
      if (input.channelId && !existing.channel_id) {
        return updatePayLinkFeeCover(ctx, existing.id, { channel_id: input.channelId });
      }
      return existing;
    }
    const now = nowIso();
    const row: PayLinkFeeCoverRow = {
      id: newId("pfc"),
      pay_link_id: input.link.id,
      sale_id: input.sale.id,
      payment_hash: input.paymentHash.toLowerCase(),
      customer_wallet_id: input.walletId,
      tenant_id: input.tenantId,
      channel_id: input.channelId,
      sale_amount_base_units: input.sale.amount_base_units,
      fee_base_units: null,
      status: "unavailable",
      reimbursement_invoice: null,
      reimbursement_payment_hash: null,
      payer_fee_base_units: null,
      attempts: 0,
      last_error_reason: null,
      covered_at: null,
      created_at: now,
      updated_at: now,
    };
    ctx.db
      .prepare(
        `INSERT INTO pay_link_fee_covers (id, pay_link_id, sale_id, payment_hash,
           customer_wallet_id, tenant_id, channel_id, sale_amount_base_units,
           fee_base_units, status, reimbursement_invoice, reimbursement_payment_hash,
           payer_fee_base_units, attempts, last_error_reason, covered_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'unavailable', NULL, NULL, NULL, 0, NULL, NULL, ?, ?)`,
      )
      .run(
        row.id,
        row.pay_link_id,
        row.sale_id,
        row.payment_hash,
        row.customer_wallet_id,
        row.tenant_id,
        row.channel_id,
        row.sale_amount_base_units,
        now,
        now,
      );
    return row;
  });
}

async function reconcilePayLinkFeeCoverSending(
  ctx: Context,
  row: PayLinkFeeCoverRow,
): Promise<PayLinkFeeCoverRow> {
  if (row.status !== "sending" || !row.reimbursement_payment_hash) return row;
  const hash = row.reimbursement_payment_hash.toLowerCase();
  try {
    const delivery = await ctx.lsp.getPaymentDelivery(hash);
    if (
      delivery &&
      delivery.status === "succeeded" &&
      delivery.tenantId === row.tenant_id &&
      (!row.channel_id || delivery.channelId.toLowerCase() === row.channel_id.toLowerCase())
    ) {
      let payerFee = row.payer_fee_base_units;
      try {
        const hubPayment = await ctx.hubClient.getPayment(hash);
        if (hubPayment.feeBaseUnits) payerFee = hubPayment.feeBaseUnits;
      } catch {
        // The receiving side already proves the fee landed.
      }
      const covered = updatePayLinkFeeCover(ctx, row.id, {
        status: "covered",
        channel_id: delivery.channelId.toLowerCase(),
        payer_fee_base_units: payerFee,
        last_error_reason: null,
        covered_at: row.covered_at ?? nowIso(),
      });
      appendAudit(ctx.db, {
        type: "pay_link.fee_covered",
        actorId: row.customer_wallet_id,
        saleId: row.sale_id,
        data: {
          paymentHash: row.payment_hash,
          reimbursementPaymentHash: hash,
          feeBaseUnits: row.fee_base_units,
          bearer: "rovlo",
        },
      });
      return covered;
    }
    if (delivery && delivery.status === "failed") {
      return updatePayLinkFeeCover(ctx, row.id, {
        status: "invoice_needed",
        reimbursement_invoice: null,
        reimbursement_payment_hash: null,
        last_error_reason: "cover_delivery_failed",
      });
    }
  } catch (error) {
    if (error instanceof LspError) {
      return updatePayLinkFeeCover(ctx, row.id, { last_error_reason: "cover_check_unavailable" });
    }
    throw error;
  }
  try {
    const hubPayment = await ctx.hubClient.getPayment(hash);
    if (hubPayment.status === "Failed") {
      return updatePayLinkFeeCover(ctx, row.id, {
        status: "invoice_needed",
        reimbursement_invoice: null,
        reimbursement_payment_hash: null,
        payer_fee_base_units: hubPayment.feeBaseUnits || row.payer_fee_base_units,
        last_error_reason: "cover_send_failed",
      });
    }
    if (hubPayment.feeBaseUnits && hubPayment.feeBaseUnits !== row.payer_fee_base_units) {
      return updatePayLinkFeeCover(ctx, row.id, {
        payer_fee_base_units: hubPayment.feeBaseUnits,
        last_error_reason: "cover_delivery_pending",
      });
    }
  } catch {
    // A missing hub record after an uncertain send proves
    // nothing either way. The cover stays sending and no second
    // invoice is taken until failure is proven.
  }
  return getPayLinkFeeCoverByLink(ctx.db, row.pay_link_id) as PayLinkFeeCoverRow;
}

// Per-row driver backoff, in memory: a row that does not move
// waits longer each run, so stuck rows neither hammer the
// hosted records nor block newer rows behind them.
const feeCoverDriverBackoff = new Map<string, { nextAtMs: number; delayMs: number }>();

function feeCoverResetEligible(row: PayLinkFeeCoverRow, nowMs: number): boolean {
  return (
    row.attempts >= 10 &&
    nowMs - Date.parse(row.updated_at) > 3600000 &&
    (row.status === "invoice_needed" || row.status === "unavailable") &&
    !row.reimbursement_payment_hash &&
    !row.reimbursement_invoice
  );
}

// The live tenant payment record carries no amount field. The
// record is bound by payment hash, payer tenant, and the paid
// link, so a missing amount stands, while a present amount
// must match the sale exactly. The page handler and the
// background driver share this one rule so they cannot drift.
function feeCoverRecordMatches(
  payment: { status: string; amountBaseUnits: string | null; feeBaseUnits: string } | null,
  saleAmountBaseUnits: string,
): payment is { status: string; amountBaseUnits: string | null; feeBaseUnits: string } {
  if (!payment || payment.status !== "Success") return false;
  if (
    payment.amountBaseUnits !== null &&
    payment.amountBaseUnits !== saleAmountBaseUnits
  ) {
    return false;
  }
  try {
    return (
      BigInt(payment.feeBaseUnits) <=
      BigInt(payLinkFeeCapBaseUnits(saleAmountBaseUnits))
    );
  } catch {
    return false;
  }
}

async function reconcilePayLinkFeeCovers(ctx: Context): Promise<void> {
  await resolveStaleClaims(ctx).catch(() => null);
  const nowMs = Date.now();
  // A customer who closes the page before its first fee cover
  // poll leaves no cover record behind. Paid links with a
  // bound payer gain their record here, newest first, so the
  // fee read below resumes with no page open. The cover send
  // still waits for the customer invoice on the paying
  // channel, and one record per link keeps it single.
  const paidWithoutCover = ctx.db
    .prepare(
      `SELECT pl.*, s.amount_base_units AS sale_amount_base_units
       FROM pay_links pl
       JOIN sales s ON s.id = pl.sale_id
       LEFT JOIN pay_link_fee_covers c ON c.pay_link_id = pl.id
       WHERE c.id IS NULL
         AND s.status = 'Paid'
         AND s.payment_hash IS NOT NULL
         AND lower(s.payment_hash) = lower(pl.invoice_payment_hash)
         AND pl.payer_customer_wallet_id IS NOT NULL
         AND pl.payer_tenant_id IS NOT NULL
       ORDER BY pl.paid_at DESC, pl.created_at DESC
       LIMIT 50`,
    )
    .all() as unknown as Array<
    PayLinkRow & { sale_amount_base_units: string }
  >;
  for (const link of paidWithoutCover) {
    try {
      ensurePayLinkFeeCover(ctx, {
        link,
        sale: {
          id: link.sale_id,
          amount_base_units: link.sale_amount_base_units,
        } as SaleRow,
        paymentHash: link.invoice_payment_hash,
        walletId: link.payer_customer_wallet_id as string,
        tenantId: link.payer_tenant_id as string,
        channelId: link.payer_channel_id,
      });
    } catch {
      // One link that cannot bind never stops the rest.
    }
  }
  const resetBefore = new Date(nowMs - 3600000).toISOString();
  const backedOffIds = [...feeCoverDriverBackoff.entries()]
    .filter(([, backoff]) => backoff.nextAtMs > nowMs)
    .map(([id]) => id);
  const backedOffClause = backedOffIds.length > 0
    ? ` AND id NOT IN (${backedOffIds.map(() => "?").join(",")})`
    : "";
  const listed = ctx.db
    .prepare(
      `SELECT * FROM pay_link_fee_covers
       WHERE status != 'covered' AND (
         status = 'sending' OR reimbursement_payment_hash IS NOT NULL OR fee_base_units IS NULL OR
         (attempts >= 10 AND updated_at < ? AND status IN ('invoice_needed','unavailable')
          AND reimbursement_payment_hash IS NULL AND reimbursement_invoice IS NULL)
       )${backedOffClause} ORDER BY updated_at LIMIT 200`,
    )
    .all(resetBefore, ...backedOffIds) as unknown as PayLinkFeeCoverRow[];
  // Only rows that can move are worked: sending rows awaiting
  // proof, rows whose fee is not read yet, and rows whose
  // attempts reset after an hour quiet. An invoice_needed row
  // with its fee set waits for the customer page and never
  // blocks the rows behind it.
  const movable = listed.filter(
    (row) =>
      row.status === "sending" ||
      row.reimbursement_payment_hash !== null ||
      row.fee_base_units === null ||
      feeCoverResetEligible(row, nowMs),
  );
  movable.sort((a, b) => {
    const aNext = feeCoverDriverBackoff.get(a.id)?.nextAtMs ?? 0;
    const bNext = feeCoverDriverBackoff.get(b.id)?.nextAtMs ?? 0;
    if (aNext !== bNext) return aNext - bNext;
    // Newest first: a fresh payment resumes at once, and a
    // stuck older row waits on its own backoff behind it.
    return Date.parse(b.updated_at) - Date.parse(a.updated_at);
  });
  let worked = 0;
  for (const listedRow of movable) {
    if (worked >= 10) break;
    const backoff = feeCoverDriverBackoff.get(listedRow.id);
    if (backoff && backoff.nextAtMs > nowMs) continue;
    worked += 1;
    let row = listedRow;
    const before = `${row.status}|${row.fee_base_units}|${row.attempts}|${row.reimbursement_payment_hash}`;
    try {
      // A standing reimbursement hash is never reset away.
      // The row reconciles as sending until failure is proven,
      // so the fee can never be paid twice.
      if (row.reimbursement_payment_hash && row.status !== "sending") {
        row = updatePayLinkFeeCover(ctx, row.id, { status: "sending" });
      }
      if (feeCoverResetEligible(row, nowMs)) {
        row = updatePayLinkFeeCover(ctx, row.id, {
          attempts: 0,
          status: row.fee_base_units && row.fee_base_units !== "0" ? "invoice_needed" : "unavailable",
          last_error_reason: null,
        });
      }
      if (row.status === "sending") {
        row = await reconcilePayLinkFeeCoverSending(ctx, row);
      } else if (row.fee_base_units === null && ctx.lsp.configured) {
        const sale = getSale(ctx.db, row.sale_id);
        if (sale) {
          const payment = await ctx.lsp.getTenantPayment(row.payment_hash, row.tenant_id).catch(() => null);
          if (feeCoverRecordMatches(payment, sale.amount_base_units)) {
            row = updatePayLinkFeeCover(ctx, row.id, {
              fee_base_units: payment.feeBaseUnits,
              status: payment.feeBaseUnits === "0" ? "covered" : "invoice_needed",
              covered_at: payment.feeBaseUnits === "0" ? nowIso() : null,
              last_error_reason: null,
            });
          }
        }
      }
    } catch {
      // One row failing never stops the rows behind it.
    }
    const after = `${row.status}|${row.fee_base_units}|${row.attempts}|${row.reimbursement_payment_hash}`;
    if (after !== before || row.status === "covered") {
      feeCoverDriverBackoff.delete(row.id);
    } else {
      const baseMs = row.status === "sending" ? 15000 : 60000;
      const capMs = row.status === "sending" ? 300000 : 900000;
      const delayMs = Math.min(capMs, Math.max(baseMs, (backoff?.delayMs ?? 0) * 2));
      feeCoverDriverBackoff.set(row.id, { nextAtMs: nowMs + delayMs, delayMs });
    }
  }
}

async function payLinkFeeCover(ctx: Context): Promise<HandlerResult> {
  const wallet = requireCustomer(ctx);
  const problems = validatePayLinkFeeCoverRequest(ctx.body);
  if (problems.length > 0) {
    fail(
      400,
      ErrorCode.ValidationError,
      "The fee cover invoice and channel fields are not readable.",
      { fields: problems },
      { ...NO_STORE },
    );
  }
  const { link, sale } = loadPayLink(ctx);
  await reconcilePayLink(ctx, link, true);
  const freshLink = getPayLinkBySale(ctx.db, sale.id) as PayLinkRow;
  const freshSale = getSale(ctx.db, sale.id) as SaleRow;
  const state = payLinkState(ctx.db, freshLink, freshSale);
  if (state.status !== "paid" || !state.proofHash) {
    fail(
      409,
      ErrorCode.Conflict,
      "The routing fee is covered after the shop confirms this payment.",
      { reason: "pay_link_not_paid", status: state.status },
      { ...NO_STORE },
    );
  }
  const paymentHash = state.proofHash.toLowerCase();
  if (paymentHash !== freshLink.invoice_payment_hash.toLowerCase()) {
    fail(
      409,
      ErrorCode.Conflict,
      "This sale was not paid through this link, so no routing fee cover stands on it.",
      { reason: "pay_link_fee_cover_payment_mismatch" },
      { ...NO_STORE },
    );
  }
  const tenantRow = getCustomerLspTenant(ctx.db, wallet.id);
  if (!tenantRow?.tenant_id || !tenantRow.invoice_pubkey) {
    fail(
      409,
      ErrorCode.Conflict,
      "Make your balance ready with this wallet before the routing fee can be covered.",
      { reason: "customer_tenant_missing" },
      { ...NO_STORE },
    );
  }
  if (
    freshLink.payer_customer_wallet_id !== wallet.id ||
    freshLink.payer_tenant_id !== tenantRow.tenant_id
  ) {
    fail(
      403,
      ErrorCode.Forbidden,
      "This routing fee cover belongs to the wallet that paid this link.",
      { reason: "pay_link_fee_cover_payer_mismatch" },
      { ...NO_STORE },
    );
  }
  const requestedChannel =
    typeof ctx.body.channelId === "string" ? ctx.body.channelId.toLowerCase() : null;
  if (
    requestedChannel &&
    freshLink.payer_channel_id &&
    requestedChannel !== freshLink.payer_channel_id.toLowerCase()
  ) {
    fail(
      409,
      ErrorCode.Conflict,
      "The routing fee cover must return to the channel that paid this link.",
      { reason: "pay_link_fee_cover_channel_mismatch" },
      { ...NO_STORE },
    );
  }
  const channelId = requestedChannel ?? freshLink.payer_channel_id?.toLowerCase() ?? null;
  let row = ensurePayLinkFeeCover(ctx, {
    link: freshLink,
    sale: freshSale,
    paymentHash,
    walletId: wallet.id,
    tenantId: tenantRow.tenant_id,
    channelId,
  });
  if (row.status === "covered") return payLinkFeeCoverView(row, freshSale, paymentHash);
  if (row.status === "sending" || row.reimbursement_payment_hash) {
    // A standing reimbursement hash means a cover send may
    // already have happened. It reconciles as sending until
    // failure is proven, and no second invoice is taken.
    if (row.status !== "sending") {
      row = updatePayLinkFeeCover(ctx, row.id, { status: "sending" });
    }
    row = await reconcilePayLinkFeeCoverSending(ctx, row);
    return payLinkFeeCoverView(row, freshSale, paymentHash);
  }
  if (feeCoverResetEligible(row, Date.now())) {
    row = updatePayLinkFeeCover(ctx, row.id, {
      attempts: 0,
      status: row.fee_base_units && row.fee_base_units !== "0" ? "invoice_needed" : "unavailable",
      last_error_reason: null,
    });
  }
  if (row.attempts >= 10) {
    row = updatePayLinkFeeCover(ctx, row.id, {
      status: "unavailable",
      last_error_reason: "cover_attempts_exhausted",
    });
    return payLinkFeeCoverView(row, freshSale, paymentHash);
  }
  const coverBackoffActive =
    row.attempts > 0 &&
    Date.now() - Date.parse(row.updated_at) < Math.min(300000, 30000 * 2 ** Math.max(0, row.attempts - 1)) &&
    row.last_error_reason !== null;
  if (coverBackoffActive && typeof ctx.body.invoice === "string") {
    return payLinkFeeCoverView(row, freshSale, paymentHash);
  }

  // The exact fee comes from the hosted payer payment record.
  // A page claim, a balance change, or a missing fee field is
  // never accepted as fee evidence.
  let feeBaseUnits = row.fee_base_units;
  if (feeBaseUnits === null) {
    if (!ctx.lsp.configured) {
      row = updatePayLinkFeeCover(ctx, row.id, {
        status: "unavailable",
        last_error_reason: "fee_record_unavailable",
      });
      return payLinkFeeCoverView(row, freshSale, paymentHash);
    }
    let tenantPayment;
    try {
      tenantPayment = await ctx.lsp.getTenantPayment(paymentHash, tenantRow.tenant_id);
    } catch (error) {
      if (error instanceof LspError) {
        row = updatePayLinkFeeCover(ctx, row.id, {
          status: "unavailable",
          last_error_reason: "fee_record_unavailable",
        });
        return payLinkFeeCoverView(row, freshSale, paymentHash);
      }
      throw error;
    }
    if (!feeCoverRecordMatches(tenantPayment, freshSale.amount_base_units)) {
      row = updatePayLinkFeeCover(ctx, row.id, {
        status: "unavailable",
        last_error_reason: "fee_record_unverified",
      });
      return payLinkFeeCoverView(row, freshSale, paymentHash);
    }
    feeBaseUnits = tenantPayment.feeBaseUnits;
    row = updatePayLinkFeeCover(ctx, row.id, {
      fee_base_units: feeBaseUnits,
      status: feeBaseUnits === "0" ? "covered" : "invoice_needed",
      covered_at: feeBaseUnits === "0" ? nowIso() : null,
      last_error_reason: null,
    });
    if (feeBaseUnits === "0") return payLinkFeeCoverView(row, freshSale, paymentHash);
  }

  const invoice = typeof ctx.body.invoice === "string" ? ctx.body.invoice : null;
  if (!invoice) {
    // A poll with no invoice never clears the standing error:
    // clearing it bypassed the backoff and rewrote updated_at,
    // so the hourly reset could never mature.
    if (!coverBackoffActive) {
      row = updatePayLinkFeeCover(ctx, row.id, { status: "invoice_needed", last_error_reason: null });
    } else if (row.status !== "invoice_needed") {
      row = updatePayLinkFeeCover(ctx, row.id, { status: "invoice_needed" });
    }
    return payLinkFeeCoverView(row, freshSale, paymentHash);
  }
  if (!channelId) {
    fail(
      409,
      ErrorCode.Conflict,
      "The routing fee cover must name the channel that paid this link.",
      { reason: "pay_link_fee_cover_channel_missing" },
      { ...NO_STORE },
    );
  }
  if (!ctx.lsp.configured) {
    row = updatePayLinkFeeCover(ctx, row.id, {
      status: "unavailable",
      last_error_reason: "fee_cover_unavailable",
    });
    return payLinkFeeCoverView(row, freshSale, paymentHash);
  }
  let coverCap: bigint;
  try {
    coverCap = BigInt(ctx.config.feeCoverMaxFeeBaseUnits);
  } catch {
    coverCap = -1n;
  }
  if (coverCap !== BigInt(PAY_LINK_FEE_CAP_BASE_UNITS)) {
    row = updatePayLinkFeeCover(ctx, row.id, {
      status: "unavailable",
      last_error_reason: "fee_cover_not_configured",
    });
    return payLinkFeeCoverView(row, freshSale, paymentHash);
  }

  let parsed;
  try {
    parsed = await ctx.lsp.parseInvoice(invoice);
  } catch (error) {
    if (error instanceof LspError && error.kind === "rejected") {
      fail(
        400,
        ErrorCode.ValidationError,
        "That fee cover invoice could not be read. Make a fresh one on the channel that paid.",
        { reason: "pay_link_fee_cover_invoice_unreadable" },
        { ...NO_STORE },
      );
    }
    if (error instanceof LspError) {
      row = updatePayLinkFeeCover(ctx, row.id, {
        status: "unavailable",
        last_error_reason: "fee_cover_unavailable",
      });
      return payLinkFeeCoverView(row, freshSale, paymentHash);
    }
    throw error;
  }
  const reimbursementHash = parsed.paymentHash.toLowerCase();
  const expiryOk =
    parsed.expiresAtMs !== null &&
    parsed.expiresAtMs > BigInt(Date.now() + 60_000) &&
    parsed.expiresAtMs < BigInt(Date.now() + 7 * 24 * 60 * 60 * 1000);
  if (
    parsed.amountBaseUnits !== feeBaseUnits ||
    !parsed.udtTypeScript ||
    !scriptsEqual(parsed.udtTypeScript, RVD_TYPE_SCRIPT) ||
    parsed.payeePublicKey.toLowerCase() !== tenantRow.invoice_pubkey.toLowerCase() ||
    !expiryOk ||
    reimbursementHash === paymentHash
  ) {
    fail(
      400,
      ErrorCode.ValidationError,
      "That fee cover invoice does not match the verified routing fee for this payment.",
      { reason: "pay_link_fee_cover_invoice_mismatch" },
      { ...NO_STORE },
    );
  }
  const reused =
    getPaymentAttemptByHash(ctx.db, reimbursementHash) !== undefined ||
    getSettlementAttemptByHash(ctx.db, reimbursementHash) !== undefined ||
    getRefundAttemptByHash(ctx.db, reimbursementHash) !== undefined ||
    (getPayLinkFeeCoverByReimbursementHash(ctx.db, reimbursementHash)?.pay_link_id !== undefined &&
      getPayLinkFeeCoverByReimbursementHash(ctx.db, reimbursementHash)?.pay_link_id !== freshLink.id);
  if (reused) {
    fail(
      409,
      ErrorCode.Conflict,
      "That fee cover invoice has already been used. Make a fresh one on the channel that paid.",
      { reason: "pay_link_fee_cover_invoice_reused" },
      { ...NO_STORE },
    );
  }
  let tenantRecord;
  try {
    tenantRecord = await ctx.lsp.getTenant(tenantRow.tenant_id);
  } catch (error) {
    if (error instanceof LspError) {
      row = updatePayLinkFeeCover(ctx, row.id, {
        status: "unavailable",
        last_error_reason: "fee_cover_unavailable",
      });
      return payLinkFeeCoverView(row, freshSale, paymentHash);
    }
    throw error;
  }
  const tenantChannel = tenantRecord?.channels.find(
    (channel) => channel.channelId.toLowerCase() === channelId,
  );
  if (
    !tenantRecord ||
    tenantRecord.tenantId !== tenantRow.tenant_id ||
    tenantRecord.invoicePubkey.toLowerCase() !== tenantRow.invoice_pubkey.toLowerCase() ||
    !tenantChannel ||
    !tenantChannel.fundingUdtTypeScript ||
    !scriptsEqual(tenantChannel.fundingUdtTypeScript, RVD_TYPE_SCRIPT)
  ) {
    fail(
      409,
      ErrorCode.Conflict,
      "The routing fee cover must return to the ready channel that paid this link.",
      { reason: "pay_link_fee_cover_channel_mismatch" },
      { ...NO_STORE },
    );
  }

  // One caller wins the move to sending and sends. Every other
  // caller reads the standing record. This is the one-cover
  // rule: a covered or sending record never sends again.
  let winner = false;
  row = withImmediateTransaction(ctx.db, () => {
    const current = getPayLinkFeeCoverByLink(ctx.db, freshLink.id) as PayLinkFeeCoverRow;
    if (
      current.status === "covered" ||
      current.status === "sending" ||
      current.reimbursement_payment_hash
    ) return current;
    const reusedNow =
      getPaymentAttemptByHash(ctx.db, reimbursementHash) !== undefined ||
      getSettlementAttemptByHash(ctx.db, reimbursementHash) !== undefined ||
      getRefundAttemptByHash(ctx.db, reimbursementHash) !== undefined ||
      (getPayLinkFeeCoverByReimbursementHash(ctx.db, reimbursementHash)?.pay_link_id !== undefined &&
        getPayLinkFeeCoverByReimbursementHash(ctx.db, reimbursementHash)?.pay_link_id !== freshLink.id);
    if (reusedNow) {
      fail(
        409,
        ErrorCode.Conflict,
        "That fee cover invoice has already been used. Make a fresh one on the channel that paid.",
        { reason: "pay_link_fee_cover_invoice_reused" },
        { ...NO_STORE },
      );
    }
    winner = true;
    return updatePayLinkFeeCover(ctx, current.id, {
      status: "sending",
      channel_id: channelId,
      reimbursement_invoice: invoice,
      reimbursement_payment_hash: reimbursementHash,
      attempts: current.attempts + 1,
      last_error_reason: null,
    });
  });
  if (!winner) {
    if (row.status === "sending") row = await reconcilePayLinkFeeCoverSending(ctx, row);
    return payLinkFeeCoverView(row, freshSale, paymentHash);
  }
  try {
    // The hub payer fee cap scales to the fee being covered:
    // 1 percent of it, at least 0.01 RVD, never above the
    // configured cover cap.
    const feeAmount = BigInt(feeBaseUnits);
    const scaledPayerCap = (feeAmount + 99n) / 100n;
    const payerCap =
      scaledPayerCap > 1000000n ? scaledPayerCap : 1000000n;
    const sent = await ctx.hubClient.sendPayment(
      invoice,
      (payerCap < coverCap ? payerCap : coverCap).toString(),
    );
    if (sent.feeBaseUnits) {
      row = updatePayLinkFeeCover(ctx, row.id, { payer_fee_base_units: sent.feeBaseUnits });
    }
  } catch {
    // The send result is uncertain until the receiving side or
    // the hub payment record proves it. Reconciliation below
    // decides; no second invoice is taken on a guess.
    row = updatePayLinkFeeCover(ctx, row.id, { last_error_reason: "cover_send_uncertain" });
  }
  row = await reconcilePayLinkFeeCoverSending(ctx, row);
  return payLinkFeeCoverView(row, freshSale, paymentHash);
}

// Refunds are not sent from the shop node. The sale record
// holds no original payer identity to bind a refund invoice
// to, so paying whichever invoice the caller presents would
// let a signed-in retailer refund a customer's sale into any
// wallet, including their own, and repeat it sale by sale.
// An app-held sale was paid into the retailer's own channel,
// so its refund belongs on that channel in any case; a sale
// received on the shop node can only be refunded once the
// refund can be bound to the customer who paid. Until then
// the customer is refunded in person and the sale record
// stands as Paid, with its supplier share settling as usual.
// A refund already in flight from before this change still
// completes through reconciliation.
async function refundSale(ctx: Context): Promise<HandlerResult> {
  const { sale } = loadSaleRetailer(ctx, ctx.params.id);
  if (sale.payment_method !== "fiber") {
    fail(409, ErrorCode.Conflict, "Cash sales are refunded in cash, not through Fiber.", { paymentMethod: sale.payment_method });
  }
  checkVersion(ctx.body, sale.version);
  if (!canTransitionSale(sale.status as never, "Refunded")) {
    transitionConflict(sale.status, "Refunded");
  }
  if (sale.receiving === "app-held") {
    fail(
      409,
      ErrorCode.Conflict,
      "This sale was paid into your own app-held channel, so the refund goes out from that channel, not from the Rovlo shop node.",
      { receiving: sale.receiving },
    );
  }
  fail(
    409,
    ErrorCode.Conflict,
    "Rovlo cannot confirm this refund invoice belongs to the customer who paid, so the refund is not sent from the shop node. Refund the customer in person; the sale stays Paid on record.",
    { receiving: sale.receiving },
  );
}

// The settlement switch state every obligation and receipt
// view derives its waiting reason from.
function obligationWaiting(ctx: Context): { settlementEnabled: boolean } {
  return { settlementEnabled: ctx.config.settlementEnabled };
}

// Re-queues a Pending settlement leg. Reconciliation runs first, so
// a payment that already landed settles instead of paying twice.
// A retry asks for an attempt now. Settlement switched off, a
// due date still ahead, and the counted attempt cap all hold
// exactly as they do for the background tick. Only the
// route-failure wait is bypassed, because the person retrying
// may know liquidity returned.
async function retryObligation(ctx: Context): Promise<HandlerResult> {
  const { obligation, relationship } = loadObligationParty(ctx, ctx.params.id);
  requireRelationshipLive(relationship);
  requireNotInLargeSettlement(ctx, obligation.id);
  if (obligation.state !== "Pending" && obligation.state !== "Due") {
    fail(409, ErrorCode.Conflict, "Only a waiting settlement can be retried.", {
      reason: "settlement_not_waiting",
      obligationState: obligation.state,
    });
  }
  // The attempt count before the tick tells a payment the tick
  // itself just submitted apart from one that was already in
  // flight: the first is this retry starting, the second is a
  // named refusal below.
  const attemptsBefore = listSettlementAttempts(ctx.db, obligation.id).length;
  await ctx.reconciler.tick();
  const current = getObligation(ctx.db, obligation.id) as ObligationRow;
  if (current.state === "Pending" || current.state === "Due") {
    requireRelationshipLiveFresh(ctx, relationship.id);
    if (!ctx.config.settlementEnabled) {
      fail(
        409,
        ErrorCode.Conflict,
        `Settlement is switched off right now. This share stays ${current.state} and settles when settlement is switched back on.`,
        { reason: "settlement_switched_off", obligationState: current.state },
      );
    }
    if (Date.parse(current.due_at) > Date.now()) {
      fail(
        409,
        ErrorCode.Conflict,
        `This share is not due yet. It stays ${current.state} and settles on its due date.`,
        { reason: "settlement_not_due", obligationState: current.state, dueAt: current.due_at },
      );
    }
    const submittedByTick = settlementRetryStarted(
      attemptsBefore,
      listSettlementAttempts(ctx.db, obligation.id).length,
    );
    if (!submittedByTick) {
      const outcome = await ctx.reconciler.attemptSettlementDetailed(current, { manual: true });
      // A concurrent run can submit between the count above
      // and this attempt, which then declines as in flight.
      // That payment did start during this retry, so the
      // retry answers as started below, never as a refusal
      // saying nothing was sent.
      const startedDuringRetry = settlementRetryStarted(
        attemptsBefore,
        listSettlementAttempts(ctx.db, obligation.id).length,
      );
      if (!outcome.submitted && !startedDuringRetry) {
        // Nothing was sent, so the answer names why instead of
        // reading as a retry that started.
        const messages: Record<string, string> = {
          settlement_attempt_cap:
            "This share has reached the settlement attempt limit, so no new attempt was sent. It needs attention before it can settle.",
          settlement_backoff:
            "A recent settlement attempt failed, so the next try is still waiting. No new attempt was sent yet.",
          settlement_inflight:
            "A settlement payment for this share is already in flight, so no new attempt was sent. It settles when the supplier side confirms.",
          settlement_large_inflight:
            "This share is part of a large settlement already in flight, so no new attempt was sent.",
          settlement_not_waiting:
            "This share is no longer waiting for settlement, so no new attempt was sent.",
          settlement_switched_off:
            "Settlement is switched off right now, so no new attempt was sent. This share settles when settlement is switched back on.",
          settlement_not_due:
            "This share is not due yet, so no new attempt was sent. It settles on its due date.",
        };
        fail(
          409,
          ErrorCode.Conflict,
          messages[outcome.declineReason ?? ""] ??
            "No new settlement attempt was sent for this share right now.",
          {
            reason: outcome.declineReason ?? "settlement_not_started",
            obligationState: current.state,
            ...(outcome.retryAt ? { retryAt: outcome.retryAt } : {}),
            ...(outcome.attempts !== undefined ? { attempts: outcome.attempts } : {}),
            ...(outcome.maxAttempts !== undefined ? { maxAttempts: outcome.maxAttempts } : {}),
          },
        );
      }
    }
  }
  const after = getObligation(ctx.db, obligation.id) as ObligationRow;
  return { status: 200, body: obligationView(after, undefined, obligationWaiting(ctx)) };
}

// A share inside a sending large settlement is locked to that
// payment until it settles or fails. Moving it underneath the
// payment could settle the wrong amount or pay twice.
function requireNotInLargeSettlement(ctx: Context, obligationId: string): void {
  const large = sendingLargeSettlementForObligation(ctx.db, obligationId);
  if (large) {
    fail(409, ErrorCode.Conflict, "This share is part of a large settlement already in flight.", {
      reason: "settlement_large_inflight",
      largeSettlementId: large.id,
    });
  }
}

function largeSettlementMaxParts(ctx: Context): number {
  const value = ctx.config.settlementMaxParts;
  return Number.isInteger(value) && value >= 2 && value <= 64 ? value : 12;
}

async function getLargeSettlement(ctx: Context): Promise<HandlerResult> {
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  await ctx.reconciler.tick();
  const fresh = loadRelationshipParty(ctx, ctx.params.id);
  return { status: 200, body: largeSettlementView(ctx.db, fresh, largeSettlementMaxParts(ctx)) };
}

async function sendLargeSettlement(ctx: Context): Promise<HandlerResult> {
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  requireRelationshipRole(ctx, relationship, "retailer");
  requireRelationshipLive(relationship);
  if (relationship.status !== "Active") {
    fail(409, ErrorCode.Conflict, "This relationship is not active.", {
      relationshipStatus: relationship.status,
    });
  }
  await ctx.reconciler.tick();
  const fresh = loadRelationshipParty(ctx, ctx.params.id);
  requireRelationshipLiveFresh(ctx, fresh.id);
  const expected = readOptionalString(ctx.body, "expectedAmountBaseUnits");
  if (expected !== undefined) {
    if (!/^(0|[1-9][0-9]*)$/.test(expected)) {
      fail(400, ErrorCode.ValidationError, "The confirmed amount could not be read.", {
        relationshipId: fresh.id,
      });
    }
    const current = largeSettlementView(ctx.db, fresh, largeSettlementMaxParts(ctx));
    if (current.state === "ready" && current.amountBaseUnits !== expected) {
      fail(
        409,
        ErrorCode.Conflict,
        "The amount owed changed since this screen loaded. Check the new amount before sending.",
        { relationshipId: fresh.id, amountBaseUnits: current.amountBaseUnits },
      );
    }
  }
  const record = await ctx.reconciler.attemptLargeSettlement(fresh);
  const view = largeSettlementView(ctx.db, fresh, largeSettlementMaxParts(ctx));
  if (!record && view.state === "ready" && view.amountBaseUnits === "0") {
    fail(409, ErrorCode.Conflict, "Nothing is owed right now, so there is no large settlement to send.", {
      relationshipId: fresh.id,
    });
  }
  return { status: record ? 202 : 200, body: view };
}

function keysendMax(ctx: Context): string {
  const value = ctx.config.keysendMaxBaseUnits;
  return /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) > 0n ? value : "1000000000";
}

async function getKeysendPayout(ctx: Context): Promise<HandlerResult> {
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  await ctx.reconciler.tick();
  const fresh = loadRelationshipParty(ctx, ctx.params.id);
  const supplierInfo = await ctx.supplierClient.nodeInfo().catch(() => null);
  return {
    status: 200,
    body: keysendView(ctx.db, fresh, keysendMax(ctx), supplierInfo?.pubkey.toLowerCase()),
  };
}

// Keysend sending is switched off. A keysend pays any node key
// the caller names, for any amount up to the cap, with no
// recipient confirmation and no tie to a share actually owed:
// nothing in the record binds the target key to the supplier on
// this relationship, and a payout that settles no obligation
// can be repeated until the shop node is empty. Supplier shares
// settle on a supplier invoice instead, where the amount owed
// and the recipient are confirmed before funds move. The read
// above stays live so past payouts remain on record. Sending
// returns only when the target is a key registered to the
// supplier and the amount settles a named obligation.
async function sendKeysendPayout(ctx: Context): Promise<HandlerResult> {
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  requireRelationshipRole(ctx, relationship, "retailer");
  requireRelationshipLive(relationship);
  if (relationship.status !== "Active") {
    fail(409, ErrorCode.Conflict, "This relationship is not active.", {
      relationshipStatus: relationship.status,
    });
  }
  fail(
    503,
    ErrorCode.InternalError,
    "Keysend payouts are switched off. Supplier shares settle on a supplier invoice, where the amount owed and the recipient are confirmed before funds move.",
    { relationshipId: relationship.id },
  );
}

function holdMax(ctx: Context): string {
  const value = ctx.config.holdMaxBaseUnits;
  return /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) > 0n ? value : "100000000000";
}

function holdViewFor(ctx: Context, relationship: RelationshipRow) {
  return holdView(ctx.db, relationship, holdMax(ctx), ctx.config.holdDefaultWindowHours);
}

async function getHoldInvoice(ctx: Context): Promise<HandlerResult> {
  loadRelationshipParty(ctx, ctx.params.id);
  await ctx.reconciler.tick();
  const fresh = loadRelationshipParty(ctx, ctx.params.id);
  return { status: 200, body: holdViewFor(ctx, fresh) };
}

// The retailer asks the supplier to fund a hold invoice for
// a short confirmation window in hours. Rovlo holds the
// release key, so this is operator-trusted, not trustless
// escrow, and every answer states that plainly.
async function createHoldInvoice(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  requireRelationshipRole(ctx, relationship, "retailer");
  requireRelationshipLive(relationship);
  if (relationship.status !== "Active") {
    fail(409, ErrorCode.Conflict, "This relationship is not active.", {
      relationshipStatus: relationship.status,
    });
  }
  const amount = readString(ctx.body, "amountBaseUnits").trim();
  if (!/^(0|[1-9][0-9]*)$/.test(amount) || BigInt(amount) === 0n) {
    fail(400, ErrorCode.ValidationError, "Enter a hold amount greater than 0.", {
      field: "amountBaseUnits",
    });
  }
  if (BigInt(amount) > BigInt(holdMax(ctx))) {
    fail(409, ErrorCode.Conflict, "That hold amount is larger than Rovlo will hold on one invoice.", {
      maxAmountBaseUnits: holdMax(ctx),
    });
  }
  const windowRaw = (ctx.body as Record<string, unknown> | null)?.windowHours;
  const windowHours =
    windowRaw === undefined ? ctx.config.holdDefaultWindowHours : Number(windowRaw);
  if (!Number.isInteger(windowHours) || windowHours < 1 || windowHours > 24) {
    fail(400, ErrorCode.ValidationError, "The confirmation window is a whole number of hours, from 1 to 24.", {
      field: "windowHours",
    });
  }
  await ctx.reconciler.tick();
  const fresh = loadRelationshipParty(ctx, ctx.params.id);
  requireRelationshipLiveFresh(ctx, fresh.id);
  const asset = relationshipAsset(ctx.db, fresh.id);
  const record = await ctx.reconciler.createHold(
    fresh, amount, windowHours, JSON.stringify(asset), merchant.id,
  );
  if (!record) {
    fail(409, ErrorCode.Conflict, "A hold is already open on this relationship, or settlement is switched off.", {
      relationshipId: fresh.id,
    });
  }
  return { status: 201, body: holdViewFor(ctx, fresh) };
}

async function fundHoldInvoice(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  requireRelationshipRole(ctx, relationship, "supplier");
  requireRelationshipLive(relationship);
  const record = await ctx.reconciler.fundHold(relationship, merchant.id);
  if (!record) {
    fail(409, ErrorCode.Conflict, "There is no hold waiting for funding on this relationship.", {
      relationshipId: relationship.id,
    });
  }
  const fresh = loadRelationshipParty(ctx, ctx.params.id);
  return { status: record.status === "funding" ? 202 : 200, body: holdViewFor(ctx, fresh) };
}

async function confirmHoldInvoice(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  requireRelationshipRole(ctx, relationship, "retailer");
  requireRelationshipLive(relationship);
  const record = await ctx.reconciler.confirmHold(relationship, merchant.id);
  if (!record) {
    fail(409, ErrorCode.Conflict, "There is no held advance to release on this relationship.", {
      relationshipId: relationship.id,
    });
  }
  const fresh = loadRelationshipParty(ctx, ctx.params.id);
  return { status: record.status === "releasing" ? 202 : 200, body: holdViewFor(ctx, fresh) };
}

async function cancelHoldInvoice(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  requireRelationshipRole(ctx, relationship, "party");
  requireRelationshipLive(relationship);
  const record = await ctx.reconciler.cancelHold(relationship, merchant.id);
  if (!record) {
    fail(409, ErrorCode.Conflict, "There is no open hold to cancel on this relationship.", {
      relationshipId: relationship.id,
    });
  }
  const fresh = loadRelationshipParty(ctx, ctx.params.id);
  return { status: 200, body: holdViewFor(ctx, fresh) };
}

async function disputeHoldInvoice(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  requireRelationshipRole(ctx, relationship, "party");
  requireRelationshipLive(relationship);
  const reason = readString(ctx.body, "reason").trim();
  if (reason.length === 0 || reason.length > 500) {
    fail(400, ErrorCode.ValidationError, "Say what is wrong in a short reason.", { field: "reason" });
  }
  const record = ctx.reconciler.disputeHold(relationship, reason, merchant.id);
  if (!record) {
    fail(409, ErrorCode.Conflict, "There is no held advance to dispute on this relationship.", {
      relationshipId: relationship.id,
    });
  }
  const fresh = loadRelationshipParty(ctx, ctx.params.id);
  return { status: 200, body: holdViewFor(ctx, fresh) };
}

async function cancelLargeSettlement(ctx: Context): Promise<HandlerResult> {
  const relationship = loadRelationshipParty(ctx, ctx.params.id);
  requireRelationshipRole(ctx, relationship, "retailer");
  requireRelationshipLive(relationship);
  await ctx.reconciler.tick();
  const cancelled = await ctx.reconciler.cancelLargeSettlement(relationship.id);
  if (!cancelled) {
    fail(
      409,
      ErrorCode.Conflict,
      "Parts in flight cannot be cancelled. Settled parts stay settled, and parts that fail return.",
      { relationshipId: relationship.id },
    );
  }
  const fresh = loadRelationshipParty(ctx, ctx.params.id);
  return { status: 200, body: largeSettlementView(ctx.db, fresh, largeSettlementMaxParts(ctx)) };
}



// Recorded proof runs named in the README. Some ran on throwaway
// shops, so the live nodes may no longer hold the payment record;
// the recorded evidence is stated as recorded, and any live read
// that still answers is shown beside it, never merged silently.
const RECORDED_PROOFS: Record<string, {
  kind: string; amountBaseUnits: string; assetCode: string;
  feeBaseUnits: string | null; recordedStatus: string; evidence: string;
}> = {
  "0x1146689f3849e4344037544e8b2176849dcb68db75fb4d99874e6a53520ba125": {
    kind: "Sale payment", amountBaseUnits: "500000000", assetCode: "RVD",
    feeBaseUnits: null, recordedStatus: "Paid",
    evidence: "Recorded run: receiving side read Paid for the 5 RVD sale.",
  },
  "0x6859fc8371b94eb416f4c99c20a18998d4484723d279eba646a859ad8f9a6fbc": {
    kind: "Supplier settlement", amountBaseUnits: "300000000", assetCode: "RVD",
    feeBaseUnits: "300000", recordedStatus: "Paid",
    evidence: "Recorded run: exactly 3 RVD, 300,000,000 base units, supplier side read Paid.",
  },
  "0x21dfa4adab7ad943fa5f1fbc9b7faae6cccd7812d812027a80953052c4eb4b5e": {
    kind: "App-held sale payment", amountBaseUnits: "500000000", assetCode: "RVD",
    feeBaseUnits: null, recordedStatus: "Paid",
    evidence: "Recorded run: shop app-held channel balance rose exactly 5 RVD.",
  },
  "0xfd675bba157a29a012f6e24f9cd461ac71f1ef988744a9f35e188336265dd09b": {
    kind: "Large multi-part settlement", amountBaseUnits: "60000000000", assetCode: "CKB",
    feeBaseUnits: "60000001", recordedStatus: "Paid",
    evidence: "Recorded throwaway run: 600 CKB across two routes that each carry 400 CKB, supplier invoice read Paid, total fee 0.60000001 CKB. The throwaway record is not held by the live nodes, so this page states the recorded evidence and claims no live read for it.",
  },
  "0xbcffa746efcf16df88c91654660721767b124004cc609148cba772ec4910a80e": {
    kind: "Keysend payout", amountBaseUnits: "1000000", assetCode: "RVD",
    feeBaseUnits: "1000", recordedStatus: "sent",
    evidence: "Recorded run: 0.01 RVD to the supplier node key, fee 0.00001 RVD, payer balance change exactly 0.01001 RVD. Keysend carries no recipient confirmation and none is claimed.",
  },
  "0xb6ae3bb1a1277d028a255ec809cc6f2863af3964ada4eac99b9637fb8fc8d142": {
    kind: "Hold invoice advance", amountBaseUnits: "100000000", assetCode: "RVD",
    feeBaseUnits: null, recordedStatus: "released",
    evidence: "Recorded run: 1 RVD held, disputed, then released on retailer confirmation and the advance opened. Rovlo holds the release key, operator-trusted.",
  },
};

// Public proof for one Fiber payment hash. Anyone holding the hash
// can read the stored record and the live recipient status, the
// same way anyone holding a transaction hash can open an explorer.
// No names, no relationship, no account detail leaves here. Fiber
// payments settle inside channels, so this page is the honest
// verification route; the CKB explorer never sees them.
async function publicProofHandler(ctx: Context): Promise<HandlerResult> {
  const paymentHash = ctx.params.paymentHash.toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(paymentHash)) {
    fail(400, ErrorCode.ValidationError, "That is not a payment hash.");
  }
  const one = (sql: string) =>
    ctx.db.prepare(sql).get(paymentHash) as Record<string, unknown> | undefined;
  let kind = "";
  let amountBaseUnits: string | null = null;
  let assetCode: string | null = null;
  let storedStatus: string | null = null;
  let feeBaseUnits: string | null = null;
  let recordedAt: string | null = null;
  const assetOf = (json: unknown) => {
    try { return (JSON.parse(String(json)) as { code?: string }).code ?? null; } catch { return null; }
  };
  const saleAttempt = one("SELECT * FROM payment_attempts WHERE payment_hash = ?");
  const settlement = saleAttempt ? undefined : one("SELECT * FROM settlement_attempts WHERE payment_hash = ?");
  const large = saleAttempt || settlement ? undefined : one("SELECT * FROM large_settlements WHERE payment_hash = ?");
  const keysend = saleAttempt || settlement || large ? undefined : one("SELECT * FROM keysend_payouts WHERE payment_hash = ?");
  const hold = saleAttempt || settlement || large || keysend ? undefined : one("SELECT * FROM hold_invoices WHERE payment_hash = ?");
  if (saleAttempt) {
    kind = "Sale payment";
    const saleRow = ctx.db.prepare("SELECT * FROM sales WHERE id = ?").get(String(saleAttempt.sale_id)) as Record<string, unknown> | undefined;
    amountBaseUnits = saleRow ? String(saleRow.amount_base_units) : null;
    assetCode = saleRow ? assetOf(saleRow.asset_json) : null;
    storedStatus = String(saleAttempt.invoice_status ?? "");
    feeBaseUnits = saleAttempt.fee_base_units == null ? null : String(saleAttempt.fee_base_units);
    recordedAt = String(saleAttempt.created_at ?? "");
  } else if (settlement) {
    kind = "Supplier settlement";
    const obligation = ctx.db.prepare("SELECT * FROM obligations WHERE id = ?").get(String(settlement.obligation_id)) as Record<string, unknown> | undefined;
    amountBaseUnits = obligation ? String(obligation.amount_base_units) : null;
    assetCode = obligation ? assetOf(obligation.asset_json) : null;
    storedStatus = String(settlement.status ?? "");
    feeBaseUnits = settlement.fee_base_units == null ? null : String(settlement.fee_base_units);
    recordedAt = String(settlement.created_at ?? "");
  } else if (large) {
    kind = "Large multi-part settlement";
    amountBaseUnits = String(large.amount_base_units);
    assetCode = assetOf(large.asset_json);
    storedStatus = String(large.invoice_status ?? large.status ?? "");
    feeBaseUnits = large.fee_base_units == null ? null : String(large.fee_base_units);
    recordedAt = String(large.settled_at ?? large.created_at ?? "");
  } else if (keysend) {
    kind = "Keysend payout";
    amountBaseUnits = String(keysend.amount_base_units);
    assetCode = assetOf(keysend.asset_json);
    storedStatus = String(keysend.status ?? "");
    feeBaseUnits = keysend.fee_base_units == null ? null : String(keysend.fee_base_units);
    recordedAt = String(keysend.sent_at ?? keysend.created_at ?? "");
  } else if (hold) {
    kind = "Hold invoice advance";
    amountBaseUnits = String(hold.amount_base_units);
    assetCode = assetOf(hold.asset_json);
    storedStatus = String(hold.status ?? "");
    recordedAt = String(hold.released_at ?? hold.funded_at ?? hold.created_at ?? "");
  }
  // Live reads from the nodes themselves, never from the record alone.
  let payerStatus: string | null = null;
  let recipientStatus: string | null = null;
  for (const client of [ctx.merchantClient, ctx.hubClient, ctx.supplierClient]) {
    try {
      const payment = await client.getPayment(paymentHash);
      payerStatus = payment.status;
      if (feeBaseUnits == null && payment.feeBaseUnits != null) feeBaseUnits = String(payment.feeBaseUnits);
      break;
    } catch { payerStatus = null; }
  }
  for (const client of [ctx.supplierClient, ctx.merchantClient, ctx.hubClient]) {
    try {
      const invoice = await client.getInvoice(paymentHash);
      recipientStatus = invoice.status;
      break;
    } catch { recipientStatus = null; }
  }
  const recorded = RECORDED_PROOFS[paymentHash];
  if (!kind && !payerStatus && !recipientStatus && !recorded) {
    // A channel id is also a fair proof link: name the channel and
    // its live state instead of answering not found.
    for (const [role, client] of [["merchant", ctx.merchantClient], ["supplier", ctx.supplierClient], ["hub", ctx.hubClient]] as const) {
      try {
        const channel = (await client.listChannels()).find((c) => c.channelId.toLowerCase() === paymentHash);
        if (channel) {
          return { status: 200, body: {
            paymentHash, kind: "Fiber channel", found: true,
            channelState: channel.state, channelNode: role,
            recipientConfirmed: channel.state === "ChannelReady",
            note: "This hash names a Fiber payment channel. The state above is read live from the node that holds it.",
          } };
        }
      } catch { /* node unreachable: keep looking */ }
    }
    if (ctx.lsp.configured) {
      try {
        const delivery = await ctx.lsp.getPaymentDelivery(paymentHash);
        if (delivery) {
          return { status: 200, body: {
            paymentHash, kind: "App-held sale payment", found: true,
            storedStatus: delivery.status,
            recipientStatus: delivery.status === "succeeded" ? "Paid" : delivery.status,
            recipientConfirmed: delivery.status === "succeeded",
            recordedAt: new Date(Number(delivery.updatedAtMs)).toISOString(),
            note: "This payment landed in a shop app-held channel on the receiving service. The delivery record above is read live from that node. Fiber payments settle inside channels, off chain by design, so this hash does not appear in the CKB explorer.",
          } };
        }
      } catch { /* receiving service unreachable: fall through */ }
      try {
        const channel = await ctx.lsp.findChannel(paymentHash);
        if (channel) {
          return { status: 200, body: {
            paymentHash, kind: "App-held Fiber channel", found: true,
            channelState: channel.state, channelNode: "receiving service",
            recipientConfirmed: channel.state === "ChannelReady",
            note: "This hash names a shop app-held Fiber channel. The state above is read live from the receiving service node that holds it.",
          } };
        }
      } catch { /* receiving service unreachable: fall through */ }
    }
    fail(404, ErrorCode.NotFound, "No Rovlo payment or channel carries that hash.");
  }
  return { status: 200, body: {
    paymentHash,
    kind: kind || recorded?.kind || "Fiber payment",
    found: true,
    amountBaseUnits: amountBaseUnits ?? recorded?.amountBaseUnits ?? null,
    assetCode: assetCode ?? recorded?.assetCode ?? null,
    feeBaseUnits: feeBaseUnits ?? recorded?.feeBaseUnits ?? null,
    storedStatus: storedStatus ?? recorded?.recordedStatus ?? null,
    payerStatus, recipientStatus,
    recipientConfirmed:
      recipientStatus === "Paid" || storedStatus === "Paid" ||
      (recorded?.recordedStatus === "Paid" && !recipientStatus),
    recordedAt,
    evidence: recorded?.evidence ?? null,
    liveRead: Boolean(payerStatus || recipientStatus),
    note: "Fiber payments settle inside payment channels, off chain by design, so this hash does not appear in the CKB explorer. Paid is read from the receiving side, never from the sender alone. Where a live node read still answers it is shown above; recorded evidence is labelled recorded.",
  } };
}

// One payment, read from stored records and live node state. The
// caller must be a party to the sale or obligation behind it.
async function getPaymentHandler(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const paymentHash = ctx.params.paymentHash.toLowerCase();
  const settlement = getSettlementAttemptByHash(ctx.db, paymentHash);
  const refund = settlement ? undefined : getRefundAttemptByHash(ctx.db, paymentHash);
  const saleAttempt = settlement || refund ? undefined : getPaymentAttemptByHash(ctx.db, paymentHash);
  if (!settlement && !refund && !saleAttempt) {
    fail(404, ErrorCode.NotFound, "The requested record was not found.");
  }
  let relationshipId = "";
  let kind = "sale";
  if (settlement) {
    kind = "settlement";
    const obligation = getObligation(ctx.db, settlement.obligation_id) as ObligationRow;
    relationshipId = obligation.relationship_id;
  } else if (refund) {
    kind = "refund";
    const sale = getSale(ctx.db, refund.sale_id) as SaleRow;
    relationshipId = sale.relationship_id;
  } else if (saleAttempt) {
    const sale = getSale(ctx.db, saleAttempt.sale_id) as SaleRow;
    relationshipId = sale.relationship_id;
  }
  const relationship = getRelationship(ctx.db, relationshipId) as RelationshipRow;
  requireRelationshipRole(ctx, relationship, "party");
  const live: Record<string, unknown> = {};
  // An app-held sale payment was received on the retailer's tenant
  // channel. The backend merchant node never held that payment, so
  // the live read is the LSP node's delivery record alone: no
  // merchant-node payment or invoice lookup runs for it.
  const appHeldSale =
    kind === "sale" && saleAttempt
      ? (getSale(ctx.db, saleAttempt.sale_id) as SaleRow)
      : null;
  // Only the recorded app-held attempt reads from the LSP node.
  // An earlier backend-issued attempt on the same sale still
  // reads from the merchant node that issued it.
  if (appHeldSale && appHeldSale.receiving === "app-held" && appHeldSale.payment_hash === paymentHash) {
    live.payerStatus = null;
    live.invoiceStatus = null;
    if (ctx.lsp.configured) {
      try {
        const delivery = await ctx.lsp.getPaymentDelivery(paymentHash);
        live.invoiceStatus = delivery ? (delivery.status === "succeeded" ? "Paid" : delivery.status) : null;
        // A succeeded delivery proves the payer side completed,
        // the same derivation the stored attempt records.
        live.payerStatus = delivery?.status === "succeeded" ? "Success" : null;
        if (delivery) live.deliveryStatus = delivery.status;
      } catch {
        live.invoiceStatus = null;
      }
    }
  } else {
    try {
      const payment = await ctx.merchantClient.getPayment(paymentHash);
      live.payerStatus = payment.status;
      live.feeBaseUnits = payment.feeBaseUnits;
      if (payment.error) live.error = plainSettlementReason(new Error(payment.error));
    } catch {
      live.payerStatus = null;
    }
    const recipientClient = kind === "settlement" ? ctx.supplierClient : ctx.merchantClient;
    try {
      const invoice = await recipientClient.getInvoice(paymentHash);
      live.invoiceStatus = invoice.status;
    } catch {
      live.invoiceStatus = null;
    }
  }
  const stored = settlement
    ? settlementAttemptView(settlement)
    : refund
      ? refundAttemptView(refund)
      : {
          id: (saleAttempt as NonNullable<typeof saleAttempt>).id,
          saleId: (saleAttempt as NonNullable<typeof saleAttempt>).sale_id,
          paymentHash,
          payerStatus: (saleAttempt as NonNullable<typeof saleAttempt>).payer_status,
          invoiceStatus: (saleAttempt as NonNullable<typeof saleAttempt>).invoice_status,
          feeBaseUnits: (saleAttempt as NonNullable<typeof saleAttempt>).fee_base_units,
          error: (saleAttempt as NonNullable<typeof saleAttempt>).error,
          createdAt: (saleAttempt as NonNullable<typeof saleAttempt>).created_at,
        };
  return { status: 200, body: { paymentHash, kind, stored, live } };
}

async function cashPayment(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const { sale, relationship } = loadSaleRetailer(ctx, ctx.params.id);
  if (sale.payment_method !== "cash") {
    fail(409, ErrorCode.Conflict, "This sale does not take a cash payment.", { paymentMethod: sale.payment_method });
  }
  checkVersion(ctx.body, sale.version);
  if (!canTransitionSale(sale.status as never, "Paid")) {
    transitionConflict(sale.status, "Paid");
  }
  const prior = sale.status;
  const paidAt = nowIso();
  // The sale update, the payment attempt, and the obligation land in
  // one transaction that holds the write lock from the start, so
  // concurrent payments read balances that include every earlier
  // payment and the advance cap holds exactly.
  let updated = sale;
  withImmediateTransaction(ctx.db, () => {
    requireRelationshipLiveFresh(ctx, relationship.id);
    const fresh = getSale(ctx.db, sale.id) as SaleRow;
    checkVersion(ctx.body, fresh.version);
    if (!canTransitionSale(fresh.status as never, "Paid")) {
      transitionConflict(fresh.status, "Paid");
    }
    const freshPrior = fresh.status;
    fresh.status = "Paid";
    fresh.paid_at = paidAt;
    fresh.version += 1;
    updateSale(ctx.db, fresh);
    ctx.db
      .prepare(
        `INSERT INTO payment_attempts (id, sale_id, payment_hash, payer_status, invoice_status, fee_base_units, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(newId("att_"), fresh.id, `cash_${fresh.id}`, "Success", "Paid", "0", null, paidAt);
    appendAudit(ctx.db, {
      type: "sale.paid",
      saleId: fresh.id,
      relationshipId: relationship.id,
      actorId: merchant.id,
      priorState: freshPrior,
      newState: "Paid",
      data: { amount: fresh.amount_base_units, paymentMethod: "cash" },
    });
    assertSaleConsistent(ctx.db, fresh);
    processSalePaid(ctx.db, fresh, getRelationship(ctx.db, relationship.id) as RelationshipRow, merchant.id);
    updated = fresh;
  });
  return { status: 200, body: saleView(ctx.db, updated, null) };
}

// Refused app-held recordings leave an audit record, so probing
// and mismatch attempts are visible to both parties. The record
// carries the reason and the payment hash when one was read,
// never the invoice string. A failure to write it never changes
// the refusal itself.
function auditAppHeldRefusal(
  ctx: Context,
  sale: SaleRow,
  relationship: RelationshipRow,
  merchantId: string,
  reason: string,
  paymentHash?: string,
): void {
  try {
    withImmediateTransaction(ctx.db, () => {
      const fresh = ctx.db.prepare("SELECT status FROM relationships WHERE id = ?").get(relationship.id) as
        | { status: string }
        | undefined;
      if (fresh?.status === "Closed") return;
      appendAudit(ctx.db, {
        type: "sale.app_held_payment_rejected",
        saleId: sale.id,
        relationshipId: relationship.id,
        actorId: merchantId,
        data: { reason, ...(paymentHash ? { paymentHash } : {}) },
      });
    });
  } catch {
    console.error("App-held refusal audit could not be written.");
  }
}

function scriptsEqual(
  a: { codeHash: string; hashType: string; args: string } | undefined | null,
  b: { codeHash: string; hashType: string; args: string } | undefined | null,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.codeHash.toLowerCase() === b.codeHash.toLowerCase() &&
    a.hashType === b.hashType &&
    a.args.toLowerCase() === b.args.toLowerCase()
  );
}

// Records a payment the customer made to the retailer's own
// channel invoice. The app's report alone never marks a sale
// Paid: the service parses the invoice on the LSP node, binds
// amount, asset, payee, tenant, channel, and payment hash to the
// sale, and records Paid only when the node shows the payment
// delivered to the bound tenant's channel. That delivery read is
// the recipient side of the payment, the same standard backend
// settlement uses. Recording the same payment again returns the
// recorded state and never creates a second obligation.
async function recordAppHeldPayment(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  // The duplicate answer comes before the closed-relationship
  // guard: a payment recorded before closing still answers with
  // its recorded state afterward, and only a new recording
  // needs a live relationship.
  const { sale, relationship } = loadSaleParty(ctx, ctx.params.id);
  requireRelationshipRole(ctx, relationship, "retailer");
  const problems = validateAppHeldPaymentRequest(ctx.body);
  if (problems.length > 0) {
    fail(400, ErrorCode.ValidationError, "The app-held payment request is not valid.", { problems });
  }
  const invoice = ctx.body.invoice as string;
  const statedHash = (ctx.body.paymentHash as string | undefined)?.toLowerCase();
  const refuse = (
    status: number,
    code: ErrorCode,
    message: string,
    reason: string,
    paymentHash?: string,
    extra: Record<string, unknown> = {},
  ): never => {
    // A closed relationship takes no further writes, audit
    // events included: a refusal that lands after closing
    // answers plainly without touching the trail.
    const fresh = ctx.db.prepare("SELECT status FROM relationships WHERE id = ?").get(relationship.id) as
      | { status: string }
      | undefined;
    if (fresh?.status === "Closed") {
      return fail(409, ErrorCode.Conflict, "This relationship is closed.", { relationshipStatus: "Closed" });
    }
    auditAppHeldRefusal(ctx, sale, relationship, merchant.id, reason, paymentHash);
    return fail(status, code, message, { reason, ...extra });
  };
  const recordedState = (current: SaleRow): HandlerResult => {
    const obligation = receiptObligation(ctx.db, current.id);
    if (!obligation) {
      fail(500, ErrorCode.InternalError, "The recorded payment could not be read back.");
    }
    return {
      status: 200,
      body: { sale: saleView(ctx.db, current, null), obligation: obligationView(obligation as ObligationRow, undefined, obligationWaiting(ctx)) },
    };
  };
  if (sale.payment_method !== "fiber") {
    refuse(409, ErrorCode.Conflict, "This sale does not take a Fiber payment.", AppHeldPaymentReason.SaleNotFiber);
  }
  // A repeat recording that names the recorded hash returns the
  // recorded state without another node read. A refunded sale
  // keeps its recorded payment, so its replay answers the same
  // way; the refund stands beside the record, never erasing it.
  const recorded = sale.status === "Paid" || sale.status === "Refunded";
  if (recorded && sale.receiving === "app-held" && statedHash && statedHash === sale.payment_hash) {
    return recordedState(sale);
  }
  // On a closed relationship only the duplicate replay answers.
  // The invoice carries the hash, so a replay that omits the
  // stated hash still resolves: parse it (a read, not a write)
  // and compare against the recorded hash.
  if (relationship.status === "Closed") {
    if (recorded && sale.receiving === "app-held" && ctx.lsp.configured) {
      try {
        const replay = await ctx.lsp.parseInvoice(invoice);
        if (replay.paymentHash === sale.payment_hash && (!statedHash || statedHash === replay.paymentHash)) {
          return recordedState(sale);
        }
      } catch {
        // An unreadable replay on a closed relationship answers
        // as closed below, with no write of any kind.
      }
    }
    fail(409, ErrorCode.Conflict, "This relationship is closed.", { relationshipStatus: "Closed" });
  }
  if (!ctx.lsp.configured) {
    refuse(503, ErrorCode.InternalError, "App-held channels are not available on this server.", AppHeldPaymentReason.LspUnavailable);
  }
  const bound = getLspTenant(ctx.db, merchant.id);
  if (!bound?.tenant_id) {
    refuse(409, ErrorCode.Conflict, "This account has no app-held channel tenant yet.", AppHeldPaymentReason.TenantNotBound);
  }
  const tenantId = (bound as NonNullable<typeof bound>).tenant_id as string;
  let parsed: Awaited<ReturnType<typeof ctx.lsp.parseInvoice>> | undefined;
  try {
    parsed = await ctx.lsp.parseInvoice(invoice);
  } catch (error) {
    if (error instanceof LspError && error.kind === "rejected") {
      refuse(400, ErrorCode.ValidationError, "That invoice could not be read.", AppHeldPaymentReason.InvoiceUnreadable);
    }
    if (error instanceof LspError) {
      refuse(503, ErrorCode.InternalError, "The payment could not be checked right now. Try again shortly.", AppHeldPaymentReason.LspUnavailable);
    }
    console.error("App-held invoice read failed unexpectedly.");
    refuse(503, ErrorCode.InternalError, "The payment could not be checked right now. Try again shortly.", AppHeldPaymentReason.LspUnavailable);
  }
  const paymentHash = (parsed as NonNullable<typeof parsed>).paymentHash;
  if (statedHash && statedHash !== paymentHash) {
    refuse(400, ErrorCode.ValidationError, "The stated payment hash does not match the invoice.", AppHeldPaymentReason.PaymentHashMismatch, paymentHash);
  }
  if (recorded) {
    if (sale.receiving === "app-held" && sale.payment_hash === paymentHash) {
      return recordedState(sale);
    }
    if (sale.status === "Paid") {
      refuse(409, ErrorCode.Conflict, "This sale is already paid.", AppHeldPaymentReason.SaleAlreadyPaid, paymentHash);
    }
  }
  if (sale.status === "Cancelled" || sale.status === "Refunded") {
    refuse(409, ErrorCode.Conflict, "This sale can no longer be paid.", AppHeldPaymentReason.SaleNotPayable, paymentHash);
  }
  if ((parsed as NonNullable<typeof parsed>).amountBaseUnits !== sale.amount_base_units) {
    refuse(400, ErrorCode.ValidationError, "The invoice amount does not match the sale amount.", AppHeldPaymentReason.AmountMismatch, paymentHash);
  }
  const saleAsset = parseAsset(sale.asset_json);
  if (!scriptsEqual(saleAsset.udtTypeScript, (parsed as NonNullable<typeof parsed>).udtTypeScript)) {
    refuse(400, ErrorCode.ValidationError, "The invoice asset does not match the sale asset.", AppHeldPaymentReason.AssetMismatch, paymentHash);
  }
  const reused =
    getPaymentAttemptByHash(ctx.db, paymentHash) ??
    getSettlementAttemptByHash(ctx.db, paymentHash) ??
    getRefundAttemptByHash(ctx.db, paymentHash);
  if (reused && !("sale_id" in reused && reused.sale_id === sale.id)) {
    refuse(409, ErrorCode.Conflict, "That payment is already recorded on another record.", AppHeldPaymentReason.PaymentHashReused, paymentHash);
  }
  let tenant;
  try {
    tenant = await ctx.lsp.getTenant(tenantId);
  } catch (error) {
    if (error instanceof LspError) {
      refuse(503, ErrorCode.InternalError, "The payment could not be checked right now. Try again shortly.", AppHeldPaymentReason.LspUnavailable, paymentHash);
    }
    console.error("App-held tenant read failed unexpectedly.");
    refuse(503, ErrorCode.InternalError, "The payment could not be checked right now. Try again shortly.", AppHeldPaymentReason.LspUnavailable, paymentHash);
  }
  if (!tenant) {
    refuse(503, ErrorCode.InternalError, "The payment could not be checked right now. Try again shortly.", AppHeldPaymentReason.LspUnavailable, paymentHash);
  }
  const tenantRecord = tenant as NonNullable<typeof tenant>;
  // The node record must be the bound tenant itself, not another
  // tenant's record returned in its place.
  if (tenantRecord.tenantId !== tenantId) {
    refuse(409, ErrorCode.Conflict, "The channel tenant on the node does not match this account's tenant.", AppHeldPaymentReason.TenantMismatch, paymentHash);
  }
  // The stored invoice key refresh rides the recording
  // transaction below, after its live-relationship recheck, so
  // no write lands if the relationship closed during the node
  // reads.
  const pendingPubkeyRefresh =
    (bound as NonNullable<typeof bound>).invoice_pubkey !== tenantRecord.invoicePubkey
      ? tenantRecord.invoicePubkey
      : null;
  if ((parsed as NonNullable<typeof parsed>).payeePublicKey !== tenantRecord.invoicePubkey) {
    refuse(400, ErrorCode.ValidationError, "That invoice was not issued by this account's tenant.", AppHeldPaymentReason.PayeeMismatch, paymentHash);
  }
  let delivery;
  try {
    delivery = await ctx.lsp.getPaymentDelivery(paymentHash);
  } catch (error) {
    if (error instanceof LspError) {
      refuse(503, ErrorCode.InternalError, "The payment could not be checked right now. Try again shortly.", AppHeldPaymentReason.LspUnavailable, paymentHash);
    }
    console.error("App-held delivery read failed unexpectedly.");
    refuse(503, ErrorCode.InternalError, "The payment could not be checked right now. Try again shortly.", AppHeldPaymentReason.LspUnavailable, paymentHash);
  }
  if (!delivery) {
    refuse(409, ErrorCode.Conflict, "That payment has not landed on the channel yet.", AppHeldPaymentReason.PaymentNotDelivered, paymentHash, { retryable: true });
  }
  const deliveryRecord = delivery as NonNullable<typeof delivery>;
  if (deliveryRecord.tenantId !== tenantId) {
    refuse(409, ErrorCode.Conflict, "That payment was delivered to a different tenant.", AppHeldPaymentReason.TenantMismatch, paymentHash);
  }
  const channel = tenantRecord.channels.find((entry) => entry.channelId === deliveryRecord.channelId);
  if (!channel) {
    refuse(409, ErrorCode.Conflict, "That payment was delivered on a channel this tenant does not hold.", AppHeldPaymentReason.ChannelMismatch, paymentHash);
  }
  if (!scriptsEqual(saleAsset.udtTypeScript, (channel as NonNullable<typeof channel>).fundingUdtTypeScript)) {
    refuse(409, ErrorCode.Conflict, "That payment was delivered on a channel for a different asset.", AppHeldPaymentReason.ChannelAssetMismatch, paymentHash);
  }
  if (deliveryRecord.status === "failed") {
    refuse(409, ErrorCode.Conflict, "That payment failed before it landed.", AppHeldPaymentReason.PaymentFailed, paymentHash);
  }
  if (deliveryRecord.status !== "succeeded") {
    refuse(409, ErrorCode.Conflict, "That payment is still landing on the channel.", AppHeldPaymentReason.PaymentPending, paymentHash, { retryable: true });
  }
  const observedAt = new Date(Number(deliveryRecord.updatedAtMs)).toISOString();
  // The recording lands under the write lock with the sale re-read,
  // so a backend payment and an app-held recording can never both
  // settle the same sale: the second one reads Paid and returns or
  // refuses from the recorded state.
  const outcome = withImmediateTransaction(
    ctx.db,
    (): { kind: "recorded" | "duplicate" | "refused"; reason?: string; supersededHash?: string | null } => {
    const current = getSale(ctx.db, sale.id) as SaleRow;
    if (current.status === "Paid") {
      if (current.receiving === "app-held" && current.payment_hash === paymentHash) return { kind: "duplicate" };
      return { kind: "refused", reason: AppHeldPaymentReason.SaleAlreadyPaid };
    }
    requireRelationshipLiveFresh(ctx, relationship.id);
    if (pendingPubkeyRefresh) {
      setLspTenantInvoicePubkey(ctx.db, merchant.id, pendingPubkeyRefresh, nowIso());
    }
    if (current.status === "Cancelled" || current.status === "Refunded") {
      return { kind: "refused", reason: AppHeldPaymentReason.SaleNotPayable };
    }
    // The reuse check runs again under the write lock across
    // payment, settlement, and refund attempts, so two recordings
    // racing the same hash can never both land.
    const raced =
      getPaymentAttemptByHash(ctx.db, paymentHash) ??
      getSettlementAttemptByHash(ctx.db, paymentHash) ??
      getRefundAttemptByHash(ctx.db, paymentHash);
    if (raced && !("sale_id" in raced && raced.sale_id === sale.id)) {
      return { kind: "refused", reason: AppHeldPaymentReason.PaymentHashReused };
    }
    if (current.status === "Expired") {
      // A payment that landed before the backend invoice window
      // closed restores the sale first, the same boundary rule the
      // reconciler applies to backend invoices.
      current.status = "AwaitingPayment";
      current.version += 1;
      updateSaleRow(ctx.db, current);
      appendAudit(ctx.db, {
        type: "sale.restored",
        saleId: current.id,
        relationshipId: relationship.id,
        actorId: merchant.id,
        priorState: "Expired",
        newState: "AwaitingPayment",
        data: { paymentHash, receiving: "app-held" },
      });
    }
    const parsedExpiry = (parsed as { expiresAtMs: bigint | null }).expiresAtMs;
    // Terms confirmed while the node checks ran govern the
    // obligation, so the split reads the fresh relationship
    // row, the same reload the cash path performs. The backend
    // invoice this recording supersedes is the fresh row's
    // hash, captured here before the recording overwrites it.
    const freshRelationship = getRelationship(ctx.db, relationship.id) as RelationshipRow;
    const supersededHash = current.payment_hash;
    markAppHeldSalePaid(ctx.db, current, freshRelationship, merchant.id, {
      invoice,
      paymentHash,
      tenantId,
      channelId: deliveryRecord.channelId,
      observedAt,
      invoiceExpiresAt: parsedExpiry !== null ? new Date(Number(parsedExpiry)).toISOString() : null,
    });
    return { kind: "recorded", supersededHash };
  });
  if (outcome.kind === "refused") {
    refuse(
      409,
      ErrorCode.Conflict,
      outcome.reason === AppHeldPaymentReason.SaleAlreadyPaid
        ? "This sale is already paid."
        : outcome.reason === AppHeldPaymentReason.PaymentHashReused
          ? "That payment is already recorded on another record."
          : "This sale can no longer be paid.",
      outcome.reason as string,
      paymentHash,
    );
  }
  // The backend invoice the recording superseded is cancelled
  // on the merchant node at once; the reconciler keeps
  // cancelling from the attempt record until the node
  // confirms. Only the recording call does this: a duplicate
  // answer writes nothing, so a replay after close stays a
  // pure read of the recorded state.
  if (
    outcome.kind === "recorded" &&
    outcome.supersededHash &&
    outcome.supersededHash.toLowerCase() !== paymentHash.toLowerCase()
  ) {
    await settleOrphanInvoice(ctx, sale.id, outcome.supersededHash);
  }
  return recordedState(getSale(ctx.db, sale.id) as SaleRow);
}

const OBLIGATION_STATES: ObligationStatus[] = ["Due", "Pending", "Settled", "Disputed", "Adjusted", "Reversed", "Waived"];

async function listObligations(ctx: Context): Promise<HandlerResult> {
  const relationshipId = ctx.query.get("relationshipId");
  if (!relationshipId) {
    fail(400, ErrorCode.ValidationError, "The relationshipId query field is required.", { field: "relationshipId" });
  }
  loadRelationshipParty(ctx, relationshipId);
  const state = ctx.query.get("state");
  if (state !== null && !OBLIGATION_STATES.includes(state as ObligationStatus)) {
    fail(400, ErrorCode.ValidationError, "The state query field is not a known obligation state.", { field: "state" });
  }
  const page = parsePagination(ctx.query);
  const clause = cursorClause(page);
  const stateClause = state ? " AND state = ?" : "";
  const params: Array<string | number> = [relationshipId];
  if (state) params.push(state);
  params.push(...clause.params, page.limit + 1);
  const rows = ctx.db
    .prepare(
      `SELECT obligations.*, sales.amount_base_units AS sale_amount_base_units
       FROM obligations JOIN sales ON sales.id = obligations.sale_id
       WHERE obligations.relationship_id = ?${stateClause.replace("state", "obligations.state")}${clause.sql
         .replaceAll("created_at", "obligations.created_at")
         .replaceAll(" id", " obligations.id")}
       ORDER BY obligations.created_at, obligations.id LIMIT ?`,
    )
    .all(...params) as unknown as Array<ObligationRow & { sale_amount_base_units: string }>;
  return pageResult(rows, page.limit, (row) => obligationView(row, row.sale_amount_base_units, obligationWaiting(ctx)));
}

async function getObligationHandler(ctx: Context): Promise<HandlerResult> {
  const { obligation } = loadObligationParty(ctx, ctx.params.id);
  const events = ctx.db
    .prepare("SELECT * FROM audit_events WHERE sale_id = ? AND type LIKE 'obligation.%' ORDER BY created_at, id")
    .all(obligation.sale_id) as unknown as Parameters<typeof auditEventView>[0][];
  const history = events
    .filter((event) => {
      const data = JSON.parse(event.data_json) as Record<string, unknown>;
      return data.obligationId === obligation.id;
    })
    .map(auditEventView);
  const settlementAttempts = listSettlementAttempts(ctx.db, obligation.id).map(settlementAttemptView);
  // A live adjustment proposal rides on the detail response so
  // the app can show the proposed amount and who must answer. An
  // expired proposal no longer counts as pending and stays off.
  const pending = getPendingAdjustmentProposal(ctx.db, obligation.id, nowIso());
  return {
    status: 200,
    body: {
      ...obligationView(obligation, getSale(ctx.db, obligation.sale_id)?.amount_base_units, obligationWaiting(ctx)),
      ...(pending ? { pendingProposal: adjustmentProposalView(pending) } : {}),
      settlementAttempts,
      history,
    },
  };
}

function updateObligation(db: Db, obligation: ObligationRow): void {
  db.prepare("UPDATE obligations SET state = ?, version = ? WHERE id = ?").run(
    obligation.state,
    obligation.version,
    obligation.id,
  );
}

async function disputeObligation(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const { obligation, relationship } = loadObligationParty(ctx, ctx.params.id);
  requireRelationshipLive(relationship);
  requireNotInLargeSettlement(ctx, obligation.id);
  const reason = readString(ctx.body, "reason");
  checkVersion(ctx.body, obligation.version);
  if (!canTransitionObligation(obligation.state as never, "Disputed")) {
    transitionConflict(obligation.state, "Disputed");
  }
  let updated = obligation;
  withImmediateTransaction(ctx.db, () => {
    requireRelationshipLiveFresh(ctx, relationship.id);
    const fresh = getObligation(ctx.db, obligation.id) as ObligationRow;
    checkVersion(ctx.body, fresh.version);
    if (!canTransitionObligation(fresh.state as never, "Disputed")) {
      transitionConflict(fresh.state, "Disputed");
    }
    const prior = fresh.state;
    fresh.state = "Disputed";
    fresh.version += 1;
    updateObligation(ctx.db, fresh);
    appendAudit(ctx.db, {
      type: "obligation.disputed",
      saleId: fresh.sale_id,
      relationshipId: relationship.id,
      actorId: merchant.id,
      priorState: prior,
      newState: "Disputed",
      data: { obligationId: fresh.id, reason, amount: fresh.amount_base_units },
    });
    assertObligationConsistent(ctx.db, fresh);
    updated = fresh;
  });
  return { status: 200, body: obligationView(updated, undefined, obligationWaiting(ctx)) };
}

const ADJUSTABLE_STATES = ["Due", "Pending", "Disputed"];

// An adjustment changes an obligation amount by agreement. This
// endpoint records the proposal and confirms the proposing side.
// The obligation itself changes only when the other side confirms,
// so a one-sided proposal never moves a balance.
async function adjustObligation(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const { obligation, relationship } = loadObligationParty(ctx, ctx.params.id);
  requireRelationshipLive(relationship);
  requireNotInLargeSettlement(ctx, obligation.id);
  const newAmountRaw = ctx.body.newAmountBaseUnits;
  if (!isBaseUnits(newAmountRaw)) {
    fail(400, ErrorCode.ValidationError, "The newAmountBaseUnits field must be a whole number of base units.", {
      field: "newAmountBaseUnits",
    });
  }
  const reason = readString(ctx.body, "reason");
  checkVersion(ctx.body, obligation.version);
  if (!ADJUSTABLE_STATES.includes(obligation.state)) {
    transitionConflict(obligation.state, "Adjusted");
  }
  const originalAmount = BigInt(obligation.amount_base_units);
  const newAmount = BigInt(newAmountRaw as string);
  if (newAmount > originalAmount) {
    fail(400, ErrorCode.ValidationError, "The adjusted amount cannot pass the original amount.", {
      field: "newAmountBaseUnits",
    });
  }
  const proposal: AdjustmentProposalRow = {
    id: newId("adj_"),
    obligation_id: obligation.id,
    new_amount_base_units: newAmount.toString(),
    reason,
    proposed_by: merchant.id,
    supplier_confirmed: relationship.supplier_id === merchant.id ? 1 : 0,
    retailer_confirmed: relationship.retailer_id === merchant.id ? 1 : 0,
    status: "pending",
    new_obligation_id: null,
    created_at: nowIso(),
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    effective_at: null,
  };
  withImmediateTransaction(ctx.db, () => {
    requireRelationshipLiveFresh(ctx, relationship.id);
    const pending = getPendingAdjustmentProposal(ctx.db, obligation.id, nowIso());
    if (pending) {
      fail(409, ErrorCode.Conflict, "Another adjustment proposal for this obligation is still waiting for confirmation.", {
        proposalId: pending.id,
      });
    }
    ctx.db
      .prepare(
        `INSERT INTO adjustment_proposals (id, obligation_id, new_amount_base_units, reason, proposed_by,
           supplier_confirmed, retailer_confirmed, status, new_obligation_id, created_at, expires_at, effective_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        proposal.id,
        proposal.obligation_id,
        proposal.new_amount_base_units,
        proposal.reason,
        proposal.proposed_by,
        proposal.supplier_confirmed,
        proposal.retailer_confirmed,
        proposal.status,
        proposal.new_obligation_id,
        proposal.created_at,
        proposal.expires_at,
        proposal.effective_at,
      );
    appendAudit(ctx.db, {
      type: "obligation.adjustment_proposed",
      saleId: obligation.sale_id,
      relationshipId: relationship.id,
      actorId: merchant.id,
      data: {
        obligationId: obligation.id,
        proposalId: proposal.id,
        originalAmount: obligation.amount_base_units,
        newAmount: newAmount.toString(),
        reason,
      },
    });
  });
  return { status: 201, body: adjustmentProposalView(proposal) };
}

// The other side confirms the proposal. Once both sides have
// confirmed, the adjustment applies in one transaction: the
// original obligation becomes Adjusted and a remainder obligation
// carries the agreed amount, due on the original date under the
// original terms. An agreed amount of 0 leaves a Waived remainder.
async function confirmAdjustmentProposal(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const { obligation, relationship } = loadObligationParty(ctx, ctx.params.id);
  requireRelationshipLive(relationship);
  const proposal = getAdjustmentProposal(ctx.db, ctx.params.proposalId);
  if (!proposal || proposal.obligation_id !== obligation.id) {
    fail(404, ErrorCode.NotFound, "The requested record was not found.");
  }
  const found = proposal as AdjustmentProposalRow;
  if (found.status === "applied") {
    fail(409, ErrorCode.Conflict, "This adjustment proposal has already been applied.", { proposalId: found.id });
  }
  const callerIsSupplier = relationship.supplier_id === merchant.id;
  const callerConfirmed = callerIsSupplier ? found.supplier_confirmed === 1 : found.retailer_confirmed === 1;
  if (callerConfirmed) {
    // The proposing side confirming again changes nothing.
    return { status: 200, body: adjustmentProposalView(found) };
  }
  withImmediateTransaction(ctx.db, () => {
    requireRelationshipLiveFresh(ctx, relationship.id);
    // The apply step rests on rows re-read under the write lock.
    const currentProposal = getAdjustmentProposal(ctx.db, found.id) as AdjustmentProposalRow;
    const currentObligation = getObligation(ctx.db, obligation.id) as ObligationRow;
    if (currentProposal.status === "applied") {
      fail(409, ErrorCode.Conflict, "This adjustment proposal has already been applied.", { proposalId: found.id });
    }
    if (isProposalExpired(currentProposal.expires_at, new Date())) {
      fail(409, ErrorCode.Conflict, "This adjustment proposal has expired. Propose the adjustment again.", { proposalId: found.id });
    }
    if (!ADJUSTABLE_STATES.includes(currentObligation.state)) {
      transitionConflict(currentObligation.state, "Adjusted");
    }
    if (callerIsSupplier) currentProposal.supplier_confirmed = 1;
    else currentProposal.retailer_confirmed = 1;
    const newAmount = BigInt(currentProposal.new_amount_base_units);
    const prior = currentObligation.state;
    currentObligation.state = "Adjusted";
    currentObligation.version += 1;
    updateObligation(ctx.db, currentObligation);
    const remainder: ObligationRow = {
      id: newId("obl_"),
      relationship_id: currentObligation.relationship_id,
      sale_id: currentObligation.sale_id,
      amount_base_units: newAmount.toString(),
      asset_json: currentObligation.asset_json,
      state: newAmount > 0n ? "Due" : "Waived",
      pending_reason: null,
      settlement_payment_hash: null,
      settlement_proof_json: null,
      reversal_reason: null,
      share_reason: null,
      float_protection_base_units: currentObligation.float_protection_base_units,
      supplier_share_bps: currentObligation.supplier_share_bps,
      // The remainder is an agreed part of the original share, so
      // the original debt figures do not describe it and are not
      // copied onto it.
      debt_before_base_units: null,
      debt_after_settlement_base_units: null,
      due_at: currentObligation.due_at,
      terms_version: currentObligation.terms_version,
      version: 1,
      created_at: nowIso(),
    };
    insertObligation(ctx.db, remainder);
    currentProposal.status = "applied";
    currentProposal.new_obligation_id = remainder.id;
    currentProposal.effective_at = nowIso();
    ctx.db
      .prepare(
        "UPDATE adjustment_proposals SET supplier_confirmed = ?, retailer_confirmed = ?, status = ?, new_obligation_id = ?, effective_at = ? WHERE id = ?",
      )
      .run(
        currentProposal.supplier_confirmed,
        currentProposal.retailer_confirmed,
        currentProposal.status,
        currentProposal.new_obligation_id,
        currentProposal.effective_at,
        currentProposal.id,
      );
    appendAudit(ctx.db, {
      type: "obligation.adjusted",
      saleId: currentObligation.sale_id,
      relationshipId: relationship.id,
      actorId: merchant.id,
      priorState: prior,
      newState: "Adjusted",
      data: {
        obligationId: currentObligation.id,
        proposalId: currentProposal.id,
        originalAmount: currentObligation.amount_base_units,
        newAmount: newAmount.toString(),
        reason: currentProposal.reason,
        newObligationId: remainder.id,
      },
    });
    appendAudit(ctx.db, {
      type: "obligation.created",
      saleId: currentObligation.sale_id,
      relationshipId: relationship.id,
      actorId: merchant.id,
      newState: remainder.state,
      data: {
        obligationId: remainder.id,
        amount: newAmount.toString(),
        adjustedFrom: currentObligation.id,
        proposalId: currentProposal.id,
      },
    });
    assertObligationConsistent(ctx.db, currentObligation);
    assertObligationConsistent(ctx.db, remainder);
    Object.assign(found, currentProposal);
  });
  return { status: 200, body: adjustmentProposalView(found) };
}

async function getReceipt(ctx: Context): Promise<HandlerResult> {
  const { sale } = loadSaleParty(ctx, ctx.params.saleId);
  if (sale.status !== "Paid" && sale.status !== "Refunded") {
    fail(404, ErrorCode.NotFound, "No receipt exists for this sale yet.");
  }
  let chainHash = "";
  try {
    chainHash = await ctx.readChainHash();
  } catch {
    chainHash = "";
  }
  if (!chainHash) {
    fail(503, ErrorCode.InternalError, "The chain identity is unavailable. Try again.");
  }
  const receipt = buildReceipt(ctx.db, sale, chainHash, obligationWaiting(ctx));
  const problems = validateReceipt(receipt);
  if (problems.length > 0) {
    console.error(`Receipt validation failed for ${sale.id}: ${problems.join(", ")}`);
    fail(500, ErrorCode.InternalError, "The receipt could not be built.");
  }
  return { status: 200, body: receipt };
}

// Receipts for one relationship, newest first: every Paid or
// Refunded sale carries one, built the same way the single
// receipt read builds it.
async function listReceipts(ctx: Context): Promise<HandlerResult> {
  const relationshipId = ctx.query.get("relationshipId");
  if (!relationshipId) {
    fail(400, ErrorCode.ValidationError, "The relationshipId query field is required.", { field: "relationshipId" });
  }
  loadRelationshipParty(ctx, relationshipId);
  const page = parsePagination(ctx.query);
  const clause = descCursorClause(page);
  const rows = ctx.db
    .prepare(
      `SELECT * FROM sales WHERE relationship_id = ? AND status IN ('Paid', 'Refunded')${clause.sql} ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(relationshipId, ...clause.params, page.limit + 1) as unknown as SaleRow[];
  let chainHash = "";
  try {
    chainHash = await ctx.readChainHash();
  } catch {
    chainHash = "";
  }
  if (!chainHash) {
    fail(503, ErrorCode.InternalError, "The chain identity is unavailable. Try again.");
  }
  return pageResult(rows, page.limit, (row) => {
    const receipt = buildReceipt(ctx.db, row, chainHash, obligationWaiting(ctx));
    const problems = validateReceipt(receipt);
    if (problems.length > 0) {
      console.error(`Receipt validation failed for ${row.id}: ${problems.join(", ")}`);
      fail(500, ErrorCode.InternalError, "The receipt could not be built.");
    }
    return receipt;
  });
}

async function getPublicConfig(ctx: Context): Promise<HandlerResult> {
  return {
    status: 200,
    body: { network: ctx.config.network, explorerBaseUrl: ctx.config.explorerBaseUrl },
  };
}

async function listAuditEvents(ctx: Context): Promise<HandlerResult> {
  const relationshipId = ctx.query.get("relationshipId");
  const saleId = ctx.query.get("saleId");
  if (!relationshipId && !saleId) {
    fail(400, ErrorCode.ValidationError, "A relationshipId or saleId query field is required.", {
      field: "relationshipId",
    });
  }
  const filters: string[] = [];
  const params: Array<string | number> = [];
  if (relationshipId) {
    loadRelationshipParty(ctx, relationshipId);
    filters.push("relationship_id = ?");
    params.push(relationshipId);
  }
  if (saleId) {
    loadSaleParty(ctx, saleId);
    filters.push("sale_id = ?");
    params.push(saleId);
  }
  const page = parsePagination(ctx.query);
  const clause = cursorClause(page);
  params.push(...clause.params, page.limit + 1);
  const rows = ctx.db
    .prepare(`SELECT * FROM audit_events WHERE ${filters.join(" AND ")}${clause.sql} ORDER BY created_at, id LIMIT ?`)
    .all(...params) as unknown as Parameters<typeof auditEventView>[0][];
  return pageResult(rows, page.limit, auditEventView);
}

// API keys and webhook subscriptions. Both creates return a secret
// once and store only its hash. Neither response is stored for
// idempotency replay, so a secret can never be read back from a
// stored response; a repeat create makes a fresh secret instead.

async function createApiKey(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const label = readString(ctx.body, "label").trim();
  if (label.length > 80) {
    fail(400, ErrorCode.ValidationError, "The label field must be at most 80 characters.", { field: "label" });
  }
  const problems = validateApiScopes(ctx.body.scopes);
  if (problems.length > 0) {
    fail(400, ErrorCode.ValidationError, "The scopes are not valid.", { field: "scopes", problems });
  }
  const scopes = ctx.body.scopes as string[];
  const secret = createApiKeySecret();
  const key: ApiKeyRow = {
    id: newId("key_"),
    merchant_id: merchant.id,
    label,
    key_hash: sha256Hex(secret),
    key_prefix: secret.slice(0, 12),
    scopes_json: JSON.stringify(scopes),
    created_at: nowIso(),
    last_used_at: null,
    revoked_at: null,
  };
  withTransaction(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO api_keys (id, merchant_id, label, key_hash, key_prefix, scopes_json, created_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(key.id, key.merchant_id, key.label, key.key_hash, key.key_prefix, key.scopes_json, key.created_at, key.last_used_at, key.revoked_at);
    appendAudit(ctx.db, {
      type: "api_key.created",
      actorId: merchant.id,
      data: { apiKeyId: key.id, label, scopes },
    });
  });
  return { status: 201, body: { ...apiKeyView(key), secret } };
}

// Revocation takes effect for every later request. A request that
// was already in flight when the revocation landed may complete;
// no request that starts afterwards can use the key. Revoking an
// already revoked key returns the same record.
async function revokeApiKey(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const key = getApiKey(ctx.db, ctx.params.id);
  if (!key || key.merchant_id !== merchant.id) {
    fail(404, ErrorCode.NotFound, "The requested record was not found.");
  }
  const found = key as ApiKeyRow;
  if (!found.revoked_at) {
    found.revoked_at = nowIso();
    withTransaction(ctx.db, () => {
      ctx.db.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ?").run(found.revoked_at, found.id);
      appendAudit(ctx.db, {
        type: "api_key.revoked",
        actorId: merchant.id,
        data: { apiKeyId: found.id },
      });
    });
  }
  return { status: 200, body: apiKeyView(found) };
}

// The caller's own keys, revoked ones included so the record of
// what existed stays readable. A key view never carries a secret
// or its hash.
async function listApiKeys(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const page = parsePagination(ctx.query);
  const clause = cursorClause(page);
  const rows = ctx.db
    .prepare(`SELECT * FROM api_keys WHERE merchant_id = ?${clause.sql} ORDER BY created_at, id LIMIT ?`)
    .all(merchant.id, ...clause.params, page.limit + 1) as unknown as ApiKeyRow[];
  return pageResult(rows, page.limit, apiKeyView);
}

async function createWebhook(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const problems = validateWebhookEvents(ctx.body.events);
  if (problems.length > 0) {
    fail(400, ErrorCode.ValidationError, "The events are not valid.", { field: "events", problems });
  }
  const urlRaw = ctx.body.url;
  if (typeof urlRaw !== "string" || urlRaw.trim().length === 0) {
    fail(400, ErrorCode.ValidationError, "The url field is required.", { field: "url" });
  }
  const urlText = (urlRaw as string).trim();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlText);
  } catch {
    fail(400, ErrorCode.ValidationError, "The url field is not a valid address.", { field: "url" });
  }
  const found = parsedUrl as URL;
  const hostname = found.hostname.replace(/^\[|\]$/g, "");
  // Loopback receivers over plain http are accepted only under the
  // loopback setting. Every other address must satisfy the contract
  // address rules and resolve to a public network.
  const loopbackAllowed =
    ctx.config.webhookAllowLoopback &&
    isLoopbackHostname(hostname) &&
    (found.protocol === "http:" || found.protocol === "https:") &&
    found.username.length === 0 &&
    found.password.length === 0;
  if (!loopbackAllowed) {
    const urlProblems = validateWebhookUrl(urlText);
    if (urlProblems.length > 0) {
      fail(400, ErrorCode.ValidationError, "The url field is not valid.", { field: "url", problems: urlProblems });
    }
  }
  const refusal = await webhookAddressRefusal(hostname, ctx.config.webhookAllowLoopback);
  if (refusal) {
    fail(400, ErrorCode.ValidationError, "The url field points to an address that cannot receive webhooks.", {
      field: "url",
    });
  }
  const events = ctx.body.events as string[];
  const secret = `whsec_${randomBytes(32).toString("hex")}`;
  const subscription: WebhookSubscriptionRow = {
    id: newId("whs_"),
    merchant_id: merchant.id,
    url: urlText,
    secret_hash: sha256Hex(secret),
    events_json: JSON.stringify(events),
    created_at: nowIso(),
    disabled_at: null,
  };
  withTransaction(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO webhook_subscriptions (id, merchant_id, url, secret_hash, events_json, created_at, disabled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(subscription.id, subscription.merchant_id, subscription.url, subscription.secret_hash, subscription.events_json, subscription.created_at, subscription.disabled_at);
    appendAudit(ctx.db, {
      type: "webhook.created",
      actorId: merchant.id,
      data: { subscriptionId: subscription.id, url: subscription.url, events },
    });
  });
  return { status: 201, body: { ...webhookSubscriptionView(subscription), secret } };
}

// The caller's own subscriptions, disabled ones included with
// their disable stamp. A subscription view never carries a secret
// or its hash.
async function listWebhooks(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const page = parsePagination(ctx.query);
  const clause = cursorClause(page);
  const rows = ctx.db
    .prepare(`SELECT * FROM webhook_subscriptions WHERE merchant_id = ?${clause.sql} ORDER BY created_at, id LIMIT ?`)
    .all(merchant.id, ...clause.params, page.limit + 1) as unknown as WebhookSubscriptionRow[];
  return pageResult(rows, page.limit, webhookSubscriptionView);
}

// Disabling stops new deliveries and closes the pending ones
// without sending. The record stands with its disable stamp, and
// disabling again returns the same record.
async function disableWebhook(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const subscription = getWebhookSubscription(ctx.db, ctx.params.id);
  if (!subscription || subscription.merchant_id !== merchant.id) {
    fail(404, ErrorCode.NotFound, "The requested record was not found.");
  }
  const found = subscription as WebhookSubscriptionRow;
  let result = found;
  withImmediateTransaction(ctx.db, () => {
    const fresh = getWebhookSubscription(ctx.db, found.id) as WebhookSubscriptionRow;
    if (fresh.disabled_at) {
      result = fresh;
      return;
    }
    fresh.disabled_at = nowIso();
    ctx.db.prepare("UPDATE webhook_subscriptions SET disabled_at = ? WHERE id = ?").run(fresh.disabled_at, fresh.id);
    ctx.db
      .prepare(
        "UPDATE webhook_deliveries SET status = 'failed', last_error = 'The subscription was disabled.' WHERE subscription_id = ? AND status = 'pending'",
      )
      .run(fresh.id);
    appendAudit(ctx.db, {
      type: "webhook.disabled",
      actorId: merchant.id,
      data: { subscriptionId: fresh.id },
    });
    result = fresh;
  });
  return { status: 200, body: webhookSubscriptionView(result) };
}

// App-held receiving channels. The configuration endpoint serves
// network values generated from the LSP node's own configuration.
// Registration binds one tenant identity to the signed-in merchant
// and returns a fresh access token. The token is never stored, and
// the response is never kept for idempotency replay.

function requireLsp(ctx: Context): LspService {
  if (!ctx.lsp.configured) {
    fail(503, ErrorCode.InternalError, "App-held channels are not available on this server.");
  }
  return ctx.lsp;
}

// Liquidity health, read live on every call. The hub section
// lists every hub channel, including the public relay channel,
// with balances from the hub node and funding cell capacity
// from the chain. The receiving service section carries
// aggregates only. A section that cannot be read answers
// unreachable with empty figures, never zeros dressed as a
// reading, and the other section still answers.
async function getLiquidity(ctx: Context): Promise<HandlerResult> {
  caller(ctx);
  const [merchantInfo, supplierInfo, hubInfo] = await Promise.all([
    ctx.merchantClient.nodeInfo().catch(() => null),
    ctx.supplierClient.nodeInfo().catch(() => null),
    ctx.hubClient.nodeInfo().catch(() => null),
  ]);
  let receivingService: LiquidityResponse["receivingService"] = unreachableReceivingService();
  let receivingPubkey: string | undefined;
  if (hubInfo && ctx.lsp.configured) {
    try {
      const aggregate = await ctx.lsp.liquidityAggregate(hubInfo.pubkey);
      receivingPubkey = aggregate.nodePublicKey;
      receivingService = {
        reachable: true,
        readyChannels: aggregate.readyChannels,
        aggregateOutbound: aggregate.aggregateOutbound,
        routeToHubOutbound: aggregate.routeToHubOutbound,
        routeAlertLineBaseUnits: ROUTE_ALERT_LINE_BASE_UNITS,
        routeCriticalLineBaseUnits: ROUTE_CRITICAL_LINE_BASE_UNITS,
        routeState: routeStateFor(aggregate.routeRvdOutboundBaseUnits),
      };
    } catch {
      receivingService = unreachableReceivingService();
    }
  }
  let hub: LiquidityResponse["hub"] = unreachableHub();
  try {
    const channels = await ctx.hubClient.listChannelDetails();
    const capacities = new Map<string, string | null>();
    await Promise.all(
      channels.map(async (channel) => {
        capacities.set(
          channel.channelId,
          await readCellCapacity(ctx.config.ckbRpcUrl, channel.channelOutpoint),
        );
      }),
    );
    hub = hubSection(channels, capacities, {
      merchant: merchantInfo?.pubkey,
      supplier: supplierInfo?.pubkey,
      receivingService: receivingPubkey,
    });
  } catch {
    hub = unreachableHub();
  }
  const body: LiquidityResponse = {
    checkedAt: nowIso(),
    retailerAlertLineBaseUnits: RETAILER_ALERT_LINE_BASE_UNITS,
    hub,
    receivingService,
  };
  if (validateLiquidityResponse(body).length > 0) {
    fail(503, ErrorCode.InternalError, "Liquidity health is not available right now.");
  }
  // A low or critical route queues the caller's liquidity
  // alert from this live read, at most once per cooldown. The
  // queue never fails the read: the panel answer stands either
  // way and the sender worker delivers from the outbox.
  try {
    const routeRvd = receivingService.routeToHubOutbound.find((total) => total.assetCode === "RVD");
    queueLiquidityLow(
      ctx.db,
      caller(ctx).id,
      receivingService.routeState,
      routeRvd ? routeRvd.outboundBaseUnits : null,
    );
  } catch (error) {
    console.error("Liquidity push queue failed:", error);
  }
  return { status: 200, headers: { "Cache-Control": "no-store" }, body };
}

// Records an inbound top-up request for the operator. The
// amounts are the retailer's own channel read, stated by the
// app; the service checks them against the alert line and
// records the request. Recording never clears the alert: the
// alert clears only when a fresh channel read shows inbound at
// or above the line, and the answer says exactly that.
async function createLiquidityTopUpRequest(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const read = (field: string): string => {
    const value = ctx.body[field];
    if (!isBaseUnits(value)) {
      fail(400, ErrorCode.ValidationError, `The ${field} field must be whole base units.`, { field });
    }
    return value as string;
  };
  const inboundBaseUnits = read("inboundBaseUnits");
  const alertLineBaseUnits = read("alertLineBaseUnits");
  const requestedTopUpBaseUnits = read("requestedTopUpBaseUnits");
  if (alertLineBaseUnits !== RETAILER_ALERT_LINE_BASE_UNITS) {
    fail(400, ErrorCode.ValidationError, "The alert line does not match the service alert line.", {
      field: "alertLineBaseUnits",
    });
  }
  const inbound = BigInt(inboundBaseUnits);
  const line = BigInt(alertLineBaseUnits);
  if (inbound >= line) {
    fail(400, ErrorCode.ValidationError, "Inbound is already at or above the alert line, so no top-up is needed.", {
      field: "inboundBaseUnits",
    });
  }
  const minimumToClear = line - inbound;
  if (BigInt(requestedTopUpBaseUnits) < minimumToClear) {
    fail(400, ErrorCode.ValidationError, "The requested top-up is under the minimum that clears the alert.", {
      field: "requestedTopUpBaseUnits",
      minimumToClearBaseUnits: minimumToClear.toString(),
    });
  }
  const record: LiquidityTopUpRecord = {
    id: newId("topup_"),
    merchantId: merchant.id,
    inboundBaseUnits,
    alertLineBaseUnits,
    requestedTopUpBaseUnits,
    minimumToClearBaseUnits: minimumToClear.toString(),
    state: "requested",
    createdAt: nowIso(),
  };
  if (validateLiquidityTopUpRecord(record).length > 0) {
    fail(503, ErrorCode.InternalError, "The top-up request could not be recorded right now.");
  }
  appendAudit(ctx.db, {
    type: "liquidity.top_up_requested",
    actorId: merchant.id,
    data: {
      requestId: record.id,
      inboundBaseUnits,
      alertLineBaseUnits,
      requestedTopUpBaseUnits,
      minimumToClearBaseUnits: record.minimumToClearBaseUnits,
    },
  });
  return { status: 201, headers: { "Cache-Control": "no-store" }, body: record };
}


// Web push notifications. Every push call acts on the signed-in
// merchant's own devices and preferences, so all of them are
// session-only owner calls and an API key can never subscribe
// or silence a device.

async function getPushConfig(ctx: Context): Promise<HandlerResult> {
  caller(ctx);
  const body = pushConfigView(ctx.config);
  if (validatePushConfig(body).length > 0) {
    fail(503, ErrorCode.InternalError, "Push notifications are not available on this server.");
  }
  return { status: 200, headers: { "Cache-Control": "no-store" }, body };
}

async function getPushPreferences(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const body = pushPreferencesView(ctx.db, merchant.id);
  if (validatePushPreferences(body).length > 0) {
    fail(503, ErrorCode.InternalError, "Push preferences are not available right now.");
  }
  return { status: 200, headers: { "Cache-Control": "no-store" }, body };
}

async function putPushPreferences(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const problems = validatePushPreferencesUpdate(ctx.body);
  if (problems.length > 0) {
    fail(400, ErrorCode.ValidationError, "The push preferences are not valid.", { problems });
  }
  const body = updatePushPreferences(ctx.db, merchant.id, ctx.body as PushPreferencesUpdate);
  if (validatePushPreferences(body).length > 0) {
    fail(503, ErrorCode.InternalError, "Push preferences are not available right now.");
  }
  return { status: 200, headers: { "Cache-Control": "no-store" }, body };
}

async function createPushSubscription(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const problems = validatePushSubscriptionRequest(ctx.body);
  if (problems.length > 0) {
    fail(400, ErrorCode.ValidationError, "The push subscription is not valid.", { problems });
  }
  const request = ctx.body as unknown as PushSubscriptionRequest;
  const created = upsertPushSubscription(ctx.db, merchant.id, {
    endpoint: request.endpoint,
    keys: { p256dh: request.keys.p256dh, auth: request.keys.auth },
  });
  return {
    status: created ? 201 : 200,
    headers: { "Cache-Control": "no-store" },
    body: { subscribed: true, subscribedDevices: pushPreferencesView(ctx.db, merchant.id).subscribedDevices },
  };
}

async function deletePushSubscriptionHandler(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  const problems = validatePushSubscriptionDeleteRequest(ctx.body);
  if (problems.length > 0) {
    fail(400, ErrorCode.ValidationError, "The push subscription is not valid.", { problems });
  }
  deletePushSubscription(ctx.db, merchant.id, ctx.body.endpoint as string);
  return {
    status: 200,
    headers: { "Cache-Control": "no-store" },
    body: { subscribed: false, subscribedDevices: pushPreferencesView(ctx.db, merchant.id).subscribedDevices },
  };
}

// Sends the test message to the caller's own devices and
// reports the count each way. With push not configured the
// answer is 503, never a sent count nothing stands behind.
async function sendPushTest(ctx: Context): Promise<HandlerResult> {
  const merchant = caller(ctx);
  if (!ctx.pushSender && ctx.config.pushCapturePath.length === 0 && !pushEnabled(ctx.config)) {
    fail(503, ErrorCode.InternalError, "Push notifications are not available on this server.");
  }
  const result = await notifyMerchant(
    ctx.db,
    ctx.config,
    merchant.id,
    "test",
    {
      kind: "test",
      title: "Rovlo notifications are on",
      body: "This is a test notification from Rovlo. Sale and advance updates will arrive here.",
      url: "/#/retailer",
      tag: "push-test",
    },
    ctx.pushSender,
  );
  const body = { sent: result.sent, failed: result.failed };
  if (validatePushTestResult(body).length > 0) {
    fail(503, ErrorCode.InternalError, "The test notification could not be sent.");
  }
  return { status: 200, headers: { "Cache-Control": "no-store" }, body };
}

async function getLspConfig(ctx: Context): Promise<HandlerResult> {
  caller(ctx);
  return lspConfigResult(ctx);
}

// The network configuration answer, shared by the signed-in
// endpoint and the trial endpoint. Each caller checks its own
// credential first; this reads the node and validates the
// answer the same way for both.
async function lspConfigResult(ctx: Context): Promise<HandlerResult> {
  const lsp = requireLsp(ctx);
  let config;
  try {
    config = await lsp.networkConfig();
  } catch (error) {
    if (error instanceof LspError) {
      fail(503, ErrorCode.InternalError, "The LSP network configuration is not available right now.");
    }
    throw error;
  }
  const problems = validateLspNetworkConfig(config);
  if (problems.length > 0) {
    fail(503, ErrorCode.InternalError, "The LSP network configuration is not available right now.");
  }
  // The configuration is generated from the running node on every
  // call and must never be served stale from a cache.
  return { status: 200, headers: { "Cache-Control": "no-store" }, body: config };
}

// Registration for one merchant runs one call at a time. The node
// call sits between the binding read and the binding write, so
// concurrent first registrations are serialized here; the second
// call then sees the first call's binding and follows the normal
// refresh or conflict path instead of racing the insert.
const lspRegistrationChains = new Map<string, Promise<unknown>>();

async function registerLspTenant(ctx: Context): Promise<HandlerResult> {
  return registerMerchantLspTenant(ctx, caller(ctx));
}

// One tenant binding store: the merchant table or the
// customer wallet table. Registration rules are one set for
// both owners, and an identity bound in either table can
// never bind in the other, so a shop tenant and a customer
// tenant cannot be split or taken over across the counter.
interface LspTenantBinding {
  ownerId: string;
  tenantId: string | null;
  rootSignerPubkey: string;
  invoicePubkey: string | null;
}

interface LspTenantStore {
  ownerLabel: string;
  mismatchMessage: string;
  getByOwner(ctx: Context, ownerId: string): LspTenantBinding | undefined;
  getByPubkey(ctx: Context, rootSignerPubkey: string): LspTenantBinding | undefined;
  getByTenantId(ctx: Context, tenantId: string): LspTenantBinding | undefined;
  insertReservation(ctx: Context, ownerId: string, rootSignerPubkey: string, now: string): void;
  deleteReservation(ctx: Context, ownerId: string): void;
  complete(ctx: Context, ownerId: string, tenantId: string, invoicePubkey: string, now: string): void;
  setInvoicePubkey(ctx: Context, ownerId: string, invoicePubkey: string, now: string): void;
}

const merchantTenantStore: LspTenantStore = {
  ownerLabel: "merchant",
  mismatchMessage: "This merchant already has a different tenant identity.",
  getByOwner(ctx, ownerId) {
    const row = getLspTenant(ctx.db, ownerId);
    return row
      ? { ownerId: row.merchant_id, tenantId: row.tenant_id, rootSignerPubkey: row.root_signer_pubkey, invoicePubkey: row.invoice_pubkey }
      : undefined;
  },
  getByPubkey(ctx, rootSignerPubkey) {
    const row = getLspTenantByPubkey(ctx.db, rootSignerPubkey);
    if (row) return { ownerId: row.merchant_id, tenantId: row.tenant_id, rootSignerPubkey: row.root_signer_pubkey, invoicePubkey: row.invoice_pubkey };
    const customer = getCustomerLspTenantByPubkey(ctx.db, rootSignerPubkey);
    return customer
      ? { ownerId: customer.customer_wallet_id, tenantId: customer.tenant_id, rootSignerPubkey: customer.root_signer_pubkey, invoicePubkey: customer.invoice_pubkey }
      : undefined;
  },
  getByTenantId(ctx, tenantId) {
    const row = getLspTenantByTenantId(ctx.db, tenantId);
    if (row) return { ownerId: row.merchant_id, tenantId: row.tenant_id, rootSignerPubkey: row.root_signer_pubkey, invoicePubkey: row.invoice_pubkey };
    const customer = getCustomerLspTenantByTenantId(ctx.db, tenantId);
    return customer
      ? { ownerId: customer.customer_wallet_id, tenantId: customer.tenant_id, rootSignerPubkey: customer.root_signer_pubkey, invoicePubkey: customer.invoice_pubkey }
      : undefined;
  },
  insertReservation(ctx, ownerId, rootSignerPubkey, now) {
    insertLspTenantReservation(ctx.db, ownerId, rootSignerPubkey, now);
  },
  deleteReservation(ctx, ownerId) {
    deleteLspTenantReservation(ctx.db, ownerId);
  },
  complete(ctx, ownerId, tenantId, invoicePubkey, now) {
    completeLspTenant(ctx.db, ownerId, tenantId, invoicePubkey, now);
  },
  setInvoicePubkey(ctx, ownerId, invoicePubkey, now) {
    setLspTenantInvoicePubkey(ctx.db, ownerId, invoicePubkey, now);
  },
};

const customerTenantStore: LspTenantStore = {
  ownerLabel: "customer wallet",
  mismatchMessage: "This wallet already has a different channel identity.",
  getByOwner(ctx, ownerId) {
    const row = getCustomerLspTenant(ctx.db, ownerId);
    return row
      ? { ownerId: row.customer_wallet_id, tenantId: row.tenant_id, rootSignerPubkey: row.root_signer_pubkey, invoicePubkey: row.invoice_pubkey }
      : undefined;
  },
  getByPubkey(ctx, rootSignerPubkey) {
    const row = getCustomerLspTenantByPubkey(ctx.db, rootSignerPubkey);
    if (row) return { ownerId: row.customer_wallet_id, tenantId: row.tenant_id, rootSignerPubkey: row.root_signer_pubkey, invoicePubkey: row.invoice_pubkey };
    const merchant = getLspTenantByPubkey(ctx.db, rootSignerPubkey);
    return merchant
      ? { ownerId: merchant.merchant_id, tenantId: merchant.tenant_id, rootSignerPubkey: merchant.root_signer_pubkey, invoicePubkey: merchant.invoice_pubkey }
      : undefined;
  },
  getByTenantId(ctx, tenantId) {
    const row = getCustomerLspTenantByTenantId(ctx.db, tenantId);
    if (row) return { ownerId: row.customer_wallet_id, tenantId: row.tenant_id, rootSignerPubkey: row.root_signer_pubkey, invoicePubkey: row.invoice_pubkey };
    const merchant = getLspTenantByTenantId(ctx.db, tenantId);
    return merchant
      ? { ownerId: merchant.merchant_id, tenantId: merchant.tenant_id, rootSignerPubkey: merchant.root_signer_pubkey, invoicePubkey: merchant.invoice_pubkey }
      : undefined;
  },
  insertReservation(ctx, ownerId, rootSignerPubkey, now) {
    const stamp = now;
    ctx.db
      .prepare(
        "INSERT INTO customer_lsp_tenants (customer_wallet_id, tenant_id, root_signer_pubkey, invoice_pubkey, created_at, updated_at) VALUES (?, NULL, ?, NULL, ?, ?)",
      )
      .run(ownerId, rootSignerPubkey, stamp, stamp);
  },
  deleteReservation(ctx, ownerId) {
    ctx.db
      .prepare("DELETE FROM customer_lsp_tenants WHERE customer_wallet_id = ? AND tenant_id IS NULL")
      .run(ownerId);
  },
  complete(ctx, ownerId, tenantId, invoicePubkey, now) {
    ctx.db
      .prepare("UPDATE customer_lsp_tenants SET tenant_id = ?, invoice_pubkey = ?, updated_at = ? WHERE customer_wallet_id = ?")
      .run(tenantId, invoicePubkey, now, ownerId);
  },
  setInvoicePubkey(ctx, ownerId, invoicePubkey, now) {
    ctx.db
      .prepare("UPDATE customer_lsp_tenants SET invoice_pubkey = ?, updated_at = ? WHERE customer_wallet_id = ?")
      .run(invoicePubkey, now, ownerId);
  },
};

// Registration for one owner, shared by the signed-in
// endpoint, the trial endpoint, and the customer wallet
// endpoint. Each caller checks its own credential and names
// its binding store; binding, refusal, and token rules are
// one set.
async function registerLspTenantFor(
  ctx: Context,
  ownerId: string,
  store: LspTenantStore,
): Promise<{ status: number; accessToken: string; accessTokenExpiresAt: string; tenant: unknown }> {
  const chainKey = `${store.ownerLabel}:${ownerId}`;
  const previous = lspRegistrationChains.get(chainKey) ?? Promise.resolve();
  const run = previous.then(
    () => registerLspTenantLocked(ctx, ownerId, store),
    () => registerLspTenantLocked(ctx, ownerId, store),
  );
  lspRegistrationChains.set(chainKey, run);
  try {
    return await run;
  } finally {
    if (lspRegistrationChains.get(chainKey) === run) lspRegistrationChains.delete(chainKey);
  }
}

async function registerMerchantLspTenant(ctx: Context, merchant: MerchantRow): Promise<HandlerResult> {
  const result = await registerLspTenantFor(ctx, merchant.id, merchantTenantStore);
  return {
    status: result.status,
    headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
    body: {
      merchantId: merchant.id,
      accessToken: result.accessToken,
      accessTokenExpiresAt: result.accessTokenExpiresAt,
      tenant: result.tenant,
    },
  };
}

// Refused registrations leave an audit record too, so probing
// and replay attempts are visible. The record carries the reason
// and the request identifier, never a token or signature. A
// failure to write it never changes the refusal itself.
function auditRegistrationRefusal(
  ctx: Context,
  ownerId: string,
  type: string,
  reason: string,
  requestId?: string,
): void {
  try {
    withTransaction(ctx.db, () => {
      appendAudit(ctx.db, { type, actorId: ownerId, data: { reason, ...(requestId ? { requestId } : {}) } });
    });
  } catch {
    console.error("Registration refusal audit could not be written.");
  }
}

async function registerLspTenantLocked(
  ctx: Context,
  ownerId: string,
  store: LspTenantStore,
): Promise<{ status: number; accessToken: string; accessTokenExpiresAt: string; tenant: unknown }> {
  const lsp = requireLsp(ctx);
  const problems = validateLspRegistrationRequest(ctx.body);
  if (problems.length > 0) {
    auditRegistrationRefusal(ctx, ownerId, "lsp.registration_rejected", "validation_error");
    fail(400, ErrorCode.ValidationError, "The registration request is not valid.", { problems });
  }
  const request = {
    rootSignerPubkey: ctx.body.rootSignerPubkey as string,
    requestId: ctx.body.requestId as string,
    signedAt: ctx.body.signedAt as string,
    signature: ctx.body.signature as string,
  };
  // The binding runs both ways. One owner holds one tenant
  // identity, and one tenant identity binds to one owner. Both
  // directions are checked before the node is called, so a
  // second device, a second app install, or another owner
  // presenting this identity can never split or take over a
  // tenant.
  let bound = store.getByOwner(ctx, ownerId);
  if (bound && bound.rootSignerPubkey !== request.rootSignerPubkey) {
    auditRegistrationRefusal(ctx, ownerId, "lsp.registration_conflict", "merchant_tenant_mismatch", request.requestId);
    fail(409, ErrorCode.Conflict, store.mismatchMessage, {
      field: "rootSignerPubkey",
      reason: "merchant_tenant_mismatch",
    });
  }
  const boundByKey = store.getByPubkey(ctx, request.rootSignerPubkey);
  if (boundByKey && boundByKey.ownerId !== ownerId) {
    auditRegistrationRefusal(ctx, ownerId, "lsp.registration_conflict", "tenant_already_bound", request.requestId);
    fail(409, ErrorCode.Conflict, "This tenant identity is already registered.", {
      field: "rootSignerPubkey",
      reason: "tenant_already_bound",
    });
  }
  // Reserve the identity before the node call. The reservation
  // row holds the owner and identity pair while registration
  // is in flight, so a crash between the node's answer and the
  // binding write cannot leave the identity free for another
  // owner to claim. The owner completes registration by
  // repeating it with the same identity.
  if (!bound) {
    try {
      withTransaction(ctx.db, () => {
        store.insertReservation(ctx, ownerId, request.rootSignerPubkey, nowIso());
      });
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) {
        auditRegistrationRefusal(ctx, ownerId, "lsp.registration_conflict", "tenant_already_bound", request.requestId);
        fail(409, ErrorCode.Conflict, "This tenant identity is already registered.", {
          field: "rootSignerPubkey",
          reason: "tenant_already_bound",
        });
      }
      throw error;
    }
    bound = store.getByOwner(ctx, ownerId);
  }
  let result;
  try {
    result = await lsp.registerTenant(request);
  } catch (error) {
    if (error instanceof LspError && error.kind === "rejected" && error.reason === "duplicate_request") {
      // A duplicate answer can follow a node-side success whose
      // response was lost. Keep the reservation so this owner
      // can recover by registering again with a fresh request;
      // never free the identity for another owner.
      auditRegistrationRefusal(ctx, ownerId, "lsp.registration_rejected", error.reason, request.requestId);
      fail(409, ErrorCode.Conflict, "That registration request was already used. Try registering again.", {
        reason: error.reason,
      });
    }
    if (error instanceof LspError && error.kind === "rejected") {
      // A definitive refusal releases the reservation: nothing
      // was registered, and the owner may start again.
      withTransaction(ctx.db, () => {
        store.deleteReservation(ctx, ownerId);
      });
      auditRegistrationRefusal(ctx, ownerId, "lsp.registration_rejected", error.reason, request.requestId);
      fail(400, ErrorCode.ValidationError, "The registration request was refused. Check the signed request and try again.", {
        reason: error.reason,
      });
    }
    if (error instanceof LspError) {
      // Unavailable keeps the reservation. The node may or may
      // not have registered the tenant; repeating with the same
      // identity settles it either way.
      fail(503, ErrorCode.InternalError, "Registration is not available right now. Try again shortly.");
    }
    throw error;
  }
  // The node must answer for the identity that was presented, and
  // the tenant it names must be this owner's tenant. On any
  // mismatch the token the node minted is withheld: it is never
  // returned, stored, or logged.
  if (result.tenant.rootSignerPubkey !== request.rootSignerPubkey) {
    auditRegistrationRefusal(ctx, ownerId, "lsp.registration_conflict", "merchant_tenant_mismatch", request.requestId);
    fail(409, ErrorCode.Conflict, store.mismatchMessage, {
      field: "rootSignerPubkey",
      reason: "merchant_tenant_mismatch",
    });
  }
  if (bound?.tenantId && bound.tenantId !== result.tenantId) {
    auditRegistrationRefusal(ctx, ownerId, "lsp.registration_conflict", "merchant_tenant_mismatch", request.requestId);
    fail(409, ErrorCode.Conflict, store.mismatchMessage, {
      field: "rootSignerPubkey",
      reason: "merchant_tenant_mismatch",
    });
  }
  const boundByTenant = store.getByTenantId(ctx, result.tenantId);
  if (boundByTenant && boundByTenant.ownerId !== ownerId) {
    auditRegistrationRefusal(ctx, ownerId, "lsp.registration_conflict", "tenant_already_bound", request.requestId);
    fail(409, ErrorCode.Conflict, "This tenant identity is already registered.", {
      field: "rootSignerPubkey",
      reason: "tenant_already_bound",
    });
  }
  const now = nowIso();
  const created = !bound?.tenantId;
  try {
    withTransaction(ctx.db, () => {
      if (created) {
        store.complete(ctx, ownerId, result.tenantId, result.tenant.invoicePubkey, now);
        appendAudit(ctx.db, {
          type: "lsp.tenant_registered",
          actorId: ownerId,
          data: { tenantId: result.tenantId },
        });
      } else {
        store.setInvoicePubkey(ctx, ownerId, result.tenant.invoicePubkey, now);
      }
      appendAudit(ctx.db, {
        type: "lsp.access_token_issued",
        actorId: ownerId,
        data: { tenantId: result.tenantId, requestId: request.requestId, firstRegistration: created },
      });
    });
  } catch (error) {
    // A uniqueness conflict means a concurrent registration bound
    // this owner or this identity first. The token is withheld
    // and the caller retries into the settled binding.
    if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) {
      auditRegistrationRefusal(ctx, ownerId, "lsp.registration_conflict", "tenant_already_bound", request.requestId);
      fail(409, ErrorCode.Conflict, "This tenant identity is already registered.", {
        field: "rootSignerPubkey",
        reason: "tenant_already_bound",
      });
    }
    throw error;
  }
  return {
    status: created ? 201 : 200,
    accessToken: result.accessToken,
    accessTokenExpiresAt: new Date(Number(result.expiresAtMs)).toISOString(),
    tenant: result.tenant,
  };
}

// Trial claims from the landing page. A customer wallet
// claims trial RVD and testnet CKB, opens a ready channel
// through the trial LSP routes, and pays a demo till sale.
// Customers never enter the main app: the claim returns a
// trial token, and every later trial call carries it as a
// bearer token on a public route, checked here in the handler.
// The trial merchant, supplier, relationship, till, and
// advance behind a claim are real records on the same ledger,
// created for that claim alone and never returned as accounts
// anyone signs in to.

const TRIAL_TOKEN_PREFIX = "rvt_";

function trialClaimById(ctx: Context, id: string): TrialClaimRow | undefined {
  return ctx.db.prepare("SELECT * FROM trial_claims WHERE id = ?").get(id) as TrialClaimRow | undefined;
}

// Resolves the trial token to its claim. A missing, unknown,
// unsent, or expired token is refused the same way, with a
// machine-readable reason the page can branch on.
function requireTrialClaim(ctx: Context): TrialClaimRow {
  const token = ctx.bearerToken;
  if (!token.startsWith(TRIAL_TOKEN_PREFIX)) {
    fail(401, ErrorCode.Unauthorized, "A valid trial token is required.", { reason: "trial_token_required" });
  }
  const claim = ctx.db
    .prepare("SELECT * FROM trial_claims WHERE token_hash = ?")
    .get(sha256Hex(token)) as TrialClaimRow | undefined;
  if (!claim || claim.status !== "sent") {
    fail(401, ErrorCode.Unauthorized, "A valid trial token is required.", { reason: "trial_token_invalid" });
  }
  const live = claim as TrialClaimRow;
  if (live.expires_at <= nowIso()) {
    fail(401, ErrorCode.Unauthorized, "The trial token has expired. Claim again to keep going.", {
      reason: "trial_token_expired",
      nextClaimAt: live.next_claim_at,
    });
  }
  return live;
}

// Claim sends run one at a time. Every send spends issuer
// cells, so concurrent sends would build on the same cells
// and refuse each other; the queue keeps each send building
// on the cells the last send left behind. Reservations still
// land before the queue, so a repeat claim for one wallet is
// refused at once instead of waiting behind another send.
let trialSendChain: Promise<unknown> = Promise.resolve();

// Claims whose send is queued or running in this process. The
// stale resolver never frees one of these, however old its
// reservation reads: the send may still be waiting its turn
// in the serial queue, and freeing it would allow a second
// claim for the same wallet.
const activeClaimIds = new Set<string>();


// One claim send, shared by the landing claim and the signed
// customer claim: reserve the wallet lock for 24 hours under
// the write lock, send the fixed 100 RVD and 170 CKB through
// the one-at-a-time queue, and settle the reservation sent,
// failed, or unknown. A standing claim answers blocking and
// sends nothing, whichever door the wallet came through.
type ClaimOutcome =
  | { kind: "sent"; claim: TrialClaimRow; txHash: string }
  | { kind: "blocking"; claim: TrialClaimRow }
  | { kind: "failed"; claim: TrialClaimRow }
  | { kind: "unknown"; claim: TrialClaimRow; txHash: string | null };

async function claimTrialFunds(
  ctx: Context,
  wallet: TrialAddress,
  tokenHash: string,
  identityKey: string | null = null,
): Promise<ClaimOutcome> {
  const sender = ctx.trialSender as TrialClaimSender;
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const nextClaimAt = new Date(now + TRIAL_CLAIM_WINDOW_MS).toISOString();
  const claim: TrialClaimRow = {
    id: newId("tcl_"),
    lock_hash: wallet.lockHash,
    identity_key: identityKey,
    address: wallet.address,
    token_hash: tokenHash,
    status: "reserved",
    amount_rvd_base_units: TRIAL_RVD_BASE_UNITS,
    amount_ckb_base_units: TRIAL_CKB_BASE_UNITS,
    tx_hash: null,
    merchant_id: null,
    supplier_id: null,
    relationship_id: null,
    till_id: null,
    advance_id: null,
    created_at: createdAt,
    updated_at: createdAt,
    next_claim_at: nextClaimAt,
    expires_at: nextClaimAt,
  };
  // Reserve before sending, under the write lock: a claim
  // already standing for this wallet lock inside its 24-hour
  // window refuses the new one, and concurrent claims for one
  // wallet settle into exactly one reservation. A failed send
  // releases its reservation, so failed rows never block.
  let blocking: TrialClaimRow | undefined;
  withImmediateTransaction(ctx.db, () => {
    blocking = standingClaim(ctx.db, wallet.lockHash, createdAt, identityKey);
    if (blocking) return;
    ctx.db
      .prepare(
        `INSERT INTO trial_claims (id, lock_hash, identity_key, address, token_hash, status, amount_rvd_base_units,
           amount_ckb_base_units, tx_hash, merchant_id, supplier_id, relationship_id, till_id, advance_id,
           created_at, updated_at, next_claim_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
      )
      .run(
        claim.id,
        claim.lock_hash,
        claim.identity_key ?? null,
        claim.address,
        claim.token_hash,
        claim.status,
        claim.amount_rvd_base_units,
        claim.amount_ckb_base_units,
        claim.created_at,
        claim.updated_at,
        claim.next_claim_at,
        claim.expires_at,
      );
    appendAudit(ctx.db, {
      type: "trial.claim_reserved",
      data: { claimId: claim.id, address: claim.address },
    });
  });
  if (blocking) return { kind: "blocking", claim: blocking as TrialClaimRow };
  activeClaimIds.add(claim.id);
  try {
  const send = async (): Promise<{ txHash: string }> =>
    sender.send(
      {
        address: wallet.address,
        lockScript: wallet.lockScript,
        amountRvdBaseUnits: TRIAL_RVD_BASE_UNITS,
        amountCkbBaseUnits: TRIAL_CKB_BASE_UNITS,
      },
      (txHash) => {
        // The hash lands on the reservation before broadcast,
        // so the record names the transaction even if the
        // process stops while the send is in flight. If the
        // record cannot be written, this throws and the
        // sender aborts before broadcast: never a sent claim
        // with no hash on record.
        const recorded = ctx.db
          .prepare("UPDATE trial_claims SET tx_hash = ?, updated_at = ? WHERE id = ? AND status = 'reserved'")
          .run(txHash, nowIso(), claim.id);
        if (Number(recorded.changes) !== 1) {
          throw new Error("Trial claim hash could not be recorded.");
        }
      },
    );
  const previous = trialSendChain;
  const run = previous.then(send, send);
  trialSendChain = run.then(
    () => undefined,
    () => undefined,
  );
  let txHash: string;
  try {
    txHash = (await run).txHash;
  } catch (error) {
    const definite = error instanceof TrialSendError && error.definite;
    const failedHash = error instanceof TrialSendError ? error.txHash : trialClaimById(ctx, claim.id)?.tx_hash ?? null;
    withImmediateTransaction(ctx.db, () => {
      ctx.db
        .prepare("UPDATE trial_claims SET status = ?, tx_hash = ?, updated_at = ? WHERE id = ? AND status = 'reserved'")
        .run(definite ? "failed" : "unknown", failedHash, nowIso(), claim.id);
      appendAudit(ctx.db, {
        type: definite ? "trial.claim_failed" : "trial.claim_unknown",
        data: { claimId: claim.id, address: claim.address, ...(failedHash ? { txHash: failedHash } : {}) },
      });
    });
    const settled = trialClaimById(ctx, claim.id) as TrialClaimRow;
    return definite
      ? { kind: "failed", claim: settled }
      : { kind: "unknown", claim: settled, txHash: failedHash };
  }
  withImmediateTransaction(ctx.db, () => {
    ctx.db
      .prepare("UPDATE trial_claims SET status = 'sent', tx_hash = ?, updated_at = ? WHERE id = ? AND status = 'reserved'")
      .run(txHash, nowIso(), claim.id);
    appendAudit(ctx.db, {
      type: "trial.claim_sent",
      data: {
        claimId: claim.id,
        address: claim.address,
        txHash,
        amountRvdBaseUnits: TRIAL_RVD_BASE_UNITS,
        amountCkbBaseUnits: TRIAL_CKB_BASE_UNITS,
      },
    });
  });
  return { kind: "sent", claim: trialClaimById(ctx, claim.id) as TrialClaimRow, txHash };
  } finally {
    activeClaimIds.delete(claim.id);
  }
}

async function trialClaim(ctx: Context): Promise<HandlerResult> {
  const problems = validateTrialClaimRequest(ctx.body);
  if (problems.length > 0) {
    fail(400, ErrorCode.ValidationError, "The address field must be a CKB testnet address.", {
      field: "address",
      problems,
    });
  }
  const address = readString(ctx.body, "address").trim();
  const decoded = await decodeTrialAddress(address, ctx.config.ckbRpcUrl);
  if (!decoded) {
    fail(400, ErrorCode.ValidationError, "The address field must be a CKB testnet address.", { field: "address" });
  }
  const wallet = decoded as NonNullable<typeof decoded>;
  if (!ctx.trialSender) {
    fail(503, ErrorCode.InternalError, "Trial claims are not available on this server.", {
      reason: "trial_unavailable",
    });
  }
  const trialToken = `${TRIAL_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
  const outcome = await claimTrialFunds(ctx, wallet, sha256Hex(trialToken));
  if (outcome.kind === "blocking") {
    const standing = outcome.claim;
    fail(409, ErrorCode.Conflict, "This wallet already claimed in the last 24 hours.", {
      reason: "already_claimed",
      nextClaimAt: standing.next_claim_at,
      ...(standing.tx_hash ? { txHash: standing.tx_hash } : {}),
    });
  }
  if (outcome.kind === "failed") {
    // The reservation rolled back with the failed status:
    // nothing was sent, and the wallet may claim again.
    fail(503, ErrorCode.InternalError, "The trial claim could not be sent. Try again.", {
      reason: "trial_send_failed",
    });
  }
  if (outcome.kind === "unknown") {
    fail(503, ErrorCode.InternalError, "The trial claim send could not be confirmed. Check the transaction before claiming again.", {
      reason: "trial_send_unknown",
      nextClaimAt: outcome.claim.next_claim_at,
      ...(outcome.txHash ? { txHash: outcome.txHash } : {}),
    });
  }
  const sent = outcome as Extract<ClaimOutcome, { kind: "sent" }>;
  const body: TrialClaimResult = {
    trialToken,
    address: wallet.address,
    amountRvdBaseUnits: TRIAL_RVD_BASE_UNITS,
    amountCkbBaseUnits: TRIAL_CKB_BASE_UNITS,
    txHash: sent.txHash,
    nextClaimAt: sent.claim.next_claim_at,
    explorerUrl: `${ctx.config.explorerBaseUrl}/transaction/${sent.txHash}`,
  };
  if (validateTrialClaimResult(body).length > 0) {
    fail(503, ErrorCode.InternalError, "The trial claim could not be completed.");
  }
  return { status: 201, headers: { "Cache-Control": "no-store", Pragma: "no-cache" }, body };
}

// Inserts one trial merchant record. The stored password hash
// belongs to a random secret nobody holds and the email record
// can never receive mail, so no one signs in to a trial
// account; the claim token is the only way in. Callers run
// this inside their transaction.
function insertTrialMerchant(ctx: Context, claim: TrialClaimRow, kind: "shop" | "supplier"): MerchantRow {
  const merchant: MerchantRow = {
    id: newId("mer_"),
    name: kind === "shop" ? "Rovlo trial shop" : "Rovlo trial supplier",
    owner_name: null,
    account_role: kind,
    supplies: kind === "supplier" ? "Trial stock" : null,
    shop_location: null,
    email: `trial-${kind}-${claim.id}@trial.rovlo.invalid`,
    password_hash: hashPassword(randomBytes(32).toString("hex")),
    created_at: nowIso(),
  };
  ctx.db
    .prepare("INSERT INTO merchants (id, name, owner_name, account_role, supplies, shop_location, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(merchant.id, merchant.name, merchant.owner_name, merchant.account_role, merchant.supplies, merchant.shop_location, merchant.email, merchant.password_hash, merchant.created_at);
  appendAudit(ctx.db, { type: "merchant.created", actorId: merchant.id, data: { merchantId: merchant.id, via: "trial" } });
  return merchant;
}

// The trial shop merchant bound to a claim, created on first
// use. Concurrent first uses settle into one merchant under
// the write lock.
function ensureTrialMerchant(ctx: Context, claim: TrialClaimRow): MerchantRow {
  if (claim.merchant_id) {
    const bound = getMerchant(ctx.db, claim.merchant_id);
    if (bound) return bound;
  }
  return withImmediateTransaction(ctx.db, () => {
    const fresh = trialClaimById(ctx, claim.id) as TrialClaimRow;
    if (fresh.merchant_id) {
      const bound = getMerchant(ctx.db, fresh.merchant_id);
      if (bound) return bound;
    }
    const merchant = insertTrialMerchant(ctx, fresh, "shop");
    ctx.db
      .prepare("UPDATE trial_claims SET merchant_id = ?, updated_at = ? WHERE id = ?")
      .run(merchant.id, nowIso(), claim.id);
    return merchant;
  });
}

async function getTrialLspConfig(ctx: Context): Promise<HandlerResult> {
  const claim = requireTrialClaim(ctx);
  ensureTrialMerchant(ctx, claim);
  return lspConfigResult(ctx);
}

async function registerTrialLspTenant(ctx: Context): Promise<HandlerResult> {
  const claim = requireTrialClaim(ctx);
  const merchant = ensureTrialMerchant(ctx, claim);
  return registerMerchantLspTenant(ctx, merchant);
}

// Accept the waiting trial channel opening for this claim. The
// customer page calls this while its opening request runs; the
// backend accepts only the opening bound to this claim's tenant
// at the trial amount, through the operator credential.
async function acceptTrialChannel(ctx: Context): Promise<HandlerResult> {
  const claim = requireTrialClaim(ctx);
  const merchant = ensureTrialMerchant(ctx, claim);
  const bound = getLspTenant(ctx.db, merchant.id);
  if (!bound?.invoice_pubkey) {
    fail(409, ErrorCode.Conflict, "Set up the trial channel first, then open it.", {
      reason: "trial_tenant_missing",
    });
  }
  const lsp = requireLsp(ctx);
  try {
    const accepted = await lsp.acceptTrialChannel(bound.invoice_pubkey as string);
    return { status: 200, headers: { "Cache-Control": "no-store" }, body: accepted };
  } catch (error) {
    if (error instanceof LspError) {
      fail(503, ErrorCode.InternalError, "The trial channel could not be accepted right now. Try opening again.", {
        reason: "trial_accept_unavailable",
      });
    }
    throw error;
  }
}

interface TrialDemo {
  supplier: MerchantRow;
  shop: MerchantRow;
  relationship: RelationshipRow;
  till: { id: string; merchant_id: string; label: string; created_at: string };
  advance: AdvanceRow;
}

// The demo till records bound to a claim: a trial supplier
// and shop in an active relationship at a 60 percent supplier
// share, a till on the shop, and a confirmed 100 RVD stock
// advance. Created once per claim under the write lock, so
// concurrent demo calls share one set of records.
function ensureTrialDemo(ctx: Context, claim: TrialClaimRow): TrialDemo {
  const load = (row: TrialClaimRow): TrialDemo | null => {
    if (!row.merchant_id || !row.supplier_id || !row.relationship_id || !row.till_id || !row.advance_id) return null;
    const shop = getMerchant(ctx.db, row.merchant_id);
    const supplier = getMerchant(ctx.db, row.supplier_id);
    const relationship = getRelationship(ctx.db, row.relationship_id);
    const till = getTill(ctx.db, row.till_id);
    const advance = getAdvance(ctx.db, row.advance_id);
    if (!shop || !supplier || !relationship || !till || !advance) return null;
    return { supplier, shop, relationship, till, advance };
  };
  const bound = load(claim);
  if (bound) return bound;
  return withImmediateTransaction(ctx.db, () => {
    const fresh = trialClaimById(ctx, claim.id) as TrialClaimRow;
    const existing = load(fresh);
    if (existing) return existing;
    const shop =
      (fresh.merchant_id ? getMerchant(ctx.db, fresh.merchant_id) : undefined) ??
      insertTrialMerchant(ctx, fresh, "shop");
    const supplier = insertTrialMerchant(ctx, fresh, "supplier");
    const terms: Terms = {
      cadence: "per_sale",
      supplierShareBps: TRIAL_SUPPLIER_SHARE_BPS,
      floatProtectionBaseUnits: "0",
      graceDays: 3,
      disputeWindowHours: 48,
    };
    const relationship: RelationshipRow = {
      id: newId("rel_"),
      supplier_id: supplier.id,
      retailer_id: shop.id,
      status: "Active",
      terms_json: JSON.stringify(terms),
      supplier_confirmed: 1,
      retailer_confirmed: 1,
      terms_version: 1,
      version: 1,
      created_at: nowIso(),
    };
    ctx.db
      .prepare(
        `INSERT INTO relationships (id, supplier_id, retailer_id, status, terms_json, supplier_confirmed,
           retailer_confirmed, terms_version, version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        relationship.id,
        relationship.supplier_id,
        relationship.retailer_id,
        relationship.status,
        relationship.terms_json,
        relationship.supplier_confirmed,
        relationship.retailer_confirmed,
        relationship.terms_version,
        relationship.version,
        relationship.created_at,
      );
    appendAudit(ctx.db, {
      type: "relationship.created",
      relationshipId: relationship.id,
      actorId: supplier.id,
      newState: "Active",
      data: { supplierId: supplier.id, retailerId: shop.id, terms, trial: true },
    });
    const till = { id: newId("till_"), merchant_id: shop.id, label: "Trial till", created_at: nowIso() };
    ctx.db
      .prepare("INSERT INTO tills (id, merchant_id, label, created_at) VALUES (?, ?, ?, ?)")
      .run(till.id, till.merchant_id, till.label, till.created_at);
    appendAudit(ctx.db, { type: "till.created", actorId: shop.id, data: { tillId: till.id } });
    const asset = { code: "RVD", decimals: 8, udtTypeScript: RVD_TYPE_SCRIPT } as Asset;
    const advance: AdvanceRow = {
      id: newId("adv_"),
      relationship_id: relationship.id,
      description: "Trial stock advance",
      amount_base_units: TRIAL_DEMO_ADVANCE_BASE_UNITS,
      asset_json: JSON.stringify(asset),
      status: "Confirmed",
      due_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      created_at: nowIso(),
      confirmed_at: nowIso(),
      dispute_reason: null,
    };
    ctx.db
      .prepare(
        `INSERT INTO advances (id, relationship_id, description, amount_base_units, asset_json, status, due_at, created_at, confirmed_at, dispute_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        advance.id,
        advance.relationship_id,
        advance.description,
        advance.amount_base_units,
        advance.asset_json,
        advance.status,
        advance.due_at,
        advance.created_at,
        advance.confirmed_at,
        advance.dispute_reason,
      );
    appendAudit(ctx.db, {
      type: "advance.recorded",
      relationshipId: relationship.id,
      actorId: supplier.id,
      newState: "Recorded",
      data: { advanceId: advance.id, amount: advance.amount_base_units, asset },
    });
    appendAudit(ctx.db, {
      type: "advance.confirmed",
      relationshipId: relationship.id,
      actorId: shop.id,
      priorState: "Recorded",
      newState: "Confirmed",
      data: { advanceId: advance.id, amount: advance.amount_base_units, confirmedAt: advance.confirmed_at },
    });
    ctx.db
      .prepare(
        `UPDATE trial_claims SET merchant_id = ?, supplier_id = ?, relationship_id = ?, till_id = ?,
           advance_id = ?, updated_at = ? WHERE id = ?`,
      )
      .run(shop.id, supplier.id, relationship.id, till.id, advance.id, nowIso(), claim.id);
    return { supplier, shop, relationship, till, advance };
  });
}

// The demo sale answer: the sale, its live invoice and QR
// payload while it waits, the debt figures from the stored
// records, and the supplier settlement state and proof once
// settlement lands.
async function trialDemoView(ctx: Context, sale: SaleRow, reused: boolean): Promise<TrialDemoSale> {
  const obligation = ctx.db
    .prepare("SELECT * FROM obligations WHERE sale_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(sale.id) as ObligationRow | undefined;
  const figures = balances(ctx.db, sale.relationship_id);
  const proof = obligation?.settlement_proof_json
    ? (JSON.parse(obligation.settlement_proof_json) as TrialDemoSale["settlement"]["proof"])
    : null;
  const proofHash = proof?.paymentHash ?? null;
  const qrPayload = await qrPayloadFor(ctx, sale);
  const supplierShareBaseUnits = obligation ? obligation.amount_base_units : "300000000";
  const shopShareBaseUnits = (
    BigInt(sale.amount_base_units) - BigInt(supplierShareBaseUnits)
  ).toString();
  // Debt before this sale is the advance balance still open
  // plus this sale's share once that share has settled, since
  // settlement is what draws the balance down. Debt after is
  // that figure less the share, read as the landing point
  // while the sale still waits.
  const settledForSale =
    obligation?.state === "Settled" ? BigInt(obligation.amount_base_units) : 0n;
  const debtBefore = BigInt(figures.advanceBalanceRemaining) + settledForSale;
  const debtAfter = debtBefore - BigInt(supplierShareBaseUnits);
  const relationship = ctx.db
    .prepare("SELECT * FROM relationships WHERE id = ?")
    .get(sale.relationship_id) as unknown as RelationshipRow;
  const shop = ctx.db
    .prepare("SELECT * FROM merchants WHERE id = ?")
    .get(relationship.retailer_id) as unknown as MerchantRow;
  const supplier = ctx.db
    .prepare("SELECT * FROM merchants WHERE id = ?")
    .get(relationship.supplier_id) as unknown as MerchantRow;
  const till = ctx.db
    .prepare("SELECT * FROM tills WHERE id = ?")
    .get(sale.till_id) as unknown as TillRow;
  const view: TrialDemoSale = {
    id: sale.id,
    sale: saleView(ctx.db, sale, qrPayload) as unknown as TrialDemoSale["sale"],
    invoice: sale.invoice,
    qrPayload,
    status: sale.status as TrialDemoSale["status"],
    amountBaseUnits: sale.amount_base_units,
    asset: parseAsset(sale.asset_json),
    supplierShareBps: TRIAL_SUPPLIER_SHARE_BPS,
    supplierShareBaseUnits,
    shopShareBaseUnits,
    debtBeforeBaseUnits: debtBefore.toString(),
    debtAfterBaseUnits: debtAfter.toString(),
    tillLabel: till.label,
    shopName: shop.name,
    supplierName: supplier.name,
    proofUrl: proofHash ? `#/proof/${proofHash}` : null,
    debt: {
      supplierShareBps: TRIAL_SUPPLIER_SHARE_BPS,
      advanceBaseUnits: TRIAL_DEMO_ADVANCE_BASE_UNITS,
      saleAmountBaseUnits: sale.amount_base_units,
      supplierShareBaseUnits,
      outstandingBaseUnits: figures.outstandingObligations,
      settledBaseUnits: figures.totalSettled,
      advanceBalanceRemainingBaseUnits: figures.advanceBalanceRemaining,
    },
    obligation: obligation ? (obligationView(obligation, undefined, obligationWaiting(ctx)) as unknown as TrialDemoSale["obligation"]) : null,
    settlement: {
      state: obligation ? (obligation.state as TrialDemoSale["settlement"]["state"]) : null,
      paymentHash: obligation?.settlement_payment_hash ?? null,
      proofHash,
      proof,
    },
    paymentHash: sale.payment_hash,
    proofHash,
    reused,
    createdAt: sale.created_at,
    paidAt: sale.paid_at,
  };
  if (validateTrialDemoSale(view).length > 0) {
    fail(503, ErrorCode.InternalError, "The demo sale is not available right now.");
  }
  return view;
}

// Demo sale creation for one claim runs one call at a time,
// so concurrent calls settle into one waiting sale instead of
// two invoices for the same demo till.
const trialDemoChains = new Map<string, Promise<unknown>>();

async function createTrialDemoSale(ctx: Context): Promise<HandlerResult> {
  const claim = requireTrialClaim(ctx);
  const previous = trialDemoChains.get(claim.id) ?? Promise.resolve();
  const run = previous.then(
    () => createTrialDemoSaleLocked(ctx, claim),
    () => createTrialDemoSaleLocked(ctx, claim),
  );
  trialDemoChains.set(claim.id, run);
  try {
    return await run;
  } finally {
    if (trialDemoChains.get(claim.id) === run) trialDemoChains.delete(claim.id);
  }
}

async function createTrialDemoSaleLocked(ctx: Context, claim: TrialClaimRow): Promise<HandlerResult> {
  const demo = ensureTrialDemo(ctx, claim);
  const pending = ctx.db
    .prepare(
      `SELECT * FROM sales WHERE relationship_id = ? AND status IN ('AwaitingPayment', 'Expired')
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(demo.relationship.id) as SaleRow | undefined;
  if (pending) {
    const windowClosed =
      pending.status === "Expired" ||
      (pending.invoice_expires_at !== null && Date.now() > Date.parse(pending.invoice_expires_at));
    if (pending.status === "AwaitingPayment" && pending.invoice && !windowClosed) {
      return { status: 200, headers: { "Cache-Control": "no-store" }, body: await trialDemoView(ctx, pending, true) };
    }
    if (windowClosed && pending.payment_method === "fiber") {
      const { sale: updated } = await reissueInvoiceCore(ctx, {
        merchant: demo.shop,
        sale: pending,
        relationship: demo.relationship,
      });
      return { status: 200, headers: { "Cache-Control": "no-store" }, body: await trialDemoView(ctx, updated, true) };
    }
    // A reserved sale with no invoice yet is a creation still
    // in flight or one a crash left behind. A fresh one asks
    // the caller to retry; a stale one is cancelled here, the
    // same line the reconciler draws, and a new sale follows.
    if (Date.now() - Date.parse(pending.created_at) < 60_000) {
      fail(409, ErrorCode.Conflict, "A demo sale is already being created. Retry shortly.", {
        reason: "demo_sale_in_progress",
      });
    }
    cancelReservedSale(ctx, pending, demo.shop.id, "The demo sale reservation was never completed.");
  }
  const asset = { code: "RVD", decimals: 8, udtTypeScript: RVD_TYPE_SCRIPT } as Asset;
  const { sale } = await createFiberSaleCore(ctx, {
    merchant: demo.shop,
    tillId: demo.till.id,
    relationship: demo.relationship,
    amount: TRIAL_DEMO_SALE_BASE_UNITS,
    asset,
    description: "Trial demo sale",
    paymentMethod: "fiber",
  });
  return { status: 201, headers: { "Cache-Control": "no-store" }, body: await trialDemoView(ctx, sale, false) };
}

async function getTrialDemoSale(ctx: Context): Promise<HandlerResult> {
  const claim = requireTrialClaim(ctx);
  const sale = getSale(ctx.db, ctx.params.id);
  // A sale outside this claim reads the same as a sale that
  // does not exist, so demo sale identifiers cannot be probed
  // across claims.
  if (!sale || !claim.relationship_id || sale.relationship_id !== claim.relationship_id) {
    fail(404, ErrorCode.NotFound, "The requested record was not found.");
  }
  return {
    status: 200,
    headers: { "Cache-Control": "no-store" },
    body: await trialDemoView(ctx, sale as SaleRow, false),
  };
}


// Customer wallet routes. The session token is bound to one
// proven wallet lock and opens only these routes: the signed
// claim, its state, and the customer channel tenant. It is
// never a merchant session, and a merchant or trial token
// never opens a customer route.

function requireCustomer(ctx: Context): CustomerWalletRow {
  const wallet = authenticateCustomer(ctx.db, ctx.bearerToken);
  if (!wallet) {
    fail(
      401,
      ErrorCode.Unauthorized,
      "Connect your wallet first, then try again.",
      { reason: "customer_session_required" },
      { ...NO_STORE },
    );
  }
  return wallet as CustomerWalletRow;
}

// Per-claim chain-check backoff and first empty chain read,
// in memory. A restart resets both, which only delays freeing
// an unknown claim, never frees one early.
const staleClaimNextCheckMs = new Map<string, number>();
const staleClaimFirstEmptyRead = new Set<string>();
const staleClaimResolving = new Set<string>();

async function resolveStaleClaims(ctx: Context): Promise<void> {
  const nowMs = Date.now();
  const rows = ctx.db
    .prepare("SELECT * FROM trial_claims WHERE status IN ('reserved', 'unknown') AND next_claim_at > ? ORDER BY created_at LIMIT 50")
    .all(nowIso()) as unknown as TrialClaimRow[];
  const due: TrialClaimRow[] = [];
  for (const row of rows) {
    if (activeClaimIds.has(row.id) || staleClaimResolving.has(row.id)) continue;
    const ageMs = nowMs - Date.parse(row.created_at);
    if (!row.tx_hash) {
      // No hash and no send queued or running in this
      // process: after ten minutes the reservation is dead.
      if (ageMs > 10 * 60 * 1000) {
        ctx.db
          .prepare("UPDATE trial_claims SET status = 'failed', updated_at = ? WHERE id = ? AND status IN ('reserved','unknown') AND tx_hash IS NULL")
          .run(nowIso(), row.id);
        staleClaimNextCheckMs.delete(row.id);
        staleClaimFirstEmptyRead.delete(row.id);
      }
      continue;
    }
    const nextCheck = staleClaimNextCheckMs.get(row.id) ?? 0;
    const emptyReadIntervalProven =
      staleClaimFirstEmptyRead.has(row.id) &&
      nowMs - Date.parse(row.updated_at) >= 60000;
    if (nowMs < nextCheck && !emptyReadIntervalProven) continue;
    due.push(row);
    if (due.length >= 5) break;
  }
  for (const row of due) staleClaimResolving.add(row.id);
  await Promise.all(
    due.map(async (row) => {
      const ageMs = nowMs - Date.parse(row.created_at);
      try {
        const response = await fetch(ctx.config.ckbRpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "get_transaction", params: [row.tx_hash] }),
          signal: AbortSignal.timeout(3000),
        });
        const body = (await response.json()) as {
          result?: { tx_status?: { status?: string } } | null;
          error?: unknown;
        };
        // An RPC/HTTP error body has no result and must never
        // read as an empty chain: only an ok response with no
        // error and an explicit result key proves anything.
        if (!response.ok || body.error || !("result" in body)) {
          staleClaimNextCheckMs.set(row.id, nowMs + 15000);
          return;
        }
        const status = body.result?.tx_status?.status;
        if (body.result !== null && typeof status !== "string") {
          staleClaimNextCheckMs.set(row.id, nowMs + 15000);
          return;
        }
        if (status && status !== "rejected") staleClaimFirstEmptyRead.delete(row.id);
        if (status === "committed") {
          ctx.db
            .prepare("UPDATE trial_claims SET status = 'sent', updated_at = ? WHERE id = ? AND status IN ('reserved','unknown')")
            .run(nowIso(), row.id);
          staleClaimNextCheckMs.delete(row.id);
          staleClaimFirstEmptyRead.delete(row.id);
          return;
        }
        if ((!body.result || status === "rejected") && ageMs > 30 * 60 * 1000) {
          // One empty chain read never frees an unknown
          // claim. Two agreeing empty reads at least a
          // minute apart do: the first stamps the record,
          // the second must read a record at least a minute
          // past that stamp.
          if (
            staleClaimFirstEmptyRead.has(row.id) &&
            nowMs - Date.parse(row.updated_at) >= 60000
          ) {
            ctx.db
              .prepare("UPDATE trial_claims SET status = 'failed', updated_at = ? WHERE id = ? AND status IN ('reserved','unknown') AND tx_hash = ? AND updated_at <= ?")
              .run(nowIso(), row.id, row.tx_hash, new Date(nowMs - 60000).toISOString());
            staleClaimNextCheckMs.delete(row.id);
            staleClaimFirstEmptyRead.delete(row.id);
            return;
          }
          if (!staleClaimFirstEmptyRead.has(row.id)) {
            staleClaimFirstEmptyRead.add(row.id);
            ctx.db
              .prepare("UPDATE trial_claims SET updated_at = ? WHERE id = ? AND status IN ('reserved','unknown')")
              .run(nowIso(), row.id);
          }
          staleClaimNextCheckMs.set(row.id, nowMs + 60000);
          return;
        }
        staleClaimNextCheckMs.set(row.id, nowMs + 15000);
      } catch {
        // A chain read failure proves nothing; the claim
        // stays standing and the next check waits.
        staleClaimNextCheckMs.set(row.id, nowMs + 15000);
      } finally {
        staleClaimResolving.delete(row.id);
      }
    }),
  );
}

function customerClaimView(ctx: Context, wallet: CustomerWalletRow): CustomerClaimView {
  const view: CustomerClaimView = {
    wallet: customerWalletView(wallet),
    claim: customerClaimStatus(ctx.db, wallet, ctx.trialSender !== null, ctx.config.explorerBaseUrl),
    tenant: customerTenantView(ctx.db, wallet.id),
  };
  if (validateCustomerClaimView(view).length > 0) {
    fail(503, ErrorCode.InternalError, "The customer wallet state is not available right now.", {}, { ...NO_STORE });
  }
  return view;
}

// Proving the customer wallet: the signature must verify, the
// sign type must be one whose address binding is derived
// here, and the address must be the one that identity
// controls. JoyID and Rabby wallets prove this way, as does a
// plain CKB wallet. Anything else is refused plainly rather
// than bound on trust, because the session can claim funds
// and register a channel tenant for this lock.
async function customerWalletVerify(ctx: Context): Promise<HandlerResult> {
  const problems = validateCustomerWalletProofRequest(ctx.body);
  if (problems.length > 0) {
    fail(
      400,
      ErrorCode.ValidationError,
      "The wallet proof is not complete. Connect the wallet and try again.",
      { problems },
      { ...NO_STORE },
    );
  }
  const proof = await verifyWalletProof(ctx, "customer");
  if (!["JoyId", "EvmPersonal", "CkbSecp256k1"].includes(proof.signType)) {
    fail(
      400,
      ErrorCode.ValidationError,
      "This wallet type cannot be proven here yet. Connect with JoyID or Rabby.",
      { reason: "customer_wallet_unsupported", signType: proof.signType },
      { ...NO_STORE },
    );
  }
  const decoded = await decodeTrialAddress(proof.address, ctx.config.ckbRpcUrl);
  if (!decoded) {
    fail(400, ErrorCode.ValidationError, "The address field must be a CKB testnet address.", { field: "address" }, { ...NO_STORE });
  }
  const walletAddress = decoded as NonNullable<typeof decoded>;
  const bound = await customerAddressBound(proof, walletAddress, ctx.config.ckbRpcUrl);
  if (!bound) {
    fail(
      400,
      ErrorCode.ValidationError,
      "That address does not belong to the wallet that signed. Connect the wallet that holds this address.",
      { reason: "customer_wallet_address_mismatch" },
      { ...NO_STORE },
    );
  }
  let wallet: CustomerWalletRow | undefined;
  withImmediateTransaction(ctx.db, () => {
    const existing = getCustomerWalletByIdentityLock(ctx.db, proof.identityKey, walletAddress.lockHash);
    const now = nowIso();
    if (existing) {
      ctx.db
        .prepare("UPDATE customer_wallets SET address = ?, wallet_name = COALESCE(?, wallet_name), updated_at = ? WHERE id = ?")
        .run(walletAddress.address, proof.walletName, now, existing.id);
      wallet = { ...existing, address: walletAddress.address, wallet_name: proof.walletName ?? existing.wallet_name };
      return;
    }
    wallet = {
      id: newCustomerWalletId(),
      identity_key: proof.identityKey,
      address: walletAddress.address,
      lock_hash: walletAddress.lockHash,
      lock_script_json: JSON.stringify(walletAddress.lockScript),
      sign_type: proof.signType,
      wallet_name: proof.walletName,
      created_at: now,
      updated_at: now,
    };
    ctx.db
      .prepare(
        `INSERT INTO customer_wallets (id, identity_key, address, lock_hash, lock_script_json, sign_type, wallet_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        wallet.id,
        wallet.identity_key,
        wallet.address,
        wallet.lock_hash,
        wallet.lock_script_json,
        wallet.sign_type,
        wallet.wallet_name,
        wallet.created_at,
        wallet.updated_at,
      );
  });
  const session = createCustomerSession(ctx.db, (wallet as CustomerWalletRow).id);
  const body: CustomerSession = {
    token: session.token,
    tokenExpiresAt: session.expiresAt,
    wallet: customerWalletView(wallet as CustomerWalletRow),
    claim: customerClaimStatus(ctx.db, wallet as CustomerWalletRow, ctx.trialSender !== null, ctx.config.explorerBaseUrl),
    tenant: customerTenantView(ctx.db, (wallet as CustomerWalletRow).id),
  };
  if (validateCustomerSession(body).length > 0) {
    fail(503, ErrorCode.InternalError, "The customer session could not be created.", {}, { ...NO_STORE });
  }
  return { status: 200, headers: { ...NO_STORE }, body };
}

async function getCustomerClaim(ctx: Context): Promise<HandlerResult> {
  const wallet = requireCustomer(ctx);
  await resolveStaleClaims(ctx);
  return { status: 200, headers: { ...NO_STORE }, body: customerClaimView(ctx, wallet) };
}

// The signed claim: 100 trial RVD and 170 testnet CKB to the
// session wallet, once per wallet every 24 hours, the same
// window the landing claim uses. The funds go only to the
// proven lock; a body naming another address is refused.
// Claiming inside the window answers the standing state and
// the next claim time, and sends nothing again.
async function customerClaim(ctx: Context): Promise<HandlerResult> {
  const wallet = requireCustomer(ctx);
  await resolveStaleClaims(ctx);
  const namedAddress = readOptionalString(ctx.body, "address");
  if (namedAddress !== undefined && namedAddress.trim() !== wallet.address) {
    fail(
      400,
      ErrorCode.ValidationError,
      "Trial funds go only to the wallet you connected. Connect that wallet to claim for it.",
      { reason: "customer_claim_address_mismatch" },
      { ...NO_STORE },
    );
  }
  if (standingClaim(ctx.db, wallet.lock_hash, nowIso(), wallet.identity_key)) {
    return { status: 200, headers: { ...NO_STORE }, body: customerClaimView(ctx, wallet) };
  }
  if (!ctx.trialSender) {
    fail(
      503,
      ErrorCode.InternalError,
      "Trial claims are not available on this server.",
      { reason: "trial_unavailable" },
      { ...NO_STORE },
    );
  }
  const decoded = await decodeTrialAddress(wallet.address, ctx.config.ckbRpcUrl);
  if (!decoded) {
    fail(503, ErrorCode.InternalError, "The customer wallet could not be read right now.", {}, { ...NO_STORE });
  }
  // The claim row carries a token hash no one is shown: the
  // signed claim answers with its state, never a trial token.
  const unusedTokenHash = sha256Hex(randomBytes(32).toString("hex"));
  const outcome = await claimTrialFunds(ctx, decoded as NonNullable<typeof decoded>, unusedTokenHash, wallet.identity_key);
  if (outcome.kind === "failed") {
    fail(
      503,
      ErrorCode.InternalError,
      "The trial claim could not be sent. Try again.",
      { reason: "trial_send_failed" },
      { ...NO_STORE },
    );
  }
  return {
    status: outcome.kind === "sent" ? 201 : 200,
    headers: { ...NO_STORE },
    body: customerClaimView(ctx, wallet),
  };
}

async function customerLspConfig(ctx: Context): Promise<HandlerResult> {
  requireCustomer(ctx);
  return lspConfigResult(ctx);
}

async function customerLspRegistration(ctx: Context): Promise<HandlerResult> {
  const wallet = requireCustomer(ctx);
  const result = await registerLspTenantFor(ctx, wallet.id, customerTenantStore);
  const body = {
    wallet: customerWalletView(wallet),
    accessToken: result.accessToken,
    accessTokenExpiresAt: result.accessTokenExpiresAt,
    tenant: result.tenant,
  } as CustomerLspRegistration;
  if (validateCustomerLspRegistration(body).length > 0) {
    fail(503, ErrorCode.InternalError, "Registration is not available right now. Try again shortly.", {}, { ...NO_STORE });
  }
  return { status: result.status, headers: { ...NO_STORE }, body };
}

// Accepting the customer channel opening at the exact amount
// funded, between 1 and 1000 RVD. A ready channel already
// holding that amount is reused. For a sale above what the
// held channel can clear, the page opens a second channel for
// the full amount needed and accepts that amount here; the
// difference alone is never the accepted amount, because the
// payment routes through one channel.
async function customerAcceptChannel(ctx: Context): Promise<HandlerResult> {
  const wallet = requireCustomer(ctx);
  const problems = validateCustomerChannelAcceptRequest(ctx.body);
  if (problems.length > 0) {
    fail(
      400,
      ErrorCode.ValidationError,
      "The channel amount must be between 1 and 1000 RVD.",
      { field: "amountBaseUnits", problems },
      { ...NO_STORE },
    );
  }
  const bound = getCustomerLspTenant(ctx.db, wallet.id);
  if (!bound?.invoice_pubkey) {
    fail(
      409,
      ErrorCode.Conflict,
      "Set up your payment channel first, then open it.",
      { reason: "customer_tenant_missing" },
      { ...NO_STORE },
    );
  }
  const lsp = requireLsp(ctx);
  const amountBaseUnits = ctx.body.amountBaseUnits as string;
  try {
    const accepted = await lsp.acceptCustomerChannel(bound.invoice_pubkey, amountBaseUnits);
    const body = { channelId: accepted.channelId, amountBaseUnits, reused: accepted.reused };
    if (validateCustomerChannelAcceptResult(body).length > 0) {
      fail(503, ErrorCode.InternalError, "The channel could not be accepted right now. Try opening again.", {}, { ...NO_STORE });
    }
    return { status: 200, headers: { ...NO_STORE }, body };
  } catch (error) {
    if (error instanceof LspError) {
      fail(
        503,
        ErrorCode.InternalError,
        "No waiting channel opening was found at that amount. Open the channel for the full amount needed, then try again.",
        { reason: "customer_accept_unavailable" },
        { ...NO_STORE },
      );
    }
    throw error;
  }
}

// Health and root keep their long-standing behavior.

interface NodeHealth {
  role: string;
  reachable: boolean;
  info?: NodeInfo;
  channels?: ChannelSummary[];
  error?: string;
}

async function nodeHealth(role: string, client: FiberClient): Promise<NodeHealth> {
  try {
    const [info, channels] = await Promise.all([client.nodeInfo(), client.listChannels()]);
    return { role, reachable: true, info, channels };
  } catch (error) {
    return {
      role,
      reachable: false,
      error: error instanceof Error ? error.message : "unknown error",
    };
  }
}

type RouteAuth = "public" | "session" | "either";

interface RouteDef {
  method: string;
  pattern: string;
  auth: RouteAuth;
  // The role the contract requires of the caller. Held against
  // the contract endpoint list at startup, so the route table and
  // the contract can never disagree about who may call what.
  role: EndpointRole;
}

// The dispatcher's route table: every route with the credential it
// accepts. "either" routes accept a session or a scoped API key.
// Scope requirements come from the contract endpoint list, the
// single source both sides read, so a route added here without a
// contract scope entry refuses key calls instead of admitting them.
export const ROUTE_DEFS: RouteDef[] = [
  { method: "GET", pattern: "/", auth: "public", role: "public" },
  { method: "GET", pattern: "/health", auth: "public", role: "public" },
  { method: "GET", pattern: "/config", auth: "public", role: "public" },
  { method: "POST", pattern: "/merchants", auth: "public", role: "public" },
  { method: "POST", pattern: "/waitlist", auth: "public", role: "public" },
  { method: "POST", pattern: "/auth/session", auth: "public", role: "public" },
  { method: "POST", pattern: "/auth/otp/request", auth: "public", role: "public" },
  { method: "POST", pattern: "/auth/otp/verify", auth: "public", role: "public" },
  { method: "POST", pattern: "/auth/wallet/challenge", auth: "public", role: "public" },
  { method: "POST", pattern: "/auth/wallet/verify", auth: "public", role: "public" },
  { method: "POST", pattern: "/auth/wallet/link-challenge", auth: "session", role: "owner" },
  { method: "POST", pattern: "/auth/wallet/link", auth: "session", role: "owner" },
  { method: "GET", pattern: "/auth/wallet/links", auth: "session", role: "owner" },
  { method: "GET", pattern: "/merchants/:id", auth: "session", role: "owner" },
  { method: "POST", pattern: "/merchants/:id/tills", auth: "session", role: "owner" },
  { method: "GET", pattern: "/tills/:tillId", auth: "public", role: "public" },
  { method: "POST", pattern: "/relationships", auth: "session", role: "signed-in" },
  { method: "GET", pattern: "/relationships", auth: "session", role: "signed-in" },
  { method: "POST", pattern: "/relationships/:id/accept", auth: "session", role: "retailer" },
  { method: "GET", pattern: "/relationships/:id", auth: "session", role: "party" },
  { method: "POST", pattern: "/relationships/:id/terms", auth: "session", role: "party" },
  { method: "POST", pattern: "/relationships/:id/terms/:proposalId/confirm", auth: "session", role: "party" },
  { method: "POST", pattern: "/relationships/:id/terms/:proposalId/decline", auth: "session", role: "party" },
  { method: "POST", pattern: "/relationships/:id/pause", auth: "session", role: "party" },
  { method: "POST", pattern: "/relationships/:id/resume", auth: "session", role: "party" },
  { method: "POST", pattern: "/relationships/:id/trust-terms", auth: "session", role: "party" },
  { method: "POST", pattern: "/relationships/:id/advance-pause", auth: "session", role: "supplier" },
  { method: "POST", pattern: "/relationships/:id/advance-resume", auth: "session", role: "supplier" },
  { method: "POST", pattern: "/relationships/:id/advance-resume-request", auth: "session", role: "retailer" },
  { method: "POST", pattern: "/relationships/:id/close", auth: "session", role: "party" },
  { method: "POST", pattern: "/supplier/invites", auth: "session", role: "supplier" },
  { method: "GET", pattern: "/supplier/invites", auth: "session", role: "supplier" },
  { method: "POST", pattern: "/supplier/invites/:id/revoke", auth: "session", role: "supplier" },
  { method: "POST", pattern: "/shop/invites/preview", auth: "session", role: "retailer" },
  { method: "POST", pattern: "/shop/invites/accept", auth: "session", role: "retailer" },
  { method: "POST", pattern: "/shop/invites/decline", auth: "session", role: "retailer" },
  { method: "POST", pattern: "/advances", auth: "either", role: "supplier" },
  { method: "POST", pattern: "/advances/:id/confirm", auth: "session", role: "retailer" },
  { method: "POST", pattern: "/advances/:id/dispute", auth: "session", role: "retailer" },
  { method: "GET", pattern: "/advances", auth: "either", role: "party" },
  { method: "POST", pattern: "/sales", auth: "either", role: "retailer" },
  { method: "GET", pattern: "/sales", auth: "either", role: "party" },
  { method: "GET", pattern: "/sales/:id", auth: "either", role: "party" },
  { method: "POST", pattern: "/sales/:id/cancel", auth: "session", role: "retailer" },
  { method: "POST", pattern: "/sales/:id/invoice", auth: "session", role: "retailer" },
  { method: "POST", pattern: "/sales/:id/refund", auth: "session", role: "retailer" },
  { method: "POST", pattern: "/sales/:id/app-held-payment", auth: "session", role: "retailer" },
  { method: "POST", pattern: "/sales/:id/cash-payment", auth: "session", role: "retailer" },
  { method: "POST", pattern: "/sales/:id/pay-link", auth: "session", role: "retailer" },
  { method: "GET", pattern: "/proof/:paymentHash", auth: "public", role: "public" },
  { method: "GET", pattern: "/payments/:paymentHash", auth: "either", role: "party" },
  { method: "GET", pattern: "/obligations", auth: "either", role: "party" },
  { method: "GET", pattern: "/obligations/:id", auth: "either", role: "party" },
  { method: "POST", pattern: "/obligations/:id/retry", auth: "session", role: "party" },
  { method: "POST", pattern: "/obligations/:id/dispute", auth: "session", role: "party" },
  { method: "POST", pattern: "/obligations/:id/adjust", auth: "session", role: "party" },
  { method: "POST", pattern: "/obligations/:id/adjust/:proposalId/confirm", auth: "session", role: "party" },
  { method: "GET", pattern: "/receipts/:saleId", auth: "either", role: "party" },
  { method: "GET", pattern: "/receipts", auth: "either", role: "party" },
  { method: "GET", pattern: "/audit-events", auth: "either", role: "party" },
  { method: "POST", pattern: "/api-keys", auth: "session", role: "owner" },
  { method: "GET", pattern: "/api-keys", auth: "session", role: "owner" },
  { method: "DELETE", pattern: "/api-keys/:id", auth: "session", role: "owner" },
  { method: "POST", pattern: "/webhooks", auth: "session", role: "owner" },
  { method: "GET", pattern: "/webhooks", auth: "session", role: "owner" },
  { method: "DELETE", pattern: "/webhooks/:id", auth: "session", role: "owner" },
  { method: "GET", pattern: "/lsp/config", auth: "session", role: "signed-in" },
  { method: "POST", pattern: "/lsp/registration", auth: "session", role: "owner" },
  { method: "GET", pattern: "/liquidity", auth: "session", role: "signed-in" },
  { method: "POST", pattern: "/liquidity/top-up-requests", auth: "session", role: "owner" },
  { method: "GET", pattern: "/push/config", auth: "session", role: "owner" },
  { method: "GET", pattern: "/push/preferences", auth: "session", role: "owner" },
  { method: "PUT", pattern: "/push/preferences", auth: "session", role: "owner" },
  { method: "POST", pattern: "/push/subscriptions", auth: "session", role: "owner" },
  { method: "DELETE", pattern: "/push/subscriptions", auth: "session", role: "owner" },
  { method: "POST", pattern: "/push/test", auth: "session", role: "owner" },
  { method: "GET", pattern: "/relationships/:id/large-settlement", auth: "session", role: "party" },
  { method: "POST", pattern: "/relationships/:id/large-settlement", auth: "session", role: "retailer" },
  { method: "GET", pattern: "/relationships/:id/keysend-payout", auth: "session", role: "party" },
  { method: "POST", pattern: "/relationships/:id/keysend-payout", auth: "session", role: "retailer" },
  { method: "GET", pattern: "/relationships/:id/hold-invoice", auth: "session", role: "party" },
  { method: "POST", pattern: "/relationships/:id/hold-invoice", auth: "session", role: "retailer" },
  { method: "POST", pattern: "/relationships/:id/hold-invoice/fund", auth: "session", role: "supplier" },
  { method: "POST", pattern: "/relationships/:id/hold-invoice/confirm", auth: "session", role: "retailer" },
  { method: "POST", pattern: "/relationships/:id/hold-invoice/cancel", auth: "session", role: "party" },
  { method: "POST", pattern: "/relationships/:id/hold-invoice/dispute", auth: "session", role: "party" },
  { method: "POST", pattern: "/relationships/:id/large-settlement/cancel", auth: "session", role: "retailer" },
  { method: "POST", pattern: "/trial/claim", auth: "public", role: "public" },
  { method: "POST", pattern: "/trial/lsp/config", auth: "public", role: "public" },
  { method: "POST", pattern: "/trial/lsp/registration", auth: "public", role: "public" },
  { method: "POST", pattern: "/trial/lsp/accept-channel", auth: "public", role: "public" },
  { method: "POST", pattern: "/trial/demo-sale", auth: "public", role: "public" },
  { method: "GET", pattern: "/trial/demo-sale/:id", auth: "public", role: "public" },
  // Customer pay links and the customer wallet dispatch as
  // public routes, like the trial routes: the link token or
  // the customer session is checked in the handler, and neither
  // credential ever resolves as a merchant session.
  { method: "GET", pattern: "/pay/:token", auth: "public", role: "public" },
  { method: "POST", pattern: "/pay/:token/reserve", auth: "public", role: "public" },
  { method: "POST", pattern: "/pay/:token/release", auth: "public", role: "public" },
  { method: "POST", pattern: "/pay/:token/payment", auth: "public", role: "public" },
  { method: "POST", pattern: "/pay/:token/fee-cover", auth: "public", role: "customer" },
  { method: "POST", pattern: "/customer/wallet/challenge", auth: "public", role: "public" },
  { method: "POST", pattern: "/customer/wallet/verify", auth: "public", role: "public" },
  { method: "POST", pattern: "/customer/claim", auth: "public", role: "customer" },
  { method: "GET", pattern: "/customer/claim", auth: "public", role: "customer" },
  { method: "POST", pattern: "/customer/lsp/config", auth: "public", role: "customer" },
  { method: "POST", pattern: "/customer/lsp/registration", auth: "public", role: "customer" },
  { method: "POST", pattern: "/customer/lsp/accept-channel", auth: "public", role: "customer" },
];

const ENDPOINT_SCOPES = new Map<string, string>();
for (const endpoint of ENDPOINTS) {
  if (endpoint.scope) ENDPOINT_SCOPES.set(`${endpoint.method} ${endpoint.path}`, endpoint.scope);
}

// The route table and the contract endpoint list must name the
// same role for every shared route, and every contract endpoint
// must have a route. A mismatch stops startup instead of serving
// a route under a role the contract does not grant.
{
  const contractRoles = new Map(ENDPOINTS.map((e) => [`${e.method} ${e.path}`, e.role]));
  for (const def of ROUTE_DEFS) {
    if (def.pattern === "/") continue;
    const contractRole = contractRoles.get(`${def.method} ${def.pattern}`);
    if (contractRole !== def.role) {
      throw new Error(`Route ${def.method} ${def.pattern} role ${def.role} disagrees with the contract role ${contractRole ?? "missing"}.`);
    }
    contractRoles.delete(`${def.method} ${def.pattern}`);
  }
  if (contractRoles.size > 0) {
    throw new Error(`Contract endpoints without routes: ${[...contractRoles.keys()].join(", ")}.`);
  }
}

// The route table with each route's required key scope, read from
// the contract list. Tests hold this table against the contract so
// a key route can never ship without a scope entry.
export function routeAuthTable(): Array<{ method: string; pattern: string; auth: RouteAuth; scope?: string }> {
  return ROUTE_DEFS.map((def) => ({
    method: def.method,
    pattern: def.pattern,
    auth: def.auth,
    scope: ENDPOINT_SCOPES.get(`${def.method} ${def.pattern}`),
  }));
}

interface Route {
  method: string;
  pattern: string;
  segments: string[];
  auth: RouteAuth;
  handler: (ctx: Context) => Promise<HandlerResult>;
}

function matchRoute(routes: Route[], method: string, pathname: string): { route: Route; params: Record<string, string> } | null {
  const parts = pathname.split("/").filter((part) => part.length > 0);
  for (const candidate of routes) {
    if (candidate.method !== method) continue;
    if (candidate.segments.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < parts.length; i++) {
      const segment = candidate.segments[i];
      if (segment.startsWith(":")) {
        try {
          params[segment.slice(1)] = decodeURIComponent(parts[i]);
        } catch {
          // A malformed percent escape in the path is a bad
          // request, never a reason to stop serving.
          fail(400, ErrorCode.ValidationError, "The request path could not be read.");
        }
      } else if (segment !== parts[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return { route: candidate, params };
  }
  return null;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > 1_000_000) {
      fail(400, ErrorCode.ValidationError, "The request body is too large.");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseBody(rawBody: string): Record<string, unknown> {
  if (rawBody.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    fail(400, ErrorCode.ValidationError, "The request body is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail(400, ErrorCode.ValidationError, "The request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

export interface CreateAppOptions {
  // A fake push sender for tests, standing in for the push
  // services. Production never sets it.
  pushSender?: PushSender;
  // An injected trial claim sender for tests, standing in
  // for the issuer wallet send. Production leaves it unset and the
  // sender comes from configuration: the capture path when
  // set, else the issuer key, else no trial claims.
  trialSender?: TrialClaimSender;
}

export function createApp(config: Config, options: CreateAppOptions = {}) {
  const db = openDatabase(config.dbPath);
  const clients = new Map<string, FiberClient>();
  for (const node of config.nodes) {
    clients.set(node.role, new FiberClient(node.rpcUrl));
  }
  const merchantClient = clients.get("merchant") as FiberClient;
  const supplierClient = clients.get("supplier") as FiberClient;
  const hubClient = clients.get("hub") as FiberClient;

  // The chain hash is read live from the merchant node and cached.
  // Records carry it so receipts and QR payloads stay bound to the
  // network they were created on.
  let chainHashCache: string | null = null;
  async function readChainHash(): Promise<string> {
    if (chainHashCache) return chainHashCache;
    const hash = await merchantClient.chainHash();
    if (hash) chainHashCache = hash;
    return hash;
  }
  // Invoice creation checks the live chain identity against the value
  // pinned at startup. A mismatch means the node is not on the chain
  // the ledger records, so no invoice is issued.
  async function verifyChainHash(): Promise<string> {
    const pinned = await readChainHash();
    const live = await merchantClient.chainHash();
    if (!pinned || !live || live !== pinned) {
      throw new Error("chain identity mismatch");
    }
    return pinned;
  }
  void readChainHash().catch(() => undefined);

  // The reconciler owns payment outcomes: it confirms sales from
  // recipient-side invoice reads, settles supplier legs, retries
  // failures, and completes refunds. It reloads open work from the
  // database on every tick, so a restart resumes cleanly.
  const reconciler = new Reconciler({
    db,
    merchant: merchantClient,
    supplier: supplierClient,
    hub: hubClient,
    chainHash: verifyChainHash,
    config,
  });
  reconciler.start();

  // The delivery worker sends queued webhook deliveries on their
  // stored schedule, beside the reconciler.
  const webhookWorker = new WebhookWorker({ db, config });
  webhookWorker.start();

  const rateLimiter = new RateLimiter();

  // The LSP service carries the operator token for the hosted LSP
  // node. It stays inside this process; clients receive tenant
  // access tokens only.
  const lsp = new LspService(config);
  reconciler.setFeeCoverDriver(() =>
    reconcilePayLinkFeeCovers({ db, lsp, hubClient, config } as Context),
  );

  // The trial claim sender: an injected sender for tests, else
  // the configured capture path or issuer key, else null and
  // claim requests answer not available.
  const trialSender = options.trialSender ?? createTrialSender(config);

  const handlers: Record<string, Route["handler"]> = {
    "GET /": async () => ({
      status: 200,
      body: {
        service: "rovlo-backend",
        description: "Supplier credit records and Fiber settlement for small retailers.",
        endpoints: ["/health"],
      },
    }),
    "GET /health": async () => {
      const nodes = await Promise.all(
        config.nodes.map((node) => nodeHealth(node.role, clients.get(node.role) as FiberClient)),
      );
      const reachableCount = nodes.filter((node) => node.reachable).length;
      const ok = reachableCount === nodes.length;
      const degraded = reachableCount > 0 && !ok;
      // Readiness semantics: 200 only when every node is reachable.
      // A degraded mesh answers 503 with the same per-node detail in
      // the body, so status-code-only monitors see the failure.
      return {
        status: ok ? 200 : 503,
        body: {
          ok,
          degraded,
          service: "rovlo-backend",
          settlementEnabled: config.settlementEnabled,
          nodes,
        },
      };
    },
    "POST /merchants": createMerchant,
    "POST /waitlist": joinWaitlist,
    "POST /auth/session": createSessionHandler,
    "POST /auth/otp/request": requestSignInCode,
    "POST /auth/otp/verify": verifySignInCodeHandler,
    "POST /auth/wallet/challenge": walletChallengeHandler,
    "POST /auth/wallet/verify": walletVerifyHandler,
    "POST /auth/wallet/link-challenge": walletChallengeHandler,
    "POST /auth/wallet/link": walletLinkHandler,
    "GET /auth/wallet/links": walletLinksHandler,
    "GET /merchants/:id": getMerchantHandler,
    "POST /merchants/:id/tills": createTill,
    "GET /tills/:tillId": getTillPublic,
    "POST /relationships": createRelationship,
    "GET /relationships": listRelationships,
    "POST /relationships/:id/accept": acceptRelationship,
    "GET /relationships/:id": getRelationshipHandler,
    "POST /relationships/:id/terms": proposeTerms,
    "POST /relationships/:id/terms/:proposalId/confirm": confirmTerms,
    "POST /relationships/:id/terms/:proposalId/decline": declineTerms,
    "POST /relationships/:id/pause": pauseRelationship,
    "POST /relationships/:id/resume": resumeRelationship,
    "POST /relationships/:id/trust-terms": agreeTrustTerms,
    "POST /relationships/:id/advance-pause": pauseAdvances,
    "POST /relationships/:id/advance-resume": resumeAdvances,
    "POST /relationships/:id/advance-resume-request": requestAdvanceResume,
    "POST /relationships/:id/close": closeRelationship,
    "POST /supplier/invites": createSupplierInvite,
    "GET /supplier/invites": listSupplierInvites,
    "POST /supplier/invites/:id/revoke": revokeSupplierInvite,
    "POST /shop/invites/preview": previewShopInvite,
    "POST /shop/invites/accept": acceptShopInvite,
    "POST /shop/invites/decline": declineShopInvite,
    "POST /advances": createAdvance,
    "POST /advances/:id/confirm": confirmAdvance,
    "POST /advances/:id/dispute": disputeAdvance,
    "GET /advances": listAdvances,
    "POST /sales": createSale,
    "GET /sales": listSales,
    "GET /sales/:id": getSaleHandler,
    "POST /sales/:id/cancel": cancelSale,
    "POST /sales/:id/invoice": reissueInvoice,
    "POST /sales/:id/refund": refundSale,
    "POST /sales/:id/app-held-payment": recordAppHeldPayment,
    "POST /sales/:id/cash-payment": cashPayment,
    "GET /proof/:paymentHash": publicProofHandler,
    "GET /payments/:paymentHash": getPaymentHandler,
    "GET /obligations": listObligations,
    "GET /obligations/:id": getObligationHandler,
    "POST /obligations/:id/retry": retryObligation,
    "POST /obligations/:id/dispute": disputeObligation,
    "POST /obligations/:id/adjust": adjustObligation,
    "POST /obligations/:id/adjust/:proposalId/confirm": confirmAdjustmentProposal,
    "GET /receipts/:saleId": getReceipt,
    "GET /receipts": listReceipts,
    "GET /config": getPublicConfig,
    "GET /audit-events": listAuditEvents,
    "POST /api-keys": createApiKey,
    "GET /api-keys": listApiKeys,
    "DELETE /api-keys/:id": revokeApiKey,
    "POST /webhooks": createWebhook,
    "GET /webhooks": listWebhooks,
    "DELETE /webhooks/:id": disableWebhook,
    "GET /lsp/config": getLspConfig,
    "POST /lsp/registration": registerLspTenant,
    "GET /liquidity": getLiquidity,
    "POST /liquidity/top-up-requests": createLiquidityTopUpRequest,
    "GET /push/config": getPushConfig,
    "GET /push/preferences": getPushPreferences,
    "PUT /push/preferences": putPushPreferences,
    "POST /push/subscriptions": createPushSubscription,
    "DELETE /push/subscriptions": deletePushSubscriptionHandler,
    "POST /push/test": sendPushTest,
    "GET /relationships/:id/large-settlement": getLargeSettlement,
    "POST /relationships/:id/large-settlement": sendLargeSettlement,
    "GET /relationships/:id/keysend-payout": getKeysendPayout,
    "POST /relationships/:id/keysend-payout": sendKeysendPayout,
    "GET /relationships/:id/hold-invoice": getHoldInvoice,
    "POST /relationships/:id/hold-invoice": createHoldInvoice,
    "POST /relationships/:id/hold-invoice/fund": fundHoldInvoice,
    "POST /relationships/:id/hold-invoice/confirm": confirmHoldInvoice,
    "POST /relationships/:id/hold-invoice/cancel": cancelHoldInvoice,
    "POST /relationships/:id/hold-invoice/dispute": disputeHoldInvoice,
    "POST /relationships/:id/large-settlement/cancel": cancelLargeSettlement,
    "POST /trial/claim": trialClaim,
    "POST /trial/lsp/config": getTrialLspConfig,
    "POST /trial/lsp/registration": registerTrialLspTenant,
    "POST /trial/lsp/accept-channel": acceptTrialChannel,
    "POST /trial/demo-sale": createTrialDemoSale,
    "GET /trial/demo-sale/:id": getTrialDemoSale,
    "POST /sales/:id/pay-link": mintSalePayLink,
    "GET /pay/:token": getPayLink,
    "POST /pay/:token/reserve": reservePayLink,
    "POST /pay/:token/release": releasePayLink,
    "POST /pay/:token/payment": reportPayLinkPayment,
    "POST /pay/:token/fee-cover": payLinkFeeCover,
    "POST /customer/wallet/challenge": customerWalletChallengeHandler,
    "POST /customer/wallet/verify": customerWalletVerify,
    "POST /customer/claim": customerClaim,
    "GET /customer/claim": getCustomerClaim,
    "POST /customer/lsp/config": customerLspConfig,
    "POST /customer/lsp/registration": customerLspRegistration,
    "POST /customer/lsp/accept-channel": customerAcceptChannel,
  };

  const routes: Route[] = ROUTE_DEFS.map((def) => {
    const handler = handlers[`${def.method} ${def.pattern}`];
    if (!handler) throw new Error(`No handler registered for ${def.method} ${def.pattern}`);
    return {
      method: def.method,
      pattern: def.pattern,
      segments: def.pattern.split("/").filter((part) => part.length > 0),
      auth: def.auth,
      handler,
    };
  });

  // Records one API-key call with its outcome status. The log holds
  // method, path, and status only, and a logging failure never
  // fails the request it describes.
  function logApiCall(principal: { id: string; merchantId: string } | null, method: string, path: string, status: number): void {
    if (!principal) return;
    try {
      insertApiCallLog(db, {
        id: newId("call_"),
        api_key_id: principal.id,
        merchant_id: principal.merchantId,
        method,
        path,
        status,
        created_at: nowIso(),
      });
    } catch (error) {
      console.error("API call log failed:", error);
    }
  }

  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const method = request.method ?? "GET";
    let url: URL;
    let crossOrigin: Record<string, string>;
    let matchedRoute: Route;
    let params: Record<string, string>;
    // Routing runs inside the same error shaping as the handlers:
    // a path that cannot be read answers 400 and the service
    // keeps serving, instead of the request taking the process
    // down with it.
    try {
      url = new URL(request.url ?? "/", "http://localhost");
      if (answerPreflight(request, response, config)) return;
      crossOrigin = corsHeaders(request, config);
      const matched = matchRoute(routes, method, url.pathname);
      if (!matched) {
        const liveStatePath = url.pathname.startsWith("/pay/") || url.pathname.startsWith("/customer/");
        sendJson(
          response,
          404,
          errorBody(ErrorCode.NotFound, "The requested record was not found.", {}),
          liveStatePath ? mergeHeaders(crossOrigin, { "Cache-Control": "no-store", Pragma: "no-cache" }) : crossOrigin,
        );
        return;
      }
      matchedRoute = matched.route;
      params = matched.params;
    } catch (error) {
      try {
        if (error instanceof ApiFailure) {
          sendJson(response, error.status, errorBody(error.code, error.message, error.details), corsHeaders(request, config));
        } else {
          console.error("Unhandled routing error:", error);
          if (!response.headersSent) {
            sendJson(response, 500, errorBody(ErrorCode.InternalError, "The request could not be completed.", {}), corsHeaders(request, config));
          }
        }
      } catch {
        // The caller is already gone; nothing else can be sent.
      }
      return;
    }
    let result: HandlerResult | null = null;
    let idempotency: { principalId: string; endpoint: string; key: string; fingerprint: string } | null = null;
    let logPrincipal: { id: string; merchantId: string } | null = null;
    try {
      const rawBody = method === "GET" ? "" : await readBody(request);
      // The session resolves first. Without a session, a presented
      // API key resolves to its owner merchant. A key arrives as a
      // Bearer token or in the X-Api-Key header. An unknown or
      // revoked key resolves to nothing, and the two cases read
      // the same to the caller.
      const token = bearerToken(request.headers.authorization);
      const headerKey = request.headers["x-api-key"];
      const keySecret = token.startsWith(API_KEY_PREFIX)
        ? token
        : typeof headerKey === "string" && headerKey.trim().length > 0
          ? headerKey.trim()
          : "";
      let merchant: MerchantRow | null = null;
      let apiKey: { id: string; scopes: string[] } | null = null;
      let keyAttemptFailed = false;
      if (matchedRoute.auth !== "public") {
        merchant = authenticate(db, token) ?? null;
        if (!merchant && keySecret.length > 0) {
          const principal = authenticateApiKey(db, keySecret);
          if (principal) {
            merchant = principal.merchant;
            apiKey = { id: principal.key.id, scopes: principal.scopes };
            logPrincipal = { id: principal.key.id, merchantId: principal.merchant.id };
          } else {
            keyAttemptFailed = true;
          }
        }
      }
      // Rate limits count every call that matched a route. The
      // bucket follows the caller: an API key counts against its
      // own bucket, a session against its merchant, and a caller
      // with neither, including failed key attempts, against the
      // socket address. Forwarding headers never set the bucket,
      // so a caller cannot rename its way into a fresh allowance.
      // Health reads are exempt.
      if (matchedRoute.pattern !== "/health") {
        // Trial claims count against their own tighter bucket
        // per caller address, beside the per-wallet 24-hour
        // rule in the handler: the claim sends real testnet
        // funds, so address churn alone cannot drain the
        // issuer wallet at the general call rate.
        const trialClaimCall = matchedRoute.pattern === "/trial/claim";
        // Pay link calls count per caller address and link, so
        // one polling page or one guessed token cannot spend
        // the general allowance, and the signed customer claim
        // counts per caller address like the landing claim.
        // Customer wallet proof calls count tighter still, and
        // signed-in customer calls count against the session.
        const payLinkCall = matchedRoute.pattern.startsWith("/pay/");
        const customerClaimCall = matchedRoute.pattern === "/customer/claim" && method === "POST";
        const customerProofCall =
          matchedRoute.pattern === "/customer/wallet/challenge" ||
          matchedRoute.pattern === "/customer/wallet/verify";
        const customerCall = matchedRoute.pattern.startsWith("/customer/");
        const callerAddress = request.socket.remoteAddress ?? "unknown";
        const customerWallet = customerCall ? authenticateCustomer(db, token) : undefined;
        const payLinkClass = matchedRoute.pattern.endsWith("/fee-cover")
          ? "fee-cover"
          : matchedRoute.pattern.endsWith("/reserve")
            ? "reserve"
            : matchedRoute.pattern.endsWith("/report")
              ? "report"
              : method === "GET"
                ? "read"
                : "write";
        const customerClass = matchedRoute.pattern.includes("/lsp/registration")
          ? "registration"
          : matchedRoute.pattern.includes("/lsp/config")
            ? "config"
            : matchedRoute.pattern.includes("/accept")
              ? "accept"
              : matchedRoute.pattern.includes("/claim")
                ? "claim-state"
                : "other";
        // Every class also counts against one aggregate
        // bucket, so classes cannot each spend the full
        // allowance and multiply the total. Class caps keep
        // read polls from starving fee-cover and reserve.
        const classCap = (aggregate: number, numerator: number, denominator: number) =>
          Math.min(aggregate, Math.max(1, Math.ceil((aggregate * numerator) / denominator)));
        const buckets: Array<{ key: string; limitPerMinute: number }> = trialClaimCall
          ? [{ key: `trial-claim:ip:${callerAddress}`, limitPerMinute: config.trialClaimRateLimitPerMinute }]
          : payLinkCall
            ? [
                {
                  key: `pay-link:all:ip:${callerAddress}:link:${sha256Hex(params.token ?? "")}`,
                  limitPerMinute: config.payLinkRateLimitPerMinute,
                },
                {
                  key: `pay-link:${payLinkClass}:ip:${callerAddress}:link:${sha256Hex(params.token ?? "")}`,
                  limitPerMinute: classCap(
                    config.payLinkRateLimitPerMinute,
                    payLinkClass === "read" ? 75 : payLinkClass === "fee-cover" ? 25 : 10,
                    120,
                  ),
                },
              ]
            : customerClaimCall
              ? [{ key: `customer-claim:ip:${callerAddress}`, limitPerMinute: config.customerClaimRateLimitPerMinute }]
              : customerProofCall
                ? [{ key: `customer-proof:ip:${callerAddress}`, limitPerMinute: config.customerProofRateLimitPerMinute }]
                : customerCall && customerWallet
                  ? [
                      {
                        key: `customer:${customerWallet.id}:all`,
                        limitPerMinute: config.rateLimitPerMinute,
                      },
                      {
                        key: `customer:${customerWallet.id}:${customerClass}`,
                        limitPerMinute: classCap(
                          config.rateLimitPerMinute,
                          customerClass === "registration" ? 10 : 20,
                          100,
                        ),
                      },
                    ]
                  : customerCall
                    ? [
                        {
                          key: `customer-ip:${callerAddress}:all`,
                          limitPerMinute: Math.min(60, config.rateLimitPerMinute),
                        },
                        {
                          key: `customer-ip:${callerAddress}:${customerClass}`,
                          limitPerMinute: Math.min(30, config.rateLimitPerMinute),
                        },
                      ]
                    : apiKey
                      ? [{ key: `key:${apiKey.id}`, limitPerMinute: config.apiKeyRateLimitPerMinute }]
                      : merchant
                        ? [{ key: `merchant:${merchant.id}`, limitPerMinute: config.rateLimitPerMinute }]
                        : [{ key: `ip:${callerAddress}`, limitPerMinute: config.rateLimitPerMinute }];
        const verdict = rateLimiter.checkAll(buckets);
        if (!verdict.allowed) {
          result = {
            status: 429,
            body: errorBody(ErrorCode.RateLimited, "Too many calls. Wait and retry.", {
              retryAfterSeconds: verdict.retryAfterSeconds,
            }),
            headers: {
              "Retry-After": String(verdict.retryAfterSeconds),
              ...(matchedRoute.pattern.startsWith("/pay/") || matchedRoute.pattern.startsWith("/customer/")
                ? { "Cache-Control": "no-store", Pragma: "no-cache" }
                : {}),
            },
          };
        }
      }
      if (!result) {
        if (matchedRoute.auth !== "public" && !merchant) {
          if (keyAttemptFailed) {
            fail(401, ErrorCode.Unauthorized, "A valid API key or session token is required.");
          }
          fail(401, ErrorCode.Unauthorized, "A valid session token is required.");
        }
        // A refused key call is written to the audit trail, so the
        // merchant can see which key was turned away, from which
        // endpoint, and what scope it needed. The event joins the
        // relationship the call pointed at when the merchant is a
        // party to it, so it reads beside the records it concerns.
        const rejectKeyCall = (requiredScopes: string[], message: string): never => {
          const key = apiKey as { id: string; scopes: string[] };
          const owner = merchant as MerchantRow;
          let relationshipId: string | undefined;
          try {
            const parsed = parseBody(rawBody);
            const fromBody = parsed.relationshipId;
            if (typeof fromBody === "string" && fromBody.length > 0) {
              const relationship = getRelationship(db, fromBody);
              if (relationship && (relationship.supplier_id === owner.id || relationship.retailer_id === owner.id)) {
                relationshipId = relationship.id;
              }
            }
          } catch {
            relationshipId = undefined;
          }
          if (!relationshipId && params.id) {
            const sale = getSale(db, params.id);
            const obligation = sale ? undefined : getObligation(db, params.id);
            const advance = sale || obligation ? undefined : getAdvance(db, params.id);
            const found = sale?.relationship_id ?? obligation?.relationship_id ?? advance?.relationship_id;
            if (found) {
              const relationship = getRelationship(db, found);
              if (relationship && (relationship.supplier_id === owner.id || relationship.retailer_id === owner.id)) {
                relationshipId = relationship.id;
              }
            }
          }
          if (!relationshipId && params.saleId) {
            const sale = getSale(db, params.saleId);
            if (sale) {
              const relationship = getRelationship(db, sale.relationship_id);
              if (relationship && (relationship.supplier_id === owner.id || relationship.retailer_id === owner.id)) {
                relationshipId = relationship.id;
              }
            }
          }
          try {
            appendAudit(db, {
              type: "api_key.scope_rejected",
              relationshipId,
              actorId: owner.id,
              data: {
                apiKeyId: key.id,
                endpoint: `${method} ${matchedRoute.pattern}`,
                requiredScopes: requiredScopes.join(","),
              },
            });
          } catch (error) {
            console.error("Scope rejection audit failed:", error);
          }
          return fail(403, ErrorCode.Forbidden, message, {
            requiredScopes,
          });
        };
        if (apiKey && matchedRoute.auth === "session") {
          rejectKeyCall([], "This API key cannot call that endpoint.");
        }
        if (apiKey && matchedRoute.auth === "either") {
          const requiredScope = ENDPOINT_SCOPES.get(`${method} ${matchedRoute.pattern}`);
          if (!requiredScope || !apiKey.scopes.includes(requiredScope)) {
            rejectKeyCall(requiredScope ? [requiredScope] : [], "This API key does not include the scope this endpoint requires.");
          }
        }
        // Idempotency records make a repeated write return its first
        // result. The key is claimed before the handler runs: an
        // in-progress row goes in first, so a concurrent repeat finds
        // the claim instead of running the write twice. Every
        // auth endpoint is excluded: sign-in answers carry a
        // session token, and a stored answer would keep that
        // token readable in the database and replayable by
        // anyone holding the key. A repeat sign-in issues a
        // fresh session instead. The secret-bearing creates are
        // excluded for the same reason: their responses are never
        // stored, so a secret can never be replayed. Stored
        // answers live 24 hours; older rows are deleted here and
        // at startup, so no response is kept indefinitely.
        const secretBearingCreate =
          method === "POST" &&
          (url.pathname === "/api-keys" ||
            url.pathname === "/webhooks" ||
            url.pathname === "/lsp/registration" ||
            url.pathname === "/trial/claim" ||
            url.pathname === "/trial/lsp/registration" ||
            url.pathname === "/supplier/invites" ||
            url.pathname === "/customer/wallet/verify" ||
            url.pathname === "/customer/lsp/registration" ||
            /^\/sales\/[^/]+\/pay-link$/.test(url.pathname));
        // Pay link attempt calls and the customer claim answer a
        // live state. Their answers are never stored for replay,
        // and the attempt identifier or the claim record is the
        // repeat guard.
        const liveStateWrite =
          method === "POST" &&
          (url.pathname.startsWith("/pay/") || url.pathname === "/customer/claim");
        const idempotencyKey = request.headers["idempotency-key"];
        // Secret-bearing creates never store a response for replay.
        // Presenting an idempotency key to one is refused outright,
        // so a caller cannot mistake a fresh secret for a replay.
        if (secretBearingCreate && typeof idempotencyKey === "string" && idempotencyKey.length > 0) {
          fail(400, ErrorCode.ValidationError, "This request does not accept an Idempotency-Key header. Its response carries a secret and is never stored for replay.", {});
        }
        if (liveStateWrite && typeof idempotencyKey === "string" && idempotencyKey.length > 0) {
          fail(400, ErrorCode.ValidationError, "This request does not accept an Idempotency-Key header. Its answer is a live state and is never stored for replay.", {});
        }
        if (
          (method === "POST" || method === "PUT" || method === "DELETE") &&
          typeof idempotencyKey === "string" &&
          idempotencyKey.length > 0 &&
          !url.pathname.startsWith("/auth/") &&
          !secretBearingCreate &&
          !liveStateWrite
        ) {
          // Trial calls carry no session, so their idempotency
          // principal is the trial token hash: one claim can
          // never replay another claim's stored response by
          // reusing its idempotency key.
          const principalId = apiKey
            ? `apikey:${apiKey.id}`
            : merchant
              ? merchant.id
              : url.pathname.startsWith("/trial/") && token.length > 0
                ? `trial:${sha256Hex(token)}`
                : url.pathname.startsWith("/customer/") && token.length > 0
                  ? `customer:${sha256Hex(token)}`
                  : "public";
          const endpoint = `${method} ${url.pathname}`;
          const fingerprint = createHash("sha256").update(`${method}${url.pathname}${rawBody}`).digest("hex");
          const claim = withImmediateTransaction(db, (): { existing: IdempotencyRow | null } => {
            // Rows past 24 hours go first, along with any auth
            // or secret-bearing answer stored before those
            // endpoints were excluded: a session token or secret
            // must not sit in this table waiting to be replayed.
            const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
            db.prepare(
              `DELETE FROM idempotency_keys
               WHERE created_at < ?
                  OR endpoint LIKE '% /auth/%'
                  OR endpoint IN ('POST /api-keys', 'POST /webhooks', 'POST /lsp/registration', 'POST /supplier/invites', 'POST /customer/lsp/registration', 'POST /customer/claim', 'POST /customer/wallet/verify')
                  OR endpoint LIKE 'POST /pay/%'
                  OR endpoint LIKE 'POST /sales/%/pay-link'`,
            ).run(cutoff);
            const existing = db
              .prepare("SELECT * FROM idempotency_keys WHERE principal_id = ? AND endpoint = ? AND key = ?")
              .get(principalId, endpoint, idempotencyKey) as IdempotencyRow | undefined;
            if (existing) return { existing };
            db.prepare(
              `INSERT INTO idempotency_keys (key, principal_id, endpoint, fingerprint, response_status, response_json, created_at)
               VALUES (?, ?, ?, ?, 0, 'null', ?)`,
            ).run(idempotencyKey, principalId, endpoint, fingerprint, nowIso());
            return { existing: null };
          });
          if (claim.existing) {
            if (claim.existing.fingerprint !== fingerprint) {
              fail(409, ErrorCode.IdempotencyConflict, "This idempotency key was already used with a different request.", {});
            }
            if (claim.existing.response_status === 0) {
              fail(409, ErrorCode.Conflict, "A request with this idempotency key is still in progress. Retry shortly.", {});
            }
            result = { status: claim.existing.response_status, body: JSON.parse(claim.existing.response_json) };
          } else {
            idempotency = { principalId, endpoint, key: idempotencyKey, fingerprint };
          }
        }
        if (!result) {
          const ctx: Context = {
            db,
            merchant,
            apiKey,
            params,
            query: url.searchParams,
            body: parseBody(rawBody),
            readChainHash: verifyChainHash,
            merchantClient,
            supplierClient,
            hubClient,
            reconciler,
            lsp,
            config,
            bearerToken: token,
            trialSender,
            pushSender: options.pushSender,
          };
          result = await matchedRoute.handler(ctx);
        }
      }
    } catch (error) {
      if (error instanceof ApiFailure) {
        result = failureResult(error);
      } else {
        console.error("Unhandled error:", error);
        result = {
          status: 500,
          body: errorBody(ErrorCode.InternalError, "The request could not be completed.", {}),
        };
      }
    }
    const finalResult = result as HandlerResult;
    // Recording the replay result and sending the answer are
    // guarded the same way: a failure in either is logged, and
    // neither takes the process down after the handler ran.
    try {
      if (idempotency) {
        if (finalResult.status < 500) {
          // The claimed row now carries the first result for replays.
          db.prepare(
            "UPDATE idempotency_keys SET response_status = ?, response_json = ? WHERE principal_id = ? AND endpoint = ? AND key = ?",
          ).run(
            finalResult.status,
            JSON.stringify(finalResult.replayBody ?? finalResult.body),
            idempotency.principalId,
            idempotency.endpoint,
            idempotency.key,
          );
        } else {
          // A server failure releases the claim so a retry can proceed.
          db.prepare("DELETE FROM idempotency_keys WHERE principal_id = ? AND endpoint = ? AND key = ?").run(
            idempotency.principalId,
            idempotency.endpoint,
            idempotency.key,
          );
        }
      }
      logApiCall(logPrincipal, method, url.pathname, finalResult.status);
      sendJson(response, finalResult.status, finalResult.body, mergeHeaders(crossOrigin, finalResult.headers));
    } catch (error) {
      console.error("Answer delivery failed:", error);
    }
  };
  // Stops the background workers this app started. The server
  // entry never calls it; in-process tests close the app they
  // created so the process can exit.
  return Object.assign(handler, {
    close: (): void => {
      reconciler.stop();
      webhookWorker.stop();
    },
  });
}
