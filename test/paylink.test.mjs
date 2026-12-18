import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CLAIM_UNKNOWN_WORDS,
  LONG_REQUEST_TIMEOUT_MS,
  NothingSentError,
  claimCoverChoice,
  closeConfirmationAllowed,
  gatheringChoice,
  incompletePaymentAction,
  legacyFundingMoveAllowed,
  parseCustomerTenantMap,
  pendingTenantAdoption,
  storedFeeInvoiceUsable,
  acceptanceFailureWords,
  acceptanceReissueDue,
  balanceAfterExact,
  canRetryOnFreshChannel,
  cannotStartPaymentWords,
  channelReadFailedWords,
  checkingReconcileAction,
  countdownWords,
  createAcceptanceIssuer,
  freshClaimCovers,
  isInsufficientSpendableRefusal,
  isNothingSentError,
  isOwnReserve,
  normalizeClaimState,
  normalizeCustomerClaim,
  normalizeCustomerSession,
  normalizePayLink,
  normalizePayLinkFeeCover,
  normalizePayLinkStatus,
  payLinkUrl,
  makeReadyAmounts,
  makeReadyCkbPlan,
  plannedReadyBaseUnits,
  pollClaimAfterUnknown,
  pollReadyChannels,
  readyNeededBaseUnits,
  shouldResumeChecking,
  terminalPayLinkView,
} from '../src/api/paylink.ts'
import { shouldShowSaleConfirmation } from '../src/api/saleConfirmation.ts'
import { retryRefusalWords, settlementWaitingWords } from '../src/api/split.ts'
import {
  addUdtChangeOutput,
  completeFeeAbsorbingSmallExcess,
  plainChangeMinimum,
  udtChangeAmount,
} from '../src/api/udtChange.ts'

const RVD = 100000000n

test('pay link url is the public link, token encoded', () => {
  assert.equal(payLinkUrl('abc 123'), 'https://rovlo-app.vercel.app/#/pay/abc%20123')
})

test('ready headroom carries the fee first and Rovlo covers it back exact', () => {
  assert.equal(readyNeededBaseUnits(5n * RVD), 5n * RVD + 2500000n, 'starting ready balance carries sale plus exact fee headroom')
  assert.equal(readyNeededBaseUnits(15n * RVD), 15n * RVD + 7500000n)
  assert.equal(readyNeededBaseUnits(100n * RVD), 100n * RVD + 50000000n)
  assert.equal(readyNeededBaseUnits(200n * RVD), 201n * RVD)
  assert.equal(readyNeededBaseUnits(201n * RVD), 202n * RVD)
  assert.equal(balanceAfterExact(20n * RVD, 5n * RVD), 15n * RVD, 'after the fee returns, before minus shop amount exactly')
  assert.equal(20n * RVD - balanceAfterExact(20n * RVD, 5n * RVD), 5n * RVD)
  const fee = 2500000n
  assert.equal(20n * RVD - 5n * RVD - fee + fee, balanceAfterExact(20n * RVD, 5n * RVD))
})

test('a fresh claim can start at most 99.50248756 RVD', () => {
  assert.equal(freshClaimCovers(9950248756n), true)
  assert.equal(freshClaimCovers(9950248757n), false)
  assert.equal(freshClaimCovers(100n * RVD), false)
  assert.equal(freshClaimCovers(101n * RVD), false)
})

test('status words normalise, checking never reads paid', () => {
  assert.equal(normalizePayLinkStatus('waiting'), 'waiting')
  assert.equal(normalizePayLinkStatus('opened'), 'opened')
  assert.equal(normalizePayLinkStatus('reserved'), 'reserved')
  assert.equal(normalizePayLinkStatus('checking'), 'checking')
  assert.equal(normalizePayLinkStatus('paid'), 'paid')
  assert.equal(normalizePayLinkStatus('expired'), 'expired')
  assert.equal(normalizePayLinkStatus('cancelled'), 'cancelled')
  assert.equal(normalizePayLinkStatus('something-else'), 'waiting')
  assert.equal(normalizePayLinkStatus(null), 'waiting')
})

test('pay answer normalises the exact customer view', () => {
  const view = normalizePayLink({
    shopName: 'Link Shop',
    tillLabel: 'Front till',
    description: 'Rice',
    amountBaseUnits: '500000000',
    asset: { code: 'RVD', decimals: 8, udtTypeScript: { codeHash: '0x25c2', hashType: 'type', args: '0x3317' } },
    status: 'reserved',
    opened: true,
    openedAt: '2026-12-17T00:50:00.000Z',
    expiresAt: '2026-12-17T01:45:00.000Z',
    paidAt: null,
    proofHash: null,
    invoice: 'fibt1example',
    paymentHash: '0xabc',
    paymentFeeCapBaseUnits: '2500000',
    feeCover: { bearer: 'rovlo', capBaseUnits: '2500000' },
    reservationExpiresAt: '2026-12-17T00:52:00.000Z',
    trialClaim: {
      amountRvdBaseUnits: '10000000000',
      amountCkbBaseUnits: '17000000000',
      freshWalletMaxClearBaseUnits: '9950248756',
    },
  })
  assert.equal(view.shopName, 'Link Shop')
  assert.equal(view.description, 'Rice')
  assert.equal(view.amountBaseUnits, '500000000')
  assert.equal(view.assetCode, 'RVD')
  assert.equal(view.status, 'reserved')
  assert.equal(view.opened, true)
  assert.equal(view.invoicePaymentHash, '0xabc')
  assert.equal(view.proofHash, null)
  assert.equal(view.paymentFeeCapBaseUnits, '2500000')
  assert.deepEqual(view.feeCover, { bearer: 'rovlo', capBaseUnits: '2500000' })
  assert.equal(view.reservationExpiresAt, '2026-12-17T00:52:00.000Z')
  assert.equal(view.trialClaim.freshWalletMaxClearBaseUnits, '9950248756')

  const paid = normalizePayLink({
    shopName: 'Link Shop',
    tillLabel: 'Front till',
    description: null,
    amountBaseUnits: '500000000',
    asset: { code: 'RVD', decimals: 8 },
    status: 'paid',
    opened: true,
    openedAt: '2026-12-17T00:50:00.000Z',
    expiresAt: '2026-12-17T01:45:00.000Z',
    paidAt: '2026-12-17T00:55:00.000Z',
    proofHash: '0xproof',
    invoice: null,
    paymentHash: null,
    paymentFeeCapBaseUnits: '2500000',
    reservationExpiresAt: null,
    trialClaim: {
      amountRvdBaseUnits: '10000000000',
      amountCkbBaseUnits: '17000000000',
      freshWalletMaxClearBaseUnits: '9950248756',
    },
  })
  assert.equal(paid.status, 'paid')
  assert.equal(paid.proofHash, '0xproof')
  assert.equal(paid.invoice, null)
  assert.equal(paid.paymentHash, null)
})

test('customer session and claim answers normalise the exact shapes', () => {
  const session = normalizeCustomerSession(
    {
      token: 'rvc_tok',
      tokenExpiresAt: '2027-01-16T00:00:00.000Z',
      wallet: { address: 'ckt1example', signType: 'EvmPersonal', walletName: 'Rabby' },
      claim: {
        status: 'available',
        canClaim: true,
        serviceAvailable: true,
        amountRvdBaseUnits: '10000000000',
        amountCkbBaseUnits: '17000000000',
        freshWalletMaxClearBaseUnits: '9950248756',
        txHash: null,
        explorerUrl: null,
        claimedAt: null,
        nextClaimAt: null,
      },
      tenant: null,
    },
    'ckt1fallback',
  )
  assert.equal(session.token, 'rvc_tok')
  assert.equal(session.address, 'ckt1example')
  assert.equal(session.expiresAt, '2027-01-16T00:00:00.000Z')
  assert.equal(session.claim.available, true)
  assert.equal(session.claim.serviceAvailable, true)

  const claim = normalizeCustomerClaim(
    {
      wallet: { address: 'ckt1example', signType: 'JoyId', walletName: 'JoyID' },
      claim: {
        status: 'sent',
        canClaim: false,
        serviceAvailable: true,
        amountRvdBaseUnits: '10000000000',
        amountCkbBaseUnits: '17000000000',
        freshWalletMaxClearBaseUnits: '9950248756',
        txHash: '0x1',
        explorerUrl: 'https://example.invalid/transaction/0x1',
        claimedAt: '2026-12-17T00:00:00.000Z',
        nextClaimAt: '2026-12-18T00:00:00.000Z',
      },
      tenant: null,
    },
    'ckt1example',
  )
  assert.equal(claim.status, 'sent')
  assert.equal(claim.available, false)
  assert.equal(claim.txHash, '0x1')
  assert.equal(claim.amountRvdBaseUnits, '10000000000')
  assert.equal(claim.amountCkbBaseUnits, '17000000000')
  assert.equal(claim.nextClaimAt, '2026-12-18T00:00:00.000Z')
})

