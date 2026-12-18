// API surface checks for the Rovlo backend.
//
// The suite runs the built backend against the live three-node
// Fiber mesh, with a local webhook receiver on loopback. A
// point-of-sale flow drives the main case: scoped keys create and
// read a real sale, the hub node pays its invoice over real
// channels, and signed webhooks report the payment and the
// settlement. Signatures are verified independently from the
// subscription secrets, and stored records are read back from the
// test database file.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ENDPOINTS, validateReceipt, verifyWebhookSignature } from "rovlo-contract";
import { routeAuthTable } from "../dist/app.js";
import { RateLimiter } from "../dist/ratelimit.js";
import { signWebhook } from "../dist/webhooks.js";

process.env.NO_PROXY = "127.0.0.1,localhost";

const PORT = 18791;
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
const HUB_RPC = process.env.FIBER_HUB_RPC ?? "http://127.0.0.1:8247/";
const PAYLOAD_DATA_KEYS = new Set([
  "relationshipId",
  "auditEventId",
  "saleId",
  "state",
  "advanceId",
  "obligationId",
  "paymentHash",
  "amountBaseUnits",
  "feeBaseUnits",
]);

let scratchDir;
let server;
let receiver;
let receiverBase;
let pairCounter = 0;
const received = [];
const flakyAttempts = new Map();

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

async function startServer(extraEnv = {}) {
  server = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ROVLO_DB_PATH: join(scratchDir, "rovlo.db"),
      ROVLO_RECONCILE_INTERVAL_MS: "200",
      ROVLO_WEBHOOK_ALLOW_LOOPBACK: "1",
      ROVLO_WEBHOOK_RETRY_BASE_MS: "50",
      ROVLO_WEBHOOK_INTERVAL_MS: "50",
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
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, headers: response.headers };
}

