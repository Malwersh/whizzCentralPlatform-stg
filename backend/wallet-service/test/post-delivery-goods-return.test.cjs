'use strict';
const {randomUUID}=require('node:crypto');
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {TransactWriteCommand}=require('@aws-sdk/lib-dynamodb');
const ready=require('./helpers/full-cash-lifecycle-matrix-fixture.cjs');
const {seed}=require('./helpers/cashbox-accounting-251-seed.cjs');
const {createFullCashCompletion}=require('../dist/fullCashCompletion');
const {createOrderExceptionPolicy}=require('../dist/orderExceptionPolicy');
const {CASE_POLICY_PK,CASE_POLICY_DEFAULTS}=require('../dist/exceptionCasePolicy');
const {createOrderGoodsDiscountAllocation}=require('../dist/orderGoodsDiscountAllocation');
const {preparePostDeliveryGoodsReturn,createPostDeliveryGoodsReturns}=require('../dist/postDeliveryGoodsReturn');
const {createCustomerCashCase}=require('../dist/customerCashCase');
const {exactCheck}=require('../dist/driverFinancialTransaction');
const {fromWholeIqd:m}=require('../dist/money');
const goodsBudget=require('../../staff-service/goods-campaign-budget');

const H='staging-Holds',S='staging-PlatformStaff',owner='11111111-1111-4111-8111-111111111111';
const orderId='order1',branchId='branch1',caseId='COMPLAINT#order1',orderKey={PK:'ORDER#'+orderId,SK:'META'};
const planKey={orderId,sk:'POST_DELIVERY_GOODS_RETURN'},paidKey={orderId,sk:'POST_DELIVERY_UNIT_REFUNDS'};
const lines=[{lineId:'small',quantity:1},{lineId:'large',quantity:1}];
const device={kind:'MERCHANT_OPERATOR',subjectId:'cashier1',ownerId:owner,branchId,deviceId:'device1',sessionId:'session1'};

async function fixture(t,type='QUALITY',method='CUSTOMER_DIRECT',freeLarge=false){
 const before=process.env.POST_DELIVERY_GOODS_RETURNS_ENABLED;
 process.env.POST_DELIVERY_GOODS_RETURNS_ENABLED='true';
 t.after(()=>{if(before===undefined)delete process.env.POST_DELIVERY_GOODS_RETURNS_ENABLED;else process.env.POST_DELIVERY_GOODS_RETURNS_ENABLED=before;});
 const f=await ready({merchantGoodsDiscount:630,platformGoodsDiscount:420});
 const order=f.get('WizzOrders',orderKey);
 Object.assign(order,{userSub:'customer1',createdAt:new Date(f.time-600000).toISOString(),paymentMethod:'cash',status:'picked_up',orderStatus:'picked_up',
  items:[{lineId:'small',name:'بيتزا',size:'صغير',quantity:1},{lineId:'large',name:'بيتزا',size:'كبير',quantity:1}]});
 order.exceptionPolicy=createOrderExceptionPolicy(order.createdAt);
 order.commercialPricing.goodsDiscountAllocation=createOrderGoodsDiscountAllocation({
  orderId,goodsFingerprint:'a'.repeat(64),basis:'order',
  lines:[{lineId:'small',productId:'pizza',quantity:1,unitPrice:m(freeLarge?9450:6500)},{lineId:'large',productId:'pizza',quantity:1,unitPrice:m(freeLarge?1050:4000)}],
  weights:freeLarge?[{lineId:'large',unitWeightMinor:1050000}]:[{lineId:'small',unitWeightMinor:6500000},{lineId:'large',unitWeightMinor:4000000}],
  discount:m(1050),merchantShare:m(630),platformShare:m(420),
 });
 const exposureKey=goodsBudget.keyFor('budget-test');
 const budgetPin={policyId:'budget-test',policyVersion:1,branchId,campaignId:'offer',campaignVersion:2,
  merchantIqd:630,platformIqd:420};
 order.commercialPricing.funding={...order.commercialPricing.funding,campaignBudget:budgetPin};
 const commitment=f.get(H,{orderId,sk:'FULL_CASH_FUNDING_COMMITMENT'});
 commitment.campaignBudget=budgetPin;
 const budget=goodsBudget.initialize({id:'budget-test',version:1,branchId,campaignId:'offer',campaignVersion:2},
  {merchantIqd:200000,platformIqd:100000},new Date(f.time).toISOString());
 budget.merchant.reservedIqd=630;
 budget.platform.reservedIqd=420;
 f.put(S,budget);
 const staffKey={pk:'EMPLOYEE#'+owner,sk:'PROFILE'};
 f.put(S,{...staffKey,employeeId:owner,status:'ACTIVE',roles:['platform_manager'],scope:{allRegions:true},version:1,approvalLimit:100000});
 f.put(S,{pk:CASE_POLICY_PK,sk:'CURRENT',version:1,policyVersion:'cases-1',values:CASE_POLICY_DEFAULTS});
 seed(f,'CASH-NJF-01',owner,40000);
 await createFullCashCompletion({db:f.db,enabled:true,now:()=>f.time,authenticateDriver:async()=>({driverId:'driver1',subjectId:'driver1'})})
  .complete({orderId,cashCollected:true});
 assert.equal(goodsBudget.read(f.get(S,exposureKey),{branchId}).merchant.consumedIqd,630);
 const delivered=structuredClone(f.get('WizzOrders',orderKey));
 const complaint={orderId,sk:'CUSTOMER_POST_DELIVERY',kind:'CUSTOMER_POST_DELIVERY_CASE',type,caseId,branchId,version:1,state:'IN_REVIEW',ownerId:owner};
 const requestId=randomUUID();
 f.put(H,{...complaint,goodsReturn:{planRequestId:requestId}});
 const plan=preparePostDeliveryGoodsReturn(delivered,complaint,{returnMethod:method,lines,requestId},new Date(f.time).toISOString());
 await f.db.send(new TransactWriteCommand({TransactItems:plan.operations}));
 const guardKey={orderId,sk:'TEST_DEVICE_AUTH'};
 f.put(H,{...guardKey,version:1});
 const receive=(body,actor=device,authorized=true)=>createPostDeliveryGoodsReturns({db:f.db,now:()=>f.time+1000,
  authorize:async()=>({actor,guards:authorized?[exactCheck(H,guardKey,f.get(H,guardKey),['version'])]:[]})})('record_post_delivery_receipt',body);
 let staff={kind:'STAFF',subjectId:owner};
 const cash=createCustomerCashCase({db:f.db,now:()=>f.time+1000,authenticate:async()=>staff,
  authorizeStaff:async()=>[exactCheck(S,staffKey,f.get(S,staffKey),['version','status'])]});
 return {f,delivered,receive,cash,guardKey,setStaff:actor=>staff=actor};
}

