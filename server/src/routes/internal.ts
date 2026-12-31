import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { touchWorker } from "../alerts/checks.js";
import { translateCapped } from "../translation/cost.js";
import { getPrivacySettings } from "../privacy/settings.js";
import { getAiSettings, noteWorkerKinds } from "../ai/settings.js";
import { claimAiOptions } from "../adminSettings/ai.js";
import { getDataSettings } from "../adminSettings/data.js";
import { briefContext } from "../ai/brief.js";
import { requireWorker } from "../auth/guards.js";
import { HttpError, type Deps } from "../context.js";
import { callKeyterms } from "../calls/keyterms.js";
import { PARTIES } from "../calls/internal.js";
import { contactPerson, loadFixer, tidyTranscript } from "../calls/tidy.js";
import { CompressQuery, storeCompressedAudio } from "../calls/compress.js";
import { holdBacklogTranscribeJobs, skipJunkTranscribeJobs } from "../calls/junk.js";
import { ALLOWED_AUDIO_MIME } from "../storage/local.js";
import {
  BRIEF_ITEM_KINDS,
  CLAUDE_KINDS,
  JOB_KINDS,
  SENTIMENTS,
  SPEAKER_ROLES,
  claimJobs,
  completeBrief,
  completeJob,
  completeScore,
  completeSummary,
  completeTranslation,
  failJob,
  heartbeatJob,
  recordTranslationCost,
  releaseJob,
  setJobBatch,
} from "../jobs/queue.js";

const Claim = z.object({
  workerId: z.string().min(1).max(100),
  limit: z.number().int().min(1).max(20).default(1),
  // Old workers send no kinds and only get transcription jobs.
  kinds: z.array(z.enum(JOB_KINDS)).min(1).max(JOB_KINDS.length).default(["transcribe"]),
  // The worker's transcription service: shown read-only in Settings > AI (it is set per worker, not per job).
  provider: z.string().max(50).optional(),
});

const Usage = z.object({ inputTokens: z.number().int().min(0), outputTokens: z.number().int().min(0), batch: z.boolean() });

const Translation = z.object({
  workerId: z.string().min(1).max(100),
  model: z.string().min(1).max(100),
  textEn: z.string().max(4_000_000),
  segments: z.array(z.record(z.string(), z.unknown())).max(100_000),
  usage: Usage.optional(),
});

const Summary = z.object({
  workerId: z.string().min(1).max(100),
  model: z.string().min(1).max(100),
  summary: z.string().max(20_000),
  actionItems: z.array(z.string().max(2000)).max(50),
  sentiment: z.enum(SENTIMENTS),
  tags: z.array(z.string().max(100)).max(20),
  speakerRoles: z.array(z.object({ speaker: z.string().max(200), role: z.enum(SPEAKER_ROLES) })).max(50),
  // Who the other person was, and how much of the call the transcript lets one understand. Absent from older workers.
  party: z.enum(PARTIES).nullish(),
  clarity: z.number().int().min(0).max(100).nullish(),
  usage: Usage.optional(),
});

const Score = z.object({
  workerId: z.string().min(1).max(100),
  model: z.string().min(1).max(100),
  overall: z.number().int().min(0).max(100),
  scriptAdherence: z.number().int().min(0).max(100).nullable(),
  sentiment: z.enum(SENTIMENTS),
  objections: z.array(z.object({ objection: z.string().max(500), handled: z.boolean() })).max(10),
  nextStep: z.string().max(2000).nullable(),
  strengths: z.array(z.string().max(500)).max(5),
  improvements: z.array(z.string().max(500)).max(5),
  scriptId: z.uuid().nullable(),
  usage: Usage.optional(),
});

const Brief = z.object({
  workerId: z.string().min(1).max(100),
  model: z.string().min(1).max(100),
  recap: z.string().max(5000),
  openItems: z.array(z.object({ text: z.string().max(500), kind: z.enum(BRIEF_ITEM_KINDS) })).max(6),
  opener: z.string().max(1000),
  talkingPoints: z.array(z.string().max(500)).max(5),
  avoid: z.array(z.string().max(500)).max(3),
  goal: z.string().max(1000),
  // Echoed from the claimed context.
  basedOnCallId: z.uuid().nullable().optional(),
  callsUsed: z.number().int().min(0).max(100).optional(),
  usage: Usage.optional(),
});

