// Large multi-part settlement: one native supplier invoice
// with allow_mpp, payer max_parts, every owed share settled
// only on supplier confirmation, total fee on the receipt,
// part count as routing detail, and failed, cancelled, and
// partial states that never settle a share early.

import assert from "node:assert/strict";
import test from "node:test";

import { validateLargeSettlement, validateReceipt } from "rovlo-contract";
import { openDatabase, getObligation, listSettleableObligations } from "../dist/db.js";
import { buildReceipt, largeSettlementView } from "../dist/ledger.js";
import { Reconciler } from "../dist/reconciler.js";

const CHAIN = "0x" + "11".repeat(32);
const HASH = "0x" + "bb".repeat(32);
const ASSET = { code: "RVD", decimals: 8 };
const ASSET_JSON = JSON.stringify(ASSET);
const HUB = "03" + "22".repeat(32);
const PAYEE = "03" + "33".repeat(32);
const OUT1 = "0x" + "01".repeat(36);
const OUT2 = "0x" + "02".repeat(36);
const NOW = "2026-12-15T09:00:00.000Z";

function seed() {
  const db = openDatabase(":memory:");
  const terms = JSON.stringify({
    cadence: "per_sale",
    supplierShareBps: 6000,
    floatProtectionBaseUnits: "0",
    graceDays: 0,
    disputeWindowHours: 48,
  });
  db.prepare(
    `INSERT INTO relationships (id, supplier_id, retailer_id, status, terms_json, supplier_confirmed,
       retailer_confirmed, terms_version, version, created_at)
     VALUES ('rel_1', 'mer_sup', 'mer_ret', 'Active', ?, 1, 1, 1, 1, ?)`,
  ).run(terms, NOW);
  db.prepare(
    `INSERT INTO advances (id, relationship_id, description, amount_base_units, asset_json, status,
       due_at, confirmed_at, dispute_reason, created_at)
     VALUES ('adv_1', 'rel_1', 'Stock', '10000000000', ?, 'Confirmed', ?, ?, NULL, ?)`,
  ).run(ASSET_JSON, NOW, NOW, NOW);
  // 15 RVD already repaid, 85 RVD owed across two shares.
  const rows = [
    ["obl_done", "sale_done", "1500000000", "Settled"],
    ["obl_1", "sale_1", "6000000000", "Due"],
    ["obl_2", "sale_2", "2500000000", "Pending"],
  ];
  for (const [id, saleId, amount, state] of rows) {
    db.prepare(
      `INSERT INTO sales (id, till_id, relationship_id, amount_base_units, asset_json, description, status,
         payment_method, receiving, invoice, payment_hash, invoice_expires_at, version, created_at, paid_at)
       VALUES (?, 'till_1', 'rel_1', ?, ?, NULL, 'Paid', 'fiber', 'backend', 'fibt', ?, NULL, 2, ?, ?)`,
    ).run(saleId, amount, ASSET_JSON, "0x" + "aa".repeat(32), NOW, NOW);
    const proof =
      state === "Settled"
        ? JSON.stringify({
            paymentHash: "0x" + "cc".repeat(32),
            preimageRevealed: true,
            amountBaseUnits: amount,
            assetCode: "RVD",
            chainHash: CHAIN,
            recipientRole: "supplier",
            settledAt: NOW,
          })
        : null;
    db.prepare(
      `INSERT INTO obligations (id, relationship_id, sale_id, amount_base_units, asset_json, state,
         pending_reason, settlement_payment_hash, settlement_proof_json, reversal_reason, due_at,
         terms_version, version, created_at)
       VALUES (?, 'rel_1', ?, ?, ?, ?, ?, ?, ?, NULL, ?, 1, 1, ?)`,
    ).run(
      id, saleId, amount, ASSET_JSON, state,
      state === "Pending" ? "waiting" : null,
      state === "Settled" ? "0x" + "cc".repeat(32) : null,
      proof, NOW, NOW,
    );
  }
  const relationship = db.prepare("SELECT * FROM relationships WHERE id = 'rel_1'").get();
  return { db, relationship };
}

