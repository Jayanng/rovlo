// UDT change for wallet-signed transfers.
//
// completeInputsByUdt only collects input cells; it never adds
// a change output. The UDT script accepts inputs above outputs,
// so a transfer built without change burns the remainder: a
// 100 RVD claim cell paying 16 RVD ready destroyed the other
// 84. Every wallet transfer that collects UDT inputs adds the
// change back to the signing wallet here, before capacity and
// fee completion pull plain cells for the extra cell.

export function udtChangeAmount(inputsBalance: bigint, outputsBalance: bigint): bigint {
  return inputsBalance > outputsBalance ? inputsBalance - outputsBalance : 0n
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

interface UdtChangeTx {
  getInputsUdtBalance(client: never, type: never): Promise<bigint>
  getOutputsUdtBalance(type: never): bigint
  addOutput(output: { lock: never; type: never; capacity: bigint }, data: `0x${string}`): unknown
}

interface UdtChangeSigner {
  client: unknown
  getRecommendedAddressObj(): Promise<{ script: unknown }>
}

// Adds one change output back to the signing wallet when the
// collected UDT inputs exceed the outputs. Capacity 0 lets the
// cell builder raise it to the occupied minimum. Returns the
// change amount, 0 when the inputs match the outputs exactly.
export async function addUdtChangeOutput(
  tx: UdtChangeTx,
  signer: UdtChangeSigner,
  type: unknown,
): Promise<bigint> {
  const inputsBalance = await tx.getInputsUdtBalance(signer.client as never, type as never)
  const change = udtChangeAmount(inputsBalance, tx.getOutputsUdtBalance(type as never))
  if (change === 0n) return 0n
  const { script: lock } = await signer.getRecommendedAddressObj()
  tx.addOutput({ lock: lock as never, type: type as never, capacity: 0n }, u128Le(change))
  return change
}

// Fee completion for the same transfers.
//
// completeFeeBy returns excess capacity in a new plain cell,
// which needs its occupied minimum (61 CKB for a plain lock).
// A wallet holding only a fresh claim cannot pay that: funding
// cell 150 CKB plus UDT change cell about 146 leaves about
// 20 CKB excess from the claim's roughly 316 total, so fee
// completion throws insufficient capacity and the transfer
// never builds. Excess below the plain minimum rides on an
// existing output instead (the UDT change cell where there is
// one, so the capacity stays with the wallet); larger excess
// still returns as a plain change cell.

interface FeeTx {
  outputs: { capacity: bigint }[]
  outputsData: unknown[]
  addOutput(output: { lock: never; capacity: bigint }): unknown
  setOutput(index: number, output: unknown, data: unknown): unknown
  completeFee(
    signer: never,
    change: (tx: FeeTx, capacity: bigint) => bigint,
  ): Promise<unknown>
}

interface FeeSigner {
  getRecommendedAddressObj(): Promise<{ script: { args: string } }>
}

// Occupied capacity of a plain cell under this lock: capacity
// field 8 bytes, code hash 32, hash type 1, then the args.
export function plainChangeMinimum(lockArgs: string): bigint {
  const argsBytes = Math.max(0, (lockArgs.length - 2) / 2)
  return BigInt(41 + argsBytes) * 100000000n
}

export async function completeFeeAbsorbingSmallExcess(
  tx: FeeTx,
  signer: FeeSigner,
  absorbIndex: number,
): Promise<void> {
  const { script: lock } = await signer.getRecommendedAddressObj()
  const plainMinimum = plainChangeMinimum(lock.args)
  await tx.completeFee(signer as never, (changedTx, capacity) => {
    if (capacity >= plainMinimum || !changedTx.outputs[absorbIndex]) {
      changedTx.addOutput({ lock: lock as never, capacity })
      return 0n
    }
    const output = changedTx.outputs[absorbIndex]
    changedTx.setOutput(
      absorbIndex,
      { ...output, capacity: output.capacity + capacity },
      changedTx.outputsData[absorbIndex],
    )
    return 0n
  })
}
