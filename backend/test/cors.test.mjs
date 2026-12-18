// Cross-origin checks for the Rovlo backend.
//
// The suite runs the built backend with a named app origin and
// checks the browser contract from both sides: the named origin
// can read responses and pass preflight, every other origin gets
// no grant, and a caller with no Origin header sees the service
// exactly as before. No Fiber node is needed: the routes used
// here answer from configuration and validation alone.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../dist/config.js";
import { mergeHeaders } from "../dist/app.js";

process.env.NO_PROXY = "127.0.0.1,localhost";

const PORT = 18797;
const BASE = `http://127.0.0.1:${PORT}`;
const APP_ORIGIN = "https://app.example.com";
const LOCAL_ORIGIN = "http://127.0.0.1:5173";
const OTHER_ORIGIN = "https://other.example.com";

let scratchDir;
let server;

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-cors-"));
  server = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ROVLO_DB_PATH: join(scratchDir, "rovlo.db"),
      ROVLO_CORS_ORIGINS: `${APP_ORIGIN},${LOCAL_ORIGIN}`,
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

test("the named app origin can read a response", async () => {
  const response = await fetch(`${BASE}/config`, { headers: { Origin: APP_ORIGIN } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), APP_ORIGIN);
  assert.equal(response.headers.get("access-control-expose-headers"), "Retry-After");
  assert.equal(response.headers.get("vary"), "Origin");
});

test("a loopback development origin can read a response", async () => {
  const response = await fetch(`${BASE}/config`, { headers: { Origin: LOCAL_ORIGIN } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), LOCAL_ORIGIN);
});

test("an unnamed origin gets no grant", async () => {
  const response = await fetch(`${BASE}/config`, { headers: { Origin: OTHER_ORIGIN } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  // The response still varies by origin, so caches are told.
  assert.equal(response.headers.get("vary"), "Origin");
});

test("a caller with no Origin header sees no cross-origin grant", async () => {
  const response = await fetch(`${BASE}/config`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal(response.headers.get("vary"), "Origin");
});

test("preflight from the named origin is granted with the app headers", async () => {
  const response = await fetch(`${BASE}/sales`, {
    method: "OPTIONS",
    headers: {
      Origin: APP_ORIGIN,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type,idempotency-key",
    },
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), APP_ORIGIN);
  const methods = response.headers.get("access-control-allow-methods") ?? "";
  for (const method of ["GET", "POST", "DELETE", "OPTIONS"]) {
    assert.ok(methods.includes(method), `Allow-Methods is missing ${method}`);
  }
  const headers = response.headers.get("access-control-allow-headers") ?? "";
  for (const header of ["Authorization", "Content-Type", "Idempotency-Key", "X-Api-Key"]) {
    assert.ok(headers.includes(header), `Allow-Headers is missing ${header}`);
  }
  assert.equal(response.headers.get("access-control-max-age"), "600");
});

test("preflight from an unnamed origin gets no grant", async () => {
  const response = await fetch(`${BASE}/sales`, {
    method: "OPTIONS",
    headers: {
      Origin: OTHER_ORIGIN,
      "Access-Control-Request-Method": "POST",
    },
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal(response.headers.get("access-control-allow-methods"), null);
});

test("errors stay readable from the named origin", async () => {
  const missing = await fetch(`${BASE}/no-such-route`, { headers: { Origin: APP_ORIGIN } });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("access-control-allow-origin"), APP_ORIGIN);

  const invalid = await fetch(`${BASE}/merchants`, {
    method: "POST",
    headers: { Origin: APP_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.get("access-control-allow-origin"), APP_ORIGIN);
});

test("a plain OPTIONS call without preflight headers routes as before", async () => {
  const response = await fetch(`${BASE}/config`, {
    method: "OPTIONS",
    headers: { Origin: APP_ORIGIN },
  });
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("access-control-allow-origin"), APP_ORIGIN);
});

test("with no origins configured, preflight-shaped calls route as before", async () => {
  const plainPort = 18798;
  const plain = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env,
      PORT: String(plainPort),
      ROVLO_DB_PATH: join(scratchDir, "plain.db"),
      ROVLO_CORS_ORIGINS: "",
      NO_PROXY: "127.0.0.1,localhost",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const deadline = Date.now() + 15000;
    for (;;) {
      try {
        const ready = await fetch(`http://127.0.0.1:${plainPort}/config`);
        if (ready.ok) break;
      } catch {
        // The server is still starting.
      }
      if (Date.now() > deadline) throw new Error("Plain backend did not start.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const preflight = await fetch(`http://127.0.0.1:${plainPort}/sales`, {
      method: "OPTIONS",
      headers: {
        Origin: APP_ORIGIN,
        "Access-Control-Request-Method": "POST",
      },
    });
    // No origins configured: the call follows ordinary routing
    // (no OPTIONS route matches, so 404) and carries no grant
    // and no Vary, exactly as before the setting existed.
    assert.equal(preflight.status, 404);
    assert.equal(preflight.headers.get("access-control-allow-origin"), null);
    assert.equal(preflight.headers.get("vary"), null);

    const plain2 = await fetch(`http://127.0.0.1:${plainPort}/config`, {
      headers: { Origin: APP_ORIGIN },
    });
    assert.equal(plain2.status, 200);
    assert.equal(plain2.headers.get("access-control-allow-origin"), null);
    assert.equal(plain2.headers.get("vary"), null);
  } finally {
    plain.kill();
  }
});

test("header merging folds every Vary spelling into one value", () => {
  const merged = mergeHeaders(
    { "Access-Control-Allow-Origin": APP_ORIGIN, Vary: "Origin" },
    { vary: "Accept-Encoding, Origin", "Retry-After": "5" },
  );
  assert.equal(merged.Vary, "Origin, Accept-Encoding");
  assert.equal(merged.vary, undefined);
  assert.equal(merged["Retry-After"], "5");
  assert.equal(merged["Access-Control-Allow-Origin"], APP_ORIGIN);

  const plain = mergeHeaders({}, { "Retry-After": "5" });
  assert.equal(plain.Vary, undefined);
  assert.equal(plain["Retry-After"], "5");
});

test("configuration accepts exact origins and refuses the rest", () => {
  const saved = process.env.ROVLO_CORS_ORIGINS;
  try {
    process.env.ROVLO_CORS_ORIGINS = "https://app.example.com, https://app.example.com,http://localhost:5173";
    assert.deepEqual(loadConfig().corsOrigins, ["https://app.example.com", "http://localhost:5173"]);

    process.env.ROVLO_CORS_ORIGINS = "";
    assert.deepEqual(loadConfig().corsOrigins, []);

    for (const bad of ["*", "http://app.example.com", "https://app.example.com/", "https://app.example.com/app", "app.example.com"]) {
      process.env.ROVLO_CORS_ORIGINS = bad;
      assert.throws(() => loadConfig(), /ROVLO_CORS_ORIGINS/, `entry ${bad} must be refused`);
    }
  } finally {
    if (saved === undefined) delete process.env.ROVLO_CORS_ORIGINS;
    else process.env.ROVLO_CORS_ORIGINS = saved;
  }
});
