# Nutrition Tracker MCP architecture (one-page map)

A short map for someone about to change the code: how the modules depend on each other, the MCP and
HTTP contracts, and the mistakes already made once. The canonical agent contract is
[docs/AGENT_CONTRACT_ZH.md](docs/AGENT_CONTRACT_ZH.md) (Chinese); UI rules are in [DESIGN.md](DESIGN.md).

Checked against `main` on 2026-12-05.

## 1. Core module dependencies

Node.js ≥ 22.13, ES modules, flat layout at the repository root. Runtime dependencies: MCP SDK,
Express, cors, zod ([`package.json`](package.json)). Arrows mean "imports".

```mermaid
flowchart TB
  SRV["server.js<br/>MCP stdio + Express dashboard,<br/>webhooks, tool surface switch"] --> EI["everyday-interface.js<br/>2 tools, 13 read + 16 write intents"]
  SRV --> AI["agent-interface.js<br/>compact / full surfaces"] --> ENG
  AI --> HS["health-summary.js"]
  SRV --> ENG["engine.js<br/>SQLite ledger, revisions,<br/>receipts, TDEE"] --> PE["photo-estimation.js"]
  SRV --> HH["household.js<br/>members, NAS data dir"] --> STK["home-stock.js"] & KIT["kitchen.js"] --> AM["amounts.js"]
  SRV --> RM["remote-mcp.js<br/>Streamable HTTP (opt-in)"] --> CL["clients.js<br/>per-client tokens"]
  SRV --> FOOD["open-food-facts.js · usda-foods.js"]
  SRV --> WF["*-agent-workflow.js<br/>MCP prompts"]
```

| Module | Owns |
|---|---|
| [`engine.js`](engine.js) | The ledger: meals with revision history, idempotent request receipts, health observations, TDEE calibration |
| [`everyday-interface.js`](everyday-interface.js) | The default product contract (`MCP_TOOL_SURFACE=everyday`), including the kitchen, pantry, medicine and plan intents |
| [`agent-interface.js`](agent-interface.js) | Opt-in `compact` (v5.4 migration profile) and legacy `full` surfaces |
| [`household.js`](household.js), [`home-stock.js`](home-stock.js), [`kitchen.js`](kitchen.js) | Family deployment: members, fridge and pantry, recipes, medicine cabinet, symptom timeline |
| [`remote-mcp.js`](remote-mcp.js), [`clients.js`](clients.js) | Remote Streamable HTTP MCP with its own token, port and host/origin checks; off unless enabled |
| [`photo-estimation.js`](photo-estimation.js) | Photo estimate drafts; nothing is written until the user approves |

## 2. Interface contracts

**MCP (default `everyday`)**: two tools. The intent lists are `EVERYDAY_READS` and `EVERYDAY_WRITES` in
[`everyday-interface.js`](everyday-interface.js), pinned by
[`test/canonical-guidance.test.js`](test/canonical-guidance.test.js):

| Tool | Intents |
|---|---|
| `nutrition_query` (13) | `summary`, `meals`, `foods`, `recipes`, `plan`, `shopping`, `pantry`, `meds`, `workouts`, `timeline`, `kitchen`, `menu`, `cookbook` |
| `nutrition_execute` (16) | `meal`, `correct`, `health`, `photo_stage`, `photo_confirm`, `photo_discard`, `recipe_save`, `plan_set`, `plan_remove`, `plan_log`, `food_add`, `pantry`, `med`, `menu`, `kitchen_pref`, `kitchen_recipe` |

The README still describes the original 3 read + 5 write intents (nutrition and health only); the
household/kitchen line ([#17](https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP/pull/17)) added the
rest. The code and the test above are the current contract.

Changing `MCP_TOOL_SURFACE` changes what **every** client of that server instance discovers; run separate
processes for different needs.

**HTTP** ([`server.js`](server.js)): dashboard at `127.0.0.1:3456`; `GET /api/snapshot`,
`/api/household`, `/api/stream` (SSE); `POST /api/mcp-dispatch` (authorized); token-gated
`POST /api/health-webhook`, `/api/dose-webhook`, `/api/symptom-webhook`, `/api/workout-webhook` for
device batches.

| Rule | Behaviour |
|---|---|
| Idempotency | Writes carry a request id / source event id; a retry returns the stored receipt instead of logging twice. For device health batches, the same event id with different measurements is rejected. |
| Corrections | Update the original meal and keep its revision history; an ambiguous match must not change the wrong meal. |
| Unknown stays unknown | A missing measurement day is not zero; estimates stay labeled; approximate meals are not proof for TDEE recalibration. |
| Household | `memberId` labels a record; it is not authentication. One trusted NAS credential can read all members. |

## 3. Pitfalls already hit

| What went wrong | Fix | Guard now |
|---|---|---|
| A health sync event id reused with different measurements was silently treated as a duplicate; household status showed yesterday's reading when today's existed. | [#10](https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP/pull/10): payload fingerprint, conflicting replays rejected, latest recorded day chosen. | [`test/health-freshness.test.js`](test/health-freshness.test.js), [`test/device-batch-typed.test.js`](test/device-batch-typed.test.js) |
| TDEE calibration used the wrong calendar window, counted non-weigh days and applied repeated evidence; HTTP writes were not protected against cross-site requests; the health webhook was open. | [#1](https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP/pull/1): window and complete-log gate fixed, same-origin CSRF or Bearer for writes, token-gated webhook. | [`test/correctness.test.js`](test/correctness.test.js), [`test/http.test.js`](test/http.test.js) |
| The fridge was built twice: a separate `inventory.db` with its own tools (#14) next to the home-stock/kitchen line already running on the NAS. | [#16](https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP/pull/16) reverted #14; [#17](https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP/pull/17) kept one line. | Check for an existing line before adding a parallel store. |
| Exposing the whole engine tool catalog made ordinary agent calls error-prone. | [#12](https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP/pull/12), [#13](https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP/pull/13): two-tool everyday contract; old surfaces opt-in. | [`test/everyday-surface.test.js`](test/everyday-surface.test.js) |

## 4. Rules a change must keep

- No embedded LLM and no diagnosis; the host agent interprets, this service validates and records.
- A photo estimate is saved only after explicit user approval; the original image is not stored.
- Every write is idempotent and every correction keeps history.
- Remote MCP stays off unless enabled, with its own token and host/origin checks.
- Household mode is for one trusted household, not for strangers or multi-tenant health data.
