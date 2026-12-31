import { useId } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { SwitchRow } from "../../ui";
import type { AiGroup, AiGroupView, AiModels, GroupTypes, ModelId } from "./adminApi";
import { GroupCard, NumberField, SaveBar, rangeError, useDraft, useSaveGroup } from "./common";

const LANGUAGE_NAMES: Record<string, string> = {
  hi: "Hindi",
  en: "English",
  ta: "Tamil",
  te: "Telugu",
  mr: "Marathi",
  gu: "Gujarati",
  bn: "Bengali",
  kn: "Kannada",
  ml: "Malayalam",
  pa: "Punjabi",
};

const MODEL_FEATURES: [keyof AiModels, string][] = [
  ["translate", "Translation"],
  ["summary", "Summary"],
  ["score", "Coaching"],
  ["brief", "Next call plan"],
];

/** AI tab (admin): summaries, translation, coaching, next call plans, model per feature and call language. */
export function AiTab() {
  return (
    <div className="space-y-6">
      <GroupCard group="ai" title="AI" intro="Each feature adds AI work per call, counted in the monthly AI budget.">
        {(data) => <AiForm initial={data} />}
      </GroupCard>
      <GroupCard group="ai" title="Words and names to get right" intro="Spelled this way in transcripts: “USA India CFO”, not “usa india cfo”. ElevenLabs also listens for them; Fireflies can't.">
        {(data) => <WordsForm initial={data} />}
      </GroupCard>
      <GroupCard group="ai" title="Transcription gate" intro="Calls that are not worth transcribing, so they don't use the transcription budget.">
        {(data) => <GateForm initial={data} />}
      </GroupCard>
    </div>
  );
}

const MAX_WORDS = 75;
/** One per line (commas work too), without blanks or repeats. */
const parseWords = (text: string) => {
  const seen = new Map<string, string>();
  for (const w of text.split(/[\n,]/).map((x) => x.trim().replace(/\s+/g, " "))) if (w && !seen.has(w.toLowerCase())) seen.set(w.toLowerCase(), w);
  return [...seen.values()];
};

function WordsForm({ initial }: { initial: AiGroupView }) {
  const start = { text: initial.transcribeWords.join("\n"), names: initial.transcribeNames, tidy: initial.tidyTranscripts };
  const { value: v, set, dirty } = useDraft(start);
  const save = useSaveGroup("ai");
  const id = useId();
  const words = parseWords(v.text);
  const bad = words.find((w) => w.length > 50 || w.split(" ").length > 5 || /[<>{}[\]\\]/.test(w));
  const invalid = words.length > MAX_WORDS ? `At most ${MAX_WORDS} words and names (now ${words.length})` : bad ? `Too long, or has a symbol that isn't allowed: ${bad.slice(0, 60)}` : null;
  return (
    <form
      className="mt-2 space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!dirty || invalid) return;
        save.mutate({ ...(v.text !== start.text ? { transcribeWords: words } : {}), ...(v.names !== start.names ? { transcribeNames: v.names } : {}), ...(v.tidy !== start.tidy ? { tidyTranscripts: v.tidy } : {}) });
      }}
    >
      <div>
        <Label htmlFor={id}>Words and names, one per line</Label>
        <Textarea id={id} rows={10} className="mt-1 max-h-96" value={v.text} onChange={(e) => set("text", e.target.value)} />
        <p className="mt-1 text-xs text-muted-foreground">
          {words.length} of {MAX_WORDS}. Add words that come out wrong: services, forms, banks, and colleagues who don't use UIC. Leave out everyday words.
        </p>
      </div>
      <SwitchRow
        label="Also use the names of the people on the call"
        hint="Adds the staff member, the customer and their company, and the first names of everyone who uses UIC."
        checked={v.names}
        onChange={(x) => set("names", x)}
      />
      <SwitchRow
        label="Tidy transcripts"
        hint="Joins sentences that were cut into pieces and corrects capitals, “ma'am” and the names above, on old calls too. The original transcript is kept; turn this off to see it."
        checked={v.tidy}
        onChange={(x) => set("tidy", x)}
      />
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={invalid} />
    </form>
  );
}

type Gate = Pick<AiGroup, "skipShortSeconds" | "skipNotConnected" | "tagJunkTranscripts">;

