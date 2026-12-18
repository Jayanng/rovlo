// Funds to always keep checks: the threshold rule, the share
// rounding, invite and terms validation, and the full life of a
// terms proposal. A waiting proposal keeps the current terms on
// every sale, a decline or an expiry leaves them standing, a
// newer proposal replaces the waiting one, and new terms apply
// to new sales only from the moment both sides confirm.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { computeSupplierShare, validateReceipt, validateTermsProposal } from "rovlo-contract";
import { openDatabase } from "../dist/db.js";
import { buildReceipt } from "../dist/ledger.js";

const PORT = 18821;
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
const TRUST = { stockThroughRovlo: true, cashShareDue: true, supplierMayPause: true, warningDays: 3 };
// Base units: 1 RVD is 100000000 at 8 decimals.
const rvd = (whole) => String(BigInt(whole) * 100000000n);
const terms = (keep, cadence = "per_sale") => ({
  cadence,
  supplierShareBps: 6000,
  floatProtectionBaseUnits: keep,
  graceDays: 3,
  disputeWindowHours: 48,
});

let server;
let scratchDir;
let dbPath;
let counter = 0;

async function call(method, path, { token, body } = {}) {
  const response = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), "rovlo-funds-keep-test-"));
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

function withDb(work) {
  const db = new DatabaseSync(dbPath);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

async function merchant(name, accountRole) {
  counter += 1;
  const email = `funds-keep-${counter}@example.com`;
  const created = await call("POST", "/merchants", {
    body: { name, email, password: "funds-keep-pass-1", accountRole },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const login = await call("POST", "/auth/session", { body: { email, password: "funds-keep-pass-1" } });
  assert.equal(login.status, 200);
  return { merchant: created.body, token: login.body.token };
}

// One trading pair through the invite road: supplier invites with
// the stated keep and intended advance, the shop accepts, and the
// advance is recorded and confirmed when asked.
async function pair({ keep = rvd(10), cadence = "per_sale", advance = rvd(100) } = {}) {
  const supplier = await merchant("Keep Supplier", "supplier");
  const shop = await merchant("Keep Shop", "shop");
  const till = await call("POST", `/merchants/${shop.merchant.id}/tills`, {
    token: shop.token,
    body: { label: "Keep till" },
  });
  assert.equal(till.status, 201);
  const invite = await call("POST", "/supplier/invites", {
    token: supplier.token,
    body: { terms: terms(keep, cadence), trustTerms: TRUST, intendedAdvanceBaseUnits: advance ?? rvd(100), asset: RVD, intendedGoods: "Maggi" },
  });
  assert.equal(invite.status, 201, JSON.stringify(invite.body));
  const accepted = await call("POST", "/shop/invites/accept", {
    token: shop.token,
    body: { code: invite.body.code, trustTerms: TRUST },
  });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  const relationship = accepted.body.relationship;
  if (advance !== null) {
    const recorded = await call("POST", "/advances", {
      token: supplier.token,
      body: { relationshipId: relationship.id, description: "Stock advance", amountBaseUnits: advance, asset: RVD },
    });
    assert.equal(recorded.status, 201, JSON.stringify(recorded.body));
    const confirmed = await call("POST", `/advances/${recorded.body.id}/confirm`, { token: shop.token, body: {} });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  }
  return { supplier, shop, till: till.body, relationship };
}

async function cashSale(p, amount) {
  const sale = await call("POST", "/sales", {
    token: p.shop.token,
    body: { tillId: p.till.id, relationshipId: p.relationship.id, amountBaseUnits: amount, asset: RVD, paymentMethod: "cash" },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const paid = await call("POST", `/sales/${sale.body.id}/cash-payment`, { token: p.shop.token, body: {} });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  return paid.body;
}

async function view(p, token) {
  const result = await call("GET", `/relationships/${p.relationship.id}`, { token: token ?? p.supplier.token });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

// The receipt route reads the chain identity from the live
// node, which this suite does not run. The receipt itself is
// built by the same ledger function the route calls, from the
// stored rows, and validated against the contract.
async function receipt(p, saleId) {
  const built = withDb((db) => {
    const sale = db.prepare("SELECT * FROM sales WHERE id = ?").get(saleId);
    assert.ok(sale, "the sale is stored");
    return buildReceipt(db, sale, "0x" + "11".repeat(32));
  });
  assert.deepEqual(validateReceipt(built), []);
  return built;
}

test("invite validation: typed keep, 0 allowed, empty refused, over the intended advance refused", async () => {
  const supplier = await merchant("Invite Supplier", "supplier");
  const invite = (keep, intended) =>
    call("POST", "/supplier/invites", {
      token: supplier.token,
      body: { terms: terms(keep), trustTerms: TRUST, intendedAdvanceBaseUnits: intended, asset: RVD },
    });
  const over = await invite(rvd(101), rvd(100));
  assert.equal(over.status, 400, JSON.stringify(over.body));
  assert.equal(over.body.error.details.field, "terms.floatProtectionBaseUnits");
  const empty = await invite("", rvd(100));
  assert.equal(empty.status, 400, "an empty keep is refused, never read as 0");
  const missing = await call("POST", "/supplier/invites", {
    token: supplier.token,
    body: {
      terms: { cadence: "per_sale", supplierShareBps: 6000, graceDays: 3, disputeWindowHours: 48 },
      trustTerms: TRUST,
      intendedAdvanceBaseUnits: rvd(100),
      asset: RVD,
    },
  });
  assert.equal(missing.status, 400, "a missing keep is refused");
  const zero = await invite("0", rvd(100));
  assert.equal(zero.status, 201, "0 is a typed figure and protects no sale");
  assert.equal(zero.body.invite.terms.floatProtectionBaseUnits, "0");
  const equal = await invite(rvd(100), rvd(100));
  assert.equal(equal.status, 201, "keep equal to the intended advance is allowed");
});

test("a waiting invite keeps its stated terms even over the intended advance", async () => {
  // An invite sent before the cap existed: the stored record is
  // the terms the shop reviews, and accepting is never blocked
  // by a rule that arrived after the code was sent.
  const supplier = await merchant("Waiting Supplier", "supplier");
  const shop = await merchant("Waiting Shop", "shop");
  const created = await call("POST", "/supplier/invites", {
    token: supplier.token,
    body: { terms: terms(rvd(10)), trustTerms: TRUST, intendedAdvanceBaseUnits: rvd(100), asset: RVD },
  });
  assert.equal(created.status, 201);
  withDb((db) =>
    db.prepare("UPDATE supplier_invites SET intended_advance_base_units = ? WHERE id = ?").run(rvd(5), created.body.invite.id),
  );
  const accepted = await call("POST", "/shop/invites/accept", {
    token: shop.token,
    body: { code: created.body.code, trustTerms: TRUST },
  });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  assert.equal(accepted.body.relationship.terms.floatProtectionBaseUnits, rvd(10), "the waiting invite terms stand as sent");
});

test("keep 10 to 2: waiting keeps old terms, decline stands, replaced cannot confirm, both confirm applies to new sales only", async () => {
  const p = await pair({ keep: rvd(10) });
  // The sale that started this: 5 RVD under keep 10 is protected.
  const protectedSale = await cashSale(p, rvd(5));
  assert.equal(protectedSale.attempts[0].paymentHash, null, "a cash sale carries no payment reference");
  const protectedReceipt = await receipt(p, protectedSale.id);
  assert.equal(protectedReceipt.paymentHash, null);
  assert.equal(protectedReceipt.obligation.amountBaseUnits, "0");
  assert.equal(protectedReceipt.obligation.state, "Waived");
  assert.equal(protectedReceipt.obligation.shareReason, "protected");
  assert.equal(protectedReceipt.obligation.floatProtectionBaseUnits, rvd(10));
  assert.equal(protectedReceipt.obligation.supplierShareBps, 6000);
  assert.equal(protectedReceipt.obligation.debtBeforeBaseUnits, rvd(100));
  assert.equal(protectedReceipt.obligation.debtAfterSettlementBaseUnits, rvd(100));
  let current = await view(p);
  assert.equal(current.balances.advanceBalanceRemaining, rvd(100), "debt does not fall on a protected sale");
  assert.equal(current.latestTermsProposal, null);

  // The same receipt with the stored reason removed, as a sale
  // recorded before reasons were stored: the audit record the
  // sale itself wrote still proves the reason and the keep then.
  withDb((db) =>
    db
      .prepare("UPDATE obligations SET share_reason = NULL, float_protection_base_units = NULL WHERE sale_id = ?")
      .run(protectedSale.id),
  );
  const olderReceipt = await receipt(p, protectedSale.id);
  assert.equal(olderReceipt.obligation.shareReason, "protected");
  assert.equal(olderReceipt.obligation.floatProtectionBaseUnits, rvd(10));

  // Propose 10 to 2. While it waits, sales still use keep 10.
  const proposed = await call("POST", `/relationships/${p.relationship.id}/terms`, {
    token: p.supplier.token,
    body: { terms: terms(rvd(2)) },
  });
  assert.equal(proposed.status, 201, JSON.stringify(proposed.body));
  assert.deepEqual(validateTermsProposal(proposed.body), []);
  assert.equal(proposed.body.status, "pending");
  assert.equal(proposed.body.terms.floatProtectionBaseUnits, rvd(2), "the proposal carries Funds to always keep");
  assert.equal(proposed.body.previousTerms.floatProtectionBaseUnits, rvd(10), "the proposal carries the terms it replaces");
  const windowMs = Date.parse(proposed.body.expiresAt) - Date.parse(proposed.body.createdAt);
  assert.equal(windowMs, 7 * 24 * 60 * 60 * 1000, "a proposal waits 7 days");
  current = await view(p, p.shop.token);
  assert.equal(current.pendingTermsProposal.id, proposed.body.id, "both sides see the waiting proposal");
  assert.equal(current.terms.floatProtectionBaseUnits, rvd(10), "current terms stand while waiting");
  const waitingSale = await cashSale(p, rvd(5));
  assert.equal((await receipt(p, waitingSale.id)).obligation.shareReason, "protected", "old terms govern a sale made while waiting");

  // The proposer cannot decline their own proposal; an outsider
  // cannot answer at all.
  const ownDecline = await call("POST", `/relationships/${p.relationship.id}/terms/${proposed.body.id}/decline`, {
    token: p.supplier.token,
    body: {},
  });
  assert.equal(ownDecline.status, 409);
  const outsider = await merchant("Outsider Shop", "shop");
  const outsiderDecline = await call("POST", `/relationships/${p.relationship.id}/terms/${proposed.body.id}/decline`, {
    token: outsider.token,
    body: {},
  });
  assert.equal(outsiderDecline.status, 404);

  // The shop declines. Terms stand, both sides read the outcome,
  // and declining again answers the same record.
  const declined = await call("POST", `/relationships/${p.relationship.id}/terms/${proposed.body.id}/decline`, {
    token: p.shop.token,
    body: {},
  });
  assert.equal(declined.status, 200, JSON.stringify(declined.body));
  assert.equal(declined.body.status, "declined");
  assert.equal(declined.body.declinedBy, p.shop.merchant.id);
  assert.ok(declined.body.declinedAt);
  assert.deepEqual(validateTermsProposal(declined.body), []);
  const declinedAgain = await call("POST", `/relationships/${p.relationship.id}/terms/${proposed.body.id}/decline`, {
    token: p.shop.token,
    body: {},
  });
  assert.equal(declinedAgain.status, 200, "a retried decline answers the same record");
  const confirmDeclined = await call("POST", `/relationships/${p.relationship.id}/terms/${proposed.body.id}/confirm`, {
    token: p.shop.token,
    body: {},
  });
  assert.equal(confirmDeclined.status, 409, "a declined proposal can no longer be confirmed");
  for (const token of [p.supplier.token, p.shop.token]) {
    current = await view(p, token);
    assert.equal(current.pendingTermsProposal, null);
    assert.equal(current.latestTermsProposal.status, "declined", "both sides sync on the decline");
    assert.equal(current.terms.floatProtectionBaseUnits, rvd(10), "the current terms stand after a decline");
  }

  // A fresh proposal, then a newer one replaces it. The replaced
  // proposal can no longer be confirmed: that failed confirmation
  // changes nothing, and confirming the waiting one is the retry
  // that applies.
  const first = await call("POST", `/relationships/${p.relationship.id}/terms`, {
    token: p.shop.token,
    body: { terms: terms(rvd(3)) },
  });
  assert.equal(first.status, 201);
  const second = await call("POST", `/relationships/${p.relationship.id}/terms`, {
    token: p.supplier.token,
    body: { terms: terms(rvd(2)) },
  });
  assert.equal(second.status, 201);
  current = await view(p);
  assert.equal(current.pendingTermsProposal.id, second.body.id);
  assert.equal(current.latestTermsProposal.id, second.body.id);
  const replacedRow = withDb((db) => db.prepare("SELECT status FROM terms_proposals WHERE id = ?").get(first.body.id));
  assert.equal(replacedRow.status, "superseded", "the replaced proposal keeps its own outcome");
  const historyWhileWaiting = current.termsProposalHistory;
  assert.deepEqual(
    historyWhileWaiting.map((item) => item.status),
    ["declined", "superseded", "pending"],
    "the full history stays readable after reload, oldest first",
  );
  assert.equal(historyWhileWaiting[1].supersededById, second.body.id);
  assert.equal(historyWhileWaiting[1].previousTerms.floatProtectionBaseUnits, rvd(10));
  assert.deepEqual(validateTermsProposal(historyWhileWaiting[1]), []);
  const confirmReplaced = await call("POST", `/relationships/${p.relationship.id}/terms/${first.body.id}/confirm`, {
    token: p.supplier.token,
    body: {},
  });
  assert.equal(confirmReplaced.status, 409);
  current = await view(p);
  assert.equal(current.terms.floatProtectionBaseUnits, rvd(10), "the failed confirmation changed nothing");

  const versionBefore = current.termsVersion;
  const confirmed = await call("POST", `/relationships/${p.relationship.id}/terms/${second.body.id}/confirm`, {
    token: p.shop.token,
    body: {},
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.status, "applied");
  assert.deepEqual(validateTermsProposal(confirmed.body), []);
  const confirmedAgain = await call("POST", `/relationships/${p.relationship.id}/terms/${second.body.id}/confirm`, {
    token: p.shop.token,
    body: {},
  });
  assert.equal(confirmedAgain.status, 200, "a retried confirmation answers the applied record");
  for (const token of [p.supplier.token, p.shop.token]) {
    current = await view(p, token);
    assert.equal(current.terms.floatProtectionBaseUnits, rvd(2), "both sides sync on the new keep");
    assert.equal(current.termsVersion, versionBefore + 1);
    assert.equal(current.pendingTermsProposal, null);
    assert.equal(current.latestTermsProposal.status, "applied");
  }

  // New sales split on the new terms. A cash share reads Due and
  // the debt does not fall until it settles.
  const splitSale = await cashSale(p, rvd(5));
  const splitReceipt = await receipt(p, splitSale.id);
  assert.equal(splitReceipt.obligation.amountBaseUnits, rvd(3), "supplier share 3 on a 5 RVD sale at keep 2");
  assert.equal(splitReceipt.obligation.state, "Due", "a cash share is Due until paid");
  assert.equal(splitReceipt.obligation.shareReason, undefined);
  assert.equal(splitReceipt.obligation.floatProtectionBaseUnits, rvd(2));
  assert.equal(splitReceipt.obligation.supplierShareBps, 6000);
  assert.equal(splitReceipt.obligation.debtBeforeBaseUnits, rvd(100));
  assert.equal(splitReceipt.obligation.debtAfterSettlementBaseUnits, rvd(97));
  const obligationList = await call("GET", `/obligations?relationshipId=${p.relationship.id}&limit=100`, {
    token: p.shop.token,
  });
  assert.equal(obligationList.status, 200, JSON.stringify(obligationList.body));
  const listed = obligationList.body.items.find((item) => item.id === splitReceipt.obligation.id);
  assert.equal(listed.saleAmountBaseUnits, rvd(5));
  assert.equal(listed.debtBeforeBaseUnits, rvd(100));
  assert.equal(listed.debtAfterSettlementBaseUnits, rvd(97));
  current = await view(p);
  assert.equal(current.balances.advanceBalanceRemaining, rvd(100), "debt is unchanged until settlement");
  assert.equal(current.balances.outstandingObligations, rvd(3));

  // The old protected sale still reads as it was recorded.
  const oldReceipt = await receipt(p, protectedSale.id);
  assert.equal(oldReceipt.obligation.amountBaseUnits, "0");
  assert.equal(oldReceipt.obligation.shareReason, "protected");
  assert.equal(oldReceipt.obligation.floatProtectionBaseUnits, rvd(10), "the old receipt keeps the keep of its day");

  // Threshold, not floor, and the rounding: a 3 RVD sale splits
  // 1.8 to the supplier, and a 3.33 RVD sale rounds the share
  // down to the nearest 0.001 RVD, remainder with the shop.
  const threeSale = await cashSale(p, rvd(3));
  assert.equal((await receipt(p, threeSale.id)).obligation.amountBaseUnits, "180000000");
  const oddSale = await cashSale(p, "333000000");
  assert.equal((await receipt(p, oddSale.id)).obligation.amountBaseUnits, "199800000", "1.998 RVD, rounded down");
  const atLine = await cashSale(p, rvd(2));
  assert.equal((await receipt(p, atLine.id)).obligation.shareReason, "protected", "a sale at the line is protected in full");
  const underLine = await cashSale(p, rvd(1));
  assert.equal((await receipt(p, underLine.id)).obligation.shareReason, "protected");
});

test("terms validation: empty refused, 0 allowed, over the confirmed advance refused", async () => {
  const p = await pair({ keep: rvd(2) });
  const propose = (keep) =>
    call("POST", `/relationships/${p.relationship.id}/terms`, { token: p.supplier.token, body: { terms: terms(keep) } });
  assert.equal((await propose("")).status, 400, "an empty keep is refused, never read as the current figure");
  const over = await propose(rvd(101));
  assert.equal(over.status, 400);
  assert.equal(over.body.error.details.field, "terms.floatProtectionBaseUnits");
  const zero = await propose("0");
  assert.equal(zero.status, 201, "0 is a typed figure");
  const declined = await call("POST", `/relationships/${p.relationship.id}/terms/${zero.body.id}/decline`, {
    token: p.shop.token,
    body: {},
  });
  assert.equal(declined.status, 200);
});

test("an unanswered proposal expires after 7 days and the current terms stand", async () => {
  const p = await pair({ keep: rvd(10) });
  const proposed = await call("POST", `/relationships/${p.relationship.id}/terms`, {
    token: p.supplier.token,
    body: { terms: terms(rvd(2)) },
  });
  assert.equal(proposed.status, 201);
  withDb((db) =>
    db
      .prepare("UPDATE terms_proposals SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), proposed.body.id),
  );
  for (const token of [p.supplier.token, p.shop.token]) {
    const current = await view(p, token);
    assert.equal(current.pendingTermsProposal, null);
    assert.equal(current.latestTermsProposal.status, "expired", "both sides sync on the expiry");
    assert.equal(current.terms.floatProtectionBaseUnits, rvd(10), "the current terms stand after expiry");
  }
  const confirm = await call("POST", `/relationships/${p.relationship.id}/terms/${proposed.body.id}/confirm`, {
    token: p.shop.token,
    body: {},
  });
  assert.equal(confirm.status, 409);
  assert.equal(confirm.body.error.details.proposalStatus, "expired");
  const decline = await call("POST", `/relationships/${p.relationship.id}/terms/${proposed.body.id}/decline`, {
    token: p.shop.token,
    body: {},
  });
  assert.equal(decline.status, 409);
  // A fresh proposal after expiry is the way forward, and a new
  // proposal over an expired one never rewrites it as replaced.
  const fresh = await call("POST", `/relationships/${p.relationship.id}/terms`, {
    token: p.supplier.token,
    body: { terms: terms(rvd(2)) },
  });
  assert.equal(fresh.status, 201);
  const row = withDb((db) => db.prepare("SELECT status FROM terms_proposals WHERE id = ?").get(proposed.body.id));
  assert.equal(row.status, "expired");
});

test("a proposal made before expiry existed carries no expiry and stays answerable", async () => {
  const p = await pair({ keep: rvd(10) });
  const oldId = "prop_0123456789abcdef";
  withDb((db) =>
    db
      .prepare(
        `INSERT INTO terms_proposals (id, relationship_id, terms_json, proposed_by, supplier_confirmed,
           retailer_confirmed, status, created_at, effective_at, expires_at, declined_by, declined_at)
         VALUES (?, ?, ?, ?, 1, 0, 'pending', ?, NULL, NULL, NULL, NULL)`,
      )
      .run(
        oldId,
        p.relationship.id,
        JSON.stringify(terms(rvd(2))),
        p.supplier.merchant.id,
        new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
      ),
  );
  const current = await view(p, p.shop.token);
  assert.equal(current.pendingTermsProposal.id, oldId, "no expiry is invented for an older proposal");
  assert.equal(current.pendingTermsProposal.expiresAt, null);
  const confirmed = await call("POST", `/relationships/${p.relationship.id}/terms/${oldId}/confirm`, {
    token: p.shop.token,
    body: {},
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.status, "applied");
  assert.equal((await view(p)).terms.floatProtectionBaseUnits, rvd(2));
});

test("other rhythms read Due with the debt unchanged, and no advance reads nothing owed", async () => {
  const weekly = await pair({ keep: rvd(2), cadence: "weekly" });
  const weeklySale = await cashSale(weekly, rvd(5));
  const weeklyReceipt = await receipt(weekly, weeklySale.id);
  assert.equal(weeklyReceipt.obligation.amountBaseUnits, rvd(3));
  assert.equal(weeklyReceipt.obligation.state, "Due");
  assert.equal((await view(weekly)).balances.advanceBalanceRemaining, rvd(100), "debt waits for settlement on a weekly rhythm");

  const noAdvance = await pair({ keep: rvd(2), advance: null });
  const sale = await cashSale(noAdvance, rvd(5));
  const noDebtReceipt = await receipt(noAdvance, sale.id);
  assert.equal(noDebtReceipt.obligation.amountBaseUnits, "0");
  assert.equal(noDebtReceipt.obligation.state, "Waived");
  assert.equal(noDebtReceipt.obligation.shareReason, "nothing_owed");
  assert.equal(noDebtReceipt.obligation.floatProtectionBaseUnits, rvd(2));
});

test("the share calculation matches the recorded figures case by case", () => {
  const share = (sale, keep, cap) =>
    computeSupplierShare({
      saleAmountBaseUnits: sale,
      supplierShareBps: 6000,
      floatProtectionBaseUnits: keep,
      uncommittedAdvanceBaseUnits: cap,
      assetDecimals: 8,
    });
  assert.deepEqual(share(rvd(5), rvd(2), rvd(100)), { amountBaseUnits: rvd(3) });
  assert.deepEqual(share(rvd(2), rvd(2), rvd(100)), { amountBaseUnits: "0", shareReason: "protected" });
  assert.deepEqual(share(rvd(5), rvd(10), rvd(100)), { amountBaseUnits: "0", shareReason: "protected" });
  assert.deepEqual(share(rvd(10), rvd(10), rvd(100)), { amountBaseUnits: "0", shareReason: "protected" });
  assert.deepEqual(share(rvd(5), rvd(2), rvd(1)), { amountBaseUnits: rvd(1) }, "the share is capped by the advance left");
  assert.deepEqual(share(rvd(5), rvd(2), "0"), { amountBaseUnits: "0", shareReason: "nothing_owed" });
  assert.deepEqual(share(rvd(3), rvd(2), rvd(100)), { amountBaseUnits: "180000000" }, "threshold, not floor");
  assert.deepEqual(share("333000000", rvd(2), rvd(100)), { amountBaseUnits: "199800000" }, "rounds down to the nearest 0.001 RVD");
  assert.deepEqual(share(rvd(5), "0", rvd(100)), { amountBaseUnits: rvd(3) }, "keep 0 protects no sale");
});

test("keep precision: 2.555 refused on invite and terms, 2.50 accepted", async () => {
  const supplier = await merchant("Precision Supplier", "supplier");
  const precise = await call("POST", "/supplier/invites", {
    token: supplier.token,
    body: { terms: terms("255500000"), trustTerms: TRUST, intendedAdvanceBaseUnits: rvd(100), asset: RVD },
  });
  assert.equal(precise.status, 400, "2.555 RVD is refused by the service as the form refuses it");
  assert.match(precise.body.error.message, /two decimal places/);
  const p = await pair({ keep: rvd(2) });
  const proposedPrecise = await call("POST", `/relationships/${p.relationship.id}/terms`, {
    token: p.supplier.token,
    body: { terms: terms("255500000") },
  });
  assert.equal(proposedPrecise.status, 400);
  const proposedFine = await call("POST", `/relationships/${p.relationship.id}/terms`, {
    token: p.supplier.token,
    body: { terms: terms("250000000") },
  });
  assert.equal(proposedFine.status, 201, "2.50 RVD is accepted");
});

test("the cap is the uncommitted advance while Due shares hold the debt open", async () => {
  const p = await pair({ keep: rvd(2) });
  const big = await cashSale(p, rvd(165));
  assert.equal((await receipt(p, big.id)).obligation.amountBaseUnits, rvd(99));
  const cappedSale = await cashSale(p, rvd(5));
  const cappedReceipt = await receipt(p, cappedSale.id);
  assert.equal(cappedReceipt.obligation.amountBaseUnits, rvd(1), "only 1 RVD of advance is uncommitted");
  assert.equal(cappedReceipt.obligation.debtBeforeBaseUnits, rvd(100), "the debt still stands at 100 while shares are Due");
  assert.equal(cappedReceipt.obligation.debtAfterSettlementBaseUnits, rvd(99));
  const committedSale = await cashSale(p, rvd(5));
  const committedReceipt = await receipt(p, committedSale.id);
  assert.equal(committedReceipt.obligation.amountBaseUnits, "0");
  assert.equal(committedReceipt.obligation.shareReason, "nothing_owed");
  assert.equal(committedReceipt.obligation.debtBeforeBaseUnits, rvd(100));
  assert.equal(committedReceipt.obligation.debtAfterSettlementBaseUnits, rvd(100));
});

test("an older database gains the new columns and keeps its rows honest", () => {
  const dir = mkdtempSync(join(tmpdir(), "rovlo-funds-keep-migration-"));
  const path = join(dir, "old.db");
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE schema_version (version INTEGER NOT NULL);
    INSERT INTO schema_version (version) VALUES (13);
    CREATE TABLE terms_proposals (
      id TEXT PRIMARY KEY, relationship_id TEXT NOT NULL, terms_json TEXT NOT NULL,
      proposed_by TEXT NOT NULL, supplier_confirmed INTEGER NOT NULL,
      retailer_confirmed INTEGER NOT NULL, status TEXT NOT NULL,
      created_at TEXT NOT NULL, effective_at TEXT
    );
    INSERT INTO terms_proposals VALUES
      ('prop_old', 'rel_old', '{}', 'mer_old', 1, 0, 'pending', '2026-12-01T00:00:00.000Z', NULL);
    CREATE TABLE obligations (
      id TEXT PRIMARY KEY, relationship_id TEXT NOT NULL, sale_id TEXT NOT NULL,
      amount_base_units TEXT NOT NULL, asset_json TEXT NOT NULL, state TEXT NOT NULL,
      pending_reason TEXT, settlement_payment_hash TEXT, settlement_proof_json TEXT,
      reversal_reason TEXT, due_at TEXT NOT NULL, terms_version INTEGER NOT NULL,
      version INTEGER NOT NULL, created_at TEXT NOT NULL
    );
    INSERT INTO obligations VALUES
      ('obl_old', 'rel_old', 'sale_old', '0', '{}', 'Waived', NULL, NULL, NULL, NULL,
       '2026-12-01T00:00:00.000Z', 1, 1, '2026-12-01T00:00:00.000Z');
  `);
  old.close();
  const db = openDatabase(path);
  try {
    const proposal = db.prepare("SELECT * FROM terms_proposals WHERE id = 'prop_old'").get();
    assert.equal(proposal.status, "pending", "the waiting proposal survives the migration");
    assert.equal(proposal.expires_at, null, "no expiry is invented for it");
    assert.equal(proposal.declined_by, null);
    const obligation = db.prepare("SELECT * FROM obligations WHERE id = 'obl_old'").get();
    assert.equal(obligation.share_reason, null, "no reason is invented for an older share");
    assert.equal(obligation.float_protection_base_units, null);
    assert.equal(obligation.debt_before_base_units, null);
    assert.equal(obligation.debt_after_settlement_base_units, null);
    assert.equal(proposal.previous_terms_json, null);
    assert.equal(proposal.superseded_by_id, null);
    assert.equal(db.prepare("SELECT version FROM schema_version").get().version, 15);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
