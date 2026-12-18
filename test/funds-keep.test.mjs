import assert from 'node:assert/strict'
import test from 'node:test'
import {
  baseUnitsToField,
  checkFundsToKeep,
  DEFAULT_FUNDS_TO_KEEP,
  fiveUnitExample,
  keepExample,
  normalizeTermsProposalState,
  readSplitSnapshot,
  readTermsProposals,
  recordedSplitReason,
  shareStateWord,
  splitSale,
  termsProposalExpired,
  termsProposalExpiresAt,
  termsProposalStateWords,
  unwrapTermsProposal,
  uncommittedBaseUnits,
  wholeUnitsBaseUnits,
} from '../src/api/split.ts'

const RVD = { code: 'RVD', decimals: 8 }
const units = (value) => {
  const [whole, fraction = ''] = String(value).split('.')
  return (BigInt(whole) * 100000000n + BigInt(fraction.padEnd(8, '0') || '0')).toString()
}
const split = (amount, keep, debt, shareBps = 6000) =>
  splitSale({
    amountBaseUnits: units(amount),
    fundsToKeepBaseUnits: units(keep),
    supplierShareBps: shareBps,
    debtBaseUnits: units(debt),
    decimals: 8,
  })

test('the invite default is 2, not 10', () => {
  assert.equal(DEFAULT_FUNDS_TO_KEEP, '2')
})

test('normal sale: debt 100, keep 2, sale 5, share 60 percent', () => {
  const result = split(5, 2, 100)
  assert.equal(result.reason, 'normal')
  assert.equal(result.supplierBaseUnits, units(3))
  assert.equal(result.keptBaseUnits, units(2))
  assert.equal(result.debtAfterSettlementBaseUnits, units(97))
})

test('protected sales at and under Funds to always keep', () => {
  for (const amount of [2, 1]) {
    const result = split(amount, 2, 100)
    assert.equal(result.reason, 'protected')
    assert.equal(result.supplierBaseUnits, '0')
    assert.equal(result.keptBaseUnits, units(amount))
    assert.equal(result.debtAfterSettlementBaseUnits, units(100))
  }
})

test('share capped by the debt left: debt 1, sale 5', () => {
  const result = split(5, 2, 1)
  assert.equal(result.reason, 'capped')
  assert.equal(result.supplierBaseUnits, units(1))
  assert.equal(result.keptBaseUnits, units(4))
  assert.equal(result.debtAfterSettlementBaseUnits, '0')
})

test('no debt: nothing owed, shop keeps the full sale', () => {
  const result = split(5, 2, 0)
  assert.equal(result.reason, 'nodebt')
  assert.equal(result.supplierBaseUnits, '0')
  assert.equal(result.keptBaseUnits, units(5))
  assert.equal(result.debtAfterSettlementBaseUnits, '0')
})

test('old terms: keep 10 protects a 5 and a 10 sale in full', () => {
  for (const amount of [5, 10]) {
    const result = split(amount, 10, 100)
    assert.equal(result.reason, 'protected')
    assert.equal(result.supplierBaseUnits, '0')
    assert.equal(result.keptBaseUnits, units(amount))
    assert.equal(result.debtAfterSettlementBaseUnits, units(100))
  }
})

test('keep 0 protects no sale', () => {
  const result = split(5, 0, 100)
  assert.equal(result.reason, 'normal')
  assert.equal(result.supplierBaseUnits, units(3))
  assert.equal(result.keptBaseUnits, units(2))
})

test('threshold, not floor: sale 3 over keep 2 splits on the whole amount', () => {
  const result = split(3, 2, 100)
  assert.equal(result.supplierBaseUnits, units('1.8'))
  assert.equal(result.keptBaseUnits, units('1.2'))
  assert.equal(result.debtAfterSettlementBaseUnits, units('98.2'))
})

test('supplier share rounds down to the nearest 0.001, remainder stays with the shop', () => {
  const result = split('3.33', 2, 100)
  assert.equal(result.supplierBaseUnits, units('1.998'))
  assert.equal(result.keptBaseUnits, units('1.332'))
  assert.equal(result.debtAfterSettlementBaseUnits, units('98.002'))
  const small = split('2.001', 2, 100)
  assert.equal(small.supplierBaseUnits, units('1.2'))
  assert.equal(small.keptBaseUnits, units('0.801'))
})

