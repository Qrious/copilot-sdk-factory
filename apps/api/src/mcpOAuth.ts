import { createHash, randomBytes } from "node:crypto";
import { HttpError, type McpOAuth } from "@cf/shared";

/**
 * OAuth sign-in for remote MCP servers, as the MCP authorization spec has it:
 * the server says where its authorization server is (protected resource
 * metadata, RFC 9728), that server says where to sign in and get tokens
 * (RFC 8414), the factory registers itself as a client when it may
 * (RFC 7591), and the person signs in in their own browser with PKCE.
 *
 * All of it happens on the control side. The API keeps the tokens, renews
 * them, and hands the broker a ready Authorization header; a session pod
 * never gets a token, a client secret or the server's address.
 *
 * Every address must be https, and nothing a remote server answered is put
 * into an error message a person sees.
 */

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** What discovery finds out about a server. */
export type Discovered = Pick<McpOAuth, "issuer" | "authorizationEndpoint" | "tokenEndpoint" | "registrationEndpoint" | "resource" | "scopes">;

/** Renew a token this long before it runs out, so a request the broker forwards never goes out with a token about to end. */
export const RENEW_BEFORE_MS = 5 * 60_000;
/** How long a person has to finish signing in. */
export const SIGN_IN_MS = 10 * 60_000;
const CLIENT_NAME = "Copilot Factory";
const MAX_BODY = 200_000;

function secure(value: unknown, what: string): string {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new HttpError(502, `The MCP server's sign-in setup has no usable ${what}`);
  }
  if (url.protocol !== "https:") throw new HttpError(502, `The MCP server's ${what} does not use https, so the factory will not use it`);
  return url.toString();
}

const base64url = (bytes: Buffer) => bytes.toString("base64url");

/** The PKCE challenge for a verifier (S256). */
export function challenge(verifier: string): string {
  return base64url(createHash("sha256").update(verifier).digest());
}

/** One parameter of a WWW-Authenticate header, such as resource_metadata. */
export function challengeParam(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  const match = new RegExp(`(?:^|[\\s,])${name}\\s*=\\s*(?:"([^"]*)"|([^\\s,]+))`, "i").exec(header);
  return match ? (match[1] ?? match[2]) : undefined;
}

/** Where a well-known document for an address with a path lives: the suffix goes between host and path. */
export function wellKnown(address: string, suffix: string): string[] {
  const url = new URL(address);
  const path = url.pathname.replace(/\/+$/, "");
  const withPath = `${url.origin}/.well-known/${suffix}${path}`;
  const plain = `${url.origin}/.well-known/${suffix}`;
  return path ? [withPath, plain] : [plain];
}

/** Whether an answer is a redirect that was not followed. */
const redirected = (response: Response) => response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);

export class McpOAuthFlow {
  private fetch: Fetch;
  /** The clock, replaceable in tests. */
  readonly now: () => number;

  constructor(options: { fetch?: Fetch; now?: () => number } = {}) {
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? Date.now;
  }

