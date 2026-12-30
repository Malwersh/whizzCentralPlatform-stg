const {test} = require('node:test');
const assert = require('node:assert/strict');
const {recommendationReturnReader,normalize} = require('../recommendation-return-source');

const order = {orderId:'o1',branchId:'branch'};
const unit = (lineId,firstUnit,quantity) => ({lineId,firstUnit,quantity});
const paid = {refundId:'r1',status:'PAID',units:[unit('CONFIG#line',1,1)]};
const hold = refunds => ({kind:'POST_DELIVERY_UNIT_REFUNDS',...order,refunds});
const correction = goodsRefundHistory => ({
 pk:'MERCHANT_CORRECTIONS#branch',sk:'ORDER#o1',kind:'MERCHANT_CORRECTION_ORDER_TOTALS',
 branchId:'branch',goodsRefundHistory,
});

test('merges cash and non-cash records with legacy approvals without double subtraction',()=>{
 const legacy={refundId:'r2',units:[unit('CONFIG#line',2,1)]};
 const free={refundId:'r3',status:'RESOLVED',units:[unit('gift',1,1)]};
 const result=normalize(order,hold([paid,free,{refundId:'r4',status:'RESERVED'}]),correction([paid,legacy]));
 assert.deepEqual(result,{branchId:'branch',lines:[
  {lineId:'CONFIG#line',quantity:2,lastUnit:2},{lineId:'gift',quantity:1,lastUnit:1},
 ]});
});

test('rejects wrong-branch rows, conflicting duplicate refunds and overlapping units',()=>{
 assert.equal(normalize(order,{...hold([paid]),branchId:'foreign'},null),null);
 assert.equal(normalize(order,hold([paid]),correction([{...paid,units:[unit('CONFIG#line',2,1)]}])),null);
 assert.equal(normalize(order,hold([paid]),correction([{...paid,refundId:'r2'}])),null);
 assert.equal(normalize(order,hold([{...paid,status:'RESERVED'}]),correction([paid])),null);
});

test('uses consistent projected batch reads, retries unprocessed keys and treats proven absence as zero',async()=>{
 let calls=0;
 const read=recommendationReturnReader({send:async command=>{
  const request=command.input.RequestItems;
  calls++;
  if(calls===1){
   assert.equal(request['staging-Holds'].ConsistentRead,true);
   assert.deepEqual(request['staging-Holds'].Keys,[{orderId:'o1',sk:'POST_DELIVERY_UNIT_REFUNDS'}]);
   assert.equal(request['staging-MerchantPlatform'].Keys[0].pk,'MERCHANT_CORRECTIONS#branch');
   return {UnprocessedKeys:{'staging-Holds':request['staging-Holds']}};
  }
  assert.deepEqual(Object.keys(request),['staging-Holds']);
  return {Responses:{}};
 }});
 const result=await read([order],{asOf:1234});
 assert.equal(calls,2);
 assert.deepEqual(result.orders.get('o1'),{branchId:'branch',lines:[]});
});

test('unprocessed read failures never become zero refunds',async()=>{
 const read=recommendationReturnReader({send:async command=>({UnprocessedKeys:command.input.RequestItems})});
 await assert.rejects(read([order],{asOf:1234}),/RECOMMENDATION_RETURNS_INCOMPLETE/);
});
