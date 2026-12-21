import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, KeyRound, MoreHorizontal, Plug, Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { DateInput } from "@/components/ui/date-input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { api } from "../../api";
import { formatShortWhen } from "../../format";
import { Empty, ErrorBox, FormError, Hint, Spinner, SwitchRow } from "../../ui";
import type { ApiGroup } from "./adminApi";
import { GroupCard, NumberField, SaveBar, rangeError, useDraft, useSaveGroup } from "./common";
import { CopyBox } from "./LeadSources";
import { AppWebhooks, WebhookDialog, useWebhooks } from "./Webhooks";

interface ApiKeyDto {
  id: string;
  /** "salesos": made and handed over by Settings > Sales OS; edit and rotate live there. */
  managedBy: "salesos" | null;
  name: string;
  prefix: string;
  hint: string;
  scopes: string[];
  leadSource: { id: string; name: string } | null;
  rateLimitPerMin: number;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  oldKeyWorksUntil: string | null;
  expiresAt: string | null;
  expired: boolean;
  allowedIps: string[];
  revokedAt: string | null;
  createdAt: string;
}
interface KeyList {
  items: ApiKeyDto[];
  settings: ApiGroup;
  scopes: Record<string, string>;
  leadSources: { id: string; name: string }[];
  legacy: {
    leadSources: { id: string; name: string; active: boolean; tokenHint: string; lastUsedAt: string | null; hasKey: boolean }[];
    salesOs: { tokenHint: string | null; lastUsedAt: string | null; canMove: boolean } | null;
  };
  docsUrl: string;
  baseUrl: string;
}
interface Connect {
  item: ApiKeyDto;
  key: string;
  baseUrl: string;
  docsUrl: string;
  testUrl: string;
}

const pad = (n: number) => String(n).padStart(2, "0");
const toDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const expiresText = (n: number) => (n <= 0 ? "Expires today" : n === 1 ? "Expires tomorrow" : `Expires in ${n} days`);
/** Calendar days from today to the expiry day. */
const daysLeft = (iso: string) => Math.round((new Date(toDay(new Date(iso))).getTime() - new Date(toDay(new Date())).getTime()) / 86_400_000);
/** A quick check of IPv4/IPv6 with an optional /bits; the server checks properly. */
const IP_RULE = /^(?:\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?|[0-9a-fA-F:]*:[0-9a-fA-F:.]*(?:\/\d{1,3})?)$/;

/** Older lead-source and Sales OS tokens: what still uses them, and the switch to turn them off. */
function LegacyCard({ legacy, on }: { legacy: KeyList["legacy"]; on: boolean }) {
  const qc = useQueryClient();
  const move = useMutation({
    mutationFn: () => api<{ moved: boolean; ok: boolean; message: string }>("/api/settings/salesos/move-to-key", { method: "POST", body: {} }),
    onSuccess: (r) => {
      if (r.moved) toast.success(r.message);
      else toast.error(r.message);
      void qc.invalidateQueries({ queryKey: ["api-keys"] });
      void qc.invalidateQueries({ queryKey: ["admin-settings", "salesos"] });
    },
    onError: (e) => toast.error((e as Error).message),
  });
  const used = legacy.leadSources.filter((s) => s.active);
  if (!used.length && !legacy.salesOs) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Older connections</CardTitle>
        <CardDescription>
          These use tokens from before API keys ({on ? "still working" : "switched off below"}). To move one over, connect the app above with "Send new leads" and the
          same lead source, give it the key, and switch older tokens off in API settings once nothing below has been used for a while.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y text-sm">
          {used.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-2 py-2">
              <span className="font-medium">{s.name}</span>
              <span className="font-mono text-xs text-muted-foreground">lead token …{s.tokenHint}</span>
              {s.hasKey && <Badge variant="success">Has a key too</Badge>}
              <span className="ml-auto text-muted-foreground">{s.lastUsedAt ? `token last used ${formatShortWhen(s.lastUsedAt)}` : "token not used since this was added"}</span>
            </li>
          ))}
          {legacy.salesOs && (
            <li className="flex flex-wrap items-center gap-2 py-2">
              <span className="font-medium">Sales OS</span>
              <span className="font-mono text-xs text-muted-foreground">token …{legacy.salesOs.tokenHint ?? "????"}</span>
              <span className="ml-auto text-muted-foreground">{legacy.salesOs.lastUsedAt ? `last used ${formatShortWhen(legacy.salesOs.lastUsedAt)}` : "not used since this was added"}</span>
              <Button
                size="sm"
                variant="outline"
                disabled={!legacy.salesOs.canMove || move.isPending}
                title={legacy.salesOs.canMove ? undefined : "Switch Sales OS on in Settings > Sales OS first"}
                onClick={() => move.mutate()}
              >
                {move.isPending ? <Spinner /> : null}
                Move to a key
              </Button>
            </li>
          )}
        </ul>
        {legacy.salesOs && (
          <Hint>
            Move to a key hands Sales OS an API key by itself (no copying); its older token stops once Sales OS has it. Until then, switching older tokens off also
            stops its updates to this app.
          </Hint>
        )}
      </CardContent>
    </Card>
  );
}

