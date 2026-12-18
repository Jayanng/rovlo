// Liquidity health reads. Every figure here comes from a live
// node channel list or a live chain cell read; nothing is
// estimated, cached across requests, or carried from an earlier
// check. A read that fails leaves its field null or its section
// unreachable, so the panel shows unknown instead of zero.

import type {
  LiquidityAssetTotal,
  LiquidityChannel,
  LiquidityPeer,
  LiquidityResponse,
  LiquidityRouteState,
} from "rovlo-contract";
import type { ChannelDetail } from "./fiber.js";

// The retailer inbound alert line: under 20 RVD of room left to
// receive, the panel warns and offers the top-up request.
export const RETAILER_ALERT_LINE_BASE_UNITS = "2000000000";
// The receiving service route to the hub carries tenant
// payments. Under 500 RVD outbound the route is low and a
// top-up is due the same day; under 100 RVD it is critical and
// no demo or load run starts until it is restored.
export const ROUTE_ALERT_LINE_BASE_UNITS = "50000000000";
export const ROUTE_CRITICAL_LINE_BASE_UNITS = "10000000000";

// The RVD type script the contract publishes for this build.
// A channel carrying exactly this script is an RVD channel; a
// channel with no script is CKB; any other script is another
// UDT and is never counted as either.
export const RVD_TYPE_SCRIPT: { codeHash: string; hashType: "type"; args: string } = {
  codeHash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
  hashType: "type",
  args: "0x3317ed02a56e10fdd29bfb9bb687c9976e4eacbc59da9d4185420b8e3725370c00000000",
};

// The public Fiber relay the hub holds a channel to. Named by
// its node public key so the panel can say public relay instead
// of external; any other unknown peer stays external.
export const PUBLIC_RELAY_PUBKEY =
  "02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71";

export function assetCodeOf(channel: ChannelDetail): "RVD" | "CKB" | "other-UDT" {
  const script = channel.fundingUdtTypeScript;
  if (!script) return "CKB";
  if (
    script.codeHash.toLowerCase() === RVD_TYPE_SCRIPT.codeHash &&
    script.hashType === RVD_TYPE_SCRIPT.hashType &&
    script.args.toLowerCase() === RVD_TYPE_SCRIPT.args
  ) {
    return "RVD";
  }
  return "other-UDT";
}

export function peerName(
  peerPubkey: string,
  known: { merchant?: string; supplier?: string; receivingService?: string },
): LiquidityPeer {
  const peer = peerPubkey.toLowerCase();
  if (known.merchant && peer === known.merchant.toLowerCase()) return "merchant";
  if (known.supplier && peer === known.supplier.toLowerCase()) return "supplier";
  if (known.receivingService && peer === known.receivingService.toLowerCase()) return "receiving-service";
  if (peer === PUBLIC_RELAY_PUBKEY) return "public-relay";
  return "external";
}

export function totalsFor(channels: LiquidityChannel[]): LiquidityAssetTotal[] {
  const totals: LiquidityAssetTotal[] = [];
  for (const assetCode of ["RVD", "CKB"] as const) {
    const ready = channels.filter((channel) => channel.ready && channel.assetCode === assetCode);
    if (ready.length === 0) continue;
    totals.push({
      assetCode,
      readyChannels: ready.length,
      outboundBaseUnits: ready
        .reduce((sum, channel) => sum + BigInt(channel.outboundBaseUnits), 0n)
        .toString(),
      inboundBaseUnits: ready
        .reduce((sum, channel) => sum + BigInt(channel.inboundBaseUnits), 0n)
        .toString(),
    });
  }
  return totals;
}

export function routeStateFor(routeRvdOutboundBaseUnits: string | null): LiquidityRouteState {
  if (routeRvdOutboundBaseUnits === null) return "unknown";
  const outbound = BigInt(routeRvdOutboundBaseUnits);
  if (outbound < BigInt(ROUTE_CRITICAL_LINE_BASE_UNITS)) return "critical";
  if (outbound < BigInt(ROUTE_ALERT_LINE_BASE_UNITS)) return "low";
  return "healthy";
}

