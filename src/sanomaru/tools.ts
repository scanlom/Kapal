import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { NotFoundError, type SanomaruClient } from "./client.js";

const annotations = { readOnlyHint: true, openWorldHint: false };
const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }] });
const fail = (t: string) => ({ content: [{ type: "text" as const, text: t }], isError: true });
const symbolArg = z.string().min(1).max(20).describe("Ticker symbol as Sanomaru stores it, e.g. BRKB or ROSE.L");
const day = (d?: string) => (d ? d.slice(0, 10) : undefined);

/** Compact view of an enriched projection for list tools. */
function brief(p: any) {
  return {
    ticker: p.ticker,
    description: p.description,
    sector: p.sector,
    price: p.price,
    percentPortfolio: p.percentPortfolio,
    confidence: p.confidence,
    watch: p.watch,
    pe: p.pe,
    cagr5yr: p.cagr5yr,
    cagr10yr: p.cagr10yr,
    projectionDate: day(p.date),
  };
}

const GLOSSARY =
  "Ratios and percentages are fractions (0.10 = 10%). percentPortfolio is the position's share of the portfolio (0 for stocks not held). " +
  "Fields are Sanomaru's own projection model outputs (eps, dps, growth, peTerminal, payout, book, roe, epsYr1/2, confidence, cagr5yr/10yr, etc.).";

