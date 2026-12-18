import { BrowserStorage, MemoryStorage, fiberlsp } from 'fiber-lsp-sdk'
import type {
  ChannelInfo,
  ConfirmationRequest,
  FiberLspClient,
  PaymentInfo,
  RegisterLspTenantParams,
  RegisterLspTenantResult,
  TenantInfo,
} from 'fiber-lsp-sdk'
import { validateCustomerLspRegistration, validateLspRegistrationExchange } from '../../contract/src/index.ts'
import type { CustomerLspRegistration, LspRegistration, LspRegistrationRequest, LspTenantStatus } from '../../contract/src/index.ts'
import { client } from './client'
import type { LspNetworkConfig as LspConfig } from './client'
import { chainProvider } from './chain'
import { RVD_ASSET } from './assets'
import { assetAutoAcceptAmount, buildFiberLspConfig, exportRovloBackup, importRovloBackup, isoToHexMs, pickPayChannel, toSdkScript } from './lsp'
import {
  NothingSentError,
  feeHeadroomBaseUnits,
  customerTenantMismatchWords,
  parseCustomerTenantMap,
  selectCustomerTenant,
  cannotStartPaymentWords,
  channelReadFailedWords,
  closeConfirmationAllowed,
  incompletePaymentAction,
  incompletePaymentWords,
  largestSettlingBalance,
  runBoundPaymentAttempts,
  legacyFundingMoveAllowed,
  pendingTenantAdoption,
  pollReadyChannels,
  storedFeeInvoiceUsable,
} from './paylink'
import type { CloseChannelIntent } from './paylink'
import { WALLET_KEY_RECORD, getFundingWallet } from './wallet'
import type { CustomerTenantIdentity } from './paylink'
import type { CccFundingWallet } from './wallet'
import { FUNDING_FEE_RATE, MAX_FUNDING_FEE_BASE_UNITS, MAX_WALLET_DEBIT_BASE_UNITS } from './wallet'

// The customer's own trial channel. It is kept apart from shop
// receiving in every way that matters: its own storage names
// (rovlo-trial-*), its own tenant, its own funding wallet, and a
// trial token in place of a merchant session. A shop signed in on
// the same device keeps its receiving keys untouched, and a
// customer with no account never touches them.
//
// The trial storage unlocks with a random secret made on this
// device and kept in local storage. There is no password step for
// a customer to forget; the channel holds trial RVD only, and the
// claimed RVD itself sits in the customer's own wallet until they
// sign it into the channel.

export const TRIAL_RVD_BASE_UNITS = 100n * 100000000n
export const TRIAL_SALE_BASE_UNITS = 5n * 100000000n

const TRIAL_SECRET_KEY = 'rovlo-trial-storage-secret'

function trialSecret(): string {
  try {
    const existing = window.localStorage.getItem(TRIAL_SECRET_KEY)
    if (existing && existing.length >= 32) return existing
    const bytes = new Uint8Array(32)
    crypto.getRandomValues(bytes)
    const secret = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    window.localStorage.setItem(TRIAL_SECRET_KEY, secret)
    return secret
  } catch {
    // Storage blocked: the trial still runs for this visit, but
    // the channel keys will not survive a refresh.
    return 'rovlo-trial-visit-only-secret'
  }
}

let trialLspStore: BrowserStorage | null = null
let trialAppStore: BrowserStorage | null = null
let trialManager: fiberlsp | null = null
let trialLatestConfig: LspConfig | null = null
const trialClients = new Map<string, FiberLspClient>()

export function trialLspStorage(): BrowserStorage {
  if (trialLspStore === null) {
    trialLspStore = new BrowserStorage({ name: 'rovlo-trial-lsp', onUnlock: () => trialSecret() })
  }
  return trialLspStore
}

export function trialAppStorage(): BrowserStorage {
  if (trialAppStore === null) {
    trialAppStore = new BrowserStorage({ name: 'rovlo-trial-app', onUnlock: () => trialSecret() })
  }
  return trialAppStore
}

// The one opening or payment this page has checked and is about
// to ask for. A customer pay link sets the exact ready amount it
// needs, or the exact bound payment request it read from the
// sale record, and the confirmation callback approves nothing
// else. With no intent set, the trial rules stand as before:
// exactly the trial amount, and a payment matching its invoice.
export interface CustomerConfirmIntent {
  fundingAmountBaseUnits?: bigint
  paymentHash?: string
  amountBaseUnits?: bigint
  closeChannels?: CloseChannelIntent[]
}

let confirmIntent: CustomerConfirmIntent | null = null

export function setCustomerConfirmIntent(intent: CustomerConfirmIntent | null): void {
  confirmIntent = intent
}

// The confirmation callback for the trial tenant. It approves one
// channel opening of exactly the amount this page asked for, one
// payment that matches its invoice amount inside the fee bounds
// and, when a bound payment is named, that payment alone, and
// signing for operations this page itself started. Anything else
// is refused, so a stray request can never move trial funds.
async function onTrialConfirm(request: ConfirmationRequest): Promise<boolean> {
  const maxPaymentFee = 10n ** BigInt(RVD_ASSET.decimals)
  if (request.kind === 'openChannel') {
    const terms = request.details.terms
    const expectedFunding = confirmIntent?.fundingAmountBaseUnits ?? TRIAL_RVD_BASE_UNITS
    if (terms.fundingAmount !== expectedFunding) return false
    if (terms.remoteFundingAmount !== 0n) return false
    if (terms.maxFundingFee < 0n || terms.maxFundingFee > MAX_FUNDING_FEE_BASE_UNITS) return false
    if (terms.maxWalletDebit < 0n || terms.maxWalletDebit > MAX_WALLET_DEBIT_BASE_UNITS) return false
    if (terms.fundingFeeRate < 0n || terms.fundingFeeRate > FUNDING_FEE_RATE) return false
    if (terms.commitmentFeeRate < 0n || terms.commitmentFeeRate > FUNDING_FEE_RATE) return false
    if (terms.closeFeeRate !== undefined && (terms.closeFeeRate < 0n || terms.closeFeeRate > FUNDING_FEE_RATE)) return false
    return true
  }
  if (request.kind === 'payInvoice') {
    const details = request.details
    if (details.amount <= 0n) return false
    if (details.invoice.amount === null) return false
    if (details.amount !== details.invoice.amount) return false
    if (confirmIntent?.paymentHash) {
      if (details.invoice.paymentHash.toLowerCase() !== confirmIntent.paymentHash.toLowerCase()) return false
    }
    if (confirmIntent?.amountBaseUnits !== undefined) {
      if (details.amount !== confirmIntent.amountBaseUnits) return false
    }
    if (details.feeBudget < 0n || details.feeBudget > maxPaymentFee) return false
    if (details.maxFeeRate < 0n || details.maxFeeRate > FUNDING_FEE_RATE) return false
    return true
  }
  if (request.kind === 'closeChannel') {
    return closeConfirmationAllowed(confirmIntent?.closeChannels ?? [], {
      tenantId: request.tenantId,
      channelId: request.channelId ?? null,
      feeBaseUnits: request.details.fee,
      localAmountBaseUnits: request.details.localAmount,
      remoteAmountBaseUnits: request.details.remoteAmount,
      shutdownScript: request.details.shutdownScript,
      udtTypeScript: request.details.udtTypeScript,
    })
  }
  if (request.kind === 'sign') return true
  return false
}

