import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Home, Link2, ListChecks, Phone, Smartphone, Users, XCircle } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tip, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api, type CallPage, type PhoneStatus } from "../api";
import { useMe } from "../App";
import { useDialer } from "../dialer";
import { ago, DIRECTION_LABEL } from "../format";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/** Exposed by the Windows app (desktop/src/preload.js); absent in a normal browser. */
interface UicDesktop {
  phoneLinkStatus: () => Promise<{ installed: boolean } | null>;
  openPhoneLink: () => Promise<boolean>;
}
const desktop = (): UicDesktop | undefined => (window as unknown as { uicDesktop?: UicDesktop }).uicDesktop;

const STEPS = [
  "Open Phone Link on this PC (button below) and choose Android.",
  "On your work phone, install \"Link to Windows\" and scan the QR code shown on the PC.",
  "In Phone Link, open Calls and allow it. Turn on Bluetooth on both, and accept the pairing prompt.",
  "In the UIC Dialer app on your phone: Settings → Calls from PC → turn on \"Dial from my laptop\".",
  "Test it: press Call on any contact here. Your phone dials, and you talk through the PC.",
];

/** "2m ago" style, for the status card. */
function shortAgo(iso: string, now = Date.now()) {
  const m = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  if (m < 24 * 60) return `${Math.floor(m / 60)}h ago`;
  return new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}

/** One line of the card; amber when something needs fixing. */
function Row({ label, value, ok }: { label: string; value: string; ok: boolean }) {
  return (
    <span className="flex items-center gap-2">
      <span aria-hidden className={`size-2 shrink-0 rounded-full ${ok ? "bg-success" : "bg-warning"}`} />
      <span className="text-muted-foreground">{label}:</span>
      <span className={`truncate font-medium ${ok ? "text-foreground" : "text-warning-text"}`}>{value}</span>
    </span>
  );
}

const SHORTCUTS = [
  { to: "/", label: "Today", icon: Home },
  { to: "/calls", label: "Calls", icon: Phone },
  { to: "/contacts", label: "Contacts", icon: Users },
  { to: "/lists", label: "Call lists", icon: ListChecks },
];

/** Connected view: the phone, its status, shortcuts and the rep's last few calls with call-back. */
function ConnectedPhone({ model, online, phoneLink, onClose, onHelp, openPhoneLink }: {
  model: string | null; online: boolean; phoneLink: boolean | null;
  onClose: () => void; onHelp: () => void; openPhoneLink?: () => void;
}) {
  const me = useMe();
  const dialer = useDialer();
  const navigate = useNavigate();
  const recent = useQuery({
    queryKey: ["my-recent-calls", me.id],
    queryFn: () => api<CallPage>(`/api/calls?userId=${encodeURIComponent(me.id)}&limit=3`),
    staleTime: 30_000,
  });
  const go = (to: string) => { onClose(); void navigate(to); };
  return (
    <div className="flex flex-col gap-5">
      <DialogTitle className="sr-only">Your phone</DialogTitle>
      <DialogDescription className="sr-only">Connected. Calls dial on your phone.</DialogDescription>
      <div className="flex flex-col items-center gap-2 pt-2">
        <div aria-hidden className="flex h-24 w-12 items-end justify-center rounded-xl border-4 border-foreground/80 bg-gradient-to-b from-sky-400 to-blue-700 pb-1">
          <span className="h-0.5 w-4 rounded-full bg-white/60" />
        </div>
        <p className="text-lg font-semibold">{model ?? "Your phone"}</p>
        <div className="flex items-center gap-3 text-sm text-muted-foreground">
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="flex items-center gap-1">
                <CheckCircle2 className="size-4 text-success-text" /> Connected
              </span>
            </TooltipTrigger>
            <TooltipContent>Calls from this PC dial on your phone</TooltipContent>
          </Tooltip>
          <span className="flex items-center gap-1">
            <span aria-hidden className={`size-2 rounded-full ${online ? "bg-success" : "bg-warning"}`} />
            {online ? "Online" : "Offline"}
          </span>
          {phoneLink !== null && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="flex items-center gap-1">
                  <Link2 className={`size-4 ${phoneLink ? "text-success-text" : "text-warning-text"}`} /> Phone Link
                </span>
              </TooltipTrigger>
              <TooltipContent>{phoneLink ? "Phone Link installed" : "Phone Link not installed"}</TooltipContent>
            </Tooltip>
          )}
        </div>
      </div>
      <nav className="flex flex-col">
        {SHORTCUTS.map(({ to, label, icon: Icon }) => (
          <Button key={to} variant="ghost" onClick={() => go(to)} className="justify-start gap-3 px-2 font-normal">
            <Icon className="size-4 text-muted-foreground" /> {label}
          </Button>
        ))}
        {openPhoneLink && (
          <Button variant="ghost" onClick={openPhoneLink} className="justify-start gap-3 px-2 font-normal">
            <Link2 className="size-4 text-muted-foreground" /> Open Phone Link
          </Button>
        )}
      </nav>
      <div className="flex flex-col gap-1">
        <p className="px-2 text-sm font-semibold">Recent</p>
        {recent.isLoading && <Skeleton className="h-24 w-full" />}
        {recent.data?.items.length === 0 && <p className="px-2 text-sm text-muted-foreground">No calls yet.</p>}
        {recent.data?.items.map((c) => {
          const num = c.phoneE164 ?? c.phoneRaw;
          return (
            <div key={c.id} className="flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-muted">
              <Button variant="ghost" onClick={() => go(`/calls/${c.id}`)} className="h-auto min-h-0 min-w-0 flex-1 flex-col items-start gap-0 whitespace-normal p-0 text-left font-normal hover:bg-transparent">
                <span className="w-full truncate text-sm font-medium">{c.contactName || c.lead?.name || num || "Unknown"}</span>
                <span className="text-xs text-muted-foreground">{DIRECTION_LABEL[c.direction]} · {ago(c.startedAt)}</span>
              </Button>
              {num && (
                <Button size="icon" variant="ghost" aria-label={`Call ${num}`} onClick={() => { onClose(); void dialer.call(num, c.contactName ?? undefined); }}>
                  <Phone className="size-4" />
                </Button>
              )}
            </div>
          );
        })}
      </div>
      <Button variant="link" size="sm" onClick={onHelp} className="self-center text-xs text-muted-foreground">
        Setup help
      </Button>
    </div>
  );
}

