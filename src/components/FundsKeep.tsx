import type { Asset } from '../api/client'
import { formatMoney } from '../api/money'
import { keepExample, recordedSplitReason, wholeUnitsBaseUnits } from '../api/split'
import type { SaleSplit, ShareStateWord, SplitReason } from '../api/split'
import '../fundsKeep.css'

// The shared words and boxes for Funds to always keep, so the
// invite form, the terms change form, the sale preview, and
// the receipt all explain the same split the same way. Every
// figure here is worked by the one split rule in api/split.ts.

// The live example under the Funds to always keep field. It
// updates as the figure is typed, including the hard
// consequence at 10 RVD: a 5 RVD sale creates no supplier
// share and the debt does not fall.
export function KeepExampleBox({
  rawKeep,
  supplierShareBps,
  advanceBaseUnits,
  validationAdvanceBaseUnits,
  asset,
}: {
  rawKeep: string
  supplierShareBps: number
  advanceBaseUnits: string
  validationAdvanceBaseUnits?: string | null
  asset: Asset
}) {
  const example = keepExample({
    rawKeep,
    supplierShareBps,
    advanceBaseUnits,
    validationAdvanceBaseUnits,
    asset,
    formatAdvance: (baseUnits) => formatMoney(baseUnits, asset),
  })
  if (!example.check.ok || example.five === null || example.three === null || example.one === null) {
    return (
      <div className="fk-example fk-bad" role="alert">
        <div className="fk-ex-title">Check this figure</div>
        {example.check.ok ? 'That figure could not be read. Check it and try again.' : example.check.error}
      </div>
    )
  }
  const keep = example.check.baseUnits
  const keepWords = formatMoney(keep, asset)
  const advanceWords = formatMoney(advanceBaseUnits, asset)
  const five = example.five
  const three = example.three
  const one = example.one
  const warn = BigInt(keep) >= BigInt(wholeUnitsBaseUnits(5, asset.decimals))
  return (
    <div className={`fk-example ${warn ? 'fk-warn' : 'fk-good'}`} aria-live="polite">
      <div className="fk-ex-title">What this means, on real sales</div>
      {BigInt(keep) === 0n ? (
        <>
          No sale is protected. Even a <b>{formatMoney(wholeUnitsBaseUnits(1, asset.decimals), asset)}</b> sale
          sends <b>{formatMoney(one.supplierBaseUnits, asset)}</b> to the supplier and the shop keeps{' '}
          <b>{formatMoney(one.keptBaseUnits, asset)}</b>.
        </>
      ) : five.reason === 'protected' ? (
        <>
          Sales of <b>{keepWords} or less create no supplier share</b>. The shop keeps the full amount and the
          debt does not fall. A <b>{formatMoney(wholeUnitsBaseUnits(5, asset.decimals), asset)}</b> sale gives
          the supplier <b>{formatMoney('0', asset)}</b>, the shop keeps{' '}
          <b>{formatMoney(five.keptBaseUnits, asset)}</b>, and a {advanceWords} debt stays <b>{advanceWords}</b>.
          Repayment only starts on sales over {keepWords}.
        </>
      ) : (
        <>
          A <b>{formatMoney(wholeUnitsBaseUnits(5, asset.decimals), asset)}</b> sale sends{' '}
          <b>{formatMoney(five.supplierBaseUnits, asset)}</b> to the supplier, the shop keeps{' '}
          <b>{formatMoney(five.keptBaseUnits, asset)}</b>, and a {advanceWords} debt falls to{' '}
          <b>{formatMoney(five.debtAfterSettlementBaseUnits, asset)}</b> once the share settles. Sales of{' '}
          <b>{keepWords} or less</b> are protected in full: supplier share{' '}
          <b>{formatMoney('0', asset)}</b>, debt unchanged.
          {three.reason !== 'protected' && (
            <>
              {' '}
              A sale just over the line splits on the whole amount, so a{' '}
              <b>{formatMoney(wholeUnitsBaseUnits(3, asset.decimals), asset)}</b> sale sends{' '}
              <b>{formatMoney(three.supplierBaseUnits, asset)}</b> to the supplier and the shop keeps{' '}
              <b>{formatMoney(three.keptBaseUnits, asset)}</b>.
            </>
          )}
        </>
      )}
    </div>
  )
}

export interface SplitWordsInput {
  reason: SplitReason
  amountBaseUnits: string
  supplierBaseUnits: string
  keptBaseUnits: string
  fundsToKeepBaseUnits?: string | null
  debtBeforeBaseUnits?: string | null
  debtAfterSettlementBaseUnits?: string | null
  totalAdvancesConfirmedBaseUnits?: string | null
  stateWord: ShareStateWord | string
  paymentMethod: 'fiber' | 'cash'
  cadenceWords?: string
  asset: Asset
  // Preview words speak before the sale; recorded words speak
  // from the receipt. The figures are the same either way.
  tense: 'preview' | 'recorded'
}