function trialLspManager(): fiberlsp {
  if (trialManager === null) {
    trialManager = new fiberlsp({
      storage: trialLspStorage(),
      chain: chainProvider(),
      onConfirm: onTrialConfirm,
      requestTimeoutMs: 45000,
    })
  }
  return trialManager
}

// The registration answer the SDK setup consumes. A shop or
// trial registration binds the tenant to a merchant; a customer
// registration binds it to the proved wallet. Both carry the
// same tenant status and access token.
interface TenantRegistrationAnswer {
  accessToken: string
  accessTokenExpiresAt: string
  tenant: LspTenantStatus
}

function toSdkTrialRegistration(registration: TenantRegistrationAnswer): RegisterLspTenantResult {
  const tenant = registration.tenant
  return {
    tenant: {
      tenant_id: tenant.tenantId as RegisterLspTenantResult['tenant']['tenant_id'],
      root_signer_pubkey: tenant.rootSignerPubkey,
      invoice_pubkey: tenant.invoicePubkey,
      channels: tenant.channels.map((channel) => ({
        channel_id: channel.channelId as RegisterLspTenantResult['tenant']['channels'][number]['channel_id'],
        funding_udt_type_script:
          channel.fundingUdtTypeScript === undefined ? null : toSdkScript(channel.fundingUdtTypeScript),
        online: channel.online,
      })),
      created_at: isoToHexMs(tenant.createdAt),
      runtime_status: tenant.runtimeStatus,
    },
    access_token: registration.accessToken,
    expires_at_ms: isoToHexMs(registration.accessTokenExpiresAt),
  }
}

// One trial registration at a time, the same order the shop
// receiving flow keeps: the latest token is current, so calls
// never race a replacement.
let trialRegistrationQueue: Promise<unknown> = Promise.resolve()

