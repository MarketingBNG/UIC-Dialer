import { describe, expect, it } from "vitest";
import { CALL_STATUSES, callRowStatusText, callStatusText } from "../dashboard/src/callStatus.js";

describe("dashboard call status words", () => {
  it("maps every server state to a plain label with an explanation", () => {
    expect(CALL_STATUSES.map((s) => callStatusText(s).label)).toEqual([
      "Waiting to upload",
      "Working on transcript",
      "Working on transcript",
      "Transcript ready",
      "No transcript – audio kept",
      "No recording",
    ]);
    for (const s of CALL_STATUSES) {
      expect(callStatusText(s).explanation.length).toBeGreaterThan(0);
      expect(callStatusText(s).label).not.toMatch(/Queued|Pending|_/);
    }
  });

  it("says what happened to a call with no recording", () => {
    expect(callRowStatusText("NO_RECORDING", "MISSED").label).toBe("Missed");
    expect(callRowStatusText("NO_RECORDING", "REJECTED").label).toBe("Rejected");
    expect(callRowStatusText("NO_RECORDING", "OUTGOING", "OUTGOING", 0).label).toBe("No answer");
    expect(callRowStatusText("NO_RECORDING", "INCOMING", "INCOMING", 40).label).toBe("No recording");
    expect(callRowStatusText("TRANSCRIBED", "MISSED").label).toBe("Transcript ready");
  });
});

describe("why there is no transcript / summary", () => {
  it("gives one plain sentence per state", async () => {
    const { noTranscriptReason: r, junkRowLabel } = await import("../dashboard/src/callStatus.js");
    expect(r({ status: "UPLOADED", skipReason: "TOO_SHORT" })).toBe("Not transcribed: the call was too short (Settings > AI > Transcription gate).");
    expect(r({ status: "UPLOADED", skipReason: "NOT_CONNECTED" })).toBe("Not transcribed: the call didn't connect (missed / rejected).");
    expect(r({ status: "TRANSCRIBED", transcript: { text: "x", tag: "VOICEMAIL" } })).toBe("Voicemail: the other side didn't pick up, so no summary was made.");
    expect(r({ status: "TRANSCRIBED", transcript: { text: "", tag: "NO_SPEECH" } })).toMatch(/^No speech: only ringing or silence/);
    expect(r({ status: "TRANSCRIBED", transcript: { text: "x", tag: "NETWORK_MESSAGE" } })).toMatch(/^Not connected: only a phone network message/);
    expect(r({ status: "UPLOADED", transcribeJob: { status: "WAITING_BUDGET", lastError: "WAITING_BUDGET: BUDGET 1+1 min would exceed the monthly limit of 9 min" } }))
      .toBe("Waiting: monthly transcription budget reached, it will be transcribed next month.");
    expect(r({ status: "UPLOADED", transcribeJob: { status: "WAITING_BUDGET", lastError: "WAITING_BUDGET: FIREFLIES: uploaded" } })).toMatch(/^Working on it/);
    expect(r({ status: "NO_RECORDING", logType: "INCOMING", durationS: 30 })).toBe("No recording: the phone didn't record this call.");
    expect(r({ status: "NO_RECORDING", logType: "MISSED" })).toBe("No recording: this was a missed call.");
    expect(r({ status: "FAILED" })).toMatch(/^Not transcribed: the transcription service couldn't/);
    expect(r({ status: "PENDING_UPLOAD" })).toMatch(/^Waiting: the phone hasn't uploaded/);
    expect(r({ status: "TRANSCRIBED", transcript: { text: "real talk", summary: null }, summaryJob: { status: "FAILED", lastError: "boom" } })).toBe("No summary: the AI couldn't summarise this call.");
    expect(r({ status: "TRANSCRIBED", transcript: { text: "real talk", summary: "s" } })).toBeNull();
    expect(r({ status: "UPLOADED", transcribeJob: { status: "QUEUED", lastError: null } })).toBeNull();
    expect(junkRowLabel("TOO_SHORT", null)?.label).toBe("Too short");
    expect(junkRowLabel(null, "VOICEMAIL")?.label).toBe("Voicemail");
    expect(junkRowLabel(null, null)).toBeNull();
  });
});
