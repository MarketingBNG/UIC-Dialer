import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { SCOPES, requireApiKey, type Scope } from "../auth/apiKey.js";
import { HttpError, type Deps } from "../context.js";
import { ingestLead } from "../leads/ingest.js";
import { getCrmSettings } from "../adminSettings/crm.js";
import { SpendMonth, spendReport } from "../spend.js";
import { DATA_ENDPOINTS, publicDataRoutes } from "./publicData.js";
import { WEBHOOK_ENDPOINTS, webhookAppRoutes } from "./webhooks.js";
import { CONNECT_ENDPOINTS, connectTokenRoutes } from "./connect.js";
import { EVENTS, EVENT_TYPES } from "../webhooks/events.js";

/**
 * The public API for other apps (docs/api.md). One key type (Settings > API & apps), one header
 * (Authorization: Bearer <key>), and one error format: { error: { code, message, details? }, requestId }.
 * The spec at /v1/openapi.json and the /docs page are built from ENDPOINTS below, so they can't drift apart.
 */

export interface Endpoint {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  summary: string;
  description: string;
  scope: Scope | null;
  query?: { name: string; description: string; example: string; required?: boolean }[];
  body?: { description: string; example: object; optional?: boolean };
  response: object;
  /** Success status when not 200 (e.g. 201 for creates). */
  status?: number;
  /** Answers with a file (audio), not JSON; supports Range (206). */
  binary?: boolean;
  /** Needs no key (the connect code swap). */
  noAuth?: boolean;
}

const ENDPOINTS: Endpoint[] = [
  {
    method: "GET",
    path: "/v1/me",
    summary: "Check your key",
    description: "Answers with the key's name and what it may do. Use it to test a new key.",
    scope: null,
    response: { name: "Website form", prefix: "uic_ab12cd34", scopes: ["leads:write"], leadSource: { id: "0193…", name: "Website" } },
  },
  {
    method: "POST",
    path: "/v1/leads",
    summary: "Send a new lead",
    description:
      "Any JSON object up to 64 KB. Phone, name, company, city and note are found by common field names (or the lead source's field map). " +
      "The lead goes to the next rep of the key's lead source and shows on their Today list. Sending the same `externalId` again is safe: you get the first answer back.\n\n" +
      "To choose the rep yourself, add `repEmail`: the email of a rep of that lead source. A number that already has a rep stays with that rep, and a Do not call number goes to nobody. " +
      "A rep who can't get this source's leads is refused with `REP_NOT_ALLOWED`, and nothing is saved.",
    scope: "leads:write",
    body: { description: "The lead", example: { phone: "+91 98765 43210", name: "Asha Rao", company: "Rao Traders", city: "Pune", note: "Wants a GST quote", externalId: "form-1234" } },
    response: { leadId: "0193…", contactId: "0193…", assignedTo: { id: "0193…", name: "Ravi" }, status: "ASSIGNED" },
  },
  {
    method: "GET",
    path: "/v1/reports/spend",
    summary: "Spending in a month",
    description: "What the dialer spent on AI and transcription in a UTC month.",
    scope: "reports:read",
    query: [{ name: "month", description: "yyyy-mm", example: "2026-12", required: true }],
    response: { app: "uic", month: "2026-12", updatedAt: "2026-12-19T10:00:00.000Z", lines: [{ vendor: "anthropic", feature: "summary", kind: "usage", units: 120, unit: "calls", usd: 4.2, estimated: false }] },
  },
];

ENDPOINTS.push(...DATA_ENDPOINTS, ...WEBHOOK_ENDPOINTS, ...CONNECT_ENDPOINTS);

