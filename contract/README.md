# Rovlo interface contract

This package is the shared agreement between the Rovlo backend and every client that talks to it: the mobile app, the web checkout, and integrations. It defines the status words people see, the shapes of the records, the endpoints, and the tests both sides run to prove they agree.

## What is inside

- `src/status.ts`: every status word with the plain text shown to people, plus error codes, webhook event names, API key scopes, merchant roles, app-held payment refusal reasons, webhook header names, and the customer pay link figures: the 60-minute window, the payer lease, the up-to-1-RVD Rovlo-covered fee cap, and the 99.50248756 RVD sale a fresh 100 RVD claim can start, the sale plus exact routing-fee headroom of 0.5 percent capped at 1 RVD.
- `src/types.ts`: the record shapes: asset, money, QR payload, receipt, relationship, advance, sale with its narrow pay link state, the customer pay link view, the customer wallet session and claim state, obligation, audit event, and health.
- `src/endpoints.ts`: the endpoint list with methods, paths, and the role each endpoint requires. The surface carries 104 endpoints.
- `src/validate.ts`: runtime checks for QR payloads, receipts, amounts, error shapes, API key scopes, webhook subscriptions, app-held payment requests, terms proposals, and the webhook signature verifier receivers use. It also carries `computeSupplierShare`, the one supplier share calculation every preview must match.
- `test/contract.test.mjs`: the contract test suite.

## Rules every client follows

- Amounts are base-unit integer strings with an asset object. No floating point.
- A payment counts as paid only after recipient-side confirmation.
- Payment state and obligation state are separate, and both are shown.
- Write requests carry an `Idempotency-Key` header; repeats return the first result. Secret-bearing creates and live-state customer calls carry no idempotent mark and refuse the header, so a secret or a stale state is never replayed.
- The customer pay link view carries the shop, till, amount, and state only. A view naming a supplier, split, debt, or relationship field is invalid.

## Running the tests

```bash
npm install
npm run build
npm test
```

The live health test runs against a backend at `ROVLO_BACKEND_URL` (default `http://127.0.0.1:8787`) and skips with a clear message when no backend is reachable.

## Settlement semantics

A sale is Paid only on recipient-side confirmation: the recipient
invoice read as Paid on the merchant node, or, for a payment
received on the retailer's app-held channel, the LSP node's
delivery record showing the payment delivered to the retailer's
tenant channel. A payer-side payment Success on its own never marks a
sale Paid, and a failed supplier repayment leg never unpays a sale.
The supplier leg is its own obligation: it settles in full or stays
Pending with a recorded reason and a retry path. A partial supplier
payment is recorded as an adjustment: the obligation moves to Adjusted
with an audit event carrying the amounts, and the remainder returns to
Due. Adjusted and Reversed are states, and every entry into them
records its reason and amount effect in the audit trail. Due means the
obligation exists and settlement has not started or is scheduled.
Pending means settlement was attempted or is in flight and has not
landed. Reversed means a settlement that had landed was undone by a
later settlement failure, with the reason recorded; the obligation
then returns to Due. Waived is the terminal state for an obligation
of amount 0, such as a sale protected in full by Funds to always keep or an
adjustment agreed down to nothing: the record stands, and nothing is
owed. Settled obligations are immutable. A settled amount is never
adjusted in place; corrections after settlement run through dispute
and reversal, which restore the amount as owed again. An adjustment
changes an amount by agreement: one party proposes the new amount
with a reason, and the change applies only when the other party
confirms. Neither side can reduce or erase an obligation alone.

A settlement proof records the backend's own observation: the
recipient invoice read as Paid on the recipient node, bound to the
payment hash, amount, asset, chain, and receiving side. Fiber
settlement happens inside channels, so the proof carries the time the
Paid state was observed, not a block reference.

A sale invoice carries an expiry. When the window closes unpaid, the
sale reads Expired and no obligation exists for it. Expiry rests on
the node's own Expired or Cancelled read, never on a local clock
alone, and a Paid read always wins over expiry. The retailer can
issue a fresh invoice for the same sale, which returns it to
AwaitingPayment with a new payment attempt. Only the current
invoice can settle the sale: reissue replaces the invoice, the
superseded invoice is expired at the node, and earlier attempts
stay attached as history keyed by payment hash. An invoice the
node issued for a sale that could not take it, a cancelled
sale's invoice, and a superseded invoice are cancelled on the
node so they stop being payable; the attempt record carries
the outcome, and a payment that lands on such an invoice
before cancellation is recorded as
`sale.orphan_payment_received` without settling the sale. An expired sale can
never move straight to Paid: payment must land on a live invoice
first. If a payment lands at the expiry boundary and the invoice
reads Paid after the sale expired, the sale returns to
AwaitingPayment and then takes the payment, so no landed payment is
ever stranded. A Paid sale always carries its paid time and a Paid
latest attempt; an unpaid sale never carries a paid time. A refund pays the customer back through a new Fiber payment
with its own hash. The original receipt stands, and the obligation
adjusts through the same two-sided proposal flow as any other
correction.

