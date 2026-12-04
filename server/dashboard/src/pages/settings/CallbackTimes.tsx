import type { CallingGroup } from "./adminApi";
import { GroupCard, HourSelect, NumberField, SaveBar, rangeError, useDraft, useSaveGroup } from "./common";

/** Calling tab: follow-up quick picks (Tomorrow / Next week / Next month) and the three time slots. */
export function CallbackTimesSection() {
  return (
    <GroupCard group="calling" title="Callback times" intro="Times are in each phone's own time zone. Phones pick changes up on their next sync.">
      {(data) => <CallbackForm initial={data} />}
    </GroupCard>
  );
}

function CallbackForm({ initial }: { initial: CallingGroup }) {
  const { value: v, set, dirty } = useDraft({ callbackDefaultHour: initial.callbackDefaultHour, slotHours: initial.slotHours });
  const save = useSaveGroup("calling");
  const s = v.slotHours;
  const invalid = s.morning < s.afternoon && s.afternoon < s.evening ? null : "Morning must come before afternoon, and afternoon before evening.";
  return (
    <form
      className="mt-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !invalid) save.mutate(v);
      }}
    >
      <HourSelect
        label="Default follow-up time (Tomorrow / Next week / Next month)"
        value={v.callbackDefaultHour}
        onChange={(h) => set("callbackDefaultHour", h)}
      />
      <div className="grid gap-x-4 sm:grid-cols-3">
        <HourSelect label="Morning slot" value={s.morning} onChange={(h) => set("slotHours", { ...s, morning: h })} />
        <HourSelect label="Afternoon slot" value={s.afternoon} onChange={(h) => set("slotHours", { ...s, afternoon: h })} />
        <HourSelect label="Evening slot" value={s.evening} onChange={(h) => set("slotHours", { ...s, evening: h })} />
      </div>
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={invalid} />
    </form>
  );
}

/** Calling tab: how long a calling list keeps a contact reserved for the rep who opened it. */
export function ListHoldSection() {
  return (
    <GroupCard group="calling" title="List hold time">
      {(data) => <ListHoldForm initial={data} />}
    </GroupCard>
  );
}

function ListHoldForm({ initial }: { initial: CallingGroup }) {
  const { value: v, set, dirty } = useDraft({ listHoldMin: initial.listHoldMin });
  const save = useSaveGroup("calling");
  const invalid = rangeError([["Hold a list contact", v.listHoldMin, 5, 240]]);
  return (
    <form
      className="mt-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !invalid) save.mutate(v);
      }}
    >
      <NumberField
        label="Hold a list contact for a rep for"
        hint="Other reps on the same list skip that contact meanwhile."
        suffix="minutes"
        min={5}
        max={240}
        value={v.listHoldMin}
        onChange={(x) => set("listHoldMin", x)}
      />
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={invalid} />
    </form>
  );
}
