// Settlement checks for the Rovlo backend.
//
// The suite runs the built backend against the live three-node
// Fiber mesh. The hub node plays the customer: it pays merchant
// invoices over real channels. Every figure asserted here comes
// from channel balances read on the nodes and from the ledger
// records the backend returns.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

process.env.NO_PROXY = "127.0.0.1,localhost";

const PORT = 18790;
const BASE = `http://127.0.0.1:${PORT}`;
const CKB = { code: "CKB", decimals: 8 };
const RVD = {
  code: "RVD",
  decimals: 8,
  udtTypeScript: {
    codeHash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
    hashType: "type",
    args: "0x3317ed02a56e10fdd29bfb9bb687c9976e4eacbc59da9d4185420b8e3725370c00000000",
  },
};
const MERCHANT_RPC = process.env.FIBER_MERCHANT_RPC ?? "http://127.0.0.1:8227/";
const SUPPLIER_RPC = process.env.FIBER_SUPPLIER_RPC ?? "http://127.0.0.1:8237/";
const HUB_RPC = process.env.FIBER_HUB_RPC ?? "http://127.0.0.1:8247/";
const HUB_PUBKEY = process.env.FIBER_HUB_PUBKEY ?? "030382ce9ccfa73dd50134cc431cb3c12b4e50d2632da29683be7849827df206ab";
const SUPPLIER_PUBKEY = process.env.FIBER_SUPPLIER_PUBKEY ?? "021174b1ab67e3a914525d7964183d04b70d8098e86329d94da5cd10984c56c880";

let scratchDir;
let server;
let pairCounter = 0;

async function rpc(url, method, params = []) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const payload = await response.json();
  if (payload.error) throw new Error(`${method}: ${payload.error.message}`);
  return payload.result;
}

async function channelLocal(url, peerPubkey) {
  const result = await rpc(url, "list_channels", [{}]);
  let total = 0n;
  for (const channel of result.channels) {
    if (channel.pubkey === peerPubkey && !channel.funding_udt_type_script) {
      total += BigInt(channel.local_balance);
    }
  }
  return total;
}

async function rvdChannelLocal(url, peerPubkey) {
  const result = await rpc(url, "list_channels", [{}]);
  let total = 0n;
  for (const channel of result.channels) {
    const script = channel.funding_udt_type_script;
    if (channel.pubkey === peerPubkey && script && script.args === RVD.udtTypeScript.args) {
      total += BigInt(channel.local_balance);
    }
  }
  return total;
}

async function startServer(extraEnv = {}) {
  server = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ROVLO_DB_PATH: join(scratchDir, "rovlo.db"),
      ROVLO_RECONCILE_INTERVAL_MS: "200",
      NO_PROXY: "127.0.0.1,localhost",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (chunk) => { log += chunk; });
  server.stderr.on("data", (chunk) => { log += chunk; });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.status === 200 || (response.status === 503 && extraEnv.ROVLO_TEST_ALLOW_DEGRADED === "1")) return;
    } catch {
      // Server not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`backend did not start: ${log}`);
}

async function stopServer() {
  if (!server) return;
  const done = new Promise((resolve) => server.once("exit", resolve));
  server.kill("SIGKILL");
  await done;
  server = undefined;
}

