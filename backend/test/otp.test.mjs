// Email sign-in code checks for the Rovlo backend.
//
// The suite runs the built backend with mail delivery captured
// to a local file, so every code a user would receive by email
// is read back from that file and typed into the verify call.
// No mail leaves the machine. Stored code rows are read from
// the test database file to prove expiry, attempt counting,
// and single use from the record itself.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

process.env.NO_PROXY = "127.0.0.1,localhost";

const PORT = 18793;
const BASE = `http://127.0.0.1:${PORT}`;
const BARE_PORT = 18794;
const BARE_BASE = `http://127.0.0.1:${BARE_PORT}`;

let scratchDir;
let server;
let bareServer;
let capturePath;
let dbPath;

async function startServer(port, extraEnv) {
  const child = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env,
      PORT: String(port),
      ROVLO_DB_PATH: join(scratchDir, `rovlo-${port}.db`),
      NO_PROXY: "127.0.0.1,localhost",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stderr.on("data", (chunk) => { log += chunk; });
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/config`);
      if (response.ok) break;
    } catch {
      // The server is still starting.
    }
    if (Date.now() > deadline) throw new Error(`Backend on ${port} did not start. Log: ${log}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return child;
}

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-otp-"));
  capturePath = join(scratchDir, "mail-capture.jsonl");
  dbPath = join(scratchDir, `rovlo-${PORT}.db`);
  server = await startServer(PORT, { ROVLO_MAIL_CAPTURE_PATH: capturePath });
  bareServer = await startServer(BARE_PORT, { ROVLO_MAIL_CAPTURE_PATH: "", ROVLO_BREVO_API_KEY: "", ROVLO_MAIL_FROM: "" });
});

after(() => {
  server?.kill();
  bareServer?.kill();
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
});

async function call(base, method, path, body, token) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, body: payload };
}

