// Photo-meal staging, review, and explicit confirmation workflow for the nutrition engine.
import { randomUUID, createHash } from "node:crypto";
import { PHOTO_ESTIMATE_VERSION, PHOTO_ESTIMATION_PROMPT, PHOTO_ESTIMATE_EXAMPLE } from "./photo-estimation.js";
import { kcalOf } from "./protocols.js";
import { ToolError } from "./engine-tools-schema.js";

export function createPhotoDomain({ q, tx, today, nowIso, ensureLedger, recalcIntake, portionOf }) {
  function photoDraftView(raw) {
    const candidates = JSON.parse(raw.candidates_json);
    const estimate = raw.compiled_estimate_json ? JSON.parse(raw.compiled_estimate_json) : null;
    const items = candidates.map((item, index) => {
      const food = item.foodId ? q("SELECT id,name,p,c,f,kcal FROM foods WHERE id=?").get(item.foodId) : null;
      const grams = item.estimatedWeightGrams;
      const est = food && grams != null ? portionOf(food, grams) : null;
      return {
        index, ...item, needsFoodMatch: !food, foodMatch: food ?? null,
        estimated: est ? { ...est, kcal: Math.round(est.kcal ?? kcalOf(est.p, est.c, est.f)) } : {}
      };
    });
    return {
      ok: true, draftId: raw.id, date: raw.date, mealSlot: raw.slot, status: raw.status,
      confirmationEvidence: raw.confirmation_evidence_json ? JSON.parse(raw.confirmation_evidence_json) : null,
      compiledEstimate: estimate, items, questions: estimate?.questions ?? [],
      hiddenOrUnquantified: estimate?.hiddenOrUnquantified ?? [],
      photoStored: false, isLogged: raw.status === "logged"
    };
  }

  function createPhotoDraft(date, mealSlot, items, compiledEstimate = null) {
    if (date > today()) throw new ToolError("不能记录未来日期的照片草稿");
    if (!items.length) throw new ToolError("照片草稿不能没有候选食物");
    for (const item of items) {
      if (item.foodId && !q("SELECT id FROM foods WHERE id=?").get(item.foodId)) throw new ToolError(`食材库找不到 ${item.foodId}`);
      if (item.weightRangeGrams && !(item.weightRangeGrams[0] <= item.estimatedWeightGrams && item.estimatedWeightGrams <= item.weightRangeGrams[1])) {
        throw new ToolError("估重必须落在上下限内");
      }
    }
    const id = "photo_" + randomUUID();
    q("INSERT INTO photo_meal_drafts(id,date,slot,status,candidates_json,compiled_estimate_json,created_at) VALUES (?,?,?,'open',?,?,?)")
      .run(id, date, mealSlot, JSON.stringify(items), compiledEstimate ? JSON.stringify(compiledEstimate) : null, nowIso());
    return photoDraftView(q("SELECT * FROM photo_meal_drafts WHERE id=?").get(id));
  }

  const tools = {
    get_photo_estimation_protocol() {
      return {
        result: {
          ok: true, schemaVersion: PHOTO_ESTIMATE_VERSION, prompt: PHOTO_ESTIMATION_PROMPT, example: PHOTO_ESTIMATE_EXAMPLE,
          instructions: "Provide user image in the agent context. Call stage_photo_estimate with exact schema, then search_foods/confirm. No photo or nutrition numbers from the image are stored."
        },
        summary: null
      };
    },

    stage_photo_estimate(a) {
      // zod validates the complete evidence-carrying compiled artifact before any mutation.
      const seen = new Set(), matched = new Map();
      for (const match of a.matches) {
        if (seen.has(match.itemId)) throw new ToolError("重复 itemId 食材映射");
        seen.add(match.itemId);
        matched.set(match.itemId, match.foodId);
      }
      for (const id of matched.keys()) {
        if (!a.estimate.items.some((i) => i.id === id)) throw new ToolError(`未识别的 itemId: ${id}`);
      }
      const candidates = a.estimate.items.map((item) => ({
        name: item.predictedName, foodId: matched.get(item.id),
        estimatedWeightGrams: item.ediblePortion.grams ?? undefined,
        weightRangeGrams: item.ediblePortion.minGrams == null ? undefined : [item.ediblePortion.minGrams, item.ediblePortion.maxGrams],
        confidence: item.identificationConfidence,
        note: item.ediblePortion.evidence,
        state: item.foodState, evidence: item.visibleEvidence, portionMethod: item.ediblePortion.method,
        candidateId: item.id
      }));
      const draft = createPhotoDraft(a.date ?? today(), a.mealSlot, candidates, a.estimate);
      return {
        result: { ...draft, compilationStatus: "validated_unconfirmed", reviewRequired: true },
        summary: `Agent 照片分析已编译成草稿 ${draft.draftId}，等待用户核对`
      };
    },

    prepare_photo_meal(a) {
      const draft = createPhotoDraft(a.date ?? today(), a.mealSlot, a.items);
      return { result: { ...draft, compilationStatus: "legacy_candidate_unconfirmed", reviewRequired: true }, summary: null };
    },

    get_photo_meal_draft(a) {
      const draft = q("SELECT * FROM photo_meal_drafts WHERE id=?").get(a.draftId);
      if (!draft) throw new ToolError("找不到照片草稿");
      return { result: photoDraftView(draft), summary: null };
    },

    confirm_photo_meal(a) {
      const draft = q("SELECT * FROM photo_meal_drafts WHERE id=?").get(a.draftId);
      if (!draft) throw new ToolError("找不到照片草稿");
      const payloadHash = createHash("sha256").update(JSON.stringify(a)).digest("hex");
      if (draft.status === "discarded") throw new ToolError("照片草稿已取消");
      if (draft.status === "logged") {
        if (draft.commit_request_id === a.requestId) {
          const receipt = q("SELECT * FROM agent_request_receipts WHERE tool_name=? AND request_id=?")
            .get("confirm_photo_meal", a.requestId);
          if (receipt?.payload_hash !== payloadHash) throw new ToolError("requestId 已用于不同内容");
          return { result: { ...JSON.parse(draft.committed_result_json), duplicate: true }, summary: null };
        }
        throw new ToolError("草稿已经提交，不能再次入账");
      }
      const candidates = JSON.parse(draft.candidates_json);
      if (a.decisions.length !== candidates.length) throw new ToolError("必须逐一审查每个照片候选");
      const seen = new Set();
      for (const d of a.decisions) {
        if (d.index >= candidates.length || seen.has(d.index)) throw new ToolError("重复或无效的 index 决策");
        seen.add(d.index);
      }
      const excluded = [];
      const rows = [];
      for (const d of a.decisions.slice().sort((x, y) => x.index - y.index)) {
        const candidate = candidates[d.index];
        if (!d.include) { excluded.push(candidate.name); continue; }
        if (d.weightGrams == null || !d.portionSource) throw new ToolError("必须核对每项的确认份量及份量来源");
        const foodId = d.foodId ?? candidate.foodId;
        let macros;
        if (foodId) {
          const food = q("SELECT * FROM foods WHERE id=?").get(foodId);
          if (!food) throw new ToolError(`不存在食物库 ID: ${foodId}`);
          macros = portionOf(food, d.weightGrams);
        } else {
          if (!d.nutritionSource || d.p == null || d.c == null || d.f == null) {
            throw new ToolError("没有匹配食材库时，必须提供可核实的 nutritionSource 及 p/c/f；不能从照片想象营养值");
          }
          macros = { p: d.p, c: d.c, f: d.f };
        }
        rows.push({ name: d.name ?? candidate.name, w: d.weightGrams, ...macros, portionSource: d.portionSource });
      }
      if (!rows.length) throw new ToolError("不能提交空餐食");
      for (const r of rows) if (r.p + r.c + r.f > r.w * 1.001) throw new ToolError("营养素总质量不能大于份量");
      // draft status, provenance, meals, receipt are committed as one SQLite transaction.
      const result = tx(() => {
        const receipt = q("SELECT * FROM agent_request_receipts WHERE tool_name=? AND request_id=?")
          .get("confirm_photo_meal", a.requestId);
        if (receipt) throw new ToolError("requestId 已用于其他照片草稿");
        ensureLedger(draft.date);
        const ids = [];
        const insert = q(`INSERT INTO meal_logs(id,date,slot,name,weight_g,p,c,f,created_at,source_kind,source_ref,portion_source)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
        for (const r of rows) {
          const id = "m_" + randomUUID();
          ids.push(id);
          insert.run(id, draft.date, draft.slot, r.name, r.w, r.p, r.c, r.f, nowIso(), "agent_photo_confirmed", draft.id, r.portionSource);
        }
        recalcIntake(draft.date);
        const committed = {
          ok: true, date: draft.date, mealSlot: draft.slot, draftId: draft.id, mealIds: ids, items: rows,
          excludedItems: excluded,
          partial: excluded.length > 0 || !!JSON.parse(draft.compiled_estimate_json ?? "null")?.hiddenOrUnquantified?.length,
          intakeComplete: false, photoStored: false
        };
        q("INSERT INTO agent_request_receipts(tool_name,request_id,payload_hash,result_json,created_at) VALUES (?,?,?,?,?)")
          .run("confirm_photo_meal", a.requestId, payloadHash, JSON.stringify(committed), nowIso());
        q("UPDATE photo_meal_drafts SET status='logged',confirmed_at=?,commit_request_id=?,committed_result_json=?,confirmation_evidence_json=? WHERE id=?")
          .run(nowIso(), a.requestId, JSON.stringify(committed), JSON.stringify(a.confirmationEvidence), draft.id);
        return committed;
      });
      return { result, summary: `用户确认照片餐食 ${draft.id}，记录 ${rows.length} 个候选，${excluded.length} 个排除` };
    },

    discard_photo_meal(a) {
      const d = q("SELECT * FROM photo_meal_drafts WHERE id=?").get(a.draftId);
      if (!d) throw new ToolError("找不到照片草稿");
      if (d.status === "logged") throw new ToolError("已入账的餐食不能通过取消草稿删除");
      q("UPDATE photo_meal_drafts SET status='discarded' WHERE id=?").run(a.draftId);
      return { result: { ok: true, draftId: a.draftId, status: "discarded" }, summary: null };
    }
  };

  return { tools };
}
