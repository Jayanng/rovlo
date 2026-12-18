// Liquidity health checks: live-shaped fake nodes, a fake chain
// cell read, and the real backend on a scratch database. The
// figures must trace to the channel lists exactly, the public
// relay channel must list by name, fee reserve must derive only
// where it is exact, the receiving service must answer
// aggregates only, and a top-up request must record without
// clearing the alert.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { validateLiquidityResponse, validateLiquidityTopUpRecord } from "rovlo-contract";
import { routeStateFor } from "../dist/liquidity.js";

process.env.NO_PROXY = "127.0.0.1,localhost";

const PORT = 18796;
const BASE = `http://127.0.0.1:${PORT}`;
const MERCHANT = "03" + "11".repeat(32);
const SUPPLIER = "02" + "22".repeat(32);
const HUB = "03" + "33".repeat(32);
const LSP = "03" + "44".repeat(32);
const BOTTLE = "02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71";
const TENANT_A = "02" + "55".repeat(32);
const TENANT_B = "03" + "66".repeat(32);
const RVD_SCRIPT = {
  code_hash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
  hash_type: "type",
  args: "0x3317ed02a56e10fdd29bfb9bb687c9976e4eacbc59da9d4185420b8e3725370c00000000",
};
const OTHER_SCRIPT = {
  code_hash: "0x" + "77".repeat(32),
  hash_type: "type",
  args: "0x" + "88".repeat(32),
};
const hex = (baseUnits) => `0x${BigInt(baseUnits).toString(16)}`;
const whole = (amount) => BigInt(amount) * 100000000n;

function channel({ id, peer, script = null, local, remote, state = "ChannelReady", outpointSeed }) {
  return {
    channel_id: `0x${id.repeat(32)}`,
    channel_outpoint: `0x${outpointSeed.repeat(32)}00000000`,
    pubkey: peer,
    state: { state_name: state },
    enabled: true,
    is_public: true,
    local_balance: hex(local),
    remote_balance: hex(remote),
    funding_udt_type_script: script,
  };
}

const HUB_CHANNELS = [
  channel({ id: "a1", peer: BOTTLE, local: whole(399), remote: whole(151), outpointSeed: "b1" }),
  channel({ id: "a2", peer: MERCHANT, script: RVD_SCRIPT, local: whole(170), remote: whole(830), outpointSeed: "b2" }),
  channel({ id: "a3", peer: LSP, script: RVD_SCRIPT, local: 117986000000n, remote: 32014000000n, outpointSeed: "b3" }),
  channel({ id: "a4", peer: SUPPLIER, script: OTHER_SCRIPT, local: 1001000n, remote: 3999000n, outpointSeed: "b4" }),
];
const CAPACITIES = new Map([
  [`0x${"b1".repeat(32)}`, whole(750)],
  [`0x${"b2".repeat(32)}`, whole(370)],
  [`0x${"b3".repeat(32)}`, whole(370)],
  [`0x${"b4".repeat(32)}`, whole(362)],
]);
const LSP_CHANNELS = [
  channel({ id: "c1", peer: HUB, script: RVD_SCRIPT, local: 32014000000n, remote: 117986000000n, outpointSeed: "d1" }),
  channel({ id: "c2", peer: HUB, local: whole(900), remote: whole(500), outpointSeed: "d2" }),
  channel({ id: "c3", peer: TENANT_A, script: RVD_SCRIPT, local: 640000000n, remote: 9360000000n, outpointSeed: "d3" }),
  channel({ id: "c4", peer: TENANT_B, script: RVD_SCRIPT, local: whole(10), remote: whole(90), outpointSeed: "d4" }),
  channel({
    id: "c5",
    peer: TENANT_B,
    script: RVD_SCRIPT,
    local: whole(999),
    remote: whole(1),
    state: "AwaitingChannelReady",
    outpointSeed: "d5",
  }),
];

function rpcServer(handler) {
  return createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const body = JSON.parse(raw || "{}");
      const result = handler(body.method, body.params, request.headers);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result }));
    });
  });
}

function nodeServer(pubkey, channels) {
  return rpcServer((method) => {
    if (method === "node_info") {
      return {
        node_name: "fake",
        pubkey,
        chain_hash: `0x${"99".repeat(32)}`,
        peers_count: "0x1",
        channel_count: hex(channels.length),
        pending_channel_count: "0x0",
      };
    }
    if (method === "list_channels") return { channels };
    return {};
  });
}

