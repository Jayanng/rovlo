import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import {
  PAYMENT_STATUS_TEXT, INVOICE_STATUS_TEXT, OBLIGATION_STATUS_TEXT,
  SALE_STATUS_TEXT, ADVANCE_STATUS_TEXT, RELATIONSHIP_STATUS_TEXT, CADENCE_TEXT,
  ENDPOINTS, parseQrPayload, isApiError, validateReceipt, isBaseUnits,
  canTransitionPayment, canTransitionInvoice, canTransitionObligation, canTransitionSale,
  validateAsset, isChainHash, validateSaleConsistency, validateObligationConsistency,
  validateMoney, isIsoTimestamp, isRetryableError, ErrorCode, validateTerms,
  canTransitionAdvance, canTransitionRelationship,
  PAYMENT_TRANSITIONS, INVOICE_TRANSITIONS, OBLIGATION_TRANSITIONS,
  SALE_TRANSITIONS, ADVANCE_TRANSITIONS, RELATIONSHIP_TRANSITIONS,
  ApiScope, WebhookEvent, validateApiScopes, validateWebhookEvents, validateWebhookUrl,
  WEBHOOK_SIGNATURE_HEADER, WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
  WEBHOOK_EVENT_HEADER, WEBHOOK_DELIVERY_HEADER,
  validateLspRegistrationRequest, validateLspNetworkConfig, validateLspRegistration,
  validateLspRegistrationExchange,
  MerchantRole, ROLE_TEXT, AppHeldPaymentReason,
  verifyWebhookSignature, validateAppHeldPaymentRequest, validatePublicConfig,
  validatePushConfig, validatePushPreferences, validatePushPreferencesUpdate,
  validatePushSubscriptionRequest, validatePushSubscriptionDeleteRequest,
  validatePushTestResult, validatePushNotificationPayload, validateHold, validateKeysend, validateLargeSettlement,
  validateTrialClaimRequest, validateTrialClaimResult, validateTrialDemoSale,
  SupplierInviteStatus, SUPPLIER_INVITE_STATUS_TEXT, isSupplierInviteCode,
  validateSupplierInvite, validateCreateSupplierInviteRequest,
  validateShopInviteCodeRequest, validateAcceptSupplierInviteRequest, validateTrustTermsAgreement,
  PayLinkStatus, PAY_LINK_STATUS_TEXT, SalePayLinkStatus, SALE_PAY_LINK_STATUS_TEXT,
  CustomerClaimState, CUSTOMER_CLAIM_STATE_TEXT,
  PAY_LINK_TTL_SECONDS, PAY_LINK_RESERVATION_SECONDS, PAY_LINK_CHECKING_SECONDS,
  PAY_LINK_FEE_CAP_BASE_UNITS, CUSTOMER_CLAIM_RVD_BASE_UNITS, CUSTOMER_CLAIM_CKB_BASE_UNITS,
  CUSTOMER_FRESH_WALLET_MAX_CLEAR_BASE_UNITS, CUSTOMER_SESSION_DAYS,
  isPayLinkAttemptId, validatePayLinkAttemptRequest, validatePayLinkPaymentRequest,
  validatePayLinkView, validateSalePayLink, validatePayLinkFeeCoverRequest,
  validatePayLinkFeeCoverView, validateCustomerWalletProofRequest,
  validateCustomerClaimStatus, validateCustomerSession, validateCustomerClaimView,
  validateCustomerChannelAcceptRequest, validateCustomerChannelAcceptResult,
  computeSupplierShare, validateTermsProposal,
} from "../dist/index.js";

const CHAIN = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606";
const CCBTC = {
  code: "ccBTC", decimals: 8,
  udtTypeScript: {
    codeHash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
    hashType: "type",
    args: "0x6d0cc2e3a8059f36dbee473e14b2b05d19a4d69f5bfd2a7abdc71fd32eece546",
  },
};

test("every status word has plain text", () => {
  for (const map of [PAYMENT_STATUS_TEXT, INVOICE_STATUS_TEXT, OBLIGATION_STATUS_TEXT, SALE_STATUS_TEXT, ADVANCE_STATUS_TEXT, RELATIONSHIP_STATUS_TEXT, CADENCE_TEXT]) {
    for (const [key, text] of Object.entries(map)) {
      assert.ok(text.length > 0, `${key} has no plain text`);
    }
  }
  assert.equal(INVOICE_STATUS_TEXT.Paid, "Paid");
  assert.equal(OBLIGATION_STATUS_TEXT.Pending, "Waiting to settle");
});

test("QR payload round-trips and rejects bad shapes", () => {
  const payload = { v: 1, chainHash: CHAIN, tillId: "till_abc", saleId: "sale_xyz", amountBaseUnits: "150000000", asset: { code: "CKB", decimals: 8 }, invoice: "fibt1example" };
  const parsed = parseQrPayload(JSON.stringify(payload));
  assert.equal(parsed.saleId, "sale_xyz");
  assert.equal(parsed.amountBaseUnits, "150000000");
  assert.equal(parsed.chainHash, CHAIN);
  assert.throws(() => parseQrPayload(JSON.stringify({ ...payload, v: 2 })));
  assert.throws(() => parseQrPayload(JSON.stringify({ ...payload, amountBaseUnits: "1.5" })));
  assert.throws(() => parseQrPayload(JSON.stringify({ ...payload, tillId: "12345" })));
  assert.throws(() => parseQrPayload(JSON.stringify({ ...payload, chainHash: "testnet" })));
  assert.throws(() => parseQrPayload(JSON.stringify({ ...payload, chainHash: undefined })));
});

test("UDT asset payloads carry their type script", () => {
  const payload = { v: 1, chainHash: CHAIN, tillId: "till_abc", saleId: "sale_udt", amountBaseUnits: "1000000", asset: CCBTC, invoice: "fibt1example" };
  const parsed = parseQrPayload(JSON.stringify(payload));
  assert.equal(parsed.asset.udtTypeScript.codeHash, CCBTC.udtTypeScript.codeHash);
  assert.deepEqual(validateAsset(CCBTC), []);
  assert.ok(validateAsset({ code: "ccBTC", decimals: 8, udtTypeScript: { codeHash: "0x1234", hashType: "type", args: "0x00" } }).length > 0);
  assert.ok(isChainHash(CHAIN));
  assert.ok(!isChainHash("0x1234"));
});

test("state machines reject illegal jumps", () => {
  assert.ok(canTransitionPayment("Created", "Inflight"));
  assert.ok(canTransitionPayment("Inflight", "Success"));
  assert.ok(!canTransitionPayment("Created", "Success"));
  assert.ok(!canTransitionPayment("Success", "Failed"));
  assert.ok(canTransitionInvoice("Open", "Received"));
  assert.ok(canTransitionInvoice("Received", "Paid"));
  assert.ok(!canTransitionInvoice("Open", "Paid"));
  assert.ok(!canTransitionInvoice("Paid", "Open"));
  assert.ok(canTransitionObligation("Due", "Pending"));
  assert.ok(canTransitionObligation("Pending", "Settled"));
  assert.ok(canTransitionObligation("Settled", "Reversed"));
  assert.ok(canTransitionObligation("Reversed", "Due"));
  assert.ok(!canTransitionObligation("Due", "Settled"));
  assert.ok(!canTransitionObligation("Settled", "Pending"));
  assert.ok(!canTransitionObligation("Settled", "Adjusted"), "settled obligations are immutable");
  assert.ok(canTransitionObligation("Due", "Waived"));
  assert.ok(!canTransitionObligation("Waived", "Due"));
  assert.ok(canTransitionSale("AwaitingPayment", "Paid"));
  assert.ok(canTransitionSale("Paid", "Refunded"));
  assert.ok(!canTransitionSale("Cancelled", "Paid"));
  assert.ok(canTransitionSale("AwaitingPayment", "Expired"));
  assert.ok(canTransitionSale("Expired", "AwaitingPayment"));
  assert.ok(!canTransitionSale("Expired", "Paid"), "an expired sale needs a fresh invoice before it can be paid");
});

test("base units are integer strings only", () => {
  assert.ok(isBaseUnits("0"));
  assert.ok(isBaseUnits("5000000"));
  assert.ok(!isBaseUnits("0.05"));
  assert.ok(!isBaseUnits("-5"));
  assert.ok(!isBaseUnits(""));
});

test("receipt validation catches false settlement claims", () => {
  const good = {
    saleId: "sale_1", tillId: "till_1", relationshipId: "rel_1", chainHash: CHAIN,
    amountBaseUnits: "150000000", asset: { code: "CKB", decimals: 8 },
    paymentMethod: "fiber", paymentHash: "0xabababababababababababababababababababababababababababababababab", invoiceStatus: "Paid", feeBaseUnits: "1000",
    obligation: {
      id: "obl_1", amountBaseUnits: "90000000", state: "Settled", settlementPaymentHash: "0xdededededededededededededededededededededededededededededededede",
      settlementProof: {
        paymentHash: "0xdededededededededededededededededededededededededededededededede", preimageRevealed: true, amountBaseUnits: "90000000",
        assetCode: "CKB", chainHash: CHAIN, recipientRole: "supplier", settledAt: "2026-12-07T09:00:41Z",
      },
    },
    createdAt: "2026-12-07T09:00:00Z", paidAt: "2026-12-07T09:00:41Z",
  };
  assert.deepEqual(validateReceipt(good), []);
  const lying = { ...good, obligation: { id: "obl_1", amountBaseUnits: "90000000", state: "Settled" } };
  assert.ok(validateReceipt(lying).length > 0);
  const payerOnly = { ...good, obligation: { id: "obl_1", amountBaseUnits: "90000000", state: "Settled", settlementPaymentHash: "0xdededededededededededededededededededededededededededededededede", settlementProof: { paymentHash: "0xdededededededededededededededededededededededededededededededede", preimageRevealed: false, amountBaseUnits: "90000000", assetCode: "CKB", chainHash: CHAIN, recipientRole: "supplier", settledAt: "2026-12-07T09:00:41Z" } } };
  assert.ok(validateReceipt(payerOnly).length > 0);
  const unboundProof = { ...good, obligation: { ...good.obligation, settlementProof: { ...good.obligation.settlementProof, amountBaseUnits: "1" } } };
  assert.ok(validateReceipt(unboundProof).length > 0);
  const wrongChainProof = { ...good, obligation: { ...good.obligation, settlementProof: { ...good.obligation.settlementProof, chainHash: "0x" + "00".repeat(32) } } };
  const cashReceipt = {
    ...good, paymentMethod: "cash", paymentHash: null, feeBaseUnits: "0",
    obligation: {
      id: "obl_1", amountBaseUnits: "0", state: "Waived",
      shareReason: "protected", floatProtectionBaseUnits: "1000000000",
    },
  };
  assert.deepEqual(validateReceipt(cashReceipt), [], "a cash receipt with a protected share validates");
  assert.ok(validateReceipt({ ...cashReceipt, paymentHash: "0x" + "ab".repeat(32) }).length > 0, "cash receipts never carry a Fiber hash");
  assert.ok(validateReceipt({ ...cashReceipt, paymentHash: "cash_sale_1" }).length > 0, "cash receipts carry no payment reference at all");
  assert.ok(validateReceipt({ ...good, paymentHash: null }).length > 0, "fiber receipts require a payment hash");
  assert.ok(
    validateReceipt({ ...cashReceipt, obligation: { ...cashReceipt.obligation, amountBaseUnits: "1" } }).length > 0,
    "a share reason never sits on a share that is owed",
  );
  assert.ok(
    validateReceipt({ ...cashReceipt, obligation: { id: "obl_1", amountBaseUnits: "0", state: "Waived", shareReason: "protected" } }).length > 0,
    "a protected reason carries Funds to always keep as it stood",
  );
  const snapshotReceipt = {
    ...cashReceipt,
    obligation: {
      ...cashReceipt.obligation, supplierShareBps: 6000,
      debtBeforeBaseUnits: "10000000000", debtAfterSettlementBaseUnits: "10000000000",
    },
  };
  assert.deepEqual(validateReceipt(snapshotReceipt), [], "the debt snapshot validates when it adds up");
  assert.ok(
    validateReceipt({
      ...snapshotReceipt,
      obligation: { ...snapshotReceipt.obligation, debtAfterSettlementBaseUnits: "9700000000" },
    }).length > 0,
    "a debt snapshot that does not add up is refused",
  );
  assert.ok(
    validateReceipt({
      ...snapshotReceipt,
      obligation: { ...snapshotReceipt.obligation, debtAfterSettlementBaseUnits: undefined },
    }).length > 0,
    "the debt snapshot carries both figures or neither",
  );
  assert.ok(validateReceipt(wrongChainProof).length > 0);
  const pendingNoReason = { ...good, obligation: { id: "obl_1", amountBaseUnits: "90000000", state: "Pending" } };
  assert.ok(validateReceipt(pendingNoReason).length > 0);
  const reversedNoReason = { ...good, obligation: { id: "obl_1", amountBaseUnits: "90000000", state: "Reversed" } };
  assert.ok(validateReceipt(reversedNoReason).length > 0);
  const wrongChain = { ...good, chainHash: "0x1234" };
  assert.ok(validateReceipt(wrongChain).length > 0);
  // The settlement fee and recorded route of the settled attempt
  // validate together, and per-hop fees must add up exactly.
  const hop = (target, outpoint, received, fee) => ({
    targetPubkey: target, channelOutpoint: outpoint, amountReceivedBaseUnits: received, feeBaseUnits: fee,
  });
  const routed = {
    ...good,
    obligation: {
      ...good.obligation,
      settlementFeeBaseUnits: "300000",
      settlementHops: [
        hop("03" + "22".repeat(32), "0x" + "01".repeat(36), "90300000", "300000"),
        hop("03" + "33".repeat(32), "0x" + "02".repeat(36), "90000000", "0"),
      ],
    },
  };
  assert.deepEqual(validateReceipt(routed), [], "a settled receipt with exact fee and route validates");
  const feeMismatch = {
    ...routed,
    obligation: { ...routed.obligation, settlementFeeBaseUnits: "299999" },
  };
  assert.ok(validateReceipt(feeMismatch).length > 0, "hop fees that do not add up are refused");
  const feeBeforeSettled = {
    ...good,
    obligation: { id: "obl_1", amountBaseUnits: "90000000", state: "Pending", pendingReason: "waiting", settlementFeeBaseUnits: "300000" },
  };
  assert.ok(validateReceipt(feeBeforeSettled).length > 0, "a settlement fee before settlement is refused");
  const badHop = {
    ...routed,
    obligation: { ...routed.obligation, settlementHops: [hop("not-a-key", "0x1234", "90000000", "300000")] },
  };
  assert.ok(validateReceipt(badHop).length > 0, "a malformed hop is refused");
  const emptyRoute = { ...routed, obligation: { ...routed.obligation, settlementHops: [] } };
  assert.ok(validateReceipt(emptyRoute).length > 0, "an empty route is refused; absent means not recorded");
});

