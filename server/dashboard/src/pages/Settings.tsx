import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Plus, Save, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { NavLink, Navigate, Route, Routes, useLocation } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { tabLinkClass, tabsListClass } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { api, type DeviceConfig, type Settings } from "../api";
import { MaintenanceJobs } from "../components/MaintenanceJobs";
import { ClientListPanel } from "../components/Privacy";
import { ErrorBox, FormError, Hint, PageHeader, Spinner } from "../ui";
import { AiTab } from "./settings/AiHints";
import { AlertsTab } from "./settings/Alerts";
import { CallbackTimesSection, ListHoldSection } from "./settings/CallbackTimes";
import { DataStorageSections } from "./settings/DataStorage";
import { DncTab } from "./settings/Dnc";
import { LeadSourcesTab } from "./settings/LeadSources";
import { OutcomesTab } from "./settings/Outcomes";
import { PhonesTab } from "./settings/Phones";
import { RetentionTab } from "./settings/Retention";
import { ScriptsTab } from "./settings/Scripts";
import { SecurityTab } from "./settings/Security";
import { TargetsTab } from "./settings/Targets";
import { TemplatesTab } from "./settings/Templates";
import { ZohoCrmTab } from "./settings/ZohoCrm";

const TABS = [
  { to: "/settings/calling", label: "Calling" },
  { to: "/settings/leads", label: "Leads & numbers" },
  { to: "/settings/privacy", label: "Privacy & data" },
  { to: "/settings/ai", label: "AI" },
  { to: "/settings/alerts", label: "Alerts" },
  { to: "/settings/zoho", label: "Zoho CRM" },
  { to: "/settings/phones", label: "Phones" },
  { to: "/settings/security", label: "Security" },
  { to: "/settings/advanced", label: "Advanced" },
];

// Old tab URLs (bookmarks, links in messages) land on the section's new home.
const OLD_TABS: [string, string][] = [
  ["outcomes", "/settings/calling#outcomes"],
  ["scripts", "/settings/calling#scripts"],
  ["templates", "/settings/calling#templates"],
  ["targets", "/settings/calling#targets"],
  ["lead-sources", "/settings/leads#lead-sources"],
  ["dnc", "/settings/leads#dnc"],
  ["retention", "/settings/privacy"],
];

/** Admin settings in tabs (each its own URL). Managers reach Do not call through their own route. */
export function SettingsPage() {
  return (
    <>
      <PageHeader title="Settings" subtitle="What reps see on calls, where leads go, privacy, AI, alerts and Zoho." />
      <nav aria-label="Settings" className={cn(tabsListClass, "mb-5")}>
        {TABS.map((t) => (
          <NavLink key={t.to} to={t.to} className={tabLinkClass}>
            {t.label}
          </NavLink>
        ))}
      </nav>
      <ScrollToHash />
      <Routes>
        <Route index element={<Navigate to="/settings/calling" replace />} />
        <Route path="calling" element={<CallingTab />} />
        <Route path="leads" element={<LeadsTab />} />
        <Route path="privacy" element={<PrivacyDataTab />} />
        <Route path="ai" element={<AiTab />} />
        <Route path="alerts" element={<AlertsTab />} />
        <Route path="zoho" element={<ZohoCrmTab />} />
        <Route path="phones" element={<PhonesTab />} />
        <Route path="security" element={<SecurityTab />} />
        <Route path="advanced" element={<AdvancedTab />} />
        {OLD_TABS.map(([from, to]) => (
          <Route key={from} path={from} element={<Navigate to={to} replace />} />
        ))}
        <Route path="*" element={<Navigate to="/settings/calling" replace />} />
      </Routes>
    </>
  );
}

/** Old tab links point at a section (#dnc); scroll to it once it has rendered. */
function ScrollToHash() {
  const { hash, pathname } = useLocation();
  useEffect(() => {
    if (!hash) return;
    const t = setTimeout(() => document.getElementById(hash.slice(1))?.scrollIntoView({ block: "start" }), 50);
    return () => clearTimeout(t);
  }, [hash, pathname]);
  return null;
}

function Section({ id, children }: { id: string; children: ReactNode }) {
  return (
    <section id={id} className="mb-4 scroll-mt-20">
      {children}
    </section>
  );
}

function CallingTab() {
  return (
    <>
      <Section id="outcomes">
        <OutcomesTab />
      </Section>
      <Section id="scripts">
        <ScriptsTab />
      </Section>
      <Section id="templates">
        <TemplatesTab />
      </Section>
      <Section id="targets">
        <TargetsTab />
      </Section>
      <Section id="callback-times">
        <CallbackTimesSection />
      </Section>
      <Section id="list-hold">
        <ListHoldSection />
      </Section>
    </>
  );
}

