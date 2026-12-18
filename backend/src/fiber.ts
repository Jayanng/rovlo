// Raw JSON-RPC 2.0 client for Fiber Network nodes (fnn).
// One client instance per node endpoint. Amounts cross this boundary in
// hex-encoded shannons, exactly as the node returns them; conversion to
// display units happens in the ledger layer, never here.

// One RPC call never waits longer than this. A node that stops
// answering must fail the call so reconciliation can move on to
// the next record instead of stalling the whole tick behind it.
export const FIBER_RPC_TIMEOUT_MS = 15000;

export class FiberRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "FiberRpcError";
    this.code = code;
  }
}

interface RpcResponse<T> {
  jsonrpc: string;
  id: number;
  result?: T;
  error?: { code: number; message: string };
}

export interface NodeInfo {
  nodeName: string;
  pubkey: string;
  peersCount: number;
  channelCount: number;
  pendingChannelCount: number;
}

export interface ChannelSummary {
  channelId: string;
  state: string;
  localBalanceShannons: string;
  remoteBalanceShannons: string;
  isUdt: boolean;
}

// One channel as the node reports it, with every field the
// liquidity read needs. Balances are decimal base units here;
// the hex form stays at the RPC edge.
export interface ChannelDetail {
  channelId: string;
  channelOutpoint: string;
  peerPubkey: string;
  state: string;
  enabled: boolean;
  isPublic: boolean;
  localBalanceBaseUnits: string;
  remoteBalanceBaseUnits: string;
  fundingUdtTypeScript?: UdtScript;
}

export interface UdtScript {
  codeHash: string;
  hashType: string;
  args: string;
}

export interface CreatedInvoice {
  invoice: string;
  paymentHash: string;
}

export interface InvoiceState {
  status: string;
  invoice: string;
  paymentHash: string;
}

// One hop of the route a payment travelled, as the payer node
// reported it or as the explicit router submitted it. Amounts are
// decimal base units here; the hex form stays at the RPC edge.
export interface PaymentHop {
  targetPubkey: string;
  channelOutpoint: string;
  amountReceivedBaseUnits: string;
}

export interface PaymentPart {
  // What the recipient received on this part, from the final
  // hop of its recorded route.
  amountBaseUnits: string;
  hops: PaymentHop[];
}

export interface PaymentState {
  paymentHash: string;
  status: string;
  feeBaseUnits: string;
  preimage?: string;
  error?: string;
  // The recorded part routes of a multi-part payment, present
  // only when the payer node reported a well-formed router per
  // part and the parts add up to the payment amount. Absent
  // means the parts were not recorded; callers never guess a
  // part count or part sizes.
  parts?: PaymentPart[];
  // The route the payer reported for this payment, present only
  // when the node answer carried a well-formed router or the
  // payment went out over an explicit router built here. Absent
  // means no route was recorded; callers never invent one.
  hops?: PaymentHop[];
}

export interface ParsedInvoice {
  amountBaseUnits: string;
  paymentHash: string;
  payeePublicKey: string;
  // Null when the invoice carries no expiry window (an expiry
  // of 0), so callers never read a no-expiry invoice as one
  // that expired at its creation time.
  expiresAtMs: number | null;
  udtTypeScript?: UdtScript;
}

function toHexAmount(baseUnits: string): string {
  return `0x${BigInt(baseUnits).toString(16)}`;
}

function fromHexAmount(value: unknown): string {
  if (typeof value === "string" && value.startsWith("0x")) {
    return BigInt(value).toString(10);
  }
  if (typeof value === "number") return String(value);
  return "0";
}

function hexToNumber(value: unknown): number {
  if (typeof value === "string" && value.startsWith("0x")) {
    return Number.parseInt(value, 16);
  }
  if (typeof value === "number") return value;
  return 0;
}

// One directed edge of a graph channel, from the sender-side
// update the graph carries for that direction.
interface GraphEdge {
  from: string;
  to: string;
  outpoint: string;
  capacity: bigint;
  feeRate: bigint;
  tlcMinimum: bigint;
  outboundLiquidity: bigint | null;
}

// Explicit router hops step expiry by a day per hop, matching
// the spacing automatic route building produces and staying
// above every channel expiry delta on the mesh.
const EXPIRY_STEP_MS = 86400000n;

