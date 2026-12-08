import { SwitchRow } from "../../ui";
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
      <section id="limits" className="mb-4 scroll-mt-20">
        <GroupCard group="data" title="Limits">
          {(data) => <DataForm initial={data} keys={["uploadsPerHour", "firefliesMaxInFlight", "maxUploadMb"]} />}
        </GroupCard>
      </section>
    </>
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
