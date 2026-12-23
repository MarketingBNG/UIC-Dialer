import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { AlertTriangle, AtSign, Clock, Gauge, Inbox, MessageCircle, Phone, PhoneIncoming, Reply, Send, TimerOff, CalendarCheck, Percent, type LucideIcon } from "lucide-react";
import { toast } from "sonner";
import { api, fetchMe, qs, type Me } from "../api";
import { formatDuration, formatWhen, istDay } from "../format";
import { Empty, ErrorBox, FormError, Hint, PageHeader, Pill, Spinner } from "../ui";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { DateInput } from "@/components/ui/date-input";
import { RankedBars, StackedBars } from "../components/Charts";

type Rep = { id: string; name: string | null; email: string; active: boolean };
type Summary = {
  from: string;
  to: string;
  totals: { calls: number; connected: number; talkTimeS: number; connectRate: number | null; firstCallAt: string | null; lastCallAt: string | null; messages: number; followUpsDone: number; outcomes: Record<string, number> };
  days: { day: string; calls: number; connected: number; outcomes: Record<string, number> }[];
};
type CallRow = {
  kind: "call" | "activity";
  id: string;
  at: string;
  phone: string | null;
  name: string | null;
  direction: string;
  durationS: number | null;
  answered: boolean;
  outcome: string | null;
  note: string | null;
  summary: string | null;
  sentiment: string | null;
};
type Delays = {
  leadUntouchedMin: number;
  followUps: { kind: string; contactId: string | null; name: string | null; phone: string; dueAt: string; lateMin: number }[];
  newLeads: { id: string; name: string | null; phone: string | null; source: string | null; at: string; touchedAt: string | null; responseMin: number | null; untouched: boolean; late: boolean }[];
};
type PerfSettings = { leadUntouchedMin: number; replyLateHours: number };
type Mail = { id: string; from: string; fromName: string | null; subject: string | null; at: string; action: "REPLIED" | "FORWARDED" | "DELETED" | "ARCHIVED" | "WAITING"; replyMin: number | null; waitingMin: number | null; late: boolean; unread: boolean };
type EmailStats = {
  connection: { connected: boolean; email: string | null; lastSyncAt: string | null; needsReconnect: boolean };
  replyLateHours: number;
  totals: { received: number; sent: number; peopleEmailed: number; replied: number; medianReplyMin: number | null; late: number; waiting: number };
  days: { day: string; received: number; sent: number }[];
  mails: Mail[];
};
const ACTION_LABEL: Record<Mail["action"], string> = { REPLIED: "Replied", FORWARDED: "Forwarded", DELETED: "Deleted, no reply", ARCHIVED: "Archived, no reply", WAITING: "Not replied yet" };

const DAY_MS = 86_400_000;
const repName = (r: Rep) => r.name || r.email;
/** "2 h 5 m", "3 d 4 h", "12 m". */
export function minutesText(m: number) {
  if (m < 60) return `${m} m`;
  if (m < 1440) return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} m` : ""}`;
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  return `${d} d${h ? ` ${h} h` : ""}`;
}
const dayLabel = (d: string) => new Date(`${d}T12:00:00+05:30`).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
const KIND_LABEL: Record<string, string> = { FOLLOW_UP: "Follow-up", MISSED_CALL: "Missed call", NEW_LEAD: "New lead" };

