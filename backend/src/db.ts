// Ledger storage on the built-in SQLite driver.
// Amounts are stored as base-unit integer strings in TEXT columns and
// all arithmetic runs through BigInt in the ledger layer, so values
// never pass through floating point.

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

export type Db = DatabaseSync;

export interface MerchantRow {
  id: string;
  name: string;
  owner_name: string | null;
  account_role: string | null;
  supplies: string | null;
  shop_location: string | null;
  email: string;
  password_hash: string;
  created_at: string;
}

export interface SessionRow {
  token_hash: string;
  merchant_id: string;
  created_at: string;
  expires_at: string;
}

export interface OtpCodeRow {
  id: string;
  email: string;
  code_hash: string;
  expires_at: string;
  attempts: number;
  consumed_at: string | null;
  created_at: string;
}

export interface TillRow {
  id: string;
  merchant_id: string;
  label: string;
  created_at: string;
}

export interface RelationshipRow {
  id: string;
  supplier_id: string;
  retailer_id: string;
  status: string;
  terms_json: string;
  supplier_confirmed: number;
  retailer_confirmed: number;
  terms_version: number;
  version: number;
  created_at: string;
}

export interface RelationshipTrustRow {
  relationship_id: string;
  supplier_agreed_at: string | null;
  retailer_agreed_at: string | null;
  warning_days: number;
  advance_paused_at: string | null;
  advance_pause_reason: string | null;
  resume_requested_at: string | null;
  updated_at: string;
}

export interface TermsProposalRow {
  id: string;
  relationship_id: string;
  terms_json: string;
  proposed_by: string;
  supplier_confirmed: number;
  retailer_confirmed: number;
  status: string;
  created_at: string;
  effective_at: string | null;
  // Null on a proposal made before expiry existed: no expiry is
  // invented for it, and it stays answerable until it is
  // confirmed, declined, or replaced.
  expires_at: string | null;
  declined_by: string | null;
  declined_at: string | null;
  // Terms in force when the proposal was made, and the newer
  // proposal that replaced it. Null on rows recorded before the
  // snapshot existed, and on a proposal superseded by closing.
  previous_terms_json: string | null;
  superseded_by_id: string | null;
}

export interface AdvanceRow {
  id: string;
  relationship_id: string;
  description: string;
  amount_base_units: string;
  asset_json: string;
  status: string;
  due_at: string;
  created_at: string;
  confirmed_at: string | null;
  dispute_reason: string | null;
}

export interface AdjustmentProposalRow {
  id: string;
  obligation_id: string;
  new_amount_base_units: string;
  reason: string;
  proposed_by: string;
  supplier_confirmed: number;
  retailer_confirmed: number;
  status: string;
  new_obligation_id: string | null;
  created_at: string;
  expires_at: string;
  effective_at: string | null;
}

export interface SaleRow {
  id: string;
  till_id: string;
  relationship_id: string;
  amount_base_units: string;
  asset_json: string;
  description: string | null;
  status: string;
  payment_method: string;
  // Where a Fiber payment for the sale is received: "backend" on
  // the merchant node invoice, or "app-held" on the retailer's
  // own channel once an app-held payment is recorded.
  receiving: string;
  invoice: string | null;
  payment_hash: string | null;
  invoice_expires_at: string | null;
  version: number;
  created_at: string;
  paid_at: string | null;
}

