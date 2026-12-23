#!/usr/bin/env node
// Nutrition Tracker MCP：同一进程里同时提供
//   - stdio MCP 工具（给 Claude Desktop / Claude Code 等 Agent 调用）
//   - HTTP 观察窗 + SSE 实时推送 + 手机健康 Webhook
// 多个进程共用同一个 SQLite 文件时，靠 PRAGMA data_version 轮询感知别的进程的写入。
import express from "express";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "path";
import { fileURLToPath } from "url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createEngine, TOOL_DEFS, ToolError } from "./engine.js";
import { PHOTO_ESTIMATION_PROMPT } from "./photo-estimation.js";
import { AGENT_WORKFLOW, AGENT_WORKFLOW_VERSION } from "./agent-workflow.js";
import { createUSDAClient } from "./usda-foods.js";
import {createOpenFoodFactsClient} from "./open-food-facts.js";
import { z } from "zod";
import { startRemoteMcp } from "./remote-mcp.js";
import { createHousehold } from "./household.js";
import { createAgentInterface } from "./agent-interface.js";
import { createEverydayInterface } from "./everyday-interface.js";
import { scopedEveryday, SCOPES } from "./clients.js";
import { parsePacks, visibleSurface, limitEveryday, queryDescription, executeDescription, pickShape } from "./everyday-packs.js";
import { COMPACT_AGENT_WORKFLOW } from "./compact-agent-workflow.js";
import { everydayWorkflow } from "./everyday-agent-workflow.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version;

// Lightweight CLI flags must short-circuit BEFORE touching SQLite or starting Express.
const cliArgs = process.argv.slice(2);
if (cliArgs.includes("--version") || cliArgs.includes("-v")) {
  process.stdout.write(`${PKG_VERSION}\n`);
  process.exit(0);
}
if (cliArgs.includes("--help") || cliArgs.includes("-h")) {
  process.stdout.write(
`nutrition-tracker-mcp v${PKG_VERSION}

Usage:
  nutrition-tracker-mcp [options]

Options:
  --demo        Start with a seeded demo database (macro_demo.db)
  --no-stdio    Run HTTP dashboard / webhooks without attaching MCP stdio
  -v, --version Print package version and exit
  -h, --help    Show this help message and exit

Environment variables:
  DB_PATH                  SQLite database file path (overrides default)
  NUTRITION_HOME           Base data directory (default: ~/.nutrition-tracker-mcp)
  PORT                     HTTP dashboard & webhook port (default: 3456)
  HOST                     HTTP bind address (default: 127.0.0.1)
  HOUSEHOLD_CONFIG         Path to household.json to enable multi-member household mode
  HOUSEHOLD_DATA_DIR       Directory for household member SQLite databases
  NUTRITION_EVERYDAY_PACKS Comma-separated optional packs (plan,library,kitchen,meds,workouts,all)
  HEALTH_WEBHOOK_TOKEN     Bearer token enabling /api/{health,dose,symptom,workout}-webhook
  NUTRITION_NAV_LINKS_JSON Optional JSON array of top-bar navigation links
  NUTRITION_HUB_TITLE      Optional top-bar navigation title (default: 面板)
`
  );
  process.exit(0);
}

const DEMO = cliArgs.includes("--demo");
const PORT = Number(process.env.PORT || 3456);
const HOST = process.env.HOST || "127.0.0.1";
const defaultHomeDir = () => path.resolve(process.env.NUTRITION_HOME || path.join(os.homedir(), ".nutrition-tracker-mcp"));
const inNodeModules = __dirname.split(path.sep).includes("node_modules");

function resolveDefaultDbPath() {
  if (process.env.DB_PATH) return process.env.DB_PATH;
  const legacyDb = path.join(__dirname, "macro_engine.db");
  if (!inNodeModules && !DEMO && fs.existsSync(legacyDb)) return legacyDb;
  const homeDir = defaultHomeDir();
  fs.mkdirSync(homeDir, { recursive: true });
  return path.join(homeDir, DEMO ? "macro_demo.db" : "nutrition.db");
}

function resolveHouseholdDataDir() {
  if (process.env.HOUSEHOLD_DATA_DIR) return path.resolve(process.env.HOUSEHOLD_DATA_DIR);
  const legacyDir = path.join(__dirname, "household-data");
  if (!inNodeModules && fs.existsSync(legacyDir)) return legacyDir;
  const dir = path.join(defaultHomeDir(), "household-data");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const DB_PATH = resolveDefaultDbPath();
// 终端里直接运行时 stdin 是 TTY，不挂 stdio MCP；被 MCP 客户端拉起时 stdin 是管道
const USE_STDIO = !process.stdin.isTTY && !cliArgs.includes("--no-stdio");

function parseNavLinks(rawJson, rawTitle) {
  const hubTitle = typeof rawTitle === "string" && rawTitle.trim() ? rawTitle.trim().slice(0, 40) : "面板";
  if (typeof rawJson !== "string" || !rawJson.trim()) return { hubTitle, navLinks: [] };
  let parsed;
  try { parsed = JSON.parse(rawJson); } catch { return { hubTitle, navLinks: [] }; }
  if (!Array.isArray(parsed)) return { hubTitle, navLinks: [] };
  const navLinks = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const label = typeof item.label === "string" ? item.label.trim() : "";
    if (!label || label.length > 40) continue;
    const href = typeof item.href === "string" ? item.href.trim() : "";
    if (!href || /[\u0000-\u001f\u007f]/.test(href)) continue;
    let safeHref = false;
    if (href.startsWith("/") && !href.startsWith("//") && !href.startsWith("/\\")) {
      safeHref = true;
    } else {
      try {
        const u = new URL(href);
        safeHref = u.protocol === "http:" || u.protocol === "https:";
      } catch {
        safeHref = false;
      }
    }
    if (!safeHref) continue;
    const entry = { label, href, current: item.current === true };
    if (typeof item.key === "string" && item.key.trim()) entry.key = item.key.trim().slice(0, 40);
    navLinks.push(entry);
  }
  return { hubTitle, navLinks };
}
const { hubTitle: HUB_TITLE, navLinks: NAV_LINKS } = parseNavLinks(
  process.env.NUTRITION_NAV_LINKS_JSON,
  process.env.NUTRITION_HUB_TITLE
);

