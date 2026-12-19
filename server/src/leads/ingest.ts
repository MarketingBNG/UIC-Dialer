import type { FastifyRequest } from "fastify";
import { contactData, emitEvent } from "../webhooks/events.js";
import { HttpError, type Deps } from "../context.js";
import { Prisma } from "../generated/prisma/client.js";
import { toE164 } from "../phone.js";
import { type FieldMap, assignLead, extractLead, leadResultOf } from "./assign.js";

/**
 * One lead from another app (POST /v1/leads and the older /v1/leads/inbound). The caller (req.apiCaller, set by
 * requireApiKey) must be linked to a lead source: its reps and field map decide where the lead goes.
 * Returns the HTTP status and body; throws HttpError for bad keys / bodies.
 */
export async function ingestLead(deps: Deps, req: FastifyRequest): Promise<{ status: number; body: Record<string, unknown> }> {
  const sourceId = req.apiCaller?.leadSourceId;
  if (!sourceId) throw new HttpError(400, "This key isn't linked to a lead source. Pick one for it in Settings > API & apps", "NO_LEAD_SOURCE");
  const source = await deps.db.leadSource.findUnique({ where: { id: sourceId } });
  if (!source?.active) throw new HttpError(401, "Bad lead token", "UNAUTHORIZED");
  // Fastify also parses text/plain; only JSON is accepted here.
  if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "Send the lead as application/json", "INVALID_REQUEST");
  }
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) throw new HttpError(400, "Body must be a JSON object", "INVALID_REQUEST");
  const body = req.body as Record<string, unknown>;
  const f = extractLead(body, (source.fieldMap as FieldMap | null) ?? null);
  const phoneE164 = toE164(f.phone, deps.config.DEFAULT_PHONE_REGION);
  const noPhone = { status: 400, body: { error: "No valid phone number in the lead", code: "INVALID_PHONE" } };
  if (f.externalId) {
    const prior = await deps.db.leadEvent.findUnique({ where: { sourceId_externalId: { sourceId: source.id, externalId: f.externalId } } });
    if (prior?.status === "INVALID") {
      // Not final: a retry with a usable phone (fixed payload or field map) replaces the rejected event.
      if (!phoneE164) return noPhone;
      await deps.db.leadEvent.deleteMany({ where: { id: prior.id, status: "INVALID" } });
    } else if (prior) return { status: 200, body: { ok: true, ...(await leadResultOf(deps, prior.id)) } };
  }
  if (!phoneE164) {
    try {
      await deps.db.leadEvent.create({
        data: { sourceId: source.id, externalId: f.externalId ?? null, status: "INVALID", payload: body as Prisma.InputJsonValue },
      });
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
    }
    return noPhone;
  }
  // A few tries: the same lead or number posted several times at once collides with the other requests.
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await assignLead(deps, source, { ...f, phoneE164 }, body);
      const contactId = r.contactId;
      if (contactId) {
        void emitEvent(deps.db, "lead.created", async () => ({
          leadId: r.leadId,
          status: r.status,
          source: { id: source.id, name: source.name },
          assignedTo: r.assignedTo,
          contact: await contactData(deps.db, contactId),
        }));
      }
      return { status: 200, body: { ok: true, ...r } };
    } catch (e) {
      const code = e instanceof Prisma.PrismaClientKnownRequestError ? e.code : null;
      // The same lead posted twice at once: the first one's event answers.
      if (code === "P2002" && f.externalId) {
        const prior = await deps.db.leadEvent.findUnique({ where: { sourceId_externalId: { sourceId: source.id, externalId: f.externalId } } });
        if (prior) return { status: 200, body: { ok: true, ...(await leadResultOf(deps, prior.id)) } };
      }
      // P2002: the same new number posted at once (no external id): another request created the contact, so a
      // retry takes the existing-contact path. P2034: a write conflict or deadlock with such a request.
      if ((code === "P2002" || code === "P2034") && attempt < 3) continue;
      throw e;
    }
  }
}
