import { describe, expect, it } from "vitest";
import {
  authenticateClerkRequest,
  buildSignedWebhookCallbackUrl,
  CLERK_APPLICATION_ID,
  findMissingScopes,
  getClerkGitHubOAuthToken,
  isClerkConfigured,
  REQUIRED_GITHUB_OAUTH_SCOPES,
  resolveClerkUserIdentity,
  verifySignedWebhookUserParam,
} from "../src/integrations/clerk/auth.ts";

describe("Clerk authentication & server-side GitHub OAuth token retrieval", () => {
  it("tracks the dashboard-selected Clerk application and required GitHub OAuth scopes", () => {
    expect(CLERK_APPLICATION_ID).toBe("app_3NDv5ePG46m06SIFWzAEdUqx9oY");
    expect(REQUIRED_GITHUB_OAUTH_SCOPES).toEqual([
      "repo",
      "workflow",
      "read:org",
      "read:user",
      "user:email",
    ]);
    expect(isClerkConfigured({ secretKey: "sk_test_123", publishableKey: "pk_test_123" })).toBe(true);
    expect(isClerkConfigured({ secretKey: "", publishableKey: "pk_test_123" })).toBe(false);
  });

  it("verifies standard HTTP requests via Clerk authenticateRequest", async () => {
    const req = new Request("https://starling.codes/api/sync/snapshot", {
      headers: { authorization: "Bearer valid-jwt" },
    });
    const res = await authenticateClerkRequest(
      req,
      {
        secretKey: "sk_test_123",
        publishableKey: "pk_test_123",
        authorizedParties: ["https://starling.codes"],
      },
      {
        createClientImpl: (() => ({
          authenticateRequest: async () => ({
            isAuthenticated: true,
            toAuth: () => ({ userId: "user_2abcXYZ" }),
          }),
        })) as never,
      },
    );
    expect(res).toEqual({ authenticated: true, userId: "user_2abcXYZ" });
  });

  it("verifies WebSocket upgrades carrying Clerk JWT via ?token= query param", async () => {
    const req = new Request("https://starling.codes/api/sync/user/ws?token=ws-jwt-123");
    let receivedToken = "";
    const res = await authenticateClerkRequest(
      req,
      { secretKey: "sk_test_123", publishableKey: "pk_test_123" },
      {
        verifyTokenImpl: (async (token: string) => {
          receivedToken = token;
          return { sub: "user_ws_42" } as never;
        }) as never,
      },
    );
    expect(receivedToken).toBe("ws-jwt-123");
    expect(res).toEqual({ authenticated: true, userId: "user_ws_42" });
  });

  it("rejects unauthenticated requests cleanly without accessing DOs", async () => {
    const req = new Request("https://starling.codes/api/sync/snapshot");
    const res = await authenticateClerkRequest(
      req,
      { secretKey: "sk_test_123", publishableKey: "pk_test_123" },
      {
        createClientImpl: (() => ({
          authenticateRequest: async () => ({
            isAuthenticated: false,
            reason: "session-token-missing",
            toAuth: () => null,
          }),
        })) as never,
      },
    );
    expect(res.authenticated).toBe(false);
  });

  it("resolves Clerk user identity + GitHub external account & checks missing scopes", async () => {
    const identity = await resolveClerkUserIdentity(
      "user_2abc",
      { secretKey: "sk_test_123", publishableKey: "pk_test_123" },
      {
        createClientImpl: (() => ({
          users: {
            getUser: async () => ({
              id: "user_2abc",
              username: "crvouga",
              firstName: "Chris",
              lastName: "Vouga",
              imageUrl: "https://img.clerk.test/avatar.png",
              externalAccounts: [
                {
                  provider: "oauth_github",
                  providerUserId: "998877",
                  username: "crvouga",
                  approvedScopes: "repo read:org read:user user:email",
                  imageUrl: "https://avatars.githubusercontent.com/u/998877",
                },
              ],
            }),
          },
        })) as never,
      },
    );
    expect(identity.userId).toBe("user_2abc");
    expect(identity.githubConnected).toBe(true);
    expect(identity.githubLogin).toBe("crvouga");
    expect(identity.githubProviderUserId).toBe("998877");
    expect(identity.missingScopes).toEqual(["workflow"]);
  });

  it("retrieves GitHub OAuth token server-side and classifies expired/revoked/shared/missing_scope states", async () => {
    const cfg = { secretKey: "sk_test_123", publishableKey: "pk_test_123" };

    // Valid token with full scopes
    const ok = await getClerkGitHubOAuthToken("user_1", cfg, {
      requiredScopes: REQUIRED_GITHUB_OAUTH_SCOPES,
      nowMs: 1_700_000_000_000,
      deps: {
        createClientImpl: (() => ({
          users: {
            getUserOauthAccessToken: async () => ({
              data: [
                {
                  token: "gho_server_only_secret",
                  scopes: ["repo", "workflow", "read:org", "read:user", "user:email"],
                  expiresAt: 1_800_000_000,
                },
              ],
            }),
          },
        })) as never,
      },
    });
    expect(ok).toEqual({
      ok: true,
      token: "gho_server_only_secret",
      scopes: ["repo", "workflow", "read:org", "read:user", "user:email"],
      expiresAtMs: 1_800_000_000_000,
    });

    // Expired token
    const expired = await getClerkGitHubOAuthToken("user_1", cfg, {
      nowMs: 1_900_000_000_000,
      deps: {
        createClientImpl: (() => ({
          users: {
            getUserOauthAccessToken: async () => ({
              data: [{ token: "gho_old", scopes: ["repo"], expiresAt: 1_800_000_000 }],
            }),
          },
        })) as never,
      },
    });
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.code).toBe("expired");

    // Missing scope
    const missingScope = await getClerkGitHubOAuthToken("user_1", cfg, {
      requiredScopes: ["repo", "workflow"],
      deps: {
        createClientImpl: (() => ({
          users: {
            getUserOauthAccessToken: async () => ({
              data: [{ token: "gho_partial", scopes: ["read:user"] }],
            }),
          },
        })) as never,
      },
    });
    expect(missingScope.ok).toBe(false);
    if (!missingScope.ok) {
      expect(missingScope.code).toBe("missing_scope");
      expect(missingScope.missingScopes).toEqual(["repo", "workflow"]);
    }

    // Clerk shared credentials error
    const sharedCreds = await getClerkGitHubOAuthToken("user_1", cfg, {
      deps: {
        createClientImpl: (() => ({
          users: {
            getUserOauthAccessToken: async () => {
              throw { errors: [{ code: "oauth_shared_credentials_token_retrieval_not_supported" }] };
            },
          },
        })) as never,
      },
    });
    expect(sharedCreds.ok).toBe(false);
    if (!sharedCreds.ok) expect(sharedCreds.code).toBe("shared_credentials_unsupported");

    // Revoked grant
    const revoked = await getClerkGitHubOAuthToken("user_1", cfg, {
      deps: {
        createClientImpl: (() => ({
          users: {
            getUserOauthAccessToken: async () => {
              throw new Error("OAuth token revoked by user (invalid_grant)");
            },
          },
        })) as never,
      },
    });
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.code).toBe("revoked");
  });

  it("treats GitHub 'user' scope as satisfying read:user and user:email", () => {
    expect(findMissingScopes(["repo", "workflow", "read:org", "user"], REQUIRED_GITHUB_OAUTH_SCOPES)).toEqual(
      [],
    );
  });

  it("signs and verifies stateless webhook routing URLs bound to Clerk user IDs", async () => {
    const secret = "webhook-hmac-secret-test";
    const callbackUrl = await buildSignedWebhookCallbackUrl({
      appOrigin: "https://starling.codes",
      clerkUserId: "user_2abcXYZ",
      webhookSecret: secret,
    });
    expect(
      await verifySignedWebhookUserParam({ requestUrl: callbackUrl, webhookSecret: secret }),
    ).toBe("user_2abcXYZ");

    // Tampered user ID must fail verification
    const tampered = callbackUrl.replace("user_2abcXYZ", "user_attacker");
    expect(
      await verifySignedWebhookUserParam({ requestUrl: tampered, webhookSecret: secret }),
    ).toBeNull();
  });
});