test("error shape is recognized", () => {
  assert.ok(isApiError({ error: { code: "not_found", message: "Sale not found.", details: {} } }));
  assert.ok(!isApiError({ error: "not_found" }));
  assert.ok(!isApiError(null));
});

test("endpoint list is unique and complete", () => {
  const seen = new Set();
  for (const e of ENDPOINTS) {
    const key = `${e.method} ${e.path}`;
    assert.ok(!seen.has(key), `duplicate endpoint ${key}`);
    seen.add(key);
  }
  assert.ok(seen.has("GET /health"));
  assert.ok(seen.has("POST /sales"));
  assert.ok(seen.has("POST /obligations/:id/retry"));
  assert.ok(seen.has("GET /lsp/config"));
  assert.ok(seen.has("POST /lsp/registration"));
  assert.ok(seen.has("GET /liquidity"));
  assert.ok(seen.has("POST /liquidity/top-up-requests"));
  assert.ok(seen.has("POST /sales/:id/app-held-payment"));
  assert.ok(seen.has("POST /auth/otp/request"));
  assert.ok(seen.has("POST /auth/otp/verify"));
  assert.ok(seen.has("GET /relationships"));
  assert.ok(seen.has("GET /api-keys"));
  assert.ok(seen.has("GET /webhooks"));
  assert.ok(seen.has("DELETE /webhooks/:id"));
  assert.ok(seen.has("POST /trial/claim"));
  assert.ok(seen.has("POST /trial/lsp/config"));
  assert.ok(seen.has("POST /trial/lsp/registration"));
  assert.ok(seen.has("POST /trial/lsp/accept-channel"));
  assert.ok(seen.has("POST /trial/demo-sale"));
  assert.ok(seen.has("GET /trial/demo-sale/:id"));
  assert.ok(seen.has("POST /supplier/invites"));
  assert.ok(seen.has("GET /supplier/invites"));
  assert.ok(seen.has("POST /supplier/invites/:id/revoke"));
  assert.ok(seen.has("POST /shop/invites/preview"));
  assert.ok(seen.has("POST /shop/invites/accept"));
  assert.ok(seen.has("POST /shop/invites/decline"));
  assert.ok(seen.has("POST /sales/:id/pay-link"));
  assert.ok(seen.has("GET /pay/:token"));
  assert.ok(seen.has("POST /pay/:token/reserve"));
  assert.ok(seen.has("POST /pay/:token/release"));
  assert.ok(seen.has("POST /pay/:token/payment"));
  assert.ok(seen.has("POST /pay/:token/fee-cover"));
  assert.ok(seen.has("POST /customer/wallet/challenge"));
  assert.ok(seen.has("POST /customer/wallet/verify"));
  assert.ok(seen.has("POST /customer/claim"));
  assert.ok(seen.has("GET /customer/claim"));
  assert.ok(seen.has("POST /customer/lsp/config"));
  assert.ok(seen.has("POST /customer/lsp/registration"));
  assert.ok(seen.has("POST /customer/lsp/accept-channel"));
  assert.equal(ENDPOINTS.length, 104);
  for (const path of ["/advances", "/obligations", "/audit-events", "/relationships", "/api-keys", "/webhooks", "/sales", "/receipts", "/supplier/invites"]) {
    const e = ENDPOINTS.find((x) => x.method === "GET" && x.path === path);
    assert.equal(e.paginated, true, `${path} must be paginated`);
  }
  for (const e of ENDPOINTS) {
    assert.ok(["public", "session", "api-key", "either", "customer-session"].includes(e.auth), `${e.method} ${e.path} missing auth`);
    // Creates that return a secret are never stored for replay, so
    // they carry no idempotent mark. Pay link attempt calls and
    // the customer claim answer a live state and are never stored
    // either; the attempt identifier and the claim record are the
    // repeat guards. Every other write carries the mark.
    const neverStored = e.method === "POST" && (e.path === "/api-keys" || e.path === "/webhooks" || e.path === "/lsp/registration" || e.path === "/auth/otp/verify" || e.path === "/auth/wallet/verify" || e.path === "/trial/claim" || e.path === "/trial/lsp/registration" || e.path === "/supplier/invites" || e.path === "/sales/:id/pay-link" || e.path === "/pay/:token/reserve" || e.path === "/pay/:token/release" || e.path === "/pay/:token/payment" || e.path === "/pay/:token/fee-cover" || e.path === "/customer/wallet/verify" || e.path === "/customer/claim" || e.path === "/customer/lsp/registration");
    if (e.write && neverStored) {
      assert.notEqual(e.idempotent, true, `${e.method} ${e.path} must not store its answer for replay`);
    } else if (e.write) {
      assert.equal(e.idempotent, true, `${e.method} ${e.path} must be idempotent`);
    }
  }
});

test("API key scopes map to the endpoints that accept keys", () => {
  const knownScopes = new Set(Object.values(ApiScope));
  assert.deepEqual([...knownScopes].sort(), ["advances.create", "records.read", "sales.create", "settlement.read"]);
  const expected = new Map([
    ["POST /advances", "advances.create"],
    ["GET /advances", "records.read"],
    ["POST /sales", "sales.create"],
    ["GET /sales/:id", "records.read"],
    ["GET /sales", "records.read"],
    ["GET /payments/:paymentHash", "settlement.read"],
    ["GET /obligations", "settlement.read"],
    ["GET /obligations/:id", "settlement.read"],
    ["GET /receipts/:saleId", "records.read"],
    ["GET /receipts", "records.read"],
    ["GET /audit-events", "records.read"],
  ]);
  let eitherCount = 0;
  for (const e of ENDPOINTS) {
    const key = `${e.method} ${e.path}`;
    if (e.auth === "either") {
      eitherCount += 1;
      assert.ok(knownScopes.has(e.scope), `${key} must carry a known scope`);
      assert.equal(e.scope, expected.get(key), `${key} scope`);
    } else {
      assert.equal(e.scope, undefined, `${key} must carry no scope`);
    }
  }
  assert.equal(eitherCount, 11);
  assert.equal(ENDPOINTS.length, 104);
});

