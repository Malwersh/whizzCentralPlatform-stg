'use strict';
const {GetCommand,QueryCommand,TransactWriteCommand}=require('@aws-sdk/lib-dynamodb');
const {randomUUID,randomInt,createHmac}=require('node:crypto');
const sec=require('../../merchant-platform/branch-device-security');
const policyAccess=require('./staff_policy_access');
const T='staging-MerchantPlatform',B='WhizzMerchants_Businesses',D='staging-AccountDeletion';
const now=()=>Math.floor(Date.now()/1000);
const STAFF_SESSION_IDLE_SECONDS=2*3600;
const operatorReference=(token,sub)=>createHmac('sha256',token).update('staff-roster:'+sub).digest('base64url');
const OWNER_STORE_PERMISSIONS=['orders.read','orders.accept','orders.reject','orders.prepare','orders.ready','orders.handover','orders.cancel_after_acceptance','orders.return_readiness','orders.return_receipt','branch.read','branch.status.write','menu.read','menu.availability.write'];
const validOwnerPin=(p,b)=>p?.actorType==='OWNER'&&p.subjectId===b.ownerId&&p.ownerId===b.ownerId&&p.businessId===b.businessId&&p.status==='ACTIVE'&&p.attempts<5;
function canPrintOrders({permissions,authorization,m}){
 const explicit=permissions??authorization?.permissions;
 if(explicit)return explicit.includes('orders.read')&&explicit.includes('orders.accept');
 const legacy=require('../../merchant-platform/domain').permissions(m);
 return legacy.includes('orders.read')&&legacy.includes('orders.manage');
}
const get=async(db,t,k)=>(await db.send(new GetCommand({TableName:t,Key:k,ConsistentRead:true}))).Item;
async function rows(db,pk,prefix){let cursor;const all=[];do{const r=await db.send(new QueryCommand({TableName:T,KeyConditionExpression:'pk=:pk AND begins_with(sk,:sk)',ExpressionAttributeValues:{':pk':pk,':sk':prefix},ConsistentRead:true,ExclusiveStartKey:cursor}));all.push(...r.Items||[]);cursor=r.LastEvaluatedKey;}while(cursor);return all;}
const fence=pk=>({ConditionCheck:{TableName:D,Key:{pk,sk:'META'},ConditionExpression:'attribute_not_exists(pk)'}});
const put=(r,old)=>({Put:{TableName:T,Item:r,ConditionExpression:old?'#v=:v':'attribute_not_exists(pk)',...(old?{ExpressionAttributeNames:{'#v':'version'},ExpressionAttributeValues:{':v':old.version}}:{})}});
const check=(r,extra='',values={})=>({ConditionCheck:{TableName:T,Key:{pk:r.pk,sk:r.sk},ConditionExpression:'#v=:v'+extra,ExpressionAttributeNames:{'#v':'version'},ExpressionAttributeValues:{':v':r.version,...values}}});
async function tx(db,items){try{await db.send(new TransactWriteCommand({TransactItems:items}));}catch(e){if(e.name==='TransactionCanceledException')sec.fail('VERSION_OR_STATE_CONFLICT',409);throw e;}}
async function branch(db,id){if(typeof id!=='string'||!/^[\w-]{1,150}$/.test(id))sec.fail('INVALID_BUSINESS_ID',400);const b=await get(db,B,{businessId:id});if(!b||b.ownerId!==b.cognitoUserId||!b.ownerId||b.deletionRequestId||String(b.status).toLowerCase()!=='approved')sec.fail('BUSINESS_UNAVAILABLE');for(const pk of ['BUSINESS_LIFECYCLE#MERCHANT#'+id,'ACCOUNT_LIFECYCLE#MERCHANT#'+b.ownerId])if(await get(db,D,{pk,sk:'META'}))sec.fail('BUSINESS_UNAVAILABLE');return b;}
const guards=b=>[fence('BUSINESS_LIFECYCLE#MERCHANT#'+b.businessId),fence('ACCOUNT_LIFECYCLE#MERCHANT#'+b.ownerId),{ConditionCheck:{TableName:B,Key:{businessId:b.businessId},ConditionExpression:'ownerId=:o AND cognitoUserId=:o AND attribute_not_exists(deletionRequestId) AND #s=:s',ExpressionAttributeNames:{'#s':'status'},ExpressionAttributeValues:{':o':b.ownerId,':s':b.status}}}];
const publicDevice=d=>({deviceId:d.deviceId,name:d.name,status:d.status,version:d.version,expiresAt:d.expiresAt,createdAt:d.createdAt,kind:d.kind||'SHARED',revokedAt:d.revokedAt});
const audit=(b,actor,action,id=randomUUID())=>({pk:'BRANCH#'+b.businessId,sk:'DEVICE_AUDIT#'+id,businessId:b.businessId,ownerId:b.ownerId,actorId:actor,action,createdAt:new Date().toISOString()});
function transferGuard(b,common){
 const at=Date.now();
 if(b.orderIntakeTransferExpiresAt!==undefined&&
    !(Number.isSafeInteger(b.orderIntakeTransferExpiresAt)&&b.orderIntakeTransferExpiresAt<=at))sec.fail('OWNERSHIP_TRANSFER_PENDING',409);
 const condition=common[2].ConditionCheck;
 condition.ConditionExpression+=' AND (attribute_not_exists(orderIntakeTransferExpiresAt) OR orderIntakeTransferExpiresAt<=:accessChangeAt)';
 condition.ExpressionAttributeValues[':accessChangeAt']=at;
}
async function issueDevice(db,b,sub,name,common,{personal=false,issuer,pairingVersion,deviceId=randomUUID(),token=sec.secret()}={}){
 const d={pk:'BRANCH#'+b.businessId,sk:'DEVICE#'+deviceId,businessId:b.businessId,ownerId:b.ownerId,deviceId,name,status:'ACTIVE',version:1,tokenHash:sec.hash(token),expiresAt:now()+30*86400,createdAt:new Date().toISOString(),...(personal?{kind:'PERSONAL'}:{}),...(pairingVersion?{pairingVersion}:{})};
 const record=audit(b,issuer?null:sub,personal?'PAIR_PERSONAL_DEVICE':'PAIR_DEVICE');
 if(issuer)Object.assign(record,{issuedBy:issuer,deviceId});
 await tx(db,[...common,put(d),put(record)]);
 return {device:publicDevice(d),businessId:b.businessId,businessName:b.businessName||b.name,deviceToken:b.businessId+':'+deviceId+':'+token,...(personal?{personalOwnerSubject:sub}:{})};
}
function loadPairingSecret(){
 const configured=process.env.MERCHANT_DEVICE_ACTIVATION_KEY;
 if(configured?.length>=32)return configured;
 if(!process.env.AWS_LAMBDA_FUNCTION_NAME)return undefined;
 return require('./merchant-pairing-secret').readPairingSecret(process.env);
}
function pairingKey(secret,scope,value){
 return secret?.length>=32
  ? {pk:scope+'#'+createHmac('sha256',secret).update(scope+':'+value).digest('hex'),sk:'META'}
  : null;
}
async function activateSharedDevice(db,event,input){
 if(process.env.MERCHANT_LEGACY_DEVICE_PAIRING==='disabled'||event.httpMethod!=='POST'||event.requestContext?.stage!=='staging')sec.fail('DEVICE_ACTIVATION_UNAVAILABLE',503);
 const ip=event.requestContext?.identity?.sourceIp;
 if(typeof ip!=='string'||!ip||ip.length>64)sec.fail('DEVICE_ACTIVATION_UNAVAILABLE',503);
 if(Object.keys(input).length!==1||typeof input.pairingCode!=='string'||!/^\d{8}$/.test(input.pairingCode))sec.fail('INVALID_PAIRING_CODE',400);
 const secret=await loadPairingSecret();
 if(!secret)sec.fail('DEVICE_ACTIVATION_UNAVAILABLE',503);
 const rateKey=pairingKey(secret,'DEVICE_PAIR_RATE',ip),old=await get(db,T,rateKey),at=now();
 const attempts=(old?.attempts||[]).filter(time=>time>at-300);
 if(attempts.length>=5)sec.fail('PAIRING_RATE_LIMIT',429);
 try{
  await tx(db,[put({...rateKey,attempts:[...attempts,at],expiresAt:at+300,version:(old?.version??0)+1},old)]);
 }catch(error){if(error.message==='VERSION_OR_STATE_CONFLICT')sec.fail('PAIRING_RATE_LIMIT',429);throw error;}
 const index=await get(db,T,pairingKey(secret,'DEVICE_PAIR_CODE',input.pairingCode));
 if(!index||index.expiresAt<=now())sec.fail('INVALID_PAIRING_CODE',400);
 const key={pk:'BRANCH#'+index.businessId,sk:'PAIRING'};
 const request=await get(db,T,key);
 if(!request||request.status!=='PENDING'||request.expiresAt<=now()||request.attempts>=5||
    request.activationId!==index.activationId||request.ownerId!==index.ownerId||
    request.codeHash!==sec.hash(input.pairingCode))sec.fail('INVALID_PAIRING_CODE',400);
 const b=await branch(db,index.businessId);
 if(b.ownerId!==request.ownerId)sec.fail('INVALID_PAIRING_CODE',400);
 const common=guards(b);
 transferGuard(b,common);
 return issueDevice(db,b,null,request.name,[...common,consumeChallenge(request)],{issuer:request.ownerId});
}
// Invoked only after the phone challenge has succeeded in device_pairing_verification.
async function bindPersonal({db,sub},businessId,challenge){
 const b=await branch(db,businessId);
 if(sub!==b.ownerId)sec.fail('OWNER_REQUIRED');
 if(challenge?.pk!=='PERSON#'+sub||challenge.businessId!==businessId||
    challenge.purpose!=='PERSONAL_DEVICE'||challenge.status!=='PENDING'||challenge.expiresAt<=now())sec.fail('PAIRING_EXPIRED',409);
 const common=guards(b);
 transferGuard(b,common);
 if(!challenge.installationHash)return issueDevice(db,b,sub,challenge.name,[...common,consumeChallenge(challenge)],{personal:true});
 const bindingKey={pk:'PERSON#'+sub,sk:'PERSONAL_DEVICE_INSTALL#'+challenge.installationHash};
 const binding=await get(db,T,bindingKey);
 if(binding){
  const old=await get(db,T,{pk:'BRANCH#'+binding.businessId,sk:'DEVICE#'+binding.deviceId});
  if(old?.status==='ACTIVE'&&old.expiresAt>now())sec.fail('PERSONAL_DEVICE_ALREADY_BOUND',409);
  if(old)common.push(check(old,' AND expiresAt=:previous',{':previous':old.expiresAt}));
 }
 const deviceId=randomUUID();
 const next={...bindingKey,businessId:b.businessId,deviceId,version:(binding?.version??0)+1};
 return issueDevice(db,b,sub,challenge.name,[...common,consumeChallenge(challenge),put(next,binding)],{personal:true,deviceId,pairingVersion:2});
}
function consumeChallenge(challenge){
 const consume=put({...challenge,status:'USED',version:challenge.version+1},challenge);
 consume.Put.ConditionExpression+=' AND expiresAt>:now';
 consume.Put.ExpressionAttributeValues[':now']=now();
 return consume;
}
async function personalPinTarget({db,sub},businessId,deviceToken){
 const {b,d}=await reception(db,deviceToken);
 if(b.businessId!==businessId||d.kind!=='PERSONAL')sec.fail('DEVICE_SCOPE_REQUIRED');
 if(sub!==b.ownerId)sec.fail('OWNER_REQUIRED');
 const pin=await get(db,T,{pk:d.pk,sk:'PIN#'+sub});
 return {b,d,pinVersion:pin?.version??0};
}
async function staffPinReady(db,d,member){
 if(member?.status!=='ACTIVE')return false;
 const pin=await get(db,T,{pk:d.pk,sk:'PIN#'+member.subjectId});
 return pin?.actorType!=='OWNER'&&pin?.status==='ACTIVE'&&pin.membershipVersion===member.version&&pin.attempts<5;
}
async function saveDevicePin(db,{b,d,sub,pin,membership,common,expectedPinVersion,initialOnly=false}){
 const key={pk:d.pk,sk:'PIN#'+sub};
 const old=await get(db,T,key);
 if(initialOnly&&old?.status==='ACTIVE'&&old.membershipVersion===membership.version)sec.fail('PIN_RESET_REQUIRED',409);
 if(expectedPinVersion!==undefined&&(old?.version??0)!==expectedPinVersion)sec.fail('VERSION_OR_STATE_CONFLICT',409);
 const profile=await get(db,T,{pk:'PERSON#'+sub,sk:'PROFILE'});
 if(!profile)sec.fail('PERSON_PROFILE_REQUIRED',409);
 const record={...key,businessId:b.businessId,ownerId:b.ownerId,subjectId:sub,...sec.pinRecord(pin),
  ...(membership?{membershipVersion:membership.version}:{actorType:'OWNER'}),
  attempts:0,status:'ACTIVE',version:(old?.version||0)+1,updatedAt:new Date().toISOString()};
 const guard=check(d,' AND #status=:active AND expiresAt>:now',{':active':'ACTIVE',':now':now()});
 guard.ConditionCheck.ExpressionAttributeNames['#status']='status';
 await tx(db,[...common,...(membership?[check(membership)]:[]),guard,put(record,old),put(audit(b,sub,'SET_PIN'))]);
 return {success:true};
}
async function setPersonalPin(ctx,businessId,deviceToken,pin,challenge){
 const {b,d}=await personalPinTarget(ctx,businessId,deviceToken);
 if(challenge?.pk!=='PERSON#'+ctx.sub||challenge.businessId!==businessId||
    challenge.purpose!=='PERSONAL_PIN'||challenge.status!=='PENDING'||challenge.expiresAt<=now()||
    challenge.deviceId!==d.deviceId||challenge.deviceVersion!==d.version||
    !Number.isSafeInteger(challenge.pinVersion))sec.fail('PAIRING_EXPIRED',409);
 const common=guards(b);
 transferGuard(b,common);
 return saveDevicePin(ctx.db,{b,d,sub:ctx.sub,pin,common:[...common,consumeChallenge(challenge)],expectedPinVersion:challenge.pinVersion});
}
function printJobs(){
 if(process.env.MERCHANT_CENTRAL_PRINT_MODE!=='PREVIEW')sec.fail('CENTRAL_PRINT_NOT_ENABLED',503);
 return require('./branch_print_jobs').create({get,rows,check,put,tx,fail:sec.fail,table:T,ordersTable:process.env.ORDERS_TABLE||'WizzOrders',now});
}
async function requirePrintSettings(db,b,sub,common){
 if(sub!==b.ownerId){
  const member=await get(db,T,{pk:'BRANCH#'+b.businessId,sk:'MEMBER#'+sub});
  if(member?.status!=='ACTIVE'||member.ownerId!==b.ownerId||member.permissionSchema!==2)sec.fail('PERMISSION_REQUIRED');
  const access=await policyAccess.employee(db,member,b.businessId);
  if(!access?.permissions.includes('print.settings.write'))sec.fail('PERMISSION_REQUIRED');
  common.push(check(member),access.fence);
 }
}
async function printPolicy(db,b,sub,common,input){
 printJobs();
 const read=input.action==='read_print_policy';
 const allowed=read?['action','businessId']:['action','businessId','baseVersion','deviceId','automatic','receipts','targets'];
 if(Object.keys(input).some(key=>!allowed.includes(key)))sec.fail('INVALID_PRINT_POLICY',400);
 const pk='BRANCH#'+b.businessId;
 await requirePrintSettings(db,b,sub,common);
 const key={pk,sk:'PRINT_POLICY'},stored=await get(db,T,key);
 const current=stored?.ownerId===b.ownerId?stored:null;
 const project=row=>({version:row?.version??0,deviceId:row?.deviceId??null,automatic:row?.automatic??false,receipts:row?.receipts??{kitchen:1,customer:0},targets:row?.targets??{},mode:row?.printCutover?.mode??'LEGACY'});
 if(read){
  const active=(await rows(db,pk,'DEVICE#')).filter(d=>d.ownerId===b.ownerId&&d.businessId===b.businessId&&d.status==='ACTIVE'&&d.expiresAt>now());
  const devices=await Promise.all(active.map(async d=>{
   const catalog=await get(db,T,{pk,sk:'PRINT_CATALOG#'+d.deviceId});
   const validCatalog=catalog?.deviceVersion===d.version&&catalog.ownerId===b.ownerId;
   const printWorkerSeenAt=validCatalog&&Number.isSafeInteger(catalog.reportedAt)?catalog.reportedAt:null;
   return {...publicDevice(d),printers:validCatalog?catalog.printers:[],printWorkerSeenAt,
    printWorkerRecent:printWorkerSeenAt!==null&&printWorkerSeenAt<=now()&&now()-printWorkerSeenAt<=120};
  }));
  await tx(db,common);
  return {policy:project(current),devices};
 }
 if(input.baseVersion!==(current?.version??0))sec.fail('VERSION_OR_STATE_CONFLICT',409);
 const {deviceId,automatic,receipts}=input;
 if(sub!==b.ownerId&&deviceId!==(current?.deviceId??null))sec.fail('OWNER_REQUIRED');
 if(typeof automatic!=='boolean'||!receipts||typeof receipts!=='object'||
    Object.keys(receipts).length!==2||!['kitchen','customer'].every(type=>Number.isInteger(receipts[type])&&receipts[type]>=0&&receipts[type]<=5)||
    (deviceId!==null&&(typeof deviceId!=='string'||!/^[a-f0-9-]{36}$/.test(deviceId)))||
    (automatic&&(!deviceId||receipts.kitchen+receipts.customer===0)))sec.fail('INVALID_PRINT_POLICY',400);
 const targets=input.targets===undefined
  ? (deviceId===current?.deviceId?current?.targets??{}:{})
  : input.targets;
 if(!targets||typeof targets!=='object'||Array.isArray(targets)||
    Object.entries(targets).some(([type,id])=>!['kitchen','customer'].includes(type)||typeof id!=='string'||!/^[\w.-]{1,80}$/.test(id))||
    (!deviceId&&Object.keys(targets).length))sec.fail('INVALID_PRINT_POLICY',400);
 if(deviceId){
  const device=await get(db,T,{pk,sk:'DEVICE#'+deviceId});
  if(!device||device.businessId!==b.businessId||device.ownerId!==b.ownerId||device.status!=='ACTIVE'||device.expiresAt<=now())sec.fail('DEVICE_UNAVAILABLE',409);
  const guard=check(device,' AND expiresAt>:now AND #status=:active',{':now':now(),':active':'ACTIVE'});
  guard.ConditionCheck.ExpressionAttributeNames['#status']='status';
  common.push(guard);
  if(Object.keys(targets).length){
   const catalog=await get(db,T,{pk,sk:'PRINT_CATALOG#'+deviceId});
   if(!catalog||catalog.ownerId!==b.ownerId||catalog.deviceVersion!==device.version||
      Object.entries(targets).some(([type,id])=>!catalog.printers.some(p=>p.id===id&&(p.type===type||p.type==='both'))))sec.fail('PRINT_TARGET_NOT_CONFIGURED',409);
   common.push(check(catalog));
  }
 }
 const row={...key,businessId:b.businessId,ownerId:b.ownerId,version:(stored?.version??0)+1,deviceId,automatic,receipts,targets,updatedAt:new Date().toISOString()};
 if(current?.printCutover)row.printCutover=current.printCutover;
 if(current?.automationActivatedAt)row.automationActivatedAt=current.automationActivatedAt;
 if(current?.legacyResumedAt)row.legacyResumedAt=current.legacyResumedAt;
 if(current?.legacyResumeDeviceId)row.legacyResumeDeviceId=current.legacyResumeDeviceId;
 if(row.printCutover?.mode==='CENTRAL'&&automatic&&
    (!deviceId||['kitchen','customer'].some(type=>receipts[type]>0&&!targets[type])))sec.fail('PRINT_TARGET_NOT_CONFIGURED',409);
 await tx(db,[...common,put(row,stored),put(audit(b,sub,'UPDATE_PRINT_POLICY'))]);
 return {policy:project(row)};
}
const unresolvedAutomaticPrintStates=new Set(['QUEUED','SENDING','UNCERTAIN']);
const unresolvedAutomaticJob=job=>unresolvedAutomaticPrintStates.has(job.status)||(job.status==='FAILED'&&Number.isSafeInteger(job.retryAt));
const unresolvedAutomaticJobs=(db,policy)=>rows(db,policy.pk,'PRINT_JOB#').then(jobs=>
 jobs.filter(job=>job.ownerId===policy.ownerId&&job.operation==='AUTOMATIC'&&unresolvedAutomaticJob(job)));