function PrivacyDataTab() {
  return (
    <>
      <RetentionTab />
      <DataStorageSections />
    </>
  );
}

function LeadsTab() {
  return (
    <>
      <Section id="lead-sources">
        <LeadSourcesTab />
      </Section>
      <Section id="lead-tags">
        <LeadTags />
      </Section>
      <Section id="dnc">
        <DncTab />
      </Section>
      <Section id="personal-calls">
        <PersonalCalls />
      </Section>
    </>
  );
}

/** The tags reps may pick on a lead. Each add/remove saves the whole list. */
function LeadTags() {
  const qc = useQueryClient();
  const settings = useSettings();
  const [draft, setDraft] = useState("");
  const tags = settings.data?.lead?.allowedTags ?? [];
  const save = useMutation({
    mutationFn: (allowedTags: string[]) => api<{ allowedTags: string[] }>("/api/settings/lead-tags", { method: "PUT", body: { allowedTags } }),
    onSuccess: (data) => {
      setDraft("");
      qc.setQueryData<Settings>(["settings"], (s) => (s?.lead ? { ...s, lead: { ...s.lead, allowedTags: data.allowedTags } } : s));
      void qc.invalidateQueries({ queryKey: ["lead-options"] });
    },
  });
  const add = () => {
    const t = draft.trim();
    if (!t) return;
    if (tags.some((x) => x.toLowerCase() === t.toLowerCase())) return setDraft("");
    save.mutate([...tags, t]);
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Lead tags</CardTitle>
        <CardDescription>Tags reps can put on a lead. They sync to Zoho.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {settings.isPending ? (
          <Spinner label="Loading settings" />
        ) : settings.isError ? (
          <ErrorBox error={settings.error} onRetry={() => void settings.refetch()} />
        ) : (
          <>
            <ul aria-label="Lead tags" className="flex flex-wrap gap-2">
              {tags.map((t) => (
                <li key={t}>
                  <Badge variant="outline" className="gap-1 py-1 pl-2 pr-1 text-sm font-normal">
                    {t}
                    <Button variant="ghost" size="icon-sm" aria-label={`Remove ${t}`} disabled={save.isPending} className="size-5 text-muted-foreground" onClick={() => save.mutate(tags.filter((x) => x !== t))}>
                      <X className="size-3.5" />
                    </Button>
                  </Badge>
                </li>
              ))}
              {tags.length === 0 && <li className="text-sm text-muted-foreground">No tags yet.</li>}
            </ul>
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                add();
              }}
            >
              <Input aria-label="New tag" placeholder="New tag" maxLength={50} value={draft} onChange={(e) => setDraft(e.target.value)} className="max-w-64" />
              <Button type="submit" variant="outline" disabled={save.isPending || !draft.trim() || tags.length >= 100}>
                <Plus /> Add
              </Button>
            </form>
            <Hint>Removing a tag here doesn't take it off leads that already have it.</Hint>
            <FormError error={save.error} />
          </>
        )}
      </CardContent>
    </Card>
  );
}

const useSettings = () => useQuery({ queryKey: ["settings"], queryFn: () => api<Settings>("/api/settings") });

/** "Business calls only" plus the client list. Saves the whole device config with just this switch changed. */
function PersonalCalls() {
  const qc = useQueryClient();
  const settings = useSettings();
  const save = useMutation({
    mutationFn: (businessOnly: boolean) =>
      api<DeviceConfig>("/api/settings/device-config", { method: "PUT", body: { ...settings.data!.deviceConfig, businessOnly } }),
    onSuccess: (data) => {
      toast.success("Saved. Phones pick this up on their next sync.");
      qc.setQueryData<Settings>(["settings"], (s) => (s ? { ...s, deviceConfig: data } : s));
    },
  });
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Personal calls</CardTitle>
          <CardDescription>Keep reps' personal calls off the server.</CardDescription>
        </CardHeader>
        <CardContent>
          {settings.isPending ? (
            <Spinner label="Loading settings" />
          ) : settings.isError ? (
            <ErrorBox error={settings.error} onRetry={() => void settings.refetch()} />
          ) : (
            <>
              <SettingSwitch
                id="s-business"
                label="Business calls only"
                hint="Phones skip calls with numbers saved in the rep's contacts, unless the number is on the client list below. New numbers still upload."
                checked={save.isPending ? !!save.variables : settings.data.deviceConfig.businessOnly}
                onChange={(v) => save.mutate(v)}
              />
              <FormError error={save.error} />
            </>
          )}
        </CardContent>
      </Card>
      <ClientListPanel />
    </>
  );
}

