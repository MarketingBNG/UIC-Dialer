import { useMe } from "../../App";
import { FirefliesBudgetCard } from "../../components/Fireflies";
import { GmailCard } from "../../components/GmailConnect";
import { PageHeader } from "../../ui";

/** Settings > Connections; `standalone` = its own page, for everyone who can't open Settings. */
export function ConnectionsTab({ standalone }: { standalone?: boolean }) {
  const me = useMe();
  return (
    <>
      {standalone && <PageHeader title="Connections" subtitle="Accounts you connect to UIC Dialer." />}
      <div className="space-y-4">
        <GmailCard />
        {me.role === "ADMIN" && <FirefliesBudgetCard />}
      </div>
    </>
  );
}
