const {test}=require('node:test'),assert=require('node:assert/strict');
const {setup}=require('./helpers/quote-order-handler-fixture.cjs');
test('actual local create-order uses live account guard, server zero fee and atomic consumption',async()=>{
 const f=await setup('REQUIRED',true),r=await f.invoke();assert.equal(r.statusCode,201,JSON.stringify(r.json));assert.equal(r.json.order.pricing.deliveryFee,0);assert.equal(r.json.order.pricing.total,3500000);
 assert.equal(r.json.order.distanceMeters,2100);assert.equal(r.json.order.deliveryQuote.kind,'DELIVERY_FEE_ONLY');assert.equal(f.orders.size,1);assert.equal(f.externalCalls,0);
});
test('handler retry bypasses active-order rejection and returns the saved order without replaying effects',async()=>{
 const f=await setup(),a=await f.invoke();assert.equal(a.statusCode,201,JSON.stringify(a.json));const queries=f.orderQueries;
 f.time+=300000;f.branch.ordersBlocked=true;f.policy.version++;
 const b=await f.invoke();assert.equal(b.statusCode,200,JSON.stringify(b.json));assert.equal(b.json.replayed,true);assert.equal(b.json.orderId,a.json.orderId);assert.equal(f.orderQueries,queries);assert.equal(f.orders.size,1);assert.equal(f.externalCalls,0);
});
test('handler required mode refuses missing/expired quotes, changed address and unknown request data',async()=>{
 const f=await setup();assert.equal((await f.invoke({quoteId:undefined})).statusCode,400);assert.equal((await f.invoke({idempotencyKey:undefined})).statusCode,400);
 const bad=await f.invoke({deliveryAddress:{id:'a1',latitude:32,longitude:44.457}});assert.equal(bad.json.code,'OFFER_ADDRESS_UNAVAILABLE');
 f.time+=120000;const expired=await f.invoke();assert.equal(expired.statusCode,409);assert.equal(expired.json.code,'QUOTE_EXPIRED');assert.equal(f.orders.size,0);
});
test('OFF and invalid configuration refuse quoted requests without falling back to client fee',async()=>{
 const f=await setup('OFF');const r=await f.invoke();assert.equal(r.json.message,'QUOTE_NOT_ENABLED');assert.equal(r.json.code,'QUOTE_NOT_ENABLED');assert.equal(f.orders.size,0);
 f.env.DELIVERY_QUOTE_MODE='MISTYPED';assert.equal((await f.invoke()).statusCode,503);
});
test('required mode enforces staging tables/pool and rejects guests before writing',async()=>{
 const f=await setup();f.env.USER_POOL_ID='other-pool';const wrong=await f.invoke();assert.ok([401,503].includes(wrong.statusCode));assert.equal(f.orders.size,0);
 const g=await setup();const guest=await g.invoke({userId:null});assert.equal(guest.json.code,'OFFER_ACCOUNT_REQUIRED');assert.equal(g.orders.size,0);
});
test('OFF mode preserves the existing unquoted path and does not consume a quote',async()=>{
 const f=await setup('OFF');const r=await f.invoke({quoteId:undefined});assert.equal(r.statusCode,201,JSON.stringify(r.json));assert.equal(r.json.order.pricing.deliveryFee,999999000);assert.equal(f.orders.size,1);assert.equal([...f.saved.values()][0].consumption,undefined);
});
test('new quoted confirmation still enforces the existing active-order restriction',async()=>{
 const f=await setup();f.orders.set('ORDER#previous|META',{orderId:'previous',userId:'u1',status:'pending',createdAt:'2026-10-15T11:00:00.000Z',storeName:'Synthetic'});
 const r=await f.invoke();assert.equal(r.statusCode,409,JSON.stringify(r.json));assert.equal(f.orderQueries,1);assert.equal(f.orders.size,1);assert.equal([...f.saved.values()][0].consumption,undefined);
});

test('discounted Quote atomically saves catalog fences and usage; replay never increments usage',async()=>{
 const f=await setup();f.discountRow={discountId:'d1',businessId:'b1',status:'active',type:'percentage',value:10,usage_count:0,usage_limit:1};
 const a=await f.invoke({discountId:'d1',discount:250});assert.equal(a.statusCode,201,JSON.stringify(a.json));
 assert.equal(a.json.order.pricing.discount,250000);assert.equal(f.discountRow.usage_count,1);assert.equal(f.discountUpdates,1);
 const tx=f.transactions.at(-1).TransactItems;
 assert.ok(tx.some(a=>a.ConditionCheck?.TableName==='WhizzMerchants_Products'));
 assert.ok(tx.some(a=>a.Update?.TableName==='WhizzMerchants_Discounts'));
 const b=await f.invoke({discountId:'d1',discount:250});assert.equal(b.statusCode,200,JSON.stringify(b.json));assert.equal(f.discountUpdates,1);
});
test('campaign withdrawal during order save aborts order, Quote consumption and usage together',async()=>{
 const f=await setup();f.discountRow={discountId:'d1',businessId:'b1',status:'active',type:'percentage',value:10,usage_count:0,usage_limit:1};
 f.beforeTransaction=()=>{f.discountRow.status='inactive';};
 const a=await f.invoke({discountId:'d1',discount:250});assert.equal(a.statusCode,409,JSON.stringify(a.json));
 assert.equal(f.orders.size,0);assert.equal(f.discountRow.usage_count,0);assert.equal([...f.saved.values()][0].consumption,undefined);
});
test('tampered item price and unavailable catalog cannot create a discounted order',async()=>{
 const f=await setup();f.discountRow={discountId:'d1',businessId:'b1',status:'active',type:'percentage',value:10,usage_count:0};
 const a=await f.invoke({discountId:'d1',items:[{id:'p1',price:1,quantity:1}]});assert.equal(a.statusCode,409,JSON.stringify(a.json));
 f.products.get('p1').isAvailable=false;assert.notEqual((await f.invoke({discountId:'d1',discount:250})).statusCode,201);assert.equal(f.orders.size,0);
});

