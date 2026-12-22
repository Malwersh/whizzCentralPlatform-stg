'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {GetCommand,UpdateCommand,TransactWriteCommand}=require('@aws-sdk/lib-dynamodb');
const {createRequire}=require('node:module');
const {resolve}=require('node:path');
const {createServer}=require('node:http');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {fixture:deliveryFixture,at,m}=require('./helpers/delivery-quote-fixture.cjs');
const {fixture:commercialFixture}=require('./helpers/commercial-source-fixture.cjs');
const {fixture:staffFixture,staff,call}=require('../../staff-service/test/helpers/commercial-fixture.cjs');
const {createStagingQuoteOrder}=require('../dist/deliveryQuoteOrder');
const {createStagingCommercialSource}=require('../dist/orderCommercialSource');
const {createStagingOrderGoodsPricing}=require('../dist/orderGoodsPricing');
const {checkoutTables}=require('../dist/checkoutTables');
const {setup}=require('./helpers/driver-financial-fixture.cjs');
const {runDriverProgress}=require('./helpers/driver-progress-handlers.cjs');
const {quoteHash}=require('../dist/deliveryQuoteRecord');
const {createMerchantPendingResponse}=require('../dist/merchantPendingResponse');
const {pendingFields}=require('../merchant-runtime/functions/shared/merchant-response-policy');
const {createFullCashCompletion}=require('../dist/fullCashCompletion');
const {createOrderExceptionPolicy}=require('../dist/orderExceptionPolicy');
const {createCustomerCashCase}=require('../dist/customerCashCase');
const {CASE_POLICY_PK,CASE_POLICY_DEFAULTS}=require('../dist/exceptionCasePolicy');
const {createCustomerOrderComplaints,KEY}=require('../../staff-service/customer-order-complaints');
const {createPostDeliveryGoodsReturns,preparePostDeliveryGoodsReturn}=require('../dist/postDeliveryGoodsReturn');
const {route:correctMerchant}=require('../../staff-service/merchant-corrections');
const {createMerchantSettlementPreviewReader}=require('../dist/merchantSettlementPreview');
const {createMerchantSettlementBatchService}=require('../dist/merchantSettlementBatch');
const {reserveMerchantCorrections}=require('../dist/merchantCorrectionOffsets');
const {exactCheck}=require('../dist/driverFinancialTransaction');
const {seed:seedCashbox}=require('./helpers/cashbox-accounting-251-seed.cjs');
const budget=require('../../staff-service/goods-campaign-budget');