test('claim state reads availability and next claim time', () => {
  assert.deepEqual(
    normalizeClaimState({
      wallet: { address: 'ckt1example', signType: 'JoyId', walletName: 'JoyID' },
      claim: {
        status: 'sent',
        canClaim: false,
        serviceAvailable: true,
        txHash: null,
        explorerUrl: null,
        claimedAt: null,
        nextClaimAt: '2999-01-01T00:00:00.000Z',
      },
      tenant: null,
    }),
    {
      tenantId: null,
      status: 'sent',
      available: false,
      serviceAvailable: true,
      nextClaimAt: '2999-01-01T00:00:00.000Z',
      txHash: null,
      explorerUrl: null,
      claimedAt: null,
    },
  )
  assert.equal(normalizeClaimState({}).available, null)
})

test('countdown words count down and stop at zero', () => {
  const start = Date.parse('2026-12-17T00:00:00.000Z')
  assert.equal(countdownWords('2026-12-17T00:14:32.000Z', start), '14:32')
  assert.equal(countdownWords('2026-12-17T01:00:00.000Z', start), '60:00')
  assert.equal(countdownWords('2026-12-16T23:59:00.000Z', start), '0:00')
  assert.equal(countdownWords(null, start), null)
})

test('fee cover answer normalises exact fee and covered state', () => {
  assert.deepEqual(
    normalizePayLinkFeeCover({
      status: 'covered',
      saleAmountBaseUnits: '500000000',
      feeBaseUnits: '2500000',
      capBaseUnits: '2500000',
      bearer: 'rovlo',
      paymentHash: '0xabc',
      reimbursementPaymentHash: '0xdef',
      coveredAt: '2026-12-17T00:56:00.000Z',
    }),
    {
      status: 'covered',
      saleAmountBaseUnits: '500000000',
      feeBaseUnits: '2500000',
      capBaseUnits: '2500000',
      bearer: 'rovlo',
      paymentHash: '0xabc',
      reimbursementPaymentHash: '0xdef',
      coveredAt: '2026-12-17T00:56:00.000Z',
    },
  )
  assert.equal(normalizePayLinkFeeCover({ status: 'surprise' }).status, 'unavailable')
})

test('only the exact balance refusal from a cached pick can try a fresh channel', () => {
  const refusal = Object.assign(new Error('Insufficient spendable channel balance'), {
    name: 'FiberLspError',
    code: 'INVALID_ARGUMENT',
  })
  assert.equal(canRetryOnFreshChannel(refusal, true), true)
  // A pick already read fresh earns no second try.
  assert.equal(canRetryOnFreshChannel(refusal, false), false)
  // Near misses never count: wrong code, wrong name, longer
  // message, or a plain error carrying the same words.
  assert.equal(
    canRetryOnFreshChannel({ ...refusal, name: 'FiberLspError', code: 'CONFLICT', message: refusal.message }, true),
    false,
  )
  assert.equal(
    canRetryOnFreshChannel({ name: 'RpcError', code: 'INVALID_ARGUMENT', message: refusal.message }, true),
    false,
  )
  assert.equal(
    canRetryOnFreshChannel(
      { name: 'FiberLspError', code: 'INVALID_ARGUMENT', message: 'Insufficient spendable channel balance.' },
      true,
    ),
    false,
  )
  assert.equal(canRetryOnFreshChannel(new Error('Insufficient spendable channel balance'), true), false)
})

test('errors that could come after a send never try again', () => {
  const afterSend = [
    { name: 'FiberLspError', code: 'UNKNOWN_OUTCOME', message: 'Payment outcome is unknown' },
    { name: 'FiberLspError', code: 'NETWORK', message: 'Connection lost' },
    { name: 'RpcError', code: 'RPC', message: 'Insufficient spendable channel balance' },
    { name: 'FiberLspError', code: 'CONFLICT', message: 'This invoice already has a payment record; query its payment hash' },
    { name: 'FiberLspError', code: 'REJECTED', message: 'Payment was refused' },
    new Error('send_payment failed'),
    'Insufficient spendable channel balance',
    null,
    undefined,
  ]
  for (const error of afterSend) {
    assert.equal(canRetryOnFreshChannel(error, true), false)
  }
})


test('a paid sale restored on Record a sale does not reopen its receipt popup', () => {
  assert.equal(
    shouldShowSaleConfirmation({
      saleId: 'sale_old',
      saleStatus: 'Paid',
      progressSaleId: null,
      shownSaleIds: new Set(),
      dismissedSaleIds: new Set(),
    }),
    false,
  )
  assert.equal(
    shouldShowSaleConfirmation({
      saleId: 'sale_old',
      saleStatus: 'Paid',
      progressSaleId: 'sale_new',
      shownSaleIds: new Set(),
      dismissedSaleIds: new Set(),
    }),
    false,
  )
})

test('the sale started this visit shows its payment confirmation once', () => {
  const base = {
    saleId: 'sale_new',
    saleStatus: 'Paid',
    progressSaleId: 'sale_new',
    shownSaleIds: new Set(),
    dismissedSaleIds: new Set(),
  }
  assert.equal(shouldShowSaleConfirmation(base), true)
  assert.equal(
    shouldShowSaleConfirmation({ ...base, shownSaleIds: new Set(['sale_new']) }),
    false,
  )
  assert.equal(
    shouldShowSaleConfirmation({ ...base, dismissedSaleIds: new Set(['sale_new']) }),
    false,
  )
  assert.equal(shouldShowSaleConfirmation({ ...base, saleStatus: 'AwaitingPayment' }), false)
})

test('a 100 RVD claim cell moving 16 ready returns 84 change to the wallet', async () => {
  assert.equal(udtChangeAmount(100n * RVD, 16n * RVD), 84n * RVD)
  assert.equal(udtChangeAmount(16n * RVD, 16n * RVD), 0n)
  assert.equal(udtChangeAmount(10n * RVD, 16n * RVD), 0n)
  const outputs = []
  const tx = {
    getInputsUdtBalance: async () => 100n * RVD,
    getOutputsUdtBalance: () => 16n * RVD,
    addOutput: (output, data) => outputs.push({ output, data }),
  }
  const signer = {
    client: {},
    getRecommendedAddressObj: async () => ({ script: 'wallet-lock' }),
  }
  const change = await addUdtChangeOutput(tx, signer, 'rvd-type')
  assert.equal(change, 84n * RVD)
  assert.equal(outputs.length, 1)
  assert.equal(outputs[0].output.lock, 'wallet-lock')
  assert.equal(outputs[0].output.type, 'rvd-type')
  // 84 RVD as little-endian u128.
  assert.equal(outputs[0].data, '0x00d4adf4010000000000000000000000')
})

test('exact UDT inputs add no change output', async () => {
  const outputs = []
  const tx = {
    getInputsUdtBalance: async () => 16n * RVD,
    getOutputsUdtBalance: () => 16n * RVD,
    addOutput: (output, data) => outputs.push({ output, data }),
  }
  const signer = {
    client: {},
    getRecommendedAddressObj: async () => ({ script: 'wallet-lock' }),
  }
  assert.equal(await addUdtChangeOutput(tx, signer, 'rvd-type'), 0n)
  assert.equal(outputs.length, 0)
})

