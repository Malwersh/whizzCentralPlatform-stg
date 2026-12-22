'use strict';

const {readReconciledCashRefund}=require('./merchant-goods-refund');
const {hash,exact}=require('./dispatch-followup-core');
const H='staging-Holds';
const fail=(code='COMPLAINT_GOODS_RETURN_PROOF_REQUIRED')=>{
 throw Object.assign(Error(code),{code,status:409});
};

async function verifyGoodsReturnClosure({get,order,complaint,deniedLines}){
 if(!Array.isArray(deniedLines)||deniedLines.length>100)fail('INVALID_COMPLAINT');
 const orderId=order.orderId;
 const planKey={orderId,sk:'POST_DELIVERY_GOODS_RETURN'};
 const unitsKey={orderId,sk:'POST_DELIVERY_UNIT_REFUNDS'};
 const outcomeKey={orderId,sk:'FINANCIAL_OUTCOME'};
 const [plan,record,outcome]=await Promise.all([
  get(H,planKey),get(H,unitsKey),get(H,outcomeKey),
 ]);
 const allocation=order.commercialPricing?.goodsDiscountAllocation;
 const branch=order.storeId;
 if(!plan||!allocation||plan.kind!=='POST_DELIVERY_GOODS_RETURN'||plan.caseId!==complaint.caseId||
    plan.planRequestId!==complaint.goodsReturn.planRequestId||plan.branchId!==branch||
    plan.allocationDigest!==allocation.digest||!Array.isArray(plan.lines)||
    !Number.isSafeInteger(plan.version)||!['CUSTOMER_DIRECT','NO_PHYSICAL_RETURN'].includes(plan.method))fail();
 if(record&&(record.kind!=='POST_DELIVERY_UNIT_REFUNDS'||record.branchId!==branch||
    record.allocationDigest!==allocation.digest||!Number.isSafeInteger(record.version)||
    !Array.isArray(record.refunds)))fail();
 const guards=[exact(H,planKey,plan,['version','branchId','caseId','allocationDigest']),
  exact(H,unitsKey,record,['kind','version','allocationDigest'])];
 const seen=new Set(),ranges=new Map(),allocatedByLine=new Map();
 for(const group of allocation.groups??[]){
  allocatedByLine.set(group.lineId,(allocatedByLine.get(group.lineId)??0)+group.quantity);
 }
 const receipts=[],nonCashReturns=[];
 const paid=record?.refunds.filter(entry=>entry.status!=='CANCELLED')??[];
 // Each proof adds a condition check to the same closure transaction.
 if(paid.length>70)fail();
 for(const entry of paid){
  const nonCash=entry.channel==='NON_CASH';
  if((nonCash?entry.status!=='RESOLVED'||entry.customerRefundIqd!==0||
     entry.allocationDigest!==allocation.digest||entry.originalOperationId!==order.financialOutcome:
     entry.status!=='PAID'||entry.channel!=='CASH')||entry.caseId!==plan.caseId||
     seen.has(entry.refundId)||!Array.isArray(entry.units)||!entry.units.length||
     !outcome||outcome.operationId!==order.financialOutcome||
     outcome.settlementModel!=='FULL_CASH_AT_DELIVERY_V1'||outcome.allocation?.paymentMethod!=='COD')fail();
  seen.add(entry.refundId);
  if(nonCash){
   nonCashReturns.push({reference:entry.refundId,units:entry.units,at:entry.at});
  }else{
   let proof;
   try{
    proof=await readReconciledCashRefund({get,hash,order,refundId:entry.refundId,
     settlementProofDigest:hash(outcome)});
   }catch(error){
    if(error.code==='GOODS_UNIT_REFUND_REVIEW_REQUIRED')fail();
    throw error;
   }
   const {cash,caseKey,refund,saved,ledger,digest}=proof;
   if(cash.customerId!==order.userSub||!cash.goodsUnitRefundIds?.includes(refund.refundId)||
      entry.allocationDigest!==allocation.digest||
      entry.journal?.journalId!==ledger.journalId||entry.journal?.digest!==digest||
      entry.customerRefundIqd!==refund.amountIqd||
      entry.collectionProofDigest!==refund.collectionProofDigest)fail();
   if(!receipts.length)guards.push(exact(H,caseKey,cash,['kind','version']));
   else if(receipts[0].cashVersion!==cash.version)fail();
   guards.push(exact(saved.table,saved.key,ledger,['digest']));
   receipts.push({refundId:refund.refundId,journalId:ledger.journalId,digest,amountIqd:refund.amountIqd,cashVersion:cash.version});
  }
  for(const unit of entry.units){
   const line=plan.lines.find(line=>line.lineId===unit.lineId);
   const cap=plan.method==='CUSTOMER_DIRECT'?line?.verifiedQty:line?.expectedQty;
   const allocated=allocatedByLine.get(unit.lineId);
   if(!Number.isSafeInteger(cap)||!Number.isSafeInteger(allocated)||!Number.isSafeInteger(unit.firstUnit)||
      !Number.isSafeInteger(unit.quantity)||unit.firstUnit<1||unit.quantity<1||
      unit.firstUnit>allocated-unit.quantity+1)fail();
   const intervals=ranges.get(unit.lineId)??[];
   if(intervals.reduce((total,other)=>total+other.quantity,unit.quantity)>cap||
      intervals.some(other=>unit.firstUnit<other.firstUnit+other.quantity&&
      other.firstUnit<unit.firstUnit+unit.quantity))fail();
   intervals.push(unit);
   ranges.set(unit.lineId,intervals);
  }
 }
 if(paid.length)guards.push(exact(H,outcomeKey,outcome,['operationId','journalDigest']));
 const denied=new Map();
 for(const line of deniedLines){
  if(!line||Object.keys(line).sort().join(',')!=='evidenceId,lineId,quantity,reason'||
     denied.has(line.lineId)||!plan.lines.some(row=>row.lineId===line.lineId)||
     !Number.isSafeInteger(line.quantity)||line.quantity<1||
     typeof line.reason!=='string'||line.reason.trim().length<5||line.reason.length>300||
     !complaint.evidence.some(evidence=>evidence.id===line.evidenceId))fail('COMPLAINT_GOODS_RETURN_DECISION_REQUIRED');
  denied.set(line.lineId,{...line,reason:line.reason.trim()});
 }
 for(const line of plan.lines){
  const refunded=(ranges.get(line.lineId)??[]).reduce((total,unit)=>total+unit.quantity,0);
  if(refunded+(denied.get(line.lineId)?.quantity??0)!==line.expectedQty){
   fail('COMPLAINT_GOODS_RETURN_DECISION_REQUIRED');
  }
 }
 // A physical return can still have an inbox pointer while some units were denied.
 const pointerKey={orderId:'POST_DELIVERY_RETURNS#'+branch,sk:'ORDER#'+orderId};
 const pointer=await get(H,pointerKey);
 const writes=[];
 if(pointer){
  if(pointer.kind!=='POST_DELIVERY_RETURN_POINTER'||pointer.caseId!==plan.caseId||
     pointer.branchId!==branch||pointer.targetOrderId!==orderId||pointer.version!==plan.version)fail();
  writes.push({Delete:exact(H,pointerKey,pointer,['kind','version','caseId']).ConditionCheck});
 }
 return {guards,writes,receipts,nonCashReturns,deniedLines:[...denied.values()],planVersion:plan.version};
}

module.exports={verifyGoodsReturnClosure};
