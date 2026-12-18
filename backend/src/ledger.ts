// Ledger rules for Rovlo: balances, obligation creation after a paid
// sale, cadence due dates, record views, and receipts.
// Every figure here derives from stored rows. Balances are recomputed
// from advances and obligations on each read, and the audit trail
// carries the same figures so the two always agree.

import {
  appendAudit,
  getRelationshipTrust,
  insertPaymentAttempt,
  latestHold,
  latestKeysend,
  latestLargeSettlement,
  listLargeSettlementItems,
  settledLargeSettlementForObligation,
  listAttempts,
  listSettlementAttempts,
  newId,
  nowIso,
  updatePaymentAttempt,
  type AdvanceRow,
  type AdjustmentProposalRow,
  type ApiKeyRow,
  type AuditEventRow,
  type Db,
  type HoldRow,
  type KeysendRow,
  type LargeSettlementRow,
  type MerchantRow,
  type ObligationRow,
  type PaymentAttemptRow,
  type RefundAttemptRow,
  type RelationshipRow,
  type SaleRow,
  type SettlementAttemptRow,
  type TermsProposalRow,
  type TillRow,
  type WebhookSubscriptionRow,
} from "./db.js";
import {
  computeSupplierShare,
  validateObligationConsistency,
  validateSaleConsistency,
  type Asset,
  type LargeSettlementPart,
  type LargeSettlementRecord,
  type LargeSettlementState,
  type HoldRecord,
  type HoldView,
  type KeysendRecord,
  type KeysendView,
  type LargeSettlementView,
  type ObligationStatus,
  type QrPayload,
  type Receipt,
  type SettlementHop,
  type ShareReason,
  type SettlementProof,
  type Terms,
} from "rovlo-contract";
import { RVD_TYPE_SCRIPT } from "./liquidity.js";

export function parseTerms(row: RelationshipRow): Terms {
  return JSON.parse(row.terms_json) as Terms;
}

export function parseProposalTerms(row: TermsProposalRow): Terms {
  return JSON.parse(row.terms_json) as Terms;
}

export function parseAsset(json: string): Asset {
  return JSON.parse(json) as Asset;
}

// Keeps only the five contract fields, in a fixed order, so stored
// terms never carry stray input.
export function normalizeTerms(terms: Terms): Terms {
  return {
    cadence: terms.cadence,
    supplierShareBps: terms.supplierShareBps,
    floatProtectionBaseUnits: terms.floatProtectionBaseUnits,
    graceDays: terms.graceDays,
    disputeWindowHours: terms.disputeWindowHours,
  };
}

export interface BalanceFigures {
  totalAdvancesConfirmed: bigint;
  totalObligations: bigint;
  totalSettled: bigint;
  outstandingObligations: bigint;
  advanceBalanceRemaining: bigint;
}

export interface Balances {
  totalAdvancesConfirmed: string;
  totalObligations: string;
  totalSettled: string;
  outstandingObligations: string;
  advanceBalanceRemaining: string;
}

function sumAmounts(rows: Array<{ amount_base_units: string }>): bigint {
  let total = 0n;
  for (const row of rows) total += BigInt(row.amount_base_units);
  return total;
}

// Computes the five relationship figures from stored rows.
// The confirmed advance pool counts every advance that carries a
// confirmation time: an advance confirmed once stays in the pool
// while a later dispute is reviewed, and an advance disputed before
// any confirmation never enters it. totalObligations counts
// obligations in Due, Pending, Disputed, and Settled. Adjusted,
// Reversed, and Waived rows stay out: an adjusted remainder is its
// own row, so counting both would double the debt, a reversed amount
// is owed again only once it returns to Due, and a waived row
// records that nothing is owed.
export function balanceFigures(db: Db, relationshipId: string): BalanceFigures {
  const confirmed = db
    .prepare("SELECT amount_base_units FROM advances WHERE relationship_id = ? AND confirmed_at IS NOT NULL")
    .all(relationshipId) as unknown as Array<{ amount_base_units: string }>;
  const obligations = db
    .prepare("SELECT amount_base_units, state FROM obligations WHERE relationship_id = ?")
    .all(relationshipId) as unknown as Array<{ amount_base_units: string; state: string }>;
  const totalAdvancesConfirmed = sumAmounts(confirmed);
  let totalObligations = 0n;
  let totalSettled = 0n;
  let outstandingObligations = 0n;
  for (const obligation of obligations) {
    const amount = BigInt(obligation.amount_base_units);
    if (obligation.state === "Due" || obligation.state === "Pending" || obligation.state === "Disputed") {
      totalObligations += amount;
      outstandingObligations += amount;
    } else if (obligation.state === "Settled") {
      totalObligations += amount;
      totalSettled += amount;
    }
  }
  return {
    totalAdvancesConfirmed,
    totalObligations,
    totalSettled,
    outstandingObligations,
    advanceBalanceRemaining: totalAdvancesConfirmed - totalSettled,
  };
}

