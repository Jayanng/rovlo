import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { client, ServiceError } from '../api/client'
import type { MerchantProfile, Receipt, RelationshipView, SaleView } from '../api/client'
import { RVD_ASSET } from '../api/assets'
import { PayAssetChoice } from '../components/BalancePay'
import { formatMoney, parseAmountToBaseUnits } from '../api/money'
import { shortDateTime } from '../api/dates'
import { useLive, usePolling } from '../api/useLive'
import { useSession } from '../api/session'
import { pointers } from '../api/store'
import {
  getCachedReadiness,
  isAppHeldSalePaid,
  listAppHeldPayments,
  recordAppHeldPaymentWithRetry,
  refreshAutoBackup,
  refreshReceivingReadiness,
} from '../api/lsp'
import { FRESH_CLAIM_MAX_PAY_BASE_UNITS, PAY_LINK_LIFETIME_SECONDS, countdownWords, payLinkUrl } from '../api/paylink'
import { ConfirmSheet } from '../components/ConfirmSheet'
import type { AppHeldRecordOutcome, ReceivingReadiness } from '../api/lsp'
import type { PaymentInfo } from 'fiber-lsp-sdk'
import { LiveView } from '../components/LiveView'
import { RelationshipPicker, useRelationshipPointer } from '../components/RelationshipPicker'
import { RequireSession } from '../components/AccountForm'
import { canActAs, requiredRoleCopy, roleCanWrite, useProfileRoles, useRole } from '../api/roles'
import { OBLIGATION_STATUS_TEXT, SALE_STATUS_TEXT, CADENCE_TEXT } from '../types'
import { StatusChip } from '../components/StatusChip'
import { QrCode } from '../components/QrCode'
import { ProgressPopup } from '../components/ProgressPopup'
import type { ProgressStage } from '../components/ProgressPopup'
import { ConfirmationPopup } from '../components/ConfirmationPopup'
import { shouldShowSaleConfirmation } from '../api/saleConfirmation'
import { readSplitSnapshot, shareStateWord, splitSale, uncommittedBaseUnits } from '../api/split'
import { recordedReceiptWords, SplitReasonLine } from '../components/FundsKeep'
import { TestnetNote } from '../components/MoneyNotes'

export default function NewSale() {
  return (
    <RequireSession heading="New sale">
      <NewSaleBody />
    </RequireSession>
  )
}

function saleStages(sale: SaleView, receipt: Receipt | null): ProgressStage[] {
  // The shop reads opened and nothing more about the customer
  // side: a payer holding the link or a payment checking still
  // reads opened here.
  const linkState = (sale.payLink?.status ?? '').toLowerCase()
  const created: ProgressStage = { label: 'Payment request created', state: 'done' }
  const waiting: ProgressStage = { label: 'Waiting for the customer to pay', state: 'waiting' }
  const confirming: ProgressStage = { label: 'Payment confirmed on the receiving side', state: 'waiting' }
  const share: ProgressStage = { label: 'Supplier share recorded', state: 'waiting' }
  if (sale.status === 'AwaitingPayment') {
    const waitingLabel =
      linkState === 'opened'
        ? 'Customer opened the link'
        : 'Waiting for the customer to pay'
    return [created, { label: waitingLabel, state: 'running' }, confirming, share]
  }
  if (sale.status === 'Paid') {
    const leg = receipt?.obligation.state
    const shareStage: ProgressStage =
      leg === 'Settled'
        ? { label: 'Supplier share recorded', state: 'done', detail: 'Settled' }
        : leg === 'Waived'
          ? { label: 'Supplier share recorded', state: 'done', detail: 'Nothing owed' }
          : leg === 'Due'
            ? { label: 'Supplier share recorded', state: 'done', detail: 'Due' }
            : leg === 'Pending'
              ? { label: 'Supplier share recorded', state: 'running', detail: 'Waiting to settle' }
              : share
    return [
      created,
      { label: 'Waiting for the customer to pay', state: 'done' },
      { label: 'Payment confirmed on the receiving side', state: 'done' },
      shareStage,
    ]
  }
  if (sale.status === 'Expired') {
    return [
      created,
      { label: 'Waiting for the customer to pay', state: 'failed', detail: 'Payment window closed' },
      confirming,
      share,
    ]
  }
  if (sale.status === 'Cancelled') {
    return [
      created,
      { label: 'Waiting for the customer to pay', state: 'failed', detail: 'Cancelled' },
      confirming,
      share,
    ]
  }
  if (sale.status === 'Refunded') {
    const leg = receipt?.obligation.state
    const shareStage: ProgressStage =
      leg === 'Settled'
        ? { label: 'Supplier share recorded', state: 'done' }
        : leg === 'Pending'
          ? { label: 'Supplier share recorded', state: 'running', detail: 'Waiting to settle' }
          : share
    return [
      created,
      { label: 'Waiting for the customer to pay', state: 'done' },
      { label: 'Payment confirmed on the receiving side', state: 'done' },
      shareStage,
    ]
  }
  return [created, waiting, confirming, share]
}

