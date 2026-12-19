import { createHash } from "node:crypto";
import { callData, emitEvent } from "../webhooks/events.js";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { getDataSettings } from "../adminSettings/data.js";
import { HttpError, type Deps } from "../context.js";
import { Prisma, type CallDirection, type CallSource, type DialVia } from "../generated/prisma/client.js";
import { LINK_WINDOW_MS, closeMissedTasks, linkCallToActivity } from "../activity/service.js";
import { decideCallVia } from "../activity/via.js";
import { toE164 } from "../phone.js";
import { upsertSims } from "../devices/sims.js";
import { contactFromCall } from "../activity/callContacts.js";
import { last10, parseCallName } from "./misattached.js";
import { ChecksumMismatchError, UploadTooLargeError, mimeFromContentType } from "../storage/local.js";

export const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);

export const CheckBody = z.object({ hashes: z.array(sha256Hex).min(1).max(500) });

export const CallMeta = z.object({
  originalSha256: sha256Hex,
  phoneNumber: z.string().max(40).optional(),
  contactName: z.string().max(200).optional(),
  direction: z.enum(["INCOMING", "OUTGOING", "MISSED", "UNKNOWN"]).default("UNKNOWN"),
  startedAt: z.iso.datetime({ offset: true }),
  durationS: z.number().int().min(0).max(24 * 3600).optional(),
  originalName: z.string().max(255).optional(),
  /** The SIM the call used (call log PHONE_ACCOUNT_ID), its slot and carrier. */
  simKey: z.string().min(1).max(100).optional(),
  simSlot: z.number().int().min(0).max(8).optional(),
  simCarrier: z.string().max(100).optional(),
});
export type CallMeta = z.infer<typeof CallMeta>;

/** Live calls are transcribed before backlog/imported ones. */
export const PRIORITY: Record<CallSource, number> = { LIVE: 10, BACKLOG: 0, IMPORT: 0 };

/** Which of these original-file hashes are already fully uploaded for this user? */
/**
 * Hashes the server already has, from ANY user: the same recording file copied to a second phone (or synced from a
 * backup) is skipped instead of being stored twice. [userId] is kept for the call signature and logging.
 */
export async function knownHashes(deps: Deps, _userId: string, hashes: string[]): Promise<string[]> {
  const rows = await deps.db.call.findMany({
    where: { originalSha256: { in: hashes }, status: { not: "PENDING_UPLOAD" } },
    distinct: ["originalSha256"],
    select: { originalSha256: true },
  });
  return rows.map((r) => r.originalSha256);
}

/**
 * Identifies one call-log entry for a user: its start time (ms) and the number's last 10 digits (same rule as the
 * phone's PrivacyFilter.key). A recording matched to the call log carries the same start time, so both meet here.
 */
export function callLogKey(startedAt: Date, phone: string | null | undefined): string {
  const d = (phone ?? "").replace(/\D/g, "");
  return `${startedAt.getTime()}:${d.length >= 10 ? d.slice(-10) : d}`;
}

const isUniqueViolation = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

/**
 * Registers call metadata; idempotent on (user, original file hash). A recording of a call the phone already
 * sent from its call log (status NO_RECORDING) attaches to that row instead of creating a second one.
 */