const ERRORS: [string, number, string][] = [
  ["UNAUTHORIZED", 401, "No key, or a wrong / revoked key"],
  ["FORBIDDEN_SCOPE", 403, "The key doesn't have the permission this needs"],
  ["API_OFF", 403, "An admin switched the API off"],
  ["INVALID_REQUEST", 400, "Something in the request is wrong; details say what"],
  ["INVALID_PHONE", 400, "No usable phone number in the lead"],
  ["NO_LEAD_SOURCE", 400, "The key isn't linked to a lead source"],
  ["REP_NOT_ALLOWED", 400, "The repEmail of a lead isn't a rep who can get leads from the key's lead source"],
  ["NOT_FOUND", 404, "No such endpoint or record"],
  ["CONFLICT", 409, "Can't be done right now; the message says why"],
  ["INVALID_GRANT", 400, "A connect code that is wrong, used or expired"],
  ["KEY_EXPIRED", 401, "The key's expiry date has passed; ask an admin for a new one"],
  ["IP_NOT_ALLOWED", 403, "The key is limited to certain addresses and this request came from another"],
  ["AUTHORIZATION_PENDING", 400, "Connect by code: the admin hasn't answered yet; poll again"],
  ["SLOW_DOWN", 400, "Connect by code: polling faster than `interval`"],
  ["ACCESS_DENIED", 400, "Connect by code: the admin didn't allow the app"],
  ["EXPIRED_TOKEN", 400, "Connect by code: the code expired; start again"],
  ["RATE_LIMITED", 429, "Too many requests; wait the Retry-After seconds"],
  ["INTERNAL", 500, "Our fault; try again later"],
];

const CODE_FOR_STATUS: Record<number, string> = { 400: "INVALID_REQUEST", 401: "UNAUTHORIZED", 403: "FORBIDDEN_SCOPE", 404: "NOT_FOUND", 409: "CONFLICT", 415: "INVALID_REQUEST", 429: "RATE_LIMITED" };

function sendError(reply: FastifyReply, req: FastifyRequest, status: number, code: string, message: string, details?: unknown) {
  return reply.code(status).send({ error: { code, message, ...(details !== undefined ? { details } : {}) }, requestId: req.id });
}

export function openApiSpec(baseUrl: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const e of ENDPOINTS) {
    paths[e.path] = {
      ...paths[e.path],
      [e.method.toLowerCase()]: {
        summary: e.summary,
        description: e.description + (e.scope ? `\n\nNeeds the \`${e.scope}\` permission.` : ""),
        security: e.noAuth ? [] : [{ apiKey: [] }],
        parameters: [
          ...[...e.path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "string", format: "uuid" } })),
          ...(e.query ?? []).map((q) => ({ name: q.name, in: "query", required: !!q.required, description: q.description, schema: { type: "string", example: q.example } })),
        ],
        ...(e.body ? { requestBody: { required: !e.body.optional, content: { "application/json": { schema: { type: "object" }, example: e.body.example } } } } : {}),
        responses: {
          ...(e.binary
            ? {
                "200": { description: "The file", content: { "audio/*": { schema: { type: "string", format: "binary" } } } },
                "206": { description: "Part of the file (Range request)", content: { "audio/*": { schema: { type: "string", format: "binary" } } } },
              }
            : e.status === 204
              ? { "204": { description: "Done (no body)" } }
              : { [String(e.status ?? 200)]: { description: "OK", content: { "application/json": { example: e.response } } } }),
          default: { description: "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "UIC Dialer API", version: "1", description: "Send leads to the dialer and read reports. Get a key in Settings > API & apps." },
    servers: [{ url: baseUrl }],
    components: {
      securitySchemes: { apiKey: { type: "http", scheme: "bearer", description: "A key from Settings > API & apps (starts with uic_)" } },
      schemas: {
        Error: {
          type: "object",
          properties: {
            error: { type: "object", properties: { code: { type: "string", enum: ERRORS.map((e) => e[0]) }, message: { type: "string" }, details: {} }, required: ["code", "message"] },
            requestId: { type: "string" },
          },
        },
      },
    },
    paths,
    // Events we POST to your webhook URL (OpenAPI 3.1 webhooks).
    webhooks: Object.fromEntries(
      EVENT_TYPES.map((t) => [
        t,
        {
          post: {
            summary: EVENTS[t].label,
            description: `Needs the \`${EVENTS[t].scope}\` permission. Check X-UIC-Signature; skip repeats by X-UIC-Event-Id.`,
            requestBody: { content: { "application/json": { example: { id: "0193…", type: t, createdAt: "2026-12-19T10:00:00.000Z", data: {} } } } },
            responses: { "200": { description: "Any 2xx means received" } },
          },
        },
      ]),
    ),
  };
}

