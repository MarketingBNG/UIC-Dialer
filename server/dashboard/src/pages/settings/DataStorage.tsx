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
          {(data) => <DataForm initial={data} keys={["nightlyRepair"]} />}
        </GroupCard>
      </section>
      <section id="data" className="mb-4 scroll-mt-20">
        <GroupCard group="data" title="Data">
          {(data) => <DataForm initial={data} keys={["exportMaxRows"]} />}
        </GroupCard>
      </section>
    </>
  );
}

function DataForm({ initial, keys }: { initial: DataGroup; keys: (keyof DataGroup)[] }) {
  const { value: v, set, dirty } = useDraft<Partial<DataGroup>>(pick(initial, keys));
  const save = useSaveGroup("data");
  const invalid = v.exportMaxRows !== undefined ? rangeError([["Maximum rows in one export", v.exportMaxRows, 1000, 100000]]) : null;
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
        {v.nightlyRepair !== undefined && (
          <SwitchRow
            label="Nightly fix of recordings attached to the wrong call (also updates Zoho)"
            hint="Turn off to pause it."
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
      </div>
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={invalid} />
    </form>
  );
}