async function call(method, path, { token, body } = {}) {
  const response = await fetch(BASE + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
}

async function waitFor(label, check, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function makeMerchant(name, email, password, accountRole) {
  const created = await call("POST", "/merchants", { body: { name, email, password, ...(accountRole ? { accountRole } : {}) } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const session = await call("POST", "/auth/session", { body: { email, password } });
  assert.equal(session.status, 200, JSON.stringify(session.body));
  return { merchant: created.body, token: session.body.token };
}

async function makePair() {
  pairCounter += 1;
  const suffix = pairCounter;
  const supplier = await makeMerchant(`Settle Supplier ${suffix}`, `settle-supplier-${suffix}@example.com`, "settle-supplier-pass", "supplier");
  const retailer = await makeMerchant(`Settle Retailer ${suffix}`, `settle-retailer-${suffix}@example.com`, "settle-retailer-pass", "shop");
  const till = await call("POST", `/merchants/${retailer.merchant.id}/tills`, {
    token: retailer.token,
    body: { label: "Settlement till" },
  });
  assert.equal(till.status, 201);
  const relationship = await call("POST", "/relationships", {
    token: supplier.token,
    body: {
      retailerId: retailer.merchant.id,
      terms: { cadence: "per_sale", supplierShareBps: 6000, floatProtectionBaseUnits: "0", graceDays: 3, disputeWindowHours: 48 },
    },
  });
  assert.equal(relationship.status, 201, JSON.stringify(relationship.body));
  const accepted = await call("POST", `/relationships/${relationship.body.id}/accept`, { token: retailer.token, body: {} });
  assert.equal(accepted.status, 200);
  return { supplier, retailer, till: till.body, relationship: relationship.body };
}

async function pairAdvance(pair, amount, asset = CKB) {
  const advance = await call("POST", "/advances", {
    token: pair.supplier.token,
    body: { relationshipId: pair.relationship.id, description: "Settlement stock advance", amountBaseUnits: amount, asset },
  });
  assert.equal(advance.status, 201, JSON.stringify(advance.body));
  const confirmed = await call("POST", `/advances/${advance.body.id}/confirm`, { token: pair.retailer.token, body: {} });
  assert.equal(confirmed.status, 200);
  return confirmed.body;
}

async function fiberSale(pair, amount, asset = CKB) {
  const sale = await call("POST", "/sales", {
    token: pair.retailer.token,
    body: { tillId: pair.till.id, relationshipId: pair.relationship.id, amountBaseUnits: amount, asset, paymentMethod: "fiber" },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  return sale.body;
}

// The hub pays like a customer wallet would. Route building can
// refuse a first attempt while channel knowledge refreshes, so a
// route refusal is retried a few times before the test gives up.
async function hubPays(invoice) {
  let lastError;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      return await rpc(HUB_RPC, "send_payment", [{ invoice }]);
    } catch (error) {
      lastError = error;
      if (!String(error.message).includes("no path found")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  throw lastError;
}

async function saleState(pair, saleId) {
  const result = await call("GET", `/sales/${saleId}`, { token: pair.retailer.token });
  assert.equal(result.status, 200);
  return result.body;
}

async function obligations(pair) {
  const result = await call("GET", `/obligations?relationshipId=${pair.relationship.id}&limit=100`, { token: pair.retailer.token });
  assert.equal(result.status, 200);
  return result.body.items;
}

async function obligationDetail(pair, obligationId) {
  const result = await call("GET", `/obligations/${obligationId}`, { token: pair.supplier.token });
  assert.equal(result.status, 200);
  return result.body;
}

async function balances(pair) {
  const result = await call("GET", `/relationships/${pair.relationship.id}`, { token: pair.supplier.token });
  assert.equal(result.status, 200);
  return result.body.balances;
}

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-settlement-test-"));
  await startServer();
});

after(async () => {
  await stopServer();
  rmSync(scratchDir, { recursive: true, force: true });
});

test("full loop: customer payment settles the supplier leg over Fiber", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const merchantBefore = await channelLocal(MERCHANT_RPC, HUB_PUBKEY);
  const supplierBefore = await channelLocal(SUPPLIER_RPC, HUB_PUBKEY);

  const sale = await fiberSale(pair, "500000000");
  assert.equal(sale.status, "AwaitingPayment");
  await hubPays(sale.invoice);

  const paid = await waitFor("sale Paid", async () => {
    const state = await saleState(pair, sale.id);
    return state.status === "Paid" ? state : null;
  });
  assert.equal(paid.attempts[0].invoiceStatus, "Paid");

  const settled = await waitFor("obligation Settled", async () => {
    const items = await obligations(pair);
    return items.length === 1 && items[0].state === "Settled" ? items[0] : null;
  });
  assert.equal(settled.amountBaseUnits, "300000000");
  assert.ok(settled.settlementProof);
  assert.equal(settled.settlementProof.preimageRevealed, true);
  assert.equal(settled.settlementProof.recipientRole, "supplier");
  assert.equal(settled.settlementProof.amountBaseUnits, "300000000");

  const detail = await obligationDetail(pair, settled.id);
  const settledAttempts = detail.settlementAttempts.filter((a) => a.status === "settled");
  assert.equal(settledAttempts.length, 1);
  const fee = BigInt(settledAttempts[0].feeBaseUnits ?? "0");

  const figures = await balances(pair);
  assert.equal(figures.totalSettled, "300000000");
  assert.equal(figures.outstandingObligations, "0");
  assert.equal(figures.advanceBalanceRemaining, "700000000");

  // Channel balance reads can lag the recipient-side Paid read by a
  // commitment round. Wait for both balances to reach the exact
  // settled values instead of reading once.
  const settledBalances = await waitFor("channel balances settled", async () => {
    const merchantAfter = await channelLocal(MERCHANT_RPC, HUB_PUBKEY);
    const supplierAfter = await channelLocal(SUPPLIER_RPC, HUB_PUBKEY);
    return merchantAfter - merchantBefore === 200000000n - fee && supplierAfter - supplierBefore === 300000000n
      ? { merchantAfter, supplierAfter }
      : null;
  });
  assert.equal(settledBalances.merchantAfter - merchantBefore, 200000000n - fee, "merchant keeps the sale minus the settled share and fee");
  assert.equal(settledBalances.supplierAfter - supplierBefore, 300000000n, "supplier receives exactly the settled share");

  const payment = await call("GET", `/payments/${settled.settlementPaymentHash}`, { token: pair.supplier.token });
  assert.equal(payment.status, 200);
  assert.equal(payment.body.kind, "settlement");
  assert.equal(payment.body.live.invoiceStatus, "Paid");
});

test("Rovlo Dollar sale settles the supplier leg in RVD", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "10000000000", RVD);
  const merchantBefore = await rvdChannelLocal(MERCHANT_RPC, HUB_PUBKEY);
  const supplierBefore = await rvdChannelLocal(SUPPLIER_RPC, HUB_PUBKEY);

  const sale = await fiberSale(pair, "500000000", RVD);
  assert.equal(sale.status, "AwaitingPayment");
  assert.equal(sale.asset.code, "RVD");
  await hubPays(sale.invoice);

  const paid = await waitFor("RVD sale Paid", async () => {
    const state = await saleState(pair, sale.id);
    return state.status === "Paid" ? state : null;
  });
  assert.equal(paid.attempts[0].invoiceStatus, "Paid");

  const settled = await waitFor("RVD obligation Settled", async () => {
    const items = await obligations(pair);
    return items.length === 1 && items[0].state === "Settled" ? items[0] : null;
  });
  assert.equal(settled.amountBaseUnits, "300000000");
  assert.equal(settled.asset.code, "RVD");
  assert.ok(settled.settlementProof);
  assert.equal(settled.settlementProof.assetCode, "RVD");
  assert.equal(settled.settlementProof.amountBaseUnits, "300000000");
  assert.equal(settled.settlementProof.recipientRole, "supplier");

  const detail = await obligationDetail(pair, settled.id);
  const settledAttempts = detail.settlementAttempts.filter((a) => a.status === "settled");
  assert.equal(settledAttempts.length, 1);
  const fee = BigInt(settledAttempts[0].feeBaseUnits ?? "0");

  // Channel balance reads can lag the recipient-side Paid read by a
  // commitment round. Wait for both balances to reach the exact
  // settled values instead of reading once.
  const settledBalances = await waitFor("RVD channel balances settled", async () => {
    const merchantAfter = await rvdChannelLocal(MERCHANT_RPC, HUB_PUBKEY);
    const supplierAfter = await rvdChannelLocal(SUPPLIER_RPC, HUB_PUBKEY);
    return merchantAfter - merchantBefore === 200000000n - fee && supplierAfter - supplierBefore === 300000000n
      ? { merchantAfter, supplierAfter }
      : null;
  });
  assert.equal(settledBalances.merchantAfter - merchantBefore, 200000000n - fee, "merchant keeps the RVD sale minus the settled share and fee");
  assert.equal(settledBalances.supplierAfter - supplierBefore, 300000000n, "supplier receives exactly the settled RVD share");

  const payment = await call("GET", `/payments/${settled.settlementPaymentHash}`, { token: pair.supplier.token });
  assert.equal(payment.status, 200);
  assert.equal(payment.body.kind, "settlement");
  assert.equal(payment.body.live.invoiceStatus, "Paid");
});

test("supplier unreachable leaves the leg Pending, and a retry settles it once", async () => {
  await stopServer();
  await startServer({ FIBER_SUPPLIER_RPC: "http://127.0.0.1:9/", ROVLO_TEST_ALLOW_DEGRADED: "1" });
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await fiberSale(pair, "500000000");
  await hubPays(sale.invoice);

  const pending = await waitFor("obligation Pending", async () => {
    const items = await obligations(pair);
    return items.length === 1 && items[0].state === "Pending" ? items[0] : null;
  });
  assert.match(pending.pendingReason, /unreachable/);
  const figures = await balances(pair);
  assert.equal(figures.outstandingObligations, "300000000");
  assert.equal(figures.totalSettled, "0");

  await stopServer();
  await startServer();
  const retry = await call("POST", `/obligations/${pending.id}/retry`, { token: pair.retailer.token, body: {} });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));

  const settled = await waitFor("obligation Settled after retry", async () => {
    const items = await obligations(pair);
    return items[0].state === "Settled" ? items[0] : null;
  });
  const detail = await obligationDetail(pair, settled.id);
  assert.equal(detail.settlementAttempts.filter((a) => a.status === "settled").length, 1, "exactly one settlement lands");
  assert.ok(detail.settlementAttempts.length >= 2, "the failed attempts stay on record");
});