// Reads one funding cell capacity from the chain. Null when the
// cell cannot be read live, is not live, or the answer is
// malformed: a missing read is unknown, never zero.
export async function readCellCapacity(
  ckbRpcUrl: string,
  channelOutpoint: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  if (!/^0x[0-9a-fA-F]{72}$/.test(channelOutpoint)) return null;
  const txHash = `0x${channelOutpoint.slice(2, 66)}`;
  const indexBytes = channelOutpoint.slice(66);
  let index = 0;
  for (let i = indexBytes.length - 2; i >= 0; i -= 2) {
    index = index * 256 + Number.parseInt(indexBytes.slice(i, i + 2), 16);
  }
  try {
    const response = await fetchImpl(ckbRpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "get_live_cell",
        params: [{ tx_hash: txHash, index: `0x${index.toString(16)}` }, true],
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as {
      result?: { status?: string; cell?: { output?: { capacity?: string } } | null };
      error?: unknown;
    };
    if (body.error || body.result?.status !== "live") return null;
    const capacity = body.result.cell?.output?.capacity;
    if (typeof capacity !== "string" || !/^0x[0-9a-fA-F]+$/.test(capacity)) return null;
    return BigInt(capacity).toString();
  } catch {
    return null;
  }
}

// Builds the hub section from the hub channel list and the
// funding cell capacities read beside it. Fee reserve derives
// exactly on CKB channels only: capacity left after both
// balances. UDT channels carry null, because the node does not
// report the reserve split.
export function hubSection(
  channels: ChannelDetail[],
  capacities: Map<string, string | null>,
  known: { merchant?: string; supplier?: string; receivingService?: string },
): LiquidityResponse["hub"] {
  const listed: LiquidityChannel[] = channels.map((channel) => {
    const assetCode = assetCodeOf(channel);
    const capacity = capacities.get(channel.channelId) ?? null;
    let feeReserve: string | null = null;
    if (assetCode === "CKB" && capacity !== null) {
      const reserve =
        BigInt(capacity) - BigInt(channel.localBalanceBaseUnits) - BigInt(channel.remoteBalanceBaseUnits);
      feeReserve = reserve >= 0n ? reserve.toString() : null;
    }
    return {
      channelId: channel.channelId,
      peer: peerName(channel.peerPubkey, known),
      peerPubkey: channel.peerPubkey.toLowerCase(),
      assetCode,
      state: channel.state,
      ready: channel.state === "ChannelReady",
      enabled: channel.enabled,
      isPublic: channel.isPublic,
      outboundBaseUnits: channel.localBalanceBaseUnits,
      inboundBaseUnits: channel.remoteBalanceBaseUnits,
      ckbCapacityBaseUnits: capacity,
      feeReserveBaseUnits: feeReserve,
    };
  });
  const capacityRead = listed.filter((channel) => channel.ckbCapacityBaseUnits !== null);
  const reserveRead = listed.filter((channel) => channel.feeReserveBaseUnits !== null);
  return {
    reachable: true,
    channels: listed,
    totals: totalsFor(listed),
    ckbCapacityBaseUnits:
      capacityRead.length === 0
        ? null
        : capacityRead
            .reduce((sum, channel) => sum + BigInt(channel.ckbCapacityBaseUnits as string), 0n)
            .toString(),
    capacityChannelsRead: capacityRead.length,
    feeReserveBaseUnits:
      reserveRead.length === 0
        ? null
        : reserveRead
            .reduce((sum, channel) => sum + BigInt(channel.feeReserveBaseUnits as string), 0n)
            .toString(),
    feeReserveChannelsRead: reserveRead.length,
  };
}

export function unreachableHub(): LiquidityResponse["hub"] {
  return {
    reachable: false,
    channels: [],
    totals: [],
    ckbCapacityBaseUnits: null,
    capacityChannelsRead: 0,
    feeReserveBaseUnits: null,
    feeReserveChannelsRead: 0,
  };
}

export function unreachableReceivingService(): LiquidityResponse["receivingService"] {
  return {
    reachable: false,
    readyChannels: 0,
    aggregateOutbound: [],
    routeToHubOutbound: [],
    routeAlertLineBaseUnits: ROUTE_ALERT_LINE_BASE_UNITS,
    routeCriticalLineBaseUnits: ROUTE_CRITICAL_LINE_BASE_UNITS,
    routeState: "unknown",
  };
}