function sameScript(a: UdtScript | undefined, b: UdtScript | undefined): boolean {
  if (!a || !b) return !a && !b;
  return (
    a.codeHash.toLowerCase() === b.codeHash.toLowerCase() &&
    a.hashType === b.hashType &&
    a.args.toLowerCase() === b.args.toLowerCase()
  );
}

function graphEdges(channel: Record<string, unknown>, invoiceScript: UdtScript | undefined): GraphEdge[] {
  const script = channel.udt_type_script as Record<string, unknown> | null | undefined;
  const channelScript: UdtScript | undefined = script
    ? {
        codeHash: String(script.code_hash ?? "").toLowerCase(),
        hashType: String(script.hash_type ?? ""),
        args: String(script.args ?? "").toLowerCase(),
      }
    : undefined;
  if (!sameScript(channelScript, invoiceScript)) return [];
  const node1 = String(channel.node1 ?? "").toLowerCase();
  const node2 = String(channel.node2 ?? "").toLowerCase();
  const outpoint = String(channel.channel_outpoint ?? "");
  const capacity = BigInt(fromHexAmount(channel.capacity));
  if (!node1 || !node2 || !outpoint || capacity <= 0n) return [];
  const directed = (from: string, to: string, update: unknown): GraphEdge | null => {
    if (!update || typeof update !== "object") return null;
    const info = update as Record<string, unknown>;
    if (info.enabled !== true) return null;
    return {
      from,
      to,
      outpoint,
      capacity,
      feeRate: BigInt(fromHexAmount(info.fee_rate)),
      tlcMinimum: BigInt(fromHexAmount(info.tlc_minimum_value)),
      outboundLiquidity:
        info.outbound_liquidity === null || info.outbound_liquidity === undefined
          ? null
          : BigInt(fromHexAmount(info.outbound_liquidity)),
    };
  };
  const edges: GraphEdge[] = [];
  const forward = directed(node1, node2, channel.update_info_of_node1);
  if (forward) edges.push(forward);
  const backward = directed(node2, node1, channel.update_info_of_node2);
  if (backward) edges.push(backward);
  return edges;
}

// Reads router hops from a node answer or a submitted explicit
// router. Every hop must be well formed: a target public key, a
// channel outpoint, and a positive amount received. Anything
// else returns null, so a partial or malformed route is never
// recorded as if it were the route the payment travelled.
function parseRouterHops(value: unknown): PaymentHop[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const hops: PaymentHop[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const hop = entry as Record<string, unknown>;
    const target = typeof hop.target === "string" ? hop.target.toLowerCase() : "";
    const outpoint = typeof hop.channel_outpoint === "string" ? hop.channel_outpoint.toLowerCase() : "";
    if (!/^(02|03)[0-9a-f]{64}$/.test(target)) return null;
    if (!/^0x[0-9a-f]{72}$/.test(outpoint)) return null;
    if (typeof hop.amount_received !== "string" || !/^0x[0-9a-fA-F]+$/.test(hop.amount_received)) return null;
    const amount = BigInt(hop.amount_received);
    if (amount <= 0n) return null;
    hops.push({
      targetPubkey: target,
      channelOutpoint: outpoint,
      amountReceivedBaseUnits: amount.toString(10),
    });
  }
  return hops;
}

// Reads the per-part routers a multi-part payment answer may
// carry. Every part must be a well-formed route and the part
// amounts, read from each route final hop, must add up to the
// payment amount exactly. Anything else returns null, so a
// partial or malformed part list is never recorded as the
// parts the payment travelled in.
function parsePaymentParts(value: unknown, amountValue: unknown): PaymentPart[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  if (typeof amountValue !== "string" || !/^0x[0-9a-fA-F]+$/.test(amountValue)) return null;
  const amount = BigInt(amountValue);
  if (amount <= 0n) return null;
  const parts: PaymentPart[] = [];
  let total = 0n;
  for (const router of value) {
    const hops = parseRouterHops(router);
    if (!hops) return null;
    const partAmount = BigInt(hops[hops.length - 1].amountReceivedBaseUnits);
    total += partAmount;
    parts.push({ amountBaseUnits: partAmount.toString(10), hops });
  }
  if (total !== amount) return null;
  return parts;
}

