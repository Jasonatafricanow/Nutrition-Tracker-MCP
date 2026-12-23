// Nutrition Tracker MCP 状态引擎：SQLite 账本 + 碳水循环 + 生物遥测 + 动态 TDEE 校准。
// 不依赖 HTTP / MCP，server.js 负责把这里的工具暴露出去。
import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";

import {
  CARB_PRESETS, DAY_NAMES, NEUTRAL_SCHEDULE, TRAINING_SPLIT_TEMPLATES, SUPPLEMENT_CATALOG_SUGGESTIONS,
  GLYCOGEN_BASE_G, GLYCOGEN_MIN_G, GLYCOGEN_MAX_G, KCAL_PER_KG, MIN_INTAKE_KCAL,
  kcalOf, macroPlan, waterShiftKg, suggestCarbCyclingPlan
} from "./protocols.js";
import { MEAL_SLOTS, TOOL_DEFS, ToolError, FOOD_ADD_DAILY_LIMIT } from "./engine-tools-schema.js";
import { DEFAULT_FOODS, DEMO_SUPPLEMENTS, initEngineSchema } from "./engine-schema.js";
import { createFoodDomain } from "./engine-foods.js";
import { createPhotoDomain } from "./engine-photo.js";
import { createMealDomain } from "./engine-meals.js";
import { createRecipePlanDomain } from "./engine-recipes.js";
import { createSupplementDomain, parseSupplementAliases } from "./engine-supplements.js";

export {
  CARB_PRESETS, MIN_INTAKE_KCAL, TRAINING_SPLIT_TEMPLATES, SUPPLEMENT_CATALOG_SUGGESTIONS,
  macroPlan, waterShiftKg, suggestCarbCyclingPlan,
  MEAL_SLOTS, TOOL_DEFS, ToolError, FOOD_ADD_DAILY_LIMIT
};

// ==================== 1. 生理常量与纯函数 ====================
const presetOf = (lv) => CARB_PRESETS[lv] ?? CARB_PRESETS.standard;
const EWMA_ALPHA = 0.25;
const CAL_DAMPING = 0.35, CAL_MAX_STEP = 120, CAL_BOUND = 0.18;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round1 = (v) => Math.round(v * 10) / 10;
const round2 = (v) => Math.round(v * 100) / 100;
const macroOf = (p, c, f) => ({ kcal: kcalOf(p, c, f), p: round1(p), c: round1(c), f: round1(f) });

export function mifflinBmr({ gender, age, height_cm, weightKg }) {
  const base = 10 * weightKg + 6.25 * height_cm - 5 * age;
  return Math.round(gender === "female" ? base - 161 : base + 5);
}

export function readinessScore({ hrv, rhr, sleep, hrvBaseline, rhrBaseline }) {
  const hrvScore = clamp((hrv / hrvBaseline) * 80, 0, 100);
  const rhrDelta = rhr - rhrBaseline;
  const rhrScore = clamp(100 - rhrDelta * 8, 0, 100);
  const sleepScore = clamp((sleep / 8.0) * 100, 0, 100);
  const score = Math.round(0.45 * hrvScore + 0.30 * rhrScore + 0.25 * sleepScore);
  let status = "OPTIMAL";
  if (score < 55 || rhrDelta >= 7) status = "RECOVERY_FLAG";
  else if (score < 75) status = "CAUTION";
  return { score, status, rhrDelta };
}

