'use strict';
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {test}=require('node:test');
const {GetCommand,TransactWriteCommand}=require('@aws-sdk/lib-dynamodb');
const ready=require('./helpers/full-cash-lifecycle-matrix-fixture.cjs');
const {createFullCashCompletion}=require('../dist/fullCashCompletion');
const {createCustomerCashCase}=require('../dist/customerCashCase');
const {preparePostDeliveryGoodsReturn,createPostDeliveryGoodsReturns}=require('../dist/postDeliveryGoodsReturn');
const {createOrderExceptionPolicy}=require('../dist/orderExceptionPolicy');
const {CASE_POLICY_PK,CASE_POLICY_DEFAULTS}=require('../dist/exceptionCasePolicy');
const {createOrderGoodsDiscountAllocation}=require('../dist/orderGoodsDiscountAllocation');
const {createMerchantSettlementBatchService}=require('../dist/merchantSettlementBatch');
const {createMerchantSettlementPreviewReader}=require('../dist/merchantSettlementPreview');
const {createMerchantPayoutService,verifyMerchantPayoutJournal}=require('../dist/merchantPayout');
const {reserveMerchantCorrections}=require('../dist/merchantCorrectionOffsets');
const {quoteHash}=require('../dist/deliveryQuoteRecord');
const {fromWholeIqd:m}=require('../dist/money');
const {exactCheck}=require('../dist/driverFinancialTransaction');
const {route}=require('../../staff-service/merchant-corrections');
const {createCustomerOrderComplaints,KEY}=require('../../staff-service/customer-order-complaints');
const {data:readCompanySources}=require('../../staff-service/company-accounts');
const {extract:readCompanyJournals}=require('../../staff-service/company-accounting');
const goodsBudget=require('../../staff-service/goods-campaign-budget');
const {seed}=require('./helpers/cashbox-accounting-251-seed.cjs');

