import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { getApiSettings } from "../adminSettings/api.js";
import { EVENTS, EVENT_TYPES, invalidateWebhooks, onEmitted } from "./events.js";

/** The permission each event needs, as SQL: the key is checked again at send time (an admin may have cut it). */
const scopeOf = (alias: string) =>
  Prisma.sql`CASE ${Prisma.raw(`${alias}."type"`)} ${Prisma.join(EVENT_TYPES.map((t) => Prisma.sql`WHEN ${t} THEN ${EVENTS[t].scope}`), " ")} END`;
const scopeOfType = scopeOf("d2");
import { openSecret, postWebhook } from "./send.js";

/** Wait before try n+1 after try n failed: 1 min, 5 min, 30 min, 2 h, then every 6 h. */
const BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000];
export const backoffMs = (attempts: number) => BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length) - 1] ?? BACKOFF_MS[0]!;
/** A delivery stuck in SENDING this long (server restarted mid-send) is tried again. */
const STALE_MS = 2 * 60_000;
const BATCH = 20;
const IDLE_MS = 5_000;
/** Finished deliveries are kept this long for the deliveries log. */
const KEEP_DAYS = 30;

interface Claimed {
  id: string;
  endpoint_id: string;
  event_id: string;
  type: string;
  payload: unknown;
  attempts: number;
  url: string;
  secret_enc: string;
}

/**
 * Posts queued webhook deliveries (src/webhooks/events.ts). Several servers can run this: each claims its own
 * rows (SKIP LOCKED). At least once, not in order: receivers skip repeats by X-UIC-Event-Id.
 */
export class WebhookSender {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private again = false;
  private lastCleanup = 0;
  private off: (() => void) | null = null;

  constructor(
    private readonly db: Db,
    private readonly opts: { sessionSecret: string; allowPrivate: boolean; log?: (msg: string, err?: unknown) => void },
  ) {}

  start() {
    this.stopped = false;
    this.off = onEmitted(() => this.nudge());
    this.schedule(1_000);
    return { stop: () => this.stop() };
  }

  async stop() {
    this.stopped = true;
    this.off?.();
    if (this.timer) clearTimeout(this.timer);
    while (this.running) await new Promise((r) => setTimeout(r, 50));
  }

  /** Something was queued: send soon instead of at the next idle tick. */
  nudge() {
    if (this.stopped) return;
    if (this.running) this.again = true;
    else this.schedule(100);
  }

