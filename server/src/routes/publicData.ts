import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireApiKey, type ApiCaller } from "../auth/apiKey.js";
import { HttpError, type Deps } from "../context.js";
import type { AuditAction, Prisma } from "../generated/prisma/client.js";
import { toE164 } from "../phone.js";
import { activityDto, addActivity, contactDtoOf, contactDtos, contactInclude, outcomeDefSelect } from "../activity/service.js";
import { FollowUpPatch, patchTask } from "../activity/followups.js";
import { LeadFields, leadUpdate } from "../leads/tags.js";
import type { Endpoint } from "./publicApi.js";

/**
 * Phase 2 of the public API: reading contacts, calls, recordings and activity, and a few safe writes.
 * Under /v1/data/ because the phone app already uses /v1/contacts, /v1/activities and /v1/followups.
 * A key sees the whole organisation's data (an admin chose what it may do). Nothing here deletes anything.
 */

const ID = z.uuid({ message: "Not a valid id" });
const Limit = z.coerce.number().int().min(1).max(200).default(50);
const Since = z.iso.datetime({ offset: true, message: "Use an ISO date-time, e.g. 2026-12-01T00:00:00Z" }).optional();

const page = <T extends { id: string }>(rows: T[], limit: number) => {
  const more = rows.length > limit;
  const data = more ? rows.slice(0, limit) : rows;
  return { data, nextCursor: more ? data.at(-1)!.id : null };
};
const cursorArgs = (cursor: string | undefined): { cursor?: { id: string }; skip?: number } => (cursor ? { cursor: { id: cursor }, skip: 1 } : {});

/** Audit with the key as the actor (an API key isn't a user). */
async function auditKey(deps: Deps, req: FastifyRequest, action: AuditAction, detail: object, callId?: string) {
  const c = req.apiCaller!;
  await deps.db.auditLog
    .create({ data: { userId: null, action, callId: callId ?? null, ip: req.ip, detail: { ...detail, apiKey: { id: c.id, name: c.name, prefix: c.prefix } } } })
    .catch((err: unknown) => req.log.error({ err }, "audit write failed"));
}

/** The rep a write is done as: the `repEmail` given, or the admin who connected the app. */
async function actingRep(deps: Deps, caller: ApiCaller, repEmail: string | undefined): Promise<string> {
  if (repEmail) {
    const u = await deps.db.user.findUnique({ where: { email: repEmail.toLowerCase() }, select: { id: true, active: true } });
    if (!u?.active) throw new HttpError(400, `No active user ${repEmail}`, "INVALID_REQUEST");
    return u.id;
  }
  const key = caller.legacy ? null : await deps.db.apiKey.findUnique({ where: { id: caller.id }, select: { createdById: true } });
  const u = key?.createdById ? await deps.db.user.findUnique({ where: { id: key.createdById }, select: { id: true, active: true } }) : null;
  if (!u?.active) throw new HttpError(400, "Say which rep this is for with repEmail", "INVALID_REQUEST");
  return u.id;
}

const callSelect = {
  id: true,
  phoneE164: true,
  contactName: true,
  direction: true,
  startedAt: true,
  durationS: true,
  status: true,
  filePath: true,
  audioDeletedAt: true,
  via: true,
  user: { select: { id: true, name: true, email: true } },
  transcript: { select: { summary: true, sentiment: true, tag: true } },
} satisfies Prisma.CallSelect;
type CallRow = Prisma.CallGetPayload<{ select: typeof callSelect }>;

function callDto(c: CallRow) {
  return {
    id: c.id,
    phone: c.phoneE164,
    contactName: c.contactName,
    direction: c.direction,
    startedAt: c.startedAt,
    durationSec: c.durationS,
    status: c.status,
    rep: c.user,
    via: c.via,
    hasRecording: !!c.filePath,
    recordingDeletedAt: c.audioDeletedAt,
    summary: c.transcript?.summary ?? null,
    sentiment: c.transcript?.sentiment ?? null,
    junk: c.transcript?.tag ?? null,
  };
}

