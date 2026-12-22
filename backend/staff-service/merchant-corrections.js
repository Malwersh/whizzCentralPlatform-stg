'use strict';
// Post-payout correction ledger. Paid statements, original payables and wallets
// are never rewritten here. Recovery/disbursement are separate, proven actions.
const {GetCommand,QueryCommand,TransactWriteCommand}=require('@aws-sdk/lib-dynamodb');
const {createHash}=require('node:crypto');
const runtime=require('./settlement-runtime');
const {allowed}=require('./catalog');
const goodsRefund=require('./merchant-goods-refund');
const P='staging-MerchantPlatform',B='WhizzMerchants_Businesses',H='staging-Holds',D='staging-AccountDeletion';
const policyKey={pk:'OPERATIONAL_SETTINGS#MERCHANT_CORRECTIONS',sk:'CURRENT'};
const actions=new Set(['LINK_CORRECTION_CASE','COMPLETE_CORRECTION_CASE','SET_CORRECTION_POLICY','REQUEST_SETTLEMENT_CORRECTION','REQUEST_GOODS_REFUND_CORRECTION','REQUEST_FREE_GOODS_RETURN_CORRECTION','APPROVE_SETTLEMENT_CORRECTION','REJECT_SETTLEMENT_CORRECTION']);
const fail=(code,status=409)=>{throw Object.assign(Error(code),{code,status});};
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const hash=v=>createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(v);
const id=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_:#.-]{0,149}$/.test(v);
const text=(v,min,max)=>typeof v==='string'&&v.trim().length>=min&&v.length<=max;
const get=async(db,t,k)=>(await db.send(new GetCommand({TableName:t,Key:k,ConsistentRead:true,...(t===D?{ProjectionExpression:'#p,#s',ExpressionAttributeNames:{'#p':'pk','#s':'sk'}}:{})}))).Item;
const key=(branch,sk)=>({pk:'MERCHANT_CORRECTIONS#'+branch,sk});
function check(table,k,row){
 const n={},v={};let condition='';
 for(const [i,f]of [...new Set([...Object.keys(row),...(table===B?['deletionRequestId','deletedAt','isDeleted']:[])])].entries()){n['#f'+i]=f;condition+=(condition?' AND ':'');if(row[f]===undefined)condition+='attribute_not_exists(#f'+i+')';else {v[':v'+i]=row[f];condition+='#f'+i+'=:v'+i;}}
 return {ConditionCheck:{TableName:table,Key:k,ConditionExpression:condition,ExpressionAttributeNames:n,ExpressionAttributeValues:v}};
}
const put=(row,old)=>({Put:{TableName:P,Item:row,...(old?{ConditionExpression:'#v=:v',ExpressionAttributeNames:{'#v':'version'},ExpressionAttributeValues:{':v':old.version}}:{ConditionExpression:'attribute_not_exists(pk)'})}});
async function ownershipRevision(db,branchId){
 const Key={pk:'MERCHANT_PAYOUT#OWNERSHIP_REVISION#'+branchId,sk:'META'};
 const previous=await get(db,P,Key);
 if(previous&&(!Number.isSafeInteger(previous.revision)||previous.revision<1||previous.revision>=Number.MAX_SAFE_INTEGER)){
  fail('CORRECTION_OWNERSHIP_REVISION_INVALID');
 }
 return {Put:{
  TableName:P,Item:{...Key,revision:(previous?.revision??0)+1},
  ConditionExpression:previous?'revision=:revision':'attribute_not_exists(pk)',
  ...(previous?{ExpressionAttributeValues:{':revision':previous.revision}}:{}),
 }};
}
function sealed(row){const {digest,...v}=row||{};return typeof digest==='string'&&digest===hash(v);}
function position(row,branch,owner){
 if(!row)return {...key(branch,'POSITION'),kind:'MERCHANT_CORRECTION_POSITION',branchId:branch,ownerId:owner,creditIqd:0,debtIqd:0,creditPaidIqd:0,debtRecoveredIqd:0,version:0};
 if(row.kind!=='MERCHANT_CORRECTION_POSITION'||row.branchId!==branch||row.ownerId!==owner||!Number.isSafeInteger(row.version)||row.version<1||['creditIqd','debtIqd','creditPaidIqd','debtRecoveredIqd'].some(k=>!Number.isSafeInteger(row[k])||row[k]<0)||row.creditPaidIqd>row.creditIqd||row.debtRecoveredIqd>row.debtIqd)fail('CORRECTION_POSITION_INVALID');return row;
}
function movementPeriod(input){
 if(input.movementFrom===undefined&&input.movementTo===undefined)return null;
 function boundary(day){
  if(typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day))fail('CORRECTION_INVALID_PERIOD',400);
  const utc=Date.parse(day+'T00:00:00.000Z');
  if(!Number.isFinite(utc)||new Date(utc).toISOString().slice(0,10)!==day)fail('CORRECTION_INVALID_PERIOD',400);
  return utc-10800000;
 }
 const from=boundary(input.movementFrom),to=boundary(input.movementTo)+86400000;
 if(to<=from||to-from>93*86400000)fail('CORRECTION_INVALID_PERIOD',400);
 return {from:new Date(from).toISOString(),to:new Date(to).toISOString()};
}
const present=row=>({cashMovement:row.status==='POSTED'?row.cashMovement??null:null,
 originalBatchId:row.originalBatchId??null,lastSettledAt:row.lastSettledAt??null,goodsRefund:row.goodsRefund??null,settledIqd:row.settledIqd??0,reservedIqd:row.reservedIqd??0,remainingIqd:row.amountIqd-(row.settledIqd??0),settlementProgress:row.status==='POSTED'?((row.settledIqd??0)===row.amountIqd?'SETTLED':(row.settledIqd??0)>0?'PARTIALLY_SETTLED':'UNSETTLED'):null,lastSettlementPayoutId:row.lastSettlementPayoutId||null,caseLink:row.caseLink||null,correctionId:row.correctionId,orderId:row.orderId,originalPayoutId:row.originalPayoutId,direction:row.direction,amountIqd:row.amountIqd,status:row.status,version:row.version,reference:row.reference,reason:row.reason,decisionReason:row.decisionReason||null,createdAt:row.createdAt,decidedAt:row.decidedAt||null,financialPosting:row.status==='POSTED',payoutPerformed:false});
