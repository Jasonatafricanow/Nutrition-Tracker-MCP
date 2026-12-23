# Nutrition Tracker MCP — Deployment, Tool Surfaces & Household Setup

> Extended configuration, Docker details, household NAS deployment notes, remote Streamable HTTP MCP boundaries, and optional compatibility surfaces moved out of [README.md](../README.md).

---

## 1. Capability Boundary & Tool Surfaces

The default `MCP_TOOL_SURFACE=everyday` is a *product contract*, not a raw gateway to every underlying engine table. Optional household packs (`kitchen`, `meds`, or `all`) are enabled via `NUTRITION_EVERYDAY_PACKS=kitchen,meds`; disabled packs are absent from tool discovery, prompts, and dispatch while leaving data and the dashboard untouched (see [everyday packs](EVERYDAY_AGENT_SURFACE_ZH.md#功能包回收2026-12-06)).

| Surface | Configuration | Intended users | Exposed operations |
| --- | --- | --- | --- |
| **everyday** (default) | `MCP_TOOL_SURFACE=everyday` | Ordinary recording and review | 2 tools; core 3 read + 6 write intents, up to 13 + 16 with `NUTRITION_EVERYDAY_PACKS=all` |
| **compact** (migration / opt-in extended API) | `MCP_TOOL_SURFACE=compact` | Existing v5.4 Agents and explicitly advanced tasks | Same two tool names; 12 read views and 18 write operations |
| **full** (legacy / engine administration) | `MCP_TOOL_SURFACE=full` | Older clients, specialist workflows and maintenance | Original low-level engine tool catalog (39 engine tools + 3 workflow/USDA helpers + 5 household tools when `HOUSEHOLD_CONFIG` is set; static scanners count `2 + 47 = 49` unique tool definitions across all conditional branches, while default `everyday` registers only 2) |

Switching a server's `MCP_TOOL_SURFACE` changes the discovered catalog for **all clients connected to that process**. For concurrent users with different needs, run separate MCP processes/configurations rather than widening the default catalog.

---

## 2. Docker & Hub Navigation

The root `Dockerfile` exposes:

- **Port `3456`**: Local web dashboard + `GET /api/health` + authenticated `/api/{health,dose,symptom,workout}-webhook` ingestion endpoints.
- **Port `3457`**: Optional remote Streamable HTTP MCP listener (**disabled unless explicitly enabled**; uses its own token, port, and host/origin allowlist — see [remote deployment and security](REMOTE_MCP_DEPLOYMENT_ZH.md)).

SQLite persists to `/data/nutrition.db` in containers (or `~/.nutrition-tracker-mcp/nutrition.db` locally; override via `NUTRITION_HOME` or `DB_PATH`), with a built-in Node `HEALTHCHECK` probing `GET /api/health`. The image defaults to `CMD ["node", "server.js"]`, which attaches stdio MCP automatically when launched interactively with `docker run --rm -i ...`; detached HTTP-only deployments (`docker run -d` and `compose.remote.yml`) pass `--no-stdio` so `/dev/null` stdin EOF does not terminate the container.

### Optional Top-Bar Hub Navigation

By default the dashboard renders standalone with zero external links. Self-hosted multi-panel deployments can inject a top navigation bar via `NUTRITION_NAV_LINKS_JSON` (relative `/` paths or `http(s)://` URLs only) and `NUTRITION_HUB_TITLE`.

---

## 3. Trusted Household NAS Deployment

For family deployments, configure `HOUSEHOLD_CONFIG` and `HOUSEHOLD_DATA_DIR` and pass an explicit `memberId` on person-specific calls. `memberId` **labels the record** — it is not a separate authentication credential. Household deployments rely on a **trusted shared NAS credential** and are intended for private personal or trusted family use, never untrusted multi-tenant exposure.

See:
- [Household deployment (中文)](HOUSEHOLD_LIGHTWEIGHT_ZH.md)
- [Installation / Agent setup (中文)](INSTALL_AND_AGENT_SETUP_ZH.md)
- [Remote MCP deployment & security (中文)](REMOTE_MCP_DEPLOYMENT_ZH.md)
- [Photo estimation protocol](PHOTO_ESTIMATION_PROTOCOL.md)
- [Static dashboard preview](../assets/dashboard-preview.jpg)