const ContactsQuery = z.object({
  phone: z.string().trim().max(40).optional(),
  updatedSince: Since,
  cursor: ID.optional(),
  limit: Limit,
});
const ContactPatch = z
  .object({
    name: z.string().trim().max(200).nullable().optional(),
    company: z.string().trim().max(200).nullable().optional(),
    city: z.string().trim().max(200).nullable().optional(),
    nextFollowUpAt: z.iso.datetime({ offset: true }).nullable().optional(),
    ...LeadFields,
  })
  .strict();
const NoteBody = z.object({
  note: z.string().trim().min(1, "Write the note").max(2000),
  followUpAt: z.iso.datetime({ offset: true }).optional(),
  repEmail: z.email().optional(),
});
const CallsQuery = z.object({
  since: Since,
  contactId: ID.optional(),
  repEmail: z.email().optional(),
  phone: z.string().trim().max(40).optional(),
  cursor: ID.optional(),
  limit: Limit,
});
const ActivitiesQuery = z.object({ since: Since, contactId: ID.optional(), cursor: ID.optional(), limit: Limit });
const CloseBody = z.object({ action: z.enum(["done", "dismiss"]).default("done") });

const blank = (v: string | null | undefined) => (v === undefined ? undefined : v ? v : null);

export const DATA_ENDPOINTS: Endpoint[] = [
  {
    method: "GET",
    path: "/v1/data/contacts",
    summary: "List contacts",
    description: "Newest activity first. Find one by `phone` (any format), or get those changed since `updatedSince` to keep another system in step.",
    scope: "contacts:read",
    query: [
      { name: "phone", description: "a phone number", example: "+919876543210" },
      { name: "updatedSince", description: "ISO date-time", example: "2026-12-01T00:00:00Z" },
      { name: "cursor", description: "nextCursor from the last page", example: "" },
      { name: "limit", description: "1-200, default 50", example: "50" },
    ],
    response: { data: [{ id: "0193…", phoneE164: "+919876543210", name: "Asha Rao", company: "Rao Traders", status: "INTERESTED", leadStatus: "Qualified", tags: ["GST"], owner: { id: "0193…", name: "Ravi", email: "ravi@…" }, dnc: null }], nextCursor: null },
  },
  {
    method: "GET",
    path: "/v1/data/contacts/{id}",
    summary: "One contact",
    description: "The contact with its owner, lead status, tags and do-not-call state.",
    scope: "contacts:read",
    response: { id: "0193…", phoneE164: "+919876543210", name: "Asha Rao", leadStatus: "Qualified", tags: ["GST"] },
  },
  {
    method: "PATCH",
    path: "/v1/data/contacts/{id}",
    summary: "Update a contact",
    description: "Send only what changes: name, company, city, nextFollowUpAt, leadStatus, tags (null clears). Lead status and tags go to Zoho as usual. Tags must be on Settings' allowed list.",
    scope: "contacts:write",
    body: { description: "Fields to change", example: { leadStatus: "Qualified", tags: ["GST"], city: "Pune" } },
    response: { id: "0193…", leadStatus: "Qualified", tags: ["GST"], city: "Pune" },
  },
  {
    method: "POST",
    path: "/v1/data/contacts/{id}/notes",
    summary: "Add a note",
    description: "Shows on the contact's timeline. Written as `repEmail` if given, else as the admin who connected the app.",
    scope: "contacts:write",
    status: 201,
    body: { description: "The note", example: { note: "Asked for the GST quote by mail", repEmail: "ravi@usaindiacfo.com" } },
    response: { id: "0193…", type: "NOTE", note: "Asked for the GST quote by mail", occurredAt: "2026-12-19T10:00:00.000Z" },
  },
  {
    method: "GET",
    path: "/v1/data/calls",
    summary: "List calls",
    description: "Newest first, with the AI summary when there is one. Filter by `since`, `contactId`, `phone` or `repEmail`.",
    scope: "calls:read",
    query: [
      { name: "since", description: "ISO date-time", example: "2026-12-01T00:00:00Z" },
      { name: "repEmail", description: "only this rep's calls", example: "" },
      { name: "cursor", description: "nextCursor from the last page", example: "" },
    ],
    response: { data: [{ id: "0193…", phone: "+919876543210", direction: "OUTGOING", startedAt: "2026-12-19T10:00:00.000Z", durationSec: 182, rep: { id: "0193…", name: "Ravi" }, hasRecording: true, summary: "Wants a GST quote" }], nextCursor: null },
  },
  {
    method: "GET",
    path: "/v1/data/calls/{id}",
    summary: "One call, with transcript",
    description: "The call with its transcript (and English version), summary, action items and coaching score when they exist.",
    scope: "calls:read",
    response: { id: "0193…", transcript: { text: "…", textEn: "…", language: "hi" }, summary: "…", actionItems: ["Send quote"], score: { overall: 78 } },
  },
  {
    method: "GET",
    path: "/v1/data/calls/{id}/recording",
    summary: "Download the recording",
    description: "The audio file (supports Range). 404 when the call has no recording or it was deleted by the retention rules. Every download is in the audit log.",
    scope: "recordings:read",
    binary: true,
    response: {},
  },
  {
    method: "GET",
    path: "/v1/data/activities",
    summary: "List activities",
    description: "Calls logged, WhatsApp messages and notes, newest first, with the outcome picked.",
    scope: "activities:read",
    query: [
      { name: "since", description: "ISO date-time", example: "2026-12-01T00:00:00Z" },
      { name: "contactId", description: "only this contact", example: "" },
    ],
    response: { data: [{ id: "0193…", contactId: "0193…", type: "CALL", outcome: "INTERESTED", outcomeLabel: "Interested", note: "…", occurredAt: "2026-12-19T10:00:00.000Z", rep: { id: "0193…", name: "Ravi" } }], nextCursor: null },
  },
  {
    method: "POST",
    path: "/v1/data/followups/{id}/close",
    summary: "Close a follow-up task",
    description: "Marks a rep's follow-up task (missed call or new lead) done, or dismissed with `action: \"dismiss\"`. Closing it again is safe.",
    scope: "followups:write",
    body: { description: "Optional", example: { action: "done" }, optional: true },
    response: { taskId: "0193…", state: "DONE" },
  },
];

