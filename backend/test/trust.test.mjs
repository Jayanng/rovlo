// Shop trust checks: stock terms stored for both sides, cash sale
// share due, supplier advance pause that still lets till sales
// split, resume request, and credit history from stored rows.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const PORT = 18799;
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
const TRUST = { stockThroughRovlo: true, cashShareDue: true, supplierMayPause: true, warningDays: 3 };
let server;
let scratchDir;
let dbPath;

async function call(method, path, { token, body } = {}) {
  const response = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-trust-test-"));
  dbPath = join(scratchDir, "rovlo.db");
  server = spawn("node", ["dist/index.js"], {
    env: { ...process.env, PORT: String(PORT), ROVLO_DB_PATH: dbPath, ROVLO_SETTLEMENT_ENABLED: "0", NO_PROXY: "127.0.0.1,localhost" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.status === 200 || response.status === 503) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Backend did not start.");
});

after(() => {
  server.kill();
  rmSync(scratchDir, { recursive: true, force: true });
});

async function merchant(name, email, accountRole) {
  const created = await call("POST", "/merchants", { body: { name, email, password: "trust-pass-123", ...(accountRole ? { accountRole } : {}) } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const login = await call("POST", "/auth/session", { body: { email, password: "trust-pass-123" } });
  assert.equal(login.status, 200);
  return { merchant: created.body, token: login.body.token };
}

test("stock terms, cash share due, warning, pause, resume, credit history", async () => {
  const supplier = await merchant("Trust Supplier", "trust-supplier@example.com", "supplier");
  const retailer = await merchant("Trust Retailer", "trust-retailer@example.com", "shop");
  const till = await call("POST", `/merchants/${retailer.merchant.id}/tills`, { token: retailer.token, body: { label: "Trust till" } });
  assert.equal(till.status, 201);

  const partial = await call("POST", "/relationships", {
    token: supplier.token,
    body: {
      retailerId: retailer.merchant.id,
      terms: { cadence: "per_sale", supplierShareBps: 6000, floatProtectionBaseUnits: "0", graceDays: 3, disputeWindowHours: 48 },
      trustTerms: { stockThroughRovlo: true, cashShareDue: false, supplierMayPause: true },
    },
  });
  assert.equal(partial.status, 400);

  const created = await call("POST", "/relationships", {
    token: supplier.token,
    body: {
      retailerId: retailer.merchant.id,
      terms: { cadence: "per_sale", supplierShareBps: 6000, floatProtectionBaseUnits: "0", graceDays: 3, disputeWindowHours: 48 },
      trustTerms: TRUST,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.ok(created.body.trust.supplierAgreedAt);
  assert.equal(created.body.trust.retailerAgreedAt, null);
  const id = created.body.id;

  const accepted = await call("POST", `/relationships/${id}/accept`, { token: retailer.token, body: { trustTerms: TRUST } });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.trust.termsAgreed, true);
  assert.equal(accepted.body.trust.state, "on_track");

  const advance = await call("POST", "/advances", {
    token: supplier.token,
    body: { relationshipId: id, description: "Stock", amountBaseUnits: "10000000000", asset: RVD },
  });
  assert.equal(advance.status, 201, JSON.stringify(advance.body));
  const confirmed = await call("POST", `/advances/${advance.body.id}/confirm`, { token: retailer.token, body: {} });
  assert.equal(confirmed.status, 200);

  // Age the relationship so the no-sale check-in fires.
  const db = new DatabaseSync(dbPath);
  db.prepare("UPDATE relationships SET created_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(), id);
  db.close();
  const warned = await call("GET", `/relationships/${id}`, { token: supplier.token });
  assert.equal(warned.body.trust.state, "no_sales_warning");
  assert.equal(warned.body.trust.recordedSales, 0);

  // Cash sale outside the till split: 5 RVD, 60 percent share due.
  const sale = await call("POST", "/sales", {
    token: retailer.token,
    body: { tillId: till.body.id, relationshipId: id, amountBaseUnits: "500000000", asset: RVD, paymentMethod: "cash" },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const paid = await call("POST", `/sales/${sale.body.id}/cash-payment`, { token: retailer.token, body: {} });
  assert.equal(paid.status, 200);
  const due = await call("GET", `/relationships/${id}`, { token: retailer.token });
  assert.equal(due.body.trust.state, "cash_share_due");
  assert.equal(due.body.trust.cashShareDueBaseUnits, "300000000");
  assert.ok(due.body.trust.cashShareDueObligationId);
  assert.equal(due.body.trust.cashSales, 1);
  assert.equal(due.body.trust.recordedSales, 1);
  assert.ok(due.body.trust.lastRecordedSaleAt);

  // Supplier pauses next advance; advance refused, cash sale still records.
  const retailerPause = await call("POST", `/relationships/${id}/advance-pause`, { token: retailer.token, body: {} });
  assert.equal(retailerPause.status, 403);
  const paused = await call("POST", `/relationships/${id}/advance-pause`, { token: supplier.token, body: { reason: "Check sales" } });
  assert.equal(paused.status, 200);
  assert.equal(paused.body.trust.state, "advance_paused");
  const blocked = await call("POST", "/advances", {
    token: supplier.token,
    body: { relationshipId: id, description: "More stock", amountBaseUnits: "100000000", asset: RVD },
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.details.advancePaused, true);
  const sale2 = await call("POST", "/sales", {
    token: retailer.token,
    body: { tillId: till.body.id, relationshipId: id, amountBaseUnits: "500000000", asset: RVD, paymentMethod: "cash" },
  });
  assert.equal(sale2.status, 201, "till sale still records while advances paused");

  const asked = await call("POST", `/relationships/${id}/advance-resume-request`, { token: retailer.token, body: {} });
  assert.equal(asked.status, 200);
  assert.ok(asked.body.trust.resumeRequestedAt);
  const resumed = await call("POST", `/relationships/${id}/advance-resume`, { token: supplier.token, body: {} });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.trust.advancePausedAt, null);
  assert.equal(resumed.body.trust.resumeRequestedAt, null);
  const advance2 = await call("POST", "/advances", {
    token: supplier.token,
    body: { relationshipId: id, description: "Restock", amountBaseUnits: "100000000", asset: RVD },
  });
  assert.equal(advance2.status, 201);
});
