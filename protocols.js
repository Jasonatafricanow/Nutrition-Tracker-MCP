/**
 * Optional nutrition & training protocols: carb cycling algorithms, training split templates,
 * and supplement reference catalog.
 *
 * These are pure algorithms and opt-in suggestions — NEVER hardcoded onto a user's ledger or
 * supplement checklist on initialization. Users start on a neutral daily baseline and only
 * adopt carb cycling or a training schedule when they explicitly ask to.
 */

export const DAY_NAMES = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

export const CARB_PRESETS = {
  standard: {
    label: "日常均衡",
    isTrainingDay: false,
    carbWeight: 1.0,
    fatWeight: 1.0,
    tdeeFactor: 1.0,
    glycogenDeltaG: 0,
    defaultFocus: "",
    advice: ""
  },
  high: {
    label: "高碳日 (HIGH CARB)",
    isTrainingDay: true,
    carbWeight: 1.4,
    fatWeight: 0.7,
    tdeeFactor: 1.06,
    glycogenDeltaG: 120,
    defaultFocus: "下肢臀腿 / 背部高容量复合日",
    advice: "高碳日仅是营养分配建议。结合训练负荷安排摄入；围训练期进食时机因人而异，不作固定比例或补剂处方。"
  },
  medium: {
    label: "中碳日 (MED CARB)",
    isTrainingDay: true,
    carbWeight: 1.0,
    fatWeight: 1.0,
    tdeeFactor: 1.0,
    glycogenDeltaG: 0,
    defaultFocus: "胸肩推类 / 上肢常规训练",
    advice: "中碳日：结合实际训练需求分配蛋白质、脂肪及碳水，注意饮食多样化。"
  },
  low: {
    label: "低碳日 (LOW CARB)",
    isTrainingDay: false,
    carbWeight: 0.5,
    fatWeight: 1.3,
    tdeeFactor: 0.94,
    glycogenDeltaG: -110,
    defaultFocus: "主动恢复 / 筋膜放松 / Zone 2",
    advice: "低碳日仅是计划分配建议，不代表改善胰岛素敏感性的医学干预。恢复日仍需确保总能量和个人碳水需求。"
  }
};

export const NEUTRAL_SCHEDULE = Array.from({ length: 7 }, () => ["standard", ""]);

export const TRAINING_SPLIT_TEMPLATES = {
  flat_baseline: {
    id: "flat_baseline",
    name: "日常均衡（无碳水循环）",
    description: "每天使用统一基准热量与宏量目标，不预设训练分化。",
    carbCycling: false,
    schedule: NEUTRAL_SCHEDULE
  },
  hypertrophy_4day: {
    id: "hypertrophy_4day",
    name: "四分化力量 + 碳水循环（2 高 / 2 中 / 3 低）",
    description: "适合每周 4 次系统力量训练的参考模板：高容量下肢/背部日配高碳，上肢配中碳，恢复日配低碳。",
    carbCycling: true,
    schedule: [
      ["medium", "胸+三头肌肥大"],
      ["low", "休息 / 核心拉伸"],
      ["high", "下肢深蹲复合日"],
      ["low", "Zone 2 有氧恢复"],
      ["high", "背部硬拉+二头"],
      ["medium", "肩部+薄弱肌群"],
      ["low", "完全休息日"]
    ]
  },
  balanced_3day: {
    id: "balanced_3day",
    name: "三练全身/上下肢 + 轻度碳水循环（1 高 / 2 中 / 4 低）",
    description: "适合每周 3 次中等强度训练的参考模板，波动更温和。",
    carbCycling: true,
    schedule: [
      ["medium", "全身/上肢力量"],
      ["low", "休息 / 步行恢复"],
      ["high", "下肢复合训练"],
      ["low", "休息 / 拉伸"],
      ["medium", "上肢推拉训练"],
      ["low", "轻松有氧 / 户外"],
      ["low", "完全休息日"]
    ]
  }
};

// Informational catalog only — never auto-seeded into a user's real supplement table.
export const SUPPLEMENT_CATALOG_SUGGESTIONS = {
  everyday: [
    { id: "vitamin_b", name: "维生素 B 族", dose: "按产品标签", timing: "随餐服用", activeOnRest: true, note: "日常膳食补充参考，以包装标签或医嘱为准" },
    { id: "vitamin_d3", name: "维生素 D3", dose: "按产品标签", timing: "随含脂餐服用", activeOnRest: true, note: "日照较少人群常见补充，不构成剂量处方" },
    { id: "omega3", name: "鱼油 (Omega-3)", dose: "按产品标签", timing: "随餐服用", activeOnRest: true, note: "可选日常参考" }
  ],
  training_optional: [
    { id: "creatine", name: "一水肌酸 (Creatine)", dose: "3–5g", timing: "每日固定时间", activeOnRest: true, note: "仅适合有明确力量训练目标者参考" },
    { id: "whey", name: "乳清蛋白粉", dose: "按蛋白缺口", timing: "饮食蛋白不足时补充", activeOnRest: true, note: "本质为便捷蛋白来源，非必需" },
    { id: "electrolytes", name: "复合电解质", dose: "按出汗量", timing: "高强度/大量出汗训练时", activeOnRest: false, note: "仅在大量出汗训练场景下参考" },
    { id: "caffeine", name: "咖啡因", dose: "按个人耐受", timing: "训练前", activeOnRest: false, note: "注意睡眠与心率耐受，不建议晚间摄入" }
  ]
};

