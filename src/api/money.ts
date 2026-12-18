import type { Asset } from '../../contract/src/index.ts'

// Money is always whole base units, handled with BigInt. No floating
// point value ever carries money through this app.
export function formatMoney(amountBaseUnits: string, asset: Asset): string {
  const units = BigInt(amountBaseUnits)
  const scale = 10n ** BigInt(asset.decimals)
  const whole = units / scale
  const rest = units % scale
  if (rest === 0n) return `${whole.toString()} ${asset.code}`
  const fraction = rest.toString().padStart(asset.decimals, '0').replace(/0+$/, '')
  return `${whole.toString()}.${fraction} ${asset.code}`
}

export function formatBaseUnits(amountBaseUnits: string, asset: Asset): string {
  return formatMoney(amountBaseUnits, asset)
}

// Figures the service returns without an asset attached are shown
// in base units, plainly, rather than guessed into an asset.
export function formatAmount(amountBaseUnits: string, asset: Asset | null): string {
  return asset ? formatMoney(amountBaseUnits, asset) : `${amountBaseUnits} base units`
}

// Turns a typed amount such as "12.50" into base units for the asset.
// Throws a plain-language error when the amount is not usable.
// Amounts stay greater than 0, except where the caller passes
// allowNothingOwed: only a corrected obligation amount may be 0,
// when nothing is owed any more. Sales, advances, floats, and
// invoices keep the guard.
export function parseAmountToBaseUnits(input: string, asset: Asset, options?: { allowNothingOwed?: boolean }): string {
  const text = input.trim()
  if (!/^\d+(\.\d+)?$/.test(text)) {
    throw new Error('Enter an amount with digits only, and at most one decimal point.')
  }
  const [whole, fraction = ''] = text.split('.')
  if (fraction.length > asset.decimals) {
    throw new Error(`That amount has more decimal places than ${asset.code} allows.`)
  }
  const scaled = BigInt(whole) * 10n ** BigInt(asset.decimals) + BigInt(fraction.padEnd(asset.decimals, '0') || '0')
  if (scaled <= 0n && !options?.allowNothingOwed) throw new Error('Enter an amount greater than 0.')
  return scaled.toString()
}

export function sumBaseUnits(amounts: string[]): string {
  return amounts.reduce((total, amount) => total + BigInt(amount), 0n).toString()
}
