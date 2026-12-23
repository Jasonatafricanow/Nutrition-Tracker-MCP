// Food library lookup, deduplication, and package-label sharing for the nutrition engine.
import { randomUUID } from "node:crypto";
import { kcalOf } from "./protocols.js";
import { ToolError, FOOD_ADD_DAILY_LIMIT } from "./engine-tools-schema.js";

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
  let n = 0;
  for (const g of x) if (y.has(g)) n++;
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

export function createFoodDomain({ q, tx, withReceipt, today, nowIso, journal, round1 }) {
  // A library food as agents see it: per 100 g (or mL for a drink label), and label facts when it came from a package.
  function foodRow(r) {
    const out = { id: r.id, name: r.name, p: r.p, c: r.c, f: r.f, kcal: Math.round(r.kcal ?? kcalOf(r.p, r.c, r.f)) };
    if (r.brand == null) return out;
    const pieces = r.pieces && r.net_amount ? { pieces: r.pieces, pieceAmount: round1(r.net_amount / r.pieces) } : {};
    return {
      ...out, unit: r.unit, kcalFrom: "label",
      label: { brand: r.brand, netAmount: r.net_amount, ...pieces, basis: r.basis, barcode: r.barcode, aliases: JSON.parse(r.aliases_json || "[]") }
    };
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

  const tools = {
    search_foods(a) {
      const escaped = a.query.trim().replace(/[\\%_]/g, (ch) => "\\" + ch);
      const rows = q(`SELECT f.id,f.name,f.p,f.c,f.f,f.kcal,l.brand,l.unit,l.net_amount,l.basis,l.barcode,l.aliases_json,l.pieces FROM foods f
        LEFT JOIN food_labels l ON l.food_id=f.id
        WHERE f.name LIKE ? ESCAPE '\\' OR l.aliases_json LIKE ? ESCAPE '\\'
        ORDER BY CASE WHEN f.name LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END, f.name LIMIT ?`)
        .all(`%${escaped}%`, `%${escaped}%`, `${escaped}%`, a.limit).map(foodRow);
      return { result: { ok: true, query: a.query, foods: rows }, summary: null };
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
      if (fromMacros >= 30 && (kcal < fromMacros * 0.6 || kcal > fromMacros * 1.6)) {
        throw new ToolError(`标签能量 ${Math.round(kcal)} kcal 和三大营养素算出的 ${fromMacros} kcal 差太多，可能把 kcal 当成 kJ 或看错了基准；重新看一下标签`);
      }
      const key = (x) => (x ?? "").replace(/\s+/g, "").toLowerCase();
      const out = withReceipt("add_label_food", a.requestId, a, () => {
        const labels = q("SELECT l.*,f.name FROM food_labels l JOIN foods f ON f.id=l.food_id").all();
        const same = labels.find((l) => a.barcode && l.barcode === a.barcode)
          ?? labels.find((l) => key(l.brand) === key(a.brand) && key(l.product) === key(a.name) && key(l.variant) === key(a.variant)
            && l.unit === a.unit && (l.net_amount ?? null) === (a.netAmount ?? null));
        if (same) {
          return {
            ok: true, added: false, reason: "duplicate",
            existing: foodRow(q(`SELECT f.*,l.brand,l.unit,l.net_amount,l.basis,l.barcode,l.aliases_json,l.pieces
              FROM foods f JOIN food_labels l ON l.food_id=f.id WHERE f.id=?`).get(same.food_id)),
            instruction: "库里已有这一款，直接用它的 foodId。"
          };
        }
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
        return {
          ok: true, added: true,
          food: foodRow({
            id, name: display, ...per, kcal, brand: a.brand, unit: a.unit, net_amount: a.netAmount ?? null,
            basis: a.basis, barcode: a.barcode ?? null, aliases_json: JSON.stringify(a.aliases), pieces: a.pieces ?? null
          }),
          otherSpecs
        };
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
        if (duplicate) {
          return {
            ok: false, added: false, reason: "duplicate", existing: duplicate, candidates: candidates.slice(0, 10),
            instruction: "库里已有同名同状态的条目，直接用这个 foodId，不能再新增。"
          };
        }
        const unreviewed = candidates.filter((c) => !a.reviewedCandidateIds.includes(c.foodId));
        if (candidates.length && (!a.confirmDistinct || unreviewed.length)) {
          return {
            ok: false, added: false, reason: "similar_foods_found", candidates: candidates.slice(0, 10),
            instruction: "先看这些候选：是同一种就直接用它的 foodId。只有确认都不是同一种食材（不同食物或不同生熟状态），才把全部候选 foodId 放进 reviewedCandidateIds 并加 confirmDistinct:true 重新提交（换新 requestId）。"
          };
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
        return {
          ok: true, added: true, foodId: id, name: display, per100g: { kcal: kcalOf(a.p, a.c, a.f), p: a.p, c: a.c, f: a.f },
          state: a.state, reviewedCandidates: candidates.map((c) => c.foodId), dailyUsed: used + 1, dailyLimit: FOOD_ADD_DAILY_LIMIT
        };
      });
      return { result: out, summary: null };
    }
  };

  return { labelFoods, importLabelFoods, tools };
}
