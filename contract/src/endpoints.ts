import type { ApiScope, EndpointRole } from "./status.js";

export interface Endpoint {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  summary: string;
  write: boolean;
  // Who may call the endpoint. "either" accepts a session or a scoped
  // API key with the matching scope.
  // "customer-session" is a customer wallet session: a bearer
  // token bound to one wallet lock, never a merchant session.
  auth: "public" | "session" | "api-key" | "either" | "customer-session";
  // The one scope an API key must carry to call this endpoint.
  // Present on every "either" endpoint and on no other endpoint.
  scope?: ApiScope;
  // List endpoints carry cursor pagination: ?limit=1..100&cursor=<opaque>.
  // Responses return { items, nextCursor } and never an unbounded list.
  paginated?: boolean;
  // Write endpoints accept an Idempotency-Key header. Repeating a write
  // with the same key returns the first result and never applies twice.
  // Creates that return a secret carry no idempotent mark: their
  // responses are never stored for replay, so a secret can never be
  // read back from a stored response. Pay link attempt calls and
  // the customer claim carry no mark either: their answers are a
  // live state, never stored, and the attempt identifier or the
  // claim record itself is the repeat guard. A sale created with
  // a pay link keeps its mark, and the stored replay answer
  // carries the sale with no link token.
  idempotent?: boolean;
  // The role the caller must hold: a relationship role ("supplier"
  // or "retailer"), either party to the relationship ("party"), the
  // signed-in merchant acting on their own account records
  // ("owner"), any signed-in merchant ("signed-in"), a customer
  // wallet session ("customer"), or anyone ("public"). The role
  // comes from the relationship record,
  // never from the request. A party calling in the wrong role is
  // refused with 403 and the required role named in the error
  // details; a merchant who is not a party to the relationship
  // is answered 404, the same as a record that does not exist.
  // Supplier invite routes name the side the account registered
  // as instead, because no relationship exists yet: "supplier"
  // needs a supplier account and "retailer" a shop account.
  role: EndpointRole;
}

