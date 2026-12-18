import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState, type ReactNode } from "react";
import { Save } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ErrorBox, FormError, Spinner } from "../../ui";
import { getGroup, saveGroup, type Group, type GroupTypes } from "./adminApi";

export const groupKey = (g: Group) => ["admin-settings", g] as const;

export function useGroup<G extends Group>(g: G) {
  return useQuery({ queryKey: groupKey(g), queryFn: () => getGroup(g) });
}

/**
 * Card with loading and error states; renders the form once the group has loaded. Not re-keyed on new data: several
 * cards share a group, and a save in one must not wipe unsaved edits in another (useDraft follows new data instead).
 */
export function GroupCard<G extends Group>({
  group,
  title,
  intro,
  children,
}: {
  group: G;
  title: string;
  intro?: ReactNode;
  children: (data: GroupTypes[G]["view"]) => ReactNode;
}) {
  const q = useGroup(group);
  return (
    <Card className="p-4 sm:p-6">
      <h2 className="text-h2 font-semibold">{title}</h2>
      {intro && <p className="mt-1 text-sm text-muted-foreground">{intro}</p>}
      {q.isPending ? (
        <Spinner label={`Loading ${title.toLowerCase()}`} />
      ) : q.isError ? (
        <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <div>{children(q.data)}</div>
      )}
    </Card>
  );
}

/** Save for one group: stores the server's answer in the cache and shows a toast. SaveBar shows the server error text. */
export function useSaveGroup<G extends Group>(g: G) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: GroupTypes[G]["patch"]) => saveGroup(g, patch),
    onSuccess: (data) => {
      qc.setQueryData(groupKey(g), data);
      void qc.invalidateQueries({ queryKey: ["features"] });
      void qc.invalidateQueries({ queryKey: ["settings"] });
      toast.success("Settings saved");
    },
  });
}

export function SaveBar({ dirty, pending, error, invalid }: { dirty: boolean; pending: boolean; error: unknown; invalid?: string | null }) {
  return (
    <div className="space-y-2 pt-2">
      {invalid && (
        <p role="alert" className="text-sm text-destructive">
          {invalid}
        </p>
      )}
      <FormError error={error} />
      <Button type="submit" disabled={!dirty || pending || !!invalid}>
        <Save /> {pending ? "Saving…" : "Save"}
      </Button>
    </div>
  );
}

/** Whole-number field with the same min/max the server checks. */
export function NumberField({
  label,
  hint,
  value,
  onChange,
  min,
  max,
  suffix,
}: {
  label: string;
  hint?: string;
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  suffix?: string;
}) {
  const id = useId();
  return (
    <div className="py-3">
      <Label htmlFor={id}>{label}</Label>
      <div className="mt-1 flex items-center gap-2">
        <Input
          id={id}
          type="number"
          inputMode="numeric"
          className="w-28"
          min={min}
          max={max}
          step={1}
          value={Number.isNaN(value) ? "" : value}
          aria-describedby={hint ? `${id}-hint` : undefined}
          onChange={(e) => onChange(e.target.value === "" ? NaN : Number(e.target.value))}
        />
        {suffix && <span className="text-sm text-muted-foreground">{suffix}</span>}
      </div>
      {hint && (
        <p id={`${id}-hint`} className="mt-1 text-xs text-muted-foreground">
          {hint}
        </p>
      )}
    </div>
  );
}

export const hourLabel = (h: number) => `${String(h).padStart(2, "0")}:00`;

/** Hour of the day, 00:00 to 23:00. */
export function HourSelect({ label, value, onChange, hint }: { label: string; value: number; onChange: (v: number) => void; hint?: string }) {
  const id = useId();
  return (
    <div className="py-3">
      <Label htmlFor={id}>{label}</Label>
      <select
        id={id}
        className="mt-1 block h-9 rounded-md border bg-background px-2 text-sm"
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
      >
        {Array.from({ length: 24 }, (_, h) => (
          <option key={h} value={h}>
            {hourLabel(h)}
          </option>
        ))}
      </select>
      {hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** Message for the first value that is not a whole number within min..max, else null. */
export function rangeError(fields: [string, number, number, number][]): string | null {
  for (const [name, v, min, max] of fields) {
    if (!Number.isInteger(v) || v < min || v > max) return `${name}: enter a whole number from ${min} to ${max}.`;
  }
  return null;
}

/** Local form state that knows whether it differs from what was loaded. */
export function useDraft<T extends object>(initial: T) {
  const [value, setValue] = useState<T>(initial);
  const [base, setBase] = useState(() => JSON.stringify(initial));
  const next = JSON.stringify(initial);
  if (next !== base) {
    // New saved values (this card's save, or another card of the same group): take them unless this card has edits.
    setBase(next);
    if (JSON.stringify(value) === base) setValue(initial);
  }
  const dirty = JSON.stringify(value) !== next;
  const set = <K extends keyof T>(k: K, v: T[K]) => setValue((s) => ({ ...s, [k]: v }));
  return { value, set, setValue, dirty };
}

/** Pick only the listed keys (each section saves just its own fields of a shared group). */
export function pick<T extends object, K extends keyof T>(o: T, keys: K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) out[k] = o[k];
  return out;
}
