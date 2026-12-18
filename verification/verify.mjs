// Rovlo end-to-end verification.
// Runs the full product loop against the live Fiber testnet mesh:
// backend health, merchant registration, supplier advance, a sale
// paid over Fiber, supplier settlement, the receipt, then LSP
// tenant registration through the backend and a sale paid into an
// app-held channel. Every hash printed can be checked on the CKB
// testnet explorer or through the backend payments endpoint.
//
// Prerequisites: the three-node mesh and the LSP node running
// (fiber-mesh/scripts/recover.sh plus the LSP node), the backend
// built (npm run build in backend/), and a demo wallet funded with
// testnet CKB and Rovlo Dollar (see README.md).
//
// Each run is fresh by default: a new tenant, wallet, and channel
// in its own storage directory, so the proof covers clean setup
// end to end (about 3 to 5 minutes on testnet). Pass --resume to
// reuse the previous run's tenant and channel for a faster
// repeat (under a minute). An execution lock prevents two runs
// from sharing one storage directory.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ccc } from "@ckb-ccc/core";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
import { fiberlsp, FiberLspEvent } from "fiber-lsp-sdk";
import { FileStorage } from "./storage.mjs";
import { RetailerWallet, RVD } from "./wallet.mjs";

process.env.NO_PROXY = "127.0.0.1,localhost";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const BACKEND_DIR = process.env.ROVLO_BACKEND_DIR ?? join(ROOT, "backend");
const LSP_NODE_CONFIG = process.env.ROVLO_LSP_NODE_CONFIG ?? join(HERE, "lsp-node", "config.yml");
const LSP_TOKEN_FILE = process.env.ROVLO_LSP_OPERATOR_TOKEN_FILE ?? join(HERE, "lsp-node", "operator-token");
const RVD_ISSUER = process.env.ROVLO_RVD_ISSUER ?? join(HERE, "issuer.mjs");
const PORT = Number(process.env.ROVLO_VERIFY_PORT ?? 28798);
const BASE = `http://127.0.0.1:${PORT}`;
const CKB_RPC = "http://127.0.0.1:8118";
const HUB_RPC = "http://127.0.0.1:8247/";
const EXPLORER = "https://pudge.explorer.nervos.org/transaction/";
const started = Date.now();
const OPERATOR_TOKEN = readFileSync(LSP_TOKEN_FILE, "utf8").trim();
if (!OPERATOR_TOKEN) {
  console.error("ROVLO VERIFICATION: FAIL LSP operator token file is empty");
  process.exit(1);
}
const RESUME = process.argv.includes("--resume");
const RUN_STAMP = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "Z");
const STORAGE_ROOT = join(HERE, "storage");
if (existsSync(STORAGE_ROOT) && lstatSync(STORAGE_ROOT).isSymbolicLink()) {
  console.error("ROVLO VERIFICATION: FAIL storage root is a symlink");
  process.exit(1);
}
mkdirSync(STORAGE_ROOT, { recursive: true });
if (!lstatSync(STORAGE_ROOT).isDirectory()) {
  console.error("ROVLO VERIFICATION: FAIL storage root is not a directory");
  process.exit(1);
}
// One mesh-wide execution lock: balance-delta assertions read
// shared live channels, so no two runs may overlap, fresh or
// resumed.
let lockFd;
try {
  lockFd = openSync(join(STORAGE_ROOT, "verify.lock"), "wx");
} catch {
  console.error("ROVLO VERIFICATION: FAIL another verification run is in progress");
  process.exit(1);
}
process.on("exit", () => {
  try { closeSync(lockFd); rmSync(join(STORAGE_ROOT, "verify.lock"), { force: true }); } catch { /* best effort */ }
});
// Lossless integer parsing for every amount entering an
// assertion: canonical nonnegative decimal or 0x hex strings,
// safe-integer numbers, or bigints only. A JSON number that
// lost precision during parsing is rejected, never converted
// into an exact-looking integer.
function exactInteger(value, label) {
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value === "string" && /^(0x[0-9a-fA-F]+|0|[1-9][0-9]*)$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new Error(`${label} is not an exact nonnegative integer`);
}

// State reads go through an O_NOFOLLOW descriptor after a
// plain-file lstat check, and the descriptor's inode must
// match the checked entry, so a symlink or a swapped file is
// never read.
function readPlainFileSync(path) {
  const st = lstatSync(path);
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`unsafe state file: ${path}`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile() || fdStat.dev !== st.dev || fdStat.ino !== st.ino) {
      throw new Error(`state file changed while opening: ${path}`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}
// Atomic state writes bind the pathname to the written inode:
// exclusive temp creation, write and fsync through the
// descriptor, prove the temp pathname still names that exact
// inode immediately before rename, then prove the renamed
// target is the same inode. A substituted entry fails closed.
function atomicWriteBoundSync(tmp, target, text) {
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) throw new Error("unsafe temp file");
    const pathStat = lstatSync(tmp);
    if (pathStat.isSymbolicLink() || !pathStat.isFile() || pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino) {
      throw new Error("temp file was replaced before rename");
    }
    renameSync(tmp, target);
    const targetStat = lstatSync(target);
    if (targetStat.isSymbolicLink() || !targetStat.isFile() || targetStat.dev !== fdStat.dev || targetStat.ino !== fdStat.ino) {
      throw new Error("renamed target is not the file that was written");
    }
  } finally {
    closeSync(fd);
  }
}
// Fresh runs create storage/run-<stamp> and record it in
// storage/latest; --resume resolves that pointer and fails
// clearly when no resumable run exists.
let STORAGE_DIR;
if (RESUME) {
  const pointerPath = join(STORAGE_ROOT, "latest");
  if (!existsSync(pointerPath)) {
    console.error("ROVLO VERIFICATION: FAIL no previous fresh run to resume (storage/latest missing)");
    process.exit(1);
  }
  let pointer;
  try {
    pointer = readPlainFileSync(pointerPath).trim();
  } catch {
    console.error("ROVLO VERIFICATION: FAIL storage/latest is not a plain regular file");
    process.exit(1);
  }
  if (!/^run-[A-Za-z0-9TZ_-]+$/.test(pointer)) {
    console.error("ROVLO VERIFICATION: FAIL storage/latest does not name a run directory");
    process.exit(1);
  }
  STORAGE_DIR = join(STORAGE_ROOT, pointer);
  const rootReal = realpathSync(STORAGE_ROOT);
  const runStat = lstatSync(STORAGE_DIR);
  if (runStat.isSymbolicLink() || !runStat.isDirectory()) {
    console.error("ROVLO VERIFICATION: FAIL resumed run directory is not a plain directory");
    process.exit(1);
  }
  const runReal = realpathSync(STORAGE_DIR);
  if (!runReal.startsWith(rootReal + sep)) {
    console.error("ROVLO VERIFICATION: FAIL resumed storage path escapes the storage root");
    process.exit(1);
  }
  for (const name of ["state.json", "tenant.json", "wallet-key.json", "verify.db"]) {
    const candidate = join(STORAGE_DIR, name);
    if (existsSync(candidate) && lstatSync(candidate).isSymbolicLink()) {
      console.error(`ROVLO VERIFICATION: FAIL resumed state file ${name} is a symlink`);
      process.exit(1);
    }
  }
  if (!existsSync(join(STORAGE_DIR, "state.json"))) {
    console.error(`ROVLO VERIFICATION: FAIL resumable run ${STORAGE_DIR} has no state.json`);
    process.exit(1);
  }
  const recorded = JSON.parse(readPlainFileSync(join(STORAGE_DIR, "state.json")));
  if (typeof recorded.email !== "string" || !recorded.email) {
    console.error("ROVLO VERIFICATION: FAIL recorded state is incomplete; resume requires the app email");
    process.exit(1);
  }
  if (recorded.stage !== "ckb-complete" && (typeof recorded.tenantId !== "string" || !recorded.tenantId || typeof recorded.channelId !== "string" || !recorded.channelId)) {
    console.error("ROVLO VERIFICATION: FAIL recorded state is incomplete; resume past channel opening requires tenantId and channelId");
    process.exit(1);
  }
  const resumablePhases = ["ckb-complete", "channel-ready", "app-invoice-created", "app-payment-submitted", "complete"];
  if (!resumablePhases.includes(recorded.stage) || !recorded.ckbWorkflow?.saleId || !recorded.ckbWorkflow?.relationshipId) {
    console.error("ROVLO VERIFICATION: FAIL recorded state has no resumable checkpoint; start a fresh run");
    process.exit(1);
  }
  if (["app-invoice-created", "app-payment-submitted", "complete"].includes(recorded.stage)
    && (!recorded.appWorkflow?.paymentHash || !recorded.appWorkflow?.invoice || !recorded.appWorkflow?.channelId || recorded.appWorkflow?.amount !== "500000000")) {
    console.error("ROVLO VERIFICATION: FAIL recorded app workflow is incomplete");
    process.exit(1);
  }
} else {
  STORAGE_DIR = join(STORAGE_ROOT, `run-${RUN_STAMP}`);
  mkdirSync(STORAGE_DIR, { recursive: false });
  atomicWriteBoundSync(join(STORAGE_ROOT, "latest.tmp"), join(STORAGE_ROOT, "latest"), `run-${RUN_STAMP}`);
}
const redact = (text) => String(text).replaceAll(OPERATOR_TOKEN, "[redacted]");
const log = (...args) => {
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s]`, redact(args.join(" ")));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assert(cond, message) {
  if (!cond) throw new Error(`ASSERT FAILED: ${message}`);
  log(`ok: ${message}`);
}

async function api(method, path, { token, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const parsed = await res.json().catch(() => ({}));
  return { status: res.status, body: parsed };
}

async function rpc(url, method, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error).slice(0, 300)}`);
  return body.result;
}

async function waitFor(label, check, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(300);
  }
  throw new Error(`timed out waiting for ${label}`);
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
    const output = tx?.outputs[Number(exactInteger(point.index, "funding outpoint index"))];
    const data = tx?.outputs_data[Number(exactInteger(point.index, "funding outpoint index"))];
    return output && data !== undefined ? { output, data } : null;
  },
  async getLiveCell(point) {
    const result = await rpc(CKB_RPC, "get_live_cell", [point, true]);
    return result.status === "live" && result.cell ? { output: result.cell.output, data: result.cell.data.content } : null;
  },
};

function scriptToSdk(script) {
  return { code_hash: script.codeHash, hash_type: script.hashType, args: script.args };
}

