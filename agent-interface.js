/** Small Agent-facing MCP surface. Existing engine is the only writer/calculator.
 * Normal Agent sessions see two tools; legacy tools remain opt-in for older hosts.
 */
import {TOOL_DEFS} from './engine.js';
import {summarizeNutritionExport,dayMinus} from './health-summary.js';

const READ_GROUPS = {
  daily: ['household','member','meals','foods','health_history','templates'],
  photo: ['get_photo_estimation_protocol','get_photo_meal_draft'],
  planning: ['get_snapshot','get_agent_context','get_carb_cycling_advice','set_day_context','update_weekly_schedule','calibrate_metabolic_tdee'],
  history: ['get_meal_history','get_meal_corrections','export_nutrition_data','report'],
  extras: ['recipes','meal_plan','shopping_list','save_meal_template','log_meal_template','manage_supplement_plan','update_supplement_stack','add_food_to_library','family_recipes','barcode']
};
const OPERATIONS = Object.freeze({
  meal:'log_meal_items', quick_meal:'log_estimated_meal', checkin:'log_morning_checkin', correction:'update_meal_item', recent_correction:'correct_recent_meal',
  photo_stage:'stage_photo_estimate', photo_confirm:'confirm_photo_meal', photo_discard:'discard_photo_meal',
  template_save:'save_meal_template', template_log:'log_meal_template',
  supplement:'update_supplement_stack', supplement_plan:'manage_supplement_plan', plan:'set_day_context', profile:'set_profile',
  intake_complete:'mark_intake_complete', food_add:'add_food_to_library',
  recipe_save:'save_recipe', plan_set:'set_meal_plan', plan_remove:'remove_plan_entry', plan_log:'log_plan_entry', food_add_checked:'add_checked_food', food_add_label:'add_label_food'
});
const RESTRICTED = new Set(['get_snapshot','get_agent_context','get_carb_cycling_advice','get_meal_history','get_meal_corrections','get_photo_meal_draft','get_photo_estimation_protocol','search_foods','list_meal_templates','export_nutrition_data','list_recipes','get_meal_plan','get_shopping_list']);
const clean = v=>Object.fromEntries(Object.entries(v).filter(([,x])=>x!==null&&x!==undefined));