/** Upload settings, catch-up jobs, app version and test alert: closed by default so nobody changes them by accident. */
function AdvancedTab() {
  const settings = useSettings();
  return (
    <Collapsible className="rounded-xl border bg-card p-4">
      <CollapsibleTrigger className="cursor-pointer font-medium">Show advanced settings</CollapsibleTrigger>
<CollapsibleContent>
      <p className="mt-1 text-sm text-muted-foreground">Change only if recordings are not uploading.</p>
      <div className="mt-4">
        {settings.isPending ? (
          <Spinner label="Loading settings" />
        ) : settings.isError ? (
          <ErrorBox error={settings.error} onRetry={() => void settings.refetch()} />
        ) : (
          <>
            <DeviceConfigForm key={JSON.stringify(settings.data.deviceConfig)} initial={settings.data.deviceConfig} />
            <MaintenanceJobs />
            <h3 className="mb-2 mt-6 font-semibold">Latest app version</h3>
            <Card className="break-all p-4 text-sm text-muted-foreground">
              {settings.data.latestApp
                ? `${settings.data.latestApp.versionName} (${settings.data.latestApp.versionCode}) · ${settings.data.latestApp.fileName}`
                : "No app version published yet."}
            </Card>
            <AppUpdateForm key={`${settings.data.deviceConfig.minVersionCode}-${settings.data.deviceConfig.requireLatest}`} initial={settings.data.deviceConfig} />
          </>
        )}
      </div>
    </CollapsibleContent>
</Collapsible>
  );
}

/** Force update: phones older than this must update (the app installs it and shows "Update required"). */
function AppUpdateForm({ initial }: { initial: DeviceConfig }) {
  const qc = useQueryClient();
  const [min, setMin] = useState(initial.minVersionCode ? String(initial.minVersionCode) : "");
  const [requireLatest, setRequireLatest] = useState(initial.requireLatest);
  const minOk = min.trim() === "" || /^[1-9]\d{0,8}$/.test(min.trim());
  const body = { minVersionCode: min.trim() ? Number(min.trim()) : null, requireLatest };
  const dirty = body.minVersionCode !== initial.minVersionCode || requireLatest !== initial.requireLatest;
  const save = useMutation({
    mutationFn: () => api<DeviceConfig>("/api/settings/app-update", { method: "PUT", body }),
    onSuccess: (data) => {
      toast.success("Saved. Older phones will be asked to update.");
      qc.setQueryData<Settings>(["settings"], (s) => (s ? { ...s, deviceConfig: data } : s));
    },
  });
  return (
    <>
      <h3 className="mb-2 mt-6 font-semibold">Required app version</h3>
      <Card className="p-4">
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (minOk && dirty) save.mutate();
          }}
        >
          <SettingSwitch id="s-require-latest" label="Always require the latest version" hint="Phones must install each new version." checked={requireLatest} onChange={setRequireLatest} />
          {!requireLatest && (
            <div>
              <Label htmlFor="s-min-version">Lowest version allowed (version code)</Label>
              <Input id="s-min-version" inputMode="numeric" className="w-32" value={min} onChange={(e) => setMin(e.target.value)} aria-describedby="s-min-version-hint" aria-invalid={!minOk} />
              <Hint id="s-min-version-hint" className={minOk ? "" : "text-destructive"}>
                Older phones must update. Leave empty for no limit.
              </Hint>
            </div>
          )}
          <Button type="submit" disabled={!dirty || !minOk || save.isPending}>
            <Save aria-hidden />
            Save
          </Button>
        </form>
      </Card>
    </>
  );
}

function SettingSwitch({ id, label, hint, checked, onChange }: { id: string; label: string; hint: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-start justify-between gap-4 py-3">
      <div>
        <Label htmlFor={id} className="mb-0 cursor-pointer">
          {label}
        </Label>
        <Hint id={`${id}-hint`}>{hint}</Hint>
      </div>
      <Switch id={id} className="mt-0.5" checked={checked} onCheckedChange={onChange} aria-describedby={`${id}-hint`} />
    </div>
  );
}