Writes are idempotent. Every write endpoint accepts an
Idempotency-Key header, and a repeated write with the same key
returns the first result without applying twice. Sales and
obligations carry a version number that increments on every change; a
write carrying a stale version is rejected as a conflict. Errors
state whether the caller may retry: a timeout is never a definitive
failure, and a retryable error is safe to repeat with the same
idempotency key.

List endpoints paginate by cursor with a limit between 1 and 100 and
return items with a next cursor. No endpoint returns an unbounded
list.

## Amounts, rounding, and times

All amounts are integer base units of the asset. CKB carries 8
decimals, so 1 CKB is 100000000 base units. No floating point value
ever carries money.

An asset names its code and decimals. A UDT asset also names its
type script, and a receipt, sale, obligation, or QR payload naming
a UDT without that script is invalid. Rovlo Dollar (RVD) is a UDT
with 8 decimals on CKB testnet, type script code hash
0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb,
hash type type, args
0x3317ed02a56e10fdd29bfb9bb687c9976e4eacbc59da9d4185420b8e3725370c00000000.
RVD is a testnet unit of account issued for Rovlo; it carries no
redemption, reserve, or mainnet value claim.

Funds to always keep is a threshold, not a floor. A sale at or
under it is protected in full and creates a Waived obligation of 0
carrying the reason and Funds to always keep as it stood at that
sale. A sale over it splits on the whole sale amount: the supplier
share is floor(saleAmount * supplierShareBps / 10000), computed in
integers and rounded down to the nearest 0.001 of the asset, which
is 100000 base units at 8 decimals. The remainder stays with the
retailer. The advance cap applies after the share: the obligation
amount is the share, capped at the confirmed advance pool minus
obligations already recorded, and never below 0. When no advance
balance is left the reason reads nothing owed. Funds to always
keep must be stated as a figure, 0 protects no sale, and it may
not pass the intended advance on an invite or the confirmed
advance total on a terms proposal. supplierShareBps ranges from 0
to 10000 inclusive. A share of 0 means no repayment is ever owed.
A share of 10000 means the full sale amount is owed up to the cap.
On per-sale terms a confirmed share reads Settled and the debt
falls. On end of day, weekly, and invoice rhythms, and for a cash
share, the share reads Due and the debt is unchanged until
settlement. A cash receipt carries no payment reference: its
payment hash is null and its fee is 0.

All timestamps are UTC in ISO 8601 form. An obligation due time
follows the agreed cadence: per_sale falls due at the sale time;
end_of_day at the next UTC midnight; weekly at the next Monday
00:00 UTC strictly after the sale; invoice_due_date at the earliest
confirmed advance due date, or 30 days after the sale when no
confirmed advance carries one. graceDays extends the due time by
that many 24-hour periods. An obligation counts as overdue only
after its due time plus the grace period.

An adjustment proposal expires 7 days after creation. An expired
proposal can no longer be confirmed, and it no longer blocks a new
proposal for the same obligation.

A terms proposal follows the same rhythm. Either side proposes,
the proposing side counts as confirmed, and the other side
confirms or declines within 7 days. While it waits, sales use the
current terms. Both sides confirming applies the new terms to new
sales only. A decline or an expiry leaves the current terms
standing, and a newer proposal replaces the waiting one, which
then reads superseded. The relationship record carries the
waiting proposal and the most recent proposal in any state, so
both sides read the same outcome. A proposal made before expiry
existed carries a null expiry and stays answerable; no expiry is
invented for it.

A Fiber payment hash is unique per invoice by construction. A cash
sale has no payment reference at all: the receipt and the sale
attempts carry a null payment hash, never a stored marker dressed
as one.

Each recorded share carries its split snapshot: Funds to always
keep and the supplier share percent as they stood at that sale,
the debt still open just before the sale, and that debt once this
share settles, which is the first figure minus this share exactly.
A receipt therefore keeps explaining itself after the terms
change. Figures a record made before the snapshot does not prove
are left off, never reconstructed from a later balance. The
relationship record also carries every terms proposal in order,
each with the terms in force when it was made, so a replaced,
declined, expired, or applied proposal stays readable on both
sides after either side reloads. Funds to always keep takes at
most two decimal places where a new figure is set, on an invite
and on a terms proposal alike.

