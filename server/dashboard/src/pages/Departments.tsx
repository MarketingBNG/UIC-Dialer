import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type DragEvent, type ReactNode } from "react";
import { Crown, GripVertical, Plus, ShieldCheck, UserCog, Users } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { api, type Role, type User } from "../api";
import { useMe } from "../App";
import { ConfirmDialog, ErrorBox, PageHeader, Spinner } from "../ui";

/**
 * Departments board: drag people between departments. Each department (the user's team) has one Head (a MANAGER
 * flagged isHead, shown on top), Managers (also see the whole department) and Members (AGENT: only their own calls).
 * Admins see everything.
 */

/** Where a person can be dropped. */
type Spot =
  | { kind: "unassigned" }
  /** team: null = admin of the whole company; a department = admin who sees only that department. */
  | { kind: "admins"; team?: string | null }
  | { kind: "head"; dept: string }
  | { kind: "manager"; dept: string }
  | { kind: "member"; dept: string; managerId: string | null };

type Placement = { role: Role; team: string | null; isHead: boolean; managerId: string | null };

/** The role, team, head flag and manager a drop on [spot] gives [u]. */
function placement(u: User, spot: Spot): Placement {
  const keepAdmin = u.role === "ADMIN" ? "ADMIN" : "AGENT";
  switch (spot.kind) {
    case "admins":
      // Always explicit: an admin keeps a department only when that was picked (it limits what they see).
      return { role: "ADMIN", team: spot.team ?? null, isHead: false, managerId: null };
    case "unassigned":
      return { role: keepAdmin, team: null, isHead: false, managerId: null };
    case "head":
      return { role: "MANAGER", team: spot.dept, isHead: true, managerId: null };
    case "manager":
      return { role: "MANAGER", team: spot.dept, isHead: false, managerId: null };
    case "member":
      // Admins keep seeing everything; a head or manager dropped among members becomes a member.
      return { role: keepAdmin, team: spot.dept, isHead: false, managerId: keepAdmin === "AGENT" ? spot.managerId : null };
  }
}

/** A department's people, by level. Extra heads (left over from before one-per-department) show as managers. */
function structure(active: User[], dept: string) {
  const inDept = active.filter((u) => u.team === dept);
  const head = inDept.find((u) => u.role === "MANAGER" && u.isHead) ?? null;
  return { head, managers: inDept.filter((u) => u.role === "MANAGER" && u !== head), members: inDept.filter((u) => u.role === "AGENT") };
}

const DRAG_TYPE = "text/x-uic-user";

