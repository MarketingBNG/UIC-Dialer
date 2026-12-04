import { SwitchRow } from "../../ui";
import type { CrmGroup } from "./adminApi";
import { GroupCard, NumberField, SaveBar, rangeError, useDraft, useSaveGroup } from "./common";

/** Zoho CRM tab (admin): new Leads for unknown numbers and how long calls wait before syncing. */
export function ZohoCrmTab() {
  return (
    <GroupCard group="crm" title="Zoho CRM" intro="How calls are sent to Zoho.">
      {(data) => <CrmForm initial={data} />}
    </GroupCard>
  );
}

function CrmForm({ initial }: { initial: CrmGroup }) {
  const { value: v, set, dirty } = useDraft<CrmGroup>({
    createUnknownLeads: initial.createUnknownLeads,
    dialerSettleMin: initial.dialerSettleMin,
    summaryWaitMin: initial.summaryWaitMin,
  });
  const save = useSaveGroup("crm");
  const invalid = rangeError([
    ["Wait before sending dialer calls", v.dialerSettleMin, 0, 1440],
    ["Wait for the AI summary", v.summaryWaitMin, 0, 240],
  ]);
  return (
    <form
      className="mt-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !invalid) save.mutate(v);
      }}
    >
      <div className="divide-y">
        <SwitchRow
          label="Create a new Lead in Zoho for numbers not found there"
          checked={v.createUnknownLeads}
          onChange={(x) => set("createUnknownLeads", x)}
        />
        <NumberField
          label="Wait before sending dialer calls to Zoho"
          hint="Gives reps time to pick an outcome and add notes."
          suffix="minutes"
          min={0}
          max={1440}
          value={v.dialerSettleMin}
          onChange={(x) => set("dialerSettleMin", x)}
        />
        <NumberField
          label="Wait up to this long for the AI summary before sending the note"
          suffix="minutes"
          min={0}
          max={240}
          value={v.summaryWaitMin}
          onChange={(x) => set("summaryWaitMin", x)}
        />
      </div>
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={invalid} />
    </form>
  );
}