test('fresh claim transfer builds through fee completion, change returns 84', async () => {
  const ccc = await import('@ckb-ccc/core')
  const lock = ccc.Script.from({
    codeHash: `0x${'11'.repeat(32)}`,
    hashType: 'type',
    args: `0x${'22'.repeat(20)}`,
  })
  const fundingLock = ccc.Script.from({
    codeHash: `0x${'11'.repeat(32)}`,
    hashType: 'type',
    args: `0x${'33'.repeat(20)}`,
  })
  const type = ccc.Script.from({
    codeHash: `0x${'44'.repeat(32)}`,
    hashType: 'type',
    args: `0x${'55'.repeat(32)}`,
  })
  const u128 = (n) =>
    `0x${Array.from({ length: 16 }, (_, i) =>
      Number((n >> BigInt(i * 8)) & 0xffn)
        .toString(16)
        .padStart(2, '0'),
    ).join('')}`
  // A fresh claim and nothing else: 100 RVD in a cell carrying
  // 146 CKB, plus a plain 170 CKB cell. 316 CKB in total.
  const cells = [
    ccc.Cell.from({
      outPoint: { txHash: `0x${'aa'.repeat(32)}`, index: 0 },
      cellOutput: { capacity: 146n * RVD, lock, type },
      outputData: u128(100n * RVD),
    }),
    ccc.Cell.from({
      outPoint: { txHash: `0x${'bb'.repeat(32)}`, index: 0 },
      cellOutput: { capacity: 170n * RVD, lock },
      outputData: '0x',
    }),
  ]
  const signer = {
    client: {
      getFeeRate: async () => 1000n,
      getKnownScript: async () => ({
        codeHash: `0x${'99'.repeat(32)}`,
        hashType: 'type',
        args: '0x',
        cellDeps: [],
      }),
    },
    getRecommendedAddressObj: async () => ({ script: lock }),
    prepareTransaction: async (tx) => tx,
    async *findCells(filter) {
      for (const cell of cells) {
        if (filter?.script) {
          if (!cell.cellOutput.type?.eq(filter.script)) continue
        } else if (cell.cellOutput.type) continue
        yield cell
      }
    },
  }
  async function build(fee) {
    const tx = ccc.Transaction.default()
    tx.addOutput({ lock: fundingLock, type, capacity: 150n * RVD }, u128(16n * RVD))
    await tx.completeInputsByUdt(signer, type)
    const change = await addUdtChangeOutput(tx, signer, type)
    assert.equal(change, 84n * RVD)
    await tx.completeInputsByCapacity(signer)
    await fee(tx)
    return tx
  }
  // Funding 150 plus change cell 142 leaves about 24 CKB
  // excess, below the 61 plain change minimum: the plain
  // change route cannot build this transfer at all.
  assert.equal(plainChangeMinimum(lock.args), 61n * RVD)
  await assert.rejects(build((tx) => tx.completeFeeBy(signer)), /change cell/)
  const tx = await build((built) =>
    completeFeeAbsorbingSmallExcess(built, signer, built.outputs.length - 1),
  )
  assert.equal(tx.inputs.length, 2)
  assert.equal(tx.outputs.length, 2, 'no plain change cell added')
  assert.equal(tx.outputs[0].capacity, 150n * RVD)
  // 84 RVD change back to the wallet lock, excess capacity
  // absorbed on top of its 142 CKB occupied minimum.
  assert.equal(tx.outputsData[1], '0x00d4adf4010000000000000000000000')
  assert.ok(tx.outputs[1].capacity > 142n * RVD)
  assert.ok(tx.outputs[1].capacity < 166n * RVD)
  const fee = 316n * RVD - tx.getOutputsCapacity()
  assert.ok(fee > 0n && fee < RVD, `fee ${fee} shannons`)
})

test('a claim-sized balance moves together so the rest stays ready', () => {
  assert.equal(plannedReadyBaseUnits(16n * RVD, 0n, 100n * RVD), 100n * RVD)
  assert.equal(plannedReadyBaseUnits(16n * RVD, 0n, 84n * RVD), 84n * RVD)
  assert.equal(plannedReadyBaseUnits(16n * RVD, 0n, 150n * RVD), 100n * RVD)
  assert.equal(plannedReadyBaseUnits(120n * RVD, 0n, 150n * RVD), 120n * RVD)
  assert.equal(plannedReadyBaseUnits(16n * RVD, 90n * RVD, 20n * RVD), 100n * RVD)
})

test('make-ready acceptance matches the planned opening, not the sale need', () => {
  // 18 RVD sale plus the 1 RVD fee cap needs 19 ready to start,
  // but a fresh 100 RVD claim opens at 100, so acceptance must ask
  // for 100 or the opening waits unmatched.
  const fresh = makeReadyAmounts(19n * RVD, 0n, 100n * RVD)
  assert.equal(fresh.plannedReadyBaseUnits, 100n * RVD)
  assert.equal(fresh.moveBaseUnits, 100n * RVD)
  assert.equal(fresh.acceptanceBaseUnits, 100n * RVD)
  assert.notEqual(fresh.acceptanceBaseUnits, 19n * RVD)
  // Retry with the claim already parked in the funding wallet:
  // nothing moves again, acceptance still names the full opening.
  const parked = makeReadyAmounts(19n * RVD, 100n * RVD, 0n)
  assert.equal(parked.plannedReadyBaseUnits, 100n * RVD)
  assert.equal(parked.moveBaseUnits, 0n)
  assert.equal(parked.acceptanceBaseUnits, 100n * RVD)
})

test('funding capacity target clears the channel opening need', () => {
  // Opening needs 185.00000497 CKB for channel cells, and the
  // leftover must form a plain change cell of at least 61 CKB.
  // At 196 CKB only 10.99999503 CKB was left and opening failed.
  const openingNeed = 18500000497n
  const changeMinimum = 61n * RVD
  const fresh = makeReadyCkbPlan({
    fundingCkbBaseUnits: 0n,
    minCkbBaseUnits: 140n * RVD,
    rvdMoveBaseUnits: 100n * RVD,
    walletRvdBaseUnits: 150n * RVD,
  })
  assert.equal(fresh.targetBaseUnits, 257n * RVD)
  assert.ok(fresh.targetBaseUnits > openingNeed + changeMinimum)
  // Change back to the wallet rides in its own cell, so the
  // check asks for funding capacity, change reserve and spare.
  assert.equal(fresh.moveCapacityBaseUnits, 257n * RVD)
  assert.equal(fresh.changeReserveBaseUnits, 150n * RVD)
  assert.equal(fresh.walletCapacityNeededBaseUnits, 417n * RVD)
  // A wallet holding a claim cell plus an earlier RVD cell
  // carries about 462 CKB of capacity and passes the check.
  assert.ok(462n * RVD >= fresh.walletCapacityNeededBaseUnits)
  // A service minimum above the opening target still wins.
  const raised = makeReadyCkbPlan({
    fundingCkbBaseUnits: 0n,
    minCkbBaseUnits: 260n * RVD,
    rvdMoveBaseUnits: 100n * RVD,
    walletRvdBaseUnits: 100n * RVD,
  })
  assert.equal(raised.targetBaseUnits, 270n * RVD)
})

test('fresh claim with no change passes the capacity check', () => {
  // Claim 100 RVD plus 170 CKB stands at about 316 CKB total
  // capacity. The whole claim moves, no change cell is needed,
  // and excess capacity rides on the funding cell.
  const plan = makeReadyCkbPlan({
    fundingCkbBaseUnits: 0n,
    minCkbBaseUnits: 140n * RVD,
    rvdMoveBaseUnits: 100n * RVD,
    walletRvdBaseUnits: 100n * RVD,
  })
  assert.equal(plan.changeReserveBaseUnits, 0n)
  assert.equal(plan.walletCapacityNeededBaseUnits, 267n * RVD)
  assert.ok(316n * RVD >= plan.walletCapacityNeededBaseUnits)
})

