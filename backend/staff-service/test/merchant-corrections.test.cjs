'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),crypto=require('node:crypto');
const uuid=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),P='staging-MerchantPlatform',B='WhizzMerchants_Businesses',H='staging-Holds';
function fixture(){
 const rows=new Map(),writes=[],commands={};for(const n of ['GetCommand','QueryCommand','TransactWriteCommand'])commands[n]=class{constructor(input){this.kind=n;this.input=input;}};
 const key=(t,k)=>t+'|'+JSON.stringify(Object.fromEntries(Object.entries(k).sort())),put=(t,r)=>rows.set(key(t,r.businessId&&!r.pk&&!r.orderId?{businessId:r.businessId}:r.orderId&&!r.pk?{orderId:r.orderId,sk:r.sk}:{pk:r.pk,sk:r.sk}),structuredClone(r));
 let approve=true,permission=true,conflict=false,lose=false,readHook=null,transactionHook=null,actor='staff',goodsEvidence=null,enableGoods=false;
 const branch={businessId:'branch',ownerId:'owner',cognitoUserId:'owner',status:'approved',version:1};put(B,branch);
 put(H,{orderId:'order',sk:'MERCHANT_PAYABLE',status:'PAID',branchId:'branch',amount:10000,paidPayoutId:'payout',settlementBatchId:'batch'});
 put(P,{pk:'MERCHANT_PAYOUT_PAID#payout',sk:'META',ownerId:'owner',status:'PAID',branchId:'branch',version:1});
 const employee={pk:'EMPLOYEE#staff',sk:'PROFILE',employeeId:'staff',approvalLimit:10000};put('staging-PlatformStaff',employee);
 const db={send:async c=>{const q=c.input;
  if(c.kind==='GetCommand'){if(readHook)readHook(q);return {Item:structuredClone(rows.get(key(q.TableName,q.Key)))}}
  if(c.kind==='QueryCommand')return {Items:[...rows.values()].filter(r=>r.pk===q.ExpressionAttributeValues[':p']&&r.sk.startsWith('REQUEST#')).map(r=>structuredClone(r))};
  if(transactionHook){const callback=transactionHook;transactionHook=null;callback();}
  if(conflict)throw Object.assign(Error('race'),{name:'TransactionCanceledException'});
  // Compare every declared field/version before applying any write.
  for(const o of q.TransactItems){const x=o.ConditionCheck||o.Put;if(!x)continue;const k=o.Put?{pk:x.Item.pk,sk:x.Item.sk}:x.Key,old=rows.get(key(x.TableName,k));
   if(x.ConditionExpression==='attribute_not_exists(pk)'&&old)throw Object.assign(Error('conflict'),{name:'TransactionCanceledException'});
   if(o.Put&&x.ExpressionAttributeValues?.[':v']!==undefined&&old?.version!==x.ExpressionAttributeValues[':v'])throw Object.assign(Error('conflict'),{name:'TransactionCanceledException'});
   if(o.ConditionCheck&&x.ExpressionAttributeNames)for(const [alias,field]of Object.entries(x.ExpressionAttributeNames)){if(!alias.startsWith('#f'))continue;const want=x.ExpressionAttributeValues?.[':v'+alias.slice(2)];if(JSON.stringify(old?.[field])!==JSON.stringify(want))throw Object.assign(Error('conflict'),{name:'TransactionCanceledException'});}
  }
  writes.push(structuredClone(q));for(const o of q.TransactItems)if(o.Put)put(o.Put.TableName,o.Put.Item);
  if(lose){lose=false;throw Error('response lost');}return {};
 }};
 const runtime={readMerchantAccrualEvidence:async(db,branchId,orderId)=>{assert.equal(branchId,'branch');assert.equal(orderId,'order');return structuredClone(goodsEvidence);},createMerchantSettlementAuthority:()=>async()=>{if(!permission)throw Error('SETTLEMENT_PERMISSION_REQUIRED');return {actorId:actor,guards:[{ConditionCheck:{TableName:'staging-PlatformStaff',Key:{pk:'EMPLOYEE#'+actor,sk:'PROFILE'},ConditionExpression:'employeeId=:id',ExpressionAttributeValues:{':id':actor}}}]}},verifyMerchantPayoutJournal:(j,b,p)=>{if(!j||j.status!=='PAID'||j.branchId!==b||p.status!=='PAID')throw Error('PAYOUT_PAID_PROOF_INVALID');}};
 const box={module:{exports:{}},require:n=>n==='@aws-sdk/lib-dynamodb'?commands:n==='./settlement-runtime'?runtime:n==='./catalog'?{allowed:()=>approve}:n==='./merchant-goods-refund'?{...require('../merchant-goods-refund'),enabled:()=>enableGoods}:require(n),Buffer,Date};vm.runInNewContext(fs.readFileSync('backend/staff-service/merchant-corrections.js','utf8'),box);
 const principal={staff:{employeeId:'staff'}},call=(input,method='POST',p=principal)=>box.module.exports.route({db},p,method,input);
 const request=(n=1,patch={})=>({action:'REQUEST_SETTLEMENT_CORRECTION',branchId:'branch',requestId:uuid(n),orderId:'order',direction:'DEBIT',amountIqd:6000,reference:'CASE-1',reason:'تصحيح موثق للاختبار',...patch});
 const decision=(n=1,req=2,patch={})=>({action:'APPROVE_SETTLEMENT_CORRECTION',branchId:'branch',requestId:uuid(req),correctionId:uuid(n),version:1,reason:'تم تدقيق الإثبات',...patch});
 return {rows,writes,db,put,key,call,request,decision,api:box.module.exports,principal,asReviewer:()=>{actor='reviewer';put('staging-PlatformStaff',{pk:'EMPLOYEE#reviewer',sk:'PROFILE',employeeId:'reviewer',approvalLimit:10000});},goodsEvidence:value=>{goodsEvidence=value;enableGoods=true;},disableGoods:()=>enableGoods=false,revoke:()=>permission=false,noApprove:()=>approve=false,conflict:()=>conflict=true,lose:()=>lose=true,hook:f=>readHook=f,beforeTransaction:callback=>transactionHook=callback};
}
test('request preserves paid source; approval posts separate balanced debt journal and position',async()=>{
 const f=fixture(),original=[...f.rows.entries()].filter(([k])=>k.startsWith(H));await f.call(f.request());assert.equal(f.writes[0].TransactItems.some(o=>o.Update),false);
 const r=await f.call(f.decision());assert.equal(r.correction.status,'POSTED');assert.equal(r.payoutPerformed,false);
 const j=[...f.rows.values()].find(r=>r.kind==='MERCHANT_POST_PAYOUT_CORRECTION_JOURNAL');assert.equal(j.debitIqd,j.creditIqd);assert.equal(j.direction,'DEBIT');
 const p=[...f.rows.values()].find(r=>r.kind==='MERCHANT_CORRECTION_POSITION');assert.equal(p.debtIqd,6000);assert.deepEqual([...f.rows.entries()].filter(([k])=>k.startsWith(H)),original);
 assert.ok(f.writes.every(q=>q.TransactItems.every(o=>!['staging-Wallets','staging-LedgerEntries'].includes((o.Put||o.Update||o.ConditionCheck)?.TableName))));
});
test('credit is an independent payable position, never a second original payout',async()=>{const f=fixture();await f.call(f.request(1,{direction:'CREDIT'}));await f.call(f.decision());assert.equal([...f.rows.values()].find(r=>r.kind==='MERCHANT_CORRECTION_POSITION').creditIqd,6000);});
test('retry and lost response do not duplicate journal or totals; changed request id content conflicts',async()=>{const f=fixture();await f.call(f.request());f.lose();await f.call(f.decision());const r=await f.call(f.decision());assert.equal(r.replayed,true);assert.equal([...f.rows.values()].filter(r=>r.kind==='MERCHANT_POST_PAYOUT_CORRECTION_JOURNAL').length,1);await assert.rejects(f.call({...f.decision(),reason:'سبب مختلف'}),/REQUEST_CONFLICT/);});
test('cumulative correction cannot exceed original paid order; rejection changes no position',async()=>{const f=fixture();await f.call(f.request());await f.call(f.decision());await f.call(f.request(3));await assert.rejects(f.call(f.decision(3,4)),/EXCEEDS_ORIGINAL/);await f.call(f.decision(3,5,{action:'REJECT_SETTLEMENT_CORRECTION'}));assert.equal([...f.rows.values()].find(r=>r.kind==='MERCHANT_CORRECTION_POSITION').debtIqd,6000);});
test('unpaid or foreign source, unsafe amount and forged sensitive fields never create correction',async()=>{for(const patch of [{orderId:'missing'},{amountIqd:0},{amountIqd:1.5},{amountIqd:10001},{ownerId:'fake'}]){const f=fixture();await assert.rejects(f.call(f.request(1,patch)));assert.equal(f.writes.length,0);}const f=fixture();f.put(H,{orderId:'order',sk:'MERCHANT_PAYABLE',status:'PAID',branchId:'foreign',amount:10000});await assert.rejects(f.call(f.request()),/PAID_SOURCE/);});
test('owner reads own branch, cannot write; foreign owner and device principal denied',async()=>{const f=fixture(),o={owner:{subjectId:'owner',revalidate:async()=>{}}};await f.call(f.request());const r=await f.call({view:'settlement-corrections',branchId:'branch'},'GET',o);assert.equal(r.items.length,1);await assert.rejects(f.call(f.request(3),'POST',o),/PERMISSION/);await assert.rejects(f.call({view:'settlement-corrections',branchId:'branch'},'GET',{owner:{subjectId:'other',revalidate:async()=>{}}}),/BRANCH_UNAVAILABLE/);await assert.rejects(f.call(f.request(3),'POST',{merchantStaff:{}}),/PERMISSION/);});
test('approval permission, amount limit and concurrent transaction fences prevent partial posting',async()=>{for(const mode of ['noApprove','conflict','revoke']){const f=fixture();await f.call(f.request());f[mode]();await assert.rejects(f.call(f.decision()));assert.equal([...f.rows.values()].some(r=>r.kind==='MERCHANT_POST_PAYOUT_CORRECTION_JOURNAL'),false);}const f=fixture();await f.call(f.request());f.put('staging-PlatformStaff',{pk:'EMPLOYEE#staff',sk:'PROFILE',employeeId:'staff',approvalLimit:5000});await assert.rejects(f.call(f.decision()),/APPROVAL_LIMIT/);});
test('changed original proof and lifecycle markers block approval',async()=>{const f=fixture();await f.call(f.request());f.put(P,{pk:'MERCHANT_PAYOUT_PAID#payout',sk:'META',ownerId:'owner',status:'PAID',branchId:'branch',version:2});await assert.rejects(f.call(f.decision()),/PROOF_CHANGED/);const g=fixture();await g.call(g.request());g.put('staging-AccountDeletion',{pk:'BUSINESS_LIFECYCLE#MERCHANT#branch',sk:'META'});await assert.rejects(g.call(g.decision()),/UNAVAILABLE/);});
test('posted journal corruption is visible as proof failure rather than a clean financial balance',async()=>{const f=fixture();await f.call(f.request());await f.call(f.decision());const j=[...f.rows.values()].find(r=>r.kind==='MERCHANT_POST_PAYOUT_CORRECTION_JOURNAL');j.amountIqd++;await assert.rejects(f.call({view:'settlement-corrections',branchId:'branch'},'GET'),/PROOF_INVALID/);});
test('parallel approvals serialize totals without duplicate debt or journals',async()=>{const f=fixture();await f.call(f.request());const results=await Promise.allSettled([f.call(f.decision()),f.call(f.decision(1,3))]);assert.ok(results.some(r=>r.status==='fulfilled'));assert.equal([...f.rows.values()].filter(r=>r.kind==='MERCHANT_POST_PAYOUT_CORRECTION_JOURNAL').length,1);assert.equal([...f.rows.values()].find(r=>r.kind==='MERCHANT_CORRECTION_POSITION').debtIqd,6000);});
test('company books recognize verified corrections and reject a corrupt journal',async()=>{const f=fixture();await f.call(f.request());await f.call(f.decision());const j=[...f.rows.values()].find(r=>r.kind==='MERCHANT_POST_PAYOUT_CORRECTION_JOURNAL'),books=require('../company-accounting');const r=books.extract([j],[],[]);assert.equal(r.journals.length,1);assert.equal(r.issues.length,0);j.amountIqd++;assert.ok(books.extract([j],[],[]).issues.some(i=>i.code==='CORRECTION_PROOF_INVALID'));});
test('approved default recovery policy is persisted, versioned, and owner cannot change it',async()=>{const f=fixture();await f.call(f.request());await f.call(f.decision());const policy=f.rows.get(f.key(P,{pk:'OPERATIONAL_SETTINGS#MERCHANT_CORRECTIONS',sk:'CURRENT'}));assert.equal(policy.recoveryMode,'OFFSET_NEXT_SETTLEMENT');const v={action:'SET_CORRECTION_POLICY',branchId:'branch',requestId:uuid(8),baseVersion:1,recoveryMode:'MANUAL_COLLECTION',reason:'تم تغيير سياسة التحصيل'};assert.equal((await f.call(v)).policy.version,2);assert.equal((await f.call(v)).replayed,true);await assert.rejects(f.call({...v,requestId:uuid(9)}),/STATE_CHANGED/);await assert.rejects(f.call({...v,requestId:uuid(10),baseVersion:2},'POST',{owner:{subjectId:'owner',revalidate:async()=>{}}}),/PERMISSION/);});

