import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { PageHeader } from "../ui";
import { SECTIONS, WHO_LABEL } from "./featureList";

/** What the app does, for reps and managers (content in features.ts). */
export function FeaturesPage() {
  return (
    <>
      <PageHeader title="What UIC Dialer does for you" />
      <p className="mb-4 max-w-3xl text-muted-foreground">
        The app tells you who to call next, dials on your own SIM, records the call, and reminds you when to call back. You save one tap after each call.
      </p>
      <nav aria-label="Sections" className="mb-6 flex flex-wrap gap-2">
        {SECTIONS.map((s) => (
          <a key={s.id} href={`#${s.id}`} className="rounded-full border px-3 py-1.5 text-sm hover:bg-secondary">
            {s.title}
          </a>
        ))}
      </nav>
      {SECTIONS.map((s) => (
        <section key={s.id} id={s.id} aria-labelledby={`${s.id}-h`} className="mb-8 scroll-mt-20">
          <h2 id={`${s.id}-h`} className="text-xl font-semibold">{s.title}</h2>
          <p className="mb-3 text-sm text-muted-foreground">{s.intro}</p>
          <div className="grid gap-3 md:grid-cols-2">
            {s.items.map(([title, what, how, who]) => (
              <Card key={title} className="p-4">
                <h3 className="font-semibold">
                  {title} {who && <Badge variant="gray" className="ml-1 align-middle">{WHO_LABEL[who]}</Badge>}
                </h3>
                <p className="mt-1 text-sm">{what}</p>
                <p className="mt-1 text-sm text-muted-foreground">{how}</p>
              </Card>
            ))}
          </div>
        </section>
      ))}
    </>
  );
}