test("every endpoint names the role its caller must hold", () => {
  assert.deepEqual(Object.values(MerchantRole).sort(), ["retailer", "supplier"]);
  assert.equal(ROLE_TEXT.supplier, "Supplier");
  assert.equal(ROLE_TEXT.retailer, "Retailer");
  const roles = new Set(["supplier", "retailer", "party", "owner", "signed-in", "customer", "public"]);
  const expected = new Map([
    ["GET /health", "public"],
    ["GET /proof/:paymentHash", "public"],
    ["GET /config", "public"],
    ["POST /auth/session", "public"],
    ["POST /auth/otp/request", "public"],
    ["POST /auth/otp/verify", "public"],
    ["POST /auth/wallet/challenge", "public"],
    ["POST /auth/wallet/verify", "public"],
    ["POST /auth/wallet/link-challenge", "owner"],
    ["POST /auth/wallet/link", "owner"],
    ["GET /auth/wallet/links", "owner"],
    ["POST /merchants", "public"],
    ["POST /waitlist", "public"],
    ["GET /merchants/:id", "owner"],
    ["POST /merchants/:id/tills", "owner"],
    ["GET /tills/:tillId", "public"],
    ["POST /relationships", "signed-in"],
    ["GET /relationships", "signed-in"],
    ["POST /relationships/:id/accept", "retailer"],
    ["GET /relationships/:id", "party"],
    ["POST /relationships/:id/terms", "party"],
    ["POST /relationships/:id/terms/:proposalId/confirm", "party"],
    ["POST /relationships/:id/terms/:proposalId/decline", "party"],
    ["POST /relationships/:id/pause", "party"],
    ["POST /relationships/:id/resume", "party"],
    ["POST /relationships/:id/trust-terms", "party"],
    ["POST /relationships/:id/advance-pause", "supplier"],
    ["POST /relationships/:id/advance-resume", "supplier"],
    ["POST /relationships/:id/advance-resume-request", "retailer"],
    ["POST /relationships/:id/close", "party"],
    ["POST /supplier/invites", "supplier"],
    ["GET /supplier/invites", "supplier"],
    ["POST /supplier/invites/:id/revoke", "supplier"],
    ["POST /shop/invites/preview", "retailer"],
    ["POST /shop/invites/accept", "retailer"],
    ["POST /shop/invites/decline", "retailer"],
    ["POST /advances", "supplier"],
    ["POST /advances/:id/confirm", "retailer"],
    ["POST /advances/:id/dispute", "retailer"],
    ["GET /advances", "party"],
    ["POST /sales", "retailer"],
    ["GET /sales", "party"],
    ["GET /sales/:id", "party"],
    ["POST /sales/:id/cancel", "retailer"],
    ["POST /sales/:id/invoice", "retailer"],
    ["POST /sales/:id/refund", "retailer"],
    ["POST /sales/:id/app-held-payment", "retailer"],
    ["GET /payments/:paymentHash", "party"],
    ["POST /sales/:id/cash-payment", "retailer"],
    ["GET /obligations", "party"],
    ["GET /obligations/:id", "party"],
    ["POST /obligations/:id/retry", "party"],
    ["POST /obligations/:id/dispute", "party"],
    ["POST /obligations/:id/adjust", "party"],
    ["POST /obligations/:id/adjust/:proposalId/confirm", "party"],
    ["GET /receipts/:saleId", "party"],
    ["GET /receipts", "party"],
    ["GET /audit-events", "party"],
    ["POST /api-keys", "owner"],
    ["GET /api-keys", "owner"],
    ["DELETE /api-keys/:id", "owner"],
    ["POST /webhooks", "owner"],
    ["GET /webhooks", "owner"],
    ["DELETE /webhooks/:id", "owner"],
    ["GET /lsp/config", "signed-in"],
    ["POST /lsp/registration", "owner"],
    ["GET /liquidity", "signed-in"],
    ["POST /liquidity/top-up-requests", "owner"],
    ["GET /push/config", "owner"],
    ["GET /push/preferences", "owner"],
    ["PUT /push/preferences", "owner"],
    ["POST /push/subscriptions", "owner"],
    ["DELETE /push/subscriptions", "owner"],
    ["POST /push/test", "owner"],
    ["GET /relationships/:id/large-settlement", "party"],
    ["POST /relationships/:id/large-settlement", "retailer"],
    ["GET /relationships/:id/keysend-payout", "party"],
    ["POST /relationships/:id/keysend-payout", "retailer"],
    ["GET /relationships/:id/hold-invoice", "party"],
    ["POST /relationships/:id/hold-invoice", "retailer"],
    ["POST /relationships/:id/hold-invoice/fund", "supplier"],
    ["POST /relationships/:id/hold-invoice/confirm", "retailer"],
    ["POST /relationships/:id/hold-invoice/cancel", "party"],
    ["POST /relationships/:id/hold-invoice/dispute", "party"],
    ["POST /relationships/:id/large-settlement/cancel", "retailer"],
    ["POST /trial/claim", "public"],
    ["POST /trial/lsp/config", "public"],
    ["POST /trial/lsp/registration", "public"],
    ["POST /trial/lsp/accept-channel", "public"],
    ["POST /trial/demo-sale", "public"],
    ["GET /trial/demo-sale/:id", "public"],
    ["POST /sales/:id/pay-link", "retailer"],
    ["GET /pay/:token", "public"],
    ["POST /pay/:token/reserve", "public"],
    ["POST /pay/:token/release", "public"],
    ["POST /pay/:token/payment", "public"],
    ["POST /pay/:token/fee-cover", "customer"],
    ["POST /customer/wallet/challenge", "public"],
    ["POST /customer/wallet/verify", "public"],
    ["POST /customer/claim", "customer"],
    ["GET /customer/claim", "customer"],
    ["POST /customer/lsp/config", "customer"],
    ["POST /customer/lsp/registration", "customer"],
    ["POST /customer/lsp/accept-channel", "customer"],
  ]);
  assert.equal(expected.size, 104, "the expected role map covers every endpoint");
  const seen = new Set();
  for (const e of ENDPOINTS) {
    const key = `${e.method} ${e.path}`;
    seen.add(key);
    assert.ok(roles.has(e.role), `${key} names a known role`);
    assert.equal(e.role, expected.get(key), `${key} role`);
    if (e.auth === "public") assert.equal(e.role, "public", `${key} is public`);
    if (e.role === "customer") assert.equal(e.auth, "customer-session", `${key} needs a customer session`);
    if (e.auth === "customer-session") assert.equal(e.role, "customer", `${key} is a customer route`);
    if (e.role === "supplier" || e.role === "retailer") {
      assert.ok(e.auth === "session" || e.auth === "either", `${key} role calls need a credential`);
    }
  }
  assert.deepEqual([...seen].sort(), [...expected.keys()].sort(), "the endpoint set matches the expected set exactly");
  const otpRequest = ENDPOINTS.find((e) => e.path === "/auth/otp/request");
  assert.equal(otpRequest.auth, "public", "code requests need no credential");
  assert.equal(otpRequest.idempotent, true, "code requests honour the idempotency key");
  const otpVerify = ENDPOINTS.find((e) => e.path === "/auth/otp/verify" || e.path === "/auth/wallet/verify");
  assert.equal(otpVerify.auth, "public", "code sign-in needs no credential");
  assert.notEqual(otpVerify.idempotent, true, "code sign-in returns a session token and is never stored for replay");
  const walletVerify = ENDPOINTS.find((e) => e.path === "/auth/wallet/verify");
  assert.equal(walletVerify.auth, "public", "wallet sign-in needs no prior credential");
  assert.notEqual(walletVerify.idempotent, true, "wallet sign-in returns a session token and is never stored for replay");
  const recording = ENDPOINTS.find((e) => e.path === "/sales/:id/app-held-payment");
  assert.equal(recording.auth, "session", "app-held recording is session only");
  assert.equal(recording.idempotent, true, "app-held recording honours the idempotency key");
  for (const reason of Object.values(AppHeldPaymentReason)) {
    assert.match(reason, /^[a-z_]+$/, "refusal reasons are machine-readable names");
  }
});

test("API scope and webhook validators accept good input and refuse bad input", () => {
  assert.deepEqual(validateApiScopes(["sales.create"]), []);
  assert.deepEqual(validateApiScopes(["sales.create", "records.read", "settlement.read", "advances.create"]), []);
  assert.ok(validateApiScopes([]).length > 0, "empty scopes refused");
  assert.ok(validateApiScopes(["sales.delete"]).length > 0, "unknown scope refused");
  assert.ok(validateApiScopes(["records.read", "records.read"]).length > 0, "duplicate scope refused");
  assert.ok(validateApiScopes("records.read").length > 0, "a bare string is not a scope list");
  assert.ok(validateApiScopes(undefined).length > 0);

  assert.deepEqual(validateWebhookEvents(["sale.paid", "obligation.settled"]), []);
  assert.deepEqual(validateWebhookEvents(Object.values(WebhookEvent)), []);
  assert.ok(validateWebhookEvents([]).length > 0, "empty events refused");
  assert.ok(validateWebhookEvents(["sale.created"]).length > 0, "unknown event refused");
  assert.ok(validateWebhookEvents(["sale.paid", "sale.paid"]).length > 0, "duplicate event refused");

  assert.deepEqual(validateWebhookUrl("https://hooks.example.com/rovlo"), []);
  assert.ok(validateWebhookUrl("http://hooks.example.com/rovlo").length > 0, "plain http refused");
  assert.ok(validateWebhookUrl("http://127.0.0.1:9000/hook").length > 0, "plain http refused even for loopback at the contract layer");
  assert.ok(validateWebhookUrl("https://user:pass@hooks.example.com/rovlo").length > 0, "credentials in the url refused");
  assert.ok(validateWebhookUrl("not a url").length > 0);
  assert.ok(validateWebhookUrl("").length > 0);
  assert.ok(validateWebhookUrl(undefined).length > 0);

  assert.equal(WEBHOOK_SIGNATURE_HEADER, "Rovlo-Signature");
  assert.equal(WEBHOOK_EVENT_HEADER, "Rovlo-Event");
  assert.equal(WEBHOOK_DELIVERY_HEADER, "Rovlo-Delivery");
  assert.equal(WEBHOOK_SIGNATURE_TOLERANCE_SECONDS, 300);
});

test("webhook signature algorithm matches the documented form", () => {
  const secret = "whsec_testsecret";
  const body = JSON.stringify({ id: "whd_1", event: "sale.paid", createdAt: "2026-12-07T09:00:00Z", data: { saleId: "sale_1" } });
  const now = 1765100000;
  // The signing key is the SHA-256 hex of the secret; the signature
  // is HMAC-SHA256 hex over the timestamp, a dot, and the body.
  const signingKey = createHash("sha256").update(secret).digest("hex");
  assert.match(signingKey, /^[0-9a-f]{64}$/);
  const signature = createHmac("sha256", signingKey).update(`${now}.${body}`).digest("hex");
  const header = `t=${now},v1=${signature}`;
  assert.match(header, /^t=1765100000,v1=[0-9a-f]{64}$/);
  const tampered = createHmac("sha256", signingKey).update(`${now}.${body.replace("sale_1", "sale_2")}`).digest("hex");
  assert.notEqual(tampered, signature, "a changed body signs differently");
  const otherKey = createHash("sha256").update("whsec_other").digest("hex");
  const otherSignature = createHmac("sha256", otherKey).update(`${now}.${body}`).digest("hex");
  assert.notEqual(otherSignature, signature, "the wrong secret signs differently");
  assert.ok(Math.abs(now + 299 - now) <= WEBHOOK_SIGNATURE_TOLERANCE_SECONDS, "inside the tolerance window");
  assert.ok(Math.abs(now + 301 - now) > WEBHOOK_SIGNATURE_TOLERANCE_SECONDS, "a stale timestamp falls outside the window");
});

test("the contract webhook verifier accepts the signer output and refuses the rest", () => {
  const secret = "whsec_testsecret";
  const body = JSON.stringify({ id: "whd_1", event: "sale.paid", createdAt: "2026-12-07T09:00:00Z", data: { saleId: "sale_1", note: "₦500 ✓" } });
  const now = 1765100000;
  const signingKey = createHash("sha256").update(secret).digest("hex");
  const sign = (key, timestamp, text) => createHmac("sha256", key).update(`${timestamp}.${text}`).digest("hex");
  const header = `t=${now},v1=${sign(signingKey, now, body)}`;
  assert.ok(verifyWebhookSignature(secret, body, header, now), "a signer-produced header verifies, unicode body included");
  assert.ok(verifyWebhookSignature(secret, body, header, now + 300), "the window edge verifies");
  assert.ok(verifyWebhookSignature(secret, body, header, now - 300), "the early window edge verifies");
  assert.ok(!verifyWebhookSignature(secret, body, header, now + 301), "a stale timestamp is refused");
  assert.ok(!verifyWebhookSignature(secret, body.replace("sale_1", "sale_2"), header, now), "a changed body is refused");
  assert.ok(!verifyWebhookSignature("whsec_other", body, header, now), "the wrong secret is refused");
  assert.ok(!verifyWebhookSignature(secret, body, `t=${now},v1=${"0".repeat(64)}`, now), "a forged signature is refused");
  assert.ok(!verifyWebhookSignature(secret, body, `v1=${sign(signingKey, now, body)},t=${now}`, now), "a reordered header is refused");
  assert.ok(!verifyWebhookSignature(secret, body, `t=${now}`, now), "a header without a signature is refused");
  assert.ok(!verifyWebhookSignature(secret, body, `t=soon,v1=${sign(signingKey, now, body)}`, now), "a non-numeric timestamp is refused");
  assert.ok(!verifyWebhookSignature(secret, body, `t=${now},v1=xyz`, now), "a non-hex signature is refused");
  assert.ok(!verifyWebhookSignature("", body, header, now), "an empty secret is refused");
  assert.ok(!verifyWebhookSignature(secret, body, header, Number.NaN), "a non-finite clock is refused");
  assert.ok(!verifyWebhookSignature(secret, body, `t=${now}, v1=${sign(signingKey, now, body)}`, now), "inner header spacing is refused");
  assert.ok(!verifyWebhookSignature(secret, body, `t=0${now},v1=${sign(signingKey, now, body)}`, now), "a padded timestamp is refused");
  assert.ok(!verifyWebhookSignature(secret, body, `t=${now},v1=${sign(signingKey, now, body).toUpperCase()}`, now), "uppercase hex is refused");
  assert.ok(!verifyWebhookSignature(secret, body, ` ${header} `, now), "surrounding whitespace is refused");
  const longBody = "x".repeat(5000);
  const longHeader = `t=${now},v1=${sign(signingKey, now, longBody)}`;
  assert.ok(verifyWebhookSignature(secret, longBody, longHeader, now), "a body spanning many hash blocks verifies");
});

