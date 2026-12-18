// Notify list and owner name checks for the Rovlo backend.
//
// The suite runs the built backend on a scratch database. Joining
// the list stores the address once, joining again answers
// alreadyJoined, and a shop registered with an owner name reads
// that name back on its profile.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.NO_PROXY = "127.0.0.1,localhost";

const PORT = 18795;
const BASE = `http://127.0.0.1:${PORT}`;

let scratchDir;
let server;

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-waitlist-"));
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
});

after(() => {
  server?.kill();
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
});

async function call(method, path, body, token) {
  const response = await fetch(`${BASE}${path}`, {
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

test("joining the notify list stores the address once", async () => {
  const first = await call("POST", "/waitlist", { email: "Shop@Example.com" });
  assert.equal(first.status, 201);
  assert.equal(first.body.email, "shop@example.com");
  assert.equal(first.body.joined, true);
  assert.equal(first.body.alreadyJoined, false);

  const again = await call("POST", "/waitlist", { email: "shop@example.com" });
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyJoined, true);

  const bad = await call("POST", "/waitlist", { email: "not-an-email" });
  assert.equal(bad.status, 400);
});

test("a shop registered with an owner name reads it back", async () => {
  const created = await call("POST", "/merchants", {
    name: "Adaeze Provisions",
    ownerName: "Adaeze Okafor",
    email: "adaeze@example.com",
    password: "correct horse battery",
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.ownerName, "Adaeze Okafor");

  const session = await call("POST", "/auth/session", {
    email: "adaeze@example.com",
    password: "correct horse battery",
  });
  assert.equal(session.status, 200);
  assert.equal(session.body.merchant.ownerName, "Adaeze Okafor");

  const profile = await call("GET", `/merchants/${created.body.id}`, undefined, session.body.token);
  assert.equal(profile.status, 200);
  assert.equal(profile.body.ownerName, "Adaeze Okafor");
});

test("registering without an owner name still works", async () => {
  const created = await call("POST", "/merchants", {
    name: "Plain Shop",
    email: "plain@example.com",
    password: "correct horse battery",
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.ownerName, null);
});
