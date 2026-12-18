// App-held receiving channels through the hosted LSP node.
//
// The backend holds the LSP operator token and never returns it to
// a client. Registration forwards the app's signed tenant request
// to the node and binds the resulting tenant to the signed-in
// merchant. The network configuration served to apps is generated
// from the node's own configuration file and live node reads, so
// the values an app builds transactions from always match the node
// it will talk to. Asset-specific values, above all the commitment
// cell dep count, are computed per asset from the node scripts and
// the node whitelist, never copied by hand per asset.
//
// Error handling in this module is deliberately closed: node and
// chain responses are never copied into thrown errors, logs, or
// client responses. Every failure leaves as one of two kinds,
// rejected (the node's verdict on the request itself) or
// unavailable (anything else, retryable), with a fixed message.

import { readFileSync, statSync } from "node:fs";
import { JSON_SCHEMA, load as parseYaml } from "js-yaml";
import type { Config } from "./config.js";
import type {
  LiquidityAssetTotal,
  LspCellDep,
  LspNetworkConfig,
  LspRegistrationRequest,
  UdtTypeScript,
} from "rovlo-contract";
import { RVD_TYPE_SCRIPT, assetCodeOf } from "./liquidity.js";
import type { ChannelDetail } from "./fiber.js";

export class LspError extends Error {
  readonly kind: "rejected" | "unavailable";
  // Machine-readable refusal reason for rejected errors, so the
  // app can tell a stale signing time or a consumed request
  // identifier from a plain refusal and recover correctly.
  readonly reason: string;
  constructor(kind: "rejected" | "unavailable", message: string, reason = "registration_refused") {
    super(message);
    this.kind = kind;
    this.reason = reason;
  }
}

interface NodeScript {
  script: UdtTypeScript;
  cellDeps: Array<
    | { kind: "type_id"; script: UdtTypeScript }
    | { kind: "cell_dep"; outPoint: { txHash: string; index: string }; depType: "code" | "dep_group" }
  >;
}

interface NodeScripts {
  chain: string;
  fundingLock: NodeScript;
  commitmentLock: NodeScript;
  // The UDT whitelist as the configuration file states it. The
  // running node reports its own whitelist over RPC; the two are
  // compared on every config build so a file edited ahead of a
  // node restart is refused instead of served.
  udtWhitelist: Array<{ name: string; script: UdtTypeScript; autoAcceptAmount: string }>;
}

// Resolved type_id out points are re-resolved after this interval.
// A type_id script cell can be replaced by an upgrade at a new out
// point; a bounded cache keeps the served dependencies current
// without a chain read on every config request.
const DEP_RESOLUTION_TTL_MS = 120_000;
// Timestamps from the node must land inside a sane window before
// they are converted. Anything outside is treated as a broken node
// response, never passed to a date conversion that could throw.
const MAX_TIMESTAMP_MS = 4_102_444_800_000n; // 2100-01-01T00:00:00Z

function unavailable(message: string): LspError {
  return new LspError("unavailable", message);
}

function parseHexMs(value: unknown): bigint {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw unavailable("The LSP node returned an incomplete response.");
  }
  const ms = BigInt(value);
  if (ms <= 0n || ms > MAX_TIMESTAMP_MS) {
    throw unavailable("The LSP node returned an incomplete response.");
  }
  return ms;
}

// Invoice expiry rides in seconds, and an expiry of 0 is a real
// value (no expiry window), so it parses on its own bounds
// rather than the millisecond timestamp guard.
function parseExpirySeconds(value: unknown): bigint {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw unavailable("The LSP node returned an incomplete response.");
  }
  const seconds = BigInt(value);
  if (seconds > 315_576_000n) {
    throw unavailable("The LSP node returned an incomplete response.");
  }
  return seconds;
}

function readScript(raw: unknown): UdtTypeScript {
  const s = raw as { code_hash?: unknown; hash_type?: unknown; args?: unknown } | undefined;
  if (
    !s ||
    typeof s.code_hash !== "string" ||
    !/^0x[0-9a-f]{64}$/.test(s.code_hash) ||
    !["type", "data", "data1", "data2"].includes(s.hash_type as string) ||
    typeof s.args !== "string" ||
    !/^0x([0-9a-f]{2})*$/.test(s.args)
  ) {
    throw unavailable("The LSP node configuration carries a malformed script.");
  }
  return {
    codeHash: s.code_hash,
    hashType: s.hash_type as UdtTypeScript["hashType"],
    args: s.args,
  };
}

