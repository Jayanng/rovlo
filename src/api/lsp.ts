import {
  BrowserStorage,
  FiberLspEvent,
  MemoryStorage,
  fiberlsp,
} from 'fiber-lsp-sdk'
import type {
  ChannelInfo,
  ConfirmationRequest,
  FiberLspClient,
  FiberLspConfig,
  Hex,
  PaymentInfo,
  RegisterLspTenantParams,
  RegisterLspTenantResult,
  Script as SdkScript,
  TenantInfo,
} from 'fiber-lsp-sdk'
import {
  validateLspNetworkConfig,
  validateLspRegistrationExchange,
} from '../../contract/src/index.ts'
import type {
  LspNetworkConfig,
  LspRegistration,
  LspRegistrationRequest,
  UdtTypeScript,
} from '../../contract/src/index.ts'
import { client, newIdempotencyKey, ServiceError } from './client'
import type { LspNetworkConfig as LspConfig, SaleView } from './client'
import type { Sale } from '../../contract/src/index.ts'
import { chainProvider } from './chain'
import { RVD_ASSET } from './assets'
import { getFundingWallet, WALLET_KEY_RECORD } from './wallet'
import { FUNDING_FEE_RATE, MAX_FUNDING_FEE_BASE_UNITS, MAX_WALLET_DEBIT_BASE_UNITS } from './wallet'
import type { CccFundingWallet } from './wallet'

// App-held receiving: the retailer app holds its own Fiber channel
// keys and opens channels through the hosted LSP node. The backend
// registers the retailer's tenant identity and serves the network
// values the app needs, so the app and the node never drift apart.
//
// Two version notes, recorded here rather than worked around: the
// installed SDK package is 0.1.1 while its SDK_VERSION reads
// "0.1.0", and the SDK README names an earlier Fiber v0.11 release
// candidate while the mesh runs a later one. Neither changes the
// calls below.

// ----------------------------------------------------------------
// Contract shapes to SDK shapes
// ----------------------------------------------------------------

export function toSdkScript(script: UdtTypeScript): SdkScript {
  return {
    code_hash: script.codeHash as SdkScript['code_hash'],
    hash_type: script.hashType as SdkScript['hash_type'],
    args: script.args as SdkScript['args'],
  }
}

function toSdkCellDep(dep: LspNetworkConfig['network']['fundingCellDeps'][number]) {
  return {
    out_point: {
      tx_hash: dep.outPoint.txHash as Hex,
      index: dep.outPoint.index as Hex,
    },
    dep_type: dep.depType,
  }
}

// An ISO timestamp to the hex milliseconds the SDK carries, by the
// proven formula: "0x" plus the parsed time in base 16. A timestamp
// that does not parse is refused instead of becoming 0xNaN.
export function isoToHexMs(iso: string): Hex {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) throw new Error('A timestamp could not be read, so the registration answer was refused.')
  return `0x${ms.toString(16)}` as Hex
}

// Build the SDK network object from a fresh configuration
// response. The commitment cell dep count comes from the chosen
// asset's own entry: RVD carries 3, native CKB carries the network
// count of 2. Using the native count for a UDT channel builds
// commitment transactions the node rejects, so the asset entry is
// the only source for a UDT channel. A configuration with no entry
// for the asset is refused outright instead of falling back.
export function buildFiberLspConfig(config: LspConfig, assetCode: string): FiberLspConfig {
  const network = config.network
  const asset = network.udtAssets.find((entry) => entry.code === assetCode)
  if (asset === undefined) {
    throw new Error(`The receiving service did not list ${assetCode} in its configuration, so no channel can be opened for it.`)
  }
  return {
    rpcUrl: config.rpcUrl,
    ...(config.wsUrl ? { wsUrl: config.wsUrl } : {}),
    nodePublicKey: config.nodePublicKey,
    network: {
      currency: network.currency,
      fundingLock: toSdkScript(network.fundingLock),
      commitmentLock: toSdkScript(network.commitmentLock),
      commitmentCellDeps: asset.commitmentCellDeps,
      epochDurationMs: network.epochDurationMs,
      minimumShutdownFee: BigInt(network.minimumShutdownFeeBaseUnits),
      fundingCellDeps: network.fundingCellDeps.map(toSdkCellDep),
    },
  }
}

export function assetAutoAcceptAmount(config: LspConfig, assetCode: string): bigint | null {
  const asset = config.network.udtAssets.find((entry) => entry.code === assetCode)
  if (asset === undefined) return null
  return BigInt(asset.autoAcceptAmountBaseUnits)
}

