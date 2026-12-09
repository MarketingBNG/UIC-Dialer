import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { BellOff, CalendarDays, Check, Phone, User } from "lucide-react";
import { api, type DayItem, type DayPlan, type SalesOsCallbackItem } from "../api";
import { useDialer } from "../dialer";
import { formatShortWhen } from "../format";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CardSkeleton, EmptyState, ErrorBox, FormError, Pill } from "../ui";

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const hourFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric" });
/** The day grid always shows at least these hours (local time); earlier or later items stretch it. */
const FIRST_HOUR = 9;
const LAST_HOUR = 19;

/** Items without a set time: missed calls and new leads are "call when you can". */
const anytime = (i: DayItem) => i.kind === "MISSED_CALL" || i.kind === "NEW_LEAD";

/**
 * The rep's day as a calendar: overdue first, "anytime" items (missed calls, new leads), then an hour-by-hour grid of
 * follow-ups and Sales OS callbacks with a line at the current time.
 */
export function DayView() {
  // Same key prefix as the queue, so Done / Snooze / a saved outcome refresh this view too.
  const q = useQuery({ queryKey: ["followups-today", "day"], queryFn: () => api<DayPlan>("/api/my/day"), refetchInterval: 60_000 });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  if (q.isPending) return <CardSkeleton lines={6} label="Loading your day" />;
  if (q.isError) return <ErrorBox error={q.error} onRetry={() => void q.refetch()} />;
  const { items, salesOs } = q.data;

  const overdue = items.filter((i) => i.overdue);
  const loose = items.filter((i) => !i.overdue && anytime(i));
  const timed = items.filter((i) => !i.overdue && !anytime(i));
  const hourOf = (iso: string) => new Date(iso).getHours();
  const nowHour = new Date(now).getHours();
  const first = Math.min(FIRST_HOUR, nowHour, ...timed.map((i) => hourOf(i.dueAt)));
  const last = Math.max(LAST_HOUR, nowHour, ...timed.map((i) => hourOf(i.dueAt)));
  const hours = Array.from({ length: last - first + 1 }, (_, k) => first + k);

  return (
    <div className="space-y-6">
      {salesOs.state === "stale" && <p className="text-sm text-muted-foreground">Sales OS callbacks may be out of date (last read {salesOs.at ? timeFmt.format(new Date(salesOs.at)) : "a while ago"}).</p>}
      {salesOs.state === "waiting" && <p className="text-sm text-muted-foreground">Sales OS callbacks show here after the next sync (within a minute).</p>}
      {items.length === 0 && (
        <EmptyState icon={<CalendarDays />} title="Nothing booked today">
          Follow-ups, missed calls, new leads, and Sales OS and Zoho callbacks for today show up here.
        </EmptyState>
      )}
      {overdue.length > 0 && (
        <Section title={`Overdue · ${overdue.length}`}>
          {overdue.map((i) => (
            <DayCard key={i.key} item={i} when={formatShortWhen(i.dueAt)} />
          ))}
        </Section>
      )}
      {loose.length > 0 && (
        <Section title={`Anytime today · ${loose.length}`}>
          {loose.map((i) => (
            <DayCard key={i.key} item={i} when={formatShortWhen(i.dueAt)} />
          ))}
        </Section>
      )}
      <section aria-labelledby="day-grid-h">
        <h2 id="day-grid-h" className="mb-3 text-h2 font-semibold">
          Schedule · {timed.length}
        </h2>
        <Card className="gap-0 overflow-hidden p-0">
          <ol>
            {hours.map((h) => {
              const inHour = timed.filter((i) => hourOf(i.dueAt) === h);
              const showNow = h === nowHour;
              const before = showNow ? inHour.filter((i) => Date.parse(i.dueAt) <= now) : inHour;
              const after = showNow ? inHour.filter((i) => Date.parse(i.dueAt) > now) : [];
              return (
                <li key={h} className="grid grid-cols-[3.5rem_1fr] border-t first:border-t-0 sm:grid-cols-[4.5rem_1fr]">
                  <div className="px-2 py-2 text-right text-xs tabular-nums text-muted-foreground sm:px-3">{hourFmt.format(new Date(2000, 0, 1, h))}</div>
                  <div className="min-h-10 space-y-2 border-l px-2 py-2 sm:px-3">
                    {before.map((i) => (
                      <DayCard key={i.key} item={i} when={timeFmt.format(new Date(i.dueAt))} late={Date.parse(i.dueAt) < now} />
                    ))}
                    {showNow && <NowLine now={now} />}
                    {after.map((i) => (
                      <DayCard key={i.key} item={i} when={timeFmt.format(new Date(i.dueAt))} />
                    ))}
                  </div>
                </li>
              );
            })}
          </ol>
        </Card>
      </section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="mb-3 text-h2 font-semibold">{title}</h2>
      <div className="space-y-2">{children}</div>
    </section>
  );
}