export function registerSanomaruTools(server: McpServer, s: SanomaruClient) {
  const wrap =
    <A>(fn: (a: A) => Promise<unknown>) =>
    async (a: A) => {
      try {
        return json(await fn(a));
      } catch (e) {
        if (e instanceof NotFoundError) return fail("Not found: no data for that symbol (check the ticker as Sanomaru spells it).");
        return fail(`Sanomaru error: ${(e as Error).message}`);
      }
    };

  server.registerTool(
    "sanomaru_positions",
    {
      description:
        "List the user's current equity positions (stocks held), largest first, with price, share of portfolio, confidence and projected returns. " +
        "Use this to know what the user owns, e.g. before searching for news on those companies. " + GLOSSARY,
      inputSchema: {},
      annotations,
    },
    wrap(async () => (await s.gateway("enriched-projections-positions")).map(brief)),
  );

  server.registerTool(
    "sanomaru_watchlist",
    {
      description:
        "List the stocks on the user's watch list (not necessarily held), best confidence and projected return first. " + GLOSSARY,
      inputSchema: {},
      annotations,
    },
    wrap(async () => (await s.gateway("enriched-projections-watch")).map(brief)),
  );

  server.registerTool(
    "sanomaru_research_list",
    {
      description:
        "List the user's research universe: active stocks that are neither held nor on the watch list, ordered by confidence then projected 5-year CAGR (best first). " +
        "About 170 stocks, so it is paged: pass `limit`/`offset`, and optionally `sector` to filter (case-insensitive exact match, e.g. 'Technology'). " +
        "Use sanomaru_projection for the full detail on one stock. " + GLOSSARY,
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("Rows to return (default 25)"),
        offset: z.number().int().min(0).optional().describe("Skip this many rows (default 0)"),
        sector: z.string().min(1).max(60).optional().describe("Only this sector, e.g. Technology"),
      },
      annotations,
    },
    wrap(async ({ limit, offset, sector }: { limit?: number; offset?: number; sector?: string }) => {
      let rows: any[] = await s.gateway("enriched-projections-research");
      if (sector) rows = rows.filter((p) => String(p.sector).toLowerCase() === sector.toLowerCase());
      const o = offset ?? 0;
      const l = limit ?? 25;
      return {
        total: rows.length,
        offset: o,
        returned: Math.min(l, Math.max(rows.length - o, 0)),
        stocks: rows.slice(o, o + l).map((p) => ({
          ticker: p.ticker,
          description: p.description,
          sector: p.sector,
          price: p.price,
          confidence: p.confidence,
          pe: p.pe,
          cagr5yr: p.cagr5yr,
          cagr10yr: p.cagr10yr,
          projectionDate: day(p.date),
        })),
      };
    }),
  );

  server.registerTool(
    "sanomaru_merger_positions",
    {
      description:
        "List the user's current merger-arbitrage positions: target and acquirer, price vs deal price, expected close date, status and annualized returns.",
      inputSchema: {},
      annotations,
    },
    wrap(async () =>
      (await s.gateway("enriched-mergers-positions")).map((m: any) => ({
        target: m.targetTicker,
        targetDescription: m.targetDescription,
        acquirer: m.acquirerTicker,
        acquirerDescription: m.acquirerDescription,
        price: m.price,
        dealPrice: m.dealPrice,
        failPrice: m.failPrice,
        strikePrice: m.strikePrice,
        announceDate: day(m.announceDate),
        closeDate: day(m.closeDate),
        confidence: m.confidence,
        status: m.status,
        percentPortfolio: m.percentPortfolio,
        marketNetReturnAnnualized: m.marketNetReturnAnnualized,
        strikeReturnAnnualized: m.strikeReturnAnnualized,
        positionReturn: m.positionReturn,
        profitLifetime: m.profitLifetime,
      })),
    ),
  );

  server.registerTool(
    "sanomaru_projection",
    {
      description:
        "Get the user's full enriched projection for one stock: assumptions (eps, growth, terminal PE, payout, ROE...), " +
        "derived yields and CAGRs, current price and PE, and portfolio weight. If no projection is saved, Sanomaru returns an on-the-fly estimate. " + GLOSSARY,
      inputSchema: { symbol: symbolArg },
      annotations,
    },
    wrap(async ({ symbol }: { symbol: string }) => {
      const p = await s.gateway("enriched-projections", { symbol: symbol.toUpperCase() });
      return { ...p, date: day(p.date), saved: p.id > 0 };
    }),
  );

  server.registerTool(
    "sanomaru_research_notes",
    {
      description:
        "Get the user's research journal notes for a stock, newest first. Each note is free text the user wrote when updating their projection " +
        "(model results, pitch, thesis, updates). Returns the latest `limit` notes; ask for more with a larger limit or `offset`.",
      inputSchema: {
        symbol: symbolArg,
        limit: z.number().int().min(1).max(30).optional().describe("Number of notes (default 5)"),
        offset: z.number().int().min(0).optional().describe("Skip this many newest notes (default 0)"),
      },
      annotations,
    },
    wrap(async ({ symbol, limit, offset }: { symbol: string; limit?: number; offset?: number }) => {
      const p = await s.gateway("enriched-projections", { symbol: symbol.toUpperCase() });
      if (!p.id) return { symbol, total: 0, notes: [], message: "No saved projection, so no journal notes." };
      const all: any[] = await s.read("enriched-projections-journal", { projectionsId: String(p.id) });
      all.sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.id - a.id);
      const o = offset ?? 0;
      const l = limit ?? 5;
      return {
        symbol: p.ticker,
        total: all.length,
        returned: Math.min(l, Math.max(all.length - o, 0)),
        offset: o,
        notes: all.slice(o, o + l).map((n) => ({ date: day(n.date), entry: n.entry })),
      };
    }),
  );

  server.registerTool(
    "sanomaru_financials",
    {
      description:
        "Get historical financial summary rows for a stock (from SimFin data), newest first: eps, dps, PE high/low, ROE, ROA, margins, " +
        "debt ratio, interest coverage, revenue, market cap, diluted shares. Ratios are fractions.",
      inputSchema: { symbol: symbolArg, years: z.number().int().min(1).max(30).optional().describe("How many reporting periods (default 10)") },
      annotations,
    },
    wrap(async ({ symbol, years }: { symbol: string; years?: number }) => {
      const rows: any[] = await s.read("summary", { ticker: symbol.toUpperCase() });
      rows.sort((a, b) => String(b.reportDate).localeCompare(String(a.reportDate)));
      return rows.slice(0, years ?? 10).map((r) => ({ ...r, reportDate: day(r.reportDate) }));
    }),
  );
}
