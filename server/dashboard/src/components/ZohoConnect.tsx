import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { api } from "../api";
import { ErrorBox, Spinner } from "../ui";

export interface ZohoStatus {
  available: boolean;
  connected: boolean;
  zohoEmail: string | null;
  zohoName: string | null;
  connectedAt: string | null;
  needsReconnect: boolean;
  lastError: string | null;
  /** Their leads whose changes wait for this sign-in (older servers leave it out). */
  waiting?: number;
  /** Their calls waiting for this sign-in. */
  waitingCalls?: number;
}
const ME_KEY = ["me", "zoho"] as const;

/** Full-page navigation: the server sends the browser to Zoho and back. */
const connect = () => {
  window.location.href = "/auth/zoho";
};

/** " 18 of your calls and 3 of your leads are waiting to go to Zoho until you do." (empty when nothing waits) */
export function waitingText(calls: number, leads: number): string {
  const parts = [calls ? `${calls} of your calls` : "", leads ? `${leads} of your leads` : ""].filter(Boolean);
  if (!parts.length) return "";
  const one = parts.length === 1 && calls + leads === 1;
  return ` ${parts.join(" and ")} ${one ? "is" : "are"} waiting to go to Zoho until you do.`;
}

/** Every signed-in user who hasn't connected their own Zoho sees this until they do. */
export function ZohoConnectBanner() {
  const q = useQuery({ queryKey: ME_KEY, queryFn: () => api<ZohoStatus>("/api/me/zoho"), staleTime: 5 * 60_000 });
  const d = q.data;
  if (!d?.available || d.connected) return null;
  return (
    <Alert variant={d.needsReconnect ? "destructive" : "default"} role="status" className="mb-4">
      {d.needsReconnect ? <TriangleAlert /> : <Link2 />}
      <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 break-words">
          {d.needsReconnect
            ? "Zoho stopped accepting your sign-in. Connect Zoho again so your calls are logged under your name."
            : "Connect your Zoho account once, so the calls you make are logged in Zoho under your own name."}
          {/* Lead changes are only ever sent as the lead's owner: until they connect, they wait. */}
          {waitingText(d.waitingCalls ?? 0, d.waiting ?? 0)}
        </span>
        <Button size="sm" onClick={connect}>
          Connect Zoho
        </Button>
      </AlertDescription>
    </Alert>
  );
}

interface Connections {
  available: boolean;
  users: {
    id: string;
    name: string | null;
    email: string;
    role: string;
    connected: boolean;
    needsReconnect: boolean;
    zohoEmail: string | null;
    connectedAt: string | null;
    lastUsedAt: string | null;
    lastError: string | null;
  }[];
}

/** Settings > Zoho CRM: the admin's own connection and who else has connected. */
export function ZohoConnectionsCard() {
  const qc = useQueryClient();
  const mine = useQuery({ queryKey: ME_KEY, queryFn: () => api<ZohoStatus>("/api/me/zoho") });
  const all = useQuery({ queryKey: ["admin-settings", "crm-connections"], queryFn: () => api<Connections>("/api/settings/crm/connections") });
  const disconnect = useMutation({
    mutationFn: () => api<ZohoStatus>("/api/me/zoho", { method: "DELETE" }),
    onSuccess: (d) => {
      qc.setQueryData(ME_KEY, d);
      void qc.invalidateQueries({ queryKey: ["admin-settings", "crm-connections"] });
    },
    onError: (e: Error) => toast.error(e.message || "Something went wrong. Reload the page and try again."),
  });
  const users = all.data?.users ?? [];
  const done = users.filter((u) => u.connected).length;
  return (
    <Card className="p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Reps' own Zoho sign-in</h2>
        {mine.data?.connected ? (
          <Button variant="outline" size="sm" disabled={disconnect.isPending} onClick={() => disconnect.mutate()}>
            Disconnect my Zoho
          </Button>
        ) : (
          <Button size="sm" disabled={!all.data?.available} onClick={connect}>
            Connect my Zoho
          </Button>
        )}
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        Each person connects their own Zoho once (from the phone app or here). Their calls are then created in Zoho by them, not by the shared
        account. Until they connect, or if Zoho stops accepting their sign-in, their calls still go to Zoho with the shared account.
      </p>
      {all.isPending ? (
        <Spinner label="Loading" />
      ) : all.isError ? (
        <ErrorBox error={all.error} onRetry={() => void all.refetch()} />
      ) : !all.data.available ? (
        <p className="mt-2 text-sm text-muted-foreground">
          Not set up on this server yet: add ZOHO_OAUTH_CLIENT_ID and ZOHO_OAUTH_CLIENT_SECRET (docs/zoho-crm-setup.md).
        </p>
      ) : (
        <>
          <p className="mt-3 text-sm font-medium">
            {done} of {users.length} connected
          </p>
          <ul className="mt-2 divide-y text-sm">
            {users.map((u) => (
              <li key={u.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="min-w-0 break-words">
                  {u.name ?? u.email}
                  {u.zohoEmail && u.zohoEmail.toLowerCase() !== u.email.toLowerCase() ? ` (${u.zohoEmail})` : ""}
                </span>
                <span className={u.connected ? "text-green-700" : u.needsReconnect ? "text-destructive" : "text-muted-foreground"} title={u.lastError ?? undefined}>
                  {u.connected
                    ? `Connected${u.lastUsedAt ? `, last call ${new Date(u.lastUsedAt).toLocaleDateString()}` : ""}`
                    : u.needsReconnect
                      ? "Needs to connect again"
                      : "Not connected"}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}
