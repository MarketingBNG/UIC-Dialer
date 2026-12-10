import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useLeadOptions } from "../../components/LeadFields";
import { Button } from "../../components/ui/button";
import type { CallingGroup } from "./adminApi";
import { SwitchRow } from "../../ui";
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

/** Calling tab: whether a connected call's outcome must be picked before the rep moves on. */
export function OutcomeRequiredSection() {
  return (
    <GroupCard group="calling" title="Call outcome">
      {(data) => <OutcomeRequiredForm initial={data} />}
    </GroupCard>
  );
}

function OutcomeRequiredForm({ initial }: { initial: CallingGroup }) {
  const { value: v, set, dirty } = useDraft({ outcomeRequired: initial.outcomeRequired });
  const save = useSaveGroup("calling");
  return (
    <form
      className="mt-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty) save.mutate(v);
      }}
    >
      <SwitchRow
        label="Outcome required after a connected call"
        hint="In the phone app and the web dialer: no “Don’t log”, and the outcome prompt can’t be closed until one is picked. Calls that didn’t connect stay optional. Recommended: on."
        checked={v.outcomeRequired}
        onChange={(x) => set("outcomeRequired", x)}
      />
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={null} />
    </form>
  );
}

const NO_STATUS = "(no status)";

/** Calling tab: call lists hand out contacts in this lead status order first. */
export function LeadPrioritySection() {
  return (
    <GroupCard
      group="calling"
      title="Calling order by lead status"
      intro="Call lists give reps contacts with these Zoho lead statuses first, top to bottom. Statuses not listed come after. Leave empty to keep each list's own order."
    >
      {(data) => <LeadPriorityForm initial={data} />}
    </GroupCard>
  );
}

function LeadPriorityForm({ initial }: { initial: CallingGroup }) {
  const { value: v, set, dirty } = useDraft({ leadStatusPriority: initial.leadStatusPriority ?? [] });
  const save = useSaveGroup("calling");
  const opts = useLeadOptions();
  const list = v.leadStatusPriority;
  const addable = [...(opts.data?.leadStatuses ?? []), NO_STATUS].filter((s) => !list.includes(s));
  const put = (next: string[]) => set("leadStatusPriority", next);
  const move = (i: number, d: -1 | 1) => {
    const next = [...list];
    const j = i + d;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j]!, next[i]!];
    put(next);
  };
  return (
    <form
      className="mt-2 space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty) save.mutate(v);
      }}
    >
      {list.length === 0 ? (
        <p className="text-sm text-muted-foreground">Off: lists are called in their own order.</p>
      ) : (
        <ol className="divide-y rounded-md border">
          {list.map((s, i) => (
            <li key={s} className="flex items-center gap-2 px-2 py-1">
              <span className="w-6 text-sm text-muted-foreground">{i + 1}.</span>
              <span className="flex-1 text-sm">{s === NO_STATUS ? "No lead status" : s}</span>
              <Button type="button" variant="ghost" size="icon" aria-label={`Move ${s} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                <ChevronUp aria-hidden />
              </Button>
              <Button type="button" variant="ghost" size="icon" aria-label={`Move ${s} down`} disabled={i === list.length - 1} onClick={() => move(i, 1)}>
                <ChevronDown aria-hidden />
              </Button>
              <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${s}`} onClick={() => put(list.filter((x) => x !== s))}>
                <X aria-hidden />
              </Button>
            </li>
          ))}
        </ol>
      )}
      {addable.length > 0 && (
        <select
          aria-label="Add a lead status"
          className="h-9 rounded-md border bg-background px-2 text-sm"
          value=""
          onChange={(e) => e.target.value && put([...list, e.target.value])}
        >
          <option value="">Add a lead status…</option>
          {addable.map((s) => (
            <option key={s} value={s}>
              {s === NO_STATUS ? "No lead status" : s}
            </option>
          ))}
        </select>
      )}
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={null} />
    </form>
  );
}
