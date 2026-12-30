const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readMetrics} = require('../recommendation-analytics');
const {route} = require('../recommendation-policy');

const now = Date.UTC(2026,11,30,22,0);
const source = (changes = {}) => ({
 kind:'STORE_RECOMMENDATION_EVENT',schemaVersion:1,surface:'store',policyVersion:1,
 requestId:'request',branchId:'branch',sectionId:'value',productId:'product',rank:1,
 action:'impression',receivedAt:new Date(now-60000).toISOString(),
 recommendationEventExpiresAt:Math.floor(now/1000)+86400,...changes,
});

test('queries the Baghdad day and counts at most one event per placement',async()=>{
 const rows=[
  source(),source(),source({action:'cartAdd'}),source({action:'cartAdd'}),source({action:'cartRemove'}),source({action:'cartRemove'}),source({action:'click'}),source({productId:'click-only',action:'click'}),
  source({action:'purchase',sk:'PURCHASE#'+'a'.repeat(43)}),
  source({action:'purchase',sk:'PURCHASE#'+'a'.repeat(43)}),
  source({action:'purchase',sk:'PURCHASE#'+'b'.repeat(43)}),
  source({sectionId:'new',productId:'other'}),source({branchId:'other',productId:'other-branch'}),
  source({productId:'expired',recommendationEventExpiresAt:Math.floor(now/1000)}),
 ];
 const ctx={table:'staff',db:{send:async command=>{
  assert.equal(command.input.TableName,'staff');
  assert.equal(command.input.ExpressionAttributeValues[':partition'],'RECOMMENDATION_EVENTS#2026-12-31');
  assert(!Object.values(command.input.ExpressionAttributeNames).includes('session'));
  return {Items:rows};
 }}};
 const result=await readMetrics(ctx,{days:'1',branchId:'branch'},{now});
 assert.deepEqual(result.totals,{impressions:2,clicks:2,clickedImpressions:1,cartAdds:1,cartRemovals:1,purchases:2,completed:null,netCompleted:null,cancelled:null,partiallyRefunded:null,fullyRefunded:null,outcomeUnknown:null,clickThroughRate:.5});
 assert.equal(result.sections[0].sectionId,'new');
 assert.equal(result.sections.find(section=>section.sectionId==='value').clickThroughRate,1);
 assert.equal(result.from,'2026-12-31');
});

test('paginates, exposes no rate without exposure, and fails rather than reporting incomplete totals',async()=>{
 let count=0;
 const ctx={table:'staff',db:{send:async command=>{
  count++;
  if(count===1)return {Items:[],LastEvaluatedKey:{sk:'next'}};
  assert.deepEqual(command.input.ExclusiveStartKey,{sk:'next'});
  return {Items:[source({action:'click'})]};
 }}};
 const result=await readMetrics(ctx,{days:'1'},{now});
 assert.deepEqual(result.totals,{impressions:0,clicks:1,clickedImpressions:0,cartAdds:0,cartRemovals:0,purchases:0,completed:null,netCompleted:null,cancelled:null,partiallyRefunded:null,fullyRefunded:null,outcomeUnknown:null,clickThroughRate:null});
 await assert.rejects(readMetrics({table:'staff',db:{
  send:async()=>({Items:[],LastEvaluatedKey:{sk:'next'}}),
 }},{days:'1'},{now}),{status:503});
});

test('keeps metrics behind global platform permission and rejects large ranges',async()=>{
 const path='/staff/home-layout/recommendations/analytics';
 const actor={status:'ACTIVE',roles:['promotions_manager'],scope:{allRegions:false}};
 const ctx={db:{send:assert.fail}};
 await assert.rejects(route(ctx,actor,'GET',path,{days:'1'}),{status:403});
 await assert.rejects(route(ctx,{...actor,scope:{allRegions:true}},'GET',path,{days:'30'}),{status:400});
 await assert.rejects(route(ctx,{...actor,scope:{allRegions:true}},'POST',path,{}),{status:404});
});
