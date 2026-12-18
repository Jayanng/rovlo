// Ledger checks for the Rovlo backend.
// The suite starts the built backend on a scratch database against
// fake Fiber nodes and walks the full supplier-credit story:
// merchants, a relationship, an advance, cash sales, obligations,
// amendments, disputes, receipts, and a Fiber invoice issued and
// cancelled through the merchant node. The chain identity on
// receipts and QR payloads is read from that node exactly as the
// service reads it in production, so the identity checks run for
// real. Every figure asserted here comes from the ledger rules in
// the contract, computed in base units.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isChainHash, validateReceipt } from "rovlo-contract";
import { computeDueAt, isProposalExpired } from "../dist/ledger.js";
import { DatabaseSync } from "node:sqlite";

const PORT = 18788;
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

// The chain identity every fake node reports. Receipts and QR
// payloads must carry exactly this value, read live from the
// merchant node by the service under test.
const GENESIS = `0x${"99".repeat(32)}`;
const NODE_PUBKEYS = {
  merchant: `03${"11".repeat(32)}`,
  supplier: `02${"22".repeat(32)}`,
  hub: `03${"33".repeat(32)}`,
};

// Invoices the fake nodes have issued, by payment hash, with the
// state the node reports for each one. Cancellation moves an open
// invoice to Cancelled, the way the real node answers.
const invoicesByHash = new Map();
let invoiceCounter = 0;

function rpcServer(handler) {
  return createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const body = JSON.parse(raw || "{}");
      let outcome;
      try {
        outcome = handler(body.method, body.params);
      } catch (error) {
        outcome = { error: { code: -32000, message: String(error?.message ?? error) } };
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, ...outcome }));
    });
  });
}

function fiberNode(role) {
  return rpcServer((method, params) => {
    if (method === "node_info") {
      return {
        result: {
          node_name: role,
          pubkey: NODE_PUBKEYS[role],
          chain_hash: GENESIS,
          peers_count: "0x1",
          channel_count: "0x0",
          pending_channel_count: "0x0",
        },
      };
    }
    if (method === "list_channels") return { result: { channels: [] } };
    if (method === "new_invoice") {
      invoiceCounter += 1;
      const paymentHash = `0x${createHash("sha256").update(`${role}-ledger-invoice-${invoiceCounter}`).digest("hex")}`;
      const invoice = `fibt1fakeledger${role}${invoiceCounter}`;
      invoicesByHash.set(paymentHash, { invoice, status: "Open" });
      return {
        result: {
          invoice_address: invoice,
          invoice: { data: { payment_hash: paymentHash } },
        },
      };
    }
    if (method === "get_invoice") {
      const record = invoicesByHash.get(params[0].payment_hash);
      if (!record) return { error: { code: -32000, message: "invoice not found" } };
      return {
        result: {
          status: record.status,
          invoice_address: record.invoice,
          invoice: { data: { payment_hash: params[0].payment_hash } },
        },
      };
    }
    if (method === "cancel_invoice") {
      const record = invoicesByHash.get(params[0].payment_hash);
      if (record && record.status === "Open") record.status = "Cancelled";
      return { result: {} };
    }
    // Anything else is a call this suite never expects the ledger
    // paths to make. Refusing it keeps an unexpected node call
    // visible instead of silently succeeding.
    return { error: { code: -32601, message: `method not supported by the ledger fake node: ${method}` } };
  });
}

let server;
let scratchDir;
let fakes = [];
let merchantRpcUrl;

async function listen(fake) {
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
  fakes.push(fake);
  return `http://127.0.0.1:${fake.address().port}/`;
}

async function call(method, path, { token, body, headers = {} } = {}) {
  const response = await fetch(BASE + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-ledger-test-"));
  merchantRpcUrl = await listen(fiberNode("merchant"));
  const supplierRpcUrl = await listen(fiberNode("supplier"));
  const hubRpcUrl = await listen(fiberNode("hub"));
  server = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ROVLO_DB_PATH: join(scratchDir, "rovlo.db"),
      // The ledger suite asserts obligation states before settlement.
      // Settlement submission has its own suite.
      ROVLO_SETTLEMENT_ENABLED: "0",
      // Every node read goes to the fake nodes above, whatever the
      // surrounding environment points at, so the suite never
      // depends on a running mesh and never touches a real node.
      FIBER_MERCHANT_RPC: merchantRpcUrl,
      FIBER_SUPPLIER_RPC: supplierRpcUrl,
      FIBER_HUB_RPC: hubRpcUrl,
      NO_PROXY: "127.0.0.1,localhost",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  server.stdout.on("data", (chunk) => {
    serverLog += chunk;
  });
  server.stderr.on("data", (chunk) => {
    serverLog += chunk;
  });
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const response = await fetch(`${BASE}/health`);
      // All three fake nodes answer, so health must read fully up.
      if (response.status === 200) return;
    } catch {
      // The server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Backend did not start. Log: ${serverLog}`);
});

after(async () => {
  server?.kill();
  for (const fake of fakes) {
    fake.closeAllConnections?.();
    await new Promise((resolve) => fake.close(resolve));
  }
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
});

const state = {};

async function makeMerchant(name, email, password, accountRole) {
  const created = await call("POST", "/merchants", { body: { name, email, password, ...(accountRole ? { accountRole } : {}) } });
  assert.equal(created.status, 201, `merchant creation failed: ${JSON.stringify(created.body)}`);
  const login = await call("POST", "/auth/session", { body: { email, password } });
  assert.equal(login.status, 200, `login failed: ${JSON.stringify(login.body)}`);
  return { merchant: created.body, token: login.body.token };
}

async function relationshipBalances() {
  const result = await call("GET", `/relationships/${state.relationship.id}`, { token: state.supplier.token });
  assert.equal(result.status, 200);
  return result.body.balances;
}

async function obligations() {
  const result = await call("GET", `/obligations?relationshipId=${state.relationship.id}&limit=100`, {
    token: state.retailer.token,
  });
  assert.equal(result.status, 200);
  return result.body.items;
}

// Builds an independent supplier and retailer pair with an active
// relationship, so focused checks never disturb the main story.
let pairCounter = 0;
async function makePair(terms = {}) {
  pairCounter += 1;
  const suffix = pairCounter;
  const supplier = await makeMerchant(`Pair Supplier ${suffix}`, `pair-supplier-${suffix}@example.com`, "pair-supplier-pass", "supplier");
  const retailer = await makeMerchant(`Pair Retailer ${suffix}`, `pair-retailer-${suffix}@example.com`, "pair-retailer-pass", "shop");
  const till = await call("POST", `/merchants/${retailer.merchant.id}/tills`, {
    token: retailer.token,
    body: { label: "Pair till" },
  });
  assert.equal(till.status, 201);
  const relationship = await call("POST", "/relationships", {
    token: supplier.token,
    body: {
      retailerId: retailer.merchant.id,
      terms: {
        cadence: "per_sale",
        supplierShareBps: 6000,
        floatProtectionBaseUnits: "0",
        graceDays: 3,
        disputeWindowHours: 48,
        ...terms,
      },
    },
  });
  assert.equal(relationship.status, 201, JSON.stringify(relationship.body));
  const accepted = await call("POST", `/relationships/${relationship.body.id}/accept`, {
    token: retailer.token,
    body: {},
  });
  assert.equal(accepted.status, 200);
  return { supplier, retailer, till: till.body, relationship: relationship.body };
}

async function pairBalances(pair) {
  const result = await call("GET", `/relationships/${pair.relationship.id}`, { token: pair.supplier.token });
  assert.equal(result.status, 200);
  return result.body.balances;
}

