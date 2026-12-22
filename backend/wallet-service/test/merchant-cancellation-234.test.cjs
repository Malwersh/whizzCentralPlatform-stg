const {test}=require('node:test'),assert=require('node:assert/strict'),ready=require('./helpers/full-cash-lifecycle-matrix-fixture.cjs');
let {createCustomerCancellation}=require('../dist/customerCancellation'),{createStagingCodReassignment}=require('../dist/codReassignment');
if(process.env.MERCHANT_CANCEL_RUNTIME_234){const sdk=require('@aws-sdk/lib-dynamodb'),runtime=require(process.env.MERCHANT_CANCEL_RUNTIME_234),wrap=fn=>options=>runtime[fn]({...options,db:{send:command=>options.db.send(new sdk[command.constructor.name.replace(/\d+$/,'')](command.input))}});createCustomerCancellation=wrap('createCustomerCancellation');createStagingCodReassignment=wrap('createStagingCodReassignment');}
const {createOrderExceptionPolicy}=require('../dist/orderExceptionPolicy'),{CASE_POLICY_DEFAULTS}=require('../dist/exceptionCasePolicy');
const key={PK:'ORDER#order1',SK:'META'},owner={kind:'MERCHANT_OWNER',subjectId:'owner1'},v={orderId:'order1',branchId:'branch1',reason:'نفاد صنف بعد تأكيد حالة التجهيز',preparationState:'STARTED',goodsRetainedByBranch:true,cashCollected:false,idempotencyKey:'12345678-1234-4123-8123-123456789abc'};
async function fixture(assigned=false,status='preparing'){const f=await ready(),o=f.get('WizzOrders',key);Object.assign(o,{createdAt:new Date(f.time).toISOString(),paymentMethod:'COD',userSub:'customer1',storeId:'branch1',storeStatus:'branch1#'+(assigned?'arrived_at_store':status)+'#b0',status:assigned?'arrived_at_store':status,orderStatus:assigned?'arrived_at_store':status});o.exceptionPolicy=createOrderExceptionPolicy(o.createdAt);o.commercialPricing={...o.commercialPricing,schemaVersion:2,deliveryFunding:o.financialSnapshot.deliveryFunding,funding:{amount:o.financialSnapshot.order.allocation.platformGoodsDiscount}};
 if(!assigned){for(const k of ['driverId','assignedDriverId','financialAcceptance','holdId','holdAmount','holdStatus'])delete o[k];for(const[k,r]of f.rows)if(k.startsWith('staging-Holds|')&&r.sk==='HOLD')f.rows.delete(k);Object.assign(f.get('WizzDispatchJobs_staging',{orderId:'order1',SK:'METADATA'}),{status:'searching',assignedDriverId:null,driverId:null});}
 f.put('staging-PlatformStaff',{pk:'OPERATIONAL_SETTINGS#ORDER_EXCEPTION_CASES',sk:'CURRENT',version:1,policyVersion:'case-v1',values:CASE_POLICY_DEFAULTS});const options={db:f.db,now:()=>f.time,authenticate:async()=>owner,enableFullCash:true,enableDeliveryFunding:true},api=createCustomerCancellation(options);return {f,o,options,api};}
