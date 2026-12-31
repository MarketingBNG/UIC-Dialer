import type { Db } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { whyNoScore } from "./scoreGate.js";
import { loadFixer, tidyTranscript } from "./tidy.js";

/** A call as the public API and webhooks show it (src/routes/publicData.ts, src/webhooks). */
export const callSelect = {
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
export type CallRow = Prisma.CallGetPayload<{ select: typeof callSelect }>;

export function callDto(c: CallRow) {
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

/** One call with its transcript, action items and score (GET /v1/data/calls/{id}, call.transcribed). */
export async function callDetail(db: Db, id: string) {
  const call = await db.call.findUnique({
    where: { id },
    select: {
      ...callSelect,
      transcript: { select: { summary: true, sentiment: true, tag: true, text: true, textEn: true, language: true, actionItems: true, speakerRoles: true } },
      score: { select: { overall: true, scriptAdherence: true, sentiment: true, objections: true, nextStep: true, strengths: true, improvements: true } },
    },
  });
  if (!call) return null;
  // Same text and score as on the call page.
  const t = call.transcript && tidyTranscript(call.transcript, (await loadFixer(db))({ agent: call.user.name, customer: call.contactName }));
  const noScore = (await whyNoScore(db, [id])).get(id);
  return {
    ...callDto(call),
    transcript: t ? { text: t.text, textEn: t.textEn, language: t.language, speakerRoles: t.speakerRoles } : null,
    actionItems: t?.actionItems ?? [],
    // A call with a colleague (no coaching, not sent to Zoho).
    internal: noScore === "internal",
    score: noScore ? null : call.score,
  };
}