async function pairAdvance(pair, amount, { confirm = true } = {}) {
  const advance = await call("POST", "/advances", {
    token: pair.supplier.token,
    body: {
      relationshipId: pair.relationship.id,
      description: "Pair stock advance",
      amountBaseUnits: amount,
      asset: RVD,
    },
  });
  assert.equal(advance.status, 201, JSON.stringify(advance.body));
  if (!confirm) return advance.body;
  const confirmed = await call("POST", `/advances/${advance.body.id}/confirm`, {
    token: pair.retailer.token,
    body: {},
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  return confirmed.body;
}

async function pairCashSale(pair, amount) {
  const sale = await call("POST", "/sales", {
    token: pair.retailer.token,
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: amount,
      asset: RVD,
      paymentMethod: "cash",
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const paid = await call("POST", `/sales/${sale.body.id}/cash-payment`, { token: pair.retailer.token, body: {} });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  return paid.body;
}

async function pairObligations(pair) {
  const result = await call("GET", `/obligations?relationshipId=${pair.relationship.id}&limit=100`, {
    token: pair.retailer.token,
  });
  assert.equal(result.status, 200);
  return result.body.items;
}

test("fresh relationship debt stays RVD and CKB needs an agreed rate", async () => {
  const pair = await makePair();
  const ckb = { code: "CKB", decimals: 8 };
  const advance = await call("POST", "/advances", {
    token: pair.supplier.token,
    body: { relationshipId: pair.relationship.id, description: "CKB advance", amountBaseUnits: "100000000", asset: ckb },
  });
  assert.equal(advance.status, 400, JSON.stringify(advance.body));
  assert.equal(advance.body.error.details.relationshipAsset, "RVD");
  const sale = await call("POST", "/sales", {
    token: pair.retailer.token,
    body: { tillId: pair.till.id, relationshipId: pair.relationship.id, amountBaseUnits: "500000000", asset: ckb, paymentMethod: "cash" },
  });
  assert.equal(sale.status, 400, JSON.stringify(sale.body));
  assert.equal(sale.body.error.details.relationshipAsset, "RVD");
  await pairAdvance(pair, "10000000000");
  const paid = await pairCashSale(pair, "500000000");
  assert.equal(paid.status, "Paid");
});

test("ledger scenario: advance, cash sales, obligations, and balances", async () => {
  state.supplier = await makeMerchant("Supplier One", "supplier@example.com", "supplier-pass", "supplier");
  state.retailer = await makeMerchant("Retailer One", "retailer@example.com", "retailer-pass", "shop");
  assert.match(state.supplier.merchant.id, /^mer_[0-9a-f]{16}$/);
  assert.match(state.retailer.merchant.id, /^mer_[0-9a-f]{16}$/);

  const till = await call("POST", `/merchants/${state.retailer.merchant.id}/tills`, {
    token: state.retailer.token,
    body: { label: "Main till" },
  });
  assert.equal(till.status, 201);
  state.till = till.body;

  const publicTill = await call("GET", `/tills/${state.till.id}`);
  assert.equal(publicTill.status, 200);
  assert.equal(publicTill.body.merchantName, "Retailer One");
  assert.equal(publicTill.body.label, "Main till");

  const relationship = await call("POST", "/relationships", {
    token: state.supplier.token,
    body: {
      retailerId: state.retailer.merchant.id,
      terms: {
        cadence: "per_sale",
        supplierShareBps: 6000,
        floatProtectionBaseUnits: "2000000000",
        graceDays: 3,
        disputeWindowHours: 48,
      },
    },
  });
  assert.equal(relationship.status, 201, JSON.stringify(relationship.body));
  assert.equal(relationship.body.status, "Invited");
  assert.equal(relationship.body.supplierConfirmed, true);
  assert.equal(relationship.body.retailerConfirmed, false);
  assert.equal(relationship.body.termsVersion, 1);
  state.relationship = relationship.body;

  const accepted = await call("POST", `/relationships/${state.relationship.id}/accept`, {
    token: state.retailer.token,
    body: {},
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.status, "Active");
  assert.equal(accepted.body.retailerConfirmed, true);

  const advance = await call("POST", "/advances", {
    token: state.supplier.token,
    body: {
      relationshipId: state.relationship.id,
      description: "Opening stock advance",
      amountBaseUnits: "10000000000",
      asset: RVD,
    },
  });
  assert.equal(advance.status, 201, JSON.stringify(advance.body));
  assert.equal(advance.body.status, "Recorded");
  state.advance = advance.body;

  const confirmed = await call("POST", `/advances/${state.advance.id}/confirm`, {
    token: state.retailer.token,
    body: {},
  });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.status, "Confirmed");
  assert.ok(confirmed.body.confirmedAt, "confirmation stamps the confirmation time");

  state.sales = [];
  for (const amount of ["5000000000", "3000000000", "1000000000"]) {
    const sale = await call("POST", "/sales", {
      token: state.retailer.token,
      body: {
        tillId: state.till.id,
        relationshipId: state.relationship.id,
        amountBaseUnits: amount,
        asset: RVD,
        paymentMethod: "cash",
      },
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    assert.equal(sale.body.status, "AwaitingPayment");
    assert.equal(sale.body.qrPayload, null);
    const paid = await call("POST", `/sales/${sale.body.id}/cash-payment`, {
      token: state.retailer.token,
      body: {},
    });
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(paid.body.status, "Paid");
    assert.equal(paid.body.attempts.length, 1);
    assert.equal(paid.body.attempts[0].paymentHash, null, "a cash sale carries no payment reference");
    assert.equal(paid.body.attempts[0].invoiceStatus, "Paid");
    state.sales.push(paid.body);
  }

  const items = await obligations();
  assert.equal(items.length, 3, "every paid sale records an obligation");
  const amounts = items.map((item) => item.amountBaseUnits).sort();
  assert.deepEqual(amounts, ["0", "1800000000", "3000000000"], "the third sale sits under the float protection");
  for (const item of items) {
    assert.equal(item.state, item.amountBaseUnits === "0" ? "Waived" : "Due");
    assert.equal(item.termsVersion, 1);
    assert.ok(!Number.isNaN(Date.parse(item.dueAt)), "dueAt is a valid timestamp");
  }
  const protectedItem = items.find((item) => item.amountBaseUnits === "0");
  assert.equal(protectedItem.state, "Waived", "the protected sale records that nothing is owed");
  state.protectedObligation = protectedItem;
  state.obligation1 = items.find((item) => item.amountBaseUnits === "3000000000");
  state.obligation2 = items.find((item) => item.amountBaseUnits === "1800000000");

  const balances = await relationshipBalances();
  assert.equal(balances.totalAdvancesConfirmed, "10000000000");
  assert.equal(balances.totalObligations, "4800000000");
  assert.equal(balances.totalSettled, "0");
  assert.equal(balances.outstandingObligations, "4800000000");
  assert.equal(balances.advanceBalanceRemaining, "10000000000");
});

test("illegal transitions and bad adjustments are rejected", async () => {
  const sale1 = state.sales[0];

  const cancel = await call("POST", `/sales/${sale1.id}/cancel`, { token: state.retailer.token, body: {} });
  assert.equal(cancel.status, 409);
  assert.equal(cancel.body.error.code, "conflict");
  assert.equal(cancel.body.error.retryable, false);
  assert.equal(cancel.body.error.details.from, "Paid");
  assert.equal(cancel.body.error.details.to, "Cancelled");

  const repay = await call("POST", `/sales/${sale1.id}/cash-payment`, { token: state.retailer.token, body: {} });
  assert.equal(repay.status, 409);
  assert.equal(repay.body.error.code, "conflict");

  const missing = await call("POST", "/obligations/obl_0000000000000000/dispute", {
    token: state.retailer.token,
    body: { reason: "No such obligation." },
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "not_found");

  const tooBig = await call("POST", `/obligations/${state.obligation1.id}/adjust`, {
    token: state.retailer.token,
    body: { newAmountBaseUnits: "4000000000", reason: "Raising the amount." },
  });
  assert.equal(tooBig.status, 400);
  assert.equal(tooBig.body.error.code, "validation_error");

  const reissue = await call("POST", `/obligations/${state.obligation2.id}/adjust`, {
    token: state.supplier.token,
    body: { newAmountBaseUnits: "1800000000", reason: "Reissued at the same amount." },
  });
  assert.equal(reissue.status, 201, JSON.stringify(reissue.body));
  assert.equal(reissue.body.status, "pending");
  assert.equal(reissue.body.supplierConfirmed, true);
  assert.equal(reissue.body.retailerConfirmed, false);
  assert.equal(reissue.body.obligationId, state.obligation2.id);

  const unchanged = await call("GET", `/obligations/${state.obligation2.id}`, { token: state.retailer.token });
  assert.equal(unchanged.body.state, "Due", "a proposal alone leaves the obligation unchanged");
  assert.equal(unchanged.body.amountBaseUnits, "1800000000");

  const reissueConfirmed = await call(
    "POST",
    `/obligations/${state.obligation2.id}/adjust/${reissue.body.id}/confirm`,
    { token: state.retailer.token, body: {} },
  );
  assert.equal(reissueConfirmed.status, 200, JSON.stringify(reissueConfirmed.body));
  assert.equal(reissueConfirmed.body.status, "applied");
  assert.ok(reissueConfirmed.body.newObligationId, "a remainder obligation was created");
  state.obligation2RemainderId = reissueConfirmed.body.newObligationId;

  const reconfirm = await call(
    "POST",
    `/obligations/${state.obligation2.id}/adjust/${reissue.body.id}/confirm`,
    { token: state.retailer.token, body: {} },
  );
  assert.equal(reconfirm.status, 409, "an applied proposal cannot be confirmed again");
  assert.equal(reconfirm.body.error.code, "conflict");

  const remainder = await call("GET", `/obligations/${state.obligation2RemainderId}`, {
    token: state.retailer.token,
  });
  assert.equal(remainder.status, 200);
  assert.equal(remainder.body.state, "Due");
  assert.equal(remainder.body.amountBaseUnits, "1800000000");

  const adjustAdjusted = await call("POST", `/obligations/${state.obligation2.id}/adjust`, {
    token: state.retailer.token,
    body: { newAmountBaseUnits: "1000000000", reason: "Adjusting an adjusted obligation." },
  });
  assert.equal(adjustAdjusted.status, 409);
  assert.equal(adjustAdjusted.body.error.code, "conflict");

  const balances = await relationshipBalances();
  assert.equal(balances.totalObligations, "4800000000", "a same-amount reissue leaves the total unchanged");
});

test("terms amendment applies only after both sides confirm", async () => {
  const weeklyTerms = {
    cadence: "weekly",
    supplierShareBps: 5000,
    floatProtectionBaseUnits: "1000000000",
    graceDays: 5,
    disputeWindowHours: 72,
  };
  const proposal = await call("POST", `/relationships/${state.relationship.id}/terms`, {
    token: state.supplier.token,
    body: { terms: weeklyTerms },
  });
  assert.equal(proposal.status, 201, JSON.stringify(proposal.body));
  assert.equal(proposal.body.status, "pending");
  assert.equal(proposal.body.supplierConfirmed, true);
  assert.equal(proposal.body.retailerConfirmed, false);

  let current = await call("GET", `/relationships/${state.relationship.id}`, { token: state.retailer.token });
  assert.equal(current.body.terms.cadence, "per_sale");
  assert.equal(current.body.termsVersion, 1);

  const selfConfirm = await call(
    "POST",
    `/relationships/${state.relationship.id}/terms/${proposal.body.id}/confirm`,
    { token: state.supplier.token, body: {} },
  );
  assert.equal(selfConfirm.status, 200);
  assert.equal(selfConfirm.body.status, "pending", "the proposer alone cannot apply new terms");

  current = await call("GET", `/relationships/${state.relationship.id}`, { token: state.retailer.token });
  assert.equal(current.body.termsVersion, 1);

  const confirmed = await call(
    "POST",
    `/relationships/${state.relationship.id}/terms/${proposal.body.id}/confirm`,
    { token: state.retailer.token, body: {} },
  );
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.status, "applied");
  assert.ok(confirmed.body.effectiveAt);

  current = await call("GET", `/relationships/${state.relationship.id}`, { token: state.retailer.token });
  assert.equal(current.body.terms.cadence, "weekly");
  assert.equal(current.body.terms.supplierShareBps, 5000);
  assert.equal(current.body.termsVersion, 2);
});

test("dispute and adjustment move the balances", async () => {
  const disputed = await call("POST", `/obligations/${state.obligation1.id}/dispute`, {
    token: state.retailer.token,
    body: { reason: "The stock count differs from the advance note." },
  });
  assert.equal(disputed.status, 200, JSON.stringify(disputed.body));
  assert.equal(disputed.body.state, "Disputed");

  let balances = await relationshipBalances();
  assert.equal(balances.totalObligations, "4800000000", "a disputed obligation still counts");

  const proposed = await call("POST", `/obligations/${state.obligation1.id}/adjust`, {
    token: state.supplier.token,
    body: { newAmountBaseUnits: "2500000000", reason: "Agreed correction after a recount." },
  });
  assert.equal(proposed.status, 201, JSON.stringify(proposed.body));
  assert.equal(proposed.body.status, "pending");

  balances = await relationshipBalances();
  assert.equal(balances.totalObligations, "4800000000", "the proposal alone leaves the balances unchanged");

  const adjusted = await call(
    "POST",
    `/obligations/${state.obligation1.id}/adjust/${proposed.body.id}/confirm`,
    { token: state.retailer.token, body: {} },
  );
  assert.equal(adjusted.status, 200, JSON.stringify(adjusted.body));
  assert.equal(adjusted.body.status, "applied");
  state.obligation1RemainderId = adjusted.body.newObligationId;
  assert.ok(state.obligation1RemainderId);

  const remainder = await call("GET", `/obligations/${state.obligation1RemainderId}`, {
    token: state.retailer.token,
  });
  assert.equal(remainder.status, 200);
  assert.equal(remainder.body.state, "Due");
  assert.equal(remainder.body.amountBaseUnits, "2500000000");
  assert.equal(remainder.body.dueAt, state.obligation1.dueAt, "the remainder keeps the original due time");

  balances = await relationshipBalances();
  assert.equal(balances.totalObligations, "4300000000");
  assert.equal(balances.outstandingObligations, "4300000000");
  assert.equal(balances.advanceBalanceRemaining, "10000000000");

  const original = await call("GET", `/obligations/${state.obligation1.id}`, { token: state.supplier.token });
  assert.equal(original.status, 200);
  const types = original.body.history.map((event) => event.type);
  assert.ok(types.includes("obligation.disputed"), "history carries the dispute");
  assert.ok(types.includes("obligation.adjustment_proposed"), "history carries the proposal");
  assert.ok(types.includes("obligation.adjusted"), "history carries the adjustment");
});

test("balances rebuild from audit events alone", async () => {
  const events = [];
  let cursor = null;
  do {
    const query = new URLSearchParams({ relationshipId: state.relationship.id, limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const page = await call("GET", `/audit-events?${query}`, { token: state.supplier.token });
    assert.equal(page.status, 200);
    events.push(...page.body.items);
    cursor = page.body.nextCursor;
  } while (cursor);

  let advancesConfirmed = 0n;
  let obligationsTotal = 0n;
  let protectedCount = 0;
  for (const event of events) {
    if (event.type === "advance.confirmed") advancesConfirmed += BigInt(event.data.amount);
    if (event.type === "obligation.created") obligationsTotal += BigInt(event.data.amount);
    if (event.type === "obligation.adjusted") obligationsTotal -= BigInt(event.data.originalAmount);
    if (event.type === "obligation.created" && event.data.protected) {
      protectedCount += 1;
      assert.equal(event.data.amount, "0");
      assert.equal(event.data.saleAmount, "1000000000");
      assert.ok(event.data.obligationId, "the protected sale records a stored obligation");
    }
  }
  assert.equal(protectedCount, 1, "the small sale recorded a protection event");

  const balances = await relationshipBalances();
  assert.equal(advancesConfirmed.toString(), balances.totalAdvancesConfirmed);
  assert.equal(obligationsTotal.toString(), balances.totalObligations);
});

test("idempotency keys replay and conflict correctly", async () => {
  const body = {
    relationshipId: state.relationship.id,
    description: "Second stock advance",
    amountBaseUnits: "5000000000",
    asset: RVD,
  };
  const headers = { "Idempotency-Key": "advance-key-1" };
  const first = await call("POST", "/advances", { token: state.supplier.token, body, headers });
  assert.equal(first.status, 201, JSON.stringify(first.body));

  const replay = await call("POST", "/advances", { token: state.supplier.token, body, headers });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.id, first.body.id, "the replay returns the first result");
  assert.deepEqual(replay.body, first.body);

  const list = await call("GET", `/advances?relationshipId=${state.relationship.id}&limit=100`, {
    token: state.supplier.token,
  });
  const matches = list.body.items.filter((item) => item.description === "Second stock advance");
  assert.equal(matches.length, 1, "the repeated write created one record");

  const conflict = await call("POST", "/advances", {
    token: state.supplier.token,
    body: { ...body, amountBaseUnits: "6000000000" },
    headers,
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "idempotency_conflict");

  const balances = await relationshipBalances();
  assert.equal(balances.totalAdvancesConfirmed, "10000000000", "a recorded advance does not move confirmed totals");
});

test("version conflicts are reported with the current version", async () => {
  const current = await call("GET", `/obligations/${state.obligation1RemainderId}`, {
    token: state.retailer.token,
  });
  assert.equal(current.status, 200);
  assert.equal(current.body.version, 1);

  const stale = await call("POST", `/obligations/${state.obligation1RemainderId}/adjust`, {
    token: state.retailer.token,
    body: { newAmountBaseUnits: "2000000000", reason: "Working from a stale read.", expectedVersion: 99 },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, "version_conflict");
  assert.equal(stale.body.error.details.currentVersion, 1);

  const fresh = await call("POST", `/obligations/${state.obligation1RemainderId}/adjust`, {
    token: state.retailer.token,
    body: { newAmountBaseUnits: "2500000000", reason: "Confirming the agreed amount.", expectedVersion: 1 },
  });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  assert.equal(fresh.body.status, "pending");

  const freshConfirmed = await call(
    "POST",
    `/obligations/${state.obligation1RemainderId}/adjust/${fresh.body.id}/confirm`,
    { token: state.supplier.token, body: {} },
  );
  assert.equal(freshConfirmed.status, 200, JSON.stringify(freshConfirmed.body));
  assert.equal(freshConfirmed.body.status, "applied");
  state.obligation1RemainderId = freshConfirmed.body.newObligationId;
});

test("receipt validates against the contract", async () => {
  const sale1 = state.sales[0];
  const receipt = await call("GET", `/receipts/${sale1.id}`, { token: state.retailer.token });
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
  assert.deepEqual(validateReceipt(receipt.body), [], "the receipt passes contract validation");
  assert.equal(receipt.body.paymentMethod, "cash");
  assert.equal(receipt.body.paymentHash, null, "a cash receipt carries no payment reference");
  assert.equal(receipt.body.invoiceStatus, "Paid");
  assert.equal(receipt.body.feeBaseUnits, "0");
  assert.equal(receipt.body.obligation.amountBaseUnits, "2500000000");
  assert.equal(receipt.body.obligation.state, "Due");

  const smallSale = state.sales[2];
  const protectedReceipt = await call("GET", `/receipts/${smallSale.id}`, {
    token: state.retailer.token,
  });
  assert.equal(protectedReceipt.status, 200, JSON.stringify(protectedReceipt.body));
  assert.deepEqual(validateReceipt(protectedReceipt.body), [], "the protected receipt passes validation");
  assert.equal(protectedReceipt.body.paymentMethod, "cash");
  assert.equal(protectedReceipt.body.obligation.amountBaseUnits, "0");
  assert.equal(protectedReceipt.body.obligation.state, "Waived", "the protected receipt reports the Waived record");
  assert.equal(protectedReceipt.body.obligation.id, state.protectedObligation.id);
  assert.equal(protectedReceipt.body.obligation.shareReason, "protected");
  assert.equal(protectedReceipt.body.obligation.floatProtectionBaseUnits, "2000000000");
  const stored = await call("GET", `/obligations/${protectedReceipt.body.obligation.id}`, {
    token: state.retailer.token,
  });
  assert.equal(stored.status, 200, "the receipt obligation is a stored record");
  assert.ok(isChainHash(receipt.body.chainHash));
  assert.equal(receipt.body.chainHash, GENESIS, "the receipt carries the chain identity the merchant node reports");

  const unpaid = await call("POST", "/sales", {
    token: state.retailer.token,
    body: {
      tillId: state.till.id,
      relationshipId: state.relationship.id,
      amountBaseUnits: "500000000",
      asset: RVD,
      paymentMethod: "cash",
    },
  });
  assert.equal(unpaid.status, 201);
  const missing = await call("GET", `/receipts/${unpaid.body.id}`, { token: state.retailer.token });
  assert.equal(missing.status, 404);
});

test("audit events paginate by cursor", async () => {
  const first = await call("GET", `/audit-events?relationshipId=${state.relationship.id}&limit=2`, {
    token: state.supplier.token,
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.items.length, 2);
  assert.ok(first.body.nextCursor, "a next cursor is offered");

  const second = await call(
    "GET",
    `/audit-events?relationshipId=${state.relationship.id}&limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}`,
    { token: state.supplier.token },
  );
  assert.equal(second.status, 200);
  assert.ok(second.body.items.length >= 1);
  const firstIds = new Set(first.body.items.map((event) => event.id));
  for (const event of second.body.items) {
    assert.ok(!firstIds.has(event.id), "pages do not overlap");
  }

  const badLimit = await call("GET", `/audit-events?relationshipId=${state.relationship.id}&limit=0`, {
    token: state.supplier.token,
  });
  assert.equal(badLimit.status, 400);

  const badCursor = await call(
    "GET",
    `/audit-events?relationshipId=${state.relationship.id}&cursor=not-a-cursor`,
    { token: state.supplier.token },
  );
  assert.equal(badCursor.status, 400);
});

test("sessions and party checks guard the records", async () => {
  const anonymous = await call("GET", `/relationships/${state.relationship.id}`);
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.body.error.code, "unauthorized");
  assert.equal(anonymous.body.error.retryable, false);

  const anonymousWrite = await call("POST", "/advances", {
    body: { relationshipId: state.relationship.id, description: "No session", amountBaseUnits: "1", asset: RVD },
  });
  assert.equal(anonymousWrite.status, 401);

  const wrongPassword = await call("POST", "/auth/session", {
    body: { email: "supplier@example.com", password: "wrong-password" },
  });
  assert.equal(wrongPassword.status, 401);

  const retailer2 = await makeMerchant("Retailer Two", "retailer2@example.com", "retailer2-pass", "shop");
  const otherRelationship = await call("POST", "/relationships", {
    token: state.supplier.token,
    body: {
      retailerId: retailer2.merchant.id,
      terms: {
        cadence: "per_sale",
        supplierShareBps: 5000,
        floatProtectionBaseUnits: "0",
        graceDays: 1,
        disputeWindowHours: 24,
      },
    },
  });
  assert.equal(otherRelationship.status, 201);

  const outsiderRead = await call("GET", `/relationships/${otherRelationship.body.id}`, {
    token: state.retailer.token,
  });
  assert.equal(outsiderRead.status, 404, "a retailer cannot read another pair's relationship, and cannot probe that it exists");
  assert.equal(outsiderRead.body.error.code, "not_found");

  const profileRead = await call("GET", `/merchants/${state.retailer.merchant.id}`, {
    token: state.supplier.token,
  });
  assert.equal(profileRead.status, 403, "merchant profiles are self only");

  const retailerAdvance = await call("POST", "/advances", {
    token: state.retailer.token,
    body: {
      relationshipId: state.relationship.id,
      description: "Retailer recording an advance",
      amountBaseUnits: "100000000",
      asset: RVD,
    },
  });
  assert.equal(retailerAdvance.status, 403, "only the supplier records advances");
});

test("fiber sale carries a live invoice and QR payload", async () => {
  const nodeInfo = await fetch(merchantRpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "node_info", params: [] }),
  }).then((response) => response.json());
  const nodeChainHash = nodeInfo.result.chain_hash;
  assert.ok(isChainHash(nodeChainHash));
  assert.equal(nodeChainHash, GENESIS);

  const sale = await call("POST", "/sales", {
    token: state.retailer.token,
    body: {
      tillId: state.till.id,
      relationshipId: state.relationship.id,
      amountBaseUnits: "100000000",
      asset: RVD,
      description: "Fiber checkout sale",
      paymentMethod: "fiber",
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  assert.equal(sale.body.status, "AwaitingPayment");
  assert.equal(sale.body.qrPayload.v, 1);
  assert.equal(sale.body.qrPayload.chainHash, nodeChainHash, "the payload carries the chain hash the node reports");
  assert.equal(sale.body.qrPayload.tillId, state.till.id);
  assert.equal(sale.body.qrPayload.saleId, sale.body.id);
  assert.equal(sale.body.qrPayload.amountBaseUnits, "100000000");
  assert.ok(sale.body.qrPayload.invoice.startsWith("fibt1"), "the invoice came from the merchant node");

  const cashOnFiber = await call("POST", `/sales/${sale.body.id}/cash-payment`, {
    token: state.retailer.token,
    body: {},
  });
  assert.equal(cashOnFiber.status, 409);

  const cancelled = await call("POST", `/sales/${sale.body.id}/cancel`, {
    token: state.retailer.token,
    body: {},
  });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, "Cancelled");
  assert.equal(cancelled.body.qrPayload, null);

  const read = await call("GET", `/sales/${sale.body.id}`, { token: state.supplier.token });
  assert.equal(read.status, 200);
  assert.equal(read.body.status, "Cancelled");
  assert.equal(read.body.attempts.length, 1);
  // Cancelling the sale cancels its invoice on the node, and
  // the attempt record carries that outcome.
  assert.equal(read.body.attempts[0].invoiceStatus, "Cancelled");
  assert.equal(read.body.attempts[0].payerStatus, "Created");
});

test("a retailer adjustment proposal changes nothing until the supplier confirms", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "10000000000");
  await pairCashSale(pair, "5000000000");
  const [obligation] = await pairObligations(pair);
  assert.equal(obligation.amountBaseUnits, "3000000000");
  assert.equal(obligation.state, "Due");

  const proposal = await call("POST", `/obligations/${obligation.id}/adjust`, {
    token: pair.retailer.token,
    body: { newAmountBaseUnits: "2000000000", reason: "The delivery was short by one carton." },
  });
  assert.equal(proposal.status, 201, JSON.stringify(proposal.body));
  assert.equal(proposal.body.status, "pending");
  assert.equal(proposal.body.retailerConfirmed, true);
  assert.equal(proposal.body.supplierConfirmed, false);
  assert.equal(proposal.body.obligationId, obligation.id);
  assert.equal(proposal.body.newAmountBaseUnits, "2000000000");
  assert.equal(proposal.body.proposedBy, pair.retailer.merchant.id);

  let balances = await pairBalances(pair);
  assert.equal(balances.totalObligations, "3000000000", "a retailer-only proposal leaves balances unchanged");

  const stillDue = await call("GET", `/obligations/${obligation.id}`, { token: pair.supplier.token });
  assert.equal(stillDue.body.state, "Due");
  assert.equal(stillDue.body.amountBaseUnits, "3000000000");
  assert.equal(stillDue.body.version, 1);

  const second = await call("POST", `/obligations/${obligation.id}/adjust`, {
    token: pair.supplier.token,
    body: { newAmountBaseUnits: "2500000000", reason: "A second proposal while one waits." },
  });
  assert.equal(second.status, 409, "one pending proposal at a time");
  assert.equal(second.body.error.code, "conflict");

  const proposerConfirm = await call(
    "POST",
    `/obligations/${obligation.id}/adjust/${proposal.body.id}/confirm`,
    { token: pair.retailer.token, body: {} },
  );
  assert.equal(proposerConfirm.status, 200);
  assert.equal(proposerConfirm.body.status, "pending", "the proposer confirming again is a no-op");

  balances = await pairBalances(pair);
  assert.equal(balances.totalObligations, "3000000000");

  const confirmed = await call("POST", `/obligations/${obligation.id}/adjust/${proposal.body.id}/confirm`, {
    token: pair.supplier.token,
    body: {},
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.status, "applied");
  assert.ok(confirmed.body.newObligationId);
  assert.ok(confirmed.body.effectiveAt);

  balances = await pairBalances(pair);
  assert.equal(balances.totalObligations, "2000000000", "the agreed amount applies on confirmation");
});

test("an adjustment agreed down to nothing waives the remainder", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "10000000000");
  const sale = await pairCashSale(pair, "5000000000");
  const [obligation] = await pairObligations(pair);
  assert.equal(obligation.amountBaseUnits, "3000000000");

  const proposal = await call("POST", `/obligations/${obligation.id}/adjust`, {
    token: pair.supplier.token,
    body: { newAmountBaseUnits: "0", reason: "The stock was returned in full." },
  });
  assert.equal(proposal.status, 201, JSON.stringify(proposal.body));

  const confirmed = await call("POST", `/obligations/${obligation.id}/adjust/${proposal.body.id}/confirm`, {
    token: pair.retailer.token,
    body: {},
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.status, "applied");

  const remainder = await call("GET", `/obligations/${confirmed.body.newObligationId}`, {
    token: pair.retailer.token,
  });
  assert.equal(remainder.status, 200);
  assert.equal(remainder.body.state, "Waived");
  assert.equal(remainder.body.amountBaseUnits, "0");
  assert.equal(remainder.body.dueAt, obligation.dueAt, "the remainder keeps the original due time");

  const balances = await pairBalances(pair);
  assert.equal(balances.totalObligations, "0", "the full amount leaves the totals");
  assert.equal(balances.outstandingObligations, "0");
  assert.equal(balances.totalAdvancesConfirmed, "10000000000");

  const receipt = await call("GET", `/receipts/${sale.id}`, { token: pair.retailer.token });
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
  assert.deepEqual(validateReceipt(receipt.body), [], "the waived receipt passes contract validation");
  assert.equal(receipt.body.paymentMethod, "cash");
  assert.equal(receipt.body.obligation.state, "Waived");
  assert.equal(receipt.body.obligation.amountBaseUnits, "0");
  assert.equal(receipt.body.obligation.id, confirmed.body.newObligationId);
});

test("a disputed advance keeps its place in the confirmed pool", async () => {
  const pair = await makePair();
  const first = await pairAdvance(pair, "10000000000");
  assert.ok(first.confirmedAt, "confirmation stamps the confirmation time");
  const second = await pairAdvance(pair, "5000000000");

  await pairCashSale(pair, "5000000000");
  let balances = await pairBalances(pair);
  assert.equal(balances.totalAdvancesConfirmed, "15000000000");
  assert.equal(balances.totalObligations, "3000000000");

  const noReason = await call("POST", `/advances/${second.id}/dispute`, { token: pair.retailer.token, body: {} });
  assert.equal(noReason.status, 400, "an advance dispute needs a stated reason");
  const blankReason = await call("POST", `/advances/${second.id}/dispute`, { token: pair.retailer.token, body: { reason: "   " } });
  assert.equal(blankReason.status, 400, "a blank dispute reason is refused");
  assert.equal(noReason.body.error.details.field, "reason");

  const disputed = await call("POST", `/advances/${second.id}/dispute`, {
    token: pair.retailer.token,
    body: { reason: "Two crates arrived damaged." },
  });
  assert.equal(disputed.status, 200, JSON.stringify(disputed.body));
  assert.equal(disputed.body.status, "Disputed");
  assert.equal(disputed.body.confirmedAt, second.confirmedAt);
  assert.equal(disputed.body.disputeReason, "Two crates arrived damaged.", "the record keeps the stated reason");

  const advances = await call("GET", `/advances?relationshipId=${pair.relationship.id}&limit=100`, {
    token: pair.supplier.token,
  });
  const listed = advances.body.items.find((advance) => advance.id === second.id);
  assert.equal(listed.disputeReason, "Two crates arrived damaged.", "both parties read the same reason");

  balances = await pairBalances(pair);
  assert.equal(balances.totalAdvancesConfirmed, "15000000000", "a disputed confirmed advance stays in the pool");
  assert.equal(balances.totalObligations, "3000000000");

  const reconfirmed = await call("POST", `/advances/${second.id}/confirm`, { token: pair.retailer.token, body: {} });
  assert.equal(reconfirmed.status, 200);
  assert.equal(reconfirmed.body.status, "Confirmed");
  assert.equal(
    reconfirmed.body.confirmedAt,
    second.confirmedAt,
    "re-confirmation keeps the original confirmation time",
  );

  const unconfirmed = await pairAdvance(pair, "2000000000", { confirm: false });
  const disputedEarly = await call("POST", `/advances/${unconfirmed.id}/dispute`, {
    token: pair.retailer.token,
    body: { reason: "The delivery has not arrived." },
  });
  assert.equal(disputedEarly.status, 200);
  assert.equal(disputedEarly.body.status, "Disputed");
  assert.equal(disputedEarly.body.confirmedAt, undefined);

  balances = await pairBalances(pair);
  assert.equal(
    balances.totalAdvancesConfirmed,
    "15000000000",
    "an advance disputed before confirmation never enters the pool",
  );

  const confirmedLate = await call("POST", `/advances/${unconfirmed.id}/confirm`, {
    token: pair.retailer.token,
    body: {},
  });
  assert.equal(confirmedLate.status, 200);
  assert.ok(confirmedLate.body.confirmedAt, "confirming after an early dispute stamps the time");

  balances = await pairBalances(pair);
  assert.equal(balances.totalAdvancesConfirmed, "17000000000");
});

test("the dispute window check counts from the confirmation time", async () => {
  const { isDisputeWithinWindow } = await import("../dist/ledger.js");
  const confirmedAt = "2026-12-07T00:00:00.000Z";
  assert.equal(isDisputeWithinWindow(confirmedAt, 48, new Date("2026-12-07T01:00:00.000Z")), true);
  assert.equal(
    isDisputeWithinWindow(confirmedAt, 48, new Date("2026-12-09T00:00:00.000Z")),
    true,
    "the boundary moment counts as inside the window",
  );
  assert.equal(isDisputeWithinWindow(confirmedAt, 48, new Date("2026-12-09T00:00:00.001Z")), false);
  assert.equal(isDisputeWithinWindow(confirmedAt, 1, new Date("2026-12-07T02:00:00.000Z")), false);
  assert.equal(isDisputeWithinWindow("not-a-time", 48, new Date("2026-12-07T01:00:00.000Z")), false);
});

test("concurrent cash payments respect the advance cap exactly", async () => {
  const pair = await makePair({ supplierShareBps: 10000, floatProtectionBaseUnits: "0" });
  await pairAdvance(pair, "1000000000");
  const sales = [];
  for (let i = 0; i < 10; i++) {
    const sale = await call("POST", "/sales", {
      token: pair.retailer.token,
      body: {
        tillId: pair.till.id,
        relationshipId: pair.relationship.id,
        amountBaseUnits: "300000000",
        asset: RVD,
        paymentMethod: "cash",
      },
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.body));
    sales.push(sale.body);
  }

  const payments = await Promise.all(
    sales.map((sale) => call("POST", `/sales/${sale.id}/cash-payment`, { token: pair.retailer.token, body: {} })),
  );
  for (const payment of payments) {
    assert.equal(payment.status, 200, JSON.stringify(payment.body));
    assert.equal(payment.body.status, "Paid");
  }

  const items = await pairObligations(pair);
  assert.equal(items.length, 10, "every paid sale records one obligation");
  const total = items.reduce((sum, item) => sum + BigInt(item.amountBaseUnits), 0n);
  assert.equal(total, 1000000000n, "obligations fill the advance cap and never pass it");
  const due = items.filter((item) => item.state === "Due");
  const waived = items.filter((item) => item.state === "Waived");
  assert.equal(due.length, 4);
  assert.equal(waived.length, 6);
  assert.deepEqual(
    due.map((item) => item.amountBaseUnits).sort(),
    ["100000000", "300000000", "300000000", "300000000"],
  );

  const waivedOnly = await call(
    "GET",
    `/obligations?relationshipId=${pair.relationship.id}&state=Waived&limit=100`,
    { token: pair.retailer.token },
  );
  assert.equal(waivedOnly.status, 200);
  assert.equal(waivedOnly.body.items.length, 6, "the state filter finds the Waived rows");

  const balances = await pairBalances(pair);
  assert.equal(balances.totalObligations, "1000000000");
  assert.equal(balances.outstandingObligations, "1000000000");
  assert.equal(balances.totalAdvancesConfirmed, "1000000000");

  const events = await call("GET", `/audit-events?relationshipId=${pair.relationship.id}&limit=100`, {
    token: pair.supplier.token,
  });
  assert.equal(events.status, 200);
  let rebuilt = 0n;
  for (const event of events.body.items) {
    if (event.type === "obligation.created") rebuilt += BigInt(event.data.amount);
    if (event.type === "obligation.adjusted") rebuilt -= BigInt(event.data.originalAmount);
  }
  assert.equal(rebuilt.toString(), balances.totalObligations, "the audit trail rebuilds the capped total");
});

test("concurrent writes with one idempotency key create one record", async () => {
  const pair = await makePair();
  const body = {
    relationshipId: pair.relationship.id,
    description: "Concurrent stock advance",
    amountBaseUnits: "4000000000",
    asset: RVD,
  };
  const headers = { "Idempotency-Key": "concurrent-advance-key" };
  const [first, second] = await Promise.all([
    call("POST", "/advances", { token: pair.supplier.token, body, headers }),
    call("POST", "/advances", { token: pair.supplier.token, body, headers }),
  ]);
  for (const result of [first, second]) {
    assert.ok(result.status === 201 || result.status === 409, `unexpected status ${result.status}`);
  }
  const created = [first, second].filter((result) => result.status === 201);
  assert.ok(created.length >= 1, "at least one request created the advance");
  if (created.length === 2) {
    assert.equal(created[0].body.id, created[1].body.id, "a replay returns the first result");
  }

  const list = await call("GET", `/advances?relationshipId=${pair.relationship.id}&limit=100`, {
    token: pair.supplier.token,
  });
  const matches = list.body.items.filter((item) => item.description === "Concurrent stock advance");
  assert.equal(matches.length, 1, "the concurrent writes created one advance");
});

test("a repeat write during a running write is refused, never duplicated", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "10000000000");
  const body = {
    tillId: pair.till.id,
    relationshipId: pair.relationship.id,
    amountBaseUnits: "100000000",
    asset: RVD,
    description: "Concurrent fiber sale",
    paymentMethod: "fiber",
  };
  const headers = { "Idempotency-Key": "concurrent-fiber-sale-key" };
  const [first, second] = await Promise.all([
    call("POST", "/sales", { token: pair.retailer.token, body, headers }),
    call("POST", "/sales", { token: pair.retailer.token, body, headers }),
  ]);
  for (const result of [first, second]) {
    assert.ok(result.status === 201 || result.status === 409, `unexpected status ${result.status}`);
    if (result.status === 409) {
      assert.equal(result.body.error.code, "conflict", "the repeat finds the first write still running");
    }
  }
  const created = [first, second].filter((result) => result.status === 201);
  assert.ok(created.length >= 1, "at least one request created the sale");
  if (created.length === 2) {
    assert.equal(created[0].body.id, created[1].body.id, "a replay returns the first result");
  }

  const events = await call("GET", `/audit-events?relationshipId=${pair.relationship.id}&limit=100`, {
    token: pair.supplier.token,
  });
  const saleCreations = events.body.items.filter((event) => event.type === "sale.created");
  assert.equal(saleCreations.length, 1, "the concurrent writes created one sale");
});

test("a sale on a paused relationship is refused", async () => {
  const pair = await makePair();
  const paused = await call("POST", `/relationships/${pair.relationship.id}/pause`, {
    token: pair.supplier.token,
    body: {},
  });
  assert.equal(paused.status, 200);
  assert.equal(paused.body.status, "Paused");

  const sale = await call("POST", "/sales", {
    token: pair.retailer.token,
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "100000000",
      asset: RVD,
      paymentMethod: "cash",
    },
  });
  assert.equal(sale.status, 409);
  assert.equal(sale.body.error.code, "conflict");
});

test("a sale on another merchant's till is refused", async () => {
  const pair = await makePair();
  const otherTill = await call("POST", `/merchants/${pair.supplier.merchant.id}/tills`, {
    token: pair.supplier.token,
    body: { label: "Supplier till" },
  });
  assert.equal(otherTill.status, 201);

  const sale = await call("POST", "/sales", {
    token: pair.retailer.token,
    body: {
      tillId: otherTill.body.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "100000000",
      asset: RVD,
      paymentMethod: "cash",
    },
  });
  assert.equal(sale.status, 403);
  assert.equal(sale.body.error.code, "forbidden");
});

test("the supplier cannot confirm an advance", async () => {
  const pair = await makePair();
  const advance = await pairAdvance(pair, "1000000000", { confirm: false });
  const attempt = await call("POST", `/advances/${advance.id}/confirm`, { token: pair.supplier.token, body: {} });
  assert.equal(attempt.status, 403);
  assert.equal(attempt.body.error.code, "forbidden");
  assert.equal(attempt.body.error.details.requiredRole, "retailer", "the refusal names the required role");
});

test("wrong-role calls are refused with the required role named", async () => {
  const pair = await makePair();
  const advance = await pairAdvance(pair, "10000000000", { confirm: false });

  const retailerAdvance = await call("POST", "/advances", {
    token: pair.retailer.token,
    body: {
      relationshipId: pair.relationship.id,
      description: "A retailer cannot record advances.",
      amountBaseUnits: "1000000000",
      asset: RVD,
    },
  });
  assert.equal(retailerAdvance.status, 403);
  assert.equal(retailerAdvance.body.error.details.requiredRole, "supplier");

  const supplierConfirm = await call("POST", `/advances/${advance.id}/confirm`, {
    token: pair.supplier.token,
    body: {},
  });
  assert.equal(supplierConfirm.status, 403);
  assert.equal(supplierConfirm.body.error.details.requiredRole, "retailer");

  const supplierSale = await call("POST", "/sales", {
    token: pair.supplier.token,
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "1000000000",
      asset: RVD,
      paymentMethod: "cash",
    },
  });
  assert.equal(supplierSale.status, 403, "a supplier cannot sell on the retailer's till");

  await call("POST", `/advances/${advance.id}/confirm`, { token: pair.retailer.token, body: {} });
  const sale = await pairCashSale(pair, "5000000000");
  const supplierCash = await call("POST", `/sales/${sale.id}/cash-payment`, { token: pair.supplier.token, body: {} });
  assert.equal(supplierCash.status, 403);
  assert.equal(supplierCash.body.error.details.requiredRole, "retailer");

  const supplierCancel = await call("POST", `/sales/${sale.id}/cancel`, { token: pair.supplier.token, body: {} });
  assert.equal(supplierCancel.status, 403);
  assert.equal(supplierCancel.body.error.details.requiredRole, "retailer");

  const events = await call("GET", `/audit-events?relationshipId=${pair.relationship.id}&limit=100`, {
    token: pair.retailer.token,
  });
  const rejections = events.body.items.filter((event) => event.type === "merchant.role_rejected");
  assert.ok(rejections.length >= 4, "role refusals land on the relationship audit trail");
  assert.ok(rejections.every((event) => typeof event.data.requiredRole === "string"));

  const session = await call("POST", "/auth/session", {
    body: { email: pair.supplier.merchant.email, password: "pair-supplier-pass" },
  });
  assert.equal(session.status, 200);
  assert.ok(Array.isArray(session.body.roles), "sign-in carries the merchant's roles");
  const assignment = session.body.roles.find((entry) => entry.relationshipId === pair.relationship.id);
  assert.equal(assignment.role, "supplier");

  const profile = await call("GET", `/merchants/${pair.retailer.merchant.id}`, { token: pair.retailer.token });
  assert.equal(profile.status, 200);
  const retailerAssignment = profile.body.roles.find((entry) => entry.relationshipId === pair.relationship.id);
  assert.equal(retailerAssignment.role, "retailer");

  const otherProfile = await call("GET", `/merchants/${pair.retailer.merchant.id}`, { token: pair.supplier.token });
  assert.equal(otherProfile.status, 403);
  assert.equal(otherProfile.body.error.details.requiredRole, "owner");

  // An outsider's attempt writes nothing into the pair's trail.
  const outsider = await makeMerchant("Trail Outsider", "trail-outsider@example.com", "trail-outsider-pass");
  const outsiderAttempt = await call("POST", `/sales/${sale.id}/cancel`, { token: outsider.token, body: {} });
  assert.equal(outsiderAttempt.status, 404, "an outsider is answered as if the record did not exist");
  const afterEvents = await call("GET", `/audit-events?relationshipId=${pair.relationship.id}&limit=100`, {
    token: pair.retailer.token,
  });
  const afterRejections = afterEvents.body.items.filter((event) => event.type === "merchant.role_rejected");
  assert.equal(afterRejections.length, rejections.length, "the outsider attempt added no audit event");
  assert.ok(afterRejections.every((event) => event.actorId !== outsider.merchant.id), "no outsider event sits on the trail");
});

test("closing a relationship waits for every open record to settle", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "10000000000");
  const sale = await pairCashSale(pair, "5000000000");
  const [obligation] = await pairObligations(pair);
  assert.equal(obligation.state, "Due");

  const blocked = await call("POST", `/relationships/${pair.relationship.id}/close`, { token: pair.supplier.token, body: {} });
  assert.equal(blocked.status, 409, "an unsettled obligation blocks closing");
  assert.equal(blocked.body.error.details.openObligations, 1);

  const openSale = await call("POST", "/sales", {
    token: pair.retailer.token,
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "100000000",
      asset: RVD,
      paymentMethod: "cash",
    },
  });
  assert.equal(openSale.status, 201, JSON.stringify(openSale.body));
  const blockedBySale = await call("POST", `/relationships/${pair.relationship.id}/close`, { token: pair.supplier.token, body: {} });
  assert.equal(blockedBySale.status, 409, "an open sale blocks closing");
  assert.equal(blockedBySale.body.error.details.openSales, 1);
  const cancelled = await call("POST", `/sales/${openSale.body.id}/cancel`, { token: pair.retailer.token, body: {} });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));

  // Waive the obligation through an agreed adjustment to 0, then
  // the relationship carries nothing open.
  const proposal = await call("POST", `/obligations/${obligation.id}/adjust`, {
    token: pair.supplier.token,
    body: { newAmountBaseUnits: "0", reason: "Settled in kind at the shop." },
  });
  assert.equal(proposal.status, 201, JSON.stringify(proposal.body));
  const detail = await call("GET", `/obligations/${obligation.id}`, { token: pair.retailer.token });
  assert.ok(detail.body.pendingProposal, "the adjustment waits on the other party");
  const confirmed = await call("POST", `/obligations/${obligation.id}/adjust/${proposal.body.id}/confirm`, {
    token: pair.retailer.token,
    body: {},
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));

  const closed = await call("POST", `/relationships/${pair.relationship.id}/close`, { token: pair.retailer.token, body: {} });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.status, "Closed");
  assert.equal(closed.body.lastSaleAt, openSale.body.createdAt, "the row carries the last sale time");

  const events = await call("GET", `/audit-events?relationshipId=${pair.relationship.id}&limit=100`, {
    token: pair.supplier.token,
  });
  const closeEvent = events.body.items.find((event) => event.type === "relationship.closed");
  assert.ok(closeEvent, "closing lands on the audit trail");
  assert.equal(closeEvent.data.closedByRole, "retailer");

  const lateSale = await call("POST", "/sales", {
    token: pair.retailer.token,
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "100000000",
      asset: RVD,
      paymentMethod: "cash",
    },
  });
  assert.equal(lateSale.status, 409, "a closed relationship takes no new sales");
  const lateDispute = await call("POST", `/obligations/${obligation.id}/dispute`, {
    token: pair.supplier.token,
    body: { reason: "Too late now." },
  });
  assert.equal(lateDispute.status, 409, "a closed relationship takes no obligation writes");
  const readBack = await call("GET", `/relationships/${pair.relationship.id}`, { token: pair.supplier.token });
  assert.equal(readBack.status, 200, "records stay readable after closing");
  assert.equal(readBack.body.status, "Closed");
});

