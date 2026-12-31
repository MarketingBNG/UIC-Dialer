import type { FastifyInstance, FastifyRequest } from "fastify";
import { invalidateNumberBuckets } from "./numberLookup.js";
import { z } from "zod";
import { callScope, requireSession } from "../auth/guards.js";
import { effectivePages, requirePage } from "../auth/pages.js";
import { repUserScope } from "../activity/service.js";
import { HttpError, currentUser, type Deps } from "../context.js";
import { Prisma, type AuditAction, type User } from "../generated/prisma/client.js";
import { LEAD_STATUSES, LeadSettings, getLeadSettings, saveLeadSettings } from "../leads/tags.js";
import { DeviceConfig, getSettings, withoutCallingKeys } from "../settings.js";
import { bucketName, callsWithoutRecordings, fewRecordings, isThrottled } from "../devices/health.js";
import { callArrivals, countBefore, phoneProblems, readDiag, shownToday } from "../devices/problems.js";
import { fromNumbers, isNewSim, setSimNumber } from "../devices/sims.js";
import { firefliesUsage } from "../fireflies/budget.js";
import { compressionStats, queueCompressionBackfill, queueSummaryBackfill, queueTranslationBackfill, requestAi, retryTranscription } from "../jobs/queue.js";
import { getAiSettings } from "../adminSettings/ai.js";
import { BOM, CSV_HEADER, csvLines } from "../calls/export.js";
import { callKind, internalNumbers, internalWhere, phoneKey } from "../calls/internal.js";
import { invalidateSettings } from "../adminSettings/index.js";
import { noScoreText, whyNoScore } from "../calls/scoreGate.js";
import { loadFixer, sameInEnglish, tidyTranscript } from "../calls/tidy.js";
import { activeCliqUrl, getAlertSettings } from "../adminSettings/alerts.js";
import { getCallingSettings } from "../adminSettings/calling.js";
import { getDataSettings } from "../adminSettings/data.js";
import { cliqSender } from "../alerts/cliq.js";
import { throughput } from "../alerts/metrics.js";
import { CostSettings, getCostSettings, saveCostSettings, translationUsage } from "../translation/cost.js";
import { MAX_CLIENT_NUMBERS, MIN_KEY_DIGITS, importClientNumbers, numberKey, parseClientCsv } from "../privacy/clientNumbers.js";
import { crmRecordUrl, crmStats } from "../crm/sync.js";
import { PrivacySettings, getPrivacySettings, savePrivacySettings } from "../privacy/settings.js";
import { V2_AUDIT_ACTIONS } from "../audit.js";
import { TargetFields } from "./team.js";
import { SENTIMENTS, type Sentiment, phoneSearchDigits } from "../activity/contacts.js";

const AUDIT_ACTIONS = ["PLAY", "DOWNLOAD", "SEARCH", "DELETE", "USER_CHANGE", "DEVICE_REVOKE", "SETTINGS_CHANGE", "CLIENT_LIST_CHANGE", "RETENTION_DELETE", "EXPORT", "CRM_SYNC", ...V2_AUDIT_ACTIONS] as const;
const AuditQuery = z.object({
  // v=2: include the stage 2/3 actions (old apps' Kotlin enum can't decode them).
  v: z.string().max(5).optional(),
  action: z.enum(AUDIT_ACTIONS).optional(),
  userId: z.uuid().optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const ClientNumberBody = z.object({ number: z.string().trim().min(1).max(40), label: z.string().trim().max(200).optional() });

const ListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  phone: z.string().trim().max(40).optional(),
  userId: z.uuid().optional(),
  /** Calls with leads (contacts) owned by this user. */
  ownerId: z.uuid().optional(),
  direction: z.enum(["INCOMING", "OUTGOING", "MISSED", "UNKNOWN"]).optional(),
  status: z.enum(["PENDING_UPLOAD", "UPLOADED", "TRANSCRIBING", "TRANSCRIBED", "FAILED", "NO_RECORDING"]).optional(),
  // v=2: include call-log-only calls (status NO_RECORDING); old apps' Kotlin enum can't decode that status.
  v: z.string().max(5).optional(),
  // Also minute precision: old phone builds send "…T00:00+05:30" (Java drops ":00" seconds).
  from: z.iso.datetime({ offset: true, precision: -1 }).or(z.iso.datetime({ offset: true })).optional(),
  to: z.iso.datetime({ offset: true, precision: -1 }).or(z.iso.datetime({ offset: true })).optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  /** Calls the transcriber tagged (no real talk): VOICEMAIL, NO_SPEECH, NETWORK_MESSAGE, or ANY of them. */
  tag: z.enum(["VOICEMAIL", "NO_SPEECH", "NETWORK_MESSAGE", "ANY"]).optional(),
  /** true: only calls between our own people; false: without them (src/calls/internal.ts). */
  internal: z.enum(["true", "false"]).optional(),
  /** true: the call connected (as the Calls page's "Answered"); false: it did not. */
  answered: z.enum(["true", "false"]).optional(),
  /** The customer's mood from the AI summary (the call score's when the summary has none). */
  sentiment: z.enum(SENTIMENTS).optional(),
});

/** Transcript sentiment first, the call score's as the fallback (summary off or not yet written). */
const sentimentWhere = (s: Sentiment): Prisma.CallWhereInput => ({
  OR: [
    { transcript: { is: { sentiment: s } } },
    { AND: [{ OR: [{ transcript: { is: null } }, { transcript: { is: { sentiment: null } } }] }, { score: { is: { sentiment: s } } }] },
  ],
});

// Call-log types that never connected, even when the log reports a duration.
const NOT_CONNECTED_LOG = ["MISSED", "REJECTED", "BLOCKED", "VOICEMAIL"];
/** Same rule as the web wasAnswered(): a recording means talk; a log-only call needs a duration and a connected type. */
const ANSWERED_WHERE: Prisma.CallWhereInput = {
  direction: { not: "MISSED" },
  AND: [
    {
      OR: [
        { status: { not: "NO_RECORDING" } },
        { durationS: { gt: 0 }, OR: [{ logType: null }, { logType: { notIn: NOT_CONNECTED_LOG } }] },
      ],
    },
    // A tagged transcript (voicemail, no talk, operator message) is not a conversation (stats.ts callAnswered).
    { OR: [{ transcript: { is: null } }, { transcript: { is: { tag: null } } }] },
  ],
};
// Written out instead of NOT(ANSWERED_WHERE): SQL NOT over null columns would drop rows.
const NOT_ANSWERED_WHERE: Prisma.CallWhereInput = {
  OR: [
    { direction: "MISSED" },
    {
      status: "NO_RECORDING",
      OR: [{ durationS: null }, { durationS: { lte: 0 } }, { logType: { in: NOT_CONNECTED_LOG } }],
    },
    { transcript: { is: { tag: { not: null } } } },
  ],
};

