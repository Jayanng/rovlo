// App-held channel registration checks for the Rovlo backend.
//
// The suite runs the built backend against the live Fiber mesh and
// the hosted LSP node. It registers real tenants through the
// backend with the Fiber LSP SDK producing the signed requests, so
// the binding, refusal, and token handling rules are exercised end
// to end. Run it with the LSP node up and two environment values
// set: ROVLO_LSP_OPERATOR_TOKEN (the node operator token, held by
// the server only) and ROVLO_LSP_NODE_CONFIG (path to the LSP node
// configuration file the network values are generated from).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fiberlsp, MemoryStorage } from "fiber-lsp-sdk";
import { validateLspNetworkConfig, validateLspRegistration } from "rovlo-contract";

process.env.NO_PROXY = "127.0.0.1,localhost";

const PORT = 18793;
const BASE = `http://127.0.0.1:${PORT}`;
const LSP_RPC = process.env.ROVLO_LSP_RPC_URL ?? "http://127.0.0.1:8257";
const LSP_WS = process.env.ROVLO_LSP_WS_URL ?? "ws://127.0.0.1:8259";

let scratchDir;
let server;
let merchantCounter = 0;

async function startServer() {
  if (!process.env.ROVLO_LSP_OPERATOR_TOKEN || !process.env.ROVLO_LSP_NODE_CONFIG) {
    throw new Error(
      "Set ROVLO_LSP_OPERATOR_TOKEN and ROVLO_LSP_NODE_CONFIG to run the LSP suite against the hosted LSP node.",
    );
  }
  server = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ROVLO_DB_PATH: join(scratchDir, "rovlo.db"),
      ROVLO_RECONCILE_INTERVAL_MS: "200",
      ROVLO_LSP_RPC_URL: LSP_RPC,
      ROVLO_LSP_WS_URL: LSP_WS,
      NO_PROXY: "127.0.0.1,localhost",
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
      if (response.status === 200 || (response.status === 503 && process.env.ROVLO_TEST_ALLOW_DEGRADED === "1")) return;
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

function readDb(work) {
  const db = new DatabaseSync(join(scratchDir, "rovlo.db"), { readOnly: true });
  try {
    return work(db);
  } finally {
    db.close();
  }
}

async function makeMerchant() {
  merchantCounter += 1;
  const email = `lsp-merchant-${merchantCounter}@example.com`;
  const password = "lsp-merchant-pass";
  const created = await call("POST", "/merchants", { body: { name: `LSP Merchant ${merchantCounter}`, email, password } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const session = await call("POST", "/auth/session", { body: { email, password } });
  assert.equal(session.status, 200, JSON.stringify(session.body));
  return { merchant: created.body, token: session.body.token };
}

// Registration never reads the chain. The provider exists so the
// SDK manager can be constructed; any chain read during these
// checks is a failure.
const chain = {
  async getLiveCell() { throw new Error("chain read during registration checks"); },
  async getTransaction() { throw new Error("chain read during registration checks"); },
  async getCell() { throw new Error("chain read during registration checks"); },
};

function makeLsp() {
  return new fiberlsp({
    storage: new MemoryStorage(),
    chain,
    requestTimeoutMs: 60_000,
    onConfirm: async () => true,
  });
}

function scriptToSdk(script) {
  return { code_hash: script.codeHash, hash_type: script.hashType, args: script.args };
}

// Maps the contract network configuration to the SDK shape the app
// builds channel transactions from. The RVD dep count is selected
// for the channel asset the app opens.
function toSdkConfig(config, assetCode = "RVD") {
  const asset = config.network.udtAssets.find((a) => a.code === assetCode);
  return {
    rpcUrl: config.rpcUrl,
    wsUrl: config.wsUrl,
    nodePublicKey: config.nodePublicKey,
    network: {
      currency: config.network.currency,
      fundingLock: scriptToSdk(config.network.fundingLock),
      commitmentLock: scriptToSdk(config.network.commitmentLock),
      commitmentCellDeps: asset ? asset.commitmentCellDeps : config.network.commitmentCellDeps,
      epochDurationMs: config.network.epochDurationMs,
      minimumShutdownFee: BigInt(config.network.minimumShutdownFeeBaseUnits),
      fundingCellDeps: config.network.fundingCellDeps.map((dep) => ({
        out_point: { tx_hash: dep.outPoint.txHash, index: dep.outPoint.index },
        dep_type: dep.depType,
      })),
    },
  };
}

function toSdkResult(registration) {
  return {
    tenant: {
      tenant_id: registration.tenant.tenantId,
      root_signer_pubkey: registration.tenant.rootSignerPubkey,
      invoice_pubkey: registration.tenant.invoicePubkey,
      channels: registration.tenant.channels.map((channel) => ({
        channel_id: channel.channelId,
        funding_udt_type_script: channel.fundingUdtTypeScript ? scriptToSdk(channel.fundingUdtTypeScript) : null,
        online: channel.online,
      })),
      created_at: `0x${Date.parse(registration.tenant.createdAt).toString(16)}`,
      runtime_status: registration.tenant.runtimeStatus,
    },
    access_token: registration.accessToken,
    expires_at_ms: `0x${Date.parse(registration.accessTokenExpiresAt).toString(16)}`,
  };
}

// Runs one full registration the way the app does: the SDK signs
// the request, the backend registers it, and the SDK finishes
// registration with the returned tenant status and token.
async function registerThroughBackend(merchant, lsp, sdkConfig, tenantId) {
  const pending = await lsp.beginRegistration({ fiberLsp: sdkConfig, ...(tenantId ? { tenantId } : {}) });
  const response = await call("POST", "/lsp/registration", {
    token: merchant.token,
    body: {
      rootSignerPubkey: pending.params.root_signer_pubkey,
      requestId: pending.params.request_id,
      signedAt: pending.params.signed_at,
      signature: pending.params.signature,
    },
  });
  return { pending, response };
}

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-lsp-"));
  await startServer();
});

after(async () => {
  await stopServer();
  rmSync(scratchDir, { recursive: true, force: true });
});

test("network configuration is generated from the node and satisfies the contract", async () => {
  const merchant = await makeMerchant();
  const res = await call("GET", "/lsp/config", { token: merchant.token });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(validateLspNetworkConfig(res.body), []);
  assert.equal(res.body.rpcUrl, LSP_RPC);
  const rvd = res.body.network.udtAssets.find((a) => a.code === "RVD");
  assert.ok(rvd, "RVD is served as an LSP asset");
  assert.equal(rvd.commitmentCellDeps, 3, "RVD commitment dep count matches the node template");
  assert.equal(res.body.network.commitmentCellDeps, 2, "native commitment dep count is the commitment lock count");
  assert.ok(res.body.network.fundingCellDeps.length >= 1, "funding deps are resolved");
  for (const dep of res.body.network.fundingCellDeps) {
    assert.match(dep.outPoint.txHash, /^0x[0-9a-f]{64}$/);
  }
  assert.ok(BigInt(res.body.fundingTerms.minCkbFundingBaseUnits) > 0n);
});

test("registration binds the tenant to the merchant and the SDK finishes with it", async () => {
  const merchant = await makeMerchant();
  const config = (await call("GET", "/lsp/config", { token: merchant.token })).body;
  const lsp = makeLsp();
  const { pending, response } = await registerThroughBackend(merchant, lsp, toSdkConfig(config));
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.deepEqual(validateLspRegistration(response.body), []);
  assert.equal(response.body.merchantId, merchant.merchant.id);
  assert.equal(response.body.tenant.tenantId, pending.tenantId);
  assert.equal(response.body.tenant.rootSignerPubkey, pending.params.root_signer_pubkey);
  const info = await lsp.finishRegistration(pending.tenantId, toSdkResult(response.body));
  assert.equal(info.ready, true);
  assert.equal(info.tenantId, pending.tenantId);
  const binding = readDb((db) => db.prepare("SELECT * FROM lsp_tenants WHERE merchant_id = ?").get(merchant.merchant.id));
  assert.equal(binding.tenant_id, pending.tenantId);
  assert.equal(binding.root_signer_pubkey, pending.params.root_signer_pubkey);
  const events = readDb((db) =>
    db.prepare("SELECT type FROM audit_events WHERE actor_id = ? AND type LIKE 'lsp.%' ORDER BY rowid").all(merchant.merchant.id),
  );
  assert.deepEqual(events.map((e) => e.type), ["lsp.tenant_registered", "lsp.access_token_issued"]);
});

test("repeat registration returns the same tenant with a fresh token", async () => {
  const merchant = await makeMerchant();
  const config = (await call("GET", "/lsp/config", { token: merchant.token })).body;
  const lsp = makeLsp();
  const sdkConfig = toSdkConfig(config);
  const first = await registerThroughBackend(merchant, lsp, sdkConfig);
  assert.equal(first.response.status, 201, JSON.stringify(first.response.body));
  await lsp.finishRegistration(first.pending.tenantId, toSdkResult(first.response.body));
  const second = await registerThroughBackend(merchant, lsp, sdkConfig, first.pending.tenantId);
  assert.equal(second.response.status, 200, JSON.stringify(second.response.body));
  assert.equal(second.response.body.tenant.tenantId, first.response.body.tenant.tenantId);
  assert.notEqual(second.response.body.accessToken, first.response.body.accessToken);
  const info = await lsp.finishRegistration(second.pending.tenantId, toSdkResult(second.response.body));
  assert.equal(info.ready, true);
  const bindings = readDb((db) => db.prepare("SELECT * FROM lsp_tenants WHERE merchant_id = ?").all(merchant.merchant.id));
  assert.equal(bindings.length, 1, "one binding row per merchant");
});

test("a second merchant gets a different tenant", async () => {
  const first = await makeMerchant();
  const second = await makeMerchant();
  const config = (await call("GET", "/lsp/config", { token: first.token })).body;
  const sdkConfig = toSdkConfig(config);
  const a = await registerThroughBackend(first, makeLsp(), sdkConfig);
  const b = await registerThroughBackend(second, makeLsp(), sdkConfig);
  assert.equal(a.response.status, 201, JSON.stringify(a.response.body));
  assert.equal(b.response.status, 201, JSON.stringify(b.response.body));
  assert.notEqual(a.response.body.tenant.tenantId, b.response.body.tenant.tenantId);
});

test("a different tenant identity for the same merchant is refused", async () => {
  const merchant = await makeMerchant();
  const config = (await call("GET", "/lsp/config", { token: merchant.token })).body;
  const sdkConfig = toSdkConfig(config);
  const first = await registerThroughBackend(merchant, makeLsp(), sdkConfig);
  assert.equal(first.response.status, 201, JSON.stringify(first.response.body));
  const otherIdentity = await registerThroughBackend(merchant, makeLsp(), sdkConfig);
  assert.equal(otherIdentity.response.status, 409, JSON.stringify(otherIdentity.response.body));
  assert.equal(otherIdentity.response.body.error.code, "conflict");
  const binding = readDb((db) => db.prepare("SELECT * FROM lsp_tenants WHERE merchant_id = ?").get(merchant.merchant.id));
  assert.equal(binding.tenant_id, first.response.body.tenant.tenantId, "the first binding stands");
});

test("anonymous and API-key callers are refused", async () => {
  const merchant = await makeMerchant();
  const anonymousConfig = await call("GET", "/lsp/config");
  assert.equal(anonymousConfig.status, 401);
  const anonymousRegister = await call("POST", "/lsp/registration", {
    body: { rootSignerPubkey: "0x03" + "ab".repeat(32), requestId: "0x" + "cd".repeat(32), signedAt: "0x1", signature: "0x" + "ef".repeat(64) },
  });
  assert.equal(anonymousRegister.status, 401);
  const key = await call("POST", "/api-keys", { token: merchant.token, body: { label: "lsp check", scopes: ["records.read", "sales.create", "settlement.read", "advances.create"] } });
  assert.equal(key.status, 201, JSON.stringify(key.body));
  const keyConfig = await call("GET", "/lsp/config", { token: key.body.secret });
  assert.equal(keyConfig.status, 403, "an API key cannot read the LSP configuration");
  const keyRegister = await call("POST", "/lsp/registration", {
    token: key.body.secret,
    body: { rootSignerPubkey: "0x03" + "ab".repeat(32), requestId: "0x" + "cd".repeat(32), signedAt: "0x1", signature: "0x" + "ef".repeat(64) },
  });
  assert.equal(keyRegister.status, 403, "an API key cannot register a tenant");
});

test("malformed and unsigned registration requests are refused", async () => {
  const merchant = await makeMerchant();
  const malformed = await call("POST", "/lsp/registration", { token: merchant.token, body: { rootSignerPubkey: "nope" } });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error.code, "validation_error");
  const config = (await call("GET", "/lsp/config", { token: merchant.token })).body;
  const lsp = makeLsp();
  const pending = await lsp.beginRegistration({ fiberLsp: toSdkConfig(config) });
  const tampered = await call("POST", "/lsp/registration", {
    token: merchant.token,
    body: {
      rootSignerPubkey: pending.params.root_signer_pubkey,
      requestId: pending.params.request_id,
      signedAt: pending.params.signed_at,
      // Well-formed but wrong: the shape passes and the node
      // itself must refuse the signature.
      signature: pending.params.signature.slice(0, -1) + (pending.params.signature.endsWith("0") ? "1" : "0"),
    },
  });
  assert.equal(tampered.status, 400, JSON.stringify(tampered.body));
  const binding = readDb((db) => db.prepare("SELECT * FROM lsp_tenants WHERE merchant_id = ?").get(merchant.merchant.id));
  assert.equal(binding, undefined, "a refused request binds nothing");
});