test('campaign amount changed after customer preview requires explicit revalidation',async()=>{
 const f=await setup();f.discountRow={discountId:'d1',businessId:'b1',status:'active',type:'percentage',value:20,usage_count:0};
 const r=await f.invoke({discountId:'d1',discount:250});assert.equal(r.statusCode,409);assert.equal(r.json.message,'DISCOUNT_PREVIEW_CHANGED');assert.equal(f.orders.size,0);
});
test('commercial preview performs no writes; consent commits immutable snapshot with approved fees',async()=>{
 const f=await setup();f.enableCommercial();
 const before=f.transactions.length,p=await f.invoke({action:'preview_commercial'});
 assert.equal(p.statusCode,200,JSON.stringify(p.json));assert.equal(f.transactions.length,before);assert.equal(f.orders.size,0);
 assert.equal(p.json.commercial.customerTotal.minorAmount,7000000);
 const consent={digest:p.json.commercial.digest,customerTotalMinor:p.json.commercial.customerTotal.minorAmount};
 const r=await f.invoke({commercialConsent:consent});assert.equal(r.statusCode,201,JSON.stringify(r.json));
 assert.equal(r.json.order.pricing.serviceFee,500000);assert.equal([...f.orders.values()][0].financialSnapshot.snapshot.confirmedCustomerTotal.minorAmount,7000000);assert.equal(r.json.order.financialSnapshot,undefined);assert.equal(r.json.order.commercialPricing,undefined);
 assert.equal(r.json.order.merchantId,'org1');
 assert.equal((await f.invoke({commercialConsent:consent})).statusCode,200);
});
test('commercial order requires explicit consent and changes to agreement invalidate approval',async()=>{
 const f=await setup();f.enableCommercial();assert.equal((await f.invoke()).statusCode,409);assert.equal(f.orders.size,0);
 const p=await f.invoke({action:'preview_commercial'});
 const approval=[...f.commercialRecords.values()].find(r=>r.sk==='APPROVAL#1');approval.status='REVOKED';
 const r=await f.invoke({commercialConsent:{digest:p.json.commercial.digest,customerTotalMinor:7000000}});
 assert.equal(r.statusCode,409);assert.equal(f.orders.size,0);
});
test('funding, ledger, usage and order share a transaction; replay after response loss does not reserve twice',async()=>{
 const f=await setup();f.enableCommercial();f.discountRow={valid_from:'2026-10-01T00:00:00.000Z',valid_to:'2026-11-01T00:00:00.000Z',discountId:'d1',businessId:'b1',version:1,status:'active',type:'fixedAmount',value:1000,
  usage_count:0,usage_limit:1,fundingPolicyId:'fp1',fundingPolicyVersion:1};
 const patch={discountId:'d1',discount:1000};
 const p=await f.invoke({...patch,action:'preview_commercial'});assert.equal(p.statusCode,200,JSON.stringify(p.json));
 const consent={digest:p.json.commercial.digest,customerTotalMinor:p.json.commercial.customerTotal.minorAmount};
 f.loseResponse=true;
 const r=await f.invoke({...patch,commercialConsent:consent});assert.equal(r.statusCode,200,JSON.stringify(r.json));
 const w=f.extraLookup('staging-Wallets',{walletId:'WALLET#PLATFORM',sk:'META'});
 assert.equal(w.availableBalance,9500);assert.equal(w.lockedBalance,500);assert.equal(f.discountRow.usage_count,1);
 assert.equal([...f.commercialRecords.values()].filter(x=>x.sk==='PROMOTION_FUNDING').length,1);
 const b=await f.invoke({...patch,commercialConsent:consent});assert.equal(b.statusCode,200,JSON.stringify(b.json));assert.equal(w.availableBalance,9500);
});
test('wallet or approval changed between read and commit aborts all funding and order writes',async()=>{
 for(const kind of ['wallet','approval']){
 const f=await setup();f.enableCommercial();f.discountRow={valid_from:'2026-10-01T00:00:00.000Z',valid_to:'2026-11-01T00:00:00.000Z',discountId:'d1',businessId:'b1',version:1,status:'active',type:'fixedAmount',value:1000,usage_count:0,fundingPolicyId:'fp1',fundingPolicyVersion:1};
 const patch={discountId:'d1',discount:1000};const p=await f.invoke({...patch,action:'preview_commercial'});
 f.beforeTransaction=()=>{if(kind==='wallet')f.extraLookup('staging-Wallets',{walletId:'WALLET#PLATFORM',sk:'META'}).version++;
 else [...f.commercialRecords.values()].find(x=>x.sk==='APPROVAL#1').status='REVOKED';};
 const r=await f.invoke({...patch,commercialConsent:{digest:p.json.commercial.digest,customerTotalMinor:p.json.commercial.customerTotal.minorAmount}});
 assert.equal(r.statusCode,409,JSON.stringify(r.json));assert.equal(f.orders.size,0);assert.equal(f.discountRow.usage_count,0);
 assert.equal(f.extraLookup('staging-Wallets',{walletId:'WALLET#PLATFORM',sk:'META'}).lockedBalance,0);
 assert.equal([...f.commercialRecords.values()].filter(x=>x.sk==='PROMOTION_FUNDING').length,0);
 }
});

test('completed and returned orders permit another quoted order while returning remains active',async()=>{
 for(const status of ['completed','returned','returning','return_arrived']){
  const f=await setup();f.orders.set('ORDER#previous|META',{orderId:'previous',userId:'u1',status,createdAt:'2026-10-15T11:00:00.000Z'});
  const result=await f.invoke();assert.equal(result.statusCode,['completed','returned'].includes(status)?201:409,JSON.stringify(result.json));
 }
});