function toSdkRegistrationResult(registration: LspRegistration): RegisterLspTenantResult {
  const tenant = registration.tenant
  return {
    tenant: {
      tenant_id: tenant.tenantId as Hex,
      root_signer_pubkey: tenant.rootSignerPubkey,
      invoice_pubkey: tenant.invoicePubkey,
      channels: tenant.channels.map((channel) => ({
        channel_id: channel.channelId as Hex,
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

// ----------------------------------------------------------------
// Plain refusal copy for registration outcomes
// ----------------------------------------------------------------

export function lspRefusalCopy(error: unknown): string {
  if (error instanceof ServiceError) {
    if (error.status === 409 && error.detailsReason === 'merchant_tenant_mismatch') {
      return 'The saved channel keys do not match this merchant account. Restore the backup made on this account, or start fresh on this account — the keys from another account cannot be used here.'
    }
    if (error.status === 409 && error.detailsReason === 'tenant_already_bound') {
      return 'This wallet belongs to another account. Sign in with the account that first set up these channel keys.'
    }
    if (error.status === 400 && error.detailsReason === 'stale_signed_at') {
      return 'The signing time was out of date, so the request was refused. Signing again with the current time.'
    }
    if (error.status === 400 && error.detailsReason === 'duplicate_request') {
      return 'That signed request was already used. Signing a fresh one — the same signed request is never sent twice.'
    }
    if (error.status === 400 && error.detailsReason === 'registration_refused') {
      return 'The node refused this registration. Check the account and try again.'
    }
    if (error.status === 503 && error.retryable) {
      return 'The receiving service is not answering right now. Wait a short while and try again — registering again with the same identity is safe.'
    }
    return error.message
  }
  if (error instanceof Error) {
    // A backup restored after its signer finished a payment round
    // breaks with the node's raw nonce wording. The app says what
    // happened and what fixes it instead: the SDK offers no call
    // to re-publish a signer nonce on restore, and the backup
    // carries no nonce state to capture, so the recovery is a
    // backup made after the last payment settled, or a fresh
    // channel.
    if (/nonce was not published/i.test(error.message)) {
      return 'This backup was made before the last payment round finished, so the channel keys on this copy are out of step with the node. Restore a backup made after the last payment settled, or lock this copy and open a fresh channel.'
    }
    return error.message
  }
  return 'The receiving service could not be reached. Check your connection and try again.'
}

// ----------------------------------------------------------------
// Storage password, manager, and registration
// ----------------------------------------------------------------

// The password that unlocks the encrypted channel signing state.
// It lives in memory only, for this visit, and is never written to
// a log, a URL, or analytics. The Receiving screen asks for it
// before anything else touches the manager.
let storagePassword: string | null = null

export function setStoragePassword(password: string): void {
  storagePassword = password
}

export function hasStoragePassword(): boolean {
  return storagePassword !== null && storagePassword.length > 0
}

export function getStoragePassword(): string | null {
  return storagePassword
}

export function forgetStoragePassword(): void {
  storagePassword = null
}

let storage: BrowserStorage | null = null
let manager: fiberlsp | null = null
let latestConfig: LspConfig | null = null

export function lspStorage(): BrowserStorage {
  if (storage === null) {
    storage = new BrowserStorage({
      name: 'rovlo-lsp',
      onUnlock: () => {
        if (storagePassword === null || storagePassword.length === 0) {
          throw new Error('Set the storage password first.')
        }
        return storagePassword
      },
    })
  }
  return storage
}

// The app's own records live here, in a second storage under the
// same password, so the SDK storage holds tenant records only and
// its backup stays valid: the SDK backup refuses any record whose
// key does not start with `tenant/`, and the app records do not.
// The two records are the funding wallet key and the sale links.
let appStore: BrowserStorage | null = null

export function appStorage(): BrowserStorage {
  if (appStore === null) {
    appStore = new BrowserStorage({
      name: 'rovlo-app',
      onUnlock: () => {
        if (storagePassword === null || storagePassword.length === 0) {
          throw new Error('Set the storage password first.')
        }
        return storagePassword
      },
    })
  }
  return appStore
}

// Move one app record out of the SDK storage into the app storage,
// once, for devices set up before the move: the record is written
// to the app storage first, then removed from the SDK storage, so
// it is never in both places and never in neither. A device that
// already moved it, or never had it, is left alone. The funding
// wallet key matters most here: a device that already holds RVD
// under its key must keep that same key, or the RVD strands.
export async function migrateLegacyAppRecord(
  key: string,
  sdkStorage: BackupCapableStorage = lspStorage(),
  appStore: BackupCapableStorage = appStorage(),
): Promise<void> {
  try {
    const inApp = await appStore.get(key)
    if (inApp !== null && inApp !== undefined) return
    const legacy = await sdkStorage.get(key)
    if (legacy === null || legacy === undefined) return
    await appStore.commit([{ key, value: legacy, expected: null }])
    await sdkStorage.commit([{ key, value: undefined, expected: legacy }])
  } catch {
    // The record stays where it is; the next access tries again.
  }
}

// The confirmation callback the SDK calls before it acts. It
// returns true only for operations this app has checked against
// the live configuration and the bounds the wallet itself offers:
// a channel opening whose funding terms fit, a payment whose
// amount and fee fit their bounds, a close whose fee fits, and
// signing for operations the app itself started. Any other kind
// is refused.
async function onConfirm(request: ConfirmationRequest): Promise<boolean> {
  // One RVD in base units, from the asset decimals: the most any
  // single payment here may spend on fees.
  const maxPaymentFee = 10n ** BigInt(RVD_ASSET.decimals)
  if (request.kind === 'openChannel') {
    const terms = request.details.terms
    if (terms.fundingAmount <= 0n) return false
    if (terms.remoteFundingAmount !== 0n) return false
    if (terms.maxFundingFee < 0n || terms.maxFundingFee > MAX_FUNDING_FEE_BASE_UNITS) return false
    if (terms.maxWalletDebit < 0n || terms.maxWalletDebit > MAX_WALLET_DEBIT_BASE_UNITS) return false
    if (terms.fundingFeeRate < 0n || terms.fundingFeeRate > FUNDING_FEE_RATE) return false
    if (terms.commitmentFeeRate < 0n || terms.commitmentFeeRate > FUNDING_FEE_RATE) return false
    if (terms.closeFeeRate !== undefined && (terms.closeFeeRate < 0n || terms.closeFeeRate > FUNDING_FEE_RATE)) return false
    if (latestConfig !== null) {
      const autoAccept = assetAutoAcceptAmount(latestConfig, RVD_ASSET.code)
      if (autoAccept !== null && terms.fundingAmount > autoAccept) return false
    }
    return true
  }
  if (request.kind === 'payInvoice') {
    const details = request.details
    if (details.amount <= 0n) return false
    // An invoice with no fixed amount is refused: the amount would
    // come from nowhere the payer entered, so the payment could
    // take any amount under the fee cap. A fixed-amount invoice
    // must match the amount exactly.
    if (details.invoice.amount === null) return false
    if (details.amount !== details.invoice.amount) return false
    if (details.feeBudget < 0n || details.feeBudget > maxPaymentFee) return false
    if (details.maxFeeRate < 0n || details.maxFeeRate > FUNDING_FEE_RATE) return false
    return true
  }
  if (request.kind === 'keysend') {
    const details = request.details
    if (details.amount <= 0n) return false
    if (details.feeBudget < 0n || details.feeBudget > maxPaymentFee) return false
    return true
  }
  if (request.kind === 'closeChannel') {
    const fee = request.details.fee
    return fee >= 0n && fee <= MAX_FUNDING_FEE_BASE_UNITS
  }
  if (request.kind === 'sign') {
    // Signing for tenant operations the app itself started.
    return true
  }
  return false
}

// The live node names a missing payment session with its full
// session key, while the SDK recognises only the plain wording.
// Normalise that exact answer, and nothing else, so an unknown
// unfinished payment can be listed and resolved on the service
// evidence that it never landed.
export function recognizedMissingPaymentMessage(message: string): string | null {
  const match = /^InvalidParameter: Payment session not found: PaymentSessionKey \{ payment_hash: Hash256\((0x[0-9a-fA-F]{64})\), upstream_tlc_key: None \}$/.exec(message)
  return match === null ? null : `Payment session not found: ${match[1].toLowerCase()}`
}

const lspFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init)
  if (!response.ok) return response
  let method: unknown
  try {
    method = typeof init?.body === 'string' ? JSON.parse(init.body)?.method : undefined
  } catch {
    return response
  }
  if (method !== 'get_payment') return response
  const body = await response.clone().json().catch(() => null) as
    | { error?: { message?: unknown } }
    | null
  const message = body?.error?.message
  if (typeof message !== 'string') return response
  const recognized = recognizedMissingPaymentMessage(message)
  if (recognized === null || body === null || body.error === undefined) return response
  body.error.message = recognized
  return new Response(JSON.stringify(body), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

// The same exact answer also arrives over the WebSocket the SDK
// prefers when one is connected, so it is normalised there too.
// Only a get_payment answer carrying that exact wording changes;
// every other message passes through untouched.
function lspWebSocket(url: string, auth: { protocols: string[] }) {
  const socket = new WebSocket(url, auth.protocols)
  const methods = new Map<number, string>()
  const listeners = new Map<unknown, (event: MessageEvent) => void>()
  return {
    get readyState() {
      return socket.readyState
    },
    send(data: string) {
      try {
        const parsed = JSON.parse(data) as { id?: unknown; method?: unknown }
        if (typeof parsed.id === 'number' && typeof parsed.method === 'string') {
          methods.set(parsed.id, parsed.method)
        }
      } catch {
        // Not a request this wrapper needs to name.
      }
      socket.send(data)
    },
    close() {
      socket.close()
    },
    addEventListener(type: string, listener: (event: never) => void) {
      if (type !== 'message') {
        socket.addEventListener(type, listener as EventListener)
        return
      }
      const wrapped = (event: MessageEvent) => {
        let data: unknown = event.data
        try {
          const body = JSON.parse(String(event.data)) as {
            id?: unknown
            error?: { message?: unknown }
          }
          const method = typeof body.id === 'number' ? methods.get(body.id) : undefined
          if (typeof body.id === 'number') methods.delete(body.id)
          const message = body.error?.message
          if (method === 'get_payment' && typeof message === 'string' && body.error !== undefined) {
            const recognized = recognizedMissingPaymentMessage(message)
            if (recognized !== null) {
              body.error.message = recognized
              data = JSON.stringify(body)
            }
          }
        } catch {
          // Pass the original message through.
        }
        ;(listener as (event: MessageEvent) => void)(
          data === event.data ? event : new MessageEvent('message', { data }),
        )
      }
      listeners.set(listener, wrapped)
      socket.addEventListener('message', wrapped)
    },
    removeEventListener(type: string, listener: (event: never) => void) {
      const wrapped = listeners.get(listener)
      if (type === 'message' && wrapped !== undefined) {
        socket.removeEventListener('message', wrapped)
        listeners.delete(listener)
        return
      }
      socket.removeEventListener(type, listener as EventListener)
    },
  }
}

export function lspManager(): fiberlsp {
  if (manager === null) {
    manager = new fiberlsp({
      storage: lspStorage(),
      chain: chainProvider(),
      onConfirm,
      fetch: lspFetch,
      webSocketFactory: lspWebSocket,
      requestTimeoutMs: 180000,
    })
  }
  return manager
}

// One registration at a time: the latest token is current, and an
// earlier token may stop working at any time, so registration calls
// run in order and the current token is kept until the replacement
// response is stored.
let registrationQueue: Promise<unknown> = Promise.resolve()

function runSerialized<T>(work: () => Promise<T>): Promise<T> {
  const run = registrationQueue.then(work, work)
  registrationQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

// The register callback the manager calls: the signed request goes
// to the backend with the signed-in merchant session, the exchange
// is checked before the token is stored (a response naming a
// different identity than the one presented is refused), and the
// answer is converted to the SDK shape.
async function registerWithBackend(params: RegisterLspTenantParams): Promise<RegisterLspTenantResult> {
  const request: LspRegistrationRequest = {
    rootSignerPubkey: params.root_signer_pubkey,
    requestId: params.request_id,
    signedAt: params.signed_at,
    signature: params.signature,
  }
  const registration = await client.registerLspTenant(request)
  const problems = validateLspRegistrationExchange(request, registration)
  if (problems.length > 0) {
    throw new Error(
      'The registration answer did not match the request that produced it, so it was refused. Nothing was stored.',
    )
  }
  return toSdkRegistrationResult(registration)
}

// Fetch the configuration fresh, then set up (or resume) the tenant
// and return its info. A fresh configuration is fetched before each
// channel open, and before setup, because every value is generated
// from the running node on each call.
export async function ensureTenant(): Promise<TenantInfo> {
  return runSerialized(async () => {
    const config = await client.getLspConfig()
    latestConfig = config
    const fiberLsp = buildFiberLspConfig(config, RVD_ASSET.code)
    const mgr = lspManager()
    const tenants = await mgr.listTenants()
    if (tenants.length === 0) {
      return mgr.setup({ fiberLsp, registration: { register: registerWithBackend } })
    }
    const tenant = tenants[0]
    const info = await mgr.setup({
      tenantId: tenant.tenantId,
      fiberLsp,
      registration: { register: registerWithBackend },
    })
    if (info.credentialStatus === 'refreshRequired') {
      // The refresh runs inside this same serialized run: queuing
      // it again would wait on the run that is waiting for it.
      return refreshTenantCredentialInside(tenant.tenantId, fiberLsp)
    }
    return info
  })
}

// The credential refresh itself, with no queue of its own: the
// caller owns the serialized run, so a refresh from inside
// ensureTenant never re-enters the queue it already holds.
async function refreshTenantCredentialInside(tenantId: string, fiberLsp: FiberLspConfig): Promise<TenantInfo> {
  const mgr = lspManager()
  const { params } = await mgr.beginRegistration({ tenantId, fiberLsp })
  const result = await registerWithBackend(params)
  const info = await mgr.finishRegistration(tenantId, result)
  const live = tenantClients.get(tenantId)
  if (live) live.credentialsChanged()
  return info
}

// Refresh the credential for a known tenant, reusing the stored
// identity instead of creating a new one, then tell the live client
// to pick up the new credential.
export async function refreshTenantCredential(tenantId: string, fiberLsp?: FiberLspConfig): Promise<TenantInfo> {
  return runSerialized(async () => {
    let config = fiberLsp
    if (config === undefined) {
      const fresh = await client.getLspConfig()
      latestConfig = fresh
      config = buildFiberLspConfig(fresh, RVD_ASSET.code)
    }
    return refreshTenantCredentialInside(tenantId, config)
  })
}

export function latestLspConfig(): LspConfig | null {
  return latestConfig
}

// A returning tenant's credential, checked before any signer sync:
// creating a tenant client starts background recovery, and listing
// channels syncs — both with the stored credential. A credential
// the stored record marks refresh-required (or never registered)
// is refreshed through the tenant registration path first, keeping
// the same identity, because syncing with a stale signer closed
// the channel in the sweep. When the credential is fine, nothing
// is called and no backend round trip happens: the check reads the
// stored record only. Returns true when a refresh ran.
export async function refreshCredentialBeforeSync(tenantId: string): Promise<boolean> {
  const tenants = await lspManager().listTenants()
  const found = tenants.find((item) => item.tenantId === tenantId)
  if (!found) throw new Error('No channel keys are bound on this device yet.')
  if (found.credentialStatus === 'available') return false
  await refreshTenantCredential(tenantId)
  return true
}

// ----------------------------------------------------------------
// Receiving addresses and unfinished payments
// ----------------------------------------------------------------

// The stored tenant record, in the shape this file needs when it
// updates one field of it directly. The SDK manager refuses a
// changed rpcUrl through setup and registration (a tenant cannot
// change its LSP or network), and its only address call changes
// the WebSocket transport alone, so rebinding the receiving
// addresses after a backup restore writes the record here, under
// the same tenant lock the SDK itself uses, with the revision
// moved forward exactly as an SDK save moves it. Only the two
// address fields change: identity, credential, signer state,
// channels, and payments are carried across untouched.
interface StoredTenantRecord {
  revision: number
  info: TenantInfo & { fiberLsp: FiberLspConfig }
  payments: Array<{ info: PaymentInfo; [key: string]: unknown }>
  [key: string]: unknown
}

function tenantRecordKey(tenantId: string): string {
  return `tenant/${tenantId}`
}

async function readStoredTenantRecord(tenantId: string): Promise<StoredTenantRecord> {
  const record = await lspStorage().get<StoredTenantRecord>(tenantRecordKey(tenantId))
  if (
    record === null ||
    typeof record.revision !== 'number' ||
    record.info?.tenantId !== tenantId ||
    record.info.fiberLsp === undefined ||
    !Array.isArray(record.payments)
  ) {
    throw new Error('No channel keys are bound on this device yet.')
  }
  return record
}

// Rebind the stored receiving addresses from a fresh /lsp/config
// read, before any signer sync. A backup carries the addresses
// that were live when it was made; restored on a new device, or
// after the service address changed, those addresses may no
// longer answer. The fresh config must be complete and must name
// the same receiving node on the same network: an empty, partial,
// or different-node config changes nothing and throws, so the
// caller keeps the stored addresses and shows its named waiting
// state. Returns whether the stored addresses changed.
export async function rebindReceivingAddresses(tenantId: string): Promise<boolean> {
  const fresh = await client.getLspConfig()
  if (validateLspNetworkConfig(fresh).length > 0) {
    throw new Error(
      'The receiving service sent an incomplete configuration, so the stored receiving addresses were kept as they are.',
    )
  }
  // Building the SDK shape proves the asset entry and network
  // values are present too, not only the address fields.
  const freshFiberLsp = buildFiberLspConfig(fresh, RVD_ASSET.code)
  const changed = await lspStorage().withLock(tenantRecordKey(tenantId), async () => {
    const record = await readStoredTenantRecord(tenantId)
    const stored = record.info.fiberLsp
    if (
      stored.nodePublicKey !== freshFiberLsp.nodePublicKey ||
      stored.network.currency !== freshFiberLsp.network.currency
    ) {
      throw new Error(
        'The receiving service now names a different node, so the stored receiving addresses were kept as they are.',
      )
    }
    if (stored.rpcUrl === freshFiberLsp.rpcUrl && stored.wsUrl === freshFiberLsp.wsUrl) {
      return false
    }
    const nextFiberLsp: FiberLspConfig = { ...stored, rpcUrl: freshFiberLsp.rpcUrl }
    if (freshFiberLsp.wsUrl !== undefined) {
      nextFiberLsp.wsUrl = freshFiberLsp.wsUrl
    } else {
      delete nextFiberLsp.wsUrl
    }
    const next: StoredTenantRecord = {
      ...record,
      revision: record.revision + 1,
      info: { ...record.info, fiberLsp: nextFiberLsp, updatedAt: Date.now() },
    }
    await lspStorage().commit([
      { key: tenantRecordKey(tenantId), value: next, expected: record },
    ])
    return true
  })
  latestConfig = fresh
  return changed
}

// Drop a live tenant client's transport after its stored
// addresses changed, so its next round connects to the fresh
// addresses instead of holding a socket to the old ones. The
// caller runs this only after the credential check, so the
// recovery it schedules never syncs with a stale credential.
export function restartTenantTransport(tenantId: string): void {
  tenantClients.get(tenantId)?.credentialsChanged()
}

// Payments as stored on this device, read without creating a
// tenant client: creating one starts background recovery and
// signer sync, which must wait for the address rebind and the
// credential check. A screen that only needs to know whether an
// unfinished payment exists reads the stored record instead.
export async function listStoredPayments(tenantId: string): Promise<PaymentInfo[]> {
  const record = await readStoredTenantRecord(tenantId)
  return record.payments.map((payment) => payment.info)
}

// An outgoing payment the service still reports as in flight and
// this device has not finished reconciling. While one exists,
// the SDK refuses every new payment or invoice for the tenant
// with a conflict, so the screens name it and offer the resolve
// action below.
export function unfinishedInflightPayments(payments: PaymentInfo[]): PaymentInfo[] {
  return payments.filter(
    (payment) => payment.direction === 'outgoing' && payment.status === 'Inflight' && !payment.complete,
  )
}

// The conflict the SDK raises while an earlier payment or invoice
// is still unfinished: every new payment is refused until that
// one is resolved. Screens match on it to name the cause and the
// recovery instead of showing a plain failure.
export function isUnfinishedPaymentConflict(error: unknown): boolean {
  const text = error instanceof Error ? error.message : ''
  return /resolve the existing payment or invoice/i.test(text)
}

export type ResolveUnfinishedOutcome =
  | { outcome: 'finalized-failed'; payment: PaymentInfo }
  | { outcome: 'still-in-flight'; payment: PaymentInfo }
  | { outcome: 'landed'; payment: PaymentInfo }
  | { outcome: 'none' }

// Resolve one unfinished payment on service evidence alone. The
// addresses are rebound and the credential checked first, in the
// restore order, so the service read never syncs with a stale
// signer or a dead address. The service is then asked for the
// payment's true state through the SDK client, which reconciles
// what it finds: a payment the service reports Failed is
// finalized locally as Failed, and a payment the service has no
// record of at all never landed, so it is finalized the same
// way. A payment the service still reports in flight is left
// exactly as stored and reported plainly. A payment that landed
// is reported as landed and never marked failed. The SDK offers
// no finalize call, so the local marking writes the stored
// record under the tenant lock, revision forward, after
// re-checking inside the lock that the payment is still the
// unfinished one the service evidence was read for.
export async function resolveUnfinishedPayment(tenantId: string): Promise<ResolveUnfinishedOutcome> {
  const stored = unfinishedInflightPayments(await listStoredPayments(tenantId))
  if (stored.length === 0) return { outcome: 'none' }
  const target = stored[0]
  if (target.paymentHash === null) {
    // No hash means the service cannot be asked about this
    // payment, so nothing is finalized on guesswork.
    return { outcome: 'still-in-flight', payment: target }
  }
  const addressesChanged = await rebindReceivingAddresses(tenantId)
  await refreshCredentialBeforeSync(tenantId)
  if (addressesChanged) restartTenantTransport(tenantId)
  const live = tenantClient(tenantId)
  const reported = await live.getPayment({
    paymentHash: target.paymentHash,
    direction: 'outgoing',
  })
  if (reported !== null && reported.status !== 'Failed') {
    if (reported.status === 'Success' || reported.status === 'Paid') {
      return { outcome: 'landed', payment: reported }
    }
    return { outcome: 'still-in-flight', payment: reported }
  }
  const reason =
    reported === null
      ? 'The receiving service has no record of this payment, so it never landed.'
      : (reported.failureReason ?? 'The receiving service reports this payment as failed.')
  const finalized = await lspStorage().withLock(tenantRecordKey(tenantId), async () => {
    const record = await readStoredTenantRecord(tenantId)
    const entry = record.payments.find((payment) => payment.info.operationId === target.operationId)
    if (entry === undefined) {
      throw new Error('That unfinished payment is no longer in the stored history.')
    }
    if (entry.info.complete || entry.info.status === 'Success' || entry.info.status === 'Paid') {
      return entry.info
    }
    const info: PaymentInfo = {
      ...entry.info,
      status: 'Failed',
      complete: true,
      failureReason: reason,
      version: entry.info.version + 1,
    }
    const next: StoredTenantRecord = {
      ...record,
      revision: record.revision + 1,
      info: { ...record.info, updatedAt: Date.now() },
      payments: record.payments.map((payment) =>
        payment.info.operationId === target.operationId ? { ...payment, info } : payment,
      ),
    }
    await lspStorage().commit([
      { key: tenantRecordKey(tenantId), value: next, expected: record },
    ])
    return info
  })
  if (finalized.status === 'Success' || finalized.status === 'Paid') {
    return { outcome: 'landed', payment: finalized }
  }
  return { outcome: 'finalized-failed', payment: finalized }
}

// ----------------------------------------------------------------
// Automatic backup refresh
// ----------------------------------------------------------------

// The newest backup, refreshed on its own after a payment settles:
// the copy on file is never older than the last settled payment,
// so restoring it never lands a signer a round behind. One record
// in the app storage, under the same password as the keys — it is
// never part of the envelope itself, so it cannot recurse into a
// backup.
const AUTO_BACKUP_KEY = 'rovlo.autoBackup.v1'

export interface AutoBackupRecord {
  text: string
  createdAt: string
  operationId: string
}

// Operation ids already refreshed this visit, so a settled payment
// the screen polls every two seconds exports once, not on every
// check.
const autoBackupRefreshed = new Set<string>()

export async function readAutoBackup(): Promise<AutoBackupRecord | null> {
  try {
    return (await appStorage().get<AutoBackupRecord>(AUTO_BACKUP_KEY)) ?? null
  } catch {
    return null
  }
}

// Export a fresh backup after a payment settles and the channel
// has synced. A failed export never touches the payment: the
// payment still reads settled, and the caller names the missed
// refresh with a manual export path instead.
export async function refreshAutoBackup(
  operationId: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (autoBackupRefreshed.has(operationId)) return { ok: true }
  const password = getStoragePassword()
  if (password === null) {
    return {
      ok: false,
      reason: 'The storage password is not open on this device, so the backup could not be refreshed.',
    }
  }
  try {
    const text = await exportRovloBackup(password)
    const existing = await appStorage().get<AutoBackupRecord>(AUTO_BACKUP_KEY)
    await appStorage().commit([
      {
        key: AUTO_BACKUP_KEY,
        value: { text, createdAt: new Date().toISOString(), operationId },
        expected: existing ?? null,
      },
    ])
    autoBackupRefreshed.add(operationId)
    return { ok: true }
  } catch (caught: unknown) {
    return {
      ok: false,
      reason: caught instanceof Error ? caught.message : 'The backup could not be refreshed.',
    }
  }
}

const tenantClients = new Map<string, FiberLspClient>()

export function tenantClient(tenantId: string): FiberLspClient {
  const existing = tenantClients.get(tenantId)
  if (existing) return existing
  const created = lspManager().createClient(tenantId)
  tenantClients.set(tenantId, created)
  return created
}

export async function listLspTenants(): Promise<TenantInfo[]> {
  return lspManager().listTenants()
}

// Close the receiving state on sign-out and on lock: stop every
// tenant client, close the storage handle, and drop the manager,
// the storage handle, the cached readiness, the latest
// configuration, and the storage password. Sign-in stays as built
// — the next visit rebuilds each of these lazily — but nothing
// from the signed-out visit keeps running or stays readable.
export async function closeLspState(): Promise<void> {
  const ids = [...tenantClients.keys()]
  tenantClients.clear()
  if (manager !== null) {
    const closing = manager
    await Promise.all(ids.map((id) => closing.cleanup(id).catch(() => undefined)))
  }
  manager = null
  if (storage !== null) {
    const closing = storage
    storage = null
    await closing.close().catch(() => undefined)
  }
  if (appStore !== null) {
    const closing = appStore
    appStore = null
    await closing.close().catch(() => undefined)
  }
  cachedReadiness = null
  latestConfig = null
  forgetStoragePassword()
}

// The funding wallet for the live configuration: the funding amount
// it offers stays within the node's auto-accept amount for RVD,
// and the lock the receiving service funds from comes from the
// served configuration, so funding verification accepts the
// service's CKB contribution on a UDT channel. Without a
// configuration, the template amount stands and the screen says so,
// and only the wallet lock is accepted.
export async function fundingWalletForConfig(config: LspConfig | null): Promise<CccFundingWallet> {
  await migrateLegacyAppRecord(WALLET_KEY_RECORD)
  return getFundingWallet(
    appStorage(),
    config === null ? null : assetAutoAcceptAmount(config, RVD_ASSET.code),
    config === null ? null : toSdkScript(config.fundingTerms.defaultFundingLockScript),
  )
}

// ----------------------------------------------------------------
// Receiving readiness
// ----------------------------------------------------------------

export type ReceivingReadiness =
  | { state: 'unavailable'; detail: string }
  | { state: 'not-set-up'; detail: string }
  | { state: 'no-channel'; detail: string; tenantId: string }
  | {
      state: 'ready'
      tenantId: string
      channelId: Hex
      capacityBaseUnits: bigint
      channels: ChannelInfo[]
    }

let cachedReadiness: ReceivingReadiness | null = null

export function getCachedReadiness(): ReceivingReadiness | null {
  return cachedReadiness
}

// Receivable capacity is the remote balance of the ready channels:
// the amount the retailer can receive right now, in base units.
export function receivableCapacity(channels: ChannelInfo[]): bigint {
  return channels
    .filter((channel) => channel.ready && !channel.closed)
    .reduce((sum, channel) => sum + channel.remoteBalance, 0n)
}

// The channel an invoice goes on: a ready channel whose own
// remote balance covers the amount, smallest sufficient first so
// a larger channel stays free for a larger sale. Null when no
// single channel can take the amount — the total across channels
// never stands in for one channel's room.
export function pickInvoiceChannel(channels: ChannelInfo[], amountBaseUnits: bigint): ChannelInfo | null {
  const fitting = channels
    .filter((channel) => channel.ready && !channel.closed && channel.remoteBalance >= amountBaseUnits)
    .sort((a, b) => (a.remoteBalance < b.remoteBalance ? -1 : a.remoteBalance > b.remoteBalance ? 1 : 0))
  return fitting[0] ?? null
}

export async function refreshReceivingReadiness(): Promise<ReceivingReadiness> {
  if (!hasStoragePassword()) {
    cachedReadiness = {
      state: 'not-set-up',
      detail: 'Set up app-held receiving first, with a storage password, on the Receiving screen.',
    }
    return cachedReadiness
  }
  try {
    const mgr = lspManager()
    const tenants = await mgr.listTenants()
    if (tenants.length === 0) {
      cachedReadiness = {
        state: 'not-set-up',
        detail: 'No channel keys exist on this device yet. Set them up on the Receiving screen.',
      }
      return cachedReadiness
    }
    const tenant = tenants[0]
    const live = tenantClient(tenant.tenantId)
    const channels = await live.listChannels()
    if (channels.length === 0) {
      cachedReadiness = {
        state: 'no-channel',
        detail: 'The channel keys are set up, but no channel is open yet. Open one on the Receiving screen.',
        tenantId: tenant.tenantId,
      }
      return cachedReadiness
    }
    const ready = channels.filter((channel) => channel.ready && !channel.closed)
    if (ready.length === 0) {
      cachedReadiness = {
        state: 'no-channel',
        detail: 'A channel is opening or waiting. Check its state on the Receiving screen.',
        tenantId: tenant.tenantId,
      }
      return cachedReadiness
    }
    cachedReadiness = {
      state: 'ready',
      tenantId: tenant.tenantId,
      channelId: ready[0].channelId as Hex,
      capacityBaseUnits: receivableCapacity(channels),
      channels,
    }
    return cachedReadiness
  } catch (caught: unknown) {
    const detail = lspRefusalCopy(caught)
    cachedReadiness = { state: 'unavailable', detail }
    return cachedReadiness
  }
}

// ----------------------------------------------------------------
// Sale payments: the paid rule, invoices, and the sale link
// ----------------------------------------------------------------

// A sale reads Paid only when the retailer side confirms Paid: the
// incoming payment record has direction incoming, status Paid, and
// complete true. A payer-side Success alone never marks a sale Paid,
// on this path or the backend path.
export function isAppHeldSalePaid(payment: PaymentInfo): boolean {
  return payment.direction === 'incoming' && payment.status === 'Paid' && payment.complete === true
}

// One shared wording for an app-held payment record, used on every
// screen that lists one: paid only on recipient-side confirmation,
// failed as a plain refusal, anything else a waiting wording. The
// raw SDK status never reaches the screen.
export function appHeldPaymentWords(payment: PaymentInfo): string {
  const failed = `Payment did not go through${payment.failureReason ? ` — ${payment.failureReason}` : ''}`
  if (payment.direction === 'outgoing') {
    if (payment.status === 'Success' && payment.complete) return 'Sent'
    if (payment.status === 'Failed') return failed
    return 'Still settling'
  }
  if (isAppHeldSalePaid(payment)) return 'Paid'
  if (payment.status === 'Failed') return failed
  return 'Waiting for payment'
}

// One shared wording for a channel state: the raw node state never
// reaches the screen.
export function channelStateWords(channel: ChannelInfo): string {
  if (channel.closed) return 'Closed'
  if (channel.ready) return 'Ready'
  const state = channel.state
  if (/opening|pending/i.test(state)) return 'Still opening'
  if (/waiting/i.test(state)) return 'Waiting'
  if (/fail/i.test(state)) return `Could not open${channel.failureReason ? ` — ${channel.failureReason}` : ''}`
  const words = state.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim()
  return words.length > 0 ? words.charAt(0).toUpperCase() + words.slice(1) : 'Still opening'
}

// The channel an outgoing payment goes out through: a ready channel
// whose own local balance covers the amount plus the fee, smallest
// sufficient first — mirroring the invoice channel pick. Never the
// first ready channel regardless of balance.
export function pickPayChannel(
  channels: ChannelInfo[],
  amountBaseUnits: bigint,
  maxFeeBaseUnits: bigint,
): ChannelInfo | null {
  const fitting = channels
    .filter(
      (channel) =>
        channel.ready && !channel.closed && channel.channelId !== null &&
        channel.localBalance >= amountBaseUnits + maxFeeBaseUnits,
    )
    .sort((a, b) => (a.localBalance < b.localBalance ? -1 : a.localBalance > b.localBalance ? 1 : 0))
  return fitting[0] ?? null
}

export function receivableCapacityText(capacityBaseUnits: bigint, asset: { code: string; decimals: number }): string {
  const scale = 10n ** BigInt(asset.decimals)
  const whole = capacityBaseUnits / scale
  const rest = capacityBaseUnits % scale
  const shown = rest === 0n ? whole.toString() : `${whole.toString()}.${rest.toString().padStart(asset.decimals, '0').replace(/0+$/, '')}`
  return `You can receive up to ${shown} ${asset.code}`
}

export interface AppHeldSaleLink {
  saleId: string
  operationId: string
  paymentHash: string | null
  invoice: string
  channelId: string
  createdAt: string
}

const SALE_LINKS_KEY = 'rovlo.appHeldSales.v1'

// Sale links live in the app's own storage, under the same
// password as the channel keys, so a backup carries them to the
// next device and a restored copy finds the same links. A read
// before unlock returns nothing instead of failing the screen.
async function readSaleLinks(): Promise<Record<string, AppHeldSaleLink>> {
  try {
    await migrateLegacyAppRecord(SALE_LINKS_KEY)
    const stored = await appStorage().get<Record<string, AppHeldSaleLink>>(SALE_LINKS_KEY)
    return stored ?? {}
  } catch {
    return {}
  }
}

async function writeSaleLinks(links: Record<string, AppHeldSaleLink>): Promise<void> {
  const existing = await appStorage().get<Record<string, AppHeldSaleLink>>(SALE_LINKS_KEY)
  await appStorage().commit([{ key: SALE_LINKS_KEY, value: links, expected: existing ?? null }])
}

export async function linkAppHeldSale(link: AppHeldSaleLink): Promise<void> {
  try {
    const links = await readSaleLinks()
    links[link.saleId] = link
    await writeSaleLinks(links)
  } catch {
    // A browser that blocks storage still runs the app for this visit.
  }
}

export async function getAppHeldSaleLink(saleId: string): Promise<AppHeldSaleLink | null> {
  return (await readSaleLinks())[saleId] ?? null
}

// After a backup restore, bring the stored links back in line with
// the live payments: a link whose live payment carries a payment
// hash takes that hash, so the link and the channel agree on the
// same payment. Links with no live payment stay as stored — a
// payment not yet listed is still waiting, not gone.
export async function reconcileAppHeldSaleLinks(tenantId: string): Promise<void> {
  try {
    const links = await readSaleLinks()
    const ids = Object.keys(links)
    if (ids.length === 0) return
    const payments = await listAppHeldPayments(tenantId)
    let changed = false
    for (const id of ids) {
      const link = links[id]
      const live = payments.find((item) => item.operationId === link.operationId)
      if (live?.paymentHash && live.paymentHash !== link.paymentHash) {
        links[id] = { ...link, paymentHash: live.paymentHash }
        changed = true
      }
    }
    if (changed) await writeSaleLinks(links)
  } catch {
    // The links stay as stored; the next restore tries again.
  }
}

// ----------------------------------------------------------------
// Backup: one envelope, two parts
// ----------------------------------------------------------------

// A backup is one envelope with two parts: the SDK backup, which
// carries the tenant records only, and the app records, locked
// with the same storage password on the app side. The SDK backup
// call refuses any record whose key does not start with `tenant/`,
// so the app part cannot go through it — it carries its own
// encryption instead. The envelope is versioned, so a future
// reader can tell which shape a backup text is.
const BACKUP_ENVELOPE_FORMAT = 'rovlo-backup'
const BACKUP_ENVELOPE_VERSION = 1
const APP_BACKUP_AAD = 'rovlo-backup/app/v1'
const APP_BACKUP_ITERATIONS = 600_000

// A storage that can carry a backup: the SDK storage and the app
// storage both qualify, and so does the SDK's in-memory storage,
// which is what the offline check uses.
interface BackupCapableStorage {
  get<T>(key: string): Promise<T | null>
  commit(changes: readonly { key: string; value?: unknown; expected?: unknown }[]): Promise<void>
  exportBackup(password: string): Promise<string>
  importBackup(backup: string, password: string): Promise<void>
}

const backupTextEncoder = new TextEncoder()
const backupTextDecoder = new TextDecoder('utf-8', { fatal: true })

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hexEncode(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function hexDecode(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) {
    throw new Error('That backup could not be read. Check the backup text and try again.')
  }
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

async function appBackupKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    backupTextEncoder.encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  )
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations: APP_BACKUP_ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

async function encryptAppBackup(
  password: string,
  plaintext: string,
): Promise<{ salt: string; iv: string; ciphertext: string }> {
  const salt = crypto.getRandomValues(new Uint8Array(32))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await appBackupKey(password, salt)
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: backupTextEncoder.encode(APP_BACKUP_AAD) },
    key,
    backupTextEncoder.encode(plaintext),
  )
  return { salt: hexEncode(salt), iv: hexEncode(iv), ciphertext: hexEncode(new Uint8Array(cipher)) }
}

async function decryptAppBackup(password: string, sealed: unknown): Promise<Record<string, unknown>> {
  if (
    !isRecord(sealed) ||
    typeof sealed.salt !== 'string' ||
    typeof sealed.iv !== 'string' ||
    typeof sealed.ciphertext !== 'string'
  ) {
    throw new Error('That backup could not be read. Check the backup text and try again.')
  }
  let plain: string
  try {
    const key = await appBackupKey(password, hexDecode(sealed.salt))
    const clear = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: hexDecode(sealed.iv) as BufferSource,
        additionalData: backupTextEncoder.encode(APP_BACKUP_AAD),
      },
      key,
      hexDecode(sealed.ciphertext) as BufferSource,
    )
    plain = backupTextDecoder.decode(clear)
  } catch {
    throw new Error('That backup could not be opened. Check the password and the backup text.')
  }
  let records: unknown
  try {
    records = JSON.parse(plain)
  } catch {
    throw new Error('That backup could not be read. Check the backup text and try again.')
  }
  if (!isRecord(records)) {
    throw new Error('That backup could not be read. Check the backup text and try again.')
  }
  return records
}

// The app records a backup carries, checked before anything is
// written: only the two known records, the wallet key in its exact
// shape, and the sale links as a record. Anything else refuses the
// whole backup instead of storing a record this version cannot read.
function checkAppBackupRecords(records: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(records)) {
    if (key === WALLET_KEY_RECORD || key.startsWith(`${WALLET_KEY_RECORD}/`)) {
      if (key.endsWith('/owner') ? typeof value !== 'string' : typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value)) {
        throw new Error('That backup could not be read. Check the backup text and try again.')
      }
    } else if (key === SALE_LINKS_KEY || key === 'rovlo-customer-tenant-by-wallet') {
      if (!isRecord(value)) {
        throw new Error('That backup could not be read. Check the backup text and try again.')
      }
    } else {
      throw new Error('That backup carries a record this version does not recognise, so it was refused.')
    }
  }
}

// Create the backup text: the SDK backup for the tenant records,
// plus the app records locked with the same password.
export async function exportRovloBackup(
  password: string,
  sdkStorage: BackupCapableStorage = lspStorage(),
  appStore: BackupCapableStorage = appStorage(),
  extraRecords: Record<string, unknown> = {},
  options: { includeSharedRecords?: boolean } = {},
): Promise<string> {
  const includeShared = options.includeSharedRecords !== false
  if (includeShared) {
    // Records still sitting in the SDK storage from before the move
    // are moved first, so the SDK backup carries tenant records only
    // and the export never leaves the wallet key behind.
    await migrateLegacyAppRecord(WALLET_KEY_RECORD, sdkStorage, appStore)
    await migrateLegacyAppRecord(SALE_LINKS_KEY, sdkStorage, appStore)
  }
  const sdk = await sdkStorage.exportBackup(password)
  const appRecords: Record<string, unknown> = {}
  if (includeShared) {
    const walletKey = await appStore.get<string>(WALLET_KEY_RECORD)
    if (walletKey !== null && walletKey !== undefined) appRecords[WALLET_KEY_RECORD] = walletKey
    const saleLinks = await appStore.get<Record<string, AppHeldSaleLink>>(SALE_LINKS_KEY)
    if (saleLinks !== null && saleLinks !== undefined) appRecords[SALE_LINKS_KEY] = saleLinks
  }
  Object.assign(appRecords, extraRecords)
  const app = await encryptAppBackup(password, JSON.stringify(appRecords))
  return JSON.stringify({ format: BACKUP_ENVELOPE_FORMAT, version: BACKUP_ENVELOPE_VERSION, sdk, app })
}

// Restore a backup. The SDK part is imported first, then the app
// records are written over whatever the fresh unlock created —
// reading the current value first, so the write matches what is
// stored now. A fresh unlock creates a new funding wallet key
// before restore is reachable, and restoring the backed-up key
// matters: the funding wallet still holds the RVD left after the
// channel open, and a restored device with a fresh key would
// strand it. The app part is decrypted and checked before the SDK
// part is touched, so a backup with a bad app part refuses before
// the tenant records are changed.
//
// An older backup, written by the app before the envelope, is
// still read as before: it restores only when it carries tenant
// records alone. A backup with the app records inside still fails
// its decode, as before — the envelope is the fix for that, and an
// old backup text cannot be repaired into one.
export async function importRovloBackup(
  text: string,
  password: string,
  sdkStorage: BackupCapableStorage = lspStorage(),
  appStore: BackupCapableStorage = appStorage(),
  options: {
    // Runs on the decrypted app records before anything is
    // written. It may refuse the backup or return only the
    // records this caller may restore.
    transformAppRecords?: (
      records: Record<string, unknown>,
    ) => Record<string, unknown>
    // Restore only this tenant record and root key from the
    // SDK part, even when an older backup carries every
    // tenant on the device it was made on.
    scopeTenantId?: string
  } = {},
): Promise<Record<string, unknown>> {
  let parsed: unknown
  try {
    parsed = JSON.parse(text.trim())
  } catch {
    throw new Error('That backup could not be read. Check the backup text and try again.')
  }
  if (isRecord(parsed) && parsed.format === BACKUP_ENVELOPE_FORMAT) {
    if (parsed.version !== BACKUP_ENVELOPE_VERSION || typeof parsed.sdk !== 'string') {
      throw new Error('That backup could not be read. Check the backup text and try again.')
    }
    const decrypted = await decryptAppBackup(password, parsed.app)
    checkAppBackupRecords(decrypted)
    const appRecords = options.transformAppRecords
      ? options.transformAppRecords(decrypted)
      : decrypted
    checkAppBackupRecords(appRecords)
    let sdkText = parsed.sdk
    if (options.scopeTenantId) {
      const held = new MemoryStorage()
      await held.importBackup(sdkText, password)
      const record = await held.get(`tenant/${options.scopeTenantId}`)
      if (record === null || record === undefined) {
        throw new Error(
          'That backup does not hold this wallet ready balance. Nothing was restored.',
        )
      }
      const root = await held.getRootKey(options.scopeTenantId)
      const scoped = new MemoryStorage()
      await scoped.commit(
        [{ key: `tenant/${options.scopeTenantId}`, value: record, expected: null }],
        [{ tenantId: options.scopeTenantId, key: root }],
      )
      sdkText = await scoped.exportBackup(password)
    }
    await sdkStorage.importBackup(sdkText, password)
    // App records land in one commit, so a restore never
    // leaves half the records written.
    const changes = []
    for (const [key, value] of Object.entries(appRecords)) {
      if (key === 'rovlo-customer-tenant-by-wallet') continue
      const current = await appStore.get(key)
      changes.push({ key, value, expected: current ?? null })
    }
    if (changes.length > 0) await appStore.commit(changes)
    return appRecords
  }
  if (isRecord(parsed) && parsed.format === 'fiber-lsp-sdk-backup') {
    if (options.scopeTenantId || options.transformAppRecords) {
      throw new Error(
        'That backup does not name the wallet it belongs to, so it cannot be restored here. Nothing was restored.',
      )
    }
    await sdkStorage.importBackup(text.trim(), password)
    return {}
  }
  throw new Error('That backup could not be read. Check the backup text and try again.')
}

// Recording an app-held payment, with the refusal branches from
// the contract. One retry, after a few seconds, on a payment that
// has not landed yet — expect one retry on some sales. A mismatch
// is never retried on the same invoice; a failed delivery leaves
// the sale open for a fresh invoice; an unavailable receiving
// service records nothing and waits for later.
export type AppHeldRecordOutcome =
  | { outcome: 'recorded'; sale: Sale }
  | { outcome: 'already-paid'; sale: Sale }
  | { outcome: 'retry-later'; reason: string }
  | { outcome: 'failed'; reason: string }
  | { outcome: 'mismatch'; reason: string }
  | { outcome: 'not-bound' }

const RETRYABLE_RECORD_REASONS = new Set(['payment_not_delivered', 'payment_pending'])
const MISMATCH_RECORD_REASONS = new Set([
  'amount_mismatch',
  'asset_mismatch',
  'payee_mismatch',
  'payment_hash_mismatch',
  'payment_hash_reused',
  'channel_mismatch',
  'channel_asset_mismatch',
  'tenant_mismatch',
])

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

export async function recordAppHeldPaymentWithRetry(
  saleId: string,
  invoice: string,
  paymentHash?: string,
): Promise<AppHeldRecordOutcome> {
  const key = newIdempotencyKey()
  const attempt = () => client.recordAppHeldPayment(saleId, invoice, paymentHash, key)
  try {
    const result = await attempt()
    return { outcome: 'recorded', sale: result.sale }
  } catch (caught: unknown) {
    if (!(caught instanceof ServiceError)) {
      return { outcome: 'retry-later', reason: 'The service could not be reached. Nothing was recorded — try again shortly.' }
    }
    const reason = caught.detailsReason
    if (caught.status === 409 && reason !== null && RETRYABLE_RECORD_REASONS.has(reason)) {
      await sleep(4000)
      try {
        const result = await attempt()
        return { outcome: 'recorded', sale: result.sale }
      } catch (second: unknown) {
        // The second attempt is classified like the first: a
        // mismatch or a failed payment that landed between
        // attempts reads as what it is, not as still settling.
        return classifyRecordRefusal(second, saleId)
      }
    }
    return classifyRecordRefusal(caught, saleId)
  }
}

// One classification for every recording refusal, used by the
// first attempt and by the retry alike.
async function classifyRecordRefusal(caught: unknown, saleId: string): Promise<AppHeldRecordOutcome> {
  if (!(caught instanceof ServiceError)) {
    return { outcome: 'retry-later', reason: 'The service could not be reached. Nothing was recorded — try again shortly.' }
  }
  const reason = caught.detailsReason
  if (caught.status === 409 && reason === 'sale_already_paid') {
    const sale = await client.getSale(saleId)
    return { outcome: 'already-paid', sale }
  }
  if (caught.status === 409 && reason === 'payment_failed') {
    return { outcome: 'failed', reason: 'The payment did not go through. The sale stays open — issue a fresh payment request.' }
  }
  if (caught.status === 409 && reason === 'tenant_not_bound') return { outcome: 'not-bound' }
  if (caught.status === 503 && reason === 'lsp_unavailable') {
    return { outcome: 'retry-later', reason: 'The receiving service is not answering right now. Nothing was recorded — try again later.' }
  }
  if (caught.status === 409 && reason !== null && MISMATCH_RECORD_REASONS.has(reason)) {
    return { outcome: 'mismatch', reason: 'This payment does not belong to this sale. Do not retry the same payment request — check the sale and the channel.' }
  }
  if (caught.status === 400 && reason === 'invoice_unreadable') {
    return { outcome: 'mismatch', reason: 'The payment request could not be read. Check what was sent and try again.' }
  }
  if (caught.status === 409 && (reason === 'sale_not_payable' || reason === 'sale_not_fiber')) {
    return { outcome: 'failed', reason: caught.message }
  }
  return { outcome: 'retry-later', reason: caught.message }
}

// Restart reconciliation: a paid link the app has not recorded yet
// is recorded now, so a payment that landed before the app closed
// still reaches the shared record. Links already recorded — the
// sale reads Paid on the app-held path — are left alone.
export async function recordPaidAppHeldLinks(
  tenantId: string,
): Promise<Array<{ saleId: string; outcome: AppHeldRecordOutcome['outcome'] }>> {
  const outcomes: Array<{ saleId: string; outcome: AppHeldRecordOutcome['outcome'] }> = []
  try {
    const links = await readSaleLinks()
    const payments = await listAppHeldPayments(tenantId)
    for (const saleId of Object.keys(links)) {
      const link = links[saleId]
      const live = payments.find((item) => item.operationId === link.operationId)
      if (!live || !isAppHeldSalePaid(live)) continue
      let sale: SaleView | null = null
      try {
        sale = await client.getSale(saleId)
      } catch {
        continue
      }
      if (sale.status === 'Paid' && sale.receiving === 'app-held') continue
      const result = await recordAppHeldPaymentWithRetry(saleId, link.invoice, link.paymentHash ?? undefined)
      outcomes.push({ saleId, outcome: result.outcome })
    }
  } catch {
    // The links stay as stored; the next restore tries again.
  }
  return outcomes
}

// Create the sale invoice through the SDK client. The amount is a
// bigint in base units; the result carries the invoice text and the
// payment hash for the sale record and the QR payload. The payment
// is tracked by its operationId, which stays stable across recovery
// even while the payment hash is still unknown.
export const APP_HELD_INVOICE_EXPIRY_SECONDS = 900

export async function createAppHeldSaleInvoice(
  tenantId: string,
  channelId: Hex,
  amountBaseUnits: string,
  saleId: string,
): Promise<PaymentInfo & { paymentHash: Hex; invoice: string }> {
  const live = tenantClient(tenantId)
  const created = await live.createInvoice({ channelId, amount: BigInt(amountBaseUnits), expirySeconds: APP_HELD_INVOICE_EXPIRY_SECONDS })
  await linkAppHeldSale({
    saleId,
    operationId: created.operationId,
    paymentHash: created.paymentHash,
    invoice: created.invoice,
    channelId,
    createdAt: new Date().toISOString(),
  })
  return created
}

// Re-read the saved payments after a restart, so restored payments
// reconcile with the live list and no duplicate appears.
export async function listAppHeldPayments(tenantId: string): Promise<PaymentInfo[]> {
  return tenantClient(tenantId).listPayments()
}

export function subscribeToAppHeldPayments(
  tenantId: string,
  onPayment: (payment: PaymentInfo) => void,
  onChannel: (channel: ChannelInfo) => void,
): () => void {
  const live = tenantClient(tenantId)
  const offPayment = live.on(FiberLspEvent.PaymentChanged, onPayment)
  const offInvoice = live.on(FiberLspEvent.InvoiceChanged, onPayment)
  const offChannel = live.on(FiberLspEvent.ChannelChanged, onChannel)
  return () => {
    offPayment()
    offInvoice()
    offChannel()
  }
}