const receipt=(version=1,items=[{lineId:'small',receivedQty:0,condition:'MISSING'},{lineId:'large',receivedQty:1,condition:'DAMAGED'}])=>
 ({orderId,branchId,caseId,expectedVersion:version,requestId:randomUUID(),items});
const cashInput=(action,expectedVersion,extra={})=>({action,expectedVersion,orderId,idempotencyKey:randomUUID(),reason:'سبب معتمد للاختبار',...extra});

test('partial variant receipt, stale device, revocation at commit and no delivered-order writes',async t=>{
 const {f,delivered,receive,guardKey}=await fixture(t);
 const body=receipt();
 await assert.rejects(receive(body,device,false),/POST_DELIVERY_RETURN_FORBIDDEN/);
 await assert.rejects(receive(body,{...device,branchId:'wrong'}),/POST_DELIVERY_RETURN_FORBIDDEN/);
 f.beforeCommit=()=>{f.get(H,guardKey).version++;};
 await assert.rejects(receive(body),/POST_DELIVERY_RETURN_CONFLICT/);
 const result=await receive(body);
 assert.equal(result.status,'PARTIALLY_RECEIVED');
 assert.deepEqual(result.lines.map(({lineId,receivedQty})=>[lineId,receivedQty]),[['small',0],['large',1]]);
 assert.equal(f.get(H,{orderId,sk:'POST_DELIVERY_GOODS_RECEIPT#'+body.requestId}).operatorId,'cashier1');
 assert.equal((await receive(body)).replayed,true);
 await assert.rejects(receive(receipt(),{...device,deviceId:'device2'}),/POST_DELIVERY_RETURN_CONFLICT/);
 const all=await receive(receipt(2,[{lineId:'small',receivedQty:1,condition:'SEALED_INTACT'}]));
 assert.equal(all.status,'RECEIVED');
 assert.ok(!f.get(H,{orderId:'POST_DELIVERY_RETURNS#'+branchId,sk:'ORDER#'+orderId}));
 assert.deepEqual(f.get('WizzOrders',orderKey),delivered);
 assert.ok(!f.get(H,paidKey));
});

