import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { Copy, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ApiError, getContactBrief, refreshContactBrief, type BriefOpenItem, type BriefResponse } from "../api";
import { formatWhen } from "../format";

/** Polls every 5 s while a plan is being built, for at most 2 minutes. */
const POLL_MS = 5000;
const POLL_MAX_MS = 120_000;

const KIND: Record<BriefOpenItem["kind"], { label: string; variant: "red" | "blue" | "amber" }> = {
  objection: { label: "Objection", variant: "red" },
  promise: { label: "We promised", variant: "blue" },
  question: { label: "Open question", variant: "amber" },
};

function H({ children }: { children: string }) {
  return <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{children}</h3>;
}

/**
 * "Next call plan" for a contact: goal, opener, talking points, open items, things to avoid, recap, and the last
 * call's coaching. Hidden when plans are off. `compact` (the call bar) shows only goal, opener and the top 3 points.
 */
export function NextCallBrief({ contactId, compact = false }: { contactId: string; compact?: boolean }) {
  const qc = useQueryClient();
  const [pollSince, setPollSince] = useState<number | null>(null);
  const q = useQuery({
    queryKey: ["contact-brief", contactId],
    queryFn: () => getContactBrief(contactId),
    staleTime: 60_000,
    refetchInterval: (query) => {
      const d = query.state.data as BriefResponse | undefined;
      return d?.pending && pollSince !== null && Date.now() - pollSince < POLL_MAX_MS ? POLL_MS : false;
    },
  });
  // Opening the contact can start a new plan by itself: poll whenever one is on its way, each time anew.
  useEffect(() => {
    if (q.data?.pending) setPollSince(Date.now());
  }, [q.data?.pending]);
  const refresh = useMutation({
    mutationFn: () => refreshContactBrief(contactId),
    onSuccess: (r) => {
      if (r.pending) setPollSince(Date.now());
      else toast("The plan was updated in the last 5 minutes.");
      void qc.invalidateQueries({ queryKey: ["contact-brief", contactId] });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "Couldn't refresh the plan."),
  });

  if (!q.data?.enabled) return null;
  const { brief, pending, lastCoaching } = q.data;
  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text).then(
      () => toast.success("Opener copied"),
      () => toast.error("Couldn't copy"),
    );
  };

  const header = (
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="mr-auto font-semibold">Next call plan</h2>
      {brief?.stale && <Badge variant="amber">May be outdated</Badge>}
      {pending && <Badge variant="blue">Updating…</Badge>}
      {!compact && (
        <Button variant="ghost" size="sm" disabled={pending || refresh.isPending} onClick={() => refresh.mutate()} aria-label="Refresh the plan">
          <RefreshCw className={pending || refresh.isPending ? "animate-spin" : undefined} /> Refresh
        </Button>
      )}
    </div>
  );

  if (!brief) {
    return (
      <Card className="p-4">
        {header}
        <p className="mt-2 text-sm text-muted-foreground">
          {pending ? "Writing the plan. It appears here in about half a minute." : "No plan yet: it appears after the first summarized call."}
        </p>
      </Card>
    );
  }

  const points = compact ? brief.talkingPoints.slice(0, 3) : brief.talkingPoints;
  return (
    <Card role="region" aria-label="Next call plan" className={compact ? "p-3" : "p-4"}>
      {header}
      <p className="text-xs text-muted-foreground">
        Updated {formatWhen(brief.updatedAt)} · from {brief.callsUsed} call{brief.callsUsed === 1 ? "" : "s"}
      </p>
      <div className="mt-3 space-y-3 text-sm">
        {brief.goal && (
          <div>
            <H>Goal</H>
            <p className="mt-1 font-medium">{brief.goal}</p>
          </div>
        )}
        {brief.opener && (
          <div>
            <H>Opener</H>
            <div className="mt-1 flex items-start gap-2">
              <p className="flex-1 italic">“{brief.opener}”</p>
              <Button variant="ghost" size="icon" className="size-7 shrink-0" aria-label="Copy the opener" onClick={() => copy(brief.opener)}>
                <Copy />
              </Button>
            </div>
          </div>
        )}
        {points.length > 0 && (
          <div>
            <H>Talking points</H>
            <ol className="mt-1 list-decimal space-y-1 pl-5">
              {points.map((t, i) => (
                <li key={i}>{t}</li>
              ))}
            </ol>
          </div>
        )}
        {!compact && brief.openItems.length > 0 && (
          <div>
            <H>Open items</H>
            <ul className="mt-1 flex flex-wrap gap-1.5">
              {brief.openItems.map((o, i) => (
                <li key={i}>
                  <Badge variant={KIND[o.kind]?.variant ?? "gray"} className="h-auto whitespace-normal text-left">
                    <span className="font-semibold">{KIND[o.kind]?.label ?? o.kind}:</span> {o.text}
                  </Badge>
                </li>
              ))}
            </ul>
          </div>
        )}
        {!compact && brief.avoid.length > 0 && (
          <div>
            <H>Avoid</H>
            <ul className="mt-1 list-disc space-y-1 pl-5">
              {brief.avoid.map((t, i) => (
                <li key={i}>{t}</li>
              ))}
            </ul>
          </div>
        )}
        {!compact && brief.recap && (
          <details>
            <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-muted-foreground">Recap</summary>
            <p className="mt-1">{brief.recap}</p>
          </details>
        )}
        {!compact && lastCoaching && (
          <div className="rounded-md border p-3">
            <div className="flex items-center gap-2">
              <H>Last call coaching</H>
              <span className="ml-auto tabular-nums font-semibold">{lastCoaching.overall}/100</span>
            </div>
            {lastCoaching.improvements.length > 0 && (
              <>
                <p className="mt-2 text-xs font-medium">Do better next time</p>
                <ul className="mt-1 list-disc space-y-1 pl-5">
                  {lastCoaching.improvements.map((t, i) => (
                    <li key={i}>{t}</li>
                  ))}
                </ul>
              </>
            )}
            {lastCoaching.strengths.length > 0 && (
              <>
                <p className="mt-2 text-xs font-medium">What went well</p>
                <ul className="mt-1 list-disc space-y-1 pl-5">
                  {lastCoaching.strengths.map((t, i) => (
                    <li key={i}>{t}</li>
                  ))}
                </ul>
              </>
            )}
            <Link to={`/calls/${lastCoaching.callId}`} className="mt-2 inline-block text-xs underline">
              Open that call ({formatWhen(lastCoaching.startedAt)})
            </Link>
          </div>
        )}
      </div>
    </Card>
  );
}