test("the access token and operator token never appear in stored records or later reads", async () => {
  const merchant = await makeMerchant();
  const config = (await call("GET", "/lsp/config", { token: merchant.token })).body;
  const lsp = makeLsp();
  const { response } = await registerThroughBackend(merchant, lsp, toSdkConfig(config));
  assert.equal(response.status, 201, JSON.stringify(response.body));
  const accessToken = response.body.accessToken;
  const operatorToken = process.env.ROVLO_LSP_OPERATOR_TOKEN;
  assert.ok(accessToken.length > 0);
  assert.notEqual(accessToken, operatorToken);
  const dump = readDb((db) => {
    const tables = ["lsp_tenants", "audit_events", "idempotency_keys", "api_call_log", "sessions", "merchants"];
    return tables
      .map((table) => JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()))
      .join("\n");
  });
  assert.ok(!dump.includes(accessToken), "the access token is not stored");
  assert.ok(!dump.includes(operatorToken), "the operator token is not stored");
  const laterConfig = await call("GET", "/lsp/config", { token: merchant.token });
  assert.ok(!JSON.stringify(laterConfig.body).includes(accessToken), "later reads carry no token");
  const profile = await call("GET", `/merchants/${merchant.merchant.id}`, { token: merchant.token });
  assert.ok(!JSON.stringify(profile.body).includes(accessToken), "the merchant profile carries no token");
  // An idempotency key on a secret-bearing create is refused
  // outright: the registration response is never stored for
  // replay, and the refusal says so instead of ignoring the
  // header.
  const pending = await lsp.beginRegistration({ fiberLsp: toSdkConfig(config), tenantId: response.body.tenant.tenantId });
  const body = {
    rootSignerPubkey: pending.params.root_signer_pubkey,
    requestId: pending.params.request_id,
    signedAt: pending.params.signed_at,
    signature: pending.params.signature,
  };
  const keyed = await call("POST", "/lsp/registration", { token: merchant.token, body, headers: { "Idempotency-Key": "lsp-repeat-1" } });
  assert.equal(keyed.status, 400, JSON.stringify(keyed.body));
  assert.ok(!JSON.stringify(keyed.body).includes(accessToken), "the refused keyed call returns no token");
  const replayRows = readDb((db) => db.prepare("SELECT * FROM idempotency_keys WHERE endpoint LIKE '%lsp%'").all());
  assert.equal(replayRows.length, 0, "no registration response is stored for replay");
});

