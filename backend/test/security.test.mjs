// Refusal checks for the money-moving routes. Keysend sending
// and shop-node refunds stay off until each payment can be bound
// to the party it belongs to, a settlement retry holds to the
// same checks as the background tick, sign-in answers are never
// stored for replay, and a malformed path answers 400 instead
// of ending the process. The HTTP checks run the built backend
// against a seeded database with no Fiber node answering, which
// also proves the refusals land before any node call.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import * as ccc from "@ckb-ccc/core";
import { openDatabase } from "../dist/db.js";
import { createSession } from "../dist/auth.js";
import { obligationView, relationshipAsset } from "../dist/ledger.js";
import { Reconciler, settlementMaxFeeForAmount, settlementRetryStarted } from "../dist/reconciler.js";
import { RateLimiter } from "../dist/ratelimit.js";

process.env.NO_PROXY = "127.0.0.1,localhost";

const PORT = 18801;
const BASE = `http://127.0.0.1:${PORT}`;
const RVD = {
  code: "RVD",
  decimals: 8,
  udtTypeScript: {
    codeHash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
    hashType: "type",
    args: "0x3317ed02a56e10fdd29bfb9bb687c9976e4eacbc59da9d4185420b8e3725370c00000000",
  },
};
const NOW = new Date().toISOString();
const FUTURE = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
const PAST = new Date(Date.now() - 60 * 60 * 1000).toISOString();
const OLD = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

let scratchDir;
let dbPath;
let server;
let retailerToken;

function seedDatabase(path) {
  const db = openDatabase(path);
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
  db.prepare("INSERT INTO tills (id, merchant_id, label, created_at) VALUES ('till_1', 'mer_ret', 'Counter', ?)").run(NOW);
  const sale = db.prepare(
    `INSERT INTO sales (id, till_id, relationship_id, amount_base_units, asset_json, description, status,
       payment_method, receiving, invoice, payment_hash, invoice_expires_at, version, created_at, paid_at)
     VALUES (?, 'till_1', 'rel_1', '500000000', ?, NULL, 'Paid', 'fiber', ?, NULL, NULL, NULL, 1, ?, ?)`,
  );
  sale.run("sale_backend", JSON.stringify(RVD), "backend", NOW, NOW);
  sale.run("sale_app", JSON.stringify(RVD), "app-held", NOW, NOW);
  db.prepare(
    `INSERT INTO obligations (id, relationship_id, sale_id, amount_base_units, asset_json, state, pending_reason,
       settlement_payment_hash, settlement_proof_json, reversal_reason, due_at, terms_version, version, created_at)
     VALUES ('obl_future', 'rel_1', 'sale_backend', '300000000', ?, 'Due', NULL, NULL, NULL, NULL, ?, 1, 1, ?)`,
  ).run(JSON.stringify(RVD), FUTURE, NOW);
  // Waiting shares whose retry must name why nothing was sent:
  // at the attempt cap, already in flight, and inside the wait
  // after a failed attempt. None of them can dispatch, so the
  // background tick leaves each exactly as seeded.
  const waiting = db.prepare(
    `INSERT INTO obligations (id, relationship_id, sale_id, amount_base_units, asset_json, state, pending_reason,
       settlement_payment_hash, settlement_proof_json, reversal_reason, due_at, terms_version, version, created_at)
     VALUES (?, 'rel_1', 'sale_backend', '300000000', ?, 'Pending', ?, NULL, NULL, NULL, ?, 1, 1, ?)`,
  );
  waiting.run("obl_capped", JSON.stringify(RVD), "Settlement needs attention after repeated failures.", PAST, NOW);
  waiting.run("obl_inflight", JSON.stringify(RVD), "Payment sent, waiting for the supplier side to confirm.", PAST, NOW);
  waiting.run("obl_backoff", JSON.stringify(RVD), "The supplier payment service is unreachable right now.", PAST, NOW);
  const attemptRow = db.prepare(
    `INSERT INTO settlement_attempts (id, obligation_id, invoice, payment_hash, status, fee_base_units,
       route_json, error, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?, NULL, NULL, ?, ?, ?)`,
  );
  for (let i = 0; i < 5; i += 1) {
    attemptRow.run(`stl_capped_${i}`, "obl_capped", null, "failed", "node unreachable", NOW, NOW);
  }
  attemptRow.run("stl_inflight", "obl_inflight", "0x" + "ef".repeat(32), "inflight", null, NOW, NOW);
  const backoffUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  attemptRow.run("stl_backoff", "obl_backoff", null, "failed", "node unreachable", NOW, backoffUntil);
  // A settled share and a share locked inside a sending large
  // settlement: both retry refusals name their reason.
  db.prepare(
    `INSERT INTO obligations (id, relationship_id, sale_id, amount_base_units, asset_json, state, pending_reason,
       settlement_payment_hash, settlement_proof_json, reversal_reason, due_at, terms_version, version, created_at)
     VALUES ('obl_settled', 'rel_1', 'sale_backend', '300000000', ?, 'Settled', NULL, NULL, NULL, NULL, ?, 1, 1, ?)`,
  ).run(JSON.stringify(RVD), PAST, NOW);
  waiting.run("obl_large", JSON.stringify(RVD), "Payment sent, waiting for the supplier side to confirm.", PAST, NOW);
  db.prepare(
    `INSERT INTO large_settlements (id, relationship_id, amount_base_units, asset_json, invoice, payment_hash,
       status, fee_base_units, parts_json, max_parts, payer_status, invoice_status, error, created_at, updated_at, settled_at)
     VALUES ('lgs_1', 'rel_1', '300000000', ?, 'fibt1largeinvoice', ?, 'sending', NULL, NULL, 12, NULL, NULL, NULL, ?, ?, NULL)`,
  ).run(JSON.stringify(RVD), "0x" + "ab".repeat(32), NOW, NOW);
  db.prepare(
    "INSERT INTO large_settlement_items (settlement_id, obligation_id, amount_base_units) VALUES ('lgs_1', 'obl_large', '300000000')",
  ).run();
  // Stored answers from before the exclusions and the 24-hour
  // limit: an auth answer carrying a token, an answer past the
  // limit, and one fresh answer that must survive startup.
  const stored = db.prepare(
    `INSERT INTO idempotency_keys (key, principal_id, endpoint, fingerprint, response_status, response_json, created_at)
     VALUES (?, 'public', ?, 'fingerprint', 200, ?, ?)`,
  );
  stored.run("key_auth", "POST /auth/wallet/verify", JSON.stringify({ token: "stored-session-token" }), NOW);
  stored.run("key_old", "POST /sales", JSON.stringify({ id: "sale_old" }), OLD);
  stored.run("key_fresh", "POST /sales", JSON.stringify({ id: "sale_fresh" }), NOW);
  retailerToken = createSession(db, "mer_ret");
  db.close();
}

