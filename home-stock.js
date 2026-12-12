/**
 * Things the household keeps: the fridge (pantry) and the medicine cabinet. Shared by the family, so they
 * live in the household database, not in any member's ledger.
 *
 * Pantry (O51, the owner's 11-17 idea): a receipt or a sentence puts food in; cooking takes it out. Amounts
 * are whatever was said ("600g", "4根", "600g/四根") — the agent reads them, the ledger does no arithmetic.
 * Each item gets an expiry from what the agent estimated or a common shelf life, so "what goes off soon"
 * can be asked.
 *
 * Medicine cabinet (O40): what is at home, for whom, the dose and the minimum gap between doses. A dose taken
 * is the member's real state: it arrives from statebar (checked against the owner's words), never from the
 * agent directly, and gives "when can the next one be taken".
 */
import { randomUUID } from 'node:crypto';

// Different words for the same food (青瓜 is 黄瓜). The first word of a group is the one the others become,
// so "用了青瓜" finds the 黄瓜 in the fridge and the shelf-life rules below need only one spelling.
export const FOOD_SYNONYMS = [
  ['黄瓜', '青瓜'], ['番茄', '西红柿', '圣女果', '小番茄'], ['土豆', '马铃薯', '洋芋'], ['西兰花', '青花菜', '西蓝花'], ['花菜', '菜花', '花椰菜'],
  ['香菜', '芫荽'], ['红薯', '地瓜', '番薯', '蜜薯', '紫薯'], ['玉米', '苞米', '包谷'], ['胡萝卜', '红萝卜'], ['青菜', '上海青', '小油菜'],
  ['猕猴桃', '奇异果'], ['卷心菜', '包菜', '圆白菜'], ['大米', '长粒香米', '东北香米', '五常大米', '香米'],
];
const SYNONYM_OF = new Map(FOOD_SYNONYMS.flatMap(([main, ...rest]) => rest.map(word => [word, main])));
const SYNONYM_RE = new RegExp([...SYNONYM_OF.keys()].sort((a, b) => b.length - a.length).join('|'), 'g');
export const foodKey = name => String(name ?? '').trim().replace(SYNONYM_RE, w => SYNONYM_OF.get(w));
// Same food for matching an ingredient to the fridge: equal after synonyms, or one name inside the other (鸡胸肉 / 鸡胸).
export const sameFood = (a, b) => { const x = foodKey(a), y = foodKey(b); return !!x && !!y && (x === y || x.includes(y) || y.includes(x)); };

// Strip parenthetical and prefix flavor descriptors ("牛排味", "蟹黄风味", "（紫薯味+南瓜味）")
// before inferring category & shelf life, so flavor words never hijack the actual product.
export function stripFlavors(name) {
  const raw = String(name ?? '').trim();
  const cleaned = raw
    .replace(/[（(][^）)]*(?:风味|口味|味)[^）)]*[）)]/g, ' ')
    .replace(/(?<![卤调绝])[^\s（）()、,，/+]{1,12}?(?:风味|口味|(?<![卤调美风口绝])味)(?=[\u4e00-\u9fa5A-Za-z0-9]{2,})/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || raw;
}
const classifyKey = name => foodKey(stripFlavors(name));

function isValidDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// Head-aware condiment matcher: unambiguous sauces/oils match anywhere, while seasoning words that
// commonly modify dishes/bakery (黑胡椒牛排, 孜然羊肉, 红糖馒头, 蜂蜜蛋糕, 沙拉酱三明治, 冰糖葫芦)
// only match when they are the product head (not followed by CJK food nouns).
const CONDIMENT_RE = /(?:豆瓣酱|辣椒酱|拌饭酱|黄豆酱|甜面酱|蚝油|酱油|生抽|老抽|米醋|陈醋|香醋|白醋|^醋$|料酒|食用油|花生油|菜籽油|橄榄油|玉米油|香油|麻油|鸡精|味精|食盐|^盐$|淀粉|生粉|八角|桂皮|香料|调料|火锅底料|腐乳)|(?:番茄酱|沙拉酱|芝麻酱|花生酱|白糖|冰糖|红糖|蜂蜜|花椒|胡椒|孜然)(?:粉|粒|碎|酱|膏|浆|块|罐|瓶|袋|装)?(?![\u4e00-\u9fa5])/;

