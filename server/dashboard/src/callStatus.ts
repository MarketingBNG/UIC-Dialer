/**
 * The single place that turns a call's server state into plain words for sales reps.
 * Same words as the phone (android ui/calls/CallStatusText.kt). Self-contained (no imports) so the
 * server test suite can check it too (server/test/call-status-text.test.ts).
 */
export type CallStatusKey = "PENDING_UPLOAD" | "UPLOADED" | "TRANSCRIBING" | "TRANSCRIBED" | "FAILED" | "NO_RECORDING";
export type StatusTone = "gray" | "blue" | "amber" | "green" | "red";

export interface StatusText {
  label: string;
  tone: StatusTone;
  /** One sentence, shown as the badge tooltip. */
  explanation: string;
}

// Colours: green done, blue in progress, grey nothing to do. Red is never used here: nothing on a call row needs action.
const TEXT: Record<CallStatusKey, StatusText> = {
  PENDING_UPLOAD: {
    label: "Waiting to upload",
    tone: "gray",
    explanation: "The call is logged. The recording uploads from the phone, usually on Wi-Fi.",
  },
  UPLOADED: { label: "Working on transcript", tone: "blue", explanation: "The recording is here. The transcript starts soon." },
  TRANSCRIBING: { label: "Working on transcript", tone: "blue", explanation: "Turning the recording into text. This takes a few minutes." },
  TRANSCRIBED: { label: "Transcript ready", tone: "green", explanation: "The recording and its transcript are ready." },
  FAILED: {
    label: "No transcript – audio kept",
    tone: "gray",
    explanation: "We couldn't make a transcript of this recording. You can still play the audio.",
  },
  NO_RECORDING: {
    label: "No recording",
    tone: "gray",
    explanation: "This call is in the phone's call log but has no recording. If one turns up, it is added here.",
  },
};

export const callStatusText = (s: CallStatusKey): StatusText => TEXT[s];
export const CALL_STATUSES = Object.keys(TEXT) as CallStatusKey[];

/**
 * A call-log-only call (NO_RECORDING) says what happened instead: Missed, Rejected, Blocked, Voicemail or No answer.
 * Every other status reads as callStatusText. Pass mine=false when the viewer doesn't own the phone, so a
 * waiting upload reads "Waiting for phone" (the viewer can't do anything about it).
 */
export function callRowStatusText(
  s: CallStatusKey,
  logType?: string | null,
  direction?: string | null,
  durationS?: number | null,
  mine = true,
): StatusText {
  if (s === "PENDING_UPLOAD" && !mine) return { ...TEXT.PENDING_UPLOAD, label: "Waiting for phone" };
  if (s !== "NO_RECORDING") return TEXT[s];
  const t = logType ?? (direction === "MISSED" ? "MISSED" : null);
  const st = (label: string, tone: StatusTone, explanation: string): StatusText => ({ label, tone, explanation });
  // Missed/rejected are worth a call back (amber); blocked and voicemail need nothing (grey).
  if (t === "MISSED") return st("Missed", "amber", "A missed incoming call. There is no recording.");
  if (t === "REJECTED") return st("Rejected", "amber", "An incoming call that was declined. There is no recording.");
  if (t === "BLOCKED") return st("Blocked", "gray", "An incoming call from a blocked number. There is no recording.");
  if (t === "VOICEMAIL") return st("Voicemail", "gray", "The caller went to voicemail. There is no recording.");
  if ((t === "OUTGOING" || direction === "OUTGOING") && !durationS) {
    return st("No answer", "gray", "An outgoing call that wasn't answered. There is no recording.");
  }
  return TEXT.NO_RECORDING;
}

/** Inputs for the "why is there no transcript / summary" sentence (fields of the call detail API). */
export interface ReasonInput {
  status: CallStatusKey;
  logType?: string | null;
  direction?: string | null;
  durationS?: number | null;
  /** Why the server didn't send the recording for transcription (server src/calls/junk.ts). */
  skipReason?: string | null;
  audioDeletedAt?: string | null;
  transcript?: { text?: string | null; tag?: string | null; summary?: string | null; summaryPending?: boolean } | null;
  /** Latest transcription job (only when there is no transcript). */
  transcribeJob?: { status: string; lastError: string | null } | null;
  /** Latest summary job (only when there is a transcript without a summary). */
  summaryJob?: { status: string; lastError: string | null } | null;
  /** Settings > AI as the call page gets it: with summaries on, the page offers "Summarise" instead of this note. */
  ai?: { summaries: boolean } | null;
}


/**
 * One plain sentence saying why this call has no transcript, or no summary; null when nothing is missing or it is
 * still being worked on normally. Same words in the Calls list row (skip reasons and tags).
 */