test('cash reservation and accounting journal consume the confirmed shared-funded unit once',async t=>{
 const {f,cash,receive,setStaff}=await fixture(t);
 const refundId=randomUUID();
 const approval=version=>cashInput('APPROVE_GOODS_CASH_REFUND',version,{refundId,cashboxCode:'CASH-NJF-01',returnVersion:2,goodsLines:[lines[1]]});
 await assert.rejects(cash.execute(approval(0)),/REFUND_GOODS_RECEIPT_REQUIRED/);
 await receive(receipt());
 const approved=await cash.execute(approval(0));
 assert.equal(approved.refunds[0].amountIqd,3600);
 assert.equal(f.get(H,paidKey).refunds[0].status,'RESERVED');
 const other=cashInput('APPROVE_GOODS_CASH_REFUND',1,{refundId:randomUUID(),cashboxCode:'CASH-NJF-01',returnVersion:2,goodsLines:[lines[1]]});
 await assert.rejects(cash.execute(other),/POST_DELIVERY_RETURN_CONFLICT/);
 const execution=cashInput('EXECUTE_CUSTOMER_REFUND',1,{refundId,reference:'سند صرف نقدي',confirmPhysicalExecution:true});
 const paid=await cash.execute(execution);
 assert.equal(paid.refunds[0].status,'EXECUTED');
 assert.equal((await cash.execute(execution)).replayed,true);
 const units=f.get(H,paidKey).refunds[0];
 assert.equal(units.status,'PAID');
 assert.equal(units.merchantFundingReversedIqd,240);
 assert.equal(units.platformFundingReversedIqd,160);
 assert.equal(units.merchantReceivableDecreaseIqd,3760);
 const balances=goodsBudget.read(f.get(S,goodsBudget.keyFor('budget-test')),{branchId});
 assert.equal(balances.merchant.reversedIqd,240);
 assert.equal(balances.platform.reversedIqd,160);
 assert.equal(balances.merchant.availableIqd,199370);
 await assert.rejects(cash.execute({...other,expectedVersion:2}),/REFUND_GOODS_RECEIPT_REQUIRED/);
 setStaff({kind:'CUSTOMER',subjectId:'customer1'});
 await cash.execute(cashInput('ACKNOWLEDGE_CUSTOMER_REFUND',2,{refundId,confirmFullReceipt:true}));
 setStaff({kind:'STAFF',subjectId:owner});
 const reconciled=await cash.execute(cashInput('RECONCILE_CUSTOMER_REFUND',3,{refundId,reference:'مطابقة السند'}));
 assert.equal(reconciled.refunds[0].status,'RECONCILED');
});

test('complaint closure proves reconciled cash and documents every unit before merchant settlement',async t=>{
 const {verifyGoodsReturnClosure}=require('../../staff-service/close-goods-return-complaint');
 const {f,delivered,cash,receive,setStaff}=await fixture(t);
 await receive(receipt());
 const complaint={...f.get(H,{orderId,sk:'CUSTOMER_POST_DELIVERY'}),evidence:[{id:'evidence-one'}]};
 const refundId=randomUUID();
 await cash.execute(cashInput('APPROVE_GOODS_CASH_REFUND',0,{
  refundId,cashboxCode:'CASH-NJF-01',returnVersion:2,goodsLines:[lines[1]],
 }));
 const get=async(table,key)=>f.get(table,key)??null;
 const denied={lineId:'small',quantity:1,reason:'الصنف سليم لدى الزبون',evidenceId:'evidence-one'};
 const close=(deniedLines=[])=>verifyGoodsReturnClosure({get,order:delivered,complaint,deniedLines});
 await assert.rejects(close([denied]),/COMPLAINT_GOODS_RETURN_PROOF_REQUIRED/);
 await cash.execute(cashInput('EXECUTE_CUSTOMER_REFUND',1,{
  refundId,reference:'سند صرف نقدي',confirmPhysicalExecution:true,
 }));
 await assert.rejects(close([denied]),/COMPLAINT_GOODS_RETURN_PROOF_REQUIRED/);
 setStaff({kind:'CUSTOMER',subjectId:'customer1'});
 await cash.execute(cashInput('ACKNOWLEDGE_CUSTOMER_REFUND',2,{refundId,confirmFullReceipt:true}));
 setStaff({kind:'STAFF',subjectId:owner});
 await cash.execute(cashInput('RECONCILE_CUSTOMER_REFUND',3,{refundId,reference:'مطابقة السند'}));
 await assert.rejects(close(),/COMPLAINT_GOODS_RETURN_DECISION_REQUIRED/);
 await assert.rejects(close([{...denied,evidenceId:'unknown'}]),/COMPLAINT_GOODS_RETURN_DECISION_REQUIRED/);
 const closure=await close([denied]);
 assert.equal(closure.receipts[0].amountIqd,3600);
 assert.deepEqual(closure.deniedLines,[denied]);
 const cashBefore=structuredClone(f.get(H,{orderId,sk:'CUSTOMER_CASH_REVIEW'}));
 await f.db.send(new TransactWriteCommand({TransactItems:[...closure.guards,...closure.writes]}));
 assert.deepEqual(f.get(H,{orderId,sk:'CUSTOMER_CASH_REVIEW'}),cashBefore);
 assert.ok(!f.get(H,{orderId:'POST_DELIVERY_RETURNS#'+branchId,sk:'ORDER#'+orderId}));
});