async function waitFor(label, check, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function readDb(work) {
  const db = new DatabaseSync(join(scratchDir, "rovlo.db"), { readOnly: true });
  try {
    return work(db);
  } finally {
    db.close();
  }
}

async function makeMerchant(name, email, password, accountRole) {
  const created = await call("POST", "/merchants", { body: { name, email, password, ...(accountRole ? { accountRole } : {}) } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const session = await call("POST", "/auth/session", { body: { email, password } });
  assert.equal(session.status, 200, JSON.stringify(session.body));
  return { merchant: created.body, token: session.body.token };
}

async function makePair(supplierShareBps = 6000) {
  pairCounter += 1;
  const suffix = pairCounter;
  const supplier = await makeMerchant(`Api Supplier ${suffix}`, `api-supplier-${suffix}@example.com`, "api-supplier-pass", "supplier");
  const retailer = await makeMerchant(`Api Retailer ${suffix}`, `api-retailer-${suffix}@example.com`, "api-retailer-pass", "shop");
  const till = await call("POST", `/merchants/${retailer.merchant.id}/tills`, {
    token: retailer.token,
    body: { label: "Api till" },
  });
  assert.equal(till.status, 201);
  const relationship = await call("POST", "/relationships", {
    token: supplier.token,
    body: {
      retailerId: retailer.merchant.id,
      terms: { cadence: "per_sale", supplierShareBps, floatProtectionBaseUnits: "0", graceDays: 3, disputeWindowHours: 48 },
    },
  });
  assert.equal(relationship.status, 201, JSON.stringify(relationship.body));
  const accepted = await call("POST", `/relationships/${relationship.body.id}/accept`, { token: retailer.token, body: {} });
  assert.equal(accepted.status, 200);
  return { supplier, retailer, till: till.body, relationship: relationship.body };
}

async function pairAdvance(pair, amount) {
  const advance = await call("POST", "/advances", {
    token: pair.supplier.token,
    body: { relationshipId: pair.relationship.id, description: "Api stock advance", amountBaseUnits: amount, asset: RVD },
  });
  assert.equal(advance.status, 201, JSON.stringify(advance.body));
  const confirmed = await call("POST", `/advances/${advance.body.id}/confirm`, { token: pair.retailer.token, body: {} });
  assert.equal(confirmed.status, 200);
  return confirmed.body;
}

async function createKey(merchant, label, scopes, headers = {}) {
  const created = await call("POST", "/api-keys", { token: merchant.token, body: { label, scopes }, headers });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body;
}

async function subscribe(merchant, path, events) {
  const created = await call("POST", "/webhooks", {
    token: merchant.token,
    body: { url: `${receiverBase}${path}`, events },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body;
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

async function obligations(pair, token) {
  const result = await call("GET", `/obligations?relationshipId=${pair.relationship.id}&limit=100`, { token: token ?? pair.retailer.token });
  if (result.status === 429) {
    // Polling can outrun the per-minute allowance while a leg is
    // still settling. Wait out the limit and let the caller poll
    // again instead of failing the wait.
    const waitSeconds = result.body?.error?.details?.retryAfterSeconds ?? 1;
    await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));
    return [];
  }
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.items;
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

// Independent receiver-side verification: rebuild the signature
// from the subscription secret and compare, with the timestamp
// held to the 300 second tolerance.
function assertSignature(secret, record) {
  const header = record.headers["rovlo-signature"];
  assert.ok(header, "delivery carries a signature header");
  const parts = Object.fromEntries(header.split(",").map((part) => part.split("=")));
  const timestamp = Number(parts.t);
  assert.ok(Number.isFinite(timestamp), "signature timestamp is numeric");
  assert.ok(Math.abs(Date.now() / 1000 - timestamp) <= 300, "signature timestamp inside tolerance");
  const signingKey = sha256Hex(secret);
  const expected = createHmac("sha256", signingKey).update(`${parts.t}.${record.rawBody}`).digest("hex");
  assert.equal(parts.v1, expected, "signature verifies against the subscription secret");
  assert.equal(record.headers["rovlo-delivery"], record.json.id, "delivery header matches the payload id");
  assert.equal(record.headers["rovlo-event"], record.json.event, "event header matches the payload event");
}

function assertPayloadShape(record) {
  assert.match(record.json.id, /^whd_[0-9a-f]{16}$/);
  assert.equal(typeof record.json.createdAt, "string");
  for (const key of Object.keys(record.json.data)) {
    assert.ok(PAYLOAD_DATA_KEYS.has(key), `payload data carries only ids, states, amounts, and hashes; found ${key}`);
  }
}

function deliveriesFor(path, event, saleId) {
  return received.filter(
    (record) => record.path === path && record.json.event === event && (!saleId || record.json.data.saleId === saleId),
  );
}

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-api-test-"));
  receiver = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try { json = JSON.parse(rawBody); } catch { json = null; }
      const record = { path: request.url, headers: request.headers, rawBody, json };
      received.push(record);
      if (request.url === "/flaky") {
        const deliveryId = request.headers["rovlo-delivery"];
        const count = (flakyAttempts.get(deliveryId) ?? 0) + 1;
        flakyAttempts.set(deliveryId, count);
        response.writeHead(count < 3 ? 500 : 200, { "Content-Type": "application/json" });
        response.end("{}");
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end("{}");
    });
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  receiverBase = `http://127.0.0.1:${receiver.address().port}`;
  await startServer();
});

after(async () => {
  await stopServer();
  receiver.close();
  rmSync(scratchDir, { recursive: true, force: true });
});

test("point-of-sale flow: scoped keys sell, webhooks report payment and settlement", async () => {
  // A 10 percent supplier share keeps the settlement leg at 5 RVD
  // on a 50 RVD sale, inside the default fee allowance the mesh
  // routes settle under.
  const pair = await makePair(1000);
  await pairAdvance(pair, "10000000000");

  const supplierKey = await createKey(pair.supplier, "Supplier terminal", ["sales.create", "settlement.read", "records.read"]);
  const retailerKey = await createKey(pair.retailer, "Retailer terminal", ["sales.create", "settlement.read", "records.read"]);
  assert.match(retailerKey.secret, /^rvk_live_[0-9a-f]{64}$/);

  const events = ["sale.paid", "obligation.settled", "advance.confirmed"];
  const supplierHook = await subscribe(pair.supplier, "/supplier", events);
  const retailerHook = await subscribe(pair.retailer, "/retailer", events);
  assert.match(retailerHook.secret, /^whsec_[0-9a-f]{64}$/);

  // A second advance, confirmed after subscribing, reaches both
  // receivers as advance.confirmed.
  const secondAdvance = await pairAdvance(pair, "5000000000");
  for (const [path, hook] of [["/supplier", supplierHook], ["/retailer", retailerHook]]) {
    const record = await waitFor(`advance.confirmed on ${path}`, async () =>
      received.find((r) => r.path === path && r.json.event === "advance.confirmed" && r.json.data.advanceId === secondAdvance.id));
    assertSignature(hook.secret, record);
    assertPayloadShape(record);
    assert.equal(record.json.data.state, "Confirmed");
    assert.equal(record.json.data.amountBaseUnits, "5000000000");
    assert.equal(record.json.data.relationshipId, pair.relationship.id);
  }

  const sale = await call("POST", "/sales", {
    token: retailerKey.secret,
    headers: { "Idempotency-Key": "pos-sale-1" },
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "5000000000",
      asset: RVD,
      paymentMethod: "fiber",
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  assert.equal(sale.body.status, "AwaitingPayment");
  assert.ok(sale.body.invoice);

  await hubPays(sale.body.invoice);

  const settled = await waitFor("obligation Settled", async () => {
    const items = await obligations(pair);
    return items.length === 1 && items[0].state === "Settled" ? items[0] : null;
  }, 60000);
  assert.equal(settled.amountBaseUnits, "500000000");

  for (const [path, hook] of [["/supplier", supplierHook], ["/retailer", retailerHook]]) {
    const paid = await waitFor(`sale.paid on ${path}`, async () => deliveriesFor(path, "sale.paid", sale.body.id)[0]);
    const settledRecord = await waitFor(`obligation.settled on ${path}`, async () =>
      deliveriesFor(path, "obligation.settled", sale.body.id)[0]);
    assertSignature(hook.secret, paid);
    assertSignature(hook.secret, settledRecord);
    assertPayloadShape(paid);
    assertPayloadShape(settledRecord);
    assert.equal(paid.json.data.state, "Paid");
    assert.equal(paid.json.data.amountBaseUnits, "5000000000");
    assert.ok(paid.json.data.paymentHash);
    assert.equal(settledRecord.json.data.state, "Settled");
    assert.equal(settledRecord.json.data.obligationId, settled.id);
    assert.equal(settledRecord.json.data.amountBaseUnits, "500000000");
    assert.equal(settledRecord.json.data.paymentHash, settled.settlementPaymentHash);
    const paidIndex = received.indexOf(paid);
    const settledIndex = received.indexOf(settledRecord);
    assert.ok(paidIndex < settledIndex, "sale.paid arrives before obligation.settled");
  }

  const payment = await call("GET", `/payments/${settled.settlementPaymentHash}`, { token: supplierKey.secret });
  assert.equal(payment.status, 200, JSON.stringify(payment.body));
  assert.equal(payment.body.kind, "settlement");
  assert.equal(payment.body.live.invoiceStatus, "Paid");

  const receipt = await call("GET", `/receipts/${sale.body.id}`, { token: retailerKey.secret });
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
  assert.equal(receipt.body.obligation.state, "Settled");
  assert.deepEqual(validateReceipt(receipt.body), []);

  const saleRead = await call("GET", `/sales/${sale.body.id}`, { token: retailerKey.secret });
  assert.equal(saleRead.status, 200);
  assert.equal(saleRead.body.status, "Paid");

  const paidRecord = deliveriesFor("/retailer", "sale.paid", sale.body.id)[0];
  const settledRecord = deliveriesFor("/retailer", "obligation.settled", sale.body.id)[0];
  console.log(`A3_EXAMPLE ${JSON.stringify({
    apiKeyId: retailerKey.id,
    apiKeySecret: `${retailerKey.secret.slice(0, 15)}...`,
    apiKeyCreatedAt: retailerKey.createdAt,
    subscriptionId: retailerHook.id,
    webhookSecret: `${retailerHook.secret.slice(0, 13)}...`,
    subscriptionCreatedAt: retailerHook.createdAt,
    relationshipId: pair.relationship.id,
    tillId: pair.till.id,
    saleId: sale.body.id,
    saleCreatedAt: sale.body.createdAt,
    saleInvoice: sale.body.invoice,
    salePaymentHash: paidRecord.json.data.paymentHash,
    obligationId: settled.id,
    settlementPaymentHash: settled.settlementPaymentHash,
    deliveryId: paidRecord.json.id,
    deliveryCreatedAt: paidRecord.json.createdAt,
    deliveryAuditEventId: paidRecord.json.data.auditEventId,
    settledDeliveryId: settledRecord.json.id,
    settledDeliveryCreatedAt: settledRecord.json.createdAt,
    settledDeliveryAuditEventId: settledRecord.json.data.auditEventId,
    signatureHeader: paidRecord.headers["rovlo-signature"],
    advanceId: secondAdvance.id,
    saleAmountBaseUnits: "5000000000",
    settledAmountBaseUnits: settled.amountBaseUnits,
    receiptFeeBaseUnits: receipt.body.feeBaseUnits,
    receiptPaidAt: receipt.body.paidAt,
    receiptChainHash: receipt.body.chainHash,
  })}`);
});

test("a key without the required scope is refused and the refusal is logged", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const readOnlyKey = await createKey(pair.retailer, "Records only", ["records.read"]);

  const read = await call("GET", `/advances?relationshipId=${pair.relationship.id}`, { token: readOnlyKey.secret });
  assert.equal(read.status, 200, JSON.stringify(read.body));

  const refused = await call("POST", "/sales", {
    token: readOnlyKey.secret,
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "100000000",
      asset: RVD,
      paymentMethod: "cash",
    },
  });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "forbidden");
  assert.deepEqual(refused.body.error.details.requiredScopes, ["sales.create"]);

  const rows = readDb((db) =>
    db.prepare("SELECT method, path, status FROM api_call_log WHERE api_key_id = ? ORDER BY created_at, rowid").all(readOnlyKey.id));
  assert.deepEqual(rows.map((row) => row.status), [200, 403], "the log holds the read and the scope refusal");
  assert.equal(rows[1].method, "POST");
  assert.equal(rows[1].path, "/sales");

  const audit = await call("GET", `/audit-events?relationshipId=${pair.relationship.id}&limit=100`, { token: pair.supplier.token });
  assert.equal(audit.status, 200);
  const rejections = audit.body.items.filter((event) => event.type === "api_key.scope_rejected");
  assert.ok(rejections.some((event) => event.data.apiKeyId === readOnlyKey.id), "the refusal is in the audit trail");
});

test("session-only routes refuse keys, and unknown and revoked keys read the same", async () => {
  const pair = await makePair();
  const key = await createKey(pair.retailer, "Terminal", ["sales.create", "records.read"]);

  const sessionOnly = await call("POST", "/relationships", {
    token: key.secret,
    body: { retailerId: pair.supplier.merchant.id, terms: { cadence: "per_sale", supplierShareBps: 5000, floatProtectionBaseUnits: "0", graceDays: 1, disputeWindowHours: 24 } },
  });
  assert.equal(sessionOnly.status, 403, JSON.stringify(sessionOnly.body));
  assert.equal(sessionOnly.body.error.code, "forbidden");
  assert.equal(sessionOnly.body.error.message, "This API key cannot call that endpoint.");

  const used = await call("GET", `/advances?relationshipId=${pair.relationship.id}`, { token: key.secret });
  assert.equal(used.status, 200);
  const revoked = await call("DELETE", `/api-keys/${key.id}`, { token: pair.retailer.token });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.ok(!("secret" in revoked.body), "the revoke response carries no secret");
  assert.ok(revoked.body.revokedAt);
  assert.ok(revoked.body.lastUsedAt, "the earlier key call stamped lastUsedAt");

  const unknown = await call("GET", `/advances?relationshipId=${pair.relationship.id}`, {
    token: `rvk_live_${randomBytes(32).toString("hex")}`,
  });
  assert.equal(unknown.status, 401);
  assert.equal(unknown.body.error.code, "unauthorized");
  assert.equal(unknown.body.error.message, "A valid API key or session token is required.");

  const afterRevoke = await call("GET", `/advances?relationshipId=${pair.relationship.id}`, { token: key.secret });
  assert.equal(afterRevoke.status, 401);
  assert.deepEqual(afterRevoke.body, unknown.body, "revoked and unknown keys are indistinguishable");
});

test("a repeated key write with one idempotency key creates one sale", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const key = await createKey(pair.retailer, "Terminal", ["sales.create"]);
  const body = {
    tillId: pair.till.id,
    relationshipId: pair.relationship.id,
    amountBaseUnits: "100000000",
    asset: RVD,
    paymentMethod: "fiber",
  };
  const first = await call("POST", "/sales", { token: key.secret, headers: { "Idempotency-Key": "pos-idem-1" }, body });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const repeat = await call("POST", "/sales", { token: key.secret, headers: { "Idempotency-Key": "pos-idem-1" }, body });
  assert.equal(repeat.status, 201, JSON.stringify(repeat.body));
  assert.equal(repeat.body.id, first.body.id, "the repeat returns the first sale");

  const count = readDb((db) =>
    db.prepare("SELECT COUNT(*) AS n FROM sales WHERE relationship_id = ?").get(pair.relationship.id).n);
  assert.equal(count, 1, "one sale row exists");

  const conflict = await call("POST", "/sales", {
    token: key.secret,
    headers: { "Idempotency-Key": "pos-idem-1" },
    body: { ...body, amountBaseUnits: "200000000" },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "idempotency_conflict");
});

test("revoking a key mid-flow stops later key calls and settlement still lands", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const key = await createKey(pair.retailer, "Terminal", ["sales.create", "settlement.read", "records.read"]);

  const sale = await call("POST", "/sales", {
    token: key.secret,
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "500000000",
      asset: RVD,
      paymentMethod: "fiber",
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));

  const revoked = await call("DELETE", `/api-keys/${key.id}`, { token: pair.retailer.token });
  assert.equal(revoked.status, 200);
  const refused = await call("GET", `/sales/${sale.body.id}`, { token: key.secret });
  assert.equal(refused.status, 401, "later key calls are rejected after revocation");

  await hubPays(sale.body.invoice);
  const settled = await waitFor("obligation Settled", async () => {
    const items = await obligations(pair);
    return items.length === 1 && items[0].state === "Settled" ? items[0] : null;
  }, 60000);
  const detail = await call("GET", `/obligations/${settled.id}`, { token: pair.supplier.token });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.state, "Settled");
});