function NewSaleBody() {
  const { merchant } = useSession()
  const [role] = useRole()
  const profileRoles = useProfileRoles()
  const [relationshipId, setRelationshipId] = useRelationshipPointer()
  const [tillId, setTillId] = useState<string | null>(() => pointers.getTillId())
  const [amount, setAmount] = useState('')
  const [goods, setGoods] = useState('')
  const [paymentMethod, setPaymentMethod] = useState<'fiber' | 'cash'>('fiber')
  const [saleId, setSaleId] = useState<string | null>(() => pointers.getSaleId())
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [duplicateWarning, setDuplicateWarning] = useState(false)
  const [readiness, setReadiness] = useState<ReceivingReadiness | null>(() => getCachedReadiness())
  const [appHeldInvoice, setAppHeldInvoice] = useState<{ invoice: string; paymentHash: string; operationId: string } | null>(null)
  // When the app-held payment request expires: the request stays
  // payable until then even after the sale is cancelled, because
  // the channel cannot take it back, so the screen shows the time
  // instead of saying the old request stops working.
  const [appHeldInvoiceExpiresAt, setAppHeldInvoiceExpiresAt] = useState<number | null>(null)
  const [appHeldSaleId, setAppHeldSaleId] = useState<string | null>(null)
  const [, setAppHeldPayment] = useState<PaymentInfo | null>(null)
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  const [showConfirmation, setShowConfirmation] = useState(false)
  // The backup refreshed on its own after this sale's payment
  // settled, and whether that refresh failed: a failed refresh
  // never touches the paid sale, so the screen names it with a
  // manual export path instead.
  const [autoBackupFailed, setAutoBackupFailed] = useState(false)
  // The progress popup belongs to the sale created on this visit.
  // A sale restored from an earlier visit shows its QR and status
  // chip without covering the form with a popup.
  const [progressSaleId, setProgressSaleId] = useState<string | null>(null)
  // Back to setup from the code screen, for this sale only. A new
  // sale opens on its code screen again.
  const [setupSaleId, setSetupSaleId] = useState<string | null>(null)
  const [cancelConfirm, setCancelConfirm] = useState(false)
  // The pay link token stands only in the answer that minted
  // it, never on a later read, so this screen holds it from
  // that answer alone. A sale restored without it gets a fresh
  // link in one tap, which stops the old link.
  const [mintedLink, setMintedLink] = useState<{ saleId: string; token: string } | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const asset = RVD_ASSET

  const termsLive = useLive<RelationshipView>(
    () => (relationshipId ? client.getRelationship(relationshipId) : Promise.reject(new Error('No relationship opened yet.'))),
    [relationshipId],
  )

  // The account's tills, for the pick list: a sale belongs to a
  // till that exists, and the service refuses any other ID, so the
  // form offers the tills by name instead of asking for an ID by
  // hand. The first till is the default; a stored till that still
  // exists stays selected.
  const tillsLive = useLive<MerchantProfile>(
    () => (merchant ? client.getMerchant(merchant.id) : Promise.reject(new Error('Sign in to see your tills.'))),
    [merchant?.id],
  )
  const tills = tillsLive.data?.tills ?? null
  useEffect(() => {
    if (tills === null || tills.length === 0) return
    if (tillId !== null && tills.some((till) => till.id === tillId)) return
    const first = tills[0].id
    setTillId(first)
    pointers.setTillId(first)
  }, [tills, tillId])

  // An account with no till gets one on first use, named for the
  // shop, instead of being asked to type a till ID. One attempt
  // per visit: a failure names itself with a retry, and the guard
  // stops a second create racing the first.
  const [tillCreating, setTillCreating] = useState(false)
  const [tillError, setTillError] = useState<string | null>(null)
  const tillCreateTriedRef = useRef(false)
  function createShopTill() {
    if (!merchant || tillCreateTriedRef.current) return
    tillCreateTriedRef.current = true
    setTillCreating(true)
    setTillError(null)
    void client
      .createTill(merchant.id, merchant.name.trim().slice(0, 60) || 'Shop till')
      .then((till) => {
        setTillId(till.id)
        pointers.setTillId(till.id)
        tillsLive.reload()
      })
      .catch(() => {
        setTillError('Your till could not be set up. Check your connection and try again.')
      })
      .finally(() => setTillCreating(false))
  }
  useEffect(() => {
    if (tills !== null && tills.length === 0) createShopTill()
    // Runs when the profile first answers with no tills; the guard
    // inside keeps it to one attempt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tills])

  useEffect(() => {
    let live = true
    void refreshReceivingReadiness().then((next) => {
      if (live) setReadiness(next)
    })
    return () => {
      live = false
    }
  }, [])

  // Follow the app-held payment for the sale on screen: the sale
  // counts as paid only when this side confirms it. Once this side
  // confirms it, the payment is recorded with the service, so the
  // shared record carries the sale and settlement proceeds. One
  // recording attempt per paid payment: the retry inside the
  // recording call covers a delivery still settling.
  const paidRefreshRef = useRef<string | null>(null)
  const recordRef = useRef<string | null>(null)
  useEffect(() => {
    if (appHeldInvoice === null || readiness === null || readiness.state !== 'ready') return
    const tenantId = readiness.tenantId
    const operationId = appHeldInvoice.operationId
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const list = await listAppHeldPayments(tenantId)
          const found = list.find((item) => item.operationId === operationId)
          if (found) {
            setAppHeldPayment(found)
            // A confirmed payment changes what the channel can
            // receive, so the snapshot is refreshed once it lands
            // instead of going stale until the next sale.
            if (isAppHeldSalePaid(found) && paidRefreshRef.current !== operationId) {
              paidRefreshRef.current = operationId
              setReadiness(await refreshReceivingReadiness())
              // The channel has synced past this payment, so the
              // backup on file is refreshed to the settled state.
              // A failed refresh never touches the paid sale: the
              // screen names it with a manual export path instead.
              void refreshAutoBackup(operationId).then((refreshed) => {
                setAutoBackupFailed(!refreshed.ok)
              })
            }
            // Record the confirmed payment with the service once.
            // A recording that answers "already paid" means the
            // customer paid the shared request instead, and the
            // sale is already complete through that path. The
            // guard is released again when the outcome is
            // retry-later, or the call throws: a payment this
            // side confirmed never sits unrecorded for the rest
            // of the visit just because one attempt landed while
            // the delivery was still settling. It stays set on
            // recorded, already-paid, mismatch, and failed.
            if (isAppHeldSalePaid(found) && recordRef.current !== operationId && appHeldSaleId !== null) {
              recordRef.current = operationId
              let outcome: AppHeldRecordOutcome | null = null
              try {
                outcome = await recordAppHeldPaymentWithRetry(
                  appHeldSaleId,
                  appHeldInvoice.invoice,
                  found.paymentHash ?? appHeldInvoice.paymentHash,
                )
              } catch {
                recordRef.current = null
              }
              if (outcome === null) {
                // The call threw and the guard is already
                // released: the next check tries again.
              } else if (outcome.outcome === 'retry-later') {
                recordRef.current = null
                setMessage('Payment received. Recording it is taking a little longer. Keep this screen open.')
              } else if (outcome.outcome === 'recorded') {
                setMessage('Customer payment received and recorded. The supplier share follows the agreed terms.')
                saleLive.reload()
              } else if (outcome.outcome === 'already-paid') {
                setMessage('This sale is already paid.')
                saleLive.reload()
              } else if (outcome.outcome === 'failed') {
                setMessage('That payment could not be recorded. Check Sales before creating another sale.')
                setAppHeldInvoice(null)
                setAppHeldSaleId(null)
                setAppHeldPayment(null)
              } else if (outcome.outcome === 'mismatch') {
                setError('That payment does not match this sale. Check Sales before creating another sale.')
              } else if (outcome.outcome === 'not-bound') {
                setError('This device is not set up to receive yet. Open Receiving first.')
              }
            }
          }
        } catch {
          // The next check picks it up again.
        }
      })()
    }, 500)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appHeldInvoice, readiness])

  const saleLive = usePolling<SaleView>(
    () => (saleId ? client.getSale(saleId) : Promise.reject(new Error('No sale in progress.'))),
    saleId !== null,
    500,
    [saleId],
  )
  const sale = saleId !== null && saleLive.data?.id === saleId ? saleLive.data : null
  const saleOpen = sale !== null && sale.status === 'AwaitingPayment'

  // Once the sale is paid, read the receipt for the summary and
  // show the confirmation popup. The screen behind it already shows
  // the paid state. The popup shows once per paid sale id: polling stores a new sale object
  // every half second, so the effect re-runs, but the receipt is
  // fetched once and Done dismisses for that sale.
  const confirmationShownRef = useRef<Set<string>>(new Set())
  const confirmationDismissedRef = useRef<Set<string>>(new Set())
  const receiptFetchedRef = useRef<Set<string>>(new Set())
  const receiptRefetchRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (sale === null || sale.status !== 'Paid') return
    // While the fetched obligation still reads Pending, the
    // receipt is refetched on this same sale poll until it reads
    // Settled or another final state: fetched once at Paid, the
    // Supplier share row kept the waiting wording after the
    // obligation had already settled. The receipt stays on
    // screen the whole time, and no timer closes it.
    if (receipt !== null && receipt.saleId === sale.id && receipt.obligation.state === 'Pending') {
      if (receiptRefetchRef.current.has(sale.id)) return
      receiptRefetchRef.current.add(sale.id)
      void client
        .getReceipt(sale.id)
        .then((found) => {
          // A newer sale may have taken the screen while this
          // refetch was out: its receipt is never overwritten by
          // the older sale's.
          if (pointers.getSaleId() === sale.id) setReceipt(found)
        })
        .catch(() => {
          // The receipt on screen stands; the next poll refetches.
        })
        .finally(() => {
          receiptRefetchRef.current.delete(sale.id)
        })
      return
    }
    if (confirmationShownRef.current.has(sale.id) || receiptFetchedRef.current.has(sale.id)) return
    receiptFetchedRef.current.add(sale.id)
    let liveCheck = true
    let fetched = false
    void client
      .getReceipt(sale.id)
      .then((found) => {
        if (!liveCheck) return
        fetched = true
        setReceipt(found)
        if (
          shouldShowSaleConfirmation({
            saleId: sale.id,
            saleStatus: sale.status,
            progressSaleId,
            shownSaleIds: confirmationShownRef.current,
            dismissedSaleIds: confirmationDismissedRef.current,
          })
        ) {
          confirmationShownRef.current.add(sale.id)
          setShowConfirmation(true)
        }
      })
      .catch(() => {
        // The fetch failed, so the next poll tries again instead
        // of leaving the sale paid with no receipt: the mark is
        // taken back, and the sale still reads Paid; the receipt
        // appears on the Receipts screen once the service answers.
        receiptFetchedRef.current.delete(sale.id)
      })
    return () => {
      liveCheck = false
      // Polling replaced the sale before the fetch landed: the
      // mark is taken back, so the next run fetches again instead
      // of assuming a receipt that never arrived.
      if (!fetched) receiptFetchedRef.current.delete(sale.id)
    }
    // The sale poll drives this effect, every half second: the
    // receipt read inside is the one on screen at that poll, and
    // naming it here would refetch on every receipt update
    // instead of on the poll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sale])

  // The split preview under the amount, from the agreed terms
  // and the debt still open, worked by the one split rule: a
  // sale at or under Funds to always keep is protected in full,
  // the share rounds down to the nearest 0.001, and it never
  // passes the debt left. The preview tells the truth before
  // the payment code exists, for cash and every rhythm too.
  let previewSplit: ReturnType<typeof splitSale> | null = null
  let previewAmountBaseUnits: string | null = null
  // The entered amount reads on its own, so the fresh-claim
  // warning shows even when the split preview cannot load.
  let enteredAmountBaseUnits: string | null = null
  if (amount.trim().length > 0) {
    try {
      enteredAmountBaseUnits = parseAmountToBaseUnits(amount, asset)
    } catch {
      enteredAmountBaseUnits = null
    }
  }
  if (termsLive.data && amount.trim().length > 0) {
    try {
      previewAmountBaseUnits = parseAmountToBaseUnits(amount, asset)
      previewSplit = splitSale({
        amountBaseUnits: previewAmountBaseUnits,
        fundsToKeepBaseUnits: termsLive.data.terms.floatProtectionBaseUnits,
        supplierShareBps: termsLive.data.terms.supplierShareBps,
        debtBaseUnits: termsLive.data.balances.advanceBalanceRemaining,
        capBaseUnits: uncommittedBaseUnits(termsLive.data.balances),
        decimals: asset.decimals,
      })
    } catch {
      previewSplit = null
      previewAmountBaseUnits = null
    }
  }
  const previewStateWord =
    previewSplit !== null && termsLive.data
      ? shareStateWord({
          supplierBaseUnits: previewSplit.supplierBaseUnits,
          paymentMethod,
          cadence: termsLive.data.terms.cadence,
        })
      : null

  // One sale, one bound payment request behind one pay link. The
  // shop code carries the link only, never a payment request, and
  // no second request is created on this device for a link sale.
  // Sales made before pay links keep their receiving surface and
  // refund notice below.
  async function doCreate(
    amountBaseUnits: string,
    overrides?: { tillId: string; relationshipId: string; description?: string },
  ) {
    const saleTillId = overrides?.tillId ?? tillId
    const saleRelationshipId = overrides?.relationshipId ?? relationshipId
    if (!saleRelationshipId || !saleTillId) return
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const created = await client.createSale({
        tillId: saleTillId,
        relationshipId: saleRelationshipId,
        amountBaseUnits,
        asset,
        paymentMethod: overrides ? 'fiber' : paymentMethod,
        description: overrides?.description ?? (goods.trim() || undefined),
        payLink: overrides !== undefined || paymentMethod === 'fiber',
      })
      setMintedLink(
        created.payLink?.token ? { saleId: created.id, token: created.payLink.token } : null,
      )
      pointers.setSaleId(created.id)
      setSaleId(created.id)
      setDuplicateWarning(false)
      setReceipt(null)
      setShowConfirmation(false)
      setProgressSaleId(created.id)
      setSetupSaleId(null)
      setAppHeldInvoice(null)
      setAppHeldInvoiceExpiresAt(null)
      setAppHeldSaleId(null)
      setAppHeldPayment(null)
      setMessage(
        paymentMethod === 'fiber' || overrides
          ? 'Pay code created. Show the code to the customer.'
          : 'Cash sale created. Record the cash payment below once the customer has paid.',
      )
      saleLive.reload()
    } catch (caught: unknown) {
      setError('That sale could not be created. Nothing was charged. Try again.')
    } finally {
      setBusy(false)
    }
  }

  async function create(event: FormEvent) {
    event.preventDefault()
    if (!relationshipId || !tillId) return
    let amountBaseUnits: string
    try {
      amountBaseUnits = parseAmountToBaseUnits(amount, asset)
    } catch (caught: unknown) {
      setError('Enter an amount above zero.')
      return
    }
    // A sale for the same amount and goods is already waiting for
    // payment. Warn first, so a second tap does not make a duplicate.
    const open = saleLive.data
    if (
      open !== null &&
      open.status === 'AwaitingPayment' &&
      open.amountBaseUnits === amountBaseUnits &&
      (open.description ?? '') === goods.trim() &&
      open.asset.code === asset.code &&
      !duplicateWarning
    ) {
      setDuplicateWarning(true)
      setMessage(null)
      setError(null)
      return
    }
    await doCreate(amountBaseUnits)
  }

  async function act(action: () => Promise<SaleView>, done: string): Promise<SaleView | null> {
    if (!sale) return null
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const result = await action()
      setMessage(done)
      saleLive.reload()
      return result
    } catch (caught: unknown) {
      // The record changed since this screen read it. Re-read it
      // first, then let the user check the new figures and try
      // again, never overwrite a newer record with an old one.
      if (caught instanceof ServiceError && caught.code === 'version_conflict') {
        saleLive.reload()
        setError('This sale changed since you opened it. It has been re-read. Check the new figures above and try again.')
      } else if (caught instanceof ServiceError && caught.requiredRole) {
        setError(requiredRoleCopy(caught.requiredRole) ?? 'That action is not for your side.')
      } else if (caught instanceof ServiceError && caught.status === 409) {
        // A held link refuses cancel, reissue, and mint with a
        // plain message naming the wait. Show it as written.
        setError(caught.message)
      } else {
        setError('That did not go through. Nothing was changed. Try again.')
      }
    } finally {
      setBusy(false)
    }
    return null
  }

  // Cancelling a sale cancels its backend invoice on the node at
  // once. The app-held request for that sale cannot be taken back
  //, the channel has no cancel call for it, so it stays payable
  // until it expires: the screen says so, with the time, instead
  // of claiming the old request stops working.
  async function cancelSale() {
    if (!sale) return
    const wasAppHeld = appHeldSaleId === sale.id && appHeldInvoice !== null
    const expiresAt = appHeldInvoiceExpiresAt
    const done = await act(
      () => client.cancelSale(sale.id),
      wasAppHeld ? 'Sale cancelled.' : 'Sale cancelled. The pay link no longer works.',
    )
    if (!done) return
    setMintedLink(null)
    setAppHeldInvoice(null)
    setAppHeldInvoiceExpiresAt(null)
    setAppHeldSaleId(null)
    setAppHeldPayment(null)
    if (wasAppHeld && expiresAt !== null) {
      setMessage(
        `Sale cancelled. The payment request stays payable until ${shortDateTime(new Date(expiresAt).toISOString())}. Tell the customer not to pay it. A payment made before then still lands with no sale behind it.`,
      )
    }
  }

  // A fresh code for an expired sale. Reissue rotates the pay
  // link, so the old link reads expired and the new code is the
  // only one that can be paid. A cancelled sale gets a new sale
  // for the same amount and till in one tap.
  async function freshCode() {
    if (!sale) return
    const done = await act(
      () => client.reissueInvoice(sale.id),
      'A fresh pay code was issued. The old link no longer works.',
    )
    if (!done) return
    setMintedLink(done.payLink?.token ? { saleId: done.id, token: done.payLink.token } : null)
    setAppHeldInvoice(null)
    setAppHeldInvoiceExpiresAt(null)
    setAppHeldSaleId(null)
    setAppHeldPayment(null)
    setSetupSaleId(null)
    setProgressSaleId(sale.id)
  }

  // A fresh pay link for a waiting sale whose token this
  // screen does not hold, because the sale was restored or
  // made before links existed. Minting stops the old link.
  async function mintLink() {
    if (!sale) return
    const done = await act(
      () => client.mintPayLink(sale.id),
      'A fresh pay link was made. The old link no longer works.',
    )
    if (!done) return
    setMintedLink(done.payLink?.token ? { saleId: done.id, token: done.payLink.token } : null)
    setSetupSaleId(null)
    setProgressSaleId(sale.id)
  }

  async function newCodeAfterCancel() {
    if (!sale) return
    await doCreate(sale.amountBaseUnits, {
      tillId: sale.tillId,
      relationshipId: sale.relationshipId,
      description: sale.description ?? undefined,
    })
  }

  // Creating a sale is for the retailer in this relationship. The
  // screen role still controls the form for a supplier viewer; the
  // profile role controls it for a merchant who is the supplier here.
  const canCreateSale = roleCanWrite(role) && canActAs(profileRoles, relationshipId, 'retailer')

  // The payment code button stays off until the amount, the
  // relationship, and the till are all real, and the line under it
  // names the one thing still missing.
  let amountError: string | null = null
  if (amount.trim().length === 0) {
    amountError = 'Enter an amount above zero.'
  } else {
    try {
      parseAmountToBaseUnits(amount, asset)
    } catch (caught: unknown) {
      amountError = 'Enter an amount above zero.'
    }
  }
  const saleBlockedReason =
    relationshipId === null
      ? 'Enter your supplier invite code on Partners first, then the payment code can be shown.'
      : tillId === null
        ? tillCreating
          ? 'Setting up your till…'
          : tillError !== null
            ? 'Your till is not set up yet. Try again above.'
            : 'Your till is not ready yet.'
        : amountError

  const showProgress =
    sale !== null &&
    sale.status === 'AwaitingPayment' &&
    progressSaleId === sale.id &&
    setupSaleId !== sale.id
  // The pay link for the sale on screen. The code carries the
  // link only; a normal phone camera opens the pay page. The
  // countdown is the 60 minute link life, read from the sale
  // record, and the status words say opened once the customer
  // opens it and nothing more. Paid appears only on recipient
  // confirmation, from the sale record itself.
  function linkExpiresAt(current: SaleView): string {
    if (current.payLink?.expiresAt) return current.payLink.expiresAt
    const created = Date.parse(current.createdAt)
    return new Date(
      (Number.isFinite(created) ? created : nowMs) + PAY_LINK_LIFETIME_SECONDS * 1000,
    ).toISOString()
  }
  function linkStatusWords(current: SaleView): string {
    const state = (current.payLink?.status ?? '').toLowerCase()
    if (state === 'opened') return 'Customer opened the link. Waiting for payment. This screen updates itself.'
    return 'Waiting for the customer to pay. This screen updates itself.'
  }
  function tillLabelFor(current: SaleView): string {
    return tills?.find((till) => till.id === current.tillId)?.label ?? 'Till'
  }

  // Code state: the whole screen is the customer's code. Setup
  // figures, split, and terms are hidden until Back to setup.
  const codeLink =
    sale !== null && mintedLink !== null && mintedLink.saleId === sale.id
      ? payLinkUrl(mintedLink.token)
      : null
  const showCodeScreen =
    sale !== null &&
    sale.status === 'AwaitingPayment' &&
    sale.paymentMethod === 'fiber' &&
    codeLink !== null &&
    setupSaleId !== sale.id
  if (showCodeScreen && sale !== null && codeLink !== null) {
    const expiresAt = linkExpiresAt(sale)
    return (
      <section aria-labelledby="scan-title">
        <div className="row">
          <button type="button" className="secondary" onClick={() => setSetupSaleId(sale.id)}>
            Back to setup
          </button>
        </div>
        {error && <p role="alert">{error}</p>}
        {message && <p role="status">{message}</p>}
        <div className="qr-box">
          <h1 id="scan-title">Scan to pay</h1>
          <p className="eyebrow">{tillLabelFor(sale)}</p>
          <p className="qr-amount">{formatMoney(sale.amountBaseUnits, sale.asset)}</p>
          <QrCode
            value={codeLink}
            copyText={codeLink}
            copyLabel="Copy link"
            copiedLabel="Link copied"
            alt="Pay code. Ask the customer to scan it with their phone camera."
          />
          <p className="hint" style={{ wordBreak: 'break-all' }}>{codeLink}</p>
          <p role="status" aria-live="polite">{linkStatusWords(sale)}</p>
          <p role="status">
            Code ends in {countdownWords(expiresAt, nowMs) ?? '60:00'} ·{' '}
            {shortDateTime(expiresAt)}
          </p>
          <p className="hint">
            If you cancel, this pay link stops working. A customer page already open is stopped
            before paying.
          </p>
          <div className="row" style={{ justifyContent: 'center' }}>
            <button type="button" className="secondary" disabled={busy} onClick={() => setCancelConfirm(true)}>
              Cancel sale
            </button>
          </div>
        </div>
        {cancelConfirm && (
          <ConfirmSheet
            title="Cancel this sale?"
            body={`${formatMoney(sale.amountBaseUnits, sale.asset)} at ${tillLabelFor(sale)}. The customer can no longer pay this code.`}
            confirmLabel="Cancel sale"
            busy={busy}
            danger
            onCancel={() => setCancelConfirm(false)}
            onConfirm={() => {
              setCancelConfirm(false)
              void cancelSale()
            }}
          />
        )}
        <TestnetNote />
      </section>
    )
  }

  return (
    <section aria-labelledby="sale-title">
      <div className="vhead">
        <div>
          <div className="lbl">New sale</div>
          <h1 id="sale-title">How much is the customer paying?</h1>
          <p>The split is agreed before the payment code exists.</p>
        </div>
      </div>
      <RelationshipPicker value={relationshipId} onChange={setRelationshipId} />
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      {duplicateWarning && saleLive.data && (
        <div className="card" role="alert">
          <h2>A sale for this amount is already waiting</h2>
          <p>
            {formatMoney(saleLive.data.amountBaseUnits, saleLive.data.asset)} for{' '}
            {saleLive.data.description ?? 'this sale'} is already waiting for payment below. Creating another
            one would charge the customer twice for the same goods.
          </p>
          <div className="row">
            <button
              type="button"
              onClick={() => {
                setDuplicateWarning(false)
                setMessage('Use the waiting sale below.')
              }}
            >
              Use the waiting sale
            </button>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => {
                setDuplicateWarning(false)
                void (async () => {
                  try {
                    await doCreate(parseAmountToBaseUnits(amount, asset))
                  } catch (caught: unknown) {
                    setError('Enter an amount above zero.')
                  }
                })()
              }}
            >
              {busy ? 'Creating…' : 'Create it anyway'}
            </button>
          </div>
        </div>
      )}
      {!canCreateSale ? (
        <p className="hint">
          {roleCanWrite(role)
            ? 'Creating a sale is for the shop in this partnership.'
            : 'You are viewing only. Creating a sale is for the shop.'}
        </p>
      ) : (
      <form onSubmit={create}>
        <div className="card">
          <div className="lbl">Amount · {asset.code}</div>
          <div className="sale-amt">{amount.trim() === '' ? '0.00' : amount}</div>
          <div className="keypad" aria-label="Amount keypad">
            {['1','2','3','4','5','6','7','8','9','.','0','⌫'].map((key) => (
              <button
                key={key}
                type="button"
                aria-label={key === '⌫' ? 'Delete last digit' : `Digit ${key}`}
                onClick={() => {
                  if (key === '⌫') setAmount(amount.slice(0, -1))
                  else if (key === '.' && amount.includes('.')) return
                  else if (amount.replace('.', '').length < 9) setAmount(amount === '0' && key !== '.' ? key : amount + key)
                }}
              >
                {key}
              </button>
            ))}
          </div>
        </div>
        {enteredAmountBaseUnits !== null && BigInt(enteredAmountBaseUnits) > FRESH_CLAIM_MAX_PAY_BASE_UNITS && paymentMethod === 'fiber' && (
          <p role="status" className="hint">
            A customer claiming trial RVD for the first time can start a sale of at most
            99.50248756 RVD from that claim alone. This sale can still be paid by a customer who
            already holds enough ready balance. For a first-claim customer, split the sale or make
            a smaller code.
          </p>
        )}
        {relationshipId !== null && !termsLive.data && (
          <div className="card" aria-label="The split, shown first">
            <div className="lbl">The split, shown first</div>
            {termsLive.status === 'error' ? (
              <>
                <p role="alert" style={{ marginTop: 10 }}>
                  The split preview could not be loaded, so no split is promised here. Check your connection and
                  try again before showing a payment code.
                </p>
                <div className="row">
                  <button type="button" className="secondary" onClick={() => termsLive.reload()}>
                    Try again
                  </button>
                </div>
              </>
            ) : (
              <p className="hint" style={{ marginTop: 10 }}>
                Loading your agreed terms. The split shows here before any payment code exists.
              </p>
            )}
          </div>
        )}
        {termsLive.data && (
          <div className="card" aria-label="The split, shown first">
            <div className="lbl">The split, shown first</div>
            {previewSplit !== null && previewAmountBaseUnits !== null && previewStateWord !== null ? (
              <>
                <div className="splitbar" aria-hidden="true">
                  <i
                    className="s-sup"
                    style={{
                      width: `${BigInt(previewAmountBaseUnits) > 0n ? Number((BigInt(previewSplit.supplierBaseUnits) * 10000n) / BigInt(previewAmountBaseUnits)) / 100 : 0}%`,
                    }}
                  />
                  <i
                    className="s-ret"
                    style={{
                      width: `${BigInt(previewAmountBaseUnits) > 0n ? 100 - Number((BigInt(previewSplit.supplierBaseUnits) * 10000n) / BigInt(previewAmountBaseUnits)) / 100 : 100}%`,
                    }}
                  />
                </div>
                <div className="fk-split-legend">
                  <span>
                    Supplier share
                    <b>{formatMoney(previewSplit.supplierBaseUnits, asset)}</b>
                  </span>
                  <span className="fk-r">
                    You keep
                    <b>{formatMoney(previewSplit.keptBaseUnits, asset)}</b>
                  </span>
                </div>
                <div className="kvrow" style={{ marginTop: 14 }}>
                  <span>Supplier share state</span>
                  <b>
                    {previewStateWord}
                    {previewStateWord === 'Settled' ? ' once confirmed' : ''}
                  </b>
                </div>
                <div className="kvrow">
                  <span>Funds to always keep</span>
                  <b>{formatMoney(termsLive.data.terms.floatProtectionBaseUnits, asset)}</b>
                </div>
                <div className="kvrow">
                  <span>Repayment</span>
                  <b>
                    {paymentMethod === 'cash'
                      ? 'Cash share Due until paid'
                      : CADENCE_TEXT[termsLive.data.terms.cadence]}
                  </b>
                </div>
                <div className="kvrow">
                  <span>Debt now</span>
                  <b>{formatMoney(termsLive.data.balances.advanceBalanceRemaining, asset)}</b>
                </div>
                <div className="kvrow">
                  <span>
                    {previewStateWord === 'Due' ? 'Debt after the share settles' : 'Debt after this sale'}
                  </span>
                  <b>{formatMoney(previewSplit.debtAfterSettlementBaseUnits, asset)}</b>
                </div>
                <SplitReasonLine
                  reason={previewSplit.reason}
                  amountBaseUnits={previewAmountBaseUnits}
                  supplierBaseUnits={previewSplit.supplierBaseUnits}
                  keptBaseUnits={previewSplit.keptBaseUnits}
                  fundsToKeepBaseUnits={termsLive.data.terms.floatProtectionBaseUnits}
                  debtBeforeBaseUnits={termsLive.data.balances.advanceBalanceRemaining}
                  debtAfterSettlementBaseUnits={previewSplit.debtAfterSettlementBaseUnits}
                  totalAdvancesConfirmedBaseUnits={termsLive.data.balances.totalAdvancesConfirmed}
                  stateWord={previewStateWord}
                  paymentMethod={paymentMethod}
                  cadenceWords={CADENCE_TEXT[termsLive.data.terms.cadence]}
                  asset={asset}
                  tense="preview"
                />
              </>
            ) : (
              <>
                <p className="hint" style={{ marginTop: 10 }}>
                  Enter an amount and the split shows here before any payment code exists. Funds to always keep
                  is {formatMoney(termsLive.data.terms.floatProtectionBaseUnits, asset)}, so sales of{' '}
                  {formatMoney(termsLive.data.terms.floatProtectionBaseUnits, asset)} or less are protected in
                  full and create no supplier share.
                </p>
                <div className="kvrow" style={{ marginTop: 10 }}>
                  <span>Repayment</span>
                  <b>
                    {paymentMethod === 'cash'
                      ? 'Cash share Due until paid'
                      : CADENCE_TEXT[termsLive.data.terms.cadence]}
                  </b>
                </div>
                <div className="kvrow">
                  <span>Debt now</span>
                  <b>{formatMoney(termsLive.data.balances.advanceBalanceRemaining, asset)}</b>
                </div>
              </>
            )}
          </div>
        )}
        <PayAssetChoice
          amountWords={previewAmountBaseUnits !== null ? formatMoney(previewAmountBaseUnits, asset) : undefined}
          supplierWords={previewSplit !== null ? formatMoney(previewSplit.supplierBaseUnits, asset) : undefined}
          keptWords={previewSplit !== null ? formatMoney(previewSplit.keptBaseUnits, asset) : undefined}
        />
        <div className="field">
          <label htmlFor="sale-goods">Note (optional)</label>
          <input id="sale-goods" name="sale-goods" type="text" autoComplete="off" value={goods} onChange={(event) => setGoods(event.target.value)} />
          <p className="hint">Enter a short note for this sale, if you need one.</p>
        </div>
        {tills !== null && tills.length > 0 ? (
          <div className="field">
            <label htmlFor="sale-till">Till</label>
            <select
              id="sale-till"
              value={tillId ?? ''}
              onChange={(event) => {
                setTillId(event.target.value || null)
                pointers.setTillId(event.target.value || null)
              }}
            >
              {tills.map((till) => (
                <option key={till.id} value={till.id}>
                  {till.label}
                </option>
              ))}
            </select>
            <p className="hint">The till this sale belongs to.</p>
          </div>
        ) : tillError !== null ? (
          <div className="field">
            <p role="alert">{tillError}</p>
            <button
              type="button"
              className="secondary"
              disabled={tillCreating}
              onClick={() => {
                tillCreateTriedRef.current = false
                createShopTill()
              }}
            >
              {tillCreating ? 'Setting up…' : 'Try setting up your till again'}
            </button>
          </div>
        ) : tillsLive.status === 'error' ? (
          <div className="field">
            <p role="alert">Your tills could not be loaded. Check your connection and try again.</p>
            <button type="button" className="secondary" onClick={() => tillsLive.reload()}>
              Try again
            </button>
          </div>
        ) : (
          <p className="hint">{tillCreating ? 'Setting up your till…' : 'Loading your till…'}</p>
        )}
        <div className="field">
          <label htmlFor="sale-method">How the customer pays</label>
          <select id="sale-method" value={paymentMethod} onChange={(event) => setPaymentMethod(event.target.value as 'fiber' | 'cash')}>
            <option value="fiber">Payment code</option>
            <option value="cash">Cash</option>
          </select>
        </div>
        <button type="submit" disabled={busy || saleBlockedReason !== null}>
          {busy ? 'Creating…' : paymentMethod === 'cash' ? 'Record cash sale' : 'Show payment code'}
        </button>
        {saleBlockedReason !== null && <p className="hint">{saleBlockedReason}</p>}
      </form>
      )}

      {sale !== null && (
        <>
          <div className="vhead" style={{ marginTop: 32 }}>
            <div>
              <div className="lbl">Payment code</div>
              <h2 style={{ fontSize: 'clamp(26px,4.5vw,36px)', margin: '4px 0 0' }}>
                {sale.status === 'AwaitingPayment' ? 'Sale waiting for payment' : 'This sale'}
              </h2>
            </div>
          </div>
        
        <LiveView
          live={saleLive}
          what="the sale"
          emptyTitle="Nothing here"
          emptyBody="Create a sale above to start a payment request."
        >
          {(current) => {
            const expired = current.status === 'Expired'
            const cancelled = current.status === 'Cancelled'
            const link =
              mintedLink !== null && mintedLink.saleId === current.id
                ? payLinkUrl(mintedLink.token)
                : null
            if (current.status === 'AwaitingPayment' && current.paymentMethod === 'fiber') {
              const expiresAt = linkExpiresAt(current)
              return (
                <div className="card">
                  <p>
                    <strong>{formatMoney(current.amountBaseUnits, current.asset)}</strong> sale at{' '}
                    {tillLabelFor(current)}.
                  </p>
                  <p role="status" aria-live="polite">{linkStatusWords(current)}</p>
                  <p role="status">
                    Code ends in {countdownWords(expiresAt, nowMs) ?? '60:00'} ·{' '}
                    {shortDateTime(expiresAt)}
                  </p>
                  {link === null && (
                    <p role="status">
                      This screen does not hold the pay link for this sale, so no code is shown.
                      Make a fresh pay link to show the code. The old link stops working.
                    </p>
                  )}
                  <p className="hint">
                    Wrong amount? Cancel this sale. The pay link stops working, then create a new
                    one with the right amount.
                  </p>
                  <div className="row">
                    {link === null ? (
                      <button type="button" disabled={busy} onClick={() => void mintLink()}>
                        {busy ? 'Working…' : 'Make a fresh pay link'}
                      </button>
                    ) : (
                      <button type="button" onClick={() => setSetupSaleId(null)}>
                        Show payment code
                      </button>
                    )}
                    <button type="button" className="secondary" disabled={busy} onClick={() => setCancelConfirm(true)}>
                      Cancel sale
                    </button>
                  </div>
                  {cancelConfirm && (
                    <ConfirmSheet
                      title="Cancel this sale?"
                      body={`${formatMoney(current.amountBaseUnits, current.asset)} at ${tillLabelFor(current)}. The customer can no longer pay this code.`}
                      confirmLabel="Cancel sale"
                      busy={busy}
                      danger
                      onCancel={() => setCancelConfirm(false)}
                      onConfirm={() => {
                        setCancelConfirm(false)
                        void cancelSale()
                      }}
                    />
                  )}
                </div>
              )
            }
            return (
              <>
                <div className="qr-box">
                  <p className="eyebrow">{tillLabelFor(current)}</p>
                  <p className="qr-amount">{formatMoney(current.amountBaseUnits, current.asset)}</p>
                  <div className="qr-status">
                    <StatusChip word={SALE_STATUS_TEXT[current.status]} />
                  </div>
                  {current.status === 'Paid' && (
                    <p role="status">
                      Paid. The receiving side confirmed it
                      {current.paidAt ? ` · ${shortDateTime(current.paidAt)}` : ''}.
                    </p>
                  )}
                  {expired && <p role="status">This code expired. Make a new code for the same amount.</p>}
                  {cancelled && <p role="status">This sale was cancelled. The old link no longer works.</p>}
                  {current.paymentMethod === 'cash' && current.status === 'AwaitingPayment' && (
                    <p>Cash sale. Record the cash payment below once the customer has paid.</p>
                  )}
                  {current.status === 'Paid' && (
                    <p style={{ marginTop: 18 }}>
                      <a className="btn-primary" href="#/checkout">Open the sale screen</a>
                    </p>
                  )}
                  {expired && (
                    <p>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setProgressSaleId(current.id)
                          void freshCode()
                        }}
                      >
                        {busy ? 'Working…' : 'New code'}
                      </button>
                    </p>
                  )}
                  {cancelled && (
                    <p>
                      <button type="button" disabled={busy} onClick={() => void newCodeAfterCancel()}>
                        {busy ? 'Working…' : 'New code'}
                      </button>
                    </p>
                  )}
                </div>
                {current.status === 'Paid' && autoBackupFailed && (
                  <p role="alert">
                    The backup could not be refreshed after this payment. Create one from Backup on the
                    Receiving screen.
                  </p>
                )}

                <div className="row">
                  {current.status === 'AwaitingPayment' && current.paymentMethod === 'cash' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void act(() => client.recordCashPayment(current.id, current.version), 'Cash payment recorded. The sale is paid.')}
                    >
                      {busy ? 'Recording…' : 'Record cash payment'}
                    </button>
                  )}
                </div>
                {current.status === 'Paid' && current.paymentMethod === 'fiber' && current.receiving === 'app-held' && (
                  <p>
                    Refunding this sale: this payment landed in your own app-held channel, so the refund goes
                    out from that channel, not from Rovlo. Send it to the customer from your own wallet or
                    channel. This sale stays Paid on record, and the supplier share settles as usual.
                  </p>
                )}
                {current.status === 'Paid' && current.paymentMethod === 'fiber' && current.receiving === 'backend' && (
                  <p>
                    Refunding this sale: Rovlo cannot confirm a refund request belongs to the customer who
                    paid, so refund the customer in person.
                    This sale stays Paid on record, and the supplier share settles as usual.
                  </p>
                )}
                {current.status === 'Refunded' && (
                  <p>
                    This sale was refunded. The original receipt stands, and the supplier keeps what had already
                    settled. Any amount not yet settled is corrected through the agreement. See What you owe.
                  </p>
                )}
                {current.status === 'Paid' && current.paymentMethod === 'cash' && (
                  <p>
                    Paid in cash. The supplier repayment still follows the agreed terms. A cash sale is
                    refunded in cash.
                  </p>
                )}
                {saleOpen && <p role="status">Checking the payment every few seconds.</p>}
              </>
            )
          }}
        </LiveView>
        </>
      )}
      {showProgress && sale !== null && (
        <ProgressPopup title="Receiving payment" stages={saleStages(sale, receipt)} />
      )}
      {showConfirmation && sale !== null && sale.status === 'Paid' && (
        <ConfirmationPopup
          heading={sale.paymentMethod === 'cash' ? 'Cash payment recorded' : 'Customer payment received'}
          subheading={
            sale.paymentMethod === 'cash'
              ? 'Paid in cash. The supplier share follows the agreed terms.'
              : 'Paid. The receiving side confirmed it.'
          }
          amount={formatMoney(sale.amountBaseUnits, sale.asset)}
          counterparty={tills?.find((till) => till.id === sale.tillId)?.label ?? 'Till'}
          counterpartyLabel="Till"
          time={new Date(sale.paidAt ?? sale.createdAt).toLocaleString()}
          fee={
            receipt?.obligation.settlementFeeBaseUnits !== undefined &&
            BigInt(receipt.obligation.settlementFeeBaseUnits) > 0n
              ? formatMoney(receipt.obligation.settlementFeeBaseUnits, receipt.asset)
              : undefined
          }
          split={
            receipt
              ? {
                  sale: { amount: formatMoney(sale.amountBaseUnits, sale.asset), word: SALE_STATUS_TEXT['Paid'] },
                  supplier: {
                    amount: formatMoney(receipt.obligation.amountBaseUnits, receipt.asset),
                    word: OBLIGATION_STATUS_TEXT[receipt.obligation.state],
                  },
                  kept: formatMoney(
                    (BigInt(sale.amountBaseUnits) - BigInt(receipt.obligation.amountBaseUnits)).toString(),
                    sale.asset,
                  ),
                }
              : undefined
          }
          reason={
            receipt
              ? recordedReceiptWords({
                  amountBaseUnits: sale.amountBaseUnits,
                  supplierBaseUnits: receipt.obligation.amountBaseUnits,
                  state: receipt.obligation.state,
                  stateWord: OBLIGATION_STATUS_TEXT[receipt.obligation.state],
                  paymentMethod: sale.paymentMethod,
                  cadenceWords: termsLive.data ? CADENCE_TEXT[termsLive.data.terms.cadence] : undefined,
                  asset: receipt.asset,
                  snapshot: readSplitSnapshot(receipt),
                  currentFundsToKeepBaseUnits: termsLive.data?.terms.floatProtectionBaseUnits ?? null,
                  totalAdvancesConfirmedBaseUnits: termsLive.data?.balances.totalAdvancesConfirmed ?? null,
                }).words
              : null
          }
          extraRows={
            receipt
              ? recordedReceiptWords({
                  amountBaseUnits: sale.amountBaseUnits,
                  supplierBaseUnits: receipt.obligation.amountBaseUnits,
                  state: receipt.obligation.state,
                  stateWord: OBLIGATION_STATUS_TEXT[receipt.obligation.state],
                  paymentMethod: sale.paymentMethod,
                  cadenceWords: termsLive.data ? CADENCE_TEXT[termsLive.data.terms.cadence] : undefined,
                  asset: receipt.asset,
                  snapshot: readSplitSnapshot(receipt),
                  currentFundsToKeepBaseUnits: termsLive.data?.terms.floatProtectionBaseUnits ?? null,
                  totalAdvancesConfirmedBaseUnits: termsLive.data?.balances.totalAdvancesConfirmed ?? null,
                }).debtRows
              : undefined
          }
          paymentReference={sale.paymentMethod === 'cash' ? undefined : (receipt?.paymentHash ?? undefined)}
          noReferenceNote={
            sale.paymentMethod === 'cash'
              ? `Cash sale recorded at ${tills?.find((till) => till.id === sale.tillId)?.label ?? 'the till'}. No payment reference on a cash sale.`
              : undefined
          }
          onDone={() => {
            confirmationDismissedRef.current.add(sale.id)
            setShowConfirmation(false)
            pointers.setSaleId(null)
            setSaleId(null)
            setReceipt(null)
            setProgressSaleId(null)
            setMintedLink(null)
            setAmount('')
            setGoods('')
            setMessage(null)
            setAutoBackupFailed(false)
          }}
        />
      )}
      <TestnetNote />
    </section>
  )
}
