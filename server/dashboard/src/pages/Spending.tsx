import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ErrorBox, PageHeader, Spinner } from "../ui";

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
 * here pauses or limits anything. Sales OS reads the same numbers for its combined view; fixed monthly bills are
 * entered there.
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
        subtitle="What UIC's calls cost in a month (UTC). Claude amounts come from list prices. Fixed monthly bills (plans, server, seats) are entered in Sales OS."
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
                    {l.usd != null ? `${usd(l.usd)}${l.estimated ? " (est.)" : ""}` : l.kind === "plan" ? "Monthly plan" : "–"}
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
    </>
  );
}
