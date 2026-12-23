# Nutrition Tracker MCP

[LLM Guide](llms.txt)

[![GitHub Release](https://img.shields.io/github/v/release/Jasonatafricanow/Nutrition-Tracker-MCP?style=flat-square&color=0284C7)](https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP/releases)
[![Official MCP Registry](https://img.shields.io/badge/MCP%20Registry-Official-0A66C2?style=flat-square)](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.Jasonatafricanow%2Fnutrition-tracker-mcp/versions/latest)
[![Glama](https://img.shields.io/badge/Glama-Claimed%20%C2%B7%20License%20A-2563EB?style=flat-square)](https://glama.ai/mcp/servers/@Jasonatafricanow/Nutrition-Tracker-MCP)
[![M8ven Score](https://m8ven.ai/badge/mcp/jasonatafricanow/nutrition-tracker-mcp)](https://m8ven.ai/mcp/jasonatafricanow/nutrition-tracker-mcp?s=readme)
[![CI](https://img.shields.io/github/actions/workflow/status/Jasonatafricanow/Nutrition-Tracker-MCP/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-059669?style=flat-square)](LICENSE)

<!-- mcp-name: io.github.Jasonatafricanow/nutrition-tracker-mcp -->

**An agent-first, local SQLite nutrition and everyday health ledger — tell your AI what you ate in plain language, and let deterministic code handle revisions, idempotency, photo sign-off, and macros.**

<p align="center">
  <img src="assets/dashboard-demo.gif" alt="Nutrition Tracker MCP live dashboard demo: daily calorie/macro allowance, readiness score, light and dark mode, meals, and supplement checklist" width="880">
</p>
<p align="center"><sub>Live capture of the local dashboard on seeded demo data (<code>演示数据</code>): calorie/macro allowance, HRV/readiness card, light &amp; dark themes, meal logging, and daily supplements.</sub></p>

---

## Why Nutrition Tracker MCP

| Pain Point in Calorie Apps & Chatbots | What Nutrition Tracker MCP Enforces |
| :--- | :--- |
| **Weighing every gram causes dropout** | **Agent-first logging.** Your host AI parses natural conversation; estimates stay explicitly labeled instead of pretending to be lab-weighed values. |
| **Meal photos get auto-logged inaccurately** | **Two-step photo staging.** Image meals create a draft (`photo_stage`) and **only** write to the ledger after explicit user approval (`photo_confirm`); original images are never retained. |
| **Fixing a meal creates duplicates or silently edits the wrong one** | **Audited corrections + idempotent receipts.** Updates preserve revision history on the original meal, refuse ambiguous food matches, and prevent retries from double-logging. |
| **Missing days distort weekly averages & TDEE** | **Unknown stays unknown.** Unlogged days are never treated as zero, and rough estimates never silently overwrite metabolic calibration. |
| **30+ fragmented MCP tools burn context** | **2 MCP tools by default** (`nutrition_query` + `nutrition_execute`, 3 read + 6 write intents), with household packs (`kitchen`, `meds`) cleanly opt-in. |

---

## 30-Second Quickstart

**Option 1 — Published GHCR container (fastest, zero local Node setup):**

```sh
docker run --rm -i -v nutrition-data:/data \
  ghcr.io/jasonatafricanow/nutrition-tracker-mcp:5.7.0
```

> **Stdio vs. detached HTTP containers**: `server.js` auto-detects piped stdin (`-i`) and attaches MCP stdio automatically. For detached HTTP-only dashboard/webhook containers (`docker run -d` or `compose.remote.yml`), pass `--no-stdio` (`node server.js --no-stdio`).

**Option 2 — Run from source (Node.js 22.13+):**

```sh
git clone https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP.git
cd Nutrition-Tracker-MCP
npm ci
npm start    # dashboard at http://127.0.0.1:3456; MCP hosts run `node server.js` over stdio
```

Wire into **Claude Desktop**, **Cursor**, **Claude Code**, or **Gemini CLI**:

```json
{
  "mcpServers": {
    "nutrition-tracker": {
      "command": "docker",
      "args": ["run", "--rm", "-i", "-v", "nutrition-data:/data", "ghcr.io/jasonatafricanow/nutrition-tracker-mcp:5.7.0"]
    }
  }
}
```

---

## Everyday Agent Contract (2 Tools, 9 Intents)

| Tool | Intent | User Task |
| --- | --- | --- |
| `nutrition_query` | `summary` | Today's food/health overview or observed-day 7/30-day summary |
| `nutrition_query` | `meals` | Locate an existing meal for review or correction |
| `nutrition_query` | `foods` | Find up to six foods and real local `foodId` values |
| `nutrition_execute` | `meal` | Record text-based estimate, or user-supplied measured food-ID values |
| `nutrition_execute` | `correct` | Correct a recent unambiguous food by name, or an identified meal by ID/revision |
| `nutrition_execute` | `health` | Record weight, sleep, and user-stated observations |
| `nutrition_execute` | `photo_stage` | Create a food-image estimate **draft**, without writing to the ledger |
| `nutrition_execute` | `photo_confirm` | Save a staged image estimate **only after explicit user approval** |
| `nutrition_execute` | `photo_discard` | Dismiss an unconfirmed photo draft when the user decides not to log it |

The canonical parameter contract, member rules, and provenance boundaries live in **[Agent contract (中文)](docs/AGENT_CONTRACT_ZH.md)**.

> **Why static scanners report 49 tools while runtime exposes 2 by default**: `server.js` contains conditional `mcp.registerTool(...)` branches for three opt-in surfaces (`MCP_TOOL_SURFACE`). By default (`everyday`), only **2 tools** (`nutrition_query` + `nutrition_execute`) are registered at runtime. Opt-in `compact` exposes 2 v5.4 compatibility tools, and opt-in `full` (+ optional `HOUSEHOLD_CONFIG`) exposes 47 low-level engine/household/USDA maintenance tools (`2 + 47 = 49` unique static definitions across branches, 47 disabled by default). Optional household packs (`NUTRITION_EVERYDAY_PACKS=kitchen,meds` or `all`) and legacy `compact`/`full` surfaces are documented in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

---

## Honest Boundaries & Verification

- **No embedded LLM & no medical diagnosis**: Self-hosted self-observation ledger only; phone/wearable batches arrive via authenticated `/api/health-webhook` instead of noisy agent loops.
- **Trusted personal / household NAS model**: `memberId` labels family records under a shared NAS credential — not built for untrusted multi-tenant SaaS.

```sh
npm test   # 186 contract & regression tests (tool catalog, provenance, photo approval, revisions, idempotency, timezones)
```

---

## Documentation

| Document | Contents |
| :--- | :--- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | One-page module map, contracts, and known pitfalls |
| [docs/AGENT_CONTRACT_ZH.md](docs/AGENT_CONTRACT_ZH.md) | Canonical Agent parameter contract, examples, and provenance rules |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Docker ports (`3456`/`3457`), hub nav bar, household NAS setup, and `everyday`/`compact`/`full` surfaces |
| [docs/EVERYDAY_AGENT_SURFACE_ZH.md](docs/EVERYDAY_AGENT_SURFACE_ZH.md) | Why the everyday surface was compressed to 2 tools + opt-in packs |
| [docs/PHOTO_ESTIMATION_PROTOCOL.md](docs/PHOTO_ESTIMATION_PROTOCOL.md) | Two-step photo staging and confirmation contract |
| [docs/INSTALL_AND_AGENT_SETUP_ZH.md](docs/INSTALL_AND_AGENT_SETUP_ZH.md) & [docs/REMOTE_MCP_DEPLOYMENT_ZH.md](docs/REMOTE_MCP_DEPLOYMENT_ZH.md) | Platform setup & remote Streamable HTTP MCP security |

---

## Local-First Personal Agent Stack

Nutrition Tracker MCP runs standalone or composes across a 5-server Official MCP Registry suite (full Docker Compose stack in [Agent-WorkBench](https://github.com/Jasonatafricanow/Agent-WorkBench)):

| Server | Role | Install / Registry |
| --- | --- | --- |
| **[Nutrition-Tracker-MCP](https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP)** | Agent-first household SQLite nutrition & health ledger | [GHCR Container](https://github.com/Jasonatafricanow/Nutrition-Tracker-MCP#30-second-quickstart) · [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.Jasonatafricanow%2Fnutrition-tracker-mcp/versions/latest) |
| **[MR-Mem](https://github.com/Jasonatafricanow/MR-Mem)** | Long-term source-backed semantic memory (`TrueSpan`) | [PyPI](https://pypi.org/project/mr-mem/) · [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.Jasonatafricanow%2Fmr-mem/versions/latest) |
| **[Statebar-mcp](https://github.com/Jasonatafricanow/Statebar-mcp)** | Short-lived current state (deterministic reconciler + sleep-aligned biological day) | [PyPI](https://pypi.org/project/statebar-mcp/) · [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.Jasonatafricanow%2Fstatebar-mcp/versions/latest) |
| **[miband11-personal-terminal](https://github.com/Jasonatafricanow/miband11-personal-terminal)** | Cloud-free wearable terminal & governed `miband-mcp` health agent server | [GitHub](https://github.com/Jasonatafricanow/miband11-personal-terminal) · [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.Jasonatafricanow%2Fmiband-mcp/versions/latest) |
| **[facetide-mcp](https://github.com/Jasonatafricanow/facetide-mcp)** | Evidence-backed periodic reflection (3-tool loop + 4-view workbench) | [PyPI](https://pypi.org/project/facetide-mcp/) · [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.Jasonatafricanow%2Ffacetide-mcp/versions/latest) |

---

*If traceable, local-first nutrition logging beats noisy calorie apps for you, consider giving the repo a ⭐.*