const log = (...a) => console.error("[Nutrition Tracker MCP]", ...a); // stdout 留给 MCP 协议
// Which everyday packs an Agent is shown (everyday-packs.js). Default: the core only.
const EVERYDAY_PACKS = parsePacks(process.env.NUTRITION_EVERYDAY_PACKS);
// Input fields that only some intents use; a field is left out of the schema when none of them is shown.
const QUERY_FIELD_USES = {
  query:['recipes','cookbook'], recipeId:['recipes','cookbook'], fromDate:['plan','shopping'], toDate:['plan','shopping'],
  includeLogged:['shopping'], includeGone:['pantry'], days:['workouts','timeline'], menuId:['menu'],
};
const ARG_FIELD_USES = {
  name:['recipe_save'], servings:['recipe_save','plan_set','plan_log'], steps:['recipe_save'], recipeId:['recipe_save','plan_set'],
  entryId:['plan_remove','plan_log'], replace:['plan_set'], aliases:['food_add'], state:['food_add'],
  p:['food_add'], c:['food_add'], f:['food_add'], dataSource:['food_add'], reviewedCandidateIds:['food_add'],
  confirmDistinct:['food_add'], label:['food_add'],
};
const engine = createEngine(DB_PATH, { demo: DEMO });
const household = process.env.HOUSEHOLD_CONFIG ? createHousehold({
  configPath: path.resolve(process.env.HOUSEHOLD_CONFIG),
  dir: resolveHouseholdDataDir(),
  engineFactory: createEngine,
  primaryEngine: engine
}) : null;
const usda = createUSDAClient();
const openFoodFacts = createOpenFoodFactsClient();
const csrfToken = randomBytes(32).toString("hex");
const apiToken = process.env.NUTRITION_API_TOKEN;
const webhookToken = process.env.HEALTH_WEBHOOK_TOKEN;
const matches = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const IS_LOOPBACK_BIND = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(String(HOST || "").trim().toLowerCase());
const REQUIRE_API_TOKEN = Boolean(apiToken) || !IS_LOOPBACK_BIND;
const DASHBOARD_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

function parseHostHeader(raw) {
  const s = String(raw ?? "").trim();
  if (!s || /[\u0000-\u001f\u007f\s/\\@?#]/.test(s)) return null;
  try {
    const u = new URL("http://" + s);
    if (u.username || u.password || u.pathname !== "/" || u.search || u.hash || !u.hostname) return null;
    return { host: u.host.toLowerCase(), hostname: u.hostname.toLowerCase(), port: u.port };
  } catch {
    return null;
  }
}

function buildDashboardHostPolicy(rawCsv) {
  const exactHosts = new Set();
  const hostnames = new Set();
  for (const part of String(rawCsv ?? "").split(",")) {
    const tok = part.trim();
    if (!tok) continue;
    const parsed = parseHostHeader(tok);
    if (!parsed) continue;
    if (parsed.port) exactHosts.add(parsed.host);
    else hostnames.add(parsed.hostname);
  }
  return { exactHosts, hostnames };
}
const DASHBOARD_HOST_POLICY = buildDashboardHostPolicy(process.env.DASHBOARD_ALLOWED_HOSTS);

function isAllowedDashboardHost(rawHost, boundPort) {
  const parsed = parseHostHeader(rawHost);
  if (!parsed) return false;
  const portStr = String(boundPort);
  const localExact = new Set([
    `localhost:${portStr}`,
    `127.0.0.1:${portStr}`,
    `[::1]:${portStr}`,
  ]);
  if (portStr === "80") {
    localExact.add("localhost");
    localExact.add("127.0.0.1");
    localExact.add("[::1]");
  }
  if (localExact.has(parsed.host)) return true;
  if (DASHBOARD_HOST_POLICY.exactHosts.has(parsed.host)) return true;
  if (DASHBOARD_HOST_POLICY.hostnames.has(parsed.hostname)) return true;
  return false;
}

function hasValidApiToken(req) {
  if (!apiToken) return false;
  const bearer = req.get("Authorization")?.replace(/^Bearer /i, "");
  return matches(bearer, apiToken);
}

// Browser clients must first read a same-origin session token; no wildcard CORS.
// Programmatic HTTP clients (and non-loopback or token-protected instances) must use NUTRITION_API_TOKEN.
function sameOrigin(req) {
  const secFetchSite = String(req.get("Sec-Fetch-Site") || "").trim().toLowerCase();
  if (secFetchSite === "cross-site") return false;
  const reqHost = parseHostHeader(req.get("Host"));
  if (!reqHost) return false;
  const origin = req.get("Origin");
  if (origin) {
    if (origin === "null") return false;
    try {
      const u = new URL(origin);
      if (!["http:", "https:"].includes(u.protocol)) return false;
      if (u.username || u.password || u.pathname !== "/" || u.search || u.hash) return false;
      const hostMatch = u.host.toLowerCase() === reqHost.host || DASHBOARD_HOST_POLICY.hostnames.has(u.hostname.toLowerCase());
      if (!hostMatch) return false;
    } catch {
      return false;
    }
  }
  const referer = req.get("Referer");
  if (referer) {
    try {
      const u = new URL(referer);
      if (!["http:", "https:"].includes(u.protocol)) return false;
      if (u.username || u.password) return false;
      const hostMatch = u.host.toLowerCase() === reqHost.host || DASHBOARD_HOST_POLICY.hostnames.has(u.hostname.toLowerCase());
      if (!hostMatch) return false;
    } catch {
      return false;
    }
  }
  return true;
}
function authorizeDispatch(req, res, next) {
  if (!sameOrigin(req)) return res.status(403).json({ok:false,error:"Cross-origin write denied"});
  const ct = String(req.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (ct !== "application/json") return res.status(415).json({ok:false,error:"Content-Type must be application/json"});
  if (REQUIRE_API_TOKEN) {
    if (hasValidApiToken(req)) return next();
    return res.status(401).json({ok:false,error:"Bearer token authentication required"});
  }
  const token = req.get("X-Nutrition-CSRF");
  if (matches(token, csrfToken)) return next();
  return res.status(401).json({ok:false,error:"Write authentication required"});
}
function authorizeWebhook(req, res, next) {
  if (!webhookToken) return res.status(503).json({ok:false,error:"Webhook disabled; configure HEALTH_WEBHOOK_TOKEN"});
  const bearer = req.get("Authorization")?.replace(/^Bearer /i, "");
  if (!matches(bearer, webhookToken)) return res.status(401).json({ok:false,error:"Webhook authentication required"});
  next();
}

// ==================== HTTP + SSE ====================
const app = express();
app.disable("x-powered-by");
let httpServer = null;
app.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", DASHBOARD_CSP);
  const activePort = httpServer?.address()?.port ?? PORT;
  if (!isAllowedDashboardHost(req.get("Host"), activePort)) {
    return res.status(403).json({ ok: false, error: "Host denied" });
  }
  next();
});
app.use("/api", (req, res, next) => {
  if (!sameOrigin(req)) return res.status(403).json({ ok: false, error: "Cross-origin request denied" });
  next();
});
app.use(express.json({limit:"128kb"}));

const sseClients = new Set();
function broadcast() {
  if (!sseClients.size) return;
  const data = `data: ${JSON.stringify(engine.buildSnapshot())}\n\n`;
  for (const res of sseClients) res.write(data);
}

function run(tool, args, source) {
  const result = engine.execute(tool, args, source);
  if (tool !== "get_snapshot") broadcast();
  return result;
}

app.get("/", (req, res) => res.sendFile(path.join(__dirname, "viewport.html")));
app.get("/api/health", (req, res) => res.json({
  ok: true,
  service: "nutrition-tracker-mcp",
  version: PKG_VERSION,
  household: Boolean(household),
  packs: [...EVERYDAY_PACKS],
}));
app.get("/api/session", (req, res) => {
  if (!sameOrigin(req)) return res.status(403).json({ ok: false });
  if (REQUIRE_API_TOKEN && !hasValidApiToken(req)) {
    return res.status(401).json({ ok: false, error: "Session authentication required" });
  }
  res.json({ csrfToken, hubTitle: HUB_TITLE, navLinks: NAV_LINKS });
});

app.get("/api/snapshot", (req, res) => res.json(engine.buildSnapshot()));
app.get("/api/advisory", (req, res) => {
  try {
    const template = typeof req.query.template === "string" ? req.query.template : undefined;
    res.json(engine.execute("get_carb_cycling_advice", template ? { template } : {}, "HTTP_READ"));
  } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});
app.get("/api/household", (req,res)=> {
  if (!household) return res.status(404).json({error:"Household mode disabled"});
  if (!sameOrigin(req)) return res.status(403).json({error:"Origin denied"});
  try {
    // On-demand member meal list for the lightweight Dashboard correction panel.
    if(req.query.view==='meals'){
      if(typeof req.query.memberId!=='string')return res.status(400).json({error:"memberId required"});
      return res.json(household.memberTool(req.query.memberId,"get_meal_history",{}));
    }
    // Read-only household stock for the dashboard: fridge, medicine cabinet, workouts.
    if(req.query.view==='pantry')return res.json(household.stock.pantry());
    if(req.query.view==='pantry_alerts'){
      const soon=req.query.soonDays==null?2:Number(req.query.soonDays);
      return res.json(household.stock.pantryAlerts({soonDays:Number.isInteger(soon)?soon:2}));
    }
    if(req.query.view==='meds')return res.json(household.stock.meds());
    if(req.query.view==='workouts')return res.json(household.stock.workouts({days:7}));
    // The kitchen (open menus, the cookbook) and each member's symptom/dose timeline.
    if(req.query.view==='kitchen')return res.json(household.kitchen.kitchen());
    if(req.query.view==='cookbook')return res.json(household.kitchen.cookbook({}));
    if(req.query.view==='menu')return res.json(household.kitchen.menu({menuId:String(req.query.menuId??'')}));
    if(req.query.view==='timeline')return res.json(household.timeline({days:7}));
    res.json(household.context());
  } catch(e){res.status(400).json({error:e.message});}
});

app.get("/api/pantry-alerts", (req, res) => {
  if (!household) return res.status(404).json({ ok: false, error: "Household mode disabled" });
  if (!sameOrigin(req)) return res.status(403).json({ ok: false, error: "Origin denied" });
  try {
    const soon = req.query.soonDays == null ? 2 : Number(req.query.soonDays);
    res.json(household.stock.pantryAlerts({ soonDays: Number.isInteger(soon) ? soon : 2 }));
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/stream", (req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no" // the LAN ingress is nginx: pass events through unbuffered
  });
  res.write(`data: ${JSON.stringify(engine.buildSnapshot())}\n\n`);
  sseClients.add(res);
  // nginx drops a proxied stream after 60s without data; a comment line every 25s keeps it open.
  const ping = setInterval(() => res.write(": ping\n\n"), 25000);
  req.on("close", () => { clearInterval(ping); sseClients.delete(res); });
});