export const GLYCOGEN_BASE_G = 360;
export const GLYCOGEN_MIN_G = 200;
export const GLYCOGEN_MAX_G = 550;
export const WATER_PER_GLYCOGEN = 4.0; // 1g 糖原 + 3g 结合水
export const KCAL_PER_KG = 7700;
export const MIN_INTAKE_KCAL = 1000;

export const kcalOf = (p, c, f) => Math.round(p * 4 + c * 4 + f * 9);

/**
 * Three-layer macro allocation:
 *   Weekly mean K = adaptiveTdee + goalKcal; ratioP/C/F splits K into baseline P0/C0/F0;
 *   protein stays constant daily, while carbs/fat redistribute across weekPlans and renormalize
 *   so the 7-day average matches C0 and F0. When all days are `standard`, every day equals base.
 */
export function macroPlan({ adaptiveTdee, goalKcal, ratioP, ratioC, ratioF }, weekPlans) {
  const baseKcal = Math.max(MIN_INTAKE_KCAL, adaptiveTdee + goalKcal);
  const base = {
    kcal: baseKcal,
    p: (baseKcal * ratioP) / 100 / 4,
    c: (baseKcal * ratioC) / 100 / 4,
    f: (baseKcal * ratioF) / 100 / 9
  };
  const list = Array.isArray(weekPlans) && weekPlans.length ? weekPlans : Array(7).fill("standard");
  const presetOf = (lv) => CARB_PRESETS[lv] ?? CARB_PRESETS.standard;
  const avgW = (key) => list.reduce((s, lv) => s + presetOf(lv)[key], 0) / list.length;
  const cAvg = avgW("carbWeight"), fAvg = avgW("fatWeight");
  const forLevel = (level) => {
    const ps = presetOf(level);
    const p = Math.round(base.p);
    const c = Math.round((base.c * ps.carbWeight) / cAvg);
    const f = Math.round((base.f * ps.fatWeight) / fAvg);
    return { p, c, f, kcal: kcalOf(p, c, f) };
  };
  return {
    base: { kcal: base.kcal, p: Math.round(base.p), c: Math.round(base.c), f: Math.round(base.f) },
    forLevel
  };
}

export function waterShiftKg(glycogenG) {
  return ((glycogenG - GLYCOGEN_BASE_G) * WATER_PER_GLYCOGEN) / 1000;
}

export function listTrainingTemplates() {
  return Object.values(TRAINING_SPLIT_TEMPLATES).map(({ id, name, description, carbCycling }) => ({
    id, name, description, carbCycling
  }));
}

/**
 * Pure read-only suggestion generator: computes what carb cycling and a weekly training split
 * would look like for this user's profile without mutating any persisted state.
 */
export function suggestCarbCyclingPlan({ profile, template = "hypertrophy_4day" } = {}) {
  const tpl = TRAINING_SPLIT_TEMPLATES[template] ?? TRAINING_SPLIT_TEMPLATES.hypertrophy_4day;
  const params = {
    adaptiveTdee: profile?.adaptive_tdee ?? 2200,
    goalKcal: profile?.goal_kcal ?? 0,
    ratioP: profile?.ratio_p ?? 30,
    ratioC: profile?.ratio_c ?? 40,
    ratioF: profile?.ratio_f ?? 30
  };
  const weekPlans = tpl.schedule.map(([plan]) => plan);
  const plan = macroPlan(params, weekPlans);
  const week = tpl.schedule.map(([lv, focus], dayIndex) => ({
    dayIndex,
    day: DAY_NAMES[dayIndex],
    plan: lv,
    label: (CARB_PRESETS[lv] ?? CARB_PRESETS.standard).label,
    focus,
    ...plan.forLevel(lv)
  }));
  const levels = tpl.carbCycling
    ? { high: plan.forLevel("high"), medium: plan.forLevel("medium"), low: plan.forLevel("low") }
    : { standard: plan.forLevel("standard") };
  return {
    advisoryOnly: true,
    templateId: tpl.id,
    name: tpl.name,
    description: tpl.description,
    carbCycling: tpl.carbCycling,
    weeklyBase: plan.base,
    levels,
    week,
    availableTemplates: listTrainingTemplates(),
    note: "仅为基于你当前 TDEE 与目标计算的参考算法和建议，未写入个人计划；需要时再手动启用。"
  };
}