export async function registerCall(
  deps: Deps,
  userId: string,
  deviceId: string | null,
  source: CallSource,
  body: CallMeta,
  bodyVia?: DialVia,
): Promise<{ callId: string; alreadyUploaded: boolean }> {
  const data: CallData = {
    deviceId,
    source,
    phoneRaw: body.phoneNumber ?? null,
    phoneE164: toE164(body.phoneNumber, deps.config.DEFAULT_PHONE_REGION) ?? null,
    contactName: body.contactName ?? null,
    direction: body.direction,
    startedAt: new Date(body.startedAt),
    durationS: body.durationS ?? null,
    originalName: body.originalName ?? null,
    simKey: body.simKey ?? null,
    simSlot: body.simSlot ?? null,
    simCarrier: body.simCarrier ?? null,
  };
  trustFileName(data, deps.config.DEFAULT_PHONE_REGION);
  const key = { userId_originalSha256: { userId, originalSha256: body.originalSha256 } };
  let existing = await deps.db.call.findUnique({ where: key });
  if (!existing) {
    // The exact same file already stored for someone else (copied between phones, a restored backup): don't keep it twice.
    const elsewhere = await deps.db.call.findFirst({
      where: { originalSha256: body.originalSha256, status: { not: "PENDING_UPLOAD" }, userId: { not: userId } },
      select: { id: true },
    });
    if (elsewhere) return { callId: elsewhere.id, alreadyUploaded: true };
    existing = await attachOrCreate(deps, userId, body.originalSha256, data);
    if (existing.status !== "PENDING_UPLOAD") return { callId: existing.id, alreadyUploaded: true };
  } else {
    if (existing.status !== "PENDING_UPLOAD") return { callId: existing.id, alreadyUploaded: true };
    // A row that came from the phone's call log keeps the call log's number, direction, time and length. The
    // phone registers again on every upload retry; that used to replace them with the recording's own guesses
    // (often no number, direction unknown), and the call dropped off the contact's timeline.
    existing = await deps.db.call.update({
      where: { id: existing.id },
      data: existing.logType != null ? { deviceId: data.deviceId, originalName: data.originalName } : data,
    });
  }
  await afterRegister(deps, existing, source, bodyVia);
  return { callId: existing.id, alreadyUploaded: false };
}

/**
 * The recorder names the file after the number it recorded ("Call 9425012401_261208_163227.m4a"). Apps before
 * 1.0.20 matched a file to its call-log entry by time alone, so a file could arrive carrying the number and time of
 * the next (or previous) number dialled, usually a call nobody answered. When the file name has a number and it is
 * not the one sent, the file name wins: its number and time are used, so the recording finds its own call
 * (nearbyLogRow now, or adoptRecording when that call-log entry arrives later).
 */
export function trustFileName(data: Pick<CallData, "originalName" | "phoneRaw" | "phoneE164" | "contactName" | "startedAt" | "durationS">, region: string): boolean {
  const named = parseCallName(data.originalName, region);
  if (!named?.e164) return false;
  const sent = last10(data.phoneE164 ?? data.phoneRaw);
  if (!sent || sent === last10(named.e164)) return false;
  data.phoneRaw = named.digits;
  data.phoneE164 = named.e164;
  data.contactName = named.contactName;
  data.startedAt = named.at;
  data.durationS = null;
  return true;
}

type CallData = {
  deviceId: string | null;
  source: CallSource;
  phoneRaw: string | null;
  phoneE164: string | null;
  contactName: string | null;
  direction: CallDirection;
  startedAt: Date;
  durationS: number | null;
  originalName: string | null;
  simKey: string | null;
  simSlot: number | null;
  simCarrier: string | null;
};

