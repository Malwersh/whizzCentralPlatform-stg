const {test} = require('node:test');
const {rebuild} = require('../home-discovery');
const {recommendationReturnReader} = require('../recommendation-return-source');
const assert = require('node:assert/strict');
const {recommendationOrderStats} = require('../recommendation-order-stats');
const now = Date.parse('2026-12-30T10:00:00Z');
const order = (id, branch, deliveredAt, items) => ({
 orderId:id, PK:'ORDER#'+id, SK:'META', businessId:branch, status:'delivered', createdAt:deliveredAt, deliveredAt, items,
});
const item = (itemId, lineId, quantity) => ({itemId,lineId,quantity});
const evidence = (orders, overrides = {}) => async (keys, scope) => {
 assert.equal(scope.asOf,now);
 return {asOf:now,orders:new Map(keys.map(({orderId,branchId})=>[
  orderId, orders ? orders[orderId] : {branchId,lines:[]},
 ])),...overrides};
};

test('counts distinct completed orders, drops fully returned lines and keeps partial quantities', async () => {
 const a=order('a','branch','2026-12-29T12:00:00Z',[item('pizza','one',2),item('pizza','two',1),item('dip','three',1)]);
 const b=order('b','branch','2026-12-19T15:00:00Z',[item('pizza','one',1),item('dip','two',1)]);
 const canceled={...order('c','branch',a.deliveredAt,[item('pizza','one',1)]),orderStatus:'canceled'};
 const trial={...order('t','branch',a.deliveredAt,[item('dip','two',1)]),isTestOrder:true};
 const result=await recommendationOrderStats([a,a,b,canceled,trial],now,evidence({
  a:{branchId:'branch',lines:[{lineId:'one',quantity:1},{lineId:'three',quantity:1}]},
  b:{branchId:'branch',lines:[{lineId:'one',quantity:1}]},
 }));
 assert.deepEqual(result,{branch:{pizza:{days30:1,recent:1,previous:0},dip:{days30:1,recent:0,previous:1}}});
});

test('uses midnight in Baghdad and excludes the current partial day from week comparisons',async () => {
 const rows=[
  order('recent','branch','2026-12-22T21:01:00Z',[item('pizza','a',1)]),
  order('previous','branch','2026-12-22T20:59:00Z',[item('pizza','a',1)]),
  order('today','branch','2026-12-29T21:01:00Z',[item('pizza','a',1)]),
 ];
 const result=await recommendationOrderStats(rows,now,evidence());
 assert.deepEqual(result.branch.pizza,{days30:3,recent:1,previous:1});
});

test('does not publish misleading branch metrics for missing, invalid or stale return evidence',async () => {
 const a=order('a','unverified','2026-12-29T20:59:00Z',[item('pizza','a',1)]);
 const b=order('b','verified','2026-12-29T20:59:00Z',[item('pizza','b',1)]);
 const result=await recommendationOrderStats([a,b],now,evidence({b:{branchId:'verified',lines:[]}}));
 assert.deepEqual(Object.keys(result),['verified']);
 assert.deepEqual(await recommendationOrderStats([b],now,evidence(undefined,{asOf:now-1})),{});
 assert.deepEqual(await recommendationOrderStats([b],now,evidence({b:{branchId:'verified',lines:[{lineId:'b',quantity:2}]}})),{});
});

test('worker keeps legacy unit counts separate from verified recommendation counts',async () => {
 const rows=[order('a','branch','2026-12-29T12:00:00Z',[{productId:'pizza',lineId:'one',quantity:3}])];
 const writes=[];
 const ctx={table:'Staff',
  db:{send:async cmd=>{
   if(cmd.constructor.name==='GetCommand')return cmd.input.Key.sk==='RECOMMENDATIONS#CURRENT'
    ?{Item:{published:{policy:{enabled:true,branches:['branch'],sections:['popular']}}}}:{};

   if(cmd.constructor.name==='ScanCommand'){
    assert.match(cmd.input.ProjectionExpression,/deliveredAt/);
    return {Items:rows};
   }
   if(cmd.constructor.name==='BatchGetCommand'){
    assert.equal(cmd.input.RequestItems['staging-Holds'].Keys[0].orderId,'a');
    return {Responses:{'staging-Holds':[{
     orderId:'a',branchId:'branch',kind:'POST_DELIVERY_UNIT_REFUNDS',
     refunds:[{status:'PAID',refundId:'r1',units:[{lineId:'one',firstUnit:1,quantity:2}]}],
    }]}};
   }
   writes.push(cmd.input.TransactItems[0].Put.Item);
   return {};
  }},
 };
 ctx.readRecommendationReturns=recommendationReturnReader(ctx.db);
 await rebuild(ctx,{now});
 const [snapshot, marker]=writes;
 assert.equal(snapshot.asOf,marker.asOf);
 assert.equal(snapshot.counts.pizza,3);
 assert.deepEqual(snapshot.recommendationOrders,{
  version:1,timezone:'Asia/Baghdad',counts:{pizza:{days30:1,recent:1,previous:0}},
 });
});