const {hash}=require('../company-accounting');
const O='WizzOrders';
const money=n=>({currency:'IQD',scale:1000,moneySchemaVersion:1,minorAmount:n*1000});
const seal=value=>({...value,digest:hash(value)});
function goodsFixture(){
 const f=fixture();
 const allocation=seal({schemaVersion:1,orderId:'order',currency:'IQD',goodsFingerprint:'menu',basis:'order',
  discountIqd:3000,merchantIqd:1800,platformIqd:1200,groups:[
   {lineId:'first',firstUnit:1,quantity:1,grossIqd:12000,discountIqd:1800,merchantIqd:1080,platformIqd:720,customerIqd:10200},
   {lineId:'second',firstUnit:1,quantity:1,grossIqd:8000,discountIqd:1200,merchantIqd:720,platformIqd:480,customerIqd:6800},
  ]});
 const order={PK:'ORDER#order',SK:'META',orderId:'order',storeId:'branch',status:'delivered',driverId:'driver',
  cashCollected:true,cashCollectedAmount:20000,financialOutcome:'completion',
  financialAcceptance:{schemaVersion:3},commercialPricing:{goodsDiscountAllocation:allocation}};
 const outcomeKey={orderId:'order',sk:'FINANCIAL_OUTCOME'};
 const outcome={...outcomeKey,operationId:'completion',settlementModel:'FULL_CASH_AT_DELIVERY_V1',
  journalDigest:'source-posting',receipt:{cashCollectedAmount:20000},allocation:{paymentMethod:'COD'}};
 const journal={pk:'FULL_CASH_JOURNAL#order',sk:'META',postingDigest:'source-posting',status:'POSTED'};
 const payable={...f.rows.get(f.key(H,{orderId:'order',sk:'MERCHANT_PAYABLE'})),operationId:'completion',journalDigest:'source-posting'};
 const refundId=uuid(99),voucherNumber='CRV-test',ledgerKey={pk:'MERCHANT_CASHBOX#MAIN',sk:'LEDGER#receipt'};
 const ledger=seal({...ledgerKey,at:'2026-11-30T21:30:00.000Z',category:'CUSTOMER_REFUND',orderId:'order',refundId,voucherNumber,deltaIqd:-6800,journalId:'receipt',lines:[
  {account:'CUSTOMER_REFUND_EXPENSE',side:'DEBIT',amountIqd:6800},
  {account:'CASHBOX_ASSET',side:'CREDIT',amountIqd:6800,code:'MAIN'},
 ]});
 const refund={refundId,amountIqd:6800,voucherNumber,status:'RECONCILED',source:{kind:'COMPANY_CASHBOX',code:'MAIN'},
  acknowledgment:{customerId:'customer'},execution:{sourceJournalId:ledger.journalId},reconciliation:{actorId:'reviewer'},
  settlementProofDigest:hash(outcome)};
 const cash={orderId:'order',sk:'CUSTOMER_CASH_REVIEW',kind:'CUSTOMER_CASH_REVIEW_CASE',branchId:'branch',driverId:'driver',customerId:'customer',
  version:4,acceptedTermsDigest:hash(order.financialAcceptance),refunds:seal({orderId:'order',refunds:[refund]}),
  refundSourceProofs:{[refundId]:{table:P,key:ledgerKey,digest:ledger.digest,journalId:ledger.journalId}}};
 // The existing accrual verifier is stubbed at the service boundary, just as the paid
 // payout verifier is in the legacy tests. Refund and journal proof validation is real.
 const evidence={order,outcome,outcomeKey,payable,accountingJournal:journal,accrual:{
  kind:'MERCHANT_COD_ACCRUAL',schemaVersion:4,operationId:'completion',amounts:{
   merchantFundedDiscount:money(1800),platformFundedDiscount:money(1200),customerGoodsPayment:money(17000),customerTotal:money(20000),
  },
 }};
 f.goodsEvidence(evidence);
 f.rows.set(f.key(O,{PK:order.PK,SK:order.SK}),order);
 f.put(H,outcome);f.put(H,payable);f.put(H,cash);f.put(P,journal);f.put(P,ledger);
 const request=(n=1,patch={})=>({action:'REQUEST_GOODS_REFUND_CORRECTION',branchId:'branch',orderId:'order',requestId:uuid(n),refundId,
  acceptedLines:[{lineId:'second',quantity:1}],reason:'تم مطابقة المرتجع وإقرار العميل',reference:'RETURN-2',...patch});
 const {paidPayoutId,settlementBatchId,...openSource}=payable;
 const openPayable={...openSource,status:'LOCKED_PENDING_SETTLEMENT',financialSchemaVersion:4,kind:'MERCHANT_ORDER_PAYABLE'};
 const setPayable=value=>{
  f.put(H,value);
  f.goodsEvidence({...evidence,payable:value});
 };
 return {...f,request,order,outcome,cash,ledger,payable,openPayable,setPayable};
}

