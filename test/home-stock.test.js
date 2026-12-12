import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHomeStock } from '../home-stock.js';

// 2026-11-20 10:00 Beijing
const at = ms => () => new Date(ms);
const T0 = Date.parse('2026-11-20T10:00:00+08:00');
const stock = (now = at(T0)) => createHomeStock({ database: new DatabaseSync(':memory:'), now });

test('fridge: a receipt goes in with rough amounts and an expiry; cooking takes some out in plain words', () => {
  const s = stock();
  const r = s.pantryAdd({ source: 'receipt', requestId: 'r1', items: [
    { name: '黄瓜', quantity: '600g/4根' }, { name: '牛奶', quantity: '1L', expiresOn: '2026-11-28' }, { name: '五花肉', quantity: '500g', shelfLifeDays: 2 }] });
  assert.deepEqual(r.added.map(x => [x.name, x.expiresOn, x.expiryBasis]),
    [['黄瓜', '2026-11-25', 'common'], ['牛奶', '2026-11-28', 'stated'], ['五花肉', '2026-11-22', 'estimate']]);
  assert.equal(s.pantryAdd({ source: 'receipt', requestId: 'r1', items: [{ name: '黄瓜' }] }).duplicate, true); // retried, not twice
  assert.deepEqual(s.pantry().expiringSoon, ['五花肉']);
  const used = s.pantryUse({ name: '黄瓜', remaining: '2根', note: '拍黄瓜' });
  assert.deepEqual([used.before, used.remaining, used.usedUp], ['600g/4根', '2根', false]);
  assert.equal(s.pantryUse({ name: '黄瓜', remaining: '用完了' }).usedUp, true);
  assert.deepEqual(s.pantry().items.map(i => i.name), ['五花肉', '牛奶']);       // soonest to expire first
  assert.throws(() => s.pantryUse({ name: '黄瓜' }), /没有/);
  assert.equal(s.pantry({ includeGone: true }).items.length, 3);
});

test('fridge: how it is kept sets the guess, synonyms find the food, the first amount stays, the batch taken is said', () => {
  const s = stock();
  const r = s.pantryAdd({ items: [{ name: '五花肉', quantity: '600g', storage: '冷冻' }, { name: '土豆', quantity: '3个' }] });
  assert.deepEqual(r.added.map(x => [x.expiresOn, x.storage, !!x.storageAssumed]),
    [['2027-02-18', '冷冻', false], ['2026-12-11', '常温', true]]);       // frozen 90 days; potatoes kept at room temperature by default
  assert.throws(() => s.pantryAdd({ items: [{ name: '鱼', storage: '地窖' }] }), /storage/);
  // Taken out to thaw: the frozen 90 days no longer hold, it is fridge meat from today.
  const thawed = s.pantryEdit({ name: '五花肉', storage: '冷藏' });
  assert.deepEqual([thawed.expiresOn, thawed.storage], ['2026-11-23', '冷藏']);
  // 青瓜 is 黄瓜; the amount first said stays after a correction.
  s.pantryAdd({ date: '2026-11-18', items: [{ name: '黄瓜', quantity: '600g' }] });
  s.pantryAdd({ items: [{ name: '青瓜', quantity: '2根' }] });
  const used = s.pantryUse({ name: '青瓜', remaining: '300g' });
  assert.equal(used.before, '600g');                                     // the older batch, which goes off first
  assert.match(used.batch.note, /2 批.*最先到期/);
  assert.equal(s.pantry().items.find(i => i.quantity === '300g').originalQuantity, '600g');
  assert.equal(s.pantryUse({ itemId: used.id, remaining: '100g' }).batch, undefined); // named by id: no default pick
});

test('fridge: an ambiguous name asks which one instead of guessing', () => {
  const s = stock();
  s.pantryAdd({ items: [{ name: '牛肉片' }, { name: '牛肉丸' }] });
  assert.throws(() => s.pantryUse({ name: '牛肉', remaining: '' }), /好几样/);
});

