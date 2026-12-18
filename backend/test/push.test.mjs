// Web push checks for the Rovlo backend.
//
// Unit checks run against an in-memory database with a fake
// sender injected, so no push service is ever contacted: the
// fake records each device and payload and answers with the
// status the check names, including the 410 that prunes a
// subscription. The HTTP checks run the built backend with a
// generated VAPID pair and the capture path standing in for
// the push services, the same local test delivery the mail
// capture provides.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import webpush from "web-push";
import { openDatabase, appendAudit, queuePushDeliveries, formatBaseUnits } from "../dist/db.js";
import {
  notifyMerchant,
  processPushOutbox,
  pushConfigView,
  pushEnabled,
  pushPreferencesView,
  queueLiquidityLow,
  queueWeeklySummaries,
  updatePushPreferences,
  upsertPushSubscription,
  PushWorker,
} from "../dist/push.js";

process.env.NO_PROXY = "127.0.0.1,localhost";

const vapid = webpush.generateVAPIDKeys();
const deviceKeys = webpush.generateVAPIDKeys();
const AUTH = Buffer.alloc(16, 5).toString("base64url");

function testConfig(overrides = {}) {
  return {
    vapidPublicKey: vapid.publicKey,
    vapidPrivateKey: vapid.privateKey,
    vapidSubject: "mailto:push@example.com",
    pushCapturePath: "",
    pushIntervalMs: 100,
    ...overrides,
  };
}

function seedMerchant(db, id, name) {
  db.prepare(
    "INSERT INTO merchants (id, name, owner_name, email, password_hash, created_at) VALUES (?, ?, NULL, ?, 'x', ?)",
  ).run(id, name, `${id}@example.com`, new Date().toISOString());
}

function subscribe(db, merchantId, endpoint) {
  return upsertPushSubscription(db, merchantId, {
    endpoint,
    keys: { p256dh: deviceKeys.publicKey, auth: AUTH },
  });
}

function deliveries(db) {
  return db.prepare("SELECT * FROM push_deliveries ORDER BY created_at, rowid").all();
}

test("amounts read as trimmed RVD", () => {
  assert.equal(formatBaseUnits("150000000", 8), "1.5");
  assert.equal(formatBaseUnits("100000000", 8), "1");
  assert.equal(formatBaseUnits("1", 8), "0.00000001");
  assert.equal(formatBaseUnits("0", 8), "0");
  assert.equal(formatBaseUnits("123456789", 8), "1.23456789");
});

test("push config is enabled only with a full VAPID set", () => {
  assert.equal(pushEnabled(testConfig()), true);
  assert.deepEqual(pushConfigView(testConfig()), { enabled: true, publicKey: vapid.publicKey });
  for (const overrides of [
    { vapidPublicKey: "" },
    { vapidPrivateKey: "" },
    { vapidSubject: "" },
    { vapidSubject: "push@example.com" },
    { vapidPublicKey: "not-a-key" },
    { vapidPrivateKey: "dG9vLXNob3J0" },
  ]) {
    const config = testConfig(overrides);
    assert.equal(pushEnabled(config), false, JSON.stringify(Object.keys(overrides)));
    assert.deepEqual(pushConfigView(config), { enabled: false, publicKey: null });
  }
  assert.equal(pushEnabled(testConfig({ vapidSubject: "https://example.com/push" })), true);
});