test("concurrent retries settle exactly once, never twice", async () => {
  await stopServer();
  await startServer({ FIBER_SUPPLIER_RPC: "http://127.0.0.1:9/", ROVLO_TEST_ALLOW_DEGRADED: "1" });
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await fiberSale(pair, "500000000");
  const supplierBefore = await channelLocal(SUPPLIER_RPC, HUB_PUBKEY);
  await hubPays(sale.invoice);
  const pending = await waitFor("obligation Pending", async () => {
    const items = await obligations(pair);
    return items.length === 1 && items[0].state === "Pending" ? items[0] : null;
  });

  await stopServer();
  await startServer();
  // Four retries at once, plus the background reconciler: the
  // attempt reservation must let exactly one dispatch through.
  const retries = await Promise.all(
    Array.from({ length: 4 }, () => call("POST", `/obligations/${pending.id}/retry`, { token: pair.retailer.token, body: {} })),
  );
  for (const retry of retries) {
    assert.ok(retry.status === 200 || retry.status === 409, JSON.stringify(retry.body));
  }
  const settled = await waitFor("obligation Settled after concurrent retries", async () => {
    const items = await obligations(pair);
    return items[0].state === "Settled" ? items[0] : null;
  });
  const detail = await obligationDetail(pair, settled.id);
  assert.equal(detail.settlementAttempts.filter((a) => a.status === "settled").length, 1, "exactly one settlement lands");
  await waitFor("supplier balance settles", async () => {
    const now = await channelLocal(SUPPLIER_RPC, HUB_PUBKEY);
    return now === supplierBefore + 300000000n ? true : null;
  });
  const supplierAfter = await channelLocal(SUPPLIER_RPC, HUB_PUBKEY);
  assert.equal(supplierAfter - supplierBefore, 300000000n, "supplier received exactly 3 CKB, paid exactly once");
  const late = await call("POST", `/obligations/${pending.id}/retry`, { token: pair.retailer.token, body: {} });
  assert.equal(late.status, 409, "retry after Settled is refused");
});

