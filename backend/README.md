# Rovlo backend

The Rovlo backend holds the supplier-credit records for small retailers and
their suppliers, and settles repayments over Fiber Network. Retailers record
stock advances, sales, and repayments against a shared record both sides can
read. A repayment counts as paid only after the receiving side confirms it on
Fiber, and an obligation that has not settled stays visible with its reason
until it does.

## Running locally

Requirements: Node.js 24 or newer, and Fiber nodes reachable over JSON-RPC.

The backend builds against the shared contract package, so build that
first, then the backend:

```sh
cd ../contract
npm install
npm run build
cd ../backend
cp .env.example .env
npm install
npm run build
npm start
```

The API listens on `PORT` (8787 by default). Node endpoints come from
`FIBER_MERCHANT_RPC`, `FIBER_SUPPLIER_RPC`, and `FIBER_HUB_RPC`. Records are
stored in a SQLite database at `ROVLO_DB_PATH` (`./data/rovlo.db` by
default). The directory is created on first start.

App-held receiving channels use the hosted LSP node. Set
`ROVLO_LSP_OPERATOR_TOKEN` to the node operator token and
`ROVLO_LSP_NODE_CONFIG` to the LSP node's configuration file; the node
addresses come from `ROVLO_LSP_RPC_URL` and `ROVLO_LSP_WS_URL`, and
script dependencies are resolved through `ROVLO_CKB_RPC_URL`. Without
the token and configuration path, the LSP endpoints answer that
app-held channels are not available on this server.

Web push notifications need one VAPID key pair for the deployment. Set
`ROVLO_VAPID_PUBLIC_KEY`, `ROVLO_VAPID_PRIVATE_KEY`, and
`ROVLO_VAPID_SUBJECT` (a `mailto:` or https address naming the sender).
The public key is served to signed-in merchants so a browser can
subscribe; the private key stays on the server. Without all three, push
reads as not configured and the rest of the service runs as before.

When the app is hosted on its own origin, set `ROVLO_CORS_ORIGINS`
to that exact origin so browsers may read API responses across
origins. The value is a comma-separated list of https origins with
no path; http is accepted for loopback addresses only, for local
development. Leave it empty when the app is served from the same
origin as this service, and no cross-origin headers are sent.

## How the ledger works

A supplier invites a retailer with proposed terms: the repayment cadence,
the supplier share of each sale, Funds to always keep, the grace
period, and the dispute window. The retailer accepts, and the relationship
becomes active. The supplier records stock advances, and the retailer
confirms each one. A confirmed advance stays in the confirmed pool while a
later dispute is reviewed, and a confirmed advance can be disputed only
inside the dispute window the terms set. When a sale is paid, the agreed
share becomes a supplier obligation, capped by the confirmed advance
balance that is still uncommitted. A sale at or under Funds to always
keep is protected in full and records a Waived obligation of amount 0
with the reason and Funds to always keep as it stood at that sale, so
every paid sale has a traceable record and the receipt states why
nothing is owed. Funds to always keep must be stated as a figure, 0
protects no sale, and it may not pass the intended advance on an invite
or the confirmed advance total on a terms proposal. An invite already
waiting keeps its stated terms. Either side may propose new terms: the
proposing side counts as confirmed, the other side confirms or
declines, and a proposal left unanswered for 7 days expires. While a
proposal waits, sales use the current terms. Both sides confirming
applies the new terms to new sales only; a decline, an expiry, or a
newer proposal replacing the waiting one leaves the current terms
standing, and both sides read the same outcome on the relationship
record. A proposal made before expiry existed carries no expiry and
stays answerable. Either side
can dispute an obligation. An adjustment changes an obligation amount by
agreement: one side proposes the corrected amount, and the change applies
only when the other side confirms. The original obligation becomes
Adjusted, a remainder obligation carries the agreed amount, and an agreed
amount of 0 leaves a Waived remainder.

Every state change appends an audit event. Balances are recomputed from the
stored records on each read, and the same figures rebuild from the audit
events alone.

Advance amounts are never edited after recording. A wrong advance is
disputed with a stated reason, and the correction is a fresh advance
the retailer confirms; the disputed record stays readable with its
reason. Two-sided amount changes exist for obligations, through the
adjustment proposal flow, not for advances.

