import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { loadConfig } from "./config.js";
import { JsonStore } from "./auth/store.js";
import { KapalProvider } from "./auth/provider.js";
import { WikiClient } from "./wiki/client.js";
import { registerWikiTools } from "./wiki/tools.js";
import { SanomaruClient } from "./sanomaru/client.js";
import { registerSanomaruTools } from "./sanomaru/tools.js";
import { registerSimfinTools } from "./sanomaru/simfin.js";
import { registerProjectionTools } from "./sanomaru/projections.js";

const cfg = loadConfig();
const resourceUrl = new URL(cfg.publicUrl + cfg.mcpPath);
const provider = new KapalProvider(new JsonStore(cfg.tokenStorePath), cfg.loginPassword, resourceUrl);
const wiki = new WikiClient(cfg.wiki);
const sanomaru = new SanomaruClient(cfg.sanomaru);

const app = express();
app.set("trust proxy", cfg.trustProxy);
app.disable("x-powered-by");

// OAuth: /.well-known/*, /authorize, /token, /register, /revoke
app.use(
  mcpAuthRouter({
    provider,
    issuerUrl: new URL(cfg.publicUrl),
    resourceServerUrl: resourceUrl,
    resourceName: "Kapal",
  }),
);
app.post("/login", express.urlencoded({ extended: false }), provider.loginHandler);

const auth = requireBearerAuth({
  verifier: provider,
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
  expectedResource: resourceUrl,
});

function buildServer() {
  const s = new McpServer({ name: "kapal", version: "0.1.0" });
  registerWikiTools(s, wiki);
  registerSanomaruTools(s, sanomaru);
  registerSimfinTools(s, sanomaru);
  registerProjectionTools(s, sanomaru);
  return s;
}

// Stateless Streamable HTTP: fresh server+transport per request.
app.post(cfg.mcpPath, auth, express.json({ limit: "1mb" }), async (req, res) => {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error("MCP error", e);
    if (!res.headersSent)
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
  }
});
const notAllowed = (_: express.Request, res: express.Response) =>
  res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
app.get(cfg.mcpPath, auth, notAllowed);
app.delete(cfg.mcpPath, auth, notAllowed);

app.listen(cfg.port, "127.0.0.1", () => console.log(`Kapal listening on 127.0.0.1:${cfg.port}, public ${resourceUrl.href}`));
