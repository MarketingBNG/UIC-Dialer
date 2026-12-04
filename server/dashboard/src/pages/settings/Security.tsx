import type { SecurityGroup, SecurityView } from "./adminApi";
import { GroupCard, NumberField, SaveBar, rangeError, useDraft, useSaveGroup } from "./common";

const COUNTRY_NAMES: Record<string, string> = { IN: "India", US: "United States", GB: "United Kingdom", CA: "Canada", AU: "Australia" };

/** Security tab (admin): how long staff stay signed in, plus the sign-in rules only the server team can change. */
export function SecurityTab() {
  return (
    <GroupCard group="security" title="Security" intro="How long staff stay signed in.">
      {(data) => <SecurityForm initial={data} />}
    </GroupCard>
  );
}

function SecurityForm({ initial }: { initial: SecurityView }) {
  const { value: v, set, dirty } = useDraft<SecurityGroup>({ sessionIdleDays: initial.sessionIdleDays, sessionMaxDays: initial.sessionMaxDays });
  const save = useSaveGroup("security");
  const invalid =
    rangeError([
      ["Sign staff out after days without use", v.sessionIdleDays, 1, 90],
      ["Sign in again every", v.sessionMaxDays, 1, 365],
    ]) ?? (v.sessionMaxDays < v.sessionIdleDays ? "\"Sign in again every\" must be at least as many days as the sign out without use." : null);
  const country = COUNTRY_NAMES[initial.info.defaultCountry] ?? initial.info.defaultCountry;
  return (
    <form
      className="mt-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !invalid) save.mutate(v);
      }}
    >
      <div className="divide-y">
        <NumberField
          label="Sign staff out after this many days without use"
          suffix="days"
          min={1}
          max={90}
          value={v.sessionIdleDays}
          onChange={(x) => set("sessionIdleDays", x)}
        />
        <NumberField
          label="Ask everyone to sign in again every"
          hint="Also applies to people who are signed in now."
          suffix="days"
          min={1}
          max={365}
          value={v.sessionMaxDays}
          onChange={(x) => set("sessionMaxDays", x)}
        />
      </div>
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={invalid} />
      <p className="mt-4 border-t pt-4 text-sm text-muted-foreground">
        {initial.info.autoAddDomain
          ? `Staff from ${initial.info.autoAddDomain} can sign in automatically. `
          : "Only people added on the Users page can sign in. "}
        Default country for numbers: {country}. Ask the server team to change these.
      </p>
    </form>
  );
}
