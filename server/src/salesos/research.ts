import type { Db } from "../db.js";
import { getSalesOsSettings } from "../adminSettings/salesOs.js";
import { SALES_OS_SOURCE } from "./sync.js";

export interface SalesOsResearch {
  leadId: string | null;
  tier: string | null;
  /** The lead's own page in Sales OS. */
  url: string | null;
  /** The research note filed with the lead (tier, company, contact, why, opener, points, questions). */
  text: string;
}

/** The Sales OS research filed with each contact's newest Sales OS lead (none for other contacts). */
export async function salesOsResearch(db: Db, contactIds: string[]): Promise<Map<string, SalesOsResearch>> {
  const out = new Map<string, SalesOsResearch>();
  if (contactIds.length === 0) return out;
  const source = await db.leadSource.findUnique({ where: { name: SALES_OS_SOURCE }, select: { id: true } });
  if (!source) return out;
  const events = await db.leadEvent.findMany({
    where: { sourceId: source.id, contactId: { in: contactIds }, status: { not: "INVALID" } },
    orderBy: { createdAt: "desc" },
    select: { id: true, contactId: true, externalId: true, payload: true },
  });
  if (events.length === 0) return out;
  // Only events filed to a rep have a research note (DNC / no-rep ones don't): the newest one that has a note wins.
  const notes = await db.activity.findMany({
    where: { clientId: { in: events.map((e) => `lead-note:${e.id}`) } },
    select: { clientId: true, note: true },
  });
  const { webUrl } = await getSalesOsSettings(db);
  const noteBy = new Map(notes.map((n) => [n.clientId, n.note?.trim() ?? ""]));
  for (const e of events) {
    if (!e.contactId || out.has(e.contactId)) continue;
    const text = noteBy.get(`lead-note:${e.id}`);
    if (!text) continue;
    const p = (e.payload ?? {}) as { salesOs?: { tier?: unknown } };
    const tier = typeof p.salesOs?.tier === "string" ? p.salesOs.tier : null;
    out.set(e.contactId, { leadId: e.externalId, tier, text, url: e.externalId ? `${webUrl}/leads/${encodeURIComponent(e.externalId)}` : null });
  }
  return out;
}

/**
 * A short call brief for a heads-up notification: the AI next call plan (goal, opener) when there is one, and the
 * Sales OS tier, reason and (without a plan) opener. Null when neither exists.
 */
export function headsUpBrief(
  plan: { goal: string; opener: string } | null | undefined,
  research: SalesOsResearch | null | undefined,
): string | null {
  const lines: string[] = [];
  const pick = (prefix: string) => research?.text.split("\n").find((l) => l.startsWith(prefix));
  if (research) {
    const head = pick("Sales OS ·");
    if (head) lines.push(head);
    const why = pick("Why:");
    if (why) lines.push(why);
  }
  if (plan?.goal.trim()) lines.push(`Goal: ${plan.goal.trim()}`);
  if (plan?.opener.trim()) lines.push(`Say: ${plan.opener.trim()}`);
  else {
    const say = pick("Say:");
    if (say) lines.push(say);
  }
  const text = lines.join("\n").slice(0, 500);
  return text || null;
}
