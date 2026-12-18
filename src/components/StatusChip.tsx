// Status chips: the chip text is always the exact contract status
// word. The tone follows the design system mapping — success for
// paid/settled/confirmed, pending for waiting/due, failed for a
// payment that did not go through, expired gray for expired,
// cancelled, closed, nothing owed and refunded, review for under
// review, info for neutral notices. A chip is never a colored dot
// alone: the word is always on it.
export type ChipTone = 'success' | 'pending' | 'failed' | 'expired' | 'review' | 'info'

export function toneForStatusWord(word: string): ChipTone {
  switch (word) {
    case 'Paid':
    case 'Settled':
    case 'Confirmed':
    case 'Paid and confirmed':
    case 'Active':
      return 'success'
    case 'Payment started':
    case 'Payment on its way':
    case 'Waiting for payment':
    case 'Payment received, confirming':
    case 'Waiting for the customer to pay':
    case 'Waiting to settle':
    case 'Due':
    case 'Recorded, waiting for confirmation':
    case 'Reversed after a settlement failure':
      return 'pending'
    case 'Payment did not go through':
      return 'failed'
    case 'This payment request has expired':
    case 'Payment window closed':
    case 'Cancelled':
    case 'Closed':
    case 'Nothing owed':
    case 'Refunded':
      return 'expired'
    case 'Under review':
      return 'review'
    case 'Invitation sent':
    case 'Paused':
    case 'Adjusted by agreement':
      return 'info'
    default:
      return 'info'
  }
}

export function Chip({ tone, children }: { tone: ChipTone; children: React.ReactNode }) {
  return <span className={`chip tone-${tone}`}>{children}</span>
}

export function StatusChip({ word }: { word: string }) {
  return <Chip tone={toneForStatusWord(word)}>{word}</Chip>
}