const Result = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    workerId: z.string().max(100),
    text: z.string().max(2_000_000),
    language: z.string().max(20).optional(),
    provider: z.string().max(50),
    segments: z.array(z.record(z.string(), z.unknown())).max(100_000).optional(),
    // The worker's guess; the server re-classifies every transcript (src/calls/junk.ts).
    tag: z.enum(["NO_SPEECH", "VOICEMAIL", "NETWORK_MESSAGE"]).optional(),
  }),
  z.object({
    ok: z.literal(false),
    workerId: z.string().max(100),
    error: z.string().max(5000),
    retryable: z.boolean().default(true),
    // A failed translate attempt that Claude already charged for (counts toward the monthly cap).
    model: z.string().min(1).max(100).optional(),
    usage: Usage.optional(),
  }),
]);

/** Jobs where Claude reads a transcript. */
const READS: readonly string[] = ["translate", "summarize", "score"];

type KeytermCall = { id: string; contactName: string | null; phoneE164: string | null; user: { name: string | null } };

/** Words and names to get right, per call: Settings > AI list, the people on the call, the staff. */
async function keytermsFor(deps: Deps, calls: KeytermCall[]): Promise<Map<string, string[]>> {
  const ai = await getAiSettings(deps.db, deps.config);
  const names = ai.transcribeNames;
  const phones = names ? calls.flatMap((c) => (c.phoneE164 ? [c.phoneE164] : [])) : [];
  const [contacts, staff] = await Promise.all([
    phones.length > 0 ? deps.db.contact.findMany({ where: { phoneE164: { in: phones } }, select: { phoneE164: true, name: true, company: true } }) : [],
    names ? deps.db.user.findMany({ where: { active: true, name: { not: null } }, select: { name: true }, orderBy: { createdAt: "asc" } }) : [],
  ]);
  const byPhone = new Map(contacts.map((c) => [c.phoneE164, c]));
  return new Map(
    calls.map((c) => {
      const contact = c.phoneE164 ? byPhone.get(c.phoneE164) : undefined;
      return [
        c.id,
        callKeyterms({
          words: ai.transcribeWords,
          names,
          agent: c.user.name,
          customer: contact?.name ?? c.contactName,
          company: contact?.company,
          staff: staff.flatMap((u) => (u.name ? [u.name] : [])),
        }),
      ];
    }),
  );
}

