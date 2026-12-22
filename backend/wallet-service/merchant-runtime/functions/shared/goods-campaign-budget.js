'use strict';

const keyFor = policyId => ({pk:'GOODS_CAMPAIGN_BUDGET#'+policyId,sk:'CURRENT'});
// Shared funding IDs cannot contain '#'. This namespace stays stable across offer edits.
const isSelfFunded = id => typeof id === 'string' && id.startsWith('SELF#');
function selfScope(branchId, campaignId) {
 return {policyId:'SELF#'+campaignId,policyVersion:1,branchId,campaignId,campaignVersion:1};
}
const sides = ['merchant','platform'];
const validAmount = value => Number.isSafeInteger(value) && value >= 0;
const fail = code => { throw Object.assign(Error(code),{code,status:409,statusCode:409}); };

function initialize(policy, allocation, approvedAt) {
 if (!validAmount(allocation.merchantIqd) || !validAmount(allocation.platformIqd)) fail('GOODS_CAMPAIGN_BUDGET_UNAVAILABLE');
 const empty = allocatedIqd => ({allocatedIqd,reservedIqd:0,consumedIqd:0,reversedIqd:0});
 return {...keyFor(policy.id),kind:'GOODS_CAMPAIGN_BUDGET',version:1,
  policyId:policy.id,policyVersion:policy.version,branchId:policy.branchId,
  campaignId:policy.campaignId,campaignVersion:policy.campaignVersion,approvedAt,
  merchant:empty(allocation.merchantIqd),platform:empty(allocation.platformIqd)};
}

function read(row, scope) {
 if(!row||row.kind!=='GOODS_CAMPAIGN_BUDGET'||!validAmount(row.version)||row.version<1||
    Object.entries(scope).some(([key,value])=>row[key]!==value))fail('GOODS_CAMPAIGN_BUDGET_UNAVAILABLE');
 return Object.fromEntries(sides.map(side=>{
  const entry=row[side];
  if(!entry||!Object.keys(entry).every(key=>['allocatedIqd','reservedIqd','consumedIqd','reversedIqd'].includes(key))||
     !['allocatedIqd','reservedIqd','consumedIqd','reversedIqd'].every(key=>validAmount(entry[key]))||
     entry.reversedIqd>entry.consumedIqd||
     entry.reservedIqd>entry.allocatedIqd-entry.consumedIqd)fail('GOODS_CAMPAIGN_BUDGET_UNAVAILABLE');
  return [side,{...entry,availableIqd:entry.allocatedIqd-entry.consumedIqd-entry.reservedIqd,
   netIqd:entry.consumedIqd-entry.reversedIqd}];
 }));
}

// A funding policy partitions the same campaign's spending by source. Keep the
// original ledgers so an order can still settle against the source it reserved.
function merchantLifetime(selfBalance, sharedBalance) {
 const {allocatedIqd}=selfBalance;
 const reservedIqd=selfBalance.reservedIqd+sharedBalance.reservedIqd;
 const consumedIqd=selfBalance.consumedIqd+sharedBalance.consumedIqd;
 const reversedIqd=selfBalance.reversedIqd+sharedBalance.reversedIqd;
 const committedIqd=reservedIqd+consumedIqd;
 if(![reservedIqd,consumedIqd,reversedIqd,committedIqd].every(validAmount))fail('GOODS_CAMPAIGN_BUDGET_UNAVAILABLE');
 return {allocatedIqd,reservedIqd,consumedIqd,reversedIqd,netIqd:consumedIqd-reversedIqd,
  availableIqd:Math.max(0,allocatedIqd-committedIqd),overspentIqd:Math.max(0,committedIqd-allocatedIqd)};
}