test("notifyMerchant sends to every device, honours preferences, and prunes gone subscriptions", async () => {
  const db = openDatabase(":memory:");
  seedMerchant(db, "mer_a", "Adaeze Provisions");
  subscribe(db, "mer_a", "https://push.example.com/a1");
  subscribe(db, "mer_a", "https://push.example.com/a2");
  subscribe(db, "mer_a", "https://push.example.com/gone");

  const seen = [];
  const sender = async (device, payload) => {
    seen.push({ endpoint: device.endpoint, payload: JSON.parse(payload) });
    if (device.endpoint.endsWith("/gone")) {
      throw Object.assign(new Error("gone"), { statusCode: 410 });
    }
    if (device.endpoint.endsWith("/a2")) {
      throw Object.assign(new Error("busy"), { statusCode: 503 });
    }
    return { statusCode: 201 };
  };
  const result = await notifyMerchant(
    db,
    testConfig(),
    "mer_a",
    "saleSettled",
    { kind: "saleSettled", title: "Sale settled", body: "1.5 RVD settled.", url: "/#/retailer/receipts" },
    sender,
  );
  assert.deepEqual(result, { sent: 1, failed: 2, pruned: 1, skipped: false });
  assert.equal(seen.length, 3);
  assert.equal(seen[0].payload.kind, "saleSettled");
  // The gone device is pruned; the busy one stays for a retry.
  assert.equal(pushPreferencesView(db, "mer_a").subscribedDevices, 2);
  assert.equal(deliveries(db).filter((row) => row.status === "sent").length, 1);
  assert.equal(deliveries(db).filter((row) => row.status === "failed").length, 2);

  // A kind the merchant turned off sends nothing; the test
  // kind still sends because the merchant asked for it.
  updatePushPreferences(db, "mer_a", { saleSettled: false });
  seen.length = 0;
  const skipped = await notifyMerchant(
    db,
    testConfig(),
    "mer_a",
    "saleSettled",
    { kind: "saleSettled", title: "Sale settled", body: "1.5 RVD settled." },
    sender,
  );
  assert.deepEqual(skipped, { sent: 0, failed: 0, pruned: 0, skipped: true });
  assert.equal(seen.length, 0);
  const testSend = await notifyMerchant(
    db,
    testConfig(),
    "mer_a",
    "test",
    { kind: "test", title: "Rovlo notifications are on", body: "Test." },
    async () => ({ statusCode: 201 }),
  );
  assert.deepEqual(testSend, { sent: 2, failed: 0, pruned: 0, skipped: false });

  // No VAPID and no injected sender: nothing pretends to send.
  const unconfigured = await notifyMerchant(
    db,
    testConfig({ vapidPrivateKey: "" }),
    "mer_a",
    "test",
    { kind: "test", title: "x", body: "y" },
  );
  assert.deepEqual(unconfigured, { sent: 0, failed: 0, pruned: 0, skipped: true });
  db.close();
});

