'use strict';
const {createHash}=require('node:crypto');

const attributes=user=>Object.fromEntries((user?.UserAttributes||user?.Attributes||[]).map(a=>[a.Name,a.Value]));
const fail=(code,status=409)=>{throw Object.assign(Error(code),{code,status});};

function createRoleReader({db,GetCommand,QueryCommand,platform,branches,lifecycle,ownsBranch,now=()=>Math.floor(Date.now()/1000)}) {
 const get=async (table,key)=>(await db.send(new GetCommand({TableName:table,Key:key,ConsistentRead:true}))).Item;
 const getPlatform=key=>get(platform,key);
 async function rows(pk,prefix) {
  const items=[];
  let cursor;
  do {
   const page=await db.send(new QueryCommand({TableName:platform,ConsistentRead:true,
    KeyConditionExpression:'pk=:pk AND begins_with(sk,:prefix)',ExpressionAttributeValues:{':pk':pk,':prefix':prefix},
    ProjectionExpression:'sk,businessId,#status',ExpressionAttributeNames:{'#status':'status'},ExclusiveStartKey:cursor}));
   items.push(...(page.Items||[]));
   cursor=page.LastEvaluatedKey;
  } while (cursor);
  return items;
 }
 async function validBranch(row) {
  const b=await get(branches,{businessId:row.businessId});
  if(!b||!b.ownerId||b.ownerId!==row.ownerId||(b.cognitoUserId&&b.cognitoUserId!==b.ownerId)||b.deletionRequestId||b.deletedAt||b.isDeleted)return false;
  const [branchLock,ownerLock]=await Promise.all([
   get(lifecycle,{pk:'BUSINESS_LIFECYCLE#MERCHANT#'+row.businessId,sk:'META'}),
   get(lifecycle,{pk:'ACCOUNT_LIFECYCLE#MERCHANT#'+row.ownerId,sk:'META'}),
  ]);
  return !branchLock&&!ownerLock;
 }
 return async (phone,user) => {
  const a=attributes(user),sub=a.sub;
  const hasIdentity=Boolean(user?.Enabled&&sub&&a.phone_number===phone&&a.phone_number_verified==='true'&&user.UserStatus==='CONFIRMED');
  const noAccess={hasIdentity,owner:false,employee:false,invitation:false};
  if(user&&!hasIdentity)return {...noAccess,recovery:true};
  if(sub&&await get(lifecycle,{pk:'ACCOUNT_LIFECYCLE#MERCHANT#'+sub,sk:'META'}))return {...noAccess,recovery:true};
  const phoneKey='STAFF_PHONE#'+createHash('sha256').update(phone).digest('hex');
  const person='PERSON#'+sub;
  const [pointers,members,profile]=await Promise.all([
   rows(phoneKey,'INVITE#'),
   sub?rows(person,'MEMBER#'):[],
   sub?getPlatform({pk:person,sk:'PROFILE'}):null,
  ]);
  let invitation=false,employee=false;
  for(const pointer of pointers) {
   if(pointer.status==='REMOVED'||!pointer.businessId)continue;
   const invite=await getPlatform({pk:'BRANCH#'+pointer.businessId,sk:pointer.sk});
   if(invite?.status==='PENDING'&&invite.phoneNumber===phone&&invite.expiresAt>now()&&await validBranch(invite)) {
    invitation=true;
    break;
   }
  }
  for(const pointer of members) {
   if(!pointer.businessId)continue;
   const member=await getPlatform({pk:'BRANCH#'+pointer.businessId,sk:'MEMBER#'+sub});
   if(member?.status==='ACTIVE'&&member.subjectId===sub&&await validBranch(member)) {
    employee=true;
    break;
   }
  }
  const validProfile=profile?.subjectId===sub&&!profile?.isDeleted&&!profile?.deletedAt;
  const employeeHistory=profile?.registrationRole==='employee'||members.length>0||pointers.length>0;
  const owner=Boolean(sub&&(
   validProfile&&(profile.ownerEnrollment?.completedAt||(!employeeHistory&&profile.acknowledgedAt))||
   await ownsBranch(sub)
  ));
  return {hasIdentity,owner,employee,invitation};
 };
}

function registrationRole(input) {
 if(!Object.hasOwn(input,'registrationRole'))return null;
 if(!['owner','employee'].includes(input.registrationRole))fail('INVALID_REGISTRATION_ROLE',400);
 return input.registrationRole;
}

function ownerEnrollment(consent,now) {
 return {registrationRole:'owner',ownerEnrollment:{completedAt:now,legalAcceptance:consent}};
}

module.exports={attributes,createRoleReader,ownerEnrollment,registrationRole};
