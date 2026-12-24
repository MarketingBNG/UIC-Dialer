import { randomBytes } from "node:crypto";
import type { Deps } from "../context.js";
import type { AlertSender } from "../alerts/cliq.js";
import { Prisma, type LeadSource } from "../generated/prisma/client.js";
import { toE164 } from "../phone.js";
import { assignLead, leadTokenHash } from "../leads/assign.js";
import { addWorkMinutes, inLeadTeams } from "../leads/leadClock.js";
import { getSalesOsSettings, salesOsLeadsFor, type SalesOsSettings } from "../adminSettings/salesOs.js";
import { SalesOsClient, SalesOsError, type SalesOsAssignment, type SalesOsLeadDetail, type SalesOsMine, type SalesOsOutcome } from "./client.js";

/** The dialer lead source that Sales OS leads are filed under (Settings > Lead sources lists it). */
export const SALES_OS_SOURCE = "Sales OS";
/** Lead look-ups per pass. The key's calls-a-minute limit (300 for "UIC Dialer") also covers one queue read per rep. */
const LEADS_PER_PASS = 40;
/** Reps' queues are read this many at a time. */
const QUEUE_CONCURRENCY = 5;
const PUSHES_PER_PASS = 25;
/** Calls older than this are not sent (the first run after switching on doesn't replay months of calls). */
const PUSH_WINDOW_MS = 3 * 24 * 3600_000;
const PUSH_MAX_ATTEMPTS = 6;
/** A lead without a usable phone is looked at again after this long (Sales OS may have added one). */
const NO_PHONE_RETRY_MS = 24 * 3600_000;
const DAY_MS = 24 * 3600_000;

/** A dialer user who is a Sales OS rep (their /allocation/mine named a rep key). */
export interface RepMatch {
  key: string;
  name: string;
  email: string;
  userId: string;
  userName: string | null;
}

export interface SalesOsStatus {
  running: boolean;
  lastRunAt: Date | null;
  lastOkAt: Date | null;
  lastError: string | null;
  reps: RepMatch[];
  /** notInSalesOs: active dialer users Sales OS doesn't know as reps (skipped). */
  /** held: reps not read this pass (their own Sales OS rate limit, or Sales OS busy); their last queue is kept. */
  /** handedOver: leads Sales OS handed to the dialer rep who owns the number. timersPaused: Sales OS paused its call timers. */
  lastRun: {
    openLeads: number;
    notInSalesOs: number;
    held?: number;
    imported: number;
    skipped: number;
    noPhone: number;
    failed: number;
    moved: number;
    handedOver?: number;
    timersPaused?: boolean;
  } | null;
  /** Calls and outcomes sent back (every 20 s). */
  lastSend: { at: Date; pushed: number; notMatched: number; pushErrors: number; outcomes: number; outcomeErrors: number } | null;
  lastSendError: string | null;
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

/** Older Sales OS (429 without a limit field): this many in a row (no success between) are taken as the key's ceiling. */
const LIMITED_IN_A_ROW = 3;
/** Wait after a 429 that has no Retry-After. */
const DEFAULT_RETRY_AFTER_S = 60;

/**
 * Sales OS limits each person (x-act-as) on its own, and the whole key with a higher ceiling; the 429 says which
 * (limit "person" / "key"). A person's 429 skips that person until Retry-After. The key's 429 stops the pass and pauses
 * every Sales OS call until Retry-After. Kept between passes.
 */
export class PersonLimits {
  private readonly until = new Map<string, number>();
  /** Users Sales OS refused (not a Sales OS user / not a rep): not asked again until then. */
  private readonly unknownUntil = new Map<string, number>();

  /** Sales OS doesn't know this person: skip them for [ms] (0 = ask every pass). */
  unknown(email: string, now: Date, ms: number) {
    if (ms > 0) this.unknownUntil.set(email.toLowerCase(), now.getTime() + ms);
  }

  skipUnknown(email: string, now: Date) {
    return (this.unknownUntil.get(email.toLowerCase()) ?? 0) > now.getTime();
  }

  /** Sales OS sent an event (maybe a new rep): ask everyone again on the next pass. */
  forgetUnknown() {
    this.unknownUntil.clear();
  }
  private keyUntil = 0;
  private streak = 0;

  /** This person can't be asked now (their own limit, or the whole key's). */
  blocked(email: string, now: Date) {
    return this.keyBlocked(now) || (this.until.get(email.toLowerCase()) ?? 0) > now.getTime();
  }

  keyBlocked(now: Date) {
    return this.keyUntil > now.getTime();
  }

  ok() {
    this.streak = 0;
  }

