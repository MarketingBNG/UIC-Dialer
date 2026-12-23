import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Plus, Send, X } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "../../api";
import { FormError, SwitchRow } from "../../ui";
import { saveGroup, type AlertsGroup, type AlertsView } from "./adminApi";
import { GroupCard, HourSelect, NumberField, SaveBar, groupKey, rangeError, useDraft, useSaveGroup } from "./common";

/** Alerts tab (admin): Zoho Cliq channel, daily reports, alert thresholds. */
export function AlertsTab() {
  return (
    <GroupCard group="alerts" title="Alerts" intro="Problems and daily reports are posted to a Zoho Cliq channel.">
      {(data) => (
        <>
          <CliqChannel view={data} />
          <AlertsForm initial={data} />
        </>
      )}
    </GroupCard>
  );
}

/** The channel link is write-only: the server only says whether one is saved, and its host. */
/** Same rule as the server: https on a Zoho host only. */
function isCliqLink(v: string): boolean {
  try {
    const u = new URL(v);
    const host = u.hostname.toLowerCase();
    return u.protocol === "https:" && ["zoho.com", "zoho.in", "zoho.eu", "zohocloud.ca"].some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

function CliqChannel({ view }: { view: AlertsView }) {
  const qc = useQueryClient();
  const id = useId();
  const [editing, setEditing] = useState(!view.cliqWebhook.set);
  const [url, setUrl] = useState("");
  const save = useMutation({
    mutationFn: (cliqWebhookUrl: string | null) => saveGroup("alerts", { cliqWebhookUrl }),
    onSuccess: (data, sent) => {
      qc.setQueryData(groupKey("alerts"), data);
      setUrl("");
      setEditing(!data.cliqWebhook.set);
      toast.success(sent ? "Cliq channel link saved" : "Cliq channel link removed");
    },
  });
  const badUrl = url.trim() && !isCliqLink(url.trim()) ? "Use the Zoho Cliq channel link (https://cliq.zoho...)" : null;
  const test = useMutation({ mutationFn: () => api<{ sent: boolean }>("/api/admin/test-alert", { method: "POST", body: {} }) });
  return (
    <div className="mt-3 space-y-2 border-b pb-4">
      <Label htmlFor={id}>Cliq channel link</Label>
      {!editing && view.cliqWebhook.set ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm">Saved ({view.cliqWebhook.host})</span>
          <Button type="button" variant="outline" size="sm" onClick={() => setEditing(true)}>
            Replace
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={save.isPending} onClick={() => save.mutate(null)}>
            Remove
          </Button>
        </div>
      ) : (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (url.trim() && !badUrl) save.mutate(url.trim());
          }}
        >
          <Input
            id={id}
            type="password"
            autoComplete="off"
            maxLength={2000}
            className="min-w-0 flex-1"
            placeholder={view.cliqWebhook.set ? "Paste the new link" : "Not set"}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
          <Button type="submit" size="sm" disabled={!url.trim() || !!badUrl || save.isPending}>
            Save link
          </Button>
          {view.cliqWebhook.set && (
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          )}
        </form>
      )}
      <p className="text-xs text-muted-foreground">
        In Zoho Cliq, open the channel, add an incoming webhook and paste its link here. It is never shown again after saving.
      </p>
      {badUrl && (
        <p role="alert" className="text-sm text-destructive">
          {badUrl}
        </p>
      )}
      <FormError error={save.error} />
      <div className="flex flex-wrap items-center gap-3 pt-1">
        <Button type="button" variant="outline" size="sm" disabled={test.isPending} onClick={() => test.mutate()}>
          <Send aria-hidden /> {test.isPending ? "Sending…" : "Send test alert"}
        </Button>
        {test.isSuccess && <span className="text-sm text-muted-foreground">Test alert sent. Check the Cliq channel.</span>}
      </div>
      <FormError error={test.error} />
    </div>
  );
}

function pctError(name: string, p: number[]): string | null {
  if (p.length < 1 || p.length > 4) return `${name}: choose 1 to 4 levels.`;
  if (!p.includes(100)) return `${name}: keep the 100% level.`;
  return null;
}