  private schedule(ms: number) {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.loop(), ms);
    this.timer.unref?.();
  }

  private async loop() {
    let more = false;
    try {
      more = (await this.tick()) >= BATCH;
    } catch (err) {
      this.opts.log?.("webhook sender failed", err);
    }
    const soon = more || this.again;
    this.again = false;
    this.schedule(soon ? 100 : IDLE_MS);
  }

  /** One pass: claim due deliveries and send them. Returns how many were tried. Tests call it directly. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const settings = await getApiSettings(this.db);
      if (!settings.enabled || !settings.webhooksEnabled) return 0;
      await this.cleanup();
      await this.db.$executeRaw`
        UPDATE "webhook_deliveries" SET "status" = 'PENDING', "locked_at" = NULL
        WHERE "status" = 'SENDING' AND "locked_at" < ${new Date(Date.now() - STALE_MS)}`;
      // The app's key was revoked or lost the permission an update needs: it will never be sent (and sending it
      // later, if the permission came back, would be out of date).
      await this.db.$executeRaw`
        UPDATE "webhook_deliveries" d SET "status" = 'FAILED', "locked_at" = NULL,
          "last_error" = CASE WHEN k."revoked_at" IS NOT NULL THEN 'The app''s key was revoked'
            WHEN k."expires_at" IS NOT NULL AND k."expires_at" <= now() THEN 'The app''s key expired' ELSE 'The app no longer has the permission for this update' END
        FROM "webhook_endpoints" e JOIN "api_keys" k ON k."id" = e."api_key_id"
        WHERE e."id" = d."endpoint_id" AND d."status" = 'PENDING'
          AND (k."revoked_at" IS NOT NULL OR (k."expires_at" IS NOT NULL AND k."expires_at" <= now())
            OR (d."type" <> 'ping' AND NOT ((${scopeOf("d")}) = ANY(k."scopes"))))`;
      // A server that died on the last try leaves a row with no tries left: it has failed.
      await this.db.$executeRaw`
        UPDATE "webhook_deliveries" SET "status" = 'FAILED', "last_error" = coalesce("last_error", 'Out of tries')
        WHERE "status" = 'PENDING' AND "attempts" >= ${settings.webhookMaxAttempts}`;
      const rows = await this.db.$queryRaw<Claimed[]>`
        UPDATE "webhook_deliveries" d SET "status" = 'SENDING', "locked_at" = now(), "attempts" = d."attempts" + 1
        FROM "webhook_endpoints" e
        WHERE e."id" = d."endpoint_id" AND d."id" IN (
          SELECT d2."id" FROM "webhook_deliveries" d2
          JOIN "webhook_endpoints" e2 ON e2."id" = d2."endpoint_id"
          JOIN "api_keys" k ON k."id" = e2."api_key_id"
          WHERE d2."status" = 'PENDING' AND d2."next_attempt_at" <= now()
            AND e2."enabled" AND e2."paused_at" IS NULL AND k."revoked_at" IS NULL
            AND (k."expires_at" IS NULL OR k."expires_at" > now())
            AND d2."attempts" < ${settings.webhookMaxAttempts}
            AND (d2."type" = 'ping' OR (${scopeOfType}) = ANY(k."scopes"))
          ORDER BY d2."next_attempt_at"
          LIMIT ${BATCH}
          FOR UPDATE OF d2 SKIP LOCKED
        )
        RETURNING d."id", d."endpoint_id", d."event_id", d."type", d."payload", d."attempts", e."url", e."secret_enc"`;
      await Promise.all(rows.map((r) => this.send(r, settings)));
      return rows.length;
    } finally {
      this.running = false;
    }
  }

  private async send(r: Claimed, s: { webhookMaxAttempts: number; webhookTimeoutSec: number; webhookPauseAfterFailures: number }) {
    let secret: string;
    try {
      secret = openSecret(this.opts.sessionSecret, r.secret_enc);
    } catch {
      // The server's SESSION_SECRET changed: the app needs a new signing secret.
      await this.finish(r, s, { ok: false, status: null, error: "Signing secret can't be read; make a new one", durationMs: 0 });
      return;
    }
    const result = await postWebhook({
      url: r.url,
      body: JSON.stringify(r.payload),
      secret,
      eventId: r.event_id,
      eventType: r.type,
      deliveryId: r.id,
      timeoutMs: s.webhookTimeoutSec * 1000,
      allowPrivate: this.opts.allowPrivate,
    });
    await this.finish(r, s, result);
  }

  private async finish(
    r: Claimed,
    s: { webhookMaxAttempts: number; webhookPauseAfterFailures: number },
    result: { ok: boolean; status: number | null; error: string | null; durationMs: number },
  ) {
    const now = new Date();
    if (result.ok) {
      await this.db.webhookDelivery.update({
        where: { id: r.id },
        data: { status: "DELIVERED", deliveredAt: now, lockedAt: null, lastStatus: result.status, lastError: null, durationMs: result.durationMs },
      });
      await this.db.webhookEndpoint.updateMany({ where: { id: r.endpoint_id }, data: { consecutiveFailures: 0, lastSuccessAt: now } });
      return;
    }
    const last = r.attempts >= s.webhookMaxAttempts;
    await this.db.webhookDelivery.update({
      where: { id: r.id },
      data: {
        status: last ? "FAILED" : "PENDING",
        nextAttemptAt: last ? now : new Date(now.getTime() + backoffMs(r.attempts)),
        lockedAt: null,
        lastStatus: result.status,
        lastError: result.error,
        durationMs: result.durationMs,
      },
    });
    const ep = await this.db.webhookEndpoint.update({
      where: { id: r.endpoint_id },
      data: { consecutiveFailures: { increment: 1 }, lastFailureAt: now },
      select: { consecutiveFailures: true, pausedAt: true, url: true, apiKeyId: true },
    });
    if (!ep.pausedAt && ep.consecutiveFailures >= s.webhookPauseAfterFailures) {
      const { count } = await this.db.webhookEndpoint.updateMany({ where: { id: r.endpoint_id, pausedAt: null }, data: { pausedAt: now } });
      if (count) {
        invalidateWebhooks(this.db);
        await this.db.auditLog
          .create({
            data: {
              userId: null,
              action: "API_KEY_CHANGE",
              detail: { webhookPaused: { id: r.endpoint_id, url: ep.url, apiKeyId: ep.apiKeyId, failuresInARow: ep.consecutiveFailures, lastError: result.error } },
            },
          })
          .catch(() => undefined);
        this.opts.log?.(`webhook ${r.endpoint_id} paused after ${ep.consecutiveFailures} failures in a row`);
      }
    }
  }

  private async cleanup() {
    if (Date.now() - this.lastCleanup < 3_600_000) return;
    this.lastCleanup = Date.now();
    // Updates still waiting after KEEP_DAYS (a webhook left off or paused) are too old to be useful.
    await this.db.webhookDelivery.updateMany({
      where: { status: "PENDING", createdAt: { lt: new Date(Date.now() - KEEP_DAYS * 86_400_000) } },
      data: { status: "FAILED", lastError: `Not sent within ${KEEP_DAYS} days` },
    });
    await this.db.webhookDelivery.deleteMany({
      where: { status: { in: ["DELIVERED", "FAILED"] }, createdAt: { lt: new Date(Date.now() - KEEP_DAYS * 86_400_000) } },
    });
  }
}