test("sales and receipts list newest first for the parties only", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "10000000000");
  const first = await pairCashSale(pair, "2000000000");
  const second = await pairCashSale(pair, "3000000000");

  const sales = await call("GET", `/sales?relationshipId=${pair.relationship.id}`, { token: pair.supplier.token });
  assert.equal(sales.status, 200, JSON.stringify(sales.body));
  assert.deepEqual(sales.body.items.map((entry) => entry.id), [second.id, first.id], "newest sale first");
  for (const entry of sales.body.items) {
    assert.ok(!("invoice" in entry), "list items carry no invoice string");
    // The list shape is the contract list item exactly: a field
    // added to the single-sale response must never appear here.
    assert.deepEqual(
      Object.keys(entry).sort(),
      ["amountBaseUnits", "asset", "attempts", "createdAt", "id", "paidAt", "paymentMethod", "qrPayload", "receiving", "relationshipId", "status", "tillId", "version"],
      "list items carry the contract list fields only",
    );
    assert.equal(entry.qrPayload, null, "list items carry no QR payload");
  }
  const paidOnly = await call("GET", `/sales?relationshipId=${pair.relationship.id}&status=Paid`, { token: pair.retailer.token });
  assert.equal(paidOnly.body.items.length, 2);
  const badStatus = await call("GET", `/sales?relationshipId=${pair.relationship.id}&status=Settled`, { token: pair.retailer.token });
  assert.equal(badStatus.status, 400, "an unknown sale status is refused");

  const receipts = await call("GET", `/receipts?relationshipId=${pair.relationship.id}`, { token: pair.supplier.token });
  assert.equal(receipts.status, 200, JSON.stringify(receipts.body));
  assert.deepEqual(receipts.body.items.map((entry) => entry.saleId), [second.id, first.id], "newest receipt first");
  assert.equal(receipts.body.items[0].amountBaseUnits, "3000000000");
  assert.equal(receipts.body.items[0].chainHash, GENESIS, "listed receipts carry the node chain identity");

  const detail = await call("GET", `/relationships/${pair.relationship.id}`, { token: pair.supplier.token });
  assert.equal(detail.body.lastSaleAt, second.createdAt, "the relationship row names the last sale time");

  const outsider = await makeMerchant("List Reader Outsider", "list-reader@example.com", "list-reader-pass");
  const outsiderSales = await call("GET", `/sales?relationshipId=${pair.relationship.id}`, { token: outsider.token });
  assert.equal(outsiderSales.status, 404, "an outsider reads no sales");
  const outsiderReceipts = await call("GET", `/receipts?relationshipId=${pair.relationship.id}`, { token: outsider.token });
  assert.equal(outsiderReceipts.status, 404, "an outsider reads no receipts");
});

