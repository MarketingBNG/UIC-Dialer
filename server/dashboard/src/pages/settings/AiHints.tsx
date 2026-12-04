import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Save } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { getAiSettings, saveAiSettings, type AiSettings } from "../../api";
import { ErrorBox, FormError, Spinner, SwitchRow } from "../../ui";

/** AI hints tab (admin): coaching after each call and next call plans. Saved values win over the server defaults. */
export function AiHintsTab() {
  const q = useQuery({ queryKey: ["ai-settings"], queryFn: getAiSettings });
  return (
    <Card className="p-4 sm:p-6">
      <h2 className="font-semibold">AI hints</h2>
      <p className="mt-1 text-sm text-muted-foreground">Each one adds a Claude call per summarized call, counted in the monthly AI budget.</p>
      {q.isPending ? (
        <Spinner label="Loading AI settings" />
      ) : q.isError ? (
        <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <AiForm key={JSON.stringify(q.data)} initial={q.data} />
      )}
    </Card>
  );
}

function AiForm({ initial }: { initial: AiSettings }) {
  const qc = useQueryClient();
  const [coaching, setCoaching] = useState(initial.coaching);
  const [briefs, setBriefs] = useState(initial.briefs);
  const [saved, setSaved] = useState(false);
  const dirty = coaching !== initial.coaching || briefs !== initial.briefs;
  const save = useMutation({
    mutationFn: () => saveAiSettings({ coaching, briefs }),
    onSuccess: (data) => {
      setSaved(true);
      qc.setQueryData(["ai-settings"], data);
      void qc.invalidateQueries({ queryKey: ["features"] });
    },
  });
  // The worker flags are only known after it claimed such a job in the last 10 minutes.
  const workerOff = [coaching && initial.workerScoring === false && "coaching", briefs && initial.workerBriefs === false && "next call plans"].filter(Boolean);
  return (
    <form
      className="mt-2 space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty) save.mutate();
      }}
    >
      <div className="divide-y">
        <SwitchRow
          label="Coaching after each call"
          hint="Scores each summarized call and lists what went well and what to do better next time."
          checked={coaching}
          onChange={(v) => {
            setSaved(false);
            setCoaching(v);
          }}
        />
        <SwitchRow
          label="Next call plans"
          hint="Before calling a contact, shows a goal, an opener and talking points built from earlier calls."
          checked={briefs}
          onChange={(v) => {
            setSaved(false);
            setBriefs(v);
          }}
        />
      </div>
      {workerOff.length > 0 && (
        <Alert>
          <AlertDescription>
            The AI worker hasn't picked up any {workerOff.join(" or ")} jobs in the last 10 minutes. It may be switched off there
            (SCORE_ENABLED / BRIEF_ENABLED on the worker), or there was simply nothing to do yet.
          </AlertDescription>
        </Alert>
      )}
      <FormError error={save.error} />
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={!dirty || save.isPending}>
          <Save /> Save
        </Button>
        {saved && !dirty && <span className="text-sm text-muted-foreground">Saved</span>}
      </div>
    </form>
  );
}
