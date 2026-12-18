import type { Asset } from '../../contract/src/index.ts'

// CKB needs no type script: a Fiber invoice without one is a CKB
// invoice. Rovlo Dollar (RVD) is the settlement unit the contract
// publishes for this build: a UDT with 8 decimals on CKB testnet,
// with the type script below. That script is the one published in
// the contract's own documentation and used by its settlement
// proof, so the app takes it from there and does not guess one.
// RVD is a testnet unit of account issued for Rovlo. It carries
// no redemption, reserve, or mainnet value claim.
export const RVD_ASSET: Asset = {
  code: 'RVD',
  decimals: 8,
  udtTypeScript: {
    codeHash: '0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb',
    hashType: 'type',
    args: '0x3317ed02a56e10fdd29bfb9bb687c9976e4eacbc59da9d4185420b8e3725370c00000000',
  },
}

export const CKB_ASSET: Asset = { code: 'CKB', decimals: 8 }

export function availableAssets(): Asset[] {
  return [RVD_ASSET]
}

export function defaultAsset(): Asset {
  return RVD_ASSET
}