## Roles

A merchant holds one of two roles inside each relationship: supplier
or retailer. The role comes from the relationship record, never from
the request, and the service enforces it on every call. The supplier
invites and records advances. The retailer accepts, confirms and
disputes advances, creates sales, and records payments, refunds, and
cancellations. Either party reads the shared records, proposes and
confirms terms and adjustments, disputes obligations, retries
settlements, and pauses, resumes, or closes the relationship. A call in the
wrong role answers 403 with the required role named in the error
details, and the refusal lands on the relationship audit trail as
`merchant.role_rejected`. Account records (profile, tills, API keys,
webhook subscriptions, the LSP tenant) belong to the signed-in
merchant as owner; another merchant's account records answer 403 for
the profile and tills and 404 for keys and subscriptions. Sign-in
and the merchant profile carry the merchant's current role
assignments, one per relationship, so the app labels screens from
the same record the service enforces. An API key acts as its owner on
the endpoints its scopes allow, and the same role rules bind
those calls; session-only endpoints refuse keys outright, so a
key can never perform a session-only action. A merchant who is
not a party to a relationship is answered 404 on its records,
the same as a record that does not exist, and writes nothing to
that relationship's audit trail. The contract endpoint list
names the role every endpoint requires.

Amounts are integer base units throughout. Funds to always keep is a
threshold, not a floor: a sale at or under it creates no share, and a
sale over it splits on the whole sale amount. The supplier share is
floor(saleAmount * supplierShareBps / 10000) in integer arithmetic,
rounded down to the nearest 0.001 of the asset (100000 base units at 8
decimals), and the remainder stays with the retailer. The advance cap
applies last, so the share never passes the confirmed advance balance
still uncommitted. The contract carries this one calculation as
`computeSupplierShare`, and every preview must match it. On per-sale
terms a confirmed share settles and the debt falls; on end of day,
weekly, and invoice rhythms, and for a cash share, the share reads Due
and the debt is unchanged until settlement. A cash receipt carries no
payment reference. All timestamps are UTC. Due times
follow the cadence: per_sale at the sale time, end_of_day at the next
UTC midnight, weekly at the next Monday 00:00 UTC, invoice_due_date at
the earliest confirmed advance due date. The grace period extends the
due time by 24-hour periods, and an obligation counts as overdue only
after that point. An adjustment proposal expires 7 days after creation;
an expired proposal cannot be confirmed and no longer blocks a new one.

## Settlement

A background reconciler turns node reads into ledger transitions. A
Fiber sale becomes Paid only when the merchant invoice reads Paid on
the merchant node. The obligation then settles over Fiber: the
service creates an invoice on the supplier node and pays it from the
merchant node with a fee limit, storing the payment hash before the
outcome is known. The obligation becomes Settled only when the
supplier invoice reads Paid, and the settlement proof binds that
observation to the payment hash, amount, asset, chain, and receiving
side. Settlement works in native CKB and in UDT assets named by
their type script. Rovlo Dollar (RVD) settles through the same
path: the sale invoice and the supplier invoice both carry the RVD
type script, and the proof records asset code RVD. RVD is a CKB
testnet unit of account issued for Rovlo; it carries no redemption,
reserve, or mainnet value claim.

Failures stay visible. An unreachable supplier, a missing route, or
a fee rejection leaves the obligation Pending with a plain reason
and a full attempt history. Retries reconcile first: an attempt
already in flight is never duplicated, and a landed payment settles
instead of paying twice. The payment hash is stored before the
payment is submitted, so a crash after the node accepts a payment
still reconciles from node reads. Automatic attempts back off
between tries and stop after 5, leaving the obligation Pending for
a manual retry. A manual retry reconciles first and submits at
most one new attempt; it never resets the attempt history and
never duplicates an attempt already in flight. Open work reloads
from the database on every pass, so a restart resumes settlement
without special recovery steps.