test("audit events queue the outbox for the right merchants", async () => {
  const db = openDatabase(":memory:");
  seedMerchant(db, "mer_sup", "Supplier One");
  seedMerchant(db, "mer_ret", "Retailer One");
  subscribe(db, "mer_sup", "https://push.example.com/sup");
  subscribe(db, "mer_ret", "https://push.example.com/ret");
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO relationships (id, supplier_id, retailer_id, status, terms_json, supplier_confirmed,
       retailer_confirmed, terms_version, version, created_at) VALUES ('rel_1', 'mer_sup', 'mer_ret', 'Active', '{}', 1, 1, 1, 1, ?)`,
  ).run(now);
  db.prepare(
    `INSERT INTO obligations (id, relationship_id, sale_id, amount_base_units, asset_json, state, pending_reason,
       settlement_payment_hash, settlement_proof_json, reversal_reason, due_at, terms_version, version, created_at)
     VALUES ('obl_1', 'rel_1', 'sale_1', '150000000', '{"code":"RVD","decimals":8}', 'Settled', NULL, NULL, NULL, NULL, ?, 1, 1, ?)`,
  ).run(now, now);

  appendAudit(db, {
    type: "relationship.created",
    relationshipId: "rel_1",
    actorId: "mer_sup",
    data: { supplierId: "mer_sup", retailerId: "mer_ret" },
  });
  appendAudit(db, {
    type: "relationship.accepted",
    relationshipId: "rel_1",
    actorId: "mer_ret",
    data: {},
  });
  appendAudit(db, {
    type: "advance.recorded",
    relationshipId: "rel_1",
    actorId: "mer_sup",
    data: { advanceId: "adv_1", amount: "250000000", asset: { code: "RVD", decimals: 8 } },
  });
  appendAudit(db, {
    type: "obligation.settled",
    saleId: "sale_1",
    relationshipId: "rel_1",
    actorId: "mer_ret",
    data: { obligationId: "obl_1", amount: "150000000" },
  });
  // A top-up request is not a liquidity alert and queues nothing.
  appendAudit(db, {
    type: "liquidity.top_up_requested",
    actorId: "mer_ret",
    data: { requestId: "topup_1" },
  });

  const rows = deliveries(db);
  assert.equal(rows.length, 5);
  const byKind = (kind) => rows.filter((row) => row.kind === kind);
  assert.deepEqual(byKind("invites").map((row) => row.merchant_id).sort(), ["mer_ret", "mer_sup"]);
  assert.equal(byKind("advance").length, 1);
  assert.equal(byKind("advance")[0].merchant_id, "mer_ret");
  assert.match(JSON.parse(byKind("advance")[0].payload_json).body, /2\.5 RVD/);
  assert.equal(JSON.parse(byKind("advance")[0].payload_json).url, "/#/retailer/advances");
  assert.equal(byKind("saleSettled").length, 2);
  for (const row of byKind("saleSettled")) {
    const payload = JSON.parse(row.payload_json);
    assert.match(payload.body, /1\.5 RVD/);
    assert.equal(payload.url, "/#/retailer/receipts?sale=sale_1");
    assert.equal(payload.saleId, "sale_1");
  }
  assert.equal(byKind("liquidityLow").length, 0);

  // The same cause never queues twice for one device.
  const payload = { title: "Sale settled", body: "1.5 RVD settled." };
  assert.equal(queuePushDeliveries(db, "mer_ret", "saleSettled", payload, "cause:1"), 1);
  assert.equal(queuePushDeliveries(db, "mer_ret", "saleSettled", payload, "cause:1"), 0);

  // The worker drains the outbox through the injected sender.
  const sentTo = [];
  const counts = await processPushOutbox(db, testConfig(), async (device) => {
    sentTo.push(device.endpoint);
    return { statusCode: 201 };
  });
  assert.equal(counts.sent, 6);
  assert.equal(sentTo.length, 6);
  assert.ok(deliveries(db).every((row) => row.status === "sent" && row.sent_at));
  db.close();
});

test("a merchant with the kind off or no device queues nothing", () => {
  const db = openDatabase(":memory:");
  seedMerchant(db, "mer_sup", "Supplier One");
  seedMerchant(db, "mer_ret", "Retailer One");
  subscribe(db, "mer_ret", "https://push.example.com/ret");
  updatePushPreferences(db, "mer_ret", { advance: false });
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO relationships (id, supplier_id, retailer_id, status, terms_json, supplier_confirmed,
       retailer_confirmed, terms_version, version, created_at) VALUES ('rel_1', 'mer_sup', 'mer_ret', 'Active', '{}', 1, 1, 1, 1, ?)`,
  ).run(now);
  appendAudit(db, {
    type: "advance.recorded",
    relationshipId: "rel_1",
    actorId: "mer_sup",
    data: { advanceId: "adv_1", amount: "100000000", asset: { code: "RVD", decimals: 8 } },
  });
  appendAudit(db, {
    type: "obligation.settled",
    saleId: "sale_1",
    relationshipId: "rel_1",
    actorId: "mer_ret",
    data: { obligationId: "obl_1", amount: "100000000" },
  });
  const rows = deliveries(db);
  // Only the retailer settled row: advance is off for the
  // retailer and the supplier holds no subscribed device.
  assert.equal(rows.length, 1);
  assert.equal(rows[0].merchant_id, "mer_ret");
  assert.equal(rows[0].kind, "saleSettled");
  db.close();
});

