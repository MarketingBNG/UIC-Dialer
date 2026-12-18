/**
 * Reads connected reps' Gmail metadata (gmail.metadata scope) into email_messages, every few minutes.
 * - First run: the last BACKFILL_DAYS of INBOX and SENT, then remembers Gmail's history id.
 * - Later runs: Gmail history since that id (new messages, label changes: archived, deleted, starred …).
 *   A history id Gmail no longer has (404) starts the backfill again.
 * Bodies are never fetched: only From / To / Cc / Subject / Date / list headers and labels.
 */
import type { Db } from "../db.js";
import { GmailAuth, GmailAuthError } from "./auth.js";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";
export const BACKFILL_DAYS = 14;
const MAX_LIST = 2000;
const HEADERS = ["From", "To", "Cc", "Subject", "Date", "List-Unsubscribe", "Precedence", "Auto-Submitted"];
const BULK_LABELS = ["CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_UPDATES", "CATEGORY_FORUMS", "SPAM"];

export class GmailApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type Msg = { id: string; threadId: string; labelIds?: string[]; internalDate?: string; payload?: { headers?: { name: string; value: string }[] } };

/** "Name <a@b.c>" → { addr, name }; bare addresses too. */
export function parseAddr(v: string): { addr: string; name: string | null } {
  const m = v.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (m) return { addr: m[2]!.trim().toLowerCase(), name: m[1]!.trim() || null };
  return { addr: v.trim().toLowerCase(), name: null };
}
const addrList = (v: string | undefined) =>
  (v ?? "")
    .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map((s) => parseAddr(s).addr)
    .filter((a) => a.includes("@"));

export class GmailSync {
  private readonly fetch: typeof fetch;
  constructor(
    private readonly db: Db,
    private readonly auth: GmailAuth,
    opts: { fetch?: typeof fetch } = {},
  ) {
    this.fetch = opts.fetch ?? fetch;
  }

  private async get<T>(token: string, path: string, q: Record<string, string | string[]> = {}): Promise<T> {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) for (const x of Array.isArray(v) ? v : [v]) p.append(k, x);
    const res = await this.fetch(`${API}${path}${p.size ? `?${p}` : ""}`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new GmailApiError(res.status, `Gmail ${path}: ${res.status}`);
    return (await res.json()) as T;
  }

  /** Every connected, working mailbox once. Errors stay per rep. */
  async runAll(now = new Date()): Promise<{ synced: number; failed: number }> {
    const rows = await this.db.gmailConnection.findMany({ where: { failedAt: null }, select: { userId: true } });
    let synced = 0;
    let failed = 0;
    for (const r of rows) {
      try {
        await this.syncUser(r.userId, now);
        synced++;
      } catch (e) {
        failed++;
        if (!(e instanceof GmailAuthError)) {
          await this.db.gmailConnection.update({ where: { userId: r.userId }, data: { lastError: (e instanceof Error ? e.message : String(e)).slice(0, 300) } });
        }
      }
    }
    return { synced, failed };
  }

  async syncUser(userId: string, now = new Date()): Promise<void> {
    const conn = await this.db.gmailConnection.findUniqueOrThrow({ where: { userId } });
    const token = await this.auth.accessToken(userId);
    const self = conn.email.toLowerCase();
    let historyId = conn.historyId;
    if (historyId) {
      try {
        historyId = await this.fromHistory(token, userId, self, historyId);
      } catch (e) {
        if (!(e instanceof GmailApiError) || e.status !== 404) throw e;
        historyId = null; // Too old for Gmail: read the recent days again.
      }
    }
    if (!historyId) historyId = await this.backfill(token, userId, self, now);
    await this.db.gmailConnection.update({ where: { userId }, data: { historyId, lastSyncAt: now, lastError: null } });
  }