test("app-held payment requests carry an invoice and an optional matching hash", () => {
  const hash = "0x" + "ab".repeat(32);
  assert.deepEqual(validateAppHeldPaymentRequest({ invoice: "fibt1example" }), []);
  assert.deepEqual(validateAppHeldPaymentRequest({ invoice: "fibt1example", paymentHash: hash }), []);
  assert.ok(validateAppHeldPaymentRequest({}).length > 0, "a request without an invoice is refused");
  assert.ok(validateAppHeldPaymentRequest({ invoice: "" }).length > 0);
  assert.ok(validateAppHeldPaymentRequest({ invoice: "fibt1example", paymentHash: "0x1234" }).length > 0, "a malformed hash is refused");
  assert.ok(validateAppHeldPaymentRequest(null).length > 0);
  assert.ok(validateAppHeldPaymentRequest([{ invoice: "fibt1example" }]).length > 0, "an array request is refused");
  assert.ok(validateAppHeldPaymentRequest({ invoice: "   " }).length > 0, "a blank invoice is refused");
  assert.ok(validateAppHeldPaymentRequest({ invoice: "f".repeat(9000) }).length > 0, "an oversized invoice is refused");
});

test("an obligation detail pending proposal must belong to the obligation", () => {
  const obligation = {
    id: "obl_1", relationshipId: "rel_1", saleId: "sale_1", amountBaseUnits: "90000000",
    asset: { code: "CKB", decimals: 8 }, state: "Due",
    version: 1, createdAt: "2026-12-07T09:00:41Z", dueAt: "2026-12-07T09:00:41Z",
  };
  const proposal = {
    id: "adj_1", obligationId: "obl_1", newAmountBaseUnits: "45000000", reason: "damaged stock",
    proposedBy: "mer_1", supplierConfirmed: true, retailerConfirmed: false, status: "pending",
    createdAt: "2026-12-07T10:00:00Z", expiresAt: "2026-12-14T10:00:00Z",
  };
  assert.deepEqual(validateObligationConsistency({ ...obligation, pendingProposal: proposal }), []);
  assert.ok(validateObligationConsistency({ ...obligation, pendingProposal: { ...proposal, obligationId: "obl_2" } }).length > 0, "a proposal for another obligation is refused");
  assert.ok(validateObligationConsistency({ ...obligation, pendingProposal: { ...proposal, status: "applied" } }).length > 0, "an applied proposal is not pending");
});

test("cross-object invariants hold the settlement rules", () => {
  const sale = {
    id: "sale_1", tillId: "till_1", relationshipId: "rel_1", amountBaseUnits: "150000000",
    asset: { code: "CKB", decimals: 8 }, status: "Paid", paymentMethod: "fiber",
    attempts: [{ paymentHash: "0xabc", payerStatus: "Success", invoiceStatus: "Paid", createdAt: "2026-12-07T09:00:00Z" }],
    version: 2, createdAt: "2026-12-07T09:00:00Z", paidAt: "2026-12-07T09:00:41Z",
  };
  assert.deepEqual(validateSaleConsistency(sale), []);
  const { paidAt: _dropped, ...paidWithoutTime } = sale;
  assert.ok(validateSaleConsistency(paidWithoutTime).length > 0, "a Paid sale carries its paid time");
  assert.ok(validateSaleConsistency({ ...sale, status: "AwaitingPayment" }).length > 0, "an unpaid sale carries no paid time");
  const superseded = { ...sale, attempts: [...sale.attempts, { paymentHash: "0xdef", payerStatus: "Created", invoiceStatus: "Open", createdAt: "2026-12-07T09:01:00Z" }] };
  assert.ok(validateSaleConsistency(superseded).length > 0, "only the active invoice settles a sale");
  const payerOnlySale = { ...sale, attempts: [{ paymentHash: "0xabc", payerStatus: "Success", invoiceStatus: "Received", createdAt: "2026-12-07T09:00:00Z" }] };
  assert.ok(validateSaleConsistency(payerOnlySale).length > 0);
  const expiredSale = { ...paidWithoutTime, status: "Expired", attempts: [{ paymentHash: "0xabc", payerStatus: "Created", invoiceStatus: "Expired", createdAt: "2026-12-07T09:00:00Z" }] };
  assert.deepEqual(validateSaleConsistency(expiredSale), []);
  assert.ok(validateSaleConsistency({ ...expiredSale, paidAt: "2026-12-07T09:05:00Z" }).length > 0, "an expired sale carries no paid time");
  assert.ok(validateSaleConsistency({ ...expiredSale, attempts: sale.attempts }).length > 0, "an expired sale carries no paid attempt");
  const obligation = {
    id: "obl_1", relationshipId: "rel_1", saleId: "sale_1", amountBaseUnits: "90000000",
    asset: { code: "CKB", decimals: 8 }, state: "Pending", pendingReason: "supplier node unreachable",
    version: 3, createdAt: "2026-12-07T09:00:41Z",
  };
  assert.deepEqual(validateObligationConsistency(obligation), []);
  const settledNoProof = { ...obligation, state: "Settled", pendingReason: undefined };
  assert.ok(validateObligationConsistency(settledNoProof).length > 0);
  assert.deepEqual(validateMoney("100"), []);
  assert.ok(validateMoney("0").length > 0);
  assert.ok(validateMoney("1.5").length > 0);
  assert.ok(isIsoTimestamp("2026-12-07T09:00:41Z"));
  assert.ok(!isIsoTimestamp("2026-12-07 09:00:41"));
});

test("retryable errors are a fixed, named set", () => {
  assert.ok(isRetryableError(ErrorCode.CounterpartyOffline));
  assert.ok(isRetryableError(ErrorCode.RateLimited));
  assert.ok(!isRetryableError(ErrorCode.ValidationError));
  assert.ok(!isRetryableError(ErrorCode.VersionConflict));
  assert.ok(!isRetryableError(ErrorCode.IdempotencyConflict));
  assert.equal(ErrorCode.VersionConflict, "version_conflict");
  assert.equal(ErrorCode.IdempotencyConflict, "idempotency_conflict");
});

test("terms validation and lifecycle guards", () => {
  const terms = { cadence: "per_sale", supplierShareBps: 6000, floatProtectionBaseUnits: "2000000000", graceDays: 3, disputeWindowHours: 48 };
  assert.deepEqual(validateTerms(terms), []);
  assert.ok(validateTerms({ ...terms, supplierShareBps: 10001 }).length > 0);
  assert.deepEqual(validateTerms({ ...terms, supplierShareBps: 0 }), []);
  assert.deepEqual(validateTerms({ ...terms, supplierShareBps: 10000 }), []);
  assert.ok(validateTerms({ ...terms, supplierShareBps: -1 }).length > 0);
  assert.ok(validateTerms({ ...terms, cadence: "monthly" }).length > 0);
  assert.ok(validateTerms({ ...terms, floatProtectionBaseUnits: "20.5" }).length > 0);
  assert.ok(canTransitionAdvance("Recorded", "Confirmed"));
  assert.ok(canTransitionAdvance("Confirmed", "Disputed"));
  assert.ok(!canTransitionAdvance("Confirmed", "Recorded"));
  assert.ok(canTransitionRelationship("Invited", "Active"));
  assert.ok(canTransitionRelationship("Active", "Paused"));
  assert.ok(!canTransitionRelationship("Closed", "Active"));
});

test("live backend health matches the contract", async (t) => {
  const base = process.env.ROVLO_BACKEND_URL ?? "http://127.0.0.1:8787";
  let res;
  try {
    res = await fetch(`${base}/health`);
  } catch {
    t.skip(`backend not reachable at ${base}`);
    return;
  }
  const body = await res.json();
  assert.equal(body.service, "rovlo-backend");
  assert.ok(Array.isArray(body.nodes));
  assert.equal(body.nodes.length, 3);
  for (const node of body.nodes) {
    assert.equal(typeof node.role, "string");
    assert.equal(typeof node.reachable, "boolean");
    if (node.reachable) {
      assert.ok(node.info.pubkey.length > 0);
      assert.ok(Array.isArray(node.channels));
    }
  }
  if (body.ok) assert.equal(res.status, 200);
});

test("waived obligations carry no settlement data", () => {
  const waived = {
    id: "obl_1", relationshipId: "rel_1", saleId: "sale_1", amountBaseUnits: "0",
    asset: { code: "CKB", decimals: 8 }, state: "Waived",
    dueAt: "2026-12-07T00:00:00.000Z", version: 1, createdAt: "2026-12-07T00:00:00.000Z",
  };
  assert.deepEqual(validateObligationConsistency(waived), []);
  const hash = "0x" + "ab".repeat(32);
  assert.ok(validateObligationConsistency({ ...waived, settlementPaymentHash: hash }).length > 0);
  const proof = { paymentHash: hash, preimageRevealed: true, amountBaseUnits: "0", assetCode: "CKB", chainHash: CHAIN, recipientRole: "supplier", settledAt: "2026-12-07T09:00:41Z" };
  assert.ok(validateObligationConsistency({ ...waived, settlementProof: proof }).length > 0);
});

test("LSP registration request validator accepts a signed request and refuses malformed ones", () => {
  const good = {
    rootSignerPubkey: "03" + "ab".repeat(32),
    requestId: "0x" + "cd".repeat(32),
    signedAt: "0x1a25017510e",
    signature: "ef".repeat(64),
  };
  assert.deepEqual(validateLspRegistrationRequest(good), []);
  assert.ok(validateLspRegistrationRequest({ ...good, signature: "ef".repeat(65) }).length > 0, "65-byte signature refused");
  assert.ok(validateLspRegistrationRequest({ ...good, rootSignerPubkey: "04" + "ab".repeat(32) }).length > 0, "uncompressed key prefix refused");
  assert.ok(validateLspRegistrationRequest({ ...good, rootSignerPubkey: "02" + "ff".repeat(32) }).length > 0, "key outside the curve field refused");
  assert.ok(validateLspRegistrationRequest({ ...good, rootSignerPubkey: "02" + "00".repeat(32) }).length > 0, "key off the curve refused");
  assert.ok(validateLspRegistrationRequest({ ...good, rootSignerPubkey: "02" + "CD".repeat(32) }).length > 0, "uppercase key refused");
  assert.ok(validateLspRegistrationRequest({ ...good, signedAt: "0x01a25017510e" }).length > 0, "signedAt with leading zeros refused");
  assert.ok(validateLspRegistrationRequest({ ...good, signedAt: "0x" + "1".repeat(17) }).length > 0, "signedAt beyond 64 bits refused");
  assert.ok(validateLspRegistrationRequest({ ...good, rootSignerPubkey: "0x03" + "ab".repeat(32) }).length > 0, "0x prefix refused");
  assert.ok(validateLspRegistrationRequest({ ...good, requestId: "0x" + "cd".repeat(16) }).length > 0, "short request id refused");
  assert.ok(validateLspRegistrationRequest({ ...good, signedAt: "1765000000000" }).length > 0, "decimal signedAt refused");
  assert.ok(validateLspRegistrationRequest({ ...good, signature: "ef".repeat(32) }).length > 0, "short signature refused");
  assert.ok(validateLspRegistrationRequest({ ...good, signature: "0x" + "ef".repeat(64) }).length > 0, "prefixed signature refused");
  assert.ok(validateLspRegistrationRequest(undefined).length > 0);
});