function isRouteBuildRefusal(error: unknown): boolean {
  if (!(error instanceof FiberRpcError)) return false;
  const message = error.message.toLowerCase();
  return /no path|no route|failed to build route|build payment route|route.*not found|insufficient.*liquidity|liquidity.*insufficient/.test(message);
}

export class FiberClient {
  private readonly rpcUrl: string;
  private nextId = 1;

  constructor(rpcUrl: string) {
    this.rpcUrl = rpcUrl;
  }

  async call<T>(method: string, params: unknown[]): Promise<T> {
    const id = this.nextId++;
    const response = await fetch(this.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(FIBER_RPC_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new FiberRpcError(response.status, `Fiber RPC HTTP ${response.status} for ${method}`);
    }
    const payload = (await response.json()) as RpcResponse<T>;
    if (payload.error) {
      throw new FiberRpcError(payload.error.code, payload.error.message);
    }
    if (payload.result === undefined) {
      throw new FiberRpcError(-1, `Fiber RPC returned no result for ${method}`);
    }
    return payload.result;
  }

  async nodeInfo(): Promise<NodeInfo> {
    const raw = await this.call<Record<string, unknown>>("node_info", []);
    return {
      nodeName: String(raw.node_name ?? ""),
      pubkey: String(raw.pubkey ?? ""),
      peersCount: hexToNumber(raw.peers_count),
      channelCount: hexToNumber(raw.channel_count),
      pendingChannelCount: hexToNumber(raw.pending_channel_count),
    };
  }

  // The chain hash identifies the CKB network this node runs on.
  // Receipts and QR payloads carry it so records never cross networks.
  async chainHash(): Promise<string> {
    const raw = await this.call<Record<string, unknown>>("node_info", []);
    return String(raw.chain_hash ?? "");
  }

  // Creates a payment invoice on this node. The amount is given in
  // base units and crosses the RPC boundary as a hex string. UDT
  // invoices carry the asset type script so the invoice settles in
  // that asset.
  // Cancels an invoice this node issued. Used as the
  // compensating action when a sale write is refused after the
  // invoice was created, so no live invoice is left untracked.
  async cancelInvoice(paymentHash: string): Promise<void> {
    await this.call("cancel_invoice", [{ payment_hash: paymentHash }]);
  }

  async newInvoice(
    amountBaseUnits: string,
    udtTypeScript?: UdtScript,
    expirySeconds = 3600,
    options?: { allowMpp?: boolean },
  ): Promise<CreatedInvoice> {
    const params: Record<string, unknown> = {
      amount: toHexAmount(amountBaseUnits),
      currency: "Fibt",
      expiry: `0x${expirySeconds.toString(16)}`,
    };
    // Multi-part payment is opt-in on the invoice. Only native
    // supplier settlement invoices carry it; shop receiving
    // invoices never do, so till sales always arrive whole.
    if (options?.allowMpp) params.allow_mpp = true;
    if (udtTypeScript) {
      params.udt_type_script = {
        code_hash: udtTypeScript.codeHash,
        hash_type: udtTypeScript.hashType,
        args: udtTypeScript.args,
      };
    }
    const raw = await this.call<Record<string, unknown>>("new_invoice", [params]);
    const invoice = raw.invoice as Record<string, unknown> | undefined;
    const data = invoice?.data as Record<string, unknown> | undefined;
    return {
      invoice: String(raw.invoice_address ?? ""),
      paymentHash: String(data?.payment_hash ?? ""),
    };
  }

  // Reads the recipient-side state of an invoice. Paid is the only
  // state that proves the recipient received the funds.
  async getInvoice(paymentHash: string): Promise<InvoiceState> {
    const raw = await this.call<Record<string, unknown>>("get_invoice", [{ payment_hash: paymentHash }]);
    const invoice = raw.invoice as Record<string, unknown> | undefined;
    const data = invoice?.data as Record<string, unknown> | undefined;
    return {
      status: String(raw.status ?? ""),
      invoice: String(raw.invoice_address ?? ""),
      paymentHash: String(data?.payment_hash ?? paymentHash),
    };
  }

  // Sends a payment for an invoice string. The result is the
  // payer-side view; settlement is only proven once the recipient
  // invoice reads Paid.
  //
  // When automatic route building refuses, the payment is retried
  // once over an explicit router built from the network graph.
  // A node records every failed forwarding attempt in its payment
  // history and then rules that edge out at the failed amount,
  // so after a genuine liquidity failure automatic
  // routing keeps refusing the settlement size for many minutes
  // even once liquidity is back. An explicit router does not pass
  // through that probability filter, and its success is recorded
  // in the same history, which lifts the refusal for later
  // payments too. The fallback only runs on a route-build
  // refusal, never after a payment attempt reached the network,
  // so it cannot double-pay an invoice.
  async sendPayment(
    invoice: string,
    maxFeeBaseUnits?: string,
    options?: { maxParts?: number },
  ): Promise<PaymentState> {
    const params: Record<string, unknown> = { invoice };
    if (maxFeeBaseUnits) params.max_fee_amount = toHexAmount(maxFeeBaseUnits);
    // The part limit lets one large payment travel in parts
    // across routes when no single route carries it. The node
    // decides how many parts actually travel, up to this limit,
    // and only on an invoice that allows multi-part payment.
    if (options?.maxParts !== undefined) {
      if (!Number.isInteger(options.maxParts) || options.maxParts < 1 || options.maxParts > 24) {
        throw new FiberRpcError(-32602, "maxParts must be a whole number between 1 and 24.");
      }
      params.max_parts = `0x${options.maxParts.toString(16)}`;
    }
    try {
      const raw = await this.call<Record<string, unknown>>("send_payment", [params]);
      return this.paymentState(raw);
    } catch (error) {
      if (!isRouteBuildRefusal(error)) throw error;
      const router = await this.buildExplicitRouter(invoice, maxFeeBaseUnits).catch(() => null);
      if (!router) throw error;
      const raw = await this.call<Record<string, unknown>>("send_payment_with_router", [{ invoice, router }]);
      const state = this.paymentState(raw);
      // The explicit router submitted here is the route this
      // payment travelled. When the node answer carries no router
      // of its own, the submitted hops are the recorded route.
      if (!state.hops) {
        const hops = parseRouterHops(router);
        if (hops) state.hops = hops;
      }
      return state;
    }
  }

  // Builds explicit router hops for an invoice from the network
  // graph: a direct channel when one can carry the amount, else
  // one intermediate hop. Returns null when no explicit route
  // qualifies, so the caller surfaces the original refusal.
  private async buildExplicitRouter(
    invoice: string,
    maxFeeBaseUnits?: string,
  ): Promise<Array<Record<string, unknown>> | null> {
    const parsed = await this.parseInvoice(invoice);
    const amount = BigInt(parsed.amountBaseUnits);
    if (amount <= 0n || !parsed.payeePublicKey) return null;
    const own = (await this.nodeInfo()).pubkey.toLowerCase();
    const payee = parsed.payeePublicKey.toLowerCase();
    if (payee === own) return null;

    // The graph pages by cursor. One page of 100 channels
    // never saw the Rovlo edges on a busy network, so pages
    // follow last_cursor until a short page, a missing or
    // unchanged cursor, or the page cap. A later page failing
    // keeps the pages already gathered: a route in page one
    // is never lost to a page two error.
    const graphChannels: Array<Record<string, unknown>> = [];
    const seenOutpoints = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < 50; page += 1) {
      const params: Record<string, unknown> = { limit: "0x64" };
      if (cursor !== null) params.after = cursor;
      let graph: { channels?: Array<Record<string, unknown>>; last_cursor?: unknown };
      try {
        graph = await this.call("graph_channels", [params]);
      } catch (error) {
        if (page === 0) throw error;
        break;
      }
      const channels = graph.channels ?? [];
      for (const channel of channels) {
        const outpoint = String(channel.channel_outpoint ?? "").toLowerCase();
        if (outpoint && seenOutpoints.has(outpoint)) continue;
        if (outpoint) seenOutpoints.add(outpoint);
        graphChannels.push(channel);
      }
      const nextCursor =
        typeof graph.last_cursor === "string" && graph.last_cursor.length > 0
          ? graph.last_cursor
          : null;
      if (channels.length < 100 || nextCursor === null || nextCursor === cursor) break;
      cursor = nextCursor;
    }
    const edges: GraphEdge[] = [];
    for (const channel of graphChannels) {
      edges.push(...graphEdges(channel, parsed.udtTypeScript));
    }
    const ownLocalByOutpoint = new Map<string, bigint>();
    const ownChannels = await this.listChannelDetails().catch(() => []);
    for (const channel of ownChannels) {
      ownLocalByOutpoint.set(
        channel.channelOutpoint,
        BigInt(channel.localBalanceBaseUnits),
      );
    }
    // Own ready channels are first hops even when the graph
    // has not caught up with them. The graph edge wins on a
    // duplicate outpoint because it carries the fee rate.
    const edgeOutpoints = new Set(edges.map((edge) => edge.outpoint.toLowerCase()));
    for (const channel of ownChannels) {
      if (!channel.enabled || channel.state !== "ChannelReady") continue;
      if (!channel.channelOutpoint || !channel.peerPubkey) continue;
      if (edgeOutpoints.has(channel.channelOutpoint.toLowerCase())) continue;
      if (!sameScript(channel.fundingUdtTypeScript, parsed.udtTypeScript)) continue;
      const local = BigInt(channel.localBalanceBaseUnits);
      const remote = BigInt(channel.remoteBalanceBaseUnits);
      if (local <= 0n) continue;
      edges.push({
        from: own,
        to: channel.peerPubkey.toLowerCase(),
        outpoint: channel.channelOutpoint,
        capacity: local + remote,
        feeRate: 0n,
        tlcMinimum: 0n,
        outboundLiquidity: local,
      });
    }

    const carries = (edge: GraphEdge, from: string, hopAmount: bigint): boolean => {
      if (edge.from !== from) return false;
      if (hopAmount < edge.tlcMinimum) return false;
      if (edge.outboundLiquidity !== null && hopAmount > edge.outboundLiquidity) return false;
      if (from === own) {
        const local = ownLocalByOutpoint.get(edge.outpoint);
        if (local !== undefined && hopAmount > local) return false;
      }
      return hopAmount <= edge.capacity;
    };

    const feeFor = (edge: GraphEdge, hopAmount: bigint): bigint =>
      (hopAmount * edge.feeRate + 999999n) / 1000000n;

    const finish = (hops: GraphEdge[]): Array<Record<string, unknown>> | null => {
      const amounts: bigint[] = new Array(hops.length);
      amounts[hops.length - 1] = amount;
      for (let i = hops.length - 2; i >= 0; i -= 1) {
        amounts[i] = amounts[i + 1] + feeFor(hops[i + 1], amounts[i + 1]);
      }
      for (let i = 0; i < hops.length; i += 1) {
        if (!carries(hops[i], hops[i].from, amounts[i])) return null;
      }
      const totalFee = amounts[0] - amount;
      if (maxFeeBaseUnits !== undefined && totalFee > BigInt(maxFeeBaseUnits)) return null;
      return hops.map((edge, i) => ({
        target: edge.to,
        channel_outpoint: edge.outpoint,
        amount_received: toHexAmount(amounts[i].toString(10)),
        incoming_tlc_expiry: toHexAmount((EXPIRY_STEP_MS * BigInt(hops.length - i)).toString(10)),
      }));
    };

    for (const edge of edges) {
      if (edge.from === own && edge.to === payee) {
        const router = finish([edge]);
        if (router) return router;
      }
    }
    for (const first of edges) {
      if (first.from !== own || first.to === payee) continue;
      for (const second of edges) {
        if (second.from !== first.to || second.to !== payee) continue;
        const router = finish([first, second]);
        if (router) return router;
      }
    }
    return null;
  }