function runTrialSerialized<T>(work: () => Promise<T>): Promise<T> {
  const run = trialRegistrationQueue.then(work, work)
  trialRegistrationQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

export interface TrialChannelSetup {
  tenant: TenantInfo
  config: LspConfig
  wallet: CccFundingWallet
  fundingAddress: string
  minCkbBaseUnits: bigint
}

interface TenantApi {
  config: (token: string) => Promise<LspConfig>
  register: (
    token: string,
    body: LspRegistrationRequest,
  ) => Promise<LspRegistration | CustomerLspRegistration>
  customer: boolean
}

const customerTenantApi: TenantApi = {
  config: (token) => client.getCustomerLspConfig(token),
  register: (token, body) => client.registerCustomerLspTenant(token, body),
  customer: true,
}

// Set up (or resume) the customer tenant under its token and read
// the funding wallet the RVD moves into. The wallet funds exactly
// the amount named, never the shop template amount. The trial
// page names the full claim amount; a pay link names only what
// that sale needs ready, so a wallet holding more keeps the rest.
const CUSTOMER_TENANT_MAP_KEY = 'rovlo-customer-tenant-by-wallet'

function readCustomerTenantMap(): Record<string, string> {
  try {
    return parseCustomerTenantMap(window.localStorage.getItem(CUSTOMER_TENANT_MAP_KEY))
  } catch {
    return {}
  }
}

function rememberCustomerTenant(address: string, tenantId: string): void {
  try {
    const map = readCustomerTenantMap()
    map[address.toLowerCase()] = tenantId
    window.localStorage.setItem(CUSTOMER_TENANT_MAP_KEY, JSON.stringify(map))
  } catch {
    // The service binding still names the tenant next visit.
  }
}

async function ensureTenantWith(
  token: string,
  fundingAmountBaseUnits: bigint,
  api: TenantApi,
  identity?: CustomerTenantIdentity,
): Promise<TrialChannelSetup> {
  return runTrialSerialized(async () => {
    const config = await api.config(token)
    trialLatestConfig = config
    const autoAccept = assetAutoAcceptAmount(config, RVD_ASSET.code)
    // Manual acceptance is issued for the exact opening amount,
    // so an auto-accept amount below a 100 RVD sale plus its
    // exact fee headroom does not block the customer. The
    // service still checks the waiting opening amount, asset,
    // and zero remote contribution before accepting.
    const fiberLsp = buildFiberLspConfig(config, RVD_ASSET.code)
    const register = async (params: RegisterLspTenantParams): Promise<RegisterLspTenantResult> => {
      const request: LspRegistrationRequest = {
        rootSignerPubkey: params.root_signer_pubkey,
        requestId: params.request_id,
        signedAt: params.signed_at,
        signature: params.signature,
      }
      const registration = await api.register(token, request)
      // A customer registration names the wallet, not a
      // merchant, so it is checked against its own shape plus
      // the tenant identity this page presented.
      const problems = api.customer
        ? [
            ...validateCustomerLspRegistration(registration as CustomerLspRegistration),
            ...(registration.tenant?.rootSignerPubkey === request.rootSignerPubkey
              ? []
              : ['tenant rootSignerPubkey does not match the request']),
          ]
        : validateLspRegistrationExchange(request, registration)
      if (problems.length > 0) {
        throw new Error('The registration answer did not match the request that produced it, so it was refused. Nothing was stored.')
      }
      return toSdkTrialRegistration(registration)
    }
    const mgr = trialLspManager()
    const tenants = await mgr.listTenants()
    if (!api.customer || !identity) {
      // Every ready balance belongs to one proved wallet. There
      // is no shared customer tenant or shared funding record
      // for a caller without a wallet identity.
      throw new Error(customerTenantMismatchWords())
    }
    // Legacy ownership is decided from what this device held
    // before this visit registers or remembers anything. A
    // wallet registering for the first time after an upgrade
    // must never look bound because this same visit bound it.
    const mapBeforeVisit = readCustomerTenantMap()
    const mappedBeforeVisit = mapBeforeVisit[identity.address.toLowerCase()] ?? null
    const boundOnDeviceBeforeVisit =
      mappedBeforeVisit !== null &&
      tenants.some((entry) => entry.tenantId === mappedBeforeVisit)
    let tenant: TenantInfo
    {
      let selection = selectCustomerTenant(
        tenants.map((entry) => entry.tenantId),
        mappedBeforeVisit,
        identity.tenantId,
      )
      if (selection.kind === 'missing-local') {
        let pending: {
          address?: string
          startedAt?: number
          tenantIdsBefore?: string[]
        } | null = null
        try { pending = JSON.parse(window.localStorage.getItem('rovlo-customer-registration-pending') ?? 'null') } catch { pending = null }
        const known = new Set(Object.values(mapBeforeVisit))
        const unmapped = tenants
          .filter((entry) => !known.has(entry.tenantId))
          .map((entry) => entry.tenantId)
        const adopted = pendingTenantAdoption({
          markerAddress: typeof pending?.address === 'string' ? pending.address : null,
          markerStartedAtMs: typeof pending?.startedAt === 'number' ? pending.startedAt : null,
          markerTenantIdsBefore: Array.isArray(pending?.tenantIdsBefore)
            ? pending.tenantIdsBefore.filter((entry) => typeof entry === 'string')
            : null,
          address: identity.address,
          unmappedTenantIds: unmapped,
          nowMs: Date.now(),
        })
        if (adopted !== null && adopted === selection.tenantId) {
          selection = { kind: 'existing', tenantId: adopted }
          rememberCustomerTenant(identity.address, adopted)
        } else {
          throw new Error(customerTenantMismatchWords())
        }
      }
      if (selection.kind === 'register') {
        try {
          window.localStorage.setItem(
            'rovlo-customer-registration-pending',
            JSON.stringify({
              address: identity.address,
              startedAt: Date.now(),
              tenantIdsBefore: tenants.map((entry) => entry.tenantId),
            }),
          )
        } catch { /* Registration still runs this visit. */ }
        // A different wallet never inherits the first stored
        // tenant. Registering a new tenant preserves the old
        // wallet tenant and its ready channels on this device.
        // Each proved wallet gets its own funding wallet. A
        // second wallet can never spend the first wallet parked
        // RVD or CKB.
        tenant = await mgr.setup({ fiberLsp, registration: { register } })
      } else {
        tenant = await mgr.setup({ tenantId: selection.tenantId, fiberLsp, registration: { register } })
      }
      rememberCustomerTenant(identity.address, tenant.tenantId)
      try { window.localStorage.removeItem('rovlo-customer-registration-pending') } catch { /* Done. */ }
    }
    if (tenant.credentialStatus === 'refreshRequired') {
      const { params } = await mgr.beginRegistration({ tenantId: tenant.tenantId, fiberLsp })
      const result = await register(params)
      tenant = await mgr.finishRegistration(tenant.tenantId, result)
      trialClients.get(tenant.tenantId)?.credentialsChanged()
      rememberCustomerTenant(identity.address, tenant.tenantId)
    }
    const owner = identity.address.toLowerCase()
    const fundingRecordKey = `${WALLET_KEY_RECORD}/${owner}`
    {
      const storage = trialAppStorage()
      const own = await storage.get<string>(fundingRecordKey)
      const legacyOwner = await storage.get<string>(`${WALLET_KEY_RECORD}/owner`)
      const legacy = await storage.get<string>(WALLET_KEY_RECORD)
      if (legacy && !own) {
        if (
          legacyFundingMoveAllowed({
            owner,
            legacyOwner: legacyOwner ?? null,
            boundOnDeviceBeforeVisit,
          })
        ) {
          // Copy and retire the shared record in one commit:
          // the key is never in both places and never in
          // neither, and no later wallet can copy it again.
          await storage.commit([
            { key: fundingRecordKey, value: legacy, expected: null },
            { key: WALLET_KEY_RECORD, value: undefined, expected: legacy },
            {
              key: `${WALLET_KEY_RECORD}/owner`,
              value: undefined,
              expected: legacyOwner ?? null,
            },
          ])
        }
      } else if (legacy && own && legacy === own && legacyOwner?.toLowerCase() === owner) {
        // The same key already stands under this wallet. The
        // shared copy is retired so no other wallet can take it.
        await storage.commit([
          { key: WALLET_KEY_RECORD, value: undefined, expected: legacy },
          { key: `${WALLET_KEY_RECORD}/owner`, value: undefined, expected: legacyOwner },
        ]).catch(() => null)
      }
    }
    const wallet = await getFundingWallet(
      trialAppStorage(),
      autoAccept,
      toSdkScript(config.fundingTerms.defaultFundingLockScript),
      { fundingAmountBaseUnits, recordKey: fundingRecordKey },
    )
    return {
      tenant,
      config,
      wallet,
      fundingAddress: await wallet.address(),
      minCkbBaseUnits: BigInt(config.fundingTerms.minCkbFundingBaseUnits),
    }
  })
}

// The same tenant and storage as the trial channel, reached with
// the customer session token instead of a claim token, so a ready
// balance made earlier is found again on this device.
export async function ensureCustomerTenant(
  customerToken: string,
  fundingAmountBaseUnits: bigint,
  identity: CustomerTenantIdentity,
): Promise<TrialChannelSetup> {
  return ensureTenantWith(customerToken, fundingAmountBaseUnits, customerTenantApi, identity)
}

export function trialTenantClient(tenantId: string): FiberLspClient {
  const existing = trialClients.get(tenantId)
  if (existing) return existing
  const created = trialLspManager().createClient(tenantId)
  trialClients.set(tenantId, created)
  return created
}

const channelCache = new Map<string, { at: number; channels: ChannelInfo[] }>()

export async function listTrialChannels(tenantId: string): Promise<ChannelInfo[]> {
  const channels = await Promise.race([
    trialTenantClient(tenantId).listChannels(),
    new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error('ready balance read timed out')), 12000)
    }),
  ])
  channelCache.set(tenantId, { at: Date.now(), channels })
  return channels
}