let scratchDir;
let server;
let fakes = [];
let token;

async function listen(fake) {
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
  fakes.push(fake);
  return `http://127.0.0.1:${fake.address().port}/`;
}

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-liquidity-"));
  const merchantUrl = await listen(nodeServer(MERCHANT, []));
  const supplierUrl = await listen(nodeServer(SUPPLIER, []));
  const hubUrl = await listen(nodeServer(HUB, HUB_CHANNELS));
  const lspUrl = await listen(nodeServer(LSP, LSP_CHANNELS));
  const chainUrl = await listen(
    rpcServer((method, params) => {
      if (method !== "get_live_cell") return null;
      const capacity = CAPACITIES.get(params[0].tx_hash);
      if (capacity === undefined) return { status: "unknown", cell: null };
      return { status: "live", cell: { output: { capacity: hex(capacity) }, data: { content: "0x" } } };
    }),
  );
  const lspConfigPath = join(scratchDir, "lsp-config.yml");
  writeFileSync(lspConfigPath, "fiber: {}\n");
  server = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ROVLO_DB_PATH: join(scratchDir, "rovlo.db"),
      NO_PROXY: "127.0.0.1,localhost",
      FIBER_MERCHANT_RPC: merchantUrl,
      FIBER_SUPPLIER_RPC: supplierUrl,
      FIBER_HUB_RPC: hubUrl,
      ROVLO_LSP_RPC_URL: lspUrl,
      ROVLO_LSP_WS_URL: "ws://127.0.0.1:9/",
      ROVLO_LSP_OPERATOR_TOKEN: "test-operator-token",
      ROVLO_LSP_NODE_CONFIG: lspConfigPath,
      ROVLO_CKB_RPC_URL: chainUrl,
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
  const created = await call("POST", "/merchants", {
    name: "Liquidity Shop",
    email: "liquidity@example.com",
    password: "liquidity-pass-1",
  });
  assert.equal(created.status, 201);
  const session = await call("POST", "/auth/session", {
    email: "liquidity@example.com",
    password: "liquidity-pass-1",
  });
  assert.equal(session.status, 200);
  token = session.body.token;
});

after(async () => {
  server?.kill();
  for (const fake of fakes) await new Promise((resolve) => fake.close(resolve));
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
});

async function call(method, path, body, authToken, extraHeaders = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, body: payload };
}

test("route state thresholds are exact", () => {
  assert.equal(routeStateFor(null), "unknown");
  assert.equal(routeStateFor("50000000000"), "healthy");
  assert.equal(routeStateFor("49999999999"), "low");
  assert.equal(routeStateFor("10000000000"), "low");
  assert.equal(routeStateFor("9999999999"), "critical");
  assert.equal(routeStateFor("0"), "critical");
});

test("liquidity requires a session", async () => {
  const refused = await call("GET", "/liquidity");
  assert.equal(refused.status, 401);
  const refusedTopUp = await call("POST", "/liquidity/top-up-requests", {
    inboundBaseUnits: "640000000",
    alertLineBaseUnits: "2000000000",
    requestedTopUpBaseUnits: "5000000000",
  });
  assert.equal(refusedTopUp.status, 401);
});

test("hub channels, bottle, capacity, and reserve trace to the reads", async () => {
  const answer = await call("GET", "/liquidity", undefined, token);
  assert.equal(answer.status, 200);
  assert.deepEqual(validateLiquidityResponse(answer.body), []);
  assert.equal(answer.body.retailerAlertLineBaseUnits, "2000000000");
  const hub = answer.body.hub;
  assert.equal(hub.reachable, true);
  assert.equal(hub.channels.length, 4);
  const bottle = hub.channels.find((entry) => entry.peer === "public-relay");
  assert.ok(bottle, "the bottle channel lists as the public relay");
  assert.equal(bottle.assetCode, "CKB");
  assert.equal(bottle.outboundBaseUnits, whole(399).toString());
  assert.equal(bottle.inboundBaseUnits, whole(151).toString());
  assert.equal(bottle.ckbCapacityBaseUnits, whole(750).toString());
  assert.equal(bottle.feeReserveBaseUnits, whole(200).toString(), "750 - 399 - 151 derives exactly");
  const merchantRvd = hub.channels.find((entry) => entry.peer === "merchant");
  assert.equal(merchantRvd.assetCode, "RVD");
  assert.equal(merchantRvd.ckbCapacityBaseUnits, whole(370).toString());
  assert.equal(merchantRvd.feeReserveBaseUnits, null, "a UDT reserve split is never invented");
  const other = hub.channels.find((entry) => entry.assetCode === "other-UDT");
  assert.ok(other, "another UDT lists as itself, never as RVD");
  assert.equal(hub.ckbCapacityBaseUnits, whole(750 + 370 + 370 + 362).toString());
  assert.equal(hub.capacityChannelsRead, 4);
  assert.equal(hub.feeReserveBaseUnits, whole(200).toString());
  assert.equal(hub.feeReserveChannelsRead, 1);
  const rvdTotal = hub.totals.find((entry) => entry.assetCode === "RVD");
  assert.equal(rvdTotal.readyChannels, 2, "the other UDT stays out of RVD totals");
  assert.equal(rvdTotal.outboundBaseUnits, (whole(170) + 117986000000n).toString());
});