  // Reads an invoice string without paying it. Refunds validate the
  // customer invoice through this read before any funds move: the
  // amount, asset, and expiry must match the sale being refunded,
  // and the payment hash is known before submission so the refund
  // record exists before the payment does.
  async parseInvoice(invoice: string): Promise<ParsedInvoice> {
    const decodeScriptMolecule = (hex: string): UdtScript => {
      // CKB Script molecule: a table of code_hash (32 bytes),
      // hash_type (1 byte), and args (length-prefixed bytes),
      // preceded by the total size and three field offsets.
      const unreadable = () => new FiberRpcError(-32602, "The invoice could not be read.");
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
      // 2, data2 4.
      const hashTypes: Record<number, string> = { 0: "data", 1: "type", 2: "data1", 4: "data2" };
      const hashType = hashTypes[bytes[hashTypeAt]];
      if (!hashType) throw unreadable();
      return {
        codeHash: `0x${bytes.subarray(codeHashAt, codeHashAt + 32).toString("hex")}`,
        hashType,
        args: `0x${bytes.subarray(argsAt + 4).toString("hex")}`,
      };
    };
    const raw = await this.call<Record<string, unknown>>("parse_invoice", [{ invoice }]);
    const parsed = raw.invoice as Record<string, unknown> | undefined;
    const data = parsed?.data as Record<string, unknown> | undefined;
    const attrs = Array.isArray(data?.attrs) ? (data.attrs as Array<Record<string, unknown>>) : [];
    let payeePublicKey = "";
    let expirySeconds = 0;
    let expirySeen = false;
    let udtTypeScript: UdtScript | undefined;
    for (const attr of attrs) {
      if (!attr || typeof attr !== "object" || Array.isArray(attr)) {
        throw new FiberRpcError(-32602, "The invoice could not be read.");
      }
      if (typeof attr.payee_public_key === "string") {
        if (payeePublicKey && payeePublicKey.toLowerCase() !== attr.payee_public_key.toLowerCase()) throw new FiberRpcError(-32602, "The invoice could not be read.");
        payeePublicKey = attr.payee_public_key;
      }
      if (attr.expiry_time !== undefined) {
        const next = hexToNumber(attr.expiry_time);
        // An expiry of 0 is a real value, not unset: a later
        // different expiry conflicts and refuses, instead of
        // silently replacing the first.
        if (expirySeen && expirySeconds !== next) throw new FiberRpcError(-32602, "The invoice could not be read.");
        expirySeen = true;
        expirySeconds = next;
      }
      // A present udt_type_script attribute must be the object
      // form. Anything else (null, a string, an array) is a
      // malformed answer: refuse it instead of reading the
      // invoice as native CKB.
      if (attr.udt_type_script !== undefined && (!attr.udt_type_script || typeof attr.udt_type_script !== "object" || Array.isArray(attr.udt_type_script))) {
        throw new FiberRpcError(-32602, "The invoice could not be read.");
      }
      const udt = attr.udt_type_script as Record<string, unknown> | undefined;
      if (udt) {
        const codeHash = String(udt.code_hash ?? "").toLowerCase();
        const hashType = String(udt.hash_type ?? "");
        const args = String(udt.args ?? "").toLowerCase();
        if (
          !/^0x[0-9a-f]{64}$/.test(codeHash) ||
          !["type", "data", "data1", "data2"].includes(hashType) ||
          !/^0x([0-9a-f]{2})*$/.test(args)
        ) {
          throw new FiberRpcError(-32602, "The invoice could not be read.");
        }
        const nextScript = { codeHash, hashType, args };
        if (udtTypeScript && JSON.stringify(udtTypeScript) !== JSON.stringify(nextScript)) throw new FiberRpcError(-32602, "The invoice could not be read.");
        udtTypeScript = nextScript;
      }
      // App-issued invoices carry the UDT script as serialized
      // molecule bytes in a udt_script attribute instead of the
      // object form node-issued invoices use. A present
      // non-string value is malformed and refuses the same way.
      if (attr.udt_script !== undefined && typeof attr.udt_script !== "string") {
        throw new FiberRpcError(-32602, "The invoice could not be read.");
      }
      if (typeof attr.udt_script === "string") {
        const nextScript = decodeScriptMolecule(attr.udt_script);
        if (udtTypeScript && JSON.stringify(udtTypeScript) !== JSON.stringify(nextScript)) throw new FiberRpcError(-32602, "The invoice could not be read.");
        udtTypeScript = nextScript;
      }
    }
    const timestampMs = hexToNumber(data?.timestamp);
    return {
      amountBaseUnits: fromHexAmount(parsed?.amount),
      paymentHash: String(data?.payment_hash ?? "").toLowerCase(),
      payeePublicKey: payeePublicKey.toLowerCase(),
      expiresAtMs: expirySeconds > 0 ? timestampMs + expirySeconds * 1000 : null,
      udtTypeScript,
    };
  }