Sale invoices expire. An unpaid sale whose window closes reads
Expired and carries no obligation. Expiry rests on the node's own
Expired or Cancelled read, and a Paid read always wins. A fresh
invoice returns the same sale to AwaitingPayment, and only the
current invoice can settle the sale. An invoice issued for a
sale that could not take it, a cancelled sale's invoice, and a
superseded invoice are cancelled on the node: the attempt row
is stored first, cancellation is attempted at once, and the
reconciler keeps cancelling from that record until the node
reads the invoice cancelled or expired. A payment that lands
on such an invoice before cancellation is recorded as
`sale.orphan_payment_received` and never settles the sale.
After a relationship closes, that cancellation bookkeeping
still converges the attempt record, and nothing else about
the closed relationship changes. A
refund pays the customer
through a new Fiber payment with its own hash. The refund invoice
is read and checked against the sale amount and asset before any
funds move, and the refund record with its payment hash is stored
before submission. The original receipt stands. When
the obligation has not settled yet, the refund proposes an
adjustment to 0 through the two-sided agreement flow. When it has
settled, the settlement stands and the audit trail records that the
refund came after settlement.

## Reversal

A settled obligation can be reversed after a settlement failure. Reversal
restores capacity: the reversed obligation leaves the settled and total
figures, so the amount stops counting against the confirmed advance
balance. Returning the obligation to Due re-queues it for settlement at
the same amount. Reversal creates no replacement row. The original
obligation carries the reversal reason and continues as the same record.

## Endpoints

Public routes need no session. Every other route takes a bearer token from
`POST /auth/session`. The routes marked for business software also accept a
scoped API key, as the API access section below explains.

- `GET /health` reports each configured Fiber node live: name, public key,
  peer count, and channel states with balances. The body carries an overall
  ok flag, a degraded flag, and per-node detail. It answers 200 only when
  every node is reachable; a degraded mesh answers 503 with the same
  per-node detail in the body, so monitors that read status codes alone
  still see the failure.
- `POST /merchants` creates a merchant account.
- `POST /auth/session` signs in and returns a session token, the
  merchant, and the merchant's relationship roles.
- `GET /merchants/:id` returns the signed-in merchant profile, tills,
  and relationship roles.
- `POST /merchants/:id/tills` creates a till with a public till ID.
- `GET /tills/:tillId` returns the public till view for customers.
- `POST /relationships` invites a retailer with proposed terms.
  The caller needs a supplier account, and the invited account
  must not be registered as a supplier. An account that never
  chose a side may still be invited.
- `POST /supplier/invites` creates an invite code carrying the
  supplier terms, the agreed stock terms, and the intended
  first advance. The code reads `ROVLO-XXXX-XXXX`, is shown
  once, and only its hash is stored. `GET /supplier/invites`
  lists the supplier account's invites newest first, and
  `POST /supplier/invites/:id/revoke` cancels a waiting invite.
- `POST /shop/invites/preview` lets a shop account read an
  invite and its supplier by code without using it up.
  `POST /shop/invites/accept` agrees the stock terms and starts
  the relationship active with both sides confirmed, creating
  no advance and no debt. `POST /shop/invites/decline` closes
  the invite as declined. An unknown code answers 404, and a
  closed invite answers 409 with its state named.
- `GET /relationships` lists the caller's relationships, paginated by
  cursor, with optional `role` and `status` filters.
- `POST /relationships/:id/accept` accepts the invitation.
- `GET /relationships/:id` returns the relationship and its balances,
  with the waiting terms proposal, the most recent proposal in any
  state, and the full proposal history in order, each proposal
  carrying the terms in force when it was made, so both sides read
  the same outcome after either side reloads.
- `POST /relationships/:id/terms` proposes amended terms. The
  proposal waits 7 days, and a newer proposal replaces a waiting one.
- `POST /relationships/:id/terms/:proposalId/confirm` confirms amended
  terms. The new terms apply to new sales once both sides confirm.
- `POST /relationships/:id/terms/:proposalId/decline` declines amended
  terms. The current terms stand, and a fresh proposal can be made at
  any time.
- `POST /relationships/:id/pause` and `POST /relationships/:id/resume`
  pause and resume new advances.
- `POST /relationships/:id/close` closes a relationship for good.
  Either party may close, and closing refuses with the open counts
  while an obligation is unsettled, an advance is unconfirmed or
  disputed, or a sale is open. Closing supersedes a waiting
  terms proposal. A closed
  relationship takes no further writes; its records stay readable.
  A duplicate app-held recording for the recorded hash still
  answers with the recorded state.
