import * as React from "react";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

/**
 * Drop-in for a <select> written with <option>/<optgroup> children and value/onChange, rendered as the shadcn
 * Select so the open list matches the app (the browser's own list didn't). onChange gets { target: { value } }.
 */
type Opt = { value: string; label: React.ReactNode; disabled?: boolean };
type Group = { label: string; options: Opt[] };

// Radix Select can't use "" as an item value; "" (All / Any / none) is mapped to this and back.
const EMPTY = "__empty__";
const enc = (v: string) => (v === "" ? EMPTY : v);
const dec = (v: string) => (v === EMPTY ? "" : v);

function collect(children: React.ReactNode): (Opt | Group)[] {
  const out: (Opt | Group)[] = [];
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement(child)) return;
    const props = child.props as { value?: unknown; children?: React.ReactNode; disabled?: boolean; label?: string };
    if (child.type === React.Fragment) out.push(...collect(props.children));
    else if (child.type === "optgroup") out.push({ label: props.label ?? "", options: collect(props.children).filter((o): o is Opt => !("options" in o)) });
    else if (child.type === "option") out.push({ value: String(props.value ?? ""), label: props.children, disabled: props.disabled });
  });
  return out;
}

type Props = {
  value?: string | number;
  onChange?: (e: { target: { value: string } }) => void;
  children?: React.ReactNode;
  className?: string;
  id?: string;
  disabled?: boolean;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
  title?: string;
};

function NativeSelect({ value, onChange, children, className, disabled, id, title, ...aria }: Props) {
  const items = collect(children);
  const flat = items.flatMap((i) => ("options" in i ? i.options : [i]));
  const current = String(value ?? "");
  // A disabled option with the current value (e.g. "Move to…") acts as the placeholder text.
  const placeholder = flat.find((o) => o.value === current && o.disabled)?.label;
  const known = flat.some((o) => o.value === current && !o.disabled);
  return (
    <Select value={known ? enc(current) : ""} onValueChange={(v) => onChange?.({ target: { value: dec(v) } })} disabled={disabled}>
      <SelectTrigger id={id} title={title} className={cn("w-full", className)} {...aria}>
        <SelectValue placeholder={placeholder ?? flat.find((o) => o.value === current)?.label} />
      </SelectTrigger>
      <SelectContent>
        {items.map((it, i) =>
          "options" in it ? (
            <SelectGroup key={`g${i}`}>
              <SelectLabel>{it.label}</SelectLabel>
              {it.options.map((o) => (
                <SelectItem key={o.value} value={enc(o.value)} disabled={o.disabled} className="pl-4">
                  {o.label}
                </SelectItem>
              ))}
            </SelectGroup>
          ) : it.disabled && it.value === current ? null : (
            <SelectItem key={it.value || EMPTY} value={enc(it.value)} disabled={it.disabled}>
              {it.label}
            </SelectItem>
          ),
        )}
      </SelectContent>
    </Select>
  );
}

export { NativeSelect };