The transition tables in src/status.ts are the single source for
legal state moves. Every state change the service accepts appears
in those tables, and every move outside them is rejected.

## Idempotency, retries, and cursors

An idempotency key is scoped to the authenticated principal and the
endpoint. Keys are retained for at least 24 hours together with a
fingerprint of the request body. Reusing a key with a different body
is rejected with idempotency_conflict. Repeating a key with the same
body returns the stored response and applies nothing twice. Keys,
cursors, and identifiers are never valid across principals: a key or
cursor issued to one principal means nothing to another, and receipts,
QR payloads, and settlement proofs carry the chain hash so they are
never valid on another chain.

Retryable errors are counterparty_offline, insufficient_liquidity,
rate_limited, and internal_error, plus any request that timed out
with no response. Retrying a write after a timeout is safe with the
same idempotency key: the stored result is returned if the first
attempt landed. Validation, authorization, not-found, and conflict
errors are terminal for the request as sent. A write carrying a stale
version is rejected with version_conflict, and the error details
carry the current version; the client refetches the record and
retries against the new version.

Cursors are opaque tokens bound to the principal, the endpoint, and
the query filters they were issued for. A cursor expires 15 minutes
after issue. List ordering is by creation time, then identifier, so
pages are stable while new records arrive.

Six writes sit outside idempotency storage: POST /api-keys,
POST /webhooks, POST /lsp/registration, POST /trial/claim,
POST /trial/lsp/registration, and POST /supplier/invites.
Their responses carry a secret, and a stored response could be
replayed to read that secret back. These six refuse an
Idempotency-Key header with a validation error, so a caller
never mistakes a fresh secret for a replayed one. A repeat of
a create therefore makes a fresh key, subscription, or invite
with a fresh secret instead of replaying the first response,
and a repeat registration returns the same tenant with a fresh
access token. Revoking a key with
DELETE /api-keys/:id stays idempotent, because its response
carries no secret.

## Roles

A merchant acts in one of two roles inside a relationship: the
supplier who records stock advances, or the retailer who sells the
stock and repays. The role comes from the relationship record,
never from the request. A merchant can hold the supplier role in
one relationship and the retailer role in another. Calls on a
merchant's own account records (profile, till creation, API
keys, webhook subscriptions, the LSP tenant) need the account
owner: the signed-in merchant themself. A single till reads
publicly by its till ID, so a point of sale can resolve it
without a credential; till creation and the owner's till list
stay owner-scoped. Sign-in and the merchant profile
return the merchant's current role assignments, one per
relationship, so the app labels screens from the same record the
service enforces.

Every endpoint names the role it requires. A party calling in
the wrong role is refused with 403 `forbidden`, the required
role named in the error details as `requiredRole`, and the
refusal written to the relationship audit trail as
`merchant.role_rejected`. A merchant who is not a party to the
relationship is answered 404, the same as a record that does
not exist, and writes nothing to that relationship's audit
trail, so record identifiers cannot be probed. An API key acts
as its owner on the endpoints its scopes allow, and the same
role rules bind those calls; session-only endpoints refuse keys
outright, so a key can never perform a session-only action.

| Role | Endpoints |
| --- | --- |
| `supplier` | POST /advances, POST /supplier/invites, GET /supplier/invites, POST /supplier/invites/:id/revoke |
| `retailer` | POST /relationships/:id/accept, POST /advances/:id/confirm, POST /advances/:id/dispute, POST /sales, POST /sales/:id/cancel, POST /sales/:id/invoice, POST /sales/:id/refund, POST /sales/:id/app-held-payment, POST /sales/:id/cash-payment, POST /shop/invites/preview, POST /shop/invites/accept, POST /shop/invites/decline |
| `party` | GET /relationships/:id, POST /relationships/:id/terms, POST /relationships/:id/terms/:proposalId/confirm, POST /relationships/:id/pause, POST /relationships/:id/resume, POST /relationships/:id/close, GET /advances, GET /sales, GET /sales/:id, GET /payments/:paymentHash, GET /obligations, GET /obligations/:id, POST /obligations/:id/retry, POST /obligations/:id/dispute, POST /obligations/:id/adjust, POST /obligations/:id/adjust/:proposalId/confirm, GET /receipts, GET /receipts/:saleId, GET /audit-events |
| `owner` | GET /merchants/:id, POST /merchants/:id/tills, POST /api-keys, GET /api-keys, DELETE /api-keys/:id, POST /webhooks, GET /webhooks, DELETE /webhooks/:id, POST /lsp/registration |
| `signed-in` | POST /relationships, GET /relationships, GET /lsp/config |
| `public` | GET /health, GET /config, POST /auth/session, POST /merchants, GET /tills/:tillId, POST /trial/claim, POST /trial/lsp/config, POST /trial/lsp/registration, POST /trial/lsp/accept-channel, POST /trial/demo-sale, GET /trial/demo-sale/:id |

