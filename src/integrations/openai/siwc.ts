/**
 * Official OpenAI Sign in with ChatGPT (SIWC) OAuth 2.0 + PKCE boundary.
 *
 * Verified against:
 * - https://developers.openai.com/siwc/request-client-id.md
 * - https://developers.openai.com/siwc/website.md
 * - https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server.md
 * - https://developers.openai.com/siwc/token-sharing-open-source/token-reference.md
 *
 * Commercial hosted services require an approved Sign in with ChatGPT OAuth client ID
 * from OpenAI (https://openai.com/form/sign-in-with-chatgpt-interest/).
 * When `OPENAI_SIWC_CLIENT_ID` is absent, this module explicitly reports the external
 * approval blocker and feature-gates the flow rather than repurposing local CLI tokens
 * or scraping browser sessions.
 */

export const OPENAI_SIWC_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "chatgpt.tokens.use.direct",
  "resource.invoke",
] as const;

export const OPENAI_SIWC_PARTNER_WAITLIST_URL =
  "https://openai.com/form/sign-in-with-chatgpt-interest/";

export interface SiwcConfig {
  readonly issuer: string;
  readonly clientId: string | null;
  readonly clientSecret?: string | null;
  readonly redirectUri: string;
}

export interface SiwcFeatureStatus {
  readonly enabled: boolean;
  readonly issuer: string;
  readonly blocker: string | null;
  readonly partnerApplicationUrl: string;
}

export interface SiwcTransaction {
  readonly state: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly nonce: string;
  readonly redirectUri: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export interface SiwcTokenResponse {
  readonly access_token: string;
  readonly refresh_token?: string;
  readonly id_token?: string;
  readonly token_type: string;
  readonly expires_in: number;
  readonly scope?: string;
  readonly earliest_refresh_at?: number;
}

export function getSiwcFeatureStatus(config: SiwcConfig): SiwcFeatureStatus {
  if (!config.clientId || config.clientId.trim().length === 0) {
    return {
      enabled: false,
      issuer: config.issuer,
      blocker:
        "Commercial Sign in with ChatGPT requires an approved OpenAI OAuth client ID (OPENAI_SIWC_CLIENT_ID). Use an OpenAI API key in Settings until partner OAuth approval is configured.",
      partnerApplicationUrl: OPENAI_SIWC_PARTNER_WAITLIST_URL,
    };
  }
  return {
    enabled: true,
    issuer: config.issuer,
    blocker: null,
    partnerApplicationUrl: OPENAI_SIWC_PARTNER_WAITLIST_URL,
  };
}

export async function createSiwcTransaction(
  redirectUri: string,
  nowMs: number,
): Promise<SiwcTransaction> {
  const state = randomBase64Url(24);
  const codeVerifier = randomBase64Url(48);
  const nonce = randomBase64Url(24);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(codeVerifier),
  );
  const codeChallenge = bytesToBase64Url(new Uint8Array(digest));
  return {
    state,
    codeVerifier,
    codeChallenge,
    nonce,
    redirectUri,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + 10 * 60 * 1_000,
  };
}

export function buildSiwcAuthorizationUrl(
  config: SiwcConfig,
  tx: SiwcTransaction,
): string {
  if (!config.clientId) {
    throw new Error("Sign in with ChatGPT is disabled: OPENAI_SIWC_CLIENT_ID is not configured");
  }
  const url = new URL("/oauth/authorize", config.issuer);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", tx.redirectUri);
  url.searchParams.set("scope", OPENAI_SIWC_SCOPES.join(" "));
  url.searchParams.set("state", tx.state);
  url.searchParams.set("nonce", tx.nonce);
  url.searchParams.set("code_challenge", tx.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("audience", "https://api.openai.com/v1");
  return url.toString();
}

export async function exchangeSiwcCode(params: {
  config: SiwcConfig;
  code: string;
  codeVerifier: string;
  fetchImpl?: typeof fetch;
}): Promise<SiwcTokenResponse> {
  if (!params.config.clientId) {
    throw new Error("Sign in with ChatGPT is disabled: OPENAI_SIWC_CLIENT_ID is not configured");
  }
  const tokenUrl = new URL("/oauth/token", params.config.issuer);
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: params.config.clientId,
    code: params.code,
    redirect_uri: params.config.redirectUri,
    code_verifier: params.codeVerifier,
  });
  if (params.config.clientSecret) {
    form.set("client_secret", params.config.clientSecret);
  }
  const res = await (params.fetchImpl ?? fetch)(tokenUrl.toString(), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (!res.ok) {
    throw new Error(`SIWC token exchange failed with status ${res.status}`);
  }
  return (await res.json()) as SiwcTokenResponse;
}

export async function refreshSiwcToken(params: {
  config: SiwcConfig;
  refreshToken: string;
  fetchImpl?: typeof fetch;
}): Promise<SiwcTokenResponse> {
  if (!params.config.clientId) {
    throw new Error("Sign in with ChatGPT is disabled: OPENAI_SIWC_CLIENT_ID is not configured");
  }
  const tokenUrl = new URL("/oauth/token", params.config.issuer);
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: params.config.clientId,
    refresh_token: params.refreshToken,
  });
  if (params.config.clientSecret) {
    form.set("client_secret", params.config.clientSecret);
  }
  const res = await (params.fetchImpl ?? fetch)(tokenUrl.toString(), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (!res.ok) {
    throw new Error(`SIWC token refresh failed with status ${res.status}`);
  }
  return (await res.json()) as SiwcTokenResponse;
}

/**
 * Official Codex app-server CLI configuration args for ChatGPT plan usage via SIWC
 * (https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server.md).
 * Note: The raw bearer token is injected in the Cloudflare Worker `Outbound` proxy;
 * inside the sandbox process `ACCESS_TOKEN` carries only an opaque proxy sentinel.
 */
export function buildCodexSiwcProviderArgs(baseUrl = "https://api.openai.com/v1"): string[] {
  return [
    "-c",
    'model_provider="openai_chatgpt_plan"',
    "-c",
    'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
    "-c",
    `model_providers.openai_chatgpt_plan.base_url="${baseUrl}"`,
    "-c",
    'model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"',
    "-c",
    'model_providers.openai_chatgpt_plan.wire_api="responses"',
    "-c",
    "model_providers.openai_chatgpt_plan.requires_openai_auth=false",
    "-c",
    "model_providers.openai_chatgpt_plan.supports_websockets=false",
  ];
}

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