  // Sends a keysend payment straight to a node public key,
  // with no invoice. It travels a single route. The answer is
  // the payer-side record only: keysend gives no recipient
  // confirmation, so callers never claim one.
  async sendKeysend(
    targetPubkey: string,
    amountBaseUnits: string,
    udtTypeScript?: UdtScript,
    maxFeeBaseUnits?: string,
  ): Promise<PaymentState> {
    const params: Record<string, unknown> = {
      target_pubkey: targetPubkey.toLowerCase(),
      amount: toHexAmount(amountBaseUnits),
      keysend: true,
    };
    if (maxFeeBaseUnits) params.max_fee_amount = toHexAmount(maxFeeBaseUnits);
    if (udtTypeScript) {
      params.udt_type_script = {
        code_hash: udtTypeScript.codeHash,
        hash_type: udtTypeScript.hashType,
        args: udtTypeScript.args,
      };
    }
    const raw = await this.call<Record<string, unknown>>("send_payment", [params]);
    return this.paymentState(raw);
  }

  // Total local channel balance in one asset, read live from
  // the channel list. Native channels count when no script is
  // given; UDT channels count only on an exact script match.
  async assetBalanceBaseUnits(udtTypeScript?: UdtScript): Promise<string> {
    const channels = await this.listChannelDetails();
    let total = 0n;
    for (const channel of channels) {
      if (sameScript(channel.fundingUdtTypeScript, udtTypeScript)) {
        total += BigInt(channel.localBalanceBaseUnits);
      }
    }
    return total.toString(10);
  }

