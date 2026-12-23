// Nutrition Tracker MCP 工具参数契约 (SSOT)：MCP 与 HTTP 共用。
import { z } from "zod";
import { photoEstimateSchema } from "./photo-estimation.js";

export const MEAL_SLOTS = ["早餐", "午餐", "晚餐", "练前餐", "练后餐", "加餐"];

export const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const d = new Date(value + "T12:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}, "无效日历日期");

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
  weightRangeGrams: z.tuple([z.number().positive(), z.number().positive()]).optional(),
  confidence: z.enum(["low", "medium", "high"]).default("low"),
  note: z.string().max(500).default(""),
  state: z.enum(["raw", "cooked", "packaged", "mixed", "unknown"]).optional(),
  evidence: z.array(z.string()).max(8).optional(),
  portionMethod: z.enum(["reference_object", "container_geometry", "visual_only", "user_provided", "not_estimable"]).optional()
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
  nutritionSource: z.enum(["food_label", "trusted_database", "user_supplied", "estimate"]).optional(),
  p: z.number().min(0).optional(), c: z.number().min(0).optional(), f: z.number().min(0).optional()
};

const photoDecisionSchema = z.object({
  index: z.number().int().min(0),
  include: z.boolean(),
  name: z.string().trim().min(1).max(120).optional(),
  foodId: z.string().optional().describe("Use a food ID obtained from search_foods"),
  weightGrams: z.number().positive().max(5000).optional(),
  portionSource: z.enum(["measured", "user_estimate", "visual_estimate"]).optional(),
  nutritionSource: z.enum(["food_label", "trusted_database", "user_supplied"]).optional(),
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
      matches: z.array(z.object({ itemId: z.string(), foodId: z.string() })).max(20).default([])
        .describe("可选：通过 search_foods 独立核验的 itemId→foodId 映射，不能靠视觉凭空生成")
    }
  },
  prepare_photo_meal: {
    description: "兼容 Agent 手动整理的食物候选（推荐改用 stage_photo_estimate 的编译协议）。只暂存草稿，绝不直接记账。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    shape: { date: calendarDate.optional(), mealSlot: z.enum(MEAL_SLOTS), items: z.array(photoCandidateSchema).min(1).max(20) }
  },
  get_photo_meal_draft: {
    description: "读取待确认的照片餐食草稿、可用的食材匹配与不确定性",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: { draftId: z.string().min(1) }
  },
  confirm_photo_meal: {
    description: "用户审核每个照片候选的食物、份量及营养数据来源后原子入账。必须 confirmed=true，所有候选均给决策；requestId 防重复。",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: {
      draftId: z.string().min(1), confirmed: z.literal(true),
      confirmationEvidence: confirmationEvidenceSchema,
      requestId: z.string().min(1).max(128),
      decisions: z.array(photoDecisionSchema).min(1).max(20)
    }
  },
  discard_photo_meal: {
    description: "取消尚未提交的照片餐食草稿",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    shape: { draftId: z.string().min(1) }
  },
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
        p: z.number().min(0).optional(), c: z.number().min(0).optional(), f: z.number().min(0).optional()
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
    shape: {
      foodName: z.string().trim().min(1).max(100), weightGrams: z.number().positive().max(5000),
      date: calendarDate.optional(), mealSlot: z.enum(MEAL_SLOTS).optional(),
      requestId: z.string().trim().min(1).max(128)
    }
  },
  get_meal_corrections: {
    description: "只读查询指定餐食的历史修改记录（旧值、新值、时间及来源），供 Agent 审计和回顾。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    shape: { mealId: z.string().min(1) }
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
