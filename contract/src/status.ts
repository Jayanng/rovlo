export const PaymentStatus = {
  Created: "Created",
  Inflight: "Inflight",
  Success: "Success",
  Failed: "Failed",
} as const;
export type PaymentStatus = (typeof PaymentStatus)[keyof typeof PaymentStatus];
export const PAYMENT_STATUS_TEXT: Record<PaymentStatus, string> = {
  Created: "Payment started",
  Inflight: "Payment on its way",
  Success: "Paid and confirmed",
  Failed: "Payment did not go through",
};

export const InvoiceStatus = {
  Open: "Open",
  Received: "Received",
  Paid: "Paid",
  Cancelled: "Cancelled",
  Expired: "Expired",
} as const;
export type InvoiceStatus = (typeof InvoiceStatus)[keyof typeof InvoiceStatus];
export const INVOICE_STATUS_TEXT: Record<InvoiceStatus, string> = {
  Open: "Waiting for payment",
  Received: "Payment received, confirming",
  Paid: "Paid",
  Cancelled: "Cancelled",
  Expired: "This payment request has expired",
};

export const ObligationStatus = {
  Due: "Due",
  Pending: "Pending",
  Settled: "Settled",
  Disputed: "Disputed",
  Adjusted: "Adjusted",
  Reversed: "Reversed",
  Waived: "Waived",
} as const;
export type ObligationStatus = (typeof ObligationStatus)[keyof typeof ObligationStatus];
export const OBLIGATION_STATUS_TEXT: Record<ObligationStatus, string> = {
  Due: "Due",
  Pending: "Waiting to settle",
  Settled: "Settled",
  Disputed: "Under review",
  Adjusted: "Adjusted by agreement",
  Reversed: "Reversed after a settlement failure",
  Waived: "Nothing owed",
};

// Legal state transitions. A transition outside these tables is rejected
// by the backend and must never be rendered by the app as a real state.
export const PAYMENT_TRANSITIONS: Record<PaymentStatus, PaymentStatus[]> = {
  Created: ["Inflight", "Failed"],
  Inflight: ["Success", "Failed"],
  Success: [],
  Failed: [],
};
export const INVOICE_TRANSITIONS: Record<InvoiceStatus, InvoiceStatus[]> = {
  Open: ["Received", "Cancelled", "Expired"],
  Received: ["Paid", "Cancelled"],
  Paid: [],
  Cancelled: [],
  Expired: [],
};
// Settled obligations are immutable: a settled amount is never
// adjusted in place. Corrections after settlement run through dispute
// and reversal, which restore the amount as owed again. Waived is the
// terminal state for obligations of amount 0, such as a sale protected
// in full by the float rule or an adjustment agreed down to nothing.
export const OBLIGATION_TRANSITIONS: Record<ObligationStatus, ObligationStatus[]> = {
  Due: ["Pending", "Disputed", "Adjusted", "Waived"],
  Pending: ["Settled", "Disputed", "Adjusted", "Waived"],
  Settled: ["Disputed", "Reversed"],
  Disputed: ["Due", "Pending", "Adjusted", "Waived"],
  Adjusted: [],
  Reversed: ["Due"],
  Waived: [],
};
export const SALE_TRANSITIONS: Record<SaleStatus, SaleStatus[]> = {
  AwaitingPayment: ["Paid", "Cancelled", "Expired"],
  Paid: ["Refunded"],
  Cancelled: [],
  Refunded: [],
  // An expired sale can receive a fresh invoice and wait again, or
  // be cancelled. It can never jump straight to Paid: payment must
  // land on a live invoice first.
  Expired: ["AwaitingPayment", "Cancelled"],
};

