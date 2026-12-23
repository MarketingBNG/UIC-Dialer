import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { api } from "../../api";
import { SwitchRow } from "../../ui";
import type { CrmGroup } from "./adminApi";
import { ZohoConnectionsCard } from "../../components/ZohoConnect";
import { GroupCard, NumberField, SaveBar, rangeError, useDraft, useSaveGroup } from "./common";

/** Zoho CRM tab (admin): new Leads for unknown numbers and how long calls wait before syncing. */
export function ZohoCrmTab() {
  return (
    <div className="space-y-5">
      <GroupCard group="crm" title="Zoho CRM" intro="How calls are sent to Zoho.">
        {(data) => <CrmForm initial={data} />}
      </GroupCard>
      <UsageCard />
      <ZohoConnectionsCard />
      <NamesCard />
    </div>
  );
}

interface NamesStatus {
  available: boolean;
  running: boolean;
  last: { at: string; zohoRecords: number; withoutName: number; filled: number } | null;
  lastError: string | null;
}
const NAMES_KEY = ["admin-settings", "crm-names"] as const;

/** Contacts with no name take the name of the Zoho Contact / Lead with the same number. */
function NamesCard() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: NAMES_KEY,
    queryFn: () => api<NamesStatus>("/api/settings/crm/names"),
    refetchInterval: (query) => (query.state.data?.running ? 3000 : false),
  });
  const run = useMutation({
    mutationFn: () => api<NamesStatus>("/api/settings/crm/names", { method: "POST" }),
    onSuccess: (d) => qc.setQueryData(NAMES_KEY, d),
    onError: (e: Error) => toast.error(e.message || "Something went wrong. Reload the page and try again."),
  });
  const d = q.data;
  return (
    <Card className="p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Names from Zoho</h2>
        <Button variant="outline" size="sm" disabled={!d?.available || d.running || run.isPending} onClick={() => run.mutate()}>
          {d?.running ? "Filling names…" : "Fill names now"}
        </Button>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        Numbers in the call logs and contacts that have no name take the name and company of the Zoho Contact or Lead with the same number (Contacts
        first). Names already in the dialer are never changed. Runs once a day and whenever a call matches Zoho.
      </p>
      {d && !d.available && <p className="mt-2 text-sm text-muted-foreground">Zoho CRM isn't connected on this server.</p>}
      {d?.last && (
        <p className="mt-2 text-sm">
          Last run {new Date(d.last.at).toLocaleString()}: read {d.last.zohoRecords.toLocaleString()} Zoho records,{" "}
          {d.last.filled.toLocaleString()} of {d.last.withoutName.toLocaleString()} unnamed contacts got a name.
        </p>
      )}
      {d?.lastError && <p className="mt-2 text-sm text-destructive">{d.lastError}</p>}
    </Card>
  );
}

