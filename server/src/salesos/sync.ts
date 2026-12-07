import { randomBytes } from "node:crypto";
import type { Deps } from "../context.js";
import { Prisma, type LeadSource } from "../generated/prisma/client.js";
import { toE164 } from "../phone.js";
import { assignLead, leadTokenHash } from "../leads/assign.js";
import { getSalesOsSettings, type SalesOsSettings } from "../adminSettings/salesOs.js";
import { SalesOsClient, SalesOsError, type SalesOsAssignment, type SalesOsLeadDetail } from "./client.js";

/** The dialer lead source that Sales OS leads are filed under (Settings > Lead sources lists it). */
export const SALES_OS_SOURCE = "Sales OS";
/** The key allows 300 calls a minute (one /mine per active user + these); webhook pushes don't count. */
const LEADS_PER_PASS = 25;
const PUSHES_PER_PASS = 25;
/** Calls older than this are not sent (the first run after switching on doesn't replay months of calls). */
const PUSH_WINDOW_MS = 3 * 24 * 3600_000;
const PUSH_MAX_ATTEMPTS = 6;
/** A lead without a usable phone is looked at again after this long (Sales OS may have added one). */
const NO_PHONE_RETRY_MS = 24 * 3600_000;
const DAY_MS = 24 * 3600_000;

export interface RepMatch {
  key: string;
  name: string;
  email: string | null;
  userId: string | null;
  userName: string | null;
}

export interface SalesOsStatus {
  running: boolean;
  lastRunAt: Date | null;
  lastOkAt: Date | null;
  lastError: string | null;
  reps: RepMatch[];
  lastRun: { openLeads: number; imported: number; skipped: number; noPhone: number; failed: number; pushed: number; notMatched: number; pushErrors: number } | null;
}

/** Plain-text research for the contact's note (the caller card shows the newest note). */
export function researchNote(a: Pick<SalesOsAssignment, "tier" | "tierReason">, d: SalesOsLeadDetail): string {
  const r = d.research?.lastDone?.data ?? null;
  const lines: string[] = [`Sales OS · Tier ${a.tier}`];
  const company = r?.company?.summary?.trim();
  if (company) lines.push(`Company: ${company}${r?.company?.industry ? ` (${r.company.industry})` : ""}`);
  else if (d.lead.industry) lines.push(`Industry: ${d.lead.industry}`);
  const title = r?.poc?.confirmedTitle ?? d.lead.title;
  const dm = r?.poc?.decisionMaker;
  if (title || (dm && dm !== "unknown")) {
    lines.push(`Contact: ${[title, dm === "yes" ? "decision maker" : dm === "likely" ? "likely decision maker" : dm === "no" ? "not the decision maker" : null].filter(Boolean).join(" · ")}`);
  }
  if (a.tierReason) lines.push(`Why: ${a.tierReason}`);
  const opener = r?.outreach?.openingLine?.trim();
  if (opener) lines.push(`Say: ${opener}`);
  (r?.outreach?.talkingPoints ?? []).slice(0, 3).forEach((p, i) => lines.push(`${i + 1}. ${p}`));
  const q = (r?.outreach?.discoveryQuestions ?? []).slice(0, 2);
  if (q.length) lines.push(`Ask: ${q.join(" / ")}`);
  const fin = r?.financeTeam?.note?.trim();
  if (fin) lines.push(`Finance team: ${fin}`);
  if (d.lead.email) lines.push(`Email: ${d.lead.email}`);
  return lines.join("\n").slice(0, 2000);
}

/**
 * Each active dialer user is asked for as themselves (GET /api/allocation/mine with x-act-as). Users Sales OS doesn't
 * know as a rep (rep null) or refuses (403) are skipped; anything else (bad key, rate limit, outage) stops the pass.
 */