export function readyTrialChannel(channels: ChannelInfo[]): ChannelInfo | null {
  return channels.find((channel) => channel.ready && !channel.closed) ?? null
}

export function trialChannelBalance(channels: ChannelInfo[]): bigint {
  return channels
    .filter((channel) => channel.ready && !channel.closed)
    .reduce((sum, channel) => sum + channel.localBalance, 0n)
}

// Open the trial channel from the funding wallet. An opening
// already in flight resumes inside the SDK; a fresh one is asked
// for by name so a closed record is never handed back as waiting.
export async function openTrialChannel(setup: TrialChannelSetup): Promise<ChannelInfo> {
  const live = trialTenantClient(setup.tenant.tenantId)
  return live.openChannel({ wallet: setup.wallet, newChannel: true })
}

// Follow the channel until it is ready to pay, calling back on
// every read so the page shows the opening state as it moves.
// Returns the ready channel, or the last channel seen when the
// wait runs out or the opening fails.
export async function pollTrialChannelReady(
  tenantId: string,
  onUpdate: (channels: ChannelInfo[]) => void,
  timeoutMs = 120000,
): Promise<ChannelInfo | null> {
  return pollReadyChannels(() => listTrialChannels(tenantId), onUpdate, { timeoutMs })
}

export interface BoundInvoiceCheck {
  amountBaseUnits: bigint
  invoicePaymentHash: string | null
  expiresAt: string | null
}

// Pay the one bound payment request behind a customer pay link.
// Before anything is sent, the request is read back and checked
// against the sale record: same amount, same payment hash, the
// RVD asset script, and expiry still ahead by a clear margin.
// Any mismatch stops here, before signing, with nothing sent.
// The confirmation callback is bound to this payment alone for
// the length of the call.
export async function payBoundInvoice(
  tenantId: string,
  invoice: string,
  check: BoundInvoiceCheck,
): Promise<PaymentInfo> {
  const live = trialTenantClient(tenantId)
  let parsed
  try {
    parsed = live.parseInvoice(invoice)
  } catch {
    throw new NothingSentError('That payment request could not be read. Nothing was sent.')
  }
  const maxFee = feeHeadroomBaseUnits(parsed.amount ?? 0n)
  if (parsed.amount === null || parsed.amount !== check.amountBaseUnits) {
    throw new NothingSentError('That payment request does not match the amount on this page. Nothing was sent.')
  }
  if (
    check.invoicePaymentHash !== null &&
    parsed.paymentHash.toLowerCase() !== check.invoicePaymentHash.toLowerCase()
  ) {
    throw new NothingSentError('That payment request does not match this sale. Nothing was sent.')
  }
  const script = RVD_ASSET.udtTypeScript
  if (
    script === undefined ||
    parsed.udtTypeScript === null ||
    parsed.udtTypeScript.code_hash.toLowerCase() !== script.codeHash.toLowerCase() ||
    parsed.udtTypeScript.hash_type !== script.hashType ||
    parsed.udtTypeScript.args.toLowerCase() !== script.args.toLowerCase()
  ) {
    throw new NothingSentError('That payment request is not for RVD. Nothing was sent.')
  }
  // The parsed expiry may be seconds or milliseconds depending on
  // the reader; a value before the year 5138 in milliseconds is
  // read as seconds.
  const invoiceExpiresMs =
    parsed.expiresAt > 0 ? (parsed.expiresAt < 100000000000 ? parsed.expiresAt * 1000 : parsed.expiresAt) : null
  const linkExpiresMs = check.expiresAt !== null ? Date.parse(check.expiresAt) : null
  const soonest = Math.min(
    invoiceExpiresMs ?? Number.POSITIVE_INFINITY,
    linkExpiresMs !== null && Number.isFinite(linkExpiresMs) ? linkExpiresMs : Number.POSITIVE_INFINITY,
  )
  if (Number.isFinite(soonest) && soonest - Date.now() < 60000) {
    throw new NothingSentError('This code is about to expire. Ask the shop for a new code. Nothing was sent.')
  }
  await resolveCustomerPayments(tenantId)
  // A ready balance read moments before Pay already listed the
  // channels. Reuse that pick inside a short window so the tap
  // does not pay a second channel read. If the balance starts
  // settling between that read and the send, the exact refusal
  // raised before sending syncs, reads fresh, picks again, and
  // tries the same bound payment with the same exact fee cap.
  // Any send error drops the cached pick, so no later tap reuses
  // a pick from before a refusal.
  const cached = channelCache.get(tenantId)
  const cachedPick =
    cached && Date.now() - cached.at < 30000
      ? pickPayChannel(cached.channels, parsed.amount, maxFee)
      : null
  setCustomerConfirmIntent({
    paymentHash: parsed.paymentHash,
    amountBaseUnits: check.amountBaseUnits,
  })
  try {
    return await runBoundPaymentAttempts({
      expiryMarginOk: () =>
        !Number.isFinite(soonest) || soonest - Date.now() >= 60000,
      onSendError: () => channelCache.delete(tenantId),
      prepare: async (attempt) => {
        if (attempt === 0 && cachedPick !== null && cachedPick.channelId !== null) {
          const channels = cached?.channels ?? []
          return {
            channelId: cachedPick.channelId,
            usedCachedPick: true,
            settlingBaseUnits: largestSettlingBalance(channels),
            cannotStartWords: cannotStartPaymentWords(channels, check.amountBaseUnits, maxFee),
          }
        }
        if (attempt > 0) {
          await resolveCustomerPayments(tenantId)
        }
        let channels: ChannelInfo[]
        try {
          channels = await listTrialChannels(tenantId)
        } catch (caught: unknown) {
          console.error('Ready balance read failed', caught)
          throw new NothingSentError(channelReadFailedWords())
        }
        const picked = pickPayChannel(channels, check.amountBaseUnits, maxFee)
        return {
          channelId: picked?.channelId ?? null,
          usedCachedPick: false,
          settlingBaseUnits: largestSettlingBalance(channels),
          cannotStartWords: cannotStartPaymentWords(channels, check.amountBaseUnits, maxFee),
        }
      },
      send: (channelId) =>
        live.payInvoice({
          channelId: channelId as `0x${string}`,
          invoice,
          maxFee,
          maxFeeRate: 5n,
        }),
    })
  } finally {
    setCustomerConfirmIntent(null)
  }
}