test('a documented missing item has no branch receipt and uses the same cash reservation',async t=>{
 const {f,cash,receive}=await fixture(t,'MISSING_ITEMS','NO_PHYSICAL_RETURN');
 assert.equal(f.get(H,planKey).status,'NO_PHYSICAL_RETURN_REQUIRED');
 assert.ok(!f.get(H,{orderId:'POST_DELIVERY_RETURNS#'+branchId,sk:'ORDER#'+orderId}));
 await assert.rejects(receive(receipt()),/POST_DELIVERY_RETURN_CONFLICT/);
 const request=cashInput('APPROVE_GOODS_CASH_REFUND',0,{refundId:randomUUID(),cashboxCode:'CASH-NJF-01',returnVersion:1,goodsLines:[lines[1]]});
 assert.equal((await cash.execute(request)).refunds[0].amountIqd,3600);
 await assert.rejects(cash.execute({...request,expectedVersion:1,idempotencyKey:randomUUID(),refundId:randomUUID()}),/POST_DELIVERY_RETURN_CONFLICT/);
});

test('lists 101 pending returns using a cursor bound to the authorized branch',async()=>{
 const pointers=Array.from({length:101},(_,index)=>{
  const targetOrderId='order-'+String(index+1).padStart(3,'0');
  return {orderId:'POST_DELIVERY_RETURNS#'+branchId,sk:'ORDER#'+targetOrderId,
   branchId,targetOrderId,kind:'POST_DELIVERY_RETURN_POINTER'};
 });
 let calls=0,revoked=false;
 const db={send:async command=>{
  calls++;
  const input=command.input;
  assert.equal(input.TableName,H);
  assert.equal(input.ConsistentRead,true);
  assert.equal(input.ExpressionAttributeValues[':branch'],'POST_DELIVERY_RETURNS#'+branchId);
  assert.equal(input.Limit,100);
  if(input.ExclusiveStartKey){
   assert.deepEqual(input.ExclusiveStartKey,{orderId:'POST_DELIVERY_RETURNS#'+branchId,sk:'ORDER#order-100'});
   return {Items:pointers.slice(100)};
  }
  return {Items:pointers.slice(0,100),LastEvaluatedKey:{orderId:pointers[99].orderId,sk:pointers[99].sk}};
 }};
 const authorized=()=>createPostDeliveryGoodsReturns({
  db,authorize:async()=>({actor:device,guards:revoked&&calls>=3?[]:[{}]}),
 });
 const first=await authorized()('list_post_delivery_returns',{branchId});
 const next=await authorized()('list_post_delivery_returns',{branchId,after:first.after});
 assert.equal(first.items.length,100);
 assert.equal(next.items.length,1);
 assert.equal(next.after,null);
 assert.equal(new Set([...first.items,...next.items].map(item=>item.targetOrderId)).size,101);
 await assert.rejects(authorized()('list_post_delivery_returns',{branchId:'another',after:first.after}),/POST_DELIVERY_RETURN_FORBIDDEN/);
 assert.equal(calls,2);
 revoked=true;
 await assert.rejects(authorized()('list_post_delivery_returns',{branchId}),/POST_DELIVERY_RETURN_FORBIDDEN/);
});

test('confirmed free unit cannot create a cash approval or reverse funding through cash',async t=>{
 const {f,cash,receive}=await fixture(t,'QUALITY','CUSTOMER_DIRECT',true);
 await receive(receipt());
 const budgetKey=goodsBudget.keyFor('budget-test');
 const before=structuredClone(f.get(S,budgetKey));
 await assert.rejects(cash.execute(cashInput('APPROVE_GOODS_CASH_REFUND',0,{
  refundId:randomUUID(),cashboxCode:'CASH-NJF-01',returnVersion:2,goodsLines:[lines[1]],
 })),/GOODS_RETURN_REQUIRES_NON_CASH_CORRECTION/);
 assert.equal(f.get(H,paidKey),undefined);
 assert.equal(f.get(H,{orderId,sk:'CUSTOMER_CASH_REVIEW'}),undefined);
 assert.deepEqual(f.get(S,budgetKey),before);
 assert.equal(f.get(H,planKey).status,'PARTIALLY_RECEIVED');
});
