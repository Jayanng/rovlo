// Status words and state names come from the shared contract, so
// the app can never drift from what the service returns.
export type { Terms } from '../contract/src/types.ts'
export type {
  AdvanceStatus,
  InvoiceStatus,
  ObligationStatus,
  PaymentStatus,
  RelationshipStatus,
  RepaymentCadence,
  SaleStatus,
} from '../contract/src/status.ts'
// One export carries both the value and the type for each name:
// the scope/event lists and the scope/event names.
export { ApiScope, WebhookEvent } from '../contract/src/status.ts'
export {
  ADVANCE_STATUS_TEXT,
  CADENCE_TEXT,
  INVOICE_STATUS_TEXT,
  OBLIGATION_STATUS_TEXT,
  PAYMENT_STATUS_TEXT,
  RELATIONSHIP_STATUS_TEXT,
  ROLE_TEXT,
  SALE_STATUS_TEXT,
} from '../contract/src/status.ts'

export type ScreenState = 'ready' | 'loading' | 'error'

export const STATUS_WORDS = {
  customerReceived: 'Customer payment received',
  supplierPending: 'Supplier payment pending',
  supplierConfirmed: 'Supplier payment confirmed',
  cannotConfirm: 'We could not confirm receipt yet',
} as const
