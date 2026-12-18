// Webhook delivery for Rovlo.
//
// Deliveries are at-least-once: a delivery keeps its identifier and
// its exact body across retries, and only the signature timestamp
// changes per attempt, so a receiver can drop repeats by the
// delivery identifier and check each attempt's signature on its
// own. Retry state lives on the delivery row, so a restart resumes
// from the stored schedule instead of starting over.
//
// A subscription address is checked when it is created and again
// before every delivery attempt, because name resolution can
// change between the two. An address that resolves to a private,
// loopback, link-local, or reserved range is refused, with one
// allowance: loopback receivers are accepted when the deployment
// turns the loopback setting on, for local development and tests.

import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { Config } from "./config.js";
import {
  getWebhookSubscription,
  listDueWebhookDeliveries,
  nowIso,
  updateWebhookDelivery,
  type Db,
  type WebhookDeliveryRow,
} from "./db.js";
import { WEBHOOK_DELIVERY_HEADER, WEBHOOK_EVENT_HEADER, WEBHOOK_SIGNATURE_HEADER } from "rovlo-contract";

const DELIVERY_TIMEOUT_MS = 5000;
const RETRY_CAP_MS = 30 * 60 * 1000;
const MAX_RESPONSE_BYTES = 64 * 1024;

// Resolves a hostname and refuses the connection when any answer
// sits in a refused range. The socket connects to an answer this
// function validated, so name resolution cannot change between
// the check and the connection.
function pinnedLookup(allowLoopback: boolean) {
  return (
    hostname: string,
    options: { all?: boolean },
    callback: (error: Error | null, address: string | Array<{ address: string; family: number }>, family?: number) => void,
  ): void => {
    lookup(hostname, { all: true })
      .then((answers) => {
        if (answers.length === 0) {
          callback(new Error("The webhook address could not be resolved."), "", 0);
          return;
        }
        for (const answer of answers) {
          if (allowLoopback && isLoopbackAddress(answer.address)) continue;
          if (isRefusedAddress(answer.address)) {
            callback(new Error("The webhook address resolves to a network that cannot receive deliveries."), "", 0);
            return;
          }
        }
        if (options.all) {
          callback(null, answers.map((answer) => ({ address: answer.address, family: answer.family })));
        } else {
          callback(null, answers[0].address, answers[0].family);
        }
      })
      .catch((error: unknown) => {
        callback(error instanceof Error ? error : new Error("The webhook address could not be resolved."), "", 0);
      });
  };
}

// Sends one delivery POST and returns the receiver status. The
// response body is read only up to a fixed cap and then dropped,
// so a receiver cannot hold the worker with an endless body.
// Redirects are never followed: a 3xx answer is a failed delivery.
function postDelivery(
  url: URL,
  headers: Record<string, string>,
  body: string,
  allowLoopback: boolean,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
        servername: url.hostname,
        lookup: pinnedLookup(allowLoopback),
        timeout: DELIVERY_TIMEOUT_MS,
      },
      (response) => {
        let received = 0;
        response.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > MAX_RESPONSE_BYTES) response.destroy();
        });
        response.on("end", () => resolve(response.statusCode ?? 0));
        response.on("close", () => resolve(response.statusCode ?? 0));
        response.on("error", () => resolve(response.statusCode ?? 0));
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("The delivery timed out."));
    });
    req.on("error", reject);
    req.end(body);
  });
}

// Signs one delivery body. The signing key is the stored SHA-256
// hex of the subscription secret; the signature is HMAC-SHA256 hex
// over the timestamp, a dot, and the exact body.
export function signWebhook(secretHash: string, timestampSeconds: number, body: string): string {
  return createHmac("sha256", secretHash).update(`${timestampSeconds}.${body}`).digest("hex");
}

