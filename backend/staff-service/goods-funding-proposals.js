'use strict';

const {QueryCommand}=require('@aws-sdk/lib-dynamodb');
const limits=require('./funding-campaign-limits');
const actions=new Set(['SUBMIT_GOODS_FUNDING_PROPOSAL','WITHDRAW_GOODS_FUNDING_PROPOSAL','DECLINE_GOODS_FUNDING_PROPOSAL']);
const enabled=()=>process.env.OFFERS_OWNER_FUNDING_REQUESTS_ENABLED==='true';
const prefix='GOODS_FUNDING_PROPOSAL#';
const key=(branch,campaign)=>({pk:'BRANCH#'+branch,sk:prefix+campaign});
const included=(row,branch)=>row?.ownerId===branch.ownerId&&row?.businessId===branch.businessId&&row?.organizationId===branch.organizationId;
const normalize=row=>({
 campaignId:row.campaignId,campaignVersion:row.campaignVersion,campaignLabel:row.campaignLabel,
 version:row.version,status:row.status,purpose:row.purpose,
 maximumMerchantIqd:row.maximumMerchantIqd,from:row.from,to:row.to,
 responseReason:row.responseReason??null,draftId:row.draftId??null,
 createdAt:row.createdAt,updatedAt:row.updatedAt,
 ...(row.campaignGroupId?{campaignGroupId:row.campaignGroupId,plannedPlatformIqd:row.plannedPlatformIqd}:{}),
});

async function list({db,table,branch}){
 const result=await db.send(new QueryCommand({
  TableName:table,KeyConditionExpression:'pk=:pk AND begins_with(sk,:prefix)',
  ExpressionAttributeValues:{':pk':'BRANCH#'+branch.businessId,':prefix':prefix},ConsistentRead:true,Limit:100,
 }));
 return {items:(result.Items??[]).filter(row=>included(row,branch)).map(normalize),more:!!result.LastEvaluatedKey};
}

async function read({table,staffTable,discountTable,branch,get,write,baseGuards,at},campaignId){
 const [current,campaign]=await Promise.all([get(table,key(branch.businessId,campaignId)),
   get(discountTable,{discountId:campaignId})]);
 const proposal=included(current,branch)?normalize(current):null;
 if(proposal?.status==='COUNTER_OFFERED'){
  const consent=await get(staffTable,{pk:'DISCOUNT_FUNDING#'+current.draftId,sk:'CONSENT#'+current.draftVersion});
  proposal.ownerAccepted=consent?.subjectId===branch.ownerId;
 }
 let eligible;
 if(campaign?.businessId===branch.businessId&&Number.isSafeInteger(campaign.version)&&campaign.version>=1&&
    campaign.status!=='ended'&&!campaign.isDeleted&&!campaign.deletedAt&&!campaign.deletionRequestId&&
    Number.isFinite(Date.parse(campaign.validFrom??campaign.valid_from??campaign.startDate))&&
    Date.parse(campaign.validTo??campaign.valid_to??campaign.endDate)>Date.parse(at)){
  try{
   if(campaign.campaignGroupId!==undefined&&(process.env.OFFERS_MULTI_BRANCH_CAMPAIGNS_ENABLED!=='true'||
     campaign.campaignOwnerId!==branch.ownerId||campaign.campaignPlatformIqd<=0))fail('CAMPAIGN_FUNDING_ALLOCATION_MISMATCH',409);
   const bounds=limits.reviewBounds(campaign,{source:'MERCHANT',merchantNumerator:1,denominator:1,merchantShareFinalRounding:{incrementIqd:1}});
   eligible={campaignVersion:campaign.version,maximumOfferIqd:bounds.merchantMaximumIqd,
    ...(campaign.campaignGroupId?{plannedMerchantIqd:campaign.campaignMerchantIqd,plannedPlatformIqd:campaign.campaignPlatformIqd}:{}),
    totalUseLimit:bounds.totalUseLimit,orderDiscountIqd:bounds.orderDiscountIqd,
    from:new Date(campaign.validFrom??campaign.valid_from??campaign.startDate).toISOString(),
    to:new Date(campaign.validTo??campaign.valid_to??campaign.endDate).toISOString()};
  }catch(error){if(error.status!==409)throw error;}
 }
 await write(baseGuards);
 return {proposal,eligible:eligible??null};
}

