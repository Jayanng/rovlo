// The explicit-router fallback in FiberClient.sendPayment,
// exercised against a scripted node RPC. A node that refuses
// automatic route building must still settle through an explicit
// router, and a refusal that is not a route-build refusal must
// surface unchanged with no second payment attempt.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { FIBER_RPC_TIMEOUT_MS, FiberClient, FiberRpcError } from "../dist/fiber.js";

const OWN = "03" + "11".repeat(32);
const HUB = "03" + "22".repeat(32);
const PAYEE = "03" + "33".repeat(32);
const HASH = "0x" + "ab".repeat(32);
const OUTPOINT_1 = "0x" + "01".repeat(36);
const OUTPOINT_2 = "0x" + "02".repeat(36);

function hex(value) {
  return `0x${BigInt(value).toString(16)}`;
}

function channelUpdate() {
  return {
    timestamp: "0x1",
    enabled: true,
    outbound_liquidity: null,
    tlc_expiry_delta: "0xdbba00",
    tlc_minimum_value: "0x0",
    fee_rate: "0x3e8",
  };
}

async function scriptedNode(handlers) {
  const calls = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const request = JSON.parse(body);
      calls.push(request.method);
      const handler = handlers[request.method];
      const reply = handler
        ? handler(request.params)
        : { error: { code: -32601, message: `unknown method ${request.method}` } };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return { url: `http://127.0.0.1:${port}/`, calls, close: () => server.close() };
}

function meshHandlers(sendPaymentReply, captured) {
  return {
    send_payment: () => sendPaymentReply,
    parse_invoice: () => ({
      result: {
        invoice: {
          amount: hex(300000000),
          data: {
            payment_hash: HASH,
            timestamp: hex(1700000000000),
            attrs: [{ payee_public_key: PAYEE }, { expiry_time: hex(3600) }],
          },
        },
      },
    }),
    node_info: () => ({ result: { node_name: "test", pubkey: OWN, peers_count: "0x1", channel_count: "0x1", pending_channel_count: "0x0" } }),
    graph_channels: () => ({
      result: {
        channels: [
          {
            channel_outpoint: OUTPOINT_1,
            node1: OWN,
            node2: HUB,
            capacity: hex(50000000000),
            udt_type_script: null,
            update_info_of_node1: channelUpdate(),
            update_info_of_node2: channelUpdate(),
          },
          {
            channel_outpoint: OUTPOINT_2,
            node1: HUB,
            node2: PAYEE,
            capacity: hex(50000000000),
            udt_type_script: null,
            update_info_of_node1: channelUpdate(),
            update_info_of_node2: channelUpdate(),
          },
        ],
      },
    }),
    list_channels: () => ({
      result: {
        channels: [
          {
            channel_outpoint: OUTPOINT_1,
            channel_id: "0x" + "cd".repeat(32),
            state: { state_name: "ChannelReady" },
            local_balance: hex(40000000000),
            remote_balance: hex(10000000000),
          },
        ],
      },
    }),
    send_payment_with_router: (params) => {
      captured.router = params[0].router;
      return { result: { payment_hash: HASH, status: "Success", fee: hex(300000) } };
    },
  };
}

test("a route-build refusal settles through an explicit router", async () => {
  const captured = {};
  const node = await scriptedNode(meshHandlers(
    { error: { code: -32000, message: "Build payment route error: Failed to build route, PathFind error: no path found" } },
    captured,
  ));
  try {
    const client = new FiberClient(node.url);
    const payment = await client.sendPayment("fibt-invoice", "1000000");
    assert.equal(payment.status, "Success");
    assert.equal(payment.paymentHash, HASH);
    assert.deepEqual(node.calls, ["send_payment", "parse_invoice", "node_info", "graph_channels", "list_channels", "send_payment_with_router"]);
    assert.equal(captured.router.length, 2);
    assert.equal(captured.router[0].target, HUB);
    assert.equal(captured.router[0].channel_outpoint, OUTPOINT_1);
    assert.equal(BigInt(captured.router[0].amount_received), 300300000n);
    assert.equal(BigInt(captured.router[0].incoming_tlc_expiry), 172800000n);
    assert.equal(captured.router[1].target, PAYEE);
    assert.equal(captured.router[1].channel_outpoint, OUTPOINT_2);
    assert.equal(BigInt(captured.router[1].amount_received), 300000000n);
    assert.equal(BigInt(captured.router[1].incoming_tlc_expiry), 86400000n);
    // The submitted explicit router is the recorded route.
    assert.deepEqual(payment.hops, [
      { targetPubkey: HUB, channelOutpoint: OUTPOINT_1, amountReceivedBaseUnits: "300300000" },
      { targetPubkey: PAYEE, channelOutpoint: OUTPOINT_2, amountReceivedBaseUnits: "300000000" },
    ]);
  } finally {
    node.close();
  }
});

