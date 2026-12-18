// Live check: start the built backend, read /health, and confirm every
// configured Fiber node answers with real channel state.
import { spawn } from "node:child_process";

const port = 18787;
const server = spawn("node", ["dist/index.js"], {
  env: { ...process.env, PORT: String(port), NO_PROXY: "127.0.0.1,localhost" },
  stdio: ["ignore", "pipe", "pipe"],
});

function fail(message) {
  console.error(`FAIL: ${message}`);
  server.kill();
  process.exit(1);
}

async function main() {
  let health = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      health = await response.json();
      if (response.ok) break;
    } catch {
      // Server still starting; keep waiting.
    }
  }
  if (!health) fail("health endpoint did not answer");
  if (health.ok !== true) fail(`health not ok: ${JSON.stringify(health)}`);
  if (health.degraded !== false) fail(`health should not be degraded with all nodes up: ${JSON.stringify(health.degraded)}`);
  const roles = health.nodes.map((node) => node.role).sort();
  const expected = ["hub", "merchant", "supplier"];
  if (JSON.stringify(roles) !== JSON.stringify(expected)) {
    fail(`unexpected node roles: ${roles.join(",")}`);
  }
  for (const node of health.nodes) {
    if (!node.reachable) fail(`node ${node.role} unreachable: ${node.error}`);
    if (!node.info || !node.info.pubkey) fail(`node ${node.role} missing pubkey`);
    if (!Array.isArray(node.channels)) fail(`node ${node.role} missing channels`);
    const ready = node.channels.filter((channel) => channel.state === "ChannelReady").length;
    console.log(
      `${node.role}: ${node.info.nodeName} peers=${node.info.peersCount} channels=${node.channels.length} ready=${ready}`,
    );
  }
  const root = await (await fetch(`http://127.0.0.1:${port}/`)).json();
  if (root.service !== "rovlo-backend") fail("root endpoint mismatch");
  console.log("PASS: health endpoint reports live Fiber state for all three nodes");
  server.kill();

  // Degraded readiness: with the supplier node unreachable,
  // health answers 503 while the body still names the down node.
  const degradedPort = 18788;
  const degradedServer = spawn("node", ["dist/index.js"], {
    env: { ...process.env, PORT: String(degradedPort), NO_PROXY: "127.0.0.1,localhost", FIBER_SUPPLIER_RPC: "http://127.0.0.1:9/" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let degraded = null;
  let degradedStatus = 0;
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      const response = await fetch(`http://127.0.0.1:${degradedPort}/health`);
      degradedStatus = response.status;
      degraded = await response.json();
      if (degraded && Array.isArray(degraded.nodes)) break;
    } catch {
      // Server still starting; keep waiting.
    }
  }
  degradedServer.kill();
  if (!degraded) fail("degraded health endpoint did not answer");
  if (degradedStatus !== 503) fail(`degraded health should answer 503, got ${degradedStatus}`);
  if (degraded.ok !== false || degraded.degraded !== true) fail(`degraded health flags wrong: ok=${degraded.ok} degraded=${degraded.degraded}`);
  const supplierNode = degraded.nodes.find((node) => node.role === "supplier");
  if (!supplierNode || supplierNode.reachable !== false) fail("degraded health should name the supplier unreachable");
  console.log("PASS: health answers 503 with per-node detail when a node is down");
  process.exit(0);
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
