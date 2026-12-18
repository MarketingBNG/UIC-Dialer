/**
 * Shared charts (Recharts). Colours come from the validated categorical palette (index.css --series-*), in fixed
 * order and never by rank; text stays in text colours. Every chart has a hover tooltip, and the page shows the same
 * numbers in a table below it (the lighter series sit under 3:1 contrast, so the table is the relief).
 */
import { Bar, BarChart, CartesianGrid, Cell, LabelList, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

export const SERIES = ["var(--series-1)", "var(--series-2)", "var(--series-3)", "var(--series-4)"];
const AXIS = { fontSize: 12, fill: "var(--muted-foreground)" };
const tooltipStyle = {
  contentStyle: { background: "var(--card)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12, color: "var(--foreground)" },
  labelStyle: { color: "var(--foreground)", fontWeight: 600 },
  itemStyle: { color: "var(--foreground)" },
  cursor: { fill: "var(--muted)", opacity: 0.6 },
};

export type Series<K extends string> = { key: K; name: string };

/** Vertical bars over time (days, hours); several series stack in a fixed colour order. */
export function StackedBars<K extends string>({
  data,
  xKey,
  series,
  height = 220,
  label,
  formatX,
}: {
  data: (Record<K, number> & Record<string, string | number>)[];
  xKey: string;
  series: Series<K>[];
  height?: number;
  label: string;
  formatX?: (v: string) => string;
}) {
  return (
    <figure aria-label={label} className="m-0">
      <ResponsiveContainer width="100%" height={height}>
        <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -16 }} barCategoryGap="20%">
          <CartesianGrid vertical={false} stroke="var(--border)" />
          <XAxis dataKey={xKey} tick={AXIS} tickLine={false} axisLine={{ stroke: "var(--border)" }} tickFormatter={formatX} minTickGap={8} />
          <YAxis tick={AXIS} tickLine={false} axisLine={false} allowDecimals={false} width={40} />
          <Tooltip {...tooltipStyle} labelFormatter={(v) => (formatX ? formatX(String(v)) : String(v))} />
          {series.length > 1 && (
            <Legend
              content={() => (
                <ul className="mt-1 flex flex-wrap justify-center gap-3 text-xs text-muted-foreground" aria-label="Legend">
                  {series.map((x, i) => (
                    <li key={x.key} className="flex items-center gap-1.5">
                      <span aria-hidden className="size-2.5 rounded-sm" style={{ background: SERIES[i] }} />
                      {x.name}
                    </li>
                  ))}
                </ul>
              )}
            />
          )}
          {series.map((s, i) => (
            <Bar
              key={s.key}
              dataKey={s.key}
              name={s.name}
              stackId="a"
              fill={SERIES[i]}
              // 2px card-coloured edge keeps stacked segments apart.
              stroke="var(--card)"
              strokeWidth={2}
              radius={i === series.length - 1 ? [4, 4, 0, 0] : [0, 0, 0, 0]}
              maxBarSize={36}
              // Pages refresh on a timer; an animation restarting on every refresh left the bars undrawn.
              isAnimationActive={false}
            />
          ))}
        </BarChart>
      </ResponsiveContainer>
    </figure>
  );
}

/** Horizontal bars for comparing named things (outcomes, reps, services), biggest first, value at the end. */
export function RankedBars({
  data,
  label,
  format = (v) => String(v),
  color = SERIES[0]!,
  max = 12,
}: {
  data: { name: string; value: number }[];
  label: string;
  format?: (v: number) => string;
  color?: string;
  max?: number;
}) {
  const rows = [...data].filter((d) => d.value > 0).sort((a, b) => b.value - a.value).slice(0, max);
  if (!rows.length) return null;
  return (
    <figure aria-label={label} className="m-0">
      <ResponsiveContainer width="100%" height={rows.length * 34 + 16}>
        <BarChart data={rows} layout="vertical" margin={{ top: 4, right: 56, bottom: 4, left: 0 }} barCategoryGap={6}>
          <XAxis type="number" hide />
          <YAxis type="category" dataKey="name" tick={AXIS} tickLine={false} axisLine={false} width={150} />
          <Tooltip {...tooltipStyle} formatter={(v) => [format(Number(v)), label]} />
          <Bar dataKey="value" name={label} radius={[0, 4, 4, 0]} maxBarSize={22} isAnimationActive={false}>
            {rows.map((r) => (
              <Cell key={r.name} fill={color} />
            ))}
            <LabelList dataKey="value" position="right" formatter={(v) => format(Number(v))} style={{ fontSize: 12, fill: "var(--foreground)" }} />
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </figure>
  );
}
