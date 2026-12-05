import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { NotFoundError, type SanomaruClient } from "./client.js";

/**
 * SimFin income / balance / cashflow rows: list, create, update, delete.
 * Sanomaru's write API has POST and DELETE only (no PUT), so update = delete old row, then insert merged row (Sanomaru rejects a second row for the same period, and does not restore on failure).
 * Sanomaru builds SQL with string formatting, so every value interpolated into a URL is strictly validated here.
 */

type Kind = "income" | "balance" | "cashflow";
const KINDS = ["income", "balance", "cashflow"] as const;

const COMMON_INTS = ["sharesBasic", "sharesDiluted"];
const LINE_ITEMS: Record<Kind, string[]> = {
  income: [
    "revenue", "costRevenue", "grossProfit", "operatingExpenses", "sellingGenAdmin", "researchDev", "deprAmor",
    "operatingIncome", "nonOperatingIncome", "interestExpNet", "pretaxIncomeLossAdj", "abnormGainLoss",
    "pretaxIncomeLoss", "incomeTax", "incomeAffilNetTax", "incomeContOp", "netExtrGainLoss", "netIncome", "netIncomeCommon",
  ],
  balance: [
    "cashEquivStInvest", "accNotesRecv", "inventories", "totalCurAssets", "propPlantEquipNet", "ltInvestRecv",
    "otherLtAssets", "totalNoncurAssets", "totalAssets", "payablesAccruals", "stDebt", "totalCurLiab", "ltDebt",
    "totalNoncurLiab", "totalLiabilities", "preferredEquity", "shareCapitalAdd", "treasuryStock", "retainedEarnings",
    "totalEquity", "totalLiabEquity",
  ],
  cashflow: [
    "netIncomeStart", "deprAmor", "nonCashItems", "chgWorkingCapital", "chgAccountsRecv", "chgInventories",
    "chgAccPayable", "chgOther", "netCashOps", "chgFixAssetsInt", "netChgLtInvest", "netCashAcqDivest", "netCashInv",
    "dividendsPaid", "cashRepayDebt", "cashRepurchaseEquity", "netCashFin", "effectFxRates", "netChgCash",
  ],
};
const DATE_FIELDS = ["reportDate", "publishDate", "restatedDate"];
const STRING_FIELDS = ["ccy", "fiscalPeriod"];
const OTHER_INT_FIELDS = ["fiscalYear", "simfinId"];
const CLAUDE_ENTRY_TYPE = "C"; // Y=Yahoo, O=Override, S=Simfin, C=Claude

const TICKER_RE = /^[A-Za-z0-9][A-Za-z0-9.\-]{0,19}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const statementArg = z.enum(KINDS).describe("Which statement: income, balance or cashflow");
const tickerArg = z.string().describe("Ticker as Sanomaru spells it, e.g. BRKB or ROSE.L");

export const err = (t: string) => ({ content: [{ type: "text" as const, text: t }], isError: true });
export const ok = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }] });
export const day = (d?: string) => (d ? d.slice(0, 10) : d);

export class UserError extends Error {}

export function ticker(t: string): string {
  if (!TICKER_RE.test(t)) throw new UserError(`Invalid ticker: ${JSON.stringify(t)}`);
  return t.toUpperCase();
}
export function rowId(n: number): string {
  if (!Number.isSafeInteger(n) || n <= 0) throw new UserError("id must be a positive integer");
  return String(n);
}
function allowedFields(kind: Kind) {
  return new Set([...COMMON_INTS, ...LINE_ITEMS[kind], ...DATE_FIELDS, ...STRING_FIELDS, ...OTHER_INT_FIELDS]);
}

/** Validate and normalize user-supplied fields against the statement's allowed fields and types. */
function cleanFields(kind: Kind, input: Record<string, unknown>): Record<string, string | number> {
  const allowed = allowedFields(kind);
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(input)) {
    if (["id", "ticker", "entryType"].includes(k)) throw new UserError(`Field "${k}" cannot be set this way`);
    if (!allowed.has(k)) throw new UserError(`Unknown field "${k}" for ${kind}. Allowed: ${[...allowed].join(", ")}`);
    if (DATE_FIELDS.includes(k)) {
      if (typeof v !== "string" || !DATE_RE.test(v) || Number.isNaN(Date.parse(v))) throw new UserError(`${k} must be YYYY-MM-DD`);
      out[k] = `${v}T00:00:00Z`;
    } else if (STRING_FIELDS.includes(k)) {
      if (typeof v !== "string" || v.length > 10) throw new UserError(`${k} must be a short string`);
      out[k] = v;
    } else {
      if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new UserError(`${k} must be a whole number (full currency units, no decimals)`);
      if (k === "fiscalYear" && (v < 1900 || v > 2100)) throw new UserError("fiscalYear out of range");
      out[k] = v;
    }
  }
  return out;
}