test('empty amount splits nothing', () => {
  const result = split(0, 2, 100)
  assert.equal(result.reason, 'none')
  assert.equal(result.supplierBaseUnits, '0')
  assert.equal(result.debtAfterSettlementBaseUnits, units(100))
})

test('Funds to always keep validation refuses empty, words, negative, precision, over advance', () => {
  const advance = units(100)
  const format = (baseUnits) => `${Number(BigInt(baseUnits) / 100000000n)} RVD`
  assert.match(checkFundsToKeep('', RVD, advance, format).error, /Enter Funds to always keep/)
  assert.match(checkFundsToKeep('   ', RVD, advance, format).error, /Type 0 to protect no sale/)
  assert.match(checkFundsToKeep('two', RVD, advance, format).error, /is a number, like 2 or 2\.5/)
  assert.match(checkFundsToKeep('2 RVD', RVD, advance, format).error, /Letters and symbols/)
  assert.match(checkFundsToKeep('-1', RVD, advance, format).error, /cannot be under 0/)
  assert.match(checkFundsToKeep('2.555', RVD, advance, format).error, /at most two decimal places/)
  assert.match(checkFundsToKeep('101', RVD, advance, format).error, /larger than the 100 RVD advance/)
  assert.equal(checkFundsToKeep('0', RVD, advance, format).baseUnits, '0')
  assert.equal(checkFundsToKeep('2', RVD, advance, format).baseUnits, units(2))
  assert.equal(checkFundsToKeep('2.50', RVD, advance, format).baseUnits, units('2.5'))
  assert.equal(checkFundsToKeep('100', RVD, advance, format).baseUnits, units(100))
  assert.equal(checkFundsToKeep('10', RVD, null, format).ok, true)
})

test('live example at 10 warns, at 2 splits 3 and 2, at 0 protects nothing', () => {
  const at10 = keepExample({
    rawKeep: '10',
    supplierShareBps: 6000,
    advanceBaseUnits: units(100),
    asset: RVD,
  })
  assert.equal(at10.five.reason, 'protected')
  assert.equal(at10.five.supplierBaseUnits, '0')
  const at2 = keepExample({
    rawKeep: '2',
    supplierShareBps: 6000,
    advanceBaseUnits: units(100),
    asset: RVD,
  })
  assert.equal(at2.five.supplierBaseUnits, units(3))
  assert.equal(at2.five.keptBaseUnits, units(2))
  assert.equal(at2.three.supplierBaseUnits, units('1.8'))
  const at0 = keepExample({
    rawKeep: '0',
    supplierShareBps: 6000,
    advanceBaseUnits: units(100),
    asset: RVD,
  })
  assert.equal(at0.one.supplierBaseUnits, units('0.6'))
  const bad = keepExample({
    rawKeep: '',
    supplierShareBps: 6000,
    advanceBaseUnits: units(100),
    asset: RVD,
  })
  assert.equal(bad.check.ok, false)
  assert.equal(bad.five, null)
})

test('five unit example is capped by the advance left', () => {
  const capped = fiveUnitExample({
    fundsToKeepBaseUnits: units(2),
    supplierShareBps: 6000,
    capBaseUnits: units(1),
    decimals: 8,
  })
  assert.equal(capped.reason, 'capped')
  assert.equal(capped.supplierBaseUnits, units(1))
  const protectedFive = fiveUnitExample({
    fundsToKeepBaseUnits: units(10),
    supplierShareBps: 6000,
    capBaseUnits: units(100),
    decimals: 8,
  })
  assert.equal(protectedFive.reason, 'protected')
  assert.equal(protectedFive.supplierBaseUnits, '0')
})