test("a refusal that is not a route-build refusal surfaces with no second attempt", async () => {
  const captured = {};
  const node = await scriptedNode(meshHandlers(
    { error: { code: -32000, message: "invoice already paid" } },
    captured,
  ));
  try {
    const client = new FiberClient(node.url);
    await assert.rejects(client.sendPayment("fibt-invoice", "1000000"), (error) => {
      assert.ok(error instanceof FiberRpcError);
      assert.equal(error.message, "invoice already paid");
      return true;
    });
    assert.deepEqual(node.calls, ["send_payment"]);
    assert.equal(captured.router, undefined);
  } finally {
    node.close();
  }
});

test("the fallback stays inside the fee cap", async () => {
  const captured = {};
  const node = await scriptedNode(meshHandlers(
    { error: { code: -32000, message: "Build payment route error: Failed to build route, PathFind error: no path found" } },
    captured,
  ));
  try {
    const client = new FiberClient(node.url);
    await assert.rejects(client.sendPayment("fibt-invoice", "100"), /no path found/);
    assert.equal(captured.router, undefined);
    assert.ok(!node.calls.includes("send_payment_with_router"));
  } finally {
    node.close();
  }
});

test("a router in the send_payment result is captured as hops", async () => {
  const captured = {};
  const node = await scriptedNode(meshHandlers(
    {
      result: {
        payment_hash: HASH,
        status: "Success",
        fee: hex(300000),
        router: [
          { target: HUB, channel_outpoint: OUTPOINT_1, amount_received: hex(300300000), incoming_tlc_expiry: hex(172800000) },
          { target: PAYEE, channel_outpoint: OUTPOINT_2, amount_received: hex(300000000), incoming_tlc_expiry: hex(86400000) },
        ],
      },
    },
    captured,
  ));
  try {
    const client = new FiberClient(node.url);
    const payment = await client.sendPayment("fibt-invoice", "1000000");
    assert.deepEqual(node.calls, ["send_payment"]);
    assert.deepEqual(payment.hops, [
      { targetPubkey: HUB, channelOutpoint: OUTPOINT_1, amountReceivedBaseUnits: "300300000" },
      { targetPubkey: PAYEE, channelOutpoint: OUTPOINT_2, amountReceivedBaseUnits: "300000000" },
    ]);
  } finally {
    node.close();
  }
});

test("no router in the result records no hops, and a malformed router records none either", async () => {
  const captured = {};
  const absent = await scriptedNode(meshHandlers(
    { result: { payment_hash: HASH, status: "Success", fee: hex(0) } },
    captured,
  ));
  try {
    const payment = await new FiberClient(absent.url).sendPayment("fibt-invoice", "1000000");
    assert.equal(payment.hops, undefined);
  } finally {
    absent.close();
  }
  const malformed = await scriptedNode(meshHandlers(
    {
      result: {
        payment_hash: HASH,
        status: "Success",
        fee: hex(300000),
        router: [{ target: "not-a-key", channel_outpoint: OUTPOINT_1, amount_received: hex(300300000) }],
      },
    },
    captured,
  ));
  try {
    const payment = await new FiberClient(malformed.url).sendPayment("fibt-invoice", "1000000");
    assert.equal(payment.hops, undefined, "a partial or malformed route is never recorded");
  } finally {
    malformed.close();
  }
});