// Quick picks; "Custom" leaves the boxes as they are.
const PRESETS: { label: string; scopes: string[] }[] = [
  { label: "Lead form or ad platform", scopes: ["leads:write"] },
  { label: "Zoho Lead Status webhook", scopes: ["zoho:webhook"] },
  { label: "CRM sync", scopes: ["contacts:read", "contacts:write", "calls:read", "activities:read", "followups:write"] },
  { label: "Reporting", scopes: ["reports:read", "calls:read", "activities:read"] },
];

/** Settings > API & apps (admin): keys other apps use, the API's switches, and the docs link. */
export function ApiAppsTab() {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["api-keys"], queryFn: () => api<KeyList>("/api/api-keys") });
  const [editing, setEditing] = useState<ApiKeyDto | "new" | null>(null);
  const [shown, setShown] = useState<Connect | null>(null);
  const [confirm, setConfirm] = useState<{ kind: "rotate" | "revoke"; key: ApiKeyDto } | null>(null);
  const hooks = useWebhooks();
  const [hookFor, setHookFor] = useState<ApiKeyDto | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["api-keys"] });
    // Revoking the Sales OS key turns its instant updates off on Settings > Sales OS.
    void qc.invalidateQueries({ queryKey: ["admin-settings", "salesos"] });
  };
  const act = useMutation({
    mutationFn: ({ kind, key }: { kind: "rotate" | "revoke"; key: ApiKeyDto }) => api<Connect>(`/api/api-keys/${key.id}/${kind}`, { method: "POST", body: {} }),
    onSuccess: (r, v) => {
      setConfirm(null);
      if (v.kind === "rotate") setShown(r);
      else toast.success(`${v.key.name} can't use the API any more.`);
      refresh();
    },
  });

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-[1_1_20rem]">
            <CardTitle>Connected apps</CardTitle>
            <CardDescription>
              Any other app (website form, Zapier, a CRM, your own tools) connects with one key. Click Connect app, choose what it may do, and give the
              key to whoever sets the app up. Apps that support it can also connect in one click: they send you to an approval page. Add live updates to
              have changes sent to the app as they happen.
            </CardDescription>
          </div>
          <div className="flex gap-2">
            {list.data && (
              <Button variant="outline" asChild>
                <a href={list.data.docsUrl} target="_blank" rel="noreferrer">
                  <BookOpen aria-hidden />
                  API docs
                </a>
              </Button>
            )}
            <Button onClick={() => setEditing("new")}>
              <Plus aria-hidden />
              Connect app
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {list.isPending ? (
            <Spinner label="Loading apps" />
          ) : list.isError ? (
            <ErrorBox error={list.error} onRetry={() => void list.refetch()} />
          ) : list.data.items.length === 0 ? (
            <Empty icon={<Plug />}>No apps connected yet. Lead sources and Sales OS keep working with their own tokens.</Empty>
          ) : (
            <ul className="divide-y">
              {list.data.items.map((k) => (
                <li key={k.id} className={cn("flex flex-wrap items-center gap-3 py-3 text-sm", k.revokedAt && "opacity-60")}>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{k.name}</span>
                      {k.revokedAt && <Badge variant="gray">Revoked</Badge>}
                      {k.managedBy === "salesos" && !k.revokedAt && <Badge variant="info">Managed in Settings &gt; Sales OS</Badge>}
                      {!k.revokedAt && k.expired && <Badge variant="danger">Expired</Badge>}
                      {!k.revokedAt && !k.expired && k.expiresAt && daysLeft(k.expiresAt) <= 14 && <Badge variant="warning">{expiresText(daysLeft(k.expiresAt))}</Badge>}
                      {k.allowedIps.length > 0 && <Badge variant="info">Only from {k.allowedIps.length === 1 ? k.allowedIps[0] : `${k.allowedIps.length} addresses`}</Badge>}
                      <span className="font-mono text-xs text-muted-foreground">
                        {k.prefix}…{k.hint}
                      </span>
                    </div>
                    <div className="text-muted-foreground">
                      {k.scopes.map((s) => (Object.hasOwn(list.data.scopes, s) ? list.data.scopes[s] : s === "salesos:events" ? "Send Sales OS updates" : s)).join(", ")}
                      {k.leadSource ? ` · leads go through ${k.leadSource.name}` : ""} · {k.rateLimitPerMin}/min ·{" "}
                      {k.lastUsedAt ? `last used ${formatShortWhen(k.lastUsedAt)}${k.lastUsedIp ? ` from ${k.lastUsedIp}` : ""}` : "never used"}
                      {k.oldKeyWorksUntil ? ` · old key works until ${formatShortWhen(k.oldKeyWorksUntil)}` : ""}
                      {k.expiresAt && !k.revokedAt ? ` · ${k.expired ? "expired" : "expires"} ${formatShortWhen(k.expiresAt)}` : ""}
                    </div>
                    {hooks.data && <AppWebhooks items={hooks.data.items.filter((w) => w.apiKeyId === k.id)} events={hooks.data.events} revoked={!!k.revokedAt} />}
                  </div>
                  {!k.revokedAt && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon" aria-label={`Actions for ${k.name}`}>
                          <MoreHorizontal aria-hidden />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {!k.managedBy && <DropdownMenuItem onSelect={() => setEditing(k)}>Edit</DropdownMenuItem>}
                        <DropdownMenuItem disabled={!hooks.data} onSelect={() => setHookFor(k)}>
                          Add live updates (webhook)
                        </DropdownMenuItem>
                        {!k.managedBy && <DropdownMenuItem onSelect={() => setConfirm({ kind: "rotate", key: k })}>New key (rotate)</DropdownMenuItem>}
                        <DropdownMenuItem className="text-destructive" onSelect={() => setConfirm({ kind: "revoke", key: k })}>
                          Revoke
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {list.data && <LegacyCard legacy={list.data.legacy} on={list.data.settings.legacyTokensEnabled} />}

      <GroupCard group="api" title="API settings" intro="Switches and limits for every connected app.">
        {(data) => <ApiSettingsForm initial={data} />}
      </GroupCard>

      {editing && list.data && (
        <KeyDialog
          list={list.data}
          editing={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onCreated={(c) => {
            setEditing(null);
            setShown(c);
            refresh();
          }}
          onSaved={() => {
            setEditing(null);
            toast.success("Saved.");
            refresh();
          }}
        />
      )}
      {shown && <ConnectDialog c={shown} onClose={() => setShown(null)} />}
      {hookFor && hooks.data && (
        <WebhookDialog keyId={hookFor.id} appName={hookFor.name} scopes={hookFor.scopes} events={hooks.data.events} onClose={() => setHookFor(null)} />
      )}
      {confirm && (
        <AlertDialog open onOpenChange={(o) => !o && setConfirm(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{confirm.kind === "rotate" ? `New key for ${confirm.key.name}?` : `Revoke ${confirm.key.name}?`}</AlertDialogTitle>
              <AlertDialogDescription>
                {confirm.kind === "rotate"
                  ? confirm.key.oldKeyWorksUntil
                    ? "The last new key is still being switched over. Wait until the old key stops, or revoke and connect again."
                    : `You get a new key to give the app. The current key keeps working for ${list.data?.settings.rotateGraceHours ?? 24} hours (API settings below), then stops.`
                  : confirm.key.managedBy === "salesos"
                    ? "Sales OS stops sending instant lead updates and can't read spending. Check connection in Settings > Sales OS gives it a new key."
                    : "The app stops working with the API at once. This can't be undone; connect it again for a new key."}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <FormError error={act.error} />
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <Button variant={confirm.kind === "revoke" ? "destructive" : "default"} disabled={act.isPending} onClick={() => act.mutate(confirm)}>
                {confirm.kind === "rotate" ? "Make new key" : "Revoke"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}

function KeyDialog({
  list,
  editing,
  onClose,
  onCreated,
  onSaved,
}: {
  list: KeyList;
  editing: ApiKeyDto | null;
  onClose: () => void;
  onCreated: (c: Connect) => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(editing?.name ?? "");
  const [scopes, setScopes] = useState<string[]>(editing?.scopes ?? ["leads:write"]);
  // A source switched off since isn't offered; the admin must pick an active one.
  const current = editing?.leadSource?.id;
  const [sourceId, setSourceId] = useState(current && list.leadSources.some((s) => s.id === current) ? current : editing ? "" : (list.leadSources[0]?.id ?? ""));
  const [limit, setLimit] = useState(editing?.rateLimitPerMin ?? list.settings.defaultRateLimitPerMin);
  // Expiry as a day ("" = never); new keys start from Settings' default.
  const initialExpiry = editing ? (editing.expiresAt ? toDay(new Date(editing.expiresAt)) : "") : list.settings.defaultKeyExpiryDays ? toDay(new Date(Date.now() + list.settings.defaultKeyExpiryDays * 86_400_000)) : "";
  const [expiry, setExpiry] = useState(initialExpiry);
  // Unchanged date of an already expired key (it may have stopped earlier today), or a day before today.
  const expiredNow = !!expiry && ((!!editing?.expired && expiry === initialExpiry) || expiry < toDay(new Date()));
  const [ips, setIps] = useState((editing?.allowedIps ?? []).join("\n"));
  const ipList = ips.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  const needsSource = scopes.includes("leads:write");
  const save = useMutation({
    mutationFn: () => {
      const body = {
        name,
        scopes,
        leadSourceId: needsSource ? sourceId || null : null,
        rateLimitPerMin: limit,
        allowedIps: ipList,
        // Only sent when changed, so saving other fields never trips over a past expiry.
        ...(expiry !== initialExpiry || !editing ? { expiresAt: expiry ? new Date(`${expiry}T23:59:59`).toISOString() : null } : {}),
      };
      return editing ? api(`/api/api-keys/${editing.id}`, { method: "PATCH", body }) : api<Connect>("/api/api-keys", { method: "POST", body });
    },
    onSuccess: (r) => (editing ? onSaved() : onCreated(r as Connect)),
  });
  const invalid = !name.trim()
    ? "Give the app a name."
    : scopes.length === 0
      ? "Pick at least one thing the app may do."
      : needsSource && !sourceId
        ? "Pick the lead source new leads go through (add one in Settings > Leads first)."
        : ipList.some((r) => !IP_RULE.test(r))
          ? `Not an IP address or range: ${ipList.filter((r) => !IP_RULE.test(r)).join(", ")}`
          : rangeError([["Requests a minute", limit, 10, 6000]]);
  const toggle = (s: string, on: boolean) => setScopes((cur) => (on ? [...new Set([...cur, s])] : cur.filter((x) => x !== s)));
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(34rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>{editing ? `Edit ${editing.name}` : "Connect an app"}</DialogTitle>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!invalid) save.mutate();
          }}
        >
          <div>
            <Label htmlFor="api-name">App name</Label>
            <Input id="api-name" className="mt-1" value={name} maxLength={80} placeholder="e.g. Website form, Zapier" onChange={(e) => setName(e.target.value)} />
          </div>
          {!editing && (
            <div className="flex flex-wrap gap-2">
              {PRESETS.map((p) => (
                <Button key={p.label} type="button" size="sm" variant="outline" onClick={() => setScopes(p.scopes)}>
                  {p.label}
                </Button>
              ))}
            </div>
          )}
          <fieldset>
            <legend className="mb-1 text-sm font-medium">What it may do</legend>
            {Object.entries(list.scopes).map(([s, label]) => (
              <label key={s} className="flex items-center gap-2 py-1 text-sm">
                <Checkbox checked={scopes.includes(s)} onCheckedChange={(v) => toggle(s, v === true)} />
                {label}
              </label>
            ))}
            <Hint>Apps can never delete leads or contacts.</Hint>
          </fieldset>
          {needsSource && (
            <div>
              <Label htmlFor="api-source">New leads go through</Label>
              <NativeSelect id="api-source" className="mt-1" value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
                {(list.leadSources.length === 0 || !sourceId) && <option value="">{list.leadSources.length ? "Pick a lead source" : "No lead sources yet"}</option>}
                {list.leadSources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </NativeSelect>
              <Hint>The lead source decides which reps get the leads.</Hint>
            </div>
          )}
          <NumberField label="Requests a minute" min={10} max={6000} value={limit} onChange={setLimit} hint="More than this gets a 'try again' answer." />
          <div>
            <Label htmlFor="api-expiry">Stops working after</Label>
            <div className="mt-1 flex items-center gap-2">
              <DateInput id="api-expiry" className="w-auto min-w-0 flex-1" value={expiry} min={toDay(new Date(Date.now() + 86_400_000))} onChange={(e) => setExpiry(e.target.value)} />
              {expiry && (
                <Button type="button" size="sm" variant="ghost" onClick={() => setExpiry("")}>
                  Never
                </Button>
              )}
            </div>
            <Hint className={expiredNow ? "text-destructive" : undefined}>
              {!expiry
                ? "Never expires. Pick a day for keys given to outside companies."
                : expiredNow
                  ? "This key has expired. Pick a new day, or Never, to turn it back on."
                  : "The key stops at the end of that day. Edit the app to extend it."}
            </Hint>
          </div>
          <div>
            <Label htmlFor="api-ips">Only from these addresses (optional)</Label>
            <Textarea id="api-ips" className="mt-1 font-mono text-xs" rows={2} value={ips} placeholder={"203.0.113.7\n198.51.100.0/24"} onChange={(e) => setIps(e.target.value)} />
            <Hint>One IP or range per line. Empty: the key works from anywhere. Requests from other addresses are refused.</Hint>
          </div>
          <FormError error={save.error} />
          {invalid && name && <p className="text-sm text-muted-foreground">{invalid}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!!invalid || save.isPending}>
              {editing ? "Save" : "Connect"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ConnectDialog({ c, onClose }: { c: Connect; onClose: () => void }) {
  const forApp = `Address: ${c.baseUrl}\nKey: ${c.key}\nDocs: ${c.docsUrl}`;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(40rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>Connect {c.item.name}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <Alert variant="warning">
            <KeyRound />
            <AlertDescription>Copy the key now. It is shown only once.</AlertDescription>
          </Alert>
          <CopyBox label="Everything the app needs" value={forApp} />
          <Hint>
            The app sends the key as <code>Authorization: Bearer …</code> and can check it works at {c.testUrl}.
          </Hint>
        </div>
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ApiSettingsForm({ initial }: { initial: ApiGroup }) {
  const { value: v, set, dirty } = useDraft<ApiGroup>({ ...initial });
  const qc = useQueryClient();
  const save = useSaveGroup("api");
  const invalid = rangeError([
    ["Old key keeps working after a rotate", v.rotateGraceHours, 0, 168],
    ["Requests a minute for new apps", v.defaultRateLimitPerMin, 10, 6000],
    ["Tries per update", v.webhookMaxAttempts, 1, 15],
    ["Wait for an answer", v.webhookTimeoutSec, 2, 30],
    ["Pause after failures in a row", v.webhookPauseAfterFailures, 5, 1000],
    ["New keys stop working after", v.defaultKeyExpiryDays, 0, 730],
  ]);
  return (
    <form
      className="mt-2"
      onSubmit={(e) => {
        e.preventDefault();
        // The apps list reads these too (rotate message, new key's default limit).
        if (dirty && !invalid) save.mutate(v, { onSuccess: () => void qc.invalidateQueries({ queryKey: ["api-keys"] }) });
      }}
    >
      <div className="divide-y">
        <SwitchRow
          label="API switched on"
          hint="Off: every connected app above stops at once. Lead sources and Sales OS tokens from before keep working."
          checked={v.enabled}
          onChange={(x) => set("enabled", x)}
        />
        <NumberField
          label="After 'New key', the old key keeps working for"
          suffix="hours"
          min={0}
          max={168}
          value={v.rotateGraceHours}
          onChange={(x) => set("rotateGraceHours", x)}
          hint="Time to put the new key into the app. 0 = the old key stops at once."
        />
        <NumberField
          label="Requests a minute for new apps"
          min={10}
          max={6000}
          value={v.defaultRateLimitPerMin}
          onChange={(x) => set("defaultRateLimitPerMin", x)}
        />
        <SwitchRow
          label="One-click connect"
          hint="Apps may send an admin to an approval page instead of you copying a key by hand."
          checked={v.connectEnabled}
          onChange={(x) => set("connectEnabled", x)}
        />
        <SwitchRow
          label="Older tokens work"
          hint="Lead-source tokens (X-UIC-Lead-Token) and the Sales OS token from before API keys. Switch off once every app uses a key (Older connections above)."
          checked={v.legacyTokensEnabled}
          onChange={(x) => set("legacyTokensEnabled", x)}
        />
        <NumberField
          label="New keys stop working after"
          suffix="days"
          min={0}
          max={730}
          value={v.defaultKeyExpiryDays}
          onChange={(x) => set("defaultKeyExpiryDays", x)}
          hint="0 = never. Each key's own date can be changed when you edit the app."
        />
        <SwitchRow
          label="Live updates (webhooks) switched on"
          hint="Off: nothing is sent to apps, and changes made meanwhile are not sent later."
          checked={v.webhooksEnabled}
          onChange={(x) => set("webhooksEnabled", x)}
        />
        <NumberField
          label="Tries per update"
          min={1}
          max={15}
          value={v.webhookMaxAttempts}
          onChange={(x) => set("webhookMaxAttempts", x)}
          hint="When the app doesn't answer: again after 1 min, 5 min, 30 min, 2 h, then every 6 h."
        />
        <NumberField
          label="Wait for the app to answer"
          suffix="seconds"
          min={2}
          max={30}
          value={v.webhookTimeoutSec}
          onChange={(x) => set("webhookTimeoutSec", x)}
        />
        <NumberField
          label="Pause a webhook after this many failures in a row"
          min={5}
          max={1000}
          value={v.webhookPauseAfterFailures}
          onChange={(x) => set("webhookPauseAfterFailures", x)}
          hint="Stops sending to an app that is down. Switch it back on from its row above."
        />
      </div>
      <SaveBar dirty={dirty} pending={save.isPending} error={save.error} invalid={invalid} />
    </form>
  );
}
