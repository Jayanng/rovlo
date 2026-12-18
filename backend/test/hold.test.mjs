// Hold invoice: a supplier advance held until the retailer
// confirms stock, inside a short confirmation window in
// hours. Rovlo holds the release key, so it is
// operator-trusted, not trustless escrow. Expiry and cancel
// return the funds to the supplier, a dispute keeps them
// held, and release opens the advance.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { validateHold } from "rovlo-contract";
import { openDatabase, latestHold } from "../dist/db.js";
import { holdView } from "../dist/ledger.js";
import { Reconciler } from "../dist/reconciler.js";

const ASSET = { code: "RVD", decimals: 8 };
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
    `INSERT INTO merchants (id, name, email, password_hash, created_at)
     VALUES ('mer_sup', 'Example Supplier Co.', 'sup@example.test', 'x', ?),
            ('mer_ret', 'Example Retail Shop', 'ret@example.test', 'x', ?)`,
  ).run(NOW, NOW);
  db.prepare(
    `INSERT INTO relationships (id, supplier_id, retailer_id, status, terms_json, supplier_confirmed,
       retailer_confirmed, terms_version, version, created_at)
     VALUES ('rel_1', 'mer_sup', 'mer_ret', 'Active', ?, 1, 1, 1, 1, ?)`,
  ).run(terms, NOW);
  const relationship = db.prepare("SELECT * FROM relationships WHERE id = 'rel_1'").get();
  return { db, relationship };
}

// Scripted nodes: the merchant node holds the invoice, the
// supplier node pays it. Invoice state moves Open, Received,
// then Paid on settle or Cancelled on cancel, exactly as the
// live node answered in the throwaway proof.
function fakeNodes() {
  const state = { invoiceStatus: "Open", payerStatus: "Created", settledWith: null, cancelled: 0 };
  const merchant = {
    async newHoldInvoice(amount, paymentHash) {
      state.paymentHash = paymentHash;
      return { invoice: "fibt-hold", paymentHash };
    },
    async getInvoice() {
      return { status: state.invoiceStatus, invoice: "fibt-hold", paymentHash: state.paymentHash };
    },
    async settleInvoice(paymentHash, preimage) {
      const hash = "0x" + createHash("sha256").update(Buffer.from(preimage.slice(2), "hex")).digest("hex");
      if (hash !== paymentHash) throw new Error("Hash mismatch");
      state.settledWith = preimage;
      state.invoiceStatus = "Paid";
      state.payerStatus = "Success";
    },
    async cancelInvoice() {
      state.cancelled += 1;
      state.invoiceStatus = "Cancelled";
      state.payerStatus = "Failed";
    },
  };
  const supplier = {
    async sendPayment() {
      state.invoiceStatus = "Received";
      state.payerStatus = "Inflight";
      return { paymentHash: state.paymentHash, status: "Created", feeBaseUnits: "1000000" };
    },
    async getPayment() {
      return { paymentHash: state.paymentHash, status: state.payerStatus, feeBaseUnits: "0" };
    },
  };
  return { merchant, supplier, state };
}

function reconciler(db, nodes) {
  return new Reconciler({
    db,
    merchant: nodes.merchant,
    supplier: nodes.supplier,
    hub: {},
    chainHash: async () => "0x" + "11".repeat(32),
    config: {
      settlementEnabled: true,
      settlementMaxFeeBaseUnits: "1000000",
      settlementMaxParts: 12,
      keysendMaxBaseUnits: "1000000000",
      holdMaxBaseUnits: "100000000000",
      holdDefaultWindowHours: 6,
      invoiceExpirySeconds: 3600,
      reconcileIntervalMs: 1000,
    },
  });
}

async function heldHold() {
  const { db, relationship } = seed();
  const nodes = fakeNodes();
  const rec = reconciler(db, nodes);
  const created = await rec.createHold(relationship, "10000000000", 6, JSON.stringify(ASSET), "mer_ret");
  assert.equal(created.status, "funding");
  const funded = await rec.fundHold(relationship, "mer_sup");
  assert.equal(funded.status, "held");
  return { db, relationship, nodes, rec };
}