test('parked retry tops up plain CKB only and never moves RVD again', () => {
  // The stalled shape: 100 RVD parked with 150 CKB capacity.
  // Shortfall to target is 107 CKB, so the funding wallet ends
  // at 257 CKB, enough for opening cells and a change cell.
  const parked = makeReadyCkbPlan({
    fundingCkbBaseUnits: 150n * RVD,
    minCkbBaseUnits: 140n * RVD,
    rvdMoveBaseUnits: 0n,
    walletRvdBaseUnits: 50n * RVD,
  })
  assert.equal(parked.shortfallBaseUnits, 107n * RVD)
  assert.equal(parked.moveCapacityBaseUnits, 107n * RVD)
  assert.equal(parked.walletCapacityNeededBaseUnits, 109n * RVD)
  assert.equal(150n * RVD + parked.moveCapacityBaseUnits, 257n * RVD)
  // Capacity already at target needs no top-up and no signature.
  const ready = makeReadyCkbPlan({
    fundingCkbBaseUnits: 257n * RVD,
    minCkbBaseUnits: 140n * RVD,
    rvdMoveBaseUnits: 0n,
    walletRvdBaseUnits: 0n,
  })
  assert.equal(ready.shortfallBaseUnits, 0n)
  assert.equal(ready.moveCapacityBaseUnits, 0n)
  assert.equal(ready.walletCapacityNeededBaseUnits, 0n)
})

test('cannot-start reason names largest ready balance against needed', () => {
  const channels = [
    { ready: true, closed: false, channelId: '0x1', localBalance: 20n * RVD },
    { ready: true, closed: false, channelId: '0x2', localBalance: 8492500000n },
    { ready: false, closed: false, channelId: '0x3', localBalance: 500n * RVD },
  ]
  const words = cannotStartPaymentWords(channels, 90n * RVD, RVD)
  assert.match(words, /largest ready balance is 84\.925 RVD/)
  assert.match(words, /needs 91 RVD including the fee cover/)
  assert.match(words, /Nothing was sent/)
  assert.match(cannotStartPaymentWords([], 35n * RVD, RVD), /no ready balance is open yet.*needs 36 RVD/)
})

test('pay page remounts per token so attempt state cannot carry across sales', async () => {
  const { readFile } = await import('node:fs/promises')
  const app = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8')
  assert.match(app, /<CustomerPay key=\{path\} token=/)
})

test('nothing-sent refusals are typed and the balance refusal match is exact', () => {
  const typed = new NothingSentError('cannot start. Nothing was sent.')
  assert.equal(isNothingSentError(typed), true)
  assert.equal(isNothingSentError(new Error('Nothing was sent.')), false, 'words alone do not type a refusal')
  assert.equal(isNothingSentError(null), false)
  const exact = {
    name: 'FiberLspError',
    code: 'INVALID_ARGUMENT',
    message: 'Insufficient spendable channel balance',
  }
  assert.equal(isInsufficientSpendableRefusal(exact), true)
  assert.equal(isInsufficientSpendableRefusal({ ...exact, code: 'OTHER' }), false)
  assert.equal(isInsufficientSpendableRefusal({ ...exact, message: 'Insufficient spendable channel balance.' }), false)
  assert.equal(isInsufficientSpendableRefusal({ ...exact, name: 'Error' }), false)
  assert.equal(canRetryOnFreshChannel(exact, true), true)
  assert.equal(canRetryOnFreshChannel(exact, false), false, 'a fresh pick earns no second try')
})

test('a reserved link is own only under a marked successful reserve', () => {
  assert.equal(isOwnReserve('reserved', { paymentHash: null, reserveHeld: true }), true)
  assert.equal(isOwnReserve('reserved', { paymentHash: null }), false, 'an unmarked stored attempt proves nothing')
  assert.equal(isOwnReserve('reserved', { paymentHash: null, reserveHeld: false }), false)
  assert.equal(isOwnReserve('reserved', null), false)
  assert.equal(isOwnReserve('reserved', { paymentHash: '0xabc', reserveHeld: true }), false)
  assert.equal(isOwnReserve('waiting', { paymentHash: null, reserveHeld: true }), false)
})

test('checking reconciles terminal and lease-ended states on its own', () => {
  const now = Date.parse('2026-12-18T10:00:00.000Z')
  const live = '2026-12-18T10:05:00.000Z'
  const ended = '2026-12-18T09:55:00.000Z'
  assert.equal(checkingReconcileAction({ status: 'paid', hasPaymentHash: true, reservationExpiresAt: null, nowMs: now }), 'clear-step')
  assert.equal(checkingReconcileAction({ status: 'cancelled', hasPaymentHash: true, reservationExpiresAt: null, nowMs: now }), 'clear-step')
  assert.equal(checkingReconcileAction({ status: 'expired', hasPaymentHash: true, reservationExpiresAt: null, nowMs: now }), 'expired-unconfirmed')
  assert.equal(checkingReconcileAction({ status: 'expired', hasPaymentHash: false, reservationExpiresAt: null, nowMs: now }), 'clear-step')
  // A hold ending alone never releases: only a not-paid
  // recipient-side read does. A failed read, a paid read the
  // link state has not caught up with, and no read at all
  // keep the attempt and its reference.
  assert.equal(checkingReconcileAction({ status: 'waiting', hasPaymentHash: true, reservationExpiresAt: null, nowMs: now, reconcileOutcome: 'not-paid' }), 'release-attempt')
  assert.equal(checkingReconcileAction({ status: 'opened', hasPaymentHash: true, reservationExpiresAt: ended, nowMs: now, reconcileOutcome: 'not-paid' }), 'release-attempt')
  assert.equal(checkingReconcileAction({ status: 'waiting', hasPaymentHash: true, reservationExpiresAt: null, nowMs: now, reconcileOutcome: 'unknown' }), 'keep-reference')
  assert.equal(checkingReconcileAction({ status: 'opened', hasPaymentHash: true, reservationExpiresAt: ended, nowMs: now, reconcileOutcome: 'paid' }), 'keep-reference')
  assert.equal(checkingReconcileAction({ status: 'waiting', hasPaymentHash: true, reservationExpiresAt: null, nowMs: now, reconcileOutcome: null }), 'keep-reference')
  assert.equal(checkingReconcileAction({ status: 'waiting', hasPaymentHash: true, reservationExpiresAt: null, nowMs: now }), 'keep-reference')
  assert.equal(checkingReconcileAction({ status: 'waiting', hasPaymentHash: true, reservationExpiresAt: live, nowMs: now }), 'none')
  assert.equal(checkingReconcileAction({ status: 'waiting', hasPaymentHash: false, reservationExpiresAt: null, nowMs: now }), 'clear-step')
  assert.equal(checkingReconcileAction({ status: 'checking', hasPaymentHash: true, reservationExpiresAt: live, nowMs: now }), 'none')
  assert.equal(checkingReconcileAction({ status: 'reserved', hasPaymentHash: false, reservationExpiresAt: live, nowMs: now }), 'none')
})

test('acceptance re-issues on spacing and failure words stay plain and fixed', () => {
  assert.equal(acceptanceReissueDue(null, 1000), true)
  assert.equal(acceptanceReissueDue(1000, 1000 + 24999), false)
  assert.equal(acceptanceReissueDue(1000, 1000 + 25000), true)
  const raw = new Error('channel_acceptance_refused: no waiting opening at that amount')
  assert.equal(acceptanceFailureWords(raw), 'The opening step did not finish yet.')
  assert.doesNotMatch(acceptanceFailureWords(raw), /channel_acceptance_refused|waiting opening/)
  assert.equal(
    acceptanceFailureWords({ detailsReason: 'channel_acceptance_refused' }),
    'The opening step did not finish yet.',
  )
  assert.equal(acceptanceFailureWords(null), '')
  assert.equal(acceptanceFailureWords(undefined), '')
})

