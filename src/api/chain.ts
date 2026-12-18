import type { Cell, ChainProvider, Hex, NetworkConfig, OutPoint, Transaction } from 'fiber-lsp-sdk'

// Chain reads for the app-held receiving work, from a CKB endpoint
// independent of the LSP node. The LSP must never be the app's only
// view of the chain. The endpoint is configurable; the default is
// the public CKB testnet endpoint the backend also defaults to.
export function ckbRpcUrl(): string {
  const fromEnv = import.meta.env.VITE_ROVLO_CKB_RPC_URL as string | undefined
  const base = (fromEnv ?? '').trim()
  return base.length > 0 ? base.replace(/\/+$/, '') : 'https://testnet.ckb.dev/rpc'
}

interface RpcCell {
  output: Cell['output']
  data: { content: string; hash: string }
}

async function rpcCall<T>(method: string, params: unknown[]): Promise<T> {
  let response: Response
  try {
    response = await fetch(ckbRpcUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
      signal: AbortSignal.timeout(8000),
    })
  } catch {
    throw new Error('The chain could not be reached. Check your connection and try again.')
  }
  if (!response.ok) throw new Error('The chain gave an answer the app could not read.')
  const data = (await response.json()) as { result?: T; error?: { message?: string } }
  if (data.error) throw new Error('The chain refused that request.')
  if (data.result === undefined) throw new Error('The chain gave an answer the app could not read.')
  return data.result
}

function outPointParams(outPoint: OutPoint): [{ tx_hash: string; index: string }] {
  return [{ tx_hash: outPoint.tx_hash, index: outPoint.index }]
}

// The SDK chain provider: exactly these four methods. Wallet-side
// reads (balances, cell collection, consolidation) live in
// wallet.ts, apart from this provider, so the SDK surface stays
// exactly the four methods below.
export class CkbChainProvider implements ChainProvider {
  // Only a committed transaction, with its full raw body, or null.
  // CKB answers with tx_status.status, not a top-level status.
  // The returned transaction carries only the seven fields the
  // SDK Transaction shape has — version, cell_deps, header_deps,
  // inputs, outputs, outputs_data, witnesses. The chain answer
  // also carries a hash field, and the SDK compares the committed
  // transaction with the approved proposal field by field: with
  // the extra field present the comparison fails and the funding
  // check throws, so the hash is left out here. Callers that need
  // the hash already have it — it is the key this lookup was made
  // with.
  async getTransaction(hash: Hex, _network: NetworkConfig): Promise<Transaction | null> {
    const result = await rpcCall<{ transaction: Transaction & { hash?: string }; tx_status: { status: string } } | null>('get_transaction', [
      hash,
      '0x2',
      true,
    ])
    if (result === null || result.tx_status.status !== 'committed') return null
    const tx = result.transaction
    return {
      version: tx.version,
      cell_deps: tx.cell_deps,
      header_deps: tx.header_deps,
      inputs: tx.inputs,
      outputs: tx.outputs,
      outputs_data: tx.outputs_data,
      witnesses: tx.witnesses,
    }
  }

  // One cell by out point, read through the transaction that holds
  // it. CKB JSON-RPC has no get_cell, so a spent cell is read from
  // its own transaction's outputs by index — a live-cell lookup
  // would answer nothing for a cell already spent. The parent
  // transaction must read committed first: an uncommitted or
  // rejected parent reads as nothing instead of a phantom cell.
  async getCell(outPoint: OutPoint, _network: NetworkConfig): Promise<Cell | null> {
    const result = await rpcCall<{
      transaction: { outputs: Cell['output'][]; outputs_data: string[] } | null
      tx_status: { status: string }
    } | null>('get_transaction', [outPoint.tx_hash, '0x2', false])
    if (result === null || result.transaction === null || result.tx_status.status !== 'committed') return null
    const index = Number.parseInt(outPoint.index, 16)
    if (!Number.isInteger(index) || index < 0 || index >= result.transaction.outputs.length) return null
    return {
      output: result.transaction.outputs[index],
      data: result.transaction.outputs_data[index] as Hex,
    }
  }

  // The live cell with its data, or null.
  async getLiveCell(outPoint: OutPoint, _network: NetworkConfig): Promise<Cell | null> {
    const result = await rpcCall<{ status: string; cell: RpcCell | null }>('get_live_cell', [
      outPointParams(outPoint)[0],
      true,
    ])
    if (result.status !== 'live' || result.cell === null) return null
    return { output: result.cell.output, data: result.cell.data.content as Hex }
  }

  // The chain median time in hex milliseconds, read from the chain
  // endpoint, never from the device clock alone: median time drives
  // invoice expiry handling and preimage release.
  async getMedianTime(_network: NetworkConfig): Promise<Hex> {
    const info = await rpcCall<{ median_time: string }>('get_blockchain_info', [])
    return info.median_time as Hex
  }
}

let provider: CkbChainProvider | null = null

export function chainProvider(): CkbChainProvider {
  if (provider === null) provider = new CkbChainProvider()
  return provider
}

// The funding cell capacity behind a channel outpoint, read live
// from the chain. Null when the outpoint is malformed, the cell
// is not live, or the chain cannot be read: unknown, never zero.
export async function readFundingCellCapacity(channelOutpoint: string): Promise<bigint | null> {
  if (!/^0x[0-9a-fA-F]{72}$/.test(channelOutpoint)) return null
  const txHash = `0x${channelOutpoint.slice(2, 66)}`
  const indexBytes = channelOutpoint.slice(66)
  let index = 0
  for (let i = indexBytes.length - 2; i >= 0; i -= 2) {
    index = index * 256 + Number.parseInt(indexBytes.slice(i, i + 2), 16)
  }
  try {
    const result = await rpcCall<{ status: string; cell: RpcCell | null }>('get_live_cell', [
      { tx_hash: txHash, index: `0x${index.toString(16)}` },
      true,
    ])
    if (result.status !== 'live' || result.cell === null) return null
    const capacity = result.cell.output.capacity
    if (typeof capacity !== 'string' || !/^0x[0-9a-fA-F]+$/.test(capacity)) return null
    return BigInt(capacity)
  } catch {
    return null
  }
}
