'use strict';
const {GetCommand}=require('@aws-sdk/lib-dynamodb');
const {calculateOrderGoodsDiscountRefund}=require('./goods-refund-runtime');
const ORDER_TABLE='WizzOrders', HOLDS_TABLE='staging-Holds', PLATFORM_TABLE='staging-MerchantPlatform';
const enabled=()=>process.env.OFFERS_POST_PAYOUT_GOODS_REFUND_ENABLED==='true';
const fail=(code='GOODS_UNIT_REFUND_REVIEW_REQUIRED')=>{throw Object.assign(Error(code),{code,status:409});};
const fields=(row,names)=>Object.fromEntries(names.map(name=>[name,row[name]]));

function acceptedLines(input){
 if(!Array.isArray(input)||input.length<1||input.length>100)fail();
 return input.map(line=>{
  if(!line||Object.keys(line).sort().join(',')!=='lineId,quantity'||
     typeof line.lineId!=='string'||line.lineId.length<1||
     (line.lineId.length>150&&!/^GIFT#[A-Za-z0-9_.:-]{1,150}$/.test(line.lineId))||
     !Number.isSafeInteger(line.quantity)||line.quantity<1)fail();
  return {lineId:line.lineId,quantity:line.quantity};
 });
}

async function sourceOrder(runtime,db,hash,branch,orderId,payable){
 const result=await runtime.readMerchantAccrualEvidence(db,branch,orderId);
 const {order,outcome,accrual,accountingJournal}=result;
 const allocation=order.commercialPricing?.goodsDiscountAllocation;
 if(!allocation||accrual.kind!=='MERCHANT_COD_ACCRUAL'||accrual.schemaVersion!==4||order.status!=='delivered'||order.storeId!==branch||
    order.cashCollected!==true||order.cashCollectedAmount!==outcome.receipt?.cashCollectedAmount||
    order.financialOutcome!==payable.operationId||accrual.operationId!==payable.operationId||
    outcome.settlementModel!=='FULL_CASH_AT_DELIVERY_V1'||outcome.allocation?.paymentMethod!=='COD'||
    !accountingJournal||accountingJournal.postingDigest!==payable.journalDigest||
    hash(result.payable)!==hash(payable))fail();
 const amounts=accrual.amounts;
 if(amounts.merchantFundedDiscount.minorAmount!==allocation.merchantIqd*1000||
    amounts.platformFundedDiscount.minorAmount!==allocation.platformIqd*1000||
    amounts.customerTotal.minorAmount!==order.cashCollectedAmount*1000)fail();

 return {...result,allocation,amounts};
}

function quantitiesUsed(history){
 const previous=new Map();
 for(const item of history){
  for(const unit of item.units)previous.set(unit.lineId,(previous.get(unit.lineId)??0)+unit.quantity);
 }
 return previous;
}

async function selectableLines({runtime,db,caseDb,hash,branch,orderId,history,payable}){
 const {order,allocation}=await sourceOrder(runtime,db,hash,branch,orderId,payable);
 const items=(await caseDb.send(new GetCommand({TableName:ORDER_TABLE,Key:{PK:order.PK,SK:order.SK},
  ProjectionExpression:'#items',ExpressionAttributeNames:{'#items':'items'},ConsistentRead:true}))).Item?.items;
 const previous=quantitiesUsed(history),names=new Map(),totals=new Map();
 for(const item of Array.isArray(items)?items:[]){
  const name=item.name??item.productName;
  if(typeof name==='string'&&name.trim())names.set(item.lineId??item.productId,name.trim().slice(0,180));
 }
 for(const group of allocation.groups)totals.set(group.lineId,(totals.get(group.lineId)??0)+group.quantity);
 return [...totals].map(([lineId,quantity])=>({lineId,name:names.get(lineId)??lineId,quantity:quantity-(previous.get(lineId)??0)})).filter(line=>line.quantity>0);
}

async function readReconciledCashRefund({get,hash,order,refundId,settlementProofDigest}){
 const {orderId,storeId:branch}=order;
 const caseKey={orderId,sk:'CUSTOMER_CASH_REVIEW'};
 const cash=await get(HOLDS_TABLE,caseKey);
 if(!cash||cash.kind!=='CUSTOMER_CASH_REVIEW_CASE'||cash.orderId!==orderId||cash.branchId!==branch||cash.driverId!==order.driverId||
    !Number.isSafeInteger(cash.version)||cash.acceptedTermsDigest!==hash(order.financialAcceptance)||
    cash.refunds?.orderId!==orderId||!Array.isArray(cash.refunds.refunds))fail();
 const {digest:refundDigest,...refundBody}=cash.refunds;
 if(hash(refundBody)!==refundDigest)fail();
 const refund=cash.refunds.refunds.find(row=>row.refundId===refundId);
 const saved=cash.refundSourceProofs?.[refundId];
 if(!refund||refund.status!=='RECONCILED'||refund.source?.kind!=='COMPANY_CASHBOX'||
    refund.acknowledgment?.customerId!==cash.customerId||!refund.reconciliation?.actorId||
    refund.settlementProofDigest!==settlementProofDigest||saved?.table!==PLATFORM_TABLE||
    saved.key?.pk!=='MERCHANT_CASHBOX#'+refund.source.code||
    !/^LEDGER#/.test(saved.key?.sk??'')||saved.journalId!==refund.execution?.sourceJournalId)fail();
 const ledger=await get(PLATFORM_TABLE,saved.key);
 if(!ledger||ledger.category!=='CUSTOMER_REFUND'||ledger.orderId!==orderId||ledger.refundId!==refundId||
    ledger.voucherNumber!==refund.voucherNumber||ledger.deltaIqd!==-refund.amountIqd||
    ledger.journalId!==saved.journalId||ledger.digest!==saved.digest)fail();
 if(!Array.isArray(ledger.lines)||ledger.lines.length!==2||
    !ledger.lines.some(line=>line.account==='CUSTOMER_REFUND_EXPENSE'&&line.side==='DEBIT'&&line.amountIqd===refund.amountIqd)||
    !ledger.lines.some(line=>line.account==='CASHBOX_ASSET'&&line.side==='CREDIT'&&line.code===refund.source.code&&line.amountIqd===refund.amountIqd))fail();
 const {digest,...body}=ledger;
 if(hash(body)!==digest)fail();

 return {cash,caseKey,refund,saved,ledger,digest};
}

async function verify({runtime,db,caseDb,get,check,hash,branch,orderId,refundId,lines,history,payable}){
 const result=await sourceOrder(runtime,db,hash,branch,orderId,payable);
 const {order,outcome,accrual,accountingJournal,allocation,amounts}=result;
 const {cash,caseKey,refund,saved,ledger,digest}=await readReconciledCashRefund({
  get:(table,key)=>get(caseDb,table,key),hash,order,refundId,settlementProofDigest:hash(outcome),
 });
 if(history.some(item=>item.refundId===refundId))fail('GOODS_UNIT_REFUND_ALREADY_CORRECTED');
 const reversal=calculateOrderGoodsDiscountRefund({
  orderId,allocation,collectedGoods:amounts.customerGoodsPayment,acceptedReturn:acceptedLines(lines),
  alreadyRefunded:[], resolvedUnits:history.flatMap(item=>item.units),
 });
 if(refund.amountIqd!==reversal.customerRefundIqd||reversal.merchantReceivableDecreaseIqd<=0)fail();
 const unitGuards=[];
 if(cash.goodsUnitRefundIds?.includes(refundId)){
  const key={orderId,sk:'POST_DELIVERY_UNIT_REFUNDS'};
  const record=await get(caseDb,HOLDS_TABLE,key),paid=record?.refunds?.find(entry=>entry.refundId===refundId);
  if(record?.kind!=='POST_DELIVERY_UNIT_REFUNDS'||record.branchId!==branch||record.allocationDigest!==allocation.digest||
     paid?.status!=='PAID'||paid.channel!=='CASH'||paid.customerRefundIqd!==reversal.customerRefundIqd||
     paid.platformFundingReversedIqd!==reversal.platformFundingReversedIqd||paid.merchantFundingReversedIqd!==reversal.merchantFundingReversedIqd||
     hash(paid.units)!==hash(reversal.units)||paid.journal?.digest!==digest||paid.journal?.journalId!==ledger.journalId)fail();
  unitGuards.push(check(HOLDS_TABLE,key,{version:record.version,allocationDigest:record.allocationDigest}));
 }
 return {
  cashMovement:typeof ledger.at==='string'&&Number.isFinite(Date.parse(ledger.at))&&ledger.voucherNumber
   ?{at:new Date(ledger.at).toISOString(),voucherNumber:ledger.voucherNumber}:null,
  evidence:{...reversal,refundId,refundJournalId:ledger.journalId,refundJournalDigest:digest,
   originalOrderJournalDigest:accountingJournal.postingDigest,originalOperationId:accrual.operationId},
  guards:[
   ...unitGuards,
   check(ORDER_TABLE,{PK:order.PK,SK:order.SK},fields(order,['storeId','status','financialOutcome','commercialPricing','financialAcceptance','cashCollectedAmount','cashCollected'])),
   check(HOLDS_TABLE,result.outcomeKey,{operationId:outcome.operationId,journalDigest:outcome.journalDigest}),
   check(HOLDS_TABLE,caseKey,{kind:cash.kind,version:cash.version}),
   check(PLATFORM_TABLE,{pk:accountingJournal.pk,sk:accountingJournal.sk},{postingDigest:accountingJournal.postingDigest,status:'POSTED'}),
   ...(result.acceptedOffer?[check('WaveOffers_staging',{orderId,SK:result.acceptedOffer.SK},fields(result.acceptedOffer,['financialOffer','acceptedTerms','responseStatus','isWinner','waveNumber']))]:[]),
   check(PLATFORM_TABLE,saved.key,{digest}),
  ],
 };
}

// The cash and no-cash paths share the same unit record and transaction fence.
async function verifyFree({runtime,db,caseDb,get,check,hash,branch,orderId,refundId,lines,caseId,payable,postAt}){
 const result=await sourceOrder(runtime,db,hash,branch,orderId,payable);
 const {order,outcome,allocation,amounts}=result;
 const planKey={orderId,sk:'POST_DELIVERY_GOODS_RETURN'};
 const caseKey={orderId,sk:'CUSTOMER_POST_DELIVERY'};
 const unitKey={orderId,sk:'POST_DELIVERY_UNIT_REFUNDS'};
 const commitmentKey={orderId,sk:'FULL_CASH_FUNDING_COMMITMENT'};
 const [plan,complaint,current,commitment]=await Promise.all(
  [planKey,caseKey,unitKey,commitmentKey].map(key=>get(caseDb,HOLDS_TABLE,key)));
 if(plan?.kind!=='POST_DELIVERY_GOODS_RETURN'||plan.caseId!==caseId||
    plan.branchId!==branch||plan.allocationDigest!==allocation.digest||
    plan.method!=='CUSTOMER_DIRECT'||!['PARTIALLY_RECEIVED','RECEIVED'].includes(plan.status)||
    complaint?.kind!=='CUSTOMER_POST_DELIVERY_CASE'||complaint.caseId!==caseId||
    complaint.branchId!==branch||complaint.customerId!==order.userSub||
    complaint.goodsReturn?.planRequestId!==plan.planRequestId)fail();
 if(current&&(current.kind!=='POST_DELIVERY_UNIT_REFUNDS'||current.branchId!==branch||
    current.allocationDigest!==allocation.digest||!Array.isArray(current.refunds)||
    !Number.isSafeInteger(current.version)||current.version<1||current.version>=Number.MAX_SAFE_INTEGER))fail();
 const prior=current?.refunds??[];
 if(prior.some(entry=>entry.refundId===refundId))fail('GOODS_UNIT_REFUND_ALREADY_CORRECTED');
 if(!['IN_REVIEW','WAITING_CUSTOMER'].includes(complaint.state)||prior.length>=100||prior.some(entry=>!['PAID','CANCELLED','RESOLVED'].includes(entry.status)))fail();
 const resolved=prior.filter(entry=>entry.status!=='CANCELLED');
 const used=quantitiesUsed(resolved);
 const selections=acceptedLines(lines);
 if(selections.some(line=>line.quantity+(used.get(line.lineId)??0)>
    (plan.lines.find(item=>item.lineId===line.lineId)?.verifiedQty??0)))fail();
 const reversal=calculateOrderGoodsDiscountRefund({orderId,allocation,collectedGoods:amounts.customerGoodsPayment,
  acceptedReturn:selections,alreadyRefunded:[],resolvedUnits:resolved.flatMap(entry=>entry.units),freeUnitsOnly:true});
 const pin=order.commercialPricing?.funding?.campaignBudget;
 if(!pin||commitment?.status!=='CONSUMED'||!order.financialSnapshot?.digest||
    commitment.snapshotDigest!==order.financialSnapshot.digest||hash(commitment.campaignBudget)!==hash(pin)||
    pin.branchId!==branch||reversal.customerRefundIqd!==0||
    reversal.merchantFundingReversedIqd+reversal.platformFundingReversedIqd<=0||
    reversal.merchantFundingReversedIqd>pin.merchantIqd||reversal.platformFundingReversedIqd>pin.platformIqd)fail();
 const evidence={...reversal,channel:'NON_CASH',refundId,caseId,planVersion:plan.version,
  originalOrderJournalDigest:result.accountingJournal.postingDigest,originalOperationId:outcome.operationId};
 const guards=[
  check(ORDER_TABLE,{PK:order.PK,SK:order.SK},fields(order,['storeId','status','financialOutcome','financialSnapshot','commercialPricing','financialAcceptance','cashCollectedAmount','cashCollected'])),
  check(HOLDS_TABLE,result.outcomeKey,{operationId:outcome.operationId,journalDigest:outcome.journalDigest}),
  check(HOLDS_TABLE,planKey,fields(plan,['version','caseId','allocationDigest'])),
  check(HOLDS_TABLE,caseKey,fields(complaint,['version','caseId','state','goodsReturn'])),
  check(HOLDS_TABLE,commitmentKey,fields(commitment,['status','snapshotDigest','campaignBudget'])),
  check(PLATFORM_TABLE,{pk:result.accountingJournal.pk,sk:result.accountingJournal.sk},{postingDigest:result.accountingJournal.postingDigest,status:'POSTED'}),
 ];
 const unitGuard=current?check(HOLDS_TABLE,unitKey,{version:current.version,kind:current.kind}):
  {ConditionCheck:{TableName:HOLDS_TABLE,Key:unitKey,ConditionExpression:'attribute_not_exists(orderId)'}};
 if(!postAt)return {evidence,guards:[...guards,unitGuard]};
 const budget=require('./goods-campaign-budget');
 const {merchantIqd,platformIqd,...scope}=pin;
 const budgetTable=budget.isSelfFunded(pin.policyId)?PLATFORM_TABLE:'staging-PlatformStaff';
 if(budget.isSelfFunded(pin.policyId)&&(platformIqd!==0||hash(scope)!==hash(budget.selfScope(branch,pin.campaignId))))fail();
 const balance=await get(db,budgetTable,budget.keyFor(pin.policyId));
 const {Key,...condition}=unitGuard.ConditionCheck;
 const reversedShares={merchantIqd:reversal.merchantFundingReversedIqd,platformIqd:reversal.platformFundingReversedIqd};
 const movement=budget.movement(budgetTable,balance,scope,'REVERSE',reversedShares,postAt);
 return {evidence,guards,
  writes:[{Put:{...condition,Item:{...Key,kind:'POST_DELIVERY_UNIT_REFUNDS',
   version:(current?.version??0)+1,branchId:branch,allocationDigest:allocation.digest,
   refunds:[...prior,{...evidence,status:'RESOLVED',at:postAt}]}}},
  movement,budget.movementRecord(movement,'REVERSE',reversedShares,postAt,orderId,refundId)]};
}

function journalLines(evidence,branch){
 return [
  {account:'MERCHANT_CORRECTION_RECEIVABLE',side:'DEBIT',amountIqd:evidence.merchantReceivableDecreaseIqd,dimension:branch},
  ...(evidence.customerRefundIqd?[{account:'CUSTOMER_REFUND_EXPENSE',side:'CREDIT',amountIqd:evidence.customerRefundIqd}]:[]),
  ...(evidence.platformFundingReversedIqd?[{account:'PLATFORM_GOODS_PROMOTION_EXPENSE',side:'CREDIT',amountIqd:evidence.platformFundingReversedIqd}]:[]),
 ];
}

module.exports={enabled,verify,verifyFree,selectableLines,journalLines,readReconciledCashRefund};