test('canonical commercial writer cannot use the shared legacy pool/client defaults when configuration is missing',async()=>{
 for(const key of ['USER_POOL_ID','USER_POOL_CLIENT_ID']){
  const f=await setup();delete f.env[key];const r=await f.invoke();assert.equal(r.statusCode,500);assert.equal(f.orders.size,0);assert.equal(f.journey.size,0);
 }
});

test('closing the cohort preserves confirmation replay but cannot consume another uncommitted quote',async()=>{
 const {quoteHash}=require('../dist/deliveryQuoteRecord');
 function drain(f){const c=JSON.parse(f.env.FINANCE_ROLLOUT_CONFIG);c.scopes[0].mode='DRAIN';f.env.FINANCE_ROLLOUT_CONFIG=JSON.stringify(c);f.env.FINANCE_ROLLOUT_SHA256=quoteHash(c);}
 const f=await setup(),first=await f.invoke();assert.equal(first.statusCode,201);const journey=[...f.journey.values()].map(x=>x.count);drain(f);
 const replay=await f.invoke();assert.equal(replay.statusCode,200,JSON.stringify(replay.json));assert.equal(replay.json.replayed,true);assert.equal(replay.json.orderId,first.json.orderId);assert.deepEqual([...f.journey.values()].map(x=>x.count),journey);
 const fresh=await setup();drain(fresh);const denied=await fresh.invoke();assert.equal(denied.json.code,'FINANCE_ROLLOUT_ADMISSION_CLOSED');assert.equal(fresh.orders.size,0);assert.equal(fresh.journey.size,0);assert.equal([...fresh.saved.values()][0].consumption,undefined);
});
test('actual handler full-cash general release creates schema 3 with commitment and replays once',async()=>{
 const f=await setup();f.enableCommercial();Object.assign(f.env,require('./helpers/finance-rollout-fixture.cjs').scopeEnv({orders:[{orderId:'historical-order',branchId:'b1',customerSubjectId:'sub1'}]}));f.env.FINANCE_GENERAL_RELEASE_MODE='REQUIRED';f.env.FINANCIAL_SETTLEMENT_MODEL='FULL_CASH_AT_DELIVERY_V1';
 const p=await f.invoke({action:'preview_commercial'});assert.equal(p.statusCode,200,JSON.stringify(p.json));
 const patch={commercialConsent:{digest:p.json.commercial.digest,customerTotalMinor:p.json.commercial.customerTotal.minorAmount}};
 const r=await f.invoke(patch);assert.equal(r.statusCode,201,JSON.stringify(r.json));
 const order=[...f.orders.values()][0];assert.equal(order.financialSnapshot.schemaVersion,3);assert.equal(order.financeRollout.schemaVersion,2);assert.equal(order.financeRollout.scopeId,'GENERAL_STAGING_FULL_CASH_V1');assert.equal(order.commercialPricing.funding.state,'BUDGET_COMMITTED_WITH_ORDER');
 const commitments=[...f.commercialRecords.values()].filter(x=>x.sk==='FULL_CASH_FUNDING_COMMITMENT');assert.equal(commitments.length,1);assert.equal(commitments[0].snapshotDigest,order.financialSnapshot.digest);
 assert.equal((await f.invoke(patch)).statusCode,200);assert.equal([...f.commercialRecords.values()].filter(x=>x.sk==='FULL_CASH_FUNDING_COMMITMENT').length,1);
});
for(const kind of ['GOODS_AMOUNT','FREE_DELIVERIES'])test('actual full-cash handler reserves '+kind+' entitlement with order and replays without reuse',async()=>{
 const f=await setup();f.enableCommercial();Object.assign(f.env,require('./helpers/finance-rollout-fixture.cjs').scopeEnv({orders:[{orderId:'historical-order',branchId:'b1',customerSubjectId:'sub1'}]}));Object.assign(f.env,{FINANCE_GENERAL_RELEASE_MODE:'REQUIRED',FINANCIAL_SETTLEMENT_MODEL:'FULL_CASH_AT_DELIVERY_V1',...(kind==='FREE_DELIVERIES'?{DELIVERY_PROMOTION_MODE:'REQUIRED'}:{})});
 f.promoRow={discountId:'test-gift',version:1,status:'active',isActive:true,startDate:'2026-01-01T00:00:00.000Z',endDate:'2030-01-01T00:00:00.000Z',benefit:{schemaVersion:1,kind,amountIqd:kind==='GOODS_AMOUNT'?750:0,usesPerCustomer:1,maximumPerOrderIqd:5000,minimumGoodsIqd:0,maximumRoadMeters:10000,grantMode:'AUTO',audience:'ALL',branchIds:[],regionIds:[],customerIds:[],allowGoodsStacking:false}};
 const patch=kind==='GOODS_AMOUNT'?{platformDiscountId:'test-gift',discount:750}:{deliveryBenefitId:'test-gift'};
 const p=await f.invoke({...patch,action:'preview_commercial'});assert.equal(p.statusCode,200,JSON.stringify(p.json));assert.equal(f.journey.size,0);
 const confirmed={...patch,commercialConsent:{digest:p.json.commercial.digest,customerTotalMinor:p.json.commercial.customerTotal.minorAmount}};
 const r=await f.invoke(confirmed);assert.equal(r.statusCode,201,JSON.stringify(r.json));const order=[...f.orders.values()][0];assert.equal(order.financialSnapshot.schemaVersion,3);const grant=f.journey.get('USER#sub1|BENEFIT#test-gift');assert.equal(grant.reservedUses,1);assert.equal(grant.usedUses,0);
 assert.equal((await f.invoke(confirmed)).statusCode,200);assert.equal(f.journey.get('USER#sub1|BENEFIT#test-gift').reservedUses,1);
});