export function canTransitionPayment(from: PaymentStatus, to: PaymentStatus): boolean {
  return PAYMENT_TRANSITIONS[from].includes(to);
}
export function canTransitionInvoice(from: InvoiceStatus, to: InvoiceStatus): boolean {
  return INVOICE_TRANSITIONS[from].includes(to);
}
export function canTransitionObligation(from: ObligationStatus, to: ObligationStatus): boolean {
  return OBLIGATION_TRANSITIONS[from].includes(to);
}
export function canTransitionSale(from: SaleStatus, to: SaleStatus): boolean {
  return SALE_TRANSITIONS[from].includes(to);
}
export const ADVANCE_TRANSITIONS: Record<AdvanceStatus, AdvanceStatus[]> = {
  Recorded: ["Confirmed", "Disputed"],
  Confirmed: ["Disputed"],
  Disputed: ["Confirmed"],
};
export const RELATIONSHIP_TRANSITIONS: Record<RelationshipStatus, RelationshipStatus[]> = {
  Invited: ["Active", "Closed"],
  Active: ["Paused", "Closed"],
  Paused: ["Active", "Closed"],
  Closed: [],
};
export function canTransitionAdvance(from: AdvanceStatus, to: AdvanceStatus): boolean {
  return ADVANCE_TRANSITIONS[from].includes(to);
}
export function canTransitionRelationship(from: RelationshipStatus, to: RelationshipStatus): boolean {
  return RELATIONSHIP_TRANSITIONS[from].includes(to);
}

export const SaleStatus = {
  AwaitingPayment: "AwaitingPayment",
  Paid: "Paid",
  Cancelled: "Cancelled",
  Refunded: "Refunded",
  Expired: "Expired",
} as const;
export type SaleStatus = (typeof SaleStatus)[keyof typeof SaleStatus];
export const SALE_STATUS_TEXT: Record<SaleStatus, string> = {
  AwaitingPayment: "Waiting for the customer to pay",
  Paid: "Paid",
  Cancelled: "Cancelled",
  Refunded: "Refunded",
  Expired: "Payment window closed",
};

export const AdvanceStatus = {
  Recorded: "Recorded",
  Confirmed: "Confirmed",
  Disputed: "Disputed",
} as const;
export type AdvanceStatus = (typeof AdvanceStatus)[keyof typeof AdvanceStatus];
export const ADVANCE_STATUS_TEXT: Record<AdvanceStatus, string> = {
  Recorded: "Recorded, waiting for confirmation",
  Confirmed: "Confirmed",
  Disputed: "Under review",
};

export const RelationshipStatus = {
  Invited: "Invited",
  Active: "Active",
  Paused: "Paused",
  Closed: "Closed",
} as const;
export type RelationshipStatus = (typeof RelationshipStatus)[keyof typeof RelationshipStatus];
export const RELATIONSHIP_STATUS_TEXT: Record<RelationshipStatus, string> = {
  Invited: "Invitation sent",
  Active: "Active",
  Paused: "Paused",
  Closed: "Closed",
};

// A supplier invite waits for a shop to answer it. Accepting
// creates the active relationship; declining, revoking, and
// expiring each close the invite for good, and a closed invite
// code never opens anything again.
export const SupplierInviteStatus = {
  Waiting: "waiting",
  Accepted: "accepted",
  Declined: "declined",
  Expired: "expired",
  Revoked: "revoked",
} as const;
export type SupplierInviteStatus = (typeof SupplierInviteStatus)[keyof typeof SupplierInviteStatus];
export const SUPPLIER_INVITE_STATUS_TEXT: Record<SupplierInviteStatus, string> = {
  waiting: "Waiting for a shop",
  accepted: "Accepted",
  declined: "Declined",
  expired: "Expired",
  revoked: "Cancelled by the supplier",
};

