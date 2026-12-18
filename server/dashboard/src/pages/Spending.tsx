import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ErrorBox, PageHeader, Spinner } from "../ui";
import { RankedBars, SERIES } from "../components/Charts";

interface SpendLine {
  vendor: string;
  feature: string;
  kind: "usage" | "plan";
  units: number | null;
  unit: string | null;
  usd: number | null;
  estimated: boolean;
}
interface SpendView {
  month: string;
  updatedAt: string;
  lines: SpendLine[];
  totalUsd: number;
  firefliesBudgetMinutes: number;
  /** New calls vs older (backlog / import) calls: Claude cost, calls it was spent on, Fireflies minutes. */
  byCallType?: Record<"new" | "old", { usd: number; calls: number; minutes: number }>;
  /** Claude cost by the rep whose calls it was spent on (biggest first). */
  byRep?: { userId: string; name: string; usd: number; calls: number }[];
  /** Claude cost paid for jobs that ended without a result. */
  wasted?: { usd: number; jobs: number };
}

const VENDOR: Record<string, string> = { anthropic: "Anthropic (Claude)", fireflies: "Fireflies" };
const FEATURE: Record<string, string> = {
  translation: "English translation",
  summary: "Call summaries",
  score: "Coaching scores",
  next_call_plan: "Next call plans",
  transcription: "Transcription",
};

