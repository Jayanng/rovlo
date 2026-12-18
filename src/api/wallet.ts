import * as ccc from '@ckb-ccc/core'
import type { Storage } from 'fiber-lsp-sdk'
import type {
  CellDep as SdkCellDep,
  FundingTerms,
  FundingWallet,
  NetworkConfig,
  OutPoint as SdkOutPoint,
  Script as SdkScript,
  Transaction as SdkTransaction,
} from 'fiber-lsp-sdk'
import { chainProvider, ckbRpcUrl } from './chain'
import { RVD_ASSET } from './assets'

// The retailer's funding wallet: a secp256k1 key held in this app,
// built on the standard CCC library (the backend already uses the
// same library family for its Fiber nodes). The key is created once
// on this device, kept in the app's own storage — separate from the
// channel signing state, so the channel backup carries tenant
// records only — and never leaves the device. The address it gives
// is the address the retailer funds from the testnet faucet and from
// an RVD transfer, and the balances shown before opening come from
// live chain reads through CCC against the same independent CKB
// endpoint the chain provider uses.
//
// The funding wallet is separate from the channel signing state:
// the channel keys live in the SDK tenant records, while this key
// only funds channel openings.

export const WALLET_KEY_RECORD = 'rovlo/funding-wallet-key'

// The opening the joint test proved: 1000 RVD, no remote funding,
// fee rates of 1000, at most 1 CKB of funding fee, at most 400 CKB
// drawn from the wallet in total. Each value is checked against the
// live configuration before signing; the funding amount never runs
// past the node's auto-accept amount for the asset.
const TEMPLATE_FUNDING_RVD_BASE_UNITS = 100000000000n
const TEMPLATE_FEE_RATE = 1000n
const TEMPLATE_MAX_FUNDING_FEE_BASE_UNITS = 100000000n
const TEMPLATE_MAX_WALLET_DEBIT_BASE_UNITS = 40000000000n
// The bounds the wallet offers and verifies, shared with the
// confirmation check so the two can never drift apart. The served
// configuration carries no maximum-fee fields, so these offered
// bounds are the caps the confirmation check enforces.
export const MAX_FUNDING_FEE_BASE_UNITS = TEMPLATE_MAX_FUNDING_FEE_BASE_UNITS
export const MAX_WALLET_DEBIT_BASE_UNITS = TEMPLATE_MAX_WALLET_DEBIT_BASE_UNITS
export const FUNDING_FEE_RATE = TEMPLATE_FEE_RATE
// The packed 1-epoch commitment delay, 2^40 + 1: the value the
// node requires, and the one the proven LSP client uses. A delay
// below 1 epoch is refused by the node.
const COMMITMENT_DELAY_EPOCH = 1099511627777n
// Capacity one consolidated RVD cell carries, so a later opening
// never runs short on capacity in its funding input.
const CONSOLIDATED_CELL_CAPACITY_BASE_UNITS = 25700000000n

