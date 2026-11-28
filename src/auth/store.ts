import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

export interface TokenRecord {
  clientId: string;
  scopes: string[];
  expiresAt: number; // epoch seconds
  resource?: string;
}

export interface StoreData {
  clients: Record<string, OAuthClientInformationFull>;
  accessTokens: Record<string, TokenRecord>; // keyed by sha256 of token
  refreshTokens: Record<string, TokenRecord>;
}

/** Tiny JSON-file store. Tokens are stored hashed. */
export class JsonStore {
  data: StoreData = { clients: {}, accessTokens: {}, refreshTokens: {} };
  constructor(private path: string) {
    try {
      this.data = { ...this.data, ...JSON.parse(readFileSync(path, "utf8")) };
    } catch {
      /* first run */
    }
  }
  save() {
    const now = Date.now() / 1000;
    for (const t of [this.data.accessTokens, this.data.refreshTokens])
      for (const k of Object.keys(t)) if (t[k].expiresAt < now) delete t[k];
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}