/** Shown on /docs: checking a webhook's signature (Node). */
const VERIFY = `const crypto = require("crypto");
function fromUic(req, rawBody, secret) {
  const ts = req.headers["x-uic-timestamp"];
  const want = "v1=" + crypto.createHmac("sha256", secret).update(ts + "." + rawBody).digest("hex");
  const got = String(req.headers["x-uic-signature"] || "");
  const fresh = Math.abs(Date.now() / 1000 - Number(ts)) < 300;
  return fresh && got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}`;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const code = (s: string) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");

/** A plain HTML page (no scripts, so the strict CSP is fine) for whoever builds the other app. */
export function docsHtml(baseUrl: string) {
  const curl = (e: Endpoint) => {
    const q = e.query ? "?" + e.query.map((p) => `${p.name}=${p.example}`).join("&") : "";
    const lines = [`curl${e.method === "GET" ? "" : ` -X ${e.method}`} "${baseUrl}${e.path}${q}"` + (e.noAuth ? "" : " \\")];
    if (!e.noAuth) lines.push(`  -H "Authorization: Bearer $UIC_KEY"`);
    if (e.body) lines[lines.length - 1] += " \\", lines.push(`  -H "Content-Type: application/json" \\`, `  -d '${JSON.stringify(e.body.example)}'`);
    return lines.join("\n");
  };
  const endpoints = ENDPOINTS.map(
    (e) => `<section><h3><span class="m ${e.method}">${e.method}</span> <code>${esc(e.path)}</code> · ${esc(e.summary)}</h3>
<p>${code(e.description)}</p><p class="muted">Permission: ${e.noAuth ? "none (no key needed)" : e.scope ? `<code>${e.scope}</code>` : "any key"}</p>
${e.query ? `<p>Query: ${e.query.map((q) => `<code>${q.name}</code> (${esc(q.description)}${q.required ? ", required" : ""})`).join(", ")}</p>` : ""}
<pre>${esc(curl(e))}</pre><p class="muted">Answer${e.status ? ` (${e.status})` : ""}:</p>${e.status === 204 ? "<p>Nothing (204).</p>" : e.binary ? "<p>The audio file (send a <code>Range</code> header for part of it).</p>" : `<pre>${esc(JSON.stringify(e.response, null, 2))}</pre>`}</section>`,
  ).join("\n");
  const errs = ERRORS.map(([c, s, d]) => `<tr><td><code>${c}</code></td><td>${s}</td><td>${esc(d)}</td></tr>`).join("");
  const events = EVENT_TYPES.map((t) => `<tr><td><code>${t}</code></td><td>${esc(EVENTS[t].label)}</td><td><code>${EVENTS[t].scope}</code></td></tr>`).join("");
  const scopes = Object.entries(SCOPES).map(([s, d]) => `<tr><td><code>${s}</code></td><td>${esc(d)}</td></tr>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>UIC Dialer API</title><style>
body{font:15px/1.55 system-ui,sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem;color:#1a1a1a}
h1{margin-bottom:.2rem}h2{margin-top:2.2rem;border-bottom:1px solid #ddd;padding-bottom:.3rem}h3{font-size:1.05rem}
code{background:#f3f3f3;padding:.1rem .3rem;border-radius:4px;font-size:.9em}pre{background:#f6f6f6;padding:.8rem;border-radius:6px;overflow:auto;font-size:.85em}
.muted{color:#666}.m{font-size:.75rem;font-weight:700;padding:.15rem .4rem;border-radius:4px;color:#fff}.GET{background:#2563eb}.POST{background:#16a34a}.PATCH{background:#b45309}.DELETE{background:#dc2626}
table{border-collapse:collapse;width:100%}td{border-top:1px solid #eee;padding:.35rem .5rem;vertical-align:top}section{margin:1.6rem 0}
@media(prefers-color-scheme:dark){:root{color-scheme:dark}body{background:#111;color:#eee}a{color:#7ab7ff}code,pre{background:#222}td{border-color:#333}.muted{color:#aaa}}
</style></head><body>
<h1>UIC Dialer API</h1><p class="muted">Version 1 · <a href="/v1/openapi.json">OpenAPI spec</a> (import it into Postman, Zapier or any tool)</p>
<h2>Start in 3 steps</h2><ol>
<li>An admin opens <b>Settings &gt; API &amp; apps</b>, clicks <b>Connect app</b>, picks what it may do and copies the key (shown once).</li>
<li>Send the key on every request: <code>Authorization: Bearer uic_…</code></li>
<li>Check it works: <code>GET ${esc(baseUrl)}/v1/me</code></li></ol>
<h2>Connect in one click</h2><p>Instead of copying a key by hand, send an admin to this link (from a button in your app):</p>
<pre>${esc(baseUrl)}/connect?app_name=My%20CRM&amp;scopes=calls:read,contacts:read&amp;redirect_uri=https://crm.example.com/uic/callback&amp;state=RANDOM</pre>
<ol><li>The admin signs in, sees what your app asks for, and clicks <b>Approve</b>.</li>
<li>We send them back to <code>redirect_uri?code=…&amp;state=…</code>. Check <code>state</code> is the one you sent.</li>
<li>Your server swaps the code for a key with <code>POST /v1/connect/token</code> (below) and stores it; it is shown once.</li></ol>
<p>Optional: <code>webhook_url</code> and <code>events</code> (comma-separated) set up live updates in the same step, and <code>code_challenge</code> (PKCE, S256) protects the code. <code>redirect_uri</code> must be https (http only for localhost).</p>
<h2>Connect by code (no browser)</h2><p>For desktop tools and scripts: <code>POST /v1/connect/device</code> with <code>app_name</code> and <code>scopes</code>. Show the <code>user_code</code> (like <code>BCDF-GHJK</code>) and <code>verification_uri</code>; an admin opens it, types the code and approves. Meanwhile poll <code>POST /v1/connect/token</code> with <code>{"grant_type":"device_code","device_code":"…"}</code> every 5 seconds until you get the key.</p>
<h2>Key limits</h2><p>An admin can give a key an <b>expiry date</b> (then <code>KEY_EXPIRED</code>) and a list of <b>allowed addresses</b> (IPs or ranges like <code>203.0.113.0/24</code>; others get <code>IP_NOT_ALLOWED</code>). The older <code>X-UIC-Lead-Token</code> and Sales OS tokens still work until an admin switches them off; move to a key from Settings &gt; API &amp; apps.</p>
<h2>Live updates (webhooks)</h2><p>Add a webhook (<code>POST /v1/webhooks</code>, or an admin in Settings &gt; API &amp; apps) and we POST each event to it as JSON:</p>
<pre>{ "id": "0193…", "type": "call.transcribed", "createdAt": "2026-12-19T10:00:00.000Z", "data": { …the same as GET /v1/data/calls/{id}… } }</pre>
<table>${events}</table>
<p><b>Check it came from us.</b> Each request has <code>X-UIC-Timestamp</code> and <code>X-UIC-Signature: v1=&lt;hex&gt;</code>: the HMAC-SHA256 of <code>timestamp + "." + body</code> with your webhook secret. Compare in constant time and refuse timestamps older than 5 minutes.</p>
<pre>${esc(VERIFY)}</pre>
<p><b>Answer with any 2xx quickly</b> (do slow work afterwards). Anything else is tried again after 1 min, 5 min, 30 min, 2 h, then every 6 h, up to 8 tries (an admin can change the timeout, tries and pause limit). After 50 failures in a row the webhook is paused until it is switched on again.</p>
<p>An event can arrive more than once and out of order: skip repeats by <code>X-UIC-Event-Id</code>, and read the record again if order matters. <b>Send test</b> sends a <code>ping</code> event.</p>
<h2>Endpoints</h2>${endpoints}
<h2>Permissions</h2><table>${scopes}</table>
<h2>Errors</h2><p>Every error looks the same. Quote <code>requestId</code> when asking for help.</p>
<pre>{ "error": { "code": "FORBIDDEN_SCOPE", "message": "…" }, "requestId": "req-1a" }</pre><table>${errs}</table>
<h2>Limits</h2><p>Each key has its own requests-a-minute limit (120 unless an admin changes it). Over it you get <code>429</code> with a <code>Retry-After</code> header.</p>
</body></html>`;
}

export async function publicApiRoutes(app: FastifyInstance, deps: Deps) {
  const base = deps.config.PUBLIC_URL.replace(/\/$/, "");

  app.addHook("onSend", async (req, reply) => {
    reply.header("x-request-id", req.id);
  });
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      const status = err.statusCode;
      return sendError(reply, req, status, err.code && /^[A-Z_]+$/.test(err.code) ? err.code : (CODE_FOR_STATUS[status] ?? "INVALID_REQUEST"), err.message, err.extra);
    }
    if (err instanceof ZodError) {
      return sendError(reply, req, 400, "INVALID_REQUEST", "Invalid request", err.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return sendError(reply, req, status, CODE_FOR_STATUS[status] ?? "INVALID_REQUEST", (err as Error).message);
    req.log.error({ err }, "public api error");
    return sendError(reply, req, 500, "INTERNAL", "Internal error");
  });

  // Unknown /v1 addresses answer in the same error format (known routes, the phone app's included, match first).
  app.all("/v1/*", async (req) => {
    throw new HttpError(404, `No endpoint ${req.method} ${req.url.split("?")[0]}. See ${base}/docs`, "NOT_FOUND");
  });

  app.get("/v1/openapi.json", async () => openApiSpec(base));
  app.get("/docs", async (_req, reply) => reply.type("text/html; charset=utf-8").send(docsHtml(base)));

  app.get("/v1/me", { preHandler: requireApiKey(deps) }, async (req) => {
    const c = req.apiCaller!;
    const source = c.leadSourceId ? await deps.db.leadSource.findUnique({ where: { id: c.leadSourceId }, select: { id: true, name: true } }) : null;
    return { name: c.name, prefix: c.prefix, scopes: c.scopes.filter((s) => s in SCOPES), leadSource: source };
  });

  /**
   * Zoho workflow webhook (Leads, on create / edit when Lead Status changes): every UIC contact with that number
   * shows the new Zoho Lead Status at once. Read only for Zoho. Fields as URL params or a JSON body:
   * phone, mobile, status (Zoho merge fields ${Leads.Phone}, ${Leads.Mobile}, ${Leads.Lead Status}).
   */
  app.post("/v1/zoho/lead-status", { bodyLimit: 16 * 1024, preHandler: requireApiKey(deps, "zoho:webhook") }, async (req) => {
    const pick = (k: string) => {
      const b = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>)[k] : undefined;
      const v = b ?? (req.query as Record<string, unknown>)[k];
      return typeof v === "string" ? v.trim() : "";
    };
    if (!(await getCrmSettings(deps.db, deps.config)).pullZohoLeadStatus) return { updated: 0, note: "Showing Zoho's Lead Status is off in Settings > Zoho CRM" };
    const keys = [...new Set([pick("phone"), pick("mobile")].map((p) => p.replace(/\D/g, "")).map((d) => (d.length >= 10 ? d.slice(-10) : d)).filter((d) => d.length >= 6))];
    if (!keys.length) throw new HttpError(400, "Send phone or mobile (the Zoho Lead's number)");
    const status = pick("status").slice(0, 100) || null;
    const updated = await deps.db.$executeRaw`
      update contacts set zoho_lead_status = ${status}
      where right(regexp_replace(phone_e164, '[^0-9]', '', 'g'), 10) = any(${keys}::text[])
        and zoho_lead_status is distinct from ${status}`;
    return { updated };
  });

  app.post("/v1/leads", { bodyLimit: 64 * 1024, preHandler: requireApiKey(deps, "leads:write") }, async (req, reply) => {
    const r = await ingestLead(deps, req, { mayNameRep: true });
    if (r.status >= 400) return sendError(reply, req, r.status, String(r.body["code"] ?? "INVALID_REQUEST"), String(r.body["error"]));
    const { ok: _, ...lead } = r.body;
    return reply.code(r.status).send(lead);
  });

  await publicDataRoutes(app, deps);
  await webhookAppRoutes(app, deps);
  await connectTokenRoutes(app, deps);

  app.get("/v1/reports/spend", { preHandler: requireApiKey(deps, "reports:read") }, async (req) => {
    const m = SpendMonth.safeParse((req.query as { month?: unknown }).month);
    if (!m.success) throw new HttpError(400, "month must be yyyy-mm, e.g. 2026-12", "INVALID_REQUEST");
    return spendReport(deps.db, m.data);
  });
}
