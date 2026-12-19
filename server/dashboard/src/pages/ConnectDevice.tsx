import { useMutation } from "@tanstack/react-query";
import { CheckCircle2, KeyRound, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { api } from "../api";
import { useMe } from "../App";
import { FormError, Hint } from "../ui";

interface Check {
  userCode: string;
  appName: string;
  scopes: { scope: string; label: string }[];
  webhook: { url: string; events: { type: string; label: string }[] } | null;
  needsLeadSource: boolean;
  leadSources: { id: string; name: string }[];
}

/**
 * Connect by code (/connect/device): an app without a browser shows a code like BCDF-GHJK; an admin types it here and
 * approves, and the app (polling /v1/connect/token) gets its key. Server: src/routes/connect.ts.
 */
export function ConnectDevicePage() {
  const me = useMe();
  const [code, setCode] = useState(() => new URLSearchParams(window.location.search).get("code") ?? "");
  const [source, setSource] = useState("");
  const [done, setDone] = useState<"approved" | "denied" | null>(null);
  const check = useMutation({ mutationFn: (c: string) => api<Check>("/api/connect/device/check", { method: "POST", body: { user_code: c } }) });
  const answer = useMutation({
    mutationFn: (kind: "approve" | "deny") =>
      api(`/api/connect/device/${kind}`, { method: "POST", body: kind === "approve" ? { user_code: check.data!.userCode, leadSourceId: source || null } : { user_code: check.data!.userCode } }),
    onSuccess: (_r, kind) => setDone(kind === "approve" ? "approved" : "denied"),
  });
  const c = check.data;

  return (
    <div className="mx-auto max-w-lg p-4 pt-10">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <KeyRound aria-hidden className="size-5" />
            Connect an app with a code
          </CardTitle>
          <CardDescription>
            {me.role === "ADMIN" ? "Type the code the app is showing." : "Only an admin can connect apps. Ask an admin to open this page."}
          </CardDescription>
        </CardHeader>
        {me.role === "ADMIN" && (
          <CardContent className="space-y-4">
            {done ? (
              <p className="flex items-center gap-2 text-sm">
                <CheckCircle2 aria-hidden className="size-5 text-success" />
                {done === "approved" ? `${c?.appName} is connected. It gets its key in a few seconds; you can close this page.` : `${c?.appName} was not allowed.`}
              </p>
            ) : !c ? (
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (code.trim()) check.mutate(code);
                }}
              >
                <div>
                  <Label htmlFor="device-code">Code</Label>
                  <Input
                    id="device-code"
                    className="mt-1 font-mono text-lg tracking-widest uppercase"
                    autoComplete="off"
                    autoFocus
                    maxLength={20}
                    placeholder="BCDF-GHJK"
                    value={code}
                    onChange={(e) => {
                      setCode(e.target.value);
                      if (check.isError) check.reset();
                    }}
                  />
                </div>
                <FormError error={check.error} />
                <div className="flex justify-end">
                  <Button type="submit" disabled={!code.trim() || check.isPending}>
                    Continue
                  </Button>
                </div>
              </form>
            ) : (
              <>
                <p className="text-sm">
                  <b>{c.appName}</b> (code <span className="font-mono">{c.userCode}</span>) wants to connect to the dialer.
                </p>
                <div>
                  <p className="text-sm font-medium">It will be able to</p>
                  <ul className="mt-1.5 space-y-1 text-sm">
                    {c.scopes.map((s) => (
                      <li key={s.scope} className="flex items-center gap-2">
                        <ShieldCheck aria-hidden className="size-4 text-success" />
                        {s.label}
                      </li>
                    ))}
                  </ul>
                </div>
                {c.webhook && (
                  <div className="text-sm">
                    <p className="font-medium">It will get live updates</p>
                    <p className="text-muted-foreground">{c.webhook.events.map((e) => e.label).join(" · ")}</p>
                    <p className="break-all font-mono text-xs text-muted-foreground">to {c.webhook.url}</p>
                  </div>
                )}
                {c.needsLeadSource && (
                  <div>
                    <Label htmlFor="device-source">New leads go through</Label>
                    <NativeSelect id="device-source" className="mt-1" value={source} onChange={(e) => setSource(e.target.value)}>
                      <option value="">Pick a lead source</option>
                      {c.leadSources.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </NativeSelect>
                  </div>
                )}
                <Hint>Only approve a code you got from the app yourself. You can revoke it any time in Settings, API &amp; apps.</Hint>
                <FormError error={answer.error} />
                <div className="flex justify-end gap-2">
                  <Button variant="outline" disabled={answer.isPending} onClick={() => answer.mutate("deny")}>
                    Don't allow
                  </Button>
                  <Button disabled={answer.isPending || (c.needsLeadSource && !source)} onClick={() => answer.mutate("approve")}>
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