test('confirmation of the compatible platform combination reserves both entitlements once',async()=>{
 const f=await setup();
 f.enableCommercial();
 Object.assign(f.env,require('./helpers/finance-rollout-fixture.cjs').scopeEnv({orders:[{orderId:'historical-order',branchId:'b1',customerSubjectId:'sub1'}]}));
 Object.assign(f.env,{FINANCE_GENERAL_RELEASE_MODE:'REQUIRED',FINANCIAL_SETTLEMENT_MODEL:'FULL_CASH_AT_DELIVERY_V1',DELIVERY_PROMOTION_MODE:'REQUIRED'});
 const make=(id,kind,amountIqd)=>({discountId:id,version:1,status:'active',isActive:true,
  startDate:'2026-01-01T00:00:00.000Z',endDate:'2030-01-01T00:00:00.000Z',
  benefit:{schemaVersion:1,kind,amountIqd,usesPerCustomer:1,maximumPerOrderIqd:5000,
   minimumGoodsIqd:0,maximumRoadMeters:10000,grantMode:'AUTO',audience:'ALL',
   branchIds:[],regionIds:[],customerIds:[],allowGoodsStacking:true}});
 const goods=make('goods-benefit','GOODS_AMOUNT',750), delivery=make('delivery-benefit','FREE_DELIVERIES',0);
 f.promoRows=new Map([[goods.discountId,goods],[delivery.discountId,delivery]]);
 const selected={platformDiscountId:goods.discountId,deliveryBenefitId:delivery.discountId,discount:750};
 delivery.benefit.allowGoodsStacking=false;
 const denied=await f.invoke({...selected,action:'preview_commercial'});
 assert.equal(denied.json.code,'BENEFIT_STACKING_DENIED');
 assert.equal(f.journey.size,0);
 delivery.benefit.allowGoodsStacking=true;
 const preview=await f.invoke({...selected,action:'preview_commercial'});
 assert.equal(preview.statusCode,200,JSON.stringify(preview.json));
 assert.equal(preview.json.commercial.discount.minorAmount,750000);
 assert.equal(preview.json.commercial.deliveryFee.minorAmount,0);
 assert.equal(f.journey.size,0);
 const confirmed={...selected,commercialConsent:{digest:preview.json.commercial.digest,
  customerTotalMinor:preview.json.commercial.customerTotal.minorAmount}};
 const order=await f.invoke(confirmed);
 assert.equal(order.statusCode,201,JSON.stringify(order.json));
 assert.equal((await f.invoke(confirmed)).statusCode,200);
 for(const id of f.promoRows.keys()){
  const grant=f.journey.get('USER#sub1|BENEFIT#'+id);
  assert.equal(grant.reservedUses,1);
  assert.equal(grant.usedUses,0);
 }
});
for (const configured of [false, true]) {
test(`actual checkout previews and confirms a ${configured ? 'configured' : 'legacy'} merchant gift without charging or duplicating it`, async () => {
 const f=await setup();
 f.enableCommercial();
 Object.assign(f.env,{FINANCE_GENERAL_RELEASE_MODE:'REQUIRED',FINANCIAL_SETTLEMENT_MODEL:'FULL_CASH_AT_DELIVERY_V1',
  OFFER_UNIT_ALLOCATION_ENABLED:'true',OFFERS_MERCHANT_GIFT_ENABLED:'true'});
 const selectedOptions={size:['large']};
 const optionSummary=['الحجم: كبير'];
 const giftCost=configured?5000:3500;
 const product={...f.products.get('p1'),stock:2,...(configured?{optionGroups:[
  {id:'size',title:'الحجم',required:false,maxSelections:1,options:[
   {id:'large',name:'كبير',extraPrice:1500,isAvailable:true},
  ]},
 ]}:{})};
 f.products.set('p1',product);
 const put=(table,key,row)=>f.commercialRecords.set(table+'|'+JSON.stringify(key),{...key,...row});
 put('staging-MerchantPlatform',{pk:'BRANCH#b1',sk:'MENU_VERSION#ACTIVE'},{publishedVersion:'v1'});
 put('staging-MerchantPlatform',{pk:'BRANCH#b1',sk:'MENU_VERSION#v1#PRODUCT#p1'},{version:'v1',product});
 const budget=require('../../staff-service/goods-campaign-budget');
 const scope=budget.selfScope('b1','gift-offer');
 const ledger=budget.initialize({...scope,id:scope.policyId,version:1},{merchantIqd:giftCost,platformIqd:0},new Date(f.time-1000).toISOString());
 put('staging-MerchantPlatform',{pk:ledger.pk,sk:ledger.sk},ledger);
 f.discountRow={discountId:'gift-offer',businessId:'b1',version:1,status:'active',type:'fixedAmount',
  value:1,applicability:'allItems',selfBudgetIqd:giftCost,usage_count:0,usage_limit:2,
  validFrom:new Date(f.time-1000).toISOString(),validTo:new Date(f.time+60000).toISOString(),
  gift:{version:1,productId:'p1',minimumPaidIqd:3500,...(configured?{selectedOptions}:{})}};
 const base=await f.invoke({action:'preview_commercial'});
 const selected={discountId:'gift-offer',discount:0};
 const p=await f.invoke({...selected,action:'preview_commercial'});
 assert.equal(p.statusCode,200,JSON.stringify(p.json));
 assert.equal(p.json.commercial.customerTotal.minorAmount,base.json.commercial.customerTotal.minorAmount);
 assert.equal(p.json.commercial.goodsGross.minorAmount,3500000);
 assert.equal(p.json.commercial.discount.minorAmount,0);
 assert.equal(p.json.commercial.merchantGift.lineId,'GIFT#p1');
 if(configured) assert.deepEqual(p.json.commercial.merchantGift.optionSummary,optionSummary);
 assert.equal(f.orders.size,0);
 assert.equal((await f.invoke({...selected,commercialConsent:{digest:base.json.commercial.digest,
  customerTotalMinor:base.json.commercial.customerTotal.minorAmount}})).json.code,'COMMERCIAL_CONSENT_REQUIRED');
 const originalPut=f.extraPut;
 f.extraPut=command=>{
  if(command.TableName==='staging-MerchantPlatform'&&command.Item.pk===ledger.pk&&command.Item.sk===ledger.sk){
   put(command.TableName,{pk:ledger.pk,sk:ledger.sk},command.Item);
   return true;
  }
  return originalPut(command);
 };
 const originalUpdate=f.extraUpdate;
 f.extraUpdate=command=>{
  if(command.TableName==='WhizzMerchants_Products'){
   const row=f.products.get(command.Key.productId);
   row.stock-=command.ExpressionAttributeValues[':ivcount'];
   return;
  }
  return originalUpdate(command);
 };
 const confirmed={...selected,commercialConsent:{digest:p.json.commercial.digest,
  customerTotalMinor:p.json.commercial.customerTotal.minorAmount}};
 const response=await f.invoke(confirmed);
 assert.equal(response.statusCode,201,JSON.stringify(response.json));
 const [order]=f.orders.values();
 assert.equal(order.items.filter(line=>line.benefitKind==='MERCHANT_GIFT').length,1);
 assert.equal(order.items[1].unitPrice,0);
 if(configured){
  assert.deepEqual(order.items[1].selectedOptions,selectedOptions);
  assert.deepEqual(order.items[1].optionSummary,optionSummary);
 }
 assert.equal(order.pricing.discount,0);
 assert.equal(order.commercialPricing.goodsDiscountAllocation.groups.find(line=>line.lineId==='GIFT#p1').customerIqd,0);
 assert.equal(f.products.get('p1').stock,0);
 assert.equal(f.commercialRecords.get('staging-MerchantPlatform|'+JSON.stringify({pk:ledger.pk,sk:ledger.sk})).merchant.reservedIqd,giftCost);
 assert.equal((await f.invoke(confirmed)).statusCode,200);
 assert.equal(f.discountRow.usage_count,1);
 assert.equal(f.products.get('p1').stock,0);
});
}