  /**
   * One request, to an https address, that never follows a redirect: a
   * redirect could lead to plain http or to another host, with a code or a
   * token in the request. Discovery gets a redirect back as an answer it does
   * not use (`manual`); registration and token requests fail on one (`error`).
   */
  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    if (!url.startsWith("https://")) throw new HttpError(502, "The factory only talks to a sign-in server over https");
    try {
      return await this.fetch(url, { redirect: "manual", ...init, signal: AbortSignal.timeout(10_000) });
    } catch {
      throw new HttpError(502, `Could not reach ${new URL(url).host}. Check the address and that this machine can reach it.`);
    }
  }

  private async json(url: string): Promise<Record<string, unknown> | undefined> {
    const response = await this.request(url, { headers: { accept: "application/json" } });
    // A redirect is not followed: the document is taken as not there.
    if (!response.ok || redirected(response)) return undefined;
    try {
      const body: unknown = JSON.parse((await response.text()).slice(0, MAX_BODY));
      return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Finds the server's authorization server. Throws when the server does not offer OAuth. */
  async discover(serverUrl: string): Promise<Discovered> {
    const resource = secure(serverUrl, "address");
    // An MCP server that wants a sign-in answers 401 and says where its metadata is.
    const first = await this.request(resource, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: CLIENT_NAME, version: "1" } } }),
    });
    void first.body?.cancel().catch(() => {});
    if (redirected(first)) throw new HttpError(400, "This address answers with a redirect to another one, which the factory does not follow. Give the server's final address.");
    const header = first.status === 401 ? first.headers.get("www-authenticate") : null;
    const pointed = challengeParam(header, "resource_metadata");
    const asked = challengeParam(header, "scope");

    let metadata: Record<string, unknown> | undefined;
    for (const url of [...(pointed ? [secure(pointed, "metadata address")] : []), ...wellKnown(resource, "oauth-protected-resource")]) {
      metadata = await this.json(url);
      if (metadata) break;
    }
    const servers = Array.isArray(metadata?.authorization_servers) ? metadata.authorization_servers : [];
    // Servers from before the metadata existed are their own authorization server.
    const issuer = secure(servers[0] ?? new URL(resource).origin, "authorization server");

    let auth: Record<string, unknown> | undefined;
    for (const url of [...wellKnown(issuer, "oauth-authorization-server"), ...wellKnown(issuer, "openid-configuration"), `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`]) {
      auth = await this.json(url);
      if (auth?.authorization_endpoint && auth.token_endpoint) break;
      auth = undefined;
    }
    if (!auth) {
      throw new HttpError(400, first.status === 401 || metadata
        ? "This server asks for a sign-in, but does not say where to sign in the way MCP's OAuth expects. Use an API key header instead, if it has one."
        : "This server does not offer OAuth sign-in. Choose no sign-in, or an API key header.");
    }
    const methods = auth.code_challenge_methods_supported;
    if (Array.isArray(methods) && !methods.includes("S256")) throw new HttpError(400, "This server's sign-in does not support PKCE (S256), which the factory requires");
    const scopes = asked?.split(/\s+/).filter(Boolean) ?? (Array.isArray(metadata?.scopes_supported) ? metadata.scopes_supported.map(String) : undefined);
    return {
      issuer,
      authorizationEndpoint: secure(auth.authorization_endpoint, "sign-in page"),
      tokenEndpoint: secure(auth.token_endpoint, "token address"),
      ...(auth.registration_endpoint ? { registrationEndpoint: secure(auth.registration_endpoint, "registration address") } : {}),
      resource,
      ...(scopes && scopes.length > 0 ? { scopes: scopes.slice(0, 50) } : {}),
    };
  }

  /** Registers the factory as a client, when it has no client for this redirect address yet. */
  private async client(oauth: McpOAuth, redirectUri: string): Promise<McpOAuth> {
    if (oauth.clientId && (!oauth.registered || oauth.redirectUri === redirectUri)) return oauth;
    if (!oauth.registrationEndpoint) {
      throw new HttpError(400, "This server does not let the factory register itself. Register a client with it by hand (redirect address: " + redirectUri + ") and fill in its client ID under Advanced.");
    }
    const response = await this.request(oauth.registrationEndpoint, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: CLIENT_NAME, redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
        token_endpoint_auth_method: "none", ...(oauth.scopes ? { scope: oauth.scopes.join(" ") } : {}),
      }),
    });
    const body = response.ok ? ((await response.json().catch(() => undefined)) as Record<string, unknown> | undefined) : undefined;
    if (typeof body?.client_id !== "string") throw new HttpError(502, `The sign-in server refused to register the factory (it answered ${response.status}). Register a client by hand and fill in its client ID under Advanced.`);
    const { accessToken: _a, refreshToken: _r, expiresAt: _e, signedInAt: _s, ...rest } = oauth;
    return { ...rest, clientId: body.client_id, ...(typeof body.client_secret === "string" ? { clientSecret: body.client_secret } : { clientSecret: undefined }), registered: true, redirectUri };
  }

  /** Where to send the person's browser, and the state to remember until they come back. */
  async start(oauth: McpOAuth, redirectUri: string): Promise<{ url: string; oauth: McpOAuth }> {
    const ready = await this.client(oauth, redirectUri);
    const state = base64url(randomBytes(32));
    const verifier = base64url(randomBytes(48));
    const url = new URL(ready.authorizationEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", ready.clientId!);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge(verifier));
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("resource", ready.resource);
    if (ready.scopes) url.searchParams.set("scope", ready.scopes.join(" "));
    return { url: url.toString(), oauth: { ...ready, pending: { state, verifier, redirectUri, startedAt: new Date(this.now()).toISOString() } } };
  }

  private async token(oauth: McpOAuth, grant: Record<string, string>): Promise<McpOAuth | "refused"> {
    const form = new URLSearchParams({ ...grant, client_id: oauth.clientId ?? "", resource: oauth.resource });
    if (oauth.clientSecret) form.set("client_secret", oauth.clientSecret);
    const response = await this.request(oauth.tokenEndpoint, {
      method: "POST",
      // A redirect would carry the code or the refresh token to another address.
      redirect: "error",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form.toString(),
    });
    if (response.status >= 400 && response.status < 500) return "refused";
    const body = response.ok ? ((await response.json().catch(() => undefined)) as Record<string, unknown> | undefined) : undefined;
    if (!body) throw new HttpError(502, `The sign-in server answered ${response.status} when asked for a token`);
    if (typeof body.access_token !== "string" || !body.access_token || /[\r\n]/.test(body.access_token)) return "refused";
    if (typeof body.token_type === "string" && body.token_type.toLowerCase() !== "bearer") throw new HttpError(502, "The sign-in server gave a kind of token the factory cannot use (not a bearer token)");
    const seconds = Number(body.expires_in);
    const { pending: _p, problem: _q, expiresAt: _e, ...rest } = oauth;
    return {
      ...rest,
      accessToken: body.access_token,
      // A server that does not rotate refresh tokens leaves the old one valid.
      ...(typeof body.refresh_token === "string" ? { refreshToken: body.refresh_token } : {}),
      ...(Number.isFinite(seconds) && seconds > 0 ? { expiresAt: new Date(this.now() + seconds * 1000).toISOString() } : {}),
    };
  }

  /** The person came back with a code: trade it for tokens. */
  async finish(oauth: McpOAuth, code: string): Promise<McpOAuth> {
    const pending = oauth.pending;
    if (!pending) throw new HttpError(400, "No sign-in is waiting for this server. Start again from the board.");
    const result = await this.token(oauth, { grant_type: "authorization_code", code, redirect_uri: pending.redirectUri, code_verifier: pending.verifier });
    if (result === "refused") throw new HttpError(502, "The sign-in server did not accept the sign-in. Start again from the board.");
    return { ...result, signedInAt: new Date(this.now()).toISOString() };
  }

  /** Whether the stored token needs renewing before it is used. */
  due(oauth: McpOAuth): boolean {
    return oauth.expiresAt !== undefined && Date.parse(oauth.expiresAt) - this.now() < RENEW_BEFORE_MS;
  }

  /** Whether the stored token can still be sent as it is. */
  usable(oauth: McpOAuth): boolean {
    return Boolean(oauth.accessToken) && (oauth.expiresAt === undefined || Date.parse(oauth.expiresAt) > this.now());
  }

  /**
   * Renews the access token. A refusal ends the sign-in (the person signs in
   * again); a server that cannot be reached throws, and the old token stays.
   */
  async refresh(oauth: McpOAuth): Promise<McpOAuth> {
    const ended = (): McpOAuth => {
      const { accessToken: _a, refreshToken: _r, expiresAt: _e, ...rest } = oauth;
      return { ...rest, problem: "The sign-in ran out. Sign in again." };
    };
    if (!oauth.refreshToken) return ended();
    const result = await this.token(oauth, { grant_type: "refresh_token", refresh_token: oauth.refreshToken });
    return result === "refused" ? ended() : result;
  }
}
