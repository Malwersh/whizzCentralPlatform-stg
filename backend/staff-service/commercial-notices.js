'use strict';
// Durable delivery intent is committed with the sharing draft. No credentials or financial values in push payloads.
const {GetCommand,QueryCommand,ScanCommand,UpdateCommand}=require('@aws-sdk/lib-dynamodb');
const {LambdaClient,InvokeCommand}=require('@aws-sdk/client-lambda');
const {createHash}=require('node:crypto');
const outboxPrefix='COMMERCIAL_SHARING_NOTICE#';
const pendingStatus='COMMERCIAL_PENDING';
const outboxId=(pk,sk)=>outboxPrefix+createHash('sha256').update(JSON.stringify([pk,sk])).digest('hex');
const S='staging-PlatformStaff',TARGET='wizzcentral-notifications-staging-pushSendMerchantOrder';
const stagingOutbox='staging-WalletNotifications';
const stagingPending='STAGING_COMMERCIAL_PENDING';
const stagingType='staging_commercial_notice_due';
const stagingEventId=(pk,sk)=>'STAGING_COMMERCIAL_NOTICE#'+createHash('sha256').update(JSON.stringify([pk,sk])).digest('hex');
function notice(draft,{staging=false}={}){return {pk:staging&&draft.kind==='AGREEMENT'?'AGREEMENT_NOTICE#'+draft.id:draft.pk,sk:'NOTICE#'+draft.version,ownerId:draft.ownerId,businessId:draft.businessIds[0],draftVersion:draft.version,draftHash:draft.hash,eventId:(draft.kind==='AGREEMENT'?'agreement:':draft.kind==='DELIVERY'?'delivery:':'sharing:')+draft.id+':'+draft.version,status:'PENDING',createdAt:draft.createdAt,expiresAt:draft.kind==='AGREEMENT'?new Date(Date.parse(draft.createdAt)+7*86400000).toISOString():draft.values.effectiveTo,attempts:0,nextAttemptAt:0,leaseUntil:0,sentTokenHashes:[]};}
function stagingPointer({pk,sk,nextAttemptAt=0,leaseUntil=0}) {
 return {eventId:stagingEventId(pk,sk),type:stagingType,noticePk:pk,noticeSk:sk,
  deliveryStatus:stagingPending,nextAttemptAt:Math.max(nextAttemptAt,leaseUntil)};
}
function makeDelivery({db,invoke,now}){
 const clock=()=>Math.floor(now()/1000),lambda=invoke?null:new LambdaClient({});
 const send=invoke|| (async payload=>{const r=await lambda.send(new InvokeCommand({FunctionName:TARGET,InvocationType:'RequestResponse',Payload:Buffer.from(JSON.stringify(payload))}),{abortSignal:AbortSignal.timeout(5000)});if(r.FunctionError)throw Error('NOTICE_PROVIDER_UNAVAILABLE');return JSON.parse(Buffer.from(r.Payload).toString());});
 return async row=>{
  if(!row||!['PENDING','RETRY'].includes(row.status))return {finished:true};
  const due=Math.max(row.nextAttemptAt,row.leaseUntil);
  if(due>clock())return {due};
  let claimed;
  try{
   claimed=(await db.send(new UpdateCommand({TableName:S,Key:{pk:row.pk,sk:row.sk},UpdateExpression:'SET leaseUntil=:lease ADD attempts :one',ConditionExpression:'#s=:s AND leaseUntil=:old AND attempts=:a',ExpressionAttributeNames:{'#s':'status'},ExpressionAttributeValues:{':lease':clock()+90,':one':1,':s':row.status,':old':row.leaseUntil,':a':row.attempts},ReturnValues:'ALL_NEW'}))).Attributes;
  }catch(e){if(e.name==='ConditionalCheckFailedException')return {};throw e;}
  let outcome;
  try{outcome=await send({action:'commercial_notice',pk:row.pk,sk:row.sk});}
  catch{outcome={retry:true,failureCodes:['NOTICE_PROVIDER_UNAVAILABLE']};}
  const finished=outcome.cancelled||outcome.complete;
  const status=outcome.cancelled?'CANCELLED':outcome.complete?'SENT':'RETRY';
  const next=finished?0:clock()+(outcome.noDevices?300:Math.min(900,60*claimed.attempts));
  await db.send(new UpdateCommand({TableName:S,Key:{pk:row.pk,sk:row.sk},UpdateExpression:'SET #s=:s, leaseUntil=:zero, nextAttemptAt=:next, sentTokenHashes=:hashes',ConditionExpression:'leaseUntil=:lease AND attempts=:a',ExpressionAttributeNames:{'#s':'status'},ExpressionAttributeValues:{':s':status,':zero':0,':next':next,':hashes':[...new Set([...(claimed.sentTokenHashes||[]),...(outcome.sentTokenHashes||[])])],':lease':claimed.leaseUntil,':a':claimed.attempts}}));
  return {finished,due:next,handled:true,sent:outcome.complete===true,providerCodes:outcome.failureCodes||[]};
 };
}
async function tick({db,invoke,now=Date.now}){
 const deliver=makeDelivery({db,invoke,now});
 const cursorKey={pk:'SYSTEM_COMMERCIAL_NOTICES',sk:'CURSOR'};let cursor=(await db.send(new GetCommand({TableName:S,Key:cursorKey,ConsistentRead:true}))).Item?.cursor,scanned=0,sent=0,handled=0,providerCodes=[];
 outer:for(let page=0;page<10;page++){
  const result=await db.send(new ScanCommand({TableName:S,Limit:100,ConsistentRead:true,...(cursor?{ExclusiveStartKey:cursor}:{}),FilterExpression:'(begins_with(pk,:pk) OR begins_with(pk,:delivery) OR begins_with(pk,:agreement)) AND begins_with(sk,:sk)',ExpressionAttributeValues:{':pk':'DISCOUNT_FUNDING#',':delivery':'DELIVERY_FUNDING#',':agreement':'AGREEMENT_NOTICE#',':sk':'NOTICE#'}}));
  for(const row of result.Items||[]){scanned++;
   const outcome=await deliver(row);if(!outcome.handled)continue;
   providerCodes.push(...outcome.providerCodes);if(outcome.sent)sent++;
   if(++handled>=3)break outer;
  }
  cursor=result.LastEvaluatedKey;if(!cursor)break;
 }
 await db.send(new UpdateCommand({TableName:S,Key:cursorKey,UpdateExpression:'SET #c=:c',ExpressionAttributeNames:{'#c':'cursor'},ExpressionAttributeValues:{':c':cursor||null}}));return {scanned,sent,more:!!cursor,providerCodes:[...new Set(providerCodes)]};
}
async function tickDue({db,invoke,now=Date.now,dryRun=false}){
 const deliver=makeDelivery({db,invoke,now});
 const {Items=[]}=await db.send(new QueryCommand({TableName:stagingOutbox,IndexName:'PendingDelivery',Limit:15,
  KeyConditionExpression:'deliveryStatus=:pending AND nextAttemptAt<=:now',
  ExpressionAttributeValues:{':pending':stagingPending,':now':Math.floor(now()/1000)}}));
 let handled=0,sent=0;
 const providerCodes=new Set();
 for(const pointer of dryRun?[]:Items){
  const {noticePk:pk,noticeSk:sk,eventId,nextAttemptAt}=pointer;
  if(pointer.type!==stagingType||! /^(?:AGREEMENT_NOTICE|DISCOUNT_FUNDING|DELIVERY_FUNDING)#[A-Za-z0-9_:#.-]{1,150}$/.test(pk)||! /^NOTICE#[1-9]\d*$/.test(sk)||eventId!==stagingEventId(pk,sk))throw Error('INVALID_STAGING_COMMERCIAL_NOTICE_POINTER');
  const {Item}=await db.send(new GetCommand({TableName:S,Key:{pk,sk},ConsistentRead:true}));
  const outcome=await deliver(Item);
  if(outcome.finished||outcome.due>nextAttemptAt){
   const values={':pending':stagingPending,':previous':nextAttemptAt};
   const expression=outcome.finished?'SET #ttl=:ttl REMOVE deliveryStatus, nextAttemptAt':'SET nextAttemptAt=:next';
   if(outcome.finished)values[':ttl']=Math.floor(now()/1000)+30*86400;
   else values[':next']=outcome.due;
   try{
    await db.send(new UpdateCommand({TableName:stagingOutbox,Key:{eventId},UpdateExpression:expression,
     ConditionExpression:'deliveryStatus=:pending AND nextAttemptAt=:previous',
     ExpressionAttributeValues:values,...(outcome.finished?{ExpressionAttributeNames:{'#ttl':'ttl'}}:{})}));
   }catch(e){if(e.name!=='ConditionalCheckFailedException')throw e;}
  }
  if(outcome.sent)sent++;
  for(const code of outcome.providerCodes||[])providerCodes.add(code);
  if(outcome.handled&&++handled>=3)break;
 }
 return {due:Items.length,handled,sent,providerCodes:[...providerCodes]};
}
function outboxNotice(draft,table){
 const {pk,sk,createdAt,expiresAt}=notice(draft);
 return {Put:{TableName:table,Item:{eventId:outboxId(pk,sk),type:'commercial_sharing_requested',
  recipientApp:'merchant',noticePk:pk,noticeSk:sk,createdAt,expiresAt,
  deliveryStatus:pendingStatus,nextAttemptAt:Math.floor(Date.parse(createdAt)/1000),attempts:0},
  ConditionExpression:'attribute_not_exists(eventId)'}};
}
module.exports={notice,tick,tickDue,stagingPointer,stagingOutbox,outboxNotice,outboxId,outboxPrefix,pendingStatus};
