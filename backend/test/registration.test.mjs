import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import * as ccc from "@ckb-ccc/core";
process.env.NO_PROXY = "127.0.0.1,localhost";
const PORT = 18796, BASE = `http://127.0.0.1:${PORT}`;
let dir, server;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "rovlo-registration-"));
  server = spawn("node", ["dist/index.js"], { env: { ...process.env, PORT: String(PORT), ROVLO_DB_PATH: join(dir, "db.sqlite") }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${BASE}/config`)).ok) return; } catch {} await new Promise(r => setTimeout(r, 100)); }
  throw new Error("backend did not start");
});
after(() => { server?.kill(); rmSync(dir, { recursive: true, force: true }); });
async function call(method, path, body, token) {
  const r = await fetch(BASE + path, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

test("supplier and shop owner registration store their side and detail", async () => {
  const stamp = Date.now();
  const supplier = await call("POST", "/merchants", {
    name: "Ada Wholesale", ownerName: "Ada", email: `sup${stamp}@example.com`, password: "password-123",
    accountRole: "supplier", supplies: "Rice and oil", shopLocation: "Ignored for a supplier",
  });
  assert.equal(supplier.status, 201);
  assert.equal(supplier.body.accountRole, "supplier");
  assert.equal(supplier.body.supplies, "Rice and oil");
  assert.equal(supplier.body.shopLocation, null);

  const shop = await call("POST", "/merchants", {
    name: "Ada Stores", ownerName: "Ada", email: `shop${stamp}@example.com`, password: "password-123",
    accountRole: "shop", shopLocation: "Yaba, Lagos", supplies: "Ignored for a shop",
  });
  assert.equal(shop.status, 201);
  assert.equal(shop.body.accountRole, "shop");
  assert.equal(shop.body.shopLocation, "Yaba, Lagos");
  assert.equal(shop.body.supplies, null);

  // Sign-in carries the stored side back, and asks nothing.
  const session = await call("POST", "/auth/session", { email: `sup${stamp}@example.com`, password: "password-123" });
  assert.equal(session.status, 200);
  assert.equal(session.body.merchant.accountRole, "supplier");
  const profile = await call("GET", `/merchants/${supplier.body.id}`, null, session.body.token);
  assert.equal(profile.body.accountRole, "supplier");
  assert.equal(profile.body.supplies, "Rice and oil");

  // An unnamed side is refused, never guessed.
  const bad = await call("POST", "/merchants", {
    name: "No Side", email: `bad${stamp}@example.com`, password: "password-123", accountRole: "both",
  });
  assert.equal(bad.status, 400);

  // Older callers without the choice still register, side null.
  const legacy = await call("POST", "/merchants", {
    name: "Legacy Shop", email: `legacy${stamp}@example.com`, password: "password-123",
  });
  assert.equal(legacy.status, 201);
  assert.equal(legacy.body.accountRole, null);
});

test("wallet registration stores the chosen side once", async () => {
  const s = new ccc.SignerCkbPrivateKey(new ccc.ClientPublicTestnet(), "0x" + randomBytes(32).toString("hex"));
  async function proof() {
    const ch = await call("POST", "/auth/wallet/challenge", { purpose: "signin" });
    assert.equal(ch.status, 200);
    const sig = await s.signMessage(ch.body.message);
    return { challengeId: ch.body.challengeId, address: await s.getRecommendedAddress(), signature: { signature: sig.signature, identity: sig.identity, signType: sig.signType } };
  }
  const first = await call("POST", "/auth/wallet/verify", {
    ...(await proof()), name: "Wallet Wholesale", accountRole: "supplier", supplies: "Drinks",
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.merchant.accountRole, "supplier");
  assert.equal(first.body.merchant.supplies, "Drinks");

  // Signing in again with the other side named does not move it.
  const second = await call("POST", "/auth/wallet/verify", {
    ...(await proof()), name: "Renamed", accountRole: "shop", shopLocation: "Elsewhere",
  });
  assert.equal(second.body.merchant.id, first.body.merchant.id);
  assert.equal(second.body.merchant.accountRole, "supplier");
  assert.equal(second.body.merchant.name, "Wallet Wholesale");
});

test("repeated sign-in always returns the registered side", async () => {
  const stamp = Date.now() + 7;
  for (const accountRole of ["supplier", "shop"]) {
    const email = `repeat-${accountRole}-${stamp}@example.com`;
    const created = await call("POST", "/merchants", {
      name: `Repeat ${accountRole}`, email, password: "password-123", accountRole,
      ...(accountRole === "supplier" ? { supplies: "Rice" } : { shopLocation: "Lagos" }),
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.accountRole, accountRole);
    for (let round = 0; round < 2; round += 1) {
      const session = await call("POST", "/auth/session", { email, password: "password-123" });
      assert.equal(session.status, 200);
      assert.equal(session.body.merchant.id, created.body.id);
      assert.equal(session.body.merchant.email, email);
      assert.equal(session.body.merchant.accountRole, accountRole);
      const profile = await call("GET", `/merchants/${created.body.id}`, null, session.body.token);
      assert.equal(profile.body.accountRole, accountRole);
    }
  }
});
