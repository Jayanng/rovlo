// Settlement reconciliation for Rovlo.
//
// The reconciler is the only writer of payment outcomes. It reads
// recipient-side invoice state from the nodes and turns those reads
// into ledger transitions: a sale becomes Paid only when the
// merchant invoice reads Paid, and an obligation becomes Settled
// only when the supplier invoice reads Paid. Payer-side success
// alone never settles anything.
//
// Every transition is idempotent on stored payment hashes, so a
// restart, a duplicate read, or a crash mid-payment converges on
// exactly one outcome. Open work is reloaded from the database on
// every tick, which makes restart recovery the normal path rather
// than a special case.

import { createHash, randomBytes } from "node:crypto";
import type { PayLinkReconcileOutcome } from "rovlo-contract";
import type { Config } from "./config.js";
import {
  appendAudit,
  getLargeSettlement,
  getObligation,
  getPayLinkBySale,
  getPaymentAttempt,
  getPaymentAttemptByHash,
  getRelationship,
  getSale,
  getSettlementAttempt,
  getHold,
  getKeysend,
  insertHold,
  insertKeysend,
  insertLargeSettlement,
  insertLargeSettlementItem,
  insertSettlementAttempt,
  latestHold,
  latestLargeSettlement,
  listInflightRefundAttempts,
  listLargeSettlementItems,
  listOpenHolds,
  listSendingKeysend,
  listSendingLargeSettlements,
  listInflightSettlementAttempts,
  listOpenFiberSales,
  listOrphanAttempts,
  listReservedSales,
  listRefundAttempts,
  listSettleableObligations,
  listSettlementAttempts,
  newId,
  nowIso,
  sendingLargeSettlementForObligation,
  updateHold,
  updateKeysend,
  updateLargeSettlement,
  updatePaymentAttempt,
  updateRefundAttempt,
  updateSettlementAttempt,
  withImmediateTransaction,
  type Db,
  type HoldRow,
  type KeysendRow,
  type LargeSettlementRow,
  type ObligationRow,
  type RelationshipRow,
  type PaymentAttemptRow,
  type RefundAttemptRow,
  type SaleRow,
  type SettlementAttemptRow,
} from "./db.js";
import type { FiberClient } from "./fiber.js";
import {
  createAdjustmentProposal,
  largeSettlementCandidates,
  parseAsset,
  markFiberSalePaid,
  markObligationPending,
  markSaleExpired,
  plainSettlementReason,
  receiptObligation,
  settleObligation,
  updateSaleRow,
} from "./ledger.js";
import type { SettlementProof } from "rovlo-contract";

const SYSTEM_ACTOR = "system";
const IN_FLIGHT_REASON = "Payment sent, waiting for the supplier side to confirm.";
const ATTENTION_REASON = "Settlement needs attention after repeated failures.";

export interface ReconcilerDeps {
  db: Db;
  merchant: FiberClient;
  supplier: FiberClient;
  hub: FiberClient;
  chainHash: () => Promise<string>;
  config: Config;
}

function backoffMs(attemptCount: number): number {
  return Math.min(30000, 1000 * 2 ** Math.max(0, attemptCount - 1));
}
function isRouteFailure(error: string | null): boolean {
  return /no path|no route|failed to build route|build payment route|route.*not found|insufficient.*liquidity|liquidity.*insufficient/i.test(error ?? "");
}
function isPaymentAbsent(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /payment (session )?not found/i.test(message);
}
function routeBackoffMs(attemptCount: number): number {
  return Math.min(3600000, 300000 * 2 ** Math.max(0, attemptCount - 1));
}

// The fee cap for one settlement payment, scaled to its
// amount: 0.5 percent, at least 0.01 RVD. The route fee runs
// near 0.1 percent of the amount, so the cap leaves five
// times the expected fee and a 30 RVD share is not starved
// by a cap sized for 10 RVD. A configured value is an
// absolute ceiling and can only lower the scaled cap; empty
// means scaled with no ceiling.
export function settlementMaxFeeForAmount(
  amountBaseUnits: string,
  configuredBaseUnits: string,
): string {
  let amount = 0n;
  try {
    amount = BigInt(amountBaseUnits);
  } catch {
    amount = 0n;
  }
  const scaled = (amount * 5n + 999n) / 1000n;
  const floor = 1000000n;
  let cap = scaled > floor ? scaled : floor;
  if (/^\d+$/.test(configuredBaseUnits.trim())) {
    const configured = BigInt(configuredBaseUnits.trim());
    if (configured < cap) cap = configured;
  }
  return cap.toString();
}

// Why one settlement attempt did not start, named so a manual
// retry can answer with the exact reason instead of a plain
// success that sent nothing.
export type SettlementDeclineReason =
  | "settlement_switched_off"
  | "settlement_not_due"
  | "settlement_not_waiting"
  | "settlement_large_inflight"
  | "settlement_inflight"
  | "settlement_attempt_cap"
  | "settlement_backoff";

export interface SettlementAttemptOutcome {
  submitted: boolean;
  declineReason?: SettlementDeclineReason;
  // When the wait after a failed attempt ends, on a backoff
  // decline only.
  retryAt?: string;
  attempts?: number;
  maxAttempts?: number;
}

// A manual retry that finds more attempts than it started
// with did start a payment, whoever submitted it: the tick
// inside the retry, or a concurrent run landing between the
// retry checks. That retry answers as started, never as a
// refusal saying nothing was sent.
export function settlementRetryStarted(
  attemptsBefore: number,
  attemptsNow: number,
): boolean {
  return attemptsNow > attemptsBefore;
}

export class Reconciler {
  private feeCoverDriver: (() => Promise<void>) | null = null;
  private lastFeeCoverDriverMs = 0;
  setFeeCoverDriver(driver: () => Promise<void>): void {
    this.feeCoverDriver = driver;
  }
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = true;