function delegatedView(row){
 const {cashMovement,originalBatchId,lastSettlementPayoutId,settledIqd,remainingIqd,
  settlementProgress,correctionId,orderId,direction,amountIqd,status}=present(row);
 return {cashMovement,originalBatchId,lastSettlementPayoutId,settledIqd,remainingIqd,
  settlementProgress,correctionId,orderId,direction,amountIqd,status};
}
async function orderBudgetMovements(db,branch,orderId){
 const order=await get(db,'WizzOrders',{PK:'ORDER#'+orderId,SK:'META'});
 if(order?.orderId!==orderId||order.storeId!==branch||order.isDeleted||
    order.deletedAt||order.deletionRequestId)return [];
 const pin=order.commercialPricing?.funding?.campaignBudget;
 if(!pin)return [];
 const money=value=>Number.isSafeInteger(value)&&value>=0;
 const date=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))
  ?new Date(value).toISOString():null;
 const [commitment,unitRefunds]=await Promise.all([
  get(db,H,{orderId,sk:'FULL_CASH_FUNDING_COMMITMENT'}),
  get(db,H,{orderId,sk:'POST_DELIVERY_UNIT_REFUNDS'}),
 ]);
 const start=date(commitment?.createdAt);
 if(commitment?.kind!=='FULL_CASH_FUNDING_COMMITMENT'||commitment.orderId!==orderId||
    commitment.branchId!==branch||pin.branchId!==branch||!id(pin.campaignId)||
    !order.financialSnapshot?.digest||commitment.snapshotDigest!==order.financialSnapshot.digest||
    hash(commitment.campaignBudget??null)!==hash(pin)||!start||
    !money(pin.merchantIqd)||!money(pin.platformIqd))return null;
 const shares={merchantIqd:pin.merchantIqd,platformIqd:pin.platformIqd};
 const movements=[{kind:'RESERVE',at:start,...shares}];
 const finalKind={CONSUMED:'CONSUME',RELEASED:'RELEASE'}[commitment.status];
 const finalAt=date(commitment.consumedAt??commitment.releasedAt);
 if(finalKind){
  if(!finalAt||finalAt<start)return null;
  movements.push({kind:finalKind,at:finalAt,...shares});
 }else if(commitment.status!=='COMMITTED')return null;
 if(unitRefunds){
  const allocation=order.commercialPricing?.goodsDiscountAllocation?.digest;
  if(!allocation||unitRefunds.kind!=='POST_DELIVERY_UNIT_REFUNDS'||unitRefunds.orderId!==orderId||
     unitRefunds.branchId!==branch||unitRefunds.allocationDigest!==allocation||!Array.isArray(unitRefunds.refunds))return null;
  const refunded=new Set();
  let merchant=0,platform=0;
  for(const refund of unitRefunds.refunds){
   const {refundId,merchantFundingReversedIqd,platformFundingReversedIqd}=refund;
   if(refund.status!=='PAID'&&refund.status!=='RESOLVED')continue;
   const at=date(refund.at);
   if(finalKind!=='CONSUME'||!at||at<finalAt||!id(refundId)||refunded.has(refundId)||
      !money(merchantFundingReversedIqd)||!money(platformFundingReversedIqd))return null;
   refunded.add(refundId);
   merchant+=merchantFundingReversedIqd;
   platform+=platformFundingReversedIqd;
   if(merchant>shares.merchantIqd||platform>shares.platformIqd)return null;
   if(merchantFundingReversedIqd||platformFundingReversedIqd)
    movements.push({kind:'REVERSE',at,refundId,
     merchantIqd:merchantFundingReversedIqd,platformIqd:platformFundingReversedIqd});
  }
 }
 return movements.sort((a,b)=>a.at.localeCompare(b.at));
}
function matches(method,input){return method==='GET'?['settlement-corrections','correction-policy','goods-refund-source'].includes(input?.view):actions.has(input?.action);}
async function route(ctx,principal,method,input){
 if(!input||Array.isArray(input)||!id(input.branchId))fail('CORRECTION_INVALID_REQUEST',400);
 const {db}=ctx;const branch=input.branchId,staff=principal.staff,owner=principal.owner,delegated=principal.delegatedRead;
 if([staff,owner,delegated].filter(Boolean).length!==1||principal.merchantStaff||
    delegated&&(method!=='GET'||input.view!=='settlement-corrections'))fail('CORRECTION_PERMISSION_REQUIRED',403);
 const authority=staff?runtime.createMerchantSettlementAuthority({db,principal:staff}):null;
 async function access(write=false,approve=false,amount=0){
  const guards=[];let actor,delegatedOwner;
  if(delegated){const scoped=await delegated(branch,'READ');actor=scoped.actorId;delegatedOwner=scoped.ownerId;guards.push(...scoped.guards);}
  else if(staff){const a=await authority(branch,write?'CREATE':'READ');actor=a.actorId;guards.push(...a.guards);
   if(approve){const employee=await get(db,'staging-PlatformStaff',{pk:'EMPLOYEE#'+actor,sk:'PROFILE'});if(!employee||!allowed(employee,'finance.approve')||!Number.isSafeInteger(employee.approvalLimit)||employee.approvalLimit<amount)fail('CORRECTION_APPROVAL_LIMIT',403);}
  }else{if(write)fail('CORRECTION_PERMISSION_REQUIRED',403);await owner.revalidate();actor=owner.subjectId;}
  const b=await get(db,B,{businessId:branch});
  if(!b||b.status!=='approved'||b.businessId!==branch||b.ownerId!==b.cognitoUserId||b.deletionRequestId!=null||b.deletedAt!=null||b.isDeleted===true||owner&&b.ownerId!==actor||delegated&&b.ownerId!==delegatedOwner)fail('CORRECTION_BRANCH_UNAVAILABLE',404);
  guards.push(check(B,{businessId:branch},b));
  for(const pk of ['ACCOUNT_LIFECYCLE#MERCHANT#'+b.ownerId,'BUSINESS_LIFECYCLE#MERCHANT#'+branch]){const k={pk,sk:'META'};if(await get(db,D,k))fail('CORRECTION_BRANCH_UNAVAILABLE',404);guards.push({ConditionCheck:{TableName:D,Key:k,ConditionExpression:'attribute_not_exists(pk)'}});}
  return {actor,b,guards};
 }
 const a=await access(method!=='GET');
 if(method==='GET'&&input.view==='goods-refund-source'){
  if(!staff)fail('CORRECTION_PERMISSION_REQUIRED',403);
  if(!goodsRefund.enabled())fail('GOODS_UNIT_REFUND_DISABLED',409);
  if(Object.keys(input).sort().join(',')!=='branchId,orderId,view'||!id(input.orderId))fail('CORRECTION_INVALID_REQUEST',400);
  const source=await proof(input.orderId,{goods:true}),orderPos=await get(db,P,key(branch,'ORDER#'+input.orderId));
  const totals=goodsTotals(source,input.orderId,orderPos);
  if(totals.goodsRefundPendingId)fail('GOODS_UNIT_REFUND_PENDING',409);
  const lines=await goodsRefund.selectableLines({runtime,db,caseDb:ctx.caseDb||db,hash,branch,orderId:input.orderId,
   history:totals.goodsRefundHistory??[],payable:source.payable});
  const complaint=await get(ctx.caseDb||db,H,{orderId:input.orderId,sk:'CUSTOMER_POST_DELIVERY'});
  const freeReturnCaseId=complaint?.branchId===branch&&complaint.goodsReturn&&
   ['IN_REVIEW','WAITING_CUSTOMER'].includes(complaint.state)?complaint.caseId:null;
  const fresh=await access();
  if(hash(fresh.guards)!==hash(a.guards)||fresh.actor!==a.actor)fail('CORRECTION_AUTHORIZATION_CHANGED');
  const freeReview=totals.goodsRefundReview;
  return {orderId:input.orderId,lines,freeReturnCaseId,
   ...(freeReturnCaseId&&freeReview?.freeReturnCaseId===freeReturnCaseId?{freeReturnReviewId:freeReview.refundId}:{})};
 }
 if(method==='GET'&&input.view==='correction-policy'){
  if(Object.keys(input).some(k=>!['view','branchId'].includes(k)))fail('CORRECTION_INVALID_REQUEST',400);
  const policy=await get(db,P,policyKey);await db.send(new TransactWriteCommand({TransactItems:[...a.guards,policy?check(P,policyKey,policy):{ConditionCheck:{TableName:P,Key:policyKey,ConditionExpression:'attribute_not_exists(pk)'}}]}));
  return {policy:{version:policy?.version??0,recoveryMode:policy?.recoveryMode??'OFFSET_NEXT_SETTLEMENT',applyCredits:true,persisted:!!policy}};
 }
 if(method==='GET'){
  const {orderId}=input;
  if(Object.keys(input).some(k=>!['view','branchId','cursor','movementFrom','movementTo','orderId'].includes(k))||
     orderId!==undefined&&!id(orderId))fail('CORRECTION_INVALID_REQUEST',400);
  let cursor;
  if(input.cursor){
   try{
    if(typeof input.cursor!=='string'||input.cursor.length>2000)throw Error();
    const {orderId:cursorOrderId,...keyFields}=JSON.parse(Buffer.from(input.cursor,'base64url').toString());
    if(cursorOrderId!==orderId||Object.keys(keyFields).sort().join(',')!=='pk,sk'||
       keyFields.pk!==key(branch,'').pk||!/^REQUEST#[a-f0-9-]{36}$/.test(keyFields.sk))throw Error();
    cursor=keyFields;
   }catch{fail('CORRECTION_INVALID_CURSOR',400);}
  }
  const period=movementPeriod(input);
  const old=await get(db,P,key(branch,'POSITION')),pos=position(old,branch,a.b.ownerId);
  const page=await db.send(new QueryCommand({TableName:P,ConsistentRead:true,
   KeyConditionExpression:'pk=:p AND begins_with(sk,:s)',
   ExpressionAttributeValues:{':p':key(branch,'').pk,':s':'REQUEST#',...(orderId?{':order':orderId}:{})},
   ...(orderId?{FilterExpression:'orderId=:order'}:{}),Limit:25,...(cursor?{ExclusiveStartKey:cursor}:{})}));
  const rows=(page.Items||[]).filter(row=>orderId===undefined||row.orderId===orderId);
  for(const row of rows){if(row.ownerId!==a.b.ownerId||row.branchId!==branch)fail('CORRECTION_OWNER_CHANGED');if(row.status==='POSTED'&&!(row.amountIqd===0&&row.goodsRefund?.channel==='NON_CASH')){if(!Number.isSafeInteger(row.settledIqd??0)||!Number.isSafeInteger(row.reservedIqd??0)||(row.settledIqd??0)<0||(row.reservedIqd??0)<0||(row.settledIqd??0)+(row.reservedIqd??0)>row.amountIqd)fail('CORRECTION_PROOF_INVALID');const j=await get(db,P,key(branch,'JOURNAL#'+row.correctionId));if(!sealed(j)||j.requestDigest!==row.requestDigest||j.correctionId!==row.correctionId||['branchId','ownerId','orderId','originalPayoutId','direction','amountIqd'].some(k=>j[k]!==row[k])||hash(j.cashMovement??null)!==hash(row.cashMovement??null))fail('CORRECTION_PROOF_INVALID');}}
  const visible=rows.filter(row=>!period||(row.status==='POSTED'&&row.cashMovement?.at>=period.from&&row.cashMovement.at<period.to));
  const items=await Promise.all(visible.map(async row=>{
   const result=delegated?delegatedView(row):present(row);
   if(!orderId||row.status!=='POSTED'||!id(row.lastSettlementPayoutId))return result;
   const paid=await get(db,P,{pk:'MERCHANT_PAYOUT_PAID#'+row.lastSettlementPayoutId,sk:'META'});
   const applied=Array.isArray(paid?.correctionSettlement?.allocations)&&
    paid.correctionSettlement.allocations.some(line=>line.correctionId===row.correctionId&&
     line.requestDigest===row.requestDigest&&line.direction===row.direction&&
     Number.isSafeInteger(line.amountIqd)&&line.amountIqd>0&&line.amountIqd<=row.settledIqd);
   if(paid?.kind==='MERCHANT_PAYOUT_PAID_JOURNAL'&&paid.status==='PAID'&&sealed(paid)&&
      paid.branchId===branch&&paid.ownerId===a.b.ownerId&&paid.payoutId===row.lastSettlementPayoutId&&
      id(paid.batchId)&&applied)result.lastSettlementBatchId=paid.batchId;
   return result;
  }));
  const budgetMovements=orderId?await orderBudgetMovements(db,branch,orderId):undefined;
  const fresh=await access();if(fresh.actor!==a.actor||fresh.b.ownerId!==a.b.ownerId)fail('CORRECTION_AUTHORIZATION_CHANGED');
  const positionGuard=old?[check(P,key(branch,'POSITION'),old)]:[{ConditionCheck:{TableName:P,Key:key(branch,'POSITION'),ConditionExpression:'attribute_not_exists(pk)'}}];await db.send(new TransactWriteCommand({TransactItems:[...fresh.guards,...positionGuard]}));
  return {goodsRefundCorrectionsEnabled:!!staff&&goodsRefund.enabled(),items,
   ...(budgetMovements!==undefined?{budgetMovements:budgetMovements===null?null:
    budgetMovements.filter(row=>!period||row.at>=period.from&&row.at<period.to)}:{}),
   position:{creditIqd:pos.creditIqd-pos.creditPaidIqd,debtIqd:pos.debtIqd-pos.debtRecoveredIqd,creditReservedIqd:pos.creditReservedIqd??0,debtReservedIqd:pos.debtReservedIqd??0,version:pos.version},nextCursor:page.LastEvaluatedKey?Buffer.from(JSON.stringify({...page.LastEvaluatedKey,...(orderId?{orderId}:{})})).toString('base64url'):null,operationalWalletChanged:false};
 }
 if(method!=='POST'||!actions.has(input.action)||!uuid(input.requestId))fail('CORRECTION_INVALID_REQUEST',400);
 const digest=hash(input),eventKey=key(branch,'EVENT#'+input.requestId),prior=await get(db,P,eventKey);
 if(prior){if(prior.requestDigest!==digest||prior.actorId!==a.actor||prior.ownerId!==a.b.ownerId)fail('CORRECTION_REQUEST_CONFLICT');return {...prior.receipt,replayed:true};}
 const at=new Date().toISOString();
 if(['LINK_CORRECTION_CASE','COMPLETE_CORRECTION_CASE'].includes(input.action)){
  if(Object.keys(input).some(k=>!['action','branchId','requestId','orderId','caseId','caseKey','caseVersion','correctionId','appealId','reason'].includes(k))||!id(input.orderId)||!id(input.caseId)||!(/^(RETURN#[1-9][0-9]{0,2}|CUSTOMER_CANCELLATION|MERCHANT_CANCELLATION)$/.test(input.caseKey||''))||!Number.isSafeInteger(input.caseVersion)||input.caseVersion<1||!text(input.reason,5,1000)||input.action==='LINK_CORRECTION_CASE'&&!uuid(input.correctionId)||input.appealId!==undefined&&!uuid(input.appealId))fail('CORRECTION_INVALID_REQUEST',400);
  const fresh=await access(true,true,0);if(fresh.actor!==a.actor||hash(fresh.guards)!==hash(a.guards))fail('CORRECTION_AUTHORIZATION_CHANGED');
  const result=await require('./merchant-correction-cases')({db:ctx.caseDb||db,input,branch,ownerId:a.b.ownerId,actorId:a.actor,at,hash,check,put,fail});
  const event={...eventKey,kind:'MERCHANT_CORRECTION_EVENT',ownerId:a.b.ownerId,actorId:a.actor,requestDigest:digest,receipt:result.receipt,createdAt:at};
  await db.send(new TransactWriteCommand({TransactItems:[...fresh.guards,await ownershipRevision(db,branch),...result.ops,put(event),{Put:{TableName:'staging-AuditLog',Item:{datePartition:'date#'+at.slice(0,10).replace(/-/g,''),sk:'CORRECTION_CASE#'+input.requestId,logId:input.requestId,actorId:a.actor,action:input.action,branchId:branch,orderId:input.orderId,caseId:input.caseId,reason:input.reason.trim(),createdAt:at,financialPosting:false},ConditionExpression:'attribute_not_exists(sk)'}}]}));return result.receipt;
 }
 if(input.action==='SET_CORRECTION_POLICY'){
  if(Object.keys(input).some(k=>!['action','branchId','requestId','baseVersion','recoveryMode','reason'].includes(k))||!Number.isSafeInteger(input.baseVersion)||!['OFFSET_NEXT_SETTLEMENT','MANUAL_COLLECTION'].includes(input.recoveryMode)||!text(input.reason,5,1000))fail('CORRECTION_INVALID_REQUEST',400);
  const oldPolicy=await get(db,P,policyKey);if((oldPolicy?.version??0)!==input.baseVersion)fail('CORRECTION_STATE_CHANGED');
  const fresh=await access(true,true,0);if(fresh.actor!==a.actor||hash(fresh.guards)!==hash(a.guards))fail('CORRECTION_AUTHORIZATION_CHANGED');
  const policy={...policyKey,kind:'MERCHANT_CORRECTION_POLICY',version:input.baseVersion+1,recoveryMode:input.recoveryMode,applyCredits:true,updatedAt:at,updatedBy:a.actor,reason:input.reason.trim()};const receipt={policy:{version:policy.version,recoveryMode:policy.recoveryMode,applyCredits:true,persisted:true}};
  const audit={datePartition:'date#'+at.slice(0,10).replace(/-/g,''),sk:'CORRECTION_POLICY#'+input.requestId,logId:input.requestId,actorId:a.actor,action:input.action,createdAt:at,reason:input.reason.trim(),before:oldPolicy||null,after:policy};
  await db.send(new TransactWriteCommand({TransactItems:[...fresh.guards,await ownershipRevision(db,branch),put(policy,oldPolicy),put({...eventKey,kind:'MERCHANT_CORRECTION_EVENT',ownerId:a.b.ownerId,actorId:a.actor,requestDigest:digest,receipt,createdAt:at}),{Put:{TableName:'staging-AuditLog',Item:audit,ConditionExpression:'attribute_not_exists(sk)'}}]}));return receipt;
 }
 let row,old,ops=[],approve=false,amount=0;
 async function proof(orderId,{goods=false,rejecting=false}={}){
  const pk={orderId,sk:'MERCHANT_PAYABLE'},payable=await get(db,H,pk);
  if(!payable||payable.orderId!==orderId||payable.branchId!==branch||!Number.isSafeInteger(payable.amount)||payable.amount<=0)fail('CORRECTION_PAID_SOURCE_REQUIRED');
  const guards=[check(H,pk,{settlementBatchId:undefined,settlementLineDigest:undefined,settlementClaimedAt:undefined,paidPayoutId:undefined,paidAt:undefined,...payable})];
  const accrualDigest=hash({orderId,branch,operationId:payable.operationId,journalDigest:payable.journalDigest,amount:payable.amount});
  if(goods&&payable.status==='LOCKED_PENDING_SETTLEMENT'&&payable.financialSchemaVersion===4&&payable.kind==='MERCHANT_ORDER_PAYABLE'){
   if(!rejecting&&(payable.settlementBatchId!=null||payable.settlementLineDigest!=null||payable.settlementClaimedAt!=null))
    fail('GOODS_UNIT_REFUND_SETTLEMENT_CLAIMED');
   return {payable,guards,accrualDigest,sourceDigest:accrualDigest};
  }
  if(payable.status!=='PAID')fail('CORRECTION_PAID_SOURCE_REQUIRED');
  const jk={pk:'MERCHANT_PAYOUT_PAID#'+payable.paidPayoutId,sk:'META'},journal=await get(db,P,jk);
  runtime.verifyMerchantPayoutJournal(journal,branch,payable);
  if(journal.ownerId!==a.b.ownerId)fail('CORRECTION_OWNER_CHANGED');
  return {payable,guards:[...guards,check(P,jk,journal)],accrualDigest,sourceDigest:hash({payable,journal})};
 }
 async function goodsProof(orderId,refundId,lines,source,orderPos){
  return goodsRefund.verify({runtime,db,caseDb:ctx.caseDb||db,get,check,hash,branch,orderId,refundId,lines,
   history:orderPos?.goodsRefundHistory??[],payable:source.payable});
 }
 function goodsTotals(source,orderId,orderPos){
  const originalPayoutId=source.payable.paidPayoutId??null;
  if(orderPos){
   const pendingSource=orderPos.originalPayoutId===null;
   const matchesSource=pendingSource?orderPos.sourceDigest===source.accrualDigest:
    orderPos.originalPayoutId===originalPayoutId&&orderPos.sourceDigest===source.sourceDigest;
   if(orderPos.kind!=='MERCHANT_CORRECTION_ORDER_TOTALS'||orderPos.ownerId!==a.b.ownerId||!matchesSource)
    fail('CORRECTION_PAID_PROOF_CHANGED');
  }
  return {...key(branch,'ORDER#'+orderId),kind:'MERCHANT_CORRECTION_ORDER_TOTALS',branchId:branch,ownerId:a.b.ownerId,
   creditIqd:0,debtIqd:0,...orderPos,originalPayoutId,sourceDigest:source.sourceDigest,version:(orderPos?.version??0)+1};
 }
 if(['REQUEST_GOODS_REFUND_CORRECTION','REQUEST_FREE_GOODS_RETURN_CORRECTION'].includes(input.action)){
  const free=input.action==='REQUEST_FREE_GOODS_RETURN_CORRECTION';
  if(!goodsRefund.enabled())fail('GOODS_UNIT_REFUND_DISABLED');
  if(Object.keys(input).sort().join(',')!==(free?'acceptedLines,action,branchId,caseId,orderId,reason,reference,refundId,requestId':
    'acceptedLines,action,branchId,orderId,reason,reference,refundId,requestId')||
    (free&&!id(input.caseId))||!id(input.orderId)||!uuid(input.refundId)||!text(input.reason,5,1000)||!text(input.reference,3,200))fail('CORRECTION_INVALID_REQUEST',400);
  const source=await proof(input.orderId,{goods:true}),ok=key(branch,'ORDER#'+input.orderId),orderPos=await get(db,P,ok);
  const totals=goodsTotals(source,input.orderId,orderPos);
  if(totals.goodsRefundPendingId)fail('GOODS_UNIT_REFUND_PENDING');
  if(totals.goodsRefundReview && totals.goodsRefundReview.refundId!==input.refundId)
   fail('GOODS_UNIT_REFUND_RECONCILIATION_REQUIRED');
  const planned=free
   ?await goodsRefund.verifyFree({runtime,db,caseDb:ctx.caseDb||db,get,check,hash,branch,orderId:input.orderId,
     refundId:input.refundId,lines:input.acceptedLines,caseId:input.caseId,payable:source.payable})
   :await goodsProof(input.orderId,input.refundId,input.acceptedLines,source,totals);
  if(totals.goodsRefundReview && totals.goodsRefundReview.evidenceDigest!==hash(planned.evidence))
   fail('GOODS_UNIT_REFUND_RECONCILIATION_REQUIRED');
  const amountIqd=planned.evidence.merchantReceivableDecreaseIqd;
  if(totals.debtIqd+amountIqd>source.payable.amount)fail('CORRECTION_EXCEEDS_ORIGINAL_PAID');
  row={...key(branch,'REQUEST#'+input.requestId),kind:'MERCHANT_SETTLEMENT_CORRECTION',correctionId:input.requestId,
   branchId:branch,ownerId:a.b.ownerId,orderId:input.orderId,originalPayoutId:totals.originalPayoutId,
   originalBatchId:source.payable.settlementBatchId??null,sourceDigest:totals.sourceDigest,
   ...(totals.originalPayoutId?{originalPaidIqd:source.payable.amount}:{originalPayableIqd:source.payable.amount}),
   direction:'DEBIT',amountIqd,reference:input.reference.trim(),reason:input.reason.trim(),status:'PENDING_APPROVAL',
   version:1,requestedBy:a.actor,requestDigest:digest,createdAt:at,goodsRefund:planned.evidence,acceptedLines:input.acceptedLines};
  ops.push(...source.guards,...planned.guards,put({...totals,goodsRefundPendingId:row.correctionId},orderPos),put(row));
 }else if(input.action==='REQUEST_SETTLEMENT_CORRECTION'){
  if(Object.keys(input).some(k=>!['action','branchId','requestId','orderId','direction','amountIqd','reference','reason'].includes(k))||!id(input.orderId)||!['CREDIT','DEBIT'].includes(input.direction)||!Number.isSafeInteger(input.amountIqd)||input.amountIqd<=0||!text(input.reason,5,1000)||!text(input.reference,3,200))fail('CORRECTION_INVALID_REQUEST',400);
  const source=await proof(input.orderId);if(input.amountIqd>source.payable.amount)fail('CORRECTION_EXCEEDS_ORIGINAL_PAID');
  row={...key(branch,'REQUEST#'+input.requestId),kind:'MERCHANT_SETTLEMENT_CORRECTION',correctionId:input.requestId,branchId:branch,ownerId:a.b.ownerId,orderId:input.orderId,originalPayoutId:source.payable.paidPayoutId,originalBatchId:source.payable.settlementBatchId,originalPaidIqd:source.payable.amount,sourceDigest:source.sourceDigest,direction:input.direction,amountIqd:input.amountIqd,reference:input.reference.trim(),reason:input.reason.trim(),status:'PENDING_APPROVAL',version:1,requestedBy:a.actor,requestDigest:digest,createdAt:at};ops.push(...source.guards,put(row));
 }else{
  if(Object.keys(input).some(k=>!['action','branchId','requestId','correctionId','version','reason'].includes(k))||!uuid(input.correctionId)||!Number.isSafeInteger(input.version)||!text(input.reason,5,1000))fail('CORRECTION_INVALID_REQUEST',400);
  old=await get(db,P,key(branch,'REQUEST#'+input.correctionId));if(!old||old.branchId!==branch||old.ownerId!==a.b.ownerId||old.version!==input.version||old.status!=='PENDING_APPROVAL')fail('CORRECTION_STATE_CHANGED');
  approve=true;amount=old.amountIqd;
  const posting=input.action==='APPROVE_SETTLEMENT_CORRECTION';
  const source=await proof(old.orderId,{goods:!!old.goodsRefund,rejecting:!posting});
  const pendingSource=!!old.goodsRefund&&old.originalPayoutId===null;
  if((pendingSource?source.accrualDigest:source.sourceDigest)!==old.sourceDigest)fail('CORRECTION_PAID_PROOF_CHANGED');
  ops.push(...source.guards);
  row={...old,status:posting?'POSTED':'REJECTED',version:old.version+1,decidedBy:a.actor,decisionReason:input.reason.trim(),decidedAt:at};
  const ok=key(branch,'ORDER#'+old.orderId),orderPos=await get(db,P,ok);
  const totals=goodsTotals(source,old.orderId,orderPos);
  if(old.goodsRefund){
   if(totals.goodsRefundPendingId!==old.correctionId)fail('CORRECTION_STATE_CHANGED');
   if(posting){
    // The flag controls intake. A saved case already represents cash paid out.
    const planned=old.goodsRefund.channel==='NON_CASH'
     ?await goodsRefund.verifyFree({runtime,db,caseDb:ctx.caseDb||db,get,check,hash,branch,orderId:old.orderId,
       refundId:old.goodsRefund.refundId,lines:old.acceptedLines,caseId:old.goodsRefund.caseId,payable:source.payable,postAt:at})
     :await goodsProof(old.orderId,old.goodsRefund.refundId,old.acceptedLines,source,totals);
    if(hash(planned.evidence)!==hash(old.goodsRefund)||planned.evidence.merchantReceivableDecreaseIqd!==amount)
     fail('CORRECTION_PAID_PROOF_CHANGED');
    if(planned.cashMovement)row.cashMovement=planned.cashMovement;
    ops.push(...planned.guards,...(planned.writes??[]));
    totals.goodsRefundHistory=[...(totals.goodsRefundHistory??[]),{refundId:old.goodsRefund.refundId,correctionId:old.correctionId,units:old.goodsRefund.units}];
    delete totals.goodsRefundReview;
   }else{
    totals.goodsRefundReview={refundId:old.goodsRefund.refundId,evidenceDigest:hash(old.goodsRefund),rejectedCorrectionId:old.correctionId,
     ...(old.goodsRefund.channel==='NON_CASH'?{freeReturnCaseId:old.goodsRefund.caseId}:{})};
   }
   delete totals.goodsRefundPendingId;
   if(!posting)ops.push(put(totals,orderPos));
  }
  if(posting&&amount>0){
   const policy=await get(db,P,policyKey);if(!policy)ops.push(put({...policyKey,kind:'MERCHANT_CORRECTION_POLICY',version:1,recoveryMode:'OFFSET_NEXT_SETTLEMENT',applyCredits:true,updatedAt:at,updatedBy:a.actor,reason:'السياسة الافتراضية المعتمدة: الخصم من التسويات القادمة وترحيل المتبقي'}));
   const oldPos=await get(db,P,key(branch,'POSITION')),pos=position(oldPos,branch,a.b.ownerId);
   const field=old.direction==='CREDIT'?'creditIqd':'debtIqd',sum=(orderPos?.[field]||0)+amount;if(!Number.isSafeInteger(sum)||sum>(old.originalPaidIqd??old.originalPayableIqd))fail('CORRECTION_EXCEEDS_ORIGINAL_PAID');
   const total=pos[field]+amount;if(!Number.isSafeInteger(total)||total>1000000000000)fail('CORRECTION_POSITION_LIMIT');
   const lines=old.goodsRefund?goodsRefund.journalLines(old.goodsRefund,branch):old.direction==='CREDIT'?[{account:'MERCHANT_CORRECTION_EXPENSE',side:'DEBIT',amountIqd:amount},{account:'MERCHANT_CORRECTION_PAYABLE',side:'CREDIT',amountIqd:amount,dimension:branch}]:[{account:'MERCHANT_CORRECTION_RECEIVABLE',side:'DEBIT',amountIqd:amount,dimension:branch},{account:'MERCHANT_CORRECTION_RECOVERY',side:'CREDIT',amountIqd:amount}];
   const body={...key(branch,'JOURNAL#'+old.correctionId),kind:'MERCHANT_POST_PAYOUT_CORRECTION_JOURNAL',status:'POSTED',schemaVersion:1,branchId:branch,ownerId:a.b.ownerId,correctionId:old.correctionId,orderId:old.orderId,originalPayoutId:old.originalPayoutId,originalBatchId:old.originalBatchId,sourceDigest:old.sourceDigest,requestDigest:old.requestDigest,direction:old.direction,amountIqd:amount,...(old.goodsRefund?{goodsRefund:old.goodsRefund}:{}),...(row.cashMovement?{cashMovement:row.cashMovement}:{}),lines,debitIqd:amount,creditIqd:amount,actorId:a.actor,reason:input.reason.trim(),createdAt:at};
   ops.push(put({...body,digest:hash(body)}),put({...pos,[field]:total,version:pos.version+1,updatedAt:at},oldPos),put({...totals,[field]:sum},orderPos));
  }
  if(posting&&amount===0)ops.push(put(totals,orderPos));
  ops.push(put(row,old));
 }
 const fresh=await access(true,approve,amount);if(fresh.actor!==a.actor||hash(fresh.b)!==hash(a.b)||hash(fresh.guards)!==hash(a.guards))fail('CORRECTION_AUTHORIZATION_CHANGED');
 const receipt={correction:present(row),operationalWalletChanged:false,payoutPerformed:false};
 ops.push(put({...eventKey,kind:'MERCHANT_CORRECTION_EVENT',ownerId:a.b.ownerId,actorId:a.actor,requestDigest:digest,receipt,createdAt:at}));
 ops.push({Put:{TableName:'staging-AuditLog',Item:{datePartition:'date#'+at.slice(0,10).replace(/-/g,''),sk:'CORRECTION#'+input.requestId,logId:input.requestId,actorId:a.actor,action:input.action,branchId:branch,correctionId:row.correctionId,amountIqd:row.amountIqd,reason:input.reason.trim(),createdAt:at},ConditionExpression:'attribute_not_exists(sk)'}});
 try{await db.send(new TransactWriteCommand({TransactItems:[...fresh.guards,await ownershipRevision(db,branch),...ops]}));}catch(e){const saved=await get(db,P,eventKey);if(saved?.requestDigest===digest&&saved.actorId===a.actor&&saved.ownerId===a.b.ownerId)return {...saved.receipt,replayed:true};if(e.name==='TransactionCanceledException')fail('CORRECTION_STATE_CHANGED');throw e;}
 return receipt;
}
module.exports={matches,route};
