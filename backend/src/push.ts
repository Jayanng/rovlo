// Web push notifications for Rovlo.
//
// Devices subscribe through the session endpoints and events
// queue one delivery row per device in the same transaction as
// the ledger write that caused them (see the push outbox in
// db.ts). This module owns everything after the queue: sending
// through the push services with the server VAPID keys, pruning
// subscriptions the push service says are gone, the weekly
// summary, and the liquidity alert. Sending never runs inside
// a ledger transaction: the worker drains the outbox on its
// own interval and a failed push service can only delay a
// notification, never a payment record.
//
// The private VAPID key is read from the configuration and
// handed to the sending library per message. It is never
// returned to a client, stored in the database, or written to
// a log; errors carry a status and a plain reason only.

import { appendFileSync } from "node:fs";
import webpush from "web-push";
import type {
  PushConfig,
  PushKind,
  PushNotificationPayload,
  PushPreferences,
  PushPreferencesUpdate,
  PushSubscriptionRequest,
} from "rovlo-contract";
import type { Config } from "./config.js";
import { webhookAddressRefusal } from "./webhooks.js";
import {
  countPushSubscriptions,
  ensurePushPreferencesRow,
  formatBaseUnits,
  getPushPreferencesRow,
  listPushSubscriptions,
  newId,
  nowIso,
  pushPreferenceEnabled,
  queuePushDeliveries,
  withTransaction,
  type Db,
  type PushDeliveryRow,
  type PushSubscriptionRow,
} from "./db.js";

export type { PushKind, PushNotificationPayload };

// One subscribed device as the sender sees it.
export interface PushDevice {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

// Sends one message to one device and resolves with the push
// service status. A refusal rejects with an error carrying a
// numeric statusCode, the shape the web-push library raises.
// Tests inject a fake sender with this shape; production uses
// the web-push library below.
export type PushSender = (
  device: PushDevice,
  payload: string,
  config: Config,
) => Promise<{ statusCode: number }>;

export interface PushSendResult {
  sent: number;
  failed: number;
  pruned: number;
  skipped: boolean;
}

const SEND_TTL_SECONDS = 24 * 60 * 60;
const TEST_TTL_SECONDS = 5 * 60;
const MAX_DELIVERY_ATTEMPTS = 5;
const RETRY_BASE_MS = 60 * 1000;
const RETRY_CAP_MS = 30 * 60 * 1000;
export const LIQUIDITY_COOLDOWN_MS = 6 * 60 * 60 * 1000;

function base64UrlLength(value: string): number {
  try {
    return Buffer.from(value, "base64url").length;
  } catch {
    return 0;
  }
}

// Push sending is configured only when all three VAPID values
// are present and well formed: the public key is the 65-byte
// uncompressed point a browser subscribes with, the private
// key is 32 bytes, and the subject is a mailto: or https:
// address. Anything less reads as not configured instead of
// failing at send time.
export function pushEnabled(config: Config): boolean {
  if (config.vapidPublicKey.length === 0 || config.vapidPrivateKey.length === 0) return false;
  const publicKey = Buffer.from(config.vapidPublicKey, "base64url");
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) return false;
  if (base64UrlLength(config.vapidPrivateKey) !== 32) return false;
  const subject = config.vapidSubject;
  if (subject.startsWith("mailto:")) return subject.length > "mailto:".length;
  try {
    return new URL(subject).protocol === "https:";
  } catch {
    return false;
  }
}

// The configuration a signed-in merchant reads before
// subscribing. The public key travels only while sending is
// configured, so an app never subscribes a device the server
// cannot reach.
export function pushConfigView(config: Config): PushConfig {
  const enabled = pushEnabled(config);
  return { enabled, publicKey: enabled ? config.vapidPublicKey : null };
}

export function pushPreferencesView(db: Db, merchantId: string): PushPreferences {
  const row = getPushPreferencesRow(db, merchantId);
  return {
    saleSettled: row ? row.sale_settled === 1 : true,
    advance: row ? row.advance === 1 : true,
    liquidityLow: row ? row.liquidity_low === 1 : true,
    invites: row ? row.invites === 1 : true,
    weeklySummary: row ? row.weekly_summary === 1 : false,
    subscribedDevices: countPushSubscriptions(db, merchantId),
  };
}

