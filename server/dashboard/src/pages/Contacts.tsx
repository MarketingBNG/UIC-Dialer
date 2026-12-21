import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { api, isManager, qs, type ContactFilter, type ContactFilterKey, type ContactListItem, type ContactPage, type ContactStatus, type Sentiment, type User, SENTIMENT_LABEL } from "../api";
import { useMe } from "../App";
import { CONTACT_STATUS_LABEL, formatShortWhen, isOverdue, personName } from "../format";
import { CallButton } from "../dialer";
import { ImportDialog, NewLeadDialog } from "../components/ContactDialogs";
import { ChangeLatestOutcome } from "../components/ChangeOutcome";
import { ChevronDown, FileUp, ListPlus, Search, SlidersHorizontal, UserPlus, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tip, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ContactStatusBadge, Empty, ErrorBox, PageHeader, Spinner } from "../ui";
import { LeadBadges, useLeadOptions } from "../components/LeadFields";
import type { NewListState } from "./Lists";

function useDebounced<T>(value: T, ms: number) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

const FILTER_KEYS = ["q", "ownerId", "status", "leadStatus", "sentiment", "due", "filter"] as const;
/** Quick chips set the same params as the "More filters" dropdowns, so the two can never disagree. One chip at a time. */
type Chip = { label: string; status?: ContactStatus; mine?: true; filter?: ContactFilterKey; due?: "today" | "overdue" };
const CHIPS: Chip[] = [
  { label: "All" },
  { label: "Due today", due: "today" },
  { label: "Overdue", due: "overdue" },
  { label: "Interested", status: "INTERESTED" },
  { label: "Call back", status: "CALL_BACK" },
  { label: "Never called", filter: "never" },
  { label: "My leads", mine: true },
];
const DNC_CHIP: Chip = { label: "Do not call", filter: "dnc" };
// Old links used ?filter= for these; read them as the matching status/owner.
const LEGACY: Partial<Record<ContactFilterKey, Chip>> = { interested: CHIPS[3], callback: CHIPS[4], mine: CHIPS[6] };