const listPath = (k: Kind) => `simfin-${k}`;

async function listRows(s: SanomaruClient, kind: Kind, t: string): Promise<any[]> {
  try {
    return await s.read(listPath(kind), { ticker: ticker(t) });
  } catch (e) {
    if (e instanceof NotFoundError) return [];
    throw e;
  }
}

async function getRow(s: SanomaruClient, kind: Kind, id: number): Promise<any> {
  try {
    return await s.read(`${listPath(kind)}/${rowId(id)}`);
  } catch (e) {
    if (e instanceof NotFoundError) throw new UserError(`No ${kind} row with id ${id}`);
    throw e;
  }
}

const view = (r: any) => ({ ...r, reportDate: day(r.reportDate), publishDate: day(r.publishDate), restatedDate: day(r.restatedDate) });

const FIELD_HELP = (k: Kind) =>
  `Allowed fields for ${k}: ${[...COMMON_INTS, ...LINE_ITEMS[k]].join(", ")} (whole numbers in full currency units, as stored; ` +
  `negative where the statement shows negatives, e.g. dividendsPaid), plus ${[...DATE_FIELDS].join(", ")} (YYYY-MM-DD), ccy, fiscalPeriod, simfinId.`;

function verifyIdentity(row: any, t: string, fiscalYear: number) {
  if (String(row.ticker).toUpperCase() !== ticker(t) || row.fiscalYear !== fiscalYear)
    throw new UserError(
      `Row ${row.id} is ${row.ticker} FY${row.fiscalYear}, not ${t.toUpperCase()} FY${fiscalYear}. Nothing was changed. Re-list the rows to find the right id.`,
    );
}

