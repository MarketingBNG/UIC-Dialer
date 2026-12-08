import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "../../api";
import { ErrorBox, FormError, Hint, Spinner, SwitchRow } from "../../ui";
import { NumberField } from "./common";

interface RepMatch {
  key: string;
  name: string;
  email: string | null;
  userId: string | null;
  userName: string | null;
}
interface SalesOsView {
  settings: {
    enabled: boolean;
    baseUrl: string | null;
    apiKey: { set: boolean; hint: string | null };
    importLeads: boolean;
    pushCalls: boolean;
    syncEveryMin: number;
    webhookToken: { set: boolean; hint: string | null };
  };
  webhookUrl: string;
  status: {
    running: boolean;
    lastRunAt: string | null;
    lastOkAt: string | null;
    lastError: string | null;
    reps: RepMatch[];
    lastRun: { openLeads: number; notInSalesOs: number; imported: number; noPhone: number; moved: number } | null;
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
      {q.data && (
        <details className="rounded-xl border bg-card p-4 text-sm sm:p-6">
          <summary className="cursor-pointer font-medium">Optional: instant updates from Sales OS</summary>
          <p className="mt-2 text-muted-foreground">
            Not needed: the dialer already checks Sales OS for new leads every minute. Only set this up once Sales OS can send events to the dialer.
          </p>
          <WebhookCard view={q.data} />
        </details>
      )}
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
  const keyId = useId();
  const [url, setUrl] = useState(s.baseUrl ?? "");
  const [key, setKey] = useState("");
  const [every, setEvery] = useState(s.syncEveryMin);
  useEffect(() => setUrl(s.baseUrl ?? ""), [s.baseUrl]);
  useEffect(() => setEvery(s.syncEveryMin), [s.syncEveryMin]);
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
          the link on and starts the first sync. Kept on the server only.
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
          hint="With the research as a note. A number another rep already owns stays with that rep."
          disabled={save.isPending}
          checked={s.importLeads}
          onChange={(v) => save.mutate({ importLeads: v })}
        />
        <SwitchRow
          label="Send calls and outcomes to Sales OS"
          hint="Sent the moment a call or outcome is saved: time, length, rep and outcome (no recording)."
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
      </div>
      <FormError error={save.error ?? test.error} />
    </div>
  );
}

function StatusCard({ view }: { view: SalesOsView }) {
  const qc = useQueryClient();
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
              {st.lastRun.noPhone > 0 && ` · ${st.lastRun.noPhone} without a phone`}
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
          </p>
          <ul className="mt-2 divide-y text-sm">
            {st.reps.map((r) => (
              <li key={r.key} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span>
                  {r.name} <span className="text-muted-foreground">{r.email ?? "no email in Sales OS"}</span>
                </span>
                <Badge variant="secondary">Sales OS rep</Badge>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}

/** The address + token Sales OS calls when it allocates, moves or closes a lead (instant, instead of waiting a minute). */
function WebhookCard({ view }: { view: SalesOsView }) {
  const qc = useQueryClient();
  const [token, setToken] = useState<string | null>(null);
  const make = useMutation({
    onError: (e: Error) => toast.error(e.message || "Something went wrong. Reload the page and try again."),
    mutationFn: () => api<{ token: string }>("/api/settings/salesos/webhook-token", { method: "POST" }),
    onSuccess: (r) => {
      setToken(r.token);
      void qc.invalidateQueries({ queryKey: KEY });
    },
  });
  const t = view.settings.webhookToken;
  const copy = (label: string, v: string) =>
    void navigator.clipboard.writeText(v).then(
      () => toast.success(`${label} copied`),
      () => toast.error("Could not copy"),
    );
  return (
    <Card className="p-4 sm:p-6">
      <h2 className="font-semibold">Instant updates from Sales OS</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Sales OS calls this address the moment it gives, moves or closes a lead, so it reaches the rep within a second. Without it, new leads come in on
        the regular check.
      </p>
      <div className="mt-3 space-y-2 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">Address</span>
          <code className="rounded bg-muted px-2 py-1 break-all">{view.webhookUrl}</code>
          <Button variant="ghost" size="sm" onClick={() => copy("Address", view.webhookUrl)}>
            Copy
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">Token</span>
          {token ? (
            <>
              <code className="rounded bg-muted px-2 py-1 break-all">{token}</code>
              <Button variant="ghost" size="sm" onClick={() => copy("Token", token)}>
                Copy
              </Button>
            </>
          ) : (
            <span>{t.set ? `Set (…${t.hint})` : "Not set"}</span>
          )}
          <Button variant="outline" size="sm" disabled={make.isPending} onClick={() => make.mutate()}>
            {t.set ? "New token" : "Make token"}
          </Button>
        </div>
        {token && <Hint>Shown only now. Give it to Sales OS; a new token stops the old one.</Hint>}
        <Hint>Sales OS sends POST with header Authorization: Bearer &lt;token&gt; and JSON such as {"{"}"event": "allocated", "leadId": "…"{"}"}.</Hint>
      </div>
      <FormError error={make.error} />
    </Card>
  );
}