test("hold funds, holds, releases on confirmation, and opens the advance", async () => {
  const { db, relationship, nodes, rec } = await heldHold();
  const view = holdView(db, relationship, "100000000000", 6);
  assert.equal(view.state, "held");
  assert.equal(view.hold.operatorTrusted, true);
  assert.equal(view.hold.releaseKeyHolder, "Rovlo");
  assert.equal(view.hold.windowHours, 6);
  assert.equal(view.supplierShareBps, 6000);
  assert.deepEqual(validateHold(view), []);
  assert.ok(!JSON.stringify(view).includes(latestHold(db, "rel_1").release_preimage),
    "the release key never leaves the server");

  const released = await rec.confirmHold(relationship, "mer_ret");
  assert.equal(released.status, "released");
  assert.ok(released.advance_id);
  assert.ok(nodes.state.settledWith, "release revealed the preimage to the node");
  const advance = db.prepare("SELECT * FROM advances WHERE id = ?").get(released.advance_id);
  assert.equal(advance.status, "Confirmed");
  assert.equal(advance.amount_base_units, "10000000000");
  const after = holdView(db, relationship, "100000000000", 6);
  assert.equal(after.state, "released");
  assert.deepEqual(validateHold(after), []);
});

test("cancel before funding locks nothing and creates no debt", async () => {
  const { db, relationship } = seed();
  const nodes = fakeNodes();
  const rec = reconciler(db, nodes);
  await rec.createHold(relationship, "10000000000", 6, JSON.stringify(ASSET), "mer_ret");
  const cancelled = await rec.cancelHold(relationship, "mer_ret");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.funded_at, null);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM advances").get().n, 0);
});

test("cancel while held returns the funds to the supplier", async () => {
  const { db, relationship, nodes, rec } = await heldHold();
  const cancelled = await rec.cancelHold(relationship, "mer_ret");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(nodes.state.invoiceStatus, "Cancelled");
  assert.equal(nodes.state.payerStatus, "Failed");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM advances").get().n, 0);
});

test("dispute keeps the funds held and release still works after it", async () => {
  const { db, relationship, rec } = await heldHold();
  const disputed = rec.disputeHold(relationship, "Delivery is short.", "mer_ret");
  assert.equal(disputed.status, "dispute");
  const view = holdView(db, relationship, "100000000000", 6);
  assert.equal(view.state, "dispute");
  assert.deepEqual(validateHold(view), []);
  const released = await rec.confirmHold(relationship, "mer_ret");
  assert.equal(released.status, "released");
});

test("an unconfirmed hold expires and returns when the window runs out", async () => {
  const { db, relationship, nodes, rec } = await heldHold();
  db.prepare("UPDATE hold_invoices SET expires_at = ? WHERE relationship_id = 'rel_1'")
    .run(new Date(Date.now() - 1000).toISOString());
  await rec.tick();
  const row = latestHold(db, "rel_1");
  assert.equal(row.status, "expired");
  assert.equal(nodes.state.invoiceStatus, "Cancelled");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM advances").get().n, 0);
  const view = holdView(db, relationship, "100000000000", 6);
  assert.equal(view.state, "expired");
  assert.deepEqual(validateHold(view), []);
});

test("a second hold cannot open while one is live", async () => {
  const { relationship, rec } = await heldHold();
  const second = await rec.createHold(relationship, "5000000000", 6, JSON.stringify(ASSET), "mer_ret");
  assert.equal(second, null);
});

test("empty hold view leads with the terms", () => {
  const { db, relationship } = seed();
  const view = holdView(db, relationship, "100000000000", 6);
  assert.equal(view.state, "terms");
  assert.equal(view.hold, null);
  assert.equal(view.defaultWindowHours, 6);
  assert.deepEqual(validateHold(view), []);
});
