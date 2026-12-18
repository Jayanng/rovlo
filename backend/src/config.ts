export interface NodeEndpoint {
  role: string;
  rpcUrl: string;
}

export interface Config {
  port: number;
  nodes: NodeEndpoint[];
  dbPath: string;
  invoiceExpirySeconds: number;
  reconcileIntervalMs: number;
  settlementMaxAttempts: number;
  // Empty means the settlement fee cap scales with the amount:
  // 0.5 percent of the amount, at least 0.01 RVD. The route
  // fee runs near 0.1 percent, so a flat cap starved every
  // obligation over 10 RVD. A set value is an absolute ceiling
  // in base units and can only lower the scaled cap.
  settlementMaxFeeBaseUnits: string;
  // The part limit on supplier settlement payments. A large
  // settlement may travel in up to this many parts across
  // routes; the node decides the actual split. The invoice
  // side allows multi-part payment only on native supplier
  // settlement invoices, never on shop receiving.
  settlementMaxParts: number;
  // The largest keysend payout. Keysend travels a single
  // route with no recipient confirmation, so it stays small:
  // large payouts stay on a supplier invoice.
  keysendMaxBaseUnits: string;
  // The largest hold invoice advance, and the default short
  // confirmation window in hours.
  holdMaxBaseUnits: string;
  holdDefaultWindowHours: number;
  settlementEnabled: boolean;
  rateLimitPerMinute: number;
  apiKeyRateLimitPerMinute: number;
  webhookIntervalMs: number;
  webhookRetryBaseMs: number;
  webhookMaxAttempts: number;
  webhookAllowLoopback: boolean;
  // App-held receiving channels through the hosted LSP node. The
  // operator token stays on the server and is never returned to a
  // client. The node configuration path points at the LSP node's
  // own config file, which is where the network values served to
  // apps are generated from.
  lspRpcUrl: string;
  lspWsUrl: string;
  lspOperatorToken: string;
  lspNodeConfigPath: string;
  ckbRpcUrl: string;
  // Chain-level values the LSP node does not report over RPC. The
  // defaults are the CKB chain parameters: a 4-hour epoch target
  // and the commitment lock deployment's minimum shutdown fee. A
  // deployment on a chain with different parameters overrides them
  // here instead of editing code.
  lspEpochDurationMs: number;
  lspMinimumShutdownFeeBaseUnits: string;
  // The chain explorer base served on the public configuration
  // read, where the app opens transaction and address links.
  // Https origins only; loadConfig refuses anything else.
  explorerBaseUrl: string;
  network: string;
  // Exact browser origins allowed to read API responses from
  // another origin, for a hosted app served apart from this
  // service. Empty keeps the service same-origin only: no
  // cross-origin headers are sent. Entries are full origins,
  // never a wildcard, so a hosted deployment names its own
  // origin and nothing else gains read access.
  corsOrigins: string[];
  // Email sign-in codes are sent through the Brevo transactional
  // API. The key stays on the server and is never returned to a
  // client. With no key configured, code requests answer 503 and
  // password sign-in carries on exactly as before. The capture
  // path is a local test delivery: when set, outgoing mail is
  // written to that file as JSON lines instead of leaving the
  // machine, so tests can read the code a user would receive.
  brevoApiKey: string;
  mailFrom: string;
  mailCapturePath: string;
  // A local mail helper command (program plus arguments) that
  // receives one JSON message on stdin and sends it through the
  // provider with a credential this process never sees. When it
  // is set it takes the place of the API key: the deployment
  // keeps the provider credential in its own secret store and
  // this service only asks for the send.
  mailHelperCommand: string;
  // Web push sending uses VAPID keys. The public key is served
  // to signed-in merchants so a browser can subscribe; the
  // private key stays on the server and is never returned to a
  // client or written to a log. The subject names the sender to
  // the push service as a mailto: or https: address. Push reads
  // as not configured until all three are present and well
  // formed, and the rest of the service runs exactly as before.
  // The capture path is a local test delivery like the mail
  // capture: when set, push messages are written to that file
  // as JSON lines instead of leaving the machine.
  vapidPublicKey: string;
  vapidPrivateKey: string;
  vapidSubject: string;
  pushIntervalMs: number;
  pushCapturePath: string;
  // Trial claims send trial RVD and testnet CKB from the issuer
  // wallet. The issuer key stays on the server and is never
  // returned to a client or written to a log. With no key
  // configured, claim requests answer 503 and the rest of the
  // service runs exactly as before. The capture path is a local
  // test delivery like the mail capture: when set, claim sends
  // are written to that file as JSON lines instead of leaving
  // the machine, so tests can read the send a claim made. The
  // claim rate limit counts claim calls per caller address in
  // one minute, beside the per-wallet 24-hour rule.
  trialFaucetKey: string;
  trialCapturePath: string;
  trialClaimRateLimitPerMinute: number;
  // Customer pay link calls count against their own bucket per
  // caller address and link, beside the general limit, because
  // a link page polls its state while a payment confirms. The
  // signed customer claim counts per caller address like the
  // landing claim, since it sends the same issuer funds.
  payLinkRateLimitPerMinute: number;
  customerClaimRateLimitPerMinute: number;
  // Customer wallet proof calls count per caller address in
  // one minute, tighter than the general limit, because each
  // proof opens a signed customer session.
  customerProofRateLimitPerMinute: number;
  // Rovlo covers the customer routing fee back to the customer
  // channel from the hub node. This caps the hub routing fee
  // for that cover payment itself. The customer fee being
  // covered is capped separately at 1 RVD by the contract.
  feeCoverMaxFeeBaseUnits: string;
}