export function DepartmentsPage() {
  const me = useMe();
  const qc = useQueryClient();
  const users = useQuery({ queryKey: ["users"], queryFn: () => api<User[]>("/api/users") });
  // Departments made here that nobody is in yet (a department exists once someone is in it).
  const [extra, setExtra] = useState<string[]>([]);
  const [newName, setNewName] = useState("");
  const [over, setOver] = useState<string | null>(null);
  // dept: the department offered as "only this department" (their current one, or where they were dropped).
  const [confirmAdmin, setConfirmAdmin] = useState<{ u: User; dept: string | null } | null>(null);
  // In the admin dialog: the whole company, or only the department the person is in now.
  const [adminScope, setAdminScope] = useState<"all" | "dept">("all");
  const [confirmRemove, setConfirmRemove] = useState<User | null>(null);

  const move = useMutation({
    mutationFn: ({ u, spot }: { u: User; spot: Spot }) => api<User>(`/api/users/${u.id}`, { method: "PATCH", body: placement(u, spot) }),
    onMutate: async ({ u, spot }) => {
      await qc.cancelQueries({ queryKey: ["users"] });
      const prev = qc.getQueryData<User[]>(["users"]);
      const p = placement(u, spot);
      qc.setQueryData<User[]>(["users"], (list) =>
        list?.map((x) => (x.id === u.id ? { ...x, ...p } : p.isHead && x.team === p.team && x.isHead ? { ...x, isHead: false } : x)),
      );
      return { prev };
    },
    onError: (e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(["users"], ctx.prev);
      toast.error(`Couldn't move: ${e.message}`);
    },
    onSuccess: (_d, { u, spot }) => toast.success(`${u.name || u.email} → ${describe(spot)}`),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["users"] }),
  });

  // Removing = blocking the email: account deactivated, signed out of every phone and computer. Undo from Users > Blocked.
  const remove = useMutation({
    mutationFn: (u: User) => api("/api/blocked-emails", { method: "POST", body: { email: u.email, reason: "Removed from the app (Departments)" } }),
    onSuccess: (_d, u) => {
      toast.success(`${u.name || u.email} removed from the app`);
      setConfirmRemove(null);
    },
    onError: (e) => toast.error(`Couldn't remove: ${e.message}`),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["users"] });
      void qc.invalidateQueries({ queryKey: ["blocked-emails"] });
    },
  });

  if (users.isPending) return <Spinner />;
  if (users.isError) return <ErrorBox error={users.error} onRetry={() => void users.refetch()} />;

  const active = users.data.filter((u) => u.active);
  const depts = [...new Set([...active.map((u) => u.team).filter((t): t is string => !!t), ...extra])].sort((a, b) => a.localeCompare(b));
  const admins = active.filter((u) => u.role === "ADMIN");
  const unassigned = active.filter((u) => u.role !== "ADMIN" && !u.team);

  const drop = (spot: Spot) => (id: string) => {
    const u = active.find((x) => x.id === id);
    if (!u) return;
    if (spot.kind === "admins") {
      // Ask every time (the scope is the point): whole company, or only their current department.
      if (u.id === me.id && u.role !== "ADMIN") {
        toast.error("You can't change your own role. Ask another admin.");
        return;
      }
      setAdminScope(u.role === "ADMIN" && u.team ? "dept" : "all");
      setConfirmAdmin({ u, dept: u.team ?? null });
      return;
    }
    // An admin dropped among a department's members stays an admin: ask whether they now see only that department.
    if (u.role === "ADMIN" && spot.kind === "member") {
      setAdminScope("dept");
      setConfirmAdmin({ u, dept: spot.dept });
      return;
    }
    const p = placement(u, spot);
    if (p.role === u.role && p.team === u.team && p.isHead === !!u.isHead && p.managerId === (u.managerId ?? null)) return;
    if (u.id === me.id && p.role !== u.role) {
      toast.error("You can't change your own role. Ask another admin.");
      return;
    }
    move.mutate({ u, spot });
  };

  const addDept = () => {
    const n = newName.trim().slice(0, 100);
    if (!n) return;
    if (!depts.some((d) => d.toLowerCase() === n.toLowerCase())) setExtra((x) => [...x, n]);
    setNewName("");
  };

  const card = (u: User) => <PersonCard key={u.id} user={u} depts={depts} onPick={(spot) => drop(spot)(u.id)} onRemove={u.id === me.id ? undefined : () => setConfirmRemove(u)} />;

  return (
    <>
      <PageHeader
        title="Departments"
        subtitle="Drag people into place. The Head and Managers see the whole department's calls; Members see only their own."
      />
      <form
        className="mb-4 flex max-w-md gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          addDept();
        }}
      >
        <Input aria-label="New department name" placeholder="New department, e.g. Sales" maxLength={100} value={newName} onChange={(e) => setNewName(e.target.value)} />
        <Button type="submit" disabled={!newName.trim()}>
          <Plus /> Add
        </Button>
      </form>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <Zone id="unassigned" title="No department" hint="Sees only their own calls." over={over} setOver={setOver} onDrop={drop({ kind: "unassigned" })} tone="muted">
          {unassigned.length ? unassigned.map(card) : <Placeholder>Everyone is in a department.</Placeholder>}
        </Zone>
        <Zone id="admins" title="Admins" icon={<ShieldCheck className="size-4" />} hint="Whole company, unless marked with a department (they then see only that department)." over={over} setOver={setOver} onDrop={drop({ kind: "admins" })}>
          {admins.map((u) => (
            <div key={u.id}>
              {card(u)}
              <div className={`mt-0.5 pl-8 text-xs ${u.team ? "font-medium text-warning-text" : "text-muted-foreground"}`}>
                {u.team ? `Only ${u.team}` : "Whole company"}
              </div>
            </div>
          ))}
        </Zone>
        {depts.map((d) => {
          const st = structure(active, d);
          return (
            <Card key={d} className="flex flex-col gap-3 p-4">
              <div className="font-semibold">{d}</div>
              <Zone id={`head:${d}`} title="Head" icon={<Crown className="size-4" />} hint="Drop here: sees the whole department. One per department." over={over} setOver={setOver} onDrop={drop({ kind: "head", dept: d })} compact>
                {st.head ? card(st.head) : <Placeholder>No head yet</Placeholder>}
              </Zone>
              <Zone id={`managers:${d}`} title="Managers" icon={<UserCog className="size-4" />} hint="Drop here: sees all of this department's calls." over={over} setOver={setOver} onDrop={drop({ kind: "manager", dept: d })} compact>
                {st.managers.length ? st.managers.map(card) : <Placeholder>No managers yet</Placeholder>}
              </Zone>
              <Zone id={`member:${d}`} title="Members" icon={<Users className="size-4" />} hint="See only their own calls." over={over} setOver={setOver} onDrop={drop({ kind: "member", dept: d, managerId: null })} compact>
                {st.members.length ? st.members.map(card) : <Placeholder>Drag people here</Placeholder>}
              </Zone>
            </Card>
          );
        })}
      </div>
      <ConfirmDialog
        open={!!confirmRemove}
        title={`Remove ${confirmRemove?.name || confirmRemove?.email || "this person"} from the app?`}
        body="They are signed out of every phone and computer right away and can't sign in again. Their calls and recordings stay. You can undo this in Users > Blocked."
        confirmLabel="Remove"
        busy={remove.isPending}
        error={remove.error}
        onClose={() => setConfirmRemove(null)}
        onConfirm={() => confirmRemove && remove.mutate(confirmRemove)}
      />
      <ConfirmDialog
        open={!!confirmAdmin}
        title={`${confirmAdmin?.u.name || confirmAdmin?.u.email || "This person"} as admin`}
        body={
          <div className="space-y-2">
            <p>What should they see as an admin?</p>
            <label className="flex items-start gap-2">
              <input type="radio" name="admin-scope" className="mt-1" checked={adminScope === "all"} onChange={() => setAdminScope("all")} />
              <span><b>The whole company</b>: every department.</span>
            </label>
            {confirmAdmin?.dept && (
              <label className="flex items-start gap-2">
                <input type="radio" name="admin-scope" className="mt-1" checked={adminScope === "dept"} onChange={() => setAdminScope("dept")} />
                <span><b>Only {confirmAdmin.dept}</b>: an admin limited to that department.</span>
              </label>
            )}
          </div>
        }
        confirmLabel="Save"
        onClose={() => setConfirmAdmin(null)}
        onConfirm={() => {
          if (confirmAdmin) {
            const team = adminScope === "dept" ? confirmAdmin.dept : null;
            const u = confirmAdmin.u;
            if (!(u.role === "ADMIN" && (u.team ?? null) === team)) move.mutate({ u, spot: { kind: "admins", team } });
          }
          setConfirmAdmin(null);
        }}
      />
    </>
  );
}

