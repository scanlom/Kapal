import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type {
  OAuthClientInformationFull,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  InvalidGrantError,
  InvalidClientMetadataError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { JsonStore, type TokenRecord } from "./store.js";

const ACCESS_TTL = 60 * 60; // 1h
const REFRESH_TTL = 60 * 60 * 24 * 30; // 30d
const CODE_TTL = 5 * 60;
const PENDING_TTL = 10 * 60;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function allowedRedirect(uri: string): boolean {
  if (uri === "https://claude.ai/api/mcp/auth_callback") return true;
  try {
    const u = new URL(uri);
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

interface Pending {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  expires: number;
}
interface CodeRec extends Pending {}

export class KapalProvider implements OAuthServerProvider {
  private pending = new Map<string, Pending>();
  private codes = new Map<string, CodeRec>();
  private failures = new Map<string, { n: number; until: number }>();

  constructor(
    private store: JsonStore,
    private loginPassword: string,
    private mcpResource: URL,
  ) {}

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (id) => this.store.data.clients[id],
      registerClient: (meta) => {
        for (const uri of meta.redirect_uris ?? [])
          if (!allowedRedirect(String(uri)))
            throw new InvalidClientMetadataError(`redirect_uri not allowed: ${uri}`);
        const client = {
          ...meta,
          client_id: randomUUID(),
          client_id_issued_at: Math.floor(Date.now() / 1000),
        } as OAuthClientInformationFull;
        this.store.data.clients[client.client_id] = client;
        this.store.save();
        return client;
      },
    };
  }

  /** Step 1: show the password form. */
  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    this.gc();
    const id = randomBytes(24).toString("base64url");
    this.pending.set(id, { client, params, expires: Date.now() + PENDING_TTL * 1000 });
    this.renderForm(res, id);
  }

  private renderForm(res: Response, id: string, error?: string) {
    res
      .status(error ? 401 : 200)
      .set({ "Cache-Control": "no-store", "Content-Type": "text/html; charset=utf-8" })
      .send(`<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Kapal sign-in</title>
<style>body{font-family:system-ui;max-width:22rem;margin:4rem auto;padding:0 1rem}
input,button{font-size:1rem;padding:.6rem;width:100%;box-sizing:border-box;margin:.4rem 0}
.e{color:#b00}</style></head><body><h1>Kapal</h1>
<p>Sign in to let Claude use your Kapal server.</p>
${error ? `<p class="e">${esc(error)}</p>` : ""}
<form method="post" action="/login">
<input type="hidden" name="id" value="${esc(id)}">
<input type="password" name="password" placeholder="Password" autofocus required>
<button type="submit">Sign in</button></form></body></html>`);
  }

  /** Step 2: POST /login handler. */
  loginHandler = (req: Request, res: Response) => {
    const id = String(req.body?.id ?? "");
    const password = String(req.body?.password ?? "");
    const p = this.pending.get(id);
    if (!p || p.expires < Date.now()) {
      this.pending.delete(id);
      res.status(400).send("Sign-in request expired. Start again from Claude.");
      return;
    }
    const ip = req.ip ?? "unknown";
    const f = this.failures.get(ip);
    if (f && f.until > Date.now()) {
      res.status(429).send("Too many attempts. Try again later.");
      return;
    }
    const a = createHash("sha256").update(password).digest();
    const b = createHash("sha256").update(this.loginPassword).digest();
    if (!timingSafeEqual(a, b)) {
      const n = (f?.n ?? 0) + 1;
      this.failures.set(ip, { n, until: n >= 5 ? Date.now() + 15 * 60_000 : 0 });
      this.renderForm(res, id, "Wrong password.");
      return;
    }
    this.failures.delete(ip);
    this.pending.delete(id);
    const code = randomBytes(32).toString("base64url");
    this.codes.set(code, { ...p, expires: Date.now() + CODE_TTL * 1000 });
    const url = new URL(p.params.redirectUri);
    url.searchParams.set("code", code);
    if (p.params.state) url.searchParams.set("state", p.params.state);
    res.redirect(302, url.toString());
  };

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string) {
    const rec = this.codes.get(code);
    if (!rec || rec.client.client_id !== client.client_id || rec.expires < Date.now())
      throw new InvalidGrantError("Invalid authorization code");
    return rec.params.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const rec = this.codes.get(code);
    if (!rec || rec.client.client_id !== client.client_id || rec.expires < Date.now())
      throw new InvalidGrantError("Invalid authorization code");
    if (redirectUri && redirectUri !== rec.params.redirectUri)
      throw new InvalidGrantError("redirect_uri mismatch");
    this.codes.delete(code); // single use
    return this.issue(client.client_id, rec.params.scopes ?? [], rec.params.resource);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
  ): Promise<OAuthTokens> {
    const key = sha(refreshToken);
    const rec = this.store.data.refreshTokens[key];
    if (!rec || rec.clientId !== client.client_id || rec.expiresAt < Date.now() / 1000)
      throw new InvalidGrantError("Invalid refresh token");
    delete this.store.data.refreshTokens[key]; // rotate
    return this.issue(
      client.client_id,
      scopes?.length ? scopes : rec.scopes,
      rec.resource ? new URL(rec.resource) : undefined,
    );
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const rec = this.store.data.accessTokens[sha(token)];
    if (!rec || rec.expiresAt < Date.now() / 1000) throw new InvalidTokenError("Invalid or expired token");
    return {
      token,
      clientId: rec.clientId,
      scopes: rec.scopes,
      expiresAt: rec.expiresAt,
      resource: rec.resource ? new URL(rec.resource) : undefined,
    };
  }

  async revokeToken(
    _client: OAuthClientInformationFull,
    req: { token: string },
  ): Promise<void> {
    const k = sha(req.token);
    delete this.store.data.accessTokens[k];
    delete this.store.data.refreshTokens[k];
    this.store.save();
  }

  private issue(clientId: string, scopes: string[], resource?: URL): OAuthTokens {
    const now = Math.floor(Date.now() / 1000);
    const access = randomBytes(32).toString("base64url");
    const refresh = randomBytes(32).toString("base64url");
    const res = (resource ?? this.mcpResource).href;
    const mk = (ttl: number): TokenRecord => ({ clientId, scopes, expiresAt: now + ttl, resource: res });
    this.store.data.accessTokens[sha(access)] = mk(ACCESS_TTL);
    this.store.data.refreshTokens[sha(refresh)] = mk(REFRESH_TTL);
    this.store.save();
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_TTL,
      refresh_token: refresh,
      scope: scopes.join(" "),
    };
  }

  private gc() {
    const now = Date.now();
    for (const [k, v] of this.pending) if (v.expires < now) this.pending.delete(k);
    for (const [k, v] of this.codes) if (v.expires < now) this.codes.delete(k);
  }
}
