// App-held payment recording checks for the Rovlo backend.
//
// The suite runs the built backend against the live Fiber mesh
// and the hosted LSP node. A retailer tenant with a ready RVD
// channel receives a real sale payment from the hub node, the app
// records it through POST /sales/:id/app-held-payment, and the
// obligation forms and settles with exact balance changes on all
// three sides. Refusals are exercised for the amount, asset,
// hash, payee, tenant, role, reuse, and already-paid bindings,
// plus expired-sale recovery and recording while a delivery is
// still landing. Run it with the mesh and the LSP node up and
// three environment values set: ROVLO_LSP_OPERATOR_TOKEN and
// ROVLO_LSP_NODE_CONFIG as in the LSP suite, plus
// ROVLO_APP_HELD_STORAGE_DIR naming a directory that holds the
// prepared tenant fixture: retailer.json (tenant storage) and
// fixture.json (the tenant and channel identifiers). The
// storage file is used in place, as the app uses it, so the
// tenant state stays in sync with the node across runs. A run
// interrupted mid-payment can leave the fixture needing the
// preparation script again.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fiberlsp, FiberLspEvent, MemoryStorage } from "fiber-lsp-sdk";
import { validateReceipt } from "rovlo-contract";

process.env.NO_PROXY = "127.0.0.1,localhost";

const PORT = 18796;
const AUX_PORT = 18797;
const BASE = `http://127.0.0.1:${PORT}`;
const AUX_BASE = `http://127.0.0.1:${AUX_PORT}`;
const CKB_RPC = "http://127.0.0.1:8118";
const HUB_RPC = process.env.FIBER_HUB_RPC ?? "http://127.0.0.1:8247";
const MERCHANT_RPC = process.env.FIBER_MERCHANT_RPC ?? "http://127.0.0.1:8227";
const SUPPLIER_RPC = process.env.FIBER_SUPPLIER_RPC ?? "http://127.0.0.1:8237";
const RVD = {
  code: "RVD",
  decimals: 8,
  udtTypeScript: {
    codeHash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
    hashType: "type",
    args: "0x3317ed02a56e10fdd29bfb9bb687c9976e4eacbc59da9d4185420b8e3725370c00000000",
  },
};
const RVD_NODE_SCRIPT = { code_hash: RVD.udtTypeScript.codeHash, hash_type: "type", args: RVD.udtTypeScript.args };
const SALE_AMOUNT = "500000000";
const OBLIGATION_AMOUNT = "300000000";

let scratchDir;
let server;
let auxServer;
let pairCounter = 0;

