// Nutrition Tracker MCP 状态引擎：SQLite 账本 + 碳水循环 + 生物遥测 + 动态 TDEE 校准。
// 不依赖 HTTP / MCP，server.js 负责把这里的工具暴露出去。
import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { photoEstimateSchema, PHOTO_ESTIMATE_VERSION, PHOTO_ESTIMATION_PROMPT, PHOTO_ESTIMATE_EXAMPLE } from "./photo-estimation.js";

import {
  CARB_PRESETS, DAY_NAMES, NEUTRAL_SCHEDULE, TRAINING_SPLIT_TEMPLATES, SUPPLEMENT_CATALOG_SUGGESTIONS,
  GLYCOGEN_BASE_G, GLYCOGEN_MIN_G, GLYCOGEN_MAX_G, KCAL_PER_KG, MIN_INTAKE_KCAL,
  kcalOf, macroPlan, waterShiftKg, suggestCarbCyclingPlan
} from "./protocols.js";

export {
  CARB_PRESETS, MIN_INTAKE_KCAL, TRAINING_SPLIT_TEMPLATES, SUPPLEMENT_CATALOG_SUGGESTIONS,
  macroPlan, waterShiftKg, suggestCarbCyclingPlan
};

// ==================== 1. 生理常量 ====================
export const MEAL_SLOTS = ["早餐", "午餐", "晚餐", "练前餐", "练后餐", "加餐"];
const presetOf = (lv) => CARB_PRESETS[lv] ?? CARB_PRESETS.standard;

const EWMA_ALPHA = 0.25;
const CAL_DAMPING = 0.35, CAL_MAX_STEP = 120, CAL_BOUND = 0.18;

// 示例补剂仅用于 --demo 演示模式；普通用户初始化时补给计划为空，由用户按真实情况自行配置
const DEMO_SUPPLEMENTS = [
  ["vitamin_b", "维生素 B 族", "1片", "随餐服用", 1, ["b族", "维生素b族"]],
  ["vitamin_d3", "维生素 D3", "2000 IU", "随餐服用", 1, ["d3", "维生素d3"]]
];

// 每 100g 可食部营养
const DEFAULT_FOODS = [
  ["f1", "鸡胸肉 (生重)", 24.0, 0.0, 2.0],
  ["f2", "瘦牛排 / 牛腱子 (生重)", 21.0, 0.0, 5.0],
  ["f3", "三文鱼 (生重)", 20.0, 0.0, 13.0],
  ["f4", "全鸡蛋 (1颗约50g)", 13.0, 1.1, 11.0],
  ["f5", "分离乳清蛋白粉", 82.0, 4.0, 2.0],
  ["f6", "生燕麦片", 13.0, 67.0, 6.5],
  ["f7", "熟白米饭", 2.6, 28.0, 0.3],
  ["f8", "红薯 / 紫薯 (蒸熟)", 1.6, 20.0, 0.2],
  ["f9", "意大利面 (干重)", 13.0, 74.0, 1.5],
  ["f10", "牛油果", 2.0, 8.5, 15.0],
  ["f11", "特级初榨橄榄油", 0.0, 0.0, 100.0],
  ["f12", "原味巴旦木 / 坚果", 21.0, 22.0, 50.0],
  ["f13", "西兰花 (水煮)", 2.8, 7.0, 0.4],
  ["f14", "全脂纯牛奶", 3.2, 4.8, 3.6]
];

// ==================== 2. 纯函数 ====================
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round1 = (v) => Math.round(v * 10) / 10;
const round2 = (v) => Math.round(v * 100) / 100;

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
  const status = score < 55 || rhrDelta >= 7 ? "RECOVERY_FLAG" : score < 75 ? "CAUTION" : "OPTIMAL";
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
const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const d = new Date(value + "T12:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}, "无效日历日期");

// ==================== 3. 工具参数定义 (MCP 与 HTTP 共用) ====================
const carbLevel = z.enum(["standard", "high", "medium", "low"]);
const mealItem = z.object({
  name: z.string().optional().describe("食物名称；用 foodId 时可省略"),
  foodId: z.string().optional().describe("食材库 ID，给出后按每 100g 营养 × 克重自动计算 p/c/f"),
  weightGrams: z.number().positive().describe("摄入克重 (g)"),
  p: z.number().min(0).optional().describe("蛋白质总克数；未给 foodId 时必填"),
  c: z.number().min(0).optional().describe("碳水总克数；未给 foodId 时必填"),
  f: z.number().min(0).optional().describe("脂肪总克数；未给 foodId 时必填")
});

const photoCandidateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  foodId: z.string().max(128).optional().describe("MUST come from search_foods, never from photo vision guess"),
  estimatedWeightGrams: z.number().positive().max(5000).optional(),
  weightRangeGrams: z.tuple([z.number().positive(),z.number().positive()]).optional(),
  confidence: z.enum(["low","medium","high"]).default("low"),
  note: z.string().max(500).default(""),
  state: z.enum(["raw","cooked","packaged","mixed","unknown"]).optional(),
  evidence: z.array(z.string()).max(8).optional(),
  portionMethod: z.enum(["reference_object","container_geometry","visual_only","user_provided","not_estimable"]).optional()
});
const confirmationEvidenceSchema = z.object({
  channel: z.enum(["user_message", "host_approval"]),
  summary: z.string().trim().min(4).max(300),
  reference: z.string().trim().min(1).max(200).optional()
}).strict();
const editMealSchema = {
  mealId: z.string().min(1),
  // Omitted = the current revision. Concurrent editors (the Dashboard) pass it; a lone agent need not.
  expectedRevision: z.number().int().min(0).optional(),
  requestId: z.string().trim().min(1).max(128),
  weightGrams: z.number().positive().max(5000),
  foodId: z.string().optional(),
  name: z.string().trim().min(1).max(120).optional(),
  portionSource: z.enum(["measured", "user_estimate", "visual_estimate"]).optional(),
  nutritionSource: z.enum(["food_label","trusted_database","user_supplied","estimate"]).optional(),
  p: z.number().min(0).optional(),c: z.number().min(0).optional(),f: z.number().min(0).optional()
};
const photoDecisionSchema = z.object({
  index: z.number().int().min(0),
  include: z.boolean(),
  name: z.string().trim().min(1).max(120).optional(),
  foodId: z.string().optional().describe("Use a food ID obtained from search_foods"),
  weightGrams: z.number().positive().max(5000).optional(),
  portionSource: z.enum(["measured","user_estimate","visual_estimate"]).optional(),
  nutritionSource: z.enum(["food_label","trusted_database","user_supplied"]).optional(),
  p: z.number().min(0).optional(), c: z.number().min(0).optional(), f: z.number().min(0).optional()
});

