
function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var ${name}`);
  return v;
}

export function loadConfig() {
  // Node 24 supports loading .env natively.
  try {
    process.loadEnvFile(".env");
  } catch {
    /* .env optional if vars are set by systemd */
  }
  const publicUrl = req("PUBLIC_URL").replace(/\/+$/, "");
  return {
    port: Number(process.env.PORT ?? 3939),
    publicUrl,
    mcpPath: "/Kapal",
    trustProxy: Number(process.env.TRUST_PROXY ?? 2),
    loginPassword: req("OAUTH_LOGIN_PASSWORD"),
    tokenStorePath: process.env.TOKEN_STORE_PATH ?? "./data/oauth.json",
    sanomaru: {
      gatewayUrl: process.env.SANOMARU_GATEWAY_URL ?? "http://127.0.0.1:8086/blue-lion/gateway",
      readUrl: process.env.SANOMARU_READ_URL ?? "http://127.0.0.1:8081/blue-lion/read",
      writeUrl: process.env.SANOMARU_WRITE_URL ?? "http://127.0.0.1:8083/blue-lion/write",
    },
    wiki: {
      apiUrl: req("WIKI_API_URL"),
      botUser: process.env.WIKI_BOT_USER,
      botPassword: process.env.WIKI_BOT_PASSWORD,
    },
  };
}
export type Config = ReturnType<typeof loadConfig>;