test("an unpaid invoice expires, and a fresh invoice completes the sale", async () => {
  await stopServer();
  await startServer({ ROVLO_INVOICE_EXPIRY_SECONDS: "2" });
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await fiberSale(pair, "500000000");

  const expired = await waitFor("sale Expired", async () => {
    const state = await saleState(pair, sale.id);
    return state.status === "Expired" ? state : null;
  }, 20000);
  assert.equal(expired.attempts[0].invoiceStatus, "Expired");
  assert.equal((await obligations(pair)).length, 0, "no obligation exists for an expired sale");

  const reissued = await call("POST", `/sales/${sale.id}/invoice`, { token: pair.retailer.token, body: {} });
  assert.equal(reissued.status, 200, JSON.stringify(reissued.body));
  assert.equal(reissued.body.status, "AwaitingPayment");
  assert.notEqual(reissued.body.attempts[1].paymentHash, expired.attempts[0].paymentHash);

  await hubPays(reissued.body.invoice);
  await waitFor("sale Paid after reissue", async () => {
    const state = await saleState(pair, sale.id);
    return state.status === "Paid" ? state : null;
  });
  const settled = await waitFor("obligation Settled after reissue", async () => {
    const items = await obligations(pair);
    return items.length === 1 && items[0].state === "Settled" ? items[0] : null;
  });
  assert.equal(settled.amountBaseUnits, "300000000");
  await stopServer();
  await startServer();
});

test("a refund after settlement is refused and the settlement stands", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await fiberSale(pair, "500000000");
  await hubPays(sale.invoice);
  await waitFor("obligation Settled", async () => {
    const items = await obligations(pair);
    return items.length === 1 && items[0].state === "Settled" ? items[0] : null;
  });

  // No payer identity is stored with the sale, so a refund
  // invoice cannot be bound to the customer who paid and the
  // shop node does not pay it, whoever presents it.
  const customerInvoice = await rpc(HUB_RPC, "new_invoice", [{ amount: "0x1dcd6500", currency: "Fibt", expiry: "0xe10" }]);
  const refund = await call("POST", `/sales/${sale.id}/refund`, {
    token: pair.retailer.token,
    body: { invoice: customerInvoice.invoice_address },
  });
  assert.equal(refund.status, 409, JSON.stringify(refund.body));
  assert.match(refund.body.error.message, /cannot confirm this refund invoice belongs to the customer who paid/);

  const state = await saleState(pair, sale.id);
  assert.equal(state.status, "Paid", "the sale stays Paid on record");
  const items = await obligations(pair);
  assert.equal(items[0].state, "Settled", "the settled supplier leg is never clawed back");
  const figures = await balances(pair);
  assert.equal(figures.totalSettled, "300000000");

  const receipt = await call("GET", `/receipts/${sale.id}`, { token: pair.retailer.token });
  assert.equal(receipt.status, 200);
  assert.equal(receipt.body.obligation.state, "Settled");
});

test("a refund before settlement is refused and the share stays owed", async () => {
  await stopServer();
  await startServer({ FIBER_SUPPLIER_RPC: "http://127.0.0.1:9/", ROVLO_TEST_ALLOW_DEGRADED: "1" });
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await fiberSale(pair, "500000000");
  await hubPays(sale.invoice);
  const pending = await waitFor("obligation Pending", async () => {
    const items = await obligations(pair);
    return items.length === 1 && items[0].state === "Pending" ? items[0] : null;
  });

  const customerInvoice = await rpc(HUB_RPC, "new_invoice", [{ amount: "0x1dcd6500", currency: "Fibt", expiry: "0xe10" }]);
  const refund = await call("POST", `/sales/${sale.id}/refund`, {
    token: pair.retailer.token,
    body: { invoice: customerInvoice.invoice_address },
  });
  assert.equal(refund.status, 409, JSON.stringify(refund.body));

  const state = await saleState(pair, sale.id);
  assert.equal(state.status, "Paid", "the sale stays Paid on record");
  const events = await call("GET", `/audit-events?saleId=${sale.id}&limit=100`, { token: pair.supplier.token });
  assert.equal(events.status, 200);
  const proposed = events.body.items.find((e) => e.type === "obligation.adjustment_proposed");
  assert.equal(proposed, undefined, "a refused refund proposes no adjustment");
  const items = await obligations(pair);
  assert.equal(items.find((o) => o.id === pending.id).state, "Pending", "the supplier share stays owed");
  await stopServer();
  await startServer();
});

