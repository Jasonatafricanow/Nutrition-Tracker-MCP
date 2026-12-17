import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createEngine, TOOL_DEFS } from '../engine.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REQUIRED_HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];

test('full stdio surface exposes explicit 4-boolean annotations for every TOOL_DEFS entry without drift', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nutri-ann-'));
  const client = new Client({ name: 'annotation-audit', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, 'server.js')],
    env: {
      ...process.env,
      MCP_TOOL_SURFACE: 'full',
      DB_PATH: path.join(dir, 'test.db'),
      PORT: '0',
      HOST: '127.0.0.1',
      NUTRITION_TIME_ZONE: 'Asia/Shanghai',
    },
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    const serverSource = readFileSync(path.join(root, 'server.js'), 'utf8');

    for (const [name, def] of Object.entries(TOOL_DEFS)) {
      const live = byName.get(name);
      assert.ok(live, `missing live tool: ${name}`);
      for (const hint of REQUIRED_HINTS) {
        assert.equal(typeof live.annotations?.[hint], 'boolean', `${name}.${hint} must be boolean`);
        assert.equal(live.annotations[hint], def.annotations[hint], `${name}.${hint} drifted from engine.js`);
      }
      assert.ok(serverSource.includes(`mcp.registerTool('${name}'`), `${name} must be statically registered in server.js`);
    }
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('all 11 remaining legacy engine tools execute end-to-end cleanly', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nutri-cov-'));
  const engine = createEngine(path.join(dir, 'test.db'), { timeZone: 'Asia/Shanghai' });
  try {
    const today = engine.buildSnapshot().date;

    // 1. log_estimated_meal
    const est = engine.execute('log_estimated_meal', {
      mealSlot: '午餐',
      date: today,
      source: 'text',
      requestId: 'cov-est-1',
      items: [{ name: '香煎三文鱼配藜麦', weightGrams: 220, p: 20, c: 12, f: 10 }],
    });
    assert.ok(est.mealIds?.length === 1);

    // 2. correct_recent_meal
    const corr = engine.execute('correct_recent_meal', {
      foodName: '香煎三文鱼配藜麦',
      weightGrams: 260,
      date: today,
      mealSlot: '午餐',
      requestId: 'cov-corr-1',
    });
    assert.ok(corr.ok || corr.mealId);

    // 3. add_checked_food
    const checked = engine.execute('add_checked_food', {
      name: '藜麦奇亚籽脆片测试品',
      aliases: ['测试脆片'],
      state: 'as_sold',
      p: 14,
      c: 58,
      f: 12,
      source: '测试包装营养成分表',
      reviewedCandidateIds: [],
      confirmDistinct: true,
      requestId: 'cov-checked-1',
    });
    assert.ok(checked.foodId || checked.food?.id);

    // 4. add_label_food
    const labeled = engine.execute('add_label_food', {
      name: '无糖燕麦拿铁测试款',
      brand: '测试牧场',
      variant: '原味',
      unit: 'ml',
      netAmount: 250,
      basis: 'per100',
      energyKj: 210,
      p: 2.5,
      c: 6.0,
      f: 1.8,
      barcode: '6901234567891',
      source: '包装营养成分表',
      requestId: 'cov-label-1',
    });
    assert.ok(labeled.foodId || labeled.food?.id);

    // 5. save_recipe & 6. list_recipes
    const savedRecipe = engine.execute('save_recipe', {
      name: '测试鸡胸西兰花碗',
      servings: 2,
      items: [
        { foodId: 'f7', weightGrams: 300 },
        { foodId: 'f12', weightGrams: 200 },
      ],
      steps: ['鸡胸切片煎熟', '西兰花焯水装盘'],
      requestId: 'cov-recipe-1',
    });
    const recipeId = savedRecipe.recipeId || savedRecipe.recipe?.recipeId || savedRecipe.recipe?.id;
    assert.ok(recipeId);

    const listed = engine.execute('list_recipes', { query: '测试鸡胸' });
    assert.ok(Array.isArray(listed.recipes) && listed.recipes.some((r) => (r.recipeId || r.id) === recipeId));

    // 7. set_meal_plan, 8. get_meal_plan, 9. get_shopping_list, 10. log_plan_entry, 11. remove_plan_entry
    const planned1 = engine.execute('set_meal_plan', {
      date: today,
      mealSlot: '晚餐',
      recipeId,
      servings: 1,
      replace: false,
      requestId: 'cov-plan-1',
    });
    const entryId1 = planned1.entryId || planned1.entry?.id;
    assert.ok(entryId1);

    const planned2 = engine.execute('set_meal_plan', {
      date: today,
      mealSlot: '加餐',
      recipeId,
      servings: 1,
      replace: false,
      requestId: 'cov-plan-2',
    });
    const entryId2 = planned2.entryId || planned2.entry?.id;
    assert.ok(entryId2);

    const planView = engine.execute('get_meal_plan', { fromDate: today, toDate: today });
    assert.ok(planView);

    const shopping = engine.execute('get_shopping_list', { fromDate: today, toDate: today, includeLogged: false });
    assert.ok(shopping);

    const logged = engine.execute('log_plan_entry', {
      entryId: entryId1,
      servings: 1,
      requestId: 'cov-log-plan-1',
    });
    assert.ok(logged);

    const removed = engine.execute('remove_plan_entry', { entryId: entryId2 });
    assert.ok(removed);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
