const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {readMetrics}=require('../recommendation-analytics');
const {recommendationReturnReader}=require('../recommendation-return-source');

const now=Date.UTC(2026,11,30,21,5);
const createdAt=new Date(now-5*60000).toISOString();
const deliveredAt=new Date(now-60000).toISOString();
const key=id=>'PURCHASE#'+createHash('sha256').update(id).digest('base64url');
const line='line_2';
const branch='branch';

const purchase=id=>({
 sk:key(id),action:'purchase',kind:'STORE_RECOMMENDATION_EVENT',schemaVersion:1,surface:'store',
 requestId:'feed',branchId:branch,productId:'pizza',sectionId:'value',rank:1,policyVersion:1,
 occurredAt:createdAt, receivedAt:createdAt,recommendationEventExpiresAt:Math.floor(now/1000)+600,
 purchaseOrderRef:{orderId:id,lineId:line},
});
const order=(id,status='delivered',details={})=>({
 PK:'ORDER#'+id,SK:'META',storeId:branch,status,createdAt,deliveredAt,
 items:[{itemId:'pizza',lineId:line,quantity:2}],...details,
});
const returned=(id,quantity,status='PAID')=>({
 orderId:id,branchId:branch,sk:'POST_DELIVERY_UNIT_REFUNDS',kind:'POST_DELIVERY_UNIT_REFUNDS',
 refunds:[{refundId:'paid-'+id,status,units:[{lineId:line,firstUnit:1,quantity}]}],
});

test('counts outcomes per distinct order and projects only order fields and confirmed returned units',async()=>{
 const db={send:async ({input})=>{
  if(input.TableName==='staff')return {Items:[
   ...['net','partial','full','cancel','pending','mismatch','conflicted'].map(purchase),
   purchase('partial'),{...purchase('legacy'),purchaseOrderRef:undefined},purchase('wrong-hash-missing'),
  ]};
  const request=input.RequestItems;
  if(request.WizzOrders){
   assert.equal(request.WizzOrders.ConsistentRead,true);
   assert(!Object.values(request.WizzOrders.ExpressionAttributeNames).includes('userId'));
   return {Responses:{WizzOrders:[
    order('net'),order('partial'),order('full'),order('cancel','cancelled'),order('pending','pending'),
    order('mismatch','delivered',{storeId:'other'}),
    order('conflicted','delivered',{orderStatus:'cancelled'}),
   ]}};
  }
  assert.deepEqual(request['staging-Holds'].Keys.map(row=>row.orderId),['net','partial','full']);
  return {Responses:{
   'staging-Holds':[returned('net',1,'RESERVED'),returned('partial',1),returned('full',2)],
   'staging-MerchantPlatform':[{
    pk:'MERCHANT_CORRECTIONS#branch',sk:'ORDER#partial',branchId:branch,kind:'MERCHANT_CORRECTION_ORDER_TOTALS',
    goodsRefundHistory:returned('partial',1).refunds,
   }],
  }};
 }};
 const metrics=await readMetrics({db,table:'staff',readRecommendationReturns:recommendationReturnReader(db)},{days:'1'},{now});
 assert.equal(metrics.outcomesEnabled,true);
 const summary=metrics.totals;
 assert.equal(summary.purchases,9);
 assert.equal(summary.completed,3);
 assert.equal(summary.netCompleted,2);
 assert.equal(summary.cancelled,1);
 assert.equal(summary.partiallyRefunded,1);
 assert.equal(summary.fullyRefunded,1);
 assert.equal(summary.outcomeUnknown,4);
 assert.equal(metrics.sections[0].netCompleted,2);
 assert(!JSON.stringify(metrics).includes('purchaseOrderRef'));
 assert(!JSON.stringify(metrics).includes('wrong-hash-missing'));
});

test('keeps proven deliveries when refund data is unreadable and labels unknowns',async()=>{
 const db={send:async ({input})=>input.TableName ? {Items:[purchase('one')]} : {Responses:{WizzOrders:[order('one')]}}};
 const result=await readMetrics({db,table:'staff',readRecommendationReturns:async()=>{throw Error('unavailable');}},{days:'1'},{now});
 assert.equal(result.totals.completed,1);
 assert.equal(result.totals.outcomeUnknown,1);
 assert.equal(result.totals.netCompleted,0);
});
