import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useDeferredValue, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import { BASE } from "@/lib/motion";
import { Link, useSearchParams } from "react-router";
import { ApiError, api, qs, type ContactPage, type FollowUpItem, type FollowUpsToday, type LeadAge, type MeToday, type MyList, type NextResponse } from "../api";
import { useMe } from "../App";
import { CallButton, cleanNumber, isDesktopApp, useDialer } from "../dialer";
import { formatDuration, formatShortWhen, whatsAppUrl } from "../format";
import {
  BellOff,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardCheck,
  ExternalLink,
  ListChecks,
  MessageCircle,
  MoreHorizontal,
  PartyPopper,
  Phone,
  SkipForward,
  User,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Progress } from "@/components/ui/progress";
import { CardSkeleton, ContactStatusBadge, EmptyState, ErrorBox, FormError, Hint, PageHeader, Pill } from "../ui";
import { listErrorText, progressText, useReopenAt } from "./Lists";
import { DayView } from "../components/DayView";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { StackedBars } from "../components/Charts";
import { NotInZohoCard } from "../components/OwnerCheck";

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dateFmt = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "short" });
const SNOOZE_MS = 60 * 60_000;
const SHORT_LIST = 5;

function greeting(name: string | null) {
  const h = new Date().getHours();
  const part = h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
  return name ? `${part}, ${name.split(" ")[0]}` : part;
}

function initials(name: string | null, phone: string) {
  const words = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return phone.slice(-2);
  return words
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
}

/** One queue entry: a follow-up / missed call / new lead, or an active call list (its next item is claimed only when it reaches the top). */
type Entry = { kind: "fu"; key: string; group: Group } | { kind: "list"; key: string; list: MyList };

const rank = (i: FollowUpItem) => (i.overdue ? 0 : i.kind === "NEW_LEAD" ? 2 : 1);

/** Every open item for one phone number, shown as one queue entry. `item` is the most important one (earliest due, overdue if any is). */
type Group = { key: string; item: FollowUpItem; items: FollowUpItem[]; taskIds: string[]; count: string | null; more: number };

/** Label importance: overdue > missed call > due today > new lead. */
const labelRank = (i: FollowUpItem) => (i.overdue ? 0 : i.kind === "MISSED_CALL" ? 1 : i.kind === "NEW_LEAD" ? 3 : 2);
const NOUNS: Record<number, [string, string]> = { 0: ["overdue", "overdue"], 1: ["missed call", "missed calls"], 2: ["due today", "due today"], 3: ["new lead", "new leads"] };

/** One entry per phone number: items for the same number merge (most important label, earliest due time, a count when >1). */
export function groupByPhone(items: FollowUpItem[]): Group[] {
  const byPhone = new Map<string, FollowUpItem[]>();
  for (const i of items) byPhone.set(i.phoneE164, [...(byPhone.get(i.phoneE164) ?? []), i]);
  return [...byPhone.values()].map((g) => {
    const taskIds = g.map((i) => i.taskId).filter((t): t is string => !!t);
    if (g.length === 1) return { key: g[0]!.key, item: g[0]!, items: g, taskIds, count: null, more: 0 };
    const best = [...g].sort((a, b) => labelRank(a) - labelRank(b) || Date.parse(a.dueAt) - Date.parse(b.dueAt))[0]!;
    const r = labelRank(best);
    const same = g.filter((i) => labelRank(i) === r).length;
    const others = g.length - same;
    const earliest = g.reduce((a, b) => (Date.parse(b.dueAt) < Date.parse(a.dueAt) ? b : a)).dueAt;
    const item: FollowUpItem = {
      ...best,
      dueAt: earliest,
      overdue: g.some((i) => i.overdue),
      name: best.name ?? g.find((i) => i.name)?.name ?? null,
      company: best.company ?? g.find((i) => i.company)?.company ?? null,
      contactId: best.contactId ?? g.find((i) => i.contactId)?.contactId ?? null,
      lastNote: best.lastNote ?? g.find((i) => i.lastNote)?.lastNote ?? null,
    };
    return { key: `phone:${best.phoneE164}`, item, items: g, taskIds, count: same > 1 ? `${same} ${NOUNS[r]![1]}` : null, more: others };
  });
}
const remaining = (l: MyList) => l.progress.pending + l.progress.inProgress;