function DeviceConfigForm({ initial }: { initial: DeviceConfig }) {
  const qc = useQueryClient();
  const [form, setForm] = useState({ ...initial, folders: initial.recorderFolders.join("\n"), cutoff: String(initial.backlogCutoffDays) });
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }));

  const folderList = form.folders
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const cutoff = Number(form.cutoff);
  const foldersOk = folderList.length <= 50 && folderList.every((f) => f.length <= 200);
  const cutoffOk = /^\d+$/.test(form.cutoff) && cutoff >= 0 && cutoff <= 3650;
  const config: DeviceConfig = {
    recorderFolders: folderList,
    liveNetwork: form.liveNetwork,
    backlogEnabled: form.backlogEnabled,
    backlogCutoffDays: cutoff,
    maxParallelUploads: form.maxParallelUploads,
    compressAudio: form.compressAudio,
    // Set on the Leads & numbers tab; always the saved value here.
    businessOnly: initial.businessOnly,
    // Set in "Required app version" below; always the saved values here.
    minVersionCode: initial.minVersionCode,
    requireLatest: initial.requireLatest,
  };
  // Compare only the fields this form sends (the server also returns phone settings saved elsewhere).
  const dirty = (Object.keys(config) as (keyof DeviceConfig)[]).some((k) => JSON.stringify(config[k]) !== JSON.stringify(initial[k]));

  const save = useMutation({
    mutationFn: () => api<DeviceConfig>("/api/settings/device-config", { method: "PUT", body: config }),
    onSuccess: (data) => {
      toast.success("Saved. Phones pick this up on their next sync.");
      qc.setQueryData<Settings>(["settings"], (s) => (s ? { ...s, deviceConfig: data } : s));
    },
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Phone recording & upload</CardTitle>
        <CardDescription>Where phones find recordings and how they upload them.</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-6"
          onSubmit={(e) => {
            e.preventDefault();
            if (foldersOk && cutoffOk && dirty) save.mutate();
          }}
        >
          <div>
            <Label htmlFor="s-folders">Recorder folders, one per line</Label>
            <Textarea id="s-folders" rows={8} className="font-mono" value={form.folders} onChange={(e) => set("folders", e.target.value)} aria-describedby="s-folders-hint" aria-invalid={!foldersOk} />
            <Hint id="s-folders-hint" className={foldersOk ? "" : "text-destructive"}>
              Folders in the phone's storage, such as Recordings/Call. {folderList.length}/50
            </Hint>
          </div>

          <div>
            <p id="s-net-label" className="mb-1.5 text-sm font-medium text-foreground">
              Upload calls on
            </p>
            <ToggleGroup type="single" aria-labelledby="s-net-label" value={form.liveNetwork} onValueChange={(v) => v && set("liveNetwork", v as typeof form.liveNetwork)}>
              {(
                [
                  ["any", "Any network"],
                  ["wifi", "Wi-Fi only"],
                ] as const
              ).map(([v, l]) => (
                <ToggleGroupItem key={v} value={v} className="min-h-11">
                  {form.liveNetwork === v && <Check aria-hidden />}
                  {l}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>

          <div className="divide-y">
            <SettingSwitch id="s-backlog" label="Also upload older calls" hint="Calls recorded before the app was installed." checked={form.backlogEnabled} onChange={(v) => set("backlogEnabled", v)} />
            {form.backlogEnabled && (
              <div className="flex flex-wrap items-center gap-2 py-3 text-sm">
                <Label htmlFor="s-cutoff" className="mb-0">
                  From the last
                </Label>
                <Input id="s-cutoff" inputMode="numeric" className="w-24" value={form.cutoff} onChange={(e) => set("cutoff", e.target.value)} aria-describedby="s-cutoff-hint" aria-invalid={!cutoffOk} />
                <span>days</span>
                <Hint id="s-cutoff-hint" className={cn("w-full", cutoffOk ? "" : "text-destructive")}>
                  0 to 3650.
                </Hint>
              </div>
            )}
            <SettingSwitch id="s-compress" label="Make audio smaller before upload" hint="Uses less mobile data." checked={form.compressAudio} onChange={(v) => set("compressAudio", v)} />
          </div>

          <div>
            <p id="s-par-label" className="mb-1.5 text-sm font-medium text-foreground">
              Uploads at the same time
            </p>
            <ToggleGroup type="single" aria-labelledby="s-par-label" value={String(form.maxParallelUploads)} onValueChange={(v) => v && set("maxParallelUploads", Number(v))}>
              {[1, 2, 3, 4].map((n) => (
                <ToggleGroupItem key={n} value={String(n)} className="size-11 px-0">
                  {n}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <Hint>Phones with little memory always upload one at a time.</Hint>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t pt-4">
            <Button type="submit" disabled={!dirty || !foldersOk || !cutoffOk || save.isPending}>
              <Save aria-hidden />
              {save.isPending ? "Saving…" : "Save changes"}
            </Button>
            <Button
              variant="ghost"
              disabled={!dirty || save.isPending}
              onClick={() => {
                save.reset();
                setForm({ ...initial, folders: initial.recorderFolders.join("\n"), cutoff: String(initial.backlogCutoffDays) });
              }}
            >
              Discard changes
            </Button>
            <span aria-live="polite">
              <FormError error={save.error} />
            </span>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