  // Creates a hold invoice: an invoice carrying only the
  // payment hash, so incoming funds are accepted and held
  // until the preimage is revealed with settleInvoice, or
  // returned when the invoice is cancelled or expires. The
  // hash algorithm is sha256, named explicitly so the holder
  // of the preimage can prove the match.
  async newHoldInvoice(
    amountBaseUnits: string,
    paymentHash: string,
    udtTypeScript?: UdtScript,
    expirySeconds = 21600,
  ): Promise<CreatedInvoice> {
    const params: Record<string, unknown> = {
      amount: toHexAmount(amountBaseUnits),
      currency: "Fibt",
      expiry: `0x${expirySeconds.toString(16)}`,
      payment_hash: paymentHash,
      hash_algorithm: "sha256",
      // The node minimum final expiry delta is 16 hours. The
      // confirmation window is Rovlo policy on top of it:
      // Rovlo cancels and returns an unconfirmed hold when
      // the window runs out, well before this limit.
      final_expiry_delta: `0x${(16 * 3600 * 1000).toString(16)}`,
    };
    if (udtTypeScript) {
      params.udt_type_script = {
        code_hash: udtTypeScript.codeHash,
        hash_type: udtTypeScript.hashType,
        args: udtTypeScript.args,
      };
    }
    const raw = await this.call<Record<string, unknown>>("new_invoice", [params]);
    const invoice = raw.invoice as Record<string, unknown> | undefined;
    const data = invoice?.data as Record<string, unknown> | undefined;
    return {
      invoice: String(raw.invoice_address ?? ""),
      paymentHash: String(data?.payment_hash ?? paymentHash),
    };
  }