export interface SettlementAttemptRow {
  id: string;
  obligation_id: string;
  invoice: string | null;
  payment_hash: string | null;
  status: string;
  fee_base_units: string | null;
  // The route the backend payer captured for this attempt, as
  // JSON hops, or null when no route was reported. A route is
  // never reconstructed after the fact.
  route_json: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

// One large multi-part settlement: a single native supplier
// invoice covering every supplier share currently owed on a
// relationship. Status is sending while the payment is in
// flight, then settled, failed, or cancelled. Partial is read
// from the payer error recorded while sending, never stored
// as its own outcome, because parts that land early settle
// nothing until the supplier side confirms the full amount.
export interface LargeSettlementRow {
  id: string;
  relationship_id: string;
  amount_base_units: string;
  asset_json: string;
  invoice: string | null;
  payment_hash: string | null;
  status: string;
  fee_base_units: string | null;
  // Recorded part routes as JSON, or null when the payer node
  // did not report them. Part sizes are never invented.
  parts_json: string | null;
  max_parts: number;
  payer_status: string | null;
  invoice_status: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  settled_at: string | null;
}

export interface LargeSettlementItemRow {
  settlement_id: string;
  obligation_id: string;
  amount_base_units: string;
}

// One keysend payout: a small direct payment to a supplier
// node public key, no invoice, single route. Evidence is the
// payment hash plus the payer channel balance recorded before
// and after. There is no recipient confirmation to store,
// because keysend has none.
export interface KeysendRow {
  id: string;
  relationship_id: string;
  target_pubkey: string;
  amount_base_units: string;
  asset_json: string;
  payment_hash: string | null;
  status: string;
  fee_base_units: string | null;
  balance_before_base_units: string | null;
  balance_after_base_units: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
}

// One hold invoice: a supplier advance held on the merchant
// node until the retailer confirms stock, inside a short
// confirmation window. Rovlo holds the release key: the
// preimage column is server-only and never leaves this
// process in a view, an audit event, or a log.
export interface HoldRow {
  id: string;
  relationship_id: string;
  amount_base_units: string;
  asset_json: string;
  window_hours: number;
  invoice: string | null;
  payment_hash: string;
  release_preimage: string;
  status: string;
  invoice_status: string | null;
  payer_status: string | null;
  advance_id: string | null;
  dispute_reason: string | null;
  error: string | null;
  expires_at: string;
  funded_at: string | null;
  released_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface RefundAttemptRow {
  id: string;
  sale_id: string;
  invoice: string;
  payment_hash: string | null;
  status: string;
  fee_base_units: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface PaymentAttemptRow {
  id: string;
  sale_id: string;
  payment_hash: string;
  payer_status: string;
  invoice_status: string;
  fee_base_units: string | null;
  error: string | null;
  created_at: string;
}

export interface ObligationRow {
  id: string;
  relationship_id: string;
  sale_id: string;
  amount_base_units: string;
  asset_json: string;
  state: string;
  pending_reason: string | null;
  settlement_payment_hash: string | null;
  settlement_proof_json: string | null;
  reversal_reason: string | null;
  // Why no supplier share arose on this sale, and Funds to
  // always keep as it stood at the sale. Null on a share that is
  // owed and on rows recorded before the reason was stored.
  share_reason: string | null;
  float_protection_base_units: string | null;
  // Split snapshot at the sale: share percent, debt still open
  // just before the sale, and that debt once this share settles.
  // Null on rows recorded before the snapshot was stored.
  supplier_share_bps: number | null;
  debt_before_base_units: string | null;
  debt_after_settlement_base_units: string | null;
  due_at: string;
  terms_version: number;
  version: number;
  created_at: string;
}

export interface AuditEventRow {
  id: string;
  type: string;
  sale_id: string | null;
  relationship_id: string | null;
  actor_id: string | null;
  prior_state: string | null;
  new_state: string | null;
  data_json: string;
  created_at: string;
}

export interface IdempotencyRow {
  key: string;
  principal_id: string;
  endpoint: string;
  fingerprint: string;
  response_status: number;
  response_json: string;
  created_at: string;
}

export interface ApiKeyRow {
  id: string;
  merchant_id: string;
  label: string;
  key_hash: string;
  key_prefix: string;
  scopes_json: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

// One LSP tenant binding per merchant. The row records which tenant
// identity belongs to the merchant. A row with no tenant_id yet is
// a reservation: registration recorded the identity before asking
// the node to verify it, so the identity stays claimed while the
// node call is in flight and across a crash. Access tokens are
// never stored: a token exists only in the registration response
// that issued it.
export interface LspTenantRow {
  merchant_id: string;
  tenant_id: string | null;
  root_signer_pubkey: string;
  // The tenant invoice public key as the node last reported it.
  // Recording an app-held payment binds the invoice payee to
  // this key and refreshes it from the node on every read.
  invoice_pubkey: string | null;
  created_at: string;
  updated_at: string;
}

export interface ApiCallLogRow {
  id: string;
  api_key_id: string;
  merchant_id: string;
  method: string;
  path: string;
  status: number;
  created_at: string;
}

export interface WebhookSubscriptionRow {
  id: string;
  merchant_id: string;
  url: string;
  secret_hash: string;
  events_json: string;
  created_at: string;
  disabled_at: string | null;
}

export interface WebhookDeliveryRow {
  id: string;
  subscription_id: string;
  merchant_id: string;
  event: string;
  payload_json: string;
  status: string;
  attempts: number;
  next_attempt_at: string;
  last_status: number | null;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
}

// One subscribed device. The endpoint is the push service
// address the browser issued and the keys encrypt each message
// for that device; both are stored as the browser serialized
// them. An endpoint belongs to one merchant at a time: the same
// device signing in as another merchant moves the row.
export interface PushSubscriptionRow {
  id: string;
  merchant_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  created_at: string;
  updated_at: string;
  last_success_at: string | null;
  last_failure_at: string | null;
}

// One row per merchant once they change a preference or a
// scheduled notification is queued for them. A merchant with no
// row holds every preference on. The weekly and liquidity
// stamps are the dedupe record for the scheduled kinds: the
// last weekly summary queued and the last liquidity alert with
// the route state it named.
export interface PushPreferencesRow {
  merchant_id: string;
  sale_settled: number;
  advance: number;
  liquidity_low: number;
  invites: number;
  weekly_summary: number;
  weekly_last_sent_at: string | null;
  liquidity_last_notified_at: string | null;
  liquidity_last_state: string | null;
  created_at: string;
  updated_at: string;
}

// One queued or finished push message for one device. Rows are
// written in the same transaction as the event that caused
// them, so a notification is never lost between the ledger
// write and the send, and the sender worker works from this
// table alone. The dedupe key names the cause, the merchant,
// and the device, so the same event can never queue twice for
// one device.
export interface PushDeliveryRow {
  id: string;
  merchant_id: string;
  subscription_id: string | null;
  kind: string;
  dedupe_key: string | null;
  payload_json: string;
  status: string;
  attempts: number;
  next_attempt_at: string;
  last_status: number | null;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
}

// One trial claim from the landing page. The row is reserved
// before the issuer transaction is sent, so one wallet lock
// hash holds one claim in any 24-hour window even while the
// send is in flight. Status reads reserved while sending, sent
// once the transaction is broadcast, failed when the send
// definitely did not land (the reservation is released and the
// wallet may claim again at once), and unknown when the
// broadcast outcome could not be confirmed (the reservation
// stands until the window ends, so funds are never sent
// twice). Only the trial token hash is stored. The merchant,
// supplier, relationship, till, and advance columns bind the
// claim to its trial records as they are created; they stay
// null until then.
export interface TrialClaimRow {
  id: string;
  lock_hash: string;
  identity_key?: string | null;
  address: string;
  token_hash: string;
  status: string;
  amount_rvd_base_units: string;
  amount_ckb_base_units: string;
  tx_hash: string | null;
  merchant_id: string | null;
  supplier_id: string | null;
  relationship_id: string | null;
  till_id: string | null;
  advance_id: string | null;
  created_at: string;
  updated_at: string;
  next_claim_at: string;
  expires_at: string;
}

// One supplier invite a shop answers with its code. Only the
// SHA-256 hash of the normalized code is stored, with the last
// four characters as the hint the supplier tells invites apart
// by. The terms, warning window, intended first advance, and
// goods note are the offer the shop reads before answering.
// Status waits, then reads accepted, declined, expired, or
// revoked for good. Accepting binds the relationship it
// created; the intended advance stays a plan on this row and
// never becomes a debt by itself.
export interface SupplierInviteRow {
  id: string;
  supplier_id: string;
  token_hash: string;
  code_hint: string;
  terms_json: string;
  trust_warning_days: number;
  intended_advance_base_units: string;
  intended_asset_json: string;
  intended_goods: string | null;
  status: string;
  expires_at: string;
  accepted_by: string | null;
  accepted_relationship_id: string | null;
  declined_by: string | null;
  created_at: string;
  updated_at: string;
}

// One customer pay link on one sale. Only the token hash is
// stored; the token itself is shown once when minted and a
// rotate replaces the hash, so the old link dies at once. The
// bound invoice hash is the one backend invoice this link can
// ever pay. Opened, reservation, and checking stamps carry the
// customer-side state; paid, expired, and cancelled are read
// from the sale and its bound attempt, never stored as a second
// truth here. The reservation and checking attempt identifiers
// are stored hashed, like every other secret-shaped value.
export interface PayLinkRow {
  id: string;
  sale_id: string;
  token_hash: string;
  invoice_payment_hash: string;
  opened_at: string | null;
  reservation_attempt_hash: string | null;
  reservation_expires_at: string | null;
  checking_attempt_hash: string | null;
  checking_at: string | null;
  checking_expires_at: string | null;
  // The customer wallet, tenant, and channel bound at reserve
  // or payment report. The fee cover returns only to this
  // payer channel. Null until a signed customer session binds.
  payer_customer_wallet_id: string | null;
  payer_tenant_id: string | null;
  payer_channel_id: string | null;
  paid_at: string | null;
  last_reconciled_at: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

// One Rovlo routing fee cover for one paid pay link. The
// record is unique by link, sale, and bound payment hash, so
// repeating the cover call can never send the fee twice. The
// fee amount is read from the hosted payer payment record,
// never from the customer page claim.
export interface PayLinkFeeCoverRow {
  id: string;
  pay_link_id: string;
  sale_id: string;
  payment_hash: string;
  customer_wallet_id: string;
  tenant_id: string;
  channel_id: string | null;
  sale_amount_base_units: string;
  fee_base_units: string | null;
  status: string;
  reimbursement_invoice: string | null;
  reimbursement_payment_hash: string | null;
  payer_fee_base_units: string | null;
  attempts: number;
  last_error_reason: string | null;
  covered_at: string | null;
  created_at: string;
  updated_at: string;
}

// One customer wallet proven by signature. The identity key is
// the sign type plus the verified identity, and the lock hash
// and script are the address that identity was bound to before
// the session existed. One identity and lock pair holds one
// record; the same wallet returning reaches the same record.
export interface CustomerWalletRow {
  id: string;
  identity_key: string;
  address: string;
  lock_hash: string;
  lock_script_json: string;
  sign_type: string;
  wallet_name: string | null;
  created_at: string;
  updated_at: string;
}

// One customer wallet session. Only the token hash is stored,
// bound to the wallet record for 30 days.
export interface CustomerSessionRow {
  token_hash: string;
  customer_wallet_id: string;
  created_at: string;
  expires_at: string;
}

// One LSP tenant binding per customer wallet, the customer
// twin of the merchant binding: a row with no tenant_id yet is
// a reservation held while registration is in flight, and
// access tokens are never stored.
export interface CustomerLspTenantRow {
  customer_wallet_id: string;
  tenant_id: string | null;
  root_signer_pubkey: string;
  invoice_pubkey: string | null;
  created_at: string;
  updated_at: string;
}

export type PushKindName =
  | "saleSettled"
  | "advance"
  | "liquidityLow"
  | "invites"
  | "weeklySummary"
  | "test";

// Record identifiers carry a type prefix and 16 hex characters, for
// example mer_0123456789abcdef. The prefix keeps every identifier
// readable in logs and receipts.
export function newId(prefix: string): string {
  return `${prefix}${randomBytes(8).toString("hex")}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS merchants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_name TEXT,
  account_role TEXT,
  supplies TEXT,
  shop_location TEXT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tills (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS relationships (
  id TEXT PRIMARY KEY,
  supplier_id TEXT NOT NULL,
  retailer_id TEXT NOT NULL,
  status TEXT NOT NULL,
  terms_json TEXT NOT NULL,
  supplier_confirmed INTEGER NOT NULL,
  retailer_confirmed INTEGER NOT NULL,
  terms_version INTEGER NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS relationship_trust (
  relationship_id TEXT PRIMARY KEY,
  supplier_agreed_at TEXT,
  retailer_agreed_at TEXT,
  warning_days INTEGER NOT NULL DEFAULT 3,
  advance_paused_at TEXT,
  advance_pause_reason TEXT,
  resume_requested_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS terms_proposals (
  id TEXT PRIMARY KEY,
  relationship_id TEXT NOT NULL,
  terms_json TEXT NOT NULL,
  proposed_by TEXT NOT NULL,
  supplier_confirmed INTEGER NOT NULL,
  retailer_confirmed INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  effective_at TEXT,
  expires_at TEXT,
  declined_by TEXT,
  declined_at TEXT,
  previous_terms_json TEXT,
  superseded_by_id TEXT
);
CREATE TABLE IF NOT EXISTS advances (
  id TEXT PRIMARY KEY,
  relationship_id TEXT NOT NULL,
  description TEXT NOT NULL,
  amount_base_units TEXT NOT NULL,
  asset_json TEXT NOT NULL,
  status TEXT NOT NULL,
  due_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  confirmed_at TEXT,
  dispute_reason TEXT
);
CREATE TABLE IF NOT EXISTS adjustment_proposals (
  id TEXT PRIMARY KEY,
  obligation_id TEXT NOT NULL,
  new_amount_base_units TEXT NOT NULL,
  reason TEXT NOT NULL,
  proposed_by TEXT NOT NULL,
  supplier_confirmed INTEGER NOT NULL,
  retailer_confirmed INTEGER NOT NULL,
  status TEXT NOT NULL,
  new_obligation_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  effective_at TEXT
);
CREATE TABLE IF NOT EXISTS sales (
  id TEXT PRIMARY KEY,
  till_id TEXT NOT NULL,
  relationship_id TEXT NOT NULL,
  amount_base_units TEXT NOT NULL,
  asset_json TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL,
  payment_method TEXT NOT NULL,
  receiving TEXT NOT NULL DEFAULT 'backend',
  invoice TEXT,
  payment_hash TEXT,
  invoice_expires_at TEXT,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  paid_at TEXT
);
CREATE TABLE IF NOT EXISTS settlement_attempts (
  id TEXT PRIMARY KEY,
  obligation_id TEXT NOT NULL,
  invoice TEXT,
  payment_hash TEXT,
  status TEXT NOT NULL,
  fee_base_units TEXT,
  route_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS large_settlements (
  id TEXT PRIMARY KEY,
  relationship_id TEXT NOT NULL,
  amount_base_units TEXT NOT NULL,
  asset_json TEXT NOT NULL,
  invoice TEXT,
  payment_hash TEXT,
  status TEXT NOT NULL,
  fee_base_units TEXT,
  parts_json TEXT,
  max_parts INTEGER NOT NULL,
  payer_status TEXT,
  invoice_status TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE TABLE IF NOT EXISTS large_settlement_items (
  settlement_id TEXT NOT NULL,
  obligation_id TEXT NOT NULL,
  amount_base_units TEXT NOT NULL,
  PRIMARY KEY (settlement_id, obligation_id)
);
CREATE TABLE IF NOT EXISTS keysend_payouts (
  id TEXT PRIMARY KEY,
  relationship_id TEXT NOT NULL,
  target_pubkey TEXT NOT NULL,
  amount_base_units TEXT NOT NULL,
  asset_json TEXT NOT NULL,
  payment_hash TEXT,
  status TEXT NOT NULL,
  fee_base_units TEXT,
  balance_before_base_units TEXT,
  balance_after_base_units TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE TABLE IF NOT EXISTS hold_invoices (
  id TEXT PRIMARY KEY,
  relationship_id TEXT NOT NULL,
  amount_base_units TEXT NOT NULL,
  asset_json TEXT NOT NULL,
  window_hours INTEGER NOT NULL,
  invoice TEXT,
  payment_hash TEXT NOT NULL,
  release_preimage TEXT NOT NULL,
  status TEXT NOT NULL,
  invoice_status TEXT,
  payer_status TEXT,
  advance_id TEXT,
  dispute_reason TEXT,
  error TEXT,
  expires_at TEXT NOT NULL,
  funded_at TEXT,
  released_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS refund_attempts (
  id TEXT PRIMARY KEY,
  sale_id TEXT NOT NULL,
  invoice TEXT NOT NULL,
  payment_hash TEXT,
  status TEXT NOT NULL,
  fee_base_units TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS payment_attempts (
  id TEXT PRIMARY KEY,
  sale_id TEXT NOT NULL,
  payment_hash TEXT NOT NULL,
  payer_status TEXT NOT NULL,
  invoice_status TEXT NOT NULL,
  fee_base_units TEXT,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS obligations (
  id TEXT PRIMARY KEY,
  relationship_id TEXT NOT NULL,
  sale_id TEXT NOT NULL,
  amount_base_units TEXT NOT NULL,
  asset_json TEXT NOT NULL,
  state TEXT NOT NULL,
  pending_reason TEXT,
  settlement_payment_hash TEXT,
  settlement_proof_json TEXT,
  reversal_reason TEXT,
  share_reason TEXT,
  float_protection_base_units TEXT,
  supplier_share_bps INTEGER,
  debt_before_base_units TEXT,
  debt_after_settlement_base_units TEXT,
  due_at TEXT NOT NULL,
  terms_version INTEGER NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  sale_id TEXT,
  relationship_id TEXT,
  actor_id TEXT,
  prior_state TEXT,
  new_state TEXT,
  data_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (principal_id, endpoint, key)
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  label TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS api_call_log (
  id TEXT PRIMARY KEY,
  api_key_id TEXT NOT NULL,
  merchant_id TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS webhook_subscriptions (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  url TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  events_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  disabled_at TEXT
);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  merchant_id TEXT NOT NULL,
  event TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  next_attempt_at TEXT NOT NULL,
  last_status INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE TABLE IF NOT EXISTS lsp_tenants (
  merchant_id TEXT PRIMARY KEY,
  tenant_id TEXT UNIQUE,
  root_signer_pubkey TEXT NOT NULL UNIQUE,
  invoice_pubkey TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS otp_codes (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_keys_merchant ON api_keys (merchant_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_api_call_log_key ON api_call_log (api_key_id, created_at);
CREATE INDEX IF NOT EXISTS idx_webhook_subscriptions_merchant ON webhook_subscriptions (merchant_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due ON webhook_deliveries (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_otp_codes_email ON otp_codes (email, created_at);
CREATE TABLE IF NOT EXISTS wallet_links (
  identity_key TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  address TEXT NOT NULL,
  sign_type TEXT NOT NULL,
  wallet_name TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wallet_links_merchant ON wallet_links (merchant_id, created_at);
CREATE TABLE IF NOT EXISTS waitlist (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS wallet_challenges (
  id TEXT PRIMARY KEY,
  message TEXT NOT NULL,
  purpose TEXT NOT NULL,
  merchant_id TEXT,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_success_at TEXT,
  last_failure_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_merchant ON push_subscriptions (merchant_id, created_at, id);
CREATE TABLE IF NOT EXISTS push_preferences (
  merchant_id TEXT PRIMARY KEY,
  sale_settled INTEGER NOT NULL DEFAULT 1,
  advance INTEGER NOT NULL DEFAULT 1,
  liquidity_low INTEGER NOT NULL DEFAULT 1,
  invites INTEGER NOT NULL DEFAULT 1,
  weekly_summary INTEGER NOT NULL DEFAULT 0,
  weekly_last_sent_at TEXT,
  liquidity_last_notified_at TEXT,
  liquidity_last_state TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_deliveries (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  subscription_id TEXT,
  kind TEXT NOT NULL,
  dedupe_key TEXT UNIQUE,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  next_attempt_at TEXT NOT NULL,
  last_status INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_push_deliveries_due ON push_deliveries (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_push_deliveries_merchant ON push_deliveries (merchant_id, created_at, id);
CREATE TABLE IF NOT EXISTS trial_claims (
  id TEXT PRIMARY KEY,
  lock_hash TEXT NOT NULL,
  address TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  amount_rvd_base_units TEXT NOT NULL,
  amount_ckb_base_units TEXT NOT NULL,
  tx_hash TEXT,
  merchant_id TEXT,
  supplier_id TEXT,
  relationship_id TEXT,
  till_id TEXT,
  advance_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  next_claim_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trial_claims_lock ON trial_claims (lock_hash, created_at);
CREATE TABLE IF NOT EXISTS supplier_invites (
  id TEXT PRIMARY KEY,
  supplier_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  code_hint TEXT NOT NULL,
  terms_json TEXT NOT NULL,
  trust_warning_days INTEGER NOT NULL,
  intended_advance_base_units TEXT NOT NULL,
  intended_asset_json TEXT NOT NULL,
  intended_goods TEXT,
  status TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_by TEXT,
  accepted_relationship_id TEXT,
  declined_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_supplier_invites_supplier ON supplier_invites (supplier_id, created_at, id);
CREATE TABLE IF NOT EXISTS pay_links (
  id TEXT PRIMARY KEY,
  sale_id TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  invoice_payment_hash TEXT NOT NULL,
  opened_at TEXT,
  reservation_attempt_hash TEXT,
  reservation_expires_at TEXT,
  checking_attempt_hash TEXT,
  checking_at TEXT,
  checking_expires_at TEXT,
  payer_customer_wallet_id TEXT,
  payer_tenant_id TEXT,
  payer_channel_id TEXT,
  paid_at TEXT,
  last_reconciled_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pay_link_fee_covers (
  id TEXT PRIMARY KEY,
  pay_link_id TEXT NOT NULL UNIQUE,
  sale_id TEXT NOT NULL UNIQUE,
  payment_hash TEXT NOT NULL UNIQUE,
  customer_wallet_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  channel_id TEXT,
  sale_amount_base_units TEXT NOT NULL,
  fee_base_units TEXT,
  status TEXT NOT NULL,
  reimbursement_invoice TEXT,
  reimbursement_payment_hash TEXT UNIQUE,
  payer_fee_base_units TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error_reason TEXT,
  covered_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS customer_wallets (
  id TEXT PRIMARY KEY,
  identity_key TEXT NOT NULL,
  address TEXT NOT NULL,
  lock_hash TEXT NOT NULL,
  lock_script_json TEXT NOT NULL,
  sign_type TEXT NOT NULL,
  wallet_name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (identity_key, lock_hash)
);
CREATE INDEX IF NOT EXISTS idx_customer_wallets_lock ON customer_wallets (lock_hash, created_at);
CREATE TABLE IF NOT EXISTS customer_sessions (
  token_hash TEXT PRIMARY KEY,
  customer_wallet_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS customer_lsp_tenants (
  customer_wallet_id TEXT PRIMARY KEY,
  tenant_id TEXT UNIQUE,
  root_signer_pubkey TEXT NOT NULL UNIQUE,
  invoice_pubkey TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

// Opens the ledger database and applies the schema. The parent
// directory is created so a fresh checkout runs without setup steps.
export function openDatabase(path: string): Db {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(SCHEMA);
  // Databases created before the confirmation timestamp existed gain
  // the column here. Confirmed advances carry their creation time as
  // the confirmation time, which keeps the dispute window honest for
  // records that predate the column.
  const advanceColumns = db.prepare("PRAGMA table_info(advances)").all() as unknown as Array<{ name: string }>;
  if (!advanceColumns.some((column) => column.name === "confirmed_at")) {
    db.exec("ALTER TABLE advances ADD COLUMN confirmed_at TEXT");
    db.exec("UPDATE advances SET confirmed_at = created_at WHERE status = 'Confirmed'");
  }
  // Adjustment proposals gained an expiry. Older rows receive an
  // expiry 7 days after creation, matching the rule for new rows.
  const proposalColumns = db.prepare("PRAGMA table_info(adjustment_proposals)").all() as unknown as Array<{ name: string }>;
  if (!proposalColumns.some((column) => column.name === "expires_at")) {
    db.exec("ALTER TABLE adjustment_proposals ADD COLUMN expires_at TEXT");
    db.exec("UPDATE adjustment_proposals SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+7 days') WHERE expires_at IS NULL");
  }
  // Sales gained an invoice expiry so the reconciler can close
  // unpaid invoices on time. Older rows keep a null expiry and are
  // judged by the node invoice state alone.
  const saleColumns = db.prepare("PRAGMA table_info(sales)").all() as unknown as Array<{ name: string }>;
  if (!saleColumns.some((column) => column.name === "invoice_expires_at")) {
    db.exec("ALTER TABLE sales ADD COLUMN invoice_expires_at TEXT");
  }
  // Webhook subscriptions gained a disable stamp. Older rows keep
  // a null stamp and stay active.
  const subscriptionColumns = db.prepare("PRAGMA table_info(webhook_subscriptions)").all() as unknown as Array<{ name: string }>;
  if (!subscriptionColumns.some((column) => column.name === "disabled_at")) {
    db.exec("ALTER TABLE webhook_subscriptions ADD COLUMN disabled_at TEXT");
  }
  // Advances gained a dispute reason, sales a receiving marker,
  // and LSP tenant bindings the tenant invoice public key. Older
  // rows keep nulls; sales read as backend-received, which is
  // what every sale recorded before app-held recording was.
  if (!advanceColumns.some((column) => column.name === "dispute_reason")) {
    db.exec("ALTER TABLE advances ADD COLUMN dispute_reason TEXT");
  }
  if (!saleColumns.some((column) => column.name === "receiving")) {
    db.exec("ALTER TABLE sales ADD COLUMN receiving TEXT NOT NULL DEFAULT 'backend'");
  }
  const tenantColumns = db.prepare("PRAGMA table_info(lsp_tenants)").all() as unknown as Array<{ name: string }>;
  if (!tenantColumns.some((column) => column.name === "invoice_pubkey")) {
    db.exec("ALTER TABLE lsp_tenants ADD COLUMN invoice_pubkey TEXT");
  }
  // Customer pay links gained the bound payer wallet, tenant,
  // and channel for Rovlo routing fee cover. Older rows keep
  // nulls; a paid older link with no bound payer cannot claim a
  // cover on trust.
  const payLinkColumns = db.prepare("PRAGMA table_info(pay_links)").all() as unknown as Array<{ name: string }>;
  for (const column of ["payer_customer_wallet_id", "payer_tenant_id", "payer_channel_id"]) {
    if (!payLinkColumns.some((item) => item.name === column)) {
      db.exec(`ALTER TABLE pay_links ADD COLUMN ${column} TEXT`);
    }
  }
  // Merchants gained the owner's name beside the shop name, from
  // the register form. Older rows keep a null owner name; nothing
  // is invented for shops that registered before the field.
  const merchantColumns = db.prepare("PRAGMA table_info(merchants)").all() as unknown as Array<{ name: string }>;
  if (!merchantColumns.some((column) => column.name === "owner_name")) {
    db.exec("ALTER TABLE merchants ADD COLUMN owner_name TEXT");
  }
  // Merchants gained the side they registered as, supplier or
  // shop owner, with what a supplier supplies or where a shop
  // sits. Older rows keep nulls; no side is invented for an
  // account that registered before the choice existed.
  for (const column of ["account_role", "supplies", "shop_location"]) {
    if (!merchantColumns.some((item) => item.name === column)) {
      db.exec(`ALTER TABLE merchants ADD COLUMN ${column} TEXT`);
    }
  }
  // Settlement attempts gained the recorded route. Older rows
  // keep a null route: no route was captured for them, and none
  // is invented now.
  const settlementColumns = db.prepare("PRAGMA table_info(settlement_attempts)").all() as unknown as Array<{ name: string }>;
  if (!settlementColumns.some((column) => column.name === "route_json")) {
    db.exec("ALTER TABLE settlement_attempts ADD COLUMN route_json TEXT");
  }
  // Terms proposals gained an expiry and a decline record, and
  // obligations gained the reason no share arose with Funds to
  // always keep as it stood at the sale. Older rows keep nulls:
  // a proposal made before expiry existed carries no expiry and
  // stays answerable, and no reason is invented for a share
  // recorded before reasons were stored.
  const termsProposalColumns = db.prepare("PRAGMA table_info(terms_proposals)").all() as unknown as Array<{ name: string }>;
  for (const column of ["expires_at", "declined_by", "declined_at", "previous_terms_json", "superseded_by_id"]) {
    if (!termsProposalColumns.some((item) => item.name === column)) {
      db.exec(`ALTER TABLE terms_proposals ADD COLUMN ${column} TEXT`);
    }
  }
  const obligationColumns = db.prepare("PRAGMA table_info(obligations)").all() as unknown as Array<{ name: string }>;
  for (const column of ["share_reason", "float_protection_base_units", "debt_before_base_units", "debt_after_settlement_base_units"]) {
    if (!obligationColumns.some((item) => item.name === column)) {
      db.exec(`ALTER TABLE obligations ADD COLUMN ${column} TEXT`);
    }
  }
  if (!obligationColumns.some((item) => item.name === "supplier_share_bps")) {
    db.exec("ALTER TABLE obligations ADD COLUMN supplier_share_bps INTEGER");
  }
  // Stored idempotency answers live 24 hours. Startup deletes
  // older rows, and any auth or secret-bearing answer stored
  // before those endpoints were excluded from storage, so a
  // session token or secret never sits in the table waiting to
  // be replayed. The claim path repeats this on every write.
  db.prepare(
    `DELETE FROM idempotency_keys
     WHERE created_at < ?
        OR endpoint LIKE '% /auth/%'
        OR endpoint IN ('POST /api-keys', 'POST /webhooks', 'POST /lsp/registration', 'POST /supplier/invites', 'POST /customer/lsp/registration', 'POST /customer/claim', 'POST /customer/wallet/verify')
        OR endpoint LIKE 'POST /pay/%'
        OR endpoint LIKE 'POST /sales/%/pay-link'`,
  ).run(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
  const claimColumns = db.prepare("PRAGMA table_info(trial_claims)").all() as unknown as Array<{ name: string }>;
  if (!claimColumns.some((column) => column.name === "identity_key")) {
    db.exec("ALTER TABLE trial_claims ADD COLUMN identity_key TEXT");
    db.exec("CREATE INDEX IF NOT EXISTS idx_trial_claims_identity ON trial_claims (identity_key, created_at)");
  }
  const row = db.prepare("SELECT version FROM schema_version").get() as { version: number } | undefined;
  if (!row) {
    db.prepare("INSERT INTO schema_version (version) VALUES (15)").run();
  } else if (row.version < 15) {
    db.prepare("UPDATE schema_version SET version = 15").run();
  }
  return db;
}

// Runs work inside one transaction. A failure rolls every write back,
// so a sale and its obligation always land together or not at all.
export function withTransaction<T>(db: Db, work: () => T): T {
  db.exec("BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Runs work inside one transaction that takes the write lock at the
// start. Balance reads inside the block see every earlier write, so
// concurrent payments cannot both spend the same advance capacity.
export function withImmediateTransaction<T>(db: Db, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export interface AuditInput {
  type: string;
  saleId?: string | null;
  relationshipId?: string | null;
  actorId?: string | null;
  priorState?: string | null;
  newState?: string | null;
  data: Record<string, unknown>;
}

// Audit types that also leave the service as webhooks. Both parties
// to the relationship receive their own deliveries for these types.
const WEBHOOK_AUDIT_TYPES = new Set([
  "sale.paid",
  "sale.refunded",
  "advance.confirmed",
  "obligation.pending",
  "obligation.settled",
  "obligation.disputed",
]);

// Webhook payloads carry identifiers, states, amounts, and hashes
// only. Free text and working detail stay in the audit trail, where
// the parties can read them with a session or a scoped key.
function webhookPayloadData(db: Db, row: AuditEventRow, input: AuditInput): Record<string, unknown> {
  const data: Record<string, unknown> = {
    relationshipId: input.relationshipId,
    auditEventId: row.id,
  };
  if (input.saleId) data.saleId = input.saleId;
  if (input.newState) data.state = input.newState;
  for (const key of ["advanceId", "obligationId", "paymentHash", "feeBaseUnits"]) {
    const value = input.data[key];
    if (typeof value === "string" && value.length > 0) data[key] = value;
  }
  // Amounts travel under the same field name the rest of the API
  // uses, in base units.
  if (typeof input.data.amount === "string" && input.data.amount.length > 0) {
    data.amountBaseUnits = input.data.amount;
  }
  if (data.amountBaseUnits === undefined && typeof data.obligationId === "string") {
    const obligation = getObligation(db, data.obligationId);
    if (obligation) data.amountBaseUnits = obligation.amount_base_units;
  }
  if (data.amountBaseUnits === undefined && input.saleId) {
    const sale = getSale(db, input.saleId);
    if (sale) data.amountBaseUnits = sale.amount_base_units;
  }
  return data;
}

// Writes one pending delivery row per subscribed party. Delivery
// rows join the caller's transaction, so an event and its deliveries
// land together. A failure here is logged and swallowed: money
// movement never waits on webhook bookkeeping.
function emitWebhookDeliveries(db: Db, row: AuditEventRow, input: AuditInput): void {
  if (!WEBHOOK_AUDIT_TYPES.has(input.type)) return;
  if (!input.relationshipId) return;
  const relationship = getRelationship(db, input.relationshipId);
  if (!relationship) return;
  const data = webhookPayloadData(db, row, input);
  for (const merchantId of [relationship.supplier_id, relationship.retailer_id]) {
    const subscriptions = db
      .prepare("SELECT * FROM webhook_subscriptions WHERE merchant_id = ? AND disabled_at IS NULL ORDER BY created_at, id")
      .all(merchantId) as unknown as WebhookSubscriptionRow[];
    for (const subscription of subscriptions) {
      try {
        const events = JSON.parse(subscription.events_json) as unknown;
        if (!Array.isArray(events) || !events.includes(input.type)) continue;
        const deliveryId = newId("whd_");
        const createdAt = nowIso();
        const payload = { id: deliveryId, event: input.type, createdAt, data };
        db.prepare(
          `INSERT INTO webhook_deliveries (id, subscription_id, merchant_id, event, payload_json, status, attempts,
             next_attempt_at, last_status, last_error, created_at, delivered_at)
           VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, ?, NULL)`,
        ).run(deliveryId, subscription.id, merchantId, input.type, JSON.stringify(payload), createdAt, createdAt);
      } catch (error) {
        console.error("Webhook delivery record failed:", error);
      }
    }
  }
}


// Web push outbox. Certain audit events also queue one push
// delivery per subscribed device of each merchant who should
// hear about them, in the caller's transaction, exactly as
// webhook deliveries queue. Sending happens later in the push
// worker, so a ledger write never waits on a push service. A
// merchant with no subscribed device or with the kind turned
// off queues nothing.

const PUSH_PREFERENCE_COLUMNS: Record<string, string> = {
  saleSettled: "sale_settled",
  advance: "advance",
  liquidityLow: "liquidity_low",
  invites: "invites",
  weeklySummary: "weekly_summary",
};

export function getPushPreferencesRow(db: Db, merchantId: string): PushPreferencesRow | undefined {
  return db.prepare("SELECT * FROM push_preferences WHERE merchant_id = ?").get(merchantId) as
    | PushPreferencesRow
    | undefined;
}

// Creates the preferences row with every kind on when the
// merchant has none yet, and returns the row either way.
export function ensurePushPreferencesRow(db: Db, merchantId: string): PushPreferencesRow {
  const existing = getPushPreferencesRow(db, merchantId);
  if (existing) return existing;
  const now = nowIso();
  db.prepare(
    `INSERT INTO push_preferences (merchant_id, sale_settled, advance, liquidity_low, invites, weekly_summary,
       weekly_last_sent_at, liquidity_last_notified_at, liquidity_last_state, created_at, updated_at)
     VALUES (?, 1, 1, 1, 1, 1, NULL, NULL, NULL, ?, ?)
     ON CONFLICT(merchant_id) DO NOTHING`,
  ).run(merchantId, now, now);
  return getPushPreferencesRow(db, merchantId) as PushPreferencesRow;
}

export function pushPreferenceEnabled(db: Db, merchantId: string, kind: PushKindName): boolean {
  if (kind === "test") return true;
  const row = getPushPreferencesRow(db, merchantId);
  if (!row) return true;
  const column = PUSH_PREFERENCE_COLUMNS[kind] as keyof PushPreferencesRow;
  return row[column] === 1;
}

export function listPushSubscriptions(db: Db, merchantId: string): PushSubscriptionRow[] {
  return db
    .prepare("SELECT * FROM push_subscriptions WHERE merchant_id = ? ORDER BY created_at, id")
    .all(merchantId) as unknown as PushSubscriptionRow[];
}

export function countPushSubscriptions(db: Db, merchantId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM push_subscriptions WHERE merchant_id = ?")
    .get(merchantId) as { count: number };
  return row.count;
}

// Queues one delivery per subscribed device for a merchant,
// honouring the preference for the kind. The dedupe key names
// the cause; the device identifier is appended here, so one
// cause queues at most once per device even when the queueing
// code runs again. Returns how many deliveries were queued.
export function queuePushDeliveries(
  db: Db,
  merchantId: string,
  kind: PushKindName,
  payload: Record<string, unknown>,
  dedupeKey: string | null,
): number {
  if (!pushPreferenceEnabled(db, merchantId, kind)) return 0;
  const subscriptions = listPushSubscriptions(db, merchantId);
  let queued = 0;
  for (const subscription of subscriptions) {
    const createdAt = nowIso();
    const result = db
      .prepare(
        `INSERT INTO push_deliveries (id, merchant_id, subscription_id, kind, dedupe_key, payload_json, status,
           attempts, next_attempt_at, last_status, last_error, created_at, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, ?, NULL)
         ON CONFLICT(dedupe_key) DO NOTHING`,
      )
      .run(
        newId("push_"),
        merchantId,
        subscription.id,
        kind,
        dedupeKey ? `${dedupeKey}:${subscription.id}` : null,
        JSON.stringify({ ...payload, kind }),
        createdAt,
        createdAt,
      );
    queued += Number(result.changes);
  }
  return queued;
}

// An amount in base units as people read it: whole units and a
// trimmed fraction at the asset's decimals, so 150000000 at 8
// decimals reads 1.5 and a whole amount carries no fraction.
export function formatBaseUnits(baseUnits: string, decimals = 8): string {
  if (!/^(0|[1-9][0-9]*)$/.test(baseUnits)) return baseUnits;
  const padded = baseUnits.padStart(decimals + 1, "0");
  const whole = padded.slice(0, padded.length - decimals) || "0";
  const fraction = decimals > 0 ? padded.slice(padded.length - decimals).replace(/0+$/, "") : "";
  return fraction.length > 0 ? `${whole}.${fraction}` : whole;
}

function pushAmountText(db: Db, input: AuditInput): string | null {
  let amount: string | null = null;
  let code = "RVD";
  let decimals = 8;
  if (typeof input.data.amount === "string" && input.data.amount.length > 0) {
    amount = input.data.amount;
  }
  const asset = input.data.asset as { code?: unknown; decimals?: unknown } | undefined;
  if (asset && typeof asset.code === "string" && asset.code.length > 0) code = asset.code;
  if (asset && Number.isInteger(asset.decimals)) decimals = asset.decimals as number;
  if (amount === null && typeof input.data.obligationId === "string") {
    const obligation = getObligation(db, input.data.obligationId);
    if (obligation) {
      amount = obligation.amount_base_units;
      try {
        const parsed = JSON.parse(obligation.asset_json) as { code?: unknown; decimals?: unknown };
        if (typeof parsed.code === "string" && parsed.code.length > 0) code = parsed.code;
        if (Number.isInteger(parsed.decimals)) decimals = parsed.decimals as number;
      } catch {
        // The recorded asset stands as RVD at 8 decimals.
      }
    }
  }
  if (amount === null && typeof input.data.advanceId === "string") {
    const advance = getAdvance(db, input.data.advanceId);
    if (advance) amount = advance.amount_base_units;
  }
  if (amount === null) return null;
  return `${formatBaseUnits(amount, decimals)} ${code}`;
}

function merchantName(db: Db, merchantId: string, fallback: string): string {
  const merchant = getMerchant(db, merchantId);
  if (!merchant || merchant.name.trim().length === 0) return fallback;
  const name = merchant.name.trim();
  return name.length > 60 ? `${name.slice(0, 60).trimEnd()}...` : name;
}

// Maps the audit events people are notified about to their
// recipients and words. A settled sale tells both parties, a
// recorded advance tells the retailer who must confirm it, a
// new relationship tells the invited retailer, and an accepted
// relationship tells the supplier who invited them. Other
// events, a liquidity top-up request among them, queue no push
// here: liquidity alerts come from the live route read, never
// from a request record.
function emitPushDeliveries(db: Db, row: AuditEventRow, input: AuditInput): void {
  if (!input.relationshipId) return;
  const relationship = getRelationship(db, input.relationshipId);
  if (!relationship) return;
  const dedupe = `audit:${row.id}`;
  if (input.type === "obligation.settled") {
    const amount = pushAmountText(db, input);
    const saleId =
      input.saleId ??
      (typeof input.data.obligationId === "string"
        ? getObligation(db, input.data.obligationId)?.sale_id
        : undefined);
    const url = saleId ? `/#/retailer/receipts?sale=${encodeURIComponent(saleId)}` : "/#/retailer/receipts";
    const shared = {
      title: "Sale settled",
      url,
      tag: `sale-settled-${saleId ?? row.id}`,
      ...(saleId ? { saleId } : {}),
      relationshipId: relationship.id,
      ...(typeof input.data.obligationId === "string" ? { obligationId: input.data.obligationId } : {}),
    };
    queuePushDeliveries(
      db,
      relationship.retailer_id,
      "saleSettled",
      {
        ...shared,
        body: amount
          ? `${amount} settled to ${merchantName(db, relationship.supplier_id, "your supplier")}.`
          : `A sale settled to ${merchantName(db, relationship.supplier_id, "your supplier")}.`,
      },
      `${dedupe}:${relationship.retailer_id}:saleSettled`,
    );
    if (relationship.supplier_id !== relationship.retailer_id) {
      queuePushDeliveries(
        db,
        relationship.supplier_id,
        "saleSettled",
        {
          ...shared,
          body: amount
            ? `${amount} from ${merchantName(db, relationship.retailer_id, "your retailer")} settled to you.`
            : `A sale from ${merchantName(db, relationship.retailer_id, "your retailer")} settled to you.`,
        },
        `${dedupe}:${relationship.supplier_id}:saleSettled`,
      );
    }
  } else if (input.type === "advance.recorded") {
    const amount = pushAmountText(db, input);
    const supplier = merchantName(db, relationship.supplier_id, "Your supplier");
    queuePushDeliveries(
      db,
      relationship.retailer_id,
      "advance",
      {
        title: "New stock advance",
        body: amount
          ? `${supplier} recorded a stock advance of ${amount}. Confirm it when the stock arrives.`
          : `${supplier} recorded a stock advance. Confirm it when the stock arrives.`,
        url: "/#/retailer/advances",
        tag: `advance-${typeof input.data.advanceId === "string" ? input.data.advanceId : row.id}`,
        relationshipId: relationship.id,
        ...(typeof input.data.advanceId === "string" ? { advanceId: input.data.advanceId } : {}),
      },
      `${dedupe}:${relationship.retailer_id}:advance`,
    );
  } else if (input.type === "relationship.created") {
    const supplier = merchantName(db, relationship.supplier_id, "A supplier");
    queuePushDeliveries(
      db,
      relationship.retailer_id,
      "invites",
      {
        title: "Supplier invitation",
        body: `${supplier} invited you to trade on Rovlo. Open Relationships to review the terms.`,
        url: "/#/retailer/relationships",
        tag: `relationship-${relationship.id}`,
        relationshipId: relationship.id,
      },
      `${dedupe}:${relationship.retailer_id}:invites`,
    );
  } else if (input.type === "relationship.accepted") {
    const retailer = merchantName(db, relationship.retailer_id, "Your retailer");
    queuePushDeliveries(
      db,
      relationship.supplier_id,
      "invites",
      {
        title: "Invitation accepted",
        body: `${retailer} accepted your invitation. The relationship is now active.`,
        url: "/#/retailer/relationships",
        tag: `relationship-${relationship.id}`,
        relationshipId: relationship.id,
      },
      `${dedupe}:${relationship.supplier_id}:invites`,
    );
  }
}

// Appends one audit event. Every state change in the ledger writes an
// event through here, and balances can be rebuilt from the events
// alone.
export function appendAudit(db: Db, input: AuditInput): AuditEventRow {
  const row: AuditEventRow = {
    id: newId("evt_"),
    type: input.type,
    sale_id: input.saleId ?? null,
    relationship_id: input.relationshipId ?? null,
    actor_id: input.actorId ?? null,
    prior_state: input.priorState ?? null,
    new_state: input.newState ?? null,
    data_json: JSON.stringify(input.data),
    created_at: nowIso(),
  };
  db.prepare(
    `INSERT INTO audit_events (id, type, sale_id, relationship_id, actor_id, prior_state, new_state, data_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.type, row.sale_id, row.relationship_id, row.actor_id, row.prior_state, row.new_state, row.data_json, row.created_at);
  try {
    emitWebhookDeliveries(db, row, input);
  } catch (error) {
    console.error("Webhook emission failed:", error);
  }
  try {
    emitPushDeliveries(db, row, input);
  } catch (error) {
    console.error("Push emission failed:", error);
  }
  return row;
}

export function getMerchant(db: Db, id: string): MerchantRow | undefined {
  return db.prepare("SELECT * FROM merchants WHERE id = ?").get(id) as MerchantRow | undefined;
}

export function getMerchantByEmail(db: Db, email: string): MerchantRow | undefined {
  return db.prepare("SELECT * FROM merchants WHERE email = ?").get(email) as MerchantRow | undefined;
}

export function getTill(db: Db, id: string): TillRow | undefined {
  return db.prepare("SELECT * FROM tills WHERE id = ?").get(id) as TillRow | undefined;
}

export function getRelationship(db: Db, id: string): RelationshipRow | undefined {
  return db.prepare("SELECT * FROM relationships WHERE id = ?").get(id) as RelationshipRow | undefined;
}

export function getRelationshipTrust(db: Db, relationshipId: string): RelationshipTrustRow | undefined {
  return db
    .prepare("SELECT * FROM relationship_trust WHERE relationship_id = ?")
    .get(relationshipId) as RelationshipTrustRow | undefined;
}

export function ensureRelationshipTrust(db: Db, relationshipId: string): RelationshipTrustRow {
  const existing = getRelationshipTrust(db, relationshipId);
  if (existing) return existing;
  const row: RelationshipTrustRow = {
    relationship_id: relationshipId,
    supplier_agreed_at: null,
    retailer_agreed_at: null,
    warning_days: 3,
    advance_paused_at: null,
    advance_pause_reason: null,
    resume_requested_at: null,
    updated_at: nowIso(),
  };
  db.prepare(
    `INSERT INTO relationship_trust (relationship_id, supplier_agreed_at, retailer_agreed_at, warning_days,
       advance_paused_at, advance_pause_reason, resume_requested_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.relationship_id, row.supplier_agreed_at, row.retailer_agreed_at, row.warning_days,
    row.advance_paused_at, row.advance_pause_reason, row.resume_requested_at, row.updated_at);
  return row;
}

export function updateRelationshipTrust(db: Db, row: RelationshipTrustRow): void {
  row.updated_at = nowIso();
  db.prepare(
    `UPDATE relationship_trust SET supplier_agreed_at = ?, retailer_agreed_at = ?, warning_days = ?,
       advance_paused_at = ?, advance_pause_reason = ?, resume_requested_at = ?, updated_at = ?
     WHERE relationship_id = ?`,
  ).run(row.supplier_agreed_at, row.retailer_agreed_at, row.warning_days, row.advance_paused_at,
    row.advance_pause_reason, row.resume_requested_at, row.updated_at, row.relationship_id);
}

export function getSupplierInvite(db: Db, id: string): SupplierInviteRow | undefined {
  return db.prepare("SELECT * FROM supplier_invites WHERE id = ?").get(id) as SupplierInviteRow | undefined;
}

export function getSupplierInviteByTokenHash(db: Db, tokenHash: string): SupplierInviteRow | undefined {
  return db.prepare("SELECT * FROM supplier_invites WHERE token_hash = ?").get(tokenHash) as
    | SupplierInviteRow
    | undefined;
}

export function getAdvance(db: Db, id: string): AdvanceRow | undefined {
  return db.prepare("SELECT * FROM advances WHERE id = ?").get(id) as AdvanceRow | undefined;
}

export function getSale(db: Db, id: string): SaleRow | undefined {
  return db.prepare("SELECT * FROM sales WHERE id = ?").get(id) as SaleRow | undefined;
}

export function getObligation(db: Db, id: string): ObligationRow | undefined {
  return db.prepare("SELECT * FROM obligations WHERE id = ?").get(id) as ObligationRow | undefined;
}

export function getTermsProposal(db: Db, id: string): TermsProposalRow | undefined {
  return db.prepare("SELECT * FROM terms_proposals WHERE id = ?").get(id) as TermsProposalRow | undefined;
}

export function getAdjustmentProposal(db: Db, id: string): AdjustmentProposalRow | undefined {
  return db.prepare("SELECT * FROM adjustment_proposals WHERE id = ?").get(id) as AdjustmentProposalRow | undefined;
}

// Returns the live pending proposal for an obligation. A proposal
// whose expiry has passed no longer counts as pending, so it neither
// blocks a new proposal nor accepts confirmation.
export function getPendingAdjustmentProposal(db: Db, obligationId: string, nowIso: string): AdjustmentProposalRow | undefined {
  return db
    .prepare("SELECT * FROM adjustment_proposals WHERE obligation_id = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at, id")
    .get(obligationId, nowIso) as AdjustmentProposalRow | undefined;
}

export function listAttempts(db: Db, saleId: string): PaymentAttemptRow[] {
  return db
    .prepare("SELECT * FROM payment_attempts WHERE sale_id = ? ORDER BY created_at, id")
    .all(saleId) as unknown as PaymentAttemptRow[];
}

export function insertPaymentAttempt(db: Db, attempt: PaymentAttemptRow): void {
  db.prepare(
    `INSERT INTO payment_attempts (id, sale_id, payment_hash, payer_status, invoice_status, fee_base_units, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(attempt.id, attempt.sale_id, attempt.payment_hash, attempt.payer_status, attempt.invoice_status, attempt.fee_base_units, attempt.error, attempt.created_at);
}

export function updatePaymentAttempt(db: Db, attempt: PaymentAttemptRow): void {
  db.prepare(
    "UPDATE payment_attempts SET payer_status = ?, invoice_status = ?, fee_base_units = ?, error = ? WHERE id = ?",
  ).run(attempt.payer_status, attempt.invoice_status, attempt.fee_base_units, attempt.error, attempt.id);
}

// Payment attempts whose invoice is still open on the node but
// no longer belongs to its sale: the sale was cancelled, or a
// fresh invoice superseded this one, or the invoice was issued
// for a sale that could not take it. The reconciler cancels
// these on the node and records the outcome, so an open
// invoice never outlives the sale state that disowns it.
// Sales reserved but never given an invoice: creation writes
// the sale row before the node call, and a failure after that
// point cancels the reservation in the request. A row still
// waiting without an invoice past the cutoff means that
// cancellation itself failed, so the reconciler finishes it.
// Cash sales carry no invoice by design and wait for the
// retailer to record the payment, so they never belong to
// this sweep however long they wait.
export function listReservedSales(db: Db, createdBefore: string): SaleRow[] {
  return db
    .prepare(
      "SELECT * FROM sales WHERE status = 'AwaitingPayment' AND payment_method <> 'cash' AND invoice IS NULL AND created_at < ? ORDER BY created_at, id",
    )
    .all(createdBefore) as unknown as SaleRow[];
}

export function listOrphanAttempts(db: Db): PaymentAttemptRow[] {
  return db
    .prepare(
      `SELECT pa.* FROM payment_attempts pa JOIN sales s ON s.id = pa.sale_id
       WHERE pa.invoice_status = 'Open'
         AND (s.status = 'Cancelled'
           OR (s.payment_hash IS NULL AND s.status <> 'AwaitingPayment')
           OR pa.payment_hash <> s.payment_hash)
       ORDER BY pa.created_at, pa.id`,
    )
    .all() as unknown as PaymentAttemptRow[];
}

// Sales the reconciler still watches: waiting sales, and expired
// sales whose invoice might yet read Paid if a payment landed at
// the expiry boundary.
export function listOpenFiberSales(db: Db): SaleRow[] {
  return db
    .prepare("SELECT * FROM sales WHERE status IN ('AwaitingPayment', 'Expired') AND payment_method = 'fiber' ORDER BY created_at, id")
    .all() as unknown as SaleRow[];
}

export function insertSettlementAttempt(db: Db, attempt: SettlementAttemptRow): void {
  db.prepare(
    `INSERT INTO settlement_attempts (id, obligation_id, invoice, payment_hash, status, fee_base_units, route_json, error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(attempt.id, attempt.obligation_id, attempt.invoice, attempt.payment_hash, attempt.status, attempt.fee_base_units, attempt.route_json, attempt.error, attempt.created_at, attempt.updated_at);
}

export function updateSettlementAttempt(db: Db, attempt: SettlementAttemptRow): void {
  db.prepare(
    "UPDATE settlement_attempts SET invoice = ?, payment_hash = ?, status = ?, fee_base_units = ?, route_json = ?, error = ?, updated_at = ? WHERE id = ?",
  ).run(attempt.invoice, attempt.payment_hash, attempt.status, attempt.fee_base_units, attempt.route_json, attempt.error, attempt.updated_at, attempt.id);
}

export function listSettlementAttempts(db: Db, obligationId: string): SettlementAttemptRow[] {
  return db
    .prepare("SELECT * FROM settlement_attempts WHERE obligation_id = ? ORDER BY created_at, id")
    .all(obligationId) as unknown as SettlementAttemptRow[];
}

export function listInflightSettlementAttempts(db: Db): SettlementAttemptRow[] {
  return db
    .prepare("SELECT * FROM settlement_attempts WHERE status = 'inflight' ORDER BY created_at, id")
    .all() as unknown as SettlementAttemptRow[];
}

export function listSettleableObligations(db: Db, nowIso: string): ObligationRow[] {
  return db
    .prepare(
      `SELECT * FROM obligations WHERE amount_base_units != '0'
         AND state IN ('Due', 'Pending') AND due_at <= ?
         AND id NOT IN (
           SELECT i.obligation_id FROM large_settlement_items i
           JOIN large_settlements l ON l.id = i.settlement_id
           WHERE l.status = 'sending'
         )
       ORDER BY due_at, created_at, id`,
    )
    .all(nowIso) as unknown as ObligationRow[];
}

export function insertLargeSettlement(db: Db, row: LargeSettlementRow): void {
  db.prepare(
    `INSERT INTO large_settlements (id, relationship_id, amount_base_units, asset_json, invoice, payment_hash,
       status, fee_base_units, parts_json, max_parts, payer_status, invoice_status, error, created_at, updated_at, settled_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id, row.relationship_id, row.amount_base_units, row.asset_json, row.invoice, row.payment_hash,
    row.status, row.fee_base_units, row.parts_json, row.max_parts, row.payer_status, row.invoice_status,
    row.error, row.created_at, row.updated_at, row.settled_at,
  );
}

export function updateLargeSettlement(db: Db, row: LargeSettlementRow): void {
  db.prepare(
    `UPDATE large_settlements SET invoice = ?, payment_hash = ?, status = ?, fee_base_units = ?, parts_json = ?,
       payer_status = ?, invoice_status = ?, error = ?, updated_at = ?, settled_at = ? WHERE id = ?`,
  ).run(
    row.invoice, row.payment_hash, row.status, row.fee_base_units, row.parts_json, row.payer_status,
    row.invoice_status, row.error, row.updated_at, row.settled_at, row.id,
  );
}

export function insertLargeSettlementItem(db: Db, item: LargeSettlementItemRow): void {
  db.prepare(
    "INSERT INTO large_settlement_items (settlement_id, obligation_id, amount_base_units) VALUES (?, ?, ?)",
  ).run(item.settlement_id, item.obligation_id, item.amount_base_units);
}

export function listLargeSettlementItems(db: Db, settlementId: string): LargeSettlementItemRow[] {
  return db
    .prepare("SELECT * FROM large_settlement_items WHERE settlement_id = ? ORDER BY obligation_id")
    .all(settlementId) as unknown as LargeSettlementItemRow[];
}

export function getLargeSettlement(db: Db, id: string): LargeSettlementRow | undefined {
  return db.prepare("SELECT * FROM large_settlements WHERE id = ?").get(id) as LargeSettlementRow | undefined;
}

export function getLargeSettlementByHash(db: Db, paymentHash: string): LargeSettlementRow | undefined {
  return db
    .prepare("SELECT * FROM large_settlements WHERE payment_hash = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(paymentHash) as LargeSettlementRow | undefined;
}

export function latestLargeSettlement(db: Db, relationshipId: string): LargeSettlementRow | undefined {
  return db
    .prepare("SELECT * FROM large_settlements WHERE relationship_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(relationshipId) as LargeSettlementRow | undefined;
}

export function listSendingLargeSettlements(db: Db): LargeSettlementRow[] {
  return db
    .prepare("SELECT * FROM large_settlements WHERE status = 'sending' ORDER BY created_at, id")
    .all() as unknown as LargeSettlementRow[];
}

// The sending large settlement covering one obligation, when
// one is in flight. While it exists the obligation is locked
// to that payment: no single settlement, dispute, or
// adjustment may move it underneath the payment.
export function sendingLargeSettlementForObligation(
  db: Db,
  obligationId: string,
): LargeSettlementRow | undefined {
  return db
    .prepare(
      `SELECT l.* FROM large_settlements l
       JOIN large_settlement_items i ON i.settlement_id = l.id
       WHERE i.obligation_id = ? AND l.status = 'sending'
       ORDER BY l.created_at DESC, l.id DESC LIMIT 1`,
    )
    .get(obligationId) as LargeSettlementRow | undefined;
}

// The settled large settlement that settled one obligation,
// for the receipt total fee and part count.
export function insertKeysend(db: Db, row: KeysendRow): void {
  db.prepare(
    `INSERT INTO keysend_payouts (id, relationship_id, target_pubkey, amount_base_units, asset_json,
       payment_hash, status, fee_base_units, balance_before_base_units, balance_after_base_units,
       error, created_at, updated_at, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id, row.relationship_id, row.target_pubkey, row.amount_base_units, row.asset_json,
    row.payment_hash, row.status, row.fee_base_units, row.balance_before_base_units,
    row.balance_after_base_units, row.error, row.created_at, row.updated_at, row.sent_at,
  );
}

export function updateKeysend(db: Db, row: KeysendRow): void {
  db.prepare(
    `UPDATE keysend_payouts SET payment_hash = ?, status = ?, fee_base_units = ?,
       balance_before_base_units = ?, balance_after_base_units = ?, error = ?,
       updated_at = ?, sent_at = ? WHERE id = ?`,
  ).run(
    row.payment_hash, row.status, row.fee_base_units, row.balance_before_base_units,
    row.balance_after_base_units, row.error, row.updated_at, row.sent_at, row.id,
  );
}

export function getKeysend(db: Db, id: string): KeysendRow | undefined {
  return db.prepare("SELECT * FROM keysend_payouts WHERE id = ?").get(id) as KeysendRow | undefined;
}

export function latestKeysend(db: Db, relationshipId: string): KeysendRow | undefined {
  return db
    .prepare("SELECT * FROM keysend_payouts WHERE relationship_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(relationshipId) as KeysendRow | undefined;
}

export function listSendingKeysend(db: Db): KeysendRow[] {
  return db
    .prepare("SELECT * FROM keysend_payouts WHERE status = 'sending' ORDER BY created_at, id")
    .all() as unknown as KeysendRow[];
}

export function insertHold(db: Db, row: HoldRow): void {
  db.prepare(
    `INSERT INTO hold_invoices (id, relationship_id, amount_base_units, asset_json, window_hours,
       invoice, payment_hash, release_preimage, status, invoice_status, payer_status, advance_id,
       dispute_reason, error, expires_at, funded_at, released_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id, row.relationship_id, row.amount_base_units, row.asset_json, row.window_hours,
    row.invoice, row.payment_hash, row.release_preimage, row.status, row.invoice_status,
    row.payer_status, row.advance_id, row.dispute_reason, row.error, row.expires_at,
    row.funded_at, row.released_at, row.created_at, row.updated_at,
  );
}

export function updateHold(db: Db, row: HoldRow): void {
  db.prepare(
    `UPDATE hold_invoices SET invoice = ?, status = ?, invoice_status = ?, payer_status = ?,
       advance_id = ?, dispute_reason = ?, error = ?, funded_at = ?, released_at = ?,
       updated_at = ? WHERE id = ?`,
  ).run(
    row.invoice, row.status, row.invoice_status, row.payer_status, row.advance_id,
    row.dispute_reason, row.error, row.funded_at, row.released_at, row.updated_at, row.id,
  );
}

export function getHold(db: Db, id: string): HoldRow | undefined {
  return db.prepare("SELECT * FROM hold_invoices WHERE id = ?").get(id) as HoldRow | undefined;
}

export function latestHold(db: Db, relationshipId: string): HoldRow | undefined {
  return db
    .prepare("SELECT * FROM hold_invoices WHERE relationship_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(relationshipId) as HoldRow | undefined;
}

export function listOpenHolds(db: Db): HoldRow[] {
  return db
    .prepare("SELECT * FROM hold_invoices WHERE status IN ('funding','held','releasing','dispute','cancelling') ORDER BY created_at, id")
    .all() as unknown as HoldRow[];
}

export function settledLargeSettlementForObligation(
  db: Db,
  obligationId: string,
): LargeSettlementRow | undefined {
  return db
    .prepare(
      `SELECT l.* FROM large_settlements l
       JOIN large_settlement_items i ON i.settlement_id = l.id
       WHERE i.obligation_id = ? AND l.status = 'settled'
       ORDER BY l.created_at DESC, l.id DESC LIMIT 1`,
    )
    .get(obligationId) as LargeSettlementRow | undefined;
}

export function insertRefundAttempt(db: Db, attempt: RefundAttemptRow): void {
  db.prepare(
    `INSERT INTO refund_attempts (id, sale_id, invoice, payment_hash, status, fee_base_units, error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(attempt.id, attempt.sale_id, attempt.invoice, attempt.payment_hash, attempt.status, attempt.fee_base_units, attempt.error, attempt.created_at, attempt.updated_at);
}

export function updateRefundAttempt(db: Db, attempt: RefundAttemptRow): void {
  db.prepare(
    "UPDATE refund_attempts SET payment_hash = ?, status = ?, fee_base_units = ?, error = ?, updated_at = ? WHERE id = ?",
  ).run(attempt.payment_hash, attempt.status, attempt.fee_base_units, attempt.error, attempt.updated_at, attempt.id);
}

export function listRefundAttempts(db: Db, saleId: string): RefundAttemptRow[] {
  return db
    .prepare("SELECT * FROM refund_attempts WHERE sale_id = ? ORDER BY created_at, id")
    .all(saleId) as unknown as RefundAttemptRow[];
}

export function listInflightRefundAttempts(db: Db): RefundAttemptRow[] {
  return db
    .prepare("SELECT * FROM refund_attempts WHERE status = 'inflight' ORDER BY created_at, id")
    .all() as unknown as RefundAttemptRow[];
}

export function getSettlementAttempt(db: Db, id: string): SettlementAttemptRow | undefined {
  return db.prepare("SELECT * FROM settlement_attempts WHERE id = ?").get(id) as SettlementAttemptRow | undefined;
}

export function getPaymentAttempt(db: Db, id: string): PaymentAttemptRow | undefined {
  return db.prepare("SELECT * FROM payment_attempts WHERE id = ?").get(id) as PaymentAttemptRow | undefined;
}

export function getSettlementAttemptByHash(db: Db, paymentHash: string): SettlementAttemptRow | undefined {
  return db.prepare("SELECT * FROM settlement_attempts WHERE payment_hash = ?").get(paymentHash) as SettlementAttemptRow | undefined;
}

export function getRefundAttemptByHash(db: Db, paymentHash: string): RefundAttemptRow | undefined {
  return db.prepare("SELECT * FROM refund_attempts WHERE payment_hash = ?").get(paymentHash) as RefundAttemptRow | undefined;
}

export function getPaymentAttemptByHash(db: Db, paymentHash: string): PaymentAttemptRow | undefined {
  return db.prepare("SELECT * FROM payment_attempts WHERE payment_hash = ?").get(paymentHash) as PaymentAttemptRow | undefined;
}

export function getApiKeyByHash(db: Db, keyHash: string): ApiKeyRow | undefined {
  return db.prepare("SELECT * FROM api_keys WHERE key_hash = ?").get(keyHash) as ApiKeyRow | undefined;
}

export function getApiKey(db: Db, id: string): ApiKeyRow | undefined {
  return db.prepare("SELECT * FROM api_keys WHERE id = ?").get(id) as ApiKeyRow | undefined;
}

export function getLspTenant(db: Db, merchantId: string): LspTenantRow | undefined {
  return db.prepare("SELECT * FROM lsp_tenants WHERE merchant_id = ?").get(merchantId) as LspTenantRow | undefined;
}

export function getLspTenantByPubkey(db: Db, rootSignerPubkey: string): LspTenantRow | undefined {
  return db.prepare("SELECT * FROM lsp_tenants WHERE root_signer_pubkey = ?").get(rootSignerPubkey) as
    | LspTenantRow
    | undefined;
}

export function getLspTenantByTenantId(db: Db, tenantId: string): LspTenantRow | undefined {
  return db.prepare("SELECT * FROM lsp_tenants WHERE tenant_id = ?").get(tenantId) as LspTenantRow | undefined;
}

export function insertLspTenantReservation(db: Db, merchantId: string, rootSignerPubkey: string, now: string): void {
  db.prepare(
    "INSERT INTO lsp_tenants (merchant_id, tenant_id, root_signer_pubkey, created_at, updated_at) VALUES (?, NULL, ?, ?, ?)",
  ).run(merchantId, rootSignerPubkey, now, now);
}

export function completeLspTenant(db: Db, merchantId: string, tenantId: string, invoicePubkey: string, updatedAt: string): void {
  db.prepare("UPDATE lsp_tenants SET tenant_id = ?, invoice_pubkey = ?, updated_at = ? WHERE merchant_id = ?").run(
    tenantId,
    invoicePubkey,
    updatedAt,
    merchantId,
  );
}

export function setLspTenantInvoicePubkey(db: Db, merchantId: string, invoicePubkey: string, updatedAt: string): void {
  db.prepare("UPDATE lsp_tenants SET invoice_pubkey = ?, updated_at = ? WHERE merchant_id = ?").run(
    invoicePubkey,
    updatedAt,
    merchantId,
  );
}

export function deleteLspTenantReservation(db: Db, merchantId: string): void {
  db.prepare("DELETE FROM lsp_tenants WHERE merchant_id = ? AND tenant_id IS NULL").run(merchantId);
}

export function touchLspTenant(db: Db, merchantId: string, updatedAt: string): void {
  db.prepare("UPDATE lsp_tenants SET updated_at = ? WHERE merchant_id = ?").run(updatedAt, merchantId);
}

// One row per API-key call: method, path, and outcome status only.
// Headers and bodies never enter this log, so a secret presented in
// a header can never be read back from it.
export function insertApiCallLog(db: Db, entry: ApiCallLogRow): void {
  db.prepare(
    "INSERT INTO api_call_log (id, api_key_id, merchant_id, method, path, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(entry.id, entry.api_key_id, entry.merchant_id, entry.method, entry.path, entry.status, entry.created_at);
}

export function getWebhookSubscription(db: Db, id: string): WebhookSubscriptionRow | undefined {
  return db.prepare("SELECT * FROM webhook_subscriptions WHERE id = ?").get(id) as WebhookSubscriptionRow | undefined;
}

// Deliveries due for an attempt, oldest first. The row identifier
// breaks ties by insertion order, so events created in the same
// millisecond still leave in the order they were recorded.
export function listDueWebhookDeliveries(db: Db, now: string, maxAttempts: number, limit: number): WebhookDeliveryRow[] {
  return db
    .prepare(
      "SELECT * FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= ? AND attempts < ? ORDER BY created_at, rowid LIMIT ?",
    )
    .all(now, maxAttempts, limit) as unknown as WebhookDeliveryRow[];
}

export function updateWebhookDelivery(db: Db, delivery: WebhookDeliveryRow): void {
  db.prepare(
    `UPDATE webhook_deliveries SET status = ?, attempts = ?, next_attempt_at = ?, last_status = ?, last_error = ?,
       delivered_at = ? WHERE id = ?`,
  ).run(
    delivery.status,
    delivery.attempts,
    delivery.next_attempt_at,
    delivery.last_status,
    delivery.last_error,
    delivery.delivered_at,
    delivery.id,
  );
}

export function getPayLinkBySale(db: Db, saleId: string): PayLinkRow | undefined {
  return db.prepare("SELECT * FROM pay_links WHERE sale_id = ?").get(saleId) as PayLinkRow | undefined;
}

export function getPayLinkByTokenHash(db: Db, tokenHash: string): PayLinkRow | undefined {
  return db.prepare("SELECT * FROM pay_links WHERE token_hash = ?").get(tokenHash) as PayLinkRow | undefined;
}

export function getPayLinkFeeCoverByLink(db: Db, payLinkId: string): PayLinkFeeCoverRow | undefined {
  return db
    .prepare("SELECT * FROM pay_link_fee_covers WHERE pay_link_id = ?")
    .get(payLinkId) as PayLinkFeeCoverRow | undefined;
}

export function getPayLinkFeeCoverByReimbursementHash(
  db: Db,
  paymentHash: string,
): PayLinkFeeCoverRow | undefined {
  return db
    .prepare("SELECT * FROM pay_link_fee_covers WHERE reimbursement_payment_hash = ?")
    .get(paymentHash.toLowerCase()) as PayLinkFeeCoverRow | undefined;
}

export function getCustomerWallet(db: Db, id: string): CustomerWalletRow | undefined {
  return db.prepare("SELECT * FROM customer_wallets WHERE id = ?").get(id) as CustomerWalletRow | undefined;
}

export function getCustomerWalletByIdentityLock(
  db: Db,
  identityKey: string,
  lockHash: string,
): CustomerWalletRow | undefined {
  return db
    .prepare("SELECT * FROM customer_wallets WHERE identity_key = ? AND lock_hash = ?")
    .get(identityKey, lockHash) as CustomerWalletRow | undefined;
}

export function getCustomerLspTenant(db: Db, customerWalletId: string): CustomerLspTenantRow | undefined {
  return db
    .prepare("SELECT * FROM customer_lsp_tenants WHERE customer_wallet_id = ?")
    .get(customerWalletId) as CustomerLspTenantRow | undefined;
}

export function getCustomerLspTenantByPubkey(db: Db, rootSignerPubkey: string): CustomerLspTenantRow | undefined {
  return db
    .prepare("SELECT * FROM customer_lsp_tenants WHERE root_signer_pubkey = ?")
    .get(rootSignerPubkey) as CustomerLspTenantRow | undefined;
}

export function getCustomerLspTenantByTenantId(db: Db, tenantId: string): CustomerLspTenantRow | undefined {
  return db
    .prepare("SELECT * FROM customer_lsp_tenants WHERE tenant_id = ?")
    .get(tenantId) as CustomerLspTenantRow | undefined;
}