export const TOOL_DEFS = {
  get_photo_estimation_protocol: {
    description: "获取针对食物照片的视觉估算协议与严格的结构化输出示例。把协议与用户图片一同交给具备视觉能力的 Agent；不要凭空生成营养值。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: {}
  },
  stage_photo_estimate: {
    description: "把外部视觉 Agent 的 nutrition.photo_estimate.v1 编译结果校验并存成未确认草稿。只收严格 JSON、可见证据、食物种类与重量范围；不写入饮食账本、不存储照片。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    shape: {
      date: calendarDate.optional(), mealSlot: z.enum(MEAL_SLOTS),
      estimate: photoEstimateSchema,
      matches: z.array(z.object({ itemId:z.string(), foodId:z.string() })).max(20).default([])
        .describe("可选：通过 search_foods 独立核验的 itemId→foodId 映射，不能靠视觉凭空生成")
    }
  },
  prepare_photo_meal: {
    description: "兼容 Agent 手动整理的食物候选（推荐改用 stage_photo_estimate 的编译协议）。只暂存草稿，绝不直接记账。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    shape: { date:calendarDate.optional(),mealSlot:z.enum(MEAL_SLOTS),items:z.array(photoCandidateSchema).min(1).max(20) }
  },
  get_photo_meal_draft: {description:"读取待确认的照片餐食草稿、可用的食材匹配与不确定性", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }, shape:{draftId:z.string().min(1)}},
  confirm_photo_meal: {
    description: "用户审核每个照片候选的食物、份量及营养数据来源后原子入账。必须 confirmed=true，所有候选均给决策；requestId 防重复。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape:{draftId:z.string().min(1),confirmed:z.literal(true),confirmationEvidence:confirmationEvidenceSchema,requestId:z.string().min(1).max(128),decisions:z.array(photoDecisionSchema).min(1).max(20)}
  },
  discard_photo_meal: {description:"取消尚未提交的照片餐食草稿", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, shape:{draftId:z.string().min(1)}},
  get_agent_context: {
    description: "Agent 优先使用的紧凑上下文：今天营养剩余、完成状态、最近餐食、已存模板与数据风险提示。Dashboard不是操作前提。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: {}
  },
  get_snapshot: {
    description: "读取当前全量状态：今日档位与宏量配额/已摄入、生物遥测、7 日预测、补剂、校准诊断。做决策前先调它。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: {}
  },
  set_profile: {
    description: "设置基础生理参数（按 Mifflin-St Jeor × 活动系数重算公式 TDEE，保留已累计的校准偏移），以及热量目标与周均 P/C/F 供能比。碳水循环在周均配比之上按档位重新分配碳水和脂肪。",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    shape: {
      gender: z.enum(["male", "female"]).optional(),
      age: z.number().int().min(10).max(100).optional(),
      heightCm: z.number().min(100).max(250).optional(),
      weightKg: z.number().min(30).max(250).optional().describe("仅在尚无晨起秤重时作为计算体重"),
      activityFactor: z.number().min(1.1).max(2.0).optional().describe("1.2 久坐 / 1.375 轻度 / 1.55 中度 / 1.725 高强度"),
      hrvBaseline: z.number().positive().optional().describe("HRV 基线 (ms)"),
      rhrBaseline: z.number().positive().optional().describe("静息心率基线 (bpm)"),
      goalKcal: z.number().int().min(-1000).max(1000).optional().describe("周均每日热量缺口/盈余：-500 减脂 / -300 温和减脂 / 0 维持 / +300 干净增肌 / +500 强力增肌"),
      ratioP: z.number().int().min(10).max(70).optional().describe("周均蛋白质供能比 %"),
      ratioC: z.number().int().min(5).max(75).optional().describe("周均碳水供能比 %"),
      ratioF: z.number().int().min(10).max(70).optional().describe("周均脂肪供能比 %；三项之和必须为 100"),
      carbCyclingEnabled: z.boolean().optional().describe("是否开启碳水循环与训练分化排期；默认关闭（日常均衡基准），按需显式开启")
    }
  },
  log_morning_checkin: {
    description: "记录实测体重与可选健康指标，按明确时区归档，EWMA 仅平滑实测体重；恢复评分为未验证的观察指标，不会自动修改训练或饮食计划。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    shape: {
      scaleWeightKg: z.number().min(30).max(250).optional().describe("晨起空腹体重秤读数 (kg)"),
      measuredAt: z.string().datetime({ offset: true }).optional().describe("原始测量时间，含 UTC 时区偏移；历史同步按个人时区归档"),
      sourceEventId: z.string().max(200).optional().describe("数据源记录唯一 ID，相同 source+ID 重复发送不重复写入"),
      hrvMetric: z.enum(["SDNN", "RMSSD"]).optional().describe("HRV 度量类型；Apple Health 常见为 SDNN"),
      hrvMs: z.number().positive().optional().describe("HRV 读数 (ms)；必须明确 SDNN 或 RMSSD，不混为一谈"),
      rhrBpm: z.number().positive().optional().describe("晨起静息心率 (bpm)"),
      sleepHours: z.number().min(0).max(24).optional().describe("昨夜睡眠时长 (h)"),
      deepSleepPct: z.number().min(0).max(100).optional().describe("深睡比例 (%)"),
      steps: z.number().int().min(0).optional().describe("今日步数"),
      activeKcal: z.number().min(0).optional().describe("今日活动消耗 (kcal)")
    }
  },
  calibrate_metabolic_tdee: {
    description: "按实际日历日期的完整饮食账本与原始体重趋势预览 TDEE。默认为预览，不写入；apply=true 且数据满足要求时才应用，禁止重复使用同一证据。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: {
      windowDays: z.number().int().min(7).max(56).default(14).describe("实际日历日数；建议 14–28 天"),
      apply: z.boolean().default(false).describe("显式允许写入经过完整数据检查的估计修正"),
      force: z.boolean().default(false).describe("兼容旧客户端；无法绕过相同证据的幂等保护")
    }
  },
  mark_intake_complete: {
    description: "用户确认指定日期整天饮食已记完整；校准只使用确认过的日记。补录或删除食物会自动取消完成标记。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: { date: calendarDate.optional(), complete: z.boolean().default(true) }
  },
  get_carb_cycling_advice: {
    description: "只读：基于当前 TDEE 与目标计算碳水循环、训练分化模板与可选补剂参考建议，不写入或更改个人计划。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: {
      template: z.enum(["hypertrophy_4day", "balanced_3day", "flat_baseline"]).default("hypertrophy_4day")
    }
  },
  set_day_context: {
    description: "手动切换今天的碳水档位 (standard/high/medium/low)、训练/休息日、训练部位与当日建议；切到 high/medium/low 时自动开启碳水循环",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    shape: {
      carbLevel,
      isTrainingDay: z.boolean().optional(),
      workoutFocus: z.string().optional(),
      agentAdvice: z.string().optional().describe("Agent 生成的当日训练与围训练期饮食建议")
    }
  },
  update_weekly_schedule: {
    description: "修改周模板（周一至周日）的碳水档位与训练内容。可给 template 套用参考模板、给 schedule(7 项) 整体替换，或给 dayIndex+plan 改单天。改到今天所在星期时同步改今日档位。",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    shape: {
      template: z.enum(["flat_baseline", "hypertrophy_4day", "balanced_3day"]).optional().describe("可选：应用预设参考模板（flat_baseline 关闭碳水循环）"),
      dayIndex: z.number().int().min(0).max(6).optional().describe("0=周一 ... 6=周日"),
      plan: carbLevel.optional(),
      focus: z.string().optional(),
      schedule: z.array(z.object({ plan: carbLevel, focus: z.string() })).length(7).optional()
    }
  },
  log_estimated_meal: {
    description: "文字描述明确要求记餐时，允许估算直接入账且可修改；照片需要先展示识别种类与估算份量，用户确认一次后再调用已有照片入账流程。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: {
      mealSlot: z.enum(MEAL_SLOTS),
      date: calendarDate.optional(),
      source: z.literal("text").describe("文字描述的近似记录；照片默认需要一次识别结果确认"),
      requestId: z.string().trim().min(1).max(128).describe("这次记录的稳定 ID；网络重试使用同一个"),
      items: z.array(z.object({
        name: z.string().trim().min(1).max(120),
        weightGrams: z.number().positive().max(5000),
        foodId: z.string().optional().describe("仅使用食材库实际查得的 ID"),
        p: z.number().min(0).optional(),c: z.number().min(0).optional(),f: z.number().min(0).optional()
      })).min(1).max(30)
    }
  },
  log_meal_items: {
    description: "Agent 记录今天或历史某天一餐。优先 search_foods 获取 foodId；用户需确认份量。requestId 可防止网络重试重复记账。不会自动标记全天摄入完整。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    shape: {
      mealSlot: z.enum(MEAL_SLOTS),
      date: calendarDate.optional().describe("业务日期 YYYY-MM-DD，不填为今天，不能在未来"),
      requestId: z.string().min(1).max(128).optional().describe("每次 Agent 记账操作的稳定唯一 ID；重试保持不变"),
      items: z.array(mealItem).min(1).max(50)
    }
  },
  search_foods: {
    description: "Agent 用关键词搜索本地食材库，返回每100g营养与 foodId。无须读取含大量健康信息的全量快照。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: { query: z.string().max(100).default(""), limit: z.number().int().min(1).max(50).default(15) }
  },
  get_meal_history: {
    description: "查询指定日期的餐食明细与当日摄入汇总，供 Agent 回顾、复用、纠错；默认今天。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: { date: calendarDate.optional() }
  },
  save_meal_template: {
    description: "把某个已记录日期的一个餐次保存成可复用模板，复制当时营养数值快照，后续食材库修改不改变模板。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    shape: {
      name: z.string().trim().min(1).max(80),
      mealSlot: z.enum(MEAL_SLOTS),
      date: calendarDate.optional().describe("从哪一天的这餐保存，默认今天")
    }
  },
  list_meal_templates: {
    description: "按名称查找 Agent 可直接复用的餐食模板及配方，返回模板 ID、各食材重量和营养快照。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: { query: z.string().max(100).default(""), limit: z.number().int().min(1).max(30).default(20) }
  },
  log_meal_template: {
    description: "Agent 复用已保存餐食模板并写入账本，可指定日期/餐次和份量倍数。需先得到用户对食材及份量的确认。支持 requestId 幂等重试。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    shape: {
      templateId: z.string().min(1),
      mealSlot: z.enum(MEAL_SLOTS).optional(),
      date: calendarDate.optional(),
      multiplier: z.number().min(0.1).max(5).default(1),
      requestId: z.string().min(1).max(128).optional()
    }
  },
  export_nutrition_data: {
    description: "导出指定日期范围的本地饮食/测量账本和餐食明细(JSON)，用于 Agent 分析或用户备份；只读，最长90天，敏感数据不应发送给未授权的第三方。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: { fromDate: calendarDate, toDate: calendarDate }
  },
  update_meal_item: {
    description: "Agent 根据餐食 ID 与预期版本原子修改已记账项目；保留修改前后审计，防止并发覆盖和重试重复修改。原份量比例缩放不重新查询食材成分。",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    shape: editMealSchema
  },
  correct_recent_meal: {
    description: "根据食物名称自动定位今天或昨天的一条餐食，单次调用更正其克重并保留审计。不唯一时拒绝修改、要求用户澄清。",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    shape: {foodName:z.string().trim().min(1).max(100),weightGrams:z.number().positive().max(5000),
      date:calendarDate.optional(),mealSlot:z.enum(MEAL_SLOTS).optional(),requestId:z.string().trim().min(1).max(128)}
  },
  get_meal_corrections: {
    description: "只读查询指定餐食的历史修改记录（旧值、新值、时间及来源），供 Agent 审计和回顾。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: {mealId:z.string().min(1)}
  },
  delete_meal_item: {
    description: "删除一条膳食记录",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    shape: { mealId: z.string() }
  },
  add_food_to_library: {
    description: "向食材库新增食物（按每 100g 营养成分）",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    shape: {
      name: z.string().min(1),
      p: z.number().min(0).describe("蛋白质 g/100g"),
      c: z.number().min(0).describe("碳水 g/100g"),
      f: z.number().min(0).max(100).describe("脂肪 g/100g")
    }
  },
  save_recipe: {
    description: "新建或修改菜谱：名称、份数、整锅原料（必须是食材库 foodId + 克数），可选做法步骤。按食材库自动算每份热量/三大营养素。给 recipeId 时整体替换原料。",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    shape: {
      recipeId: z.string().min(1).optional().describe("修改已有菜谱时给出；不填为新建"),
      name: z.string().trim().min(1).max(80),
      servings: z.number().positive().max(50).describe("整份原料做出几份"),
      items: z.array(z.object({
        foodId: z.string().min(1).describe("食材库实际查得的 ID"),
        weightGrams: z.number().positive().max(10000).describe("整锅用量（克），不是每份"),
        name: z.string().trim().max(120).optional().describe("可选显示名，默认用食材库名称")
      }).passthrough()).min(1).max(40),
      steps: z.array(z.string().trim().min(1).max(500)).max(30).optional(),
      note: z.string().trim().max(500).optional(),
      requestId: z.string().trim().min(1).max(128).optional()
    }
  },
  list_recipes: {
    description: "按名称查菜谱，返回份数、每份营养；给 recipeId 时返回单个菜谱完整原料与步骤。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: { recipeId: z.string().min(1).optional(), query: z.string().max(100).default(""), limit: z.number().int().min(1).max(30).default(10) }
  },
  set_meal_plan: {
    description: "把菜谱排进某天某餐（可排未来日期），servings 为这一餐吃几份。replace=true 时先清掉该天该餐未入账的计划项。",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    shape: {
      date: calendarDate,
      mealSlot: z.enum(MEAL_SLOTS),
      recipeId: z.string().min(1),
      servings: z.number().positive().max(10).default(1),
      replace: z.boolean().default(false),
      note: z.string().trim().max(200).optional(),
      requestId: z.string().trim().min(1).max(128).optional()
    }
  },
  remove_plan_entry: {
    description: "删除一条尚未入账的计划项；不影响账本。",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    shape: { entryId: z.string().min(1) }
  },
  get_meal_plan: {
    description: "读取日期区间（最多 14 天）的膳食计划：每餐菜谱与营养、每天计划合计、目标与已记录摄入的差额。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: { fromDate: calendarDate.optional(), toDate: calendarDate.optional() }
  },
  get_shopping_list: {
    description: "把日期区间（最多 14 天）内未入账计划项的原料按食材库条目合并成采购清单。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: { fromDate: calendarDate.optional(), toDate: calendarDate.optional(), includeLogged: z.boolean().default(false) }
  },
  log_plan_entry: {
    description: "把一条计划项按每份克数拆原料记入账本（复用记账事务与幂等），可用 servings 覆盖实际吃的份数。不能记未来日期。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: {
      entryId: z.string().min(1),
      servings: z.number().positive().max(10).optional().describe("实际吃了几份；不填按计划份数"),
      requestId: z.string().trim().min(1).max(128)
    }
  },
  add_checked_food: {
    description: "受控新增食材：服务端先按名称/别名/同义词查重，有近似条目就不新增并返回候选；只有逐一看过候选并声明都不是同一种食材才允许新增。必须给每100g营养、数据来源、生/熟状态。每天新增有上限，写审计。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: {
      name: z.string().trim().min(1).max(40).describe("食材名，不含来源；如 番茄"),
      aliases: z.array(z.string().trim().min(1).max(20)).max(6).default([]).describe("别名，如 西红柿"),
      state: z.enum(["raw", "cooked", "as_sold"]).describe("营养数值对应 生重 / 熟重 / 按售卖形态（包装食品、整只点心等）"),
      p: z.number().min(0).max(100), c: z.number().min(0).max(100), f: z.number().min(0).max(100),
      source: z.string().trim().min(4).max(200).describe("数据来源，如 中国食物成分表 / USDA FDC 编号 / 包装营养成分表"),
      reviewedCandidateIds: z.array(z.string().min(1)).max(20).default([]).describe("已看过的查重候选 foodId"),
      confirmDistinct: z.boolean().default(false).describe("声明候选都不是同一种食材"),
      requestId: z.string().trim().min(1).max(128)
    }
  },
  add_label_food: {
    description: "按包装营养成分表录入一款预包装食品（全家共用）。热量用标签能量（kJ ÷ 4.184），不用三大营养素反算。同条码或同品牌/品名/规格/净含量的已有条目直接返回，不重复新增。看不清的标签不要录。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: {
      name: z.string().trim().min(1).max(40).describe("品名，如 红烧牛肉面"),
      brand: z.string().trim().min(1).max(30).describe("品牌，如 康师傅"),
      variant: z.string().trim().max(30).default("").describe("口味或款式，如 大食袋；没有就留空"),
      aliases: z.array(z.string().trim().min(1).max(20)).max(6).default([]).describe("家里怎么叫它，如 大盒面"),
      unit: z.enum(["g", "ml"]).default("g").describe("标签计量单位：固体 g，饮料 ml"),
      netAmount: z.number().positive().max(10000).optional().describe("整包净含量（按 unit），如 115"),
      pieces: z.number().int().min(2).max(200).optional().describe("一包里有几个（标签或包装写明的），如 6 个装小可颂；吃一个 = netAmount ÷ pieces"),
      basis: z.enum(["per100", "perServing"]).default("per100").describe("营养表是每 100g/100mL 还是每份"),
      servingAmount: z.number().positive().max(5000).optional().describe("basis=perServing 时每份多少 g 或 mL"),
      energyKj: z.number().positive().max(5000).optional().describe("标签上的能量（kJ），按 basis"),
      energyKcal: z.number().positive().max(1200).optional().describe("标签只写 kcal 时用这个"),
      p: z.number().min(0).max(100), c: z.number().min(0).max(100), f: z.number().min(0).max(100),
      barcode: z.string().trim().regex(/^\d{8,14}$/).optional(),
      source: z.string().trim().min(2).max(120).default("包装营养成分表"),
      requestId: z.string().trim().min(1).max(128)
    }
  },
  manage_supplement_plan: {
    description: "管理个人真实补给计划：新增/编辑一条（save）、停用删除一条（remove）、或整体替换为个人清单（replace）。新用户默认为空，不硬编码健身补剂。",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    shape: {
      action: z.enum(["save", "remove", "replace"]).default("save"),
      id: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,80}$/).optional(),
      name: z.string().trim().min(1).max(80).optional(),
      dose: z.string().trim().max(120).optional(),
      timing: z.string().trim().max(120).optional(),
      activeOnRest: z.boolean().optional(),
      aliases: z.array(z.string().trim().min(1).max(60)).max(12).optional(),
      medicationId: z.string().trim().max(80).nullable().optional(),
      items: z.array(z.object({
        id: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,80}$/).optional(),
        name: z.string().trim().min(1).max(80),
        dose: z.string().trim().max(120).default("按标签"),
        timing: z.string().trim().max(120).default("每日"),
        activeOnRest: z.boolean().default(true),
        aliases: z.array(z.string().trim().min(1).max(60)).max(12).default([]),
        medicationId: z.string().trim().max(80).nullable().optional()
      })).max(30).optional()
    }
  },
  update_supplement_stack: {
    description: "打卡今日（或指定日期）个人补给，或修改当日剂量说明",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: {
      supplementId: z.string().describe("个人补给条目 ID 或名称/别名"),
      taken: z.boolean(),
      customDose: z.string().optional().describe("如 '2粒'"),
      date: calendarDate.optional()
    }
  }
};

export class ToolError extends Error {}
export const FOOD_ADD_DAILY_LIMIT = 10;