const funds=f=>JSON.stringify([...f.rows].filter(([k])=>/^(staging-Wallets|staging-LedgerEntries)\|/.test(k)));
test('unassigned preparation cancellation is documented and leaves merchant compensation review without inventing driver wage',async()=>{const x=await fixture(),before=funds(x.f);await x.api.merchantCancelUnassigned(v);assert.equal(x.f.get('WizzOrders',key).status,'cancelled');const row=x.f.get('staging-Holds',{orderId:'order1',sk:'MERCHANT_CANCELLATION'});assert.equal(row.kind,'MERCHANT_CANCELLATION');assert.equal(row.reason,v.reason);assert.equal(row.responsibility,'UNDETERMINED');assert.equal(row.customerFee,0);assert.equal(row.merchantCompensation.status,'REVIEW');assert.equal(row.driverFare.status,'NOT_APPLICABLE');assert.equal(row.activePhase.priority,'FINANCIAL');assert.equal(funds(x.f),before);assert.equal((await x.api.merchantCancelUnassigned(v)).replayed,true);await assert.rejects(x.api.merchantCancelUnassigned({...v,reason:'تغيير مضمون نفس الإلغاء'}));});
test('before preparation restaurant cancellation creates no restaurant payable or wage and closes its pointer',async()=>{const x=await fixture(false,'pending');await x.api.merchantCancelUnassigned({...v,preparationState:'NOT_STARTED'});const row=x.f.get('staging-Holds',{orderId:'order1',sk:'MERCHANT_CANCELLATION'});assert.equal(row.merchantCompensation.status,'NOT_APPLICABLE');assert.equal(x.f.get('staging-WalletLifecycle',{operationId:'EXCEPTION_CASE#'+row.caseId}).status,'CLOSED');assert.equal(x.f.get('staging-Holds',{orderId:'order1',sk:'MERCHANT_PAYABLE'}),undefined);});
test('assigned cancellation stores its own case, releases original collateral once and preserves online availability',async()=>{const x=await fixture(true),o=x.f.get('WizzOrders',key),wallet=()=>x.f.get('staging-Wallets',{walletId:'WALLET#DRIVER#driver1',sk:'META'}),available=wallet().availableBalance,held=wallet().lockedBalance;const fields={orderId:'order1',offerId:o.financialAcceptance.offerId,attempt:1,branchId:'branch1',goodsRetainedByBranch:true,cashCollected:false},service=createStagingCodReassignment({...x.options,reassignmentWindowSeconds:120,merchantCancellation:{reason:v.reason,preparationState:'READY',idempotencyKey:v.idempotencyKey}});await service.cancelBeforePickup(fields);assert.equal(wallet().availableBalance,available+held);assert.equal(wallet().lockedBalance,0);const row=x.f.get('staging-Holds',{orderId:'order1',sk:'MERCHANT_CANCELLATION'});assert.equal(row.settlementStatus,'REVIEW');assert.equal(row.driverFare.status,'REVIEW');assert.equal(row.customerFee,0);assert.equal(x.f.get('WizzDriverLiveState_staging',{driverId:'driver1'}).isSearching,true);const after=funds(x.f);assert.equal((await service.cancelBeforePickup(fields)).replayed,true);assert.equal(funds(x.f),after);});
test('new-policy assigned cancellation cannot bypass documented reason with legacy payload',async()=>{const x=await fixture(true),o=x.f.get('WizzOrders',key),before=funds(x.f);await assert.rejects(createStagingCodReassignment({...x.options,reassignmentWindowSeconds:120}).cancelBeforePickup({orderId:'order1',offerId:o.financialAcceptance.offerId,attempt:1,branchId:'branch1',goodsRetainedByBranch:true,cashCollected:false}),/CANCELLATION_REASON_REQUIRED/);assert.equal(funds(x.f),before);});
test('merchant cancellation links and closes an earlier customer request atomically',async()=>{const x=await fixture();const request=await createCustomerCancellation({...x.options,authenticate:async()=>({kind:'CUSTOMER',subjectId:'customer1'})}).request({orderId:'order1',reason:'طلب الزبون المراجعة',idempotencyKey:v.idempotencyKey});await x.api.merchantCancelUnassigned(v);const prior=x.f.get('staging-Holds',{orderId:'order1',sk:'CUSTOMER_CANCELLATION'}),own=x.f.get('staging-Holds',{orderId:'order1',sk:'MERCHANT_CANCELLATION'});assert.equal(prior.state,'SUPERSEDED');assert.equal(prior.linkedCaseId,own.caseId);assert.equal(x.f.get('staging-WalletLifecycle',{operationId:'EXCEPTION_CASE#'+request.caseId}).status,'CLOSED');});
test('foreign owner, wrong branch, pickup, contradictory preparation and arbitrary amounts are blocked',async()=>{let x=await fixture();await assert.rejects(createCustomerCancellation({...x.options,authenticate:async()=>({...owner,subjectId:'foreign'})}).merchantCancelUnassigned(v),/FORBIDDEN/);await assert.rejects(x.api.merchantCancelUnassigned({...v,branchId:'other'}),/FORBIDDEN/);await assert.rejects(x.api.merchantCancelUnassigned({...v,preparationState:'NOT_STARTED'}),/CANCELLATION_PREPARATION_REVIEW_REQUIRED/);await assert.rejects(x.api.merchantCancelUnassigned({...v,amount:5000}),/INVALID_CANCELLATION/);x=await fixture(false,'picked_up');await assert.rejects(x.api.merchantCancelUnassigned(v),/CANCELLATION_AFTER_PICKUP_OR_TERMINAL/);});
test('concurrent pickup prevents partial cancellation or financial posting',async()=>{const x=await fixture(),before=funds(x.f);x.f.beforeCommit=()=>{x.f.get('WizzOrders',key).status='picked_up';};await assert.rejects(x.api.merchantCancelUnassigned(v));assert.equal(x.f.get('staging-Holds',{orderId:'order1',sk:'MERCHANT_CANCELLATION'}),undefined);assert.equal(x.f.get('staging-Holds',{orderId:'order1',sk:'FINANCIAL_OUTCOME'}),undefined);assert.equal(funds(x.f),before);});

