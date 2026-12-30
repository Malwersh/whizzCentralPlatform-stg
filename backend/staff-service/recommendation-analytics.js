'use strict';

const {QueryCommand} = require('@aws-sdk/lib-dynamodb');

const DAY = 86400000;
const formatBaghdad = new Intl.DateTimeFormat('en-CA', {
 timeZone:'Asia/Baghdad',year:'numeric',month:'2-digit',day:'2-digit',
});
const id = value => typeof value==='string' && /^[-\w]{1,128}$/.test(value);
const unavailable = () => Object.assign(Error('Recommendation events unavailable.'),{status:503});
const fields = ['pk','sk','kind','schemaVersion','surface','requestId','branchId','sectionId',
 'productId','rank','action','policyVersion','receivedAt','recommendationEventExpiresAt','occurredAt','purchaseOrderRef'];

function filter(input,now) {
 const days=Number(input?.days ?? 7);
 const branchId=input?.branchId;
 if (![1,7].includes(days) || (branchId!==undefined && !id(branchId))) {
  throw Object.assign(Error('Invalid recommendation analytics filters.'),{status:400});
 }
 const today=Date.parse(formatBaghdad.format(now)+'T00:00:00Z');
 return {branchId,days:Array.from({length:days},(_,i)=>new Date(today-i*DAY).toISOString().slice(0,10))};
}

const outcomeFields=['completed','netCompleted','cancelled','partiallyRefunded','fullyRefunded','outcomeUnknown'];

async function summarize(ctx, rows, now, branchId) {
 const sections=new Map();
 const placements=new Map();
 const purchases=new Map();
 let lastReceived;
 for (const row of rows) {
  if (row?.kind!=='STORE_RECOMMENDATION_EVENT' || row.schemaVersion!==1 || row.surface!=='store' ||
      !id(row.requestId) || !id(row.branchId) || !id(row.sectionId) || !id(row.productId) ||
      (branchId && row.branchId!==branchId) || !Number.isSafeInteger(row.rank) || row.rank<1 ||
      !Number.isSafeInteger(row.policyVersion) || row.policyVersion<1 ||
      !Number.isSafeInteger(row.recommendationEventExpiresAt) ||
      row.recommendationEventExpiresAt*1000<=now || !['impression','click','cartAdd','cartRemove','purchase'].includes(row.action)) continue;
  const received=Date.parse(row.receivedAt);
  if (!Number.isFinite(received) || received>now) continue;
  const key=JSON.stringify([row.requestId,row.branchId,row.sectionId,row.productId,row.rank,row.policyVersion]);
  if (row.action==='purchase') {
   if (typeof row.sk!=='string' || !/^PURCHASE#[A-Za-z0-9_-]{43}$/.test(row.sk)) continue;
   if (!purchases.has(row.sk)) purchases.set(row.sk,row);
  } else {
   if (!placements.has(key)) placements.set(key,{sectionId:row.sectionId});
   placements.get(key)[row.action]=true;
  }
  if (lastReceived===undefined || received>lastReceived) lastReceived=received;
 }
 const sectionCounts=sectionId=>{
  if (!sections.has(sectionId)) sections.set(sectionId,{
   sectionId,impressions:0,clicks:0,clickedImpressions:0,cartAdds:0,cartRemovals:0,purchases:0,
   ...Object.fromEntries(outcomeFields.map(field=>[field,0])),
  });
  return sections.get(sectionId);
 };
 const outcomesEnabled=typeof ctx.readRecommendationReturns==='function';
 let outcomes;
 if(outcomesEnabled && purchases.size) {
  try {
   outcomes=await require('./recommendation-outcomes').readOutcomes(ctx,[...purchases.values()],now);
  } catch {
   // Preserve gross order counts and label all unresolved outcomes explicitly.
  }
 }
 for (const [sk,row] of purchases) {
  const counts=sectionCounts(row.sectionId);
  counts.purchases++;
  if(outcomesEnabled) {
   const outcome=outcomes?.get(sk)??{outcomeUnknown:1};
   for(const field of outcomeFields) counts[field]+=outcome[field]??0;
  }
 }
 for (const {sectionId,impression,click,cartAdd,cartRemove} of placements.values()) {
  const counts=sectionCounts(sectionId);
  if (impression) counts.impressions++;
  if (click) counts.clicks++;
  if (cartAdd) counts.cartAdds++;
  if (cartAdd && cartRemove) counts.cartRemovals++;
  if (impression && click) counts.clickedImpressions++;
 }
 const metrics=['impressions','clicks','clickedImpressions','cartAdds','cartRemovals','purchases',...outcomeFields];
 const withRate=counts=>({...counts,
  ...(!outcomesEnabled ? Object.fromEntries(outcomeFields.map(field=>[field,null])) : {}),
  clickThroughRate:counts.impressions?counts.clickedImpressions/counts.impressions:null,
 });
 const sectionsWithRates=[...sections.values()].sort((a,b)=>b.impressions-a.impressions||a.sectionId.localeCompare(b.sectionId));
 const totals=Object.fromEntries(metrics.map(key=>[key,sectionsWithRates.reduce((sum,row)=>sum+row[key],0)]));
 return {outcomesEnabled,totals:withRate(totals),sections:sectionsWithRates.map(withRate),
  lastReceivedAt:lastReceived===undefined?null:new Date(lastReceived).toISOString()};
}

async function readMetrics(ctx,input,{now=Date.now()}={}) {
 const {branchId,days}=filter(input,now);
 const rows=[];
 const signal=AbortSignal.timeout(4500);
 for (const day of days) {
  let cursor;
  for (let page=0; page<8; page++) {
   const result=await ctx.db.send(new QueryCommand({
    TableName:ctx.table, KeyConditionExpression:'pk=:partition',
    ExpressionAttributeValues:{':partition':'RECOMMENDATION_EVENTS#'+day},
    ExpressionAttributeNames:Object.fromEntries(fields.map((name,i)=>['#a'+i,name])),
    ProjectionExpression:fields.map((_,i)=>'#a'+i).join(','),
    Limit:500,ExclusiveStartKey:cursor,
   }),{abortSignal:signal});
   rows.push(...result.Items || []);
   if(rows.length>12000)throw unavailable();
   cursor=result.LastEvaluatedKey;
   if(!cursor)break;
   if(page===7)throw unavailable();
  }
 }
 return {timezone:'Asia/Baghdad',from:days.at(-1),to:days[0],...await summarize(ctx,rows,now,branchId)};
}

module.exports={readMetrics};