async function startServer(port, extraEnv = {}) {
  const child = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env,
      PORT: String(port),
      ROVLO_DB_PATH: dbPath,
      NO_PROXY: "127.0.0.1,localhost",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stderr.on("data", (chunk) => { log += chunk; });
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/config`);
      if (response.ok) return child;
    } catch {
      // The server is still starting.
    }
    if (Date.now() > deadline) throw new Error(`Backend did not start. Log: ${log}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-security-"));
  dbPath = join(scratchDir, "rovlo.db");
  seedDatabase(dbPath);
  server = await startServer(PORT);
});

after(() => {
  server?.kill();
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
});

async function call(method, path, { body, token, headers = {} } = {}, base = BASE) {
  const response = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test("a malformed path answers 400 and the service keeps serving", async () => {
  const proof = await fetch(`${BASE}/proof/%E0%A4%A`);
  assert.equal(proof.status, 400);
  const proofBody = await proof.json();
  assert.equal(proofBody.error.code, "validation_error");

  const sale = await fetch(`${BASE}/sales/%E0%A4%A`, {
    headers: { Authorization: `Bearer ${retailerToken}` },
  });
  assert.equal(sale.status, 400);

  const after = await fetch(`${BASE}/config`);
  assert.equal(after.status, 200, "the process survived the malformed paths");
});

test("keysend sending is refused and past payouts stay readable", async () => {
  const refused = await call("POST", "/relationships/rel_1/keysend-payout", {
    token: retailerToken,
    body: { targetPubkey: "02" + "ab".repeat(32), amountBaseUnits: "100000000" },
  });
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.match(refused.body.error.message, /Keysend payouts are switched off/);

  const view = await call("GET", "/relationships/rel_1/keysend-payout", { token: retailerToken });
  assert.equal(view.status, 200, JSON.stringify(view.body));
  assert.equal(view.body.state, "form");
  assert.equal(view.body.payout, null);
});

test("shop-node refunds are refused for backend and app-held sales alike", async () => {
  const backend = await call("POST", "/sales/sale_backend/refund", {
    token: retailerToken,
    body: { invoice: "fibt1customerinvoice" },
  });
  assert.equal(backend.status, 409, JSON.stringify(backend.body));
  assert.match(backend.body.error.message, /cannot confirm this refund invoice belongs to the customer who paid/);
  assert.equal(backend.body.error.details.receiving, "backend");

  const appHeld = await call("POST", "/sales/sale_app/refund", {
    token: retailerToken,
    body: { invoice: "fibt1customerinvoice" },
  });
  assert.equal(appHeld.status, 409, JSON.stringify(appHeld.body));
  assert.match(appHeld.body.error.message, /paid into your own app-held channel/);
  assert.equal(appHeld.body.error.details.receiving, "app-held");

  for (const id of ["sale_backend", "sale_app"]) {
    const read = await call("GET", `/sales/${id}`, { token: retailerToken });
    assert.equal(read.body.status, "Paid", `${id} stays Paid on record`);
  }
});

test("a retry before the due date is refused with the due date named", async () => {
  const retry = await call("POST", "/obligations/obl_future/retry", {
    token: retailerToken,
    body: {},
  });
  assert.equal(retry.status, 409, JSON.stringify(retry.body));
  assert.match(retry.body.error.message, /not due yet/);
  assert.equal(retry.body.error.details.obligationState, "Due");
  assert.equal(retry.body.error.details.dueAt, FUTURE);
});

test("a retry while settlement is switched off is refused", async () => {
  const off = await startServer(18802, { ROVLO_SETTLEMENT_ENABLED: "0" });
  try {
    const retry = await call(
      "POST",
      "/obligations/obl_future/retry",
      { token: retailerToken, body: {} },
      "http://127.0.0.1:18802",
    );
    assert.equal(retry.status, 409, JSON.stringify(retry.body));
    assert.match(retry.body.error.message, /Settlement is switched off/);
  } finally {
    off.kill();
  }
});

test("a retry at the attempt cap is refused with the cap named", async () => {
  const retry = await call("POST", "/obligations/obl_capped/retry", {
    token: retailerToken,
    body: {},
  });
  assert.equal(retry.status, 409, JSON.stringify(retry.body));
  assert.equal(retry.body.error.details.reason, "settlement_attempt_cap");
  assert.equal(retry.body.error.details.attempts, 5);
  assert.match(retry.body.error.message, /attempt limit/);
});

test("a retry while a payment is in flight is refused with that named", async () => {
  const retry = await call("POST", "/obligations/obl_inflight/retry", {
    token: retailerToken,
    body: {},
  });
  assert.equal(retry.status, 409, JSON.stringify(retry.body));
  assert.equal(retry.body.error.details.reason, "settlement_inflight");
  assert.match(retry.body.error.message, /already in flight/);
});

test("a retry inside the wait after a failure is refused with the wait named", async () => {
  const retry = await call("POST", "/obligations/obl_backoff/retry", {
    token: retailerToken,
    body: {},
  });
  assert.equal(retry.status, 409, JSON.stringify(retry.body));
  assert.equal(retry.body.error.details.reason, "settlement_backoff");
  assert.ok(retry.body.error.details.retryAt, "the refusal names when the next try can go");
  assert.match(retry.body.error.message, /still waiting/);
});

test("the obligations list derives a waiting reason when none is stored", async () => {
  const listed = await call("GET", "/obligations?relationshipId=rel_1&limit=100", {
    token: retailerToken,
  });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const future = listed.body.items.find((item) => item.id === "obl_future");
  assert.ok(future, "the future share is listed");
  assert.match(future.pendingReason, /Not due until/, "a share not due yet says so in the list");
});

test("startup deletes stored auth answers and answers past 24 hours", () => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db.prepare("SELECT key, endpoint FROM idempotency_keys ORDER BY key").all();
  db.close();
  assert.deepEqual(
    rows.map((row) => row.key),
    ["key_fresh"],
    "only the fresh non-auth answer survives startup",
  );
});

