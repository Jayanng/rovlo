// Customer pay links: one shop sale shared as a link.
//
// A link binds one sale to one backend invoice for 60 minutes.
// Only the token hash is stored. The customer view carries the
// shop, the till, the amount, and the state, and nothing from
// behind the counter: no supplier, no split, no debt, and no
// relationship record. The shop reads a narrower state on its
// own sale record, waiting or opened or closed, so who holds
// the link and whether a payment is checking stay the
// customer's business.
//
// Paid is derived, never asserted here: the bound invoice
// attempt reading Paid, or the sale itself reading Paid, is
// the only path to a paid link. A payment reported by the
// customer page marks the link checking and triggers a
// recipient-side read; it never marks anything paid.

import { randomBytes } from "node:crypto";
import {
  CUSTOMER_CLAIM_CKB_BASE_UNITS,
  CUSTOMER_CLAIM_RVD_BASE_UNITS,
  CUSTOMER_FRESH_WALLET_MAX_CLEAR_BASE_UNITS,
  PAY_LINK_CHECKING_SECONDS,
  payLinkFeeCapBaseUnits,
  PAY_LINK_RESERVATION_SECONDS,
  PAY_LINK_TTL_SECONDS,
  type Asset,
  type PayLinkReconcileOutcome,
  type PayLinkStatus,
  type PayLinkView,
  type QrPayload,
  type SalePayLink,
  type SalePayLinkStatus,
} from "rovlo-contract";
import { sha256Hex } from "./auth.js";
import {
  appendAudit,
  getMerchant,
  getPayLinkBySale,
  getTill,
  listAttempts,
  newId,
  nowIso,
  type Db,
  type PayLinkRow,
  type SaleRow,
} from "./db.js";
import { parseAsset, saleListView, saleView } from "./ledger.js";
import { RVD_TYPE_SCRIPT } from "./liquidity.js";

export const PAY_LINK_TOKEN_PREFIX = "rvp_";