function env(name: string, fallback: string): string {
  const value = process.env[name];
  return value && value.trim().length > 0 ? value.trim() : fallback;
}

function envInt(name: string, fallback: number): number {
  const value = Number.parseInt(env(name, String(fallback)), 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function explorerBase(): string {
  const value = env("ROVLO_EXPLORER_BASE_URL", "https://pudge.explorer.nervos.org");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("ROVLO_EXPLORER_BASE_URL must be a valid https origin.");
  }
  if (
    url.protocol !== "https:" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hostname.length === 0 ||
    !url.hostname.includes(".") ||
    url.pathname !== "/" ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    value !== url.origin
  ) {
    throw new Error("ROVLO_EXPLORER_BASE_URL must be an https origin with no path or trailing slash.");
  }
  return value;
}

function corsOrigins(): string[] {
  const raw = env("ROVLO_CORS_ORIGINS", "");
  if (raw.length === 0) return [];
  const origins = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  for (const origin of origins) {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new Error("ROVLO_CORS_ORIGINS entries must be exact origins, for example https://app.example.com.");
    }
    const loopback =
      url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.hostname.length === 0 ||
      url.pathname !== "/" ||
      url.search.length > 0 ||
      url.hash.length > 0 ||
      origin !== url.origin
    ) {
      throw new Error(
        "ROVLO_CORS_ORIGINS entries must be https origins with no path or trailing slash; http is accepted for loopback only.",
      );
    }
  }
  return [...new Set(origins)];
}

function settlementMaxFee(): string {
  const raw = env("ROVLO_SETTLEMENT_MAX_FEE", "").trim();
  if (raw !== "" && !/^\d+$/.test(raw)) {
    throw new Error(
      "ROVLO_SETTLEMENT_MAX_FEE must be a whole number of base units, or unset for the scaled cap.",
    );
  }
  return raw;
}

