// Trial claim checks for the Rovlo backend.
//
// The suite runs the built backend in process against fake
// Fiber nodes, a fake LSP node, and a fake chain read, with
// an injected trial sender standing in for the issuer wallet
// send. The claim reservation, the 24-hour rule, the trial
// token check, the trial LSP routes, and the demo till sale
// through payment and supplier settlement are exercised end
// to end on the real ledger records.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as ccc from "@ckb-ccc/core";
import {
  validateLspNetworkConfig,
  validateLspRegistration,
  validateTrialClaimResult,
  validateTrialDemoSale,
} from "rovlo-contract";
import { createApp } from "../dist/app.js";
import { loadConfig } from "../dist/config.js";
import {
  TrialSendError,
  createTrialSender,
  decodeTrialAddress,
  trialClaimOutputs,
} from "../dist/trial.js";

process.env.NO_PROXY = "127.0.0.1,localhost";

const GENESIS = `0x${"99".repeat(32)}`;
const RVD_SCRIPT = {
  code_hash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
  hash_type: "type",
  args: "0x3317ed02a56e10fdd29bfb9bb687c9976e4eacbc59da9d4185420b8e3725370c00000000",
};
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

// Fake Fiber invoices shared across the fake nodes, the way
// one mesh shares them: an invoice issued on one node is paid
// from another and reads Paid on the issuing node.
const invoicesByHash = new Map();
const hashByInvoice = new Map();
let invoiceCounter = 0;
const supplierInvoiceAmounts = [];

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
      const paymentHash = `0x${sha256(`${role}-invoice-${invoiceCounter}`)}`;
      const invoice = `fibt1fake${role}${invoiceCounter}`;
      const amount = BigInt(params[0].amount).toString();
      invoicesByHash.set(paymentHash, { invoice, status: "Open", amount, role });
      hashByInvoice.set(invoice, paymentHash);
      if (role === "supplier") supplierInvoiceAmounts.push(amount);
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
      const paymentHash = hashByInvoice.get(params[0].invoice);
      const record = paymentHash ? invoicesByHash.get(paymentHash) : undefined;
      if (!record) return { error: { code: -32000, message: "invoice not found" } };
      record.status = "Paid";
      return { result: { payment_hash: paymentHash, status: "Success", fee: "0x0" } };
    }
    if (method === "get_payment") {
      return { result: { payment_hash: params[0].payment_hash, status: "Success", fee: "0x0" } };
    }
    return { result: {} };
  });
}

let lspRegistrationCounter = 0;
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
            {
              name: "RVD",
              script: RVD_SCRIPT,
              auto_accept_amount: "0x2540be400",
              cell_deps: [{}],
            },
          ],
        },
      };
    }
    if (method === "list_channels") return { result: { channels: [] } };
    if (method === "lsp_register_tenant") {
      lspRegistrationCounter += 1;
      const request = params[0];
      return {
        result: {
          tenant: {
            tenant_id: sha256(request.root_signer_pubkey),
            root_signer_pubkey: request.root_signer_pubkey,
            invoice_pubkey: `02${"aa".repeat(32)}`,
            channels: [],
            created_at: `0x${Date.now().toString(16)}`,
            runtime_status: "cold",
          },
          access_token: `lsp-access-token-${lspRegistrationCounter}`,
          expires_at_ms: `0x${(Date.now() + 3600000).toString(16)}`,
        },
      };
    }
    return { result: {} };
  });
}