/** The single label a queue entry shows ("3 missed calls" when merged), plus "+N more" for other merged items. */
function GroupLabel({ group }: { group: Group }) {
  const { item, count, more } = group;
  // Red only for overdue (act now); a missed call is amber.
  const tone = item.overdue ? "danger" : item.kind === "MISSED_CALL" ? "warning" : item.kind === "NEW_LEAD" ? "success" : "info";
  return (
    <>
      {count ? <Pill tone={tone}>{count}</Pill> : <ItemLabel item={item} />}
      {more > 0 && <span className="text-xs text-muted-foreground">+{more} more</span>}
    </>
  );
}

/** The single label an item shows (overdue > missed call > due today > new lead). */
function ItemLabel({ item }: { item: FollowUpItem }) {
  if (item.overdue && item.kind !== "MISSED_CALL") return <Pill tone="danger">Overdue</Pill>;
  if (item.kind === "MISSED_CALL") return <Pill tone="warning">Missed call</Pill>;
  if (item.kind === "NEW_LEAD") return <Pill tone="success">New lead</Pill>;
  if (item.status) return <ContactStatusBadge status={item.status} />;
  return <Pill tone="info">Follow-up</Pill>;
}

function dueText(item: FollowUpItem) {
  if (item.kind === "MISSED_CALL") return `Missed ${formatShortWhen(item.dueAt)}`;
  if (item.kind === "NEW_LEAD") return `Came in ${formatShortWhen(item.dueAt)}`;
  if (item.overdue) return `Due ${formatShortWhen(item.dueAt)}`;
  return `Due ${timeFmt.format(new Date(item.dueAt))}`;
}

/**
 * Today is the call queue: the next person to call with one big Call button, the rest below.
 * After the outcome is saved (or the call is dismissed) the next entry moves up by itself.
 */