test("another merchant cannot register or replay a bound tenant identity", async () => {
  const owner = await makeMerchant();
  const attacker = await makeMerchant();
  const config = (await call("GET", "/lsp/config", { token: owner.token })).body;
  const sdkConfig = toSdkConfig(config);
  const ownerLsp = makeLsp();
  const registered = await registerThroughBackend(owner, ownerLsp, sdkConfig);
  assert.equal(registered.response.status, 201, JSON.stringify(registered.response.body));
  await ownerLsp.finishRegistration(registered.pending.tenantId, toSdkResult(registered.response.body));
  // The attacker replays the owner's exact signed request under
  // the attacker's own session. The signature is genuine and
  // fresh, so only the merchant binding can refuse it.
  const replay = await call("POST", "/lsp/registration", {
    token: attacker.token,
    body: {
      rootSignerPubkey: registered.pending.params.root_signer_pubkey,
      requestId: registered.pending.params.request_id,
      signedAt: registered.pending.params.signed_at,
      signature: registered.pending.params.signature,
    },
  });
  assert.equal(replay.status, 409, JSON.stringify(replay.body));
  assert.ok(!JSON.stringify(replay.body).includes("accessToken"), "no token is issued to the attacker");
  const attackerBinding = readDb((db) => db.prepare("SELECT * FROM lsp_tenants WHERE merchant_id = ?").get(attacker.merchant.id));
  assert.equal(attackerBinding, undefined, "the attacker binds nothing");
  const ownerBinding = readDb((db) => db.prepare("SELECT * FROM lsp_tenants WHERE merchant_id = ?").get(owner.merchant.id));
  assert.equal(ownerBinding.tenant_id, registered.response.body.tenant.tenantId, "the owner binding stands");
  // The owner still refreshes normally after the attempt.
  const refresh = await registerThroughBackend(owner, ownerLsp, sdkConfig, registered.pending.tenantId);
  assert.equal(refresh.response.status, 200, JSON.stringify(refresh.response.body));
  assert.equal(refresh.response.body.tenant.tenantId, registered.response.body.tenant.tenantId);
});

