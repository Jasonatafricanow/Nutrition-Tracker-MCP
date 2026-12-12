/**
 * Everyday surface packs: which everyday intents an Agent is SHOWN.
 *
 * v5.5 cut the everyday surface to 3 reads and 5 writes. Household features added later
 * (plans, fridge, menus, medicine cabinet, workouts) grew it back to 13 reads and 16 writes,
 * and every Agent paid for all of it in tool descriptions on every turn. Packs put the
 * growth behind an explicit switch: the default is the core only, every other pack is opt-in.
 * Nothing is deleted: the engine, data and the dashboard are unchanged, and a pack that is
 * off is simply not in tools/list and not callable over MCP.
 *
 *   NUTRITION_EVERYDAY_PACKS=""                 → core only (default)
 *   NUTRITION_EVERYDAY_PACKS="kitchen,meds"     → core + those packs
 *   NUTRITION_EVERYDAY_PACKS="all"              → everything (the pre-pack behaviour)
 *
 * A scoped remote client (clients.js, e.g. scope=kitchen) is shown exactly its scope instead.
 */
import { EVERYDAY_READS, EVERYDAY_WRITES } from './everyday-interface.js';

export const PACKS = Object.freeze({
  core: Object.freeze({
    reads: ['summary', 'meals', 'foods'],
    writes: ['meal', 'correct', 'health', 'photo_stage', 'photo_confirm', 'photo_discard'],
  }),
  plan: Object.freeze({ reads: ['recipes', 'plan', 'shopping'], writes: ['recipe_save', 'plan_set', 'plan_remove', 'plan_log'] }),
  library: Object.freeze({ reads: [], writes: ['food_add'] }),
  kitchen: Object.freeze({ reads: ['pantry', 'kitchen', 'menu', 'cookbook'], writes: ['pantry', 'menu', 'kitchen_pref', 'kitchen_recipe'] }),
  meds: Object.freeze({ reads: ['meds', 'timeline'], writes: ['med'] }),
  workouts: Object.freeze({ reads: ['workouts'], writes: [] }),
});
export const OPTIONAL_PACKS = Object.freeze(Object.keys(PACKS).filter(p => p !== 'core'));