const PREFERENCE_COLUMNS: Record<keyof PushPreferencesUpdate, string> = {
  saleSettled: "sale_settled",
  advance: "advance",
  liquidityLow: "liquidity_low",
  invites: "invites",
  weeklySummary: "weekly_summary",
};

export function updatePushPreferences(
  db: Db,
  merchantId: string,
  update: PushPreferencesUpdate,
): PushPreferences {
  withTransaction(db, () => {
    ensurePushPreferencesRow(db, merchantId);
    for (const [kind, value] of Object.entries(update)) {
      const column = PREFERENCE_COLUMNS[kind as keyof PushPreferencesUpdate];
      if (!column || typeof value !== "boolean") continue;
      db.prepare(`UPDATE push_preferences SET ${column} = ?, updated_at = ? WHERE merchant_id = ?`).run(
        value ? 1 : 0,
        nowIso(),
        merchantId,
      );
    }
  });
  return pushPreferencesView(db, merchantId);
}

// Subscribes one device, or refreshes the row the endpoint
// already holds. The endpoint names the device, so the same
// device signing in as another merchant moves the subscription
// to that merchant instead of leaving it with the last one.
// Returns true when a new row was created.
export function upsertPushSubscription(
  db: Db,
  merchantId: string,
  request: PushSubscriptionRequest,
): boolean {
  const existing = db
    .prepare("SELECT * FROM push_subscriptions WHERE endpoint = ?")
    .get(request.endpoint) as PushSubscriptionRow | undefined;
  const now = nowIso();
  if (existing) {
    db.prepare(
      "UPDATE push_subscriptions SET merchant_id = ?, p256dh = ?, auth = ?, updated_at = ? WHERE id = ?",
    ).run(merchantId, request.keys.p256dh, request.keys.auth, now, existing.id);
    return false;
  }
  db.prepare(
    `INSERT INTO push_subscriptions (id, merchant_id, endpoint, p256dh, auth, created_at, updated_at,
       last_success_at, last_failure_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
  ).run(newId("dev_"), merchantId, request.endpoint, request.keys.p256dh, request.keys.auth, now, now);
  return true;
}

// Removes the caller's subscription for one endpoint, with any
// deliveries still queued for it. Another merchant's row for
// the same endpoint is never touched. Returns true when a row
// was removed.
export function deletePushSubscription(db: Db, merchantId: string, endpoint: string): boolean {
  return withTransaction(db, () => {
    const existing = db
      .prepare("SELECT * FROM push_subscriptions WHERE endpoint = ? AND merchant_id = ?")
      .get(endpoint, merchantId) as PushSubscriptionRow | undefined;
    if (!existing) return false;
    db.prepare("DELETE FROM push_deliveries WHERE subscription_id = ? AND status = 'pending'").run(existing.id);
    db.prepare("DELETE FROM push_subscriptions WHERE id = ?").run(existing.id);
    return true;
  });
}

function statusCodeOf(error: unknown): number | null {
  const code = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof code === "number" && Number.isInteger(code) ? code : null;
}

// The production sender. The capture path is a local test
// delivery like the mail capture: the message is appended to
// that file as a JSON line and no network call is made, so a
// test can read exactly what a device would receive. A real
// deployment never sets it.
export const defaultPushSender: PushSender = async (device, payload, config) => {
  if (config.pushCapturePath.length > 0) {
    appendFileSync(
      config.pushCapturePath,
      `${JSON.stringify({ endpoint: device.endpoint, payload: JSON.parse(payload) })}\n`,
    );
    return { statusCode: 201 };
  }
  // The endpoint is rechecked before every real send, as
  // webhook addresses are: a name that now resolves to a
  // private network is refused instead of posted to.
  let hostname = "";
  try {
    hostname = new URL(device.endpoint).hostname.replace(/^\[|\]$/g, "");
  } catch {
    hostname = "";
  }
  const refusal = hostname ? await webhookAddressRefusal(hostname, false) : "The push endpoint is not valid.";
  if (refusal) {
    throw Object.assign(new Error(refusal), { statusCode: 400 });
  }
  const kind = (() => {
    try {
      return (JSON.parse(payload) as { kind?: unknown }).kind;
    } catch {
      return undefined;
    }
  })();
  const result = await webpush.sendNotification(
    { endpoint: device.endpoint, keys: device.keys },
    payload,
    {
      vapidDetails: {
        subject: config.vapidSubject,
        publicKey: config.vapidPublicKey,
        privateKey: config.vapidPrivateKey,
      },
      TTL: kind === "test" ? TEST_TTL_SECONDS : SEND_TTL_SECONDS,
      urgency: kind === "liquidityLow" ? "high" : "normal",
    },
  );
  return { statusCode: result.statusCode };
};

function senderAvailable(config: Config, sender: PushSender | undefined): boolean {
  return sender !== undefined || config.pushCapturePath.length > 0 || pushEnabled(config);
}

interface DeviceOutcome {
  sent: boolean;
  pruned: boolean;
  status: number | null;
  error: string | null;
}

// Sends one payload to one device and records the outcome on
// the subscription row. A 404 or 410 from the push service
// means the subscription is gone for good, so the row is
// pruned and never tried again; every other failure keeps the
// row for a later retry.
async function sendToDevice(
  db: Db,
  config: Config,
  subscription: PushSubscriptionRow,
  payload: string,
  sender: PushSender,
): Promise<DeviceOutcome> {
  try {
    const result = await sender(
      { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
      payload,
      config,
    );
    if (result.statusCode >= 200 && result.statusCode < 300) {
      db.prepare("UPDATE push_subscriptions SET last_success_at = ? WHERE id = ?").run(nowIso(), subscription.id);
      return { sent: true, pruned: false, status: result.statusCode, error: null };
    }
    throw Object.assign(new Error(`The push service answered with status ${result.statusCode}.`), {
      statusCode: result.statusCode,
    });
  } catch (error) {
    const status = statusCodeOf(error);
    const gone = status === 404 || status === 410;
    try {
      if (gone) {
        // Queued rows for the device stay in the log; the
        // worker closes them as skipped when it reaches them.
        db.prepare("DELETE FROM push_subscriptions WHERE id = ?").run(subscription.id);
      } else {
        db.prepare("UPDATE push_subscriptions SET last_failure_at = ? WHERE id = ?").run(nowIso(), subscription.id);
      }
    } catch (recordError) {
      console.error("Push subscription outcome could not be recorded:", recordError);
    }
    return {
      sent: false,
      pruned: gone,
      status,
      error: gone
        ? "The push subscription is gone and was removed."
        : status
          ? `The push service answered with status ${status}.`
          : "The push message could not be sent.",
    };
  }
}

function logDelivery(
  db: Db,
  merchantId: string,
  subscriptionId: string | null,
  kind: PushKind,
  payload: PushNotificationPayload,
  status: string,
  lastStatus: number | null,
  lastError: string | null,
): void {
  const now = nowIso();
  try {
    db.prepare(
      `INSERT INTO push_deliveries (id, merchant_id, subscription_id, kind, dedupe_key, payload_json, status,
         attempts, next_attempt_at, last_status, last_error, created_at, sent_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, 1, ?, ?, ?, ?, ?)`,
    ).run(
      newId("push_"),
      merchantId,
      subscriptionId,
      kind,
      JSON.stringify({ ...payload, kind }),
      status,
      now,
      lastStatus,
      lastError,
      now,
      status === "sent" ? now : null,
    );
  } catch (error) {
    console.error("Push delivery log failed:", error);
  }
}

// Sends one notification to every subscribed device of a
// merchant right away, honouring the preference for its kind.
// The test kind always sends: the merchant asked for it. Each
// device outcome lands in the delivery log. An injected sender
// replaces the push services, which is how tests run this
// without a network. A kind the merchant turned off, or a
// server with push not configured and no injected sender,
// sends nothing and reports skipped.
export async function notifyMerchant(
  db: Db,
  config: Config,
  merchantId: string,
  kind: PushKind,
  payload: PushNotificationPayload,
  sender?: PushSender,
): Promise<PushSendResult> {
  const fullPayload: PushNotificationPayload = { ...payload, kind };
  if (!pushPreferenceEnabled(db, merchantId, kind)) {
    logDelivery(db, merchantId, null, kind, fullPayload, "skipped", null, "The merchant turned this kind off.");
    return { sent: 0, failed: 0, pruned: 0, skipped: true };
  }
  if (!senderAvailable(config, sender)) {
    logDelivery(db, merchantId, null, kind, fullPayload, "skipped", null, "Push is not configured on this server.");
    return { sent: 0, failed: 0, pruned: 0, skipped: true };
  }
  const subscriptions = listPushSubscriptions(db, merchantId);
  const send = sender ?? defaultPushSender;
  const text = JSON.stringify(fullPayload);
  let sent = 0;
  let failed = 0;
  let pruned = 0;
  for (const subscription of subscriptions) {
    const outcome = await sendToDevice(db, config, subscription, text, send);
    if (outcome.sent) sent += 1;
    else failed += 1;
    if (outcome.pruned) pruned += 1;
    logDelivery(
      db,
      merchantId,
      subscription.id,
      kind,
      fullPayload,
      outcome.sent ? "sent" : "failed",
      outcome.status,
      outcome.error,
    );
  }
  return { sent, failed, pruned, skipped: false };
}

// Drains due outbox rows, oldest first. A row whose merchant
// turned the kind off after it queued closes as skipped, and a
// row whose device unsubscribed closes the same way. A failed
// send waits longer each attempt and closes as failed at the
// attempt limit; a pruned subscription closes at once.
export async function processPushOutbox(
  db: Db,
  config: Config,
  sender?: PushSender,
  now: Date = new Date(),
  limit = 50,
): Promise<{ sent: number; failed: number; skipped: number; retried: number }> {
  const counts = { sent: 0, failed: 0, skipped: 0, retried: 0 };
  if (!senderAvailable(config, sender)) return counts;
  const send = sender ?? defaultPushSender;
  const due = db
    .prepare(
      "SELECT * FROM push_deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY created_at, rowid LIMIT ?",
    )
    .all(now.toISOString(), limit) as unknown as PushDeliveryRow[];
  for (const delivery of due) {
    const close = (status: string, lastStatus: number | null, lastError: string | null): void => {
      db.prepare(
        `UPDATE push_deliveries SET status = ?, attempts = attempts + 1, last_status = ?, last_error = ?,
           sent_at = ? WHERE id = ?`,
      ).run(status, lastStatus, lastError, status === "sent" ? nowIso() : null, delivery.id);
    };
    if (!pushPreferenceEnabled(db, delivery.merchant_id, delivery.kind as PushKind)) {
      close("skipped", null, "The merchant turned this kind off.");
      counts.skipped += 1;
      continue;
    }
    const subscription = delivery.subscription_id
      ? (db.prepare("SELECT * FROM push_subscriptions WHERE id = ?").get(delivery.subscription_id) as
          | PushSubscriptionRow
          | undefined)
      : undefined;
    if (!subscription || subscription.merchant_id !== delivery.merchant_id) {
      close("skipped", null, "The device is no longer subscribed.");
      counts.skipped += 1;
      continue;
    }
    const outcome = await sendToDevice(db, config, subscription, delivery.payload_json, send);
    if (outcome.sent) {
      close("sent", outcome.status, null);
      counts.sent += 1;
    } else if (outcome.pruned || delivery.attempts + 1 >= MAX_DELIVERY_ATTEMPTS) {
      close("failed", outcome.status, outcome.error);
      counts.failed += 1;
    } else {
      const waitMs = Math.min(RETRY_BASE_MS * 2 ** delivery.attempts, RETRY_CAP_MS);
      db.prepare(
        `UPDATE push_deliveries SET attempts = attempts + 1, next_attempt_at = ?, last_status = ?,
           last_error = ? WHERE id = ?`,
      ).run(new Date(now.getTime() + waitMs).toISOString(), outcome.status, outcome.error, delivery.id);
      counts.retried += 1;
    }
  }
  return counts;
}

// Queues the liquidity alert for one merchant when the live
// route read says low or critical. The same state alerts at
// most once per cooldown; an escalation from low to critical
// alerts at once, because the route got worse. Returns true
// when an alert was queued. The caller is the liquidity read
// itself, so the alert always names a figure just read live.
export function queueLiquidityLow(
  db: Db,
  merchantId: string,
  routeState: string,
  routeOutboundBaseUnits: string | null,
  now: Date = new Date(),
  cooldownMs: number = LIQUIDITY_COOLDOWN_MS,
): boolean {
  if (routeState !== "low" && routeState !== "critical") return false;
  if (!pushPreferenceEnabled(db, merchantId, "liquidityLow")) return false;
  if (countPushSubscriptions(db, merchantId) === 0) return false;
  const prefs = ensurePushPreferencesRow(db, merchantId);
  if (prefs.liquidity_last_notified_at) {
    const last = Date.parse(prefs.liquidity_last_notified_at);
    const escalated = prefs.liquidity_last_state === "low" && routeState === "critical";
    if (Number.isFinite(last) && now.getTime() - last < cooldownMs && !escalated) return false;
  }
  const amount =
    routeOutboundBaseUnits !== null && /^(0|[1-9][0-9]*)$/.test(routeOutboundBaseUnits)
      ? `${formatBaseUnits(routeOutboundBaseUnits, 8)} RVD`
      : null;
  const queued = queuePushDeliveries(
    db,
    merchantId,
    "liquidityLow",
    {
      title: routeState === "critical" ? "Receiving route is critical" : "Receiving route is low",
      body: amount
        ? `The route to the hub has ${amount} outbound. Open Receiving to check the route.`
        : "The route to the hub is running low. Open Receiving to check the route.",
      url: "/#/retailer/receiving",
      tag: "liquidity-low",
    },
    `liquidity:${merchantId}:${routeState}:${Math.floor(now.getTime() / cooldownMs)}`,
  );
  if (queued === 0) return false;
  db.prepare(
    "UPDATE push_preferences SET liquidity_last_notified_at = ?, liquidity_last_state = ?, updated_at = ? WHERE merchant_id = ?",
  ).run(now.toISOString(), routeState, nowIso(), merchantId);
  return true;
}

// The Monday of the current week in Lagos, as a date string,
// or null on any other day. The weekly summary belongs to
// Monday morning where the shops are, not to UTC midnight.
export function lagosMonday(now: Date): string | null {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Lagos",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const read = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  if (read("weekday") !== "Mon") return null;
  return `${read("year")}-${read("month")}-${read("day")}`;
}

function lagosDate(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Lagos",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

interface WeeklyFigures {
  sales: number;
  receivedBaseUnits: bigint;
  outstandingBaseUnits: bigint;
}

// The week's figures from the records alone: paid sales where
// the merchant is the retailer in the last seven days,
// settlements received as the supplier in the last seven days
// from the audit trail, and what the merchant still owes as a
// retailer on obligations that have not settled. Amounts are
// RVD base units; a record in another asset never enters a
// figure labelled RVD.
export function weeklyFigures(db: Db, merchantId: string, now: Date): WeeklyFigures {
  const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const isRvd = (assetJson: string): boolean => {
    try {
      return (JSON.parse(assetJson) as { code?: unknown }).code === "RVD";
    } catch {
      return false;
    }
  };
  const sales = db
    .prepare(
      `SELECT s.asset_json AS asset_json FROM sales s JOIN relationships r ON r.id = s.relationship_id
       WHERE r.retailer_id = ? AND s.status = 'Paid' AND s.paid_at IS NOT NULL AND s.paid_at >= ?`,
    )
    .all(merchantId, since) as unknown as Array<{ asset_json: string }>;
  const settled = db
    .prepare(
      `SELECT o.amount_base_units AS amount, o.asset_json AS asset_json
       FROM audit_events a
       JOIN relationships r ON r.id = a.relationship_id
       JOIN obligations o ON o.id = json_extract(a.data_json, '$.obligationId')
       WHERE a.type = 'obligation.settled' AND r.supplier_id = ? AND a.created_at >= ?`,
    )
    .all(merchantId, since) as unknown as Array<{ amount: string; asset_json: string }>;
  const outstanding = db
    .prepare(
      `SELECT o.amount_base_units AS amount, o.asset_json AS asset_json
       FROM obligations o JOIN relationships r ON r.id = o.relationship_id
       WHERE r.retailer_id = ? AND o.state IN ('Due', 'Pending', 'Disputed')`,
    )
    .all(merchantId) as unknown as Array<{ amount: string; asset_json: string }>;
  const sum = (rows: Array<{ amount: string; asset_json: string }>): bigint =>
    rows
      .filter((row) => isRvd(row.asset_json) && /^(0|[1-9][0-9]*)$/.test(row.amount))
      .reduce((total, row) => total + BigInt(row.amount), 0n);
  return {
    sales: sales.filter((row) => isRvd(row.asset_json)).length,
    receivedBaseUnits: sum(settled),
    outstandingBaseUnits: sum(outstanding),
  };
}

// Queues the weekly summary for every merchant with a
// subscribed device who left the kind on, once per Lagos
// Monday. The last-sent stamp is written when the summary
// queues, so a restart later that Monday never sends it
// twice. Returns how many merchants were queued.
export function queueWeeklySummaries(db: Db, now: Date = new Date()): number {
  const monday = lagosMonday(now);
  if (!monday) return 0;
  const merchants = db
    .prepare("SELECT DISTINCT merchant_id FROM push_subscriptions ORDER BY merchant_id")
    .all() as unknown as Array<{ merchant_id: string }>;
  let queuedMerchants = 0;
  for (const { merchant_id: merchantId } of merchants) {
    if (!pushPreferenceEnabled(db, merchantId, "weeklySummary")) continue;
    const prefs = ensurePushPreferencesRow(db, merchantId);
    if (prefs.weekly_last_sent_at && lagosDate(prefs.weekly_last_sent_at) >= monday) continue;
    const figures = weeklyFigures(db, merchantId, now);
    const saleWord = figures.sales === 1 ? "sale" : "sales";
    const queued = queuePushDeliveries(
      db,
      merchantId,
      "weeklySummary",
      {
        title: "Your week on Rovlo",
        body:
          `Last week: ${figures.sales} ${saleWord}, ` +
          `${formatBaseUnits(figures.receivedBaseUnits.toString(), 8)} RVD received from settlements, ` +
          `${formatBaseUnits(figures.outstandingBaseUnits.toString(), 8)} RVD still outstanding.`,
        url: "/#/retailer",
        tag: `weekly-${monday}`,
      },
      `weekly:${merchantId}:${monday}`,
    );
    if (queued === 0) continue;
    db.prepare(
      "UPDATE push_preferences SET weekly_last_sent_at = ?, updated_at = ? WHERE merchant_id = ?",
    ).run(now.toISOString(), nowIso(), merchantId);
    queuedMerchants += 1;
  }
  return queuedMerchants;
}

export interface PushWorkerDeps {
  db: Db;
  config: Config;
  sender?: PushSender;
}

// The sender worker. Each tick queues the weekly summary when
// Monday has come and drains the outbox. It runs beside the
// ledger, never inside it: a tick that fails is logged and
// the next tick tries again from the stored rows.
export class PushWorker {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = true;

  constructor(private readonly deps: PushWorkerDeps) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const loop = async (): Promise<void> => {
      await this.tick().catch((error) => console.error("Push delivery round failed:", error));
      if (this.stopped) return;
      this.timer = setTimeout(loop, this.deps.config.pushIntervalMs);
      this.timer.unref?.();
    };
    void loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  async tick(now: Date = new Date()): Promise<void> {
    if (this.running) return;
    if (!senderAvailable(this.deps.config, this.deps.sender)) return;
    this.running = true;
    try {
      queueWeeklySummaries(this.deps.db, now);
      await processPushOutbox(this.deps.db, this.deps.config, this.deps.sender, now);
    } finally {
      this.running = false;
    }
  }
}
