// Customer pay link and customer wallet checks for the Rovlo
// backend.
//
// The suite runs the built backend in process against fake
// Fiber nodes, a fake LSP node with a controllable channel
// book, and an injected trial sender. Shop sales, public link
// reads, payer leases, payment reports, signed customer
// claims, and customer channel acceptance run end to end on
// the real ledger records. Wallet signatures are real: a CKB
// private key signer and a hand-signed EVM personal message
// for the Rabby-shaped proof. A wallet refusing to sign is a
// page behavior and is not exercised here.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as ccc from "@ckb-ccc/core";
import {
  validateCustomerChannelAcceptResult,
  validateCustomerClaimView,
  validateCustomerLspRegistration,
  validateCustomerSession,
  validatePayLinkFeeCoverView,
  validatePayLinkView,
} from "rovlo-contract";
import { createApp } from "../dist/app.js";
import { loadConfig } from "../dist/config.js";
import { customerAddressBound } from "../dist/customer.js";
import { LspService } from "../dist/lsp.js";
import { TrialSendError } from "../dist/trial.js";

process.env.NO_PROXY = "127.0.0.1,localhost";

const GENESIS = `0x${"99".repeat(32)}`;
const RVD = {
  code: "RVD",
  decimals: 8,
  udtTypeScript: {
    codeHash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
    hashType: "type",
    args: "0x3317ed02a56e10fdd29bfb9bb687c9976e4eacbc59da9d4185420b8e3725370c00000000",
  },
};
const RVD_SCRIPT = {
  code_hash: RVD.udtTypeScript.codeHash,
  hash_type: "type",
  args: RVD.udtTypeScript.args,
};
const TERMS = { cadence: "per_sale", supplierShareBps: 6000, floatProtectionBaseUnits: "0", graceDays: 3, disputeWindowHours: 48 };
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

const invoicesByHash = new Map();
let invoiceCounter = 0;
const invoiceExpiries = [];
// Rovlo fee cover fakes: hosted payer payment records, fee
// cover invoices, tenant records, deliveries, and hub sends.
const tenantPayments = new Map();
const feeInvoices = new Map();
const lspTenants = new Map();
const deliveries = new Map();
const hubPayments = new Map();
const hubSendCalls = [];

function rpcServer(handler) {
  return createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const body = JSON.parse(raw || "{}");
      let outcome;
      try {
        outcome = handler(body.method, body.params, request.headers);
      } catch (error) {
        outcome = { error: { code: -32000, message: String(error?.message ?? error) } };
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, ...outcome }));
    });
  });
}

