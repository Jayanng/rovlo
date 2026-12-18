import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { ChannelInfo, PaymentInfo, TenantInfo } from 'fiber-lsp-sdk'
import { client, explorerAddressUrl, loadPublicConfig, ServiceError } from '../api/client'
import type { LspNetworkConfig, PublicConfig, RelationshipView } from '../api/client'
import '../receiving1to1.css'
import {
  appHeldPaymentWords,
  closeLspState,
  createAppHeldSaleInvoice,
  ensureTenant,
  exportRovloBackup,
  forgetStoragePassword,
  fundingWalletForConfig,
  getAppHeldSaleLink,
  getStoragePassword,
  hasStoragePassword,
  importRovloBackup,
  isAppHeldSalePaid,
  isUnfinishedPaymentConflict,
  listAppHeldPayments,
  listLspTenants,
  lspRefusalCopy,
  pickInvoiceChannel,
  pickPayChannel,
  readAutoBackup,
  rebindReceivingAddresses,
  receivableCapacity,
  receivableCapacityText,
  reconcileAppHeldSaleLinks,
  recordPaidAppHeldLinks,
  refreshAutoBackup,
  refreshCredentialBeforeSync,
  refreshReceivingReadiness,
  resolveUnfinishedPayment,
  restartTenantTransport,
  setStoragePassword,
  subscribeToAppHeldPayments,
  tenantClient,
  unfinishedInflightPayments,
} from '../api/lsp'
import type { AutoBackupRecord } from '../api/lsp'
import type { CccFundingWallet, FundingWalletInfo } from '../api/wallet'
import { RVD_ASSET } from '../api/assets'
import { formatMoney, parseAmountToBaseUnits } from '../api/money'
import { parseQrPayload } from '../../contract/src/index.ts'
import { RequireSession } from '../components/AccountForm'
import { QrCode } from '../components/QrCode'
import { ShortHash } from '../components/ShortHash'
import { ProgressPopup } from '../components/ProgressPopup'
import type { ProgressStage } from '../components/ProgressPopup'
import { TestnetNote } from '../components/MoneyNotes'
import { FundSheet, LinkWalletButton, WalletPill } from '../components/Wallet'
import { LiquidityPanel } from '../components/LiquidityPanel'
import { useSession } from '../api/session'
import { fiveUnitExample, uncommittedBaseUnits } from '../api/split'

// Receiving into an app-held channel: the channel keys live in
// this app, under a storage password the retailer sets. The backend
// stays the receiving path when no app-held channel is open, and
// the receipt still shows the supplier leg from the shared record.
export default function Receiving() {
  return (
    <RequireSession heading="Receiving">
      <ReceivingBody />
    </RequireSession>
  )
}

