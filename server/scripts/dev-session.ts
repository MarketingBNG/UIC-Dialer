// Local development only: creates (or reuses) a user and prints a dashboard session cookie, so the dashboard can be
// used without Google sign-in. Paste the printed value as cookie "uic_session" on http://localhost:5173 (devtools →
// Application → Cookies), or send it as a Cookie header with curl.
//   npx tsx scripts/dev-session.ts you@usaindiacfo.com [ADMIN|MANAGER|AGENT]
import { existsSync } from "node:fs";
import { SESSION_COOKIE, SESSION_TTL_S } from "../src/auth/guards.js";
import { TokenService } from "../src/auth/tokens.js";
import { loadConfig } from "../src/config.js";
import { createDb } from "../src/db.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const config = loadConfig();
if (config.NODE_ENV === "production") throw new Error("dev-session is disabled in production");

const email = (process.argv[2] ?? "dev@usaindiacfo.com").toLowerCase();
const role = (process.argv[3] ?? "ADMIN").toUpperCase() as "ADMIN" | "MANAGER" | "AGENT";
const db = createDb(config.DATABASE_URL);
const user = await db.user.upsert({ where: { email }, create: { email, role }, update: { role, active: true } });
const sealed = await new TokenService(db, config.JWT_SECRET, config.SESSION_SECRET).seal({ typ: "session", uid: user.id }, SESSION_TTL_S);
console.log(`${SESSION_COOKIE}=${sealed}`);
await db.$disconnect();
