// The receipt settlement fee and route: both come only from the
// settled attempt whose payment hash matches the settlement
// proof. An attempt that recorded no route leaves the route
// absent, an attempt that recorded no fee leaves the fee absent
// (never zero), and nothing is shown before settlement.

import assert from "node:assert/strict";
import test from "node:test";

import { validateReceipt } from "rovlo-contract";
import { openDatabase } from "../dist/db.js";
import { buildReceipt } from "../dist/ledger.js";

const CHAIN = "0x" + "11".repeat(32);
const SALE_HASH = "0x" + "aa".repeat(32);
const SETTLE_HASH = "0x" + "bb".repeat(32);
const OTHER_HASH = "0x" + "cc".repeat(32);
const HUB = "03" + "22".repeat(32);
const PAYEE = "03" + "33".repeat(32);
const OUTPOINT_1 = "0x" + "01".repeat(36);
const OUTPOINT_2 = "0x" + "02".repeat(36);
const ASSET = JSON.stringify({ code: "RVD", decimals: 8 });

function seed({ obligationState = "Settled", attempts = [] } = {}) {
  const db = openDatabase(":memory:");
  const sale = {
    id: "sale_1",
    till_id: "till_1",
    relationship_id: "rel_1",
    amount_base_units: "500000000",
    asset_json: ASSET,
    description: null,
    status: "Paid",
    payment_method: "fiber",
    receiving: "backend",
    invoice: "fibt-invoice",
    payment_hash: SALE_HASH,
    invoice_expires_at: null,
    version: 2,
    created_at: "2026-12-14T09:00:00.000Z",
    paid_at: "2026-12-14T09:00:10.000Z",
  };
  db.prepare(
    `INSERT INTO sales (id, till_id, relationship_id, amount_base_units, asset_json, description, status,
       payment_method, receiving, invoice, payment_hash, invoice_expires_at, version, created_at, paid_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sale.id, sale.till_id, sale.relationship_id, sale.amount_base_units, sale.asset_json, sale.description,
    sale.status, sale.payment_method, sale.receiving, sale.invoice, sale.payment_hash, sale.invoice_expires_at,
    sale.version, sale.created_at, sale.paid_at,
  );
  const proof = {
    paymentHash: SETTLE_HASH,
    preimageRevealed: true,
    amountBaseUnits: "300000000",
    assetCode: "RVD",
    chainHash: CHAIN,
    recipientRole: "supplier",
    settledAt: "2026-12-14T09:01:00.000Z",
  };
  db.prepare(
    `INSERT INTO obligations (id, relationship_id, sale_id, amount_base_units, asset_json, state, pending_reason,
       settlement_payment_hash, settlement_proof_json, reversal_reason, due_at, terms_version, version, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "obl_1", "rel_1", "sale_1", "300000000", ASSET, obligationState,
    obligationState === "Pending" ? "waiting" : null,
    obligationState === "Settled" ? SETTLE_HASH : null,
    obligationState === "Settled" ? JSON.stringify(proof) : null,
    null, "2026-12-14T09:00:10.000Z", 1, 2, "2026-12-14T09:00:10.000Z",
  );
  attempts.forEach((attempt, index) => {
    db.prepare(
      `INSERT INTO settlement_attempts (id, obligation_id, invoice, payment_hash, status, fee_base_units,
         route_json, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `stl_${index}`, "obl_1", "fibt-invoice", attempt.paymentHash, attempt.status,
      attempt.fee ?? null, attempt.route ? JSON.stringify(attempt.route) : null, null,
      "2026-12-14T09:00:20.000Z", "2026-12-14T09:01:00.000Z",
    );
  });
  return { db, sale };
}

const ROUTE = [
  { targetPubkey: HUB, channelOutpoint: OUTPOINT_1, amountReceivedBaseUnits: "300300000" },
  { targetPubkey: PAYEE, channelOutpoint: OUTPOINT_2, amountReceivedBaseUnits: "300000000" },
];

test("fee and hops come from the settled attempt matching the proof hash", () => {
  const { db, sale } = seed({
    attempts: [
      { paymentHash: OTHER_HASH, status: "settled", fee: "999999", route: ROUTE },
      { paymentHash: SETTLE_HASH, status: "failed", fee: "888888", route: ROUTE },
      { paymentHash: SETTLE_HASH, status: "settled", fee: "300000", route: ROUTE },
    ],
  });
  const receipt = buildReceipt(db, sale, CHAIN);
  assert.equal(receipt.feeBaseUnits, "0", "the sale leg fee stays its own field");
  assert.equal(receipt.obligation.settlementFeeBaseUnits, "300000");
  assert.deepEqual(receipt.obligation.settlementHops, [
    { ...ROUTE[0], feeBaseUnits: "300000" },
    { ...ROUTE[1], feeBaseUnits: "0" },
  ]);
  assert.deepEqual(validateReceipt(receipt), []);
});

test("an absent route is not recorded and an absent fee is never zero", () => {
  const noRoute = seed({ attempts: [{ paymentHash: SETTLE_HASH, status: "settled", fee: "300000" }] });
  const receiptA = buildReceipt(noRoute.db, noRoute.sale, CHAIN);
  assert.equal(receiptA.obligation.settlementFeeBaseUnits, "300000");
  assert.equal(receiptA.obligation.settlementHops, undefined);
  assert.deepEqual(validateReceipt(receiptA), []);

  const noFee = seed({ attempts: [{ paymentHash: SETTLE_HASH, status: "settled", route: ROUTE }] });
  const receiptB = buildReceipt(noFee.db, noFee.sale, CHAIN);
  assert.equal(receiptB.obligation.settlementFeeBaseUnits, undefined, "an unrecorded fee stays absent");
  assert.deepEqual(receiptB.obligation.settlementHops, ROUTE, "hops stand without invented per-hop fees");
  assert.deepEqual(validateReceipt(receiptB), []);
});

test("hop fees that do not add up to the attempt fee are not attached", () => {
  const { db, sale } = seed({
    attempts: [{ paymentHash: SETTLE_HASH, status: "settled", fee: "123456", route: ROUTE }],
  });
  const receipt = buildReceipt(db, sale, CHAIN);
  assert.equal(receipt.obligation.settlementFeeBaseUnits, "123456");
  assert.deepEqual(receipt.obligation.settlementHops, ROUTE);
  assert.deepEqual(validateReceipt(receipt), []);
});

test("nothing settlement-side shows before the obligation settles", () => {
  const { db, sale } = seed({
    obligationState: "Pending",
    attempts: [{ paymentHash: SETTLE_HASH, status: "inflight", fee: "300000", route: ROUTE }],
  });
  const receipt = buildReceipt(db, sale, CHAIN);
  assert.equal(receipt.obligation.settlementFeeBaseUnits, undefined);
  assert.equal(receipt.obligation.settlementHops, undefined);
  assert.deepEqual(validateReceipt(receipt), []);
});
