import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WikiClient } from "./client.js";

const text = (t: string, isError = false) => ({
  content: [{ type: "text" as const, text: t }],
  ...(isError ? { isError: true } : {}),
});

export function registerWikiTools(server: McpServer, wiki: WikiClient) {
  const annotations = { readOnlyHint: true, openWorldHint: false };

  server.registerTool(
    "wiki_get_page",
    {
      description: "Get the wikitext of a page from the user's MediaWiki by exact title.",
      inputSchema: { title: z.string().min(1).describe("Exact page title, e.g. 'Main Page'") },
      annotations,
    },
    async ({ title }) => {
      try {
        const p = await wiki.getPage(title);
        return p.exists ? text(`# ${p.title}\n\n${p.content}`) : text(`Page not found: ${p.title}`, true);
      } catch (e) {
        return text(String((e as Error).message), true);
      }
    },
  );

  server.registerTool(
    "wiki_search",
    {
      description: "Full-text search the user's MediaWiki. Returns matching page titles with snippets.",
      inputSchema: {
        query: z.string().min(1),
        limit: z.number().int().min(1).max(50).optional().describe("Max results (default 10)"),
      },
      annotations,
    },
    async ({ query, limit }) => {
      try {
        const rs = await wiki.search(query, limit ?? 10);
        return text(rs.length ? rs.map((r) => `- ${r.title}: ${r.snippet}`).join("\n") : "No results.");
      } catch (e) {
        return text(String((e as Error).message), true);
      }
    },
  );
}