test('the same authorized staff member submits and approves a goods correction that preserves the original statement',async()=>{
 const f=goodsFixture(),original=structuredClone(f.payable);
 const submitted=await f.call(f.request());
 assert.equal(submitted.correction.status,'PENDING_APPROVAL');assert.equal(submitted.correction.amountIqd,7280);
 assert.equal(submitted.correction.goodsRefund.merchantFundingReversedIqd,720);
 assert.ok(![...f.rows.values()].some(row=>row.kind==='MERCHANT_POST_PAYOUT_CORRECTION_JOURNAL'));
 assert.equal((await f.call(f.request())).replayed,true);
 await assert.rejects(f.call(f.request(7)),/GOODS_UNIT_REFUND_PENDING/);
 const posted=await f.call(f.decision());
 const saved=f.rows.get(f.key(P,{pk:'MERCHANT_CORRECTIONS#branch',sk:'REQUEST#'+uuid(1)}));
 assert.equal(saved.requestedBy,'staff');
 assert.equal(saved.decidedBy,'staff');
 assert.equal(posted.correction.status,'POSTED');assert.equal(posted.payoutPerformed,false);
 const j=[...f.rows.values()].find(r=>r.kind==='MERCHANT_POST_PAYOUT_CORRECTION_JOURNAL');
 assert.deepEqual(j.lines.map(l=>[l.account,l.side,l.amountIqd]),[
  ['MERCHANT_CORRECTION_RECEIVABLE','DEBIT',7280],
  ['CUSTOMER_REFUND_EXPENSE','CREDIT',6800],
  ['PLATFORM_GOODS_PROMOTION_EXPENSE','CREDIT',480],
 ]);
 assert.equal(j.actorId,'staff');
 assert.equal(j.goodsRefund.originalOrderJournalDigest,'source-posting');
 assert.equal((await f.call(f.decision())).replayed,true);
 assert.equal(require('../company-accounting').extract([f.ledger,j],[],[]).issues.length,0);
 assert.deepEqual(f.rows.get(f.key(H,{orderId:'order',sk:'MERCHANT_PAYABLE'})),original);
 await assert.rejects(f.call(f.request(7)),/GOODS_UNIT_REFUND_ALREADY_CORRECTED/);
});
test('wrong quantities, tampered cash proof, and caller-entered amounts cannot produce a goods correction',async()=>{
 for(const [patch,change] of [
  [{acceptedLines:[{lineId:'second',quantity:2}]}],
  [{acceptedLines:[{lineId:'first',quantity:1}]}],
  [{amountIqd:1}],
  [{},f=>f.put(P,{...f.ledger,deltaIqd:-1})],
  [{},f=>f.put(H,{...f.cash,refunds:seal({orderId:'order',refunds:[{...f.cash.refunds.refunds[0],status:'EXECUTED'}]})})],
 ]){
  const f=goodsFixture();if(change)change(f);
  await assert.rejects(f.call(f.request(1,patch)),/GOODS_UNIT_REFUND_REVIEW_REQUIRED|CORRECTION_INVALID_REQUEST/);
  assert.equal(f.writes.length,0);
 }
});
test('concurrent requests reserve a single pending correction and rejection permits a new review',async()=>{
 const f=goodsFixture();
 const result=await Promise.allSettled([f.call(f.request()),f.call(f.request(7))]);
 assert.equal(result.filter(o=>o.status==='fulfilled').length,1);
 const winner=result[0].status==='fulfilled'?1:7;
 f.asReviewer();
 await f.call(f.decision(winner,2,{action:'REJECT_SETTLEMENT_CORRECTION'}));
 assert.equal((await f.call(f.request(8))).correction.status,'PENDING_APPROVAL');
 assert.ok(![...f.rows.values()].some(row=>row.kind==='MERCHANT_POST_PAYOUT_CORRECTION_JOURNAL'));
});
test('a goods correction still requires approval authority and sufficient limit for its requester',async()=>{
 const f=goodsFixture();
 await f.call(f.request());
 f.noApprove();
 await assert.rejects(f.call(f.decision()),/CORRECTION_APPROVAL_LIMIT/);
 assert.equal(f.writes.length,1);

 const g=goodsFixture();
 await g.call(g.request());
 g.put('staging-PlatformStaff',{pk:'EMPLOYEE#staff',sk:'PROFILE',employeeId:'staff',approvalLimit:7279});
 await assert.rejects(g.call(g.decision()),/CORRECTION_APPROVAL_LIMIT/);
 assert.equal(g.writes.length,1);
});
test('revalidation stops the entire financial approval when the reconciled source changes',async()=>{
 const f=goodsFixture();await f.call(f.request());
 f.put(P,{...f.ledger,deltaIqd:-1});
 await assert.rejects(f.call(f.decision()),/GOODS_UNIT_REFUND_REVIEW_REQUIRED/);
 assert.ok(![...f.rows.values()].some(row=>row.kind==='MERCHANT_POST_PAYOUT_CORRECTION_JOURNAL'));
});

