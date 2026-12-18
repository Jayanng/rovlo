import type {
  ApiError,
  AppHeldPaymentRequest,
  CustomerChannelAcceptRequest,
  CustomerChannelAcceptResult,
  CustomerClaimStatus,
  CustomerClaimView,
  CustomerLspRegistration,
  CustomerSession,
  CustomerWalletProofRequest,
  Asset,
  LspNetworkConfig,
  LspRegistration,
  LiquidityResponse,
  HoldView,
  KeysendView,
  LargeSettlementView,
  LiquidityTopUpRecord,
  LspRegistrationRequest,
  Obligation,
  PayLinkAttemptRequest,
  PayLinkFeeCoverRequest,
  PayLinkFeeCoverView,
  PayLinkPaymentRequest,
  PayLinkView,
  PushConfig,
  PushNotificationPayload,
  PushPreferences,
  PushSubscriptionRequest,
  PushTestResult,
  PublicConfig,
  QrPayload,
  Receipt,
  Sale,
  ShareReason,
  TermsProposal,
  SalePayLink,
  SupplierInvite,
  Terms,
  TrialClaimRequest,
  TrialClaimResult,
  TrialDemoSale,
} from "./types.js";
import {
  ApiScope,
  CUSTOMER_CHANNEL_MAX_BASE_UNITS,
  CUSTOMER_CHANNEL_MIN_BASE_UNITS,
  CUSTOMER_CLAIM_CKB_BASE_UNITS,
  CUSTOMER_CLAIM_RVD_BASE_UNITS,
  CUSTOMER_FRESH_WALLET_MAX_CLEAR_BASE_UNITS,
  payLinkFeeCapBaseUnits,
  WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
  WebhookEvent,
} from "./status.js";

const BASE_UNITS = /^(0|[1-9][0-9]*)$/;
const HEX_32 = /^0x[0-9a-fA-F]{64}$/;

export function isBaseUnits(value: unknown): value is string {
  return typeof value === "string" && BASE_UNITS.test(value);
}

export function isChainHash(value: unknown): value is string {
  return typeof value === "string" && HEX_32.test(value);
}

export function validateAsset(asset: unknown): string[] {
  const problems: string[] = [];
  const a = asset as Partial<Asset> | undefined;
  if (!a || typeof a !== "object") return ["asset missing"];
  if (typeof a.code !== "string" || a.code.length === 0) problems.push("asset code");
  if (typeof a.decimals !== "number" || !Number.isInteger(a.decimals) || a.decimals < 0 || a.decimals > 18) {
    problems.push("asset decimals");
  }
  if (a.udtTypeScript !== undefined) {
    const s = a.udtTypeScript;
    if (!isChainHash(s.codeHash)) problems.push("udt codeHash");
    if (!["type", "data", "data1", "data2"].includes(s.hashType)) problems.push("udt hashType");
    if (typeof s.args !== "string" || !/^0x[0-9a-fA-F]*$/.test(s.args)) problems.push("udt args");
  }
  return problems;
}

export function parseQrPayload(text: string): QrPayload {
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (raw.v !== 1) throw new Error("unsupported QR payload version");
  if (!isChainHash(raw.chainHash)) throw new Error("invalid chainHash");
  if (typeof raw.tillId !== "string" || !raw.tillId.startsWith("till_")) throw new Error("invalid tillId");
  if (typeof raw.saleId !== "string" || !raw.saleId.startsWith("sale_")) throw new Error("invalid saleId");
  if (!isBaseUnits(raw.amountBaseUnits)) throw new Error("invalid amountBaseUnits");
  const assetProblems = validateAsset(raw.asset);
  if (assetProblems.length > 0) throw new Error(`invalid asset: ${assetProblems.join(", ")}`);
  if (typeof raw.invoice !== "string" || raw.invoice.length === 0) throw new Error("invalid invoice");
  return raw as unknown as QrPayload;
}

export function isApiError(value: unknown): value is ApiError {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object") return false;
  const e = v.error as Record<string, unknown> | undefined;
  return !!e && typeof e.code === "string" && typeof e.message === "string" && typeof e.details === "object";
}

export function isPaymentHash(value: unknown): value is string {
  return typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value);
}

const SHARE_REASONS = ["protected", "nothing_owed", "rounded_to_zero", "zero_share"];

// A stated reason for no share must name a known reason, carry
// Funds to always keep as it stood at the sale, and sit on a
// share of 0. A reason on a share that is owed would contradict
// the amount beside it.
export function validateShareReason(
  shareReason: unknown,
  floatProtectionBaseUnits: unknown,
  amountBaseUnits: unknown,
): string[] {
  const problems: string[] = [];
  if (shareReason !== undefined) {
    if (typeof shareReason !== "string" || !SHARE_REASONS.includes(shareReason)) {
      problems.push("shareReason");
    }
    if (!isBaseUnits(floatProtectionBaseUnits)) problems.push("shareReason floatProtectionBaseUnits");
    if (amountBaseUnits !== "0") problems.push("shareReason with amount");
  } else if (floatProtectionBaseUnits !== undefined && !isBaseUnits(floatProtectionBaseUnits)) {
    problems.push("floatProtectionBaseUnits");
  }
  return problems;
}

// The debt snapshot on one recorded share: both figures or
// neither, whole base units, and the after figure is the before
// figure minus this share, exactly. A pair that does not add up
// would put a debt on the receipt that the ledger never held.
export function validateDebtSnapshot(
  debtBeforeBaseUnits: unknown,
  debtAfterSettlementBaseUnits: unknown,
  amountBaseUnits: unknown,
): string[] {
  const problems: string[] = [];
  const beforePresent = debtBeforeBaseUnits !== undefined;
  const afterPresent = debtAfterSettlementBaseUnits !== undefined;
  if (beforePresent !== afterPresent) problems.push("debt snapshot incomplete");
  if (beforePresent && !isBaseUnits(debtBeforeBaseUnits)) problems.push("debtBeforeBaseUnits");
  if (afterPresent && !isBaseUnits(debtAfterSettlementBaseUnits)) {
    problems.push("debtAfterSettlementBaseUnits");
  }
  if (
    beforePresent &&
    afterPresent &&
    isBaseUnits(debtBeforeBaseUnits) &&
    isBaseUnits(debtAfterSettlementBaseUnits) &&
    isBaseUnits(amountBaseUnits) &&
    BigInt(debtBeforeBaseUnits) - BigInt(debtAfterSettlementBaseUnits) !== BigInt(amountBaseUnits)
  ) {
    problems.push("debt snapshot does not add up");
  }
  return problems;
}

export function validateReceipt(r: Receipt): string[] {
  const problems: string[] = [];
  if (!r.saleId.startsWith("sale_")) problems.push("saleId prefix");
  if (!isChainHash(r.chainHash)) problems.push("chainHash");
  problems.push(...validateAsset(r.asset));
  if (!isBaseUnits(r.amountBaseUnits)) problems.push("amountBaseUnits");
  if (!isBaseUnits(r.feeBaseUnits)) problems.push("feeBaseUnits");
  if (!isBaseUnits(r.obligation.amountBaseUnits)) problems.push("obligation amountBaseUnits");
  if (r.obligation.state === "Settled") {
    if (!r.obligation.settlementPaymentHash) problems.push("settled without settlement hash");
    const proof = r.obligation.settlementProof;
    if (!proof || proof.preimageRevealed !== true) {
      problems.push("settled without recipient-side proof");
    } else {
      if (proof.paymentHash !== r.obligation.settlementPaymentHash) problems.push("proof payment hash mismatch");
      if (proof.amountBaseUnits !== r.obligation.amountBaseUnits) problems.push("proof amount mismatch");
      if (proof.assetCode !== r.asset.code) problems.push("proof asset mismatch");
      if (proof.chainHash !== r.chainHash) problems.push("proof chain mismatch");
      if (!isIsoTimestamp(proof.settledAt)) problems.push("proof settledAt");
    }
  }
  // The settlement fee and route belong to the settled attempt
  // behind the proof. Either field on an obligation that has not
  // settled, or a malformed hop, is a false claim about a payment
  // that has not landed.
  if (r.obligation.settlementFeeBaseUnits !== undefined) {
    if (!isBaseUnits(r.obligation.settlementFeeBaseUnits)) problems.push("settlementFeeBaseUnits");
    if (r.obligation.state !== "Settled") problems.push("settlement fee without settled obligation");
  }
  if (r.obligation.settlementHops !== undefined) {
    if (r.obligation.state !== "Settled") problems.push("settlement hops without settled obligation");
    const hops = r.obligation.settlementHops;
    if (!Array.isArray(hops) || hops.length === 0) {
      problems.push("settlementHops");
    } else {
      let hopFeeTotal = 0n;
      let hopFeesComplete = true;
      for (const hop of hops) {
        if (!hop || typeof hop !== "object") {
          problems.push("settlement hop");
          hopFeesComplete = false;
          continue;
        }
        if (typeof hop.targetPubkey !== "string" || !/^(02|03)[0-9a-f]{64}$/.test(hop.targetPubkey)) {
          problems.push("settlement hop targetPubkey");
        }
        if (typeof hop.channelOutpoint !== "string" || !/^0x[0-9a-f]{72}$/.test(hop.channelOutpoint)) {
          problems.push("settlement hop channelOutpoint");
        }
        if (!isBaseUnits(hop.amountReceivedBaseUnits) || BigInt(hop.amountReceivedBaseUnits) === 0n) {
          problems.push("settlement hop amountReceivedBaseUnits");
        }
        if (hop.feeBaseUnits !== undefined) {
          if (!isBaseUnits(hop.feeBaseUnits)) problems.push("settlement hop feeBaseUnits");
          else hopFeeTotal += BigInt(hop.feeBaseUnits);
        } else {
          hopFeesComplete = false;
        }
      }
      // Per-hop fees, when every hop carries one, must add up to
      // the settled attempt fee exactly.
      if (
        hopFeesComplete &&
        isBaseUnits(r.obligation.settlementFeeBaseUnits) &&
        hopFeeTotal !== BigInt(r.obligation.settlementFeeBaseUnits)
      ) {
        problems.push("settlement hop fees do not add up to the settlement fee");
      }
    }
  }
  if (r.obligation.largeSettlement !== undefined) {
    const large = r.obligation.largeSettlement;
    if (r.obligation.state !== "Settled") problems.push("large settlement without settled obligation");
    if (!large || typeof large !== "object") {
      problems.push("largeSettlement");
    } else {
      if (typeof large.id !== "string" || !large.id.startsWith("lgs_")) problems.push("largeSettlement id");
      if (!isBaseUnits(large.totalAmountBaseUnits) || BigInt(large.totalAmountBaseUnits) === 0n) {
        problems.push("largeSettlement totalAmountBaseUnits");
      } else if (
        isBaseUnits(r.obligation.amountBaseUnits) &&
        BigInt(large.totalAmountBaseUnits) < BigInt(r.obligation.amountBaseUnits)
      ) {
        problems.push("largeSettlement total below obligation amount");
      }
      if (large.totalFeeBaseUnits !== undefined && !isBaseUnits(large.totalFeeBaseUnits)) {
        problems.push("largeSettlement totalFeeBaseUnits");
      }
      if (
        large.partCount !== undefined &&
        (!Number.isInteger(large.partCount) || large.partCount < 1 || large.partCount > 24)
      ) {
        problems.push("largeSettlement partCount");
      }
      if (large.supplierConfirmed !== true) problems.push("largeSettlement supplierConfirmed");
    }
  }
  if (r.obligation.state === "Pending" && !r.obligation.pendingReason) problems.push("pending without reason");
  if (r.obligation.state === "Reversed" && !r.obligation.reversalReason) problems.push("reversed without reason");
  if (r.obligation.state === "Waived" && r.obligation.amountBaseUnits !== "0") problems.push("waived with amount");
  if (r.paymentMethod === "fiber") {
    if (!isPaymentHash(r.paymentHash)) problems.push("fiber payment hash");
    if (r.invoiceStatus === "Paid" && !r.paymentHash) problems.push("paid without payment hash");
  } else if (r.paymentMethod === "cash") {
    // A cash sale has no payment reference. A reference here
    // would claim a payment record that does not exist.
    if (r.paymentHash !== null) problems.push("cash payment reference");
    if (r.feeBaseUnits !== "0") problems.push("cash fee");
  } else {
    problems.push("paymentMethod");
  }
  problems.push(...validateShareReason(r.obligation.shareReason, r.obligation.floatProtectionBaseUnits, r.obligation.amountBaseUnits));
  problems.push(
    ...validateDebtSnapshot(
      r.obligation.debtBeforeBaseUnits,
      r.obligation.debtAfterSettlementBaseUnits,
      r.obligation.amountBaseUnits,
    ),
  );
  if (
    r.obligation.supplierShareBps !== undefined &&
    (!Number.isInteger(r.obligation.supplierShareBps) ||
      r.obligation.supplierShareBps < 0 ||
      r.obligation.supplierShareBps > 10000)
  ) {
    problems.push("obligation supplierShareBps");
  }
  if (!isIsoTimestamp(r.createdAt) || !isIsoTimestamp(r.paidAt)) problems.push("timestamps");
  return problems;
}

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_TIMESTAMP.test(value)) return false;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return false;
  // Date.parse rolls impossible calendar dates over (2026-02-31
  // becomes March 3). Compare the parsed fields back against the
  // written fields so only real calendar moments pass.
  const fields = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/);
  if (!fields) return false;
  const [, year, month, day, hour, minute, second] = fields;
  return (
    parsed.getUTCFullYear() === Number(year) &&
    parsed.getUTCMonth() + 1 === Number(month) &&
    parsed.getUTCDate() === Number(day) &&
    parsed.getUTCHours() === Number(hour) &&
    parsed.getUTCMinutes() === Number(minute) &&
    parsed.getUTCSeconds() === Number(second)
  );
}

