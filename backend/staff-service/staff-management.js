'use strict';
const {randomUUID}=require('node:crypto');
const {GetCommand,ScanCommand,DeleteCommand,TransactWriteCommand}=require('@aws-sdk/lib-dynamodb');
const {AdminUserGlobalSignOutCommand}=require('@aws-sdk/client-cognito-identity-provider');
const invitations=require('./invitations');
const {ROLES,LABELS,allowed,validateAssignment}=require('./catalog');
const {direct}=require('./write-workflow');

const readPaths=new Set(['/staff/regions','/staff/catalog','/staff/employees','/staff/changes','/staff/audit']);
const writePaths=new Set(['/staff/invitations','/staff/invitations/send','/staff/changes','/staff/changes/approve','/staff/changes/reject']);

function matches(method,path){
 return method==='GET'?readPaths.has(path):method==='POST'&&writePaths.has(path);
}

async function route(c,event,actor,claims,enrolled,input){
 const method=event.httpMethod,path=event.path;
 const {db,cognito,table,regionsTable,pool,financeAuditTable,employee,key,guard,audit,validateRegions,recent,requirePermission,response,fail,validId}=c;
  if(method==='GET'&&path==='/staff/regions'){requirePermission('staff.read');let items=[],cursor,pages=0;do{const result=await db.send(new ScanCommand({TableName:regionsTable,ExclusiveStartKey:cursor,Limit:100,ProjectionExpression:'regionId, #n, name_ar, parent_id, #l',ExpressionAttributeNames:{'#n':'name','#l':'level'}}));items.push(...(result.Items||[]));cursor=result.LastEvaluatedKey;if(++pages>100)throw fail('REGIONS_INCOMPLETE',503);}while(cursor);return response(200,{items});}
  if(method==='GET'&&path==='/staff/catalog'){requirePermission('staff.read');return response(200,{roles:Object.keys(ROLES).filter(r=>r!=='bootstrap_admin').map(id=>({id,label:LABELS[id],permissions:ROLES[id]}))});}
  if(method==='GET'&&path==='/staff/audit'){const q=event.queryStringParameters||{};if(q.source==='WALLET_AUDIT')return response(200,await require('./financial-audit-read').read({db,sdk:require('@aws-sdk/lib-dynamodb'),allowed,walletAuditTable:financeAuditTable},actor,q));if(q.source&&q.source!=='STAFF_AUDIT_ONLY')throw fail('INVALID_AUDIT_SOURCE',400);return response(200,await require('./audit-trail').read({db,table,sdk:require('@aws-sdk/lib-dynamodb'),allowed},actor,q));}
  if(method==='GET'&&(path==='/staff/employees'||path==='/staff/changes')){
   requirePermission(path==='/staff/audit'?'audit.read':'staff.read');const prefix=path==='/staff/employees'?'EMPLOYEE#':path==='/staff/changes'?'CHANGE#':'AUDIT';
   let cursor;if(event.queryStringParameters?.cursor){try{if(event.queryStringParameters.cursor.length>2048)throw Error();cursor=JSON.parse(Buffer.from(event.queryStringParameters.cursor,'base64url').toString());if(typeof cursor.pk!=='string'||typeof cursor.sk!=='string'||Object.keys(cursor).length!==2)throw Error();}catch(_){throw fail('INVALID_CURSOR',400);}}
   const result=await db.send(new ScanCommand({TableName:table,Limit:100,ExclusiveStartKey:cursor,FilterExpression:'begins_with(pk, :prefix)',ExpressionAttributeValues:{':prefix':prefix}}));
   return response(200,{items:result.Items||[],nextCursor:result.LastEvaluatedKey?Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString('base64url'):null});
  }
  const invitationContext={db,cognito,table,pool:pool,guard,audit,validateRegions};
  if(method==='POST'&&path==='/staff/invitations'){
   requirePermission('staff.invite');requirePermission('staff.change.request');recent(claims);if(!enrolled)throw fail('ENROLLMENT_REQUIRED');
   return response(201,await invitations.create(invitationContext,actor,input));
  }
  if(method==='POST'&&path==='/staff/invitations/send'){
   requirePermission('staff.invite');recent(claims);if(!enrolled)throw fail('ENROLLMENT_REQUIRED');
   if(!validId(input.employeeId))throw fail('INVALID_EMPLOYEE_ID',400);
   const target=await employee(input.employeeId);if(!target)throw fail('EMPLOYEE_NOT_FOUND',404);
   return response(200,await invitations.send(invitationContext,actor,target));
  }
  if(method==='POST'&&path==='/staff/changes'){
   requirePermission('staff.change.request');recent(claims);
   if(!validId(input.employeeId))throw fail('INVALID_EMPLOYEE_ID',400);
   if(input.employeeId===actor.employeeId)throw fail('SELF_CHANGE_FORBIDDEN');
   const target=await employee(input.employeeId);if(!target)throw fail('EMPLOYEE_NOT_FOUND',404);if(target.roles.includes('bootstrap_admin'))throw fail('BOOTSTRAP_ACCOUNT_PROTECTED');if(['DELETING','DELETED'].includes(target.status))throw fail('EMPLOYEE_INACTIVE');
   if(!Number.isInteger(input.version)||input.version!==target.version)throw fail('VERSION_CONFLICT',409);
   let assignment;try{assignment=validateAssignment(input);}catch(e){throw fail(e.message,400);}
   await validateRegions(assignment);
   if(typeof input.reason!=='string'||input.reason.trim().length<5||input.reason.length>300)throw fail('REASON_REQUIRED',400);
   const id=randomUUID(),now=new Date().toISOString(),change={pk:'CHANGE#'+id,sk:'META',changeId:id,employeeId:target.employeeId,baseVersion:target.version,requestedBy:actor.employeeId,requestedByVersion:actor.version,status:'PENDING',assignment,reason:input.reason.trim(),createdAt:now,expiresAt:Math.floor(Date.now()/1000)+3600};
   if(direct()){
    const next={...target,...assignment,...(!target.activatedAt&&target.mfaRequired&&assignment.status==='ACTIVE'?{status:'INVITED',activationApproved:true,mfaRequired:true}:{}),version:target.version+1,minimumAuthTime:Math.floor(Date.now()/1000)+1,updatedAt:now,updatedBy:actor.employeeId};
    const revocation={pk:'REVOCATIONS',sk:id,employeeId:target.employeeId,username:target.username,createdAt:now};
    await db.send(new TransactWriteCommand({TransactItems:[guard(actor),{Put:{TableName:table,Item:next,ConditionExpression:'#v=:v',ExpressionAttributeNames:{'#v':'version'},ExpressionAttributeValues:{':v':target.version}}},{Put:{TableName:table,Item:revocation,ConditionExpression:'attribute_not_exists(sk)'}},audit(actor.employeeId,'STAFF_ASSIGNMENT_SAVED',target,next,id)]}));
    let sessionsRevoked=true;try{await cognito.send(new AdminUserGlobalSignOutCommand({UserPoolId:pool,Username:target.username}));await db.send(new DeleteCommand({TableName:table,Key:{pk:revocation.pk,sk:revocation.sk}}));}catch(_){sessionsRevoked=false;}
    return response(200,{employee:next,sessionsRevoked,status:'SAVED'});
   }
   await db.send(new TransactWriteCommand({TransactItems:[guard(actor),{ConditionCheck:{TableName:table,Key:key(target.employeeId),ConditionExpression:'#v = :v',ExpressionAttributeNames:{'#v':'version'},ExpressionAttributeValues:{':v':target.version}}},{Put:{TableName:table,Item:change,ConditionExpression:'attribute_not_exists(pk)'}},audit(actor.employeeId,'STAFF_CHANGE_REQUESTED',target,change,id)]}));return response(201,change);
  }
  if(method==='POST'&&path==='/staff/changes/approve'){
   requirePermission('staff.change.approve');recent(claims);if(!validId(input.changeId))throw fail('INVALID_CHANGE_ID',400);const {Item:change}=await db.send(new GetCommand({TableName:table,Key:{pk:'CHANGE#'+input.changeId,sk:'META'},ConsistentRead:true}));
   if(!change||change.status!=='PENDING'||change.expiresAt<=Math.floor(Date.now()/1000))throw fail('CHANGE_NOT_PENDING',409);
   if(!direct()&&(change.requestedBy===actor.employeeId||change.employeeId===actor.employeeId))throw fail('SELF_APPROVAL_FORBIDDEN');
   const requester=await employee(change.requestedBy);if(!allowed(requester,'staff.change.request')||requester.version!==change.requestedByVersion)throw fail('REQUESTER_PERMISSION_REVOKED');
   const target=await employee(change.employeeId);if(!target||target.roles.includes('bootstrap_admin')||['DELETING','DELETED'].includes(target.status))throw fail('PROTECTED_ACCOUNT');
   const assignment=validateAssignment(change.assignment);await validateRegions(assignment);const revocation={pk:'REVOCATIONS',sk:change.changeId,employeeId:target.employeeId,username:target.username,createdAt:new Date().toISOString()};const next={...target,...assignment,...(!target.activatedAt&&target.mfaRequired&&assignment.status==='ACTIVE'?{status:'INVITED',activationApproved:true,mfaRequired:true}:{}),version:target.version+1,updatedAt:new Date().toISOString(),updatedBy:actor.employeeId};
   await db.send(new TransactWriteCommand({TransactItems:[guard(actor),...(requester.employeeId===actor.employeeId?[]:[guard(requester)]),{Put:{TableName:table,Item:next,ConditionExpression:'#v = :v',ExpressionAttributeNames:{'#v':'version'},ExpressionAttributeValues:{':v':change.baseVersion}}},{Update:{TableName:table,Key:{pk:change.pk,sk:change.sk},UpdateExpression:'SET #s = :approved, approvedBy = :actor',ConditionExpression:'#s = :pending AND expiresAt > :now',ExpressionAttributeNames:{'#s':'status'},ExpressionAttributeValues:{':approved':'APPROVED',':pending':'PENDING',':actor':actor.employeeId,':now':Math.floor(Date.now()/1000)}}},{Put:{TableName:table,Item:revocation,ConditionExpression:'attribute_not_exists(sk)'}},audit(actor.employeeId,'STAFF_CHANGE_APPROVED',target,next,change.changeId)]}));
   let sessionsRevoked=true;try{await cognito.send(new AdminUserGlobalSignOutCommand({UserPoolId:pool,Username:target.username}));await db.send(new DeleteCommand({TableName:table,Key:{pk:revocation.pk,sk:revocation.sk}}));}catch(_){sessionsRevoked=false;}
   return response(200,{employee:next,sessionsRevoked});
  }
  if(method==='POST'&&path==='/staff/changes/reject'){
   requirePermission('staff.change.approve');recent(claims);
   if(!validId(input.changeId)||typeof input.reason!=='string'||input.reason.trim().length<5||input.reason.length>300)throw fail('INVALID_REJECTION',400);
   const {Item:change}=await db.send(new GetCommand({TableName:table,Key:{pk:'CHANGE#'+input.changeId,sk:'META'},ConsistentRead:true}));
   if(!change||change.status!=='PENDING')throw fail('CHANGE_NOT_PENDING',409);
   if(!direct()&&(change.requestedBy===actor.employeeId||change.employeeId===actor.employeeId))throw fail('SELF_APPROVAL_FORBIDDEN');
   await db.send(new TransactWriteCommand({TransactItems:[guard(actor),{Update:{TableName:table,Key:{pk:change.pk,sk:change.sk},UpdateExpression:'SET #s = :rejected, reviewedBy = :actor, rejectionReason = :reason',ConditionExpression:'#s = :pending',ExpressionAttributeNames:{'#s':'status'},ExpressionAttributeValues:{':rejected':'REJECTED',':pending':'PENDING',':actor':actor.employeeId,':reason':input.reason.trim()}}},audit(actor.employeeId,'STAFF_CHANGE_REJECTED',change,{reason:input.reason.trim()},change.changeId)]}));
   return response(200,{changeId:change.changeId,status:'REJECTED'});
  }
}

module.exports={matches,route};
