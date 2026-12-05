---
name: backfill-market-data
description: Backfill and sanity-check a ticker's price history in Sanomaru's market_data_historical table using Yahoo monthly data. Use when the user gives a ticker and asks to backfill market data / price history, or when a summary shows marketCap, peHigh or peLow of 0.
argument-hint: <ticker, e.g. NESN.SW>
---

# Backfill market data for one ticker

Input: a ticker (`$ARGUMENTS`). If none is given, ask for it. Validate it against `^[A-Za-z0-9][A-Za-z0-9.\-]{0,19}$` before putting it in any URL, because Sanomaru builds SQL with string formatting.

Rules from the user:
1. Where data already exists, sanity-check it. Corporate actions (splits, reverse splits, spin-offs, share-class changes) can make stored data wrong.
2. If an existing row is wrong, fix it with a PUT: one record replaced per wrong row.
3. If there is no data for more than a month, backfill from Yahoo with one point per month. No daily backfill.

The user has said DELETE and POST to the Sanomaru write service are fine when needed. Use integer ids only (the handlers interpolate ids into SQL). Never read `~/.Sanomaru`; it holds credentials.

## Sanomaru facts

- Read service `http://127.0.0.1:8081/blue-lion/read`, write service `http://127.0.0.1:8083/blue-lion/write`.
- Find the ref data id: `GET read/ref-data?symbol=<TICKER>` (returns `id`, `fxRefDataId`, and more).
- Table `market_data_historical`, JSON `{id, date, refDataId, adjClose, close}`. Dates are `YYYY-MM-DDT00:00:00Z`.
  - Read one row: `GET read/market-data-historical?refDataId=<id>&date=YYYY-MM-DD`. HTTP 500 means no row. There is no range query, so probe one date per request.
  - Insert: `POST write/market-data-historical` with a body without `id` (the response shows `id: 0`; re-read to get the real id).
  - Replace: `PUT write/market-data-historical/{id}` with the full record.
  - Delete: `DELETE write/market-data-historical/{id}` (no body, no validation).
- Stored `close` is Yahoo's close as shown on its history page (split-adjusted but not dividend-adjusted). Stored `adjClose` is Yahoo's "Adj Close".
- Convention for new rows: one row per calendar month, dated the calendar month-end (e.g. 2023-02-28), with that month's Yahoo monthly bar `close` and `adjClose`.
- To see the effect, `GET read/summary?ticker=<TICKER>` (marketCap = year-summary close x diluted shares; the year-summary SQL needs price rows within the 12 months before each report date and fails silently with 0s otherwise).

## Steps

1. **Resolve the ticker.** Get its ref data id. If it isn't found, stop and tell the user.
2. **Pick the period.** Default: from 12 months before the earliest SimFin statement date for the ticker (use `sanomaru_statements_list` or the summary) through the last completed month. State the period to the user and use any period they give instead.
3. **Load Yahoo monthly data.** Use the Claude in Chrome tools (load them in one ToolSearch call; call `tabs_context_mcp` first; open a new tab; close it afterwards). URL: `https://finance.yahoo.com/quote/<TICKER>/history/?frequency=1mo&period1=<epoch>&period2=<epoch>`. Extract Date, Close and Adj Close from the table. Yahoo's monthly bars are dated the first of the month; convert each to its calendar month-end. If Yahoo shows an incomplete current month, skip it. If the browser tools aren't connected, tell the user to run `/chrome` or start with `claude --chrome`, and stop.
4. **Inventory what exists.** For each month in the period, probe the month's days (month-end first, then work backwards) to find whether any row exists, and note which months have none. Keep requests sequential and small.
5. **Sanity-check existing rows.** For each month that has rows, compare a row (the month-end or nearest trading day) with Yahoo's bar for that month:
   - Compare `close` with Yahoo's monthly close, allowing for intramonth movement: a daily row can legitimately differ from the month's close by the month's range, so judge against the bar's high-low range (Yahoo shows these) or compare only month-end rows.
   - Look for the patterns corporate actions leave: a step change by a split ratio (2x, 3x, 10x, 1/n), values on the wrong scale or in the wrong currency (for example pence vs pounds, which is a 100x gap), adjClose far from close without a matching dividend history, `close` of 0 or negative.
   - Dividend adjustments make Yahoo's current `adjClose` drift slightly from older stored values. Treat a small drift as normal and don't rewrite it. Flag only large differences (more than about 5%) or a clear scale break.
   - When a stretch is wrong, check whether the rest of that stretch is wrong in the same way before deciding.
6. **Present a plan before writing anything.** Show the user: ref id, period, months with no data (to insert), existing rows judged wrong (id, date, stored vs Yahoo values), and rows judged fine. Wait for their go-ahead, unless they already said to proceed for this run.
7. **Write.**
   - Missing months: insert one row per month. Only when there is no data for that month (a gap of a month or more); don't add monthly rows into months that already have data. Before each POST, re-read the date so you never create a duplicate.
   - Wrong rows: PUT the full record (same `id`, `date` and `refDataId`, corrected `close` and `adjClose`). One PUT per wrong row.
8. **Verify.** Re-read every row you wrote and compare it with the plan. Re-read the summary for the ticker and report the marketCap, peHigh and peLow of the recent years. Report what is still 0 and why.
9. **Report** counts: inserted, replaced, left alone, and anything uncertain that you did not change.

## Cautions

- Don't invent prices. Every written value must come from the Yahoo page you loaded this run.
- Keep an audit trail in your reply: for each PUT, the old and new values.
- If Yahoo has no data for part of the period (the listing is newer), say so and backfill only what exists.
- If a fix needs a delete (for example a duplicate row), say so and confirm the id with the user first.