export type CustomerPaymentClass =
  | 'complete'
  | 'outgoing-pending'
  | 'incoming-pending'
  | 'failed-pending'
  | 'unknown-pending'

export function classifyCustomerPayment(payment: PaymentInfo): CustomerPaymentClass {
  if (payment.complete) return 'complete'
  if (payment.status === 'Failed') return 'failed-pending'
  if (payment.direction === 'outgoing') return 'outgoing-pending'
  if (payment.direction === 'incoming') return 'incoming-pending'
  return 'unknown-pending'
}

function invoiceExpiresAtMs(live: FiberLspClient, invoice: string | undefined): number | null {
  if (!invoice) return null
  try {
    const parsed = live.parseInvoice(invoice)
    if (!(parsed.expiresAt > 0)) return null
    return parsed.expiresAt < 100000000000 ? parsed.expiresAt * 1000 : parsed.expiresAt
  } catch {
    return null
  }
}

async function refreshCustomerPayments(tenantId: string): Promise<PaymentInfo[]> {
  const live = trialTenantClient(tenantId)
  const payments = await live.listPayments()
  for (const payment of payments) {
    if (!payment.complete && payment.paymentHash) {
      await live
        .getPayment({ paymentHash: payment.paymentHash, direction: payment.direction })
        .catch(() => null)
    }
  }
  return live.listPayments()
}

export interface ResolvedCustomerPayments {
  payments: PaymentInfo[]
  reusable: PaymentInfo | null
}

// Refresh unfinished local records once, classify what stands,
// and act on the class: a reusable open fee-cover invoice is
// returned as the resume path, an expired incoming invoice is
// refreshed so it can clear, and a record still settling is
// named plainly after a short bounded wait instead of a long
// flat wait inside the Pay tap. The payment library refuses a
// new operation over an unfinished record, so nothing new is
// sent over one.
export async function resolveCustomerPayments(
  tenantId: string,
  options: {
    timeoutMs?: number
    reusableFeeInvoice?: { channelId: string; amountBaseUnits: bigint } | null
  } = {},
): Promise<ResolvedCustomerPayments> {
  const live = trialTenantClient(tenantId)
  const timeoutMs = options.timeoutMs ?? 3000
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const payments = await refreshCustomerPayments(tenantId)
    const action = incompletePaymentAction(
      payments.map((payment) => ({
        direction: payment.direction,
        status: payment.status,
        complete: payment.complete,
        channelId: payment.channelId,
        amountBaseUnits: payment.amount,
        invoice: payment.invoice ?? null,
        invoiceExpiresAtMs: invoiceExpiresAtMs(live, payment.invoice),
      })),
      { nowMs: Date.now(), reusableFeeInvoice: options.reusableFeeInvoice ?? null },
    )
    if (action.kind === 'clear') return { payments, reusable: null }
    if (action.kind === 'reusable') {
      return { payments, reusable: payments[action.index] }
    }
    if (Date.now() >= deadline) {
      throw new NothingSentError(incompletePaymentWords(action.reason))
    }
    await new Promise((resolve) => window.setTimeout(resolve, 500))
  }
}

// One channel as the node reports its asset. A channel whose
// asset cannot be read is never closed on a guess.
export function channelIsRvd(channel: ChannelInfo): boolean {
  const raw = channel.raw as { funding_udt_type_script?: unknown } | undefined
  const script = raw?.funding_udt_type_script as
    | { code_hash?: unknown; hash_type?: unknown; args?: unknown }
    | null
    | undefined
  const expected = RVD_ASSET.udtTypeScript
  if (!script || expected === undefined) return false
  return (
    String(script.code_hash ?? '').toLowerCase() === expected.codeHash.toLowerCase() &&
    String(script.hash_type ?? '') === expected.hashType &&
    String(script.args ?? '').toLowerCase() === expected.args.toLowerCase()
  )
}

function closeIntentFor(setup: TrialChannelSetup, channel: ChannelInfo): CloseChannelIntent {
  const script = RVD_ASSET.udtTypeScript
  return {
    tenantId: setup.tenant.tenantId,
    channelId: channel.channelId as string,
    localAmountBaseUnits: channel.localBalance,
    shutdownScript: (() => {
      const lock = setup.wallet.lockScript()
      return { codeHash: lock.code_hash, hashType: lock.hash_type, args: lock.args }
    })(),
    udtTypeScript:
      script === undefined
        ? null
        : { codeHash: script.codeHash, hashType: script.hashType, args: script.args },
    maxFeeBaseUnits: MAX_FUNDING_FEE_BASE_UNITS,
  }
}

// Close one ready RVD channel under a bound confirmation: the
// exact tenant, channel, local amount, shutdown script, asset,
// and fee cap this page read. A balance that moved since the
// read refuses the close, and the caller re-reads before any
// second try.
export async function closeCustomerChannel(
  setup: TrialChannelSetup,
  channel: ChannelInfo,
): Promise<ChannelInfo> {
  if (!channel.channelId || !channel.ready || channel.closed || !channelIsRvd(channel)) {
    throw new Error('That ready balance cannot be gathered right now. Your RVD is safe.')
  }
  setCustomerConfirmIntent({ closeChannels: [closeIntentFor(setup, channel)] })
  try {
    const closed = await trialTenantClient(setup.tenant.tenantId).closeChannel(
      channel.channelId as `0x${string}`,
    )
    channelCache.delete(setup.tenant.tenantId)
    return closed
  } finally {
    setCustomerConfirmIntent(null)
  }
}