export function loadConfig(): Config {
  const port = Number.parseInt(env("PORT", "8787"), 10);
  return {
    port: Number.isFinite(port) && port > 0 ? port : 8787,
    dbPath: env("ROVLO_DB_PATH", "./data/rovlo.db"),
    invoiceExpirySeconds: envInt("ROVLO_INVOICE_EXPIRY_SECONDS", 3600),
    reconcileIntervalMs: envInt("ROVLO_RECONCILE_INTERVAL_MS", 500),
    settlementMaxAttempts: envInt("ROVLO_SETTLEMENT_MAX_ATTEMPTS", 5),
    settlementMaxFeeBaseUnits: settlementMaxFee(),
    settlementMaxParts: Math.min(24, Math.max(2, envInt("ROVLO_SETTLEMENT_MAX_PARTS", 12))),
    settlementEnabled: env("ROVLO_SETTLEMENT_ENABLED", "1") !== "0",
    keysendMaxBaseUnits: env("ROVLO_KEYSEND_MAX_BASE_UNITS", "1000000000"),
    holdMaxBaseUnits: env("ROVLO_HOLD_MAX_BASE_UNITS", "100000000000"),
    holdDefaultWindowHours: Math.min(24, Math.max(1, envInt("ROVLO_HOLD_WINDOW_HOURS", 6))),
    rateLimitPerMinute: envInt("ROVLO_RATE_LIMIT_PER_MINUTE", 300),
    apiKeyRateLimitPerMinute: envInt("ROVLO_API_KEY_RATE_LIMIT_PER_MINUTE", 120),
    webhookIntervalMs: envInt("ROVLO_WEBHOOK_INTERVAL_MS", 1000),
    webhookRetryBaseMs: envInt("ROVLO_WEBHOOK_RETRY_BASE_MS", 30000),
    webhookMaxAttempts: envInt("ROVLO_WEBHOOK_MAX_ATTEMPTS", 5),
    // Loopback webhook receivers are a local development and test
    // allowance. Any other deployment leaves this off, and webhook
    // addresses must then resolve to public addresses.
    webhookAllowLoopback: env("ROVLO_WEBHOOK_ALLOW_LOOPBACK", "0") === "1",
    lspRpcUrl: env("ROVLO_LSP_RPC_URL", "http://127.0.0.1:8257"),
    lspWsUrl: env("ROVLO_LSP_WS_URL", "ws://127.0.0.1:8259"),
    lspOperatorToken: env("ROVLO_LSP_OPERATOR_TOKEN", ""),
    lspNodeConfigPath: env("ROVLO_LSP_NODE_CONFIG", ""),
    ckbRpcUrl: env("ROVLO_CKB_RPC_URL", "https://testnet.ckb.dev/rpc"),
    lspEpochDurationMs: envInt("ROVLO_LSP_EPOCH_DURATION_MS", 14_400_000),
    lspMinimumShutdownFeeBaseUnits: env("ROVLO_LSP_MIN_SHUTDOWN_FEE_BASE_UNITS", "100000000"),
    explorerBaseUrl: explorerBase(),
    network: env("ROVLO_NETWORK", "testnet"),
    corsOrigins: corsOrigins(),
    brevoApiKey: env("ROVLO_BREVO_API_KEY", ""),
    mailFrom: env("ROVLO_MAIL_FROM", ""),
    mailCapturePath: env("ROVLO_MAIL_CAPTURE_PATH", ""),
    mailHelperCommand: env("ROVLO_MAIL_HELPER", ""),
    vapidPublicKey: env("ROVLO_VAPID_PUBLIC_KEY", ""),
    vapidPrivateKey: env("ROVLO_VAPID_PRIVATE_KEY", ""),
    vapidSubject: env("ROVLO_VAPID_SUBJECT", ""),
    pushIntervalMs: envInt("ROVLO_PUSH_INTERVAL_MS", 5000),
    pushCapturePath: env("ROVLO_PUSH_CAPTURE_PATH", ""),
    trialFaucetKey: env("ROVLO_TRIAL_FAUCET_KEY", ""),
    trialCapturePath: env("ROVLO_TRIAL_CAPTURE_PATH", ""),
    trialClaimRateLimitPerMinute: envInt("ROVLO_TRIAL_CLAIM_RATE_LIMIT_PER_MINUTE", 10),
    payLinkRateLimitPerMinute: envInt("ROVLO_PAY_LINK_RATE_LIMIT_PER_MINUTE", 120),
    customerClaimRateLimitPerMinute: envInt("ROVLO_CUSTOMER_CLAIM_RATE_LIMIT_PER_MINUTE", 10),
    customerProofRateLimitPerMinute: envInt("ROVLO_CUSTOMER_PROOF_RATE_LIMIT_PER_MINUTE", 30),
    feeCoverMaxFeeBaseUnits: env("ROVLO_FEE_COVER_MAX_FEE", "100000000"),
    nodes: [
      { role: "merchant", rpcUrl: env("FIBER_MERCHANT_RPC", "http://127.0.0.1:8227/") },
      { role: "supplier", rpcUrl: env("FIBER_SUPPLIER_RPC", "http://127.0.0.1:8237/") },
      { role: "hub", rpcUrl: env("FIBER_HUB_RPC", "http://127.0.0.1:8247/") },
    ],
  };
}