for(const rate of [0,75])test('connected offer, cash collection and refund with commission '+rate+'/1000', async t=>{
 const expectedCommission=[17000,18200].map(amount=>Math.trunc(amount*rate/1000));
 const commission=(numerator)=>({kind:'PERCENT',basis:'AFTER_MERCHANT_DISCOUNT',fixed:null,
  rate:{numerator,denominator:1000},rounding:'TOWARD_ZERO',finalRounding:{incrementIqd:1,mode:'TOWARD_ZERO'}});
 const workspace=process.env.WIZZ_CONNECTED_WORKSPACE||resolve(__dirname,'../../../..');
 const merchant=createRequire(resolve(workspace,'whizzMerchants-stg/backend/functions/discounts/discount_management_handler.js'));
 const {authorizedHandler}=merchant('./discount_management_handler');
 const {merchantLifecycleClient,merchantRequestContext}=merchant('../shared/merchant-lifecycle');
 const customer=createRequire(resolve(workspace,'wizzuser-stg/backend/src/functions/shared/discount-reservation.js'));
 const {resolveDiscount}=customer('./discount-reservation');
 const {catalogItems}=customer('./offer-eligibility');
 const {commercialPreview,requireCommercialConsent}=customer('../create-order/commercial-review');
 for(const [key,value] of Object.entries({
  OFFERS_OWNER_FUNDING_REQUESTS_ENABLED:'true',
  OFFERS_INDEPENDENT_FUNDING_REVIEW_ENABLED:'false',
  OFFERS_GOODS_CAMPAIGN_BUDGET_ENABLED:'true',
  OFFERS_POST_PAYOUT_GOODS_REFUND_ENABLED:'true',
  POST_DELIVERY_GOODS_RETURNS_ENABLED:'true',
  FINANCIAL_SETTLEMENT_MODEL:'FULL_CASH_AT_DELIVERY_V1',
  PLATFORM_ENVIRONMENT:'staging',
  PLATFORM_WRITE_MODE:'DIRECT',
  PLATFORM_DIRECT_OPERATOR_IDS:'11111111-1111-4111-8111-111111111111',
 })){
  const previous=process.env[key];
  process.env[key]=value;
  t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous;});
 }

 t.mock.timers.enable({apis:['Date'],now:at});
 const f=deliveryFixture(),terms=commercialFixture('org1','owner1'),tables=checkoutTables();
 const stores=new Map();
 const identity=(table,key)=>table+'|'+JSON.stringify(key,Object.keys(key).sort());
 const retireKey=(table,row)=>table===tables.holds?{orderId:row.orderId,sk:row.sk}:
  table===tables.merchantDiscounts?{discountId:row.discountId}:{pk:row.pk,sk:row.sk};
 function write(table,row,key=retireKey(table,row)){stores.set(identity(table,key),structuredClone(row));}
 for(const [tag,row] of terms.records){
  const split=tag.indexOf('|');
  const table=tag.slice(0,split),key=JSON.parse(tag.slice(split+1));
  if(key.pk?.startsWith('COMMERCIAL_AGREEMENT#')||key.pk?.startsWith('PERSON#'))write(table,row,key);
 }
 function setCommissionVersion(version, termsCommission){
  const pk='COMMERCIAL_AGREEMENT#a1';
  const previous=stores.get(identity(tables.platform,{pk,sk:'VERSION#1'}));
  const terms={...previous.terms,version,commission:termsCommission};
  const payload={terms,otherCharges:previous.otherCharges,allowedFundingPolicyIds:previous.allowedFundingPolicyIds};
  const termsHash=quoteHash(payload);
  write(tables.platform,{pk,sk:'VERSION#'+version,schemaVersion:1,...payload,termsHash});
  write(tables.platform,{pk,sk:'CURRENT',version,termsHash,status:'ACTIVE'});
  write(tables.platform,{pk,sk:'ACCEPTANCE#'+version,subjectId:'owner1',termsHash,
   acceptedAt:terms.acceptedAt,status:'ACCEPTED'});
  write(tables.policy,{pk,sk:'APPROVAL#'+version,staffId:'staff1',termsHash,approvedAt:terms.approvedAt,status:'APPROVED'});
  f.branch.commercialAgreementVersion=version;
 }
 if(rate)setCommissionVersion(1,commission(rate));
 f.branch.commercialAgreementId='a1';
 f.branch.commercialAgreementVersion=1;
 f.extraLookup=(table,key)=>{
  const row=stores.get(identity(table,key));
  if(row)return row;
  if(table===tables.platform||table===tables.holds||table===tables.merchantDiscounts||
    table===tables.policy&&key.pk!=='OPERATIONAL_SETTINGS#DELIVERY_PRICING')return null;
 };
 f.extraKey=(table,row)=>table===tables.holds||table===tables.merchantDiscounts?retireKey(table,row):undefined;
 f.extraPut=({TableName,Item})=>{
  if(![tables.platform,tables.holds,tables.policy,tables.merchantDiscounts].includes(TableName))return false;
  write(TableName,Item);return true;
 };
 f.extraUpdate=op=>{
  assert.equal(op.TableName,tables.merchantDiscounts);
  assert.match(op.UpdateExpression,/^SET #u0=:next$/);
  f.lookup(op.TableName,op.Key).usage_count=op.ExpressionAttributeValues[':next'];
 };
 write(tables.platform,{pk:'BRANCH#b1',sk:'MENU_VERSION#ACTIVE',publishedVersion:'v1'});
 for(const [productId,price] of [['meal',15000],['side',5000]]){
  const product={productId,businessId:'b1',name:productId,categoryId:'cat',price,isAvailable:true};
  write(tables.products,product,{productId});
  write(tables.platform,{pk:'BRANCH#b1',sk:'MENU_VERSION#v1#PRODUCT#'+productId,version:'v1',product});
 }
 write(tables.categories,{categoryId:'cat',businessId:'b1',isActive:true},{categoryId:'cat'});

 const owner={kind:'OWNER',sub:'owner1'};
 const manager=staff('platform-admin','platform_manager');
 manager.actor.roles.push('commercial_editor','commercial_approver');
 write(tables.policy,{pk:'EMPLOYEE#platform-admin',sk:'PROFILE',...manager.actor});
 const staffContext=staffFixture();
 Object.assign(staffContext.ctx,{db:f.db,employee:async()=>manager.actor,now:()=>new Date(f.time).toISOString()});
 const from='2026-10-01T00:00:00.000Z',to='2026-11-01T00:00:00.000Z';
 const ownerOffer=event=>merchantRequestContext.run({sub:owner.sub,ownerId:owner.sub,businessId:'b1'},()=>
  authorizedHandler(f.db,event));
 const created=await ownerOffer({path:'/discounts',httpMethod:'POST',body:JSON.stringify({
   title:'عرض نقدي متصل',type:'percentage',value:15,maxDiscountAmount:3000,usageLimit:100,
   selfBudgetIqd:10000,validFrom:from,validTo:to,clientRequestId:randomUUID(),
  })});
 assert.equal(created.statusCode,201,created.body);
 const {discountId}=JSON.parse(created.body).discount;
 const readFundingState=async ()=>{
  const response=await ownerOffer({path:'/discounts/'+discountId,httpMethod:'GET',pathParameters:{discountId}});
  assert.equal(response.statusCode,200,response.body);
  return JSON.parse(response.body).discount.fundingState;
 };
 assert.equal(await readFundingState(),'SELF_FUNDED');
 const selfKey=budget.keyFor(budget.selfScope('b1',discountId).policyId);
 const shareKey=budget.keyFor('share-connected');
 const lifetime=(self,shared)=>{
  return budget.merchantLifetime(budget.read(self,{branchId:'b1'}).merchant,
   shared?budget.read(shared,{branchId:'b1'}).merchant:{reservedIqd:0,consumedIqd:0,reversedIqd:0});
 };
 const assertLifetime=(actual,[reserved,consumed,reversed,net,available])=>
  assert.deepEqual([actual.reservedIqd,actual.consumedIqd,actual.reversedIqd,actual.netIqd,actual.availableIqd],
   [reserved,consumed,reversed,net,available]);
 const localLifetime=()=>lifetime(f.lookup(tables.platform,selfKey),f.lookup(tables.policy,shareKey));
 const staffAction=(principal,input)=>call(staffContext,principal,{businessId:'b1',requestId:randomUUID(),...input});
 await staffAction(owner,{action:'SUBMIT_GOODS_FUNDING_PROPOSAL',campaignId:discountId,campaignVersion:1,
  maximumMerchantIqd:180000,expectedVersion:0,reason:'تمويل حملة الفرع'});
 assert.equal(await readFundingState(),'REQUEST_UNDER_REVIEW');
 const draft=await staffAction(manager,{action:'SAVE_FUNDING',id:'share-connected',baseVersion:0,draftVersion:0,
  businessIds:['b1'],reason:'تمويل مشترك ٦٠/٤٠',budgetAllocation:{merchantIqd:180000,platformIqd:120000},
  values:{campaignId:discountId,campaignVersion:1,source:'MERCHANT',effectiveFrom:from,effectiveTo:to,
   merchantNumerator:60,denominator:100,merchantShareFinalRounding:{incrementIqd:1,mode:'TOWARD_ZERO'}}});
 assert.equal(await readFundingState(),'TERMS_PROPOSED');
 const decision={id:draft.id,hash:draft.hash,draftVersion:draft.draftVersion,baseVersion:0};
 await staffAction(owner,{...decision,action:'ACCEPT_FUNDING'});

 const checkout=createStagingQuoteOrder({db:f.db,authenticateCustomer:f.auth,enableFullCash:true,now:()=>f.time});
 const pricing=createStagingCommercialSource({db:f.db,enableFullCash:true,now:()=>f.time});
 const selectors=[{productId:'meal',quantity:1},{productId:'side',quantity:1}];
 async function fresh(){
  const requestId=randomUUID();
  const quote=await f.create({requestId});
  const request={requestId,quoteId:quote.quoteId,addressId:'a1',branchId:'b1',
   requestContent:{userId:'u1',storeId:'b1',items:selectors,deliveryAddress:{id:'a1',latitude:31.925,longitude:44.457}}};
  return {request,quote,selection:await checkout.prepare(request)};
 }
 async function calculate({selection}){
  const goods=await createStagingOrderGoodsPricing({db:f.db}).price({branchId:'b1',items:selectors});
  const d=await resolveDiscount({db:f.db,branchId:'b1',discountId,subtotal:goods.goodsGross.minorAmount,
   items:catalogItems(goods),deliveryFee:selection.deliveryFeeMinor,allocationFingerprint:goods.fingerprint});
  const result=await pricing.prepare({orderId:selection.orderId,branchId:'b1',items:selectors,tip:m('0'),
   discount:{snapshot:d.snapshot,campaign:d.campaign,allocation:d.allocation},
   quote:{createdAt:selection.createdAt,expiresAt:selection.expiresAt,origin:selection.origin,destination:selection.destination,
    deliveryFeeMinor:selection.deliveryFeeMinor,destinationRegionId:selection.destinationRegionId}});
  return {result,d};
 }
 async function commit({selection},{result,d}){
  const a=result.financialSnapshot.order.allocation;
  return selection.commit({
   PK:'ORDER#'+selection.orderId,SK:'META',orderId:selection.orderId,userId:'u1',userSub:'sub1',storeId:'b1',
   merchantId:'org1',status:'pending',storeStatus:'b1#pending#b1',isGuestOrder:false,currency:'IQD',deliveryType:'delivery',
   createdAt:selection.createdAt,paymentMethod:'cash',paymentStatus:'pending',
   ...pendingFields({createdAt:selection.createdAt},f.branch),
   exceptionPolicy:createOrderExceptionPolicy(selection.createdAt),
   offerSnapshot:d.snapshot,
   offerUsageReservation:{schemaVersion:1,userSub:'sub1',accountReserved:false,customerReserved:false,
    campaign:{id:d.snapshot.discountId,source:d.snapshot.source,createdAt:d.campaign.createdAt??d.campaign.created_at??null}},

   items:result.goodsLines.map(item=>({lineId:item.lineId??item.productId,itemId:item.productId,name:item.productId,quantity:item.quantity,unitPrice:item.unitPrice.minorAmount})),
   deliveryAddress:{lat:31.925,lng:44.457},restaurantLat:31.925,restaurantLng:44.457,
   financialSnapshot:result.financialSnapshot,commercialPricing:{schemaVersion:1,funding:result.funding,
    agreement:result.agreement,goodsDiscountAllocation:result.goodsDiscountAllocation},
   pricing:{goodsSubtotal:a.goodsGross.minorAmount,serviceFee:a.serviceFee.minorAmount,discount:d.amount,
    tip:0,tax:0,packagingFee:0,rounding:0,deliveryFee:selection.deliveryFeeMinor,
    total:result.calculation.customerTotal.minorAmount},
  },[...d.operations,...result.operations,result.branchCondition]);
 }
 const ticketA=await fresh(),priceA=await calculate(ticketA);
 const a=(await commit(ticketA,priceA)).order;
 assertLifetime(localLifetime(),[3000,0,0,0,7000]);
 let ticketB=await fresh();
 const stalePrice=await calculate(ticketB);
 assert.equal(f.orders.size,1);
 f.time+=1000;t.mock.timers.setTime(f.time);
 await staffAction(manager,{...decision,action:'APPROVE_FUNDING',reason:'اعتماد الشروط الموقعة من المالك'});
 assert.equal(await readFundingState(),'SHARING_LINKED');
 assertLifetime(localLifetime(),[3000,0,0,0,7000]);
 let priceB=await calculate(ticketB);
 assert.equal(stalePrice.result.calculation.customerTotal.minorAmount,priceB.result.calculation.customerTotal.minorAmount);
 assert.notEqual(stalePrice.result.digest,priceB.result.digest);
 await assert.rejects(commit(ticketB,stalePrice),/QUOTE_INVALIDATED|QUOTE_ORDER_UNAVAILABLE/);
 assert.equal(f.orders.size,1);
 const beforeTransaction=f.beforeTransaction;
 f.beforeTransaction=transaction=>{
  if(transaction.TransactItems.some(item=>item.Put?.TableName===tables.orders))throw Error('write transport unavailable');
  beforeTransaction(transaction);
 };
 await assert.rejects(commit(ticketB,priceB),/QUOTE_ORDER_UNAVAILABLE/);
 f.beforeTransaction=beforeTransaction;
 assert.equal(f.orders.size,1);
 assertLifetime(localLifetime(),[3000,0,0,0,7000]);
 assert.equal(f.lookup(tables.holds,{orderId:ticketB.selection.orderId,sk:'FULL_CASH_FUNDING_COMMITMENT'}),null);
 f.loseResponse=true;
 const savedB=rate&&process.env.WIZZ_CUSTOMER_CHECKOUT_FLUTTER
  ? await fromCustomerReview()
  : await commit(ticketB,priceB);
 const b=savedB.order;
 assert.equal(savedB.replayed,true);
 assertLifetime(localLifetime(),[4800,0,0,0,5200]);

 async function fromCustomerReview() {
  const token=randomUUID();
  let previewed, submitted, failure;
  const routes=[];
  const server=createServer(async (req,res)=>{
   const send=(status,data)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(data));
   if(req.headers.authorization!=='Bearer '+token||req.method!=='POST')return send(403,{success:false});
   try{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks));
    routes.push(req.url);
    if(req.url==='/delivery-quotes'){
     assert.deepEqual([body.branchId,body.addressId],['b1','a1']);
     return send(200,{success:true,quote:ticketB.quote});
    }
    assert.ok(['/commercial-preview','/orders'].includes(req.url));
    assert.equal(body.quoteId,ticketB.quote.quoteId);
    assert.deepEqual([body.userId,body.storeId,body.deliveryAddress.id,body.discountId],
     ['u1','b1','a1',discountId]);
    assert.deepEqual(body.items,selectors);
    const request={...ticketB.request,requestId:body.idempotencyKey,
     requestContent:{...ticketB.request.requestContent,items:body.items}};
    const selection=await checkout.prepare(request);
    const ticket={request,selection,quote:ticketB.quote};
    const price=await calculate(ticket);
    const result=price.result;
    if(req.url==='/commercial-preview'){
     assert.equal(body.action,'preview_commercial');
     assert.equal(f.orders.size,1);
     assertLifetime(localLifetime(),[3000,0,0,0,7000]);
     previewed=commercialPreview(result,{quoteId:body.quoteId,requestId:body.idempotencyKey,
      referenceDeliveryFee:selection.deliveryFeeMinor,goodsSubtotal:result.calculation.allocationInput.goodsGross.minorAmount,
      discount:price.d.amount,deliveryFee:selection.deliveryFeeMinor,tip:0,discountLines:price.d.lines});
     return send(200,{success:true,commercial:previewed});
    }
    assert.equal(body.idempotencyKey,previewed?.requestId);
    requireCommercialConsent(result,body.commercialConsent);
    submitted=await commit(ticket,price);
    ticketB=ticket;
    priceB=price;
    return send(201,{success:true,order:submitted.order});
   }catch(error){
    failure=error;
    return send(error.statusCode||500,{success:false,code:error.message});
   }
  });
  await new Promise((ready,reject)=>{
   server.once('error',reject);
   server.listen(0,'127.0.0.1',ready);
  });
  try{
   await promisify(execFile)(process.env.WIZZ_CUSTOMER_CHECKOUT_FLUTTER,[
    'test','--no-pub','-r','expanded','--dart-define=COMMERCIAL_PRICING_ENABLED=true',
    '--dart-define=WIZZ_CHECKOUT_LOCAL_PORT='+server.address().port,
    '--dart-define=WIZZ_CHECKOUT_LOCAL_TOKEN='+token,
    '--dart-define=WIZZ_CHECKOUT_DISCOUNT_ID='+discountId,
    '--dart-define=WIZZ_CHECKOUT_TEST_NOW='+new Date(f.time).toISOString(),
    'test/connected_offer_cash_review_test.dart',
   ],{cwd:resolve(workspace,'wizzuser-stg/frontend'),timeout:90_000});
  }catch(error){
   throw failure??Error((error.stdout||error.message)+'\nLocal requests: '+routes.join(', '));
  }finally{
   server.closeAllConnections();
   await new Promise(ready=>server.close(ready));
  }
  assert.ifError(failure);
  assert.deepEqual(routes,['/delivery-quotes','/commercial-preview','/orders']);
  assert.equal(submitted.order.orderId,ticketB.selection.orderId);
  t.diagnostic('Flutter cash review committed '+submitted.order.orderId);
  return submitted;
 }
 const releaseDb=setup('2750',undefined,a.orderId,{enableFullCash:true,checkout:{
  order:a,commitment:f.lookup(tables.holds,{orderId:a.orderId,sk:'FULL_CASH_FUNDING_COMMITMENT'}),
  branch:f.branch,time:f.time,
 }});
 releaseDb.put(tables.platform,f.lookup(tables.platform,selfKey));
 releaseDb.put(tables.orders,a);
 releaseDb.put(tables.customers,f.profile);
 releaseDb.put(tables.merchantDiscounts,f.lookup(tables.merchantDiscounts,{discountId}));
 const cancelled=createMerchantPendingResponse({db:releaseDb.db,enableFullCash:true,now:()=>f.time,
  authenticate:async()=>({kind:'CUSTOMER',subjectId:'sub1',customerId:'u1',businessId:'b1',
   ownerId:'owner1',guards:[(await f.auth()).condition]})});
 const cancel=()=>cancelled.run(a.orderId,'CUSTOMER_CANCEL','اختبار تحرير حجز الطلب قبل القبول');
 assert.equal((await cancel()).status,'cancelled');
 assert.equal((await cancel()).replayed,true);
 const released=[...releaseDb.rows.values()].filter(row=>
  row.kind==='GOODS_CAMPAIGN_BUDGET_MOVEMENT'&&row.orderId===a.orderId);
 assert.equal(released.length,1);
 assert.equal(released[0].operation,'RELEASE');
 assert.equal(released[0].merchantIqd,3000);
 assert.equal(releaseDb.get(tables.merchantDiscounts,{discountId}).usage_count,1);
 assertLifetime(lifetime(releaseDb.get(tables.platform,selfKey),f.lookup(tables.policy,shareKey)),[1800,0,0,0,8200]);
 const verify=(price,expected)=>{
  const {calculation}=price.result;
  const a=calculation.allocationInput;
  const whole=v=>v.minorAmount/1000;
  assert.deepEqual([whole(a.goodsGross),whole(a.goodsGross)-whole(a.merchantGoodsDiscount)-whole(a.platformGoodsDiscount),
   whole(a.merchantGoodsDiscount),whole(a.platformGoodsDiscount),whole(calculation.merchantPayableOnSuccessfulDelivery)],expected);
 };
 verify(priceA,[20000,17000,3000,0,17000-expectedCommission[0]]);
 verify(priceB,[20000,17000,1800,1200,18200-expectedCommission[1]]);
 const side=b.commercialPricing.goodsDiscountAllocation.groups.find(row=>row.lineId==='side');
 assert.deepEqual([side.customerIqd,side.merchantIqd,side.platformIqd],[4250,450,300]);
 assert.equal(18200-(side.customerIqd+side.platformIqd),13650);
 assert.deepEqual(await checkout.prepare(ticketA.request).then(order=>order.replayedOrder),a);
 assert.deepEqual(await checkout.prepare(ticketB.request).then(order=>order.replayedOrder),b);
 assert.equal(f.lookup(tables.merchantDiscounts,{discountId}).usage_count,2);
 assert.equal(f.orders.size,2);
 process.env.OFFERS_GOODS_CAMPAIGN_BUDGET_ENABLED='false';
 const completed=[];
 const sharedSource=f.lookup(tables.policy,shareKey);
 for(const order of [a,b]){
  const pin=order.commercialPricing.funding.campaignBudget;
  const hold=f.lookup(tables.holds,{orderId:order.orderId,sk:'FULL_CASH_FUNDING_COMMITMENT'});
  const budgetTable=budget.isSelfFunded(pin.policyId)?tables.platform:tables.policy;
  const key=budget.keyFor(pin.policyId);
  const dispatch=setup('2750',undefined,order.orderId,{enableFullCash:true,checkout:{
   order,commitment:hold,time:f.time,branch:f.branch,
  }});
  dispatch.put(budgetTable,f.lookup(budgetTable,key));
  const reservation=(order===a?priceA:priceB).result.operations.find(
   step=>step.Put?.Item.kind==='GOODS_CAMPAIGN_BUDGET_MOVEMENT').Put.Item;
  const recorded=f.lookup(budgetTable,{pk:reservation.pk,sk:reservation.sk});
  assert.deepEqual(recorded,reservation);
  dispatch.put(budgetTable,recorded);
  dispatch.put(tables.orders,order);
  const merchantResponse=createMerchantPendingResponse({db:dispatch.db,enableFullCash:true,now:()=>f.time,
   authenticate:async()=>({kind:'MERCHANT',subjectId:owner.sub,ownerId:owner.sub,businessId:'b1',guards:[]})});
  assert.equal((await merchantResponse.accept(order.orderId,20)).status,'confirmed');
  assert.equal((await merchantResponse.accept(order.orderId,20)).replayed,true);
  const confirmed=dispatch.get(tables.orders,{PK:order.PK,SK:order.SK});
  assert.equal(confirmed.estimatedPreparationTime,20);
  // The merchant and wallet workspaces resolve separate copies of the SDK.
  const merchantDb={send(command){
   const Command=command.constructor.name==='GetCommand'?GetCommand:TransactWriteCommand;
   return dispatch.db.send(new Command(command.input));
  }};
  for(const [expectedStatus,targetStatus,timestampField] of [
   ['confirmed','preparing','inKitchenAt'],['preparing','ready','readyAt'],
  ]){
   await merchantRequestContext.run({sub:owner.sub,ownerId:owner.sub,businessId:'b1',
    deviceId:'test-device',sessionId:'test-session',deviceGuards:[exactCheck(tables.branches,{businessId:'b1'},f.branch)],
    deviceOrder:{id:order.orderId,expectedStatus,targetStatus}},
   ()=>merchantLifecycleClient(merchantDb).send(new UpdateCommand({
    TableName:tables.orders,Key:{PK:order.PK,SK:order.SK},
    UpdateExpression:'SET #status=:status, storeStatus=:storeStatus, #eventTime=:at',
    ExpressionAttributeNames:{'#status':'status','#eventTime':timestampField},
    ExpressionAttributeValues:{':status':targetStatus,':storeStatus':'b1#'+targetStatus+'#b1',':at':new Date(f.time).toISOString()},
   })));
  }
  const ready=dispatch.get(tables.orders,{PK:order.PK,SK:order.SK});
  assert.equal(ready.status,'ready_for_pickup');
  assert.equal(ready.orderStatus,'ready_for_pickup');
  assert.equal(ready.storeStatus,'b1#ready_for_pickup#b1');
  assert.ok(ready.inKitchenAt&&ready.readyAt);
  await dispatch.run();
  await dispatch.accept();
  const progressHandlers=runDriverProgress(workspace,dispatch.db);
  assert.equal((await progressHandlers[2]('driver1',order.orderId,{})).statusCode,409);
  assert.equal((await progressHandlers[0]('driver2',order.orderId,{})).statusCode,409);
  for(const progress of progressHandlers){
   const result=await progress('driver1',order.orderId,{});
   assert.equal(result.statusCode,200,result.body);
  }
  const arrived=dispatch.get(tables.orders,{PK:order.PK,SK:order.SK});
  assert.equal(arrived.status,'arrived_at_customer');
  assert.ok(arrived.pickedUpAt);
  const completion=createFullCashCompletion({db:dispatch.db,enabled:true,now:()=>f.time,
   authenticateDriver:async()=>({driverId:'driver1',subjectId:'driver1'})});
  await completion.complete({orderId:order.orderId,cashCollected:true});
  await completion.complete({orderId:order.orderId,cashCollected:true});
  const posted=dispatch.get(tables.holds,{orderId:order.orderId,sk:'MERCHANT_PAYABLE'});
  assert.equal(posted.amount,pin.platformIqd===0?17000-expectedCommission[0]:18200-expectedCommission[1]);
  const journal=[...dispatch.rows.values()].find(row=>row.operationId===posted.operationId&&
   row.lines?.some(line=>line.account==='BASE_DELIVERY_MARGIN_REVENUE'));
  assert.ok(journal);
  const postedCommission=journal.lines.find(line=>line.account==='MERCHANT_COMMISSION_REVENUE');
  assert.equal((postedCommission?.amount.minorAmount??0)/1000,
   pin.platformIqd===0?expectedCommission[0]:expectedCommission[1]);
  assert.equal(journal.lines.find(line=>line.account==='BASE_DELIVERY_MARGIN_REVENUE').amount.minorAmount/1000,350);
  const consumed=dispatch.get(budgetTable,key);
  assert.equal(consumed.merchant.consumedIqd,pin.merchantIqd);
  assert.equal(consumed.platform.consumedIqd,pin.platformIqd);
  assert.equal(consumed.merchant.reservedIqd,0);
  assert.equal(dispatch.get(tables.orders,{PK:order.PK,SK:order.SK}).status,'delivered');
  completed.push(dispatch);
 }
 const pin=b.commercialPricing.funding.campaignBudget;
 const [dispatchA,dispatch]=completed;
 assertLifetime(lifetime(dispatchA.get(tables.platform,selfKey),dispatch.get(tables.policy,shareKey)),[0,4800,0,4800,5200]);
 assert.equal(sharedSource.platform.reservedIqd,1200);
 if(rate){
  assert.deepEqual([priceA,priceB].map(({result})=>result.calculation.commission.basisAmount.minorAmount/1000),[17000,18200]);
  setCommissionVersion(2,commission(150));
  const agreement='COMMERCIAL_AGREEMENT#a1';
  for(const sk of ['CURRENT','VERSION#2','ACCEPTANCE#2']){
   dispatch.put(tables.platform,f.lookup(tables.platform,{pk:agreement,sk}));
  }
  dispatch.put(tables.policy,f.lookup(tables.policy,{pk:agreement,sk:'APPROVAL#2'}));
  dispatch.put(tables.branches,f.branch);
  const nextPricing=await calculate(await fresh());
  assert.equal(nextPricing.result.agreement.version,2);
  assert.equal(nextPricing.result.calculation.allocationInput.merchantCommission.minorAmount/1000,2730);
  assert.equal(b.financialSnapshot.order.allocation.merchantCommission.minorAmount/1000,expectedCommission[1]);
 }
 const orderId=b.orderId,branchId='b1',cashReviewKey={orderId,sk:'CUSTOMER_CASH_REVIEW'};
 const posted=()=>dispatch.get(tables.holds,{orderId,sk:'MERCHANT_PAYABLE'});
 const complaintKey={orderId,sk:KEY};
 const main='11111111-1111-4111-8111-111111111111';
 const authority={pk:'EMPLOYEE#'+main,sk:'PROFILE'};
 dispatch.put(tables.policy,{...authority,employeeId:main,status:'ACTIVE',
  roles:['platform_manager'],scope:{allRegions:true},version:1,approvalLimit:100000});
 const guard=()=>exactCheck(tables.policy,authority,dispatch.get(tables.policy,authority));
 const policyKey={pk:CASE_POLICY_PK,sk:'CURRENT'};
 dispatch.put(tables.policy,{...policyKey,version:1,policyVersion:'cases-1',values:CASE_POLICY_DEFAULTS});
 dispatch.put(tables.customers,{userId:'u1',cognitoSub:'sub1',isActive:true});
 seedCashbox(dispatch,'CASH-NJF-01',main,40000);
 const db={async send(command){
  if(command.constructor.name==='QueryCommand'){
   const v=command.input.ExpressionAttributeValues;
   return {Items:[...dispatch.rows.values()].filter(row=>row.pk===(v[':pk']??v[':p'])&&
    row.sk.startsWith(v[':prefix']??v[':s'])).map(row=>structuredClone(row))};
  }
  if(command.constructor.name==='GetCommand')return dispatch.db.send(new GetCommand(command.input));
  if(command.constructor.name==='TransactWriteCommand')return dispatch.db.send(new TransactWriteCommand(command.input));
  throw Error('Unexpected storage operation '+command.constructor.name);
 }};
 let actor={kind:'CUSTOMER',subjectId:'sub1'};
 const caseTime=()=>f.time+60000;
 const cash=createCustomerCashCase({db,now:caseTime,authenticate:async()=>actor,authorizeStaff:async()=>[guard()]});
 const cashAction=(action,more={})=>({action,orderId,expectedVersion:dispatch.get(tables.holds,cashReviewKey)?.version??0,
  idempotencyKey:randomUUID(),reason:'توثيق رد نقدي لصنف مرتجع',...more});
 await cash.execute(cashAction('REPORT_CASH_PAYMENT',{reportedPaidIqd:b.pricing.total/1000,confirmActualPayment:true}));
 const complaints=createCustomerOrderComplaints({db,now:caseTime,authenticate:async()=>actor,
  authorizeStaff:async()=>({guard:guard(),employee:dispatch.get(tables.policy,authority)}),
  policy:async()=>({snapshot:{values:CASE_POLICY_DEFAULTS},condition:exactCheck(tables.policy,policyKey,dispatch.get(tables.policy,policyKey))}),
  phase:(_policy,priority,startedAt)=>({priority,startedAt}),verifyVoucher:async()=>({guards:[]}),
  index:async item=>({Put:{TableName:tables.lifecycle,Item:{operationId:'EXCEPTION_CASE#'+item.caseId,...item}}}),
  prepareGoodsReturn:preparePostDeliveryGoodsReturn,
 });
 const complaintAction=(action,extra={})=>({orderId,action,requestId:randomUUID(),
  expectedVersion:dispatch.get(tables.holds,complaintKey)?.version??0,...extra});
 const {caseId}=await complaints.execute(complaintAction('OPEN',{type:'QUALITY',reason:'شكوى على الصنف الثاني'}));
 actor={kind:'STAFF',subjectId:main};
 await complaints.execute(complaintAction('CLAIM',{reason:'معالجة المرتجع للاختبار'}));
 const lines=[{lineId:'side',quantity:1}];
 await complaints.execute(complaintAction('PLAN_GOODS_RETURN',{returnMethod:'CUSTOMER_DIRECT',lines,
  evidenceIds:[dispatch.get(tables.holds,complaintKey).evidence[0].id],reason:'استلام الصنف في الفرع الأصلي'}));
 const device={kind:'MERCHANT_OPERATOR',subjectId:'cashier',ownerId:owner.sub,branchId,deviceId:'device',sessionId:'session'};
 const receipts=createPostDeliveryGoodsReturns({db,now:caseTime,authorize:async()=>({actor:device,guards:[guard()]})});
 const received=rate&&process.env.WIZZ_CUSTOMER_CHECKOUT_FLUTTER
  ? await fromBranchReceipt()
  : await receipts('record_post_delivery_receipt',{orderId,branchId,caseId,expectedVersion:1,
   requestId:randomUUID(),items:[{lineId:'side',receivedQty:1,condition:'DAMAGED'}]});

 async function fromBranchReceipt(){
  const token=randomUUID();
  let failure, receipt;
  const server=createServer(async(req,res)=>{
   const send=(status,data)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(data));
   if(req.headers.authorization!=='Bearer '+token||req.method!=='POST')return send(403,{success:false});
   try{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks));
    const operation=req.url.slice(1);
    assert.ok(['read_post_delivery_return','record_post_delivery_receipt'].includes(operation));
    assert.deepEqual([body.orderId,body.branchId],[orderId,branchId]);
    if(operation==='record_post_delivery_receipt'){
     assert.equal(receipt,undefined);
     assert.equal(body.caseId,caseId);
     assert.equal(body.expectedVersion,1);
     assert.deepEqual(body.items,[{lineId:'side',receivedQty:1,condition:'DAMAGED',unitConditions:['DAMAGED']}]);
    }
    const result=await receipts(operation,body);
    if(operation==='record_post_delivery_receipt')receipt=result;
    return send(200,result);
   }catch(error){
    failure=error;
    return send(500,{success:false});
   }
  });
  await new Promise((ready,reject)=>{
   server.once('error',reject);
   server.listen(0,'127.0.0.1',ready);
  });
  try{
   await promisify(execFile)(process.env.WIZZ_CUSTOMER_CHECKOUT_FLUTTER,[
    'test','--no-pub','-r','expanded','--plain-name','records the checkout order return through the branch UI',
    '--dart-define=WIZZ_RECEIPT_LOCAL_PORT='+server.address().port,
    '--dart-define=WIZZ_RECEIPT_LOCAL_TOKEN='+token,
    '--dart-define=WIZZ_RECEIPT_ORDER_ID='+orderId,
    '--dart-define=WIZZ_RECEIPT_BRANCH_ID='+branchId,
    'test/post_delivery_receipt_panel_test.dart',
   ],{cwd:resolve(workspace,'whizzMerchants-stg/frontend'),timeout:90_000});
  }catch(error){
   throw failure??Error(error.stdout||error.message);
  }finally{
   server.closeAllConnections();
   await new Promise(ready=>server.close(ready));
  }
  assert.ifError(failure);
  assert.equal(receipt.orderId,orderId);
  t.diagnostic('Flutter branch receipt recorded '+orderId);
  return receipt;
 }
 assert.equal(received.status,'RECEIVED');
 const ownerActor={...device,subjectId:owner.sub};
 const ownerSummary=createPostDeliveryGoodsReturns({db,now:caseTime,
  authorize:async()=>({actor:ownerActor,guards:[guard()]})});
 const summary=await ownerSummary('read_post_delivery_return',{orderId,branchId});
 assert.equal(summary.status,'RECEIVED');
 await assert.rejects(ownerSummary('read_post_delivery_return',{orderId,branchId:'another-branch'}),
  /POST_DELIVERY_RETURN_FORBIDDEN/);

 const refundId=randomUUID();
 await cash.execute(cashAction('APPROVE_GOODS_CASH_REFUND',{refundId,cashboxCode:'CASH-NJF-01',returnVersion:2,goodsLines:lines}));
 const execute=cashAction('EXECUTE_CUSTOMER_REFUND',{refundId,reference:'سند اختبار رد النقد',confirmPhysicalExecution:true});
 await cash.execute(execute);
 await cash.execute(execute);
 actor={kind:'CUSTOMER',subjectId:'sub1'};
 await cash.execute(cashAction('ACKNOWLEDGE_CUSTOMER_REFUND',{refundId,confirmFullReceipt:true}));
 actor={kind:'STAFF',subjectId:main};
 await cash.execute(cashAction('RECONCILE_CUSTOMER_REFUND',{refundId,reference:'مطابقة سند رد النقد الاختباري'}));
 const refund=dispatch.get(tables.holds,cashReviewKey).refunds.refunds.find(row=>row.refundId===refundId);
 assert.equal(refund.amountIqd,4250);
 const close=complaintAction('CLOSE_GOODS_RETURN',{reason:'صُرف رد الصنف وطابقه المسؤول',deniedLines:[]});
 assert.equal((await complaints.execute(close)).status,'CLOSED');
 assert.equal((await complaints.execute(close)).replayed,true);
 assert.equal(posted().amount,18200-expectedCommission[1]);
 const correct=input=>correctMerchant({db},{staff:{employeeId:main,authTime:Math.floor(Date.now()/1000),mfaEnrolled:true}},'POST',{branchId,...input});
 const request={action:'REQUEST_GOODS_REFUND_CORRECTION',requestId:randomUUID(),orderId,refundId,acceptedLines:lines,
  reference:'CONNECTED-SIDE-RETURN',reason:'تصحيح استحقاق المطعم وفق توزيع الطلب'};
 const correction=(await correct(request)).correction;
 assert.equal(correction.amountIqd,4550);
 const approve={action:'APPROVE_SETTLEMENT_CORRECTION',requestId:randomUUID(),correctionId:correction.correctionId,
  version:1,reason:'اعتماد التصحيح بعد مطابقة النقد'};
 assert.equal((await correct(approve)).correction.status,'POSTED');
 assert.equal((await correct(approve)).correction.status,'POSTED');
 const merchantPrincipal={owner:{subjectId:owner.sub,revalidate:async()=>{}}};
 const readCorrections=id=>correctMerchant({db},merchantPrincipal,'GET',
  {view:'settlement-corrections',branchId,orderId:id});
 const ownerReport=await readCorrections(orderId);
 const ownerCorrections=ownerReport.items;
 assert.deepEqual(ownerReport.budgetMovements.map(({kind,merchantIqd,platformIqd})=>
  [kind,merchantIqd,platformIqd]),[
   ['RESERVE',1800,1200],['CONSUME',1800,1200],['REVERSE',450,300],
 ]);
 assert.equal(ownerReport.budgetMovements.at(-1).refundId,refundId);
 assert.equal(ownerReport.budgetMovements.at(-1).at,ownerCorrections[0].cashMovement.at);
 const audit=[...dispatch.rows.values()].filter(row=>
  row.kind==='GOODS_CAMPAIGN_BUDGET_MOVEMENT'&&row.orderId===orderId)
  .sort((a,b)=>a.version-b.version);
 assert.deepEqual(audit.map(({operation,merchantIqd,platformIqd})=>
  [operation,merchantIqd,platformIqd]),[
   ['RESERVE',1800,1200],['CONSUME',1800,1200],['REVERSE',450,300],
 ]);
 assert.equal(audit.at(-1).refundId,refundId);

 assert.equal(ownerCorrections.length,1);
 assert.equal(ownerCorrections[0].orderId,orderId);
 assert.equal(ownerCorrections[0].correctionId,correction.correctionId);
 assert.equal(ownerCorrections[0].cashMovement.voucherNumber,refund.voucherNumber);
 assert.equal((await readCorrections(a.orderId)).items.length,0);
 const next=await reserveMerchantCorrections(db,{branchId,ownerId:owner.sub,payoutId:'next-payout',
  baseIqd:posted().amount,at:new Date(caseTime()).toISOString()});
 assert.equal(next.amountIqd,13650-expectedCommission[1]);
 const finalBudget=budget.read(dispatch.get(tables.policy,budget.keyFor(pin.policyId)),{
  policyId:pin.policyId,policyVersion:pin.policyVersion,branchId,campaignId:discountId,campaignVersion:pin.campaignVersion,
 });
 assert.equal(finalBudget.merchant.netIqd,1350);
 assert.equal(finalBudget.platform.netIqd,900);
 assertLifetime(lifetime(dispatchA.get(tables.platform,selfKey),dispatch.get(tables.policy,shareKey)),[0,4800,450,4350,5200]);
 assert.equal(finalBudget.merchant.availableIqd,178200);
 assert.equal(dispatch.get(tables.orders,{PK:b.PK,SK:b.SK}).status,'delivered');
 const schedule={schemaVersion:1,version:1,frequency:'WEEKLY',anchorLocalDate:'2026-10-01',timezone:'Asia/Baghdad'};
 const scheduleKey={pk:'BRANCH#'+branchId,sk:'SETTLEMENT_SCHEDULE#CURRENT'};
 dispatch.put(tables.platform,{...scheduleKey,enabled:true,version:1,schedule});
 const authorizeBranch=async()=>({actorId:main,branchId,guards:[guard()]});
 const previews=createMerchantSettlementPreviewReader({db,authorizeBranch,readSchedule:async()=>schedule});
 const batches=createMerchantSettlementBatchService({db,authorizeBranch,
  readSchedule:async()=>({schedule,guard:exactCheck(tables.platform,scheduleKey,dispatch.get(tables.platform,scheduleKey))}),
  now:()=>caseTime()+14*86400000});
 const settlementSelection={branchId,orderIds:[b.orderId],at:dispatch.get(tables.orders,{PK:b.PK,SK:b.SK}).deliveredAt};
 const preview=await previews.preview(settlementSelection);
 const batch=await batches.create({...settlementSelection,requestId:randomUUID(),previewId:preview.previewId});
 const companyJournal=dispatch.get(tables.platform,{pk:'MERCHANT_CORRECTIONS#'+branchId,sk:'JOURNAL#'+correction.correctionId});
 assert.equal(companyJournal.lines.find(line=>line.account==='PLATFORM_GOODS_PROMOTION_EXPENSE').amountIqd,300);
 const deliveryOutcomes=[dispatchA,dispatch].map((state,index)=>state.get(tables.holds,{orderId:[a,b][index].orderId,sk:'FINANCIAL_OUTCOME'}));
 for(const [index,outcome] of deliveryOutcomes.entries()){
  const order=[a,b][index];
  assert.equal(outcome.receipt.cashCollectedAmount,order.pricing.total/1000);
  assert.equal(outcome.receipt.cashCollected,true);
  assert.equal(outcome.receipt.cashCollectedAmount,20600);
  assert.equal(outcome.receipt.retainedCash,2750);
  assert.equal(outcome.receipt.settledCollateral,17850);
  assert.equal(order.pricing.deliveryFee/1000-outcome.receipt.retainedCash,350);
 }
 const charges=[priceA,priceB].map(({result},index)=>{
  const allocation=result.calculation.allocationInput;
  return {deliveryFee:[a,b][index].pricing.deliveryFee/1000,
   serviceFee:allocation.serviceFee.minorAmount/1000,commission:allocation.merchantCommission.minorAmount/1000};
 });
 assert.deepEqual(charges.map(row=>row.commission),expectedCommission);


 // First exhaust the campaign-wide owner cap with ample shared-policy funding.
 const selfOriginal=structuredClone(f.lookup(tables.platform,selfKey));
 write(tables.platform,{...selfOriginal,merchant:{...selfOriginal.merchant,consumedIqd:3400}});
 const capCount=f.orders.size;
 const [capTicketA,capTicketB]=await Promise.all([fresh(),fresh()]);
 const [capPriceA,capPriceB]=await Promise.all([calculate(capTicketA),calculate(capTicketB)]);
 const capRace=await Promise.allSettled([commit(capTicketA,capPriceA),commit(capTicketB,capPriceB)]);
 assert.equal(capRace.filter(row=>row.status==='fulfilled').length,1);
 assert.equal(f.orders.size,capCount+1);
 assert.equal(localLifetime().availableIqd,0);
 assert.ok(f.lookup(tables.policy,shareKey).merchant.allocatedIqd>10000);
 const capRejected=capRace[0].status==='rejected'?capTicketA:capTicketB;
 assert.equal(f.lookup(tables.holds,{orderId:capRejected.selection.orderId,sk:'FULL_CASH_FUNDING_COMMITMENT'}),null);
 await assert.rejects(calculate(await fresh()),/GOODS_CAMPAIGN_BUDGET_EXHAUSTED/);
 write(tables.platform,selfOriginal);

 const originalShareBudget=structuredClone(f.lookup(tables.policy,shareKey));
 const lastShareBudget=structuredClone(originalShareBudget);
 lastShareBudget.merchant.consumedIqd=lastShareBudget.merchant.allocatedIqd-
  lastShareBudget.merchant.reservedIqd-1800;
 lastShareBudget.platform.consumedIqd=lastShareBudget.platform.allocatedIqd-
  lastShareBudget.platform.reservedIqd-1200;
 // Independent agreement exhaustion fixture uses a larger lifetime cap.
 const offerRow=f.lookup(tables.merchantDiscounts,{discountId});
 offerRow.selfBudgetIqd=210000;
 write(tables.platform,{...selfOriginal,merchant:{...selfOriginal.merchant,allocatedIqd:offerRow.selfBudgetIqd}});
 write(tables.policy,lastShareBudget);
 const countBeforeRace=f.orders.size;
 const [racingA,racingB]=await Promise.all([fresh(),fresh()]);
 const [racingPriceA,racingPriceB]=await Promise.all([calculate(racingA),calculate(racingB)]);
 const raced=await Promise.allSettled([commit(racingA,racingPriceA),commit(racingB,racingPriceB)]);
 assert.equal(raced.filter(item=>item.status==='fulfilled').length,1);
 assert.equal(f.orders.size,countBeforeRace+1);
 assert.equal(budget.read(f.lookup(tables.policy,shareKey),{branchId:'b1'}).merchant.availableIqd,0);
 const rejectedTicket=raced[0].status==='rejected'?racingA:racingB;
 assert.equal(f.lookup(tables.holds,{orderId:rejectedTicket.selection.orderId,sk:'FULL_CASH_FUNDING_COMMITMENT'}),null);
 await assert.rejects(calculate(await fresh()),/GOODS_CAMPAIGN_BUDGET_EXHAUSTED/);
 t.diagnostic(JSON.stringify({discountId,branchId,agreementVersion:b.commercialPricing.agreement.version,
  sharingId:pin.policyId,sharingVersion:pin.policyVersion,orders:[a.orderId,b.orderId],
  budgetIds:[a.commercialPricing.funding.campaignBudget.policyId,pin.policyId],
  deliveryOutcomes:deliveryOutcomes.map(row=>({id:row.operationId,
   collectedIqd:row.receipt.cashCollectedAmount,retainedIqd:row.receipt.retainedCash,
   driverWalletCreditIqd:row.receipt.driverWalletCredit,guaranteeIqd:row.receipt.settledCollateral})),
  charges,caseId,refundId,voucher:refund.voucherNumber,
  correctionId:correction.correctionId,statementId:batch.header.batchId}));
});