function describe(s: Spot) {
  if (s.kind === "admins") return s.team ? `Admin (only ${s.team})` : "Admin (whole company)";
  if (s.kind === "unassigned") return "No department";
  if (s.kind === "head") return `Head of ${s.dept}`;
  if (s.kind === "manager") return `Manager in ${s.dept}`;
  return s.dept;
}

function Placeholder({ children }: { children: ReactNode }) {
  return <p className="py-2 text-center text-sm text-muted-foreground">{children}</p>;
}

function Zone({
  id, title, hint, icon, children, over, setOver, onDrop, compact, tone,
}: {
  id: string;
  title: string;
  hint?: string;
  icon?: ReactNode;
  children: ReactNode;
  over: string | null;
  setOver: (id: string | null) => void;
  onDrop: (userId: string) => void;
  compact?: boolean;
  tone?: "muted";
}) {
  const isOver = over === id;
  const accept = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    e.stopPropagation(); // zones nest (members under a manager): only the innermost one takes the drop
    e.dataTransfer.dropEffect = "move";
    if (!isOver) setOver(id);
  };
  // The whole zone takes the drop (a big card: its title and hint too), not only the dashed box inside it.
  const dnd = {
    onDragOver: accept,
    onDragEnter: accept,
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null);
    },
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setOver(null);
      const uid = e.dataTransfer.getData(DRAG_TYPE);
      if (uid) onDrop(uid);
    },
  };
  const body = (
    <div
      
      className={`space-y-2 rounded-lg border-2 border-dashed p-2 transition-colors ${
        isOver ? "border-primary bg-primary/5" : "border-transparent"
      } ${compact ? "min-h-14" : "min-h-24"}`}
    >
      {children}
    </div>
  );
  if (compact)
    return (
      <div {...dnd}>
        <div className="mb-1 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {icon}
          {title}
        </div>
        {body}
        {hint && <p className="sr-only">{hint}</p>}
      </div>
    );
  return (
    <Card {...dnd} className={`flex flex-col gap-2 p-4 ${tone === "muted" ? "bg-muted/40" : ""}`}>
      <div>
        <div className="flex items-center gap-1.5 font-semibold">
          {icon}
          {title}
        </div>
        {hint && <p className="text-sm text-muted-foreground">{hint}</p>}
      </div>
      {body}
    </Card>
  );
}