// The plain reason a split came out as it did, with the debt
// figures beside it. Returns null for an ordinary settled
// split with nothing to explain beyond its own rows, unless
// the debt figures are known and worth stating.
export function splitReasonWords(input: SplitWordsInput): { text: string; tone: string } | null {
  const money = (baseUnits: string) => formatMoney(baseUnits, input.asset)
  const amount = money(input.amountBaseUnits)
  const supplier = money(input.supplierBaseUnits)
  const kept = money(input.keptBaseUnits)
  const keep = input.fundsToKeepBaseUnits ? money(input.fundsToKeepBaseUnits) : null
  const debtBefore = input.debtBeforeBaseUnits ? money(input.debtBeforeBaseUnits) : null
  const debtAfter = input.debtAfterSettlementBaseUnits
    ? money(input.debtAfterSettlementBaseUnits)
    : null
  const preview = input.tense === 'preview'

  if (input.reason === 'protected') {
    const keepPart = keep !== null ? ` (${keep})` : ''
    const debtPart =
      debtBefore !== null
        ? preview
          ? `, and the debt stays ${debtBefore}`
          : `, and the debt stays ${debtBefore}`
        : ', and the debt does not fall'
    return {
      tone: 'fk-protected',
      text: preview
        ? `This sale is protected. ${amount} is at or under Funds to always keep${keepPart}, so the supplier share is ${money('0')}, you keep the full amount${debtPart}.`
        : `Sale protected by Funds to always keep${keepPart}. Supplier share is ${money('0')}, you keep the full ${amount}${debtPart}.`,
    }
  }
  if (input.reason === 'rounded') {
    return {
      tone: 'fk-protected',
      text: `The supplier share rounds down to ${money('0')} on a sale this small, so you keep the full ${amount} and the debt does not fall.`,
    }
  }
  if (input.reason === 'nodebt') {
    if (debtBefore !== null && BigInt(input.debtBeforeBaseUnits ?? '0') > 0n) {
      return {
        tone: 'fk-good',
        text: `Earlier shares already cover the advance left, so this sale creates no new supplier share and you keep the full ${amount}. The debt of ${debtBefore} falls as those shares settle.`,
      }
    }
    const noAdvanceRecorded =
      input.totalAdvancesConfirmedBaseUnits !== null &&
      input.totalAdvancesConfirmedBaseUnits !== undefined &&
      BigInt(input.totalAdvancesConfirmedBaseUnits) === 0n
    const advanceRepaid =
      input.totalAdvancesConfirmedBaseUnits !== null &&
      input.totalAdvancesConfirmedBaseUnits !== undefined &&
      BigInt(input.totalAdvancesConfirmedBaseUnits) > 0n
    return {
      tone: 'fk-good',
      text: noAdvanceRecorded
        ? preview
          ? `Nothing owed. No advance is recorded for this relationship, so you keep the full ${amount} and no supplier share is created.`
          : `Nothing owed. No advance was recorded for this relationship, so you keep the full ${amount}.`
        : advanceRepaid
          ? preview
            ? `Nothing owed. The advance is fully repaid, so you keep the full ${amount} and no supplier share is created.`
            : `Nothing owed. The advance is fully repaid, so you keep the full ${amount}.`
          : preview
            ? `Nothing owed. No advance balance is outstanding, so you keep the full ${amount} and no supplier share is created.`
            : `Nothing owed. No advance balance was outstanding, so you keep the full ${amount}.`,
    }
  }
  if (input.reason === 'none' && BigInt(input.supplierBaseUnits) === 0n) {
    return {
      tone: 'fk-good',
      text: `The supplier share on these terms is 0 percent, so you keep the full ${amount} and the debt does not fall.`,
    }
  }
  if (input.reason === 'capped') {
    const clears = debtAfter === null || BigInt(input.debtAfterSettlementBaseUnits ?? '0') === 0n
    const settlePart = clears
      ? input.stateWord === 'Due'
        ? input.paymentMethod === 'cash'
          ? ' The share is Due until you pay it, and the debt clears once it is paid.'
          : ' The share is Due and the debt clears once it settles.'
        : preview
          ? ' The debt clears once the share settles.'
          : ' The debt is clear once the share settles.'
      : ` The debt falls to ${debtAfter} once this share settles, as the shares already recorded settle.`
    return {
      tone: 'fk-good',
      text: `Only ${supplier} of the advance ${preview ? 'is' : 'was'} left uncommitted, so the supplier share stops there. You keep ${kept}.${settlePart}`,
    }
  }
  if (input.reason === 'normal' && BigInt(input.supplierBaseUnits) > 0n) {
    if (input.stateWord === 'Due') {
      const why =
        input.paymentMethod === 'cash'
          ? preview
            ? 'On a cash sale the share is Due until you pay it'
            : 'On a cash sale the share stays Due until you pay it'
          : `Repayment is ${(input.cadenceWords ?? 'on the agreed rhythm').toLowerCase()}, so the share is Due`
      const debtPart =
        debtBefore !== null && debtAfter !== null
          ? ` The debt stays ${debtBefore} for now and falls to ${debtAfter} once the share ${
              input.paymentMethod === 'cash' ? 'is paid' : 'settles'
            }.`
          : ''
      return { tone: 'fk-warn', text: `Supplier share ${supplier} is Due. ${why}.${debtPart}` }
    }
    if (debtBefore !== null && debtAfter !== null) {
      return {
        tone: 'fk-good',
        text: preview
          ? `The share reads Settled once the receiving side confirms it, and the debt falls from ${debtBefore} to ${debtAfter}.`
          : `Supplier share ${supplier} settled. The debt fell from ${debtBefore} to ${debtAfter}.`,
      }
    }
    return null
  }
  return null
}

