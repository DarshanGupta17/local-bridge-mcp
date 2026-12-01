import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthenticationManager } from "./authenticationManager.js";
import type { Logger } from "../logger.js";

interface RegisteredClient {
  clientId: string;
  clientSecret?: string;
  clientName?: string;
  redirectUris: string[];
}

interface AuthCodeEntry {
  clientId: string;
  redirectUri: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  scope: string;
  expiresAt: number;
}

interface RefreshTokenEntry {
  clientId: string;
  scope: string;
  expiresAt: number;
}

export interface OAuthHandlerOptions {
  auth: AuthenticationManager;
  requireAuth: boolean;
  log: Logger;
}

const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FORM_BYTES = 64 * 1024;

export function getRequestOrigin(req: IncomingMessage): string {
  const protoHeader = req.headers["x-forwarded-proto"];
  const rawProto = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader;
  const proto = rawProto?.split(",")[0]?.trim() || "http";

  const hostHeader = req.headers["x-forwarded-host"] ?? req.headers["host"] ?? "127.0.0.1";
  const rawHost = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  const host = rawHost.split(",")[0]?.trim() || "127.0.0.1";

  return `${proto}://${host}`;
}

export class McpOAuthHandler {
  private readonly auth: AuthenticationManager;
  private readonly requireAuth: boolean;
  private readonly log: Logger;
  private readonly clients = new Map<string, RegisteredClient>();
  private readonly authCodes = new Map<string, AuthCodeEntry>();
  private readonly refreshTokens = new Map<string, RefreshTokenEntry>();

  constructor(options: OAuthHandlerOptions) {
    this.auth = options.auth;
    this.requireAuth = options.requireAuth;
    this.log = options.log;
  }

  /**
   * Handles OAuth discovery, registration, authorization, and token endpoints.
   * Returns true if the request was handled, false if the path is not an OAuth route.
   */
  async handleRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const pathname = url.pathname;
    const origin = getRequestOrigin(req);

