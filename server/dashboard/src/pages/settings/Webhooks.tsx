import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, MoreHorizontal, RotateCw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "../../api";
import { formatShortWhen } from "../../format";
import { ErrorBox, FormError, Hint, Spinner } from "../../ui";
import { CopyBox } from "./LeadSources";

export interface WebhookDto {
  id: string;
  apiKeyId: string;
  url: string;
  events: string[];
  secretHint: string;
  enabled: boolean;
  paused: boolean;
  failuresInARow: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  last24h: Partial<Record<"DELIVERED" | "FAILED" | "PENDING" | "SENDING", number>>;
}
export interface EventDef {
  type: string;
  label: string;
  scope: string;
}
export interface WebhookList {
  items: WebhookDto[];
  events: EventDef[];
}
interface Delivery {
  id: string;
  eventId: string;
  type: string;
  status: "PENDING" | "SENDING" | "DELIVERED" | "FAILED";
  attempts: number;
  nextAttemptAt: string | null;
  lastStatus: number | null;
  lastError: string | null;
  durationMs: number | null;
  createdAt: string;
}

export const useWebhooks = () => useQuery({ queryKey: ["webhooks"], queryFn: () => api<WebhookList>("/api/webhooks") });

/** The webhooks of one app, under its row in Connected apps. */
export function AppWebhooks({ items, events, revoked = false }: { items: WebhookDto[]; events: EventDef[]; revoked?: boolean }) {
  const qc = useQueryClient();
  const [log, setLog] = useState<WebhookDto | null>(null);
  const [secret, setSecret] = useState<{ url: string; secret: string } | null>(null);
  const [confirm, setConfirm] = useState<{ w: WebhookDto; kind: "secret" | "remove" } | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["webhooks"] });
  const act = useMutation({
    mutationFn: async ({ w, kind }: { w: WebhookDto; kind: "test" | "on" | "off" | "secret" | "remove" }) => {
      if (kind === "test") return api(`/api/webhooks/${w.id}/test`, { method: "POST", body: {} });
      if (kind === "secret") return api<{ secret: string }>(`/api/webhooks/${w.id}/secret`, { method: "POST", body: {} });
      if (kind === "remove") return api(`/api/webhooks/${w.id}`, { method: "DELETE" });
      return api(`/api/webhooks/${w.id}`, { method: "PATCH", body: { enabled: kind === "on" } });
    },
    onSuccess: (r, { w, kind }) => {
      setConfirm(null);
      if (kind === "test") toast.success("Test sent. Open Deliveries to see the answer.");
      if (kind === "secret") setSecret({ url: w.url, secret: (r as { secret: string }).secret });
      if (kind === "remove") toast.success("Webhook removed.");
      refresh();
    },
    onError: (e) => toast.error(e.message),
  });
  const label = (t: string) => events.find((e) => e.type === t)?.label ?? t;
  if (!items.length) return null;
  return (
    <ul className="mt-2 space-y-1.5">
      {items.map((w) => {
        const sent = w.last24h.DELIVERED ?? 0;
        const failed = w.last24h.FAILED ?? 0;
        return (
          <li key={w.id} className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/30 px-2.5 py-1.5 text-xs">
            <span className="font-medium text-foreground">Live updates</span>
            {revoked ? (
              <Badge variant="gray">Stopped (app revoked)</Badge>
            ) : w.paused ? (
              <Badge variant="danger">Paused after {w.failuresInARow} failures</Badge>
            ) : !w.enabled ? (
              <Badge variant="gray">Off</Badge>
            ) : w.failuresInARow > 0 ? (
              <Badge variant="warning">Failing</Badge>
            ) : (
              <Badge variant="success">On</Badge>
            )}
            <span className="min-w-0 break-all font-mono text-muted-foreground">{w.url}</span>
            <span className="w-full text-muted-foreground">
              {w.events.map(label).join(" · ")} · last 24 h: {sent} sent{failed ? `, ${failed} failed` : ""}
              {w.lastSuccessAt ? ` · last OK ${formatShortWhen(w.lastSuccessAt)}` : ""}
            </span>
            <div className="ml-auto flex gap-1">
              <Button size="sm" variant="outline" onClick={() => setLog({ ...w, enabled: w.enabled && !revoked })}>
                Deliveries
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon" aria-label={`Actions for webhook ${w.url}`}>
                    <MoreHorizontal aria-hidden />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {!revoked && (
                    <>
                      <DropdownMenuItem disabled={!w.enabled || w.paused} onSelect={() => act.mutate({ w, kind: "test" })}>
                        Send test
                      </DropdownMenuItem>
                      {w.enabled && !w.paused ? (
                        <DropdownMenuItem onSelect={() => act.mutate({ w, kind: "off" })}>Switch off</DropdownMenuItem>
                      ) : (
                        <DropdownMenuItem onSelect={() => act.mutate({ w, kind: "on" })}>Switch on</DropdownMenuItem>
                      )}
                      <DropdownMenuItem onSelect={() => setConfirm({ w, kind: "secret" })}>New signing secret</DropdownMenuItem>
                    </>
                  )}
                  <DropdownMenuItem className="text-destructive" onSelect={() => setConfirm({ w, kind: "remove" })}>
                    Remove
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </li>
        );
      })}
      {log && <DeliveriesDialog w={log} onClose={() => setLog(null)} />}
      {confirm && (
        <AlertDialog open onOpenChange={(o) => !o && setConfirm(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{confirm.kind === "remove" ? "Remove this webhook?" : "Make a new signing secret?"}</AlertDialogTitle>
              <AlertDialogDescription>
                {confirm.kind === "remove"
                  ? (
                    <>
                      Updates stop going to <span className="break-all font-mono text-xs">{confirm.w.url}</span> at once, and updates not sent yet are dropped. The
                      app can be given live updates again later.
                    </>
                  )
                  : "The current secret stops working at once. Until the app has the new one, it will refuse the updates it gets."}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <FormError error={act.error} />
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <Button variant={confirm.kind === "remove" ? "destructive" : "default"} disabled={act.isPending} onClick={() => act.mutate(confirm)}>
                {confirm.kind === "remove" ? "Remove" : "Make new secret"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {secret && <SecretDialog url={secret.url} secret={secret.secret} onClose={() => setSecret(null)} />}
    </ul>
  );
}

export function SecretDialog({ url, secret, onClose }: { url: string; secret: string; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(40rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>Signing secret</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <Alert variant="warning">
            <KeyRound />
            <AlertDescription>Copy it now. It is shown only once.</AlertDescription>
          </Alert>
          <CopyBox label={`For ${url}`} value={secret} />
          <Hint>The app checks the X-UIC-Signature header with it, so it knows each update really came from here. How: API docs, Live updates.</Hint>
        </div>
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Add a webhook to one app: its URL and the events it gets (only those its permissions allow). */
export function WebhookDialog({ keyId, appName, scopes, events, onClose }: { keyId: string; appName: string; scopes: string[]; events: EventDef[]; onClose: () => void }) {
  const qc = useQueryClient();
  const allowed = events.filter((e) => scopes.includes(e.scope));
  const [url, setUrl] = useState("");
  const [picked, setPicked] = useState<string[]>(allowed.map((e) => e.type));
  const [secret, setSecret] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => api<{ secret: string }>(`/api/api-keys/${keyId}/webhooks`, { method: "POST", body: { url: url.trim(), events: picked } }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["webhooks"] });
      setSecret(r.secret);
    },
  });
  if (secret) return <SecretDialog url={url.trim()} secret={secret} onClose={onClose} />;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(36rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>Live updates for {appName}</DialogTitle>
        </DialogHeader>
        {allowed.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            This app can't read anything, so there is nothing to send it. Edit the app and give it a read permission (calls, contacts or activity) first.
          </p>
        ) : (
          <form
            id="webhook-form"
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate();
            }}
          >
            <div>
              <Label htmlFor="wh-url">Send updates to</Label>
              <Input id="wh-url" className="mt-1" type="url" required placeholder="https://your-app.example.com/uic" value={url} onChange={(e) => setUrl(e.target.value)} />
              <Hint>The app's address for updates (its developer gives it to you). Must start with https://.</Hint>
            </div>
            <fieldset>
              <legend className="text-sm font-medium">When</legend>
              <div className="mt-1.5 space-y-1.5">
                {allowed.map((e) => (
                  <label key={e.type} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={picked.includes(e.type)}
                      onCheckedChange={(v) => setPicked((p) => (v === true ? [...p, e.type] : p.filter((x) => x !== e.type)))}
                    />
                    {e.label}
                  </label>
                ))}
              </div>
            </fieldset>
            <FormError error={save.error} />
          </form>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {allowed.length > 0 && (
            <Button type="submit" form="webhook-form" disabled={save.isPending || !url.trim() || !picked.length}>
              Add
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const STATUS: Record<Delivery["status"], { text: string; variant: "success" | "danger" | "warning" | "gray" }> = {
  DELIVERED: { text: "Delivered", variant: "success" },
  FAILED: { text: "Failed", variant: "danger" },
  PENDING: { text: "Waiting", variant: "warning" },
  SENDING: { text: "Sending", variant: "gray" },
};

function DeliveriesDialog({ w, onClose }: { w: WebhookDto; onClose: () => void }) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["webhook-deliveries", w.id], queryFn: () => api<{ items: Delivery[] }>(`/api/webhooks/${w.id}/deliveries`), refetchInterval: 5_000 });
  const resend = useMutation({
    mutationFn: (id: string) => api(`/api/webhook-deliveries/${id}/resend`, { method: "POST", body: {} }),
    onSuccess: () => {
      toast.success("Sending again.");
      void qc.invalidateQueries({ queryKey: ["webhook-deliveries", w.id] });
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(44rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>Deliveries</DialogTitle>
        </DialogHeader>
        <p className="break-all font-mono text-xs text-muted-foreground">{w.url}</p>
        {list.isPending ? (
          <Spinner label="Loading deliveries" />
        ) : list.isError ? (
          <ErrorBox error={list.error} onRetry={() => void list.refetch()} />
        ) : list.data.items.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Nothing sent yet. Use Send test, or wait for the next update.</p>
        ) : (
          <ul className="max-h-[60vh] divide-y overflow-auto text-sm">
            {list.data.items.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-2 py-2">
                <Badge variant={STATUS[d.status].variant}>{STATUS[d.status].text}</Badge>
                <span className="font-mono text-xs">{d.type}</span>
                <span className="text-xs text-muted-foreground">{formatShortWhen(d.createdAt)}</span>
                <span className="text-xs text-muted-foreground">
                  {d.attempts} {d.attempts === 1 ? "try" : "tries"}
                  {d.lastStatus ? ` · answered ${d.lastStatus}` : ""}
                  {d.durationMs != null ? ` · ${d.durationMs} ms` : ""}
                  {d.nextAttemptAt ? ` · next try ${formatShortWhen(d.nextAttemptAt)}` : ""}
                </span>
                {d.status !== "SENDING" && w.enabled && !w.paused && (
                  <Button size="sm" variant="ghost" className="ml-auto" disabled={resend.isPending} onClick={() => resend.mutate(d.id)}>
                    <RotateCw aria-hidden />
                    Resend
                  </Button>
                )}
                {d.lastError && <span className="w-full break-all text-xs text-destructive">{d.lastError}</span>}
              </li>
            ))}
          </ul>
        )}
        <DialogFooter>
          <Button onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
