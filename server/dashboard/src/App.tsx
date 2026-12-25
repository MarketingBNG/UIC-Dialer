import { PhoneStatusCard } from "./components/PhoneLinkSetup";
import { ConnectPage } from "./pages/Connect";
import { ConnectDevicePage } from "./pages/ConnectDevice";
import { useKeyboardDial } from "./useKeyboardDial";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { useReducedMotion } from "motion/react";
import { animate } from "motion/mini";
import { BASE } from "@/lib/motion";
import type * as React from "react";
import { Download, Gauge, History, ListChecks, LogOut, PhoneCall, Plug, Settings2, Sparkles, Users, type LucideIcon } from "lucide-react";
import { toast } from "sonner";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import { Link, NavLink, Navigate, Route, Routes, useLocation, useParams } from "react-router";
import { ApiError, api, canOpen, fetchMe, isManager, type Me } from "./api";
import { FirefliesBanner } from "./components/Fireflies";
import { ZohoConnectBanner } from "./components/ZohoConnect";
import { QuickSearch, QuickSearchButton, useQuickSearchShortcut } from "./components/QuickSearch";
import { CallDetailPage } from "./pages/CallDetail";
import { DialerProvider } from "./dialer";
import { AdminPage } from "./pages/Admin";
import { AuditPage } from "./pages/Audit";
import { SpendingPage } from "./pages/Spending";
import { CallsPage } from "./pages/Calls";
import { ContactDetailPage } from "./pages/ContactDetail";
import { ContactsPage } from "./pages/Contacts";
import { HealthPage } from "./pages/Health";
import { ListDetailPage, ListSessionPage, ListsPage } from "./pages/Lists";
import { SettingsPage } from "./pages/Settings";
import { ConnectionsTab } from "./pages/settings/Connections";
import { DncTab } from "./pages/settings/Dnc";
import { TeamPage } from "./pages/Team";
import { DownloadsPage } from "./pages/Downloads";
import { FeaturesPage } from "./pages/Features";
import { DepartmentsPage } from "./pages/Departments";
import { SignInPage } from "./pages/SignIn";
import { TodayPage } from "./pages/Today";
import { UsersPage } from "./pages/Users";
import { PerformancePage } from "./pages/Performance";
import { GmailReconnectBanner } from "./components/GmailConnect";
import { ErrorBox, Spinner } from "./ui";
import { LiveUpdates } from "./components/LiveUpdates";

const MeContext = createContext<Me | null>(null);
export const useMe = () => {
  const me = useContext(MeContext);
  if (!me) throw new Error("useMe outside the signed-in app");
  return me;
};

export function App() {
  const me = useQuery({
    queryKey: ["me"],
    queryFn: fetchMe,
    staleTime: 5 * 60_000,
  });

  // Public downloads page: works signed in or out.
  if (window.location.pathname.replace(/\/+$/, "") === "/download") {
    return me.isPending ? <Spinner /> : <DownloadsPage signedIn={!!me.data} />;
  }
  if (me.isPending) return <Spinner />;
  // Only when there is nothing to show: a failed background refresh must not replace the page someone is working on.
  if (me.isError && me.data === undefined)
    return (
      <div className="mx-auto max-w-md p-4 pt-16">
        <ErrorBox error={me.error} onRetry={() => void me.refetch()} />
      </div>
    );
  if (!me.data) {
    // One-click connect: come back to the app's request after signing in.
    if (/^\/connect(\/device)?$/.test(window.location.pathname.replace(/\/+$/, ""))) sessionStorage.setItem("afterSignIn", window.location.pathname + window.location.search);
    return <SignInPage />;
  }
  const back = sessionStorage.getItem("afterSignIn");
  if (back) {
    sessionStorage.removeItem("afterSignIn");
    if (/^\/connect(\/device)?(\?|$)/.test(back) && window.location.pathname + window.location.search !== back) {
      window.location.replace(back);
      return <Spinner />;
    }
  }

  return (
    <MeContext.Provider value={me.data}>
      <LiveUpdates />
      <DialerProvider>
        <Shell me={me.data} />
      </DialerProvider>
    </MeContext.Provider>
  );
}

/** Everyone sees Today, Contacts, Calls and Lists; admins and managers get one more entry, Admin, that holds everything else. */
function navItems(me: Me) {
  const items: { to: string; label: string; end?: boolean; also?: string[] }[] = [];
  if (canOpen(me, "today")) items.push({ to: "/today", label: "Today" });
  if (canOpen(me, "contacts")) items.push({ to: "/contacts", label: "Contacts" });
  if (canOpen(me, "calls")) items.push({ to: "/calls", label: "Calls" });
  if (canOpen(me, "lists")) items.push({ to: "/lists", label: "Call lists" });
  if (canOpen(me, "performance")) items.push({ to: "/performance", label: "Performance" });
  if (hasAdminHub(me)) items.push({ to: "/admin", label: "Admin", also: ADMIN_PATHS });
  return items;
}

