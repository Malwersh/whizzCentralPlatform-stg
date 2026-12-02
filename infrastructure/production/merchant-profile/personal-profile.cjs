'use strict';
// Authenticated personal onboarding only. Branches, staff permissions and wallets are separate.
const {randomUUID}=require('node:crypto');
const legal=require('../../../backend/shared/customer-legal-contract-344');
const roles=require('../merchant-entry-roles.cjs');
const TABLE='wizz-production-MerchantPlatform',LIFECYCLE='wizz-production-AccountDeletion';
const SETTINGS='wizz-production-PlatformStaff';
const ACK_VERSION='personal-account-2026-10-14';
const ACK_TEXT='أوافق على إنشاء حساب شخصي بالهاتف لإدارة أنشطتي، وأفهم أن توثيق الرقم لا يعني اعتماد النشاط أو إثبات ملكيته.';
const fail=(code,status=409)=>{throw Object.assign(Error(code),{code,status});};
function verifiedUser(user,sub){
 const a=Object.fromEntries((user?.UserAttributes||[]).map(x=>[x.Name,x.Value]));
 if(!/^[a-f0-9-]{36}$/i.test(sub||'')||a.sub!==sub||user.Enabled!==true||user.UserStatus!=='CONFIRMED'||a.phone_number_verified!=='true'||!/^\+9647\d{9}$/.test(a.phone_number||''))fail('VERIFIED_PHONE_IDENTITY_REQUIRED',403);
 const name=(a.name||[a.given_name,a.family_name].filter(Boolean).join(' ')).trim();
 if(!name||name.length>201)fail('PERSONAL_DETAILS_REQUIRED',400);
 return {name,phoneNumber:a.phone_number};
}
function createService({db,GetCommand,TransactWriteCommand,authenticate,readRoles,now=()=>new Date().toISOString()}){
 return async(event)=>{
  // authenticate must verify the production pool/client and read the live Cognito user.
  const {sub,user}=await authenticate(event),attrs=verifiedUser(user,sub);
  const key={pk:'PERSON#'+sub,sk:'PROFILE'},life={pk:'ACCOUNT_LIFECYCLE#MERCHANT#'+sub,sk:'META'};
  const read=async(TableName,Key)=>(await db.send(new GetCommand({TableName,Key,ConsistentRead:true}))).Item;
  const closing=async()=>{if(await read(LIFECYCLE,life))fail('ACCOUNT_CLOSING',403);};
  await closing();
  if(event.path!=='/auth/person-profile')fail('NOT_FOUND',404);
  const current=await read(TABLE,key);
  if(current&&(current.subjectId!==sub||current.isDeleted||current.deletedAt))fail('PROFILE_STATE_INVALID');
  if(event.httpMethod==='GET'&&event.queryStringParameters?.view==='entry_roles')return {roles:await readRoles(attrs.phoneNumber,user)};
  if(event.httpMethod==='GET')return {profile:current||null};
  if(event.httpMethod!=='POST')fail('METHOD_NOT_ALLOWED',405);
  let input;try{input=JSON.parse(event.body||'{}');}catch{fail('INVALID_JSON',400);}
  if(input?.action==='update_details'){
   if(Object.keys(input).some(k=>!['action','name','email','baseVersion'].includes(k)))fail('UNKNOWN_FIELD',400);
   const name=typeof input.name==='string'?input.name.trim():'';
   const email=typeof input.email==='string'?input.email.trim().toLowerCase():null;
   if(!name||name.length>200)fail('PERSONAL_DETAILS_REQUIRED',400);
   if(email===null||email.length>254||(email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))fail('INVALID_EMAIL',400);
   if(!Number.isSafeInteger(current?.version)||input.baseVersion!==current.version)fail('VERSION_OR_STATE_CONFLICT');
   const at=now(),profile={...current,name,email,version:current.version+1,updatedAt:at};
   try{
    await db.send(new TransactWriteCommand({TransactItems:[
     {ConditionCheck:{TableName:LIFECYCLE,Key:life,ConditionExpression:'attribute_not_exists(pk)'}},
     {Put:{TableName:TABLE,Item:profile,ConditionExpression:'#v=:v AND subjectId=:sub',
      ExpressionAttributeNames:{'#v':'version'},ExpressionAttributeValues:{':v':current.version,':sub':sub}}},
     {Put:{TableName:TABLE,Item:{pk:key.pk,sk:'PROFILE_AUDIT#'+randomUUID(),action:'UPDATE_DETAILS',
      subjectId:sub,fields:['name','email'],baseVersion:current.version,version:profile.version,createdAt:at},
      ConditionExpression:'attribute_not_exists(pk)'}},
    ]}));
   }catch(e){
    if(!['TransactionCanceledException','ConditionalCheckFailedException'].includes(e.name))throw e;
    await closing();fail('VERSION_OR_STATE_CONFLICT');
   }
   return {profile};
  }
  if(!input||Array.isArray(input)||typeof input!=='object'||Object.keys(input).some(k=>!['acknowledgementVersion','legalAccepted','legalAcceptance','registrationRole'].includes(k))||input.acknowledgementVersion!==ACK_VERSION)fail('ACKNOWLEDGEMENT_REQUIRED',400);
  const role=roles.registrationRole(input);
  if(current&&(!role||role==='employee'||current.ownerEnrollment))return {profile:current};
  if(role==='employee'&&!(await readRoles(attrs.phoneNumber,user)).invitation)fail('EMPLOYEE_INVITATION_REQUIRED',403);
  if(input.legalAccepted!==true)fail('LEGAL_ACCEPTANCE_REQUIRED');
  const consent=await legal.consent(db,GetCommand,SETTINGS,input.legalAcceptance,'MERCHANT');
  const timestamp=now();
  const profile=current?{...current,updatedAt:timestamp,version:current.version+1}:{...key,subjectId:sub,...attrs,acknowledgementVersion:ACK_VERSION,acknowledgementText:ACK_TEXT,acknowledgedAt:timestamp,createdAt:timestamp,version:1,legalAcceptance:{schemaVersion:1,subjectId:sub,acceptedAt:timestamp,...legal.pin(consent.bundle),documentSnapshot:consent.bundle}};
  if(role==='owner')Object.assign(profile,roles.ownerEnrollment(legal.pin(consent.bundle),timestamp));
  if(role==='employee')profile.registrationRole=role;
  const write=current?{ConditionExpression:'subjectId=:sub AND #v=:v AND attribute_not_exists(ownerEnrollment)',ExpressionAttributeNames:{'#v':'version'},ExpressionAttributeValues:{':sub':sub,':v':current.version}}:{ConditionExpression:'attribute_not_exists(pk)'};
  try{await db.send(new TransactWriteCommand({TransactItems:[consent.condition,{ConditionCheck:{TableName:LIFECYCLE,Key:life,ConditionExpression:'attribute_not_exists(pk)'}},{Put:{TableName:TABLE,Item:profile,...write}}]}));}
  catch(e){if(!['TransactionCanceledException','ConditionalCheckFailedException'].includes(e.name))throw e;
   await closing();const saved=await read(TABLE,key);
   if(saved?.subjectId===sub&&!saved.isDeleted&&!saved.deletedAt&&(role!=='owner'||saved.ownerEnrollment))return {profile:saved};
   fail('VERSION_OR_STATE_CONFLICT');
  }
  return {profile};
 };
}
module.exports={createService,verifiedUser,ACK_VERSION,ACK_TEXT};