export async function repsAndOpenLeads(deps: Deps, client: SalesOsClient): Promise<{ reps: RepMatch[]; open: SalesOsAssignment[] }> {
  const users = await deps.db.user.findMany({ where: { active: true }, select: { id: true, email: true, name: true }, orderBy: { email: "asc" } });
  const reps: RepMatch[] = [];
  const open: SalesOsAssignment[] = [];
  for (const u of users) {
    const m = await client.mine(u.email);
    if (!m?.rep) continue;
    reps.push({ key: m.rep, name: u.name ?? u.email, email: u.email, userId: u.id, userName: u.name });
    for (const a of m.open ?? []) open.push({ ...a, rep: a.rep ?? m.rep });
  }
  return { reps, open };
}

/** The "Sales OS" lead source, created (inactive: it never takes webhook posts) on first use. */
export async function salesOsSource(deps: Deps): Promise<LeadSource> {
  const found = await deps.db.leadSource.findUnique({ where: { name: SALES_OS_SOURCE } });
  if (found) return found;
  const token = `uicl_${randomBytes(24).toString("base64url")}`;
  try {
    return await deps.db.leadSource.create({
      data: { name: SALES_OS_SOURCE, tokenHash: leadTokenHash(token), tokenHint: token.slice(-4), active: false },
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      return deps.db.leadSource.findUniqueOrThrow({ where: { name: SALES_OS_SOURCE } });
    }
    throw e;
  }
}

/** Open Sales OS leads of matched reps become dialer contacts + a "New lead" task + the research note. */
async function importLeads(deps: Deps, client: SalesOsClient, open: SalesOsAssignment[], reps: RepMatch[], now: Date) {
  const out = { imported: 0, skipped: 0, noPhone: 0, failed: 0 };
  const repUser = new Map(reps.filter((r) => r.userId).map((r) => [r.key, r.userId!]));
  const repEmail = new Map(reps.filter((r) => r.email).map((r) => [r.key, r.email!]));
  const mine = open.filter((a) => a.rep && repUser.has(a.rep));
  if (mine.length === 0) return out;
  const source = await salesOsSource(deps);
  const prior = await deps.db.leadEvent.findMany({
    where: { sourceId: source.id, externalId: { in: mine.map((a) => a.leadId) } },
    select: { id: true, externalId: true, status: true, createdAt: true },
  });
  const seen = new Map(prior.map((p) => [p.externalId!, p]));
  let fetched = 0;
  for (const a of mine) {
    const p = seen.get(a.leadId);
    if (p && !(p.status === "INVALID" && now.getTime() - p.createdAt.getTime() > NO_PHONE_RETRY_MS)) {
      out.skipped++;
      continue;
    }
    if (fetched >= LEADS_PER_PASS) break;
    fetched++;
    let d: SalesOsLeadDetail;
    try {
      d = await client.lead(a.leadId, repEmail.get(a.rep!)!);
    } catch (e) {
      // Key or rate-limit trouble stops the pass; one bad lead (404, 5xx) is skipped and tried again next pass.
      if (!(e instanceof SalesOsError) || e.status === 401 || e.status === 403 || e.status === 429) throw e;
      out.failed++;
      continue;
    }
    const region = deps.config.DEFAULT_PHONE_REGION;
    const phoneE164 = (d.lead.phone && toE164(d.lead.phone, region)) || (d.lead.mobile && toE164(d.lead.mobile, region)) || null;
    const payload = { salesOs: { leadId: a.leadId, tier: a.tier, rep: a.rep } };
    if (p) await deps.db.leadEvent.deleteMany({ where: { id: p.id, status: "INVALID" } });
    if (!phoneE164) {
      out.noPhone++;
      await deps.db.leadEvent
        .create({ data: { sourceId: source.id, externalId: a.leadId, status: "INVALID", payload } })
        .catch((e: unknown) => {
          if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
        });
      continue;
    }
    const name = [d.lead.firstName, d.lead.lastName].filter((x) => x?.trim()).join(" ") || a.leadName || null;
    try {
      await assignLead(
        deps,
        source,
        { phoneE164, name, company: d.lead.company || a.company || null, note: researchNote(a, d), externalId: a.leadId },
        payload,
        repUser.get(a.rep!)!,
      );
      out.imported++;
    } catch (e) {
      // Another pass (or server) filed it at the same moment.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") out.skipped++;
      else throw e;
    }
  }
  return out;
}

/** Recent dialer calls to Sales OS leads are sent to its dialer webhook (once each; errors retried with backoff). */
async function pushCalls(deps: Deps, client: SalesOsClient, reps: RepMatch[], now: Date) {
  const out = { pushed: 0, notMatched: 0, pushErrors: 0 };
  const source = await deps.db.leadSource.findUnique({ where: { name: SALES_OS_SOURCE }, select: { id: true } });
  if (!source) return out;
  const events = await deps.db.leadEvent.findMany({
    where: { sourceId: source.id, status: { not: "INVALID" }, contactId: { not: null }, createdAt: { gte: new Date(now.getTime() - 90 * DAY_MS) } },
    orderBy: { createdAt: "asc" },
    select: { externalId: true, createdAt: true, contact: { select: { phoneE164: true } } },
  });
  // Newest Sales OS lead per number, and when it was filed: calls made before that are not this lead's calls.
  const leadByPhone = new Map<string, { leadId: string; since: Date }>();
  const windowStart = new Date(now.getTime() - PUSH_WINDOW_MS);
  for (const e of events) {
    if (e.contact && e.externalId) {
      leadByPhone.set(e.contact.phoneE164, { leadId: e.externalId, since: e.createdAt > windowStart ? e.createdAt : windowStart });
    }
  }
  if (leadByPhone.size === 0) return out;
  const calls = await deps.db.call.findMany({
    where: {
      OR: [...leadByPhone].map(([phoneE164, l]) => ({ phoneE164, startedAt: { gte: l.since } })),
      AND: [
        { OR: [{ direction: "OUTGOING" }, { direction: "INCOMING", durationS: { gt: 0 } }] },
        { OR: [{ salesOsPush: null }, { salesOsPush: { status: "ERROR", attempts: { lt: PUSH_MAX_ATTEMPTS }, nextAttemptAt: { lte: now } } }] },
      ],
    },
    orderBy: { startedAt: "asc" },
    take: PUSHES_PER_PASS,
    select: { id: true, phoneE164: true, startedAt: true, durationS: true, user: { select: { email: true } }, salesOsPush: { select: { attempts: true } } },
  });
  const repByEmail = new Map(reps.filter((r) => r.email).map((r) => [r.email!.toLowerCase(), r.key]));
  for (const c of calls) {
    const rep = repByEmail.get(c.user.email.toLowerCase());
    const attempts = (c.salesOsPush?.attempts ?? 0) + 1;
    try {
      const leadId = await client.pushCall({
        callId: c.id,
        leadId: leadByPhone.get(c.phoneE164!)!.leadId,
        phone: c.phoneE164!,
        startedAt: c.startedAt.toISOString(),
        ...(c.durationS != null ? { durationSec: c.durationS } : {}),
        ...(rep ? { rep } : {}),
      });
      const data = { status: leadId === null ? "NO_LEAD" : "SENT", attempts, error: null, salesOsLeadId: leadId || null, nextAttemptAt: null };
      await deps.db.salesOsCallPush.upsert({ where: { callId: c.id }, create: { callId: c.id, ...data }, update: data });
      if (leadId === null) out.notMatched++;
      else out.pushed++;
    } catch (e) {
      if (!(e instanceof SalesOsError) || e.status === 401 || e.status === 403 || e.status === 429) throw e; // whole pass is off; nothing to mark
      out.pushErrors++;
      const data = {
        status: "ERROR",
        attempts,
        error: (e as Error).message.slice(0, 500),
        nextAttemptAt: new Date(now.getTime() + Math.min(2 ** attempts * 60_000, 6 * 3600_000)),
      };
      await deps.db.salesOsCallPush.upsert({ where: { callId: c.id }, create: { callId: c.id, ...data }, update: data });
    }
  }
  return out;
}

export type ClientFactory = (s: { baseUrl: string; apiKey: string }) => SalesOsClient;

/**
 * Sales OS sync, one pass at a time (single server instance, like the CRM loop). Ticks every minute and runs when
 * Settings > Sales OS is on, set up, and syncEveryMin has passed since the last run (or a run is asked for).
 */
export class SalesOsLoop {
  readonly status: SalesOsStatus = { running: false, lastRunAt: null, lastOkAt: null, lastError: null, reps: [], lastRun: null };
  private wanted = false;
  private timer: NodeJS.Timeout | null = null;
  private current: Promise<void> | null = null;

  constructor(
    private readonly deps: Deps,
    private readonly opts: { clientFor?: ClientFactory; onError?: (err: unknown) => void } = {},
  ) {}

  private client(s: SalesOsSettings) {
    const make = this.opts.clientFor ?? ((o) => new SalesOsClient(o));
    return make({ baseUrl: s.baseUrl!, apiKey: s.apiKey! });
  }

  /** One full pass now (awaits a pass already running instead of starting a second). */
  async runOnce(now = new Date()): Promise<SalesOsStatus> {
    if (this.current) {
      await this.current;
      return this.status;
    }
    this.current = this.pass(now).finally(() => {
      this.current = null;
    });
    await this.current;
    return this.status;
  }

  private async pass(now: Date) {
    const s = await getSalesOsSettings(this.deps.db, { fresh: true });
    if (!s.enabled || !s.baseUrl || !s.apiKey) return;
    this.status.running = true;
    this.status.lastRunAt = now;
    const errors: string[] = [];
    const fail = (what: string, e: unknown) => {
      errors.push(`${what}: ${(e as Error).message}`);
      this.opts.onError?.(e);
    };
    try {
      const client = this.client(s);
      const { reps, open: allOpen } = await repsAndOpenLeads(this.deps, client);
      this.status.reps = reps;
      let open: SalesOsAssignment[] = [];
      let imp = { imported: 0, skipped: 0, noPhone: 0, failed: 0 };
      let push = { pushed: 0, notMatched: 0, pushErrors: 0 };
      // Leads in and calls out fail separately: one never stops the other.
      if (s.importLeads) {
        try {
          open = allOpen;
          imp = await importLeads(this.deps, client, open, reps, now);
        } catch (e) {
          fail("Adding leads", e);
        }
      }
      if (s.pushCalls) {
        try {
          push = await pushCalls(this.deps, client, reps, now);
        } catch (e) {
          fail("Sending calls", e);
        }
      }
      this.status.lastRun = { openLeads: open.length, ...imp, ...push };
    } catch (e) {
      fail("Reading reps", e);
    } finally {
      this.status.lastError = errors.length ? errors.join(" · ") : null;
      if (!errors.length) this.status.lastOkAt = now;
      this.status.running = false;
    }
  }

  /** Ask for a pass on the next tick (Settings saved, "Sync now"). */
  poke() {
    this.wanted = true;
  }

  private async tick() {
    const s = await getSalesOsSettings(this.deps.db);
    if (!s.enabled || !s.baseUrl || !s.apiKey) return;
    const last = this.status.lastRunAt?.getTime() ?? 0;
    if (this.wanted || Date.now() - last >= s.syncEveryMin * 60_000) {
      this.wanted = false;
      await this.runOnce();
    }
  }

  start(everyMs = 60_000) {
    const loop = () => {
      void this.tick()
        .catch((e: unknown) => this.opts.onError?.(e))
        .finally(() => {
          if (this.timer) this.timer = setTimeout(loop, everyMs).unref();
        });
    };
    this.timer = setTimeout(loop, 15_000).unref();
    return {
      stop: async () => {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        if (this.current) await this.current.catch(() => {});
      },
    };
  }
}