/** New recording: take over its call-log row if that row has no audio yet, else create a row. */
async function attachOrCreate(deps: Deps, userId: string, sha: string, data: CallData): Promise<CallRow> {
  const logKey = callLogKey(data.startedAt, data.phoneRaw);
  for (let attempt = 0; ; attempt++) {
    const bySha = await deps.db.call.findUnique({ where: { userId_originalSha256: { userId, originalSha256: sha } } });
    if (bySha) return bySha;
    // The same file registered earlier (before it was finished) and never uploaded: found by its name.
    const sameFile = data.originalName && /\d{6}/.test(data.originalName) // names with a time in them only
      ? await deps.db.call.findFirst({
          where: { userId, originalName: data.originalName, status: "PENDING_UPLOAD", filePath: null, startedAt: { gte: new Date(data.startedAt.getTime() - 6 * 3600_000), lte: new Date(data.startedAt.getTime() + 6 * 3600_000) } },
          orderBy: [{ logType: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }],
        })
      : null;
    const logRow =
      sameFile ??
      (await deps.db.call.findUnique({ where: { userId_callLogKey: { userId, callLogKey: logKey } } })) ??
      (await nearbyLogRow(deps, userId, data));
    try {
      if (logRow?.status === "PENDING_UPLOAD" && !logRow.filePath && logRow.originalName && logRow.originalName === data.originalName) {
        // The same file again with a new hash: it was registered while still being written (mid-call). Its row (and
        // any call-log data it has) takes the finished file instead of a second row being made.
        const { count } = await deps.db.call.updateMany({
          where: { id: logRow.id, status: "PENDING_UPLOAD", filePath: null },
          data: {
            originalSha256: sha,
            deviceId: logRow.deviceId ?? data.deviceId,
            ...(logRow.logType ? {} : { direction: data.direction, durationS: data.durationS, phoneRaw: data.phoneRaw ?? logRow.phoneRaw, phoneE164: data.phoneE164 ?? logRow.phoneE164 }),
            contactName: logRow.contactName ?? data.contactName,
          },
        });
        if (count === 1) return deps.db.call.findUniqueOrThrow({ where: { id: logRow.id } });
      } else if (logRow?.status === "NO_RECORDING") {
        // The call log's own metadata stays; the recording adds the file and its name.
        const { count } = await deps.db.call.updateMany({
          where: { id: logRow.id, status: "NO_RECORDING" },
          data: {
            status: "PENDING_UPLOAD",
            originalSha256: sha,
            originalName: data.originalName,
            source: data.source,
            deviceId: logRow.deviceId ?? data.deviceId,
            contactName: logRow.contactName ?? data.contactName,
            simKey: logRow.simKey ?? data.simKey,
            simSlot: logRow.simSlot ?? data.simSlot,
            simCarrier: logRow.simCarrier ?? data.simCarrier,
          },
        });
        if (count === 1) return deps.db.call.findUniqueOrThrow({ where: { id: logRow.id } });
      } else {
        // Keep the call-log key on a new row so the call-log entry sent later finds it. A second file of an
        // already recorded call (split recording) gets its own row without a key.
        const row = await deps.db.call.create({ data: { ...data, userId, originalSha256: sha, callLogKey: logRow ? null : logKey } });
        void emitEvent(deps.db, "call.created", () => callData(deps.db, row.id));
        return row;
      }
    } catch (e) {
      if (!isUniqueViolation(e) || attempt >= 3) throw e;
    }
    // Lost a race with another request for the same file or call: look again.
    if (attempt >= 3) throw new HttpError(409, "Call is being registered; try again");
  }
}

/** How far a recording's start may sit from its call-log row: ring time (incoming) plus clock skew. */
const NEAR_BEFORE_MS = 30_000;
const NEAR_AFTER_MS = 120_000;

/**
 * A recording the phone could not match to its call log (e.g. an incoming call saved under the contact's name with
 * no number, timed from the file name) has a slightly different start than the call-log row, so the exact key
 * misses and the call showed twice: "No recording" plus a stray recording. Find the answered call-log row it
 * belongs to: same number when both have one; with no number, only when exactly one row fits.
 */
async function nearbyLogRow(deps: Deps, userId: string, data: CallData): Promise<CallRow | null> {
  if (data.direction === "MISSED") return null;
  const at = data.startedAt.getTime();
  const rows = await deps.db.call.findMany({
    where: {
      userId,
      status: "NO_RECORDING",
      durationS: { gt: 0 },
      direction: data.direction === "UNKNOWN" ? { in: ["INCOMING", "OUTGOING"] } : data.direction,
      startedAt: { gte: new Date(at - NEAR_AFTER_MS - 6 * 3600_000), lte: new Date(at + NEAR_BEFORE_MS) },
    },
    orderBy: { startedAt: "desc" },
    take: 20,
  });
  const digits = (p: string | null) => {
    const d = (p ?? "").replace(/\D/g, "");
    return d.length >= 10 ? d.slice(-10) : d;
  };
  const mine = digits(data.phoneRaw);
  const fits = rows.filter((r) => {
    const start = r.startedAt.getTime();
    // The recording starts between the row's start and its end plus a ring.
    if (at < start - NEAR_BEFORE_MS || at > start + (r.durationS ?? 0) * 1000 + NEAR_AFTER_MS) return false;
    const theirs = digits(r.phoneRaw);
    return !mine || !theirs || mine === theirs;
  });
  if (mine) return fits.find((r) => digits(r.phoneRaw) === mine) ?? (fits.length === 1 ? fits[0]! : null);
  return fits.length === 1 ? fits[0]! : null;
}

