import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { AlertTriangle, Gauge } from "lucide-react";
import { toast } from "sonner";
import { api, qs } from "../api";
import { formatDuration, formatWhen, istDay } from "../format";
import { Empty, ErrorBox, FormError, Hint, PageHeader, Pill, Spinner } from "../ui";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DateInput } from "@/components/ui/date-input";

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

/** Performance: only for users an admin gave reps to watch (Users > Edit). Calls, outcomes, discussions and delays per rep. */
export function PerformancePage() {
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
  if (!reps.data.items.length) return <Empty title="No reps">An admin hasn't given you anyone to watch yet.</Empty>;

  return (
    <div className="space-y-6">
      <PageHeader title="Performance" subtitle="Calls, what was discussed, and anything running late." />
      <div className="flex flex-wrap items-end gap-4">
        <Tabs value={repId} onValueChange={setRepId}>
          <TabsList>
            {reps.data.items.map((r) => (
              <TabsTrigger key={r.id} value={r.id}>
                {repName(r)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div>
          <Label htmlFor="pf-from">From</Label>
          <DateInput id="pf-from" value={from} max={to} onChange={(e) => setFrom(e.target.value || from)} />
        </div>
        <div>
          <Label htmlFor="pf-to">To</Label>
          <DateInput id="pf-to" value={to} min={from} max={today} onChange={(e) => setTo(e.target.value || to)} />
        </div>
      </div>
      {repId && (
        <>
          <DelaysCard repId={repId} from={from} to={to} />
          <SummaryCard repId={repId} from={from} to={to} />
          <CallsCard repId={repId} from={from} to={to} />
          <SettingsCard />
        </>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded-lg bg-muted p-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-xl font-semibold tabular-nums">{value}</div>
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
              <Stat label="Calls" value={q.data.totals.calls} />
              <Stat label="Answered" value={q.data.totals.connected} />
              <Stat label="Answer rate" value={q.data.totals.connectRate == null ? "—" : `${Math.round(q.data.totals.connectRate * 100)}%`} />
              <Stat label="Talk time" value={formatDuration(q.data.totals.talkTimeS)} />
              <Stat label="WhatsApps" value={q.data.totals.messages} />
              <Stat label="Follow-ups done" value={q.data.totals.followUpsDone} />
            </div>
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
          </>
        )}
      </CardContent>
    </Card>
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
    <Card className={q.data.followUps.length || lateLeads.length ? "border-warning" : ""}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          {(q.data.followUps.length > 0 || lateLeads.length > 0) && <AlertTriangle className="size-5 text-warning-text" aria-hidden />}
          Delays
        </CardTitle>
        <CardDescription>
          Follow-ups past their time right now, and new leads not called or messaged within {minutesText(q.data.leadUntouchedMin)}.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <section>
          <h3 className="mb-2 text-sm font-medium">Late follow-ups ({q.data.followUps.length})</h3>
          {q.data.followUps.length === 0 ? (
            <Hint>None. Every follow-up is on time.</Hint>
          ) : (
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
          )}
        </section>
        <section>
          <h3 className="mb-2 text-sm font-medium">
            New leads in these dates ({q.data.newLeads.length}){avg != null && <span className="font-normal text-muted-foreground"> · first call on average after {minutesText(avg)}</span>}
          </h3>
          {q.data.newLeads.length === 0 ? (
            <Hint>No new leads given to this rep in these dates.</Hint>
          ) : (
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
          )}
        </section>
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
          <ul className="divide-y">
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
                {c.note && <p className="mt-1 text-sm">Note: {c.note}</p>}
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
  useEffect(() => {
    if (q.data) setLead(String(q.data.leadUntouchedMin));
  }, [q.data]);
  const n = Number(lead);
  const ok = /^\d+$/.test(lead) && n >= 5 && n <= 1440;
  const save = useMutation({
    mutationFn: () => api<PerfSettings>("/api/performance/settings", { method: "PUT", body: { ...q.data!, leadUntouchedMin: n } }),
    onSuccess: (r) => {
      qc.setQueryData(["perf-settings"], r);
      void qc.invalidateQueries({ queryKey: ["perf-delays"] });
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
        <Button disabled={!ok || n === q.data.leadUntouchedMin || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? "Saving…" : "Save"}
        </Button>
        <Hint className="w-full">5 to 1440 minutes.</Hint>
        <FormError error={save.error} />
      </CardContent>
    </Card>
  );
}