function ReceivingBody() {
  const { merchant } = useSession()
  const [password, setPassword] = useState('')
  const [passwordRepeat, setPasswordRepeat] = useState('')
  // The password is asked once when these keys were already set up
  // on this device, and twice only when they are first created:
  // the marker records that this device has opened them before.
  const [isFirstSetup, setIsFirstSetup] = useState(() => {
    try {
      return window.localStorage.getItem('rovlo.lsp.storageCreated') !== '1'
    } catch {
      return true
    }
  })
  const [unlocked, setUnlocked] = useState(hasStoragePassword())
  const [tenant, setTenant] = useState<TenantInfo | null>(null)
  const [channels, setChannels] = useState<ChannelInfo[]>([])
  const [payments, setPayments] = useState<PaymentInfo[]>([])
  const [walletInfo, setWalletInfo] = useState<FundingWalletInfo | null>(null)
  const [fundOpen, setFundOpen] = useState(false)
  // The two receiving tabs: incoming shares and the advance
  // position. Channel work stays below the tabs, always in reach.
  const [receivingTab, setReceivingTab] = useState<'incoming' | 'position'>('incoming')
  const [relationships, setRelationships] = useState<RelationshipView[] | null>(null)
  const [relationshipsNote, setRelationshipsNote] = useState<string | null>(null)
  const [config, setConfig] = useState<LspNetworkConfig | null>(null)
  const [configNote, setConfigNote] = useState<string | null>(null)
  // The funding amount an opening takes, from the wallet the live
  // configuration produced, the same value read at open time, so
  // the label can never drift from the configured amount.
  const [fundingAmount, setFundingAmount] = useState<bigint | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [invoiceAmount, setInvoiceAmount] = useState('')
  const [invoiceSaleId, setInvoiceSaleId] = useState('')
  const [createdInvoice, setCreatedInvoice] = useState<{ invoice: string; paymentHash: string; operationId: string } | null>(null)
  const [payInvoiceText, setPayInvoiceText] = useState('')
  // What the pay field decodes to, before the Pay tap: amount and
  // asset always, the till name when the pasted text carries a
  // till. A raw invoice names no till, only its payee key, so
  // the line says so instead of guessing one.
  const [payPreview, setPayPreview] = useState<{
    amountBaseUnits: string
    assetCode: string
    tillId: string | null
    tillLabel: string | null
  } | null>(null)
  // The outgoing payment this screen is still following, with
  // elapsed time: a payment that has not moved within a minute
  // names itself as still confirming instead of leaving the
  // screen silent, and the Check again action re-reads the
  // channel state.
  const [payFlight, setPayFlight] = useState<{ startedAt: number } | null>(null)
  const [payElapsedSeconds, setPayElapsedSeconds] = useState(0)
  const [backupText, setBackupText] = useState('')
  // The credential refresh that failed, if one did: the screen
  // waits on it instead of syncing with a stale signer or
  // reporting "no channel open". Check again retries the restore.
  const [credentialWait, setCredentialWait] = useState<string | null>(null)
  const [credentialTenantId, setCredentialTenantId] = useState<string | null>(null)
  // The backup refreshed on its own after the last settled
  // payment, and the last refresh that failed, if one did.
  const [autoBackup, setAutoBackup] = useState<AutoBackupRecord | null>(null)
  const [autoBackupFailed, setAutoBackupFailed] = useState<string | null>(null)
  // A restore running now: the restore waits on the channel
  // reporting its state, which can take a while on testnet, so
  // the screen names the wait instead of sitting busy with no
  // words.
  const [restoringBackup, setRestoringBackup] = useState(false)
  const [publicConfig, setPublicConfig] = useState<PublicConfig | null>(null)
  // A restore already running on mount: the tenant, channels,
  // and wallet below are component state, so a remount clears them
  // while the storage password still sits in memory. Until this
  // restore finishes, the screen says it is restoring instead of
  // showing an empty "no keys bound" state with nowhere to go.
  const [restoring, setRestoring] = useState(false)
  const restoreOnMountRef = useRef(false)
  // The channel opening, as staged progress: checking the funding,
  // signing in this app, waiting for the channel to open.
  const [opening, setOpening] = useState<{ stage: number; failed?: string } | null>(null)
  const walletRef = useRef<CccFundingWallet | null>(null)
  // The outgoing payment this screen is still following: its
  // operation id, so the banner can follow the payments list to
  // Sent when the payment lands after the first check.
  const settlingPaymentRef = useRef<string | null>(null)
  const unsubscribeRef = useRef<(() => void) | null>(null)

  // The backup refreshed on its own after the last settled
  // payment, read once the keys are open: the Backup section
  // below names it with its time.
  useEffect(() => {
    if (!unlocked) return
    void readAutoBackup()
      .then((found) => setAutoBackup(found))
      .catch(() => undefined)
  }, [unlocked])

  // Chain links come from the served configuration, read at
  // startup: the explorer base is never written into the app.
  useEffect(() => {
    let live = true
    void loadPublicConfig()
      .then((config) => {
        if (live) setPublicConfig(config)
      })
      .catch(() => {
        // Chain links stay hidden until the service answers.
      })
    return () => {
      live = false
    }
  }, [])

  // The advance position reads the shared record: the first
  // active relationship, or the first one there is. A failed read
  // names itself on the position tab and touches nothing else.
  useEffect(() => {
    let live = true
    void client
      .listRelationships()
      .then((found) => {
        if (live) setRelationships(found)
      })
      .catch((caught: unknown) => {
        if (live) {
          setRelationshipsNote(
            caught instanceof ServiceError ? caught.message : 'The advance position could not be read right now.',
          )
        }
      })
    return () => {
      live = false
    }
  }, [])

  useEffect(
    () => () => {
      if (unsubscribeRef.current) unsubscribeRef.current()
    },
    [],
  )

  // A remount with the storage password still held in memory
  // restores the tenant, channels, payments, and wallet the same
  // way unlocking does: without this, the screen opens unlocked
  // with no tenant, no configuration, and a disabled Register
  // button, an empty state with no path forward. Runs once, on
  // mount, only when this visit is already unlocked; unlocking
  // itself runs the same restore, so the two never overlap.
  useEffect(() => {
    if (!unlocked || restoreOnMountRef.current) return
    restoreOnMountRef.current = true
    let live = true
    setRestoring(true)
    void (async () => {
      try {
        let nextConfig: LspNetworkConfig | null = null
        try {
          nextConfig = await client.getLspConfig()
          if (live) {
            setConfig(nextConfig)
            setConfigNote(null)
          }
        } catch (caught: unknown) {
          if (live) {
            setConfig(null)
            setConfigNote(
              caught instanceof ServiceError
                ? caught.message
                : 'The receiving service could not be reached. Balances and channel work wait until it answers.',
            )
          }
        }
        const tenants = await listLspTenants()
        if (!live) return
        if (tenants.length > 0) {
          setTenant(tenants[0])
          await restoreAfterUnlock(tenants[0].tenantId)
        }
        await loadWallet(nextConfig)
      } catch (caught: unknown) {
        if (live) {
          setError(
            `${lspRefusalCopy(caught)} Reload the page to try again, or lock this copy below and open it again with your storage password.`,
          )
        }
      } finally {
        if (live) setRestoring(false)
      }
    })()
    return () => {
      live = false
    }
    // Runs once, on mount, against the unlocked state this visit
    // opened with. It never re-runs when unlocking finishes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const readyChannels = channels.filter((channel) => channel.ready && !channel.closed)
  const unfinishedPayments = unfinishedInflightPayments(payments)
  const capacity = receivableCapacity(channels)
  const firstReady = readyChannels[0] ?? null
  // A restored channel whose records lag one payment round behind
  // the node: the node state reads ready while this copy's signer
  // records do not, so the channel shows as ready and the pay and
  // request forms stay hidden. The screen names the lag and the
  // recovery path instead of telling the merchant to open a channel
  // that already exists.
  const laggingChannel = channels.find(
    (channel) => !channel.ready && !channel.closed && /ready/i.test(channel.state),
  )

  function watchPayments(next: PaymentInfo) {
    setPayments((current) => {
      const rest = current.filter((item) => item.operationId !== next.operationId)
      return [...rest, next]
    })
  }

  function watchChannels(next: ChannelInfo) {
    setChannels((current) => {
      const rest = current.filter((item) => item.operationId !== next.operationId)
      return [...rest, next]
    })
  }

  // The banner follows the payments list: an outgoing payment
  // this screen sent, still settling at the first check, reaches
  // "Payment sent" here the moment the list reads Sent, whether
  // that lands on the refresh below or on a later live update.
  useEffect(() => {
    const operationId = settlingPaymentRef.current
    if (operationId === null) return
    const found = payments.find((item) => item.operationId === operationId)
    if (found && appHeldPaymentWords(found) === 'Sent') {
      setMessage('Payment sent. The amount left this channel, so the room to receive grows by that amount.')
      settlingPaymentRef.current = null
    }
  }, [payments])

  // Decode the pay field as it is typed, so the confirmation line
  // shows amount and till before the Pay tap. The copied payment
  // payload carries till, amount, and asset; a raw invoice carries
  // only its amount, so the till name stays unknown for those.
  // The till label is read from the public till record, best
  // effort, a failed lookup leaves the amount showing.
  const payPreviewRunRef = useRef(0)
  useEffect(() => {
    const text = payInvoiceText.trim()
    if (text.length === 0) {
      setPayPreview(null)
      return
    }
    try {
      const payload = parseQrPayload(text)
      setPayPreview({
        amountBaseUnits: payload.amountBaseUnits,
        assetCode: payload.asset.code,
        tillId: payload.tillId,
        tillLabel: null,
      })
      const run = ++payPreviewRunRef.current
      void client
        .getTillPublic(payload.tillId)
        .then((till) => {
          if (payPreviewRunRef.current !== run) return
          setPayPreview((current) =>
            current !== null && current.tillId === payload.tillId ? { ...current, tillLabel: till.label } : current,
          )
        })
        .catch(() => {
          // The label stays unknown; the amount still shows.
        })
      return
    } catch {
      // Not a payload; try the raw invoice below.
    }
    if (tenant === null) {
      setPayPreview(null)
      return
    }
    try {
      const parsed = tenantClient(tenant.tenantId).parseInvoice(text)
      if (parsed.amount === null) {
        setPayPreview(null)
        return
      }
      setPayPreview({ amountBaseUnits: parsed.amount.toString(), assetCode: RVD_ASSET.code, tillId: null, tillLabel: null })
    } catch {
      setPayPreview(null)
    }
  }, [payInvoiceText, tenant])

  // Elapsed time while a payment is in flight, ticking once a
  // second from the tap. The named waiting state appears at once;
  // the timeout state below appears at 60 seconds.
  useEffect(() => {
    if (payFlight === null) return
    setPayElapsedSeconds(Math.floor((Date.now() - payFlight.startedAt) / 1000))
    const timer = window.setInterval(() => {
      setPayElapsedSeconds(Math.floor((Date.now() - payFlight.startedAt) / 1000))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [payFlight])
  const payTimedOut = payFlight !== null && payElapsedSeconds >= 60

  // Restore after unlock, register, or backup import. The stored
  // receiving addresses are rebound from a fresh configuration
  // first, and the credential is checked and refreshed next, both
  // BEFORE any signer sync: creating the tenant client starts
  // background recovery, and listing channels syncs, both with
  // the stored credential and addresses, and syncing with a
  // stale signer closed the channel in the sweep, while a backup
  // restored against old addresses cannot reach the receiving
  // service at all. The rebind runs before the refresh because
  // registration refuses a configuration whose address differs
  // from the stored one. When either step fails, the restore
  // waits instead: it does not sync, it keeps the stored
  // addresses, and it does not report "no channel open". Returns
  // whether the restore ran or is waiting on the check.
  async function restoreAfterUnlock(tenantId: string): Promise<'ready' | 'credential-wait'> {
    try {
      const addressesChanged = await rebindReceivingAddresses(tenantId)
      await refreshCredentialBeforeSync(tenantId)
      if (addressesChanged) restartTenantTransport(tenantId)
      setCredentialWait(null)
      setCredentialTenantId(null)
      // The tenant label is re-read after the refresh, in this
      // same visit: the snapshot taken before the restore still
      // reads "Needs a refresh" after a refresh that just
      // succeeded, and a returning user is not told their
      // keys still need one until reload.
      const tenants = await listLspTenants()
      const current = tenants.find((item) => item.tenantId === tenantId)
      if (current) setTenant(current)
    } catch (caught: unknown) {
      setCredentialWait(lspRefusalCopy(caught))
      setCredentialTenantId(tenantId)
      return 'credential-wait'
    }
    const live = tenantClient(tenantId)
    setChannels(await live.listChannels())
    setPayments(await listAppHeldPayments(tenantId))
    await reconcileAppHeldSaleLinks(tenantId)
    // A payment that landed before this visit and was never
    // recorded is recorded now, so the shared record catches up
    // with the channel instead of losing the payment.
    const recorded = await recordPaidAppHeldLinks(tenantId)
    if (recorded.some((item) => item.outcome === 'recorded')) {
      setMessage('A payment that landed before this visit was recorded, and the supplier share follows the agreed terms.')
      // The channel has synced past that payment, so the backup on
      // file is refreshed to the settled state. A failed refresh
      // never touches the recorded payment: the screen names it
      // with a manual export path instead.
      for (const item of recorded) {
        if (item.outcome !== 'recorded') continue
        const link = await getAppHeldSaleLink(item.saleId)
        if (link === null) continue
        const refreshed = await refreshAutoBackup(link.operationId)
        if (refreshed.ok) {
          setAutoBackup(await readAutoBackup())
          setAutoBackupFailed(null)
        } else {
          setAutoBackupFailed(
            'A payment that landed before this visit was recorded, but the backup could not be refreshed. Create one from Backup below.',
          )
        }
      }
    } else if (recorded.some((item) => item.outcome === 'retry-later' || item.outcome === 'mismatch')) {
      setMessage('A payment that landed before this visit could not be recorded yet. Open the sale to try again.')
    }
    if (unsubscribeRef.current) unsubscribeRef.current()
    unsubscribeRef.current = subscribeToAppHeldPayments(tenantId, watchPayments, watchChannels)
    return 'ready'
  }

  // "Check again" after a failed credential refresh: the restore
  // runs again from the credential check, not from a sync.
  async function retryCredentialRefresh() {
    if (credentialTenantId === null) return
    setBusy(true)
    setError(null)
    try {
      const outcome = await restoreAfterUnlock(credentialTenantId)
      if (outcome === 'ready') {
        await loadWallet(config)
        setMessage('Your keys are checked and your channel is open on this device again.')
      }
    } catch (caught: unknown) {
      setError(lspRefusalCopy(caught))
    } finally {
      setBusy(false)
    }
  }

  async function loadWallet(nextConfig: LspNetworkConfig | null) {
    try {
      const wallet = await fundingWalletForConfig(nextConfig)
      walletRef.current = wallet
      setFundingAmount(wallet.fundingAmountBaseUnits())
      setWalletInfo(await wallet.balances())
    } catch {
      setFundingAmount(null)
      setWalletInfo(null)
    }
  }

  async function unlock(event: FormEvent) {
    event.preventDefault()
    if (password.length < 8) {
      setError('Use a password of at least 8 characters. You will need it on every device that opens these channel keys.')
      return
    }
    if (isFirstSetup && password !== passwordRepeat) {
      setError('The two passwords do not match. Type the same password twice.')
      return
    }
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      setStoragePassword(password)
      // Touching storage opens it with the password, or creates it
      // on first use. A wrong password refuses here, before any
      // channel work runs.
      const tenants = await listLspTenants()
      let nextConfig: LspNetworkConfig | null = null
      try {
        nextConfig = await client.getLspConfig()
        setConfig(nextConfig)
        setConfigNote(null)
      } catch (caught: unknown) {
        setConfig(null)
        setConfigNote(
          caught instanceof ServiceError
            ? caught.message
            : 'The receiving service could not be reached. Balances and channel work wait until it answers.',
        )
      }
      setUnlocked(true)
      // The password has done its work: it leaves the screen now,
      // and this device is marked as set up, so the next unlock
      // asks for it once.
      setPassword('')
      setPasswordRepeat('')
      setIsFirstSetup(false)
      try {
        window.localStorage.setItem('rovlo.lsp.storageCreated', '1')
      } catch {
        // A browser that blocks storage still runs the app for this visit.
      }
      if (tenants.length > 0) {
        setTenant(tenants[0])
        const outcome = await restoreAfterUnlock(tenants[0].tenantId)
        if (outcome === 'credential-wait') {
          setMessage(
            'Your keys are open, but they need a check before your channel can be read. Check again under Channel below.',
          )
        } else {
          setMessage('Your keys are open on this device. Your channel and payments are below.')
        }
      } else {
        setMessage('Your keys are open on this device. Set up receiving below.')
      }
      await loadWallet(nextConfig)
    } catch (caught: unknown) {
      setError(lspRefusalCopy(caught))
      forgetStoragePassword()
    } finally {
      setBusy(false)
    }
  }

  async function register() {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const info = await ensureTenant()
      setTenant(info)
      const outcome = await restoreAfterUnlock(info.tenantId)
      await refreshReceivingReadiness()
      setMessage(
        outcome === 'credential-wait'
          ? 'Receiving is set up for this shop, but your keys need a check before your channel can be read. Check again under Channel below.'
          : 'Receiving is set up for this shop. These keys belong to this shop only.',
      )
    } catch (caught: unknown) {
      setError(lspRefusalCopy(caught))
    } finally {
      setBusy(false)
    }
  }

  async function openChannel() {
    if (!tenant) return
    setBusy(true)
    setError(null)
    setMessage(null)
    setOpening({ stage: 0 })
    try {
      const fresh = await client.getLspConfig()
      setConfig(fresh)
      const wallet = await fundingWalletForConfig(fresh)
      walletRef.current = wallet
      const info = await wallet.balances()
      setWalletInfo(info)
      const fundingAmount = wallet.fundingAmountBaseUnits()
      setFundingAmount(fundingAmount)
      const live = tenantClient(tenant.tenantId)
      // An opening already in flight is resumed, not refused on
      // the funding balance: the funding was already spent on the
      // first attempt, so the wallet no longer holds the full
      // opening amount. The checks below apply only to a fresh
      // opening. The SDK still checks the funding and signs it
      // before anything moves.
      let resuming = false
      try {
        const existing = await live.listChannels()
        resuming = existing.some((channel) => !channel.ready && !channel.closed && !channel.failureReason)
      } catch {
        // The list could not be read, so the checks below still
        // run and the opening call reports what it finds.
      }
      if (!resuming) {
        const minCkb = BigInt(fresh.fundingTerms.minCkbFundingBaseUnits)
        if (info.ckbBalanceBaseUnits < minCkb) {
          setOpening({
            stage: 0,
            failed: `The wallet needs at least ${formatMoney(fresh.fundingTerms.minCkbFundingBaseUnits, { code: 'CKB', decimals: 8 })} of CKB before opening. It holds ${formatMoney(info.ckbBalanceBaseUnits.toString(), { code: 'CKB', decimals: 8 })} right now. Add CKB from the testnet faucet first.`,
          })
          setError(
            `The wallet needs at least ${formatMoney(fresh.fundingTerms.minCkbFundingBaseUnits, { code: 'CKB', decimals: 8 })} of CKB before opening. It holds ${formatMoney(info.ckbBalanceBaseUnits.toString(), { code: 'CKB', decimals: 8 })} right now. Add CKB from the testnet faucet first.`,
          )
          return
        }
        if (info.rvdBalanceBaseUnits < fundingAmount) {
          setOpening({
            stage: 0,
            failed: `Opening takes ${formatMoney(fundingAmount.toString(), RVD_ASSET)} from the wallet. It holds ${formatMoney(info.rvdBalanceBaseUnits.toString(), RVD_ASSET)} right now. Receive RVD to the wallet address above first.`,
          })
          setError(
            `Opening takes ${formatMoney(fundingAmount.toString(), RVD_ASSET)} from the wallet. It holds ${formatMoney(info.rvdBalanceBaseUnits.toString(), RVD_ASSET)} right now. Receive RVD to the wallet address above first.`,
          )
          return
        }
      }
      setOpening({ stage: 1 })
      setMessage('Opening your channel. This can take a while on testnet.')
      const beforeIds = new Set((await live.listChannels()).map((channel) => channel.operationId))
      setOpening({ stage: 2 })
      let opened: ChannelInfo
      try {
        // A fresh channel is asked for by name at both calls: this
        // action only shows when no ready channel exists, an
        // unfinished opening still resumes first inside the SDK,
        // and without the flag the call hands back the last
        // opening record, the closed channel, in the case that
        // matters, while the screen waits on a dead channel.
        opened = await live.openChannel({ wallet, newChannel: true })
      } catch (caught: unknown) {
        const text = caught instanceof Error ? caught.message : ''
        if (/capacity/i.test(text)) {
          // The funding cells were too small to carry the opening.
          // Gather the RVD into one cell with generous capacity and
          // try the opening once more, instead of showing the raw
          // error to the retailer. Before trying again, confirm the
          // first attempt created nothing: a channel it did create
          // is used as it stands, and no second opening is started.
          setMessage('Your RVD is being prepared before the opening is tried again.')
          await wallet.consolidateRvd()
          setMessage('Trying the opening again.')
          const after = await live.listChannels()
          const created = after.filter((channel) => !beforeIds.has(channel.operationId))
          if (created.length > 0) {
            setChannels(after)
            await refreshReceivingReadiness()
            setOpening(null)
            setMessage('Your channel did open after all, so no second opening was started.')
            return
          }
          opened = await live.openChannel({ wallet, newChannel: true })
        } else {
          throw caught
        }
      }
      setChannels(await live.listChannels())
      if (opened.needsWallet) {
        setOpening({ stage: 2, failed: 'The channel opening is waiting on the wallet. Check the wallet balances above and try again.' })
        setError('The channel opening is waiting on the wallet. Check the wallet balances above and try again.')
      } else if (opened.failureReason) {
        setOpening({ stage: 2, failed: 'The channel opening could not finish. Check your funding and try again.' })
        setError('The channel opening could not finish. Check your funding and try again.')
      } else if (opened.closed || /closed/i.test(opened.state)) {
        // With a fresh channel asked for by name this can
        // never fire. It stands so a returned closed record can
        // never again read as silent waiting.
        setOpening({ stage: 2, failed: 'That channel is closed. Try opening again to start a fresh channel.' })
        setError('That channel is closed. Try opening again to start a fresh channel.')
      } else if (opened.ready) {
        setOpening(null)
        setMessage('Your channel is open and ready. It starts with no room to receive. Make a first outgoing payment below, and the room grows by that amount.')
      } else {
        setOpening(null)
        setMessage('Your channel is still opening. This screen follows it.')
      }
      await refreshReceivingReadiness()
    } catch (caught: unknown) {
      const copy = lspRefusalCopy(caught)
      setOpening({ stage: 2, failed: copy })
      setError(copy)
    } finally {
      setBusy(false)
    }
  }


  async function createInvoice(event: FormEvent) {
    event.preventDefault()
    if (!tenant) return
    let amountBaseUnits: string
    try {
      amountBaseUnits = parseAmountToBaseUnits(invoiceAmount, RVD_ASSET)
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : 'That amount could not be used.')
      return
    }
    // The request goes on a channel whose own room covers the
    // amount, not simply the first ready channel. The per-channel
    // pick is the only capacity check: the total across channels
    // never stands in for one channel's room.
    const picked = pickInvoiceChannel(readyChannels, BigInt(amountBaseUnits))
    if (picked === null || !picked.channelId) {
      setError(
        `Room to receive is not enough for ${formatMoney(amountBaseUnits, RVD_ASSET)} right now. Make a first outgoing payment below first, and the room grows by that amount.`,
      )
      return
    }
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const created = await createAppHeldSaleInvoice(
        tenant.tenantId,
        picked.channelId,
        amountBaseUnits,
        invoiceSaleId.trim(),
      )
      setCreatedInvoice({ invoice: created.invoice, paymentHash: created.paymentHash, operationId: created.operationId })
      setPayments(await listAppHeldPayments(tenant.tenantId))
      setMessage('Payment request created from your channel. Show it to the customer. It counts as paid only when this side confirms it.')
    } catch (caught: unknown) {
      const text = caught instanceof Error ? caught.message : ''
      if (isUnfinishedPaymentConflict(caught)) {
        setError(
          'This payment request was refused because a previous payment is still unfinished. Resolve the unfinished payment above first, then try again.',
        )
        try {
          setPayments(await listAppHeldPayments(tenant.tenantId))
        } catch {
          // The resolve action reads the stored history again.
        }
      } else if (/NOT_READY|CONFLICT/i.test(text)) {
        setError('Another payment is still in flight on this channel. Wait for it to finish, then try again.')
      } else {
        setError(lspRefusalCopy(caught))
      }
    } finally {
      setBusy(false)
    }
  }

  // A fresh backup after a payment settles and the channel has
  // synced: the copy on file is never older than the last settled
  // payment. A failed refresh never touches the settled payment , 
  // the screen names it with a manual export path instead.
  async function refreshBackupAfterSettled(operationId: string) {
    const refreshed = await refreshAutoBackup(operationId)
    if (refreshed.ok) {
      setAutoBackup(await readAutoBackup())
      setAutoBackupFailed(null)
    } else {
      setAutoBackupFailed(
        'The backup could not be refreshed after this payment. Create one from Backup below.',
      )
    }
  }

  async function payFromChannel(event: FormEvent) {
    event.preventDefault()
    if (!tenant || readyChannels.length === 0) return
    setBusy(true)
    setError(null)
    setMessage(null)
    // The pasted text may be the payment payload copied from the
    // sale screen or a raw invoice: both read here, so text copied
    // from either screen pays. The payload carries the invoice
    // inside it; the raw invoice is used as typed.
    let invoiceText = payInvoiceText.trim()
    try {
      invoiceText = parseQrPayload(invoiceText).invoice
    } catch {
      // Not a payload; the raw invoice below is used as typed.
    }
    setPayFlight({ startedAt: Date.now() })
    setPayElapsedSeconds(0)
    try {
      const live = tenantClient(tenant.tenantId)
      // The most this payment may spend on fees is 1 RVD, from the
      // asset decimals. The invoice itself names the amount: the
      // payment goes out through a ready channel whose own local
      // balance covers the amount plus the fee, mirroring the
      // invoice channel pick, never the first ready channel
      // regardless of balance.
      const maxFee = 10n ** BigInt(RVD_ASSET.decimals)
      let parsed: { amount: bigint | null }
      try {
        parsed = live.parseInvoice(invoiceText)
      } catch {
        setError('That payment request could not be read. Check the invoice and try again.')
        setPayFlight(null)
        return
      }
      if (parsed.amount === null) {
        setError('That payment request names no fixed amount, so it cannot be paid from here. Ask for a payment request with a fixed amount.')
        setPayFlight(null)
        return
      }
      const picked = pickPayChannel(readyChannels, parsed.amount, maxFee)
      if (picked === null || picked.channelId === null) {
        setError(
          `No channel can pay ${formatMoney(parsed.amount.toString(), RVD_ASSET)} with the fee right now. Receive into a channel first, or pay a smaller amount.`,
        )
        setPayFlight(null)
        return
      }
      const paid = await live.payInvoice({
        channelId: picked.channelId,
        invoice: invoiceText,
        maxFee,
      })
      // The outcome is reported first: a refresh that fails
      // afterwards never masks a payment that went through.
      // The branches stay apart: Success with complete true is
      // sent, Failed is refused with its reason, and anything else
      // is still settling, the screen keeps following it instead
      // of saying nothing was sent. A payment still settling is
      // followed by its operation id, so the banner reaches
      // "Payment sent" when the payments list does.
      const sentCopy = 'Payment sent. The amount left this channel, so the room to receive grows by that amount.'
      if (paid.status === 'Success' && paid.complete) {
        setMessage(sentCopy)
        settlingPaymentRef.current = null
        setPayFlight(null)
        void refreshBackupAfterSettled(paid.operationId)
      } else if (paid.status === 'Failed') {
        setError(
          'The payment did not go through. Nothing was sent. Check the payment request and try again.',
        )
        settlingPaymentRef.current = null
        setPayFlight(null)
      } else {
        setMessage('The payment is still settling. This screen keeps following it.')
        settlingPaymentRef.current = paid.operationId
      }
      try {
        const refreshed = await listAppHeldPayments(tenant.tenantId)
        setPayments(refreshed)
        await refreshReceivingReadiness()
        const followed = settlingPaymentRef.current
        if (followed !== null) {
          const found = refreshed.find((item) => item.operationId === followed)
          if (found && appHeldPaymentWords(found) === 'Sent') {
            setMessage(sentCopy)
            settlingPaymentRef.current = null
            setPayFlight(null)
            void refreshBackupAfterSettled(followed)
          }
        }
      } catch {
        // Balances refresh on the next check; the payment
        // outcome above stands.
      }
    } catch (caught: unknown) {
      if (isUnfinishedPaymentConflict(caught)) {
        // Name the cause and the recovery: a previous payment is
        // still unfinished, and every new payment is refused
        // until it is resolved. The payments list is re-read so
        // the resolve action below shows for it.
        setError(
          'This payment was refused because a previous payment is still unfinished. Resolve it below first, then pay again. Nothing was sent for this attempt.',
        )
        try {
          setPayments(await listAppHeldPayments(tenant.tenantId))
        } catch {
          // The resolve action reads the stored history again.
        }
      } else {
        setError(lspRefusalCopy(caught))
      }
      setPayFlight(null)
    } finally {
      setBusy(false)
    }
  }

  // "Check again" after a payment has been confirming for a while:
  // re-read the channel state and report what it says, Sent,
  // failed, or still settling, instead of re-rendering the same
  // waiting state. It never sends a second payment.
  async function checkPaymentAgain() {
    if (!tenant) return
    setBusy(true)
    setError(null)
    try {
      const refreshed = await listAppHeldPayments(tenant.tenantId)
      setPayments(refreshed)
      await refreshReceivingReadiness()
      const outgoing = refreshed.filter((item) => item.direction === 'outgoing')
      const latest = outgoing.length > 0 ? outgoing[outgoing.length - 1] : null
      if (latest !== null && appHeldPaymentWords(latest) === 'Sent') {
        setMessage('Payment sent. The amount left this channel, so the room to receive grows by that amount.')
        settlingPaymentRef.current = null
        setPayFlight(null)
        void refreshBackupAfterSettled(latest.operationId)
      } else if (latest !== null && latest.status === 'Failed') {
        setError(
          'The payment did not go through. Nothing was sent. Check the payment request and try again.',
        )
        settlingPaymentRef.current = null
        setPayFlight(null)
      } else {
        setMessage(
          `Still confirming, ${payElapsedSeconds}s so far. Do not pay again. This screen keeps following it.`,
        )
      }
    } catch {
      setError('Your channel could not be read right now. Wait a short while and check again. Nothing was paid twice.')
    } finally {
      setBusy(false)
    }
  }

  // Resolve an unfinished payment on service evidence: the
  // receiving service is asked for its true state, and it is
  // finalized locally only when the service confirms it never
  // landed or has failed. Still in flight is reported plainly
  // and nothing changes. While one stands unfinished, every new
  // payment from this tenant is refused, so this is the way out
  // inside the app.
  async function resolveUnfinished() {
    if (!tenant) return
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const result = await resolveUnfinishedPayment(tenant.tenantId)
      setPayments(await listAppHeldPayments(tenant.tenantId))
      setChannels(await tenantClient(tenant.tenantId).listChannels())
      await refreshReceivingReadiness()
      if (result.outcome === 'finalized-failed') {
        setMessage(
          'The unfinished payment is resolved. It never landed, so it is marked failed here and nothing was sent for it. You can pay again.',
        )
        settlingPaymentRef.current = null
        setPayFlight(null)
      } else if (result.outcome === 'still-in-flight') {
        setMessage(
          'That payment is still on its way, so nothing was changed. Wait for it to finish, then check again. Do not pay it again meanwhile.',
        )
      } else if (result.outcome === 'landed') {
        setMessage('That payment did land, so it stands as sent and nothing was marked failed.')
        settlingPaymentRef.current = null
        setPayFlight(null)
      } else {
        setMessage('No unfinished payment stands in this history, so there is nothing to resolve.')
      }
    } catch (caught: unknown) {
      setError(
        'The unfinished payment could not be resolved right now. Nothing was changed. Check again in a short while.',
      )
    } finally {
      setBusy(false)
    }
  }

  // Re-read the channels from the node, for the lagging-channel
  // note below: the node may have caught up since the restore.
  async function recheckChannels() {
    if (!tenant) return
    setBusy(true)
    setError(null)
    try {
      setChannels(await tenantClient(tenant.tenantId).listChannels())
      setPayments(await listAppHeldPayments(tenant.tenantId))
      await refreshReceivingReadiness()
      setMessage('Channel checked again.')
    } catch (caught: unknown) {
      setError(lspRefusalCopy(caught))
    } finally {
      setBusy(false)
    }
  }

  async function exportBackup() {
    const pw = getStoragePassword()
    if (!pw) return
    setBusy(true)
    setError(null)
    try {
      const backup = await exportRovloBackup(pw)
      setBackupText(backup)
      setMessage('Backup created. Keep it somewhere safe, away from this device. Anyone with this backup and your password can open these channel keys.')
    } catch (caught: unknown) {
      setError('The backup could not be created. Try again.')
    } finally {
      setBusy(false)
    }
  }

  async function importBackup() {
    const pw = getStoragePassword()
    if (!pw || backupText.trim().length === 0) return
    setBusy(true)
    setError(null)
    setMessage(null)
    setRestoringBackup(true)
    // The restore waits on the channel reporting its state from
    // the node, which can take a while on testnet: the screen says
    // so instead of sitting busy with no words.
    setMessage('Restoring your backup. This can take a while on testnet.')
    try {
      await importRovloBackup(backupText.trim(), pw)
      const tenants = await listLspTenants()
      let outcome: 'ready' | 'credential-wait' = 'ready'
      if (tenants.length > 0) {
        setTenant(tenants[0])
        outcome = await restoreAfterUnlock(tenants[0].tenantId)
      }
      // The restore may have replaced the funding wallet key with
      // the backed-up one, so the wallet is read from storage
      // again instead of keeping the key this visit started with.
      await loadWallet(config)
      setMessage(
        outcome === 'credential-wait'
          ? 'Backup restored on this device, but your keys need a check before your channel can be read. Check again under Channel below.'
          : 'Backup restored on this device. Retire the old copy: lock it on the old device so the two copies never run side by side.',
      )
    } catch (caught: unknown) {
      // The raw error never reaches the screen: the refusal copy
      // names the failure in plain words with its recovery path.
      // Then the channel list is re-read, so the screen can say
      // whether the restore worked after all: if a channel is
      // listed above, the keys are back and this screen follows
      // them; if not, try the restore again.
      setError(lspRefusalCopy(caught))
      try {
        const tenants = await listLspTenants()
        if (tenants.length > 0) {
          setTenant(tenants[0])
          const listed = await tenantClient(tenants[0].tenantId).listChannels()
          setChannels(listed)
          if (listed.length > 0) {
            setMessage('Your channel is back, so the restore worked after all. This screen follows it now.')
          }
        }
      } catch {
        // The error above stands; the channel list stays as it is.
      }
    } finally {
      setRestoringBackup(false)
      setBusy(false)
    }
  }

  async function lockCopy() {
    // Locking clears the screen: the password fields, the backup
    // text, and the live payment and channel subscriptions go with
    // the storage password, and the receiving state itself closes.
    // The close is awaited before the unlock form appears, so the
    // form never sits live while the close is still settling.
    if (unsubscribeRef.current) {
      unsubscribeRef.current()
      unsubscribeRef.current = null
    }
    setPassword('')
    setPasswordRepeat('')
    setBackupText('')
    setCredentialWait(null)
    setCredentialTenantId(null)
    setAutoBackup(null)
    setAutoBackupFailed(null)
    setBusy(true)
    await closeLspState()
    setBusy(false)
    setUnlocked(false)
    setTenant(null)
    setChannels([])
    setPayments([])
    setWalletInfo(null)
    setFundingAmount(null)
    setCreatedInvoice(null)
    setMessage('This copy is locked. The keys stay stored on this device, closed, until the storage password opens them again.')
  }

  // A returning user with no keys bound on this device is most
  // likely here to restore a backup, so the Backup section comes
  // first for them, before Register and Open a channel. Anyone
  // else sees it in its usual place at the end.
  const backupFirst = tenant === null && !isFirstSetup
  const backupSection = (
    <article className="card" aria-label="Backup">
      <div className="lbl">Backup</div>
      <h3 style={{ fontSize: 20, fontWeight: 900, marginTop: 6 }}>Lose the phone. Keep the shop.</h3>
      <p className="recv-muted" style={{ marginTop: 8 }}>
        A backup moves these channel keys to another device. Keep the backup somewhere safe, away from this
        device. If you lose this device without a backup, you wait for on-chain settlement to get the funds back.
        Never run two copies of the same keys at once, and never restore an older copy over a newer one.
      </p>
      {autoBackup !== null && (
        <p role="status">
          A fresh backup was saved after the last payment settled,{' '}
          {new Date(autoBackup.createdAt).toLocaleString()}.{' '}
          <button type="button" className="quiet" onClick={() => setBackupText(autoBackup.text)}>
            Show backup
          </button>
        </p>
      )}
      {autoBackupFailed !== null && <p role="alert">{autoBackupFailed}</p>}
      {restoringBackup && <p role="status">Restoring your backup. This can take a while on testnet.</p>}
      <div className="recv-actions">
        <button type="button" className="recv-btn soft small" disabled={busy} onClick={() => void exportBackup()}>
          Create a backup
        </button>
        <button type="button" className="recv-btn soft small" disabled={busy || backupText.trim().length === 0} onClick={() => void importBackup()}>
          Restore this backup
        </button>
        <button type="button" className="recv-btn soft small" disabled={busy} onClick={lockCopy}>
          Lock this copy
        </button>
      </div>
      <div className="field">
        <label htmlFor="receiving-backup">Backup text</label>
        <textarea
          id="receiving-backup"
          name="receiving-backup"
          rows={4}
          value={backupText}
          onChange={(event) => setBackupText(event.target.value)}
        />
        <p className="hint">The backup is locked with your storage password. After moving to a new device, lock the old copy above.</p>
      </div>
    </article>
  )

  // Incoming shares, from the channel's own payment history: a
  // share counts in the hero only once this side confirms it paid.
  const incomingPayments = payments.filter((payment) => payment.direction === 'incoming')
  const receivedTotal = incomingPayments
    .filter((payment) => isAppHeldSalePaid(payment))
    .reduce((sum, payment) => sum + payment.amount, 0n)
  // The advance position: the first active relationship, or the
  // first one there is, on the shared record's own balances.
  const mainRelationship =
    relationships === null ? null : (relationships.find((item) => item.status === 'Active') ?? relationships[0] ?? null)
  const shareBps = mainRelationship?.terms.supplierShareBps ?? 0
  const sharePercent = shareBps / 100
  const fiveSale =
    mainRelationship === null
      ? null
      : fiveUnitExample({
          fundsToKeepBaseUnits: mainRelationship.terms.floatProtectionBaseUnits,
          supplierShareBps: shareBps,
          capBaseUnits: uncommittedBaseUnits(mainRelationship.balances),
          debtBaseUnits: mainRelationship.balances.advanceBalanceRemaining,
          decimals: RVD_ASSET.decimals,
        })
  const fiveSaleShare = fiveSale === null ? 0n : BigInt(fiveSale.supplierBaseUnits)
  const outstanding = mainRelationship === null ? 0n : BigInt(mainRelationship.balances.outstandingObligations)
  const salesToClear =
    fiveSaleShare > 0n && outstanding > 0n ? (outstanding + fiveSaleShare - 1n) / fiveSaleShare : 0n

  if (!unlocked) {
    return (
      <section className="recv1" aria-labelledby="receiving-title">
        <div className="card" style={{ maxWidth: 640 }}>
          <div className="lbl">Receiving</div>
          <h1 id="receiving-title">{isFirstSetup ? 'Set up receiving.' : 'Your keys are locked.'}</h1>
          {merchant && <p className="recv-muted" style={{ marginTop: 6 }}>{merchant.name}</p>}
          <p className="recv-muted" style={{ marginTop: 8 }}>
            {isFirstSetup
              ? 'Choose a password to lock your receiving keys on this device.'
              : 'Unlock with your password to read your channel and balances.'}
          </p>
          {message && <p role="status">{message}</p>}
          <form onSubmit={unlock}>
            <div className="field">
              <label htmlFor="receiving-password">Password</label>
              <input
                id="receiving-password"
                name="receiving-password"
                type="password"
                autoComplete={isFirstSetup ? 'new-password' : 'current-password'}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
              />
            </div>
            {isFirstSetup && (
              <div className="field">
                <label htmlFor="receiving-password-repeat">Type it again</label>
                <input
                  id="receiving-password-repeat"
                  name="receiving-password-repeat"
                  type="password"
                  autoComplete="new-password"
                  value={passwordRepeat}
                  onChange={(event) => setPasswordRepeat(event.target.value)}
                  required
                />
              </div>
            )}
            <button type="submit" className="recv-btn lime" disabled={busy}>
              {busy ? 'Opening…' : isFirstSetup ? 'Set up receiving' : 'Unlock'}
            </button>
          </form>
          {error && <p role="alert">{error}</p>}
          <p className="hint" style={{ marginTop: 16 }}>
            Keep a backup once your channel is open. Without one, if you lose this device you wait for
            settlement to get the funds back.
          </p>
        </div>
      </section>
    )
  }

  return (
    <section className="recv1" aria-labelledby="receiving-title">
      <div className="vhead">
        <div>
          <div className="lbl">Receiving</div>
          <h1 id="receiving-title">
            {firstReady
              ? capacity < 2000000000n
                ? 'Receiving is low, top up soon.'
                : 'Ready to receive sales.'
              : tenant === null
                ? 'Set up receiving.'
                : 'Open your channel.'}
          </h1>
          <p>
            {firstReady
              ? 'Your channel can receive the next sale.'
              : 'Open your channel, and sale payments land there.'}
          </p>
        </div>
        {firstReady && <span className="state ok">● Ready</span>}
      </div>
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      {configNote && <p role="alert">Receiving is not available right now. Sales still complete.</p>}
      {backupFirst && backupSection}
      <LiquidityPanel
        channels={channels}
        retailerState={restoring ? 'restoring' : 'known'}
        onRecheck={recheckChannels}
        onFund={() => setFundOpen(true)}
      />

      <article className="card" aria-label="Receiving wallet status">
        <div className="recv-wallet-head">
          <div>
            <h3>Your receiving wallet</h3>
            <p>
              This address sits behind your tills, separate from any wallet you connect. Fund it with{' '}
              <b>CKB</b> for receiving costs and <b>RVD</b> for the channel balance, then open the channel.
              Customers pay the till code, never this address.
            </p>
          </div>
          <span className={`tag ${firstReady ? 'settled' : 'waiting'}`}>
            {firstReady ? 'Channel open' : 'CKB testnet'}
          </span>
        </div>
        <div style={{ marginTop: 8 }}>
          {walletInfo !== null && (
            <div className="recv-kv">
              <span>Receiving address</span>
              <b className="mono">
                <ShortHash value={walletInfo.address} label="Wallet address" />{' '}
                <button
                  type="button"
                  className="quiet"
                  onClick={() => {
                    void navigator.clipboard?.writeText(walletInfo.address)
                    setMessage('Receiving address copied.')
                  }}
                >
                  Copy address
                </button>
                {publicConfig !== null && (
                  <>
                    {' '}
                    <a href={explorerAddressUrl(walletInfo.address) ?? undefined} target="_blank" rel="noreferrer">
                      View on explorer
                    </a>
                  </>
                )}
              </b>
            </div>
          )}
          <div className="recv-kv">
            <span>Channel</span>
            <b>{firstReady ? 'Ready' : channels.length > 0 ? 'Opening, not ready yet' : 'Not open yet. Fund first.'}</b>
          </div>
          {firstReady && (
            <div className="recv-kv">
              <span>Room to receive</span>
              <b>{receivableCapacityText(capacity, RVD_ASSET)}</b>
            </div>
          )}
          {walletInfo !== null && (
            <>
              <div className="recv-kv">
                <span>CKB balance</span>
                <b>{formatMoney(walletInfo.ckbBalanceBaseUnits.toString(), { code: 'CKB', decimals: 8 })}</b>
              </div>
              <div className="recv-kv">
                <span>RVD balance</span>
                <b>{formatMoney(walletInfo.rvdBalanceBaseUnits.toString(), RVD_ASSET)}</b>
              </div>
            </>
          )}
        </div>
        {walletInfo === null ? (
          <p className="recv-note">Wallet balances could not be read right now. Check your connection and try again.</p>
        ) : (
          <p className="recv-note">
            No wallet connected? You can still fund by sending testnet CKB from the faucet and RVD by transfer
            to the receiving address. Connecting a wallet just lets you fund from it directly.
          </p>
        )}
        <div className="recv-actions">
          <button type="button" className="recv-btn lime" onClick={() => setFundOpen(true)}>
            Fund channel
          </button>
          <WalletPill />
          <LinkWalletButton />
        </div>
      </article>
      {fundOpen && (
        <FundSheet receivingAddress={walletInfo?.address ?? null} onClose={() => setFundOpen(false)} />
      )}

      <div className="recv-seg" role="tablist" aria-label="Receiving">
        <button
          type="button"
          role="tab"
          aria-selected={receivingTab === 'incoming'}
          className={receivingTab === 'incoming' ? 'on' : ''}
          onClick={() => setReceivingTab('incoming')}
        >
          Incoming shares
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={receivingTab === 'position'}
          className={receivingTab === 'position' ? 'on' : ''}
          onClick={() => setReceivingTab('position')}
        >
          Advance position
        </button>
      </div>

      {receivingTab === 'incoming' ? (
        <>
          {incomingPayments.length === 0 ? (
            <div className="recv-empty">
              <div className="art" aria-hidden="true">
                <span>
                  <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M4 13l2.5-8h11L20 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" />
                    <path d="M4 13h5l1.5 2.5h3L15 13h5" />
                  </svg>
                </span>
              </div>
              <h3>Nothing received yet</h3>
              <p>
                This is the supplier's side of the split. When a sale settles, the supplier share lands here
                against the advance.
              </p>
              <a className="recv-btn lime" href="#/retailer/sale">
                Record a sale to see it land
              </a>
            </div>
          ) : (
            <>
              <div className="recv-hero">
                <div className="lab">Received through this channel</div>
                <div className="big">
                  {formatMoney(receivedTotal.toString(), RVD_ASSET).replace(/ RVD$/, '')} <small>RVD</small>
                </div>
                <p className="sub">
                  {mainRelationship !== null
                    ? `Paid back sale by sale at ${sharePercent}%, no chasing, no month-end invoice.`
                    : 'Paid back sale by sale, no chasing, no month-end invoice.'}
                </p>
              </div>
              <div className="recv-list">
                {incomingPayments.map((payment) => (
                  <div className="recv-row" key={payment.operationId}>
                    <span className="recv-avatar" aria-hidden="true">
                      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M4 13l2.5-8h11L20 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" />
                        <path d="M4 13h5l1.5 2.5h3L15 13h5" />
                      </svg>
                    </span>
                    <span className="grow">
                      <span className="title">+{formatMoney(payment.amount.toString(), RVD_ASSET)} received</span>
                      <span className="meta">
                        {appHeldPaymentWords(payment)}
                        {payment.paymentHash ? (
                          <>
                            {' · '}
                            <ShortHash value={payment.paymentHash} label="Payment" />
                          </>
                        ) : null}
                        {isAppHeldSalePaid(payment) ? ' · customer payment received' : ''}
                      </span>
                    </span>
                    <span className={`tag ${isAppHeldSalePaid(payment) ? 'settled' : 'waiting'}`}>
                      {isAppHeldSalePaid(payment) ? 'Settled' : 'Waiting to settle'}
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}

        </>
      ) : (
        <div className="card recv-position">
          <h3>Where the advance stands</h3>
          {relationshipsNote !== null ? (
            <p role="alert" style={{ marginTop: 12 }}>
              The advance position could not be read right now.
            </p>
          ) : relationships === null ? (
            <p className="recv-muted" style={{ marginTop: 12 }}>
              Reading the advance position from the shared record…
            </p>
          ) : mainRelationship === null ? (
            <p className="recv-muted" style={{ marginTop: 12 }}>
              No supplier relationship yet. Agree terms with a supplier first, and the advance position stands
              here.
            </p>
          ) : (
            <>
              <div style={{ marginTop: 12 }}>
                <div className="recv-kv">
                  <span>Advanced</span>
                  <b>{formatMoney(mainRelationship.balances.totalAdvancesConfirmed, RVD_ASSET)}</b>
                </div>
                <div className="recv-kv">
                  <span>Received back</span>
                  <b>{formatMoney(mainRelationship.balances.totalSettled, RVD_ASSET)}</b>
                </div>
                <div className="recv-kv">
                  <span>Still outstanding</span>
                  <b>{formatMoney(mainRelationship.balances.outstandingObligations, RVD_ASSET)}</b>
                </div>
                <div className="recv-kv">
                  <span>Share per sale</span>
                  <b>{sharePercent}%</b>
                </div>
                <div className="recv-kv">
                  <span>Funds to always keep</span>
                  <b>{formatMoney(mainRelationship.terms.floatProtectionBaseUnits, RVD_ASSET)}</b>
                </div>
                <div className="recv-kv">
                  <span>At 5 RVD a sale</span>
                  <b>
                    {fiveSale?.reason === 'protected'
                      ? 'Protected in full, 0 RVD back'
                      : fiveSale?.reason === 'nodebt'
                        ? 'Nothing owed, 0 RVD back'
                        : `${formatMoney(fiveSaleShare.toString(), RVD_ASSET)} back each time`}
                  </b>
                </div>
                <div className="recv-kv">
                  <span>Sales to clear</span>
                  <b>
                    {outstanding === 0n
                      ? 'Nothing outstanding'
                      : fiveSaleShare > 0n
                        ? `${salesToClear.toString()} more like that`
                        : 'Sales over Funds to always keep repay it'}
                  </b>
                </div>
              </div>
              <a className="recv-btn lime" style={{ marginTop: 20 }} href="#/retailer/sale">
                Record a 5 RVD sale
              </a>
            </>
          )}
        </div>
      )}

      {tenant === null && (
        <>
          <div className="recv-sec">
            <h2>Set up receiving</h2>
          </div>
          <article className="card">
            {restoring ? (
              <p>Restoring your keys from this device…</p>
            ) : (
              <>
                <p>Receiving is not set up for this shop on this device yet.</p>
                <button type="button" className="recv-btn lime" disabled={busy || config === null} onClick={() => void register()}>
                  {busy ? 'Setting up…' : 'Set up on this device'}
                </button>
                {config === null && <p className="hint">Setup waits until Rovlo answers. Reload the page to try again.</p>}
              </>
            )}
          </article>
        </>
      )}

      <div className="recv-sec">
        <h2>Channel</h2>
      </div>
      {credentialWait !== null ? (
        <div className="card wait-card" role="status">
          <p className="card-headline">Your keys need a check</p>
          <p>Nothing was changed, and your channel is untouched. Check again to read it.</p>
          <button type="button" className="recv-btn soft small" disabled={busy} onClick={() => void retryCredentialRefresh()}>
            {busy ? 'Checking…' : 'Check again'}
          </button>
        </div>
      ) : channels.length === 0 ? (
        <article className="card">
          <p>No channel is open yet.</p>
          <button type="button" className="recv-btn lime" disabled={busy || tenant === null || config === null} onClick={() => void openChannel()}>
            {busy ? 'Opening…' : fundingAmount !== null ? `Open a channel (${formatMoney(fundingAmount.toString(), RVD_ASSET)})` : 'Open a channel'}
          </button>
          <p className="hint">
            {fundingAmount !== null
              ? `Opening takes ${formatMoney(fundingAmount.toString(), RVD_ASSET)} from the wallet. The funding is checked before it is signed in this app, and your keys never leave this device.`
              : 'Opening takes the set amount from the wallet. The funding is checked before it is signed in this app, and your keys never leave this device.'}
          </p>
        </article>
      ) : (
        <ul className="recv-channels">
          {channels.map((channel) => (
            <li key={channel.operationId}>
              Channel {channel.ready && !channel.closed ? 'Ready' : channel.closed ? 'Closed' : 'Opening'}
              {channel.needsWallet ? '. Waiting on funding.' : ''}
              <br />
              Room to receive {formatMoney(channel.remoteBalance.toString(), RVD_ASSET)} · You can send{' '}
              {formatMoney(channel.localBalance.toString(), RVD_ASSET)}
            </li>
          ))}
        </ul>
      )}
      {channels.length > 0 && !firstReady && (
        <div className="recv-actions">
          <button type="button" className="recv-btn lime" disabled={busy} onClick={() => void openChannel()}>
            {busy ? 'Opening…' : 'Try opening again'}
          </button>
        </div>
      )}
      {laggingChannel !== undefined && (
        <div className="card" role="alert" style={{ marginTop: 18 }}>
          <h3>This channel needs a check</h3>
          <p className="recv-muted" style={{ marginTop: 8 }}>
            It cannot pay or take a payment request yet. Check again, or restore a backup made after the last
            payment settled.
          </p>
          <button type="button" className="recv-btn soft small" disabled={busy} onClick={() => void recheckChannels()}>
            {busy ? 'Checking…' : 'Check again'}
          </button>
        </div>
      )}

      <div className="recv-sec">
        <h2>Pay from this channel</h2>
      </div>
      <article className="card pay-start-card">
        <p className="eyebrow">First outgoing payment</p>
        <p className="card-headline">
          {firstReady
            ? `Channel ready, ${formatMoney(firstReady.localBalance.toString(), RVD_ASSET)} to pay with`
            : laggingChannel !== undefined
              ? 'Channel needs a check'
              : credentialWait !== null
                ? 'Your keys need a check'
                : 'No channel open yet'}
        </p>
        <p className="card-support">
          {firstReady
            ? `${receivableCapacityText(capacity, RVD_ASSET)} to receive. The room grows by the amount you pay out.`
            : laggingChannel !== undefined
              ? 'See Channel above. The channel cannot pay until the check passes.'
              : credentialWait !== null
                ? 'Check your keys under Channel above, then your channel reads again.'
                : 'Open a channel above first. The first payment goes out through it.'}
        </p>
        <p>
          Before the first sale, pay out of the channel once, for example, the first supplier repayment. The
          supplier repayment screen shows what is owed; the form below pays a supplier invoice straight from
          this channel.
        </p>
        <p>
          <a href="#/retailer/obligations">See what is owed</a>
        </p>
      </article>
      {firstReady ? (
        <article className="card">
          <p className="eyebrow">Payment code</p>
          <form onSubmit={payFromChannel}>
            <div className="field">
              <label htmlFor="receiving-pay-invoice">Payment code from the shop</label>
              <textarea
                id="receiving-pay-invoice"
                name="receiving-pay-invoice"
                rows={3}
                value={payInvoiceText}
                onChange={(event) => setPayInvoiceText(event.target.value)}
                required
              />
              {payPreview !== null && (
                <div className="check-card" role="status">
                  <p className="eyebrow">Check before you pay</p>
                  <dl className="receipt-rows">
                    <div className="receipt-row">
                      <span className="receipt-label">Pay</span>
                      <span className="receipt-value">
                        {formatMoney(payPreview.amountBaseUnits, { code: payPreview.assetCode, decimals: RVD_ASSET.decimals })}
                      </span>
                    </div>
                    <div className="receipt-row">
                      <span className="receipt-label">To</span>
                      <span className="receipt-value">
                        {payPreview.tillLabel ??
                          (payPreview.tillId !== null ? `Till ${payPreview.tillId}` : 'Till not named in this request')}
                      </span>
                    </div>
                  </dl>
                  {payPreview.tillId === null && (
                    <p className="card-support">
                      This payment request does not name the till, check the amount against the till before
                      paying.
                    </p>
                  )}
                </div>
              )}
              <p className="hint">
                Paste the payment request copied from the sale screen, or a raw invoice. The most this payment
                will spend on fees is {formatMoney((10n ** BigInt(RVD_ASSET.decimals)).toString(), RVD_ASSET)}. The
                payment is checked before it is sent.
              </p>
            </div>
            <button type="submit" className="recv-btn lime" disabled={busy || payInvoiceText.trim().length === 0}>
              {busy ? 'Paying…' : 'Pay from this channel'}
            </button>
          </form>
        </article>
      ) : laggingChannel !== undefined ? (
        <p className="hint">
          This channel needs a check. See Channel above instead of opening another one.
        </p>
      ) : credentialWait !== null ? (
        <p className="hint">
          Check your keys under Channel above. The payment form waits until your channel reads again.
        </p>
      ) : (
        <p className="hint">Open a channel above first. The first payment goes out through it.</p>
      )}
      {payFlight !== null && (
        <div className="card confirming-card" role="status">
          <p className="eyebrow">{payTimedOut ? 'Still confirming' : 'Payment confirming'}</p>
          <p className="figure-value">{payElapsedSeconds}s</p>
          <p>
            Waiting {payElapsedSeconds}s so far{payTimedOut ? '. The payment has not moved yet.' : ', this screen keeps following it.'}
          </p>
          {payTimedOut ? (
            <>
              <p>Still confirming, do not pay again.</p>
              <button type="button" className="recv-btn soft small" disabled={busy} onClick={() => void checkPaymentAgain()}>
                {busy ? 'Checking…' : 'Check again'}
              </button>
            </>
          ) : (
            <p>Do not pay again while this payment is in flight.</p>
          )}
        </div>
      )}

      {unfinishedPayments.length > 0 && (
        <div className="card wait-card" role="status">
          <p className="card-headline">A previous payment is still unfinished</p>
          <p>
            {unfinishedPayments.length === 1
              ? `One payment of ${formatMoney(unfinishedPayments[0].amount.toString(), RVD_ASSET)} is still unfinished in this history.`
              : `${unfinishedPayments.length} payments are still unfinished in this history.`}{' '}
            While one stands unfinished, every new payment from this channel is refused. Resolving checks it:
            it is marked failed here only if it never landed, and if it is still on its way, nothing changes.
          </p>
          <button type="button" className="recv-btn soft small" disabled={busy} onClick={() => void resolveUnfinished()}>
            {busy ? 'Resolving…' : 'Resolve unfinished payment'}
          </button>
        </div>
      )}

      <div className="recv-sec">
        <h2>Payment request from this channel</h2>
      </div>
      {firstReady ? (
        <article className="card">
          <form onSubmit={createInvoice}>
            <div className="field-row">
              <div className="field">
                <label htmlFor="receiving-amount">Amount (RVD)</label>
                <div className="amount-field">
                  <input
                    id="receiving-amount"
                    name="receiving-amount"
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    value={invoiceAmount}
                    onChange={(event) => setInvoiceAmount(event.target.value)}
                    required
                  />
                  <span className="amount-suffix" aria-hidden="true">RVD</span>
                </div>
              </div>
              <div className="field">
                <label htmlFor="receiving-sale">Sale ID (optional)</label>
                <input
                  id="receiving-sale"
                  name="receiving-sale"
                  type="text"
                  autoComplete="off"
                  value={invoiceSaleId}
                  onChange={(event) => setInvoiceSaleId(event.target.value)}
                />
              </div>
            </div>
            <button type="submit" className="recv-btn lime" disabled={busy}>
              {busy ? 'Creating…' : 'Create payment request'}
            </button>
          </form>
        </article>
      ) : laggingChannel !== undefined ? (
        <p className="hint">
          This channel needs a check. See Channel above instead of opening another one.
        </p>
      ) : (
        <p className="hint">Open a channel above first. The payment request comes from it.</p>
      )}
      {createdInvoice && (
        <div className="qr-box">
          <p className="figure-label">Payment request</p>
          <QrCode value={createdInvoice.invoice} />
          <dl className="kv" style={{ textAlign: 'left' }}>
            <dt>Payment</dt>
            <dd>
              <ShortHash value={createdInvoice.paymentHash} label="Payment" />
            </dd>
          </dl>
          <p className="qr-guide">Ask the customer to scan with their wallet.</p>
        </div>
      )}

      {!backupFirst && backupSection}
      {opening !== null && (
        <ProgressPopup
          title="Opening a channel"
          stages={(
            [
              'Checking the funding',
              'Signing in this app',
              'Waiting for the channel to open',
            ] as const
          ).map((label, index): ProgressStage => {
            if (opening.failed !== undefined) {
              return index === opening.stage
                ? { label, state: 'failed', detail: opening.failed }
                : index < opening.stage
                  ? { label, state: 'done' }
                  : { label, state: 'waiting' }
            }
            return index < opening.stage
              ? { label, state: 'done' }
              : index === opening.stage
                ? { label, state: 'running' }
                : { label, state: 'waiting' }
          })}
          failedAction={
            opening.failed !== undefined
              ? { label: 'Close', onClick: () => setOpening(null) }
              : undefined
          }
        />
      )}
      <TestnetNote />
    </section>
  )
}