test("a backend restart mid-settlement still settles exactly once", async () => {
  await stopServer();
  await startServer({ FIBER_SUPPLIER_RPC: "http://127.0.0.1:9/", ROVLO_TEST_ALLOW_DEGRADED: "1" });
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await fiberSale(pair, "500000000");
  await hubPays(sale.invoice);
  await waitFor("obligation Pending before restart", async () => {
    const items = await obligations(pair);
    return items.length === 1 && items[0].state === "Pending" ? items[0] : null;
  });

  await stopServer();
  await startServer();
  const settled = await waitFor("obligation Settled after restart", async () => {
    const items = await obligations(pair);
    return items[0].state === "Settled" ? items[0] : null;
  }, 45000);
  const detail = await obligationDetail(pair, settled.id);
  assert.equal(detail.settlementAttempts.filter((a) => a.status === "settled").length, 1);
  const state = await saleState(pair, sale.id);
  assert.equal(state.status, "Paid");
});

test("ten concurrent sales settle exactly once with exact totals", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sales = [];
  for (let i = 0; i < 10; i += 1) {
    sales.push(await fiberSale(pair, "100000000"));
  }
  await Promise.all(sales.map((sale) => hubPays(sale.invoice)));

  await waitFor("all obligations Settled", async () => {
    const items = await obligations(pair);
    return items.length === 10 && items.every((o) => o.state === "Settled") ? items : null;
  }, 60000);
  const items = await obligations(pair);
  const total = items.reduce((sum, o) => sum + BigInt(o.amountBaseUnits), 0n);
  assert.equal(total, 600000000n);
  for (const obligation of items) {
    const detail = await obligationDetail(pair, obligation.id);
    assert.equal(detail.settlementAttempts.filter((a) => a.status === "settled").length, 1, "one settlement per obligation");
  }
  const figures = await balances(pair);
  assert.equal(figures.totalSettled, "600000000");
  assert.equal(figures.outstandingObligations, "0");
});

test("settlement endpoints refuse outsiders and anonymous callers", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await fiberSale(pair, "500000000");
  await hubPays(sale.invoice);
  await waitFor("sale Paid", async () => {
    const state = await saleState(pair, sale.id);
    return state.status === "Paid" ? state : null;
  });
  const [obligation] = await obligations(pair);
  const outsider = await makeMerchant("Settlement Outsider", "settlement-outsider@example.com", "outsider-pass");

  const refund = await call("POST", `/sales/${sale.id}/refund`, {
    token: outsider.token,
    body: { refundInvoice: "fibt1invalid", reason: "An outsider has no standing here." },
  });
  assert.equal(refund.status, 404, "an outsider is answered as if the record did not exist");

  const reissue = await call("POST", `/sales/${sale.id}/invoice`, { token: outsider.token, body: {} });
  assert.equal(reissue.status, 404);

  const retry = await call("POST", `/obligations/${obligation.id}/retry`, { token: outsider.token, body: {} });
  assert.equal(retry.status, 404);

  const anonymous = await call("POST", `/sales/${sale.id}/refund`, {
    body: { refundInvoice: "fibt1invalid", reason: "No session at all." },
  });
  assert.equal(anonymous.status, 401);
});

test("a payment landing at the expiry boundary is recovered, never stranded", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await fiberSale(pair, "500000000");

  // Stop the backend, pay the invoice, and record the sale as
  // Expired, the state a boundary race would leave behind. On
  // restart the reconciler must take the landed payment.
  await stopServer();
  await hubPays(sale.invoice);
  const db = new DatabaseSync(join(scratchDir, "rovlo.db"));
  db.prepare("UPDATE sales SET status = 'Expired' WHERE id = ?").run(sale.id);
  db.close();
  await startServer();

  await waitFor("sale recovered to Paid", async () => {
    const state = await saleState(pair, sale.id);
    return state.status === "Paid" ? state : null;
  });
  await waitFor("obligation Settled", async () => {
    const items = await obligations(pair);
    return items.length === 1 && items[0].state === "Settled" ? items : null;
  });
  const figures = await balances(pair);
  assert.equal(figures.totalSettled, "300000000");
});

test("every refund invoice is refused before any payment", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await fiberSale(pair, "500000000");
  await hubPays(sale.invoice);
  await waitFor("sale Paid", async () => {
    const state = await saleState(pair, sale.id);
    return state.status === "Paid" ? state : null;
  });

  // Wrong amount, right amount, and unreadable invoices all
  // meet the same refusal: none can be bound to the customer
  // who paid, so none is paid from the shop node.
  const wrongAmount = await rpc(HUB_RPC, "new_invoice", [{ amount: "0x1", currency: "Fibt", expiry: "0xe10" }]);
  const refused = await call("POST", `/sales/${sale.id}/refund`, {
    token: pair.retailer.token,
    body: { invoice: wrongAmount.invoice_address },
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));

  const garbage = await call("POST", `/sales/${sale.id}/refund`, {
    token: pair.retailer.token,
    body: { invoice: "fibt1notarealinvoice" },
  });
  assert.equal(garbage.status, 409, JSON.stringify(garbage.body));

  const state = await saleState(pair, sale.id);
  assert.equal(state.status, "Paid", "no refund moved on a refused invoice");
});