/** SIMs, via, missed-call tasks and the outcome link: the same for recordings and call-log entries. */
async function afterRegister(deps: Deps, row: CallRow, source: CallSource, bodyVia?: DialVia) {
  let call = row;
  if (call.deviceId && call.simKey) {
    await upsertSims(deps.db, call.deviceId, [{ key: call.simKey, slot: call.simSlot ?? undefined, carrier: call.simCarrier ?? undefined }], deps.config.DEFAULT_PHONE_REGION, call.startedAt, false);
  }
  // Imported files carry no dialling history.
  if (!call.via && source !== "IMPORT") call = await setCallVia(deps, call, bodyVia);
  if (call.phoneE164 && (call.direction === "OUTGOING" || (call.direction === "INCOMING" && (call.durationS ?? 0) > 0))) {
    await closeMissedTasks(deps.db, call.userId, call.phoneE164, call.startedAt);
  }
  // The rep may have logged the call's outcome in the dialer before the recording was found.
  await linkCallToActivity(deps, call);
  // Every called number is a contact (fills gaps only; staff/DNC/excluded skipped). Never fails the upload.
  if (call.phoneE164) await contactFromCall(deps.db, call.id).catch(() => 0);
}

/** Android CallLog.Calls.TYPE values by name (the phone maps the ints). */
export const CALL_LOG_TYPES = ["INCOMING", "OUTGOING", "MISSED", "REJECTED", "BLOCKED", "VOICEMAIL", "ANSWERED_EXTERNALLY", "UNKNOWN"] as const;

export const CallLogEntry = z.object({
  phoneNumber: z.string().max(40).optional(),
  contactName: z.string().max(200).optional(),
  type: z.enum(CALL_LOG_TYPES).catch("UNKNOWN"),
  startedAt: z.iso.datetime({ offset: true }),
  durationS: z.number().int().min(0).max(24 * 3600).optional(),
  simKey: z.string().min(1).max(100).optional(),
  simSlot: z.number().int().min(0).max(8).optional(),
  simCarrier: z.string().max(100).optional(),
  via: z.enum(["APP"]).optional(),
});
export type CallLogEntry = z.infer<typeof CallLogEntry>;
export const CallLogBatch = z.object({ entries: z.array(CallLogEntry).min(1).max(200) });

export function logDirection(type: CallLogEntry["type"]): CallDirection {
  switch (type) {
    case "INCOMING":
    case "ANSWERED_EXTERNALLY":
      return "INCOMING";
    case "OUTGOING":
      return "OUTGOING";
    case "MISSED":
    case "REJECTED":
    case "BLOCKED":
    case "VOICEMAIL":
      return "MISSED";
    default:
      return "UNKNOWN";
  }
}

/** Calls this recent are LIVE (same window as the phone uses for recordings). */
const LIVE_WINDOW_MS = 48 * 3600_000;

/**
 * Stores call-log entries (with or without a recording). Idempotent per (user, callLogKey). An entry whose
 * recording already arrived (row made by registerCall, or an older row with the same start and number) only
 * gets its call-log type; its status never changes.
 */
