import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import * as ccc from "@ckb-ccc/core";
process.env.NO_PROXY = "127.0.0.1,localhost";
const PORT = 18795, BASE = `http://127.0.0.1:${PORT}`;
let dir, server;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "rovlo-wallet-"));
  server = spawn("node", ["dist/index.js"], { env: { ...process.env, PORT: String(PORT), ROVLO_DB_PATH: join(dir, "db.sqlite") }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${BASE}/config`)).ok) return; } catch {} await new Promise(r => setTimeout(r, 100)); }
  throw new Error("backend did not start");
});
after(() => { server?.kill(); rmSync(dir, { recursive: true, force: true }); });
async function call(method, path, body, token) {
  const r = await fetch(BASE + path, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
function signer() { return new ccc.SignerCkbPrivateKey(new ccc.ClientPublicTestnet(), "0x" + randomBytes(32).toString("hex")); }
async function proof(s, purpose, token) {
  const ch = await call("POST", purpose === "link" ? "/auth/wallet/link-challenge" : "/auth/wallet/challenge", { purpose }, token);
  assert.equal(ch.status, 200);
  const sig = await s.signMessage(ch.body.message);
  return { challengeId: ch.body.challengeId, address: await s.getRecommendedAddress(), signature: { signature: sig.signature, identity: sig.identity, signType: sig.signType } };
}
test("wallet sign-in creates shop, repeats to same shop, replay refused", async () => {
  const s = signer();
  const p = await proof(s, "signin");
  const first = await call("POST", "/auth/wallet/verify", { ...p, name: "Wallet Shop" });
  assert.equal(first.status, 200); assert.equal(first.body.merchant.name, "Wallet Shop"); assert.ok(first.body.token);
  const replay = await call("POST", "/auth/wallet/verify", p);
  assert.equal(replay.status, 401);
  const second = await call("POST", "/auth/wallet/verify", await proof(s, "signin"));
  assert.equal(second.body.merchant.id, first.body.merchant.id);
});
test("wallet links to email shop and conflict refused", async () => {
  const email = `w${Date.now()}@example.com`;
  await call("POST", "/merchants", { name: "Email Shop", email, password: "password-123" });
  const session = await call("POST", "/auth/session", { email, password: "password-123" });
  const s = signer();
  const linked = await call("POST", "/auth/wallet/link", await proof(s, "link", session.body.token), session.body.token);
  assert.equal(linked.status, 200); assert.equal(linked.body.wallets.length, 1);
  const viaWallet = await call("POST", "/auth/wallet/verify", await proof(s, "signin"));
  assert.equal(viaWallet.body.merchant.id, session.body.merchant.id);
  const email2 = `x${Date.now()}@example.com`;
  await call("POST", "/merchants", { name: "Other", email: email2, password: "password-123" });
  const session2 = await call("POST", "/auth/session", { email: email2, password: "password-123" });
  const conflict = await call("POST", "/auth/wallet/link", await proof(s, "link", session2.body.token), session2.body.token);
  assert.equal(conflict.status, 409);
});
