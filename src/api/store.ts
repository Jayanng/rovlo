// Pointers to the user's own records, kept on this device so the
// app can reopen the relationship, till, and sale it was working
// with. These are pointers only — the records themselves live on
// the service, and the app always re-reads them from there.
const KEYS = {
  relationshipId: 'rovlo.relationshipId',
  tillId: 'rovlo.tillId',
  saleId: 'rovlo.saleId',
  obligationId: 'rovlo.obligationId',
} as const

type PointerKey = keyof typeof KEYS

function readPointer(key: PointerKey): string | null {
  try {
    return window.localStorage.getItem(KEYS[key])
  } catch {
    return null
  }
}

function writePointer(key: PointerKey, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(KEYS[key])
    else window.localStorage.setItem(KEYS[key], value)
  } catch {
    // A browser that blocks storage still runs the app for this visit.
  }
}

export const pointers = {
  getRelationshipId: () => readPointer('relationshipId'),
  setRelationshipId: (value: string | null) => writePointer('relationshipId', value),
  getTillId: () => readPointer('tillId'),
  setTillId: (value: string | null) => writePointer('tillId', value),
  getSaleId: () => readPointer('saleId'),
  setSaleId: (value: string | null) => writePointer('saleId', value),
  getObligationId: () => readPointer('obligationId'),
  setObligationId: (value: string | null) => writePointer('obligationId', value),
}