export async function recordCallLog(
  deps: Deps,
  userId: string,
  deviceId: string | null,
  entries: CallLogEntry[],
): Promise<{ callId: string; created: boolean }[]> {
  const out: { callId: string; created: boolean }[] = [];
  for (const e of entries) {
    const startedAt = new Date(e.startedAt);
    const logKey = callLogKey(startedAt, e.phoneNumber);
    const byKey = { userId_callLogKey: { userId, callLogKey: logKey } };
    let row = await deps.db.call.findUnique({ where: byKey });
    if (!row) {
      // Recordings registered before call-log sync existed have no key: adopt the one with this start and number.
      const sameStart = await deps.db.call.findMany({ where: { userId, startedAt, callLogKey: null }, orderBy: { createdAt: "asc" } });
      const match = sameStart.find((c) => callLogKey(startedAt, c.phoneRaw) === logKey);
      if (match) {
        row = await deps.db.call
          .update({ where: { id: match.id }, data: { callLogKey: logKey, logType: e.type } })
          .catch(async (err: unknown) => {
            if (!isUniqueViolation(err)) throw err;
            return deps.db.call.findUniqueOrThrow({ where: byKey });
          });
      }
    }
    if (!row) row = await adoptRecording(deps, userId, e, startedAt, logKey);
    if (row) {
      if (!row.logType) await deps.db.call.update({ where: { id: row.id }, data: { logType: e.type } });
      out.push({ callId: row.id, created: false });
      continue;
    }
    const source: CallSource = Date.now() - startedAt.getTime() <= LIVE_WINDOW_MS ? "LIVE" : "BACKLOG";
    let created: CallRow;
    try {
      created = await deps.db.call.create({
        data: {
          userId,
          deviceId,
          source,
          phoneRaw: e.phoneNumber ?? null,
          phoneE164: toE164(e.phoneNumber, deps.config.DEFAULT_PHONE_REGION) ?? null,
          contactName: e.contactName ?? null,
          direction: logDirection(e.type),
          startedAt,
          durationS: e.durationS ?? null,
          simKey: e.simKey ?? null,
          simSlot: e.simSlot ?? null,
          simCarrier: e.simCarrier ?? null,
          status: "NO_RECORDING",
          // Not a file hash: a placeholder unique per entry until a recording replaces it.
          originalSha256: createHash("sha256").update(`calllog:${logKey}`).digest("hex"),
          callLogKey: logKey,
          logType: e.type,
        },
      });
      void emitEvent(deps.db, "call.created", () => callData(deps.db, created.id));
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // The same entry (or its recording) arrived at the same moment.
      const other = await deps.db.call.findUnique({ where: byKey });
      if (!other) throw err;
      out.push({ callId: other.id, created: false });
      continue;
    }
    await afterRegister(deps, created, source, e.via);
    out.push({ callId: created.id, created: true });
  }
  return out;
}

type CallRow = Awaited<ReturnType<Deps["db"]["call"]["create"]>>;

/**
 * A recording picked up before its call ended has no call-log data yet: its start comes from the file name (a few
 * seconds after the call-log start) and direction and length are unknown, so the exact key misses and the call
 * showed twice ("No recording" plus a stray recording). An answered call-log entry takes over that recording row:
 * same number, recording start inside the call, not yet matched to another entry. The one with the file wins.
 */