/** The Admin entry shows when any page under it is open to this user (managers also get Do not call there). */
const hasAdminHub = (me: Me) => me.role === "MANAGER" || (["team", "health", "users", "departments", "settings", "audit", "spending"] as const).some((p) => canOpen(me, p));

const opensSettings = (me: Me) => me.role === "ADMIN" && canOpen(me, "settings");

/** Pages that live under Admin (the Admin entry stays highlighted on them). */
const ADMIN_PATHS = ["/team", "/health", "/users", "/departments", "/settings", "/audit", "/spending"];

const NAV_ICON: Record<string, LucideIcon> = { "/today": PhoneCall, "/contacts": Users, "/calls": History, "/lists": ListChecks, "/performance": Gauge, "/admin": Settings2 };

/** Old /activity links (bookmarks, other pages) keep working: same page under /contacts, filters kept. */
function ActivityRedirect() {
  const { id } = useParams();
  const { search } = useLocation();
  return <Navigate to={`/contacts${id ? `/${id}` : ""}${search}`} replace />;
}

function Shell({ me }: { me: Me }) {
  const qc = useQueryClient();
  const logout = useMutation({
    mutationFn: () => api<void>("/auth/logout", { method: "POST" }),
    // Only drop the local session once the server has cleared the cookie.
    // A fresh page load lands on the sign-in page. (qc.clear() left the mounted screens holding the old user,
    // so the app stayed on "Your session has ended" instead.)
    onSuccess: () => {
      qc.clear();
      window.location.replace("/");
    },
    onError: (e) => toast.error(`Sign out failed: ${e.message}`),
  });
  const items = navItems(me);
  // Where "/" and unknown links go: Today, or the first page this user may open.
  const home = items[0]?.to ?? "/features";
  const [searchOpen, setSearchOpen] = useState(false);
  // Text to prefill quick search with (the digit typed for keyboard dialing); empty for Ctrl+K / the button.
  const [searchInit, setSearchInit] = useState("");
  useQuickSearchShortcut(setSearchOpen);
  const startKeyboardDial = useCallback((ch: string) => {
    setSearchInit(ch);
    setSearchOpen(true);
  }, []);
  useKeyboardDial(startKeyboardDial);
  const { pathname } = useLocation();
  const role = me.role === "ADMIN" ? "Admin" : me.role === "MANAGER" ? (me.isHead ? "Head" : "Manager") : "Member";
  const logo = (
    <span className="flex items-center gap-2 font-semibold text-foreground">
      <span aria-hidden className="grid size-8 place-items-center rounded-md bg-sidebar-primary text-xs text-sidebar-primary-foreground">
        UIC
      </span>
      UIC Dialer
    </span>
  );

  return (
    <SidebarProvider>
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-card focus:p-2">
        Skip to content
      </a>
      <AppSidebar me={me} role={role} items={items} pathname={pathname} logo={logo} logout={() => logout.mutate()} loggingOut={logout.isPending} onSearch={() => setSearchOpen(true)} />
      <QuickSearch
        open={searchOpen}
        initialQuery={searchInit}
        onOpenChange={(o) => {
          setSearchOpen(o);
          if (!o) setSearchInit("");
        }}
      />
      <SidebarInset>
        {/* Small screens: light top bar; the menu opens the sidebar as a sheet. */}
        <header className="sticky top-0 z-30 border-b bg-sidebar pt-[env(safe-area-inset-top)] md:hidden">
          <div className="flex h-14 items-center gap-3 px-4">
            {logo}
            <SidebarTrigger className="ml-auto text-foreground hover:bg-muted" />
          </div>
        </header>
        <div id="main" className="mx-auto w-full max-w-6xl px-4 py-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] md:px-8">
        {/* Today is a narrow centred column; keep the banners the same width so they line up. */}
        <div className={pathname.startsWith("/today") ? "mx-auto max-w-3xl" : undefined}>
          {isManager(me.role) && <FirefliesBanner />}
          <ZohoConnectBanner />
          <GmailReconnectBanner />
        </div>
        <PageFade pathname={pathname}>
        <Routes>
          <Route path="/" element={<Navigate to={home} replace />} />
          {canOpen(me, "today") && <Route path="/today" element={<TodayPage />} />}
          <Route path="/dialer" element={<Navigate to="/today" replace />} />
          {canOpen(me, "calls") && <Route path="/calls" element={<CallsPage />} />}
          {canOpen(me, "calls") && <Route path="/calls/:id" element={<CallDetailPage />} />}
          {canOpen(me, "contacts") && <Route path="/contacts" element={<ContactsPage />} />}
          {canOpen(me, "contacts") && <Route path="/contacts/:id" element={<ContactDetailPage />} />}
          <Route path="/activity" element={<ActivityRedirect />} />
          <Route path="/activity/contacts/:id" element={<ActivityRedirect />} />
          {canOpen(me, "lists") && <Route path="/lists" element={<ListsPage />} />}
          <Route path="/features" element={<FeaturesPage />} />
          <Route path="/connections" element={opensSettings(me) ? <Navigate to="/settings/connections" replace /> : <ConnectionsTab standalone />} />
          <Route path="/connect" element={<ConnectPage />} />
          <Route path="/connect/device" element={<ConnectDevicePage />} />
          {canOpen(me, "lists") && <Route path="/lists/:id" element={<ListDetailPage />} />}
          {canOpen(me, "lists") && <Route path="/lists/:id/work" element={<ListSessionPage />} />}
          {canOpen(me, "performance") && <Route path="/performance" element={<PerformancePage />} />}
          {hasAdminHub(me) && <Route path="/admin" element={<AdminPage />} />}
          {canOpen(me, "team") && <Route path="/team" element={<TeamPage />} />}
          {isManager(me.role) && <Route path="/activity/reps" element={<Navigate to="/team" replace />} />}
          {canOpen(me, "health") && <Route path="/health" element={<HealthPage />} />}
          {canOpen(me, "users") && <Route path="/users" element={<UsersPage />} />}
          {opensSettings(me) && <Route path="/settings/*" element={<SettingsPage />} />}
          {me.role === "MANAGER" && <Route path="/settings/dnc" element={<DncTab standalone />} />}
          {canOpen(me, "audit") && <Route path="/audit" element={<AuditPage />} />}
          {canOpen(me, "spending") && <Route path="/spending" element={<SpendingPage />} />}
          {me.role === "ADMIN" && canOpen(me, "departments") && <Route path="/departments" element={<DepartmentsPage />} />}
          <Route path="*" element={<Navigate to={home} replace />} />
        </Routes>
        </PageFade>
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
}

/** Quick fade + small rise of the page content on each route change (no remount, so page state is kept). */
function PageFade({ pathname, children }: { pathname: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (reduce || !ref.current) return;
    const a = animate(ref.current, { opacity: [0, 1], transform: ["translateY(6px)", "translateY(0)"] }, BASE);
    return () => a.stop();
  }, [pathname, reduce]);
  return <div ref={ref}>{children}</div>;
}

