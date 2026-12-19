import { useQuery } from "@tanstack/react-query";
import { api } from "../../api";
import { formatShortWhen } from "../../format";
import { Hint, SwitchRow } from "../../ui";
import type { DataGroup } from "./adminApi";
import { GroupCard, NumberField, SaveBar, pick, rangeError, useDraft, useSaveGroup } from "./common";

/** Privacy & data tab, under Retention: storage, nightly maintenance and export size. Each card saves only its own field. */
export function DataStorageSections() {
  return (
    <>
      <section id="storage" className="mb-4 mt-4 scroll-mt-20">
        <GroupCard group="data" title="Storage">
          {(data) => <DataForm initial={data} keys={["autoCompress"]} />}
        </GroupCard>
      </section>
      <section id="maintenance" className="mb-4 scroll-mt-20">
        <GroupCard group="data" title="Maintenance">
          {(data) => <DataForm initial={data} keys={["repairEveryMin", "nightlyRepair"]} />}
        </GroupCard>
      </section>
      <section id="data" className="mb-4 scroll-mt-20">
        <GroupCard group="data" title="Data">
          {(data) => <DataForm initial={data} keys={["exportMaxRows"]} />}
        </GroupCard>
      </section>
      <section id="phone-lists" className="mb-4 scroll-mt-20">
        <GroupCard
          group="data"
          title="Client and do-not-call lists on phones"
          intro="Phones on the current app check numbers one group at a time and never hold the lists. Older app versions still download the whole lists, which someone with a phone's sign-in could turn back into phone numbers."
        >
          {(data) => (
            <>
              <DataForm initial={data} keys={["fullListsForOldPhones", "numberLookupsPerDay"]} />
              <OldPhones />
            </>
          )}
        </GroupCard>
      </section>
      <section id="limits" className="mb-4 scroll-mt-20">
        <GroupCard group="data" title="Limits">
          {(data) => <DataForm initial={data} keys={["uploadsPerHour", "firefliesMaxInFlight", "maxUploadMb"]} />}
        </GroupCard>
      </section>
    </>
  );
}

/** Phones that downloaded the full lists in the last 14 days: update these before switching full lists off. */
function OldPhones() {
  const q = useQuery({
    queryKey: ["full-list-devices"],
    queryFn: () => api<{ items: { id: string; model: string | null; appVersion: string | null; lastAt: string; user: { name: string | null; email: string } }[] }>("/api/devices/full-lists"),
  });
  if (!q.data) return null;
  if (!q.data.items.length) return <Hint className="mt-3">No phone has downloaded the full lists in the last 14 days. You can switch them off.</Hint>;
  return (
    <div className="mt-3 text-sm">
      <p className="font-medium">Phones still on an older app ({q.data.items.length})</p>
      <ul className="mt-1 divide-y">
        {q.data.items.map((d) => (
          <li key={d.id} className="flex flex-wrap gap-x-2 py-1.5">
            <span>{d.user.name ?? d.user.email}</span>
            <span className="text-muted-foreground">
              {[d.model, d.appVersion ? `app ${d.appVersion}` : null].filter(Boolean).join(" · ")}
            </span>
            <span className="ml-auto text-muted-foreground">last {formatShortWhen(d.lastAt)}</span>
          </li>
        ))}
      </ul>
      <Hint>Update these phones (the app updates itself overnight), then switch full lists off.</Hint>
    </div>
  );
}