// Reads the lock script entries from the LSP node configuration.
// The file is parsed as YAML and walked structurally; every value
// taken from it is validated before use, and a file that does not
// carry both lock scripts with well-formed dependencies is refused
// as unavailable rather than served in part.
export function parseNodeScripts(configPath: string): NodeScripts {
  let document: unknown;
  try {
    // The JSON schema keeps hex values as strings. The default
    // YAML schema reads 0x-prefixed hashes as numbers and destroys
    // them, which is exactly the failure this parse must not have.
    document = parseYaml(readFileSync(configPath, "utf8"), { schema: JSON_SCHEMA });
  } catch {
    throw unavailable("The LSP node configuration could not be read.");
  }
  const fiber = (document as { fiber?: { chain?: unknown; scripts?: unknown } } | undefined)?.fiber;
  const chain = typeof fiber?.chain === "string" ? fiber.chain : "";
  const entries = Array.isArray(fiber?.scripts) ? fiber.scripts : [];
  const scripts = new Map<string, NodeScript>();
  for (const entry of entries) {
    const e = entry as { name?: unknown; script?: unknown; cell_deps?: unknown } | undefined;
    if (!e || typeof e.name !== "string") continue;
    if (e.name !== "FundingLock" && e.name !== "CommitmentLock") continue;
    const cellDeps: NodeScript["cellDeps"] = [];
    const rawDeps = Array.isArray(e.cell_deps) ? e.cell_deps : [];
    for (const rawDep of rawDeps) {
      const dep = rawDep as {
        type_id?: unknown;
        cell_dep?: { out_point?: { tx_hash?: unknown; index?: unknown }; dep_type?: unknown };
      } | undefined;
      if (dep?.type_id !== undefined) {
        cellDeps.push({ kind: "type_id", script: readScript(dep.type_id) });
      } else if (dep?.cell_dep) {
        const outPoint = dep.cell_dep.out_point;
        if (
          typeof outPoint?.tx_hash !== "string" ||
          !/^0x[0-9a-f]{64}$/.test(outPoint.tx_hash) ||
          typeof outPoint.index !== "string" ||
          !/^0x(0|[1-9a-f][0-9a-f]{0,7})$/.test(outPoint.index) ||
          !["code", "dep_group"].includes(dep.cell_dep.dep_type as string)
        ) {
          throw unavailable("The LSP node configuration carries a malformed cell dependency.");
        }
        cellDeps.push({
          kind: "cell_dep",
          outPoint: { txHash: outPoint.tx_hash, index: outPoint.index },
          depType: dep.cell_dep.dep_type as "code" | "dep_group",
        });
      } else {
        throw unavailable("The LSP node configuration carries a malformed cell dependency.");
      }
    }
    scripts.set(e.name, { script: readScript(e.script), cellDeps });
  }
  const fundingLock = scripts.get("FundingLock");
  const commitmentLock = scripts.get("CommitmentLock");
  if (!chain || !fundingLock || !commitmentLock || fundingLock.cellDeps.length === 0 || commitmentLock.cellDeps.length === 0) {
    throw unavailable("The LSP node configuration carries no funding or commitment lock script.");
  }
  const ckb = (document as { ckb?: { udt_whitelist?: unknown } } | undefined)?.ckb;
  const whitelistEntries = Array.isArray(ckb?.udt_whitelist) ? ckb.udt_whitelist : [];
  const udtWhitelist: NodeScripts["udtWhitelist"] = [];
  for (const entry of whitelistEntries) {
    const e = entry as { name?: unknown; script?: unknown; auto_accept_amount?: unknown } | undefined;
    if (!e || typeof e.name !== "string" || e.name.length === 0) {
      throw unavailable("The LSP node configuration carries a malformed UDT whitelist entry.");
    }
    const amount = e.auto_accept_amount;
    if ((typeof amount !== "number" && typeof amount !== "string") || !/^[0-9]+$/.test(String(amount))) {
      throw unavailable("The LSP node configuration carries a malformed UDT whitelist entry.");
    }
    udtWhitelist.push({ name: e.name, script: readScript(e.script), autoAcceptAmount: String(amount) });
  }
  return { chain, fundingLock, commitmentLock, udtWhitelist };
}

interface NodeInfo {
  pubkey: string;
  chain_hash?: string;
  default_funding_lock_script: { code_hash: string; hash_type: string; args: string };
  open_channel_auto_accept_min_ckb_funding_amount: string;
  udt_cfg_infos?: Array<{
    name: string;
    script: { code_hash: string; hash_type: string; args: string };
    auto_accept_amount: string;
    cell_deps: unknown[];
  }>;
}

export interface LspParsedInvoice {
  amountBaseUnits: string | null;
  paymentHash: string;
  payeePublicKey: string;
  udtTypeScript: UdtTypeScript | null;
  expiresAtMs: bigint | null;
}

// One payment delivery as the LSP node records it: a payment the
// node received for a tenant and delivered to the tenant channel.
// Status "succeeded" means the delivery completed and the tenant
// holds the funds; any other status means the payment has not
// landed on the tenant channel yet.
export interface LspPaymentDelivery {
  paymentHash: string;
  tenantId: string;
  channelId: string;
  status: string;
  createdAtMs: bigint;
  updatedAtMs: bigint;
}

// One hosted payer payment as the LSP node records it. The
// fee is the exact routing fee that left the payer channel.
// Rovlo fee cover reads this record with the operator token;
// a customer page fee claim is never trusted in its place.
export interface LspTenantPayment {
  paymentHash: string;
  status: string;
  amountBaseUnits: string | null;
  feeBaseUnits: string;
}

export interface LspTenantRecord {
  tenantId: string;
  invoicePubkey: string;
  channels: Array<{ channelId: string; fundingUdtTypeScript?: UdtTypeScript }>;
}

// Aggregate outbound liquidity of the receiving service. Only
// sums leave this module: no tenant, channel, or peer detail
// for app-held channels is ever returned to a caller.
export interface LspLiquidityAggregate {
  nodePublicKey: string;
  readyChannels: number;
  aggregateOutbound: LiquidityAssetTotal[];
  routeToHubOutbound: LiquidityAssetTotal[];
  routeRvdOutboundBaseUnits: string | null;
}

export interface LspRegistrationResult {
  tenantId: string;
  accessToken: string;
  expiresAtMs: bigint;
  tenant: {
    tenantId: string;
    rootSignerPubkey: string;
    invoicePubkey: string;
    channels: Array<{
      channelId: string;
      fundingUdtTypeScript?: UdtTypeScript;
      online: boolean;
    }>;
    createdAt: string;
    runtimeStatus: "cold" | "active";
  };
}

export class LspService {
  private readonly config: Config;
  private scriptsCache: { mtimeMs: number; scripts: NodeScripts } | null = null;
  private resolvedDeps = new Map<string, { dep: LspCellDep; resolvedAtMs: number }>();
  private genesisHash: string | null = null;
  private rpcId = 0;

  constructor(config: Config) {
    this.config = config;
  }

  // App-held channels are available only when every value the
  // service needs is present and usable. Anything missing answers
  // 503 at the endpoint instead of failing mid-request.
  get configured(): boolean {
    if (this.config.lspOperatorToken.length === 0 || this.config.lspNodeConfigPath.length === 0) return false;
    try {
      new URL(this.config.lspRpcUrl);
      new URL(this.config.ckbRpcUrl);
      const ws = new URL(this.config.lspWsUrl);
      if (ws.protocol !== "ws:" && ws.protocol !== "wss:") return false;
    } catch {
      return false;
    }
    return true;
  }

  private scripts(): NodeScripts {
    const mtimeMs = statSync(this.config.lspNodeConfigPath).mtimeMs;
    if (this.scriptsCache && this.scriptsCache.mtimeMs === mtimeMs) return this.scriptsCache.scripts;
    const scripts = parseNodeScripts(this.config.lspNodeConfigPath);
    this.scriptsCache = { mtimeMs, scripts };
    return scripts;
  }