export function validateTerms(terms: Terms): string[] {
  const problems: string[] = [];
  if (!["per_sale", "end_of_day", "weekly", "invoice_due_date"].includes(terms.cadence)) problems.push("cadence");
  if (!Number.isInteger(terms.supplierShareBps) || terms.supplierShareBps < 0 || terms.supplierShareBps > 10000) {
    problems.push("supplierShareBps");
  }
  if (!isBaseUnits(terms.floatProtectionBaseUnits)) problems.push("floatProtectionBaseUnits");
  if (!Number.isInteger(terms.graceDays) || terms.graceDays < 0 || terms.graceDays > 365) problems.push("graceDays");
  if (!Number.isInteger(terms.disputeWindowHours) || terms.disputeWindowHours < 1 || terms.disputeWindowHours > 8760) {
    problems.push("disputeWindowHours");
  }
  return problems;
}

// The supplier share of one paid sale, in base units. This is the
// one calculation the service records and every preview must
// match. A sale at or under Funds to always keep is protected in
// full. Over that line the share is the agreed percentage of the
// whole sale, rounded down to the nearest 0.001 of the asset
// (100000 base units at 8 decimals), and the remainder stays with
// the shop. The share never passes the advance balance still
// uncommitted: confirmed advances minus every obligation already
// recorded against them. When no share arises the reason says
// why, so a receipt never leaves either side guessing.
export interface SupplierShare {
  amountBaseUnits: string;
  shareReason?: ShareReason;
}

export function computeSupplierShare(input: {
  saleAmountBaseUnits: string;
  supplierShareBps: number;
  floatProtectionBaseUnits: string;
  uncommittedAdvanceBaseUnits: string;
  assetDecimals: number;
}): SupplierShare {
  const saleAmount = BigInt(input.saleAmountBaseUnits);
  const floatProtection = BigInt(input.floatProtectionBaseUnits);
  const uncommitted = BigInt(input.uncommittedAdvanceBaseUnits);
  const cap = uncommitted > 0n ? uncommitted : 0n;
  // No advance balance left to repay is named first, the same
  // order every preview uses, so a preview and the recorded
  // receipt always give the same reason for the same sale.
  if (cap === 0n) {
    return { amountBaseUnits: "0", shareReason: "nothing_owed" };
  }
  if (saleAmount <= floatProtection) {
    return { amountBaseUnits: "0", shareReason: "protected" };
  }
  if (input.supplierShareBps === 0) {
    return { amountBaseUnits: "0", shareReason: "zero_share" };
  }
  const quantum = input.assetDecimals > 3 ? 10n ** BigInt(input.assetDecimals - 3) : 1n;
  const rawShare = (saleAmount * BigInt(input.supplierShareBps)) / 10000n;
  let amount = (rawShare / quantum) * quantum;
  if (amount > cap) amount = cap;
  if (amount === 0n) {
    return { amountBaseUnits: "0", shareReason: "rounded_to_zero" };
  }
  return { amountBaseUnits: amount.toString() };
}

export function validateMoney(amountBaseUnits: unknown): string[] {
  if (!isBaseUnits(amountBaseUnits)) return ["amount not base units"];
  if (BigInt(amountBaseUnits) === 0n) return ["amount must be positive"];
  return [];
}

// A key scope list must name at least one known scope, with no
// repeats. A repeat or an unknown name means the request named
// access the contract does not define, so the whole list is refused.
export function validateApiScopes(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0) return ["scopes must be a non-empty list"];
  const known = new Set<string>(Object.values(ApiScope));
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const scope of input) {
    if (typeof scope !== "string" || !known.has(scope)) {
      problems.push("unknown scope");
    } else if (seen.has(scope)) {
      problems.push("duplicate scope");
    } else {
      seen.add(scope);
    }
  }
  return problems;
}

// A subscription names at least one known event, with no repeats.
export function validateWebhookEvents(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0) return ["events must be a non-empty list"];
  const known = new Set<string>(Object.values(WebhookEvent));
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const event of input) {
    if (typeof event !== "string" || !known.has(event)) {
      problems.push("unknown event");
    } else if (seen.has(event)) {
      problems.push("duplicate event");
    } else {
      seen.add(event);
    }
  }
  return problems;
}

// Webhook receivers take HTTPS only, and a URL carrying credentials
// is refused so a secret never travels inside a stored address.
export function validateWebhookUrl(input: unknown): string[] {
  if (typeof input !== "string" || input.length === 0) return ["url missing"];
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return ["url not valid"];
  }
  const problems: string[] = [];
  if (url.protocol !== "https:") problems.push("url must use https");
  if (url.username.length > 0 || url.password.length > 0) problems.push("url must not carry credentials");
  if (url.hostname.length === 0) problems.push("url hostname missing");
  return problems;
}

// The public configuration read: a network name and the chain
// explorer base the app builds links from. The base is an https
// origin with no path, query, or credentials, so appending a
// record path always lands on the same explorer.
export function validatePublicConfig(input: unknown): string[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) return ["config missing"];
  const config = input as Partial<PublicConfig>;
  const problems: string[] = [];
  if (typeof config.network !== "string" || config.network.trim().length === 0) problems.push("network");
  if (typeof config.explorerBaseUrl !== "string" || config.explorerBaseUrl.length === 0) {
    problems.push("explorerBaseUrl");
    return problems;
  }
  let url: URL;
  try {
    url = new URL(config.explorerBaseUrl);
  } catch {
    problems.push("explorerBaseUrl not valid");
    return problems;
  }
  if (url.protocol !== "https:") problems.push("explorerBaseUrl must use https");
  if (url.username.length > 0 || url.password.length > 0) problems.push("explorerBaseUrl must not carry credentials");
  if (url.hostname.length === 0) problems.push("explorerBaseUrl hostname missing");
  if (!url.hostname.includes(".")) problems.push("explorerBaseUrl hostname must be a public host name");
  if (url.pathname !== "/" || url.search.length > 0 || url.hash.length > 0) problems.push("explorerBaseUrl must be an origin");
  // One canonical spelling: the value must equal its parsed
  // origin exactly, so contract validation and backend startup
  // validation accept precisely the same strings.
  if (config.explorerBaseUrl !== url.origin) problems.push("explorerBaseUrl must be written as its origin");
  return problems;
}

// Cross-object invariants. A sale is Paid only when a payment attempt's
// recipient invoice reached Paid; a payer-side Success alone never pays
// a sale, and a failed supplier leg never unpays one.
export function validateSaleConsistency(sale: Sale): string[] {
  const problems: string[] = [];
  const recipientPaid = sale.attempts.some((a) => a.invoiceStatus === "Paid");
  if (sale.paymentMethod === "fiber" && sale.status === "Paid" && !recipientPaid) {
    problems.push("sale Paid without recipient-side Paid");
  }
  if (sale.status === "Refunded" && !recipientPaid && sale.paymentMethod === "fiber") {
    problems.push("sale Refunded without a paid attempt");
  }
  if (sale.status === "Expired" && sale.paidAt) {
    problems.push("sale Expired with a paid time");
  }
  if (sale.status === "Expired" && recipientPaid) {
    problems.push("sale Expired with a paid attempt");
  }
  if ((sale.status === "Paid" || sale.status === "Refunded") && !sale.paidAt) {
    problems.push("sale Paid without a paid time");
  }
  if ((sale.status === "AwaitingPayment" || sale.status === "Cancelled") && sale.paidAt) {
    problems.push("sale unpaid with a paid time");
  }
  // Only the active invoice settles a sale. Attempts stay attached
  // as history, keyed by payment hash, and the latest attempt is
  // the active one: a Paid sale needs its latest attempt Paid.
  if (sale.paymentMethod === "fiber" && sale.status === "Paid" && sale.attempts.length > 0) {
    const latest = sale.attempts[sale.attempts.length - 1];
    if (latest.invoiceStatus !== "Paid") problems.push("sale Paid on a superseded invoice");
  }
  if (!Number.isInteger(sale.version) || sale.version < 1) problems.push("sale version");
  problems.push(...validateMoney(sale.amountBaseUnits));
  return problems;
}

const HEX_BYTES = /^0x[0-9a-fA-F]*$/;
// CKB capacities are Uint64 and UDT amounts are Uint128. Values
// past those widths cannot serialize into a transaction.
const UINT64_MAX = 18_446_744_073_709_551_615n;
const UINT128_MAX = 340_282_366_920_938_463_463_374_607_431_768_211_455n;
// Fiber public keys travel as bare compressed hex without a 0x
// prefix, in node reports and SDK requests alike. The x coordinate
// must also fall inside the secp256k1 field; a value at or above
// the field prime is not a curve point at all.
const FIBER_PUBKEY = /^(02|03)[0-9a-f]{64}$/;
const SECP256K1_FIELD_PRIME = BigInt(
  "0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f",
);

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let b = base % modulus;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

function isFiberPubkey(value: unknown): value is string {
  if (typeof value !== "string" || !FIBER_PUBKEY.test(value)) return false;
  const x = BigInt(`0x${value.slice(2)}`);
  if (x >= SECP256K1_FIELD_PRIME) return false;
  // The x coordinate must name a point on secp256k1: x^3 + 7 must
  // be a quadratic residue modulo the field prime (Euler's
  // criterion). Half of all in-field values fail this, including
  // x = 0; accepting them would hand clients keys that crash
  // point decompression downstream.
  const rhs = (x * x * x + 7n) % SECP256K1_FIELD_PRIME;
  return modPow(rhs, (SECP256K1_FIELD_PRIME - 1n) / 2n, SECP256K1_FIELD_PRIME) === 1n;
}

// LSP endpoint URLs carry the tenant access token, so they must be
// absolute URLs on a TLS scheme. Plain http and ws are accepted
// only on loopback hosts, where the traffic never leaves the
// machine running the app or its local node.
function isLspUrl(value: unknown, secureScheme: string, plainScheme: string): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  // Endpoint URLs are base addresses. A query string or fragment
  // has no meaning here and breaks client URL handling, so both
  // are refused; the access token travels in headers, never in
  // the URL.
  if (url.search || url.hash) return false;
  const loopback = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname);
  if (url.protocol === secureScheme) return true;
  return url.protocol === plainScheme && loopback;
}