async function startBackend() {
  const { spawn } = await import("node:child_process");
  mkdirSync(STORAGE_DIR, { recursive: true });
  const proc = spawn("node", ["dist/index.js"], {
    cwd: BACKEND_DIR,
    env: {
      ...process.env,
      PORT: String(PORT),
      ROVLO_DB_PATH: join(STORAGE_DIR, "verify.db"),
      ROVLO_RECONCILE_INTERVAL_MS: "200",
      ROVLO_LSP_RPC_URL: "http://127.0.0.1:8257",
      ROVLO_LSP_WS_URL: "ws://127.0.0.1:8259",
      ROVLO_LSP_OPERATOR_TOKEN: OPERATOR_TOKEN,
      ROVLO_LSP_NODE_CONFIG: LSP_NODE_CONFIG,
      NO_PROXY: "127.0.0.1,localhost",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  proc.stdout.on("data", (c) => { out += c; });
  proc.stderr.on("data", (c) => { out += c; });
  await waitFor("backend health", async () => {
    try {
      const res = await fetch(`${BASE}/health`);
      return res.ok ? res : null;
    } catch { return null; }
  }, 30000).catch(() => { throw new Error(`backend did not start: ${redact(out.slice(-400))}`); });
  return proc;
}

// Verification accounts are throwaway testnet accounts on the
// backend this script starts. Their password is generated per
// storage directory and kept in a mode 600 file inside the
// gitignored storage tree, never in the repository. Set
// ROVLO_VERIFY_PASSWORD to supply your own instead.
function accountPassword() {
  if (process.env.ROVLO_VERIFY_PASSWORD) return process.env.ROVLO_VERIFY_PASSWORD;
  const file = join(STORAGE_DIR, "account-password");
  if (existsSync(file)) return readPlainFileSync(file).trim();
  const generated = randomBytes(24).toString("base64url");
  writeFileSync(file, generated + "\n", { mode: 0o600, flag: "wx" });
  return generated;
}

async function merchant(email, name) {
  const created = await api("POST", "/merchants", { body: { name, email, password: accountPassword() } });
  if (created.status === 201) {
    const session = await api("POST", "/auth/session", { body: { email, password: accountPassword() } });
    return { merchant: created.body, token: session.body.token };
  }
  const session = await api("POST", "/auth/session", { body: { email, password: accountPassword() } });
  assert(session.status === 200, `session for ${email}`);
  const me = await api("GET", `/merchants/${session.body.merchant.id}`, { token: session.body.token });
  return { merchant: me.body, token: session.body.token };
}

const MERCHANT_RPC = "http://127.0.0.1:8227/";
const SUPPLIER_RPC = "http://127.0.0.1:8237/";
const HUB_PUBKEY = "030382ce9ccfa73dd50134cc431cb3c12b4e50d2632da29683be7849827df206ab";

async function localCkb(url) {
  const { channels } = await rpc(url, "list_channels", [{}]);
  return channels
    .filter((c) => c.pubkey === HUB_PUBKEY && !c.funding_udt_type_script)
    .reduce((sum, c) => sum + exactInteger(c.local_balance, `local balance on channel ${c.channel_id}`), 0n);
}

async function ckbChannelSet(url) {
  const { channels } = await rpc(url, "list_channels", [{}]);
  const matching = channels.filter((c) => c.pubkey === HUB_PUBKEY && !c.funding_udt_type_script);
  for (const c of matching) {
    assert(Array.isArray(c.pending_tlcs) && c.pending_tlcs.length === 0, `channel ${c.channel_id} has no pending TLCs`);
  }
  return matching.map((c) => c.channel_id).sort().join(",");
}

async function main() {
  log(`Rovlo verification (${RESUME ? "resume" : "fresh"} run, storage ${STORAGE_DIR})`);
  const backend = await startBackend();
  const hashes = {};
  try {
    const health = await api("GET", "/health");
    log(`health: ok=${health.body.ok} degraded=${health.body.degraded} nodes=${health.body.nodes.map((n) => `${n.role}:${n.reachable}`).join(", ")}`);
    assert(health.status === 200 && health.body.ok === true && health.body.degraded === false, "health answers 200 with all three Fiber nodes reachable");
    assert(health.body.nodes.every((n) => n.info?.pubkey && Array.isArray(n.channels)), "health carries per-node identity and channel state");

    const statePathEarly = join(STORAGE_DIR, "state.json");
    const writeState = (state) => {
      // Inode-bound atomic checkpoint (see atomicWriteBoundSync).
      // A leftover temp from a crashed write is removed only
      // when it is a plain regular file; a symlink at the temp
      // path is fatal, never followed.
      const tmp = `${statePathEarly}.tmp`;
      try {
        atomicWriteBoundSync(tmp, statePathEarly, JSON.stringify(state, null, 2));
      } catch (e) {
        if (e.code !== "EEXIST") {
          try { rmSync(tmp, { force: true }); } catch {}
          throw e;
        }
        const prior = lstatSync(tmp);
        if (prior.isSymbolicLink() || !prior.isFile()) throw new Error("unsafe state temp file");
        rmSync(tmp);
        atomicWriteBoundSync(tmp, statePathEarly, JSON.stringify(state, null, 2));
      }
    };
    const priorState = RESUME ? JSON.parse(readPlainFileSync(statePathEarly)) : {};
    const stamp = Date.now();
    let supplier; let retailer; let till; let rel; let sale; let settled; let detail;
    if (RESUME) {
      // Reuse the recorded workflow: re-verify the recorded
      // sale and settlement instead of creating new records.
      supplier = await merchant(priorState.ckbWorkflow.supplierEmail, "Verify Supplier");
      retailer = await merchant(priorState.ckbWorkflow.retailerEmail, "Verify Retailer");
      const saleRead = await api("GET", `/sales/${priorState.ckbWorkflow.saleId}`, { token: retailer.token });
      assert(saleRead.status === 200 && saleRead.body.status === "Paid", "recorded sale still reads Paid");
      sale = { body: saleRead.body };
      hashes.salePayment = priorState.ckbWorkflow.salePaymentHash;
      const merchantInvoice = await rpc(MERCHANT_RPC, "get_invoice", [{ payment_hash: hashes.salePayment }]);
      assert(merchantInvoice.status === "Paid", "merchant Fiber node confirms the recorded sale invoice Paid");
      const obs = await api("GET", `/obligations?relationshipId=${priorState.ckbWorkflow.relationshipId}&limit=10`, { token: retailer.token });
      settled = obs.body.items.find((o) => o.saleId === sale.body.id);
      assert(settled && settled.state === "Settled", "recorded obligation still reads Settled");
      detail = await api("GET", `/obligations/${settled.id}`, { token: supplier.token });
      hashes.settlementPayment = detail.body.settlementProof.paymentHash;
      assert(hashes.settlementPayment === priorState.ckbWorkflow.settlementPaymentHash, "recorded settlement hash matches the live proof");
      const supplierInvoice = await rpc(SUPPLIER_RPC, "get_invoice", [{ payment_hash: hashes.settlementPayment }]);
      assert(supplierInvoice.status === "Paid", "supplier Fiber node confirms the recorded settlement Paid");
      log("recorded CKB workflow re-verified on resume; no new financial records created");
    } else {
    supplier = await merchant(`verify-supplier-${stamp}@example.com`, "Verify Supplier");
    retailer = await merchant(`verify-retailer-${stamp}@example.com`, "Verify Retailer");
    till = await api("POST", `/merchants/${retailer.merchant.id}/tills`, { token: retailer.token, body: { label: "Verify till" } });
    assert(till.status === 201, "till created");
    rel = await api("POST", "/relationships", {
      token: supplier.token,
      body: { retailerId: retailer.merchant.id, terms: { cadence: "per_sale", supplierShareBps: 6000, floatProtectionBaseUnits: "0", graceDays: 3, disputeWindowHours: 48 } },
    });
    assert(rel.status === 201, "relationship created with per-sale 60 percent terms");
    const accepted = await api("POST", `/relationships/${rel.body.id}/accept`, { token: retailer.token, body: {} });
    assert(accepted.status === 200 && accepted.body.id === rel.body.id, "retailer accepted the relationship terms");
    const advance = await api("POST", "/advances", {
      token: supplier.token,
      body: { relationshipId: rel.body.id, description: "Verification stock advance", amountBaseUnits: "1000000000", asset: { code: "CKB", decimals: 8 } },
    });
    assert(advance.status === 201, "advance recorded");
    const confirmed = await api("POST", `/advances/${advance.body.id}/confirm`, { token: retailer.token, body: {} });
    assert(confirmed.status === 200 && confirmed.body.id === advance.body.id, "retailer confirmed the advance");
    log("advance of 10 CKB confirmed by the retailer");

    const SALE_AMOUNT = 500000000n;
    const SUPPLIER_SHARE_BPS = 6000n;
    const EXPECTED_OBLIGATION = (SALE_AMOUNT * SUPPLIER_SHARE_BPS) / 10000n;
    const ADVANCE_AMOUNT = 1000000000n;
    const merchantBefore = await localCkb(MERCHANT_RPC);
    const supplierBefore = await localCkb(SUPPLIER_RPC);
    const merchantChannelsBefore = await ckbChannelSet(MERCHANT_RPC);
    const supplierChannelsBefore = await ckbChannelSet(SUPPLIER_RPC);
    sale = await api("POST", "/sales", {
      token: retailer.token,
      body: { tillId: till.body.id, relationshipId: rel.body.id, amountBaseUnits: SALE_AMOUNT.toString(), asset: { code: "CKB", decimals: 8 }, paymentMethod: "fiber" },
    });
    assert(sale.status === 201, "sale created with a Fiber invoice");
    hashes.salePayment = sale.body.attempts.at(-1).paymentHash;
    log(`sale invoice payment hash: ${hashes.salePayment}`);
    let payError;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await rpc(HUB_RPC, "send_payment", [{ invoice: sale.body.invoice }]);
        payError = null;
        break;
      } catch (error) {
        payError = error;
        if (!String(error.message).includes("no path found")) throw error;
        await sleep(2000);
      }
    }
    if (payError) throw payError;
    const paid = await waitFor("sale Paid", async () => {
      const s = await api("GET", `/sales/${sale.body.id}`, { token: retailer.token });
      return s.body.status === "Paid" ? s.body : null;
    });
    log(`sale Paid at ${paid.paidAt} (recipient-side confirmation)`);
    let lastRetryAt = 0;
    settled = await waitFor("obligation Settled", async () => {
      const obs = await api("GET", `/obligations?relationshipId=${rel.body.id}&limit=10`, { token: retailer.token });
      if (obs.status !== 200 || !Array.isArray(obs.body.items)) {
        log(`obligations read not ready: status=${obs.status}`);
        await sleep(2000);
        return null;
      }
      const found = obs.body.items.find((o) => o.saleId === sale.body.id);
      if (found && found.state === "Settled") return found;
      if (found && (found.state === "Pending" || found.state === "Due") && Date.now() - lastRetryAt > 15000) {
        // Route refusals under skewed liquidity exhaust
        // background attempts; the manual retry is the product
        // path a retailer would take. Retries are spaced so the
        // run stays inside the backend rate limits.
        lastRetryAt = Date.now();
        await api("POST", `/obligations/${found.id}/retry`, { token: retailer.token, body: {} });
      }
      await sleep(1000);
      return null;
    }, 300000);
    assert(settled.amountBaseUnits === EXPECTED_OBLIGATION.toString(), `supplier obligation exactly ${EXPECTED_OBLIGATION} (60 percent of the 5 CKB sale, derived from terms)`);
    detail = await api("GET", `/obligations/${settled.id}`, { token: supplier.token });
    hashes.settlementPayment = detail.body.settlementProof.paymentHash;
    log(`settlement payment hash: ${hashes.settlementPayment}`);
    log(`settlement proof: recipient=${detail.body.settlementProof.recipientRole} amount=${detail.body.settlementProof.amountBaseUnits} preimageRevealed=${detail.body.settlementProof.preimageRevealed}`);
    assert(detail.body.settlementProof.amountBaseUnits === EXPECTED_OBLIGATION.toString() && detail.body.settlementProof.assetCode === "CKB" && detail.body.settlementProof.recipientRole === "supplier", "settlement proof binds amount, asset, and recipient");
    const allAttempts = detail.body.settlementAttempts ?? [];
    const succeeded = allAttempts.filter((a) => a.paymentHash === hashes.settlementPayment && a.status === "settled");
    assert(succeeded.length === 1, "exactly one settled settlement attempt");
    assert(allAttempts.filter((a) => a.status === "settled").length === 1, "no other settled attempts");
    for (const a of allAttempts) assert(a.status === "settled" || a.status === "failed", `attempt ${a.id} is terminal`);
    assert(/^\d+$/.test(succeeded[0].feeBaseUnits ?? "0") && String(exactInteger(succeeded[0].feeBaseUnits ?? "0", "settlement fee")) === (succeeded[0].feeBaseUnits ?? "0"), "settlement fee is a canonical non-negative integer");
    const settlementFee = exactInteger(succeeded[0].feeBaseUnits ?? "0", "settlement fee");
    assert(settlementFee >= 0n, "settlement fee is non-negative");
    // Recipient-side confirmation on the supplier node itself,
    // with exact balance conservation across the split.
    const supplierInvoice = await rpc(SUPPLIER_RPC, "get_invoice", [{ payment_hash: hashes.settlementPayment }]);
    assert(supplierInvoice.status === "Paid", "supplier Fiber node confirms the settlement invoice Paid");
    const merchantInvoice = await rpc(MERCHANT_RPC, "get_invoice", [{ payment_hash: hashes.salePayment }]);
    assert(merchantInvoice.status === "Paid", "merchant Fiber node confirms the sale invoice Paid");
    await waitFor("supplier balance settles", async () => {
      const now = await localCkb(SUPPLIER_RPC);
      return now - supplierBefore === EXPECTED_OBLIGATION ? true : null;
    }, 120000);
    const supplierAfter = await localCkb(SUPPLIER_RPC);
    assert(supplierAfter - supplierBefore === EXPECTED_OBLIGATION, `supplier channel balance increased by exactly ${EXPECTED_OBLIGATION}`);
    await waitFor("merchant balance settles", async () => {
      const now = await localCkb(MERCHANT_RPC);
      return now - merchantBefore === SALE_AMOUNT - EXPECTED_OBLIGATION - settlementFee ? true : null;
    }, 120000);
    const merchantAfter = await localCkb(MERCHANT_RPC);
    assert(merchantAfter - merchantBefore === SALE_AMOUNT - EXPECTED_OBLIGATION - settlementFee, `merchant keeps the remainder: sale ${SALE_AMOUNT} - obligation ${EXPECTED_OBLIGATION} - fee ${settlementFee}`);
    assert((await ckbChannelSet(MERCHANT_RPC)) === merchantChannelsBefore, "merchant CKB channel set unchanged during the run");
    assert((await ckbChannelSet(SUPPLIER_RPC)) === supplierChannelsBefore, "supplier CKB channel set unchanged during the run");
    const relAfter = await api("GET", `/relationships/${rel.body.id}`, { token: supplier.token });
    assert(relAfter.body.balances.totalSettled === EXPECTED_OBLIGATION.toString(), "relationship total settled matches the obligation");
    assert(relAfter.body.balances.advanceBalanceRemaining === (ADVANCE_AMOUNT - EXPECTED_OBLIGATION).toString(), `advance balance remaining exactly ${ADVANCE_AMOUNT - EXPECTED_OBLIGATION}`);
    const receipt = await api("GET", `/receipts/${sale.body.id}`, { token: retailer.token });
    assert(receipt.status === 200, "receipt readable");
    assert(receipt.body.amountBaseUnits === SALE_AMOUNT.toString() && receipt.body.paymentMethod === "fiber", "receipt binds the sale amount and payment method");
    log(`receipt: amount=${receipt.body.amountBaseUnits} fee=${receipt.body.feeBaseUnits} method=${receipt.body.paymentMethod}`);
    const paymentRead = await api("GET", `/payments/${hashes.settlementPayment}`, { token: supplier.token });
    assert(paymentRead.status === 200, "settlement payment readable through the backend payments endpoint");
    assert(paymentRead.body.paymentHash === hashes.settlementPayment && paymentRead.body.live?.invoiceStatus === "Paid", "payments endpoint reports the recipient-side Paid state for the settlement hash");
    writeState({
      ...priorState,
      stage: "ckb-complete",
      email: `verify-app-${stamp}@example.com`,
      ckbWorkflow: {
        supplierEmail: `verify-supplier-${stamp}@example.com`,
        retailerEmail: `verify-retailer-${stamp}@example.com`,
        relationshipId: rel.body.id,
        saleId: sale.body.id,
        salePaymentHash: hashes.salePayment,
        settlementPaymentHash: hashes.settlementPayment,
      },
    });
    }

    log("== app-held receiving through the LSP ==");
    const statePath = statePathEarly;
    const state = existsSync(statePath) ? JSON.parse(readPlainFileSync(statePath)) : {};
    const appMerchant = state.email
      ? await merchant(state.email, "Verify App Retailer")
      : await merchant(`verify-app-${stamp}@example.com`, "Verify App Retailer");
    if (!state.email) {
      state.email = `verify-app-${stamp}@example.com`;
      writeState(state);
    }
    const config = await api("GET", "/lsp/config", { token: appMerchant.token });
    assert(config.status === 200, "backend serves LSP network configuration generated from the node");
    const rvdAsset = config.body.network.udtAssets.find((a) => a.code === "RVD");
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
        minimumShutdownFee: exactInteger(config.body.network.minimumShutdownFeeBaseUnits, "minimum shutdown fee"),
        fundingCellDeps: config.body.network.fundingCellDeps.map((dep) => ({
          out_point: { tx_hash: dep.outPoint.txHash, index: dep.outPoint.index },
          dep_type: dep.depType,
        })),
      },
    };
    let registeredTenantId = null;
    const registration = {
      async register(params) {
        const res = await api("POST", "/lsp/registration", {
          token: appMerchant.token,
          body: {
            rootSignerPubkey: params.root_signer_pubkey,
            requestId: params.request_id,
            signedAt: params.signed_at,
            signature: params.signature,
          },
        });
        if (res.status !== 200 && res.status !== 201) throw new Error(`registration -> ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`);
        registeredTenantId = res.body.tenant.tenantId;
        log(`backend registered tenant ${res.body.tenant.tenantId}`);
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
    // Confirmation policy: approve only the operations this
    // verification plans, for this tenant, at the planned
    // amounts. Anything else is refused.
    let openChannelApprovals = 0;
    let payInvoiceApprovals = 0;
    let expectedShift = null;
    let approvedOpenOperationId = null;
    let setupInProgress = true;
    let expectedTenantId = null;
    // Signing approvals are bound to this run's tenant and to
    // channels this run owns: the recorded channel on resume,
    // the channel bound by the first signature of the single
    // approved channel opening, and the ready channel once
    // known. Every approved request id is single-use, and the
    // signer's review object must be present.
    const expectedChannelIds = new Set();
    if (state.channelId) expectedChannelIds.add(state.channelId);
    if (state.appWorkflow?.channelId) expectedChannelIds.add(state.appWorkflow.channelId);
    let openingChannelId = null;
    const approvedSignRequestIds = new Set();
    // Operation-specific signing state machine. A balance
    // transition is approved as a two-lane commitment pair:
    // the first lane chains to the settled local amount
    // through previousLocalAmount and must satisfy the active
    // operation window; the counterpart lane must carry the
    // same previous, local, and remote amounts on the other
    // forRemote lane. The settled local amount advances only
    // when both lanes of the transition are approved.
    // Windows: opening (initial funding state only), idle
    // (exact settled balances on both sides), shift (the one
    // approved 100 RVD outgoing payment plus its bounded fee,
    // anchored to the immutable balances at shift entry with
    // a cumulative debit bound and exact remote conservation
    // across the intermediate and fulfillment transitions),
    // app (the one approved 5 RVD incoming payment, anchored
    // the same way), and recovery (resume setup sync against
    // the persisted settled state only). Commitment versions
    // bind every pair: counterpart lanes share one version,
    // balance-changing transitions advance the version by
    // exactly one, and stale or repeated versions are
    // refused. Revocations are approved only against the
    // queue of approved commitment lanes awaiting revocation,
    // in order, with the review identity checked against the
    // queued version and lane. The settled balances, version,
    // pending transition, and revocation queue are persisted
    // before recovery signing is enabled; a checkpoint
    // without that state cannot authorize recovery
    // commitments. Anything else is refused.
    let signPhase = RESUME ? "recovery" : "opening";
    let lastApprovedLocal = null;
    let lastApprovedRemote = null;
    let lastVersion = 0n;
    let pendingTransition = null;
    let revocationDue = [];
    const seenRevocationMessages = new Set();
    const laneRevocationKeyHashes = new Map();
    const seenRevocationTrailers = new Set();
    const revokedStates = new Set();
    let highestRevokedVersion = 0n;
    let authorizedRevocationTerms = null;
    const revocationKeyHashByState = new Map();
    let shiftStage = null;
    let shiftStartLocal = null;
    let shiftStartRemote = null;
    let shiftDebit = null;
    let appStage = null;
    let openingPairComplete = null;
    const CHANNEL_CAPACITY = 100000000000n;
    const persistSigning = () => {
      state.signing = {
        settledLocal: lastApprovedLocal === null ? null : lastApprovedLocal.toString(),
        settledRemote: lastApprovedRemote === null ? null : lastApprovedRemote.toString(),
        lastVersion: lastVersion.toString(),
        pending: pendingTransition === null ? null : {
          stage: pendingTransition.stage,
          previousLocalAmount: pendingTransition.previousLocalAmount.toString(),
          localAmount: pendingTransition.localAmount.toString(),
          remoteAmount: pendingTransition.remoteAmount.toString(),
          version: pendingTransition.version.toString(),
          lanes: [...pendingTransition.lanes],
          kind: pendingTransition.kind,
        },
        revocationDue: revocationDue.map((d) => ({ version: d.version.toString(), lane: d.lane, expectedAmount: d.expectedAmount.toString() })),
        seenRevocationMessages: [...seenRevocationMessages],
        laneRevocationKeyHashes: [...laneRevocationKeyHashes.entries()],
        seenRevocationTrailers: [...seenRevocationTrailers],
        revokedStates: [...revokedStates],
        highestRevokedVersion: highestRevokedVersion.toString(),
        authorizedRevocationTerms,
        revocationKeyHashByState: [...revocationKeyHashByState.entries()],
      };
      writeState(state);
    };
    if (state.signing && typeof state.signing === "object") {
      const s = state.signing;
      if (typeof s.settledLocal === "string" && typeof s.settledRemote === "string") {
        lastApprovedLocal = exactInteger(s.settledLocal, "persisted settled local");
        lastApprovedRemote = exactInteger(s.settledRemote, "persisted settled remote");
        lastVersion = exactInteger(s.lastVersion ?? "0", "persisted commitment version");
      }
      if (s.pending && typeof s.pending === "object") {
        pendingTransition = {
          stage: s.pending.stage,
          previousLocalAmount: exactInteger(s.pending.previousLocalAmount, "persisted pending previous local"),
          localAmount: exactInteger(s.pending.localAmount, "persisted pending local"),
          remoteAmount: exactInteger(s.pending.remoteAmount, "persisted pending remote"),
          version: exactInteger(s.pending.version, "persisted pending version"),
          lanes: new Set(s.pending.lanes ?? []),
          kind: s.pending.kind ?? "sync",
        };
      }
      if (Array.isArray(s.revocationDue)) {
        revocationDue = s.revocationDue.map((d) => ({
          version: exactInteger(d.version, "persisted revocation version"),
          lane: d.lane === true,
          expectedAmount: exactInteger(d.expectedAmount, "persisted revocation amount"),
        }));
      }
      for (const m of s.seenRevocationMessages ?? []) seenRevocationMessages.add(m);
      for (const [lane, h] of s.laneRevocationKeyHashes ?? []) laneRevocationKeyHashes.set(lane === true, h);
      for (const t of s.seenRevocationTrailers ?? []) seenRevocationTrailers.add(t);
      for (const r of s.revokedStates ?? []) revokedStates.add(r);
      highestRevokedVersion = exactInteger(s.highestRevokedVersion ?? "0", "persisted highest revoked version");
      if (s.authorizedRevocationTerms && typeof s.authorizedRevocationTerms === "object") {
        authorizedRevocationTerms = s.authorizedRevocationTerms;
      }
      for (const [stateKey, hash] of s.revocationKeyHashByState ?? []) {
        if (typeof hash === "string" && /^[0-9a-f]{40}$/.test(hash)) revocationKeyHashByState.set(stateKey, hash);
      }
    }
    const sameRvdScript = (script) => script
      && script.code_hash === RVD.code_hash
      && script.hash_type === RVD.hash_type
      && script.args === RVD.args;
    const loadAuthorizedRevocationTerms = () => {
      if (authorizedRevocationTerms !== null) return authorizedRevocationTerms;
      // The authorized revocation output terms come from the
      // validated channel opening recorded by the SDK: the
      // local shutdown script from the approved funding
      // terms, the remote shutdown script from the opening
      // context, and the commitment output capacity derived
      // as the funding output capacity minus the exact
      // commitment fee for a transaction of this shape at
      // the agreed fee rate. Any missing or malformed term
      // refuses revocation approval.
      try {
        const stored = JSON.parse(readPlainFileSync(join(STORAGE_DIR, "tenant.json")));
        const tenantRecord = Object.values(stored.records ?? {}).find((r) => Array.isArray(r?.openings));
        const opening = (tenantRecord?.openings ?? []).find((o) => o?.info?.channelId === openingChannelId || o?.proposal?.channel_id === openingChannelId)
          ?? ((tenantRecord?.openings ?? []).length === 1 ? tenantRecord.openings[0] : null);
        if (!opening?.terms?.shutdownScript || !opening?.proposal?.opening_context?.remote_shutdown_script
          || !opening?.proposal?.unsigned_funding_tx?.outputs?.[0]) return null;
        const scriptOk = (script) => script && script.code_hash === "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8"
          && script.hash_type === "type" && /^0x[0-9a-f]{40}$/.test(script.args);
        const localShutdown = opening.terms.shutdownScript;
        const remoteShutdown = opening.proposal.opening_context.remote_shutdown_script;
        if (!scriptOk(localShutdown) || !scriptOk(remoteShutdown)) return null;
        const fundingCapacity = exactInteger(opening.proposal.unsigned_funding_tx.outputs[0].capacity, "funding output capacity");
        const feeRateRaw = opening.terms.commitmentFeeRate;
        const feeRate = exactInteger(typeof feeRateRaw === "object" ? feeRateRaw.$bigint : feeRateRaw, "commitment fee rate");
        let fundingHash = opening.fundingHash ?? null;
        if (typeof fundingHash !== "string") {
          const fundingTx = JsonRpcTransformers.transactionTo(opening.proposal.unsigned_funding_tx);
          fundingHash = fundingTx.hash();
        }
        if (!/^0x[0-9a-f]{64}$/.test(fundingHash)) return null;
        authorizedRevocationTerms = {
          localShutdown,
          remoteShutdown,
          fundingCapacity: fundingCapacity.toString(),
          commitmentFeeRate: feeRate.toString(),
          fundingHash,
          capacityByLane: {},
        };
        log(`authorized revocation terms loaded: fundingCapacity=${fundingCapacity} feeRate=${feeRate}`);
        persistSigning();
        return authorizedRevocationTerms;
      } catch {
        return null;
      }
    };
    const parseCommitmentBinding = (review, commitmentVersion, localAmount, remoteAmount) => {
      const terms = loadAuthorizedRevocationTerms();
      if (terms === null) { log("commitment binding refused: authorized terms unavailable"); return null; }
      const canonicalHex = typeof review?.canonicalContent === "string" ? review.canonicalContent.replace(/^0x/, "") : "";
      if (!/^[0-9a-fA-F]+$/.test(canonicalHex) || canonicalHex.length < 80) return null;
      const bytes = Buffer.from(canonicalHex, "hex");
      const u32 = (o) => (o + 4 <= bytes.length ? bytes.readUInt32LE(o) : -1);
      const scriptAt = (offset) => {
        const total = u32(offset);
        if (total < 53 || offset + total > bytes.length) return null;
        if (u32(offset + 4) !== 16 || u32(offset + 8) !== 48 || u32(offset + 12) !== 49) return null;
        const argsLen = u32(offset + 49);
        if (total !== 53 + argsLen) return null;
        return {
          codeHash: `0x${bytes.subarray(offset + 16, offset + 48).toString("hex")}`,
          hashType: bytes[offset + 48],
          args: bytes.subarray(offset + 53, offset + 53 + argsLen),
          total,
        };
      };
      if (u32(0) !== bytes.length || u32(4) !== 28 || u32(28) !== 0) { log(`commitment binding refused: tx header total=${u32(0)} len=${bytes.length} off=${u32(4)} ver=${u32(28)}`); return null; }
      const inputsAt = u32(16);
      const outputsAt = u32(20);
      const outputsDataAt = u32(24);
      if (inputsAt <= 0 || outputsAt <= inputsAt || outputsDataAt <= outputsAt) { log(`commitment binding refused: offsets in=${inputsAt} out=${outputsAt} data=${outputsDataAt}`); return null; }
      // Exhaustive molecule boundaries: the cell-deps and
      // header-deps vectors sit between the version field
      // and the inputs, each exactly filling its span; the
      // inputs vector ends where the outputs begin; the
      // single output fills its vector; the outputs-data
      // vector ends at the final byte. No trailing or
      // unaccounted bytes can hide inside the signed
      // transaction.
      const cellDepsAt = u32(8);
      const headerDepsAt = u32(12);
      if (cellDepsAt !== 32 || headerDepsAt < cellDepsAt + 4 || inputsAt < headerDepsAt + 4) return null;
      if (cellDepsAt + 4 + u32(cellDepsAt) * 37 !== headerDepsAt) return null;
      if (headerDepsAt + 4 + u32(headerDepsAt) * 32 !== inputsAt) return null;
      if (u32(inputsAt) !== 1) { log(`commitment binding refused: input count=${u32(inputsAt)}`); return null; }
      if (inputsAt + 4 + 44 !== outputsAt) return null;
      const inputAt = inputsAt + 4;
      if (inputAt + 44 > bytes.length || bytes.readBigUInt64LE(inputAt) !== 0n) return null;
      const outpointHash = `0x${bytes.subarray(inputAt + 8, inputAt + 40).toString("hex")}`;
      if (outpointHash !== terms.fundingHash || u32(inputAt + 40) !== 0) { log(`commitment binding refused: outpoint=${outpointHash}:${u32(inputAt + 40)} funding=${terms.fundingHash}`); return null; }
      if (u32(outputsAt + 4) !== 8) return null;
      const outputAt = outputsAt + 8;
      const outputTotal = u32(outputAt);
      if (u32(outputAt + 4) !== 16 || u32(outputAt + 8) !== 24) return null;
      const capacity = bytes.readBigUInt64LE(outputAt + 16);
      if (capacity <= 0n || capacity >= exactInteger(terms.fundingCapacity, "funding output capacity")) return null;
      const lock = scriptAt(outputAt + 24);
      const template = fiberLsp.network.commitmentLock;
      if (lock === null || lock.codeHash !== template.code_hash || lock.hashType !== 1 || template.hash_type !== "type") { log(`commitment binding refused: lock=${lock?.codeHash}/${lock?.hashType} template=${template.code_hash}/${template.hash_type}`); return null; }
      if (lock.args.length !== 58) { log(`commitment binding refused: lock args len=${lock.args.length}`); return null; }
      const trailer = lock.args.subarray(20, 36).toString("hex");
      if (!/^01000000000100a000000000000000[0-9a-f]{2}$/.test(trailer)) { log(`commitment binding refused: trailer=${trailer}`); return null; }
      if (BigInt(parseInt(trailer.slice(-2), 16)) !== commitmentVersion) { log(`commitment binding refused: trailer version=${trailer.slice(-2)} reviewed=${commitmentVersion}`); return null; }
      const keyHash = lock.args.subarray(0, 20).toString("hex");
      const shutdownHash = lock.args.subarray(36, 56).toString("hex");
      if (shutdownHash === keyHash) return null;
      const typeAt = outputAt + u32(outputAt + 12);
      if (typeAt !== outputAt + 24 + lock.total) return null;
      const typeScript = scriptAt(typeAt);
      if (typeScript === null || typeScript.codeHash !== RVD.code_hash || typeScript.hashType !== 1
        || `0x${typeScript.args.toString("hex")}` !== RVD.args) return null;
      if (typeAt + typeScript.total !== outputAt + outputTotal) return null;
      if (outputsAt + u32(outputsAt) !== outputsDataAt) return null;
      if (outputAt + outputTotal !== outputsDataAt) return null;
      if (outputsDataAt + u32(outputsDataAt) !== bytes.length) return null;
      if (u32(outputsDataAt) !== 28) return null;
      if (u32(outputsDataAt + 4) !== 8 || u32(outputsDataAt + 8) !== 16) return null;
      const dataAmount = bytes.readBigUInt64LE(outputsDataAt + 12) + (bytes.readBigUInt64LE(outputsDataAt + 20) << 64n);
      // The output data carries the channel total. The
      // reviewed local plus remote sum equals it when no
      // TLC is in flight and falls short by the in-flight
      // amount during intermediate transitions, so the
      // binding requires the exact total and a sum that
      // never exceeds it; the stage rules pin the exact
      // split for every transition kind.
      if (dataAmount !== CHANNEL_CAPACITY || localAmount + remoteAmount > dataAmount) { log(`commitment binding refused: dataAmount=${dataAmount} local+remote=${localAmount + remoteAmount}`); return null; }
      const messageHex = typeof review.signingMessage === "string" ? review.signingMessage.replace(/^0x/, "").toLowerCase() : "";
      if (!/^[0-9a-f]{64}$/.test(messageHex)) return null;
      // The MuSig2 signing message for a commitment
      // transaction is the CKB transaction hash of the raw
      // transaction molecule: recomputing it locally binds
      // the signature to these exact bytes.
      const txHash = ccc.hashCkb(bytes).replace(/^0x/, "").toLowerCase();
      if (messageHex !== txHash) {
        log(`commitment sighash mismatch: signingMessage=${messageHex} txHash=${txHash}`);
        return null;
      }
      // Binding rests on the recomputation above, not on
      // the review's contentHash field: that value is
      // signer-internal metadata whose algorithm the SDK
      // does not expose (verified 2026-12-08: it equals
      // neither the CKB hash nor SHA-256 of the canonical
      // bytes, of the sighash preimage, or of the full
      // transaction molecule). What binds the signature
      // to the reviewed amounts is that the signing
      // message equals the transaction hash recomputed
      // locally from the exact bytes decoded here, so the
      // signature can only ever cover this transaction:
      // this funding outpoint, this commitment lock, this
      // version, this total. The contentHash format check
      // in reviewOk remains as a completeness requirement
      // only.
      return { capacity, keyHash, lockArgs: lock.args.toString("hex") };
    };
    const confirmPolicy = async (request) => {
      const kind = request.kind;
      if (kind === "sign") {
        // Signing is approved only for this run's tenant, on a
        // channel this run owns, with a fresh request id and
        // the signer's review object present. During the single
        // approved channel opening, the first signature binds
        // the opening channel id and every later signature
        // must name that same channel; the ready channel is
        // then asserted to be the bound one. A fresh setup has
        // no channel, so no signature can be approved there.
        const requestId = request.details?.requestId;
        const review = request.details?.review;
        const tenantOk = (expectedTenantId !== null && request.tenantId === expectedTenantId)
          || (setupInProgress && typeof state.tenantId === "string" && request.tenantId === state.tenantId);
        let channelOk = typeof request.channelId === "string" && expectedChannelIds.has(request.channelId);
        if (!channelOk && openChannelApprovals === 1 && openingChannelId === null
          && typeof request.channelId === "string" && request.channelId.length > 0) {
          openingChannelId = request.channelId;
          channelOk = true;
        }
        if (!channelOk && openingChannelId !== null && request.channelId === openingChannelId) {
          channelOk = true;
        }
        const requestOk = typeof requestId === "string" && /^0x[0-9a-f]{64}$/.test(requestId) && !approvedSignRequestIds.has(requestId);
        // The signer's review must be complete and clean: a
        // content hash, a named intent, a commitment whose
        // amounts are exact integers inside this channel's
        // funded capacity, and no warnings. Anything missing
        // or flagged is refused.
        const exactAmount = (value) => {
          if (typeof value === "bigint") return value;
          if (typeof value === "string" && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(value)) return BigInt(value);
          if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
          return null;
        };
        const commitment = review?.commitment;
        const localAmount = commitment ? exactAmount(commitment.localAmount) : null;
        const remoteAmount = commitment ? exactAmount(commitment.remoteAmount) : null;
        const previousLocalAmount = commitment ? exactAmount(commitment.previousLocalAmount) : null;
        const commitmentVersion = commitment ? exactAmount(commitment.version) : null;
        const forRemote = commitment && typeof commitment === "object" ? commitment.forRemote : null;
        const commitmentOk = commitment !== null && typeof commitment === "object"
          && localAmount !== null && remoteAmount !== null && previousLocalAmount !== null
          && commitmentVersion !== null && commitmentVersion >= 0n
          && typeof forRemote === "boolean"
          && localAmount >= 0n && remoteAmount >= 0n && previousLocalAmount >= 0n
          && localAmount + remoteAmount <= CHANNEL_CAPACITY
          && previousLocalAmount <= CHANNEL_CAPACITY;
        // The signer reports warnings as a JSON-encoded array
        // string; accept only a present, empty warning set in
        // either encoding. Absent warning evidence is
        // incomplete and refused.
        let warningsOk = false;
        if (Array.isArray(review?.warnings)) warningsOk = review.warnings.length === 0;
        if (typeof review?.warnings === "string") {
          try {
            const parsed = JSON.parse(review.warnings);
            warningsOk = Array.isArray(parsed) && parsed.length === 0;
          } catch { warningsOk = false; }
        }
        // Two signing intents belong to this verification:
        // commitment transactions, validated against the
        // active operation window, and revocations of prior
        // commitment states on the same bound channel, which
        // carry no new commitment amounts. Any other intent is
        // refused.
        let transitionOk = false;
        let commitmentBinding = null;
        let startsTransition = false;
        let completesTransition = false;
        let transitionKind = null;
        let revocationInfo = "";
        let revocationKeyHash = null;
        let revocationTrailer = null;
        let due = null;
        let dueFromQueue = false;
        if (review?.intent === "CommitmentTransaction" && commitmentOk) {
          // The review is bound to the actual signing payload
          // before any amount is trusted: the canonical
          // content must decode as the commitment raw
          // transaction spending this channel's funding
          // outpoint, carrying the exact RVD output whose
          // data amount equals the reviewed local plus
          // remote total, locked by the network commitment
          // lock with the 58-byte argument layout whose
          // version byte equals the reviewed version, and
          // the signing message must equal the CKB sighash
          // recomputed locally from those exact bytes. Any
          // mismatch refuses the signature.
          commitmentBinding = parseCommitmentBinding(review, commitmentVersion, localAmount, remoteAmount);
          // Counterpart lanes bind by amounts and version: a
          // pending transition completes only on the other
          // lane carrying the same previous, local, and remote
          // amounts at the same commitment version.
          const samePending = pendingTransition !== null
            && pendingTransition.previousLocalAmount === previousLocalAmount
            && pendingTransition.localAmount === localAmount
            && pendingTransition.remoteAmount === remoteAmount
            && pendingTransition.version === commitmentVersion
            && !pendingTransition.lanes.has(forRemote)
            && !revokedStates.has(`${commitmentVersion}/${forRemote}`);
          if (samePending && commitmentBinding !== null) {
            transitionOk = true;
            completesTransition = true;
            transitionKind = pendingTransition.kind;
          } else if (pendingTransition === null && lastApprovedLocal !== null
            && previousLocalAmount === lastApprovedLocal && commitmentBinding !== null) {
            const nextVersion = commitmentVersion === lastVersion + 1n;
            // A sync establishes exactly the next version
            // with unchanged balances: repeated, skipped, and
            // already revoked versions are refused, and the
            // predecessor it queues for revocation is the
            // established settled version.
            const syncVersion = nextVersion && !revokedStates.has(`${commitmentVersion}/${forRemote}`);
            const exactSync = localAmount === lastApprovedLocal && remoteAmount === lastApprovedRemote && syncVersion;
            if (signPhase === "idle" || signPhase === "recovery") {
              // Idle and recovery approve only an exact sync
              // of the settled balances on both sides. Recovery
              // additionally requires the persisted settled
              // state loaded above; without it lastApprovedLocal
              // is null and no commitment can start here.
              transitionOk = exactSync;
              transitionKind = "sync";
            } else if (signPhase === "shift") {
              if (shiftStage === "awaiting-intermediate" && nextVersion
                && lastApprovedLocal === shiftStartLocal && lastApprovedRemote === shiftStartRemote) {
                const debit = lastApprovedLocal - localAmount;
                transitionOk = debit >= 10000000000n && debit <= 10100000000n
                  && remoteAmount === shiftStartRemote;
                transitionKind = "shift-intermediate";
              } else if (shiftStage === "awaiting-fulfillment" && nextVersion) {
                transitionOk = localAmount === lastApprovedLocal
                  && remoteAmount === shiftStartRemote + shiftDebit;
                transitionKind = "shift-fulfillment";
              } else if (shiftStage === "complete") {
                transitionOk = exactSync;
                transitionKind = "sync";
              }
            } else if (signPhase === "app") {
              if (appStage === "awaiting-intermediate" && nextVersion) {
                transitionOk = (localAmount === lastApprovedLocal && remoteAmount === lastApprovedRemote - 500000000n)
                  || (localAmount === lastApprovedLocal + 500000000n && remoteAmount === lastApprovedRemote - 500000000n);
                transitionKind = localAmount === lastApprovedLocal ? "app-intermediate" : "app-fulfillment";
              } else if (appStage === "awaiting-fulfillment" && nextVersion) {
                transitionOk = localAmount === lastApprovedLocal + 500000000n
                  && remoteAmount === lastApprovedRemote;
                transitionKind = "app-fulfillment";
              } else if (appStage === "complete") {
                transitionOk = exactSync;
                transitionKind = "sync";
              }
            }
            startsTransition = transitionOk;
          } else if (pendingTransition === null && signPhase === "opening"
            && lastApprovedLocal === null && commitmentBinding !== null) {
            transitionOk = openChannelApprovals === 1
              && previousLocalAmount === CHANNEL_CAPACITY
              && localAmount === CHANNEL_CAPACITY && remoteAmount === 0n
              && commitmentVersion === 1n;
            transitionKind = "opening";
            startsTransition = transitionOk;
          }
        } else if (review?.intent === "Revocation") {
          // A revocation is approved only for the oldest
          // queued predecessor state awaiting revocation, in
          // order: approving a commitment lane at version v
          // queues exactly the revocation of version v-1 on
          // that lane, with the settled local amount of the
          // revoked state recorded. The review's canonical
          // content is the signer's molecule-encoded
          // revocation payload, validated field by field: the
          // signing message must equal the CKB hash of the
          // canonical bytes (the signature binds exactly
          // these bytes), the commitment output table must
          // carry a secp256k1 shutdown script and this
          // channel's exact RVD type script, the payload
          // amount must equal the channel funding total, the
          // revocation key hash must match the queued lane's
          // recorded key hash (and differ from the other
          // lane's), and the trailer and signing message must
          // be fresh. An empty queue,
          // malformed content, a mismatched amount, or a
          // replayed revocation is refused.
          due = revocationDue[0] ?? null;
          dueFromQueue = due !== null;
          const canonical = review.canonicalContent;
          let structureOk = false;
          let amountOk = false;
          let freshOk = false;
          let laneKeyOk = false;
          let messageBound = false;
          let revokedAmount = null;
          let outputCapacity = null;
          let shutdownScript = null;
          let termsOk = false;
          if (typeof canonical === "string" && typeof review.signingMessage === "string") {
            const hexText = canonical.replace(/^0x/, "");
            if (/^[0-9a-fA-F]+$/.test(hexText) && hexText.length % 2 === 0 && hexText.length >= 16) {
              const bytes = Buffer.from(hexText, "hex");
              const u32le = (offset) => bytes.readUInt32LE(offset);
              const scriptAt = (offset) => {
                const total = u32le(offset);
                if (offset + total > bytes.length || total < 53) return null;
                if (u32le(offset + 4) !== 16 || u32le(offset + 8) !== 48 || u32le(offset + 12) !== 49) return null;
                const argsLen = u32le(offset + 49);
                if (total !== 53 + argsLen) return null;
                return {
                  codeHash: `0x${bytes.subarray(offset + 16, offset + 48).toString("hex")}`,
                  hashType: bytes[offset + 48],
                  args: `0x${bytes.subarray(offset + 53, offset + 53 + argsLen).toString("hex")}`,
                  total,
                };
              };
              const tableTotal = u32le(0);
              if (tableTotal <= bytes.length && u32le(4) === 16 && u32le(8) === 24) {
                const shutdown = scriptAt(24);
                const typeOffset = u32le(12);
                const typeScript = scriptAt(typeOffset);
                if (shutdown && typeScript && typeOffset === 24 + shutdown.total && typeOffset + typeScript.total === tableTotal) {
                  outputCapacity = bytes.readBigUInt64LE(16);
                  shutdownScript = shutdown;
                  const shutdownOk = shutdown.codeHash === "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8"
                    && shutdown.hashType === 1 && /^0x[0-9a-f]{40}$/.test(shutdown.args);
                  const typeOk = typeScript.codeHash === RVD.code_hash
                    && typeScript.hashType === 1 && typeScript.args === RVD.args;
                  const tail = bytes.subarray(tableTotal);
                  if (shutdownOk && typeOk && tail.length === 56 && tail.readUInt32LE(0) === 16) {
                    revokedAmount = tail.readBigUInt64LE(4) + (tail.readBigUInt64LE(12) << 64n);
                    revocationKeyHash = tail.subarray(20, 40).toString("hex");
                    revocationTrailer = tail.subarray(40, 56).toString("hex");
                    structureOk = true;
                  }
                }
              }
              const messageHex = review.signingMessage.replace(/^0x/, "").toLowerCase();
              // As on the commitment path, binding is the
              // recomputed CKB hash of the exact decoded
              // payload bytes; the signer-internal
              // contentHash algorithm is not exposed and
              // carries no approval weight.
              messageBound = ccc.hashCkb(bytes).replace(/^0x/, "").toLowerCase() === messageHex;
              // The payload amount is the channel funding
              // total. The revocation key hash is constant
              // per lane across versions, so it binds the
              // lane: the first revocation for a lane records
              // it, later revocations on that lane must match
              // it, and the two lanes must differ. The
              // trailer and signing message must be fresh, so
              // a replayed revocation is refused.
              amountOk = revokedAmount !== null && revokedAmount === CHANNEL_CAPACITY;
              // The trailer's final byte carries the revoked
              // commitment version, and its fixed prefix binds
              // the payload layout. An incoming payment
              // revokes the current settled state before the
              // replacement commitment lanes are signed, so in
              // the app window a revocation of the settled
              // version, or of the peer-established next
              // version awaiting its commitment lanes, on a
              // known lane is queued by the transition itself.
              // Each version and lane revokes at most once.
              let trailerVersion = null;
              if (revocationTrailer !== null && /^01000000000100a000000000000000[0-9a-f]{2}$/.test(revocationTrailer)) {
                trailerVersion = BigInt(parseInt(revocationTrailer.slice(-2), 16));
              }
              if (due === null && signPhase === "app" && trailerVersion !== null
                && (trailerVersion === lastVersion || trailerVersion === lastVersion + 1n)
                && revocationKeyHash !== null) {
                const laneEntry = [false, true]
                  .map((lane) => [lane, revocationKeyHashByState.get(`${trailerVersion}/${lane}`) ?? revocationKeyHashByState.get(`${lastVersion}/${lane}`)])
                  .find(([, h]) => h === revocationKeyHash);
                if (laneEntry && !revokedStates.has(`${trailerVersion}/${laneEntry[0]}`)) {
                  due = { version: trailerVersion, lane: laneEntry[0], expectedAmount: lastApprovedLocal };
                  dueFromQueue = false;
                }
              }
              if (due !== null && trailerVersion !== due.version) {
                structureOk = false;
              }
              if (due !== null && revocationKeyHash !== null) {
                // The key hash must equal the hash recorded
                // from the approved commitment lock for this
                // version and lane. For the peer-established
                // next version in the app window, whose lanes
                // this verifier never approved, the hash must
                // equal the lane hash recorded from the
                // highest approved version below it. An absent
                // record rejects the revocation; the hash is
                // never accepted from the revocation itself.
                let recorded = revocationKeyHashByState.get(`${due.version}/${due.lane}`);
                if (recorded === undefined && due.version === lastVersion + 1n) {
                  recorded = revocationKeyHashByState.get(`${lastVersion}/${due.lane}`);
                }
                const otherRecorded = revocationKeyHashByState.get(`${due.version}/${!due.lane}`)
                  ?? revocationKeyHashByState.get(`${lastVersion}/${!due.lane}`);
                laneKeyOk = recorded !== undefined && recorded === revocationKeyHash
                  && (otherRecorded === undefined || otherRecorded !== revocationKeyHash);
              }
              if (due !== null && shutdownScript !== null && outputCapacity !== null) {
                const terms = loadAuthorizedRevocationTerms();
                if (terms !== null) {
                  // The forRemote lane's commitment output pays
                  // the local shutdown script after its delay;
                  // the local lane's pays the remote shutdown
                  // script. Each lane is bound to its own
                  // authorized script from the opening context.
                  const expected = due.lane === true ? terms.localShutdown : terms.remoteShutdown;
                  const laneCapacity = terms.capacityByLane?.[String(due.lane)];
                  termsOk = shutdownScript.codeHash === expected.code_hash
                    && shutdownScript.hashType === 1 && expected.hash_type === "type"
                    && shutdownScript.args === expected.args
                    && typeof laneCapacity === "string"
                    && outputCapacity === exactInteger(laneCapacity, "authorized revocation output capacity");
                }
              }
              freshOk = revocationTrailer !== null && due !== null
                && !seenRevocationTrailers.has(`${due.lane}:${revocationTrailer}`)
                && !revokedStates.has(`${due.version}/${due.lane}`)
                && !seenRevocationMessages.has(messageHex);
            }
          }
          transitionOk = due !== null && structureOk && messageBound && amountOk && laneKeyOk && freshOk && termsOk;
          revocationInfo = ` revocation=due:${due ? `${due.version}/${due.lane}` : "none"},amount:${revokedAmount},capacity:${outputCapacity},shutdownArgs:${shutdownScript?.args ?? "none"},keyHash:${revocationKeyHash},trailer:${revocationTrailer},structureOk:${structureOk},messageBound:${messageBound},amountOk:${amountOk},laneKeyOk:${laneKeyOk},freshOk:${freshOk},termsOk:${termsOk}`;
        }
        const reviewOk = review !== null && typeof review === "object"
          && typeof review.contentHash === "string" && /^(0x)?[0-9a-f]{64}$/.test(review.contentHash)
          && transitionOk
          && warningsOk;
        const ok = tenantOk && channelOk && requestOk && reviewOk;
        if (ok) {
          approvedSignRequestIds.add(requestId);
          if (review.intent === "CommitmentTransaction") {
            // Record the authorized revocation output capacity
            // for this lane from the commitment transaction
            // itself: the sighash preimage carries the witness
            // length, the raw transaction size follows from
            // the molecule layout with the configured cell
            // deps, and the output capacity is the funding
            // capacity minus the exact commitment fee at the
            // agreed rate. A later revocation on this lane
            // must carry exactly this capacity.
            {
              const terms = loadAuthorizedRevocationTerms();
              if (terms !== null && commitmentBinding !== null) {
                const stateKey = `${commitmentVersion}/${forRemote}`;
                const priorHash = revocationKeyHashByState.get(stateKey);
                if (priorHash === undefined) {
                  revocationKeyHashByState.set(stateKey, commitmentBinding.keyHash);
                  log(`revocation key hash recorded: state=${stateKey} keyHash=${commitmentBinding.keyHash} lockArgs=${commitmentBinding.lockArgs}`);
                } else if (priorHash !== commitmentBinding.keyHash) {
                  revocationKeyHashByState.set(stateKey, "conflict");
                  log(`revocation key hash conflict: state=${stateKey} recorded=${priorHash} computed=${commitmentBinding.keyHash}`);
                }
                const prior = terms.capacityByLane[String(forRemote)];
                if (prior === undefined) {
                  terms.capacityByLane[String(forRemote)] = commitmentBinding.capacity.toString();
                  log(`authorized revocation capacity recorded: lane=${forRemote} capacity=${commitmentBinding.capacity}`);
                } else if (prior !== commitmentBinding.capacity.toString()) {
                  log(`authorized revocation capacity conflict: lane=${forRemote} recorded=${prior} computed=${commitmentBinding.capacity}`);
                  terms.capacityByLane[String(forRemote)] = "conflict";
                }
              }
            }
            // Approving a lane above version 1 queues exactly
            // one revocation: the predecessor state at
            // version-1 on that lane, in approval order. The
            // opening version has no predecessor to revoke.
            if (commitmentVersion > 1n && commitmentVersion - 1n <= lastVersion && !revokedStates.has(`${commitmentVersion - 1n}/${forRemote}`)) {
              revocationDue.push({
                version: commitmentVersion - 1n,
                lane: forRemote,
                expectedAmount: lastApprovedLocal,
              });
            }
            if (startsTransition) {
              pendingTransition = {
                stage: signPhase,
                previousLocalAmount,
                localAmount,
                remoteAmount,
                version: commitmentVersion,
                lanes: new Set([forRemote]),
                kind: transitionKind,
              };
            } else if (completesTransition) {
              pendingTransition.lanes.add(forRemote);
            }
            if (pendingTransition !== null && pendingTransition.lanes.size === 2) {
              const done = pendingTransition;
              lastApprovedLocal = done.localAmount;
              lastApprovedRemote = done.remoteAmount;
              lastVersion = done.version;
              pendingTransition = null;
              if (done.kind === "opening") {
                openingPairComplete = { channelId: openingChannelId, version: done.version };
              } else if (done.kind === "shift-intermediate") {
                shiftDebit = shiftStartLocal - done.localAmount;
                shiftStage = "awaiting-fulfillment";
              } else if (done.kind === "shift-fulfillment") {
                shiftStage = "complete";
              } else if (done.kind === "app-intermediate") {
                appStage = "awaiting-fulfillment";
              } else if (done.kind === "app-fulfillment") {
                appStage = "complete";
              }
            }
            persistSigning();
          } else if (review.intent === "Revocation") {
            const consumed = dueFromQueue ? revocationDue.shift() : due;
            seenRevocationTrailers.add(`${consumed.lane}:${revocationTrailer}`);
            revokedStates.add(`${consumed.version}/${consumed.lane}`);
            if (consumed.version > highestRevokedVersion) highestRevokedVersion = consumed.version;
            seenRevocationMessages.add(review.signingMessage.replace(/^0x/, "").toLowerCase());
            persistSigning();
          }
        }
        const commitmentKeys = review?.commitment && typeof review.commitment === "object" ? Object.keys(review.commitment).sort().join(",") : "none";
        log(`sdk confirmation: sign tenant=${request.tenantId} channel=${request.channelId} requestId=${requestId} intent=${review?.intent} warnings=${JSON.stringify(review?.warnings)?.slice(0, 120)} commitment=${commitmentKeys} amounts=local:${localAmount},remote:${remoteAmount},prev:${previousLocalAmount} lane=${forRemote} version=${commitmentVersion} contentHash=${typeof review?.contentHash === "string" ? `${review.contentHash.slice(0, 10)}..len${review.contentHash.length}` : typeof review?.contentHash} checks=tenant:${tenantOk},channel:${channelOk},request:${requestOk},commitment:${commitmentOk},review:${reviewOk} approved=${ok} settled=local:${lastApprovedLocal},remote:${lastApprovedRemote},version:${lastVersion},due:${revocationDue.length}${revocationInfo}`);
        return ok;
      }
      if (kind === "openChannel") {
        const terms = request.details.terms;
        const ok = openChannelApprovals === 0
          && request.tenantId === expectedTenantId
          && sameRvdScript(terms.udtTypeScript)
          && terms.fundingAmount === 100000000000n
          && terms.remoteFundingAmount === 0n;
        if (ok) {
          openChannelApprovals += 1;
          approvedOpenOperationId = request.operationId ?? null;
        }
        log(`sdk confirmation: openChannel tenant=${request.tenantId} funding=${terms.fundingAmount} remote=${terms.remoteFundingAmount} approved=${ok}`);
        return ok;
      }
      if (kind === "payInvoice") {
        const ok = payInvoiceApprovals === 0
          && expectedShift !== null
          && request.tenantId === expectedTenantId
          && request.channelId === expectedShift.channelId
          && request.details.invoice.paymentHash === expectedShift.paymentHash
          && request.details.amount === 10000000000n
          && request.details.feeBudget <= 100000000n;
        if (ok) payInvoiceApprovals += 1;
        log(`sdk confirmation: payInvoice amount=${request.details.amount} hash=${request.details.invoice.paymentHash} approved=${ok}`);
        return ok;
      }
      log(`sdk confirmation: refusing unexpected kind ${kind}`);
      return false;
    };
    const lsp = new fiberlsp({
      storage: new FileStorage(join(STORAGE_DIR, "tenant.json")),
      chain,
      requestTimeoutMs: 180000,
      onConfirm: confirmPolicy,
    });
    const tenant = await lsp.setup({ fiberLsp, registration, ...(state.tenantId ? { tenantId: state.tenantId } : {}) });
    setupInProgress = false;
    expectedTenantId = tenant.tenantId;
    assert(tenant.ready, "tenant ready through backend registration");
    if (!RESUME) {
      assert(registeredTenantId !== null && tenant.tenantId === registeredTenantId, "fresh run created and owns its tenant through this registration");
    } else if (state.tenantId) {
      assert(tenant.tenantId === state.tenantId, "resumed tenant matches the stored tenant id");
    } else {
      // Resume from a checkpoint taken before tenant creation
      // (ckb-complete): the tenant is created by this run's
      // registration, ownership is proven the same way as a
      // fresh run, and the new identity is persisted below
      // before any channel work proceeds.
      assert(registeredTenantId !== null && tenant.tenantId === registeredTenantId, "resumed run created and owns its tenant through this registration");
      signPhase = "opening";
    }
    if (state.tenantId !== tenant.tenantId) {
      state.tenantId = tenant.tenantId;
      writeState(state);
    }
    const client = lsp.createClient(tenant.tenantId);
    client.on(FiberLspEvent.Error, (e) => log("sdk error:", redact(String(e?.message ?? e).slice(0, 200))));
    let channel = (await client.listChannels()).find((c) => c.ready && c.channelId) ?? null;
    if (!channel) {
      const wallet = new RetailerWallet({
        keyFile: join(STORAGE_DIR, "wallet-key.json"),
        ckbRpcUrl: CKB_RPC,
        remoteLock: scriptToSdk(config.body.fundingTerms.defaultFundingLockScript),
        remoteRvdAmount: rvdAsset.autoAcceptAmountBaseUnits,
      });
      // The wallet may release its funding signature only
      // after the SDK signer has validated the opening
      // context (including the funding lock aggregation
      // against the approved channel keys) and this policy
      // has approved both opening commitment lanes at the
      // exact opening balances and version for the bound
      // channel. The wallet checks this proof at signing
      // time, binding its signature to the verified opening.
      wallet.openingCommitmentProof = () => openingPairComplete !== null
        && openingPairComplete.channelId === openingChannelId
        && openingPairComplete.version === 1n
        && openChannelApprovals === 1
        && lastApprovedLocal === CHANNEL_CAPACITY
        && lastApprovedRemote === 0n;
      const address = await wallet.address();
      log(`demo wallet: ${address}`);
      const lock = await wallet.lockScript();
      const cells = await rpc(CKB_RPC, "get_cells", [{ script: lock, script_type: "lock", filter: { script: RVD, output_data_len_range: ["0x10", "0x11"] } }, "asc", "0x10"]);
      if (!(cells.objects?.length > 0)) {
        const claim = await fetch("https://faucet-api.nervos.org/claim_events", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ claim_event: { address_hash: address, amount: "10000" } }),
        });
        log(`faucet claim status: ${claim.status}`);
        const transfer = execFileSync("node", [RVD_ISSUER, "transfer", address, "3000"], { encoding: "utf8" });
        log(`RVD transfer: ${transfer.trim().split("\n").slice(-2).join(" | ")}`);
        await waitFor("wallet funded", async () => {
          const now = await rpc(CKB_RPC, "get_cells", [{ script: lock, script_type: "lock", filter: { script: RVD, output_data_len_range: ["0x10", "0x11"] } }, "asc", "0x10"]);
          return now.objects?.length > 0 ? true : null;
        }, 300000);
      }
      // Wait until the wallet holds enough CKB capacity for the
      // funding transaction; the faucet claim lands a few
      // testnet blocks after the RVD transfer.
      await waitFor("wallet CKB capacity", async () => {
        const now = await rpc(CKB_RPC, "get_cells", [{ script: lock, script_type: "lock" }, "asc", "0x64"]);
        const capacity = (now.objects ?? []).reduce((sum, c) => sum + exactInteger(c.output.capacity, "wallet cell capacity"), 0n);
        return capacity >= 40000000000n ? true : null;
      }, 300000);
      let opening = null;
      for (let attempt = 1; attempt <= 6 && !opening; attempt += 1) {
        try { opening = await client.openChannel({ wallet }); } catch (error) {
          log(`openChannel attempt ${attempt} interrupted: ${String(error?.message ?? error).slice(0, 160)}`);
          await sleep(15000);
        }
      }
      if (opening?.needsWallet) await client.openChannel({ wallet });
      channel = await waitFor("channel ready", async () => {
        const chans = await client.listChannels();
        return chans.find((c) => c.ready && c.channelId) ?? null;
      }, 600000);
    }
    log(`app-held channel ready: ${channel.channelId} local=${channel.localBalance} remote=${channel.remoteBalance}`);
    assert(openingChannelId === null || openingChannelId === channel.channelId, "ready channel is the channel bound by the approved opening signatures");
    expectedChannelIds.add(channel.channelId);
    // Signing window moves to idle: the ready channel's local
    // balance must equal the settled approved local amount.
    // A recovery sync may end with one lane of a transition
    // approved; the live ready channel must then carry that
    // transition's local amount before it becomes the settled
    // sync point. With no approved transition at all, the
    // live channel balance is the resume sync point.
    if (pendingTransition !== null) {
      // A one-lane pending transition is completed only by
      // approval of its missing counterpart lane under the
      // exact version and amount checks in the confirmation
      // policy. Live balances corroborate the pending state
      // but never complete it: matching balances do not
      // prove the signing pair finished. Recovery waits for
      // the counterpart approval and fails closed if it
      // cannot be obtained.
      assert(channel.localBalance === pendingTransition.localAmount, "ready channel local balance equals the pending approved commitment local amount");
      assert(channel.remoteBalance === pendingTransition.remoteAmount, "ready channel remote balance equals the pending approved commitment remote amount");
      await waitFor("pending transition counterpart lane approval", async () => {
        await client.listChannels().catch(() => null);
        return pendingTransition === null ? true : null;
      }, 180000);
      assert(channel.localBalance === lastApprovedLocal && channel.remoteBalance === lastApprovedRemote, "completed pending transition settled balances equal the ready channel balances");
    } else if (lastApprovedLocal === null) {
      // No approved transition and no persisted signing state:
      // only a run that opened its channel through the
      // approved opening may adopt balances here, and that
      // opening always completes its pair first. A resume
      // checkpoint without persisted signing state cannot
      // establish a settled baseline from live reads alone.
      assert(!RESUME || !state.channelId, "resume checkpoint carries persisted signing state");
      assert(openingPairComplete !== null, "opening commitment pair completed before balance adoption");
      lastApprovedLocal = channel.localBalance;
      lastApprovedRemote = channel.remoteBalance;
      persistSigning();
    }
    assert(channel.localBalance === lastApprovedLocal, "ready channel local balance equals the settled approved commitment local amount");
    assert(channel.remoteBalance === lastApprovedRemote, "ready channel remote balance equals the settled approved commitment remote amount");
    signPhase = "idle";
    hashes.channelId = channel.channelId;
    if (RESUME && state.channelId) {
      assert(channel.channelId === state.channelId, "resumed channel matches the recorded channel id");
    }
    if (RESUME && !state.channelId) {
      // Channel created during this resumed run: ownership is
      // proven by the approved opening binding above, and the
      // new channel id is persisted immediately below.
      assert(openingChannelId === channel.channelId, "resumed run opened its channel through the approved opening");
    }
    if (state.channelId !== channel.channelId) {
      state.channelId = channel.channelId;
      state.stage = "channel-ready";
      writeState(state);
    }
    const refreshed = await lsp.setup({ tenantId: tenant.tenantId, fiberLsp, registration, refresh: true });
    log(`credential refreshed: ${refreshed.credentialStatus}`);
    channel = (await client.listChannels()).find((c) => c.channelId === channel.channelId);
    if (channel.remoteBalance < 1000000000n) {
      const SHIFT_AMOUNT = 10000000000n; // 100 RVD
      const localBeforeShift = channel.localBalance;
      const lspChannels = async () => {
        const res = await fetch("http://127.0.0.1:8257/", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPERATOR_TOKEN}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "list_channels", params: [{}] }),
        });
        const body = await res.json();
        if (body.error) throw new Error(`lsp list_channels: ${redact(JSON.stringify(body.error).slice(0, 200))}`);
        return body.result.channels;
      };
      const lspSideBefore = (await lspChannels()).find((c) => c.channel_id === channel.channelId);
      assert(lspSideBefore, "LSP node sees the app-held channel");
      const lspLocalBefore = exactInteger(lspSideBefore.local_balance, "LSP tenant channel local balance");
      const hubLspChannel = async () => {
        const { channels } = await rpc(HUB_RPC, "list_channels", [{}]);
        const matches = channels.filter((c) => c.pubkey === "036e4fd67676e0f36ad09b6e6625fb131676f097aba0ee0e0fe99c9e1866aa6d65" && c.funding_udt_type_script?.args === RVD.args && c.funding_udt_type_script?.code_hash === RVD.code_hash && c.funding_udt_type_script?.hash_type === RVD.hash_type);
        assert(matches.length === 1, "hub sees exactly one RVD channel with the LSP node");
        const found = matches[0];
        return exactInteger(found.local_balance, `local balance on channel ${found.channel_id}`);
      };
      const hubTowardLspBefore = await hubLspChannel();
      const hubInvoice = await rpc(HUB_RPC, "new_invoice", [{ amount: "0x2540be400", currency: "Fibt", description: "Verification first outgoing payment", expiry: "0xe10", udt_type_script: RVD }]);
      const shiftHash = hubInvoice.invoice.data.payment_hash;
      expectedShift = { channelId: channel.channelId, paymentHash: shiftHash };
      // Anchor the shift window to the immutable settled
      // balances at entry; cumulative debits are judged
      // against this starting point, never re-anchored.
      shiftStartLocal = lastApprovedLocal;
      shiftStartRemote = lastApprovedRemote;
      shiftDebit = null;
      shiftStage = "awaiting-intermediate";
      assert(shiftStartLocal === channel.localBalance && shiftStartRemote === channel.remoteBalance, "shift window anchors equal the ready channel balances");
      signPhase = "shift";
      const shift = await client.payInvoice({ channelId: channel.channelId, invoice: hubInvoice.invoice_address, maxFee: 100000000n });
      assert(payInvoiceApprovals === 1, "exactly one scoped payInvoice confirmation was approved");
      let shiftDone = shift;
      const deadline = Date.now() + 300000;
      while (!shiftDone.complete && Date.now() < deadline) {
        await sleep(3000);
        shiftDone = await client.getPayment({ paymentHash: shiftHash, direction: "outgoing" });
      }
      assert(shiftDone.complete && shiftDone.status === "Success", "first outgoing payment created receiving capacity");
      const hubInvoiceRead = await rpc(HUB_RPC, "get_invoice", [{ payment_hash: shiftHash }]);
      assert(hubInvoiceRead.status === "Paid", "hub confirms the shift invoice Paid");
      channel = (await client.listChannels()).find((c) => c.channelId === channel.channelId);
      const shiftFee = localBeforeShift - channel.localBalance - SHIFT_AMOUNT;
      assert(shiftFee >= 0n && shiftFee <= 100000000n, `tenant local decrease is the shift amount plus a bounded fee (${shiftFee})`);
      const lspLocalAfter = exactInteger((await lspChannels()).find((c) => c.channel_id === channel.channelId).local_balance, "LSP tenant channel local balance");
      assert(lspLocalAfter - lspLocalBefore === SHIFT_AMOUNT + shiftFee, `LSP side of the tenant channel increased by exactly shift plus fee (${SHIFT_AMOUNT + shiftFee})`);
      const hubTowardLspAfter = await waitFor("hub shift delta settles", async () => {
        const now = await hubLspChannel();
        return now - hubTowardLspBefore === SHIFT_AMOUNT ? now : null;
      }, 120000);
      assert(hubTowardLspAfter - hubTowardLspBefore === SHIFT_AMOUNT, `hub received exactly ${SHIFT_AMOUNT} on its LSP channel`);
      assert(channel.remoteBalance >= 1000000000n, "receiving capacity now covers the app sale");
      log(`balances after shift: local=${channel.localBalance} remote=${channel.remoteBalance} shiftFee=${shiftFee}`);
      assert(pendingTransition === null, "shift settlement leaves no pending commitment transition");
      assert(shiftStage === "complete", "shift commitment transitions completed both stages");
      assert(channel.localBalance === lastApprovedLocal, "post-shift local balance equals the settled approved commitment local amount");
      assert(channel.remoteBalance === lastApprovedRemote, "post-shift remote balance equals the settled approved commitment remote amount");
      assert(lastApprovedLocal === shiftStartLocal - SHIFT_AMOUNT - shiftFee, "settled local equals shift start minus amount and fee");
      assert(lastApprovedRemote === shiftStartRemote + SHIFT_AMOUNT + shiftFee, "settled remote equals shift start plus amount and fee");
      signPhase = "idle";
    }
    const localBefore = channel.localBalance;
    const remoteBefore = channel.remoteBalance;
    assert(typeof remoteBefore === "bigint", "tenant remote balance before the app payment is an exact integer");
    const lspChannelsForApp = async () => {
      const res = await fetch("http://127.0.0.1:8257/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPERATOR_TOKEN}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "list_channels", params: [{}] }),
      });
      const body = await res.json();
      if (body.error) throw new Error(`lsp list_channels: ${redact(JSON.stringify(body.error).slice(0, 200))}`);
      return body.result.channels;
    };
    const exactRvdChannel = (channels, pubkey, label) => {
      const matches = channels.filter((c) => c.pubkey === pubkey
        && c.funding_udt_type_script?.args === RVD.args
        && c.funding_udt_type_script?.code_hash === RVD.code_hash
        && c.funding_udt_type_script?.hash_type === RVD.hash_type);
      assert(matches.length === 1, `${label}: exactly one channel carries the exact RVD script`);
      return matches[0];
    };
    const hubLspLocal = async () => {
      const { channels } = await rpc(HUB_RPC, "list_channels", [{}]);
      const found = exactRvdChannel(channels, "036e4fd67676e0f36ad09b6e6625fb131676f097aba0ee0e0fe99c9e1866aa6d65", "hub sees its RVD channel with the LSP node");
      return exactInteger(found.local_balance, `local balance on channel ${found.channel_id}`);
    };
    const recordedApp = RESUME ? state.appWorkflow : null;
    if (recordedApp?.paymentHash) {
      appStage = "awaiting-intermediate";
      signPhase = "app";
      // Resume continues the recorded app workflow; it never
      // creates a second invoice. A recorded invoice with no
      // hub payment record is submitted once; a submitted
      // payment is waited to Paid. Conservation is re-asserted
      // from the persisted pre-payment snapshots.
      assert(recordedApp.channelId === channel.channelId, "recorded app workflow channel matches the resumed channel");
      assert(recordedApp.amount === "500000000", "recorded app workflow amount is 5 RVD");
      // Conservation evidence is mandatory on resume: a recorded
      // app workflow without its pre-payment snapshots cannot be
      // re-verified and is rejected, never treated as a legacy
      // checkpoint that may skip the balance checks.
      const snap = recordedApp.snapshots;
      assert(snap && typeof snap === "object", "recorded app workflow carries pre-payment snapshots");
      for (const field of ["tenantLocalBefore", "tenantRemoteBefore", "hubBefore", "lspTenantBefore", "lspHubBefore"]) {
        assert(typeof snap[field] === "string" && /^-?[0-9]+$/.test(snap[field]), `recorded snapshot ${field} is an exact integer string`);
      }
      let hubRecord = await rpc(HUB_RPC, "get_payment", [{ payment_hash: recordedApp.paymentHash }]).catch(() => null);
      if (!hubRecord) {
        await rpc(HUB_RPC, "send_payment", [{ invoice: recordedApp.invoice }]);
        state.stage = "app-payment-submitted";
        writeState(state);
        log("recorded app invoice submitted on resume (no prior payment record)");
      }
      const recordedIncoming = await waitFor("recorded app payment Paid", async () => {
        const pmt = await client.getPayment({ paymentHash: recordedApp.paymentHash, direction: "incoming" }).catch(() => null);
        return pmt && pmt.complete && pmt.status === "Paid" ? pmt : null;
      }, 300000);
      assert(recordedIncoming.amount === 500000000n, "recorded app payment amount exactly 5 RVD");
      hubRecord = await rpc(HUB_RPC, "get_payment", [{ payment_hash: recordedApp.paymentHash }]);
      assert(hubRecord.status === "Success", "recorded app payment reads Success on the hub");
      assert(/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(hubRecord.fee), "recorded app payment fee is a canonical hex integer");
      const recordedFee = exactInteger(hubRecord.fee, "recorded app payment fee");
      assert(recordedFee >= 0n, "recorded app payment fee is non-negative");
      {
        const tenantNow = (await client.listChannels()).find((c) => c.channelId === channel.channelId);
        assert(tenantNow.localBalance - exactInteger(snap.tenantLocalBefore, "recorded tenant snapshot") === 500000000n, "resumed app payment: tenant delta exactly 5 RVD from the recorded snapshot");
        assert(exactInteger(snap.tenantRemoteBefore, "recorded tenant remote snapshot") - tenantNow.remoteBalance === 500000000n, "resumed app payment: tenant remote decreased by exactly 5 RVD from the recorded snapshot");
        assert(tenantNow.localBalance + tenantNow.remoteBalance === exactInteger(snap.tenantLocalBefore, "recorded tenant snapshot") + exactInteger(snap.tenantRemoteBefore, "recorded tenant remote snapshot"), "resumed app payment: tenant local plus remote total preserved");
        const hubNow = await hubLspLocal();
        assert(exactInteger(snap.hubBefore, "recorded hub snapshot") - hubNow === 500000000n + recordedFee, "resumed app payment: hub delta exactly amount plus fee");
        const lspTenantNow = exactInteger((await lspChannelsForApp()).find((c) => c.channel_id === channel.channelId).local_balance, "LSP tenant channel local balance");
        assert(exactInteger(snap.lspTenantBefore, "recorded LSP tenant snapshot") - lspTenantNow === 500000000n, "resumed app payment: LSP tenant-side delta exactly the amount");
        const lspHubNow = exactInteger(exactRvdChannel(await lspChannelsForApp(), HUB_PUBKEY, "LSP sees its RVD channel with the hub").local_balance, "LSP hub channel local balance");
        assert(lspHubNow - exactInteger(snap.lspHubBefore, "recorded LSP hub snapshot") === 500000000n + recordedFee, "resumed app payment: LSP hub-side delta exactly amount plus fee");
        assert(pendingTransition === null, "recorded app payment leaves no pending commitment transition");
        // The incoming transition is settled by the SDK Paid
        // record plus the exact tenant, hub, and LSP deltas
        // above; the tenant signer approvals for it are the
        // revocations of the prior states. Pin the settled
        // local amount to the proven live balance.
        lastApprovedLocal = exactInteger(snap.tenantLocalBefore, "recorded tenant snapshot") + 500000000n;
        lastApprovedRemote = exactInteger(snap.tenantRemoteBefore, "recorded tenant remote snapshot") - 500000000n;
        assert(tenantNow.localBalance === lastApprovedLocal && tenantNow.remoteBalance === lastApprovedRemote, "resumed app payment: live balances equal the proven settled state");
        if (highestRevokedVersion > lastVersion) lastVersion = highestRevokedVersion;
        appStage = "complete";
        persistSigning();
        signPhase = "idle";
      }
      hashes.appSalePayment = recordedApp.paymentHash;
      log("recorded app workflow re-verified on resume; no new invoice created");
    } else {
    const hubBeforeApp = await hubLspLocal();
    const lspChannelSetBefore = (await lspChannelsForApp()).map((c) => `${c.channel_id}:${c.funding_udt_type_script ? `${c.funding_udt_type_script.code_hash}/${c.funding_udt_type_script.hash_type}/${c.funding_udt_type_script.args}` : "CKB"}`).sort().join(",");
    const hubChannelSetBefore = (await rpc(HUB_RPC, "list_channels", [{}])).channels.map((c) => `${c.channel_id}:${c.funding_udt_type_script ? `${c.funding_udt_type_script.code_hash}/${c.funding_udt_type_script.hash_type}/${c.funding_udt_type_script.args}` : "CKB"}`).sort().join(",");
    const lspTenantBeforeApp = exactInteger((await lspChannelsForApp()).find((c) => c.channel_id === channel.channelId).local_balance, "LSP tenant channel local balance");
    const lspHubBeforeApp = exactInteger(exactRvdChannel(await lspChannelsForApp(), HUB_PUBKEY, "LSP sees its RVD channel with the hub").local_balance, "LSP hub channel local balance");
    const { invoice } = await client.createInvoice({ channelId: channel.channelId, amount: 500000000n });
    const { paymentHash } = client.parseInvoice(invoice);
    hashes.appSalePayment = paymentHash;
    state.stage = "app-invoice-created";
    state.appWorkflow = {
      channelId: channel.channelId, invoice, paymentHash, amount: "500000000",
      snapshots: {
        tenantLocalBefore: localBefore.toString(),
        tenantRemoteBefore: remoteBefore.toString(),
        hubBefore: hubBeforeApp.toString(),
        lspTenantBefore: lspTenantBeforeApp.toString(),
        lspHubBefore: lspHubBeforeApp.toString(),
      },
    };
    writeState(state);
    log(`app sale invoice payment hash: ${paymentHash}`);
    appStage = "awaiting-intermediate";
    signPhase = "app";
    await rpc(HUB_RPC, "send_payment", [{ invoice }]);
    state.stage = "app-payment-submitted";
    writeState(state);
    const incoming = await waitFor("recipient-side Paid", async () => {
      const p = await client.getPayment({ paymentHash, direction: "incoming" }).catch(() => null);
      return p && p.complete && p.status === "Paid" ? p : null;
    }, 300000);
    log(`incoming payment: status=${incoming.status} complete=${incoming.complete} amount=${incoming.amount}`);
    assert(incoming.amount === 500000000n, "incoming payment amount exactly 5 RVD");
    const afterSale = (await client.listChannels()).find((c) => c.channelId === channel.channelId);
    assert(afterSale.localBalance - localBefore === 500000000n, "app-held balance increased by exactly 5 RVD");
    assert(remoteBefore - afterSale.remoteBalance === 500000000n, "tenant remote balance decreased by exactly 5 RVD");
    assert(afterSale.localBalance + afterSale.remoteBalance === localBefore + remoteBefore, "tenant local plus remote total preserved across the app payment");
    const hubPayment = await rpc(HUB_RPC, "get_payment", [{ payment_hash: paymentHash }]);
    assert(hubPayment.status === "Success", "hub payment Success");
    assert(typeof hubPayment.fee === "string" && /^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(hubPayment.fee), "hub payment fee is a canonical hex integer");
    const appFee = exactInteger(hubPayment.fee, "app payment fee");
    assert(appFee >= 0n, "hub payment fee is non-negative");
    const hubAfterApp = await hubLspLocal();
    assert(hubBeforeApp - hubAfterApp === 500000000n + appFee, `hub side decreased by exactly amount plus fee (${500000000n + appFee})`);
    const lspTenantAfterApp = exactInteger((await lspChannelsForApp()).find((c) => c.channel_id === channel.channelId).local_balance, "LSP tenant channel local balance");
    assert(lspTenantBeforeApp - lspTenantAfterApp === 500000000n, "LSP tenant-channel side decreased by exactly the payment amount");
    const lspHubAfterApp = exactInteger(exactRvdChannel(await lspChannelsForApp(), HUB_PUBKEY, "LSP sees its RVD channel with the hub").local_balance, "LSP hub channel local balance");
    assert(lspHubAfterApp - lspHubBeforeApp === 500000000n + appFee, "LSP hub-channel side increased by amount plus fee");
    const conservation = (hubAfterApp - hubBeforeApp) + (afterSale.localBalance - localBefore)
      + (lspTenantAfterApp - lspTenantBeforeApp) + (lspHubAfterApp - lspHubBeforeApp);
    assert(conservation === 0n, "app payment conserves across hub, tenant, and both LSP channel sides");
    log(`app payment conservation: hub delta=${hubAfterApp - hubBeforeApp} tenant delta=${afterSale.localBalance - localBefore} fee=${appFee}`);
    assert(pendingTransition === null, "app payment settlement leaves no pending commitment transition");
    if (lastApprovedLocal !== afterSale.localBalance) {
      // No app commitment pair was approved for this incoming
      // transition; the tenant signer approvals were the
      // revocations of the prior states. The settled local
      // amount advances only now, after the SDK Paid record,
      // the hub Success record, the exact tenant delta, and
      // full conservation have all been proven.
      assert(lastApprovedLocal === localBefore, "app incoming settlement reconciles against the pre-payment settled local amount");
      assert(lastApprovedRemote === remoteBefore, "app incoming settlement reconciles against the pre-payment settled remote amount");
      lastApprovedLocal = localBefore + 500000000n;
      lastApprovedRemote = remoteBefore - 500000000n;
      // The replacement commitment version is the version
      // after the highest revoked state: revoking the
      // peer-established next version advances the settled
      // version baseline to it, so no later sync can sign
      // at or below a revoked version.
      if (highestRevokedVersion > lastVersion) lastVersion = highestRevokedVersion;
      appStage = "complete";
      persistSigning();
    }
    assert(afterSale.localBalance === lastApprovedLocal, "post-app-payment local balance equals the settled approved local amount");
    assert(afterSale.remoteBalance === lastApprovedRemote, "post-app-payment remote balance equals the settled approved remote amount");
    signPhase = "idle";
    state.appWorkflow = { ...state.appWorkflow, tenantLocalAfter: afterSale.localBalance.toString(), fee: appFee.toString() };
    writeState(state);
    const lspChannelSetAfter = (await lspChannelsForApp()).map((c) => `${c.channel_id}:${c.funding_udt_type_script ? `${c.funding_udt_type_script.code_hash}/${c.funding_udt_type_script.hash_type}/${c.funding_udt_type_script.args}` : "CKB"}`).sort().join(",");
    const hubChannelSetAfter = (await rpc(HUB_RPC, "list_channels", [{}])).channels.map((c) => `${c.channel_id}:${c.funding_udt_type_script ? `${c.funding_udt_type_script.code_hash}/${c.funding_udt_type_script.hash_type}/${c.funding_udt_type_script.args}` : "CKB"}`).sort().join(",");
    assert(lspChannelSetAfter === lspChannelSetBefore, "LSP channel set unchanged during the app payment");
    assert(hubChannelSetAfter === hubChannelSetBefore, "hub channel set unchanged during the app payment");
    }

    const lspChannelInfo = await fetch("http://127.0.0.1:8257/", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPERATOR_TOKEN}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "list_channels", params: [{}] }),
    }).then((r) => r.json());
    const tenantChannel = lspChannelInfo.result.channels.find((c) => c.channel_id === channel.channelId);
    log("== verify these yourself ==");
    log(`sale payment (backend): GET ${BASE}/payments/${hashes.salePayment}`);
    log(`settlement payment (backend): GET ${BASE}/payments/${hashes.settlementPayment}`);
    log(`app sale payment hash: ${hashes.appSalePayment}`);
    log(`app-held channel id: ${hashes.channelId}`);
    log(`RVD issuance transaction: ${EXPLORER}0x9f2c96b493a96ef601506d627a5782ff9838347fc3dfb0e6e63973809ed5325c`);
    if (tenantChannel?.channel_outpoint) {
      const txHash = tenantChannel.channel_outpoint.split(":")[0].replace(/0{64}$/, "").slice(0, 66);
      log(`channel funding transaction: ${EXPLORER}${txHash}`);
    }
    writeState({ ...JSON.parse(readPlainFileSync(statePath)), stage: "complete" });
    log(`elapsed: ${((Date.now() - started) / 1000).toFixed(1)}s`);
    log("ROVLO VERIFICATION: PASS");
  } finally {
    backend.kill("SIGKILL");
  }
  process.exit(0);
}

main().catch((error) => {
  console.error(`ROVLO VERIFICATION: FAIL ${redact(error.message)}`);
  process.exit(1);
});