test("concurrent first registrations settle into one binding", async () => {
  const merchant = await makeMerchant();
  const config = (await call("GET", "/lsp/config", { token: merchant.token })).body;
  const sdkConfig = toSdkConfig(config);
  const lspA = makeLsp();
  const lspB = makeLsp();
  const [a, b] = await Promise.all([
    registerThroughBackend(merchant, lspA, sdkConfig),
    registerThroughBackend(merchant, lspB, sdkConfig),
  ]);
  const statuses = [a.response.status, b.response.status].sort();
  assert.deepEqual(statuses, [201, 409], "one registration binds, the other conflicts, neither fails");
  const winner = a.response.status === 201 ? a : b;
  const bindings = readDb((db) => db.prepare("SELECT * FROM lsp_tenants WHERE merchant_id = ?").all(merchant.merchant.id));
  assert.equal(bindings.length, 1, "exactly one binding row");
  assert.equal(bindings[0].tenant_id, winner.response.body.tenant.tenantId);
  // Concurrent refreshes with the bound identity both succeed and
  // keep the same tenant.
  const winnerLsp = a.response.status === 201 ? lspA : lspB;
  const [r1, r2] = await Promise.all([
    registerThroughBackend(merchant, winnerLsp, sdkConfig, winner.pending.tenantId),
    registerThroughBackend(merchant, winnerLsp, sdkConfig, winner.pending.tenantId),
  ]);
  assert.equal(r1.response.status, 200, JSON.stringify(r1.response.body));
  assert.equal(r2.response.status, 200, JSON.stringify(r2.response.body));
  assert.equal(r1.response.body.tenant.tenantId, winner.response.body.tenant.tenantId);
  assert.equal(r2.response.body.tenant.tenantId, winner.response.body.tenant.tenantId);
});

