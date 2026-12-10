import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import type { PoolSettings, PoolSlot } from "../api";

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export const EMPTY_POOL: PoolSettings = { slots: [], feed: null, maxTries: null, retryGapHours: null };

/** "Mon–Fri 11:00–14:00; Sat 10:00–12:00" (India time). */
export function slotsText(slots: PoolSlot[]): string {
  return slots
    .map((s) => {
      const d = [...s.days].sort();
      const run = d.length > 2 && d.every((x, i) => i === 0 || x === d[i - 1]! + 1);
      const days = run ? `${DAYS[d[0]! - 1]}–${DAYS[d.at(-1)! - 1]}` : d.map((x) => DAYS[x - 1]).join(", ");
      return `${days} ${s.start}–${s.end}`;
    })
    .join("; ");
}

/** A problem with the slots, or null. */
export function poolError(p: PoolSettings): string | null {
  for (const s of p.slots) {
    if (!s.days.length) return "Pick at least one day for each time slot.";
    if (!(s.start < s.end)) return "Each time slot must end after it starts.";
  }
  return null;
}

/** SDR pool options on a call list: calling slots, auto-add not-answered calls, tries per number. */
export function PoolFields({ value, onChange }: { value: PoolSettings; onChange: (p: PoolSettings) => void }) {
  const set = (patch: Partial<PoolSettings>) => onChange({ ...value, ...patch });
  const setSlot = (i: number, s: PoolSlot) => set({ slots: value.slots.map((x, j) => (j === i ? s : x)) });
  return (
    <fieldset className="space-y-3 rounded-lg border p-3">
      <legend className="px-1 text-sm font-medium">Team pool (optional)</legend>
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor="pool-feed" className="mb-0 font-normal">
          Add not-answered calls automatically
          <span className="block text-xs text-muted-foreground">Numbers your team called that didn&apos;t pick up join this list. Callbacks and do-not-call numbers are left out.</span>
        </Label>
        <Switch id="pool-feed" checked={value.feed === "CNR"} onCheckedChange={(on) => set({ feed: on ? "CNR" : null })} />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="pool-tries">Tries per number</Label>
          <Input id="pool-tries" type="number" min={1} max={10} placeholder="1" value={value.maxTries ?? ""}
            onChange={(e) => set({ maxTries: e.target.value ? Math.min(10, Math.max(1, Number(e.target.value))) : null })} />
        </div>
        <div>
          <Label htmlFor="pool-gap">Hours between tries</Label>
          <Input id="pool-gap" type="number" min={1} max={72} placeholder="2" disabled={!value.maxTries || value.maxTries < 2} value={value.retryGapHours ?? ""}
            onChange={(e) => set({ retryGapHours: e.target.value ? Math.min(72, Math.max(1, Number(e.target.value))) : null })} />
        </div>
      </div>
      <div className="space-y-2">
        <p className="text-sm">Calling hours (India time){value.slots.length === 0 && <span className="text-muted-foreground">: any time</span>}</p>
        {value.slots.map((s, i) => (
          <div key={i} className="space-y-1.5 rounded-md border p-2">
            <div className="flex flex-wrap gap-1.5">
            {DAYS.map((d, k) => {
              const on = s.days.includes(k + 1);
              return (
                <Button key={d} type="button" size="sm" variant={on ? "default" : "outline"} aria-pressed={on} className="h-7 px-2"
                  onClick={() => setSlot(i, { ...s, days: on ? s.days.filter((x) => x !== k + 1) : [...s.days, k + 1].sort() })}>
                  {d}
                </Button>
              );
            })}
            </div>
            <div className="flex items-center gap-1.5">
            <Input type="time" aria-label="From" className="h-8 w-32" value={s.start} onChange={(e) => setSlot(i, { ...s, start: e.target.value })} />
            <span className="text-sm">to</span>
            <Input type="time" aria-label="To" className="h-8 w-32" value={s.end} onChange={(e) => setSlot(i, { ...s, end: e.target.value })} />
            <Button type="button" variant="ghost" size="icon" aria-label="Remove time slot" onClick={() => set({ slots: value.slots.filter((_, j) => j !== i) })}>
              <X aria-hidden />
            </Button>
            </div>
          </div>
        ))}
        {value.slots.length < 14 && (
          <Button type="button" variant="outline" size="sm" onClick={() => set({ slots: [...value.slots, { days: [1, 2, 3, 4, 5], start: "11:00", end: "14:00" }] })}>
            <Plus aria-hidden /> Add calling hours
          </Button>
        )}
      </div>
    </fieldset>
  );
}