test('active settlement claim blocks posting but allows the platform manager to reject the pending goods correction',async()=>{
 const f=goodsFixture();
 f.setPayable(f.openPayable);
 await f.call(f.request());
 f.setPayable({...f.openPayable,settlementBatchId:'batch'});
 await assert.rejects(f.call(f.decision()),/GOODS_UNIT_REFUND_SETTLEMENT_CLAIMED/);
 const rejected=await f.call(f.decision(1,3,{action:'REJECT_SETTLEMENT_CORRECTION'}));
 assert.equal(rejected.correction.status,'REJECTED');
 f.setPayable(f.openPayable);
 assert.equal((await f.call(f.request(4))).correction.status,'PENDING_APPROVAL');
 assert.ok(![...f.rows.values()].some(row=>row.kind==='MERCHANT_POST_PAYOUT_CORRECTION_JOURNAL'));
});

test('a settlement claim between proof validation and the approval transaction prevents posting',async()=>{
 const f=goodsFixture();
 f.setPayable(f.openPayable);
 await f.call(f.request());
 f.beforeTransaction(()=>f.setPayable({...f.openPayable,settlementClaimedAt:'2026-12-16T10:00:00Z'}));
 await assert.rejects(f.call(f.decision()),/STATE_CHANGED/);
 assert.equal(f.writes.length,1);
 assert.ok(![...f.rows.values()].some(row=>row.kind==='MERCHANT_POST_PAYOUT_CORRECTION_JOURNAL'));
});

