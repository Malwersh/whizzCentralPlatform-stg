'use strict';

const {BatchGetCommand} = require('@aws-sdk/lib-dynamodb');

const holds = 'staging-Holds';
const platform = 'staging-MerchantPlatform';
const holdSortKey = 'POST_DELIVERY_UNIT_REFUNDS';
const safeId = /^[a-z0-9][a-z0-9_:#.-]{0,149}$/i;

const holdKey = ({orderId}) => ({orderId, sk:holdSortKey});
const correctionKey = ({orderId,branchId}) => ({pk:'MERCHANT_CORRECTIONS#'+branchId,sk:'ORDER#'+orderId});
const projection = attributes => ({
 ConsistentRead:true,
 ExpressionAttributeNames:Object.fromEntries(attributes.map((name,i)=>['#a'+i,name])),
 ProjectionExpression:attributes.map((_,i)=>'#a'+i).join(','),
});

function normalize(order, hold, correction) {
 if (hold && (hold.orderId !== order.orderId || hold.branchId !== order.branchId ||
     hold.kind !== holdSortKey || !Array.isArray(hold.refunds))) return null;
 const key = correctionKey(order);
 if (correction && (correction.pk !== key.pk || correction.sk !== key.sk ||
     correction.branchId !== order.branchId || correction.kind !== 'MERCHANT_CORRECTION_ORDER_TOTALS' ||
     (correction.goodsRefundHistory !== undefined && !Array.isArray(correction.goodsRefundHistory)))) return null;
 const refunds = new Map();
 const occupied = new Map();
 const awaiting = new Set();
 const seen = new Set();
 for (const entry of hold?.refunds || []) {
  if (!entry || !safeId.test(entry.refundId ?? '') || seen.has(entry.refundId)) return null;
  seen.add(entry.refundId);
  if (entry.status === 'RESERVED' || entry.status === 'CANCELLED') awaiting.add(entry.refundId);
  else if (!['PAID','RESOLVED'].includes(entry.status)) return null;
 }
 for (const group of [
  (hold?.refunds || []).filter(entry => ['PAID','RESOLVED'].includes(entry.status)),
  correction?.goodsRefundHistory || [],
 ]) {
  const groupIds = new Set();
  for (const entry of group) {
   if (!entry || !safeId.test(entry.refundId ?? '') || groupIds.has(entry.refundId) ||
       awaiting.has(entry.refundId) || !Array.isArray(entry.units) || !entry.units.length ||
       entry.units.length > 1000) return null;
   groupIds.add(entry.refundId);
   const ranges = [];
   for (const unit of entry.units) {
    if (!unit || !safeId.test(unit.lineId ?? '') ||
        !Number.isSafeInteger(unit.firstUnit) || unit.firstUnit < 1 ||
        !Number.isSafeInteger(unit.quantity) || unit.quantity < 1 ||
        unit.firstUnit + unit.quantity - 1 > 1000) return null;
    ranges.push([unit.lineId,unit.firstUnit,unit.quantity]);
   }
   ranges.sort((a,b) => a[0].localeCompare(b[0]) || a[1]-b[1]);
   const fingerprint = JSON.stringify(ranges);
   if (refunds.has(entry.refundId)) {
    if (refunds.get(entry.refundId) !== fingerprint) return null;
    continue;
   }
   refunds.set(entry.refundId,fingerprint);
   for (const [line,first,quantity] of ranges) {
    if (!occupied.has(line)) occupied.set(line, []);
    occupied.get(line).push([first,first+quantity-1]);
   }
  }
 }
 const lines = [];
 for (const [lineId,ranges] of occupied) {
  let end = 0;
  for (const [first,last] of ranges.sort((a,b)=>a[0]-b[0])) {
   if (first <= end) return null;
   end = last;
  }
  lines.push({lineId,quantity:ranges.reduce((total,[first,last])=>total+last-first+1,0),lastUnit:end});
 }
 return {branchId:order.branchId,lines};
}

function recommendationReturnReader(db) {
 return async (orders,{asOf}) => {
  if (orders.length > 3000) throw Error('RECOMMENDATION_RETURNS_CAPACITY');
  const results = new Map();
  const abortSignal = AbortSignal.timeout(6000);
  for (let start=0; start<orders.length; start+=50) {
   const batch = orders.slice(start,start+50);
   let request = {
    [holds]:{...projection(['orderId','sk','kind','branchId','refunds']),Keys:batch.map(holdKey)},
    [platform]:{...projection(['pk','sk','kind','branchId','goodsRefundHistory']),Keys:batch.map(correctionKey)},
   };
   const unitRecords = new Map();
   const corrections = new Map();
   for (let attempt=0; Object.keys(request).length && attempt<3; attempt++) {
    const page = await db.send(new BatchGetCommand({RequestItems:request}),{abortSignal});
    for (const row of page.Responses?.[holds] || []) unitRecords.set(row.orderId,row);
    for (const row of page.Responses?.[platform] || []) corrections.set(JSON.stringify([row.pk,row.sk]),row);
    request = page.UnprocessedKeys || {};
    if (Object.keys(request).length && attempt<2) await new Promise(resolve=>setTimeout(resolve,25*2**attempt));
   }
   if (Object.keys(request).length) throw Error('RECOMMENDATION_RETURNS_INCOMPLETE');
   for (const order of batch) {
    const {pk,sk} = correctionKey(order);
    const proof = normalize(order,unitRecords.get(order.orderId),corrections.get(JSON.stringify([pk,sk])));
    if (proof) results.set(order.orderId,proof);
   }
  }
  return {asOf,orders:results};
 };
}

module.exports = {recommendationReturnReader,normalize};