export function TodayPage() {
  const me = useMe();
  const dialer = useDialer();
  const [leadAge, setLeadAge] = useLeadAge();
  const fu = useQuery({
    queryKey: ["followups-today", leadAge],
    // v=2: also new-lead items (old phone apps don't get them). leads: which new Sales OS leads, by when created.
    queryFn: () => api<FollowUpsToday>(`/api/followups/today?v=2${leadAge ? `&leads=${leadAge}` : ""}`),
    refetchInterval: 60_000,
  });
  const lists = useQuery({ queryKey: ["my-lists"], queryFn: () => api<{ items: MyList[] }>("/api/my/call-lists") });

  // Entries handled in this visit (called, skipped) step aside so the next one comes up even before the server updates.
  const [handled, setHandled] = useState<Set<string>>(() => new Set());
  const handle = (key: string) => setHandled((s) => new Set(s).add(key));
  const calling = useRef<{ key: string; seen: boolean } | null>(null);
  useEffect(() => {
    const c = calling.current;
    if (!c) return;
    if (dialer.pending) c.seen = true;
    else if (c.seen) {
      calling.current = null;
      handle(c.key);
    }
  }, [dialer.pending]);
  const startCall = (key: string) => {
    calling.current = { key, seen: false };
  };

  const fuEntries: Entry[] = groupByPhone(fu.data?.items ?? [])
    .sort((a, b) => rank(a.item) - rank(b.item))
    .map((group) => ({ kind: "fu", key: group.key, group }));
  const listEntries: Entry[] = (lists.data?.items ?? [])
    .filter((l) => l.state === "ACTIVE" && remaining(l) > 0)
    .map((list) => ({ kind: "list", key: `list:${list.id}`, list }));
  const queue = [...fuEntries, ...listEntries].filter((e) => !handled.has(e.key));
  // ?call=<phone> (a clicked desktop reminder) puts that person first as Next up.
  const [params] = useSearchParams();
  const callFirst = params.get("call");
  if (callFirst) {
    const i = queue.findIndex((e) => e.kind === "fu" && e.group.item.phoneE164 === callFirst);
    if (i > 0) queue.unshift(...queue.splice(i, 1));
  }
  const [next, ...rest] = queue;
  const [view, setView] = useTodayView();

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title={greeting(me.name)} subtitle={`Today · ${dateFmt.format(new Date())}`} />
      <div className="space-y-6">
        <DialBox />
        <TargetsStrip />
      <MyWeek />
        <ToggleGroup type="single" className="gap-1" aria-label="Show" value={view} onValueChange={(v) => v && setView(v as TodayView)}>
          <ToggleGroupItem value="queue" className="min-h-11 rounded-full px-4 sm:min-h-9">
            Call queue
          </ToggleGroupItem>
          <ToggleGroupItem value="day" className="min-h-11 rounded-full px-4 sm:min-h-9">
            Day view
          </ToggleGroupItem>
        </ToggleGroup>
        {view === "queue" && fu.data?.leadAge && (leadAge || (fu.data.olderLeads ?? 0) > 0 || (fu.data.notNewLeads ?? 0) > 0 || fu.data.leadAge !== "month") && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">New leads created</span>
            <ToggleGroup type="single" className="gap-1" aria-label="New leads created" value={fu.data.leadAge} onValueChange={(v) => v && setLeadAge(v as LeadAge)}>
              {LEAD_AGE_LABELS.map(([v, label]) => (
                <ToggleGroupItem key={v} value={v} className="min-h-11 rounded-full px-3 sm:min-h-8">
                  {label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            {(fu.data.olderLeads ?? 0) > 0 && <span className="text-muted-foreground">· {fu.data.olderLeads} older not shown</span>}
            {(fu.data.notNewLeads ?? 0) > 0 && <span className="text-muted-foreground">· {fu.data.notNewLeads} Not Reachable / Follow-up not shown</span>}
          </div>
        )}
        {!!fu.data?.notInZoho?.length && <NotInZohoCard items={fu.data.notInZoho} />}
        {view === "day" ? (
          <DayView />
        ) : fu.isPending || lists.isPending ? (
          <CardSkeleton lines={4} label="Getting your next call" />
        ) : fu.isError ? (
          <ErrorBox error={fu.error} onRetry={() => void fu.refetch()} />
        ) : !next ? (
          <EmptyState
            icon={<PartyPopper />}
            title="All caught up"
            action={
              <Button variant="outline" asChild>
                <Link to="/contacts">
                  <User /> Browse contacts
                </Link>
              </Button>
            }
          >
            Dial a number above. Follow-ups, missed calls, new leads and call lists show up here.
          </EmptyState>
        ) : next.kind === "fu" ? (
          <FollowUpNext key={next.key} group={next.group} onCall={() => startCall(next.key)} onSkip={() => handle(next.key)} />
        ) : (
          <ListNext key={next.key} list={next.list} onFinished={() => handle(next.key)} />
        )}
        {view === "queue" && rest.length > 0 && <UpNext entries={rest} onCall={startCall} onSkip={handle} />}
      </div>
    </div>
  );
}

const LEAD_AGE_LABELS: [LeadAge, string][] = [
  ["month", "This month"],
  ["3months", "Last 3 months"],
  ["all", "All"],
];
const LEAD_AGE_KEY = "uic.todayLeadAge";
/** The rep's pick for new Sales OS leads (null: the admin's default); remembered on this computer. */
function useLeadAge(): [LeadAge | null, (v: LeadAge) => void] {
  const [age, setAge] = useState<LeadAge | null>(() => {
    try {
      const v = localStorage.getItem(LEAD_AGE_KEY);
      return v === "month" || v === "3months" || v === "all" ? v : null;
    } catch {
      return null;
    }
  });
  return [
    age,
    (v) => {
      setAge(v);
      try {
        localStorage.setItem(LEAD_AGE_KEY, v);
      } catch {
        /* private mode: just not remembered */
      }
    },
  ];
}

type TodayView = "queue" | "day";
const VIEW_KEY = "uic.todayView";
/** Call queue or day view; remembered on this computer. */
function useTodayView(): [TodayView, (v: TodayView) => void] {
  const [view, setView] = useState<TodayView>(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === "day" ? "day" : "queue";
    } catch {
      return "queue";
    }
  });
  return [
    view,
    (v) => {
      setView(v);
      try {
        localStorage.setItem(VIEW_KEY, v);
      } catch {
        /* private mode: just not remembered */
      }
    },
  ];
}

