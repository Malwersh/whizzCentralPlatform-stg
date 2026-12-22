'use strict';

const {GetCommand}=require('@aws-sdk/lib-dynamodb');
const budget=require('./goods-campaign-budget');

const TABLE='staging-MerchantPlatform';
const ACTIONS=['PUBLISH','RESUME'];
const isManager=member=>['MANAGER','BRANCH_MANAGER','LEGACY_MANAGER'].includes(member?.role);
const keyFor=(ownerId,subjectId)=>({pk:'PERSON#'+ownerId,sk:'OFFER_SPEND#'+subjectId});
const amount=value=>Number.isSafeInteger(value)&&value>0;
const fail=(code,status)=>Object.assign(Error(code),{status});
const get=async(db,key)=>(await db.send(new GetCommand({TableName:TABLE,Key:key,ConsistentRead:true}))).Item;

function settings(input, now) {
 const {branchIds,actions,startsAt,endsAt,perOrderIqd,perCampaignIqd,totalIqd}=input;
 if(!Array.isArray(branchIds)||branchIds.length<1||branchIds.length>15||
    branchIds.some(id=>typeof id!=='string'||!id||id.length>150)||
    !Array.isArray(actions)||actions.length<1||actions.some(action=>!ACTIONS.includes(action))||
    ![perOrderIqd,perCampaignIqd,totalIqd].every(amount)||perOrderIqd>perCampaignIqd||perCampaignIqd>totalIqd||
    typeof startsAt!=='string'||typeof endsAt!=='string'||!Number.isFinite(Date.parse(startsAt))||
    !(Date.parse(endsAt)>Math.max(now,Date.parse(startsAt)))){
  throw fail('INVALID_OFFER_SPENDING_DELEGATION',400);
 }
 return {branchIds:[...new Set(branchIds)],actions:[...new Set(actions)],startsAt:new Date(startsAt).toISOString(),
  endsAt:new Date(endsAt).toISOString(),perOrderIqd,perCampaignIqd,totalIqd};
}

function put(item, previous, activeAt) {
 const key={pk:item.pk,sk:item.sk};
 if(!previous)return {Put:{TableName:TABLE,Item:item,ConditionExpression:'attribute_not_exists(pk)'}};
 const names={'#v':'version'};
 const values={':v':previous.version};
 let expression='#v=:v';
 if(activeAt){
  Object.assign(values,{':at':activeAt,':active':'ACTIVE'});
  names['#status']='status';
  expression+=' AND #status=:active AND startsAt<=:at AND endsAt>:at';
 }
 return {Put:{TableName:TABLE,Item:{...item,...key},ConditionExpression:expression,
  ExpressionAttributeNames:names,ExpressionAttributeValues:values}};
}

function view(row) {
 if(!row)return null;
 const {pk,sk,...grant}=row;
 return {...grant,remainingIqd:grant.totalIqd-grant.committedIqd};
}

async function authorizeActivation(db, {ownerId,subjectId,branchId,member,row,now}) {
 if(!isManager(member)||!subjectId||row.requiresSharedFunding===true||
    (process.env.ENVIRONMENT||process.env.PLATFORM_ENVIRONMENT)==='production'){
  throw fail('OWNER_FINANCIAL_AUTHORIZATION_REQUIRED',403);
 }
 const grant=await get(db,keyFor(ownerId,subjectId));
 const commitmentKey={pk:'BRANCH#'+branchId,sk:'OFFER_SPEND_COMMITMENT#'+row.discountId};
 const commitment=await get(db,commitmentKey);
 const action=commitment||['active','paused'].includes(row.status)?'RESUME':'PUBLISH';
 if(!grant||grant.ownerId!==ownerId||grant.subjectId!==subjectId||grant.status!=='ACTIVE'||
    !grant.branchIds.includes(branchId)||!grant.actions.includes(action)||
    !(grant.startsAt<=now&&grant.endsAt>now)||!(Date.parse(row.valid_to)<=Date.parse(grant.endsAt))){
  throw fail('OWNER_FINANCIAL_AUTHORIZATION_REQUIRED',403);
 }
 const scope=budget.selfScope(branchId,row.discountId);
 const key=budget.keyFor(scope.policyId);
 const saved=await get(db,key);
 const balance=budget.read(saved,scope);
 const allocation=balance.merchant.allocatedIqd;
 const perOrder=row.type==='fixedAmount'?row.value:row.maxDiscountAmount;
 if(!amount(perOrder)||perOrder>grant.perOrderIqd||allocation>grant.perCampaignIqd||
    allocation!==row.selfBudgetIqd||balance.platform.allocatedIqd!==0||balance.merchant.availableIqd<=0||
    (commitment&&(commitment.ownerId!==ownerId||commitment.subjectId!==subjectId||commitment.amountIqd!==allocation))){
  throw fail('OFFER_SPENDING_LIMIT_EXCEEDED',409);
 }
 const additional=commitment?0:allocation;
 const committedIqd=grant.committedIqd+additional;
 if(!Number.isSafeInteger(committedIqd)||committedIqd>grant.totalIqd){
  throw fail('OFFER_SPENDING_LIMIT_EXCEEDED',409);
 }
 return [
  put({...grant,committedIqd,version:grant.version+1},grant,now),
  {ConditionCheck:{TableName:TABLE,Key:key,ConditionExpression:'#v=:v AND merchant=:merchant AND platform=:platform',
   ExpressionAttributeNames:{'#v':'version'},ExpressionAttributeValues:{':v':saved.version,':merchant':saved.merchant,':platform':saved.platform}}},
  ...(commitment?[]:[put({...commitmentKey,ownerId,subjectId,branchId,campaignId:row.discountId,
   amountIqd:allocation,createdAt:now},null)]),
 ];
}

module.exports={isManager,keyFor,get,settings,put,view,authorizeActivation};