test('a finished sale with a stored payment never resumes or renders as checking', async () => {
  for (const status of ['paid', 'expired', 'cancelled']) {
    assert.equal(
      shouldResumeChecking({ status, hasPaymentHash: true, step: 'idle' }),
      false,
      `${status} with a stored hash does not resume checking`,
    )
  }
  for (const status of ['waiting', 'opened', 'reserved', 'checking']) {
    assert.equal(shouldResumeChecking({ status, hasPaymentHash: true, step: 'idle' }), true)
  }
  assert.equal(shouldResumeChecking({ status: 'checking', hasPaymentHash: false, step: 'idle' }), false)
  assert.equal(shouldResumeChecking({ status: 'checking', hasPaymentHash: true, step: 'checking' }), false)
  assert.equal(terminalPayLinkView('expired'), 'expired')
  assert.equal(terminalPayLinkView('cancelled'), 'cancelled')
  assert.equal(terminalPayLinkView('checking'), null)
  assert.equal(terminalPayLinkView('paid'), null)
  // Simulate the page loop that used to stick: a stored hash,
  // idle step, and a finished sale, read again and again. The
  // resume rule never puts it back into checking, and the
  // reconcile action clears or names the finished state.
  for (const status of ['expired', 'cancelled']) {
    let step = 'idle'
    for (let read = 0; read < 5; read += 1) {
      if (shouldResumeChecking({ status, hasPaymentHash: true, step })) step = 'checking'
      const action = checkingReconcileAction({
        status,
        hasPaymentHash: true,
        reservationExpiresAt: null,
        nowMs: Date.now(),
      })
      if (action === 'clear-step' || action === 'expired-unconfirmed') step = 'idle'
      assert.equal(terminalPayLinkView(status), status, 'the finished view wins over checking')
    }
    assert.equal(step, 'idle', `${status} settles idle, never stuck or bouncing in checking`)
  }
  // The page itself renders the finished views above checking
  // and shares one reconcile path between automatic reads and
  // the Check again tap.
  const { readFile } = await import('node:fs/promises')
  const page = await readFile(new URL('../src/screens/CustomerPay.tsx', import.meta.url), 'utf8')
  const expiredAt = page.indexOf("terminalPayLinkView(link.status) === 'expired'")
  const cancelledAt = page.indexOf("terminalPayLinkView(link.status) === 'cancelled'")
  const checkingAt = page.indexOf("step === 'checking' || link.status === 'checking'")
  assert.ok(expiredAt > 0 && expiredAt < checkingAt, 'expired renders above checking')
  assert.ok(cancelledAt > 0 && cancelledAt < checkingAt, 'cancelled renders above checking')
  assert.match(page, /shouldResumeChecking\(/)
  assert.equal(page.match(/applyCheckingReconcile\(/g).length, 2, 'one shared reconcile path, used by automatic reads and Check again')
  assert.doesNotMatch(page, /acceptance step said/)
  assert.doesNotMatch(page, /earlier payment did not land/)
  assert.match(page, /has not confirmed a payment for this code, so this page has released/)
})

test('acceptance issue is single-flight and only the latest run sets the error', async () => {
  let calls = 0
  let release = null
  let failNext = false
  const logged = []
  const issuer = createAcceptanceIssuer(
    () => {
      calls += 1
      return new Promise((resolve, reject) => {
        release = () => (failNext ? reject(new Error('raw service detail')) : resolve(null))
      })
    },
    { nowMs: () => 1000 + calls, onError: (error) => logged.push(error.message) },
  )
  const first = issuer.issue()
  const second = issuer.issue()
  const third = issuer.issue()
  assert.equal(calls, 1, 're-issue while running starts no second acceptance')
  assert.equal(first, second, 'concurrent issue returns the same run')
  assert.equal(second, third)
  assert.equal(issuer.inFlight, true)
  assert.equal(acceptanceReissueDue(issuer.lastIssuedAtMs, issuer.lastIssuedAtMs + 25000), true, 'spacing still comes due while running, and single-flight holds it')
  failNext = true
  release()
  await first
  assert.equal(issuer.inFlight, false)
  assert.equal(issuer.error.message, 'raw service detail', 'the kept error is for the console, not the page')
  assert.deepEqual(logged, ['raw service detail'])
  assert.equal(acceptanceFailureWords(issuer.error), 'The opening step did not finish yet.')
  failNext = false
  const fourth = issuer.issue()
  assert.equal(calls, 2, 'after the run settles, the next issue sends again')
  release()
  await fourth
  assert.equal(issuer.error, null, 'a later success clears the kept error')
})

test('a failed ready-balance read has its own fixed words, never a balance figure', () => {
  const words = channelReadFailedWords()
  assert.match(words, /could not be read right now/)
  assert.match(words, /Nothing was sent/)
  assert.doesNotMatch(words, /largest ready balance|no ready balance is open|RVD/)
  assert.notEqual(words, cannotStartPaymentWords([], 15n * RVD, RVD))
})

test('waiting banner follows the reason, not always supplier confirmation', () => {
  const inFlight = settlementWaitingWords('Payment sent, waiting for the supplier side to confirm.', '3 RVD')
  assert.match(inFlight.headline, /Waiting for the supplier to confirm/)
  const notDue = settlementWaitingWords('Not due until 25 Dec 2026. It settles on its due date.', '3 RVD')
  assert.equal(notDue.headline, 'Supplier share waiting.')
  assert.match(notDue.body, /Not due until 25 Dec 2026/)
  assert.doesNotMatch(notDue.body, /has not confirmed/)
  const queued = settlementWaitingWords('Waiting for settlement. The next settlement run will check it.', '3 RVD')
  assert.match(queued.body, /Waiting for settlement/)
  const bare = settlementWaitingWords(undefined, '3 RVD')
  assert.match(bare.body, /has not settled yet/)
})

test('retry refusal words name cap, backoff, and in-flight', () => {
  assert.match(retryRefusalWords('settlement_attempt_cap'), /attempt limit/)
  assert.match(retryRefusalWords('settlement_backoff', '2026-12-18T10:05:00.000Z'), /next try is still waiting/)
  assert.match(retryRefusalWords('settlement_backoff', '2026-12-18T10:05:00.000Z'), /next try can go after/)
  assert.match(retryRefusalWords('settlement_inflight'), /already in flight/)
  assert.match(retryRefusalWords('settlement_switched_off'), /switched off/)
  assert.match(retryRefusalWords('settlement_not_due'), /not due yet/)
  assert.match(retryRefusalWords('settlement_not_waiting'), /no longer waiting/)
  assert.match(retryRefusalWords('settlement_large_inflight'), /large settlement already in flight/)
  assert.equal(retryRefusalWords('something_else'), null)
  assert.equal(retryRefusalWords(null), null)
})

test('two wallets on one device select separate tenants and preserve the first', async () => {
  const { selectCustomerTenant, parseCustomerTenantMap, customerTenantMismatchWords } =
    await import('../src/api/paylink.ts')
  const local = ['tenant-a']
  // Wallet B has no service binding yet: register its own tenant,
  // never reuse wallet A tenant or its ready balance.
  assert.deepEqual(selectCustomerTenant(local, null, null), { kind: 'register' })
  local.push('tenant-b')
  const map = parseCustomerTenantMap(JSON.stringify({ 'ckt1a': 'tenant-a', 'ckt1b': 'tenant-b', bad: 3 }))
  assert.deepEqual(map, { ckt1a: 'tenant-a', ckt1b: 'tenant-b' })
  // Same visit after B registration, stale session still null.
  assert.deepEqual(selectCustomerTenant(local, map['ckt1b'], null), {
    kind: 'existing',
    tenantId: 'tenant-b',
  })
  // Switch back: A session binding selects A, B tenant preserved.
  assert.deepEqual(selectCustomerTenant(local, map['ckt1a'], 'tenant-a'), {
    kind: 'existing',
    tenantId: 'tenant-a',
  })
  // Bound wallet on a device without its tenant keys: plain stop,
  // no new tenant and no acceptance under another wallet tenant.
  assert.deepEqual(selectCustomerTenant(local, null, 'tenant-c'), {
    kind: 'missing-local',
    tenantId: 'tenant-c',
  })
  assert.match(customerTenantMismatchWords(), /another device or browser/)
  assert.match(customerTenantMismatchWords(), /Nothing moved/)
  assert.deepEqual(parseCustomerTenantMap('not json'), {})
})

test('returning wallet refreshes tenant binding before registering', async () => {
  const { refreshCustomerTenantIdentity, selectCustomerTenant } = await import('../src/api/paylink.ts')
  const state = (tenantId) => ({ tenantId, status: 'claimed', available: false, serviceAvailable: true, nextClaimAt: null, txHash: null, explorerUrl: null, claimedAt: null })
  // Older stored session: tenantId null, no device map. Refresh
  // finds the service binding, selection reuses the local tenant.
  const refreshed = await refreshCustomerTenantIdentity({ address: 'ckt1a', tenantId: null }, async () => state('tenant-a'))
  assert.deepEqual(refreshed, { address: 'ckt1a', tenantId: 'tenant-a' })
  assert.deepEqual(selectCustomerTenant(['tenant-a'], null, refreshed.tenantId), { kind: 'existing', tenantId: 'tenant-a' })
  // Bound session never refetches.
  let calls = 0
  const bound = await refreshCustomerTenantIdentity({ address: 'ckt1a', tenantId: 'tenant-a' }, async () => { calls += 1; return state('tenant-b') })
  assert.deepEqual(bound, { address: 'ckt1a', tenantId: 'tenant-a' })
  assert.equal(calls, 0)
  // Genuinely new wallet and failed refresh both keep register open.
  assert.deepEqual(await refreshCustomerTenantIdentity({ address: 'ckt1c', tenantId: null }, async () => state(null)), { address: 'ckt1c', tenantId: null })
  assert.deepEqual(await refreshCustomerTenantIdentity({ address: 'ckt1c', tenantId: null }, async () => { throw new Error('offline') }), { address: 'ckt1c', tenantId: null })
})

test('customer session carries tenant binding and tenant-missing words stay plain', async () => {
  const session = normalizeCustomerSession(
    {
      token: 'rvc_tok',
      tokenExpiresAt: '2027-01-16T00:00:00.000Z',
      wallet: { address: 'ckt1b', signType: 'EvmPersonal', walletName: 'Rabby' },
      claim: { status: 'claimed', canClaim: false, serviceAvailable: true },
      tenant: { tenantId: 'tenant-b', invoicePubkey: '02abc' },
    },
    'ckt1fallback',
  )
  assert.equal(session.tenantId, 'tenant-b')
  assert.equal(session.claim.tenantId, 'tenant-b')
  const words = acceptanceFailureWords({ detailsReason: 'customer_tenant_missing' })
  assert.match(words, /no ready balance set up yet/)
  assert.match(words, /does not move again/)
  assert.doesNotMatch(words, /customer_tenant_missing/)
})


test('ready poll survives a hung read and then sees ready', async () => {
  let calls = 0
  const ready = { ready: true, closed: false, channelId: '0x1', localBalance: 100n }
  const result = await pollReadyChannels(
    async () => {
      calls += 1
      if (calls === 1) return new Promise(() => {})
      return [ready]
    },
    () => {},
    { timeoutMs: 500, readTimeoutMs: 30, intervalMs: 5 },
  )
  assert.equal(result, ready)
  assert.ok(calls >= 2)
})

test('ready poll survives a throwing read and then sees ready', async () => {
  let calls = 0
  const ready = { ready: true, closed: false, channelId: '0x2', localBalance: 100n }
  const result = await pollReadyChannels(
    async () => {
      calls += 1
      if (calls === 1) throw new Error('read failed')
      return [ready]
    },
    () => {},
    { timeoutMs: 500, readTimeoutMs: 30, intervalMs: 5 },
  )
  assert.equal(result, ready)
})

test('ready poll deadline exits even when every read hangs', async () => {
  const started = Date.now()
  const result = await pollReadyChannels(
    async () => new Promise(() => {}),
    () => {},
    { timeoutMs: 80, readTimeoutMs: 30, intervalMs: 5 },
  )
  assert.equal(result, null)
  assert.ok(Date.now() - started < 400)
})

test('old failed channel does not mask a new opening', async () => {
  const failed = { ready: false, closed: false, channelId: '0xold', localBalance: 0n, failureReason: 'old' }
  const opening = { ready: false, closed: false, channelId: '0xnew', localBalance: 0n, failureReason: null }
  const ready = { ready: true, closed: false, channelId: '0xnew', localBalance: 100n }
  let calls = 0
  const result = await pollReadyChannels(
    async () => {
      calls += 1
      return calls === 1 ? [failed, opening] : [failed, ready]
    },
    () => {},
    { timeoutMs: 500, readTimeoutMs: 30, intervalMs: 5 },
  )
  assert.equal(result, ready)
})


test('a ready channel closes only when gathering is the only way', () => {
  const needed = 10050000000n
  // Ordinary top-up: ready 80 plus wallet 30 opens fresh,
  // nothing closes.
  assert.equal(
    gatheringChoice({
      readyBalancesBaseUnits: [80n * RVD],
      neededBaseUnits: needed,
      fundingBaseUnits: 0n,
      walletBaseUnits: 101n * RVD,
    }),
    'open-fresh',
  )
  // Wallet plus parked funding alone carries it: open fresh.
  assert.equal(
    gatheringChoice({
      readyBalancesBaseUnits: [80n * RVD],
      neededBaseUnits: needed,
      fundingBaseUnits: 60n * RVD,
      walletBaseUnits: 41n * RVD,
    }),
    'open-fresh',
  )
  // Only gathering reaches: ready 80 plus wallet 30.
  assert.equal(
    gatheringChoice({
      readyBalancesBaseUnits: [80n * RVD],
      neededBaseUnits: needed,
      fundingBaseUnits: 0n,
      walletBaseUnits: 30n * RVD,
    }),
    'gather',
  )
  // Even gathering cannot reach: close nothing.
  assert.equal(
    gatheringChoice({
      readyBalancesBaseUnits: [80n * RVD],
      neededBaseUnits: needed,
      fundingBaseUnits: 0n,
      walletBaseUnits: 10n * RVD,
    }),
    'cannot-reach',
  )
  assert.equal(
    gatheringChoice({
      readyBalancesBaseUnits: [101n * RVD],
      neededBaseUnits: needed,
      fundingBaseUnits: 0n,
      walletBaseUnits: 0n,
    }),
    'already-ready',
  )
  // Split ready 60+60 vs needed 100.5 gathers; the fabricated
  // single total read already-ready and hid Make-ready.
  assert.equal(
    gatheringChoice({
      readyBalancesBaseUnits: [60n * RVD, 60n * RVD],
      neededBaseUnits: needed,
      fundingBaseUnits: 0n,
      walletBaseUnits: 0n,
    }),
    'gather',
  )
  assert.equal(
    gatheringChoice({
      readyBalancesBaseUnits: [],
      neededBaseUnits: needed,
      fundingBaseUnits: 0n,
      walletBaseUnits: 30n * RVD,
    }),
    'cannot-reach',
  )
})

test('close confirmation approves only the exact bound close', () => {
  const intent = {
    tenantId: 'tenant-1',
    channelId: '0xabc',
    localAmountBaseUnits: 80n * RVD,
    shutdownScript: { codeHash: '0xAA', hashType: 'type', args: '0xBB' },
    udtTypeScript: { codeHash: '0xCC', hashType: 'type', args: '0xDD' },
    maxFeeBaseUnits: 100000000n,
  }
  const request = {
    tenantId: 'tenant-1',
    channelId: '0xABC',
    feeBaseUnits: 1000000n,
    localAmountBaseUnits: 80n * RVD,
    remoteAmountBaseUnits: 0n,
    shutdownScript: { code_hash: '0xaa', hash_type: 'type', args: '0xbb' },
    udtTypeScript: { code_hash: '0xcc', hash_type: 'type', args: '0xdd' },
  }
  assert.equal(closeConfirmationAllowed([intent], request), true)
  assert.equal(closeConfirmationAllowed([], request), false)
  assert.equal(
    closeConfirmationAllowed([intent], { ...request, channelId: '0xother' }),
    false,
  )
  assert.equal(
    closeConfirmationAllowed([intent], { ...request, localAmountBaseUnits: 79n * RVD }),
    false,
    'balance moved since the bound read refuses',
  )
  assert.equal(
    closeConfirmationAllowed([intent], { ...request, feeBaseUnits: 100000001n }),
    false,
  )
  assert.equal(
    closeConfirmationAllowed([intent], { ...request, tenantId: 'tenant-2' }),
    false,
  )
  assert.equal(
    closeConfirmationAllowed([intent], {
      ...request,
      shutdownScript: { code_hash: '0xaa', hash_type: 'type', args: '0xee' },
    }),
    false,
  )
  assert.equal(
    closeConfirmationAllowed([intent], { ...request, udtTypeScript: null }),
    false,
  )
})

test('incomplete payments classify without blocking a reusable fee invoice', () => {
  const nowMs = 1000000
  const open = {
    direction: 'incoming',
    status: 'Open',
    complete: false,
    channelId: '0xchan',
    amountBaseUnits: 500000n,
    invoice: 'fibt1fee',
    invoiceExpiresAtMs: nowMs + 600000,
  }
  const reusable = { channelId: '0xchan', amountBaseUnits: 500000n }
  assert.deepEqual(incompletePaymentAction([open], { nowMs, reusableFeeInvoice: reusable }), {
    kind: 'reusable',
    index: 0,
  })
  assert.deepEqual(
    incompletePaymentAction([{ ...open, status: 'Received' }], { nowMs, reusableFeeInvoice: reusable }),
    { kind: 'wait', reason: 'incoming' },
    'a received invoice is delivery in flight, never reusable',
  )
  assert.deepEqual(
    incompletePaymentAction(
      [{ ...open, invoiceExpiresAtMs: nowMs - 1000 }],
      { nowMs, reusableFeeInvoice: reusable },
    ),
    { kind: 'wait', reason: 'expired-incoming' },
  )
  assert.deepEqual(
    incompletePaymentAction(
      [{ ...open, direction: 'outgoing', status: 'Inflight', invoice: null }],
      { nowMs },
    ),
    { kind: 'wait', reason: 'outgoing' },
  )
  assert.deepEqual(
    incompletePaymentAction([{ ...open, status: 'Failed', invoice: null }], { nowMs }),
    { kind: 'wait', reason: 'failed' },
  )
  assert.deepEqual(incompletePaymentAction([], { nowMs }), { kind: 'clear' })
  assert.deepEqual(
    incompletePaymentAction([{ ...open, complete: true }], { nowMs }),
    { kind: 'clear' },
  )
})

test('a stored fee invoice resumes only exact, on channel, with expiry room', () => {
  const nowMs = 1000000
  const base = {
    invoiceAmountBaseUnits: 500000n,
    feeBaseUnits: 500000n,
    invoiceExpiresAtMs: nowMs + 600000,
    nowMs,
    storedChannelId: '0xchan',
    channelId: '0xCHAN',
  }
  assert.equal(storedFeeInvoiceUsable(base), true)
  assert.equal(storedFeeInvoiceUsable({ ...base, invoiceExpiresAtMs: nowMs + 60000 }), false)
  assert.equal(storedFeeInvoiceUsable({ ...base, invoiceAmountBaseUnits: 400000n }), false)
  assert.equal(storedFeeInvoiceUsable({ ...base, storedChannelId: '0xother' }), false)
  assert.equal(storedFeeInvoiceUsable({ ...base, storedChannelId: null }), false)
  assert.equal(storedFeeInvoiceUsable({ ...base, invoiceAmountBaseUnits: null }), false)
})

test('claim cover reads unknown balances as unknown, never zero', () => {
  const needed = 10050000000n
  const base = {
    walletPlusFundingBaseUnits: 0n,
    readyTotalBaseUnits: 0n,
    claimAvailable: true,
    claimServiceAvailable: true,
    claimBaseUnits: 100n * RVD,
    neededBaseUnits: needed,
  }
  assert.equal(claimCoverChoice(base), 'short', 'one claim alone cannot start 100.5')
  assert.equal(
    claimCoverChoice({ ...base, walletPlusFundingBaseUnits: 1n * RVD }),
    'cover',
  )
  assert.equal(
    claimCoverChoice({ ...base, walletPlusFundingBaseUnits: null }),
    'unknown',
  )
  assert.equal(claimCoverChoice({ ...base, readyTotalBaseUnits: null }), 'unknown')
  assert.equal(
    claimCoverChoice({
      ...base,
      walletPlusFundingBaseUnits: 50n * RVD,
      claimAvailable: false,
    }),
    'short',
    'an unavailable claim adds nothing',
  )
})

test('legacy funding never moves to a wallet first seen after the upgrade', () => {
  assert.equal(
    legacyFundingMoveAllowed({
      owner: '0xB',
      legacyOwner: null,
      boundOnDeviceBeforeVisit: false,
    }),
    false,
    'second wallet first after upgrade gets nothing shared',
  )
  assert.equal(
    legacyFundingMoveAllowed({
      owner: '0xA',
      legacyOwner: null,
      boundOnDeviceBeforeVisit: true,
    }),
    true,
  )
  assert.equal(
    legacyFundingMoveAllowed({
      owner: '0xB',
      legacyOwner: '0xa',
      boundOnDeviceBeforeVisit: true,
    }),
    false,
  )
  assert.equal(
    legacyFundingMoveAllowed({
      owner: '0xA',
      legacyOwner: '0xa',
      boundOnDeviceBeforeVisit: false,
    }),
    true,
  )
})

test('pending registration adopts only a fresh appeared tenant', () => {
  const nowMs = 10000000
  const base = {
    markerAddress: '0xWallet',
    markerStartedAtMs: nowMs - 60000,
    markerTenantIdsBefore: ['tenant-old'],
    address: '0xwallet',
    unmappedTenantIds: ['tenant-old', 'tenant-new'],
    nowMs,
  }
  assert.equal(pendingTenantAdoption(base), 'tenant-new')
  assert.equal(
    pendingTenantAdoption({ ...base, markerStartedAtMs: nowMs - 31 * 60000 }),
    null,
    'stale marker adopts nothing',
  )
  assert.equal(
    pendingTenantAdoption({ ...base, markerTenantIdsBefore: null }),
    null,
    'old marker without a tenant list adopts nothing',
  )
  assert.equal(
    pendingTenantAdoption({ ...base, unmappedTenantIds: ['tenant-old'] }),
    null,
  )
  assert.equal(
    pendingTenantAdoption({
      ...base,
      unmappedTenantIds: ['tenant-old', 'tenant-new', 'tenant-other'],
    }),
    null,
    'two appeared tenants is ambiguous',
  )
  assert.equal(
    pendingTenantAdoption({ ...base, markerAddress: '0xother' }),
    null,
  )
})

test('tenant map keys lowercase and ambiguous spellings drop', () => {
  assert.deepEqual(parseCustomerTenantMap('{"0xABC":"tenant-1"}'), {
    '0xabc': 'tenant-1',
  })
  assert.deepEqual(
    parseCustomerTenantMap('{"0xABC":"tenant-1","0xabc":"tenant-2"}'),
    {},
  )
  assert.deepEqual(
    parseCustomerTenantMap('{"0xABC":"tenant-1","0xabc":"tenant-1"}'),
    { '0xabc': 'tenant-1' },
  )
})

test('only the three exact pre-send refusals count as settling or incomplete', async () => {
  const { preSendRefusalKind } = await import('../src/api/paylink.ts')
  const settling = { name: 'FiberLspError', code: 'NOT_READY', message: 'Selected channel is not ready' }
  assert.equal(preSendRefusalKind(settling), 'settling')
  assert.equal(
    preSendRefusalKind({ ...settling, message: 'Commitment lanes are not fully settled' }),
    'settling',
  )
  assert.equal(
    preSendRefusalKind({
      name: 'FiberLspError',
      code: 'CONFLICT',
      message: 'Resolve the existing payment or invoice before starting another operation',
    }),
    'incomplete',
  )
  assert.equal(preSendRefusalKind({ ...settling, code: 'OTHER' }), null)
  assert.equal(preSendRefusalKind({ ...settling, name: 'Error' }), null)
  assert.equal(preSendRefusalKind({ ...settling, message: 'Selected channel is not ready.' }), null)
  assert.equal(
    preSendRefusalKind({ ...settling, message: 'Channel is not ready for cooperative close' }),
    null,
  )
  assert.equal(preSendRefusalKind(new Error('Selected channel is not ready')), null)
  assert.equal(preSendRefusalKind(null), null)
})

test('a settling balance reads as settling, never absent, and offers no claim choice', async () => {
  const { customerBalanceChoice, largestSettlingBalance } = await import('../src/api/paylink.ts')
  const channels = [
    { ready: false, closed: false, channelId: '0xa', localBalance: 5299500000n, state: 'ChannelReady', failureReason: null },
    { ready: true, closed: false, channelId: '0xb', localBalance: 90n * RVD, state: 'ChannelReady', failureReason: null },
    { ready: false, closed: true, channelId: '0xc', localBalance: 500n * RVD, state: 'ChannelReady', failureReason: null },
    { ready: false, closed: false, channelId: '0xd', localBalance: 500n * RVD, state: 'ChannelReady', failureReason: 'failed' },
    { ready: false, closed: false, channelId: '0xe', localBalance: 500n * RVD, state: 'AwaitingChannelReady', failureReason: null },
  ]
  assert.equal(largestSettlingBalance(channels), 5299500000n)
  const words = cannotStartPaymentWords([channels[0]], RVD, 500000n)
  assert.match(words, /52\.995 RVD is in your ready balance and still settling/)
  assert.match(words, /Nothing was sent/)
  assert.doesNotMatch(words, /no ready balance is open/)
  assert.equal(
    customerBalanceChoice({ readyBestBaseUnits: 0n, settlingBestBaseUnits: 5299500000n, neededBaseUnits: RVD + 500000n }),
    'settling',
  )
  assert.equal(
    customerBalanceChoice({ readyBestBaseUnits: 90n * RVD, settlingBestBaseUnits: 5299500000n, neededBaseUnits: RVD }),
    'ready',
  )
})

test('bound payment syncs and retries the same send after a settling refusal', async () => {
  const { runBoundPaymentAttempts } = await import('../src/api/paylink.ts')
  const refusal = Object.assign(new Error('Selected channel is not ready'), {
    name: 'FiberLspError',
    code: 'NOT_READY',
  })
  const sentTo = []
  let invalidated = 0
  let clock = 0
  const result = await runBoundPaymentAttempts({
    now: () => clock,
    sleep: async (ms) => { clock += ms },
    pollMs: 10,
    waitMs: 1000,
    expiryMarginOk: () => true,
    onSendError: () => { invalidated += 1 },
    prepare: async (attempt) => ({
      channelId: attempt === 0 ? '0xa' : '0xb',
      usedCachedPick: attempt === 0,
      settlingBaseUnits: 5299500000n,
      cannotStartWords: 'cannot start',
    }),
    send: async (channelId) => {
      sentTo.push(channelId)
      if (sentTo.length === 1) throw refusal
      return 'paid-record'
    },
  })
  assert.equal(result, 'paid-record')
  assert.deepEqual(sentTo, ['0xa', '0xb'], 'fresh pick may be another ready channel')
  assert.equal(invalidated, 1, 'cached pick drops on the refusal')
})

test('bound payment settling timeout is typed nothing-sent, unknown error stops raw', async () => {
  const { runBoundPaymentAttempts } = await import('../src/api/paylink.ts')
  const refusal = Object.assign(new Error('Commitment lanes are not fully settled'), {
    name: 'FiberLspError',
    code: 'NOT_READY',
  })
  let clock = 0
  let sends = 0
  await assert.rejects(
    runBoundPaymentAttempts({
      now: () => clock,
      sleep: async (ms) => { clock += ms },
      pollMs: 10,
      waitMs: 25,
      expiryMarginOk: () => true,
      onSendError: () => {},
      prepare: async () => ({
        channelId: '0xa',
        usedCachedPick: false,
        settlingBaseUnits: 5299500000n,
        cannotStartWords: 'cannot start',
      }),
      send: async () => { sends += 1; throw refusal },
    }),
    (error) => isNothingSentError(error) && /still settling/.test(error.message) && /Nothing was sent/.test(error.message),
  )
  assert.ok(sends >= 2 && sends <= 4)
  const unknown = new Error('network dropped after send')
  let unknownSends = 0
  await assert.rejects(
    runBoundPaymentAttempts({
      now: () => 0,
      sleep: async () => {},
      expiryMarginOk: () => true,
      onSendError: () => {},
      prepare: async () => ({
        channelId: '0xa',
        usedCachedPick: false,
        settlingBaseUnits: 0n,
        cannotStartWords: 'cannot start',
      }),
      send: async () => { unknownSends += 1; throw unknown },
    }),
    (error) => error === unknown,
  )
  assert.equal(unknownSends, 1, 'unknown outcome is never retried')
})

test('bound payment does not retry into the expiry margin', async () => {
  const { runBoundPaymentAttempts } = await import('../src/api/paylink.ts')
  const refusal = Object.assign(new Error('Selected channel is not ready'), {
    name: 'FiberLspError',
    code: 'NOT_READY',
  })
  let sends = 0
  let marginOk = true
  await assert.rejects(
    runBoundPaymentAttempts({
      now: () => 0,
      sleep: async () => {},
      expiryMarginOk: () => marginOk,
      onSendError: () => { marginOk = false },
      prepare: async () => ({
        channelId: '0xa',
        usedCachedPick: false,
        settlingBaseUnits: 5299500000n,
        cannotStartWords: 'cannot start',
      }),
      send: async () => { sends += 1; throw refusal },
    }),
    (error) => isNothingSentError(error) && /about to expire/.test(error.message),
  )
  assert.equal(sends, 1)
})

test('ready poll returns the last settling channel at deadline', async () => {
  const settling = {
    ready: false, closed: false, channelId: '0xa', localBalance: 5299500000n,
    state: 'ChannelReady', failureReason: null,
  }
  const ready = { ...settling, ready: true, localBalance: 53n * RVD }
  let calls = 0
  const updates = []
  const result = await pollReadyChannels(
    async () => { calls += 1; return calls < 3 ? [settling] : [ready] },
    (channels) => updates.push(channels),
    { timeoutMs: 500, readTimeoutMs: 50, intervalMs: 5 },
  )
  assert.equal(result, ready)
  assert.equal(updates.length, 3)
  const timedOut = await pollReadyChannels(
    async () => [settling],
    () => {},
    { timeoutMs: 30, readTimeoutMs: 50, intervalMs: 5 },
  )
  assert.equal(timedOut, settling)
})

test('claim and registration use the long request wait', async () => {
  assert.ok(LONG_REQUEST_TIMEOUT_MS > 20000)
  const client = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/api/client.ts', import.meta.url), 'utf8'))
  assert.match(client, /registerLspTenant[\s\S]*timeoutMs: LONG_REQUEST_TIMEOUT_MS/)
  assert.match(client, /claimTrial[\s\S]*timeoutMs: LONG_REQUEST_TIMEOUT_MS/)
})

test('lost claim answer polls unknown state and never says nothing arrived', async () => {
  const states = [{ status: 'unknown' }, { status: 'unknown' }, { status: 'sent' }]
  let clock = 0
  const state = await pollClaimAfterUnknown(async () => states.shift() ?? null, {
    timeoutMs: 60000,
    intervalMs: 3000,
    sleep: async (ms) => { clock += ms },
    now: () => clock,
  })
  assert.equal(state.status, 'sent')
  assert.doesNotMatch(CLAIM_UNKNOWN_WORDS, /nothing arrived/i)
  assert.match(CLAIM_UNKNOWN_WORDS, /Do not claim again/)
  let balanceReads = 0
  const landed = await pollClaimAfterUnknown(async () => ({ status: 'unknown' }), {
    timeoutMs: 60000,
    intervalMs: 3000,
    sleep: async () => {},
    now: () => 0,
    readBalance: async () => { balanceReads += 1; return balanceReads >= 2 },
  })
  assert.equal(landed.status, 'unknown')
  assert.equal(balanceReads, 2)
  const available = await pollClaimAfterUnknown(async () => ({ status: 'available' }), {
    timeoutMs: 60000,
    sleep: async () => { throw new Error('available must not poll on') },
    now: () => 0,
  })
  assert.equal(available.status, 'available')
  const { TRIAL_CLAIM_UNKNOWN_WORDS } = await import('../src/api/paylink.ts')
  assert.doesNotMatch(TRIAL_CLAIM_UNKNOWN_WORDS, /keeps reading/)
  assert.match(TRIAL_CLAIM_UNKNOWN_WORDS, /check its balance/)
})