function GateForm({ initial }: { initial: AiGroupView }) {
  const start: Gate = {
    skipShortSeconds: initial.skipShortSeconds,
    skipNotConnected: initial.skipNotConnected,
    tagJunkTranscripts: initial.tagJunkTranscripts,
  };
  const { value: v, set, dirty } = useDraft(start);
  const save = useSaveGroup("ai");
  const invalid = rangeError([["Skip calls shorter than", v.skipShortSeconds, 0, 60]]);
  return (
    <form
      className="mt-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!dirty || invalid) return;
        const patch: Partial<Gate> = {};
        for (const k of Object.keys(start) as (keyof Gate)[]) if (v[k] !== start[k]) Object.assign(patch, { [k]: v[k] });
        save.mutate(patch);
      }}
    >
      <div className="divide-y">
        <NumberField
          label="Skip calls shorter than"
          hint="Very short recordings are almost always ringing or a hang-up. 0 = transcribe every call."
          suffix="seconds"
          min={0}
          max={60}
          value={v.skipShortSeconds}
          onChange={(x) => set("skipShortSeconds", x)}
        />
        <SwitchRow
          label="Skip calls that didn't connect (missed / rejected / blocked / voicemail)"
          hint="Uses the phone's call log, so no audio is sent."
          checked={v.skipNotConnected}
          onChange={(x) => set("skipNotConnected", x)}
        />
        <SwitchRow
          label="Mark voicemail, no-speech and network messages after transcription"
          hint="Marked calls get no summary and don't count as connected. Off: new transcripts are never marked."
          checked={v.tagJunkTranscripts}
          onChange={(x) => set("tagJunkTranscripts", x)}
        />
      </div>
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={invalid} />
    </form>
  );
}
/** Old name, kept for existing imports. */
export const AiHintsTab = AiTab;

type DraftModels = Record<keyof AiModels, ModelId | "">;
type Draft = Omit<AiGroup, "models" | "transcribeWords" | "transcribeNames" | "tidyTranscripts" | keyof Gate> & { models: DraftModels };

/** Only what the admin changed (and only the model choices that changed), so nothing else gets pinned. */
function changes(start: Draft, v: Draft): GroupTypes["ai"]["patch"] {
  const out: GroupTypes["ai"]["patch"] = {};
  for (const k of ["summarize", "coaching", "briefs", "briefsOnOpen", "translate", "onDemand", "backlogAuto", "internalSummaries"] as const) if (v[k] !== start[k]) out[k] = v[k];
  if (v.scoreMinSeconds !== start.scoreMinSeconds) out.scoreMinSeconds = v.scoreMinSeconds;
  if (v.scoreMinClarity !== start.scoreMinClarity) out.scoreMinClarity = v.scoreMinClarity;
  if (v.transcribeLanguage !== start.transcribeLanguage) out.transcribeLanguage = v.transcribeLanguage;
  const models: Partial<AiModels> = {};
  for (const [k] of MODEL_FEATURES) {
    const m = v.models[k];
    if (m && m !== start.models[k]) models[k] = m;
  }
  if (Object.keys(models).length > 0) out.models = models;
  return out;
}

