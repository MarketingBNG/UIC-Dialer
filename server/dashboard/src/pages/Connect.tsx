import { useMutation, useQuery } from "@tanstack/react-query";
import { Plug, ShieldCheck } from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { api } from "../api";
import { useMe } from "../App";
import { ErrorBox, FormError, Hint, Spinner } from "../ui";

interface Check {
  appName: string;
  scopes: { scope: string; label: string }[];
  redirectHost: string;
  redirectUri: string;
  state: string | null;
  webhook: { url: string; events: { type: string; label: string }[] } | null;
  needsLeadSource: boolean;
  leadSources: { id: string; name: string }[];
}

/**
 * One-click connect (/connect?app_name=…&scopes=…&redirect_uri=…&state=…): another app asks to connect, an admin
 * approves, and we send them back to the app with a code it swaps for its key (server: src/routes/connect.ts).
 */
export function ConnectPage() {
  const me = useMe();
  const request = useMemo(() => Object.fromEntries(new URLSearchParams(window.location.search)), []);
  const check = useQuery({
    queryKey: ["connect-check", request],
    queryFn: () => api<Check>("/api/connect/check", { method: "POST", body: request }),
    enabled: me.role === "ADMIN",
    retry: false,
  });
  const [source, setSource] = useState("");
  const approve = useMutation({
    mutationFn: () => api<{ redirect: string }>("/api/connect/approve", { method: "POST", body: { request, leadSourceId: source || null } }),
    onSuccess: (r) => window.location.assign(r.redirect),
  });
  const deny = (c: Check) => {
    const u = new URL(c.redirectUri);
    u.searchParams.set("error", "access_denied");
    if (c.state !== null) u.searchParams.set("state", c.state);
    window.location.assign(u.toString());
  };

  return (
    <div className="mx-auto max-w-lg p-4 pt-10">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Plug aria-hidden className="size-5" />
            Connect an app
          </CardTitle>
          {me.role !== "ADMIN" && <CardDescription>Only an admin can connect apps. Ask an admin to open this link.</CardDescription>}
        </CardHeader>
        {me.role === "ADMIN" && (
          <CardContent className="space-y-4">
            {check.isPending ? (
              <Spinner label="Checking the app's request" />
            ) : check.isError ? (
              <ErrorBox error={check.error} />
            ) : (
              <>
                <p className="text-sm">
                  <b>{check.data.appName}</b> wants to connect to the dialer. You'll go back to <b>{check.data.redirectHost}</b> after you choose.
                </p>
                <div>
                  <p className="text-sm font-medium">It will be able to</p>
                  <ul className="mt-1.5 space-y-1 text-sm">
                    {check.data.scopes.map((s) => (
                      <li key={s.scope} className="flex items-center gap-2">
                        <ShieldCheck aria-hidden className="size-4 text-success" />
                        {s.label}
                      </li>
                    ))}
                  </ul>
                </div>
                {check.data.webhook && (
                  <div className="text-sm">
                    <p className="font-medium">It will get live updates</p>
                    <p className="text-muted-foreground">{check.data.webhook.events.map((e) => e.label).join(" · ")}</p>
                    <p className="break-all font-mono text-xs text-muted-foreground">to {check.data.webhook.url}</p>
                  </div>
                )}
                {check.data.needsLeadSource && (
                  <div>
                    <Label htmlFor="connect-source">New leads go through</Label>
                    <NativeSelect id="connect-source" className="mt-1" value={source} onChange={(e) => setSource(e.target.value)}>
                      <option value="">Pick a lead source</option>
                      {check.data.leadSources.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </NativeSelect>
                    {check.data.leadSources.length === 0 && <Hint>No lead source is switched on. Add one in Settings, Lead sources first.</Hint>}
                  </div>
                )}
                <Hint>You can see, change or revoke it any time in Settings, API &amp; apps.</Hint>
                <FormError error={approve.error} />
                <div className="flex justify-end gap-2">
                  <Button variant="outline" onClick={() => deny(check.data)} disabled={approve.isPending}>
                    Don't allow
                  </Button>
                  <Button onClick={() => approve.mutate()} disabled={approve.isPending || approve.isSuccess || (check.data.needsLeadSource && !source)}>
                    Approve
                  </Button>
                </div>
              </>
            )}
          </CardContent>
        )}
      </Card>
    </div>
  );
}