// Tenant storage in the SDK record shape, kept in one JSON file
// written atomically. The prepared fixture file carries the same
// shape, so the suite runs unchanged.
function canonical(value) {
  if (typeof value === "bigint") return JSON.stringify(`0x${value.toString(16)}`);
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
    .join(",")}}`;
}
function encode(value) {
  return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? { $bigint: v.toString() } : v));
}
function decode(text) {
  return JSON.parse(text, (_, v) => (v && typeof v === "object" && "$bigint" in v ? BigInt(v.$bigint) : v));
}
class FileStorage {
  constructor(file) {
    this.file = file;
    this.listeners = new Set();
    this.locks = new Map();
    mkdirSync(dirname(file), { recursive: true });
    if (!existsSync(file)) this.save({ records: {}, roots: {} });
  }
  load() {
    return decode(readFileSync(this.file, "utf8"));
  }
  save(state) {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, encode(state), { mode: 0o600 });
    renameSync(tmp, this.file);
    chmodSync(this.file, 0o600);
  }
  async get(key) {
    return this.load().records[key] ?? null;
  }
  async list(prefix) {
    return Object.entries(this.load().records)
      .filter(([k]) => k.startsWith(prefix))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => ({ key, value }));
  }
  async commit(changes, roots = []) {
    const state = this.load();
    if (new Set(changes.map((c) => c.key)).size !== changes.length) throw new Error("duplicate record in transaction");
    for (const change of changes) {
      if ("expected" in change) {
        const current = state.records[change.key] ?? null;
        if (canonical(current) !== canonical(change.expected)) throw new Error(`record changed: ${change.key}`);
      }
    }
    for (const root of roots) {
      if (root.key.length !== 32) throw new Error("invalid root key");
      if (state.roots[root.tenantId]) throw new Error("root key already exists");
    }
    for (const change of changes) {
      if (change.value === undefined) delete state.records[change.key];
      else state.records[change.key] = change.value;
    }
    for (const root of roots) state.roots[root.tenantId] = Buffer.from(root.key).toString("hex");
    this.save(state);
  }
  async getRootKey(tenantId) {
    const hex = this.load().roots[tenantId];
    if (!hex) throw new Error("root key not found");
    return new Uint8Array(Buffer.from(hex, "hex"));
  }
  async withLock(name, action) {
    const previous = this.locks.get(name) ?? Promise.resolve();
    let release;
    const held = new Promise((resolve) => (release = resolve));
    this.locks.set(name, previous.then(() => held));
    await previous;
    try {
      return await action();
    } finally {
      release();
    }
  }
  onLock(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  isLocked() {
    return false;
  }
}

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

const chain = {
  async getTransaction(hash) {
    const result = await rpc(CKB_RPC, "get_transaction", [hash]);
    if (result?.tx_status.status !== "committed" || !result.transaction) return null;
    const { version, cell_deps, header_deps, inputs, outputs, outputs_data, witnesses } = result.transaction;
    return { version, cell_deps, header_deps, inputs, outputs, outputs_data, witnesses };
  },
  async getMedianTime() {
    return (await rpc(CKB_RPC, "get_blockchain_info", [])).median_time;
  },
  async getCell(point) {
    const tx = await chain.getTransaction(point.tx_hash);
    const index = Number(BigInt(point.index));
    const output = tx?.outputs[index];
    const data = tx?.outputs_data[index];
    return output && data !== undefined ? { output, data } : null;
  },
  async getLiveCell(point) {
    const result = await rpc(CKB_RPC, "get_live_cell", [point, true]);
    return result.status === "live" && result.cell ? { output: result.cell.output, data: result.cell.data.content } : null;
  },
};

async function startBackend(port, dbName, extraEnv = {}) {
  const proc = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env,
      PORT: String(port),
      ROVLO_DB_PATH: join(scratchDir, dbName),
      ROVLO_RECONCILE_INTERVAL_MS: "200",
      NO_PROXY: "127.0.0.1,localhost",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proc.stdout.on("data", (chunk) => { log += chunk; });
  proc.stderr.on("data", (chunk) => { log += chunk; });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.status === 200 || (response.status === 503 && extraEnv.ROVLO_TEST_ALLOW_DEGRADED === "1")) return proc;
    } catch {
      // Server not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`backend did not start: ${log}`);
}

async function call(method, path, { token, body, headers = {}, base = BASE } = {}) {
  const attempt = () => fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let response;
  try {
    response = await attempt();
  } catch (error) {
    // The server closes idle keep-alive sockets between the long
    // waits in this suite, and the next request can land on the
    // closed socket. Reads and the recording calls are safe to
    // send once more: recording answers duplicates with the
    // recorded state, and a retry request reconciles first.
    const retryable = method === "GET" || path.includes("/app-held-payment") || path.endsWith("/retry");
    const socketClosed = error?.cause?.code === "UND_ERR_SOCKET" || error?.cause?.code === "ECONNRESET";
    if (!retryable || !socketClosed) throw error;
    response = await attempt();
  }
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, headers: response.headers };
}

async function waitFor(label, check, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function makeMerchant(base = BASE, accountRole) {
  pairCounter += 1;
  const email = `app-held-${pairCounter}@example.com`;
  const password = "app-held-pass";
  const created = await call("POST", "/merchants", { body: { name: `App Held ${pairCounter}`, email, password, ...(accountRole ? { accountRole } : {}) }, base });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const session = await call("POST", "/auth/session", { body: { email, password }, base });
  assert.equal(session.status, 200, JSON.stringify(session.body));
  return { merchant: created.body, token: session.body.token };
}

async function makePair(base = BASE) {
  const supplier = await makeMerchant(base, "supplier");
  const retailer = await makeMerchant(base, "shop");
  const till = await call("POST", `/merchants/${retailer.merchant.id}/tills`, {
    token: retailer.token,
    body: { label: "App held till" },
    base,
  });
  assert.equal(till.status, 201, JSON.stringify(till.body));
  const relationship = await call("POST", "/relationships", {
    token: supplier.token,
    body: {
      retailerId: retailer.merchant.id,
      terms: { cadence: "per_sale", supplierShareBps: 6000, floatProtectionBaseUnits: "0", graceDays: 3, disputeWindowHours: 48 },
    },
    base,
  });
  assert.equal(relationship.status, 201, JSON.stringify(relationship.body));
  const accepted = await call("POST", `/relationships/${relationship.body.id}/accept`, {
    token: retailer.token,
    body: {},
    base,
  });
  assert.equal(accepted.status, 200);
  return { supplier, retailer, till: till.body, relationship: relationship.body };
}

async function pairAdvance(pair, amount, base = BASE) {
  const advance = await call("POST", "/advances", {
    token: pair.supplier.token,
    body: { relationshipId: pair.relationship.id, description: "App held stock advance", amountBaseUnits: amount, asset: RVD },
    base,
  });
  assert.equal(advance.status, 201, JSON.stringify(advance.body));
  const confirmed = await call("POST", `/advances/${advance.body.id}/confirm`, { token: pair.retailer.token, body: {}, base });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  return confirmed.body;
}

async function createSale(pair, amount = SALE_AMOUNT, base = BASE) {
  const sale = await call("POST", "/sales", {
    token: pair.retailer.token,
    body: { tillId: pair.till.id, relationshipId: pair.relationship.id, amountBaseUnits: amount, asset: RVD, paymentMethod: "fiber" },
    base,
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  return sale.body;
}

function scriptToSdk(script) {
  return { code_hash: script.codeHash, hash_type: script.hashType, args: script.args };
}

async function lspSetupFor(token, storage) {
  const config = await call("GET", "/lsp/config", { token });
  assert.equal(config.status, 200, JSON.stringify(config.body));
  const rvdAsset = config.body.network.udtAssets.find((a) => a.code === "RVD");
  assert.ok(rvdAsset, "backend config carries the RVD asset");
  const fiberLsp = {
    rpcUrl: config.body.rpcUrl,
    wsUrl: config.body.wsUrl,
    nodePublicKey: config.body.nodePublicKey,
    network: {
      currency: config.body.network.currency,
      fundingLock: scriptToSdk(config.body.network.fundingLock),
      commitmentLock: scriptToSdk(config.body.network.commitmentLock),
      commitmentCellDeps: rvdAsset.commitmentCellDeps,
      epochDurationMs: config.body.network.epochDurationMs,
      minimumShutdownFee: BigInt(config.body.network.minimumShutdownFeeBaseUnits),
      fundingCellDeps: config.body.network.fundingCellDeps.map((dep) => ({
        out_point: { tx_hash: dep.outPoint.txHash, index: dep.outPoint.index },
        dep_type: dep.depType,
      })),
    },
  };
  const registration = {
    async register(params) {
      const res = await call("POST", "/lsp/registration", {
        token,
        body: {
          rootSignerPubkey: params.root_signer_pubkey,
          requestId: params.request_id,
          signedAt: params.signed_at,
          signature: params.signature,
        },
      });
      assert.ok(res.status === 200 || res.status === 201, `registration -> ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`);
      return {
        tenant: {
          tenant_id: res.body.tenant.tenantId,
          root_signer_pubkey: res.body.tenant.rootSignerPubkey,
          invoice_pubkey: res.body.tenant.invoicePubkey,
          channels: res.body.tenant.channels.map((c) => ({
            channel_id: c.channelId,
            funding_udt_type_script: c.fundingUdtTypeScript ? scriptToSdk(c.fundingUdtTypeScript) : null,
            online: c.online,
          })),
          created_at: `0x${Date.parse(res.body.tenant.createdAt).toString(16)}`,
          runtime_status: res.body.tenant.runtimeStatus,
        },
        access_token: res.body.accessToken,
        expires_at_ms: `0x${Date.parse(res.body.accessTokenExpiresAt).toString(16)}`,
      };
    },
  };
  const lsp = new fiberlsp({
    storage,
    chain,
    requestTimeoutMs: 180_000,
    onConfirm: async () => true,
  });
  // Setup without a tenant identifier creates a fresh tenant
  // with no channel, so name the prepared tenant from the
  // fixture record when the storage carries one.
  let preparedTenantId;
  if (storage.file && existsSync(storage.file)) {
    const fixture = JSON.parse(readFileSync(join(dirname(storage.file), "fixture.json"), "utf8"));
    preparedTenantId = fixture.tenantId;
    assert.ok(preparedTenantId, "the fixture record names the prepared tenant");
  }
  const tenant = await lsp.setup({ ...(preparedTenantId ? { tenantId: preparedTenantId } : {}), fiberLsp, registration });
  assert.ok(tenant.ready, "tenant becomes ready");
  // A stored credential lets setup finish without the
  // registration callback, which would leave the backend
  // without a merchant binding for this tenant. Refresh so
  // registration runs, the backend binds the tenant to this
  // merchant, and the tenant comes online on a fresh token.
  const refreshed = await lsp.setup({ tenantId: tenant.tenantId, fiberLsp, registration, refresh: true });
  assert.equal(refreshed.tenantId, tenant.tenantId);
  assert.ok(refreshed.ready, "tenant stays ready after refresh");
  return { lsp, tenant: refreshed, fiberLsp, registration };
}

// The tenant channel reads ready once the signing subscription
// has synced after setup. Measured on the live mesh, a tenant
// payment settles in 45 to 75 seconds and the signed records
// settle with it, so readiness normally lands inside one
// payment cycle. Wait on the client's channel events, driving
// a sync between events, with a bound of four payment cycles.
async function readyChannel(client) {
  let lastSeen = "no channel read yet";
  let wake;
  const onChannel = () => wake?.();
  const offChannel = client.on(FiberLspEvent.ChannelChanged, onChannel);
  const offBalance = client.on(FiberLspEvent.BalanceChanged, onChannel);
  try {
    const deadline = Date.now() + 300000;
    while (Date.now() < deadline) {
      const channels = await client.listChannels().catch((error) => {
        lastSeen = `listChannels failed: ${String(error).slice(0, 200)}`;
        return [];
      });
      if (channels.length) {
        lastSeen = JSON.stringify(channels, (_, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 400);
      }
      const ready = channels.find((c) => c.ready && c.channelId);
      if (ready) return ready;
      await Promise.race([
        new Promise((resolve) => { wake = resolve; }),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);
      wake = undefined;
    }
    throw new Error(`timed out waiting for tenant channel ready; last channel read: ${lastSeen}`);
  } finally {
    offChannel();
    offBalance();
  }
}

// Creating an invoice needs the tenant signing records settled
// against the node balances. Right after a payment lands those
// records lag the node for a few seconds, and the client reads
// the channel as not ready until they catch up. Poll for the
// ready read, then create, retrying the same way when the
// records slip again between the poll and the create.
async function createInvoiceReady(client, channelId, amount) {
  let lastError;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await readyChannel(client);
    try {
      return await client.createInvoice({ channelId, amount });
    } catch (error) {
      lastError = error;
      if (error?.code !== "NOT_READY" && !String(error?.message ?? error).includes("not ready")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
  throw lastError;
}

async function nodeRvdLocal(rpcUrl) {
  const { channels } = await rpc(rpcUrl, "list_channels", [{}]);
  return channels
    .filter((c) => c.funding_udt_type_script?.args === RVD.udtTypeScript.args)
    .reduce((sum, c) => sum + BigInt(c.local_balance), 0n);
}

async function hubPays(invoice, tick) {
  let lastError;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const sent = await rpc(HUB_RPC, "send_payment", [{ invoice }]);
      if (sent.status === "Success" || sent.status === "Failed") return sent;
      // The first answer can read Created while the payment is
      // still moving; wait for the payer-side terminal state.
      // A tenant invoice only settles while the tenant client
      // keeps signing channel updates, so drive its sync while
      // waiting instead of waiting on the payer alone. Tenant
      // payments measure 45 to 75 seconds end to end on this
      // mesh; the bound stays inside the 900 second invoice
      // window so a stuck payment still fails honestly.
      let lastTick = 0;
      return await waitFor("hub payment terminal state", async () => {
        if (tick && Date.now() - lastTick >= 5000) {
          lastTick = Date.now();
          await tick().catch(() => null);
        }
        const payment = await rpc(HUB_RPC, "get_payment", [{ payment_hash: sent.payment_hash }]).catch(() => null);
        return payment && (payment.status === "Success" || payment.status === "Failed") ? payment : null;
      }, 600000);
    } catch (error) {
      lastError = error;
      if (!String(error.message).includes("no path found")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  throw lastError;
}

// One retailer, one bound tenant, one ready channel, shared by
// the recording checks. A tenant binds to exactly one merchant,
// so the checks that record through the prepared tenant must
// share the merchant the tenant is bound to.
let shared;

const ENV_READY = Boolean(
  process.env.ROVLO_LSP_OPERATOR_TOKEN && process.env.ROVLO_LSP_NODE_CONFIG && process.env.ROVLO_APP_HELD_STORAGE_DIR,
);
const ENV_SKIP = ENV_READY
  ? false
  : "Set ROVLO_LSP_OPERATOR_TOKEN, ROVLO_LSP_NODE_CONFIG, and ROVLO_APP_HELD_STORAGE_DIR to run the app-held suite.";

before(async () => {
  if (!ENV_READY) return;
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-app-held-test-"));
  server = await startBackend(PORT, "rovlo.db", {
    ROVLO_LSP_RPC_URL: process.env.ROVLO_LSP_RPC_URL ?? "http://127.0.0.1:8257",
    ROVLO_LSP_WS_URL: process.env.ROVLO_LSP_WS_URL ?? "ws://127.0.0.1:8259",
  });
  const pair = await makePair();
  await pairAdvance(pair, "10000000000");
  // The fixture storage is used in place: tenant signing state
  // must advance with the node, exactly as the app keeps it.
  const { lsp, tenant, fiberLsp, registration } = await lspSetupFor(
    pair.retailer.token,
    new FileStorage(join(process.env.ROVLO_APP_HELD_STORAGE_DIR, "retailer.json")),
  );
  const client = lsp.createClient(tenant.tenantId);
  client.on(FiberLspEvent.Error, () => {});
  const channel = await readyChannel(client);
  assert.ok(channel, "the prepared tenant holds a ready channel");
  // An earlier interrupted run can leave an incoming invoice
  // open. Pay it from the hub so the tenant client clears it,
  // then wait for completion before creating any invoice of
  // this run.
  const openIncoming = (await client.listPayments()).filter((p) => p.direction === "incoming" && !p.complete);
  for (const open of openIncoming) {
    if (open.invoice) {
      const paid = await hubPays(open.invoice, () => client.listChannels()).catch(() => null);
      assert.ok(!paid || paid.status === "Success", "the leftover invoice pays off");
    }
    await waitFor("open incoming payment completes", async () => {
      const payment = await client.getPayment({ paymentHash: open.paymentHash, direction: "incoming" }).catch(() => null);
      return payment?.complete ? payment : null;
    });
  }
  const freshChannel = (await client.listChannels()).find((c) => c.channelId === channel.channelId);
  shared = { pair, lsp, tenant, client, channel: freshChannel, fiberLsp, registration, storage: new FileStorage(join(process.env.ROVLO_APP_HELD_STORAGE_DIR, "retailer.json")) };
});

after(async () => {
  if (server) server.kill("SIGKILL");
  if (auxServer) auxServer.kill("SIGKILL");
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
  // Tenant clients hold a signing subscription open with no
  // public close in the SDK, which keeps the test process alive
  // after the last assertion. End the process once cleanup has
  // run, carrying the runner's own exit code.
  setTimeout(() => process.exit(process.exitCode ?? 0), 250);
});

test("an app-held sale payment records, obligates, and settles with exact deltas", { skip: ENV_SKIP }, async () => {
  const { pair, tenant, client } = shared;
  let channel = shared.channel;

  // Keep receiving capacity healthy across runs: a first outgoing
  // payment shifts balance to the LSP side when the remote side
  // runs low.
  if (channel.remoteBalance < 2_000_000_000n) {
    const hubInvoice = await rpc(HUB_RPC, "new_invoice", [
      { amount: "0x773594000", currency: "Fibt", description: "App held capacity shift", expiry: "0xe10", udt_type_script: RVD_NODE_SCRIPT },
    ]);
    const shiftHash = hubInvoice.invoice.data.payment_hash;
    await client.payInvoice({ channelId: channel.channelId, invoice: hubInvoice.invoice_address, maxFee: 100_000_000n });
    await waitFor("capacity shift", async () => {
      const payment = await client.getPayment({ paymentHash: shiftHash, direction: "outgoing" }).catch(() => null);
      return payment?.complete && payment.status === "Success" ? payment : null;
    });
    channel = (await client.listChannels()).find((c) => c.channelId === channel.channelId);
  }
  const sale = await createSale(pair);
  assert.equal(sale.status, "AwaitingPayment");
  assert.equal(sale.receiving, "backend");

  const tenantLocalBefore = channel.localBalance;
  const supplierBefore = await nodeRvdLocal(SUPPLIER_RPC);
  const merchantBefore = await nodeRvdLocal(MERCHANT_RPC);

  const { invoice } = await createInvoiceReady(client, channel.channelId, BigInt(SALE_AMOUNT));
  const { paymentHash } = client.parseInvoice(invoice);
  const paid = await hubPays(invoice, () => client.listChannels());
  assert.equal(paid.status, "Success", JSON.stringify(paid).slice(0, 200));
  await waitFor("recipient-side Paid", async () => {
    const incoming = await client.getPayment({ paymentHash, direction: "incoming" }).catch(() => null);
    return incoming?.complete && incoming.status === "Paid" ? incoming : null;
  });

  const recorded = await call("POST", `/sales/${sale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice, paymentHash },
  });
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
  assert.equal(recorded.body.sale.status, "Paid");
  assert.equal(recorded.body.sale.receiving, "app-held");
  const attempts = recorded.body.sale.attempts;
  assert.equal(attempts[attempts.length - 1].paymentHash, paymentHash);
  assert.equal(attempts[attempts.length - 1].invoiceStatus, "Paid");
  assert.equal(recorded.body.obligation.amountBaseUnits, OBLIGATION_AMOUNT);
  assert.equal(recorded.body.obligation.saleId, sale.id);
  shared.recordedInvoice = invoice;
  shared.recordedHash = paymentHash;
  shared.recordedSaleId = sale.id;

  const settled = await waitFor("obligation settlement", async () => {
    const detail = await call("GET", `/obligations/${recorded.body.obligation.id}`, { token: pair.supplier.token });
    return detail.body.state === "Settled" ? detail.body : null;
  });
  assert.ok(settled.settlementProof, "settlement carries the recipient-side proof");
  assert.equal(settled.settlementProof.amountBaseUnits, OBLIGATION_AMOUNT);
  const fee = BigInt(settled.settlementAttempts[0].feeBaseUnits);

  const channelAfter = (await client.listChannels()).find((c) => c.channelId === channel.channelId);
  assert.equal(channelAfter.localBalance - tenantLocalBefore, BigInt(SALE_AMOUNT), "retailer channel gains the sale amount exactly");
  await waitFor("supplier balance", async () => (await nodeRvdLocal(SUPPLIER_RPC)) - supplierBefore === BigInt(OBLIGATION_AMOUNT) ? true : null);
  const merchantDelta = (await nodeRvdLocal(MERCHANT_RPC)) - merchantBefore;
  assert.equal(merchantDelta + fee, -BigInt(OBLIGATION_AMOUNT), "merchant node funds the settlement leg plus its fee");

  const receipt = await call("GET", `/receipts/${sale.id}`, { token: pair.supplier.token });
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
  assert.deepEqual(validateReceipt(receipt.body), []);
  assert.equal(receipt.body.paymentHash, paymentHash);
  assert.equal(receipt.body.obligation.state, "Settled");

  const payment = await call("GET", `/payments/${paymentHash}`, { token: pair.supplier.token });
  assert.equal(payment.status, 200, JSON.stringify(payment.body));
  assert.equal(payment.body.live.invoiceStatus, "Paid", "the payment read uses the delivery record");
  assert.equal(payment.body.live.deliveryStatus, "succeeded");

  // Recording the same payment again returns the recorded state
  // and never creates a second obligation.
  const duplicate = await call("POST", `/sales/${sale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice, paymentHash },
  });
  assert.equal(duplicate.status, 200, JSON.stringify(duplicate.body));
  assert.equal(duplicate.body.obligation.id, recorded.body.obligation.id);
  const obligations = await call("GET", `/obligations?relationshipId=${pair.relationship.id}&limit=100`, {
    token: pair.retailer.token,
  });
  assert.equal(obligations.body.items.length, 1, "one obligation for the sale");

  const keyed = { "Idempotency-Key": "app-held-recording-1" };
  const firstKeyed = await call("POST", `/sales/${sale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice, paymentHash },
    headers: keyed,
  });
  const secondKeyed = await call("POST", `/sales/${sale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice, paymentHash },
    headers: keyed,
  });
  assert.equal(firstKeyed.status, 200);
  assert.deepEqual(secondKeyed.body, firstKeyed.body, "a keyed repeat returns the first response");

  const events = await call("GET", `/audit-events?saleId=${sale.id}&limit=100`, { token: pair.retailer.token });
  const paidEvent = events.body.items.find((event) => event.type === "sale.paid");
  assert.equal(paidEvent.data.receiving, "app-held");
  assert.equal(paidEvent.data.tenantId, tenant.tenantId);
  assert.equal(paidEvent.data.channelId, channel.channelId);

  // No SDK cleanup here: the fixture storage stays in place
  // for the refusal checks and for later runs.
});

test("recording while a delivery is still landing retries to the recorded state", { skip: ENV_SKIP }, async () => {
  const { pair, channel } = shared;
  const client = shared.client;
  await readyChannel(client);
  const sale = await createSale(pair);
  let invoice;
  for (let attempt = 0; attempt < 8 && !invoice; attempt++) {
    try {
      ({ invoice } = await client.createInvoice({ channelId: channel.channelId, amount: BigInt(SALE_AMOUNT) }));
    } catch (error) {
      if (attempt === 7) throw error;
      await new Promise((resolve) => setTimeout(resolve, 8000));
      await client.listPayments().catch(() => null);
      await readyChannel(client);
    }
  }
  assert.ok(invoice, "the tenant invoice is created");
  const { paymentHash } = client.parseInvoice(invoice);
  // Recording before any payment is sent must refuse as
  // retryable: this pins the pending-delivery branch
  // deterministically, whatever the node's delivery timing.
  const early = await call("POST", `/sales/${sale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice, paymentHash },
  });
  assert.equal(early.status, 409, JSON.stringify(early.body));
  assert.equal(early.body.error.details.reason, "payment_not_delivered");
  assert.equal(early.body.error.details.retryable, true, "an undelivered payment answers retryable");
  const paying = hubPays(invoice, () => client.listChannels());
  const seenReasons = ["payment_not_delivered"];
  let recorded = null;
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const attempt = await call("POST", `/sales/${sale.id}/app-held-payment`, {
      token: pair.retailer.token,
      body: { invoice, paymentHash },
    });
    if (attempt.status === 200) {
      recorded = attempt;
      break;
    }
    assert.equal(attempt.status, 409, JSON.stringify(attempt.body));
    assert.equal(attempt.body.error.details.retryable, true, "a landing payment answers retryable");
    seenReasons.push(attempt.body.error.details.reason);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.ok(recorded, "the recording lands once the delivery succeeds");
  assert.equal(recorded.body.sale.status, "Paid");
  assert.ok(seenReasons.length >= 1, "the pending-delivery branch was exercised");
  for (const reason of seenReasons) {
    assert.ok(["payment_not_delivered", "payment_pending"].includes(reason), `landing refusals stay retryable, saw ${reason}`);
  }
  const paid = await paying;
  assert.equal(paid.status, "Success", JSON.stringify(paid).slice(0, 200));
  await waitFor("tenant invoice Paid", async () => {
    const incoming = await client.getPayment({ paymentHash, direction: "incoming" }).catch(() => null);
    return incoming?.complete && incoming.status === "Paid" ? incoming : null;
  });
});