    if (
      pathname === "/.well-known/oauth-protected-resource" ||
      pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return true;
      }
      sendJson(res, 200, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header", "query"],
        scopes_supported: ["mcp:tools"],
      });
      return true;
    }

    if (
      pathname === "/.well-known/oauth-authorization-server" ||
      pathname === "/.well-known/oauth-authorization-server/mcp" ||
      pathname === "/.well-known/openid-configuration" ||
      pathname === "/.well-known/openid-configuration/mcp"
    ) {
      if (req.method !== "GET") {
        sendMethodNotAllowed(res);
        return true;
      }
      sendJson(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256", "plain"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        scopes_supported: ["mcp:tools"],
      });
      return true;
    }

    if (pathname === "/oauth/register") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return true;
      }
      await this.handleRegister(req, res);
      return true;
    }

    if (pathname === "/oauth/authorize") {
      if (req.method === "GET") {
        this.handleAuthorizeGet(res, url);
        return true;
      }
      if (req.method === "POST") {
        await this.handleAuthorizePost(req, res);
        return true;
      }
      sendMethodNotAllowed(res);
      return true;
    }

    if (pathname === "/oauth/token") {
      if (req.method !== "POST") {
        sendMethodNotAllowed(res);
        return true;
      }
      await this.handleToken(req, res);
      return true;
    }

    return false;
  }

  private async handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: Record<string, unknown>;
    try {
      const raw = await readBodyString(req, MAX_FORM_BYTES);
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      sendJson(res, 400, { error: "invalid_client_metadata", error_description: "Malformed JSON body" });
      return;
    }

    const redirectUris = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter((u): u is string => typeof u === "string" && isValidRedirectUri(u))
      : [];
    const clientName = typeof body.client_name === "string" ? body.client_name : undefined;
    const authMethod =
      typeof body.token_endpoint_auth_method === "string"
        ? body.token_endpoint_auth_method
        : "client_secret_post";

    const clientId = `lb_client_${randomUUID()}`;
    const clientSecret = authMethod === "none" ? undefined : `lb_secret_${randomBytes(24).toString("hex")}`;

    this.clients.set(clientId, {
      clientId,
      clientSecret,
      clientName,
      redirectUris,
    });

    this.log.info(`OAuth dynamic client registered: ${clientName ?? clientId}`);

    sendJson(res, 201, {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_secret_expires_at: 0,
      redirect_uris: redirectUris,
      ...(clientName ? { client_name: clientName } : {}),
      token_endpoint_auth_method: authMethod,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  }

  private handleAuthorizeGet(res: ServerResponse, url: URL): void {
    const responseType = url.searchParams.get("response_type") ?? "";
    const clientId = url.searchParams.get("client_id") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const codeChallenge = url.searchParams.get("code_challenge") ?? "";
    const codeChallengeMethod = url.searchParams.get("code_challenge_method") ?? "S256";
    const scope = url.searchParams.get("scope") ?? "mcp:tools";

    if (responseType !== "code") {
      sendHtml(res, 400, renderErrorPage("Unsupported response_type. Expected 'code'."));
      return;
    }
    if (!redirectUri || !isValidRedirectUri(redirectUri)) {
      sendHtml(res, 400, renderErrorPage("Invalid or missing redirect_uri."));
      return;
    }

    const clientName = this.clients.get(clientId)?.clientName ?? (clientId || "MCP Client");
    sendHtml(
      res,
      200,
      renderAuthorizePage({
        clientName,
        clientId,
        redirectUri,
        state,
        codeChallenge,
        codeChallengeMethod,
        scope,
        requireAuth: this.requireAuth,
      })
    );
  }

  private async handleAuthorizePost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let params: URLSearchParams;
    try {
      const raw = await readBodyString(req, MAX_FORM_BYTES);
      params = new URLSearchParams(raw);
    } catch {
      sendHtml(res, 400, renderErrorPage("Invalid form submission."));
      return;
    }

    const action = params.get("action") ?? "authorize";
    const clientId = params.get("client_id") ?? "";
    const redirectUri = params.get("redirect_uri") ?? "";
    const state = params.get("state") ?? "";
    const codeChallenge = params.get("code_challenge") ?? "";
    const codeChallengeMethod = params.get("code_challenge_method") ?? "S256";
    const scope = params.get("scope") ?? "mcp:tools";
    const token = (params.get("token") ?? "").trim();

    if (!redirectUri || !isValidRedirectUri(redirectUri)) {
      sendHtml(res, 400, renderErrorPage("Invalid or missing redirect_uri."));
      return;
    }

    if (action === "deny") {
      const target = new URL(redirectUri);
      target.searchParams.set("error", "access_denied");
      if (state) {
        target.searchParams.set("state", state);
      }
      redirect(res, target.toString());
      return;
    }

    if (this.requireAuth) {
      const valid = await this.auth.validateToken(token);
      if (!valid) {
        const clientName = this.clients.get(clientId)?.clientName ?? (clientId || "MCP Client");
        sendHtml(
          res,
          403,
          renderAuthorizePage({
            clientName,
            clientId,
            redirectUri,
            state,
            codeChallenge,
            codeChallengeMethod,
            scope,
            requireAuth: this.requireAuth,
            error: "Invalid LocalBridge authentication token. Copy it from VS Code and try again.",
          })
        );
        return;
      }
    }

    this.pruneExpired();
    const code = `lb_code_${randomBytes(24).toString("hex")}`;
    this.authCodes.set(code, {
      clientId,
      redirectUri,
      codeChallenge: codeChallenge || undefined,
      codeChallengeMethod: codeChallenge ? codeChallengeMethod : undefined,
      scope,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    });

    const target = new URL(redirectUri);
    target.searchParams.set("code", code);
    if (state) {
      target.searchParams.set("state", state);
    }
    this.log.info(`OAuth authorization code issued for ${clientId || "MCP Client"}`);
    redirect(res, target.toString());
  }

  private async handleToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let params: URLSearchParams;
    try {
      const raw = await readBodyString(req, MAX_FORM_BYTES);
      const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
      if (contentType.includes("application/json")) {
        const json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        params = new URLSearchParams();
        for (const [k, v] of Object.entries(json)) {
          if (typeof v === "string") {
            params.set(k, v);
          }
        }
      } else {
        params = new URLSearchParams(raw);
      }
    } catch {
      sendJson(res, 400, { error: "invalid_request", error_description: "Malformed token request" });
      return;
    }

    const grantType = params.get("grant_type");

    if (grantType === "authorization_code") {
      const code = params.get("code") ?? "";
      const redirectUri = params.get("redirect_uri") ?? "";
      const codeVerifier = params.get("code_verifier") ?? "";
      const clientId = extractClientId(req, params);

      const entry = this.authCodes.get(code);
      this.authCodes.delete(code);

      if (!entry || entry.expiresAt < Date.now()) {
        this.log.error(`OAuth token error: invalid or expired code (known=${Boolean(entry)})`);
        sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid or expired authorization code" });
        return;
      }
      if (entry.redirectUri && redirectUri && entry.redirectUri !== redirectUri) {
        this.log.error(`OAuth token error: redirect_uri mismatch (expected=${entry.redirectUri}, got=${redirectUri})`);
        sendJson(res, 400, { error: "invalid_grant", error_description: "redirect_uri mismatch" });
        return;
      }
      if (entry.clientId && clientId && entry.clientId !== clientId) {
        this.log.error(`OAuth token error: client_id mismatch (expected=${entry.clientId}, got=${clientId})`);
        sendJson(res, 400, { error: "invalid_grant", error_description: "client_id mismatch" });
        return;
      }
      if (entry.codeChallenge && !verifyPkce(codeVerifier, entry.codeChallenge, entry.codeChallengeMethod)) {
        this.log.error("OAuth token error: PKCE verification failed");
        sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
        return;
      }

      const accessToken = this.requireAuth
        ? (await this.auth.getToken()) ?? (await this.auth.ensureToken())
        : "localbridge-no-auth";
      const refreshToken = `lb_refresh_${randomBytes(24).toString("hex")}`;
      this.refreshTokens.set(refreshToken, {
        clientId: entry.clientId,
        scope: entry.scope,
        expiresAt: Date.now() + REFRESH_TOKEN_TTL_MS,
      });

      this.log.info(`OAuth access token issued for ${entry.clientId || "MCP Client"}`);
      sendJson(res, 200, {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 86400,
        refresh_token: refreshToken,
        scope: entry.scope,
      });
      return;
    }

    if (grantType === "refresh_token") {
      const refreshToken = params.get("refresh_token") ?? "";
      const entry = this.refreshTokens.get(refreshToken);
      if (!entry || entry.expiresAt < Date.now()) {
        this.refreshTokens.delete(refreshToken);
        sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid or expired refresh token" });
        return;
      }

      const accessToken = this.requireAuth
        ? (await this.auth.getToken()) ?? (await this.auth.ensureToken())
        : "localbridge-no-auth";

      sendJson(res, 200, {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 86400,
        refresh_token: refreshToken,
        scope: entry.scope,
      });
      return;
    }

    sendJson(res, 400, { error: "unsupported_grant_type", error_description: "Unsupported grant_type" });
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [k, v] of this.authCodes.entries()) {
      if (v.expiresAt < now) {
        this.authCodes.delete(k);
      }
    }
    for (const [k, v] of this.refreshTokens.entries()) {
      if (v.expiresAt < now) {
        this.refreshTokens.delete(k);
      }
    }
  }
}

