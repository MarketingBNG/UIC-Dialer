import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { toast } from "sonner";
import { api, type NotInZohoItem, type OwnerCheck } from "../api";
import { formatShortWhen } from "../format";
import { Hint } from "../ui";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

/** Team page: customers under one person but worked by another, and Interested ones Zoho doesn't have. Hidden when none. */
export function OwnerCheckCard() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["owner-check"], queryFn: () => api<OwnerCheck>("/api/team/owner-check"), refetchInterval: 5 * 60_000 });
  const fix = useMutation({
    mutationFn: ({ id, ownerId }: { id: string; ownerId?: string; done: string }) =>
      ownerId ? api(`/api/contacts/${id}`, { method: "PATCH", body: { ownerId } }) : api(`/api/team/owner-check/${id}/keep`, { method: "POST" }),
    onSuccess: (_d, { done }) => toast.success(done),
    onError: (e) => toast.error(`Couldn't save: ${e.message}`),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["owner-check"] });
      void qc.invalidateQueries({ queryKey: ["contacts"] });
    },
  });
  const d = q.data;
  if (!d?.settings || (!d.mixups.length && !d.notInZoho.length)) return null;
  return (
    <Card role="region" aria-labelledby="owner-h" className="mb-4 block space-y-4 p-4">
      {d.mixups.length > 0 && (
        <section>
          <h2 id="owner-h" className="font-semibold">Who owns this customer? ({d.mixups.length})</h2>
          <Hint className="mb-2">Under one person, but a colleague has had the answered calls since. Last {d.settings.days} days.</Hint>
          <ul className="-mx-1 max-h-96 divide-y overflow-y-auto px-1">
            {d.mixups.map((m) => (
              <li key={m.contactId} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                <div className="min-w-0 flex-1 basis-60">
                  <Link to={`/contacts/${m.contactId}`} className="font-medium hover:underline">{m.name || m.phoneE164}</Link>
                  <div className="text-muted-foreground">
                    Owner {m.owner} · {m.worker} had {m.calls} answered {m.calls === 1 ? "call" : "calls"}, last {formatShortWhen(m.lastAt)}
                  </div>
                </div>
                {m.canGive ? (
                  <Button size="sm" disabled={fix.isPending} onClick={() => fix.mutate({ id: m.contactId, ownerId: m.workerId, done: `${m.worker} is now the owner` })}>
                    Give to {m.worker.split(" ")[0]}
                  </Button>
                ) : (
                  <span className="text-xs text-muted-foreground">{m.worker.split(" ")[0]} is in another department: an admin can give it</span>
                )}
                <Button size="sm" variant="outline" disabled={fix.isPending} onClick={() => fix.mutate({ id: m.contactId, done: `${m.owner} stays the owner` })}>
                  Keep {m.owner.split(" ")[0]}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {d.notInZoho.length > 0 && (
        <section className={d.mixups.length ? "border-t pt-4" : undefined}>
          <h2 id={d.mixups.length ? undefined : "owner-h"} className="font-semibold">Interested but not in Zoho ({d.notInZoho.length})</h2>
          <Hint className="mb-2">Add them as leads in Zoho. The rep who marked them is told too.</Hint>
          <NotInZohoList items={d.notInZoho} showBy />
        </section>
      )}
    </Card>
  );
}

/** Today page: the rep's own Interested customers that Zoho doesn't have. */
export function NotInZohoCard({ items }: { items: NotInZohoItem[] }) {
  return (
    <Card role="region" aria-labelledby="nozoho-h" className="block space-y-2 border-warning/40 p-4">
      <div>
        <h2 id="nozoho-h" className="font-semibold">Interested but not in Zoho ({items.length})</h2>
        <Hint>You marked them Interested. Add them as leads in Zoho so nobody else starts on them.</Hint>
      </div>
      <NotInZohoList items={items} />
    </Card>
  );
}

function NotInZohoList({ items, showBy }: { items: NotInZohoItem[]; showBy?: boolean }) {
  return (
    <ul className="-mx-1 max-h-72 divide-y overflow-y-auto px-1">
      {items.map((i) => (
        <li key={i.contactId} className="flex flex-wrap items-baseline justify-between gap-x-3 py-2 text-sm">
          <Link to={`/contacts/${i.contactId}`} className="font-medium hover:underline">{i.name || i.phoneE164}</Link>
          <span className="text-muted-foreground">
            {i.name ? `${i.phoneE164} · ` : ""}{showBy ? `${i.by}, ` : ""}{formatShortWhen(i.at)}
          </span>
        </li>
      ))}
    </ul>
  );
}