const PARTS = [
  {
    amountBaseUnits: "3000000000",
    hops: [
      { targetPubkey: HUB, channelOutpoint: OUT1, amountReceivedBaseUnits: "3002000000" },
      { targetPubkey: PAYEE, channelOutpoint: OUT2, amountReceivedBaseUnits: "3000000000" },
    ],
  },
  {
    amountBaseUnits: "3000000000",
    hops: [{ targetPubkey: PAYEE, channelOutpoint: OUT1, amountReceivedBaseUnits: "3000000000" }],
  },
  {
    amountBaseUnits: "2500000000",
    hops: [{ targetPubkey: PAYEE, channelOutpoint: OUT2, amountReceivedBaseUnits: "2500000000" }],
  },
];

function fakeNodes({ invoiceStatus = "Paid", paymentStatus = "Success", paymentError, sendError } = {}) {
  const calls = { newInvoice: [], sendPayment: [] };
  const supplier = {
    async newInvoice(amount, udt, expiry, options) {
      calls.newInvoice.push({ amount, udt, expiry, options });
      return { invoice: "fibt-large", paymentHash: HASH };
    },
    async getInvoice() {
      return { status: invoiceStatus, invoice: "fibt-large", paymentHash: HASH };
    },
    async cancelInvoice() {},
  };
  const merchant = {
    async sendPayment(invoice, maxFee, options) {
      calls.sendPayment.push({ invoice, maxFee, options });
      if (sendError) throw new Error(sendError);
      return {
        paymentHash: HASH,
        status: paymentStatus,
        feeBaseUnits: "5500000",
        ...(paymentError ? { error: paymentError } : {}),
        parts: PARTS,
      };
    },
    async getPayment() {
      return {
        paymentHash: HASH,
        status: paymentStatus,
        feeBaseUnits: "5500000",
        ...(paymentError ? { error: paymentError } : {}),
        parts: PARTS,
      };
    },
  };
  return { calls, supplier, merchant };
}

function reconciler(db, nodes) {
  return new Reconciler({
    db,
    merchant: nodes.merchant,
    supplier: nodes.supplier,
    hub: nodes.supplier,
    chainHash: async () => CHAIN,
    config: {
      reconcileIntervalMs: 1000,
      settlementEnabled: true,
      settlementMaxAttempts: 5,
      invoiceExpirySeconds: 3600,
      settlementMaxFeeBaseUnits: "1000000",
      settlementMaxParts: 12,
    },
  });
}

test("ready view names the full amount owed with real figures", () => {
  const { db, relationship } = seed();
  const view = largeSettlementView(db, relationship, 12);
  assert.equal(view.state, "ready");
  assert.equal(view.amountBaseUnits, "8500000000");
  assert.equal(view.obligationCount, 2);
  assert.equal(view.advanceTotalBaseUnits, "10000000000");
  assert.equal(view.alreadyRepaidBaseUnits, "1500000000");
  assert.equal(view.stillOwedAfterBaseUnits, "0");
  assert.equal(view.settlement, null);
  assert.deepEqual(validateLargeSettlement(view), []);
});

test("settled only on supplier confirmation, total fee and parts recorded", async () => {
  const { db, relationship } = seed();
  const nodes = fakeNodes();
  const record = await reconciler(db, nodes).attemptLargeSettlement(relationship);
  assert.equal(record.status, "settled");
  assert.deepEqual(nodes.calls.newInvoice[0].options, { allowMpp: true }, "native supplier invoice allows multi-part");
  assert.equal(nodes.calls.newInvoice[0].amount, "8500000000");
  assert.deepEqual(nodes.calls.sendPayment[0].options, { maxParts: 12 }, "payer sends with a part limit");
  assert.equal(getObligation(db, "obl_1").state, "Settled");
  assert.equal(getObligation(db, "obl_2").state, "Settled");

  const view = largeSettlementView(db, relationship, 12);
  assert.equal(view.state, "settled");
  assert.equal(view.settlement.supplierConfirmed, true);
  assert.equal(view.settlement.totalFeeBaseUnits, "5500000");
  assert.equal(view.settlement.parts.length, 3);
  assert.deepEqual(validateLargeSettlement(view), []);

  const sale = db.prepare("SELECT * FROM sales WHERE id = 'sale_1'").get();
  const receipt = buildReceipt(db, sale, CHAIN);
  assert.equal(receipt.obligation.largeSettlement.totalFeeBaseUnits, "5500000");
  assert.equal(receipt.obligation.largeSettlement.partCount, 3);
  assert.equal(receipt.obligation.settlementFeeBaseUnits, undefined, "no per-share fee invented");
  assert.deepEqual(validateReceipt(receipt), []);
});

