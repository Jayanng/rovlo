// Public proof page checks for the Rovlo backend.
//
// Anyone holding a Fiber payment hash can read its stored record
// and recipient status without signing in, the way anyone holding
// a transaction hash can open an explorer. No names or account
// detail leave through this route.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.NO_PROXY = "127.0.0.1,localhost";

const PORT = 18796;
const BASE = `http://127.0.0.1:${PORT}`;
const HASH = "0x" + "ab".repeat(32);

let scratchDir;
let server;

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-proof-"));
  server = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ROVLO_DB_PATH: join(scratchDir, "rovlo.db"),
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
  // Seed one settled keysend record the proof page must find.
  execFileSync("python3", ["-c", `
import sqlite3, json, sys
db = sqlite3.connect(sys.argv[1])
db.execute(
  "INSERT INTO keysend_payouts (id, relationship_id, target_pubkey, amount_base_units, asset_json, payment_hash, status, fee_base_units, created_at, updated_at, sent_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  ("key_test", "rel_test", "02" + "11" * 32, "1000000", json.dumps({"code": "RVD", "decimals": 8}),
   sys.argv[2], "Success", "1000", "2026-12-15T00:00:00Z", "2026-12-15T00:00:00Z", "2026-12-15T00:00:00Z"),
)
db.commit()
`, join(scratchDir, "rovlo.db"), HASH]);
});

after(() => {
  server?.kill();
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
});

test("a stored payment hash answers publicly with its record", async () => {
  const response = await fetch(`${BASE}/proof/${HASH}`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.paymentHash, HASH);
  assert.equal(body.kind, "Keysend payout");
  assert.equal(body.amountBaseUnits, "1000000");
  assert.equal(body.assetCode, "RVD");
  assert.equal(body.feeBaseUnits, "1000");
  assert.equal(body.storedStatus, "Success");
  // Nothing personal rides along.
  assert.equal(body.relationshipId, undefined);
  assert.equal(body.targetPubkey, undefined);
});

test("an unknown hash answers not found, a malformed one is refused", async () => {
  const unknown = await fetch(`${BASE}/proof/0x${"cd".repeat(32)}`);
  assert.equal(unknown.status, 404);
  const bad = await fetch(`${BASE}/proof/not-a-hash`);
  assert.equal(bad.status, 400);
});
