import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, type User } from "../../api";
import { ErrorBox, FormError, Hint, Spinner, SwitchRow } from "../../ui";
import { NumberField } from "./common";

interface RepMatch {
  key: string;
  name: string;
  email: string | null;
  userId: string | null;
  userName: string | null;
}
interface LeadHours {
  /** 0 = Sunday … 6 = Saturday. */
  days: number[];
  /** Minutes of the day, India time. */
  startMin: number;
  endMin: number;
}
interface SalesOsView {
  settings: {
    enabled: boolean;
    baseUrl: string | null;
    /** The Sales OS site people open; "Open in Sales OS" links go there. */
    webUrl: string | null;
    apiKey: { set: boolean; hint: string | null };
    importLeads: boolean;
    /** While importLeads is off: dialer user ids that still get their Sales OS leads. */
    importOnlyFor: string[];
    /** Today's default for new Sales OS leads, by when the lead was created in Zoho. */
    todayLeadAge: "month" | "3months" | "all";
    /** Only Zoho "Untouched" leads show as new leads on Today. */
    onlyUntouched: boolean;
    pushCalls: boolean;
    syncEveryMin: number;
    leadReminder: boolean;
    leadManagerAlert: boolean;
    leadAlertMinBefore: number;
    /** Departments on the dialer's own clock (working hours, nothing during a call). */
    leadTeams: string[];
    leadWarnMin: number;
    leadHours: LeadHours;
    recheckUnknownHours: number;
    webhookToken: { set: boolean; hint: string | null };
    /** The dialer's last try at setting itself as Sales OS's Dialer link (instant updates). */
    link: { at: string; ok: boolean; status: number; message: string } | null;
  };
  webhookUrl: string;
  status: {
    running: boolean;
    lastRunAt: string | null;
    lastOkAt: string | null;
    lastError: string | null;
    reps: RepMatch[];
    lastRun: { openLeads: number; notInSalesOs: number; held?: number; imported: number; noPhone: number; moved: number; handedOver?: number; timersPaused?: boolean } | null;
    lastSend: { at: string; pushed: number; outcomes: number; pushErrors: number; outcomeErrors: number } | null;
    lastSendError: string | null;
  };
  totals: { leads: number; callsSent: number; callsNoLead: number; callsFailing: number };
  /** Set after saving a key or address: Sales OS's answer (an accepted key also switches the link on). */
  check?: Check | null;
}
interface Check {
  ok: boolean;
  message: string;
}
type Patch = Partial<Omit<SalesOsView["settings"], "apiKey">> & { apiKey?: string | null };

const KEY = ["admin-settings", "salesos"] as const;
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "never");

/** Settings > Sales OS (admin): the link to Sales OS, what it does, and how reps match. */
export function SalesOsTab() {
  const q = useQuery({ queryKey: KEY, queryFn: () => api<SalesOsView>("/api/settings/salesos"), refetchInterval: 30_000 });
  return (
    <div className="space-y-5">
      <Card className="p-4 sm:p-6">
        <h2 className="font-semibold">Sales OS</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Each rep's open Sales OS leads appear on their Today list as a new lead, with the Sales OS research as a note (shown on the caller
          card). Calls to those leads are sent back to Sales OS.
        </p>
        {q.isPending ? <Spinner label="Loading Sales OS" /> : q.isError ? <ErrorBox error={q.error} onRetry={() => void q.refetch()} /> : <Form view={q.data} />}
      </Card>
      {q.data && <StatusCard view={q.data} />}
    </div>
  );
}

function useSave() {
  const qc = useQueryClient();
  return useMutation({
    onError: (e: Error) => toast.error(e.message || "Something went wrong. Reload the page and try again."),
    mutationFn: (patch: Patch) => api<SalesOsView>("/api/settings/salesos", { method: "PUT", body: patch }),
    onSuccess: (data) => {
      const { check, ...view } = data;
      qc.setQueryData(KEY, view);
      if (check) (check.ok ? toast.success : toast.error)(check.message);
      else toast.success("Settings saved");
    },
  });
}

