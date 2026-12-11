/**
 * Sales OS HTTP API (Lead-Enrichment repo, docs/api-contract.md "Connecting a dialer"): one key that can act for any
 * person; every read or outcome names the rep in x-act-as and gets only that rep's own leads. The same key (no
 * x-act-as) signs calls sent back to the dialer webhook. Only the fields the dialer uses are typed.
 */

const TIMEOUT_MS = 15_000;

export class SalesOsError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
    /** 429: the Retry-After header, in seconds (null when missing). */
    readonly retryAfterSec: number | null = null,
    /** 429: which limit refused it. person = only that x-act-as person; key = the whole key (null: older Sales OS). */
    readonly limit: "person" | "key" | null = null,
    /**
     * Sales OS itself answered (a JSON body). False: a page from the proxy in front of it, e.g. the 404 "page not
     * found" while Sales OS restarts, which says nothing about the person asked.
     */
    readonly fromSalesOs = true,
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
  /** When the lead was created in Zoho. */
  createdAt?: string;
}

export interface SalesOsMine {
  rep: string | null;
  open: SalesOsAssignment[];
  callbacks: (SalesOsAssignment & { callbackAt?: string })[];
  /** Sales OS paused every call timer (no reminders, no moves): the dialer shows no call-by countdown meanwhile. */
  timersPaused?: boolean;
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
  /** The Zoho Lead Status ("Untouched Lead", "Not Reachable", "Follow-up", …); rawStatus is Zoho's own value. */
  rawStatus?: string;
  legacyStatus?: string;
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

export interface DialerCallPush {
  callId: string;
  /** Sales OS lead id when the dialer knows it; else Sales OS matches the phone to an allocated lead. */
  leadId?: string;
  phone: string;
  startedAt: string;
  durationSec?: number;
  rep?: string;
}

export type SalesOsOutcome = "connected" | "no_answer" | "callback" | "not_fit" | "wrong_number";

type FetchFn = typeof fetch;

export class SalesOsClient {
  constructor(
    private readonly o: { baseUrl: string; apiKey: string },
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  private async call<T>(method: "GET" | "POST" | "PUT", path: string, headers: Record<string, string>, body?: unknown): Promise<T> {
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
      const j = (json ?? {}) as { error?: unknown; code?: unknown; message?: unknown; limit?: unknown };
      const code = typeof j.error === "string" ? j.error : typeof j.code === "string" ? j.code : null;
      const plain =
        res.status === 401 ? "Sales OS refused the API key (wrong, revoked or expired)" :
        res.status === 429 ? "Sales OS rate limit reached; trying again later" :
        typeof j.message === "string" ? j.message :
        res.status === 403 ? "Sales OS refused this (forbidden)" : `Sales OS answered ${res.status}`;
      const ra = Number(res.headers.get("retry-after"));
      const limit = j.limit === "person" || j.limit === "key" ? j.limit : null;
      throw new SalesOsError(plain, res.status, code, Number.isFinite(ra) && ra > 0 ? ra : null, limit, json !== null && typeof json === "object");
    }
    return json as T;
  }

  private get keyHeader() {
    return { "x-api-key": this.o.apiKey };
  }

  /** The key, acting for one person (x-act-as): that person's own access only. */
  private as(email: string) {
    return { ...this.keyHeader, "x-act-as": email };
  }

  me(actAs: string) {
    return this.call<{ id: string; role: string; email?: string | null }>("GET", "/api/me", this.as(actAs));
  }

  /** One rep's queue. rep = their Sales OS rep key (null: not a Sales OS rep). */
  async mine(actAs: string): Promise<SalesOsMine> {
    const r = await this.call<Partial<SalesOsMine> | null>("GET", "/api/allocation/mine", this.as(actAs));
    return { rep: r?.rep ?? null, open: r?.open ?? [], callbacks: r?.callbacks ?? [], timersPaused: r?.timersPaused === true };
  }

  /**
   * Hands an allocated lead to another rep (rep key or email), acting as the rep who holds it now; Sales OS restarts
   * its timers for the new rep and logs the override. 200 also when it is already that rep's. 400 reason_required /
   * unknown_rep, 403 not_your_lead, 404 not_assigned, 409 closed.
   */
  async handover(leadId: string, rep: string, reason: string, actAs: string): Promise<void> {
    await this.call("POST", `/api/allocation/lead/${encodeURIComponent(leadId)}/handover`, this.as(actAs), { rep, reason });
  }

  lead(id: string, actAs: string) {
    return this.call<SalesOsLeadDetail>("GET", `/api/leads/${encodeURIComponent(id)}`, this.as(actAs));
  }

  /**
   * The outcome of one call (callId: the id the dialer sent in its call log), as the rep the lead is allocated to.
   * callback needs callbackAt with a zone (ISO with Z). 409 unknown_call: Sales OS has no such call on the lead yet.
   */
  async setOutcome(leadId: string, outcome: SalesOsOutcome, actAs: string, callbackAt?: string, callId?: string): Promise<void> {
    await this.call("POST", `/api/allocation/lead/${encodeURIComponent(leadId)}/outcome`, this.as(actAs), {
      outcome,
      ...(callbackAt ? { callbackAt } : {}),
      ...(callId ? { callId } : {}),
    });
  }

  /**
   * Moves (a time with a zone) or clears (null) an open lead's callback; no call is logged. 404 not_assigned,
   * 409 lead_closed / not_a_callback, 403 another rep's lead.
   */
  async setCallback(leadId: string, callbackAt: string | null, actAs: string): Promise<void> {
    await this.call("POST", `/api/allocation/lead/${encodeURIComponent(leadId)}/callback`, this.as(actAs), { callbackAt });
  }

  /**
   * Sets Sales OS's Dialer link to this dialer (its events address + the token it sends) and switches it on; Sales OS
   * then posts {"event":"test"} there. ok: that test got a 2xx; status: the dialer's answer (0 = none, 3xx = the link
   * is saved switched off). Needs a key that can act for any person, with no x-act-as.
   */
  setDialerLink(url: string, token: string) {
    return this.call<{ ok: boolean; status: number }>("PUT", "/api/dialer-link", this.keyHeader, { url, token });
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