test("paying a superseded invoice after reissue settles nothing", async () => {
  await stopServer();
  await startServer({ ROVLO_INVOICE_EXPIRY_SECONDS: "2" });
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await fiberSale(pair, "500000000");
  const oldInvoice = sale.invoice;

  await waitFor("sale Expired", async () => {
    const state = await saleState(pair, sale.id);
    return state.status === "Expired" ? state : null;
  });
  const reissued = await call("POST", `/sales/${sale.id}/invoice`, { token: pair.retailer.token, body: {} });
  assert.equal(reissued.status, 200, JSON.stringify(reissued.body));
  assert.notEqual(reissued.body.invoice, oldInvoice);

  // The old invoice is expired at the node. Paying it cannot settle
  // the sale, and the sale keeps waiting on the fresh invoice.
  // The fresh invoice also carries the 2-second window, so the
  // sale may legitimately read Expired again by the time of the
  // read; either state proves the old payment settled nothing.
  await rpc(HUB_RPC, "send_payment", [{ invoice: oldInvoice }]).catch(() => null);
  await new Promise((resolve) => setTimeout(resolve, 800));
  const waiting = await saleState(pair, sale.id);
  assert.ok(
    waiting.status === "AwaitingPayment" || waiting.status === "Expired",
    `the superseded payment settled nothing (status ${waiting.status})`,
  );
  assert.equal((await obligations(pair)).length, 0);

  let payableInvoice = reissued.body.invoice;
  if (waiting.status === "Expired") {
    const again = await call("POST", `/sales/${sale.id}/invoice`, { token: pair.retailer.token, body: {} });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    payableInvoice = again.body.invoice;
  }
  await hubPays(payableInvoice);
  await waitFor("obligation Settled", async () => {
    const items = await obligations(pair);
    return items.length === 1 && items[0].state === "Settled" ? items : null;
  });
  const figures = await balances(pair);
  assert.equal(figures.totalSettled, "300000000", "settled once, on the fresh invoice only");
  await stopServer();
  await startServer();
});

test("a waiting sale's invoice stays payable across reconciliation", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await fiberSale(pair, "500000000");
  const paymentHash = sale.attempts[sale.attempts.length - 1].paymentHash;

  // Several reconciliation ticks pass with the invoice open.
  // The orphan sweep must never classify a waiting sale's
  // live invoice as orphaned.
  await new Promise((resolve) => setTimeout(resolve, 3500));
  const nodeInvoice = await rpc(MERCHANT_RPC, "get_invoice", [{ payment_hash: paymentHash }]);
  assert.equal(nodeInvoice.status, "Open", "the waiting sale's invoice stays open");
  const waiting = await saleState(pair, sale.id);
  assert.equal(waiting.status, "AwaitingPayment");

  await hubPays(sale.invoice);
  await waitFor("obligation Settled", async () => {
    const items = await obligations(pair);
    return items.length === 1 && items[0].state === "Settled" ? items : null;
  });
});

test("cancelling a sale cancels its invoice on the node", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await fiberSale(pair, "500000000");
  const paymentHash = sale.attempts[sale.attempts.length - 1].paymentHash;

  const cancelled = await call("POST", `/sales/${sale.id}/cancel`, { token: pair.retailer.token, body: {} });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.status, "Cancelled");

  // The invoice stops being payable at once: the node reads it
  // cancelled and the attempt record carries that outcome.
  const nodeInvoice = await rpc(MERCHANT_RPC, "get_invoice", [{ payment_hash: paymentHash }]);
  assert.equal(nodeInvoice.status, "Cancelled", "the node invoice is cancelled with the sale");
  const state = await saleState(pair, sale.id);
  const attempt = state.attempts.find((entry) => entry.paymentHash === paymentHash);
  assert.equal(attempt.invoiceStatus, "Cancelled", "the attempt record carries the cancellation");

  // Paying the cancelled invoice settles nothing and creates
  // no obligation.
  await rpc(HUB_RPC, "send_payment", [{ invoice: sale.invoice }]).catch(() => null);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const after = await saleState(pair, sale.id);
  assert.equal(after.status, "Cancelled");
  assert.equal((await obligations(pair)).length, 0, "a cancelled sale's invoice settles nothing");
});

test("a sale reservation that never completed is cancelled by reconciliation", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  // Write the stuck reservation the way a creation failure
  // after the reserve step would leave it: AwaitingPayment,
  // no invoice, created minutes ago.
  const db = new DatabaseSync(join(scratchDir, "rovlo.db"));
  const asset = JSON.stringify({ code: "CKB", decimals: 8 });
  const createdAt = new Date(Date.now() - 120000).toISOString();
  db.prepare(
    `INSERT INTO sales (id, till_id, relationship_id, amount_base_units, asset_json, description, status, payment_method, receiving, invoice, payment_hash, invoice_expires_at, version, created_at, paid_at)
     VALUES (?, ?, ?, '500000000', ?, NULL, 'AwaitingPayment', 'fiber', 'backend', NULL, NULL, NULL, 1, ?, NULL)`,
  ).run("sale_stuck0001", pair.till.id, pair.relationship.id, asset, createdAt);
  db.close();

  const cancelled = await waitFor("reserved sale cancelled", async () => {
    const state = await saleState(pair, "sale_stuck0001");
    return state.status === "Cancelled" ? state : null;
  });
  assert.equal(cancelled.status, "Cancelled");
  assert.equal((await obligations(pair)).length, 0, "the stuck reservation created no obligation");

  // The relationship is free to close once nothing else is open.
  const closed = await call("POST", `/relationships/${pair.relationship.id}/close`, { token: pair.supplier.token, body: {} });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
});