// A customer pay link is one shop sale with one bound backend
// invoice, shared as a link the customer opens with no Rovlo
// account. The customer reads the full state: waiting, opened,
// reserved by one payer for a short lease, checking while a
// reported payment is confirmed on the receiving side, then
// paid, expired, or cancelled for good. Paid is read only from
// the receiving side, exactly as a till sale reads Paid.
export const PayLinkStatus = {
  Waiting: "waiting",
  Opened: "opened",
  Reserved: "reserved",
  Checking: "checking",
  Paid: "paid",
  Expired: "expired",
  Cancelled: "cancelled",
} as const;
export type PayLinkStatus = (typeof PayLinkStatus)[keyof typeof PayLinkStatus];
export const PAY_LINK_STATUS_TEXT: Record<PayLinkStatus, string> = {
  waiting: "Waiting for the customer to open the link",
  opened: "Customer opened the link",
  reserved: "A customer is paying this link",
  checking: "Payment sent, confirming with the shop",
  paid: "Paid",
  expired: "This payment link has expired",
  cancelled: "This payment link was cancelled",
};

// The shop reads a narrower state on its own sale record: the
// link waits, the customer opened it, or it closed paid,
// expired, or cancelled. Who holds the link and whether a
// payment is checking are the customer's business, never the
// shop's or the supplier's, so those states never reach a
// party record.
export const SalePayLinkStatus = {
  Waiting: "waiting",
  Opened: "opened",
  Paid: "paid",
  Expired: "expired",
  Cancelled: "cancelled",
} as const;
export type SalePayLinkStatus = (typeof SalePayLinkStatus)[keyof typeof SalePayLinkStatus];
export const SALE_PAY_LINK_STATUS_TEXT: Record<SalePayLinkStatus, string> = {
  waiting: "Waiting for the customer to open the link",
  opened: "Customer opened the link",
  paid: "Paid",
  expired: "Link expired",
  cancelled: "Link cancelled",
};

// One pay link lives 60 minutes, bound to an invoice with the
// same 60-minute window. One payer holds it for 120 seconds at
// a time while paying, and a reported payment checks for 180
// seconds before the link can be held again. The bound invoice
// is exactly the amount the shop entered. A routing fee of up
// to 1 RVD may leave the customer channel with that payment;
// Rovlo covers the verified fee back to the same channel, so
// the customer net deduction is the shop amount only.
export const PAY_LINK_TTL_SECONDS = 3600;
export const PAY_LINK_RESERVATION_SECONDS = 120;
export const PAY_LINK_CHECKING_SECONDS = 180;
export const PAY_LINK_FEE_CAP_BASE_UNITS = "100000000";
export function payLinkFeeCapBaseUnits(amountBaseUnits: string): string {
  const amount = BigInt(amountBaseUnits);
  const exact = (amount * 5n + 999n) / 1000n;
  const cap = BigInt(PAY_LINK_FEE_CAP_BASE_UNITS);
  return (exact < cap ? exact : cap).toString();
}

// The customer claim a signed-in customer wallet makes: 100
// trial RVD and 170 testnet CKB, once per wallet every 24
// hours, the same claim the landing page offers. A fresh
// wallet that just claimed can start a sale of at most 99.50248756 RVD,
// because its 100 RVD ready balance first carries the sale
// plus its exact routing-fee headroom, 0.5 percent capped at 1 RVD before Rovlo covers that fee
// back. A larger sale needs balance the wallet already holds,
// or a second channel opened for the full amount needed.
export const CUSTOMER_CLAIM_RVD_BASE_UNITS = "10000000000";
export const CUSTOMER_CLAIM_CKB_BASE_UNITS = "17000000000";
export const CUSTOMER_FRESH_WALLET_MAX_CLEAR_BASE_UNITS = "9950248756";
export const CUSTOMER_SESSION_DAYS = 30;