function isHexBytes(value: unknown, byteLengths: number[]): value is string {
  if (typeof value !== "string" || !HEX_BYTES.test(value)) return false;
  return byteLengths.includes((value.length - 2) / 2);
}

// A registration request names the tenant root public key and
// carries the LSP protocol registration signature over the request
// identifier and signing time. The LSP node verifies the signature
// and the signing time freshness; the backend checks the shape
// here and binds the tenant to the signed-in merchant before any
// token is returned. signedAt is Unix epoch milliseconds in
// canonical CKB Uint64 hex: no leading zeros, at most 16 digits.
// The signature is a 64-byte compact secp256k1 signature in bare
// hex without a 0x prefix, the form the SDK produces.
export function validateLspRegistrationRequest(input: unknown): string[] {
  const problems: string[] = [];
  const r = input as Partial<LspRegistrationRequest> | undefined;
  if (!r || typeof r !== "object") return ["registration request missing"];
  if (!isFiberPubkey(r.rootSignerPubkey)) problems.push("rootSignerPubkey");
  if (!isHexBytes(r.requestId, [32])) problems.push("requestId");
  if (typeof r.signedAt !== "string" || !/^0x(0|[1-9a-f][0-9a-f]{0,15})$/.test(r.signedAt)) {
    problems.push("signedAt");
  }
  if (typeof r.signature !== "string" || !/^[0-9a-f]{128}$/.test(r.signature)) {
    problems.push("signature");
  }
  return problems;
}

function validateLspScript(script: unknown, label: string, problems: string[]): void {
  const s = script as { codeHash?: unknown; hashType?: unknown; args?: unknown } | undefined;
  if (!s || typeof s !== "object") {
    problems.push(label);
    return;
  }
  if (!isChainHash(s.codeHash)) problems.push(`${label} codeHash`);
  if (!["type", "data", "data1", "data2"].includes(s.hashType as string)) problems.push(`${label} hashType`);
  // Script args are whole bytes: even-length hex after the prefix.
  if (typeof s.args !== "string" || !/^0x([0-9a-f]{2})*$/.test(s.args)) problems.push(`${label} args`);
}

// The network configuration is what the app builds channel funding
// and commitment transactions from. Every value must be present and
// well formed; a missing or malformed value makes the app build
// transactions the node rejects.
export function validateLspNetworkConfig(input: unknown): string[] {
  const problems: string[] = [];
  const c = input as Partial<LspNetworkConfig> | undefined;
  if (!c || typeof c !== "object") return ["lsp config missing"];
  if (!isLspUrl(c.rpcUrl, "https:", "http:")) problems.push("rpcUrl");
  if (c.wsUrl !== undefined && !isLspUrl(c.wsUrl, "wss:", "ws:")) problems.push("wsUrl");
  if (!isFiberPubkey(c.nodePublicKey)) problems.push("nodePublicKey");
  const network = c.network;
  if (!network || typeof network !== "object") {
    problems.push("network");
  } else {
    if (!["Fibb", "Fibt", "Fibd"].includes(network.currency)) problems.push("currency");
    validateLspScript(network.fundingLock, "fundingLock", problems);
    validateLspScript(network.commitmentLock, "commitmentLock", problems);
    if (
      !Number.isInteger(network.commitmentCellDeps) ||
      network.commitmentCellDeps < 1 ||
      network.commitmentCellDeps > 64
    ) {
      problems.push("commitmentCellDeps");
    }
    if (
      !Number.isInteger(network.epochDurationMs) ||
      network.epochDurationMs < 1 ||
      network.epochDurationMs > 604_800_000
    ) {
      problems.push("epochDurationMs");
    }
    if (!isBaseUnits(network.minimumShutdownFeeBaseUnits) || BigInt(network.minimumShutdownFeeBaseUnits || "0") > UINT64_MAX) {
      problems.push("minimumShutdownFeeBaseUnits");
    }
    if (!Array.isArray(network.fundingCellDeps) || network.fundingCellDeps.length === 0) {
      problems.push("fundingCellDeps");
    } else {
      const seenOutPoints = new Set<string>();
      for (const dep of network.fundingCellDeps) {
        if (!isChainHash(dep?.outPoint?.txHash)) problems.push("fundingCellDep txHash");
        // Out point indexes are CKB Uint32 values in canonical hex.
        if (
          typeof dep?.outPoint?.index !== "string" ||
          !/^0x(0|[1-9a-f][0-9a-f]{0,7})$/.test(dep.outPoint.index)
        ) {
          problems.push("fundingCellDep index");
        }
        if (!["code", "dep_group"].includes(dep?.depType as string)) problems.push("fundingCellDep depType");
        // A repeated out point makes the funding transaction the
        // app builds fail CKB verification, so repeats are refused
        // here instead of on chain.
        const outPointKey = `${dep?.outPoint?.txHash}:${dep?.outPoint?.index}`;
        if (seenOutPoints.has(outPointKey)) problems.push("fundingCellDep duplicate");
        else seenOutPoints.add(outPointKey);
      }
    }
    if (!Array.isArray(network.udtAssets)) {
      problems.push("udtAssets");
    } else {
      const seen = new Set<string>();
      const seenScripts = new Set<string>();
      for (const asset of network.udtAssets) {
        if (typeof asset?.code !== "string" || asset.code.length === 0) problems.push("udt asset code");
        else if (seen.has(asset.code)) problems.push("udt asset duplicate code");
        else seen.add(asset.code);
        validateLspScript(asset?.typeScript, "udt typeScript", problems);
        const scriptKey = `${asset?.typeScript?.codeHash}:${asset?.typeScript?.hashType}:${asset?.typeScript?.args}`;
        if (seenScripts.has(scriptKey)) problems.push("udt asset duplicate typeScript");
        else seenScripts.add(scriptKey);
        // A UDT commitment carries the commitment lock deps plus
        // the asset deps, so an asset count below the native count
        // can only be a serving error.
        if (
          !Number.isInteger(asset?.commitmentCellDeps) ||
          (asset?.commitmentCellDeps as number) < 1 ||
          (asset?.commitmentCellDeps as number) > 64 ||
          (Number.isInteger(network.commitmentCellDeps) &&
            (asset?.commitmentCellDeps as number) < network.commitmentCellDeps)
        ) {
          problems.push("udt commitmentCellDeps");
        }
        if (!isBaseUnits(asset?.autoAcceptAmountBaseUnits) || BigInt(asset?.autoAcceptAmountBaseUnits || "0") > UINT128_MAX) {
          problems.push("udt autoAcceptAmountBaseUnits");
        }
      }
    }
  }
  const terms = c.fundingTerms;
  if (!terms || typeof terms !== "object") {
    problems.push("fundingTerms");
  } else {
    validateLspScript(terms.defaultFundingLockScript, "defaultFundingLockScript", problems);
    if (
      !isBaseUnits(terms.minCkbFundingBaseUnits) ||
      BigInt(terms.minCkbFundingBaseUnits || "0") === 0n ||
      BigInt(terms.minCkbFundingBaseUnits || "0") > UINT64_MAX
    ) {
      problems.push("minCkbFundingBaseUnits");
    }
  }
  return problems;
}

// A registration response carries the tenant binding and the access
// token exactly once. The token must be present and well formed;
// a response without it leaves the app unable to use its tenant.
export function validateLspRegistration(input: unknown): string[] {
  const problems: string[] = [];
  const r = input as Partial<LspRegistration> | undefined;
  if (!r || typeof r !== "object") return ["registration missing"];
  if (typeof r.merchantId !== "string" || r.merchantId.length === 0) problems.push("merchantId");
  // The token travels in an Authorization header and, in
  // browsers, in a WebSocket subprotocol value. Both restrict the
  // alphabet; the node's tokens are base64url, so the contract
  // accepts exactly that alphabet.
  if (typeof r.accessToken !== "string" || !/^[A-Za-z0-9_-]+$/.test(r.accessToken)) {
    problems.push("accessToken");
  }
  if (!isIsoTimestamp(r.accessTokenExpiresAt)) problems.push("accessTokenExpiresAt");
  const tenant = r.tenant;
  if (!tenant || typeof tenant !== "object") {
    problems.push("tenant");
  } else {
    if (typeof tenant.tenantId !== "string" || !/^[0-9a-f]{64}$/.test(tenant.tenantId)) problems.push("tenantId");
    if (!isFiberPubkey(tenant.rootSignerPubkey)) problems.push("tenant rootSignerPubkey");
    if (!isFiberPubkey(tenant.invoicePubkey)) problems.push("tenant invoicePubkey");
    if (!Array.isArray(tenant.channels)) {
      problems.push("tenant channels");
    } else {
      const seenChannels = new Set<string>();
      for (const channel of tenant.channels) {
        if (!isChainHash(channel?.channelId)) problems.push("tenant channelId");
        else if (seenChannels.has(channel.channelId)) problems.push("tenant channel duplicate");
        else seenChannels.add(channel.channelId);
        if (channel?.fundingUdtTypeScript !== undefined) {
          validateLspScript(channel.fundingUdtTypeScript, "tenant channel fundingUdtTypeScript", problems);
        }
        if (typeof channel?.online !== "boolean") problems.push("tenant channel online");
      }
    }
    if (!isIsoTimestamp(tenant.createdAt)) problems.push("tenant createdAt");
    if (!["cold", "active"].includes(tenant.runtimeStatus as string)) problems.push("tenant runtimeStatus");
    if (
      isIsoTimestamp(r.accessTokenExpiresAt) &&
      isIsoTimestamp(tenant.createdAt) &&
      Date.parse(r.accessTokenExpiresAt) <= Date.parse(tenant.createdAt)
    ) {
      problems.push("accessTokenExpiresAt before tenant creation");
    }
  }
  return problems;
}

// The exchange check pairs a registration response with the
// request that produced it. A response naming a different tenant
// identity than the app presented must never be accepted, however
// well formed it is on its own. Clients run this before storing
// the token; the backend enforces the same equality before
// returning.
export function validateLspRegistrationExchange(request: unknown, registration: unknown): string[] {
  const problems = [
    ...validateLspRegistrationRequest(request),
    ...validateLspRegistration(registration),
  ];
  const req = request as Partial<LspRegistrationRequest> | undefined;
  const res = registration as Partial<LspRegistration> | undefined;
  if (req?.rootSignerPubkey && res?.tenant?.rootSignerPubkey && req.rootSignerPubkey !== res.tenant.rootSignerPubkey) {
    problems.push("tenant rootSignerPubkey does not match the request");
  }
  return problems;
}

export function validateObligationConsistency(obligation: Obligation): string[] {
  const problems: string[] = [];
  if (obligation.state === "Settled") {
    const proof = obligation.settlementProof;
    if (!proof || proof.preimageRevealed !== true) problems.push("settled without recipient-side proof");
    if (proof && proof.paymentHash !== obligation.settlementPaymentHash) problems.push("proof payment hash mismatch");
    if (proof && proof.amountBaseUnits !== obligation.amountBaseUnits) problems.push("proof amount mismatch");
    if (proof && proof.assetCode !== obligation.asset.code) problems.push("proof asset mismatch");
  }
  if (obligation.state === "Pending" && !obligation.pendingReason) problems.push("pending without reason");
  if (obligation.state === "Reversed" && !obligation.reversalReason) problems.push("reversed without reason");
  if (obligation.state === "Waived" && obligation.amountBaseUnits !== "0") problems.push("waived with amount");
  if (obligation.state === "Waived" && obligation.settlementPaymentHash) problems.push("waived with settlement hash");
  if (obligation.state === "Waived" && obligation.settlementProof) problems.push("waived with settlement proof");
  problems.push(
    ...validateShareReason(obligation.shareReason, obligation.floatProtectionBaseUnits, obligation.amountBaseUnits),
  );
  problems.push(
    ...validateDebtSnapshot(
      obligation.debtBeforeBaseUnits,
      obligation.debtAfterSettlementBaseUnits,
      obligation.amountBaseUnits,
    ),
  );
  if (
    obligation.supplierShareBps !== undefined &&
    (!Number.isInteger(obligation.supplierShareBps) ||
      obligation.supplierShareBps < 0 ||
      obligation.supplierShareBps > 10000)
  ) {
    problems.push("obligation supplierShareBps");
  }
  if (obligation.saleAmountBaseUnits !== undefined && !isBaseUnits(obligation.saleAmountBaseUnits)) {
    problems.push("obligation saleAmountBaseUnits");
  }
  if (!Number.isInteger(obligation.version) || obligation.version < 1) problems.push("obligation version");
  // An obligation amount may be 0 when the float rule protects a sale
  // in full. Sales and advances still require a positive amount.
  if (!isBaseUnits(obligation.amountBaseUnits)) problems.push("amount not base units");
  if (obligation.pendingProposal !== undefined) {
    const proposal = obligation.pendingProposal;
    if (!proposal || typeof proposal !== "object" || Array.isArray(proposal)) {
      problems.push("pendingProposal");
      return problems;
    }
    if (proposal.obligationId !== obligation.id) problems.push("pending proposal obligation mismatch");
    if (proposal.status !== "pending") problems.push("pending proposal not pending");
    if (!isBaseUnits(proposal.newAmountBaseUnits)) problems.push("pending proposal amount not base units");
  }
  return problems;
}