test("multi-part: allow_mpp on the invoice, max_parts on the payment, parts recorded only when they add up", async () => {
  const seen = [];
  const node = await scriptedNode({
    new_invoice: (params) => {
      seen.push(["new_invoice", params[0]]);
      return {
        result: {
          invoice_address: "fibt-large",
          invoice: { data: { payment_hash: HASH } },
        },
      };
    },
    send_payment: (params) => {
      seen.push(["send_payment", params[0]]);
      return {
        result: {
          payment_hash: HASH,
          status: "Success",
          fee: hex(5500000),
          amount: hex(8500000000),
          routers: [
            [
              { target: HUB, channel_outpoint: OUTPOINT_1, amount_received: hex(3002000000) },
              { target: PAYEE, channel_outpoint: OUTPOINT_2, amount_received: hex(3000000000) },
            ],
            [{ target: PAYEE, channel_outpoint: OUTPOINT_1, amount_received: hex(3000000000) }],
            [{ target: PAYEE, channel_outpoint: OUTPOINT_2, amount_received: hex(2500000000) }],
          ],
        },
      };
    },
  });
  try {
    const client = new FiberClient(node.url);
    const created = await client.newInvoice("8500000000", undefined, 3600, { allowMpp: true });
    assert.equal(created.invoice, "fibt-large");
    assert.equal(seen[0][1].allow_mpp, true, "native supplier invoice allows multi-part payment");
    const plain = await client.newInvoice("500000000", undefined, 3600);
    assert.equal(plain.invoice, "fibt-large");
    assert.equal(seen[1][1].allow_mpp, undefined, "shop receiving invoices never allow multi-part");
    const payment = await client.sendPayment("fibt-large", "1000000", { maxParts: 12 });
    assert.equal(seen[2][1].max_parts, "0xc", "payer sends with the part limit");
    assert.equal(payment.parts.length, 3);
    assert.deepEqual(
      payment.parts.map((part) => part.amountBaseUnits),
      ["3000000000", "3000000000", "2500000000"],
    );
    await assert.rejects(() => client.sendPayment("fibt-large", "1000000", { maxParts: 0 }), FiberRpcError);
  } finally {
    node.close();
  }
  const short = await scriptedNode({
    send_payment: () => ({
      result: {
        payment_hash: HASH,
        status: "Success",
        fee: hex(1),
        amount: hex(8500000000),
        routers: [[{ target: PAYEE, channel_outpoint: OUTPOINT_1, amount_received: hex(3000000000) }]],
      },
    }),
  });
  try {
    const payment = await new FiberClient(short.url).sendPayment("fibt-large", "1000000", { maxParts: 12 });
    assert.equal(payment.parts, undefined, "parts that do not add up are never recorded");
  } finally {
    short.close();
  }
});

