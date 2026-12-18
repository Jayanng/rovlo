// Customer wallet sessions for pay link customers.
//
// The customer proves a wallet by signing a one-time
// challenge, through the same signature machinery as shop
// wallet sign-in. The proof alone is not enough: the address
// the session binds to must be the address that identity
// controls, derived here per sign type, so a signature from
// one wallet can never claim funds to, or register a channel
// tenant against, another wallet's lock. JoyID, Rabby and
// other EVM wallets, and plain CKB secp256k1 wallets bind
// this way; any other sign type is refused plainly rather
// than bound on trust.
//
// The session token is random, shown once, stored hashed, and
// bound to the wallet record for 30 days. It opens the
// customer claim and channel routes only.

import { randomBytes } from "node:crypto";
import * as ccc from "@ckb-ccc/core";
import {
  CUSTOMER_CLAIM_CKB_BASE_UNITS,
  CUSTOMER_CLAIM_RVD_BASE_UNITS,
  CUSTOMER_FRESH_WALLET_MAX_CLEAR_BASE_UNITS,
  CUSTOMER_SESSION_DAYS,
  type CustomerClaimStatus,
  type CustomerTenantBinding,
  type CustomerWallet,
} from "rovlo-contract";
import { sha256Hex } from "./auth.js";
import {
  getCustomerLspTenant,
  getCustomerWallet,
  newId,
  nowIso,
  type CustomerSessionRow,
  type CustomerWalletRow,
  type Db,
  type TrialClaimRow,
} from "./db.js";
import type { TrialAddress, TrialLockScript } from "./trial.js";

export const CUSTOMER_TOKEN_PREFIX = "rvc_";

export interface CustomerProof {
  address: string;
  identityKey: string;
  signType: string;
  walletName: string | null;
}

function scriptMatches(actual: TrialLockScript, expected: TrialLockScript): boolean {
  return (
    actual.codeHash.toLowerCase() === expected.codeHash.toLowerCase() &&
    actual.hashType === expected.hashType &&
    actual.args.toLowerCase() === expected.args.toLowerCase()
  );
}

// The lock scripts one verified identity controls, per sign
// type. An empty answer means this sign type cannot bind an
// address here and the proof is refused.
async function expectedLockScripts(
  client: ccc.ClientPublicTestnet,
  signType: string,
  identity: string,
): Promise<TrialLockScript[]> {
  if (signType === "CkbSecp256k1") {
    if (!/^0x0[23][0-9a-fA-F]{64}$/.test(identity)) return [];
    const known = await client.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
    return [
      {
        codeHash: known.codeHash,
        hashType: known.hashType,
        args: ccc.hashCkb(identity as `0x${string}`).slice(0, 42),
      },
    ];
  }
  if (signType === "EvmPersonal") {
    if (!/^0x[0-9a-fA-F]{40}$/.test(identity)) return [];
    const account = identity.toLowerCase();
    const omni = await client.getKnownScript(ccc.KnownScript.OmniLock);
    const scripts: TrialLockScript[] = [
      { codeHash: omni.codeHash, hashType: omni.hashType, args: `0x12${account.slice(2)}00` },
      { codeHash: omni.codeHash, hashType: omni.hashType, args: `0x01${account.slice(2)}00` },
    ];
    try {
      const pw = await client.getKnownScript(ccc.KnownScript.PWLock);
      scripts.push({ codeHash: pw.codeHash, hashType: pw.hashType, args: account });
    } catch {
      // A chain without the PW lock still binds through the
      // OmniLock forms above.
    }
    return scripts;
  }
  if (signType === "JoyId") {
    let parsed: { publicKey?: unknown; keyType?: unknown };
    try {
      parsed = JSON.parse(identity) as { publicKey?: unknown; keyType?: unknown };
    } catch {
      return [];
    }
    const publicKey = typeof parsed.publicKey === "string" ? parsed.publicKey.replace(/^0x/, "") : "";
    if (!/^[0-9a-fA-F]+$/.test(publicKey) || publicKey.length % 2 !== 0) return [];
    const known = await client.getKnownScript(ccc.KnownScript.JoyId);
    // The JoyID lock args name the key algorithm and the
    // blake160 of the public key: 0x00, the algorithm byte,
    // then the 20-byte hash. Both algorithm bytes the wallet
    // issues stand here; the hash must match this key exactly.
    const keyHash = ccc.hashCkb(`0x${publicKey}` as `0x${string}`).slice(2, 42);
    return ["01", "02"].map((alg) => ({
      codeHash: known.codeHash,
      hashType: known.hashType,
      args: `0x00${alg}${keyHash}`,
    }));
  }
  return [];
}