test("wallet sign-in answers are never stored or replayed", async () => {
  const signer = new ccc.SignerCkbPrivateKey(
    new ccc.ClientPublicTestnet(),
    "0x" + randomBytes(32).toString("hex"),
  );
  async function proof() {
    const challenge = await call("POST", "/auth/wallet/challenge", { body: { purpose: "signin" } });
    assert.equal(challenge.status, 200, JSON.stringify(challenge.body));
    const sig = await signer.signMessage(challenge.body.message);
    return {
      challengeId: challenge.body.challengeId,
      address: await signer.getRecommendedAddress(),
      signature: { signature: sig.signature, identity: sig.identity, signType: sig.signType },
    };
  }
  const headers = { "Idempotency-Key": "wallet-signin-key" };
  const firstProof = await proof();
  const first = await call("POST", "/auth/wallet/verify", {
    body: { ...firstProof, name: "Security Wallet Shop" },
    headers,
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.ok(first.body.token);

  // The same body under the same key must not replay the stored
  // answer: the challenge is spent, so the repeat is refused
  // and no token comes back.
  const repeat = await call("POST", "/auth/wallet/verify", {
    body: { ...firstProof, name: "Security Wallet Shop" },
    headers,
  });
  assert.equal(repeat.status, 401, JSON.stringify(repeat.body));
  assert.equal(repeat.body.token, undefined);

  // A fresh challenge under the same key signs in again with a
  // fresh token, because nothing was stored under the key.
  const second = await call("POST", "/auth/wallet/verify", { body: await proof(), headers });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.ok(second.body.token);
  assert.notEqual(second.body.token, first.body.token);
  assert.equal(second.body.merchant.id, first.body.merchant.id);

  const db = new DatabaseSync(dbPath, { readOnly: true });
  const authRows = db
    .prepare("SELECT COUNT(*) AS n FROM idempotency_keys WHERE endpoint LIKE '% /auth/%'")
    .get();
  db.close();
  assert.equal(Number(authRows.n), 0, "no auth answer sits in the stored answers table");
});

// Settlement attempt checks, read straight off the reconciler
// with fake nodes: switched off, due date ahead, the wait after
// a failed attempt, and the attempt cap each stop the attempt
// before any invoice is created, whoever asks.

function unitSeed({ state = "Pending", dueAt = PAST, attempts = [] } = {}) {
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
  db.prepare("INSERT INTO tills (id, merchant_id, label, created_at) VALUES ('till_1', 'mer_ret', 'Counter', ?)").run(NOW);
  db.prepare(
    `INSERT INTO sales (id, till_id, relationship_id, amount_base_units, asset_json, description, status,
       payment_method, receiving, invoice, payment_hash, invoice_expires_at, version, created_at, paid_at)
     VALUES ('sale_1', 'till_1', 'rel_1', '500000000', ?, NULL, 'Paid', 'fiber', 'backend', NULL, NULL, NULL, 1, ?, ?)`,
  ).run(JSON.stringify(RVD), NOW, NOW);
  db.prepare(
    `INSERT INTO obligations (id, relationship_id, sale_id, amount_base_units, asset_json, state, pending_reason,
       settlement_payment_hash, settlement_proof_json, reversal_reason, due_at, terms_version, version, created_at)
     VALUES ('obl_1', 'rel_1', 'sale_1', '300000000', ?, ?, NULL, NULL, NULL, NULL, ?, 1, 1, ?)`,
  ).run(JSON.stringify(RVD), state, dueAt, NOW);
  attempts.forEach((updatedAt, index) => {
    db.prepare(
      `INSERT INTO settlement_attempts (id, obligation_id, invoice, payment_hash, status, fee_base_units,
         route_json, error, created_at, updated_at)
       VALUES (?, 'obl_1', NULL, NULL, 'failed', NULL, NULL, 'node unreachable', ?, ?)`,
    ).run(`stl_${index}`, updatedAt, updatedAt);
  });
  const obligation = db.prepare("SELECT * FROM obligations WHERE id = 'obl_1'").get();
  return { db, obligation };
}

function unitReconciler(db, config = {}) {
  const calls = { invoices: 0, payments: 0, maxFees: [] };
  const reconciler = new Reconciler({
    db,
    merchant: {
      async sendPayment(invoice, maxFee) {
        calls.payments += 1;
        calls.maxFees.push(maxFee);
        return { paymentHash: "0x" + "cd".repeat(32), status: "Failed", feeBaseUnits: null, error: "no path found" };
      },
    },
    supplier: {
      async newInvoice() {
        calls.invoices += 1;
        return { invoice: "fibt1supplierinvoice", paymentHash: "0x" + "cd".repeat(32) };
      },
      async getInvoice() {
        return { status: "Open" };
      },
      async cancelInvoice() {},
    },
    hub: {},
    chainHash: async () => "0x" + "11".repeat(32),
    config: {
      settlementEnabled: true,
      settlementMaxAttempts: 5,
      settlementMaxFeeBaseUnits: "1000000",
      settlementMaxParts: 12,
      invoiceExpirySeconds: 3600,
      reconcileIntervalMs: 1000,
      ...config,
    },
  });
  return { reconciler, calls };
}

test("settlement attempts hold to the switch, due date, wait, and cap", async () => {
  const off = unitSeed();
  const offRun = unitReconciler(off.db, { settlementEnabled: false });
  assert.equal(await offRun.reconciler.attemptSettlement(off.obligation), false);
  assert.equal(offRun.calls.invoices, 0, "switched off creates no invoice");

  const early = unitSeed({ state: "Due", dueAt: FUTURE });
  const earlyRun = unitReconciler(early.db);
  assert.equal(await earlyRun.reconciler.attemptSettlement(early.obligation), false);
  assert.equal(earlyRun.calls.invoices, 0, "a share not yet due creates no invoice");

  const waiting = unitSeed({ attempts: [new Date().toISOString()] });
  const waitingRun = unitReconciler(waiting.db);
  assert.equal(await waitingRun.reconciler.attemptSettlement(waiting.obligation), false);
  assert.equal(waitingRun.calls.invoices, 0, "the wait after a failed attempt creates no invoice");

  const capped = unitSeed({ attempts: [new Date().toISOString(), new Date().toISOString()] });
  const cappedRun = unitReconciler(capped.db, { settlementMaxAttempts: 2 });
  assert.equal(await cappedRun.reconciler.attemptSettlement(capped.obligation), false);
  assert.equal(cappedRun.calls.invoices, 0, "the attempt cap creates no invoice");

  const routeCapped = unitSeed({ attempts: [PAST, PAST, PAST, PAST, PAST] });
  routeCapped.db.prepare("UPDATE settlement_attempts SET error = 'Build payment route error: no path found'").run();
  const routeRun = unitReconciler(routeCapped.db);
  assert.equal(await routeRun.reconciler.attemptSettlement(routeCapped.obligation), true, "route failures recover instead of exhausting the cap");

  const due = unitSeed();
  const dueRun = unitReconciler(due.db);
  assert.equal(await dueRun.reconciler.attemptSettlement(due.obligation), true);
  assert.equal(dueRun.calls.invoices, 1, "a due share with settlement on attempts once");
  assert.equal(dueRun.calls.payments, 1);
});

test("a fresh relationship settles in RVD with its type script", () => {
  const { db } = unitSeed();
  db.prepare("DELETE FROM obligations").run();
  db.prepare("DELETE FROM sales").run();
  const asset = relationshipAsset(db, "rel_1");
  assert.equal(asset.code, "RVD");
  assert.deepEqual(asset.udtTypeScript, RVD.udtTypeScript);
});

test("a detailed attempt names cap, backoff, and in-flight declines", async () => {
  const capped = unitSeed({ attempts: [new Date().toISOString(), new Date().toISOString()] });
  const cappedOutcome = await unitReconciler(capped.db, { settlementMaxAttempts: 2 })
    .reconciler.attemptSettlementDetailed(capped.obligation);
  assert.equal(cappedOutcome.submitted, false);
  assert.equal(cappedOutcome.declineReason, "settlement_attempt_cap");
  assert.equal(cappedOutcome.attempts, 2);
  assert.equal(cappedOutcome.maxAttempts, 2);

  const waiting = unitSeed({ attempts: [new Date().toISOString()] });
  const waitingOutcome = await unitReconciler(waiting.db)
    .reconciler.attemptSettlementDetailed(waiting.obligation);
  assert.equal(waitingOutcome.submitted, false);
  assert.equal(waitingOutcome.declineReason, "settlement_backoff");
  assert.ok(waitingOutcome.retryAt, "the backoff decline names when the next try can go");

  const inflight = unitSeed();
  inflight.db.prepare(
    `INSERT INTO settlement_attempts (id, obligation_id, invoice, payment_hash, status, fee_base_units,
       route_json, error, created_at, updated_at)
     VALUES ('stl_live', 'obl_1', NULL, ?, 'inflight', NULL, NULL, NULL, ?, ?)`,
  ).run("0x" + "ef".repeat(32), NOW, NOW);
  const inflightRun = unitReconciler(inflight.db);
  const inflightOutcome = await inflightRun.reconciler.attemptSettlementDetailed(inflight.obligation);
  assert.equal(inflightOutcome.submitted, false);
  assert.equal(inflightOutcome.declineReason, "settlement_inflight");
  assert.equal(inflightRun.calls.invoices, 0, "an in-flight payment is never duplicated");
});

test("one tick step failing is logged and the rest still run", async () => {
  const { db, obligation } = unitSeed();
  const { reconciler, calls } = unitReconciler(db);
  reconciler.reconcileSales = async () => {
    throw new Error("sales read broke");
  };
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args.map(String).join(" "));
  try {
    await reconciler.tick();
  } finally {
    console.error = originalError;
  }
  assert.ok(
    logged.some((line) => line.includes("reconcileSales")),
    "the failed step is logged by name",
  );
  assert.equal(calls.invoices, 1, "settlement submission still ran behind the failed step");
  const after = db.prepare("SELECT state, pending_reason FROM obligations WHERE id = ?").get(obligation.id);
  assert.equal(after.state, "Pending");
});

test("one share failing to submit stamps its reason and never blocks the next", async () => {
  const { db } = unitSeed();
  db.prepare(
    `INSERT INTO sales (id, till_id, relationship_id, amount_base_units, asset_json, description, status,
       payment_method, receiving, invoice, payment_hash, invoice_expires_at, version, created_at, paid_at)
     VALUES ('sale_2', 'till_1', 'rel_1', '500000000', ?, NULL, 'Paid', 'fiber', 'backend', NULL, NULL, NULL, 1, ?, ?)`,
  ).run(JSON.stringify(RVD), NOW, NOW);
  db.prepare(
    `INSERT INTO obligations (id, relationship_id, sale_id, amount_base_units, asset_json, state, pending_reason,
       settlement_payment_hash, settlement_proof_json, reversal_reason, due_at, terms_version, version, created_at)
     VALUES ('obl_2', 'rel_1', 'sale_2', '300000000', ?, 'Pending', NULL, NULL, NULL, NULL, ?, 1, 1, ?)`,
  ).run(JSON.stringify(RVD), PAST, NOW);
  const { reconciler } = unitReconciler(db);
  const submitted = [];
  reconciler.attemptSettlement = async (row) => {
    if (row.id === "obl_1") throw new Error("fetch failed");
    submitted.push(row.id);
    return true;
  };
  const originalError = console.error;
  console.error = () => undefined;
  try {
    await reconciler.submitDueSettlements();
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(submitted, ["obl_2"], "the share behind the failure still submitted");
  const failed = db.prepare("SELECT state, pending_reason FROM obligations WHERE id = 'obl_1'").get();
  assert.equal(failed.state, "Pending");
  assert.match(failed.pending_reason, /unreachable/, "the waiting reason is stamped on the failed share");
});

test("the obligation view derives not-due, switched-off, and waiting reasons", () => {
  const { obligation } = unitSeed({ state: "Due", dueAt: FUTURE });
  const notDue = obligationView(obligation, undefined, { settlementEnabled: true });
  assert.match(notDue.pendingReason, /Not due until/);
  const due = { ...obligation, due_at: PAST };
  const off = obligationView(due, undefined, { settlementEnabled: false });
  assert.match(off.pendingReason, /switched off/);
  const queued = obligationView(due, undefined, { settlementEnabled: true });
  assert.match(queued.pendingReason, /Waiting for settlement/);
  assert.doesNotMatch(queued.pendingReason, /will try it/, "a reasonless row is never promised a try");
  const stored = obligationView(
    { ...due, pending_reason: "Payment sent, waiting for the supplier side to confirm." },
    undefined,
    { settlementEnabled: true },
  );
  assert.match(stored.pendingReason, /supplier side to confirm/, "a stored reason always wins");
  const bare = obligationView(due);
  assert.equal(bare.pendingReason, undefined, "no switch state derives nothing");
});

test("a retry that is no longer waiting or locked in a large settlement names why", async () => {
  const settled = await call("POST", "/obligations/obl_settled/retry", {
    token: retailerToken,
    body: {},
  });
  assert.equal(settled.status, 409, JSON.stringify(settled.body));
  assert.equal(settled.body.error.details.reason, "settlement_not_waiting");
  assert.equal(settled.body.error.details.obligationState, "Settled");

  const large = await call("POST", "/obligations/obl_large/retry", {
    token: retailerToken,
    body: {},
  });
  assert.equal(large.status, 409, JSON.stringify(large.body));
  assert.equal(large.body.error.details.reason, "settlement_large_inflight");
  assert.equal(large.body.error.details.largeSettlementId, "lgs_1");
});

test("a retry answers as started when an attempt lands during it", () => {
  assert.equal(settlementRetryStarted(1, 2), true, "a new attempt during the retry means it started");
  assert.equal(settlementRetryStarted(1, 1), false, "no new attempt means a refusal can stand");
  assert.equal(settlementRetryStarted(0, 0), false);
});

test("a timed-out dispatch keeps the in-flight waiting reason", async () => {
  const { db, obligation } = unitSeed();
  const reconciler = new Reconciler({
    db,
    merchant: {
      async sendPayment() {
        throw new Error("The operation was aborted due to timeout");
      },
    },
    supplier: {
      async newInvoice() {
        return { invoice: "fibt1supplierinvoice", paymentHash: "0x" + "cd".repeat(32) };
      },
      async getInvoice() {
        return { status: "Open" };
      },
      async cancelInvoice() {},
    },
    hub: {},
    chainHash: async () => "0x" + "11".repeat(32),
    config: {
      settlementEnabled: true,
      settlementMaxAttempts: 5,
      settlementMaxFeeBaseUnits: "1000000",
      settlementMaxParts: 12,
      invoiceExpirySeconds: 3600,
      reconcileIntervalMs: 1000,
    },
  });
  const outcome = await reconciler.attemptSettlementDetailed(obligation);
  assert.equal(outcome.submitted, true);
  const attempt = db.prepare("SELECT status, payment_hash FROM settlement_attempts WHERE obligation_id = 'obl_1'").get();
  assert.equal(attempt.status, "inflight", "a timed-out dispatch may have been accepted, so it stays in flight");
  assert.ok(attempt.payment_hash);
  const after = db.prepare("SELECT state, pending_reason FROM obligations WHERE id = 'obl_1'").get();
  assert.equal(after.state, "Pending");
  assert.equal(
    after.pending_reason,
    "Payment sent, waiting for the supplier side to confirm.",
    "the in-flight reason stands, never unreachable words over a sent payment",
  );
});


test("the settlement fee cap scales with the amount", () => {
  // 0.5 percent of the share, at least 0.01 RVD, against a
  // route fee near 0.1 percent.
  assert.equal(settlementMaxFeeForAmount("1200000000", ""), "6000000", "12 RVD caps at 0.06 RVD");
  assert.equal(settlementMaxFeeForAmount("3000000000", ""), "15000000", "30 RVD caps at 0.15 RVD");
  assert.equal(settlementMaxFeeForAmount("2100000000", ""), "10500000", "21 RVD caps at 0.105 RVD");
  assert.equal(settlementMaxFeeForAmount("100000000", ""), "1000000", "small shares keep the 0.01 RVD floor");
  assert.equal(settlementMaxFeeForAmount("3000000000", "1000000"), "1000000", "a set value is an absolute ceiling");
  assert.equal(settlementMaxFeeForAmount("3000000000", "0"), "0");
});

test("a share over 10 RVD settles with the scaled fee cap", async () => {
  const seed = unitSeed();
  seed.db.prepare("UPDATE obligations SET amount_base_units = '3000000000' WHERE id = 'obl_1'").run();
  const obligation = seed.db.prepare("SELECT * FROM obligations WHERE id = 'obl_1'").get();
  const run = unitReconciler(seed.db, { settlementMaxFeeBaseUnits: "" });
  assert.equal(await run.reconciler.attemptSettlement(obligation), true);
  assert.deepEqual(run.calls.maxFees, ["15000000"], "30 RVD carries a 0.15 RVD fee cap, not 0.01");
});

test("a manual retry bypasses only the route-failure wait", async () => {
  const routeWaiting = unitSeed({ attempts: [new Date().toISOString()] });
  routeWaiting.db.prepare("UPDATE settlement_attempts SET error = 'Build payment route error: no path found'").run();
  const routeRun = unitReconciler(routeWaiting.db);
  const background = await routeRun.reconciler.attemptSettlementDetailed(routeWaiting.obligation);
  assert.equal(background.submitted, false);
  assert.equal(background.declineReason, "settlement_backoff");
  const manual = await routeRun.reconciler.attemptSettlementDetailed(routeWaiting.obligation, { manual: true });
  assert.equal(manual.submitted, true, "the person retrying may know liquidity returned");

  const capped = unitSeed({ attempts: [new Date().toISOString(), new Date().toISOString()] });
  const cappedRun = unitReconciler(capped.db, { settlementMaxAttempts: 2 });
  const cappedManual = await cappedRun.reconciler.attemptSettlementDetailed(capped.obligation, { manual: true });
  assert.equal(cappedManual.submitted, false, "the counted cap holds for manual retries");
  assert.equal(cappedManual.declineReason, "settlement_attempt_cap");
  assert.equal(cappedRun.calls.invoices, 0);

  // The quiet hour runs from the last counted failure: counted
  // failures over an hour old plus a fresh route failure still
  // allow one manual attempt.
  const quiet = unitSeed({
    attempts: [
      new Date(Date.now() - 2 * 3600000).toISOString(),
      new Date(Date.now() - 2 * 3600000).toISOString(),
    ],
  });
  quiet.db.prepare(
    `INSERT INTO settlement_attempts (id, obligation_id, invoice, payment_hash, status, fee_base_units,
       route_json, error, created_at, updated_at)
     VALUES ('stl_route', 'obl_1', NULL, NULL, 'failed', NULL, NULL, 'no path found', ?, ?)`,
  ).run(new Date().toISOString(), new Date().toISOString());
  const quietRun = unitReconciler(quiet.db, { settlementMaxAttempts: 2 });
  const quietManual = await quietRun.reconciler.attemptSettlementDetailed(quiet.obligation, { manual: true });
  assert.equal(quietManual.submitted, true, "route failures never restart the cap clock");
});

test("rate buckets cap the total and each class inside it", () => {
  const limiter = new RateLimiter();
  const now = 1000000;
  const read = [
    { key: "pay-link:all:ip:1.2.3.4:link:x", limitPerMinute: 4 },
    { key: "pay-link:read:ip:1.2.3.4:link:x", limitPerMinute: 3 },
  ];
  const feeCover = [
    { key: "pay-link:all:ip:1.2.3.4:link:x", limitPerMinute: 4 },
    { key: "pay-link:fee-cover:ip:1.2.3.4:link:x", limitPerMinute: 2 },
  ];
  assert.equal(limiter.checkAll(read, now).allowed, true);
  assert.equal(limiter.checkAll(read, now).allowed, true);
  assert.equal(limiter.checkAll(read, now).allowed, true);
  assert.equal(limiter.checkAll(read, now).allowed, false, "the read class cap holds inside the total");
  assert.equal(limiter.checkAll(feeCover, now).allowed, true, "read polls cannot spend the fee-cover allowance");
  assert.equal(limiter.checkAll(feeCover, now).allowed, false, "the aggregate total still caps every class together");
  // A refused call consumes no allowance anywhere.
  const fresh = new RateLimiter();
  assert.equal(fresh.checkAll([{ key: "a", limitPerMinute: 1 }, { key: "b", limitPerMinute: 0 }], now).allowed, false);
  assert.equal(fresh.checkAll([{ key: "a", limitPerMinute: 1 }], now).allowed, true);
});