test("app-held recording refuses mismatches with machine-readable reasons", { skip: ENV_SKIP }, async () => {
  const { pair, lsp, tenant, client, channel } = shared;

  // The tenant client holds one open invoice at a time, so each
  // refusal invoice is paid and completed before the next one
  // is created. Paying clears the invoice without recording it
  // against any sale.
  const payTenantInvoice = async (invoice) => {
    const { paymentHash } = client.parseInvoice(invoice);
    const paid = await hubPays(invoice, () => client.listChannels());
    assert.equal(paid.status, "Success", JSON.stringify(paid).slice(0, 200));
    await waitFor("tenant invoice Paid", async () => {
      const incoming = await client.getPayment({ paymentHash, direction: "incoming" }).catch(() => null);
      return incoming?.complete && incoming.status === "Paid" ? incoming : null;
    });
  };

  const sale = await createSale(pair);
  const { invoice: shortInvoice } = await createInvoiceReady(client, channel.channelId, 400_000_000n);
  const amountMismatch = await call("POST", `/sales/${sale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice: shortInvoice },
  });
  assert.equal(amountMismatch.status, 400, JSON.stringify(amountMismatch.body));
  assert.equal(amountMismatch.body.error.details.reason, "amount_mismatch");
  await payTenantInvoice(shortInvoice);

  // The recorded happy-path payment cannot settle a second sale:
  // its hash is already recorded on another record.
  const reuseSale = await createSale(pair);
  const reused = await call("POST", `/sales/${reuseSale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice: shared.recordedInvoice, paymentHash: shared.recordedHash },
  });
  assert.equal(reused.status, 409, JSON.stringify(reused.body));
  assert.equal(reused.body.error.details.reason, "payment_hash_reused");

  const { invoice: unpaidInvoice } = await createInvoiceReady(client, channel.channelId, BigInt(SALE_AMOUNT));

  // A native-asset sale on an RVD relationship is refused at
  // creation: debt stays in RVD and no CKB rate is guessed.
  const nativeSale = await call("POST", "/sales", {
    token: pair.retailer.token,
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: SALE_AMOUNT,
      asset: { code: "CKB", decimals: 8 },
      paymentMethod: "fiber",
    },
  });
  assert.equal(nativeSale.status, 400, JSON.stringify(nativeSale.body));
  assert.equal(nativeSale.body.error.details.field, "asset");
  assert.equal(nativeSale.body.error.details.relationshipAsset, "RVD");
  const unpaid = await call("POST", `/sales/${sale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice: unpaidInvoice },
  });
  assert.equal(unpaid.status, 409, JSON.stringify(unpaid.body));
  assert.equal(unpaid.body.error.details.reason, "payment_not_delivered");
  assert.equal(unpaid.body.error.details.retryable, true);

  const unreadable = await call("POST", `/sales/${sale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice: "fibt1notarealinvoice" },
  });
  assert.equal(unreadable.status, 400, JSON.stringify(unreadable.body));
  assert.equal(unreadable.body.error.details.reason, "invoice_unreadable");

  const wrongHash = await call("POST", `/sales/${sale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice: unpaidInvoice, paymentHash: "0x" + "cd".repeat(32) },
  });
  assert.equal(wrongHash.status, 400);
  assert.equal(wrongHash.body.error.details.reason, "payment_hash_mismatch");

  const supplierAttempt = await call("POST", `/sales/${sale.id}/app-held-payment`, {
    token: pair.supplier.token,
    body: { invoice: unpaidInvoice },
  });
  assert.equal(supplierAttempt.status, 403);
  assert.equal(supplierAttempt.body.error.details.requiredRole, "retailer");

  const stillOpen = await call("GET", `/sales/${sale.id}`, { token: pair.retailer.token });
  assert.equal(stillOpen.body.status, "AwaitingPayment", "refusals never move the sale");

  // A second retailer bound to a different tenant cannot record
  // this tenant's invoice: the payee binding refuses it.
  const pair2 = await makePair();
  await pairAdvance(pair2, "10000000000");
  await lspSetupFor(pair2.retailer.token, new MemoryStorage());
  const sale2 = await createSale(pair2);
  const payeeMismatch = await call("POST", `/sales/${sale2.id}/app-held-payment`, {
    token: pair2.retailer.token,
    body: { invoice: unpaidInvoice },
  });
  assert.equal(payeeMismatch.status, 400, JSON.stringify(payeeMismatch.body));
  assert.equal(payeeMismatch.body.error.details.reason, "payee_mismatch");

  // A retailer with no tenant bound is refused before any node
  // read of the invoice contents.
  const pair3 = await makePair();
  await pairAdvance(pair3, "10000000000");
  const sale3 = await createSale(pair3);
  const unbound = await call("POST", `/sales/${sale3.id}/app-held-payment`, {
    token: pair3.retailer.token,
    body: { invoice: unpaidInvoice },
  });
  assert.equal(unbound.status, 409, JSON.stringify(unbound.body));
  assert.equal(unbound.body.error.details.reason, "tenant_not_bound");
  await payTenantInvoice(unpaidInvoice);

  // A sale paid on the backend invoice refuses a tenant invoice
  // recording: exactly one payment settles a sale.
  const backendSale = await createSale(pair);
  await hubPays(backendSale.invoice);
  await waitFor("backend sale Paid", async () => {
    const read = await call("GET", `/sales/${backendSale.id}`, { token: pair.retailer.token });
    return read.body.status === "Paid" ? read.body : null;
  });
  const { invoice: lateInvoice } = await createInvoiceReady(client, channel.channelId, BigInt(SALE_AMOUNT));
  const alreadyPaid = await call("POST", `/sales/${backendSale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice: lateInvoice },
  });
  assert.equal(alreadyPaid.status, 409, JSON.stringify(alreadyPaid.body));
  assert.equal(alreadyPaid.body.error.details.reason, "sale_already_paid");
  await payTenantInvoice(lateInvoice);

  const events = await call("GET", `/audit-events?saleId=${sale.id}&limit=100`, { token: pair.retailer.token });
  const refusals = events.body.items.filter((event) => event.type === "sale.app_held_payment_rejected");
  const reasons = refusals.map((event) => event.data.reason);
  assert.ok(reasons.includes("amount_mismatch"), "refusals land on the audit trail");
  assert.ok(reasons.includes("payment_not_delivered"));
  assert.ok(reasons.includes("invoice_unreadable"));
  for (const event of refusals) {
    assert.ok(!JSON.stringify(event.data).includes("fibt1"), "refusal records never carry the invoice string");
  }

  const boundRow = await waitFor("tenant binding row", async () => {
    const db = new DatabaseSync(join(scratchDir, "rovlo.db"), { readOnly: true });
    try {
      return db.prepare("SELECT tenant_id, invoice_pubkey FROM lsp_tenants WHERE merchant_id = ?").get(pair.retailer.merchant.id) ?? null;
    } finally {
      db.close();
    }
  }, 15000);
  assert.equal(boundRow.tenant_id, tenant.tenantId);
  assert.match(boundRow.invoice_pubkey, /^0[23][0-9a-f]{64}$/, "the binding stores the tenant invoice key");

  // The fixture tenant stays registered and stored for the
  // next run; nothing here cleans it up.
});

