'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createMerchantHandover}=require(process.env.HANDOVER_TEST_MODULE||'../dist/merchantHandover');

function fixture(){
 const request={branchId:'branch1',orderId:'order1',offerId:'offer1',attempt:1,idempotencyKey:'12345678-1234-4123-8123-123456789abc'};
 const ownerId='owner1';
 const branch={businessId:'branch1',ownerId,cognitoUserId:ownerId};
 const order={orderId:'order1',storeId:'branch1',status:'arrived_at_store',driverId:'driver1',financialAcceptance:{offerId:'offer1'},assignmentAttemptCounter:1};
 const guard={ConditionCheck:{TableName:'staging-MerchantPlatform',Key:{pk:'BRANCH#branch1',sk:'STAFF_SESSION#test'}}};
 let writes=0, audit, revoked=false;
 const db={send:async command=>{
  if(command.input.Key)return {Item:structuredClone(command.input.TableName==='WizzOrders'?order:branch)};
  const items=command.input.TransactItems;
  assert.ok(items.some(item=>item.ConditionCheck===guard.ConditionCheck || item.ConditionCheck?.Key?.sk==='STAFF_SESSION#test'));
  if(revoked||order.merchantHandover)throw Error('transaction conflict');
  audit=items.find(x=>x.Put?.Item.action==='MERCHANT_HANDED_TO_DRIVER').Put.Item;
  assert.equal(items.length,6);
  order.merchantHandover={state:'HANDED_TO_DRIVER',driverId:'driver1',attempt:1,offerId:'offer1'};
  writes++;
  return {};
 }};
 const actor={kind:'MERCHANT_OPERATOR',subjectId:'operator',ownerId,deviceId:'registered-device',sessionId:'test',guards:[guard]};
 const authorize=async()=>actor;
 return {request,order,db,actor,authorize,writes:()=>writes,audit:()=>audit,revoke:()=>{revoked=true;}};
}

test('two store operators converge on one handover without changing order status',async()=>{
 const f=fixture(),operation=createMerchantHandover({db:f.db,authenticate:f.authorize});
 const other=createMerchantHandover({db:f.db,authenticate:async()=>({...f.actor,subjectId:'other-operator'})});
 const result=await Promise.all([operation(f.request),other({...f.request,idempotencyKey:'22345678-1234-4123-8123-123456789abc'})]);
 assert.equal(f.writes(),1);
 assert.equal(result.filter(x=>x.replayed).length,1);
 assert.equal(f.audit().actorId,'operator');
 assert.equal(f.audit().financialPosting,false);
 assert.equal(f.order.status,'arrived_at_store');
});

test('handover rejects a foreign owner, stale assignment and transaction-time revocation',async()=>{
 const f=fixture();
 await assert.rejects(createMerchantHandover({db:f.db,authenticate:async()=>({...f.actor,ownerId:'other'})})(f.request),/FORBIDDEN/);
 const operation=createMerchantHandover({db:f.db,authenticate:f.authorize});
 await assert.rejects(operation({...f.request,attempt:2}),/CONFLICT/);
 f.revoke();
 await assert.rejects(operation(f.request),/transaction conflict/);
 assert.equal(f.writes(),0);
});

test('handover admission requires a matching paired branch and the explicit operator grant',async()=>{
 const {authorizeDeviceHandover}=require(process.env.HANDOVER_TEST_MODULE||'../dist/merchantHandover');
 const b={businessId:'branch1',ownerId:'owner1'},d={pk:'BRANCH#branch1',deviceId:'device1'};
 let grant=true,locked=false,storeOnly=true;
 const adapter={
  reception:async()=>({b,d}),
  employeeAccess:async(_db,event)=>{
   assert.equal(event.headers['X-Staff-Session'],'staff-secret');
   if(locked)throw Error('SESSION_REVOKED');
   return {
    s:{sessionId:'operator-session',subjectId:'employee',ownerId:'owner1',storeOnly},
    m:{role:'OPERATIONAL_EMPLOYEE'},authorization:{permissions:grant?['orders.handover']:['orders.ready']},common:[],
   };
  },
  check:()=>({ConditionCheck:{Key:{pk:'device'}}}),
 };
 const run=(branch='branch1')=>authorizeDeviceHandover({},'device-secret','staff-secret',branch,adapter);
 assert.equal((await run()).subjectId,'employee');
 await assert.rejects(run('branch2'),/FORBIDDEN/);
 grant=false;
 await assert.rejects(run(),/FORBIDDEN/);
 grant=true;storeOnly=false;
 await assert.rejects(run(),/FORBIDDEN/);
 storeOnly=true;locked=true;
 await assert.rejects(run(),/SESSION_REVOKED/);
});

test('exception authority rejects wrong roles, missing grants, foreign branches and non-operating sessions',async()=>{
 const {authorizeMerchantDeviceException}=require('../dist/driverFinancialRuntime');
 const b={businessId:'branch1',ownerId:'owner1'};
 let s={storeOnly:true,subjectId:'staff1',ownerId:'owner1',sessionId:'session1'};
 let role='OPERATIONAL_EMPLOYEE',permissions=['orders.return_receipt'];
 const adapter={
  reception:async()=>({b,d:{deviceId:'device1'}}),
  employeeAccess:async()=>({s,m:{role},authorization:{permissions},common:[{ConditionCheck:{Key:{sk:'STAFF_SESSION#session1'}}}]}),
  check:()=>({ConditionCheck:{Key:{sk:'DEVICE#device1'}}}),
 };
 const run=(operation,branchId='branch1')=>authorizeMerchantDeviceException({},{
  operation,body:{branchId},deviceToken:'device-token',staffSession:'session-token',
 },adapter);
 assert.equal((await run('confirm_return')).actor.subjectId,'staff1');
 assert.equal((await run('confirm_return')).guards.length,2);
 await assert.rejects(run('record_post_delivery_receipt'),/FORBIDDEN/);
 permissions=['orders.post_delivery_return_receipt'];
 assert.equal((await run('record_post_delivery_receipt')).actor.deviceId,'device1');
 await assert.rejects(run('record_post_delivery_receipt','other'),/FORBIDDEN/);
 await assert.rejects(run('confirm_return'),/FORBIDDEN/);
 permissions=['orders.return_receipt'];
 await assert.rejects(run('consent_return'),/FORBIDDEN/);
 await assert.rejects(run('confirm_return','other'),/FORBIDDEN/);
 permissions=['orders.cancel_after_acceptance','orders.return_readiness'];
 await assert.rejects(run('merchant_cancel_before_pickup'),/FORBIDDEN/);
 role='BRANCH_MANAGER';
 await run('merchant_cancel_before_pickup');
 await run('consent_return');
 await assert.rejects(run('confirm_return'),/FORBIDDEN/);
 s={...s,storeOnly:false};
 await assert.rejects(run('consent_return'),/FORBIDDEN/);
});