// How the food is kept. Not said = the usual way for that food (rule `home`), shown as assumed.
export const STORAGE = { fridge: '冷藏', freezer: '冷冻', room: '常温' };
const STORAGE_WORDS = { 冷藏: 'fridge', 冷冻: 'freezer', 常温: 'room' };
// Common shelf life in days per way of keeping, used only when the agent gives none: a rough guess to put things
// in order of use, not a food-safety verdict. First match wins on classifyKey(name) (flavors stripped, synonyms normalized).
// Order matters: freeze-dried, frozen, head-condiments, fresh bakery/sandwiches/leftovers, dairy, drinks,
// dry staples (with sprout/cooked-rice lookaheads), snacks, pickled/braised, and eggs MUST precede raw meat/veg.
export const SHELF_LIFE = [
  // 1. Freeze-dried & dry goods (must precede 冻 / 菇 / 蔬菜 / 水果)
  { re: /冻干|干香菇|干木耳|干贝|干海带|紫菜|银耳|葡萄干|红枣干|果干|干辣椒|茶叶|茶包/, fridge: 180, room: 180, freezer: 365, home: 'room' },
  // 2. Ice cream & frozen treats
  { re: /冰淇淋|雪糕|冰棒|冰棍|雪泥|冰激凌/, fridge: 0, room: 0, freezer: 180, home: 'freezer' },
  // 3. Explicit frozen items & frozen dim-sum / sausages
  { re: /冷冻|速冻|冻肉|冻虾|冻鱼|水饺|饺子(?!皮)|馄饨|抄手|汤圆|手抓饼|抓饼|烤肠|火山石烤肠|脆皮肠|肉丸|鱼丸|贡丸|牛丸|虾滑|鸡米花|鸡块|培根/, fridge: 3, room: 0, freezer: 90, home: 'freezer' },
  // 4. Condiments, sauces, oils & seasonings (head-aware so 黑胡椒牛排 / 红糖馒头 / 蜂蜜蛋糕 never match)
  { re: CONDIMENT_RE, fridge: 180, room: 180, freezer: 365, home: 'room' },
  // 5. Sandwiches, fresh cream pastries & candied hawthorn (before bakery/dairy/eggs/meat)
  { re: /三明治|汉堡|饭团|寿司|慕斯|提拉米苏|奶油蛋糕|鲜奶蛋糕|泡芙|蛋挞|布丁|双皮奶|糖葫芦/, fridge: 3, room: 1, freezer: 30, home: 'fridge' },
  // 6. Short-life bakery & cakes (before drinks/dry beans/snacks so 咖啡蛋糕/红豆山药饼面包/蜂蜜吐司 match here)
  { re: /小贝|蛋糕|面包|吐司|可颂|贝果|碱水|欧包|肉松饼|绿豆糕|蛋黄酥|月饼|华夫饼|松饼/, fridge: 7, room: 5, freezer: 30, home: 'room' },
  // 7. Steamed buns, dumpling wrappers, youtiao (before dairy/eggs/beans/meat)
  { re: /馒头|包子|芝麻包|花卷|烧麦|烧卖|小油条|油条|发糕|窝头|年糕|饺子皮|馄饨皮/, fridge: 7, room: 3, freezer: 60, home: 'fridge' },
  // 8. Leftovers, cooked rice & fresh deli (before eggs/dry rice so 鸡蛋炒饭 & 大米饭 get 2d, not 21d/180d)
  { re: /剩菜|熟食|卤味|卤肉|凉拌|双档|大杂烩|盒饭|便当|炒饭|大米饭|米饭/, fridge: 2, room: 0, freezer: 30, home: 'fridge' },
  // 9. Dairy (before drinks & snacks so 乳酸菌饮料 / 巧克力酸奶 / 核桃牛奶 match Dairy)
  { re: /酸奶|优格|发酵乳|乳酸菌|养乐多|奶酪|芝士|乳酪|黄油|淡奶油/, fridge: 14, room: 1, freezer: 60, home: 'fridge' },
  { re: /零乳糖牛奶|纯牛奶|常温奶|特仑苏|金典|盒装奶|旺仔牛奶/, fridge: 14, room: 120, freezer: 30, home: 'room' },
  { re: /鲜奶|鲜牛奶|巴氏|低脂牛奶|全脂牛奶|脱脂牛奶|高钙.*牛奶|牛奶|牛乳/, fridge: 10, room: 1, freezer: 30, home: 'fridge' },
  // 10. Fresh short-life beverages vs shelf-stable bottled water / drinks / alcohol (guard 啤酒鸭)
  { re: /鲜榨|豆浆|鲜奶茶|现磨咖啡/, fridge: 2, room: 0, freezer: 30, home: 'fridge' },
  { re: /饮用水|天然水|矿泉水|纯净水|苏打水|气泡水|可乐|雪碧|汽水|椰汁|椰子水|杏仁露|核桃露|凉茶|茶饮|乌龙茶|绿茶|红茶|咖啡|果汁|饮料|啤酒(?!鸭|鸡|鹅|肉|鱼)|红酒(?!牛|炖)|白酒|葡萄酒|黄酒(?!鸡|虾)|清酒|精酿/, fridge: 180, room: 180, freezer: 180, home: 'room' },
  // 11. Dry grains, instant noodles, pasta & dry beans (negative lookaheads protect 绿豆芽/黄豆芽/大米饭/红豆包)
  { re: /大米(?!饭)|东北米|糯米|糙米|小米(?!椒)|燕麦|麦片|挂面|意面|方便面|泡面|韩式拉面|拉面|螺蛳粉|酸辣粉|米粉|米线|河粉|粉丝|粉条|面粉|玉米面|绿豆(?!芽|糕|沙|汤|冰)|红豆(?!包|沙|糕|饼|吐司|面包|汤|冰)|黄豆(?!芽|腐|浆|酱)|黑豆(?!浆|腐)|杂粮|干面/, fridge: 180, room: 180, freezer: 365, home: 'room' },
  // 12. Chilled fresh/semi-fresh noodles & meal kits
  { re: /豌杂小面|重庆小面|小面|鲜面|湿面|碱面|乌冬|冷面|拌面/, fridge: 14, room: 5, freezer: 60, home: 'fridge' },
  // 13. Packaged snacks, jerky, crackers, chips, nuts & candy (before 葱 / 玉米 / 猪肉 / 牛肉 / 桃 / 蛋)
  { re: /薯片|薯条|锅巴|玉米棒|爆米花|饼干|苏打饼|曲奇|威化|苦荞片|米饼|仙贝|虾条|虾片|辣条|素肉|豆干|魔芋爽|猪肉脯|牛肉干|肉干|肉松(?!小贝|三明治)|鱼干|鱿鱼丝|海苔|坚果|核桃|巴旦木|腰果|开心果|花生|瓜子|杏仁|巧克力|糖果|果冻|软糖|口香糖|蛋卷|沙琪玛|蛋黄派|麻花|零食/, fridge: 120, room: 120, freezer: 180, home: 'room' },
  // 14. Pickled / cured / canned goods & packaged braised snacks (before 黄瓜 / 鸭 / 猪 / 菜)
  { re: /酸菜|泡菜|榨菜|乳黄瓜|酱黄瓜|萝卜干|梅干菜|橄榄菜|外婆菜|雪菜|腌菜|咸菜|罐头|午餐肉|火腿肠|火腿|腊肉|腊肠|香肠|萨拉米/, fridge: 30, room: 30, freezer: 90, home: 'fridge' },
  { re: /周黑鸭|煌上煌|绝味|卤鸭|酱鸭|鸭脖|鸭掌|鸭翅|凤爪|鸡爪|卤蛋/, fridge: 7, room: 2, freezer: 60, home: 'fridge' },
  // 15. Eggs (before 鸡 / 鸭)
  { re: /皮蛋|松花蛋|咸鸭蛋|咸蛋/, fridge: 90, room: 60, freezer: 90, home: 'room' },
  { re: /鸡蛋|鲜鸡蛋|土鸡蛋|鸭蛋|鹅蛋|鹌鹑蛋|鲜蛋|^蛋$/, fridge: 21, room: 10, freezer: 30, home: 'fridge' },
  // 16. Tofu & fresh soy products / bean sprouts
  { re: /豆腐|豆皮|千张|百叶|绿豆芽|黄豆芽|豆芽|腐竹/, fridge: 4, room: 1, freezer: 30, home: 'fridge' },
  // 17. Leafy greens & fresh stems (鸡毛菜 before 鸡; 蒜苔/蒜苗 before 蒜; 洋葱 before 葱)
  { re: /洋葱/, fridge: 30, room: 21, freezer: 60, home: 'room' },
  { re: /鸡毛菜|菠菜|生菜|油麦|空心菜|小白菜|青菜|韭菜|香菜|小葱|香葱|大葱|葱花|^葱$|蒜苗|茼蒿|苋菜|莴笋叶/, fridge: 4, room: 1, freezer: 30, home: 'fridge' },
  { re: /蒜苔|蒜薹|蘑菇|香菇|平菇|金针菇|杏鲍菇|口蘑|蟹味菇|白玉菇|鲜菇|菇|菌|鲜木耳/, fridge: 5, room: 2, freezer: 30, home: 'fridge' },
  // 18. Fresh seafood & raw meat
  { re: /鱼|虾|蟹|贝|海鲜|蛤|鱿|生蚝|牡蛎|扇贝|花甲|带鱼|三文鱼|鲈鱼/, fridge: 2, room: 0, freezer: 60, home: 'fridge' },
  { re: /肉末|绞肉|肉馅/, fridge: 1, room: 0, freezer: 90, home: 'fridge' },
  { re: /鸡|鸭|鹅|猪|牛|羊|肉|排骨|肝|腩|翅/, fridge: 3, room: 0, freezer: 90, home: 'fridge' },
  // 19. Other vegetables
  { re: /小米椒|杭椒|线椒|彩椒|青椒|皱皮椒|辣椒/, fridge: 7, room: 3, freezer: 30, home: 'fridge' },
  { re: /黄瓜|西葫芦|茄子|豆角|四季豆|毛豆|豌豆|荷兰豆|西兰花|花菜|芦笋|秋葵|玉米|芹菜|西芹|莴笋|春笋|竹笋|藕|莲藕/, fridge: 5, room: 3, freezer: 30, home: 'fridge' },
  { re: /番茄/, fridge: 7, room: 4, freezer: 30, home: 'fridge' },
  { re: /冬瓜|白菜|大白菜|娃娃菜|卷心菜|紫甘蓝|胡萝卜|萝卜/, fridge: 14, room: 7, freezer: 60, home: 'fridge' },
  { re: /土豆|红薯|南瓜|老姜|生姜|姜|大蒜|蒜头|^蒜$|山药|芋/, fridge: 21, room: 21, freezer: 60, home: 'room' },
  // 20. Fruits (猕猴桃 before 桃)
  { re: /猕猴桃|冬枣|鲜枣|青枣|李子|杏|火龙果|木瓜|菠萝|凤梨|西瓜|哈密瓜|甜瓜|香瓜|牛油果/, fridge: 10, room: 5, freezer: 30, home: 'fridge' },
  { re: /苹果|橙|橘|桔|柑|柚|柠檬|梨|石榴|百香果/, fridge: 14, room: 7, freezer: 30, home: 'fridge' },
  { re: /香蕉/, fridge: 5, room: 5, freezer: 30, home: 'room' },
  { re: /草莓|蓝莓|树莓|桑葚|杨梅|葡萄|提子|樱桃|车厘子|桃|芒果|荔枝|龙眼|无花果|枇杷|柿|莓/, fridge: 5, room: 2, freezer: 30, home: 'fridge' },
];
const OTHER_FOOD = { fridge: 7, room: 7, freezer: 60, home: 'fridge' };