function AiForm({ initial }: { initial: AiGroupView }) {
  // A model never saved shows as "Server default" ("") so the page never claims a model that isn't in use.
  const saved = new Set(initial.savedModels ?? []);
  const startModels = Object.fromEntries(MODEL_FEATURES.map(([k]) => [k, saved.has(k) ? initial.models[k] : ""])) as DraftModels;
  const start: Draft = {
    summarize: initial.summarize,
    coaching: initial.coaching,
    briefs: initial.briefs,
    briefsOnOpen: initial.briefsOnOpen,
    translate: initial.translate,
    onDemand: initial.onDemand,
    backlogAuto: initial.backlogAuto,
    scoreMinSeconds: initial.scoreMinSeconds,
    scoreMinClarity: initial.scoreMinClarity,
    internalSummaries: initial.internalSummaries,
    models: startModels,
    transcribeLanguage: initial.transcribeLanguage,
  };
  const { value: v, set, dirty } = useDraft(start);
  const save = useSaveGroup("ai");
  const invalid = rangeError([["Shortest call to score", v.scoreMinSeconds, 0, 600], ["Least clear call to score", v.scoreMinClarity, 0, 100]]);
  const langId = useId();
  // Only known once a worker claimed such a job in the last 10 minutes.
  const workerOff = [v.coaching && initial.workerScoring === false && "coaching", v.briefs && !v.briefsOnOpen && initial.workerBriefs === false && "next call plans"].filter(Boolean);
  const needsSummary = "Coaching and next call plans only run after a summary. Turn this on to use them.";
  return (
    <form
      className="mt-2 space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !invalid) save.mutate(changes(start, v));
      }}
    >
      <div className="divide-y">
        <SwitchRow
          label={v.onDemand ? "AI summaries (summary, action items, sentiment)" : "Summarize every call (AI summary, action items, sentiment)"}
          hint={needsSummary}
          checked={v.summarize}
          onChange={(x) => set("summarize", x)}
        />
        <SwitchRow
          label="Summaries for internal calls"
          hint="Calls between our own people are always transcribed and translated, never coached and not sent to Zoho. Off: no summary either (saves AI credits)."
          checked={v.internalSummaries}
          disabled={!v.summarize}
          onChange={(x) => set("internalSummaries", x)}
        />
        <SwitchRow
          label="Only when someone clicks (saves AI credits)"
          hint={
            v.onDemand
              ? "Summaries and coaching are made only when someone clicks Summarise or Score this call on a call. Zoho gets the summary after the click. Next call plans are built only from calls that were summarised."
              : "Off: every call is summarised (and scored, with coaching on) automatically."
          }
          checked={v.onDemand}
          disabled={!v.summarize}
          onChange={(x) => set("onDemand", x)}
        />
        <SwitchRow
          label="Transcribe older calls automatically"
          hint={
            v.backlogAuto
              ? "Older calls (from the phones' history and imports) are transcribed and translated in the background. New calls are always transcribed."
              : "Off: older calls are transcribed only when someone taps Transcribe on the call, so they use no transcription minutes or translation until then. New calls are always transcribed."
          }
          checked={v.backlogAuto}
          onChange={(x) => set("backlogAuto", x)}
        />
        <SwitchRow
          label="Translate transcripts to English"
          hint="Summaries use the English text; when off they use the original transcript."
          checked={v.translate}
          onChange={(x) => set("translate", x)}
        />
        <SwitchRow
          label={v.onDemand ? "Coaching (call score)" : "Coaching after each call"}
          hint={v.summarize ? "Scores each summarized call and lists what went well and what to do better next time." : needsSummary}
          checked={v.coaching}
          disabled={!v.summarize}
          onChange={(x) => set("coaching", x)}
        />
        <NumberField
          label="Shortest call to score"
          hint="Shorter calls show “Too short to score”: they would get a low score just for being short. Scores made earlier are hidden, not deleted. 0 = score every call."
          suffix="seconds"
          min={0}
          max={600}
          value={v.scoreMinSeconds}
          onChange={(x) => set("scoreMinSeconds", x)}
        />
        <NumberField
          label="Least clear call to score"
          hint="The summary rates how much of a call can be understood, 0 to 100. Below this, the call shows “Too unclear to score”, so nobody is judged by a garbled transcript. 0 = score every call."
          suffix="out of 100"
          min={0}
          max={100}
          value={v.scoreMinClarity}
          onChange={(x) => set("scoreMinClarity", x)}
        />
        <SwitchRow
          label="Next call plans"
          hint={v.summarize ? "Before calling a contact, shows a goal, an opener and talking points built from earlier calls." : needsSummary}
          checked={v.briefs}
          disabled={!v.summarize}
          onChange={(x) => set("briefs", x)}
        />
        <SwitchRow
          label="Make plans only when someone opens the contact (saves AI credits)"
          hint={
            v.briefsOnOpen
              ? "A new plan is made when someone opens the contact and there was a call since the last plan. It takes about half a minute the first time."
              : "Off: a new plan is made after every call, even if nobody opens the contact."
          }
          checked={v.briefsOnOpen}
          disabled={!v.summarize || !v.briefs}
          onChange={(x) => set("briefsOnOpen", x)}
        />
      </div>
      {workerOff.length > 0 && v.summarize && (
        <Alert>
          <AlertDescription>
            No {workerOff.join(" or ")} made in the last 10 minutes. That's normal when no calls have finished yet; new ones
            appear a minute or two after each call.
          </AlertDescription>
        </Alert>
      )}

      <div>
        <h3 className="font-medium">AI quality per feature</h3>
        <p className="mt-1 text-xs text-muted-foreground">Higher quality costs more per call.</p>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          {MODEL_FEATURES.map(([k, label]) => (
            <ModelSelect
              key={k}
              label={label}
              value={v.models[k]}
              choices={initial.modelChoices}
              onChange={(m) => set("models", { ...v.models, [k]: m })}
            />
          ))}
        </div>
      </div>

      <div>
        <Label htmlFor={langId}>Main call language</Label>
        <select
          id={langId}
          className="mt-1 block h-9 rounded-md border bg-background px-2 text-sm"
          value={v.transcribeLanguage ?? ""}
          onChange={(e) => set("transcribeLanguage", e.target.value || null)}
        >
          <option value="">Auto-detect</option>
          {initial.languages.map((l) => (
            <option key={l} value={l}>
              {LANGUAGE_NAMES[l] ?? l}
            </option>
          ))}
        </select>
        <p className="mt-1 text-xs text-muted-foreground">Auto-detect is best for mixed calls: with one language chosen, speech in another (like Gujarati) can go missing.</p>
      </div>
      <p className="text-sm text-muted-foreground">
        Transcription service: {initial.provider ?? "not reported yet"} (set by the server team)
      </p>
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={invalid} />
    </form>
  );
}

function ModelSelect({
  label,
  value,
  choices,
  onChange,
}: {
  label: string;
  value: ModelId | "";
  choices: { id: ModelId; label: string }[];
  onChange: (m: ModelId) => void;
}) {
  const id = useId();
  return (
    <div>
      <Label htmlFor={id}>{label}</Label>
      <select
        id={id}
        className="mt-1 block h-9 w-full rounded-md border bg-background px-2 text-sm"
        value={value}
        onChange={(e) => onChange(e.target.value as ModelId)}
      >
        {value === "" && <option value="">Server default</option>}
        {choices.map((c) => (
          <option key={c.id} value={c.id}>
            {c.label}
          </option>
        ))}
      </select>
    </div>
  );
}