test("LSP network config validator accepts a complete config and refuses drift", () => {
  const script = (args) => ({ codeHash: "0x" + "12".repeat(32), hashType: "type", args });
  const good = {
    rpcUrl: "http://127.0.0.1:8257",
    wsUrl: "ws://127.0.0.1:8259",
    nodePublicKey: "03" + "ab".repeat(32),
    network: {
      currency: "Fibt",
      fundingLock: script("0x"),
      commitmentLock: script("0x"),
      commitmentCellDeps: 2,
      epochDurationMs: 14400000,
      minimumShutdownFeeBaseUnits: "100000000",
      fundingCellDeps: [{ outPoint: { txHash: "0x" + "34".repeat(32), index: "0x1" }, depType: "code" }],
      udtAssets: [
        {
          code: "RVD",
          typeScript: script("0x3317ed02"),
          commitmentCellDeps: 3,
          autoAcceptAmountBaseUnits: "100000000000",
        },
      ],
    },
    fundingTerms: {
      defaultFundingLockScript: script("0xfa949866"),
      minCkbFundingBaseUnits: "10000000000",
    },
  };
  assert.deepEqual(validateLspNetworkConfig(good), []);
  // A UDT asset carries its own commitment dep count: for RVD the
  // commitment lock deps plus the asset deps total 3, one more than
  // the native count of 2. The validator keeps both counts explicit
  // so the app never builds a UDT commitment with the native count.
  assert.equal(good.network.udtAssets[0].commitmentCellDeps, good.network.commitmentCellDeps + 1);
  assert.ok(validateLspNetworkConfig({ ...good, nodePublicKey: "03" + "ab".repeat(31) }).length > 0, "short node key refused");
  const noDeps = structuredClone(good);
  noDeps.network.fundingCellDeps = [];
  assert.ok(validateLspNetworkConfig(noDeps).length > 0, "empty funding deps refused");
  const dupAsset = structuredClone(good);
  dupAsset.network.udtAssets.push({ ...good.network.udtAssets[0] });
  assert.ok(validateLspNetworkConfig(dupAsset).length > 0, "duplicate asset code refused");
  const badCount = structuredClone(good);
  badCount.network.udtAssets[0].commitmentCellDeps = 0;
  assert.ok(validateLspNetworkConfig(badCount).length > 0, "empty dep count refused");
  const badFee = structuredClone(good);
  badFee.network.minimumShutdownFeeBaseUnits = "1.5";
  assert.ok(validateLspNetworkConfig(badFee).length > 0, "decimal fee refused");
  assert.ok(validateLspNetworkConfig({ ...good, rpcUrl: "http://lsp.example.com:8257" }).length > 0, "plain http off loopback refused");
  assert.ok(validateLspNetworkConfig({ ...good, rpcUrl: "https://lsp.example.com:8257" }).length === 0, "https accepted");
  assert.ok(validateLspNetworkConfig({ ...good, wsUrl: "ws://lsp.example.com:8259" }).length > 0, "plain ws off loopback refused");
  assert.ok(validateLspNetworkConfig({ ...good, rpcUrl: "not a url" }).length > 0, "malformed rpcUrl refused");
  const oddArgs = structuredClone(good);
  oddArgs.network.fundingLock.args = "0x123";
  assert.ok(validateLspNetworkConfig(oddArgs).length > 0, "odd-length script args refused");
  const paddedIndex = structuredClone(good);
  paddedIndex.network.fundingCellDeps[0].outPoint.index = "0x01";
  assert.ok(validateLspNetworkConfig(paddedIndex).length > 0, "padded out point index refused");
  const bigCount = structuredClone(good);
  bigCount.network.commitmentCellDeps = 65;
  assert.ok(validateLspNetworkConfig(bigCount).length > 0, "dep count beyond the bound refused");
  const dupDep = structuredClone(good);
  dupDep.network.fundingCellDeps.push({ ...good.network.fundingCellDeps[0] });
  assert.ok(validateLspNetworkConfig(dupDep).length > 0, "duplicate funding dep refused");
  const dupScript = structuredClone(good);
  dupScript.network.udtAssets.push({ ...good.network.udtAssets[0], code: "OTHER" });
  assert.ok(validateLspNetworkConfig(dupScript).length > 0, "duplicate asset type script refused");
  const lowAssetCount = structuredClone(good);
  lowAssetCount.network.udtAssets[0].commitmentCellDeps = 1;
  assert.ok(validateLspNetworkConfig(lowAssetCount).length > 0, "asset dep count below native refused");
  const hugeFee = structuredClone(good);
  hugeFee.network.minimumShutdownFeeBaseUnits = "18446744073709551616";
  assert.ok(validateLspNetworkConfig(hugeFee).length > 0, "shutdown fee beyond Uint64 refused");
  const zeroFunding = structuredClone(good);
  zeroFunding.fundingTerms.minCkbFundingBaseUnits = "0";
  assert.ok(validateLspNetworkConfig(zeroFunding).length > 0, "empty minimum funding refused");
  assert.ok(validateLspNetworkConfig({ ...good, rpcUrl: "https://lsp.example.com:8257/?x=1" }).length > 0, "rpcUrl with query refused");
  assert.ok(validateLspNetworkConfig({ ...good, wsUrl: "wss://lsp.example.com:8259/#frag" }).length > 0, "wsUrl with fragment refused");
});

test("LSP registration validator requires the one-time token and a bound tenant", () => {
  const good = {
    merchantId: "mer_1",
    accessToken: "token-value",
    accessTokenExpiresAt: "2026-12-08T00:00:00.000Z",
    tenant: {
      tenantId: "ab".repeat(32),
      rootSignerPubkey: "03" + "ab".repeat(32),
      invoicePubkey: "02" + "22".repeat(32),
      channels: [],
      createdAt: "2026-12-07T00:00:00.000Z",
      runtimeStatus: "active",
    },
  };
  assert.deepEqual(validateLspRegistration(good), []);
  assert.ok(validateLspRegistration({ ...good, accessToken: "" }).length > 0, "empty token refused");
  assert.ok(validateLspRegistration({ ...good, accessToken: "bad\ntoken" }).length > 0, "token with line break refused");
  assert.ok(validateLspRegistration({ ...good, accessTokenExpiresAt: "soon" }).length > 0, "non-timestamp expiry refused");
  assert.ok(validateLspRegistration({ ...good, accessTokenExpiresAt: "2026-02-31T00:00:00Z" }).length > 0, "impossible calendar date refused");
  const badTenant = structuredClone(good);
  badTenant.tenant.tenantId = "0x" + "ab".repeat(32);
  assert.ok(validateLspRegistration(badTenant).length > 0, "prefixed tenant id refused");
  const badChannel = structuredClone(good);
  badChannel.tenant.channels = [{ channelId: "0x1234", online: true }];
  assert.ok(validateLspRegistration(badChannel).length > 0, "short channel id refused");
  assert.ok(validateLspRegistration({ ...good, accessToken: "bad token" }).length > 0, "token with a space refused");
  const dupChannel = structuredClone(good);
  const channel = { channelId: "0x" + "56".repeat(32), online: true };
  dupChannel.tenant.channels = [channel, { ...channel }];
  assert.ok(validateLspRegistration(dupChannel).length > 0, "duplicate channel refused");
  assert.ok(validateLspRegistration({ ...good, accessToken: "bad+token" }).length > 0, "token outside the base64url alphabet refused");
  const earlyExpiry = structuredClone(good);
  earlyExpiry.accessTokenExpiresAt = "2026-12-06T00:00:00.000Z";
  assert.ok(validateLspRegistration(earlyExpiry).length > 0, "expiry before tenant creation refused");
  const request = {
    rootSignerPubkey: good.tenant.rootSignerPubkey,
    requestId: "0x" + "cd".repeat(32),
    signedAt: "0x1a25017510e",
    signature: "ef".repeat(64),
  };
  assert.deepEqual(validateLspRegistrationExchange(request, good), []);
  const mismatched = structuredClone(good);
  mismatched.tenant.rootSignerPubkey = "02" + "22".repeat(32);
  assert.ok(validateLspRegistrationExchange(request, mismatched).length > 0, "response for another identity refused");
});