test('rejected correction preserves the executed refund binding and permits review of the same receipt',async()=>{
 const f=goodsFixture();
 await f.call(f.request());
 await f.call(f.decision(1,2,{action:'REJECT_SETTLEMENT_CORRECTION'}));
 const totals=f.rows.get(f.key(P,{pk:'MERCHANT_CORRECTIONS#branch',sk:'ORDER#order'}));
 assert.equal(totals.goodsRefundReview.refundId,f.request().refundId);
 await assert.rejects(f.call(f.request(3,{refundId:uuid(98)})),/GOODS_UNIT_REFUND_RECONCILIATION_REQUIRED/);
 await f.call(f.request(4));
 await f.call(f.decision(4,5));
 assert.equal(f.rows.get(f.key(P,{pk:'MERCHANT_CORRECTIONS#branch',sk:'ORDER#order'})).goodsRefundReview,undefined);
 assert.equal([...f.rows.values()].filter(r=>r.kind==='MERCHANT_POST_PAYOUT_CORRECTION_JOURNAL').length,1);
});

test('disabling intake blocks a new request but preserves verified reconciliation of pending cash',async()=>{
 const f=goodsFixture();
 await f.call(f.request());
 f.disableGoods();
 await assert.rejects(f.call(f.request(3)),/GOODS_UNIT_REFUND_DISABLED/);
 assert.equal((await f.call(f.decision())).correction.status,'POSTED');
 assert.equal((await f.call(f.decision())).replayed,true);
});