test("a lost binding is recovered by registering the same identity again", async () => {
  const merchant = await makeMerchant();
  const config = (await call("GET", "/lsp/config", { token: merchant.token })).body;
  const sdkConfig = toSdkConfig(config);
  const lsp = makeLsp();
  const first = await registerThroughBackend(merchant, lsp, sdkConfig);
  assert.equal(first.response.status, 201, JSON.stringify(first.response.body));
  await lsp.finishRegistration(first.pending.tenantId, toSdkResult(first.response.body));
  // Simulate the binding write being lost after the node accepted
  // the registration: the row is removed and the app registers
  // again with the identity it stored before the first attempt.
  const db = new DatabaseSync(join(scratchDir, "rovlo.db"));
  db.prepare("DELETE FROM lsp_tenants WHERE merchant_id = ?").run(merchant.merchant.id);
  db.close();
  const recovered = await registerThroughBackend(merchant, lsp, sdkConfig, first.pending.tenantId);
  assert.equal(recovered.response.status, 201, JSON.stringify(recovered.response.body));
  assert.equal(recovered.response.body.tenant.tenantId, first.response.body.tenant.tenantId, "the same tenant is rebound");
  const binding = readDb((d) => d.prepare("SELECT * FROM lsp_tenants WHERE merchant_id = ?").get(merchant.merchant.id));
  assert.equal(binding.tenant_id, first.response.body.tenant.tenantId);
});