- `POST /advances` records a stock advance.
- `POST /advances/:id/confirm` confirms stock arrived.
- `POST /advances/:id/dispute` disputes an advance with a stated
  reason. The record keeps the latest reason for both parties.
- `GET /advances` lists advances by relationship, paginated by cursor.
- `GET /sales` lists a relationship's sales, newest first, with an
  optional status filter. List items carry no invoice string.
- `POST /sales` creates a sale. A Fiber sale carries a live invoice and a
  QR payload from the merchant node.
- `GET /sales/:id` returns the sale with its payment attempts.
- `POST /sales/:id/cancel` cancels an unpaid sale.
- `POST /sales/:id/invoice` issues a fresh Fiber invoice for a sale
  whose payment window closed.
- `POST /sales/:id/refund` refunds a paid Fiber sale to a
  customer-provided invoice. The sale reads Refunded once the refund
  payment succeeds.
- `POST /sales/:id/app-held-payment` records a payment received on the
  retailer's app-held channel. The service verifies the payment on the
  LSP node before the sale reads Paid, as the app-held section below
  describes.
- `POST /sales/:id/cash-payment` records a cash payment and creates the
  supplier obligation for the sale. The share reads Due until it is
  paid, and the cash receipt carries no payment reference.
- `GET /payments/:paymentHash` returns one payment from stored records
  and live node reads, reconciled on both sides.
- `GET /obligations` lists obligations by relationship and state,
  paginated by cursor.
- `GET /obligations/:id` returns one obligation with its settlement
  attempts, audit history, and the adjustment proposal currently
  pending on it, when one is waiting.
- `POST /obligations/:id/retry` retries a waiting settlement leg.
  Reconciliation runs first, so a payment that already landed settles
  instead of paying twice.
- `POST /obligations/:id/dispute` disputes an obligation with a reason.
- `POST /obligations/:id/adjust` proposes an adjustment to a corrected
  amount. The proposal confirms the proposing side and changes nothing
  until the other side confirms.
- `POST /obligations/:id/adjust/:proposalId/confirm` confirms an
  adjustment proposal. Once both sides confirm, the original obligation
  becomes Adjusted and the remainder continues as its own obligation.
- `GET /receipts/:saleId` returns the receipt for a paid sale.
- `GET /receipts` lists a relationship's receipts, newest first.
- `GET /config` returns the public configuration: the network name
  and the chain explorer base URL. No credential needed.
- `GET /audit-events` lists audit events by relationship or sale,
  paginated by cursor.
- `POST /api-keys` creates an API key and returns its secret once.
- `GET /api-keys` lists the signed-in merchant's keys, paginated by
  cursor. Secrets and hashes never appear.
- `DELETE /api-keys/:id` revokes a key. Revoking twice returns the same
  record.
- `POST /webhooks` creates a webhook subscription and returns its
  signing secret once.
- `GET /webhooks` lists the signed-in merchant's subscriptions,
  paginated by cursor.
- `DELETE /webhooks/:id` disables a subscription. Disabling twice
  returns the same record.
- `GET /lsp/config` returns the LSP network configuration for
  app-held channels, generated from the LSP node's own configuration
  and live node reads.
- `POST /lsp/registration` registers the signed-in merchant's tenant
  identity with the LSP node and returns a fresh access token. The
  token is shown once and never stored.
- `GET /push/config` reports whether web push is configured, with the
  public VAPID key a browser subscribes with.
- `GET /push/preferences` returns the signed-in merchant's notification
  preferences and subscribed device count. `PUT /push/preferences`
  updates any subset of the five kinds.
- `POST /push/subscriptions` subscribes this device, or refreshes its
  subscription. `DELETE /push/subscriptions` removes it by endpoint.
- `POST /push/test` sends a test notification to the merchant's
  subscribed devices and returns the sent and failed counts.