// True only when the decoded address lock is one this
// identity controls. The identity rides inside the identity
// key after the sign type; the signature itself was verified
// by the caller before this binding runs.
export async function customerAddressBound(
  proof: CustomerProof,
  decoded: TrialAddress,
  ckbRpcUrl: string,
): Promise<boolean> {
  const identity = proof.identityKey.slice(proof.signType.length + 1);
  if (!identity) return false;
  try {
    const client = new ccc.ClientPublicTestnet({ url: ckbRpcUrl });
    const expected = await expectedLockScripts(client, proof.signType, identity);
    return expected.some((script) => scriptMatches(decoded.lockScript, script));
  } catch {
    return false;
  }
}

export function customerWalletView(wallet: CustomerWalletRow): CustomerWallet {
  return { address: wallet.address, signType: wallet.sign_type, walletName: wallet.wallet_name };
}

export function customerTenantView(db: Db, walletId: string): CustomerTenantBinding | null {
  const bound = getCustomerLspTenant(db, walletId);
  if (!bound?.tenant_id) return null;
  return { tenantId: bound.tenant_id, invoicePubkey: bound.invoice_pubkey };
}

// Creates a customer session and returns the raw token for
// the response body. The raw token is never stored.
export function createCustomerSession(db: Db, walletId: string): { token: string; expiresAt: string } {
  const token = `${CUSTOMER_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + CUSTOMER_SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  db.prepare(
    "INSERT INTO customer_sessions (token_hash, customer_wallet_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
  ).run(sha256Hex(token), walletId, createdAt, expiresAt);
  return { token, expiresAt };
}

// Resolves a customer bearer token to its wallet, or returns
// undefined when the token is unknown, expired, or not a
// customer token at all. A merchant session token never
// resolves here, and a customer token never resolves as a
// merchant session, because the tables and prefixes differ.
export function authenticateCustomer(db: Db, token: string): CustomerWalletRow | undefined {
  if (!token.startsWith(CUSTOMER_TOKEN_PREFIX)) return undefined;
  const session = db
    .prepare("SELECT * FROM customer_sessions WHERE token_hash = ?")
    .get(sha256Hex(token)) as CustomerSessionRow | undefined;
  if (!session) return undefined;
  if (session.expires_at <= nowIso()) return undefined;
  return getCustomerWallet(db, session.customer_wallet_id);
}

// The standing claim for one wallet lock inside its 24-hour
// window, shared with the landing claim: one wallet claims
// once in the window whichever door it came through. Failed
// sends never block, exactly as the landing claim reads them.
export function standingClaim(
  db: Db,
  lockHash: string,
  now: string = nowIso(),
  identityKey: string | null = null,
): TrialClaimRow | undefined {
  return db
    .prepare(
      `SELECT * FROM trial_claims
       WHERE (lock_hash = ? OR (? IS NOT NULL AND identity_key = ?))
         AND status != 'failed' AND next_claim_at > ?
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(lockHash, identityKey, identityKey, now) as TrialClaimRow | undefined;
}

// The claim state the customer page reads. A standing claim
// names its state and next claim time; no standing claim
// reads available now.
export function customerClaimStatus(
  db: Db,
  wallet: CustomerWalletRow,
  serviceAvailable: boolean,
  explorerBaseUrl: string,
): CustomerClaimStatus {
  const base = {
    serviceAvailable,
    amountRvdBaseUnits: CUSTOMER_CLAIM_RVD_BASE_UNITS,
    amountCkbBaseUnits: CUSTOMER_CLAIM_CKB_BASE_UNITS,
    freshWalletMaxClearBaseUnits: CUSTOMER_FRESH_WALLET_MAX_CLEAR_BASE_UNITS,
  };
  const standing = standingClaim(db, wallet.lock_hash, nowIso(), wallet.identity_key);
  if (!standing) {
    return {
      ...base,
      status: "available",
      canClaim: serviceAvailable,
      txHash: null,
      explorerUrl: null,
      claimedAt: null,
      nextClaimAt: null,
    };
  }
  const status =
    standing.status === "sent" ? "sent" : standing.status === "unknown" ? "unknown" : "sending";
  return {
    ...base,
    status,
    canClaim: false,
    txHash: standing.tx_hash,
    explorerUrl: standing.tx_hash ? `${explorerBaseUrl}/transaction/${standing.tx_hash}` : null,
    claimedAt: standing.created_at,
    nextClaimAt: standing.next_claim_at,
  };
}

export function newCustomerWalletId(): string {
  return newId("cus_");
}