function Form({ view }: { view: SalesOsView }) {
  const s = view.settings;
  const qc = useQueryClient();
  const save = useSave();
  const urlId = useId();
  const webId = useId();
  const keyId = useId();
  const [url, setUrl] = useState(s.baseUrl ?? "");
  const [web, setWeb] = useState(s.webUrl ?? "");
  useEffect(() => setWeb(s.webUrl ?? ""), [s.webUrl]);
  const [key, setKey] = useState("");
  const [every, setEvery] = useState(s.syncEveryMin);
  const [before, setBefore] = useState(s.leadAlertMinBefore);
  const [recheck, setRecheck] = useState(s.recheckUnknownHours);
  useEffect(() => setRecheck(s.recheckUnknownHours), [s.recheckUnknownHours]);
  useEffect(() => setUrl(s.baseUrl ?? ""), [s.baseUrl]);
  useEffect(() => setEvery(s.syncEveryMin), [s.syncEveryMin]);
  useEffect(() => setBefore(s.leadAlertMinBefore), [s.leadAlertMinBefore]);
  const ready = !!s.baseUrl && s.apiKey.set;
  // The last answer from Sales OS (key save or Check connection), shown under the key.
  const [last, setLast] = useState<Check | null>(null);

  const test = useMutation({
    onError: (e: Error) => toast.error(e.message || "Something went wrong. Reload the page and try again."),
    mutationFn: () => api<{ ok: boolean; message: string; reps: RepMatch[] }>("/api/settings/salesos/test", { method: "POST" }),
    onSuccess: (r) => {
      setLast(r);
      if (r.ok) toast.success(r.message);
      else toast.error(r.message);
      void qc.invalidateQueries({ queryKey: KEY });
      // A new or changed "Sales OS" key shows in Settings > API & apps.
      void qc.invalidateQueries({ queryKey: ["api-keys"] });
    },
  });
  const saveKeyOrUrl = (patch: Patch, done?: () => void) =>
    save.mutate(patch, {
      onSuccess: (d) => {
        setLast(d.check ?? null);
        done?.();
      },
    });
  const status = !s.apiKey.set
    ? { tone: "text-muted-foreground", text: "Not connected: paste the API key below." }
    : last && !last.ok
      ? { tone: "text-destructive", text: last.message }
      : s.enabled
        ? { tone: "text-green-700", text: `Connected${view.status.lastOkAt ? ` · last sync ${when(view.status.lastOkAt)}` : ""}` }
        : { tone: "text-muted-foreground", text: "Key saved, link switched off." };

  return (
    <div className="mt-4 space-y-5">
      <p className={`text-sm font-medium ${status.tone}`} role="status">
        {status.text}
      </p>
      {last?.ok && <p className="text-sm text-muted-foreground">{last.message}</p>}
      {s.enabled && (
        <p className="text-sm text-muted-foreground">
          {s.link?.ok
            ? "Instant updates on: Sales OS tells the dialer the moment it gives, moves or closes a lead."
            : s.link
              ? `${s.link.message} Check connection tries again.`
              : "Instant updates not set up yet: Check connection sets them up. New leads still come in every minute."}
        </p>
      )}
      <div className="max-w-xl">
        <Label htmlFor={keyId}>API key</Label>
        <div className="mt-1.5 flex gap-2">
          <Input
            id={keyId}
            type="password"
            autoComplete="off"
            value={key}
            placeholder={s.apiKey.set ? `Saved (…${s.apiKey.hint}). Paste a new key to replace it` : "sos_live_…"}
            onChange={(e) => setKey(e.target.value)}
          />
          <Button disabled={save.isPending || !key.trim()} onClick={() => saveKeyOrUrl({ apiKey: key.trim() }, () => setKey(""))}>
            {save.isPending ? "Connecting…" : "Save and connect"}
          </Button>
        </div>
        <Hint>
          In Sales OS: Admin → API keys → role Salesperson, "Can act for any person" on, "Can spend" off. Saving checks the key with Sales OS, switches
          the link on, sets up instant updates and starts the first sync. Kept on the server only.
        </Hint>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={!ready || test.isPending} onClick={() => test.mutate()}>
          {test.isPending ? "Checking…" : "Check connection"}
        </Button>
        {s.apiKey.set && (
          <Button variant="ghost" disabled={save.isPending} onClick={() => save.mutate({ apiKey: null, enabled: false }, { onSuccess: () => setLast(null) })}>
            Remove key
          </Button>
        )}
      </div>
      <details className="text-sm">
        <summary className="cursor-pointer text-muted-foreground">Advanced: Sales OS address</summary>
        <div className="mt-2 max-w-xl">
          <Label htmlFor={urlId}>Sales OS service address</Label>
          <div className="mt-1.5 flex gap-2">
            <Input id={urlId} value={url} placeholder="https://..." onChange={(e) => setUrl(e.target.value)} />
            <Button variant="outline" disabled={save.isPending || url.trim() === (s.baseUrl ?? "")} onClick={() => saveKeyOrUrl({ baseUrl: url.trim() || null })}>
              Save
            </Button>
          </div>
          <Hint>Already set to USA India CFO's Sales OS. Change it only if Sales OS moves; clear it to go back to the built-in one.</Hint>
        </div>
        <div className="mt-3">
          <Label htmlFor={webId}>Sales OS website</Label>
          <div className="mt-1.5 flex gap-2">
            <Input id={webId} value={web} placeholder="https://..." onChange={(e) => setWeb(e.target.value)} />
            <Button variant="outline" disabled={save.isPending || web.trim() === (s.webUrl ?? "")} onClick={() => save.mutate({ webUrl: web.trim() || null })}>
              Save
            </Button>
          </div>
          <Hint>Where "Open in Sales OS" on a contact goes. Clear it to go back to the built-in one.</Hint>
        </div>
      </details>

      <div className="divide-y">
        <SwitchRow
          label="Sales OS link on"
          hint={ready ? "Switched on by itself when a working key is saved. Switch off to pause." : "Paste the API key first."}
          disabled={!ready || save.isPending}
          checked={s.enabled}
          onChange={(v) => save.mutate({ enabled: v })}
        />
        <SwitchRow
          label="Add reps' open Sales OS leads to their Today list"
          hint="With the research as a note. A number another rep already owns stays with that rep. Off: reps don't see Sales OS leads at all (ones already added are hidden until it is switched on again), except the reps picked under Sync › Reps."
          disabled={save.isPending}
          checked={s.importLeads}
          onChange={(v) => save.mutate({ importLeads: v })}
        />
        <div className="py-3">
          <p className="text-sm font-medium">New leads on Today: created</p>
          <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="New leads on Today: created">
            {(
              [
                ["month", "This month"],
                ["3months", "Last 3 months"],
                ["all", "Any time"],
              ] as const
            ).map(([v, label]) => (
              <Button
                key={v}
                size="sm"
                variant={s.todayLeadAge === v ? "default" : "outline"}
                aria-pressed={s.todayLeadAge === v}
                disabled={save.isPending}
                onClick={() => s.todayLeadAge !== v && save.mutate({ todayLeadAge: v })}
              >
                {label}
              </Button>
            ))}
          </div>
          <Hint>
            By when the lead was created in Zoho (India time). Older open leads are still added; they wait behind the rep's "New leads created" filter on
            Today. Recommended: This month.
          </Hint>
        </div>
        <SwitchRow
          label="Only Untouched leads count as new"
          hint="Today's new-lead list shows only Sales OS leads still Untouched in Zoho. Not Reachable, Follow-up and other leads Sales OS lists as open are still added (contact and research note) but don't show as new leads."
          disabled={save.isPending}
          checked={s.onlyUntouched}
          onChange={(v) => save.mutate({ onlyUntouched: v })}
        />
        <SwitchRow
          label="Send calls and outcomes to Sales OS"
          hint="Sent the moment a call or outcome is saved: time, length, rep and outcome (no recording). Done / Snooze on a Sales OS callback in Today also clears / moves it in Sales OS."
          disabled={save.isPending}
          checked={s.pushCalls}
          onChange={(v) => save.mutate({ pushCalls: v })}
        />
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (every !== s.syncEveryMin && every >= 1 && every <= 60) save.mutate({ syncEveryMin: every });
          }}
        >
          <NumberField label="Check Sales OS for new leads every" suffix="minutes" min={1} max={60} value={every} onChange={setEvery} />
          {every !== s.syncEveryMin && (
            <Button type="submit" size="sm" className="mb-3" disabled={save.isPending || every < 1 || every > 60}>
              Save
            </Button>
          )}
        </form>
        <SwitchRow
          label="Remind the rep when a new lead is due"
          hint="New Sales OS leads show a countdown to Sales OS's call-by time in Today. If the lead still isn't called by then, the rep's phone alerts again."
          disabled={save.isPending}
          checked={s.leadReminder}
          onChange={(v) => save.mutate({ leadReminder: v })}
        />
        <SwitchRow
          label="Alert managers about new leads not called"
          hint="One message in the Settings > Alerts Cliq channel per lead still not called, before Sales OS gives it to someone else (or at its call-by time when Sales OS sets no reassign time). It names the rep and their manager."
          disabled={save.isPending}
          checked={s.leadManagerAlert}
          onChange={(v) => save.mutate({ leadManagerAlert: v })}
        />
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (before !== s.leadAlertMinBefore && before >= 0 && before <= 240) save.mutate({ leadAlertMinBefore: before });
          }}
        >
          <NumberField label="Alert this long before Sales OS takes the lead away" hint="Sales OS already warns the manager in its own app earlier (at 80% of the time). Recommended: 5." suffix="minutes" min={0} max={240} value={before} onChange={setBefore} />
          {before !== s.leadAlertMinBefore && (
            <Button type="submit" size="sm" className="mb-3" disabled={save.isPending || before < 0 || before > 240}>
              Save
            </Button>
          )}
        </form>
        <LeadClock s={s} saving={save.isPending} onSave={(p) => save.mutate(p)} />
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (recheck !== s.recheckUnknownHours && recheck >= 0 && recheck <= 24) save.mutate({ recheckUnknownHours: recheck });
          }}
        >
          <NumberField
            label="Ask again about people Sales OS doesn't know after"
            hint="Dialer users who aren't Sales OS reps (admins, office staff) are checked again only after this long, or at once when Sales OS sends an update. 0 = check them every minute. Recommended: 3."
            suffix="hours"
            min={0}
            max={24}
            value={recheck}
            onChange={setRecheck}
          />
          {recheck !== s.recheckUnknownHours && (
            <Button type="submit" size="sm" className="mb-3" disabled={save.isPending || recheck < 0 || recheck > 24}>
              Save
            </Button>
          )}
        </form>
      </div>
      <FormError error={save.error ?? test.error} />
    </div>
  );
}

