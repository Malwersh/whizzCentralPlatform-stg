'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const moduleStub={exports:{}};
vm.runInNewContext(fs.readFileSync(require.resolve('../commercial-owner'),'utf8'),{
 module:moduleStub,
 require:name=>name==='aws-jwt-verify'
  ?{CognitoJwtVerifier:{create:()=>({verify:async()=>{throw Error('Verifier fixture missing');}})}}
  :name.startsWith('./')?require('../'+name.slice(2)):require(name),
});
const {handle}=moduleStub.exports;
const event=()=>({accessToken:'test-access-token',httpMethod:'GET'});
const context=()=>({enabled:true,db:{},verify:async()=>({sub:'owner',auth_time:Math.floor(Date.now()/1000)}),
 cognito:{send:async()=>({UserAttributes:[{Name:'sub',Value:'owner'},{Name:'phone_number_verified',Value:'true'}]})}});

for(const role of ['FINANCIAL_EMPLOYEE','BRANCH_MANAGER'])test(role+' personal settlement reads honor the current grant and reject movement', async () => {
 const {REGISTRY,rolePresets}=require('../staff-capabilities');
 const {snapshotGrant}=require('../staff-permission-policy');
 const policy={version:1,enabledPermissions:REGISTRY.filter(x=>x.implemented).map(x=>x.id),roles:rolePresets()};
 const c=context(),sub='owner',branchId='branch',ownerId='other';
 let status='ACTIVE',transactions=0,failFence=false;
 const grant=snapshotGrant({policy,registry:REGISTRY,roleId:role,branchIds:[branchId],expectedPolicyVersion:1});
 c.db.send=async cmd=>{
  if(cmd.input.TransactItems){transactions++;if(failFence)throw Object.assign(Error('conflict'),{name:'TransactionCanceledException'});return {};}
  const {TableName,Key}=cmd.input;
  if(TableName==='staging-AccountDeletion')return {};
  if(TableName==='WhizzMerchants_Businesses')return {Item:{businessId:Key.businessId,ownerId,cognitoUserId:ownerId,status:'approved'}};
  if(TableName==='staging-PlatformStaff')return {Item:policy};
  if(TableName==='staging-MerchantPlatform'&&Key?.pk==='BRANCH#branch'&&Key.sk==='MEMBER#'+sub)
   return {Item:{businessId:branchId,ownerId,subjectId:sub,role,version:1,status,permissionSchema:2,grant}};
  return {};
 };
 const e={...event(),action:'settlement_schedule_owner',input:{administration:'true',view:'payout-context',branchId}};
 const result=await handle(c,e);
 assert.equal(result.statusCode,200,JSON.stringify(result));
 assert.deepEqual(result.result.can,{request:false,receive:false});
 assert.equal(transactions,1);
 for(const view of ['payout-statements','payouts']){
  const list=await handle(c,{...e,input:{...e.input,view}});
  assert.equal(list.statusCode,200,JSON.stringify(list));
  assert.deepEqual(list.result.items,[]);
 }
 const list=await handle(c,{...e,input:{...e.input,view:'payout-statements',branchId:'foreign'}});
 assert.equal(list.statusCode,403);
 assert.equal((await handle(c,{...e,httpMethod:'POST',input:{...e.input,action:'REQUEST_PAYOUT'}})).statusCode,403);
 failFence=true;
 assert.notEqual((await handle(c,e)).statusCode,200);
 failFence=false;status='REVOKED';
 assert.equal((await handle(c,e)).statusCode,403);
});
