// Trial claims from the landing page.
//
// A customer wallet claims 100 trial RVD and 170 testnet CKB in
// one issuer transaction, once per wallet lock hash every 24
// hours. The RVD rides in its own xUDT cell at exactly the
// capacity that cell occupies, and the 170 CKB rides in a plain
// cell beside it, raised to the plain cell occupied capacity
// when a longer lock script needs more. The issuer key stays
// on the server: it is read from configuration, used to sign,
// and never returned, logged, or written into a record.
//
// Sending is injectable. Production sends through CCC against
// the configured CKB endpoint. A capture path writes each send
// to a local file as JSON lines instead, the same local test
// delivery the mail and push captures use, and tests may
// inject a sender directly. A send failure is classified
// definite when the transaction definitely did not land (the
// build failed, or the node refused the broadcast), so the
// claim reservation can roll back, and unknown when the
// broadcast outcome could not be confirmed, so the reservation
// stands and funds are never sent twice.

import { appendFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import * as ccc from "@ckb-ccc/core";
import type { Config } from "./config.js";
import { RVD_TYPE_SCRIPT } from "./liquidity.js";

export const TRIAL_RVD_BASE_UNITS = "10000000000";
export const TRIAL_CKB_BASE_UNITS = "17000000000";
export const TRIAL_CLAIM_WINDOW_MS = 24 * 60 * 60 * 1000;
export const TRIAL_DEMO_SALE_BASE_UNITS = "500000000";
export const TRIAL_DEMO_ADVANCE_BASE_UNITS = "10000000000";
export const TRIAL_SUPPLIER_SHARE_BPS = 6000;

export interface TrialLockScript {
  codeHash: string;
  hashType: string;
  args: string;
}

export interface TrialAddress {
  address: string;
  lockScript: TrialLockScript;
  lockHash: string;
}

// Decodes a customer address against the testnet client. A
// mainnet address, a malformed address, and an address for
// another network all refuse here, before any record is
// reserved. The lock hash is the identity the 24-hour rule
// counts on, so two spellings of one wallet lock share one
// claim window.
export async function decodeTrialAddress(address: string, ckbRpcUrl: string): Promise<TrialAddress | null> {
  const trimmed = address.trim();
  if (!trimmed.startsWith("ckt1") || trimmed.length > 200 || /\s/.test(trimmed)) return null;
  try {
    const client = new ccc.ClientPublicTestnet({ url: ckbRpcUrl });
    const decoded = await ccc.Address.fromString(trimmed, client);
    const lockScript: TrialLockScript = {
      codeHash: decoded.script.codeHash,
      hashType: decoded.script.hashType,
      args: decoded.script.args,
    };
    return { address: trimmed, lockScript, lockHash: decoded.script.hash() };
  } catch {
    return null;
  }
}

export interface TrialClaimSendRequest {
  address: string;
  lockScript: TrialLockScript;
  amountRvdBaseUnits: string;
  amountCkbBaseUnits: string;
}

export interface TrialClaimSender {
  // Sends the claim transaction. onTxHash runs with the
  // transaction hash before broadcast where the sender knows
  // it, so the reservation record carries the hash even if
  // the process stops mid-send.
  send(request: TrialClaimSendRequest, onTxHash?: (txHash: string) => void): Promise<{ txHash: string }>;
}

export class TrialSendError extends Error {
  readonly definite: boolean;
  readonly txHash: string | null;
  constructor(definite: boolean, txHash: string | null = null) {
    super(definite ? "The trial claim could not be sent." : "The trial claim send could not be confirmed.");
    this.definite = definite;
    this.txHash = txHash;
  }
}

// The reservation record must carry the hash before broadcast.
// If recording it fails, nothing broadcasts: a definite
// failure the caller can roll back, never a sent claim with
// no hash on record.
function recordTxHash(
  onTxHash: ((txHash: string) => void) | undefined,
  txHash: string,
): void {
  try {
    if (onTxHash) onTxHash(txHash);
  } catch {
    throw new TrialSendError(true);
  }
}

function u128Le(amount: bigint): `0x${string}` {
  const bytes = new Uint8Array(16);
  let rest = amount;
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}` as `0x${string}`;
}

export interface TrialOutput {
  lock: TrialLockScript;
  type?: TrialLockScript;
  capacityBaseUnits: string;
  data: string;
}

// The two outputs one claim pays the customer wallet: the RVD
// cell at its occupied capacity, and the plain CKB cell at
// the claim amount or its occupied capacity, whichever is
// larger. Occupied capacity is computed from the actual lock
// script, so a wallet with a longer lock still receives cells
// the chain accepts.
export function trialClaimOutputs(request: TrialClaimSendRequest): TrialOutput[] {
  const lock = ccc.Script.from({
    codeHash: request.lockScript.codeHash as `0x${string}`,
    hashType: request.lockScript.hashType as ccc.HashType,
    args: request.lockScript.args as `0x${string}`,
  });
  const type = ccc.Script.from({
    codeHash: RVD_TYPE_SCRIPT.codeHash as `0x${string}`,
    hashType: RVD_TYPE_SCRIPT.hashType as ccc.HashType,
    args: RVD_TYPE_SCRIPT.args as `0x${string}`,
  });
  const rvdCell = ccc.CellOutput.from({ lock, type, capacity: 0n });
  const plainCell = ccc.CellOutput.from({ lock, capacity: 0n });
  const plainOccupied = BigInt(plainCell.occupiedSize) * 100_000_000n;
  const ckbAmount = BigInt(request.amountCkbBaseUnits);
  const rvdData = u128Le(BigInt(request.amountRvdBaseUnits));
  // Occupied size counts the output and its scripts; the cell
  // data rides on top, so the RVD cell capacity covers both.
  const rvdOccupied = BigInt(rvdCell.occupiedSize + (rvdData.length - 2) / 2) * 100_000_000n;
  return [
    {
      lock: request.lockScript,
      type: { ...RVD_TYPE_SCRIPT },
      capacityBaseUnits: rvdOccupied.toString(),
      data: rvdData,
    },
    {
      lock: request.lockScript,
      capacityBaseUnits: (ckbAmount > plainOccupied ? ckbAmount : plainOccupied).toString(),
      data: "0x",
    },
  ];
}

// The production sender: one issuer transaction carrying both
// outputs, built and signed with the issuer key and broadcast
// through the configured CKB endpoint. Build and signing
// failures are definite. A node refusal at broadcast is
// definite, a duplicate already in the pool is a send that
// landed, and anything else at broadcast is unknown because
// the transaction may have reached the node.
class CccTrialSender implements TrialClaimSender {
  constructor(private readonly config: Config) {}

  async send(request: TrialClaimSendRequest, onTxHash?: (txHash: string) => void): Promise<{ txHash: string }> {
    const client = new ccc.ClientPublicTestnet({ url: this.config.ckbRpcUrl });
    let signed: ccc.Transaction;
    try {
      const signer = new ccc.SignerCkbPrivateKey(client, this.config.trialFaucetKey as `0x${string}`);
      const tx = ccc.Transaction.default();
      for (const output of trialClaimOutputs(request)) {
        tx.addOutput(
          {
            lock: ccc.Script.from({
              codeHash: output.lock.codeHash as `0x${string}`,
              hashType: output.lock.hashType as ccc.HashType,
              args: output.lock.args as `0x${string}`,
            }),
            ...(output.type
              ? {
                  type: ccc.Script.from({
                    codeHash: output.type.codeHash as `0x${string}`,
                    hashType: output.type.hashType as ccc.HashType,
                    args: output.type.args as `0x${string}`,
                  }),
                }
              : {}),
            capacity: BigInt(output.capacityBaseUnits),
          },
          output.data as `0x${string}`,
        );
      }
      const rvdType = ccc.Script.from({
        codeHash: RVD_TYPE_SCRIPT.codeHash as `0x${string}`,
        hashType: RVD_TYPE_SCRIPT.hashType as ccc.HashType,
        args: RVD_TYPE_SCRIPT.args as `0x${string}`,
      });
      const xudtKnown = await client.getKnownScript(ccc.KnownScript.XUdt);
      for (const info of xudtKnown.cellDeps) tx.addCellDeps(info.cellDep);
      const secpKnown = await client.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
      for (const info of secpKnown.cellDeps) tx.addCellDeps(info.cellDep);
      // Select issuer inputs by hand and return RVD change to the
      // issuer. The issuer lock is the xUDT owner lock, so a
      // builder that only asks for enough UDT can consume a large
      // RVD cell without creating UDT change and burn the rest.
      const issuerAddress = await signer.getRecommendedAddressObj();
      const rvdCells: { cell: ccc.Cell; amount: bigint }[] = [];
      const plainCells: ccc.Cell[] = [];
      for await (const cell of client.findCells({
        script: issuerAddress.script,
        scriptType: "lock",
        scriptSearchMode: "exact",
      })) {
        if (cell.cellOutput.type && cell.cellOutput.type.eq(rvdType)) {
          rvdCells.push({ cell, amount: BigInt(ccc.numToHex(ccc.udtBalanceFrom(cell.outputData))) });
        } else if (!cell.cellOutput.type) {
          plainCells.push(cell);
        }
      }
      const wanted = BigInt(request.amountRvdBaseUnits);
      rvdCells.sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0));
      const exact = rvdCells.find((entry) => entry.amount === wanted);
      const selectedRvd = exact ? [exact] : [];
      if (!exact) {
        let total = 0n;
        for (const entry of rvdCells) {
          selectedRvd.push(entry);
          total += entry.amount;
          if (total >= wanted) break;
        }
        if (total < wanted) throw new Error("The issuer wallet holds too little RVD for a claim.");
      }
      const selectedRvdTotal = selectedRvd.reduce((sum, entry) => sum + entry.amount, 0n);
      for (const entry of selectedRvd) tx.addInput(entry.cell);
      if (selectedRvdTotal > wanted) {
        const changeCell = ccc.CellOutput.from({ lock: issuerAddress.script, type: rvdType, capacity: 0n });
        const changeData = u128Le(selectedRvdTotal - wanted);
        const changeCapacity = BigInt(changeCell.occupiedSize + 16) * 100_000_000n;
        tx.addOutput(
          { lock: issuerAddress.script, type: rvdType, capacity: changeCapacity },
          changeData,
        );
      }
      const outputCapacity = tx.outputs.reduce(
        (sum, output) => sum + BigInt(ccc.numToHex(output.capacity)),
        0n,
      );
      const inputCapacity = selectedRvd.reduce(
        (sum, entry) => sum + BigInt(ccc.numToHex(entry.cell.cellOutput.capacity)),
        0n,
      );
      // Plain capacity covers the outputs, a plain change cell,
      // and the fee, so fee completion never reaches for an RVD
      // cell as capacity.
      const plainWanted = outputCapacity + 70n * 100_000_000n - inputCapacity;
      if (plainWanted > 0n) {
        plainCells.sort((a, b) => {
          const av = BigInt(ccc.numToHex(a.cellOutput.capacity));
          const bv = BigInt(ccc.numToHex(b.cellOutput.capacity));
          return av > bv ? -1 : av < bv ? 1 : 0;
        });
        let plainTotal = 0n;
        for (const cell of plainCells) {
          tx.addInput(cell);
          plainTotal += BigInt(ccc.numToHex(cell.cellOutput.capacity));
          if (plainTotal >= plainWanted) break;
        }
        if (plainTotal < plainWanted) throw new Error("The issuer wallet holds too little CKB for a claim.");
      }
      await tx.completeFeeBy(signer);
      signed = await signer.signTransaction(tx);
    } catch {
      // The issuer key, the node answer, and the build detail
      // never leave this module; the caller answers one plain
      // failure and rolls the reservation back.
      throw new TrialSendError(true);
    }
    const txHash = signed.hash();
    recordTxHash(onTxHash, txHash);
    try {
      const broadcastHash = await client.sendTransaction(signed);
      return { txHash: broadcastHash };
    } catch (error) {
      if (error instanceof ccc.ErrorClientDuplicatedTransaction) {
        return { txHash };
      }
      const message = error instanceof Error ? error.message : "";
      if (
        error instanceof ccc.JsonRpcError ||
        /verification|scriptnotfound|rejected|invalid|insufficient|capacity/i.test(message)
      ) {
        throw new TrialSendError(true, txHash);
      }
      throw new TrialSendError(false, txHash);
    }
  }
}

// The local test delivery: each send appends one JSON line
// naming the address and amounts, with a transaction hash
// derived from the send itself. Nothing leaves the machine.
class CaptureTrialSender implements TrialClaimSender {
  constructor(private readonly capturePath: string) {}

  async send(request: TrialClaimSendRequest, onTxHash?: (txHash: string) => void): Promise<{ txHash: string }> {
    const txHash = `0x${createHash("sha256")
      .update(`${request.address}:${request.amountRvdBaseUnits}:${request.amountCkbBaseUnits}:${randomBytes(16).toString("hex")}`)
      .digest("hex")}`;
    recordTxHash(onTxHash, txHash);
    try {
      appendFileSync(
        this.capturePath,
        `${JSON.stringify({
          address: request.address,
          lockScript: request.lockScript,
          amountRvdBaseUnits: request.amountRvdBaseUnits,
          amountCkbBaseUnits: request.amountCkbBaseUnits,
          txHash,
        })}\n`,
      );
    } catch {
      throw new TrialSendError(true, txHash);
    }
    return { txHash };
  }
}

// The sender this deployment runs, or null when trial claims
// are not configured. The capture path takes the place of the
// issuer key, exactly as the mail capture takes the place of
// the mail provider key.
export function createTrialSender(config: Config): TrialClaimSender | null {
  if (config.trialCapturePath.length > 0) return new CaptureTrialSender(config.trialCapturePath);
  if (config.trialFaucetKey.length > 0) return new CccTrialSender(config);
  return null;
}