// The dashboard's own hands on the shared kitchen (fridge, menus, cookbook): the same everyday writes an agent
// uses, kitchen scope only, stamped "页面".
let pageKitchen=null;
const pageClient={name:'页面',scope:'page'};
app.post("/api/mcp-dispatch", authorizeDispatch, async (req, res) => {
  try {
    const {tool,args,memberId,op,view}=req.body??{};
    if(op!==undefined||view!==undefined){
      if(!household)return res.status(404).json({ok:false,error:"Household mode disabled"});
      pageKitchen??=scopedEveryday(createEverydayInterface(createAgentInterface({engine,household,usda,openFoodFacts})),pageClient);
      const out=view!==undefined?await pageKitchen.query({...(args??{}),view}):await pageKitchen.execute({operation:op,args:args??{},includeContext:false});
      return res.json({ok:true,...out});
    }
    if(memberId!==undefined){
      if(!household||typeof memberId!=='string')return res.status(400).json({ok:false,error:"Invalid household member"});
      return res.json(household.memberTool(memberId,tool,args));
    }
    res.json(run(tool,args,"VIEWPORT"));
  } catch (e) {
    const kitchenCall=req.body?.op!==undefined||req.body?.view!==undefined; // refusals there are the caller's mistake
    res.status(e instanceof ToolError||kitchenCall ? 400 : 500).json({ ok: false, error: e.message });
  }
});

