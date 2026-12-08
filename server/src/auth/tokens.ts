import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { EncryptJWT, SignJWT, jwtDecrypt, jwtVerify } from "jose";
import type { Db } from "../db.js";

export const ACCESS_TTL_S = 15 * 60;
/** A rotated refresh token presented again this soon is a retry or a race, not theft. */
export const REUSE_GRACE_MS = 60_000;
/** How old an unused replacement token may be for a late retry of the token before it to be accepted. */
export const LATE_RETRY_MAX_MS = 7 * 24 * 3600 * 1000;
const REFRESH_TTL_MS = 90 * 24 * 3600 * 1000;
// Kept from the app's old name (UIC Recorder): changing it would invalidate every signed-in phone and session.
const ISSUER = "uic-recorder";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const keyFrom = (secret: string) => createHash("sha256").update(secret).digest();

export interface AccessClaims {
  userId: string;
  deviceId: string;
}

export class TokenService {
  private readonly jwtKey: Uint8Array;
  private readonly sessionKey: Uint8Array;

  constructor(
    private readonly db: Db,
    jwtSecret: string,
    sessionSecret: string,
  ) {
    this.jwtKey = keyFrom(jwtSecret);
    this.sessionKey = keyFrom(sessionSecret);
  }

  // ---- App tokens -------------------------------------------------------

  async issueForDevice(userId: string, deviceId: string) {
    const accessToken = await new SignJWT({ did: deviceId, typ: "access" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(userId)
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime(`${ACCESS_TTL_S}s`)
      .sign(this.jwtKey);
    const refreshToken = randomBytes(32).toString("base64url");
    const row = await this.db.refreshToken.create({
      data: { deviceId, tokenHash: sha256(refreshToken), expiresAt: new Date(Date.now() + REFRESH_TTL_MS) },
    });
    return { accessToken, refreshToken, expiresIn: ACCESS_TTL_S, refreshTokenId: row.id };
  }

  async verifyAccess(token: string): Promise<AccessClaims> {
    const { payload } = await jwtVerify(token, this.jwtKey, { issuer: ISSUER, algorithms: ["HS256"] });
    if (payload["typ"] !== "access" || typeof payload.sub !== "string" || typeof payload["did"] !== "string") {
      throw new Error("Not an access token");
    }
    return { userId: payload.sub, deviceId: payload["did"] };
  }

  /**
   * Rotates a refresh token. Reusing an already-rotated token is treated as theft (the device is revoked and
   * all its tokens are invalidated), with two exceptions that get a fresh pair instead of signing the rep out:
   * - within REUSE_GRACE_MS of its rotation: a retry after a lost response, or two refreshes racing;
   * - later, when the token that replaced it was never used: the phone never received it (the reply was lost
   *   and the retry came after the grace window, e.g. a background job an hour later). That unused token is
   *   retired, so if someone else does hold it, their next refresh still revokes the device.
   */
  async rotate(refreshToken: string) {
    const row = await this.db.refreshToken.findUnique({
      where: { tokenHash: sha256(refreshToken) },
      include: { device: { include: { user: true } } },
    });
    if (!row) return null;
    const { device } = row;
    if (row.revokedAt) {
      // Only a token that was rotated (replacedBy set) gets the grace window; a logged-out token never does.
      const inGrace = row.replacedBy != null && Date.now() - row.revokedAt.getTime() <= REUSE_GRACE_MS;
      if (row.expiresAt < new Date() || device.revokedAt || !device.user.active) {
        if (!inGrace) await this.revokeDevice(row.deviceId);
        return null;
      }
      if (inGrace) return { ...(await this.issueForDevice(device.userId, device.id)), user: device.user };
      const successor = row.replacedBy ? await this.db.refreshToken.findUnique({ where: { id: row.replacedBy } }) : null;
      // Another late retry of this same token may have just retired the successor (two jobs on the phone
      // retrying together): that is the same lost reply, not theft.
      const justRetired =
        successor?.revokedAt != null && successor.replacedBy == null && Date.now() - successor.revokedAt.getTime() <= REUSE_GRACE_MS;
      const unused = successor != null && successor.revokedAt == null && Date.now() - successor.createdAt.getTime() <= LATE_RETRY_MAX_MS;
      if (!unused && !justRetired) {
        await this.revokeDevice(row.deviceId);
        return null;
      }
      const next = await this.issueForDevice(device.userId, device.id);
      // Retire the token the phone never got and point the old one at its new replacement, together: a retry
      // arriving in between must not find a retired successor with nothing in its place.
      await this.db.$transaction([
        this.db.refreshToken.updateMany({ where: { id: successor!.id, revokedAt: null }, data: { revokedAt: new Date() } }),
        this.db.refreshToken.update({ where: { id: row.id }, data: { replacedBy: next.refreshTokenId } }),
      ]);
      return { ...next, user: device.user };
    }
    if (row.expiresAt < new Date() || device.revokedAt || !device.user.active) return null;

    const next = await this.issueForDevice(device.userId, device.id);
    // Only succeeds if nobody rotated this token concurrently.
    const { count } = await this.db.refreshToken.updateMany({
      where: { id: row.id, revokedAt: null },
      data: { revokedAt: new Date(), replacedBy: next.refreshTokenId },
    });
    // Lost a race with a concurrent rotation of the same token: that is the grace case, so the pair just
    // issued stands (the other request's pair stays valid too).
    if (count === 0 && (await this.db.device.findUnique({ where: { id: device.id } }))?.revokedAt) {
      await this.db.refreshToken.updateMany({ where: { id: next.refreshTokenId }, data: { revokedAt: new Date() } });
      return null;
    }
    return { ...next, user: device.user };
  }

  async revokeRefresh(refreshToken: string): Promise<void> {
    await this.db.refreshToken.updateMany({
      where: { tokenHash: sha256(refreshToken), revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  /** Revokes the device and all its refresh tokens. False when no such device exists. */
  async revokeDevice(deviceId: string): Promise<boolean> {
    const now = new Date();
    const [d] = await this.db.$transaction([
      this.db.device.updateMany({ where: { id: deviceId }, data: { revokedAt: now } }),
      this.db.refreshToken.updateMany({ where: { deviceId, revokedAt: null }, data: { revokedAt: now } }),
    ]);
    return d.count > 0;
  }

  // ---- Dashboard session / OIDC state (encrypted cookies) ---------------

  async seal(payload: Record<string, unknown>, ttlSeconds: number): Promise<string> {
    return new EncryptJWT(payload)
      .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
      .setIssuer(ISSUER)
      .setIssuedAt()
      .setExpirationTime(`${ttlSeconds}s`)
      .encrypt(this.sessionKey);
  }

  async unseal(token: string): Promise<Record<string, unknown>> {
    const { payload } = await jwtDecrypt(token, this.sessionKey, { issuer: ISSUER });
    return payload;
  }
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(sha256(a));
  const bb = Buffer.from(sha256(b));
  return timingSafeEqual(ab, bb);
}