export function noTranscriptReason(c: ReasonInput): string | null {
  const t = c.transcript;
  if (t) {
    if (t.tag === "VOICEMAIL") return "Voicemail: the other side didn't pick up, so no summary was made.";
    if (t.tag === "NO_SPEECH") return "No speech: only ringing or silence was recorded, so no summary was made.";
    if (t.tag === "NETWORK_MESSAGE") {
      return "Not connected: only a phone network message was recorded (switched off, not reachable or busy), so no summary was made.";
    }
    if (!t.text && c.audioDeletedAt) return "No transcript: it was cleared with the audio by the retention setting.";
    if (!t.text) return "No speech: the transcription service found no words in this recording.";
    if (t.summary || t.summaryPending) return null;
    const j = c.summaryJob;
    if (j?.status === "FAILED" && j.lastError !== "superseded by re-transcription") return "No summary: the AI couldn't summarise this call.";
    if (j && j.status !== "DONE" && j.status !== "FAILED") return null;
    if (c.ai?.summaries) return null; // the Summarise button is shown
    return "No summary: summaries are turned off in Settings > AI.";
  }
  if (c.skipReason === "ON_TAP") return "Not transcribed yet: older calls are transcribed only when someone taps Transcribe (saves transcription minutes).";
  if (c.skipReason === "TOO_SHORT") return "Not transcribed: the call was too short (Settings > AI > Transcription gate).";
  if (c.skipReason === "NOT_CONNECTED") return "Not transcribed: the call didn't connect (missed / rejected).";
  if (c.status === "NO_RECORDING") {
    const lt = c.logType ?? (c.direction === "MISSED" ? "MISSED" : null);
    if (lt === "MISSED") return "No recording: this was a missed call.";
    if (lt === "REJECTED") return "No recording: the call was declined.";
    if (lt === "BLOCKED") return "No recording: the call came from a blocked number.";
    if (lt === "VOICEMAIL") return "No recording: the caller went to voicemail.";
    if ((lt === "OUTGOING" || c.direction === "OUTGOING") && !c.durationS) return "No recording: the call wasn't answered.";
    return "No recording: the phone didn't record this call.";
  }
  if (c.audioDeletedAt) return "Not transcribed: the recording was deleted by the retention setting.";
  if (c.status === "PENDING_UPLOAD") return "Waiting: the phone hasn't uploaded the recording yet.";
  const j = c.transcribeJob;
  const err = j?.lastError ?? "";
  if (c.status === "FAILED" || j?.status === "FAILED") {
    return "Not transcribed: the transcription service couldn't process this recording. You can still play it.";
  }
  if (j?.status === "WAITING_BUDGET") {
    if (err.startsWith("WAITING_BUDGET: FIREFLIES")) return "Working on it: the recording is with the transcription service.";
    if (err.includes("backlog limit")) return "Waiting: this month's budget for older recordings is used up, it will be transcribed next month.";
    if (err.startsWith("WAITING_BUDGET: BUDGET")) return "Waiting: monthly transcription budget reached, it will be transcribed next month.";
    if (err.startsWith("WAITING_BUDGET: BATCH_GATE")) return "Waiting: older recordings are transcribed only after an admin approves more of them.";
    if (err.startsWith("WAITING_BUDGET: DISABLED")) return "Waiting: an admin has paused transcription.";
    if (err.startsWith("WAITING_BUDGET: BLOCKED")) return "Waiting: the transcription service is paused for now, it will retry by itself.";
    if (err.startsWith("WAITING_BUDGET: IN_FLIGHT")) return "Waiting: many calls are being transcribed, this one is next in line.";
    return "Waiting: in line for transcription.";
  }
  return null;
}

/** Short Calls-list label for a recording that won't get a transcript or summary; null to use the status label. */
export function junkRowLabel(skipReason?: string | null, tag?: string | null): StatusText | null {
  const st = (label: string, explanation: string): StatusText => ({ label, tone: "gray", explanation });
  if (skipReason === "ON_TAP") return { label: "Tap to transcribe", tone: "blue", explanation: "Not transcribed yet: older calls are transcribed only when someone taps Transcribe (saves transcription minutes)." };
  if (skipReason === "TOO_SHORT") return st("Too short", "Not transcribed: the call was too short (Settings > AI > Transcription gate).");
  if (skipReason === "NOT_CONNECTED") return st("Not connected", "Not transcribed: the call didn't connect (missed / rejected).");
  if (tag === "VOICEMAIL") return st("Voicemail", "Voicemail: the other side didn't pick up, so no summary was made.");
  if (tag === "NO_SPEECH") return st("No speech", "No speech: only ringing or silence was recorded, so no summary was made.");
  if (tag === "NETWORK_MESSAGE") return st("Not connected", "Only a phone network message was recorded, so no summary was made.");
  return null;
}