test('capped per-unit offer fences checkout and releases its reservation once on cancellation', async () => {
 const f=await setup();
 f.enableCommercial();
 Object.assign(f.env,{FINANCE_GENERAL_RELEASE_MODE:'REQUIRED',FINANCIAL_SETTLEMENT_MODEL:'FULL_CASH_AT_DELIVERY_V1',
  OFFER_UNIT_ALLOCATION_ENABLED:'true'});
 const budget=require('../../staff-service/goods-campaign-budget');
 const scope=budget.selfScope('b1','unit-offer');
 const ledger=budget.initialize({...scope,id:scope.policyId,version:1},{merchantIqd:10000,platformIqd:0},new Date(f.time-1000).toISOString());
 const ledgerKey='staging-MerchantPlatform|'+JSON.stringify({pk:ledger.pk,sk:ledger.sk});
 f.commercialRecords.set(ledgerKey,ledger);
 const priorPut=f.extraPut;
 f.extraPut=command=>{
  if(command.TableName==='staging-MerchantPlatform'&&command.Item.pk===ledger.pk&&command.Item.sk===ledger.sk){
   f.commercialRecords.set(ledgerKey,command.Item);
   return true;
  }
  return priorPut(command);
 };
 f.discountRow={discountId:'unit-offer',businessId:'b1',version:1,status:'active',type:'fixedAmount',
  calculationMode:'perItem',applicability:'specificItems',applicable_item_ids:['p1'],value:1000,
  unitDiscount:{version:1,maxUnits:2},maxDiscountAmount:1500,selfBudgetIqd:10000,usage_count:0,usage_limit:2,
  validFrom:new Date(f.time-1000).toISOString(),validTo:new Date(f.time+60000).toISOString()};
 const selected={discountId:'unit-offer',discount:1500,items:[{id:'p1',name:'product',price:3500,quantity:3}]};
 const preview=await f.invoke({...selected,action:'preview_commercial'});
 assert.equal(preview.statusCode,200,JSON.stringify(preview.json));
 const review=preview.json.commercial;
 assert.equal(review.discount.minorAmount,1500000);
 assert.equal(f.commercialRecords.get(ledgerKey).merchant.reservedIqd,0);
 const confirmed={...selected,commercialConsent:{digest:review.digest,customerTotalMinor:review.customerTotal.minorAmount}};
 const original=f.discountRow.unitDiscount;
 f.discountRow.unitDiscount={version:1,maxUnits:1};
 assert.equal((await f.invoke(confirmed)).json.code,'DISCOUNT_PREVIEW_CHANGED');
 assert.equal(f.orders.size,0);
 f.discountRow.unitDiscount=original;
 const response=await f.invoke(confirmed);
 assert.equal(response.statusCode,201,JSON.stringify(response.json));
 const [order]=f.orders.values();
 assert.deepEqual(order.commercialPricing.goodsDiscountAllocation.groups.map(row=>[row.quantity,row.discountIqd]),
  [[2,750],[1,0]]);
 assert.equal(f.commercialRecords.get(ledgerKey).merchant.reservedIqd,1500);
 assert.equal((await f.invoke(confirmed)).statusCode,200);
 assert.equal(f.discountRow.usage_count,1);
 assert.equal(f.commercialRecords.get(ledgerKey).merchant.reservedIqd,1500);

 const {checkoutTables}=require('../dist/checkoutTables');
 const {createMerchantPendingResponse}=require('../dist/merchantPendingResponse');
 const {setup:financialFixture}=require('./helpers/driver-financial-fixture.cjs');
 const tables=checkoutTables();
 const commitmentKey={orderId:order.orderId,sk:'FULL_CASH_FUNDING_COMMITMENT'};
 const commitment=f.commercialRecords.get('staging-Holds|'+JSON.stringify(commitmentKey));
 assert.ok(commitment);
 const cancellationDb=financialFixture('2750',undefined,order.orderId,{enableFullCash:true,
  checkout:{order,commitment,branch:f.branch,time:f.time}});
 cancellationDb.put(tables.orders,order);
 cancellationDb.put(tables.customers,f.profile);
 for (const row of f.journey.values()) cancellationDb.put(tables.journey,row);
 cancellationDb.put(tables.platform,f.commercialRecords.get(ledgerKey));
 cancellationDb.put(tables.merchantDiscounts,f.discountRow);
 const cancellation=createMerchantPendingResponse({
  db:cancellationDb.db,enableFullCash:true,now:()=>f.time,
  authenticate:async()=>({kind:'CUSTOMER',subjectId:'sub1',customerId:'u1',businessId:'b1',
   ownerId:'owner1',guards:[(await f.auth()).condition]}),
 });
 const cancel=()=>cancellation.run(order.orderId,'CUSTOMER_CANCEL','اختبار تحرير حجز خصم القطعة');
 assert.equal((await cancel()).status,'cancelled');
 assert.equal((await cancel()).replayed,true);
 const released=[...cancellationDb.rows.values()].filter(row=>
  row.kind==='GOODS_CAMPAIGN_BUDGET_MOVEMENT'&&row.orderId===order.orderId&&row.operation==='RELEASE');
 assert.equal(released.length,1);
 assert.equal(released[0].merchantIqd,1500);
 assert.equal(cancellationDb.get(tables.platform,{pk:ledger.pk,sk:ledger.sk}).merchant.reservedIqd,0);
 assert.equal(cancellationDb.get(tables.merchantDiscounts,{discountId:'unit-offer'}).usage_count,0);
});