function chainNode() {
  return rpcServer((method) => {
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
    this.delayMs = 0;
  }
  async send(request, onTxHash) {
    this.calls.push(request);
    const txHash = `0x${sha256(`trial-send-${request.address}-${this.calls.length}`)}`;
    onTxHash?.(txHash);
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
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
let addressCounter = 0;

async function listen(fake) {
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
  fakes.push(fake);
  return `http://127.0.0.1:${fake.address().port}/`;
}

let nodeUrls;
let lspConfigPath;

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
    reconcileIntervalMs: 100,
    webhookIntervalMs: 1000,
    rateLimitPerMinute: 10000,
    apiKeyRateLimitPerMinute: 10000,
    trialClaimRateLimitPerMinute: 10000,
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

function readDb(work, path = dbPath) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return work(db);
  } finally {
    db.close();
  }
}

async function freshAddress() {
  addressCounter += 1;
  const key = `0x${addressCounter.toString(16).padStart(2, "0").repeat(32)}`;
  const signer = new ccc.SignerCkbPrivateKey(new ccc.ClientPublicTestnet(), key);
  return signer.getRecommendedAddress();
}

async function claimOk(address = undefined) {
  const wallet = address ?? (await freshAddress());
  const res = await call("POST", "/trial/claim", { body: { address: wallet } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { address: wallet, ...res.body };
}

async function waitFor(label, check, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`timed out waiting for ${label}`);
}

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-trial-"));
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

test("claim validates the address and sends the fixed trial amounts", async () => {
  const callsBefore = sender.calls.length;
  for (const body of [{}, { address: "not-an-address" }, { address: "" }]) {
    const refused = await call("POST", "/trial/claim", { body });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "validation_error");
  }
  const mainnetSigner = new ccc.SignerCkbPrivateKey(
    new ccc.ClientPublicMainnet(),
    `0x${"07".repeat(32)}`,
  );
  const mainnetAddress = await mainnetSigner.getRecommendedAddress();
  const mainnet = await call("POST", "/trial/claim", { body: { address: mainnetAddress } });
  assert.equal(mainnet.status, 400, "a mainnet address is refused");
  assert.equal(sender.calls.length, callsBefore, "nothing was sent for refused addresses");

  const address = await freshAddress();
  const res = await call("POST", "/trial/claim", { body: { address } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.deepEqual(validateTrialClaimResult(res.body), []);
  assert.equal(res.body.address, address);
  assert.equal(res.body.amountRvdBaseUnits, "10000000000");
  assert.equal(res.body.amountCkbBaseUnits, "17000000000");
  assert.ok(res.body.trialToken.startsWith("rvt_"));
  assert.equal(res.body.explorerUrl, `https://pudge.explorer.nervos.org/transaction/${res.body.txHash}`);
  assert.equal(res.headers.get("cache-control"), "no-store", "the token response is never cached");
  const windowMs = Date.parse(res.body.nextClaimAt) - Date.now();
  assert.ok(windowMs > 23.9 * 3600000 && windowMs <= 24 * 3600000, "next claim is 24 hours out");
  const sent = sender.calls[sender.calls.length - 1];
  assert.equal(sent.address, address);
  assert.equal(sent.amountRvdBaseUnits, "10000000000");
  assert.equal(sent.amountCkbBaseUnits, "17000000000");
  const row = readDb((db) => db.prepare("SELECT * FROM trial_claims WHERE address = ?").get(address));
  assert.equal(row.status, "sent");
  assert.equal(row.tx_hash, res.body.txHash);
  assert.equal(row.token_hash, sha256(res.body.trialToken), "only the token hash is stored");
  assert.ok(!JSON.stringify(row).includes(res.body.trialToken), "the token itself is never stored");
});

test("one claim per wallet every 24 hours, concurrent claims settle into one", async () => {
  const claim = await claimOk();
  const callsBefore = sender.calls.length;
  const repeat = await call("POST", "/trial/claim", { body: { address: claim.address } });
  assert.equal(repeat.status, 409, JSON.stringify(repeat.body));
  assert.equal(repeat.body.error.details.reason, "already_claimed");
  assert.equal(repeat.body.error.details.nextClaimAt, claim.nextClaimAt);
  assert.equal(repeat.body.error.details.txHash, claim.txHash);
  assert.equal(sender.calls.length, callsBefore, "the repeat sent nothing");

  const address = await freshAddress();
  sender.delayMs = 80;
  try {
    const [a, b] = await Promise.all([
      call("POST", "/trial/claim", { body: { address } }),
      call("POST", "/trial/claim", { body: { address } }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409], "one concurrent claim wins");
  } finally {
    sender.delayMs = 0;
  }
  assert.equal(
    sender.calls.filter((entry) => entry.address === address).length,
    1,
    "exactly one send for the concurrent wallet",
  );
});

test("a definite send failure rolls the reservation back", async () => {
  const address = await freshAddress();
  sender.mode = "definite";
  const failed = await call("POST", "/trial/claim", { body: { address } });
  sender.mode = "ok";
  assert.equal(failed.status, 503, JSON.stringify(failed.body));
  assert.equal(failed.body.error.details.reason, "trial_send_failed");
  const retry = await call("POST", "/trial/claim", { body: { address } });
  assert.equal(retry.status, 201, "the wallet claims again after a definite failure");
  const rows = readDb((db) =>
    db.prepare("SELECT status FROM trial_claims WHERE address = ? ORDER BY created_at, id").all(address),
  );
  assert.deepEqual(rows.map((row) => row.status), ["failed", "sent"]);
});

test("an unconfirmed send keeps the reservation and never sends twice", async () => {
  const address = await freshAddress();
  sender.mode = "unknown";
  const unknown = await call("POST", "/trial/claim", { body: { address } });
  sender.mode = "ok";
  assert.equal(unknown.status, 503, JSON.stringify(unknown.body));
  assert.equal(unknown.body.error.details.reason, "trial_send_unknown");
  assert.match(unknown.body.error.details.txHash, /^0x[0-9a-f]{64}$/);
  const callsBefore = sender.calls.length;
  const retry = await call("POST", "/trial/claim", { body: { address } });
  assert.equal(retry.status, 409, "the standing reservation refuses a second send");
  assert.equal(retry.body.error.details.txHash, unknown.body.error.details.txHash);
  assert.equal(sender.calls.length, callsBefore, "nothing was sent twice");
});

test("trial routes check the trial token and nothing else", async () => {
  const claim = await claimOk();
  for (const [method, path, body] of [
    ["POST", "/trial/lsp/config", {}],
    ["POST", "/trial/lsp/registration", {}],
    ["POST", "/trial/demo-sale", {}],
    ["GET", "/trial/demo-sale/sale_whatever", undefined],
  ]) {
    const anonymous = await call(method, path, { body });
    assert.equal(anonymous.status, 401, `${method} ${path} without a token`);
    assert.equal(anonymous.body.error.details.reason, "trial_token_required");
    const forged = await call(method, path, { body, token: `rvt_${"00".repeat(32)}` });
    assert.equal(forged.status, 401, `${method} ${path} with a forged token`);
    assert.equal(forged.body.error.details.reason, "trial_token_invalid");
  }
  // A signed-in merchant session is not a trial token, and a
  // trial token is not a session.
  const email = `trial-check-${Date.now()}@example.com`;
  const created = await call("POST", "/merchants", {
    body: { name: "Check Shop", email, password: "check-shop-pass" },
  });
  assert.equal(created.status, 201);
  const session = await call("POST", "/auth/session", { body: { email, password: "check-shop-pass" } });
  assert.equal(session.status, 200);
  const sessionOnTrial = await call("POST", "/trial/demo-sale", { body: {}, token: session.body.token });
  assert.equal(sessionOnTrial.status, 401, "a session token does not open trial routes");
  const trialOnSession = await call("GET", "/lsp/config", { token: claim.trialToken });
  assert.equal(trialOnSession.status, 401, "a trial token does not open session routes");
  const trialOnProfile = await call("GET", `/merchants/${created.body.id}`, { token: claim.trialToken });
  assert.equal(trialOnProfile.status, 401, "a trial token reads no merchant profile");
});

test("trial LSP config and registration bind the trial merchant", async () => {
  const claim = await claimOk();
  const config = await call("POST", "/trial/lsp/config", { body: {}, token: claim.trialToken });
  assert.equal(config.status, 200, JSON.stringify(config.body));
  assert.deepEqual(validateLspNetworkConfig(config.body), []);
  assert.ok(config.body.network.udtAssets.some((asset) => asset.code === "RVD"), "RVD is served as an asset");
  const bound = readDb((db) =>
    db.prepare("SELECT merchant_id FROM trial_claims WHERE address = ?").get(claim.address),
  );
  assert.ok(bound.merchant_id, "the claim bound a trial merchant");

  const registrationBody = {
    rootSignerPubkey: `02${"ab".repeat(32)}`,
    requestId: `0x${"cd".repeat(32)}`,
    signedAt: `0x${Date.now().toString(16)}`,
    signature: "ef".repeat(64),
  };
  const registered = await call("POST", "/trial/lsp/registration", {
    body: registrationBody,
    token: claim.trialToken,
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  assert.deepEqual(validateLspRegistration(registered.body), []);
  assert.equal(registered.body.merchantId, bound.merchant_id, "the tenant binds the trial merchant");
  assert.equal(registered.headers.get("cache-control"), "no-store");
  const repeat = await call("POST", "/trial/lsp/registration", {
    body: { ...registrationBody, requestId: `0x${"ce".repeat(32)}` },
    token: claim.trialToken,
  });
  assert.equal(repeat.status, 200, "repeat registration refreshes the same tenant");
  assert.equal(repeat.body.tenant.tenantId, registered.body.tenant.tenantId);
  assert.notEqual(repeat.body.accessToken, registered.body.accessToken, "a fresh access token each time");
  const otherIdentity = await call("POST", "/trial/lsp/registration", {
    body: { ...registrationBody, rootSignerPubkey: `03${"ab".repeat(32)}` },
    token: claim.trialToken,
  });
  assert.equal(otherIdentity.status, 409, "a different tenant identity for one claim is refused");
  // Secret-bearing trial creates refuse an idempotency key:
  // their responses are never stored for replay.
  const keyedClaim = await call("POST", "/trial/claim", {
    body: { address: await freshAddress() },
    headers: { "Idempotency-Key": "trial-claim-key-1" },
  });
  assert.equal(keyedClaim.status, 400);
  const keyedRegistration = await call("POST", "/trial/lsp/registration", {
    body: registrationBody,
    token: claim.trialToken,
    headers: { "Idempotency-Key": "trial-registration-key-1" },
  });
  assert.equal(keyedRegistration.status, 400);
  const replayRows = readDb((db) =>
    db.prepare("SELECT * FROM idempotency_keys WHERE endpoint LIKE '%trial%'").all(),
  );
  assert.equal(replayRows.length, 0, "no trial secret response is stored for replay");
});

test("demo sale creates once, reuses while waiting, and reads back", async () => {
  const claim = await claimOk();
  const created = await call("POST", "/trial/demo-sale", { body: {}, token: claim.trialToken });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual(validateTrialDemoSale(created.body), []);
  assert.equal(created.body.amountBaseUnits, "500000000");
  assert.equal(created.body.status, "AwaitingPayment");
  assert.equal(created.body.reused, false);
  assert.ok(created.body.invoice, "the demo sale carries a Fiber invoice");
  assert.equal(created.body.qrPayload.saleId, created.body.id);
  assert.equal(created.body.qrPayload.invoice, created.body.invoice);
  assert.equal(created.body.debt.supplierShareBps, 6000);
  assert.equal(created.body.debt.advanceBaseUnits, "10000000000");
  assert.equal(created.body.debt.supplierShareBaseUnits, "300000000");
  assert.equal(created.body.debt.outstandingBaseUnits, "0");
  assert.equal(created.body.debt.advanceBalanceRemainingBaseUnits, "10000000000");
  assert.equal(created.body.supplierShareBaseUnits, "300000000");
  assert.equal(created.body.shopShareBaseUnits, "200000000");
  assert.equal(created.body.debtBeforeBaseUnits, "10000000000");
  assert.equal(created.body.debtAfterBaseUnits, "9700000000");
  assert.equal(created.body.tillLabel, "Trial till");
  assert.equal(created.body.shopName, "Rovlo trial shop");
  assert.equal(created.body.supplierName, "Rovlo trial supplier");
  assert.equal(created.body.proofUrl, null);
  assert.equal(created.body.obligation, null);
  assert.equal(created.body.settlement.state, null);
  assert.equal(created.body.proofHash, null);

  const records = readDb((db) => {
    const claimRow = db.prepare("SELECT * FROM trial_claims WHERE address = ?").get(claim.address);
    const relationship = db.prepare("SELECT * FROM relationships WHERE id = ?").get(claimRow.relationship_id);
    const advance = db.prepare("SELECT * FROM advances WHERE id = ?").get(claimRow.advance_id);
    return { claimRow, relationship, advance };
  });
  assert.equal(records.relationship.status, "Active");
  assert.equal(JSON.parse(records.relationship.terms_json).supplierShareBps, 6000);
  assert.equal(records.advance.status, "Confirmed");
  assert.equal(records.advance.amount_base_units, "10000000000");
  assert.ok(records.advance.confirmed_at, "the demo advance stands confirmed");

  const reused = await call("POST", "/trial/demo-sale", { body: {}, token: claim.trialToken });
  assert.equal(reused.status, 200, "a waiting demo sale is reused");
  assert.equal(reused.body.reused, true);
  assert.equal(reused.body.id, created.body.id);
  assert.equal(reused.body.invoice, created.body.invoice, "the same live invoice is returned");

  const read = await call("GET", `/trial/demo-sale/${created.body.id}`, { token: claim.trialToken });
  assert.equal(read.status, 200);
  assert.equal(read.body.id, created.body.id);
  assert.equal(read.body.status, "AwaitingPayment");

  const otherClaim = await claimOk();
  const crossRead = await call("GET", `/trial/demo-sale/${created.body.id}`, { token: otherClaim.trialToken });
  assert.equal(crossRead.status, 404, "another claim cannot read this demo sale");
  const missing = await call("GET", "/trial/demo-sale/sale_missing", { token: claim.trialToken });
  assert.equal(missing.status, 404);
});

test("idempotency keys never replay across trial claims", async () => {
  const first = await claimOk();
  const second = await claimOk();
  const firstSale = await call("POST", "/trial/demo-sale", {
    body: {},
    token: first.trialToken,
    headers: { "Idempotency-Key": "demo-sale-shared-key" },
  });
  assert.equal(firstSale.status, 201, JSON.stringify(firstSale.body));
  const secondSale = await call("POST", "/trial/demo-sale", {
    body: {},
    token: second.trialToken,
    headers: { "Idempotency-Key": "demo-sale-shared-key" },
  });
  assert.equal(secondSale.status, 201, JSON.stringify(secondSale.body));
  assert.notEqual(secondSale.body.id, firstSale.body.id, "the second claim got its own demo sale");
  const replay = await call("POST", "/trial/demo-sale", {
    body: {},
    token: first.trialToken,
    headers: { "Idempotency-Key": "demo-sale-shared-key" },
  });
  assert.equal(replay.body.id, firstSale.body.id, "the same claim replays its own first result");
});

test("a paid demo sale owes 60 percent and settles to the supplier", async () => {
  const claim = await claimOk();
  const created = await call("POST", "/trial/demo-sale", { body: {}, token: claim.trialToken });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const supplierInvoicesBefore = supplierInvoiceAmounts.length;
  // The customer pays the demo invoice on the merchant node.
  invoicesByHash.get(created.body.paymentHash).status = "Paid";
  const settled = await waitFor("demo sale settlement", async () => {
    const read = await call("GET", `/trial/demo-sale/${created.body.id}`, { token: claim.trialToken });
    return read.body.status === "Paid" && read.body.settlement.state === "Settled" ? read.body : null;
  });
  assert.deepEqual(validateTrialDemoSale(settled), []);
  assert.equal(settled.obligation.amountBaseUnits, "300000000", "60 percent of the 5 RVD sale");
  assert.equal(settled.obligation.state, "Settled");
  assert.match(settled.proofHash, /^0x[0-9a-f]{64}$/);
  assert.equal(settled.settlement.proof.paymentHash, settled.proofHash);
  assert.equal(settled.settlement.proof.preimageRevealed, true);
  assert.equal(settled.settlement.proof.amountBaseUnits, "300000000");
  assert.equal(settled.debt.outstandingBaseUnits, "0");
  assert.equal(settled.debt.settledBaseUnits, "300000000");
  assert.equal(settled.debt.advanceBalanceRemainingBaseUnits, "9700000000");
  assert.equal(settled.debtBeforeBaseUnits, "10000000000");
  assert.equal(settled.debtAfterBaseUnits, "9700000000");
  assert.equal(settled.proofUrl, `#/proof/${settled.proofHash}`);
  assert.ok(settled.paidAt, "the paid time is recorded");
  assert.equal(
    supplierInvoiceAmounts[supplierInvoicesBefore],
    "300000000",
    "the supplier settlement invoice carried exactly the share",
  );
  // After payment, a fresh demo sale is a new sale.
  const next = await call("POST", "/trial/demo-sale", { body: {}, token: claim.trialToken });
  assert.equal(next.status, 201);
  assert.notEqual(next.body.id, created.body.id);
  assert.equal(next.body.reused, false);
});

test("an expired demo invoice is reissued on the same sale", async () => {
  const claim = await claimOk();
  const created = await call("POST", "/trial/demo-sale", { body: {}, token: claim.trialToken });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const db = new DatabaseSync(dbPath);
  db.prepare("UPDATE sales SET invoice_expires_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 60000).toISOString(), created.body.id);
  db.close();
  const reissued = await call("POST", "/trial/demo-sale", { body: {}, token: claim.trialToken });
  assert.equal(reissued.status, 200, JSON.stringify(reissued.body));
  assert.equal(reissued.body.id, created.body.id, "the same demo sale carries on");
  assert.equal(reissued.body.reused, true);
  assert.notEqual(reissued.body.invoice, created.body.invoice, "a fresh invoice replaces the expired one");
  assert.notEqual(reissued.body.paymentHash, created.body.paymentHash);
  assert.equal(
    invoicesByHash.get(created.body.paymentHash).status,
    "Cancelled",
    "the superseded invoice was cancelled on the node",
  );
});

test("claim outputs cover occupied capacity and carry the exact amounts", async () => {
  const address = await freshAddress();
  const decoded = await decodeTrialAddress(address, nodeUrls.chain);
  assert.ok(decoded, "a testnet address decodes");
  assert.equal(decoded.address, address);
  const outputs = trialClaimOutputs({
    address,
    lockScript: decoded.lockScript,
    amountRvdBaseUnits: "10000000000",
    amountCkbBaseUnits: "17000000000",
  });
  assert.equal(outputs.length, 2);
  // A secp256k1 lock RVD cell occupies 146 bytes with its
  // 16-byte amount, and the plain cell carries the 170 CKB.
  assert.equal(outputs[0].capacityBaseUnits, "14600000000");
  assert.equal(outputs[1].capacityBaseUnits, "17000000000");
  const data = Buffer.from(outputs[0].data.slice(2), "hex");
  assert.equal(data.readBigUInt64LE(0) + (data.readBigUInt64LE(8) << 64n), 10000000000n);
  // A longer lock script raises both cells to what they occupy.
  const longLock = { ...decoded.lockScript, args: `0x${"ab".repeat(100)}` };
  const longOutputs = trialClaimOutputs({
    address,
    lockScript: longLock,
    amountRvdBaseUnits: "10000000000",
    amountCkbBaseUnits: "17000000000",
  });
  assert.ok(BigInt(longOutputs[0].capacityBaseUnits) > 14600000000n);
  assert.ok(BigInt(longOutputs[1].capacityBaseUnits) >= 17000000000n, "the plain cell still fits its lock");
  const mainnetSigner = new ccc.SignerCkbPrivateKey(new ccc.ClientPublicMainnet(), `0x${"09".repeat(32)}`);
  assert.equal(
    await decodeTrialAddress(await mainnetSigner.getRecommendedAddress(), nodeUrls.chain),
    null,
    "a mainnet address does not decode for a trial claim",
  );
});

test("sender selection follows configuration and capture writes the send", async () => {
  const config = appConfig();
  assert.equal(createTrialSender(config), null, "no key and no capture means no trial claims");
  assert.ok(
    createTrialSender({ ...config, trialFaucetKey: `0x${"11".repeat(32)}` }),
    "an issuer key configures the chain sender",
  );
  const capturePath = join(scratchDir, "trial-capture.jsonl");
  const capture = createTrialSender({ ...config, trialCapturePath: capturePath });
  const address = await freshAddress();
  const decoded = await decodeTrialAddress(address, nodeUrls.chain);
  const sent = await capture.send({
    address,
    lockScript: decoded.lockScript,
    amountRvdBaseUnits: "10000000000",
    amountCkbBaseUnits: "17000000000",
  });
  const lines = readFileSync(capturePath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].address, address);
  assert.equal(lines[0].amountRvdBaseUnits, "10000000000");
  assert.equal(lines[0].amountCkbBaseUnits, "17000000000");
  assert.equal(lines[0].txHash, sent.txHash);
});

test("claims answer not available when no sender is configured", async () => {
  const auxDb = join(scratchDir, "rovlo-unconfigured.db");
  const aux = await startApp({ dbPath: auxDb }, null);
  try {
    const res = await call("POST", "/trial/claim", {
      body: { address: await freshAddress() },
      baseUrl: aux.base,
    });
    assert.equal(res.status, 503, JSON.stringify(res.body));
    assert.equal(res.body.error.details.reason, "trial_unavailable");
    const rows = readDb(
      (db) => db.prepare("SELECT COUNT(*) AS n FROM trial_claims").get(),
      auxDb,
    );
    assert.equal(rows.n, 0, "no reservation was burned while unconfigured");
  } finally {
    await aux.close();
  }
});

test("claim calls count against their own rate limit", async () => {
  const auxDb = join(scratchDir, "rovlo-ratelimit.db");
  const auxSender = new FakeTrialSender();
  const aux = await startApp({ dbPath: auxDb, trialClaimRateLimitPerMinute: 2 }, auxSender);
  try {
    const first = await call("POST", "/trial/claim", { body: { address: await freshAddress() }, baseUrl: aux.base });
    const second = await call("POST", "/trial/claim", { body: { address: await freshAddress() }, baseUrl: aux.base });
    const third = await call("POST", "/trial/claim", { body: { address: await freshAddress() }, baseUrl: aux.base });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(third.status, 429, "the third claim inside a minute is throttled");
    assert.equal(auxSender.calls.length, 2, "the throttled claim sent nothing");
  } finally {
    await aux.close();
  }
});