test("a malformed same-merchant relationship carries no role", async () => {
  const solo = await makeMerchant("Solo Trader", "solo-trader@example.com", "solo-trader-pass");
  // A relationship naming the same merchant on both sides cannot
  // be created through the API; write the malformed row the way
  // damaged storage would hold it, then read it back.
  const db = new DatabaseSync(join(scratchDir, "rovlo.db"));
  const terms = JSON.stringify({ cadence: "per_sale", supplierShareBps: 5000, floatProtectionBaseUnits: "0", graceDays: 0, disputeWindowHours: 72 });
  db.prepare(
    `INSERT INTO relationships (id, supplier_id, retailer_id, status, terms_json, supplier_confirmed, retailer_confirmed, terms_version, version, created_at)
     VALUES (?, ?, ?, 'Active', ?, 1, 1, 1, 1, ?)`,
  ).run("rel_malformed01", solo.merchant.id, solo.merchant.id, terms, new Date().toISOString());
  db.close();

  const profile = await call("GET", `/merchants/${solo.merchant.id}`, { token: solo.token });
  assert.equal(profile.status, 200);
  assert.ok(
    !profile.body.roles.some((entry) => entry.relationshipId === "rel_malformed01"),
    "the malformed row carries no role assignment",
  );
  const read = await call("GET", "/relationships/rel_malformed01", { token: solo.token });
  assert.equal(read.status, 404, "authorization holds no role on the malformed row");
  const listed = await call("GET", "/relationships", { token: solo.token });
  assert.equal(listed.status, 200);
  assert.ok(
    !listed.body.items.some((entry) => entry.id === "rel_malformed01"),
    "the malformed row never lists",
  );
});