/**
 * Sidebar status card: the rep's phone heartbeat, whether it takes laptop calls, and (in the Windows app)
 * whether Phone Link is installed. Clicking opens the Phone Link setup steps.
 * Windows doesn't say whether a phone is paired, so we only check Phone Link is installed.
 */
export function PhoneStatusCard() {
  const d = desktop();
  const [open, setOpen] = useState(false);
  const [showSteps, setShowSteps] = useState(false);
  const me = useQuery({ queryKey: ["me-phone"], queryFn: () => api<PhoneStatus>("/api/me/phone"), refetchInterval: 60_000 });
  const status = useQuery({
    queryKey: ["phone-link-status"],
    queryFn: async () => (await d!.phoneLinkStatus()) ?? { installed: false },
    enabled: !!d,
    refetchOnWindowFocus: true,
    staleTime: 60_000,
  });
  // Phones listening for laptop calls ("Dial from my laptop" on in the app).
  const phone = useQuery({
    queryKey: ["remote-dial-status"],
    queryFn: () => api<{ phones: number }>("/api/remote-dial/status"),
    refetchInterval: 30_000,
  });
  if (!me.data) return <Skeleton className="h-16 w-full" />;
  const p = me.data;
  const installed = status.data?.installed;
  const connected = (phone.data?.phones ?? 0) > 0;
  // Set up: phone listens for laptop calls, and (in the Windows app) Phone Link is installed.
  const ready = connected && (!d || installed === true);
  const phoneText =!p.lastSeenAt ? "Not signed in" : p.online ? `Online · seen ${shortAgo(p.lastSeenAt)}` : `Offline · ${shortAgo(p.lastSeenAt)}`;

  return (
    <>
      <Tip content={p.model ? `${p.model}${p.appVersion ? ` · app ${p.appVersion}` : ""} · calls use its SIM` : undefined}><Button
        variant="ghost"
        onClick={() => setOpen(true)}
        aria-label="Phone status. Open calling setup"
        className="h-auto w-full flex-col items-stretch gap-1 whitespace-normal rounded-lg bg-sidebar-accent px-3 py-2 text-left text-xs font-normal text-sidebar-accent-foreground hover:bg-sidebar-accent/80 focus-visible:ring-sidebar-ring"
      >
        <span className="flex items-center gap-2 font-medium text-foreground">
          <Smartphone aria-hidden className="size-4 shrink-0" />
          <span className="truncate">{p.model ?? "Your phone"}</span>
        </span>
        <span role="status" className="flex flex-col gap-0.5">
          <Row label="Phone" value={phoneText} ok={!!p.online} />
          {phone.data && <Row label="Dial from laptop" value={connected ? "On" : "Off"} ok={connected} />}
          {d && installed !== undefined && <Row label="Phone Link" value={installed ? "Ready" : "Install"} ok={installed} />}
        </span>
      </Button></Tip>
      <Dialog open={open} onOpenChange={setOpen}>
        {ready && !showSteps ? (
          <DialogContent className="max-w-sm">
            <ConnectedPhone model={p.model} online={!!p.online} phoneLink={d ? !!installed : null} onClose={() => setOpen(false)} onHelp={() => setShowSteps(true)} openPhoneLink={d ? () => void d.openPhoneLink() : undefined} />
          </DialogContent>
        ) : (
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{ready ? "Calling from this PC is ready" : "Call from this PC"}</DialogTitle>
            <DialogDescription>
              {ready
                ? "Your work phone dials, and Phone Link brings the call to this PC."
                : "Phone Link dials on your work phone and brings the call to this PC. Set it up once on each PC."}
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2 text-sm">
            {connected ? (
              <CheckCircle2 className="size-4 text-success-text" />
            ) : (
              <XCircle className="size-4 text-warning-text" />
            )}
            {connected ? "Your phone is connected: Call dials on it straight away." : "Your phone isn't connected yet (see step 4 below)."}
          </div>
          {d && <div className="flex items-center gap-2 text-sm">
            {installed ? (
              <>
                <CheckCircle2 className="size-4 text-success-text" /> Phone Link is installed
              </>
            ) : (
              <>
                <XCircle className="size-4 text-warning-text" /> Phone Link isn't installed. Get it free from the Microsoft Store (search "Phone Link").
              </>
            )}
          </div>}
          <ol className="list-decimal space-y-2 pl-5 text-sm">
            {STEPS.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          <p className="text-xs text-muted-foreground">
            Incoming calls: Phone Link shows Answer on this PC, and this app shows who is calling from your contacts.
          </p>
          <DialogFooter className="gap-2">
            {ready && (
              <Button variant="ghost" onClick={() => setShowSteps(false)}>
                Back
              </Button>
            )}
            {!d ? null : installed ? (
              <Button onClick={() => void d.openPhoneLink()}>Open Phone Link</Button>
            ) : (
              <Button variant="outline" onClick={() => void status.refetch()}>
                I've installed it
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
        )}
      </Dialog>
    </>
  );
}