test("receiving service answers aggregates only and judges the hub route", async () => {
  const answer = await call("GET", "/liquidity", undefined, token);
  assert.equal(answer.status, 200);
  const service = answer.body.receivingService;
  assert.equal(service.reachable, true);
  assert.equal(service.readyChannels, 4, "the awaiting channel is not counted ready");
  const aggregateRvd = service.aggregateOutbound.find((entry) => entry.assetCode === "RVD");
  assert.equal(aggregateRvd.outboundBaseUnits, (32014000000n + 640000000n + whole(10)).toString());
  const routeRvd = service.routeToHubOutbound.find((entry) => entry.assetCode === "RVD");
  assert.equal(routeRvd.outboundBaseUnits, "32014000000");
  assert.equal(service.routeState, "low", "320.14 RVD sits under the 500 RVD alert line");
  const text = JSON.stringify(answer.body);
  for (const tenantChannel of LSP_CHANNELS.slice(2)) {
    assert.ok(!text.includes(tenantChannel.channel_id), "no tenant channel id leaves the service");
    assert.ok(!text.includes(tenantChannel.pubkey), "no tenant peer key leaves the service");
  }
});

test("a top-up request records and never clears the alert by itself", async () => {
  const answer = await call(
    "POST",
    "/liquidity/top-up-requests",
    {
      inboundBaseUnits: "640000000",
      alertLineBaseUnits: "2000000000",
      requestedTopUpBaseUnits: "5000000000",
    },
    token,
    { "Idempotency-Key": "liquidity-topup-1" },
  );
  assert.equal(answer.status, 201);
  assert.deepEqual(validateLiquidityTopUpRecord(answer.body), []);
  assert.equal(answer.body.state, "requested");
  assert.equal(answer.body.minimumToClearBaseUnits, "1360000000");
  const repeat = await call(
    "POST",
    "/liquidity/top-up-requests",
    {
      inboundBaseUnits: "640000000",
      alertLineBaseUnits: "2000000000",
      requestedTopUpBaseUnits: "5000000000",
    },
    token,
    { "Idempotency-Key": "liquidity-topup-1" },
  );
  assert.equal(repeat.body.id, answer.body.id, "a repeat with the same key returns the first record");
  const underMinimum = await call(
    "POST",
    "/liquidity/top-up-requests",
    {
      inboundBaseUnits: "640000000",
      alertLineBaseUnits: "2000000000",
      requestedTopUpBaseUnits: "1000000000",
    },
    token,
  );
  assert.equal(underMinimum.status, 400);
  const alreadyClear = await call(
    "POST",
    "/liquidity/top-up-requests",
    {
      inboundBaseUnits: "2000000000",
      alertLineBaseUnits: "2000000000",
      requestedTopUpBaseUnits: "5000000000",
    },
    token,
  );
  assert.equal(alreadyClear.status, 400);
  const wrongLine = await call(
    "POST",
    "/liquidity/top-up-requests",
    {
      inboundBaseUnits: "640000000",
      alertLineBaseUnits: "1000000000",
      requestedTopUpBaseUnits: "5000000000",
    },
    token,
  );
  assert.equal(wrongLine.status, 400);
});

test("the validator refuses an invented UDT fee reserve", async () => {
  const answer = await call("GET", "/liquidity", undefined, token);
  const broken = structuredClone(answer.body);
  broken.hub.channels.find((entry) => entry.assetCode === "RVD").feeReserveBaseUnits = "1240000000";
  assert.ok(validateLiquidityResponse(broken).length > 0);
});
