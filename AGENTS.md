# AGENTS.md — Nutrition-Tracker-MCP

## Architecture & 2-Surface Limit
- **Default MCP surface is `everyday`** (`nutrition_query` + `nutrition_execute`, 2 tools). Opt-in profiles are `compact` and `full` (`MCP_TOOL_SURFACE`).
- **NEVER add a 3rd MCP product surface** or a parallel database/inventory store (extend `engine.js` / `home-stock.js` / `kitchen.js` instead).
- **SSOT (`TOOL_DEFS`)**: `engine.js` `TOOL_DEFS` owns every engine tool's schema, description, and 4 boolean `annotations`; `server.js` must stay 1:1 with `TOOL_DEFS`.

## Untrusted Boundaries (Validate & Fail Closed Here)
- **Local HTTP Dashboard & Webhooks** (`server.js`): strict `Host`/`Origin` allowlists, `NUTRITION_API_TOKEN` / non-loopback auth, `HEALTH_WEBHOOK_TOKEN`, sanitized `NUTRITION_NAV_LINKS_JSON`.
- **Remote Streamable HTTP MCP** (`remote-mcp.js`, `clients.js`): opt-in only, >=32-byte bearer token, stateless, Host/Origin allowlists.
- **Dashboard HTML/UI** (`viewport.html`): DOM-escaped rendering and delegated listeners only — zero inline `onclick` / stored XSS.
- **External food APIs & SQLite reads**: `usda-foods.js`, `open-food-facts.js`, and persisted JSON columns (`engine.js`, `home-stock.js`, `kitchen.js`).
- Photo estimates never auto-write; explicit user approval required; missing days stay unknown (never interpolated as 0).

## Testing & Density Law
- **0-mock black-box tests** (`npm test` -> `node --test test/*.test.js`) against real SQLite, HTTP, and MCP stdio transports; never add internal mocks or weaken assertions.
- **Bugfix / refactor PRs**: scrutinize Net LOC (prefer net deletion); never add silent catch fallbacks.
- **New features**: thin adapters only, zero new empty/useless `catch`, stay under per-file LOC ceilings in `scripts/static-ratchet-baseline.json`.
- Verify before committing: `npm run lint:ratchet && npm test`.