// 用本地时区算日期，避免 toISOString() 在 UTC+8 早上 8 点前落到前一天
export function localDateStr(d = new Date(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  // Explicit user time zone; independent of the Node process TZ and host locale.
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(d);
  const part = (t) => parts.find((x) => x.type === t).value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function offsetDateStr(base, offsetDays) {
  const d = new Date(base + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

function dayDiff(a, b) {
  return Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86400000);
}

export function weekdayIndex(dateStr) {
  return (new Date(dateStr + "T12:00:00Z").getUTCDay() + 6) % 7;
}

// ==================== 2. 引擎 ====================
export function createEngine(dbPath, { demo = false, now = () => new Date(), timeZone = process.env.NUTRITION_TIME_ZONE || Intl.DateTimeFormat().resolvedOptions().timeZone } = {}) {
  // Fail fast on an invalid IANA time zone.
  new Intl.DateTimeFormat("en-US", { timeZone });
  const db = new DatabaseSync(dbPath);
  const q = (sql) => db.prepare(sql);
  initEngineSchema(db, q);

  const tx = (fn) => {
    db.exec("BEGIN IMMEDIATE");
    try { const r = fn(); db.exec("COMMIT"); return r; }
    catch (e) { db.exec("ROLLBACK"); throw e; }
  };
  const today = () => localDateStr(now(), timeZone);
  const nowIso = () => now().toISOString();

  // ---------- 初始化默认数据 ----------
  function seedDefaults() {
    if (q("SELECT COUNT(*) AS n FROM user_profile").get().n > 0) return;
    tx(() => {
      const prof = { gender: "male", age: 30, height_cm: 175, weightKg: 75, activity: 1.55 };
      const formula = Math.round(mifflinBmr(prof) * prof.activity);
      q(`INSERT INTO user_profile (id, gender, age, height_cm, activity_factor, weight_kg, ewma_weight_kg,
           formula_tdee, adaptive_tdee, hrv_baseline, rhr_baseline, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, NULL, ?, ?, 68, 54, ?)`)
        .run(prof.gender, prof.age, prof.height_cm, prof.activity, prof.weightKg, formula, formula, nowIso());
      const insS = q("INSERT INTO weekly_schedule (day_index, plan, focus) VALUES (?, ?, ?)");
      NEUTRAL_SCHEDULE.forEach(([plan, focus], i) => insS.run(i, plan, focus));
      const insF = q("INSERT INTO foods (id, name, p, c, f, created_at) VALUES (?, ?, ?, ?, ?, ?)");
      DEFAULT_FOODS.forEach((f) => insF.run(...f, nowIso()));
      journal("SYSTEM_INIT", "init", {}, "数据库初始化：默认基础档案与食材库已写入（碳水循环/训练排期与补给计划默认关闭/为空，按真实情况配置）");
    });
  }

  // 演示数据：过去 6 天账本 + 今天的晨起打卡，呈现轻微代谢适应（显式开启碳水循环与示例补给）
  function seedDemo() {
    if (q("SELECT COUNT(*) AS n FROM daily_ledger").get().n > 0) return;
    const t = today();
    const p = getProfile();
    const demoCarbs = { high: 300, medium: 195, low: 75 };
    const rows = [
      [-6, "medium", "胸肩推类", 2150, 360, 75.00, 75.00, 75.00, 70, 53, 7.6],
      [-5, "low", "主动恢复", 1750, 250, 74.45, 74.89, 74.99, 66, 54, 7.2],
      [-4, "high", "下肢深蹲", 2680, 370, 74.98, 74.94, 74.98, 72, 52, 8.1],
      [-3, "low", "Zone 2有氧", 1720, 260, 74.48, 74.88, 74.96, 64, 55, 7.0],
      [-2, "high", "背部硬拉", 2650, 380, 74.96, 74.88, 74.94, 69, 53, 7.8],
      [-1, "low", "核心拉伸", 1700, 270, 74.46, 74.82, 74.92, 67, 54, 7.5]
    ];
    tx(() => {
      q("UPDATE user_profile SET carb_cycling_enabled = 1 WHERE id = 1").run();
      const updS = q("UPDATE weekly_schedule SET plan = ?, focus = ? WHERE day_index = ?");
      TRAINING_SPLIT_TEMPLATES.hypertrophy_4day.schedule.forEach(([plan, focus], i) => updS.run(plan, focus, i));
      const insSup = q("INSERT OR IGNORE INTO supplements (id, name, dose, timing, active_on_rest, sort, aliases_json, active) VALUES (?, ?, ?, ?, ?, ?, ?, 1)");
      DEMO_SUPPLEMENTS.forEach(([id, name, dose, timing, activeOnRest, aliases], i) => insSup.run(id, name, dose, timing, activeOnRest, i, JSON.stringify(aliases)));
      const ins = q(`INSERT INTO daily_ledger (date, carb_level, is_training_day, workout_focus, intake_kcal,
          p_g, c_g, f_g, target_tdee, est_glycogen_g, scale_weight_kg, dewatered_weight_kg, ewma_weight_kg,
          hrv_ms, rhr_bpm, sleep_hours, readiness_score, cns_status)
        VALUES (?, ?, ?, ?, ?, 160, ?, 55, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const [off, plan, focus, intake, gly, scale, dew, ewma, hrv, rhr, sleep] of rows) {
        const r = readinessScore({ hrv, rhr, sleep, hrvBaseline: p.hrv_baseline, rhrBaseline: p.rhr_baseline });
        ins.run(offsetDateStr(t, off), plan, plan === "low" ? 0 : 1, focus, intake,
          demoCarbs[plan] ?? 75,
          Math.round(p.adaptive_tdee * presetOf(plan).tdeeFactor), gly, scale, dew, ewma,
          hrv, rhr, sleep, r.score, r.status);
      }
      q("UPDATE daily_ledger SET intake_complete = 1 WHERE date < ? AND intake_kcal > 0").run(t);
      q("UPDATE user_profile SET ewma_weight_kg = 74.92, weight_kg = 74.46 WHERE id = 1").run();
    });
    ensureToday();
    execute("log_morning_checkin", { scaleWeightKg: 74.92, hrvMs: 72, hrvMetric: "RMSSD", rhrBpm: 53, sleepHours: 7.8, deepSleepPct: 22 }, "DEMO_SEED");
    execute("log_meal_items", { mealSlot: "早餐", items: [{ foodId: "f4", weightGrams: 100 }, { foodId: "f6", weightGrams: 60 }] }, "DEMO_SEED");
  }

  // ---------- 核心账本读写 ----------
  const getProfile = () => q("SELECT * FROM user_profile WHERE id = 1").get();
  const getSchedule = () => q("SELECT * FROM weekly_schedule ORDER BY day_index").all();
  const getRow = (date) => q("SELECT * FROM daily_ledger WHERE date = ?").get(date);
  const getPrevRow = (date) => q("SELECT * FROM daily_ledger WHERE date < ? ORDER BY date DESC LIMIT 1").get(date);
  const bodyWeight = (p) => p.ewma_weight_kg ?? p.weight_kg;
  const currentPlan = () => {
    const p = getProfile();
    const week = p.carb_cycling_enabled ? getSchedule().map((s) => s.plan) : Array(7).fill("standard");
    return macroPlan(
      { adaptiveTdee: p.adaptive_tdee, goalKcal: p.goal_kcal, ratioP: p.ratio_p, ratioC: p.ratio_c, ratioF: p.ratio_f },
      week
    );
  };

  function glycogenAfter(date, level) {
    const prev = getPrevRow(date);
    return clamp((prev ? prev.est_glycogen_g : GLYCOGEN_BASE_G) + presetOf(level).glycogenDeltaG, GLYCOGEN_MIN_G, GLYCOGEN_MAX_G);
  }

  // 每天第一次被访问时生成当天账本行：未开碳水循环时保持日常均衡基准，不套用硬编码训练分化
  function ensureToday() {
    const t = today();
    if (getRow(t)) return t;
    const p = getProfile();
    if (!p.carb_cycling_enabled) {
      q(`INSERT OR IGNORE INTO daily_ledger (date, carb_level, is_training_day, workout_focus, agent_advice, target_tdee, est_glycogen_g)
         VALUES (?, 'standard', 0, '', '', ?, ?)`)
        .run(t, p.adaptive_tdee, GLYCOGEN_BASE_G);
      return t;
    }
    const s = getSchedule()[weekdayIndex(t)];
    const preset = presetOf(s.plan);
    q(`INSERT OR IGNORE INTO daily_ledger (date, carb_level, is_training_day, workout_focus, agent_advice, target_tdee, est_glycogen_g)
       VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(t, s.plan, preset.isTrainingDay ? 1 : 0, s.focus, preset.advice,
        Math.round(p.adaptive_tdee * preset.tdeeFactor), glycogenAfter(t, s.plan));
    return t;
  }

  function applyDayLevel(date, level, { isTrainingDay, focus, advice } = {}) {
    const preset = presetOf(level);
    q(`UPDATE daily_ledger SET carb_level = ?, is_training_day = ?, workout_focus = ?, agent_advice = ?,
         target_tdee = ?, est_glycogen_g = ? WHERE date = ?`)
      .run(level, (isTrainingDay ?? preset.isTrainingDay) ? 1 : 0, focus !== undefined ? focus : preset.defaultFocus,
        advice !== undefined ? advice : preset.advice, Math.round(getProfile().adaptive_tdee * preset.tdeeFactor),
        glycogenAfter(date, level), date);
  }

  function recomputeWeightTrend() {
    let smoothed = null;
    let latest = null;
    const rows = q("SELECT date, scale_weight_kg FROM daily_ledger WHERE scale_weight_kg IS NOT NULL AND date <= ? ORDER BY date").all(today());
    for (const r of rows) {
      smoothed = smoothed == null ? r.scale_weight_kg : EWMA_ALPHA * r.scale_weight_kg + (1 - EWMA_ALPHA) * smoothed;
      q("UPDATE daily_ledger SET dewatered_weight_kg = ?, ewma_weight_kg = ? WHERE date = ?")
        .run(r.scale_weight_kg, round2(smoothed), r.date);
      latest = r;
    }
    if (latest) {
      q("UPDATE user_profile SET weight_kg = ?, ewma_weight_kg = ?, updated_at = ? WHERE id = 1")
        .run(latest.scale_weight_kg, round2(smoothed), nowIso());
    }
  }

  function ensureLedger(date) {
    if (date > today()) throw new ToolError("不能写入未来业务日期");
    if (getRow(date)) return;
    const p = getProfile();
    if (!p.carb_cycling_enabled) {
      q(`INSERT OR IGNORE INTO daily_ledger (date, carb_level, is_training_day, workout_focus, agent_advice, target_tdee, est_glycogen_g)
        VALUES (?, 'standard', 0, '', '', ?, ?)`)
        .run(date, p.adaptive_tdee, GLYCOGEN_BASE_G);
      return;
    }
    const s = getSchedule()[weekdayIndex(date)];
    const preset = presetOf(s.plan);
    q(`INSERT OR IGNORE INTO daily_ledger (date, carb_level, is_training_day, workout_focus, agent_advice, target_tdee, est_glycogen_g)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(date, s.plan, preset.isTrainingDay ? 1 : 0, s.focus, preset.advice,
        Math.round(p.adaptive_tdee * preset.tdeeFactor), GLYCOGEN_BASE_G);
  }

  function recalcIntake(date) {
    const s = q(`SELECT COALESCE(SUM(p),0) AS p, COALESCE(SUM(c),0) AS c, COALESCE(SUM(f),0) AS f,
      COALESCE(SUM(COALESCE(kcal, p*4 + c*4 + f*9)),0) AS k FROM meal_logs WHERE date = ?`).get(date);
    q("UPDATE daily_ledger SET intake_kcal = ?, p_g = ?, c_g = ?, f_g = ?, intake_complete = 0 WHERE date = ?")
      .run(Math.round(s.k), round1(s.p), round1(s.c), round1(s.f), date);
  }

  // What `amount` g (or mL) of a library food holds. kcal is the label energy when the food has one, else null
  // (the ledger then counts 4/4/9).
  function portionOf(food, amount) {
    const k = amount / 100;
    const out = { p: round1(food.p * k), c: round1(food.c * k), f: round1(food.f * k) };
    return food.kcal == null ? out : { ...out, kcal: round1(food.kcal * k) };
  }

  function withReceipt(toolName, requestId, payload, fn) {
    const payloadHash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    return tx(() => {
      if (requestId) {
        const receipt = q("SELECT * FROM agent_request_receipts WHERE tool_name=? AND request_id=?").get(toolName, requestId);
        if (receipt) {
          if (receipt.payload_hash !== payloadHash) throw new ToolError("requestId 已用于不同请求；请生成新的 requestId");
          return { ...JSON.parse(receipt.result_json), duplicate: true };
        }
      }
      const result = fn();
      if (requestId) {
        q("INSERT INTO agent_request_receipts (tool_name,request_id,payload_hash,result_json,created_at) VALUES (?,?,?,?,?)")
          .run(toolName, requestId, payloadHash, JSON.stringify(result), nowIso());
      }
      return result;
    });
  }

  // Agent writes can be retried by MCP hosts. Receipts and meal rows are committed
  // atomically so transport retries cannot silently double daily calorie intake.
  function commitMeal({ toolName, requestId, payload, date, slot, rows, beforeCommit, afterInsert }) {
    if (date > today()) throw new ToolError("不能记录未来日期的膳食");
    const payloadHash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    return tx(() => {
      if (requestId) {
        const receipt = q("SELECT * FROM agent_request_receipts WHERE tool_name = ? AND request_id = ?").get(toolName, requestId);
        if (receipt) {
          if (receipt.payload_hash !== payloadHash) throw new ToolError("requestId 已用于不同请求；请生成新的 requestId");
          return { ...JSON.parse(receipt.result_json), duplicate: true };
        }
      }
      beforeCommit?.();
      ensureLedger(date);
      const ins = q("INSERT INTO meal_logs (id, date, slot, name, weight_g, p, c, f, created_at, source_kind, source_ref, portion_source, kcal) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      const ids = [];
      for (const r of rows) {
        if (r.p + r.c + r.f > r.w * 1.001) throw new ToolError("营养素总质量不能超过食物份量");
        const id = "m_" + randomUUID();
        ins.run(id, date, slot, r.name, r.w, r.p, r.c, r.f, nowIso(), r.sourceKind ?? null, r.sourceRef ?? null, r.portionSource ?? null, r.kcal ?? null);
        ids.push(id);
      }
      afterInsert?.(ids);
      recalcIntake(date); // History edits must also invalidate intake_complete.
      const ledger = getRow(date);
      const result = { ok: true, date, mealSlot: slot, mealIds: ids, items: rows, todayIntakeKcal: ledger.intake_kcal, dayIntakeKcal: ledger.intake_kcal, intakeComplete: false };
      if (requestId) {
        q("INSERT INTO agent_request_receipts (tool_name,request_id,payload_hash,result_json,created_at) VALUES (?,?,?,?,?)")
          .run(toolName, requestId, payloadHash, JSON.stringify(result), nowIso());
      }
      return result;
    });
  }

  function journal(source, toolName, payload, summary) {
    q("INSERT INTO mcp_event_journal (created_at, source, tool_name, payload_json, summary) VALUES (?, ?, ?, ?, ?)")
      .run(nowIso(), source, toolName, JSON.stringify(payload), summary);
  }

  // ---------- 观察与 TDEE 校准 ----------
  // Calendar based, never count a weigh-in as a calendar day. 7,700 kcal/kg is
  // an approximate sensitivity model, NOT proof of metabolic adaptation.
  function computeCalibration(windowDays = 14) {
    const profile = getProfile();
    const lastWeight = q("SELECT * FROM daily_ledger WHERE scale_weight_kg IS NOT NULL AND date <= ? ORDER BY date DESC LIMIT 1").get(today());
    if (!lastWeight) return { ok: false, reason: "没有实测体重记录" };
    const lowerBound = offsetDateStr(lastWeight.date, -windowDays);
    const weights = q(`SELECT * FROM daily_ledger WHERE date >= ? AND date <= ?
      AND scale_weight_kg IS NOT NULL ORDER BY date`).all(lowerBound, lastWeight.date);
    if (weights.length < 3) return { ok: false, reason: `窗口内仅 ${weights.length} 次称重，至少需要 3 次` };
    const first = weights[0], last = weights[weights.length - 1];
    const nDays = dayDiff(first.date, last.date);
    if (nDays < 7) return { ok: false, reason: `实际跨度 ${nDays} 天，至少需要 7 天数据以减少短期噪声` };
    const ledger = q("SELECT * FROM daily_ledger WHERE date >= ? AND date < ? ORDER BY date").all(first.date, last.date);
    const byDate = new Map(ledger.map((r) => [r.date, r]));
    const data = [];
    for (let k = 0; k < nDays; k++) {
      const date = offsetDateStr(first.date, k);
      const row = byDate.get(date);
      data.push({ date, row, complete: !!row?.intake_complete && Number.isFinite(row.intake_kcal) });
    }
    const unlogged = data.filter((x) => !x.complete).length;
    const coverage = (nDays - unlogged) / nDays;
    if (coverage < 0.9) {
      return {
        ok: false, reason: `窗口内 ${unlogged}/${nDays} 天未确认完整饮食记录，当前覆盖率 ${(coverage * 100).toFixed(0)}%；至少需 90%`,
        windowDays: nDays, unloggedDays: unlogged, coverage
      };
    }
    // Never treat missing records as zero-intake or scale partial balances up silently.
    if (unlogged > 0) return { ok: false, reason: `尚有 ${unlogged} 天未确认的摄入数据，继续补录后再计算`, windowDays: nDays, unloggedDays: unlogged, coverage };
    const balance = data.reduce((sum, x) => sum + x.row.intake_kcal - x.row.target_tdee, 0);
    const expectedDeltaKg = round2(balance / KCAL_PER_KG);
    // Linear weight trend uses all independent scale observations, including irregular dates.
    // Do not anchor the change estimate to one noisy first/last weight or presumed glycogen pool.
    const coords = weights.map((w) => ({ x: dayDiff(first.date, w.date), y: Number(w.scale_weight_kg) }));
    const mx = coords.reduce((sum, v) => sum + v.x, 0) / coords.length;
    const my = coords.reduce((sum, v) => sum + v.y, 0) / coords.length;
    const denom = coords.reduce((sum, v) => sum + (v.x - mx) ** 2, 0);
    const slope = coords.reduce((sum, v) => sum + (v.x - mx) * (v.y - my), 0) / denom;
    const actualEwmaDeltaKg = round2(slope * nDays); // legacy API name; now a regression trend delta
    const rss = coords.reduce((sum, v) => sum + (v.y - (my + slope * (v.x - mx))) ** 2, 0);
    const slopeSe = coords.length > 2 ? Math.sqrt(rss / (coords.length - 2) / denom) : Infinity;
    const weightNoiseThresholdKg = Math.max(0.20, 1.96 * slopeSe * nDays);
    const actualScaleDeltaKg = round2(last.scale_weight_kg - first.scale_weight_kg);
    const discrepancy = actualEwmaDeltaKg - expectedDeltaKg;
    const rawDriftKcal = Math.round(-(discrepancy * KCAL_PER_KG) / nDays);
    const minSafe = Math.round(profile.formula_tdee * (1 - CAL_BOUND));
    const maxSafe = Math.round(profile.formula_tdee * (1 + CAL_BOUND));
    // Small shifts may be measurement noise; no automatic 'metabolic damage' diagnosis.
    const step = Math.abs(discrepancy) > weightNoiseThresholdKg
      ? clamp(Math.round(rawDriftKcal * CAL_DAMPING), -CAL_MAX_STEP, CAL_MAX_STEP) : 0;
    const newTdee = clamp(profile.adaptive_tdee + step, minSafe, maxSafe);
    const appliedDeltaKcal = newTdee - profile.adaptive_tdee;
    const evidence = data.map((x) => [x.date, x.row.intake_kcal, x.row.target_tdee]);
    const evidenceHash = createHash("sha256").update(JSON.stringify({
      first: first.date, last: last.date,
      weights: weights.map((r) => [r.date, r.scale_weight_kg]), evidence
    })).digest("hex");
    const prior = q("SELECT id FROM tdee_calibrations WHERE evidence_hash = ? AND applied_delta_kcal != 0 LIMIT 1").get(evidenceHash);
    const previous = q("SELECT last_observation_date FROM tdee_calibrations WHERE applied_delta_kcal != 0 ORDER BY id DESC LIMIT 1").get();
    const reusedEvidence = !!prior;
    const noNewObservation = previous?.last_observation_date && last.date <= previous.last_observation_date;
    const diagnosticNote = `估计值（非代谢诊断）：${nDays} 日摄入覆盖 100%，能量收支对应 ${expectedDeltaKg} kg，实测体重回归趋势变化 ${actualEwmaDeltaKg} kg；差异 ${round2(discrepancy)} kg。可能来自体液、摄入误差、活动或模型简化。`;
    return {
      ok: true, windowDays: nDays, weightSamples: weights.length, unloggedDays: 0, coverage: 1,
      expectedDeltaKg, actualEwmaDeltaKg, actualTrendDeltaKg: actualEwmaDeltaKg, actualScaleDeltaKg, rawDriftKcal,
      weightNoiseThresholdKg: round2(weightNoiseThresholdKg),
      appliedDeltaKcal: (reusedEvidence || noNewObservation) ? 0 : appliedDeltaKcal,
      oldTdee: profile.adaptive_tdee,
      newTdee: (reusedEvidence || noNewObservation) ? profile.adaptive_tdee : newTdee,
      reusedEvidence: !!(reusedEvidence || noNewObservation), evidenceHash,
      lastObservationDate: last.date, safeRange: [minSafe, maxSafe], diagnosticNote
    };
  }

  // ---------- 领域模块装配 ----------
  const foodDomain = createFoodDomain({ q, tx, withReceipt, today, nowIso, journal, round1 });
  const photoDomain = createPhotoDomain({ q, tx, today, nowIso, ensureLedger, recalcIntake, portionOf });
  const mealDomain = createMealDomain({ q, tx, today, nowIso, timeZone, getRow, commitMeal, recalcIntake, portionOf, round1, offsetDateStr });
  const recipePlanDomain = createRecipePlanDomain({
    q, withReceipt, today, nowIso, getProfile, getSchedule, getRow,
    commitMeal, portionOf, round1, macroOf, offsetDateStr, dayDiff, weekdayIndex
  });
  const supplementDomain = createSupplementDomain({ q, tx, today, timeZone, journal, localDateStr });

  // ---------- 核心状态工具实现 ----------
  const tools = {
    ...photoDomain.tools,
    ...mealDomain.tools,
    ...foodDomain.tools,
    ...recipePlanDomain.tools,
    ...supplementDomain.tools,

    get_agent_context() {
      const s = buildSnapshot();
      const templates = q("SELECT id,name,source_slot FROM meal_templates ORDER BY created_at DESC,id LIMIT 10").all();
      return {
        result: {
          ok: true, date: s.date, timeZone: s.timeZone,
          carbCyclingEnabled: s.carbCyclingEnabled, planMode: s.planMode,
          carbLevel: s.today.carb_level, workoutFocus: s.today.workout_focus,
          target: { ...s.targets },
          consumed: { kcal: s.today.intake_kcal, p: s.today.p_g, c: s.today.c_g, f: s.today.f_g },
          remaining: { kcal: s.targets.kcal - s.today.intake_kcal, p: round1(s.targets.p - s.today.p_g), c: round1(s.targets.c - s.today.c_g), f: round1(s.targets.f - s.today.f_g) },
          intakeComplete: !!s.today.intake_complete,
          recentMeals: s.meals.slice(-12).map((m) => ({ id: m.id, revision: m.revision, slot: m.slot, name: m.name, weight_g: m.weight_g, p: m.p, c: m.c, f: m.f })),
          templates, pendingPhotoDrafts: q("SELECT id,date,slot,status FROM photo_meal_drafts WHERE status='open' ORDER BY created_at DESC LIMIT 5").all(),
          nutritionWarnings: s.nutritionWarnings,
          agentGuidance: "确认食物、份量及日期后记账；不要将未知摄入记为零；修改餐食将取消全天已完整标记。"
        },
        summary: null
      };
    },

    get_snapshot() {
      return { result: buildSnapshot(), summary: null };
    },

    set_profile(a) {
      const p = getProfile();
      // 有了晨起秤重后体重以 EWMA 为准，手填体重只在冷启动时生效
      const weightKg = p.ewma_weight_kg == null && a.weightKg != null ? a.weightKg : p.weight_kg;
      const next = {
        gender: a.gender ?? p.gender,
        age: a.age ?? p.age,
        height_cm: a.heightCm ?? p.height_cm,
        activity: a.activityFactor ?? p.activity_factor,
        weightKg: p.ewma_weight_kg ?? weightKg
      };
      const formula = Math.round(mifflinBmr(next) * next.activity);
      const offset = p.adaptive_tdee - p.formula_tdee; // 保留历次校准累计的偏移
      const goal = a.goalKcal ?? p.goal_kcal;
      const ratio = { p: a.ratioP ?? p.ratio_p, c: a.ratioC ?? p.ratio_c, f: a.ratioF ?? p.ratio_f };
      if (ratio.p + ratio.c + ratio.f !== 100) {
        throw new ToolError(`P/C/F 供能比之和必须为 100，当前 ${ratio.p}+${ratio.c}+${ratio.f}=${ratio.p + ratio.c + ratio.f}`);
      }
      const cycling = a.carbCyclingEnabled === undefined ? p.carb_cycling_enabled : (a.carbCyclingEnabled ? 1 : 0);
      tx(() => {
        q(`UPDATE user_profile SET gender = ?, age = ?, height_cm = ?, activity_factor = ?, weight_kg = ?,
             formula_tdee = ?, adaptive_tdee = ?, hrv_baseline = ?, rhr_baseline = ?,
             goal_kcal = ?, ratio_p = ?, ratio_c = ?, ratio_f = ?, carb_cycling_enabled = ?, updated_at = ? WHERE id = 1`)
          .run(next.gender, next.age, next.height_cm, next.activity, weightKg, formula, formula + offset,
            a.hrvBaseline ?? p.hrv_baseline, a.rhrBaseline ?? p.rhr_baseline,
            goal, ratio.p, ratio.c, ratio.f, cycling, nowIso());
        const row = getRow(today());
        if (a.carbCyclingEnabled === false) {
          const updS = q("UPDATE weekly_schedule SET plan = ?, focus = ? WHERE day_index = ?");
          NEUTRAL_SCHEDULE.forEach(([plan, focus], i) => updS.run(plan, focus, i));
          applyDayLevel(row.date, "standard", { isTrainingDay: false, focus: "", advice: "" });
        } else {
          const lv = cycling ? row.carb_level : "standard";
          q("UPDATE daily_ledger SET target_tdee = ? WHERE date = ?")
            .run(Math.round((formula + offset) * presetOf(lv).tdeeFactor), row.date);
        }
      });
      const plan = currentPlan();
      return {
        result: { ok: true, formulaTdee: formula, adaptiveTdee: formula + offset, carbCyclingEnabled: !!cycling, weeklyBase: plan.base },
        summary: `档案更新：公式 TDEE ${p.formula_tdee} → ${formula}，校准 TDEE ${formula + offset}；目标 ${goal >= 0 ? "+" : ""}${goal} → 周均 ${plan.base.kcal} kcal (P${ratio.p}/C${ratio.c}/F${ratio.f})`
      };
    },

    log_morning_checkin(a, source = "MCP_AGENT") {
      // Sleep is evidence that statebar gates first (it checks the user's own words). With
      // NUTRITION_SLEEP_WEBHOOK_ONLY=1 only the health webhook (statebar sync, devices) may set it.
      if (process.env.NUTRITION_SLEEP_WEBHOOK_ONLY === "1" && (a.sleepHours != null || a.deepSleepPct != null)
          && !String(source).startsWith("HEALTH_WEBHOOK")) {
        throw new ToolError("睡眠只接受 statebar 鉴权后的同步，不能由对话直接写入。用户说的睡眠请写进状态块（sleep_episode），由 statebar 核对后同步过来。");
      }
      if (a.hrvMs != null && !a.hrvMetric) throw new ToolError("提供 hrvMs 时必须声明 hrvMetric: SDNN 或 RMSSD");
      if (a.measuredAt && Date.parse(a.measuredAt) > now().getTime() + 5 * 60_000) throw new ToolError("测量时间不能位于未来");
      const t = a.measuredAt ? localDateStr(new Date(a.measuredAt), timeZone) : today();
      const parts = [];
      const out = { ledgerDate: t };
      // A repeated device event must mean the same measurement, not merely reuse the ID.
      // Older rows have no hash; preserve compatibility but explicitly flag unverified retries.
      const payloadHash = a.sourceEventId
        ? createHash("sha256").update(JSON.stringify(a)).digest("hex") : null;
      tx(() => {
        if (a.sourceEventId) {
          const r = q("INSERT OR IGNORE INTO health_ingest_events (source, source_event_id, measured_at, received_at, ledger_date, payload_hash) VALUES (?, ?, ?, ?, ?, ?)")
            .run(source, a.sourceEventId, a.measuredAt ?? null, nowIso(), t, payloadHash);
          if (!r.changes) {
            const previous = q("SELECT payload_hash, measured_at, ledger_date FROM health_ingest_events WHERE source=? AND source_event_id=?")
              .get(source, a.sourceEventId);
            if (!previous || (previous.payload_hash && previous.payload_hash !== payloadHash)
              || previous.measured_at !== (a.measuredAt ?? null) || previous.ledger_date !== t) {
              throw new ToolError("sourceEventId 已用于不同的健康数据，请使用新的事件 ID");
            }
            out.duplicate = true;
            if (!previous.payload_hash) out.legacyUnverified = true;
            return;
          }
        }
        ensureLedger(t);
        if (a.scaleWeightKg != null) {
          q("UPDATE daily_ledger SET scale_weight_kg = ?, weight_measured_at = ? WHERE date = ?")
            .run(a.scaleWeightKg, a.measuredAt ?? nowIso(), t);
          recomputeWeightTrend();
          const r = getRow(t);
          Object.assign(out, {
            scaleWeightKg: a.scaleWeightKg, dewateredWeightKg: a.scaleWeightKg,
            waterShiftKg: 0, ewmaWeightKg: r.ewma_weight_kg
          });
          parts.push(`实测体重 ${a.scaleWeightKg}kg；原始体重 EWMA ${r.ewma_weight_kg}kg（未进行假设糖原扣水）`);
        }
        const set = (col, v) => { if (v != null) q(`UPDATE daily_ledger SET ${col} = ? WHERE date = ?`).run(v, t); };
        set("hrv_ms", a.hrvMs); set("hrv_metric", a.hrvMetric);
        set("rhr_bpm", a.rhrBpm); set("sleep_hours", a.sleepHours);
        set("deep_sleep_pct", a.deepSleepPct); set("steps", a.steps); set("active_kcal", a.activeKcal);
        if (a.hrvMs != null || a.rhrBpm != null || a.sleepHours != null) {
          const r = getRow(t), p = getProfile();
          if (r.hrv_ms != null && r.rhr_bpm != null && r.sleep_hours != null && r.hrv_metric === "RMSSD") {
            // This is an unvalidated flag, NOT evidence to rewrite nutrition or prescribe supplements.
            const x = readinessScore({ hrv: r.hrv_ms, rhr: r.rhr_bpm, sleep: r.sleep_hours, hrvBaseline: p.hrv_baseline, rhrBaseline: p.rhr_baseline });
            q("UPDATE daily_ledger SET readiness_score = ?, cns_status = ? WHERE date = ?").run(x.score, x.status, t);
            out.readinessScore = x.score; out.cnsStatus = x.status;
            parts.push(`恢复参考指数 ${x.score}/100 (${x.status})；需人工评估，未自动变更饮食或训练`);
          } else if (r.hrv_ms != null && r.hrv_metric === "SDNN") {
            q("UPDATE daily_ledger SET readiness_score = NULL, cns_status = NULL WHERE date = ?").run(t);
            parts.push("SDNN 与当前 RMSSD 基线不可直接比较，恢复指数未计算");
          }
        }
      });
      if (out.duplicate) return { result: { ok: true, duplicate: true, ledgerDate: t, ...(out.legacyUnverified ? { legacyUnverified: true } : {}) }, summary: null };
      out.carbLevel = getRow(t).carb_level;
      return { result: out, summary: parts.join("；") || "健康数据已记录" };
    },

    calibrate_metabolic_tdee(a) {
      const cal = computeCalibration(a.windowDays ?? 14);
      if (!cal.ok) return { result: cal, summary: `TDEE 暂不调整：${cal.reason}` };
      if (!a.apply) return { result: { ...cal, previewOnly: true }, summary: null };
      if (cal.reusedEvidence) return { result: { ...cal, appliedDeltaKcal: 0, reason: "没有新增独立的称重证据；禁止重复校准" }, summary: null };
      tx(() => {
        if (cal.appliedDeltaKcal !== 0) {
          q("UPDATE user_profile SET adaptive_tdee = ?, updated_at = ? WHERE id = 1").run(cal.newTdee, nowIso());
          const row = getRow(today());
          const lv = getProfile().carb_cycling_enabled ? row.carb_level : "standard";
          q("UPDATE daily_ledger SET target_tdee = ? WHERE date = ?")
            .run(Math.round(cal.newTdee * presetOf(lv).tdeeFactor), today());
        }
        q(`INSERT INTO tdee_calibrations (calibrated_at, calibrated_date, window_days, expected_delta_kg, actual_ewma_delta_kg,
             raw_drift_kcal, applied_delta_kcal, old_tdee, new_tdee, diagnostic_note, evidence_hash, last_observation_date)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(nowIso(), today(), cal.windowDays,
          cal.expectedDeltaKg, cal.actualEwmaDeltaKg, cal.rawDriftKcal, cal.appliedDeltaKcal, cal.oldTdee,
          cal.newTdee, cal.diagnosticNote, cal.evidenceHash, cal.lastObservationDate);
      });
      return { result: cal, summary: `TDEE 人工确认估计更新：${cal.oldTdee} → ${cal.newTdee} kcal` };
    },

    mark_intake_complete(a) {
      const date = a.date ?? today();
      if (date > today()) throw new ToolError("未来日期不能标记完整");
      ensureLedger(date);
      q("UPDATE daily_ledger SET intake_complete = ? WHERE date = ?").run(a.complete ? 1 : 0, date);
      return { result: { ok: true, date, complete: a.complete }, summary: `${date} 日饮食记录标记为${a.complete ? "完整" : "未完成"}` };
    },

    get_carb_cycling_advice(a) {
      const profile = getProfile();
      return {
        result: {
          ok: true,
          carbCyclingEnabled: !!profile.carb_cycling_enabled,
          ...suggestCarbCyclingPlan({ profile, template: a.template }),
          supplementReference: SUPPLEMENT_CATALOG_SUGGESTIONS
        },
        summary: null
      };
    },

    set_day_context(a) {
      const t = today();
      tx(() => {
        if (a.carbLevel !== "standard") q("UPDATE user_profile SET carb_cycling_enabled = 1, updated_at = ? WHERE id = 1").run(nowIso());
        applyDayLevel(t, a.carbLevel, { isTrainingDay: a.isTrainingDay, focus: a.workoutFocus, advice: a.agentAdvice });
      });
      const row = getRow(t);
      return {
        result: { ok: true, carbLevel: row.carb_level, isTrainingDay: !!row.is_training_day, targetTdee: row.target_tdee, carbCyclingEnabled: !!getProfile().carb_cycling_enabled },
        summary: `今日切换为 ${presetOf(a.carbLevel).label}${row.workout_focus ? ` · ${row.workout_focus}` : ""}，目标消耗 ${row.target_tdee} kcal`
      };
    },

    update_weekly_schedule(a) {
      const upd = q("UPDATE weekly_schedule SET plan = ?, focus = COALESCE(?, focus) WHERE day_index = ?");
      const touched = [];
      let desc = "";
      tx(() => {
        if (a.template) {
          const tpl = TRAINING_SPLIT_TEMPLATES[a.template];
          tpl.schedule.forEach(([plan, focus], i) => { upd.run(plan, focus, i); touched.push(i); });
          q("UPDATE user_profile SET carb_cycling_enabled = ?, updated_at = ? WHERE id = 1").run(tpl.carbCycling ? 1 : 0, nowIso());
          desc = `套用模板「${tpl.name}」`;
        } else if (a.schedule) {
          a.schedule.forEach((d, i) => { upd.run(d.plan, d.focus, i); touched.push(i); });
          const enabled = a.schedule.some((d) => d.plan !== "standard") ? 1 : 0;
          q("UPDATE user_profile SET carb_cycling_enabled = ?, updated_at = ? WHERE id = 1").run(enabled, nowIso());
          desc = "整周排期已替换";
        } else if (a.dayIndex != null && a.plan) {
          upd.run(a.plan, a.focus ?? null, a.dayIndex);
          touched.push(a.dayIndex);
          const enabled = getSchedule().some((d) => d.plan !== "standard") ? 1 : 0;
          q("UPDATE user_profile SET carb_cycling_enabled = ?, updated_at = ? WHERE id = 1").run(enabled, nowIso());
          desc = `${DAY_NAMES[a.dayIndex]} 改为 ${a.plan.toUpperCase()}`;
        } else {
          throw new ToolError("需要 template、schedule(7 项)，或 dayIndex + plan");
        }
        const t = today();
        const ti = weekdayIndex(t);
        if (touched.includes(ti)) {
          const s = getSchedule()[ti];
          applyDayLevel(t, s.plan, { focus: s.focus });
        }
      });
      return { result: { ok: true, carbCyclingEnabled: !!getProfile().carb_cycling_enabled, schedule: getSchedule() }, summary: `周排期更新：${desc}` };
    }
  };

  // ---------- 快照 ----------
  function buildSnapshot() {
    const t = ensureToday();
    const profile = getProfile();
    const row = getRow(t);
    const bw = bodyWeight(profile);
    const schedule = getSchedule();
    const ti = weekdayIndex(t);
    const cycling = !!profile.carb_cycling_enabled;
    const todayLevel = cycling ? row.carb_level : "standard";
    const effectiveWeek = cycling ? schedule.map((s, i) => i === ti ? row.carb_level : s.plan) : Array(7).fill("standard");
    const macro = macroPlan({
      adaptiveTdee: profile.adaptive_tdee, goalKcal: profile.goal_kcal,
      ratioP: profile.ratio_p, ratioC: profile.ratio_c, ratioF: profile.ratio_f
    }, effectiveWeek);
    const targets = macro.forLevel(todayLevel);

    // 滚动 7 天预测：今天用账本档位，之后按周模板（未开碳水循环时全周为日常均衡基准）
    const prev = getPrevRow(t);
    let gly = prev ? prev.est_glycogen_g : GLYCOGEN_BASE_G;
    let tissue = 0;
    const forecast = [];
    for (let k = 0; k < 7; k++) {
      const di = (ti + k) % 7;
      let plan = "standard";
      if (cycling) plan = k === 0 ? row.carb_level : schedule[di].plan;
      const ps = presetOf(plan);
      const { p: pG, c: cG, f: fG, kcal: intakeKcal } = macro.forLevel(plan);
      const tdee = Math.round(profile.adaptive_tdee * ps.tdeeFactor);
      tissue += (intakeKcal - tdee) / KCAL_PER_KG;
      gly = clamp(gly + ps.glycogenDeltaG, GLYCOGEN_MIN_G, GLYCOGEN_MAX_G);
      let focus = "";
      if (cycling) focus = k === 0 ? row.workout_focus : schedule[di].focus;
      forecast.push({
        offset: k, date: offsetDateStr(t, k), day: DAY_NAMES[di], dayIndex: di, plan,
        focus,
        intakeKcal, tdee, pG, cG, fG, glycogenG: gly,
        predictedTissueKg: round2(bw + tissue),
        predictedScaleKg: round2(bw + tissue + waterShiftKg(gly))
      });
    }

    const supplements = q(`SELECT s.*, COALESCE(l.taken, 0) AS taken, l.custom_dose FROM supplements s
      LEFT JOIN supplement_log l ON l.supplement_id = s.id AND l.date = ? WHERE s.active = 1 ORDER BY s.sort, s.name`).all(t)
      .map((s) => ({
        id: s.id, name: s.name, timing: s.timing,
        dose: s.custom_dose || s.dose, baseDose: s.dose, taken: !!s.taken,
        activeOnRest: !!s.active_on_rest, aliases: parseSupplementAliases(s.aliases_json, s.id),
        medicationId: s.medication_id ?? null,
        muted: cycling && !row.is_training_day && !s.active_on_rest
      }));

    const journals = q("SELECT * FROM mcp_event_journal ORDER BY id DESC LIMIT 12").all();

    return {
      demo, date: t, todayIndex: ti, timeZone,
      carbCyclingEnabled: cycling,
      planMode: cycling ? "carb_cycling" : "standard",
      advisory: suggestCarbCyclingPlan({ profile, template: "hypertrophy_4day" }),
      nutritionWarnings: (() => {
        const proteinPerKg = targets.p / Math.max(1, bw);
        return proteinPerKg < 1.2 ? [`蛋白质计划约 ${proteinPerKg.toFixed(2)}g/kg；对训练者可能偏低，请根据个人需要核对目标`] : [];
      })(),
      profile: { ...profile, bmr: mifflinBmr({ ...profile, weightKg: bw }), body_weight_kg: bw },
      today: {
        ...row, carb_level: todayLevel, is_training_day: cycling ? row.is_training_day : 0,
        workout_focus: cycling ? row.workout_focus : "", agent_advice: cycling ? row.agent_advice : "",
        label: presetOf(todayLevel).label
      },
      targets,
      weeklyBase: macro.base,
      effectiveWeekTargets: effectiveWeek.map((lv, i) => ({ dayIndex: i, plan: lv, ...macro.forLevel(lv) })),
      history: q("SELECT * FROM (SELECT * FROM daily_ledger ORDER BY date DESC LIMIT 14) ORDER BY date ASC").all(),
      calibrationPreview: computeCalibration(7),
      calibrationHistory: q("SELECT * FROM tdee_calibrations ORDER BY id DESC LIMIT 5").all(),
      schedule: schedule.map((s) => ({ ...s, day: DAY_NAMES[s.day_index] })),
      forecast,
      supplements,
      meals: q("SELECT * FROM meal_logs WHERE date = ? ORDER BY created_at").all(t),
      foods: q("SELECT * FROM foods ORDER BY created_at DESC, id").all(),
      journals,
      lastEvent: journals[0] || null,
      mealSlots: MEAL_SLOTS
    };
  }

  // ---------- 统一派发 ----------
  function execute(toolName, rawArgs = {}, source = "MCP_AGENT") {
    const def = TOOL_DEFS[toolName];
    if (!def) throw new ToolError(`未知工具: ${toolName}`);
    const parsed = z.object(def.shape).safeParse(rawArgs ?? {});
    if (!parsed.success) {
      throw new ToolError("参数错误: " + parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; "));
    }
    ensureToday();
    const { result, summary } = tools[toolName](parsed.data, source);
    if (summary) journal(source, toolName, parsed.data, summary);
    return result;
  }

  seedDefaults();
  if (demo) seedDemo(); // 必须在 ensureToday 之前，否则账本非空会跳过种子
  ensureToday();

  return {
    execute,
    buildSnapshot,
    syncSupplementFromDose: supplementDomain.syncSupplementFromDose,
    labelFoods: foodDomain.labelFoods,
    importLabelFoods: foodDomain.importLabelFoods,
    foodExists: (id) => !!q("SELECT 1 FROM foods WHERE id=?").get(id),
    dataVersion: () => q("PRAGMA data_version").get().data_version,
    close: () => {
      try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); }
      catch (err) { console.error("[Nutrition Tracker MCP] WAL checkpoint on close failed:", String(err)); }
      db.close();
    }
  };
}