  private async backfill(token: string, userId: string, self: string, now: Date): Promise<string> {
    const profile = await this.get<{ historyId: string }>(token, "/profile");
    const after = Math.floor((now.getTime() - BACKFILL_DAYS * 86_400_000) / 1000);
    const ids = new Set<string>();
    for (const label of ["INBOX", "SENT"]) {
      let pageToken: string | undefined;
      do {
        // gmail.metadata may not search (q); labels and paging only, newest first. Stop past the window.
        const r = await this.get<{ messages?: { id: string }[]; nextPageToken?: string }>(token, "/messages", {
          labelIds: label,
          maxResults: "100",
          ...(pageToken ? { pageToken } : {}),
        });
        let old = false;
        for (const m of r.messages ?? []) {
          const full = await this.message(token, m.id);
          if (!full) continue;
          if (Number(full.internalDate) / 1000 < after) {
            old = true;
            break;
          }
          if (!ids.has(m.id)) {
            ids.add(m.id);
            await this.store(userId, self, full);
          }
        }
        pageToken = old || ids.size >= MAX_LIST ? undefined : r.nextPageToken;
      } while (pageToken);
    }
    return profile.historyId;
  }

  private async fromHistory(token: string, userId: string, self: string, start: string): Promise<string> {
    let pageToken: string | undefined;
    let latest = start;
    const touched = new Set<string>();
    do {
      const r = await this.get<{ history?: { messagesAdded?: { message: { id: string } }[]; labelsAdded?: { message: { id: string } }[]; labelsRemoved?: { message: { id: string } }[] }[]; historyId: string; nextPageToken?: string }>(
        token,
        "/history",
        { startHistoryId: start, historyTypes: ["messageAdded", "labelAdded", "labelRemoved"], ...(pageToken ? { pageToken } : {}) },
      );
      latest = r.historyId ?? latest;
      for (const h of r.history ?? []) for (const x of [...(h.messagesAdded ?? []), ...(h.labelsAdded ?? []), ...(h.labelsRemoved ?? [])]) touched.add(x.message.id);
      pageToken = r.nextPageToken;
    } while (pageToken);
    for (const id of touched) {
      const m = await this.message(token, id);
      if (m) await this.store(userId, self, m);
    }
    return latest;
  }

  /** Metadata of one message; null when it is gone (deleted for good). */
  private async message(token: string, id: string): Promise<Msg | null> {
    try {
      return await this.get<Msg>(token, `/messages/${id}`, { format: "metadata", metadataHeaders: HEADERS });
    } catch (e) {
      if (e instanceof GmailApiError && e.status === 404) return null;
      throw e;
    }
  }

  private async store(userId: string, self: string, m: Msg) {
    const labels = m.labelIds ?? [];
    if (labels.includes("DRAFT") || labels.includes("CHAT")) return;
    const h = new Map((m.payload?.headers ?? []).map((x) => [x.name.toLowerCase(), x.value]));
    const from = parseAddr(h.get("from") ?? "");
    const out = labels.includes("SENT") || from.addr === self;
    const bulk =
      !out &&
      (BULK_LABELS.some((l) => labels.includes(l)) ||
        h.has("list-unsubscribe") ||
        /^(bulk|list|junk)$/i.test(h.get("precedence") ?? "") ||
        /^auto-/i.test(h.get("auto-submitted") ?? "") ||
        /(^|[.+-])(no-?reply|do-?not-?reply|mailer-daemon|notifications?)@/i.test(from.addr));
    const data = {
      threadId: m.threadId,
      direction: out ? "OUT" : "IN",
      fromAddr: from.addr || "(unknown)",
      fromName: from.name,
      toAddrs: [...addrList(h.get("to")), ...addrList(h.get("cc"))].slice(0, 50),
      subject: (h.get("subject") ?? "").slice(0, 300) || null,
      sentAt: new Date(Number(m.internalDate ?? Date.now())),
      labels,
      bulk,
    };
    await this.db.emailMessage.upsert({ where: { userId_gmailId: { userId, gmailId: m.id } }, create: { userId, gmailId: m.id, ...data }, update: data });
  }
}