test("liquidity alerts respect the cooldown and escalate at once", () => {
  const db = openDatabase(":memory:");
  seedMerchant(db, "mer_a", "Adaeze Provisions");
  subscribe(db, "mer_a", "https://push.example.com/a1");
  const start = new Date("2026-12-15T08:00:00Z");
  assert.equal(queueLiquidityLow(db, "mer_a", "healthy", "60000000000", start), false);
  assert.equal(queueLiquidityLow(db, "mer_a", "unknown", null, start), false);
  assert.equal(queueLiquidityLow(db, "mer_a", "low", "32014000000", start), true);
  const first = deliveries(db);
  assert.equal(first.length, 1);
  const payload = JSON.parse(first[0].payload_json);
  assert.equal(payload.title, "Receiving route is low");
  assert.match(payload.body, /320\.14 RVD/);
  assert.equal(payload.url, "/#/retailer/receiving");
  // Inside the cooldown the same state stays quiet...
  assert.equal(
    queueLiquidityLow(db, "mer_a", "low", "30000000000", new Date(start.getTime() + 60 * 60 * 1000)),
    false,
  );
  // ...but critical escalates immediately.
  assert.equal(
    queueLiquidityLow(db, "mer_a", "critical", "5000000000", new Date(start.getTime() + 2 * 60 * 60 * 1000)),
    true,
  );
  assert.equal(deliveries(db).length, 2);
  // After the cooldown a still-low route alerts again.
  assert.equal(
    queueLiquidityLow(db, "mer_a", "low", "30000000000", new Date(start.getTime() + 9 * 60 * 60 * 1000)),
    true,
  );
  // Turned off means no alert and no stamp movement.
  updatePushPreferences(db, "mer_a", { liquidityLow: false });
  assert.equal(
    queueLiquidityLow(db, "mer_a", "critical", "1000000000", new Date(start.getTime() + 30 * 60 * 60 * 1000)),
    false,
  );
  db.close();
});