test('medicine: cabinet interval and daily cap give when the next dose is allowed; doses are idempotent', () => {
  let now = T0;
  const s = createHomeStock({ database: new DatabaseSync(':memory:'), now: () => new Date(now) });
  s.medSave({ name: '布洛芬混悬液', aliases: ['美林'], forMembers: ['kid'], dose: '5ml', minIntervalHours: 6, maxPerDay: 4 });
  const d = s.logDose({ memberId: 'kid', medication: '美林', takenAt: '2026-11-20T08:00:00+08:00', sourceEventId: 'e1' });
  assert.equal(d.medication, '布洛芬混悬液');
  assert.equal(s.logDose({ memberId: 'kid', medication: '美林', takenAt: '2026-11-20T08:00:00+08:00', sourceEventId: 'e1' }).duplicate, true);
  let kid = s.meds({ memberId: 'kid' }).recent[0];
  assert.deepEqual([kid.canTakeNow, kid.waitMinutes, kid.nextAllowedAt], [false, 240, '2026-11-20T06:00:00.000Z']);
  now = Date.parse('2026-11-20T14:30:00+08:00');
  kid = s.meds({ memberId: 'kid' }).recent[0];
  assert.equal(kid.canTakeNow, true);
  assert.throws(() => s.logDose({ memberId: 'kid', medication: '美林', takenAt: '2026-11-21T08:00:00+08:00' }), /future/);
  const other = s.logDose({ memberId: 'owner', medication: '感冒灵', takenAt: '2026-11-20T09:00:00+08:00', sourceEventId: 'e2' });
  assert.equal(other.inCabinet, false);                                          // still recorded; no interval to compute
  assert.equal(s.meds({ memberId: 'owner' }).recent[0].canTakeNow, null);
});

test('exercise: statebar workouts add up per member for the week; a replay is not counted twice', () => {
  const s = stock();
  s.logWorkout({ memberId: 'owner', activity: '游泳', date: '2026-11-19', durationMin: 40, sourceEventId: 'w1' });
  assert.equal(s.logWorkout({ memberId: 'owner', activity: '游泳', date: '2026-11-19', durationMin: 40, sourceEventId: 'w1' }).duplicate, true);
  s.logWorkout({ memberId: 'owner', activity: '跑步', date: '2026-11-10', sourceEventId: 'w2' });
  assert.throws(() => s.logWorkout({ memberId: 'owner', activity: '跑步', date: '2026-11-21' }), /today or earlier/);
  const me = s.workouts({ memberId: 'owner' }).members[0];
  assert.deepEqual([me.sessionsThisWeek, me.minutesThisWeek, me.recent.length], [1, 40, 2]);
});

test('medicine: doses said before the box was registered match it later; filling in the box keeps what was there; a dose can be fixed or removed on the user words', () => {
  const s = stock();
  // What happened on 11-23: two supplements said by short names, the cabinet still empty.
  const d3 = s.logDose({ memberId: 'owner', medication: 'd3', takenAt: '2026-11-20T00:33:00+08:00', amount: '1颗', sourceEventId: 'e1' });
  s.logDose({ memberId: 'owner', medication: '维生素b族', takenAt: '2026-11-20T00:33:00+08:00', amount: '1颗', sourceEventId: 'e2' });
  const saved = s.medSave({ name: '维生素D3软胶囊', aliases: ['d3', '维生素D3'], forMembers: ['owner'], dose: '每粒2000 IU' });
  assert.deepEqual(saved.dosesLinked.map(x => x.said), ['d3']);
  assert.equal(s.meds({ memberId: 'owner' }).recent.find(r => r.medication === '维生素D3软胶囊').note, '没登记用药间隔，无法判断'); // in the cabinet now
  // Filling in later: only the new field; aliases, members and dose stay.
  const id = saved.medication.id;
  const later = s.medSave({ medicationId: id, strength: '50µg' }).medication;
  assert.deepEqual([later.strength, later.aliases, later.forMembers, later.dose], ['50µg', ['d3', '维生素D3'], ['owner'], '每粒2000 IU']);
  // A second entry for the same box is refused, not made.
  assert.throws(() => s.medSave({ name: 'D3', aliases: ['d3'] }), /已经是药箱里「维生素D3软胶囊」/);
  // Corrections need the user words; the old values are kept in the edit history.
  assert.throws(() => s.fixDose({ doseId: d3.id, amount: '2颗' }), /userWords/);
  const fixed = s.fixDose({ doseId: d3.id, amount: '2颗', userWords: '那颗D3其实是两颗', by: '主助手' });
  assert.deepEqual([fixed.was.amount, fixed.now.amount, fixed.now.inCabinet], ['1颗', '2颗', true]);
  const b = s.timeline({ memberIds: ['owner'] }).members[0].events.find(e => e.medication === '维生素b族');
  assert.equal(b.inCabinet, false);
  s.fixDose({ doseId: b.doseId, remove: true, userWords: '维生素B那次记重了' });
  assert.deepEqual(s.timeline({ memberIds: ['owner'] }).members[0].events.map(e => [e.medication, e.amount]), [['维生素D3软胶囊', '2颗']]);
  assert.throws(() => s.fixDose({ doseId: b.doseId, amount: '1颗', userWords: '再改一次' }), /没有这次服药/);
});