test("partial settles nothing and locks the shares", async () => {
  const { db, relationship } = seed();
  const nodes = fakeNodes({
    invoiceStatus: "Open",
    paymentStatus: "Inflight",
    paymentError: "TemporaryChannelFailure: no liquidity on this route",
  });
  const record = await reconciler(db, nodes).attemptLargeSettlement(relationship);
  assert.equal(record.status, "sending");
  assert.equal(getObligation(db, "obl_1").state, "Pending");
  const view = largeSettlementView(db, relationship, 12);
  assert.equal(view.state, "partial");
  assert.equal(view.settlement.supplierConfirmed, false);
  assert.equal(view.settlement.totalFeeBaseUnits, undefined);
  assert.deepEqual(validateLargeSettlement(view), []);
  const settleable = listSettleableObligations(db, new Date().toISOString());
  assert.equal(settleable.length, 0, "locked shares stay out of single settlement");
});

test("failed payment releases every share, nothing settled", async () => {
  const { db, relationship } = seed();
  const nodes = fakeNodes({
    invoiceStatus: "Open",
    paymentStatus: "Failed",
    paymentError: "no path found",
  });
  const record = await reconciler(db, nodes).attemptLargeSettlement(relationship);
  assert.equal(record.status, "failed");
  assert.equal(getObligation(db, "obl_1").state, "Pending");
  const view = largeSettlementView(db, relationship, 12);
  assert.equal(view.state, "failed");
  assert.equal(view.amountBaseUnits, "8500000000");
  assert.deepEqual(validateLargeSettlement(view), []);
});

test("cancelled invoice state releases every share", async () => {
  const { db, relationship } = seed();
  const nodes = fakeNodes({ invoiceStatus: "Open", paymentStatus: "Inflight" });
  const rec = reconciler(db, nodes);
  const record = await rec.attemptLargeSettlement(relationship);
  assert.equal(record.status, "sending");
  // The supplier invoice is cancelled on the node; the next
  // reconciliation reads that evidence and closes the record.
  nodes.supplier.getInvoice = async () => ({ status: "Cancelled", invoice: "fibt-large", paymentHash: HASH });
  // Closing also needs payment-side proof it never landed.
  nodes.merchant.getPayment = async () => ({ paymentHash: HASH, status: "Failed", feeBaseUnits: "0", parts: [] });
  await rec.tick();
  const view = largeSettlementView(db, relationship, 12);
  assert.equal(view.state, "cancelled");
  assert.equal(getObligation(db, "obl_1").state, "Pending");
  assert.deepEqual(validateLargeSettlement(view), []);
});

test("a second large settlement never double-pays while one sends", async () => {
  const { db, relationship } = seed();
  const nodes = fakeNodes({ invoiceStatus: "Open", paymentStatus: "Inflight" });
  const rec = reconciler(db, nodes);
  const first = await rec.attemptLargeSettlement(relationship);
  assert.ok(first);
  const second = await rec.attemptLargeSettlement(relationship);
  assert.equal(second, null);
  assert.equal(nodes.calls.sendPayment.length, 1);
});

test("expired invoice with absent payment after quiet period releases shares", async () => {
  const { db, relationship } = seed();
  const nodes = fakeNodes({ invoiceStatus: "Open", paymentStatus: "Inflight" });
  const rec = reconciler(db, nodes);
  const record = await rec.attemptLargeSettlement(relationship);
  assert.equal(record.status, "sending");
  nodes.supplier.getInvoice = async () => ({ status: "Expired", invoice: "fibt-large", paymentHash: HASH });
  nodes.merchant.getPayment = async () => { throw new Error("payment not found"); };
  await rec.tick();
  assert.equal(largeSettlementView(db, relationship, 12).state, "sending", "absence before the quiet period closes nothing");
  const old = new Date(Date.now() - 11 * 60000).toISOString();
  db.prepare("UPDATE large_settlements SET updated_at = ?").run(old);
  await rec.tick();
  assert.equal(largeSettlementView(db, relationship, 12).state, "cancelled");
  assert.equal(getObligation(db, "obl_1").state, "Pending");
  assert.ok(listSettleableObligations(db, new Date().toISOString()).length > 0, "shares are released for a fresh attempt");
});
