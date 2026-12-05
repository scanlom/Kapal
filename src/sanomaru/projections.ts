import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { NotFoundError, type SanomaruClient } from "./client.js";
import { err, ok, day, rowId, ticker, UserError } from "./simfin.js";

/**
 * Projection writes: update (partial, one PUT), create, and research journal notes.
 * Sanomaru's PUT replaces the whole projections row, so update reads the saved row, merges the given fields and PUTs the full record.
 * Sanomaru builds SQL with string formatting for ids, so ids come only from the saved row and are validated as integers.
 */

const CONFIDENCE = ["B", "H", "L", "M", "N"] as const; // values present in the user's data
const CLAUDE_NOTE_PREFIX = "[Claude] ";

type Num = { min: number; max: number; int?: boolean; help: string };
const NUMERIC: Record<string, Num> = {
  eps: { min: -1e6, max: 1e6, help: "current earnings per share" },
  dps: { min: 0, max: 1e6, help: "dividends per share" },
  growth: { min: -0.5, max: 1, help: "annual EPS growth as a fraction (0.10 = 10%)" },
  peTerminal: { min: 0, max: 200, int: true, help: "terminal PE multiple (whole number)" },
  payout: { min: 0, max: 1, help: "payout ratio as a fraction (0.30 = 30%)" },
  book: { min: -1e7, max: 1e7, help: "book value per share" },
  roe: { min: -1, max: 2, help: "return on equity as a fraction (0.15 = 15%)" },
  epsYr1: { min: -1e6, max: 1e6, help: "EPS estimate for next year" },
  epsYr2: { min: -1e6, max: 1e6, help: "EPS estimate for the year after" },
};

const numArg = (k: string) => z.number().optional().describe(NUMERIC[k].help);
const confidenceArg = z.enum(CONFIDENCE).optional().describe("Confidence code as the user uses it: B, H, L, M or N");
const symbolArg = z.string().min(1).max(20).describe("Ticker symbol as Sanomaru stores it, e.g. BRKB or ROSE.L");

function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function cleanNumber(k: string, v: unknown): number {
  const spec = NUMERIC[k];
  if (typeof v !== "number" || !Number.isFinite(v)) throw new UserError(`${k} must be a number`);
  if (spec.int && !Number.isInteger(v)) throw new UserError(`${k} must be a whole number`);
  if (v < spec.min || v > spec.max)
    throw new UserError(`${k}=${v} is outside the allowed range ${spec.min}..${spec.max} (${spec.help}). Ratios are fractions, not percents. Nothing was changed.`);
  return v;
}

/** Saved projection row for a symbol, or null if none is saved. */
async function savedProjection(s: SanomaruClient, symbol: string): Promise<any | null> {
  try {
    const p = await s.read("projections", { symbol });
    return p && p.id > 0 ? p : null;
  } catch (e) {
    if (e instanceof NotFoundError) return null;
    throw e;
  }
}

const view = (p: any) => ({ ...p, date: day(p.date) });

const FIELDS_HELP =
  "Fields: eps, dps, growth (fraction), peTerminal (whole number), payout (fraction), book, roe (fraction), epsYr1, epsYr2, confidence (B/H/L/M/N), watch (true/false).";