test("the weekly summary queues once per Lagos Monday with real figures", async () => {
  const db = openDatabase(":memory:");
  seedMerchant(db, "mer_sup", "Supplier One");
  seedMerchant(db, "mer_ret", "Retailer One");
  subscribe(db, "mer_ret", "https://push.example.com/ret");
  // Monday 2026-12-14 in Lagos.
  const monday = new Date("2026-12-14T08:00:00Z");
  const recent = new Date(monday.getTime() - 2 * 24 * 60 * 60 * 1000).toISOString();
  const old = new Date(monday.getTime() - 20 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare(
    `INSERT INTO relationships (id, supplier_id, retailer_id, status, terms_json, supplier_confirmed,
       retailer_confirmed, terms_version, version, created_at) VALUES ('rel_1', 'mer_sup', 'mer_ret', 'Active', '{}', 1, 1, 1, 1, ?)`,
  ).run(old);
  db.prepare("INSERT INTO tills (id, merchant_id, label, created_at) VALUES ('till_1', 'mer_ret', 'Counter', ?)").run(old);
  const sale = db.prepare(
    `INSERT INTO sales (id, till_id, relationship_id, amount_base_units, asset_json, description, status,
       payment_method, receiving, invoice, payment_hash, invoice_expires_at, version, created_at, paid_at)
     VALUES (?, 'till_1', 'rel_1', '200000000', '{"code":"RVD","decimals":8}', NULL, 'Paid', 'fiber', 'backend', NULL, NULL, NULL, 1, ?, ?)`,
  );
  sale.run("sale_1", recent, recent);
  sale.run("sale_2", recent, recent);
  sale.run("sale_old", old, old);
  const obligation = db.prepare(
    `INSERT INTO obligations (id, relationship_id, sale_id, amount_base_units, asset_json, state, pending_reason,
       settlement_payment_hash, settlement_proof_json, reversal_reason, due_at, terms_version, version, created_at)
     VALUES (?, 'rel_1', ?, ?, '{"code":"RVD","decimals":8}', ?, NULL, NULL, NULL, NULL, ?, 1, 1, ?)`,
  );
  obligation.run("obl_due", "sale_1", "400000000", "Due", recent, recent);
  obligation.run("obl_settled", "sale_2", "100000000", "Settled", recent, recent);
  // The settled audit row is seeded directly so this check
  // measures the weekly figures, not the settled outbox.
  db.prepare(
    `INSERT INTO audit_events (id, type, sale_id, relationship_id, actor_id, prior_state, new_state, data_json, created_at)
     VALUES ('evt_1', 'obligation.settled', 'sale_2', 'rel_1', 'mer_ret', 'Pending', 'Settled', '{"obligationId":"obl_settled"}', ?)`,
  ).run(recent);

  // Sunday queues nothing; Monday queues once, however often
  // the worker ticks that day.
  assert.equal(queueWeeklySummaries(db, new Date("2026-12-13T08:00:00Z")), 0);
  assert.equal(queueWeeklySummaries(db, monday), 1);
  assert.equal(queueWeeklySummaries(db, new Date(monday.getTime() + 3 * 60 * 60 * 1000)), 0);
  const rows = deliveries(db).filter((row) => row.kind === "weeklySummary");
  assert.equal(rows.length, 1);
  const payload = JSON.parse(rows[0].payload_json);
  assert.match(payload.body, /2 sales/);
  // Received counts settlements to the merchant as supplier;
  // this retailer received none. Outstanding is the Due row.
  assert.match(payload.body, /0 RVD received/);
  assert.match(payload.body, /4 RVD still outstanding/);

  // The next Monday queues again, and the worker sends it.
  const nextMonday = new Date(monday.getTime() + 7 * 24 * 60 * 60 * 1000);
  const worker = new PushWorker({
    db,
    config: testConfig(),
    sender: async () => ({ statusCode: 201 }),
  });
  await worker.tick(nextMonday);
  const after = deliveries(db).filter((row) => row.kind === "weeklySummary");
  assert.equal(after.length, 2);
  assert.ok(after.every((row) => row.status === "sent"));
  db.close();
});

// HTTP surface against the built backend.

const PORT = 18796;
const BASE = `http://127.0.0.1:${PORT}`;
let scratchDir;
let server;
let capturePath;

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-push-"));
  capturePath = join(scratchDir, "push-capture.jsonl");
  server = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ROVLO_DB_PATH: join(scratchDir, "rovlo.db"),
      ROVLO_VAPID_PUBLIC_KEY: vapid.publicKey,
      ROVLO_VAPID_PRIVATE_KEY: vapid.privateKey,
      ROVLO_VAPID_SUBJECT: "mailto:push@example.com",
      ROVLO_PUSH_CAPTURE_PATH: capturePath,
      ROVLO_PUSH_INTERVAL_MS: "100",
      NO_PROXY: "127.0.0.1,localhost",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (chunk) => { log += chunk; });
  server.stderr.on("data", (chunk) => { log += chunk; });
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      const response = await fetch(`${BASE}/config`);
      if (response.ok) break;
    } catch {
      // The server is still starting.
    }
    if (Date.now() > deadline) throw new Error(`Backend did not start. Log: ${log}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
});

after(() => {
  server?.kill();
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
});

async function call(method, path, body, token) {
  const response = await fetch(`${BASE}${path}`, {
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
  return { status: response.status, body: parsed, text };
}

async function makeMerchant(name, email, accountRole) {
  const created = await call("POST", "/merchants", { name, email, password: "push-pass-123", ...(accountRole ? { accountRole } : {}) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const session = await call("POST", "/auth/session", { email, password: "push-pass-123" });
  assert.equal(session.status, 200, JSON.stringify(session.body));
  return { merchant: created.body, token: session.body.token };
}

function captured() {
  if (!existsSync(capturePath)) return [];
  return readFileSync(capturePath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

async function waitCaptured(kind, endpoint) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const found = captured().find(
      (entry) => entry.payload.kind === kind && (!endpoint || entry.endpoint === endpoint),
    );
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`No captured ${kind} push for ${endpoint ?? "any device"}`);
}

test("push endpoints serve config, preferences, subscriptions, and the test send", async () => {
  const supplier = await makeMerchant("Push Supplier", "push-supplier@example.com", "supplier");
  const retailer = await makeMerchant("Push Retailer", "push-retailer@example.com", "shop");

  // Signed out, every push call is refused.
  for (const [method, path] of [
    ["GET", "/push/config"],
    ["GET", "/push/preferences"],
    ["PUT", "/push/preferences"],
    ["POST", "/push/subscriptions"],
    ["DELETE", "/push/subscriptions"],
    ["POST", "/push/test"],
  ]) {
    const refused = await call(method, path, method === "GET" ? undefined : {});
    assert.equal(refused.status, 401, `${method} ${path}`);
  }

  const config = await call("GET", "/push/config", undefined, retailer.token);
  assert.equal(config.status, 200);
  assert.deepEqual(config.body, { enabled: true, publicKey: vapid.publicKey });
  assert.ok(!config.text.includes(vapid.privateKey), "the private key never leaves the server");

  const defaults = await call("GET", "/push/preferences", undefined, retailer.token);
  assert.equal(defaults.status, 200);
  assert.deepEqual(defaults.body, {
    saleSettled: true,
    advance: true,
    liquidityLow: true,
    invites: true,
    weeklySummary: false,
    subscribedDevices: 0,
  });

  const updated = await call("PUT", "/push/preferences", { weeklySummary: false }, retailer.token);
  assert.equal(updated.status, 200);
  assert.equal(updated.body.weeklySummary, false);
  assert.equal(updated.body.saleSettled, true, "kinds left out keep their value");
  const badUpdate = await call("PUT", "/push/preferences", { advances: false }, retailer.token);
  assert.equal(badUpdate.status, 400);

  const endpoint = "https://push.example.com/retailer-device";
  const subscription = { endpoint, keys: { p256dh: deviceKeys.publicKey, auth: AUTH } };
  const created = await call("POST", "/push/subscriptions", subscription, retailer.token);
  assert.equal(created.status, 201);
  assert.deepEqual(created.body, { subscribed: true, subscribedDevices: 1 });
  const again = await call("POST", "/push/subscriptions", subscription, retailer.token);
  assert.equal(again.status, 200);
  assert.equal(again.body.subscribedDevices, 1, "the same device subscribes once");
  const invalid = await call(
    "POST",
    "/push/subscriptions",
    { endpoint: "http://push.example.com/x", keys: { p256dh: "bad", auth: "bad" } },
    retailer.token,
  );
  assert.equal(invalid.status, 400);

  const supplierEndpoint = "https://push.example.com/supplier-device";
  const supplierSub = await call(
    "POST",
    "/push/subscriptions",
    { endpoint: supplierEndpoint, keys: { p256dh: deviceKeys.publicKey, auth: AUTH } },
    supplier.token,
  );
  assert.equal(supplierSub.status, 201);

  const testSend = await call("POST", "/push/test", {}, retailer.token);
  assert.equal(testSend.status, 200);
  assert.deepEqual(testSend.body, { sent: 1, failed: 0 });
  const testCapture = await waitCaptured("test", endpoint);
  assert.equal(testCapture.payload.title, "Rovlo notifications are on");

  // The invite, the acceptance, and the advance each reach the
  // right device through the outbox worker.
  const relationship = await call(
    "POST",
    "/relationships",
    {
      retailerId: retailer.merchant.id,
      terms: { cadence: "per_sale", supplierShareBps: 6000, floatProtectionBaseUnits: "0", graceDays: 3, disputeWindowHours: 48 },
    },
    supplier.token,
  );
  assert.equal(relationship.status, 201, JSON.stringify(relationship.body));
  const invite = await waitCaptured("invites", endpoint);
  assert.match(invite.payload.body, /Push Supplier invited you/);
  assert.equal(invite.payload.url, "/#/retailer/relationships");

  const accepted = await call("POST", `/relationships/${relationship.body.id}/accept`, {}, retailer.token);
  assert.equal(accepted.status, 200);
  const acceptance = await waitCaptured("invites", supplierEndpoint);
  assert.match(acceptance.payload.body, /Push Retailer accepted/);

  const advance = await call(
    "POST",
    "/advances",
    {
      relationshipId: relationship.body.id,
      description: "Push stock advance",
      amountBaseUnits: "250000000",
      // RVD carries its type script; the same code and decimals
      // with no script is native CKB and is refused as a
      // different asset wearing the RVD name.
      asset: {
        code: "RVD",
        decimals: 8,
        udtTypeScript: {
          codeHash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
          hashType: "type",
          args: "0x3317ed02a56e10fdd29bfb9bb687c9976e4eacbc59da9d4185420b8e3725370c00000000",
        },
      },
    },
    supplier.token,
  );
  assert.equal(advance.status, 201, JSON.stringify(advance.body));
  const advancePush = await waitCaptured("advance", endpoint);
  assert.match(advancePush.payload.body, /2\.5 RVD/);

  const removed = await call("DELETE", "/push/subscriptions", { endpoint }, retailer.token);
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body, { subscribed: false, subscribedDevices: 0 });
  const removedAgain = await call("DELETE", "/push/subscriptions", { endpoint }, retailer.token);
  assert.equal(removedAgain.status, 200);
  const emptyTest = await call("POST", "/push/test", {}, retailer.token);
  assert.deepEqual(emptyTest.body, { sent: 0, failed: 0 });
});
