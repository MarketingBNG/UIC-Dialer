import { useQuery } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { api, type SalesOsResearch } from "../api";

/** One research line "Label: text" with the label in bold; numbered points and other lines as they are. */
function Line({ text }: { text: string }) {
  const m = /^([A-Z][A-Za-z ]{1,20}):\s(.*)$/.exec(text);
  if (!m) return <p>{text}</p>;
  return (
    <p>
      <span className="font-medium">{m[1]}:</span> {m[2]}
    </p>
  );
}

/**
 * Sales OS research filed with a lead (tier, company, contact, why, opener, talking points, questions), in full.
 * The text's first line ("Sales OS · Tier A") becomes the heading. [foldable]: only what to say and ask until opened, so
 * the sections under it stay in view.
 */
export function SalesOsResearchPanel({ research, className = "", foldable = false }: { research: SalesOsResearch; className?: string; foldable?: boolean }) {
  const [open, setOpen] = useState(false);
  const lines = research.text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const body = lines[0]?.startsWith("Sales OS") ? lines.slice(1) : lines;
  const key = body.filter((l) => /^(Say|Ask):/.test(l));
  const short = key.length ? key : body.slice(0, 2);
  const canFold = foldable && short.length < body.length;
  const shown = canFold && !open ? short : body;
  const tier = research.tier ?? /Tier (\w)/.exec(lines[0] ?? "")?.[1] ?? null;
  return (
    <section aria-label="Sales OS research" className={`rounded-lg border border-success/30 bg-success-soft p-3 text-sm ${className}`}>
      <h3 className="mb-1.5 font-semibold">
        Sales OS research{tier ? <span className="ml-2 rounded bg-background px-1.5 py-0.5 text-xs font-medium">Tier {tier}</span> : null}
      </h3>
      <div className="space-y-1 text-foreground">
        {shown.map((l, i) => (
          <Line key={i} text={l} />
        ))}
      </div>
      {(canFold || research.url) && (
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
          {canFold && (
            <Button variant="link" size="inline" className="text-sm" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? "Show less" : "Show all research"}
            </Button>
          )}
          {research.url && (
            <Button variant="link" size="inline" asChild className="text-sm">
              <a href={research.url} target="_blank" rel="noreferrer">
                Open in Sales OS <ExternalLink className="size-3.5" />
              </a>
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

/** Loads and shows a contact's Sales OS research; renders nothing when the contact has none. */
export function ContactSalesOsResearch({ contactId, className }: { contactId: string; className?: string }) {
  const q = useQuery({
    queryKey: ["contact-sales-os", contactId],
    queryFn: () => api<{ salesOs: SalesOsResearch | null }>(`/api/contacts/${contactId}/sales-os`),
    staleTime: 5 * 60_000,
  });
  if (!q.data?.salesOs?.text) return null;
  return <SalesOsResearchPanel research={q.data.salesOs} className={className} />;
}