function ContactAvatar({ name, phone }: { name: string | null; phone: string }) {
  return (
    <Avatar aria-hidden className="size-14 ring-1 ring-border">
      <AvatarFallback className="bg-card text-lg font-semibold text-primary">{initials(name, phone)}</AvatarFallback>
    </Avatar>
  );
}

function NextCard({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <Card role="region" aria-labelledby="next-h" className="gap-0 border-primary/20 bg-primary-soft p-4 shadow-sm sm:p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="next-h" className="text-sm font-semibold text-primary">
          Next up
        </h2>
        {aside}
      </div>
      {children}
    </Card>
  );
}

function BigCall({ onClick, text = "Call" }: { onClick: () => void; text?: string }) {
  return (
    <Button variant="call" size="lg" className="h-12 w-full" onClick={onClick}>
      <Phone className="size-5" aria-hidden />
      {text}
    </Button>
  );
}

/** Done / Snooze for every task merged into one entry (the existing per-task PATCH, once per task). */
function useTaskPatch(taskIds: string[], onDone?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { action: "done" | "snooze"; until?: string }) =>
      Promise.all(taskIds.map((id) => api(`/api/followups/${id}`, { method: "PATCH", body }))),
    onSuccess: () => onDone?.(),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["followups-today"] }),
  });
}

function FollowUpNext({ group, onCall, onSkip }: { group: Group; onCall: () => void; onSkip: () => void }) {
  const dialer = useDialer();
  const { item } = group;
  const patch = useTaskPatch(group.taskIds, onSkip);
  const label = item.name || item.phoneE164;
  const wa = whatsAppUrl(item.phoneE164);
  const onThisCall = dialer.pending?.phone === cleanNumber(item.phoneE164);

  return (
    <NextCard aside={<span className={`text-sm font-medium ${item.overdue ? "text-overdue" : "text-primary"}`}>{dueText(item)}</span>}>
      <div className="mt-3 flex items-center gap-4">
        <ContactAvatar name={item.name} phone={item.phoneE164} />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {item.contactId ? (
              <Link to={`/contacts/${item.contactId}`} className="truncate text-2xl font-semibold tracking-tight hover:underline">
                {label}
              </Link>
            ) : (
              <span className="truncate text-2xl font-semibold tracking-tight">{label}</span>
            )}
            <GroupLabel group={group} />
          </div>
          <div className="truncate text-sm text-muted-foreground">{[item.name ? item.phoneE164 : null, item.company].filter(Boolean).join(" · ")}</div>
        </div>
      </div>
      {item.lastNote && (
        <Card className="mt-4 rounded-lg p-3 text-sm shadow-none">
          <div className="text-xs font-medium text-muted-foreground">Last note</div>
          <p className="mt-1 whitespace-pre-line">{item.lastNote}</p>
        </Card>
      )}
      <div className="mt-5">
        {onThisCall ? (
          <Button size="lg" className="h-12 w-full" onClick={dialer.openOutcome}>
            <ClipboardCheck className="size-5" /> Log outcome
          </Button>
        ) : (
          <BigCall
            onClick={() => {
              onCall();
              void dialer.call(item.phoneE164, label);
            }}
          />
        )}
      </div>
      <div className="mt-3 flex flex-wrap justify-center gap-1">
        {wa && (
          <Button variant="ghost" asChild>
            <a href={wa} target="_blank" rel="noreferrer">
              <MessageCircle /> WhatsApp
            </a>
          </Button>
        )}
        {group.taskIds.length > 0 && (
          <>
            <Button variant="ghost" disabled={patch.isPending} onClick={() => patch.mutate({ action: "done" })}>
              <Check /> {group.taskIds.length > 1 ? `Mark all ${group.taskIds.length} done` : "Mark done"}
            </Button>
            <Button variant="ghost" disabled={patch.isPending} onClick={() => patch.mutate({ action: "snooze", until: new Date(Date.now() + SNOOZE_MS).toISOString() })}>
              <BellOff /> Snooze 1 h
            </Button>
          </>
        )}
        <Button variant="ghost" onClick={onSkip}>
          <SkipForward /> Skip for now
        </Button>
      </div>
      <FormError error={patch.isError ? patch.error : null} />
      <Hint className="mt-3 text-center">After you save the outcome, the next call comes up here.</Hint>
    </NextCard>
  );
}