Creating a relationship needs a supplier account: the caller
becomes the supplier by inviting, and the invited account must
not be registered as a supplier. An account that never chose a
side may still be invited as the shop, and an unchosen caller
is asked to choose a side before inviting. Supplier invite
routes name the registered side the same way, because no
relationship exists yet. Creating a sale needs the retailer role
and a till the caller owns. Till IDs are public by design, so a
sale naming another merchant's till answers 403 with
`requiredRole: "owner"` without revealing anything the public
till read does not already show. A merchant profile answers 403
for every merchant ID but the caller's own, existing or not, so
profile reads cannot probe which IDs exist either.

## Closing a relationship

Either party closes a relationship with
`POST /relationships/:id/close`. Closing is terminal and never
strands work in flight: it refuses with 409 while an obligation
is unsettled (Due, Pending, or Disputed), an advance is
unconfirmed or disputed, or a sale is still open
(AwaitingPayment or Expired). The refusal names the open
counts (`openObligations`, `openAdvances`, `openSales`), so
the app can point at what still needs settling. A waiting
terms proposal never blocks the close: closing supersedes it,
so a proposal neither party confirms cannot deadlock the end
of a relationship. A successful close writes
`relationship.closed` with the closing party's role and any
superseded proposal ids. After
closing, every new write on the relationship's records by
a party in the right role refuses with 409. A party in the
wrong role still gets the role refusal (403 with
`requiredRole`), answered without an audit event, since a
closed relationship takes no further writes. The records
themselves stay readable by
both parties, and closing again refuses as an invalid
transition. One replay still answers: a duplicate app-held
recording of the already-recorded payment returns the
recorded sale and obligation, exactly as it did before
closing. The replay matches by the recorded payment hash,
whether the request states the hash or the backend reads it
from the invoice alone. Refusals after closing, including
wrong-role refusals, answer without writing audit events:
the closed record stays exactly as it closed. One
bookkeeping exception stands: a payment attempt for an
invoice retired before closing still records its
cancellation outcome when the node confirms it, so the
attempt list never shows a live invoice that no longer
exists. No other record changes after closing, and no
audit event is written.

## Supplier invites

A supplier account creates an invite with
`POST /supplier/invites`, naming the terms, the agreed stock
terms with their warning window, the intended first advance in
base units with its asset, an optional goods note, and an
optional open window of 1 to 30 days (7 when absent). The
answer carries the invite and its code, `ROVLO-XXXX-XXXX`,
shown once. The same code is the join link token. Only the
hash of the normalized code is stored, and the invite record
carries just the last four characters as `codeHint`, so no
later read can hand the code back. `GET /supplier/invites`
lists the supplier account's invites newest first, paginated
by cursor, and `POST /supplier/invites/:id/revoke` cancels a
waiting invite.

A shop account answers by code. `POST /shop/invites/preview`
returns the invite and the supplier name and supplies without
using the invite up. The code reads the same however it was
typed: letter case, spaces, and dashes do not matter, and the
ROVLO word may be left off. An unknown code answers 404
`not_found`. A code whose invite already closed answers 409
with `inviteStatus` naming `accepted`, `declined`, `expired`,
or `revoked`, and a closed code never opens again.
`POST /shop/invites/accept` agrees all three stock terms and
starts the relationship active with both sides confirmed, the
invite terms in force, and the invite warning window agreed by
both sides. It answers 201 with the relationship and the
accepted invite. Accepting creates no advance and no debt: the
intended advance stays a plan on the invite until the supplier
records a real advance. A shop that already trades with the
supplier in an invited, active, or paused relationship is
refused with 409 and `duplicate: true`, and the invite keeps
waiting for another shop. `POST /shop/invites/decline` closes
the invite as declined. The supplier hears an acceptance and a
decline through the invites push preference.

Sides are enforced on these routes: supplier routes need a
supplier account and shop routes need a shop account. The
wrong side answers 403, and an account that never chose a side
answers 403 asking it to choose. Recording an advance also
refuses a shop account, while an unchosen account standing as
supplier on an older relationship keeps working.

## Lists, proposals, and dispute reasons