export const ENDPOINTS: Endpoint[] = [
  { method: "GET", path: "/health", summary: "Backend, node, and channel readiness", write: false, auth: "public", role: "public" },
  { method: "GET", path: "/config", summary: "Public service configuration: network and chain explorer base", write: false, auth: "public", role: "public" },
  { method: "POST", path: "/auth/session", summary: "Sign in, returns session token and roles", write: true, auth: "public", idempotent: true, role: "public" },
  { method: "POST", path: "/auth/otp/request", summary: "Email a 6-digit sign-in code, answer never reveals whether an account exists", write: true, auth: "public", idempotent: true, role: "public" },
  { method: "POST", path: "/auth/otp/verify", summary: "Sign in with the emailed code, returns session token and roles; a first sign-in creates the account", write: true, auth: "public", role: "public" },
  { method: "POST", path: "/auth/wallet/challenge", summary: "Issue a one-time wallet sign-in challenge", write: true, auth: "public", idempotent: true, role: "public" },
  { method: "POST", path: "/auth/wallet/verify", summary: "Sign in or create a shop by proving wallet ownership, returns session token and roles", write: true, auth: "public", role: "public" },
  { method: "POST", path: "/auth/wallet/link-challenge", summary: "Issue a one-time wallet link challenge for the signed-in shop", write: true, auth: "session", idempotent: true, role: "owner" },
  { method: "POST", path: "/auth/wallet/link", summary: "Link a proven wallet to the signed-in shop", write: true, auth: "session", idempotent: true, role: "owner" },
  { method: "GET", path: "/auth/wallet/links", summary: "List wallets linked to the signed-in shop", write: false, auth: "session", role: "owner" },
  { method: "POST", path: "/merchants", summary: "Create a merchant account", write: true, auth: "public", idempotent: true, role: "public" },
  { method: "POST", path: "/waitlist", summary: "Join the notify list with an email address, stored once", write: true, auth: "public", idempotent: true, role: "public" },
  { method: "GET", path: "/merchants/:id", summary: "Merchant profile and roles", write: false, auth: "session", role: "owner" },
  { method: "POST", path: "/merchants/:id/tills", summary: "Create a till with a public till ID", write: true, auth: "session", idempotent: true, role: "owner" },
  { method: "GET", path: "/tills/:tillId", summary: "Public till view for customers", write: false, auth: "public", role: "public" },
  { method: "POST", path: "/relationships", summary: "Supplier invites a retailer with proposed terms", write: true, auth: "session", idempotent: true, role: "signed-in" },
  { method: "GET", path: "/relationships", summary: "The caller's relationships, optionally by role or status", write: false, auth: "session", paginated: true, role: "signed-in" },
  { method: "POST", path: "/relationships/:id/accept", summary: "Retailer accepts the proposed terms", write: true, auth: "session", idempotent: true, role: "retailer" },
  { method: "GET", path: "/relationships/:id", summary: "Relationship, terms, confirmation state", write: false, auth: "session", role: "party" },
  { method: "POST", path: "/relationships/:id/terms", summary: "Propose amended terms", write: true, auth: "session", idempotent: true, role: "party" },
  { method: "POST", path: "/relationships/:id/terms/:proposalId/confirm", summary: "Confirm amended terms", write: true, auth: "session", idempotent: true, role: "party" },
  { method: "POST", path: "/relationships/:id/terms/:proposalId/decline", summary: "Decline amended terms; the current terms stand", write: true, auth: "session", idempotent: true, role: "party" },
  { method: "POST", path: "/relationships/:id/pause", summary: "Pause new advances", write: true, auth: "session", idempotent: true, role: "party" },
  { method: "POST", path: "/relationships/:id/resume", summary: "Resume new advances", write: true, auth: "session", idempotent: true, role: "party" },
  { method: "POST", path: "/relationships/:id/trust-terms", summary: "Agree stock-through-Rovlo terms: cash outside still owes the supplier share, supplier may pause next advance", write: true, auth: "session", idempotent: true, role: "party" },
  { method: "POST", path: "/relationships/:id/advance-pause", summary: "Supplier pauses the next stock advance; till sales still split", write: true, auth: "session", idempotent: true, role: "supplier" },
  { method: "POST", path: "/relationships/:id/advance-resume", summary: "Supplier resumes stock advances", write: true, auth: "session", idempotent: true, role: "supplier" },
  { method: "POST", path: "/relationships/:id/advance-resume-request", summary: "Retailer asks the supplier to resume stock advances", write: true, auth: "session", idempotent: true, role: "retailer" },
  { method: "POST", path: "/relationships/:id/close", summary: "Close a settled relationship for good", write: true, auth: "session", idempotent: true, role: "party" },
  // Supplier invites: a supplier account creates a code carrying
  // its terms, and a shop account answers it. The create answer
  // carries the code once, so it holds no idempotent mark and is
  // never stored for replay. The role names the side the account
  // registered as: supplier routes need a supplier account and
  // shop routes need a shop account.
  { method: "POST", path: "/supplier/invites", summary: "Supplier creates an invite code with terms and an intended first advance; the code is shown once", write: true, auth: "session", role: "supplier" },
  { method: "GET", path: "/supplier/invites", summary: "The supplier account's invites, newest first; codes never return", write: false, auth: "session", paginated: true, role: "supplier" },
  { method: "POST", path: "/supplier/invites/:id/revoke", summary: "Supplier cancels a waiting invite; its code stops working", write: true, auth: "session", idempotent: true, role: "supplier" },
  { method: "POST", path: "/shop/invites/preview", summary: "Shop reads an invite and its supplier before answering; nothing is used up", write: true, auth: "session", idempotent: true, role: "retailer" },
  { method: "POST", path: "/shop/invites/accept", summary: "Shop accepts an invite and agrees the stock terms; the relationship starts active", write: true, auth: "session", idempotent: true, role: "retailer" },
  { method: "POST", path: "/shop/invites/decline", summary: "Shop declines an invite; its code stops working", write: true, auth: "session", idempotent: true, role: "retailer" },
  { method: "POST", path: "/advances", summary: "Supplier records a stock advance", write: true, auth: "either", scope: "advances.create", idempotent: true, role: "supplier" },
  { method: "POST", path: "/advances/:id/confirm", summary: "Retailer confirms stock arrived", write: true, auth: "session", idempotent: true, role: "retailer" },
  { method: "POST", path: "/advances/:id/dispute", summary: "Retailer disputes an advance with a stated reason", write: true, auth: "session", idempotent: true, role: "retailer" },
  { method: "GET", path: "/advances", summary: "Advance history by relationship", write: false, auth: "either", scope: "records.read", paginated: true, role: "party" },
  { method: "POST", path: "/sales", summary: "Create a sale with Fiber invoice and QR payload", write: true, auth: "either", scope: "sales.create", idempotent: true, role: "retailer" },
  { method: "GET", path: "/sales", summary: "Sale history by relationship, newest first", write: false, auth: "either", scope: "records.read", paginated: true, role: "party" },
  { method: "GET", path: "/sales/:id", summary: "Sale with payment attempts and status", write: false, auth: "either", scope: "records.read", role: "party" },
  { method: "POST", path: "/sales/:id/cancel", summary: "Cancel an unpaid sale", write: true, auth: "session", idempotent: true, role: "retailer" },
  { method: "POST", path: "/sales/:id/invoice", summary: "Issue a fresh Fiber invoice for an unpaid sale", write: true, auth: "session", idempotent: true, role: "retailer" },
  { method: "POST", path: "/sales/:id/refund", summary: "Refund a paid sale through Fiber", write: true, auth: "session", idempotent: true, role: "retailer" },
  { method: "POST", path: "/sales/:id/app-held-payment", summary: "Record a payment received on the retailer's app-held channel", write: true, auth: "session", idempotent: true, role: "retailer" },
  // The mint answer carries the link token once, so it holds no
  // idempotent mark and is never stored for replay. Minting on a
  // sale that already carries a link rotates the token: the old
  // link stops working at once and the bound invoice stays.
  { method: "POST", path: "/sales/:id/pay-link", summary: "Mint or rotate the customer pay link on a waiting backend-invoice sale; the token is shown once", write: true, auth: "session", role: "retailer" },
  { method: "GET", path: "/proof/:paymentHash", summary: "Public proof for one Fiber payment hash: stored record and live recipient status", write: false, auth: "public", role: "public" },
  { method: "GET", path: "/payments/:paymentHash", summary: "Live payment status reconciled both sides", write: false, auth: "either", scope: "settlement.read", role: "party" },
  { method: "POST", path: "/sales/:id/cash-payment", summary: "Record a cash sale payment, labeled cash", write: true, auth: "session", idempotent: true, role: "retailer" },
  { method: "GET", path: "/obligations", summary: "Obligations by relationship and state", write: false, auth: "either", scope: "settlement.read", paginated: true, role: "party" },
  { method: "GET", path: "/obligations/:id", summary: "One obligation with full history and any pending proposal", write: false, auth: "either", scope: "settlement.read", role: "party" },
  { method: "POST", path: "/obligations/:id/retry", summary: "Retry a Pending settlement leg", write: true, auth: "session", idempotent: true, role: "party" },
  { method: "POST", path: "/obligations/:id/dispute", summary: "Dispute an obligation", write: true, auth: "session", idempotent: true, role: "party" },
  { method: "POST", path: "/obligations/:id/adjust", summary: "Propose an obligation adjustment", write: true, auth: "session", idempotent: true, role: "party" },
  { method: "POST", path: "/obligations/:id/adjust/:proposalId/confirm", summary: "Confirm an obligation adjustment", write: true, auth: "session", idempotent: true, role: "party" },
  { method: "GET", path: "/receipts/:saleId", summary: "Receipt for a sale", write: false, auth: "either", scope: "records.read", role: "party" },
  { method: "GET", path: "/receipts", summary: "Receipts by relationship, newest first", write: false, auth: "either", scope: "records.read", paginated: true, role: "party" },
  { method: "GET", path: "/audit-events", summary: "Ordered audit events", write: false, auth: "either", scope: "records.read", paginated: true, role: "party" },
  { method: "POST", path: "/api-keys", summary: "Create a scoped API key", write: true, auth: "session", role: "owner" },
  { method: "GET", path: "/api-keys", summary: "List the caller's API keys, secrets never returned", write: false, auth: "session", paginated: true, role: "owner" },
  { method: "DELETE", path: "/api-keys/:id", summary: "Revoke an API key", write: true, auth: "session", idempotent: true, role: "owner" },
  { method: "POST", path: "/webhooks", summary: "Subscribe an HTTPS endpoint to signed events", write: true, auth: "session", role: "owner" },
  { method: "GET", path: "/webhooks", summary: "List the caller's webhook subscriptions, secrets never returned", write: false, auth: "session", paginated: true, role: "owner" },
  { method: "DELETE", path: "/webhooks/:id", summary: "Disable a webhook subscription", write: true, auth: "session", idempotent: true, role: "owner" },
  { method: "GET", path: "/lsp/config", summary: "LSP network configuration for app-held channels", write: false, auth: "session", role: "signed-in" },
  { method: "POST", path: "/lsp/registration", summary: "Register the merchant LSP tenant, returns a fresh access token", write: true, auth: "session", role: "owner" },
  { method: "GET", path: "/liquidity", summary: "Live liquidity health: hub channels and receiving service aggregate outbound", write: false, auth: "session", role: "signed-in" },
  { method: "POST", path: "/liquidity/top-up-requests", summary: "Record an inbound top-up request for the operator, alert clears only on a fresh channel read", write: true, auth: "session", idempotent: true, role: "owner" },
  { method: "GET", path: "/push/config", summary: "Whether web push is configured, with the public VAPID key", write: false, auth: "session", role: "owner" },
  { method: "GET", path: "/push/preferences", summary: "The caller's push notification preferences and subscribed device count", write: false, auth: "session", role: "owner" },
  { method: "PUT", path: "/push/preferences", summary: "Update any subset of the caller's push notification preferences", write: true, auth: "session", idempotent: true, role: "owner" },
  { method: "POST", path: "/push/subscriptions", summary: "Subscribe this device to push notifications, or refresh its subscription", write: true, auth: "session", idempotent: true, role: "owner" },
  { method: "DELETE", path: "/push/subscriptions", summary: "Remove this device's push subscription", write: true, auth: "session", idempotent: true, role: "owner" },
  { method: "POST", path: "/push/test", summary: "Send a test push notification to the caller's subscribed devices", write: true, auth: "session", idempotent: true, role: "owner" },
  { method: "GET", path: "/relationships/:id/large-settlement", summary: "Large multi-part settlement state for the supplier shares currently owed", write: false, auth: "session", role: "party" },
  { method: "POST", path: "/relationships/:id/large-settlement", summary: "Send one large multi-part settlement for every supplier share currently owed", write: true, auth: "session", idempotent: true, role: "retailer" },
  { method: "GET", path: "/relationships/:id/keysend-payout", summary: "Keysend payout state: small direct payout to a supplier node public key, evidence is hash plus balance change, never recipient confirmation", write: false, auth: "session", role: "party" },
  { method: "POST", path: "/relationships/:id/keysend-payout", summary: "Send a small keysend payout to a supplier node public key over a single route; large payouts stay on a supplier invoice", write: true, auth: "session", idempotent: true, role: "retailer" },
  { method: "GET", path: "/relationships/:id/hold-invoice", summary: "Hold invoice state: supplier advance held until the retailer confirms stock, Rovlo holds the release key, operator-trusted", write: false, auth: "session", role: "party" },
  { method: "POST", path: "/relationships/:id/hold-invoice", summary: "Retailer asks for a hold invoice for a short confirmation window in hours", write: true, auth: "session", idempotent: true, role: "retailer" },
  { method: "POST", path: "/relationships/:id/hold-invoice/fund", summary: "Supplier funds the hold invoice; funds stay held until release, expiry, or cancel", write: true, auth: "session", idempotent: true, role: "supplier" },
  { method: "POST", path: "/relationships/:id/hold-invoice/confirm", summary: "Retailer confirms stock arrived; Rovlo releases the hold and the advance opens", write: true, auth: "session", idempotent: true, role: "retailer" },
  { method: "POST", path: "/relationships/:id/hold-invoice/cancel", summary: "Cancel the hold and return the funds to the supplier; before funding nothing was locked", write: true, auth: "session", idempotent: true, role: "party" },
  { method: "POST", path: "/relationships/:id/hold-invoice/dispute", summary: "Open or update a hold dispute; the funds stay held while Rovlo works it with both sides", write: true, auth: "session", idempotent: true, role: "party" },
  { method: "POST", path: "/relationships/:id/large-settlement/cancel", summary: "Cancel a large settlement that has not been sent; parts in flight cannot be cancelled", write: true, auth: "session", idempotent: true, role: "retailer" },
  // Trial claim routes are public at the dispatcher and
  // checked inside the handler: the claim itself needs no credential,
  // and every later trial call carries the trial token the
  // claim returned as a bearer token. The claim and the trial
  // registration return secrets, so they carry no idempotent
  // mark and their responses are never stored for replay.
  { method: "POST", path: "/trial/claim", summary: "Claim 100 trial RVD and 170 testnet CKB to a customer wallet, once per wallet every 24 hours; returns a trial token", write: true, auth: "public", role: "public" },
  { method: "POST", path: "/trial/lsp/config", summary: "LSP network configuration for a trial wallet channel, with the trial token", write: true, auth: "public", idempotent: true, role: "public" },
  { method: "POST", path: "/trial/lsp/accept-channel", summary: "Accept the waiting trial channel opening for a trial claim, with the trial token", write: true, auth: "public", idempotent: true, role: "public" },
  { method: "POST", path: "/trial/lsp/registration", summary: "Register the trial tenant identity with the LSP node, with the trial token, returns a fresh access token", write: true, auth: "public", role: "public" },
  { method: "POST", path: "/trial/demo-sale", summary: "Create or reuse the waiting 5 RVD demo till sale for a trial claim, with the trial token", write: true, auth: "public", idempotent: true, role: "public" },
  { method: "GET", path: "/trial/demo-sale/:id", summary: "Demo till sale status, debt, and settlement proof for a trial claim, with the trial token", write: false, auth: "public", role: "public" },
  // Customer pay links and the customer wallet. The pay link
  // routes are public: the link token itself is the credential,
  // only its hash is stored, and an unknown token answers the
  // same plain not found as a record that does not exist. The
  // customer routes take a customer wallet session, checked in
  // the handler; the session verify, the claim, and the channel
  // registration answers are never stored for replay.
  { method: "GET", path: "/pay/:token", summary: "Customer view of one pay link: shop, till, amount, and state; marks the link opened", write: false, auth: "public", role: "public" },
  { method: "POST", path: "/pay/:token/reserve", summary: "Hold the pay link for one payer attempt for 120 seconds", write: true, auth: "public", role: "public" },
  { method: "POST", path: "/pay/:token/release", summary: "Release the payer hold on a pay link", write: true, auth: "public", role: "public" },
  { method: "POST", path: "/pay/:token/payment", summary: "Report the bound invoice payment sent; paid only when the receiving side confirms", write: true, auth: "public", role: "public" },
  { method: "POST", path: "/pay/:token/fee-cover", summary: "Cover the verified routing fee back to the customer channel once, so the customer net deduction is the shop amount only", write: true, auth: "customer-session", role: "customer" },
  { method: "POST", path: "/customer/wallet/challenge", summary: "Issue a one-time customer wallet challenge", write: true, auth: "public", idempotent: true, role: "public" },
  { method: "POST", path: "/customer/wallet/verify", summary: "Prove the customer wallet and receive a 30-day customer session bound to its lock", write: true, auth: "public", role: "public" },
  { method: "POST", path: "/customer/claim", summary: "Claim 100 trial RVD and 170 testnet CKB to the signed-in customer wallet, once per wallet every 24 hours", write: true, auth: "customer-session", role: "customer" },
  { method: "GET", path: "/customer/claim", summary: "Customer claim state, next claim time, and channel tenant binding", write: false, auth: "customer-session", role: "customer" },
  { method: "POST", path: "/customer/lsp/config", summary: "LSP network configuration for a customer wallet channel, with the customer session", write: true, auth: "customer-session", idempotent: true, role: "customer" },
  { method: "POST", path: "/customer/lsp/registration", summary: "Register the customer tenant identity bound to the wallet lock, returns a fresh access token", write: true, auth: "customer-session", role: "customer" },
  { method: "POST", path: "/customer/lsp/accept-channel", summary: "Accept the waiting customer channel opening at the exact funded amount, or reuse a ready channel holding it", write: true, auth: "customer-session", idempotent: true, role: "customer" },
];
