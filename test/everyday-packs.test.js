import test from 'node:test';
import assert from 'node:assert/strict';
import {EVERYDAY_READS,EVERYDAY_WRITES} from '../everyday-interface.js';
import {PACKS,parsePacks,visibleSurface,limitEveryday,READ_DOCS,WRITE_DOCS,queryDescription,executeDescription} from '../everyday-packs.js';
import {SCOPES} from '../clients.js';
import {EVERYDAY_WORKFLOW_LINES,everydayWorkflow} from '../everyday-agent-workflow.js';

test('packs cover every everyday intent exactly once, and every intent is described',()=>{
 const reads=Object.values(PACKS).flatMap(p=>p.reads),writes=Object.values(PACKS).flatMap(p=>p.writes);
 assert.deepEqual([...reads].sort(),[...EVERYDAY_READS].sort());
 assert.deepEqual([...writes].sort(),[...EVERYDAY_WRITES].sort());
 for(const r of EVERYDAY_READS)assert.ok(READ_DOCS[r],r);
 for(const w of EVERYDAY_WRITES)assert.ok(WRITE_DOCS[w],w);
 const tagged=new Set(EVERYDAY_WORKFLOW_LINES.map(([t])=>t).filter(Boolean));
 for(const t of tagged)assert.ok(EVERYDAY_READS.includes(t)||EVERYDAY_WRITES.includes(t),'workflow tag '+t);
});

test('default is the core only; packs are explicit; unknown names fail at startup',()=>{
 assert.deepEqual(parsePacks(undefined),['core']);
 assert.deepEqual(parsePacks(''),['core']);
 assert.deepEqual(parsePacks(' Kitchen , meds '),['core','kitchen','meds']);
 assert.deepEqual(parsePacks('all'),['core','plan','library','kitchen','meds','workouts']);
 assert.throws(()=>parsePacks('kitchen,fridge'),/unknown pack fridge/);
 const core=visibleSurface(parsePacks(''));
 assert.deepEqual(core.reads,['summary','meals','foods']);
 assert.deepEqual(core.writes,['meal','correct','health','photo_stage','photo_confirm','photo_discard']);
 const all=visibleSurface(parsePacks('all'));
 assert.deepEqual(all.reads,EVERYDAY_READS);assert.deepEqual(all.writes,EVERYDAY_WRITES);
});

test('a scoped client is shown its scope, whatever packs are on',()=>{
 const s=visibleSurface(parsePacks(''),SCOPES.kitchen);
 assert.deepEqual(s.reads,['foods','pantry','kitchen','menu','cookbook']);
 assert.deepEqual(s.writes,['food_add','pantry','menu','kitchen_pref','kitchen_recipe']);
 assert.ok(!/photo_stage|medicine/.test(executeDescription(s)+queryDescription(s)));
 assert.ok(!everydayWorkflow(s).includes('MEDICINE'));
});

test('an intent that is off is refused even if called directly',async()=>{
 const calls=[];
 const inner={query:async a=>(calls.push(a.view),{ok:true}),execute:a=>(calls.push(a.operation),{ok:true})};
 const api=limitEveryday(inner,visibleSurface(parsePacks('')));
 assert.deepEqual(await api.query({}),{ok:true});
 await assert.rejects(api.query({view:'pantry'}),/pack not enabled/);
 assert.throws(()=>api.execute({operation:'med',args:{}}),/pack not enabled/);
 assert.deepEqual(api.execute({operation:'meal',args:{}}),{ok:true});
 assert.deepEqual(calls,[undefined,'meal'],'only the allowed calls reached the engine');
});

test('the core surface costs far less than everything',()=>{
 const size=s=>queryDescription(s).length+executeDescription(s).length+everydayWorkflow(s).length;
 const core=size(visibleSurface(parsePacks(''))),all=size(visibleSurface(parsePacks('all')));
 assert.ok(core*2<all,`core ${core} vs all ${all}`);
});
