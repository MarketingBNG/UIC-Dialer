import { CalendarIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { NativeSelect } from "@/components/ui/native-select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

/**
 * Drop-ins for <input type="date"> and <input type="datetime-local"> using the shadcn Calendar in a Popover, so the
 * picker matches the app. Same value strings ("YYYY-MM-DD" / "YYYY-MM-DDTHH:mm", local time); onChange gets
 * { target: { value } }.
 */
type Change = (e: { target: { value: string } }) => void;

const pad = (n: number) => String(n).padStart(2, "0");
const toDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
function fromDay(s: string | undefined): Date | undefined {
  const m = s && /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : undefined;
}
const showDay = (d: Date) => d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });

function DayButton({ id, day, onPick, min, max, placeholder, className }: { id?: string; day?: Date; onPick: (d: Date) => void; min?: string; max?: string; placeholder: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const lo = fromDay(min);
  const hi = fromDay(max);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button id={id} variant="outline" className={cn("min-h-10 w-full justify-start gap-2 px-3 font-normal", !day && "text-muted-foreground", className)}>
          <CalendarIcon className="size-4 text-muted-foreground" aria-hidden />
          {day ? showDay(day) : placeholder}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-auto p-2">
        <Calendar
          mode="single"
          selected={day}
          defaultMonth={day ?? hi ?? lo}
          disabled={[...(lo ? [{ before: lo }] : []), ...(hi ? [{ after: hi }] : [])]}
          onSelect={(d) => {
            if (!d) return;
            onPick(d);
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/** A date field ("YYYY-MM-DD"). */
function DateInput({ id, value, onChange, min, max, placeholder = "Pick a date", className }: { id?: string; value: string; onChange: Change; min?: string; max?: string; placeholder?: string; className?: string }) {
  return <DayButton id={id} day={fromDay(value)} min={min} max={max} placeholder={placeholder} className={className} onPick={(d) => onChange({ target: { value: toDay(d) } })} />;
}

const TIMES = Array.from({ length: 96 }, (_, i) => `${pad(Math.floor(i / 4))}:${pad((i % 4) * 15)}`);
const showTime = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return `${(h! % 12) || 12}:${pad(m!)} ${h! < 12 ? "am" : "pm"}`;
};

/** A date + time field ("YYYY-MM-DDTHH:mm"): calendar for the day, 15-minute steps for the time. */
function DateTimeInput({ id, value, onChange, className }: { id?: string; value: string; onChange: Change; className?: string; autoFocus?: boolean }) {
  const [datePart, timePart = ""] = value ? value.split("T") : ["", ""];
  const time = timePart.slice(0, 5) || "10:00";
  const times = TIMES.includes(time) ? TIMES : [...TIMES, time].sort();
  const set = (d: string, t: string) => onChange({ target: { value: d ? `${d}T${t}` : "" } });
  return (
    <div className={cn("flex gap-2", className)}>
      <DayButton id={id} day={fromDay(datePart)} placeholder="Pick a date" className="flex-1" onPick={(d) => set(toDay(d), time)} />
      <NativeSelect aria-label="Time" className="w-32" value={time} disabled={!datePart} onChange={(e) => set(datePart!, e.target.value)}>
        {times.map((t) => (
          <option key={t} value={t}>
            {showTime(t)}
          </option>
        ))}
      </NativeSelect>
    </div>
  );
}

export { DateInput, DateTimeInput };