// ==================== 食材查重（受控新增用） ====================
// Normalization is deliberately conservative: strip source suffixes, bracket
// notes and cooking/state modifiers at the edges, then map known synonyms.
const FOOD_SYNONYMS = [
  ["番茄", "西红柿"], ["土豆", "马铃薯", "洋芋"], ["红薯", "地瓜", "番薯", "白薯", "紫薯"],
  ["玉米", "苞米", "包谷"], ["香菜", "芫荽"], ["青椒", "甜椒", "菜椒", "彩椒"],
  ["卷心菜", "包菜", "圆白菜", "甘蓝", "洋白菜"], ["西葫芦", "茭瓜"], ["黄瓜", "青瓜"],
  ["小白菜", "青菜", "上海青"], ["绿豆芽", "豆芽"], ["猪肉末", "肉末", "肉馅"],
  ["白米饭", "米饭"], ["酸奶", "酸牛奶"], ["鸡胸肉", "鸡胸"], ["鸡腿肉", "鸡腿"],
  ["虾仁", "虾"], ["纯牛奶", "牛奶"], ["猪里脊", "里脊"], ["花生", "落花生"]
];
const SYNONYM_OF = new Map(FOOD_SYNONYMS.flatMap((g) => g.map((w) => [w, g[0]])));
const EDGE_MODIFIERS = ["炖煮熟", "煮熟", "蒸熟", "水煮", "熟重", "生重", "去皮", "均值", "整只", "原味", "特级", "全脂", "新鲜", "生", "熟", "鲜", "炒", "煮", "蒸", "烤", "煎", "炖", "全"];
function foodVariants(text) {
  const base = String(text).split("·")[0].replace(/[（(][^）)]*[）)]/g, " ");
  return [...new Set(base.split(/[\/、,，]|或/).map((part) => {
    let t = part.replace(/[\s\p{P}\p{S}\d]+/gu, "");
    for (let changed = true; changed;) {
      changed = false;
      for (const m of EDGE_MODIFIERS) {
        for (const cut of [t.startsWith(m) ? t.slice(m.length) : null, t.endsWith(m) ? t.slice(0, -m.length) : null]) {
          if (cut != null && cut.length >= 2 && cut !== t) { t = cut; changed = true; }
        }
      }
    }
    return SYNONYM_OF.get(t) ?? t;
  }).filter((t) => t.length >= 1))];
}
function foodStateOf(name) {
  if (/熟|水煮|蒸|炖|煮/.test(name)) return "cooked";
  if (/生重|\(生|（生/.test(name)) return "raw";
  return "unknown";
}
function bigramDice(a, b) {
  const grams = (s) => new Set(Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2)));
  const x = grams(a), y = grams(b);
  if (!x.size || !y.size) return 0;
  let n = 0; for (const g of x) if (y.has(g)) n++;
  return (2 * n) / (x.size + y.size);
}
function compareFoodNames(newVariants, oldVariants) {
  let best = null;
  for (const a of newVariants) for (const b of oldVariants) {
    if (a === b) return "same";
    const shorter = a.length <= b.length ? a : b, longer = shorter === a ? b : a;
    if ((shorter.length >= 2 && longer.includes(shorter)) || bigramDice(a, b) >= 0.67) best = "similar";
  }
  return best;
}