test('owner filters an approved cash return by Baghdad cash posting day and sees the verified voucher',async()=>{
 const f=goodsFixture(),owner={owner:{subjectId:'owner',revalidate:async()=>{}}};
 await f.call(f.request());
 const read=(day,principal=owner)=>f.call({view:'settlement-corrections',branchId:'branch',movementFrom:day,movementTo:day},'GET',principal);
 assert.equal((await read('2026-12-01')).items.length,0);
 await f.call(f.decision());
 assert.equal((await read('2026-11-30')).items.length,0);
 const [movement]=(await read('2026-12-01')).items;
 assert.equal(movement.orderId,'order');
 assert.equal(movement.cashMovement.at,'2026-11-30T21:30:00.000Z');
 assert.equal(movement.cashMovement.voucherNumber,'CRV-test');
 assert.equal(movement.originalBatchId,'batch');
 const scoped={view:'settlement-corrections',branchId:'branch',orderId:'order'};
 const scopedRows=(await f.call(scoped,'GET',owner)).items;
 assert.equal(scopedRows.length,1);
 assert.equal(scopedRows[0].cashMovement.voucherNumber,'CRV-test');
 assert.equal((await f.call({...scoped,orderId:'other-order'},'GET',owner)).items.length,0);
 const otherCursor=Buffer.from(JSON.stringify({pk:'BRANCH#branch',sk:'REQUEST#'+uuid(1),orderId:'other-order'})).toString('base64url');
 await assert.rejects(f.call({...scoped,cursor:otherCursor},'GET',owner),/INVALID_CURSOR/);

 await assert.rejects(read('2026-02-30'),/INVALID_PERIOD/);
 await assert.rejects(read('2026-12-01',{owner:{subjectId:'foreign',revalidate:async()=>{}}}),/BRANCH_UNAVAILABLE/);
});