/** The active call list's next item (claimed from the server only once the list reaches the top of the queue). */
function ListNext({ list, onFinished }: { list: MyList; onFinished: () => void }) {
  const qc = useQueryClient();
  const dialer = useDialer();
  const next = useQuery({
    queryKey: ["list-next", list.id],
    queryFn: () => api<NextResponse>(`/api/my/call-lists/${list.id}/next`, { method: "POST", body: {} }),
    refetchOnWindowFocus: false,
    retry: false,
  });
  useReopenAt(next.error, () => void next.refetch());
  const skip = useMutation({
    mutationFn: (itemId: string) => api<NextResponse>(`/api/my/call-list-items/${itemId}/skip`, { method: "POST", body: {} }),
    onSuccess: (r) => {
      qc.setQueryData(["list-next", list.id], r);
      void qc.invalidateQueries({ queryKey: ["my-lists"] });
    },
  });
  const empty = next.data && !next.data.item;
  useEffect(() => {
    if (empty) onFinished();
  }, [empty, onFinished]);

  const progress = next.data?.progress ?? list.progress;
  const aside = (
    <span className="text-sm text-muted-foreground">
      <Button variant="link" size="inline" asChild><Link to={`/lists/${list.id}/work`}>
        {list.name}
      </Link></Button>{" "}
      · <span className="tabular-nums">{progressText(progress)}</span>
    </span>
  );

  if (next.isPending)
    return (
      <NextCard aside={aside}>
        <p className="mt-3 text-sm text-muted-foreground" role="status">Getting the next number…</p>
      </NextCard>
    );
  if (next.isError) {
    const e = next.error;
    const msg = listErrorText(e);
    return (
      <NextCard aside={aside}>
        {msg ? <p className="mt-3 text-sm text-muted-foreground">{msg}</p> : <ErrorBox error={e} onRetry={() => void next.refetch()} />}
        <Button variant="ghost" className="mt-2" onClick={onFinished}>
          <SkipForward /> Skip this list
        </Button>
      </NextCard>
    );
  }
  const it = next.data.item;
  if (!it) return null;
  const c = it.contact;
  const label = c.name || c.phoneE164;
  const onThisCall = dialer.pending?.callListItemId === it.id;
  const script = list.script;

  return (
    <NextCard aside={aside}>
      <div className="mt-3 flex items-center gap-4">
        <ContactAvatar name={c.name} phone={c.phoneE164} />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Link to={`/contacts/${c.id}`} className="truncate text-2xl font-semibold tracking-tight hover:underline">
              {label}
            </Link>
            {c.dnc ? <Pill tone="danger">Do not call</Pill> : <ContactStatusBadge status={c.status} />}
          </div>
          <div className="truncate text-sm text-muted-foreground">
            {[c.name ? c.phoneE164 : null, c.company, c.city].filter(Boolean).join(" · ")}
            {it.attempts > 0 ? ` · attempt ${it.attempts + 1}` : ""}
          </div>
        </div>
      </div>
      {it.lastOutcome && (
        <Card className="mt-4 rounded-lg p-3 text-sm shadow-none">
          <span className="text-xs font-medium text-muted-foreground">Last outcome:</span> {it.lastOutcome.label}
        </Card>
      )}
      <div className="mt-5">
        {onThisCall ? (
          <Button size="lg" className="h-12 w-full" onClick={dialer.openOutcome}>
            <ClipboardCheck className="size-5" /> Log outcome
          </Button>
        ) : (
          <BigCall onClick={() => void dialer.call(c.phoneE164, label, { callListItemId: it.id, listId: list.id, dncReason: c.dnc?.reason ?? null, dnc: !!c.dnc })} />
        )}
      </div>
      <div className="mt-3 flex flex-wrap justify-center gap-1">
        {whatsAppUrl(c.phoneE164) && (
          <Button variant="ghost" asChild>
            <a href={whatsAppUrl(c.phoneE164)!} target="_blank" rel="noreferrer">
              <MessageCircle /> WhatsApp
            </a>
          </Button>
        )}
        <Button variant="ghost" disabled={skip.isPending} onClick={() => skip.mutate(it.id)}>
          <SkipForward /> {skip.isPending ? "Skipping…" : "Skip"}
        </Button>
      </div>
      <FormError error={skip.error} />
      {script && script.sections.length > 0 && (
        <Collapsible className="mt-4 rounded-lg border bg-card p-3" defaultOpen>
          <CollapsibleTrigger className="flex min-h-11 cursor-pointer items-center font-semibold">Script · {script.name}</CollapsibleTrigger>
<CollapsibleContent>
          <div className="mt-2 space-y-3">
            {script.sections.map((s, i) => (
              <div key={i}>
                <div className="text-sm font-semibold text-primary">{s.heading}</div>
                <p className="mt-1 whitespace-pre-line text-sm">{s.text}</p>
              </div>
            ))}
          </div>
        </CollapsibleContent>
</Collapsible>
      )}
      <Hint className="mt-3 text-center">After you save the outcome, the next number comes up here.</Hint>
    </NextCard>
  );
}