test("a failing receiver is retried with the same delivery and body until it accepts", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const hook = await subscribe(pair.retailer, "/flaky", ["sale.paid"]);

  const sale = await call("POST", "/sales", {
    token: pair.retailer.token,
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "100000000",
      asset: RVD,
      paymentMethod: "fiber",
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  await hubPays(sale.body.invoice);

  const delivery = await waitFor("delivery delivered", async () => {
    const row = readDb((db) =>
      db.prepare("SELECT * FROM webhook_deliveries WHERE subscription_id = ?").get(hook.id));
    return row && row.status === "delivered" ? row : null;
  }, 60000);
  assert.equal(delivery.attempts, 3, "two refusals and one acceptance");
  assert.equal(delivery.last_status, 200);

  const attempts = received.filter((record) => record.path === "/flaky" && record.json.data.saleId === sale.body.id);
  assert.equal(attempts.length, 3);
  for (const record of attempts) {
    assert.equal(record.headers["rovlo-delivery"], delivery.id, "the delivery id stays the same across retries");
    assert.equal(record.rawBody, attempts[0].rawBody, "the body stays the same across retries");
    assertSignature(hook.secret, record);
  }
});

test("webhook addresses and events are validated before a subscription exists", async () => {
  const pair = await makePair();
  const cases = [
    [{ url: "http://example.com/hook", events: ["sale.paid"] }, "url"],
    [{ url: "https://user:pass@example.com/hook", events: ["sale.paid"] }, "url"],
    [{ url: "https://10.0.0.5/hook", events: ["sale.paid"] }, "url"],
    [{ url: "https://172.16.0.9/hook", events: ["sale.paid"] }, "url"],
    [{ url: `${receiverBase}/plain`, events: ["sale.created"] }, "events"],
    [{ url: `${receiverBase}/plain`, events: [] }, "events"],
    [{ url: `${receiverBase}/plain`, events: ["sale.paid", "sale.paid"] }, "events"],
  ];
  for (const [body, field] of cases) {
    const refused = await call("POST", "/webhooks", { token: pair.retailer.token, body });
    assert.equal(refused.status, 400, `${JSON.stringify(body)} -> ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error.code, "validation_error");
    assert.equal(refused.body.error.details.field, field);
  }
});

test("key creation validates input and secrets are stored only as hashes", async () => {
  const pair = await makePair();
  const invalid = [
    { label: "Empty scopes", scopes: [] },
    { label: "Unknown scope", scopes: ["sales.delete"] },
    { label: "Duplicate scope", scopes: ["records.read", "records.read"] },
    { scopes: ["records.read"] },
    { label: "x".repeat(81), scopes: ["records.read"] },
  ];
  for (const body of invalid) {
    const refused = await call("POST", "/api-keys", { token: pair.retailer.token, body });
    assert.equal(refused.status, 400, `${JSON.stringify(body)} -> ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error.code, "validation_error");
  }

  // A secret-bearing create refuses an idempotency key outright:
  // its response is never stored for replay, and the refusal
  // keeps a caller from mistaking a fresh secret for a replay.
  const keyed = await call("POST", "/api-keys", {
    token: pair.retailer.token,
    headers: { "Idempotency-Key": "key-create-1" },
    body: { label: "Stored safely", scopes: ["records.read"] },
  });
  assert.equal(keyed.status, 400, JSON.stringify(keyed.body));
  assert.equal(keyed.body.error.code, "validation_error");
  const first = await createKey(pair.retailer, "Stored safely", ["records.read"]);
  const second = await createKey(pair.retailer, "Stored safely", ["records.read"]);
  assert.notEqual(second.id, first.id, "each create makes a fresh key");
  assert.notEqual(second.secret, first.secret);

  const stored = readDb((db) => ({
    key: db.prepare("SELECT key_hash, key_prefix FROM api_keys WHERE id = ?").get(first.id),
    idempotency: db.prepare("SELECT COUNT(*) AS n FROM idempotency_keys WHERE endpoint = 'POST /api-keys'").get().n,
    audit: db.prepare("SELECT data_json FROM audit_events WHERE type = 'api_key.created' AND actor_id = ?").all(pair.retailer.merchant.id),
  }));
  assert.equal(stored.key.key_hash, sha256Hex(first.secret), "only the hash is stored");
  assert.equal(stored.key.key_prefix, first.secret.slice(0, 12));
  assert.equal(stored.idempotency, 0, "the creation response was never stored for replay");
  for (const row of stored.audit) {
    assert.ok(!row.data_json.includes(first.secret), "audit events never carry the secret");
  }

  const keyedHook = await call("POST", "/webhooks", {
    token: pair.retailer.token,
    headers: { "Idempotency-Key": "hook-create-1" },
    body: { url: `${receiverBase}/plain`, events: ["sale.paid"] },
  });
  assert.equal(keyedHook.status, 400, JSON.stringify(keyedHook.body));
  const hook = await call("POST", "/webhooks", {
    token: pair.retailer.token,
    body: { url: `${receiverBase}/plain`, events: ["sale.paid"] },
  });
  assert.equal(hook.status, 201, JSON.stringify(hook.body));
  const hookStored = readDb((db) => ({
    sub: db.prepare("SELECT secret_hash FROM webhook_subscriptions WHERE id = ?").get(hook.body.id),
    idempotency: db.prepare("SELECT COUNT(*) AS n FROM idempotency_keys WHERE endpoint = 'POST /webhooks'").get().n,
  }));
  assert.equal(hookStored.sub.secret_hash, sha256Hex(hook.body.secret));
  assert.equal(hookStored.idempotency, 0);

  const revoked = await call("DELETE", `/api-keys/${first.id}`, { token: pair.retailer.token });
  assert.equal(revoked.status, 200);
  assert.ok(!("secret" in revoked.body));
  const revokedAgain = await call("DELETE", `/api-keys/${first.id}`, { token: pair.retailer.token });
  assert.equal(revokedAgain.status, 200);
  assert.equal(revokedAgain.body.revokedAt, revoked.body.revokedAt, "revoking twice returns the same record");

  const outsider = await makeMerchant("Api Outsider", "api-outsider@example.com", "outsider-pass");
  const foreign = await call("DELETE", `/api-keys/${second.id}`, { token: outsider.token });
  assert.equal(foreign.status, 404, "another merchant's key reads as not found");
});

test("advance.confirmed reaches subscribers with the advance id", async () => {
  const pair = await makePair();
  const supplierHook = await subscribe(pair.supplier, "/supplier", ["advance.confirmed"]);
  const retailerHook = await subscribe(pair.retailer, "/retailer", ["advance.confirmed"]);

  const advance = await pairAdvance(pair, "700000000");
  for (const [path, hook] of [["/supplier", supplierHook], ["/retailer", retailerHook]]) {
    const record = await waitFor(`advance.confirmed on ${path}`, async () =>
      received.find((r) => r.path === path && r.json.event === "advance.confirmed" && r.json.data.advanceId === advance.id));
    assertSignature(hook.secret, record);
    assertPayloadShape(record);
    assert.equal(record.json.data.amountBaseUnits, "700000000");
    assert.equal(record.json.data.state, "Confirmed");
  }
});

test("the address guard runs again at delivery time", async () => {
  const pair = await makePair();
  const deliveryId = `whd_${randomBytes(8).toString("hex")}`;
  const subscriptionId = `whs_${randomBytes(8).toString("hex")}`;
  const createdAt = new Date().toISOString();
  const payload = JSON.stringify({
    id: deliveryId,
    event: "sale.paid",
    createdAt,
    data: { relationshipId: pair.relationship.id, auditEventId: "evt_seeded", state: "Paid", amountBaseUnits: "100000000" },
  });
  // Seed a subscription and delivery directly, past the creation
  // checks, as a name that later resolves to a private address
  // would. The worker must refuse the address at delivery time.
  await stopServer();
  const db = new DatabaseSync(join(scratchDir, "rovlo.db"));
  db.prepare(
    "INSERT INTO webhook_subscriptions (id, merchant_id, url, secret_hash, events_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(subscriptionId, pair.retailer.merchant.id, "https://10.0.0.5/hook", sha256Hex("whsec_seeded"), JSON.stringify(["sale.paid"]), createdAt);
  db.prepare(
    `INSERT INTO webhook_deliveries (id, subscription_id, merchant_id, event, payload_json, status, attempts,
       next_attempt_at, last_status, last_error, created_at, delivered_at)
     VALUES (?, ?, ?, 'sale.paid', ?, 'pending', 0, ?, NULL, NULL, ?, NULL)`,
  ).run(deliveryId, subscriptionId, pair.retailer.merchant.id, payload, createdAt, createdAt);
  db.close();
  await startServer();

  const delivery = await waitFor("delivery closed as failed", async () => {
    const row = readDb((reader) => reader.prepare("SELECT * FROM webhook_deliveries WHERE id = ?").get(deliveryId));
    return row && row.status === "failed" ? row : null;
  }, 60000);
  assert.equal(delivery.attempts, 5, "each refused attempt counts toward the maximum");
  assert.equal(delivery.last_status, null);
  assert.match(delivery.last_error, /cannot receive deliveries/);
  assert.ok(!received.some((record) => record.headers["rovlo-delivery"] === deliveryId), "nothing was sent to the refused address");
});

test("every key route carries a contract scope and the limiter prunes old buckets", async () => {
  const table = routeAuthTable();
  const contractScopes = new Map(ENDPOINTS.filter((e) => e.scope).map((e) => [`${e.method} ${e.path}`, e.scope]));
  let eitherCount = 0;
  for (const route of table) {
    const key = `${route.method} ${route.pattern}`;
    if (route.auth === "either") {
      eitherCount += 1;
      assert.equal(route.scope, contractScopes.get(key), `${key} takes its scope from the contract list`);
    } else {
      assert.equal(route.scope, undefined, `${key} carries no scope`);
    }
  }
  assert.equal(eitherCount, contractScopes.size, "dispatcher and contract agree on the key routes");

  const limiter = new RateLimiter();
  assert.equal(limiter.check("a", 2, 1000).allowed, true);
  assert.equal(limiter.check("a", 2, 1000).allowed, true);
  const refused = limiter.check("a", 2, 1000);
  assert.equal(refused.allowed, false);
  assert.ok(refused.retryAfterSeconds > 0);
  limiter.check("b", 2, 1000);
  assert.equal(limiter.size, 2);
  limiter.check("c", 2, 1000 + 61000);
  assert.equal(limiter.size, 1, "closed windows are pruned on the sweep");
  assert.equal(limiter.check("a", 2, 1000 + 61000).allowed, true, "a pruned bucket opens a fresh window");

  const body = JSON.stringify({ id: "whd_example", event: "sale.paid" });
  const manual = createHmac("sha256", sha256Hex("whsec_example")).update(`1700000000.${body}`).digest("hex");
  assert.equal(signWebhook(sha256Hex("whsec_example"), 1700000000, body), manual);
});

test("the X-Api-Key header authenticates like the bearer form", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const key = await createKey(pair.retailer, "Header key", ["records.read"]);

  const read = await call("GET", `/advances?relationshipId=${pair.relationship.id}`, {
    headers: { "X-Api-Key": key.secret },
  });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.items.length, 1);
});

