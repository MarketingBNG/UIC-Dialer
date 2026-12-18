import { Activity, Building2, ChevronRight, ClipboardList, PhoneOff, ReceiptText, ScrollText, Settings, UserCog, Users, type LucideIcon } from "lucide-react";
import { Link } from "react-router";
import { Card } from "@/components/ui/card";
import { useMe } from "../App";
import { canOpen, type PageKey } from "../api";
import { PageHeader } from "../ui";

interface AdminLink {
  page?: PageKey;
  to: string;
  label: string;
  text: string;
  icon: LucideIcon;
}

/** One place for everything that isn't calling: managers and admins reach their tools from here. */
export function AdminPage() {
  const me = useMe();
  const links: AdminLink[] = [
    { page: "lists", to: "/lists", label: "Call lists", text: "Create lists, assign reps, see progress and results.", icon: ClipboardList },
    { page: "team", to: "/team", label: "Team", text: "Calls, talk time and targets for each rep.", icon: Users },
    { page: "health", to: "/health", label: "Sync health", text: "Are phones uploading and transcripts coming in?", icon: Activity },
    { page: "users", to: "/users", label: "Users", text: "People, roles, teams and phones.", icon: UserCog },
  ];
  // Managers see only Do not call (and Targets once App.tsx routes it for them); reps have no settings.
  if (me.role === "MANAGER") links.push({ to: "/settings/dnc", label: "Do not call", text: "Numbers nobody should call.", icon: PhoneOff });
  // Admin pages, or any of them an admin turned on for this person (Users > Edit > Pages).
  links.push(
      { page: "departments", to: "/departments", label: "Departments", text: "Drag people into departments; heads see only their department.", icon: Building2 },
      { page: "settings", to: "/settings", label: "Settings", text: "Calling, leads & numbers, privacy.", icon: Settings },
      { page: "audit", to: "/audit", label: "Audit log", text: "Who played, downloaded or changed what.", icon: ScrollText },
      { page: "spending", to: "/spending", label: "Spending", text: "What calls cost each month: Claude by feature, Fireflies minutes.", icon: ReceiptText },
    );
  const shown = links.filter((l) => !l.page || canOpen(me, l.page));
  return (
    <>
      <PageHeader title="Admin" subtitle="Manage lists, people and settings. Pick an area to open it." />
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {shown.map((l) => (
          <li key={l.to}>
            <Link to={l.to} className="group block h-full rounded-xl outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
              <Card className="flex h-full items-start gap-3 p-4 transition-colors group-hover:border-primary">
                <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-lg bg-secondary text-secondary-foreground">
                  <l.icon className="size-5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="font-semibold text-foreground">{l.label}</span>
                  <span className="mt-1 block text-sm text-muted-foreground">{l.text}</span>
                </span>
                <ChevronRight aria-hidden className="mt-2 size-4 shrink-0 text-muted-foreground group-hover:text-primary" />
              </Card>
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}