function UpNext({ entries, onCall, onSkip }: { entries: Entry[]; onCall: (key: string) => void; onSkip: (key: string) => void }) {
  const [all, setAll] = useState(false);
  const shown = all ? entries : entries.slice(0, SHORT_LIST);
  return (
    <section aria-labelledby="upnext-h">
      <h2 id="upnext-h" className="mb-3 text-h2 font-semibold">
        Up next · {entries.length}
      </h2>
      <Card className="gap-0 overflow-hidden p-0">
        <ul className="divide-y">
          <AnimatePresence initial={false}>
          {shown.map((e) => (e.kind === "fu" ? <FollowUpRow key={e.key} group={e.group} onCall={() => onCall(e.key)} onSkip={() => onSkip(e.key)} /> : <ListRow key={e.key} list={e.list} />))}
          </AnimatePresence>
        </ul>
      </Card>
      {entries.length > SHORT_LIST && (
        <Button variant="ghost" className="mt-2" aria-expanded={all} onClick={() => setAll((a) => !a)}>
          {all ? <ChevronUp /> : <ChevronDown />}
          {all ? "Show fewer" : `Show all ${entries.length}`}
        </Button>
      )}
    </section>
  );
}

function FollowUpRow({ group, onCall, onSkip }: { group: Group; onCall: () => void; onSkip: () => void }) {
  const dialer = useDialer();
  const { item } = group;
  const patch = useTaskPatch(group.taskIds);
  const label = item.name || item.phoneE164;
  const wa = whatsAppUrl(item.phoneE164);
  const actions: MenuAction[] = [];
  if (wa) actions.push({ label: "WhatsApp", icon: MessageCircle, href: wa });
  if (group.taskIds.length > 0) {
    actions.push({ label: group.taskIds.length > 1 ? `Mark all ${group.taskIds.length} done` : "Mark done", icon: Check, onSelect: () => patch.mutate({ action: "done" }) });
    actions.push({ label: "Snooze 1 hour", icon: BellOff, onSelect: () => patch.mutate({ action: "snooze", until: new Date(Date.now() + SNOOZE_MS).toISOString() }) });
  }
  actions.push({ label: "Skip for now", icon: SkipForward, onSelect: onSkip });
  if (item.contactId) actions.push({ label: "Open contact", icon: User, to: `/contacts/${item.contactId}` });

  return (
    <RowShell>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate font-medium">{label}</span>
          <GroupLabel group={group} />
        </div>
        <div className="truncate text-sm text-muted-foreground">{[item.company, dueText(item)].filter(Boolean).join(" · ")}</div>
        <FormError error={patch.isError ? patch.error : null} />
      </div>
      <Button
        variant="outline"
        className="min-h-11"
        aria-label={`Call ${label}`}
        onClick={() => {
          onCall();
          void dialer.call(item.phoneE164, label);
        }}
      >
        <Phone className="text-success" /> Call
      </Button>
      <MoreMenu label={`More for ${label}`} actions={actions} disabled={patch.isPending} />
    </RowShell>
  );
}

