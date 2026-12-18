// Keysend payout: a small direct payment to a supplier node
// public key, no invoice, single route. Evidence is the
// payment hash plus the payer balance change. A recipient
// confirmation is never claimed, because keysend has none.

import assert from "node:assert/strict";
import test from "node:test";

import { validateKeysend } from "rovlo-contract";
import { openDatabase } from "../dist/db.js";
import { keysendView } from "../dist/ledger.js";
import { Reconciler } from "../dist/reconciler.js";

const HASH = "0x" + "bb".repeat(32);
const TARGET = "02" + "ab".repeat(32);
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

function fakeMerchant({ status = "Success", error, sendError, balances = ["1000000000", "699000000"] } = {}) {
  const calls = [];
  let balanceReads = 0;
  return {
    calls,
    async sendKeysend(target, amount, udt, maxFee) {
      calls.push({ target, amount, udt, maxFee });
      if (sendError) throw new Error(sendError);
      return { paymentHash: HASH, status, feeBaseUnits: "1000000", error };
    },
    async getPayment() {
      return { paymentHash: HASH, status, feeBaseUnits: "1000000", error };
    },
    async assetBalanceBaseUnits() {
      const value = balances[Math.min(balanceReads, balances.length - 1)];
      balanceReads += 1;
      return value;
    },
  };
}

function reconciler(db, merchant) {
  return new Reconciler({
    db,
    merchant,
    supplier: {},
    hub: {},
    chainHash: async () => "0x" + "11".repeat(32),
    config: {
      settlementEnabled: true,
      settlementMaxFeeBaseUnits: "1000000",
      settlementMaxParts: 12,
      keysendMaxBaseUnits: "1000000000",
      invoiceExpirySeconds: 3600,
      reconcileIntervalMs: 1000,
    },
  });
}

test("sent keysend records hash, fee, and balance change, never recipient confirmation", async () => {
  const { db, relationship } = seed();
  const merchant = fakeMerchant();
  const row = await reconciler(db, merchant).attemptKeysend(
    relationship, TARGET, "300000000", JSON.stringify(ASSET), "mer_ret",
  );
  assert.equal(row.status, "sent");
  assert.equal(row.payment_hash, HASH);
  assert.equal(row.fee_base_units, "1000000");
  assert.equal(row.balance_before_base_units, "1000000000");
  assert.equal(row.balance_after_base_units, "699000000");
  assert.equal(merchant.calls.length, 1);
  assert.equal(merchant.calls[0].target, TARGET);
  const view = keysendView(db, relationship, "1000000000", TARGET);
  assert.equal(view.state, "sent");
  assert.equal(view.payout.recipientConfirmed, false);
  assert.equal(view.supplierName, "Example Supplier Co.");
  assert.deepEqual(validateKeysend(view), []);
  const audit = db.prepare("SELECT type FROM audit_events ORDER BY created_at, rowid").all();
  assert.deepEqual(audit.map((a) => a.type), ["keysend.created", "keysend.sent"]);
});

test("failed keysend records the route failure and no fee", async () => {
  const { db, relationship } = seed();
  const merchant = fakeMerchant({ status: "Failed", error: "no path found", balances: ["1000000000", "1000000000"] });
  const row = await reconciler(db, merchant).attemptKeysend(
    relationship, TARGET, "300000000", JSON.stringify(ASSET), "mer_ret",
  );
  assert.equal(row.status, "failed");
  assert.equal(row.fee_base_units, null);
  const view = keysendView(db, relationship, "1000000000");
  assert.equal(view.state, "failed");
  assert.equal(view.payout.feeBaseUnits, undefined);
  assert.deepEqual(validateKeysend(view), []);
});

test("route-build refusal closes as failed with nothing taken", async () => {
  const { db, relationship } = seed();
  const merchant = fakeMerchant({
    sendError: "Build payment route error: Failed to build route, PathFind error: no path found",
    balances: ["1000000000", "1000000000"],
  });
  const row = await reconciler(db, merchant).attemptKeysend(
    relationship, TARGET, "300000000", JSON.stringify(ASSET), "mer_ret",
  );
  assert.equal(row.status, "failed");
  assert.equal(row.payment_hash, null);
  assert.equal(row.balance_after_base_units, "1000000000");
  assert.equal(row.balance_before_base_units, "1000000000");
});

test("a second keysend cannot send while one is sending", async () => {
  const { db, relationship } = seed();
  const merchant = fakeMerchant({ status: "Inflight" });
  const rec = reconciler(db, merchant);
  const first = await rec.attemptKeysend(relationship, TARGET, "300000000", JSON.stringify(ASSET), "mer_ret");
  assert.equal(first.status, "sending");
  const second = await rec.attemptKeysend(relationship, TARGET, "300000000", JSON.stringify(ASSET), "mer_ret");
  assert.equal(second, null);
  assert.equal(merchant.calls.length, 1);
});

test("sending keysend reconciles to sent from the payer record", async () => {
  const { db, relationship } = seed();
  const merchant = fakeMerchant({ status: "Inflight" });
  const rec = reconciler(db, merchant);
  await rec.attemptKeysend(relationship, TARGET, "300000000", JSON.stringify(ASSET), "mer_ret");
  merchant.getPayment = async () => ({ paymentHash: HASH, status: "Success", feeBaseUnits: "1000000" });
  await rec.tick();
  const view = keysendView(db, relationship, "1000000000");
  assert.equal(view.state, "sent");
  assert.equal(view.payout.feeBaseUnits, "1000000");
  assert.deepEqual(validateKeysend(view), []);
});

test("empty keysend view leads with the form", () => {
  const { db, relationship } = seed();
  const view = keysendView(db, relationship, "1000000000", TARGET);
  assert.equal(view.state, "form");
  assert.equal(view.payout, null);
  assert.equal(view.supplierNodePubkey, TARGET);
  assert.deepEqual(validateKeysend(view), []);
});