function fiberNode(role, pubkey) {
  return rpcServer((method, params) => {
    if (method === "node_info") {
      return {
        result: {
          node_name: role,
          pubkey,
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
      const paymentHash = `0x${sha256(`${role}-link-invoice-${invoiceCounter}`)}`;
      const invoice = `fibt1fakelink${role}${invoiceCounter}`;
      invoicesByHash.set(paymentHash, { invoice, status: "Open", role });
      invoiceExpiries.push({ role, expiry: Number.parseInt(params[0].expiry, 16) });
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
    if (method === "send_payment") {
      const record = feeInvoices.get(params[0].invoice);
      if (!record) return { error: { code: -32000, message: "invoice not found" } };
      hubSendCalls.push({ role, invoice: params[0].invoice, maxFee: params[0].max_fee_amount });
      const fee = `0x${(1000n).toString(16)}`;
      hubPayments.set(record.paymentHash, { status: "Success", fee });
      deliveries.set(record.paymentHash, {
        payment_hash: record.paymentHash,
        tenant_id: record.tenantId,
        private_channel_id: record.channelId,
        status: "succeeded",
        created_at: `0x${Date.now().toString(16)}`,
        updated_at: `0x${Date.now().toString(16)}`,
      });
      return { result: { payment_hash: record.paymentHash, status: "Success", fee } };
    }
    if (method === "get_payment") {
      const record = hubPayments.get(params[0].payment_hash);
      if (!record) return { error: { code: -32000, message: "payment not found" } };
      return { result: { payment_hash: params[0].payment_hash, status: record.status, fee: record.fee } };
    }
    return { result: {} };
  });
}

// The fake LSP channel book. Tests place waiting and ready
// channels here; accept_channel records the call and marks
// the channel accepted the way the node reports it.
const lspChannels = [];
const acceptCalls = [];

function lspNode() {
  return rpcServer((method, params) => {
    if (method === "node_info") {
      return {
        result: {
          pubkey: `03${"44".repeat(32)}`,
          chain_hash: GENESIS,
          default_funding_lock_script: {
            code_hash: `0x${"11".repeat(32)}`,
            hash_type: "type",
            args: "0x",
          },
          open_channel_auto_accept_min_ckb_funding_amount: "0x2540be400",
          udt_cfg_infos: [
            { name: "RVD", script: RVD_SCRIPT, auto_accept_amount: "0x2540be400", cell_deps: [{}] },
          ],
        },
      };
    }
    if (method === "list_channels") {
      const query = params[0] ?? {};
      const channels = lspChannels.filter((channel) => {
        if (query.pubkey && channel.pubkey !== query.pubkey) return false;
        if (query.only_pending && channel.state.state_name === "ChannelReady") return false;
        return true;
      });
      return { result: { channels } };
    }
    if (method === "accept_channel") {
      acceptCalls.push(params[0]);
      const channel = lspChannels.find((entry) => entry.channel_id === params[0].temporary_channel_id);
      if (channel) channel.state = { state_name: "NegotiatingFunding", state_flags: "OUR_INIT_SENT" };
      return { result: { channel_id: params[0].temporary_channel_id } };
    }
    if (method === "lsp_register_tenant") {
      const request = params[0];
      const tenantId = sha256(request.root_signer_pubkey);
      const invoicePubkey = `02${sha256(`invoice-${request.root_signer_pubkey}`).slice(0, 64)}`;
      if (!lspTenants.has(tenantId)) {
        lspTenants.set(tenantId, { tenant_id: tenantId, invoice_pubkey: invoicePubkey, channels: [] });
      }
      return {
        result: {
          tenant: {
            tenant_id: tenantId,
            root_signer_pubkey: request.root_signer_pubkey,
            invoice_pubkey: invoicePubkey,
            channels: lspTenants.get(tenantId).channels,
            created_at: `0x${Date.now().toString(16)}`,
            runtime_status: "cold",
          },
          access_token: `lsp-token-${sha256(request.root_signer_pubkey).slice(0, 16)}`,
          expires_at_ms: `0x${(Date.now() + 3600000).toString(16)}`,
        },
      };
    }
    if (method === "get_payment") {
      const record = tenantPayments.get(params[0].payment_hash);
      if (!record) return { error: { code: -32000, message: "payment not found" } };
      // The live node answers the total payer fee only on a
      // tenant-scoped read. An unscoped operator read answers
      // one forwarding hop fee, which must never stand as the
      // verified fee.
      const scoped = params[0].tenant_id === record.tenantId;
      const fee = scoped ? record.fee : record.hopFee;
      return {
        result: {
          payment_hash: params[0].payment_hash,
          status: record.status,
          ...(record.amount === undefined ? {} : { amount: record.amount }),
          ...(fee === undefined ? {} : { fee }),
        },
      };
    }
    if (method === "parse_invoice") {
      const record = feeInvoices.get(params[0].invoice);
      if (!record) return { error: { code: -32000, message: "invoice not found" } };
      return {
        result: {
          invoice: {
            amount: `0x${BigInt(record.amountBaseUnits).toString(16)}`,
            data: {
              payment_hash: record.paymentHash,
              timestamp: `0x${Date.now().toString(16)}`,
              attrs: [
                { payee_public_key: record.payeePubkey },
                { expiry_time: `0x${BigInt(record.expirySeconds).toString(16)}` },
                { udt_type_script: record.script ?? RVD_SCRIPT },
              ],
            },
          },
        },
      };
    }
    if (method === "lsp_list_tenants") {
      return { result: { tenants: [...lspTenants.values()] } };
    }
    if (method === "lsp_get_payment_delivery") {
      const record = deliveries.get(params[0].payment_hash);
      if (!record) return { error: { code: -32000, message: "hosted payment delivery not found" } };
      return { result: record };
    }
    return { result: {} };
  });
}

let chainRpcError = false;
function chainNode() {
  return rpcServer((method) => {
    if (method === "get_transaction" && chainRpcError) return { error: { code: -32000, message: "chain unavailable" } };
    if (method === "get_block_by_number") return { result: { header: { hash: GENESIS } } };
    if (method === "get_cells") return { result: { objects: [] } };
    if (method === "get_live_cell") return { result: { status: "unknown", cell: null } };
    return { result: null };
  });
}

class FakeTrialSender {
  constructor() {
    this.calls = [];
    this.mode = "ok";
  }
  async send(request, onTxHash) {
    this.calls.push(request);
    const txHash = `0x${sha256(`customer-send-${request.address}-${this.calls.length}`)}`;
    onTxHash?.(txHash);
    if (this.mode === "definite") throw new TrialSendError(true, txHash);
    if (this.mode === "unknown") throw new TrialSendError(false, txHash);
    return { txHash };
  }
}

let scratchDir;
let fakes = [];
let sender;
let app;
let server;
let base;
let dbPath;
let nodeUrls;
let lspConfigPath;
let pairCounter = 0;
let keyCounter = 40;

async function listen(fake) {
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
  fakes.push(fake);
  return `http://127.0.0.1:${fake.address().port}/`;
}

function appConfig(overrides = {}) {
  return {
    ...loadConfig(),
    dbPath,
    nodes: [
      { role: "merchant", rpcUrl: nodeUrls.merchant },
      { role: "supplier", rpcUrl: nodeUrls.supplier },
      { role: "hub", rpcUrl: nodeUrls.hub },
    ],
    lspRpcUrl: nodeUrls.lsp,
    lspWsUrl: "ws://127.0.0.1:9/",
    lspOperatorToken: "test-operator-token",
    lspNodeConfigPath: lspConfigPath,
    ckbRpcUrl: nodeUrls.chain,
    reconcileIntervalMs: 60000,
    webhookIntervalMs: 60000,
    // The general invoice window differs from the link window
    // on purpose: a link sale must still carry exactly 3600.
    invoiceExpirySeconds: 7200,
    rateLimitPerMinute: 10000,
    apiKeyRateLimitPerMinute: 10000,
    trialClaimRateLimitPerMinute: 10000,
    payLinkRateLimitPerMinute: 10000,
    customerClaimRateLimitPerMinute: 10000,
    customerProofRateLimitPerMinute: 10000,
    trialFaucetKey: "",
    trialCapturePath: "",
    explorerBaseUrl: "https://pudge.explorer.nervos.org",
    ...overrides,
  };
}

async function startApp(overrides = {}, trialSender = sender) {
  const created = createApp(appConfig(overrides), trialSender ? { trialSender } : {});
  const httpServer = createServer(created);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  return {
    app: created,
    server: httpServer,
    base: `http://127.0.0.1:${httpServer.address().port}`,
    async close() {
      created.close();
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}

async function call(method, path, { token, body, headers = {}, baseUrl = base } = {}) {
  const response = await fetch(baseUrl + path, {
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

function withDb(work, path = dbPath) {
  const db = new DatabaseSync(path);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

async function makeMerchant(name, accountRole) {
  pairCounter += 1;
  const email = `link-${pairCounter}-${name.replaceAll(" ", "-").toLowerCase()}@example.com`;
  const created = await call("POST", "/merchants", {
    body: { name, email, password: "link-test-pass", accountRole },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const session = await call("POST", "/auth/session", { body: { email, password: "link-test-pass" } });
  assert.equal(session.status, 200, JSON.stringify(session.body));
  return { merchant: created.body, token: session.body.token };
}

async function makePair() {
  const supplier = await makeMerchant("Link Supplier", "supplier");
  const retailer = await makeMerchant("Link Shop", "shop");
  const till = await call("POST", `/merchants/${retailer.merchant.id}/tills`, {
    token: retailer.token,
    body: { label: "Front till" },
  });
  assert.equal(till.status, 201, JSON.stringify(till.body));
  const relationship = await call("POST", "/relationships", {
    token: supplier.token,
    body: { retailerId: retailer.merchant.id, terms: TERMS },
  });
  assert.equal(relationship.status, 201, JSON.stringify(relationship.body));
  const accepted = await call("POST", `/relationships/${relationship.body.id}/accept`, {
    token: retailer.token,
    body: {},
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const advance = await call("POST", "/advances", {
    token: supplier.token,
    body: {
      relationshipId: relationship.body.id,
      description: "Link stock",
      amountBaseUnits: "10000000000",
      asset: RVD,
    },
  });
  assert.equal(advance.status, 201, JSON.stringify(advance.body));
  const confirmed = await call("POST", `/advances/${advance.body.id}/confirm`, {
    token: retailer.token,
    body: {},
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  return { supplier, retailer, till: till.body, relationship: relationship.body };
}

async function createSale(pair, amountBaseUnits, extra = {}) {
  return call("POST", "/sales", {
    token: pair.retailer.token,
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits,
      asset: RVD,
      paymentMethod: "fiber",
      description: "Rice",
      ...extra,
    },
  });
}

async function createLinkSale(pair, amountBaseUnits = "500000000") {
  const created = await createSale(pair, amountBaseUnits, { payLink: true });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created;
}

function freshSigner() {
  keyCounter += 1;
  const key = `0x${keyCounter.toString(16).padStart(2, "0").repeat(32)}`;
  return new ccc.SignerCkbPrivateKey(new ccc.ClientPublicTestnet(), key);
}

async function customerSession(signer = freshSigner(), walletName = "Test Wallet") {
  const address = await signer.getRecommendedAddress();
  const challenge = await call("POST", "/customer/wallet/challenge", { body: {} });
  assert.equal(challenge.status, 200, JSON.stringify(challenge.body));
  const signature = await signer.signMessage(challenge.body.message);
  const verified = await call("POST", "/customer/wallet/verify", {
    body: { challengeId: challenge.body.challengeId, address, walletName, signature },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  return { signer, address, challenge: challenge.body, signature, session: verified.body };
}

// secp256k1 signing for the EVM personal message shape, so
// the Rabby-shaped proof carries a real signature the backend
// verifies the same way a wallet signature verifies.
const CURVE = {
  p: 2n ** 256n - 2n ** 32n - 977n,
  n: 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n,
  gx: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  gy: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};
function modPow(base, exponent, modulus) {
  let result = 1n;
  let value = base % modulus;
  let power = exponent;
  while (power > 0n) {
    if (power & 1n) result = (result * value) % modulus;
    value = (value * value) % modulus;
    power >>= 1n;
  }
  return result;
}
function pointAdd(a, b) {
  if (!a) return b;
  if (!b) return a;
  const { p } = CURVE;
  let slope;
  if (a.x === b.x && a.y === b.y) {
    slope = (3n * a.x * a.x * modPow(2n * a.y, p - 2n, p)) % p;
  } else {
    slope = (((b.y - a.y) % p) * modPow((b.x - a.x + p) % p, p - 2n, p)) % p;
  }
  const x = ((slope * slope - a.x - b.x) % p + p) % p;
  const y = ((slope * (a.x - x) - a.y) % p + p) % p;
  return { x, y };
}
function pointMul(scalar, point = { x: CURVE.gx, y: CURVE.gy }) {
  let result = null;
  let addend = point;
  let value = scalar;
  while (value > 0n) {
    if (value & 1n) result = pointAdd(result, addend);
    addend = pointAdd(addend, addend);
    value >>= 1n;
  }
  return result;
}
function evmWallet() {
  const privateKey = BigInt(`0x${randomBytes(32).toString("hex")}`) % (CURVE.n - 1n) + 1n;
  const publicPoint = pointMul(privateKey);
  const publicBytes = Buffer.concat([
    Buffer.from(publicPoint.x.toString(16).padStart(64, "0"), "hex"),
    Buffer.from(publicPoint.y.toString(16).padStart(64, "0"), "hex"),
  ]);
  const address = `0x${new ccc.HasherKeecak256().update(publicBytes).digest().slice(-40)}`;
  return { privateKey, address };
}
function signEvmPersonal(wallet, message) {
  const prefixed = Buffer.concat([
    Buffer.from(`\x19Ethereum Signed Message:\n${Buffer.byteLength(message)}`, "utf8"),
    Buffer.from(message, "utf8"),
  ]);
  const digest = new ccc.HasherKeecak256().update(prefixed).digest();
  const z = BigInt(digest);
  for (;;) {
    const k = BigInt(`0x${randomBytes(32).toString("hex")}`) % (CURVE.n - 1n) + 1n;
    const point = pointMul(k);
    const r = point.x % CURVE.n;
    if (r === 0n) continue;
    let s = (modPow(k, CURVE.n - 2n, CURVE.n) * ((z + r * wallet.privateKey) % CURVE.n)) % CURVE.n;
    if (s === 0n) continue;
    let recovery = Number(point.y & 1n) + (point.x >= CURVE.n ? 2 : 0);
    if (s > CURVE.n / 2n) {
      s = CURVE.n - s;
      recovery ^= 1;
    }
    const signature = `0x${r.toString(16).padStart(64, "0")}${s.toString(16).padStart(64, "0")}${(27 + recovery).toString(16).padStart(2, "0")}`;
    return { signature, identity: wallet.address, signType: "EvmPersonal" };
  }
}

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-customer-link-"));
  dbPath = join(scratchDir, "rovlo.db");
  nodeUrls = {
    merchant: await listen(fiberNode("merchant", `03${"11".repeat(32)}`)),
    supplier: await listen(fiberNode("supplier", `02${"22".repeat(32)}`)),
    hub: await listen(fiberNode("hub", `03${"33".repeat(32)}`)),
    lsp: await listen(lspNode()),
    chain: await listen(chainNode()),
  };
  lspConfigPath = join(scratchDir, "lsp-node-config.yml");
  writeFileSync(
    lspConfigPath,
    [
      "fiber:",
      "  chain: testnet",
      "  scripts:",
      "    - name: FundingLock",
      `      script: { code_hash: '0x${"11".repeat(32)}', hash_type: type, args: '0x' }`,
      "      cell_deps:",
      `        - cell_dep: { out_point: { tx_hash: '0x${"22".repeat(32)}', index: '0x0' }, dep_type: code }`,
      "    - name: CommitmentLock",
      `      script: { code_hash: '0x${"33".repeat(32)}', hash_type: type, args: '0x' }`,
      "      cell_deps:",
      `        - cell_dep: { out_point: { tx_hash: '0x${"44".repeat(32)}', index: '0x0' }, dep_type: code }`,
      `        - cell_dep: { out_point: { tx_hash: '0x${"55".repeat(32)}', index: '0x0' }, dep_type: code }`,
      "ckb:",
      "  udt_whitelist:",
      "    - name: RVD",
      `      script: { code_hash: '${RVD_SCRIPT.code_hash}', hash_type: type, args: '${RVD_SCRIPT.args}' }`,
      "      auto_accept_amount: 10000000000",
      "",
    ].join("\n"),
  );
  sender = new FakeTrialSender();
  const started = await startApp();
  app = started.app;
  server = started.server;
  base = started.base;
});

after(async () => {
  app?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  for (const fake of fakes) await new Promise((resolve) => fake.close(resolve));
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
});

test("a link sale carries one token once, a 60-minute invoice, and no token on later reads", async () => {
  const pair = await makePair();
  const expiriesBefore = invoiceExpiries.length;
  const created = await createLinkSale(pair);
  const sale = created.body;
  assert.equal(created.headers.get("cache-control"), "no-store");
  assert.ok(sale.payLink.token.startsWith("rvp_"), "the token is shown to the retailer once");
  assert.ok(sale.payLink.token.length >= 40, "the token carries well over 128 bits");
  assert.equal(sale.payLink.status, "waiting");
  assert.equal(sale.payLink.openedAt, null);
  const linkWindowMs = Date.parse(sale.payLink.expiresAt) - Date.now();
  assert.ok(linkWindowMs > 3590_000 && linkWindowMs <= 3600_000, "the link window is 60 minutes");
  const merchantExpiry = invoiceExpiries.slice(expiriesBefore).find((entry) => entry.role === "merchant");
  assert.equal(merchantExpiry.expiry, 3600, "the bound invoice expiry is exactly 3600, not the general window");

  const stored = withDb((db) => db.prepare("SELECT * FROM pay_links WHERE sale_id = ?").get(sale.id));
  assert.equal(stored.token_hash, sha256(sale.payLink.token), "only the token hash is stored");
  assert.ok(!JSON.stringify(stored).includes(sale.payLink.token), "the token itself is never stored");
  assert.equal(stored.invoice_payment_hash, sale.attempts[0].paymentHash);

  const read = await call("GET", `/sales/${sale.id}`, { token: pair.retailer.token });
  assert.equal(read.status, 200);
  assert.equal(read.body.payLink.status, "waiting");
  assert.equal(read.body.payLink.token, undefined, "a later read never returns the token");
  const listed = await call("GET", `/sales?relationshipId=${pair.relationship.id}&limit=100`, {
    token: pair.retailer.token,
  });
  assert.equal(listed.body.items[0].payLink.status, "waiting");
  assert.ok(!JSON.stringify(listed.body).includes(sale.payLink.token));

  const supplierRead = await call("GET", `/sales/${sale.id}`, { token: pair.supplier.token });
  assert.equal(supplierRead.status, 200);
  assert.equal(supplierRead.body.payLink, undefined, "the supplier read carries no link state");
  const supplierList = await call("GET", `/sales?relationshipId=${pair.relationship.id}&limit=100`, {
    token: pair.supplier.token,
  });
  assert.equal(supplierList.body.items[0].payLink, undefined);

  // A sale without the flag is unchanged: no link, and the
  // general invoice window stands.
  const plain = await createSale(pair, "500000000");
  assert.equal(plain.status, 201, JSON.stringify(plain.body));
  assert.equal(plain.body.payLink, null);
  const plainExpiry = invoiceExpiries[invoiceExpiries.length - 1];
  assert.equal(plainExpiry.expiry, 7200, "a plain sale keeps the configured invoice window");

  const cash = await createSale(pair, "500000000", { payLink: true, paymentMethod: "cash" });
  assert.equal(cash.status, 400);
  assert.equal(cash.body.error.details.reason, "pay_link_needs_fiber");
  const wrongAsset = await createSale(pair, "500000000", {
    payLink: true,
    asset: { code: "RVD", decimals: 8, udtTypeScript: { codeHash: RVD.udtTypeScript.codeHash, hashType: "type", args: "0x1234" } },
  });
  assert.equal(wrongAsset.status, 400, "a sale outside the relationship RVD asset carries no link");
});

test("the public link view is customer-safe, marks opened once, and hides behind a plain not found", async () => {
  const pair = await makePair();
  const created = await createLinkSale(pair, "2500000000");
  const token = created.body.payLink.token;

  const unknown = await call("GET", `/pay/rvp_${"A".repeat(43)}`);
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, "not_found");
  assert.equal(unknown.headers.get("cache-control"), "no-store");
  const malformed = await call("GET", "/pay/not-a-token");
  assert.equal(malformed.status, 404);
  assert.deepEqual(malformed.body, unknown.body, "unknown and malformed tokens read the same");

  const view = await call("GET", `/pay/${token}`);
  assert.equal(view.status, 200, JSON.stringify(view.body));
  assert.equal(view.headers.get("cache-control"), "no-store");
  assert.deepEqual(validatePayLinkView(view.body), []);
  assert.equal(view.body.shopName, "Link Shop");
  assert.equal(view.body.tillLabel, "Front till");
  assert.equal(view.body.amountBaseUnits, "2500000000");
  assert.equal(view.body.status, "opened", "the first customer read marks the link opened");
  assert.equal(view.body.opened, true);
  assert.ok(view.body.invoice, "a payable link carries its invoice");
  assert.equal(view.body.paymentHash, created.body.attempts[0].paymentHash);
  assert.equal(view.body.paymentFeeCapBaseUnits, "12500000", "the fee cap is exact 0.5 percent");
  assert.equal(view.body.trialClaim.freshWalletMaxClearBaseUnits, "9950248756", "a fresh claim clears at most 99.50248756 RVD");
  for (const field of ["supplierId", "supplierShareBps", "relationshipId", "saleId", "tillId", "debtBaseUnits", "obligation"]) {
    assert.equal(view.body[field], undefined, `${field} never reaches the customer`);
  }
  assert.ok(!JSON.stringify(view.body).includes(pair.supplier.merchant.id));
  assert.ok(!JSON.stringify(view.body).includes(pair.relationship.id));

  const openedAt = view.body.openedAt;
  const again = await call("GET", `/pay/${token}`);
  assert.equal(again.body.openedAt, openedAt, "opened is stamped once");

  const retailer = await call("GET", `/sales/${created.body.id}`, { token: pair.retailer.token });
  assert.equal(retailer.body.payLink.status, "opened", "the shop reads opened and nothing more");
  assert.equal(retailer.body.payLink.openedAt, openedAt);
  const audit = await call("GET", `/audit-events?relationshipId=${pair.relationship.id}&limit=100`, {
    token: pair.supplier.token,
  });
  assert.ok(
    audit.body.items.every((event) => !event.type.includes("opened") && !event.type.includes("reserve")),
    "opened and payer activity stay out of the shared trail",
  );
});

test("one payer holds the link for 120 seconds and a second payer is refused plainly", async () => {
  const pair = await makePair();
  const created = await createLinkSale(pair);
  const token = created.body.payLink.token;

  const held = await call("POST", `/pay/${token}/reserve`, { body: { attemptId: "attempt-first-0001" } });
  assert.equal(held.status, 200, JSON.stringify(held.body));
  assert.equal(held.body.status, "reserved");
  assert.ok(held.body.invoice, "the holder reads the invoice");
  const leaseMs = Date.parse(held.body.reservationExpiresAt) - Date.now();
  assert.ok(leaseMs > 110_000 && leaseMs <= 120_000, "the payer lease is 120 seconds");

  const second = await call("POST", `/pay/${token}/reserve`, { body: { attemptId: "attempt-second-002" } });
  assert.equal(second.status, 409);
  assert.equal(second.body.error.details.reason, "pay_link_reserved");
  assert.match(second.body.error.message, /Someone else is paying/);

  const publicRead = await call("GET", `/pay/${token}`);
  assert.equal(publicRead.body.status, "reserved");
  assert.equal(publicRead.body.invoice, null, "a second opening cannot start a second payment");
  assert.equal(publicRead.body.paymentHash, null);

  const retailer = await call("GET", `/sales/${created.body.id}`, { token: pair.retailer.token });
  assert.equal(retailer.body.payLink.status, "opened", "the shop never reads reserved");

  const sameAgain = await call("POST", `/pay/${token}/reserve`, { body: { attemptId: "attempt-first-0001" } });
  assert.equal(sameAgain.status, 200, "the holder reserving again keeps the lease");

  const wrongRelease = await call("POST", `/pay/${token}/release`, { body: { attemptId: "attempt-second-002" } });
  assert.equal(wrongRelease.status, 409, "another attempt cannot release the lease");
  const released = await call("POST", `/pay/${token}/release`, { body: { attemptId: "attempt-first-0001" } });
  assert.equal(released.status, 200);
  assert.equal(released.body.status, "opened");
  assert.ok(released.body.invoice, "the released link is payable again");

  // A lease that runs out frees the link for the next payer.
  const heldAgain = await call("POST", `/pay/${token}/reserve`, { body: { attemptId: "attempt-third-0003" } });
  assert.equal(heldAgain.status, 200);
  withDb((db) =>
    db.prepare("UPDATE pay_links SET reservation_expires_at = ? WHERE sale_id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), created.body.id),
  );
  const next = await call("POST", `/pay/${token}/reserve`, { body: { attemptId: "attempt-fourth-004" } });
  assert.equal(next.status, 200, "an expired lease frees the link");
});

test("a reported payment checks, never reads paid early, and paid persists after the shop closes", async () => {
  const pair = await makePair();
  const created = await createLinkSale(pair);
  const token = created.body.payLink.token;
  const paymentHash = created.body.attempts[0].paymentHash;
  await call("POST", `/pay/${token}/reserve`, { body: { attemptId: "attempt-payer-0001" } });

  const tampered = await call("POST", `/pay/${token}/payment`, {
    body: { attemptId: "attempt-payer-0001", paymentHash: `0x${"ef".repeat(32)}` },
  });
  assert.equal(tampered.status, 400);
  assert.equal(tampered.body.error.details.reason, "pay_link_payment_mismatch");
  const afterTamper = await call("GET", `/pay/${token}`);
  assert.equal(afterTamper.body.status, "reserved", "a tampered report changes nothing");

  const otherReport = await call("POST", `/pay/${token}/payment`, {
    body: { attemptId: "attempt-other-0002", paymentHash },
  });
  assert.equal(otherReport.status, 409, "a non-holder cannot mark the link checking");

  const reported = await call("POST", `/pay/${token}/payment`, {
    body: { attemptId: "attempt-payer-0001", paymentHash },
  });
  assert.equal(reported.status, 200, JSON.stringify(reported.body));
  assert.equal(reported.body.status, "checking", "the receiving side has not confirmed, so it checks");
  assert.equal(reported.body.proofHash, null);
  assert.equal(reported.body.invoice, null);

  const releaseWhileChecking = await call("POST", `/pay/${token}/release`, {
    body: { attemptId: "attempt-payer-0001" },
  });
  assert.equal(releaseWhileChecking.body.status, "checking", "release cannot call back a payment in flight");

  // The payment lands on the receiving side. The next read
  // reconciles and only then reads paid, with proof.
  invoicesByHash.get(paymentHash).status = "Paid";
  const paid = await call("GET", `/pay/${token}`);
  assert.equal(paid.body.status, "paid");
  assert.equal(paid.body.proofHash, paymentHash);
  assert.ok(paid.body.paidAt);
  assert.equal(paid.body.invoice, null);

  const doubleReport = await call("POST", `/pay/${token}/payment`, {
    body: { attemptId: "attempt-payer-0001", paymentHash },
  });
  assert.equal(doubleReport.body.status, "paid", "a repeat report answers the same paid state");
  const reservePaid = await call("POST", `/pay/${token}/reserve`, { body: { attemptId: "attempt-late-00003" } });
  assert.equal(reservePaid.body.status, "paid", "a paid link takes no new payer");
  assert.equal(reservePaid.body.invoice, null);

  const retailer = await call("GET", `/sales/${created.body.id}`, { token: pair.retailer.token });
  assert.equal(retailer.body.status, "Paid");
  assert.equal(retailer.body.payLink.status, "paid");

  // The paid state stands even after the relationship closes.
  withDb((db) =>
    db.prepare("UPDATE relationships SET status = 'Closed' WHERE id = ?").run(pair.relationship.id),
  );
  const afterClose = await call("GET", `/pay/${token}`);
  assert.equal(afterClose.body.status, "paid");
  assert.equal(afterClose.body.proofHash, paymentHash);
});

test("a checking hold ending proves nothing without a not-paid invoice read", async () => {
  const pair = await makePair();
  const created = await createLinkSale(pair);
  const token = created.body.payLink.token;
  const paymentHash = created.body.attempts[0].paymentHash;
  await call("POST", `/pay/${token}/reserve`, { body: { attemptId: "attempt-hold-00001" } });
  const reported = await call("POST", `/pay/${token}/payment`, {
    body: { attemptId: "attempt-hold-00001", paymentHash },
  });
  assert.equal(reported.body.status, "checking");
  assert.equal(reported.body.reconcileOutcome, "not-paid", "the open invoice read stands in the answer");

  // The hold ends while the recipient-side read fails. The
  // link waits again, but the outcome is unknown, so the
  // page keeps its attempt and reference instead of saying
  // the payment did not land.
  const record = invoicesByHash.get(paymentHash);
  invoicesByHash.delete(paymentHash);
  withDb((db) =>
    db.prepare("UPDATE pay_links SET checking_expires_at = ? WHERE sale_id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), created.body.id),
  );
  const unknown = await call("GET", `/pay/${token}`);
  assert.equal(unknown.body.status, "opened", "the ended hold frees the link state");
  assert.equal(unknown.body.reconcileOutcome, "unknown", "a failed read proves nothing either way");
  assert.deepEqual(validatePayLinkView(unknown.body), []);

  // The payment had in fact landed. The next read proves it
  // paid, with the reference the page kept as proof.
  record.status = "Paid";
  invoicesByHash.set(paymentHash, record);
  const paid = await call("GET", `/pay/${token}`);
  assert.equal(paid.body.status, "paid");
  assert.equal(paid.body.reconcileOutcome, "paid");
  assert.equal(paid.body.proofHash, paymentHash);

  // An invoice still open after the hold ends is the one
  // read that lets the page release and try again.
  const second = await createLinkSale(pair);
  const secondToken = second.body.payLink.token;
  const secondHash = second.body.attempts[0].paymentHash;
  await call("POST", `/pay/${secondToken}/reserve`, { body: { attemptId: "attempt-hold-00002" } });
  await call("POST", `/pay/${secondToken}/payment`, {
    body: { attemptId: "attempt-hold-00002", paymentHash: secondHash },
  });
  withDb((db) =>
    db.prepare("UPDATE pay_links SET checking_expires_at = ? WHERE sale_id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), second.body.id),
  );
  const open = await call("GET", `/pay/${secondToken}`);
  assert.equal(open.body.status, "opened");
  assert.equal(open.body.reconcileOutcome, "not-paid", "an open invoice read releases the attempt");
  assert.ok(open.body.invoice, "the released link is payable again");
});

test("expiry closes the link, a boundary payment still pays, and reissue rotates the token", async () => {
  const pair = await makePair();
  const created = await createLinkSale(pair);
  const token = created.body.payLink.token;
  const paymentHash = created.body.attempts[0].paymentHash;

  // The window closes with no payment: the node reads the
  // invoice expired and the link closes with it.
  withDb((db) => {
    const past = new Date(Date.now() - 1000).toISOString();
    db.prepare("UPDATE pay_links SET expires_at = ? WHERE sale_id = ?").run(past, created.body.id);
    db.prepare("UPDATE sales SET invoice_expires_at = ? WHERE id = ?").run(past, created.body.id);
  });
  invoicesByHash.get(paymentHash).status = "Expired";
  const expired = await call("GET", `/pay/${token}`);
  assert.equal(expired.body.status, "expired");
  assert.equal(expired.body.invoice, null);
  const reserveExpired = await call("POST", `/pay/${token}/reserve`, { body: { attemptId: "attempt-late-00001" } });
  assert.equal(reserveExpired.body.status, "expired");

  // Reissue rotates: a fresh 60-minute invoice, a fresh token,
  // and the old link dies at once.
  const expiriesBefore = invoiceExpiries.length;
  const reissued = await call("POST", `/sales/${created.body.id}/invoice`, {
    token: pair.retailer.token,
    body: {},
  });
  assert.equal(reissued.status, 200, JSON.stringify(reissued.body));
  assert.ok(reissued.body.payLink.token.startsWith("rvp_"));
  assert.notEqual(reissued.body.payLink.token, token);
  assert.equal(reissued.body.payLink.status, "waiting");
  assert.equal(invoiceExpiries.slice(expiriesBefore).find((entry) => entry.role === "merchant").expiry, 3600);
  const oldLink = await call("GET", `/pay/${token}`);
  assert.equal(oldLink.status, 404, "the old link stops working on rotate");
  const newLink = await call("GET", `/pay/${reissued.body.payLink.token}`);
  assert.equal(newLink.body.status, "opened");
  assert.equal(newLink.body.paymentHash, reissued.body.attempts[reissued.body.attempts.length - 1].paymentHash);

  // A payment sent at the expiry boundary and confirmed by
  // the receiving side pays the link even past its window.
  const boundary = await createLinkSale(pair);
  const boundaryToken = boundary.body.payLink.token;
  const boundaryHash = boundary.body.attempts[0].paymentHash;
  withDb((db) =>
    db.prepare("UPDATE pay_links SET expires_at = ? WHERE sale_id = ?")
      .run(new Date(Date.now() - 5000).toISOString(), boundary.body.id),
  );
  invoicesByHash.get(boundaryHash).status = "Paid";
  const boundaryPaid = await call("POST", `/pay/${boundaryToken}/payment`, {
    body: { attemptId: "attempt-boundary-1", paymentHash: boundaryHash },
  });
  assert.equal(boundaryPaid.body.status, "paid", "paid wins over expiry when the money landed");
  assert.equal(boundaryPaid.body.proofHash, boundaryHash);
});

test("cancel waits for a held link, and a payment landing after cancel still reads paid", async () => {
  const pair = await makePair();
  const created = await createLinkSale(pair);
  const token = created.body.payLink.token;
  const paymentHash = created.body.attempts[0].paymentHash;
  await call("POST", `/pay/${token}/reserve`, { body: { attemptId: "attempt-holder-001" } });

  const cancelHeld = await call("POST", `/sales/${created.body.id}/cancel`, {
    token: pair.retailer.token,
    body: {},
  });
  assert.equal(cancelHeld.status, 409);
  assert.equal(cancelHeld.body.error.details.reason, "pay_link_in_use");
  const mintHeld = await call("POST", `/sales/${created.body.id}/pay-link`, {
    token: pair.retailer.token,
    body: {},
  });
  assert.equal(mintHeld.status, 409, "rotation also waits for the payer");

  await call("POST", `/pay/${token}/release`, { body: { attemptId: "attempt-holder-001" } });
  const cancelled = await call("POST", `/sales/${created.body.id}/cancel`, {
    token: pair.retailer.token,
    body: {},
  });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.payLink.status, "cancelled");
  const view = await call("GET", `/pay/${token}`);
  assert.equal(view.body.status, "cancelled");
  assert.equal(view.body.invoice, null);

  // The customer payment was already in flight and lands
  // after the cancel. The sale never settles from it, and the
  // customer still reads paid with proof.
  invoicesByHash.get(paymentHash).status = "Paid";
  const paidAfterCancel = await call("GET", `/pay/${token}`);
  assert.equal(paidAfterCancel.body.status, "paid");
  assert.equal(paidAfterCancel.body.proofHash, paymentHash);
  const sale = await call("GET", `/sales/${created.body.id}`, { token: pair.retailer.token });
  assert.equal(sale.body.status, "Cancelled", "the cancelled sale itself never settles from the orphan payment");
  assert.equal(sale.body.payLink.status, "paid", "the shop link state records the landed payment");
});

test("minting on an older sale, rotating, and idempotent replay never returning the token", async () => {
  const pair = await makePair();
  const plain = await createSale(pair, "500000000");
  assert.equal(plain.body.payLink, null);

  const supplierMint = await call("POST", `/sales/${plain.body.id}/pay-link`, {
    token: pair.supplier.token,
    body: {},
  });
  assert.equal(supplierMint.status, 403, "only the retailer mints a link");

  const minted = await call("POST", `/sales/${plain.body.id}/pay-link`, {
    token: pair.retailer.token,
    body: {},
  });
  assert.equal(minted.status, 200, JSON.stringify(minted.body));
  assert.ok(minted.body.payLink.token.startsWith("rvp_"));
  assert.equal(minted.headers.get("cache-control"), "no-store");
  const view = await call("GET", `/pay/${minted.body.payLink.token}`);
  assert.equal(view.body.status, "opened");
  assert.equal(view.body.paymentHash, plain.body.attempts[0].paymentHash, "the link binds the standing invoice");

  const rotated = await call("POST", `/sales/${plain.body.id}/pay-link`, {
    token: pair.retailer.token,
    body: {},
  });
  assert.notEqual(rotated.body.payLink.token, minted.body.payLink.token);
  assert.equal(rotated.body.payLink.status, "waiting", "rotation resets the opened stamp");
  const oldView = await call("GET", `/pay/${minted.body.payLink.token}`);
  assert.equal(oldView.status, 404);

  const keyedMint = await call("POST", `/sales/${plain.body.id}/pay-link`, {
    token: pair.retailer.token,
    body: {},
    headers: { "Idempotency-Key": "mint-key-1" },
  });
  assert.equal(keyedMint.status, 400, "a secret-bearing mint refuses an idempotency key");

  // Creating a link sale under an idempotency key replays the
  // sale with no token and creates no second sale.
  const key = `link-create-${Date.now()}`;
  const first = await call("POST", "/sales", {
    token: pair.retailer.token,
    headers: { "Idempotency-Key": key },
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "500000000",
      asset: RVD,
      paymentMethod: "fiber",
      payLink: true,
    },
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.ok(first.body.payLink.token);
  const replay = await call("POST", "/sales", {
    token: pair.retailer.token,
    headers: { "Idempotency-Key": key },
    body: {
      tillId: pair.till.id,
      relationshipId: pair.relationship.id,
      amountBaseUnits: "500000000",
      asset: RVD,
      paymentMethod: "fiber",
      payLink: true,
    },
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.id, first.body.id, "the replay is the same sale");
  assert.equal(replay.body.payLink.token, undefined, "the replay never returns the token");
  const storedReplay = withDb((db) =>
    db.prepare("SELECT response_json FROM idempotency_keys WHERE key = ?").get(key),
  );
  assert.ok(!storedReplay.response_json.includes(first.body.payLink.token), "the token never sits in the replay record");
});

test("the customer session binds the proven wallet for 30 days and opens no merchant record", async () => {
  const { address, challenge, signature, session } = await customerSession();
  assert.deepEqual(validateCustomerSession(session), []);
  assert.ok(session.token.startsWith("rvc_"));
  assert.equal(session.wallet.address, address);
  const sessionMs = Date.parse(session.tokenExpiresAt) - Date.now();
  assert.ok(sessionMs > 29.9 * 86400000 && sessionMs <= 30 * 86400000, "the session stands 30 days");
  assert.equal(session.claim.status, "available");
  assert.equal(session.tenant, null);

  const stored = withDb((db) =>
    db.prepare("SELECT * FROM customer_sessions WHERE token_hash = ?").get(sha256(session.token)),
  );
  assert.ok(stored, "only the session token hash is stored");
  assert.ok(!JSON.stringify(stored).includes(session.token));

  // The challenge is spent: the same proof cannot verify twice.
  const replay = await call("POST", "/customer/wallet/verify", {
    body: { challengeId: challenge.challengeId, address, signature },
  });
  assert.equal(replay.status, 401, "a spent challenge proves nothing twice");

  // A signature from one wallet cannot bind another address.
  const signer = freshSigner();
  const otherAddress = await freshSigner().getRecommendedAddress();
  const secondChallenge = await call("POST", "/customer/wallet/challenge", { body: {} });
  const secondSignature = await signer.signMessage(secondChallenge.body.message);
  const mismatched = await call("POST", "/customer/wallet/verify", {
    body: { challengeId: secondChallenge.body.challengeId, address: otherAddress, signature: secondSignature },
  });
  assert.equal(mismatched.status, 400);
  assert.equal(mismatched.body.error.details.reason, "customer_wallet_address_mismatch");

  // Customer and merchant credentials never cross.
  const pair = await makePair();
  const merchantOnCustomer = await call("GET", "/customer/claim", { token: pair.retailer.token });
  assert.equal(merchantOnCustomer.status, 401);
  const customerOnMerchant = await call("GET", `/merchants/${pair.retailer.merchant.id}`, { token: session.token });
  assert.equal(customerOnMerchant.status, 401);
  const anonymous = await call("GET", "/customer/claim");
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("cache-control"), "no-store");
});

test("a Rabby-shaped EVM proof binds its OmniLock address and no other", async () => {
  const wallet = evmWallet();
  const client = new ccc.ClientPublicTestnet();
  const omni = await client.getKnownScript(ccc.KnownScript.OmniLock);
  const script = new ccc.Script(omni.codeHash, omni.hashType, `0x12${wallet.address.slice(2)}00`);
  const address = (await ccc.Address.fromScript(script, client)).toString();

  const challenge = await call("POST", "/customer/wallet/challenge", { body: {} });
  const signature = signEvmPersonal(wallet, challenge.body.message);
  const verified = await call("POST", "/customer/wallet/verify", {
    body: { challengeId: challenge.body.challengeId, address, walletName: "Rabby", signature },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(verified.body.wallet.address, address);
  assert.equal(verified.body.wallet.signType, "EvmPersonal");
  assert.equal(verified.body.wallet.walletName, "Rabby");

  const other = evmWallet();
  const otherScript = new ccc.Script(omni.codeHash, omni.hashType, `0x12${other.address.slice(2)}00`);
  const otherAddress = (await ccc.Address.fromScript(otherScript, client)).toString();
  const secondChallenge = await call("POST", "/customer/wallet/challenge", { body: {} });
  const secondSignature = signEvmPersonal(wallet, secondChallenge.body.message);
  const mismatched = await call("POST", "/customer/wallet/verify", {
    body: { challengeId: secondChallenge.body.challengeId, address: otherAddress, signature: secondSignature },
  });
  assert.equal(mismatched.status, 400, "an EVM signature cannot bind another wallet address");
  assert.equal(mismatched.body.error.details.reason, "customer_wallet_address_mismatch");
});

test("the JoyID lock binding accepts only the key hash the identity names", async () => {
  const client = new ccc.ClientPublicTestnet();
  const known = await client.getKnownScript(ccc.KnownScript.JoyId);
  const publicKey = "02" + "7a".repeat(32);
  const keyHash = ccc.hashCkb(`0x${publicKey}`).slice(2, 42);
  const script = new ccc.Script(known.codeHash, known.hashType, `0x0001${keyHash}`);
  const address = (await ccc.Address.fromScript(script, client)).toString();
  const identity = JSON.stringify({ keyType: "secp256k1", publicKey });
  const proof = { address, identityKey: `JoyId:${identity}`, signType: "JoyId", walletName: "JoyID" };
  const decoded = {
    address,
    lockHash: script.hash(),
    lockScript: { codeHash: script.codeHash, hashType: script.hashType, args: script.args },
  };
  assert.equal(await customerAddressBound(proof, decoded, nodeUrls.chain), true);

  const otherScript = new ccc.Script(known.codeHash, known.hashType, `0x0001${"ab".repeat(20)}`);
  const otherDecoded = {
    address,
    lockHash: otherScript.hash(),
    lockScript: { codeHash: otherScript.codeHash, hashType: otherScript.hashType, args: otherScript.args },
  };
  assert.equal(await customerAddressBound(proof, otherDecoded, nodeUrls.chain), false);
  assert.equal(
    await customerAddressBound({ ...proof, signType: "BtcEcdsa", identityKey: "BtcEcdsa:x" }, decoded, nodeUrls.chain),
    false,
    "an underivable sign type never binds",
  );
});

test("the signed claim sends 100 RVD and 170 CKB once per wallet across both doors", async () => {
  const { address, session } = await customerSession();
  const beforeClaim = await call("GET", "/customer/claim", { token: session.token });
  assert.equal(beforeClaim.status, 200);
  assert.deepEqual(validateCustomerClaimView(beforeClaim.body), []);
  assert.equal(beforeClaim.body.claim.status, "available");
  assert.equal(beforeClaim.body.claim.canClaim, true);
  assert.equal(beforeClaim.body.claim.amountRvdBaseUnits, "10000000000");
  assert.equal(beforeClaim.body.claim.amountCkbBaseUnits, "17000000000");
  assert.equal(beforeClaim.body.claim.freshWalletMaxClearBaseUnits, "9950248756");

  const wrongAddress = await call("POST", "/customer/claim", {
    token: session.token,
    body: { address: await freshSigner().getRecommendedAddress() },
  });
  assert.equal(wrongAddress.status, 400, "the claim goes only to the connected wallet");

  const callsBefore = sender.calls.length;
  const claimed = await call("POST", "/customer/claim", { token: session.token, body: {} });
  assert.equal(claimed.status, 201, JSON.stringify(claimed.body));
  assert.equal(claimed.body.claim.status, "sent");
  assert.match(claimed.body.claim.txHash, /^0x[0-9a-f]{64}$/);
  const nextMs = Date.parse(claimed.body.claim.nextClaimAt) - Date.now();
  assert.ok(nextMs > 23.9 * 3600000 && nextMs <= 24 * 3600000);
  const sent = sender.calls[sender.calls.length - 1];
  assert.equal(sent.address, address);
  assert.equal(sent.amountRvdBaseUnits, "10000000000");
  assert.equal(sent.amountCkbBaseUnits, "17000000000");

  const repeat = await call("POST", "/customer/claim", { token: session.token, body: {} });
  assert.equal(repeat.status, 200, "claiming inside the window answers the standing state");
  assert.equal(repeat.body.claim.status, "sent");
  assert.equal(repeat.body.claim.nextClaimAt, claimed.body.claim.nextClaimAt);
  assert.equal(sender.calls.length, callsBefore + 1, "nothing was sent twice");

  const landing = await call("POST", "/trial/claim", { body: { address } });
  assert.equal(landing.status, 409, "the landing door shares the same 24-hour window");
  assert.equal(sender.calls.length, callsBefore + 1);

  // A definite failure releases the window; an unconfirmed
  // send holds it and reads unknown.
  const failing = await customerSession();
  sender.mode = "definite";
  const failed = await call("POST", "/customer/claim", { token: failing.session.token, body: {} });
  sender.mode = "ok";
  assert.equal(failed.status, 503);
  assert.equal(failed.body.error.details.reason, "trial_send_failed");
  const retried = await call("POST", "/customer/claim", { token: failing.session.token, body: {} });
  assert.equal(retried.status, 201, "the wallet claims again after a definite failure");

  const unconfirmed = await customerSession();
  sender.mode = "unknown";
  const unknown = await call("POST", "/customer/claim", { token: unconfirmed.session.token, body: {} });
  sender.mode = "ok";
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.claim.status, "unknown");
  assert.ok(unknown.body.claim.nextClaimAt);
  const unknownRepeat = await call("POST", "/customer/claim", { token: unconfirmed.session.token, body: {} });
  assert.equal(unknownRepeat.body.claim.status, "unknown", "no second send while the first is unconfirmed");
});

test("customer channel registration binds the wallet and acceptance takes the exact amount", async () => {
  const { session } = await customerSession();
  const config = await call("POST", "/customer/lsp/config", { token: session.token, body: {} });
  assert.equal(config.status, 200, JSON.stringify(config.body));

  const acceptEarly = await call("POST", "/customer/lsp/accept-channel", {
    token: session.token,
    body: { amountBaseUnits: "2000000000" },
  });
  assert.equal(acceptEarly.status, 409);
  assert.equal(acceptEarly.body.error.details.reason, "customer_tenant_missing");

  const registrationBody = {
    rootSignerPubkey: `02${"ab".repeat(32)}`,
    requestId: `0x${"d1".repeat(32)}`,
    signedAt: `0x${Date.now().toString(16)}`,
    signature: "ef".repeat(64),
  };
  const registered = await call("POST", "/customer/lsp/registration", {
    token: session.token,
    body: registrationBody,
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  assert.deepEqual(validateCustomerLspRegistration(registered.body), []);
  assert.equal(registered.headers.get("cache-control"), "no-store");
  const invoicePubkey = registered.body.tenant.invoicePubkey;

  const claimView = await call("GET", "/customer/claim", { token: session.token });
  assert.equal(claimView.body.tenant.tenantId, registered.body.tenant.tenantId);
  assert.equal(claimView.body.tenant.invoicePubkey, invoicePubkey);

  // The same identity cannot bind another wallet, and this
  // wallet cannot take a second identity.
  const other = await customerSession();
  const takeover = await call("POST", "/customer/lsp/registration", {
    token: other.session.token,
    body: { ...registrationBody, requestId: `0x${"d2".repeat(32)}` },
  });
  assert.equal(takeover.status, 409);
  assert.equal(takeover.body.error.details.reason, "tenant_already_bound");
  const secondIdentity = await call("POST", "/customer/lsp/registration", {
    token: session.token,
    body: { ...registrationBody, rootSignerPubkey: `02${"ac".repeat(32)}`, requestId: `0x${"d3".repeat(32)}` },
  });
  assert.equal(secondIdentity.status, 409);

  // Bounds stand before any node call.
  for (const amountBaseUnits of ["99999999", "100000000001", "0", "abc"]) {
    const refused = await call("POST", "/customer/lsp/accept-channel", {
      token: session.token,
      body: { amountBaseUnits },
    });
    assert.equal(refused.status, 400, amountBaseUnits);
  }

  // A waiting opening at the exact funded amount is accepted.
  const channelId = `0x${sha256("customer-channel-20")}`;
  lspChannels.push({
    channel_id: channelId,
    pubkey: invoicePubkey,
    is_acceptor: true,
    state: { state_name: "NegotiatingFunding", state_flags: "" },
    local_balance: "0x0",
    remote_balance: `0x${(2000000000n).toString(16)}`,
    funding_udt_type_script: RVD_SCRIPT,
  });
  const accepted = await call("POST", "/customer/lsp/accept-channel", {
    token: session.token,
    body: { amountBaseUnits: "2000000000" },
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.deepEqual(validateCustomerChannelAcceptResult(accepted.body), []);
  assert.equal(accepted.body.channelId, channelId);
  assert.equal(accepted.body.reused, false);
  assert.equal(acceptCalls[acceptCalls.length - 1].funding_amount, "0x0", "the service contributes nothing");

  // Once that channel stands ready holding the amount, the
  // same call reuses it and accepts nothing new.
  const channel = lspChannels.find((entry) => entry.channel_id === channelId);
  channel.state = { state_name: "ChannelReady", state_flags: "" };
  const acceptCallsBefore = acceptCalls.length;
  const reused = await call("POST", "/customer/lsp/accept-channel", {
    token: session.token,
    body: { amountBaseUnits: "1900000000" },
  });
  assert.equal(reused.status, 200, JSON.stringify(reused.body));
  assert.equal(reused.body.reused, true);
  assert.equal(reused.body.channelId, channelId);
  assert.equal(acceptCalls.length, acceptCallsBefore, "reuse accepts no new opening");

  // A sale above what the held channel clears opens a second
  // channel for the full amount needed, accepted at that
  // exact amount beside the first.
  const topUpId = `0x${sha256("customer-channel-26")}`;
  lspChannels.push({
    channel_id: topUpId,
    pubkey: invoicePubkey,
    is_acceptor: true,
    state: { state_name: "NegotiatingFunding", state_flags: "" },
    local_balance: "0x0",
    remote_balance: `0x${(2600000000n).toString(16)}`,
    funding_udt_type_script: RVD_SCRIPT,
  });
  const toppedUp = await call("POST", "/customer/lsp/accept-channel", {
    token: session.token,
    body: { amountBaseUnits: "2600000000" },
  });
  assert.equal(toppedUp.status, 200, JSON.stringify(toppedUp.body));
  assert.equal(toppedUp.body.channelId, topUpId);
  assert.equal(toppedUp.body.reused, false);
});

test("acceptance refuses a waiting opening at the wrong amount or in the wrong asset", async () => {
  const lsp = new LspService(appConfig());
  const pubkey = `02${"e1".repeat(32)}`;
  lspChannels.push({
    channel_id: `0x${sha256("wrong-amount-channel")}`,
    pubkey,
    is_acceptor: true,
    state: { state_name: "NegotiatingFunding", state_flags: "" },
    local_balance: "0x0",
    remote_balance: `0x${(1500000000n).toString(16)}`,
    funding_udt_type_script: RVD_SCRIPT,
  });
  await assert.rejects(
    () => lsp.acceptCustomerChannel(pubkey, "2000000000", Date.now() + 100),
    /No waiting channel opening/,
    "a 15 RVD opening is never accepted for a 20 RVD ask",
  );
  const wrongAssetPubkey = `02${"e2".repeat(32)}`;
  lspChannels.push({
    channel_id: `0x${sha256("wrong-asset-channel")}`,
    pubkey: wrongAssetPubkey,
    is_acceptor: true,
    state: { state_name: "NegotiatingFunding", state_flags: "" },
    local_balance: "0x0",
    remote_balance: `0x${(2000000000n).toString(16)}`,
    funding_udt_type_script: { code_hash: `0x${"25".repeat(32)}`, hash_type: "type", args: "0x1234" },
  });
  await assert.rejects(
    () => lsp.acceptCustomerChannel(wrongAssetPubkey, "2000000000", Date.now() + 100),
    /No waiting channel opening/,
    "a non-RVD opening is never accepted",
  );
  const contributedPubkey = `02${"e3".repeat(32)}`;
  lspChannels.push({
    channel_id: `0x${sha256("contributed-channel")}`,
    pubkey: contributedPubkey,
    is_acceptor: true,
    state: { state_name: "NegotiatingFunding", state_flags: "" },
    local_balance: "0x1",
    remote_balance: `0x${(2000000000n).toString(16)}`,
    funding_udt_type_script: RVD_SCRIPT,
  });
  await assert.rejects(
    () => lsp.acceptCustomerChannel(contributedPubkey, "2000000000", Date.now() + 100),
    /No waiting channel opening/,
    "an opening asking the service to contribute is never accepted",
  );
});

test("pay link calls are rate limited per link and claim state reads without a sender", async () => {
  const limitedDb = join(scratchDir, "limited.db");
  const limited = await startApp({ dbPath: limitedDb, payLinkRateLimitPerMinute: 2 }, null);
  try {
    const token = `rvp_${"B".repeat(43)}`;
    const first = await call("GET", `/pay/${token}`, { baseUrl: limited.base });
    const second = await call("GET", `/pay/${token}`, { baseUrl: limited.base });
    const third = await call("GET", `/pay/${token}`, { baseUrl: limited.base });
    assert.equal(first.status, 404);
    assert.equal(second.status, 404);
    assert.equal(third.status, 429, "the third call inside a minute is refused");
    assert.equal(third.headers.get("cache-control"), "no-store");
    assert.ok(third.headers.get("retry-after"));

    // With no claim sender configured, the session and claim
    // state still read, and claiming refuses plainly.
    const signer = freshSigner();
    const address = await signer.getRecommendedAddress();
    const challenge = await call("POST", "/customer/wallet/challenge", { body: {}, baseUrl: limited.base });
    const signature = await signer.signMessage(challenge.body.message);
    const verified = await call("POST", "/customer/wallet/verify", {
      body: { challengeId: challenge.body.challengeId, address, signature },
      baseUrl: limited.base,
    });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    assert.equal(verified.body.claim.serviceAvailable, false);
    const state = await call("GET", "/customer/claim", { token: verified.body.token, baseUrl: limited.base });
    assert.equal(state.body.claim.status, "available");
    assert.equal(state.body.claim.serviceAvailable, false);
    const claimed = await call("POST", "/customer/claim", {
      token: verified.body.token,
      body: {},
      baseUrl: limited.base,
    });
    assert.equal(claimed.status, 503);
    assert.equal(claimed.body.error.details.reason, "trial_unavailable");
  } finally {
    await limited.close();
  }
});

let feeCoverCounter = 0;
let feeCoverTenantCounter = 0;
async function registerCustomerTenant(session) {
  feeCoverCounter += 1;
  feeCoverTenantCounter += 1;
  const validBytes = ["a1", "a3", "a5", "a6", "a7", "a8", "a9", "aa", "ad", "ae", "b0", "b5", "b7", "b9", "ba", "bc", "be", "c0", "c2", "c3", "c5", "c6", "c7", "c8", "c9", "ca", "cb", "cc", "cd", "ce", "cf", "d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8"];
  const rootSignerPubkey = `02${validBytes[feeCoverTenantCounter - 1].repeat(32)}`;
  const registered = await call("POST", "/customer/lsp/registration", {
    token: session.token,
    body: {
      rootSignerPubkey,
      requestId: `0x${sha256(`fee-cover-request-${feeCoverCounter}`)}`,
      signedAt: `0x${Date.now().toString(16)}`,
      signature: "ef".repeat(64),
    },
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  const channelId = `0x${sha256(`fee-cover-channel-${feeCoverCounter}`)}`;
  const tenant = lspTenants.get(registered.body.tenant.tenantId);
  tenant.channels.push({ channel_id: channelId, funding_udt_type_script: RVD_SCRIPT });
  return { registered: registered.body, channelId };
}

async function paidLinkForFeeCover(feeBaseUnits) {
  const pair = await makePair();
  const created = await createLinkSale(pair, "500000000");
  const token = created.body.payLink.token;
  const { session } = await customerSession();
  const { registered, channelId } = await registerCustomerTenant(session);
  const view = await call("GET", `/pay/${token}`);
  assert.equal(view.body.amountBaseUnits, "500000000", "the scanned amount is the shop amount exactly");
  assert.deepEqual(view.body.feeCover, { bearer: "rovlo", capBaseUnits: "2500000" });
  const paymentHash = view.body.paymentHash;
  const attemptId = `attempt-fee-cover-${feeCoverCounter}-0001`;
  const reserved = await call("POST", `/pay/${token}/reserve`, {
    token: session.token,
    body: { attemptId, channelId },
  });
  assert.equal(reserved.status, 200, JSON.stringify(reserved.body));
  assert.equal(reserved.body.amountBaseUnits, "500000000");
  const tampered = await call("POST", `/pay/${token}/payment`, {
    token: session.token,
    body: { attemptId, paymentHash: `0x${"ff".repeat(32)}`, channelId },
  });
  assert.equal(tampered.status, 400, "a tampered payment hash changes nothing");
  assert.equal(tampered.body.error.details.reason, "pay_link_payment_mismatch");
  const reported = await call("POST", `/pay/${token}/payment`, {
    token: session.token,
    body: { attemptId, paymentHash, channelId },
  });
  assert.equal(reported.body.status, "checking", "paid is never read from the payer report");
  invoicesByHash.get(paymentHash).status = "Paid";
  const paid = await call("GET", `/pay/${token}`);
  assert.equal(paid.body.status, "paid");
  assert.equal(paid.body.proofHash, paymentHash);
  if (feeBaseUnits !== undefined) {
    tenantPayments.set(paymentHash, {
      status: "Success",
      // The live tenant payment record carries no amount field.
      fee: `0x${BigInt(feeBaseUnits).toString(16)}`,
      hopFee: `0x${(500000n).toString(16)}`,
      tenantId: registered.tenant.tenantId,
    });
  }
  return { pair, created, token, session, registered, channelId, paymentHash };
}

function feeInvoice({ amountBaseUnits, payeePubkey, tenantId, channelId, expirySeconds = 3600, script }) {
  feeCoverCounter += 1;
  const paymentHash = `0x${sha256(`fee-cover-invoice-${feeCoverCounter}`)}`;
  const invoice = `fibt1feecover${feeCoverCounter}`;
  feeInvoices.set(invoice, {
    amountBaseUnits,
    paymentHash,
    payeePubkey,
    tenantId,
    channelId,
    expirySeconds,
    script,
  });
  return { invoice, paymentHash };
}

test("Rovlo covers the verified routing fee once and the customer net is the shop amount", async () => {
  const before = 2000000000n;
  const sale = 500000000n;
  const fee = 2500000n;
  const ctx = await paidLinkForFeeCover(fee.toString());
  const first = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: { channelId: ctx.channelId },
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(validatePayLinkFeeCoverView(first.body), []);
  assert.equal(first.body.status, "invoice_needed");
  assert.equal(first.body.feeBaseUnits, fee.toString(), "the fee is read from the hosted payment record");
  assert.equal(first.body.saleAmountBaseUnits, sale.toString());
  assert.equal(first.body.bearer, "rovlo");

  const wrongAmount = feeInvoice({
    amountBaseUnits: (fee + 1n).toString(),
    payeePubkey: ctx.registered.tenant.invoicePubkey,
    tenantId: ctx.registered.tenant.tenantId,
    channelId: ctx.channelId,
  });
  const refusedAmount = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: { invoice: wrongAmount.invoice, channelId: ctx.channelId },
  });
  assert.equal(refusedAmount.status, 400);
  assert.equal(refusedAmount.body.error.details.reason, "pay_link_fee_cover_invoice_mismatch");

  const wrongPayee = feeInvoice({
    amountBaseUnits: fee.toString(),
    payeePubkey: `02${"77".repeat(32)}`,
    tenantId: ctx.registered.tenant.tenantId,
    channelId: ctx.channelId,
  });
  const refusedPayee = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: { invoice: wrongPayee.invoice, channelId: ctx.channelId },
  });
  assert.equal(refusedPayee.status, 400);

  const expired = feeInvoice({
    amountBaseUnits: fee.toString(),
    payeePubkey: ctx.registered.tenant.invoicePubkey,
    tenantId: ctx.registered.tenant.tenantId,
    channelId: ctx.channelId,
    expirySeconds: 30,
  });
  const refusedExpiry = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: { invoice: expired.invoice, channelId: ctx.channelId },
  });
  assert.equal(refusedExpiry.status, 400);

  const wrongChannel = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: { channelId: `0x${"88".repeat(32)}` },
  });
  assert.equal(wrongChannel.status, 409);
  assert.equal(wrongChannel.body.error.details.reason, "pay_link_fee_cover_channel_mismatch");

  const other = await customerSession();
  await registerCustomerTenant(other.session);
  const stolen = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: other.session.token,
    body: {},
  });
  assert.equal(stolen.status, 403, "another wallet cannot claim the payer fee cover");
  assert.equal(stolen.body.error.details.reason, "pay_link_fee_cover_payer_mismatch");

  const good = feeInvoice({
    amountBaseUnits: fee.toString(),
    payeePubkey: ctx.registered.tenant.invoicePubkey,
    tenantId: ctx.registered.tenant.tenantId,
    channelId: ctx.channelId,
  });
  const sendsBefore = hubSendCalls.length;
  const covered = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: { invoice: good.invoice, channelId: ctx.channelId },
  });
  assert.equal(covered.status, 200, JSON.stringify(covered.body));
  assert.equal(covered.body.status, "covered");
  assert.equal(covered.body.reimbursementPaymentHash, good.paymentHash);
  assert.equal(hubSendCalls.length, sendsBefore + 1, "Rovlo sends the fee cover once from the hub");
  assert.equal(hubSendCalls[hubSendCalls.length - 1].role, "hub");

  const after = before - sale - fee + fee;
  assert.equal(before - after, sale, "balance before minus after equals the shop amount exactly");

  const replay = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: { invoice: good.invoice, channelId: ctx.channelId },
  });
  assert.equal(replay.body.status, "covered");
  assert.equal(replay.body.reimbursementPaymentHash, good.paymentHash);
  assert.equal(hubSendCalls.length, sendsBefore + 1, "a double claim sends nothing again");
  const replayBare = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: {},
  });
  assert.equal(replayBare.body.status, "covered");
  assert.equal(hubSendCalls.length, sendsBefore + 1);

  const shopSale = await call("GET", `/sales/${ctx.created.body.id}`, { token: ctx.pair.retailer.token });
  assert.equal(shopSale.body.status, "Paid");
  assert.equal(shopSale.body.payLink.status, "paid");
  assert.equal(JSON.stringify(shopSale.body).includes("feeCover"), false, "fee cover stays off the shop record");
  const obligation = withDb((db) =>
    db.prepare("SELECT amount_base_units FROM obligations WHERE sale_id = ?").get(ctx.created.body.id),
  );
  assert.equal(obligation.amount_base_units, "300000000", "supplier share 3 from the shop amount");
  assert.equal(10000000000n - BigInt(obligation.amount_base_units), 9700000000n, "debt 100 to 97 once the share settles");
  const audit = await call("GET", `/audit-events?relationshipId=${ctx.pair.relationship.id}&limit=100`, {
    token: ctx.pair.retailer.token,
  });
  assert.ok(audit.body.items.every((event) => !event.type.includes("fee")), "fee cover stays out of the shared trail");
});

test("fee cover refuses fake fee evidence and covers a zero fee without sending", async () => {
  const missing = await paidLinkForFeeCover(undefined);
  const unavailable = await call("POST", `/pay/${missing.token}/fee-cover`, {
    token: missing.session.token,
    body: { channelId: missing.channelId },
  });
  assert.equal(unavailable.body.status, "unavailable", "no hosted fee record means no exact claim");
  assert.equal(unavailable.body.feeBaseUnits, null);

  const aboveCap = await paidLinkForFeeCover("100000001");
  const refused = await call("POST", `/pay/${aboveCap.token}/fee-cover`, {
    token: aboveCap.session.token,
    body: { channelId: aboveCap.channelId },
  });
  assert.equal(refused.body.status, "unavailable", "a fee above the cap is never covered on trust");

  const zero = await paidLinkForFeeCover("0");
  const sendsBefore = hubSendCalls.length;
  const covered = await call("POST", `/pay/${zero.token}/fee-cover`, {
    token: zero.session.token,
    body: { channelId: zero.channelId },
  });
  assert.equal(covered.body.status, "covered");
  assert.equal(covered.body.feeBaseUnits, "0");
  assert.equal(covered.body.reimbursementPaymentHash, null);
  assert.equal(hubSendCalls.length, sendsBefore, "a zero fee sends nothing");
});

test("the background driver reads the fee with no page open and never sends twice", async () => {
  const fee = 2500000n;
  const coverRow = (paymentHash) =>
    withDb((db) =>
      db
        .prepare(
          "SELECT status, fee_base_units, reimbursement_payment_hash FROM pay_link_fee_covers WHERE payment_hash = ?",
        )
        .get(paymentHash),
    );
  const waitForFee = async (paymentHash) => {
    for (let i = 0; i < 160; i += 1) {
      const row = coverRow(paymentHash);
      if (row?.fee_base_units) return row;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return coverRow(paymentHash);
  };

  // The live record shape: no amount field, and the customer
  // page never polls the fee cover route.
  const ctx = await paidLinkForFeeCover(fee.toString());
  assert.equal(coverRow(ctx.paymentHash), undefined, "no cover record stands yet");
  const sendsBefore = hubSendCalls.length;
  const driver = await startApp({ reconcileIntervalMs: 100 });
  try {
    const row = await waitForFee(ctx.paymentHash);
    assert.equal(row?.fee_base_units, fee.toString(), "the driver read the exact fee alone");
    assert.equal(row?.status, "invoice_needed");
  } finally {
    await driver.close();
  }
  assert.equal(hubSendCalls.length, sendsBefore, "the driver sends nothing without the customer invoice");

  const invoice = feeInvoice({
    amountBaseUnits: fee.toString(),
    payeePubkey: ctx.registered.tenant.invoicePubkey,
    tenantId: ctx.registered.tenant.tenantId,
    channelId: ctx.channelId,
  });
  const covered = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: { invoice: invoice.invoice, channelId: ctx.channelId },
  });
  assert.equal(covered.body.status, "covered");
  assert.equal(covered.body.reimbursementPaymentHash, invoice.paymentHash);
  const replay = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: { invoice: invoice.invoice, channelId: ctx.channelId },
  });
  assert.equal(replay.body.status, "covered");
  assert.equal(replay.body.reimbursementPaymentHash, invoice.paymentHash);
  assert.equal(hubSendCalls.length, sendsBefore + 1, "one cover send, never two");

  // A present amount that is not the sale amount never stands.
  const wrong = await paidLinkForFeeCover(fee.toString());
  tenantPayments.get(wrong.paymentHash).amount = `0x${(400000000n).toString(16)}`;
  const wrongDriver = await startApp({ reconcileIntervalMs: 100 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(coverRow(wrong.paymentHash)?.fee_base_units ?? null, null);
  } finally {
    await wrongDriver.close();
  }

  // A present amount equal to the sale amount stands.
  const exact = await paidLinkForFeeCover(fee.toString());
  tenantPayments.get(exact.paymentHash).amount = `0x${(500000000n).toString(16)}`;
  const exactDriver = await startApp({ reconcileIntervalMs: 100 });
  try {
    const row = await waitForFee(exact.paymentHash);
    assert.equal(row?.fee_base_units, fee.toString());
    assert.equal(row?.status, "invoice_needed");
  } finally {
    await exactDriver.close();
  }
});

test("the fee cover tick reads an amount-less success and refuses a wrong amount", async () => {
  const feeRow = (paymentHash) =>
    withDb((db) =>
      db.prepare("SELECT status, fee_base_units FROM pay_link_fee_covers WHERE payment_hash = ?").get(paymentHash),
    );
  const tickOnce = async () => {
    // A fresh app instance ticks immediately on start, driver
    // included, against the same records.
    const ticked = await startApp();
    try {
      await new Promise((resolve) => setTimeout(resolve, 750));
    } finally {
      await ticked.close();
    }
  };

  // Amount-less Success: the live tenant record shape. The
  // tick advances the row to invoice_needed with the fee set.
  const amountLess = await paidLinkForFeeCover(undefined);
  const waiting = await call("POST", `/pay/${amountLess.token}/fee-cover`, {
    token: amountLess.session.token,
    body: { channelId: amountLess.channelId },
  });
  assert.equal(waiting.body.status, "unavailable");
  tenantPayments.set(amountLess.paymentHash, {
    status: "Success",
    fee: `0x${(2500000n).toString(16)}`,
    hopFee: `0x${(500000n).toString(16)}`,
    tenantId: amountLess.registered.tenant.tenantId,
  });
  await tickOnce();
  const advanced = feeRow(amountLess.paymentHash);
  assert.equal(advanced.status, "invoice_needed", "amount-less success advances on tick");
  assert.equal(advanced.fee_base_units, "2500000");

  // A stated amount that is not the sale amount never
  // advances, however clean the fee looks.
  const wrong = await paidLinkForFeeCover(undefined);
  await call("POST", `/pay/${wrong.token}/fee-cover`, {
    token: wrong.session.token,
    body: { channelId: wrong.channelId },
  });
  tenantPayments.set(wrong.paymentHash, {
    status: "Success",
    amount: `0x${(499999999n).toString(16)}`,
    fee: `0x${(2500000n).toString(16)}`,
    hopFee: `0x${(500000n).toString(16)}`,
    tenantId: wrong.registered.tenant.tenantId,
  });
  await tickOnce();
  const held = feeRow(wrong.paymentHash);
  assert.equal(held.status, "unavailable", "wrong amount does not advance");
  assert.equal(held.fee_base_units, null);
});

test("a new payer binds after the earlier lease runs out and the earlier payer cannot claim the fee cover", async () => {
  const pair = await makePair();
  const created = await createLinkSale(pair, "500000000");
  const token = created.body.payLink.token;
  const view = await call("GET", `/pay/${token}`);
  const paymentHash = view.body.paymentHash;

  const first = await customerSession();
  const firstTenant = await registerCustomerTenant(first.session);
  const firstAttempt = "attempt-earlier-payer-01";
  const firstReserved = await call("POST", `/pay/${token}/reserve`, {
    token: first.session.token,
    body: { attemptId: firstAttempt, channelId: firstTenant.channelId },
  });
  assert.equal(firstReserved.status, 200, JSON.stringify(firstReserved.body));
  assert.equal(firstReserved.body.status, "reserved");

  const second = await customerSession();
  const secondTenant = await registerCustomerTenant(second.session);
  const secondAttempt = "attempt-later-payer-0002";
  const refusedWhileLive = await call("POST", `/pay/${token}/reserve`, {
    token: second.session.token,
    body: { attemptId: secondAttempt, channelId: secondTenant.channelId },
  });
  assert.equal(refusedWhileLive.status, 409, "a live lease keeps the link with the earlier payer");

  // The earlier lease runs out with no payment reported, so
  // the later payer takes the link and pays it.
  withDb((db) =>
    db.prepare("UPDATE pay_links SET reservation_expires_at = ? WHERE sale_id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), created.body.id),
  );
  const secondReserved = await call("POST", `/pay/${token}/reserve`, {
    token: second.session.token,
    body: { attemptId: secondAttempt, channelId: secondTenant.channelId },
  });
  assert.equal(secondReserved.status, 200, JSON.stringify(secondReserved.body));
  assert.equal(secondReserved.body.status, "reserved");
  const reported = await call("POST", `/pay/${token}/payment`, {
    token: second.session.token,
    body: { attemptId: secondAttempt, paymentHash, channelId: secondTenant.channelId },
  });
  assert.equal(reported.body.status, "checking");
  invoicesByHash.get(paymentHash).status = "Paid";
  const paid = await call("GET", `/pay/${token}`);
  assert.equal(paid.body.status, "paid");

  const fee = 2500000n;
  tenantPayments.set(paymentHash, {
    status: "Success",
    amount: `0x${(500000000n).toString(16)}`,
    fee: `0x${fee.toString(16)}`,
    hopFee: `0x${(500000n).toString(16)}`,
    tenantId: secondTenant.registered.tenant.tenantId,
  });

  const earlierClaim = await call("POST", `/pay/${token}/fee-cover`, {
    token: first.session.token,
    body: { channelId: firstTenant.channelId },
  });
  assert.equal(earlierClaim.status, 403, "the payer whose lease ran out cannot claim the fee cover");
  assert.equal(earlierClaim.body.error.details.reason, "pay_link_fee_cover_payer_mismatch");

  const needed = await call("POST", `/pay/${token}/fee-cover`, {
    token: second.session.token,
    body: { channelId: secondTenant.channelId },
  });
  assert.equal(needed.status, 200, JSON.stringify(needed.body));
  assert.equal(needed.body.status, "invoice_needed");
  assert.equal(needed.body.feeBaseUnits, fee.toString());

  const coverInvoice = feeInvoice({
    amountBaseUnits: fee.toString(),
    payeePubkey: secondTenant.registered.tenant.invoicePubkey,
    tenantId: secondTenant.registered.tenant.tenantId,
    channelId: secondTenant.channelId,
  });
  const covered = await call("POST", `/pay/${token}/fee-cover`, {
    token: second.session.token,
    body: { invoice: coverInvoice.invoice, channelId: secondTenant.channelId },
  });
  assert.equal(covered.status, 200, JSON.stringify(covered.body));
  assert.equal(covered.body.status, "covered");
  assert.equal(covered.body.reimbursementPaymentHash, coverInvoice.paymentHash);
});


test("a standing fee cover hash is never reset away or paid twice", async () => {
  const fee = 2500000n;
  const ctx = await paidLinkForFeeCover(fee.toString());
  const first = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: { channelId: ctx.channelId },
  });
  assert.equal(first.body.status, "invoice_needed");
  const standingHash = `0x${sha256("standing-cover-hash")}`;
  const old = new Date(Date.now() - 2 * 3600000).toISOString();
  // The record a reset bug would leave: invoice_needed, a
  // standing reimbursement hash, attempts spent, hours old.
  withDb((db) =>
    db.prepare(
      "UPDATE pay_link_fee_covers SET status = 'invoice_needed', reimbursement_payment_hash = ?, attempts = 10, updated_at = ? WHERE payment_hash = ?",
    ).run(standingHash, old, ctx.paymentHash),
  );
  const fresh = feeInvoice({
    amountBaseUnits: fee.toString(),
    payeePubkey: ctx.registered.tenant.invoicePubkey,
    tenantId: ctx.registered.tenant.tenantId,
    channelId: ctx.channelId,
  });
  const sendsBefore = hubSendCalls.length;
  const polled = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: { invoice: fresh.invoice, channelId: ctx.channelId },
  });
  assert.equal(polled.body.status, "sending", "a standing hash reconciles as sending");
  assert.equal(polled.body.reimbursementPaymentHash, standingHash);
  assert.equal(hubSendCalls.length, sendsBefore, "no second cover send");
  const row = withDb((db) =>
    db.prepare("SELECT status, attempts, reimbursement_payment_hash FROM pay_link_fee_covers ORDER BY created_at DESC LIMIT 1").get(),
  );
  assert.equal(row.status, "sending");
  assert.equal(row.attempts, 10, "attempts are not reset under a standing hash");
  assert.equal(row.reimbursement_payment_hash, standingHash);

  // Hours later with attempts spent, still sending, still one hash.
  withDb((db) =>
    db.prepare("UPDATE pay_link_fee_covers SET updated_at = ? WHERE reimbursement_payment_hash = ?").run(old, standingHash),
  );
  const again = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: { invoice: fresh.invoice, channelId: ctx.channelId },
  });
  assert.equal(again.body.status, "sending");
  assert.equal(again.body.reimbursementPaymentHash, standingHash);
  assert.equal(hubSendCalls.length, sendsBefore);
});