/** Endpoints used only by transcription workers (WORKER_TOKEN). */
export async function internalRoutes(app: FastifyInstance, deps: Deps) {
  const auth = { preHandler: requireWorker(deps), config: { rateLimit: false as const } };

  app.post("/internal/jobs/claim", auth, async (req) => {
    const { workerId, limit, kinds: asked, provider } = Claim.parse(req.body);
    let kinds = asked;
    await touchWorker(deps.db, workerId);
    // A worker only asks for the kinds it runs: the AI hints settings show whether coaching / plans have a worker.
    noteWorkerKinds(asked, Date.now(), provider);
    // Claude monthly cap: translate and summarize jobs stay QUEUED until next month or a higher cap.
    const claude: readonly string[] = CLAUDE_KINDS;
    if (kinds.some((k) => claude.includes(k)) && (await translateCapped(deps.db))) kinds = kinds.filter((k) => !claude.includes(k));
    let jobs: Awaited<ReturnType<typeof claimJobs>> = [];
    if (kinds.length > 0) {
      // Junk known without audio (missed / too short) is never sent to the transcriber. Checked here, not at upload:
      // the call-log entry (type, duration) often arrives after the recording.
      if (kinds.includes("transcribe")) {
        await skipJunkTranscribeJobs(deps.db, Math.max(limit * 4, 20));
        // Older calls wait for a tap (Settings > AI): parked here so none reaches Fireflies.
        if (!(await getAiSettings(deps.db, deps.config)).backlogAuto) await holdBacklogTranscribeJobs(deps.db, Math.max(limit * 4, 20));
      }
      jobs = await claimJobs(deps.db, workerId, limit, kinds);
    }
    if (jobs.length === 0) return { jobs: [] };
    const calls = await deps.db.call.findMany({
      where: { id: { in: jobs.map((j) => j.callId) } },
      select: { id: true, mimeType: true, durationS: true, contactName: true, phoneE164: true, user: { select: { id: true, name: true, email: true } } },
    });
    // Translation runs on an already TRANSCRIBED call; only transcription changes the call status.
    const transcribing = jobs.filter((j) => j.kind === "transcribe").map((j) => j.callId);
    if (transcribing.length > 0) {
      await deps.db.call.updateMany({ where: { id: { in: transcribing } }, data: { status: "TRANSCRIBING" } });
    }
    const byId = new Map(calls.map((c) => [c.id, c]));
    // Calls already uploaded to Fireflies (and paid for there) finish there, whatever the worker's provider.
    const inFireflies = new Set(
      transcribing.length === 0
        ? []
        : (
            await deps.db.firefliesReservation.findMany({
              where: { callId: { in: transcribing }, uploadedAt: { not: null }, status: { not: "RELEASED" } },
              select: { callId: true },
            })
          ).map((r) => r.callId),
    );
    // Translations, summaries and coaching: who the customer is, so a misheard name isn't taken for another person or the rep's mistake.
    const reading = new Set(jobs.filter((j) => READS.includes(j.kind)).map((j) => j.callId));
    const customers = new Map<string, { name: string | null; company: string | null }>();
    if (reading.size > 0) {
      const mine = calls.filter((c) => reading.has(c.id));
      const contacts = await deps.db.contact.findMany({
        where: { phoneE164: { in: mine.flatMap((c) => (c.phoneE164 ? [c.phoneE164] : [])) } },
        select: { phoneE164: true, name: true, company: true },
      });
      const byPhone = new Map(contacts.map((c) => [c.phoneE164, c]));
      for (const c of mine) {
        const k = c.phoneE164 ? byPhone.get(c.phoneE164) : undefined;
        const saved = k?.name ?? c.contactName;
        customers.set(c.id, { name: contactPerson(saved) ?? saved, company: k?.company ?? null });
      }
    }
    // Score jobs: the script of the call list the call was made from (call -> activity -> list item -> list).
    const scoring = jobs.filter((j) => j.kind === "score").map((j) => j.callId);
    const scripts = new Map<string, { id: string; name: string; sections: unknown }>();
    if (scoring.length > 0) {
      const acts = await deps.db.activity.findMany({
        where: { callId: { in: scoring }, callListItem: { list: { scriptId: { not: null } } } },
        orderBy: { occurredAt: "desc" },
        select: { callId: true, callListItem: { select: { list: { select: { script: { select: { id: true, name: true, sections: true } } } } } } },
      });
      for (const a of acts) {
        const s = a.callListItem?.list.script;
        if (a.callId && s && !scripts.has(a.callId)) scripts.set(a.callId, s);
      }
    }
    // Admin setting: the worker masks Aadhaar / card numbers before posting a transcript or translation.
    const { maskPii } = await getPrivacySettings(deps.db);
    // Admin AI settings: the model per AI job and the call language for transcription (read once per claim).
    const aiOpts = await claimAiOptions(deps.db, deps.config);
    const keyterms = transcribing.length > 0 ? await keytermsFor(deps, calls.filter((c) => transcribing.includes(c.id))) : null;
    const words = jobs.some((j) => j.kind === "translate") ? (await getAiSettings(deps.db, deps.config)).transcribeWords : [];
    // Brief jobs: the contact, its recent summarized calls and notes (no transcript fetch needed).
    const contexts = new Map<string, Awaited<ReturnType<typeof briefContext>>>();
    for (const j of jobs) if (j.kind === "brief") contexts.set(j.id, await briefContext(deps.db, j.callId));
    // Nothing to plan (no contact any more, no summarized call, or the number went on the do-not-call list since it
    // was queued): finish the job here instead of handing the worker a job that can only fail and retry.
    const empty = jobs.filter((j) => j.kind === "brief" && !contexts.get(j.id)?.calls.length).map((j) => j.id);
    if (empty.length > 0) {
      await deps.db.job.updateMany({
        where: { id: { in: empty }, status: "RUNNING", lockedBy: workerId },
        data: { status: "DONE", lockedBy: null, lockedAt: null, lastError: "nothing to plan", finishedAt: new Date() },
      });
      jobs = jobs.filter((j) => !empty.includes(j.id));
      if (jobs.length === 0) return { jobs: [] };
    }
    return {
      jobs: jobs.map((j) => ({
        jobId: j.id,
        callId: j.callId,
        kind: j.kind,
        priority: j.priority,
        attempt: j.attempts,
        // Claude batch this job is already in (sent before a worker restart): wait for it instead of resending.
        batchId: j.batchId ?? null,
        mimeType: byId.get(j.callId)?.mimeType ?? null,
        durationS: byId.get(j.callId)?.durationS ?? null,
        audioPath: `/internal/audio/${j.callId}`,
        ...(j.kind === "transcribe" ? { firefliesUploaded: inFireflies.has(j.callId), keyterms: keyterms?.get(j.callId) ?? [] } : {}),
        maskPii,
        ...aiOpts(j.kind),
        // Summaries: the staff member on the call, so Claude can tell Agent from Customer.
        ...(READS.includes(j.kind)
          ? { agentName: byId.get(j.callId)?.user.name ?? byId.get(j.callId)?.user.email ?? null, customer: customers.get(j.callId) ?? null }
          : {}),
        // Our own terms and names: a misheard word is often one of these.
        ...(j.kind === "translate" ? { words } : {}),
        ...(j.kind === "score"
          ? (() => {
              const s = scripts.get(j.callId);
              return { scriptId: s?.id ?? null, script: s ? { name: s.name, sections: s.sections } : null };
            })()
          : {}),
        ...(j.kind === "brief"
          ? (() => {
              const ctx = contexts.get(j.id) ?? null;
              return { agentName: ctx?.agentName ?? null, context: ctx };
            })()
          : {}),
      })),
    };
  });

  app.addContentTypeParser(ALLOWED_AUDIO_MIME, (_req, _payload, done) => done(null));

  /** Compress job result: the re-encoded audio replaces the original (which is kept on any failure). */
  app.put<{ Params: { callId: string } }>("/internal/calls/:callId/audio-compressed", auth, async (req) => {
    const callId = z.uuid().parse(req.params.callId);
    return storeCompressedAudio(deps, req, callId, CompressQuery.parse(req.query));
  });

  app.get<{ Params: { callId: string } }>("/internal/audio/:callId", auth, async (req, reply) => {
    const callId = z.uuid().parse(req.params.callId);
    const call = await deps.db.call.findUnique({ where: { id: callId }, select: { filePath: true, mimeType: true } });
    if (!call?.filePath) throw new HttpError(404, "No audio");
    reply.header("content-type", call.mimeType ?? "application/octet-stream");
    reply.header("content-length", await deps.storage.size(call.filePath));
    return reply.send(deps.storage.read(call.filePath));
  });

  /**
   * As stored by default: a translate job writes these rows back, so they must be the originals.
   * ?tidy=1 (summaries, coaching): joined rows and corrected names, as people see them.
   */
  app.get<{ Params: { callId: string } }>("/internal/transcripts/:callId", auth, async (req) => {
    const callId = z.uuid().parse(req.params.callId);
    const t = await deps.db.transcript.findUnique({
      where: { callId },
      select: { callId: true, text: true, language: true, segments: true, textEn: true, call: { select: { contactName: true, phoneE164: true, user: { select: { name: true } } } } },
    });
    if (!t) throw new HttpError(404, "No transcript");
    const { call, ...stored } = t;
    if (z.object({ tidy: z.string().optional() }).parse(req.query).tidy !== "1") return stored;
    const contact = call.phoneE164 ? await deps.db.contact.findUnique({ where: { phoneE164: call.phoneE164 }, select: { name: true } }) : null;
    return tidyTranscript(stored, (await loadFixer(deps.db))({ agent: call.user.name, customer: contact?.name ?? call.contactName }));
  });

  app.post<{ Params: { jobId: string } }>("/internal/jobs/:jobId/heartbeat", auth, async (req, reply) => {
    const jobId = z.uuid().parse(req.params.jobId);
    const { workerId } = z.object({ workerId: z.string().max(100) }).parse(req.body);
    await touchWorker(deps.db, workerId);
    if (!(await heartbeatJob(deps.db, jobId, workerId))) throw new HttpError(409, "Job is not locked by this worker");
    return reply.code(204).send();
  });

  /** After sending a Claude batch: remember its id on the jobs, so a restarted worker can resume it. */
  app.post("/internal/jobs/batch-ref", auth, async (req) => {
    const body = z.object({
      workerId: z.string().max(100),
      jobIds: z.array(z.uuid()).min(1).max(1000),
      batchId: z.string().min(1).max(200),
    }).parse(req.body);
    return { updated: await setJobBatch(deps.db, body.jobIds, body.workerId, body.batchId) };
  });

  /** Worker shutdown: put a held job straight back in the queue (attempt not counted, batch id kept). */
  app.post<{ Params: { jobId: string } }>("/internal/jobs/:jobId/release", auth, async (req, reply) => {
    const jobId = z.uuid().parse(req.params.jobId);
    const { workerId } = z.object({ workerId: z.string().max(100) }).parse(req.body);
    if (!(await releaseJob(deps.db, jobId, workerId))) throw new HttpError(409, "Job is not locked by this worker");
    return reply.code(204).send();
  });

  // Long calls produce large transcripts + segment lists.
  const resultOpts = { ...auth, bodyLimit: 20 * 1024 * 1024 };
  app.post<{ Params: { jobId: string } }>("/internal/jobs/:jobId/result", resultOpts, async (req, reply) => {
    const jobId = z.uuid().parse(req.params.jobId);
    const body = Result.parse(req.body);
    if (!body.ok && body.usage && body.model) await recordTranslationCost(deps.db, jobId, body.model, body.usage);
    // What to queue next comes from Settings (AI, Privacy & data); env only until an admin saves.
    const [ai, data] = await Promise.all([getAiSettings(deps.db, deps.config), getDataSettings(deps.db, deps.config)]);
    const ok = body.ok
      ? await completeJob(deps.db, jobId, body.workerId, body, {
          translate: ai.translate,
          compress: data.autoCompress,
          summarize: ai.summarize,
          coaching: ai.coaching,
          onDemand: ai.onDemand,
          internalSummaries: ai.internalSummaries,
        })
      : await failJob(deps.db, jobId, body.workerId, body.error, body.retryable, { brief: ai.briefs && !ai.briefsOnOpen });
    if (!ok) throw new HttpError(409, "Job is not locked by this worker");
    return reply.code(204).send();
  });

  app.post<{ Params: { jobId: string } }>("/internal/jobs/:jobId/translation", resultOpts, async (req, reply) => {
    const jobId = z.uuid().parse(req.params.jobId);
    const body = Translation.parse(req.body);
    const { summarize, coaching, onDemand, internalSummaries } = await getAiSettings(deps.db, deps.config);
    if (!(await completeTranslation(deps.db, jobId, body.workerId, body, { summarize, coaching, onDemand, internalSummaries }))) {
      throw new HttpError(409, "Job is not a translate job locked by this worker");
    }
    return reply.code(204).send();
  });

  app.post<{ Params: { jobId: string } }>("/internal/jobs/:jobId/summary", resultOpts, async (req, reply) => {
    const jobId = z.uuid().parse(req.params.jobId);
    const body = Summary.parse(req.body);
    const ai = await getAiSettings(deps.db, deps.config);
    // AI on click: the score is only made when someone asks for it (requestAi), not after every summary.
    if (!(await completeSummary(deps.db, jobId, body.workerId, body, { score: ai.coaching && !ai.onDemand, brief: ai.briefs && !ai.briefsOnOpen }))) {
      throw new HttpError(409, "Job is not a summarize job locked by this worker");
    }
    return reply.code(204).send();
  });

  app.post<{ Params: { jobId: string } }>("/internal/jobs/:jobId/score", resultOpts, async (req, reply) => {
    const jobId = z.uuid().parse(req.params.jobId);
    const body = Score.parse(req.body);
    // Plans made on open: nothing to queue here, the next person to open the contact gets a new plan.
    const { briefs, briefsOnOpen } = await getAiSettings(deps.db, deps.config);
    if (!(await completeScore(deps.db, jobId, body.workerId, body, { brief: briefs && !briefsOnOpen }))) {
      throw new HttpError(409, "Job is not a score job locked by this worker");
    }
    return reply.code(204).send();
  });

  /** Next call plan for the contact of the job's call (upsert). */
  app.post<{ Params: { jobId: string } }>("/internal/jobs/:jobId/brief", resultOpts, async (req, reply) => {
    const jobId = z.uuid().parse(req.params.jobId);
    const body = Brief.parse(req.body);
    if (!(await completeBrief(deps.db, jobId, body.workerId, body))) {
      throw new HttpError(409, "Job is not a brief job locked by this worker");
    }
    return reply.code(204).send();
  });
}