// The app-held payment recording request: the tenant invoice the
// customer paid, with the payment hash stated when the app has
// it. The service reads amount, asset, payee, and hash from the
// invoice itself, so the request carries nothing else.
export function validateAppHeldPaymentRequest(input: unknown): string[] {
  const problems: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) return ["request missing"];
  const req = input as Partial<AppHeldPaymentRequest>;
  if (typeof req.invoice !== "string" || req.invoice.trim().length === 0 || req.invoice.length > 8192) {
    problems.push("invoice");
  }
  if (req.paymentHash !== undefined && !isChainHash(req.paymentHash)) problems.push("paymentHash");
  return problems;
}

// Webhook signature checking, with no platform dependency: the
// contract package runs in the app, in the service, and in tests,
// so SHA-256 and HMAC-SHA256 are computed here in plain
// TypeScript. The scheme matches the delivery signer exactly:
// the signing key is the SHA-256 hex of the subscription secret,
// and the signature is HMAC-SHA256 over "<timestamp>.<rawBody>"
// carried in the Rovlo-Signature header as t=<unix>,v1=<hex>.
// A timestamp more than 300 seconds from the receiver clock is
// refused, so a captured delivery cannot be replayed later.
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function utf8Bytes(text: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        );
      } else {
        bytes.push(0xef, 0xbf, 0xbd);
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes.push(0xef, 0xbf, 0xbd);
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return bytes;
}