- `POST /sales` with `payLink: true` creates a sale carrying a
  customer pay link bound to one backend invoice for exactly
  3600 seconds, and `POST /sales/:id/pay-link` mints or rotates
  the link on a waiting backend-invoice sale. The token is
  shown once to the retailer; only its hash is stored. The
  retailer sale record reads the narrow link state, waiting,
  opened, paid, expired, or cancelled, and supplier reads carry
  no link state.
- `GET /pay/:token` is the customer view of one link: shop,
  till, amount, asset, state, expiry, and, while payable, the
  invoice and its hash. No supplier, split, debt, or
  relationship record appears. The first read marks the link
  opened. `POST /pay/:token/reserve` holds the link for one
  payer attempt for 120 seconds, `POST /pay/:token/release`
  frees that hold, and `POST /pay/:token/payment` reports the
  bound invoice payment sent. The link reads checking until
  the receiving side confirms the invoice Paid, then paid with
  the proof hash, even if the shop relationship later closes.
  Every answer carries no-store, and an unknown token answers
  the same plain not found as a missing record.
- `POST /pay/:token/fee-cover` carries the customer session
  bound at reserve or payment report. After the link reads
  paid, Rovlo reads the exact payer fee from the hosted
  payment record, capped at 1 RVD, and pays that exact fee
  back from the hub to one invoice on the same customer
  channel. Rovlo bears both routing fees. The shop sale,
  supplier share, debt, and shop keep stay based on the shop
  amount. One cover record stands per paid link, so a repeat
  call sends nothing again once covered. A missing or
  unverified fee record reads unavailable and no exact net
  claim stands until covered.
- `POST /customer/wallet/challenge` and
  `POST /customer/wallet/verify` prove a customer wallet by
  signature, JoyID, Rabby through its EVM signing shape, or a
  plain CKB wallet, bind the address to that identity, and
  return a 30-day customer session bound to the wallet lock.
  Only the session token hash is stored, and the session opens
  no merchant record.
- `POST /customer/claim` sends the signed claim, 100 trial RVD
  and 170 testnet CKB to the session wallet, once per wallet
  every 24 hours across the landing claim and this door.
  `GET /customer/claim` reads the claim state, the next claim
  time, and the channel tenant binding. A fresh claim can
  start a sale of at most 99.50248756 RVD, because the ready
  balance first carries the sale plus exact routing-fee
  headroom, 0.5 percent capped at 1 RVD, before Rovlo covers
  the verified fee back.
- `POST /customer/lsp/config`, `POST /customer/lsp/registration`,
  and `POST /customer/lsp/accept-channel` carry the customer
  session. Registration binds the tenant to the wallet lock.
  Acceptance takes the exact funded amount between 1 and 1000
  RVD, accepts only the waiting RVD opening for that tenant at
  that amount with no service contribution, and reuses a ready
  channel already holding the amount. A larger sale opens a
  second channel for the full amount needed.

A settled sale, a recorded advance, a relationship invitation or
acceptance, and a declined supplier invite queue a push delivery per subscribed device in the same
transaction as the record, and the push worker sends from that outbox on
its interval, so a push service can never delay a ledger write. A low or
critical receiving route queues its alert from the live liquidity read,
at most once per cooldown, and the weekly summary queues on Monday
morning in Lagos from the records alone. A subscription the push
service reports gone is removed and never tried again.

Write endpoints accept an `Idempotency-Key` header. Repeating a write with
the same key returns the first result. A repeat that arrives while the
first write is still running is refused as a conflict, and the caller
retries with the same key. The secret-bearing creates
(`POST /api-keys`, `POST /webhooks`, `POST /lsp/registration`,
`POST /supplier/invites`, the trial claim and registration, the
pay link mint, the customer session verify, and the customer
channel registration) refuse the header with a validation
error, because their responses carry a secret and are never
stored for replay. Pay link attempt calls and the customer
claim refuse it too, because their answers are a live state
and the attempt identifier or claim record is the repeat
guard. A sale created or reissued with a pay link stores its
replay answer with no link token. Sales and obligations carry a
version number, and a write may pass `expectedVersion` to guard against
stale reads. Errors carry a stable code, a plain message, details, and a
retryable flag.

## API access

Business software, such as a point-of-sale system or a bookkeeping tool,
works through API keys on the same records and rules as the app. A key
acts as the merchant who created it. Every party check still applies, so a
key reads and writes only its owner's relationships.