// Rovlo fee cover for one paid customer pay link. Invoice
// needed means the verified routing fee is known and the
// customer channel must present one invoice for that exact
// fee. Sending means Rovlo has sent or may have sent that one
// cover payment and is reading the receiving side. Covered
// means the fee landed back on the customer channel, or the
// verified fee was zero. Unavailable means the fee or the
// cover payment could not be verified yet; no exact net claim
// stands until covered.
export const PayLinkFeeCoverStatus = {
  InvoiceNeeded: "invoice_needed",
  Sending: "sending",
  Covered: "covered",
  Unavailable: "unavailable",
} as const;
export type PayLinkFeeCoverStatus = (typeof PayLinkFeeCoverStatus)[keyof typeof PayLinkFeeCoverStatus];
export const PAY_LINK_FEE_COVER_STATUS_TEXT: Record<PayLinkFeeCoverStatus, string> = {
  invoice_needed: "Routing fee cover is ready to send",
  sending: "Routing fee cover is on its way",
  covered: "Routing fee covered by Rovlo",
  unavailable: "Routing fee cover could not be verified yet",
};

// A customer channel opening the service accepts carries
// between 1 and 1000 RVD. The amount is the exact amount the
// customer wallet funds; the service accepts only a waiting
// opening at that exact amount for that customer's tenant.
export const CUSTOMER_CHANNEL_MIN_BASE_UNITS = "100000000";
export const CUSTOMER_CHANNEL_MAX_BASE_UNITS = "100000000000";

// The claim state a customer wallet reads. Available means the
// wallet may claim now. Sending means a claim is on its way.
// Sent means the funds were sent inside the current 24-hour
// window. Unknown means the send could not be confirmed, so
// the window stands and no second send is made.
export const CustomerClaimState = {
  Available: "available",
  Sending: "sending",
  Sent: "sent",
  Unknown: "unknown",
} as const;
export type CustomerClaimState = (typeof CustomerClaimState)[keyof typeof CustomerClaimState];
export const CUSTOMER_CLAIM_STATE_TEXT: Record<CustomerClaimState, string> = {
  available: "Trial funds are ready to claim",
  sending: "Trial funds are on their way",
  sent: "Trial funds were sent to this wallet",
  unknown: "The trial send could not be confirmed",
};

export const RepaymentCadence = {
  PerSale: "per_sale",
  EndOfDay: "end_of_day",
  Weekly: "weekly",
  InvoiceDueDate: "invoice_due_date",
} as const;
export type RepaymentCadence = (typeof RepaymentCadence)[keyof typeof RepaymentCadence];
export const CADENCE_TEXT: Record<RepaymentCadence, string> = {
  per_sale: "After each sale",
  end_of_day: "End of day",
  weekly: "Weekly",
  invoice_due_date: "On the invoice due date",
};