test("a cash sale waiting past a minute is never swept as a stuck reservation", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await call("POST", "/sales", {
    token: pair.retailer.token,
    body: { tillId: pair.till.id, relationshipId: pair.relationship.id, amountBaseUnits: "500000000", asset: CKB, paymentMethod: "cash" },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));

  // The retailer takes minutes to record the cash payment.
  // Cash sales carry no invoice by design, so age alone must
  // never read as a stuck fiber reservation.
  const db = new DatabaseSync(join(scratchDir, "rovlo.db"));
  db.prepare("UPDATE sales SET created_at = ? WHERE id = ?").run(new Date(Date.now() - 120000).toISOString(), sale.body.id);
  db.close();
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const waiting = await saleState(pair, sale.body.id);
  assert.equal(waiting.status, "AwaitingPayment", "the waiting cash sale survives reconciliation");

  const paid = await call("POST", `/sales/${sale.body.id}/cash-payment`, { token: pair.retailer.token, body: {} });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(paid.body.status, "Paid");
  await waitFor("obligation Settled", async () => {
    const items = await obligations(pair);
    return items.length === 1 && items[0].state === "Settled" ? items : null;
  });
  const figures = await balances(pair);
  assert.equal(figures.totalSettled, "300000000", "the late-recorded cash sale settles its share");
});

test("a reissued invoice is never expired by the superseded invoice's read", async () => {
  await stopServer();
  await startServer({ ROVLO_INVOICE_EXPIRY_SECONDS: "4" });
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await fiberSale(pair, "500000000");

  await waitFor("sale Expired", async () => {
    const state = await saleState(pair, sale.id);
    return state.status === "Expired" ? state : null;
  });
  const reissued = await call("POST", `/sales/${sale.id}/invoice`, { token: pair.retailer.token, body: {} });
  assert.equal(reissued.status, 200, JSON.stringify(reissued.body));
  assert.equal(reissued.body.status, "AwaitingPayment");
  const freshHash = reissued.body.attempts[reissued.body.attempts.length - 1].paymentHash;

  // The fresh invoice carries its own 4-second window. Across
  // the next 2 seconds the sale must stay waiting: the old
  // invoice's Expired read belongs to a superseded hash and
  // must never transition the sale again.
  for (let sample = 0; sample < 10; sample += 1) {
    const state = await saleState(pair, sale.id);
    assert.equal(state.status, "AwaitingPayment", `sample ${sample}: the reissued sale stays waiting`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const nodeInvoice = await rpc(MERCHANT_RPC, "get_invoice", [{ payment_hash: freshHash }]);
  assert.equal(nodeInvoice.status, "Open", "the fresh invoice reads Open on the node");

  await hubPays(reissued.body.invoice);
  await waitFor("obligation Settled", async () => {
    const items = await obligations(pair);
    return items.length === 1 && items[0].state === "Settled" ? items : null;
  });
  const figures = await balances(pair);
  assert.equal(figures.totalSettled, "300000000", "the reissued sale settles exactly once");
  await stopServer();
  await startServer();
});

test("a stale invoice read landing after a reissue transitions nothing", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await fiberSale(pair, "500000000");
  const oldHash = sale.attempts[sale.attempts.length - 1].paymentHash;
  await stopServer();

  // Drive one reconciliation tick directly, with the reissue
  // landing inside the node read: the read answers for the
  // old invoice while the sale row already carries the fresh
  // one. That interleaving is the C3 failure, made exact.
  const { Reconciler } = await import("../dist/reconciler.js");
  const { openDatabase } = await import("../dist/db.js");
  const db = openDatabase(join(scratchDir, "rovlo.db"));
  const reissueDuringRead = (freshHash) => {
    db.prepare("UPDATE sales SET payment_hash = ?, invoice = ? WHERE id = ?").run(freshHash, "fresh-invoice", sale.id);
  };
  let readStatus = "Expired";
  let freshHash = "hash_fresh_expired_branch";
  const merchant = {
    getInvoice: async () => { reissueDuringRead(freshHash); return { status: readStatus }; },
    cancelInvoice: async () => ({}),
    getPayment: async () => ({ status: "Failed" }),
  };
  const idle = {
    getInvoice: async () => ({ status: "Open" }),
    cancelInvoice: async () => ({}),
    newInvoice: async () => ({ invoice: "unused", paymentHash: "unused" }),
    getPayment: async () => ({ status: "Failed" }),
  };
  const reconciler = new Reconciler({
    db,
    merchant,
    supplier: idle,
    hub: idle,
    chainHash: async () => "0x00",
    config: { reconcileIntervalMs: 200, settlementEnabled: false, settlementMaxAttempts: 5, invoiceExpirySeconds: 3600, settlementMaxFeeBaseUnits: "0" },
  });

  await reconciler.tick();
  let row = db.prepare("SELECT status, payment_hash FROM sales WHERE id = ?").get(sale.id);
  assert.equal(row.status, "AwaitingPayment", "the superseded Expired read expires nothing");
  assert.equal(row.payment_hash, freshHash);

  // The Paid branch carries the same guard: a Paid read for
  // the superseded invoice must not pay the reissued sale.
  readStatus = "Paid";
  freshHash = "hash_fresh_paid_branch";
  db.prepare("UPDATE sales SET payment_hash = ? WHERE id = ?").run(oldHash, sale.id);
  await reconciler.tick();
  row = db.prepare("SELECT status, payment_hash FROM sales WHERE id = ?").get(sale.id);
  assert.equal(row.status, "AwaitingPayment", "the superseded Paid read pays nothing");
  assert.equal(row.payment_hash, freshHash);
  const obligationCount = db.prepare("SELECT COUNT(*) AS n FROM obligations WHERE relationship_id = ?").get(pair.relationship.id);
  assert.equal(Number(obligationCount.n), 0, "no obligation was created by a stale read");
  db.close();
  await startServer();
});

test("a refund racing a settlement retry settles once and pays no refund", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await fiberSale(pair, "500000000");
  await hubPays(sale.invoice);
  await waitFor("sale Paid", async () => {
    const state = await saleState(pair, sale.id);
    return state.status === "Paid" ? state : null;
  });
  const [obligation] = await obligations(pair);

  const customerInvoice = await rpc(HUB_RPC, "new_invoice", [{ amount: "0x1dcd6500", currency: "Fibt", expiry: "0xe10" }]);
  const [refund, retry] = await Promise.all([
    call("POST", `/sales/${sale.id}/refund`, { token: pair.retailer.token, body: { invoice: customerInvoice.invoice_address } }),
    call("POST", `/obligations/${obligation.id}/retry`, { token: pair.supplier.token, body: {} }),
  ]);
  assert.equal(refund.status, 409, JSON.stringify(refund.body));
  assert.ok(retry.status === 200 || retry.status === 409, JSON.stringify(retry.body));

  const state = await saleState(pair, sale.id);
  assert.equal(state.status, "Paid", "the sale stays Paid on record");
  await waitFor("obligation Settled", async () => {
    const items = await obligations(pair);
    const live = items.filter((o) => o.state !== "Adjusted");
    return live.length === 1 && live[0].state === "Settled" ? live : null;
  }, 60000);
  const figures = await balances(pair);
  assert.equal(figures.totalSettled, "300000000");
  assert.equal(figures.outstandingObligations, "0");
});