function sha256Bytes(message: number[]): number[] {
  const rotr = (x: number, n: number) => ((x >>> n) | (x << (32 - n))) >>> 0;
  const bytes = [...message];
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  // The full 64-bit big-endian bit length closes the message,
  // computed in bigint so the length stays exact at any size.
  let bitLength = BigInt(message.length) * 8n;
  const lengthBytes: number[] = [];
  for (let i = 0; i < 8; i += 1) {
    lengthBytes.unshift(Number(bitLength & 0xffn));
    bitLength >>= 8n;
  }
  bytes.push(...lengthBytes);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Array<number>(64);
  for (let block = 0; block < bytes.length; block += 64) {
    for (let i = 0; i < 16; i += 1) {
      const j = block + i * 4;
      w[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const out: number[] = [];
  for (const word of [h0, h1, h2, h3, h4, h5, h6, h7]) {
    out.push((word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff);
  }
  return out;
}

function bytesToHex(bytes: number[]): string {
  return bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): number[] | null {
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) return null;
  const bytes: number[] = [];
  for (let i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
  return bytes;
}

function hmacSha256Hex(keyBytes: number[], messageBytes: number[]): string {
  const key = keyBytes.length > 64 ? sha256Bytes(keyBytes) : [...keyBytes];
  while (key.length < 64) key.push(0);
  const inner = key.map((byte) => byte ^ 0x36);
  const outer = key.map((byte) => byte ^ 0x5c);
  return bytesToHex(sha256Bytes([...outer, ...sha256Bytes([...inner, ...messageBytes])]));
}

function constantTimeEqual(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

// Check a webhook delivery signature. The receiver passes the
// subscription secret from the creation response, the raw request
// body exactly as received, and the Rovlo-Signature header value.
// Returns true only when the header is well formed, the
// timestamp sits inside the tolerance window, and the signature
// matches. nowSeconds defaults to the receiver clock and exists
// so tests can pin the window edge.
export function verifyWebhookSignature(
  secret: string,
  rawBody: string,
  signatureHeader: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
  if (typeof secret !== "string" || secret.length === 0) return false;
  if (typeof rawBody !== "string" || typeof signatureHeader !== "string") return false;
  if (!Number.isFinite(nowSeconds)) return false;
  // The delivery signer writes exactly "t=<unix>,v1=<hex>" with no
  // spaces anywhere, no leading zeros, and lowercase hex. The
  // header is matched exactly as supplied; anything else is
  // refused rather than normalized.
  const match = /^t=(0|[1-9][0-9]*),v1=([0-9a-f]{64})$/.exec(signatureHeader);
  if (!match) return false;
  const timestampText = match[1];
  const timestamp = Number(timestampText);
  if (!Number.isSafeInteger(timestamp)) return false;
  if (Math.abs(nowSeconds - timestamp) > WEBHOOK_SIGNATURE_TOLERANCE_SECONDS) return false;
  const given = hexToBytes(match[2]);
  if (!given || given.length !== 32) return false;
  const signingKey = bytesToHex(sha256Bytes(utf8Bytes(secret)));
  const expected = hexToBytes(hmacSha256Hex(utf8Bytes(signingKey), utf8Bytes(`${timestampText}.${rawBody}`)));
  return expected !== null && constantTimeEqual(given, expected);
}

// Liquidity answers are validated before a client shows them:
// every amount is whole base units or an explicit null where a
// read was not possible, totals never claim channels that are
// not listed, and the receiving service carries aggregates
// only. A malformed answer is refused whole, so the panel
// shows its error state instead of invented figures.
export function validateLiquidityResponse(input: unknown): string[] {
  const problems: string[] = [];
  const v = input as Partial<LiquidityResponse> | null;
  if (!v || typeof v !== "object") return ["liquidity response missing"];
  if (typeof v.checkedAt !== "string" || Number.isNaN(Date.parse(v.checkedAt))) problems.push("checkedAt");
  if (!isBaseUnits(v.retailerAlertLineBaseUnits)) problems.push("retailerAlertLineBaseUnits");
  const amountOrNull = (value: unknown) => value === null || isBaseUnits(value);
  const checkTotals = (totals: unknown, label: string) => {
    if (!Array.isArray(totals)) {
      problems.push(label);
      return;
    }
    for (const total of totals) {
      const t = total as Record<string, unknown>;
      if (!["RVD", "CKB"].includes(String(t?.assetCode))) problems.push(`${label} assetCode`);
      if (!Number.isInteger(t?.readyChannels) || (t.readyChannels as number) < 0) problems.push(`${label} readyChannels`);
      if (!isBaseUnits(t?.outboundBaseUnits)) problems.push(`${label} outboundBaseUnits`);
      if (!isBaseUnits(t?.inboundBaseUnits)) problems.push(`${label} inboundBaseUnits`);
    }
  };
  const hub = v.hub as LiquidityResponse["hub"] | undefined;
  if (!hub || typeof hub !== "object") {
    problems.push("hub");
  } else {
    if (typeof hub.reachable !== "boolean") problems.push("hub reachable");
    if (!Array.isArray(hub.channels)) {
      problems.push("hub channels");
    } else {
      for (const channel of hub.channels) {
        const c = channel as unknown as Record<string, unknown>;
        if (!isChainHash(c?.channelId)) problems.push("hub channelId");
        if (!["merchant", "supplier", "receiving-service", "public-relay", "external"].includes(String(c?.peer))) {
          problems.push("hub peer");
        }
        if (typeof c?.peerPubkey !== "string" || !/^0[23][0-9a-f]{64}$/.test(c.peerPubkey)) problems.push("hub peerPubkey");
        if (!["RVD", "CKB", "other-UDT"].includes(String(c?.assetCode))) problems.push("hub assetCode");
        if (typeof c?.state !== "string" || c.state.length === 0) problems.push("hub state");
        if (typeof c?.ready !== "boolean" || typeof c?.enabled !== "boolean" || typeof c?.isPublic !== "boolean") {
          problems.push("hub flags");
        }
        if (!isBaseUnits(c?.outboundBaseUnits)) problems.push("hub outboundBaseUnits");
        if (!isBaseUnits(c?.inboundBaseUnits)) problems.push("hub inboundBaseUnits");
        if (!amountOrNull(c?.ckbCapacityBaseUnits)) problems.push("hub ckbCapacityBaseUnits");
        if (!amountOrNull(c?.feeReserveBaseUnits)) problems.push("hub feeReserveBaseUnits");
        // A UDT channel never carries a fee reserve figure: the
        // split is not reported, so a number there is invented.
        if (c?.assetCode !== "CKB" && c?.feeReserveBaseUnits !== null) problems.push("hub UDT fee reserve must be null");
      }
    }
    checkTotals(hub.totals, "hub totals");
    if (!amountOrNull(hub.ckbCapacityBaseUnits)) problems.push("hub ckbCapacityBaseUnits total");
    if (!amountOrNull(hub.feeReserveBaseUnits)) problems.push("hub feeReserveBaseUnits total");
    if (!Number.isInteger(hub.capacityChannelsRead) || hub.capacityChannelsRead < 0) problems.push("hub capacityChannelsRead");
    if (!Number.isInteger(hub.feeReserveChannelsRead) || hub.feeReserveChannelsRead < 0) {
      problems.push("hub feeReserveChannelsRead");
    }
    if (hub.ckbCapacityBaseUnits === null && hub.capacityChannelsRead !== 0) problems.push("hub capacity read count");
    if (hub.feeReserveBaseUnits === null && hub.feeReserveChannelsRead !== 0) problems.push("hub fee reserve read count");
  }
  const service = v.receivingService as LiquidityResponse["receivingService"] | undefined;
  if (!service || typeof service !== "object") {
    problems.push("receivingService");
  } else {
    if (typeof service.reachable !== "boolean") problems.push("receivingService reachable");
    if (!Number.isInteger(service.readyChannels) || service.readyChannels < 0) problems.push("receivingService readyChannels");
    checkTotals(service.aggregateOutbound, "receivingService aggregateOutbound");
    checkTotals(service.routeToHubOutbound, "receivingService routeToHubOutbound");
    if (!isBaseUnits(service.routeAlertLineBaseUnits)) problems.push("routeAlertLineBaseUnits");
    if (!isBaseUnits(service.routeCriticalLineBaseUnits)) problems.push("routeCriticalLineBaseUnits");
    if (!["healthy", "low", "critical", "unknown"].includes(String(service.routeState))) problems.push("routeState");
    if (!service.reachable && service.routeState !== "unknown") problems.push("routeState unknown when unreachable");
  }
  return problems;
}

export function validateLiquidityTopUpRecord(input: unknown): string[] {
  const problems: string[] = [];
  const v = input as Partial<LiquidityTopUpRecord> | null;
  if (!v || typeof v !== "object") return ["top-up record missing"];
  if (typeof v.id !== "string" || v.id.length === 0) problems.push("id");
  if (typeof v.merchantId !== "string" || v.merchantId.length === 0) problems.push("merchantId");
  if (!isBaseUnits(v.inboundBaseUnits)) problems.push("inboundBaseUnits");
  if (!isBaseUnits(v.alertLineBaseUnits)) problems.push("alertLineBaseUnits");
  if (!isBaseUnits(v.requestedTopUpBaseUnits)) problems.push("requestedTopUpBaseUnits");
  if (!isBaseUnits(v.minimumToClearBaseUnits)) problems.push("minimumToClearBaseUnits");
  if (v.state !== "requested") problems.push("state");
  if (typeof v.createdAt !== "string" || Number.isNaN(Date.parse(v.createdAt))) problems.push("createdAt");
  if (
    isBaseUnits(v.inboundBaseUnits) &&
    isBaseUnits(v.alertLineBaseUnits) &&
    isBaseUnits(v.minimumToClearBaseUnits)
  ) {
    const inbound = BigInt(v.inboundBaseUnits);
    const line = BigInt(v.alertLineBaseUnits);
    const minimum = inbound >= line ? 0n : line - inbound;
    if (BigInt(v.minimumToClearBaseUnits) !== minimum) problems.push("minimumToClearBaseUnits value");
  }
  return problems;
}

// Web push checks. Subscription keys are base64url without
// padding, as browsers serialize them: the p256dh key is the
// 65-byte uncompressed P-256 point and the auth secret is 16
// bytes. Lengths are checked on the decoded bytes, so a key
// that merely looks right is still refused.

const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/;

function base64UrlBytes(value: unknown): number[] | null {
  if (typeof value !== "string" || value.length === 0 || !BASE64URL.test(value)) return null;
  const unpadded = value.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) return null;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of unpadded) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) return null;
    buffer = (buffer << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return bytes;
}

export const PUSH_PREFERENCE_KINDS = [
  "saleSettled",
  "advance",
  "liquidityLow",
  "invites",
  "weeklySummary",
] as const;

export function validatePushConfig(input: unknown): string[] {
  const problems: string[] = [];
  const v = input as Partial<PushConfig> | null;
  if (!v || typeof v !== "object") return ["push config missing"];
  if (typeof v.enabled !== "boolean") problems.push("enabled");
  if (v.enabled === true) {
    const key = base64UrlBytes(v.publicKey);
    if (!key || key.length !== 65 || key[0] !== 0x04) problems.push("publicKey");
  } else if (v.publicKey !== null && v.publicKey !== undefined) {
    problems.push("publicKey must be null while push is not enabled");
  }
  return problems;
}

export function validatePushPreferences(input: unknown): string[] {
  const problems: string[] = [];
  const v = input as Partial<PushPreferences> | null;
  if (!v || typeof v !== "object") return ["push preferences missing"];
  for (const kind of PUSH_PREFERENCE_KINDS) {
    if (typeof v[kind] !== "boolean") problems.push(kind);
  }
  if (!Number.isInteger(v.subscribedDevices) || (v.subscribedDevices as number) < 0) {
    problems.push("subscribedDevices");
  }
  return problems;
}

// An update names any subset of the five kinds, each a boolean.
// Unknown fields are refused so a misspelled kind can never read
// as a successful change that changed nothing.
export function validatePushPreferencesUpdate(input: unknown): string[] {
  const problems: string[] = [];
  const v = input as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return ["push preferences update missing"];
  let named = 0;
  for (const [field, value] of Object.entries(v)) {
    if (!(PUSH_PREFERENCE_KINDS as readonly string[]).includes(field)) {
      problems.push(`unknown field ${field}`);
    } else if (typeof value !== "boolean") {
      problems.push(field);
    } else {
      named += 1;
    }
  }
  if (named === 0 && problems.length === 0) problems.push("no preference named");
  return problems;
}

function validatePushEndpoint(endpoint: unknown): string[] {
  if (typeof endpoint !== "string" || endpoint.length === 0) return ["endpoint"];
  if (endpoint.length > 2048) return ["endpoint too long"];
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return ["endpoint not valid"];
  }
  const problems: string[] = [];
  if (url.protocol !== "https:") problems.push("endpoint must use https");
  if (url.username.length > 0 || url.password.length > 0) problems.push("endpoint must not carry credentials");
  if (url.hostname.length === 0) problems.push("endpoint hostname missing");
  // A push endpoint is a public push service address. Local
  // names and bare addresses are refused so a subscription can
  // never point the sender at a machine on a private network.
  const hostname = url.hostname.toLowerCase();
  if (
    hostname === "localhost" ||
    hostname.endsWith(".local") ||
    /^\d+\.\d+\.\d+\.\d+$/.test(hostname) ||
    hostname.startsWith("[")
  ) {
    problems.push("endpoint must be a public push service address");
  }
  return problems;
}

export function validatePushSubscriptionRequest(input: unknown): string[] {
  const problems: string[] = [];
  const v = input as Partial<PushSubscriptionRequest> | null;
  if (!v || typeof v !== "object") return ["push subscription missing"];
  problems.push(...validatePushEndpoint(v.endpoint));
  const keys = v.keys as PushSubscriptionRequest["keys"] | undefined;
  if (!keys || typeof keys !== "object") {
    problems.push("keys");
    return problems;
  }
  const p256dh = base64UrlBytes(keys.p256dh);
  if (!p256dh || p256dh.length !== 65 || p256dh[0] !== 0x04) problems.push("keys.p256dh");
  const auth = base64UrlBytes(keys.auth);
  if (!auth || auth.length !== 16) problems.push("keys.auth");
  return problems;
}

export function validatePushSubscriptionDeleteRequest(input: unknown): string[] {
  const v = input as { endpoint?: unknown } | null;
  if (!v || typeof v !== "object") return ["push subscription delete missing"];
  return validatePushEndpoint(v.endpoint);
}

export function validatePushTestResult(input: unknown): string[] {
  const problems: string[] = [];
  const v = input as Partial<PushTestResult> | null;
  if (!v || typeof v !== "object") return ["push test result missing"];
  if (!Number.isInteger(v.sent) || (v.sent as number) < 0) problems.push("sent");
  if (!Number.isInteger(v.failed) || (v.failed as number) < 0) problems.push("failed");
  return problems;
}

export function validatePushNotificationPayload(input: unknown): string[] {
  const problems: string[] = [];
  const v = input as Partial<PushNotificationPayload> | null;
  if (!v || typeof v !== "object") return ["push payload missing"];
  const kinds: string[] = [...PUSH_PREFERENCE_KINDS, "test"];
  if (typeof v.kind !== "string" || !kinds.includes(v.kind)) problems.push("kind");
  if (typeof v.title !== "string" || v.title.trim().length === 0) problems.push("title");
  if (typeof v.body !== "string" || v.body.trim().length === 0) problems.push("body");
  if (v.url !== undefined && (typeof v.url !== "string" || !v.url.startsWith("/"))) problems.push("url");
  return problems;
}

// A large settlement view must never claim more than the
// record proves: settled needs the supplier confirmation and
// a payment hash, a total fee belongs to a settled payment,
// recorded parts must add up to the payment amount exactly,
// and the part count never stands in for proof.
export function validateLargeSettlement(view: LargeSettlementView): string[] {
  const problems: string[] = [];
  if (!view || typeof view !== "object") return ["large settlement missing"];
  if (!["ready", "sending", "partial", "failed", "cancelled", "settled"].includes(view.state)) {
    problems.push("large settlement state");
  }
  for (const field of [
    "amountBaseUnits",
    "advanceTotalBaseUnits",
    "alreadyRepaidBaseUnits",
    "stillOwedAfterBaseUnits",
  ] as const) {
    if (!isBaseUnits(view[field])) problems.push(`large settlement ${field}`);
  }
  problems.push(...validateAsset(view.asset).map((p) => `large settlement ${p}`));
  if (!Number.isInteger(view.obligationCount) || view.obligationCount < 0) {
    problems.push("large settlement obligationCount");
  }
  if (view.supplierName !== undefined && (typeof view.supplierName !== "string" || view.supplierName.length === 0)) {
    problems.push("large settlement supplierName");
  }
  if (!Number.isInteger(view.maxParts) || view.maxParts < 2 || view.maxParts > 24) {
    problems.push("large settlement maxParts");
  }
  const record = view.settlement;
  if (view.state === "ready") {
    if (record !== null && record.state !== "failed" && record.state !== "cancelled" && record.state !== "settled") {
      problems.push("ready large settlement with a live record");
    }
    return problems;
  }
  if (!record || typeof record !== "object") {
    problems.push("large settlement record missing");
    return problems;
  }
  if (record.state !== view.state) problems.push("large settlement record state mismatch");
  if (record.relationshipId !== view.relationshipId) problems.push("large settlement relationship mismatch");
  if (record.amountBaseUnits !== view.amountBaseUnits) problems.push("large settlement amount mismatch");
  if (!Array.isArray(record.obligationIds) || record.obligationIds.length === 0) {
    problems.push("large settlement obligationIds");
  }
  if (record.maxParts !== view.maxParts) problems.push("large settlement maxParts mismatch");
  if (view.state === "settled") {
    if (!isPaymentHash(record.paymentHash ?? "")) problems.push("settled large settlement without payment hash");
    if (record.supplierConfirmed !== true) problems.push("settled large settlement without supplier confirmation");
    if (!isIsoTimestamp(record.settledAt ?? "")) problems.push("settled large settlement settledAt");
  } else if (record.supplierConfirmed) {
    problems.push("supplier confirmation before settled");
  }
  if (record.totalFeeBaseUnits !== undefined) {
    if (!isBaseUnits(record.totalFeeBaseUnits)) problems.push("large settlement totalFeeBaseUnits");
    if (view.state !== "settled") problems.push("large settlement total fee before settled");
  }
  if (record.parts !== undefined) {
    if (!Array.isArray(record.parts) || record.parts.length === 0 || record.parts.length > record.maxParts) {
      problems.push("large settlement parts");
    } else {
      let total = 0n;
      for (const part of record.parts) {
        if (!part || !isBaseUnits(part.amountBaseUnits) || BigInt(part.amountBaseUnits) === 0n) {
          problems.push("large settlement part amount");
          continue;
        }
        total += BigInt(part.amountBaseUnits);
        if (!Array.isArray(part.hops) || part.hops.length === 0) problems.push("large settlement part hops");
      }
      if (isBaseUnits(record.amountBaseUnits) && total !== BigInt(record.amountBaseUnits)) {
        problems.push("large settlement parts do not add up to the amount");
      }
    }
  }
  if (!isIsoTimestamp(record.createdAt) || !isIsoTimestamp(record.updatedAt)) {
    problems.push("large settlement timestamps");
  }
  return problems;
}

// A keysend view must never claim a recipient confirmation,
// because keysend has none. Sent needs a payment hash, and a
// fee or balance change belongs to a sent payment only.
export function validateKeysend(view: KeysendView): string[] {
  const problems: string[] = [];
  if (!view || typeof view !== "object") return ["keysend missing"];
  if (!["form", "sending", "sent", "failed"].includes(view.state)) problems.push("keysend state");
  problems.push(...validateAsset(view.asset).map((p) => `keysend ${p}`));
  if (!isBaseUnits(view.maxAmountBaseUnits) || BigInt(view.maxAmountBaseUnits || "0") === 0n) {
    problems.push("keysend maxAmountBaseUnits");
  }
  if (view.supplierNodePubkey !== undefined && !/^(02|03)[0-9a-f]{64}$/.test(view.supplierNodePubkey)) {
    problems.push("keysend supplierNodePubkey");
  }
  const record = view.payout;
  if (view.state === "form") {
    if (record !== null && record.state === "sending") problems.push("form keysend with a sending record");
    return problems;
  }
  if (!record || typeof record !== "object") {
    problems.push("keysend record missing");
    return problems;
  }
  if (record.state !== view.state) problems.push("keysend record state mismatch");
  if (record.relationshipId !== view.relationshipId) problems.push("keysend relationship mismatch");
  if (!/^(02|03)[0-9a-f]{64}$/.test(record.targetPubkey)) problems.push("keysend targetPubkey");
  if (!isBaseUnits(record.amountBaseUnits) || BigInt(record.amountBaseUnits || "0") === 0n) {
    problems.push("keysend amountBaseUnits");
  }
  if (record.recipientConfirmed !== false) problems.push("keysend must never claim recipient confirmation");
  if (view.state === "sent") {
    if (!isPaymentHash(record.paymentHash ?? "")) problems.push("sent keysend without payment hash");
    if (!isIsoTimestamp(record.sentAt ?? "")) problems.push("sent keysend sentAt");
  }
  if (record.feeBaseUnits !== undefined) {
    if (!isBaseUnits(record.feeBaseUnits)) problems.push("keysend feeBaseUnits");
    if (view.state !== "sent") problems.push("keysend fee before sent");
  }
  for (const field of ["balanceBeforeBaseUnits", "balanceAfterBaseUnits"] as const) {
    if (record[field] !== undefined && !isBaseUnits(record[field] as string)) {
      problems.push(`keysend ${field}`);
    }
  }
  if (!isIsoTimestamp(record.createdAt) || !isIsoTimestamp(record.updatedAt)) {
    problems.push("keysend timestamps");
  }
  return problems;
}

// A hold view must state the operator trust plainly, released
// needs the advance it opened, and no state may claim a
// partial release.
export function validateHold(view: HoldView): string[] {
  const problems: string[] = [];
  if (!view || typeof view !== "object") return ["hold missing"];
  if (!["terms", "funding", "held", "releasing", "released", "dispute", "cancelled", "expired"].includes(view.state)) {
    problems.push("hold state");
  }
  problems.push(...validateAsset(view.asset).map((p) => `hold ${p}`));
  if (!isBaseUnits(view.maxAmountBaseUnits) || BigInt(view.maxAmountBaseUnits || "0") === 0n) {
    problems.push("hold maxAmountBaseUnits");
  }
  if (!Number.isInteger(view.defaultWindowHours) || view.defaultWindowHours < 1 || view.defaultWindowHours > 24) {
    problems.push("hold defaultWindowHours");
  }
  const record = view.hold;
  if (view.state === "terms") {
    if (record !== null && ["funding", "held", "releasing", "dispute"].includes(record.state)) {
      problems.push("terms hold with a live record");
    }
    return problems;
  }
  if (!record || typeof record !== "object") {
    problems.push("hold record missing");
    return problems;
  }
  if (record.state !== view.state) problems.push("hold record state mismatch");
  if (record.relationshipId !== view.relationshipId) problems.push("hold relationship mismatch");
  if (record.operatorTrusted !== true || record.releaseKeyHolder !== "Rovlo") {
    problems.push("hold must state Rovlo holds the release key");
  }
  if (!isBaseUnits(record.amountBaseUnits) || BigInt(record.amountBaseUnits || "0") === 0n) {
    problems.push("hold amountBaseUnits");
  }
  if (!Number.isInteger(record.windowHours) || record.windowHours < 1 || record.windowHours > 24) {
    problems.push("hold windowHours");
  }
  if (!isPaymentHash(record.paymentHash)) problems.push("hold paymentHash");
  if (!isIsoTimestamp(record.expiresAt)) problems.push("hold expiresAt");
  if (view.state === "released") {
    if (!record.advanceId) problems.push("released hold without the advance it opened");
    if (!isIsoTimestamp(record.releasedAt ?? "")) problems.push("released hold releasedAt");
  } else if (record.advanceId !== undefined) {
    problems.push("hold advance before released");
  }
  if (!isIsoTimestamp(record.createdAt) || !isIsoTimestamp(record.updatedAt)) {
    problems.push("hold timestamps");
  }
  return problems;
}

// A trial claim names one CKB testnet address. The shape check
// here is the testnet prefix and a sane length; the backend
// decodes the address in full before any funds move, so a
// mainnet address or a malformed one is refused there.
export function validateTrialClaimRequest(input: unknown): string[] {
  const problems: string[] = [];
  const request = input as Partial<TrialClaimRequest> | undefined;
  if (!request || typeof request !== "object") return ["trial claim request missing"];
  if (
    typeof request.address !== "string" ||
    !request.address.startsWith("ckt1") ||
    request.address.length < 20 ||
    request.address.length > 200 ||
    /\s/.test(request.address)
  ) {
    problems.push("trial claim address");
  }
  return problems;
}

// The claim result carries the trial token once, the exact
// amounts sent, and the transaction that sent them. Amounts
// are the fixed trial amounts; anything else is not a trial
// claim result.
export function validateTrialClaimResult(result: TrialClaimResult): string[] {
  const problems: string[] = [];
  if (!result || typeof result !== "object") return ["trial claim result missing"];
  if (typeof result.trialToken !== "string" || result.trialToken.length < 32) {
    problems.push("trial token");
  }
  if (typeof result.address !== "string" || !result.address.startsWith("ckt1")) {
    problems.push("trial claim address");
  }
  if (result.amountRvdBaseUnits !== "10000000000") problems.push("trial RVD amount");
  if (result.amountCkbBaseUnits !== "17000000000") problems.push("trial CKB amount");
  if (!isPaymentHash(result.txHash)) problems.push("trial claim txHash");
  if (!isIsoTimestamp(result.nextClaimAt)) problems.push("trial nextClaimAt");
  if (typeof result.explorerUrl !== "string" || !result.explorerUrl.startsWith("https://")) {
    problems.push("trial explorerUrl");
  }
  return problems;
}

// A demo sale is exactly 5 RVD at a 60 percent supplier share,
// so the share it owes once paid is exactly 3 RVD. A waiting
// sale carries a live invoice and QR payload; a paid sale
// carries its payment hash; a settlement proof appears only
// once the obligation reads Settled.
export function validateTrialDemoSale(demo: TrialDemoSale): string[] {
  const problems: string[] = [];
  if (!demo || typeof demo !== "object") return ["trial demo sale missing"];
  if (typeof demo.id !== "string" || !demo.id.startsWith("sale_")) problems.push("trial demo id");
  if (!demo.sale || demo.sale.id !== demo.id) problems.push("trial demo sale mismatch");
  if (demo.amountBaseUnits !== "500000000") problems.push("trial demo amount");
  problems.push(...validateAsset(demo.asset).map((p) => `trial demo ${p}`));
  if (demo.asset?.code !== "RVD") problems.push("trial demo asset code");
  if (demo.supplierShareBps !== 6000) problems.push("trial demo supplierShareBps");
  for (const field of [
    "supplierShareBaseUnits",
    "shopShareBaseUnits",
    "debtBeforeBaseUnits",
    "debtAfterBaseUnits",
  ] as const) {
    if (!isBaseUnits(demo[field])) problems.push(`trial demo ${field}`);
  }
  if (
    isBaseUnits(demo.supplierShareBaseUnits) &&
    isBaseUnits(demo.shopShareBaseUnits) &&
    BigInt(demo.supplierShareBaseUnits) + BigInt(demo.shopShareBaseUnits) !== 500000000n
  ) {
    problems.push("trial demo shares must add up to the sale amount");
  }
  if (
    isBaseUnits(demo.debtBeforeBaseUnits) &&
    isBaseUnits(demo.debtAfterBaseUnits) &&
    isBaseUnits(demo.supplierShareBaseUnits) &&
    BigInt(demo.debtBeforeBaseUnits) - BigInt(demo.debtAfterBaseUnits) !==
      BigInt(demo.supplierShareBaseUnits)
  ) {
    problems.push("trial demo debt must fall by the supplier share");
  }
  for (const field of ["tillLabel", "shopName", "supplierName"] as const) {
    if (typeof demo[field] !== "string" || demo[field].length === 0) {
      problems.push(`trial demo ${field}`);
    }
  }
  if (
    demo.proofUrl !== null &&
    !(typeof demo.proofUrl === "string" && demo.proofUrl.startsWith("#/proof/"))
  ) {
    problems.push("trial demo proofUrl");
  }
  const debt = demo.debt;
  if (!debt || typeof debt !== "object") {
    problems.push("trial demo debt missing");
  } else {
    if (debt.supplierShareBps !== 6000) problems.push("trial demo debt supplierShareBps");
    if (debt.advanceBaseUnits !== "10000000000") problems.push("trial demo advance");
    if (debt.saleAmountBaseUnits !== "500000000") problems.push("trial demo debt sale amount");
    // The share is 60 percent of the 5 RVD sale, capped by
    // the advance still uncommitted, so it never reads above
    // 3 RVD and reads below it only once earlier demo sales
    // have spent the advance pool down.
    if (!isBaseUnits(debt.supplierShareBaseUnits) || BigInt(debt.supplierShareBaseUnits) > 300000000n) {
      problems.push("trial demo supplier share");
    }
    if (debt.supplierShareBaseUnits !== demo.supplierShareBaseUnits) {
      problems.push("trial demo supplier share must match the debt share");
    }
    for (const field of ["outstandingBaseUnits", "settledBaseUnits", "advanceBalanceRemainingBaseUnits"] as const) {
      if (!isBaseUnits(debt[field])) problems.push(`trial demo debt ${field}`);
    }
  }
  if (demo.status === "AwaitingPayment") {
    if (typeof demo.invoice !== "string" || demo.invoice.length === 0) {
      problems.push("trial demo waiting sale without invoice");
    }
    if (!demo.qrPayload || demo.qrPayload.saleId !== demo.id || demo.qrPayload.invoice !== demo.invoice) {
      problems.push("trial demo QR payload");
    }
    if (!isPaymentHash(demo.paymentHash ?? "")) problems.push("trial demo paymentHash");
  }
  if (demo.status === "Paid" && !isPaymentHash(demo.paymentHash ?? "")) {
    problems.push("trial demo paid sale without payment hash");
  }
  const settlement = demo.settlement;
  if (!settlement || typeof settlement !== "object") {
    problems.push("trial demo settlement missing");
  } else {
    if (settlement.state === "Settled") {
      if (!isPaymentHash(settlement.proofHash ?? "")) problems.push("trial demo settled without proof hash");
      if (!settlement.proof || settlement.proof.paymentHash !== settlement.proofHash) {
        problems.push("trial demo settlement proof mismatch");
      }
      if (demo.proofHash !== settlement.proofHash) problems.push("trial demo proofHash mismatch");
    } else if (settlement.proof !== null || demo.proofHash !== null) {
      problems.push("trial demo proof before settlement");
    }
  }
  if (typeof demo.reused !== "boolean") problems.push("trial demo reused");
  if (!isIsoTimestamp(demo.createdAt)) problems.push("trial demo createdAt");
  if (demo.paidAt !== null && !isIsoTimestamp(demo.paidAt)) problems.push("trial demo paidAt");
  return problems;
}

// The stock terms agreement stands only when all three clauses
// are agreed. A partial agreement is not an agreement, and the
// warning window stays inside 1 to 30 days when it is named.
export function validateTrustTermsAgreement(input: unknown): string[] {
  const terms = input as Record<string, unknown> | undefined;
  if (!terms || typeof terms !== "object" || Array.isArray(terms)) return ["trustTerms missing"];
  const problems: string[] = [];
  for (const field of ["stockThroughRovlo", "cashShareDue", "supplierMayPause"]) {
    if (terms[field] !== true) problems.push(`trustTerms.${field}`);
  }
  if (
    terms.warningDays !== undefined &&
    (!Number.isInteger(terms.warningDays) || (terms.warningDays as number) < 1 || (terms.warningDays as number) > 30)
  ) {
    problems.push("trustTerms.warningDays");
  }
  return problems;
}

// One terms proposal record. A declined proposal names who
// declined and when, an applied one names when it took effect,
// and a waiting one carries its expiry, or null only when it was
// proposed before expiry existed.
export function validateTermsProposal(proposal: TermsProposal): string[] {
  const problems: string[] = [];
  if (!proposal || typeof proposal !== "object") return ["terms proposal missing"];
  if (typeof proposal.id !== "string" || !proposal.id.startsWith("prop_")) problems.push("terms proposal id");
  if (typeof proposal.relationshipId !== "string" || !proposal.relationshipId.startsWith("rel_")) {
    problems.push("terms proposal relationshipId");
  }
  if (!proposal.terms || typeof proposal.terms !== "object") {
    problems.push("terms proposal terms");
  } else {
    problems.push(...validateTerms(proposal.terms).map((p) => `terms proposal terms ${p}`));
  }
  if (typeof proposal.proposedBy !== "string" || proposal.proposedBy.length === 0) {
    problems.push("terms proposal proposedBy");
  }
  if (typeof proposal.supplierConfirmed !== "boolean" || typeof proposal.retailerConfirmed !== "boolean") {
    problems.push("terms proposal confirmations");
  }
  if (!["pending", "applied", "declined", "expired", "superseded"].includes(proposal.status)) {
    problems.push("terms proposal status");
  }
  if (!isIsoTimestamp(proposal.createdAt)) problems.push("terms proposal createdAt");
  if (proposal.expiresAt !== null && !isIsoTimestamp(proposal.expiresAt)) {
    problems.push("terms proposal expiresAt");
  }
  if (proposal.status === "declined") {
    if (typeof proposal.declinedBy !== "string" || proposal.declinedBy.length === 0) {
      problems.push("declined proposal without declinedBy");
    }
    if (!isIsoTimestamp(proposal.declinedAt)) problems.push("declined proposal without declinedAt");
  } else if (proposal.declinedBy !== undefined || proposal.declinedAt !== undefined) {
    problems.push("terms proposal decline fields before decline");
  }
  if (proposal.status === "applied") {
    if (!isIsoTimestamp(proposal.effectiveAt)) problems.push("applied proposal without effectiveAt");
    if (proposal.supplierConfirmed !== true || proposal.retailerConfirmed !== true) {
      problems.push("applied proposal without both confirmations");
    }
  } else if (proposal.effectiveAt !== undefined) {
    problems.push("terms proposal effectiveAt before applied");
  }
  if (proposal.previousTerms !== undefined) {
    if (!proposal.previousTerms || typeof proposal.previousTerms !== "object") {
      problems.push("terms proposal previousTerms");
    } else {
      problems.push(...validateTerms(proposal.previousTerms).map((p) => `terms proposal previousTerms ${p}`));
    }
  }
  if (proposal.supersededById !== undefined) {
    if (proposal.status !== "superseded") problems.push("terms proposal supersededById before superseded");
    if (typeof proposal.supersededById !== "string" || !proposal.supersededById.startsWith("prop_")) {
      problems.push("terms proposal supersededById");
    }
    if (proposal.supersededById === proposal.id) problems.push("terms proposal superseded by itself");
  }
  return problems;
}

// An invite code reads ROVLO-XXXX-XXXX. The eight characters
// come from an alphabet with no look-alike letters or digits,
// so a code read aloud or typed from paper stays exact.
export function isSupplierInviteCode(value: unknown): value is string {
  return typeof value === "string" && /^ROVLO-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/.test(value);
}

// One invite record. The hint is the last four characters of
// the code and nothing more of it ever travels in a record.
// An accepted invite names the relationship it created, and
// every other state names none.
export function validateSupplierInvite(invite: SupplierInvite): string[] {
  const problems: string[] = [];
  if (!invite || typeof invite !== "object") return ["supplier invite missing"];
  if (typeof invite.id !== "string" || !invite.id.startsWith("inv_")) problems.push("supplier invite id");
  if (!["waiting", "accepted", "declined", "expired", "revoked"].includes(invite.status)) {
    problems.push("supplier invite status");
  }
  if (typeof invite.codeHint !== "string" || !/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/.test(invite.codeHint)) {
    problems.push("supplier invite codeHint");
  }
  if (!invite.terms || typeof invite.terms !== "object") {
    problems.push("supplier invite terms");
  } else {
    problems.push(...validateTerms(invite.terms).map((p) => `supplier invite terms ${p}`));
  }
  if (!Number.isInteger(invite.trustWarningDays) || invite.trustWarningDays < 1 || invite.trustWarningDays > 30) {
    problems.push("supplier invite trustWarningDays");
  }
  if (!isBaseUnits(invite.intendedAdvanceBaseUnits)) {
    problems.push("supplier invite intendedAdvanceBaseUnits");
  }
  problems.push(...validateAsset(invite.asset).map((p) => `supplier invite ${p}`));
  if (invite.intendedGoods !== null && typeof invite.intendedGoods !== "string") {
    problems.push("supplier invite intendedGoods");
  }
  if (!isIsoTimestamp(invite.expiresAt) || !isIsoTimestamp(invite.createdAt)) {
    problems.push("supplier invite timestamps");
  }
  if (invite.status === "accepted") {
    if (typeof invite.acceptedRelationshipId !== "string" || !invite.acceptedRelationshipId.startsWith("rel_")) {
      problems.push("accepted invite without relationship");
    }
  } else if (invite.acceptedRelationshipId !== null) {
    problems.push("supplier invite relationship before acceptance");
  }
  return problems;
}

// Creating an invite names the terms, the agreed stock terms,
// the intended first advance in base units, and its asset. The
// goods note and the open window are the supplier's to add.
export function validateCreateSupplierInviteRequest(input: unknown): string[] {
  const request = input as Record<string, unknown> | undefined;
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return ["create supplier invite request missing"];
  }
  const problems: string[] = [];
  if (!request.terms || typeof request.terms !== "object" || Array.isArray(request.terms)) {
    problems.push("terms");
  } else {
    problems.push(...validateTerms(request.terms as Terms));
  }
  problems.push(...validateTrustTermsAgreement(request.trustTerms));
  if (!isBaseUnits(request.intendedAdvanceBaseUnits)) problems.push("intendedAdvanceBaseUnits");
  const requestTerms = request.terms as Terms | undefined;
  if (
    requestTerms &&
    isBaseUnits(requestTerms.floatProtectionBaseUnits) &&
    isBaseUnits(request.intendedAdvanceBaseUnits) &&
    BigInt(requestTerms.floatProtectionBaseUnits) > BigInt(request.intendedAdvanceBaseUnits)
  ) {
    problems.push("floatProtectionBaseUnits over intended advance");
  }
  problems.push(...validateAsset(request.asset));
  if (request.intendedGoods !== undefined && request.intendedGoods !== null && typeof request.intendedGoods !== "string") {
    problems.push("intendedGoods");
  }
  if (
    request.expiryDays !== undefined &&
    (!Number.isInteger(request.expiryDays) || (request.expiryDays as number) < 1 || (request.expiryDays as number) > 30)
  ) {
    problems.push("expiryDays");
  }
  return problems;
}

// A shop answers an invite by its code. The code travels as
// typed; the service reads it without regard to letter case,
// spaces, or dashes, so this check only asks that a code was
// named at all.
export function validateShopInviteCodeRequest(input: unknown): string[] {
  const request = input as Record<string, unknown> | undefined;
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return ["shop invite request missing"];
  }
  if (typeof request.code !== "string" || request.code.trim().length === 0) return ["code"];
  return [];
}