test("rate limits throttle keys and failed key attempts by address", async () => {
  await stopServer();
  await startServer({ ROVLO_API_KEY_RATE_LIMIT_PER_MINUTE: "3", ROVLO_RATE_LIMIT_PER_MINUTE: "8" });
  try {
    await rateLimitChecks();
  } finally {
    // Later tests run against the default limits again.
    await stopServer();
    await startServer();
  }
});

async function rateLimitChecks() {
  const pair = await makePair();
  const key = await createKey(pair.retailer, "Limited terminal", ["records.read"]);

  for (let i = 0; i < 3; i += 1) {
    const ok = await call("GET", `/advances?relationshipId=${pair.relationship.id}`, { token: key.secret });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  }
  const limited = await call("GET", `/advances?relationshipId=${pair.relationship.id}`, { token: key.secret });
  assert.equal(limited.status, 429, JSON.stringify(limited.body));
  assert.equal(limited.body.error.code, "rate_limited");
  const retryAfter = Number(limited.headers.get("retry-after"));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 0, "Retry-After header is present");
  assert.equal(limited.body.error.details.retryAfterSeconds, retryAfter);

  const sessionCall = await call("GET", `/advances?relationshipId=${pair.relationship.id}`, { token: pair.retailer.token });
  assert.equal(sessionCall.status, 200, "the session bucket is separate from the key bucket");

  // Failed key attempts count against the socket address bucket.
  // Changing forwarding headers must not change the bucket.
  for (let i = 0; i < 4; i += 1) {
    const bad = await call("GET", `/advances?relationshipId=${pair.relationship.id}`, {
      token: `rvk_live_${randomBytes(32).toString("hex")}`,
      headers: { "X-Forwarded-For": `203.0.113.${10 + i}` },
    });
    assert.equal(bad.status, 401, JSON.stringify(bad.body));
  }
  const throttled = await call("GET", `/advances?relationshipId=${pair.relationship.id}`, {
    token: `rvk_live_${randomBytes(32).toString("hex")}`,
    headers: { "X-Forwarded-For": "203.0.113.99" },
  });
  assert.equal(throttled.status, 429, "key guessing is throttled by address");
  assert.equal(throttled.body.error.code, "rate_limited");

  const logged = readDb((db) =>
    db.prepare("SELECT status FROM api_call_log WHERE api_key_id = ? ORDER BY created_at, rowid").all(key.id));
  assert.deepEqual(logged.map((row) => row.status), [200, 200, 200, 429], "the log holds the limited call too");
}