`GET /relationships` lists the caller's own relationships,
paginated by cursor like every list. The `role` query field
narrows to relationships where the caller holds that role, and
the `status` field to one lifecycle state; an unknown value for
either is a validation error. Relationship reads carry
`lastSaleAt`, the newest sale time on the relationship or null
before the first sale, and `pendingTermsProposal`, the terms
proposal waiting on a confirmation or null, so a proposal one
party made reads for the other party in any later session
until it is confirmed or superseded.

`GET /sales?relationshipId=` lists a relationship's sales,
newest first, with an optional `status` filter. List items
carry the sale state without the invoice string or QR payload;
the parties read those on the single-sale response.
`GET /receipts?relationshipId=` lists the receipts of the
relationship's Paid and Refunded sales, newest first, each in
the same shape the single receipt read returns. Both lists
are party-scoped: a merchant who is not a party is answered
404.

`GET /api-keys` and `GET /webhooks` list the caller's own keys
and subscriptions in creation order, paginated by cursor.
Revoked keys and
disabled subscriptions stay listed with their stamps, so the
record of what existed stays readable. Secrets and secret hashes
never appear in a list. `DELETE /webhooks/:id` disables a
subscription: new deliveries stop, pending deliveries close
without sending, the record carries `disabledAt`, and disabling
again returns the same record. Another merchant's key or
subscription answers 404, the same as a record that does not
exist.

The obligation detail response carries `pendingProposal` when an
adjustment proposal is waiting on the other party and has not
expired: the proposed amount, the reason, who proposed it, and
when it expires. An expired proposal never appears there, matching
the rule that it can no longer be confirmed.

Disputing an advance requires a `reason`. The advance record
keeps the latest reason as `disputeReason`, and the audit event
carries it, so both parties read the same words. Advance amounts
are never edited: there is no endpoint that changes an advance
amount, because a wrong advance is corrected by disputing it and
recording a fresh advance the retailer confirms. Two-sided amount
changes exist for obligations, through adjustment proposals.

## Public configuration

`GET /config` needs no credential and returns the service's
public configuration: the network name and `explorerBaseUrl`,
the https origin of the chain explorer. The app builds chain
links by appending the record path (a transaction hash or an
address) to that origin. The base carries no path and no
trailing slash, and `validatePublicConfig` checks the shape.

## API keys and webhooks

Integrations such as a point-of-sale terminal call the API with a
scoped API key instead of a session. A key belongs to one merchant
and carries only the scopes its owner granted. The key secret is
sent as a bearer token, exactly like a session token:

```http
Authorization: Bearer rvk_live_...
```

Each endpoint that accepts a key names the one scope it requires:

| Scope | Endpoints |
| --- | --- |
| `sales.create` | POST /sales |
| `advances.create` | POST /advances |
| `records.read` | GET /advances, GET /sales, GET /sales/:id, GET /receipts, GET /receipts/:saleId, GET /audit-events |
| `settlement.read` | GET /payments/:paymentHash, GET /obligations, GET /obligations/:id |

Every other non-public endpoint needs a session; the public
endpoints need neither credential. A key presented to a
session-only endpoint is refused, and a key missing the required
scope is refused with the required scope named in the error
details. A key acts as its owner merchant on the endpoints its
scopes allow: it reaches only records its owner is a party to,
and the same role rules bind those calls, so a supplier-owned
key cannot create a sale in a relationship where its owner is
the supplier. Every key call is
recorded in an API call log with its method, path, and outcome
status, including refusals. The log holds no headers and no
bodies, so a secret never lands in it.

Creating a key returns its secret once, in the creation response.
The secret cannot be read back afterwards; the server stores only
its SHA-256 hash. A key that is lost or exposed is revoked with
DELETE /api-keys/:id and replaced with a fresh key. Revoking
twice returns the same record. Revocation binds every request
that starts after it lands; a request already in flight at that
moment may complete, and no later request can use the key.

Webhooks push events to an HTTPS address the merchant controls.
A subscription names the events it wants: `sale.paid`,
`sale.refunded`, `advance.confirmed`, `obligation.pending`,
`obligation.settled`, and `obligation.disputed`. Both parties to a
relationship receive their own deliveries for events on that
relationship. Each delivery is a POST with a JSON body:

```json
{
  "id": "whd_...",
  "event": "sale.paid",
  "createdAt": "2026-12-07T09:00:41.000Z",
  "data": {
    "relationshipId": "rel_...",
    "saleId": "sale_...",
    "auditEventId": "evt_...",
    "state": "Paid",
    "amountBaseUnits": "5000000000",
    "paymentHash": "0x..."
  }
}
```