  // Releases a held invoice by revealing the preimage. Only
  // the holder of the release key can do this.
  async settleInvoice(paymentHash: string, paymentPreimage: string): Promise<void> {
    await this.call("settle_invoice", [
      { payment_hash: paymentHash, payment_preimage: paymentPreimage },
    ]);
  }

  async getPayment(paymentHash: string): Promise<PaymentState> {
    const raw = await this.call<Record<string, unknown>>("get_payment", [{ payment_hash: paymentHash }]);
    return this.paymentState(raw);
  }

  private paymentState(raw: Record<string, unknown>): PaymentState {
    const state: PaymentState = {
      paymentHash: String(raw.payment_hash ?? ""),
      status: String(raw.status ?? ""),
      feeBaseUnits: fromHexAmount(raw.fee),
    };
    if (typeof raw.payment_preimage === "string" && raw.payment_preimage.length > 0) {
      state.preimage = raw.payment_preimage;
    }
    if (typeof raw.failed_error === "string" && raw.failed_error.length > 0) {
      state.error = raw.failed_error;
    }
    const hops = parseRouterHops(raw.router);
    if (hops) state.hops = hops;
    const parts = parsePaymentParts(raw.routers, raw.amount);
    if (parts) state.parts = parts;
    return state;
  }

  // The full channel list for liquidity reads. Every entry must
  // be well formed: a malformed entry refuses the whole read
  // instead of listing a partial mesh as if it were complete.
  async listChannelDetails(): Promise<ChannelDetail[]> {
    const raw = await this.call<{ channels?: Array<Record<string, unknown>> }>("list_channels", [{}]);
    if (!Array.isArray(raw.channels)) {
      throw new FiberRpcError(-1, "Fiber RPC returned no channel list");
    }
    return raw.channels.map((channel) => {
      const state = channel.state as Record<string, unknown> | string | undefined;
      const stateName =
        typeof state === "object" && state !== null ? String(state.state_name ?? "") : String(state ?? "");
      const channelId = String(channel.channel_id ?? "").toLowerCase();
      const channelOutpoint = String(channel.channel_outpoint ?? "").toLowerCase();
      const peerPubkey = String(channel.pubkey ?? "").toLowerCase();
      const hexAmount = (value: unknown): string => {
        if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) {
          throw new FiberRpcError(-1, "Fiber RPC returned a malformed channel balance");
        }
        return BigInt(value).toString(10);
      };
      if (
        !/^0x[0-9a-f]{64}$/.test(channelId) ||
        !/^0x[0-9a-f]{72}$/.test(channelOutpoint) ||
        !/^0[23][0-9a-f]{64}$/.test(peerPubkey) ||
        stateName.length === 0 ||
        typeof channel.enabled !== "boolean" ||
        typeof channel.is_public !== "boolean"
      ) {
        throw new FiberRpcError(-1, "Fiber RPC returned a malformed channel");
      }
      let fundingUdtTypeScript: UdtScript | undefined;
      const script = channel.funding_udt_type_script as Record<string, unknown> | null | undefined;
      if (script !== null && script !== undefined) {
        if (typeof script !== "object" || Array.isArray(script)) {
          throw new FiberRpcError(-1, "Fiber RPC returned a malformed channel asset");
        }
        const codeHash = String(script.code_hash ?? "").toLowerCase();
        const hashType = String(script.hash_type ?? "");
        const args = String(script.args ?? "").toLowerCase();
        if (
          !/^0x[0-9a-f]{64}$/.test(codeHash) ||
          !["type", "data", "data1", "data2"].includes(hashType) ||
          !/^0x([0-9a-f]{2})*$/.test(args)
        ) {
          throw new FiberRpcError(-1, "Fiber RPC returned a malformed channel asset");
        }
        fundingUdtTypeScript = { codeHash, hashType, args };
      }
      return {
        channelId,
        channelOutpoint,
        peerPubkey,
        state: stateName,
        enabled: channel.enabled,
        isPublic: channel.is_public,
        localBalanceBaseUnits: hexAmount(channel.local_balance),
        remoteBalanceBaseUnits: hexAmount(channel.remote_balance),
        ...(fundingUdtTypeScript ? { fundingUdtTypeScript } : {}),
      };
    });
  }

  async listChannels(): Promise<ChannelSummary[]> {
    const raw = await this.call<{ channels?: Array<Record<string, unknown>> }>("list_channels", [{}]);
    const channels = raw.channels ?? [];
    return channels.map((channel) => {
      const state = channel.state as Record<string, unknown> | string | undefined;
      const stateName =
        typeof state === "object" && state !== null ? String(state.state_name ?? "") : String(state ?? "");
      return {
        channelId: String(channel.channel_id ?? ""),
        state: stateName,
        localBalanceShannons: String(channel.local_balance ?? "0x0"),
        remoteBalanceShannons: String(channel.remote_balance ?? "0x0"),
        isUdt: Boolean(channel.funding_udt_type_script),
      };
    });
  }
}