export const ErrorCode = {
  ValidationError: "validation_error",
  Unauthorized: "unauthorized",
  Forbidden: "forbidden",
  NotFound: "not_found",
  Conflict: "conflict",
  VersionConflict: "version_conflict",
  IdempotencyConflict: "idempotency_conflict",
  InsufficientLiquidity: "insufficient_liquidity",
  CounterpartyOffline: "counterparty_offline",
  InvoiceExpired: "invoice_expired",
  RateLimited: "rate_limited",
  InternalError: "internal_error",
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

// Errors a caller may safely retry with the same idempotency key.
// Every other error is terminal for that request as sent. A network
// timeout with no response is treated as retryable with the same key.
export const RETRYABLE_ERROR_CODES: ReadonlySet<ErrorCode> = new Set([
  ErrorCode.CounterpartyOffline,
  ErrorCode.InsufficientLiquidity,
  ErrorCode.RateLimited,
  ErrorCode.InternalError,
]);

export function isRetryableError(code: ErrorCode): boolean {
  return RETRYABLE_ERROR_CODES.has(code);
}

export const WebhookEvent = {
  SalePaid: "sale.paid",
  SaleRefunded: "sale.refunded",
  AdvanceConfirmed: "advance.confirmed",
  ObligationPending: "obligation.pending",
  ObligationSettled: "obligation.settled",
  ObligationDisputed: "obligation.disputed",
} as const;
export type WebhookEvent = (typeof WebhookEvent)[keyof typeof WebhookEvent];

// Scopes bound an API key to the calls it may make. A key carries
// only the scopes its owner granted, and an endpoint that accepts a
// key names the one scope it requires.
export const ApiScope = {
  SalesCreate: "sales.create",
  AdvancesCreate: "advances.create",
  RecordsRead: "records.read",
  SettlementRead: "settlement.read",
} as const;
export type ApiScope = (typeof ApiScope)[keyof typeof ApiScope];

// A merchant acts in one of two roles inside a relationship: the
// supplier who records stock advances, or the retailer who sells
// the stock and repays. The role comes from the relationship
// record, never from the request, and the service refuses a call
// made in the wrong role. A merchant can hold the supplier role in
// one relationship and the retailer role in another. Calls on a
// merchant's own account records (profile, till creation, API
// keys, webhook subscriptions, LSP tenant) need the account
// owner: the signed-in merchant themself. An API key acts as its
// owner on the endpoints its scopes allow, and the same role
// rules bind those calls; session-only endpoints refuse keys
// outright, so a key can never perform a session-only action.
export const MerchantRole = {
  Supplier: "supplier",
  Retailer: "retailer",
} as const;
export type MerchantRole = (typeof MerchantRole)[keyof typeof MerchantRole];
export const ROLE_TEXT: Record<MerchantRole, string> = {
  supplier: "Supplier",
  retailer: "Retailer",
};

// The role an endpoint requires of its caller. "party" accepts
// either relationship role; "owner" requires the signed-in
// merchant acting on their own account records; "signed-in"
// requires any signed-in merchant, with results scoped to the
// caller where the endpoint lists records; "customer" requires
// a customer wallet session, which is never a merchant session
// and opens no merchant record; "public" needs no credential.
// A caller who is not a party to the relationship an endpoint
// addresses is answered as if the record did not exist, so
// record identifiers cannot be probed.
export type EndpointRole = MerchantRole | "party" | "owner" | "signed-in" | "customer" | "public";

// Machine-readable refusal reasons for recording an app-held
// payment. The app branches on these names: a payment that has
// not landed yet is retried, a mismatch is shown to the retailer
// as a record problem, and an unavailable LSP node is retried
// after a wait.
export const AppHeldPaymentReason = {
  PaymentNotDelivered: "payment_not_delivered",
  PaymentPending: "payment_pending",
  PaymentFailed: "payment_failed",
  InvoiceUnreadable: "invoice_unreadable",
  AmountMismatch: "amount_mismatch",
  AssetMismatch: "asset_mismatch",
  PaymentHashMismatch: "payment_hash_mismatch",
  PaymentHashReused: "payment_hash_reused",
  PayeeMismatch: "payee_mismatch",
  TenantNotBound: "tenant_not_bound",
  TenantMismatch: "tenant_mismatch",
  ChannelMismatch: "channel_mismatch",
  ChannelAssetMismatch: "channel_asset_mismatch",
  SaleAlreadyPaid: "sale_already_paid",
  SaleNotPayable: "sale_not_payable",
  SaleNotFiber: "sale_not_fiber",
  LspUnavailable: "lsp_unavailable",
} as const;
export type AppHeldPaymentReason = (typeof AppHeldPaymentReason)[keyof typeof AppHeldPaymentReason];

// Webhook deliveries carry their event name, a delivery identifier
// that stays the same across retries, and a signature the receiver
// checks before trusting the body. The signing key is the SHA-256
// hex of the subscription secret; the signature is HMAC-SHA256 hex
// over the timestamp and the exact body, joined by a dot. The
// server stores only the SHA-256 of a secret, never the secret.
export const WEBHOOK_SIGNATURE_HEADER = "Rovlo-Signature";
export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 300;
export const WEBHOOK_EVENT_HEADER = "Rovlo-Event";
export const WEBHOOK_DELIVERY_HEADER = "Rovlo-Delivery";