function NowLine({ now }: { now: number }) {
  return (
    <div className="flex items-center gap-2 text-xs font-medium text-danger-text" aria-label={`Now, ${timeFmt.format(new Date(now))}`}>
      <span className="size-2 rounded-full bg-danger" />
      <span className="h-px flex-1 bg-danger" />
      Now · {timeFmt.format(new Date(now))}
    </div>
  );
}

/** "Call within 4 min" / "Call-by time passed 6 min ago" for a new Sales OS lead (minutes, rounded). */
export function leadClock(item: DayItem, now: number): { text: string; late: boolean } | null {
  if (item.kind !== "NEW_LEAD" || !item.slaDueAt) return null;
  const due = Date.parse(item.slaDueAt);
  const min = Math.round(Math.abs(due - now) / 60_000);
  const away = item.reassignAt && Date.parse(item.reassignAt) > now ? ` · Sales OS reassigns at ${timeFmt.format(new Date(item.reassignAt))}` : "";
  return due > now ? { text: `Call within ${min} min${away}`, late: false } : { text: `Call-by time passed ${min} min ago${away}`, late: true };
}

function Label({ item }: { item: DayItem }) {
  if (item.kind === "SALES_OS_CALLBACK") return <Pill tone="info">Sales OS callback{item.tier ? ` · Tier ${item.tier}` : ""}</Pill>;
  if (item.kind === "ZOHO_CALLBACK") return <Pill tone={item.overdue ? "danger" : "info"}>{item.overdue ? "Overdue · " : ""}Zoho callback</Pill>;
  if (item.overdue && item.kind !== "MISSED_CALL") return <Pill tone="danger">Overdue</Pill>;
  if (item.kind === "MISSED_CALL") return <Pill tone="warning">Missed call</Pill>;
  if (item.kind === "NEW_LEAD") return <Pill tone="success">New lead</Pill>;
  return <Pill tone="info">Follow-up</Pill>;
}

function DayCard({ item, when, late }: { item: DayItem; when: string; late?: boolean }) {
  const dialer = useDialer();
  const label = item.name || item.phoneE164 || "Unknown";
  const clock = leadClock(item, Date.now());
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-card px-3 py-2">
      <div className="w-full whitespace-nowrap text-sm font-medium tabular-nums sm:w-auto sm:min-w-20 sm:shrink-0">{when}</div>
      <div className="min-w-0 flex-1 basis-40">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate font-medium">{label}</span>
          <Label item={item} />
          {late && <Pill tone="warning">Late</Pill>}
        </div>
        {item.company && <div className="truncate text-sm text-muted-foreground">{item.company}</div>}
        {item.kind === "SALES_OS_CALLBACK" && !item.phoneE164 && <div className="text-sm text-muted-foreground">Not in the dialer yet: call it from Sales OS.</div>}
        {item.kind === "ZOHO_CALLBACK" && !item.phoneE164 && <div className="text-sm text-muted-foreground">No number on the Zoho record: call it from Zoho.</div>}
        {clock && <div className={`text-sm font-medium ${clock.late ? "text-danger-text" : "text-warning-text"}`}>{clock.text}</div>}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {item.kind === "SALES_OS_CALLBACK" && <CallbackActions item={item} label={label} />}
        {item.contactId && (
          <Button variant="ghost" size="icon" className="size-11 sm:size-9" asChild>
            <Link to={`/contacts/${item.contactId}`} aria-label={`Open ${label}`}>
              <User />
            </Link>
          </Button>
        )}
        {item.phoneE164 && (
          <Button variant="outline" className="min-h-11 sm:min-h-9" aria-label={`Call ${label}`} onClick={() => void dialer.call(item.phoneE164!, label)}>
            <Phone className="text-success" /> Call
          </Button>
        )}
      </div>
    </div>
  );
}

const SNOOZE_MS = 60 * 60_000;

/** Done / Snooze 1 hour on a Sales OS callback: kept in the dialer, and Sales OS clears / moves its callback too. */
function CallbackActions({ item, label }: { item: SalesOsCallbackItem; label: string }) {
  const qc = useQueryClient();
  const mark = useMutation({
    mutationFn: (body: { action: "done" | "snooze"; until?: string }) => api(`/api/my/day/sales-os/${encodeURIComponent(item.leadId)}`, { method: "POST", body }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["followups-today", "day"] }),
  });
  return (
    <>
      <FormError error={mark.isError ? mark.error : null} />
      <Button
        variant="ghost"
        size="icon"
        className="size-11 sm:size-9"
        title="Done (clears the callback here and in Sales OS)"
        aria-label={`Done: ${label}`}
        disabled={mark.isPending}
        onClick={() => mark.mutate({ action: "done" })}
      >
        <Check />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="size-11 sm:size-9"
        title="Snooze 1 hour"
        aria-label={`Snooze ${label} 1 hour`}
        disabled={mark.isPending}
        onClick={() => mark.mutate({ action: "snooze", until: new Date(Date.now() + SNOOZE_MS).toISOString() })}
      >
        <BellOff />
      </Button>
    </>
  );
}