  /** Records a 429 for this person; rethrows it when it is the whole key's limit. */
  limited(email: string, e: SalesOsError, now: Date) {
    const until = now.getTime() + (e.retryAfterSec ?? DEFAULT_RETRY_AFTER_S) * 1000;
    const key = e.limit === "key" || (e.limit === null && ++this.streak >= LIMITED_IN_A_ROW);
    if (key) {
      this.streak = 0;
      this.keyUntil = until;
      throw e;
    }
    this.until.set(email.toLowerCase(), until);
  }
}

/**
 * Each active dialer user's own Sales OS queue (x-act-as = their email). Users Sales OS doesn't know (400, 403) or who
 * are not reps (rep null) are skipped. A rep Sales OS couldn't answer for right now (their own 429, or 503) is "held":
 * the caller keeps what it last had for them. A wrong key (401) or the key's ceiling (several 429s) stops the pass.
 */
export async function readQueues(deps: Deps, client: SalesOsClient, limits = new PersonLimits(), now = new Date(), recheckUnknownMs = 0) {
  const users = await deps.db.user.findMany({ where: { active: true }, select: { id: true, email: true, name: true }, orderBy: { email: "asc" } });
  const reps: RepMatch[] = [];
  const open: SalesOsAssignment[] = [];
  /** Each dialer user's Sales OS callbacks (day view); users Sales OS doesn't know have none. */
  const callbacks = new Map<string, SalesOsCallback[]>();
  /** Dialer user ids not read this pass (rate limited or Sales OS busy): keep their last reps / callbacks. */
  const held: string[] = [];
  let notInSalesOs = 0;
  /** Sales OS paused every call timer (any rep's answer says so: it is one switch for all). */
  let timersPaused = false;
  const HELD = Symbol("held");
  for (let i = 0; i < users.length; i += QUEUE_CONCURRENCY) {
    // Users Sales OS refused recently are not asked again yet (an admin with no Sales OS account was asked ~1,400
    // times a day, every one refused).
    const batch = users.slice(i, i + QUEUE_CONCURRENCY).filter((u) => {
      if (!limits.skipUnknown(u.email, now)) return true;
      notInSalesOs++;
      return false;
    });
    const answers = await Promise.all(
      batch.map((u) =>
        limits.blocked(u.email, now)
          ? Promise.resolve(HELD)
          : client.mine(u.email).catch((e: unknown) => e),
      ),
    );
    answers.forEach((m, j) => {
      const u = batch[j]!;
      if (m === HELD) {
        held.push(u.id);
        return;
      }
      if (m instanceof SalesOsError && m.status === 429) {
        limits.limited(u.email, m, now);
        held.push(u.id);
        return;
      }
      // 503, or a refusal Sales OS didn't send itself (the proxy's 404 page while Sales OS restarts): held, not
      // "not in Sales OS" (that would skip every rep for recheckUnknownHours after a Sales OS redeploy).
      if (m instanceof SalesOsError && (m.status === 503 || !m.fromSalesOs)) {
        held.push(u.id);
        return;
      }
      if (m instanceof SalesOsError && (m.status === 403 || m.status === 404 || m.status === 400)) {
        notInSalesOs++;
        limits.unknown(u.email, now, recheckUnknownMs);
        return;
      }
      if (m instanceof Error || m === null || typeof m !== "object") throw m;
      const r = m as SalesOsMine;
      limits.ok();
      if (r.timersPaused) timersPaused = true;
      if (!r.rep) {
        notInSalesOs++;
        limits.unknown(u.email, now, recheckUnknownMs);
        return;
      }
      const rep = r.rep;
      reps.push({ key: rep, name: u.name ?? u.email, email: u.email, userId: u.id, userName: u.name });
      for (const a of r.open) open.push({ ...a, rep: a.rep ?? rep });
      callbacks.set(
        u.id,
        r.callbacks.flatMap((c) => {
          const at = c.callbackAt ? new Date(c.callbackAt) : null;
          if (!at || Number.isNaN(at.getTime())) return [];
          return [{ leadId: c.leadId, leadName: c.leadName ?? null, company: c.company ?? null, tier: c.tier ?? null, callbackAt: at }];
        }),
      );
    });
  }
  return { reps, open, notInSalesOs, callbacks, held, timersPaused };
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

const when = (s: string | undefined): Date | null => {
  const d = s ? new Date(s) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};

/** Sales OS's own clock for an open lead: given to the rep, call by, taken away at (null: Sales OS didn't say). */
export function deadlines(a: Pick<SalesOsAssignment, "assignedAt" | "slaDueAt" | "reassignAt">) {
  return { assignedAt: when(a.assignedAt), slaDueAt: when(a.slaDueAt), reassignAt: when(a.reassignAt) };
}

type Times = ReturnType<typeof deadlines>;
const sameTimes = (p: Times, t: Times) =>
  (["assignedAt", "slaDueAt", "reassignAt"] as const).every((k) => (p[k]?.getTime() ?? null) === (t[k]?.getTime() ?? null));

/** Open Sales OS leads of matched reps become dialer contacts + a "New lead" task + the research note. */
async function importLeads(
  deps: Deps,
  client: SalesOsClient,
  open: SalesOsAssignment[],
  reps: RepMatch[],
  now: Date,
  limits = new PersonLimits(),
  timersPaused = false,
) {
  const out = { imported: 0, skipped: 0, noPhone: 0, failed: 0, moved: 0, handedOver: 0 };
  const repUser = new Map(reps.map((r) => [r.key, r.userId]));
  const repEmail = new Map(reps.map((r) => [r.key, r.email]));
  const mine = open.filter((a) => a.rep && repUser.has(a.rep));
  if (mine.length === 0) return out;
  const source = await salesOsSource(deps);
  const prior = await deps.db.leadEvent.findMany({
    where: { sourceId: source.id, externalId: { in: mine.map((a) => a.leadId) } },
    select: { id: true, externalId: true, status: true, createdAt: true, assignedToId: true, contactId: true, assignedAt: true, slaDueAt: true, reassignAt: true, payload: true, leadCreatedAt: true, zohoStatus: true },
  });
  const seen = new Map(prior.map((p) => [p.externalId!, p]));
  let fetched = 0;
  for (const a of mine) {
    const p = seen.get(a.leadId);
    // Sales OS's clock for this lead (a moved lead gets new times): kept current on the filed event. Timers paused in
    // Sales OS: no call-by / move times, so no countdown, phone reminder or manager alert until they run again.
    const allTimes = timersPaused ? { ...deadlines(a), slaDueAt: null, reassignAt: null } : deadlines(a);
    // Filed to the rep who owns the number while Sales OS still has it with another rep (hand-over refused or not done
    // yet): that clock is the other rep's, and Sales OS moves the lead anyway. No countdown or alert for the owner.
    const othersClock = (status: string, ownerId: string | null) => status === "EXISTING_OWNER" && ownerId !== repUser.get(a.rep!);
    const times = p && othersClock(p.status, p.assignedToId) ? { ...allTimes, slaDueAt: null, reassignAt: null } : allTimes;
    // When the lead was created in Zoho (Today hides older ones by default); filled in for leads filed before.
    const created = when(a.createdAt);
    const newCreated = !!p && !!created && p.leadCreatedAt?.getTime() !== created.getTime();
    if (p && p.status !== "INVALID" && (!sameTimes(p, times) || newCreated)) {
      await deps.db.leadEvent.update({ where: { id: p.id }, data: { ...times, ...(newCreated ? { leadCreatedAt: created } : {}) } });
    }
    // Zoho status (Settings > Sales OS "only Untouched leads count as new"): read once for leads filed before it was
    // kept, and read again every STATUS_REREAD_MS while it is still Untouched (a call outside UIC moves it on in Zoho).
    if (p && p.status !== "INVALID" && fetched < LEADS_PER_PASS && statusDue(p, now) && !limits.blocked(repEmail.get(a.rep!)!, now)) {
      fetched++;
      const d = await client.lead(a.leadId, repEmail.get(a.rep!)!).catch(() => null);
      // "" = read, Sales OS gave no status (not read again).
      if (d) {
        const base = p.payload && typeof p.payload === "object" && !Array.isArray(p.payload) ? (p.payload as Record<string, unknown>) : {};
        await deps.db.leadEvent.update({
          where: { id: p.id },
          data: { zohoStatus: zohoStatusOf(d) ?? "", payload: { ...base, zohoStatusAt: now.toISOString() } as Prisma.InputJsonValue },
        });
      }
    }
    if (p && p.status !== "INVALID") {
      // Sales OS gave the (still uncalled) lead to another rep: follow it, unless the number belongs to someone else.
      const to = repUser.get(a.rep!)!;
      // Only a lead we actually gave to a rep follows: an EXISTING_OWNER lead stays with that owner, a DNC one with nobody.
      if (p.status === "ASSIGNED" && p.assignedToId !== to && p.contactId && (await moveLead(deps, p.id, p.contactId, p.assignedToId, to))) out.moved++;
      else if (p.status === "EXISTING_OWNER" && p.assignedToId && p.assignedToId !== to && !handoverTried(p.payload)) {
        // Filed to the rep who owns the number, but Sales OS still has it with its own rep: hand it over (again).
        if (await handOver(deps, client, a.leadId, p.id, p.payload, p.assignedToId, repEmail.get(a.rep!)!, limits, now)) out.handedOver++;
        else out.skipped++;
      } else out.skipped++;
      continue;
    }
    if (p && now.getTime() - p.createdAt.getTime() <= NO_PHONE_RETRY_MS) {
      out.skipped++;
      continue;
    }
    const actAs = repEmail.get(a.rep!)!;
    // This rep is over their own Sales OS limit: their leads wait for a later pass.
    if (limits.blocked(actAs, now)) {
      out.skipped++;
      continue;
    }
    if (fetched >= LEADS_PER_PASS) break;
    fetched++;
    let d: SalesOsLeadDetail;
    try {
      d = await client.lead(a.leadId, actAs);
      limits.ok();
    } catch (e) {
      // This rep's own limit: skip their leads until Retry-After (several in a row = the key's ceiling: stop).
      if (e instanceof SalesOsError && e.status === 429) {
        limits.limited(actAs, e, now);
        out.skipped++;
        continue;
      }
      // A bad key stops the pass; one bad lead (403, 404, 5xx) is skipped and tried again next pass.
      if (!(e instanceof SalesOsError) || e.status === 401) throw e;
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
      const r = await assignLead(
        deps,
        source,
        { phoneE164, name, company: d.lead.company || a.company || null, note: researchNote(a, d), externalId: a.leadId },
        payload,
        repUser.get(a.rep!)!,
      );
      const filedTimes = othersClock(r.status, r.assignedTo?.id ?? null) ? { ...times, slaDueAt: null, reassignAt: null } : times;
      await deps.db.leadEvent.update({ where: { id: r.leadId }, data: { ...filedTimes, leadCreatedAt: created, zohoStatus: zohoStatusOf(d) ?? "" } });
      out.imported++;
      // The number is another dialer rep's (EXISTING_OWNER): the lead stays with them here, so Sales OS hands it to
      // them too. Otherwise its timer for its own rep runs out and it moves a lead that rep can't see.
      const to = repUser.get(a.rep!)!;
      if (r.status === "EXISTING_OWNER" && r.assignedTo && r.assignedTo.id !== to) {
        if (await handOver(deps, client, a.leadId, r.leadId, payload, r.assignedTo.id, actAs, limits, now)) out.handedOver++;
      }
    } catch (e) {
      // Another pass (or server) filed it at the same moment.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") out.skipped++;
      else throw e;
    }
  }
  return out;
}

/** The lead's Zoho Lead Status as Sales OS gives it (null: not given). */
/** How often a still-Untouched lead's Zoho status is read again. */
export const STATUS_REREAD_MS = 2 * 60 * 60_000;

/** Never read, or still Untouched and last read (or filed) more than STATUS_REREAD_MS ago. */
function statusDue(p: { zohoStatus: string | null; payload: unknown; createdAt: Date }, now: Date): boolean {
  if (p.zohoStatus === null) return true;
  if (!/untouched/i.test(p.zohoStatus)) return false;
  const at = p.payload && typeof p.payload === "object" ? (p.payload as { zohoStatusAt?: unknown }).zohoStatusAt : undefined;
  const last = typeof at === "string" ? Date.parse(at) : p.createdAt.getTime();
  return now.getTime() - (Number.isFinite(last) ? last : 0) >= STATUS_REREAD_MS;
}

function zohoStatusOf(d: SalesOsLeadDetail): string | null {
  return (d.lead.rawStatus || d.lead.legacyStatus || "").trim().slice(0, 100) || null;
}

/** A hand-over to the number's owner was sent and answered (accepted or refused for good): not sent again. */
function handoverTried(payload: unknown): boolean {
  return !!payload && typeof payload === "object" && "handover" in payload;
}

/**
 * Asks Sales OS to hand a lead to the dialer rep who owns its number, acting as the rep Sales OS gave it to (holder).
 * The answer is kept on the lead event (payload.handover). Sales OS busy or unreachable: nothing kept, tried next pass.
 */
async function handOver(
  deps: Deps,
  client: SalesOsClient,
  leadId: string,
  eventId: string,
  payload: unknown,
  ownerId: string,
  holder: string,
  limits: PersonLimits,
  now: Date,
): Promise<boolean> {
  const owner = await deps.db.user.findUnique({ where: { id: ownerId }, select: { email: true } });
  if (!owner || limits.blocked(holder, now)) return false;
  let handover: { to: string; at: string; ok: boolean; error?: string };
  try {
    await client.handover(leadId, owner.email, `Number owned by another dialer rep: ${owner.email}`, holder);
    limits.ok();
    handover = { to: owner.email, at: now.toISOString(), ok: true };
  } catch (e) {
    if (e instanceof SalesOsError && e.status === 429) {
      limits.limited(holder, e, now);
      return false;
    }
    if (!(e instanceof SalesOsError) || e.status === 401) throw e;
    // Down / restarting: try again on a later pass.
    if (e.status === 0 || e.status >= 500 || !e.fromSalesOs) return false;
    // 400 unknown_rep (the owner isn't a Sales OS rep), 403 / 404 / 409 (moved, not assigned, closed): kept, not resent.
    handover = { to: owner.email, at: now.toISOString(), ok: false, error: `${e.status} ${e.code ?? e.message}`.slice(0, 200) };
  }
  const base = payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {};
  await deps.db.leadEvent.update({ where: { id: eventId }, data: { payload: { ...base, handover } as Prisma.InputJsonValue } });
  return handover.ok;
}

/**
 * Moves a filed lead to the rep Sales OS gave it to now: the contact (only while the earlier rep still owns it), the
 * open "New lead" task and the event. False when the contact has another owner (that rep keeps the number).
 */
async function moveLead(deps: Deps, eventId: string, contactId: string, from: string | null, to: string): Promise<boolean> {
  return deps.db.$transaction(async (tx) => {
    const { count } = await tx.contact.updateMany({ where: { id: contactId, OR: [{ ownerId: from }, { ownerId: null }] }, data: { ownerId: to } });
    if (count === 0) return false;
    await tx.followUpTask.updateMany({ where: { leadEventId: eventId, state: "OPEN" }, data: { userId: to } });
    // A new rep: the manager alert may go out again for them.
    await tx.leadEvent.update({ where: { id: eventId }, data: { assignedToId: to, status: "ASSIGNED", slaAlertedAt: null } });
    return true;
  });
}

const OUTCOME_RETRY_MS = 2 * 60_000;

/** Dialer outcome to Sales OS outcome. A call back without a time is sent as "connected". */
export function salesOsOutcome(o: string, followUpAt: Date | null): { outcome: SalesOsOutcome; callbackAt?: string } {
  switch (o) {
    case "NO_ANSWER":
      return { outcome: "no_answer" };
    case "NOT_INTERESTED":
      return { outcome: "not_fit" };
    case "CALL_BACK":
      return followUpAt ? { outcome: "callback", callbackAt: followUpAt.toISOString() } : { outcome: "connected" };
    default:
      return { outcome: "connected" };
  }
}

/** The outcome a rep picked for a call already sent to Sales OS (sent again when the rep changes it). */
async function pushOutcomes(deps: Deps, client: SalesOsClient, now: Date, limits = new PersonLimits()) {
  const out = { outcomes: 0, outcomeErrors: 0 };
  const rows = await deps.db.salesOsCallPush.findMany({
    where: {
      status: "SENT",
      salesOsLeadId: { not: null },
      call: { startedAt: { gte: new Date(now.getTime() - PUSH_WINDOW_MS) }, activities: { some: { outcome: { not: null } } } },
    },
    orderBy: { call: { startedAt: "asc" } },
    take: PUSHES_PER_PASS * 2,
    select: {
      callId: true,
      salesOsLeadId: true,
      outcome: true,
      outcomeActivityId: true,
      outcomeError: true,
      updatedAt: true,
      call: {
        select: {
          durationS: true,
          user: { select: { email: true } },
          activities: { where: { outcome: { not: null } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 1, select: { id: true, outcome: true, followUpAt: true } },
        },
      },
    },
  });
  // The outcome is set as the rep the lead is filed to here (Sales OS's rep for it); else as the rep who called.
  const source = await deps.db.leadSource.findUnique({ where: { name: SALES_OS_SOURCE }, select: { id: true } });
  const owners = source
    ? await deps.db.leadEvent.findMany({
        where: { sourceId: source.id, externalId: { in: [...new Set(rows.map((r) => r.salesOsLeadId!))] } },
        select: { externalId: true, assignedTo: { select: { email: true } } },
      })
    : [];
  const ownerEmail = new Map(owners.map((o) => [o.externalId!, o.assignedTo?.email]));
  let sent = 0;
  for (const r of rows) {
    const act = r.call.activities[0];
    if (!act?.outcome) continue;
    // A call the phone logged as 0 s was not answered: an outcome that reads as a conversation ("Interested" after
    // hanging up before the lead picked up) goes to Sales OS as "no answer". A callback time still goes as a callback.
    const picked = salesOsOutcome(act.outcome, act.followUpAt);
    const want = r.call.durationS === 0 && picked.outcome === "connected" ? { outcome: "no_answer" as const } : picked;
    if (r.outcomeActivityId === act.id && r.outcome === want.outcome && !r.outcomeError) continue;
    if (r.outcomeError && r.outcomeActivityId === act.id && now.getTime() - r.updatedAt.getTime() < OUTCOME_RETRY_MS) continue;
    const actAs = ownerEmail.get(r.salesOsLeadId!) ?? r.call.user.email;
    // This person is over their own Sales OS limit: their outcomes wait (nothing is marked).
    if (limits.blocked(actAs, now)) continue;
    if (sent >= PUSHES_PER_PASS) break;
    sent++;
    try {
      // callId: the id our call log sent, so the outcome lands on this call (409 unknown_call: retried later).
      await client.setOutcome(r.salesOsLeadId!, want.outcome, actAs, want.callbackAt, r.callId);
      limits.ok();
      await deps.db.salesOsCallPush.update({ where: { callId: r.callId }, data: { outcome: want.outcome, outcomeActivityId: act.id, outcomeError: null } });
      out.outcomes++;
    } catch (e) {
      if (e instanceof SalesOsError && e.status === 429) {
        limits.limited(actAs, e, now);
        continue;
      }
      if (!(e instanceof SalesOsError) || e.status === 401) throw e;
      out.outcomeErrors++;
      // 404: Sales OS no longer has the lead allocated; 403: the lead is another rep's now. Either way it is not sent
      // again for this outcome.
      const gone = e.status === 404 || e.status === 403;
      await deps.db.salesOsCallPush.update({
        where: { callId: r.callId },
        data: { outcomeActivityId: act.id, outcome: gone ? want.outcome : r.outcome, outcomeError: gone ? null : e.message.slice(0, 500) },
      });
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
  const repByEmail = new Map(reps.filter((r) => r.email).map((r) => [r.email!.toLowerCase(), r.key]));
  // Also the calls of Sales OS's own reps to numbers the dialer has no Sales OS lead for (their leads weren't added
  // here, e.g. Settings > Sales OS "Add leads" off): sent without a lead id so Sales OS matches the number itself.
  // Without this Sales OS never heard of those calls and moved the leads on as "did not call in time" (21 Dec 2026).
  // A number Sales OS doesn't know answers 404: marked NO_LEAD and never sent again.
  const repEmails = [...repByEmail.keys()];
  const due = { OR: [{ salesOsPush: null }, { salesOsPush: { status: "ERROR", attempts: { lt: PUSH_MAX_ATTEMPTS }, nextAttemptAt: { lte: now } } }] };
  const answeredOrOut = { OR: [{ direction: "OUTGOING" as const }, { direction: "INCOMING" as const, durationS: { gt: 0 } }] };
  const where: Prisma.CallWhereInput[] = [];
  if (leadByPhone.size > 0) where.push({ OR: [...leadByPhone].map(([phoneE164, l]) => ({ phoneE164, startedAt: { gte: l.since } })) });
  if (repEmails.length > 0) {
    // Raw, so the lead numbers go as one array parameter: a NOT IN list of every lead number (90 days) would hit
    // Postgres's bind-parameter limit and stop every push pass once there are ~10k of them.
    const lower = repEmails.map((e) => e.toLowerCase());
    const leadPhones = [...leadByPhone.keys()];
    const unmatched = await deps.db.$queryRaw<{ id: string }[]>`
      SELECT c."id" FROM "calls" c
      JOIN "users" u ON u."id" = c."user_id"
      LEFT JOIN "sales_os_call_pushes" p ON p."call_id" = c."id"
      WHERE lower(u."email") = ANY(${lower}::text[])
        AND c."started_at" >= ${windowStart}
        AND c."phone_e164" IS NOT NULL
        AND NOT (c."phone_e164" = ANY(${leadPhones}::text[]))
        AND (c."direction" = 'OUTGOING' OR (c."direction" = 'INCOMING' AND c."duration_s" > 0))
        AND (p."call_id" IS NULL OR (p."status" = 'ERROR' AND p."attempts" < ${PUSH_MAX_ATTEMPTS} AND p."next_attempt_at" <= ${now}))
      ORDER BY c."started_at" ASC
      LIMIT ${PUSHES_PER_PASS}`;
    if (unmatched.length) where.push({ id: { in: unmatched.map((r) => r.id) } });
  }
  if (where.length === 0) return out;
  const calls = await deps.db.call.findMany({
    where: { OR: where, AND: [answeredOrOut, due] },
    orderBy: { startedAt: "asc" },
    take: PUSHES_PER_PASS,
    select: { id: true, phoneE164: true, startedAt: true, durationS: true, user: { select: { email: true } }, salesOsPush: { select: { attempts: true } } },
  });
  for (const c of calls) {
    const rep = repByEmail.get(c.user.email.toLowerCase());
    const attempts = (c.salesOsPush?.attempts ?? 0) + 1;
    const known = leadByPhone.get(c.phoneE164!);
    try {
      const leadId = await client.pushCall({
        callId: c.id,
        ...(known ? { leadId: known.leadId } : {}),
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

/** A callback the rep has in Sales OS (from /allocation/mine). */
export interface SalesOsCallback {
  leadId: string;
  leadName: string | null;
  company: string | null;
  tier: string | null;
  callbackAt: Date;
}

export type ClientFactory = (s: { baseUrl: string; apiKey: string }) => SalesOsClient;

/** Leads older than this (filed by the dialer) are never alerted on: no burst for old leads after a deploy. */
const ALERT_LOOKBACK_MS = 2 * DAY_MS;
/** With no reassign time, the alert at the call-by time is still sent up to this late (then it is stale). */
const ALERT_LATE_MS = 2 * 3600_000;

/** After a rep's call ends, their late leads wait this long: time to dial, and for the call itself to arrive. */
export const AFTER_CALL_MS = 5 * 60_000;
/** Departments on the dialer's own clock: how far back a lead may have been given (covers a weekend and a holiday). */
const OWN_CLOCK_LOOKBACK_MS = 5 * DAY_MS;

const istClock = (d: Date) =>
  d.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: true });

/** When the manager alert for this lead is due: N minutes before Sales OS takes it away, else at its call-by time. */
export function leadAlertAt(e: { slaDueAt: Date | null; reassignAt: Date | null }, minBefore: number): Date | null {
  if (e.reassignAt) return new Date(e.reassignAt.getTime() - minBefore * 60_000);
  return e.slaDueAt;
}

/**
 * Sales OS stops listing a lead as open once it was called anywhere (UIC, a Sales OS click-to-call, a call logged in
 * Zoho) or taken off the board: its clock has stopped. A filed lead of a rep read this pass that is no longer open
 * loses its call-by / taken-away times, so the Today countdown, the second phone alert and the manager alert stop too,
 * and is marked (left_open_at) so the phone's "not called yet" alarm doesn't ring either, also when it never had times
 * (timers paused). If Sales OS lists it again, e.g. moved back without a call, importLeads puts the new times back.
 */
export async function stopLeftOpenClocks(deps: Deps, open: SalesOsAssignment[], readUserIds: string[], now = new Date()): Promise<number> {
  if (readUserIds.length === 0) return 0;
  const source = await deps.db.leadSource.findUnique({ where: { name: SALES_OS_SOURCE }, select: { id: true } });
  if (!source) return 0;
  const openIds = open.map((a) => a.leadId);
  await deps.db.leadEvent.updateMany({ where: { sourceId: source.id, externalId: { in: openIds }, leftOpenAt: { not: null } }, data: { leftOpenAt: null } });
  const { count } = await deps.db.leadEvent.updateMany({
    where: {
      sourceId: source.id,
      // EXISTING_OWNER: filed to the number's owner and handed over to them in Sales OS (only then it has times).
      status: { in: ["ASSIGNED", "EXISTING_OWNER"] },
      assignedToId: { in: readUserIds },
      externalId: { notIn: openIds },
      OR: [{ leftOpenAt: null }, { slaDueAt: { not: null } }, { reassignAt: { not: null } }],
    },
    data: { slaDueAt: null, reassignAt: null, leftOpenAt: now },
  });
  return count;
}

/**
 * Speed-to-lead manager alert (Settings > Sales OS): a Sales OS lead the dialer filed for a rep whose "New lead" task is
 * still open (no call yet) gets one Cliq message when its alert time comes. One per lead and rep (sla_alerted_at,
 * claimed before sending; put back if the channel refuses, so the next tick retries).
 * Departments in leadTeams run on the dialer's own clock instead: see ownClockAlerts.
 */
export async function leadAlerts(deps: Deps, send: AlertSender, s: SalesOsSettings, now = new Date(), onCall: (userId: string) => boolean = () => false): Promise<number> {
  if (!s.leadManagerAlert) return 0;
  const source = await deps.db.leadSource.findUnique({ where: { name: SALES_OS_SOURCE }, select: { id: true } });
  if (!source) return 0;
  const rows = await deps.db.leadEvent.findMany({
    where: {
      sourceId: source.id,
      status: "ASSIGNED",
      slaAlertedAt: null,
      createdAt: { gte: new Date(now.getTime() - ALERT_LOOKBACK_MS) },
      OR: [{ reassignAt: { not: null } }, { slaDueAt: { not: null } }],
      task: { state: "OPEN" },
    },
    select: {
      id: true,
      slaDueAt: true,
      reassignAt: true,
      contact: { select: { name: true, company: true } },
      assignedTo: { select: { name: true, email: true, team: true, manager: { select: { name: true, email: true } } } },
    },
    take: 100,
  });
  let sent = await ownClockAlerts(deps, send, s, source.id, now, onCall);
  for (const e of rows) {
    if (inLeadTeams(e.assignedTo?.team, s.leadTeams)) continue;
    const at = leadAlertAt(e, s.leadAlertMinBefore);
    if (!at || at > now) continue;
    // Already taken away, or long past its call-by time: too late to help.
    if (e.reassignAt ? e.reassignAt <= now : now.getTime() - at.getTime() > ALERT_LATE_MS) continue;
    const { count } = await deps.db.leadEvent.updateMany({ where: { id: e.id, slaAlertedAt: null }, data: { slaAlertedAt: now } });
    if (count !== 1) continue;
    const lead = [e.contact?.name ?? "A new lead", e.contact?.company ? `(${e.contact.company})` : ""].filter(Boolean).join(" ");
    const rep = e.assignedTo?.name ?? e.assignedTo?.email ?? "the rep";
    const mgr = e.assignedTo?.manager ? ` Manager: ${e.assignedTo.manager.name ?? e.assignedTo.manager.email}.` : "";
    const when = e.reassignAt
      ? `Sales OS takes it away at ${istClock(e.reassignAt)} (in ${Math.max(0, Math.round((e.reassignAt.getTime() - now.getTime()) / 60_000))} min).`
      : `It was due to be called by ${istClock(e.slaDueAt!)}.`;
    const ok = await send(`Sales OS lead not called yet: ${lead}, given to ${rep}. ${when}${mgr}`);
    if (ok) sent++;
    else await deps.db.leadEvent.updateMany({ where: { id: e.id, slaAlertedAt: now }, data: { slaAlertedAt: null } });
  }
  return sent;
}

/**
 * The manager alert for departments in leadTeams (CFO 3): leadWarnMin working minutes after the lead was given, with or
 * without Sales OS times. Nothing while the rep is on any call or just after it: they can't call a second lead then.
 * Any outgoing call to the number since it was given (also unanswered, by anyone), a Zoho status past Untouched, or
 * Sales OS no longer listing it as open means it was handled.
 */
async function ownClockAlerts(deps: Deps, send: AlertSender, s: SalesOsSettings, sourceId: string, now: Date, onCall: (userId: string) => boolean): Promise<number> {
  if (s.leadTeams.length === 0) return 0;
  const teams = (await deps.db.user.findMany({ where: { team: { not: null } }, distinct: ["team"], select: { team: true } }))
    .map((u) => u.team!)
    .filter((t) => inLeadTeams(t, s.leadTeams));
  if (teams.length === 0) return 0;
  const since = new Date(now.getTime() - OWN_CLOCK_LOOKBACK_MS);
  const rows = await deps.db.leadEvent.findMany({
    where: {
      sourceId,
      status: "ASSIGNED",
      slaAlertedAt: null,
      leftOpenAt: null,
      OR: [{ assignedAt: { gte: since } }, { assignedAt: null, createdAt: { gte: since } }],
      task: { state: "OPEN" },
      assignedTo: { active: true, team: { in: teams } },
    },
    select: {
      id: true,
      createdAt: true,
      assignedAt: true,
      zohoStatus: true,
      contact: { select: { name: true, company: true, phoneE164: true, zohoLeadStatus: true } },
      assignedTo: { select: { id: true, name: true, email: true, team: true, manager: { select: { name: true, email: true } } } },
    },
    orderBy: { createdAt: "desc" },
    take: 500,
  });
  let sent = 0;
  for (const e of rows) {
    const rep = e.assignedTo;
    if (!rep || !e.contact) continue;
    const given = e.assignedAt ?? e.createdAt;
    const at = addWorkMinutes(given, s.leadWarnMin, s.leadHours);
    // Not yet, or long past (the alert or its channel was only just switched on): no burst of old leads.
    if (at > now || now.getTime() - at.getTime() > ALERT_LATE_MS) continue;
    if (onCall(rep.id)) continue;
    if ([e.zohoStatus, e.contact.zohoLeadStatus].some((z) => z && !/untouched/i.test(z))) continue;
    const called = await deps.db.call.findFirst({ where: { phoneE164: e.contact.phoneE164, direction: "OUTGOING", startedAt: { gte: given } }, select: { id: true } });
    if (called) continue;
    const { count } = await deps.db.leadEvent.updateMany({ where: { id: e.id, slaAlertedAt: null }, data: { slaAlertedAt: now } });
    if (count !== 1) continue;
    const mgr = rep.manager ?? (await deps.db.user.findFirst({ where: { team: rep.team, isHead: true, active: true }, select: { name: true, email: true } }));
    const lead = [e.contact.name ?? "A new lead", e.contact.company ? `(${e.contact.company})` : ""].filter(Boolean).join(" ");
    const ok = await send(
      `New lead not called yet: ${lead}, given to ${rep.name ?? rep.email} ${s.leadWarnMin} working minutes ago.${mgr ? ` Manager: ${mgr.name ?? mgr.email}.` : ""}`,
    );
    if (ok) sent++;
    else await deps.db.leadEvent.updateMany({ where: { id: e.id, slaAlertedAt: now }, data: { slaAlertedAt: null } });
  }
  return sent;
}

/**
 * Sales OS sync, one pass at a time (single server instance, like the CRM loop). Ticks every minute and runs when
 * Settings > Sales OS is on, set up, and syncEveryMin has passed since the last run (or a run is asked for).
 */
export class SalesOsLoop {
  readonly status: SalesOsStatus = { running: false, lastRunAt: null, lastOkAt: null, lastError: null, reps: [], lastRun: null, lastSend: null, lastSendError: null };
  private wanted = false;
  private timer: NodeJS.Timeout | null = null;
  private current: Promise<void> | null = null;
  /** Callbacks per dialer user from the last leads pass, and when that pass read them. */
  private callbacks: { byUser: Map<string, SalesOsCallback[]>; at: Date } | null = null;
  /** Each person's Sales OS rate limit (who to skip until when), kept between passes. */
  private readonly limits = new PersonLimits();

  constructor(
    private readonly deps: Deps,
    private readonly opts: { clientFor?: ClientFactory; onError?: (err: unknown) => void; alert?: AlertSender; onCall?: (userId: string) => boolean } = {},
  ) {}

  /** The Sales OS client for these settings (tests pass a fake through clientFor). */
  client(s: SalesOsSettings) {
    const make = this.opts.clientFor ?? ((o) => new SalesOsClient(o));
    return make({ baseUrl: s.baseUrl!, apiKey: s.apiKey! });
  }

  /** One full pass now: leads in, then calls and outcomes out (waits for a running pass instead of overlapping). */
  async runOnce(now = new Date()): Promise<SalesOsStatus> {
    await this.exclusive(async () => {
      await this.leadsPass(now);
      await this.sendPass(now);
    });
    return this.status;
  }

  /** This user's Sales OS callbacks as of the last leads pass; null before the first pass (or Sales OS off). */
  callbacksFor(userId: string): { items: SalesOsCallback[]; at: Date } | null {
    if (!this.callbacks) return null;
    return { items: this.callbacks.byUser.get(userId) ?? [], at: this.callbacks.at };
  }

  /**
   * Day view Done / Snooze: clears (null) or moves the rep's callback in Sales OS too (no call is logged there).
   * Best effort: false when Sales OS or sending is off, the rep is over their limit, or Sales OS refused (the lead was
   * closed or moved, or is no longer a callback); the dialer's own mark stands either way.
   */
  async setCallback(actAs: string, leadId: string, at: Date | null, now = new Date()): Promise<boolean> {
    const s = await this.settings();
    if (!s?.pushCalls || this.limits.blocked(actAs, now)) return false;
    try {
      await this.client(s).setCallback(leadId, at ? at.toISOString() : null, actAs);
      this.limits.ok();
      return true;
    } catch (e) {
      if (e instanceof SalesOsError && e.status === 429) {
        try {
          this.limits.limited(actAs, e, now);
        } catch {
          // The key's limit: now paused for everyone; nothing more to do here.
        }
        return false;
      }
      // 400 / 403 / 404 / 409 are expected answers; anything else (key refused, Sales OS down) is worth a log line.
      if (!(e instanceof SalesOsError) || e.status === 401 || e.status === 0 || e.status >= 500) this.opts.onError?.(e);
      return false;
    }
  }

  /** Calls and outcomes out only (the quick tick). */
  async sendOnce(now = new Date()): Promise<SalesOsStatus> {
    await this.exclusive(() => this.sendPass(now));
    return this.status;
  }

  private async exclusive(fn: () => Promise<void>) {
    while (this.current) await this.current.catch(() => {});
    this.current = fn().finally(() => {
      this.current = null;
    });
    await this.current;
  }

  private async settings() {
    const s = await getSalesOsSettings(this.deps.db, { fresh: true });
    return s.enabled && s.baseUrl && s.apiKey ? s : null;
  }

  private async leadsPass(now: Date) {
    const s = await this.settings();
    // The whole key is over its Sales OS limit: nothing is asked until Retry-After (lastError still says why).
    if (!s || this.limits.keyBlocked(now)) return;
    this.status.running = true;
    this.status.lastRunAt = now;
    try {
      const client = this.client(s);
      const q = await readQueues(this.deps, client, this.limits, now, s.recheckUnknownHours * 3600_000);
      // Reps not read this pass (their own rate limit, or Sales OS busy) keep what the last pass had for them.
      const held = new Set(q.held);
      const readNow = q.reps.map((r) => r.userId);
      const prevCallbacks = this.callbacks?.byUser;
      for (const r of this.status.reps) if (held.has(r.userId)) q.reps.push(r);
      for (const id of held) {
        const cbs = prevCallbacks?.get(id);
        if (cbs) q.callbacks.set(id, cbs);
      }
      this.status.reps = q.reps;
      this.callbacks = { byUser: q.callbacks, at: now };
      // Off for everyone: only the people picked to get their leads anyway (Settings > Sales OS) are added.
      const importReps = q.reps.filter((r) => salesOsLeadsFor(s, r.userId));
      const imp =
        importReps.length > 0
          ? await importLeads(this.deps, client, q.open, importReps, now, this.limits, q.timersPaused)
          : { imported: 0, skipped: 0, noPhone: 0, failed: 0, moved: 0, handedOver: 0 };
      await stopLeftOpenClocks(this.deps, q.open, readNow, now);
      this.status.lastRun = { openLeads: q.open.length, notInSalesOs: q.notInSalesOs, held: held.size, ...imp, timersPaused: q.timersPaused };
      this.status.lastError = null;
      this.status.lastOkAt = now;
    } catch (e) {
      this.status.lastError = `Adding leads: ${(e as Error).message}`;
      this.opts.onError?.(e);
    } finally {
      this.status.running = false;
    }
  }

  /** Needs the rep list from a leads pass (rep keys for calls); until one has run it does nothing. */
  private async sendPass(now: Date) {
    const s = await this.settings();
    // Calls still go out while the key is over its limit (the call log is never limited); outcomes wait (blocked()).
    if (!s?.pushCalls || this.status.reps.length === 0) return;
    try {
      const client = this.client(s);
      const push = await pushCalls(this.deps, client, this.status.reps, now);
      const outs = await pushOutcomes(this.deps, client, now, this.limits);
      this.status.lastSend = { at: now, ...push, ...outs };
      this.status.lastSendError = null;
    } catch (e) {
      this.status.lastSendError = `Sending calls: ${(e as Error).message}`;
      this.opts.onError?.(e);
    }
  }

  private kickTimer: NodeJS.Timeout | null = null;
  private notifyTimer: NodeJS.Timeout | null = null;

  /**
   * Sales OS says a lead was allocated, moved or closed: check its board now (well under a second) instead of on the
   * next tick. Events within 100 ms share one check.
   */
  notify() {
    // A new rep may just have been given a lead: ask every user again, not only the known reps.
    this.limits.forgetUnknown();
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      void this.exclusive(async () => {
        await this.leadsPass(new Date());
        await this.sendPass(new Date());
      }).catch((e: unknown) => this.opts.onError?.(e));
    }, 100);
    this.notifyTimer.unref();
  }

  /**
   * A call or outcome was just saved: send it to Sales OS now (within a fraction of a second) instead of on the next
   * tick. Bursts within 200 ms share one send.
   */
  kick() {
    if (this.kickTimer) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      void this.sendOnce().catch((e: unknown) => this.opts.onError?.(e));
    }, 200);
    this.kickTimer.unref();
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
    } else {
      await this.sendOnce();
    }
    if (this.opts.alert) await leadAlerts(this.deps, this.opts.alert, s, new Date(), this.opts.onCall).catch((e: unknown) => this.opts.onError?.(e));
  }

  /** Ticks every 20 s: calls and outcomes go out at once; leads come in every syncEveryMin. */
  start(everyMs = 20_000) {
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