test("no secret survives outside its creation response", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const key = await createKey(pair.retailer, "Redaction probe", ["sales.create", "records.read"]);
  const subscription = await subscribe(pair.retailer, "/redaction", ["sale.paid"]);

  const sale = await call("POST", "/sales", {
    headers: { "X-Api-Key": key.secret },
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "500000000",
      asset: RVD,
      paymentMethod: "fiber",
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  await hubPays(sale.body.invoice);
  await waitFor("sale.paid delivery", async () => {
    const rows = readDb((db) =>
      db.prepare("SELECT status FROM webhook_deliveries WHERE subscription_id = ? AND event = 'sale.paid'").all(subscription.id));
    return rows.length > 0 && rows.every((row) => row.status === "delivered") ? rows : null;
  });

  const secrets = [key.secret, subscription.secret, pair.retailer.token, pair.supplier.token];
  const tables = ["api_keys", "api_call_log", "audit_events", "webhook_subscriptions", "webhook_deliveries", "idempotency_keys", "sessions"];
  for (const table of tables) {
    const dump = JSON.stringify(readDb((db) => db.prepare(`SELECT * FROM ${table}`).all()));
    for (const secret of secrets) {
      assert.ok(!dump.includes(secret), `${table} must never hold a raw secret`);
    }
    assert.ok(!dump.toLowerCase().includes("x-api-key"), `${table} must never hold credential headers`);
    assert.ok(!dump.toLowerCase().includes("authorization"), `${table} must never hold credential headers`);
  }

  const audit = await call("GET", `/audit-events?relationshipId=${pair.relationship.id}&limit=100`, {
    headers: { "X-Api-Key": key.secret },
  });
  assert.equal(audit.status, 200, JSON.stringify(audit.body));
  assert.ok(!JSON.stringify(audit.body).includes(key.secret), "record reads never repeat the key secret");
  assert.ok(!JSON.stringify(audit.body).includes(subscription.secret), "record reads never repeat the webhook secret");
  const saleRead = await call("GET", `/sales/${sale.body.id}`, { headers: { "X-Api-Key": key.secret } });
  assert.equal(saleRead.status, 200, JSON.stringify(saleRead.body));
  assert.ok(!JSON.stringify(saleRead.body).includes(key.secret), "sale reads never repeat the secret");
});

test("a key cannot reach another merchant's records", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const sale = await call("POST", "/sales", {
    token: pair.retailer.token,
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "500000000",
      asset: RVD,
      paymentMethod: "cash",
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  await call("POST", `/sales/${sale.body.id}/cash-payment`, { token: pair.retailer.token, body: {} });
  const [obligation] = await obligations(pair, pair.retailer.token);

  const outsider = await makeMerchant("Outside Key Owner", "outside-key@example.com", "outside-pass");
  const outsiderKey = await createKey(outsider, "Outsider key", ["records.read", "settlement.read", "sales.create"]);

  const readSale = await call("GET", `/sales/${sale.body.id}`, { headers: { "X-Api-Key": outsiderKey.secret } });
  assert.equal(readSale.status, 404, JSON.stringify(readSale.body));
  const readObligation = await call("GET", `/obligations/${obligation.id}`, { headers: { "X-Api-Key": outsiderKey.secret } });
  assert.equal(readObligation.status, 404, JSON.stringify(readObligation.body));
  const createSale = await call("POST", "/sales", {
    headers: { "X-Api-Key": outsiderKey.secret },
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "100000000",
      asset: RVD,
      paymentMethod: "cash",
    },
  });
  assert.equal(createSale.status, 403, JSON.stringify(createSale.body));
});

test("a key is bound by its owner's role on the endpoints its scopes allow", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const supplierKey = await createKey(pair.supplier, "Supplier POS key", ["sales.create", "records.read"]);
  const supplierSale = await call("POST", "/sales", {
    headers: { "X-Api-Key": supplierKey.secret },
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "100000000",
      asset: RVD,
      paymentMethod: "cash",
    },
  });
  assert.equal(supplierSale.status, 403, JSON.stringify(supplierSale.body));
  assert.equal(supplierSale.body.error.details.requiredRole, "owner", "the supplier's key cannot sell on the retailer's till");

  const supplierTill = await call("POST", `/merchants/${pair.supplier.merchant.id}/tills`, {
    token: pair.supplier.token,
    body: { label: "Supplier till" },
  });
  assert.equal(supplierTill.status, 201, JSON.stringify(supplierTill.body));
  const supplierRoleSale = await call("POST", "/sales", {
    headers: { "X-Api-Key": supplierKey.secret },
    body: {
      tillId: supplierTill.body.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "100000000",
      asset: RVD,
      paymentMethod: "cash",
    },
  });
  assert.equal(supplierRoleSale.status, 403, JSON.stringify(supplierRoleSale.body));
  assert.equal(supplierRoleSale.body.error.details.requiredRole, "retailer", "the key inherits the owner's supplier role, so selling is refused");

  const retailerKey = await createKey(pair.retailer, "Retailer POS key", ["sales.create"]);
  const retailerSale = await call("POST", "/sales", {
    headers: { "X-Api-Key": retailerKey.secret },
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "100000000",
      asset: RVD,
      paymentMethod: "cash",
    },
  });
  assert.equal(retailerSale.status, 201, JSON.stringify(retailerSale.body));

  const readKey = await createKey(pair.supplier, "Supplier read key", ["records.read"]);
  const salesList = await call("GET", `/sales?relationshipId=${pair.relationship.id}`, {
    headers: { "X-Api-Key": readKey.secret },
  });
  assert.equal(salesList.status, 200, JSON.stringify(salesList.body));
  assert.ok(salesList.body.items.some((entry) => entry.id === retailerSale.body.id), "a records.read key lists the owner's sales");
  const receiptsList = await call("GET", `/receipts?relationshipId=${pair.relationship.id}`, {
    headers: { "X-Api-Key": readKey.secret },
  });
  assert.equal(receiptsList.status, 200, JSON.stringify(receiptsList.body));
});