function movement(table, row, scope, operation, amounts, at) {
 const balances=read(row,scope);
 if(!['RESERVE','CONSUME','RELEASE','REVERSE'].includes(operation)||
    row.version>=Number.MAX_SAFE_INTEGER)fail('GOODS_CAMPAIGN_BUDGET_UNAVAILABLE');
 const next={...row,version:row.version+1,updatedAt:at};
 for(const side of sides){
  const amount=amounts[side+'Iqd'];
  if(!validAmount(amount))fail('GOODS_CAMPAIGN_BUDGET_UNAVAILABLE');
  const {availableIqd,netIqd,...balance}=balances[side];
  if(operation==='RESERVE'){
   if(row.closedAt)fail('GOODS_CAMPAIGN_BUDGET_EXHAUSTED');
   if(amount>availableIqd)fail('GOODS_CAMPAIGN_BUDGET_EXHAUSTED');
   balance.reservedIqd+=amount;
  }else if(operation==='REVERSE'){
   if(amount>netIqd)fail('GOODS_CAMPAIGN_BUDGET_CONFLICT');
   balance.reversedIqd+=amount;
  }else{
   if(amount>balance.reservedIqd)fail('GOODS_CAMPAIGN_BUDGET_CONFLICT');
   balance.reservedIqd-=amount;
   if(operation==='CONSUME')balance.consumedIqd+=amount;
  }
  next[side]=balance;
 }
 return {Put:{TableName:table,Item:next,
  ConditionExpression:'#v=:v AND #m=:m AND #p=:p',
  ExpressionAttributeNames:{'#v':'version','#m':'merchant','#p':'platform'},
  ExpressionAttributeValues:{':v':row.version,':m':row.merchant,':p':row.platform}}};
}

function movementRecord(update, operation, amounts, at, orderId, refundId) {
 const {TableName,Item}=update.Put;
 const timestamp=typeof at==='string'&&Number.isFinite(Date.parse(at))&&new Date(at).toISOString()===at;
 const validId=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_:#.-]{0,149}$/.test(value);
 if(!timestamp||!validId(orderId)||refundId!==undefined&&!validId(refundId))
  fail('GOODS_CAMPAIGN_BUDGET_UNAVAILABLE');
 return {Put:{TableName,Item:{
  pk:Item.pk,sk:'MOVEMENT#'+at+'#'+String(Item.version).padStart(16,'0'),
  kind:'GOODS_CAMPAIGN_BUDGET_MOVEMENT',schemaVersion:1,version:Item.version,
  branchId:Item.branchId,campaignId:Item.campaignId,policyId:Item.policyId,policyVersion:Item.policyVersion,
  operation,orderId,at,merchantIqd:amounts.merchantIqd,platformIqd:amounts.platformIqd,
  ...(refundId===undefined?{}:{refundId}),
 },ConditionExpression:'attribute_not_exists(pk)'}};
}

function releaseDelegation(table, grant, ownerId, subjectId, amountIqd) {
 if(!grant||grant.ownerId!==ownerId||grant.subjectId!==subjectId||
    grant.pk!=='PERSON#'+ownerId||grant.sk!=='OFFER_SPEND#'+subjectId||
    !validAmount(grant.version)||grant.version<1||grant.version>=Number.MAX_SAFE_INTEGER||
    !validAmount(amountIqd)||!validAmount(grant.committedIqd)||grant.committedIqd<amountIqd)
  fail('GOODS_CAMPAIGN_BUDGET_UNAVAILABLE');
 return {Update:{TableName:table,Key:{pk:grant.pk,sk:grant.sk},
  UpdateExpression:'SET #v=:next, committedIqd=:remaining',
  ConditionExpression:'#v=:v AND committedIqd=:prior AND ownerId=:owner AND subjectId=:subject',
  ExpressionAttributeNames:{'#v':'version'},
  ExpressionAttributeValues:{':v':grant.version,':prior':grant.committedIqd,':owner':ownerId,':subject':subjectId,
   ':next':grant.version+1,':remaining':grant.committedIqd-amountIqd}}};
}

function delegationRead(table, ownerId, subjectId) {
 return {TableName:table,Key:{pk:'PERSON#'+ownerId,sk:'OFFER_SPEND#'+subjectId},ConsistentRead:true,
  ProjectionExpression:'pk,sk,#v,ownerId,subjectId,committedIqd',ExpressionAttributeNames:{'#v':'version'}};
}

module.exports={keyFor,initialize,read,movement,movementRecord,isSelfFunded,selfScope,merchantLifetime,delegationRead,releaseDelegation};