for(const {shared,timing,mixed=false,free=false,merchantGift=false} of [
 {shared:false,timing:'after payout'},
 {shared:true,timing:'after payout'},
 {shared:true,timing:'before payout'},
 {shared:true,timing:'across payout'},
 {shared:true,timing:'before payout',mixed:true},
 {shared:true,timing:'before payout',free:true},
 {shared:false,timing:'before payout',free:true},
 {shared:false,timing:'before payout',free:true,merchantGift:true},
]){
test(`platform manager posts a ${shared?'shared':'merchant'} funded cash refund correction ${timing}${merchantGift?' for the checkout gift':mixed?' with paid and free units':free?' with no cash movement':''}`,async t=>{
 const merchantShare=shared?630:1050,platformShare=shared?420:0;
 const merchantReversal=free?merchantShare:mixed?630:shared?240:400,platformReversal=free?platformShare:mixed?420:shared?160:0;
 const refundAmount=free?0:mixed?4725:3600;
 const correctionAmount=refundAmount+platformReversal;
 const secondLine=merchantGift?'GIFT#first':'second';
 const returnedLines=[{lineId:secondLine,quantity:1},...(mixed?[{lineId:'first',quantity:1}]:[])];
 const main='11111111-1111-4111-8111-111111111111';
 const env={
  PLATFORM_ENVIRONMENT:'staging',ENVIRONMENT:'staging',PLATFORM_WRITE_MODE:'DIRECT',
  PLATFORM_DIRECT_OPERATOR_IDS:main,OFFERS_POST_PAYOUT_GOODS_REFUND_ENABLED:'true',
  POST_DELIVERY_GOODS_RETURNS_ENABLED:'true',
 };
 const previous=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
 Object.assign(process.env,env);
 t.after(()=>{
  for(const [key,value] of Object.entries(previous)){
   if(value===undefined)delete process.env[key];
   else process.env[key]=value;
  }
 });
 const f=await ready({merchantGoodsDiscount:merchantShare,platformGoodsDiscount:platformShare}),orderId='order1',branchId='branch1',owner='owner1';
 const P='staging-MerchantPlatform',S='staging-PlatformStaff',H='staging-Holds';
 const order=()=>f.get('WizzOrders',{PK:'ORDER#'+orderId,SK:'META'});
 Object.assign(order(),{userSub:'customer1',createdAt:new Date(f.time-600000).toISOString(),paymentMethod:'cash',status:'picked_up',orderStatus:'picked_up',
  items:[{lineId:'first',name:'الصنف الأول',quantity:mixed?2:1},{lineId:secondLine,name:'الصنف الثاني',quantity:1}]});
 if(merchantGift){
  const line=order().items[1];
  order().items[0].itemId='first';
  Object.assign(line,{itemId:'first',skuId:'first',benefitKind:'MERCHANT_GIFT',unitPrice:0,netMinor:0,referenceMinor:1050000});
  order().commercialPricing.merchantGift={discountId:'offer',line:structuredClone(line)};
 }
 order().exceptionPolicy=createOrderExceptionPolicy(order().createdAt);
 const goodsDiscountAllocation=createOrderGoodsDiscountAllocation({
  orderId,goodsFingerprint:'a'.repeat(64),basis:'order',
  lines:[{productId:'first',quantity:mixed?2:1,unitPrice:m(free?9450:mixed?4725:6500)},{productId:merchantGift?'first':'second',lineId:secondLine,quantity:1,unitPrice:m((mixed||free)?1050:4000)}],
  weights:(mixed||free)?[{lineId:secondLine,unitWeightMinor:1050000}]:[{lineId:'first',unitWeightMinor:6500000},{lineId:secondLine,unitWeightMinor:4000000}],
  discount:m(1050),merchantShare:m(merchantShare),platformShare:m(platformShare)
 });
 order().commercialPricing.goodsDiscountAllocation=goodsDiscountAllocation;
 const scope=shared?{policyId:'free-return-budget',policyVersion:1,branchId,campaignId:'offer',campaignVersion:2}:
  goodsBudget.selfScope(branchId,'offer');
 const budgetTable=shared?S:P,budgetKey=goodsBudget.keyFor(scope.policyId);
 if(free){
  const pin={...scope,merchantIqd:merchantShare,platformIqd:platformShare};
  order().commercialPricing.funding={...order().commercialPricing.funding,campaignBudget:pin};
  f.get(H,{orderId,sk:'FULL_CASH_FUNDING_COMMITMENT'}).campaignBudget=pin;
  const balance=goodsBudget.initialize({...scope,id:pin.policyId,version:pin.policyVersion},
   {merchantIqd:2000,platformIqd:shared?2000:0},new Date(f.time).toISOString());
  balance.merchant.reservedIqd=merchantShare;
  balance.platform.reservedIqd=platformShare;
  f.put(budgetTable,balance);
 }
 f.put(S,{pk:'EMPLOYEE#'+main,sk:'PROFILE',employeeId:main,status:'ACTIVE',
  roles:['platform_manager'],scope:{allRegions:true},version:1,approvalLimit:100000});
 f.put(S,{pk:CASE_POLICY_PK,sk:'CURRENT',version:1,policyVersion:'cases-1',values:CASE_POLICY_DEFAULTS});
 seed(f,'CASH-NJF-01',main,40000);
 seed(f,'CASH-DESK-01',main,40000);
 const db={async send(command){
  if(command.constructor.name==='QueryCommand'){
   const values=command.input.ExpressionAttributeValues,pk=values[':pk']??values[':p'],prefix=values[':prefix']??values[':s'];
   return {Items:[...f.rows.values()].filter(row=>row.pk===pk&&row.sk.startsWith(prefix)).map(row=>structuredClone(row))};
  }
  if(command.constructor.name==='GetCommand')return f.db.send(new GetCommand(command.input));
  if(command.constructor.name==='TransactWriteCommand')return f.db.send(new TransactWriteCommand(command.input));
  throw Error('Unexpected storage operation '+command.constructor.name);
 }};
 const completion=createFullCashCompletion({db,enabled:true,now:()=>f.time,authenticateDriver:async()=>({driverId:'driver1',subjectId:'driver1'})});
 await completion.complete({orderId,cashCollected:true});
 const schedule={schemaVersion:1,version:1,frequency:'WEEKLY',anchorLocalDate:'2026-10-01',timezone:'Asia/Baghdad'};
 const scheduleKey={pk:'BRANCH#'+branchId,sk:'SETTLEMENT_SCHEDULE#CURRENT'};
 f.put(P,{...scheduleKey,enabled:true,version:1,schedule});
 const at=order().deliveredAt;
 const now=()=>Date.parse(at)+14*24*60*60*1000;
 const authorityKey={pk:'EMPLOYEE#'+main,sk:'PROFILE'};
 const authorizeBranch=async()=>({actorId:main,branchId,guards:[exactCheck(S,authorityKey,f.get(S,authorityKey))]});
 const batches=createMerchantSettlementBatchService({db,authorizeBranch,readSchedule:async()=>({schedule,guard:exactCheck(P,scheduleKey,f.get(P,scheduleKey))}),now});
 const previews=createMerchantSettlementPreviewReader({db,authorizeBranch,readSchedule:async()=>schedule});
 const selection={branchId,orderIds:[orderId],at};
 const payMerchant=async()=>{
  const batch=await batches.create({...selection,requestId:randomUUID(),previewId:(await previews.preview(selection)).previewId});
  const header=batch.header;
  const approval={schemaVersion:1,kind:'MERCHANT_STATEMENT_APPROVAL',branchId,batchId:header.batchId,batchDigest:header.batchDigest,status:'APPROVED_NOT_PAID',
   approvalPolicy:'SINGLE_ADMIN',approvedBy:main,approvedAt:new Date(now()).toISOString(),payoutAuthorized:false,walletMutationPerformed:false,retentionClass:'FINANCIAL_SETTLEMENT'};
  f.put(P,{pk:'MERCHANT_SETTLEMENT#'+branchId,sk:'APPROVAL#'+header.batchId,...approval,digest:quoteHash(approval)});
  let payoutActor=owner;
  const payout=createMerchantPayoutService({db,now,authorize:async()=>({actorId:payoutActor,owner:payoutActor===owner,guards:[]}),
   readBatch:()=>batches.read({branchId,batchId:header.batchId}),listBatches:()=>batches.list({branchId,limit:20})});
  let row=(await payout.act({action:'REQUEST_PAYOUT',branchId,batchId:header.batchId,batchDigest:header.batchDigest,method:'CASH',requestId:randomUUID()})).payout;
  const step=async(action,extra={})=>{
   row=(await payout.act({action,branchId,payoutId:row.payoutId,version:row.version,requestId:randomUUID(),...extra})).payout;
  };
  payoutActor=main;await step('APPROVE_PAYOUT');await step('BEGIN_PAYOUT');
  await step('RECORD_PAYOUT_EXECUTION',{cashboxId:'CASH-DESK-01',actualAmount:row.amount.minorAmount/1000,destinationConfirmed:true});
  payoutActor=owner;await step('ACK_PAYOUT_RECEIPT',{accepted:true,receivedAmount:row.amount.minorAmount/1000});
  payoutActor=main;await step('RECONCILE_PAYOUT');
   const payable=f.get(H,{orderId,sk:'MERCHANT_PAYABLE'});
   assert.equal(payable.status,'PAID');
   verifyMerchantPayoutJournal(f.get(P,{pk:'MERCHANT_PAYOUT_PAID#'+row.payoutId,sk:'META'}),branchId,payable);
   return row;
 };
 if(timing==='after payout')await payMerchant();
 const original=structuredClone(f.get(H,{orderId,sk:'MERCHANT_PAYABLE'}));
 let actor={kind:'CUSTOMER',subjectId:'customer1'};
 const cashCase=()=>f.get(H,{orderId,sk:'CUSTOMER_CASH_REVIEW'});
 const cash=createCustomerCashCase({db,now,authenticate:async()=>actor,authorizeStaff:async()=>{
  const key={pk:'EMPLOYEE#'+main,sk:'PROFILE'};return [exactCheck(S,key,f.get(S,key))];
 }});
 const cashAct=(action,more={})=>cash.execute({action,orderId,expectedVersion:cashCase()?.version??0,idempotencyKey:randomUUID(),reason:'مراجعة سند رد طلب مكتمل',...more});
 if(!free)await cashAct('REPORT_CASH_PAYMENT',{reportedPaidIqd:11950,confirmActualPayment:true});
 const complaints=createCustomerOrderComplaints({db,now:()=>Date.parse(at)+60000,authenticate:async()=>actor,
  authorizeStaff:async()=>({guard:exactCheck(S,authorityKey,f.get(S,authorityKey)),employee:f.get(S,authorityKey)}),
  policy:async()=>({snapshot:{values:CASE_POLICY_DEFAULTS},condition:exactCheck(S,{pk:CASE_POLICY_PK,sk:'CURRENT'},f.get(S,{pk:CASE_POLICY_PK,sk:'CURRENT'}))}),
  phase:(_policy,priority,startedAt)=>({priority,startedAt}),
  verifyVoucher:async()=>({guards:[]}),
  index:async item=>({Put:{TableName:'staging-WalletLifecycle',Item:{operationId:'EXCEPTION_CASE#'+item.caseId,...item}}}),
  prepareGoodsReturn:(source,row,input,when)=>preparePostDeliveryGoodsReturn(source,row,input,when),
 });
 const complaintAct=(action,extra={})=>({orderId,action,requestId:randomUUID(),
  expectedVersion:f.get(H,{orderId,sk:KEY})?.version??0,...extra});
 const refundId=randomUUID();
 let returnCaseId;
 if(shared||free){
  const customerId=order().userId??order().userSub;
  f.put('WizzUser_users_staging',{userId:customerId,cognitoSub:order().userSub,isActive:true});
  const {caseId}=await complaints.execute(complaintAct('OPEN',{type:'QUALITY',reason:'مشكلة في الصنف الثاني في الطلب'}));
  returnCaseId=caseId;
  actor={kind:'STAFF',subjectId:main};
  await complaints.execute(complaintAct('CLAIM',{reason:'مراجعة المرتجع من الفرع الأصلي'}));
  const lines=returnedLines;
  await complaints.execute(complaintAct('PLAN_GOODS_RETURN',{returnMethod:'CUSTOMER_DIRECT',lines,
   evidenceIds:[f.get(H,{orderId,sk:KEY}).evidence[0].id],reason:'إقرار إرجاع الصنف الثاني إلى الفرع'}));
  const device={kind:'MERCHANT_OPERATOR',subjectId:'cashier1',ownerId:owner,branchId,deviceId:'device1',sessionId:'session1'};
  const receipts=createPostDeliveryGoodsReturns({db,now,authorize:async()=>({actor:device,
   guards:[exactCheck(S,authorityKey,f.get(S,authorityKey))]})});
  const receipt=await receipts('record_post_delivery_receipt',{orderId,branchId,caseId,expectedVersion:1,
   requestId:randomUUID(),items:returnedLines.map(({lineId,quantity})=>({lineId,receivedQty:quantity,condition:'DAMAGED'}))});
  assert.equal(receipt.status,'RECEIVED');
  if(merchantGift)assert.match(receipt.lines[0].name,/هدية/);
  if(!free)await cashAct('APPROVE_GOODS_CASH_REFUND',{refundId,cashboxCode:'CASH-NJF-01',returnVersion:2,goodsLines:lines});
 }else{
  actor={kind:'STAFF',subjectId:main};
  // Preserve coverage of a historical disbursement recorded before the intake guard.
  delete order().commercialPricing.goodsDiscountAllocation;
  await cashAct('APPROVE_CUSTOMER_REFUND',{refundId,amountIqd:3600,sourceKind:'COMPANY_CASHBOX',cashboxCode:'CASH-NJF-01'});
 }
 if(!free){
 await cashAct('EXECUTE_CUSTOMER_REFUND',{refundId,reference:'قيد رد النقد المنفذ فعليًا',confirmPhysicalExecution:true});
 if(!shared)order().commercialPricing.goodsDiscountAllocation=goodsDiscountAllocation;
 actor={kind:'CUSTOMER',subjectId:'customer1'};await cashAct('ACKNOWLEDGE_CUSTOMER_REFUND',{refundId,confirmFullReceipt:true});
 actor={kind:'STAFF',subjectId:main};await cashAct('RECONCILE_CUSTOMER_REFUND',{refundId,reference:'مطابقة إقرار الزبون وسند الصندوق'});
 if(shared){
  const before=structuredClone(f.get(H,{orderId,sk:'MERCHANT_PAYABLE'}));
  const close=complaintAct('CLOSE_GOODS_RETURN',{reason:'اكتملت مطابقة رد النقد عن الوحدة المستردة',deniedLines:[]});
  assert.equal((await complaints.execute(close)).status,'CLOSED');
  assert.equal((await complaints.execute(close)).replayed,true);
  assert.deepEqual(f.get(H,{orderId,sk:'MERCHANT_PAYABLE'}),before);
  actor={kind:'CUSTOMER',subjectId:'customer1'};
  const publicCase=await complaints.execute({orderId,action:'READ'});
  assert.equal(publicCase.cashRefundPerformed,true);
  assert.equal(publicCase.status,'CLOSED');
  actor={kind:'STAFF',subjectId:main};
 }
 }
 const correct=(employeeId,value)=>route({db},{staff:{employeeId,authTime:Math.floor(Date.now()/1000),mfaEnrolled:true}},'POST',{...value,branchId,requestId:randomUUID()});
 const request={action:free?'REQUEST_FREE_GOODS_RETURN_CORRECTION':'REQUEST_GOODS_REFUND_CORRECTION',
  ...(free?{caseId:returnCaseId}:{}),orderId,refundId,acceptedLines:returnedLines,
  reference:'RETURN-ONLY-SECOND',reason:'إرجاع الصنف الثاني بعد التسوية'};
 if(free){
  await assert.rejects(correct(main,{...request,caseId:'wrong-case'}),/GOODS_UNIT_REFUND_REVIEW_REQUIRED/);
 }
 const proposed=await correct(main,request);
 if(free)await assert.rejects(correct(main,{...request,refundId:randomUUID()}),/GOODS_UNIT_REFUND_PENDING/);
 assert.equal(proposed.correction.amountIqd,correctionAmount);
 if(timing==='across payout'){
  const payment=await payMerchant();
  assert.equal(payment.correctionSettlement?.debtIqd??0,0);
  assert.equal(payment.amount.minorAmount/1000,original.amount);
 }
 const payableBeforeApproval=structuredClone(f.get(H,{orderId,sk:'MERCHANT_PAYABLE'}));
 const decision=await correct(main,{action:'APPROVE_SETTLEMENT_CORRECTION',correctionId:proposed.correction.correctionId,version:1,reason:'تصحيح مالي بعد مراجعة إثبات الصنف'});
 assert.equal(decision.correction.status,'POSTED');
 assert.equal(decision.correction.goodsRefund.customerRefundIqd,refundAmount);
 assert.equal(decision.correction.goodsRefund.merchantFundingReversedIqd,merchantReversal);
 assert.equal(decision.correction.goodsRefund.platformFundingReversedIqd,platformReversal);
 assert.deepEqual(f.get(H,{orderId,sk:'MERCHANT_PAYABLE'}),payableBeforeApproval);
 if(free){
  assert.equal(cashCase(),undefined);
  assert.equal(decision.correction.cashMovement,null);
  const updated=f.get(budgetTable,budgetKey);
  assert.equal(updated.merchant.reversedIqd,merchantReversal);
  assert.equal(updated.platform.reversedIqd,platformReversal);
  assert.equal(updated.merchant.consumedIqd,merchantShare);
  await assert.rejects(correct(main,request),/GOODS_UNIT_REFUND_ALREADY_CORRECTED/);
  await assert.rejects(correct(main,{...request,refundId:randomUUID()}),/GOODS_UNIT_REFUND_REVIEW_REQUIRED/);
  assert.deepEqual(f.get(budgetTable,budgetKey),updated);
  const close=complaintAct('CLOSE_GOODS_RETURN',{reason:'تم توثيق استلام الوحدة المجانية',deniedLines:[]});
  assert.equal((await complaints.execute(close)).status,'CLOSED');
  assert.equal((await complaints.execute(close)).replayed,true);
  assert.equal((await complaints.execute({orderId,action:'READ'})).cashRefundPerformed,false);
  if(merchantGift){
   const {calculateOrderGoodsDiscountRefund}=require('../dist/orderGoodsDiscountRefund');
   const paid=calculateOrderGoodsDiscountRefund({orderId,allocation:goodsDiscountAllocation,collectedGoods:m(9450),
    acceptedReturn:[{lineId:'first',quantity:1}],resolvedUnits:[{lineId:secondLine,firstUnit:1,quantity:1}],
    alreadyRefunded:[]});
   assert.equal(paid.customerRefundIqd,9450);
   assert.equal(paid.merchantFundingReversedIqd,0);
  }
 }
 if(timing==='before payout'){
  const payment=await payMerchant();
  assert.equal(payment.correctionSettlement?.debtIqd??0,correctionAmount);
  assert.equal(payment.amount.minorAmount/1000,original.amount-correctionAmount);
  const position=f.get(P,{pk:'MERCHANT_CORRECTIONS#'+branchId,sk:'POSITION'});
  assert.equal(position?.debtRecoveredIqd??0,correctionAmount);
  const store=f.get(P,{pk:'MERCHANT_CORRECTIONS#'+branchId,sk:'REQUEST#'+decision.correction.correctionId});
  assert.equal(store.settledIqd??0,correctionAmount);
  const ownerReport=await route({db},{owner:{subjectId:owner,revalidate:async()=>{}}},'GET',
   {view:'settlement-corrections',branchId,orderId});
  const reported=ownerReport.items.find(row=>row.correctionId===store.correctionId);
  assert.ok(reported);
  if(correctionAmount>0){
   assert.equal(reported.lastSettlementBatchId,payment.batchId);
   assert.equal(reported.lastSettlementPayoutId,payment.payoutId);
  }else{
   assert.equal(reported.lastSettlementBatchId,undefined);
  }

  await assert.rejects(correct(main,request),
  /GOODS_UNIT_REFUND_ALREADY_CORRECTED/);
 }else{
  const next=await reserveMerchantCorrections(db,{branchId,ownerId:owner,payoutId:'next-payout',baseIqd:8000,at:new Date(now()).toISOString()});
  assert.equal(next.snapshot.debtIqd,correctionAmount);
  assert.equal(next.amountIqd,8000-correctionAmount);
 }

 const newJournal=f.get(P,{pk:'MERCHANT_CORRECTIONS#'+branchId,sk:'JOURNAL#'+decision.correction.correctionId});
 if(!correctionAmount){assert.equal(newJournal,undefined);return;}
 assert.equal(newJournal.actorId,main);
 const companySources=await readCompanySources({table:S,db:{async send(command){
  if(command.input.TableName!==P)return {Items:[]};
  const projection=Object.values(command.input.ExpressionAttributeNames);
  return {Items:[Object.fromEntries(Object.entries(newJournal).filter(([field])=>projection.includes(field)))]};
 }}});
 const company=readCompanyJournals(companySources.platform,companySources.holds,companySources.documents);
 assert.deepEqual(company.issues,[]);
 assert.equal(company.journals.length,1);
 assert.equal(company.journals[0].debitMinor,correctionAmount*1000);
 assert.equal(company.journals[0].creditMinor,correctionAmount*1000);
 assert.equal(company.journals[0].lines.find(line=>line.account==='PLATFORM_GOODS_PROMOTION_EXPENSE')?.amountMinor??0,platformReversal*1000);
});
}