// Gather ready balances into the funding wallet so one new
// channel can carry the combined balance. The caller decides
// gathering is the only way the sale can start; this runs it:
// unfinished payments are classified first and never closed
// over, only ready RVD channels close, a channel already
// shutting down is waited on rather than closed again, and
// the gathered amount is proven by the funding balance rising
// by the ready total that closed.
export async function consolidateReadyChannels(
  setup: TrialChannelSetup,
  timeoutMs = 180000,
): Promise<bigint> {
  await resolveCustomerPayments(setup.tenant.tenantId, { timeoutMs: 3000 })
  let channels = await listTrialChannels(setup.tenant.tenantId)
  const ready = channels.filter(
    (channel) => channel.ready && !channel.closed && channel.channelId && channelIsRvd(channel),
  )
  const shuttingDown = channels.filter(
    (channel) => !channel.closed && channel.state === 'ShuttingDown' && channelIsRvd(channel),
  )
  if (ready.length === 0 && shuttingDown.length === 0) {
    return (await setup.wallet.balances()).rvdBalanceBaseUnits
  }
  const expected = [...ready, ...shuttingDown].reduce((sum, channel) => sum + channel.localBalance, 0n)
  const before = (await setup.wallet.balances()).rvdBalanceBaseUnits
  for (const channel of ready) {
    try {
      await closeCustomerChannel(setup, channel)
    } catch {
      // The balance may have moved since the read, which
      // refuses the bound close. Re-read once and close under
      // the fresh bound; a second refusal stops the gather
      // with the ready balance untouched.
      channels = await listTrialChannels(setup.tenant.tenantId)
      const fresh = channels.find(
        (entry) =>
          entry.channelId?.toLowerCase() === channel.channelId?.toLowerCase() &&
          entry.ready &&
          !entry.closed,
      )
      if (fresh) await closeCustomerChannel(setup, fresh)
    }
  }
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const funding = await setup.wallet.balances().catch(() => null)
    const list = await listTrialChannels(setup.tenant.tenantId).catch(() => [])
    const readyLeft = list.filter(
      (channel) => channel.ready && !channel.closed && channelIsRvd(channel),
    )
    if (
      funding &&
      funding.rvdBalanceBaseUnits >= before + expected &&
      readyLeft.length === 0
    ) {
      return funding.rvdBalanceBaseUnits
    }
    const stillOpen = list.filter(
      (channel) =>
        !channel.closed &&
        !channel.failureReason &&
        channelIsRvd(channel) &&
        (channel.ready || channel.state === 'ShuttingDown'),
    )
    if (stillOpen.length === 0 && funding && funding.rvdBalanceBaseUnits > before && expected === 0n) {
      return funding.rvdBalanceBaseUnits
    }
    if (Date.now() >= deadline) {
      if (stillOpen.length === 0 && funding && expected > 0n && funding.rvdBalanceBaseUnits > before && funding.rvdBalanceBaseUnits < before + expected) {
        throw new Error(
          'Only part of your ready balance has landed in the ready-balance wallet so far. Wait a short while and tap Make it ready to pay again.',
        )
      }
      throw new Error(
        'Your ready balances are being gathered into one. Wait a short while and tap Make it ready to pay again.',
      )
    }
    await new Promise((resolve) => window.setTimeout(resolve, 1000))
  }
}

// The channel that sent one bound payment, from the tenant
// payment record on this device. Used to return the Rovlo fee
// cover to the same channel that paid.
export async function findCustomerPayment(
  tenantId: string,
  paymentHash: string,
): Promise<PaymentInfo | null> {
  const live = trialTenantClient(tenantId)
  let payments = await live.listPayments()
  const found = payments.find(
    (payment) =>
      payment.direction === 'outgoing' &&
      (payment.paymentHash ?? '').toLowerCase() === paymentHash.toLowerCase(),
  )
  if (found && !found.complete && found.paymentHash) {
    await live.getPayment({ paymentHash: found.paymentHash, direction: 'outgoing' }).catch(() => null)
    payments = await live.listPayments()
  }
  return (
    payments.find(
      (payment) =>
        payment.direction === 'outgoing' &&
        (payment.paymentHash ?? '').toLowerCase() === paymentHash.toLowerCase(),
    ) ?? null
  )
}

// Close or wait out every other RVD channel that would block
// a fee-cover invoice on the channel that paid. Only ready
// RVD channels close, under the same bound confirmation. A
// channel still opening cannot close and is named plainly so
// the page resumes later instead of hanging. A channel
// already shutting down no longer blocks invoice creation.
export async function countExtraReadyChannels(
  setup: TrialChannelSetup,
  channelId: string,
): Promise<number> {
  const channels = await listTrialChannels(setup.tenant.tenantId)
  return channels.filter(
    (channel) =>
      channel.ready && !channel.closed && channel.channelId &&
      channel.channelId.toLowerCase() !== channelId.toLowerCase() && channelIsRvd(channel),
  ).length
}