// Existing private NAS webhook also accepts a bounded batch from one member's phone.
// Each event has an independent idempotency key. No new accounts or device auth system.
const healthNumber = v => v === undefined || v === null || v === "" ? undefined : Number(v);
function parseHealthReading(b) {
  return {scaleWeightKg:healthNumber(b.weightKg??b.scaleWeightKg),
    measuredAt:b.measuredAt,sourceEventId:b.sourceEventId,hrvMetric:b.hrvMetric,
    hrvMs:healthNumber(b.hrvMs),rhrBpm:healthNumber(b.rhrBpm),sleepHours:healthNumber(b.sleepHours),
    deepSleepPct:healthNumber(b.deepSleepPct),steps:healthNumber(b.steps),activeKcal:healthNumber(b.activeKcal)};
}
app.post("/api/health-webhook", authorizeWebhook, (req,res)=>{
  const b=req.body||{};
  try{
    const memberId=b.memberId??household?.primary??undefined; // no memberId = the primary member
    if(household && !memberId)return res.status(400).json({ok:false,error:"memberId required in household mode"});
    if(!household && b.memberId)return res.status(400).json({ok:false,error:"memberId requires household mode"});
    if(household)household.member(memberId); // reject invalid member before processing a batch
    // Keep the webhook source on every path: the sleep gate and per-source dedup key on it.
    const source=b.source?`HEALTH_WEBHOOK:${b.source}`:"HEALTH_WEBHOOK";
    const write=(reading)=>{
      const args=parseHealthReading(reading);
      return household&&memberId!==household.primary?household.memberTool(memberId,"log_morning_checkin",args,source):
        run("log_morning_checkin",args,source);
    };
    if(!Object.hasOwn(b,'events'))return res.json({ok:true,...write(b)}); // legacy single payload
    if(!Array.isArray(b.events)||b.events.length<1||b.events.length>30)
      return res.status(400).json({ok:false,error:"events must contain 1–30 readings"});
    const results=b.events.map((reading,index)=>{
      try{
        if(!reading||typeof reading!=='object'||Array.isArray(reading))throw Error("invalid reading");
        if(!reading.sourceEventId||typeof reading.sourceEventId!=='string')throw Error("sourceEventId required per event");
        if(!reading.measuredAt||typeof reading.measuredAt!=='string')throw Error("measuredAt required per event");
        if(!['weightKg','scaleWeightKg','hrvMs','rhrBpm','sleepHours','deepSleepPct','steps','activeKcal']
          .some(key=>reading[key]!==undefined&&reading[key]!==null&&reading[key]!==''))throw Error("reading has no measurement");
        return {index,ok:true,...write(reading)};
      }catch(e){return {index,ok:false,error:e.message};}
    });
    const succeeded=results.filter(x=>x.ok),failed=results.length-succeeded.length;
    return res.status(failed?207:200).json({ok:failed===0,partial:failed>0,
      succeeded:succeeded.length,failed,memberId:memberId??null,results});
  }catch(e){return res.status(400).json({ok:false,error:e.message});}
});

// A dose a member took (O40). Only statebar posts here, after checking the owner's own words; the agent
// cannot log doses directly. Same token as the health webhook.
app.post("/api/dose-webhook", authorizeWebhook, (req,res)=>{
  const b=req.body||{};
  try{
    if(!household)return res.status(400).json({ok:false,error:"dose log requires household mode"});
    const memberId=b.memberId??household.primary;
    household.member(memberId);
    if(!b.sourceEventId||typeof b.sourceEventId!=='string')return res.status(400).json({ok:false,error:"sourceEventId required"});
    const out=household.stock.logDose({memberId,medication:b.medication,takenAt:b.takenAt,amount:b.amount,
      sourceEventId:b.sourceEventId,source:b.source?`statebar:${b.source}`:'statebar',note:b.note,void:b.void===true,reason:b.reason});
    if(b.void!==true&&out.ok&&!out.duplicate){
      try{
        const cleanAmt = typeof b.amount === 'string' ? b.amount.trim().slice(0, 60) : (b.amount == null ? undefined : String(b.amount).slice(0, 60));
        const synced=household.syncSupplementFromDose(memberId,{medicationId:out.medicationId,medicationName:out.medication,saidAs:b.medication,amount:cleanAmt,takenAt:b.takenAt});
        if(synced?.matched?.length)out.supplementsSynced=synced.matched;
      }catch(e){log('dose supplement sync failed:', e?.message || e);}
    }
    broadcast();
    return res.json(out);
  }catch(e){return res.status(400).json({ok:false,error:e.message});}
});

// A symptom appearing, easing or going away, as the member said it. Only statebar posts here (its symptom
// states are the source; the plugin keeps them for the symptom/dose timeline and infers nothing from them).
// {void:true, sourceEventId} retracts one (the row stays, traceable). Same token as the health webhook.
app.post("/api/symptom-webhook", authorizeWebhook, (req,res)=>{
  const b=req.body||{};
  try{
    if(!household)return res.status(400).json({ok:false,error:"symptom log requires household mode"});
    const memberId=b.memberId??household.primary;
    household.member(memberId);
    if(!b.sourceEventId||typeof b.sourceEventId!=='string')return res.status(400).json({ok:false,error:"sourceEventId required"});
    const out=household.stock.logSymptom({memberId,symptom:b.symptom,key:b.key,status:b.status,at:b.at,episodeId:b.episodeId,
      sourceEventId:b.sourceEventId,source:b.source?`statebar:${b.source}`:'statebar',void:b.void===true,reason:b.reason});
    broadcast();
    return res.json(out);
  }catch(e){return res.status(400).json({ok:false,error:e.message});}
});

// A workout a member did (O40). Only statebar posts here, after checking the owner's own words.
app.post("/api/workout-webhook", authorizeWebhook, (req,res)=>{
  const b=req.body||{};
  try{
    if(!household)return res.status(400).json({ok:false,error:"workout log requires household mode"});
    const memberId=b.memberId??household.primary;
    household.member(memberId);
    if(!b.sourceEventId||typeof b.sourceEventId!=='string')return res.status(400).json({ok:false,error:"sourceEventId required"});
    const out=household.stock.logWorkout({memberId,activity:b.activity,date:b.date,
      durationMin:b.durationMin==null?undefined:Number(b.durationMin),sourceEventId:b.sourceEventId,
      source:b.source?`statebar:${b.source}`:'statebar',note:b.note});
    broadcast();
    return res.json(out);
  }catch(e){return res.status(400).json({ok:false,error:e.message});}
});

httpServer = app.listen(PORT, HOST, () => {
  const boundPort = httpServer.address()?.port ?? PORT;
  log(`观察窗 http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${boundPort}  DB=${path.basename(DB_PATH)}${DEMO ? " (demo)" : ""}`);
});
httpServer.on("error", (e) => {
  if (e.code === "EADDRINUSE") log(`端口 ${PORT} 已被占用（大概率是另一个 Nutrition Tracker MCP 实例），本进程只提供 MCP 工具`);
  else log("HTTP 启动失败:", e.message);
});

// 别的进程（另一个 MCP 客户端拉起的实例）写库后，这里也推送给观察窗
let lastVersion = engine.dataVersion();
setInterval(() => {
  const v = engine.dataVersion();
  if (v !== lastVersion) { lastVersion = v; broadcast(); }
}, 1000).unref();

// 跨过零点时让观察窗切到新的一天
let lastDate = engine.buildSnapshot().date;
setInterval(() => {
  const d = engine.buildSnapshot().date;
  if (d !== lastDate) { lastDate = d; broadcast(); }
}, 60_000).unref();