async function reconcileAutomaticPrint(db,b,sub,common,input,policy){
 if(policy?.printCutover?.mode!=='PAUSED')sec.fail('PRINT_PAUSE_REQUIRED',409);
 if(input.action==='read_print_reconciliation'){
  if(Object.keys(input).some(k=>!['action','businessId'].includes(k)))sec.fail('INVALID_PRINT_POLICY',400);
  const jobs=await unresolvedAutomaticJobs(db,policy);
  await tx(db,[...common,check(policy)]);
  return {unresolvedCount:jobs.length,jobs:jobs.slice(0,30).map(job=>({
   jobId:job.jobId,version:job.version,orderId:job.orderId,orderNumber:job.orderNumber,
   receiptType:job.receiptType,status:job.status,
   canResolve:job.status!=='SENDING'||job.claimExpiresAt<=now(),
  }))};
 }
 if(Object.keys(input).some(k=>!['action','businessId','jobId','baseVersion','resolution'].includes(k))||
    typeof input.jobId!=='string'||!/^[a-f0-9]{64}$/.test(input.jobId)||
    !['CANCEL_UNSENT','CHECKED_PRINTED','HANDLE_MANUALLY'].includes(input.resolution))sec.fail('INVALID_PRINT_JOB',400);
 const job=await get(db,T,{pk:policy.pk,sk:'PRINT_JOB#'+input.jobId});
 if(!job||job.ownerId!==b.ownerId||job.operation!=='AUTOMATIC'||job.version!==input.baseVersion||
    !unresolvedAutomaticJob(job))sec.fail('VERSION_OR_STATE_CONFLICT',409);
 if(job.status==='SENDING'&&job.claimExpiresAt>now())sec.fail('PRINT_JOB_IN_PROGRESS',409);
 if((['QUEUED','FAILED'].includes(job.status))!==(input.resolution==='CANCEL_UNSENT'))sec.fail('INVALID_PRINT_JOB',400);
 const next={...job,status:'RECONCILED',version:job.version+1,resolution:input.resolution,
  reconciledBy:sub,reconciledAt:new Date().toISOString()};
 await tx(db,[...common,check(policy),put(next,job),put({...audit(b,sub,'RECONCILE_AUTOMATIC_PRINT'),jobId:job.jobId,resolution:input.resolution})]);
 return {success:true};
}
async function printMode(db,b,sub,common,input){
 const key={pk:'BRANCH#'+b.businessId,sk:'PRINT_POLICY'};
 const policy=await get(db,T,key);
 const current=policy?.ownerId===b.ownerId?policy:null;
 const mode=current?.printCutover?.mode??'LEGACY';
 if(input.action==='read_print_mode'){
  if(Object.keys(input).some(k=>!['action','businessId'].includes(k)))sec.fail('INVALID_PRINT_POLICY',400);
  if(sub!==b.ownerId)sec.fail('OWNER_REQUIRED');
  await tx(db,[...common,...(current?[check(current)]:[])]);
  return {mode,legacyResumedAt:current?.legacyResumedAt??null,allowLocalAutomatic:mode==='LEGACY'&&!current?.legacyResumedAt};
 }
 await requirePrintSettings(db,b,sub,common);
 printJobs();
 if(['read_print_reconciliation','resolve_print_job_for_rollback'].includes(input.action))return reconcileAutomaticPrint(db,b,sub,common,input,current);
 if(Object.keys(input).some(k=>!['action','businessId','baseVersion','mode','legacyPrintingDisabled'].includes(k))||
    !['CENTRAL','PAUSED','LEGACY'].includes(input.mode))sec.fail('INVALID_PRINT_POLICY',400);
 if(!current||current.version!==input.baseVersion)sec.fail('VERSION_OR_STATE_CONFLICT',409);
 if(input.mode===mode)return {mode,version:current.version};
 if(sub!==b.ownerId)sec.fail('OWNER_REQUIRED');
 if(input.mode==='PAUSED'&&mode!=='CENTRAL')sec.fail('INVALID_PRINT_POLICY',409);
 if(input.mode==='LEGACY'){
  if(mode!=='PAUSED')sec.fail('PRINT_PAUSE_REQUIRED',409);
  if((await unresolvedAutomaticJobs(db,current)).length)sec.fail('PRINT_RECONCILIATION_REQUIRED',409);
  const device=await get(db,T,{pk:key.pk,sk:'DEVICE#'+current.deviceId});
  if(!device||device.ownerId!==b.ownerId||device.status!=='ACTIVE'||device.expiresAt<=now())sec.fail('DEVICE_UNAVAILABLE',409);
  common.push(check(device));
 }
 if(input.mode==='CENTRAL'){
  if(process.env.MERCHANT_PRINT_ACCEPTANCE_CONFIGURED!=='true')sec.fail('CENTRAL_PRINT_NOT_ENABLED',503);
  if(input.legacyPrintingDisabled!==true)sec.fail('PRINT_LEGACY_CUTOVER_UNCONFIRMED',409);
  if(!(process.env.MERCHANT_PRINT_VERIFIED_BRANCHES||'').split(',').map(id=>id.trim()).includes(b.businessId)) {
   sec.fail('PRINT_FLEET_NOT_VERIFIED',409);
  }
  const device=await get(db,T,{pk:key.pk,sk:'DEVICE#'+current.deviceId});
  if(!device||device.ownerId!==b.ownerId||device.status!=='ACTIVE'||device.expiresAt<=now())sec.fail('DEVICE_UNAVAILABLE',409);
  const catalog=await get(db,T,{pk:key.pk,sk:'PRINT_CATALOG#'+device.deviceId});
  const required=['kitchen','customer'].filter(type=>current.receipts[type]>0);
  if(!current.automatic||!required.length||catalog?.deviceVersion!==device.version||catalog.ownerId!==b.ownerId||
     required.some(type=>!catalog.printers.some(printer=>printer.id===current.targets?.[type]&&[type,'both'].includes(printer.type))))sec.fail('PRINT_TARGET_NOT_CONFIGURED',409);
  common.push(check(device),check(catalog));
 }
 const at=new Date().toISOString();
 const next={...current,version:current.version+1,
  printCutover:{mode:input.mode,changedAt:at,changedBy:sub},
  ...(input.mode==='CENTRAL'?{automationActivatedAt:at}:{}),
  ...(input.mode==='LEGACY'?{legacyResumedAt:at,legacyResumeDeviceId:current.deviceId}:{})};
 await tx(db,[...common,put(next,current),put(audit(b,sub,'PRINT_MODE_'+input.mode))]);
 return {mode:input.mode,version:next.version};
}
async function management({db,sub,identity},event,input){
 const id=event.httpMethod==='GET'?event.queryStringParameters?.businessId:input.businessId,b=await branch(db,id),pk='BRANCH#'+id;
 if(['review_pairing_v2','approve_pairing_v2','pairing_approval_status_v2','cancel_approved_pairing_v2'].includes(input.action)){
  if(event.httpMethod!=='POST')sec.fail('INVALID_DEVICE_REQUEST',400);
  return pairingV2(db).owner({sub,identity},event,input);
 }
 if(await get(db,D,{pk:'ACCOUNT_LIFECYCLE#MERCHANT#'+sub,sk:'META'}))sec.fail('ACCOUNT_CLOSING');
 const common=[...guards(b),...(sub!==b.ownerId?[fence('ACCOUNT_LIFECYCLE#MERCHANT#'+sub)]:[])];
 if(event.httpMethod==='GET'){if(sub!==b.ownerId)sec.fail('OWNER_REQUIRED');return {devices:(await rows(db,pk,'DEVICE#')).map(publicDevice)};}
 if(event.httpMethod!=='POST')sec.fail('INVALID_DEVICE_REQUEST',400);
 if(['create_pairing','claim_pairing','set_pin','save_print_policy','set_print_mode','resolve_print_job_for_rollback'].includes(input.action)){
  transferGuard(b,common);
 }
 if(['read_print_policy','save_print_policy'].includes(input.action))return printPolicy(db,b,sub,common,input);
 if(['read_print_mode','set_print_mode','read_print_reconciliation','resolve_print_job_for_rollback'].includes(input.action))return printMode(db,b,sub,common,input);
 if(Object.keys(input).some(k=>!['action','businessId','name','deviceId','baseVersion','pairingCode','pin','deviceToken'].includes(k)&&!(['ownerSetup','storeOnly'].includes(k)&&input.action==='set_pin'&&input[k]===true)))sec.fail('INVALID_DEVICE_REQUEST',400);
 const fresh=()=>{const t=identity?.claims?.auth_time;if(!Number.isFinite(t)||t>now()+60||now()-t>300)sec.fail('RECENT_SIGN_IN_REQUIRED',401);};
 if(['create_pairing','claim_pairing'].includes(input.action)&&process.env.MERCHANT_LEGACY_DEVICE_PAIRING==='disabled')sec.fail('OWNER_APPROVAL_REQUIRED',403);
 if(input.action==='create_pairing'){
  if(sub!==b.ownerId)sec.fail('OWNER_REQUIRED');fresh();
  const name=typeof input.name==='string'?input.name.trim():'';if(!name||name.length>60)sec.fail('INVALID_DEVICE_NAME',400);
  const key={pk,sk:'PAIRING'},old=await get(db,T,key);
  const code=String(randomInt(0,100000000)).padStart(8,'0');
  const lookup=pairingKey(await loadPairingSecret(),'DEVICE_PAIR_CODE',code);
  const previous=lookup?await get(db,T,lookup):null;
  if(previous?.expiresAt>now())sec.fail('VERSION_OR_STATE_CONFLICT',409);
  const activationId=randomUUID(),expiresAt=now()+300;
  const r={...key,businessId:id,ownerId:sub,name,codeHash:sec.hash(code),status:'PENDING',version:(old?.version||0)+1,attempts:0,expiresAt,activationId};
  const index=lookup?put({...lookup,businessId:id,ownerId:sub,activationId,expiresAt,version:(previous?.version??0)+1},previous):null;
  await tx(db,[...common,...(index?[index]:[]),put(r,old),put(audit(b,sub,'CREATE_PAIRING'))]);
  return {pairingCode:code,expiresAt,version:r.version};
 }
 if(input.action==='cancel_pairing'){
  if(sub!==b.ownerId)sec.fail('OWNER_REQUIRED');
  const key={pk,sk:'PAIRING'},request=await get(db,T,key);
  if(!request||request.ownerId!==sub||request.status!=='PENDING'||request.version!==input.baseVersion)sec.fail('VERSION_OR_STATE_CONFLICT',409);
  await tx(db,[...common,put({...request,status:'CANCELLED',version:request.version+1},request),put(audit(b,sub,'CANCEL_PAIRING'))]);
  return {success:true};
 }
 if(input.action==='claim_pairing'){
  fresh();if(typeof input.pairingCode!=='string'||!/^\d{8}$/.test(input.pairingCode))sec.fail('INVALID_PAIRING_CODE',400);
  if(sub!==b.ownerId){
   const m=await get(db,T,{pk,sk:'MEMBER#'+sub});
   if(m?.status!=='ACTIVE'||m.subjectId!==sub||m.businessId!==id||m.ownerId!==b.ownerId)sec.fail('MEMBERSHIP_REQUIRED');
   common.push(check(m));
  }
  const p=await get(db,T,{pk,sk:'PAIRING'});if(!p||p.status!=='PENDING'||p.expiresAt<=now()||p.attempts>=5)sec.fail('PAIRING_EXPIRED',409);
  if(sec.hash(input.pairingCode)!==p.codeHash){await tx(db,[...common,put({...p,attempts:p.attempts+1,version:p.version+1},p)]);sec.fail('INVALID_PAIRING_CODE',400);}
  return issueDevice(db,b,sub,p.name,[...common,put({...p,status:'USED',version:p.version+1},p)]);
 }
 if(input.action==='revoke_device'){
  if(sub!==b.ownerId)sec.fail('OWNER_REQUIRED');const d=await get(db,T,{pk,sk:'DEVICE#'+input.deviceId});if(!d||d.ownerId!==b.ownerId||d.version!==input.baseVersion)sec.fail('VERSION_OR_STATE_CONFLICT',409);
  await tx(db,[...common,put({...d,status:'REVOKED',revokedAt:new Date().toISOString(),version:d.version+1},d),put(audit(b,sub,'REVOKE_DEVICE'))]);return {success:true};
 }
 if(input.action==='set_pin'){
  fresh();const access=await reception(db,input.deviceToken);if(access.b.businessId!==id)sec.fail('DEVICE_SCOPE_REQUIRED');
  const owner=sub===b.ownerId;
  if(input.ownerSetup===true&&!owner)sec.fail('OWNER_REQUIRED');
  if(owner&&input.ownerSetup!==true)sec.fail('MEMBERSHIP_REQUIRED');
  const m=owner?null:await get(db,T,{pk,sk:'MEMBER#'+sub});
  if(!owner&&(m?.status!=='ACTIVE'||m.ownerId!==b.ownerId))sec.fail('MEMBERSHIP_REQUIRED');
  if(m&&input.storeOnly===true){
   const authorization=await policyAccess.employee(db,m,b.businessId);
   if(!policyAccess.canOperate(m,authorization))sec.fail('STORE_PERMISSION_REQUIRED');
   if(authorization)common.push(authorization.fence);
  }
  return saveDevicePin(db,{b,d:access.d,sub,pin:input.pin,membership:m,common});
 }
 sec.fail('UNKNOWN_ACTION',400);
}
function parseDevice(token){if(typeof token!=='string'||token.length>512)sec.fail('DEVICE_REVOKED',401);const parts=token.split(':');if(parts.length!==3||!/^[\w-]{1,150}$/.test(parts[0])||!/^[a-f0-9-]{36}$/.test(parts[1])||!/^[A-Za-z0-9_-]{43}$/.test(parts[2]))sec.fail('DEVICE_REVOKED',401);return parts;}
async function reception(db,token){const [bid,did,secret]=parseDevice(token),b=await branch(db,bid),d=await get(db,T,{pk:'BRANCH#'+bid,sk:'DEVICE#'+did});sec.activeDevice(d,secret,now());if(d.ownerId!==b.ownerId||d.businessId!==bid)sec.fail('DEVICE_REVOKED',401);return {b,d};}
async function runtime(db,event,input){
 const token=(event.headers?.Authorization||event.headers?.authorization||'').replace(/^Bearer /,''),{b,d}=await reception(db,token),pk=d.pk;
 const operatorRef=sub=>operatorReference(token,sub);
 const common=[...guards(b),check(d,' AND #state=:active AND expiresAt>:now',{':active':'ACTIVE',':now':now()})];common.at(-1).ConditionCheck.ExpressionAttributeNames['#state']='status';
 if(event.httpMethod!=='POST')sec.fail('INVALID_DEVICE_REQUEST',400);
 if(input.action==='verify_device_approval'){
  if(Object.keys(input).length!==1)sec.fail('INVALID_DEVICE_REQUEST',400);
  return {approved:true};
 }
 if(input.action==='read_device_print_mode'){
  if(Object.keys(input).length!==1)sec.fail('INVALID_PRINT_POLICY',400);
  const policy=await get(db,T,{pk,sk:'PRINT_POLICY'});
  const current=policy?.ownerId===b.ownerId?policy:null;
  await tx(db,[...common,...(current?[check(current)]:[])]);
  const mode=current?.printCutover?.mode??'LEGACY';
  return {mode,legacyResumedAt:current?.legacyResumedAt??null,
   allowLocalAutomatic:mode==='LEGACY'&&(!current?.legacyResumedAt||current.legacyResumeDeviceId===d.deviceId)};
 }
 if(input.action==='publish_print_catalog'){
  printJobs();
  if(Object.keys(input).some(key=>!['action','printers'].includes(key))||
     !Array.isArray(input.printers)||input.printers.length>32||
     input.printers.some(p=>!p||Object.keys(p).some(k=>!['id','name','type'].includes(k))||
       typeof p.id!=='string'||!/^[\w.-]{1,80}$/.test(p.id)||
       typeof p.name!=='string'||!p.name.trim()||p.name.length>80||
       !['kitchen','customer','both'].includes(p.type))||
     new Set(input.printers.map(p=>p.id)).size!==input.printers.length)sec.fail('INVALID_PRINT_CATALOG',400);
  const key={pk,sk:'PRINT_CATALOG#'+d.deviceId},old=await get(db,T,key);
  const reportedAt=now();
  const unchanged=old?.deviceVersion===d.version&&old.ownerId===b.ownerId&&JSON.stringify(old.printers)===JSON.stringify(input.printers);
  if(unchanged&&Number.isSafeInteger(old.reportedAt)&&reportedAt-old.reportedAt<45)return {success:true};
  const version=unchanged?old.version:(old?.version??0)+1;
  await tx(db,[...common,put({...key,ownerId:b.ownerId,deviceVersion:d.version,printers:input.printers,reportedAt,version},old)]);
  return {success:true};
 }
 if(['claim_print_job','verify_print_claim','complete_print_job'].includes(input.action)){
  const allowed=input.action==='claim_print_job'?['action']:['action','jobId','claimId',...(input.action==='complete_print_job'?['status','beforeSend']:[])];
  if(Object.keys(input).some(key=>!allowed.includes(key))||(input.beforeSend!==undefined&&(input.beforeSend!==true||input.status!=='FAILED')))sec.fail('INVALID_PRINT_JOB',400);
  return printJobs().run(db,{b,d,common},input);
 }
 if(input.action==='register_push'){
  if(typeof input.pushToken!=='string'||input.pushToken.length<20||input.pushToken.length>4096||!['ios','android'].includes(input.platform))sec.fail('INVALID_PUSH_TOKEN',400);
  const key={pk,sk:'DEVICE_PUSH#'+d.deviceId},old=await get(db,T,key);
  const binding={...key,businessId:b.businessId,ownerId:b.ownerId,deviceId:d.deviceId,deviceVersion:d.version,tokenHash:sec.hash(input.pushToken),version:(old?.version||0)+1};
  const item={token:'BRANCH_DEVICE#'+d.deviceId,fcmToken:input.pushToken,soundEnabled:input.soundEnabled!==false,soundReady:Array.isArray(input.soundReady)?input.soundReady.filter(v=>typeof v==='string'&&/^(custom_[a-f0-9]{64}|[a-z_]{1,40})$/.test(v)).slice(0,30):[],subjectId:'BRANCH_DEVICE#'+d.deviceId,app:'merchant',platform:input.platform,businessId:b.businessId,branchDeviceId:d.deviceId,branchDeviceVersion:d.version,env:'staging',updatedAt:new Date().toISOString(),ttl:d.expiresAt};
  await tx(db,[...common,put(binding,old),{Put:{TableName:'WizzCentral_PushDeviceTokens_staging',Item:item}}]);
  return {success:true,notificationPolicy:await require('../shared/notification-sound-policy').read(db)};
 }
 if(input.action==='renew_device'){
  if(Object.keys(input).length!==1)sec.fail('INVALID_DEVICE_REQUEST',400);
  if(d.expiresAt>now()+7*86400)return {expiresAt:d.expiresAt};
  const expiresAt=now()+30*86400;
  const command=put({...d,expiresAt},d);
  command.Put.ConditionExpression+=' AND expiresAt=:previous AND expiresAt>:now AND #status=:active';
  command.Put.ExpressionAttributeNames['#status']='status';
  Object.assign(command.Put.ExpressionAttributeValues,{':previous':d.expiresAt,':now':now(),':active':'ACTIVE'});
  const renewal=[...common.slice(0,-1),command];
  const push=await get(db,T,{pk,sk:'DEVICE_PUSH#'+d.deviceId});
  if(push?.deviceVersion===d.version){
   renewal.push(check(push));
   renewal.push({Update:{TableName:'WizzCentral_PushDeviceTokens_staging',
    Key:{token:'BRANCH_DEVICE#'+d.deviceId},UpdateExpression:'SET #ttl=:expires',
    ConditionExpression:'branchDeviceId=:device AND branchDeviceVersion=:version AND businessId=:branch',
    ExpressionAttributeNames:{'#ttl':'ttl'},
    ExpressionAttributeValues:{':expires':expiresAt,':device':d.deviceId,':version':d.version,':branch':b.businessId}}});
  }
  try{await tx(db,renewal);}catch(error){
   if(error.message!=='VERSION_OR_STATE_CONFLICT')throw error;
   const current=await reception(db,token);
   if(current.d.expiresAt>now()+7*86400)return {expiresAt:current.d.expiresAt};
   throw error;
  }
  return {expiresAt};
 }
 if(input.action==='disconnect'){
  if(d.pairingVersion===2||process.env.MERCHANT_LEGACY_DEVICE_DISCONNECT==='disabled')sec.fail('OWNER_REQUIRED');

  const next={...d,status:'REVOKED',version:d.version+1};
  await tx(db,[...common.filter(x=>x.ConditionCheck?.Key.sk!==d.sk),put(next,d),put(audit(b,null,'DISCONNECT_DEVICE'))]);
  return {success:true};
 }
 if(input.action==='reception'){
  const storeOnly=input.storeOnly===true;
  let policyRead, teamUnavailable=false;
  async function eligible(row,invitation=false){
   if(!storeOnly&&!invitation&&input.operatorRosterV2!==true)return true;
   try{
    const requiresPolicy=row.permissionSchema!==undefined||policyAccess.centralMode();
    const policy=requiresPolicy?await (policyRead??=policyAccess.read(db)):null;
    if(invitation&&row.permissionSchema===2)policyAccess.validateInvitation(row.grant,policy,b.businessId);
    const candidate=invitation?{...row,status:'ACTIVE'}:row;
    return policyAccess.canOperate(candidate,await policyAccess.employee(db,candidate,b.businessId,policy));
   }catch(error){
    if(error.status===503)teamUnavailable=true;
    else if(error.code!=='INVALID_ROLE'&&![400,403,409].includes(error.status))throw error;
    return false;
   }
  }
  const staff=[];
  for(const m of await rows(db,pk,'MEMBER#')){
   if(m.status!=='ACTIVE'||m.ownerId!==b.ownerId||m.subjectId===b.ownerId)continue;
   if(!await eligible(m)||await get(db,D,{pk:'ACCOUNT_LIFECYCLE#MERCHANT#'+m.subjectId,sk:'META'}))continue;
   const p=await get(db,T,{pk,sk:'PIN#'+m.subjectId});
   staff.push({...(input.operatorRosterV2===true?{operatorRef:operatorRef(m.subjectId)}:{subjectId:m.subjectId}),
    displayName:m.displayName,role:m.grant?.roleNameAr||m.role,
    pinConfigured:!!p, pinReady:p?.actorType!=='OWNER'&&p?.status==='ACTIVE'&&p.membershipVersion===m.version&&p.attempts<5});
  }
  await tx(db,[...common.filter(x=>x.ConditionCheck?.Key.sk!==d.sk),put({...d,lastSeenAt:now()},d)]);
  const push=await get(db,T,{pk,sk:'DEVICE_PUSH#'+d.deviceId});
  const assignments=input.includePendingAssignments===true?[]:null;
  if(assignments)for(const i of await rows(db,pk,'INVITE#')){
   if(i.businessId!==b.businessId||i.ownerId!==b.ownerId||i.status!=='PENDING'||i.expiresAt<=now()||!i.displayName)continue;
   if(await eligible(i,true))assignments.push({requestId:i.requestId,version:i.version,displayName:i.displayName,...(input.operatorRosterV2===true?{role:i.grant?.roleNameAr||i.role}: {})});
  }
  const ownerProfile=input.includeOwner===true?await get(db,T,{pk:'PERSON#'+b.ownerId,sk:'PROFILE'}):null;
  const ownerPin=ownerProfile?await get(db,T,{pk,sk:'PIN#'+b.ownerId}):null;
  const owner=ownerProfile?{...(input.operatorRosterV2===true?{operatorRef:operatorRef(b.ownerId)}:{subjectId:b.ownerId}),displayName:ownerProfile.name||'مالك الفرع',pinReady:validOwnerPin(ownerPin,b),pinConfigured:ownerPin?.actorType==='OWNER'}:null;
  const businessPhotoUrl=b.businessPhotoUrl||b.business_photo_url;
  return {businessName:b.businessName||b.name,...(typeof businessPhotoUrl==='string'&&/^https:\/\//i.test(businessPhotoUrl)?{businessPhotoUrl}:{}),device:publicDevice(d),staff,pushRegistered:push?.deviceVersion===d.version,...(assignments?{assignments}:{}),...(owner?{owner}:{}),...(teamUnavailable?{teamUnavailable:true}:{})};
 }
 if(input.action==='unlock'){
  let sub=input.subjectId;
  if(input.operatorRef!==undefined){
   if(sub!==undefined||input.storeOnly!==true||typeof input.operatorRef!=='string'||
      !/^[A-Za-z0-9_-]{43}$/.test(input.operatorRef))sec.fail('INVALID_STAFF_REQUEST',400);
   const operator=(await rows(db,pk,'MEMBER#')).find(row=>
    row.ownerId===b.ownerId&&row.status==='ACTIVE'&&operatorRef(row.subjectId)===input.operatorRef);
   sub=operator?.subjectId??(operatorRef(b.ownerId)===input.operatorRef?b.ownerId:undefined);
  }
  if(typeof sub!=='string'||sub.length>100)sec.fail('INVALID_STAFF_REQUEST',400);
  const owner=sub===b.ownerId, m=owner?null:await get(db,T,{pk,sk:'MEMBER#'+sub}),p=await get(db,T,{pk,sk:'PIN#'+sub});
  if(!owner&&(m?.status!=='ACTIVE'||m.ownerId!==b.ownerId))sec.fail('MEMBERSHIP_REVOKED');
  const pinReady=owner?validOwnerPin(p,b):
   p?.actorType!=='OWNER'&&p?.status==='ACTIVE'&&p.membershipVersion===m.version&&p.attempts<5;
  if(input.storeOnly!==true&&!pinReady)sec.fail('PIN_RESET_REQUIRED',409);
  if(m){
   const authorization=await policyAccess.employee(db,m,b.businessId);
   if(input.storeOnly===true&&!policyAccess.canOperate(m,authorization))sec.fail('STORE_PERMISSION_REQUIRED');
   if(authorization){if(!authorization.permissions.includes('branch.read'))sec.fail('PERMISSION_REQUIRED');common.push(authorization.fence);}
   common.push(fence('ACCOUNT_LIFECYCLE#MERCHANT#'+sub),check(m));
  }
  if(!pinReady)sec.fail('PIN_RESET_REQUIRED',409);
  if(!sec.checkPin(input.pin,p)){await tx(db,[...common,put({...p,attempts:p.attempts+1,version:p.version+1},p),put({...audit(b,sub,'INVALID_PIN'),deviceId:d.deviceId,actorType:owner?'OWNER':'MEMBER'})]);sec.fail('INVALID_PIN',400);}
  const id=randomUUID(),secret=sec.secret(),s={pk,sk:'STAFF_SESSION#'+id,sessionId:id,businessId:b.businessId,ownerId:b.ownerId,subjectId:sub,...(owner?{actorType:'OWNER'}:{membershipId:m.membershipId,membershipVersion:m.version}),...(input.storeOnly===true?{storeOnly:true}:{}),pinVersion:p.version+1,deviceId:d.deviceId,deviceVersion:d.version,tokenHash:sec.hash(secret),expiresAt:now()+STAFF_SESSION_IDLE_SECONDS,maxExpiresAt:now()+8*3600,status:'ACTIVE',version:1};
  await tx(db,[...common,put({...p,attempts:0,version:p.version+1},p),put(s),put(audit(b,sub,'UNLOCK'))]);return {staffSession:id+':'+secret,expiresAt:s.expiresAt};
 }
 if(input.action==='settlements')return require('./branch_device_settlements').route(event,input);
 if(input.action==='order_exception'){
  const {operation,body}=input;
  const permissions={
   merchant_cancel_before_pickup:['orders.cancel_after_acceptance'],
   cancel_before_pickup:['orders.cancel_after_acceptance'],
   confirm_customer_cancellation:['orders.cancel_after_acceptance'],
   record_merchant_cancellation_retention:['orders.cancel_after_acceptance'],
   read_merchant_cancellation:['orders.cancel_after_acceptance'],
   read_return:['orders.return_readiness','orders.return_receipt'],
   consent_return:['orders.return_readiness'],
   confirm_return:['orders.return_receipt'],
   read_return_continuation:['orders.return_receipt'],
   receive_return_remainder:['orders.return_receipt'],
  };
  if(!Object.hasOwn(permissions,operation)||!body||typeof body!=='object'||Array.isArray(body)||body.branchId!==b.businessId)sec.fail('INVALID_ORDER_ACTION',400);
  const mode=permissions[operation].includes('orders.cancel_after_acceptance')?'FINANCIAL_COD_ASSIGNMENTS_MODE':'FINANCIAL_COD_RETURNS_MODE';
  if(process.env[mode]!=='REQUIRED')sec.fail('COD_RETURNS_DISABLED');
  const staff=await employeeAccess(db,event,{b,d},{allowOwner:true});
  if(staff.s.storeOnly!==true||!permissions[operation].some(id=>(staff.permissions??staff.authorization?.permissions)?.includes(id)))sec.fail('PERMISSION_REQUIRED');
  return require('./merchant_handover_proxy').invoke({action:'merchant_device_exception',operation,body,deviceToken:token,
   staffSession:event.headers?.['X-Staff-Session']||event.headers?.['x-staff-session']});
 }
 if(input.action==='confirm_order_handover'){
  const staff=await employeeAccess(db,event,{b,d},{allowOwner:true});
  if(staff.s.storeOnly!==true||!(staff.permissions??staff.authorization?.permissions)?.includes('orders.handover'))sec.fail('PERMISSION_REQUIRED');
  const {action,...body}=input;
  if(Object.keys(body).sort().join(',')!=='attempt,idempotencyKey,offerId,orderId')sec.fail('INVALID_MERCHANT_HANDOVER',400);
  return require('./merchant_handover_proxy').invoke({action:'merchant_device_handover',deviceToken:token,
   staffSession:event.headers?.['X-Staff-Session']||event.headers?.['x-staff-session'],body:{...body,branchId:b.businessId}});
 }
 const ownerAction=['profile','lock','touch','read_status','set_status','read_order_reception','pause_orders','verify_order_print','request_print_jobs','read_print_jobs'].includes(input.action);
 const {s,m,authorization,permissions,common:staffGuards}=await employeeAccess(db,event,{b,d},{allowOwner:ownerAction});
 common.push(...staffGuards);
 if(['request_print_jobs','read_print_jobs','claim_manual_print_job','verify_manual_print_claim'].includes(input.action)){
  if(!canPrintOrders({m,authorization,permissions}))sec.fail('PERMISSION_REQUIRED');
  const allowed={
   read_print_jobs:['action','orderId'],
   request_print_jobs:['action','requestId','orderId','receiptType','reprint','localExecution'],
   claim_manual_print_job:['action','jobId'],
   verify_manual_print_claim:['action','jobId','claimId'],
  }[input.action];
  if(Object.keys(input).some(key=>!allowed.includes(key)))sec.fail('INVALID_PRINT_REQUEST',400);
  return printJobs().run(db,{b,d,common,actor:{subjectId:s.subjectId,name:m.displayName||''}},input);
 }
 if(input.action==='verify_order_print'){
  if(!canPrintOrders({m,authorization,permissions}))sec.fail('PERMISSION_REQUIRED');
  if(Object.keys(input).some(key=>!['action','orderId','cancellation'].includes(key))||
     typeof input.orderId!=='string'||!input.orderId.trim()||input.orderId.length>180||
     (input.cancellation!==undefined&&input.cancellation!==true))sec.fail('INVALID_PRINT_REQUEST',400);
  const table=process.env.ORDERS_TABLE||'WizzOrders',key={PK:'ORDER#'+input.orderId,SK:'META'};
  const order=await get(db,table,key);
  const branchField=['businessId','storeId','merchantId'].find(field=>order?.[field]);
  if(!branchField||order[branchField]!==b.businessId)sec.fail('ORDER_BUSINESS_SCOPE_INVALID');
  const cancelled=['cancelled','canceled','rejected'].includes(order.status);
  if(input.cancellation===true?!cancelled:cancelled||['pending','expired','scheduled'].includes(order.status)||!order.status)sec.fail('ORDER_STATE_CONFLICT',409);
  const names={'#branch':branchField,'#status':'status'};
  let condition='#branch=:branch AND #status=:status';
  for(const field of ['businessId','storeId','merchantId'].slice(0,['businessId','storeId','merchantId'].indexOf(branchField))){
   const name='#scope'+Object.keys(names).length;
   names[name]=field;
   condition+=' AND attribute_not_exists('+name+')';
  }
  await tx(db,[...common,{ConditionCheck:{TableName:table,Key:key,ConditionExpression:condition,ExpressionAttributeNames:names,ExpressionAttributeValues:{':branch':b.businessId,':status':order.status}}}]);
  return {verified:true,businessId:b.businessId,orderId:input.orderId};
 }
 if(s.storeOnly===true&&['discounts_list','discounts_create','discounts_update','discounts_status','discounts_delete','set_order_reception','manager_pos_settings','manager_kitchen_screens'].includes(input.action))sec.fail('PERMISSION_REQUIRED');
 if(['discounts_list','discounts_create','discounts_update','discounts_status','discounts_delete'].includes(input.action))return require('./branch_device_discounts').execute(db,{b,d,s,m,authorization,common},input);
 if(['read_order_reception','set_order_reception','pause_orders'].includes(input.action))return require('../shared/order-reception').execute(db,b,{subjectId:s.subjectId,ownerId:b.ownerId,name:m.displayName,role:m.role},common,input,(permissions??authorization?.permissions)?.includes('branch.status.write')===true);
 if(['read_status','set_status'].includes(input.action))return require('./branch_device_status').execute(db,{b,d,s,m,authorization,permissions,common},input);
 if(['manager_pos_settings','manager_kitchen_screens'].includes(input.action)){
  return managerSettings(db,{b,s,m,authorization,common},input);
 }
 if(input.action==='touch'){
  const next={...s,expiresAt:Math.min(now()+STAFF_SESSION_IDLE_SECONDS,s.maxExpiresAt||s.expiresAt),version:s.version+1};
  await tx(db,[...common.filter(x=>x.ConditionCheck?.Key.sk!==s.sk),put(next,s)]);
  return {expiresAt:next.expiresAt};
 }
 if(input.action==='lock'){await tx(db,[...common.filter(x=>x.ConditionCheck?.Key.sk!==s.sk),put({...s,status:'LOCKED',version:s.version+1},s),put({...audit(b,s.subjectId,'LOCK'),deviceId:d.deviceId,sessionId:s.sessionId})]);return {success:true};}
 if(input.action==='profile'){
  if(s.actorType==='OWNER'){
   await tx(db,common);
   return {business:require('../../merchant-platform/branch-profile-policy').projectBusiness(b),capabilities:{read:true,readOrders:true,printOrders:true,editStatus:true,readMenu:true,editProductAvailability:true},staff:{subjectId:s.subjectId,displayName:m.displayName,role:'مالك الفرع',permissionSchema:2,permissions},expiresAt:s.expiresAt};
  }
  const membership={...m,branchIds:[m.businessId]},session={...s,branchId:s.businessId},device={...d,branchId:d.businessId};
  const result=require('../../merchant-platform/branch-profile-policy').view(b,{subjectId:s.subjectId,membership,session,device,branchId:b.businessId,policy:authorization?.policy,registry:authorization?require('../../merchant-platform/staff-capabilities').REGISTRY:undefined});
  await tx(db,common);return {...result,capabilities:{...result.capabilities,printOrders:canPrintOrders({m,authorization})},staff:{subjectId:s.subjectId,displayName:m.displayName,role:m.role,...(authorization?{permissionSchema:2,permissions:authorization.permissions,policyVersion:authorization.policy.version}:{})},expiresAt:s.expiresAt};
 }
 sec.fail('UNKNOWN_ACTION',400);
}
async function employeeAccess(db,event,{b,d},{allowOwner=false}={}){
 const pk=d.pk,common=[];
 const st=event.headers?.['X-Staff-Session']||event.headers?.['x-staff-session'];if(typeof st!=='string'||!/^[-a-f0-9]{36}:[\w-]{43}$/.test(st))sec.fail('SESSION_REVOKED',401);const [sid,ss]=st.split(':');
 const s=await get(db,T,{pk,sk:'STAFF_SESSION#'+sid});
 if(s?.actorType==='OWNER'){
  sec.activeDeviceSession(s,ss,d,now());
  if(!allowOwner||s.ownerId!==b.ownerId||s.subjectId!==b.ownerId)sec.fail('PERMISSION_REQUIRED');
  const pin=await get(db,T,{pk,sk:'PIN#'+s.subjectId});
  if(!validOwnerPin(pin,b)||pin.version!==s.pinVersion)sec.fail('SESSION_REVOKED',401);
  const profile=await get(db,T,{pk:'PERSON#'+s.subjectId,sk:'PROFILE'});
  return {s,m:{displayName:profile?.name||'مالك الفرع',role:'مالك الفرع',version:pin.version},permissions:OWNER_STORE_PERMISSIONS,common:[check(pin),check(s,' AND expiresAt>:now',{':now':now()})]};
 }
 const m=s&&await get(db,T,{pk,sk:'MEMBER#'+s.subjectId});sec.activeSession(s,ss,d,m,now());
 if(await get(db,D,{pk:'ACCOUNT_LIFECYCLE#MERCHANT#'+s.subjectId,sk:'META'}))sec.fail('ACCOUNT_CLOSING');
 const pin=await get(db,T,{pk,sk:'PIN#'+s.subjectId});if(!pin||pin.membershipVersion!==m.version||pin.version!==s.pinVersion)sec.fail('SESSION_REVOKED',401);
 common.push(fence('ACCOUNT_LIFECYCLE#MERCHANT#'+s.subjectId),check(m),check(pin),check(s,' AND expiresAt>:now',{':now':now()}));
 const authorization=await policyAccess.employee(db,m,b.businessId);
 if(s.storeOnly===true&&!policyAccess.canOperate(m,authorization))sec.fail('MEMBERSHIP_REVOKED');
 if(authorization)common.push(authorization.fence);
 return {s,m:authorization?.membership||m,common,authorization};
}
async function authorizer(db,event){
 const policy=(principalId,effect)=>({principalId,policyDocument:{Version:'2012-10-17',Statement:[{Action:'execute-api:Invoke',Effect:effect,Resource:event.methodArn}]}});
 try {
  const {d}=await reception(db,(event.authorizationToken||'').replace(/^Bearer /,''));
  return policy(d.deviceId,'Allow');
 } catch(error) {
  // Only revocation produces a recognizable explicit deny on the reception route.
  // Operational errors must reach API Gateway as authorizer failures (5xx).
  if(error.message==='DEVICE_REVOKED'&&event.methodArn?.endsWith('/POST/branch-device'))return policy('revoked-branch-device','Deny');
  if(error.status&&error.status<500)throw Error('Unauthorized');
  throw error;
 }
}
function pairingV2(db){
 const open=async()=>require('./branch_device_pairing_v2').pairing({
  get:(table,key)=>get(db,table,key),put,tx:items=>tx(db,items),branch:id=>branch(db,id),
  guards,transferGuard,issueDevice:(b,sub,name,common,options)=>issueDevice(db,b,sub,name,common,options),
  reception:async token=>{const {b,d}=await reception(db,token); return {b,d:publicDevice(d)};},
  table:T,now,key:await loadPairingSecret(),
  config:process.env.MERCHANT_DEVICE_PAIRING_LIMITS,
 });
 return {device:async(...args)=>(await open()).device(...args),owner:async(...args)=>(await open()).owner(...args)};
}
async function managerSettings(db,{b,s,m,authorization,common},input){
  if(m.grant?.roleId!=='BRANCH_MANAGER'||!authorization?.permissions.includes('branch.status.write'))sec.fail('PERMISSION_REQUIRED');
  if(input.action==='manager_pos_settings'){
   if(Object.keys(input).some(key=>key!=='action'))sec.fail('INVALID_DEVICE_REQUEST',400);
   const pos=b.posSettings||{};
   const fields=['enabled','apiEndpoint','locationId','testMode','autoSendOrders','autoAcceptOrders','systemType','timeoutSeconds'];
   await tx(db,common);
   return {...Object.fromEntries(fields.filter(key=>pos[key]!==undefined).map(key=>[key,pos[key]])),apiKeyConfigured:Boolean(pos.apiKey||pos.apiKeyConfigured)};
  }
  if(process.env.KITCHEN_DISPLAY_ENABLED!=='true')sec.fail('KITCHEN_NOT_ENABLED',503);
  const {action,...settings}=input;
  const binding={businessId:b.businessId,ownerId:b.ownerId,businessName:b.businessName||b.name,guards:common};
  const kitchen=require('../../kitchen-display/pairing').createService({db,ownerAccess:async(_,id)=>{
   if(id!==b.businessId)sec.fail('BRANCH_SCOPE_REQUIRED');
   return binding;
  }});
  const {operation,...details}=settings;
  await tx(db,common);
  const result=await kitchen.management({sub:s.subjectId},{...details,businessId:b.businessId,action:operation});
  if(operation==='list')await tx(db,common);
  return result;
}
module.exports={branch,managerSettings,audit,validOwnerPin,operatorReference,staffPinReady,saveDevicePin,pairingV2,activateSharedDevice,management,runtime,authorizer,reception,employeeAccess,canPrintOrders,guards,check,tx,bindPersonal,personalPinTarget,setPersonalPin};