function AlertsForm({ initial }: { initial: AlertsView }) {
  const start: AlertsGroup = {
    enabled: initial.enabled,
    phoneSilentHours: initial.phoneSilentHours,
    repeatHours: initial.repeatHours,
    claudeBudgetPcts: initial.claudeBudgetPcts,
    firefliesBudgetPcts: initial.firefliesBudgetPcts,
    callingReport: initial.callingReport,
    systemReport: initial.systemReport,
    repReport: initial.repReport,
    ownerCheck: initial.ownerCheck,
  };
  const { value: v, set, dirty } = useDraft(start);
  const save = useSaveGroup("alerts");
  const invalid =
    rangeError([
      ["Phone hasn't synced", v.phoneSilentHours, 6, 720],
      ["Repeat alerts", v.repeatHours, 1, 168],
      ["Look back", v.ownerCheck.days, 7, 90],
      ["Answered calls", v.ownerCheck.minCalls, 1, 10],
    ]) ??
    pctError("AI budget", v.claudeBudgetPcts) ??
    pctError("Fireflies minutes", v.firefliesBudgetPcts);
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
          label="Send alerts and daily reports to Zoho Cliq"
          hint={initial.cliqWebhook.set ? undefined : "Add a Cliq channel link above first."}
          checked={v.enabled}
          onChange={(x) => set("enabled", x)}
        />
        <ReportRow label="Daily calling report" value={v.callingReport} onChange={(r) => set("callingReport", r)} />
        <ReportRow label="Daily system report" value={v.systemReport} onChange={(r) => set("systemReport", r)} />
        <SwitchRow
          label="Yesterday's calls in each rep's morning phone notification"
          hint="Each rep sees their own calls; managers also see their team's. Works without Cliq."
          checked={v.repReport.enabled}
          onChange={(enabled) => set("repReport", { enabled })}
        />
        <SwitchRow
          label="Watch for customers that fall between people"
          hint="Managers see who is under one person but worked by another (Team page and daily calling report). Reps are told when someone they marked Interested isn't in Zoho."
          checked={v.ownerCheck.enabled}
          onChange={(enabled) => set("ownerCheck", { ...v.ownerCheck, enabled })}
        />
        {v.ownerCheck.enabled && (
          <>
            <NumberField label="Look back" suffix="days" min={7} max={90} value={v.ownerCheck.days} onChange={(days) => set("ownerCheck", { ...v.ownerCheck, days })} />
            <NumberField
              label="Count a colleague after"
              suffix="answered calls"
              min={1}
              max={10}
              value={v.ownerCheck.minCalls}
              onChange={(minCalls) => set("ownerCheck", { ...v.ownerCheck, minCalls })}
            />
          </>
        )}
        <NumberField
          label="Alert when a phone hasn't synced for"
          suffix="hours"
          min={6}
          max={720}
          value={v.phoneSilentHours}
          onChange={(x) => set("phoneSilentHours", x)}
        />
        <NumberField
          label="Repeat unresolved alerts every"
          suffix="hours"
          min={1}
          max={168}
          value={v.repeatHours}
          onChange={(x) => set("repeatHours", x)}
        />
        <PctChips label="Warn at these % of the AI budget" value={v.claudeBudgetPcts} onChange={(p) => set("claudeBudgetPcts", p)} />
        <PctChips label="Warn at these % of the Fireflies minutes" value={v.firefliesBudgetPcts} onChange={(p) => set("firefliesBudgetPcts", p)} />
      </div>
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={invalid} />
    </form>
  );
}

function ReportRow({ label, value, onChange }: { label: string; value: AlertsGroup["callingReport"]; onChange: (r: AlertsGroup["callingReport"]) => void }) {
  return (
    <div>
      <SwitchRow label={label} checked={value.enabled} onChange={(enabled) => onChange({ ...value, enabled })} />
      {value.enabled && (
        <HourSelect label="Send after (India time)" value={value.hour} onChange={(hour) => onChange({ ...value, hour })} />
      )}
    </div>
  );
}

/** Budget warning levels as chips: 1 to 4 levels from 1 to 100, always including 100. */
function PctChips({ label, value, onChange }: { label: string; value: number[]; onChange: (p: number[]) => void }) {
  const id = useId();
  const [draft, setDraft] = useState("");
  const n = Number(draft);
  const canAdd = Number.isInteger(n) && n >= 1 && n <= 100 && !value.includes(n) && value.length < 4;
  return (
    <div className="py-3">
      <Label htmlFor={id}>{label}</Label>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        {value.map((p) => (
          <Badge key={p} variant="secondary" className="gap-1">
            {p}%
            {p !== 100 && (
              <button type="button" aria-label={`Remove ${p}%`} onClick={() => onChange(value.filter((x) => x !== p))}>
                <X className="size-3" />
              </button>
            )}
          </Badge>
        ))}
        {value.length < 4 && (
          <>
            <Input
              id={id}
              type="number"
              min={1}
              max={100}
              step={1}
              className="w-20"
              placeholder="%"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canAdd}
              onClick={() => {
                onChange([...value, n].sort((a, b) => a - b));
                setDraft("");
              }}
            >
              <Plus aria-hidden /> Add
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