test("key and webhook lists are owner-scoped and never carry secrets", async () => {
  const pair = await makePair();
  const other = await makeMerchant("List Neighbour", "list-neighbour@example.com", "list-neighbour-pass");
  const key = await createKey(pair.retailer, "Listed key", ["records.read"]);
  const otherKey = await createKey(other, "Neighbour key", ["records.read"]);
  const subscription = await subscribe(pair.retailer, "/listed", ["sale.paid"]);
  const otherSubscription = await subscribe(other, "/listed", ["sale.paid"]);

  const keys = await call("GET", "/api-keys?limit=100", { token: pair.retailer.token });
  assert.equal(keys.status, 200, JSON.stringify(keys.body));
  const listed = keys.body.items.find((entry) => entry.id === key.id);
  assert.ok(listed, "the owner's key is listed");
  assert.equal(listed.label, "Listed key");
  assert.deepEqual(listed.scopes, ["records.read"]);
  assert.ok(!("secret" in listed), "a listed key never carries its secret");
  assert.ok(!JSON.stringify(keys.body).includes(key.secret), "the list never repeats a secret");
  assert.ok(!keys.body.items.some((entry) => entry.id === otherKey.id), "another merchant's key stays hidden");

  const revoked = await call("DELETE", `/api-keys/${key.id}`, { token: pair.retailer.token });
  assert.equal(revoked.status, 200);
  const afterRevoke = await call("GET", "/api-keys?limit=100", { token: pair.retailer.token });
  const revokedListed = afterRevoke.body.items.find((entry) => entry.id === key.id);
  assert.ok(revokedListed.revokedAt, "a revoked key stays listed with its revocation stamp");

  const hooks = await call("GET", "/webhooks?limit=100", { token: pair.retailer.token });
  assert.equal(hooks.status, 200, JSON.stringify(hooks.body));
  const listedHook = hooks.body.items.find((entry) => entry.id === subscription.id);
  assert.ok(listedHook, "the owner's subscription is listed");
  assert.deepEqual(listedHook.events, ["sale.paid"]);
  assert.equal(listedHook.disabledAt, undefined);
  assert.ok(!JSON.stringify(hooks.body).includes(subscription.secret), "the list never repeats a secret");
  assert.ok(!hooks.body.items.some((entry) => entry.id === otherSubscription.id), "another merchant's subscription stays hidden");

  const keyOnKeys = await call("GET", "/api-keys", { headers: { "X-Api-Key": otherKey.secret } });
  assert.equal(keyOnKeys.status, 403, "the key list is session only");
  const keyOnHooks = await call("GET", "/webhooks", { headers: { "X-Api-Key": otherKey.secret } });
  assert.equal(keyOnHooks.status, 403, "the webhook list is session only");
  const anonymous = await call("GET", "/api-keys");
  assert.equal(anonymous.status, 401);
});