test('shared capped unit offer requires an approved funded budget and reserves both shares',async()=>{
 const f=await setup();
 f.enableCommercial();
 Object.assign(f.env,{FINANCE_GENERAL_RELEASE_MODE:'REQUIRED',FINANCIAL_SETTLEMENT_MODEL:'FULL_CASH_AT_DELIVERY_V1',
  OFFER_UNIT_ALLOCATION_ENABLED:'true'});
 const {quoteHash}=require('../dist/deliveryQuoteRecord');
 const budget=require('../../staff-service/goods-campaign-budget');
 const scope={policyId:'fp1',policyVersion:1,branchId:'b1',campaignId:'d1',campaignVersion:1};
 const bindingKey='staging-MerchantPlatform|'+JSON.stringify({pk:'BRANCH#b1',sk:'COMMERCIAL_SHARING#MERCHANT#d1'});
 const policy=f.extraLookup('staging-PlatformStaff',{pk:'DISCOUNT_FUNDING#fp1',sk:'CURRENT'});
 const binding=f.commercialRecords.get(bindingKey);
 f.commercialRecords.delete(bindingKey);
 f.discountRow={discountId:'d1',businessId:'b1',version:1,status:'active',type:'fixedAmount',
  calculationMode:'perItem',applicability:'specificItems',applicable_item_ids:['p1'],value:1000,
  unitDiscount:{version:1,maxUnits:2},maxDiscountAmount:1500,requiresSharedFunding:true,usage_count:0,usage_limit:5,
  validFrom:policy.effectiveFrom,validTo:policy.effectiveTo};
 const selected={discountId:'d1',discount:1500,items:[{id:'p1',name:'product',price:3500,quantity:3}]};
 const preview=()=>f.invoke({...selected,action:'preview_commercial'});
 assert.equal((await preview()).json.code,'DISCOUNT_FUNDING_UNAVAILABLE');
 f.commercialRecords.set(bindingKey,binding);
 assert.equal((await preview()).json.code,'GOODS_CAMPAIGN_BUDGET_UNAVAILABLE');
 Object.assign(policy,{budgeted:true,merchantNumerator:3,denominator:5});
 binding.policyDigest=quoteHash(policy);
 const ledger=budget.initialize({...scope,id:scope.policyId,version:scope.policyVersion},{merchantIqd:2000,platformIqd:2000},policy.effectiveFrom);
 const ledgerKey='staging-PlatformStaff|'+JSON.stringify({pk:ledger.pk,sk:ledger.sk});
 f.commercialRecords.set(ledgerKey,ledger);
 const priorLookup=f.extraLookup;
 f.extraLookup=(table,key)=>table==='staging-PlatformStaff'&&key?.pk===ledger.pk
  ? f.commercialRecords.get(table+'|'+JSON.stringify(key))??null : priorLookup(table,key);
 const priorPut=f.extraPut;
 f.extraPut=command=>{
  if(command.TableName==='staging-PlatformStaff'&&command.Item.pk===ledger.pk){
   f.commercialRecords.set(command.TableName+'|'+JSON.stringify({pk:command.Item.pk,sk:command.Item.sk}),command.Item);
   return true;
  }
  return priorPut(command);
 };
 const result=await preview();
 assert.equal(result.statusCode,200,JSON.stringify(result.json));
 assert.equal(result.json.commercial.discount.minorAmount,1500000);
 assert.deepEqual([ledger.merchant.reservedIqd,ledger.platform.reservedIqd],[0,0]);
 const review=result.json.commercial;
 const confirm=()=>f.invoke({...selected,commercialConsent:{digest:review.digest,customerTotalMinor:review.customerTotal.minorAmount}});
 ledger.platform.reservedIqd=1500;
 assert.equal((await confirm()).json.code,'GOODS_CAMPAIGN_BUDGET_EXHAUSTED');
 assert.equal(f.orders.size,0);
 assert.equal(f.discountRow.usage_count,0);
 assert.equal(ledger.merchant.reservedIqd,0);
 ledger.platform.reservedIqd=0;
 const resultOrder=await confirm();
 assert.equal(resultOrder.statusCode,201,JSON.stringify(resultOrder.json));
 const committed=f.commercialRecords.get(ledgerKey);
 assert.deepEqual([committed.merchant.reservedIqd,committed.platform.reservedIqd],[900,600]);
 const [order]=f.orders.values();
 assert.deepEqual(order.commercialPricing.goodsDiscountAllocation.groups.map(
  row=>[row.quantity,row.discountIqd,row.merchantIqd,row.platformIqd]),[[2,750,450,300],[1,0,0,0]]);
});

