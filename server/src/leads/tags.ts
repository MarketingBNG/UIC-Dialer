import { z } from "zod";
import type { Db } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "../context.js";
import { DEFAULT_DEVICE_CONFIG } from "../settings.js";

type Tx = Db | Prisma.TransactionClient;

/** Zoho Leads "Lead_Status" picklist values, exactly as in Zoho. */
export const LEAD_STATUSES = [
  "Not Contacted",
  "Attempted to Contact",
  "Follow-up",
  "Semi-Qualified Lead",
  "Qualified",
  "Solution Meeting",
  "Not Reachable",
  "Dead Lead",
  "Junk Lead",
  "Looking For Job",
] as const;

/** Default allowed tags (they exist as Leads tags in Zoho). */
export const DEFAULT_ALLOWED_TAGS = [
  "Prospect/Hot",
  "Follow-up/Semi Hot",
  "CNR",
  "Call Back",
  "Meeting Schedule",
  "Dead",
  "Whatsapp",
  "Busy",
  "Not Reachable",
  "Semi Qualified",
];

const Tag = z.string().trim().min(1).max(50);
/** Optional lead fields accepted by contact patches and activities. null clears the status; [] clears the tags. */
export const LeadFields = {
  leadStatus: z.enum(LEAD_STATUSES).nullable().optional(),
  tags: z.array(Tag).max(30).optional(),
};

/** settings.lead (JSON). */
export const LeadSettings = z.object({ allowedTags: z.array(Tag).max(100) });
export type LeadSettings = z.infer<typeof LeadSettings>;

export async function getLeadSettings(db: Tx): Promise<LeadSettings> {
  const row = await db.setting.findUnique({ where: { id: 1 }, select: { lead: true } });
  const parsed = LeadSettings.safeParse(row?.lead);
  return parsed.success ? parsed.data : { allowedTags: [...DEFAULT_ALLOWED_TAGS] };
}

export async function saveLeadSettings(db: Tx, lead: LeadSettings): Promise<LeadSettings> {
  // Same tag twice (any case) is kept once, first spelling wins.
  const seen = new Set<string>();
  const allowedTags = lead.allowedTags.filter((t) => !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
  const next = { allowedTags };
  await db.setting.upsert({ where: { id: 1 }, create: { id: 1, deviceConfig: DEFAULT_DEVICE_CONFIG, lead: next }, update: { lead: next } });
  return next;
}

/**
 * Contact update data for leadStatus / tags, or {} when nothing changes. Tags must be on the allowed list, except
 * tags the contact already has (an admin may have removed them from the list since). A change queues the Zoho sync.
 */
export async function leadUpdate(
  db: Tx,
  cur: { leadStatus: string | null; tags: string[] },
  input: { leadStatus?: string | null | undefined; tags?: string[] | undefined },
  now = new Date(),
  /** Who is making the change (named in the Zoho note); null = the API. */
  actorId: string | null = null,
): Promise<Prisma.ContactUncheckedUpdateInput> {
  const data: Prisma.ContactUncheckedUpdateInput = {};
  if (input.leadStatus !== undefined && input.leadStatus !== cur.leadStatus) data.leadStatus = input.leadStatus;
  if (input.tags !== undefined) {
    const tags = [...new Set(input.tags)];
    const allowed = new Set((await getLeadSettings(db)).allowedTags);
    const bad = tags.filter((t) => !allowed.has(t) && !cur.tags.includes(t));
    if (bad.length) throw new HttpError(400, `Tag not allowed: ${bad.join(", ")}`);
    const same = tags.length === cur.tags.length && tags.every((t) => cur.tags.includes(t));
    if (!same) data.tags = tags;
  }
  if (Object.keys(data).length) Object.assign(data, { crmQueuedAt: now, crmAttempts: 0, crmNextAttemptAt: null, crmChangedById: actorId });
  return data;
}
