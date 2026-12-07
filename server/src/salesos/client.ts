/**
 * Sales OS HTTP API (Lead-Enrichment repo, docs/api-contract.md "Connecting a dialer"). One Salesperson key with
 * "Can act for any person" (x-api-key) acts for each rep by sending their email in x-act-as. The dialer webhook takes
 * the same key with no x-act-as. The key allows 300 calls a minute; webhook calls don't count. Only used fields are typed.
 */

const TIMEOUT_MS = 15_000;

export class SalesOsError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
  ) {
    super(message);
  }
}

export interface SalesOsRep {
  key: string;
  name: string;
  email?: string;
  status?: string;
}

export interface SalesOsAssignment {
  leadId: string;
  leadName?: string;
  company?: string;
  tier: "A" | "B" | "C";
  tierReason?: string;
  rep: string | null;
  assignedAt: string;
  slaDueAt?: string;
  reassignAt?: string;
}

export interface SalesOsLead {
  id: string;
  company?: string;
  firstName?: string;
  lastName?: string;
  title?: string;
  email?: string;
  phone?: string;
  mobile?: string;
  linkedinUrl?: string;
  industry?: string;
  country?: string;
}

/** The parts of a Sales OS research record the dialer shows (schemas/research.ts there). */
export interface SalesOsResearch {
  company?: { summary?: string; industry?: string | null; website?: string | null; signals?: string[] };
  poc?: { decisionMaker?: string; confirmedTitle?: string | null; reasoning?: string; linkedinUrl?: string | null };
  financeTeam?: { hasFinanceHead?: string; financeHeadName?: string | null; note?: string };
  outreach?: { openingLine?: string; talkingPoints?: string[]; discoveryQuestions?: string[] };
  triggers?: { type?: string; detail?: string }[];
}

export interface SalesOsLeadDetail {
  lead: SalesOsLead;
  research?: { lastDone?: { data?: SalesOsResearch | null } | null } | null;
}

/** GET /api/allocation/mine for one person. rep is null when they aren't a Sales OS rep. */
export interface SalesOsMine {
  rep: string | null;
  open?: SalesOsAssignment[];
  callbacks?: unknown[];
  outcomePending?: unknown[];
}

export interface DialerCallPush {
  callId: string;
  /** Sales OS lead id when the dialer knows it; else Sales OS matches the phone to an allocated lead. */
  leadId?: string;
  phone: string;
  startedAt: string;
  durationSec?: number;
  rep?: string;
}

type FetchFn = typeof fetch;

export class SalesOsClient {
  constructor(
    private readonly o: { baseUrl: string; apiKey: string },
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  private async call<T>(method: "GET" | "POST", path: string, headers: Record<string, string>, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.o.baseUrl}${path}`, {
        method,
        headers: { accept: "application/json", "user-agent": "uic-dialer-server", ...(body ? { "content-type": "application/json" } : {}), ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw new SalesOsError(`Sales OS could not be reached (${(e as Error).message})`, 0);
    }
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const j = (json ?? {}) as { error?: unknown; code?: unknown; message?: unknown };
      const code = typeof j.error === "string" ? j.error : typeof j.code === "string" ? j.code : null;
      const plain =
        res.status === 401 ? "Sales OS refused the API key (wrong, revoked or expired)" :
        res.status === 429 ? "Sales OS rate limit reached; trying again later" :
        typeof j.message === "string" ? j.message :
        res.status === 403 ? `Sales OS refused this (${code ?? "forbidden"})` :
        `Sales OS answered ${res.status}`;
      throw new SalesOsError(plain, res.status, code);
    }
    return json as T;
  }

  private get keyHeader() {
    return { "x-api-key": this.o.apiKey };
  }

  /** Key header plus x-act-as: the call is made as that person. */
  private as(email: string) {
    return { ...this.keyHeader, "x-act-as": email };
  }

  me(actAs: string) {
    return this.call<{ id: string; role: string; email?: string | null }>("GET", "/api/me", this.as(actAs));
  }

  /** One person's Sales OS rep key and open leads; null when Sales OS refuses them (403: removed, other domain). */
  async mine(email: string): Promise<SalesOsMine | null> {
    try {
      return await this.call<SalesOsMine>("GET", "/api/allocation/mine", this.as(email));
    } catch (e) {
      if (e instanceof SalesOsError && e.status === 403) return null;
      throw e;
    }
  }

  /** A lead, read as the rep it belongs to. */
  lead(id: string, actAs: string) {
    return this.call<SalesOsLeadDetail>("GET", `/api/leads/${encodeURIComponent(id)}`, this.as(actAs));
  }

  /** A dialer call; resolves to the Sales OS lead id, or null when Sales OS has no allocated lead with that number. */
  async pushCall(c: DialerCallPush): Promise<string | null> {
    try {
      const r = await this.call<{ leadId?: string }>("POST", "/webhooks/dialer", this.keyHeader, c);
      return r?.leadId ?? "";
    } catch (e) {
      if (e instanceof SalesOsError && e.status === 404) return null;
      throw e;
    }
  }
}