test("a pending terms proposal reads across sessions until confirmed", async () => {
  const pair = await makePair();
  const proposed = await call("POST", `/relationships/${pair.relationship.id}/terms`, {
    token: pair.retailer.token,
    body: {
      terms: { cadence: "weekly", supplierShareBps: 5000, floatProtectionBaseUnits: "0", graceDays: 5, disputeWindowHours: 48 },
    },
  });
  assert.equal(proposed.status, 201, JSON.stringify(proposed.body));

  const supplierView = await call("GET", `/relationships/${pair.relationship.id}`, { token: pair.supplier.token });
  assert.ok(supplierView.body.pendingTermsProposal, "the other party sees the waiting proposal");
  assert.equal(supplierView.body.pendingTermsProposal.id, proposed.body.id);
  assert.equal(supplierView.body.pendingTermsProposal.proposedBy, pair.retailer.merchant.id);
  assert.equal(supplierView.body.pendingTermsProposal.supplierConfirmed, false);

  const closedOver = await call("POST", `/relationships/${pair.relationship.id}/close`, { token: pair.supplier.token, body: {} });
  assert.equal(closedOver.status, 200, "a waiting terms proposal does not block closing");
  assert.equal(closedOver.body.pendingTermsProposal, null, "closing supersedes the waiting proposal");
  const events = await call("GET", `/audit-events?relationshipId=${pair.relationship.id}&limit=100`, {
    token: pair.retailer.token,
  });
  const closeEvent = events.body.items.find((event) => event.type === "relationship.closed");
  assert.deepEqual(closeEvent.data.supersededTermsProposalIds, [proposed.body.id], "the close records the superseded proposal");

  const confirmed = await call("POST", `/relationships/${pair.relationship.id}/terms/${proposed.body.id}/confirm`, {
    token: pair.supplier.token,
    body: {},
  });
  assert.equal(confirmed.status, 409, "a superseded proposal on a closed relationship cannot be confirmed");

  const live = await makePair();
  const liveProposal = await call("POST", `/relationships/${live.relationship.id}/terms`, {
    token: live.retailer.token,
    body: {
      terms: { cadence: "weekly", supplierShareBps: 5000, floatProtectionBaseUnits: "0", graceDays: 5, disputeWindowHours: 48 },
    },
  });
  assert.equal(liveProposal.status, 201, JSON.stringify(liveProposal.body));
  const applied = await call("POST", `/relationships/${live.relationship.id}/terms/${liveProposal.body.id}/confirm`, {
    token: live.supplier.token,
    body: {},
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  const afterView = await call("GET", `/relationships/${live.relationship.id}`, { token: live.retailer.token });
  assert.equal(afterView.body.pendingTermsProposal, null, "an applied proposal no longer waits");
  assert.equal(afterView.body.terms.cadence, "weekly");
});

test("the public config serves the explorer base without a credential", async () => {
  const config = await call("GET", "/config");
  assert.equal(config.status, 200, JSON.stringify(config.body));
  assert.equal(config.body.network, "testnet");
  assert.match(config.body.explorerBaseUrl, /^https:\/\/[^/]+$/, "an https origin with no path");
});

test("the relationships list is scoped to the caller and filters by role and status", async () => {
  const pair = await makePair();
  const second = await makePair();
  const outsider = await makeMerchant("List Outsider", "list-outsider@example.com", "list-outsider-pass");

  const mine = await call("GET", "/relationships?limit=100", { token: pair.supplier.token });
  assert.equal(mine.status, 200);
  assert.ok(mine.body.items.some((entry) => entry.id === pair.relationship.id));
  assert.ok(!mine.body.items.some((entry) => entry.id === second.relationship.id), "another pair's relationship stays hidden");

  const asSupplier = await call("GET", "/relationships?role=supplier&limit=100", { token: pair.supplier.token });
  assert.ok(asSupplier.body.items.every((entry) => entry.supplierId === pair.supplier.merchant.id));
  const asRetailer = await call("GET", "/relationships?role=retailer&limit=100", { token: pair.supplier.token });
  assert.ok(!asRetailer.body.items.some((entry) => entry.id === pair.relationship.id));

  const active = await call("GET", "/relationships?status=Active&limit=100", { token: pair.retailer.token });
  assert.ok(active.body.items.every((entry) => entry.status === "Active"));
  const invited = await call("GET", "/relationships?status=Invited&limit=100", { token: pair.retailer.token });
  assert.ok(!invited.body.items.some((entry) => entry.id === pair.relationship.id));

  const badRole = await call("GET", "/relationships?role=owner", { token: pair.retailer.token });
  assert.equal(badRole.status, 400);
  const badStatus = await call("GET", "/relationships?status=Open", { token: pair.retailer.token });
  assert.equal(badStatus.status, 400);

  const empty = await call("GET", "/relationships", { token: outsider.token });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.items, []);

  const anotherRetailer = await makeMerchant("Second Retailer", "second-retailer@example.com", "second-retailer-pass", "shop");
  const secondInvite = await call("POST", "/relationships", {
    token: pair.supplier.token,
    body: {
      retailerId: anotherRetailer.merchant.id,
      terms: { cadence: "per_sale", supplierShareBps: 5000, floatProtectionBaseUnits: "0", graceDays: 1, disputeWindowHours: 24 },
    },
  });
  assert.equal(secondInvite.status, 201);

  const firstPage = await call("GET", "/relationships?limit=1", { token: pair.supplier.token });
  assert.equal(firstPage.body.items.length, 1);
  assert.ok(firstPage.body.nextCursor, "a full page carries a cursor");
  const secondPage = await call("GET", `/relationships?limit=1&cursor=${encodeURIComponent(firstPage.body.nextCursor)}`, {
    token: pair.supplier.token,
  });
  assert.notEqual(secondPage.body.items[0]?.id, firstPage.body.items[0].id, "the cursor advances the page");
});

test("the obligation detail carries the pending adjustment proposal", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "10000000000");
  await pairCashSale(pair, "5000000000");
  const [obligation] = await pairObligations(pair);

  const before = await call("GET", `/obligations/${obligation.id}`, { token: pair.supplier.token });
  assert.equal(before.status, 200);
  assert.equal(before.body.pendingProposal, undefined, "no proposal pending yet");

  const proposal = await call("POST", `/obligations/${obligation.id}/adjust`, {
    token: pair.retailer.token,
    body: { newAmountBaseUnits: "1500000000", reason: "Half the stock arrived damaged." },
  });
  assert.equal(proposal.status, 201, JSON.stringify(proposal.body));

  const detail = await call("GET", `/obligations/${obligation.id}`, { token: pair.supplier.token });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.pendingProposal.id, proposal.body.id);
  assert.equal(detail.body.pendingProposal.newAmountBaseUnits, "1500000000");
  assert.equal(detail.body.pendingProposal.status, "pending");
  assert.equal(detail.body.pendingProposal.obligationId, obligation.id);

  const confirmed = await call("POST", `/obligations/${obligation.id}/adjust/${proposal.body.id}/confirm`, {
    token: pair.supplier.token,
    body: {},
  });
  assert.equal(confirmed.status, 200);
  const after = await call("GET", `/obligations/${obligation.id}`, { token: pair.supplier.token });
  assert.equal(after.body.pendingProposal, undefined, "an applied proposal leaves the detail");
});