The `id` is the delivery identifier. Delivery is at-least-once:
the same delivery may arrive more than once, with the same
identifier and the same body, and only the signature timestamp
changes per attempt. A receiver records delivery identifiers it
has handled and drops repeats. The `data` object carries
identifiers, states, amounts, and hashes only: the relationship,
the sale when one is involved, the record the change concerns,
its new state, its amount, and its payment hash, plus the audit
event identifier.

Every delivery carries three headers: `Rovlo-Event` with the event
name, `Rovlo-Delivery` with the delivery identifier, and
`Rovlo-Signature` with a value of the form `t=<unixSeconds>,v1=<hex>`.
The signing key is the SHA-256 hex of the subscription secret,
used as text. The signature is HMAC-SHA256 hex over the timestamp,
a dot, and the exact request body. A receiver checks the signature
before trusting the body, and refuses timestamps more than 300
seconds from its own clock. The contract package exports the
check, with no platform dependency, so the app, a receiver, and
the service all run the same code:

```js
import { verifyWebhookSignature } from "rovlo-contract";

const ok = verifyWebhookSignature(secret, rawBody, request.headers["rovlo-signature"]);
```

The verifier parses the header strictly, holds the timestamp to
the 300 second window, and compares signatures in constant time.
The raw body must be the exact bytes received, read before any
JSON parsing reshapes them.

A delivery that does not receive a 2xx answer is retried with a
growing wait: 30 seconds, then double each time, up to a 30 minute
cap, for 5 attempts in total. A receiver that answers 2xx ends the
retries. Deliveries survive a server restart, because the retry
state lives with the delivery record.

Calls are rate limited per minute. An API key may make 120 calls
a minute by default; a session or a public caller may make 300.
Failed key attempts count against the caller's address, so key
guessing slows to the same limit. Health reads are exempt. A
call past the limit is refused with the error code
`rate_limited`, a `Retry-After` header in seconds, and the same
wait named in the error details.

The API error codes integrations meet most often:

| HTTP status | Code | Meaning |
| --- | --- | --- |
| 401 | `unauthorized` | The session token or API key is missing, unknown, or revoked. |
| 403 | `forbidden` | The caller is known but may not make this call, including a key without the required scope. |
| 429 | `rate_limited` | The per-minute limit is reached. Wait for the `Retry-After` seconds and retry. |

## App-held receiving channels

A retailer can receive sale payments into a Fiber channel held by
the retailer's own app, opened through the hosted LSP node. The
app holds the channel keys; the backend never sees them. Two
endpoints support this path, and both need a session:

- `GET /lsp/config` returns the network configuration the app
  builds channel transactions from: the LSP node address and
  public key, the funding and commitment lock scripts, the cell
  dependencies, and the funding terms the node applies. Every
  value is generated from the running node's own configuration,
  so the app and the node cannot drift apart. Each UDT asset the
  node accepts carries its own commitment cell dep count, because
  a UDT channel carries the asset's cell dependencies next to the
  commitment lock dependencies. For Rovlo Dollar the count is 3:
  the commitment lock dependencies plus the asset dependency. A
  native CKB channel carries the commitment lock count alone.
- `POST /lsp/registration` registers the signed-in merchant's
  tenant identity with the LSP node. The app sends the LSP
  protocol registration request: its tenant root public key, a
  request identifier, the signing time in Unix epoch
  milliseconds, and the root key's signature over the request.
  The LSP node verifies the signature and rejects a stale signing
  time, so every attempt carries a fresh signed request with a
  new request identifier. The response binds the tenant to the
  merchant, carries the tenant status the node reports (invoice
  public key and channels), and carries an access token the app
  presents to the LSP node. The token is a secret shown only in
  this response, sent with a no-store cache directive; the
  backend stores no copy of it.

The binding runs both ways. One merchant holds one tenant
identity, and one tenant identity binds to one merchant:
registering again with the same identity returns the same tenant
with a fresh token, a different identity for the same merchant is
refused with a conflict, and an identity already bound to another
merchant is refused with a conflict before any token is issued.
The order is fixed: the backend checks the request shape, then
checks both binding directions against its records, then asks
the node to verify the signature and register, then checks the
node's answer names the identity that was presented, and only
then records the binding and returns the token. No binding is
recorded before the node verifies the signature, and a token the
node minted for a mismatched answer is withheld. A reservation
recorded before the node call holds the identity while
registration is in flight, so a crash mid-registration cannot
leave the identity free for another merchant to claim; the
merchant completes registration by repeating it with the same
identity.