test('medicine: a box registered by an older version still picks up its earlier doses when the plugin starts', () => {
  const database = new DatabaseSync(':memory:');
  const s = createHomeStock({ database, now: at(T0) });
  s.logDose({ memberId: 'owner', medication: 'd3', takenAt: '2026-11-20T00:33:00+08:00', sourceEventId: 'e1' });
  // As the old medSave left it: the box saved, the dose never matched.
  database.prepare("INSERT INTO medications(id,name,aliases,updated_at) VALUES('med_x','维生素D3软胶囊','[\"d3\"]','2026-11-20')").run();
  const again = createHomeStock({ database, now: at(T0) });
  assert.equal(again.timeline({ memberIds: ['owner'] }).members[0].events[0].inCabinet, true);
});

test('medicine: alias and name matching is case-insensitive (D3 matches d3, 维生素B族 matches 维生素b族)', () => {
  const s = stock();
  const saved = s.medSave({ name: '维生素D3软胶囊', aliases: ['d3', '维生素D3'], forMembers: ['owner'], dose: '2000 IU' });
  const dose = s.logDose({ memberId: 'owner', medication: 'D3', takenAt: '2026-11-20T08:00:00+08:00', amount: '1粒', sourceEventId: 'case-1' });
  assert.equal(dose.inCabinet, true);
  assert.equal(dose.medicationId, saved.medication.id);
  assert.equal(dose.medication, '维生素D3软胶囊');
  assert.throws(() => s.medSave({ name: '维生素D3测试', aliases: ['D3'] }), /已经是药箱里/);
});

test('fridge: packaged goods, flavors, dairy, eggs, dry staples and frozen items get sensible shelf life and category', () => {
  const s = stock();
  const cases = [
    // [name, storage, expectedCategory, expectedStorage, minDays, maxDays]
    ['奇多日式牛排味玉米棒', '常温', '零食', '常温', 90, 200],
    ['快乐猴手撕传统猪肉脯', '常温', '零食', '常温', 90, 200],
    ['快乐猴牛排味苦荞片', '常温', '零食', '常温', 90, 200],
    ['祯香肥牛味大豆素肉', '常温', '零食', '常温', 90, 200],
    ['欣和葱伴侣6月香豆瓣酱', '常温', '调料', '常温', 150, 365],
    ['乐事意大利香浓红烩味薯片', '常温', '零食', '常温', 90, 200],
    ['香葱苏打饼干', undefined, '零食', '常温', 90, 200],
    ['小象冻干香蕉片黑巧克力', undefined, '零食', '常温', 150, 365],
    ['小象深层饮用天然水', undefined, '饮料', '常温', 150, 365],
    ['NB椰汁', undefined, '饮料', '常温', 150, 365],
    ['快乐猴甄选东北长粒香米', '常温', '主食', '常温', 150, 365],
    ['快乐猴柳州螺蛳粉', '常温', '主食', '常温', 150, 365],
    ['象大厨香菇牛肉韩式拉面', undefined, '主食', '常温', 150, 365],
    ['认养一头牛零乳糖牛奶', undefined, '蛋奶豆制品', '常温', 90, 180],
    ['小象5.0蛋白高钙低脂牛奶', '冷藏', '蛋奶豆制品', '冷藏', 7, 14],
    ['简爱莓莓优格风味发酵乳', '冷藏', '蛋奶豆制品', '冷藏', 10, 21],
    ['鲜鸡蛋', undefined, '蛋奶豆制品', '冷藏', 18, 30],
    ['巧克力脆皮冰淇淋', undefined, '零食', '冷冻', 120, 365],
    ['水饺（口味待核）', undefined, '主食', '冷冻', 60, 180],
    ['原味醇肉火山石烤肠', undefined, '肉禽水产', '冷冻', 60, 180],
    ['蟹黄风味松松小贝蛋糕', undefined, '零食', '常温', 3, 7],
    ['红豆山药饼面包', undefined, '主食', '常温', 4, 7],
    ['快乐猴双色开花馒头（紫薯味+南瓜味）', undefined, '主食', '冷藏', 5, 10],
    ['象大厨低GI益生元红枣粗粮馒头', undefined, '主食', '冷藏', 5, 10],
    ['象大厨流心黑芝麻包', undefined, '主食', '冷藏', 5, 10],
    ['象大厨猪肉笋丁纸皮烧麦', undefined, '主食', '冷藏', 5, 10],
    ['象大厨黑猪肉重庆豌杂小面', '冷藏', '主食', '冷藏', 10, 20],
    ['鸡蛋小油条', undefined, '主食', '冷藏', 5, 10],
    ['小象烘焙鸡蛋火腿松松三明治', undefined, '主食', '冷藏', 2, 4],
    ['煌上煌非遗技艺手撕酱鸭（香辣味）', undefined, '熟食', '冷藏', 5, 10],
    ['象大厨口口脆乳黄瓜', '冷藏', '熟食', '冷藏', 20, 45],
    ['东北酸菜', '冷藏', '蔬菜', '冷藏', 20, 45],
    ['周黑鸭趣享卤鸭掌', undefined, '熟食', '冷藏', 5, 10],
    ['蒜苔', undefined, '蔬菜', '冷藏', 4, 7],
    ['洋葱', undefined, '蔬菜', '常温', 18, 30],
    ['小米椒', '冷藏', '蔬菜', '冷藏', 5, 10],
    ['香猕猴桃', undefined, '水果', '冷藏', 7, 14],
    ['蜜薯', '常温', '蔬菜', '常温', 18, 30],
    ['国产鲜牛腩', '冷藏', '肉禽水产', '冷藏', 2, 4],
  ];
  const added = s.pantryAdd({ items: cases.map(([name, storage]) => ({ name, ...(storage ? { storage } : {}) })) }).added;
  const list = s.pantry().items;
  for (const [name, , expCat, expStor, minD, maxD] of cases) {
    const item = list.find(i => i.name === name);
    assert.ok(item, `missing ${name}`);
    assert.equal(item.category, expCat, `${name} category: got ${item.category}, expected ${expCat}`);
    assert.equal(item.storage, expStor, `${name} storage: got ${item.storage}, expected ${expStor}`);
    assert.ok(item.daysLeft >= minD && item.daysLeft <= maxD, `${name} daysLeft=${item.daysLeft} not in [${minD}, ${maxD}]`);
  }
  assert.equal(added.length, cases.length);
});