// ==================== MCP ====================
// client: who is calling (remote-mcp.js); stdio is the local owner with full scope.
function createMcpServer(client={name:'local',scope:'full'}) {
  // Everyday is the product default; compact is the v5.4 migration profile;
  // full preserves the original low-level engine tools for specialist users.
  const surface=(process.env.MCP_TOOL_SURFACE||'everyday').trim().toLowerCase();
  if(!['everyday','compact','full'].includes(surface))throw Error('Invalid MCP_TOOL_SURFACE');
  // Only the everyday surface knows scopes; a kitchen-only bot never gets the low-level tools.
  if(client.scope!=='full'&&surface!=='everyday')throw Error('scoped MCP clients need MCP_TOOL_SURFACE=everyday');
  const compact=createAgentInterface({engine,household,usda,openFoodFacts});
  // What this Agent is SHOWN: the enabled packs (core by default), or a scoped client's own scope.
  const shown=visibleSurface(EVERYDAY_PACKS,SCOPES[client.scope]);
  const everyday=limitEveryday(scopedEveryday(createEverydayInterface(compact),client),shown);
  const fullSurface=surface==='full';
  const mcp = new McpServer({ name: "nutrition-tracker-mcp", version: PKG_VERSION });

  const compactCall = (fn)=>async(args)=>{
    try {return {content:[{type:'text',text:JSON.stringify(await fn(args))}]};}
    catch(e){return {isError:true,content:[{type:'text',text:e.message}]};}
  };
  if (surface==='everyday') {
    mcp.registerTool('nutrition_query', {
      description:queryDescription(shown),
      annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
      inputSchema:pickShape({
        view:shown.reads.includes('summary')?z.enum(shown.reads).default('summary'):z.enum(shown.reads),
        memberId:z.string().optional().describe('Member attribution in household mode, required for personal 7d/30d report'),
        period:z.enum(['today','7d','30d']).default('today').describe('Only summary uses 7d/30d; missing records stay unknown'),
        focus:z.enum(['daily','food','health']).default('daily').describe('Today summary category'),
        date:z.string().optional().describe('Exact YYYY-MM-DD for meals'),
        queries:z.array(z.string()).min(1).max(6).optional().describe('Local food names for foods view'),
        limit:z.number().int().min(1).max(5).default(5),
        query:z.string().max(100).optional().describe('recipes: name filter'),
        recipeId:z.string().optional().describe('recipes: return one recipe with ingredients and steps'),
        fromDate:z.string().optional().describe('plan/shopping: YYYY-MM-DD, default today'),
        toDate:z.string().optional().describe('plan/shopping: YYYY-MM-DD, at most 14 days'),
        includeLogged:z.boolean().optional().describe('shopping: also count plan entries already logged'),
        includeGone:z.boolean().optional().describe('pantry: also list used-up and discarded items'),
        days:z.number().int().min(1).max(90).optional().describe('workouts: how many days back, default 14; timeline: default 7, at most 60'),
        menuId:z.string().optional().describe('menu: which menu')
      },QUERY_FIELD_USES,shown.reads)
    },compactCall(everyday.query));
    mcp.registerTool('nutrition_execute', {
      description:executeDescription(shown),
      annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:false},
      inputSchema:{
        memberId:z.string().optional().describe('Member attribution, not separate authentication'),
        operation:z.enum(shown.writes),
        args:z.object(pickShape({
          mealSlot:z.string().optional(),source:z.enum(['text','measured','receipt','photo']).optional().describe('meal: text|measured; pantry add: text|receipt|photo'),
          items:z.array(z.object({
            name:z.string().optional(),foodId:z.string().optional(),
            weightGrams:z.number().positive().optional().describe('meal items: required (the engine checks); pantry items: not used'),
            quantity:z.string().optional().describe('pantry items: amount as said, e.g. 600g, 4根'),
            p:z.number().min(0).optional(),c:z.number().min(0).optional(),
            f:z.number().min(0).optional()
          }).passthrough()).optional(),
          requestId:z.string().optional(),date:z.string().optional(),
          foodName:z.string().optional(),weightGrams:z.number().positive().optional(),
          mealId:z.string().optional(),expectedRevision:z.number().int().min(0).optional(),
          scaleWeightKg:z.number().positive().optional(),
          sleepHours:z.number().min(0).max(24).optional(),
          rhrBpm:z.number().positive().optional(),hrvMs:z.number().positive().optional(),
          hrvMetric:z.enum(['SDNN','RMSSD']).optional(),
          measuredAt:z.string().optional(),sourceEventId:z.string().optional(),
          kind:z.string().optional(),systolic:z.number().optional(),
          diastolic:z.number().optional(),value:z.number().optional(),note:z.string().optional(),
          draftId:z.string().min(1).optional().describe('Required for photo_confirm and photo_discard; discard closes only this one unconfirmed draft'),
          name:z.string().optional().describe('recipe_save: recipe name'),
          servings:z.number().positive().optional().describe('recipe_save: servings per batch; plan_set/plan_log: servings eaten'),
          steps:z.array(z.string()).optional().describe('recipe_save: optional cooking steps'),
          recipeId:z.string().optional().describe('recipe_save (update) / plan_set'),
          entryId:z.string().optional().describe('plan_remove / plan_log'),
          replace:z.boolean().optional().describe('plan_set: replace unlogged entries in that date+slot'),
          aliases:z.array(z.string()).optional().describe('food_add: other names, e.g. 西红柿'),
          state:z.enum(['raw','cooked','as_sold']).optional().describe('food_add: nutrient values are per 100g raw / cooked / as sold'),
          p:z.number().min(0).optional(),c:z.number().min(0).optional(),f:z.number().min(0).optional(),
          dataSource:z.string().optional().describe('food_add: source of the per-100g values'),
          reviewedCandidateIds:z.array(z.string()).optional().describe('food_add: all similar-food candidate IDs you reviewed'),
          confirmDistinct:z.boolean().optional().describe('food_add: none of the reviewed candidates is the same food'),
          label:z.object({
            brand:z.string(),name:z.string(),variant:z.string().optional(),aliases:z.array(z.string()).optional(),
            netAmount:z.number().positive().optional(),unit:z.enum(['g','ml']).optional(),
            basis:z.enum(['per100','perServing']).optional(),servingAmount:z.number().positive().optional(),
            energyKj:z.number().positive().optional(),energyKcal:z.number().positive().optional(),
            p:z.number().min(0),c:z.number().min(0),f:z.number().min(0),barcode:z.string().optional(),
            pieces:z.number().int().min(2).optional().describe('how many pieces in the pack, as printed (6 个装)')
          }).optional().describe('food_add from a package nutrition label: values as printed on the label basis; kcal booked from the label energy'),
        },ARG_FIELD_USES,shown.writes)).passthrough().default({}).describe('For photo_stage/confirm, use the existing estimate_meal_photo MCP Prompt: estimate/matches or draftId/confirmed/confirmationEvidence/decisions; never commit without approval. photo_discard takes only draftId and requires explicit user intent to dismiss that draft'),
        includeContext:z.boolean().default(true).describe('Include short updated context after routine writes')
      }
    },compactCall(everyday.execute));
  }
  // v5.4 compatibility surface: two tools, but 12 read and 18 write variants.
  if (surface==='compact') {
    mcp.registerTool('nutrition_query', {
      description:'Focused reads: household health/food context; foods (1–6 queries); barcode Open Food Facts packaging lookup; family_recipes saved household meal snapshots; report (7/30 days); meals/history; photo_draft; capabilities. External barcode values are candidates, NOT local food IDs.',
      annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true},
      inputSchema:{
        view:z.enum(['household','member','foods','barcode','family_recipes','report','meals','health_history','templates','photo_draft','capabilities','nutrition_detail']).default('household'),
        memberId:z.string().optional().describe('Required for personal queries in household mode; absent for whole-family overview'),
        focus:z.enum(['daily','food','health','all']).default('daily'),
        queries:z.array(z.string()).max(6).optional().describe('Foods: up to six food names together, one MCP call'),
        query:z.string().optional().describe('Single food search / template keyword; for nutrition_detail, exact read tool name'),
        date:z.string().optional(),days:z.number().int().min(1).max(90).default(14),
        barcode:z.string().optional().describe('Barcode lookup: 8–14 digits; preserves leading zeroes; read-only external reference'),
        limit:z.number().int().min(1).max(10).default(5),draftId:z.string().optional(),
        domain:z.enum(['daily','photo','planning','history','extras']).optional(),
        source:z.enum(['local','usda']).optional()
      }
    },compactCall(compact.query));
    mcp.registerTool('nutrition_execute', {
      description:'ONE write: quick_meal({mealSlot,source:text,requestId,items:[{name,weightGrams,foodId? OR p,c,f}]}) saves TEXT estimates, editable later. PHOTO: first photo_stage, show user ONE food-identification/amount preview and ask for a single confirmation, THEN photo_confirm with one decision per item (generated by Agent), never auto-write on image alone. correction edits prior meal; other operations checkin, health_observation, templates and plans.',
      annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:false},
      inputSchema:{
        memberId:z.string().optional().describe('Required for writes to a household member; no individual credentials'),
        operation:z.enum(['meal','quick_meal','checkin','health_observation','correction','recent_correction','photo_stage','photo_confirm','photo_discard','template_save','template_log','supplement','supplement_plan','plan','profile','intake_complete','food_add','acknowledge','advanced']),
        args:z.object({
          mealSlot:z.string().optional(),source:z.enum(['text']).optional(),
          requestId:z.string().min(1).optional(),date:z.string().optional(),
          foodName:z.string().optional(),weightGrams:z.number().positive().optional(),
          mealId:z.string().optional(),expectedRevision:z.number().int().min(0).optional(),
          items:z.array(z.object({name:z.string().optional(),foodId:z.string().optional(),
            weightGrams:z.number().positive(),p:z.number().min(0).optional(),
            c:z.number().min(0).optional(),f:z.number().min(0).optional()}).passthrough()).optional(),
          sleepHours:z.number().min(0).max(24).optional(),rhrBpm:z.number().positive().optional(),
          hrvMs:z.number().positive().optional(),measuredAt:z.string().optional(),
          sourceEventId:z.string().optional(),kind:z.string().optional(),
          systolic:z.number().optional(),diastolic:z.number().optional(),
          value:z.number().optional(),note:z.string().optional(),
        }).passthrough().default({}).describe('Typed frequent meal/correction/checkin fields; rare photo and advanced fields pass through to the unchanged engine-specific validator'),
        tool:z.string().optional().describe('Only with operation=advanced; exact underlying engine mutation name'),
        includeContext:z.boolean().default(true).describe('For meal/checkin/health/correction, include brief updated state so no follow-up query is needed')
      }
    },compactCall(compact.execute));
  }

  if (fullSurface) {
  const engineTool = (name) => async (args) => {
    try {
      return { content: [{ type: "text", text: JSON.stringify(run(name, args, "MCP_AGENT"), null, 1) }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: e.message }] };
    }
  };
  mcp.registerTool('get_photo_estimation_protocol', { description: TOOL_DEFS.get_photo_estimation_protocol.description, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.get_photo_estimation_protocol.shape }, engineTool('get_photo_estimation_protocol'));
  mcp.registerTool('stage_photo_estimate', { description: TOOL_DEFS.stage_photo_estimate.description, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, inputSchema: TOOL_DEFS.stage_photo_estimate.shape }, engineTool('stage_photo_estimate'));
  mcp.registerTool('prepare_photo_meal', { description: TOOL_DEFS.prepare_photo_meal.description, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, inputSchema: TOOL_DEFS.prepare_photo_meal.shape }, engineTool('prepare_photo_meal'));
  mcp.registerTool('get_photo_meal_draft', { description: TOOL_DEFS.get_photo_meal_draft.description, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.get_photo_meal_draft.shape }, engineTool('get_photo_meal_draft'));
  mcp.registerTool('confirm_photo_meal', { description: TOOL_DEFS.confirm_photo_meal.description, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.confirm_photo_meal.shape }, engineTool('confirm_photo_meal'));
  mcp.registerTool('discard_photo_meal', { description: TOOL_DEFS.discard_photo_meal.description, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.discard_photo_meal.shape }, engineTool('discard_photo_meal'));
  mcp.registerTool('get_agent_context', { description: TOOL_DEFS.get_agent_context.description, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.get_agent_context.shape }, engineTool('get_agent_context'));
  mcp.registerTool('get_snapshot', { description: TOOL_DEFS.get_snapshot.description, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.get_snapshot.shape }, engineTool('get_snapshot'));
  mcp.registerTool('set_profile', { description: TOOL_DEFS.set_profile.description, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.set_profile.shape }, engineTool('set_profile'));
  mcp.registerTool('log_morning_checkin', { description: TOOL_DEFS.log_morning_checkin.description, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, inputSchema: TOOL_DEFS.log_morning_checkin.shape }, engineTool('log_morning_checkin'));
  mcp.registerTool('calibrate_metabolic_tdee', { description: TOOL_DEFS.calibrate_metabolic_tdee.description, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.calibrate_metabolic_tdee.shape }, engineTool('calibrate_metabolic_tdee'));
  mcp.registerTool('mark_intake_complete', { description: TOOL_DEFS.mark_intake_complete.description, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.mark_intake_complete.shape }, engineTool('mark_intake_complete'));
  mcp.registerTool('get_carb_cycling_advice', { description: TOOL_DEFS.get_carb_cycling_advice.description, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.get_carb_cycling_advice.shape }, engineTool('get_carb_cycling_advice'));
  mcp.registerTool('set_day_context', { description: TOOL_DEFS.set_day_context.description, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.set_day_context.shape }, engineTool('set_day_context'));
  mcp.registerTool('update_weekly_schedule', { description: TOOL_DEFS.update_weekly_schedule.description, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.update_weekly_schedule.shape }, engineTool('update_weekly_schedule'));
  mcp.registerTool('log_estimated_meal', { description: TOOL_DEFS.log_estimated_meal.description, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.log_estimated_meal.shape }, engineTool('log_estimated_meal'));
  mcp.registerTool('log_meal_items', { description: TOOL_DEFS.log_meal_items.description, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, inputSchema: TOOL_DEFS.log_meal_items.shape }, engineTool('log_meal_items'));
  mcp.registerTool('search_foods', { description: TOOL_DEFS.search_foods.description, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.search_foods.shape }, engineTool('search_foods'));
  mcp.registerTool('get_meal_history', { description: TOOL_DEFS.get_meal_history.description, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.get_meal_history.shape }, engineTool('get_meal_history'));
  mcp.registerTool('save_meal_template', { description: TOOL_DEFS.save_meal_template.description, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, inputSchema: TOOL_DEFS.save_meal_template.shape }, engineTool('save_meal_template'));
  mcp.registerTool('list_meal_templates', { description: TOOL_DEFS.list_meal_templates.description, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.list_meal_templates.shape }, engineTool('list_meal_templates'));
  mcp.registerTool('log_meal_template', { description: TOOL_DEFS.log_meal_template.description, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, inputSchema: TOOL_DEFS.log_meal_template.shape }, engineTool('log_meal_template'));
  mcp.registerTool('export_nutrition_data', { description: TOOL_DEFS.export_nutrition_data.description, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.export_nutrition_data.shape }, engineTool('export_nutrition_data'));
  mcp.registerTool('update_meal_item', { description: TOOL_DEFS.update_meal_item.description, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }, inputSchema: TOOL_DEFS.update_meal_item.shape }, engineTool('update_meal_item'));
  mcp.registerTool('correct_recent_meal', { description: TOOL_DEFS.correct_recent_meal.description, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.correct_recent_meal.shape }, engineTool('correct_recent_meal'));
  mcp.registerTool('get_meal_corrections', { description: TOOL_DEFS.get_meal_corrections.description, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.get_meal_corrections.shape }, engineTool('get_meal_corrections'));
  mcp.registerTool('delete_meal_item', { description: TOOL_DEFS.delete_meal_item.description, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.delete_meal_item.shape }, engineTool('delete_meal_item'));
  mcp.registerTool('add_food_to_library', { description: TOOL_DEFS.add_food_to_library.description, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, inputSchema: TOOL_DEFS.add_food_to_library.shape }, engineTool('add_food_to_library'));
  mcp.registerTool('save_recipe', { description: TOOL_DEFS.save_recipe.description, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }, inputSchema: TOOL_DEFS.save_recipe.shape }, engineTool('save_recipe'));
  mcp.registerTool('list_recipes', { description: TOOL_DEFS.list_recipes.description, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.list_recipes.shape }, engineTool('list_recipes'));
  mcp.registerTool('set_meal_plan', { description: TOOL_DEFS.set_meal_plan.description, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }, inputSchema: TOOL_DEFS.set_meal_plan.shape }, engineTool('set_meal_plan'));
  mcp.registerTool('remove_plan_entry', { description: TOOL_DEFS.remove_plan_entry.description, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.remove_plan_entry.shape }, engineTool('remove_plan_entry'));
  mcp.registerTool('get_meal_plan', { description: TOOL_DEFS.get_meal_plan.description, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.get_meal_plan.shape }, engineTool('get_meal_plan'));
  mcp.registerTool('get_shopping_list', { description: TOOL_DEFS.get_shopping_list.description, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.get_shopping_list.shape }, engineTool('get_shopping_list'));
  mcp.registerTool('log_plan_entry', { description: TOOL_DEFS.log_plan_entry.description, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.log_plan_entry.shape }, engineTool('log_plan_entry'));
  mcp.registerTool('add_checked_food', { description: TOOL_DEFS.add_checked_food.description, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.add_checked_food.shape }, engineTool('add_checked_food'));
  mcp.registerTool('add_label_food', { description: TOOL_DEFS.add_label_food.description, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.add_label_food.shape }, engineTool('add_label_food'));
  mcp.registerTool('manage_supplement_plan', { description: TOOL_DEFS.manage_supplement_plan.description, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.manage_supplement_plan.shape }, engineTool('manage_supplement_plan'));
  mcp.registerTool('update_supplement_stack', { description: TOOL_DEFS.update_supplement_stack.description, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, inputSchema: TOOL_DEFS.update_supplement_stack.shape }, engineTool('update_supplement_stack'));

  if (household) {
    const call=(fn)=>async(args)=>{try {return {content:[{type:'text',text:JSON.stringify(fn(args))}]};}
      catch(e){return {isError:true,content:[{type:'text',text:e.message}]};}};
    mcp.registerTool('get_household_context', {
      description:'Get a small unified snapshot of household health, training and meal context for ordinary Agent conversations. No separate household login.',
      annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
      inputSchema:{days:z.number().int().min(3).max(30).default(14)}
    },call(args=>household.context(args)));
    mcp.registerTool('member_nutrition_tool', {
      description:'Run an EXISTING Nutrition Tracker tool for the named family member. memberId is data attribution, not an account login. The underlying nutrition engine validates all tool arguments.',
      annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:false},
      inputSchema:{memberId:z.string(),tool:z.enum(Object.keys(TOOL_DEFS)),args:z.record(z.string(),z.unknown()).default({})}
    },call(args=>household.memberTool(args.memberId,args.tool,args.args)));
    mcp.registerTool('log_household_observation', {
      description:'Record a household member blood-pressure, temperature, glucose or symptom observation; no disease inference.',
      annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false},
      inputSchema:{memberId:z.string(),kind:z.enum(['blood_pressure','temperature_c','glucose_mg_dl','symptom_note']),
        observedAt:z.string().optional(),note:z.string().max(500).optional(),sourceEventId:z.string().optional(),
        systolic:z.number().optional(),diastolic:z.number().optional(),value:z.number().optional()}
    },call(args=>household.logObservation(args)));
    mcp.registerTool('get_household_observations', {
      description:'Read member health observations, including optional symptom notes, inside the trusted household.',
      annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
      inputSchema:{memberId:z.string(),days:z.number().int().min(1).max(90).default(14)}
    },call(args=>({ok:true,memberId:args.memberId,observations:household.observations(args.memberId,args.days)})));
    mcp.registerTool('acknowledge_household_note', {
      description:'Call only AFTER mentioning an optional wellness observation to the user; suppress repeats for two days, not a notification scheduler.',
      annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},
      inputSchema:{memberId:z.string(),signal:z.enum(['short_sleep','rhr_change'])}
    },call(args=>household.acknowledge(args.memberId,args.signal)));
    mcp.registerPrompt('household_agent_use',{
      title:'Use household health and nutrition context naturally',
      description:'Shared NAS household, no member account gates; reuse existing personal nutrition tools.'
    },async()=>({messages:[{role:'user',content:{type:'text',text:
      'This NAS is trusted by the household. For family dinner, fetch get_household_context, use existing member nutrition targets only for performance-mode people, and suggest shared dishes with per-person portions. For wellness questions, use recorded sleep, heart rate, activity, weight and observations. An optional noteworthy change can be mentioned briefly if relevant; call acknowledge_household_note only after actually mentioning it. Do not repeat recently mentioned hints. No unsolicited medical diagnosis, no need to turn ordinary concern into a clinical assessment. For personal food and health operations call member_nutrition_tool with the correct memberId. Do not infer missing measurements. Dashboard is a secondary family glance view.'}}]}));
  }

  mcp.registerTool('get_agent_workflow', {
    description:'Read the agent-first routing contract for text meals, photos, corrections and safe external food lookup.',
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
    inputSchema:{}
  },async()=>({content:[{type:'text',text:JSON.stringify({ok:true,version:AGENT_WORKFLOW_VERSION,instructions:AGENT_WORKFLOW})}]}));

  mcp.registerTool('search_usda_foods', {
    description:'Optional read-only USDA FoodData Central search, requires FDC_API_KEY. Results are candidates, NOT local food IDs.',
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true},
    inputSchema:{query:z.string().trim().min(1).max(120),limit:z.number().int().min(1).max(20).default(10)}
  },async({query,limit})=>{
    try {return {content:[{type:'text',text:JSON.stringify(await usda.search(query,limit))}]};}
    catch(e){return {isError:true,content:[{type:'text',text:String(e.message)}]};}
  });

  mcp.registerTool('get_usda_food_details', {
    description:'Fetch FDC source details for a selected identifier. Rejects incomplete or unsupported nutrient panels; does not modify the ledger.',
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true},
    inputSchema:{fdcId:z.number().int().positive()}
  },async({fdcId})=>{
    try {return {content:[{type:'text',text:JSON.stringify(await usda.details(fdcId))}]};}
    catch(e){return {isError:true,content:[{type:'text',text:String(e.message)}]};}
  });

  } // full legacy tool surface

  mcp.registerPrompt('nutrition_agent_workflow', {
    title:'Agent-first nutrition logging workflow',
    description:'Route text meals, photos, corrections and external food search into validated MCP operations.'
  },async()=>({description:fullSurface?AGENT_WORKFLOW_VERSION:surface==='compact'?'nutrition.compact_workflow.v1':'nutrition.everyday_workflow.v1',
    messages:[{role:'user',content:{type:'text',text:fullSurface?AGENT_WORKFLOW:surface==='compact'?COMPACT_AGENT_WORKFLOW:everydayWorkflow(shown)}}]}));

  // MCP prompt: external vision Agent sees the user's image; this server supplies
  // the compilation protocol and validates the resulting JSON via stage_photo_estimate.
  mcp.registerPrompt('estimate_meal_photo', {
    title:'Compile a meal photo into a nutrition estimate',
    description:'Structured item identification + edible mass ranges with visible evidence, uncertainty, and explicit unknowns (no automatic ledger writes).'
  }, async () => ({description:'Apply this prompt to the image provided by the user; return JSON for stage_photo_estimate.',
    messages:[{role:'user',content:{type:'text',text:PHOTO_ESTIMATION_PROMPT}}]}));

  if(client.scope==='full')mcp.registerResource(
    "snapshot",
    "telemetry://snapshot",
    { description: "今日档位、宏量配额与已摄入、生物遥测、7 日预测、补剂、TDEE 校准诊断的全量快照", mimeType: "application/json" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(engine.buildSnapshot(), null, 1) }] })
  );

  return mcp;
}

