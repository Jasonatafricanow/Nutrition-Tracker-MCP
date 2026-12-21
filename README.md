# Nutrition Tracker MCP

[![GitHub Release](https://img.shields.io/github/v/release/Jasonatafricanow/Nutrition-Tracker-MCP?style=flat-square&color=0284C7)](https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP/releases)
[![Official MCP Registry](https://img.shields.io/badge/MCP%20Registry-Official-0A66C2?style=flat-square)](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.Jasonatafricanow%2Fnutrition-tracker-mcp/versions/latest)
[![Glama](https://img.shields.io/badge/Glama-Claimed%20%C2%B7%20License%20A-2563EB?style=flat-square)](https://glama.ai/mcp/servers/@Jasonatafricanow/Nutrition-Tracker-MCP)
[![M8ven Score](https://m8ven.ai/badge/mcp/jasonatafricanow/nutrition-tracker-mcp)](https://m8ven.ai/mcp/jasonatafricanow/nutrition-tracker-mcp?s=readme)
[![CI](https://img.shields.io/github/actions/workflow/status/Jasonatafricanow/Nutrition-Tracker-MCP/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-059669?style=flat-square)](LICENSE)

<!-- mcp-name: io.github.Jasonatafricanow/nutrition-tracker-mcp -->

A local-first, Agent-first nutrition and everyday health ledger for private personal or trusted household NAS use. The host Agent understands the conversation; Nutrition Tracker validates, records, corrects and summarizes data. No embedded LLM, no automatic diagnosis, and no requirement to track every gram.

<p align="center"><img src="assets/dashboard-preview.jpg" alt="Nutrition Tracker dashboard: remaining calories, macros, readiness score and supplements for the day" width="760"></p>
<p align="center"><sub>Local dashboard with demo data: daily allowance, macros, body state and supplement checklist.</sub></p>

- **Small by design.** Two MCP tools carry three read and six write intents by default; optional household packs are opt-in, and the broader engine catalog is exposed only when a deployment explicitly asks for it.
- **Corrections, not overwrites.** Every fix updates the original meal with revision history, and idempotent receipts keep retries from double-logging.
- **Unknown stays unknown.** Missing measurement days are not zeros, estimates stay labeled, and photo estimates are saved only after the user approves them.

~~~sh
npm ci
npm start    # dashboard at http://127.0.0.1:3456; hosts run `node server.js` over stdio
~~~

---

**Default interface: 2 MCP tools, 3 read intents, 6 write intents (the core pack).** The default `MCP_TOOL_SURFACE=everyday` is a *product contract*, not a generic access gateway to every underlying engine feature. Household features (meal plans, food library, fridge/menus, medicine cabinet, workouts) are opt-in packs: `NUTRITION_EVERYDAY_PACKS=kitchen,meds` (or `all`). A pack that is off is not in the tool list, not in the workflow prompt and not callable; its data and the dashboard are untouched. See [everyday packs](docs/EVERYDAY_AGENT_SURFACE_ZH.md#功能包回收2026-12-06).

One-page architecture map (module dependencies, interface contracts, pitfalls already hit): [ARCHITECTURE.md](ARCHITECTURE.md).

## Everyday Agent contract

| Tool | Intent | User task |
| --- | --- | --- |
| `nutrition_query` | `summary` | Today's food/health overview or observed-day 7/30-day summary |
| `nutrition_query` | `meals` | Locate an existing meal for review or correction |
| `nutrition_query` | `foods` | Find up to six foods and real local `foodId` values |
| `nutrition_execute` | `meal` | Record text-based estimate, or user-supplied measured food-ID values |
| `nutrition_execute` | `correct` | Correct recent unambiguous food by name, or identified meal by ID/revision |
| `nutrition_execute` | `health` | Record weight, sleep and similar user-stated observations |
| `nutrition_execute` | `photo_stage` | Create a food-image estimate **draft**, without ledger write |
| `nutrition_execute` | `photo_confirm` | Save a staged image estimate **only after explicit user approval** |
| `nutrition_execute` | `photo_discard` | Dismiss one unconfirmed photo draft when the user decides not to log it |

These are three read and six write *intents*, not nine separately discoverable MCP tools.

The canonical parameter contract, examples, member rules and source/provenance boundaries are in **[Agent contract (中文)](docs/AGENT_CONTRACT_ZH.md)**. MCP hosts that support Prompts can request `nutrition_agent_workflow` only when needed; photo work can load the narrower `estimate_meal_photo` Prompt.

## Start

Requires **Docker** (zero local Node setup) or **Node.js 22.13+** from source. Data persists locally in SQLite (`~/.nutrition-tracker-mcp/nutrition.db` by default; override with `NUTRITION_HOME` or `DB_PATH`).

**Option 1 — Run the published GHCR container (fastest):**

~~~sh
docker run --rm -i -v nutrition-data:/data \
  ghcr.io/jasonatafricanow/nutrition-tracker-mcp:5.7.0
~~~

**Option 2 — Run from source (Node.js 22.13+):**

~~~sh
git clone https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP.git
cd Nutrition-Tracker-MCP
npm ci
npm start    # dashboard at http://127.0.0.1:3456; MCP hosts run `node server.js` over stdio
~~~

Wire into **Claude Desktop**, **Cursor**, **Claude Code**, or **Gemini CLI**:

~~~json
{
  "mcpServers": {
    "nutrition-tracker": {
      "command": "docker",
      "args": ["run", "--rm", "-i", "-v", "nutrition-data:/data", "ghcr.io/jasonatafricanow/nutrition-tracker-mcp:5.7.0"]
    }
  }
}
~~~

The local Dashboard and health probe (`GET /api/health`) are available at `http://127.0.0.1:3456` by default. A host Agent using local stdio starts `nutrition-tracker-mcp` (or `node server.js`) as an MCP server. The Dashboard is secondary to conversation-based input.

### Optional top-bar hub navigation

By default the dashboard renders standalone with no external links. Self-hosted multi-panel deployments can inject a top navigation bar via `NUTRITION_NAV_LINKS_JSON` (relative `/` paths or `http(s)://` URLs only) and `NUTRITION_HUB_TITLE`.

### Docker

The `Dockerfile` exposes port `3456` (dashboard + `/api/{health,dose,symptom,workout}-webhook`) and `3457` (optional remote Streamable HTTP MCP), persists data to `/data/nutrition.db`, and ships with a built-in Node `HEALTHCHECK` against `GET /api/health`.

For family deployments, set `HOUSEHOLD_CONFIG` and `HOUSEHOLD_DATA_DIR` and supply an explicit `memberId` for person-specific operations. `memberId` **labels the record**; it is not a separate authentication credential. See [household deployment](docs/HOUSEHOLD_LIGHTWEIGHT_ZH.md).

For remote agents, Streamable HTTP MCP is **disabled unless explicitly enabled**. The remote MCP listener has its own token, port, and host/origin restrictions; see [remote deployment and security](docs/REMOTE_MCP_DEPLOYMENT_ZH.md). The Dashboard endpoint is not the remote MCP service.

For platform-specific Agent configuration, see [installation / Agent setup](docs/INSTALL_AND_AGENT_SETUP_ZH.md).

## One explicit capability boundary

| Surface | Configuration | Intended users | Exposed operations |
| --- | --- | --- | --- |
| **everyday** (default) | `MCP_TOOL_SURFACE=everyday` | Ordinary recording and review | 2 tools; core 3 read + 6 write intents, up to 13 + 16 with `NUTRITION_EVERYDAY_PACKS=all` |
| **compact** (migration / opt-in extended API) | `MCP_TOOL_SURFACE=compact` | Existing v5.4 Agents and explicitly advanced tasks | Same two tool names; 12 read views and 18 write operations |
| **full** (legacy / engine administration) | `MCP_TOOL_SURFACE=full` | Older clients, specialist workflows and maintenance | Original low-level engine tool catalog |

Do not select `compact` or `full` for ordinary dialogue just to expose more functionality. Switching a deployment's mode changes the tools discovered by **all clients of that MCP server instance**. For concurrent users with different needs, use deliberately separated MCP processes/configurations rather than silently switching everyone to a broad catalog.

The underlying SQLite engine, idempotent request receipts, revision history, source-attributed estimates, professional calculations and existing Dashboard/health webhook workflows remain intact. The optional specialist surface is not the default Agent product.

## Critical behavior

- Text meals can be estimated in one user turn when the request clearly asks to record. Keep estimates labeled; never invent local food IDs or measurements.
- Image meals **cannot** use the text shortcut: show one clear food/portion preview, get one user approval, then call `photo_confirm`. The service does not persist the original image.
- Corrections update the original meal with revision/audit history. Duplicate or ambiguous food matches must not silently change the wrong meal.
- Missing measurement days stay unknown. Do not present absence as zero or use approximate meal entries as proof for automatic TDEE recalibration.
- Phone/device health batches use the authenticated `/api/health-webhook`, not repeated Agent tool calls.
- Household deployments use a **trusted shared NAS credential**. A caller holding that credential may access family-member records; this is not appropriate for strangers or multi-tenant health data.

## Implementation and engineering record

- [Everyday surface reduction decision](docs/EVERYDAY_AGENT_SURFACE_ZH.md)
- [Product principles for low-friction estimates](docs/PRODUCT_STRATEGY_AGENT_FIRST_ZH.md)
- [State, correction and photo implementation (historical details)](docs/archive/README_pre_v5_5.md)
- [Photo estimation protocol](docs/PHOTO_ESTIMATION_PROTOCOL.md)
- [Engineering UI design](DESIGN.md)

The v5.4 and earlier reference documents are archived or marked **historical**. They are not the default calling instructions.

## Verification

~~~sh
npm test
~~~

Contract and regression tests cover the default MCP tool catalog, the optional compatibility profiles, member attribution, source provenance, photo confirmation, audit/versioning, idempotency, and time-zone-dependent reporting. These are correctness checks, not model-performance benchmarks.

This is a self-hosted self-observation product, not clinical advice.

## Local-First Personal Agent Stack

Nutrition Tracker MCP runs standalone or composes with three companion local-first MCP servers (full Docker Compose stack in [Agent-WorkBench](https://github.com/Jasonatafricanow/Agent-WorkBench)):

| Server | Role | Install / Registry |
| --- | --- | --- |
| **[Nutrition-Tracker-MCP](https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP)** | Agent-first household SQLite nutrition & health ledger | [GHCR Container](https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP#start) · [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.Jasonatafricanow%2Fnutrition-tracker-mcp/versions/latest) |
| **[MR-Mem](https://github.com/Jasonatafricanow/MR-Mem)** | Long-term source-backed semantic memory | [PyPI](https://pypi.org/project/mr-mem/) · [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.Jasonatafricanow%2Fmr-mem/versions/latest) |
| **[Statebar-mcp](https://github.com/Jasonatafricanow/Statebar-mcp)** | Short-lived current state (deterministic reconciler + sleep-aligned biological day) | [PyPI](https://pypi.org/project/statebar-mcp/) · [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.Jasonatafricanow%2Fstatebar-mcp/versions/latest) |
| **[facetide-mcp](https://github.com/Jasonatafricanow/facetide-mcp)** | Evidence-backed periodic reflection (3-tool loop + 4-view workbench) | [PyPI](https://pypi.org/project/facetide-mcp/) · [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.Jasonatafricanow%2Ffacetide-mcp/versions/latest) |

---

*If traceable, local-first nutrition logging beats noisy calorie apps for you, consider giving the repo a ⭐.*