test('fridge: pantryReestimate fixes common-basis bad dates without touching stated dates', () => {
  const db = new DatabaseSync(':memory:');
  const s = createHomeStock({ database: db, now: at(T0) });
  // Simulate legacy broken rows in DB: rice expiring in 3 days (common) and stated milk
  s.pantryAdd({ items: [{ name: '快乐猴甄选东北长粒香米', storage: '常温' }, { name: '鲜奶', expiresOn: '2026-11-24' }] });
  db.prepare("UPDATE pantry_items SET expires_date='2026-11-23' WHERE name='快乐猴甄选东北长粒香米'").run();
  const preview = s.pantryReestimate({ dryRun: true });
  assert.equal(preview.updatedCount, 1);
  assert.equal(preview.changes[0].name, '快乐猴甄选东北长粒香米');
  assert.equal(s.pantry().items.find(i => i.name === '快乐猴甄选东北长粒香米').expiresOn, '2026-11-23', 'dryRun writes nothing');
  const applied = s.pantryReestimate({ dryRun: false, by: 'migration' });
  assert.equal(applied.updatedCount, 1);
  assert.equal(s.pantry().items.find(i => i.name === '快乐猴甄选东北长粒香米').expiresOn, '2027-05-19');
  assert.equal(s.pantry().items.find(i => i.name === '鲜奶').expiresOn, '2026-11-24', 'stated date untouched');
});

test('fridge: pantryAlerts categorizes expired, today, and soon items and stays quiet when fresh', () => {
  const db = new DatabaseSync(':memory:');
  const s = createHomeStock({ database: db, now: at(T0) });
  // Empty fridge -> 0 alerts, empty summary
  const empty = s.pantryAlerts();
  assert.equal(empty.totalAlerts, 0);
  assert.equal(empty.summary, '');

  s.pantryAdd({ items: [
    { name: '鲜牛肉', expiresOn: '2026-11-18' }, // -2d expired
    { name: '剩菜', expiresOn: '2026-11-20' },   // 0d today
    { name: '菠菜', expiresOn: '2026-11-22' },   // +2d soon
    { name: '香米', expiresOn: '2027-05-19' },   // far away
  ] });
  const a = s.pantryAlerts({ soonDays: 2 });
  assert.equal(a.expiredCount, 1);
  assert.equal(a.expiringTodayCount, 1);
  assert.equal(a.expiringSoonCount, 1);
  assert.equal(a.totalAlerts, 3);
  assert.equal(a.expired[0].name, '鲜牛肉');
  assert.equal(a.expired[0].daysLeft, -2);
  assert.equal(a.expiringToday[0].name, '剩菜');
  assert.equal(a.expiringSoon[0].name, '菠菜');
  assert.match(a.summary, /1 件已过期/);
  assert.match(a.summary, /1 件今天到期/);
  assert.match(a.summary, /1 件 2 天内到期/);

  const tight = s.pantryAlerts({ soonDays: 0 });
  assert.equal(tight.expiringSoonCount, 0);
  assert.equal(tight.totalAlerts, 2);
});

