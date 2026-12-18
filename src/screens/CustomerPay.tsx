import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ccc } from '@ckb-ccc/connector-react'
import '../customerPay.css'
import { client, ServiceError } from '../api/client'
import type { CustomerSession, PayLinkFeeCover, PayLinkView } from '../api/client'
import { RVD_ASSET, CKB_ASSET } from '../api/assets'
import { formatMoney } from '../api/money'
import { BrandLockup } from '../components/Brand'
import { shortAddress, useWalletAddress } from '../components/Wallet'
import {
  CLAIM_CKB_BASE_UNITS,
  CLAIM_RVD_BASE_UNITS,
  CLAIM_UNKNOWN_WORDS,
  FEE_CAP_BASE_UNITS,
  FRESH_CLAIM_MAX_PAY_BASE_UNITS,
  acceptanceFailureWords,
  acceptanceReissueDue,
  balanceAfterExact,
  checkingReconcileAction,
  claimCoverChoice,
  customerBalanceChoice,
  largestSettlingBalance,
  gatheringChoice,
  countdownWords,
  createAcceptanceIssuer,
  isNothingSentError,
  isOwnReserve,
  isWalletRejection,
  makeReadyAmounts,
  makeReadyCkbPlan,
  pollClaimAfterUnknown,
  refreshCustomerTenantIdentity,
  shouldResumeChecking,
  terminalPayLinkView,
} from '../api/paylink'
import {
  consolidateReadyChannels,
  countExtraReadyChannels,
  createFeeCoverInvoice,
  exportCustomerRecovery,
  importCustomerRecovery,
  recoveryOverwriteNames,
  ensureCustomerTenant,
  findCustomerPayment,
  listTrialChannels,
  openCustomerChannel,
  payBoundInvoice,
  pollTrialChannelReady,
  readyTrialChannel,
  trialChannelBalance,
} from '../api/trial'
import type { TrialChannelSetup } from '../api/trial'
import {
  addUdtChangeOutput,
  completeFeeAbsorbingSmallExcess,
  plainChangeMinimum,
} from '../api/udtChange'

// The customer pay page, opened from the shop code or a copied
// link. It shows the shop, the till, the amount and the expiry,
// and the customer's own wallet, claim, ready balance, fee and
// proof. Nothing else about the shop appears here, in any state,
// overlay, error or title.
//
// Order matters: link status is read before connect is offered,
// and read again at the moment of paying. A payment is reserved
// for one attempt before it is sent, the bound payment request
// is checked against the sale record before signing, and the
// receipt appears only when the recipient side confirms.

const SESSION_KEY = 'rovlo-customer-session'

type Step =
  | 'idle'
  | 'signing-session'
  | 'claiming'
  | 'claim-waiting'
  | 'opening'
  | 'paying'
  | 'checking'

type Sheet = 'wallet' | 'rabby' | 'claim' | 'make-ready' | 'pay' | 'help' | 'disconnect' | null

interface StoredSession {
  token: string
  address: string
  expiresAt: string | null
  tenantId: string | null
  claimAvailable: boolean | null
  claimServiceAvailable: boolean | null
  nextClaimAt: string | null
}

function readStoredSession(): StoredSession | null {
  try {
    const raw = window.localStorage.getItem(SESSION_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredSession>
    if (typeof parsed.token === 'string' && typeof parsed.address === 'string') {
      return {
        token: parsed.token,
        address: parsed.address,
        expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : null,
        tenantId: typeof parsed.tenantId === 'string' ? parsed.tenantId : null,
        claimAvailable: typeof parsed.claimAvailable === 'boolean' ? parsed.claimAvailable : null,
        claimServiceAvailable:
          typeof parsed.claimServiceAvailable === 'boolean' ? parsed.claimServiceAvailable : null,
        nextClaimAt: typeof parsed.nextClaimAt === 'string' ? parsed.nextClaimAt : null,
      }
    }
    return null
  } catch {
    return null
  }
}

function storeSession(session: StoredSession | null) {
  try {
    if (session === null) window.localStorage.removeItem(SESSION_KEY)
    else window.localStorage.setItem(SESSION_KEY, JSON.stringify(session))
  } catch {
    // A browser that blocks storage still runs this visit.
  }
}

function attemptKey(token: string): string {
  let hash = 0
  for (let i = 0; i < token.length; i += 1) hash = (hash * 31 + token.charCodeAt(i)) >>> 0
  return `rovlo-pay-attempt-${hash.toString(16)}`
}

interface StoredAttempt {
  attemptId: string
  paymentHash: string | null
  channelId: string | null
  readyBeforeBaseUnits: string | null
  // Set only when a reserve answer for this attempt came back
  // reserved. An attempt stored before that answer, or left
  // from an earlier visit without the marker, does not make a
  // reserved link this device's own hold.
  reserveHeld?: boolean
  address?: string | null
  feeInvoice?: string | null
}

function readAttempt(token: string): StoredAttempt | null {
  try {
    const raw = window.localStorage.getItem(attemptKey(token)) ?? window.sessionStorage.getItem(attemptKey(token))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredAttempt>
    if (typeof parsed.attemptId === 'string') {
      return {
        attemptId: parsed.attemptId,
        paymentHash: typeof parsed.paymentHash === 'string' ? parsed.paymentHash : null,
        channelId: typeof parsed.channelId === 'string' ? parsed.channelId : null,
        readyBeforeBaseUnits:
          typeof parsed.readyBeforeBaseUnits === 'string' ? parsed.readyBeforeBaseUnits : null,
        reserveHeld: parsed.reserveHeld === true,
        address: typeof parsed.address === 'string' ? parsed.address : null,
        feeInvoice: typeof parsed.feeInvoice === 'string' ? parsed.feeInvoice : null,
      }
    }
    return null
  } catch {
    return null
  }
}

function storeAttempt(token: string, attempt: StoredAttempt | null) {
  try {
    if (attempt === null) { window.localStorage.removeItem(attemptKey(token)); window.sessionStorage.removeItem(attemptKey(token)) }
    else window.localStorage.setItem(attemptKey(token), JSON.stringify(attempt))
  } catch {
    // This visit still holds the attempt in memory.
  }
}

interface OpeningIntent {
  address: string
  tenantId: string | null
  neededBaseUnits: string
  plannedReadyBaseUnits: string
  acceptanceBaseUnits: string
  updatedAt: number
  stage?: 'opening' | 'gathering'
}
function openingIntentKey(address: string): string {
  return `rovlo-customer-opening-${address.toLowerCase()}`
}
function readOpeningIntent(address: string | null): OpeningIntent | null {
  if (!address) return null
  try {
    const raw = window.localStorage.getItem(openingIntentKey(address))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<OpeningIntent>
    if (
      parsed.address?.toLowerCase() === address.toLowerCase() &&
      typeof parsed.neededBaseUnits === 'string' &&
      typeof parsed.plannedReadyBaseUnits === 'string' &&
      typeof parsed.acceptanceBaseUnits === 'string' &&
      typeof parsed.updatedAt === 'number' &&
      Date.now() - parsed.updatedAt < 24 * 60 * 60 * 1000
    ) return parsed as OpeningIntent
    return null
  } catch { return null }
}
function storeOpeningIntent(intent: OpeningIntent | null, address: string | null) {
  if (!address) return
  try {
    if (intent === null) window.localStorage.removeItem(openingIntentKey(address))
    else window.localStorage.setItem(openingIntentKey(address), JSON.stringify(intent))
  } catch { /* This visit still carries on. */ }
}

function newAttemptId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  return `attempt-${Date.now()}-${Math.floor(Math.random() * 1000000000)}`
}