test("the supplier share rounds down and the remainder stays with the retailer", async () => {
  const pair = await makePair({ supplierShareBps: 3333 });
  await pairAdvance(pair, "10000000000");
  await pairCashSale(pair, "100000001");
  const [obligation] = await pairObligations(pair);
  // floor(100000001 * 3333 / 10000) = 33330000, rounded down to
  // the nearest 0.001 RVD (100000 base units at 8 decimals).
  assert.equal(obligation.amountBaseUnits, "33300000");
  assert.equal(obligation.state, "Due");
});

test("due times follow the cadence in UTC", () => {
  const sunday = new Date("2026-12-06T15:30:00.000Z"); // a Sunday
  assert.equal(computeDueAt(null, "rel", "weekly", sunday), "2026-12-07T00:00:00.000Z");
  assert.equal(computeDueAt(null, "rel", "end_of_day", sunday), "2026-12-07T00:00:00.000Z");
  const monday = new Date("2026-12-07T00:00:00.000Z");
  assert.equal(computeDueAt(null, "rel", "weekly", monday), "2026-12-14T00:00:00.000Z");
  assert.equal(computeDueAt(null, "rel", "per_sale", sunday), "2026-12-06T15:30:00.000Z");
  assert.equal(isProposalExpired("2026-12-07T00:00:00.000Z", new Date("2026-12-07T00:00:01.000Z")), true);
  assert.equal(isProposalExpired("2026-12-07T00:00:00.000Z", new Date("2026-12-06T23:59:59.000Z")), false);
});