test("disabling a subscription closes pending deliveries and stops new ones", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const subscription = await subscribe(pair.retailer, "/disable-me", ["sale.paid"]);
  const outsider = await makeMerchant("Disable Outsider", "disable-outsider@example.com", "disable-outsider-pass");

  const foreign = await call("DELETE", `/webhooks/${subscription.id}`, { token: outsider.token });
  assert.equal(foreign.status, 404, "another merchant cannot disable the subscription");

  // A delivery queued before the disable must close without
  // sending. The row is placed directly with its next attempt an
  // hour out, so the worker cannot pick it up before the disable
  // lands and the close is exercised deterministically.
  const pendingId = "whd_0123456789abcdef";
  const writeDb = new DatabaseSync(join(scratchDir, "rovlo.db"));
  writeDb
    .prepare(
      `INSERT INTO webhook_deliveries (id, subscription_id, merchant_id, event, payload_json, status, attempts,
         next_attempt_at, last_status, last_error, created_at, delivered_at)
       VALUES (?, ?, ?, 'sale.paid', ?, 'pending', 0, ?, NULL, NULL, ?, NULL)`,
    )
    .run(
      pendingId,
      subscription.id,
      pair.retailer.merchant.id,
      JSON.stringify({ id: pendingId, event: "sale.paid", createdAt: new Date().toISOString(), data: {} }),
      new Date(Date.now() + 3_600_000).toISOString(),
      new Date().toISOString(),
    );
  writeDb.close();

  const disabled = await call("DELETE", `/webhooks/${subscription.id}`, { token: pair.retailer.token });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  assert.ok(disabled.body.disabledAt, "the record carries its disable stamp");
  assert.ok(!("secret" in disabled.body));

  const closed = readDb((db) => db.prepare("SELECT status, last_error FROM webhook_deliveries WHERE id = ?").get(pendingId));
  assert.equal(closed.status, "failed", "the pending delivery closed");
  assert.equal(closed.last_error, "The subscription was disabled.");
  assert.ok(!received.some((record) => record.json?.id === pendingId), "the closed delivery was never sent");

  const again = await call("DELETE", `/webhooks/${subscription.id}`, { token: pair.retailer.token });
  assert.equal(again.status, 200);
  assert.equal(again.body.disabledAt, disabled.body.disabledAt, "disabling again returns the same record");

  const sale = await call("POST", "/sales", {
    token: pair.retailer.token,
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "500000000",
      asset: RVD,
      paymentMethod: "cash",
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  await call("POST", `/sales/${sale.body.id}/cash-payment`, { token: pair.retailer.token, body: {} });
  await new Promise((resolve) => setTimeout(resolve, 500));
  const rows = readDb((db) =>
    db.prepare("SELECT id FROM webhook_deliveries WHERE subscription_id = ? AND event = 'sale.paid' AND id != ?").all(subscription.id, pendingId));
  assert.equal(rows.length, 0, "a disabled subscription receives no new deliveries");
  assert.ok(!received.some((record) => record.path === "/disable-me"), "nothing reached the disabled receiver");

  const listed = await call("GET", "/webhooks?limit=100", { token: pair.retailer.token });
  const entry = listed.body.items.find((item) => item.id === subscription.id);
  assert.equal(entry.disabledAt, disabled.body.disabledAt, "the list shows the disable stamp");
});

test("the contract webhook verifier checks live deliveries", async () => {
  const pair = await makePair();
  await pairAdvance(pair, "1000000000");
  const subscription = await subscribe(pair.retailer, "/verify-live", ["sale.paid"]);
  const sale = await call("POST", "/sales", {
    token: pair.retailer.token,
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "500000000",
      asset: RVD,
      paymentMethod: "cash",
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  await call("POST", `/sales/${sale.body.id}/cash-payment`, { token: pair.retailer.token, body: {} });
  const record = await waitFor("live delivery", async () =>
    received.find((entry) => entry.path === "/verify-live" && entry.json?.data?.saleId === sale.body.id) ?? null);
  const header = record.headers["rovlo-signature"];
  assert.ok(verifyWebhookSignature(subscription.secret, record.rawBody, header), "the contract verifier accepts the live delivery");
  assert.ok(!verifyWebhookSignature(subscription.secret, record.rawBody.replace(sale.body.id, "sale_forged"), header), "a changed body fails");
  assert.ok(!verifyWebhookSignature("whsec_wrong", record.rawBody, header), "the wrong secret fails");
  const timestamp = Number(header.split(",")[0].slice(2));
  assert.ok(verifyWebhookSignature(subscription.secret, record.rawBody, header, timestamp + 300), "the window edge passes");
  assert.ok(!verifyWebhookSignature(subscription.secret, record.rawBody, header, timestamp + 301), "past the window fails");
});