function verifyPkce(verifier: string, challenge: string, method = "S256"): boolean {
  if (!verifier) {
    return false;
  }
  if (method === "plain") {
    return verifier === challenge;
  }
  if (method === "S256") {
    const digest = createHash("sha256").update(verifier).digest("base64url");
    return digest === challenge;
  }
  return false;
}

function extractClientId(req: IncomingMessage, params: URLSearchParams): string {
  const fromBody = params.get("client_id");
  if (fromBody) {
    return fromBody;
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      return colon >= 0 ? decoded.slice(0, colon) : decoded;
    } catch {
      return "";
    }
  }
  return "";
}

function isValidRedirectUri(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function readBodyString(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(html);
}

function sendMethodNotAllowed(res: ServerResponse): void {
  res.writeHead(405, { "Content-Type": "text/plain" });
  res.end("Method Not Allowed");
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
  res.end();
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderErrorPage(message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>LocalBridge OAuth Error</title></head>
<body style="font-family:system-ui,sans-serif;background:#111;color:#eee;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0">
  <div style="max-width:440px;padding:24px;background:#1c1c1e;border:1px solid #333;border-radius:12px">
    <h2 style="margin-top:0">LocalBridge Authorization Error</h2>
    <p style="color:#f87171">${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
}

function renderAuthorizePage(opts: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  requireAuth: boolean;
  error?: string;
}): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Authorize LocalBridge</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1115; color: #e5e7eb; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 16px; }
    .card { width: 100%; max-width: 440px; background: #181b22; border: 1px solid #2b303b; border-radius: 14px; padding: 24px; box-sizing: border-box; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #9ca3af; line-height: 1.5; margin: 0 0 16px; }
    .error { background: #3b1d24; border: 1px solid #7f1d1d; color: #fca5a5; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 16px; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #374151; background: #0f1115; color: #f9fafb; font-size: 14px; margin-bottom: 16px; }
    .actions { display: flex; gap: 10px; }
    button { flex: 1; padding: 10px 14px; border-radius: 8px; border: none; font-size: 14px; font-weight: 600; cursor: pointer; }
    .primary { background: #3b82f6; color: #fff; }
    .secondary { background: #262b36; color: #d1d5db; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Authorize LocalBridge</h1>
    <p><strong>${escapeHtml(opts.clientName)}</strong> wants to connect to your LocalBridge VS Code workspace.</p>
    ${opts.error ? `<div class="error">${escapeHtml(opts.error)}</div>` : ""}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(opts.clientId)}">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(opts.redirectUri)}">
      <input type="hidden" name="state" value="${escapeHtml(opts.state)}">
      <input type="hidden" name="code_challenge" value="${escapeHtml(opts.codeChallenge)}">
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(opts.codeChallengeMethod)}">
      <input type="hidden" name="scope" value="${escapeHtml(opts.scope)}">
      ${
        opts.requireAuth
          ? `<label for="token">LocalBridge MCP Authentication Token</label>
             <input id="token" name="token" type="password" placeholder="local_..." required autofocus>`
          : ""
      }
      <div class="actions">
        <button type="submit" name="action" value="deny" class="secondary">Deny</button>
        <button type="submit" name="action" value="authorize" class="primary">Authorize</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}