export function SplitReasonLine(props: SplitWordsInput) {
  const words = splitReasonWords(props)
  if (words === null) return null
  return (
    <p className={`fk-reason ${words.tone}`} role="status">
      {words.text}
    </p>
  )
}

// The 5 unit example in words, for terms rows read by either
// side: what the shop keeps, what the supplier share is, and
// whether the sale is protected, capped, or ordinary.
export function fiveExampleWords(split: SaleSplit, asset: Asset): string {
  const kept = formatMoney(split.keptBaseUnits, asset)
  const supplier = formatMoney(split.supplierBaseUnits, asset)
  if (split.reason === 'protected') {
    return `Shop keeps the full ${kept}, supplier share ${supplier}. This sale is protected`
  }
  if (split.reason === 'capped') {
    return `Shop keeps ${kept}, supplier share ${supplier}, all the advance left`
  }
  if (split.reason === 'nodebt') {
    return BigInt(split.debtAfterSettlementBaseUnits) > 0n
      ? `Shop keeps the full ${kept}, supplier share ${supplier}. Earlier shares cover the advance left`
      : `Shop keeps the full ${kept}, supplier share ${supplier}. Nothing is owed`
  }
  if (split.reason === 'none') {
    return `Shop keeps the full ${kept}, supplier share ${supplier}. The supplier share is 0 percent`
  }
  return `Shop keeps ${kept}, supplier share ${supplier}`
}

// The reason and debt rows for a recorded sale, read from the
// split snapshot on the record when it carries one. A sale
// made under older terms keeps its own explanation: the Funds
// to always keep it was made under is named only when the
// record carries it, or when the sale still sits at or under
// the current figure, never guessed from newer terms.
export function recordedReceiptWords(input: {
  amountBaseUnits: string
  supplierBaseUnits: string
  state: string
  stateWord: string
  paymentMethod: 'fiber' | 'cash'
  cadenceWords?: string
  asset: Asset
  snapshot: {
    reason: SplitReason | null
    fundsToKeepBaseUnits: string | null
    debtBeforeBaseUnits: string | null
    debtAfterSettlementBaseUnits: string | null
  }
  currentFundsToKeepBaseUnits?: string | null
  totalAdvancesConfirmedBaseUnits?: string | null
}): { words: { text: string; tone: string } | null; debtRows: { label: string; value: string }[] } {
  const reason = recordedSplitReason({
    amountBaseUnits: input.amountBaseUnits,
    supplierBaseUnits: input.supplierBaseUnits,
    state: input.state,
    snapshot: { ...input.snapshot, supplierShareBps: null },
    currentFundsToKeepBaseUnits: input.currentFundsToKeepBaseUnits,
  })
  const snapshotKeep = input.snapshot.fundsToKeepBaseUnits
  const currentKeep = input.currentFundsToKeepBaseUnits ?? null
  const keepForWords =
    snapshotKeep ??
    (currentKeep !== null && BigInt(input.amountBaseUnits) <= BigInt(currentKeep) ? currentKeep : null)
  const words = splitReasonWords({
    reason,
    amountBaseUnits: input.amountBaseUnits,
    supplierBaseUnits: input.supplierBaseUnits,
    keptBaseUnits: (BigInt(input.amountBaseUnits) - BigInt(input.supplierBaseUnits)).toString(),
    fundsToKeepBaseUnits: keepForWords,
    debtBeforeBaseUnits: input.snapshot.debtBeforeBaseUnits,
    debtAfterSettlementBaseUnits: input.snapshot.debtAfterSettlementBaseUnits,
    totalAdvancesConfirmedBaseUnits: input.totalAdvancesConfirmedBaseUnits,
    stateWord: input.stateWord,
    paymentMethod: input.paymentMethod,
    cadenceWords: input.cadenceWords,
    asset: input.asset,
    tense: 'recorded',
  })
  const debtRows: { label: string; value: string }[] = []
  const waiting = input.state === 'Due' || input.state === 'Pending'
  if (input.snapshot.debtBeforeBaseUnits !== null && input.snapshot.debtAfterSettlementBaseUnits !== null) {
    debtRows.push({
      label: 'Debt after this sale',
      value: formatMoney(
        waiting ? input.snapshot.debtBeforeBaseUnits : input.snapshot.debtAfterSettlementBaseUnits,
        input.asset,
      ),
    })
    if (waiting) {
      debtRows.push({
        label: 'Debt after the share settles',
        value: formatMoney(input.snapshot.debtAfterSettlementBaseUnits, input.asset),
      })
    }
  }
  return { words, debtRows }
}