/** Parse NUTRITION_EVERYDAY_PACKS. Core is always on; unknown names fail at startup, not silently. */
export function parsePacks(value) {
  const raw = String(value ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (raw.includes('all')) return ['core', ...OPTIONAL_PACKS];
  const unknown = raw.filter(p => !Object.hasOwn(PACKS, p));
  if (unknown.length) throw Error(`NUTRITION_EVERYDAY_PACKS: unknown pack ${unknown.join(', ')} (known: ${OPTIONAL_PACKS.join(', ')}, all)`);
  return ['core', ...OPTIONAL_PACKS.filter(p => raw.includes(p))];
}

/** The intents one Agent sees, in the canonical EVERYDAY_* order. */
export function visibleSurface(packs, scope = null) {
  const pick = (all, key) => {
    const on = new Set(scope ? scope[key] : packs.flatMap(p => PACKS[p][key]));
    return all.filter(x => on.has(x));
  };
  return Object.freeze({ reads: pick(EVERYDAY_READS, 'reads'), writes: pick(EVERYDAY_WRITES, 'writes') });
}

/** Refuse intents that are not on this Agent's surface (the MCP enum already hides them). */
export function limitEveryday(everyday, surface) {
  return {
    query(args = {}) {
      const view = args.view ?? 'summary';
      if (!surface.reads.includes(view)) return Promise.reject(Error(`Unsupported everyday read "${view}" in this deployment (pack not enabled)`));
      return everyday.query(args);
    },
    execute(args = {}) {
      if (!surface.writes.includes(args.operation)) throw Error(`Unsupported everyday write "${args.operation}" in this deployment (pack not enabled)`);
      return everyday.execute(args);
    },
  };
}

// ---- Tool descriptions, one fragment per intent, so a pack that is off costs nothing ----

export const READ_DOCS = Object.freeze({
  summary: 'summary = today or observed-data 7d/30d report',
  meals: 'meals = a dated meal ledger for review/correction',
  foods: 'foods = one batch of 1–6 LOCAL food names',
  recipes: 'recipes = saved recipes with per-serving nutrition (recipeId for one)',
  plan: 'plan = meal plan for fromDate..toDate with targets, logged intake and gap',
  shopping: 'shopping = merged ingredient list for unlogged plan entries',
  pantry: 'pantry = what is in the fridge now, soonest to expire first (includeGone for used/discarded)',
  meds: 'meds = the medicine cabinet and, per member, last dose / next allowed time',
  workouts: 'workouts = what each member did this week and recently (from statebar)',
  timeline: 'timeline = per member, symptoms (appeared/eased/gone, from statebar) and doses side by side in time order with doseId/episodeId and only user-stated links (memberId = only that member; nearness in time means nothing)',
  kitchen: 'kitchen = what there is to cook with: fridge (soonest to expire), recently used up, dishes eaten in the last 7 days, the stated household preferences, open menus — read it before proposing a menu',
  menu: 'menu = one menu (menuId) with dishes, what to buy / check at home / already have, prep-and-stove timeline and warnings',
  cookbook: 'cookbook = the household kept dishes (recipeId for one, query to filter) — put one in a menu as {fromRecipe: recipeId}',
});

export const WRITE_DOCS = Object.freeze({
  meal: 'meal (text estimate by default; source=measured for foodId-based weighed entry)',
  correct: 'correct (name or ID)',
  health: 'health (checkin or typed observation)',
  photo_stage: 'photo_stage (DRAFT preview only)',
  photo_confirm: 'photo_confirm (after explicit one-time user approval)',
  photo_discard: 'photo_discard (close one specified unconfirmed draft; does not book or delete ledger entries)',
  recipe_save: 'recipe_save (name, servings, items=[{foodId,weightGrams}] for the WHOLE batch, steps?; recipeId to replace)',
  plan_set: 'plan_set (date, mealSlot, recipeId, servings, replace?; future dates allowed)',
  plan_remove: 'plan_remove (entryId, unlogged only)',
  plan_log: 'plan_log (entryId, requestId, servings? actually eaten; books the entry split into ingredients, not for future dates)',
  food_add: 'food_add (name, aliases?, state raw|cooked|as_sold, p/c/f per 100g, dataSource, requestId; server checks similar foods first and only adds after reviewedCandidateIds+confirmDistinct; daily cap) — or, for a packaged product whose nutrition label the user showed, food_add with label={brand,name,variant?,aliases?,netAmount?,unit g|ml,basis per100|perServing,servingAmount?,energyKj (as printed),p,c,f,barcode?} and requestId: booked kcal then come from the label energy, the food is shared by the whole household, the same product returns the existing foodId; skip unreadable labels. Showing a label is not eating it and not a pantry add',
  pantry: 'pantry (action add|use|discard|edit: add items=[{name,quantity as said,storage? 冷藏|冷冻|常温 only if said,shelfLifeDays? or expiresOn?}] from a receipt or a sentence; use name|itemId + remaining in the user words, empty = used up, or batch items:[{name|itemId,remaining}]; edit storage when it was moved; with several batches of one food the soonest to expire is taken and reported in batch)',
  med: 'med (action save (default): one medicine in the household cabinet: name, aliases?, ingredient? (active ingredient), strength?, form? 普通|缓释|控释|肠溶|其他, forMembers?, dose, minIntervalHours?, maxPerDay?, ruleSource? 说明书|医嘱|用户说, expiresOn? YYYY-MM(-DD) — read off the box/leaflet, never guess a rule; action link: doseId + episodeId|symptom + userWords (quote the user saying this dose was for that symptom) + requestId; action unlink: linkId; action fix: doseId (from the timeline) + userWords quoting the user correction + amount? takenAt? medication? (only what the user corrected); action remove: doseId + userWords, when the user says that dose did not happen or was recorded twice. New doses TAKEN and symptoms are not written here, they come from statebar; to fill in a box registered after its doses were said, med save with the same name or medicationId (left-out fields keep their old values) — earlier doses then match it; a box photographed or saved is not a dose)',
  menu: 'menu (action draft: dishes=[{name,kind 荤|素|汤|主食|凉菜|小食,recipeId?,ingredients=[{name,amount?,foodId?,buy? true only when the user said there is none}],prepMin,cookMin,appliance? 灶|蒸锅|电饭煲|烤箱|空气炸锅|无,heat,seasoning,doneness,steps?}], date?, mealSlot?, serveAt HH:MM, diners? e.g. 两大一小, want?={dishes,soups,must:[dish names the user asked for]}, burners?, requestId → returns menuId, shopping (buy / checkAtHome / have), timeline and warnings; a draft is not cooked and moves nothing; action swap: menuId + dishId + dish (one replacement; the rest stay as they are); action confirm: menuId, plan?=[{memberId,dishId,servings}] for dishes with a saved recipe; action cooked: only when the user says it was made — menuId + dishIds? (the dishes made; default all), or dishes=[...] when there was no menu; the fridge loses what those dishes used (subtractable amounts taken off, the rest marked 剩多少待确认 in pantry.toCheck), deduct:false to skip; each person books what they ate; action discard: menuId)',
  kitchen_recipe: 'kitchen_recipe (the household cookbook: action save: menuId + dishId of a dish the user approved and wants kept, or dish={...same shape as a menu dish}; recipeId to replace a kept dish; action remove: recipeId)',
  kitchen_pref: 'kitchen_pref (action add: kind avoid_main (不做正菜)|not_default (不默认上)|note, text — only preferences the user stated; action remove: prefId)',
});

const NUMBER_WORDS = ['ZERO', 'ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX', 'SEVEN', 'EIGHT', 'NINE', 'TEN', 'ELEVEN', 'TWELVE', 'THIRTEEN', 'FOURTEEN', 'FIFTEEN', 'SIXTEEN'];
export const countWord = n => NUMBER_WORDS[n] ?? String(n);

export function queryDescription(surface) {
  return `Everyday nutrition reads. ${surface.reads.map(v => READ_DOCS[v]).join('; ')}. For specialist tools use the opt-in compact/full profile.`;
}

export function executeDescription(surface) {
  const n = surface.writes.length;
  const head = `${n === 1 ? 'One user intent' : `${countWord(n).charAt(0)}${countWord(n).slice(1).toLowerCase()} user intents`} only: `;
  const drafts = surface.writes.includes('photo_stage') ? ' Open drafts remain reminders until the user confirms or clearly asks to dismiss that draft; never auto-discard.' : '';
  return `${head}${surface.writes.map(o => WRITE_DOCS[o]).join(', ')}.${drafts} Underlying engine still verifies provenance, versions and idempotency.`;
}

/** Keep only the input-schema properties that some visible intent uses; untagged properties always stay. */
export function pickShape(shape, uses, visible) {
  const on = new Set(visible);
  return Object.fromEntries(Object.entries(shape).filter(([key]) => !uses[key] || uses[key].some(i => on.has(i))));
}
