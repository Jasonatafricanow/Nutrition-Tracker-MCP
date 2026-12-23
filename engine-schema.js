// SQLite schema initialization, migrations, and default seed tables for the nutrition engine.

// 示例补剂仅用于 --demo 演示模式；普通用户初始化时补给计划为空，由用户按真实情况自行配置
export const DEMO_SUPPLEMENTS = [
  ["vitamin_b", "维生素 B 族", "1片", "随餐服用", 1, ["b族", "维生素b族"]],
  ["vitamin_d3", "维生素 D3", "2000 IU", "随餐服用", 1, ["d3", "维生素d3"]]
];

// 每 100g 可食部营养
export const DEFAULT_FOODS = [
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

export function initEngineSchema(db, q) {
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
  if (!db.prepare("PRAGMA table_info(food_labels)").all().some((c) => c.name === "pieces")) {
    db.exec("ALTER TABLE food_labels ADD COLUMN pieces INTEGER");
  }
}