test('share state by method and rhythm: per-sale code Settled, cash and slower rhythms Due', () => {
  const share = units(3)
  assert.equal(
    shareStateWord({ supplierBaseUnits: share, paymentMethod: 'fiber', cadence: 'per_sale' }),
    'Settled',
  )
  for (const cadence of ['end_of_day', 'weekly', 'invoice_due_date']) {
    assert.equal(
      shareStateWord({ supplierBaseUnits: share, paymentMethod: 'fiber', cadence }),
      'Due',
      cadence,
    )
  }
  assert.equal(
    shareStateWord({ supplierBaseUnits: share, paymentMethod: 'cash', cadence: 'per_sale' }),
    'Due',
  )
  assert.equal(
    shareStateWord({ supplierBaseUnits: '0', paymentMethod: 'fiber', cadence: 'per_sale' }),
    'Nothing owed',
  )
  assert.equal(
    shareStateWord({ supplierBaseUnits: '0', paymentMethod: 'cash', cadence: 'weekly' }),
    'Nothing owed',
  )
})

test('split snapshot reads the recorded reason and debt figures', () => {
  const snapshot = readSplitSnapshot({
    amountBaseUnits: units(5),
    obligation: {
      amountBaseUnits: '0',
      state: 'Waived',
      splitReason: 'protected',
      floatProtectionBaseUnits: units(10),
      debtBeforeBaseUnits: units(100),
      debtAfterSettlementBaseUnits: units(100),
    },
  })
  assert.equal(snapshot.reason, 'protected')
  assert.equal(snapshot.fundsToKeepBaseUnits, units(10))
  assert.equal(snapshot.debtBeforeBaseUnits, units(100))
  assert.equal(snapshot.debtAfterSettlementBaseUnits, units(100))
})

test('an old protected sale keeps its explanation after terms change to 2', () => {
  const reason = recordedSplitReason({
    amountBaseUnits: units(5),
    supplierBaseUnits: '0',
    state: 'Waived',
    snapshot: {
      reason: null,
      fundsToKeepBaseUnits: null,
      debtBeforeBaseUnits: null,
      debtAfterSettlementBaseUnits: null,
      supplierShareBps: null,
    },
    currentFundsToKeepBaseUnits: units(2),
  })
  assert.equal(reason, 'protected')
})

test('recorded reason from snapshot: nodebt and capped', () => {
  assert.equal(
    recordedSplitReason({
      amountBaseUnits: units(5),
      supplierBaseUnits: '0',
      state: 'Waived',
      snapshot: {
        reason: 'no_debt',
        fundsToKeepBaseUnits: units(2),
        debtBeforeBaseUnits: '0',
        debtAfterSettlementBaseUnits: '0',
        supplierShareBps: 6000,
      },
    }),
    'nodebt',
  )
  assert.equal(
    recordedSplitReason({
      amountBaseUnits: units(5),
      supplierBaseUnits: units(1),
      state: 'Settled',
      snapshot: {
        reason: null,
        fundsToKeepBaseUnits: units(2),
        debtBeforeBaseUnits: units(1),
        debtAfterSettlementBaseUnits: '0',
        supplierShareBps: 6000,
      },
    }),
    'capped',
  )
})

test('terms proposal states and words cover waiting, applied, declined, expired, replaced', () => {
  assert.equal(normalizeTermsProposalState('pending'), 'waiting')
  assert.equal(normalizeTermsProposalState('applied'), 'applied')
  assert.equal(normalizeTermsProposalState('declined'), 'declined')
  assert.equal(normalizeTermsProposalState('expired'), 'expired')
  assert.equal(normalizeTermsProposalState('superseded'), 'replaced')
  assert.equal(termsProposalStateWords('waiting'), 'Waiting for confirmation')
  assert.equal(termsProposalStateWords('applied'), 'Confirmed by both sides')
  assert.equal(termsProposalStateWords('declined'), 'Declined')
  assert.equal(termsProposalStateWords('expired'), 'Expired')
  assert.equal(termsProposalStateWords('replaced'), 'Replaced')
})