const UserBody = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  name: z.string().max(200).optional(),
  role: z.enum(["ADMIN", "MANAGER", "AGENT"]).default("AGENT"),
  team: z.string().max(100).optional(),
});
const UserPatch = z.object({
  name: z.string().max(200).nullable().optional(),
  role: z.enum(["ADMIN", "MANAGER", "AGENT"]).optional(),
  team: z.string().max(100).nullable().optional(),
  active: z.boolean().optional(),
  // Department structure: Head of the team (MANAGER only) and the manager a member reports to.
  isHead: z.boolean().optional(),
  managerId: z.uuid().nullable().optional(),
  excludedNumbers: z.array(z.string().max(40)).max(500).optional(),
  // Only a super admin may set this (checked in the route).
  superAdmin: z.boolean().optional(),
  ...TargetFields,
});

const idParam = (req: FastifyRequest) => z.uuid().parse((req.params as { id: string }).id);

const SEARCH_LIMIT = 1000;
/** The export asks for up to its row cap; it used to get only the newest 1,000 matches of a search, silently. */
const searchLimit = (limit: number) => Math.max(SEARCH_LIMIT, limit);

/** Words of a search as a prefix tsquery ("gst inv" -> "gst:* & inv:*"), or null if nothing searchable. */
function prefixQuery(q: string): string | null {
  const words = q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return words.length ? words.map((w) => `${w}:*`).join(" & ") : null;
}

/**
 * Call search with role scope and filters applied in SQL, so the LIMIT only counts calls this
 * user may see. Mirrors callScope() in guards.ts. Matches words said (prefix), the call's contact
 * name, the lead's name or company, and the number; calls with no transcript can match too.
 */