export function registerSimfinTools(server: McpServer, s: SanomaruClient) {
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

  server.registerTool(
    "sanomaru_statements_list",
    {
      description:
        "List the raw stored financial statement rows (SimFin income, balance or cashflow) for a ticker, newest fiscal year first, including row ids " +
        "and entryType (Y=Yahoo, O=Override, S=Simfin, C=Claude). Use this before updating or deleting to find the row id. Values are whole numbers in full currency units.",
      inputSchema: { statement: statementArg, ticker: tickerArg, limit: z.number().int().min(1).max(40).optional().describe("Max rows (default 10)") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async ({ statement, ticker: t, limit }: { statement: Kind; ticker: string; limit?: number }) => {
      const rows = await listRows(s, statement, t);
      return { ticker: ticker(t), statement, total: rows.length, rows: rows.slice(0, limit ?? 10).map(view) };
    }),
  );

  server.registerTool(
    "sanomaru_statement_create",
    {
      description:
        "Add a new financial statement row (income, balance or cashflow) for a ticker and fiscal year. The row is saved with entryType C (Claude). " +
        "Refuses if a row already exists for the same ticker, fiscal year and period (use sanomaru_statement_update). Omitted line items are stored as 0. " +
        "Only enter figures the user has given or that come from a source you can cite; do not estimate. " + FIELD_HELP("income") + " " + FIELD_HELP("balance") + " " + FIELD_HELP("cashflow"),
      inputSchema: {
        statement: statementArg,
        ticker: tickerArg,
        fiscalYear: z.number().int().min(1900).max(2100),
        reportDate: z.string().describe("Period end date, YYYY-MM-DD. publishDate and restatedDate default to this."),
        fields: z.record(z.string(), z.union([z.number(), z.string()])).describe("Line items and optional ccy, fiscalPeriod, publishDate, restatedDate, simfinId"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    wrap(
      async (a: { statement: Kind; ticker: string; fiscalYear: number; reportDate: string; fields: Record<string, unknown> }) => {
        const t = ticker(a.ticker);
        const f = cleanFields(a.statement, { ...a.fields, fiscalYear: a.fiscalYear, reportDate: a.reportDate });
        f.publishDate ??= f.reportDate;
        f.restatedDate ??= f.reportDate;
        const period = String(f.fiscalPeriod ?? "");
        const dup = (await listRows(s, a.statement, t)).filter((r) => r.fiscalYear === a.fiscalYear && (r.fiscalPeriod ?? "") === period);
        if (dup.length)
          throw new UserError(
            `A ${a.statement} row already exists for ${t} FY${a.fiscalYear}${period ? " " + period : ""} (id ${dup.map((r) => r.id).join(", ")}, entryType ${dup.map((r) => r.entryType).join(", ")}). ` +
              `Nothing was changed. Use sanomaru_statement_update to change it.`,
          );
        const body: Record<string, unknown> = { ticker: t, entryType: CLAUDE_ENTRY_TYPE, ccy: "", fiscalPeriod: "", simfinId: 0, sharesBasic: 0, sharesDiluted: 0 };
        for (const k of LINE_ITEMS[a.statement]) body[k] = 0;
        Object.assign(body, f);
        await s.write("POST", listPath(a.statement), body);
        const created = (await listRows(s, a.statement, t)).filter(
          (r) => r.fiscalYear === a.fiscalYear && (r.fiscalPeriod ?? "") === period && r.entryType === CLAUDE_ENTRY_TYPE,
        );
        return { created: created.map(view) };
      },
    ),
  );

  server.registerTool(
    "sanomaru_statement_update",
    {
      description:
        "Change figures on an existing statement row. Sanomaru has no update call, so this deletes the old row and inserts the corrected one (entryType becomes C), non-atomically: " +
        "the row gets a NEW id. You must pass the row's current id plus its ticker and fiscalYear as a safety check; call sanomaru_statements_list first. " +
        "`changes` holds only the fields to change; everything else is copied from the old row. Do not estimate figures.",
      inputSchema: {
        statement: statementArg,
        id: z.number().int().describe("Current row id from sanomaru_statements_list"),
        ticker: tickerArg.describe("Ticker of that row (must match)"),
        fiscalYear: z.number().int().describe("Fiscal year of that row (must match)"),
        changes: z.record(z.string(), z.union([z.number(), z.string()])).describe("Fields to change, e.g. {\"revenue\": 123000000, \"netIncome\": 45000000}. Allowed field names are those of the statement type (see sanomaru_statement_create)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    wrap(async (a: { statement: Kind; id: number; ticker: string; fiscalYear: number; changes: Record<string, unknown> }) => {
      if (!Object.keys(a.changes).length) throw new UserError("changes is empty");
      const old = await getRow(s, a.statement, a.id);
      verifyIdentity(old, a.ticker, a.fiscalYear);
      const ch = cleanFields(a.statement, a.changes);
      const body: Record<string, unknown> = { ...old, ...ch, entryType: CLAUDE_ENTRY_TYPE };
      delete body.id;
      // Sanomaru rejects a second row for the same period, so the old row must go first.
      await s.write("DELETE", `${listPath(a.statement)}/${rowId(a.id)}`);
      try {
        await s.write("POST", listPath(a.statement), body);
      } catch (e) {
        throw new UserError(
          `The old row (id ${a.id}) was DELETED but inserting the corrected row failed (${(e as Error).message}). ` +
            `Old row, so it can be re-created with sanomaru_statement_create: ${JSON.stringify(view(old))}`,
        );
      }
      const t = ticker(a.ticker);
      const now = (await listRows(s, a.statement, t)).filter((r) => r.fiscalYear === body.fiscalYear && (r.fiscalPeriod ?? "") === (body.fiscalPeriod ?? ""));
      return { oldRow: view(old), rowsForPeriod: now.map(view) };
    }),
  );

  server.registerTool(
    "sanomaru_statement_delete",
    {
      description:
        "Permanently delete one statement row. You must pass the row's id plus its ticker and fiscalYear as a safety check; call sanomaru_statements_list first. " +
        "The deleted row is returned in full so it can be re-created if this was a mistake.",
      inputSchema: {
        statement: statementArg,
        id: z.number().int(),
        ticker: tickerArg.describe("Ticker of that row (must match)"),
        fiscalYear: z.number().int().describe("Fiscal year of that row (must match)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    wrap(async (a: { statement: Kind; id: number; ticker: string; fiscalYear: number }) => {
      const row = await getRow(s, a.statement, a.id);
      verifyIdentity(row, a.ticker, a.fiscalYear);
      await s.write("DELETE", `${listPath(a.statement)}/${rowId(a.id)}`);
      return { deleted: view(row) };
    }),
  );
}