function ipv4Parts(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const numbers = parts.map((part) => Number.parseInt(part, 10));
  if (numbers.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return null;
  return numbers;
}

function isLoopbackAddress(address: string): boolean {
  if (address === "::1") return true;
  const v4 = ipv4Parts(address);
  return v4 !== null && v4[0] === 127;
}

// Ranges that must never receive a webhook: this host, private
// networks, link-local addresses, and reserved space.
function isRefusedAddress(address: string): boolean {
  if (address === "::1" || address === "::") return true;
  const mapped = address.toLowerCase().startsWith("::ffff:") ? address.slice("::ffff:".length) : null;
  const v4 = ipv4Parts(mapped ?? address);
  if (v4) {
    const [a, b] = v4;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  const lower = address.toLowerCase();
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (/^fe[89ab]/.test(lower)) return true;
  return false;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || isLoopbackAddress(lower);
}

// Resolves a hostname and refuses it when any answer lands in a
// refused range. Literal addresses are judged directly. Loopback
// answers pass only when the loopback setting is on. Returns a
// plain refusal reason, or null when the address may receive
// deliveries.
export async function webhookAddressRefusal(hostname: string, allowLoopback: boolean): Promise<string | null> {
  const literal = isIP(hostname) !== 0;
  let addresses: string[];
  if (literal) {
    addresses = [hostname];
  } else {
    try {
      const answers = await lookup(hostname, { all: true });
      addresses = answers.map((answer) => answer.address);
    } catch {
      return "The webhook address could not be resolved.";
    }
    if (addresses.length === 0) return "The webhook address could not be resolved.";
  }
  for (const address of addresses) {
    if (allowLoopback && isLoopbackAddress(address)) continue;
    if (isRefusedAddress(address)) {
      return "The webhook address resolves to a network that cannot receive deliveries.";
    }
  }
  return null;
}

export interface WebhookWorkerDeps {
  db: Db;
  config: Config;
}

export class WebhookWorker {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = true;

  constructor(private readonly deps: WebhookWorkerDeps) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const loop = async (): Promise<void> => {
      await this.tick().catch((error) => console.error("Webhook delivery round failed:", error));
      if (this.stopped) return;
      this.timer = setTimeout(loop, this.deps.config.webhookIntervalMs);
    };
    void loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const due = listDueWebhookDeliveries(this.deps.db, nowIso(), this.deps.config.webhookMaxAttempts, 20);
      for (const delivery of due) {
        await this.deliver(delivery);
      }
    } finally {
      this.running = false;
    }
  }

  private async deliver(delivery: WebhookDeliveryRow): Promise<void> {
    const { db, config } = this.deps;
    delivery.attempts += 1;
    const subscription = getWebhookSubscription(db, delivery.subscription_id);
    if (!subscription) {
      delivery.status = "failed";
      delivery.last_error = "The subscription no longer exists.";
      updateWebhookDelivery(db, delivery);
      return;
    }
    if (subscription.disabled_at) {
      // The owner disabled the subscription after this delivery
      // was queued. Close it without sending.
      delivery.status = "failed";
      delivery.last_error = "The subscription was disabled.";
      updateWebhookDelivery(db, delivery);
      return;
    }
    let hostname = "";
    try {
      hostname = new URL(subscription.url).hostname.replace(/^\[|\]$/g, "");
    } catch {
      hostname = "";
    }
    const refusal = hostname
      ? await webhookAddressRefusal(hostname, config.webhookAllowLoopback)
      : "The webhook address is not valid.";
    if (refusal) {
      this.recordFailure(delivery, null, refusal);
      return;
    }
    const body = delivery.payload_json;
    const timestampSeconds = Math.floor(Date.now() / 1000);
    const signature = signWebhook(subscription.secret_hash, timestampSeconds, body);
    let status: number | null = null;
    let failure: string | null = null;
    try {
      status = await postDelivery(
        new URL(subscription.url),
        {
          "Content-Type": "application/json",
          [WEBHOOK_SIGNATURE_HEADER]: `t=${timestampSeconds},v1=${signature}`,
          [WEBHOOK_EVENT_HEADER]: delivery.event,
          [WEBHOOK_DELIVERY_HEADER]: delivery.id,
        },
        body,
        config.webhookAllowLoopback,
      );
      if (status < 200 || status >= 300) {
        failure = `The receiver answered with status ${status}.`;
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : "The delivery could not be sent.";
    }
    if (failure === null) {
      delivery.status = "delivered";
      delivery.delivered_at = nowIso();
      delivery.last_status = status;
      delivery.last_error = null;
      updateWebhookDelivery(db, delivery);
      return;
    }
    this.recordFailure(delivery, status, failure);
  }

  // A failed attempt waits longer each time: the base wait doubled
  // per attempt, up to a 30 minute cap. The attempt that reaches
  // the configured maximum closes the delivery as failed.
  private recordFailure(delivery: WebhookDeliveryRow, status: number | null, error: string): void {
    const { db, config } = this.deps;
    delivery.last_status = status;
    delivery.last_error = error;
    if (delivery.attempts >= config.webhookMaxAttempts) {
      delivery.status = "failed";
    } else {
      const waitMs = Math.min(config.webhookRetryBaseMs * 2 ** (delivery.attempts - 1), RETRY_CAP_MS);
      delivery.next_attempt_at = new Date(Date.now() + waitMs).toISOString();
    }
    updateWebhookDelivery(db, delivery);
  }
}
