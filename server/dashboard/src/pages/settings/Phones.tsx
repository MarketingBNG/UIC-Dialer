import type { CallingGroup, RecordingRules } from "./adminApi";
import { GroupCard, HourSelect, NumberField, SaveBar, rangeError, useDraft, useSaveGroup } from "./common";

/** Phones tab (admin): morning reminder default and recording rules. Phones pick them up on their next sync. */
export function PhonesTab() {
  return (
    <>
      <section id="reminder" className="mb-4 scroll-mt-20">
        <GroupCard group="calling" title="Morning reminder">
          {(data) => <ReminderForm initial={data} />}
        </GroupCard>
      </section>
      <section id="recording" className="mb-4 scroll-mt-20">
        <GroupCard
          group="calling"
          title="Recording checks"
          intro="When a phone is flagged on the Health page, and when the rep is reminded to turn call recording on."
        >
          {(data) => <RecordingForm initial={data.recording} />}
        </GroupCard>
      </section>
      <section id="waiting" className="mb-4 scroll-mt-20">
        <GroupCard group="calling" title="Upload queue" intro="When a phone is marked Needs attention on the Health page for recordings waiting to upload.">
          {(data) => <WaitingForm initial={data} />}
        </GroupCard>
      </section>
    </>
  );
}

function ReminderForm({ initial }: { initial: CallingGroup }) {
  const { value: v, set, dirty } = useDraft({ morningReminderHour: initial.morningReminderHour, headsUpMin: initial.headsUpMin });
  const save = useSaveGroup("calling");
  const invalid = rangeError([["Heads-up before a follow-up", v.headsUpMin, 0, 120]]);
  return (
    <form
      className="mt-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !invalid) save.mutate(v);
      }}
    >
      <HourSelect
        label="Default morning summary reminder time (reps can change theirs)"
        hint="In each phone's own time zone."
        value={v.morningReminderHour}
        onChange={(h) => set("morningReminderHour", h)}
      />
      <NumberField
        label="Heads-up before a follow-up"
        hint="The phone alerts this long before the call is due, with who it is and what to say. 0 = only at the time."
        suffix="minutes"
        min={0}
        max={120}
        value={v.headsUpMin}
        onChange={(x) => set("headsUpMin", x)}
      />
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={invalid} />
    </form>
  );
}

function WaitingForm({ initial }: { initial: CallingGroup }) {
  const { value: v, set, dirty } = useDraft({ flagWaiting: initial.flagWaiting });
  const save = useSaveGroup("calling");
  const invalid = rangeError([["Recordings waiting", v.flagWaiting, 1, 100000]]);
  return (
    <form
      className="mt-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !invalid) save.mutate(v);
      }}
    >
      <NumberField
        label="Flag a phone with more than this many recordings waiting"
        suffix="recordings"
        min={1}
        max={100000}
        value={v.flagWaiting}
        onChange={(x) => set("flagWaiting", x)}
      />
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={invalid} />
    </form>
  );
}

function RecordingForm({ initial }: { initial: RecordingRules }) {
  const { value: r, set, dirty } = useDraft<RecordingRules>(initial);
  const save = useSaveGroup("calling");
  const invalid = rangeError([
    ["Calls with no recording", r.flagNoRecCalls, 1, 100],
    ["Share of calls recorded", r.flagLowRecPct, 1, 100],
    ["Calls before checking the share", r.flagLowRecMinCalls, 1, 200],
    ["Unrecorded calls before a reminder", r.nagCalls, 1, 50],
    ["Days for the reminder", r.nagDays, 1, 14],
    ["Shortest call counted", r.minCallSec, 5, 300],
  ]);
  return (
    <form
      className="mt-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !invalid) save.mutate({ recording: r });
      }}
    >
      <div className="divide-y">
        <NumberField
          label="Flag a phone after this many calls with no recording"
          suffix="calls"
          min={1}
          max={100}
          value={r.flagNoRecCalls}
          onChange={(x) => set("flagNoRecCalls", x)}
        />
        <div className="grid gap-x-4 sm:grid-cols-2">
          <NumberField
            label="Flag when under this share of calls are recorded"
            suffix="%"
            min={1}
            max={100}
            value={r.flagLowRecPct}
            onChange={(x) => set("flagLowRecPct", x)}
          />
          <NumberField
            label="…after this many calls"
            suffix="calls"
            min={1}
            max={200}
            value={r.flagLowRecMinCalls}
            onChange={(x) => set("flagLowRecMinCalls", x)}
          />
        </div>
        <div className="grid gap-x-4 sm:grid-cols-2">
          <NumberField
            label="Remind the rep after this many unrecorded calls"
            suffix="calls"
            min={1}
            max={50}
            value={r.nagCalls}
            onChange={(x) => set("nagCalls", x)}
          />
          <NumberField label="…within" suffix="days" min={1} max={14} value={r.nagDays} onChange={(x) => set("nagDays", x)} />
        </div>
        <NumberField
          label="Ignore calls shorter than"
          suffix="seconds"
          min={5}
          max={300}
          value={r.minCallSec}
          onChange={(x) => set("minCallSec", x)}
        />
      </div>
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={invalid} />
    </form>
  );
}