test("a payment that landed after the backend window closed restores the sale", { skip: ENV_SKIP }, async () => {
  const { pair, client, channel } = shared;
  const sale = await createSale(pair);
  // Close the backend invoice window the way the reconciler
  // does, then let the tenant payment land and record it.
  const db = new DatabaseSync(join(scratchDir, "rovlo.db"));
  try {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        db.prepare("UPDATE sales SET status = 'Expired', version = version + 1 WHERE id = ?").run(sale.id);
        break;
      } catch (error) {
        if (attempt === 19) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  } finally {
    db.close();
  }
  const expired = await waitFor("sale reads Expired", async () => {
    const read = await call("GET", `/sales/${sale.id}`, { token: pair.retailer.token });
    return read.body.status === "Expired" ? read : null;
  }, 15000);
  assert.equal(expired.body.status, "Expired");

  const { invoice } = await createInvoiceReady(client, channel.channelId, BigInt(SALE_AMOUNT));
  const { paymentHash } = client.parseInvoice(invoice);
  const paid = await hubPays(invoice, () => client.listChannels());
  assert.equal(paid.status, "Success", JSON.stringify(paid).slice(0, 200));
  await waitFor("tenant invoice Paid", async () => {
    const incoming = await client.getPayment({ paymentHash, direction: "incoming" }).catch(() => null);
    return incoming?.complete && incoming.status === "Paid" ? incoming : null;
  }, 300000);

  const recorded = await call("POST", `/sales/${sale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice, paymentHash },
  });
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
  assert.equal(recorded.body.sale.status, "Paid");
  assert.equal(recorded.body.obligation.amountBaseUnits, OBLIGATION_AMOUNT);
  const events = await call("GET", `/audit-events?saleId=${sale.id}&limit=100`, { token: pair.retailer.token });
  assert.ok(events.body.items.some((event) => event.type === "sale.restored"), "the restore lands on the audit trail");
});

test("app-held recording answers 503 when the server has no LSP configured", { skip: ENV_SKIP }, async () => {
  auxServer = await startBackend(AUX_PORT, "aux.db", {
    ROVLO_LSP_OPERATOR_TOKEN: "",
    ROVLO_LSP_NODE_CONFIG: "",
    ROVLO_TEST_ALLOW_DEGRADED: "1",
  });
  const pair = await makePair(AUX_BASE);
  await pairAdvance(pair, "10000000000", AUX_BASE);
  const sale = await createSale(pair, SALE_AMOUNT, AUX_BASE);
  const recorded = await call("POST", `/sales/${sale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice: "fibt1example" },
    base: AUX_BASE,
  });
  assert.equal(recorded.status, 503, JSON.stringify(recorded.body));
  assert.equal(recorded.body.error.message, "App-held channels are not available on this server.");
});