function u128Le(amount: bigint): `0x${string}` {
  const bytes = new Uint8Array(16)
  let rest = amount
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Number(rest & 0xffn)
    rest >>= 8n
  }
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}` as `0x${string}`
}

function money(baseUnits: bigint): string {
  return formatMoney(baseUnits.toString(), RVD_ASSET)
}

function clockWords(iso: string | null): string | null {
  if (iso === null) return null
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return null
  return date.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function nextClaimWords(nextClaimAt: string | null, now: number): string | null {
  if (nextClaimAt === null) return null
  const ms = Date.parse(nextClaimAt) - now
  if (!Number.isFinite(ms) || ms <= 0) return 'now'
  const minutes = Math.ceil(ms / 60000)
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours <= 0) return `in ${rest}m`
  return `in ${String(hours).padStart(2, '0')}h ${String(rest).padStart(2, '0')}m`
}

export default function CustomerPay({ token }: { token: string }) {
  const { open, disconnect, wallet, isOpen } = ccc.useCcc()
  const signer = ccc.useSigner()
  const address = useWalletAddress()
  const [link, setLink] = useState<PayLinkView | null>(null)
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'notfound' | 'network'>('loading')
  const [now, setNow] = useState(() => Date.now())
  const [online, setOnline] = useState(() => navigator.onLine)
  const [sheet, setSheet] = useState<Sheet>(null)
  const [step, setStep] = useState<Step>('idle')
  const [stepWords, setStepWords] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [session, setSession] = useState<StoredSession | null>(() => readStoredSession())
  const [setup, setSetup] = useState<TrialChannelSetup | null>(null)
  const [walletRvd, setWalletRvd] = useState<bigint | null>(null)
  const [walletCkb, setWalletCkb] = useState<bigint | null>(null)
  const [fundingRvd, setFundingRvd] = useState<bigint | null>(null)
  const [fundingCkb, setFundingCkb] = useState<bigint | null>(null)
  const [readyTotal, setReadyTotal] = useState<bigint | null>(null)
  const [readyBest, setReadyBest] = useState<bigint | null>(null)
  const [settlingBest, setSettlingBest] = useState<bigint | null>(null)
  const [readyBalances, setReadyBalances] = useState<bigint[]>([])
  const [feeCloseConsent, setFeeCloseConsent] = useState<number | null>(null)
  const [recoveryConfirm, setRecoveryConfirm] = useState<string[] | null>(null)
  const [balancesBusy, setBalancesBusy] = useState(false)
  const [attempt, setAttempt] = useState<StoredAttempt | null>(() => readAttempt(token))
  const [feeCover, setFeeCover] = useState<PayLinkFeeCover | null>(null)
  const [feeCoverBusy, setFeeCoverBusy] = useState(false)
  const [recoveryPassword, setRecoveryPassword] = useState('')
  const [recoveryText, setRecoveryText] = useState('')
  const [recoveryBusy, setRecoveryBusy] = useState(false)
  const feeCoverRunningRef = useRef(false)
  const [checkingSince, setCheckingSince] = useState<number | null>(null)
  const [done, setDone] = useState(false)
  const busyRef = useRef(false)
  // Checking reconciles that already ran, by attempt and action,
  // so a release or an expired notice runs once per attempt
  // however often the link read repeats the same state.
  const checkingReconciledRef = useRef<Set<string>>(new Set())
  const connectTriedRef = useRef(false)
  const autoProveRef = useRef<string | null>(null)
  const wasOpenRef = useRef(false)
  const addressRef = useRef<string | null>(null)

  const amount = useMemo(() => {
    try {
      return BigInt(link?.amountBaseUnits ?? '0')
    } catch {
      return 0n
    }
  }, [link])
  const feeCap = (() => {
    try {
      return BigInt(link?.paymentFeeCapBaseUnits ?? FEE_CAP_BASE_UNITS.toString())
    } catch {
      return FEE_CAP_BASE_UNITS
    }
  })()
  const needed = amount + feeCap
  const claimRvd = (() => {
    try {
      return BigInt(link?.trialClaim.amountRvdBaseUnits ?? CLAIM_RVD_BASE_UNITS.toString())
    } catch {
      return CLAIM_RVD_BASE_UNITS
    }
  })()
  const claimCkb = (() => {
    try {
      return BigInt(link?.trialClaim.amountCkbBaseUnits ?? CLAIM_CKB_BASE_UNITS.toString())
    } catch {
      return CLAIM_CKB_BASE_UNITS
    }
  })()
  const freshMax = (() => {
    try {
      return BigInt(
        link?.trialClaim.freshWalletMaxClearBaseUnits ?? FRESH_CLAIM_MAX_PAY_BASE_UNITS.toString(),
      )
    } catch {
      return FRESH_CLAIM_MAX_PAY_BASE_UNITS
    }
  })()
  // Reserved under a marked successful reserve by this device
  // can carry on paying. Reserved or checking beside an
  // unmarked attempt is another payer, and this page waits
  // instead of paying over them.
  const ownReserve = isOwnReserve(link?.status, attempt)
  const payable =
    link !== null &&
    (link.status === 'waiting' || link.status === 'opened' || ownReserve) &&
    step !== 'checking' &&
    attempt?.paymentHash == null
  const sessionHere =
    session !== null &&
    address !== null &&
    session.address === address &&
    (session.expiresAt === null || Date.parse(session.expiresAt) > now)
  const wrongNetwork = address !== null && !address.startsWith('ckt1')
  const tenantIdentity = session ? { address: session.address, tenantId: session.tenantId } : null

  // Returning wallet, older stored session: refresh the tenant
  // binding from the service before ensure can decide to
  // register, and keep the refreshed binding for next visit.
  const ensureTenant = async (amount: bigint) => {
    const identity = await refreshCustomerTenantIdentity(tenantIdentity!, () =>
      client.getCustomerClaimState(session!.token),
    )
    if (identity.tenantId && identity.tenantId !== session!.tenantId) {
      const stored = { ...session!, tenantId: identity.tenantId }
      setSession(stored)
      storeSession(stored)
    }
    return ensureCustomerTenant(session!.token, amount, identity)
  }

  // Title and link preview words stay customer plain on this page.
  useEffect(() => {
    const previousTitle = document.title
    document.title = 'Pay with Rovlo'
    const meta = document.querySelector('meta[name="description"]')
    const previousMeta = meta?.getAttribute('content') ?? null
    meta?.setAttribute('content', 'Pay a shop sale with Rovlo. Testnet trial unit, no cash value.')
    return () => {
      document.title = previousTitle
      if (meta && previousMeta !== null) meta.setAttribute('content', previousMeta)
    }
  }, [])

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    function goOnline() {
      setOnline(true)
    }
    function goOffline() {
      setOnline(false)
    }
    window.addEventListener('online', goOnline)
    window.addEventListener('offline', goOffline)
    return () => {
      window.removeEventListener('online', goOnline)
      window.removeEventListener('offline', goOffline)
    }
  }, [])

  const readLink = useCallback(async (): Promise<PayLinkView | null> => {
    try {
      const fresh = await client.getPayLink(token)
      setLink(fresh)
      setLoadState('ready')
      return fresh
    } catch (caught: unknown) {
      if (caught instanceof ServiceError && caught.status === 404) {
        setLoadState('notfound')
        return null
      }
      setLoadState((current) => (current === 'ready' ? current : 'network'))
      return null
    }
  }, [token])

  useEffect(() => {
    void readLink()
  }, [readLink])

  // The page follows the sale itself while it can still change.
  useEffect(() => {
    if (loadState !== 'ready' || link === null) return
    if (link.status === 'paid' || link.status === 'cancelled') return
    if (link.status === 'expired' && attempt?.paymentHash == null) return
    const timer = window.setInterval(
      () => void readLink(),
      link.status === 'checking' ? 1500 : 3000,
    )
    return () => window.clearInterval(timer)
  }, [loadState, link, attempt, readLink])

  // One shared reconcile path for the automatic reads and the
  // Check again tap, so both land in the same place: a finished
  // state clears the checking step once, an expired code with a
  // payment sent keeps its reference for the shop, and a
  // checking hold that ended releases the attempt once only
  // on a not-paid recipient-side read. Any other outcome
  // keeps the attempt and its reference with caution words,
  // because the payment may still have landed.
  const applyCheckingReconcile = async (fresh: PayLinkView) => {
    const action = checkingReconcileAction({
      status: fresh.status,
      hasPaymentHash: attempt?.paymentHash != null,
      reservationExpiresAt: fresh.reservationExpiresAt,
      nowMs: Date.now(),
      reconcileOutcome: fresh.reconcileOutcome,
    })
    if (action === 'none') return action
    const attemptId = attempt?.attemptId
    const key = attemptId ? `${attemptId}:${action}` : `no-attempt:${action}:${fresh.status}`
    if (checkingReconciledRef.current.has(key)) {
      // This reconcile already ran once for this attempt. The
      // error or release is not repeated, and a finished sale
      // still never sits in the checking step.
      if (action === 'clear-step') {
        setStep('idle')
        setCheckingSince(null)
        setError(null)
      } else if (action === 'expired-unconfirmed') {
        setStep('idle')
        setCheckingSince(null)
      }
      return action
    }
    checkingReconciledRef.current.add(key)
    if (action === 'clear-step') {
      setStep('idle')
      setCheckingSince(null)
      return action
    }
    if (!attemptId) return action
    if (action === 'expired-unconfirmed') {
      setStep('idle')
      setCheckingSince(null)
      setError(
        'This code expired and the shop has not confirmed a payment for it. Show the shop your payment reference below before paying any new code.',
      )
      return action
    }
    if (action === 'keep-reference') {
      // No not-paid read stands behind this hold ending, so
      // the attempt and its reference stay. The page keeps
      // checking; a later not-paid read releases, and a paid
      // read clears the step.
      setStep('checking')
      setError(
        'The checking hold ended, but the shop side could not confirm whether your payment landed. Do not pay again yet. Show the shop your payment reference below before paying any new code.',
      )
      return action
    }
    await client.releasePayLink(token, attemptId).catch(() => null)
    storeAttempt(token, null)
    setAttempt(null)
    setStep('idle')
    setCheckingSince(null)
    setError(
      'The shop has not confirmed a payment for this code, so this page has released the earlier attempt. You can try again while the code is valid.',
    )
    return action
  }

  // A payment sent on an earlier visit resumes as checking,
  // never as a fresh pay page, and never over a finished sale:
  // a paid, expired, or cancelled code stays finished.
  useEffect(() => {
    if (
      link !== null &&
      shouldResumeChecking({
        status: link.status,
        hasPaymentHash: attempt?.paymentHash != null,
        step,
      })
    ) {
      setStep('checking')
      setCheckingSince((current) => current ?? Date.now())
    }
  }, [attempt, step, link])

  // Checking reconciles itself as link reads land, with no tap
  // needed, through the same path as Check again.
  useEffect(() => {
    if (link === null) return
    if (step !== 'checking' && attempt?.paymentHash == null) return
    void applyCheckingReconcile(link)
    // The reconcile reads the attempt and step of this render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link, step, attempt, token])

  // Connect sheet closed with no wallet: say so plainly, with the
  // shop and amount unchanged and nothing moved.
  useEffect(() => {
    if (isOpen) wasOpenRef.current = true
    if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false
      if (connectTriedRef.current && !address) {
        setNotice('Connection did not finish. Nothing moved and the sale is unchanged. Try connecting again.')
      }
      connectTriedRef.current = false
    }
  }, [isOpen, address])

  // Account switch or disconnect: balances and session belong to
  // the wallet they were read for, so they are read again.
  useEffect(() => {
    if (addressRef.current === address) return
    const first = addressRef.current === null && address !== null
    addressRef.current = address
    if (first) return
    setSetup(null)
    setWalletRvd(null)
    setWalletCkb(null)
    setFundingRvd(null)
    setFundingCkb(null)
    setReadyTotal(null)
    setReadyBest(null)
    setReadyBalances([])
    setSettlingBest(null)
    setRecoveryConfirm(null)
    setFeeCloseConsent(null)
    setError(null)
    if (address !== null) {
      setNotice('Wallet changed. Balances are being read again for this wallet.')
    }
  }, [address])

  const readExternalBalances = useCallback(async (): Promise<{ rvd: bigint; ckb: bigint; plainCkb: bigint } | null> => {
    if (!signer || !address || !address.startsWith('ckt1')) return null
    const addressObj = await signer.getRecommendedAddressObj()
    const rvdType = ccc.Script.from({
      codeHash: RVD_ASSET.udtTypeScript!.codeHash,
      hashType: RVD_ASSET.udtTypeScript!.hashType,
      args: RVD_ASSET.udtTypeScript!.args,
    })
    let rvd = 0n
    for await (const cell of signer.client.findCells({
      script: addressObj.script,
      scriptType: 'lock',
      scriptSearchMode: 'exact',
      filter: { script: rvdType },
    })) {
      rvd += BigInt(ccc.numToHex(ccc.udtBalanceFrom(cell.outputData)))
    }
    let ckb = 0n
    let plainCkb = 0n
    for await (const cell of signer.client.findCells({
      script: addressObj.script,
      scriptType: 'lock',
      scriptSearchMode: 'exact',
    })) {
      const capacity = BigInt(ccc.numToHex(cell.cellOutput.capacity))
      ckb += capacity
      // Plain CKB is capacity a top-up can actually spend.
      // Capacity locked inside an RVD cell cannot pay it.
      if (!cell.cellOutput.type && cell.outputData.length <= 2) plainCkb += capacity
    }
    setWalletRvd(rvd)
    setWalletCkb(ckb)
    return { rvd, ckb, plainCkb }
  }, [signer, address])

  const readReadyBalances = useCallback(
    async (current: TrialChannelSetup) => {
      const channels = await listTrialChannels(current.tenant.tenantId)
      setReadyTotal(trialChannelBalance(channels))
      const ready = channels.filter((channel) => channel.ready && !channel.closed)
      setReadyBalances(ready.map((channel) => channel.localBalance))
      setReadyBest(
        ready.reduce((best, channel) => (channel.localBalance > best ? channel.localBalance : best), 0n),
      )
      setSettlingBest(largestSettlingBalance(channels))
      const funding = await current.wallet.balances().catch(() => null)
      if (funding !== null) {
        setFundingRvd(funding.rvdBalanceBaseUnits)
        setFundingCkb(funding.ckbBalanceBaseUnits)
      }
      return channels
    },
    [],
  )

  const refreshBalances = useCallback(async (): Promise<{
    walletPlusFundingBaseUnits: bigint | null
    readyTotalBaseUnits: bigint | null
    claimAvailable: boolean | null
    claimServiceAvailable: boolean | null
  } | null> => {
    if (!sessionHere || !session || amount <= 0n) return null
    setBalancesBusy(true)
    try {
      const claimState = await client.getCustomerClaimState(session.token).catch((caught: unknown) => {
        if (caught instanceof ServiceError && (caught.status === 401 || caught.status === 403)) throw caught
        return null
      })
      if (claimState !== null) {
        const stored: StoredSession = {
          ...session,
          tenantId: claimState.tenantId ?? session.tenantId,
          claimAvailable: claimState.available,
          claimServiceAvailable: claimState.serviceAvailable,
          nextClaimAt: claimState.nextClaimAt,
        }
        storeSession(stored)
        setSession(stored)
      }
      const external = await readExternalBalances().catch(() => null)
      let current = setup ?? (await ensureTenant(needed))
      setSetup(current)
      const channels = await readReadyBalances(current)
      const funding = await current.wallet.balances().catch(() => null)
      return {
        walletPlusFundingBaseUnits:
          external === null || funding === null
            ? null
            : external.rvd + funding.rvdBalanceBaseUnits,
        readyTotalBaseUnits: trialChannelBalance(channels),
        claimAvailable: claimState?.available ?? session.claimAvailable,
        claimServiceAvailable:
          claimState?.serviceAvailable ?? session.claimServiceAvailable,
      }
    } catch (caught: unknown) {
      if (caught instanceof ServiceError && (caught.status === 401 || caught.status === 403)) {
        storeSession(null)
        setSession(null)
        setSetup(null)
        setNotice('Your wallet proof has ended. Sign once more to carry on. Nothing moved.')
      } else {
        setError(
          caught instanceof Error && caught.message.includes('ready balance was set up on another device')
            ? caught.message
            : 'Your balances could not be read. Check your connection and tap Read balances again.',
        )
      }
      return null
    } finally {
      setBalancesBusy(false)
    }
  }, [sessionHere, session, amount, needed, setup, readExternalBalances, readReadyBalances])

  // Step one folds connect and proof: once a wallet connects
  // on a payable link, ask for the one proof signature without
  // another tap. A decline leaves the manual button in place.
  useEffect(() => {
    if ((!payable && !(link?.status === 'paid' && attempt?.paymentHash)) || !address || !signer || sessionHere || busyRef.current) return
    if (autoProveRef.current === address) return
    autoProveRef.current = address
    void proveWallet()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payable, link?.status, attempt?.paymentHash, address, signer, sessionHere])

  // Background return resumes from the latest render values,
  // never a stale closure: the handlers live in a ref that
  // every render refreshes.
  const resumeHandlersRef = useRef<{
    readLink: () => Promise<unknown>
    refreshBalances: () => Promise<void>
    runFeeCover: () => Promise<void>
    resumeOpening: () => Promise<void>
    sessionHere: boolean
    paidWithAttempt: boolean
  } | null>(null)
  useEffect(() => {
    const resume = () => {
      if (document.visibilityState === 'hidden') return
      const handlers = resumeHandlersRef.current
      if (!handlers) return
      void handlers.readLink()
      if (handlers.sessionHere) void handlers.refreshBalances()
      if (handlers.paidWithAttempt) void handlers.runFeeCover()
      void handlers.resumeOpening()
    }
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('pageshow', resume)
    window.addEventListener('online', resume)
    return () => {
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('pageshow', resume)
      window.removeEventListener('online', resume)
    }
  }, [])

  // A fee cover from the last sale can land moments after this
  // link opens. While the ready balance is short, read again on
  // a short timer so the next sale starts by itself when it
  // lands, with no extra tap.
  useEffect(() => {
    if (!payable || !sessionHere || readyBest === null || readyBest >= needed) return
    const timer = window.setInterval(() => {
      if (!busyRef.current) void refreshBalances()
    }, 5000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payable, sessionHere, readyBest, needed])

  useEffect(() => {
    if (!sessionHere || !session?.nextClaimAt) return
    const delay = Date.parse(session.nextClaimAt) - Date.now()
    if (!Number.isFinite(delay)) return
    if (delay <= 0) {
      if (session.claimAvailable === false) void refreshBalances()
      return
    }
    const timer = window.setTimeout(() => void refreshBalances(), Math.min(delay + 250, 2147483647))
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionHere, session?.nextClaimAt, session?.claimAvailable])

  useEffect(() => {
    if (payable && sessionHere && readyTotal === null && !balancesBusy) {
      void refreshBalances()
    }
    // One read when the session and sale are both known; the
    // buttons below read again on demand.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payable, sessionHere, readyTotal])

  async function proveWallet() {
    if (!signer || !address || busyRef.current) return
    busyRef.current = true
    setStep('signing-session')
    setError(null)
    setNotice(null)
    try {
      const challenge = await client.customerWalletChallenge()
      const sig = await signer.signMessage(challenge.message)
      const verified: CustomerSession = await client.customerWalletVerify({
        challengeId: challenge.challengeId,
        address,
        walletName: wallet?.name,
        signature: { signature: sig.signature, identity: sig.identity, signType: sig.signType },
      })
      if (!verified.token) {
        throw new Error('No customer token came back.')
      }
      let claimAvailable = verified.claim.available
      let claimServiceAvailable = verified.claim.serviceAvailable
      let nextClaimAt = verified.claim.nextClaimAt
      let tenantId = verified.tenantId
      const state = await client.getCustomerClaimState(verified.token).catch(() => null)
      if (state !== null) {
        claimAvailable = state.available
        claimServiceAvailable = state.serviceAvailable
        nextClaimAt = state.nextClaimAt
        tenantId = state.tenantId ?? tenantId
      }
      const stored: StoredSession = {
        token: verified.token,
        address: verified.address,
        expiresAt: verified.expiresAt,
        tenantId,
        claimAvailable,
        claimServiceAvailable,
        nextClaimAt,
      }
      storeSession(stored)
      setSession(stored)
      setReadyTotal(null)
      setReadyBest(null)
      setReadyBalances([])
      setSettlingBest(null)
      setSetup(null)
    } catch (caught: unknown) {
      if (isWalletRejection(caught)) {
        setError('You declined in the wallet, so nothing was proved and nothing moved. The sale is unchanged.')
      } else {
        setError('Wallet proof did not work. Check your wallet and connection, then try again. Nothing moved.')
      }
    } finally {
      busyRef.current = false
      setStep('idle')
    }
  }

  async function doClaim(): Promise<boolean> {
    if (!sessionHere || !session || !address || busyRef.current) return false
    busyRef.current = true
    const fresh = await readLink()
    if (
      fresh === null ||
      (fresh.status !== 'waiting' && fresh.status !== 'opened' && !ownReserve)
    ) {
      setSheet(null)
      setError(
        fresh?.status === 'reserved' || fresh?.status === 'checking'
          ? 'A payment for this sale is already under way, so no claim was sent. Wait for it to finish.'
          : 'This code can no longer be paid, so no claim was sent. Ask the shop for a new code.',
      )
      busyRef.current = false
      return false
    }
    // The claim itself is guarded, not only its buttons: one
    // claim plus what this wallet already holds must be able
    // to start this sale, or no claim is sent. Balances not
    // read yet are read first and never counted as zero.
    let cover = claimCoverChoice({
      walletPlusFundingBaseUnits:
        walletRvd === null || fundingRvd === null ? null : walletRvd + fundingRvd,
      readyTotalBaseUnits: readyTotal,
      claimAvailable: session.claimAvailable,
      claimServiceAvailable: session.claimServiceAvailable,
      claimBaseUnits: claimRvd,
      neededBaseUnits: needed,
    })
    if (cover === 'unknown') {
      const freshBalances = await refreshBalances()
      cover =
        freshBalances === null
          ? 'unknown'
          : claimCoverChoice({
              walletPlusFundingBaseUnits: freshBalances.walletPlusFundingBaseUnits,
              readyTotalBaseUnits: freshBalances.readyTotalBaseUnits,
              claimAvailable: freshBalances.claimAvailable,
              claimServiceAvailable: freshBalances.claimServiceAvailable,
              claimBaseUnits: claimRvd,
              neededBaseUnits: needed,
            })
    }
    if (cover !== 'cover') {
      setSheet(null)
      setError(
        cover === 'short'
          ? 'One claim plus what this wallet already holds will not cover this sale, so no claim was sent. Pay from a wallet that already holds enough, or ask the shop to split the sale or make a new code.'
          : 'Your balances could not be read, so no claim was sent. Tap Read balances, then try again.',
      )
      busyRef.current = false
      return false
    }
    setSheet(null)
    setStep('claiming')
    setStepWords('Claim sent. Waiting for it to land in your wallet. Do not claim again.')
    setError(null)
    setNotice(null)
    try {
      const before = walletRvd ?? (await readExternalBalances().catch(() => null))?.rvd ?? 0n
      const claimed = await client.claimCustomer(session.token, address)
      const stored: StoredSession = {
        token: session.token,
        address,
        expiresAt: session.expiresAt,
        tenantId: session.tenantId,
        claimAvailable: false,
        claimServiceAvailable: claimed.serviceAvailable,
        nextClaimAt: claimed.nextClaimAt,
      }
      storeSession(stored)
      setSession(stored)
      if (claimed.serviceAvailable === false) {
        setStep('idle')
        setStepWords(null)
        setError('Claims are not available on this service right now. Nothing was sent.')
        return false
      }
      const claimedLongAgo =
        claimed.claimedAt !== null && Date.now() - Date.parse(claimed.claimedAt) > 120000
      if (claimed.status !== 'sent' && claimed.status !== 'sending' && claimed.status !== 'unknown') {
        setStep('idle')
        setStepWords(null)
        setError('No claim is left for this wallet right now. Your balances below are still yours to use.')
        void refreshBalances()
        return false
      }
      if (claimedLongAgo) {
        setStep('idle')
        setStepWords(null)
        setError('This wallet already claimed inside the last 24 hours. Nothing was sent again.')
        void refreshBalances()
        return false
      }
      if (claimed.status === 'unknown') {
        setNotice(
          'The claim send could not be confirmed. Do not claim again. This page reads your balance while it settles.',
        )
      }
      setSetup(null)
      setStep('claim-waiting')
      const deadline = Date.now() + 180000
      let landed = false
      for (;;) {
        const balances = await readExternalBalances().catch(() => null)
        if (balances !== null && balances.rvd >= before + claimRvd - 1n) { landed = true; break }
        if (balances !== null && balances.rvd >= needed) { landed = true; break }
        if (Date.now() >= deadline) {
          setNotice(
            'Your claim is on its way and has not landed yet. Keep this page open, or tap Read balances again in a short while. Do not claim again.',
          )
          break
        }
        await new Promise((resolve) => window.setTimeout(resolve, 1000))
      }
      setStep('idle')
      setStepWords(null)
      setReadyTotal(null)
      return landed
    } catch (caught: unknown) {
      setStep('idle')
      setStepWords(null)
      if (caught instanceof ServiceError) {
        const details = caught.details ?? {}
        const nextClaimAt =
          typeof details.nextClaimAt === 'string'
            ? details.nextClaimAt
            : caught.retryAfterSeconds !== null
              ? new Date(Date.now() + caught.retryAfterSeconds * 1000).toISOString()
              : null
        if ((caught.status === 409 || caught.status === 429) && nextClaimAt !== null) {
          const stored: StoredSession = { ...session, claimAvailable: false, nextClaimAt }
          storeSession(stored)
          setSession(stored)
          setError('No claim is left for this wallet right now. Your balances below are still yours to use.')
          return false
        }
        if (caught.status === 401 || caught.status === 403) {
          storeSession(null)
          setSession(null)
          setError('Your wallet proof has ended. Sign once more, then claim. Nothing was sent.')
          return false
        }
        if (caught.detailsReason === 'trial_unavailable' || caught.status === 503) {
          setError('Claims are not available on this service right now. Nothing was sent.')
          return false
        }
      }
      // A lost answer (including a long-wait timeout) is
      // unknown state: the claim may have landed. Poll the
      // standing claim state and balance; never say nothing
      // arrived on this path.
      setStep('claim-waiting')
      setNotice(CLAIM_UNKNOWN_WORDS)
      let landedBalance = false
      const state = await pollClaimAfterUnknown(
        () => client.getCustomerClaimState(session.token).catch(() => null),
        {
          readBalance: async () => {
            const balances = await readExternalBalances().catch(() => null)
            landedBalance = balances !== null && balances.rvd >= needed
            return landedBalance
          },
        },
      )
      setStep('idle')
      setStepWords(null)
      if (landedBalance) return true
      if (state !== null && state.status === 'available') {
        setNotice('That claim did not land. You can tap Claim again when you are ready.')
      } else if (state !== null && (state.status === 'sent' || state.status === 'sending')) {
        setNotice(
          'Your claim is on its way and has not landed yet. Keep this page open, or tap Read balances again in a short while. Do not claim again.',
        )
      }
      return false
    } finally {
      busyRef.current = false
    }
  }

  // One tap for a fresh customer: claim, wait for it to land,
  // then make the balance ready. Pay stays its own tap.
  async function claimAndMakeReady() {
    const landed = await doClaim()
    if (landed) await makeReady()
  }

  // Move the planned ready balance in one wallet signature,
  // with enough CKB capacity for the channel to open, then open
  // the channel for that exact amount. Parked RVD never moves
  // again: a retry signs only a plain CKB top-up when capacity
  // is short. A
  // transfer already sent from this device is waited on, never
  // repeated while it may still confirm.
  async function makeReady() {
    if (!sessionHere || !session || !signer || !address || busyRef.current) return
    const fresh = await readLink()
    if (
      fresh === null ||
      (fresh.status !== 'waiting' && fresh.status !== 'opened' && !ownReserve)
    ) {
      setSheet(null)
      setError(
        fresh?.status === 'reserved' || fresh?.status === 'checking'
          ? 'A payment for this sale is already under way, so nothing was moved. Wait for it to finish.'
          : 'This code can no longer be paid, so nothing was moved. Ask the shop for a new code.',
      )
      return
    }
    busyRef.current = true
    setSheet(null)
    setStep('opening')
    setError(null)
    setNotice(null)
    const transferKey = `rovlo-customer-transfer-${address}`
    let fundsParked = false
    try {
      setStepWords('Setting up your ready balance…')
      let current = setup ?? (await ensureTenant(needed))
      setSetup(current)
      const channels = await listTrialChannels(current.tenant.tenantId)
      if (readyTrialChannel(channels) !== null) {
        await readReadyBalances(current)
        const best = channels
          .filter((channel) => channel.ready && !channel.closed)
          .reduce((top, channel) => (channel.localBalance > top ? channel.localBalance : top), 0n)
        if (best >= needed) {
          setStep('idle')
          setStepWords(null)
          return
        }
      }
      // An opening already in flight finishes first. Nothing
      // closes, moves, or opens over it.
      const openingInFlight = channels.some(
        (channel) =>
          !channel.closed && !channel.ready && !channel.failureReason &&
          channel.state !== 'ShuttingDown',
      )
      if (openingInFlight) {
        setStepWords('Your ready balance is still opening. This page updates itself when it is ready.')
        const ready = await pollTrialChannelReady(current.tenant.tenantId, (list) => {
          if (readyTrialChannel(list)) setReadyTotal(trialChannelBalance(list))
        })
        await readReadyBalances(current).catch(() => null)
        setStep('idle')
        setStepWords(null)
        if (ready?.ready && ready.localBalance >= needed) {
          storeOpeningIntent(null, address)
          setNotice('Ready to pay. Check the amount, then pay the shop.')
        } else if (ready?.failureReason) {
          setError('The ready balance could not open. Your RVD is held in the ready-balance wallet and nothing is lost. Tap Make it ready to pay again to resume opening. Your RVD does not move again.')
        } else {
          setError('Your ready balance is still opening. Tap Make it ready to pay again to check it. Nothing new was sent.')
        }
        return
      }
      let funding = await current.wallet.balances()
      setFundingRvd(funding.rvdBalanceBaseUnits)
      setFundingCkb(funding.ckbBalanceBaseUnits)
      const externalBefore = await readExternalBalances()
      if (externalBefore === null) throw new Error('Balances could not be read.')
      const readyChannels = channels.filter((channel) => channel.ready && !channel.closed)
      const intent = readOpeningIntent(address)
      const intentForTenant =
        intent && (intent.tenantId === null || intent.tenantId === current.tenant.tenantId)
          ? intent
          : null
      const intentPlanned =
        intentForTenant && BigInt(intentForTenant.neededBaseUnits) === needed
          ? BigInt(intentForTenant.plannedReadyBaseUnits)
          : null
      // A ready channel closes only when gathering is the only
      // way this sale can start. When the wallet plus parked
      // funding can open a full channel, it opens without
      // closing a ready balance first.
      const choice = gatheringChoice({
        readyBalancesBaseUnits: readyChannels.map((channel) => channel.localBalance),
        neededBaseUnits: needed,
        fundingBaseUnits: funding.rvdBalanceBaseUnits,
        walletBaseUnits: externalBefore.rvd,
      })
      if (choice === 'gather') {
        storeOpeningIntent({
          address,
          tenantId: current.tenant.tenantId,
          neededBaseUnits: needed.toString(),
          plannedReadyBaseUnits: (intentPlanned ?? needed).toString(),
          acceptanceBaseUnits: (intentPlanned ?? needed).toString(),
          updatedAt: Date.now(),
          stage: 'gathering',
        }, address)
        setStepWords(
          'Gathering your ready balance into one balance that can pay this sale. This closes the smaller ready balance and returns its RVD here, then one balance opens. Your RVD is safe throughout.',
        )
        await consolidateReadyChannels(current)
        funding = await current.wallet.balances()
        setFundingRvd(funding.rvdBalanceBaseUnits)
        setFundingCkb(funding.ckbBalanceBaseUnits)
        setReadyTotal(0n)
        setReadyBest(0n)
        setReadyBalances([])
        setSettlingBest(0n)
      } else if (choice === 'cannot-reach' && readyChannels.length > 0) {
        setStep('idle')
        setStepWords(null)
        setError(
          'Your ready balance plus what this wallet holds will not cover this sale, so nothing was closed or moved. Claim trial RVD if you can, connect a wallet that holds enough, or ask the shop to split the sale.',
        )
        return
      }
      const amounts = makeReadyAmounts(
        needed,
        funding.rvdBalanceBaseUnits,
        externalBefore.rvd,
        claimRvd,
      )
      const plannedReady =
        intentPlanned !== null && funding.rvdBalanceBaseUnits >= intentPlanned
          ? intentPlanned
          : amounts.plannedReadyBaseUnits
      const acceptanceAmount =
        intentPlanned !== null && funding.rvdBalanceBaseUnits >= intentPlanned
          ? BigInt(intentForTenant!.acceptanceBaseUnits)
          : amounts.acceptanceBaseUnits
      storeOpeningIntent({
        address,
        tenantId: current.tenant.tenantId,
        neededBaseUnits: needed.toString(),
        plannedReadyBaseUnits: plannedReady.toString(),
        acceptanceBaseUnits: acceptanceAmount.toString(),
        updatedAt: Date.now(),
        stage: 'opening',
      }, address)
      if (current.wallet.fundingAmountBaseUnits() !== plannedReady) {
        current = await ensureTenant(plannedReady)
        setSetup(current)
        funding = await current.wallet.balances()
        setFundingRvd(funding.rvdBalanceBaseUnits)
        setFundingCkb(funding.ckbBalanceBaseUnits)
      }
      const rvdMove = funding.rvdBalanceBaseUnits >= plannedReady ? 0n : plannedReady - funding.rvdBalanceBaseUnits
      fundsParked = funding.rvdBalanceBaseUnits >= plannedReady
      const { script: fundingLock } = await ccc.Address.fromString(
        current.fundingAddress,
        signer.client,
      )
      const ckbPlan = makeReadyCkbPlan({
        fundingCkbBaseUnits: funding.ckbBalanceBaseUnits,
        minCkbBaseUnits: current.minCkbBaseUnits,
        rvdMoveBaseUnits: rvdMove,
        walletRvdBaseUnits: externalBefore.rvd,
        plainCellMinimumBaseUnits: plainChangeMinimum(fundingLock.args),
      })
      const ckbShortfall = ckbPlan.shortfallBaseUnits

      if (rvdMove > 0n || ckbShortfall > 0n) {
        let pendingHash: string | null = null
        try {
          pendingHash = window.localStorage.getItem(transferKey)
        } catch {
          pendingHash = null
        }
        if (pendingHash) {
          setStepWords('Your transfer is confirming. This page updates itself when it lands.')
          const landed = await signer.client
            .waitTransaction(pendingHash, 0, 120000, 1000)
            .catch(() => undefined)
          if (landed) {
            try {
              window.localStorage.removeItem(transferKey)
            } catch {
              // Balances are read again either way.
            }
            busyRef.current = false
            setStep('idle')
            setStepWords(null)
            return makeReady()
          }
          setStep('idle')
          setStepWords(null)
          setError(
            'Your transfer has not confirmed yet. Wait a short while and tap Make it ready to pay again. Nothing new was sent.',
          )
          return
        }

        const external = externalBefore
        const ckbToMove = ckbPlan.moveCapacityBaseUnits
        if (external.rvd < rvdMove) {
          setStep('idle')
          setStepWords(null)
          setError(
            `Your wallet holds ${money(external.rvd)} and ${money(rvdMove)} more needs to move to make this sale ready. Claim trial RVD if you can, or connect a wallet that holds enough.`,
          )
          return
        }
        // Check capacity honestly before signing. An RVD move
        // needs total wallet capacity for the funding cell, the
        // change cell back to the wallet and fee spare, so a
        // wallet that cannot carry opening stops here with its
        // RVD still in the wallet, never parked and stalled. A
        // parked retry needs plain wallet CKB for the top-up
        // cell and its fee.
        const walletCapacity = rvdMove > 0n ? external.ckb : external.plainCkb
        if (walletCapacity < ckbPlan.walletCapacityNeededBaseUnits) {
          setStep('idle')
          setStepWords(null)
          setError(
            rvdMove > 0n
              ? 'Your wallet needs a little more testnet CKB for capacity and fees before this can open. Nothing moved. Add testnet CKB to this wallet, then try again. The trial claim includes 170 testnet CKB where you are eligible.'
              : 'Your RVD is held in the ready-balance wallet and nothing is lost. Opening needs a small testnet CKB top-up, and this wallet does not hold enough plain testnet CKB for it. Add testnet CKB to this wallet, then tap Make it ready to pay again. Your RVD does not move again.',
          )
          return
        }

        setStepWords('Building your transfer…')
        const rvdType = ccc.Script.from({
          codeHash: RVD_ASSET.udtTypeScript!.codeHash,
          hashType: RVD_ASSET.udtTypeScript!.hashType,
          args: RVD_ASSET.udtTypeScript!.args,
        })
        const tx = ccc.Transaction.default()
        // Small excess capacity rides on the change cell (or the
        // funding cell when there is no change): a fresh claim
        // leaves too little excess for a plain change cell.
        let absorbIndex = 0
        if (rvdMove > 0n) {
          tx.addOutput({ lock: fundingLock, type: rvdType, capacity: ckbToMove }, u128Le(rvdMove))
          const xudtKnown = await signer.client.getKnownScript(ccc.KnownScript.XUdt)
          for (const info of xudtKnown.cellDeps) tx.addCellDeps(info.cellDep)
          await tx.completeInputsByUdt(signer, rvdType)
          const change = await addUdtChangeOutput(tx, signer, rvdType)
          if (change > 0n) absorbIndex = tx.outputs.length - 1
        } else if (ckbShortfall > 0n) {
          tx.addOutput({ lock: fundingLock, capacity: ckbToMove })
        }
        await tx.completeInputsByCapacity(signer)
        await completeFeeAbsorbingSmallExcess(tx, signer, absorbIndex)
        setStepWords(
          'Waiting for your wallet to sign the transfer… If no prompt is showing, open your wallet app or extension.',
        )
        const signed = await signer.signTransaction(tx)
        const hash = signed.hash()
        try {
          window.localStorage.setItem(transferKey, hash)
        } catch {
          // The wait below still runs for this visit.
        }
        setStepWords('Transfer signed. Sending it to CKB testnet…')
        try {
          await Promise.race([
            signer.client.sendTransaction(signed),
            new Promise((resolve) => window.setTimeout(resolve, 30000)),
          ])
        } catch (caught: unknown) {
          const textValue = caught instanceof Error ? caught.message : ''
          if (!/already|known|duplicate/i.test(textValue)) {
            const seen = await signer.client.getTransaction(hash).catch(() => null)
            if (!seen) {
              try {
                window.localStorage.removeItem(transferKey)
              } catch {
                // Nothing was sent, so a retry starts clean.
              }
              throw caught
            }
          }
        }
        setStepWords('Transfer sent. Waiting for CKB testnet to confirm…')
        const landed = await signer.client.waitTransaction(hash, 0, 180000, 1000).catch(() => undefined)
        if (!landed) {
          setStep('idle')
          setStepWords(null)
          setError(
            'Your transfer has not confirmed yet. Wait a short while and tap Make it ready to pay again. Nothing new was sent.',
          )
          return
        }
        try {
          window.localStorage.removeItem(transferKey)
        } catch {
          // Balances are read again before anything else moves.
        }
        const after = await current.wallet.balances()
        setFundingRvd(after.rvdBalanceBaseUnits)
        setFundingCkb(after.ckbBalanceBaseUnits)
        fundsParked = after.rvdBalanceBaseUnits >= plannedReady
        if (after.rvdBalanceBaseUnits < plannedReady || after.ckbBalanceBaseUnits < ckbPlan.targetBaseUnits) {
          setStep('idle')
          setStepWords(null)
          setError(
            'The ready balance is still short of what this sale needs. Your RVD is safe in your wallet or in the ready-balance wallet. Try again in a short while. Retrying resumes opening and your RVD does not move again.',
          )
          return
        }
      }

      setStepWords('Opening your ready balance. This can take a while on testnet…')
      let opened
      // Acceptance runs beside the opening and is re-issued
      // while the channel opens: an acceptance sent before the
      // opening existed can miss it, and the opening then waits
      // unmatched. One acceptance runs at a time, however often
      // re-issue comes due while it is still running, and only
      // the latest run can set the kept error. The service
      // detail goes to the console only; this page shows fixed
      // plain words.
      const acceptance = createAcceptanceIssuer(
        () => client.acceptCustomerChannel(session.token, acceptanceAmount.toString()),
        {
          onError: (caught: unknown) => console.error('Channel acceptance failed', caught),
        },
      )
      const issueAcceptance = (): Promise<void> => acceptance.issue()
      const acceptanceStartedAt = Date.now()
      const acceptanceTimer = window.setInterval(() => {
        if (Date.now() - acceptanceStartedAt > 180000) {
          window.clearInterval(acceptanceTimer)
          return
        }
        if (acceptanceReissueDue(acceptance.lastIssuedAtMs, Date.now())) void issueAcceptance()
      }, 5000)
      const acceptanceWords = (): string => {
        const words = acceptanceFailureWords(acceptance.error)
        return words ? ` ${words}` : ''
      }
      try {
        const accepting = issueAcceptance()
        opened = await openCustomerChannel(current)
        await accepting
      } catch (caught: unknown) {
        const textValue = caught instanceof Error ? caught.message : ''
        if (/capacity/i.test(textValue)) {
          setStepWords('Preparing your RVD, then opening again…')
          await current.wallet.consolidateRvd().catch(() => null)
          const after = await listTrialChannels(current.tenant.tenantId).catch(() => [])
          if (!readyTrialChannel(after) && !after.some((channel) => !channel.closed && !channel.failureReason)) {
            const accepting = issueAcceptance()
            opened = await openCustomerChannel(current)
            await accepting
          } else {
            opened = after.find((channel) => !channel.closed) ?? after[0]
          }
        } else {
          throw caught
        }
      }
      if (opened?.failureReason) {
        setStep('idle')
        setStepWords(null)
        console.error('Ready balance opening failed', opened.failureReason ?? acceptance.error)
        window.clearInterval(acceptanceTimer)
        setError(
          `The ready balance could not open. Your RVD is held in the ready-balance wallet and nothing is lost. Tap Make it ready to pay again to resume opening. Your RVD does not move again.${acceptanceWords()}`,
        )
        return
      }
      if (!opened?.ready) {
        setStepWords('Transfer confirmed. Your ready balance is opening. This page updates itself when it is ready.')
        const ready = await pollTrialChannelReady(current.tenant.tenantId, (list) => {
          if (readyTrialChannel(list)) {
            setReadyTotal(trialChannelBalance(list))
          } else if (acceptanceReissueDue(acceptance.lastIssuedAtMs, Date.now())) {
            void issueAcceptance()
          }
        })
        if (!ready?.ready) {
          setStep('idle')
          setStepWords(null)
          console.error('Ready balance opening failed', ready?.failureReason ?? acceptance.error)
          window.clearInterval(acceptanceTimer)
          setError(
            ready?.failureReason
              ? `The ready balance could not open. Your RVD is held in the ready-balance wallet and nothing is lost. Tap Make it ready to pay again to resume opening. Your RVD does not move again.${acceptanceWords()}`
              : `Your ready balance is still opening. Tap Make it ready to pay again to check it. Nothing new was sent.${acceptanceWords()}`,
          )
          return
        }
      }
      window.clearInterval(acceptanceTimer)
      await readReadyBalances(current)
      await readExternalBalances().catch(() => null)
      setStep('idle')
      setStepWords(null)
      storeOpeningIntent(null, address)
      setNotice('Ready to pay. Check the amount, then pay the shop.')
    } catch (caught: unknown) {
      setStep('idle')
      setStepWords(null)
      if (isWalletRejection(caught)) {
        storeOpeningIntent(null, address)
        setError('You declined in the wallet. Your RVD is still in your wallet, no ready balance was opened, and the sale is still waiting.')
      } else if (caught instanceof ServiceError && (caught.status === 401 || caught.status === 403)) {
        storeSession(null)
        setSession(null)
        setSetup(null)
        setError('Your wallet proof has ended. Sign once more to carry on. Nothing moved.')
      } else if (
        caught instanceof Error &&
        caught.message.includes('ready balance was set up on another device')
      ) {
        setError(caught.message)
      } else {
        console.error('Ready balance opening failed', caught)
        setError(
          fundsParked
            ? 'The ready balance could not be opened. Your RVD is held in the ready-balance wallet and nothing is lost. Tap Make it ready to pay again to resume opening. Your RVD does not move again.'
            : 'The ready balance could not be opened. Your RVD stays in your wallet and nothing is lost.',
        )
      }
    } finally {
      busyRef.current = false
    }
  }


  const openingResumeRef = useRef<string | null>(null)
  // Refresh and background return resume only what needs no
  // wallet signature: an opening already in flight is followed
  // and its acceptance re-issued, a gathering close is read
  // back, and a pending transfer is waited on. Anything that
  // could ask the wallet to sign waits for the customer tap,
  // with plain words saying so.
  async function resumeOpening() {
    if (!payable || !sessionHere || !session || !address || busyRef.current) return
    const intent = readOpeningIntent(address)
    const transferPending = (() => {
      try { return window.localStorage.getItem(`rovlo-customer-transfer-${address}`) } catch { return null }
    })()
    if (!intent && !transferPending) return
    const key = `${address}:${intent?.updatedAt ?? 'transfer'}:${needed.toString()}`
    if (openingResumeRef.current === key) return
    openingResumeRef.current = key
    try {
      const current = setup ?? (await ensureTenant(needed))
      setSetup(current)
      if (intent && intent.tenantId !== null && intent.tenantId !== current.tenant.tenantId) {
        storeOpeningIntent(null, address)
        return
      }
      const channels = await listTrialChannels(current.tenant.tenantId).catch(() => [])
      const best = channels
        .filter((channel) => channel.ready && !channel.closed)
        .reduce((top, channel) => (channel.localBalance > top ? channel.localBalance : top), 0n)
      if (best >= needed) {
        storeOpeningIntent(null, address)
        await readReadyBalances(current).catch(() => null)
        return
      }
      const opening = channels.some(
        (channel) =>
          !channel.closed && !channel.ready && !channel.failureReason &&
          channel.state !== 'ShuttingDown',
      )
      if (opening) {
        const acceptanceAmount = intent
          ? BigInt(intent.acceptanceBaseUnits)
          : needed
        const acceptance = createAcceptanceIssuer(
          () => client.acceptCustomerChannel(session.token, acceptanceAmount.toString()),
          { onError: (caught: unknown) => console.error('Channel acceptance failed', caught) },
        )
        void acceptance.issue()
        const ready = await pollTrialChannelReady(
          current.tenant.tenantId,
          (list) => {
            if (readyTrialChannel(list)) {
              setReadyTotal(trialChannelBalance(list))
            } else if (acceptanceReissueDue(acceptance.lastIssuedAtMs, Date.now())) {
              void acceptance.issue()
            }
          },
          60000,
        )
        await readReadyBalances(current).catch(() => null)
        if (ready?.ready && ready.localBalance >= needed) {
          storeOpeningIntent(null, address)
          setNotice('Ready to pay. Check the amount, then pay the shop.')
        } else if (!ready?.failureReason) {
          setNotice('Your ready balance is still opening. This page updates itself when it is ready.')
        }
        return
      }
      if (intent?.stage === 'gathering') {
        await readReadyBalances(current).catch(() => null)
        setNotice(
          'Your ready balances are being gathered into one. Your RVD is safe. Tap Make it ready to pay to finish opening one balance.',
        )
        return
      }
      if (transferPending && signer) {
        const landed = await signer.client
          .waitTransaction(transferPending, 0, 60000, 1000)
          .catch(() => undefined)
        if (landed) {
          try { window.localStorage.removeItem(`rovlo-customer-transfer-${address}`) } catch { /* Read again either way. */ }
          await refreshBalances().catch(() => null)
          setNotice('Your transfer landed. Tap Make it ready to pay to finish opening. Your RVD does not move again.')
        } else {
          setNotice('Your transfer is still confirming. Nothing new was sent.')
        }
        return
      }
      if (intent) {
        setNotice('Opening was started on this device. Tap Make it ready to pay to carry on. Nothing moves without your tap.')
      }
    } catch {
      openingResumeRef.current = null
    }
  }

  useEffect(() => {
    if (payable && sessionHere) void resumeOpening()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payable, sessionHere, address, needed])

  // Rovlo fee cover after the shop confirms. The service reads
  // the exact routing fee from the hosted payment record. This
  // page then makes one invoice for that exact fee on the same
  // channel that paid, and Rovlo pays it back from its hub.
  // Until the cover reads covered, the page does not claim the
  // final balance: the fee may still be on its way back.
  const runFeeCover = useCallback(async () => {
    if (feeCoverRunningRef.current) return
    if (!sessionHere || !session || attempt?.paymentHash == null) return
    if (attempt.address && address && attempt.address.toLowerCase() !== address.toLowerCase()) return
    if (link?.status !== 'paid') return
    feeCoverRunningRef.current = true
    setFeeCoverBusy(true)
    try {
      const currentSetup = setup ?? (await ensureTenant(needed))
      setSetup(currentSetup)
      let channelId = attempt.channelId
      if (!channelId) {
        const payment = await findCustomerPayment(currentSetup.tenant.tenantId, attempt.paymentHash).catch(() => null)
        channelId = payment?.channelId ?? null
        if (channelId) {
          const updated = { ...attempt, channelId }
          setAttempt(updated)
          storeAttempt(token, updated)
        }
      }
      let cover = await client.payLinkFeeCover(token, session.token, channelId ? { channelId } : {})
      setFeeCover(cover)
      if (cover.status === 'invoice_needed' && cover.feeBaseUnits !== null && BigInt(cover.feeBaseUnits) > 0n) {
        if (!channelId) throw new Error('The channel that paid could not be found on this device.')
        const extras = await countExtraReadyChannels(currentSetup, channelId).catch(() => {
          throw new Error('Your other ready balances could not be read, so nothing was closed. Tap Cover the routing fee again in a short while.')
        })
        if (extras > 0 && feeCloseConsent !== extras) {
          setFeeCloseConsent(extras)
          return
        }
        setFeeCloseConsent(null)
        // A stored invoice is checked for amount, channel, and
        // expiry before reuse, an open invoice already on this
        // device resumes, and extra channels clear first. A
        // refused invoice is dropped and a fresh one is made
        // in the same run, never resubmitted forever.
        const feeAmount = BigInt(cover.feeBaseUnits)
        let submittedInvoice: string | null = null
        for (let round = 0; round < 2; round += 1) {
          const invoice = await createFeeCoverInvoice(
            currentSetup,
            channelId,
            feeAmount,
            round === 0
              ? { invoice: attempt.feeInvoice ?? null, channelId: attempt.channelId }
              : { invoice: null, channelId },
          )
          if (!invoice.invoice) throw new Error('The fee cover invoice could not be made.')
          submittedInvoice = invoice.invoice
          const updated = {
            ...attempt,
            channelId,
            feeInvoice: invoice.invoice,
            address: address ?? attempt.address ?? null,
          }
          setAttempt(updated)
          storeAttempt(token, updated)
          try {
            cover = await client.payLinkFeeCover(token, session.token, {
              invoice: invoice.invoice,
              channelId,
            })
          } catch (caught: unknown) {
            if (
              caught instanceof ServiceError &&
              (caught.status === 400 || caught.status === 409) &&
              round === 0
            ) {
              const cleared = { ...updated, feeInvoice: null }
              setAttempt(cleared)
              storeAttempt(token, cleared)
              continue
            }
            throw caught
          }
          setFeeCover(cover)
          break
        }
        if (cover.status === 'invoice_needed' && submittedInvoice !== null) {
          // Delivery failed and the service cleared its record.
          // The old invoice is dropped so the next run makes a
          // fresh one on the channel that paid.
          const cleared = { ...attempt, channelId, feeInvoice: null }
          setAttempt(cleared)
          storeAttempt(token, cleared)
        }
        if (cover.status === 'covered') {
          const cleared = { ...attempt, channelId, feeInvoice: null }
          setAttempt(cleared)
          storeAttempt(token, cleared)
        }
      }
      for (let i = 0; i < 90 && cover.status === 'sending'; i += 1) {
        await new Promise((resolve) => window.setTimeout(resolve, 2000))
        cover = await client.payLinkFeeCover(token, session.token, channelId ? { channelId } : {})
        setFeeCover(cover)
      }
      await readReadyBalances(currentSetup).catch(() => null)
    } catch (caught: unknown) {
      if (caught instanceof ServiceError && (caught.status === 401 || caught.status === 403)) {
        storeSession(null)
        setSession(null)
        setSetup(null)
        setNotice('Your wallet proof has ended. Sign once more so the routing fee can return. The shop payment stays paid.')
      }
      setFeeCover((current) =>
        current ?? {
          status: 'unavailable',
          saleAmountBaseUnits: amount.toString(),
          feeBaseUnits: null,
          capBaseUnits: feeCap.toString(),
          bearer: 'rovlo',
          paymentHash: attempt.paymentHash,
          reimbursementPaymentHash: null,
          coveredAt: null,
        },
      )
    } finally {
      feeCoverRunningRef.current = false
      setFeeCoverBusy(false)
    }
  }, [sessionHere, session, attempt, link, setup, needed, token, amount, feeCap, readReadyBalances, address, tenantIdentity])

  useEffect(() => {
    if (
      link?.status === 'paid' &&
      attempt?.paymentHash != null &&
      (link.proofHash === null || link.proofHash.toLowerCase() === attempt.paymentHash.toLowerCase()) &&
      feeCover?.status !== 'covered'
    ) {
      void runFeeCover()
    }
    // Runs when paid first reads and when the session arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link?.status, attempt?.paymentHash, sessionHere])

  useEffect(() => {
    if (link?.status !== 'paid' || attempt?.paymentHash == null || feeCover?.status === 'covered') return
    const timer = window.setInterval(() => void runFeeCover(), 15000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link?.status, attempt?.paymentHash, feeCover?.status, sessionHere])

  resumeHandlersRef.current = {
    readLink,
    refreshBalances: async () => {
      await refreshBalances()
    },
    runFeeCover,
    resumeOpening,
    sessionHere,
    paidWithAttempt: link?.status === 'paid' && attempt?.paymentHash != null,
  }

  // There is no separate check call: reading the link again
  // reconciles against the receiving side, and the page polls
  // that read while checking. Paid stands only on that read.
  async function checkAgain(manual: boolean) {
    setError(null)
    try {
      const fresh = await readLink()
      if (fresh !== null) {
        // The same shared reconcile path as the automatic
        // reads, with the same once-guard, so a tap inside the
        // automatic window cannot repeat a release or revive
        // checking over a finished sale.
        const action = await applyCheckingReconcile(fresh)
        if (action !== 'none') {
          if (fresh.status === 'paid' && setup !== null) {
            await readReadyBalances(setup).catch(() => null)
          }
          return
        }
      }
      if (manual) {
        setNotice('Still checking with the shop. Do not pay again while this is unresolved.')
      }
    } catch {
      if (manual) setError('The sale could not be read. Check your connection and tap Check again.')
    }
  }

  // Reserve first: the reserve answer carries the one bound
  // payment request to the payer holding the link, and a later
  // read while reserved carries none. That request is checked
  // against the sale record before anything is sent, then
  // paid once. The receipt waits for the recipient side.
  async function doPay() {
    if (!setup || busyRef.current || link === null) return
    busyRef.current = true
    setSheet(null)
    setStep('paying')
    setStepWords('Holding this sale for your payment…')
    setError(null)
    setNotice(null)
    const currentAttempt: StoredAttempt = attempt ?? { attemptId: newAttemptId(), paymentHash: null, channelId: null, readyBeforeBaseUnits: readyBest?.toString() ?? null, address, feeInvoice: null }
    setAttempt(currentAttempt)
    storeAttempt(token, currentAttempt)
    let sentHash: string | null = currentAttempt.paymentHash
    let boundHash: string | null = null
    try {
      const reserved = await client.reservePayLink(token, currentAttempt.attemptId, session?.token ?? null, currentAttempt.channelId)
      setLink(reserved)
      if (reserved.status === 'paid' || reserved.status === 'checking') {
        setStep('checking')
        setCheckingSince(Date.now())
        void checkAgain(false)
        return
      }
      if (reserved.status === 'expired' || reserved.status === 'cancelled') {
        setStep('idle')
        setStepWords(null)
        return
      }
      if (reserved.status === 'reserved') {
        // The reserve answer came back reserved, so this
        // attempt now carries the marker that makes the hold
        // this device's own. No earlier stored attempt does.
        currentAttempt.reserveHeld = true
        setAttempt({ ...currentAttempt })
        storeAttempt(token, currentAttempt)
      }
      if (
        reserved.status !== 'reserved' ||
        reserved.assetCode !== 'RVD' ||
        BigInt(reserved.amountBaseUnits) !== amount ||
        !reserved.invoice ||
        !reserved.paymentHash ||
        BigInt(reserved.paymentFeeCapBaseUnits) !== feeCap
      ) {
        await client.releasePayLink(token, currentAttempt.attemptId).catch(() => null)
        storeAttempt(token, null)
        setAttempt(null)
        setStep('idle')
        setStepWords(null)
        setError('This sale does not match the amount on this page, so payment stopped before signing. Nothing was sent.')
        return
      }
      if (reserved.expiresAt !== null && Date.parse(reserved.expiresAt) - Date.now() < 60000) {
        await client.releasePayLink(token, currentAttempt.attemptId).catch(() => null)
        storeAttempt(token, null)
        setAttempt(null)
        setStep('idle')
        setStepWords(null)
        setError('This code is about to expire. Ask the shop for a new code. Nothing was sent.')
        return
      }
      boundHash = reserved.paymentHash
      setStepWords(`Paying ${reserved.shopName}…`)
      const paid = await payBoundInvoice(setup.tenant.tenantId, reserved.invoice, {
        amountBaseUnits: amount,
        invoicePaymentHash: reserved.paymentHash,
        expiresAt: reserved.expiresAt,
      })
      sentHash = paid.paymentHash ?? reserved.paymentHash
      if (paid.status === 'Failed' && paid.complete) {
        await client.releasePayLink(token, currentAttempt.attemptId).catch(() => null)
        storeAttempt(token, null)
        setAttempt(null)
        setStep('idle')
        setStepWords(null)
        setError('The payment did not go through. Nothing was sent and your ready balance is unchanged. You can try again while the code is valid.')
        if (setup !== null) await readReadyBalances(setup).catch(() => null)
        return
      }
      const sentAttempt: StoredAttempt = {
        attemptId: currentAttempt.attemptId,
        paymentHash: sentHash,
        channelId: paid.channelId ?? currentAttempt.channelId,
        readyBeforeBaseUnits: currentAttempt.readyBeforeBaseUnits ?? readyBest?.toString() ?? null,
        reserveHeld: currentAttempt.reserveHeld === true,
        address: address ?? currentAttempt.address ?? null,
        feeInvoice: null,
      }
      setAttempt(sentAttempt)
      storeAttempt(token, sentAttempt)
      setStep('checking')
      setStepWords(null)
      setCheckingSince(Date.now())
      if (sentHash !== null) {
        // Report and the first recipient check run together.
        // The report marks checking and reconciles; the check
        // read reconciles too, so Paid can show on whichever
        // answer first confirms it on the receiving side.
        const reporting = (async () => {
          for (let i = 0; i < 3; i += 1) {
            try {
              const reported = await client.reportPayLinkPayment(
                token,
                currentAttempt.attemptId,
                sentHash,
                session?.token ?? null,
                sentAttempt.channelId,
              )
              setLink(reported)
              break
            } catch {
              await new Promise((resolve) => window.setTimeout(resolve, 500))
            }
          }
        })()
        void checkAgain(false)
        await reporting
      }
      void checkAgain(false)
    } catch (caught: unknown) {
      if (caught instanceof ServiceError && caught.status === 409 && sentHash === null) {
        // Another payer holds the link or a payment is already
        // checking. This attempt holds nothing, so it is
        // cleared before the standing state is read and waited
        // on; a stale attempt must never read as this device's
        // hold on a later visit.
        storeAttempt(token, null)
        setAttempt(null)
        const fresh = await readLink()
        setStep('idle')
        setStepWords(null)
        setNotice(
          fresh?.status === 'checking'
            ? 'A payment for this sale is already being checked. Do not pay again.'
            : 'Another payer is paying this sale right now. Wait a short while. Do not pay over them.',
        )
        return
      }
      const textValue = caught instanceof Error ? caught.message : ''
      if (sentHash === null && boundHash !== null && !isNothingSentError(caught) && !/nothing was sent/i.test(textValue) && !isWalletRejection(caught)) {
        // The send result is unknown, so it may have landed.
        // Report the bound payment and let the receiving side
        // decide, instead of releasing and paying twice.
        sentHash = boundHash
        const sentAttempt: StoredAttempt = {
          attemptId: currentAttempt.attemptId,
          paymentHash: sentHash,
          channelId: currentAttempt.channelId,
          readyBeforeBaseUnits: currentAttempt.readyBeforeBaseUnits ?? readyBest?.toString() ?? null,
        }
        setAttempt(sentAttempt)
        storeAttempt(token, sentAttempt)
        await client
          .reportPayLinkPayment(token, currentAttempt.attemptId, sentHash, session?.token ?? null, sentAttempt.channelId)
          .catch(() => null)
        setStep('checking')
        setStepWords(null)
        setCheckingSince(Date.now())
        void checkAgain(false)
        return
      }
      if (sentHash !== null) {
        setStep('checking')
        setStepWords(null)
        setCheckingSince(Date.now())
        void checkAgain(false)
        return
      }
      await client.releasePayLink(token, currentAttempt.attemptId).catch(() => null)
      storeAttempt(token, null)
      setAttempt(null)
      setStep('idle')
      setStepWords(null)
      setError(
        isNothingSentError(caught) || /nothing was sent/i.test(textValue)
          ? textValue
          : isWalletRejection(caught)
            ? 'You declined in the wallet, so nothing was sent. The sale is unchanged.'
            : 'The payment could not be completed. Nothing was sent, so you can try again while the code is valid.',
      )
      if (setup !== null) await readReadyBalances(setup).catch(() => null)
    } finally {
      busyRef.current = false
    }
  }

  const countdown = link !== null ? countdownWords(link.expiresAt, now) : null
  const msLeft = link?.expiresAt ? Date.parse(link.expiresAt) - now : null
  const underTen = msLeft !== null && msLeft > 0 && msLeft < 10 * 60000
  const claimAvailable = session?.claimAvailable ?? null
  const nextClaim = nextClaimWords(session?.nextClaimAt ?? null, now)
  const walletPlusFunding = (walletRvd ?? 0n) + (fundingRvd ?? 0n)
  // The ready balance counts toward opening only when
  // gathering would actually run. Otherwise a fresh channel
  // opens from wallet plus parked funding alone.
  const gatheringWouldRun =
    readyTotal !== null && readyTotal > 0n && readyBest !== null && readyBest < needed &&
    gatheringChoice({
      readyBalancesBaseUnits: readyBalances,
      neededBaseUnits: needed,
      fundingBaseUnits: fundingRvd ?? 0n,
      walletBaseUnits: walletRvd ?? 0n,
    }) === 'gather'
  const canMakeReady =
    readyBest !== null &&
    readyBest < needed &&
    walletRvd !== null &&
    walletPlusFunding + (gatheringWouldRun ? (readyTotal ?? 0n) : 0n) >= needed
  const claimDecision = claimCoverChoice({
    walletPlusFundingBaseUnits:
      walletRvd === null || fundingRvd === null ? null : walletRvd + fundingRvd,
    readyTotalBaseUnits: readyTotal,
    claimAvailable: session?.claimAvailable ?? null,
    claimServiceAvailable: session?.claimServiceAvailable ?? null,
    claimBaseUnits: claimRvd,
    neededBaseUnits: needed,
  })
  const claimCanCover = claimDecision !== 'short'
  const readyEnough = readyBest !== null && readyBest >= needed
  const settlingCovers =
    customerBalanceChoice({
      readyBestBaseUnits: readyBest,
      settlingBestBaseUnits: settlingBest,
      neededBaseUnits: needed,
    }) === 'settling'
  const shortBy = needed - (readyTotal ?? readyBest ?? 0n)
  const uiAmounts =
    fundingRvd !== null && walletRvd !== null
      ? makeReadyAmounts(
          needed,
          fundingRvd + (gatheringWouldRun ? (readyTotal ?? 0n) : 0n),
          walletRvd,
          claimRvd,
        )
      : null
  const plannedReady = uiAmounts?.plannedReadyBaseUnits ?? needed
  const moveAmount = uiAmounts ? (uiAmounts.moveBaseUnits > walletRvd! ? walletRvd! : uiAmounts.moveBaseUnits) : 0n
  const stepIndex = !address ? 0 : readyEnough ? 3 : settlingCovers || canMakeReady ? 2 : 1
  const checkingLong = checkingSince !== null && now - checkingSince > 60000
  const ownReceipt =
    link?.status === 'paid' &&
    (!attempt?.address || !address || attempt.address.toLowerCase() === address.toLowerCase()) &&
    attempt?.paymentHash != null &&
    (link.proofHash === null ||
      link.proofHash.toLowerCase() === attempt.paymentHash.toLowerCase())
  const proofHash = ownReceipt ? (link?.proofHash ?? attempt?.paymentHash ?? null) : null

  function saleCard(statusChip: React.ReactNode) {
    if (link === null) return null
    return (
      <section className="cpay-card" aria-label="Sale">
        <p className="cpay-shop">{link.shopName}</p>
        <p className="cpay-till">{link.tillLabel}</p>
        {link.description !== null && <p className="cpay-till">{link.description}</p>}
        <p className="cpay-amount">
          {formatMoney(link.amountBaseUnits, RVD_ASSET).replace(/ RVD$/, '')} <small>RVD</small>
        </p>
        <p className="cpay-amount-sub">Amount fixed by the shop. It cannot be edited here.</p>
        <div className="cpay-chips">
          {statusChip}
          {countdown !== null && link.status !== 'paid' && (
            <span className={`cpay-chip${underTen ? ' amber' : ''}`}>
              Code ends in {countdown}
              {link.expiresAt ? ` · ${clockWords(link.expiresAt)}` : ''}
            </span>
          )}
          <span className="cpay-chip">Testnet · no cash value</span>
        </div>
        {underTen && payable && (
          <div className="cpay-banner amber" style={{ marginTop: 16 }} role="status">
            <b>Under 10 minutes left.</b> Finish soon, or ask the shop for a new code. A claim and a
            ready balance can take a few minutes.
          </div>
        )}
      </section>
    )
  }

  function steps() {
    const names = ['Connect', 'Claim or balance', 'Make ready', 'Pay']
    return (
      <div className="cpay-steps" aria-label="Progress">
        {names.map((name, index) => (
          <span
            key={name}
            className={`cpay-step${index < stepIndex ? ' done' : index === stepIndex ? ' on' : ''}`}
            aria-current={index === stepIndex ? 'step' : undefined}
          >
            {name}
          </span>
        ))}
      </div>
    )
  }

  function feeRows() {
    return (
      <div className="cpay-rows">
        <div className="cpay-row">
          <span>Sale amount</span>
          <b>{money(amount)}</b>
        </div>
        <div className="cpay-row">
          <span>Routing fee</span>
          <b>Covered by Rovlo, up to {money(feeCap)}</b>
        </div>
        <div className="cpay-row total">
          <span>You pay exactly</span>
          <b>{money(amount)}</b>
        </div>
        {readyBest !== null && (
          <div className="cpay-row">
            <span>Ready balance after the fee returns</span>
            <b>{money(balanceAfterExact(readyBest, amount))}</b>
          </div>
        )}
      </div>
    )
  }

  function banners() {
    return (
      <>
        {!online && (
          <div className="cpay-banner amber" role="status">
            <b>You are offline.</b> Actions that need the network are paused. This page carries on
            where it left off when the connection returns.
          </div>
        )}
        {notice !== null && (
          <div className="cpay-banner purple" role="status">
            {notice}
          </div>
        )}
        {error !== null && (
          <div className="cpay-banner red" role="alert">
            {error}
          </div>
        )}
      </>
    )
  }

  function endedCard(icon: string, kind: string, title: string, body: React.ReactNode) {
    return (
      <div className="cpay-grid single">
        {saleCard(<span className={`cpay-chip ${kind}`}>{title}</span>)}
        <section className="cpay-card cpay-center" aria-live="polite">
          <div className={`cpay-big-icon ${kind === 'green' ? 'ok' : kind === 'amber' ? 'wait' : 'bad'}`} aria-hidden="true">
            {icon}
          </div>
          <h2>{title}</h2>
          {body}
          <div className="cpay-center">
            <button type="button" className="cpay-linkbtn" onClick={() => setSheet('help')}>
              Help with paying
            </button>
          </div>
        </section>
      </div>
    )
  }

  let body: React.ReactNode = null

  if (loadState === 'loading') {
    body = (
      <div className="cpay-grid single">
        <section className="cpay-card cpay-center" role="status">
          <div className="cpay-spinner" aria-hidden="true" />
          <h2>Reading this sale…</h2>
          <p>The shop and amount come from the sale record, never from the link text.</p>
        </section>
      </div>
    )
  } else if (loadState === 'notfound') {
    body = (
      <div className="cpay-grid single">
        <section className="cpay-card cpay-center" aria-live="polite">
          <div className="cpay-big-icon bad" aria-hidden="true">!</div>
          <h2>This link was not found</h2>
          <p>
            Check the code you scanned, or ask the shop to show it again. Nothing can be paid from
            this link, and nothing has moved.
          </p>
          <button type="button" className="cpay-btn ghost" onClick={() => void readLink()}>
            Read the link again
          </button>
        </section>
      </div>
    )
  } else if (loadState === 'network' || link === null) {
    body = (
      <div className="cpay-grid single">
        <section className="cpay-card cpay-center" role="alert">
          <div className="cpay-big-icon wait" aria-hidden="true">!</div>
          <h2>The sale could not be read</h2>
          <p>Check your connection and try again. Nothing has moved.</p>
          <button type="button" className="cpay-btn" disabled={!online} onClick={() => void readLink()}>
            Try again
          </button>
        </section>
      </div>
    )
  } else if (link.status === 'paid' && !ownReceipt) {
    body = endedCard(
      '✓',
      'green',
      'Paid',
      <p>
        This sale has been paid{link.paidAt ? ` · ${clockWords(link.paidAt)}` : ''}. There is
        nothing more to pay on this code.
      </p>,
    )
  } else if (link.status === 'paid' && ownReceipt && done) {
    body = endedCard(
      '✓',
      'green',
      'Done',
      <>
        <p>Thank you. A new sale needs a new code from the shop.</p>
        <a className="cpay-btn ghost" href="#/register">Run a shop? Register your shop</a>
      </>,
    )
  } else if (link.status === 'paid' && ownReceipt) {
    body = (
      <div className="cpay-grid single">
        {saleCard(<span className="cpay-chip green">Paid</span>)}
        <section className="cpay-card cpay-center" aria-live="polite">
          <div className="cpay-big-icon ok" aria-hidden="true">✓</div>
          <h2>Paid</h2>
          <p>Recipient confirmed. Show this receipt at the counter if asked.</p>
          <div className="cpay-rows" style={{ textAlign: 'left' }}>
            <div className="cpay-row"><span>You paid exactly</span><b>{money(amount)}</b></div>
            <div className="cpay-row">
              <span>Routing fee</span>
              <b>
                {feeCover?.status === 'covered'
                  ? feeCover.feeBaseUnits !== null && BigInt(feeCover.feeBaseUnits) > 0n
                    ? `Covered by Rovlo · ${money(BigInt(feeCover.feeBaseUnits))} returned`
                    : 'Covered by Rovlo · no fee was charged'
                  : feeCoverBusy
                    ? 'Rovlo is covering it now'
                    : 'Cover not confirmed yet'}
              </b>
            </div>
            {attempt?.readyBeforeBaseUnits && feeCover?.status === 'covered' && (
              <div className="cpay-row">
                <span>Ready balance after</span>
                <b>{money(balanceAfterExact(BigInt(attempt.readyBeforeBaseUnits), amount))}</b>
              </div>
            )}
            <div className="cpay-row"><span>Paid to</span><b>{link.shopName}</b></div>
            {link.paidAt !== null && (
              <div className="cpay-row"><span>Paid at</span><b>{clockWords(link.paidAt)}</b></div>
            )}
            {readyTotal !== null && (
              <div className="cpay-row"><span>Your ready balance</span><b>{money(readyTotal)}</b></div>
            )}
            {proofHash !== null && (
              <div className="cpay-row">
                <span>Payment proof</span>
                <b className="cpay-mono">{proofHash}</b>
              </div>
            )}
          </div>
          {proofHash !== null && (
            <a className="cpay-btn ghost" href={`#/proof/${proofHash}`}>View payment proof</a>
          )}
          {feeCover?.status !== 'covered' && (
            <>
              <p>
                The shop payment is confirmed. Rovlo covers the routing fee back to the channel
                that paid, so your net cost is {money(amount)} only once that cover lands.
              </p>
              {feeCloseConsent !== null && (
                <p>
                  Covering the fee first closes your other {feeCloseConsent} ready balance
                  {feeCloseConsent === 1 ? '' : 's'} (close fee up to 1 CKB each; RVD returns to
                  your ready-balance wallet, and the next sale needs a fresh opening). Tap below
                  only if you agree.
                </p>
              )}
              <button
                type="button"
                className="cpay-btn ghost"
                disabled={!online || feeCoverBusy}
                onClick={() => {
                  if (!address) setSheet('wallet')
                  else if (!sessionHere) void proveWallet()
                  else void runFeeCover()
                }}
              >
                {feeCoverBusy
                  ? 'Covering the routing fee…'
                  : !address
                    ? 'Connect the wallet that paid'
                    : !sessionHere
                      ? 'Sign to prove the wallet that paid'
                      : feeCloseConsent !== null
                        ? 'Close other ready balances and cover the fee'
                        : 'Cover the routing fee'}
              </button>
              {!sessionHere && <p>Connect and prove the same wallet here so the fee can return to it.</p>}
            </>
          )}
          <button type="button" className="cpay-btn" onClick={() => setDone(true)}>Done</button>
          <p style={{ marginTop: 14 }}>Paying another sale needs a new code from the shop.</p>
        </section>
      </div>
    )
  } else if (link.status === 'reserved' && !ownReserve && step !== 'paying') {
    body = (
      <div className="cpay-grid single">
        {saleCard(<span className="cpay-chip purple">Being paid</span>)}
        <section className="cpay-card cpay-center" aria-live="polite">
          <div className="cpay-spinner" aria-hidden="true" />
          <h2>Another payer is paying this sale</h2>
          <p>
            This sale is held for a payment right now. This page updates itself. Do not pay over
            them.
            {link.reservationExpiresAt
              ? ` The hold ends at ${clockWords(link.reservationExpiresAt)} if no payment lands.`
              : ''}
          </p>
          <button type="button" className="cpay-btn ghost" disabled={!online} onClick={() => void readLink()}>
            Check again
          </button>
        </section>
      </div>
    )
  // Finished sales render above checking: an expired or
  // cancelled code shows its finished view even when a stored
  // payment left this page in the checking step.
  } else if (terminalPayLinkView(link.status) === 'expired') {
    body = endedCard(
      '!',
      'amber',
      'This code has expired',
      <>
        <p>
          This sale can no longer be paid on this code
          {link.expiresAt ? ` · ended ${clockWords(link.expiresAt)}` : ''}. Ask the shop for a new
          code.
        </p>
        {(readyTotal !== null && readyTotal > 0n) || (walletRvd !== null && walletRvd > 0n) ? (
          <p>What you hold stays yours and can pay the new code.</p>
        ) : null}
        {attempt?.paymentHash && (
          <p>
            Payment reference
            <br />
            <span className="cpay-mono">{attempt.paymentHash}</span>
          </p>
        )}
      </>,
    )
  } else if (terminalPayLinkView(link.status) === 'cancelled') {
    body = endedCard(
      '!',
      'red',
      'This sale was cancelled',
      <>
        <p>The shop cancelled this sale, so this code can no longer be paid. Ask the shop if this looks wrong.</p>
        {(readyTotal !== null && readyTotal > 0n) || (walletRvd !== null && walletRvd > 0n) ? (
          <p>What you hold stays yours.</p>
        ) : null}
        {attempt?.paymentHash && (
          <p>
            Payment reference
            <br />
            <span className="cpay-mono">{attempt.paymentHash}</span>
          </p>
        )}
      </>,
    )
  } else if (step === 'checking' || link.status === 'checking') {
    body = (
      <div className="cpay-grid single">
        {saleCard(<span className="cpay-chip purple">Checking with the shop</span>)}
        <section className="cpay-card cpay-center" aria-live="polite">
          <div className="cpay-spinner" aria-hidden="true" />
          <h2>Checking with the shop</h2>
          <p>
            {attempt?.paymentHash
              ? 'Your payment was sent. This page is waiting for the shop side to confirm it. Keep this page open. Do not pay again while this is unresolved.'
              : 'A payment for this sale is being checked with the shop. This page updates itself. Do not pay again while this is unresolved.'}
          </p>
          {attempt?.paymentHash && (
            <p>
              Payment reference
              <br />
              <span className="cpay-mono">{attempt.paymentHash}</span>
            </p>
          )}
          {link.reservationExpiresAt && (
            <p>
              This checking hold ends at {clockWords(link.reservationExpiresAt)} if the shop has
              not confirmed by then. This page updates itself either way.
            </p>
          )}
          {checkingLong && (
            <p>This is taking longer than usual. The reference above is what the shop can match.</p>
          )}
          <button type="button" className="cpay-btn ghost" disabled={!online} onClick={() => void checkAgain(true)}>
            Check again
          </button>
        </section>
      </div>
    )
  } else if (link.assetCode !== 'RVD' || amount <= 0n) {
    body = endedCard(
      '!',
      'red',
      'This sale cannot be paid here',
      <p>Ask the shop to check this sale and make a new code. Nothing has moved.</p>,
    )
  } else {
    const statusChip =
      link.status === 'opened' || link.status === 'reserved' ? (
        <span className="cpay-chip purple">Opened</span>
      ) : (
        <span className="cpay-chip amber">Waiting for payment</span>
      )
    let action: React.ReactNode = null
    if (step === 'claiming' || step === 'claim-waiting' || step === 'opening' || step === 'paying' || step === 'signing-session') {
      action = (
        <section className="cpay-card cpay-center" role="status" aria-live="polite">
          <div className="cpay-spinner" aria-hidden="true" />
          <h2>
            {step === 'signing-session'
              ? 'Waiting for your wallet'
              : step === 'opening'
                ? 'Making it ready to pay'
                : step === 'paying'
                  ? 'Paying the shop'
                  : 'Claim on its way'}
          </h2>
          <p>{stepWords ?? 'Keep this page open. This updates itself.'}</p>
          {address !== null && (step === 'claiming' || step === 'claim-waiting') && (
            <p>
              Going to <span className="cpay-mono">{shortAddress(address)}</span>
            </p>
          )}
        </section>
      )
    } else if (!address) {
      action = (
        <section className="cpay-card">
          {steps()}
          <h2>Pay {link.shopName}</h2>
          <ol className="cpay-list">
            <li><b>Connect your wallet.</b> JoyID with a passkey is recommended. Rabby works second.</li>
            <li><b>Get RVD ready.</b> Claim trial RVD or use a balance you already hold.</li>
            <li><b>Pay and show the receipt.</b> The shop screen updates itself while it is open.</li>
          </ol>
          <p>
            Trial RVD is testnet only, with no cash value. One claim of {money(claimRvd)}{' '}
            plus {formatMoney(claimCkb.toString(), CKB_ASSET)} on testnet per wallet
            every 24 hours.
          </p>
          {!claimCanCover && (
            <div className="cpay-banner amber">
              <b>Before you claim:</b> this sale is {money(amount)}. One claim makes{' '}
              {money(claimRvd)} ready. It can start a sale of at most 99.50248756 RVD, because the ready
              balance first carries the sale plus up to {money(feeCap)} of routing fee before Rovlo
              covers that fee back. A claim plus what this wallet already holds will not cover this sale, so claiming is paused here. Pay from a wallet that already holds enough, or ask the shop to split the sale or make a new code.
            </div>
          )}
          <button type="button" className="cpay-btn" disabled={!online} onClick={() => setSheet('wallet')}>
            Connect wallet
          </button>
          <div className="cpay-center">
            <button type="button" className="cpay-linkbtn" onClick={() => setSheet('help')}>
              What is RVD and ready balance?
            </button>
          </div>
        </section>
      )
    } else if (wrongNetwork) {
      action = (
        <section className="cpay-card" role="alert">
          {steps()}
          <h2>Wallet is on the wrong network</h2>
          <p>
            This wallet is not on CKB testnet, so it cannot pay this sale. Switch the network inside
            your wallet, then recheck. Nothing moved and the sale is unchanged.
          </p>
          <button
            type="button"
            className="cpay-btn"
            onClick={() => {
              setNotice('Network read again. If the address still does not start with ckt1, switch inside the wallet.')
              void readLink()
            }}
          >
            Recheck network
          </button>
          <button type="button" className="cpay-btn ghost" onClick={() => setSheet('disconnect')}>
            Connect a different wallet
          </button>
        </section>
      )
    } else if (!sessionHere) {
      action = (
        <section className="cpay-card">
          {steps()}
          <h2>Prove this wallet is yours</h2>
          <p>
            Connected as <strong>{wallet?.name ? `${wallet.name} · ` : ''}{shortAddress(address)}</strong>.
            Sign once so a claim can only go to your wallet and your ready balance can be found
            again. Signing moves no funds.
          </p>
          <button type="button" className="cpay-btn" disabled={!online} onClick={() => void proveWallet()}>
            Sign to prove this wallet
          </button>
          <button type="button" className="cpay-btn ghost" onClick={() => setSheet('disconnect')}>
            Use a different wallet
          </button>
        </section>
      )
    } else if (readyTotal === null || walletRvd === null) {
      action = (
        <section className="cpay-card cpay-center" role="status">
          {steps()}
          <div className="cpay-spinner" aria-hidden="true" />
          <h2>Reading your balances…</h2>
          <p>Wallet and ready balance for {shortAddress(address)}.</p>
          <button type="button" className="cpay-btn ghost" disabled={balancesBusy || !online} onClick={() => void refreshBalances()}>
            Read balances again
          </button>
        </section>
      )
    } else if (readyEnough) {
      action = (
        <section className="cpay-card">
          {steps()}
          <h2>Ready to pay</h2>
          <div className="cpay-rows">
            <div className="cpay-row"><span>Your ready balance</span><b>{money(readyTotal)}</b></div>
            <div className="cpay-row"><span>Your wallet</span><b>{money(walletRvd)}</b></div>
          </div>
          {feeRows()}
          <p>You pay exactly {money(amount)}. Rovlo covers the routing fee back after the shop confirms.</p>
          <button type="button" className="cpay-btn" disabled={!online} onClick={() => void doPay()}>
            Pay {money(amount)}
          </button>
          <div className="cpay-center">
            <button type="button" className="cpay-linkbtn" onClick={() => setSheet('help')}>
              What the fee line means
            </button>
          </div>
        </section>
      )
    } else if (settlingCovers) {
      action = (
        <section className="cpay-card" role="status">
          {steps()}
          <div className="cpay-spinner" aria-hidden="true" />
          <h2>Your ready balance is settling</h2>
          <p>
            {money(settlingBest ?? 0n)} is in your ready balance and still settling. Nothing to
            do. This page checks again by itself and Pay opens when it is ready. Nothing was
            sent, and your RVD is safe.
          </p>
          <div className="cpay-rows">
            <div className="cpay-row"><span>Ready balance now</span><b>{money(readyTotal)}</b></div>
            <div className="cpay-row"><span>Still settling</span><b>{money(settlingBest ?? 0n)}</b></div>
            <div className="cpay-row total"><span>Ready needed to start</span><b>{money(needed)}</b></div>
          </div>
          <button type="button" className="cpay-btn ghost" disabled={balancesBusy || !online} onClick={() => void refreshBalances()}>
            Read balances again
          </button>
        </section>
      )
    } else if (canMakeReady) {
      action = (
        <section className="cpay-card">
          {steps()}
          <h2>Make it ready to pay</h2>
          <p>
            {moveAmount > 0n ? (
              <>
                RVD in your wallet cannot pay a shop code directly. Making it ready moves{' '}
                <strong>{money(moveAmount)}</strong> into a ready balance that pays in seconds. The
                rest stays ready for your next sale. Testnet CKB covers capacity and fees.
              </>
            ) : (
              <>
                Your <strong>{money(plannedReady)}</strong> is already in the ready-balance wallet.
                Making it ready opens that balance so it pays in seconds, and the rest stays ready
                for your next sale. Your RVD does not move again. A small testnet CKB top-up is signed only if capacity is short.
              </>
            )}
          </p>
          <div className="cpay-rows">
            <div className="cpay-row"><span>Wallet RVD</span><b>{money(walletRvd)}</b></div>
            <div className="cpay-row"><span>Ready balance now</span><b>{money(readyTotal)}</b></div>
            <div className="cpay-row"><span>Ready balance to open</span><b>{money(plannedReady)}</b></div>
            <div className="cpay-row">
              <span>Wallet testnet CKB</span>
              <b>{walletCkb !== null ? formatMoney(walletCkb.toString(), CKB_ASSET) : 'Reading…'}</b>
            </div>
            {fundingCkb !== null && fundingCkb > 0n && (
              <div className="cpay-row">
                <span>Testnet CKB in place</span>
                <b>{formatMoney(fundingCkb.toString(), CKB_ASSET)}</b>
              </div>
            )}
          </div>
          {feeRows()}
          <button type="button" className="cpay-btn" disabled={!online} onClick={() => void makeReady()}>
            Make it ready to pay
          </button>
        </section>
      )
    } else if (session?.claimServiceAvailable === false) {
      action = (
        <section className="cpay-card">
          {steps()}
          <h2>Claims are not available right now</h2>
          <p>
            Trial claims are not available on this service right now, so no claim is offered.
            Pay from a wallet that already holds enough RVD, or ask the shop.
          </p>
          <div className="cpay-rows">
            <div className="cpay-row"><span>Wallet RVD</span><b>{money(walletRvd)}</b></div>
            <div className="cpay-row"><span>Ready balance now</span><b>{money(readyTotal)}</b></div>
            <div className="cpay-row total"><span>Ready needed to start</span><b>{money(needed)}</b></div>
          </div>
          <button type="button" className="cpay-btn" onClick={() => setSheet('disconnect')}>
            Connect a different wallet
          </button>
          <button type="button" className="cpay-btn ghost" disabled={balancesBusy || !online} onClick={() => void refreshBalances()}>
            Read balances again
          </button>
        </section>
      )
    } else if (claimAvailable !== false) {
      action = (
        <section className="cpay-card">
          {steps()}
          <h2>Claim trial RVD</h2>
          {!claimCanCover && (
            <div className="cpay-banner amber">
              <b>Before you claim:</b> this sale is {money(amount)}. One claim makes{' '}
              {money(claimRvd)} ready. It can start a sale of at most 99.50248756 RVD, because the ready
              balance first carries the sale plus up to {money(feeCap)} of routing fee before Rovlo
              covers that fee back. A claim plus what this wallet already holds will not cover this sale, so claiming is paused here. Pay from a wallet that already holds enough, or ask the shop to split the sale or make a new code.
            </div>
          )}
          {readyTotal > 0n && (
            <div className="cpay-banner purple">
              Your ready balance is {money(readyTotal)}. This sale needs {money(needed)} ready to start,
              so it is short by {money(shortBy > 0n ? shortBy : 0n)}.
            </div>
          )}
          <div className="cpay-rows">
            <div className="cpay-row"><span>You claim</span><b>{money(claimRvd)}</b></div>
            <div className="cpay-row">
              <span>Plus, for capacity and fees</span>
              <b>{formatMoney(claimCkb.toString(), CKB_ASSET)} on testnet</b>
            </div>
            <div className="cpay-row"><span>How often</span><b>Once per wallet every 24 hours</b></div>
            <div className="cpay-row"><span>Wallet RVD now</span><b>{money(walletRvd)}</b></div>
            <div className="cpay-row"><span>Ready balance now</span><b>{money(readyTotal)}</b></div>
          </div>
          <p>Testnet only. No cash value. The claim goes to the wallet you proved is yours.</p>
          <button type="button" className="cpay-btn" disabled={!online || !claimCanCover} onClick={() => void claimAndMakeReady()}>
            Claim and make ready
          </button>
          <button type="button" className="cpay-btn ghost" disabled={balancesBusy || !online} onClick={() => void refreshBalances()}>
            Read balances again
          </button>
        </section>
      )
    } else {
      action = (
        <section className="cpay-card">
          {steps()}
          <h2>Not enough ready for this sale</h2>
          <div className="cpay-rows">
            <div className="cpay-row"><span>Ready balance</span><b>{money(readyTotal)}</b></div>
            <div className="cpay-row"><span>Wallet RVD</span><b>{money(walletRvd)}</b></div>
            <div className="cpay-row total"><span>Ready needed to start</span><b>{money(needed)}</b></div>
            <div className="cpay-row">
              <span>Short by</span>
              <b>{money(shortBy > 0n ? shortBy : 0n)}</b>
            </div>
          </div>
          {readyBest === amount && (
            <div className="cpay-banner amber">
              <b>Exactly the sale amount is not quite enough to start.</b> The ready balance first
              carries the sale plus up to {money(feeCap)} of routing fee. Rovlo covers that fee
              back after the shop confirms, so you pay exactly {money(amount)}.
            </div>
          )}
          <p>
            No claim is left for this wallet. Next claim{' '}
            <strong>{nextClaim ?? 'in 24 hours'}</strong>. What you hold stays yours and can pay a
            smaller sale. This link may expire first, and the shop can make a new code.
          </p>
          <button type="button" className="cpay-btn" onClick={() => setSheet('disconnect')}>
            Connect a different wallet
          </button>
          <button type="button" className="cpay-btn ghost" disabled={balancesBusy || !online} onClick={() => void refreshBalances()}>
            Read balances again
          </button>
        </section>
      )
    }
    body = (
      <div className="cpay-grid">
        {saleCard(statusChip)}
        <div>
          {banners()}
          {action}
        </div>
      </div>
    )
  }

  function openWalletList() {
    connectTriedRef.current = true
    setSheet(null)
    setNotice(null)
    open()
  }

  return (
    <main className="cpay">
      <header className="cpay-head">
        <BrandLockup />
        {address !== null ? (
          <span className="cpay-wallet-chip" title={address}>
            <span className="wdot" aria-hidden="true" />
            {wallet?.name ? `${wallet.name} · ` : ''}
            {shortAddress(address)}
            <button type="button" className="disconnect" onClick={() => setSheet('disconnect')}>
              Switch
            </button>
          </span>
        ) : (
          <span className="cpay-chip">No account needed</span>
        )}
      </header>
      {loadState === 'ready' && link !== null && (link.status === 'paid' || link.status === 'expired' || link.status === 'cancelled' || link.status === 'reserved' || link.status === 'checking' || step === 'checking') && (
        <div style={{ maxWidth: 640, margin: '0 auto 16px' }}>{banners()}</div>
      )}
      {body}

      {sheet !== null && (
        <div
          className="cpay-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={
            sheet === 'wallet'
              ? 'Choose wallet'
              : sheet === 'rabby'
                ? 'Rabby on this phone'
                : sheet === 'claim'
                  ? 'Claim trial RVD'
                  : sheet === 'make-ready'
                    ? 'Make it ready to pay'
                    : sheet === 'pay'
                      ? 'Pay the shop'
                      : sheet === 'disconnect'
                        ? 'Switch wallet'
                        : 'Help with paying'
          }
          onClick={(event) => {
            if (event.target === event.currentTarget) setSheet(null)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setSheet(null)
          }}
        >
          <div className="cpay-sheet">
            <button type="button" className="x" aria-label="Close" onClick={() => setSheet(null)}>
              ✕
            </button>
            {sheet === 'wallet' && (
              <>
                <h2>Choose wallet</h2>
                <p>Connecting moves no funds. JoyID is recommended. Rabby is second.</p>
                <button type="button" className="cpay-wallet-opt" onClick={openWalletList}>
                  <span className="wic" aria-hidden="true">J</span>
                  <span>
                    <b>JoyID<span className="cpay-rec">Recommended</span></b>
                    <span>Passkey wallet. Choose JoyID in the wallet list.</span>
                  </span>
                </button>
                <button type="button" className="cpay-wallet-opt" onClick={openWalletList}>
                  <span className="wic rabby" aria-hidden="true">R</span>
                  <span>
                    <b>Rabby</b>
                    <span>Choose Rabby in the wallet list, or open this link inside Rabby.</span>
                  </span>
                </button>
                <button type="button" className="cpay-btn ghost" onClick={() => setSheet(null)}>
                  Not now
                </button>
              </>
            )}
            {sheet === 'rabby' && (
              <>
                <h2>Rabby on this phone</h2>
                <p>
                  If Rabby is not in the wallet list, it may not be installed or detected here. You
                  can open this same link inside the Rabby browser, or use JoyID with a passkey
                  instead. The sale and amount stay the same.
                </p>
                <button type="button" className="cpay-btn" onClick={openWalletList}>
                  Open wallet list
                </button>
                <button type="button" className="cpay-btn ghost" onClick={openWalletList}>
                  Use JoyID instead
                </button>
                <button type="button" className="cpay-btn soft" onClick={() => setSheet('wallet')}>
                  Back
                </button>
              </>
            )}
            {sheet === 'claim' && address !== null && (
              <>
                <h2>Claim trial RVD</h2>
                {amount > freshMax && (
                  <div className="cpay-banner amber">
                    <b>Heads up:</b> this sale is {money(amount)}. After claiming and making ready
                    you will still be short. One claim can start a sale of at most 99.50248756 RVD, because the
                    ready balance first carries the sale plus the routing fee before Rovlo covers it back.
                  </div>
                )}
                <div className="cpay-rows">
                  <div className="cpay-row"><span>To this wallet</span><b className="cpay-mono">{shortAddress(address)}</b></div>
                  <div className="cpay-row"><span>Claim</span><b>{money(claimRvd)}</b></div>
                  <div className="cpay-row">
                    <span>Plus</span>
                    <b>{formatMoney(claimCkb.toString(), CKB_ASSET)} on testnet</b>
                  </div>
                  <div className="cpay-row"><span>Next claim after this</span><b>24 hours</b></div>
                </div>
                <p>Testnet only. No cash value.</p>
                <button type="button" className="cpay-btn" disabled={!online || !claimCanCover} onClick={() => void claimAndMakeReady()}>
                  Claim {money(claimRvd)}
                </button>
                <button type="button" className="cpay-btn ghost" onClick={() => setSheet(null)}>
                  Not now
                </button>
              </>
            )}
            {sheet === 'make-ready' && (
              <>
                <h2>Make it ready to pay</h2>
                <div className="cpay-rows">
                  <div className="cpay-row"><span>Moves from your wallet</span><b>{money(moveAmount)}</b></div>
                  <div className="cpay-row"><span>Ready balance to open</span><b>{money(plannedReady)}</b></div>
                  <div className="cpay-row"><span>Signatures</span><b>{moveAmount > 0n ? 'One, in your wallet' : 'At most one, CKB top-up only'}</b></div>
                </div>
                <p>
                  {moveAmount > 0n
                    ? 'Your wallet signs one transfer. Rovlo never holds your wallet keys.'
                    : 'Your RVD is already in place and does not move again. If capacity is short, your wallet signs one small testnet CKB top-up only. Rovlo never holds your wallet keys.'}
                </p>
                <button type="button" className="cpay-btn" disabled={!online} onClick={() => void makeReady()}>
                  Make it ready to pay
                </button>
                <button type="button" className="cpay-btn ghost" onClick={() => setSheet(null)}>
                  Not yet
                </button>
              </>
            )}
            {sheet === 'pay' && link !== null && (
              <>
                <h2>Pay {link.shopName}?</h2>
                {feeRows()}
                <p>
                  The sale is held for your payment first, then checked again before anything is
                  sent. The receipt appears only when the shop side confirms.
                </p>
                <button type="button" className="cpay-btn" disabled={!online} onClick={() => void doPay()}>
                  Pay {money(amount)}
                </button>
                <button type="button" className="cpay-btn ghost" onClick={() => setSheet(null)}>
                  Not yet
                </button>
              </>
            )}
            {sheet === 'disconnect' && (
              <>
                <h2>Switch wallet</h2>
                <p>
                  {address !== null
                    ? `Connected as ${shortAddress(address)}. `
                    : ''}
                  Balances and claim state are read again for the new wallet. The sale and amount
                  stay the same, and nothing moves by switching.
                </p>
                <button
                  type="button"
                  className="cpay-btn"
                  onClick={() => {
                    disconnect()
                    setSheet('wallet')
                  }}
                >
                  Disconnect and choose wallet
                </button>
                <button type="button" className="cpay-btn ghost" onClick={() => setSheet(null)}>
                  Keep this wallet
                </button>
              </>
            )}
            {sheet === 'help' && (
              <>
                <h2>Help with paying</h2>
                <div className="cpay-help-q">
                  <h3>What is RVD?</h3>
                  <p>A testnet trial unit for Rovlo sales. It has no cash value and is not real money.</p>
                </div>
                <div className="cpay-help-q">
                  <h3>What is ready balance?</h3>
                  <p>
                    RVD in a wallet cannot pay a shop code directly. Making it ready moves only what
                    the sale needs into a ready balance that pays in seconds, with one wallet
                    signature.
                  </p>
                </div>
                <div className="cpay-help-q">
                  <h3>What is the claim?</h3>
                  <p>
                    One claim of {money(claimRvd)} plus{' '}
                    {formatMoney(claimCkb.toString(), CKB_ASSET)} on testnet per wallet
                    every 24 hours. The CKB covers capacity and fees. You sign once to prove the
                    wallet is yours before claiming.
                  </p>
                </div>
                <div className="cpay-help-q">
                  <h3>What is the fee line?</h3>
                  <p>
                    You pay exactly the sale amount. A routing fee of up to {money(feeCap)} may leave
                    the same ready balance with the payment, then Rovlo covers the verified fee back
                    to that balance after the shop confirms. Your ready balance after the fee returns
                    is the figure shown.
                  </p>
                </div>
                <div className="cpay-help-q">
                  <h3>What if the code ends?</h3>
                  <p>Ask the shop for a new code. What you hold stays yours and can pay the new code.</p>
                </div>
                <div className="cpay-help-q">
                  <h3>Use this ready balance in another browser</h3>
                  <p>
                    Make an encrypted recovery backup here, keep it with its password, then import
                    it in the other browser. Without that backup, ready-balance keys made on this
                    device cannot be recreated from the wallet address alone.
                  </p>
                  <label>
                    Recovery password
                    <input
                      type="password"
                      value={recoveryPassword}
                      onChange={(event) => { setRecoveryPassword(event.target.value); setRecoveryConfirm(null) }}
                      autoComplete="new-password"
                    />
                  </label>
                  <label>
                    Recovery backup text
                    <textarea
                      value={recoveryText}
                      onChange={(event) => { setRecoveryText(event.target.value); setRecoveryConfirm(null) }}
                      rows={4}
                    />
                  </label>
                  <button
                    type="button"
                    className="cpay-btn ghost"
                    disabled={recoveryBusy || !address || !sessionHere || recoveryPassword.length < 8}
                    onClick={() => {
                      if (!address) return
                      setRecoveryBusy(true)
                      void exportCustomerRecovery(recoveryPassword, address, sessionHere ? address : null)
                        .then((text) => {
                          setRecoveryText(text)
                          setNotice('Recovery backup made. Copy it somewhere safe with its password.')
                        })
                        .catch((caught: unknown) =>
                          setError(
                            caught instanceof Error
                              ? caught.message
                              : 'The recovery backup could not be made. Nothing changed.',
                          ),
                        )
                        .finally(() => setRecoveryBusy(false))
                    }}
                  >
                    Make recovery backup
                  </button>
                  <button
                    type="button"
                    className="cpay-btn ghost"
                    disabled={recoveryBusy || !address || !sessionHere || recoveryPassword.length < 8 || recoveryText.trim().length === 0}
                    onClick={() => {
                      if (!address) return
                      if (recoveryConfirm === null) {
                        setRecoveryBusy(true)
                        void recoveryOverwriteNames(address)
                          .then((names) => {
                            if (names.length === 0) setRecoveryConfirm([])
                            else setRecoveryConfirm(names)
                          })
                          .catch(() => setError('What this import would replace could not be read, so nothing was imported. Tap Import recovery backup again in a short while.'))
                          .finally(() => setRecoveryBusy(false))
                        return
                      }
                      setRecoveryBusy(true)
                      void importCustomerRecovery(recoveryText, recoveryPassword, address, sessionHere ? address : null)
                        .then(() => {
                          setSetup(null)
                          setReadyTotal(null)
                          setReadyBest(null)
                          setReadyBalances([])
                          setSettlingBest(null)
                          setNotice('Recovery backup imported. Balances are being read again.')
                          setSheet(null)
                          void refreshBalances()
                        })
                        .catch((caught: unknown) =>
                          setError(caught instanceof Error ? caught.message : 'That recovery backup could not be imported.'),
                        )
                        .finally(() => setRecoveryBusy(false))
                    }}
                  >
                    {recoveryConfirm === null
                      ? 'Import recovery backup'
                      : recoveryConfirm.length === 0
                        ? 'Confirm import'
                        : `Replace ${recoveryConfirm.join(' and ')}: import`}
                  </button>
                  {!sessionHere && <p>Prove this wallet is yours first. Recovery backup and import stay locked until then.</p>}
                  {recoveryConfirm !== null && recoveryConfirm.length > 0 && (
                    <p>Importing replaces {recoveryConfirm.join(' and ')}. Tap the import button again only if you agree.</p>
                  )}
                </div>
                <button type="button" className="cpay-btn" onClick={() => setSheet(null)}>
                  Back to pay page
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </main>
  )
}