export async function publicDataRoutes(app: FastifyInstance, deps: Deps) {
  const region = deps.config.DEFAULT_PHONE_REGION;
  const phoneOf = (raw: string) => {
    const e164 = toE164(raw, region);
    if (!e164) throw new HttpError(400, `Not a phone number: ${raw}`, "INVALID_REQUEST");
    return e164;
  };
  const idOf = (req: FastifyRequest) => ID.parse((req.params as { id: string }).id);
  const findContact = async (id: string) => {
    const c = await deps.db.contact.findUnique({ where: { id }, include: contactInclude });
    if (!c) throw new HttpError(404, "Contact not found", "NOT_FOUND");
    return c;
  };

  // ---- Contacts --------------------------------------------------------------------------------------------------
  app.get("/v1/data/contacts", { preHandler: requireApiKey(deps, "contacts:read") }, async (req) => {
    const q = ContactsQuery.parse(req.query);
    const where: Prisma.ContactWhereInput = {
      ...(q.phone ? { phoneE164: phoneOf(q.phone) } : {}),
      ...(q.updatedSince ? { updatedAt: { gte: new Date(q.updatedSince) } } : {}),
    };
    const rows = await deps.db.contact.findMany({
      where,
      include: contactInclude,
      orderBy: q.updatedSince ? [{ updatedAt: "asc" }, { id: "asc" }] : [{ lastActivityAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
      take: q.limit + 1,
      ...cursorArgs(q.cursor),
    });
    const { data, nextCursor } = page(rows, q.limit);
    return { data: await contactDtos(deps.db, data), nextCursor };
  });

  app.get("/v1/data/contacts/:id", { preHandler: requireApiKey(deps, "contacts:read") }, async (req) => contactDtoOf(deps.db, await findContact(idOf(req))));

  app.patch("/v1/data/contacts/:id", { preHandler: requireApiKey(deps, "contacts:write") }, async (req) => {
    const id = idOf(req);
    const body = ContactPatch.parse(req.body ?? {});
    const cur = await findContact(id);
    const lead = await leadUpdate(deps.db, cur, body);
    const data: Prisma.ContactUncheckedUpdateInput = {
      ...lead,
      ...(body.name !== undefined ? { name: blank(body.name) } : {}),
      ...(body.company !== undefined ? { company: blank(body.company) } : {}),
      ...(body.city !== undefined ? { city: blank(body.city) } : {}),
      ...(body.nextFollowUpAt !== undefined ? { nextFollowUpAt: body.nextFollowUpAt ? new Date(body.nextFollowUpAt) : null } : {}),
    };
    const row = Object.keys(data).length ? await deps.db.contact.update({ where: { id }, data, include: contactInclude }) : cur;
    if (Object.keys(data).length) {
      await auditKey(deps, req, "API_WRITE", { contactUpdate: { id, ...body } });
      await app.realtime.publish({ topic: "contacts", userId: null });
    }
    return contactDtoOf(deps.db, row);
  });

  app.post("/v1/data/contacts/:id/notes", { preHandler: requireApiKey(deps, "contacts:write") }, async (req, reply) => {
    const id = idOf(req);
    const body = NoteBody.parse(req.body ?? {});
    await findContact(id);
    const repId = await actingRep(deps, req.apiCaller!, body.repEmail);
    const a = await addActivity(deps, repId, id, {
      clientId: `api:${randomUUID()}`,
      type: "NOTE",
      note: body.note,
      ...(body.followUpAt ? { followUpAt: new Date(body.followUpAt) } : {}),
      occurredAt: new Date(),
    });
    await auditKey(deps, req, "API_WRITE", { note: { contactId: id, activityId: a.id, repId } });
    await app.realtime.publish({ topic: "activity", userId: repId });
    deps.salesOs?.kick();
    return reply.code(201).send(activityDto(a));
  });

  // ---- Calls -----------------------------------------------------------------------------------------------------
  app.get("/v1/data/calls", { preHandler: requireApiKey(deps, "calls:read") }, async (req) => {
    const q = CallsQuery.parse(req.query);
    const and: Prisma.CallWhereInput[] = [];
    if (q.since) and.push({ startedAt: { gte: new Date(q.since) } });
    if (q.phone) and.push({ phoneE164: phoneOf(q.phone) });
    if (q.repEmail) and.push({ user: { email: q.repEmail.toLowerCase() } });
    if (q.contactId) {
      const c = await deps.db.contact.findUnique({ where: { id: q.contactId }, select: { phoneE164: true } });
      if (!c) throw new HttpError(404, "Contact not found", "NOT_FOUND");
      and.push({ phoneE164: c.phoneE164 });
    }
    const rows = await deps.db.call.findMany({
      where: { AND: and },
      select: callSelect,
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      take: q.limit + 1,
      ...cursorArgs(q.cursor),
    });
    const { data, nextCursor } = page(rows, q.limit);
    return { data: data.map(callDto), nextCursor };
  });

  app.get("/v1/data/calls/:id", { preHandler: requireApiKey(deps, "calls:read") }, async (req) => {
    const call = await deps.db.call.findUnique({
      where: { id: idOf(req) },
      select: {
        ...callSelect,
        transcript: { select: { summary: true, sentiment: true, tag: true, text: true, textEn: true, language: true, actionItems: true, speakerRoles: true } },
        score: { select: { overall: true, scriptAdherence: true, sentiment: true, objections: true, nextStep: true, strengths: true, improvements: true } },
      },
    });
    if (!call) throw new HttpError(404, "Call not found", "NOT_FOUND");
    const t = call.transcript;
    return {
      ...callDto(call),
      transcript: t ? { text: t.text, textEn: t.textEn, language: t.language, speakerRoles: t.speakerRoles } : null,
      actionItems: t?.actionItems ?? [],
      score: call.score,
    };
  });

  app.get("/v1/data/calls/:id/recording", { preHandler: requireApiKey(deps, "recordings:read") }, async (req, reply) => {
    const call = await deps.db.call.findUnique({ where: { id: idOf(req) }, select: { id: true, filePath: true, mimeType: true } });
    if (!call) throw new HttpError(404, "Call not found", "NOT_FOUND");
    if (!call.filePath) throw new HttpError(404, "This call has no recording (none made, or deleted by the retention rules)", "NOT_FOUND");
    const size = await deps.storage.size(call.filePath);
    const ext = call.filePath.slice(call.filePath.lastIndexOf(".")).replace(/[^.\w]/g, "");
    reply.header("accept-ranges", "bytes");
    reply.header("content-type", call.mimeType ?? "application/octet-stream");
    reply.header("cache-control", "private, no-store");
    reply.header("content-disposition", `attachment; filename="call-${call.id}${ext}"`);
    // Every request is audited, ranged or not, so a client can't fetch the file in parts unseen.
    await auditKey(deps, req, "DOWNLOAD", { range: req.headers.range ?? null }, call.id);
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (m && (m[1] || m[2])) {
      const start = Math.max(0, m[1] ? Number(m[1]) : size - Number(m[2]));
      const end = Math.min(m[1] && m[2] ? Number(m[2]) : size - 1, size - 1);
      if (start > end) return reply.code(416).header("content-range", `bytes */${size}`).send();
      reply.code(206).header("content-range", `bytes ${start}-${end}/${size}`).header("content-length", end - start + 1);
      return reply.send(deps.storage.read(call.filePath, { start, end }));
    }
    reply.header("content-length", size);
    return reply.send(deps.storage.read(call.filePath));
  });

  // ---- Activities and follow-ups ---------------------------------------------------------------------------------
  app.get("/v1/data/activities", { preHandler: requireApiKey(deps, "activities:read") }, async (req) => {
    const q = ActivitiesQuery.parse(req.query);
    const rows = await deps.db.activity.findMany({
      where: { ...(q.since ? { occurredAt: { gte: new Date(q.since) } } : {}), ...(q.contactId ? { contactId: q.contactId } : {}) },
      include: { ...outcomeDefSelect, user: { select: { id: true, name: true, email: true } } },
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
      take: q.limit + 1,
      ...cursorArgs(q.cursor),
    });
    const { data, nextCursor } = page(rows, q.limit);
    return { data: data.map((a) => ({ ...activityDto(a), contactId: a.contactId, durationSec: a.durationS, rep: a.user })), nextCursor };
  });

  app.post("/v1/data/followups/:id/close", { preHandler: requireApiKey(deps, "followups:write") }, async (req) => {
    const id = idOf(req);
    const body = CloseBody.parse(req.body ?? {});
    const task = await deps.db.followUpTask.findUnique({ where: { id }, select: { userId: true, state: true } });
    if (!task) throw new HttpError(404, "Follow-up task not found", "NOT_FOUND");
    await patchTask(deps, task.userId, id, FollowUpPatch.parse({ action: body.action }));
    const after = await deps.db.followUpTask.findUnique({ where: { id }, select: { id: true, state: true, doneAt: true } });
    // Closing an already closed task changes nothing: no audit row or refresh then.
    if (task.state === "OPEN") {
      await auditKey(deps, req, "API_WRITE", { followUpClose: { taskId: id, action: body.action } });
      await app.realtime.publish({ topic: "followups", userId: task.userId });
      deps.salesOs?.kick();
    }
    return { taskId: after!.id, state: after!.state, doneAt: after!.doneAt };
  });
}