/** Performance: admins pick a rep; a rep or manager sees only their own stats. Calls, outcomes, discussions and delays. */
export function PerformancePage() {
  const me = useQuery<Me | null>({ queryKey: ["me"], queryFn: fetchMe, enabled: false });
  const isAdmin = me.data?.role === "ADMIN" || (me.data?.role === "MANAGER" && !!me.data?.isHead && !!me.data?.team);
  const reps = useQuery({ queryKey: ["perf-reps"], queryFn: () => api<{ items: Rep[] }>("/api/performance/reps") });
  const [repId, setRepId] = useState<string>("");
  const today = istDay();
  const [from, setFrom] = useState(istDay(Date.now() - 6 * DAY_MS));
  const [to, setTo] = useState(today);
  useEffect(() => {
    if (!repId && reps.data?.items[0]) setRepId(reps.data.items[0].id);
  }, [reps.data, repId]);

  if (reps.isPending) return <Spinner label="Loading" />;
  if (reps.isError) return <ErrorBox error={reps.error} onRetry={() => void reps.refetch()} />;
  if (!reps.data.items.length) return <Empty title="No reps">{isAdmin ? "No active reps to show yet." : "Your stats aren't available."}</Empty>;

  return (
    <div className="space-y-6">
      <PageHeader title="Performance" subtitle="Calls, what was discussed, and anything running late." />
      {/* Filters stay on screen while scrolling (below the phone header on small screens). */}
      <div className="sticky top-[calc(3.5rem+env(safe-area-inset-top))] z-20 flex flex-wrap items-end gap-4 rounded-lg border bg-background/95 px-3 py-3 shadow-sm backdrop-blur md:top-2">
        <div>
          <Label htmlFor="pf-from">From</Label>
          <DateInput id="pf-from" value={from} max={to} onChange={(e) => setFrom(e.target.value || from)} />
        </div>
        <div>
          <Label htmlFor="pf-to">To</Label>
          <DateInput id="pf-to" value={to} min={from} max={today} onChange={(e) => setTo(e.target.value || to)} />
        </div>
        {reps.data.items.length > 1 && (
          <div className="min-w-56">
            <Label htmlFor="pf-person">Person</Label>
            <NativeSelect id="pf-person" value={repId} onChange={(e) => setRepId(e.target.value)}>
              {reps.data.items.map((r) => (
                <option key={r.id} value={r.id}>
                  {repName(r)}
                </option>
              ))}
            </NativeSelect>
          </div>
        )}
      </div>
      {isAdmin && reps.data.items.length > 1 && (
        <TeamRankingCard reps={reps.data.items} from={from} to={to} onPick={(id) => { setRepId(id); document.getElementById("perf-person")?.scrollIntoView({ behavior: "smooth", block: "start" }); }} />
      )}
      {repId && reps.data.items.length > 1 && (
        <h2 id="perf-person" className="scroll-mt-28 text-lg font-semibold">{repName(reps.data.items.find((r) => r.id === repId) ?? reps.data.items[0]!)}</h2>
      )}
      {repId && (
        <>
          <ScorecardCard repId={repId} from={from} to={to} />
          <DelaysCard repId={repId} from={from} to={to} />
          <EmailCard repId={repId} from={from} to={to} />
          <SummaryCard repId={repId} from={from} to={to} />
          <CallsCard repId={repId} from={from} to={to} />
          {/* Only admins can change the limits (the server refuses a Head). */}
          {me.data?.role === "ADMIN" && <SettingsCard />}
        </>
      )}
    </div>
  );
}

type Factor = { label: string; pct: number | null; detail: string };
const tone = (p: number) => (p >= 80 ? "#16a34a" : p >= 50 ? "#d97706" : "#dc2626");
const pctOf = (good: number, all: number) => (all > 0 ? Math.round((good / all) * 100) : null);

/** A ring gauge: the share as an arc, coloured green / amber / red. */
function Ring({ pct, size = 96 }: { pct: number | null; size?: number }) {
  const r = size / 2 - 8;
  const c = 2 * Math.PI * r;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={pct == null ? "No data" : `${pct}%`}>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="currentColor" strokeOpacity={0.12} strokeWidth={8} />
      {pct != null && (
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={tone(pct)} strokeWidth={8} strokeLinecap="round"
          strokeDasharray={`${(c * pct) / 100} ${c}`} transform={`rotate(-90 ${size / 2} ${size / 2})`} />
      )}
      <text x="50%" y="50%" dominantBaseline="central" textAnchor="middle" className="fill-current text-lg font-semibold tabular-nums">
        {pct == null ? "—" : `${pct}%`}
      </text>
    </svg>
  );
}

/** Scorecard: each factor as a gauge (calls answered, lead response, follow-ups, email replies) and an overall score. */
/** The Scorecard factors and the overall score (average of the factors that have data). */
function scoreOf(sum?: Summary, del?: Delays, mail?: EmailStats): { factors: Factor[]; overall: number | null } {
  const factors: Factor[] = [];
  if (sum) {
    const t = sum.totals;
    factors.push({ label: "Calls answered", pct: t.connectRate == null ? null : Math.round(t.connectRate * 100), detail: `${t.connected} of ${t.calls} calls` });
  }
  if (del) {
    const leads = del.newLeads;
    const onTime = leads.filter((l) => !l.late && !l.untouched).length;
    const times = leads.map((l) => l.responseMin).filter((m): m is number => m != null).sort((x, y) => x - y);
    const med = times.length ? times[Math.floor(times.length / 2)] : null;
    factors.push({ label: "Lead response", pct: pctOf(onTime, leads.length), detail: leads.length ? `${onTime} of ${leads.length} within ${del.leadUntouchedMin} m${med != null ? ` · usual ${minutesText(med)}` : ""}` : "No new leads" });
    const done = sum?.totals.followUpsDone ?? 0;
    const late = del.followUps.length;
    factors.push({ label: "Follow-ups on time", pct: pctOf(done, done + late), detail: `${done} done · ${late} late now` });
  }
  if (mail && mail.connection.connected) {
    const t = mail.totals;
    factors.push({ label: "Emails replied", pct: pctOf(t.replied, t.received), detail: `${t.replied} of ${t.received} mails` });
    factors.push({ label: "Reply time", pct: pctOf(t.received - t.late, t.received), detail: `${t.medianReplyMin != null ? `usual ${minutesText(t.medianReplyMin)} · ` : ""}${t.late} late (over ${mail.replyLateHours} h)` });
  }
  const scored = factors.filter((f) => f.pct != null);
  const overall = scored.length ? Math.round(scored.reduce((n, f) => n + f.pct!, 0) / scored.length) : null;

  return { factors, overall };
}