function CrmForm({ initial }: { initial: CrmGroup }) {
  const { value: v, set, dirty } = useDraft<CrmGroup>({
    createUnknownLeads: initial.createUnknownLeads,
    dialerSettleMin: initial.dialerSettleMin,
    summaryWaitMin: initial.summaryWaitMin,
    fillNamesFromZoho: initial.fillNamesFromZoho,
    pullZohoLeadStatus: initial.pullZohoLeadStatus,
    fillCallFields: initial.fillCallFields,
    callPurpose: initial.callPurpose,
    syncFollowUps: initial.syncFollowUps,
    syncMissedCalls: initial.syncMissedCalls,
    useRepZoho: initial.useRepZoho,
    callbacksEveryMin: initial.callbacksEveryMin,
    callbacksAtNight: initial.callbacksAtNight,
    repRefusedRecheckHours: initial.repRefusedRecheckHours,
    apiDailyAllowance: initial.apiDailyAllowance,
  });
  const save = useSaveGroup("crm");
  const invalid = rangeError([
    ["Wait before sending dialer calls", v.dialerSettleMin, 0, 1440],
    ["Wait for the AI summary", v.summaryWaitMin, 0, 240],
    ["Check Zoho callbacks every", v.callbacksEveryMin, 1, 120],
    ["Try a refused Zoho sign-in again after", v.repRefusedRecheckHours, 0, 168],
    ["Zoho API credits per day", v.apiDailyAllowance, 1000, 10_000_000],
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
          label="Log each person's calls with their own Zoho sign-in"
          hint="People who connected their Zoho (card below) appear in Zoho as the creator of their calls. Off: every call is created by the shared account. Not connected yet: the shared account is used."
          checked={v.useRepZoho}
          onChange={(x) => set("useRepZoho", x)}
        />
        <SwitchRow
          label="Create a new Lead in Zoho for numbers not found there"
          checked={v.createUnknownLeads}
          onChange={(x) => set("createUnknownLeads", x)}
        />
        <SwitchRow
          label="Fill missing contact names from Zoho once a day"
          hint="Contacts with no name take the name of the Zoho Contact or Lead with the same number."
          checked={v.fillNamesFromZoho}
          onChange={(x) => set("fillNamesFromZoho", x)}
        />
        <SwitchRow
          label="Show Zoho's Lead Status on contacts"
          hint="Once a day, and whenever a call matches a Zoho Lead, each contact shows that Lead's status from Zoho. Read only: nothing is sent to Zoho."
          checked={v.pullZohoLeadStatus}
          onChange={(x) => set("pullZohoLeadStatus", x)}
        />
        <SwitchRow
          label="Fill Call Result and Voice Recording on Zoho calls"
          hint="Call Result comes from the rep's outcome (Interested, Not interested, No response/Busy, Requested call back); Voice Recording is the UIC link to the recording. Calls already in Zoho are filled too, a few a minute (progress on Health); off pauses that."
          checked={v.fillCallFields}
          onChange={(x) => set("fillCallFields", x)}
        />
        <label className="flex items-center justify-between gap-4 py-3">
          <span>
            <span className="block text-sm font-medium">Call Purpose on Zoho calls</span>
            <span className="block text-xs text-muted-foreground">Every call UIC logs in Zoho (except missed calls) gets this Call Purpose. Empty: left blank.</span>
          </span>
          <select
            aria-label="Call Purpose on Zoho calls"
            className="h-9 rounded-md border bg-background px-2 text-sm"
            value={v.callPurpose}
            onChange={(e) => set("callPurpose", e.target.value)}
          >
            {["", "Prospecting", "Administrative", "Negotiation", "Demo", "Project", "Desk"].map((p) => (
              <option key={p} value={p}>
                {p || "Leave empty"}
              </option>
            ))}
          </select>
        </label>
        <SwitchRow
          label="Share callbacks with Zoho"
          hint="A follow-up a rep sets in the dialer becomes a scheduled call in Zoho (moved or cancelled with it), and calls reps schedule in Zoho show in their Today day view."
          checked={v.syncFollowUps}
          onChange={(x) => set("syncFollowUps", x)}
        />
        <SwitchRow
          label="Send missed calls to Zoho"
          hint="Missed calls on reps' phones (last 48 hours) are logged in Zoho on the matching Lead or Contact, so call logging in the Zoho CRM phone app can be turned off. Numbers not in Zoho are skipped (a missed call never creates a Lead)."
          checked={v.syncMissedCalls}
          onChange={(x) => set("syncMissedCalls", x)}
        />
        <NumberField
          label="Wait before sending dialer calls to Zoho"
          hint="Gives reps time to pick an outcome, and the Zoho CRM phone app time to log its own copy (the dialer then fills that one in instead of adding a second). The call is updated when the recording and summary arrive. Recommended: 15."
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
        <NumberField
          label="Check Zoho for scheduled callbacks every"
          hint="Each check uses Zoho API credits. Callbacks set in the dialer go to Zoho straight away either way; this is only how soon calls scheduled inside Zoho appear in the Today view. Recommended: 10."
          suffix="minutes"
          min={1}
          max={120}
          value={v.callbacksEveryMin}
          onChange={(x) => set("callbacksEveryMin", x)}
        />
        <SwitchRow
          label="Check for callbacks at night too"
          hint="Off: no checks from 10 pm to 8 am India time, when nobody uses the Today view."
          checked={v.callbacksAtNight}
          onChange={(x) => set("callbacksAtNight", x)}
        />
        <NumberField
          label="After Zoho refuses someone's own sign-in, try it again after"
          hint="Zoho refuses reps whose Zoho profile has no API access. Until then their calls go straight through the shared account, which saves a refused request and a second lookup per call. 0: try every call."
          suffix="hours"
          min={0}
          max={168}
          value={v.repRefusedRecheckHours}
          onChange={(x) => set("repRefusedRecheckHours", x)}
        />
        <NumberField
          label="Zoho API credits per day"
          hint="Your Zoho plan's daily allowance, shared with every app connected to Zoho (Zoho One Enterprise: 50,000 + 1,000 per user licence). Used only to show how much UIC takes."
          suffix="credits"
          min={1000}
          max={10_000_000}
          value={v.apiDailyAllowance}
          onChange={(x) => set("apiDailyAllowance", x)}
        />
      </div>
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={invalid} />
    </form>
  );
}

interface UsageData {
  today: string;
  allowance: number;
  days: { day: string; total: number; shared: number; rep: number }[];
  top: { op: string; count: number }[];
}

/** Zoho API requests UIC sent: today, the last 30 days, and today's busiest kinds. */
function UsageCard() {
  const q = useQuery({ queryKey: ["admin-settings", "crm-usage"], queryFn: () => api<UsageData>("/api/settings/crm/usage"), refetchInterval: 60_000 });
  const d = q.data;
  const today = d?.days.find((x) => x.day === d.today);
  const month = d?.days.filter((x) => x.day.slice(0, 7) === d.today.slice(0, 7)).reduce((a, x) => a + x.total, 0) ?? 0;
  const pct = d && today ? Math.round((today.total / d.allowance) * 1000) / 10 : 0;
  return (
    <Card className="p-4 sm:p-6">
      <h2 className="font-semibold">Zoho API use</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Every request UIC sends to Zoho (retries included). Other apps connected to Zoho use the same daily allowance; Zoho's own count is in Zoho under
        Setup → Developer Hub → APIs and SDKs → Dashboard.
      </p>
      {!d ? (
        <p className="mt-2 text-sm text-muted-foreground">{q.isError ? "Couldn't load." : "Loading…"}</p>
      ) : (
        <>
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
            <div>
              <div className="text-2xl font-semibold">{(today?.total ?? 0).toLocaleString()}</div>
              <div className="text-xs text-muted-foreground">
                today ({pct}% of {d.allowance.toLocaleString()})
              </div>
            </div>
            <div>
              <div className="text-2xl font-semibold">{month.toLocaleString()}</div>
              <div className="text-xs text-muted-foreground">this month</div>
            </div>
            <div>
              <div className="text-2xl font-semibold">{(today?.rep ?? 0).toLocaleString()}</div>
              <div className="text-xs text-muted-foreground">today with reps' own sign-ins</div>
            </div>
          </div>
          {d.top.length > 0 && (
            <div className="mt-4">
              <div className="text-sm font-medium">Today's biggest uses</div>
              <ul className="mt-1 space-y-0.5 text-sm">
                {d.top.slice(0, 8).map((t) => (
                  <li key={t.op} className="flex justify-between gap-4">
                    <span className="truncate font-mono text-xs">{t.op}</span>
                    <span>{t.count.toLocaleString()}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {d.days.length > 0 && (
            <div className="mt-4">
              <div className="text-sm font-medium">Per day</div>
              <ul className="mt-1 max-h-48 space-y-0.5 overflow-y-auto text-sm">
                {d.days.map((x) => (
                  <li key={x.day} className="flex justify-between gap-4">
                    <span>{x.day}</span>
                    <span>{x.total.toLocaleString()}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </Card>
  );
}