Each registration returns a fresh token. The app treats the
latest token as current, serializes its registration calls, and
registers again whenever the node rejects its credential; an
earlier token may stop working at any time. The app presents
the token to the LSP node in an Authorization Bearer header on
RPC calls, and on the WebSocket connection in the same header or
the SDK's bearer subprotocol. The token never travels in a URL.
Registration is safe to repeat with the same identity: if a
response is lost, registering again returns the same tenant, so
a merchant is never stranded between the node and the record.
Every attempt carries a fresh signed request with a new request
identifier; the node consumes each request identifier once, so
a transport retry must re-sign rather than resend. The app
stores its tenant identity before the first registration and
restores it from its backup after a reinstall; a new identity
cannot take over an existing merchant binding or its channels.
Registration needs the merchant's own session as account owner.
Relationship roles do not apply to account endpoints, so no
lesser credential exists that could bind an identity or mint a
token.

Secret-bearing creates, including registration, refuse an
Idempotency-Key header with a validation error. Nothing about
these responses is stored for replay, and the refusal makes
that explicit instead of silently ignoring the header.

Registration outcomes carry machine-readable detail. A conflict
names its direction in the error details: `reason:
merchant_tenant_mismatch` when the merchant already holds a
different identity, and `reason: tenant_already_bound` when the
identity belongs to another merchant. A node refusal is a
validation error with `reason: registration_refused`, or
`reason: stale_signed_at` when the signing time fell outside
the node's freshness window (the app re-signs with a current
time; HTTP responses carry the server Date header for clock
comparison), or `reason: duplicate_request` when the request
identifier was already consumed. Node or chain unavailability
is a retryable internal error. The backend records audit events
for registration outcomes: `lsp.tenant_registered` on first
binding, `lsp.access_token_issued` on every token issue,
`lsp.registration_conflict` on a refused binding, and
`lsp.registration_rejected` on a node refusal. Audit records
carry the tenant identifier and refusal reason only, never a
token or a signature.

The served currency names the chain the LSP node runs on. An
app built for one network refuses a configuration naming
another, so a misdirected backend cannot move a retailer
between testnet and mainnet silently. The configuration is
generated from the running node on every call and served with
a no-store cache directive; the app fetches it fresh before
building channel transactions and never reuses a stored copy
across sessions.

On the app side, the tenant identity and access token live in
encrypted single-writer storage. The app generates and stores
its identity before the first registration, keeps the current
token until a replacement response is durably stored, and
serializes registration calls so a delayed response cannot
overwrite a newer token. Request identifiers come from the
SDK's signing flow, which guarantees a fresh identifier per
attempt; a restored backup continues from the stored identity
rather than replacing it.

Receiving readiness follows the channel itself. A fresh channel
can receive only up to its remote balance, so the app shows the
retailer the receivable capacity and guides the first outgoing
payment, such as the first supplier repayment, before sale
invoices are issued against the channel. A sale paid into an
app-held channel is Paid on the same rule as every Rovlo sale:
recipient-side confirmation on the retailer's channel, never the
payer's word alone.

### Recording an app-held payment

`POST /sales/:id/app-held-payment` closes the loop between the
channel and the shared record. The flow runs in order:

1. The retailer app creates the sale with `POST /sales`. The sale
   carries a backend invoice; while the app settles the customer
   on its own channel, the app shows the tenant invoice it creates
   for the same sale, never both payment requests at once.
2. The customer pays the tenant invoice. The tenant client
   reports the incoming payment Paid and complete.
3. The app records the payment with the invoice string, and the
   payment hash when it has it. The call needs the retailer's
   session and honours the Idempotency-Key header like every
   write.
4. The service parses the invoice on the LSP node and binds every
   value to the sale before recording anything: amount and asset
   match the sale exactly (a UDT sale needs the same type script;
   a native sale needs a native invoice, one carrying no UDT
   script), the payee is the bound
   tenant's invoice public key, the payment hash is recorded on
   no other record, and the node's delivery record for the hash
   shows the payment delivered to the bound tenant's channel, on
   a channel whose funding asset matches the sale. The delivery
   read is the recipient side of the payment, the same standard
   backend settlement uses; the app's report alone never marks a
   sale Paid.
5. The sale reads Paid with `receiving: "app-held"`. The tenant
   invoice replaces the backend invoice as the sale's recorded
   invoice, readable by the parties on the sale detail; only
   single-sale responses carry invoice strings, and the invoice
   never appears in audit events, error bodies, or webhook
   payloads. The cadence
   path creates the obligation. The response carries the sale
   and the obligation. Settlement then proceeds from the
   backend as for any paid sale.

