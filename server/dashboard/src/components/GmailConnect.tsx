import { useQuery } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { api } from "../api";
import { ErrorBox, Spinner } from "../ui";

export interface GmailStatus {
  available: boolean;
  wanted: boolean;
  connected: boolean;
  email: string | null;
  connectedAt: string | null;
  lastSyncAt: string | null;
  needsReconnect: boolean;
}

const useGmail = () => useQuery({ queryKey: ["me", "gmail"], queryFn: () => api<GmailStatus>("/api/me/gmail"), staleTime: 5 * 60_000 });
/** Full-page trip to Google and back. */
const connect = () => {
  window.location.href = "/auth/gmail";
};

/** In the app shell only when a connected Gmail stopped working; connecting it the first time is in Connections. */
export function GmailReconnectBanner() {
  const d = useGmail().data;
  if (!d?.available || d.connected || !d.needsReconnect) return null;
  return (
    <Alert variant="destructive" role="status" className="mb-4">
      <TriangleAlert />
      <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 break-words">Google stopped accepting your Gmail sign-in. Connect Gmail again.</span>
        <Button size="sm" onClick={connect}>
          Connect Gmail
        </Button>
      </AlertDescription>
    </Alert>
  );
}

/** Connections (Settings for admins, the menu for everyone else): the signed-in person's own Gmail. */
export function GmailCard() {
  const q = useGmail();
  const d = q.data;
  return (
    <Card className="block space-y-2 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Your work Gmail</h2>
        {d?.available && !d.connected && (
          <Button size="sm" onClick={connect}>
            Connect Gmail
          </Button>
        )}
      </div>
      {q.isPending ? (
        <Spinner label="Loading" />
      ) : q.isError || !d ? (
        <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <p className="text-sm text-muted-foreground">
          {!d.available
            ? "Gmail sign-in isn't set up on this server yet."
            : d.connected
              ? `Connected${d.email ? ` as ${d.email}` : ""}. Your email replies show next to your calls.`
              : d.needsReconnect
                ? "Google stopped accepting your Gmail sign-in. Connect Gmail again."
                : "Connect it once, so your email replies show next to your calls. UIC Dialer sees who, when and the subject, never what the mail says."}
        </p>
      )}
    </Card>
  );
}