/** Admins: everyone side by side, best overall score first; click a row to open that person below. */
function TeamRankingCard({ reps, from, to, onPick }: { reps: Rep[]; from: string; to: string; onPick: (id: string) => void }) {
  // One request for everyone (the server works it out), so the selected person's own cards aren't held up.
  const q = useQuery({
    queryKey: ["perf-ranking", from, to],
    queryFn: () => api<{ items: { repId: string; summary: Summary; delays: Delays; email: EmailStats }[] }>(`/api/performance/ranking${qs({ from, to })}`),
  });
  const loading = q.isPending;
  const byRep = new Map((q.data?.items ?? []).map((x) => [x.repId, x]));
  const rows = reps
    .map((r) => { const x = byRep.get(r.id); return { rep: r, ...scoreOf(x?.summary, x?.delays, x?.email) }; })
    .sort((a, b) => (b.overall ?? -1) - (a.overall ?? -1));
  const labels = ["Calls answered", "Lead response", "Follow-ups on time", "Emails replied", "Reply time"];
  const scored = rows.filter((r) => r.overall != null).length;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Team ranking</CardTitle>
        <CardDescription>Best to worst by overall score in these dates. Click a person to see their details below.</CardDescription>
      </CardHeader>
      <CardContent>
        {loading && <Spinner label="Working out everyone's scores" />}
        {q.isError && <ErrorBox error={q.error} onRetry={() => void q.refetch()} />}
        {q.data && (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted-foreground">
                  <th className="w-8 py-2 font-normal">#</th>
                  <th className="py-2 font-normal">Person</th>
                  <th className="w-40 py-2 font-normal">Overall</th>
                  {labels.map((l) => <th key={l} className="hidden w-24 py-2 font-normal lg:table-cell">{l}</th>)}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, n) => {
                  const tag = r.overall == null ? null : n < 3 && scored > 3 ? "Top" : n >= scored - 3 && scored > 3 ? "Needs help" : null;
                  return (
                    <tr key={r.rep.id} className="cursor-pointer border-t hover:bg-muted/50" onClick={() => onPick(r.rep.id)}>
                      <td className="py-2 tabular-nums text-muted-foreground">{r.overall == null ? "–" : n + 1}</td>
                      <td className="py-2 pr-3">
                        <span className="font-medium">{repName(r.rep)}</span>
                        {tag && <span className="ml-2 rounded-full px-2 py-0.5 text-xs" style={{ background: `color-mix(in oklab, ${tag === "Top" ? tone(100) : tone(0)} 15%, transparent)`, color: tag === "Top" ? tone(100) : tone(0) }}>{tag}</span>}
                      </td>
                      <td className="py-2"><Bar pct={r.overall} wide /></td>
                      {labels.map((l) => <td key={l} className="hidden py-2 lg:table-cell"><Bar pct={r.factors.find((f) => f.label === l)?.pct ?? null} /></td>)}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** A short coloured bar with its % (— when there's no data). */
function Bar({ pct, wide }: { pct: number | null; wide?: boolean }) {
  if (pct == null) return <span className="text-muted-foreground">—</span>;
  return (
    <div className="flex items-center gap-2">
      <div className={`h-2 overflow-hidden rounded-full bg-foreground/10 ${wide ? "w-24" : "w-12"}`}>
        <div className="h-full rounded-full" style={{ width: `${pct}%`, background: tone(pct) }} />
      </div>
      <span className={`tabular-nums ${wide ? "font-semibold" : "text-xs"}`}>{pct}%</span>
    </div>
  );
}

function ScorecardCard({ repId, from, to }: { repId: string; from: string; to: string }) {
  const sum = useQuery({ queryKey: ["perf-summary", repId, from, to], queryFn: () => api<Summary>(`/api/performance/${repId}/summary${qs({ from, to })}`) });
  const del = useQuery({ queryKey: ["perf-delays", repId, from, to], queryFn: () => api<Delays>(`/api/performance/${repId}/delays${qs({ from, to })}`) });
  const mail = useQuery({ queryKey: ["perf-email", repId, from, to], queryFn: () => api<EmailStats>(`/api/performance/${repId}/email${qs({ from, to })}`) });
  if (sum.isPending || del.isPending || mail.isPending) return <Card><CardContent className="pt-6"><Spinner label="Loading" /></CardContent></Card>;

  const { factors, overall } = scoreOf(sum.data, del.data, mail.data);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Scorecard</CardTitle>
        <CardDescription>How they are doing on each factor in these dates. Green 80%+, amber 50–79%, red below 50%.</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="flex flex-wrap items-center gap-8">
          <div className="mx-auto flex flex-col items-center gap-1 sm:mx-0">
            <Ring pct={overall} size={128} />
            <div className="text-sm font-medium">Overall</div>
          </div>
          <div className="grid min-w-0 grow basis-full grid-cols-2 gap-6 sm:basis-0 sm:grid-cols-3 lg:grid-cols-5">
            {factors.map((f) => (
              <div key={f.label} className="flex flex-col items-center gap-1 text-center">
                <Ring pct={f.pct} />
                <div className="text-sm font-medium">{f.label}</div>
                <div className="text-xs text-muted-foreground">{f.detail}</div>
              </div>
            ))}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

/** A tile: icon + value, with a daily sparkline (trend) or a meter (share, coloured by how good it is). */
function Stat({ label, value, icon: Icon, spark, meter, bad }: {
  label: string; value: string | number; icon?: LucideIcon; spark?: number[];
  /** 0–100; with bad, a high share is red instead of green. */
  meter?: number | null; bad?: boolean;
}) {
  const max = spark ? Math.max(1, ...spark) : 1;
  const color = meter == null ? undefined : tone(bad ? 100 - meter : meter);
  return (
    <div className="flex flex-col gap-2 rounded-lg bg-muted p-3">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {Icon && <Icon className="size-3.5" aria-hidden />}
        {label}
      </div>
      <div className="text-xl font-semibold tabular-nums" style={color ? { color } : undefined}>{value}</div>
      {spark && spark.length > 1 && (
        <div className="flex h-8 items-end gap-px" aria-hidden>
          {spark.map((v, k) => (
            <div key={k} className="flex-1 rounded-sm bg-primary/70" style={{ height: `${Math.max(v ? 8 : 2, (v / max) * 100)}%`, opacity: v ? 1 : 0.3 }} />
          ))}
        </div>
      )}
      {meter != null && (
        <div className="h-2 overflow-hidden rounded-full bg-foreground/10" role="meter" aria-valuenow={meter} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full rounded-full" style={{ width: `${Math.min(100, Math.max(0, meter))}%`, background: color }} />
        </div>
      )}
    </div>
  );
}

function SummaryCard({ repId, from, to }: { repId: string; from: string; to: string }) {
  const q = useQuery({ queryKey: ["perf-summary", repId, from, to], queryFn: () => api<Summary>(`/api/performance/${repId}/summary${qs({ from, to })}`) });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Calls per day</CardTitle>
        <CardDescription>Every call from the phone and laptop, by India day, with the outcomes picked after them.</CardDescription>
      </CardHeader>
      <CardContent>
        {q.isPending ? (
          <Spinner />
        ) : q.isError ? (
          <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <>
            <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
              <Stat label="Calls" icon={Phone} value={q.data.totals.calls} spark={q.data.days.map((d) => d.calls)} />
              <Stat label="Answered" icon={PhoneIncoming} value={q.data.totals.connected} spark={q.data.days.map((d) => d.connected)} />
              <Stat label="Answer rate" icon={Percent} value={q.data.totals.connectRate == null ? "—" : `${Math.round(q.data.totals.connectRate * 100)}%`} meter={q.data.totals.connectRate == null ? null : Math.round(q.data.totals.connectRate * 100)} />
              <Stat label="Talk time" icon={Clock} value={formatDuration(q.data.totals.talkTimeS)} />
              <Stat label="WhatsApps" icon={MessageCircle} value={q.data.totals.messages} />
              <Stat label="Follow-ups done" icon={CalendarCheck} value={q.data.totals.followUpsDone} />
            </div>
            {/* No calls: skip the empty axes and the blank outcomes box. */}
            {q.data.totals.calls > 0 && <div className="mb-4 grid gap-6 lg:grid-cols-2">
              <StackedBars
                label="Calls per day, answered and not answered"
                xKey="day"
                formatX={(d) => dayLabel(d).replace(/^\w+, /, "")}
                data={q.data.days.map((d) => ({ day: d.day, answered: d.connected, missed: d.calls - d.connected }))}
                series={[
                  { key: "answered", name: "Answered" },
                  { key: "missed", name: "Not answered" },
                ]}
              />
              <div>
                <h3 className="mb-1 text-sm font-medium">Outcomes picked</h3>
                {Object.keys(q.data.totals.outcomes).length ? (
                  <RankedBars label="Outcomes" data={Object.entries(q.data.totals.outcomes).map(([name, value]) => ({ name, value }))} />
                ) : (
                  <p className="text-sm text-muted-foreground">No outcomes picked in these dates.</p>
                )}
              </div>
            </div>}
            <div className="max-h-96 overflow-auto rounded-md border [&_[data-slot=table-container]]:overflow-visible">
<Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Day</TableHead>
                  <TableHead className="text-right">Calls</TableHead>
                  <TableHead className="text-right">Answered</TableHead>
                  <TableHead>Outcomes</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {[...q.data.days].reverse().map((d) => (
                  <TableRow key={d.day} className={d.calls === 0 ? "text-muted-foreground" : ""}>
                    <TableCell>{dayLabel(d.day)}</TableCell>
                    <TableCell className="text-right tabular-nums">{d.calls}</TableCell>
                    <TableCell className="text-right tabular-nums">{d.connected}</TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1">
                        {Object.entries(d.outcomes).map(([k, n]) => (
                          <Pill key={k}>
                            {k} {n}
                          </Pill>
                        ))}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
</div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** One bar split into on time / late / not called yet, with counts. */
function LeadResponseChart({ leads, limit }: { leads: Delays["newLeads"]; limit: number }) {
  const parts = [
    { name: `Called within ${limit} m`, value: leads.filter((l) => l.responseMin != null && !l.late).length, color: tone(100) },
    { name: "Called late", value: leads.filter((l) => l.responseMin != null && l.late).length, color: tone(0) },
    { name: "Not called yet", value: leads.filter((l) => l.responseMin == null).length, color: "color-mix(in oklab, currentColor 25%, transparent)" },
  ];
  const total = Math.max(1, leads.length);
  return (
    <figure className="m-0 mb-4" aria-label="New leads: called on time, late, or not yet">
      <div className="flex h-3 overflow-hidden rounded-full">
        {parts.map((p) => p.value > 0 && <div key={p.name} style={{ width: `${(p.value / total) * 100}%`, background: p.color }} />)}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
        {parts.map((p) => (
          <span key={p.name} className="flex items-center gap-1.5">
            <i className="size-2.5 rounded-full" style={{ background: p.color }} />
            {p.name} <b className="font-semibold tabular-nums text-foreground">{p.value}</b>
          </span>
        ))}
      </div>
    </figure>
  );
}

/** How fast mails were answered, in bands; the late bands are red. */
function ReplySpeedChart({ mails, lateHours }: { mails: Mail[]; lateHours: number }) {
  const late = lateHours * 60;
  const bands = [
    { name: "Under 1 h", test: (m: number) => m < 60 },
    { name: `1 h – ${lateHours} h`, test: (m: number) => m >= 60 && m < late },
    { name: `${lateHours} h – 1 day`, test: (m: number) => m >= late && m < 1440 },
    { name: "Over 1 day", test: (m: number) => m >= 1440 },
  ];
  const replied = mails.map((m) => m.replyMin).filter((m): m is number => m != null);
  const rows = [
    ...bands.map((b, k) => ({ name: b.name, value: replied.filter(b.test).length, color: k < (late > 60 ? 2 : 1) ? tone(100) : tone(0) })),
    { name: "Not replied", value: mails.filter((m) => m.action === "WAITING").length, color: "color-mix(in oklab, currentColor 25%, transparent)" },
  ];
  const max = Math.max(1, ...rows.map((r) => r.value));
  if (!rows.some((r) => r.value)) return null;
  return (
    <figure className="m-0" aria-label="How fast mails were replied to">
      <h3 className="mb-2 text-sm font-medium">How fast they replied</h3>
      <div className="space-y-2">
        {rows.map((r) => (
          <div key={r.name} className="flex items-center gap-2 text-xs">
            <div className="w-28 shrink-0 text-muted-foreground">{r.name}</div>
            <div className="h-4 flex-1"><div className="h-full rounded-sm" style={{ width: `${(r.value / max) * 100}%`, background: r.color, minWidth: r.value ? 4 : 0 }} /></div>
            <div className="w-8 shrink-0 text-right tabular-nums">{r.value}</div>
          </div>
        ))}
      </div>
    </figure>
  );
}

function DelaysCard({ repId, from, to }: { repId: string; from: string; to: string }) {
  const q = useQuery({ queryKey: ["perf-delays", repId, from, to], queryFn: () => api<Delays>(`/api/performance/${repId}/delays${qs({ from, to })}`) });
  if (q.isPending) return <Spinner label="Loading delays" />;
  if (q.isError) return <ErrorBox error={q.error} onRetry={() => void q.refetch()} />;
  const lateLeads = q.data.newLeads.filter((l) => l.late);
  const touched = q.data.newLeads.filter((l) => l.responseMin != null);
  const avg = touched.length ? Math.round(touched.reduce((s, l) => s + l.responseMin!, 0) / touched.length) : null;
  return (
    <>
    <Card className={q.data.followUps.length ? "border-warning" : ""}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          {q.data.followUps.length > 0 && <AlertTriangle className="size-5 text-warning-text" aria-hidden />}
          Late follow-ups ({q.data.followUps.length})
        </CardTitle>
        <CardDescription>Follow-ups and calls that are past their time right now (not affected by the dates).</CardDescription>
      </CardHeader>
      <CardContent>
        <section>
          {q.data.followUps.length === 0 ? (
            <Hint>None. Every follow-up is on time.</Hint>
          ) : (
            <div className="max-h-96 overflow-auto rounded-md border [&_[data-slot=table-container]]:overflow-visible">
<Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Who</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Was due</TableHead>
                  <TableHead className="text-right">Late by</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {q.data.followUps.map((f, i) => (
                  <TableRow key={`${f.phone}-${i}`}>
                    <TableCell>{f.contactId ? <Link className="underline" to={`/contacts/${f.contactId}`}>{f.name || f.phone}</Link> : f.name || f.phone}</TableCell>
                    <TableCell>{KIND_LABEL[f.kind] ?? f.kind}</TableCell>
                    <TableCell>{formatWhen(f.dueAt)}</TableCell>
                    <TableCell className="text-right">
                      <Pill tone="danger">{minutesText(f.lateMin)}</Pill>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
</div>
          )}
        </section>
      </CardContent>
    </Card>
    <Card className={lateLeads.length ? "border-warning" : ""}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          {lateLeads.length > 0 && <AlertTriangle className="size-5 text-warning-text" aria-hidden />}
          New leads ({q.data.newLeads.length})
        </CardTitle>
        <CardDescription>
          Leads given in these dates and how fast they were called or messaged (limit {minutesText(q.data.leadUntouchedMin)})
          {avg != null && <> · first call on average after {minutesText(avg)}</>}.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <section>
          {q.data.newLeads.length > 0 && <LeadResponseChart leads={q.data.newLeads} limit={q.data.leadUntouchedMin} />}
          {q.data.newLeads.length > 0 && (
            <div className="mb-4">
              <h3 className="mb-1 text-sm font-medium">Where they came from</h3>
              <RankedBars
                label="New leads by source"
                data={[...q.data.newLeads.reduce((m, l) => m.set(l.source || "Unknown", (m.get(l.source || "Unknown") ?? 0) + 1), new Map<string, number>())].map(([name, value]) => ({ name, value }))}
              />
            </div>
          )}
          {q.data.newLeads.length === 0 ? (
            <Hint>No new leads given to this rep in these dates.</Hint>
          ) : (
            <div className="max-h-96 overflow-auto rounded-md border [&_[data-slot=table-container]]:overflow-visible">
<Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Lead</TableHead>
                  <TableHead>Source</TableHead>
                  <TableHead>Came in</TableHead>
                  <TableHead className="text-right">First call / message</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {q.data.newLeads.map((l) => (
                  <TableRow key={l.id}>
                    <TableCell className={l.late ? "font-medium" : ""}>{l.name || l.phone || "—"}</TableCell>
                    <TableCell>{l.source ?? "—"}</TableCell>
                    <TableCell>{formatWhen(l.at)}</TableCell>
                    <TableCell className="text-right">
                      {l.untouched ? (
                        <Pill tone={l.late ? "danger" : "neutral"}>{l.late ? "Not touched yet" : "Waiting"}</Pill>
                      ) : (
                        <Pill tone={l.late ? "warning" : "success"}>after {minutesText(l.responseMin!)}</Pill>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
</div>
          )}
        </section>
      </CardContent>
    </Card>
    </>
  );
}

function EmailCard({ repId, from, to }: { repId: string; from: string; to: string }) {
  const q = useQuery({ queryKey: ["perf-email", repId, from, to], queryFn: () => api<EmailStats>(`/api/performance/${repId}/email${qs({ from, to })}`) });
  const [onlyLate, setOnlyLate] = useState(false);
  if (q.isPending) return <Spinner label="Loading email" />;
  if (q.isError) return <ErrorBox error={q.error} onRetry={() => void q.refetch()} />;
  const d = q.data;
  if (!d.connection.connected) {
    return (
      <Card>
        {/* Header only, no content below it: give it the bottom padding a CardContent would. */}
        <CardHeader className="pb-6">
          <CardTitle>Email</CardTitle>
          <CardDescription>
            {d.connection.needsReconnect
              ? "Google stopped accepting this rep's Gmail sign-in. They see a Connect Gmail button when they open UIC Dialer."
              : "This rep hasn't connected their Gmail yet. They can do it under Connections in the UIC Dialer menu (admins: Settings > Connections)."}
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }
  const shown = onlyLate ? d.mails.filter((m) => m.late) : d.mails;
  return (
    <Card className={d.totals.late ? "border-warning" : ""}>
      <CardHeader>
        <CardTitle>Email</CardTitle>
        <CardDescription>
          {d.connection.email} · updated {d.connection.lastSyncAt ? formatWhen(d.connection.lastSyncAt) : "not yet"}. Late = no reply within {d.replyLateHours} h. Newsletters and notifications are left out.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <Stat label="Mails received" icon={Inbox} value={d.totals.received} spark={d.days.map((x) => x.received)} />
          <Stat label="Replied" icon={Reply} value={d.totals.replied} meter={pctOf(d.totals.replied, d.totals.received)} />
          <Stat label="Usual reply time" icon={Clock} value={d.totals.medianReplyMin == null ? "—" : minutesText(d.totals.medianReplyMin)}
            meter={d.totals.medianReplyMin == null ? null : Math.min(100, Math.round((d.totals.medianReplyMin / (d.replyLateHours * 60)) * 100))} bad />
          <Stat label="Late" icon={TimerOff} value={d.totals.late} meter={pctOf(d.totals.late, d.totals.received)} bad />
          <Stat label="Mails sent" icon={Send} value={d.totals.sent} spark={d.days.map((x) => x.sent)} />
          <Stat label="People emailed" icon={AtSign} value={d.totals.peopleEmailed} />
        </div>
        <div className="grid gap-6 lg:grid-cols-2">
          {d.days.some((x) => x.received || x.sent) && (
            <div>
              <h3 className="mb-1 text-sm font-medium">Mail per day</h3>
              <StackedBars
                label="Mails received and sent per day"
                xKey="day"
                formatX={(x) => dayLabel(x).replace(/^\w+, /, "")}
                data={d.days.map((x) => ({ day: x.day, received: x.received, sent: x.sent }))}
                series={[
                  { key: "received", name: "Received" },
                  { key: "sent", name: "Sent" },
                ]}
              />
            </div>
          )}
          <ReplySpeedChart mails={d.mails} lateHours={d.replyLateHours} />
        </div>
        <div>
          <h3 className="mb-1 text-sm font-medium">What they did with each mail</h3>
          <RankedBars
            label="Mails"
            data={(Object.keys(ACTION_LABEL) as Mail["action"][]).map((a) => ({ name: ACTION_LABEL[a], value: d.mails.filter((m) => m.action === a).length }))}
          />
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant={onlyLate ? "default" : "outline"} onClick={() => setOnlyLate(!onlyLate)}>
            {onlyLate ? "Showing late only" : `Show late only (${d.totals.late})`}
          </Button>
        </div>
        {shown.length === 0 ? (
          <Hint>{onlyLate ? "Nothing late." : "No mail in these dates."}</Hint>
        ) : (
          <div className="max-h-96 overflow-auto rounded-md border [&_[data-slot=table-container]]:overflow-visible">
<Table>
            <TableHeader>
              <TableRow>
                <TableHead>From</TableHead>
                <TableHead>Subject</TableHead>
                <TableHead>Received</TableHead>
                <TableHead className="text-right">What they did</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((m) => (
                <TableRow key={m.id}>
                  <TableCell className={m.late ? "font-medium" : ""}>
                    {m.fromName || m.from}
                    {m.fromName && <div className="text-xs text-muted-foreground">{m.from}</div>}
                  </TableCell>
                  <TableCell className="max-w-72 truncate">{m.subject ?? "(no subject)"}</TableCell>
                  <TableCell>{formatWhen(m.at)}</TableCell>
                  <TableCell className="text-right">
                    <Pill tone={m.late ? "danger" : m.action === "REPLIED" || m.action === "FORWARDED" ? "success" : "neutral"}>
                      {ACTION_LABEL[m.action]}
                      {m.replyMin != null && ` after ${minutesText(m.replyMin)}`}
                      {m.action === "WAITING" && m.waitingMin != null && ` · ${minutesText(m.waitingMin)}`}
                    </Pill>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
</div>
        )}
      </CardContent>
    </Card>
  );
}

function CallsCard({ repId, from, to }: { repId: string; from: string; to: string }) {
  const q = useInfiniteQuery({
    queryKey: ["perf-calls", repId, from, to],
    queryFn: ({ pageParam }) => api<{ items: CallRow[]; nextBefore: string | null }>(`/api/performance/${repId}/calls${qs({ from, to, before: pageParam })}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
  });
  const rows = q.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle>What was discussed</CardTitle>
        <CardDescription>Each call with the outcome and note the rep saved, and the AI summary when the call was recorded.</CardDescription>
      </CardHeader>
      <CardContent>
        {q.isPending ? (
          <Spinner />
        ) : q.isError ? (
          <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
        ) : rows.length === 0 ? (
          <Hint>No calls in these dates.</Hint>
        ) : (
          <ul className="-mx-1 max-h-[32rem] divide-y overflow-y-auto px-1">
            {rows.map((c) => (
              <li key={`${c.kind}-${c.id}`} className="py-3">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">{c.name || c.phone || "Unknown"}</span>
                  <span className="text-muted-foreground">{formatWhen(c.at)}</span>
                  <span className="text-muted-foreground">{c.answered ? formatDuration(c.durationS) : "Not answered"}</span>
                  {c.outcome && <Pill>{c.outcome}</Pill>}
                  {c.sentiment && <Pill tone={c.sentiment === "positive" ? "success" : c.sentiment === "negative" ? "danger" : "neutral"}>Customer {c.sentiment}</Pill>}
                  {c.kind === "call" && (
                    <Link className="ml-auto text-xs underline" to={`/calls/${c.id}`}>
                      Open call
                    </Link>
                  )}
                </div>
                {c.note && <p className="mt-1 text-sm wrap-anywhere">Note: {c.note}</p>}
                {c.summary && <p className="mt-1 text-sm text-muted-foreground">{c.summary}</p>}
              </li>
            ))}
          </ul>
        )}
        {q.hasNextPage && (
          <Button variant="outline" className="mt-3 w-full" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
            {q.isFetchingNextPage ? "Loading…" : "Load more"}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

function SettingsCard() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["perf-settings"], queryFn: () => api<PerfSettings>("/api/performance/settings") });
  const [lead, setLead] = useState("");
  const [reply, setReply] = useState("");
  useEffect(() => {
    if (q.data) {
      setLead(String(q.data.leadUntouchedMin));
      setReply(String(q.data.replyLateHours));
    }
  }, [q.data]);
  const n = Number(lead);
  const h = Number(reply);
  const ok = /^\d+$/.test(lead) && n >= 5 && n <= 1440;
  const okReply = /^\d+$/.test(reply) && h >= 1 && h <= 168;
  const save = useMutation({
    mutationFn: () => api<PerfSettings>("/api/performance/settings", { method: "PUT", body: { leadUntouchedMin: n, replyLateHours: h } }),
    onSuccess: (r) => {
      qc.setQueryData(["perf-settings"], r);
      void qc.invalidateQueries({ queryKey: ["perf-delays"] });
      void qc.invalidateQueries({ queryKey: ["perf-email"] });
      toast.success("Saved.");
    },
  });
  if (!q.data) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Gauge className="size-5" aria-hidden /> When is it late?
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-wrap items-end gap-3">
        <div>
          <Label htmlFor="pf-lead">New lead not touched within (minutes)</Label>
          <Input id="pf-lead" inputMode="numeric" className="w-32" value={lead} aria-invalid={!ok} onChange={(e) => setLead(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="pf-reply">Email not replied within (hours)</Label>
          <Input id="pf-reply" inputMode="numeric" className="w-32" value={reply} aria-invalid={!okReply} onChange={(e) => setReply(e.target.value)} />
        </div>
        <Button disabled={!ok || !okReply || (n === q.data.leadUntouchedMin && h === q.data.replyLateHours) || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? "Saving…" : "Save"}
        </Button>
        <Hint className="w-full">Leads: 5 to 1440 minutes. Email: 1 to 168 hours.</Hint>
        <FormError error={save.error} />
      </CardContent>
    </Card>
  );
}
