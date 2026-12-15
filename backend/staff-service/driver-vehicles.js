'use strict';
const {GetCommand,TransactWriteCommand}=require('@aws-sdk/lib-dynamodb');
const {allowed}=require('./catalog');
const vehicles=require('../shared/driver-vehicles-308');
async function route(ctx,actor,method,path,input){
 const match=path.match(/^\/staff\/drivers\/([A-Za-z0-9_-]{1,100})\/vehicles$/);
 if(!match||!['GET','POST'].includes(method))throw Object.assign(Error('NOT_FOUND'),{status:404});
 if(!allowed(actor,method==='POST'?'drivers.review':'drivers.documents.read'))throw Object.assign(Error('PERMISSION_REQUIRED'),{status:403});
 if(method==='POST'&&input?.action==='REVIEW_ACCOUNT'&&input.decision==='SUSPENDED'&&!allowed(actor,'drivers.suspend'))throw Object.assign(Error('PERMISSION_REQUIRED'),{status:403});
 const driverId=match[1];
 const bucket=process.env.DRIVER_DOCUMENTS_BUCKET||process.env.DRIVER_DOCS_BUCKET;
 const fail=(code,status)=>{throw Object.assign(Error(code),{status});};
 const profile=method==='GET'||input?.action==='REVIEW_NAME_CHANGE'
  ? (await ctx.db.send(new GetCommand({TableName:ctx.driversTable,Key:{driverId},ConsistentRead:true}))).Item
  : null;
 if(profile&&(profile.isDeleted||profile.deletedAt||profile.deletionRequestId))fail('DRIVER_UNAVAILABLE',404);
 const request=profile?.nameChangeRequest;
 if(input?.action==='REVIEW_NAME_CHANGE'){
  if(!profile||!allowed(actor,'drivers.review',profile.work_region_id)||
     !allowed(actor,'drivers.documents.read',profile.work_region_id))fail('PERMISSION_REQUIRED',403);
  if(profile.isDeleted||profile.deletedAt||profile.deletionRequestId||!request||request.id!==input.requestId||
     request.status!=='PENDING_REVIEW'||request.evidenceUrl!==input.expectedDocumentUrl)fail('STATE_CHANGED',409);
  const reason=typeof input.reason==='string'?input.reason.trim():'';
  if(!['APPROVED','REJECTED'].includes(input.decision)||!reason||reason.length>1000||
     typeof request.proposedName!=='string'||!request.proposedName.trim()||request.proposedName.length>100||
     !bucket||!request.evidenceUrl?.startsWith('s3://'+bucket+'/drivers/'+driverId+'/name_change_evidence/'))fail('INVALID_NAME_DECISION',400);
  const reviewedAt=new Date().toISOString(),approved=input.decision==='APPROVED';
  const next={...request,status:input.decision,reason,reviewedAt,reviewedBy:actor.employeeId};
  const guard=vehicles.fence(ctx.driversTable,{driverId},profile,[...vehicles.criticalFields,'name','fullName','nameChangeRequest']).ConditionCheck;
  await ctx.db.send(new TransactWriteCommand({TransactItems:[
   ctx.guard(actor),{ConditionCheck:{TableName:'staging-AccountDeletion',Key:{pk:'ACCOUNT_LIFECYCLE#DRIVER#'+driverId,sk:'META'},ConditionExpression:'attribute_not_exists(pk)'}},
   {Update:{...guard,UpdateExpression:'SET #request=:request,#time=:time'+(approved?',#name=:name,#fullName=:name':''),
    ExpressionAttributeNames:{...guard.ExpressionAttributeNames,'#request':'nameChangeRequest','#time':'updatedAt',
     ...(approved?{'#name':'name','#fullName':'fullName'}:{})},
    ExpressionAttributeValues:{...guard.ExpressionAttributeValues,':request':next,':time':reviewedAt,
     ...(approved?{':name':request.proposedName}:{})}}},
   ...require('../src/utils/driver-inbox').nameReview('staging-WalletNotifications', 'staging-AccountDeletion',
    profile, request.id, approved, reviewedAt),
   ctx.audit(actor.employeeId,'DRIVER_NAME_CHANGE_REVIEWED',{driverId,requestId:request.id,status:request.status},
    {driverId,requestId:request.id,status:input.decision},ctx.id()),
  ]}));
  return {status:input.decision};
 }
 const result=await vehicles.operation({...ctx,GetCommand,TransactWriteCommand,liveTable:'WizzDriverLiveState_staging',bucket:process.env.DRIVER_DOCUMENTS_BUCKET||process.env.DRIVER_DOCS_BUCKET,
  authorize(p){if(!allowed(actor,method==='POST'?'drivers.review':'drivers.documents.read',p.work_region_id))throw Object.assign(Error('REGION_FORBIDDEN'),{status:403});},
  ...(method==='POST'?{lifecycleGuard:{ConditionCheck:{TableName:'staging-AccountDeletion',Key:{pk:'ACCOUNT_LIFECYCLE#DRIVER#'+match[1],sk:'META'},ConditionExpression:'attribute_not_exists(pk)'}},staffGuard:ctx.guard(actor),audit:(action,before,after)=>ctx.audit(actor.employeeId,action,before,after,ctx.id())}:{})
 },{driverId:match[1],actorId:actor.employeeId,staff:true,body:method==='POST'?input:null});
 if(method==='GET'&&request&&allowed(actor,'drivers.documents.read',profile.work_region_id)&&bucket&&request.evidenceUrl?.startsWith('s3://'+bucket+'/drivers/'+driverId+'/name_change_evidence/')){
  result.nameChangeRequest={id:request.id,status:request.status,proposedName:request.proposedName,
   reason:request.reason,evidenceUrl:request.evidenceUrl};
 }
 return result;
}
module.exports={route};
