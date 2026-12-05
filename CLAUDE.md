# Kapal

Project context, loaded automatically each session. Keep "Current status" below up to date as work progresses.

## Current status

Deployed on this machine and verified: Apache vhost + proxy, systemd service `kapal`, wiki tools working against the real wiki with the bot password, OAuth metadata/401 reachable through Cloudflare. **Connector added and working** (verified 2026-11-28 from Apache logs: OAuth, hourly refresh, tool calls from `Claude-User`). Token store is `data/tokens.json` (set in the user's `.env`). Not yet verified from the iPhone app. Observed: each Claude session logs a harmless `400` on `POST /Kapal` before a `200` (cause unknown).

Layout: `src/index.ts` (Express + Streamable HTTP at `/Kapal`, stateless), `src/auth/` (custom OAuth provider on the SDK's `mcpAuthRouter`: password form at `/login`, DCR limited to the claude.ai callback and loopback, PKCE S256, rotating refresh tokens, hashed tokens in `data/oauth.json`), `src/wiki/` (read-only `wiki_get_page`, `wiki_search`), `deploy/` (Apache vhost + proxy, systemd unit, INSTALL.md rebuild checklist). Port 3939 for Kapal, 8765 for the localhost wiki vhost (8081 is taken by another program of the user's).

**Sanomaru module (read-only) built and tested locally:** `src/sanomaru/`. Sanomaru is the user's Go investing backend at `~/golang/src/github.com/scanlom/Sanomaru` (services read :8081, write :8083, run :8085, gateway :8086, routes under `/blue-lion/<service>/...`, no OpenAPI spec, no auth; they listen on all interfaces, known and deliberately deferred by the user). Tools: `sanomaru_positions`, `sanomaru_watchlist`, `sanomaru_merger_positions`, `sanomaru_projection(symbol)`, `sanomaru_research_notes(symbol, limit, offset)` (journal entries, newest first; raw journal is huge so only date+entry returned), `sanomaru_financials(symbol, years)`. `sanomaru_research_list(limit, offset, sector)` (added later; the raw research list is ~135 KB / 171 stocks, so it is paged with a slim row; gateway `enriched-projections-research`, i.e. active stocks neither held nor watched). Deliberately omitted: `run` endpoints and most `write` endpoints (only SimFin and projection writes are exposed). Optional env: `SANOMARU_GATEWAY_URL`, `SANOMARU_READ_URL` (defaults to localhost). Financial summary data for some tickers is old (BRKB stops at 2021). Do not read `~/.Sanomaru`: it holds DB and mail credentials.

**SimFin statement writes (`src/sanomaru/simfin.ts`), the only Sanomaru write access:** `sanomaru_statements_list`, `sanomaru_statement_create`, `sanomaru_statement_update`, `sanomaru_statement_delete` for income/balance/cashflow, via the write service (:8083, env `SANOMARU_WRITE_URL`). Decisions: rows Claude writes get `entryType` `C` (Y=Yahoo, O=Override, S=Simfin, C=Claude). Sanomaru has no PUT for these tables and rejects a second row for the same ticker/year/period, so update = DELETE then POST (user said not to bother restoring; a failed insert returns the old row in the error). Delete/update require ticker+fiscalYear matching the row id. Create refuses duplicates. Sanomaru builds SQL with string formatting (ids and tickers in URLs are injectable), so Kapal strictly validates every interpolated value; never pass unvalidated input to Sanomaru URLs. POST does not return the new id, so tools re-read to find it. Verified end to end with a fake ticker (ZZKAPALTEST, deleted afterwards).

**Projection writes (`src/sanomaru/projections.ts`):** `sanomaru_projection_update` (partial: reads the saved row, merges the given fields, one full-record PUT to `projections/{id}`; refuses unsaved stocks; leaves the date alone), `sanomaru_projection_create` (POST, dated today, refuses if one exists, needs the ref-data row), `sanomaru_research_note_add` (journal POST; Sanomaru sets the projection date to the note date; text is prefixed `[Claude] ` to tell it from the user's notes). Ratios are fractions and range-checked (growth -0.5..1, payout 0..1, roe -1..2); confidence is one of B/H/L/M/N (values in the user's data). No journal edit/delete tools yet. Tested with a no-op update and a note on STZ (cleaned up afterwards); the create success path is untested because it needs a ref-data row without a projection.

Next: test on the iPhone app (restart service after deploys: `sudo systemctl restart kapal`), then wiki editing.

## What Kapal is

A remote MCP (Model Context Protocol) server, written in TypeScript on Node, that lets **claude.ai and the claude.ai iPhone app** (and Claude Code) read from, and later write to, things on the user's machine:

1. **MediaWiki** at `https://scanlom.net/mediawiki/index.php/Main_Page` (API at `/mediawiki/api.php`). Start **read-only**: `get_page`, `search`; add editing later.
2. **The user's own REST APIs** (currently unauthenticated, not yet specified). Each becomes a module/tools. If OpenAPI/Swagger specs exist, generate tools from them. Keep the APIs reachable only locally; only the MCP endpoint is public.

Design the code as one module per backend (`wiki`, then one per API).

Origin: planned in the `~/claude` misc project. Repo: https://github.com/scanlom/Kapal (private, empty at handoff; `origin` is already configured, nothing committed or pushed yet). Only commit/push when the user asks.

## Decisions already made

- **Stack:** TypeScript on Node (v24.16.0, npm 11.13.0 installed), official `@modelcontextprotocol/sdk`, Express, Streamable HTTP transport (not `/sse`).
- **Auth: real OAuth (option "B")**, not a secret-in-URL. Claude's "Request headers" static-token option is beta for limited orgs and probably unavailable on the user's $20 Pro plan.
- **Hosting:** runs on localhost; Apache reverse-proxies to it; managed by a systemd service. Claude cannot run `sudo` (password required), so give the user the exact commands to run with the `!` prefix.
- **Repo hygiene:** private repo; `.gitignore` for `node_modules/`, env file, token/session storage. No `.env.example` (deliberately dropped); the variable list is in `deploy/INSTALL.md`. Never commit secrets.
- **Portability:** the user archives project folders (not `~/.claude`) to Dropbox, so durable notes belong in the project folder, not Claude memory. Consider excluding `node_modules` from Dropbox sync.

## Claude connector requirements (from Anthropic docs, researched 2026-11-28)

- Connections come from **Anthropic's cloud**, not the device, so the server must be public HTTPS on **port 443** with a path (e.g. `https://scanlom.net/Kapal`). No custom ports. Outbound source range `160.79.104.0/21`.
- Unauthenticated requests must get **HTTP 401** with `WWW-Authenticate: Bearer resource_metadata="https://.../.well-known/oauth-protected-resource"` (a 200 doesn't count).
- Protected-resource metadata (RFC 9728): `resource` must exactly match the MCP URL including path; Claude uses only the first `authorization_servers` entry.
- Authorization-server metadata (RFC 8414 / OIDC discovery). **PKCE S256 required.** Support DCR (RFC 7591, `registration_endpoint`, JSON) and/or CIMD; or the user can pick "Use your own OAuth client" in the connector dialog and enter a pre-registered client ID (secret optional).
- Redirect URI for hosted apps (web, desktop, mobile): exactly `https://claude.ai/api/mcp/auth_callback`.
- Token endpoint accepts `application/x-www-form-urlencoded`; return `invalid_grant` for dead refresh tokens; rotate refresh tokens for public clients. Discovery/registration/token responses within 10s, refresh within 30s.
- Auth settings **can't be edited after adding** the connector; remove and re-add to change.
- Connector is added on the web: Customize > Connectors > Add custom connector. It should then be usable from the iPhone app (mobile install is documented as beta; verify by testing).
- Docs: https://claude.com/docs/connectors/custom/remote-mcp , https://claude.com/docs/connectors/building/authentication , https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp

## Environment facts

- Apache 2.4.58 on this machine. MediaWiki is at `/var/lib/mediawiki`, symlinked to `/var/www/html/mediawiki`; `$wgScriptPath = "/mediawiki"`, `$wgServer = "http://scanlom.net"` (the user reaches it over https; TLS is fine, don't worry about it). Anonymous edit and account creation are disabled.
- The user asked to put `<Directory /var/www/>` in `/etc/apache2/apache2.conf` behind basic auth (`AuthUserFile /home/scanlom/.htpasswd`, `Require user scanlom`), same as their Kapparu block. A prepared edit exists, but **the user was to apply it with sudo; confirm it was applied** (e.g. `curl -I` to `/mediawiki/` should return 401). This means **the wiki sits behind Apache basic auth**, so the MCP server must NOT call the wiki through the public route. **Decision (Option A):** the MCP server reaches the wiki via a separate localhost-only Apache vhost on `127.0.0.1` with no basic auth, so it needs only a MediaWiki **bot password** (create at `Special:BotPasswords`), not `.htpasswd`. That vhost must bind to 127.0.0.1 only; give the user the sudo commands to install it.
- The MCP/OAuth endpoints (`/Kapal`, `/.well-known/oauth-*`, and the OAuth `/authorize`, `/token`, `/register` paths) must be **outside** the basic-auth rules; `ProxyPass` locations are not covered by the `<Directory /var/www/>` block and take priority over it.
- The user's manual browser flow keeps using `.htpasswd`; this project must not change it.
- **Decision:** the MCP endpoint path is `/Kapal` (case-sensitive; the protected-resource `resource` must be exactly `https://scanlom.net/Kapal`, with metadata served at `/.well-known/oauth-protected-resource/Kapal`).

## Three separate credentials

| What | Credential | Used by |
|---|---|---|
| Apache basic auth | `/home/scanlom/.htpasswd` | the user in the browser only; the MCP server does not use it (it uses the localhost-only vhost) |
| MediaWiki bot password | created at `Special:BotPasswords` | the MCP server calling the wiki API |
| MCP OAuth login | a new password the user chooses | claude.ai / iPhone app, once, at connector sign-in |

## Suggested next steps

1. Create a project `CLAUDE.md` for Kapal (replace this file's role) and scaffold: `package.json`, `tsconfig.json`, `src/`, `.gitignore`.
2. Build the Streamable HTTP MCP server with the OAuth layer (use SDK helpers where they exist) and the read-only wiki module.
3. Write the Apache proxy snippet and systemd unit; give the user the sudo commands to install them.
4. Test locally, then add as a connector on claude.ai and verify on the iPhone app.
5. Log installs and config changes in `~/claude/NOTES.md` (the misc project's setup log) so they can be replayed on a new machine.
6. Later: write tools for the wiki, then modules for the user's REST APIs.

## Open items to ask the user

- Confirm the Apache `/var/www/` auth change was applied.
- Which password to use for the MCP OAuth login (don't put it in the repo).
- The REST APIs: base URLs and whether OpenAPI specs exist (not needed yet).

## Standing permissions from the user

- The user is fine with Claude sending DELETE (and POST) requests to the local Sanomaru write service (127.0.0.1:8083) when a task needs them (stated 2026-11-29). Use validated integer ids only, and look at the row before deleting. The Claude Code auto-mode classifier may still block such calls; if so, ask the user to add a permission rule rather than working around it.
