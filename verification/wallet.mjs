// Retailer funding wallet for the proof: a secp256k1 testnet wallet that
// funds one RVD channel. It verifies the LSP funding proposal before
// signing: funding output asset and amount, input ownership, change
// ownership, and fee bounds.
import { ccc } from "@ckb-ccc/core";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
import { readFileSync, writeFileSync, chmodSync, mkdirSync, openSync, closeSync, lstatSync, constants } from "node:fs";
import { dirname } from "node:path";
import { randomBytes, createHash } from "node:crypto";

// The Fiber channel funding lock script on CKB testnet, from
// the mesh node configuration. The funding output of a channel
// opening must carry exactly this lock template; its args bind
// the two channel parties.
const FUNDING_LOCK = {
  code_hash: "0x6c67887fe201ee0c7853f1682c0b77c0e6214044c156c7558269390a8afa6d7c",
  hash_type: "type",
};

function fundingTxDigest(transaction) {
  const canonical = JSON.stringify({
    version: transaction.version,
    cell_deps: transaction.cell_deps,
    header_deps: transaction.header_deps,
    inputs: transaction.inputs.map((i) => ({ previous_output: i.previous_output, since: i.since })),
    outputs: transaction.outputs,
    outputs_data: transaction.outputs_data,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export const RVD = {
  code_hash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
  hash_type: "type",
  args: "0x3317ed02a56e10fdd29bfb9bb687c9976e4eacbc59da9d4185420b8e3725370c00000000",
};
const CKB = 100_000_000n;
const SECP_DEP = {
  out_point: {
    tx_hash: "0xf8de3bb47d055cdf460d93a2a6e1b05f7432f9777c8c474abf4eec1d4aee5d37",
    index: "0x0",
  },
  dep_type: "dep_group",
};
const XUDT_DEP = {
  out_point: {
    tx_hash: "0xbf6fb538763efec2a70a6a3dcb7242787087e1030c4e7d86585bc63a9d337f5f",
    index: "0x0",
  },
  dep_type: "code",
};

const sameScript = (a, b) =>
  a?.code_hash === b?.code_hash && a?.hash_type === b?.hash_type && a?.args === b?.args;
// Lossless integer parsing: canonical nonnegative decimal or
// 0x hex strings, safe-integer numbers, or bigints only. A
// JSON number that lost precision is rejected, never
// converted into an exact-looking amount.
const exactInteger = (value, label) => {
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value === "string" && /^(0x[0-9a-fA-F]+|0|[1-9][0-9]*)$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new Error(`${label} is not an exact nonnegative integer`);
};
const tokenAmount = (data) => {
  if (!/^0x[0-9a-f]{32}$/.test(data)) throw new Error("invalid UDT data");
  return BigInt(`0x${data.slice(2).match(/../g).reverse().join("")}`);
};

export class RetailerWallet {
  constructor({ keyFile, ckbRpcUrl, remoteLock, remoteRvdAmount }) {
    this.ckbRpcUrl = ckbRpcUrl;
    this.remoteLock = remoteLock;
    this.remoteRvdAmount = exactInteger(remoteRvdAmount, "remote RVD amount");
    mkdirSync(dirname(keyFile), { recursive: true });
    // The key directory and any existing key file must be plain
    // filesystem entries. A symlink at either place is fatal and
    // is never followed, on creation or on load.
    const dirStat = lstatSync(dirname(keyFile));
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error("unsafe wallet key directory");
    let keyStat = null;
    try {
      keyStat = lstatSync(keyFile);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    if (keyStat === null) {
      // Exclusive creation: a pre-planted symlink at the key
      // path is fatal, never followed.
      const fd = openSync(keyFile, "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ privateKey: "0x" + randomBytes(32).toString("hex") }));
      } finally {
        closeSync(fd);
      }
      chmodSync(keyFile, 0o600);
      keyStat = lstatSync(keyFile);
    }
    if (keyStat.isSymbolicLink() || !keyStat.isFile()) throw new Error("unsafe wallet key file");
    const keyFd = openSync(keyFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      this.privateKey = JSON.parse(readFileSync(keyFd, "utf8")).privateKey;
    } finally {
      closeSync(keyFd);
    }
    this.client = new ccc.ClientPublicTestnet({ url: ckbRpcUrl, fallbacks: [] });
    this.signer = new ccc.SignerCkbPrivateKey(this.client, this.privateKey);
    this.approvedTerms = undefined;
  }
  async lockScript() {
    const obj = await this.signer.getAddressObjSecp256k1();
    const s = obj.script;
    return { code_hash: s.codeHash, hash_type: s.hashType, args: s.args };
  }
  async address() {
    return (await this.signer.getAddressObjSecp256k1()).toString();
  }
  async getFundingTerms() {
    const lock = await this.lockScript();
    return {
      fundingAmount: 1000n * CKB, // 1000 RVD in base units (8 decimals)
      // The LSP contributes CKB capacity only on a UDT channel; it does not
      // automatically contribute UDTs. Inbound RVD capacity is created by an
      // outgoing payment shifting balance to the LSP side.
      remoteFundingAmount: 0n,
      fundingLockScript: lock,
      shutdownScript: lock,
      fundingLockScriptCellDeps: [SECP_DEP, XUDT_DEP],
      udtTypeScript: RVD,
      commitmentDelayEpoch: 1099511627777n,
      commitmentFeeRate: 1000n,
      fundingFeeRate: 1000n,
      closeFeeRate: 1000n,
      maxFundingFee: CKB,
      maxWalletDebit: 400n * CKB,
    };
  }
  async liveCell(outPoint) {
    const res = await fetch(this.ckbRpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "get_live_cell", params: [outPoint, true] }),
    });
    const body = await res.json();
    return body.result;
  }
  async verifyFunding(transaction, terms, network) {
    // Deep private snapshot before any await: validation,
    // hashing, and approval bind only to this copy, so a
    // caller mutating its object during a live-cell request
    // can never change what was checked or approved.
    transaction = structuredClone(transaction);
    terms = structuredClone(terms);
    network = structuredClone(network);
    const lock = await this.lockScript();
    console.log("verifyFunding terms: local", terms.fundingAmount.toString(), "remote", terms.remoteFundingAmount.toString());
    console.log("funding tx inputs:", JSON.stringify(transaction.inputs.map((i) => i.previous_output)));
    console.log("funding tx outputs:", JSON.stringify(transaction.outputs.map((o, i) => ({ capacity: o.capacity, type: o.type?.args?.slice(0, 12) ?? null, data: transaction.outputs_data[i].slice(0, 20) }))));
    if (!sameScript(terms.fundingLockScript, lock) || !sameScript(terms.shutdownScript, lock)) {
      throw new Error("funding terms name a different wallet");
    }
    if (!sameScript(terms.udtTypeScript, RVD)) throw new Error("funding asset is not RVD");
    const tx = transaction;
    if (tx.version !== "0x0" || tx.header_deps.length || !tx.inputs.length || !tx.outputs.length
      || tx.outputs.length !== tx.outputs_data.length) {
      throw new Error("malformed funding transaction");
    }
    // The network template supplied by the SDK is the
    // independent source for the channel funding lock script:
    // it must be the testnet Fiber funding lock template with
    // empty args, and every cell dep in the proposal must be
    // in the network or wallet allowlist.
    if (network?.fundingLock?.code_hash !== FUNDING_LOCK.code_hash
      || network?.fundingLock?.hash_type !== FUNDING_LOCK.hash_type
      || network?.fundingLock?.args !== "0x") {
      throw new Error("network funding lock template differs from the Fiber channel funding lock");
    }
    const sameDep = (a, b) => a?.dep_type === b?.dep_type
      && a?.out_point?.tx_hash === b?.out_point?.tx_hash
      && exactInteger(a?.out_point?.index, "cell dep index") === exactInteger(b?.out_point?.index, "cell dep index");
    const allowedDeps = [...(network.fundingCellDeps ?? []), ...(terms.fundingLockScriptCellDeps ?? [])];
    if (!tx.cell_deps.every((dep) => allowedDeps.some((allowed) => sameDep(dep, allowed)))) {
      throw new Error("funding transaction carries an unapproved cell dependency");
    }
    let inCap = 0n, outCap = 0n, localCap = 0n, remoteCap = 0n, localTokens = 0n, remoteTokens = 0n;
    let totalInTokens = 0n, totalOutTokens = 0n;
    const seen = new Set();
    for (const input of tx.inputs) {
      const key = `${input.previous_output.tx_hash}:${exactInteger(input.previous_output.index, "input outpoint index")}`;
      if (seen.has(key) || exactInteger(input.since, "input since") !== 0n) throw new Error("duplicate or restricted input");
      seen.add(key);
      const cell = await this.liveCell(input.previous_output);
      if (cell.status !== "live" || !cell.cell) throw new Error("funding input is not live");
      const { output, data } = cell.cell;
      const capacity = exactInteger(output.capacity, "cell capacity");
      inCap += capacity;
      const isRvd = sameScript(output.type, RVD);
      if (output.type && !isRvd) throw new Error("funding input carries an unknown asset");
      if (isRvd) totalInTokens += tokenAmount(data.content);
      if (sameScript(output.lock, lock)) {
        localCap += capacity;
        if (isRvd) localTokens += tokenAmount(data.content);
      } else if (sameScript(output.lock, this.remoteLock)) {
        remoteCap += capacity;
        if (isRvd) remoteTokens += tokenAmount(data.content);
      } else {
        throw new Error("funding input belongs to a third party");
      }
    }
    const funding = tx.outputs[0];
    if (!sameScript(funding.type, RVD)) throw new Error("funding output is not RVD");
    // The funding output must be locked to the Fiber channel
    // funding lock, never to a party-controlled lock: exact
    // network template code hash and hash type, with the
    // 20-byte party-binding args, and never the wallet,
    // remote, or shutdown lock. Shape alone does not prove
    // the args name this channel's parties, so approval here
    // only records the complete lock; the signature is
    // released at sign time only after the SDK signer has
    // validated the opening context against the approved
    // channel keys (its commitment signing refuses a funding
    // lock whose aggregation does not match those keys) and
    // the confirmation policy has approved both opening
    // commitment lanes for the bound channel. That proof is
    // required explicitly in signFundingTransaction, and the
    // full lock is bound into the approval digest below.
    if (funding.lock?.code_hash !== network.fundingLock.code_hash
      || funding.lock?.hash_type !== network.fundingLock.hash_type
      || typeof funding.lock?.args !== "string" || !/^0x[0-9a-f]{40}$/.test(funding.lock.args)
      || sameScript(funding.lock, lock)
      || sameScript(funding.lock, this.remoteLock)
      || sameScript(funding.lock, terms.shutdownScript)) {
      throw new Error("funding output lock is not the Fiber channel funding lock");
    }
    this.approvedFundingLock = {
      code_hash: funding.lock.code_hash,
      hash_type: funding.lock.hash_type,
      args: funding.lock.args,
    };
    console.log("funding output lock recorded for opening-context binding:", JSON.stringify(this.approvedFundingLock));
    console.log(
      "funding proposal: outputs[0] tokens",
      tokenAmount(tx.outputs_data[0]).toString(),
      "expected",
      (terms.fundingAmount + terms.remoteFundingAmount).toString(),
      "inputs",
      tx.inputs.length,
      "outputs",
      tx.outputs.length,
    );
    if (tokenAmount(tx.outputs_data[0]) !== terms.fundingAmount + terms.remoteFundingAmount) {
      throw new Error("funding output amount differs from both contributions");
    }
    totalOutTokens += tokenAmount(tx.outputs_data[0]);
    for (let i = 0; i < tx.outputs.length; i++) {
      const output = tx.outputs[i];
      const capacity = exactInteger(output.capacity, "cell capacity");
      outCap += capacity;
      if (i === 0) continue;
      if (sameScript(output.type, RVD)) totalOutTokens += tokenAmount(tx.outputs_data[i]);
      const isRvd = sameScript(output.type, RVD);
      if (output.type && !isRvd) throw new Error("change output carries an unknown asset");
      if (sameScript(output.lock, lock)) {
        localCap -= capacity;
        if (isRvd) localTokens -= tokenAmount(tx.outputs_data[i]);
      } else if (sameScript(output.lock, this.remoteLock)) {
        remoteCap -= capacity;
        if (isRvd) remoteTokens -= tokenAmount(tx.outputs_data[i]);
      } else {
        throw new Error("change output belongs to a third party");
      }
    }
    if (inCap < outCap || inCap - outCap > terms.maxFundingFee) throw new Error("funding fee exceeds limit");
    // Exact RVD conservation: every RVD input is accounted for
    // by the funding output plus change, and each side's net
    // debit equals its agreed contribution exactly. Excess
    // remote tokens can never disappear silently.
    if (totalInTokens !== totalOutTokens) throw new Error("funding RVD inputs do not equal RVD outputs");
    if (localTokens !== terms.fundingAmount) throw new Error("wallet RVD debit differs from contribution");
    if (remoteTokens !== terms.remoteFundingAmount) throw new Error("LSP RVD contribution differs from the agreed amount");
    if (localCap < 0n || localCap > terms.maxWalletDebit) throw new Error("wallet CKB debit exceeds limit");
    // Approval is bound to this exact transaction: a canonical
    // digest over every signing-relevant field (version, deps,
    // inputs with since values, outputs including the funding
    // lock, and outputs data). Signing requires an exact
    // digest match, revalidates that every input is still
    // live, and consumes the approval so it cannot be reused.
    this.approvedTerms = terms;
    this.approvedDigest = fundingTxDigest(tx);
    this.approvedInputs = structuredClone(tx.inputs.map((input) => input.previous_output));
    return structuredClone(this.approvedInputs);
  }
  async signFundingTransaction(transaction) {
    // Snapshot and claim the approval synchronously, before
    // the first await: a concurrent call cannot reuse the
    // approval, and caller mutation during revalidation
    // cannot enter the signed transaction. Any failure
    // after the claim requires fresh verification.
    transaction = structuredClone(transaction);
    if (!this.approvedTerms || !this.approvedDigest) throw new Error("verify the funding transaction first");
    const approvedDigest = this.approvedDigest;
    const approvedFundingLock = this.approvedFundingLock;
    this.approvedTerms = null;
    this.approvedDigest = null;
    this.approvedInputs = null;
    this.approvedFundingLock = null;
    if (fundingTxDigest(transaction) !== approvedDigest) {
      throw new Error("funding transaction differs from the verified proposal; refusing to sign");
    }
    // Bind the signature to the verified opening context:
    // the recorded funding lock must still be the proposal's
    // output lock, and the opening commitment proof must
    // show the SDK signer validated this opening against the
    // approved channel keys with both opening lanes approved
    // for the bound channel. Without that proof the args
    // are only shape-checked and signing is refused.
    if (!approvedFundingLock || !sameScript(transaction.outputs?.[0]?.lock, approvedFundingLock)) {
      throw new Error("funding output lock differs from the recorded lock; refusing to sign");
    }
    if (typeof this.openingCommitmentProof !== "function" || this.openingCommitmentProof() !== true) {
      throw new Error("opening commitment proof missing; refusing to sign funding transaction");
    }
    console.log("opening commitment proof verified; funding lock bound to the approved channel opening");
    for (const input of transaction.inputs) {
      const cell = await this.liveCell(input.previous_output);
      if (cell.status !== "live" || !cell.cell) throw new Error("verified funding input is no longer live; refusing to sign");
    }
    const lock = JsonRpcTransformers.scriptTo(await this.lockScript());
    class LocalSigner extends ccc.SignerCkbPrivateKey {
      async getRelatedScripts() {
        return [{ script: lock, cellDeps: [] }];
      }
    }
    const signer = new LocalSigner(this.client, this.privateKey);
    const tx = JsonRpcTransformers.transactionTo({
      ...transaction,
      outputs: transaction.outputs.map((output) => ({ ...output, type: output.type ?? undefined })),
    });
    await tx.prepareSighashAllWitness(lock, 65, this.client);
    const signed = await signer.signOnlyTransaction(tx);
    return { ...transaction, witnesses: signed.witnesses };
  }
}