test("every Fiber RPC call carries the timeout signal", async () => {
  assert.equal(FIBER_RPC_TIMEOUT_MS, 15000);
  const originalFetch = globalThis.fetch;
  let seenSignal = null;
  globalThis.fetch = async (url, init) => {
    seenSignal = init.signal;
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { node_name: "test", pubkey: OWN, peers_count: "0x0", channel_count: "0x0", pending_channel_count: "0x0" },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  try {
    const info = await new FiberClient("http://127.0.0.1:1/").nodeInfo();
    assert.equal(info.pubkey, OWN);
    assert.ok(seenSignal instanceof AbortSignal, "the call carries an abort signal");
    assert.equal(seenSignal.aborted, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


function fillerChannel(index) {
  return {
    channel_outpoint: `0x${(index + 16).toString(16).padStart(72, "0")}`,
    node1: "03" + "55".repeat(32),
    node2: "03" + "66".repeat(32),
    capacity: hex(1000),
    udt_type_script: null,
    update_info_of_node1: channelUpdate(),
    update_info_of_node2: channelUpdate(),
  };
}

function rovloGraphChannels() {
  return [
    {
      channel_outpoint: OUTPOINT_1,
      node1: OWN,
      node2: HUB,
      capacity: hex(50000000000),
      udt_type_script: null,
      update_info_of_node1: channelUpdate(),
      update_info_of_node2: channelUpdate(),
    },
    {
      channel_outpoint: OUTPOINT_2,
      node1: HUB,
      node2: PAYEE,
      capacity: hex(50000000000),
      udt_type_script: null,
      update_info_of_node1: channelUpdate(),
      update_info_of_node2: channelUpdate(),
    },
  ];
}

test("the graph pages by cursor until the Rovlo edges appear", async () => {
  const captured = {};
  const handlers = meshHandlers(
    { error: { code: -32000, message: "Build payment route error: no path found" } },
    captured,
  );
  let graphCalls = 0;
  handlers.graph_channels = (params) => {
    graphCalls += 1;
    if (params[0].after === "cursor-1") {
      return { result: { channels: rovloGraphChannels(), last_cursor: "cursor-2" } };
    }
    return {
      result: {
        channels: Array.from({ length: 100 }, (_, index) => fillerChannel(index)),
        last_cursor: "cursor-1",
      },
    };
  };
  const node = await scriptedNode(handlers);
  try {
    const payment = await new FiberClient(node.url).sendPayment("fibt-invoice", "1000000");
    assert.equal(payment.status, "Success");
    assert.equal(graphCalls, 2, "the second page was read");
    assert.equal(captured.router.length, 2);
  } finally {
    node.close();
  }
});

test("a later graph page failing keeps the route from the first page", async () => {
  const captured = {};
  const handlers = meshHandlers(
    { error: { code: -32000, message: "Build payment route error: no path found" } },
    captured,
  );
  handlers.graph_channels = (params) => {
    if (params[0].after) {
      return { error: { code: -32000, message: "graph page unavailable" } };
    }
    return {
      result: {
        channels: [
          ...rovloGraphChannels(),
          ...Array.from({ length: 98 }, (_, index) => fillerChannel(index)),
        ],
        last_cursor: "cursor-1",
      },
    };
  };
  const node = await scriptedNode(handlers);
  try {
    const payment = await new FiberClient(node.url).sendPayment("fibt-invoice", "1000000");
    assert.equal(payment.status, "Success");
    assert.equal(captured.router.length, 2);
  } finally {
    node.close();
  }
});

test("an own ready channel is a first hop even when the graph misses it", async () => {
  const captured = {};
  const handlers = meshHandlers(
    { error: { code: -32000, message: "Build payment route error: no path found" } },
    captured,
  );
  handlers.graph_channels = () => ({
    result: { channels: [rovloGraphChannels()[1]] },
  });
  handlers.list_channels = () => ({
    result: {
      channels: [
        {
          channel_outpoint: OUTPOINT_1,
          channel_id: "0x" + "cd".repeat(32),
          pubkey: HUB,
          state: { state_name: "ChannelReady" },
          enabled: true,
          is_public: true,
          local_balance: hex(40000000000),
          remote_balance: hex(10000000000),
          funding_udt_type_script: null,
        },
      ],
    },
  });
  const node = await scriptedNode(handlers);
  try {
    const payment = await new FiberClient(node.url).sendPayment("fibt-invoice", "1000000");
    assert.equal(payment.status, "Success");
    assert.equal(captured.router.length, 2);
    assert.equal(captured.router[0].channel_outpoint, OUTPOINT_1);
    assert.equal(captured.router[0].target, HUB);
  } finally {
    node.close();
  }
});

test("duplicate invoice expiry attributes refuse, including expiry zero first", async () => {
  const node = await scriptedNode({
    parse_invoice: () => ({
      result: {
        invoice: {
          amount: hex(300000000),
          data: {
            payment_hash: HASH,
            timestamp: hex(1700000000000),
            attrs: [
              { payee_public_key: PAYEE },
              { expiry_time: "0x0" },
              { expiry_time: hex(3600) },
            ],
          },
        },
      },
    }),
  });
  try {
    await assert.rejects(new FiberClient(node.url).parseInvoice("fibt-invoice"), /could not be read/);
  } finally {
    node.close();
  }
});