function StatusCard({ view }: { view: SalesOsView }) {
  const qc = useQueryClient();
  const save = useSave();
  const only = view.settings.importOnlyFor;
  const pick = (userId: string, on: boolean) =>
    save.mutate({ importOnlyFor: on ? [...new Set([...only, userId])] : only.filter((id) => id !== userId) });
  const sync = useMutation({
    onError: (e: Error) => toast.error(e.message || "Something went wrong. Reload the page and try again."),
    mutationFn: () => api<SalesOsView>("/api/settings/salesos/sync", { method: "POST" }),
    onSuccess: (data) => {
      qc.setQueryData(KEY, data);
      if (data.status.lastError) toast.error(data.status.lastError);
      else toast.success("Synced with Sales OS");
    },
  });
  const st = view.status;
  return (
    <Card className="p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Sync</h2>
        <Button variant="outline" size="sm" disabled={!view.settings.enabled || sync.isPending || st.running} onClick={() => sync.mutate()}>
          <RefreshCw className="size-4" aria-hidden /> {sync.isPending || st.running ? "Syncing…" : "Sync now"}
        </Button>
      </div>
      <dl className="mt-3 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
        <dt className="text-muted-foreground">Last check of Sales OS</dt>
        <dd>{when(st.lastRunAt)}</dd>
        <dt className="text-muted-foreground">Last good run</dt>
        <dd>{when(st.lastOkAt)}</dd>
        <dt className="text-muted-foreground">Leads added so far</dt>
        <dd>{view.totals.leads}</dd>
        <dt className="text-muted-foreground">Calls sent to Sales OS</dt>
        <dd>
          {view.totals.callsSent}
          {view.totals.callsFailing > 0 && <span className="text-destructive"> · {view.totals.callsFailing} failing</span>}
        </dd>
        {st.lastRun && (
          <>
            <dt className="text-muted-foreground">Last run</dt>
            <dd>
              {st.lastRun.openLeads} open in Sales OS · {st.lastRun.imported} added
              {st.lastRun.moved > 0 && ` · ${st.lastRun.moved} moved to another rep`}
              {(st.lastRun.handedOver ?? 0) > 0 && ` · ${st.lastRun.handedOver} handed to the rep who owns the number`}
              {st.lastRun.timersPaused && " · call timers paused in Sales OS (no countdowns or reminders)"}
              {st.lastRun.noPhone > 0 && ` · ${st.lastRun.noPhone} without a phone`}
              {(st.lastRun.held ?? 0) > 0 && ` · ${st.lastRun.held} reps not read (Sales OS rate limit or busy; their last list is kept)`}
            </dd>
          </>
        )}
        <dt className="text-muted-foreground">Last sent to Sales OS</dt>
        <dd>{st.lastSend ? `${when(st.lastSend.at)} · ${st.lastSend.pushed} calls, ${st.lastSend.outcomes} outcomes` : "nothing yet"}</dd>
      </dl>
      {st.lastError && <p className="mt-3 text-sm text-destructive">{st.lastError}</p>}
      {st.lastSendError && <p className="mt-1 text-sm text-destructive">{st.lastSendError}</p>}
      {!st.lastRunAt && view.settings.enabled && <p className="mt-3 text-sm text-muted-foreground">The first sync runs within a minute.</p>}

      {st.reps.length > 0 && (
        <div className="mt-5">
          <h3 className="text-sm font-medium">Reps</h3>
          <p className="text-xs text-muted-foreground">
            Dialer users Sales OS knows as reps (by their sign-in email). Each sees only their own Sales OS leads.
            {st.lastRun && st.lastRun.notInSalesOs > 0 && ` ${st.lastRun.notInSalesOs} other dialer users are not Sales OS reps.`}
            {!view.settings.importLeads && " Adding leads is off for everyone: \"Add leads\" turns it on for just that rep (a tester, or one rep first)."}
          </p>
          <ul className="mt-2 divide-y text-sm">
            {st.reps.map((r) => (
              <li key={r.key} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span>
                  {r.name} <span className="text-muted-foreground">{r.email ?? "no email in Sales OS"}</span>
                </span>
                <span className="flex items-center gap-2">
                  {!view.settings.importLeads && r.userId && (
                    <Button
                      size="sm"
                      variant={only.includes(r.userId) ? "default" : "outline"}
                      disabled={save.isPending}
                      aria-pressed={only.includes(r.userId)}
                      onClick={() => pick(r.userId!, !only.includes(r.userId!))}
                    >
                      {only.includes(r.userId) ? "Adding leads · stop" : "Add leads"}
                    </Button>
                  )}
                  <Badge variant="secondary">Sales OS rep</Badge>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const toTime = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const toMin = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h! * 60 + m! : NaN;
};

/** Which departments' new leads run on the dialer's own clock, and that clock. */
function LeadClock({ s, saving, onSave }: { s: SalesOsView["settings"]; saving: boolean; onSave: (p: Partial<Pick<SalesOsView["settings"], "leadTeams" | "leadWarnMin" | "leadHours">>) => void }) {
  const users = useQuery({ queryKey: ["users"], queryFn: () => api<User[]>("/api/users") });
  const same = (a: string, b: string) => a.replace(/\s+/g, "").toLowerCase() === b.replace(/\s+/g, "").toLowerCase();
  const teams = [...new Set([...s.leadTeams, ...(users.data ?? []).flatMap((u) => (u.team ? [u.team] : []))])]
    .filter((t, i, all) => all.findIndex((x) => same(x, t)) === i)
    .sort();
  const [warn, setWarn] = useState(s.leadWarnMin);
  const [days, setDays] = useState(s.leadHours.days);
  const [from, setFrom] = useState(toTime(s.leadHours.startMin));
  const [to, setTo] = useState(toTime(s.leadHours.endMin));
  const hours: LeadHours = { days, startMin: toMin(from), endMin: toMin(to) };
  const changed = warn !== s.leadWarnMin || JSON.stringify(hours) !== JSON.stringify(s.leadHours);
  const problem = !days.length
    ? "Pick at least one working day."
    : !(hours.startMin < hours.endMin)
      ? "Working hours must end after they start."
      : !(Number.isInteger(warn) && warn >= 5 && warn <= 600)
        ? "Alert managers after 5 to 600 minutes."
        : null;
  return (
    <form
      className="space-y-3 py-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed && !problem) onSave({ leadWarnMin: warn, leadHours: hours });
      }}
    >
      <div>
        <Label>Working-hours reminders for</Label>
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {teams.map((t) => {
            const on = s.leadTeams.some((x) => same(x, t));
            return (
              <Button
                key={t}
                type="button"
                size="sm"
                variant={on ? "default" : "outline"}
                aria-pressed={on}
                disabled={saving}
                onClick={() => onSave({ leadTeams: on ? s.leadTeams.filter((x) => !same(x, t)) : [...s.leadTeams, t] })}
              >
                {t}
              </Button>
            );
          })}
        </div>
        <Hint>
          For these departments the rep reminder and the manager alert count working hours only, and wait while the rep is on a call. How long before the
          rep is reminded is set on the Performance page.
        </Hint>
      </div>
      <NumberField label="Alert the manager after" hint="Working minutes since the lead was given to the rep. Recommended: 50." suffix="minutes" min={5} max={600} value={warn} onChange={setWarn} />
      <div>
        <Label>Working hours (India time)</Label>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {[1, 2, 3, 4, 5, 6, 0].map((d) => (
            <Button
              key={d}
              type="button"
              size="sm"
              variant={days.includes(d) ? "default" : "outline"}
              aria-pressed={days.includes(d)}
              className="h-8 px-2"
              onClick={() => setDays(days.includes(d) ? days.filter((x) => x !== d) : [...days, d].sort())}
            >
              {DAYS[d]}
            </Button>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Input type="time" aria-label="Working hours from" className="w-32" value={from} onChange={(e) => setFrom(e.target.value)} />
          <span className="text-sm">to</span>
          <Input type="time" aria-label="Working hours to" className="w-32" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
      </div>
      {changed && problem && <p className="text-sm text-destructive">{problem}</p>}
      {changed && (
        <Button type="submit" size="sm" disabled={saving || !!problem}>
          Save
        </Button>
      )}
    </form>
  );
}