test("a recorded payment still answers after the relationship closes", { skip: ENV_SKIP }, async () => {
  const { pair } = shared;
  const listed = await call("GET", `/obligations?relationshipId=${pair.relationship.id}&limit=100`, { token: pair.retailer.token });
  assert.equal(listed.status, 200);
  const obligations = listed.body.items;
  for (const obligation of obligations) {
    if (obligation.state === "Due" || obligation.state === "Pending") {
      const retried = await call("POST", `/obligations/${obligation.id}/retry`, { token: pair.retailer.token, body: {} });
      assert.equal(retried.status, 200, JSON.stringify(retried.body));
    }
  }
  await waitFor("every obligation settled", async () => {
    const read = await call("GET", `/obligations?relationshipId=${pair.relationship.id}&limit=100`, { token: pair.retailer.token });
    return read.body.items.every((entry) => ["Settled", "Waived", "Adjusted", "Reversed"].includes(entry.state)) ? read : null;
  }, 180000);
  // The refusal checks leave unpaid sales open; cancel them so
  // the close guard sees a settled relationship.
  const sales = await call("GET", `/sales?relationshipId=${pair.relationship.id}&limit=100`, { token: pair.retailer.token });
  assert.equal(sales.status, 200);
  for (const openSale of sales.body.items) {
    if (openSale.status === "AwaitingPayment" || openSale.status === "Expired") {
      const cancelled = await call("POST", `/sales/${openSale.id}/cancel`, { token: pair.retailer.token, body: {} });
      assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    }
  }
  // A second recorded sale stays Paid for the plain replay
  // checks below. The first recorded sale meets the refund
  // refusal further down; its recorded payment stands, and
  // its replay must answer the same way after closing.
  const { client, channel } = shared;
  await readyChannel(client);
  const paidSale = await createSale(pair);
  const { invoice: paidInvoice } = await createInvoiceReady(client, channel.channelId, BigInt(SALE_AMOUNT));
  const { paymentHash: paidHash } = client.parseInvoice(paidInvoice);
  const paidPayment = await hubPays(paidInvoice, () => client.listChannels());
  assert.equal(paidPayment.status, "Success", JSON.stringify(paidPayment).slice(0, 200));
  await waitFor("second sale recipient-side Paid", async () => {
    const incoming = await client.getPayment({ paymentHash: paidHash, direction: "incoming" }).catch(() => null);
    return incoming?.complete && incoming.status === "Paid" ? incoming : null;
  });
  const paidRecorded = await call("POST", `/sales/${paidSale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice: paidInvoice, paymentHash: paidHash },
  });
  assert.equal(paidRecorded.status, 200, JSON.stringify(paidRecorded.body));
  await waitFor("second obligation Settled", async () => {
    const detail = await call("GET", `/obligations/${paidRecorded.body.obligation.id}`, { token: pair.supplier.token });
    return detail.body.state === "Settled" ? detail.body : null;
  }, 180000);

  // The first recorded sale was paid into the retailer's own
  // app-held channel, so the shop node refuses its refund: that
  // refund belongs on the channel that received the payment.
  // The sale stays Paid on record either way.
  const customerInvoice = await rpc(HUB_RPC, "new_invoice", [
    { amount: "0x1dcd6500", currency: "Fibt", description: "App held refund", expiry: "0xe10", udt_type_script: RVD_NODE_SCRIPT },
  ]);
  const refund = await call("POST", `/sales/${shared.recordedSaleId}/refund`, {
    token: pair.retailer.token,
    body: { invoice: customerInvoice.invoice_address },
  });
  assert.equal(refund.status, 409, JSON.stringify(refund.body));
  assert.match(refund.body.error.message, /paid into your own app-held channel/);
  const firstSale = await call("GET", `/sales/${shared.recordedSaleId}`, { token: pair.retailer.token });
  assert.equal(firstSale.body.status, "Paid", "the app-held sale stays Paid on record");

  const closed = await call("POST", `/relationships/${pair.relationship.id}/close`, { token: pair.supplier.token, body: {} });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const duplicate = await call("POST", `/sales/${paidSale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice: paidInvoice, paymentHash: paidHash },
  });
  assert.equal(duplicate.status, 200, JSON.stringify(duplicate.body));
  assert.equal(duplicate.body.sale.status, "Paid", "the recorded state answers after closing");
  const bareDuplicate = await call("POST", `/sales/${paidSale.id}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice: paidInvoice },
  });
  assert.equal(bareDuplicate.status, 200, JSON.stringify(bareDuplicate.body));
  assert.equal(bareDuplicate.body.sale.status, "Paid", "a replay naming only the invoice still answers after closing");
  const refundedReplay = await call("POST", `/sales/${shared.recordedSaleId}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice: shared.recordedInvoice, paymentHash: shared.recordedHash },
  });
  assert.equal(refundedReplay.status, 200, JSON.stringify(refundedReplay.body));
  assert.equal(refundedReplay.body.sale.status, "Paid", "the first sale's recorded payment still answers after closing");
  assert.equal(refundedReplay.body.obligation.saleId, shared.recordedSaleId);
  const bareRefundedReplay = await call("POST", `/sales/${shared.recordedSaleId}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice: shared.recordedInvoice },
  });
  assert.equal(bareRefundedReplay.status, 200, JSON.stringify(bareRefundedReplay.body));
  assert.equal(bareRefundedReplay.body.sale.status, "Paid", "a replay naming only the invoice still answers after closing");
  const mismatched = await call("POST", `/sales/${shared.recordedSaleId}/app-held-payment`, {
    token: pair.retailer.token,
    body: { invoice: shared.recordedInvoice, paymentHash: paidHash },
  });
  assert.equal(mismatched.status, 409, JSON.stringify(mismatched.body));
  const events = await call("GET", `/audit-events?saleId=${shared.recordedSaleId}&limit=100`, { token: pair.retailer.token });
  const closedAt = events.body.items.find((event) => event.type === "relationship.closed");
  assert.ok(!closedAt, "the sale audit read carries no relationship close event");
});
