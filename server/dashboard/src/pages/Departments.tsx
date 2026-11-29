import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type DragEvent, type ReactNode } from "react";
import { Crown, GripVertical, Plus, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { api, type Role, type User } from "../api";
import { useMe } from "../App";
import { ConfirmDialog, ErrorBox, PageHeader, Spinner } from "../ui";

/**
 * Departments board: drag people between departments. A department is the user's team; its head is a MANAGER
 * in that team (sees only that department's calls). Admins see everything. No typing team names by hand.
 */

/** Where a person can be dropped. */
type Spot = { kind: "unassigned" } | { kind: "admins" } | { kind: "member"; dept: string } | { kind: "head"; dept: string };

/** The role and team a drop on [spot] gives [u]. */
function placement(u: User, spot: Spot): { role: Role; team: string | null } {
  switch (spot.kind) {
    case "admins":
      return { role: "ADMIN", team: u.team };
    case "unassigned":
      return { role: u.role === "ADMIN" ? "ADMIN" : "AGENT", team: null };
    case "head":
      return { role: "MANAGER", team: spot.dept };
    case "member":
      // Admins keep seeing everything; a head moved to another department becomes a regular member.
      return { role: u.role === "ADMIN" ? "ADMIN" : "AGENT", team: spot.dept };
  }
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
  const [confirmAdmin, setConfirmAdmin] = useState<{ u: User; spot: Spot } | null>(null);

  const move = useMutation({
    mutationFn: ({ u, spot }: { u: User; spot: Spot }) => api<User>(`/api/users/${u.id}`, { method: "PATCH", body: placement(u, spot) }),
    onMutate: async ({ u, spot }) => {
      await qc.cancelQueries({ queryKey: ["users"] });
      const prev = qc.getQueryData<User[]>(["users"]);
      const p = placement(u, spot);
      qc.setQueryData<User[]>(["users"], (list) => list?.map((x) => (x.id === u.id ? { ...x, ...p } : x)));
      return { prev };
    },
    onError: (e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(["users"], ctx.prev);
      toast.error(`Couldn't move: ${e.message}`);
    },
    onSuccess: (_d, { u, spot }) => toast.success(`${u.name || u.email} → ${describe(spot)}`),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["users"] }),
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
    const p = placement(u, spot);
    if (p.role === u.role && p.team === u.team) return;
    if (u.id === me.id && p.role !== u.role) {
      toast.error("You can't change your own role. Ask another admin.");
      return;
    }
    if (spot.kind === "admins") {
      setConfirmAdmin({ u, spot });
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

  const card = (u: User) => (
    <PersonCard key={u.id} user={u} depts={depts} onPick={(spot) => drop(spot)(u.id)} />
  );

  return (
    <>
      <PageHeader
        title="Departments"
        subtitle="Drag people into a department. The head sees only their department's calls; admins see everything."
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
        <Zone id="admins" title="Admins" icon={<ShieldCheck className="size-4" />} hint="See every department's calls." over={over} setOver={setOver} onDrop={drop({ kind: "admins" })}>
          {admins.map(card)}
        </Zone>
        {depts.map((d) => {
          const heads = active.filter((u) => u.team === d && u.role === "MANAGER");
          const members = active.filter((u) => u.team === d && u.role === "AGENT");
          return (
            <Card key={d} className="gap-3 p-4">
              <div className="font-semibold">{d}</div>
              <Zone id={`head:${d}`} title="Head" icon={<Crown className="size-4" />} hint="Drop here: sees all of this department's calls." over={over} setOver={setOver} onDrop={drop({ kind: "head", dept: d })} compact>
                {heads.length ? heads.map(card) : <Placeholder>No head yet</Placeholder>}
              </Zone>
              <Zone id={`member:${d}`} title="Members" over={over} setOver={setOver} onDrop={drop({ kind: "member", dept: d })} compact>
                {members.length ? members.map(card) : <Placeholder>Drag people here</Placeholder>}
              </Zone>
            </Card>
          );
        })}
      </div>
      <ConfirmDialog
        open={!!confirmAdmin}
        title={`Make ${confirmAdmin?.u.name || confirmAdmin?.u.email || "this person"} an admin?`}
        body="Admins see every department's calls."
        confirmLabel="Make admin"
        onClose={() => setConfirmAdmin(null)}
        onConfirm={() => {
          if (confirmAdmin) move.mutate(confirmAdmin);
          setConfirmAdmin(null);
        }}
      />
    </>
  );
}

function describe(s: Spot) {
  if (s.kind === "admins") return "Admins";
  if (s.kind === "unassigned") return "No department";
  return s.kind === "head" ? `head of ${s.dept}` : s.dept;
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
    e.dataTransfer.dropEffect = "move";
    if (!isOver) setOver(id);
  };
  const body = (
    <div
      onDragOver={accept}
      onDragEnter={accept}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setOver(null);
        const uid = e.dataTransfer.getData(DRAG_TYPE);
        if (uid) onDrop(uid);
      }}
      className={`space-y-2 rounded-lg border-2 border-dashed p-2 transition-colors ${
        isOver ? "border-primary bg-primary/5" : "border-transparent"
      } ${compact ? "min-h-14" : "min-h-24"}`}
    >
      {children}
    </div>
  );
  if (compact)
    return (
      <div>
        <div className="mb-1 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {icon}
          {title}
        </div>
        {body}
        {hint && <p className="sr-only">{hint}</p>}
      </div>
    );
  return (
    <Card className={`gap-2 p-4 ${tone === "muted" ? "bg-muted/40" : ""}`}>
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
function PersonCard({ user, depts, onPick }: { user: User; depts: string[]; onPick: (s: Spot) => void }) {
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
        className="w-auto max-w-32 shrink-0 [&_select]:min-h-8 [&_select]:text-xs"
        value=""
        onChange={(e) => {
          const v = e.target.value;
          if (v === "unassigned" || v === "admins") onPick({ kind: v });
          else if (v.startsWith("head:")) onPick({ kind: "head", dept: v.slice(5) });
          else if (v.startsWith("member:")) onPick({ kind: "member", dept: v.slice(7) });
        }}
      >
        <option value="" disabled>
          Move to…
        </option>
        {depts.map((d) => (
          <optgroup key={d} label={d}>
            <option value={`member:${d}`}>{d}</option>
            <option value={`head:${d}`}>Head of {d}</option>
          </optgroup>
        ))}
        <option value="unassigned">No department</option>
        <option value="admins">Admins</option>
      </NativeSelect>
    </div>
  );
}