async function startAuxServer(port, env) {
  const aux = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env,
      PORT: String(port),
      ROVLO_DB_PATH: join(scratchDir, `rovlo-aux-${port}.db`),
      ROVLO_RECONCILE_INTERVAL_MS: "200",
      NO_PROXY: "127.0.0.1,localhost",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  aux.capturedLog = "";
  aux.stdout.on("data", (chunk) => { aux.capturedLog += chunk; });
  aux.stderr.on("data", (chunk) => { aux.capturedLog += chunk; });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.status === 200 || (response.status === 503 && env.ROVLO_TEST_ALLOW_DEGRADED === "1")) return aux;
    } catch {
      // Server not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  aux.kill("SIGKILL");
  throw new Error(`aux backend on ${port} did not start`);
}

async function auxCall(port, method, path, { token, body } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, headers: response.headers };
}

async function auxMerchant(port) {
  merchantCounter += 1;
  const email = `lsp-aux-${merchantCounter}@example.com`;
  const created = await auxCall(port, "POST", "/merchants", { body: { name: "LSP Aux", email, password: "lsp-merchant-pass" } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const session = await auxCall(port, "POST", "/auth/session", { body: { email, password: "lsp-merchant-pass" } });
  assert.equal(session.status, 200, JSON.stringify(session.body));
  return session.body.token;
}

test("registration responses are no-store and failures stay clean when the node is down", async () => {
  const merchant = await makeMerchant();
  const config = (await call("GET", "/lsp/config", { token: merchant.token })).body;
  const { response } = await registerThroughBackend(merchant, makeLsp(), toSdkConfig(config));
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal(response.headers.get("cache-control"), "no-store", "the token response is never cached");

  const downPort = 18798;
  const down = await startAuxServer(downPort, { ROVLO_LSP_RPC_URL: "http://127.0.0.1:9", ROVLO_TEST_ALLOW_DEGRADED: "1" });
  try {
    const token = await auxMerchant(downPort);
    const downConfig = await auxCall(downPort, "GET", "/lsp/config", { token });
    assert.equal(downConfig.status, 503, JSON.stringify(downConfig.body));
    const lsp = makeLsp();
    const pending = await lsp.beginRegistration({ fiberLsp: toSdkConfig(config) });
    const downRegister = await auxCall(downPort, "POST", "/lsp/registration", {
      token,
      body: {
        rootSignerPubkey: pending.params.root_signer_pubkey,
        requestId: pending.params.request_id,
        signedAt: pending.params.signed_at,
        signature: pending.params.signature,
      },
    });
    assert.equal(downRegister.status, 503, JSON.stringify(downRegister.body));
    for (const body of [downConfig.body, downRegister.body]) {
      const text = JSON.stringify(body);
      assert.ok(!text.includes(process.env.ROVLO_LSP_OPERATOR_TOKEN), "failure bodies carry no operator token");
      assert.ok(!text.includes("accessToken"), "failure bodies carry no access token");
      assert.ok(!text.includes("8257"), "failure bodies carry no node internals");
    }
    assert.ok(!down.capturedLog.includes(process.env.ROVLO_LSP_OPERATOR_TOKEN), "server logs carry no operator token");
    assert.ok(!down.capturedLog.includes(pending.params.signature), "server logs carry no signature");
  } finally {
    down.kill("SIGKILL");
  }
});

test("a node configuration that no longer matches the running node is refused", async () => {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const original = readFileSync(process.env.ROVLO_LSP_NODE_CONFIG, "utf8");
  // Change the copy's RVD whitelist entry so it no longer matches
  // the whitelist the running node reports, the drift an
  // edited-but-not-restarted node configuration produces.
  const tampered = original.replace(
    /(udt_whitelist:[\s\S]*?- name: RVD[\s\S]*?args: )0x[0-9a-f]+/,
    "$10x0000000000000000000000000000000000000000000000000000000000000001",
  );
  assert.notEqual(tampered, original, "the tampered copy differs from the node configuration");
  const tamperedPath = join(scratchDir, "tampered-node-config.yml");
  writeFileSync(tamperedPath, tampered);
  const driftPort = 18799;
  const drift = await startAuxServer(driftPort, { ROVLO_LSP_NODE_CONFIG: tamperedPath, ROVLO_TEST_ALLOW_DEGRADED: "1" });
  try {
    const token = await auxMerchant(driftPort);
    const res = await auxCall(driftPort, "GET", "/lsp/config", { token });
    assert.equal(res.status, 503, "drifted configuration is refused instead of served");
  } finally {
    drift.kill("SIGKILL");
  }
});

test("refusals carry reasons and leave audit records", async () => {
  const owner = await makeMerchant();
  const attacker = await makeMerchant();
  const config = (await call("GET", "/lsp/config", { token: owner.token })).body;
  const sdkConfig = toSdkConfig(config);
  const registered = await registerThroughBackend(owner, makeLsp(), sdkConfig);
  assert.equal(registered.response.status, 201, JSON.stringify(registered.response.body));
  const replay = await call("POST", "/lsp/registration", {
    token: attacker.token,
    body: {
      rootSignerPubkey: registered.pending.params.root_signer_pubkey,
      requestId: registered.pending.params.request_id,
      signedAt: registered.pending.params.signed_at,
      signature: registered.pending.params.signature,
    },
  });
  assert.equal(replay.status, 409, JSON.stringify(replay.body));
  assert.equal(replay.body.error.details.reason, "tenant_already_bound");
  const attackerEvents = readDb((db) =>
    db.prepare("SELECT type, data_json FROM audit_events WHERE actor_id = ? AND type LIKE 'lsp.%' ORDER BY rowid").all(attacker.merchant.id),
  );
  assert.deepEqual(attackerEvents.map((e) => e.type), ["lsp.registration_conflict"]);
  assert.equal(JSON.parse(attackerEvents[0].data_json).reason, "tenant_already_bound");
  // The owner presenting a different identity is the other
  // conflict direction, with its own reason and record.
  const mismatch = await registerThroughBackend(owner, makeLsp(), sdkConfig);
  assert.equal(mismatch.response.status, 409, JSON.stringify(mismatch.response.body));
  assert.equal(mismatch.response.body.error.details.reason, "merchant_tenant_mismatch");
  // A consumed request identifier is a refusal with its own
  // reason, and leaves a rejection record.
  const fresh = await makeMerchant();
  const freshLsp = makeLsp();
  const first = await registerThroughBackend(fresh, freshLsp, sdkConfig);
  assert.equal(first.response.status, 201, JSON.stringify(first.response.body));
  const consumed = await call("POST", "/lsp/registration", {
    token: fresh.token,
    body: {
      rootSignerPubkey: first.pending.params.root_signer_pubkey,
      requestId: first.pending.params.request_id,
      signedAt: first.pending.params.signed_at,
      signature: first.pending.params.signature,
    },
  });
  assert.equal(consumed.status, 400, JSON.stringify(consumed.body));
  assert.equal(consumed.body.error.details.reason, "duplicate_request");
  const freshEvents = readDb((db) =>
    db.prepare("SELECT type FROM audit_events WHERE actor_id = ? AND type LIKE 'lsp.%' ORDER BY rowid").all(fresh.merchant.id),
  );
  assert.deepEqual(freshEvents.map((e) => e.type), [
    "lsp.tenant_registered",
    "lsp.access_token_issued",
    "lsp.registration_rejected",
  ]);
});

test("a reservation holds the identity across a crash window", async () => {
  const owner = await makeMerchant();
  const attacker = await makeMerchant();
  const config = (await call("GET", "/lsp/config", { token: owner.token })).body;
  const sdkConfig = toSdkConfig(config);
  const ownerLsp = makeLsp();
  const pending = await ownerLsp.beginRegistration({ fiberLsp: sdkConfig });
  // Simulate the crash window: the reservation row exists, the
  // node has not yet bound a tenant in our records.
  const db = new DatabaseSync(join(scratchDir, "rovlo.db"));
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO lsp_tenants (merchant_id, tenant_id, root_signer_pubkey, created_at, updated_at) VALUES (?, NULL, ?, ?, ?)",
  ).run(owner.merchant.id, pending.params.root_signer_pubkey, now, now);
  db.close();
  // While the reservation stands, another merchant presenting
  // the identity is refused before the node is called.
  const grab = await call("POST", "/lsp/registration", {
    token: attacker.token,
    body: {
      rootSignerPubkey: pending.params.root_signer_pubkey,
      requestId: pending.params.request_id,
      signedAt: pending.params.signed_at,
      signature: pending.params.signature,
    },
  });
  assert.equal(grab.status, 409, JSON.stringify(grab.body));
  assert.equal(grab.body.error.details.reason, "tenant_already_bound");
  // The owner completes registration with the same identity.
  const completed = await call("POST", "/lsp/registration", {
    token: owner.token,
    body: {
      rootSignerPubkey: pending.params.root_signer_pubkey,
      requestId: pending.params.request_id,
      signedAt: pending.params.signed_at,
      signature: pending.params.signature,
    },
  });
  assert.equal(completed.status, 201, JSON.stringify(completed.body));
  assert.equal(completed.body.tenant.tenantId, pending.tenantId);
  const binding = readDb((d) => d.prepare("SELECT * FROM lsp_tenants WHERE merchant_id = ?").get(owner.merchant.id));
  assert.equal(binding.tenant_id, pending.tenantId, "the reservation completed into the binding");
});

test("an uppercase tenant identity is refused by shape", async () => {
  const merchant = await makeMerchant();
  const res = await call("POST", "/lsp/registration", {
    token: merchant.token,
    body: {
      rootSignerPubkey: "03" + "AB".repeat(32),
      requestId: "0x" + "cd".repeat(32),
      signedAt: "0x1a25017510e",
      signature: "ef".repeat(64),
    },
  });
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.equal(res.body.error.code, "validation_error");
});