function AppSidebar({
  me,
  role,
  items,
  pathname,
  logo,
  logout,
  loggingOut,
  onSearch,
}: {
  me: Me;
  role: string;
  items: ReturnType<typeof navItems>;
  pathname: string;
  logo: React.ReactNode;
  logout: () => void;
  loggingOut: boolean;
  onSearch: () => void;
}) {
  const { setOpenMobile } = useSidebar();
  return (
    <Sidebar title="UIC Dialer menu">
      <SidebarHeader>
        {logo}
        <div>
          <PhoneStatusCard />
        </div>
        <QuickSearchButton
          onOpen={() => {
            setOpenMobile(false);
            onSearch();
          }}
        />
      </SidebarHeader>
      <SidebarContent>
        <nav aria-label="Main">
          <SidebarMenu>
            {items.map((i) => {
              const Icon = NAV_ICON[i.to] ?? Settings2;
              const under = (p: string) => pathname === p || pathname.startsWith(`${p}/`);
              const active = i.end ? pathname === i.to : under(i.to) || !!i.also?.some(under);
              return (
                <SidebarMenuItem key={i.to}>
                  <SidebarMenuButton asChild isActive={active}>
                    <NavLink to={i.to} end={i.end} aria-current={active ? "page" : undefined} onClick={() => setOpenMobile(false)}>
                      <Icon aria-hidden />
                      {i.label}
                    </NavLink>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              );
            })}
          </SidebarMenu>
        </nav>
      </SidebarContent>
      <SidebarFooter>
        <div className="px-3 text-xs text-muted-foreground">
          <div className="truncate font-medium text-foreground">{me.name || me.email}</div>
          <div>
            {role}
            {me.team ? ` · ${me.team}` : ""}
          </div>
        </div>
        {/* Admins have it in Settings. */}
        {!opensSettings(me) && (
          <SidebarMenuButton asChild>
            <Link to="/connections" onClick={() => setOpenMobile(false)}>
              <Plug aria-hidden />
              Connections
            </Link>
          </SidebarMenuButton>
        )}
        <SidebarMenuButton asChild>
          <Link to="/features">
            <Sparkles aria-hidden />
            What the app does
          </Link>
        </SidebarMenuButton>
        <SidebarMenuButton asChild>
          <a href="/download">
            <Download aria-hidden />
            Download apps
          </a>
        </SidebarMenuButton>
        <SidebarMenuButton disabled={loggingOut} onClick={logout}>
          <LogOut aria-hidden />
          Sign out
        </SidebarMenuButton>
      </SidebarFooter>
    </Sidebar>
  );
}