/** UTC month (yyyy-mm), the way the server counts spend. */
const thisMonth = () => new Date().toISOString().slice(0, 7);
/** Every cent shows; an amount under a cent shows to a hundredth of a cent, so even the first tiny spend is visible. */
const usd = (n: number) =>
  `$${n.toLocaleString("en-US", n > 0 && n < 0.01 ? { minimumFractionDigits: 4, maximumFractionDigits: 4 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Admin: what UIC spent in a month (Claude per feature, Fireflies minutes against the plan). Figures only: nothing
 * here pauses or limits anything. Usage only: no subscription bills. Sales OS reads the same numbers for its
 * combined view.
 */
export function SpendingPage() {
  const [month, setMonth] = useState(thisMonth);
  const valid = /^\d{4}-\d{2}$/.test(month);
  // Live: the page refetches on every "a job finished" push from the server (each paid job records its cost then),
  // and every 10 s as a backstop while the current month is open.
  const q = useQuery({
    queryKey: ["spend", month],
    queryFn: () => api<SpendView>(`/api/spend?month=${month}`),
    enabled: valid,
    refetchInterval: month === thisMonth() ? 10_000 : false,
  });
  const d = q.data;
  return (
    <>
      <PageHeader
        title="Spending"
        subtitle="What UIC's calls cost in a month (UTC). Claude amounts come from list prices; Fireflies shows the minutes used."
        actions={
          <div className="flex items-center gap-2">
            <Label htmlFor="spend-month" className="mb-0">
              Month
            </Label>
            <Input id="spend-month" type="month" className="h-9 w-40" value={month} max={thisMonth()} onChange={(e) => setMonth(e.target.value)} />
          </div>
        }
      />
      {!valid ? null : q.isPending ? (
        <Spinner />
      ) : q.isError ? (
        <ErrorBox error={q.error} />
      ) : !d || d.lines.length === 0 ? (
        <Card className="p-4 text-sm text-muted-foreground">Nothing spent in this month.</Card>
      ) : (
        <Card className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Service</TableHead>
                <TableHead>What for</TableHead>
                <TableHead className="text-right">Used</TableHead>
                <TableHead className="text-right">Cost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {d.lines.map((l) => (
                <TableRow key={`${l.vendor}-${l.feature}`}>
                  <TableCell>{VENDOR[l.vendor] ?? l.vendor}</TableCell>
                  <TableCell>{FEATURE[l.feature] ?? l.feature}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {l.units != null ? `${l.units.toLocaleString()} ${l.unit ?? ""}` : "–"}
                    {l.vendor === "fireflies" && l.kind === "plan" && (
                      <span className="block text-xs text-muted-foreground">of {d.firefliesBudgetMinutes.toLocaleString()} in the plan</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {l.usd != null ? `${usd(l.usd)}${l.estimated ? " (est.)" : ""}` : "–"}
                  </TableCell>
                </TableRow>
              ))}
              <TableRow className="font-semibold">
                <TableCell colSpan={3}>Total (usage)</TableCell>
                <TableCell className="text-right tabular-nums">{usd(d.totalUsd)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
          <p className="px-4 py-2 text-xs text-muted-foreground" aria-live="polite">
            {month === thisMonth() ? "Live" : "Final"} · updated {new Date(d.updatedAt).toLocaleTimeString()}
          </p>
        </Card>
      )}
      {d && d.lines.length > 0 && <SpendCharts d={d} />}
      {d && d.lines.length > 0 && <WhereItWent d={d} />}
    </>
  );
}

/** Cost by feature and by rep as bars (the tables keep the exact figures). */
function SpendCharts({ d }: { d: SpendView }) {
  const money = (v: number) => `$${v.toFixed(2)}`;
  const features = d.lines.filter((l) => l.usd != null).map((l) => ({ name: FEATURE[l.feature] ?? l.feature, value: Math.round(l.usd! * 100) / 100 }));
  const reps = (d.byRep ?? []).map((r) => ({ name: r.name, value: Math.round(r.usd * 100) / 100 }));
  return (
    <div className="mt-4 grid gap-4 lg:grid-cols-2">
      <Card className="p-4">
        <h2 className="mb-2 font-semibold">Cost by feature</h2>
        <RankedBars label="Cost" format={money} data={features} />
      </Card>
      {reps.length > 0 && (
        <Card className="p-4">
          <h2 className="mb-2 font-semibold">Claude cost by rep (top 8)</h2>
          <RankedBars label="Cost" color={SERIES[1]} max={8} format={money} data={reps} />
        </Card>
      )}
    </div>
  );
}

const pct = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : "–");

/** Where the money went: new vs older calls, by rep, and what was paid for no result. */
function WhereItWent({ d }: { d: SpendView }) {
  const t = d.byCallType;
  const reps = d.byRep ?? [];
  const claude = t ? t.new.usd + t.old.usd : 0;
  const minutes = t ? t.new.minutes + t.old.minutes : 0;
  return (
    <div className="mt-4 grid gap-4 lg:grid-cols-2">
      {t && (
        <Card className="p-0">
          <h2 className="px-4 pt-4 font-semibold">New calls vs older calls</h2>
          <p className="px-4 pb-2 text-xs text-muted-foreground">Older calls come from the phones' history and imports. They are transcribed only when someone taps Transcribe (Settings › AI).</p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Calls</TableHead>
                <TableHead className="text-right">Claude</TableHead>
                <TableHead className="text-right">Fireflies minutes</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(["new", "old"] as const).map((k) => (
                <TableRow key={k}>
                  <TableCell>
                    {k === "new" ? "New calls" : "Older calls"}
                    <span className="block text-xs text-muted-foreground">{t[k].calls.toLocaleString()} calls</span>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {usd(t[k].usd)} <span className="text-xs text-muted-foreground">({pct(t[k].usd, claude)})</span>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {t[k].minutes.toLocaleString()} <span className="text-xs text-muted-foreground">({pct(t[k].minutes, minutes)})</span>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {d.wasted && d.wasted.usd > 0 && (
            <p className="px-4 py-2 text-xs text-muted-foreground">
              Paid for no result: {usd(d.wasted.usd)} on {d.wasted.jobs.toLocaleString()} jobs that failed after their tries.
            </p>
          )}
        </Card>
      )}
      {reps.length > 0 && (
        <Card className="p-0">
          <h2 className="px-4 pt-4 font-semibold">By rep</h2>
          <p className="px-4 pb-2 text-xs text-muted-foreground">Claude cost on each rep's calls (translation, summaries, scores, plans).</p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Rep</TableHead>
                <TableHead className="text-right">Calls</TableHead>
                <TableHead className="text-right">Claude</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {reps.map((r) => (
                <TableRow key={r.userId}>
                  <TableCell>{r.name}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.calls.toLocaleString()}</TableCell>
                  <TableCell className="text-right tabular-nums">{usd(r.usd)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}
