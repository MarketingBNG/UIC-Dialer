import * as client from "openid-client";

/**
 * Google sign-in for the web dashboard (authorization code + PKCE + state + nonce).
 * Google's addresses are read when first needed and kept, never as a condition for starting: a moment without internet
 * at an update used to crash the whole server over and over while people were working.
 */
export class DashboardOidc {
  private readonly redirectUri: string;
  private loading: Promise<client.Configuration> | undefined;

  constructor(
    publicUrl: string,
    private readonly discover: () => Promise<client.Configuration>,
    private readonly retryMs = 1000,
  ) {
    this.redirectUri = new URL("/auth/google/callback", publicUrl).href;
  }

  static create(clientId: string, clientSecret: string, publicUrl: string): DashboardOidc {
    return new DashboardOidc(publicUrl, () => client.discovery(new URL("https://accounts.google.com"), clientId, clientSecret));
  }

  /** Google's settings: 3 tries, shared by everyone waiting; a failure isn't kept, so the next sign-in tries again. */
  ready(): Promise<client.Configuration> {
    this.loading ??= this.load().catch((err: unknown) => {
      this.loading = undefined;
      throw err;
    });
    return this.loading;
  }

  private async load(): Promise<client.Configuration> {
    for (let left = 2; ; left--) {
      try {
        return await this.discover();
      } catch (err) {
        if (left === 0) throw err;
        await new Promise((r) => setTimeout(r, this.retryMs));
      }
    }
  }

  async start() {
    const config = await this.ready();
    const verifier = client.randomPKCECodeVerifier();
    const state = client.randomState();
    const nonce = client.randomNonce();
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: this.redirectUri,
      scope: "openid email profile",
      code_challenge: await client.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
      state,
      nonce,
      prompt: "select_account",
    });
    return { url: url.href, verifier, state, nonce };
  }

  async finish(currentUrl: URL, checks: { verifier: string; state: string; nonce: string }) {
    const tokens = await client.authorizationCodeGrant(await this.ready(), currentUrl, {
      pkceCodeVerifier: checks.verifier,
      expectedState: checks.state,
      expectedNonce: checks.nonce,
      idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (!claims) throw new Error("No ID token");
    return claims as Record<string, unknown>;
  }
}
