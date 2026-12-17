import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { DateTimeInput } from "@/components/ui/date-input";
import { OutcomeButtons, datePrompt, quickPicks, useOutcomes } from "@/components/Outcomes";
import { api, isManager, type ContactDetail, type OutcomeDto } from "../api";
import { useMe } from "../App";
import { fromLocalInput, personName } from "../format";
import { FormError, Spinner } from "../ui";

/** Everything that shows a contact's outcome or follow-up. */
export function useRefreshContact(contactId: string) {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ["contact", contactId] });
    void qc.invalidateQueries({ queryKey: ["contacts"] });
    void qc.invalidateQueries({ queryKey: ["followups-today"] });
    void qc.invalidateQueries({ queryKey: ["me-today"] });
  };
}

/** Pick a time: quick picks, or a custom date and time. */
export function WhenPicker({ picks, label, disabled, onPick }: { picks: { key: string; label: string; at: Date }[]; label: string; disabled: boolean; onPick: (iso: string) => void }) {
  const [custom, setCustom] = useState("");
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {picks.map((q) => (
          <Button key={q.key} className="h-auto min-h-12 text-base" disabled={disabled} onClick={() => onPick(q.at.toISOString())}>
            {q.label}
          </Button>
        ))}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <div className="grow">
          <Label htmlFor="cd-when">{label}</Label>
          <DateTimeInput id="cd-when" value={custom} onChange={(e) => setCustom(e.target.value)} />
        </div>
        <Button variant="outline" disabled={!custom || disabled} onClick={() => onPick(fromLocalInput(custom)!)}>
          <Check /> Save
        </Button>
      </div>
    </div>
  );
}

/**
 * Change outcome. With `activityId` the logged outcome itself changes (status, call list, Zoho and the counts follow
 * it). Without one (a call nobody logged an outcome for), `log` records a new outcome for that call.
 */
export function ChangeOutcomeDialog({
  contactId,
  activityId,
  currentOutcomeId,
  log,
  onClose,
}: {
  contactId: string;
  activityId?: string | null;
  currentOutcomeId?: string | null;
  log?: { phone: string; callId: string; occurredAt: string };
  onClose: () => void;
}) {
  const refresh = useRefreshContact(contactId);
  const outcomes = useOutcomes();
  const [picked, setPicked] = useState<OutcomeDto | null>(null);
  const save = useMutation({
    mutationFn: ({ o, followUpAt }: { o: OutcomeDto; followUpAt?: string }) => {
      const when = datePrompt(o) ? followUpAt : undefined;
      if (activityId) return api(`/api/activities/${activityId}/outcome`, { method: "PATCH", body: { outcomeId: o.id, followUpAt: when } });
      return api("/api/activities", {
        method: "POST",
        body: { clientId: crypto.randomUUID(), phone: log!.phone, type: "CALL", outcomeId: o.id, outcome: o.baseOutcome, followUpAt: when, occurredAt: log!.occurredAt, callId: log!.callId },
      });
    },
    onSuccess: () => {
      refresh();
      onClose();
    },
  });
  const choose = (o: OutcomeDto) => {
    save.reset();
    if (datePrompt(o) || o.rule === "REMOVE_FROM_LISTS") setPicked(o);
    else save.mutate({ o });
  };
  const prompt = picked ? datePrompt(picked) : null;
  return (
    <Dialog open onOpenChange={(o) => !o && !save.isPending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Change outcome</DialogTitle>
          <DialogDescription>
            {activityId ? "Picked the wrong one? Your new pick replaces it everywhere, Zoho included." : "How did this call go?"}
          </DialogDescription>
        </DialogHeader>
        {!picked ? (
          outcomes.isPending ? (
            <Spinner label="Loading outcomes" />
          ) : (
            <OutcomeButtons
              items={outcomes.items}
              value={save.isPending ? (save.variables?.o.id ?? null) : (currentOutcomeId ?? null)}
              disabled={save.isPending}
              onPick={choose}
            />
          )
        ) : (
          <div className="space-y-3">
            <p className="flex items-center gap-2 text-sm font-medium">
              <span aria-hidden className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: picked.color }} />
              {prompt ? `${picked.label}: ${prompt.toLowerCase()}?` : `${picked.label}: this removes the contact from all call lists${picked.addToDnc ? " and marks the number do-not-call" : ""}.`}
            </p>
            {prompt ? (
              <WhenPicker picks={quickPicks(picked)} label={prompt} disabled={save.isPending} onPick={(iso) => save.mutate({ o: picked, followUpAt: iso })} />
            ) : (
              <Button variant="destructive" disabled={save.isPending} onClick={() => save.mutate({ o: picked })}>
                <Check /> {save.isPending ? "Saving…" : "Confirm & save"}
              </Button>
            )}
            <Button variant="link" className="px-0" disabled={save.isPending} onClick={() => setPicked(null)}>
              Back to outcomes
            </Button>
          </div>
        )}
        <FormError error={save.error} />
      </DialogContent>
    </Dialog>
  );
}

/** The newest logged outcome on a contact's history (the one its status shows), or null. */
export function latestOutcome(detail: ContactDetail) {
  for (const t of detail.timeline) if (t.kind === "activity" && t.type === "CALL" && t.outcome) return t;
  return null;
}

/** From the contacts list: change the contact's newest outcome (loads the contact first). */
export function ChangeLatestOutcome({ contactId, onClose }: { contactId: string; onClose: () => void }) {
  const detail = useQuery({ queryKey: ["contact", contactId], queryFn: () => api<ContactDetail>(`/api/contacts/${contactId}`) });
  const me = useMe();
  const a = detail.data ? latestOutcome(detail.data) : null;
  // A rep changes only their own outcomes (the server refuses the rest).
  const theirs = a && a.user.id !== me.id && !isManager(me.role) ? a : null;
  if (a && !theirs) return <ChangeOutcomeDialog contactId={contactId} activityId={a.id} currentOutcomeId={a.outcomeId ?? null} onClose={onClose} />;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Change outcome</DialogTitle>
          <DialogDescription>
            {detail.isPending ? "Loading…"
            : theirs ? `This outcome was logged by ${personName(theirs.user)}. Only they or a manager can change it.`
            : "No call outcome is logged for this contact yet."}
          </DialogDescription>
        </DialogHeader>
        {detail.isPending && <Spinner label="Loading" />}
        <FormError error={detail.error} />
      </DialogContent>
    </Dialog>
  );
}