/** A queue row that fades/rises in when added and fades + collapses its height when removed (Done, Snooze, Skip). */
function RowShell({ children }: { children: ReactNode }) {
  return (
    <m.li
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: "auto" }}
      exit={{ opacity: 0, height: 0 }}
      transition={BASE}
      className="overflow-hidden"
    >
      <div className="flex items-center gap-3 px-4 py-3">{children}</div>
    </m.li>
  );
}

function ListRow({ list }: { list: MyList }) {
  return (
    <RowShell>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate font-medium">{list.name}</span>
          <Pill tone="info">Call list</Pill>
        </div>
        <div className="text-sm tabular-nums text-muted-foreground">{progressText(list.progress)} done</div>
      </div>
      <MoreMenu label={`More for ${list.name}`} actions={[{ label: "Open this list now", icon: ListChecks, to: `/lists/${list.id}/work` }]} />
    </RowShell>
  );
}

type MenuAction = { label: string; icon: LucideIcon; onSelect?: () => void; href?: string; to?: string };

/** The "⋯" menu on a queue row (shadcn DropdownMenu). */
function MoreMenu({ label, actions, disabled }: { label: string; actions: MenuAction[]; disabled?: boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="size-11" aria-label={label} disabled={disabled}>
          <MoreHorizontal className="size-5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent aria-label={label}>
        {actions.map((a, i) => {
          const Icon = a.icon;
          const sep = a.to && i > 0 ? <DropdownMenuSeparator /> : null;
          return a.href ? (
            <DropdownMenuItem key={a.label} asChild>
              <a href={a.href} target="_blank" rel="noreferrer">
                <Icon /> {a.label}
                <ExternalLink className="ml-auto" />
              </a>
            </DropdownMenuItem>
          ) : a.to ? (
            <Fragment key={a.label}>
              {sep}
              <DropdownMenuItem asChild>
                <Link to={a.to}>
                  <Icon /> {a.label}
                </Link>
              </DropdownMenuItem>
            </Fragment>
          ) : (
            <DropdownMenuItem key={a.label} onSelect={() => a.onSelect?.()}>
              <Icon /> {a.label}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Dial any number (replaces the old Dialer page); matching contacts appear as you type. */
function DialBox() {
  const { call } = useDialer();
  const [number, setNumber] = useState("");
  const q = useDeferredValue(number.trim());
  const search = useQuery({
    queryKey: ["contacts", "dialbox", q],
    queryFn: () => api<ContactPage>(`/api/contacts${qs({ q, limit: 5 })}`),
    enabled: q.length >= 3,
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (cleanNumber(number)) void call(number);
  };
  const matches = q.length >= 3 ? (search.data?.items ?? []) : [];
  return (
    <Card role="search" aria-label="Dial a number" className="gap-0 p-3 sm:p-4">
      <form onSubmit={submit} className="flex gap-2">
        <Label htmlFor="dial-num" className="sr-only">
          Number or name
        </Label>
        <div className="relative min-w-0 flex-1">
          <Phone aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            id="dial-num"
            className="h-12 pl-9 text-base"
            inputMode="tel"
            autoComplete="off"
            maxLength={40}
            placeholder="Dial a number or search a name"
            value={number}
            onChange={(e) => setNumber(e.target.value)}
          />
        </div>
        <Button type="submit" variant="call" size="lg" className="h-12" disabled={!cleanNumber(number)}>
          <Phone /> Call
        </Button>
      </form>
      {matches.length > 0 && (
        <ul className="mt-2 divide-y" aria-label="Matching contacts">
          {matches.map((c) => (
            <li key={c.id} className="flex items-center gap-2 py-1">
              <Link to={`/contacts/${c.id}`} className="min-w-0 flex-1 truncate text-sm hover:underline">
                <span className="font-medium">{c.name || c.phoneE164}</span>
                {c.name && <span className="text-muted-foreground"> · {c.phoneE164}</span>}
              </Link>
              <CallButton phone={c.phoneE164} label={c.name || c.phoneE164} variant="ghost" dncReason={c.dnc?.reason} dnc={!!c.dnc} />
            </li>
          ))}
        </ul>
      )}
      {!isDesktopApp() && <Hint className="mt-2">In a browser, calls need Windows Phone Link set as the app for phone links.</Hint>}
    </Card>
  );
}

/** One small stat tile: "14 of 40", with a thin bar when a target is set. */
function StatTile({ label, value, target, pct }: { label: string; value: number; target: number | null; pct: number | null }) {
  return (
    <Card className="gap-1 p-4">
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className="text-2xl font-semibold tabular-nums">
        {value}
        {target != null && <span className="text-base font-normal text-muted-foreground"> of {target}</span>}
      </div>
      {pct != null && (
        <Progress className="mt-1 h-1.5" value={pct} aria-label={label} indicatorClassName={pct >= 100 ? "bg-success" : undefined} />
      )}
    </Card>
  );
}

/** My last 7 days of calls (answered and not), under the day's numbers. Hidden until there is a call to show. */
function MyWeek() {
  const q = useQuery({ queryKey: ["me-days"], queryFn: () => api<{ days: { day: string; calls: number; connected: number }[] }>("/api/me/days"), staleTime: 5 * 60_000 });
  if (!q.data || !q.data.days.some((d) => d.calls > 0)) return null;
  const label = (k: string) => new Date(`${k}T12:00:00+05:30`).toLocaleDateString(undefined, { weekday: "short", day: "numeric" });
  return (
    <Card className="p-4">
      <h2 className="mb-1 text-sm font-medium">Your last 7 days</h2>
      <StackedBars
        label="Your calls in the last 7 days, answered and not answered"
        xKey="day"
        height={160}
        formatX={label}
        data={q.data.days.map((d) => ({ day: d.day, answered: d.connected, missed: d.calls - d.connected }))}
        series={[
          { key: "answered", name: "Answered" },
          { key: "missed", name: "Not answered" },
        ]}
      />
    </Card>
  );
}

/** My numbers today against my daily targets, as a small strip above the queue. */
function TargetsStrip() {
  const q = useQuery({ queryKey: ["me-today"], queryFn: () => api<MeToday>("/api/me/today"), refetchInterval: 60_000 });
  if (!q.data) return null;
  const d = q.data;
  return (
    <section aria-label="My day" className="grid grid-cols-2 gap-3 sm:grid-cols-3">
      <StatTile label="Calls" value={d.calls} target={d.target.callsPerDay} pct={d.progress.callsPct} />
      <StatTile label="Talk time (min)" value={Math.floor(d.talkTimeS / 60)} target={d.target.talkMinPerDay} pct={d.progress.talkPct} />
      <Card className="col-span-2 gap-1 p-4 sm:col-span-1">
        <div className="text-sm text-muted-foreground">Connected</div>
        <div className="text-2xl font-semibold tabular-nums">{d.connected}</div>
        <div className="text-xs text-muted-foreground">
          {formatDuration(d.talkTimeS)} talk · {d.messages} messages
        </div>
      </Card>
    </section>
  );
}
