// Meal logging, history, reusable templates, export, and audited corrections for the nutrition engine.
import { randomUUID, createHash } from "node:crypto";
import { kcalOf } from "./protocols.js";
import { ToolError } from "./engine-tools-schema.js";

export function createMealDomain({ q, tx, today, nowIso, timeZone, getRow, commitMeal, recalcIntake, portionOf, round1, offsetDateStr }) {
  const tools = {
    log_estimated_meal(a) {
      // Low-friction path: user's request to LOG authorizes an explicitly estimated entry.
      // No extra confirmation turn. Provenance remains visible and corrections are audited.
      const date = a.date ?? today();
      const rows = a.items.map((it) => {
        let macros;
        if (it.foodId) {
          const food = q("SELECT id,name,p,c,f,kcal FROM foods WHERE id=?").get(it.foodId);
          if (!food) throw new ToolError("没有匹配的食材库 ID");
          if (it.p != null || it.c != null || it.f != null) throw new ToolError("匹配食材库时不要混入独立估算营养值");
          macros = portionOf(food, it.weightGrams);
        } else {
          if ([it.p, it.c, it.f].some((x) => x == null)) throw new ToolError("无 foodId 时需要完整的估算 p/c/f");
          macros = { p: it.p, c: it.c, f: it.f };
        }
        return {
          name: it.name, w: it.weightGrams, ...macros,
          sourceKind: "agent_text_estimate",
          portionSource: "user_estimate"
        };
      });
      const result = commitMeal({ toolName: "log_estimated_meal", requestId: a.requestId, payload: a, date, slot: a.mealSlot, rows });
      return {
        result: { ...result, estimated: true, provenance: a.source, editable: true },
        summary: result.duplicate ? null : `估算记账 ${date}【${a.mealSlot}】共 ${rows.length} 项，可纠错`
      };
    },

    log_meal_items(a) {
      const date = a.date ?? today();
      const rows = a.items.map((it) => {
        if (it.foodId) {
          const food = q("SELECT * FROM foods WHERE id = ?").get(it.foodId);
          if (!food) throw new ToolError(`食材库里没有 ${it.foodId}`);
          return { name: it.name || food.name, w: it.weightGrams, ...portionOf(food, it.weightGrams) };
        }
        if (!it.name || it.p == null || it.c == null || it.f == null) throw new ToolError("没有 foodId 的条目必须给 name、p、c、f");
        return { name: it.name, w: it.weightGrams, p: it.p, c: it.c, f: it.f };
      });
      const result = commitMeal({ toolName: "log_meal_items", requestId: a.requestId, payload: a, date, slot: a.mealSlot, rows });
      return { result, summary: result.duplicate ? null : `记录 ${date}【${a.mealSlot}】${rows.map((r) => `${r.name}(${r.w}g)`).join(" + ")}` };
    },

    get_meal_history(a) {
      const date = a.date ?? today();
      if (date > today()) throw new ToolError("不能查询未来业务日期");
      const ledger = getRow(date) ?? null;
      const rows = q("SELECT id,slot,name,weight_g,p,c,f,kcal,created_at,source_kind,source_ref,portion_source,revision FROM meal_logs WHERE date=? ORDER BY created_at,id").all(date)
        .map((r) => ({ ...r, kcal: Math.round(r.kcal ?? kcalOf(r.p, r.c, r.f)) }));
      return {
        result: {
          ok: true, date, intakeComplete: !!ledger?.intake_complete,
          intakeKcal: ledger?.intake_kcal ?? 0, proteinG: ledger?.p_g ?? 0, carbG: ledger?.c_g ?? 0, fatG: ledger?.f_g ?? 0,
          meals: rows
        },
        summary: null
      };
    },

    save_meal_template(a) {
      const date = a.date ?? today();
      if (date > today()) throw new ToolError("不能从未来日期保存模板");
      const meals = q("SELECT name,weight_g,p,c,f,kcal FROM meal_logs WHERE date=? AND slot=? ORDER BY created_at,id").all(date, a.mealSlot);
      if (!meals.length) throw new ToolError("该日期/餐次没有食物记录，无法保存模板");
      const id = "tmpl_" + randomUUID();
      tx(() => {
        q("INSERT INTO meal_templates(id,name,source_date,source_slot,created_at) VALUES (?,?,?,?,?)").run(id, a.name, date, a.mealSlot, nowIso());
        const ins = q("INSERT INTO meal_template_items(template_id,position,name,weight_g,p,c,f,kcal) VALUES (?,?,?,?,?,?,?,?)");
        meals.forEach((r, i) => ins.run(id, i, r.name, r.weight_g, r.p, r.c, r.f, r.kcal ?? null));
      });
      return { result: { ok: true, templateId: id, name: a.name, sourceDate: date, mealSlot: a.mealSlot, items: meals }, summary: `模板「${a.name}」保存于 ${date} ${a.mealSlot}` };
    },

    list_meal_templates(a) {
      const escaped = a.query.trim().replace(/[\\%_]/g, (ch) => "\\" + ch);
      const list = q("SELECT * FROM meal_templates WHERE name LIKE ? ESCAPE '\\' ORDER BY created_at DESC,id LIMIT ?").all(`%${escaped}%`, a.limit);
      const sel = q("SELECT name,weight_g,p,c,f FROM meal_template_items WHERE template_id=? ORDER BY position");
      return { result: { ok: true, templates: list.map((t) => ({ ...t, items: sel.all(t.id) })) }, summary: null };
    },

    log_meal_template(a) {
      const template = q("SELECT * FROM meal_templates WHERE id=?").get(a.templateId);
      if (!template) throw new ToolError("不存在该餐食模板");
      const rows = q("SELECT * FROM meal_template_items WHERE template_id=? ORDER BY position").all(template.id);
      if (!rows.length) throw new ToolError("餐食模板为空");
      const resolved = rows.map((r) => ({
        name: r.name, w: round1(r.weight_g * a.multiplier), p: round1(r.p * a.multiplier),
        c: round1(r.c * a.multiplier), f: round1(r.f * a.multiplier),
        kcal: r.kcal == null ? null : round1(r.kcal * a.multiplier)
      }));
      const date = a.date ?? today(), slot = a.mealSlot ?? template.source_slot;
      const result = commitMeal({ toolName: "log_meal_template", requestId: a.requestId, payload: a, date, slot, rows: resolved });
      return { result: { ...result, templateId: template.id, templateName: template.name }, summary: result.duplicate ? null : `复用餐食「${template.name}」到 ${date} ${slot}` };
    },

    export_nutrition_data(a) {
      if (a.fromDate > a.toDate) throw new ToolError("fromDate 不能晚于 toDate");
      if (a.toDate > today()) throw new ToolError("不能导出未来日期");
      const days = Math.round((new Date(a.toDate + "T12:00:00Z") - new Date(a.fromDate + "T12:00:00Z")) / 86400000) + 1;
      if (days > 90) throw new ToolError("一次最多导出90天，请拆分日期区间");
      const ledger = q("SELECT * FROM daily_ledger WHERE date BETWEEN ? AND ? ORDER BY date").all(a.fromDate, a.toDate);
      const meals = q("SELECT * FROM meal_logs WHERE date BETWEEN ? AND ? ORDER BY date,slot,created_at,id").all(a.fromDate, a.toDate);
      return { result: { ok: true, formatVersion: 1, fromDate: a.fromDate, toDate: a.toDate, timeZone, ledger, meals, exportedAt: nowIso() }, summary: null };
    },

    update_meal_item(a, source) {
      const payloadHash = createHash("sha256").update(JSON.stringify(a)).digest("hex");
      const result = tx(() => {
        const receipt = q("SELECT * FROM agent_request_receipts WHERE tool_name=? AND request_id=?")
          .get("update_meal_item", a.requestId);
        if (receipt) {
          if (receipt.payload_hash !== payloadHash) throw new ToolError("requestId 已用于不同的修改内容");
          return { ...JSON.parse(receipt.result_json), duplicate: true };
        }
        const before = q("SELECT * FROM meal_logs WHERE id=?").get(a.mealId);
        if (!before) throw new ToolError("未找到需要修改的餐食");
        const expected = a.expectedRevision ?? before.revision;
        if (before.revision !== expected) throw new ToolError("餐食版本已变化；请重新读取历史后再修改");
        const nutrients = [a.p, a.c, a.f];
        const hasAny = nutrients.some((x) => x !== undefined), hasAll = nutrients.every((x) => x !== undefined);
        if (hasAny && !hasAll) throw new ToolError("必须同时提供 p、c、f");
        if (a.foodId && hasAny) throw new ToolError("foodId 与显式营养值不能同时指定");
        let name = a.name ?? before.name, p, c, f, kcal = null;
        if (a.foodId) {
          const food = q("SELECT * FROM foods WHERE id=?").get(a.foodId);
          if (!food) throw new ToolError("食材库没有指定食物");
          name = a.name ?? food.name;
          ({ p, c, f, kcal } = portionOf(food, a.weightGrams));
        } else if (hasAll) {
          // Without a stated source these are estimates, as with log_estimated_meal.
          p = a.p; c = a.c; f = a.f;
        } else {
          if (a.nutritionSource) throw new ToolError("没有新营养值时不能指定新的营养来源");
          // Recalculate from stored snapshot, not mutable food catalog.
          const factor = a.weightGrams / before.weight_g;
          p = round1(before.p * factor); c = round1(before.c * factor); f = round1(before.f * factor);
          kcal = before.kcal == null ? null : round1(before.kcal * factor);
        }
        if (p + c + f > a.weightGrams * 1.001) throw new ToolError("营养素总质量不能超过食物份量");
        const nowValue = nowIso();
        const change = q(`UPDATE meal_logs SET name=?,weight_g=?,p=?,c=?,f=?,kcal=?,
          portion_source=COALESCE(?,portion_source),revision=revision+1 WHERE id=? AND revision=?`)
          .run(name, a.weightGrams, p, c, f, kcal ?? null, a.portionSource ?? null, a.mealId, expected);
        if (change.changes !== 1) throw new ToolError("餐食版本冲突");
        const after = q("SELECT * FROM meal_logs WHERE id=?").get(a.mealId);
        q("INSERT INTO meal_corrections(id,meal_id,request_id,changed_at,actor,before_json,after_json) VALUES (?,?,?,?,?,?,?)")
          .run("edit_" + randomUUID(), a.mealId, a.requestId, nowValue, source ?? "MCP_AGENT", JSON.stringify(before), JSON.stringify(after));
        recalcIntake(before.date);
        const committed = {
          ok: true, mealId: a.mealId, date: before.date,
          before: { revision: before.revision, weightGrams: before.weight_g, p: before.p, c: before.c, f: before.f },
          after: { revision: after.revision, weightGrams: after.weight_g, p: after.p, c: after.c, f: after.f },
          dayIntakeKcal: getRow(before.date).intake_kcal, intakeComplete: false
        };
        q("INSERT INTO agent_request_receipts(tool_name,request_id,payload_hash,result_json,created_at) VALUES (?,?,?,?,?)")
          .run("update_meal_item", a.requestId, payloadHash, JSON.stringify(committed), nowValue);
        return committed;
      });
      return { result, summary: result.duplicate ? null : `修正餐食 ${a.mealId}：${result.before.weightGrams}g → ${result.after.weightGrams}g` };
    },

    correct_recent_meal(a, source) {
      // One Agent operation instead of forcing the user to find an internal meal ID/revision.
      // Reuses the existing audited, optimistic-concurrency correction; ambiguity blocks writes.
      const receipt = q("SELECT result_json FROM agent_request_receipts WHERE tool_name='update_meal_item' AND request_id=?").get(a.requestId);
      if (receipt) {
        const prior = JSON.parse(receipt.result_json);
        const existing = q("SELECT id,name,slot,date FROM meal_logs WHERE id=?").get(prior.mealId);
        if (!existing || prior.after.weightGrams !== a.weightGrams ||
           !existing.name.toLowerCase().includes(a.foodName.trim().toLowerCase()) ||
           (a.date && existing.date !== a.date) || (a.mealSlot && existing.slot !== a.mealSlot)) {
          throw new ToolError("requestId 已用于不同的餐食更正");
        }
        return tools.update_meal_item({
          mealId: prior.mealId, expectedRevision: prior.before.revision,
          weightGrams: a.weightGrams, requestId: a.requestId, portionSource: "user_estimate"
        }, source);
      }
      const days = a.date ? [a.date] : [today(), offsetDateStr(today(), -1)];
      let matches = [];
      for (const date of days) {
        if (date > today()) throw new ToolError("不能修改未来餐食");
        const candidates = q("SELECT id,name,slot,date,revision FROM meal_logs WHERE date=? ORDER BY created_at DESC,id DESC").all(date);
        matches = candidates.filter((x) => x.name.toLowerCase().includes(a.foodName.toLowerCase()) && (!a.mealSlot || x.slot === a.mealSlot));
        if (matches.length) break; // Prefer today; yesterday only if none today.
      }
      if (!matches.length) throw new ToolError("最近两天没有匹配的餐食；请确认名称或日期");
      if (matches.length !== 1) throw new ToolError("找到多条同名餐食；请补充日期/餐次，避免改错");
      return tools.update_meal_item({
        mealId: matches[0].id, expectedRevision: matches[0].revision,
        weightGrams: a.weightGrams, requestId: a.requestId, portionSource: "user_estimate"
      }, source);
    },

    get_meal_corrections(a) {
      const entries = q("SELECT id,meal_id,request_id,changed_at,actor,before_json,after_json FROM meal_corrections WHERE meal_id=? ORDER BY changed_at,id").all(a.mealId);
      return {
        result: {
          ok: true, mealId: a.mealId,
          corrections: entries.map((e) => ({ id: e.id, changedAt: e.changed_at, actor: e.actor, before: JSON.parse(e.before_json), after: JSON.parse(e.after_json) }))
        },
        summary: null
      };
    },

    delete_meal_item(a) {
      const m = q("SELECT * FROM meal_logs WHERE id = ?").get(a.mealId);
      if (!m) throw new ToolError(`没有膳食记录 ${a.mealId}`);
      tx(() => {
        q("DELETE FROM meal_logs WHERE id = ?").run(a.mealId);
        recalcIntake(m.date);
      });
      return { result: { ok: true }, summary: `删除膳食：${m.name}(${m.weight_g}g)` };
    }
  };

  return { tools };
}