async function act(ctx,input){
 const {table,staffTable,discountTable,branch,principalId,owner,actor,allowed,get,check,hash,fail,exact,id,version,at,audit,write,baseGuards}=ctx;
 const submit=input.action==='SUBMIT_GOODS_FUNDING_PROPOSAL';
 const withdraw=input.action==='WITHDRAW_GOODS_FUNDING_PROPOSAL';
 if((submit||withdraw)!==owner||!owner&&(!actor.roles?.includes('platform_manager')||!allowed(actor,'commercial.funding.approve')))fail('PERMISSION_REQUIRED',403);
 exact(input,['businessId','action','campaignId','expectedVersion','requestId','reason',...(submit?['campaignVersion','maximumMerchantIqd']:[])]);
 if(typeof input.requestId!=='string'||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(input.requestId)||
    typeof input.reason!=='string'||input.reason.trim().length<5||input.reason.length>300)fail('INVALID_FUNDING_PROPOSAL');
 id(input.campaignId);
 version(input.expectedVersion);
 const selector=key(branch.businessId,input.campaignId);
 const eventKey={pk:selector.pk,sk:'GOODS_FUNDING_PROPOSAL_EVENT#'+input.requestId};
 const [prior,current]=await Promise.all([get(table,eventKey),get(table,selector)]);
 const requestDigest=hash({principalId,input});
 if(prior){
  if(!included(prior,branch)||prior.requestDigest!==requestDigest)fail('REQUEST_ID_CONFLICT',409);
  await write(baseGuards);
  return {...prior.result,replayed:true};
 }
 if(current&&!included(current,branch))fail('COMMERCIAL_SCOPE_MISMATCH',403);
 if((current?.version??0)!==input.expectedVersion)fail('VERSION_OR_STATE_CONFLICT',409);
 const guards=[...baseGuards];
 let next;
 if(submit){
  version(input.campaignVersion);
  if(current&&!['WITHDRAWN','DECLINED'].includes(current.status))fail('VERSION_OR_STATE_CONFLICT',409);
  const campaign=await get(discountTable,{discountId:input.campaignId});
  if(!campaign||campaign.businessId!==branch.businessId||campaign.version!==input.campaignVersion||
     campaign.status==='ended'||campaign.isDeleted||campaign.deletedAt||campaign.deletionRequestId)fail('FUNDING_TERMS_CHANGED',409);
  if(campaign.campaignGroupId!==undefined&&(process.env.OFFERS_MULTI_BRANCH_CAMPAIGNS_ENABLED!=='true'||
     campaign.campaignOwnerId!==branch.ownerId||campaign.campaignPlatformIqd<=0||
     input.maximumMerchantIqd!==campaign.campaignMerchantIqd))fail('CAMPAIGN_FUNDING_ALLOCATION_MISMATCH',409);
  const bounds=limits.reviewBounds(campaign,{source:'MERCHANT',merchantNumerator:1,denominator:1,merchantShareFinalRounding:{incrementIqd:1}});
  const date=value=>Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
  const from=date(campaign.validFrom??campaign.valid_from??campaign.startDate);
  const to=date(campaign.validTo??campaign.valid_to??campaign.endDate);
  if(!from||!to||to<=from||to<=at||!Number.isSafeInteger(input.maximumMerchantIqd)||
     input.maximumMerchantIqd<1||input.maximumMerchantIqd>bounds.merchantMaximumIqd)fail('INVALID_FUNDING_PROPOSAL');
  guards.push(check(discountTable,{discountId:campaign.discountId},campaign));
  next={...selector,businessId:branch.businessId,ownerId:branch.ownerId,organizationId:branch.organizationId,
   campaignId:campaign.discountId,campaignVersion:campaign.version,campaignLabel:campaign.title??campaign.name??campaign.discountId,
   ...(campaign.campaignGroupId?{campaignGroupId:campaign.campaignGroupId,plannedPlatformIqd:campaign.campaignPlatformIqd}:{}),
   from,to,maximumMerchantIqd:input.maximumMerchantIqd,purpose:input.reason.trim(),status:'SUBMITTED',createdAt:at};
 }else{
  if(!current||!(withdraw?['SUBMITTED','COUNTER_OFFERED'].includes(current.status):current.status==='SUBMITTED'))fail('VERSION_OR_STATE_CONFLICT',409);
  if(current.status==='COUNTER_OFFERED'){
   const consent={pk:'DISCOUNT_FUNDING#'+current.draftId,sk:'CONSENT#'+current.draftVersion};
   guards.push({ConditionCheck:{TableName:staffTable,Key:consent,ConditionExpression:'attribute_not_exists(pk)'}});
  }
  next={...current,status:withdraw?'WITHDRAWN':'DECLINED',responseReason:input.reason.trim()};
 }
 next={...next,version:input.expectedVersion+1,updatedAt:at};
 const result={proposal:normalize(next)};
 const match=current?check(table,selector,current,['version','status','ownerId']).ConditionCheck:null;
 const {Key:_,...condition}=match??{ConditionExpression:'attribute_not_exists(pk)'};
 await write([...guards,{Put:{TableName:table,Item:next,...condition}},
  {Put:{TableName:table,Item:{...eventKey,ownerId:branch.ownerId,businessId:branch.businessId,organizationId:branch.organizationId,
   requestDigest,result,at},ConditionExpression:'attribute_not_exists(pk)'}},
  audit(principalId,input.action,{businessId:branch.businessId,campaignId:input.campaignId},result,input.requestId)]);
 return result;
}

module.exports={actions,enabled,list,read,act,key,included};