export function validateAcceptSupplierInviteRequest(input: unknown): string[] {
  const problems = validateShopInviteCodeRequest(input);
  const request = input as Record<string, unknown> | undefined;
  if (request && typeof request === "object" && !Array.isArray(request)) {
    problems.push(...validateTrustTermsAgreement(request.trustTerms));
  }
  return problems;
}

// One payer attempt identifier, made by the customer page.
// Letters, digits, dashes, and underscores, long enough that
// two tries never share one by accident.
export function isPayLinkAttemptId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(value);
}

export function validatePayLinkAttemptRequest(input: unknown): string[] {
  const request = input as Partial<PayLinkAttemptRequest> | undefined;
  if (!request || typeof request !== "object") return ["pay link attempt request missing"];
  const problems: string[] = [];
  if (!isPayLinkAttemptId(request.attemptId)) problems.push("attemptId");
  if (
    request.channelId !== undefined &&
    (typeof request.channelId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(request.channelId))
  ) {
    problems.push("channelId");
  }
  return problems;
}

export function validatePayLinkPaymentRequest(input: unknown): string[] {
  const request = input as Partial<PayLinkPaymentRequest> | undefined;
  if (!request || typeof request !== "object") return ["pay link payment request missing"];
  const problems: string[] = [];
  if (!isPayLinkAttemptId(request.attemptId)) problems.push("attemptId");
  if (!isPaymentHash(request.paymentHash ?? "")) problems.push("paymentHash");
  if (
    request.channelId !== undefined &&
    (typeof request.channelId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(request.channelId))
  ) {
    problems.push("channelId");
  }
  return problems;
}