async function adoptRecording(deps: Deps, userId: string, e: CallLogEntry, startedAt: Date, logKey: string): Promise<CallRow | null> {
  const direction = logDirection(e.type);
  const digits = (p: string | null | undefined) => {
    const d = (p ?? "").replace(/\D/g, "");
    return d.length >= 10 ? d.slice(-10) : d;
  };
  const mine = digits(e.phoneNumber);
  if (direction === "MISSED" || !(e.durationS && e.durationS > 0) || mine.length < 6) return null;
  const start = startedAt.getTime();
  const rows = await deps.db.call.findMany({
    where: {
      userId,
      logType: null,
      originalName: { not: null },
      status: { not: "NO_RECORDING" },
      direction: { in: ["UNKNOWN", direction] },
      startedAt: { gte: new Date(start - NEAR_BEFORE_MS), lte: new Date(start + e.durationS * 1000 + NEAR_BEFORE_MS) },
    },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  const fits = rows.filter((r) => digits(r.phoneRaw) === mine);
  const pick = fits.find((r) => r.filePath) ?? fits.find((r) => r.status === "PENDING_UPLOAD") ?? null;
  if (!pick) return null;
  try {
    return await deps.db.call.update({
      where: { id: pick.id },
      data: {
        callLogKey: logKey,
        logType: e.type,
        startedAt,
        durationS: e.durationS,
        direction,
        contactName: pick.contactName ?? e.contactName ?? null,
        simKey: pick.simKey ?? e.simKey ?? null,
        simSlot: pick.simSlot ?? e.simSlot ?? null,
        simCarrier: pick.simCarrier ?? e.simCarrier ?? null,
      },
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    return deps.db.call.findUnique({ where: { userId_callLogKey: { userId, callLogKey: logKey } } });
  }
}

class IntentTaken extends Error {}

/** Decides an outgoing call's via; a desktop dial intent near the start time is claimed at most once. */
async function setCallVia(deps: Deps, call: CallRow, bodyVia: DialVia | undefined): Promise<CallRow> {
  if (call.direction !== "OUTGOING") return call;

  if (bodyVia !== "APP" && call.phoneE164) {
    const at = call.startedAt.getTime();
    const intents = await deps.db.dialIntent.findMany({
      where: {
        userId: call.userId,
        phoneE164: call.phoneE164,
        callId: null,
        createdAt: { gte: new Date(at - LINK_WINDOW_MS), lte: new Date(at + LINK_WINDOW_MS) },
      },
      select: { id: true, createdAt: true },
    });
    intents.sort((a, b) => Math.abs(a.createdAt.getTime() - at) - Math.abs(b.createdAt.getTime() - at));
    const laptopVia = decideCallVia(call.direction, bodyVia, true);
    for (const intent of intents) {
      // Claim the intent and set via together: a concurrent run that already set via gets no claim.
      const r = await deps.db.$transaction(async (tx) => {
        const set = await tx.call.updateMany({ where: { id: call.id, via: null }, data: { via: laptopVia } });
        if (set.count === 0) return "via-set" as const;
        const { count } = await tx.dialIntent.updateMany({ where: { id: intent.id, callId: null }, data: { callId: call.id } });
        if (count === 0) throw new IntentTaken();
        return "claimed" as const;
      }).catch((e) => {
        if (e instanceof IntentTaken) return "taken" as const;
        throw e;
      });
      if (r === "claimed") return { ...call, via: laptopVia };
      if (r === "via-set") return { ...call, via: (await deps.db.call.findUniqueOrThrow({ where: { id: call.id }, select: { via: true } })).via };
    }
  }
  const via = decideCallVia(call.direction, bodyVia, false);
  if (!via) return call;
  await deps.db.call.updateMany({ where: { id: call.id, via: null }, data: { via } });
  return { ...call, via };
}

/** Marks the call UPLOADED and queues transcription; only one concurrent upload wins the transition. */
async function markStored(
  deps: Deps,
  call: { id: string; source: CallSource },
  rel: string,
  saved: { sha256: string; size: number },
  mime: string,
): Promise<boolean> {
  return deps.db.$transaction(async (tx) => {
    const { count } = await tx.call.updateMany({
      where: { id: call.id, status: "PENDING_UPLOAD" },
      data: {
        status: "UPLOADED",
        filePath: rel,
        fileSize: BigInt(saved.size),
        uploadSha256: saved.sha256,
        mimeType: mime,
        uploadedAt: new Date(),
      },
    });
    if (count === 1) await tx.job.create({ data: { callId: call.id, priority: PRIORITY[call.source] } });
    return count === 1;
  });
}

/** markStored; a losing concurrent upload of a different file removes its own copy (never the winner's). */
async function markStoredOrDiscard(
  deps: Deps,
  call: { id: string; source: CallSource },
  rel: string,
  saved: { sha256: string; size: number },
  mime: string,
): Promise<boolean> {
  const won = await markStored(deps, call, rel, saved, mime);
  if (!won) {
    const winner = await deps.db.call.findUnique({ where: { id: call.id }, select: { filePath: true } });
    if (winner?.filePath !== rel) await deps.storage.remove(rel);
  }
  return won;
}

const intHeader = (v: string | string[] | undefined): number | undefined => {
  if (typeof v !== "string" || !/^\d{1,15}$/.test(v)) return undefined;
  return Number(v);
};

/** Partial uploads being written right now (this process; the server runs as a single instance). */
const activePartials = new Set<string>();

export type StoreResult = { callId: string; alreadyUploaded: boolean; complete: boolean; received?: number };

/**
 * Streams the request body to disk, verifying X-Content-SHA256, then marks the
 * call UPLOADED and queues its transcription job (exactly once).
 *
 * Resumable mode (the app sends Upload-Offset and Upload-Length): bytes are appended to a partial file kept
 * across dropped connections; Upload-Offset must equal what the server already has (else 409 with the right
 * offset in the Upload-Offset header). The checksum covers the whole file and is checked once it is complete.
 * Without those headers the body is the whole file, as before.
 */
export async function storeAudio(
  deps: Deps,
  req: FastifyRequest,
  userId: string,
  callId: string,
  reply?: { header: (k: string, v: string | number) => unknown },
): Promise<StoreResult> {
  // Live setting (env MAX_UPLOAD_MB default), enforced here per request since audio bypasses Fastify's bodyLimit.
  const maxBytes = (await getDataSettings(deps.db, deps.config)).maxUploadMb * 1024 * 1024;
  const mime = mimeFromContentType(req.headers["content-type"]);
  if (!mime) throw new HttpError(415, "Unsupported audio type");
  const expected = sha256Hex.safeParse(req.headers["x-content-sha256"]);
  if (!expected.success) throw new HttpError(400, "Missing or invalid X-Content-SHA256");
  const offset = intHeader(req.headers["upload-offset"]);
  const total = intHeader(req.headers["upload-length"]);
  if (offset !== undefined && total === undefined) throw new HttpError(400, "Upload-Offset needs Upload-Length");
  if ((total ?? Number(req.headers["content-length"] ?? 0)) > maxBytes) throw new HttpError(413, "File too large");

  const call = await deps.db.call.findFirst({ where: { id: callId, userId } });
  if (!call) throw new HttpError(404, "Call not found");
  if (call.status !== "PENDING_UPLOAD") return { callId: call.id, alreadyUploaded: true, complete: true };

  const rel = deps.storage.callPath(userId, call.id, call.startedAt, mime, expected.data);

  if (offset !== undefined && total !== undefined) {
    // One writer per partial file. A dropped request can still be flushing its last bytes when the phone's
    // retry arrives; letting both append would interleave them and corrupt the file.
    const key = `${call.id}.${expected.data}`;
    if (activePartials.has(key)) {
      reply?.header("upload-offset", await deps.storage.partialSize(call.id, expected.data));
      throw new HttpError(409, "An upload of this file is still in progress; try again shortly");
    }
    activePartials.add(key);
    // Held until the file is moved into place and the call marked stored: a retry of the last chunk that
    // arrived during the hash-and-rename would otherwise race this one into finishPartial and fail (500).
    try {
      let size: number;
      try {
        const have = await deps.storage.partialSize(call.id, expected.data);
        if (offset !== have) {
          reply?.header("upload-offset", have);
          throw new HttpError(409, `Upload offset mismatch; server has ${have} bytes`);
        }
        size = await deps.storage.appendPartial(req.raw, call.id, expected.data, maxBytes);
      } catch (e) {
        if (e instanceof UploadTooLargeError) throw new HttpError(413, "File too large");
        throw e;
      }
      if (size < total) return { callId: call.id, alreadyUploaded: false, complete: false, received: size };
      if (size > total) {
        await deps.storage.removePartial(call.id, expected.data);
        throw new HttpError(422, "More bytes than Upload-Length");
      }
      let saved;
      try {
        saved = await deps.storage.finishPartial(call.id, expected.data, rel);
      } catch (e) {
        if (e instanceof ChecksumMismatchError) throw new HttpError(422, "Checksum mismatch");
        throw e;
      }
      const won = await markStoredOrDiscard(deps, call, rel, saved, mime);
      return { callId: call.id, alreadyUploaded: !won, complete: true };
    } finally {
      activePartials.delete(key);
    }
  }

  let saved;
  try {
    // Verified before it is moved into place, so a corrupt upload never touches a stored file.
    saved = await deps.storage.save(req.raw, rel, maxBytes, expected.data);
  } catch (e) {
    if (e instanceof UploadTooLargeError) throw new HttpError(413, "File too large");
    if (e instanceof ChecksumMismatchError) throw new HttpError(422, "Checksum mismatch");
    throw e;
  }
  const won = await markStoredOrDiscard(deps, call, rel, saved, mime);
  return { callId: call.id, alreadyUploaded: !won, complete: true };
}

/** How many bytes of this upload the server has (for resuming), or that it is already complete. */
export async function audioProgress(
  deps: Deps,
  userId: string,
  callId: string,
  sha256: string,
): Promise<{ complete: boolean; received: number }> {
  const call = await deps.db.call.findFirst({ where: { id: callId, userId }, select: { id: true, status: true } });
  if (!call) throw new HttpError(404, "Call not found");
  if (call.status !== "PENDING_UPLOAD") return { complete: true, received: 0 };
  return { complete: false, received: await deps.storage.partialSize(call.id, sha256) };
}
