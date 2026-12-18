// The payment confirmation belongs to the sale the merchant
// started or resumed on this visit. A paid sale restored from
// the device pointer still shows its paid state on the form,
// but it never covers a fresh Record a sale visit with the old
// receipt popup.
export function shouldShowSaleConfirmation(input: {
  saleId: string
  saleStatus: string
  progressSaleId: string | null
  shownSaleIds: ReadonlySet<string>
  dismissedSaleIds: ReadonlySet<string>
}): boolean {
  return (
    input.saleStatus === 'Paid' &&
    input.progressSaleId === input.saleId &&
    !input.shownSaleIds.has(input.saleId) &&
    !input.dismissedSaleIds.has(input.saleId)
  )
}