export function validatePayLinkFeeCoverRequest(input: unknown): string[] {
  const request = input as Partial<PayLinkFeeCoverRequest> | undefined;
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return ["pay link fee cover request missing"];
  }
  const problems: string[] = [];
  if (
    request.invoice !== undefined &&
    (typeof request.invoice !== "string" || request.invoice.length === 0 || request.invoice.length > 4096)
  ) {
    problems.push("invoice");
  }
  if (
    request.channelId !== undefined &&
    (typeof request.channelId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(request.channelId))
  ) {
    problems.push("channelId");
  }
  if (request.invoice !== undefined && request.channelId === undefined) problems.push("channelId");
  return problems;
}

export function validatePayLinkFeeCoverView(view: PayLinkFeeCoverView): string[] {
  const problems: string[] = [];
  if (!view || typeof view !== "object") return ["pay link fee cover missing"];
  if (!["invoice_needed", "sending", "covered", "unavailable"].includes(view.status)) {
    problems.push("pay link fee cover status");
  }
  if (!isBaseUnits(view.saleAmountBaseUnits) || view.saleAmountBaseUnits === "0") {
    problems.push("pay link fee cover saleAmountBaseUnits");
  }
  if (view.feeBaseUnits !== null && !isBaseUnits(view.feeBaseUnits)) {
    problems.push("pay link fee cover feeBaseUnits");
  }
  if (
    view.feeBaseUnits !== null &&
    isBaseUnits(view.feeBaseUnits) &&
    isBaseUnits(view.saleAmountBaseUnits) && BigInt(view.feeBaseUnits) > BigInt(payLinkFeeCapBaseUnits(view.saleAmountBaseUnits))
  ) {
    problems.push("pay link fee cover fee above cap");
  }
  if (!isBaseUnits(view.saleAmountBaseUnits) || view.capBaseUnits !== payLinkFeeCapBaseUnits(view.saleAmountBaseUnits)) problems.push("pay link fee cover cap");
  if (view.bearer !== "rovlo") problems.push("pay link fee cover bearer");
  if (!isPaymentHash(view.paymentHash ?? "")) problems.push("pay link fee cover paymentHash");
  if (
    view.reimbursementPaymentHash !== null &&
    !isPaymentHash(view.reimbursementPaymentHash ?? "")
  ) {
    problems.push("pay link fee cover reimbursementPaymentHash");
  }
  if (view.coveredAt !== null && !isIsoTimestamp(view.coveredAt)) {
    problems.push("pay link fee cover coveredAt");
  }
  if (view.status === "covered" && view.coveredAt === null) {
    problems.push("covered fee cover without coveredAt");
  }
  if (view.status === "covered" && view.feeBaseUnits === null) {
    problems.push("covered fee cover without fee");
  }
  if (view.status === "invoice_needed" && view.feeBaseUnits === null) {
    problems.push("invoice needed fee cover without fee");
  }
  return problems;
}