for(const {label, time, window} of [
 {label:'weekly lunch',time:'2026-10-15T15:00:00+03:00',window:{day:4,startMinute:900,endMinute:901}},
 {label:'Thursday night',time:'2026-10-16T01:59:00+03:00',window:{day:4,startMinute:1320,endMinute:120}},
])test(label+' confirms inside the Baghdad window and cannot commit at its closing boundary',async()=>{
 for(const expiresBetweenPreviewAndConfirm of [false,true]){
  const f=await setup();
  f.time=Date.parse(time);
  const quote=await f.create({requestId:require('node:crypto').randomUUID()});
  f.body.quoteId=quote.quoteId;
  f.enableCommercial();
  Object.assign(f.env,{FINANCE_GENERAL_RELEASE_MODE:'REQUIRED',
   FINANCIAL_SETTLEMENT_MODEL:'FULL_CASH_AT_DELIVERY_V1',OFFER_UNIT_ALLOCATION_ENABLED:'true'});
  f.discountRow={discountId:'thursday-lunch',businessId:'b1',version:1,status:'active',type:'fixedAmount',
   value:1000,usage_count:0,usage_limit:5,validFrom:'2026-10-01T00:00:00Z',validTo:'2026-11-01T00:00:00Z',
   weeklySchedule:[window]};
  const selected={discountId:'thursday-lunch',discount:1000};
  const preview=await f.invoke({...selected,action:'preview_commercial'});
  assert.equal(preview.statusCode,200,JSON.stringify(preview.json));
  const review=preview.json.commercial;
  assert.equal(review.discount.minorAmount,1000000);
  if(expiresBetweenPreviewAndConfirm)f.time+=60000;
  const confirm=await f.invoke({...selected,commercialConsent:{
   digest:review.digest,customerTotalMinor:review.customerTotal.minorAmount}});
  if(expiresBetweenPreviewAndConfirm){
   assert.equal(confirm.statusCode,409,JSON.stringify(confirm.json));
   assert.equal(confirm.json.code,'OFFER_OUTSIDE_WEEKLY_SCHEDULE');
   assert.equal(f.orders.size,0);
   assert.equal(f.discountRow.usage_count,0);
  }else{
   assert.equal(confirm.statusCode,201,JSON.stringify(confirm.json));
   assert.equal(f.orders.size,1);
   assert.equal(f.discountRow.usage_count,1);
  }
 }
});

test('Thursday night checkout respects opening and the final campaign cutoff in Baghdad',async()=>{
 const cases = [
  {time:'2026-10-15T19:59:00+03:00',code:'OFFER_NOT_STARTED'},
  {time:'2026-10-15T21:59:00+03:00',code:'OFFER_OUTSIDE_WEEKLY_SCHEDULE'},
  {time:'2026-10-15T22:00:00+03:00'},
  {time:'2026-10-16T00:29:00+03:00'},
  {time:'2026-10-16T00:30:00+03:00',code:'OFFER_EXPIRED'},
 ];
 for(const {time,code} of cases){
  const f=await setup();
  f.time=Date.parse(time);
  const quote=await f.create({requestId:require('node:crypto').randomUUID()});
  f.body.quoteId=quote.quoteId;
  f.enableCommercial();
  Object.assign(f.env,{FINANCE_GENERAL_RELEASE_MODE:'REQUIRED',
   FINANCIAL_SETTLEMENT_MODEL:'FULL_CASH_AT_DELIVERY_V1',OFFER_UNIT_ALLOCATION_ENABLED:'true'});
  f.discountRow={discountId:'thursday-night',businessId:'b1',version:1,status:'active',type:'fixedAmount',
   value:1000,usage_count:0,usage_limit:5,validFrom:'2026-10-15T20:00:00+03:00',
   validTo:'2026-10-16T00:30:00+03:00',weeklySchedule:[{day:4,startMinute:1320,endMinute:120}]};
  const preview=await f.invoke({discountId:'thursday-night',discount:1000,action:'preview_commercial'});
  if(code){
   assert.equal(preview.statusCode,409,JSON.stringify(preview.json));
   assert.equal(preview.json.code,code);
  }else{
   assert.equal(preview.statusCode,200,JSON.stringify(preview.json));
   assert.equal(preview.json.commercial.discount.minorAmount,1000000);
  }
  assert.equal(f.orders.size,0);
  assert.equal(f.discountRow.usage_count,0);
 }
});

for(const [audience,recentOrderAfterPreview] of [
 ['returning_v1',false],['frequent_v1',false],['lapsed_v1',false],['lapsed_v1',true],
])test('checkout enforces '+audience+(recentOrderAfterPreview?' after a new delivery':'')+' before committing usage',async()=>{
 const f=await setup();
 f.enableCommercial();
 Object.assign(f.env,{FINANCE_GENERAL_RELEASE_MODE:'REQUIRED',
  FINANCIAL_SETTLEMENT_MODEL:'FULL_CASH_AT_DELIVERY_V1',OFFER_UNIT_ALLOCATION_ENABLED:'true'});
 f.discountRow={discountId:'audience-offer',businessId:'b1',version:1,status:'active',type:'fixedAmount',
  value:1000,usage_count:0,usage_limit:5,validFrom:'2026-10-01T00:00:00Z',validTo:'2026-11-01T00:00:00Z',
  merchantAudience:audience};
 const selected={discountId:'audience-offer',discount:1000};
 const preview=()=>f.invoke({...selected,action:'preview_commercial'});
 const addDelivery=days=>{
  const orderId='history-'+days;
  f.orders.set('ORDER#'+orderId+'|META',{orderId,storeId:'b1',userId:'u1',userSub:'sub1',
   status:'delivered',deliveredAt:new Date(f.time-days*86400000).toISOString()});
 };
 const denied=await preview();
 assert.equal(denied.json.code,'OFFER_NOT_ELIGIBLE');
 assert.equal(f.discountRow.usage_count,0);
 for(const days of audience==='frequent_v1'?[3,12,21]:[audience==='lapsed_v1'?61:6])addDelivery(days);
 const eligible=await preview();
 assert.equal(eligible.statusCode,200,JSON.stringify(eligible.json));
 assert.equal(eligible.json.commercial.discount.minorAmount,1000000);
 if(recentOrderAfterPreview)addDelivery(1);
 const {digest,customerTotal}=eligible.json.commercial;
 const confirmed=await f.invoke({...selected,commercialConsent:{digest,customerTotalMinor:customerTotal.minorAmount}});
 if(recentOrderAfterPreview){
  assert.equal(confirmed.statusCode,409,JSON.stringify(confirmed.json));
  assert.equal(confirmed.json.code,'OFFER_NOT_ELIGIBLE');
  assert.equal(f.discountRow.usage_count,0);
 }else{
  assert.equal(confirmed.statusCode,201,JSON.stringify(confirmed.json));
  assert.equal(f.discountRow.usage_count,1);
 }
});

