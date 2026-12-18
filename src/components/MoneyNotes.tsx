// Plain words the app states once per money screen, and wherever
// Rovlo Dollar is first explained on a screen.
export const TESTNET_NOTE = 'Testnet trial. Amounts are trial units.'

export const RVD_EXPLAINER =
  'Rovlo Dollar is the testnet unit Rovlo uses for stable pricing during this trial period. It has no cash value outside the trial.'

export function TestnetNote() {
  return <p className="testnet-note">{TESTNET_NOTE}</p>
}