test('branch deletion racing the command blocks cancellation with no partial release',async()=>{const x=await fixture(),before=funds(x.f);x.f.beforeCommit=()=>x.f.put('staging-AccountDeletion',{pk:'BUSINESS_LIFECYCLE#MERCHANT#branch1',sk:'META',status:'PENDING'});await assert.rejects(x.api.merchantCancelUnassigned(v));assert.equal(x.f.get('staging-Holds',{orderId:'order1',sk:'MERCHANT_CANCELLATION'}),undefined);assert.equal(funds(x.f),before);});

test('delegated cancellation preserves owner proof, audits the operator, and rejects a revoked grant at commit',async()=>{
 const actor={kind:'MERCHANT_OPERATOR',subjectId:'manager1',ownerId:'owner1',branchId:'branch1',deviceId:'device1',sessionId:'session1'};
 const {exactCheck}=require('../dist/driverFinancialTransaction');
 const grantKey={pk:'OPERATIONAL_SETTINGS#MERCHANT_STAFF_PERMISSIONS',sk:'CURRENT'};
 for(const revoke of [true,false]){
  const x=await fixture(),before=funds(x.f);
  x.f.put('staging-PlatformStaff',{...grantKey,version:1});
  const service=createCustomerCancellation({...x.options,authenticate:async()=>actor,
   authorizeMerchantOperator:async()=>[exactCheck('staging-PlatformStaff',grantKey,x.f.get('staging-PlatformStaff',grantKey))]});
  await assert.rejects(service.merchantCancelUnassigned({...v,branchId:'another'}),/FORBIDDEN/);
  if(revoke){
   x.f.beforeCommit=()=>{x.f.get('staging-PlatformStaff',grantKey).version++;};
   await assert.rejects(service.merchantCancelUnassigned(v));
   assert.equal(x.f.get('WizzOrders',key).status,'preparing');
  }else{
   await service.merchantCancelUnassigned(v);
   const row=x.f.get('staging-Holds',{orderId:'order1',sk:'MERCHANT_CANCELLATION'});
   assert.equal(row.actorId,'manager1');
   assert.equal(row.merchantRetentionProof.ownerId,'owner1');
   assert.equal((await service.merchantCancelUnassigned(v)).replayed,true);
  }
  assert.equal(funds(x.f),before);
 }
});

test('assigned cancellation by delegated manager records the actor and releases collateral exactly once',async()=>{
 const x=await fixture(true),actor={kind:'MERCHANT_OPERATOR',subjectId:'manager1',ownerId:'owner1',branchId:'branch1',deviceId:'device1',sessionId:'session1'};
 const fields={branchId:'branch1',orderId:'order1',offerId:x.o.financialAcceptance.offerId,attempt:1,goodsRetainedByBranch:true,cashCollected:false};
 const options={...x.options,authenticate:async()=>actor,cancelActorKind:'MERCHANT_OPERATOR',reassignmentWindowSeconds:120,
  authorizeMerchantOperator:async()=>[{ConditionCheck:{TableName:'staging-AccountDeletion',Key:{pk:'ACCOUNT_LIFECYCLE#MERCHANT#manager1',sk:'META'},ConditionExpression:'attribute_not_exists(pk)'}}]};
 const before=funds(x.f);
 await assert.rejects(createStagingCodReassignment(options).cancelBeforePickup(fields),/CANCELLATION_REASON_REQUIRED/);
 assert.equal(funds(x.f),before);
 const service=createStagingCodReassignment({...options,
  merchantCancellation:{reason:v.reason,preparationState:'READY',idempotencyKey:v.idempotencyKey}});
 await service.cancelBeforePickup(fields);
 const row=x.f.get('staging-Holds',{orderId:'order1',sk:'MERCHANT_CANCELLATION'});
 assert.equal(row.actorId,'manager1');
 assert.equal(row.merchantRetentionProof.ownerId,'owner1');
 assert.equal(row.settlementStatus,'REVIEW');
 const after=funds(x.f);
 assert.equal((await service.cancelBeforePickup(fields)).replayed,true);
 assert.equal(funds(x.f),after);
});