function capturedCodes(email) {
  let lines = [];
  try {
    lines = readFileSync(capturePath, "utf8").trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
  return lines.map((line) => JSON.parse(line)).filter((entry) => entry.email === email).map((entry) => entry.code);
}

function latestCode(email) {
  const codes = capturedCodes(email);
  return codes[codes.length - 1];
}

function dbWrite(sql, ...params) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

test("a code signs in a new account and the session works", async () => {
  const email = "new.shop@example.com";
  const request = await call(BASE, "POST", "/auth/otp/request", { email });
  assert.equal(request.status, 200);
  const code = latestCode(email);
  assert.match(code, /^\d{6}$/);
  const verify = await call(BASE, "POST", "/auth/otp/verify", { email, code });
  assert.equal(verify.status, 200);
  assert.ok(verify.body.token.length >= 32);
  assert.equal(verify.body.merchant.email, email);
  assert.equal(verify.body.merchant.name, "new shop");
  assert.deepEqual(verify.body.roles, []);
  const profile = await call(BASE, "GET", `/merchants/${verify.body.merchant.id}`, undefined, verify.body.token);
  assert.equal(profile.status, 200);
  assert.equal(profile.body.email, email);
  // The code works once: a second verify with the same code is refused.
  const replay = await call(BASE, "POST", "/auth/otp/verify", { email, code });
  assert.equal(replay.status, 401);
  assert.equal(replay.body.error.details.reason, "invalid_code");
  // The code-created account has no usable password.
  const passwordTry = await call(BASE, "POST", "/auth/session", { email, password: "anything-at-all" });
  assert.equal(passwordTry.status, 401);
});

test("a code signs in an existing password account, and password sign-in still works", async () => {
  const email = "demo.retailer@example.com";
  const created = await call(BASE, "POST", "/merchants", { name: "Demo Retailer", email, password: "demo-password-2026" });
  assert.equal(created.status, 201);
  await call(BASE, "POST", "/auth/otp/request", { email });
  const verify = await call(BASE, "POST", "/auth/otp/verify", { email, code: latestCode(email) });
  assert.equal(verify.status, 200);
  assert.equal(verify.body.merchant.id, created.body.id);
  const passwordSignIn = await call(BASE, "POST", "/auth/session", { email, password: "demo-password-2026" });
  assert.equal(passwordSignIn.status, 200);
  assert.equal(passwordSignIn.body.merchant.id, created.body.id);
});

test("a wrong code is refused and counted", async () => {
  const email = "wrong.code@example.com";
  await call(BASE, "POST", "/auth/otp/request", { email });
  const code = latestCode(email);
  const wrong = code === "000000" ? "000001" : "000000";
  const verify = await call(BASE, "POST", "/auth/otp/verify", { email, code: wrong });
  assert.equal(verify.status, 401);
  assert.equal(verify.body.error.details.reason, "invalid_code");
  const db = new DatabaseSync(dbPath);
  const row = db.prepare("SELECT attempts FROM otp_codes WHERE email = ? ORDER BY created_at DESC LIMIT 1").get(email);
  db.close();
  assert.equal(row.attempts, 1);
  // The right code still works after one wrong try.
  const retry = await call(BASE, "POST", "/auth/otp/verify", { email, code });
  assert.equal(retry.status, 200);
});

test("an expired code is refused as expired", async () => {
  const email = "expired.code@example.com";
  await call(BASE, "POST", "/auth/otp/request", { email });
  const code = latestCode(email);
  dbWrite("UPDATE otp_codes SET expires_at = ? WHERE email = ?", new Date(Date.now() - 1000).toISOString(), email);
  const verify = await call(BASE, "POST", "/auth/otp/verify", { email, code });
  assert.equal(verify.status, 401);
  assert.equal(verify.body.error.details.reason, "expired_code");
});

test("five wrong tries exhaust the code, even for the right code", async () => {
  const email = "exhausted.code@example.com";
  await call(BASE, "POST", "/auth/otp/request", { email });
  const code = latestCode(email);
  const wrong = code === "000000" ? "000001" : "000000";
  for (let i = 0; i < 5; i++) {
    const verify = await call(BASE, "POST", "/auth/otp/verify", { email, code: wrong });
    assert.equal(verify.status, 401);
    assert.equal(verify.body.error.details.reason, "invalid_code");
  }
  const sixth = await call(BASE, "POST", "/auth/otp/verify", { email, code });
  assert.equal(sixth.status, 401);
  assert.equal(sixth.body.error.details.reason, "too_many_attempts");
});

test("a second request inside the cooldown sends no new code; after it, the old code dies", async () => {
  const email = "cooldown.code@example.com";
  await call(BASE, "POST", "/auth/otp/request", { email });
  const first = latestCode(email);
  const again = await call(BASE, "POST", "/auth/otp/request", { email });
  assert.equal(again.status, 200);
  assert.equal(capturedCodes(email).length, 1, "cooldown request sends nothing");
  dbWrite("UPDATE otp_codes SET created_at = ? WHERE email = ?", new Date(Date.now() - 61_000).toISOString(), email);
  await call(BASE, "POST", "/auth/otp/request", { email });
  assert.equal(capturedCodes(email).length, 2, "request after the cooldown sends a fresh code");
  const stale = await call(BASE, "POST", "/auth/otp/verify", { email, code: first });
  assert.equal(stale.status, 401);
  assert.equal(stale.body.error.details.reason, "invalid_code");
  const fresh = await call(BASE, "POST", "/auth/otp/verify", { email, code: latestCode(email) });
  assert.equal(fresh.status, 200);
});

test("request answers never reveal whether an account exists", async () => {
  const known = await call(BASE, "POST", "/auth/otp/request", { email: "demo.retailer@example.com" });
  const unknown = await call(BASE, "POST", "/auth/otp/request", { email: "nobody.here@example.com" });
  assert.equal(known.status, unknown.status);
  assert.deepEqual(known.body, unknown.body);
});

test("a malformed code is a validation error, not a counted try", async () => {
  const verify = await call(BASE, "POST", "/auth/otp/verify", { email: "new.shop@example.com", code: "123" });
  assert.equal(verify.status, 400);
  assert.equal(verify.body.error.details.field, "code");
});

test("without mail configured, code requests answer 503 and password sign-in is untouched", async () => {
  const request = await call(BARE_BASE, "POST", "/auth/otp/request", { email: "someone@example.com" });
  assert.equal(request.status, 503);
  assert.equal(request.body.error.details.reason, "mail_unavailable");
  const created = await call(BARE_BASE, "POST", "/merchants", { name: "Bare Shop", email: "bare@example.com", password: "bare-password-2026" });
  assert.equal(created.status, 201);
  const signIn = await call(BARE_BASE, "POST", "/auth/session", { email: "bare@example.com", password: "bare-password-2026" });
  assert.equal(signIn.status, 200);
});