// What kind of food, from its name (with flavors stripped), to group the fridge list. First match wins.
export const FOOD_CATEGORIES = [
  ['调料', CONDIMENT_RE],
  ['熟食', /周黑鸭|煌上煌|绝味|卤鸭|酱鸭|鸭脖|鸭掌|鸭翅|凤爪|鸡爪|卤蛋|剩菜|熟食|卤味|卤肉|凉拌|双档|大杂烩|乳黄瓜|酱黄瓜|榨菜|外婆菜|香干|大米饭|米饭|盒饭|便当|炒饭/],
  ['主食', /小面|面条|挂面|拉面|乌冬|意面|方便面|泡面|螺蛳粉|酸辣粉|米粉|米线|河粉|粉丝|粉条|水饺|饺子|馄饨|抄手|包子|芝麻包|馒头|花卷|烧麦|烧卖|油条|手抓饼|三明治|汉堡|饭团|吐司|面包|可颂|贝果|大米(?!饭)|东北米|糯米|糙米|小米(?!椒)|年糕|汤圆|燕麦|麦片|面粉|发糕|窝头/],
  ['蛋奶豆制品', /牛奶|鲜奶|牛乳|酸奶|发酵乳|优格|乳酸菌|养乐多|乳酪|奶酪|芝士|黄油|淡奶油|鸡蛋|鸭蛋|鹅蛋|鹌鹑蛋|鲜蛋|皮蛋|咸蛋|^蛋$|豆腐|豆皮|千张|腐竹|百叶/],
  ['零食', /冻干|蛋糕|泡芙|饼干|苏打饼|曲奇|威化|苦荞片|锅巴|辣条|薯片|薯条|玉米棒|爆米花|巧克力|冰淇淋|雪糕|冰棒|糖葫芦|糖果|果冻|软糖|坚果|核桃|巴旦木|腰果|开心果|花生|瓜子|杏仁|海苔|零食|小贝|蛋挞|布丁|猪肉脯|牛肉干|肉干|素肉|豆干|魔芋爽|仙贝|虾条|虾片|蛋卷|沙琪玛|蛋黄派|麻花/],
  ['饮料', /啤酒(?!鸭|鸡|鹅|肉|鱼)|红酒(?!牛|炖)|白酒|葡萄酒|黄酒(?!鸡|虾)|清酒|精酿|饮用水|天然水|矿泉水|纯净水|苏打水|气泡水|椰子水|椰汁|果汁|汽水|可乐|雪碧|饮料|咖啡|茶饮|乌龙茶|绿茶|红茶|奶茶|豆浆|凉茶/],
  ['水果', /猕猴桃|奇异果|莓|葡萄|提子|苹果|梨|桃|李|杏|冬枣|鲜枣|枣|橙|橘|桔|柑|柚|柠檬|香蕉|芒果|西瓜|哈密瓜|甜瓜|香瓜|菠萝|凤梨|榴莲|荔枝|龙眼|樱桃|车厘子|石榴|柿|火龙果|木瓜|牛油果|百香果|水果/],
  ['蔬菜', /酸菜|泡菜|绿豆芽|黄豆芽|豆芽|菜|葱|姜|蒜|(?<!胡|花)椒|瓜|茄|豆角|四季豆|豌豆|毛豆|番茄|萝卜|土豆|红薯|薯|芋|山药|南瓜|洋葱|菇|菌|木耳|笋|藕|芹|苋|蒿|西兰花|花菜|韭|玉米|芦笋|秋葵/],
  ['肉禽水产', /烤肠|脆皮肠|火腿|培根|腊肉|腊肠|香肠|午餐肉|鸡|鸭|鹅|猪|牛|羊|肉|排骨|肝|腩|翅|鱼|虾|蟹|贝|海鲜|蛤|鱿|蚝|海参/],
];
export const foodCategory = name => (FOOD_CATEGORIES.find(([, re]) => re.test(classifyKey(name))) ?? ['其他'])[0];
const DAY = 86400000;
export const shelfRule = name => SHELF_LIFE.find(r => r.re.test(classifyKey(name))) ?? OTHER_FOOD;
const storageOf = v => {
  if (v == null || v === '') return null;
  const s = STORAGE_WORDS[v] ?? v;
  if (!Object.hasOwn(STORAGE, s)) throw Error('storage must be 冷藏/冷冻/常温 (fridge/freezer/room)');
  return s;
};

