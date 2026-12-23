import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, RefreshCw } from "lucide-react";
import { api, type HandledBy, type ZohoCheck } from "../api";
import { formatDuration, formatWhen } from "../format";
import { FormError, Hint } from "../ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const DIRECTION: Record<string, string> = { INCOMING: "they called", OUTGOING: "we called", MISSED: "missed call", LOGGED: "logged by hand" };

/** Contact page: who first dealt with this customer, everyone since, owner changes, and whether Zoho has them right now. */
export function HandledCard({ contactId, ownerId }: { contactId: string; ownerId: string | null }) {
  const qc = useQueryClient();
  // ownerId in the key: a new owner is read again at once.
  const q = useQuery({ queryKey: ["contact-handled", contactId, ownerId], queryFn: () => api<HandledBy>(`/api/contacts/${contactId}/handled`) });
  const check = useMutation({
    mutationFn: () => api<ZohoCheck>(`/api/contacts/${contactId}/zoho-check`, { method: "POST" }),
    onSuccess: () => {
      for (const key of ["followups-today", "owner-check"]) void qc.invalidateQueries({ queryKey: [key] });
    },
  });
  const d = q.data;
  const z = check.data?.found;
  return (
    <Card role="region" aria-labelledby="handled-h" className="block space-y-3 p-4 text-sm">
      <div>
        <h2 id="handled-h" className="text-base font-semibold">Who handled this customer?</h2>
        <Hint>Goes by whose phone the call was on; a colleague may have done the talking.</Hint>
      </div>
      {q.isPending ? (
        <p className="text-muted-foreground">Loading…</p>
      ) : q.isError || !d ? (
        <FormError error={q.error} />
      ) : (
        <>
          <p>
            {d.first ? (
              <>
                First call: on <span className="font-medium">{d.first.who}</span>'s phone, {formatWhen(d.first.at)} ({DIRECTION[d.first.direction] ?? "call"}
                {d.first.durationS ? `, ${formatDuration(d.first.durationS)}` : ""})
              </>
            ) : (
              "No calls with this number yet."
            )}
          </p>
          {d.people.length > 0 && (
            <ul className="divide-y">
              {d.people.map((p) => (
                <li key={p.userId} className="py-2">
                  <div className="flex flex-wrap items-center gap-2 font-medium">
                    {p.who}
                    {p.isOwner && <Badge variant="secondary">Owner</Badge>}
                  </div>
                  <div className="text-muted-foreground">
                    {[
                      p.calls > 0 && `${plural(p.calls, "call")}, ${p.answered} answered`,
                      p.talkS > 0 && `${formatDuration(p.talkS)} talk`,
                      p.messages > 0 && `${p.messages} WhatsApp`,
                    ].filter(Boolean).join(" · ")}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {p.firstAt === p.lastAt ? formatWhen(p.firstAt) : `${formatWhen(p.firstAt)} to ${formatWhen(p.lastAt)}`}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <div>
            <h3 className="font-medium">Owner changes</h3>
            {d.ownerChanges.length ? (
              <ul className="mt-1 max-h-40 space-y-1 overflow-y-auto text-muted-foreground">
                {d.ownerChanges.map((c, i) => (
                  <li key={i}>
                    {formatWhen(c.at)}: {c.from ?? "nobody"} → {c.to ?? "nobody"} ({c.by ? `by ${c.by}` : "automatic"})
                  </li>
                ))}
              </ul>
            ) : (
              <Hint>None recorded. Kept since 23 Dec 2026.</Hint>
            )}
          </div>
          <div className="space-y-2 border-t pt-3">
            <p className="text-muted-foreground">Sales OS: {d.salesOsLeadAt ? `lead since ${formatWhen(d.salesOsLeadAt)}` : "no lead in the dialer"}</p>
            {check.isSuccess &&
              (z ? (
                <p role="status">
                  In Zoho as a {z.module === "Leads" ? "lead" : "contact"}: <span className="font-medium">{z.name ?? "no name"}</span>
                  {z.owner && `, owner ${z.owner}`}
                  {z.leadStatus && `, ${z.leadStatus}`}{" "}
                  <a href={z.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">
                    Open <ExternalLink className="size-3.5" aria-hidden />
                  </a>
                </p>
              ) : (
                <p role="status" className="font-medium">Not in Zoho: no lead or contact has this number.</p>
              ))}
            <FormError error={check.error} />
            {d.zohoOn && (
              <Button size="sm" variant="outline" className="w-full" disabled={check.isPending} onClick={() => check.mutate()}>
                <RefreshCw className={check.isPending ? "animate-spin" : undefined} /> {check.isPending ? "Checking Zoho…" : "Check Zoho now"}
              </Button>
            )}
          </div>
        </>
      )}
    </Card>
  );
}