test("live backend LSP config matches the contract", async (t) => {
  const base = process.env.ROVLO_BACKEND_URL ?? "http://127.0.0.1:8787";
  try {
    await fetch(`${base}/health`);
  } catch {
    t.skip(`backend not reachable at ${base}`);
    return;
  }
  const email = `lsp-check-${Date.now()}@example.com`;
  const signUp = await fetch(`${base}/merchants`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "LSP Contract Check", email, password: "correct horse battery" }),
  });
  assert.equal(signUp.status, 201, "merchant creation for the LSP config check");
  const signIn = await fetch(`${base}/auth/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "correct horse battery" }),
  });
  assert.equal(signIn.status, 200, "session for the LSP config check");
  const token = (await signIn.json()).token;
  const res = await fetch(`${base}/lsp/config`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 503) {
    const refusal = await res.json().catch(() => null);
    if (refusal?.error?.message === "App-held channels are not available on this server.") {
      t.skip("LSP path not configured on this backend");
      return;
    }
  }
  assert.equal(res.status, 200, "LSP config is served to a signed-in merchant");
  const config = await res.json();
  assert.deepEqual(validateLspNetworkConfig(config), [], "live LSP config satisfies the contract");
  const rvd = config.network.udtAssets.find((a) => a.code === "RVD");
  assert.ok(rvd, "RVD is served as an LSP asset");
  assert.equal(rvd.commitmentCellDeps, 3, "RVD commitment dep count matches the node template");
  const anonymous = await fetch(`${base}/lsp/config`);
  assert.equal(anonymous.status, 401, "anonymous config reads are refused");
  const anonymousRegistration = await fetch(`${base}/lsp/registration`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(anonymousRegistration.status, 401, "anonymous registration is refused");
  const malformed = await fetch(`${base}/lsp/registration`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ rootSignerPubkey: "nope" }),
  });
  assert.equal(malformed.status, 400, "malformed registration is refused");
  const malformedBody = await malformed.json();
  assert.equal(malformedBody.error?.code, "validation_error");
});

test("live backend roles and record lists match the contract", async (t) => {
  const base = process.env.ROVLO_BACKEND_URL ?? "http://127.0.0.1:8787";
  try {
    await fetch(`${base}/health`);
  } catch {
    t.skip(`backend not reachable at ${base}`);
    return;
  }
  const stamp = Date.now();
  const signUp = async (name, email) => {
    const created = await fetch(`${base}/merchants`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, email, password: "correct horse battery" }),
    });
    assert.equal(created.status, 201, "merchant creation for the roles check");
    const merchant = await created.json();
    const signIn = await fetch(`${base}/auth/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "correct horse battery" }),
    });
    assert.equal(signIn.status, 200, "session for the roles check");
    const session = await signIn.json();
    assert.ok(Array.isArray(session.roles), "sign-in returns role assignments");
    assert.equal(session.merchant.id, merchant.id);
    return { merchant, token: session.token, roles: session.roles };
  };
  const supplier = await signUp("Roles Supplier", `roles-supplier-${stamp}@example.com`);
  const retailer = await signUp("Roles Retailer", `roles-retailer-${stamp}@example.com`);
  assert.deepEqual(supplier.roles, [], "a fresh merchant holds no roles yet");

  const emptyRelationships = await fetch(`${base}/relationships`, {
    headers: { Authorization: `Bearer ${retailer.token}` },
  });
  assert.equal(emptyRelationships.status, 200);
  assert.deepEqual((await emptyRelationships.json()).items, []);

  const invite = await fetch(`${base}/relationships`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${supplier.token}` },
    body: JSON.stringify({
      retailerId: retailer.merchant.id,
      terms: { cadence: "per_sale", supplierShareBps: 6000, floatProtectionBaseUnits: "0", graceDays: 3, disputeWindowHours: 48 },
    }),
  });
  assert.equal(invite.status, 201, "supplier invites the retailer");
  const relationship = await invite.json();

  const supplierAccept = await fetch(`${base}/relationships/${relationship.id}/accept`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${supplier.token}` },
    body: JSON.stringify({}),
  });
  assert.equal(supplierAccept.status, 403, "the supplier cannot accept their own invitation");
  assert.equal((await supplierAccept.json()).error?.details?.requiredRole, "retailer");

  const accept = await fetch(`${base}/relationships/${relationship.id}/accept`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${retailer.token}` },
    body: JSON.stringify({}),
  });
  assert.equal(accept.status, 200, "the retailer accepts");

  const retailerList = await fetch(`${base}/relationships?role=retailer`, {
    headers: { Authorization: `Bearer ${retailer.token}` },
  });
  const retailerItems = (await retailerList.json()).items;
  assert.ok(retailerItems.some((entry) => entry.id === relationship.id), "the relationship lists under the retailer role");
  const supplierAsRetailer = await fetch(`${base}/relationships?role=retailer`, {
    headers: { Authorization: `Bearer ${supplier.token}` },
  });
  assert.ok(!(await supplierAsRetailer.json()).items.some((entry) => entry.id === relationship.id));

  const profile = await fetch(`${base}/merchants/${supplier.merchant.id}`, {
    headers: { Authorization: `Bearer ${supplier.token}` },
  });
  const profileBody = await profile.json();
  assert.deepEqual(profileBody.roles, [{ relationshipId: relationship.id, role: "supplier" }]);

  const keyCreate = await fetch(`${base}/api-keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${retailer.token}` },
    body: JSON.stringify({ label: "Contract check key", scopes: ["records.read"] }),
  });
  assert.equal(keyCreate.status, 201);
  const keyBody = await keyCreate.json();
  const keyList = await fetch(`${base}/api-keys`, { headers: { Authorization: `Bearer ${retailer.token}` } });
  const keyItems = (await keyList.json()).items;
  const listed = keyItems.find((entry) => entry.id === keyBody.id);
  assert.ok(listed, "the created key lists for its owner");
  assert.ok(!("secret" in listed), "a listed key carries no secret");

  const hookCreate = await fetch(`${base}/webhooks`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${retailer.token}` },
    body: JSON.stringify({ url: "https://example.com/rovlo-hook", events: ["sale.paid"] }),
  });
  assert.equal(hookCreate.status, 201);
  const hookBody = await hookCreate.json();
  assert.ok(typeof hookBody.secret === "string" && hookBody.secret.length > 0, "creation shows the secret once");
  const hookList = await fetch(`${base}/webhooks`, { headers: { Authorization: `Bearer ${retailer.token}` } });
  assert.equal(hookList.status, 200);
  const hookItems = (await hookList.json()).items;
  const listedHook = hookItems.find((entry) => entry.id === hookBody.id);
  assert.ok(listedHook, "the created subscription lists for its owner");
  assert.ok(!("secret" in listedHook) && !JSON.stringify(listedHook).includes(hookBody.secret), "a listed subscription carries no secret");
  const hookDisable = await fetch(`${base}/webhooks/whs_0000000000000000`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${retailer.token}` },
  });
  assert.equal(hookDisable.status, 404, "disabling an unknown subscription answers not found");

  const config = await fetch(`${base}/config`);
  assert.equal(config.status, 200, "the public config reads without a credential");
  const configBody = await config.json();
  assert.deepEqual(validatePublicConfig(configBody), [], "the served config matches the contract shape");

  const detail = await fetch(`${base}/relationships/${relationship.id}`, {
    headers: { Authorization: `Bearer ${supplier.token}` },
  });
  const detailBody = await detail.json();
  assert.equal(detailBody.lastSaleAt, null, "no sale yet, so no last sale time");
  assert.equal(detailBody.pendingTermsProposal, null, "no terms proposal waits yet");

  const salesList = await fetch(`${base}/sales?relationshipId=${relationship.id}`, {
    headers: { Authorization: `Bearer ${supplier.token}` },
  });
  assert.equal(salesList.status, 200);
  assert.deepEqual((await salesList.json()).items, [], "the sales list starts empty");
  const receiptsList = await fetch(`${base}/receipts?relationshipId=${relationship.id}`, {
    headers: { Authorization: `Bearer ${supplier.token}` },
  });
  assert.equal(receiptsList.status, 200);
  assert.deepEqual((await receiptsList.json()).items, [], "the receipts list starts empty");

  const close = await fetch(`${base}/relationships/${relationship.id}/close`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${supplier.token}` },
    body: "{}",
  });
  assert.equal(close.status, 200, "a relationship with nothing open closes");
  assert.equal((await close.json()).status, "Closed");
  const closeAgain = await fetch(`${base}/relationships/${relationship.id}/close`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${supplier.token}` },
    body: "{}",
  });
  assert.equal(closeAgain.status, 409, "closing a closed relationship is refused");
});

test("the public config carries an https explorer origin", () => {
  assert.deepEqual(validatePublicConfig({ network: "testnet", explorerBaseUrl: "https://pudge.explorer.nervos.org" }), []);
  assert.ok(validatePublicConfig({ network: "testnet", explorerBaseUrl: "http://pudge.explorer.nervos.org" }).length > 0, "http is refused");
  assert.ok(validatePublicConfig({ network: "testnet", explorerBaseUrl: "https://pudge.explorer.nervos.org/" }).length > 0, "a trailing slash is refused");
  assert.ok(validatePublicConfig({ network: "testnet", explorerBaseUrl: "https://pudge.explorer.nervos.org/tx" }).length > 0, "a path is refused");
  assert.ok(validatePublicConfig({ network: "", explorerBaseUrl: "https://pudge.explorer.nervos.org" }).length > 0, "a blank network is refused");
  assert.ok(validatePublicConfig(null).length > 0);
});

test("transition guards match the tables for every state pair", () => {
  const suites = [
    [PAYMENT_TRANSITIONS, canTransitionPayment],
    [INVOICE_TRANSITIONS, canTransitionInvoice],
    [OBLIGATION_TRANSITIONS, canTransitionObligation],
    [SALE_TRANSITIONS, canTransitionSale],
    [ADVANCE_TRANSITIONS, canTransitionAdvance],
    [RELATIONSHIP_TRANSITIONS, canTransitionRelationship],
  ];
  for (const [table, guard] of suites) {
    const states = Object.keys(table);
    for (const from of states) {
      for (const to of states) {
        assert.equal(guard(from, to), table[from].includes(to), `${from} to ${to}`);
      }
    }
  }
});

test("push validators accept good input and refuse bad input", () => {
  const publicKey = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 7)]).toString("base64url");
  const auth = Buffer.alloc(16, 3).toString("base64url");
  assert.deepEqual(validatePushConfig({ enabled: true, publicKey }), []);
  assert.deepEqual(validatePushConfig({ enabled: false, publicKey: null }), []);
  assert.ok(validatePushConfig({ enabled: true, publicKey: null }).length > 0);
  assert.ok(validatePushConfig({ enabled: false, publicKey }).length > 0, "no key is served while push is off");

  const preferences = {
    saleSettled: true, advance: false, liquidityLow: true,
    invites: true, weeklySummary: false, subscribedDevices: 2,
  };
  assert.deepEqual(validatePushPreferences(preferences), []);
  assert.ok(validatePushPreferences({ ...preferences, subscribedDevices: -1 }).length > 0);
  assert.ok(validatePushPreferences({ ...preferences, advance: "yes" }).length > 0);

  assert.deepEqual(validatePushPreferencesUpdate({ advance: false }), []);
  assert.deepEqual(validatePushPreferencesUpdate({ saleSettled: true, invites: false }), []);
  assert.ok(validatePushPreferencesUpdate({}).length > 0, "an empty update names nothing");
  assert.ok(validatePushPreferencesUpdate({ advances: false }).length > 0, "a misspelled kind is refused");
  assert.ok(validatePushPreferencesUpdate({ subscribedDevices: 3 }).length > 0, "the device count is read-only");
  assert.ok(validatePushPreferencesUpdate({ advance: 0 }).length > 0);

  const subscription = {
    endpoint: "https://push.example.com/send/abc123",
    keys: { p256dh: publicKey, auth },
  };
  assert.deepEqual(validatePushSubscriptionRequest(subscription), []);
  assert.ok(validatePushSubscriptionRequest({ ...subscription, endpoint: "http://push.example.com/send/abc" }).length > 0);
  assert.ok(validatePushSubscriptionRequest({ ...subscription, keys: { p256dh: auth, auth } }).length > 0);
  assert.ok(validatePushSubscriptionRequest({ ...subscription, keys: { p256dh: publicKey, auth: publicKey } }).length > 0);
  assert.ok(validatePushSubscriptionRequest({ endpoint: subscription.endpoint }).length > 0);
  assert.deepEqual(validatePushSubscriptionDeleteRequest({ endpoint: subscription.endpoint }), []);
  assert.ok(validatePushSubscriptionDeleteRequest({}).length > 0);

  assert.deepEqual(validatePushTestResult({ sent: 2, failed: 1 }), []);
  assert.ok(validatePushTestResult({ sent: -1, failed: 0 }).length > 0);

  assert.deepEqual(validatePushNotificationPayload({
    kind: "saleSettled", title: "Sale settled", body: "1.5 RVD settled.",
    url: "/#/retailer/receipts?sale=sale_1",
  }), []);
  assert.ok(validatePushNotificationPayload({ kind: "sale", title: "x", body: "y" }).length > 0);
  assert.ok(validatePushNotificationPayload({ kind: "test", title: "", body: "y" }).length > 0);
});

test("large settlement validator holds proof to supplier confirmation", () => {
  const asset = { code: "RVD", decimals: 8 };
  const hop = (amount) => ({
    targetPubkey: "02" + "ab".repeat(32),
    channelOutpoint: "0x" + "cd".repeat(36),
    amountReceivedBaseUnits: amount,
  });
  const record = {
    id: "lgs_abc", relationshipId: "rel_abc", state: "settled",
    amountBaseUnits: "8500000000", asset, obligationIds: ["obl_1", "obl_2"],
    paymentHash: "0x" + "ef".repeat(32), maxParts: 12,
    parts: [
      { amountBaseUnits: "3000000000", hops: [hop("3000000000")] },
      { amountBaseUnits: "3000000000", hops: [hop("3000000000")] },
      { amountBaseUnits: "2500000000", hops: [hop("2500000000")] },
    ],
    totalFeeBaseUnits: "5500000", supplierConfirmed: true,
    createdAt: "2026-12-15T09:00:00.000Z", updatedAt: "2026-12-15T09:01:00.000Z",
    settledAt: "2026-12-15T09:01:00.000Z",
  };
  const view = {
    relationshipId: "rel_abc", state: "settled", amountBaseUnits: "8500000000",
    asset, obligationCount: 2, advanceTotalBaseUnits: "10000000000",
    alreadyRepaidBaseUnits: "1500000000", stillOwedAfterBaseUnits: "0",
    maxParts: 12, settlement: record,
  };
  assert.deepEqual(validateLargeSettlement(view), []);
  assert.ok(validateLargeSettlement({ ...view, settlement: { ...record, supplierConfirmed: false } }).length > 0,
    "settled without supplier confirmation refused");
  assert.ok(validateLargeSettlement({ ...view, settlement: { ...record, parts: record.parts.slice(0, 2) } }).length > 0,
    "parts that do not add up refused");
  assert.ok(validateLargeSettlement({
    ...view, state: "sending",
    settlement: { ...record, state: "sending", supplierConfirmed: false, settledAt: undefined },
  }).length > 0, "a total fee before settled refused");
  const ready = { ...view, state: "ready", settlement: null };
  assert.deepEqual(validateLargeSettlement(ready), []);
  assert.ok(validateLargeSettlement({ ...ready, maxParts: 1 }).length > 0, "one part is not multi-part");
});

test("keysend validator never allows a recipient confirmation", () => {
  const asset = { code: "RVD", decimals: 8 };
  const record = {
    id: "ks_abc", relationshipId: "rel_abc", state: "sent",
    targetPubkey: "02" + "ab".repeat(32), amountBaseUnits: "300000000", asset,
    paymentHash: "0x" + "ef".repeat(32), feeBaseUnits: "1000000",
    balanceBeforeBaseUnits: "1000000000", balanceAfterBaseUnits: "699000000",
    recipientConfirmed: false,
    createdAt: "2026-12-15T09:00:00.000Z", updatedAt: "2026-12-15T09:01:00.000Z",
    sentAt: "2026-12-15T09:01:00.000Z",
  };
  const view = {
    relationshipId: "rel_abc", state: "sent", asset,
    maxAmountBaseUnits: "1000000000", payout: record,
  };
  assert.deepEqual(validateKeysend(view), []);
  assert.ok(validateKeysend({ ...view, payout: { ...record, recipientConfirmed: true } }).length > 0,
    "a recipient confirmation claim refused");
  assert.ok(validateKeysend({ ...view, payout: { ...record, paymentHash: null } }).length > 0,
    "sent without a payment hash refused");
  assert.deepEqual(validateKeysend({ ...view, state: "form", payout: null }), []);
});

test("hold validator states the operator trust and holds release to the advance", () => {
  const asset = { code: "RVD", decimals: 8 };
  const record = {
    id: "hold_abc", relationshipId: "rel_abc", state: "released",
    reference: "HOLD-100-ABC", amountBaseUnits: "10000000000", asset,
    windowHours: 6, paymentHash: "0x" + "ef".repeat(32),
    operatorTrusted: true, releaseKeyHolder: "Rovlo",
    expiresAt: "2026-12-15T15:00:00.000Z", fundedAt: "2026-12-15T09:05:00.000Z",
    releasedAt: "2026-12-15T10:00:00.000Z", advanceId: "adv_abc",
    createdAt: "2026-12-15T09:00:00.000Z", updatedAt: "2026-12-15T10:00:00.000Z",
  };
  const view = {
    relationshipId: "rel_abc", state: "released", asset,
    maxAmountBaseUnits: "100000000000", defaultWindowHours: 6, hold: record,
  };
  assert.deepEqual(validateHold(view), []);
  assert.ok(validateHold({ ...view, hold: { ...record, operatorTrusted: false } }).length > 0,
    "hiding the operator trust refused");
  assert.ok(validateHold({ ...view, hold: { ...record, advanceId: undefined } }).length > 0,
    "released without the advance refused");
  assert.deepEqual(validateHold({ ...view, state: "terms", hold: null }), []);
});

test("trial validators hold the fixed amounts and the demo split", () => {
  const address = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq0efx5ueqldalx4sr4n7rem4cv8cngq3kcyk4ydl";
  assert.deepEqual(validateTrialClaimRequest({ address }), []);
  assert.ok(validateTrialClaimRequest({ address: "ckb1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq0efx5ueqldalx4sr4n7rem4cv8cngq3kcyk4ydl" }).length > 0,
    "a mainnet address refused");
  assert.ok(validateTrialClaimRequest({}).length > 0, "a missing address refused");
  const claim = {
    trialToken: "ab".repeat(32),
    address,
    amountRvdBaseUnits: "10000000000",
    amountCkbBaseUnits: "17000000000",
    txHash: "0x" + "cd".repeat(32),
    nextClaimAt: "2026-12-17T10:00:00.000Z",
    explorerUrl: "https://pudge.explorer.nervos.org/transaction/0x" + "cd".repeat(32),
  };
  assert.deepEqual(validateTrialClaimResult(claim), []);
  assert.ok(validateTrialClaimResult({ ...claim, amountRvdBaseUnits: "1000000000" }).length > 0,
    "a different RVD amount refused");
  assert.ok(validateTrialClaimResult({ ...claim, trialToken: "short" }).length > 0,
    "a short trial token refused");
  const asset = {
    code: "RVD", decimals: 8,
    udtTypeScript: {
      codeHash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
      hashType: "type",
      args: "0x3317ed02a56e10fdd29bfb9bb687c9976e4eacbc59da9d4185420b8e3725370c00000000",
    },
  };
  const demo = {
    id: "sale_trial1",
    sale: { id: "sale_trial1" },
    invoice: "fibt1trialinvoice",
    qrPayload: {
      v: 1, chainHash: CHAIN, tillId: "till_trial1", saleId: "sale_trial1",
      amountBaseUnits: "500000000", asset, invoice: "fibt1trialinvoice",
    },
    status: "AwaitingPayment",
    amountBaseUnits: "500000000",
    asset,
    supplierShareBps: 6000,
    supplierShareBaseUnits: "300000000",
    shopShareBaseUnits: "200000000",
    debtBeforeBaseUnits: "10000000000",
    debtAfterBaseUnits: "9700000000",
    tillLabel: "Trial till",
    shopName: "Rovlo trial shop",
    supplierName: "Rovlo trial supplier",
    proofUrl: null,
    debt: {
      supplierShareBps: 6000,
      advanceBaseUnits: "10000000000",
      saleAmountBaseUnits: "500000000",
      supplierShareBaseUnits: "300000000",
      outstandingBaseUnits: "0",
      settledBaseUnits: "0",
      advanceBalanceRemainingBaseUnits: "10000000000",
    },
    obligation: null,
    settlement: { state: null, paymentHash: null, proofHash: null, proof: null },
    paymentHash: "0x" + "ef".repeat(32),
    proofHash: null,
    reused: false,
    createdAt: "2026-12-16T10:00:00.000Z",
    paidAt: null,
  };
  assert.deepEqual(validateTrialDemoSale(demo), []);
  assert.ok(validateTrialDemoSale({ ...demo, amountBaseUnits: "600000000" }).length > 0,
    "a different demo amount refused");
  assert.ok(validateTrialDemoSale({ ...demo, invoice: null }).length > 0,
    "a waiting demo sale without an invoice refused");
  assert.ok(validateTrialDemoSale({ ...demo, proofHash: "0x" + "ab".repeat(32) }).length > 0,
    "a proof hash before settlement refused");
});

test("supplier invite shapes and validators hold the code rules", () => {
  assert.deepEqual(Object.values(SupplierInviteStatus).sort(), ["accepted", "declined", "expired", "revoked", "waiting"]);
  for (const status of Object.values(SupplierInviteStatus)) {
    assert.ok(SUPPLIER_INVITE_STATUS_TEXT[status].length > 0, `${status} has plain text`);
  }
  assert.ok(isSupplierInviteCode("ROVLO-AB23-CD45"));
  assert.ok(!isSupplierInviteCode("ROVLO-AB10-CD45"), "look-alike characters never appear in a code");
  assert.ok(!isSupplierInviteCode("rovlo-ab23-cd45"), "the stored shape is upper case with dashes");
  assert.ok(!isSupplierInviteCode("ROVLO-AB23"));

  const terms = { cadence: "per_sale", supplierShareBps: 6000, floatProtectionBaseUnits: "0", graceDays: 3, disputeWindowHours: 48 };
  const trustTerms = { stockThroughRovlo: true, cashShareDue: true, supplierMayPause: true, warningDays: 4 };
  const invite = {
    id: "inv_0123456789abcdef", status: "waiting", codeHint: "CD45", terms,
    trustWarningDays: 4, intendedAdvanceBaseUnits: "10000000000",
    asset: { code: "RVD", decimals: 8 }, intendedGoods: "Rice and oil",
    expiresAt: "2026-12-23T09:00:00.000Z", createdAt: "2026-12-16T09:00:00.000Z",
    acceptedRelationshipId: null,
  };
  assert.deepEqual(validateSupplierInvite(invite), []);
  assert.deepEqual(
    validateSupplierInvite({ ...invite, status: "accepted", acceptedRelationshipId: "rel_0123456789abcdef" }),
    [],
  );
  assert.ok(validateSupplierInvite({ ...invite, status: "accepted" }).length > 0, "accepted names its relationship");
  assert.ok(validateSupplierInvite({ ...invite, acceptedRelationshipId: "rel_0123456789abcdef" }).length > 0);
  assert.ok(validateSupplierInvite({ ...invite, codeHint: "AB23-CD45" }).length > 0, "the hint never carries the whole code");
  assert.ok(validateSupplierInvite({ ...invite, intendedAdvanceBaseUnits: "10.5" }).length > 0);

  const create = {
    terms, trustTerms, intendedAdvanceBaseUnits: "10000000000",
    asset: { code: "RVD", decimals: 8 }, intendedGoods: "Rice and oil", expiryDays: 7,
  };
  assert.deepEqual(validateCreateSupplierInviteRequest(create), []);
  assert.deepEqual(validateCreateSupplierInviteRequest({ ...create, intendedGoods: undefined, expiryDays: undefined }), []);
  assert.ok(validateCreateSupplierInviteRequest({ ...create, expiryDays: 0 }).length > 0);
  assert.ok(validateCreateSupplierInviteRequest({ ...create, expiryDays: 31 }).length > 0);
  assert.ok(validateCreateSupplierInviteRequest({ ...create, trustTerms: { ...trustTerms, cashShareDue: false } }).length > 0);
  assert.ok(validateCreateSupplierInviteRequest({ ...create, intendedAdvanceBaseUnits: "-5" }).length > 0);

  assert.deepEqual(validateTrustTermsAgreement(trustTerms), []);
  assert.ok(validateTrustTermsAgreement({ stockThroughRovlo: true }).length > 0, "all three clauses stand together");
  assert.deepEqual(validateShopInviteCodeRequest({ code: "rovlo ab23 cd45" }), [], "the code travels as typed");
  assert.ok(validateShopInviteCodeRequest({ code: "  " }).length > 0);
  assert.ok(validateShopInviteCodeRequest({}).length > 0);
  assert.deepEqual(validateAcceptSupplierInviteRequest({ code: "ROVLO-AB23-CD45", trustTerms }), []);
  assert.ok(validateAcceptSupplierInviteRequest({ code: "ROVLO-AB23-CD45" }).length > 0, "accepting agrees the stock terms");
});

test("customer pay link shapes and validators hold the privacy and fee rules", () => {
  assert.equal(PAY_LINK_TTL_SECONDS, 3600);
  assert.equal(PAY_LINK_RESERVATION_SECONDS, 120);
  assert.equal(PAY_LINK_CHECKING_SECONDS, 180);
  assert.equal(PAY_LINK_FEE_CAP_BASE_UNITS, "100000000");
  assert.equal(CUSTOMER_CLAIM_RVD_BASE_UNITS, "10000000000");
  assert.equal(CUSTOMER_CLAIM_CKB_BASE_UNITS, "17000000000");
  assert.equal(CUSTOMER_FRESH_WALLET_MAX_CLEAR_BASE_UNITS, "9950248756");
  assert.equal(CUSTOMER_SESSION_DAYS, 30);
  for (const status of Object.values(PayLinkStatus)) assert.ok(PAY_LINK_STATUS_TEXT[status].length > 0);
  for (const status of Object.values(SalePayLinkStatus)) assert.ok(SALE_PAY_LINK_STATUS_TEXT[status].length > 0);
  for (const state of Object.values(CustomerClaimState)) assert.ok(CUSTOMER_CLAIM_STATE_TEXT[state].length > 0);
  const hash = `0x${"ab".repeat(32)}`;
  const view = {
    shopName: "Ada Stores",
    tillLabel: "Front till",
    description: "Rice",
    amountBaseUnits: "500000000",
    asset: { code: "RVD", decimals: 8, udtTypeScript: { codeHash: `0x${"25".repeat(32)}`, hashType: "type", args: "0x1234" } },
    status: "opened",
    opened: true,
    openedAt: "2026-12-17T00:00:00.000Z",
    expiresAt: "2026-12-17T01:00:00.000Z",
    paidAt: null,
    proofHash: null,
    invoice: "fibt1example",
    paymentHash: hash,
    paymentFeeCapBaseUnits: "2500000",
    feeCover: { bearer: "rovlo", capBaseUnits: "2500000" },
    reservationExpiresAt: null,
    reconcileOutcome: "not-paid",
    trialClaim: {
      amountRvdBaseUnits: "10000000000",
      amountCkbBaseUnits: "17000000000",
      freshWalletMaxClearBaseUnits: "9950248756",
    },
  };
  assert.deepEqual(validatePayLinkView(view), []);
  assert.ok(validatePayLinkView({ ...view, supplierShareBps: 6000 }).length > 0, "split never reaches the customer");
  assert.ok(validatePayLinkView({ ...view, relationshipId: "rel_x" }).length > 0, "relationship never reaches the customer");
  assert.ok(validatePayLinkView({ ...view, proofHash: hash }).length > 0, "proof before paid refused");
  assert.ok(validatePayLinkView({ ...view, paymentFeeCapBaseUnits: "1" }).length > 0, "fee cap is the fixed covered cap");
  assert.ok(validatePayLinkView({ ...view, feeCover: { bearer: "shop", capBaseUnits: "2500000" } }).length > 0, "Rovlo bears the routing fee");
  assert.ok(validatePayLinkView({ ...view, feeCover: { bearer: "shop", capBaseUnits: "100000000" } }).length > 0, "Rovlo bears the routing fee");
  assert.ok(validatePayLinkView({ ...view, reconcileOutcome: "landed" }).length > 0, "reconcile outcome names one read result");
  assert.ok(validatePayLinkView({ ...view, reconcileOutcome: "paid" }).length > 0, "a paid read never stands before paid");
  assert.deepEqual(validatePayLinkView({ ...view, reconcileOutcome: "unknown" }), []);
  assert.deepEqual(validatePayLinkView({ ...view, reconcileOutcome: null }), []);
  const paid = {
    ...view, status: "paid", paidAt: "2026-12-17T00:10:00.000Z", proofHash: hash, invoice: null, paymentHash: null,
    reconcileOutcome: "paid",
  };
  assert.deepEqual(validatePayLinkView(paid), []);
  assert.ok(validatePayLinkView({ ...paid, invoice: "fibt1example" }).length > 0, "paid link carries no payable invoice");
  const reservedHeld = { ...view, status: "reserved", reservationExpiresAt: "2026-12-17T00:02:00.000Z" };
  assert.deepEqual(validatePayLinkView(reservedHeld), []);
  assert.deepEqual(validatePayLinkView({ ...reservedHeld, invoice: null, paymentHash: null }), []);
  assert.ok(isPayLinkAttemptId("attempt-1234567890"));
  assert.ok(!isPayLinkAttemptId("short"));
  assert.deepEqual(validatePayLinkAttemptRequest({ attemptId: "attempt-1234567890" }), []);
  assert.deepEqual(validatePayLinkPaymentRequest({ attemptId: "attempt-1234567890", paymentHash: hash }), []);
  assert.ok(validatePayLinkPaymentRequest({ attemptId: "attempt-1234567890", paymentHash: "nope" }).length > 0);
  assert.deepEqual(validatePayLinkAttemptRequest({ attemptId: "attempt-1234567890", channelId: hash }), []);
  assert.ok(validatePayLinkAttemptRequest({ attemptId: "attempt-1234567890", channelId: "nope" }).length > 0);
  assert.deepEqual(validatePayLinkFeeCoverRequest({}), []);
  assert.deepEqual(validatePayLinkFeeCoverRequest({ invoice: "fibt1fee", channelId: hash }), []);
  assert.ok(validatePayLinkFeeCoverRequest({ invoice: "fibt1fee" }).length > 0, "fee cover invoice names its channel");
  const cover = {
    status: "covered", saleAmountBaseUnits: "500000000", feeBaseUnits: "2500000",
    capBaseUnits: "2500000", bearer: "rovlo", paymentHash: hash,
    reimbursementPaymentHash: `0x${"cd".repeat(32)}`, coveredAt: "2026-12-17T00:11:00.000Z",
  };
  assert.deepEqual(validatePayLinkFeeCoverView(cover), []);
  assert.ok(validatePayLinkFeeCoverView({ ...cover, feeBaseUnits: "2500001" }).length > 0, "fee above cap refused");
  assert.ok(validatePayLinkFeeCoverView({ ...cover, bearer: "shop" }).length > 0, "shop never bears the fee");
  assert.deepEqual(validateSalePayLink({
    status: "opened", openedAt: view.openedAt, expiresAt: view.expiresAt, paidAt: null,
  }), []);
  assert.ok(validateSalePayLink({
    status: "checking", openedAt: view.openedAt, expiresAt: view.expiresAt, paidAt: null,
  }).length > 0, "shop state never names checking");
});

test("customer wallet, claim, and channel validators hold their bounds", () => {
  const address = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq0efx5ueqldalx4sr4n7rem4cv8cngq3kcyk4ydl";
  assert.deepEqual(validateCustomerWalletProofRequest({
    challengeId: "wch_x", address, signature: { signature: "sig", identity: "id", signType: "JoyId" },
  }), []);
  assert.ok(validateCustomerWalletProofRequest({
    challengeId: "wch_x", address: "ckb1mainnet", signature: { signature: "sig", identity: "id", signType: "JoyId" },
  }).length > 0);
  const claim = {
    status: "available", canClaim: true, serviceAvailable: true,
    amountRvdBaseUnits: "10000000000", amountCkbBaseUnits: "17000000000",
    freshWalletMaxClearBaseUnits: "9950248756",
    txHash: null, explorerUrl: null, claimedAt: null, nextClaimAt: null,
  };
  assert.deepEqual(validateCustomerClaimStatus(claim), []);
  const sent = {
    ...claim, status: "sent", canClaim: false,
    txHash: `0x${"cd".repeat(32)}`, explorerUrl: `https://example.test/transaction/0x${"cd".repeat(32)}`,
    claimedAt: "2026-12-17T00:00:00.000Z", nextClaimAt: "2026-12-18T00:00:00.000Z",
  };
  assert.deepEqual(validateCustomerClaimStatus(sent), []);
  assert.ok(validateCustomerClaimStatus({ ...sent, amountCkbBaseUnits: "12000000000" }).length > 0, "170 CKB, never 120");
  const wallet = { address, signType: "JoyId", walletName: "JoyID" };
  assert.deepEqual(validateCustomerClaimView({ wallet, claim, tenant: null }), []);
  assert.deepEqual(validateCustomerSession({
    token: "x".repeat(48), tokenExpiresAt: "2027-01-16T00:00:00.000Z", wallet, claim, tenant: null,
  }), []);
  assert.deepEqual(validateCustomerChannelAcceptRequest({ amountBaseUnits: "100000000" }), []);
  assert.deepEqual(validateCustomerChannelAcceptRequest({ amountBaseUnits: "100000000000" }), []);
  assert.ok(validateCustomerChannelAcceptRequest({ amountBaseUnits: "99999999" }).length > 0, "below 1 RVD refused");
  assert.ok(validateCustomerChannelAcceptRequest({ amountBaseUnits: "100000000001" }).length > 0, "above 1000 RVD refused");
  assert.deepEqual(validateCustomerChannelAcceptResult({
    channelId: `0x${"ef".repeat(32)}`, amountBaseUnits: "2000000000", reused: false,
  }), []);
});