/** A draggable person, with a "Move to" menu for touch screens and keyboards. */
function PersonCard({ user, depts, onPick, onRemove }: { user: User; depts: string[]; onPick: (s: Spot) => void; onRemove?: () => void }) {
  const [dragging, setDragging] = useState(false);
  return (
    <div
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_TYPE, user.id);
        e.dataTransfer.effectAllowed = "move";
        setDragging(true);
      }}
      onDragEnd={() => setDragging(false)}
      className={`flex cursor-grab items-center gap-2 rounded-md border bg-card px-2 py-1.5 shadow-xs active:cursor-grabbing ${dragging ? "opacity-40" : ""}`}
    >
      <GripVertical aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{user.name || user.email}</div>
        {user.name && <div className="truncate text-xs text-muted-foreground">{user.email}</div>}
      </div>
      <NativeSelect
        aria-label={`Move ${user.name || user.email} to`}
        className="w-auto max-w-32 shrink-0 min-h-8 text-xs sm:text-xs"
        value=""
        onChange={(e) => {
          const v = e.target.value;
          if (v === "remove") return onRemove?.();
          if (v === "unassigned" || v === "admins") return onPick({ kind: v });
          // Values are JSON so department names may hold any character.
          const spot = JSON.parse(v) as Spot;
          onPick(spot);
        }}
      >
        <option value="" disabled>
          Move to…
        </option>
        {depts.map((d) => (
          <optgroup key={d} label={d}>
            <option value={JSON.stringify({ kind: "head", dept: d })}>Head</option>
            <option value={JSON.stringify({ kind: "manager", dept: d })}>Manager</option>
            <option value={JSON.stringify({ kind: "member", dept: d, managerId: null })}>Member</option>
          </optgroup>
        ))}
        <option value="unassigned">No department</option>
        <option value="admins">Admins</option>
        {onRemove && (
          <optgroup label="──────────">
            <option value="remove">Remove from app…</option>
          </optgroup>
        )}
      </NativeSelect>
    </div>
  );
}
