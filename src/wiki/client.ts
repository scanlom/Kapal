/** Minimal read-only MediaWiki API client with optional bot-password login. */
export interface WikiConfig {
  apiUrl: string;
  botUser?: string;
  botPassword?: string;
}

export class WikiClient {
  private cookies = new Map<string, string>();
  private loggedIn = false;
  constructor(private cfg: WikiConfig) {}

  private cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  private storeCookies(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv.indexOf("=");
      this.cookies.set(kv.slice(0, i), kv.slice(i + 1));
    }
  }

  private async call(params: Record<string, string>, post = false): Promise<any> {
    const body = new URLSearchParams({ format: "json", formatversion: "2", ...params });
    const url = post ? this.cfg.apiUrl : `${this.cfg.apiUrl}?${body}`;
    const res = await fetch(url, {
      method: post ? "POST" : "GET",
      headers: {
        Cookie: this.cookieHeader(),
        "User-Agent": "Kapal-MCP/0.1",
        ...(post ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      body: post ? body : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    this.storeCookies(res);
    if (!res.ok) throw new Error(`MediaWiki HTTP ${res.status}`);
    const json = await res.json();
    if (json.error) throw new Error(`MediaWiki error: ${json.error.code}: ${json.error.info}`);
    return json;
  }

  private async login() {
    if (!this.cfg.botUser || !this.cfg.botPassword) return;
    const t = await this.call({ action: "query", meta: "tokens", type: "login" });
    const r = await this.call(
      {
        action: "login",
        lgname: this.cfg.botUser,
        lgpassword: this.cfg.botPassword,
        lgtoken: t.query.tokens.logintoken,
      },
      true,
    );
    if (r.login?.result !== "Success") throw new Error(`Wiki login failed: ${r.login?.reason ?? r.login?.result}`);
    this.loggedIn = true;
  }

  private async ensure() {
    if (!this.loggedIn) await this.login();
  }

  private async query(params: Record<string, string>) {
    await this.ensure();
    try {
      return await this.call({ action: "query", ...params });
    } catch (e) {
      // Session may have expired: re-login once.
      this.loggedIn = false;
      this.cookies.clear();
      await this.ensure();
      return await this.call({ action: "query", ...params });
    }
  }

  async getPage(title: string): Promise<{ title: string; exists: boolean; content?: string }> {
    const r = await this.query({
      prop: "revisions",
      rvprop: "content",
      rvslots: "main",
      titles: title,
      redirects: "1",
    });
    const page = r.query.pages[0];
    if (page.missing) return { title: page.title, exists: false };
    return { title: page.title, exists: true, content: page.revisions?.[0]?.slots?.main?.content ?? "" };
  }

  async search(q: string, limit = 10): Promise<{ title: string; snippet: string }[]> {
    const r = await this.query({
      list: "search",
      srsearch: q,
      srlimit: String(Math.min(Math.max(limit, 1), 50)),
    });
    return r.query.search.map((s: any) => ({
      title: s.title,
      snippet: String(s.snippet).replace(/<[^>]+>/g, ""),
    }));
  }
}