test("an expired adjustment proposal cannot be confirmed and no longer blocks a new one", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "10000000000");
  await pairCashSale(pair, "5000000000");
  const [obligation] = await pairObligations(pair);

  const proposal = await call("POST", `/obligations/${obligation.id}/adjust`, {
    token: pair.retailer.token,
    body: { newAmountBaseUnits: "2000000000", reason: "Part of the stock arrived damaged." },
  });
  assert.equal(proposal.status, 201, JSON.stringify(proposal.body));
  assert.ok(proposal.body.expiresAt > proposal.body.createdAt);

  // Move the expiry into the past, the way the passing of 7 days
  // would. The database file is the scratch file this suite created.
  const db = new DatabaseSync(join(scratchDir, "rovlo.db"));
  db.prepare("UPDATE adjustment_proposals SET expires_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", proposal.body.id);
  db.close();

  const confirm = await call("POST", `/obligations/${obligation.id}/adjust/${proposal.body.id}/confirm`, {
    token: pair.supplier.token,
    body: {},
  });
  assert.equal(confirm.status, 409);
  assert.equal(confirm.body.error.code, "conflict");

  const balances = await pairBalances(pair);
  assert.equal(balances.totalObligations, "3000000000", "the expired proposal changed nothing");

  const fresh = await call("POST", `/obligations/${obligation.id}/adjust`, {
    token: pair.retailer.token,
    body: { newAmountBaseUnits: "2000000000", reason: "Part of the stock arrived damaged." },
  });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
});

test("the public till view carries only public fields", async () => {
  const pair = await makePair();
  const view = await call("GET", `/tills/${pair.till.id}`);
  assert.equal(view.status, 200);
  assert.deepEqual(Object.keys(view.body).sort(), ["label", "merchantName", "tillId"]);
  assert.equal(view.body.tillId, pair.till.id);
  assert.equal(view.body.merchantName, pair.retailer.merchant.name);
  assert.equal(view.body.label, "Pair till");
});

test("an unrelated merchant cannot dispute an obligation", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "10000000000");
  await pairCashSale(pair, "5000000000");
  const [obligation] = await pairObligations(pair);

  const outsider = await makeMerchant("Outsider One", "outsider@example.com", "outsider-pass");
  const attempt = await call("POST", `/obligations/${obligation.id}/dispute`, {
    token: outsider.token,
    body: { reason: "An outsider has no standing here." },
  });
  assert.equal(attempt.status, 404, "an outsider is answered as if the record did not exist");
  assert.equal(attempt.body.error.code, "not_found");
});