test('proposal answers unwrap, and history stays readable after the waiting slot clears', () => {
  const terms = {
    cadence: 'per_sale',
    supplierShareBps: 6000,
    floatProtectionBaseUnits: units(2),
    graceDays: 1,
    disputeWindowHours: 48,
  }
  const waiting = { id: 'p2', terms, status: 'pending', createdAt: '2026-12-17T00:00:00.000Z' }
  const replaced = { id: 'p1', terms, status: 'superseded', createdAt: '2026-12-16T00:00:00.000Z' }
  assert.equal(unwrapTermsProposal(waiting).id, 'p2')
  assert.equal(unwrapTermsProposal({ proposal: waiting, relationship: {} }).id, 'p2')
  assert.equal(unwrapTermsProposal({ termsProposal: waiting }).id, 'p2')
  assert.equal(unwrapTermsProposal({ relationship: {} }), null)
  const all = readTermsProposals({
    pendingTermsProposal: waiting,
    latestTermsProposal: replaced,
    termsProposalHistory: [replaced, waiting],
  })
  assert.deepEqual(
    all.map((item) => item.id),
    ['p1', 'p2'],
    'history reads oldest first, replaced before the waiting proposal',
  )
})

test('a waiting proposal expires after its open time', () => {
  const proposal = { status: 'pending', createdAt: '2026-12-17T00:00:00.000Z' }
  assert.equal(termsProposalExpiresAt(proposal), '2026-12-24T00:00:00.000Z')
  assert.equal(termsProposalExpired(proposal, Date.parse('2026-12-23T00:00:00.000Z')), false)
  assert.equal(termsProposalExpired(proposal, Date.parse('2026-12-24T00:00:01.000Z')), true)
  assert.equal(
    termsProposalExpired(
      { status: 'pending', createdAt: '2026-12-17T00:00:00.000Z', expiresAt: '2026-12-20T00:00:00.000Z' },
      Date.parse('2026-12-21T00:00:00.000Z'),
    ),
    true,
  )
  assert.equal(
    termsProposalExpired({ status: 'applied', createdAt: '2026-12-17T00:00:00.000Z' }, Date.parse('2027-01-01T00:00:00.000Z')),
    false,
  )
})

test('base units back to a form field figure', () => {
  assert.equal(baseUnitsToField(units(10), 8), '10')
  assert.equal(baseUnitsToField(units('2.5'), 8), '2.5')
  assert.equal(baseUnitsToField('0', 8), '0')
  assert.equal(wholeUnitsBaseUnits(5, 8), units(5))
})

test('preview cap is the uncommitted advance, debt figures stay the debt still open', () => {
  const result = splitSale({
    amountBaseUnits: units(5),
    fundsToKeepBaseUnits: units(2),
    supplierShareBps: 6000,
    debtBaseUnits: units(100),
    capBaseUnits: units(1),
    decimals: 8,
  })
  assert.equal(result.reason, 'capped')
  assert.equal(result.supplierBaseUnits, units(1))
  assert.equal(result.keptBaseUnits, units(4))
  assert.equal(result.debtAfterSettlementBaseUnits, units(99))
  const committed = splitSale({
    amountBaseUnits: units(5),
    fundsToKeepBaseUnits: units(2),
    supplierShareBps: 6000,
    debtBaseUnits: units(100),
    capBaseUnits: '0',
    decimals: 8,
  })
  assert.equal(committed.reason, 'nodebt')
  assert.equal(committed.debtAfterSettlementBaseUnits, units(100), 'Due shares still hold the debt open')
  assert.equal(
    uncommittedBaseUnits({ totalAdvancesConfirmed: units(100), totalObligations: units(99) }),
    units(1),
  )
  assert.equal(
    uncommittedBaseUnits({ totalAdvancesConfirmed: units(100), totalObligations: units(100) }),
    '0',
  )
})

test('zero supplier share and no-debt protected sale give the recorded reasons', () => {
  assert.equal(split(5, 2, 100, 0).reason, 'none')
  assert.equal(split(5, 2, 100, 0).supplierBaseUnits, '0')
  assert.equal(split(1, 2, 0).reason, 'nodebt', 'no advance left is named before protected, as recorded')
})

test('a proposal with null expiry carries no expiry and never expires', () => {
  const old = { status: 'pending', createdAt: '2026-11-01T00:00:00.000Z', expiresAt: null }
  assert.equal(termsProposalExpiresAt(old), null)
  assert.equal(termsProposalExpired(old, Date.parse('2027-01-01T00:00:00.000Z')), false)
})