// Optional remote MCP, isolated from the Dashboard HTTP listener.
const remoteMcpServer = startRemoteMcp({makeServer:createMcpServer,log});

// Graceful shutdown so Docker SIGTERM checkpoints SQLite WAL cleanly instead of hanging until SIGKILL.
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`收到 ${signal}，正在关闭并落盘 SQLite WAL...`);
  const closeQuietly = (label, fn) => { try { fn(); } catch (err) { log(`${label} 关闭失败:`, String(err)); } };
  for (const c of sseClients) closeQuietly("SSE 客户端", () => c.end());
  sseClients.clear();
  let closed = false;
  const closeStores = () => {
    if (closed) return;
    closed = true;
    if (household) closeQuietly("household", () => household.close());
    closeQuietly("engine", () => engine.close());
  };
  const forceExit = setTimeout(() => { closeStores(); process.exit(0); }, 4000);
  forceExit.unref?.();
  const closeServer = (label, srv) => new Promise((resolve) => {
    if (!srv) return resolve();
    try { srv.close(() => resolve()); } catch (err) { log(`${label} 关闭失败:`, String(err)); resolve(); }
  });
  Promise.all([closeServer("HTTP", httpServer), closeServer("Remote MCP", remoteMcpServer)])
    .finally(() => { clearTimeout(forceExit); closeStores(); process.exit(0); });
}
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));

if (USE_STDIO) {
  const mcp=createMcpServer();
  await mcp.connect(new StdioServerTransport());
  // MCP 客户端退出后不要留下占着端口的孤儿进程
  process.stdin.on("close", () => process.exit(0));
  log("stdio MCP 已连接");
}