A payment that landed while the backend invoice window closed
restores the sale from Expired to AwaitingPayment first, then
takes the payment, so no landed payment is stranded. A merchant
who is not a party to the sale's relationship is answered 404,
the same as a sale that does not exist, and writes nothing. Recording
the same payment again returns the recorded sale and obligation
with 200 and creates nothing twice. Exactly one payment settles
a sale: a sale already paid on the backend invoice refuses a
tenant recording, and a tenant payment hash recorded on one sale
is refused on every other.

Refusals carry a machine-readable `reason` in the error details,
from `AppHeldPaymentReason`:

| Reason | Meaning | App action |
| --- | --- | --- |
| `payment_not_delivered` | The node has no delivery for the hash yet. | Record again when the tenant client reports Paid, and on restart. |
| `payment_pending` | Delivery is still landing. | Record again shortly. |
| `payment_failed` | The payment failed before landing. | Show the sale as unpaid; issue a fresh invoice. |
| `invoice_unreadable` | The node cannot parse the invoice. | Create a fresh tenant invoice. |
| `amount_mismatch` | Invoice amount differs from the sale. | Show a record problem; do not retry as sent. |
| `asset_mismatch` | Invoice asset differs from the sale. | Show a record problem. |
| `payment_hash_mismatch` | The stated hash disagrees with the invoice. | Resend with the invoice's own hash. |
| `payment_hash_reused` | The hash is recorded on another record. | Show a record problem. |
| `payee_mismatch` | The invoice was not issued by the bound tenant. | Show a record problem. |
| `tenant_not_bound` | The merchant has no tenant bound yet. | Register the tenant first. |
| `tenant_mismatch` | The payment was delivered to another tenant. | Show a record problem. |
| `channel_mismatch` | The delivery channel is not the tenant's. | Show a record problem. |
| `channel_asset_mismatch` | The delivery channel funds a different asset. | Show a record problem. |
| `sale_already_paid` | The sale is paid on another payment. | Show the recorded sale. |
| `sale_not_payable` | The sale is cancelled or refunded. | Show the recorded sale. |
| `sale_not_fiber` | The sale takes a cash payment, not Fiber. | Record the cash payment instead. |
| `lsp_unavailable` | The LSP node could not be read. | Retry after a wait. |

`payment_not_delivered` and `payment_pending` also carry
`retryable: true` in the details. Every refusal on a live
relationship lands on the audit trail as
`sale.app_held_payment_rejected` with the reason and the
payment hash when one was read, never the invoice string.
After the relationship closes, refusals answer without an
audit event, wrong-role refusals included, as the closing
rules state; only the duplicate
replay of an already-recorded payment still answers with its
recorded state. A successful recording writes the usual `sale.paid`
event with `receiving: "app-held"`, the tenant identifier, and
the channel identifier, so webhooks and receipts behave exactly
as for a backend-received payment. The receipt for an app-held
sale carries the tenant payment hash.

## Trial claim

A customer wallet claims trial funds from the landing page and
pays a demo till sale without entering the main app.
`POST /trial/claim` takes a CKB testnet address and sends 100
trial RVD and 170 testnet CKB to it in one issuer transaction,
once per wallet lock hash every 24 hours. The response carries
a trial token shown once, the exact amounts, the transaction
hash, the time the same wallet may claim again, and an explorer
link. A repeat claim inside the window answers 409 with
`reason: "already_claimed"` and the next claim time. A send that
definitely did not land releases the reservation and answers
503 with `reason: "trial_send_failed"`, so the wallet may claim
again at once; a send whose outcome could not be confirmed
answers 503 with `reason: "trial_send_unknown"` and the
transaction hash, and the reservation stands so funds are never
sent twice.

Every later trial call carries the trial token as a bearer
token. The token stops working when the claim window ends. A
missing, unknown, or expired token answers 401 with a
machine-readable reason. A session token does not open trial
routes, and a trial token opens no session route.

- `POST /trial/lsp/config` returns the same LSP network
  configuration as `GET /lsp/config`, with the trial token,
  so the customer wallet can open a ready channel with the
  claimed funds.
- `POST /trial/lsp/registration` registers the trial tenant
  identity with the LSP node under the same binding rules as
  `POST /lsp/registration`, with the trial token, and
  returns a fresh access token.
- `POST /trial/demo-sale` creates the 5 RVD demo till sale for
  the claim, or returns the demo sale already waiting for
  payment with `reused: true`. An expired demo invoice is
  reissued on the same sale. The demo till runs at a 60 percent
  supplier share against a confirmed 100 RVD stock advance, so
  a paid demo sale owes exactly 3 RVD.
- `GET /trial/demo-sale/:id` returns the demo sale status, the
  debt figures, and the supplier settlement state and proof
  hash once settlement lands. A sale outside the claim reads
  the same as a sale that does not exist.