  private async rpc<T>(method: string, params: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(this.config.lspRpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.config.lspOperatorToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.rpcId, method, params }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw unavailable("The LSP node could not be reached.");
    }
    if (!response.ok) {
      throw unavailable("The LSP node could not be reached.");
    }
    let body: { result?: T; error?: { code?: number; message?: string } };
    try {
      body = (await response.json()) as typeof body;
    } catch {
      throw unavailable("The LSP node returned an unreadable response.");
    }
    // A decoded body that is not a JSON-RPC object (null, an
    // array, a bare value) is an unreadable answer, never a
    // result and never a verdict.
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw unavailable("The LSP node returned an unreadable response.");
    }
    if (body.error) {
      const message = String(body.error.message ?? "");
      // A refusal of the request itself is the caller's to fix.
      // Request-side terms are matched first, so a node message
      // that mentions both a token and a signature problem still
      // lands as the refusal it is. Operator-side failures and
      // anything unrecognized are unavailable and retryable. The
      // node's own words never reach the client either way.
      if (/consumed|duplicate/i.test(message)) {
        throw new LspError("rejected", "The LSP node refused the registration request.", "duplicate_request");
      }
      if (/expired|stale/i.test(message)) {
        throw new LspError("rejected", "The LSP node refused the registration request.", "stale_signed_at");
      }
      if (/signature|signer|request_id|signed_at/i.test(message)) {
        throw new LspError("rejected", "The LSP node refused the registration request.");
      }
      throw unavailable("The LSP node could not complete the request.");
    }
    return body.result as T;
  }

  // Registers the app's signed tenant request with the LSP node.
  // The node verifies the signature against the root public key and
  // returns the tenant with a fresh access token. The token passes
  // through to the caller and is never stored here. Registration is
  // repeatable for the same identity: the node returns the same
  // tenant, so a lost response is recovered by registering again.
  async registerTenant(request: LspRegistrationRequest): Promise<LspRegistrationResult> {
    const result = await this.rpc<{
      tenant: {
        tenant_id: string;
        root_signer_pubkey: string | null;
        invoice_pubkey: string;
        channels: Array<{
          channel_id: string;
          funding_udt_type_script?: { code_hash: string; hash_type: string; args: string } | null;
          online: boolean;
        }>;
        created_at: string;
        runtime_status: "cold" | "active";
      };
      access_token: string;
      expires_at_ms: string;
    }>("lsp_register_tenant", [
      {
        root_signer_pubkey: request.rootSignerPubkey,
        request_id: request.requestId,
        signed_at: request.signedAt,
        signature: request.signature,
      },
    ]);
    if (!result?.tenant?.tenant_id || typeof result.access_token !== "string" || result.access_token.length === 0) {
      throw unavailable("The LSP node returned an incomplete registration.");
    }
    const expiresAtMs = parseHexMs(result.expires_at_ms);
    if (expiresAtMs <= BigInt(Date.now())) {
      throw unavailable("The LSP node returned an incomplete registration.");
    }
    return {
      tenantId: result.tenant.tenant_id,
      accessToken: result.access_token,
      expiresAtMs,
      tenant: {
        tenantId: result.tenant.tenant_id,
        rootSignerPubkey: result.tenant.root_signer_pubkey ?? request.rootSignerPubkey,
        invoicePubkey: result.tenant.invoice_pubkey,
        channels: (result.tenant.channels ?? []).map((channel) => ({
          channelId: channel.channel_id,
          ...(channel.funding_udt_type_script
            ? {
                fundingUdtTypeScript: {
                  codeHash: channel.funding_udt_type_script.code_hash,
                  hashType: channel.funding_udt_type_script.hash_type as UdtTypeScript["hashType"],
                  args: channel.funding_udt_type_script.args,
                },
              }
            : {}),
          online: channel.online,
        })),
        createdAt: new Date(Number(parseHexMs(result.tenant.created_at))).toISOString(),
        runtimeStatus: result.tenant.runtime_status,
      },
    };
  }

  // Read calls against the node: invoice parsing, payment
  // delivery reads, and tenant reads. A node answer on the read
  // itself (an unreadable invoice, a delivery the node has never
  // seen) is rejected with the reason the caller names; transport
  // failures and unrecognized answers are unavailable. Node words
  // never reach the client.
  private async rpcRead<T>(
    method: string,
    params: unknown,
    rejectedReason: string,
    rejectedMessage: string,
    invalidIsVerdict = false,
  ): Promise<T> {
    let response: Response;
    try {
      response = await fetch(this.config.lspRpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.config.lspOperatorToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.rpcId, method, params }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw unavailable("The LSP node could not be reached.");
    }
    if (!response.ok) {
      throw unavailable("The LSP node could not be reached.");
    }
    let body: { result?: T; error?: { code?: number; message?: string } };
    try {
      body = (await response.json()) as typeof body;
    } catch {
      throw unavailable("The LSP node returned an unreadable response.");
    }
    // A decoded body that is not a JSON-RPC object (null, an
    // array, a bare value) is an unreadable answer, never a
    // result and never a verdict.
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw unavailable("The LSP node returned an unreadable response.");
    }
    if (body.error) {
      // A missing record is a rejection. An invalid-params answer
      // is a verdict only where the caller declares it (invoice
      // parsing, where the node judges the invoice string); on
      // record reads it means the request shape and the node
      // disagree, which is unavailable, never a missing record.
      // Internal errors, authentication failures, and anything
      // unrecognized also mean the node could not answer. Node
      // words stay on the server either way.
      const code = typeof body.error.code === "number" ? body.error.code : 0;
      const message = typeof body.error.message === "string" ? body.error.message : "";
      // The error code decides first. Internal and server-range
      // errors are unavailable whatever their words say, so a
      // node failure can never read as a missing record. Only
      // then do the node's exact domain answers ("hosted payment
      // delivery not found", "invoice not found") count as
      // verdicts, and an unreadable invoice answers -32602 or
      // -32000 with a parse complaint ("Bech32 error: invalid
      // character").
      const internal = code === -32603 || code === -32999 || (code <= -32001 && code >= -32099);
      const domainNotFound = [
        "hosted payment delivery not found",
        "invoice not found",
        "payment session not found",
        "payment not found",
        "tenant not found",
      ].includes(message.trim().toLowerCase());
      if (domainNotFound && !internal) {
        throw new LspError("rejected", rejectedMessage, rejectedReason);
      }
      if (
        invalidIsVerdict &&
        !internal &&
        (code === -32602 || (code === -32000 && /invalid|bech32|decode|parse|malformed|unreadable/i.test(message)))
      ) {
        throw new LspError("rejected", rejectedMessage, rejectedReason);
      }
      throw unavailable("The LSP node could not answer the request.");
    }
    return body.result as T;
  }

  // Parses a tenant invoice on the LSP node. The parse is the
  // node's own reading of the invoice string: amount, asset,
  // payee, payment hash, and expiry all come from the node, never
  // from the app's claim about them.
  async parseInvoice(invoice: string): Promise<LspParsedInvoice> {
    const decodeScriptMolecule = (hex: string): UdtTypeScript => {
      // CKB Script molecule: a table of code_hash (32 bytes),
      // hash_type (1 byte), and args (length-prefixed bytes),
      // preceded by the total size and three field offsets.
      const unreadable = () => new LspError("rejected", "The invoice could not be read.", "invoice_unreadable");
      if (!/^0x[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) throw unreadable();
      const bytes = Buffer.from(hex.slice(2), "hex");
      const u32 = (offset: number) => (offset + 4 <= bytes.length ? bytes.readUInt32LE(offset) : -1);
      const total = u32(0);
      const codeHashAt = u32(4);
      const hashTypeAt = u32(8);
      const argsAt = u32(12);
      if (total !== bytes.length || codeHashAt !== 16 || hashTypeAt !== 48 || argsAt !== 49) throw unreadable();
      const argsLength = u32(argsAt);
      if (argsLength < 0 || argsAt + 4 + argsLength !== bytes.length) throw unreadable();
      // The CKB hash type byte is sparse: data 0, type 1, data1
      // 2, data2 4. Any other byte is not a script this service
      // can compare, so the invoice reads as unreadable.
      const hashTypes: Record<number, UdtTypeScript["hashType"]> = { 0: "data", 1: "type", 2: "data1", 4: "data2" };
      const hashType = hashTypes[bytes[hashTypeAt]];
      if (!hashType) throw unreadable();
      return {
        codeHash: `0x${bytes.subarray(codeHashAt, codeHashAt + 32).toString("hex")}`,
        hashType,
        args: `0x${bytes.subarray(argsAt + 4).toString("hex")}`,
      };
    };
    const raw = await this.rpcRead<Record<string, unknown>>(
      "parse_invoice",
      [{ invoice }],
      "invoice_unreadable",
      "The invoice could not be read.",
      true,
    );
    const parsed = raw?.invoice as Record<string, unknown> | undefined;
    const data = parsed?.data as Record<string, unknown> | undefined;
    const attrs = Array.isArray(data?.attrs) ? (data.attrs as Array<Record<string, unknown>>) : [];
    let payeePublicKey = "";
    let expirySeconds = 0n;
    let expirySeen = false;
    let udtTypeScript: UdtTypeScript | null = null;
    for (const attr of attrs) {
      if (!attr || typeof attr !== "object" || Array.isArray(attr)) {
        throw unavailable("The LSP node returned an unreadable response.");
      }
      if (typeof attr.payee_public_key === "string") {
        const next = attr.payee_public_key.toLowerCase();
        if (payeePublicKey && payeePublicKey !== next) throw new LspError("rejected", "The invoice could not be read.", "invoice_unreadable");
        payeePublicKey = next;
      }
      if (attr.expiry_time !== undefined) {
        const next = parseExpirySeconds(attr.expiry_time);
        // Expiry 0 is a real value: a later different expiry
        // conflicts instead of replacing it.
        if (expirySeen && expirySeconds !== next) throw new LspError("rejected", "The invoice could not be read.", "invoice_unreadable");
        expirySeen = true;
        expirySeconds = next;
      }
      // A present udt_type_script attribute must be the object
      // form; anything else refuses instead of reading the
      // invoice as native CKB.
      if (
        attr.udt_type_script !== undefined &&
        (!attr.udt_type_script || typeof attr.udt_type_script !== "object" || Array.isArray(attr.udt_type_script))
      ) {
        throw new LspError("rejected", "The invoice could not be read.", "invoice_unreadable");
      }
      const udt = attr.udt_type_script as Record<string, unknown> | undefined;
      if (udt) {
        // The object form is validated like every other script
        // the node reports: known hash type, well-formed hex.
        const codeHash = String(udt.code_hash ?? "").toLowerCase();
        const hashType = String(udt.hash_type ?? "");
        const args = String(udt.args ?? "").toLowerCase();
        if (
          !/^0x[0-9a-f]{64}$/.test(codeHash) ||
          !["type", "data", "data1", "data2"].includes(hashType) ||
          !/^0x([0-9a-f]{2})*$/.test(args)
        ) {
          throw new LspError("rejected", "The invoice could not be read.", "invoice_unreadable");
        }
        const nextScript = { codeHash, hashType: hashType as UdtTypeScript["hashType"], args };
        if (udtTypeScript && JSON.stringify(udtTypeScript) !== JSON.stringify(nextScript)) throw new LspError("rejected", "The invoice could not be read.", "invoice_unreadable");
        udtTypeScript = nextScript;
      }
      // Tenant invoices carry the UDT script as serialized
      // molecule bytes in a udt_script attribute instead of the
      // object form node-issued invoices use. A present
      // non-string value refuses the same way.
      if (attr.udt_script !== undefined && typeof attr.udt_script !== "string") {
        throw new LspError("rejected", "The invoice could not be read.", "invoice_unreadable");
      }
      if (typeof attr.udt_script === "string") {
        const nextScript = decodeScriptMolecule(attr.udt_script);
        if (udtTypeScript && JSON.stringify(udtTypeScript) !== JSON.stringify(nextScript)) throw new LspError("rejected", "The invoice could not be read.", "invoice_unreadable");
        udtTypeScript = nextScript;
      }
    }
    const paymentHash = String(data?.payment_hash ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(paymentHash) || !/^0[23][0-9a-f]{64}$/.test(payeePublicKey)) {
      throw new LspError("rejected", "The invoice could not be read.", "invoice_unreadable");
    }
    const amountRaw = parsed?.amount;
    let amountBaseUnits: string | null = null;
    if (amountRaw !== null && amountRaw !== undefined) {
      if (typeof amountRaw !== "string" || !/^0x[0-9a-fA-F]+$/.test(amountRaw)) {
        throw unavailable("The LSP node returned an unreadable response.");
      }
      amountBaseUnits = BigInt(amountRaw).toString();
    }
    // An expiry of 0 means the invoice carries no expiry window,
    // so it records no expiry time rather than its own creation
    // moment.
    let expiresAtMs: bigint | null = null;
    if (data?.timestamp !== undefined && expirySeconds > 0n) {
      expiresAtMs = parseHexMs(data.timestamp) + expirySeconds * 1000n;
    }
    return { amountBaseUnits, paymentHash, payeePublicKey, udtTypeScript, expiresAtMs };
  }

  // Reads the node's delivery record for one payment hash. Null
  // when the node has no delivery for the hash: the payment has
  // not reached a tenant channel.
  async getPaymentDelivery(paymentHash: string): Promise<LspPaymentDelivery | null> {
    let raw: Record<string, unknown>;
    try {
      raw = await this.rpcRead<Record<string, unknown>>(
        "lsp_get_payment_delivery",
        [{ payment_hash: paymentHash }],
        "not_found",
        "The LSP node has no delivery for that payment.",
      );
    } catch (error) {
      if (error instanceof LspError && error.kind === "rejected" && error.reason === "not_found") return null;
      throw error;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw unavailable("The LSP node returned an unreadable response.");
    }
    const tenantId = String(raw?.tenant_id ?? "").toLowerCase();
    const channelId = String(raw?.private_channel_id ?? "").toLowerCase();
    const status = String(raw?.status ?? "");
    // The record must name the payment hash that was asked for. A
    // record for any other hash is not evidence about this
    // payment, so it reads as an unreadable node answer rather
    // than a delivery.
    const recordHash = String(raw?.payment_hash ?? "").toLowerCase();
    if (recordHash !== paymentHash.toLowerCase()) {
      throw unavailable("The LSP node returned an unreadable response.");
    }
    if (!/^[0-9a-f]{64}$/.test(tenantId) || !/^0x[0-9a-f]{64}$/.test(channelId) || status.length === 0) {
      throw unavailable("The LSP node returned an unreadable response.");
    }
    const createdAtMs = parseHexMs(raw.created_at);
    const updatedAtMs = parseHexMs(raw.updated_at);
    return {
      paymentHash: recordHash,
      tenantId,
      channelId,
      status,
      createdAtMs,
      updatedAtMs,
    };
  }

  // Reads one hosted payer payment with the operator token,
  // scoped to the payer tenant. The tenant scope matters: an
  // unscoped operator read answers the LSP node's own
  // forwarding hop fee, while the tenant-scoped read answers
  // the total routing fee the customer channel paid. Fee
  // cover must return the total, or the customer net is the
  // shop amount plus the uncovered remainder. Null when the
  // node has no such payment. A record without a well-formed
  // fee is unavailable, never a zero fee guess: fee cover
  // must not claim exact net from missing evidence.
  async getTenantPayment(paymentHash: string, tenantId: string): Promise<LspTenantPayment | null> {
    let raw: Record<string, unknown>;
    try {
      raw = await this.rpcRead<Record<string, unknown>>(
        "get_payment",
        [{ payment_hash: paymentHash, tenant_id: tenantId }],
        "not_found",
        "The LSP node has no payment for that hash.",
      );
    } catch (error) {
      if (error instanceof LspError && error.kind === "rejected" && error.reason === "not_found") return null;
      throw error;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw unavailable("The LSP node returned an unreadable response.");
    }
    const recordHash = String(raw.payment_hash ?? "").toLowerCase();
    const status = String(raw.status ?? "");
    if (recordHash !== paymentHash.toLowerCase() || status.length === 0) {
      throw unavailable("The LSP node returned an unreadable response.");
    }
    const hexAmount = (value: unknown): string => {
      if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) {
        throw unavailable("The LSP node returned an unreadable response.");
      }
      return BigInt(value).toString();
    };
    const feeBaseUnits = hexAmount(raw.fee);
    const amountBaseUnits =
      raw.amount === undefined || raw.amount === null ? null : hexAmount(raw.amount);
    return { paymentHash: recordHash, status, amountBaseUnits, feeBaseUnits };
  }

  // Reads one tenant as the node currently reports it: invoice
  // public key and channels. Null when the node has no such
  // tenant.
  async getTenant(tenantId: string): Promise<LspTenantRecord | null> {
    const raw = await this.rpcRead<{ tenants?: Array<Record<string, unknown>> }>(
      "lsp_list_tenants",
      [{}],
      "not_found",
      "The LSP node has no such tenant.",
    );
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw unavailable("The LSP node returned an unreadable response.");
    }
    // The tenant list must be a list of tenant records. A
    // malformed answer is unreadable, never an authoritative
    // absence: only a well-formed list without the wanted
    // tenant reads as not found.
    if (!Array.isArray(raw?.tenants)) {
      throw unavailable("The LSP node returned an unreadable response.");
    }
    const tenants = raw.tenants as unknown[];
    for (const entry of tenants) {
      if (
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        typeof (entry as Record<string, unknown>).tenant_id !== "string"
      ) {
        throw unavailable("The LSP node returned an unreadable response.");
      }
    }
    const wanted = tenantId.toLowerCase();
    const tenant = tenants.find(
      (entry) => String((entry as Record<string, unknown>).tenant_id ?? "").toLowerCase() === wanted,
    ) as Record<string, unknown> | undefined;
    if (!tenant) return null;
    const invoicePubkey = String(tenant.invoice_pubkey ?? "").toLowerCase();
    if (!/^0[23][0-9a-f]{64}$/.test(invoicePubkey)) {
      throw unavailable("The LSP node returned an unreadable response.");
    }
    // The channel list must be a list: a tenant with no
    // channel yet carries an empty one, and a missing or
    // malformed value is unreadable, never an empty list.
    if (!Array.isArray(tenant.channels)) {
      throw unavailable("The LSP node returned an unreadable response.");
    }
    const channels = tenant.channels.map((channel) => {
      if (!channel || typeof channel !== "object" || Array.isArray(channel)) {
        throw unavailable("The LSP node returned an unreadable response.");
      }
      const record = channel as Record<string, unknown>;
      // A present funding script must be the object form; a
      // malformed value refuses instead of reporting the
      // channel as native CKB.
      if (
        record.funding_udt_type_script !== undefined &&
        (!record.funding_udt_type_script ||
          typeof record.funding_udt_type_script !== "object" ||
          Array.isArray(record.funding_udt_type_script))
      ) {
        throw unavailable("The LSP node returned an unreadable response.");
      }
      const script = record.funding_udt_type_script as Record<string, unknown> | undefined;
      let fundingUdtTypeScript: UdtTypeScript | undefined;
      if (script) {
        const codeHash = String(script.code_hash ?? "").toLowerCase();
        const hashType = String(script.hash_type ?? "");
        const args = String(script.args ?? "").toLowerCase();
        if (
          !/^0x[0-9a-f]{64}$/.test(codeHash) ||
          !["type", "data", "data1", "data2"].includes(hashType) ||
          !/^0x([0-9a-f]{2})*$/.test(args)
        ) {
          throw unavailable("The LSP node returned an unreadable response.");
        }
        fundingUdtTypeScript = { codeHash, hashType: hashType as UdtTypeScript["hashType"], args };
      }
      const channelId = String(record.channel_id ?? "").toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(channelId)) {
        throw unavailable("The LSP node returned an unreadable response.");
      }
      return {
        channelId,
        ...(fundingUdtTypeScript ? { fundingUdtTypeScript } : {}),
      };
    });
    // A tenant with no channel yet is a valid record: recording
    // refuses on the payee and channel bindings downstream,
    // with the refusal the app can act on.
    return { tenantId: wanted, invoicePubkey, channels };
  }

  // Resolves a type_id cell dependency to the concrete out point of
  // the live cell carrying that exact type script, through the
  // chain indexer. A type_id script identifies one live cell; the
  // search matches the full script, and the result is re-resolved
  // after the cache interval so a script upgrade is picked up.
  private async resolveTypeIdDep(script: UdtTypeScript): Promise<LspCellDep> {
    const key = `${script.codeHash}:${script.hashType}:${script.args}`;
    const cached = this.resolvedDeps.get(key);
    if (cached && Date.now() - cached.resolvedAtMs < DEP_RESOLUTION_TTL_MS) return cached.dep;
    let response: Response;
    try {
      response = await fetch(this.config.ckbRpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "get_cells",
          params: [
            {
              script: { code_hash: script.codeHash, hash_type: script.hashType, args: script.args },
              script_type: "type",
            },
            "asc",
            "0x2",
          ],
        }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw unavailable("The chain could not be reached to resolve node scripts.");
    }
    let body: {
      result?: { objects?: Array<{ out_point: { tx_hash: string; index: string } }> };
      error?: unknown;
    };
    try {
      body = (await response.json()) as typeof body;
    } catch {
      throw unavailable("The chain returned an unreadable response.");
    }
    const objects = body.result?.objects ?? [];
    // A type_id script identifies one live cell. More than one
    // match means the script is not a type_id deployment, and
    // picking one silently could serve the wrong dependency.
    if (objects.length !== 1) {
      throw unavailable("A node script dependency could not be resolved on chain.");
    }
    const outPoint = objects[0].out_point;
    const dep: LspCellDep = {
      outPoint: { txHash: outPoint.tx_hash, index: outPoint.index },
      depType: "code",
    };
    this.resolvedDeps.set(key, { dep, resolvedAtMs: Date.now() });
    return dep;
  }

  private async resolveFundingDeps(nodeScript: NodeScript): Promise<LspCellDep[]> {
    const deps: LspCellDep[] = [];
    const seen = new Set<string>();
    for (const dep of nodeScript.cellDeps) {
      const resolved =
        dep.kind === "type_id"
          ? await this.resolveTypeIdDep(dep.script)
          : { outPoint: dep.outPoint, depType: dep.depType };
      const key = `${resolved.outPoint.txHash}:${resolved.outPoint.index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deps.push(resolved);
    }
    return deps;
  }

  // Builds the network configuration from the node configuration
  // file and a live node read. The UDT whitelist parsed from the
  // file is checked against the whitelist the running node itself
  // reports; a mismatch means the file and the node have drifted
  // apart (an edit that has not reached a restart), and the
  // endpoint answers unavailable instead of serving values the
  // node would reject. The commitment cell dep count for a native
  // channel is the commitment lock dependency count. A UDT asset
  // adds its own dependency count from the node whitelist,
  // matching the template the node builds with.
  // The genesis block hash of the chain the backend resolves
  // scripts against. It never changes for a chain, so it is read
  // once and kept.
  private async chainGenesisHash(): Promise<string> {
    if (this.genesisHash) return this.genesisHash;
    let response: Response;
    try {
      response = await fetch(this.config.ckbRpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "get_block_by_number", params: ["0x0"] }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw unavailable("The chain could not be reached to resolve node scripts.");
    }
    let body: { result?: { header?: { hash?: string } } };
    try {
      body = (await response.json()) as typeof body;
    } catch {
      throw unavailable("The chain returned an unreadable response.");
    }
    if (!body.result?.header?.hash) {
      throw unavailable("The chain returned an unreadable response.");
    }
    this.genesisHash = body.result.header.hash;
    return this.genesisHash;
  }

  // Reads the receiving service channel list with the operator
  // credential and reduces it to aggregates before anything
  // leaves this module. Ready channels only. The route to the
  // hub is the aggregate over channels whose peer is the hub,
  // the route tenant payments travel. A malformed entry refuses
  // the whole read: a partial sum would understate outbound
  // liquidity and could hide the low state this read exists to
  // surface.
  async liquidityAggregate(hubPubkey: string): Promise<LspLiquidityAggregate> {
    const info = await this.rpcRead<{ pubkey?: unknown }>(
      "node_info",
      [],
      "unavailable",
      "The LSP node could not answer the request.",
    );
    const nodePublicKey = typeof info?.pubkey === "string" ? info.pubkey.toLowerCase() : "";
    if (!/^0[23][0-9a-f]{64}$/.test(nodePublicKey)) {
      throw unavailable("The LSP node returned an unreadable response.");
    }
    const raw = await this.rpcRead<{ channels?: unknown }>(
      "list_channels",
      [{}],
      "unavailable",
      "The LSP node could not answer the request.",
    );
    if (!Array.isArray(raw?.channels)) {
      throw unavailable("The LSP node returned an unreadable response.");
    }
    const hexAmount = (value: unknown): string => {
      if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) {
        throw unavailable("The LSP node returned an unreadable response.");
      }
      return BigInt(value).toString(10);
    };
    interface ReadyChannel {
      assetCode: "RVD" | "CKB" | "other-UDT";
      peerPubkey: string;
      outbound: bigint;
      inbound: bigint;
    }
    const ready: ReadyChannel[] = [];
    for (const entry of raw.channels as unknown[]) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw unavailable("The LSP node returned an unreadable response.");
      }
      const channel = entry as Record<string, unknown>;
      const state = channel.state as Record<string, unknown> | string | undefined;
      const stateName =
        typeof state === "object" && state !== null ? String(state.state_name ?? "") : String(state ?? "");
      const peerPubkey = String(channel.pubkey ?? "").toLowerCase();
      if (!/^0[23][0-9a-f]{64}$/.test(peerPubkey) || stateName.length === 0) {
        throw unavailable("The LSP node returned an unreadable response.");
      }
      let fundingUdtTypeScript: ChannelDetail["fundingUdtTypeScript"];
      const script = channel.funding_udt_type_script as Record<string, unknown> | null | undefined;
      if (script !== null && script !== undefined) {
        if (typeof script !== "object" || Array.isArray(script)) {
          throw unavailable("The LSP node returned an unreadable response.");
        }
        const codeHash = String(script.code_hash ?? "").toLowerCase();
        const hashType = String(script.hash_type ?? "");
        const args = String(script.args ?? "").toLowerCase();
        if (
          !/^0x[0-9a-f]{64}$/.test(codeHash) ||
          !["type", "data", "data1", "data2"].includes(hashType) ||
          !/^0x([0-9a-f]{2})*$/.test(args)
        ) {
          throw unavailable("The LSP node returned an unreadable response.");
        }
        fundingUdtTypeScript = { codeHash, hashType, args };
      }
      const detail: ChannelDetail = {
        channelId: String(channel.channel_id ?? ""),
        channelOutpoint: String(channel.channel_outpoint ?? ""),
        peerPubkey,
        state: stateName,
        enabled: channel.enabled === true,
        isPublic: channel.is_public === true,
        localBalanceBaseUnits: hexAmount(channel.local_balance),
        remoteBalanceBaseUnits: hexAmount(channel.remote_balance),
        ...(fundingUdtTypeScript ? { fundingUdtTypeScript } : {}),
      };
      if (stateName !== "ChannelReady") continue;
      ready.push({
        assetCode: assetCodeOf(detail),
        peerPubkey,
        outbound: BigInt(detail.localBalanceBaseUnits),
        inbound: BigInt(detail.remoteBalanceBaseUnits),
      });
    }
    const totals = (channels: ReadyChannel[]): LiquidityAssetTotal[] => {
      const out: LiquidityAssetTotal[] = [];
      for (const assetCode of ["RVD", "CKB"] as const) {
        const selected = channels.filter((channel) => channel.assetCode === assetCode);
        if (selected.length === 0) continue;
        out.push({
          assetCode,
          readyChannels: selected.length,
          outboundBaseUnits: selected.reduce((sum, channel) => sum + channel.outbound, 0n).toString(),
          inboundBaseUnits: selected.reduce((sum, channel) => sum + channel.inbound, 0n).toString(),
        });
      }
      return out;
    };
    const route = ready.filter((channel) => channel.peerPubkey === hubPubkey.toLowerCase());
    const routeRvd = route.filter((channel) => channel.assetCode === "RVD");
    return {
      nodePublicKey,
      readyChannels: ready.length,
      aggregateOutbound: totals(ready),
      routeToHubOutbound: totals(route),
      routeRvdOutboundBaseUnits:
        routeRvd.length === 0
          ? null
          : routeRvd.reduce((sum, channel) => sum + channel.outbound, 0n).toString(),
    };
  }

  // One channel by id, read live from the receiving service node.
  // Null when the node holds no such channel.
  async findChannel(channelId: string): Promise<{ channelId: string; state: string } | null> {
    const raw = await this.rpcRead<{ channels?: unknown }>(
      "list_channels",
      [{}],
      "unavailable",
      "The LSP node could not list its channels.",
    );
    if (!Array.isArray(raw?.channels)) return null;
    for (const entry of raw.channels as Array<Record<string, unknown>>) {
      if (String(entry.channel_id ?? "").toLowerCase() === channelId.toLowerCase()) {
        const state = entry.state as Record<string, unknown> | string | undefined;
        const stateName = typeof state === "object" && state !== null ? String(state.state_name ?? "") : String(state ?? "");
        return { channelId: channelId.toLowerCase(), state: stateName };
      }
    }
    return null;
  }

  // Accept one waiting trial channel opening on the receiving
  // service node. A 100 RVD trial opening sits below the node's
  // automatic acceptance amount for shop channels, so the node
  // holds it awaiting acceptance; the operator credential the
  // backend already holds accepts exactly the waiting opening
  // for this trial tenant, at the trial amount, with no remote
  // RVD contribution. Polls briefly because the customer page
  // asks while its own opening request is in flight.
  async acceptTrialChannel(invoicePubkey: string): Promise<{ channelId: string }> {
    const accepted = await this.acceptWaitingChannel(invoicePubkey, 10_000_000_000n, Date.now() + 90_000, true);
    return { channelId: accepted.channelId };
  }

  // Accept one waiting customer channel opening at the exact
  // amount the customer wallet funded, between the bounds the
  // caller checked. A ready RVD channel for this tenant
  // already holding at least that amount is reused and nothing
  // new is accepted, so a returning customer pays from the
  // channel they hold. A top-up opens a second channel for the
  // full amount needed and accepts that exact amount here;
  // the waiting opening must be for this tenant, in RVD, at
  // that amount, with no contribution from this node.
  async acceptCustomerChannel(
    invoicePubkey: string,
    amountBaseUnits: string,
    deadlineMs: number = Date.now() + 90_000,
  ): Promise<{ channelId: string; reused: boolean }> {
    const amount = BigInt(amountBaseUnits);
    const ready = await this.readyCustomerChannel(invoicePubkey, amount);
    if (ready) return { channelId: ready, reused: true };
    const accepted = await this.acceptWaitingChannel(invoicePubkey, amount, deadlineMs, true);
    return { channelId: accepted.channelId, reused: false };
  }

  private isRvdChannel(channel: Record<string, unknown>): boolean {
    const script = channel.funding_udt_type_script as Record<string, unknown> | null | undefined;
    if (!script || typeof script !== "object") return false;
    return (
      String(script.code_hash ?? "").toLowerCase() === RVD_TYPE_SCRIPT.codeHash &&
      String(script.hash_type ?? "") === RVD_TYPE_SCRIPT.hashType &&
      String(script.args ?? "").toLowerCase() === RVD_TYPE_SCRIPT.args
    );
  }

  private channelBalances(channel: Record<string, unknown>): { local: bigint; remote: bigint } {
    const read = (value: unknown): bigint => {
      if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) return -1n;
      return BigInt(value);
    };
    return { local: read(channel.local_balance), remote: read(channel.remote_balance) };
  }

  private async readyCustomerChannel(invoicePubkey: string, amount: bigint): Promise<string | null> {
    const raw = await this.rpcRead<{ channels?: unknown }>(
      "list_channels",
      [{ pubkey: invoicePubkey }],
      "unavailable",
      "The LSP node could not list its channels.",
    );
    const channels = Array.isArray(raw?.channels) ? (raw.channels as Array<Record<string, unknown>>) : [];
    for (const channel of channels) {
      const state = channel.state as Record<string, unknown> | undefined;
      if (String(state?.state_name ?? "") !== "ChannelReady") continue;
      if (!this.isRvdChannel(channel)) continue;
      if (this.channelBalances(channel).remote < amount) continue;
      const channelId = String(channel.channel_id ?? "").toLowerCase();
      if (/^0x[0-9a-f]{64}$/.test(channelId)) return channelId;
    }
    return null;
  }

  private async acceptWaitingChannel(
    invoicePubkey: string,
    amount: bigint,
    deadlineMs: number,
    requireRvd: boolean,
  ): Promise<{ channelId: string }> {
    for (;;) {
      const raw = await this.rpcRead<{ channels?: unknown }>(
        "list_channels",
        [{ pubkey: invoicePubkey, only_pending: true }],
        "unavailable",
        "The LSP node could not list its channels.",
      );
      const channels = Array.isArray(raw?.channels) ? (raw.channels as Array<Record<string, unknown>>) : [];
      for (const channel of channels) {
        const state = channel.state as Record<string, unknown> | undefined;
        const stateName = String(state?.state_name ?? "");
        const flags = String(state?.state_flags ?? "");
        const { local, remote } = this.channelBalances(channel);
        if (stateName !== "NegotiatingFunding") {
          if (
            requireRvd &&
            this.isRvdChannel(channel) &&
            remote === amount &&
            local === 0n &&
            // Only an opening or ready channel counts as
            // accepted. A shutting-down channel is closing,
            // never a reuse or acceptance answer.
            /^(CollaboratingFundingTx|SigningCommitment|AwaitingTxSignatures|AwaitingChannelReady|ChannelReady)$/.test(stateName)
          ) {
            const channelId = String(channel.channel_id ?? "").toLowerCase();
            if (/^0x[0-9a-f]{64}$/.test(channelId)) return { channelId };
          }
          continue;
        }
        if (requireRvd && !this.isRvdChannel(channel)) continue;
        if (remote !== amount || local !== 0n) continue;
        if (channel.is_acceptor === true && !flags.includes("OUR_INIT_SENT")) {
          const temporaryId = String(channel.channel_id ?? "");
          if (!/^0x[0-9a-fA-F]{64}$/.test(temporaryId)) continue;
          const accepted = await this.rpc<{ channel_id?: unknown }>("accept_channel", [
            { temporary_channel_id: temporaryId, funding_amount: "0x0" },
          ]);
          const channelId = String(accepted.channel_id ?? temporaryId).toLowerCase();
          if (!/^0x[0-9a-f]{64}$/.test(channelId)) {
            throw unavailable("The LSP node returned an unreadable channel acceptance.");
          }
          return { channelId };
        }
        if (flags.includes("OUR_INIT_SENT")) {
          const channelId = String(channel.channel_id ?? "").toLowerCase();
          if (/^0x[0-9a-f]{64}$/.test(channelId)) return { channelId };
        }
      }
      if (Date.now() >= deadlineMs) {
        throw unavailable("No waiting channel opening was found. Try opening again.");
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(2000, Math.max(0, deadlineMs - Date.now()))));
    }
  }

  async networkConfig(): Promise<LspNetworkConfig> {
    const scripts = this.scripts();
    const info = await this.rpc<NodeInfo>("node_info", []);
    // The node must run on the same chain the backend resolves
    // scripts against. A mismatch would serve one chain's scripts
    // for another chain's node.
    if (!info.chain_hash || info.chain_hash !== (await this.chainGenesisHash())) {
      throw unavailable("The LSP node configuration does not match the running node.");
    }
    const reportedFundingLock = info.default_funding_lock_script;
    if (!reportedFundingLock) {
      throw unavailable("The LSP node returned an incomplete report.");
    }
    const reportedAssets = new Map((info.udt_cfg_infos ?? []).map((udt) => [udt.name, udt]));
    if (reportedAssets.size !== scripts.udtWhitelist.length) {
      throw unavailable("The LSP node configuration does not match the running node.");
    }
    for (const entry of scripts.udtWhitelist) {
      const reported = reportedAssets.get(entry.name);
      if (
        !reported ||
        reported.script.code_hash !== entry.script.codeHash ||
        reported.script.hash_type !== entry.script.hashType ||
        reported.script.args !== entry.script.args ||
        BigInt(reported.auto_accept_amount).toString() !== entry.autoAcceptAmount
      ) {
        throw unavailable("The LSP node configuration does not match the running node.");
      }
    }
    const rvdEntry = scripts.udtWhitelist.find((entry) => entry.name === "RVD");
    if (
      !rvdEntry ||
      rvdEntry.script.codeHash !== RVD_TYPE_SCRIPT.codeHash ||
      rvdEntry.script.hashType !== RVD_TYPE_SCRIPT.hashType ||
      rvdEntry.script.args !== RVD_TYPE_SCRIPT.args ||
      BigInt(rvdEntry.autoAcceptAmount) <= 0n
    ) {
      throw unavailable("The LSP node configuration does not match the running node.");
    }
    const commitmentCellDeps = scripts.commitmentLock.cellDeps.length;
    const fundingCellDeps = await this.resolveFundingDeps(scripts.fundingLock);
    const currency = scripts.chain === "mainnet" ? "Fibb" : scripts.chain === "dev" ? "Fibd" : "Fibt";
    return {
      rpcUrl: this.config.lspRpcUrl,
      wsUrl: this.config.lspWsUrl,
      nodePublicKey: info.pubkey,
      network: {
        currency,
        fundingLock: scripts.fundingLock.script,
        commitmentLock: scripts.commitmentLock.script,
        commitmentCellDeps,
        epochDurationMs: this.config.lspEpochDurationMs,
        minimumShutdownFeeBaseUnits: this.config.lspMinimumShutdownFeeBaseUnits,
        fundingCellDeps,
        udtAssets: (info.udt_cfg_infos ?? []).map((udt) => ({
          code: udt.name,
          typeScript: {
            codeHash: udt.script.code_hash,
            hashType: udt.script.hash_type as UdtTypeScript["hashType"],
            args: udt.script.args,
          },
          commitmentCellDeps: commitmentCellDeps + (udt.cell_deps?.length ?? 0),
          autoAcceptAmountBaseUnits: BigInt(udt.auto_accept_amount).toString(),
        })),
      },
      fundingTerms: {
        defaultFundingLockScript: {
          codeHash: reportedFundingLock.code_hash,
          hashType: reportedFundingLock.hash_type as UdtTypeScript["hashType"],
          args: reportedFundingLock.args,
        },
        minCkbFundingBaseUnits: BigInt(info.open_channel_auto_accept_min_ckb_funding_amount).toString(),
      },
    };
  }
}