// A fresh link token: the prefix plus 32 random bytes in
// base64url, well past 128 bits. The token is shown once to
// the retailer who minted it and only its hash is stored.
export function createPayLinkToken(): string {
  return `${PAY_LINK_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function payLinkTokenHash(token: string): string {
  return sha256Hex(token);
}

export function attemptHash(attemptId: string): string {
  return sha256Hex(attemptId);
}

// A pay link sale is a Fiber sale in RVD received on the
// backend invoice. The customer channel and claim are RVD, so
// a link in any other asset could not be paid the way the page
// offers, and the service refuses it plainly instead.
export function isPayLinkAsset(asset: Asset): boolean {
  return (
    asset.code === "RVD" &&
    asset.decimals === 8 &&
    asset.udtTypeScript !== undefined &&
    asset.udtTypeScript.codeHash.toLowerCase() === RVD_TYPE_SCRIPT.codeHash &&
    asset.udtTypeScript.hashType === RVD_TYPE_SCRIPT.hashType &&
    asset.udtTypeScript.args.toLowerCase() === RVD_TYPE_SCRIPT.args
  );
}

export interface PayLinkState {
  status: PayLinkStatus;
  paidAt: string | null;
  proofHash: string | null;
  reservationExpiresAt: string | null;
  // True while one payer holds the link or a reported payment
  // is checking inside its window. A held link cannot be
  // rotated, cancelled under the payer, or reissued.
  held: boolean;
  heldUntil: string | null;
}

// Derives the customer state from the link row, the sale, and
// the bound invoice attempt. The order matters: a bound
// invoice that read Paid is paid whatever the sale record
// says, because the customer money landed; a sale paid another
// way is paid with that payment as proof; then cancelled and
// expired close the link; then a live checking or reservation
// lease holds it; then opened, then waiting.
export function payLinkState(db: Db, link: PayLinkRow, sale: SaleRow, nowMs: number = Date.now()): PayLinkState {
  const boundAttempt = listAttempts(db, sale.id).find(
    (attempt) => attempt.payment_hash.toLowerCase() === link.invoice_payment_hash.toLowerCase(),
  );
  const checkingLive =
    link.checking_expires_at !== null && Date.parse(link.checking_expires_at) > nowMs;
  const reservationLive =
    link.reservation_expires_at !== null && Date.parse(link.reservation_expires_at) > nowMs;
  if (boundAttempt?.invoice_status === "Paid") {
    return {
      status: "paid",
      paidAt: link.paid_at ?? sale.paid_at ?? boundAttempt.created_at,
      proofHash: link.invoice_payment_hash.toLowerCase(),
      reservationExpiresAt: null,
      held: false,
      heldUntil: null,
    };
  }
  if (sale.status === "Paid" || sale.status === "Refunded") {
    return {
      status: "paid",
      paidAt: sale.paid_at,
      proofHash: sale.payment_hash ? sale.payment_hash.toLowerCase() : null,
      reservationExpiresAt: null,
      held: false,
      heldUntil: null,
    };
  }
  if (sale.status === "Cancelled") {
    return { status: "cancelled", paidAt: null, proofHash: null, reservationExpiresAt: null, held: false, heldUntil: null };
  }
  if (checkingLive) {
    return {
      status: "checking",
      paidAt: null,
      proofHash: null,
      reservationExpiresAt: link.checking_expires_at,
      held: true,
      heldUntil: link.checking_expires_at,
    };
  }
  const invoiceClosed =
    boundAttempt?.invoice_status === "Expired" || boundAttempt?.invoice_status === "Cancelled";
  if (sale.status === "Expired" || invoiceClosed || Date.parse(link.expires_at) <= nowMs) {
    return { status: "expired", paidAt: null, proofHash: null, reservationExpiresAt: null, held: false, heldUntil: null };
  }
  if (sale.status !== "AwaitingPayment" || sale.receiving !== "backend" || !sale.invoice || !sale.payment_hash) {
    return { status: "cancelled", paidAt: null, proofHash: null, reservationExpiresAt: null, held: false, heldUntil: null };
  }
  if (sale.payment_hash.toLowerCase() !== link.invoice_payment_hash.toLowerCase()) {
    // The sale invoice moved on without this link, through a
    // reissue the link did not rotate with. The bound invoice
    // is superseded, so the link closes instead of offering a
    // second payable invoice for the same sale.
    return { status: "expired", paidAt: null, proofHash: null, reservationExpiresAt: null, held: false, heldUntil: null };
  }
  if (reservationLive) {
    return {
      status: "reserved",
      paidAt: null,
      proofHash: null,
      reservationExpiresAt: link.reservation_expires_at,
      held: true,
      heldUntil: link.reservation_expires_at,
    };
  }
  return {
    status: link.opened_at ? "opened" : "waiting",
    paidAt: null,
    proofHash: null,
    reservationExpiresAt: null,
    held: false,
    heldUntil: null,
  };
}

// The narrow shop state: reserved and checking read as opened,
// because the shop learns that the customer opened the link
// and nothing about the payer or the payment in flight.
export function salePayLinkStatus(status: PayLinkStatus): SalePayLinkStatus {
  if (status === "reserved" || status === "checking") return "opened";
  return status;
}

// The pay link summary on the retailer sale record. The token
// rides only when the caller minted it in this answer.
export function salePayLinkView(
  db: Db,
  sale: SaleRow,
  token?: string,
): SalePayLink | null {
  const link = getPayLinkBySale(db, sale.id);
  if (!link) return null;
  const state = payLinkState(db, link, sale);
  const view: SalePayLink = {
    status: salePayLinkStatus(state.status),
    openedAt: link.opened_at,
    expiresAt: link.expires_at,
    paidAt: state.paidAt,
  };
  if (token !== undefined) view.token = token;
  return view;
}

// The retailer sale answer: the sale record with its pay link
// summary. Supplier and trial answers use the plain sale view
// and carry no link state.
export function retailerSaleView(
  db: Db,
  sale: SaleRow,
  qrPayload: QrPayload | null,
  token?: string,
): Record<string, unknown> {
  const view = saleView(db, sale, qrPayload);
  view.payLink = salePayLinkView(db, sale, token);
  return view;
}

export function retailerSaleListView(db: Db, sale: SaleRow): Record<string, unknown> {
  const view = saleListView(db, sale);
  view.payLink = salePayLinkView(db, sale);
  return view;
}

// The customer view. The invoice appears while the link waits
// or stands opened with no payer holding it, and in the
// reserve answer to the holder, which passes includeInvoice.
// A plain read while reserved or checking carries no invoice,
// so opening the link a second time cannot start a second
// payment beside the first.
export function customerPayLinkView(
  db: Db,
  link: PayLinkRow,
  sale: SaleRow,
  options: { includeInvoice?: boolean; reconcileOutcome?: PayLinkReconcileOutcome | null } = {},
): PayLinkView {
  const state = payLinkState(db, link, sale);
  const till = getTill(db, sale.till_id);
  const merchant = till ? getMerchant(db, till.merchant_id) : undefined;
  const payable =
    (state.status === "waiting" || state.status === "opened") ||
    (state.status === "reserved" && options.includeInvoice === true);
  return {
    shopName: merchant?.name ?? "",
    tillLabel: till?.label ?? "",
    description: sale.description,
    amountBaseUnits: sale.amount_base_units,
    asset: parseAsset(sale.asset_json),
    status: state.status,
    opened: link.opened_at !== null,
    openedAt: link.opened_at,
    expiresAt: link.expires_at,
    paidAt: state.paidAt,
    proofHash: state.proofHash,
    invoice: payable ? sale.invoice : null,
    paymentHash: payable ? link.invoice_payment_hash.toLowerCase() : null,
    paymentFeeCapBaseUnits: payLinkFeeCapBaseUnits(sale.amount_base_units),
    feeCover: { bearer: "rovlo", capBaseUnits: payLinkFeeCapBaseUnits(sale.amount_base_units) },
    reservationExpiresAt: state.reservationExpiresAt,
    reconcileOutcome: options.reconcileOutcome ?? null,
    trialClaim: {
      amountRvdBaseUnits: CUSTOMER_CLAIM_RVD_BASE_UNITS,
      amountCkbBaseUnits: CUSTOMER_CLAIM_CKB_BASE_UNITS,
      freshWalletMaxClearBaseUnits: CUSTOMER_FRESH_WALLET_MAX_CLEAR_BASE_UNITS,
    },
  };
}

// Mints or rotates the link on a sale inside the caller's
// transaction. The bound invoice is the sale invoice named
// here, the window ends at expiresAt, and opened, reservation,
// and checking state reset: a rotated link starts waiting
// again under its new token, and the old token stops working
// the moment this write lands.
export function mintPayLink(
  db: Db,
  input: {
    sale: SaleRow;
    invoicePaymentHash: string;
    expiresAt: string;
    actorId: string;
  },
): { link: PayLinkRow; token: string; rotated: boolean } {
  const token = createPayLinkToken();
  const now = nowIso();
  const existing = getPayLinkBySale(db, input.sale.id);
  if (existing) {
    db.prepare(
      `UPDATE pay_links SET token_hash = ?, invoice_payment_hash = ?, opened_at = NULL,
         reservation_attempt_hash = NULL, reservation_expires_at = NULL,
         checking_attempt_hash = NULL, checking_at = NULL, checking_expires_at = NULL,
         payer_customer_wallet_id = NULL, payer_tenant_id = NULL, payer_channel_id = NULL,
         paid_at = NULL, last_reconciled_at = NULL, expires_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(payLinkTokenHash(token), input.invoicePaymentHash.toLowerCase(), input.expiresAt, now, existing.id);
    appendAudit(db, {
      type: "sale.pay_link_rotated",
      saleId: input.sale.id,
      relationshipId: input.sale.relationship_id,
      actorId: input.actorId,
      data: { paymentHash: input.invoicePaymentHash.toLowerCase(), expiresAt: input.expiresAt },
    });
    return { link: getPayLinkBySale(db, input.sale.id) as PayLinkRow, token, rotated: true };
  }
  const link: PayLinkRow = {
    id: newId("plink_"),
    sale_id: input.sale.id,
    token_hash: payLinkTokenHash(token),
    invoice_payment_hash: input.invoicePaymentHash.toLowerCase(),
    opened_at: null,
    reservation_attempt_hash: null,
    reservation_expires_at: null,
    checking_attempt_hash: null,
    checking_at: null,
    checking_expires_at: null,
    payer_customer_wallet_id: null,
    payer_tenant_id: null,
    payer_channel_id: null,
    paid_at: null,
    last_reconciled_at: null,
    expires_at: input.expiresAt,
    created_at: now,
    updated_at: now,
  };
  db.prepare(
    `INSERT INTO pay_links (id, sale_id, token_hash, invoice_payment_hash, opened_at,
       reservation_attempt_hash, reservation_expires_at, checking_attempt_hash, checking_at,
       checking_expires_at, payer_customer_wallet_id, payer_tenant_id, payer_channel_id,
       paid_at, last_reconciled_at, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
  ).run(link.id, link.sale_id, link.token_hash, link.invoice_payment_hash, link.expires_at, link.created_at, link.updated_at);
  appendAudit(db, {
    type: "sale.pay_link_created",
    saleId: input.sale.id,
    relationshipId: input.sale.relationship_id,
    actorId: input.actorId,
    data: { paymentHash: link.invoice_payment_hash, expiresAt: link.expires_at },
  });
  return { link, token, rotated: false };
}

// The link window for a sale invoice issued now: exactly the
// 60-minute link window, matching the invoice expiry the node
// was given.
export function payLinkExpiryFromNow(nowMs: number = Date.now()): string {
  return new Date(nowMs + PAY_LINK_TTL_SECONDS * 1000).toISOString();
}

export function reservationExpiryFromNow(nowMs: number = Date.now()): string {
  return new Date(nowMs + PAY_LINK_RESERVATION_SECONDS * 1000).toISOString();
}

export function checkingExpiryFromNow(nowMs: number = Date.now()): string {
  return new Date(nowMs + PAY_LINK_CHECKING_SECONDS * 1000).toISOString();
}