function bytesToHex(bytes: Uint8Array): `0x${string}` {
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}` as `0x${string}`
}

function randomPrivateKey(): `0x${string}` {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return bytesToHex(bytes)
}

function scriptsEqual(a: SdkScript, b: SdkScript): boolean {
  return (
    a.code_hash.toLowerCase() === b.code_hash.toLowerCase() &&
    a.hash_type === b.hash_type &&
    a.args.toLowerCase() === b.args.toLowerCase()
  )
}

function toSdkScript(script: ccc.Script): SdkScript {
  return {
    code_hash: ccc.hexFrom(script.codeHash) as SdkScript['code_hash'],
    hash_type: script.hashType as SdkScript['hash_type'],
    args: ccc.hexFrom(script.args) as SdkScript['args'],
  }
}

function toCccScript(script: SdkScript): ccc.Script {
  return ccc.Script.from({
    codeHash: script.code_hash,
    hashType: script.hash_type,
    args: script.args,
  })
}

// CCC writes a cell dependency type in camelCase ("depGroup"),
// while the SDK type and the node expect snake_case ("dep_group").
// Passing the CCC value through unchanged made the node refuse any
// funding transaction carrying a dep-group cell dep — RVD funding
// always carries the xUDT dep group, so the channel open failed.
// Both directions map explicitly and refuse an unknown value
// instead of passing it through silently.
export function cccDepTypeToSdk(depType: 'depGroup' | 'code'): SdkCellDep['dep_type'] {
  if (depType === 'depGroup') return 'dep_group'
  if (depType === 'code') return 'code'
  throw new Error('The funding proposal carries a cell dependency type the app does not recognise, so it was refused.')
}

export function sdkDepTypeToCcc(depType: SdkCellDep['dep_type']): 'depGroup' | 'code' {
  if (depType === 'dep_group') return 'depGroup'
  if (depType === 'code') return 'code'
  throw new Error('The funding proposal carries a cell dependency type the app does not recognise, so it was refused.')
}

function toCccCellDep(dep: SdkCellDep): ccc.CellDep {
  return ccc.CellDep.from({
    outPoint: { txHash: dep.out_point.tx_hash, index: dep.out_point.index },
    depType: sdkDepTypeToCcc(dep.dep_type),
  })
}

function toSdkCellDep(dep: ccc.CellDep): SdkCellDep {
  return {
    out_point: {
      tx_hash: ccc.hexFrom(dep.outPoint.txHash) as SdkCellDep['out_point']['tx_hash'],
      index: ccc.numToHex(dep.outPoint.index) as SdkCellDep['out_point']['index'],
    },
    dep_type: cccDepTypeToSdk(dep.depType),
  }
}

// Drop repeated cell dependencies, keyed on out point and
// dependency type, so two known scripts that share a dependency
// never approve the same cell twice.
function dedupeCellDeps(deps: SdkCellDep[]): SdkCellDep[] {
  const seen = new Set<string>()
  const kept: SdkCellDep[] = []
  for (const dep of deps) {
    const key = `${dep.out_point.tx_hash.toLowerCase()}:${dep.out_point.index}:${dep.dep_type}`
    if (seen.has(key)) continue
    seen.add(key)
    kept.push(dep)
  }
  return kept
}

// A UDT amount as 16 little-endian bytes, the form a UDT cell
// carries its amount in.
function u128Le(amount: bigint): `0x${string}` {
  const bytes = new Uint8Array(16)
  let rest = amount
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Number(rest & 0xffn)
    rest >>= 8n
  }
  return bytesToHex(bytes)
}

function u128FromLe(data: string): bigint {
  const hex = data.startsWith('0x') ? data.slice(2) : data
  if (hex.length < 32 || hex.length % 2 !== 0) {
    throw new Error('A UDT amount was shorter than 16 bytes, so the funding proposal was refused.')
  }
  // The amount is exactly the first 16 bytes; anything past them
  // belongs to another field and is never read as amount.
  const first16 = hex.slice(0, 32)
  let amount = 0n
  for (let i = first16.length - 2; i >= 0; i -= 2) {
    amount = (amount << 8n) | BigInt(`0x${first16.slice(i, i + 2)}`)
  }
  return amount
}

// The money terms of a funding transaction, in one string: version,
// cell and header dependencies, inputs, outputs, and output data.
// Witnesses carry the signatures added by signing, so they sit
// outside the digest — the terms above are what verification
// approved.
function fundingTransactionDigest(transaction: SdkTransaction): string {
  return JSON.stringify({
    version: transaction.version,
    cell_deps: transaction.cell_deps,
    header_deps: transaction.header_deps,
    inputs: transaction.inputs.map((input) => ({ previous_output: input.previous_output, since: input.since })),
    outputs: transaction.outputs.map((output) => ({ capacity: output.capacity, lock: output.lock, type: output.type ?? null })),
    outputs_data: transaction.outputs_data,
  })
}

export function cccClient(): ccc.ClientPublicTestnet {
  return new ccc.ClientPublicTestnet({ url: ckbRpcUrl() })
}

// The RVD type script as a CCC script. The asset entry in assets.ts
// always carries it; a build without it is refused loudly here
// instead of opening a channel for the wrong asset.
function rvdTypeScript(): ccc.Script {
  const script = RVD_ASSET.udtTypeScript
  if (script === undefined) throw new Error('The RVD type script is missing from the asset list.')
  return ccc.Script.from({ codeHash: script.codeHash, hashType: script.hashType, args: script.args })
}

export interface FundingWalletInfo {
  address: string
  lockScript: SdkScript
  ckbBalanceBaseUnits: bigint
  rvdBalanceBaseUnits: bigint
  rvdCellCount: number
}

export class CccFundingWallet implements FundingWallet {
  readonly signer: ccc.SignerCkbPrivateKey
  readonly client: ccc.ClientPublicTestnet
  readonly lock: ccc.Script
  // The lock the receiving service funds from, from the served
  // configuration. Null when no configuration was served: only
  // the wallet lock is accepted then, as before.
  readonly remoteFundingLock: SdkScript | null
  // Largest funding the node accepts without manual approval, in
  // base units of the asset, from the live configuration. Null
  // when the configuration carries no asset entry: the template
  // amount is used as-is and the screen says so.
  readonly autoAcceptAmountBaseUnits: bigint | null
  // Exact funding amount asked for by the caller, when one is
  // named (the trial channel opens with exactly its claim). Null
  // keeps the template amount the shop receiving flow uses.
  readonly requestedFundingAmountBaseUnits: bigint | null
  // Digest of the one funding transaction that passed verification.
  // Signing refuses anything else, so verify-before-sign holds
  // inside this wallet and not only by call order.
  private verifiedFundingDigest: string | null = null

  constructor(
    signer: ccc.SignerCkbPrivateKey,
    client: ccc.ClientPublicTestnet,
    lock: ccc.Script,
    autoAcceptAmountBaseUnits: bigint | null,
    remoteFundingLockScript: SdkScript | null = null,
    requestedFundingAmountBaseUnits: bigint | null = null,
  ) {
    this.signer = signer
    this.client = client
    this.lock = lock
    this.autoAcceptAmountBaseUnits = autoAcceptAmountBaseUnits
    this.remoteFundingLock = remoteFundingLockScript
    if (requestedFundingAmountBaseUnits !== null && requestedFundingAmountBaseUnits <= 0n) {
      throw new Error('The funding amount must be greater than zero.')
    }
    this.requestedFundingAmountBaseUnits = requestedFundingAmountBaseUnits
  }

  lockScript(): SdkScript {
    return toSdkScript(this.lock)
  }

  fundingAmountBaseUnits(): bigint {
    if (this.requestedFundingAmountBaseUnits !== null) return this.requestedFundingAmountBaseUnits
    if (this.autoAcceptAmountBaseUnits === null) return TEMPLATE_FUNDING_RVD_BASE_UNITS
    return TEMPLATE_FUNDING_RVD_BASE_UNITS < this.autoAcceptAmountBaseUnits
      ? TEMPLATE_FUNDING_RVD_BASE_UNITS
      : this.autoAcceptAmountBaseUnits
  }

  async address(): Promise<string> {
    const address = await this.signer.getRecommendedAddressObj()
    return address.toString()
  }

  // Live balances for the wallet address, read through CCC against
  // the independent CKB endpoint.
  async balances(): Promise<FundingWalletInfo> {
    const address = await this.address()
    const rvdScript = rvdTypeScript()
    let ckbBalance = 0n
    for await (const cell of this.client.findCells({ script: this.lock, scriptType: 'lock', scriptSearchMode: 'exact' })) {
      ckbBalance += BigInt(ccc.numToHex(cell.cellOutput.capacity))
    }
    let rvdBalance = 0n
    let rvdCells = 0
    for await (const cell of this.client.findCells({ script: this.lock, scriptType: 'lock', scriptSearchMode: 'exact', filter: { script: rvdScript } })) {
      rvdBalance += BigInt(ccc.numToHex(ccc.udtBalanceFrom(cell.outputData)))
      rvdCells += 1
    }
    return {
      address,
      lockScript: this.lockScript(),
      ckbBalanceBaseUnits: ckbBalance,
      rvdBalanceBaseUnits: rvdBalance,
      rvdCellCount: rvdCells,
    }
  }

  // Funding terms in the SDK shape, from the template the joint
  // test proved, with the funding amount kept within the node's
  // auto-accept amount. The wallet lock serves as both the funding
  // and the shutdown script. The funding lock cell dependencies
  // are read from the chain at runtime, never copied from an
  // earlier run. Both the Secp256k1Blake160 dependencies and the
  // xUDT dependencies are returned together: the funding output
  // is an xUDT cell, so the funding transaction carries the xUDT
  // script dependency, and the signing check approves only the
  // dependencies in this list plus the served network funding
  // dependencies. The two sets are deduplicated by out point
  // and dependency type.
  async getFundingTerms(_network: NetworkConfig): Promise<FundingTerms> {
    const lockScript = this.lockScript()
    const secpKnown = await this.client.getKnownScript(ccc.KnownScript.Secp256k1Blake160)
    const xudtKnown = await this.client.getKnownScript(ccc.KnownScript.XUdt)
    const fundingLockScriptCellDeps = dedupeCellDeps([
      ...secpKnown.cellDeps.map((info) => toSdkCellDep(info.cellDep)),
      ...xudtKnown.cellDeps.map((info) => toSdkCellDep(info.cellDep)),
    ])
    const rvdScript = RVD_ASSET.udtTypeScript
      ? {
          code_hash: RVD_ASSET.udtTypeScript.codeHash as SdkScript['code_hash'],
          hash_type: RVD_ASSET.udtTypeScript.hashType as SdkScript['hash_type'],
          args: RVD_ASSET.udtTypeScript.args as SdkScript['args'],
        }
      : undefined
    return {
      fundingAmount: this.fundingAmountBaseUnits(),
      shutdownScript: lockScript,
      fundingLockScript: lockScript,
      fundingLockScriptCellDeps,
      udtTypeScript: rvdScript,
      // The served configuration carries no commitment delay, so
      // the opening uses the packed 1-epoch delay, 2^40 + 1 — the
      // value the node requires, and the one the proven LSP client
      // uses. A delay below 1 epoch is refused by the node.
      commitmentDelayEpoch: COMMITMENT_DELAY_EPOCH,
      commitmentFeeRate: TEMPLATE_FEE_RATE,
      fundingFeeRate: TEMPLATE_FEE_RATE,
      maxFundingFee: TEMPLATE_MAX_FUNDING_FEE_BASE_UNITS,
      maxWalletDebit: TEMPLATE_MAX_WALLET_DEBIT_BASE_UNITS,
      remoteFundingAmount: 0n,
      closeFeeRate: TEMPLATE_FEE_RATE,
    }
  }

  // Verify the funding proposal before signing. The funding output
  // carries the agreed asset under the network funding lock; the
  // UDT taken from the wallet, minus the UDT returned to the
  // wallet as change, equals the funding amount; the CKB drawn
  // from the wallet stays within the agreed bound; and the fee
  // stays within its bound. A UDT channel is funded from two
  // sides: the retailer puts in the RVD funding amount, and the
  // receiving service puts in CKB capacity from its own lock —
  // the lock the served configuration names — so the channel cell
  // can exist. Inputs and outputs under that lock are accepted
  // with their own accounting: the receiving service's RVD
  // contribution is at least the agreed remote amount, and its
  // CKB is its own. Anything under a third lock is still refused,
  // and the checks on the retailer side are unchanged. Anything
  // that does not match is refused, and the inputs are returned in
  // order only for a proposal that passes every check.
  async verifyFunding(
    transaction: SdkTransaction,
    terms: FundingTerms,
    network: NetworkConfig,
  ): Promise<SdkOutPoint[]> {
    const provider = chainProvider()
    const walletLock = this.lockScript()
    const remoteLock = this.remoteFundingLock
    const inputCells: { side: 'wallet' | 'remote'; capacity: bigint; type: SdkScript | null | undefined; data: string }[] = []
    for (const input of transaction.inputs) {
      const cell = await provider.getLiveCell(input.previous_output, network)
      if (cell === null) {
        throw new Error('A funding input could not be read from the chain, so the funding proposal was refused.')
      }
      let side: 'wallet' | 'remote'
      if (scriptsEqual(cell.output.lock, walletLock)) {
        side = 'wallet'
      } else if (remoteLock !== null && scriptsEqual(cell.output.lock, remoteLock)) {
        side = 'remote'
      } else {
        throw new Error('A funding input belongs to neither this wallet nor the receiving service, so the funding proposal was refused.')
      }
      inputCells.push({ side, capacity: BigInt(cell.output.capacity), type: cell.output.type, data: cell.data })
    }
    let fundingOutput: { capacity: bigint; udtAmount: bigint } | null = null
    let walletChangeCapacity = 0n
    let remoteChangeCapacity = 0n
    let walletChangeUdt = 0n
    let remoteChangeUdt = 0n
    for (let i = 0; i < transaction.outputs.length; i += 1) {
      const output = transaction.outputs[i]
      const data = transaction.outputs_data[i] ?? '0x'
      // The funding output is locked by the network funding lock
      // from the served configuration: the same script code and
      // type, carrying the two-party args. The served script
      // itself carries empty args, so a literal match can never
      // hold for a real funding output — the code and type are
      // the check, and the args must be exactly 20 bytes (42 hex
      // characters with the 0x prefix), the length the live
      // funding output proves.
      const isFundingOutput =
        terms.udtTypeScript !== undefined &&
        output.type !== undefined &&
        output.type !== null &&
        scriptsEqual(output.type, terms.udtTypeScript) &&
        output.lock.code_hash.toLowerCase() === network.fundingLock.code_hash.toLowerCase() &&
        output.lock.hash_type === network.fundingLock.hash_type &&
        /^0x[0-9a-fA-F]{40}$/.test(output.lock.args)
      if (isFundingOutput) {
        if (fundingOutput !== null) throw new Error('The funding proposal carries two funding outputs, so it was refused.')
        fundingOutput = { capacity: BigInt(output.capacity), udtAmount: u128FromLe(data) }
        continue
      }
      if (scriptsEqual(output.lock, walletLock)) {
        walletChangeCapacity += BigInt(output.capacity)
        if (terms.udtTypeScript !== undefined && output.type !== undefined && output.type !== null && scriptsEqual(output.type, terms.udtTypeScript)) {
          walletChangeUdt += u128FromLe(data)
        }
        continue
      }
      if (remoteLock !== null && scriptsEqual(output.lock, remoteLock)) {
        remoteChangeCapacity += BigInt(output.capacity)
        if (terms.udtTypeScript !== undefined && output.type !== undefined && output.type !== null && scriptsEqual(output.type, terms.udtTypeScript)) {
          remoteChangeUdt += u128FromLe(data)
        }
        continue
      }
      throw new Error('A funding output returns to neither this wallet nor the receiving service, so the funding proposal was refused.')
    }
    if (fundingOutput === null) {
      throw new Error('The funding proposal carries no funding output for the agreed amount, so it was refused.')
    }
    if (terms.udtTypeScript !== undefined) {
      let walletInputUdt = 0n
      let remoteInputUdt = 0n
      for (const cell of inputCells) {
        if (cell.type !== undefined && cell.type !== null && scriptsEqual(cell.type, terms.udtTypeScript)) {
          if (cell.side === 'wallet') walletInputUdt += u128FromLe(cell.data)
          else remoteInputUdt += u128FromLe(cell.data)
        }
      }
      const walletUdtDebit = walletInputUdt - walletChangeUdt
      const remoteUdtDebit = remoteInputUdt - remoteChangeUdt
      if (walletUdtDebit !== terms.fundingAmount) {
        throw new Error('The UDT taken from the wallet, minus the UDT returned as change, does not equal the funding amount, so the funding proposal was refused.')
      }
      if (remoteUdtDebit < terms.remoteFundingAmount) {
        throw new Error('The receiving service put in less than the agreed amount, so the funding proposal was refused.')
      }
      if (fundingOutput.udtAmount !== walletUdtDebit + remoteUdtDebit) {
        throw new Error('The funding output does not carry the funding amount plus the receiving service contribution, so it was refused.')
      }
    }
    const walletInputCapacity = inputCells
      .filter((cell) => cell.side === 'wallet')
      .reduce((sum, cell) => sum + cell.capacity, 0n)
    const remoteInputCapacity = inputCells
      .filter((cell) => cell.side === 'remote')
      .reduce((sum, cell) => sum + cell.capacity, 0n)
    const walletCkbDebit = walletInputCapacity - walletChangeCapacity
    const remoteCkbDebit = remoteInputCapacity - remoteChangeCapacity
    if (walletCkbDebit < 0n || walletCkbDebit > terms.maxWalletDebit) {
      throw new Error('The funding proposal draws more from the wallet than the agreed bound, so it was refused.')
    }
    if (remoteCkbDebit < 0n) {
      throw new Error('The receiving service change is larger than what it put in, so the funding proposal was refused.')
    }
    const inputTotal = inputCells.reduce((sum, cell) => sum + cell.capacity, 0n)
    const outputTotal = transaction.outputs.reduce((sum, output) => sum + BigInt(output.capacity), 0n)
    const fee = inputTotal - outputTotal
    if (fee < 0n) throw new Error('The funding proposal spends more than its inputs carry, so it was refused.')
    if (fee > terms.maxFundingFee) {
      throw new Error('The funding fee is above the agreed bound, so the funding proposal was refused.')
    }
    this.verifiedFundingDigest = fundingTransactionDigest(transaction)
    return transaction.inputs.map((input) => input.previous_output)
  }

  // Sign only wallet-owned inputs, preserving the raw transaction:
  // the transaction that comes back carries the same version, cell
  // dependencies, inputs, outputs, and data, with signatures added
  // to the witnesses. Only the transaction that passed verification
  // is signed; anything else is refused here, whatever called it.
  async signFundingTransaction(transaction: SdkTransaction): Promise<SdkTransaction> {
    if (this.verifiedFundingDigest === null || fundingTransactionDigest(transaction) !== this.verifiedFundingDigest) {
      throw new Error('This funding transaction did not pass verification, so it was not signed.')
    }
    const like = {
      version: transaction.version,
      cellDeps: transaction.cell_deps.map(toCccCellDep),
      headerDeps: transaction.header_deps,
      inputs: transaction.inputs.map((input) => ({
        previousOutput: { txHash: input.previous_output.tx_hash, index: input.previous_output.index },
        since: input.since,
      })),
      outputs: transaction.outputs.map((output) => ({
        capacity: output.capacity,
        lock: toCccScript(output.lock),
        type: output.type === undefined || output.type === null ? undefined : toCccScript(output.type),
      })),
      outputsData: transaction.outputs_data,
      witnesses: transaction.witnesses,
    }
    const signed = await this.signer.signOnlyTransaction(like)
    return {
      version: ccc.numToHex(signed.version) as SdkTransaction['version'],
      cell_deps: signed.cellDeps.map(toSdkCellDep),
      header_deps: signed.headerDeps.map((hash) => ccc.hexFrom(hash) as SdkTransaction['header_deps'][number]),
      inputs: signed.inputs.map((input) => ({
        since: ccc.numToHex(input.since) as SdkTransaction['inputs'][number]['since'],
        previous_output: {
          tx_hash: ccc.hexFrom(input.previousOutput.txHash) as SdkTransaction['inputs'][number]['previous_output']['tx_hash'],
          index: ccc.numToHex(input.previousOutput.index) as SdkTransaction['inputs'][number]['previous_output']['index'],
        },
      })),
      outputs: signed.outputs.map((output) => ({
        capacity: ccc.numToHex(output.capacity) as SdkTransaction['outputs'][number]['capacity'],
        lock: toSdkScript(output.lock),
        type: output.type === undefined || output.type === null ? undefined : toSdkScript(output.type),
      })),
      outputs_data: signed.outputsData.map((data) => ccc.hexFrom(data) as SdkTransaction['outputs_data'][number]),
      witnesses: signed.witnesses.map((witness) => ccc.hexFrom(witness) as SdkTransaction['witnesses'][number]),
    }
  }

  // Gather the wallet's RVD into one cell with generous capacity,
  // so a later opening never runs short on capacity in its funding
  // input. Returns the consolidation transaction hash, or null when
  // the wallet already holds its RVD in one cell with enough
  // capacity. The retailer never sees the raw capacity error: the
  // opening flow calls this first when an opening fails for
  // capacity.
  async consolidateRvd(): Promise<string | null> {
    const rvdScript = rvdTypeScript()
    const cells: ccc.Cell[] = []
    for await (const cell of this.client.findCells({ script: this.lock, scriptType: 'lock', scriptSearchMode: 'exact', filter: { script: rvdScript } })) {
      cells.push(cell)
    }
    if (cells.length === 0) throw new Error('The wallet holds no RVD yet, so there is nothing to gather.')
    const totalAmount = cells.reduce((sum, cell) => sum + BigInt(ccc.numToHex(ccc.udtBalanceFrom(cell.outputData))), 0n)
    if (cells.length === 1 && BigInt(ccc.numToHex(cells[0].cellOutput.capacity)) >= CONSOLIDATED_CELL_CAPACITY_BASE_UNITS) {
      return null
    }
    const tx = new ccc.Transaction(
      0n,
      [],
      [],
      cells.map((cell) =>
        ccc.CellInput.from({ previousOutput: cell.outPoint, since: '0x0' }),
      ),
      [
        ccc.CellOutput.from({
          capacity: CONSOLIDATED_CELL_CAPACITY_BASE_UNITS,
          lock: this.lock,
          type: rvdScript,
        }),
      ],
      [u128Le(totalAmount)],
      [],
    )
    await tx.completeInputsByCapacity(this.signer)
    await tx.completeFeeBy(this.signer)
    const signed = await this.signer.signTransaction(tx)
    return await this.client.sendTransaction(signed)
  }
}

// Load the funding wallet key from the app's own storage, or
// create the key on first use. A stored value that does not parse
// is never overwritten: the load stops with a plain error instead.
export async function getFundingWallet(
  storage: Storage,
  autoAcceptAmountBaseUnits: bigint | null,
  remoteFundingLockScript: SdkScript | null = null,
  options?: { fundingAmountBaseUnits?: bigint; recordKey?: string },
): Promise<CccFundingWallet> {
  const recordKey = options?.recordKey ?? WALLET_KEY_RECORD
  const existing = await storage.get<string>(recordKey)
  let privateKey: `0x${string}`
  if (existing === null || existing === undefined) {
    privateKey = randomPrivateKey()
    await storage.commit([{ key: recordKey, value: privateKey, expected: null }])
  } else if (typeof existing === 'string' && /^0x[0-9a-f]{64}$/.test(existing)) {
    privateKey = existing as `0x${string}`
  } else {
    throw new Error('The stored funding wallet key could not be read. Nothing was changed — restore the backup for these channel keys, or start fresh on this device.')
  }
  const client = cccClient()
  const signer = new ccc.SignerCkbPrivateKey(client, privateKey)
  const lock = (await signer.getAddressObjSecp256k1()).script
  return new CccFundingWallet(
    signer,
    client,
    lock,
    autoAcceptAmountBaseUnits,
    remoteFundingLockScript,
    options?.fundingAmountBaseUnits ?? null,
  )
}