test('order movements read committed and released shares across Baghdad days',async()=>{
 const f=fixture(),owner={owner:{subjectId:'owner',revalidate:async()=>{}}};
 const campaignBudget={branchId:'branch',campaignId:'offer',merchantIqd:1800,platformIqd:1200};
 const order={PK:'ORDER#order',SK:'META',orderId:'order',storeId:'branch',
  financialSnapshot:{digest:'snapshot'},commercialPricing:{funding:{campaignBudget}}};
 const orderKey=f.key(O,{PK:order.PK,SK:order.SK});
 f.rows.set(orderKey,order);
 f.put(H,{orderId:'order',sk:'FULL_CASH_FUNDING_COMMITMENT',kind:'FULL_CASH_FUNDING_COMMITMENT',
  status:'RELEASED',branchId:'branch',snapshotDigest:'snapshot',campaignBudget,
  createdAt:'2026-11-30T20:55:00.000Z',releasedAt:'2026-11-30T21:05:00.000Z'});
 const read=(input={})=>f.call({view:'settlement-corrections',branchId:'branch',orderId:'order',...input},'GET',owner);
 const result=await read();
 assert.deepEqual(Array.from(result.budgetMovements,row=>row.kind),['RESERVE','RELEASE']);
 const day=await read({movementFrom:'2026-12-01',movementTo:'2026-12-01'});
 assert.equal(day.budgetMovements.length,1);
 assert.equal(day.budgetMovements[0].kind,'RELEASE');
 assert.equal(day.budgetMovements[0].platformIqd,1200);
 f.rows.set(orderKey,{...order,storeId:'other-branch'});
 assert.equal((await read()).budgetMovements.length,0);
 f.rows.set(orderKey,{...order,financialSnapshot:{digest:'different'}});
 assert.equal((await read()).budgetMovements,null);
});