  constructor(private readonly deps: ReconcilerDeps) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const loop = async (): Promise<void> => {
      await this.tick().catch(() => undefined);
      if (this.stopped) return;
      this.timer = setTimeout(loop, this.deps.config.reconcileIntervalMs);
    };
    void loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      // Each step stands alone: one step failing is logged and
      // the rest still run, so a single broken read can never
      // starve settlement submission or refund reconciliation
      // behind it for tick after tick.
      const steps: Array<[string, () => Promise<void> | void]> = [
        ["reconcileSales", () => this.reconcileSales()],
        ["reconcileOrphanInvoices", () => this.reconcileOrphanInvoices()],
        ["reconcileReservedSales", () => this.reconcileReservedSales()],
        ["reconcileSettlements", () => this.reconcileSettlements()],
        ["reconcileLargeSettlements", () => this.reconcileLargeSettlements()],
        ["reconcileKeysend", () => this.reconcileKeysend()],
        ["reconcileHolds", () => this.reconcileHolds()],
        ["submitDueSettlements", () => this.submitDueSettlements()],
        ["reconcileRefunds", () => this.reconcileRefunds()],
        ["reconcileFeeCovers", async () => {
          // The driver reads hosted payment records and can
          // send from the hub. It runs at most every 15
          // seconds, first tick immediate, so the 500ms tick
          // never hammers it.
          if (!this.feeCoverDriver) return;
          const now = Date.now();
          if (now - this.lastFeeCoverDriverMs < 15000) return;
          this.lastFeeCoverDriverMs = now;
          await this.feeCoverDriver();
        }],
      ];
      for (const [name, step] of steps) {
        try {
          await step();
        } catch (error) {
          console.error(`reconciler step ${name} failed`, error);
        }
      }
    } finally {
      this.running = false;
    }
  }

  // Stamps the pay link paid time when its bound invoice reads
  // Paid on the receiving side, inside the caller's
  // transaction. The link state itself is derived; this stamp
  // only keeps the paid time exact for a payment that landed
  // after the sale closed.
  private stampPayLinkPaid(saleId: string, paymentHash: string): void {
    const link = getPayLinkBySale(this.deps.db, saleId);
    if (!link || link.invoice_payment_hash.toLowerCase() !== paymentHash.toLowerCase()) return;
    const now = nowIso();
    this.deps.db
      .prepare(
        `UPDATE pay_links SET paid_at = COALESCE(paid_at, ?),
           reservation_attempt_hash = NULL, reservation_expires_at = NULL,
           checking_attempt_hash = NULL, checking_expires_at = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, now, link.id);
  }

  // Reconciles one merchant invoice now, for a customer page
  // that just reported a payment or is reading its link state.
  // The same recipient-side rule as the tick: Paid is read
  // from the merchant node, a sale paid at the expiry boundary
  // restores then pays, and a bound invoice paid after the
  // sale was cancelled or superseded records on its attempt
  // and on the pay link, so the customer who paid reads Paid
  // even though the sale itself never settles from it. A node
  // read failure changes nothing and answers unknown, so no
  // caller can read a failed read as proof a payment did not
  // land. Only an invoice read open, expired, or cancelled
  // answers not-paid; any other read answers unknown.
  async reconcileSaleInvoice(
    saleId: string,
    paymentHash: string,
  ): Promise<PayLinkReconcileOutcome> {
    const listed = getSale(this.deps.db, saleId);
    if (!listed) return "unknown";
    let status: string;
    try {
      status = (await this.deps.merchant.getInvoice(paymentHash)).status;
    } catch {
      return "unknown";
    }
    const relationship = getRelationship(this.deps.db, listed.relationship_id);
    if (!relationship) return "unknown";
    const observedAt = nowIso();
    withImmediateTransaction(this.deps.db, () => {
      const current = getSale(this.deps.db, saleId) as SaleRow;
      const link = getPayLinkBySale(this.deps.db, saleId);
      const boundToLink =
        link !== undefined && link.invoice_payment_hash.toLowerCase() === paymentHash.toLowerCase();
      if (boundToLink) {
        this.deps.db
          .prepare("UPDATE pay_links SET last_reconciled_at = ?, updated_at = ? WHERE id = ?")
          .run(observedAt, observedAt, (link as NonNullable<typeof link>).id);
      }
      if (status === "Paid") {
        if (current.payment_hash?.toLowerCase() === paymentHash.toLowerCase()) {
          if (current.status === "Expired") {
            current.status = "AwaitingPayment";
            current.version += 1;
            updateSaleRow(this.deps.db, current);
            appendAudit(this.deps.db, {
              type: "sale.restored",
              saleId: current.id,
              relationshipId: relationship.id,
              actorId: SYSTEM_ACTOR,
              priorState: "Expired",
              newState: "AwaitingPayment",
              data: { paymentHash, reason: "The invoice read Paid after the sale had expired." },
            });
          }
          if (current.status === "AwaitingPayment") {
            markFiberSalePaid(this.deps.db, current, relationship, SYSTEM_ACTOR, observedAt);
          }
        }
        // The bound attempt converges to Paid in every case,
        // including a sale cancelled or superseded after the
        // customer paid: the funds landed, and the record says
        // so where the customer and the shop can read it.
        const attempt = getPaymentAttemptByHash(this.deps.db, paymentHash);
        if (attempt && attempt.sale_id === saleId && attempt.invoice_status !== "Paid") {
          attempt.payer_status = "Success";
          attempt.invoice_status = "Paid";
          attempt.error = null;
          updatePaymentAttempt(this.deps.db, attempt);
          if (current.status === "Cancelled" && relationship.status !== "Closed") {
            appendAudit(this.deps.db, {
              type: "sale.orphan_payment_received",
              saleId: current.id,
              relationshipId: relationship.id,
              actorId: SYSTEM_ACTOR,
              data: { paymentHash, amountBaseUnits: current.amount_base_units },
            });
          }
        }
        if (boundToLink) {
          this.deps.db
            .prepare(
              `UPDATE pay_links SET paid_at = COALESCE(paid_at, ?),
                 reservation_attempt_hash = NULL, reservation_expires_at = NULL,
                 checking_attempt_hash = NULL, checking_expires_at = NULL, updated_at = ?
               WHERE id = ?`,
            )
            .run(observedAt, observedAt, (link as NonNullable<typeof link>).id);
        }
        return;
      }
      if (status === "Expired" || status === "Cancelled") {
        if (
          current.payment_hash?.toLowerCase() === paymentHash.toLowerCase() &&
          current.status === "AwaitingPayment"
        ) {
          markSaleExpired(this.deps.db, current, relationship, SYSTEM_ACTOR);
        }
        const attempt = getPaymentAttemptByHash(this.deps.db, paymentHash);
        if (attempt && attempt.sale_id === saleId && attempt.invoice_status === "Open") {
          attempt.invoice_status = status;
          attempt.error = null;
          updatePaymentAttempt(this.deps.db, attempt);
        }
        if (boundToLink) {
          this.deps.db
            .prepare(
              `UPDATE pay_links SET reservation_attempt_hash = NULL, reservation_expires_at = NULL,
                 checking_attempt_hash = NULL, checking_expires_at = NULL, updated_at = ?
               WHERE id = ?`,
            )
            .run(observedAt, (link as NonNullable<typeof link>).id);
        }
      }
    });
    if (status === "Paid") return "paid";
    if (status === "Open" || status === "Expired" || status === "Cancelled") {
      return "not-paid";
    }
    return "unknown";
  }

  private async reconcileSales(): Promise<void> {
    for (const sale of listOpenFiberSales(this.deps.db)) {
      if (!sale.payment_hash) continue;
      let status: string;
      try {
        status = (await this.deps.merchant.getInvoice(sale.payment_hash)).status;
      } catch {
        continue;
      }
      const relationship = getRelationship(this.deps.db, sale.relationship_id);
      if (!relationship) continue;
      if (status === "Paid") {
        const observedAt = nowIso();
        withImmediateTransaction(this.deps.db, () => {
          const current = getSale(this.deps.db, sale.id) as SaleRow;
          // The node read belongs to the invoice this loop
          // listed. A reissue landing between the read and
          // this transaction supersedes that invoice, so its
          // status says nothing about the sale's current one.
          if (current.payment_hash !== sale.payment_hash) return;
          if (current.status === "Expired") {
            // A payment landed at the expiry boundary. The sale
            // returns to waiting and then takes the payment, so the
            // recorded path stays inside the contract transitions.
            current.status = "AwaitingPayment";
            current.version += 1;
            updateSaleRow(this.deps.db, current);
            appendAudit(this.deps.db, {
              type: "sale.restored",
              saleId: current.id,
              relationshipId: relationship.id,
              actorId: SYSTEM_ACTOR,
              priorState: "Expired",
              newState: "AwaitingPayment",
              data: { paymentHash: current.payment_hash, reason: "The invoice read Paid after the sale had expired." },
            });
          }
          if (current.status !== "AwaitingPayment") return;
          markFiberSalePaid(this.deps.db, current, relationship, SYSTEM_ACTOR, observedAt);
        });
      } else if (status === "Expired" || status === "Cancelled") {
        // Expiry rests on the node's own read. A local clock alone
        // never expires a sale, so a payment the node still accepts
        // can never be stranded by an early local expiry.
        withImmediateTransaction(this.deps.db, () => {
          const current = getSale(this.deps.db, sale.id) as SaleRow;
          // Same guard as the Paid branch: an Expired read
          // for a superseded invoice must never expire the
          // fresh invoice a reissue just attached.
          if (current.payment_hash !== sale.payment_hash) return;
          if (current.status !== "AwaitingPayment") return;
          markSaleExpired(this.deps.db, current, relationship, SYSTEM_ACTOR);
        });
      }
    }
  }

  // Invoices the node issued for sales that no longer own
  // them: a cancelled sale's invoice, a superseded invoice
  // after reissue, or an invoice whose sale write was refused
  // after issuance. Each is cancelled on the node so it stops
  // being payable, and the attempt record carries the outcome.
  // If one was paid before cancellation landed, the payment is
  // recorded on the attempt and the audit trail: the funds sit
  // at the merchant node, the sale itself is never settled by
  // a superseded invoice, and the retailer refunds the payer
  // from that visible record.
  // A reserved sale carries no invoice: creation writes the
  // row before the node call and cancels the reservation in
  // the request when the call or the attach fails. One still
  // waiting a minute later means that cancellation failed, so
  // the sale is cancelled here instead of blocking the
  // relationship forever. The audit event lands only while
  // the relationship is live.
  private reconcileReservedSales(): void {
    const cutoff = new Date(Date.now() - 60_000).toISOString();
    for (const reserved of listReservedSales(this.deps.db, cutoff)) {
      withImmediateTransaction(this.deps.db, () => {
        const fresh = getSale(this.deps.db, reserved.id) as SaleRow;
        if (fresh.status !== "AwaitingPayment" || fresh.invoice !== null || fresh.payment_method === "cash") return;
        fresh.status = "Cancelled";
        fresh.version += 1;
        updateSaleRow(this.deps.db, fresh);
        const rel = getRelationship(this.deps.db, fresh.relationship_id);
        if (rel && rel.status !== "Closed") {
          appendAudit(this.deps.db, {
            type: "sale.cancelled",
            saleId: fresh.id,
            relationshipId: fresh.relationship_id,
            actorId: SYSTEM_ACTOR,
            priorState: "AwaitingPayment",
            newState: "Cancelled",
            data: { reason: "The sale reservation was never completed." },
          });
        }
      });
    }
  }

  // An attempt is still orphaned while it reads Open and the
  // sale does not hold its hash as the live invoice of a
  // waiting sale. Writers re-check this on fresh rows inside
  // the transaction, because node reads yield the loop and a
  // payment can land meanwhile.
  private stillOrphaned(attemptId: string): { attempt: PaymentAttemptRow; sale: SaleRow } | null {
    const attempt = getPaymentAttempt(this.deps.db, attemptId);
    if (!attempt || attempt.invoice_status !== "Open") return null;
    const sale = getSale(this.deps.db, attempt.sale_id) as SaleRow;
    const liveInvoice =
      sale.payment_hash === attempt.payment_hash && (sale.status === "AwaitingPayment" || sale.status === "Expired");
    const settledUnderHash = sale.status === "Paid" && sale.payment_hash === attempt.payment_hash;
    if (liveInvoice || settledUnderHash) return null;
    return { attempt, sale };
  }

  private async reconcileOrphanInvoices(): Promise<void> {
    for (const listed of listOrphanAttempts(this.deps.db)) {
      let status: string;
      try {
        status = (await this.deps.merchant.getInvoice(listed.payment_hash)).status;
      } catch {
        continue;
      }
      if (status === "Paid") {
        withImmediateTransaction(this.deps.db, () => {
          const found = this.stillOrphaned(listed.id);
          if (!found) return;
          const { attempt, sale } = found;
          attempt.payer_status = "Success";
          attempt.invoice_status = "Paid";
          attempt.error = null;
          updatePaymentAttempt(this.deps.db, attempt);
          this.stampPayLinkPaid(sale.id, attempt.payment_hash);
          // The attempt record always converges; the audit
          // event lands only while the relationship is live,
          // so a closed relationship takes no further writes.
          const rel = getRelationship(this.deps.db, sale.relationship_id);
          if (rel && rel.status !== "Closed") {
            appendAudit(this.deps.db, {
              type: "sale.orphan_payment_received",
              saleId: sale.id,
              relationshipId: sale.relationship_id,
              actorId: SYSTEM_ACTOR,
              data: { paymentHash: attempt.payment_hash, amountBaseUnits: sale.amount_base_units },
            });
          }
        });
        continue;
      }
      if (status === "Cancelled" || status === "Expired") {
        withImmediateTransaction(this.deps.db, () => {
          const found = this.stillOrphaned(listed.id);
          if (!found) return;
          found.attempt.invoice_status = status;
          found.attempt.error = null;
          updatePaymentAttempt(this.deps.db, found.attempt);
        });
        continue;
      }
      try {
        await this.deps.merchant.cancelInvoice(listed.payment_hash);
      } catch {
        continue;
      }
      // A payment can land while the cancellation is in
      // flight. The node is read again before the attempt
      // converges, so a payment that settled in that window
      // is recorded as received, never written over as
      // cancelled.
      let after: string;
      try {
        after = (await this.deps.merchant.getInvoice(listed.payment_hash)).status;
      } catch {
        continue;
      }
      withImmediateTransaction(this.deps.db, () => {
        const found = this.stillOrphaned(listed.id);
        if (!found) return;
        if (after === "Paid") {
          found.attempt.payer_status = "Success";
          found.attempt.invoice_status = "Paid";
          found.attempt.error = null;
          updatePaymentAttempt(this.deps.db, found.attempt);
          this.stampPayLinkPaid(found.sale.id, found.attempt.payment_hash);
          const rel = getRelationship(this.deps.db, found.sale.relationship_id);
          if (rel && rel.status !== "Closed") {
            appendAudit(this.deps.db, {
              type: "sale.orphan_payment_received",
              saleId: found.sale.id,
              relationshipId: found.sale.relationship_id,
              actorId: SYSTEM_ACTOR,
              data: { paymentHash: found.attempt.payment_hash, amountBaseUnits: found.sale.amount_base_units },
            });
          }
          return;
        }
        if (after !== "Cancelled" && after !== "Expired") return;
        found.attempt.invoice_status = after;
        found.attempt.error = null;
        updatePaymentAttempt(this.deps.db, found.attempt);
      });
    }
  }

  private async reconcileSettlements(): Promise<void> {
    for (const attempt of listInflightSettlementAttempts(this.deps.db)) {
      if (!attempt.payment_hash) {
        // A reserved attempt with no payment hash never reached
        // dispatch: the hash is stored before any payment is
        // sent. One left behind by a crash would otherwise block
        // the obligation forever, so close it as failed after a
        // grace period that covers a live in-process dispatch.
        if (Date.now() - Date.parse(attempt.created_at) > 60_000) {
          withImmediateTransaction(this.deps.db, () => {
            // A dispatch that crossed the grace boundary
            // writes its hash on the fresh row; only a row
            // still inflight and hashless is closed here.
            const fresh = getSettlementAttempt(this.deps.db, attempt.id);
            if (!fresh || fresh.status !== "inflight" || fresh.payment_hash) return;
            fresh.status = "failed";
            fresh.error = "The settlement attempt did not reach payment dispatch.";
            fresh.updated_at = nowIso();
            updateSettlementAttempt(this.deps.db, fresh);
          });
        }
        continue;
      }
      const obligation = getObligation(this.deps.db, attempt.obligation_id);
      if (!obligation) continue;
      if (obligation.state === "Settled") {
        attempt.status = "settled";
        attempt.updated_at = nowIso();
        updateSettlementAttempt(this.deps.db, attempt);
        continue;
      }
      let invoiceStatus: string;
      try {
        invoiceStatus = (await this.deps.supplier.getInvoice(attempt.payment_hash)).status;
      } catch {
        continue;
      }
      if (invoiceStatus === "Paid") {
        await this.settleFromAttempt(obligation, attempt);
        continue;
      }
      let paymentStatus: string;
      let paymentError: string | undefined;
      try {
        const payment = await this.deps.merchant.getPayment(attempt.payment_hash);
        paymentStatus = payment.status;
        paymentError = payment.error;
      } catch (error) {
        if (!isPaymentAbsent(error)) continue;
        paymentStatus = "Absent";
      }
      const absentProven =
        paymentStatus === "Absent" &&
        Date.now() - Date.parse(attempt.updated_at) > 600_000;
      if ((invoiceStatus === "Expired" || invoiceStatus === "Cancelled") && (paymentStatus === "Failed" || absentProven)) {
        // The supplier invoice can no longer be paid and the payment
        // did not land, so this attempt is finished. A fresh attempt
        // issues a new invoice.
        withImmediateTransaction(this.deps.db, () => {
          attempt.status = "failed";
          attempt.error = "The settlement invoice expired before payment landed.";
          attempt.updated_at = nowIso();
          updateSettlementAttempt(this.deps.db, attempt);
          const current = getObligation(this.deps.db, obligation.id) as ObligationRow;
          if (current.state === "Due" || current.state === "Pending") {
            markObligationPending(this.deps.db, current, "The settlement invoice expired. A fresh attempt will be made.", SYSTEM_ACTOR, {
              paymentHash: attempt.payment_hash,
            });
          }
        });
        continue;
      }
      if (paymentStatus === "Failed") {
        const reason = plainSettlementReason(new Error(paymentError ?? "payment failed"));
        withImmediateTransaction(this.deps.db, () => {
          attempt.status = "failed";
          attempt.error = paymentError ?? "payment failed";
          attempt.updated_at = nowIso();
          updateSettlementAttempt(this.deps.db, attempt);
          const current = getObligation(this.deps.db, obligation.id) as ObligationRow;
          if (current.state === "Due" || current.state === "Pending") {
            markObligationPending(this.deps.db, current, reason, SYSTEM_ACTOR, {
              paymentHash: attempt.payment_hash,
            });
          }
        });
      }
    }
  }

  private async settleFromAttempt(obligation: ObligationRow, attempt: SettlementAttemptRow): Promise<void> {
    let chainHash: string;
    try {
      chainHash = await this.deps.chainHash();
    } catch {
      return;
    }
    if (!chainHash || !attempt.payment_hash) return;
    // The fee stays unknown until the payer reports one. A fee
    // read failure leaves the stored value as it stands, null
    // included: an unrecorded fee is never written down as zero.
    let fee = attempt.fee_base_units;
    let routeJson = attempt.route_json;
    try {
      const payment = await this.deps.merchant.getPayment(attempt.payment_hash);
      if (payment.feeBaseUnits) fee = payment.feeBaseUnits;
      if (!routeJson && payment.hops && payment.hops.length > 0) {
        routeJson = JSON.stringify(payment.hops);
      }
    } catch {
      // The supplier invoice reading Paid is the settlement proof.
      // A fee read failure leaves the fee at the stored value.
    }
    const asset = parseAsset(obligation.asset_json);
    const proof: SettlementProof = {
      paymentHash: attempt.payment_hash,
      preimageRevealed: true,
      amountBaseUnits: obligation.amount_base_units,
      assetCode: asset.code,
      chainHash,
      recipientRole: "supplier",
      settledAt: nowIso(),
    };
    withImmediateTransaction(this.deps.db, () => {
      const current = getObligation(this.deps.db, obligation.id) as ObligationRow;
      if (current.state === "Settled") return;
      attempt.status = "settled";
      attempt.fee_base_units = fee;
      attempt.route_json = routeJson;
      attempt.updated_at = nowIso();
      updateSettlementAttempt(this.deps.db, attempt);
      settleObligation(this.deps.db, current, proof, SYSTEM_ACTOR);
    });
  }

  private async submitDueSettlements(): Promise<void> {
    if (!this.deps.config.settlementEnabled) return;
    for (const obligation of listSettleableObligations(this.deps.db, nowIso())) {
      try {
        await this.attemptSettlement(obligation);
      } catch (error) {
        // One share failing to start never blocks the shares
        // behind it. The failure is logged, and the waiting
        // reason is stamped on the share when that is safe:
        // still waiting, no payment already in flight whose
        // reason would be overwritten, and a reason that
        // differs from the one already standing, so a repeating
        // failure does not rewrite the record every tick.
        console.error(`settlement submission failed for obligation ${obligation.id}`, error);
        try {
          const reason = plainSettlementReason(error);
          withImmediateTransaction(this.deps.db, () => {
            const current = getObligation(this.deps.db, obligation.id);
            if (!current || (current.state !== "Due" && current.state !== "Pending")) return;
            if (current.pending_reason === reason) return;
            const attempts = listSettlementAttempts(this.deps.db, current.id);
            if (attempts.some((a) => a.status === "inflight")) return;
            markObligationPending(this.deps.db, current, reason, SYSTEM_ACTOR, {
              submissionFailed: true,
            });
          });
        } catch (stampError) {
          console.error(
            `settlement waiting reason could not be stamped for obligation ${obligation.id}`,
            stampError,
          );
        }
      }
    }
  }

  // Submits one settlement attempt for an obligation. Reconciliation
  // always runs first: an attempt already in flight is never
  // duplicated, and a landed payment settles instead of paying
  // twice. Every caller passes the same checks, background tick
  // and manual retry alike: settlement switched on, the share
  // due, the attempt cap, and the wait after a failed attempt.
  // A manual retry asks for an attempt now; it does not override
  // any of them. Returns true when an attempt was submitted.
  async attemptSettlement(obligation: ObligationRow): Promise<boolean> {
    return (await this.attemptSettlementDetailed(obligation)).submitted;
  }

  // The same attempt, with the decline named when no attempt
  // started: the attempt cap, the wait after a failed attempt,
  // a payment already in flight, and the rest. A manual retry
  // answers from this, so it never reads as started when
  // nothing was sent.
  async attemptSettlementDetailed(
    obligation: ObligationRow,
    options: { manual?: boolean } = {},
  ): Promise<SettlementAttemptOutcome> {
    if (!this.deps.config.settlementEnabled) {
      return { submitted: false, declineReason: "settlement_switched_off" };
    }
    // The stored row decides, not the caller's copy: a share
    // that left Due or Pending, or whose due date is still
    // ahead, does not settle early because someone asked.
    const stored = getObligation(this.deps.db, obligation.id);
    if (!stored || (stored.state !== "Due" && stored.state !== "Pending")) {
      return { submitted: false, declineReason: "settlement_not_waiting" };
    }
    if (Date.parse(stored.due_at) > Date.now()) {
      return { submitted: false, declineReason: "settlement_not_due" };
    }
    obligation = stored;
    // A share inside a sending large settlement is locked to
    // that payment. Settling it singly as well could pay the
    // supplier twice for the same share.
    if (sendingLargeSettlementForObligation(this.deps.db, obligation.id)) {
      return { submitted: false, declineReason: "settlement_large_inflight" };
    }
    const attempts = listSettlementAttempts(this.deps.db, obligation.id);
    if (attempts.some((a) => a.status === "inflight")) {
      return { submitted: false, declineReason: "settlement_inflight", attempts: attempts.length };
    }
    const failed = attempts.filter((a) => a.status === "failed");
    const counted = attempts.filter((a) => !(a.status === "failed" && isRouteFailure(a.error)));
    // The quiet hour runs from the last counted failure.
    // Route failures never count toward the cap and never
    // restart its clock, so an hour after the last counted
    // failure one more attempt is allowed, and a counted
    // failure then re-engages the cap.
    const countedFailed = counted.filter((a) => a.status === "failed");
    const lastCountedFailed = countedFailed[countedFailed.length - 1];
    const quietMs = lastCountedFailed
      ? Date.now() - Date.parse(lastCountedFailed.updated_at)
      : Number.POSITIVE_INFINITY;
    if (counted.length >= this.deps.config.settlementMaxAttempts && quietMs < 3600000) {
      if (obligation.pending_reason !== ATTENTION_REASON) {
        withImmediateTransaction(this.deps.db, () => {
          const current = getObligation(this.deps.db, obligation.id) as ObligationRow;
          if (current.state === "Due" || current.state === "Pending") {
            markObligationPending(this.deps.db, current, ATTENTION_REASON, SYSTEM_ACTOR, {
              attempts: counted.length,
            });
          }
        });
      }
      return {
        submitted: false,
        declineReason: "settlement_attempt_cap",
        attempts: counted.length,
        maxAttempts: this.deps.config.settlementMaxAttempts,
      };
    }
    if (failed.length > 0 && !(options.manual && isRouteFailure(failed[failed.length - 1].error))) {
      // A manual retry bypasses only the route-failure wait:
      // the operator may know liquidity returned. The counted
      // attempt cap above still holds for manual retries.
      const last = failed[failed.length - 1];
      const routeFailed = failed.filter((a) => isRouteFailure(a.error));
      const retryAtMs =
        Date.parse(last.updated_at) +
        (isRouteFailure(last.error) ? routeBackoffMs(routeFailed.length) : backoffMs(failed.length));
      if (Date.now() < retryAtMs) {
        return {
          submitted: false,
          declineReason: "settlement_backoff",
          retryAt: new Date(retryAtMs).toISOString(),
          attempts: attempts.length,
        };
      }
    }
    const asset = parseAsset(obligation.asset_json);
    const attempt: SettlementAttemptRow = {
      id: newId("stl_"),
      obligation_id: obligation.id,
      invoice: null,
      payment_hash: null,
      status: "inflight",
      fee_base_units: null,
      route_json: null,
      error: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    // Reserve the attempt row before any network call. The
    // reservation re-checks for an in-flight attempt inside the
    // same immediate transaction, so two concurrent callers
    // (background tick plus manual retry, or two manual retries)
    // can never both pass the check and dispatch two payments.
    let reserved = false;
    withImmediateTransaction(this.deps.db, () => {
      const fresh = listSettlementAttempts(this.deps.db, obligation.id);
      for (const stale of fresh) {
        if (stale.status === "inflight" && !stale.payment_hash && Date.now() - Date.parse(stale.created_at) > 60_000) {
          stale.status = "failed";
          stale.error = "The settlement attempt did not reach payment dispatch.";
          stale.updated_at = nowIso();
          updateSettlementAttempt(this.deps.db, stale);
        }
      }
      if (fresh.some((a) => a.status === "inflight")) return;
      insertSettlementAttempt(this.deps.db, attempt);
      reserved = true;
    });
    if (!reserved) {
      return { submitted: false, declineReason: "settlement_inflight", attempts: attempts.length };
    }
    try {
      const created = await this.deps.supplier.newInvoice(
        obligation.amount_base_units,
        asset.udtTypeScript,
        this.deps.config.invoiceExpirySeconds,
        { allowMpp: true },
      );
      if (!created.invoice || !created.paymentHash) throw new Error("invoice incomplete");
      // The reservation may have timed out while the invoice
      // was being created: the stale cleanup closes a hashless
      // attempt after the grace period, and a retry may
      // already be paying. Reload inside the transaction and
      // dispatch only while this attempt is still the live
      // reservation; otherwise cancel the unused supplier
      // invoice and stop, so the obligation is never paid
      // twice.
      let live = false;
      withImmediateTransaction(this.deps.db, () => {
        const fresh = getSettlementAttempt(this.deps.db, attempt.id);
        if (!fresh || fresh.status !== "inflight") return;
        // The obligation itself is re-read under the same
        // lock: a dispute or another transition landing while
        // the supplier invoice was being created ends the
        // dispatch here, before any funds move. The unused
        // invoice is cancelled by the caller.
        const current = getObligation(this.deps.db, obligation.id) as ObligationRow;
        if (current.state !== "Due" && current.state !== "Pending") {
          fresh.status = "failed";
          fresh.error = "The obligation left settlement before payment dispatch.";
          fresh.updated_at = nowIso();
          updateSettlementAttempt(this.deps.db, fresh);
          return;
        }
        fresh.invoice = created.invoice;
        fresh.payment_hash = created.paymentHash;
        fresh.updated_at = nowIso();
        updateSettlementAttempt(this.deps.db, fresh);
        Object.assign(attempt, fresh);
        live = true;
        markObligationPending(this.deps.db, current, IN_FLIGHT_REASON, SYSTEM_ACTOR, {
          paymentHash: created.paymentHash,
        });
      });
      if (!live) {
        await this.deps.supplier.cancelInvoice(created.paymentHash).catch(() => undefined);
        return { submitted: true };
      }
      const payment = await this.deps.merchant.sendPayment(
        created.invoice,
        settlementMaxFeeForAmount(
          obligation.amount_base_units,
          this.deps.config.settlementMaxFeeBaseUnits,
        ),
        { maxParts: this.maxParts() },
      );
      attempt.fee_base_units = payment.feeBaseUnits;
      // Only the backend payer route is recorded: the router the
      // payer node reported, or the explicit router submitted.
      // No reported route leaves the record empty.
      if (payment.hops && payment.hops.length > 0) {
        attempt.route_json = JSON.stringify(payment.hops);
      }
      attempt.updated_at = nowIso();
      if (payment.status === "Failed") {
        attempt.status = "failed";
        attempt.error = payment.error ?? "payment failed";
        updateSettlementAttempt(this.deps.db, attempt);
        withImmediateTransaction(this.deps.db, () => {
          const current = getObligation(this.deps.db, obligation.id) as ObligationRow;
          if (current.state === "Due" || current.state === "Pending") {
            markObligationPending(this.deps.db, current, plainSettlementReason(new Error(attempt.error ?? "")), SYSTEM_ACTOR, {
              paymentHash: attempt.payment_hash,
            });
          }
        });
        return { submitted: true };
      }
      updateSettlementAttempt(this.deps.db, attempt);
      // Settle immediately when the supplier side already confirms.
      const current = getObligation(this.deps.db, obligation.id) as ObligationRow;
      try {
        const invoice = await this.deps.supplier.getInvoice(created.paymentHash);
        if (invoice.status === "Paid") await this.settleFromAttempt(current, attempt);
      } catch {
        // The next tick reconciles from the stored hash.
      }
      return { submitted: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // When an invoice exists, the payment may have been accepted
      // before the failure. The attempt stays in flight and
      // reconciliation settles the outcome from node reads, so the
      // obligation is never paid twice. Only a failure before any
      // invoice exists closes the attempt at once.
      // Route text is not payment proof: with an invoice stored
      // the payment may have landed, so every dispatch failure
      // stays in flight until invoice/payment reads prove it.
      attempt.status = attempt.payment_hash ? "inflight" : "failed";
      attempt.error = message;
      attempt.updated_at = nowIso();
      let superseded = false;
      withImmediateTransaction(this.deps.db, () => {
        // Write only while this attempt is still the live
        // reservation. A reservation the stale cleanup closed
        // stays closed; its invoice was never dispatched, so
        // it is cancelled below instead of resurrected.
        const fresh = getSettlementAttempt(this.deps.db, attempt.id);
        if (!fresh || fresh.status !== "inflight") {
          superseded = true;
          return;
        }
        fresh.status = attempt.status;
        fresh.error = attempt.error;
        fresh.updated_at = attempt.updated_at;
        updateSettlementAttempt(this.deps.db, fresh);
        const current = getObligation(this.deps.db, obligation.id) as ObligationRow;
        if (current.state === "Due" || current.state === "Pending") {
          // With an invoice stored the attempt stays in flight,
          // so its waiting reason stays the in-flight reason: a
          // timed-out dispatch may have been accepted, and
          // unreachable words would hide that a payment is
          // already sent and waiting to confirm.
          markObligationPending(
            this.deps.db,
            current,
            attempt.payment_hash ? IN_FLIGHT_REASON : plainSettlementReason(error),
            SYSTEM_ACTOR,
            {
              paymentHash: attempt.payment_hash,
            },
          );
        }
      });
      if (superseded && attempt.payment_hash) {
        await this.deps.supplier.cancelInvoice(attempt.payment_hash).catch(() => undefined);
      }
      return { submitted: true };
    }
  }

  private maxParts(): number {
    const value = this.deps.config.settlementMaxParts;
    return Number.isInteger(value) && value >= 2 && value <= 64 ? value : 12;
  }

  // Sends one large multi-part settlement for every supplier
  // share currently owed on the relationship. The record and
  // its shares are reserved before any network call, under the
  // same lock the single settlement path checks, so no share
  // can be paid twice. Returns the record, or null when
  // nothing is owed or a large settlement is already sending.
  async attemptLargeSettlement(relationship: RelationshipRow): Promise<LargeSettlementRow | null> {
    if (!this.deps.config.settlementEnabled) return null;
    const candidates = largeSettlementCandidates(this.deps.db, relationship.id);
    if (candidates.obligations.length === 0 || !candidates.asset) return null;
    // A share with a single settlement already in flight keeps
    // that payment; the large payment waits for it to land or
    // fail instead of paying the same share twice.
    for (const obligation of candidates.obligations) {
      const attempts = listSettlementAttempts(this.deps.db, obligation.id);
      if (attempts.some((a) => a.status === "inflight")) return null;
    }
    const row: LargeSettlementRow = {
      id: newId("lgs_"),
      relationship_id: relationship.id,
      amount_base_units: candidates.amountBaseUnits,
      asset_json: JSON.stringify(candidates.asset),
      invoice: null,
      payment_hash: null,
      status: "sending",
      fee_base_units: null,
      parts_json: null,
      max_parts: this.maxParts(),
      payer_status: null,
      invoice_status: null,
      error: null,
      created_at: nowIso(),
      updated_at: nowIso(),
      settled_at: null,
    };
    let reserved = false;
    withImmediateTransaction(this.deps.db, () => {
      const latest = latestLargeSettlement(this.deps.db, relationship.id);
      if (latest && latest.status === "sending") return;
      const fresh = largeSettlementCandidates(this.deps.db, relationship.id);
      if (
        fresh.amountBaseUnits !== row.amount_base_units ||
        fresh.obligations.length !== candidates.obligations.length ||
        fresh.obligations.some((o, i) => o.id !== candidates.obligations[i].id)
      ) {
        return;
      }
      insertLargeSettlement(this.deps.db, row);
      for (const obligation of candidates.obligations) {
        insertLargeSettlementItem(this.deps.db, {
          settlement_id: row.id,
          obligation_id: obligation.id,
          amount_base_units: obligation.amount_base_units,
        });
        const current = getObligation(this.deps.db, obligation.id) as ObligationRow;
        if (current.state === "Due" || current.state === "Pending") {
          markObligationPending(
            this.deps.db,
            current,
            "Large settlement sent, waiting for the supplier side to confirm.",
            SYSTEM_ACTOR,
            { largeSettlementId: row.id },
          );
        }
      }
      appendAudit(this.deps.db, {
        type: "large_settlement.created",
        relationshipId: relationship.id,
        actorId: SYSTEM_ACTOR,
        data: {
          largeSettlementId: row.id,
          amountBaseUnits: row.amount_base_units,
          obligationCount: candidates.obligations.length,
          maxParts: row.max_parts,
        },
      });
      reserved = true;
    });
    if (!reserved) return null;
    const asset = candidates.asset;
    try {
      const created = await this.deps.supplier.newInvoice(
        row.amount_base_units,
        asset.udtTypeScript,
        this.deps.config.invoiceExpirySeconds,
        { allowMpp: true },
      );
      if (!created.invoice || !created.paymentHash) throw new Error("invoice incomplete");
      let live = false;
      withImmediateTransaction(this.deps.db, () => {
        const fresh = getLargeSettlement(this.deps.db, row.id);
        if (!fresh || fresh.status !== "sending") return;
        fresh.invoice = created.invoice;
        fresh.payment_hash = created.paymentHash;
        fresh.updated_at = nowIso();
        updateLargeSettlement(this.deps.db, fresh);
        Object.assign(row, fresh);
        live = true;
      });
      if (!live) {
        await this.deps.supplier.cancelInvoice(created.paymentHash).catch(() => undefined);
        return getLargeSettlement(this.deps.db, row.id) ?? row;
      }
      const payment = await this.deps.merchant.sendPayment(
        created.invoice,
        settlementMaxFeeForAmount(
          row.amount_base_units,
          this.deps.config.settlementMaxFeeBaseUnits,
        ),
        { maxParts: row.max_parts },
      );
      row.payer_status = payment.status;
      if (payment.parts && payment.parts.length > 0) {
        row.parts_json = JSON.stringify(payment.parts);
      }
      row.updated_at = nowIso();
      if (payment.status === "Failed") {
        row.status = "failed";
        row.error = payment.error ?? "payment failed";
        updateLargeSettlement(this.deps.db, row);
        this.releaseLargeSettlementShares(row, plainSettlementReason(new Error(row.error)));
        return row;
      }
      if (payment.error) row.error = payment.error;
      updateLargeSettlement(this.deps.db, row);
      try {
        const invoice = await this.deps.supplier.getInvoice(created.paymentHash);
        row.invoice_status = invoice.status;
        row.updated_at = nowIso();
        updateLargeSettlement(this.deps.db, row);
        if (invoice.status === "Paid") await this.settleLargeSettlement(row);
      } catch {
        // The next tick reconciles from the stored hash.
      }
      return getLargeSettlement(this.deps.db, row.id) ?? row;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // With an invoice stored, the payment may have been
      // accepted before the failure. The record stays sending
      // and reconciliation settles the outcome from node
      // reads. Only a failure before any invoice exists closes
      // it at once, as failed, with the shares released.
      withImmediateTransaction(this.deps.db, () => {
        const fresh = getLargeSettlement(this.deps.db, row.id);
        if (!fresh || fresh.status !== "sending") return;
        fresh.error = message;
        fresh.updated_at = nowIso();
        if (!fresh.payment_hash) {
          fresh.status = "failed";
        }
        updateLargeSettlement(this.deps.db, fresh);
        Object.assign(row, fresh);
      });
      if (row.status === "failed") {
        this.releaseLargeSettlementShares(row, plainSettlementReason(error));
      }
      return getLargeSettlement(this.deps.db, row.id) ?? row;
    }
  }

  // Sends one small keysend payout to a supplier node public
  // key. The record is reserved before the network call, the
  // payer channel balance is read before and after, and the
  // outcome is the payer node record alone: keysend gives no
  // recipient confirmation, so none is recorded or claimed.
  async attemptKeysend(
    relationship: RelationshipRow,
    targetPubkey: string,
    amountBaseUnits: string,
    assetJson: string,
    actorId: string,
  ): Promise<KeysendRow | null> {
    if (!this.deps.config.settlementEnabled) return null;
    const asset = parseAsset(assetJson);
    const row: KeysendRow = {
      id: newId("ks_"),
      relationship_id: relationship.id,
      target_pubkey: targetPubkey.toLowerCase(),
      amount_base_units: amountBaseUnits,
      asset_json: assetJson,
      payment_hash: null,
      status: "sending",
      fee_base_units: null,
      balance_before_base_units: null,
      balance_after_base_units: null,
      error: null,
      created_at: nowIso(),
      updated_at: nowIso(),
      sent_at: null,
    };
    let reserved = false;
    withImmediateTransaction(this.deps.db, () => {
      const sending = listSendingKeysend(this.deps.db).some(
        (other) => other.relationship_id === relationship.id,
      );
      if (sending) return;
      insertKeysend(this.deps.db, row);
      appendAudit(this.deps.db, {
        type: "keysend.created",
        relationshipId: relationship.id,
        actorId,
        data: { keysendId: row.id, amountBaseUnits, targetPubkey: row.target_pubkey },
      });
      reserved = true;
    });
    if (!reserved) return null;
    try {
      row.balance_before_base_units = await this.deps.merchant
        .assetBalanceBaseUnits(asset.udtTypeScript)
        .catch(() => null);
      row.updated_at = nowIso();
      updateKeysend(this.deps.db, row);
      const payment = await this.deps.merchant.sendKeysend(
        row.target_pubkey,
        amountBaseUnits,
        asset.udtTypeScript,
        settlementMaxFeeForAmount(
          amountBaseUnits,
          this.deps.config.settlementMaxFeeBaseUnits,
        ),
      );
      row.payment_hash = payment.paymentHash || null;
      if (payment.status === "Success") {
        row.status = "sent";
        row.fee_base_units = payment.feeBaseUnits;
        row.sent_at = nowIso();
        row.balance_after_base_units = await this.deps.merchant
          .assetBalanceBaseUnits(asset.udtTypeScript)
          .catch(() => null);
      } else if (payment.status === "Failed") {
        row.status = "failed";
        row.error = payment.error ?? "payment failed";
        row.balance_after_base_units = await this.deps.merchant
          .assetBalanceBaseUnits(asset.udtTypeScript)
          .catch(() => null);
      } else if (payment.error) {
        row.error = payment.error;
      }
      row.updated_at = nowIso();
      updateKeysend(this.deps.db, row);
      if (row.status === "sent" || row.status === "failed") this.auditKeysendOutcome(row, actorId);
      return getKeysend(this.deps.db, row.id) ?? row;
    } catch (error) {
      // A route-build refusal never reached the network, so
      // the payout failed and nothing was taken. Any other
      // failure may have been accepted first; with no hash to
      // reconcile from, the record still closes as failed only
      // on a refusal word, and otherwise stays sending for the
      // next read to settle from node evidence.
      const message = error instanceof Error ? error.message : String(error);
      const refusal = /no path|insufficient|failed to build route|invalid pubkey|malformed/i.test(message);
      withImmediateTransaction(this.deps.db, () => {
        const fresh = getKeysend(this.deps.db, row.id);
        if (!fresh || fresh.status !== "sending") return;
        fresh.error = message;
        fresh.updated_at = nowIso();
        if (refusal && !fresh.payment_hash) fresh.status = "failed";
        updateKeysend(this.deps.db, fresh);
        Object.assign(row, fresh);
      });
      if (row.status === "failed") {
        row.balance_after_base_units = await this.deps.merchant
          .assetBalanceBaseUnits(asset.udtTypeScript)
          .catch(() => null);
        row.updated_at = nowIso();
        updateKeysend(this.deps.db, row);
        this.auditKeysendOutcome(row, actorId);
      }
      return getKeysend(this.deps.db, row.id) ?? row;
    }
  }

  private auditKeysendOutcome(row: KeysendRow, actorId: string): void {
    appendAudit(this.deps.db, {
      type: row.status === "sent" ? "keysend.sent" : "keysend.failed",
      relationshipId: row.relationship_id,
      actorId,
      data: {
        keysendId: row.id,
        amountBaseUnits: row.amount_base_units,
        paymentHash: row.payment_hash,
        feeBaseUnits: row.fee_base_units,
        recipientConfirmed: false,
      },
    });
  }

  private async reconcileKeysend(): Promise<void> {
    for (const row of listSendingKeysend(this.deps.db)) {
      if (!row.payment_hash) {
        if (Date.now() - Date.parse(row.created_at) > 60_000) {
          let closed = false;
          withImmediateTransaction(this.deps.db, () => {
            const fresh = getKeysend(this.deps.db, row.id);
            if (!fresh || fresh.status !== "sending" || fresh.payment_hash) return;
            fresh.status = "failed";
            fresh.error = fresh.error ?? "The keysend payout did not reach payment dispatch.";
            fresh.updated_at = nowIso();
            updateKeysend(this.deps.db, fresh);
            Object.assign(row, fresh);
            closed = true;
          });
          if (closed) this.auditKeysendOutcome(row, SYSTEM_ACTOR);
        }
        continue;
      }
      let payment;
      try {
        payment = await this.deps.merchant.getPayment(row.payment_hash);
      } catch {
        continue;
      }
      if (payment.status === "Success") {
        const asset = parseAsset(row.asset_json);
        row.status = "sent";
        row.fee_base_units = payment.feeBaseUnits;
        row.sent_at = nowIso();
        row.error = null;
        row.balance_after_base_units = await this.deps.merchant
          .assetBalanceBaseUnits(asset.udtTypeScript)
          .catch(() => row.balance_after_base_units);
      } else if (payment.status === "Failed") {
        row.status = "failed";
        row.error = payment.error ?? row.error ?? "payment failed";
      } else {
        continue;
      }
      row.updated_at = nowIso();
      updateKeysend(this.deps.db, row);
      this.auditKeysendOutcome(row, SYSTEM_ACTOR);
    }
  }

  // Creates one hold invoice for a supplier advance. Rovlo
  // generates and holds the release key; only its hash goes
  // to the node, so incoming funds are held until Rovlo
  // releases them on retailer confirmation, or returns them
  // on expiry or cancel. Operator-trusted, stated plainly.
  async createHold(
    relationship: RelationshipRow,
    amountBaseUnits: string,
    windowHours: number,
    assetJson: string,
    actorId: string,
  ): Promise<HoldRow | null> {
    if (!this.deps.config.settlementEnabled) return null;
    const asset = parseAsset(assetJson);
    const preimage = randomBytes(32);
    const paymentHash = "0x" + createHash("sha256").update(preimage).digest("hex");
    const row: HoldRow = {
      id: newId("hold_"),
      relationship_id: relationship.id,
      amount_base_units: amountBaseUnits,
      asset_json: assetJson,
      window_hours: windowHours,
      invoice: null,
      payment_hash: paymentHash,
      release_preimage: "0x" + preimage.toString("hex"),
      status: "funding",
      invoice_status: null,
      payer_status: null,
      advance_id: null,
      dispute_reason: null,
      error: null,
      expires_at: new Date(Date.now() + windowHours * 3600 * 1000).toISOString(),
      funded_at: null,
      released_at: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    let reserved = false;
    withImmediateTransaction(this.deps.db, () => {
      const latest = latestHold(this.deps.db, relationship.id);
      if (latest && ["funding", "held", "releasing", "dispute", "cancelling"].includes(latest.status)) return;
      insertHold(this.deps.db, row);
      appendAudit(this.deps.db, {
        type: "hold.created",
        relationshipId: relationship.id,
        actorId,
        data: {
          holdId: row.id,
          amountBaseUnits,
          windowHours,
          paymentHash,
          operatorTrusted: true,
          releaseKeyHolder: "Rovlo",
        },
      });
      reserved = true;
    });
    if (!reserved) return null;
    try {
      const created = await this.deps.merchant.newHoldInvoice(
        amountBaseUnits,
        paymentHash,
        asset.udtTypeScript,
        windowHours * 3600,
      );
      if (!created.invoice) throw new Error("hold invoice incomplete");
      row.invoice = created.invoice;
      row.invoice_status = "Open";
      row.updated_at = nowIso();
      updateHold(this.deps.db, row);
      return getHold(this.deps.db, row.id) ?? row;
    } catch (error) {
      row.status = "cancelled";
      row.error = error instanceof Error ? error.message : String(error);
      row.updated_at = nowIso();
      updateHold(this.deps.db, row);
      return getHold(this.deps.db, row.id) ?? row;
    }
  }

  // The supplier funds the hold. Funds are held when the
  // merchant invoice reads Received: locked, visible to both
  // sides, and not the retailer yet.
  async fundHold(relationship: RelationshipRow, actorId: string): Promise<HoldRow | null> {
    const row = latestHold(this.deps.db, relationship.id);
    if (!row || row.status !== "funding" || !row.invoice) return null;
    if (Date.now() > Date.parse(row.expires_at)) {
      await this.expireHold(row, actorId);
      return getHold(this.deps.db, row.id) ?? row;
    }
    try {
      const payment = await this.deps.supplier.sendPayment(
        row.invoice,
        settlementMaxFeeForAmount(
          row.amount_base_units,
          this.deps.config.settlementMaxFeeBaseUnits,
        ),
      );
      row.payer_status = payment.status;
      if (payment.status === "Failed") {
        row.error = payment.error ?? "payment failed";
      }
      row.updated_at = nowIso();
      updateHold(this.deps.db, row);
    } catch (error) {
      row.error = error instanceof Error ? error.message : String(error);
      row.updated_at = nowIso();
      updateHold(this.deps.db, row);
      return getHold(this.deps.db, row.id) ?? row;
    }
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const status = await this.deps.merchant
        .getInvoice(row.payment_hash)
        .then((invoice) => invoice.status)
        .catch(() => null);
      if (status) row.invoice_status = status;
      if (status === "Received") {
        row.status = "held";
        row.funded_at = nowIso();
        row.error = null;
        row.updated_at = nowIso();
        updateHold(this.deps.db, row);
        appendAudit(this.deps.db, {
          type: "hold.funded",
          relationshipId: relationship.id,
          actorId,
          data: { holdId: row.id, amountBaseUnits: row.amount_base_units, paymentHash: row.payment_hash },
        });
        break;
      }
      if (status === "Paid") {
        await this.finishHoldRelease(row, actorId);
        break;
      }
      if (status === "Cancelled" || status === "Expired") {
        row.status = status === "Expired" ? "expired" : "cancelled";
        row.updated_at = nowIso();
        updateHold(this.deps.db, row);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    row.updated_at = nowIso();
    updateHold(this.deps.db, row);
    return getHold(this.deps.db, row.id) ?? row;
  }

  // The retailer confirms the stock arrived. Rovlo reveals
  // the release key, the held funds settle to the retailer
  // side, and the advance opens for the released amount.
  async confirmHold(relationship: RelationshipRow, actorId: string): Promise<HoldRow | null> {
    const row = latestHold(this.deps.db, relationship.id);
    if (!row || (row.status !== "held" && row.status !== "dispute")) return null;
    if (row.status === "held" && Date.now() > Date.parse(row.expires_at)) {
      await this.expireHold(row, actorId);
      return getHold(this.deps.db, row.id) ?? row;
    }
    row.status = "releasing";
    row.updated_at = nowIso();
    updateHold(this.deps.db, row);
    appendAudit(this.deps.db, {
      type: "hold.confirmed",
      relationshipId: relationship.id,
      actorId,
      data: { holdId: row.id, amountBaseUnits: row.amount_base_units, paymentHash: row.payment_hash },
    });
    try {
      await this.deps.merchant.settleInvoice(row.payment_hash, row.release_preimage);
    } catch (error) {
      row.error = error instanceof Error ? error.message : String(error);
      row.updated_at = nowIso();
      updateHold(this.deps.db, row);
      return getHold(this.deps.db, row.id) ?? row;
    }
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const status = await this.deps.merchant
        .getInvoice(row.payment_hash)
        .then((invoice) => invoice.status)
        .catch(() => null);
      if (status) row.invoice_status = status;
      if (status === "Paid") {
        await this.finishHoldRelease(row, actorId);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    row.updated_at = nowIso();
    updateHold(this.deps.db, row);
    return getHold(this.deps.db, row.id) ?? row;
  }

  private async finishHoldRelease(row: HoldRow, actorId: string): Promise<void> {
    withImmediateTransaction(this.deps.db, () => {
      const fresh = getHold(this.deps.db, row.id);
      if (!fresh || fresh.status === "released") {
        if (fresh) Object.assign(row, fresh);
        return;
      }
      if (!fresh.advance_id) {
        const advanceId = newId("adv_");
        const now = nowIso();
        this.deps.db
          .prepare(
            `INSERT INTO advances (id, relationship_id, description, amount_base_units, asset_json, status,
               due_at, created_at, confirmed_at, dispute_reason)
             VALUES (?, ?, ?, ?, ?, 'Confirmed', ?, ?, ?, NULL)`,
          )
          .run(
            advanceId,
            fresh.relationship_id,
            "Stock advance released from hold invoice",
            fresh.amount_base_units,
            fresh.asset_json,
            new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
            now,
            now,
          );
        fresh.advance_id = advanceId;
        appendAudit(this.deps.db, {
          type: "advance.confirmed",
          relationshipId: fresh.relationship_id,
          actorId,
          newState: "Confirmed",
          data: { advanceId, amount: fresh.amount_base_units, holdId: fresh.id },
        });
      }
      fresh.status = "released";
      fresh.invoice_status = "Paid";
      fresh.released_at = nowIso();
      fresh.error = null;
      fresh.updated_at = nowIso();
      updateHold(this.deps.db, fresh);
      appendAudit(this.deps.db, {
        type: "hold.released",
        relationshipId: fresh.relationship_id,
        actorId,
        data: {
          holdId: fresh.id,
          amountBaseUnits: fresh.amount_base_units,
          paymentHash: fresh.payment_hash,
          advanceId: fresh.advance_id,
        },
      });
      Object.assign(row, fresh);
    });
  }

  // Cancel returns the funds to the supplier. Before funding
  // nothing was locked. Once held, cancelling the invoice
  // returns the locked funds; the record only reads
  // cancelled once the supplier payment reads Failed or the
  // invoice reads Cancelled.
  async cancelHold(relationship: RelationshipRow, actorId: string): Promise<HoldRow | null> {
    const row = latestHold(this.deps.db, relationship.id);
    if (!row || !["funding", "held", "dispute"].includes(row.status)) return null;
    const wasFunded = row.status !== "funding";
    row.status = "cancelling";
    row.updated_at = nowIso();
    updateHold(this.deps.db, row);
    try {
      await this.deps.merchant.cancelInvoice(row.payment_hash);
    } catch (error) {
      row.status = wasFunded ? "held" : "funding";
      row.error = error instanceof Error ? error.message : String(error);
      row.updated_at = nowIso();
      updateHold(this.deps.db, row);
      return getHold(this.deps.db, row.id) ?? row;
    }
    await this.finishHoldReturn(row, "cancelled", actorId);
    return getHold(this.deps.db, row.id) ?? row;
  }

  private async expireHold(row: HoldRow, actorId: string): Promise<void> {
    const status = await this.deps.merchant
      .getInvoice(row.payment_hash)
      .then((invoice) => invoice.status)
      .catch(() => null);
    if (status) row.invoice_status = status;
    if (status === "Paid") {
      await this.finishHoldRelease(row, actorId);
      return;
    }
    if (status !== "Cancelled" && status !== "Expired") {
      await this.deps.merchant.cancelInvoice(row.payment_hash).catch(() => undefined);
    }
    await this.finishHoldReturn(row, "expired", actorId);
  }

  private async finishHoldReturn(
    row: HoldRow,
    outcome: "cancelled" | "expired",
    actorId: string,
  ): Promise<void> {
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const invoiceStatus = await this.deps.merchant
        .getInvoice(row.payment_hash)
        .then((invoice) => invoice.status)
        .catch(() => null);
      if (invoiceStatus) row.invoice_status = invoiceStatus;
      const payerStatus = await this.deps.supplier
        .getPayment(row.payment_hash)
        .then((payment) => payment.status)
        .catch(() => null);
      if (payerStatus) row.payer_status = payerStatus;
      if (
        invoiceStatus === "Cancelled" ||
        invoiceStatus === "Expired" ||
        payerStatus === "Failed" ||
        row.funded_at === null
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    row.status = outcome;
    row.error = null;
    row.updated_at = nowIso();
    updateHold(this.deps.db, row);
    appendAudit(this.deps.db, {
      type: outcome === "expired" ? "hold.expired" : "hold.cancelled",
      relationshipId: row.relationship_id,
      actorId,
      data: {
        holdId: row.id,
        amountBaseUnits: row.amount_base_units,
        paymentHash: row.payment_hash,
        funded: row.funded_at !== null,
      },
    });
  }

  disputeHold(relationship: RelationshipRow, reason: string, actorId: string): HoldRow | null {
    const row = latestHold(this.deps.db, relationship.id);
    if (!row || (row.status !== "held" && row.status !== "dispute")) return null;
    row.status = "dispute";
    row.dispute_reason = reason;
    row.updated_at = nowIso();
    updateHold(this.deps.db, row);
    appendAudit(this.deps.db, {
      type: "hold.disputed",
      relationshipId: relationship.id,
      actorId,
      data: { holdId: row.id, amountBaseUnits: row.amount_base_units, reason },
    });
    return getHold(this.deps.db, row.id) ?? row;
  }

  private async reconcileHolds(): Promise<void> {
    for (const row of listOpenHolds(this.deps.db)) {
      const invoiceStatus = await this.deps.merchant
        .getInvoice(row.payment_hash)
        .then((invoice) => invoice.status)
        .catch(() => null);
      if (invoiceStatus && invoiceStatus !== row.invoice_status) {
        row.invoice_status = invoiceStatus;
        row.updated_at = nowIso();
        updateHold(this.deps.db, row);
      }
      if (invoiceStatus === "Paid" && row.status !== "released") {
        await this.finishHoldRelease(row, SYSTEM_ACTOR);
        continue;
      }
      if (row.status === "funding" && invoiceStatus === "Received") {
        row.status = "held";
        row.funded_at = row.funded_at ?? nowIso();
        row.updated_at = nowIso();
        updateHold(this.deps.db, row);
        continue;
      }
      if (row.status === "cancelling") {
        await this.finishHoldReturn(row, "cancelled", SYSTEM_ACTOR);
        continue;
      }
      // An unconfirmed hold returns to the supplier when the
      // short confirmation window runs out. A dispute stays
      // held while Rovlo works it with both sides, inside the
      // node final expiry limit.
      if (
        (row.status === "funding" || row.status === "held") &&
        Date.now() > Date.parse(row.expires_at)
      ) {
        await this.expireHold(row, SYSTEM_ACTOR);
      }
    }
  }

  // Cancels a large settlement that has not reached payment
  // dispatch. Parts in flight cannot be cancelled: once a
  // payment hash exists the payment keeps its own record and
  // settles or fails on node evidence.
  async cancelLargeSettlement(relationshipId: string): Promise<LargeSettlementRow | null> {
    const latest = latestLargeSettlement(this.deps.db, relationshipId);
    if (!latest || latest.status !== "sending" || latest.payment_hash) return null;
    withImmediateTransaction(this.deps.db, () => {
      const fresh = getLargeSettlement(this.deps.db, latest.id);
      if (!fresh || fresh.status !== "sending" || fresh.payment_hash) return;
      fresh.status = "cancelled";
      fresh.error = "Cancelled before the payment was sent.";
      fresh.updated_at = nowIso();
      updateLargeSettlement(this.deps.db, fresh);
      Object.assign(latest, fresh);
    });
    const after = getLargeSettlement(this.deps.db, latest.id) ?? latest;
    if (after.status === "cancelled") {
      this.releaseLargeSettlementShares(after, "The large settlement was cancelled before it was sent.");
    }
    return after;
  }

  private releaseLargeSettlementShares(row: LargeSettlementRow, reason: string): void {
    withImmediateTransaction(this.deps.db, () => {
      for (const item of listLargeSettlementItems(this.deps.db, row.id)) {
        const obligation = getObligation(this.deps.db, item.obligation_id);
        if (!obligation) continue;
        if (obligation.state === "Due" || obligation.state === "Pending") {
          markObligationPending(this.deps.db, obligation, reason, SYSTEM_ACTOR, {
            largeSettlementId: row.id,
            paymentHash: row.payment_hash,
          });
        }
      }
      appendAudit(this.deps.db, {
        type: row.status === "cancelled" ? "large_settlement.cancelled" : "large_settlement.failed",
        relationshipId: row.relationship_id,
        actorId: SYSTEM_ACTOR,
        data: {
          largeSettlementId: row.id,
          amountBaseUnits: row.amount_base_units,
          paymentHash: row.payment_hash,
          reason,
        },
      });
    });
  }

  private async reconcileLargeSettlements(): Promise<void> {
    for (const row of listSendingLargeSettlements(this.deps.db)) {
      if (!row.payment_hash) {
        if (Date.now() - Date.parse(row.created_at) > 60_000) {
          let closed = false;
          withImmediateTransaction(this.deps.db, () => {
            const fresh = getLargeSettlement(this.deps.db, row.id);
            if (!fresh || fresh.status !== "sending" || fresh.payment_hash) return;
            fresh.status = "failed";
            fresh.error = "The large settlement did not reach payment dispatch.";
            fresh.updated_at = nowIso();
            updateLargeSettlement(this.deps.db, fresh);
            Object.assign(row, fresh);
            closed = true;
          });
          if (closed) {
            this.releaseLargeSettlementShares(row, "The large settlement did not reach payment dispatch.");
          }
        }
        continue;
      }
      let invoiceStatus: string;
      try {
        invoiceStatus = (await this.deps.supplier.getInvoice(row.payment_hash)).status;
      } catch {
        continue;
      }
      if (invoiceStatus === "Paid") {
        row.invoice_status = invoiceStatus;
        await this.settleLargeSettlement(row);
        continue;
      }
      let paymentStatus: string;
      let paymentError: string | undefined;
      let partsJson = row.parts_json;
      try {
        const payment = await this.deps.merchant.getPayment(row.payment_hash);
        paymentStatus = payment.status;
        paymentError = payment.error;
        if (!partsJson && payment.parts && payment.parts.length > 0) {
          partsJson = JSON.stringify(payment.parts);
        }
      } catch (error) {
        if (!isPaymentAbsent(error)) continue;
        paymentStatus = "Absent";
      }
      const absentProven =
        paymentStatus === "Absent" &&
        Date.now() - Date.parse(row.updated_at) > 600_000;
      if ((invoiceStatus === "Expired" || invoiceStatus === "Cancelled") && (paymentStatus === "Failed" || absentProven)) {
        row.status = "cancelled";
        row.invoice_status = invoiceStatus;
        row.payer_status = paymentStatus;
        row.parts_json = partsJson;
        row.error =
          invoiceStatus === "Cancelled"
            ? "The supplier invoice was cancelled before payment landed."
            : "The supplier invoice expired before payment landed.";
        row.updated_at = nowIso();
        updateLargeSettlement(this.deps.db, row);
        this.releaseLargeSettlementShares(row, plainSettlementReason(new Error(row.error)));
        continue;
      }
      if (paymentStatus === "Failed") {
        row.status = "failed";
        row.invoice_status = invoiceStatus;
        row.payer_status = paymentStatus;
        row.parts_json = partsJson;
        row.error = paymentError ?? "payment failed";
        row.updated_at = nowIso();
        updateLargeSettlement(this.deps.db, row);
        this.releaseLargeSettlementShares(row, plainSettlementReason(new Error(row.error)));
        continue;
      }
      // Still in flight. A payer error here means a part has
      // failed and the node is retrying; the screen reads that
      // as partial, with nothing settled yet.
      row.invoice_status = invoiceStatus;
      row.payer_status = paymentStatus;
      row.parts_json = partsJson;
      row.error = paymentError ?? null;
      row.updated_at = nowIso();
      updateLargeSettlement(this.deps.db, row);
    }
  }

  // The supplier invoice reading Paid is the settlement proof
  // for the whole large payment. Each covered share then
  // settles in full under the same payment hash, with its own
  // proof bound to its own amount. The total fee and recorded
  // parts stay on the large record; no share is charged a
  // slice of the fee as if it were its own.
  private async settleLargeSettlement(row: LargeSettlementRow): Promise<void> {
    if (!row.payment_hash) return;
    let chainHash: string;
    try {
      chainHash = await this.deps.chainHash();
    } catch {
      return;
    }
    if (!chainHash) return;
    let fee = row.fee_base_units;
    let partsJson = row.parts_json;
    try {
      const payment = await this.deps.merchant.getPayment(row.payment_hash);
      if (payment.feeBaseUnits) fee = payment.feeBaseUnits;
      if (!partsJson && payment.parts && payment.parts.length > 0) {
        partsJson = JSON.stringify(payment.parts);
      }
    } catch {
      // Supplier confirmation is the proof. A fee read failure
      // leaves the fee unrecorded, never zero by guess.
    }
    const asset = parseAsset(row.asset_json);
    const settledAt = nowIso();
    withImmediateTransaction(this.deps.db, () => {
      const fresh = getLargeSettlement(this.deps.db, row.id);
      if (!fresh || fresh.status === "settled") return;
      fresh.status = "settled";
      fresh.invoice_status = "Paid";
      fresh.fee_base_units = fee;
      fresh.parts_json = partsJson;
      fresh.error = null;
      fresh.settled_at = settledAt;
      fresh.updated_at = settledAt;
      updateLargeSettlement(this.deps.db, fresh);
      for (const item of listLargeSettlementItems(this.deps.db, row.id)) {
        const obligation = getObligation(this.deps.db, item.obligation_id);
        if (!obligation || obligation.state === "Settled") continue;
        insertSettlementAttempt(this.deps.db, {
          id: newId("stl_"),
          obligation_id: obligation.id,
          invoice: fresh.invoice,
          payment_hash: fresh.payment_hash,
          status: "settled",
          fee_base_units: null,
          route_json: null,
          error: null,
          created_at: settledAt,
          updated_at: settledAt,
        });
        settleObligation(
          this.deps.db,
          obligation,
          {
            paymentHash: fresh.payment_hash as string,
            preimageRevealed: true,
            amountBaseUnits: obligation.amount_base_units,
            assetCode: asset.code,
            chainHash,
            recipientRole: "supplier",
            settledAt,
          },
          SYSTEM_ACTOR,
        );
      }
      appendAudit(this.deps.db, {
        type: "large_settlement.settled",
        relationshipId: row.relationship_id,
        actorId: SYSTEM_ACTOR,
        data: {
          largeSettlementId: row.id,
          amountBaseUnits: row.amount_base_units,
          paymentHash: row.payment_hash,
          totalFeeBaseUnits: fee,
          settledAt,
        },
      });
    });
  }

  private async reconcileRefunds(): Promise<void> {
    for (const attempt of listInflightRefundAttempts(this.deps.db)) {
      if (!attempt.payment_hash) continue;
      let status: string;
      let fee: string;
      let error: string | undefined;
      try {
        const payment = await this.deps.merchant.getPayment(attempt.payment_hash);
        status = payment.status;
        fee = payment.feeBaseUnits;
        error = payment.error;
      } catch {
        // A payment the node never accepted stays unreadable. After
        // a grace period the attempt closes as failed so a fresh
        // refund can be attempted; a payment the node did accept
        // reads back long before then.
        if (Date.now() - Date.parse(attempt.created_at) > 60_000) {
          withImmediateTransaction(this.deps.db, () => {
            attempt.status = "failed";
            attempt.error = "The payment was not accepted by the node.";
            attempt.updated_at = nowIso();
            updateRefundAttempt(this.deps.db, attempt);
            const sale = getSale(this.deps.db, attempt.sale_id) as SaleRow;
            appendAudit(this.deps.db, {
              type: "sale.refund_failed",
              saleId: sale.id,
              relationshipId: sale.relationship_id,
              actorId: SYSTEM_ACTOR,
              data: { paymentHash: attempt.payment_hash, reason: "The payment was not accepted by the node." },
            });
          });
        }
        continue;
      }
      if (status === "Success") {
        this.completeRefund(attempt, fee);
      } else if (status === "Failed") {
        withImmediateTransaction(this.deps.db, () => {
          attempt.status = "failed";
          attempt.error = error ?? "payment failed";
          attempt.updated_at = nowIso();
          updateRefundAttempt(this.deps.db, attempt);
          const sale = getSale(this.deps.db, attempt.sale_id) as SaleRow;
          appendAudit(this.deps.db, {
            type: "sale.refund_failed",
            saleId: sale.id,
            relationshipId: sale.relationship_id,
            actorId: SYSTEM_ACTOR,
            data: { paymentHash: attempt.payment_hash, reason: plainSettlementReason(new Error(attempt.error ?? "")) },
          });
        });
      }
    }
  }

  private completeRefund(attempt: RefundAttemptRow, fee: string): void {
    withImmediateTransaction(this.deps.db, () => {
      const sale = getSale(this.deps.db, attempt.sale_id) as SaleRow;
      if (sale.status === "Refunded") return;
      attempt.status = "settled";
      attempt.fee_base_units = fee;
      attempt.updated_at = nowIso();
      updateRefundAttempt(this.deps.db, attempt);
      const prior = sale.status;
      sale.status = "Refunded";
      sale.version += 1;
      updateSaleRow(this.deps.db, sale);
      appendAudit(this.deps.db, {
        type: "sale.refunded",
        saleId: sale.id,
        relationshipId: sale.relationship_id,
        actorId: SYSTEM_ACTOR,
        priorState: prior,
        newState: "Refunded",
        data: { paymentHash: attempt.payment_hash, feeBaseUnits: fee },
      });
      // The obligation follows the refund through the same two-sided
      // agreement as any correction. A settled obligation stands:
      // the supplier keeps what settled, and the refund is the
      // retailer's cost, recorded plainly in the audit trail.
      const obligation = receiptObligation(this.deps.db, sale.id);
      if (!obligation) return;
      if (obligation.state === "Settled") {
        appendAudit(this.deps.db, {
          type: "sale.refund_after_settlement",
          saleId: sale.id,
          relationshipId: sale.relationship_id,
          actorId: SYSTEM_ACTOR,
          data: { obligationId: obligation.id, paymentHash: attempt.payment_hash },
        });
        return;
      }
      if (obligation.state === "Due" || obligation.state === "Pending" || obligation.state === "Disputed") {
        const relationship = getRelationship(this.deps.db, sale.relationship_id);
        if (!relationship) return;
        createAdjustmentProposal(this.deps.db, obligation, relationship, relationship.retailer_id, "0", "Sale refunded");
      }
    });
  }
}