export function createHomeStock({ database, now = () => new Date(), timeZone = 'Asia/Shanghai', foodName = null }) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS pantry_items (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, quantity TEXT NOT NULL DEFAULT '', note TEXT,
      added_date TEXT NOT NULL, expires_date TEXT NOT NULL, expiry_basis TEXT NOT NULL,
      source TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'in', updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pantry_events (
      id TEXT PRIMARY KEY, item_id TEXT NOT NULL, at TEXT NOT NULL, action TEXT NOT NULL,
      before_quantity TEXT, after_quantity TEXT, note TEXT
    );
    CREATE TABLE IF NOT EXISTS stock_requests (request_id TEXT PRIMARY KEY, result_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS medications (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, aliases TEXT NOT NULL DEFAULT '[]', for_members TEXT NOT NULL DEFAULT '[]',
      dose TEXT NOT NULL DEFAULT '', min_interval_hours REAL, max_per_day INTEGER, note TEXT,
      active INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workouts (
      id TEXT PRIMARY KEY, member_id TEXT NOT NULL, date TEXT NOT NULL, activity TEXT NOT NULL,
      duration_min INTEGER, source TEXT NOT NULL, source_event_id TEXT UNIQUE, note TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS doses (
      id TEXT PRIMARY KEY, medication_id TEXT, medication_name TEXT NOT NULL, member_id TEXT NOT NULL,
      taken_at TEXT NOT NULL, amount TEXT, source TEXT NOT NULL, source_event_id TEXT UNIQUE, note TEXT
    );
    CREATE TABLE IF NOT EXISTS symptom_events (
      id TEXT PRIMARY KEY, member_id TEXT NOT NULL, episode_id TEXT NOT NULL, symptom TEXT NOT NULL, symptom_key TEXT,
      status TEXT NOT NULL, at TEXT NOT NULL, source TEXT NOT NULL, source_event_id TEXT UNIQUE,
      voided_at TEXT, void_reason TEXT, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_symptom_events_member ON symptom_events(member_id, at);
    CREATE TABLE IF NOT EXISTS dose_links (
      id TEXT PRIMARY KEY, member_id TEXT NOT NULL, dose_id TEXT NOT NULL, episode_id TEXT NOT NULL,
      user_words TEXT NOT NULL, created_at TEXT NOT NULL, removed_at TEXT
    );`);
  // Additive migrations (nullable columns; old rows stay as they were).
  const addColumn = (table, column, type) => {
    if (!database.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  };
  addColumn('pantry_items', 'food_id', 'TEXT');
  addColumn('pantry_items', 'added_by', 'TEXT'); // which client (agent, bot, the page) wrote it; not a member
  addColumn('pantry_events', 'by', 'TEXT');
  addColumn('pantry_items', 'storage', 'TEXT'); // fridge | freezer | room; NULL = not said (the food's usual way is assumed)
  addColumn('pantry_items', 'original_quantity', 'TEXT'); // the amount as first said; quantity is what is left now
  for (const c of ['ingredient', 'strength', 'form', 'expires_on', 'rule_source']) addColumn('medications', c, 'TEXT');
  for (const c of ['match', 'voided_at', 'void_reason', 'said_as']) addColumn('doses', c, 'TEXT');
  // Every hand correction of a dose (what it was, what it became, the user's words), so nothing is rewritten silently.
  database.exec(`CREATE TABLE IF NOT EXISTS dose_edits (
    id TEXT PRIMARY KEY, dose_id TEXT NOT NULL, at TEXT NOT NULL, by TEXT, action TEXT NOT NULL,
    before_json TEXT NOT NULL, after_json TEXT, user_words TEXT NOT NULL)`);
  const q = sql => database.prepare(sql);
  const today = () => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now());
  const plusDays = (date, n) => new Date(Date.parse(date + 'T12:00:00Z') + n * DAY).toISOString().slice(0, 10);
  const daysBetween = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / DAY);
  const text = (v, max = 120) => (typeof v === 'string' ? v.trim().slice(0, max) : v == null ? '' : String(v).slice(0, max));
  // A request id makes a retried write return its first result instead of writing twice.
  function once(requestId, write) {
    if (requestId) {
      const prev = q('SELECT result_json FROM stock_requests WHERE request_id=?').get(requestId);
      if (prev) return { ...JSON.parse(prev.result_json), duplicate: true };
    }
    database.exec('BEGIN');
    try {
      const result = write();
      if (requestId) q('INSERT INTO stock_requests VALUES(?,?)').run(requestId, JSON.stringify(result));
      database.exec('COMMIT');
      return result;
    } catch (e) { database.exec('ROLLBACK'); throw e; }
  }
  const event = (itemId, action, before, after, note, by) =>
    q('INSERT INTO pantry_events(id,item_id,at,action,before_quantity,after_quantity,note,by) VALUES(?,?,?,?,?,?,?,?)')
      .run(randomUUID(), itemId, now().toISOString(), action, before ?? null, after ?? null, note ?? null, text(by, 40) || null);

  // ---------- pantry ----------
  // A pantry item MAY point at a food-library entry (a packaged product, say); loose produce needs none.
  function checkFoodId(foodId) {
    if (foodId == null || foodId === '') return null;
    if (typeof foodId !== 'string' || foodId.length > 80) throw Error('foodId must be a food-library id');
    if (foodName && !foodName(foodId)) throw Error(`食品库里没有 ${foodId}`);
    return foodId;
  }
  function pantryAdd({ items, source = 'text', requestId, date, by } = {}) {
    if (!Array.isArray(items) || !items.length || items.length > 60) throw Error('items: 1–60 items');
    if (!['text', 'receipt', 'photo'].includes(source)) throw Error('source must be text, receipt or photo');
    const day = date ?? today();
    if (!isValidDate(day) || day > today()) throw Error('date must be today or earlier (YYYY-MM-DD)');
    return once(requestId, () => {
      const added = items.map(raw => {
        const name = text(raw?.name, 60);
        if (!name) throw Error('each item needs a name');
        const storage = storageOf(raw.storage);
        const rule = shelfRule(name);
        let expires, basis;
        if (raw.expiresOn) {
          if (!isValidDate(raw.expiresOn)) throw Error('expiresOn must be a valid YYYY-MM-DD date');
          expires = raw.expiresOn; basis = 'stated';
        } else if (raw.shelfLifeDays != null) {
          const d = Number(raw.shelfLifeDays);
          if (!Number.isFinite(d) || d < 0 || d > 3650) throw Error('shelfLifeDays must be 0–3650');
          expires = plusDays(day, Math.round(d)); basis = 'estimate';
        } else { expires = plusDays(day, rule[storage ?? rule.home]); basis = 'common'; }
        const id = 'p_' + randomUUID();
        const foodId = checkFoodId(raw.foodId);
        const qty = text(raw.quantity, 60);
        q('INSERT INTO pantry_items(id,name,quantity,note,added_date,expires_date,expiry_basis,source,status,updated_at,food_id,added_by,storage,original_quantity) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(id, name, qty, text(raw.note, 200) || null, day, expires, basis, source, 'in', now().toISOString(), foodId, text(by, 40) || null, storage, qty || null);
        event(id, 'add', null, qty, source, by);
        return { id, name, quantity: qty, expiresOn: expires, expiryBasis: basis, storage: STORAGE[storage ?? rule.home],
          ...(storage ? {} : { storageAssumed: true }), ...(foodId ? { foodId } : {}) };
      });
      return { ok: true, added };
    });
  }
  // Find an item in stock by id or by name (synonyms count: 青瓜 finds 黄瓜). Several entries of the same food
  // (bought on different days) are batches: by name, the one that goes off first is taken, and `batch` says so.
  function findItem({ itemId, name }) {
    if (itemId) {
      const row = q("SELECT * FROM pantry_items WHERE id=? AND status='in'").get(itemId);
      if (!row) throw Error('冰箱里没有这一条（可能已用完）');
      return { row, batch: null };
    }
    const n = text(name, 60);
    if (!n) throw Error('itemId or name required');
    const rows = q("SELECT * FROM pantry_items WHERE status='in' ORDER BY expires_date, added_date, rowid").all().filter(r => sameFood(r.name, n));
    if (!rows.length) throw Error(`冰箱里没有「${n}」`);
    const exact = rows.filter(r => foodKey(r.name) === foodKey(n));
    const pick = exact.length ? exact : rows;
    const kinds = [...new Set(pick.map(r => foodKey(r.name)))];
    if (kinds.length > 1) throw Error(`「${n}」对上好几样：${[...new Set(pick.map(r => r.name))].join('、')}，说清是哪个`);
    const row = pick[0];
    const batch = pick.length > 1 ? { picked: 'soonest', of: pick.length,
      note: `冰箱里有 ${pick.length} 批${row.name}，默认动了最先到期的那批（${row.added_date} 放进去、${row.expires_date} 到期）；不是这批就用 itemId 指明` } : null;
    return { row, batch };
  }
  // Cooking took some out: `remaining` is what is left, in the owner's words; empty/0/用完 = all used.
  function pantryUse({ itemId, name, remaining, note, requestId, by } = {}) {
    return once(requestId, () => {
      const { row, batch } = findItem({ itemId, name });
      return { ...useRow(row, remaining, note, by, batch), ...(batch ? { batch } : {}) };
    });
  }
  // The write itself, without a transaction of its own: the kitchen calls it inside "we cooked this".
  // `batch` (from findItem or the kitchen) is noted on the event when the batch was the default pick, not a named one.
  function useRow(row, remaining, note, by, batch = null) {
    const left = text(remaining, 60);
    const finished = left === '' || /^(0|零|没了|用完|吃完|空)/.test(left);
    q("UPDATE pantry_items SET quantity=?, status=?, updated_at=? WHERE id=?")
      .run(finished ? row.quantity : left, finished ? 'used' : 'in', now().toISOString(), row.id);
    event(row.id, finished ? 'used_up' : 'use', row.quantity, finished ? null : left,
      [text(note, 200), batch ? `默认最先到期的一批（共 ${batch.of} 批）` : ''].filter(Boolean).join('；') || null, by);
    return { ok: true, id: row.id, name: row.name, before: row.quantity, remaining: finished ? null : left, usedUp: finished };
  }
  const itemRow = itemId => q("SELECT * FROM pantry_items WHERE id=? AND status='in'").get(itemId ?? '');
  function pantryDiscard({ itemId, name, note, requestId, by } = {}) {
    return once(requestId, () => {
      const { row, batch } = findItem({ itemId, name });
      q("UPDATE pantry_items SET status='discarded', updated_at=? WHERE id=?").run(now().toISOString(), row.id);
      event(row.id, 'discard', row.quantity, null, [text(note, 200), batch ? `默认最先到期的一批（共 ${batch.of} 批）` : ''].filter(Boolean).join('；') || null, by);
      return { ok: true, id: row.id, name: row.name, discarded: true, ...(batch ? { batch } : {}) };
    });
  }
  // Correct an entry: quantity, name, expiry (e.g. "the milk says 11-28") or how it is kept. The amount first
  // said stays on the entry as originalQuantity. Moving it (冷藏→冷冻, thawed back) re-estimates a guessed expiry
  // from today; an expiry read off the package stays.
  function pantryEdit({ itemId, name, newName, quantity, expiresOn, foodId, storage, requestId, by } = {}) {
    return once(requestId, () => {
      const { row, batch } = findItem({ itemId, name });
      if (expiresOn != null && !isValidDate(expiresOn)) throw Error('expiresOn must be a valid YYYY-MM-DD date');
      const rule = shelfRule(row.name);
      const was = row.storage ?? rule.home;
      const keep = storage === undefined ? row.storage : storageOf(storage);
      const moved = storage !== undefined && keep != null && keep !== was;
      const next = { name: text(newName, 60) || row.name, quantity: quantity != null ? text(quantity, 60) : row.quantity,
        expires: expiresOn ?? row.expires_date, basis: expiresOn ? 'stated' : row.expiry_basis };
      if (moved && !expiresOn && row.expiry_basis !== 'stated') {
        // Into the freezer: frozen from today. Out of it, or somewhere shorter-lived: never later than it already was.
        const fresh = plusDays(today(), rule[keep]);
        next.expires = keep === 'freezer' ? fresh : (fresh < row.expires_date || was === 'freezer' ? fresh : row.expires_date);
        next.basis = 'common';
      }
      const food = foodId === undefined ? row.food_id : checkFoodId(foodId);
      q('UPDATE pantry_items SET name=?, quantity=?, expires_date=?, expiry_basis=?, food_id=?, storage=?, original_quantity=COALESCE(original_quantity, ?), updated_at=? WHERE id=?')
        .run(next.name, next.quantity, next.expires, next.basis, food, keep, row.quantity || null, now().toISOString(), row.id);
      const notes = [moved ? `储存：${STORAGE[was]}→${STORAGE[keep]}` : '', batch ? `默认最先到期的一批（共 ${batch.of} 批）` : ''].filter(Boolean);
      event(row.id, 'edit', row.quantity, next.quantity, notes.join('；') || null, by);
      return { ok: true, id: row.id, name: next.name, quantity: next.quantity, expiresOn: next.expires, storage: STORAGE[keep ?? rule.home],
        ...(batch ? { batch } : {}) };
    });
  }
  function pantry({ includeGone = false } = {}) {
    const t = today();
    const rows = q(`SELECT p.*, (SELECT e.by FROM pantry_events e WHERE e.item_id=p.id ORDER BY e.at DESC LIMIT 1) AS last_by,
      (SELECT e.at FROM pantry_events e WHERE e.item_id=p.id ORDER BY e.at DESC LIMIT 1) AS last_at
      FROM pantry_items p WHERE ${includeGone ? '1' : "status='in'"} ORDER BY expires_date, name`).all();
    const items = rows.map(r => ({ id: r.id, name: r.name, quantity: r.quantity,
      originalQuantity: r.original_quantity && r.original_quantity !== r.quantity ? r.original_quantity : undefined,
      storage: STORAGE[r.storage ?? shelfRule(r.name).home], storageAssumed: r.storage ? undefined : true,
      category: foodCategory(r.name), addedOn: r.added_date, expiresOn: r.expires_date,
      expiryBasis: r.expiry_basis, daysLeft: daysBetween(t, r.expires_date), status: r.status, note: r.note ?? undefined,
      foodId: r.food_id ?? undefined, addedBy: r.added_by ?? undefined, lastChange: r.last_at ? { at: r.last_at, by: r.last_by ?? undefined } : undefined }));
    const inStock = items.filter(i => i.status === 'in');
    return { ok: true, date: t, count: inStock.length,
      expired: inStock.filter(i => i.daysLeft < 0).map(i => i.name),
      expiringSoon: inStock.filter(i => i.daysLeft >= 0 && i.daysLeft <= 2).map(i => i.name),
      items: includeGone ? items : inStock,
      note: '数量是记录时的说法，粗略即可（originalQuantity=当初说的量）；没记的东西是不知道，不是没有。expiryBasis: stated=包装/你说的, estimate=按估计, common=按常见保质期（按冷藏/冷冻/常温算，storageAssumed=没说怎么放、按这类食物通常的放法）；到期只是排先后，不是能不能吃的判断' };
  }

  // Structured expiry alerts for the dashboard banner, household summary and proactive notifiers.
  function pantryAlerts({ soonDays = 2 } = {}) {
    const days = Number.isInteger(soonDays) && soonDays >= 0 && soonDays <= 14 ? soonDays : 2;
    const p = pantry();
    const toEntry = i => ({
      id: i.id, name: i.name, quantity: i.quantity, storage: i.storage,
      storageAssumed: !!i.storageAssumed, category: i.category,
      addedOn: i.addedOn, expiresOn: i.expiresOn, expiryBasis: i.expiryBasis, daysLeft: i.daysLeft
    });
    const expired = p.items.filter(i => i.daysLeft < 0).map(toEntry);
    const expiringToday = p.items.filter(i => i.daysLeft === 0).map(toEntry);
    const expiringSoon = p.items.filter(i => i.daysLeft > 0 && i.daysLeft <= days).map(toEntry);
    const totalAlerts = expired.length + expiringToday.length + expiringSoon.length;
    const parts = [];
    if (expired.length) parts.push(`${expired.length} 件已过期（${expired.slice(0, 4).map(x => `${x.name} 过期${-x.daysLeft}天`).join('、')}${expired.length > 4 ? '等' : ''}）`);
    if (expiringToday.length) parts.push(`${expiringToday.length} 件今天到期（${expiringToday.slice(0, 4).map(x => x.name).join('、')}${expiringToday.length > 4 ? '等' : ''}）`);
    if (expiringSoon.length) parts.push(`${expiringSoon.length} 件 ${days} 天内到期（${expiringSoon.slice(0, 4).map(x => `${x.name} 剩${x.daysLeft}天`).join('、')}${expiringSoon.length > 4 ? '等' : ''}）`);
    return {
      ok: true,
      date: p.date,
      soonDays: days,
      expiredCount: expired.length,
      expiringTodayCount: expiringToday.length,
      expiringSoonCount: expiringSoon.length,
      totalAlerts,
      expired,
      expiringToday,
      expiringSoon,
      summary: parts.length ? `冰箱提醒：${parts.join('；')}` : ''
    };
  }

  // Recalculate guessed (expiry_basis = 'common') expiry dates using the current shelf-life rules.
  // Never overwrites user-stated package dates ('stated') or explicit estimates ('estimate').
  function pantryReestimate({ onlyCommon = true, dryRun = false, by = 'system' } = {}) {
    const rows = q("SELECT * FROM pantry_items WHERE status='in' ORDER BY added_date, name").all();
    const changes = [];
    const apply = () => {
      for (const r of rows) {
        if (onlyCommon && r.expiry_basis !== 'common') continue;
        const rule = shelfRule(r.name);
        const effStorage = r.storage ?? rule.home;
        const nextExpires = plusDays(r.added_date, rule[effStorage]);
        if (nextExpires === r.expires_date) continue;
        changes.push({
          id: r.id, name: r.name, storage: STORAGE[effStorage], storageAssumed: !r.storage,
          category: foodCategory(r.name), addedOn: r.added_date,
          beforeExpires: r.expires_date, afterExpires: nextExpires
        });
        if (!dryRun) {
          q('UPDATE pantry_items SET expires_date=?, updated_at=? WHERE id=?').run(nextExpires, now().toISOString(), r.id);
          event(r.id, 'reestimate', r.quantity, r.quantity, `按新保质期规则重算：${r.expires_date}→${nextExpires}`, by);
        }
      }
    };
    if (dryRun) apply();
    else {
      database.exec('BEGIN');
      try { apply(); database.exec('COMMIT'); } catch (e) { database.exec('ROLLBACK'); throw e; }
    }
    return { ok: true, dryRun, totalChecked: rows.length, updatedCount: changes.length, changes };
  }

  // Items that were in the fridge lately but are gone now (used up / thrown away) and not bought again.
  function recentlyGone(days = 30) {
    const since = plusDays(today(), -days);
    const inNames = new Set(q("SELECT name FROM pantry_items WHERE status='in'").all().map(r => r.name));
    return q("SELECT name, food_id, max(updated_at) AS at FROM pantry_items WHERE status IN ('used','discarded') AND updated_at >= ? GROUP BY name")
      .all(since).filter(r => !inNames.has(r.name)).map(r => ({ name: r.name, foodId: r.food_id ?? undefined, goneAt: r.at.slice(0, 10) }));
  }

  // ---------- medicine cabinet ----------
  const FORMS = ['普通', '缓释', '控释', '肠溶', '其他'];
  const RULE_SOURCES = ['说明书', '医嘱', '用户说'];
  const medRow = r => ({ id: r.id, name: r.name, aliases: JSON.parse(r.aliases), forMembers: JSON.parse(r.for_members), dose: r.dose,
    ingredient: r.ingredient ?? undefined, strength: r.strength ?? undefined, form: r.form ?? undefined,
    expiresOn: r.expires_on ?? undefined, expired: r.expires_on ? r.expires_on < today() : undefined,
    minIntervalHours: r.min_interval_hours, maxPerDay: r.max_per_day, ruleSource: r.rule_source ?? undefined,
    note: r.note ?? undefined, active: !!r.active });
  // Add a medicine, or change one (medicationId, or the same name). Whatever is left out keeps its old value,
  // so filling in the strength later does not wipe the aliases. A name or alias already used by another entry
  // is refused instead of making a second entry for the same box.
  function medSave({ medicationId, name, aliases, forMembers, dose, minIntervalHours, maxPerDay, note, active,
    ingredient, strength, form, expiresOn, ruleSource, requestId } = {}) {
    const n = name == null ? '' : text(name, 60);
    if (!medicationId && !n) throw Error('name required');
    if (form != null && !FORMS.includes(form)) throw Error(`form must be one of ${FORMS.join('/')}`);
    if (ruleSource != null && !RULE_SOURCES.includes(ruleSource)) throw Error(`ruleSource must be one of ${RULE_SOURCES.join('/')}`);
    if (expiresOn != null && !(/^\d{4}-(0[1-9]|1[0-2])$/.test(expiresOn) || isValidDate(expiresOn))) throw Error('expiresOn must be a valid YYYY-MM or YYYY-MM-DD');
    if (minIntervalHours != null && !(Number(minIntervalHours) > 0 && Number(minIntervalHours) <= 168)) throw Error('minIntervalHours must be 0–168');
    if (maxPerDay != null && !(Number.isInteger(maxPerDay) && maxPerDay > 0 && maxPerDay <= 24)) throw Error('maxPerDay must be 1–24');
    const list = v => (Array.isArray(v) ? v : []).map(a => text(a, 40)).filter(Boolean);
    return once(requestId, () => {
      const prev = medicationId ? q('SELECT * FROM medications WHERE id=?').get(medicationId) : q('SELECT * FROM medications WHERE name=?').get(n);
      if (medicationId && !prev) throw Error('没有这个药箱条目（medicationId 从 meds 的 cabinet 里取）');
      const id = prev?.id ?? 'med_' + randomUUID();
      const finalName = n || prev.name;
      const finalAliases = aliases === undefined ? JSON.parse(prev?.aliases ?? '[]') : list(aliases);
      const norm = s => String(s ?? '').trim().toLowerCase();
      for (const other of q('SELECT * FROM medications WHERE id<>?').all(id)) {
        const taken = [other.name, ...JSON.parse(other.aliases)].map(norm);
        const clash = [finalName, ...finalAliases].find(x => taken.includes(norm(x)));
        if (clash) throw Error(`「${clash}」已经是药箱里「${other.name}」的名字或别名；要改那一条就带 medicationId=${other.id}`);
      }
      const keep = (v, col, f = x => x) => (v === undefined ? (prev?.[col] ?? null) : v == null ? null : f(v));
      // A month-only expiry (as printed on many boxes) means the last day of that month.
      const expDay = keep(expiresOn, 'expires_on', e => e.length === 7 ? plusDays(plusDays(`${e}-01`, 40).slice(0, 7) + '-01', -1) : e);
      const row = [id, finalName, JSON.stringify(finalAliases),
        forMembers === undefined ? (prev?.for_members ?? '[]') : JSON.stringify(list(forMembers)),
        dose === undefined ? (prev?.dose ?? '') : text(dose, 80),
        keep(minIntervalHours, 'min_interval_hours', Number), keep(maxPerDay, 'max_per_day'),
        keep(note, 'note', v => text(v, 300) || null), active === undefined ? (prev?.active ?? 1) : active ? 1 : 0, now().toISOString(),
        keep(ingredient, 'ingredient', v => text(v, 40) || null), keep(strength, 'strength', v => text(v, 40) || null),
        keep(form, 'form'), expDay, keep(ruleSource, 'rule_source')];
      q(`INSERT INTO medications(id,name,aliases,for_members,dose,min_interval_hours,max_per_day,note,active,updated_at,
           ingredient,strength,form,expires_on,rule_source) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,
         aliases=excluded.aliases, for_members=excluded.for_members, dose=excluded.dose, min_interval_hours=excluded.min_interval_hours,
         max_per_day=excluded.max_per_day, note=excluded.note, active=excluded.active, updated_at=excluded.updated_at,
         ingredient=excluded.ingredient, strength=excluded.strength, form=excluded.form, expires_on=excluded.expires_on,
         rule_source=excluded.rule_source`).run(...row);
      // Doses this entry already owns follow a rename; doses said before the box was registered now find it.
      q('UPDATE doses SET medication_name=? WHERE medication_id=?').run(finalName, id);
      const linked = relinkDoses();
      return { ok: true, created: !prev, medication: medRow(q('SELECT * FROM medications WHERE id=?').get(id)),
        ...(linked.length ? { dosesLinked: linked } : {}) };
    });
  }
  // Doses not yet matched to the cabinet (said before the box was registered, or ambiguous then) are tried again.
  function relinkDoses() {
    const out = [];
    for (const d of q('SELECT * FROM doses WHERE medication_id IS NULL AND voided_at IS NULL').all()) {
      const said = d.said_as ?? d.medication_name;
      const { med, match } = findMed(said);
      if (!med) continue;
      q('UPDATE doses SET medication_id=?, medication_name=?, match=?, said_as=? WHERE id=?').run(med.id, med.name, match, said, d.id);
      out.push({ doseId: d.id, said, medication: med.name });
    }
    return out;
  }
  // Which cabinet entry a reported dose is. The exact name or an alias decides; otherwise the active
  // ingredient may, but only when it leaves ONE entry (布洛芬 with both 普通 and 缓释 at home → ambiguous).
  const MODIFIED = /缓释|控释|肠溶/;
  const findMed = name => {
    const n = text(name, 60);
    const nl = n.toLowerCase();
    const all = q('SELECT * FROM medications').all();
    const exact = all.find(r => r.name.trim().toLowerCase() === nl || JSON.parse(r.aliases).some(a => String(a).trim().toLowerCase() === nl));
    if (exact) return { med: exact, match: 'name', candidates: [] };
    let cands = all.filter(r => r.ingredient && nl.includes(r.ingredient.trim().toLowerCase()));
    const said = n.match(MODIFIED)?.[0];
    if (said) cands = cands.filter(r => r.form === said || r.name.includes(said));
    if (cands.length === 1) return { med: cands[0], match: 'ingredient', candidates: [] };
    if (cands.length > 1) return { med: null, match: 'ambiguous', candidates: cands.map(r => r.name) };
    return { med: null, match: 'none', candidates: [] };
  };
  // A dose the member took. Only statebar sends these (checked against the owner's words).
  function logDose({ memberId, medication, takenAt, amount, sourceEventId, source = 'statebar', note, void: retract, reason }) {
    if (retract) return voidRow('doses', sourceEventId, reason);
    const at = Date.parse(takenAt);
    if (!Number.isFinite(at)) throw Error('takenAt must be an ISO time with offset');
    if (at > now().getTime() + 5 * 60000) throw Error('takenAt is in the future');
    const name = text(medication, 60);
    if (!name) throw Error('medication required');
    if (sourceEventId) {
      const prev = q('SELECT id FROM doses WHERE source_event_id=?').get(sourceEventId);
      if (prev) return { ok: true, id: prev.id, duplicate: true };
    }
    const { med, match, candidates } = findMed(name);
    const id = 'dose_' + randomUUID();
    q('INSERT INTO doses(id,medication_id,medication_name,member_id,taken_at,amount,source,source_event_id,note,match,said_as) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, med?.id ?? null, med?.name ?? name, memberId, new Date(at).toISOString(),
        text(amount, 60) || null, source, sourceEventId ?? null, text(note, 200) || null, match, name);
    return { ok: true, id, medicationId: med?.id ?? null, medication: med?.name ?? name, inCabinet: !!med, match, ...(candidates.length ? { candidates } : {}), duplicate: false };
  }
  // Per member: last dose of each medicine, when the next is allowed, how many in the last 24h.
  function meds({ memberId } = {}) {
    const nowMs = now().getTime();
    const cabinet = q('SELECT * FROM medications WHERE active=1 ORDER BY name').all().map(medRow);
    const rows = q(`SELECT * FROM doses WHERE taken_at >= ? AND voided_at IS NULL ${memberId ? 'AND member_id=?' : ''} ORDER BY taken_at DESC`)
      .all(new Date(nowMs - 14 * DAY).toISOString(), ...(memberId ? [memberId] : []));
    const status = [];
    const seen = new Set();
    for (const d of rows) {
      const key = d.member_id + '\u0000' + d.medication_name;
      if (seen.has(key)) continue;
      seen.add(key);
      const med = d.medication_id ? cabinet.find(m => m.id === d.medication_id) : null;
      const last24 = rows.filter(x => x.member_id === d.member_id && x.medication_name === d.medication_name && Date.parse(x.taken_at) > nowMs - DAY).length;
      // Only a known medicine, meant for this member, with a recorded rule gives an interval; anything else is 无法判断.
      const why = d.match === 'ambiguous' ? `家里「${d.medication_name}」不止一种（普通/缓释等），没说是哪种，无法判断`
        : !med ? '药箱里没登记这种药，无法判断'
        : med.forMembers.length && !med.forMembers.includes(d.member_id) ? `药箱登记的适用成员里没有 ${d.member_id}，无法判断`
        : med.minIntervalHours == null && med.maxPerDay == null ? '没登记用药间隔，无法判断' : null;
      const nextAt = !why && med.minIntervalHours ? Date.parse(d.taken_at) + med.minIntervalHours * 3600000 : null;
      const capped = !why && med.maxPerDay != null && last24 >= med.maxPerDay;
      status.push({ memberId: d.member_id, medication: d.medication_name, lastTakenAt: d.taken_at, lastAmount: d.amount ?? '没说',
        dosesLast24h: last24, nextAllowedAt: nextAt ? new Date(nextAt).toISOString() : null,
        canTakeNow: why ? null : capped ? false : nextAt == null ? null : nextAt <= nowMs,
        waitMinutes: nextAt && nextAt > nowMs ? Math.ceil((nextAt - nowMs) / 60000) : 0,
        ruleSource: why ? undefined : med.ruleSource ?? '未注明',
        note: why ?? (capped ? `24 小时内已到上限 ${med.maxPerDay} 次` : d.amount ? undefined : '这次剂量没说，只按次数和时间算') });
    }
    return { ok: true, cabinet, recent: status,
      note: '间隔是按已记录的服药和药箱登记的规则算的，不是建议再吃一剂，也不是医嘱；缺信息就是无法判断，拿不准问医生或看说明书' };
  }

  // The user corrects a recorded dose: wrong amount, wrong time, wrong medicine, or it never happened.
  // Only on the user's words (quoted in userWords); the old values go to dose_edits, a removed dose stays traceable.
  function fixDose({ doseId, amount, takenAt, medication, remove = false, userWords, by, requestId } = {}) {
    const words = text(userWords, 200);
    if (words.length < 2) throw Error('userWords: quote what the user said to correct this dose');
    if (!remove && amount === undefined && takenAt === undefined && medication === undefined) throw Error('say what to change: amount, takenAt, medication, or remove:true');
    return once(requestId, () => {
      const d = q('SELECT * FROM doses WHERE id=? AND voided_at IS NULL').get(doseId ?? '');
      if (!d) throw Error('没有这次服药记录（doseId 从 timeline 里取）');
      const before = { medication: d.medication_name, takenAt: d.taken_at, amount: d.amount };
      const log = (action, after) => q('INSERT INTO dose_edits VALUES(?,?,?,?,?,?,?,?)').run('dedit_' + randomUUID(), d.id, now().toISOString(),
        text(by, 40) || null, action, JSON.stringify(before), after ? JSON.stringify(after) : null, words);
      if (remove) {
        q('UPDATE doses SET voided_at=?, void_reason=? WHERE id=?').run(now().toISOString(), words, d.id);
        q('UPDATE dose_links SET removed_at=? WHERE dose_id=? AND removed_at IS NULL').run(now().toISOString(), d.id);
        log('remove', null);
        return { ok: true, doseId: d.id, removed: true, was: before };
      }
      let at = d.taken_at;
      if (takenAt !== undefined) {
        const ms = Date.parse(takenAt);
        if (!Number.isFinite(ms)) throw Error('takenAt must be an ISO time with offset');
        if (ms > now().getTime() + 5 * 60000) throw Error('takenAt is in the future');
        at = new Date(ms).toISOString();
      }
      let medId = d.medication_id, medName = d.medication_name, match = d.match, said = d.said_as;
      if (medication !== undefined) {
        said = text(medication, 60);
        if (!said) throw Error('medication must not be empty');
        const f = findMed(said);
        medId = f.med?.id ?? null; medName = f.med?.name ?? said; match = f.match;
      }
      const amt = amount === undefined ? d.amount : text(amount, 60) || null;
      q('UPDATE doses SET taken_at=?, amount=?, medication_id=?, medication_name=?, match=?, said_as=? WHERE id=?').run(at, amt, medId, medName, match, said, d.id);
      const after = { medication: medName, takenAt: at, amount: amt };
      log('edit', after);
      return { ok: true, doseId: d.id, was: before, now: { ...after, inCabinet: !!medId } };
    });
  }

  // A retraction from statebar: the row stays (traceable) and drops out of every view.
  function voidRow(table, sourceEventId, reason) {
    if (!sourceEventId) throw Error('sourceEventId required');
    const row = q(`SELECT id, voided_at FROM ${table} WHERE source_event_id=?`).get(sourceEventId);
    if (!row) throw Error('no record with this sourceEventId');
    if (!row.voided_at) q(`UPDATE ${table} SET voided_at=?, void_reason=? WHERE id=?`).run(now().toISOString(), text(reason, 200) || null, row.id);
    return { ok: true, id: row.id, voided: true, duplicate: !!row.voided_at };
  }

  // ---------- symptoms → timeline ----------
  // A symptom appearing, easing or going away, as the member said it. Only statebar sends these.
  const SYMPTOM_STATUS = ['active', 'improving', 'resolved'];
  function logSymptom({ memberId, symptom, key, status, at, episodeId, sourceEventId, source = 'statebar', void: retract, reason }) {
    if (retract) return voidRow('symptom_events', sourceEventId, reason);
    if (!sourceEventId) throw Error('sourceEventId required');
    const name = text(symptom, 40);
    if (!name) throw Error('symptom required');
    if (!SYMPTOM_STATUS.includes(status)) throw Error('status must be active, improving or resolved');
    const ms = Date.parse(at);
    if (!Number.isFinite(ms) || ms > now().getTime() + 5 * 60000) throw Error('at must be an ISO time, not in the future');
    const prev = q('SELECT id FROM symptom_events WHERE source_event_id=?').get(sourceEventId);
    if (prev) return { ok: true, id: prev.id, duplicate: true };
    const id = 'sym_' + randomUUID();
    q('INSERT INTO symptom_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id, memberId, text(episodeId, 80) || id, name, text(key, 40) || null,
      status, new Date(ms).toISOString(), source, sourceEventId, null, null, now().toISOString());
    return { ok: true, id, symptom: name, status, duplicate: false };
  }
  // The member said this dose was FOR that symptom. Only an explicit statement links them; nearness in time never does.
  function linkDose({ memberId, doseId, episodeId, symptom, userWords, requestId } = {}) {
    const words = text(userWords, 200);
    if (words.length < 2) throw Error('userWords: quote what the user said that links the dose to the symptom');
    return once(requestId, () => {
      const dose = q('SELECT * FROM doses WHERE id=? AND voided_at IS NULL').get(doseId ?? '');
      if (!dose) throw Error('没有这次服药记录（doseId 从 timeline 里取）');
      if (memberId && dose.member_id !== memberId) throw Error('这次服药不是这位成员的');
      let ep = episodeId;
      if (!ep) {
        const name = text(symptom, 40);
        if (!name) throw Error('episodeId or symptom required');
        const eps = q(`SELECT DISTINCT episode_id FROM symptom_events WHERE member_id=? AND voided_at IS NULL AND symptom LIKE ?
          AND at >= ? AND at <= ?`).all(dose.member_id, `%${name}%`, new Date(Date.parse(dose.taken_at) - 3 * DAY).toISOString(), dose.taken_at);
        if (eps.length !== 1) throw Error(eps.length ? `「${name}」对上好几段，用 episodeId 指明` : `服药前三天没有记到「${name}」`);
        ep = eps[0].episode_id;
      } else if (!q('SELECT 1 FROM symptom_events WHERE episode_id=? AND member_id=?').get(ep, dose.member_id)) throw Error('这位成员没有这段症状');
      const id = 'link_' + randomUUID();
      q('INSERT INTO dose_links VALUES(?,?,?,?,?,?,?)').run(id, dose.member_id, dose.id, ep, words, now().toISOString(), null);
      return { ok: true, linkId: id, doseId: dose.id, episodeId: ep };
    });
  }
  function unlinkDose({ linkId, requestId } = {}) {
    return once(requestId, () => {
      const row = q('SELECT * FROM dose_links WHERE id=?').get(linkId ?? '');
      if (!row) throw Error('没有这条关联');
      if (!row.removed_at) q('UPDATE dose_links SET removed_at=? WHERE id=?').run(now().toISOString(), row.id);
      return { ok: true, linkId: row.id, removed: true };
    });
  }
  // Per member, side by side: symptom episodes and doses in time order. Nothing is inferred between them.
  function timeline({ memberIds, days = 7 } = {}) {
    if (!Number.isInteger(days) || days < 1 || days > 60) throw Error('days must be 1..60');
    const since = new Date(now().getTime() - days * DAY).toISOString();
    const members = memberIds.map(memberId => {
      const sym = q('SELECT * FROM symptom_events WHERE member_id=? AND at>=? AND voided_at IS NULL ORDER BY at, created_at').all(memberId, since);
      const doses = q('SELECT * FROM doses WHERE member_id=? AND taken_at>=? AND voided_at IS NULL ORDER BY taken_at').all(memberId, since);
      const links = q('SELECT * FROM dose_links WHERE member_id=? AND removed_at IS NULL').all(memberId);
      const episodes = {};
      for (const e of sym) {
        const ep = episodes[e.episode_id] ??= { episodeId: e.episode_id, symptom: e.symptom, from: e.at, changes: [] };
        ep.changes.push({ at: e.at, status: e.status });
        ep.now = e.status;
      }
      const symptomOf = ep => episodes[ep]?.symptom ?? q('SELECT symptom FROM symptom_events WHERE episode_id=?').get(ep)?.symptom;
      const events = [
        ...sym.map(e => ({ at: e.at, type: 'symptom', episodeId: e.episode_id, symptom: e.symptom, status: e.status })),
        ...doses.map(d => ({ at: d.taken_at, type: 'dose', doseId: d.id, medication: d.medication_name, amount: d.amount ?? '没说',
          inCabinet: !!d.medication_id, ...(d.match === 'ambiguous' ? { note: '家里不止一种，没说是哪种' } : {}),
          forSymptom: links.filter(l => l.dose_id === d.id).map(l => ({ linkId: l.id, episodeId: l.episode_id,
            symptom: symptomOf(l.episode_id), userWords: l.user_words })) })),
      ].sort((a, b) => a.at.localeCompare(b.at));
      return { memberId, episodes: Object.values(episodes), events };
    });
    return { ok: true, days, members,
      note: '症状和服药都来自用户说的话（经 statebar 核对）；forSymptom 只来自用户明确说的关联。时间挨得近不代表有关，不判断药效、副作用或病因' };
  }

  // ---------- exercise ----------
  // A workout the member did. Like doses, only statebar sends these (checked against the owner's words).
  function logWorkout({ memberId, activity, date, durationMin, sourceEventId, source = 'statebar', note }) {
    const name = text(activity, 40);
    if (!name) throw Error('activity required');
    if (!isValidDate(date ?? '') || date > today()) throw Error('date must be today or earlier (YYYY-MM-DD)');
    if (durationMin != null && !(Number.isInteger(durationMin) && durationMin > 0 && durationMin <= 600)) throw Error('durationMin must be 1–600');
    if (sourceEventId) {
      const prev = q('SELECT id FROM workouts WHERE source_event_id=?').get(sourceEventId);
      if (prev) return { ok: true, id: prev.id, duplicate: true };
    }
    const id = 'wo_' + randomUUID();
    q('INSERT INTO workouts VALUES(?,?,?,?,?,?,?,?,?)').run(id, memberId, date, name, durationMin ?? null, source,
      sourceEventId ?? null, text(note, 200) || null, now().toISOString());
    return { ok: true, id, activity: name, date, durationMin: durationMin ?? null, duplicate: false };
  }
  function workouts({ memberId, days = 14 } = {}) {
    if (!Number.isInteger(days) || days < 1 || days > 90) throw Error('days must be 1..90');
    const from = plusDays(today(), -(days - 1)), weekFrom = plusDays(today(), -6);
    const rows = q(`SELECT * FROM workouts WHERE date >= ? ${memberId ? 'AND member_id=?' : ''} ORDER BY date DESC, created_at DESC`)
      .all(from, ...(memberId ? [memberId] : []));
    const byMember = {};
    for (const r of rows) {
      const m = byMember[r.member_id] ??= { memberId: r.member_id, sessionsThisWeek: 0, minutesThisWeek: 0, recent: [] };
      if (r.date >= weekFrom) { m.sessionsThisWeek += 1; m.minutesThisWeek += r.duration_min ?? 0; }
      m.recent.push({ date: r.date, activity: r.activity, durationMin: r.duration_min ?? undefined });
    }
    return { ok: true, from, members: Object.values(byMember), note: '时长没说的不计入分钟数；运动只来自用户说过的话（经 statebar 核对）' };
  }

  // Doses said before their box was registered (under an alias the box now has) find it on start.
  relinkDoses();

  return { pantryAdd, pantryUse, useRow, itemRow, pantryDiscard, pantryEdit, pantryReestimate, pantryAlerts, pantry, recentlyGone, medSave, logDose, fixDose, meds, logSymptom, linkDose, unlinkDose,
    timeline, logWorkout, workouts };
}