export function createAgentInterface({engine,household=null,usda=null,openFoodFacts=null}={}){
 if(!engine)throw Error('engine required');
 const forMember=(id)=>{
   if(household){id??=household.primary;if(!id)throw Error('memberId required for personal operations in household mode');
     household.member(id);return (name,args)=>household.memberTool(id,name,args);
   }
   if(id)throw Error('memberId requires household mode');
   return (name,args)=>engine.execute(name,args,'MCP_COMPACT');
 };
 const projectHousehold=(raw,focus='daily')=>({ok:true,scope:raw.scope,
   ...(['daily','food','all'].includes(focus)&&raw.pantryAlerts?.totalAlerts>0?{pantryAlerts:{
     expiredCount:raw.pantryAlerts.expiredCount,
     expiringTodayCount:raw.pantryAlerts.expiringTodayCount,
     expiringSoonCount:raw.pantryAlerts.expiringSoonCount,
     expired:raw.pantryAlerts.expired.slice(0,8).map(x=>({name:x.name,daysOverdue:-x.daysLeft,storage:x.storage,expiryBasis:x.expiryBasis})),
     expiringSoon:[...raw.pantryAlerts.expiringToday,...raw.pantryAlerts.expiringSoon].slice(0,8).map(x=>({name:x.name,daysLeft:x.daysLeft,storage:x.storage,expiryBasis:x.expiryBasis})),
     summary:raw.pantryAlerts.summary
   }}:{}),
   members:raw.members.map(m=>{
     const base={memberId:m.memberId,name:m.name,mode:m.mode,asOf:m.asOf};
     if(['daily','food','all'].includes(focus)&&m.nutrition){
       base.nutrition={carbCyclingEnabled:!!m.nutrition.carbCyclingEnabled,
         ...(m.nutrition.carbCyclingEnabled?{carbLevel:m.nutrition.carbLevel,training:m.nutrition.training}:{}),
         remaining:m.nutrition.remaining,targets:m.nutrition.targets};
     }
     if(['daily','health','all'].includes(focus)){
       base.health=clean({sleepHours:m.latest.sleepHours,sleepDate:m.latest.sleepDate,
         restingHeartRate:m.latest.restingHeartRate,restingHeartRateDate:m.latest.restingHeartRateDate,recoveryObservation:m.latest.recoveryObservation,hrvMs:m.latest.hrvMs,hrvMetric:m.latest.hrvMetric,hrvDate:m.latest.hrvDate,
         deepSleepPct:m.latest.deepSleepPct,deepSleepDate:m.latest.deepSleepDate,steps:m.latest.steps,stepsDate:m.latest.stepsDate,activeKcal:m.latest.activeKcal,activeKcalDate:m.latest.activeKcalDate,
         weightKg:m.latest.weightKg,weightDate:m.latest.weightDate,weightTrendKg:m.latest.weightTrendKg,
         bloodPressure:m.latest.bloodPressure,temperatureC:m.latest.temperatureC,glucoseMgDl:m.latest.glucoseMgDl});
       base.noteworthy=m.noteworthy.slice(0,2);
     }
     if(focus==='all')base.dataQuality=m.dataQuality;
     return base;
   })});
 async function query({view='household',memberId,focus='daily',date,days=14,queries=[],query:term='',barcode,limit=5,draftId,domain='daily',source='local',recipeId,fromDate,toDate,includeLogged=false,includeGone=false}={}){
   if(view==='capabilities'){
     if(!(domain in READ_GROUPS))throw Error('unknown capabilities domain');
     return {ok:true,domain,available:READ_GROUPS[domain],writeOperations:Object.keys(OPERATIONS),
       note:'Default use nutrition_query/execute; request photo MCP Prompt only for photograph tasks. Legacy full tools require MCP_TOOL_SURFACE=full.'};
   }
   if(view==='household'||view==='member'){
     if(!household){if(view==='household')return {ok:true,scope:'single_person',...await query({view:'member',focus})};
       const a=forMember(undefined)('get_agent_context',{});
       return {ok:true,scope:'single_person',date:a.date,carbLevel:a.carbLevel,
         targets:a.target,remaining:a.remaining,consumed:a.consumed,
         recentMeals:a.recentMeals.slice(-3),intakeComplete:a.intakeComplete,
         pendingPhotoDrafts:a.pendingPhotoDrafts.slice(0,3)};
     }
     if(view==='member'&&!memberId)throw Error('memberId required for member view');
     return projectHousehold(household.context({days,...(memberId?{memberId}:{})}),focus);
   }
   if(view==='pantry'){
     if(!household)throw Error('pantry requires household mode');
     return household.stock.pantry({includeGone:!!includeGone});
   }
   if(view==='workouts'){
     if(!household)throw Error('workouts requires household mode');
     return household.stock.workouts({memberId,days});
   }
   if(view==='meds'){
     if(!household)throw Error('meds requires household mode');
     return household.stock.meds({memberId});
   }
   if(view==='timeline'){
     if(!household)throw Error('timeline requires household mode');
     return household.timeline({memberId,days});
   }
   if(view==='kitchen'){
     if(!household)throw Error('kitchen requires household mode');
     return household.kitchen.kitchen();
   }
   if(view==='menu'){
     if(!household)throw Error('menu requires household mode');
     return household.kitchen.menu({menuId:recipeId});
   }
   if(view==='cookbook'){
     if(!household)throw Error('cookbook requires household mode');
     return household.kitchen.cookbook({recipeId,query:term});
   }
   if(view==='health_history'){
     if(!household)throw Error('health_history requires household mode');
     if(!memberId)throw Error('memberId required');
     const items=household.observations(memberId,days);
     return {ok:true,memberId,observations:items.slice(0,20),truncated:items.length>20};
   }
   if(view==='barcode'){
     if(!openFoodFacts)throw Error('Open Food Facts adapter unavailable');
     return openFoodFacts.lookup(barcode);
   }
   if(view==='family_recipes'){
     if(!household)throw Error('family_recipes requires household mode');
     const recipes=[];
     for(const m of household.members){
       const found=household.memberTool(m.id,'list_meal_templates',{query:term,limit:Math.min(limit,10)});
       for(const t of found.templates)recipes.push({templateId:t.id,sourceMemberId:m.id,name:t.name,
         sourceSlot:t.source_slot,items:t.items.map(i=>({name:i.name,weightGrams:i.weight_g,p:i.p,c:i.c,f:i.f}))});
     }
     return {ok:true,recipes:recipes.slice(0,20),note:'Saved meal snapshots; share dishes with personalized portions. No new recipe inventory or new login.'};
   }
   if(view==='report'){
     if(![7,30].includes(days))throw Error('report days must be 7 or 30');
     const call=forMember(memberId);
     const anchor=call('get_agent_context',{}).date;
     const exportData=call('export_nutrition_data',{fromDate:dayMinus(anchor,days-1),toDate:anchor});
     return {memberId:memberId??null,...summarizeNutritionExport(exportData,days)};
   }
   if(view==='foods'){
     const inputs=queries.length?queries:(term?[term]:[]);
     if(!inputs.length||inputs.length>6||inputs.some(q=>typeof q!=='string'||!q.trim()||q.length>100))throw Error('provide 1–6 food queries');
     if(source==='usda'){
       if(!usda)throw Error('USDA adapter unavailable');
       const results=[];for(const q of inputs)results.push({query:q,...await usda.search(q,Math.min(limit,5))});
       return {ok:true,source:'usda',results};
     }
     const call=forMember(memberId);return {ok:true,source:'local',results:inputs.map(q=>{
       const v=call('search_foods',{query:q,limit:Math.min(limit,5)});
       return {query:q,foods:v.foods};
     })};
   }
   const call=forMember(memberId);
   if(view==='meals'){
     const r=call('get_meal_history',date?{date}:{});
     return {...r,meals:r.meals.slice(-25),truncated:r.meals.length>25};
   }
   if(view==='templates'){
     const r=call('list_meal_templates',{query:term,limit:Math.min(limit,10)});
     return r;
   }
   if(view==='recipes'){
     return call('list_recipes',recipeId?{recipeId}:{query:term,limit:Math.min(limit,10)});
   }
   if(view==='meal_plan'||view==='shopping_list'){
     const range=clean({fromDate:fromDate??date,toDate});
     return view==='meal_plan'?call('get_meal_plan',range):call('get_shopping_list',{...range,includeLogged:!!includeLogged});
   }
   if(view==='photo_draft'){
     if(!draftId)throw Error('draftId required');return call('get_photo_meal_draft',{draftId});
   }
   if(view==='nutrition_detail'){
     if(!term||!RESTRICTED.has(term))throw Error('unsupported read tool; use capabilities to discover');
     return call(term, date?{date}:{});
   }
   throw Error('unknown query view');
 }
 function execute({memberId,operation,args={},tool,includeContext=true}={}){
   memberId??=household?.primary??undefined; // personal writes without memberId belong to the primary member
   const afterWrite=(out)=>{
     if(!includeContext||!['meal','quick_meal','checkin','health_observation','correction','recent_correction','plan_log'].includes(operation))return out;
     if(household){const r=household.context({days:3,memberId});
       const c=projectHousehold(r,['meal','quick_meal','correction','recent_correction','plan_log'].includes(operation)?'food':'health');
       return {...out,context:c.members[0]};
     }
     const x=engine.execute('get_agent_context',{},'MCP_COMPACT');
     return {...out,context:{date:x.date,remaining:x.remaining,consumed:x.consumed,intakeComplete:x.intakeComplete}};
   };

   if(!operation)throw Error('operation required');
   if(operation==='health_observation'){
     if(!household)throw Error('health_observation requires household mode');
     if(!memberId)throw Error('memberId required');
     return afterWrite(household.logObservation({memberId,...args}));
   }
   // Household stock (fridge, medicine cabinet): shared, not a member's ledger.
   const STOCK={pantry_add:'pantryAdd',pantry_use:'pantryUse',pantry_discard:'pantryDiscard',pantry_edit:'pantryEdit',med_save:'medSave',
     dose_link:'linkDose',dose_unlink:'unlinkDose',dose_fix:'fixDose'};
   if(Object.hasOwn(STOCK,operation)){
     if(!household)throw Error(operation+' requires household mode');
     return household.stock[STOCK[operation]](operation==='dose_link'?{memberId,...args}:args);
   }
   // The kitchen (menus and stated preferences): shared by the household; never writes the pantry or a ledger.
   const KITCHEN={menu_draft:'draft',menu_swap:'swap',menu_confirm:'confirm',menu_cooked:'cooked',menu_discard:'discard',
     kitchen_pref_add:'prefAdd',kitchen_pref_remove:'prefRemove',kitchen_recipe_save:'recipeSave',kitchen_recipe_remove:'recipeRemove'};
   if(Object.hasOwn(KITCHEN,operation)){
     if(!household)throw Error(operation+' requires household mode');
     return household.kitchen[KITCHEN[operation]](args);
   }
   if(operation==='acknowledge'){
     if(!household)throw Error('acknowledge requires household mode');
     if(!memberId)throw Error('memberId required');
     return household.acknowledge(memberId,args.signal);
   }
   const name=operation==='advanced'?tool:OPERATIONS[operation];
   if(!name||!TOOL_DEFS[name]||RESTRICTED.has(name))throw Error('unsupported write operation');
   // Delegate schema validation, business rules, idempotency and transaction boundaries.
   const result=forMember(memberId)(name,args);
   if(name==='add_label_food'&&household&&result.ok)household.shareLabelFoods(memberId);
   return afterWrite(result);
 }
 return {query,execute,projectHousehold};
}