async function searchCallIds(db: Deps["db"], user: User, q: z.infer<typeof ListQuery> & { q: string }) {
  const like = `%${q.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const match: Prisma.Sql[] = [
    Prisma.sql`c."contact_name" ILIKE ${like}`,
    Prisma.sql`EXISTS (SELECT 1 FROM "contacts" k WHERE k."phone_e164" = c."phone_e164" AND (k."name" ILIKE ${like} OR k."company" ILIKE ${like}))`,
  ];
  const tsq = prefixQuery(q.q);
  if (tsq) match.push(Prisma.sql`t."tsv" @@ to_tsquery('simple', ${tsq})`);
  const digits = phoneSearchDigits(q.q);
  // Only when the box holds a number, so "gst 2024" doesn't match phone numbers.
  if (digits.length >= 3 && /^[\d\s+()-]+$/.test(q.q)) match.push(Prisma.sql`c."phone_e164" LIKE ${`%${digits}%`}`);
  const where: Prisma.Sql[] = [Prisma.sql`(${Prisma.join(match, " OR ")})`];
  if (user.role === "MANAGER" && user.team) where.push(Prisma.sql`u."team" = ${user.team}`);
  else if (user.role !== "ADMIN") where.push(Prisma.sql`c."user_id" = ${user.id}::uuid`);
  if (q.userId) where.push(Prisma.sql`c."user_id" = ${q.userId}::uuid`);
  if (q.direction) where.push(Prisma.sql`c."direction"::text = ${q.direction}`);
  if (q.status) where.push(Prisma.sql`c."status"::text = ${q.status}`);
  if (Number(q.v ?? "1") < 2) where.push(Prisma.sql`c."status"::text <> 'NO_RECORDING'`);
  if (q.from) where.push(Prisma.sql`c."started_at" >= ${new Date(q.from)}`);
  if (q.to) where.push(Prisma.sql`c."started_at" <= ${new Date(q.to)}`);
  // The other list filters too, so the LIMIT doesn't spend its rows on calls listWhere then drops.
  if (q.phone) where.push(Prisma.sql`c."phone_e164" LIKE ${`%${phoneSearchDigits(q.phone)}%`}`);
  if (q.ownerId) where.push(Prisma.sql`EXISTS (SELECT 1 FROM "contacts" o WHERE o."phone_e164" = c."phone_e164" AND o."owner_id" = ${q.ownerId}::uuid)`);
  if (q.internal) {
    const n = await internalNumbers(db);
    const yes = Prisma.sql`COALESCE(c."phone_e164" = ANY(${n.phones}) OR (t."party" = 'COLLEAGUE' AND NOT COALESCE(right(c."phone_e164", 10) = ANY(${[...n.customer]}), false)), false)`;
    where.push(q.internal === "true" ? yes : Prisma.sql`NOT ${yes}`);
  }
  if (q.tag) where.push(q.tag === "ANY" ? Prisma.sql`t."tag" IS NOT NULL` : Prisma.sql`t."tag" = ${q.tag}`);
  if (q.sentiment) {
    where.push(Prisma.sql`COALESCE(t."sentiment", (SELECT s."sentiment" FROM "call_scores" s WHERE s."call_id" = c."id")) = ${q.sentiment}`);
  }
  if (q.answered) {
    const notConnected = Prisma.join(NOT_CONNECTED_LOG);
    const yes = Prisma.sql`(c."direction"::text <> 'MISSED' AND (c."status"::text <> 'NO_RECORDING' OR (c."duration_s" > 0 AND (c."log_type" IS NULL OR c."log_type" NOT IN (${notConnected}))))
      AND t."tag" IS NULL)`;
    where.push(q.answered === "true" ? yes : Prisma.sql`NOT COALESCE(${yes}, false)`);
  }
  return db.$queryRaw<{ id: string }[]>`
    SELECT c."id" FROM "calls" c
    JOIN "users" u ON u."id" = c."user_id"
    LEFT JOIN "transcripts" t ON t."call_id" = c."id"
    WHERE ${Prisma.join(where, " AND ")}
    ORDER BY c."started_at" DESC
    LIMIT ${searchLimit(q.limit)}`;
}

/** JSON for the web dashboard (session cookie). */
export async function dashboardRoutes(app: FastifyInstance, deps: Deps) {
  const anyone = { preHandler: requireSession(deps) };
  const managers = { preHandler: requireSession(deps, ["ADMIN", "MANAGER"]) };
  const admins = { preHandler: requireSession(deps, ["ADMIN"]) };

  /** Fire-and-forget audit write; failures are logged, never crash the request. */
  const audit = (req: FastifyRequest, action: AuditAction, callId?: string, detail?: object) =>
    deps.db.auditLog
      .create({
        data: { userId: req.user?.id ?? null, action, callId: callId ?? null, detail: detail ?? undefined, ip: req.ip },
      })
      .catch((err: unknown) => req.log.error({ err, action }, "audit write failed"));

  app.get("/api/me", anyone, async (req) => {
    const u = currentUser(req);
    // The web dialer reads this for its outcome prompt (Settings > Calling).
    const { outcomeRequired } = await getCallingSettings(deps.db);
    return { id: u.id, email: u.email, name: u.name, role: u.role, superAdmin: u.superAdmin, team: u.team, isHead: u.isHead, pictureUrl: u.pictureUrl, outcomeRequired, perfViewer: effectivePages(u).includes("performance"), pages: effectivePages(u) };
  });

  /** The call list's filters (role scope, fields, transcript search) as a Prisma where. Audits searches. */
  const listWhere = async (
    req: FastifyRequest,
    q: z.infer<typeof ListQuery>,
  ): Promise<{ where: Prisma.CallWhereInput; capped: boolean }> => {
    let capped = false;
    const where: Prisma.CallWhereInput = { AND: [callScope(currentUser(req))] };
    const and = where.AND as Prisma.CallWhereInput[];
    if (q.userId) and.push({ userId: q.userId });
    if (q.ownerId) {
      const leads = await deps.db.contact.findMany({ where: { ownerId: q.ownerId }, select: { phoneE164: true } });
      and.push({ phoneE164: { in: leads.map((l) => l.phoneE164) } });
    }
    if (q.direction) and.push({ direction: q.direction });
    if (q.status) and.push({ status: q.status });
    if (q.answered) and.push(q.answered === "true" ? ANSWERED_WHERE : NOT_ANSWERED_WHERE);
    if (q.tag) and.push({ transcript: { tag: q.tag === "ANY" ? { not: null } : q.tag } });
    if (q.sentiment) and.push(sentimentWhere(q.sentiment));
    if (q.internal) and.push(await internalWhere(deps.db, q.internal === "true"));
    if (Number(q.v ?? "1") < 2) and.push({ status: { not: "NO_RECORDING" } });
    if (q.phone) and.push({ phoneE164: { contains: phoneSearchDigits(q.phone) } });
    if (q.from || q.to) {
      and.push({ startedAt: { gte: q.from ? new Date(q.from) : undefined, lte: q.to ? new Date(q.to) : undefined } });
    }
    if (q.q) {
      const hits = await searchCallIds(deps.db, currentUser(req), { ...q, q: q.q });
      and.push({ id: { in: hits.map((h) => h.id) } });
      capped = hits.length >= searchLimit(q.limit);
      audit(req, "SEARCH", undefined, { q: q.q });
    }
    return { where, capped };
  };

  app.get("/api/calls", { preHandler: requirePage(deps, "calls") }, async (req) => {
    const q = ListQuery.parse(req.query);
    const { where, capped } = await listWhere(req, q);
    const rows = await deps.db.call.findMany({
      where,
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
      select: {
        id: true,
        phoneE164: true,
        phoneRaw: true,
        contactName: true,
        direction: true,
        startedAt: true,
        durationS: true,
        status: true,
        logType: true,
        skipReason: true,
        via: true,
        deviceId: true,
        simKey: true,
        simSlot: true,
        simCarrier: true,
        user: { select: { id: true, name: true, email: true } },
        transcript: { select: { language: true, tag: true, party: true } },
        score: { select: { overall: true } },
      },
    });
    const more = rows.length > q.limit;
    const page = more ? rows.slice(0, q.limit) : rows;
    const from = await fromNumbers(deps.db, page);
    const noScore = await whyNoScore(deps.db, page.filter((c) => c.score).map((c) => c.id));
    const numbers = await internalNumbers(deps.db);
    // The lead (CRM contact) each call belongs to, by number: its real name and owner.
    const phones = [...new Set(page.map((c) => c.phoneE164).filter((p): p is string => !!p))];
    const leads = phones.length
      ? await deps.db.contact.findMany({
          where: { phoneE164: { in: phones } },
          select: { id: true, phoneE164: true, name: true, company: true, owner: { select: { id: true, name: true, email: true } } },
        })
      : [];
    const leadBy = new Map(leads.map(({ phoneE164, ...l }) => [phoneE164, l]));
    const items = page.map(({ score, deviceId: _d, simKey: _k, ...c }, i) => ({
      ...c, ...from[i], score: noScore.has(c.id) ? null : (score?.overall ?? null), internal: callKind(numbers, { ...c, party: c.transcript?.party }) === "INTERNAL", lead: (c.phoneE164 && leadBy.get(c.phoneE164)) || null,
    }));
    // searchCapped: the search hit SEARCH_LIMIT, so older matches are left out (UI says "narrow your search").
    return { items, nextCursor: more ? items.at(-1)?.id : null, searchCapped: capped };
  });

  /**
   * CSV of the filtered call list with summaries and transcripts (same filters as /api/calls, newest first,
   * at most the admin's export limit, Settings > Privacy & data). Managers and admins only; every export is audit-logged.
   */
  app.get("/api/calls/export", { preHandler: requirePage(deps, "calls", ["ADMIN", "MANAGER"]) }, async (req, reply) => {
    const q = ListQuery.omit({ cursor: true, limit: true }).parse(req.query);
    const maxRows = (await getDataSettings(deps.db, deps.config)).exportMaxRows;
    const { where } = await listWhere(req, { ...q, limit: maxRows });
    // Pages of 500 so only the CSV text is held, not thousands of Prisma rows with their transcripts.
    const select = {
      id: true,
      startedAt: true,
      direction: true,
      phoneE164: true,
      phoneRaw: true,
      contactName: true,
      durationS: true,
      status: true,
      user: { select: { name: true, email: true } },
      transcript: {
        select: { language: true, text: true, textEn: true, summary: true, actionItems: true, sentiment: true, tags: true },
      },
    } satisfies Prisma.CallSelect;
    const lines = [`${BOM}${CSV_HEADER}`];
    // Keyset paging on (startedAt, id) values, not a Prisma cursor row: if the last row of a page is deleted
    // (retention purge, manager delete) mid-export, a row cursor returns an empty page and truncates the CSV.
    let last: { startedAt: Date; id: string } | undefined;
    while (lines.length - 1 < maxRows) {
      const take = Math.min(500, maxRows - (lines.length - 1));
      const page = await deps.db.call.findMany({
        where: last
          ? {
              AND: [
                where,
                { OR: [{ startedAt: { lt: last.startedAt } }, { startedAt: last.startedAt, id: { lt: last.id } }] },
              ],
            }
          : where,
        orderBy: [{ startedAt: "desc" }, { id: "desc" }],
        take,
        select,
      });
      const fixerFor = await loadFixer(deps.db);
      lines.push(...csvLines(page.map((c) => (c.transcript ? { ...c, transcript: tidyTranscript(c.transcript, fixerFor({ agent: c.user.name, customer: c.contactName })) } : c))));
      if (page.length < take) break;
      const end = page.at(-1)!;
      last = { startedAt: end.startedAt, id: end.id };
    }
    await audit(req, "EXPORT", undefined, { rows: lines.length - 1, filters: { ...q, q: q.q ? "(search)" : undefined } });
    const stamp = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10); // IST date
    reply.header("content-type", "text/csv; charset=utf-8");
    reply.header("content-disposition", `attachment; filename="calls-${stamp}.csv"`);
    reply.header("cache-control", "private, no-store");
    return `${lines.join("\r\n")}\r\n`;
  });

  app.get("/api/calls/:id", { preHandler: requirePage(deps, "calls") }, async (req) => {
    const call = await deps.db.call.findFirst({
      where: { AND: [{ id: idParam(req) }, callScope(currentUser(req))] },
      include: {
        user: { select: { id: true, name: true, email: true } },
        transcript: {
          select: {
            text: true,
            language: true,
            provider: true,
            tag: true,
            segments: true,
            textEn: true,
            translationModel: true,
            summary: true,
            actionItems: true,
            sentiment: true,
            tags: true,
            speakerRoles: true,
            summaryModel: true,
          },
        },
        score: true,
      },
    });
    if (!call) throw new HttpError(404, "Not found");
    const open = await deps.db.job.groupBy({
      by: ["kind"],
      where: {
        callId: call.id,
        kind: { in: call.transcript ? ["translate", "summarize", "score"] : ["transcribe"] },
        status: { in: ["QUEUED", "RUNNING", "WAITING_BUDGET"] },
      },
      _count: true,
    });
    const pending = (kind: string) => open.some((g) => g.kind === kind);
    // AI on click (Settings > AI): what the call page offers. A clicked summary / score counts as on its way while the
    // call is still being transcribed or translated (it is queued right after).
    const aiSet = await getAiSettings(deps.db, deps.config);
    const before = pending("transcribe") || pending("translate");
    const summaryWorking = pending("summarize") || (!!call.summaryRequestedAt && before);
    // No score for this call (src/calls/scoreGate.ts: internal, too short, too unclear): no button, a line saying why.
    const why = (await whyNoScore(deps.db, [call.id])).get(call.id);
    const scoreWorking = !why && (pending("score") || (!!call.scoreRequestedAt && before));
    const ai = {
      onDemand: aiSet.onDemand, summaries: aiSet.summarize, scoring: aiSet.coaching && !why,
      noScore: aiSet.coaching && why ? await noScoreText(deps.db, why) : null,
      // Phones from before noScore.
      scoreTooShort: aiSet.coaching && why === "short" ? aiSet.scoreMinSeconds : null, transcribing: pending("transcribe"), summaryWorking, scoreWorking,
    };
    // Latest transcription job: why there is no transcript yet (budget wait, failure) in plain words on the page.
    // Latest transcription (no transcript yet) or summary (transcript without summary) job: the call page says why in
    // plain words (dashboard callStatus.ts noTranscriptReason / noSummaryReason).
    const lastJob = (kind: string) =>
      deps.db.job.findFirst({ where: { callId: call.id, kind }, orderBy: { createdAt: "desc" }, select: { status: true, lastError: true, runAfter: true } });
    const transcribeJob = call.transcript ? null : await lastJob("transcribe");
    const summaryJob = call.transcript && !call.transcript.summary ? await lastJob("summarize") : null;
    const contact = call.transcript && call.phoneE164 ? await deps.db.contact.findUnique({ where: { phoneE164: call.phoneE164 }, select: { name: true } }) : null;
    const tidied = call.transcript
      ? tidyTranscript(call.transcript, (await loadFixer(deps.db))({ agent: call.user.name, customer: contact?.name ?? call.contactName }))
      : null;
    const transcript = tidied
      ? { ...tidied, sameInEnglish: !!tidied.textEn && sameInEnglish(tidied.segments), translationPending: pending("translate"), summaryPending: summaryWorking }
      : null;
    // Between our own people there is no customer: no customer mood, and the other voice is a colleague.
    if (transcript && why === "internal") {
      transcript.sentiment = null;
      const roles = transcript.speakerRoles as { speaker: string; role: string }[] | null;
      if (Array.isArray(roles)) transcript.speakerRoles = roles.map((r) => (r?.role === "Customer" ? { ...r, role: "Colleague" } : r));
    }
    const crm = {
      enabled: !!deps.crm,
      status: call.crmStatus,
      module: call.crmRecordModule,
      recordId: call.crmRecordId,
      recordUrl: call.crmRecordModule && call.crmRecordId ? crmRecordUrl(deps.config.ZOHO_CRM_WEB_URL, call.crmRecordModule, call.crmRecordId) : null,
      syncedAt: call.crmSyncedAt,
      error: call.crmSyncError,
      attempts: call.crmAttempts,
    };
    const { crmStatus: _a, crmCallId: _b, crmNoteId: _c, crmRecordModule: _d, crmRecordId: _e, crmSyncedAt: _f, crmSyncError: _g, crmAttempts: _h, crmQueuedAt: _i, crmNextAttemptAt: _j, crmLockedUntil: _k, score: s, ...rest } = call;
    const score = s && !why
      ? {
          overall: s.overall,
          scriptAdherence: s.scriptAdherence,
          sentiment: s.sentiment,
          objections: s.objections,
          nextStep: s.nextStep,
          strengths: s.strengths,
          improvements: s.improvements,
          model: s.model,
          createdAt: s.createdAt,
        }
      : null;
    const [from] = await fromNumbers(deps.db, [call]);
    return { ...rest, ...from, transcript, crm, fileSize: call.fileSize?.toString() ?? null, bytesSaved: call.bytesSaved?.toString() ?? null, score, scorePending: scoreWorking, transcribeJob, summaryJob, ai, internal: why === "internal" };
  });

  /**
   * AI on click: "Summarise" / "Score this call" / "Transcribe" (an older call held for a tap) for a call this user may see. Pays only when nothing is made or on
   * its way; a call without a transcript is transcribed first (moved to the front of the queue).
   */
  for (const [path, kind] of [["summarize", "summary"], ["score", "score"], ["transcribe", "transcript"]] as const) {
    app.post(`/api/calls/:id/${path}`, anyone, async (req) => {
      const call = await deps.db.call.findFirst({ where: { AND: [{ id: idParam(req) }, callScope(currentUser(req))] }, select: { id: true } });
      if (!call) throw new HttpError(404, "Not found");
      const ai = await getAiSettings(deps.db, deps.config);
      if (kind === "summary" && !ai.summarize) throw new HttpError(409, "Summaries are off in Settings > AI.");
      if (kind === "score" && !ai.coaching) throw new HttpError(409, "Coaching is off in Settings > AI.");
      const r = await requestAi(deps.db, call.id, kind, { translate: ai.translate });
      req.log.info({ callId: call.id, kind, state: r.state, by: currentUser(req).id }, "AI on click");
      return r;
    });
  }

  /**
   * "This is a colleague" / "This is a customer" on a call: an admin or manager's word on its number, for all its calls.
   * Not for reps: it takes calls out of their coaching.
   */
  app.put("/api/calls/:id/internal", managers, async (req) => {
    const { internal } = z.object({ internal: z.boolean() }).parse(req.body);
    const call = await deps.db.call.findFirst({ where: { AND: [{ id: idParam(req) }, callScope(currentUser(req))] }, select: { id: true, phoneE164: true } });
    if (!call) throw new HttpError(404, "Not found");
    const key = phoneKey(call.phoneE164);
    if (!key) throw new HttpError(409, "This call has no full phone number.");
    const data = { internal, setById: currentUser(req).id };
    await deps.db.internalNumber.upsert({ where: { key }, create: { key, ...data }, update: data });
    invalidateSettings();
    await audit(req, "SETTINGS_CHANGE", call.id, { internalNumber: key.slice(-4), internal });
    return { internal };
  });

  /** Audio playback with HTTP Range support (seeking in the browser player). `?download=1` saves the file (audited). */
  app.get("/api/calls/:id/audio", anyone, async (req, reply) => {
    const call = await deps.db.call.findFirst({
      where: { AND: [{ id: idParam(req) }, callScope(currentUser(req))] },
      select: { id: true, filePath: true, mimeType: true },
    });
    if (!call?.filePath) throw new HttpError(404, "No audio");
    const size = await deps.storage.size(call.filePath);
    reply.header("accept-ranges", "bytes");
    reply.header("content-type", call.mimeType ?? "application/octet-stream");
    reply.header("cache-control", "private, no-store");
    const { download } = z.object({ download: z.enum(["1", "true"]).optional() }).parse(req.query);
    if (download) {
      const ext = call.filePath.slice(call.filePath.lastIndexOf(".")).replace(/[^.\w]/g, "");
      reply.header("content-disposition", `attachment; filename="call-${call.id}${ext}"`);
      audit(req, "DOWNLOAD", call.id);
      reply.header("content-length", size);
      return reply.send(deps.storage.read(call.filePath));
    }

    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : size - Number(m[2]);
      let end = m[1] && m[2] ? Number(m[2]) : size - 1;
      start = Math.max(0, start);
      end = Math.min(end, size - 1);
      if (start > end) return reply.code(416).header("content-range", `bytes */${size}`).send();
      // Browsers start playback with "bytes=0-"; seeks use later offsets.
      if (start === 0) audit(req, "PLAY", call.id);
      reply.code(206).header("content-range", `bytes ${start}-${end}/${size}`).header("content-length", end - start + 1);
      return reply.send(deps.storage.read(call.filePath, { start, end }));
    }
    audit(req, "PLAY", call.id);
    reply.header("content-length", size);
    return reply.send(deps.storage.read(call.filePath));
  });

  app.delete("/api/calls/:id", admins, async (req, reply) => {
    const call = await deps.db.call.findUnique({ where: { id: idParam(req) } });
    if (!call) throw new HttpError(404, "Not found");
    if (call.filePath) await deps.storage.remove(call.filePath);
    await deps.db.call.delete({ where: { id: call.id } });
    await audit(req, "DELETE", undefined, { callId: call.id, userId: call.userId, startedAt: call.startedAt });
    return reply.code(204).send();
  });

  /** Transcribe again: for a call whose transcription gave up after its retries. */
  app.post("/api/calls/:id/retranscribe", admins, async (req) => {
    const id = idParam(req);
    if (!(await retryTranscription(deps.db, id))) throw new HttpError(409, "Only a failed call that still has its recording can be transcribed again");
    await audit(req, "SETTINGS_CHANGE", id, { retranscribe: true });
    return { ok: true };
  });

  // ---- Users & devices --------------------------------------------------

  app.get("/api/users", managers, async (req) => {
    // A department manager used to get every user, phone and browser sign-in in the company from these three
    // routes; they see their own department only (the same rule as the calls list).
    const users = await deps.db.user.findMany({
      where: repUserScope(currentUser(req)),
      orderBy: { email: "asc" },
      include: { _count: { select: { calls: true } } },
    });
    return users.map(({ googleSub: _s, ...u }) => u);
  });

  /**
   * One spelling per department: a typed name that matches an existing department ignoring spaces and capitals
   * ("CFO2", "cfo 2 ") becomes that department's name ("CFO 2"), so a typo can't make a second department.
   */
  const sameDept = async (team: string | null | undefined): Promise<string | null | undefined> => {
    if (team === undefined || team === null) return team;
    const t = team.trim().replace(/\s+/g, " ");
    if (!t) return null;
    const key = (v: string) => v.toLowerCase().replace(/\s+/g, "");
    const teams = await deps.db.user.findMany({ where: { team: { not: null } }, distinct: ["team"], select: { team: true } });
    return teams.map((x) => x.team!).find((x) => key(x) === key(t)) ?? t;
  };

  app.post("/api/users", admins, async (req, reply) => {
    const body = UserBody.parse(req.body);
    body.team = (await sameDept(body.team)) ?? undefined;
    const exists = await deps.db.user.findUnique({ where: { email: body.email } });
    if (exists) throw new HttpError(409, "User already exists");
    if (await deps.db.blockedEmail.findUnique({ where: { email: body.email } })) throw new HttpError(409, "This email is blocked; unblock it first");
    const user = await deps.db.user.create({ data: { ...body, name: body.name ?? null, team: body.team ?? null } });
    await audit(req, "USER_CHANGE", undefined, { created: user.email, role: user.role });
    return reply.code(201).send(user);
  });

  app.patch("/api/users/:id", admins, async (req) => {
    const id = idParam(req);
    const body = UserPatch.parse(req.body);
    body.team = await sameDept(body.team);
    if (id === currentUser(req).id && (body.active === false || (body.role && body.role !== "ADMIN"))) {
      throw new HttpError(400, "You can't demote or deactivate yourself");
    }
    const before = await deps.db.user.findUnique({ where: { id } });
    if (!before) throw new HttpError(404, "User not found");
    const me = currentUser(req);
    // Super admins: only another super admin can change one, or make someone one.
    if (!me.superAdmin && (before.superAdmin || body.superAdmin !== undefined)) {
      throw new HttpError(403, "Only a super admin can change a super admin");
    }
    if (body.superAdmin === false && id === me.id) throw new HttpError(400, "You can't remove your own super admin");
    if (body.superAdmin && (body.role ?? before.role) !== "ADMIN") throw new HttpError(400, "A super admin must be an admin");
    const role = body.role ?? before.role;
    const team = body.team !== undefined ? body.team : before.team;
    if (body.isHead && (role !== "MANAGER" || !team)) throw new HttpError(400, "Only a manager in a department can be its head");
    if (body.managerId) {
      if (body.managerId === id) throw new HttpError(400, "Someone can't report to themselves");
      const m = await deps.db.user.findUnique({ where: { id: body.managerId } });
      if (!m || !m.active || m.role !== "MANAGER" || !team || m.team !== team) throw new HttpError(400, "The manager must be a manager in the same department");
    }
    const user = await deps.db.$transaction(async (tx) => {
      // One head per department: a new head moves the old one down to manager.
      if (body.isHead && team) await tx.user.updateMany({ where: { team, isHead: true, id: { not: id } }, data: { isHead: false } });
      const updated = await tx.user.update({
        where: { id },
        data: {
          ...body,
          // Only a MANAGER with a team can be head; only a member (AGENT) reports to a manager.
          // A head moved to another department isn't its head (it already has one): unless made head here.
          ...(role !== "MANAGER" || !team || (team !== before.team && !body.isHead) ? { isHead: false } : {}),
          // Stops being an admin: no longer a super admin either.
          ...(role !== "ADMIN" ? { superAdmin: false } : {}),
          ...(role !== "AGENT" || (body.team !== undefined && body.team !== before.team && body.managerId === undefined) ? { managerId: null } : {}),
        },
      });
      // People who reported to this user lose that link when it stops being a manager of their department.
      if (updated.role !== "MANAGER" || updated.team !== before.team || !updated.active) {
        await tx.user.updateMany({
          where: { managerId: id, ...(updated.role === "MANAGER" && updated.active && updated.team ? { NOT: { team: updated.team } } : {}) },
          data: { managerId: null },
        });
      }
      return updated;
    });
    if (body.active === false) {
      // Deactivation kills app sessions right away.
      const devices = await deps.db.device.findMany({ where: { userId: id, revokedAt: null } });
      for (const d of devices) await deps.tokens.revokeDevice(d.id);
    }
    const { targetCallsPerDay, targetTalkMinPerDay, ...rest } = body;
    if (targetCallsPerDay !== undefined || targetTalkMinPerDay !== undefined) {
      await audit(req, "TARGET_CHANGE", undefined, { userId: id, targetCallsPerDay, targetTalkMinPerDay });
    }
    if (Object.keys(rest).length > 0) await audit(req, "USER_CHANGE", undefined, { userId: id, ...rest });
    return user;
  });

  // ---- Blocked emails (admin): never allowed to sign in, account or not --------------------------------------

  app.get("/api/blocked-emails", admins, async () => {
    const rows = await deps.db.blockedEmail.findMany({ orderBy: { createdAt: "desc" } });
    const by = await deps.db.user.findMany({
      where: { id: { in: rows.map((r) => r.blockedById).filter((x): x is string => !!x) } },
      select: { id: true, name: true, email: true },
    });
    const users = await deps.db.user.findMany({ where: { email: { in: rows.map((r) => r.email) } }, select: { id: true, email: true, name: true } });
    return rows.map((r) => ({
      email: r.email,
      reason: r.reason,
      createdAt: r.createdAt,
      blockedBy: by.find((u) => u.id === r.blockedById) ?? null,
      user: users.find((u) => u.email === r.email) ?? null,
    }));
  });

  app.post("/api/blocked-emails", admins, async (req, reply) => {
    const body = z
      .object({ email: z.email().transform((e) => e.trim().toLowerCase()), reason: z.string().trim().max(300).optional() })
      .parse(req.body);
    if (body.email === currentUser(req).email) throw new HttpError(400, "You can't block yourself");
    if (!currentUser(req).superAdmin && (await deps.db.user.findFirst({ where: { email: body.email, superAdmin: true }, select: { id: true } }))) {
      throw new HttpError(403, "Only a super admin can block a super admin");
    }
    await deps.db.blockedEmail.upsert({
      where: { email: body.email },
      create: { email: body.email, reason: body.reason || null, blockedById: currentUser(req).id },
      update: { reason: body.reason || null },
    });
    // An existing account is deactivated too: signed out of every phone and the dashboard right away.
    const user = await deps.db.user.findUnique({ where: { email: body.email }, select: { id: true, active: true } });
    if (user?.active) {
      await deps.db.user.update({ where: { id: user.id }, data: { active: false } });
      const devices = await deps.db.device.findMany({ where: { userId: user.id, revokedAt: null } });
      for (const d of devices) await deps.tokens.revokeDevice(d.id);
    }
    await audit(req, "USER_CHANGE", undefined, { blocked: body.email, reason: body.reason ?? null });
    return reply.code(201).send({ email: body.email });
  });

  app.delete<{ Params: { email: string } }>("/api/blocked-emails/:email", admins, async (req, reply) => {
    const email = z.email().parse(decodeURIComponent(req.params.email).trim().toLowerCase());
    const { count } = await deps.db.blockedEmail.deleteMany({ where: { email } });
    if (count === 0) throw new HttpError(404, "Not blocked");
    // Unblocking lets an existing account sign in again.
    await deps.db.user.updateMany({ where: { email }, data: { active: true } });
    await audit(req, "USER_CHANGE", undefined, { unblocked: email });
    return reply.code(204).send();
  });

  app.get("/api/devices", { preHandler: requirePage(deps, "health", ["ADMIN", "MANAGER"]) }, async (req) => {
    const now = new Date();
    const { recording, flagWaiting } = await getCallingSettings(deps.db);
    const devices = await deps.db.device.findMany({
      where: { user: repUserScope(currentUser(req)) },
      orderBy: { lastSeenAt: { sort: "desc", nulls: "last" } },
      include: { user: { select: { id: true, name: true, email: true } }, sims: { orderBy: { slot: "asc" } } },
    });
    const { latestApp } = await getSettings(deps.db);
    const latest = latestApp ? { versionCode: latestApp.versionCode, versionName: latestApp.versionName } : null;
    // Phones that loaded their Today tiles today: what the server had for that user at that moment.
    const shown = new Map<string, Date>();
    for (const d of devices) {
      const at = d.revokedAt ? null : shownToday(readDiag(d.diag), now);
      if (at) shown.set(d.id, at);
    }
    const arrived = await callArrivals(deps.db, [...new Set(devices.filter((d) => shown.has(d.id)).map((d) => d.userId))], now);
    return devices.map(({ sims, ...d }) => ({
      ...d,
      problems: d.revokedAt
        ? []
        : phoneProblems(d, {
            now,
            latest,
            flagWaiting,
            serverCallsAtShown: shown.has(d.id) ? countBefore(arrived.get(d.userId) ?? [], shown.get(d.id)!) : null,
          }),
      sims: sims.map((x) => ({
        key: x.simKey, slot: x.slot, carrier: x.carrier, number: x.number, numberSetBy: x.numberSetBy,
        firstSeenAt: x.firstSeenAt, lastSeenAt: x.lastSeenAt, isNew: isNewSim(x, d.simsReportedAt),
      })),
      freeBytes: d.freeBytes?.toString() ?? null,
      // Derived flags (additive) so the dashboard and the app show the same warnings.
      standbyBucketName: bucketName(d.standbyBucket),
      throttled: isThrottled(d),
      callsWithoutRecordings: callsWithoutRecordings(d, now, recording),
      fewRecordings: fewRecordings(d, now, recording),
    }));
  });

  /** Admin sets or corrects the number of a SIM; the rep can't change it after this. null clears it. */
  // A super admin's phones and sign-ins: only another super admin may change or sign them out.
  const guardSuper = async (req: FastifyRequest, owner: { superAdmin: boolean } | null | undefined) => {
    if (owner?.superAdmin && !currentUser(req).superAdmin) throw new HttpError(403, "Only a super admin can change a super admin");
  };

  app.put("/api/devices/:id/sims", admins, async (req, reply) => {
    const id = idParam(req);
    await guardSuper(req, (await deps.db.device.findUnique({ where: { id }, select: { user: { select: { superAdmin: true } } } }))?.user);
    const body = z.object({ simKey: z.string().min(1).max(100), number: z.string().max(40).nullable() }).parse(req.body);
    if (!(await deps.db.deviceSim.findUnique({ where: { deviceId_simKey: { deviceId: id, simKey: body.simKey } } }))) {
      throw new HttpError(404, "SIM not found");
    }
    if (!(await setSimNumber(deps.db, id, body.simKey, body.number, "ADMIN", deps.config.DEFAULT_PHONE_REGION))) {
      throw new HttpError(400, "That doesn't look like a phone number");
    }
    await audit(req, "SETTINGS_CHANGE", undefined, { change: "sim_number", deviceId: id, simKey: body.simKey, number: body.number });
    return reply.code(204).send();
  });

  app.post("/api/devices/:id/revoke", admins, async (req, reply) => {
    const id = idParam(req);
    await guardSuper(req, (await deps.db.device.findUnique({ where: { id }, select: { user: { select: { superAdmin: true } } } }))?.user);
    if (!(await deps.tokens.revokeDevice(id))) throw new HttpError(404, "Device not found");
    await audit(req, "DEVICE_REVOKE", undefined, { deviceId: id });
    return reply.code(204).send();
  });

  /** Computers signed in to the dashboard (Windows app and browsers): in use in the last 30 days, or revoked this week. */
  app.get("/api/web-sessions", managers, async (req) => {
    const day = 24 * 3600 * 1000;
    const rows = await deps.db.webSession.findMany({
      where: {
        user: repUserScope(currentUser(req)),
        OR: [
          { revokedAt: null, lastSeenAt: { gte: new Date(Date.now() - 30 * day) } },
          { revokedAt: { gte: new Date(Date.now() - 7 * day) } },
        ],
      },
      orderBy: { lastSeenAt: "desc" },
      include: { user: { select: { id: true, name: true, email: true } } },
      take: 500,
    });
    return { items: rows };
  });

  app.post("/api/web-sessions/:id/revoke", admins, async (req, reply) => {
    const id = idParam(req);
    await guardSuper(req, (await deps.db.webSession.findUnique({ where: { id }, select: { user: { select: { superAdmin: true } } } }))?.user);
    const { count } = await deps.db.webSession.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } });
    if (!count) throw new HttpError(404, "Sign-in not found");
    await audit(req, "DEVICE_REVOKE", undefined, { webSessionId: id });
    return reply.code(204).send();
  });

  // ---- Settings & health ------------------------------------------------

  app.get("/api/settings", admins, async () => ({ ...(await getSettings(deps.db)), lead: { ...(await getLeadSettings(deps.db)), leadStatuses: LEAD_STATUSES } }));

  /** Lead Status choices and allowed tags, for anyone editing a contact. */
  app.get("/api/lead-options", anyone, async () => ({ leadStatuses: LEAD_STATUSES, allowedTags: (await getLeadSettings(deps.db)).allowedTags }));

  /** Admin: the tags reps may put on contacts (whole list; add / remove in the dashboard). */
  app.put("/api/settings/lead-tags", admins, async (req) => {
    const body = LeadSettings.parse(req.body);
    const saved = await saveLeadSettings(deps.db, body);
    await audit(req, "SETTINGS_CHANGE", undefined, { leadTags: saved.allowedTags });
    return saved;
  });

  /** Queues English translation for every transcript that doesn't have one yet. */
  app.post("/api/admin/translate-backfill", admins, async (req) => {
    const queued = await queueTranslationBackfill(deps.db);
    req.log.info({ queued, by: currentUser(req).id }, "translate backfill queued");
    return { queued };
  });

  /** Queues an AI summary for every transcript that doesn't have one yet (counts toward the Claude cap). */
  app.post("/api/admin/summarize-backfill", admins, async (req) => {
    const queued = await queueSummaryBackfill(deps.db, await getAiSettings(deps.db, deps.config));
    req.log.info({ queued, by: currentUser(req).id }, "summary backfill queued");
    return { queued };
  });

  /** Queues compression of large transcribed recordings, oldest first; `limit` (e.g. 5) for a trial run. */
  app.post("/api/admin/compress-backfill", admins, async (req) => {
    const { limit } = z.object({ limit: z.number().int().min(1).max(100_000).optional() }).parse(req.body ?? {});
    const queued = await queueCompressionBackfill(deps.db, limit);
    req.log.info({ queued, limit, by: currentUser(req).id }, "compress backfill queued");
    return { queued };
  });

  app.get("/api/compression", managers, async () => compressionStats(deps.db));

  /** Posts a test message to the Zoho Cliq channel (bypasses dedupe). */
  app.post("/api/admin/test-alert", admins, async (req) => {
    const url = (await getAlertSettings(deps.db, deps.config, { fresh: true })).cliqWebhookUrl;
    if (!url) throw new HttpError(409, "Alerts are off: add a Cliq channel link in Settings > Alerts");
    const by = currentUser(req);
    const ok = await cliqSender(url, (m) => req.log.warn(m))(`Test alert from UIC Dialer, sent by ${by.name ?? by.email}.`);
    if (!ok) throw new HttpError(502, "Zoho Cliq did not accept the message; check the channel link in Settings > Alerts");
    return { sent: true };
  });

  // ---- Zoho CRM sync ----------------------------------------------------

  app.get("/api/crm", managers, async () => crmStats(deps.db, !!deps.crm, deps.crmLoop?.health));

  /** Re-sends one call to Zoho now (updates its Call + Note, or links it if it was "no match"). */
  app.post("/api/admin/crm/resync/:id", admins, async (req) => {
    if (!deps.crm) throw new HttpError(409, "Zoho CRM sync is off: ZOHO_REFRESH_TOKEN is not set on the server");
    const id = idParam(req);
    const call = await deps.db.call.findUnique({ where: { id }, select: { status: true, via: true } });
    if (!call) throw new HttpError(404, "Not found");
    // Same calls the sync loop sends: transcribed ones, and calls placed from UIC (laptop / app) even without a recording.
    if (call.status !== "TRANSCRIBED" && call.via !== "LAPTOP" && call.via !== "APP") {
      throw new HttpError(409, "Only transcribed calls, or calls placed from UIC, sync to Zoho CRM");
    }
    const r = await deps.crm.resync(id);
    await audit(req, "CRM_SYNC", id, { resync: r.status });
    if (r.status === "BUSY") throw new HttpError(409, "This call is being synced right now; try again in a minute");
    const after = await deps.db.call.findUnique({ where: { id }, select: { crmSyncError: true } });
    return { status: r.status, error: r.error ?? after?.crmSyncError ?? null };
  });

  /** Queues the last 30 days of transcribed calls that aren't in Zoho yet; the sync loop works through them. */
  app.post("/api/admin/crm/backfill", admins, async (req) => {
    if (!deps.crm) throw new HttpError(409, "Zoho CRM sync is off: ZOHO_REFRESH_TOKEN is not set on the server");
    const queued = await deps.crm.queueBackfill();
    await audit(req, "CRM_SYNC", undefined, { backfillDays: 30, queued });
    return { queued };
  });

  app.get("/api/translation/usage", managers, async () => translationUsage(deps.db));

  /** Claude monthly cap. Raising the cap lets QUEUED translate jobs run on the next claim. */
  app.put("/api/settings/costs", admins, async (req) => {
    const patch = CostSettings.partial().parse(req.body);
    const current = await getCostSettings(deps.db);
    await saveCostSettings(deps.db, { ...current, ...patch });
    req.log.info({ patch, by: currentUser(req).id }, "cost settings changed");
    await audit(req, "SETTINGS_CHANGE", undefined, { costs: patch });
    return translationUsage(deps.db);
  });

  // ---- Privacy: retention, PII masking, client list, audit log ------------

  app.get("/api/settings/privacy", admins, async () => getPrivacySettings(deps.db));

  /** Retention (null = keep forever) and PII masking. Both default off. */
  app.put("/api/settings/privacy", admins, async (req) => {
    const patch = PrivacySettings.partial().parse(req.body);
    const current = await getPrivacySettings(deps.db);
    const next = { ...current, ...patch };
    // Days is the one source of truth once written (the dashboard edits days only; months stays for old apps).
    if (patch.retentionDays != null) next.retentionMonths = null;
    await savePrivacySettings(deps.db, next);
    await audit(req, "SETTINGS_CHANGE", undefined, { privacy: patch });
    return next;
  });

  app.get("/api/client-numbers", admins, async () => {
    const rows = await deps.db.clientNumber.findMany({ orderBy: { createdAt: "desc" }, select: { id: true, raw: true, label: true, createdAt: true } });
    return { items: rows, count: rows.length };
  });

  app.post("/api/client-numbers", admins, async (req, reply) => {
    const body = ClientNumberBody.parse(req.body);
    const key = numberKey(body.number);
    if (key.length < MIN_KEY_DIGITS) throw new HttpError(400, `Enter a phone number with at least ${MIN_KEY_DIGITS} digits`);
    const row = { key, raw: body.number, label: body.label || null };
    const exists = await deps.db.clientNumber.findUnique({ where: { key: row.key } });
    if (exists) throw new HttpError(409, `Already on the client list as ${exists.raw}`);
    if ((await deps.db.clientNumber.count()) >= MAX_CLIENT_NUMBERS) throw new HttpError(409, "Client list is full");
    const created = await deps.db.clientNumber.create({ data: row, select: { id: true, raw: true, label: true, createdAt: true } });
    invalidateNumberBuckets();
    await audit(req, "CLIENT_LIST_CHANGE", undefined, { added: 1 });
    return reply.code(201).send(created);
  });

  /** CSV import: one number per line, optional label after the first comma. Existing numbers are kept. */
  app.post("/api/client-numbers/import", { ...admins, bodyLimit: 10 * 1024 * 1024 }, async (req) => {
    const { csv } = z.object({ csv: z.string().max(10 * 1024 * 1024) }).parse(req.body);
    const { rows, rejected } = parseClientCsv(csv);
    if ((await deps.db.clientNumber.count()) + rows.length > MAX_CLIENT_NUMBERS) throw new HttpError(409, "Client list would be too large");
    const r = await importClientNumbers(deps.db, rows);
    invalidateNumberBuckets();
    await audit(req, "CLIENT_LIST_CHANGE", undefined, { imported: r.added, updated: r.updated, rejected: rejected.length });
    return { ...r, rejected: rejected.length, rejectedSample: rejected.slice(0, 10) };
  });

  app.delete("/api/client-numbers/:id", admins, async (req, reply) => {
    const id = idParam(req);
    const r = await deps.db.clientNumber.deleteMany({ where: { id } });
    invalidateNumberBuckets();
    if (r.count === 0) throw new HttpError(404, "Not found");
    await audit(req, "CLIENT_LIST_CHANGE", undefined, { removed: 1 });
    return reply.code(204).send();
  });

  /** Is this number on the client list? (admin check from the dashboard / app). */
  app.get("/api/client-numbers/check", admins, async (req) => {
    const { number } = z.object({ number: z.string().max(40) }).parse(req.query);
    const key = numberKey(number);
    return { onList: key.length > 0 && !!(await deps.db.clientNumber.findUnique({ where: { key } })) };
  });

  /** Newest first, keyset-paged. Admin only. */
  app.get("/api/audit", { preHandler: requirePage(deps, "audit") }, async (req) => {
    const q = AuditQuery.parse(req.query);
    const v2 = Number(q.v ?? "1") >= 2;
    const rows = await deps.db.auditLog.findMany({
      where: { action: q.action ?? (v2 ? undefined : { notIn: [...V2_AUDIT_ACTIONS] }), userId: q.userId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
      include: { user: { select: { id: true, name: true, email: true } } },
    });
    const more = rows.length > q.limit;
    const items = more ? rows.slice(0, q.limit) : rows;
    return { items, nextCursor: more ? items.at(-1)?.id : null };
  });

  app.put("/api/settings/device-config", admins, async (req) => {
    // Keep the legacy update floor (no longer edited here; updates are required automatically, see updateState).
    const { deviceConfig: cur } = await getSettings(deps.db);
    // Callback / reminder / recording fields belong to Settings > Calling and Phones: not stored here.
    const deviceConfig = withoutCallingKeys(
      DeviceConfig.parse({ ...withoutCallingKeys(req.body as object), minVersionCode: cur.minVersionCode }),
    );
    // Blank lines and repeats dropped. An empty list is allowed: phones then use their built-in folder list.
    deviceConfig.recorderFolders = [...new Set(deviceConfig.recorderFolders.map((f) => f.trim()).filter(Boolean))];
    await deps.db.setting.upsert({ where: { id: 1 }, create: { id: 1, deviceConfig }, update: { deviceConfig } });
    await audit(req, "SETTINGS_CHANGE", undefined, { deviceConfig });
    return (await getSettings(deps.db)).deviceConfig;
  });

  app.get("/api/stats", { preHandler: requirePage(deps, "health", ["ADMIN", "MANAGER"]) }, async () => {
    const alertSettings = await getAlertSettings(deps.db, deps.config);
    const [byStatus, queue, disk, staleDevices, fireflies, rates, translation, compression] = await Promise.all([
      deps.db.call.groupBy({ by: ["status"], _count: true }),
      deps.db.job.groupBy({ by: ["status"], _count: true }),
      deps.storage.diskUsage(),
      deps.db.device.count({ where: { revokedAt: null, lastSeenAt: { lt: new Date(Date.now() - 24 * 3600_000) } } }),
      firefliesUsage(deps.db),
      throughput(deps.db),
      translationUsage(deps.db),
      compressionStats(deps.db),
    ]);
    return {
      calls: Object.fromEntries(byStatus.map((r) => [r.status, r._count])),
      jobs: Object.fromEntries(queue.map((r) => [r.status, r._count])),
      disk: { ...disk, usedPct: Math.round((1 - disk.freeBytes / disk.totalBytes) * 100) },
      staleDevices,
      // Throughput + backlog ETA (additive).
      throughput: rates,
      alertsEnabled: !!activeCliqUrl(alertSettings),
      // Claude translation spend vs. its monthly cap (additive).
      translation: {
        month: translation.month,
        spentUsd: translation.spentUsd,
        budgetUsd: translation.budgetUsd,
        pct: translation.pct,
        capped: translation.capped,
      },
      // Disk freed by re-encoding old recordings (additive).
      compression,
      // Banner state for the dashboard / app (additive).
      fireflies: {
        month: fireflies.month,
        pct: fireflies.pct,
        thresholds: fireflies.thresholds,
        blocked: fireflies.blocked,
        lastError: fireflies.lastError,
        backlogGateReached: fireflies.backlogSent >= fireflies.approvedBacklogCount,
        waitingBudgetJobs: fireflies.waitingBudgetJobs,
      },
    };
  });
}