test('owner closes a delegated self-funded campaign while protecting accepted work and released funds', async ()=>{
 const workspace=process.env.WIZZ_CONNECTED_WORKSPACE||resolve(__dirname,'../../../..');
 const merchant=createRequire(resolve(workspace,'whizzMerchants-stg/backend/functions/discounts/discount_management_handler.js'));
 const {authorizedHandler}=merchant('./discount_management_handler');
 const {merchantRequestContext}=merchant('../shared/merchant-lifecycle');
 const {revision}=merchant('../shared/campaign-version');
 const {resolveGoodsCampaignBudget,reserveGoodsCampaignBudget}=require('../dist/goodsCampaignBudget');
 const {platform,merchantDiscounts,branches}=checkoutTables();
 const allocationScope=budget.selfScope('b1','ending-offer');
 const allocationKey=budget.keyFor(allocationScope.policyId);
 const commitmentKey={pk:'BRANCH#b1',sk:'OFFER_SPEND_COMMITMENT#ending-offer'};
 const grantKey={pk:'PERSON#owner1',sk:'OFFER_SPEND#manager1'};
 const row={discountId:'ending-offer',businessId:'b1',status:'paused',version:1,type:'percentage',
  value:15,selfBudgetIqd:70000};
 for(const [action,finalRemaining,grantStatus] of [
  ['CONSUME',50000,'ACTIVE'],['RELEASE',60000,'ACTIVE'],['RELEASE',60000,'REVOKED'],
 ]){
  const f=deliveryFixture(),rows=new Map();
  Object.assign(f.branch,{ownerId:'owner1',cognitoUserId:'owner1'});
  const key=(table,item)=>table+'|'+JSON.stringify(table===merchantDiscounts?{discountId:item.discountId}:
   {pk:item.pk,sk:item.sk});
  const save=(table,item)=>rows.set(key(table,item),structuredClone(item));
  f.extraLookup=(table,selector)=>[platform,merchantDiscounts].includes(table)
   ? rows.get(key(table,selector))??null : undefined;
  f.extraKey=(table,item)=>table===merchantDiscounts?{discountId:item.discountId}:undefined;
  f.extraPut=({TableName,Item})=>{save(TableName,Item);return true;};
  f.extraUpdate=({TableName,Key,UpdateExpression,ExpressionAttributeValues:values})=>{
   assert.deepEqual([TableName,Key,UpdateExpression],[platform,grantKey,'SET #v=:next, committedIqd=:remaining']);
   save(TableName,{...f.lookup(TableName,Key),version:values[':next'],committedIqd:values[':remaining']});
  };
  assert.equal(f.lookup(branches,{businessId:'b1'}).ownerId,'owner1');
  save(merchantDiscounts,row);
  save(platform,{...budget.initialize({...allocationScope,id:allocationScope.policyId,version:1},
   {merchantIqd:70000,platformIqd:0},at),merchant:{allocatedIqd:70000,reservedIqd:10000,consumedIqd:40000,reversedIqd:0}});
  save(platform,{...commitmentKey,ownerId:'owner1',subjectId:'manager1',branchId:'b1',
   campaignId:row.discountId,amountIqd:70000});
  save(platform,{...grantKey,ownerId:'owner1',subjectId:'manager1',version:1,status:grantStatus,
   totalIqd:100000,committedIqd:70000});
  const remaining=()=>100000-f.lookup(platform,grantKey).committedIqd;
  const end=(expected=1,actor={sub:'owner1',ownerId:'owner1',businessId:'b1',campaignBaseRevision:revision(row)})=>
   merchantRequestContext.run(actor,()=>authorizedHandler(f.db,{
    path:'/discounts/'+row.discountId,httpMethod:'PUT',queryStringParameters:{baseRevision:revision(row)},
    pathParameters:{discountId:row.discountId},body:JSON.stringify({action:'END_GOODS_CAMPAIGN',budgetVersion:expected}),
   }));
  assert.equal(remaining(),30000);
  assert.equal((await end(2)).statusCode,409);
  assert.equal((await end(1,{sub:'manager1',ownerId:'owner1',businessId:'b1'})).statusCode,403);
  const earlier=await reserveGoodsCampaignBudget(f.db,allocationScope,{merchant:m('1000'),platform:m('0')},at);
  const bindingKey={pk:'BRANCH#b1',sk:'COMMERCIAL_SHARING#MERCHANT#'+row.discountId};
  f.beforeTransaction=()=>{
   f.beforeTransaction=()=>{};
   save(platform,{...bindingKey,policyId:'share-racing'});
  };
  const conflicted=await end();
  assert.equal(conflicted.statusCode,409);
  assert.equal(f.lookup(merchantDiscounts,{discountId:row.discountId}).status,'paused');
  assert.equal(JSON.parse((await end()).body).code,'SHARED_DISCOUNT_TERMS_LOCKED');
  assert.equal(remaining(),30000);
  rows.delete(key(platform,bindingKey));
  const closed=await end();
  assert.equal(closed.statusCode,200,closed.body);
  assert.deepEqual(JSON.parse(closed.body).closure,{unspentIqd:20000,reservedIqd:10000,delegationReleasedIqd:20000});
  assert.equal(f.lookup(merchantDiscounts,{discountId:row.discountId}).status,'ended');
  assert.equal(remaining(),50000);
  assert.equal(JSON.parse((await end()).body).replayed,true);
  await assert.rejects(f.db.send(new TransactWriteCommand({TransactItems:[earlier.operation]})),/condition|conflict/i);
  await assert.rejects(reserveGoodsCampaignBudget(f.db,allocationScope,{merchant:m('1000'),platform:m('0')},at),
   /GOODS_CAMPAIGN_BUDGET_EXHAUSTED/);
  const original={...allocationScope,merchantIqd:10000,platformIqd:0};
  const operations=await resolveGoodsCampaignBudget(f.db,original,original,'b1',action,at);
  await f.db.send(new TransactWriteCommand({TransactItems:operations}));
  await assert.rejects(f.db.send(new TransactWriteCommand({TransactItems:operations})),/condition|conflict/i);
  assert.equal(remaining(),finalRemaining);
  assert.equal(f.lookup(platform,grantKey).status,grantStatus);
  assert.equal(f.lookup(platform,allocationKey).merchant.reservedIqd,0);
  const reverse=await resolveGoodsCampaignBudget(f.db,original,original,'b1','REVERSE',at,
   {merchantIqd:450,platformIqd:0});
  await f.db.send(new TransactWriteCommand({TransactItems:reverse}));
  assert.equal(remaining(),finalRemaining);
 }
});