// ==================== 4. 引擎 ====================
export function createEngine(dbPath, { demo = false, now = () => new Date(), timeZone = process.env.NUTRITION_TIME_ZONE || Intl.DateTimeFormat().resolvedOptions().timeZone } = {}) {
  // Fail fast on an invalid IANA time zone.
  new Intl.DateTimeFormat("en-US", { timeZone });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS user_profile (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      gender TEXT NOT NULL,
      age INTEGER NOT NULL,
      height_cm REAL NOT NULL,
      activity_factor REAL NOT NULL,
      weight_kg REAL NOT NULL,
      ewma_weight_kg REAL,
      formula_tdee INTEGER NOT NULL,
      adaptive_tdee INTEGER NOT NULL,
      hrv_baseline REAL NOT NULL,
      rhr_baseline REAL NOT NULL,
      goal_kcal INTEGER NOT NULL DEFAULT 0,
      ratio_p INTEGER NOT NULL DEFAULT 30,
      ratio_c INTEGER NOT NULL DEFAULT 40,
      ratio_f INTEGER NOT NULL DEFAULT 30,
      carb_cycling_enabled INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS weekly_schedule (
      day_index INTEGER PRIMARY KEY CHECK (day_index BETWEEN 0 AND 6),
      plan TEXT NOT NULL,
      focus TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS daily_ledger (
      date TEXT PRIMARY KEY,
      carb_level TEXT NOT NULL,
      is_training_day INTEGER NOT NULL,
      workout_focus TEXT NOT NULL,
      agent_advice TEXT,
      intake_kcal INTEGER NOT NULL DEFAULT 0,
      intake_complete INTEGER NOT NULL DEFAULT 0,
      p_g REAL NOT NULL DEFAULT 0,
      c_g REAL NOT NULL DEFAULT 0,
      f_g REAL NOT NULL DEFAULT 0,
      target_tdee INTEGER NOT NULL,
      est_glycogen_g REAL NOT NULL,
      scale_weight_kg REAL,
      dewatered_weight_kg REAL,
      ewma_weight_kg REAL,
      hrv_ms REAL,
      hrv_metric TEXT,
      weight_measured_at TEXT,
      rhr_bpm REAL,
      sleep_hours REAL,
      deep_sleep_pct REAL,
      steps INTEGER,
      active_kcal REAL,
      readiness_score INTEGER,
      cns_status TEXT
    );
    CREATE TABLE IF NOT EXISTS foods (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      p REAL NOT NULL, c REAL NOT NULL, f REAL NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meal_logs (
      id TEXT PRIMARY KEY,
      date TEXT NOT NULL,
      slot TEXT NOT NULL,
      name TEXT NOT NULL,
      weight_g REAL NOT NULL,
      p REAL NOT NULL, c REAL NOT NULL, f REAL NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meal_corrections (
      id TEXT PRIMARY KEY, meal_id TEXT NOT NULL, request_id TEXT NOT NULL,
      changed_at TEXT NOT NULL, actor TEXT NOT NULL,
      before_json TEXT NOT NULL, after_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_meal_correction_id ON meal_corrections(meal_id,changed_at);
    CREATE INDEX IF NOT EXISTS idx_meal_date ON meal_logs(date);
    CREATE TABLE IF NOT EXISTS photo_meal_drafts (
      id TEXT PRIMARY KEY, date TEXT NOT NULL, slot TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open','logged','discarded')),
      candidates_json TEXT NOT NULL, compiled_estimate_json TEXT,
      created_at TEXT NOT NULL, confirmed_at TEXT,
      commit_request_id TEXT, committed_result_json TEXT
    );
    CREATE TABLE IF NOT EXISTS meal_templates (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, source_date TEXT NOT NULL,
      source_slot TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meal_template_items (
      template_id TEXT NOT NULL REFERENCES meal_templates(id) ON DELETE CASCADE,
      position INTEGER NOT NULL, name TEXT NOT NULL, weight_g REAL NOT NULL,
      p REAL NOT NULL, c REAL NOT NULL, f REAL NOT NULL,
      PRIMARY KEY(template_id,position)
    );
    CREATE TABLE IF NOT EXISTS recipes (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, servings REAL NOT NULL,
      steps_json TEXT, note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recipe_items (
      recipe_id TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
      position INTEGER NOT NULL, food_id TEXT NOT NULL REFERENCES foods(id),
      name TEXT NOT NULL, weight_g REAL NOT NULL,
      PRIMARY KEY(recipe_id,position)
    );
    CREATE TABLE IF NOT EXISTS meal_plan_entries (
      id TEXT PRIMARY KEY, date TEXT NOT NULL, slot TEXT NOT NULL,
      recipe_id TEXT NOT NULL REFERENCES recipes(id), servings REAL NOT NULL,
      note TEXT, created_at TEXT NOT NULL,
      logged_at TEXT, logged_request_id TEXT, logged_meal_ids_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_meal_plan_date ON meal_plan_entries(date);
    CREATE TABLE IF NOT EXISTS food_additions (
      food_id TEXT PRIMARY KEY REFERENCES foods(id), local_date TEXT NOT NULL,
      actor TEXT NOT NULL, state TEXT NOT NULL, source TEXT NOT NULL,
      aliases_json TEXT NOT NULL, candidates_json TEXT NOT NULL,
      request_id TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_request_receipts (
      tool_name TEXT NOT NULL, request_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL, result_json TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(tool_name,request_id)
    );
    CREATE TABLE IF NOT EXISTS supplements (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      dose TEXT NOT NULL,
      timing TEXT NOT NULL,
      active_on_rest INTEGER NOT NULL,
      sort INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS supplement_log (
      date TEXT NOT NULL,
      supplement_id TEXT NOT NULL REFERENCES supplements(id),
      taken INTEGER NOT NULL,
      custom_dose TEXT,
      PRIMARY KEY (date, supplement_id)
    );
    CREATE TABLE IF NOT EXISTS tdee_calibrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      calibrated_at TEXT NOT NULL,
      calibrated_date TEXT NOT NULL,
      window_days INTEGER NOT NULL,
      expected_delta_kg REAL NOT NULL,
      actual_ewma_delta_kg REAL NOT NULL,
      raw_drift_kcal INTEGER NOT NULL,
      applied_delta_kcal INTEGER NOT NULL,
      old_tdee INTEGER NOT NULL,
      new_tdee INTEGER NOT NULL,
      diagnostic_note TEXT NOT NULL,
      evidence_hash TEXT,
      last_observation_date TEXT
    );
    CREATE TABLE IF NOT EXISTS health_ingest_events (
      source TEXT NOT NULL, source_event_id TEXT NOT NULL,
      measured_at TEXT, received_at TEXT NOT NULL, ledger_date TEXT NOT NULL,
      payload_hash TEXT,
      PRIMARY KEY (source, source_event_id)
    );
    CREATE TABLE IF NOT EXISTS mcp_event_journal (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      source TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      summary TEXT NOT NULL
    );
  `);

  const q = (sql) => db.prepare(sql);

  // 旧库补列（v5.0 的库没有目标/配比字段；新增碳水循环显式开关，默认关闭）
  const profileCols = new Set(q("PRAGMA table_info(user_profile)").all().map((c) => c.name));
  for (const [col, def] of [["goal_kcal", 0], ["ratio_p", 30], ["ratio_c", 40], ["ratio_f", 30], ["carb_cycling_enabled", 0]]) {
    if (!profileCols.has(col)) db.exec(`ALTER TABLE user_profile ADD COLUMN ${col} INTEGER NOT NULL DEFAULT ${def}`);
  }

  for (const [table, columns] of Object.entries({
    daily_ledger: [["intake_complete", "INTEGER NOT NULL DEFAULT 0"], ["hrv_metric", "TEXT"], ["weight_measured_at", "TEXT"]],
    meal_logs: [["source_kind", "TEXT"], ["source_ref", "TEXT"], ["portion_source", "TEXT"], ["revision", "INTEGER NOT NULL DEFAULT 0"],
      ["kcal", "REAL"]],
    // kcal per 100 g/mL from a package label; NULL = 4/4/9 from the macros. A meal row keeps the kcal it was booked with.
    foods: [["kcal", "REAL"]],
    meal_template_items: [["kcal", "REAL"]],
    photo_meal_drafts: [["confirmation_evidence_json", "TEXT"]],
    supplements: [["aliases_json", "TEXT NOT NULL DEFAULT '[]'"], ["medication_id", "TEXT"], ["active", "INTEGER NOT NULL DEFAULT 1"]],
    tdee_calibrations: [["evidence_hash", "TEXT"], ["last_observation_date", "TEXT"]],
    health_ingest_events: [["payload_hash", "TEXT"]]
  })) {
    const have = new Set(q(`PRAGMA table_info(${table})`).all().map((x) => x.name));
    for (const [column, definition] of columns) {
      if (!have.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  db.exec(`CREATE TABLE IF NOT EXISTS food_labels (
    food_id TEXT PRIMARY KEY REFERENCES foods(id), brand TEXT NOT NULL, product TEXT NOT NULL, variant TEXT NOT NULL,
    aliases_json TEXT NOT NULL, unit TEXT NOT NULL, net_amount REAL, basis TEXT NOT NULL, serving_amount REAL,
    energy_kj REAL, energy_kcal REAL, barcode TEXT, source TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_food_labels_barcode ON food_labels(barcode);`);
  if (!db.prepare("PRAGMA table_info(food_labels)").all().some((c) => c.name === "pieces")) db.exec("ALTER TABLE food_labels ADD COLUMN pieces INTEGER");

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
          plan === "high" ? 300 : plan === "medium" ? 195 : 75,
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

  // ---------- 读取 ----------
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
      smoothed = smoothed == null ? r.scale_weight_kg : EWMA_ALPHA*r.scale_weight_kg + (1-EWMA_ALPHA)*smoothed;
      q("UPDATE daily_ledger SET dewatered_weight_kg = ?, ewma_weight_kg = ? WHERE date = ?")
        .run(r.scale_weight_kg, round2(smoothed), r.date);
      latest = r;
    }
    if (latest) q("UPDATE user_profile SET weight_kg = ?, ewma_weight_kg = ?, updated_at = ? WHERE id = 1")
      .run(latest.scale_weight_kg, round2(smoothed), nowIso());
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

  // A library food as agents see it: per 100 g (or mL for a drink label), and label facts when it came from a package.
  function foodRow(r) {
    const out = { id: r.id, name: r.name, p: r.p, c: r.c, f: r.f, kcal: Math.round(r.kcal ?? kcalOf(r.p, r.c, r.f)) };
    if (r.brand == null) return out;
    const pieces = r.pieces && r.net_amount ? { pieces: r.pieces, pieceAmount: round1(r.net_amount / r.pieces) } : {};
    return { ...out, unit: r.unit, kcalFrom: "label", label: { brand: r.brand, netAmount: r.net_amount, ...pieces, basis: r.basis,
      barcode: r.barcode, aliases: JSON.parse(r.aliases_json || "[]") } };
  }
  // Package-label foods are the household's, like the fridge: the same rows (same foodId) go into every member's library.
  function labelFoods() {
    return q("SELECT f.id,f.name,f.p,f.c,f.f,f.kcal,f.created_at,l.* FROM foods f JOIN food_labels l ON l.food_id=f.id").all();
  }
  function importLabelFoods(rows) {
    let added = 0;
    tx(() => {
      for (const r of rows) {
        if (q("SELECT 1 FROM foods WHERE id=?").get(r.id)) continue;
        q("INSERT INTO foods (id, name, p, c, f, kcal, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(r.id, r.name, r.p, r.c, r.f, r.kcal, r.created_at);
        q(`INSERT OR IGNORE INTO food_labels (food_id,brand,product,variant,aliases_json,unit,net_amount,basis,serving_amount,energy_kj,energy_kcal,barcode,source,created_at,pieces)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(r.id, r.brand, r.product, r.variant, r.aliases_json, r.unit, r.net_amount, r.basis,
          r.serving_amount, r.energy_kj, r.energy_kcal, r.barcode, r.source, r.created_at, r.pieces ?? null);
        added++;
      }
    });
    return added;
  }

  // Agent writes can be retried by MCP hosts. Receipts and meal rows are committed
  // atomically so transport retries cannot silently double daily calorie intake.
  function commitMeal({toolName, requestId, payload, date, slot, rows, beforeCommit, afterInsert}) {
    if (date > today()) throw new ToolError("不能记录未来日期的膳食");
    const payloadHash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    return tx(() => {
      if (requestId) {
        const receipt = q("SELECT * FROM agent_request_receipts WHERE tool_name = ? AND request_id = ?").get(toolName,requestId);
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
        ins.run(id,date,slot,r.name,r.w,r.p,r.c,r.f,nowIso(),r.sourceKind??null,r.sourceRef??null,r.portionSource??null,r.kcal??null);
        ids.push(id);
      }
      afterInsert?.(ids);
      recalcIntake(date); // History edits must also invalidate intake_complete.
      const ledger = getRow(date);
      const result = {ok:true, date, mealSlot:slot, mealIds:ids, items:rows, todayIntakeKcal:ledger.intake_kcal, dayIntakeKcal:ledger.intake_kcal, intakeComplete:false};
      if (requestId) q("INSERT INTO agent_request_receipts (tool_name,request_id,payload_hash,result_json,created_at) VALUES (?,?,?,?,?)")
        .run(toolName,requestId,payloadHash,JSON.stringify(result),nowIso());
      return result;
    });
  }

  function photoDraftView(raw) {
    const candidates=JSON.parse(raw.candidates_json);
    const estimate=raw.compiled_estimate_json?JSON.parse(raw.compiled_estimate_json):null;
    const items=candidates.map((item,index)=>{
      const food=item.foodId?q("SELECT id,name,p,c,f,kcal FROM foods WHERE id=?").get(item.foodId):null;
      const grams=item.estimatedWeightGrams;
      const est=food && grams!=null?portionOf(food,grams):null;
      return {index,...item,needsFoodMatch:!food,foodMatch:food??null,
        estimated:est?{...est,kcal:Math.round(est.kcal??kcalOf(est.p,est.c,est.f))}:{} };
    });
    return {ok:true,draftId:raw.id,date:raw.date,mealSlot:raw.slot,status:raw.status,
      confirmationEvidence:raw.confirmation_evidence_json?JSON.parse(raw.confirmation_evidence_json):null,
      compiledEstimate:estimate,items,questions:estimate?.questions??[],
      hiddenOrUnquantified:estimate?.hiddenOrUnquantified??[],
      photoStored:false,isLogged:raw.status==='logged'};
  }
  function createPhotoDraft(date,mealSlot,items,compiledEstimate=null) {
    if (date>today()) throw new ToolError("不能记录未来日期的照片草稿");
    if (!items.length) throw new ToolError("照片草稿不能没有候选食物");
    for (const item of items) {
      if (item.foodId && !q("SELECT id FROM foods WHERE id=?").get(item.foodId)) throw new ToolError(`食材库找不到 ${item.foodId}`);
      if (item.weightRangeGrams && !(item.weightRangeGrams[0]<=item.estimatedWeightGrams && item.estimatedWeightGrams<=item.weightRangeGrams[1]))
        throw new ToolError("估重必须落在上下限内");
    }
    const id='photo_'+randomUUID();
    q("INSERT INTO photo_meal_drafts(id,date,slot,status,candidates_json,compiled_estimate_json,created_at) VALUES (?,?,?,'open',?,?,?)")
      .run(id,date,mealSlot,JSON.stringify(items),compiledEstimate?JSON.stringify(compiledEstimate):null,nowIso());
    return photoDraftView(q("SELECT * FROM photo_meal_drafts WHERE id=?").get(id));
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
    if (coverage < 0.9) return {
      ok: false, reason: `窗口内 ${unlogged}/${nDays} 天未确认完整饮食记录，当前覆盖率 ${(coverage*100).toFixed(0)}%；至少需 90%`,
      windowDays: nDays, unloggedDays: unlogged, coverage
    };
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
    const rss = coords.reduce((sum, v) => sum + (v.y - (my + slope * (v.x-mx)))**2, 0);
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
    const evidenceHash = createHash("sha256").update(JSON.stringify({ first:first.date, last:last.date,
      weights:weights.map((r) => [r.date,r.scale_weight_kg]), evidence })).digest("hex");
    const prior = q("SELECT id FROM tdee_calibrations WHERE evidence_hash = ? AND applied_delta_kcal != 0 LIMIT 1").get(evidenceHash);
    const previous = q("SELECT last_observation_date FROM tdee_calibrations WHERE applied_delta_kcal != 0 ORDER BY id DESC LIMIT 1").get();
    const reusedEvidence = !!prior;
    const noNewObservation = previous?.last_observation_date && last.date <= previous.last_observation_date;
    const diagnosticNote = `估计值（非代谢诊断）：${nDays} 日摄入覆盖 100%，能量收支对应 ${expectedDeltaKg} kg，实测体重回归趋势变化 ${actualEwmaDeltaKg} kg；差异 ${round2(discrepancy)} kg。可能来自体液、摄入误差、活动或模型简化。`;
    return {
      ok: true, windowDays: nDays, weightSamples: weights.length, unloggedDays: 0, coverage: 1,
      expectedDeltaKg, actualEwmaDeltaKg, actualTrendDeltaKg:actualEwmaDeltaKg, actualScaleDeltaKg, rawDriftKcal,
      weightNoiseThresholdKg:round2(weightNoiseThresholdKg),
      appliedDeltaKcal: (reusedEvidence || noNewObservation) ? 0 : appliedDeltaKcal,
      oldTdee: profile.adaptive_tdee,
      newTdee: (reusedEvidence || noNewObservation) ? profile.adaptive_tdee : newTdee,
      reusedEvidence: !!(reusedEvidence || noNewObservation), evidenceHash,
      lastObservationDate:last.date, safeRange: [minSafe, maxSafe], diagnosticNote
    };
  }

  // ---------- 菜谱与膳食计划 ----------
  // Recipes reference library foods; nutrition is computed from the current
  // library at read time and snapshotted into meal_logs only when logged.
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
      if (requestId) q("INSERT INTO agent_request_receipts (tool_name,request_id,payload_hash,result_json,created_at) VALUES (?,?,?,?,?)")
        .run(toolName, requestId, payloadHash, JSON.stringify(result), nowIso());
      return result;
    });
  }
  const macroOf = (p, c, f) => ({ kcal: kcalOf(p, c, f), p: round1(p), c: round1(c), f: round1(f) });
  function recipeView(id) {
    const r = q("SELECT * FROM recipes WHERE id=?").get(id);
    const items = q(`SELECT i.food_id,i.name,i.weight_g,f.p,f.c,f.f,f.kcal FROM recipe_items i JOIN foods f ON f.id=i.food_id
      WHERE i.recipe_id=? ORDER BY i.position`).all(id);
    let P = 0, C = 0, F = 0, K = 0, W = 0;
    const view = items.map((i) => {
      const k = i.weight_g / 100, kcal = i.kcal != null ? i.kcal * k : (i.p * 4 + i.c * 4 + i.f * 9) * k;
      P += i.p * k; C += i.c * k; F += i.f * k; K += kcal; W += i.weight_g;
      return { foodId: i.food_id, name: i.name, weightGrams: i.weight_g, perServingGrams: round1(i.weight_g / r.servings),
        ...macroOf(i.p * k, i.c * k, i.f * k), kcal: Math.round(kcal) };
    });
    const s = r.servings;
    return { recipeId: r.id, name: r.name, servings: s, note: r.note, steps: r.steps_json ? JSON.parse(r.steps_json) : [],
      total: { grams: round1(W), ...macroOf(P, C, F), kcal: Math.round(K) },
      perServing: { grams: round1(W / s), ...macroOf(P / s, C / s, F / s), kcal: Math.round(K / s) },
      items: view, updatedAt: r.updated_at };
  }
  function checkPlanDate(date) {
    const t = today();
    if (date < offsetDateStr(t, -30) || date > offsetDateStr(t, 60)) throw new ToolError("计划日期需在今天前 30 天到后 60 天之内");
  }
  function planRange(a) {
    const from = a.fromDate ?? today(), to = a.toDate ?? from;
    if (to < from) throw new ToolError("toDate 不能早于 fromDate");
    const n = dayDiff(from, to) + 1;
    if (n > 14) throw new ToolError("一次最多 14 天");
    return Array.from({ length: n }, (_, k) => offsetDateStr(from, k));
  }
  function targetForDate(date) {
    const t = today(), schedule = getSchedule(), profile = getProfile();
    const todayRow = getRow(t), ti = weekdayIndex(t);
    const cycling = !!profile.carb_cycling_enabled;
    const week = cycling ? schedule.map((s, i) => i === ti ? todayRow.carb_level : s.plan) : Array(7).fill("standard");
    const macro = macroPlan({ adaptiveTdee: profile.adaptive_tdee, goalKcal: profile.goal_kcal,
      ratioP: profile.ratio_p, ratioC: profile.ratio_c, ratioF: profile.ratio_f }, week);
    const row = date <= t ? getRow(date) : null;
    const level = cycling ? (row?.carb_level ?? schedule[weekdayIndex(date)].plan) : "standard";
    return { carbLevel: level, basis: row ? "ledger" : "weekly_schedule", ...macro.forLevel(level) };
  }
  function planDay(date) {
    const order = (slot) => MEAL_SLOTS.indexOf(slot);
    const entries = q("SELECT * FROM meal_plan_entries WHERE date=? ORDER BY created_at,id").all(date)
      .sort((x, y) => order(x.slot) - order(y.slot)).map((e) => {
        const r = recipeView(e.recipe_id), k = e.servings;
        return { entryId: e.id, mealSlot: e.slot, recipeId: r.recipeId, recipeName: r.name, servings: k, note: e.note,
          status: e.logged_at ? "logged" : "planned", grams: round1(r.perServing.grams * k),
          ...macroOf(r.perServing.p * k, r.perServing.c * k, r.perServing.f * k) };
      });
    const sum = (list) => macroOf(list.reduce((s, e) => s + e.p, 0), list.reduce((s, e) => s + e.c, 0), list.reduce((s, e) => s + e.f, 0));
    const pending = entries.filter((e) => e.status === "planned");
    const target = targetForDate(date);
    const ledger = date <= today() ? getRow(date) : null;
    const logged = macroOf(ledger?.p_g ?? 0, ledger?.c_g ?? 0, ledger?.f_g ?? 0);
    const pend = sum(pending);
    const projected = macroOf(logged.p + pend.p, logged.c + pend.c, logged.f + pend.f);
    return { date, weekday: DAY_NAMES[weekdayIndex(date)], target, loggedIntake: logged,
      plannedPending: pend, projected,
      gap: { kcal: target.kcal - projected.kcal, p: round1(target.p - projected.p), c: round1(target.c - projected.c), f: round1(target.f - projected.f) },
      entries };
  }

  // ---------- 工具实现 ----------
  const tools = {
    get_photo_estimation_protocol() {
      return {result:{ok:true,schemaVersion:PHOTO_ESTIMATE_VERSION,prompt:PHOTO_ESTIMATION_PROMPT,example:PHOTO_ESTIMATE_EXAMPLE,
        instructions:"Provide user image in the agent context. Call stage_photo_estimate with exact schema, then search_foods/confirm. No photo or nutrition numbers from the image are stored."},summary:null};
    },
    stage_photo_estimate(a) {
      // zod validates the complete evidence-carrying compiled artifact before any mutation.
      const seen=new Set(), matched=new Map();
      for(const match of a.matches){
        if(seen.has(match.itemId))throw new ToolError("重复 itemId 食材映射");
        seen.add(match.itemId); matched.set(match.itemId,match.foodId);
      }
      for(const id of matched.keys())if(!a.estimate.items.some(i=>i.id===id))throw new ToolError(`未识别的 itemId: ${id}`);
      const candidates=a.estimate.items.map(item=>({
        name:item.predictedName,foodId:matched.get(item.id),
        estimatedWeightGrams:item.ediblePortion.grams??undefined,
        weightRangeGrams:item.ediblePortion.minGrams==null?undefined:[item.ediblePortion.minGrams,item.ediblePortion.maxGrams],
        confidence:item.identificationConfidence,
        note:item.ediblePortion.evidence,
        state:item.foodState,evidence:item.visibleEvidence,portionMethod:item.ediblePortion.method,
        candidateId:item.id
      }));
      const draft=createPhotoDraft(a.date??today(),a.mealSlot,candidates,a.estimate);
      return {result:{...draft,compilationStatus:'validated_unconfirmed',
        reviewRequired:true},summary:`Agent 照片分析已编译成草稿 ${draft.draftId}，等待用户核对`};
    },
    prepare_photo_meal(a) {
      const draft=createPhotoDraft(a.date??today(),a.mealSlot,a.items);
      return {result:{...draft,compilationStatus:'legacy_candidate_unconfirmed',reviewRequired:true},summary:null};
    },
    get_photo_meal_draft(a) {
      const draft=q("SELECT * FROM photo_meal_drafts WHERE id=?").get(a.draftId);
      if(!draft)throw new ToolError("找不到照片草稿");
      return {result:photoDraftView(draft),summary:null};
    },
    confirm_photo_meal(a) {
      const draft=q("SELECT * FROM photo_meal_drafts WHERE id=?").get(a.draftId);
      if(!draft)throw new ToolError("找不到照片草稿");
      const payloadHash=createHash('sha256').update(JSON.stringify(a)).digest('hex');
      if(draft.status==='discarded')throw new ToolError("照片草稿已取消");
      if(draft.status==='logged'){
        if(draft.commit_request_id===a.requestId){
          const receipt=q("SELECT * FROM agent_request_receipts WHERE tool_name=? AND request_id=?")
            .get('confirm_photo_meal',a.requestId);
          if(receipt?.payload_hash!==payloadHash)throw new ToolError("requestId 已用于不同内容");
          return {result:{...JSON.parse(draft.committed_result_json),duplicate:true},summary:null};
        }
        throw new ToolError("草稿已经提交，不能再次入账");
      }
      const candidates=JSON.parse(draft.candidates_json);
      if(a.decisions.length!==candidates.length)throw new ToolError("必须逐一审查每个照片候选");
      const seen=new Set();
      for(const d of a.decisions){
        if(d.index>=candidates.length||seen.has(d.index))throw new ToolError("重复或无效的 index 决策");
        seen.add(d.index);
      }
      const excluded=[];
      const rows=[];
      for(const d of a.decisions.slice().sort((x,y)=>x.index-y.index)){
        const candidate=candidates[d.index];
        if(!d.include){excluded.push(candidate.name);continue;}
        if(d.weightGrams==null||!d.portionSource)throw new ToolError("必须核对每项的确认份量及份量来源");
        const foodId=d.foodId??candidate.foodId;
        let macros;
        if(foodId){
          const food=q("SELECT * FROM foods WHERE id=?").get(foodId);
          if(!food)throw new ToolError(`不存在食物库 ID: ${foodId}`);
          macros=portionOf(food,d.weightGrams);
        }else{
          if(!d.nutritionSource||d.p==null||d.c==null||d.f==null)
            throw new ToolError("没有匹配食材库时，必须提供可核实的 nutritionSource 及 p/c/f；不能从照片想象营养值");
          macros={p:d.p,c:d.c,f:d.f};
        }
        rows.push({name:d.name??candidate.name,w:d.weightGrams,...macros,portionSource:d.portionSource});
      }
      if(!rows.length)throw new ToolError("不能提交空餐食");
      for(const r of rows)if(r.p+r.c+r.f>r.w*1.001)throw new ToolError("营养素总质量不能大于份量");
      // draft status, provenance, meals, receipt are committed as one SQLite transaction.
      const result=tx(()=>{
        const receipt=q("SELECT * FROM agent_request_receipts WHERE tool_name=? AND request_id=?")
          .get('confirm_photo_meal',a.requestId);
        if(receipt)throw new ToolError("requestId 已用于其他照片草稿");
        ensureLedger(draft.date);
        const ids=[];
        const insert=q(`INSERT INTO meal_logs(id,date,slot,name,weight_g,p,c,f,created_at,source_kind,source_ref,portion_source)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
        for(const r of rows){
          const id='m_'+randomUUID(); ids.push(id);
          insert.run(id,draft.date,draft.slot,r.name,r.w,r.p,r.c,r.f,nowIso(),'agent_photo_confirmed',draft.id,r.portionSource);
        }
        recalcIntake(draft.date);
        const result={ok:true,date:draft.date,mealSlot:draft.slot,draftId:draft.id,mealIds:ids,items:rows,
          excludedItems:excluded,partial:excluded.length>0||!!JSON.parse(draft.compiled_estimate_json??'null')?.hiddenOrUnquantified?.length,
          intakeComplete:false,photoStored:false};
        q("INSERT INTO agent_request_receipts(tool_name,request_id,payload_hash,result_json,created_at) VALUES (?,?,?,?,?)")
          .run('confirm_photo_meal',a.requestId,payloadHash,JSON.stringify(result),nowIso());
        q("UPDATE photo_meal_drafts SET status='logged',confirmed_at=?,commit_request_id=?,committed_result_json=?,confirmation_evidence_json=? WHERE id=?")
          .run(nowIso(),a.requestId,JSON.stringify(result),JSON.stringify(a.confirmationEvidence),draft.id);
        return result;
      });
      return {result,summary:`用户确认照片餐食 ${draft.id}，记录 ${rows.length} 个候选，${excluded.length} 个排除`};
    },
    discard_photo_meal(a) {
      const d=q("SELECT * FROM photo_meal_drafts WHERE id=?").get(a.draftId);
      if(!d)throw new ToolError("找不到照片草稿");
      if(d.status==='logged')throw new ToolError("已入账的餐食不能通过取消草稿删除");
      q("UPDATE photo_meal_drafts SET status='discarded' WHERE id=?").run(a.draftId);
      return {result:{ok:true,draftId:a.draftId,status:'discarded'},summary:null};
    },
    get_agent_context() {
      const s=buildSnapshot();
      const templates=q("SELECT id,name,source_slot FROM meal_templates ORDER BY created_at DESC,id LIMIT 10").all();
      return {result:{
        ok:true,date:s.date,timeZone:s.timeZone,
        carbCyclingEnabled:s.carbCyclingEnabled,planMode:s.planMode,
        carbLevel:s.today.carb_level,workoutFocus:s.today.workout_focus,
        target:{...s.targets},
        consumed:{kcal:s.today.intake_kcal,p:s.today.p_g,c:s.today.c_g,f:s.today.f_g},
        remaining:{kcal:s.targets.kcal-s.today.intake_kcal,p:round1(s.targets.p-s.today.p_g),c:round1(s.targets.c-s.today.c_g),f:round1(s.targets.f-s.today.f_g)},
        intakeComplete:!!s.today.intake_complete,
        recentMeals:s.meals.slice(-12).map(m=>({id:m.id,revision:m.revision,slot:m.slot,name:m.name,weight_g:m.weight_g,p:m.p,c:m.c,f:m.f})),
        templates, pendingPhotoDrafts:q("SELECT id,date,slot,status FROM photo_meal_drafts WHERE status='open' ORDER BY created_at DESC LIMIT 5").all(), nutritionWarnings:s.nutritionWarnings,
        agentGuidance:"确认食物、份量及日期后记账；不要将未知摄入记为零；修改餐食将取消全天已完整标记。"
      },summary:null};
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
          && !String(source).startsWith("HEALTH_WEBHOOK"))
        throw new ToolError("睡眠只接受 statebar 鉴权后的同步，不能由对话直接写入。用户说的睡眠请写进状态块（sleep_episode），由 statebar 核对后同步过来。");
      if (a.hrvMs != null && !a.hrvMetric) throw new ToolError("提供 hrvMs 时必须声明 hrvMetric: SDNN 或 RMSSD");
      if (a.measuredAt && Date.parse(a.measuredAt) > now().getTime() + 5*60_000) throw new ToolError("测量时间不能位于未来");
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
              || previous.measured_at !== (a.measuredAt ?? null) || previous.ledger_date !== t)
              throw new ToolError("sourceEventId 已用于不同的健康数据，请使用新的事件 ID");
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
          Object.assign(out, { scaleWeightKg: a.scaleWeightKg, dewateredWeightKg: a.scaleWeightKg,
            waterShiftKg: 0, ewmaWeightKg: r.ewma_weight_kg });
          parts.push(`实测体重 ${a.scaleWeightKg}kg；原始体重 EWMA ${r.ewma_weight_kg}kg（未进行假设糖原扣水）`);
        }
        const set = (col, v) => { if (v != null) q(`UPDATE daily_ledger SET ${col} = ? WHERE date = ?`).run(v, t); };
        set("hrv_ms", a.hrvMs);set("hrv_metric",a.hrvMetric);
        set("rhr_bpm", a.rhrBpm);set("sleep_hours", a.sleepHours);
        set("deep_sleep_pct", a.deepSleepPct);set("steps", a.steps);set("active_kcal", a.activeKcal);
        if (a.hrvMs != null || a.rhrBpm != null || a.sleepHours != null) {
          const r=getRow(t), p=getProfile();
          if (r.hrv_ms != null && r.rhr_bpm != null && r.sleep_hours != null && r.hrv_metric === "RMSSD") {
            // This is an unvalidated flag, NOT evidence to rewrite nutrition or prescribe supplements.
            const x=readinessScore({ hrv:r.hrv_ms,rhr:r.rhr_bpm,sleep:r.sleep_hours,hrvBaseline:p.hrv_baseline,rhrBaseline:p.rhr_baseline });
            q("UPDATE daily_ledger SET readiness_score = ?, cns_status = ? WHERE date = ?").run(x.score,x.status,t);
            out.readinessScore=x.score;out.cnsStatus=x.status;
            parts.push(`恢复参考指数 ${x.score}/100 (${x.status})；需人工评估，未自动变更饮食或训练`);
          } else if (r.hrv_ms != null && r.hrv_metric === "SDNN") {
            q("UPDATE daily_ledger SET readiness_score = NULL, cns_status = NULL WHERE date = ?").run(t);
            parts.push("SDNN 与当前 RMSSD 基线不可直接比较，恢复指数未计算");
          }
        }
      });
      if (out.duplicate) return { result:{ok:true,duplicate:true,ledgerDate:t,...(out.legacyUnverified?{legacyUnverified:true}:{})},summary:null };
      out.carbLevel=getRow(t).carb_level;
      return { result:out,summary:parts.join("；") || "健康数据已记录" };
    },

    calibrate_metabolic_tdee(a) {
      const cal = computeCalibration(a.windowDays ?? 14);
      if (!cal.ok) return { result: cal, summary: `TDEE 暂不调整：${cal.reason}` };
      if (!a.apply) return { result: { ...cal, previewOnly: true }, summary: null };
      if (cal.reusedEvidence) return { result: { ...cal, appliedDeltaKcal:0, reason:"没有新增独立的称重证据；禁止重复校准" }, summary: null };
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
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(nowIso(), today(),cal.windowDays,
          cal.expectedDeltaKg,cal.actualEwmaDeltaKg,cal.rawDriftKcal,cal.appliedDeltaKcal,cal.oldTdee,
          cal.newTdee,cal.diagnosticNote,cal.evidenceHash,cal.lastObservationDate);
      });
      return { result:cal, summary:`TDEE 人工确认估计更新：${cal.oldTdee} → ${cal.newTdee} kcal` };
    },

    mark_intake_complete(a) {
      const date = a.date ?? today();
      if (date > today()) throw new ToolError("未来日期不能标记完整");
      ensureLedger(date);
      q("UPDATE daily_ledger SET intake_complete = ? WHERE date = ?").run(a.complete?1:0,date);
      return { result:{ok:true,date,complete:a.complete},summary:`${date} 日饮食记录标记为${a.complete?"完整":"未完成"}` };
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
    },

    log_estimated_meal(a) {
      // Low-friction path: user's request to LOG authorizes an explicitly estimated entry.
      // No extra confirmation turn. Provenance remains visible and corrections are audited.
      const date=a.date??today();
      const rows=a.items.map(it=>{
        let macros;
        if(it.foodId){
          const food=q("SELECT id,name,p,c,f,kcal FROM foods WHERE id=?").get(it.foodId);
          if(!food)throw new ToolError("没有匹配的食材库 ID");
          if(it.p!=null||it.c!=null||it.f!=null)throw new ToolError("匹配食材库时不要混入独立估算营养值");
          macros=portionOf(food,it.weightGrams);
        }else{
          if([it.p,it.c,it.f].some(x=>x==null))throw new ToolError("无 foodId 时需要完整的估算 p/c/f");
          macros={p:it.p,c:it.c,f:it.f};
        }
        return {name:it.name,w:it.weightGrams,...macros,
          sourceKind:'agent_text_estimate',
          portionSource:'user_estimate'};
      });
      const result=commitMeal({toolName:"log_estimated_meal",requestId:a.requestId,payload:a,date,slot:a.mealSlot,rows});
      return {result:{...result,estimated:true,provenance:a.source,editable:true},
        summary:result.duplicate?null:`估算记账 ${date}【${a.mealSlot}】共 ${rows.length} 项，可纠错`};
    },

    log_meal_items(a) {
      const date=a.date??today();
      const rows=a.items.map((it)=>{
        if (it.foodId) {
          const food=q("SELECT * FROM foods WHERE id = ?").get(it.foodId);
          if (!food) throw new ToolError(`食材库里没有 ${it.foodId}`);
          return {name:it.name||food.name,w:it.weightGrams,...portionOf(food,it.weightGrams)};
        }
        if (!it.name || it.p==null || it.c==null || it.f==null) throw new ToolError("没有 foodId 的条目必须给 name、p、c、f");
        return {name:it.name,w:it.weightGrams,p:it.p,c:it.c,f:it.f};
      });
      const result=commitMeal({toolName:"log_meal_items",requestId:a.requestId,payload:a,date,slot:a.mealSlot,rows});
      return {result,summary:result.duplicate?null:`记录 ${date}【${a.mealSlot}】${rows.map(r=>`${r.name}(${r.w}g)`).join(" + ")}`};
    },

    search_foods(a) {
      const escaped=a.query.trim().replace(/[\\%_]/g,ch=>"\\"+ch);
      const rows=q(`SELECT f.id,f.name,f.p,f.c,f.f,f.kcal,l.brand,l.unit,l.net_amount,l.basis,l.barcode,l.aliases_json,l.pieces FROM foods f
        LEFT JOIN food_labels l ON l.food_id=f.id
        WHERE f.name LIKE ? ESCAPE '\\' OR l.aliases_json LIKE ? ESCAPE '\\'
        ORDER BY CASE WHEN f.name LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END, f.name LIMIT ?`)
        .all(`%${escaped}%`,`%${escaped}%`,`${escaped}%`,a.limit).map(foodRow);
      return {result:{ok:true,query:a.query,foods:rows},summary:null};
    },

    get_meal_history(a) {
      const date=a.date??today();
      if (date>today()) throw new ToolError("不能查询未来业务日期");
      const ledger=getRow(date)??null;
      const rows=q("SELECT id,slot,name,weight_g,p,c,f,kcal,created_at,source_kind,source_ref,portion_source,revision FROM meal_logs WHERE date=? ORDER BY created_at,id").all(date)
        .map(r=>({...r,kcal:Math.round(r.kcal??kcalOf(r.p,r.c,r.f))}));
      return {result:{ok:true,date,intakeComplete:!!ledger?.intake_complete,intakeKcal:ledger?.intake_kcal??0,proteinG:ledger?.p_g??0,carbG:ledger?.c_g??0,fatG:ledger?.f_g??0,meals:rows},summary:null};
    },

    save_meal_template(a) {
      const date=a.date??today();
      if (date>today()) throw new ToolError("不能从未来日期保存模板");
      const meals=q("SELECT name,weight_g,p,c,f,kcal FROM meal_logs WHERE date=? AND slot=? ORDER BY created_at,id").all(date,a.mealSlot);
      if (!meals.length) throw new ToolError("该日期/餐次没有食物记录，无法保存模板");
      const id="tmpl_"+randomUUID();
      tx(()=>{
        q("INSERT INTO meal_templates(id,name,source_date,source_slot,created_at) VALUES (?,?,?,?,?)").run(id,a.name,date,a.mealSlot,nowIso());
        const ins=q("INSERT INTO meal_template_items(template_id,position,name,weight_g,p,c,f,kcal) VALUES (?,?,?,?,?,?,?,?)");
        meals.forEach((r,i)=>ins.run(id,i,r.name,r.weight_g,r.p,r.c,r.f,r.kcal??null));
      });
      return {result:{ok:true,templateId:id,name:a.name,sourceDate:date,mealSlot:a.mealSlot,items:meals},summary:`模板「${a.name}」保存于 ${date} ${a.mealSlot}`};
    },

    list_meal_templates(a) {
      const escaped=a.query.trim().replace(/[\\%_]/g,ch=>"\\"+ch);
      const list=q("SELECT * FROM meal_templates WHERE name LIKE ? ESCAPE '\\' ORDER BY created_at DESC,id LIMIT ?").all(`%${escaped}%`,a.limit);
      const sel=q("SELECT name,weight_g,p,c,f FROM meal_template_items WHERE template_id=? ORDER BY position");
      return {result:{ok:true,templates:list.map(t=>({...t,items:sel.all(t.id)}))},summary:null};
    },

    log_meal_template(a) {
      const template=q("SELECT * FROM meal_templates WHERE id=?").get(a.templateId);
      if (!template) throw new ToolError("不存在该餐食模板");
      const rows=q("SELECT * FROM meal_template_items WHERE template_id=? ORDER BY position").all(template.id);
      if (!rows.length) throw new ToolError("餐食模板为空");
      const resolved=rows.map(r=>({name:r.name,w:round1(r.weight_g*a.multiplier),p:round1(r.p*a.multiplier),c:round1(r.c*a.multiplier),f:round1(r.f*a.multiplier),
        kcal:r.kcal==null?null:round1(r.kcal*a.multiplier)}));
      const date=a.date??today(),slot=a.mealSlot??template.source_slot;
      const result=commitMeal({toolName:"log_meal_template",requestId:a.requestId,payload:a,date,slot,rows:resolved});
      return {result:{...result,templateId:template.id,templateName:template.name},summary:result.duplicate?null:`复用餐食「${template.name}」到 ${date} ${slot}`};
    },

    export_nutrition_data(a) {
      if(a.fromDate>a.toDate)throw new ToolError("fromDate 不能晚于 toDate");
      if(a.toDate>today())throw new ToolError("不能导出未来日期");
      const days=Math.round((new Date(a.toDate+"T12:00:00Z")-new Date(a.fromDate+"T12:00:00Z"))/86400000)+1;
      if(days>90)throw new ToolError("一次最多导出90天，请拆分日期区间");
      const ledger=q("SELECT * FROM daily_ledger WHERE date BETWEEN ? AND ? ORDER BY date").all(a.fromDate,a.toDate);
      const meals=q("SELECT * FROM meal_logs WHERE date BETWEEN ? AND ? ORDER BY date,slot,created_at,id").all(a.fromDate,a.toDate);
      return {result:{ok:true,formatVersion:1,fromDate:a.fromDate,toDate:a.toDate,timeZone,ledger,meals,exportedAt:nowIso()},summary:null};
    },

    update_meal_item(a, source) {
      const payloadHash=createHash("sha256").update(JSON.stringify(a)).digest("hex");
      const result=tx(()=>{
        const receipt=q("SELECT * FROM agent_request_receipts WHERE tool_name=? AND request_id=?")
          .get("update_meal_item",a.requestId);
        if(receipt){
          if(receipt.payload_hash!==payloadHash)throw new ToolError("requestId 已用于不同的修改内容");
          return {...JSON.parse(receipt.result_json),duplicate:true};
        }
        const before=q("SELECT * FROM meal_logs WHERE id=?").get(a.mealId);
        if(!before)throw new ToolError("未找到需要修改的餐食");
        const expected=a.expectedRevision??before.revision;
        if(before.revision!==expected)throw new ToolError("餐食版本已变化；请重新读取历史后再修改");
        const nutrients=[a.p,a.c,a.f];
        const hasAny=nutrients.some(x=>x!==undefined),hasAll=nutrients.every(x=>x!==undefined);
        if(hasAny && !hasAll)throw new ToolError("必须同时提供 p、c、f");
        if(a.foodId && hasAny)throw new ToolError("foodId 与显式营养值不能同时指定");
        let name=a.name??before.name, p,c,f,kcal=null;
        if(a.foodId){
          const food=q("SELECT * FROM foods WHERE id=?").get(a.foodId);
          if(!food)throw new ToolError("食材库没有指定食物");
          name=a.name??food.name;
          ({p,c,f,kcal}=portionOf(food,a.weightGrams));
        }else if(hasAll){
          // Without a stated source these are estimates, as with log_estimated_meal.
          p=a.p;c=a.c;f=a.f;
        }else{
          if(a.nutritionSource)throw new ToolError("没有新营养值时不能指定新的营养来源");
          // Recalculate from stored snapshot, not mutable food catalog.
          const factor=a.weightGrams/before.weight_g;
          p=round1(before.p*factor);c=round1(before.c*factor);f=round1(before.f*factor);
          kcal=before.kcal==null?null:round1(before.kcal*factor);
        }
        if(p+c+f>a.weightGrams*1.001)throw new ToolError("营养素总质量不能超过食物份量");
        const nowValue=nowIso();
        const change=q(`UPDATE meal_logs SET name=?,weight_g=?,p=?,c=?,f=?,kcal=?,
          portion_source=COALESCE(?,portion_source),revision=revision+1 WHERE id=? AND revision=?`)
          .run(name,a.weightGrams,p,c,f,kcal??null,a.portionSource??null,a.mealId,expected);
        if(change.changes!==1)throw new ToolError("餐食版本冲突");
        const after=q("SELECT * FROM meal_logs WHERE id=?").get(a.mealId);
        q("INSERT INTO meal_corrections(id,meal_id,request_id,changed_at,actor,before_json,after_json) VALUES (?,?,?,?,?,?,?)")
          .run("edit_"+randomUUID(),a.mealId,a.requestId,nowValue,source??"MCP_AGENT",JSON.stringify(before),JSON.stringify(after));
        recalcIntake(before.date);
        const result={ok:true,mealId:a.mealId,date:before.date,before:{revision:before.revision,weightGrams:before.weight_g,p:before.p,c:before.c,f:before.f},
          after:{revision:after.revision,weightGrams:after.weight_g,p:after.p,c:after.c,f:after.f},
          dayIntakeKcal:getRow(before.date).intake_kcal,intakeComplete:false};
        q("INSERT INTO agent_request_receipts(tool_name,request_id,payload_hash,result_json,created_at) VALUES (?,?,?,?,?)")
          .run("update_meal_item",a.requestId,payloadHash,JSON.stringify(result),nowValue);
        return result;
      });
      return {result,summary:result.duplicate?null:`修正餐食 ${a.mealId}：${result.before.weightGrams}g → ${result.after.weightGrams}g`};
    },

    correct_recent_meal(a,source) {
      // One Agent operation instead of forcing the user to find an internal meal ID/revision.
      // Reuses the existing audited, optimistic-concurrency correction; ambiguity blocks writes.
      const receipt=q("SELECT result_json FROM agent_request_receipts WHERE tool_name='update_meal_item' AND request_id=?").get(a.requestId);
      if(receipt){
        const prior=JSON.parse(receipt.result_json);
        const existing=q("SELECT id,name,slot,date FROM meal_logs WHERE id=?").get(prior.mealId);
        if(!existing||prior.after.weightGrams!==a.weightGrams||
           !existing.name.toLowerCase().includes(a.foodName.trim().toLowerCase())||
           (a.date&&existing.date!==a.date)||(a.mealSlot&&existing.slot!==a.mealSlot))
          throw new ToolError("requestId 已用于不同的餐食更正");
        return tools.update_meal_item({mealId:prior.mealId,expectedRevision:prior.before.revision,
          weightGrams:a.weightGrams,requestId:a.requestId,portionSource:"user_estimate"},source);
      }
      const days=a.date?[a.date]:[today(),offsetDateStr(today(),-1)];
      let matches=[];
      for(const date of days){
        if(date>today())throw new ToolError("不能修改未来餐食");
        const candidates=q("SELECT id,name,slot,date,revision FROM meal_logs WHERE date=? ORDER BY created_at DESC,id DESC").all(date);
        matches=candidates.filter(x=>x.name.toLowerCase().includes(a.foodName.toLowerCase())&&(!a.mealSlot||x.slot===a.mealSlot));
        if(matches.length)break; // Prefer today; yesterday only if none today.
      }
      if(!matches.length)throw new ToolError("最近两天没有匹配的餐食；请确认名称或日期");
      if(matches.length!==1)throw new ToolError("找到多条同名餐食；请补充日期/餐次，避免改错");
      return tools.update_meal_item({mealId:matches[0].id,expectedRevision:matches[0].revision,
        weightGrams:a.weightGrams,requestId:a.requestId,portionSource:"user_estimate"},source);
    },

    get_meal_corrections(a) {
      const entries=q("SELECT id,meal_id,request_id,changed_at,actor,before_json,after_json FROM meal_corrections WHERE meal_id=? ORDER BY changed_at,id").all(a.mealId);
      return {result:{ok:true,mealId:a.mealId,corrections:entries.map(e=>({id:e.id,changedAt:e.changed_at,actor:e.actor,before:JSON.parse(e.before_json),after:JSON.parse(e.after_json)}))},summary:null};
    },

    delete_meal_item(a) {
      const m = q("SELECT * FROM meal_logs WHERE id = ?").get(a.mealId);
      if (!m) throw new ToolError(`没有膳食记录 ${a.mealId}`);
      tx(() => {
        q("DELETE FROM meal_logs WHERE id = ?").run(a.mealId);
        recalcIntake(m.date);
      });
      return { result: { ok: true }, summary: `删除膳食：${m.name}(${m.weight_g}g)` };
    },

    add_food_to_library(a) {
      if (a.p + a.c + a.f > 100.01) throw new ToolError("每 100g 食物的蛋白质、碳水和脂肪合计不能大于 100g");
      const id = "custom_" + randomUUID();
      q("INSERT INTO foods (id, name, p, c, f, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, a.name, a.p, a.c, a.f, nowIso());
      return { result: { ok: true, foodId: id }, summary: `食材库新增：${a.name} (每100g P${a.p} C${a.c} F${a.f})` };
    },

    add_label_food(a, source) {
      if ((a.energyKj == null) === (a.energyKcal == null)) throw new ToolError("energyKj 和 energyKcal 给一个：标签写 kJ 就用 energyKj");
      if (a.basis === "perServing" && !a.servingAmount) throw new ToolError("每份营养表要给 servingAmount（每份多少 g 或 mL），否则没法折算");
      const k = a.basis === "perServing" ? 100 / a.servingAmount : 1;
      const per = { p: round1(a.p * k), c: round1(a.c * k), f: round1(a.f * k) };
      const kcal = round1((a.energyKj != null ? a.energyKj / 4.184 : a.energyKcal) * k);
      if (per.p + per.c + per.f > 100.01) throw new ToolError("折成每 100 后蛋白质、碳水、脂肪合计超过 100，营养表或每份规格看错了");
      if (kcal > 900) throw new ToolError("折成每 100 后超过 900 kcal，能量单位或基准看错了");
      const fromMacros = kcalOf(per.p, per.c, per.f);
      // Only catches a misread (kcal typed as kJ, per-serving read as per-100), not ordinary label rounding.
      if (fromMacros >= 30 && (kcal < fromMacros * 0.6 || kcal > fromMacros * 1.6))
        throw new ToolError(`标签能量 ${Math.round(kcal)} kcal 和三大营养素算出的 ${fromMacros} kcal 差太多，可能把 kcal 当成 kJ 或看错了基准；重新看一下标签`);
      const key = (x) => (x ?? "").replace(/\s+/g, "").toLowerCase();
      const out = withReceipt("add_label_food", a.requestId, a, () => {
        const labels = q("SELECT l.*,f.name FROM food_labels l JOIN foods f ON f.id=l.food_id").all();
        const same = labels.find((l) => a.barcode && l.barcode === a.barcode)
          ?? labels.find((l) => key(l.brand) === key(a.brand) && key(l.product) === key(a.name) && key(l.variant) === key(a.variant)
            && l.unit === a.unit && (l.net_amount ?? null) === (a.netAmount ?? null));
        if (same) return { ok: true, added: false, reason: "duplicate", existing: foodRow(q(`SELECT f.*,l.brand,l.unit,l.net_amount,l.basis,l.barcode,l.aliases_json,l.pieces
          FROM foods f JOIN food_labels l ON l.food_id=f.id WHERE f.id=?`).get(same.food_id)), instruction: "库里已有这一款，直接用它的 foodId。" };
        const otherSpecs = labels.filter((l) => key(l.brand) === key(a.brand) && key(l.product) === key(a.name))
          .map((l) => ({ foodId: l.food_id, name: l.name }));
        const net = a.netAmount ? ` ${a.netAmount}${a.unit === "ml" ? "mL" : "g"}` : "";
        const display = `${a.brand}${a.name}${a.variant ? " " + a.variant : ""}${net}`;
        const id = "label_" + randomUUID(), at = nowIso();
        q("INSERT INTO foods (id, name, p, c, f, kcal, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, display, per.p, per.c, per.f, kcal, at);
        if (a.pieces && !a.netAmount) throw new ToolError("给了 pieces（几个装）就要给 netAmount（整包净含量），否则算不出一个多重");
        q(`INSERT INTO food_labels (food_id,brand,product,variant,aliases_json,unit,net_amount,basis,serving_amount,energy_kj,energy_kcal,barcode,source,created_at,pieces)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, a.brand, a.name, a.variant, JSON.stringify(a.aliases), a.unit, a.netAmount ?? null, a.basis,
          a.servingAmount ?? null, a.energyKj ?? null, a.energyKcal ?? null, a.barcode ?? null, a.source, at, a.pieces ?? null);
        journal(source, "add_label_food", { foodId: id, ...a }, `录入包装食品：${display}（每100${a.unit} ${Math.round(kcal)} kcal）`);
        return { ok: true, added: true, food: foodRow({ id, name: display, ...per, kcal, brand: a.brand, unit: a.unit, net_amount: a.netAmount ?? null,
          basis: a.basis, barcode: a.barcode ?? null, aliases_json: JSON.stringify(a.aliases), pieces: a.pieces ?? null }), otherSpecs };
      });
      return { result: out, summary: null };
    },

    add_checked_food(a, source) {
      if (a.p + a.c + a.f > 100.01) throw new ToolError("每 100g 食物的蛋白质、碳水和脂肪合计不能大于 100g");
      if (kcalOf(a.p, a.c, a.f) > 900) throw new ToolError("每 100g 热量超过 900 kcal，数值不合理");
      if (/[·]/.test(a.name)) throw new ToolError("name 只写食材名，来源放 source");
      const actor = process.env.NUTRITION_AGENT_ACTOR || source;
      const out = withReceipt("add_checked_food", a.requestId, a, () => {
        const mine = foodVariants([a.name, ...a.aliases].join("/"));
        if (!mine.length) throw new ToolError("食材名无效");
        const extraAliases = new Map(q("SELECT food_id,aliases_json,state FROM food_additions").all()
          .map((r) => [r.food_id, { aliases: JSON.parse(r.aliases_json), state: r.state }]));
        const candidates = [];
        let duplicate = null;
        for (const food of q("SELECT id,name,p,c,f FROM foods").all()) {
          const meta = extraAliases.get(food.id);
          const theirs = foodVariants([food.name, ...(meta?.aliases ?? [])].join("/"));
          const match = compareFoodNames(mine, theirs);
          if (!match) continue;
          const state = meta?.state ?? foodStateOf(food.name);
          const c = { foodId: food.id, name: food.name, p: food.p, c: food.c, f: food.f, state, match };
          if (match === "same" && (state === a.state || (state === "unknown" && a.state !== "raw" && a.state !== "cooked"))) duplicate = c;
          candidates.push(c);
        }
        if (duplicate) return { ok: false, added: false, reason: "duplicate", existing: duplicate, candidates: candidates.slice(0, 10),
          instruction: "库里已有同名同状态的条目，直接用这个 foodId，不能再新增。" };
        const unreviewed = candidates.filter((c) => !a.reviewedCandidateIds.includes(c.foodId));
        if (candidates.length && (!a.confirmDistinct || unreviewed.length)) {
          return { ok: false, added: false, reason: "similar_foods_found", candidates: candidates.slice(0, 10),
            instruction: "先看这些候选：是同一种就直接用它的 foodId。只有确认都不是同一种食材（不同食物或不同生熟状态），才把全部候选 foodId 放进 reviewedCandidateIds 并加 confirmDistinct:true 重新提交（换新 requestId）。" };
        }
        const day = today();
        const used = q("SELECT COUNT(*) AS n FROM food_additions WHERE local_date=? AND actor=?").get(day, actor).n;
        if (used >= FOOD_ADD_DAILY_LIMIT) throw new ToolError(`今天已新增 ${used} 条食材，达到每日上限 ${FOOD_ADD_DAILY_LIMIT}；明天再加或请管理员处理`);
        const stateLabel = { raw: "生重", cooked: "熟", as_sold: "按售卖形态" }[a.state];
        const display = `${a.name}${a.aliases.length ? "/" + a.aliases.join("/") : ""}(${stateLabel}) · ${a.source.slice(0, 40)}`;
        const id = "custom_" + randomUUID();
        q("INSERT INTO foods (id, name, p, c, f, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, display, a.p, a.c, a.f, nowIso());
        q(`INSERT INTO food_additions(food_id,local_date,actor,state,source,aliases_json,candidates_json,request_id,created_at)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(id, day, actor, a.state, a.source, JSON.stringify(a.aliases),
          JSON.stringify(candidates.map((c) => c.foodId)), a.requestId, nowIso());
        journal(actor, "add_checked_food", { foodId: id, ...a }, `受控新增食材：${display} (每100g P${a.p} C${a.c} F${a.f})，复核候选 ${candidates.length} 条`);
        return { ok: true, added: true, foodId: id, name: display, per100g: { kcal: kcalOf(a.p, a.c, a.f), p: a.p, c: a.c, f: a.f },
          state: a.state, reviewedCandidates: candidates.map((c) => c.foodId), dailyUsed: used + 1, dailyLimit: FOOD_ADD_DAILY_LIMIT };
      });
      return { result: out, summary: null };
    },

    save_recipe(a) {
      const foods=a.items.map(it=>{
        const food=q("SELECT id,name FROM foods WHERE id=?").get(it.foodId);
        if(!food)throw new ToolError(`食材库没有 ${it.foodId}；先用 foods 查到真实 ID，查不到再请管理员入库`);
        return {foodId:food.id,name:it.name||food.name,w:round1(it.weightGrams)};
      });
      const out=withReceipt("save_recipe",a.requestId,a,()=>{
        const at=nowIso();
        let id=a.recipeId;
        if(id){
          if(!q("SELECT id FROM recipes WHERE id=?").get(id))throw new ToolError("不存在该菜谱");
          q("UPDATE recipes SET name=?,servings=?,steps_json=?,note=?,updated_at=? WHERE id=?")
            .run(a.name,a.servings,a.steps?JSON.stringify(a.steps):null,a.note??null,at,id);
          q("DELETE FROM recipe_items WHERE recipe_id=?").run(id);
        }else{
          id="rcp_"+randomUUID();
          q("INSERT INTO recipes(id,name,servings,steps_json,note,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
            .run(id,a.name,a.servings,a.steps?JSON.stringify(a.steps):null,a.note??null,at,at);
        }
        const ins=q("INSERT INTO recipe_items(recipe_id,position,food_id,name,weight_g) VALUES (?,?,?,?,?)");
        foods.forEach((f,i)=>ins.run(id,i,f.foodId,f.name,f.w));
        return {ok:true,updated:!!a.recipeId,recipe:recipeView(id)};
      });
      return {result:out,summary:out.duplicate?null:`菜谱「${a.name}」${a.recipeId?"已修改":"已保存"}（${a.servings} 份）`};
    },

    list_recipes(a) {
      if(a.recipeId){
        if(!q("SELECT id FROM recipes WHERE id=?").get(a.recipeId))throw new ToolError("不存在该菜谱");
        return {result:{ok:true,recipe:recipeView(a.recipeId)},summary:null};
      }
      const escaped=a.query.trim().replace(/[\\%_]/g,ch=>"\\"+ch);
      const ids=q("SELECT id FROM recipes WHERE name LIKE ? ESCAPE '\\' ORDER BY updated_at DESC,id LIMIT ?").all(`%${escaped}%`,a.limit);
      return {result:{ok:true,recipes:ids.map(({id})=>{
        const r=recipeView(id);
        return {recipeId:r.recipeId,name:r.name,servings:r.servings,perServing:r.perServing,
          ingredients:r.items.map(i=>`${i.name} ${i.weightGrams}g`)};
      })},summary:null};
    },

    set_meal_plan(a) {
      checkPlanDate(a.date);
      const recipe=q("SELECT id,name FROM recipes WHERE id=?").get(a.recipeId);
      if(!recipe)throw new ToolError("不存在该菜谱");
      const out=withReceipt("set_meal_plan",a.requestId,a,()=>{
        let removed=0;
        if(a.replace)removed=Number(q("DELETE FROM meal_plan_entries WHERE date=? AND slot=? AND logged_at IS NULL").run(a.date,a.mealSlot).changes);
        const id="plan_"+randomUUID();
        q("INSERT INTO meal_plan_entries(id,date,slot,recipe_id,servings,note,created_at) VALUES (?,?,?,?,?,?,?)")
          .run(id,a.date,a.mealSlot,a.recipeId,a.servings,a.note??null,nowIso());
        return {ok:true,entryId:id,replacedEntries:removed,day:planDay(a.date)};
      });
      return {result:out,summary:out.duplicate?null:`计划 ${a.date}【${a.mealSlot}】${recipe.name} × ${a.servings} 份`};
    },

    remove_plan_entry(a) {
      const e=q("SELECT * FROM meal_plan_entries WHERE id=?").get(a.entryId);
      if(!e)throw new ToolError("找不到该计划项");
      if(e.logged_at)throw new ToolError("该计划项已记入账本；改账本请用纠错，不能删计划来删记录");
      q("DELETE FROM meal_plan_entries WHERE id=?").run(a.entryId);
      return {result:{ok:true,entryId:a.entryId,removed:true,day:planDay(e.date)},summary:`删除计划项 ${e.date}【${e.slot}】`};
    },

    get_meal_plan(a) {
      const dates=planRange(a);
      return {result:{ok:true,fromDate:dates[0],toDate:dates.at(-1),days:dates.map(planDay),
        note:"营养按食材库当前数值与菜谱克数计算，是估计值；目标：今天按当日档位，其余日期按周模板档位。"},summary:null};
    },

    get_shopping_list(a) {
      const dates=planRange(a);
      const rows=q(`SELECT e.id AS entry_id,e.date,e.slot,e.servings AS eat,r.id AS recipe_id,r.name AS recipe_name,r.servings,
          i.food_id,i.name,i.weight_g,f.name AS food_name
        FROM meal_plan_entries e JOIN recipes r ON r.id=e.recipe_id JOIN recipe_items i ON i.recipe_id=r.id
        JOIN foods f ON f.id=i.food_id
        WHERE e.date BETWEEN ? AND ? ${a.includeLogged?"":"AND e.logged_at IS NULL"} ORDER BY e.date,i.position`).all(dates[0],dates.at(-1));
      const merged=new Map(), entries=new Set();
      for(const r of rows){
        entries.add(r.entry_id);
        const g=r.weight_g/r.servings*r.eat;
        const m=merged.get(r.food_id)??{foodId:r.food_id,name:r.food_name,totalGrams:0,usedIn:new Set()};
        m.totalGrams+=g; m.usedIn.add(r.recipe_name); merged.set(r.food_id,m);
      }
      const items=[...merged.values()].map(m=>({foodId:m.foodId,name:m.name,totalGrams:Math.round(m.totalGrams),
        usedIn:[...m.usedIn],libraryWeightIsCooked:/熟|cooked/i.test(m.name)})).sort((x,y)=>y.totalGrams-x.totalGrams);
      return {result:{ok:true,fromDate:dates[0],toDate:dates.at(-1),planEntries:entries.size,items,
        note:"按食材库条目合并；克数是菜谱里写的重量。libraryWeightIsCooked=true 的条目是熟重，采购需按生重换算（如米饭熟重约为生米 2.2–2.5 倍，为估计值）。调味料若未写进菜谱则不在清单内。"},summary:null};
    },

    log_plan_entry(a) {
      const e=q("SELECT * FROM meal_plan_entries WHERE id=?").get(a.entryId);
      if(!e)throw new ToolError("找不到该计划项");
      if(e.logged_at && e.logged_request_id!==a.requestId)throw new ToolError("该计划项已经记入账本，不能重复入账");
      const recipe=q("SELECT * FROM recipes WHERE id=?").get(e.recipe_id);
      const servings=a.servings??e.servings;
      const items=q(`SELECT i.*,f.p,f.c,f.f,f.kcal FROM recipe_items i JOIN foods f ON f.id=i.food_id WHERE i.recipe_id=? ORDER BY position`).all(recipe.id);
      if(!items.length)throw new ToolError("菜谱没有原料");
      const rows=items.map(i=>{
        const w=round1(i.weight_g/recipe.servings*servings);
        return {name:i.name,w,...portionOf(i,w),
          sourceKind:"recipe_plan",sourceRef:`${e.id}|${recipe.id}`,portionSource:"recipe_per_serving"};
      });
      const result=commitMeal({toolName:"log_plan_entry",requestId:a.requestId,payload:a,date:e.date,slot:e.slot,rows,
        beforeCommit:()=>{
          if(q("SELECT logged_at FROM meal_plan_entries WHERE id=?").get(e.id).logged_at)throw new ToolError("该计划项已经记入账本，不能重复入账");
        },
        afterInsert:(ids)=>q("UPDATE meal_plan_entries SET logged_at=?,logged_request_id=?,logged_meal_ids_json=? WHERE id=?")
          .run(nowIso(),a.requestId,JSON.stringify(ids),e.id)});
      return {result:{...result,entryId:e.id,recipeId:recipe.id,recipeName:recipe.name,servings,estimated:true,editable:true},
        summary:result.duplicate?null:`按计划记账 ${e.date}【${e.slot}】${recipe.name} × ${servings} 份（拆 ${rows.length} 项原料）`};
    },

    manage_supplement_plan(a) {
      const norm = (x) => String(x ?? "").trim().toLowerCase();
      const parseAliases = (s) => { try { return JSON.parse(s || "[]"); } catch { return []; } };
      const listActive = () => q("SELECT * FROM supplements WHERE active = 1 ORDER BY sort, name").all().map((s) => ({
        id: s.id, name: s.name, dose: s.dose, timing: s.timing, activeOnRest: !!s.active_on_rest,
        aliases: parseAliases(s.aliases_json), medicationId: s.medication_id ?? null
      }));
      const upsertOne = (item, sortOverride) => {
        const all = q("SELECT * FROM supplements").all();
        const prev = item.id ? all.find((x) => x.id === item.id)
          : all.find((x) => norm(x.name) === norm(item.name));
        const id = prev?.id ?? item.id ?? ("sup_" + randomUUID().slice(0, 12));
        const maxSort = q("SELECT COALESCE(MAX(sort), -1) AS m FROM supplements").get().m;
        const next = {
          name: item.name ?? prev?.name,
          dose: item.dose !== undefined ? item.dose : (prev?.dose ?? "按标签"),
          timing: item.timing !== undefined ? item.timing : (prev?.timing ?? "每日"),
          activeOnRest: item.activeOnRest !== undefined ? (item.activeOnRest ? 1 : 0) : (prev?.active_on_rest ?? 1),
          sort: sortOverride ?? prev?.sort ?? (maxSort + 1),
          aliases: item.aliases !== undefined ? item.aliases : parseAliases(prev?.aliases_json),
          medicationId: item.medicationId !== undefined ? (item.medicationId || null) : (prev?.medication_id ?? null)
        };
        if (!next.name) throw new ToolError("补给条目必须有名称");
        q(`INSERT INTO supplements (id, name, dose, timing, active_on_rest, sort, aliases_json, medication_id, active)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, dose = excluded.dose, timing = excluded.timing,
             active_on_rest = excluded.active_on_rest, sort = excluded.sort, aliases_json = excluded.aliases_json,
             medication_id = excluded.medication_id, active = 1`)
          .run(id, next.name, next.dose, next.timing, next.activeOnRest, next.sort, JSON.stringify(next.aliases), next.medicationId);
        return { id, name: next.name };
      };
      if (a.action === "replace") {
        if (!Array.isArray(a.items)) throw new ToolError("replace 需要提供 items 数组（可为空数组以清空补给计划）");
        tx(() => {
          q("UPDATE supplements SET active = 0").run();
          a.items.forEach((item, idx) => upsertOne(item, idx));
        });
        const list = listActive();
        return { result: { ok: true, supplements: list }, summary: `补给计划已更新（共 ${list.length} 项：${list.map((x) => x.name).join("、") || "空"}）` };
      }
      if (a.action === "remove") {
        const all = q("SELECT * FROM supplements WHERE active = 1").all();
        const target = a.id ? all.find((x) => x.id === a.id) : a.name ? all.find((x) => norm(x.name) === norm(a.name)) : null;
        if (!target) throw new ToolError("补给计划里没有这一项");
        q("UPDATE supplements SET active = 0 WHERE id = ?").run(target.id);
        return { result: { ok: true, removedId: target.id, supplements: listActive() }, summary: `补给计划移除：${target.name}` };
      }
      // save (add or update)
      if (!a.id && !a.name) throw new ToolError("新增补给需要 name，修改需要 id 或 name");
      const saved = tx(() => upsertOne(a));
      return { result: { ok: true, id: saved.id, supplements: listActive() }, summary: `补给计划保存：${saved.name}` };
    },

    update_supplement_stack(a) {
      const norm = (x) => String(x ?? "").trim().toLowerCase();
      const targetKey = norm(a.supplementId);
      const all = q("SELECT * FROM supplements WHERE active = 1").all();
      const s = all.find((x) => x.id === a.supplementId)
        ?? all.find((x) => norm(x.name) === targetKey || (() => { try { return JSON.parse(x.aliases_json || "[]"); } catch { return []; } })().some((al) => norm(al) === targetKey));
      if (!s) throw new ToolError(`未知补给 ${a.supplementId}`);
      const d = a.date ?? today();
      if (d > today()) throw new ToolError("不能打卡未来日期的补给");
      q(`INSERT INTO supplement_log (date, supplement_id, taken, custom_dose) VALUES (?, ?, ?, ?)
         ON CONFLICT(date, supplement_id) DO UPDATE SET taken = excluded.taken,
           custom_dose = COALESCE(excluded.custom_dose, supplement_log.custom_dose)`)
        .run(d, s.id, a.taken ? 1 : 0, a.customDose ?? null);
      return { result: { ok: true, id: s.id, date: d, taken: a.taken }, summary: `补给 ${s.name} → ${a.taken ? "已服用" : "待服用"}${a.customDose ? ` (${a.customDose})` : ""}` };
    }
  };

  // Statebar / medicine-cabinet dose sync: if a logged dose matches an active personal supplement
  // (by linked medicationId, or case-insensitive name/alias), tick that day's supplement check-in.
  function syncSupplementFromDose({ medicationId = null, medicationName = "", saidAs = "", amount = null, takenAt = null } = {}) {
    const norm = (x) => String(x ?? "").trim().toLowerCase();
    const keys = new Set([norm(medicationName), norm(saidAs)].filter(Boolean));
    const date = takenAt && Number.isFinite(Date.parse(takenAt)) ? localDateStr(new Date(takenAt), timeZone) : today();
    if (date > today()) return { matched: [], date };
    const rows = q("SELECT * FROM supplements WHERE active = 1 ORDER BY sort").all();
    const matched = [];
    for (const s of rows) {
      let aliases = [];
      try { aliases = JSON.parse(s.aliases_json || "[]"); } catch {}
      const ownKeys = [norm(s.name), ...aliases.map(norm)].filter(Boolean);
      const hit = (medicationId && s.medication_id && s.medication_id === medicationId)
        || ownKeys.some((k) => keys.has(k));
      if (!hit) continue;
      q(`INSERT INTO supplement_log (date, supplement_id, taken, custom_dose) VALUES (?, ?, 1, ?)
         ON CONFLICT(date, supplement_id) DO UPDATE SET taken = 1,
           custom_dose = COALESCE(excluded.custom_dose, supplement_log.custom_dose)`)
        .run(date, s.id, amount || null);
      matched.push({ id: s.id, name: s.name });
    }
    if (matched.length) {
      journal("STATEBAR_SYNC", "sync_supplement_from_dose", { date, medicationId, medicationName, matched },
        `服药同步补给打卡：${matched.map((x) => x.name).join("、")}${amount ? ` (${amount})` : ""}`);
    }
    return { matched, date };
  }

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
    const macro = macroPlan({ adaptiveTdee:profile.adaptive_tdee, goalKcal:profile.goal_kcal,
      ratioP:profile.ratio_p,ratioC:profile.ratio_c,ratioF:profile.ratio_f }, effectiveWeek);
    const targets = macro.forLevel(todayLevel);

    // 滚动 7 天预测：今天用账本档位，之后按周模板（未开碳水循环时全周为日常均衡基准）
    const prev = getPrevRow(t);
    let gly = prev ? prev.est_glycogen_g : GLYCOGEN_BASE_G;
    let tissue = 0;
    const forecast = [];
    for (let k = 0; k < 7; k++) {
      const di = (ti + k) % 7;
      const plan = cycling ? (k === 0 ? row.carb_level : schedule[di].plan) : "standard";
      const ps = presetOf(plan);
      const { p: pG, c: cG, f: fG, kcal: intakeKcal } = macro.forLevel(plan);
      const tdee = Math.round(profile.adaptive_tdee * ps.tdeeFactor);
      tissue += (intakeKcal - tdee) / KCAL_PER_KG;
      gly = clamp(gly + ps.glycogenDeltaG, GLYCOGEN_MIN_G, GLYCOGEN_MAX_G);
      forecast.push({
        offset: k, date: offsetDateStr(t, k), day: DAY_NAMES[di], dayIndex: di, plan,
        focus: cycling ? (k === 0 ? row.workout_focus : schedule[di].focus) : "",
        intakeKcal, tdee, pG, cG, fG, glycogenG: gly,
        predictedTissueKg: round2(bw + tissue),
        predictedScaleKg: round2(bw + tissue + waterShiftKg(gly))
      });
    }

    const supplements = q(`SELECT s.*, COALESCE(l.taken, 0) AS taken, l.custom_dose FROM supplements s
      LEFT JOIN supplement_log l ON l.supplement_id = s.id AND l.date = ? WHERE s.active = 1 ORDER BY s.sort, s.name`).all(t)
      .map((s) => {
        let aliases = [];
        try { aliases = JSON.parse(s.aliases_json || "[]"); } catch {}
        return {
          id: s.id, name: s.name, timing: s.timing,
          dose: s.custom_dose || s.dose, baseDose: s.dose, taken: !!s.taken,
          activeOnRest: !!s.active_on_rest, aliases, medicationId: s.medication_id ?? null,
          muted: cycling && !row.is_training_day && !s.active_on_rest
        };
      });

    const journals = q("SELECT * FROM mcp_event_journal ORDER BY id DESC LIMIT 12").all();

    return {
      demo, date: t, todayIndex: ti, timeZone,
      carbCyclingEnabled: cycling,
      planMode: cycling ? "carb_cycling" : "standard",
      advisory: suggestCarbCyclingPlan({ profile, template: "hypertrophy_4day" }),
      nutritionWarnings: (() => {
        const proteinPerKg = targets.p / Math.max(1,bw);
        return proteinPerKg < 1.2 ? [`蛋白质计划约 ${proteinPerKg.toFixed(2)}g/kg；对训练者可能偏低，请根据个人需要核对目标`] : [];
      })(),
      profile: { ...profile, bmr: mifflinBmr({ ...profile, weightKg: bw }), body_weight_kg: bw },
      today: { ...row, carb_level: todayLevel, is_training_day: cycling ? row.is_training_day : 0,
        workout_focus: cycling ? row.workout_focus : "", agent_advice: cycling ? row.agent_advice : "",
        label: presetOf(todayLevel).label },
      targets,
      weeklyBase: macro.base,
      effectiveWeekTargets: effectiveWeek.map((lv, i) => ({ dayIndex:i, plan:lv, ...macro.forLevel(lv) })),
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
    syncSupplementFromDose,
    labelFoods,
    importLabelFoods,
    foodExists: (id) => !!q("SELECT 1 FROM foods WHERE id=?").get(id),
    dataVersion: () => q("PRAGMA data_version").get().data_version,
    close: () => { try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {} db.close(); }
  };
}
