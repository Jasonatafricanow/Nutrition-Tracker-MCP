// Recipes, forward meal planning, shopping list aggregation, and plan-to-ledger logging.
import { randomUUID } from "node:crypto";
import { DAY_NAMES, macroPlan } from "./protocols.js";
import { MEAL_SLOTS, ToolError } from "./engine-tools-schema.js";

export function createRecipePlanDomain({
  q, withReceipt, today, nowIso, getProfile, getSchedule, getRow,
  commitMeal, portionOf, round1, macroOf, offsetDateStr, dayDiff, weekdayIndex
}) {
  // Recipes reference library foods; nutrition is computed from the current
  // library at read time and snapshotted into meal_logs only when logged.
  function recipeView(id) {
    const r = q("SELECT * FROM recipes WHERE id=?").get(id);
    const items = q(`SELECT i.food_id,i.name,i.weight_g,f.p,f.c,f.f,f.kcal FROM recipe_items i JOIN foods f ON f.id=i.food_id
      WHERE i.recipe_id=? ORDER BY i.position`).all(id);
    let P = 0, C = 0, F = 0, K = 0, W = 0;
    const view = items.map((i) => {
      const k = i.weight_g / 100, kcal = i.kcal != null ? i.kcal * k : (i.p * 4 + i.c * 4 + i.f * 9) * k;
      P += i.p * k; C += i.c * k; F += i.f * k; K += kcal; W += i.weight_g;
      return {
        foodId: i.food_id, name: i.name, weightGrams: i.weight_g, perServingGrams: round1(i.weight_g / r.servings),
        ...macroOf(i.p * k, i.c * k, i.f * k), kcal: Math.round(kcal)
      };
    });
    const s = r.servings;
    return {
      recipeId: r.id, name: r.name, servings: s, note: r.note, steps: r.steps_json ? JSON.parse(r.steps_json) : [],
      total: { grams: round1(W), ...macroOf(P, C, F), kcal: Math.round(K) },
      perServing: { grams: round1(W / s), ...macroOf(P / s, C / s, F / s), kcal: Math.round(K / s) },
      items: view, updatedAt: r.updated_at
    };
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
    let week = Array(7).fill("standard");
    if (cycling) week = schedule.map((s, i) => (i === ti ? todayRow.carb_level : s.plan));
    const macro = macroPlan({
      adaptiveTdee: profile.adaptive_tdee, goalKcal: profile.goal_kcal,
      ratioP: profile.ratio_p, ratioC: profile.ratio_c, ratioF: profile.ratio_f
    }, week);
    const row = date <= t ? getRow(date) : null;
    const level = cycling ? (row?.carb_level ?? schedule[weekdayIndex(date)].plan) : "standard";
    return { carbLevel: level, basis: row ? "ledger" : "weekly_schedule", ...macro.forLevel(level) };
  }

  function planDay(date) {
    const order = (slot) => MEAL_SLOTS.indexOf(slot);
    const entries = q("SELECT * FROM meal_plan_entries WHERE date=? ORDER BY created_at,id").all(date)
      .sort((x, y) => order(x.slot) - order(y.slot)).map((e) => {
        const r = recipeView(e.recipe_id), k = e.servings;
        return {
          entryId: e.id, mealSlot: e.slot, recipeId: r.recipeId, recipeName: r.name, servings: k, note: e.note,
          status: e.logged_at ? "logged" : "planned", grams: round1(r.perServing.grams * k),
          ...macroOf(r.perServing.p * k, r.perServing.c * k, r.perServing.f * k)
        };
      });
    const sum = (list) => macroOf(list.reduce((s, e) => s + e.p, 0), list.reduce((s, e) => s + e.c, 0), list.reduce((s, e) => s + e.f, 0));
    const pending = entries.filter((e) => e.status === "planned");
    const target = targetForDate(date);
    const ledger = date <= today() ? getRow(date) : null;
    const logged = macroOf(ledger?.p_g ?? 0, ledger?.c_g ?? 0, ledger?.f_g ?? 0);
    const pend = sum(pending);
    const projected = macroOf(logged.p + pend.p, logged.c + pend.c, logged.f + pend.f);
    return {
      date, weekday: DAY_NAMES[weekdayIndex(date)], target, loggedIntake: logged,
      plannedPending: pend, projected,
      gap: { kcal: target.kcal - projected.kcal, p: round1(target.p - projected.p), c: round1(target.c - projected.c), f: round1(target.f - projected.f) },
      entries
    };
  }

  const tools = {
    save_recipe(a) {
      const foods = a.items.map((it) => {
        const food = q("SELECT id,name FROM foods WHERE id=?").get(it.foodId);
        if (!food) throw new ToolError(`食材库没有 ${it.foodId}；先用 foods 查到真实 ID，查不到再请管理员入库`);
        return { foodId: food.id, name: it.name || food.name, w: round1(it.weightGrams) };
      });
      const out = withReceipt("save_recipe", a.requestId, a, () => {
        const at = nowIso();
        let id = a.recipeId;
        if (id) {
          if (!q("SELECT id FROM recipes WHERE id=?").get(id)) throw new ToolError("不存在该菜谱");
          q("UPDATE recipes SET name=?,servings=?,steps_json=?,note=?,updated_at=? WHERE id=?")
            .run(a.name, a.servings, a.steps ? JSON.stringify(a.steps) : null, a.note ?? null, at, id);
          q("DELETE FROM recipe_items WHERE recipe_id=?").run(id);
        } else {
          id = "rcp_" + randomUUID();
          q("INSERT INTO recipes(id,name,servings,steps_json,note,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
            .run(id, a.name, a.servings, a.steps ? JSON.stringify(a.steps) : null, a.note ?? null, at, at);
        }
        const ins = q("INSERT INTO recipe_items(recipe_id,position,food_id,name,weight_g) VALUES (?,?,?,?,?)");
        foods.forEach((f, i) => ins.run(id, i, f.foodId, f.name, f.w));
        return { ok: true, updated: !!a.recipeId, recipe: recipeView(id) };
      });
      const actionLabel = a.recipeId ? "已修改" : "已保存";
      return { result: out, summary: out.duplicate ? null : `菜谱「${a.name}」${actionLabel}（${a.servings} 份）` };
    },

    list_recipes(a) {
      if (a.recipeId) {
        if (!q("SELECT id FROM recipes WHERE id=?").get(a.recipeId)) throw new ToolError("不存在该菜谱");
        return { result: { ok: true, recipe: recipeView(a.recipeId) }, summary: null };
      }
      const escaped = a.query.trim().replace(/[\\%_]/g, (ch) => "\\" + ch);
      const ids = q("SELECT id FROM recipes WHERE name LIKE ? ESCAPE '\\' ORDER BY updated_at DESC,id LIMIT ?").all(`%${escaped}%`, a.limit);
      return {
        result: {
          ok: true,
          recipes: ids.map(({ id }) => {
            const r = recipeView(id);
            return { recipeId: r.recipeId, name: r.name, servings: r.servings, perServing: r.perServing, ingredients: r.items.map((i) => `${i.name} ${i.weightGrams}g`) };
          })
        },
        summary: null
      };
    },

    set_meal_plan(a) {
      checkPlanDate(a.date);
      const recipe = q("SELECT id,name FROM recipes WHERE id=?").get(a.recipeId);
      if (!recipe) throw new ToolError("不存在该菜谱");
      const out = withReceipt("set_meal_plan", a.requestId, a, () => {
        let removed = 0;
        if (a.replace) removed = Number(q("DELETE FROM meal_plan_entries WHERE date=? AND slot=? AND logged_at IS NULL").run(a.date, a.mealSlot).changes);
        const id = "plan_" + randomUUID();
        q("INSERT INTO meal_plan_entries(id,date,slot,recipe_id,servings,note,created_at) VALUES (?,?,?,?,?,?,?)")
          .run(id, a.date, a.mealSlot, a.recipeId, a.servings, a.note ?? null, nowIso());
        return { ok: true, entryId: id, replacedEntries: removed, day: planDay(a.date) };
      });
      return { result: out, summary: out.duplicate ? null : `计划 ${a.date}【${a.mealSlot}】${recipe.name} × ${a.servings} 份` };
    },

    remove_plan_entry(a) {
      const e = q("SELECT * FROM meal_plan_entries WHERE id=?").get(a.entryId);
      if (!e) throw new ToolError("找不到该计划项");
      if (e.logged_at) throw new ToolError("该计划项已记入账本；改账本请用纠错，不能删计划来删记录");
      q("DELETE FROM meal_plan_entries WHERE id=?").run(a.entryId);
      return { result: { ok: true, entryId: a.entryId, removed: true, day: planDay(e.date) }, summary: `删除计划项 ${e.date}【${e.slot}】` };
    },

    get_meal_plan(a) {
      const dates = planRange(a);
      return {
        result: {
          ok: true, fromDate: dates[0], toDate: dates.at(-1), days: dates.map(planDay),
          note: "营养按食材库当前数值与菜谱克数计算，是估计值；目标：今天按当日档位，其余日期按周模板档位。"
        },
        summary: null
      };
    },

    get_shopping_list(a) {
      const dates = planRange(a);
      const loggedFilter = a.includeLogged ? "" : "AND e.logged_at IS NULL";
      const rows = q(
        "SELECT e.id AS entry_id,e.date,e.slot,e.servings AS eat,r.id AS recipe_id,r.name AS recipe_name,r.servings,"
        + " i.food_id,i.name,i.weight_g,f.name AS food_name"
        + " FROM meal_plan_entries e JOIN recipes r ON r.id=e.recipe_id JOIN recipe_items i ON i.recipe_id=r.id"
        + " JOIN foods f ON f.id=i.food_id"
        + ` WHERE e.date BETWEEN ? AND ? ${loggedFilter} ORDER BY e.date,i.position`
      ).all(dates[0], dates.at(-1));
      const merged = new Map(), entries = new Set();
      for (const r of rows) {
        entries.add(r.entry_id);
        const g = r.weight_g / r.servings * r.eat;
        const m = merged.get(r.food_id) ?? { foodId: r.food_id, name: r.food_name, totalGrams: 0, usedIn: new Set() };
        m.totalGrams += g;
        m.usedIn.add(r.recipe_name);
        merged.set(r.food_id, m);
      }
      const items = [...merged.values()].map((m) => ({
        foodId: m.foodId, name: m.name, totalGrams: Math.round(m.totalGrams),
        usedIn: [...m.usedIn], libraryWeightIsCooked: /熟|cooked/i.test(m.name)
      })).sort((x, y) => y.totalGrams - x.totalGrams);
      return {
        result: {
          ok: true, fromDate: dates[0], toDate: dates.at(-1), planEntries: entries.size, items,
          note: "按食材库条目合并；克数是菜谱里写的重量。libraryWeightIsCooked=true 的条目是熟重，采购需按生重换算（如米饭熟重约为生米 2.2–2.5 倍，为估计值）。调味料若未写进菜谱则不在清单内。"
        },
        summary: null
      };
    },

    log_plan_entry(a) {
      const e = q("SELECT * FROM meal_plan_entries WHERE id=?").get(a.entryId);
      if (!e) throw new ToolError("找不到该计划项");
      if (e.logged_at && e.logged_request_id !== a.requestId) throw new ToolError("该计划项已经记入账本，不能重复入账");
      const recipe = q("SELECT * FROM recipes WHERE id=?").get(e.recipe_id);
      const servings = a.servings ?? e.servings;
      const items = q("SELECT i.*,f.p,f.c,f.f,f.kcal FROM recipe_items i JOIN foods f ON f.id=i.food_id WHERE i.recipe_id=? ORDER BY position").all(recipe.id);
      if (!items.length) throw new ToolError("菜谱没有原料");
      const rows = items.map((i) => {
        const w = round1(i.weight_g / recipe.servings * servings);
        return {
          name: i.name, w, ...portionOf(i, w),
          sourceKind: "recipe_plan", sourceRef: `${e.id}|${recipe.id}`, portionSource: "recipe_per_serving"
        };
      });
      const result = commitMeal({
        toolName: "log_plan_entry", requestId: a.requestId, payload: a, date: e.date, slot: e.slot, rows,
        beforeCommit: () => {
          if (q("SELECT logged_at FROM meal_plan_entries WHERE id=?").get(e.id).logged_at) {
            throw new ToolError("该计划项已经记入账本，不能重复入账");
          }
        },
        afterInsert: (ids) => q("UPDATE meal_plan_entries SET logged_at=?,logged_request_id=?,logged_meal_ids_json=? WHERE id=?")
          .run(nowIso(), a.requestId, JSON.stringify(ids), e.id)
      });
      return {
        result: { ...result, entryId: e.id, recipeId: recipe.id, recipeName: recipe.name, servings, estimated: true, editable: true },
        summary: result.duplicate ? null : `按计划记账 ${e.date}【${e.slot}】${recipe.name} × ${servings} 份（拆 ${rows.length} 项原料）`
      };
    }
  };

  return { tools };
}
