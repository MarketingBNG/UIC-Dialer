import { useQuery } from "@tanstack/react-query";
import { Mail, TriangleAlert } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { api } from "../api";

export interface GmailStatus {
  available: boolean;
  wanted: boolean;
  connected: boolean;
  email: string | null;
  connectedAt: string | null;
  lastSyncAt: string | null;
  needsReconnect: boolean;
}

/** Shown to reps watched on the Performance page until they connect their Gmail (full-page trip to Google and back). */
export function GmailConnectBanner() {
  const q = useQuery({ queryKey: ["me", "gmail"], queryFn: () => api<GmailStatus>("/api/me/gmail"), staleTime: 5 * 60_000 });
  const d = q.data;
  if (!d?.available || !d.wanted || d.connected) return null;
  return (
    <Alert variant={d.needsReconnect ? "destructive" : "default"} role="status" className="mb-4">
      {d.needsReconnect ? <TriangleAlert /> : <Mail />}
      <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 break-words">
          {d.needsReconnect
            ? "Google stopped accepting your Gmail sign-in. Connect Gmail again."
            : "Connect your work Gmail once, so your email replies show next to your calls. UIC Dialer sees who, when and the subject, never what the mail says."}
        </span>
        <Button size="sm" onClick={() => (window.location.href = "/auth/gmail")}>
          Connect Gmail
        </Button>
      </AlertDescription>
    </Alert>
  );
}