test("a disputed obligation is never dispatched for settlement", async () => {
  pairCounter += 1;
  const suffix = pairCounter;
  const supplier = await makeMerchant(`Settle Supplier ${suffix}`, `settle-supplier-${suffix}@example.com`, "settle-supplier-pass", "supplier");
  const retailer = await makeMerchant(`Settle Retailer ${suffix}`, `settle-retailer-${suffix}@example.com`, "settle-retailer-pass", "shop");
  const till = await call("POST", `/merchants/${retailer.merchant.id}/tills`, {
    token: retailer.token,
    body: { label: "Settlement till" },
  });
  assert.equal(till.status, 201);
  const relationship = await call("POST", "/relationships", {
    token: supplier.token,
    body: {
      retailerId: retailer.merchant.id,
      terms: { cadence: "weekly", supplierShareBps: 6000, floatProtectionBaseUnits: "0", graceDays: 3, disputeWindowHours: 48 },
    },
  });
  assert.equal(relationship.status, 201, JSON.stringify(relationship.body));
  const accepted = await call("POST", `/relationships/${relationship.body.id}/accept`, { token: retailer.token, body: {} });
  assert.equal(accepted.status, 200);
  const pair = { supplier, retailer, till: till.body, relationship: relationship.body };
  await pairAdvance(pair, "1000000000");
  const supplierBefore = await channelLocal(SUPPLIER_RPC, HUB_PUBKEY);
  const sale = await fiberSale(pair, "500000000");
  await hubPays(sale.invoice);
  await waitFor("sale Paid", async () => {
    const current = await saleState(pair, sale.id);
    return current.status === "Paid" ? current : null;
  });
  const listed = await waitFor("obligation created", async () => {
    const items = await obligations(pair);
    return items.length === 1 ? items : null;
  });
  const obligation = listed[0];
  assert.equal(obligation.state, "Due");
  const disputed = await call("POST", `/obligations/${obligation.id}/dispute`, {
    token: retailer.token,
    body: { reason: "The delivered stock was short." },
  });
  assert.equal(disputed.status, 200, JSON.stringify(disputed.body));
  const retry = await call("POST", `/obligations/${obligation.id}/retry`, { token: retailer.token, body: {} });
  assert.equal(retry.status, 409, "retry on a disputed obligation is refused");
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const detail = await obligationDetail(pair, obligation.id);
  assert.equal(detail.state, "Disputed");
  assert.equal(detail.settlementAttempts.length, 0, "no settlement attempt was dispatched");
  const supplierAfter = await channelLocal(SUPPLIER_RPC, HUB_PUBKEY);
  assert.equal(supplierAfter - supplierBefore, 0n, "no settlement funds moved");
});