export function ContactsPage() {
  const me = useMe();
  const manager = isManager(me.role);
  const [params, setParams] = useSearchParams();
  const get = (k: (typeof FILTER_KEYS)[number]) => params.get(k) ?? "";
  const [q, setQ] = useState(get("q"));
  const dq = useDebounced(q.trim(), 400);

  const set = (k: string, v: string) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (v) n.set(k, v);
        else n.delete(k);
        return n;
      },
      { replace: true },
    );
  useEffect(() => set("q", dq), [dq]); // eslint-disable-line react-hooks/exhaustive-deps
  // Re-sync the box when the URL's q changes from outside (tab links, back/forward).
  const urlQ = get("q");
  useEffect(() => {
    if (urlQ !== dq) setQ(urlQ);
  }, [urlQ]); // eslint-disable-line react-hooks/exhaustive-deps

  const rawFilter = get("filter") as ContactFilterKey | "";
  const legacy = rawFilter ? LEGACY[rawFilter] : undefined;
  const chip = legacy ? "" : rawFilter;
  // Reps may only narrow to their own leads.
  const ownerParam = legacy?.mine ? me.id : get("ownerId");
  const filters = {
    q: get("q"),
    ownerId: manager || ownerParam === me.id ? ownerParam : "",
    status: legacy?.status ?? get("status"),
    leadStatus: get("leadStatus"),
    sentiment: get("sentiment"),
    due: get("due"),
    filter: chip === "dnc" && !manager ? "" : chip,
  };
  const activeCount = [filters.ownerId, filters.status, filters.leadStatus, filters.sentiment, filters.due, filters.filter].filter(Boolean).length;
  const navigate = useNavigate();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [importing, setImporting] = useState(false);
  const [newLead, setNewLead] = useState(false);
  const toggle = (id: string, on: boolean) =>
    setSelected((s) => {
      const n = new Set(s);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });
  /** The current filters as a call-list source (empty values dropped; "due" isn't a list filter). */
  const listFilter = (): ContactFilter => {
    const f: ContactFilter = {};
    if (filters.q) f.q = filters.q;
    if (filters.status) f.status = filters.status as ContactStatus;
    if (filters.filter) f.filter = filters.filter;
    if (filters.ownerId) f.ownerId = filters.ownerId;
    if (filters.leadStatus) f.leadStatus = filters.leadStatus; // was dropped: the list was built from every contact
    if (filters.sentiment) f.sentiment = filters.sentiment as Sentiment;
    return f;
  };
  const toList = (state: NewListState) => navigate("/lists", { state: { newList: state } });
  // A new filter shows other rows: drop the selection so a list never includes contacts no longer on screen.
  const filterKey = JSON.stringify(filters);
  useEffect(() => setSelected(new Set()), [filterKey]);

  const users = useQuery({ queryKey: ["users"], queryFn: () => api<User[]>("/api/users"), enabled: manager });
  const leadOptions = useLeadOptions();
  const contacts = useInfiniteQuery({
    queryKey: ["contacts", filters],
    queryFn: ({ pageParam }) => api<ContactPage>(`/api/contacts${qs({ ...filters, cursor: pageParam, limit: 50 })}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  // Sorted by last activity, which changes while reps dial: a contact can move across a page edge and come back
  // on "Load more", so drop repeats.
  const items = useMemo(() => {
    const seen = new Set<string>();
    return (contacts.data?.pages.flatMap((p) => p.items) ?? []).filter((c) => !seen.has(c.id) && !!seen.add(c.id));
  }, [contacts.data]);
  const loadMoreError = contacts.isFetchNextPageError ? contacts.error : null;
  const loadMore = () => void contacts.fetchNextPage();
  const now = Date.now();

  const clear = () => {
    setQ("");
    setParams(new URLSearchParams(), { replace: true });
  };

  // A chip is lit when the current filters are exactly what it would set.
  const chipOn = (c: Chip) =>
    (filters.status || "") === (c.status ?? "") &&
    (filters.filter || "") === (c.filter ?? "") &&
    (filters.ownerId || "") === (c.mine ? me.id : "") &&
    (filters.due || "") === (c.due ?? "");
  const pickChip = (c: Chip) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        for (const k of ["status", "ownerId", "filter", "due"]) n.delete(k);
        if (c.due) n.set("due", c.due);
        if (c.status) n.set("status", c.status);
        if (c.filter) n.set("filter", c.filter);
        if (c.mine) n.set("ownerId", me.id);
        return n;
      },
      { replace: true },
    );
  const ownerName = (id: string) => (id === me.id ? "Me" : personName(users.data?.find((u) => u.id === id) ?? { name: null, email: "Someone" }));
  const activeChips: { key: string; label: string; clear: () => void }[] = [
    filters.q && { key: "q", label: `Search: ${filters.q}`, clear: () => { setQ(""); set("q", ""); } },
    filters.status && { key: "status", label: CONTACT_STATUS_LABEL[filters.status as ContactStatus] ?? filters.status, clear: () => { set("status", ""); if (legacy?.status) set("filter", ""); } },
    filters.leadStatus && { key: "leadStatus", label: `Lead: ${filters.leadStatus}`, clear: () => set("leadStatus", "") },
    filters.sentiment && { key: "sentiment", label: `Customer: ${SENTIMENT_LABEL[filters.sentiment as Sentiment] ?? filters.sentiment}`, clear: () => set("sentiment", "") },
    filters.ownerId && { key: "owner", label: `Owner: ${ownerName(filters.ownerId)}`, clear: () => { set("ownerId", ""); if (legacy?.mine) set("filter", ""); } },
    filters.due && { key: "due", label: filters.due === "today" ? "Due today" : "Overdue", clear: () => set("due", "") },
    filters.filter && { key: "filter", label: filters.filter === "never" ? "Never called" : "Do not call", clear: () => set("filter", "") },
  ].filter(Boolean) as { key: string; label: string; clear: () => void }[];

  // Owner/Status live behind "More filters"; open it when a link already uses them.
  const [more, setMore] = useState(() => !!(params.get("status") || params.get("leadStatus") || params.get("sentiment") || (params.get("ownerId") && params.get("ownerId") !== me.id)));

  const followUp = (iso: string | null) =>
    iso ? <span className={isOverdue(iso, now) ? "font-medium text-destructive" : ""}>{formatShortWhen(iso)}{isOverdue(iso, now) ? " · overdue" : ""}</span> : "—";

  return (
    <>
      <PageHeader
        title="Contacts"
        subtitle={filters.due === "overdue" ? "Follow-ups that are past due" : filters.due === "today" ? "Follow-ups due today (IST)" : "Every number your team has called, messaged or noted"}
        actions={
          <>
            <Button onClick={() => setNewLead(true)}>
              <UserPlus /> New lead
            </Button>
            {manager && (
              <Button variant="outline" onClick={() => setImporting(true)}>
                <FileUp /> Import CSV
              </Button>
            )}
            {manager && (
              <Tooltip>
                <TooltipTrigger asChild>
                  {/* span keeps the tooltip working while the button is disabled */}
                  <span tabIndex={filters.due ? 0 : undefined}>
                    <Button variant="outline" disabled={!!filters.due} onClick={() => toList({ filter: listFilter() })}>
                      <ListPlus /> Call list from filters
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent>
                  {filters.due ? "Clear the follow-up filter first: lists can't be built from due dates" : "Make a call list of everyone matching these filters"}
                </TooltipContent>
              </Tooltip>
            )}
          </>
        }
      />
      <Card className="mb-4 p-3 sm:p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="relative flex-1">
            <Label htmlFor="c-q" className="sr-only">
              Search
            </Label>
            <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input id="c-q" type="search" className="pl-9" placeholder="Search name, number, company, notes" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <Button variant="outline" aria-expanded={more} aria-controls="c-more" onClick={() => setMore((m) => !m)}>
            <SlidersHorizontal /> More filters <ChevronDown className={more ? "rotate-180 transition-transform" : "transition-transform"} />
          </Button>
        </div>
        <div role="group" aria-label="Quick filters" className="mt-3 flex flex-wrap gap-2">
          {[...CHIPS, ...(manager ? [DNC_CHIP] : [])].map((c) => {
            const on = chipOn(c);
            return (
              <Button key={c.label} size="sm" variant={on ? "default" : "outline"} aria-pressed={on} className="rounded-full" onClick={() => pickChip(c)}>
                {c.label}
              </Button>
            );
          })}
        </div>
        {more && (
          <div id="c-more" className="mt-3 grid grid-cols-1 gap-3 border-t pt-3 sm:grid-cols-2 lg:grid-cols-3">
            {manager && (
              <div>
                <Label htmlFor="c-owner">Owner</Label>
                <NativeSelect id="c-owner" value={get("ownerId")} onChange={(e) => set("ownerId", e.target.value)}>
                  <option value="">Everyone</option>
                  {users.data?.map((u) => (
                    <option key={u.id} value={u.id}>
                      {personName(u)}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            )}
            <div>
              <Label htmlFor="c-status">Status</Label>
              <NativeSelect id="c-status" value={get("status")} onChange={(e) => set("status", e.target.value)}>
                <option value="">Any status</option>
                {(Object.keys(CONTACT_STATUS_LABEL) as ContactStatus[]).map((s) => (
                  <option key={s} value={s}>
                    {CONTACT_STATUS_LABEL[s]}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div>
              <Label htmlFor="c-lead">Lead status (Zoho)</Label>
              <NativeSelect id="c-lead" value={get("leadStatus")} onChange={(e) => set("leadStatus", e.target.value)}>
                <option value="">Any lead status</option>
                {(leadOptions.data?.leadStatuses ?? []).map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div>
              <Label htmlFor="c-mood">Customer (AI summary)</Label>
              <NativeSelect id="c-mood" value={get("sentiment")} onChange={(e) => set("sentiment", e.target.value)}>
                <option value="">Any</option>
                {(Object.keys(SENTIMENT_LABEL) as Sentiment[]).map((s) => (
                  <option key={s} value={s}>
                    {SENTIMENT_LABEL[s]}
                  </option>
                ))}
              </NativeSelect>
            </div>
          </div>
        )}
        {activeChips.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-2" aria-label="Active filters">
            {activeChips.map((c) => (
              <Badge key={c.key} variant="secondary" className="gap-1 py-1 pl-2.5 pr-1">
                {c.label}
                <Button variant="ghost" size="icon-sm" className="size-5 rounded-full hover:bg-muted-foreground/20" aria-label={`Remove ${c.label}`} onClick={c.clear}>
                  <X className="size-3.5" />
                </Button>
              </Badge>
            ))}
            <Button variant="ghost" size="sm" onClick={clear}>
              Clear all
            </Button>
          </div>
        )}
      </Card>

      {contacts.isPending ? (
        <Spinner label="Loading contacts" />
      ) : contacts.isError ? (
        <ErrorBox error={contacts.error} onRetry={() => void contacts.refetch()} />
      ) : items.length === 0 ? (
        filters.due === "overdue" ? (
          <Empty title="All caught up">No overdue follow-ups.</Empty>
        ) : activeCount || filters.q ? (
          <Empty
            icon={<Search />}
            title="No matches"
            action={
              <Button variant="outline" className="min-h-11" onClick={clear}>
                <X /> Clear filters
              </Button>
            }
          >
            No contacts match these filters.
          </Empty>
        ) : (
          <Empty icon={<UserPlus />} title="No contacts yet">
            Add a lead, import a CSV, or call a number from the phone app: it appears here automatically.
          </Empty>
        )
      ) : (
        <>
          <ul className="space-y-2 md:hidden">
            {items.map((c) => (
              <li key={c.id}>
                <Card asChild className="block p-3 active:bg-muted"><Link to={`/contacts/${c.id}`}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate font-medium">{c.name || c.phoneE164}</div>
                      <div className="truncate text-sm text-muted-foreground">{[c.name ? c.phoneE164 : null, c.company, c.city, c.zohoLeadSource ? `Source: ${c.zohoLeadSource}` : c.source === "call" ? "From calls" : null].filter(Boolean).join(" · ")}</div>
                    </div>
                    <RowLabel c={c} />
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
                    {c.nextFollowUpAt && <span>Follow up {followUp(c.nextFollowUpAt)}</span>}
                    {c.lastActivityAt && <span>Last {formatShortWhen(c.lastActivityAt)}</span>}
                    {c.owner && <span className="truncate">{personName(c.owner)}</span>}
                  </div>
                </Link></Card>
              </li>
            ))}
          </ul>

          <Card className="hidden overflow-hidden md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  {manager && (
                    <TableHead scope="col" className="w-10">
                      <Checkbox
                        aria-label="Select all shown"
                        checked={items.length > 0 && items.every((c) => selected.has(c.id))}
                        onCheckedChange={(v) => setSelected(v === true ? new Set(items.map((c) => c.id)) : new Set())}
                      />
                    </TableHead>
                  )}
                  {["Contact", "Status", "Next follow-up", "Last activity", ""].map((h, i) => (
                    <TableHead key={i} scope="col">
                      {h || <span className="sr-only">Call</span>}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((c) => (
                  <TableRow key={c.id}>
                    {manager && (
                      <TableCell>
                        <Checkbox aria-label={`Select ${c.name || c.phoneE164}`} checked={selected.has(c.id)} onCheckedChange={(v) => toggle(c.id, v === true)} />
                      </TableCell>
                    )}
                    <TableCell className="max-w-80">
                      <Button variant="link" size="inline" asChild className="block truncate"><Link to={`/contacts/${c.id}`}>
                        {c.name || c.phoneE164}
                      </Link></Button>
                      <div className="truncate text-xs text-muted-foreground">
                        {[c.name ? c.phoneE164 : null, c.company, c.city, manager && c.owner ? personName(c.owner) : null, c.zohoLeadSource ? `Source: ${c.zohoLeadSource}` : c.source === "call" ? "From calls" : null].filter(Boolean).join(" · ")}
                      </div>
                      <LeadBadges leadStatus={c.leadStatus} tags={c.tags} />
                    </TableCell>
                    <TableCell>
                      <RowLabel c={c} />
                    </TableCell>
                    <TableCell className="whitespace-nowrap">{followUp(c.nextFollowUpAt)}</TableCell>
                    <TableCell className="whitespace-nowrap">{c.lastActivityAt ? formatShortWhen(c.lastActivityAt) : "—"}</TableCell>
                    <TableCell className="py-1.5 text-right">
                      <CallButton phone={c.phoneE164} label={c.name || c.phoneE164} dncReason={c.dnc?.reason} dnc={!!c.dnc} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>

          <div className="mt-4 flex justify-center">
            {contacts.hasNextPage ? (
              <Button variant="outline" disabled={contacts.isFetchingNextPage} onClick={loadMore}>
                {contacts.isFetchingNextPage ? "Loading…" : "Load more"}
              </Button>
            ) : (
              <p className="text-xs text-muted-foreground">
                {items.length} contact{items.length === 1 ? "" : "s"}
              </p>
            )}
          </div>
          {loadMoreError && <ErrorBox error={loadMoreError} onRetry={loadMore} />}
        </>
      )}
      {manager && selected.size > 0 && (
        <Card role="region" aria-label="Selection" className="sticky bottom-3 z-20 mx-auto mt-4 flex max-w-xl flex-row flex-wrap items-center gap-2 rounded-2xl p-3 text-sm shadow-lg">
          <span className="mr-auto font-medium">{selected.size} selected</span>
          <Button onClick={() => toList({ contactIds: [...selected] })}>
            <ListPlus /> Create call list from selected
          </Button>
          <Button variant="ghost" onClick={() => setSelected(new Set())}>
            Clear
          </Button>
        </Card>
      )}
      {importing && <ImportDialog onClose={() => setImporting(false)} onList={(ids) => toList({ contactIds: ids })} />}
      {newLead && <NewLeadDialog onClose={() => setNewLead(false)} />}
    </>
  );
}

/** One label per row: do-not-call wins over the status (the source is shown only on the contact page). */
function RowLabel({ c }: { c: ContactListItem }) {
  if (c.dnc)
    return (
      <Tip content={c.dnc.reason ?? "Do not call"}><Badge variant="red">
        Do not call
      </Badge></Tip>
    );
  return (
    <div className="flex flex-col items-start gap-1">
      <OutcomePill c={c} />
      {c.zohoLeadStatus && (
        <Tip content="Lead Status in Zoho"><Badge variant="outline" className="whitespace-nowrap">Zoho: {c.zohoLeadStatus}</Badge></Tip>
      )}
    </div>
  );
}

/** The status pill; once an outcome is logged, clicking it changes that outcome (a wrong pick is fixed in place). */
function OutcomePill({ c }: { c: ContactListItem }) {
  const [open, setOpen] = useState(false);
  // No outcome logged yet: the lead's Zoho status (shown below) says where it stands, not "New".
  if (c.status === "NEW") return c.zohoLeadStatus ? null : <ContactStatusBadge status={c.status} />;
  return (
    <>
      <Tip content="Change outcome">
        <button type="button" className="cursor-pointer rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none" aria-label={`Change outcome for ${c.name || c.phoneE164}`} onClick={() => setOpen(true)}>
          <ContactStatusBadge status={c.status} />
        </button>
      </Tip>
      {open && <ChangeLatestOutcome contactId={c.id} onClose={() => setOpen(false)} />}
    </>
  );
}