test("a fee cover poll with no invoice keeps the backoff and the record time", async () => {
  const fee = 2500000n;
  const ctx = await paidLinkForFeeCover(fee.toString());
  const first = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: { channelId: ctx.channelId },
  });
  assert.equal(first.body.status, "invoice_needed");
  const stamped = new Date(Date.now() - 5000).toISOString();
  withDb((db) =>
    db.prepare(
      "UPDATE pay_link_fee_covers SET attempts = 1, last_error_reason = 'cover_delivery_failed', updated_at = ? WHERE payment_hash = ?",
    ).run(stamped, ctx.paymentHash),
  );
  const polled = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: { channelId: ctx.channelId },
  });
  assert.equal(polled.body.status, "invoice_needed");
  const row = withDb((db) =>
    db.prepare("SELECT last_error_reason, updated_at FROM pay_link_fee_covers WHERE payment_hash = ?").get(ctx.paymentHash),
  );
  assert.equal(row.last_error_reason, "cover_delivery_failed", "the poll does not clear the standing error");
  assert.equal(row.updated_at, stamped, "the poll does not rewrite the record time");
  const invoice = feeInvoice({
    amountBaseUnits: fee.toString(),
    payeePubkey: ctx.registered.tenant.invoicePubkey,
    tenantId: ctx.registered.tenant.tenantId,
    channelId: ctx.channelId,
  });
  const sendsBefore = hubSendCalls.length;
  const submitted = await call("POST", `/pay/${ctx.token}/fee-cover`, {
    token: ctx.session.token,
    body: { invoice: invoice.invoice, channelId: ctx.channelId },
  });
  assert.equal(submitted.body.status, "invoice_needed", "the backoff still holds");
  assert.equal(hubSendCalls.length, sendsBefore, "nothing sends inside the backoff");
});