// The customer pay link view. The invoice and hash travel
// together and only while payable or held by the answering
// payer; the proof hash travels only once paid. The fee cap is
// the fixed Rovlo-covered cap, and the trial claim figures are
// the fixed claim amounts, so a page can never state a larger
// claim or a smaller cap than the service holds.
export function validatePayLinkView(view: PayLinkView): string[] {
  const problems: string[] = [];
  if (!view || typeof view !== "object") return ["pay link view missing"];
  if (typeof view.shopName !== "string" || view.shopName.length === 0) problems.push("pay link shopName");
  if (typeof view.tillLabel !== "string" || view.tillLabel.length === 0) problems.push("pay link tillLabel");
  if (view.description !== null && typeof view.description !== "string") problems.push("pay link description");
  if (!isBaseUnits(view.amountBaseUnits) || view.amountBaseUnits === "0") problems.push("pay link amountBaseUnits");
  problems.push(...validateAsset(view.asset).map((p) => `pay link ${p}`));
  if (!["waiting", "opened", "reserved", "checking", "paid", "expired", "cancelled"].includes(view.status)) {
    problems.push("pay link status");
  }
  if (typeof view.opened !== "boolean") problems.push("pay link opened");
  if (view.openedAt !== null && !isIsoTimestamp(view.openedAt)) problems.push("pay link openedAt");
  if (view.opened !== (view.openedAt !== null)) problems.push("pay link opened mismatch");
  if (!isIsoTimestamp(view.expiresAt)) problems.push("pay link expiresAt");
  if (view.paidAt !== null && !isIsoTimestamp(view.paidAt)) problems.push("pay link paidAt");
  if (view.status === "paid") {
    if (!isPaymentHash(view.proofHash ?? "")) problems.push("paid pay link without proof hash");
    if (view.paidAt === null) problems.push("paid pay link without paidAt");
  } else if (view.proofHash !== null) {
    problems.push("pay link proof hash before paid");
  }
  // Waiting and opened always carry the invoice. Reserved
  // carries it only in the answer to the payer who holds the
  // link, so both shapes stand here and the service decides
  // which answer a caller gets. Every later state carries
  // neither, and the pair never splits.
  if (view.status === "waiting" || view.status === "opened") {
    if (typeof view.invoice !== "string" || view.invoice.length === 0) problems.push("payable pay link without invoice");
    if (!isPaymentHash(view.paymentHash ?? "")) problems.push("payable pay link without payment hash");
  } else if (view.status === "reserved") {
    if ((view.invoice === null) !== (view.paymentHash === null)) problems.push("reserved pay link invoice pair");
    if (view.invoice !== null && view.invoice.length === 0) problems.push("reserved pay link invoice");
    if (view.paymentHash !== null && !isPaymentHash(view.paymentHash)) problems.push("reserved pay link payment hash");
  } else if (view.invoice !== null || view.paymentHash !== null) {
    problems.push("pay link invoice outside a payable state");
  }
  if (!isBaseUnits(view.amountBaseUnits) || view.paymentFeeCapBaseUnits !== payLinkFeeCapBaseUnits(view.amountBaseUnits)) problems.push("pay link fee cap");
  if (
    !view.feeCover ||
    view.feeCover.bearer !== "rovlo" ||
    !isBaseUnits(view.amountBaseUnits) || view.feeCover.capBaseUnits !== payLinkFeeCapBaseUnits(view.amountBaseUnits)
  ) {
    problems.push("pay link fee cover");
  }
  if (
    (view.status === "reserved" || view.status === "checking") &&
    !isIsoTimestamp(view.reservationExpiresAt ?? "")
  ) {
    problems.push("pay link reservationExpiresAt");
  }
  if (
    view.status !== "reserved" &&
    view.status !== "checking" &&
    view.reservationExpiresAt !== null
  ) {
    problems.push("pay link reservation outside a held state");
  }
  if (
    view.reconcileOutcome !== null &&
    !["paid", "not-paid", "unknown"].includes(view.reconcileOutcome)
  ) {
    problems.push("pay link reconcileOutcome");
  }
  if (view.reconcileOutcome === "paid" && view.status !== "paid") {
    problems.push("pay link reconcileOutcome paid before paid");
  }
  const claim = view.trialClaim;
  if (
    !claim ||
    claim.amountRvdBaseUnits !== CUSTOMER_CLAIM_RVD_BASE_UNITS ||
    claim.amountCkbBaseUnits !== CUSTOMER_CLAIM_CKB_BASE_UNITS ||
    claim.freshWalletMaxClearBaseUnits !== CUSTOMER_FRESH_WALLET_MAX_CLEAR_BASE_UNITS
  ) {
    problems.push("pay link trial claim figures");
  }
  // The customer view never carries the other side of the
  // counter. A view naming any of these fields is not a
  // customer view, whatever else it carries.
  for (const field of [
    "supplierId",
    "supplierName",
    "supplierShareBps",
    "relationshipId",
    "saleId",
    "tillId",
    "debtBaseUnits",
    "obligation",
  ]) {
    if (field in (view as unknown as Record<string, unknown>)) problems.push(`pay link carries ${field}`);
  }
  return problems;
}

// The narrow pay link state on the retailer sale record. The
// token, when present, is the minted secret shown once; a
// stored or listed record never carries one, and this check
// only holds its shape when it does appear.
export function validateSalePayLink(link: SalePayLink): string[] {
  const problems: string[] = [];
  if (!link || typeof link !== "object") return ["sale pay link missing"];
  if (!["waiting", "opened", "paid", "expired", "cancelled"].includes(link.status)) {
    problems.push("sale pay link status");
  }
  if (link.openedAt !== null && !isIsoTimestamp(link.openedAt)) problems.push("sale pay link openedAt");
  if (!isIsoTimestamp(link.expiresAt)) problems.push("sale pay link expiresAt");
  if (link.paidAt !== null && !isIsoTimestamp(link.paidAt)) problems.push("sale pay link paidAt");
  if (link.status === "paid" && link.paidAt === null) problems.push("paid sale pay link without paidAt");
  if (link.token !== undefined && (typeof link.token !== "string" || link.token.length < 22)) {
    problems.push("sale pay link token");
  }
  return problems;
}

// A customer wallet proof names the challenge, the testnet
// address, and the signature triple the wallet produced. The
// backend verifies the signature and binds the address to it
// before any session exists.
export function validateCustomerWalletProofRequest(input: unknown): string[] {
  const request = input as Partial<CustomerWalletProofRequest> | undefined;
  if (!request || typeof request !== "object") return ["customer wallet proof missing"];
  const problems: string[] = [];
  if (typeof request.challengeId !== "string" || request.challengeId.length === 0) problems.push("challengeId");
  if (
    typeof request.address !== "string" ||
    !request.address.startsWith("ckt1") ||
    request.address.length > 200 ||
    /\s/.test(request.address)
  ) {
    problems.push("address");
  }
  const signature = request.signature as Record<string, unknown> | undefined;
  if (
    !signature ||
    typeof signature !== "object" ||
    typeof signature.signature !== "string" ||
    signature.signature.length === 0 ||
    typeof signature.identity !== "string" ||
    signature.identity.length === 0 ||
    typeof signature.signType !== "string" ||
    signature.signType.length === 0
  ) {
    problems.push("signature");
  }
  return problems;
}

// The customer claim state. Amounts are the fixed claim
// amounts; a claim is available exactly when the state reads
// available, and the next claim time stands in every other
// state.
export function validateCustomerClaimStatus(status: CustomerClaimStatus): string[] {
  const problems: string[] = [];
  if (!status || typeof status !== "object") return ["customer claim status missing"];
  if (!["available", "sending", "sent", "unknown"].includes(status.status)) {
    problems.push("customer claim state");
  }
  if (status.canClaim !== (status.status === "available" && status.serviceAvailable === true)) problems.push("customer claim canClaim mismatch");
  if (typeof status.serviceAvailable !== "boolean") problems.push("customer claim serviceAvailable");
  if (status.amountRvdBaseUnits !== CUSTOMER_CLAIM_RVD_BASE_UNITS) problems.push("customer claim RVD amount");
  if (status.amountCkbBaseUnits !== CUSTOMER_CLAIM_CKB_BASE_UNITS) problems.push("customer claim CKB amount");
  if (status.freshWalletMaxClearBaseUnits !== CUSTOMER_FRESH_WALLET_MAX_CLEAR_BASE_UNITS) {
    problems.push("customer claim fresh wallet figure");
  }
  if (status.txHash !== null && !isPaymentHash(status.txHash)) problems.push("customer claim txHash");
  if (status.explorerUrl !== null && !status.explorerUrl.startsWith("https://")) {
    problems.push("customer claim explorerUrl");
  }
  if ((status.txHash === null) !== (status.explorerUrl === null)) problems.push("customer claim explorer mismatch");
  if (status.claimedAt !== null && !isIsoTimestamp(status.claimedAt)) problems.push("customer claim claimedAt");
  if (status.status === "available") {
    if (status.nextClaimAt !== null) problems.push("available customer claim with nextClaimAt");
  } else if (!isIsoTimestamp(status.nextClaimAt ?? "")) {
    problems.push("customer claim nextClaimAt");
  }
  if (status.status === "sent" && status.txHash === null) problems.push("sent customer claim without txHash");
  return problems;
}

function validateCustomerWalletShape(wallet: unknown): string[] {
  const w = wallet as Record<string, unknown> | undefined;
  if (!w || typeof w !== "object") return ["customer wallet missing"];
  const problems: string[] = [];
  if (typeof w.address !== "string" || !w.address.startsWith("ckt1")) problems.push("customer wallet address");
  if (typeof w.signType !== "string" || w.signType.length === 0) problems.push("customer wallet signType");
  if (w.walletName !== null && typeof w.walletName !== "string") problems.push("customer wallet walletName");
  return problems;
}

function validateCustomerTenantShape(tenant: unknown): string[] {
  if (tenant === null) return [];
  const t = tenant as Record<string, unknown> | undefined;
  if (!t || typeof t !== "object") return ["customer tenant missing"];
  const problems: string[] = [];
  if (typeof t.tenantId !== "string" || t.tenantId.length === 0) problems.push("customer tenant tenantId");
  if (t.invoicePubkey !== null && typeof t.invoicePubkey !== "string") problems.push("customer tenant invoicePubkey");
  return problems;
}

export function validateCustomerSession(session: CustomerSession): string[] {
  const problems: string[] = [];
  if (!session || typeof session !== "object") return ["customer session missing"];
  if (typeof session.token !== "string" || session.token.length < 32) problems.push("customer session token");
  if (!isIsoTimestamp(session.tokenExpiresAt)) problems.push("customer session tokenExpiresAt");
  problems.push(...validateCustomerWalletShape(session.wallet));
  problems.push(...validateCustomerClaimStatus(session.claim));
  problems.push(...validateCustomerTenantShape(session.tenant));
  return problems;
}

export function validateCustomerClaimView(view: CustomerClaimView): string[] {
  const problems: string[] = [];
  if (!view || typeof view !== "object") return ["customer claim view missing"];
  problems.push(...validateCustomerWalletShape(view.wallet));
  problems.push(...validateCustomerClaimStatus(view.claim));
  problems.push(...validateCustomerTenantShape(view.tenant));
  return problems;
}

export function validateCustomerLspRegistration(registration: CustomerLspRegistration): string[] {
  const problems: string[] = [];
  if (!registration || typeof registration !== "object") return ["customer registration missing"];
  problems.push(...validateCustomerWalletShape(registration.wallet));
  if (typeof registration.accessToken !== "string" || registration.accessToken.length === 0) {
    problems.push("customer registration accessToken");
  }
  if (!isIsoTimestamp(registration.accessTokenExpiresAt)) problems.push("customer registration expiry");
  if (!registration.tenant || typeof registration.tenant.tenantId !== "string" || registration.tenant.tenantId.length === 0) {
    problems.push("customer registration tenant");
  }
  return problems;
}

// A customer channel opening amount sits between 1 and 1000
// RVD, exact base units, never a rounded or guessed figure.
export function validateCustomerChannelAcceptRequest(input: unknown): string[] {
  const request = input as Partial<CustomerChannelAcceptRequest> | undefined;
  if (!request || typeof request !== "object") return ["customer channel accept request missing"];
  if (!isBaseUnits(request.amountBaseUnits)) return ["amountBaseUnits"];
  const amount = BigInt(request.amountBaseUnits);
  if (amount < BigInt(CUSTOMER_CHANNEL_MIN_BASE_UNITS) || amount > BigInt(CUSTOMER_CHANNEL_MAX_BASE_UNITS)) {
    return ["amountBaseUnits range"];
  }
  return [];
}

export function validateCustomerChannelAcceptResult(result: CustomerChannelAcceptResult): string[] {
  const problems: string[] = [];
  if (!result || typeof result !== "object") return ["customer channel accept result missing"];
  if (typeof result.channelId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(result.channelId)) {
    problems.push("customer channel channelId");
  }
  problems.push(...validateCustomerChannelAcceptRequest(result).map((p) => `customer channel ${p}`));
  if (typeof result.reused !== "boolean") problems.push("customer channel reused");
  return problems;
}