async function clearExtraRvdChannels(
  setup: TrialChannelSetup,
  channelId: string,
): Promise<void> {
  let channels = await listTrialChannels(setup.tenant.tenantId)
  const extras = channels.filter(
    (channel) =>
      !channel.closed &&
      !channel.failureReason &&
      channel.channelId &&
      channel.channelId.toLowerCase() !== channelId.toLowerCase() &&
      channelIsRvd(channel),
  )
  const opening = extras.filter(
    (channel) => !channel.ready && channel.state !== 'ShuttingDown',
  )
  if (opening.length > 0) {
    throw new Error(
      'Another ready balance is still opening. Your fee cover will resume when it finishes.',
    )
  }
  for (const extra of extras.filter((channel) => channel.ready)) {
    try {
      await closeCustomerChannel(setup, extra)
    } catch {
      channels = await listTrialChannels(setup.tenant.tenantId)
      const fresh = channels.find(
        (entry) =>
          entry.channelId?.toLowerCase() === extra.channelId?.toLowerCase() &&
          entry.ready &&
          !entry.closed,
      )
      if (fresh) await closeCustomerChannel(setup, fresh).catch(() => null)
    }
  }
  if (extras.length === 0) return
  const deadline = Date.now() + 60000
  for (;;) {
    channels = await listTrialChannels(setup.tenant.tenantId).catch(() => channels)
    const blocking = channels.filter(
      (channel) =>
        !channel.closed &&
        !channel.failureReason &&
        channel.state !== 'ShuttingDown' &&
        channelIsRvd(channel),
    )
    if (blocking.length <= 1) return
    if (Date.now() >= deadline) {
      throw new Error('Another ready balance is still closing. Your fee cover will resume when it finishes.')
    }
    await new Promise((resolve) => window.setTimeout(resolve, 1000))
  }
}

// One invoice for the exact verified routing fee, on the same
// channel that paid the shop. Rovlo pays this invoice from its
// hub, so the fee lands back where it left and the customer
// net deduction is the shop amount only.
//
// Resume order matters: a stored invoice is checked for
// amount, channel, and expiry margin before reuse; an open
// incoming invoice already on this device is the resume path
// and is found before unfinished records are treated as
// blockers; extra RVD channels clear before any invoice,
// stored, reused, or fresh, is handed back to send.
export async function createFeeCoverInvoice(
  setup: TrialChannelSetup,
  channelId: string,
  feeBaseUnits: bigint,
  stored?: { invoice: string | null; channelId: string | null },
): Promise<PaymentInfo> {
  const tenantId = setup.tenant.tenantId
  const live = trialTenantClient(tenantId)
  const { reusable } = await resolveCustomerPayments(tenantId, {
    timeoutMs: 3000,
    reusableFeeInvoice: { channelId, amountBaseUnits: feeBaseUnits },
  })
  await clearExtraRvdChannels(setup, channelId)
  if (reusable?.invoice) return reusable
  if (stored?.invoice) {
    let amount: bigint | null = null
    let expiresAtMs: number | null = null
    let assetOk = false
    try {
      const parsed = live.parseInvoice(stored.invoice)
      amount = parsed.amount
      expiresAtMs =
        parsed.expiresAt > 0
          ? parsed.expiresAt < 100000000000
            ? parsed.expiresAt * 1000
            : parsed.expiresAt
          : null
      const script = RVD_ASSET.udtTypeScript
      assetOk =
        script !== undefined &&
        parsed.udtTypeScript !== null &&
        parsed.udtTypeScript.code_hash.toLowerCase() === script.codeHash.toLowerCase() &&
        parsed.udtTypeScript.hash_type === script.hashType &&
        parsed.udtTypeScript.args.toLowerCase() === script.args.toLowerCase()
    } catch {
      amount = null
    }
    if (
      assetOk &&
      storedFeeInvoiceUsable({
        invoiceAmountBaseUnits: amount,
        feeBaseUnits,
        invoiceExpiresAtMs: expiresAtMs,
        nowMs: Date.now(),
        storedChannelId: stored.channelId,
        channelId,
      })
    ) {
      return {
        tenantId,
        operationId: 'stored-fee-cover-invoice',
        channelId: channelId as `0x${string}`,
        paymentHash: null,
        direction: 'incoming',
        status: 'Open',
        complete: false,
        amount: feeBaseUnits,
        invoice: stored.invoice,
        version: 0,
      }
    }
  }
  return live.createInvoice({
    channelId: channelId as `0x${string}`,
    amount: feeBaseUnits,
    expirySeconds: 900,
  })
}

// Open a channel for the exact amount named in the setup. The
// confirmation callback is bound to that amount for the call.
export async function openCustomerChannel(setup: TrialChannelSetup): Promise<ChannelInfo> {
  setCustomerConfirmIntent({ fundingAmountBaseUnits: setup.wallet.fundingAmountBaseUnits() })
  try {
    return await openTrialChannel(setup)
  } finally {
    setCustomerConfirmIntent(null)
  }
}

export function latestTrialConfig(): LspConfig | null {
  return trialLatestConfig
}


// Recovery backup for one proved wallet only: its tenant
// record and root key, its funding key, and its tenant map
// entry. Another wallet tenant or funding key on this device
// never rides in this wallet backup, and an export with no
// tenant or no funding key to carry refuses plainly instead
// of claiming success.
export async function exportCustomerRecovery(password: string, address: string, provedAddress: string | null): Promise<string> {
  if (!provedAddress || provedAddress.toLowerCase() !== address.toLowerCase()) throw new Error('Prove this wallet is yours first, then make the recovery backup. Nothing changed.')
  if (password.length < 8) throw new Error('Use a recovery password of at least 8 characters.')
  const owner = address.toLowerCase()
  const tenantId = readCustomerTenantMap()[owner] ?? null
  if (!tenantId) {
    throw new Error(
      'This wallet has no ready balance set up on this device yet, so there is nothing to back up. Make your balance ready first.',
    )
  }
  const storage = trialAppStorage()
  let key = await storage.get<string>(`${WALLET_KEY_RECORD}/${owner}`)
  if (!key) {
    const legacyOwner = await storage.get<string>(`${WALLET_KEY_RECORD}/owner`)
    if (legacyOwner?.toLowerCase() === owner) {
      key = await storage.get<string>(WALLET_KEY_RECORD)
    }
  }
  if (!key) {
    throw new Error(
      'This wallet funding key is not on this device yet, so a backup would leave your ready balance behind. Make your balance ready first.',
    )
  }
  const sdkStorage = trialLspStorage()
  const record = await sdkStorage.get(`tenant/${tenantId}`)
  if (record === null || record === undefined) {
    throw new Error(
      'This wallet ready balance record is not on this device, so there is nothing complete to back up.',
    )
  }
  const root = await sdkStorage.getRootKey(tenantId)
  const scoped = new MemoryStorage()
  await scoped.commit(
    [{ key: `tenant/${tenantId}`, value: record, expected: null }],
    [{ tenantId, key: root }],
  )
  const extra: Record<string, unknown> = {
    [`${WALLET_KEY_RECORD}/${owner}`]: key,
    [CUSTOMER_TENANT_MAP_KEY]: { [owner]: tenantId },
  }
  return exportRovloBackup(password, scoped, storage, extra, {
    includeSharedRecords: false,
  })
}