A key secret starts with `rvk_live_` and appears once, in the creation response.
The service stores only its hash. A key arrives as a bearer token or in
the `X-Api-Key` header:

```sh
curl -H "X-Api-Key: rvk_live_..." "https://api.example.com/obligations?relationshipId=rel_..."
```

Each key carries scopes, and each route open to keys requires one:

| Scope | Routes |
| --- | --- |
| `sales.create` | `POST /sales` |
| `advances.create` | `POST /advances` |
| `records.read` | `GET /advances`, `GET /sales`, `GET /sales/:id`, `GET /receipts`, `GET /receipts/:saleId`, `GET /audit-events` |
| `settlement.read` | `GET /payments/:paymentHash`, `GET /obligations`, `GET /obligations/:id` |

A key call outside its scopes answers 403 `forbidden` with the required
scopes in the error details, and the refusal is written to the audit
trail as `api_key.scope_rejected`. Routes outside the table take a
session only, so a key can never manage keys, subscriptions, terms, or
relationships. The public routes (`GET /health`, `GET /config`,
`GET /tills/:tillId`, and the sign-up and sign-in routes) take no
credential at all. Revoking a key takes effect for every later request. A
revoked key and an unknown key answer the same 401. Key calls use the
same idempotency store as session calls, scoped to the key.

Rate limits count calls per minute. An API key allows 120 calls per
minute. A session allows 300 calls per minute for its merchant, and a
public caller the same 300. Calls
with no valid credential count against the caller's address. Passing a
limit answers 429 `rate_limited` with a `Retry-After` header. Pay link
calls count per caller address and link, 120 per minute in total
across read, fee-cover, reserve, report, and write classes, with a
cap inside that total for each class so read polls cannot spend the
fee-cover allowance. Signed customer calls count 300 per minute in
total for the wallet with a cap per class, and unsigned customer
calls count 60 per minute per caller address. Signed customer claim
calls count per caller address, 10 per minute; customer wallet proof
calls count 30 per caller address. Limits live
in memory and reset on restart. The settings are
`ROVLO_API_KEY_RATE_LIMIT_PER_MINUTE`, `ROVLO_RATE_LIMIT_PER_MINUTE`,
`ROVLO_PAY_LINK_RATE_LIMIT_PER_MINUTE`,
`ROVLO_CUSTOMER_CLAIM_RATE_LIMIT_PER_MINUTE`, and
`ROVLO_CUSTOMER_PROOF_RATE_LIMIT_PER_MINUTE`.

Supplier settlement payments carry a fee cap scaled to the amount:
0.5 percent of the share, at least 0.01 RVD, against a route fee near
0.1 percent. `ROVLO_SETTLEMENT_MAX_FEE` is unset for that scaled cap.
Setting it names an absolute ceiling in base units that can only lower
the scaled cap, so a small set value starves large shares.

Webhooks report record changes to a receiver the merchant controls.
Subscriptions take an HTTPS address and a list of events: `sale.paid`,
`obligation.settled`, `obligation.pending`, `sale.refunded`,
`advance.confirmed`, and `obligation.disputed`. Plain HTTP is accepted
only for `localhost` and `127.0.0.1`, and loopback receivers deliver only
when the deployment turns on `ROVLO_WEBHOOK_ALLOW_LOOPBACK`. An address
that resolves to a private or reserved network is refused at creation
and again before every delivery.

Each delivery posts one JSON body and carries three headers:
`Rovlo-Signature`, `Rovlo-Event`, and `Rovlo-Delivery`. The signature
header reads `t=<unix seconds>,v1=<hex>`. The signature is HMAC-SHA256
over `<unix seconds>.<body>`, keyed by the SHA-256 digest of the
subscription secret. The secret appears once, in the creation response.
Receivers verify with the contract package:

```ts
import { verifyWebhookSignature } from "rovlo-contract";

const ok = verifyWebhookSignature(secret, rawBody, request.headers["rovlo-signature"]);
```

A delivery from a live test run, for a sale of 500000000 base units
whose supplier leg settled 300000000 at a 60 percent share:

```json
{
  "id": "whd_66d22e76dc683808",
  "event": "obligation.settled",
  "createdAt": "2026-12-07T06:35:50.161Z",
  "data": {
    "relationshipId": "rel_d4e2c33394631109",
    "auditEventId": "evt_773f5d2dbd9f8506",
    "saleId": "sale_604682409cafdc5d",
    "state": "Settled",
    "obligationId": "obl_a7788b8af5acac62",
    "paymentHash": "0x00db64207560a6f5aa84f8d23aae9106ba4c074f13d80b5d64c390938fb80296",
    "amountBaseUnits": "300000000"
  }
}
```

Deliveries are at-least-once. A delivery keeps its identifier and its
exact body across retries, so a receiver drops repeats by the delivery
identifier. A receiver answering 2xx accepts the delivery. Any other
answer, or no answer inside five seconds, retries after 30 seconds,
doubling each time up to a 30 minute cap, for 5 attempts in total. The
attempt that reaches the limit closes the delivery as failed with the
last error recorded. Disabling a
subscription stops new deliveries and closes pending ones.

## App-held receiving channels

A retailer can receive sale payments into a Fiber channel held by the
retailer's own app, opened through the hosted LSP node. The backend
registers the retailer's tenant identity with the node and serves the
network values the app builds channel transactions from. The operator
token that authorizes registration stays on the server. It appears in
no response, log, audit event, or stored record.

`GET /lsp/config` generates its answer on every call: lock scripts and
cell dependency counts come from the LSP node's configuration file,
parsed as YAML and validated value by value; type_id dependencies are
resolved to concrete out points through the chain and re-resolved on
an interval so a script upgrade is picked up; and the asset list,
funding terms, and node public key come from a live node read. The
whitelist in the file is checked against the whitelist the running
node reports, and the node's chain identity is checked against the
chain the backend resolves scripts against. A mismatch means the
file was edited ahead of a node restart, or the node runs on a
different chain, and the endpoint answers unavailable instead of
serving values the node would reject. The configuration file is
the node's own file: restart the node after editing it, and the
checks above refuse the gap in between. Each UDT asset carries its own
commitment cell dep count, computed as the commitment lock
dependency count plus the asset's dependency count from the node
whitelist. For Rovlo Dollar the count is 3; a native CKB channel
carries 2. The epoch duration and minimum shutdown fee are chain
parameters the node does not report; they default to the CKB chain
values and can be overridden with `ROVLO_LSP_EPOCH_DURATION_MS` and
`ROVLO_LSP_MIN_SHUTDOWN_FEE_BASE_UNITS`.

`POST /lsp/registration` takes the signed request the app produces
from its tenant root key. The binding runs both ways: one merchant
holds one tenant identity, and one tenant identity binds to one
merchant. The first registration binds the tenant to the merchant; a
repeat with the same identity returns the same tenant with a fresh
access token; a different identity for the same merchant, or an
identity already bound to another merchant, is refused with a
conflict before the node is called. The conflict details name the
direction: `merchant_tenant_mismatch` or `tenant_already_bound`.
Before the node call, the backend records a reservation holding
the merchant and identity pair. The reservation keeps the identity
claimed while registration is in flight and across a crash, so the
window between the node's answer and the binding write cannot be
used by another merchant. A definitive node refusal releases the
reservation; an unavailable node keeps it, and the merchant
completes registration by repeating it with the same identity.
Registration for one merchant runs one call at a time, and the
tenant table enforces the same uniqueness, so concurrent calls
settle into one binding. The reservation row is written before
the node call, so the binding stays safe even if a second
backend process shares the database: the second reservation
insert meets the uniqueness constraint and is refused before
any node call. Run one backend process per database; the store
is SQLite with a single writer. If the node answers for a different
identity than the one presented, the token it minted is withheld.
Node refusals carry a reason: `registration_refused`,
`stale_signed_at`, or `duplicate_request` (the node consumes each
request identifier once, so every attempt re-signs). Registration,
token issue, conflicts, and node refusals write audit events
carrying the tenant identifier or refusal reason only. The access
token exists only in the response, which carries a no-store cache
directive; the response is excluded from idempotency storage, so
it can never be replayed or read back. Registration is safe to
repeat with the same identity: the node returns the same tenant,
so a lost response is recovered by registering again. Both
endpoints need a session. API keys are refused.