test("Funds to always keep: threshold, rounding, cap, and proposal states", () => {
  const share = (sale, keep, cap) =>
    computeSupplierShare({
      saleAmountBaseUnits: sale,
      supplierShareBps: 6000,
      floatProtectionBaseUnits: keep,
      uncommittedAdvanceBaseUnits: cap,
      assetDecimals: 8,
    });
  // Debt 100, keep 2: a 5 RVD sale splits 3 and 2.
  assert.deepEqual(share("500000000", "200000000", "10000000000"), { amountBaseUnits: "300000000" });
  // At or under the line the sale is protected in full.
  assert.deepEqual(share("200000000", "200000000", "10000000000"), { amountBaseUnits: "0", shareReason: "protected" });
  assert.deepEqual(share("100000000", "200000000", "10000000000"), { amountBaseUnits: "0", shareReason: "protected" });
  assert.deepEqual(share("500000000", "1000000000", "10000000000"), { amountBaseUnits: "0", shareReason: "protected" });
  assert.deepEqual(share("1000000000", "1000000000", "10000000000"), { amountBaseUnits: "0", shareReason: "protected" });
  // Threshold, not floor: a 3 RVD sale at keep 2 splits on the
  // whole sale, so the shop keeps 1.2 RVD.
  assert.deepEqual(share("300000000", "200000000", "10000000000"), { amountBaseUnits: "180000000" });
  // The share rounds down to the nearest 0.001 RVD, which is
  // 100000 base units at 8 decimals, and the remainder stays
  // with the shop.
  assert.deepEqual(share("333000000", "200000000", "10000000000"), { amountBaseUnits: "199800000" });
  // The share never passes the advance balance left.
  assert.deepEqual(share("500000000", "200000000", "100000000"), { amountBaseUnits: "100000000" });
  assert.deepEqual(share("500000000", "200000000", "0"), { amountBaseUnits: "0", shareReason: "nothing_owed" });
  assert.deepEqual(share("500000000", "0", "10000000000"), { amountBaseUnits: "300000000" }, "keep 0 protects no sale");
  assert.deepEqual(
    share("100000000", "200000000", "0"),
    { amountBaseUnits: "0", shareReason: "nothing_owed" },
    "no advance left is named before protected, the same order as every preview",
  );
  assert.deepEqual(
    computeSupplierShare({
      saleAmountBaseUnits: "500000000", supplierShareBps: 0,
      floatProtectionBaseUnits: "200000000", uncommittedAdvanceBaseUnits: "10000000000", assetDecimals: 8,
    }),
    { amountBaseUnits: "0", shareReason: "zero_share" },
  );

  const terms = { cadence: "per_sale", supplierShareBps: 6000, floatProtectionBaseUnits: "200000000", graceDays: 3, disputeWindowHours: 48 };
  assert.deepEqual(validateTerms(terms), []);
  assert.ok(validateTerms({ ...terms, floatProtectionBaseUnits: "" }).length > 0, "an empty keep is invalid");
  assert.ok(validateTerms({ ...terms, floatProtectionBaseUnits: undefined }).length > 0, "a missing keep is invalid");
  assert.deepEqual(validateTerms({ ...terms, floatProtectionBaseUnits: "0" }), [], "a typed 0 is valid");

  // An invite may not carry a keep over its intended advance.
  const create = {
    terms: { ...terms, floatProtectionBaseUnits: "10100000000" },
    trustTerms: { stockThroughRovlo: true, cashShareDue: true, supplierMayPause: true, warningDays: 3 },
    intendedAdvanceBaseUnits: "10000000000",
    asset: { code: "RVD", decimals: 8 },
  };
  assert.ok(validateCreateSupplierInviteRequest(create).length > 0);
  assert.deepEqual(
    validateCreateSupplierInviteRequest({ ...create, terms: { ...terms, floatProtectionBaseUnits: "10000000000" } }),
    [],
    "keep equal to the intended advance is allowed",
  );

  const proposal = {
    id: "prop_0123456789abcdef",
    relationshipId: "rel_0123456789abcdef",
    terms,
    proposedBy: "mer_0123456789abcdef",
    supplierConfirmed: true,
    retailerConfirmed: false,
    status: "pending",
    createdAt: "2026-12-17T00:00:00.000Z",
    expiresAt: "2026-12-24T00:00:00.000Z",
  };
  assert.deepEqual(validateTermsProposal(proposal), []);
  assert.deepEqual(validateTermsProposal({ ...proposal, expiresAt: null }), [], "an older proposal carries no expiry");
  assert.deepEqual(
    validateTermsProposal({
      ...proposal, status: "declined",
      declinedBy: "mer_fedcba9876543210", declinedAt: "2026-12-17T01:00:00.000Z",
    }),
    [],
  );
  assert.ok(validateTermsProposal({ ...proposal, status: "declined" }).length > 0, "a decline names who and when");
  assert.deepEqual(validateTermsProposal({ ...proposal, status: "expired" }), []);
  assert.deepEqual(validateTermsProposal({ ...proposal, status: "superseded" }), []);
  assert.deepEqual(
    validateTermsProposal({
      ...proposal, status: "superseded",
      previousTerms: { ...terms, floatProtectionBaseUnits: "1000000000" },
      supersededById: "prop_fedcba9876543210",
    }),
    [],
    "a replaced proposal carries the terms it replaced and the newer proposal",
  );
  assert.ok(
    validateTermsProposal({ ...proposal, supersededById: "prop_fedcba9876543210" }).length > 0,
    "supersededById only sits on a superseded proposal",
  );
  assert.deepEqual(
    validateTermsProposal({ ...proposal, status: "applied", retailerConfirmed: true, effectiveAt: "2026-12-17T02:00:00.000Z" }),
    [],
  );
  assert.ok(validateTermsProposal({ ...proposal, status: "applied" }).length > 0, "applied needs both confirmations");
  assert.ok(
    ENDPOINTS.some((e) => e.method === "POST" && e.path === "/relationships/:id/terms/:proposalId/decline"),
    "the decline route is in the contract",
  );
});
