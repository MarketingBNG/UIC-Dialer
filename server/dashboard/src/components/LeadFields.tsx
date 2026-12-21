import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { api, type ContactCrm, type LeadOptions } from "../api";
import { formatWhen } from "../format";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Button } from "@/components/ui/button";

export const useLeadOptions = () => useQuery({ queryKey: ["lead-options"], queryFn: () => api<LeadOptions>("/api/lead-options"), staleTime: 60_000 });

/** Same tags in any order count as no change. */
export function sameTags(a: string[], b: string[]) {
  return a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");
}

/** Lead status select + tag picker (allowed list only). Controlled; the parent saves. */
export function LeadFields({
  idPrefix,
  leadStatus,
  tags,
  onLeadStatus,
  onTags,
  disabled,
}: {
  idPrefix: string;
  leadStatus: string | null;
  tags: string[];
  onLeadStatus: (v: string | null) => void;
  onTags: (v: string[]) => void;
  disabled?: boolean;
}) {
  const opts = useLeadOptions();
  const statuses = opts.data?.leadStatuses ?? [];
  // Tags already on the contact stay pickable even if an admin removed them from the list.
  const addable = (opts.data?.allowedTags ?? []).filter((t) => !tags.includes(t));
  return (
    <div className="space-y-3">
      <div>
        <Label htmlFor={`${idPrefix}-lead-status`}>Lead status</Label>
        <NativeSelect id={`${idPrefix}-lead-status`} value={leadStatus ?? ""} disabled={disabled} onChange={(e) => onLeadStatus(e.target.value || null)}>
          <option value="">Not set</option>
          {leadStatus && !statuses.includes(leadStatus) && <option value={leadStatus}>{leadStatus}</option>}
          {statuses.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </NativeSelect>
      </div>
      <div>
        <Label htmlFor={`${idPrefix}-tag-add`}>Tags</Label>
        {tags.length > 0 && (
          <ul aria-label="Tags" className="mb-2 flex flex-wrap gap-1.5">
            {tags.map((t) => (
              <li key={t}>
                <Badge variant="info" className="gap-1 pr-1">
                  {t}
                  <Button variant="ghost" size="icon-sm" aria-label={`Remove tag ${t}`} disabled={disabled} className="size-4 rounded hover:bg-black/10" onClick={() => onTags(tags.filter((x) => x !== t))}>
                    <X className="size-3" />
                  </Button>
                </Badge>
              </li>
            ))}
          </ul>
        )}
        <NativeSelect
          id={`${idPrefix}-tag-add`}
          value=""
          disabled={disabled || addable.length === 0}
          onChange={(e) => e.target.value && onTags([...tags, e.target.value])}
        >
          <option value="">{addable.length ? "Add a tag…" : "No more tags"}</option>
          {addable.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </NativeSelect>
      </div>
    </div>
  );
}

/** One line: where the contact's lead status and tags stand in Zoho. */
export function CrmSyncLine({ crm }: { crm?: ContactCrm }) {
  if (!crm) return null;
  let text: string;
  let cls = "text-muted-foreground";
  // Held until the lead's owner connects Zoho: say who it waits for.
  if (crm.status === "WAITING_ZOHO") text = `Zoho: ${(crm.error ?? "waiting for the owner to connect Zoho").replace(/^Waiting/, "waiting")}`;
  else if (crm.queued) text = "Zoho: waiting to sync";
  else if (crm.status === "SYNCED") text = `Zoho: synced${crm.syncedAt ? ` ${formatWhen(crm.syncedAt)}` : ""}`;
  else if (crm.status === "NO_MATCH") text = "Zoho: no matching lead found";
  else if (crm.status === "ERROR") {
    text = `Zoho: sync failed${crm.error ? ` (${crm.error})` : ""}`;
    cls = "text-destructive";
  } else return null;
  return (
    <p className={`text-xs ${cls}`} data-testid="crm-sync">
      {text}
    </p>
  );
}

/** Small badges for a list row. */
export function LeadBadges({ leadStatus, tags }: { leadStatus?: string | null; tags?: string[] }) {
  if (!leadStatus && !tags?.length) return null;
  return (
    <span className="mt-1 flex flex-wrap gap-1">
      {leadStatus && <Badge variant="neutral">{leadStatus}</Badge>}
      {tags?.map((t) => (
        <Badge key={t} variant="info">
          {t}
        </Badge>
      ))}
    </span>
  );
}
