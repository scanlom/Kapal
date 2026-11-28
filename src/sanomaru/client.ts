/** Read-only client for the Sanomaru Go services (localhost only). */
export interface SanomaruConfig {
  gatewayUrl: string; // e.g. http://127.0.0.1:8086/blue-lion/gateway
  readUrl: string; // e.g. http://127.0.0.1:8081/blue-lion/read
}

export class NotFoundError extends Error {}

export class SanomaruClient {
  constructor(private cfg: SanomaruConfig) {}

  private async get(base: string, path: string, query?: Record<string, string>): Promise<any> {
    const qs = query ? `?${new URLSearchParams(query)}` : "";
    const res = await fetch(`${base}/${path}${qs}`, {
      headers: { Accept: "application/json", "User-Agent": "Kapal-MCP/0.1" },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 500 || res.status === 404) throw new NotFoundError(`Sanomaru ${path}: HTTP ${res.status}`);
    if (!res.ok) throw new Error(`Sanomaru ${path}: HTTP ${res.status}`);
    return res.json();
  }

  gateway(path: string, query?: Record<string, string>) {
    return this.get(this.cfg.gatewayUrl, path, query);
  }
  read(path: string, query?: Record<string, string>) {
    return this.get(this.cfg.readUrl, path, query);
  }
}