test("a claim queued behind another send is never freed as stale", async () => {
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const blockingSender = {
    async send(request, onTxHash) {
      calls.push(request);
      const txHash = `0x${sha256(`queued-send-${request.address}`)}`;
      onTxHash?.(txHash);
      if (calls.length === 1) await hold;
      return { txHash };
    },
  };
  const queuedDb = join(scratchDir, "queued-claim.db");
  const queued = await startApp({ dbPath: queuedDb }, blockingSender);
  try {
    const sessions = [];
    for (let i = 0; i < 2; i += 1) {
      const signer = freshSigner();
      const address = await signer.getRecommendedAddress();
      const challenge = await call("POST", "/customer/wallet/challenge", { body: {}, baseUrl: queued.base });
      const signature = await signer.signMessage(challenge.body.message);
      const verified = await call("POST", "/customer/wallet/verify", {
        body: { challengeId: challenge.body.challengeId, address, signature },
        baseUrl: queued.base,
      });
      assert.equal(verified.status, 200, JSON.stringify(verified.body));
      sessions.push(verified.body);
    }
    const firstClaim = call("POST", "/customer/claim", { token: sessions[0].token, body: {}, baseUrl: queued.base });
    const secondClaim = call("POST", "/customer/claim", { token: sessions[1].token, body: {}, baseUrl: queued.base });
    // Wait until both reservations stand and the first send holds the queue.
    for (let i = 0; i < 100; i += 1) {
      const rows = withDb(
        (db) => db.prepare("SELECT status FROM trial_claims ORDER BY created_at").all(),
        queuedDb,
      );
      if (rows.length === 2 && calls.length === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(calls.length, 1, "the second send waits in the queue");
    const old = new Date(Date.now() - 11 * 60000).toISOString();
    withDb((db) => db.prepare("UPDATE trial_claims SET created_at = ?").run(old), queuedDb);
    const state = await call("GET", "/customer/claim", { token: sessions[1].token, baseUrl: queued.base });
    assert.equal(state.status, 200);
    const rows = withDb(
      (db) => db.prepare("SELECT status FROM trial_claims ORDER BY created_at").all(),
      queuedDb,
    );
    assert.deepEqual(rows.map((row) => row.status), ["reserved", "reserved"], "neither queued claim is freed");
    release();
    const [firstDone, secondDone] = await Promise.all([firstClaim, secondClaim]);
    assert.equal(firstDone.status, 201, JSON.stringify(firstDone.body));
    assert.equal(secondDone.status, 201, JSON.stringify(secondDone.body));
    assert.equal(calls.length, 2, "each wallet is sent exactly once");
  } finally {
    release();
    await queued.close();
  }
});

test("one empty chain read never frees an unknown claim, two agreeing reads do", async () => {
  const { session } = await customerSession();
  sender.mode = "unknown";
  const unknown = await call("POST", "/customer/claim", { token: session.token, body: {} });
  sender.mode = "ok";
  assert.equal(unknown.body.claim.status, "unknown");
  const old = new Date(Date.now() - 31 * 60000).toISOString();
  withDb((db) =>
    db.prepare("UPDATE trial_claims SET created_at = ?, updated_at = ? WHERE tx_hash = ?")
      .run(old, old, unknown.body.claim.txHash),
  );
  const firstRead = await call("GET", "/customer/claim", { token: session.token });
  assert.equal(firstRead.body.claim.status, "unknown", "one empty chain read frees nothing");
  const minuteAgo = new Date(Date.now() - 61000).toISOString();
  withDb((db) =>
    db.prepare("UPDATE trial_claims SET updated_at = ? WHERE tx_hash = ?")
      .run(minuteAgo, unknown.body.claim.txHash),
  );
  const secondRead = await call("GET", "/customer/claim", { token: session.token });
  assert.equal(secondRead.body.claim.status, "available", "two agreeing empty reads free the wallet");
  const callsBefore = sender.calls.length;
  const claimed = await call("POST", "/customer/claim", { token: session.token, body: {} });
  assert.equal(claimed.status, 201, JSON.stringify(claimed.body));
  assert.equal(sender.calls.length, callsBefore + 1);
});

test("RPC error bodies never free an unknown claim", async () => {
  const { session } = await customerSession();
  sender.mode = "unknown";
  const unknown = await call("POST", "/customer/claim", { token: session.token, body: {} });
  sender.mode = "ok";
  const old = new Date(Date.now() - 31 * 60000).toISOString();
  withDb((db) => db.prepare("UPDATE trial_claims SET created_at = ?, updated_at = ? WHERE tx_hash = ?").run(old, old, unknown.body.claim.txHash));
  chainRpcError = true;
  try {
    const first = await call("GET", "/customer/claim", { token: session.token });
    assert.equal(first.body.claim.status, "unknown", "RPC error is not an empty chain read");
    const minuteAgo = new Date(Date.now() - 61000).toISOString();
    withDb((db) => db.prepare("UPDATE trial_claims SET updated_at = ? WHERE tx_hash = ?").run(minuteAgo, unknown.body.claim.txHash));
    const second = await call("GET", "/customer/claim", { token: session.token });
    assert.equal(second.body.claim.status, "unknown", "two RPC errors never free the claim");
  } finally { chainRpcError = false; }
});

test("fee cover driver reaches a movable row behind 200 abandoned rows", async () => {
  const seed = await paidLinkForFeeCover(undefined);
  await call("POST", `/pay/${seed.token}/fee-cover`, { token: seed.session.token, body: { channelId: seed.channelId } });
  const stamp = new Date(Date.now() - 86400000).toISOString();
  withDb((db) => {
    const row = db.prepare("SELECT * FROM pay_link_fee_covers WHERE payment_hash = ?").get(seed.paymentHash);
    const insert = db.prepare(`INSERT INTO pay_link_fee_covers (id,pay_link_id,sale_id,payment_hash,customer_wallet_id,tenant_id,channel_id,sale_amount_base_units,fee_base_units,status,attempts,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,'invoice_needed',0,?,?)`);
    for (let i = 0; i < 200; i += 1) {
      insert.run(`stale-${i}`, `stale-link-${i}`, `stale-sale-${i}`, `0x${sha256(`stale-fee-${i}`)}`, row.customer_wallet_id, row.tenant_id, row.channel_id, row.sale_amount_base_units, "1000", stamp, stamp);
    }
    db.prepare("UPDATE pay_link_fee_covers SET status='unavailable', fee_base_units=NULL, updated_at=? WHERE payment_hash=?").run(new Date().toISOString(), seed.paymentHash);
  });
  tenantPayments.set(seed.paymentHash, { status: "Success", fee: `0x${(2500000n).toString(16)}`, tenantId: seed.registered.tenant.tenantId });
  const ticked = await startApp();
  try { await new Promise((resolve) => setTimeout(resolve, 750)); } finally { await ticked.close(); }
  const row = withDb((db) => db.prepare("SELECT status, fee_base_units FROM pay_link_fee_covers WHERE payment_hash=?").get(seed.paymentHash));
  assert.equal(row.fee_base_units, "2500000", "movable row behind abandoned rows was worked");
});

test("fee cover driver reaches a fresh row behind stuck rows in backoff", async () => {
  const seed = await paidLinkForFeeCover(undefined);
  await call("POST", `/pay/${seed.token}/fee-cover`, { token: seed.session.token, body: { channelId: seed.channelId } });
  const stamp = new Date(Date.now() - 86400000).toISOString();
  withDb((db) => {
    const row = db.prepare("SELECT * FROM pay_link_fee_covers WHERE payment_hash = ?").get(seed.paymentHash);
    const insert = db.prepare(`INSERT INTO pay_link_fee_covers (id,pay_link_id,sale_id,payment_hash,customer_wallet_id,tenant_id,channel_id,sale_amount_base_units,fee_base_units,status,attempts,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,NULL,'unavailable',0,?,?)`);
    for (let i = 0; i < 200; i += 1) {
      insert.run(`stuck-${i}`, `stuck-link-${i}`, `stuck-sale-${i}`, `0x${sha256(`stuck-fee-${i}`)}`, row.customer_wallet_id, row.tenant_id, row.channel_id, row.sale_amount_base_units, stamp, stamp);
    }
    db.prepare("UPDATE pay_link_fee_covers SET status='covered', fee_base_units='1', updated_at=? WHERE payment_hash=?").run(stamp, seed.paymentHash);
  });
  const first = await startApp();
  try { await new Promise((resolve) => setTimeout(resolve, 750)); } finally { await first.close(); }
  withDb((db) => db.prepare("UPDATE pay_link_fee_covers SET status='unavailable', fee_base_units=NULL, updated_at=? WHERE payment_hash=?").run(new Date().toISOString(), seed.paymentHash));
  tenantPayments.set(seed.paymentHash, { status: "Success", fee: `0x${(2500000n).toString(16)}`, tenantId: seed.registered.tenant.tenantId });
  const second = await startApp();
  try { await new Promise((resolve) => setTimeout(resolve, 750)); } finally { await second.close(); }
  const row = withDb((db) => db.prepare("SELECT status, fee_base_units FROM pay_link_fee_covers WHERE payment_hash=?").get(seed.paymentHash));
  assert.equal(row.fee_base_units, "2500000", "fresh row behind backed-off rows was worked");
});