export function balances(db: Db, relationshipId: string): Balances {
  const figures = balanceFigures(db, relationshipId);
  return {
    totalAdvancesConfirmed: figures.totalAdvancesConfirmed.toString(),
    totalObligations: figures.totalObligations.toString(),
    totalSettled: figures.totalSettled.toString(),
    outstandingObligations: figures.outstandingObligations.toString(),
    advanceBalanceRemaining: figures.advanceBalanceRemaining.toString(),
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// A confirmed advance can be disputed only inside the dispute window
// the terms set, counted from the confirmation time. The boundary
// moment itself still counts as inside the window.
export function isDisputeWithinWindow(confirmedAt: string, windowHours: number, now: Date): boolean {
  const confirmedMs = Date.parse(confirmedAt);
  if (Number.isNaN(confirmedMs)) return false;
  return now.getTime() <= confirmedMs + windowHours * HOUR_MS;
}

// Works out when a new obligation falls due under the cadence.
// Batch cadences point at the next schedule boundary in UTC.
export function computeDueAt(db: Db, relationshipId: string, cadence: Terms["cadence"], now: Date): string {
  if (cadence === "per_sale") return now.toISOString();
  if (cadence === "end_of_day") {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
  }
  if (cadence === "weekly") {
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    let candidate = midnight + ((1 - now.getUTCDay() + 7) % 7) * DAY_MS;
    if (candidate <= now.getTime()) candidate += 7 * DAY_MS;
    return new Date(candidate).toISOString();
  }
  const row = db
    .prepare("SELECT MIN(due_at) AS due FROM advances WHERE relationship_id = ? AND confirmed_at IS NOT NULL")
    .get(relationshipId) as { due: string | null } | undefined;
  if (row?.due) return row.due;
  return new Date(now.getTime() + 30 * DAY_MS).toISOString();
}

export function insertObligation(db: Db, obligation: ObligationRow): void {
  db.prepare(
    `INSERT INTO obligations (id, relationship_id, sale_id, amount_base_units, asset_json, state, pending_reason,
       settlement_payment_hash, settlement_proof_json, reversal_reason, share_reason,
       float_protection_base_units, supplier_share_bps, debt_before_base_units,
       debt_after_settlement_base_units, due_at, terms_version, version, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    obligation.id,
    obligation.relationship_id,
    obligation.sale_id,
    obligation.amount_base_units,
    obligation.asset_json,
    obligation.state,
    obligation.pending_reason,
    obligation.settlement_payment_hash,
    obligation.settlement_proof_json,
    obligation.reversal_reason,
    obligation.share_reason ?? null,
    obligation.float_protection_base_units ?? null,
    obligation.supplier_share_bps ?? null,
    obligation.debt_before_base_units ?? null,
    obligation.debt_after_settlement_base_units ?? null,
    obligation.due_at,
    obligation.terms_version,
    obligation.version,
    obligation.created_at,
  );
}

// Creates the supplier obligation for a paid sale, or records why no
// obligation arose. The share comes from the agreed terms, small
// sales stay under the float protection, and the total never passes
// the confirmed advance balance that is still uncommitted.
export function updateObligationRow(db: Db, obligation: ObligationRow): void {
  db.prepare(
    `UPDATE obligations SET state = ?, pending_reason = ?, settlement_payment_hash = ?,
       settlement_proof_json = ?, reversal_reason = ?, version = ? WHERE id = ?`,
  ).run(
    obligation.state,
    obligation.pending_reason,
    obligation.settlement_payment_hash,
    obligation.settlement_proof_json,
    obligation.reversal_reason,
    obligation.version,
    obligation.id,
  );
}

export function updateSaleRow(db: Db, sale: SaleRow): void {
  db.prepare(
    "UPDATE sales SET status = ?, receiving = ?, invoice = ?, payment_hash = ?, invoice_expires_at = ?, version = ?, paid_at = ? WHERE id = ?",
  ).run(sale.status, sale.receiving, sale.invoice, sale.payment_hash, sale.invoice_expires_at, sale.version, sale.paid_at, sale.id);
}

// The role a merchant holds in a relationship, read from the
// relationship record. Null when the merchant is not a party.
export function merchantRoleIn(relationship: RelationshipRow, merchantId: string): "supplier" | "retailer" | null {
  // A relationship names two different merchants. A row naming
  // the same merchant on both sides is malformed and carries no
  // honest single role, so authorization treats the merchant as
  // holding no role on it, exactly as the role assignments do.
  if (relationship.supplier_id === relationship.retailer_id) return null;
  if (relationship.supplier_id === merchantId) return "supplier";
  if (relationship.retailer_id === merchantId) return "retailer";
  return null;
}

// Every relationship role a merchant currently holds. Sign-in and
// the merchant profile carry these assignments so the app labels
// screens from the same record the service enforces.
export function rolesForMerchant(db: Db, merchantId: string): Array<{ relationshipId: string; role: "supplier" | "retailer" }> {
  const rows = db
    .prepare("SELECT id, supplier_id, retailer_id FROM relationships WHERE supplier_id = ? OR retailer_id = ? ORDER BY created_at, id")
    .all(merchantId, merchantId) as unknown as Array<{ id: string; supplier_id: string; retailer_id: string }>;
  const roles: Array<{ relationshipId: string; role: "supplier" | "retailer" }> = [];
  for (const row of rows) {
    // A relationship names two different merchants; a row that
    // names the same merchant on both sides is malformed and
    // carries no honest single role, so it is left out rather
    // than mislabeled.
    if (row.supplier_id === row.retailer_id) continue;
    if (row.supplier_id === merchantId) roles.push({ relationshipId: row.id, role: "supplier" });
    else if (row.retailer_id === merchantId) roles.push({ relationshipId: row.id, role: "retailer" });
  }
  return roles;
}

// Records a Fiber sale as paid from recipient-side evidence. The
// caller has read the merchant invoice as Paid. The sale update,
// the payment attempt, the obligation, and the audit events land in
// the caller's transaction.
export function markFiberSalePaid(
  db: Db,
  sale: SaleRow,
  relationship: RelationshipRow,
  actorId: string,
  observedAt: string,
): ObligationRow | null {
  const prior = sale.status;
  sale.status = "Paid";
  sale.paid_at = observedAt;
  sale.version += 1;
  updateSaleRow(db, sale);
  const attempts = listAttempts(db, sale.id);
  const attempt = attempts.find((a) => a.payment_hash === sale.payment_hash);
  if (attempt) {
    attempt.payer_status = "Success";
    attempt.invoice_status = "Paid";
    updatePaymentAttempt(db, attempt);
  } else if (sale.payment_hash) {
    insertPaymentAttempt(db, {
      id: newId("pay_"),
      sale_id: sale.id,
      payment_hash: sale.payment_hash,
      payer_status: "Success",
      invoice_status: "Paid",
      fee_base_units: null,
      error: null,
      created_at: observedAt,
    });
  }
  appendAudit(db, {
    type: "sale.paid",
    saleId: sale.id,
    relationshipId: relationship.id,
    actorId,
    priorState: prior,
    newState: "Paid",
    data: { paymentHash: sale.payment_hash, paymentMethod: "fiber", observedAt },
  });
  const obligation = processSalePaid(db, sale, relationship, actorId);
  assertSaleConsistent(db, sale);
  return obligation;
}

// Records a sale as paid from an app-held payment. The caller has
// read the payment on the LSP node and bound it to this sale: the
// node shows the payment delivered to the retailer's bound tenant
// channel, and the invoice amount, asset, payee, and payment hash
// match the sale. The tenant invoice supersedes the backend
// invoice on the sale record, the payment attempt lands as the
// latest attempt, and the cadence path creates the obligation in
// the caller's transaction, exactly as a backend-received payment
// does. observedAt is the delivery time the node reports.
export function markAppHeldSalePaid(
  db: Db,
  sale: SaleRow,
  relationship: RelationshipRow,
  actorId: string,
  payment: { invoice: string; paymentHash: string; tenantId: string; channelId: string; observedAt: string; invoiceExpiresAt: string | null },
): ObligationRow | null {
  // The transition guards itself, not only its caller: a repeat
  // for the recorded hash returns the recorded obligation, and
  // any other payment against a settled sale refuses here, so
  // no call path can count one payment twice.
  const paymentHash = payment.paymentHash.toLowerCase();
  if (sale.payment_method !== "fiber") {
    throw new Error("An app-held payment records only against a Fiber sale.");
  }
  if (sale.status === "Paid") {
    if (sale.receiving === "app-held" && sale.payment_hash === paymentHash) {
      return receiptObligation(db, sale.id) ?? null;
    }
    throw new Error("The sale is already paid under a different payment.");
  }
  if (sale.status === "Cancelled" || sale.status === "Refunded") {
    throw new Error("The sale can no longer be paid.");
  }
  if (sale.status !== "AwaitingPayment") {
    // An expired sale returns to AwaitingPayment through the
    // restored transition first; this transition never jumps
    // Expired straight to Paid.
    throw new Error("The sale must be waiting for payment to record an app-held payment.");
  }
  const prior = sale.status;
  sale.status = "Paid";
  sale.receiving = "app-held";
  sale.invoice = payment.invoice;
  // The recorded invoice is the tenant invoice, so its expiry
  // replaces the superseded backend invoice window.
  sale.invoice_expires_at = payment.invoiceExpiresAt ?? null;
  sale.payment_hash = paymentHash;
  sale.paid_at = payment.observedAt;
  sale.version += 1;
  updateSaleRow(db, sale);
  // The recorded attempt must sort as the sale's latest attempt.
  // Attempts order by creation time then identifier, so the stamp
  // moves past any existing attempt stamped in the same
  // millisecond instead of leaving the order to the identifier.
  const existing = listAttempts(db, sale.id);
  let attemptAt = nowIso();
  const latest = existing[existing.length - 1];
  if (latest && latest.created_at >= attemptAt) {
    attemptAt = new Date(Date.parse(latest.created_at) + 1).toISOString();
  }
  insertPaymentAttempt(db, {
    id: newId("pay_"),
    sale_id: sale.id,
    payment_hash: paymentHash,
    payer_status: "Success",
    invoice_status: "Paid",
    fee_base_units: null,
    error: null,
    created_at: attemptAt,
  });
  appendAudit(db, {
    type: "sale.paid",
    saleId: sale.id,
    relationshipId: relationship.id,
    actorId,
    priorState: prior,
    newState: "Paid",
    data: {
      paymentHash: paymentHash,
      paymentMethod: "fiber",
      receiving: "app-held",
      tenantId: payment.tenantId,
      channelId: payment.channelId,
      observedAt: payment.observedAt,
    },
  });
  const obligation = processSalePaid(db, sale, relationship, actorId);
  assertSaleConsistent(db, sale);
  return obligation;
}

export function markSaleExpired(db: Db, sale: SaleRow, relationship: RelationshipRow, actorId: string): void {
  const prior = sale.status;
  sale.status = "Expired";
  sale.version += 1;
  updateSaleRow(db, sale);
  const attempts = listAttempts(db, sale.id);
  const attempt = attempts.find((a) => a.payment_hash === sale.payment_hash);
  if (attempt && attempt.invoice_status !== "Paid") {
    attempt.invoice_status = "Expired";
    updatePaymentAttempt(db, attempt);
  }
  appendAudit(db, {
    type: "sale.expired",
    saleId: sale.id,
    relationshipId: relationship.id,
    actorId,
    priorState: prior,
    newState: "Expired",
    data: { paymentHash: sale.payment_hash, invoiceExpiresAt: sale.invoice_expires_at },
  });
}

// Settles an obligation with a recipient-side proof. The proof is
// bound to the obligation amount and asset before the state moves.
export function settleObligation(db: Db, obligation: ObligationRow, proof: SettlementProof, actorId: string): void {
  const prior = obligation.state;
  obligation.state = "Settled";
  obligation.pending_reason = null;
  obligation.settlement_payment_hash = proof.paymentHash;
  obligation.settlement_proof_json = JSON.stringify(proof);
  obligation.version += 1;
  updateObligationRow(db, obligation);
  appendAudit(db, {
    type: "obligation.settled",
    saleId: obligation.sale_id,
    relationshipId: obligation.relationship_id,
    actorId,
    priorState: prior,
    newState: "Settled",
    data: {
      obligationId: obligation.id,
      paymentHash: proof.paymentHash,
      amount: obligation.amount_base_units,
      settledAt: proof.settledAt,
    },
  });
  assertObligationConsistent(db, obligation);
}

export function markObligationPending(
  db: Db,
  obligation: ObligationRow,
  reason: string,
  actorId: string,
  detail?: Record<string, unknown>,
): void {
  const prior = obligation.state;
  obligation.state = "Pending";
  obligation.pending_reason = reason;
  obligation.version += 1;
  updateObligationRow(db, obligation);
  appendAudit(db, {
    type: "obligation.pending",
    saleId: obligation.sale_id,
    relationshipId: obligation.relationship_id,
    actorId,
    priorState: prior,
    newState: "Pending",
    data: { obligationId: obligation.id, reason, ...detail },
  });
}

// Turns a node or network failure into words a retailer can act on.
// The technical detail stays on the attempt record.
export function plainSettlementReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  if (
    lower.includes("fetch") ||
    lower.includes("econnrefused") ||
    lower.includes("unreachable") ||
    lower.includes("network") ||
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("aborted")
  ) {
    return "The supplier payment service is unreachable right now.";
  }
  if (lower.includes("no path") || lower.includes("route") || lower.includes("no route")) {
    return "No payment route is available right now.";
  }
  if (lower.includes("fee")) {
    return "The payment fee limit was too low for this payment.";
  }
  if (lower.includes("expired")) {
    return "The payment window closed before the payment landed.";
  }
  if (lower.includes("insufficient") || lower.includes("balance") || lower.includes("liquidity")) {
    return "The payment channel does not hold enough balance right now.";
  }
  return "The payment could not be completed yet.";
}

// Creates an adjustment proposal with the proposing side confirmed.
// The caller owns the guards (adjustable state, amount range, one
// live proposal at a time) and the surrounding transaction.
export function createAdjustmentProposal(
  db: Db,
  obligation: ObligationRow,
  relationship: RelationshipRow,
  proposerId: string,
  newAmountBaseUnits: string,
  reason: string,
): AdjustmentProposalRow {
  const proposal: AdjustmentProposalRow = {
    id: newId("adj_"),
    obligation_id: obligation.id,
    new_amount_base_units: newAmountBaseUnits,
    reason,
    proposed_by: proposerId,
    supplier_confirmed: relationship.supplier_id === proposerId ? 1 : 0,
    retailer_confirmed: relationship.retailer_id === proposerId ? 1 : 0,
    status: "pending",
    new_obligation_id: null,
    created_at: nowIso(),
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    effective_at: null,
  };
  db.prepare(
    `INSERT INTO adjustment_proposals (id, obligation_id, new_amount_base_units, reason, proposed_by,
       supplier_confirmed, retailer_confirmed, status, new_obligation_id, created_at, expires_at, effective_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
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
  appendAudit(db, {
    type: "obligation.adjustment_proposed",
    saleId: obligation.sale_id,
    relationshipId: relationship.id,
    actorId: proposerId,
    data: {
      obligationId: obligation.id,
      proposalId: proposal.id,
      originalAmount: obligation.amount_base_units,
      newAmount: newAmountBaseUnits,
      reason,
    },
  });
  return proposal;
}

// Reads the recorded route off a settlement attempt row. The
// stored hops are re-checked field by field: a row that does not
// parse cleanly carries no route on the receipt, exactly like a
// payment whose route was never reported.
export function parseSettlementRoute(routeJson: string | null): SettlementHop[] | null {
  if (!routeJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(routeJson);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const hops: SettlementHop[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const hop = entry as Record<string, unknown>;
    if (typeof hop.targetPubkey !== "string" || !/^(02|03)[0-9a-f]{64}$/.test(hop.targetPubkey)) return null;
    if (typeof hop.channelOutpoint !== "string" || !/^0x[0-9a-f]{72}$/.test(hop.channelOutpoint)) return null;
    if (
      typeof hop.amountReceivedBaseUnits !== "string" ||
      !/^(0|[1-9][0-9]*)$/.test(hop.amountReceivedBaseUnits) ||
      BigInt(hop.amountReceivedBaseUnits) === 0n
    ) {
      return null;
    }
    hops.push({
      targetPubkey: hop.targetPubkey,
      channelOutpoint: hop.channelOutpoint,
      amountReceivedBaseUnits: hop.amountReceivedBaseUnits,
    });
  }
  return hops;
}

// Adds the per-hop fee each recorded hop accounts for: what one
// hop received minus what the next hop received, with the last
// hop measured against the settled amount. The fees are attached
// only when they are all non-negative and add up to the settled
// attempt fee exactly; otherwise the hops stand without fee
// figures rather than carrying numbers that disagree with the
// total.
export function withHopFees(
  hops: SettlementHop[],
  settledAmountBaseUnits: string,
  settlementFeeBaseUnits: string,
): SettlementHop[] {
  const fees: bigint[] = [];
  for (let i = 0; i < hops.length; i += 1) {
    const received = BigInt(hops[i].amountReceivedBaseUnits);
    const next =
      i + 1 < hops.length ? BigInt(hops[i + 1].amountReceivedBaseUnits) : BigInt(settledAmountBaseUnits);
    fees.push(received - next);
  }
  const total = fees.reduce((sum, fee) => sum + fee, 0n);
  if (fees.some((fee) => fee < 0n) || total !== BigInt(settlementFeeBaseUnits)) return hops;
  return hops.map((hop, i) => ({ ...hop, feeBaseUnits: fees[i].toString(10) }));
}

export function settlementAttemptView(row: SettlementAttemptRow) {
  const hops = parseSettlementRoute(row.route_json);
  return {
    id: row.id,
    obligationId: row.obligation_id,
    paymentHash: row.payment_hash,
    status: row.status,
    feeBaseUnits: row.fee_base_units,
    ...(hops ? { hops } : {}),
    // Node words stay on the server: the view carries the plain
    // sentence the parties act on.
    error: row.error ? plainSettlementReason(new Error(row.error)) : row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function refundAttemptView(row: RefundAttemptRow) {
  return {
    id: row.id,
    saleId: row.sale_id,
    paymentHash: row.payment_hash,
    status: row.status,
    feeBaseUnits: row.fee_base_units,
    error: row.error ? plainSettlementReason(new Error(row.error)) : row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function processSalePaid(
  db: Db,
  sale: SaleRow,
  relationship: RelationshipRow,
  actorId: string,
): ObligationRow | null {
  const terms = parseTerms(relationship);
  const figures = balanceFigures(db, relationship.id);
  const uncommitted = figures.totalAdvancesConfirmed - figures.totalObligations;
  const cap = uncommitted > 0n ? uncommitted : 0n;
  const saleAmount = BigInt(sale.amount_base_units);
  // The one share calculation, shared with the contract so a
  // preview computed from it matches the recorded share exactly:
  // protected at or under Funds to always keep, the agreed
  // percentage of the whole sale over that line, rounded down to
  // the nearest 0.001 of the asset with the remainder staying
  // with the shop, and never past the uncommitted advance.
  const share = computeSupplierShare({
    saleAmountBaseUnits: sale.amount_base_units,
    supplierShareBps: terms.supplierShareBps,
    floatProtectionBaseUnits: terms.floatProtectionBaseUnits,
    uncommittedAdvanceBaseUnits: cap.toString(),
    assetDecimals: parseAsset(sale.asset_json).decimals,
  });
  const amount = BigInt(share.amountBaseUnits);
  // Debt still open just before this sale, and that debt once
  // this share settles. The share is capped by the uncommitted
  // advance, so the after figure never passes below the shares
  // already recorded and still Due.
  const debtBefore = figures.advanceBalanceRemaining > 0n ? figures.advanceBalanceRemaining : 0n;
  const debtAfterSettlement = debtBefore - amount;
  const auditFigures = {
    saleAmount: sale.amount_base_units,
    shareBps: terms.supplierShareBps,
    floatProtection: terms.floatProtectionBaseUnits,
    cap: cap.toString(),
    amount: amount > 0n ? amount.toString() : "0",
    cadence: terms.cadence,
    debtBeforeBaseUnits: debtBefore.toString(),
    debtAfterSettlementBaseUnits: debtAfterSettlement.toString(),
  };
  // A protected sale still records a real obligation row with amount
  // 0 in the Waived state, so every paid sale has a traceable
  // obligation record, the receipt references a stored row, and the
  // record states plainly that nothing is owed for that sale.
  const protectedSale = amount <= 0n;
  const shareReason = share.shareReason ?? null;
  const obligation: ObligationRow = {
    id: newId("obl_"),
    relationship_id: relationship.id,
    sale_id: sale.id,
    amount_base_units: protectedSale ? "0" : amount.toString(),
    asset_json: sale.asset_json,
    state: protectedSale ? "Waived" : "Due",
    pending_reason: null,
    settlement_payment_hash: null,
    settlement_proof_json: null,
    reversal_reason: null,
    share_reason: shareReason,
    float_protection_base_units: terms.floatProtectionBaseUnits,
    supplier_share_bps: terms.supplierShareBps,
    debt_before_base_units: debtBefore.toString(),
    debt_after_settlement_base_units: debtAfterSettlement.toString(),
    due_at: computeDueAt(db, relationship.id, terms.cadence, new Date()),
    terms_version: relationship.terms_version,
    version: 1,
    created_at: nowIso(),
  };
  insertObligation(db, obligation);
  appendAudit(db, {
    type: "obligation.created",
    saleId: sale.id,
    relationshipId: relationship.id,
    actorId,
    newState: obligation.state,
    data: { ...auditFigures, obligationId: obligation.id, protected: protectedSale, shareReason },
  });
  assertObligationConsistent(db, obligation);
  return obligation;
}

// Record views. Each view matches the contract field names so the
// app and the ledger always speak the same language.

export function merchantView(row: MerchantRow) {
  return {
    id: row.id,
    name: row.name,
    ownerName: row.owner_name ?? null,
    accountRole: row.account_role === "supplier" || row.account_role === "shop" ? row.account_role : null,
    supplies: row.supplies ?? null,
    shopLocation: row.shop_location ?? null,
    email: row.email,
    createdAt: row.created_at,
  };
}

export function tillView(row: TillRow) {
  return { id: row.id, merchantId: row.merchant_id, label: row.label, createdAt: row.created_at };
}

// Trust and credit history, read only from stored rows. A cash
// sale Rovlo never touches cannot be seen, so the warning is a
// check-in from the last recorded sale, never proof of bypass.
export function trustView(db: Db, row: RelationshipRow) {
  const trust = getRelationshipTrust(db, row.id);
  const sales = db
    .prepare("SELECT payment_method, paid_at FROM sales WHERE relationship_id = ? AND status = 'Paid'")
    .all(row.id) as unknown as Array<{ payment_method: string; paid_at: string | null }>;
  const cashObligations = db
    .prepare(
      `SELECT o.id, o.amount_base_units, o.state FROM obligations o
       JOIN sales s ON s.id = o.sale_id
       WHERE o.relationship_id = ? AND s.payment_method = 'cash'
       ORDER BY o.created_at, o.id`,
    )
    .all(row.id) as unknown as Array<{ id: string; amount_base_units: string; state: string }>;
  let cashDue = 0n;
  let cashPaid = 0n;
  let cashDueId: string | null = null;
  for (const item of cashObligations) {
    if (item.state === "Due" || item.state === "Pending" || item.state === "Disputed") {
      cashDue += BigInt(item.amount_base_units);
      if (cashDueId === null) cashDueId = item.id;
    } else if (item.state === "Settled") {
      cashPaid += BigInt(item.amount_base_units);
    }
  }
  const settled = db
    .prepare("SELECT COUNT(*) AS n FROM obligations WHERE relationship_id = ? AND state = 'Settled'")
    .get(row.id) as { n: number };
  const paidTimes = sales.map((sale) => sale.paid_at).filter((value): value is string => value !== null).sort();
  const lastRecordedSaleAt = paidTimes.length > 0 ? paidTimes[paidTimes.length - 1] : null;
  const warningDays = trust?.warning_days ?? 3;
  const anchor = lastRecordedSaleAt ?? row.created_at;
  const daysSince = Math.max(0, Math.floor((Date.now() - Date.parse(anchor)) / DAY_MS));
  const figures = balanceFigures(db, row.id);
  const termsAgreed = Boolean(trust?.supplier_agreed_at && trust?.retailer_agreed_at);
  const warning =
    row.status === "Active" && figures.advanceBalanceRemaining > 0n && daysSince >= warningDays;
  const state = trust?.advance_paused_at
    ? "advance_paused"
    : cashDue > 0n
      ? "cash_share_due"
      : warning
        ? "no_sales_warning"
        : termsAgreed
          ? "on_track"
          : "terms_pending";
  return {
    supplierAgreedAt: trust?.supplier_agreed_at ?? null,
    retailerAgreedAt: trust?.retailer_agreed_at ?? null,
    termsAgreed,
    warningDays,
    state,
    lastRecordedSaleAt,
    daysSinceRecordedSale: lastRecordedSaleAt ? daysSince : null,
    recordedSales: sales.length,
    fiberSales: sales.filter((sale) => sale.payment_method === "fiber").length,
    cashSales: sales.filter((sale) => sale.payment_method === "cash").length,
    settledShares: settled.n,
    repaidBaseUnits: figures.totalSettled.toString(),
    cashShareDueBaseUnits: cashDue.toString(),
    cashShareDueObligationId: cashDueId,
    cashSharePaidBaseUnits: cashPaid.toString(),
    advancePausedAt: trust?.advance_paused_at ?? null,
    advancePauseReason: trust?.advance_pause_reason ?? null,
    resumeRequestedAt: trust?.resume_requested_at ?? null,
  };
}

// A waiting terms proposal past its expiry reads expired from
// the first touch after the window closes. The record is marked
// then, so every later read agrees without a cleanup job. A
// proposal made before expiry existed carries no expiry and is
// never marked expired by this sweep.
export function expireTermsProposals(db: Db, relationshipId: string): void {
  db.prepare(
    "UPDATE terms_proposals SET status = 'expired' WHERE relationship_id = ? AND status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?",
  ).run(relationshipId, nowIso());
}

export function relationshipView(db: Db, row: RelationshipRow) {
  const lastSale = db
    .prepare("SELECT MAX(created_at) AS last_sale_at FROM sales WHERE relationship_id = ?")
    .get(row.id) as { last_sale_at: string | null };
  expireTermsProposals(db, row.id);
  const pendingTerms = db
    .prepare(
      "SELECT * FROM terms_proposals WHERE relationship_id = ? AND status = 'pending' ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .get(row.id) as TermsProposalRow | undefined;
  const latestTerms = db
    .prepare("SELECT * FROM terms_proposals WHERE relationship_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(row.id) as TermsProposalRow | undefined;
  const termsHistory = db
    .prepare("SELECT * FROM terms_proposals WHERE relationship_id = ? ORDER BY created_at ASC, id ASC")
    .all(row.id) as unknown as TermsProposalRow[];
  const supplier = db.prepare("SELECT name FROM merchants WHERE id = ?").get(row.supplier_id) as { name: string } | undefined;
  const retailer = db.prepare("SELECT name FROM merchants WHERE id = ?").get(row.retailer_id) as { name: string } | undefined;
  return {
    id: row.id,
    supplierId: row.supplier_id,
    retailerId: row.retailer_id,
    supplierName: supplier?.name ?? null,
    retailerName: retailer?.name ?? null,
    status: row.status,
    terms: parseTerms(row),
    supplierConfirmed: row.supplier_confirmed === 1,
    retailerConfirmed: row.retailer_confirmed === 1,
    termsVersion: row.terms_version,
    version: row.version,
    createdAt: row.created_at,
    balances: balances(db, row.id),
    lastSaleAt: lastSale.last_sale_at,
    pendingTermsProposal: pendingTerms ? proposalView(pendingTerms) : null,
    latestTermsProposal: latestTerms ? proposalView(latestTerms) : null,
    termsProposalHistory: termsHistory.map((proposal) => proposalView(proposal)),
    trust: trustView(db, row),
  };
}

export function proposalView(row: TermsProposalRow) {
  const view: Record<string, unknown> = {
    id: row.id,
    relationshipId: row.relationship_id,
    terms: parseProposalTerms(row),
    proposedBy: row.proposed_by,
    supplierConfirmed: row.supplier_confirmed === 1,
    retailerConfirmed: row.retailer_confirmed === 1,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at ?? null,
  };
  if (row.declined_by) view.declinedBy = row.declined_by;
  if (row.declined_at) view.declinedAt = row.declined_at;
  if (row.effective_at) view.effectiveAt = row.effective_at;
  if (row.previous_terms_json) {
    try {
      view.previousTerms = JSON.parse(row.previous_terms_json) as Terms;
    } catch {
      // A snapshot that does not read back is left off the view
      // rather than guessed.
    }
  }
  if (row.superseded_by_id) view.supersededById = row.superseded_by_id;
  return view;
}

export function advanceView(row: AdvanceRow) {
  const view: Record<string, unknown> = {
    id: row.id,
    relationshipId: row.relationship_id,
    description: row.description,
    amountBaseUnits: row.amount_base_units,
    asset: parseAsset(row.asset_json),
    status: row.status,
    dueAt: row.due_at,
    createdAt: row.created_at,
  };
  if (row.confirmed_at) view.confirmedAt = row.confirmed_at;
  if (row.dispute_reason) view.disputeReason = row.dispute_reason;
  return view;
}

// A proposal expires 7 days after creation. Expiry is a time
// comparison, so the rule holds without any cleanup job.
export function isProposalExpired(expiresAt: string, now: Date): boolean {
  return now.getTime() > Date.parse(expiresAt);
}

export function adjustmentProposalView(row: AdjustmentProposalRow) {
  const view: Record<string, unknown> = {
    id: row.id,
    obligationId: row.obligation_id,
    newAmountBaseUnits: row.new_amount_base_units,
    reason: row.reason,
    proposedBy: row.proposed_by,
    supplierConfirmed: row.supplier_confirmed === 1,
    retailerConfirmed: row.retailer_confirmed === 1,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
  if (row.new_obligation_id) view.newObligationId = row.new_obligation_id;
  if (row.effective_at) view.effectiveAt = row.effective_at;
  return view;
}

// Why a waiting share is waiting, derived from the record when
// no reason was stored on it: its due date is still ahead,
// settlement is switched off, or it is waiting and the next
// settlement run will check it. A row with no stored reason
// can still be held by the attempt cap, the wait after a
// failure, or a payment in flight, so the derived words
// never promise the next run will try it. A stored reason
// always wins over this. The caller names the settlement
// switch state, so an internal consistency read with no
// switch state derives nothing and a
// Pending row with no stored reason still reads as broken there.
export interface WaitingReasonOptions {
  settlementEnabled: boolean;
  nowMs?: number;
}

export function derivedWaitingReason(
  row: ObligationRow,
  options: WaitingReasonOptions,
): string | null {
  if (row.pending_reason) return row.pending_reason;
  if (row.state !== "Due" && row.state !== "Pending") return null;
  if (row.amount_base_units === "0") return null;
  const nowMs = options.nowMs ?? Date.now();
  const dueMs = Date.parse(row.due_at);
  if (Number.isFinite(dueMs) && dueMs > nowMs) {
    const dueDay = new Date(dueMs).toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    });
    return `Not due until ${dueDay}. It settles on its due date.`;
  }
  if (!options.settlementEnabled) {
    return "Settlement is switched off right now. This share settles when settlement is switched back on.";
  }
  return "Waiting for settlement. The next settlement run will check it.";
}

export function obligationView(
  row: ObligationRow,
  saleAmountBaseUnits?: string,
  waiting?: WaitingReasonOptions,
) {
  const view: Record<string, unknown> = {
    id: row.id,
    relationshipId: row.relationship_id,
    saleId: row.sale_id,
    amountBaseUnits: row.amount_base_units,
    asset: parseAsset(row.asset_json),
    state: row.state,
    dueAt: row.due_at,
    termsVersion: row.terms_version,
    version: row.version,
    createdAt: row.created_at,
  };
  if (row.share_reason) view.shareReason = row.share_reason;
  if (row.float_protection_base_units) view.floatProtectionBaseUnits = row.float_protection_base_units;
  if (row.supplier_share_bps !== null && row.supplier_share_bps !== undefined) {
    view.supplierShareBps = row.supplier_share_bps;
  }
  if (row.debt_before_base_units) view.debtBeforeBaseUnits = row.debt_before_base_units;
  if (row.debt_after_settlement_base_units) {
    view.debtAfterSettlementBaseUnits = row.debt_after_settlement_base_units;
  }
  if (saleAmountBaseUnits !== undefined) view.saleAmountBaseUnits = saleAmountBaseUnits;
  const pendingReason = waiting ? derivedWaitingReason(row, waiting) : row.pending_reason;
  if (pendingReason) view.pendingReason = pendingReason;
  if (row.settlement_payment_hash) view.settlementPaymentHash = row.settlement_payment_hash;
  if (row.settlement_proof_json) view.settlementProof = JSON.parse(row.settlement_proof_json) as SettlementProof;
  if (row.reversal_reason) view.reversalReason = row.reversal_reason;
  return view;
}

// List items omit the invoice string and the QR payload: a list
// row carries the record's state, and the parties read the
// invoice on the single-sale response.
// The list shape is built field by field from the contract
// list item, never derived from the single-sale view, so a
// field added to the single-sale response can never leak into
// list responses. The invoice string and the QR payload stay
// on the single-sale response only.
export function saleListView(db: Db, row: SaleRow) {
  const attempts = listAttempts(db, row.id).map((attempt) => {
    const view: Record<string, unknown> = {
      // A cash sale has no payment reference; the stored marker
      // never travels as one.
      paymentHash: attempt.payment_hash.startsWith("cash_") ? null : attempt.payment_hash,
      payerStatus: attempt.payer_status,
      invoiceStatus: attempt.invoice_status,
      createdAt: attempt.created_at,
    };
    if (attempt.fee_base_units !== null) view.feeBaseUnits = attempt.fee_base_units;
    if (attempt.error) view.error = plainSettlementReason(new Error(attempt.error));
    return view;
  });
  const view: Record<string, unknown> = {
    id: row.id,
    tillId: row.till_id,
    relationshipId: row.relationship_id,
    amountBaseUnits: row.amount_base_units,
    asset: parseAsset(row.asset_json),
    status: row.status,
    paymentMethod: row.payment_method,
    receiving: row.receiving,
    attempts,
    version: row.version,
    createdAt: row.created_at,
    qrPayload: null,
  };
  if (row.description) view.description = row.description;
  if (row.paid_at) view.paidAt = row.paid_at;
  return view;
}

export function saleView(db: Db, row: SaleRow, qrPayload: QrPayload | null) {
  const attempts = listAttempts(db, row.id).map((attempt) => {
    const view: Record<string, unknown> = {
      // A cash sale has no payment reference; the stored marker
      // never travels as one.
      paymentHash: attempt.payment_hash.startsWith("cash_") ? null : attempt.payment_hash,
      payerStatus: attempt.payer_status,
      invoiceStatus: attempt.invoice_status,
      createdAt: attempt.created_at,
    };
    if (attempt.fee_base_units !== null) view.feeBaseUnits = attempt.fee_base_units;
    if (attempt.error) view.error = plainSettlementReason(new Error(attempt.error));
    return view;
  });
  const view: Record<string, unknown> = {
    id: row.id,
    tillId: row.till_id,
    relationshipId: row.relationship_id,
    amountBaseUnits: row.amount_base_units,
    asset: parseAsset(row.asset_json),
    status: row.status,
    paymentMethod: row.payment_method,
    receiving: row.receiving,
    attempts,
    version: row.version,
    createdAt: row.created_at,
    qrPayload,
  };
  if (row.description) view.description = row.description;
  if (row.invoice) view.invoice = row.invoice;
  if (row.paid_at) view.paidAt = row.paid_at;
  return view;
}

// A key view never carries the secret or its hash. The secret
// appears once, in the creation response the handler builds.
export function apiKeyView(row: ApiKeyRow) {
  const view: Record<string, unknown> = {
    id: row.id,
    label: row.label,
    scopes: JSON.parse(row.scopes_json) as string[],
    createdAt: row.created_at,
  };
  if (row.last_used_at) view.lastUsedAt = row.last_used_at;
  if (row.revoked_at) view.revokedAt = row.revoked_at;
  return view;
}

export function webhookSubscriptionView(row: WebhookSubscriptionRow) {
  const view: Record<string, unknown> = {
    id: row.id,
    url: row.url,
    events: JSON.parse(row.events_json) as string[],
    createdAt: row.created_at,
  };
  if (row.disabled_at) view.disabledAt = row.disabled_at;
  return view;
}

export function auditEventView(row: AuditEventRow) {
  const view: Record<string, unknown> = {
    id: row.id,
    type: row.type,
    data: JSON.parse(row.data_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
  if (row.sale_id) view.saleId = row.sale_id;
  if (row.relationship_id) view.relationshipId = row.relationship_id;
  if (row.actor_id) view.actorId = row.actor_id;
  if (row.prior_state) view.priorState = row.prior_state;
  if (row.new_state) view.newState = row.new_state;
  return view;
}

// Internal consistency guards. A view that breaks the contract
// invariants signals a ledger bug, and the write rolls back instead
// of storing a broken record.
export function assertSaleConsistent(db: Db, row: SaleRow): void {
  const problems = validateSaleConsistency(saleView(db, row, null) as never);
  if (problems.length > 0) {
    throw new Error(`Sale consistency failed: ${problems.join(", ")}`);
  }
}

export function assertObligationConsistent(db: Db, row: ObligationRow): void {
  void db;
  const problems = validateObligationConsistency(obligationView(row) as never);
  if (problems.length > 0) {
    throw new Error(`Obligation consistency failed: ${problems.join(", ")}`);
  }
}

// Picks the obligation a receipt reports: the latest live obligation
// for the sale, or the adjusted original when no live one remains.
// Live means every state except Adjusted, so a Waived row counts as
// live and a protected sale reports its Waived record.
export function receiptObligation(db: Db, saleId: string): ObligationRow | undefined {
  const rows = db
    .prepare("SELECT * FROM obligations WHERE sale_id = ? ORDER BY created_at, id")
    .all(saleId) as unknown as ObligationRow[];
  const live = rows.filter((row) => row.state !== "Adjusted");
  return live.length > 0 ? live[live.length - 1] : rows[rows.length - 1];
}

// The split snapshot for one recorded sale: why no share arose
// when none did, Funds to always keep and the share percent as
// they stood at the sale, and the debt before the sale and after
// this share settles. New shares store all of it on the
// obligation row. A share recorded before the snapshot was
// stored reads its own obligation.created audit record, which
// carries the sale amount, Funds to always keep, the share
// percent, and the advance cap as they stood then; the reason is
// derived from those stored figures alone with the same
// calculation that recorded it. Debt figures the stored record
// does not prove are left off, never reconstructed from a later
// balance.
export interface ReceiptSplitSnapshot {
  shareReason?: ShareReason;
  floatProtectionBaseUnits?: string;
  supplierShareBps?: number;
  debtBeforeBaseUnits?: string;
  debtAfterSettlementBaseUnits?: string;
}

export function receiptSplitSnapshot(
  db: Db,
  sale: SaleRow,
  obligation: ObligationRow,
): ReceiptSplitSnapshot {
  const snapshot: ReceiptSplitSnapshot = {};
  if (obligation.float_protection_base_units) {
    snapshot.floatProtectionBaseUnits = obligation.float_protection_base_units;
  }
  if (obligation.supplier_share_bps !== null && obligation.supplier_share_bps !== undefined) {
    snapshot.supplierShareBps = obligation.supplier_share_bps;
  }
  if (obligation.debt_before_base_units && obligation.debt_after_settlement_base_units) {
    snapshot.debtBeforeBaseUnits = obligation.debt_before_base_units;
    snapshot.debtAfterSettlementBaseUnits = obligation.debt_after_settlement_base_units;
  }
  if (obligation.amount_base_units === "0" && obligation.share_reason) {
    snapshot.shareReason = obligation.share_reason as ShareReason;
    return snapshot;
  }
  if (snapshot.floatProtectionBaseUnits !== undefined && obligation.amount_base_units !== "0") {
    return snapshot;
  }
  const event = db
    .prepare(
      "SELECT data_json FROM audit_events WHERE sale_id = ? AND type = 'obligation.created' ORDER BY created_at, id LIMIT 1",
    )
    .get(sale.id) as { data_json: string } | undefined;
  if (!event) return snapshot;
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(event.data_json) as Record<string, unknown>;
  } catch {
    return snapshot;
  }
  const baseUnits = (value: unknown): string | null =>
    typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value) ? value : null;
  const floatProtection = baseUnits(data.floatProtection);
  const saleAmount = baseUnits(data.saleAmount);
  const cap = baseUnits(data.cap);
  const shareBps =
    typeof data.shareBps === "number" && Number.isInteger(data.shareBps) ? data.shareBps : null;
  if (floatProtection !== null && snapshot.floatProtectionBaseUnits === undefined) {
    snapshot.floatProtectionBaseUnits = floatProtection;
  }
  if (shareBps !== null && snapshot.supplierShareBps === undefined) {
    snapshot.supplierShareBps = shareBps;
  }
  const debtBefore = baseUnits(data.debtBeforeBaseUnits);
  const debtAfter = baseUnits(data.debtAfterSettlementBaseUnits);
  if (
    debtBefore !== null &&
    debtAfter !== null &&
    snapshot.debtBeforeBaseUnits === undefined &&
    BigInt(debtBefore) - BigInt(debtAfter) === BigInt(obligation.amount_base_units)
  ) {
    snapshot.debtBeforeBaseUnits = debtBefore;
    snapshot.debtAfterSettlementBaseUnits = debtAfter;
  }
  if (
    obligation.amount_base_units === "0" &&
    snapshot.shareReason === undefined &&
    floatProtection !== null &&
    saleAmount !== null &&
    cap !== null &&
    shareBps !== null
  ) {
    const derived = computeSupplierShare({
      saleAmountBaseUnits: saleAmount,
      supplierShareBps: shareBps,
      floatProtectionBaseUnits: floatProtection,
      uncommittedAdvanceBaseUnits: cap,
      assetDecimals: parseAsset(sale.asset_json).decimals,
    });
    if (derived.amountBaseUnits === "0" && derived.shareReason) {
      snapshot.shareReason = derived.shareReason;
    }
  }
  return snapshot;
}

// Builds the contract receipt for a paid sale. A sale protected by
// the float rule carries a stored Waived obligation record of amount
// 0, so the receipt states plainly that nothing is owed for that
// sale. The payment method comes from the sale record: a cash
// sale has no payment reference, its fee is 0, and the receipt
// never claims a Fiber payment.
export function buildReceipt(
  db: Db,
  sale: SaleRow,
  chainHash: string,
  waiting?: WaitingReasonOptions,
): Receipt {
  const attempts = listAttempts(db, sale.id);
  const paidAttempt = [...attempts].reverse().find((attempt) => attempt.invoice_status === "Paid");
  const paymentHash =
    sale.payment_method === "cash" ? null : (sale.payment_hash ?? paidAttempt?.payment_hash ?? "");
  const feeBaseUnits = sale.payment_method === "cash" ? "0" : (paidAttempt?.fee_base_units ?? "0");
  const obligation = receiptObligation(db, sale.id);
  if (!obligation) {
    throw new Error(`Paid sale ${sale.id} has no obligation record.`);
  }
  const settlementProof = obligation.settlement_proof_json
    ? (JSON.parse(obligation.settlement_proof_json) as SettlementProof)
    : undefined;
  // The settlement fee and route come from the one settled
  // attempt whose payment hash matches the proof. A fee or route
  // from any other attempt, settled or not, never reaches the
  // receipt, and an attempt that recorded neither leaves both
  // fields absent.
  let settlementFeeBaseUnits: string | undefined;
  let settlementHops: SettlementHop[] | undefined;
  if (obligation.state === "Settled" && settlementProof) {
    const settledAttempt = listSettlementAttempts(db, obligation.id).find(
      (attempt) => attempt.status === "settled" && attempt.payment_hash === settlementProof.paymentHash,
    );
    if (settledAttempt) {
      if (settledAttempt.fee_base_units !== null && /^(0|[1-9][0-9]*)$/.test(settledAttempt.fee_base_units)) {
        settlementFeeBaseUnits = settledAttempt.fee_base_units;
      }
      const hops = parseSettlementRoute(settledAttempt.route_json);
      if (hops) {
        settlementHops =
          settlementFeeBaseUnits !== undefined
            ? withHopFees(hops, obligation.amount_base_units, settlementFeeBaseUnits)
            : hops;
      }
    }
  }
  // A share settled inside one large multi-part payment
  // carries that payment total fee and recorded part count,
  // labelled as the whole payment figures. The per-share
  // settlement fee stays absent for those shares, because the
  // total fee is not this share fee.
  let largeSettlement: Receipt["obligation"]["largeSettlement"];
  if (obligation.state === "Settled" && settlementProof) {
    const large = settledLargeSettlementForObligation(db, obligation.id);
    if (large && large.payment_hash === settlementProof.paymentHash) {
      const parts = parseLargeSettlementParts(large.parts_json, large.amount_base_units);
      largeSettlement = {
        id: large.id,
        totalAmountBaseUnits: large.amount_base_units,
        ...(large.fee_base_units !== null && /^(0|[1-9][0-9]*)$/.test(large.fee_base_units)
          ? { totalFeeBaseUnits: large.fee_base_units }
          : {}),
        ...(parts ? { partCount: parts.length } : {}),
        supplierConfirmed: true,
      };
    }
  }
  const splitSnapshot = receiptSplitSnapshot(db, sale, obligation);
  const receiptObligationView = {
    id: obligation.id,
    amountBaseUnits: obligation.amount_base_units,
    state: obligation.state as ObligationStatus,
    ...splitSnapshot,
    ...(obligation.settlement_payment_hash
      ? { settlementPaymentHash: obligation.settlement_payment_hash }
      : {}),
    ...(settlementProof ? { settlementProof } : {}),
    ...(settlementFeeBaseUnits !== undefined ? { settlementFeeBaseUnits } : {}),
    ...(settlementHops ? { settlementHops } : {}),
    ...(largeSettlement ? { largeSettlement } : {}),
    ...(() => {
      const pendingReason = waiting
        ? derivedWaitingReason(obligation, waiting)
        : obligation.pending_reason;
      return pendingReason ? { pendingReason } : {};
    })(),
    ...(obligation.reversal_reason ? { reversalReason: obligation.reversal_reason } : {}),
  };
  return {
    saleId: sale.id,
    tillId: sale.till_id,
    relationshipId: sale.relationship_id,
    chainHash,
    amountBaseUnits: sale.amount_base_units,
    asset: parseAsset(sale.asset_json),
    paymentMethod: sale.payment_method === "cash" ? "cash" : "fiber",
    paymentHash,
    invoiceStatus: "Paid",
    feeBaseUnits,
    obligation: receiptObligationView,
    createdAt: sale.created_at,
    paidAt: sale.paid_at ?? sale.created_at,
  };
}

// Reads recorded part routes off a large settlement row. The
// stored parts are re-checked field by field and must add up
// to the payment amount exactly; a row that does not parse
// cleanly carries no parts, exactly like a payment whose part
// routes were never reported.
export function parseLargeSettlementParts(
  partsJson: string | null,
  amountBaseUnits: string,
): LargeSettlementPart[] | null {
  if (!partsJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(partsJson);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const parts: LargeSettlementPart[] = [];
  let total = 0n;
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const part = entry as Record<string, unknown>;
    if (
      typeof part.amountBaseUnits !== "string" ||
      !/^(0|[1-9][0-9]*)$/.test(part.amountBaseUnits) ||
      BigInt(part.amountBaseUnits) === 0n
    ) {
      return null;
    }
    const hops = parseSettlementRoute(JSON.stringify(part.hops ?? null));
    if (!hops) return null;
    if (hops[hops.length - 1].amountReceivedBaseUnits !== part.amountBaseUnits) return null;
    total += BigInt(part.amountBaseUnits);
    parts.push({ amountBaseUnits: part.amountBaseUnits, hops });
  }
  if (!/^(0|[1-9][0-9]*)$/.test(amountBaseUnits) || total !== BigInt(amountBaseUnits)) return null;
  return parts;
}

export function largeSettlementState(row: LargeSettlementRow): Exclude<LargeSettlementState, "ready"> {
  if (row.status === "settled") return "settled";
  if (row.status === "failed") return "failed";
  if (row.status === "cancelled") return "cancelled";
  // Sending with a recorded payer error means some part has
  // failed and the node is retrying the rest. Nothing has
  // settled: the supplier side confirms only the full amount.
  return row.error ? "partial" : "sending";
}

export function largeSettlementRecordView(db: Db, row: LargeSettlementRow): LargeSettlementRecord {
  const parts = parseLargeSettlementParts(row.parts_json, row.amount_base_units);
  return {
    id: row.id,
    relationshipId: row.relationship_id,
    state: largeSettlementState(row),
    amountBaseUnits: row.amount_base_units,
    asset: parseAsset(row.asset_json),
    obligationIds: listLargeSettlementItems(db, row.id).map((item) => item.obligation_id),
    paymentHash: row.payment_hash,
    maxParts: row.max_parts,
    ...(parts ? { parts } : {}),
    ...(row.status === "settled" &&
    row.fee_base_units !== null &&
    /^(0|[1-9][0-9]*)$/.test(row.fee_base_units)
      ? { totalFeeBaseUnits: row.fee_base_units }
      : {}),
    supplierConfirmed: row.status === "settled",
    ...(row.error ? { error: plainSettlementReason(new Error(row.error)) } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.settled_at ? { settledAt: row.settled_at } : {}),
  };
}

// The supplier shares one large settlement would pay now:
// every Due or Pending share not under dispute, grouped by
// asset, largest group first. Disputed shares stay out until
// both sides agree, and a share already inside a sending
// large settlement stays locked to that payment.
export function largeSettlementCandidates(
  db: Db,
  relationshipId: string,
): { obligations: ObligationRow[]; amountBaseUnits: string; asset: Asset | null } {
  const rows = db
    .prepare(
      `SELECT * FROM obligations
       WHERE relationship_id = ? AND state IN ('Due', 'Pending') AND amount_base_units != '0' AND due_at <= ?
       ORDER BY created_at, id`,
    )
    .all(relationshipId, nowIso()) as unknown as ObligationRow[];
  const groups = new Map<string, ObligationRow[]>();
  for (const row of rows) {
    const group = groups.get(row.asset_json) ?? [];
    group.push(row);
    groups.set(row.asset_json, group);
  }
  let best: ObligationRow[] = [];
  let bestTotal = 0n;
  for (const group of groups.values()) {
    const total = group.reduce((sum, row) => sum + BigInt(row.amount_base_units), 0n);
    if (total > bestTotal) {
      best = group;
      bestTotal = total;
    }
  }
  return {
    obligations: best,
    amountBaseUnits: bestTotal.toString(10),
    asset: best.length > 0 ? parseAsset(best[0].asset_json) : null,
  };
}

export function relationshipAsset(db: Db, relationshipId: string): Asset {
  const advance = db
    .prepare("SELECT asset_json FROM advances WHERE relationship_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(relationshipId) as { asset_json: string } | undefined;
  if (advance) return parseAsset(advance.asset_json);
  const sale = db
    .prepare("SELECT asset_json FROM sales WHERE relationship_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(relationshipId) as { asset_json: string } | undefined;
  if (sale) return parseAsset(sale.asset_json);
  // A relationship with no advance or sale yet settles in RVD,
  // and RVD means its type script: the same code and decimals
  // with no script is native CKB on the node, a different asset
  // wearing the RVD name. The fallback carries the script so no
  // payment path can send native CKB labelled as RVD.
  return { code: "RVD", decimals: 8, udtTypeScript: RVD_TYPE_SCRIPT };
}

// The large settlement screen read. State comes from the
// latest large settlement record and what is owed now: a
// sending payment leads, then a failed or cancelled payment
// with the same amount still owed, then ready while shares
// are owed, then the settled payment once nothing is owed.
export function largeSettlementView(
  db: Db,
  relationship: RelationshipRow,
  maxParts: number,
): LargeSettlementView {
  const figures = balanceFigures(db, relationship.id);
  const candidates = largeSettlementCandidates(db, relationship.id);
  const latest = latestLargeSettlement(db, relationship.id);
  const record = latest ? largeSettlementRecordView(db, latest) : null;
  const owedNow = BigInt(candidates.amountBaseUnits);
  let state: LargeSettlementState = "ready";
  let amount = owedNow;
  let obligationCount = candidates.obligations.length;
  let asset = candidates.asset ?? relationshipAsset(db, relationship.id);
  if (record && (record.state === "sending" || record.state === "partial")) {
    state = record.state;
    amount = BigInt(record.amountBaseUnits);
    obligationCount = record.obligationIds.length;
    asset = record.asset;
  } else if (
    record &&
    (record.state === "failed" || record.state === "cancelled") &&
    owedNow > 0n &&
    BigInt(record.amountBaseUnits) === owedNow
  ) {
    state = record.state;
    amount = owedNow;
    asset = record.asset;
  } else if (owedNow > 0n) {
    state = "ready";
  } else if (record && record.state === "settled") {
    state = "settled";
    amount = BigInt(record.amountBaseUnits);
    obligationCount = record.obligationIds.length;
    asset = record.asset;
  } else if (record && (record.state === "failed" || record.state === "cancelled")) {
    state = record.state;
    amount = BigInt(record.amountBaseUnits);
    obligationCount = record.obligationIds.length;
    asset = record.asset;
  }
  const stillOwedAfter =
    figures.advanceBalanceRemaining > amount && state !== "settled"
      ? figures.advanceBalanceRemaining - amount
      : state === "settled"
        ? figures.advanceBalanceRemaining
        : 0n;
  return {
    relationshipId: relationship.id,
    state,
    amountBaseUnits: amount.toString(10),
    asset,
    obligationCount,
    advanceTotalBaseUnits: figures.totalAdvancesConfirmed.toString(10),
    alreadyRepaidBaseUnits: figures.totalSettled.toString(10),
    stillOwedAfterBaseUnits: (stillOwedAfter < 0n ? 0n : stillOwedAfter).toString(10),
    maxParts: record && state !== "ready" ? record.maxParts : maxParts,
    supplierName:
      (db.prepare("SELECT name FROM merchants WHERE id = ?").get(relationship.supplier_id) as
        | { name: string }
        | undefined)?.name ?? undefined,
    settlement: state === "ready" && record?.state === "settled" ? null : record,
  };
}

// The keysend screen read. State comes from the latest payout
// record: sending while the payer node has not settled the
// outcome, then sent or failed. With no live record the form
// leads. Recipient confirmation is always false, because
// keysend has none; the evidence is the hash and the balance
// change recorded around the send.
export function keysendRecordView(row: KeysendRow): KeysendRecord {
  const state = row.status === "sent" ? "sent" : row.status === "failed" ? "failed" : "sending";
  return {
    id: row.id,
    relationshipId: row.relationship_id,
    state,
    targetPubkey: row.target_pubkey,
    amountBaseUnits: row.amount_base_units,
    asset: parseAsset(row.asset_json),
    paymentHash: row.payment_hash,
    ...(state === "sent" && row.fee_base_units !== null && /^(0|[1-9][0-9]*)$/.test(row.fee_base_units)
      ? { feeBaseUnits: row.fee_base_units }
      : {}),
    ...(row.balance_before_base_units !== null
      ? { balanceBeforeBaseUnits: row.balance_before_base_units }
      : {}),
    ...(row.balance_after_base_units !== null
      ? { balanceAfterBaseUnits: row.balance_after_base_units }
      : {}),
    recipientConfirmed: false,
    ...(row.error ? { error: plainSettlementReason(new Error(row.error)) } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.sent_at ? { sentAt: row.sent_at } : {}),
  };
}

export function keysendView(
  db: Db,
  relationship: RelationshipRow,
  maxAmountBaseUnits: string,
  supplierNodePubkey?: string,
): KeysendView {
  const latest = latestKeysend(db, relationship.id);
  const record = latest ? keysendRecordView(latest) : null;
  return {
    relationshipId: relationship.id,
    state: record ? record.state : "form",
    asset: record ? record.asset : relationshipAsset(db, relationship.id),
    maxAmountBaseUnits,
    supplierName:
      (db.prepare("SELECT name FROM merchants WHERE id = ?").get(relationship.supplier_id) as
        | { name: string }
        | undefined)?.name ?? undefined,
    ...(supplierNodePubkey && /^(02|03)[0-9a-f]{64}$/.test(supplierNodePubkey)
      ? { supplierNodePubkey }
      : {}),
    payout: record,
  };
}

// The hold invoice screen read. State comes from the latest
// hold record; with no live record the terms lead. The
// operator trust is stated in every record: Rovlo holds the
// release key, so this is not trustless escrow. The release
// preimage never appears here.
export function holdRecordView(row: HoldRow): HoldRecord {
  const state =
    row.status === "released" ? "released"
    : row.status === "cancelled" ? "cancelled"
    : row.status === "expired" ? "expired"
    : row.status === "dispute" ? "dispute"
    : row.status === "releasing" ? "releasing"
    : row.status === "held" || row.status === "cancelling" ? "held"
    : "funding";
  const whole = BigInt(row.amount_base_units) / 10n ** BigInt(parseAsset(row.asset_json).decimals);
  return {
    id: row.id,
    relationshipId: row.relationship_id,
    state,
    reference: `HOLD-${whole.toString()}-${row.id.replace(/^hold_/, "").slice(0, 4).toUpperCase()}`,
    amountBaseUnits: row.amount_base_units,
    asset: parseAsset(row.asset_json),
    windowHours: row.window_hours,
    paymentHash: row.payment_hash,
    operatorTrusted: true,
    releaseKeyHolder: "Rovlo",
    expiresAt: row.expires_at,
    ...(row.funded_at ? { fundedAt: row.funded_at } : {}),
    ...(row.released_at ? { releasedAt: row.released_at } : {}),
    ...(row.advance_id ? { advanceId: row.advance_id } : {}),
    ...(row.dispute_reason ? { disputeReason: row.dispute_reason } : {}),
    ...(row.error ? { error: plainSettlementReason(new Error(row.error)) } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function holdView(
  db: Db,
  relationship: RelationshipRow,
  maxAmountBaseUnits: string,
  defaultWindowHours: number,
): HoldView {
  const latest = latestHold(db, relationship.id);
  const record = latest ? holdRecordView(latest) : null;
  const name = (id: string) =>
    (db.prepare("SELECT name FROM merchants WHERE id = ?").get(id) as { name: string } | undefined)
      ?.name ?? undefined;
  let supplierShareBps: number | undefined;
  try {
    supplierShareBps = parseTerms(relationship).supplierShareBps;
  } catch {
    supplierShareBps = undefined;
  }
  return {
    relationshipId: relationship.id,
    state: record ? record.state : "terms",
    asset: record ? record.asset : relationshipAsset(db, relationship.id),
    maxAmountBaseUnits,
    defaultWindowHours,
    supplierName: name(relationship.supplier_id),
    retailerName: name(relationship.retailer_id),
    ...(supplierShareBps !== undefined ? { supplierShareBps } : {}),
    hold: record,
  };
}