function DataForm({ initial, keys }: { initial: DataGroup; keys: (keyof DataGroup)[] }) {
  const { value: v, set, dirty } = useDraft<Partial<DataGroup>>(pick(initial, keys));
  const save = useSaveGroup("data");
  const ranges: Parameters<typeof rangeError>[0] = [];
  if (v.repairEveryMin !== undefined) ranges.push(["Fix recordings every", v.repairEveryMin, 5, 1440]);
  if (v.exportMaxRows !== undefined) ranges.push(["Maximum rows in one export", v.exportMaxRows, 1000, 100000]);
  if (v.uploadsPerHour !== undefined) ranges.push(["Uploads per phone per hour", v.uploadsPerHour, 1, 100000]);
  if (v.firefliesMaxInFlight !== undefined) ranges.push(["Recordings at Fireflies at once", v.firefliesMaxInFlight, 1, 500]);
  if (v.maxUploadMb !== undefined) ranges.push(["Largest recording", v.maxUploadMb, 1, 1000]);
  if (v.numberLookupsPerDay !== undefined) ranges.push(["Number checks per phone a day", v.numberLookupsPerDay, 100, 100000]);
  const invalid = ranges.length > 0 ? rangeError(ranges) : null;
  return (
    <form
      className="mt-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !invalid) save.mutate(v);
      }}
    >
      <div className="divide-y">
        {v.autoCompress !== undefined && (
          <SwitchRow
            label="Compress new recordings automatically"
            hint="Saves space; voice stays clear."
            checked={v.autoCompress}
            onChange={(x) => set("autoCompress", x)}
          />
        )}
        {v.repairEveryMin !== undefined && (
          <NumberField
            label="Fix recordings every"
            hint="Joins recordings that arrived apart from their call (shown as No recording) and removes empty copies. Runs by itself."
            suffix="minutes"
            min={5}
            max={1440}
            value={v.repairEveryMin}
            onChange={(x) => set("repairEveryMin", x)}
          />
        )}
        {v.nightlyRepair !== undefined && (
          <SwitchRow
            label="Also fix recordings attached to the wrong call (also updates Zoho)"
            hint="Runs with the fix above. Turn off to pause it."
            checked={v.nightlyRepair}
            onChange={(x) => set("nightlyRepair", x)}
          />
        )}
        {v.exportMaxRows !== undefined && (
          <NumberField
            label="Maximum rows in one export"
            suffix="rows"
            min={1000}
            max={100000}
            value={v.exportMaxRows}
            onChange={(x) => set("exportMaxRows", x)}
          />
        )}
        {v.uploadsPerHour !== undefined && (
          <NumberField
            label="Uploads per phone per hour"
            hint="How many recordings one phone can upload in an hour. Extra ones wait and retry."
            suffix="uploads"
            min={1}
            max={100000}
            value={v.uploadsPerHour}
            onChange={(x) => set("uploadsPerHour", x)}
          />
        )}
        {v.firefliesMaxInFlight !== undefined && (
          <NumberField
            label="Recordings at Fireflies at once"
            hint="How many recordings can be sent to Fireflies at the same time."
            suffix="recordings"
            min={1}
            max={500}
            value={v.firefliesMaxInFlight}
            onChange={(x) => set("firefliesMaxInFlight", x)}
          />
        )}
        {v.fullListsForOldPhones !== undefined && (
          <SwitchRow
            label="Older apps may download the full lists"
            hint="Keep on until every phone below is updated; off: older apps can't check client or do-not-call numbers until they update."
            checked={v.fullListsForOldPhones}
            onChange={(x) => set("fullListsForOldPhones", x)}
          />
        )}
        {v.numberLookupsPerDay !== undefined && (
          <NumberField
            label="Number checks per phone a day"
            hint="Groups of numbers one phone may check in a day. Far above normal use; stops a copied sign-in from pulling the lists."
            suffix="checks"
            min={100}
            max={100000}
            value={v.numberLookupsPerDay}
            onChange={(x) => set("numberLookupsPerDay", x)}
          />
        )}
        {v.maxUploadMb !== undefined && (
          <NumberField
            label="Largest recording"
            hint="Bigger recording files are refused (up to 1000 MB)."
            suffix="MB"
            min={1}
            max={1000}
            value={v.maxUploadMb}
            onChange={(x) => set("maxUploadMb", x)}
          />
        )}
      </div>
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={invalid} />
    </form>
  );
}
