// Supplier invite checks: a supplier account creates a code
// carrying its terms, a shop account reads and answers it, and
// accepting starts the relationship active with no advance and
// no debt until real stock moves. Closed codes stay closed,
// sides are enforced, and older accounts keep working.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isSupplierInviteCode, validateSupplierInvite } from "rovlo-contract";

const PORT = 18811;
const BASE = `http://127.0.0.1:${PORT}`;
const RVD = {
  code: "RVD",
  decimals: 8,
  udtTypeScript: {
    codeHash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
    hashType: "type",
    args: "0x3317ed02a56e10fdd29bfb9bb687c9976e4eacbc59da9d4185420b8e3725370c00000000",
  },
};
const TERMS = { cadence: "per_sale", supplierShareBps: 6000, floatProtectionBaseUnits: "0", graceDays: 3, disputeWindowHours: 48 };
const TRUST = { stockThroughRovlo: true, cashShareDue: true, supplierMayPause: true, warningDays: 4 };
let server;
let scratchDir;
let dbPath;
let counter = 0;

async function call(method, path, { token, body, headers } = {}) {
  const response = await fetch(BASE + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(headers ?? {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-invite-test-"));
  dbPath = join(scratchDir, "rovlo.db");
  server = spawn("node", ["dist/index.js"], {
    env: { ...process.env, PORT: String(PORT), ROVLO_DB_PATH: dbPath, ROVLO_SETTLEMENT_ENABLED: "0", NO_PROXY: "127.0.0.1,localhost" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.status === 200 || response.status === 503) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Backend did not start.");
});

after(() => {
  server.kill();
  rmSync(scratchDir, { recursive: true, force: true });
});

async function merchant(name, accountRole, detail = {}) {
  counter += 1;
  const email = `invite-${counter}@example.com`;
  const created = await call("POST", "/merchants", {
    body: { name, email, password: "invite-pass-123", ...(accountRole ? { accountRole } : {}), ...detail },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const login = await call("POST", "/auth/session", { body: { email, password: "invite-pass-123" } });
  assert.equal(login.status, 200);
  return { merchant: created.body, token: login.body.token };
}

function inviteBody(overrides = {}) {
  return {
    terms: TERMS,
    trustTerms: TRUST,
    intendedAdvanceBaseUnits: "10000000000",
    asset: RVD,
    intendedGoods: "Rice and oil",
    ...overrides,
  };
}

async function createInvite(supplier, overrides = {}) {
  const created = await call("POST", "/supplier/invites", { token: supplier.token, body: inviteBody(overrides) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body;
}

function withDb(work) {
  const db = new DatabaseSync(dbPath);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

function subscribeDevice(merchantId) {
  withDb((db) => {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO push_subscriptions (id, merchant_id, endpoint, p256dh, auth, created_at, updated_at)
       VALUES (?, ?, ?, 'test-key', 'test-auth', ?, ?)`,
    ).run(`sub_${merchantId.slice(4)}`, merchantId, `https://push.example.com/${merchantId}`, now, now);
  });
}

function pushDeliveries(merchantId) {
  return withDb((db) =>
    db.prepare("SELECT * FROM push_deliveries WHERE merchant_id = ? ORDER BY created_at, id").all(merchantId),
  );
}

test("supplier creates a code once, shop previews and accepts into an active relationship", async () => {
  const supplier = await merchant("Invite Supplier", "supplier", { supplies: "Rice and oil" });
  const shop = await merchant("Invite Shop", "shop", { shopLocation: "Yaba, Lagos" });
  subscribeDevice(supplier.merchant.id);

  const created = await createInvite(supplier);
  assert.ok(isSupplierInviteCode(created.code), created.code);
  assert.deepEqual(validateSupplierInvite(created.invite), []);
  assert.equal(created.invite.status, "waiting");
  assert.equal(created.invite.codeHint, created.code.slice(-4));
  assert.equal(created.invite.intendedAdvanceBaseUnits, "10000000000");
  assert.equal(created.invite.intendedGoods, "Rice and oil");
  assert.equal(created.invite.trustWarningDays, 4);
  assert.equal(created.invite.acceptedRelationshipId, null);
  const windowMs = Date.parse(created.invite.expiresAt) - Date.parse(created.invite.createdAt);
  assert.ok(Math.abs(windowMs - 7 * 24 * 60 * 60 * 1000) < 5000, "the default window is 7 days");

  // Only the hash of the normalized code is stored. The code
  // itself appears in no stored record and no audit event.
  const normalized = created.code.replaceAll("-", "");
  const expectedHash = createHash("sha256").update(normalized).digest("hex");
  const stored = withDb((db) => db.prepare("SELECT * FROM supplier_invites WHERE id = ?").get(created.invite.id));
  assert.equal(stored.token_hash, expectedHash);
  assert.ok(!JSON.stringify(stored).includes(created.code), "the code is never stored");
  assert.ok(!JSON.stringify(stored).includes(normalized), "the normalized code is never stored");
  const auditRows = withDb((db) =>
    db.prepare("SELECT data_json FROM audit_events WHERE actor_id = ?").all(supplier.merchant.id),
  );
  assert.ok(auditRows.every((row) => !row.data_json.includes(created.code)), "the code stays out of the audit trail");

  // The supplier list carries the hint, never the code.
  const listed = await call("GET", "/supplier/invites", { token: supplier.token });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.items.length, 1);
  assert.equal(listed.body.items[0].id, created.invite.id);
  assert.ok(!JSON.stringify(listed.body).includes(created.code));

  // Preview reads the offer without using it up, however the
  // code was typed.
  for (const typed of [created.code, created.code.toLowerCase(), created.code.replaceAll("-", " "), created.code.slice(6)]) {
    const preview = await call("POST", "/shop/invites/preview", { token: shop.token, body: { code: typed } });
    assert.equal(preview.status, 200, `${typed}: ${JSON.stringify(preview.body)}`);
    assert.equal(preview.body.invite.id, created.invite.id);
    assert.deepEqual(preview.body.invite.terms, TERMS);
    assert.equal(preview.body.invite.intendedAdvanceBaseUnits, "10000000000");
    assert.equal(preview.body.supplier.name, "Invite Supplier");
    assert.equal(preview.body.supplier.supplies, "Rice and oil");
  }

  // Accepting needs all three stock terms agreed.
  const partial = await call("POST", "/shop/invites/accept", {
    token: shop.token,
    body: { code: created.code, trustTerms: { stockThroughRovlo: true, cashShareDue: false, supplierMayPause: true } },
  });
  assert.equal(partial.status, 400);
  const missing = await call("POST", "/shop/invites/accept", { token: shop.token, body: { code: created.code } });
  assert.equal(missing.status, 400);

  const accepted = await call("POST", "/shop/invites/accept", {
    token: shop.token,
    body: { code: created.code.toLowerCase(), trustTerms: TRUST },
  });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  const relationship = accepted.body.relationship;
  assert.equal(relationship.status, "Active");
  assert.equal(relationship.supplierId, supplier.merchant.id);
  assert.equal(relationship.retailerId, shop.merchant.id);
  assert.equal(relationship.supplierConfirmed, true);
  assert.equal(relationship.retailerConfirmed, true);
  assert.deepEqual(relationship.terms, TERMS);
  assert.equal(relationship.trust.termsAgreed, true);
  assert.ok(relationship.trust.supplierAgreedAt);
  assert.ok(relationship.trust.retailerAgreedAt);
  assert.equal(relationship.trust.warningDays, 4);
  assert.equal(accepted.body.invite.status, "accepted");
  assert.equal(accepted.body.invite.acceptedRelationshipId, relationship.id);
  assert.equal(accepted.body.invite.intendedAdvanceBaseUnits, "10000000000", "the intended advance is carried on the invite");

  // Accepting created no advance and no debt.
  assert.equal(relationship.balances.totalAdvancesConfirmed, "0");
  assert.equal(relationship.balances.outstandingObligations, "0");
  const advances = await call("GET", `/advances?relationshipId=${relationship.id}`, { token: supplier.token });
  assert.deepEqual(advances.body.items, []);
  const obligations = await call("GET", `/obligations?relationshipId=${relationship.id}`, { token: shop.token });
  assert.deepEqual(obligations.body.items, []);

  // Both audit events stand on the relationship, and the
  // supplier has a push queued under the invites preference.
  const audit = await call("GET", `/audit-events?relationshipId=${relationship.id}&limit=100`, { token: supplier.token });
  const types = audit.body.items.map((event) => event.type);
  assert.ok(types.includes("supplier_invite.accepted"), types.join(","));
  assert.ok(types.includes("relationship.accepted"), types.join(","));
  const deliveries = pushDeliveries(supplier.merchant.id);
  assert.ok(deliveries.some((row) => row.kind === "invites" && row.payload_json.includes("accepted your invitation")));

  // The code is spent: every later answer names the accepted state.
  const otherShop = await merchant("Second Shop", "shop");
  for (const path of ["/shop/invites/preview", "/shop/invites/decline"]) {
    const reuse = await call("POST", path, { token: otherShop.token, body: { code: created.code } });
    assert.equal(reuse.status, 409, path);
    assert.equal(reuse.body.error.details.inviteStatus, "accepted");
  }
  const reuseAccept = await call("POST", "/shop/invites/accept", {
    token: otherShop.token,
    body: { code: created.code, trustTerms: TRUST },
  });
  assert.equal(reuseAccept.status, 409);
  assert.equal(reuseAccept.body.error.details.inviteStatus, "accepted");
});

test("unknown codes answer 404 and the wrong side answers 403", async () => {
  const supplier = await merchant("Side Supplier", "supplier");
  const shop = await merchant("Side Shop", "shop");
  const unchosen = await merchant("Unchosen Trader", null);
  const created = await createInvite(supplier);

  const unknown = await call("POST", "/shop/invites/preview", { token: shop.token, body: { code: "ROVLO-AB23-CD45" } });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, "not_found");
  const malformed = await call("POST", "/shop/invites/preview", { token: shop.token, body: { code: "not a code" } });
  assert.equal(malformed.status, 404);
  assert.equal(malformed.body.error.code, "not_found");
  const missingCode = await call("POST", "/shop/invites/preview", { token: shop.token, body: {} });
  assert.equal(missingCode.status, 400);

  const shopCreates = await call("POST", "/supplier/invites", { token: shop.token, body: inviteBody() });
  assert.equal(shopCreates.status, 403);
  const shopLists = await call("GET", "/supplier/invites", { token: shop.token });
  assert.equal(shopLists.status, 403);
  for (const path of ["/shop/invites/preview", "/shop/invites/decline"]) {
    const supplierAnswers = await call("POST", path, { token: supplier.token, body: { code: created.code } });
    assert.equal(supplierAnswers.status, 403, path);
  }
  const supplierAccepts = await call("POST", "/shop/invites/accept", {
    token: supplier.token,
    body: { code: created.code, trustTerms: TRUST },
  });
  assert.equal(supplierAccepts.status, 403);

  const unchosenCreates = await call("POST", "/supplier/invites", { token: unchosen.token, body: inviteBody() });
  assert.equal(unchosenCreates.status, 403);
  assert.match(unchosenCreates.body.error.message, /Choose whether/);
  const unchosenPreviews = await call("POST", "/shop/invites/preview", { token: unchosen.token, body: { code: created.code } });
  assert.equal(unchosenPreviews.status, 403);
  assert.match(unchosenPreviews.body.error.message, /Choose whether/);

  const signedOut = await call("POST", "/shop/invites/preview", { body: { code: created.code } });
  assert.equal(signedOut.status, 401);
});

test("create validation refuses partial terms, bad windows, and a replay header", async () => {
  const supplier = await merchant("Careful Supplier", "supplier");
  const partial = await call("POST", "/supplier/invites", {
    token: supplier.token,
    body: inviteBody({ trustTerms: { stockThroughRovlo: true, cashShareDue: true, supplierMayPause: false } }),
  });
  assert.equal(partial.status, 400);
  const noTrust = await call("POST", "/supplier/invites", {
    token: supplier.token,
    body: { terms: TERMS, intendedAdvanceBaseUnits: "100", asset: RVD },
  });
  assert.equal(noTrust.status, 400);
  for (const expiryDays of [0, 31, 1.5]) {
    const badWindow = await call("POST", "/supplier/invites", { token: supplier.token, body: inviteBody({ expiryDays }) });
    assert.equal(badWindow.status, 400, String(expiryDays));
  }
  const badAmount = await call("POST", "/supplier/invites", {
    token: supplier.token,
    body: inviteBody({ intendedAdvanceBaseUnits: "10.5" }),
  });
  assert.equal(badAmount.status, 400);

  // The create answer carries the code once, so an idempotency
  // key is refused and nothing is stored for replay.
  const replay = await call("POST", "/supplier/invites", {
    token: supplier.token,
    body: inviteBody(),
    headers: { "Idempotency-Key": "invite-create-1" },
  });
  assert.equal(replay.status, 400);
  const listed = await call("GET", "/supplier/invites", { token: supplier.token });
  assert.deepEqual(listed.body.items, [], "refused creates leave no invite behind");

  const oneDay = await createInvite(supplier, { expiryDays: 1, intendedGoods: undefined });
  const windowMs = Date.parse(oneDay.invite.expiresAt) - Date.parse(oneDay.invite.createdAt);
  assert.ok(Math.abs(windowMs - 24 * 60 * 60 * 1000) < 5000, "a named window is honoured");
  assert.equal(oneDay.invite.intendedGoods, null);
});

test("a revoked code stays dead and a fresh code is a different code", async () => {
  const supplier = await merchant("Revoke Supplier", "supplier");
  const otherSupplier = await merchant("Other Supplier", "supplier");
  const shop = await merchant("Revoke Shop", "shop");
  const created = await createInvite(supplier);

  const notMine = await call("POST", `/supplier/invites/${created.invite.id}/revoke`, { token: otherSupplier.token, body: {} });
  assert.equal(notMine.status, 404, "another supplier cannot revoke or probe the invite");

  const revoked = await call("POST", `/supplier/invites/${created.invite.id}/revoke`, { token: supplier.token, body: {} });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.status, "revoked");

  const preview = await call("POST", "/shop/invites/preview", { token: shop.token, body: { code: created.code } });
  assert.equal(preview.status, 409);
  assert.equal(preview.body.error.details.inviteStatus, "revoked");
  const accept = await call("POST", "/shop/invites/accept", {
    token: shop.token,
    body: { code: created.code, trustTerms: TRUST },
  });
  assert.equal(accept.status, 409);
  assert.equal(accept.body.error.details.inviteStatus, "revoked");
  const revokeAgain = await call("POST", `/supplier/invites/${created.invite.id}/revoke`, { token: supplier.token, body: {} });
  assert.equal(revokeAgain.status, 409);
  assert.equal(revokeAgain.body.error.details.inviteStatus, "revoked");

  const fresh = await createInvite(supplier);
  assert.notEqual(fresh.code, created.code);
  assert.notEqual(fresh.invite.id, created.invite.id);
  const freshPreview = await call("POST", "/shop/invites/preview", { token: shop.token, body: { code: fresh.code } });
  assert.equal(freshPreview.status, 200);
});

test("a declined code stays dead and the supplier hears the answer", async () => {
  const supplier = await merchant("Decline Supplier", "supplier");
  const shop = await merchant("Decline Shop", "shop");
  subscribeDevice(supplier.merchant.id);
  const created = await createInvite(supplier);

  const declined = await call("POST", "/shop/invites/decline", { token: shop.token, body: { code: created.code } });
  assert.equal(declined.status, 200);
  assert.equal(declined.body.status, "declined");

  const deliveries = pushDeliveries(supplier.merchant.id);
  assert.ok(deliveries.some((row) => row.kind === "invites" && row.payload_json.includes("declined your invite")));

  const preview = await call("POST", "/shop/invites/preview", { token: shop.token, body: { code: created.code } });
  assert.equal(preview.status, 409);
  assert.equal(preview.body.error.details.inviteStatus, "declined");
  const accept = await call("POST", "/shop/invites/accept", {
    token: shop.token,
    body: { code: created.code, trustTerms: TRUST },
  });
  assert.equal(accept.status, 409);
  assert.equal(accept.body.error.details.inviteStatus, "declined");
  const declineAgain = await call("POST", "/shop/invites/decline", { token: shop.token, body: { code: created.code } });
  assert.equal(declineAgain.status, 409);
  const revoke = await call("POST", `/supplier/invites/${created.invite.id}/revoke`, { token: supplier.token, body: {} });
  assert.equal(revoke.status, 409);
  assert.equal(revoke.body.error.details.inviteStatus, "declined");
});

test("an expired invite reads expired everywhere and cannot be answered", async () => {
  const supplier = await merchant("Expiry Supplier", "supplier");
  const shop = await merchant("Expiry Shop", "shop");
  const created = await createInvite(supplier, { expiryDays: 1 });

  withDb((db) => {
    db.prepare("UPDATE supplier_invites SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), created.invite.id);
  });

  const preview = await call("POST", "/shop/invites/preview", { token: shop.token, body: { code: created.code } });
  assert.equal(preview.status, 409);
  assert.equal(preview.body.error.details.inviteStatus, "expired");
  const accept = await call("POST", "/shop/invites/accept", {
    token: shop.token,
    body: { code: created.code, trustTerms: TRUST },
  });
  assert.equal(accept.status, 409);
  assert.equal(accept.body.error.details.inviteStatus, "expired");
  const listed = await call("GET", "/supplier/invites", { token: supplier.token });
  assert.equal(listed.body.items[0].status, "expired");
  const stored = withDb((db) => db.prepare("SELECT status FROM supplier_invites WHERE id = ?").get(created.invite.id));
  assert.equal(stored.status, "expired", "the expiry is marked on the record");
});

test("a duplicate relationship refuses and the invite keeps waiting for another shop", async () => {
  const supplier = await merchant("Duplicate Supplier", "supplier");
  const shop = await merchant("Duplicate Shop", "shop");
  const otherShop = await merchant("Waiting Shop", "shop");

  const first = await createInvite(supplier);
  const accepted = await call("POST", "/shop/invites/accept", {
    token: shop.token,
    body: { code: first.code, trustTerms: TRUST },
  });
  assert.equal(accepted.status, 201);

  const second = await createInvite(supplier);
  const duplicate = await call("POST", "/shop/invites/accept", {
    token: shop.token,
    body: { code: second.code, trustTerms: TRUST },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.details.duplicate, true);
  assert.equal(duplicate.body.error.details.relationshipId, accepted.body.relationship.id);

  const stillWaiting = await call("POST", "/shop/invites/preview", { token: otherShop.token, body: { code: second.code } });
  assert.equal(stillWaiting.status, 200, "the refused duplicate leaves the invite waiting");
  const otherAccepted = await call("POST", "/shop/invites/accept", {
    token: otherShop.token,
    body: { code: second.code, trustTerms: TRUST },
  });
  assert.equal(otherAccepted.status, 201);
  assert.notEqual(otherAccepted.body.relationship.id, accepted.body.relationship.id);
});

test("many invites and many shops are preserved side by side", async () => {
  const supplier = await merchant("Busy Supplier", "supplier");
  const secondSupplier = await merchant("Second Supplier", "supplier");
  const shopOne = await merchant("Shop One", "shop");
  const shopTwo = await merchant("Shop Two", "shop");

  const invites = [];
  for (let index = 0; index < 3; index++) {
    invites.push(await createInvite(supplier, { intendedAdvanceBaseUnits: String((index + 1) * 100000000) }));
  }
  assert.equal(new Set(invites.map((invite) => invite.code)).size, 3, "every code is its own");

  const first = await call("POST", "/shop/invites/accept", {
    token: shopOne.token,
    body: { code: invites[0].code, trustTerms: TRUST },
  });
  assert.equal(first.status, 201);
  const second = await call("POST", "/shop/invites/accept", {
    token: shopTwo.token,
    body: { code: invites[1].code, trustTerms: TRUST },
  });
  assert.equal(second.status, 201);

  // One shop may trade with more than one supplier.
  const otherInvite = await createInvite(secondSupplier);
  const third = await call("POST", "/shop/invites/accept", {
    token: shopOne.token,
    body: { code: otherInvite.code, trustTerms: TRUST },
  });
  assert.equal(third.status, 201);

  const listed = await call("GET", "/supplier/invites?limit=100", { token: supplier.token });
  assert.equal(listed.body.items.length, 3);
  assert.deepEqual(
    listed.body.items.map((invite) => invite.id),
    [invites[2].invite.id, invites[1].invite.id, invites[0].invite.id],
    "newest first",
  );
  assert.deepEqual(listed.body.items.map((invite) => invite.status), ["waiting", "accepted", "accepted"]);

  const relationships = await call("GET", "/relationships?limit=100", { token: shopOne.token });
  assert.equal(relationships.body.items.length, 2, "both of the shop relationships stand");
});

test("legacy relationship creation enforces sides and older accounts keep working", async () => {
  const supplier = await merchant("Legacy Supplier", "supplier");
  const otherSupplier = await merchant("Legacy Other Supplier", "supplier");
  const shop = await merchant("Legacy Shop", "shop");
  const unchosen = await merchant("Legacy Unchosen", null);

  const shopCreates = await call("POST", "/relationships", {
    token: shop.token,
    body: { retailerId: unchosen.merchant.id, terms: TERMS },
  });
  assert.equal(shopCreates.status, 403);
  const unchosenCreates = await call("POST", "/relationships", {
    token: unchosen.token,
    body: { retailerId: shop.merchant.id, terms: TERMS },
  });
  assert.equal(unchosenCreates.status, 403);
  assert.match(unchosenCreates.body.error.message, /Choose whether/);
  const supplierTarget = await call("POST", "/relationships", {
    token: supplier.token,
    body: { retailerId: otherSupplier.merchant.id, terms: TERMS },
  });
  assert.equal(supplierTarget.status, 400);

  // An account that never chose a side may still be invited,
  // and the old flow still runs end to end.
  const invited = await call("POST", "/relationships", {
    token: supplier.token,
    body: { retailerId: unchosen.merchant.id, terms: TERMS, trustTerms: TRUST },
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.body));
  const accepted = await call("POST", `/relationships/${invited.body.id}/accept`, {
    token: unchosen.token,
    body: { trustTerms: TRUST },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.status, "Active");

  // A shop account standing as supplier on an old record still
  // cannot record an advance. An unchosen account in that seat
  // keeps working, so older records are never stranded.
  const now = new Date().toISOString();
  const insertRelationship = (id, supplierId, retailerId) =>
    withDb((db) => {
      db.prepare(
        `INSERT INTO relationships (id, supplier_id, retailer_id, status, terms_json, supplier_confirmed,
           retailer_confirmed, terms_version, version, created_at) VALUES (?, ?, ?, 'Active', ?, 1, 1, 1, 1, ?)`,
      ).run(id, supplierId, retailerId, JSON.stringify(TERMS), now);
    });
  insertRelationship("rel_shopseat000001", shop.merchant.id, unchosen.merchant.id);
  const shopAdvance = await call("POST", "/advances", {
    token: shop.token,
    body: { relationshipId: "rel_shopseat000001", description: "Stock", amountBaseUnits: "100000000", asset: RVD },
  });
  assert.equal(shopAdvance.status, 403);

  insertRelationship("rel_unchosenseat01", unchosen.merchant.id, shop.merchant.id);
  const unchosenAdvance = await call("POST", "/advances", {
    token: unchosen.token,
    body: { relationshipId: "rel_unchosenseat01", description: "Stock", amountBaseUnits: "100000000", asset: RVD },
  });
  assert.equal(unchosenAdvance.status, 201, JSON.stringify(unchosenAdvance.body));
});

test("recorded advance appears to the shop before confirmation and debt syncs after", async () => {
  const supplier = await merchant("Advance Supplier", "supplier", { supplies: "Maggi" });
  const shop = await merchant("Advance Shop", "shop", { shopLocation: "Yaba, Lagos" });
  const created = await createInvite(supplier, { intendedGoods: "maggi" });
  const accepted = await call("POST", "/shop/invites/accept", {
    token: shop.token,
    body: { code: created.code, trustTerms: TRUST },
  });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  const relationshipId = accepted.body.relationship.id;

  const recorded = await call("POST", "/advances", {
    token: supplier.token,
    body: {
      relationshipId,
      description: "maggi",
      amountBaseUnits: "10000000000",
      asset: RVD,
      dueAt: "2026-12-17T00:00:00.000Z",
    },
  });
  assert.equal(recorded.status, 201, JSON.stringify(recorded.body));
  assert.equal(recorded.body.status, "Recorded");

  // The shop read that drives Home and Advances carries the
  // recorded advance before confirmation, with zero debt.
  const shopAdvances = await call("GET", `/advances?relationshipId=${relationshipId}`, { token: shop.token });
  assert.equal(shopAdvances.status, 200);
  assert.equal(shopAdvances.body.items.length, 1);
  assert.equal(shopAdvances.body.items[0].id, recorded.body.id);
  assert.equal(shopAdvances.body.items[0].description, "maggi");
  assert.equal(shopAdvances.body.items[0].status, "Recorded");
  const shopBefore = await call("GET", `/relationships/${relationshipId}`, { token: shop.token });
  const supplierBefore = await call("GET", `/relationships/${relationshipId}`, { token: supplier.token });
  assert.equal(shopBefore.body.balances.totalAdvancesConfirmed, "0");
  assert.equal(shopBefore.body.balances.outstandingObligations, "0");
  assert.deepEqual(supplierBefore.body.balances, shopBefore.body.balances);

  const confirmed = await call("POST", `/advances/${recorded.body.id}/confirm`, {
    token: shop.token,
    body: {},
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.status, "Confirmed");
  const shopAfter = await call("GET", `/relationships/${relationshipId}`, { token: shop.token });
  const supplierAfter = await call("GET", `/relationships/${relationshipId}`, { token: supplier.token });
  assert.equal(shopAfter.body.balances.totalAdvancesConfirmed, "10000000000");
  assert.equal(shopAfter.body.balances.advanceBalanceRemaining, "10000000000");
  assert.deepEqual(supplierAfter.body.balances, shopAfter.body.balances);
});
