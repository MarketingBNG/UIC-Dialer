import type { Prisma } from "../generated/prisma/client.js";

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
