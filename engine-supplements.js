// Personal supplement stack management, check-in logging, and medicine-cabinet dose sync.
import { randomUUID } from "node:crypto";
import { ToolError } from "./engine-tools-schema.js";

const normKey = (x) => String(x ?? "").trim().toLowerCase();

// Persisted SQLite JSON boundary: malformed historical aliases_json logs visibly and falls back to [].
export function parseSupplementAliases(raw, supplementId = "") {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error(`[Nutrition Tracker MCP] invalid aliases_json for supplement ${supplementId}:`, String(err));
    return [];
  }
}

export function createSupplementDomain({ q, tx, today, timeZone, journal, localDateStr }) {
  const listActive = () => q("SELECT * FROM supplements WHERE active = 1 ORDER BY sort, name").all().map((s) => ({
    id: s.id, name: s.name, dose: s.dose, timing: s.timing, activeOnRest: !!s.active_on_rest,
    aliases: parseSupplementAliases(s.aliases_json, s.id), medicationId: s.medication_id ?? null
  }));

  const upsertOne = (item, sortOverride) => {
    const all = q("SELECT * FROM supplements").all();
    const prev = item.id ? all.find((x) => x.id === item.id)
      : all.find((x) => normKey(x.name) === normKey(item.name));
    const id = prev?.id ?? item.id ?? ("sup_" + randomUUID().slice(0, 12));
    const maxSort = q("SELECT COALESCE(MAX(sort), -1) AS m FROM supplements").get().m;
    const next = {
      name: item.name ?? prev?.name,
      dose: item.dose !== undefined ? item.dose : (prev?.dose ?? "按标签"),
      timing: item.timing !== undefined ? item.timing : (prev?.timing ?? "每日"),
      activeOnRest: item.activeOnRest === undefined ? (prev?.active_on_rest ?? 1) : Number(Boolean(item.activeOnRest)),
      sort: sortOverride ?? prev?.sort ?? (maxSort + 1),
      aliases: item.aliases !== undefined ? item.aliases : parseSupplementAliases(prev?.aliases_json, id),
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

  // Statebar / medicine-cabinet dose sync: if a logged dose matches an active personal supplement
  // (by linked medicationId, or case-insensitive name/alias), tick that day's supplement check-in.
  function syncSupplementFromDose({ medicationId = null, medicationName = "", saidAs = "", amount = null, takenAt = null } = {}) {
    const keys = new Set([normKey(medicationName), normKey(saidAs)].filter(Boolean));
    const date = takenAt && Number.isFinite(Date.parse(takenAt)) ? localDateStr(new Date(takenAt), timeZone) : today();
    if (date > today()) return { matched: [], date };
    const rows = q("SELECT * FROM supplements WHERE active = 1 ORDER BY sort").all();
    const matched = [];
    for (const s of rows) {
      const aliases = parseSupplementAliases(s.aliases_json, s.id);
      const ownKeys = [normKey(s.name), ...aliases.map(normKey)].filter(Boolean);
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

  const tools = {
    manage_supplement_plan(a) {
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
        let target = null;
        if (a.id) target = all.find((x) => x.id === a.id);
        else if (a.name) target = all.find((x) => normKey(x.name) === normKey(a.name));
        if (!target) throw new ToolError("补给计划里没有这一项");
        q("UPDATE supplements SET active = 0 WHERE id = ?").run(target.id);
        return { result: { ok: true, removedId: target.id, supplements: listActive() }, summary: `补给计划移除：${target.name}` };
      }
      if (!a.id && !a.name) throw new ToolError("新增补给需要 name，修改需要 id 或 name");
      const saved = tx(() => upsertOne(a));
      return { result: { ok: true, id: saved.id, supplements: listActive() }, summary: `补给计划保存：${saved.name}` };
    },

    update_supplement_stack(a) {
      const targetKey = normKey(a.supplementId);
      const all = q("SELECT * FROM supplements WHERE active = 1").all();
      const s = all.find((x) => x.id === a.supplementId)
        ?? all.find((x) => normKey(x.name) === targetKey || parseSupplementAliases(x.aliases_json, x.id).some((al) => normKey(al) === targetKey));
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

  return { syncSupplementFromDose, tools };
}