test('fridge: seasoned perishables, sprouts, cooked rice, flavored dairy and 绝味 never misclassify as 180d shelf-stable', () => {
  const db = new DatabaseSync(':memory:');
  const s = createHomeStock({ database: db, now: at(T0) });
  const cases = [
    ['黑胡椒牛排', '肉禽水产', '冷藏', 2, 4],
    ['黑胡椒鸡胸肉', '肉禽水产', '冷藏', 2, 4],
    ['孜然羊肉', '肉禽水产', '冷藏', 2, 4],
    ['啤酒鸭', '肉禽水产', '冷藏', 2, 4],
    ['红糖馒头', '主食', '冷藏', 5, 10],
    ['蜂蜜蛋糕', '零食', '常温', 3, 7],
    ['蜂蜜吐司', '主食', '常温', 3, 7],
    ['咖啡蛋糕', '零食', '常温', 3, 7],
    ['沙拉酱三明治', '主食', '冷藏', 2, 4],
    ['冰糖葫芦', '零食', '冷藏', 2, 4],
    ['绿豆芽', '蔬菜', '冷藏', 3, 5],
    ['黄豆芽', '蔬菜', '冷藏', 3, 5],
    ['大米饭', '熟食', '冷藏', 1, 3],
    ['鸡蛋炒饭', '熟食', '冷藏', 1, 3],
    ['乳酸菌饮料', '蛋奶豆制品', '冷藏', 10, 21],
    ['巧克力酸奶', '蛋奶豆制品', '冷藏', 10, 21],
    ['核桃牛奶', '蛋奶豆制品', '冷藏', 7, 14],
    ['巧克力牛奶', '蛋奶豆制品', '冷藏', 7, 14],
    ['绝味鸭架', '熟食', '冷藏', 5, 10],
    ['绝味藕片', '熟食', '冷藏', 5, 10],
    // Genuine condiments still classify as 调料 / 常温 180d
    ['黑胡椒粉', '调料', '常温', 150, 365],
    ['海天番茄酱320g', '调料', '常温', 150, 365],
    ['丘比沙拉酱', '调料', '常温', 150, 365],
    ['百花蜂蜜', '调料', '常温', 150, 365],
    ['老冰糖', '调料', '常温', 150, 365],
  ];
  s.pantryAdd({ items: cases.map(([name]) => ({ name })) });
  const list = s.pantry().items;
  for (const [name, expCat, expStor, minD, maxD] of cases) {
    const item = list.find(i => i.name === name);
    assert.ok(item, `missing ${name}`);
    assert.equal(item.category, expCat, `${name} category: got ${item.category}, expected ${expCat}`);
    assert.equal(item.storage, expStor, `${name} storage: got ${item.storage}, expected ${expStor}`);
    assert.ok(item.daysLeft >= minD && item.daysLeft <= maxD, `${name} daysLeft=${item.daysLeft} not in [${minD}, ${maxD}]`);
  }
});

test('fridge & meds: invalid calendar dates (e.g. 2026-02-30) are rejected cleanly', () => {
  const db = new DatabaseSync(':memory:');
  const s = createHomeStock({ database: db, now: at(T0) });
  assert.throws(() => s.pantryAdd({ items: [{ name: '牛奶', expiresOn: '2026-02-30' }] }), /valid YYYY-MM-DD/);
  assert.throws(() => s.pantryAdd({ items: [{ name: '牛奶', expiresOn: '2026-13-01' }] }), /valid YYYY-MM-DD/);
  const { added } = s.pantryAdd({ items: [{ name: '牛奶' }] });
  assert.throws(() => s.pantryEdit({ itemId: added[0].id, expiresOn: '2026-02-29' }), /valid YYYY-MM-DD/);
  assert.throws(() => s.medSave({ name: '布洛芬', expiresOn: '2026-13' }), /valid YYYY-MM/);
  assert.throws(() => s.medSave({ name: '布洛芬', expiresOn: '2026-02-30' }), /valid YYYY-MM/);
});