test('the first-order offer can be used with a previous order at a different business, but not a sibling branch',async()=>{
 const f=await setup();
 f.enableCommercial();
 Object.assign(f.env,{FINANCE_GENERAL_RELEASE_MODE:'REQUIRED',
  FINANCIAL_SETTLEMENT_MODEL:'FULL_CASH_AT_DELIVERY_V1',OFFER_UNIT_ALLOCATION_ENABLED:'true'});
 f.discountRow={discountId:'first-order-org',businessId:'b1',version:1,status:'active',type:'fixedAmount',
  value:1000,usage_count:0,usage_limit:5,validFrom:'2026-10-01T00:00:00Z',validTo:'2026-11-01T00:00:00Z',
  firstOrderOnly:true,firstOrderScope:'organization'};
 const lookup=f.extraLookup;
 f.extraLookup=(table,key)=>table==='WhizzMerchants_Businesses'&&['sibling','different'].includes(key.businessId)
  ? {businessId:key.businessId,organizationId:key.businessId==='sibling'?'org1':'another-org'} : lookup(table,key);
 const history={orderId:'prior-order',storeId:'different',userId:'u1',userSub:'sub1',status:'delivered'};
 f.orders.set('ORDER#prior-order|META',history);
 const selected={discountId:'first-order-org',discount:1000};
 const allowed=await f.invoke({...selected,action:'preview_commercial'});
 assert.equal(allowed.statusCode,200,JSON.stringify(allowed.json));
 f.orders.set('ORDER#sibling-order|META',{...history,orderId:'sibling-order',storeId:'sibling'});
 const {digest,customerTotal}=allowed.json.commercial;
 const denied=await f.invoke({...selected,commercialConsent:{digest,customerTotalMinor:customerTotal.minorAmount}});
 assert.equal(denied.json.code,'OFFER_FIRST_ORDER_ONLY');
 assert.equal(f.discountRow.usage_count,0);
 assert.equal(f.orders.size,2);
});

test('the delivery district excludes an otherwise eligible promotion before checkout commits',async()=>{
 const f=await setup();
 f.enableCommercial();
 Object.assign(f.env,{FINANCE_GENERAL_RELEASE_MODE:'REQUIRED',
  FINANCIAL_SETTLEMENT_MODEL:'FULL_CASH_AT_DELIVERY_V1',OFFER_UNIT_ALLOCATION_ENABLED:'true'});
 f.address.regionId='zone';
 f.discountRow={discountId:'local-offer',businessId:'b1',version:1,status:'active',type:'fixedAmount',
  value:1000,usage_count:0,usage_limit:5,validFrom:'2026-10-01T00:00:00Z',validTo:'2026-11-01T00:00:00Z',
  targetRegionIds:['governorate']};
 const selected={discountId:'local-offer',discount:1000};
 const preview=await f.invoke({...selected,action:'preview_commercial'});
 assert.equal(preview.statusCode,200,JSON.stringify(preview.json));
 assert.equal(preview.json.commercial.discount.minorAmount,1000000);
 f.discountRow.excludedRegionIds=['district'];
 const {digest,customerTotal}=preview.json.commercial;
 const denied=await f.invoke({...selected,commercialConsent:{digest,customerTotalMinor:customerTotal.minorAmount}});
 assert.equal(denied.statusCode,409,JSON.stringify(denied.json));
 assert.equal(denied.json.code,'OFFER_WRONG_REGION');
 assert.equal(f.discountRow.usage_count,0);
 assert.equal(f.orders.size,0);
});

test('read-only invoice preview remains available with an active order, but sending another order is still blocked',async()=>{
 const f=await setup();f.enableCommercial();
 f.orders.set('ORDER#active|META',{orderId:'active',userId:'u1',status:'confirmed'});
 const r=await f.invoke({action:'preview_commercial'});assert.equal(r.statusCode,200,JSON.stringify(r.json));assert(r.json.commercial.customerTotal);assert.equal(f.orders.size,1);
 const sent=await f.invoke({commercialConsent:{digest:r.json.commercial.digest,customerTotalMinor:r.json.commercial.customerTotal.minorAmount}});assert.equal(sent.statusCode,409);assert.equal(f.orders.size,1);
});
test('modern inventory lookup is absent rather than organization metadata; no-stock still blocks actual order',async()=>{
 const f=await setup(),sdk=require('@aws-sdk/lib-dynamodb');
 const missing=await f.adapterDb.send(new sdk.GetCommand({TableName:'staging-MerchantPlatform',Key:{pk:'BRANCH#b1',sk:'INVENTORY_RESERVATION#not-created'}}));assert.equal(missing.Item,null);
 f.products.get('p1').stock=0;const before=f.transactions.length,r=await f.invoke();assert.equal(r.statusCode,409,JSON.stringify(r.json));assert.equal(r.json.message,'INSUFFICIENT_STOCK');assert.equal(f.orders.size,0);assert.equal(f.transactions.length,before);assert.equal([...f.saved.values()][0].consumption,undefined);
});
