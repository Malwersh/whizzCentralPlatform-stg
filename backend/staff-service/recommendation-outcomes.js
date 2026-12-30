'use strict';

const {createHash} = require('node:crypto');
const {BatchGetCommand} = require('@aws-sdk/lib-dynamodb');

const ordersTable='WizzOrders';
const fields=['PK','SK','storeId','status','orderStatus','createdAt','deliveredAt','completedAt','items'];
const terminalDelivery=new Set(['DELIVERED','COMPLETED']);
const cancelled=new Set(['CANCELLED','CANCELED','REJECTED']);
const inProgress=new Set([
 'PENDING','CONFIRMED','IN_KITCHEN','PREPARING','READY','READY_FOR_PICKUP',
 'PICKED_UP','OUT_FOR_DELIVERY','IN_TRANSIT','DELIVERING',
]);
const id=value=>typeof value==='string'&&/^[-\w]{1,128}$/.test(value);
const digest=id=> 'PURCHASE#'+createHash('sha256').update(id).digest('base64url');

function matchesOrder(row,order) {
 const ref=row.purchaseOrderRef;
 return order?.SK==='META' && order.storeId===row.branchId &&
  typeof row.occurredAt==='string' && Number.isFinite(Date.parse(row.occurredAt)) &&
  Date.parse(row.occurredAt)===Date.parse(order.createdAt) &&
  order.PK==='ORDER#'+ref.orderId;
}

async function readOrders(db,keys) {
 const result=new Map();
 const signal=AbortSignal.timeout(4000);
 for (let offset=0;offset<keys.length;offset+=50) {
  let request={[ordersTable]:{
   Keys:keys.slice(offset,offset+50).map(id=>({PK:'ORDER#'+id,SK:'META'})),
   ConsistentRead:true,
   ExpressionAttributeNames:Object.fromEntries(fields.map((field,i)=>['#o'+i,field])),
   ProjectionExpression:fields.map((_,i)=>'#o'+i).join(','),
  }};
  for (let attempt=0;Object.keys(request).length&&attempt<3;attempt++) {
   const page=await db.send(new BatchGetCommand({RequestItems:request}),{abortSignal:signal});
   for(const row of page.Responses?.[ordersTable]||[]) result.set(row.PK,row);
   request=page.UnprocessedKeys||{};
  }
  if(Object.keys(request).length) throw Error('RECOMMENDATION_ORDER_OUTCOMES_INCOMPLETE');
 }
 return result;
}

async function readOutcomes({db,readRecommendationReturns},rows,now) {
 const outcomes=new Map();
 const linked=rows.filter(row=>{
  const ref=row.purchaseOrderRef;
  return id(ref?.orderId) && id(ref?.lineId) && digest(ref.orderId)===row.sk;
 });
 if(linked.length>250) throw Error('RECOMMENDATION_ORDER_OUTCOMES_CAPACITY');
 const ids=[...new Set(linked.map(row=>row.purchaseOrderRef.orderId))];
 const orders=await readOrders(db,ids);
 const delivered=[];
 for(const row of linked) {
  const ref=row.purchaseOrderRef;
  const order=orders.get('ORDER#'+ref.orderId);
  if(!matchesOrder(row,order)) continue;
  const lines=Array.isArray(order.items)?order.items.filter(line=>line?.lineId===ref.lineId):[];
  const line=lines[0];
  if(lines.length!==1||line.itemId!==row.productId||
     !Number.isSafeInteger(line.quantity)||line.quantity<1||line.quantity>1000) continue;
  const status=String(order.status||order.orderStatus||'').toUpperCase();
  const secondary=String(order.orderStatus||status).toUpperCase();
  if(cancelled.has(status)&&cancelled.has(secondary)) {
   outcomes.set(row.sk,{cancelled:1});
   continue;
  }
  if(!terminalDelivery.has(status)||!terminalDelivery.has(secondary)) {
   if(inProgress.has(status)&&inProgress.has(secondary)) {
    outcomes.set(row.sk,{});
   }
   continue;
  }
  const time=Date.parse(order.deliveredAt??order.completedAt);
  if(!Number.isFinite(time)||time<Date.parse(order.createdAt)||time>now) continue;
  outcomes.set(row.sk,{completed:1,outcomeUnknown:1});
  delivered.push({orderId:ref.orderId,branchId:row.branchId,sk:row.sk,lineId:ref.lineId,quantity:line.quantity});
 }
 if(!delivered.length) return outcomes;
 let evidence;
 try {
  evidence=await readRecommendationReturns(delivered.map(({orderId,branchId})=>({orderId,branchId})),{asOf:now});
 } catch {
  // Retain verified delivery counts when the refund source is unavailable.
  return outcomes;
 }
 if(evidence?.asOf!==now||!(evidence.orders instanceof Map)) return outcomes;
 for(const order of delivered) {
  const proof=evidence.orders.get(order.orderId);
  if(proof?.branchId!==order.branchId||!Array.isArray(proof.lines)) continue;
  const returns=proof.lines.filter(line=>line?.lineId===order.lineId);
  const returned=returns[0]?.quantity??0;
  if(returns.length>1||!Number.isSafeInteger(returned)||returned<0||
     returned>order.quantity||returns[0]?.lastUnit>order.quantity) continue;
  const remaining=order.quantity-returned;
  outcomes.set(order.sk,{
   completed:1,
   netCompleted:Number(remaining>0),
   partiallyRefunded:Number(returned>0&&remaining>0),
   fullyRefunded:Number(remaining===0),
  });
 }
 return outcomes;
}

module.exports={readOutcomes};