// Restore only the connected wallet records from a backup.
// The backup must name this wallet in its tenant map; other
// wallet funding keys and tenant entries in an older backup
// are dropped before anything is written, and only this
// wallet tenant record is restored from the SDK part.
export async function recoveryOverwriteNames(address: string): Promise<string[]> {
  const owner = address.toLowerCase()
  const names: string[] = []
  const tenantId = readCustomerTenantMap()[owner]
  if (tenantId) {
    names.push('this wallet ready-balance record on this device')
    const record = await trialLspStorage().get(`tenant/${tenantId}`)
    if (record !== null && record !== undefined && !names.includes('this wallet ready-balance record on this device')) {
      names.push('this wallet ready-balance record on this device')
    }
  }
  const key = await trialAppStorage().get<string>(`${WALLET_KEY_RECORD}/${owner}`)
  const legacyOwner = await trialAppStorage().get<string>(`${WALLET_KEY_RECORD}/owner`)
  const legacyKey = legacyOwner?.toLowerCase() === owner
    ? await trialAppStorage().get<string>(WALLET_KEY_RECORD)
    : null
  if (key || legacyKey) names.push('this wallet funding key on this device')
  return names
}

export async function importCustomerRecovery(
  text: string,
  password: string,
  address: string,
  provedAddress: string | null,
): Promise<void> {
  if (!provedAddress || provedAddress.toLowerCase() !== address.toLowerCase()) {
    throw new Error('Prove this wallet is yours first, then import the recovery backup. Nothing was restored.')
  }
  const owner = address.toLowerCase()
  const appKeys = [
    `${WALLET_KEY_RECORD}/${owner}`,
    `${WALLET_KEY_RECORD}/owner`,
    WALLET_KEY_RECORD,
  ]
  let rollbackText: string
  let appSnapshot: Array<{ key: string; value: unknown }>
  let tenantMapSnapshot: string | null
  try {
    rollbackText = await trialLspStorage().exportBackup(password)
    appSnapshot = []
    for (const key of appKeys) {
      appSnapshot.push({ key, value: await trialAppStorage().get(key) })
    }
    tenantMapSnapshot = window.localStorage.getItem(CUSTOMER_TENANT_MAP_KEY)
  } catch {
    throw new Error('A safety copy of this device records could not be made, so nothing was imported. Tap Import recovery backup again in a short while.')
  }
  try {
    await importCustomerRecoveryInner(text, password, address)
  } catch (caught) {
    let rolled = await trialLspStorage().importBackup(rollbackText, password).then(() => true).catch(() => false)
    try {
      const changes = []
      for (const entry of appSnapshot) {
        const current = await trialAppStorage().get(entry.key)
        changes.push({ key: entry.key, value: entry.value ?? undefined, expected: current ?? null })
      }
      await trialAppStorage().commit(changes)
      if (tenantMapSnapshot === null) window.localStorage.removeItem(CUSTOMER_TENANT_MAP_KEY)
      else window.localStorage.setItem(CUSTOMER_TENANT_MAP_KEY, tenantMapSnapshot)
    } catch {
      rolled = false
    }
    trialClients.clear()
    channelCache.clear()
    if (!rolled) {
      throw new Error('That recovery backup could not be imported and the restore was partial. Your previous ready-balance record may have been replaced; import your last good backup.')
    }
    throw caught
  }
}

async function importCustomerRecoveryInner(
  text: string,
  password: string,
  address: string,
): Promise<void> {
  const owner = address.toLowerCase()
  let tenantId: string | null = null
  const records = await importRovloBackup(
    text,
    password,
    trialLspStorage(),
    trialAppStorage(),
    {
      get scopeTenantId() {
        return tenantId ?? undefined
      },
      transformAppRecords: (held) => {
        const map = held[CUSTOMER_TENANT_MAP_KEY]
        const entries =
          map && typeof map === 'object' && !Array.isArray(map)
            ? Object.entries(map as Record<string, unknown>)
            : []
        const own = entries.find(
          ([entryAddress, entryTenant]) =>
            entryAddress.toLowerCase() === owner &&
            typeof entryTenant === 'string' &&
            entryTenant.length > 0,
        )
        if (!own) {
          throw new Error(
            'That backup belongs to a different wallet. Connect the wallet it was made for. Nothing was restored.',
          )
        }
        tenantId = own[1] as string
        const kept: Record<string, unknown> = {
          [CUSTOMER_TENANT_MAP_KEY]: { [owner]: tenantId },
        }
        const ownKey = held[`${WALLET_KEY_RECORD}/${owner}`]
        if (typeof ownKey === 'string') {
          kept[`${WALLET_KEY_RECORD}/${owner}`] = ownKey
        } else if (
          typeof held[`${WALLET_KEY_RECORD}/owner`] === 'string' &&
          (held[`${WALLET_KEY_RECORD}/owner`] as string).toLowerCase() === owner &&
          typeof held[WALLET_KEY_RECORD] === 'string'
        ) {
          kept[`${WALLET_KEY_RECORD}/${owner}`] = held[WALLET_KEY_RECORD]
        }
        if (typeof kept[`${WALLET_KEY_RECORD}/${owner}`] !== 'string') {
          throw new Error(
            'That backup does not hold this wallet funding key, so it cannot restore the ready balance. Nothing was restored.',
          )
        }
        return kept
      },
    },
  )
  const map = records[CUSTOMER_TENANT_MAP_KEY]
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    try {
      const merged = { ...readCustomerTenantMap(), [owner]: tenantId as unknown as string }
      window.localStorage.setItem(CUSTOMER_TENANT_MAP_KEY, JSON.stringify(merged))
    } catch { /* The tenant records are restored either way. */ }
  }
  trialClients.clear()
  channelCache.clear()
}