export function registerProjectionTools(server: McpServer, s: SanomaruClient) {
  const wrap =
    <A>(fn: (a: A) => Promise<unknown>) =>
    async (a: A) => {
      try {
        return ok(await fn(a));
      } catch (e) {
        if (e instanceof UserError) return err(e.message);
        return err(`Sanomaru error: ${(e as Error).message}`);
      }
    };

  const derived = async (symbol: string) => {
    try {
      const e = await s.gateway("enriched-projections", { symbol });
      return { price: e.price, pe: e.pe, cagr5yr: e.cagr5yr, cagr10yr: e.cagr10yr };
    } catch {
      return undefined;
    }
  };

  server.registerTool(
    "sanomaru_projection_update",
    {
      description:
        "Change assumptions on the user's SAVED projection for a stock. Only the fields you pass change; the rest keep their saved values. " +
        "Refuses if the stock has no saved projection (use sanomaru_projection_create). The projection date is not changed; add a research note with sanomaru_research_note_add to reaffirm it. " +
        "Returns the old and new values of the changed fields. Only change fields the user asked for or that follow from figures they gave you. " + FIELDS_HELP,
      inputSchema: {
        symbol: symbolArg,
        eps: numArg("eps"), dps: numArg("dps"), growth: numArg("growth"), peTerminal: numArg("peTerminal"), payout: numArg("payout"),
        book: numArg("book"), roe: numArg("roe"), epsYr1: numArg("epsYr1"), epsYr2: numArg("epsYr2"),
        confidence: confidenceArg,
        watch: z.boolean().optional().describe("Whether the stock is on the watch list"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrap(async (a: Record<string, any>) => {
      const symbol = ticker(a.symbol);
      const changes: Record<string, number | string | boolean> = {};
      for (const k of Object.keys(NUMERIC)) if (a[k] !== undefined) changes[k] = cleanNumber(k, a[k]);
      if (a.confidence !== undefined) changes.confidence = a.confidence;
      if (a.watch !== undefined) changes.watch = a.watch;
      if (!Object.keys(changes).length) throw new UserError("No fields to change were given. Nothing was changed.");

      const cur = await savedProjection(s, symbol);
      if (!cur) throw new UserError(`${symbol} has no saved projection. Use sanomaru_projection_create to add one. Nothing was changed.`);
      const id = rowId(cur.id);

      const next = { ...cur, ...changes };
      await s.write("PUT", `projections/${id}`, next);

      const after = await savedProjection(s, symbol);
      const diff: Record<string, { from: unknown; to: unknown }> = {};
      for (const k of Object.keys(changes)) diff[k] = { from: cur[k], to: after?.[k] };
      const mismatch = Object.keys(changes).filter((k) => after?.[k] !== changes[k]);
      return {
        symbol,
        id: cur.id,
        changed: diff,
        ...(mismatch.length ? { warning: `Read-back differs from what was written for: ${mismatch.join(", ")}` } : {}),
        current: after ? view(after) : undefined,
        derived: await derived(symbol),
      };
    }),
  );

  server.registerTool(
    "sanomaru_projection_create",
    {
      description:
        "Create a new saved projection for a stock that has none (dated today). Refuses if one already exists (use sanomaru_projection_update). " +
        "eps, growth, peTerminal and confidence are required; omitted dps, payout, book, roe, epsYr1, epsYr2 are stored as 0 and watch as false. " +
        "sanomaru_projection returns an on-the-fly estimate for an unsaved stock that you can show the user as a starting point, but only save values the user confirmed. " + FIELDS_HELP,
      inputSchema: {
        symbol: symbolArg,
        eps: z.number().describe(NUMERIC.eps.help),
        growth: z.number().describe(NUMERIC.growth.help),
        peTerminal: z.number().describe(NUMERIC.peTerminal.help),
        confidence: z.enum(CONFIDENCE).describe("Confidence code as the user uses it: B, H, L, M or N"),
        dps: numArg("dps"), payout: numArg("payout"), book: numArg("book"), roe: numArg("roe"), epsYr1: numArg("epsYr1"), epsYr2: numArg("epsYr2"),
        watch: z.boolean().optional().describe("Put the stock on the watch list (default false)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    wrap(async (a: Record<string, any>) => {
      const symbol = ticker(a.symbol);
      if (await savedProjection(s, symbol))
        throw new UserError(`${symbol} already has a saved projection. Use sanomaru_projection_update. Nothing was changed.`);
      let refData: any;
      try {
        refData = await s.read("ref-data", { symbol });
      } catch (e) {
        if (e instanceof NotFoundError) throw new UserError(`${symbol} is not in Sanomaru's reference data, so a projection cannot be created for it.`);
        throw e;
      }
      const refDataId = Number(rowId(refData.id));
      const body: Record<string, unknown> = {
        refDataId, date: `${todayLocal()}T00:00:00Z`, eps: 0, dps: 0, growth: 0, peTerminal: 0, payout: 0, book: 0, roe: 0, epsYr1: 0, epsYr2: 0,
        confidence: a.confidence, watch: a.watch ?? false,
      };
      for (const k of Object.keys(NUMERIC)) if (a[k] !== undefined) body[k] = cleanNumber(k, a[k]);
      await s.write("POST", "projections", body);
      const created = await savedProjection(s, symbol);
      if (!created) throw new Error("Insert was accepted but the new projection could not be read back; check Sanomaru.");
      return { symbol, created: view(created), derived: await derived(symbol) };
    }),
  );

  server.registerTool(
    "sanomaru_research_note_add",
    {
      description:
        "Add a research journal note to a stock's saved projection. Sanomaru treats a note as reaffirming the projection, so the projection's date is set to the note's date. " +
        `The text is saved with a "${CLAUDE_NOTE_PREFIX.trim()}" prefix so it can be told apart from the user's own notes. ` +
        "Refuses if the stock has no saved projection. Use for what the user asked you to record (analysis, rationale for a projection change), not for unrequested commentary.",
      inputSchema: {
        symbol: symbolArg,
        entry: z.string().min(1).max(20000).describe("The note text (plain text or markdown)"),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Note date YYYY-MM-DD (default today)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    wrap(async (a: { symbol: string; entry: string; date?: string }) => {
      const symbol = ticker(a.symbol);
      const d = a.date ?? todayLocal();
      if (Number.isNaN(Date.parse(d))) throw new UserError("date must be a real date, YYYY-MM-DD");
      const cur = await savedProjection(s, symbol);
      if (!cur) throw new UserError(`${symbol} has no saved projection, so there is nowhere to attach a note. Use sanomaru_projection_create first. Nothing was changed.`);
      const id = rowId(cur.id);
      const entry = a.entry.startsWith(CLAUDE_NOTE_PREFIX) ? a.entry : CLAUDE_NOTE_PREFIX + a.entry;
      await s.write("POST", "enriched-projections-journal", { projectionsId: cur.id, date: `${d}T00:00:00Z`, entry });
      const all: any[] = await s.read("enriched-projections-journal", { projectionsId: id });
      const mine = all.filter((n) => n.entry === entry).sort((x, y) => y.id - x.id)[0];
      if (!mine) throw new Error("Note was accepted but could not be read back; check Sanomaru.");
      const after = await savedProjection(s, symbol);
      return { symbol, noteId: mine.id, date: day(mine.date), projectionDate: day(after?.date), notesTotal: all.length };
    }),
  );
}