A sale paid into an app-held channel follows the same rule as every
Rovlo sale: Paid means recipient-side confirmation on the retailer's
channel. The backend settlement path stays live for suppliers and as
the fallback when the LSP path is unavailable.

Recording closes the loop between the channel and the record. The
retailer app creates the sale, asks its tenant client for an invoice
on the retailer's channel, and shows that invoice to the customer.
Once the tenant client reports the payment received, the app calls
`POST /sales/:id/app-held-payment` with the invoice. The app's
report alone never marks the sale Paid. The service parses the
invoice on the LSP node and binds every value to the sale: the
amount and asset must match the sale exactly, the payee must be the
bound tenant's invoice public key, the payment hash must not be
recorded on any other record, and the node's delivery record for
the hash must show the payment delivered to the bound tenant's
channel, on a channel whose funding asset matches the sale. Only
then does the sale read Paid, with `receiving` set to `app-held`,
the tenant invoice superseding the backend invoice on the record,
and the cadence path creating the obligation for settlement exactly
as a backend-received payment does. A payment that landed while
the backend invoice window closed restores the sale from Expired
first, the same boundary rule the reconciler applies. Refusals
carry a machine-readable reason (`amount_mismatch`,
`payment_not_delivered`, `payee_mismatch`, and the rest of the
contract list) and land on the audit trail as
`sale.app_held_payment_rejected` with the reason and, when one is
known, the payment hash, never the invoice string. A payment still landing answers
`payment_not_delivered` or `payment_pending` with `retryable: true`
in the details; the app records again when its tenant client
reports Paid, and on restart. Recording the same payment twice
returns the recorded sale and obligation and never creates a
second obligation. Exactly one payment settles a sale: a sale
already paid on the backend invoice refuses a tenant recording
with `sale_already_paid`.

The funds split stays honest about where money sits. The customer's
payment lands on the retailer's tenant channel and stays there; the
retailer keeps the full sale proceeds on that channel. The
obligation settlement to the supplier, and any later refund of the
sale, pay out of the backend merchant node's liquidity, exactly as
they do for a backend-received sale, because the backend cannot
spend from the retailer's channel. The shared record carries both
legs, so the retailer's channel balance and the backend's
settlement outflow reconcile against the same sale and obligation
rows.

## Tests

With the shared contract built as above:

```sh
npm test
```

The test run builds the backend, checks the cross-origin contract for a
hosted app origin, checks `/health` against the configured
nodes, and runs five suites against the live mesh. The ledger suite
walks the full record flow: merchants, a relationship, an advance, cash
sales, obligations, amendments, disputes, receipts, and a live Fiber
invoice, and checks role refusals, the relationships list, and pending
proposal visibility. The settlement suite pays real invoices from the hub node and
checks reconciliation, retries, expiry, and refunds against channel
balances. The API suite drives a point-of-sale flow with scoped keys and
checks webhook signatures, retries, rate limits, revocation, the key
and subscription lists, subscription disabling, and the contract
signature verifier against live deliveries. The
LSP suite registers real tenants through the backend with signed SDK
requests and checks the binding rules, refusals, generated network
configuration, and token handling against the stored records. It needs
the LSP node up with `ROVLO_LSP_OPERATOR_TOKEN` and
`ROVLO_LSP_NODE_CONFIG` set. The app-held suite receives a real sale
payment on a prepared tenant channel, records it, and checks the
obligation, the settlement, and the exact balance changes, then
exercises the recording refusals for amount, asset, hash, payee,
tenant binding, role, hash reuse, and an already-paid sale, plus
expired-sale recovery and recording while a delivery is still
landing. It needs the same two values plus
`ROVLO_APP_HELD_STORAGE_DIR` naming a directory with a prepared tenant
storage file whose tenant holds a ready RVD channel. The suites pass only when every figure
matches the ledger rules and the channel balances agree. The customer
pay link suite runs in process against fake nodes and a fake claim
sender: link creation and rotation, the customer-safe view, payer
leases, checking and paid reads, expiry and cancel races, the signed
claim window, and exact-amount channel acceptance with ready reuse.
