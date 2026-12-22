'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {fixture}=require('./helpers/commercial-source-fixture.cjs');
const {createStagingCommercialSource:create}=require('../dist/orderCommercialSource');
const {createStagingOrderGoodsPricing}=require('../dist/orderGoodsPricing');
const budget=require('../../staff-service/goods-campaign-budget');
const source=o=>create({...o,enableFullCash:true});
test('new order pins budget commitment with no platform cash dependency',async()=>{
 const f=fixture('org','owner',source);f.funded();Object.assign(f.input.discount.campaign,{usage_limit:10,type:'fixedAmount',value:1000});f.records.delete('staging-Wallets|'+JSON.stringify({walletId:'WALLET#PLATFORM',sk:'META'}));
 const r=await f.prepare();assert.equal(r.financialSnapshot.schemaVersion,3);assert.equal(r.funding.holdId,null);
 assert.equal(f.calls.some(c=>c.input.Key?.walletId==='WALLET#PLATFORM'),false);
 const commitment=r.operations.find(x=>x.Put?.Item.sk==='FULL_CASH_FUNDING_COMMITMENT')?.Put.Item;
 assert.equal(commitment.status,'COMMITTED');assert.equal(commitment.snapshotDigest,r.financialSnapshot.digest);
 assert.equal(commitment.platformGoodsFunding.minorAmount,500000);
 assert.equal(r.operations.some(x=>x.Update?.TableName==='staging-Wallets'),false);
 assert.equal(r.operations.some(x=>x.Put?.Item.sk==='PROMOTION_FUNDING'),false);
});
test('budget model preserves agreement and owner consent checks',async()=>{
 const f=fixture('org','owner',source);f.funded();f.change('staging-MerchantPlatform',{pk:'COMMERCIAL_AGREEMENT#a1',sk:'ACCEPTANCE#1'}).subjectId='foreign';
 await assert.rejects(f.prepare());
});
test('platform-funded goods require a finite approved campaign exposure instead of falling back to wallet cash',async()=>{
 const f=fixture('org','owner',source);f.funded();await assert.rejects(f.prepare(),/PLATFORM_GOODS_EXPOSURE_LIMIT_REQUIRED/);
 assert.equal(f.calls.some(c=>c.input.Key?.walletId==='WALLET#PLATFORM'),false);
});
test('budgeted shared goods put the actual split and version fence in the checkout transaction',async()=>{
 const f=fixture('org','owner',source);
 f.funded();
 const table='staging-PlatformStaff',scope={policyId:'fp1',policyVersion:1,branchId:'b1',campaignId:'d1',campaignVersion:1};
 Object.assign(f.input.discount.campaign,{usage_limit:50,type:'fixedAmount',value:1000});
 const priced=await createStagingOrderGoodsPricing({db:{send:async({input})=>({Item:f.change(input.TableName,input.Key)})}})
  .price({branchId:'b1',items:f.input.items});
 f.input.discount.allocation={goodsFingerprint:priced.fingerprint,
  weights:priced.lines.map(line=>({lineId:line.lineId??line.productId,unitWeightMinor:line.unitPrice.minorAmount}))};
 const policy=f.change(table,{pk:'DISCOUNT_FUNDING#fp1',sk:'CURRENT'});
 policy.budgeted=true;
 f.bind();
 await assert.rejects(f.prepare(),/GOODS_CAMPAIGN_BUDGET_UNAVAILABLE/);
 const key=budget.keyFor('fp1');
 const row=budget.initialize(policy,{merchantIqd:200000,platformIqd:200000},'2026-10-01T00:00:00.000Z');
 row.merchant.consumedIqd=114000;
 row.merchant.reservedIqd=5500;
 f.put(table,key,row);
 const checkout=await f.prepare();
 const commitment=checkout.operations.find(op=>op.Put?.Item.sk==='FULL_CASH_FUNDING_COMMITMENT').Put.Item;
 assert.deepEqual(commitment.campaignBudget,{...scope,merchantIqd:500,platformIqd:500});
 assert.deepEqual(checkout.funding.campaignBudget,commitment.campaignBudget);
 const reserve=checkout.operations.find(op=>op.Put?.Item.pk===key.pk).Put;
 assert.equal(reserve.ExpressionAttributeValues[':v'],1);
 assert.equal(budget.read(reserve.Item,scope).merchant.availableIqd,80000);
 const consume=budget.movement(table,reserve.Item,scope,'CONSUME',{merchantIqd:500,platformIqd:500},'delivery').Put.Item;
 assert.equal(budget.read(consume,scope).merchant.availableIqd,80000);
 const reverse=budget.movement(table,consume,scope,'REVERSE',{merchantIqd:500,platformIqd:500},'refund').Put.Item;
 const merchant=budget.read(reverse,scope).merchant;
 assert.equal(merchant.availableIqd,80000);
 assert.equal(merchant.netIqd,114000);
 const release=budget.movement(table,reserve.Item,scope,'RELEASE',{merchantIqd:500,platformIqd:500},'cancel').Put.Item;
 assert.equal(budget.read(release,scope).merchant.availableIqd,80500);
 f.change(table,key).platform.allocatedIqd=499;
 await assert.rejects(f.prepare(),/GOODS_CAMPAIGN_BUDGET_EXHAUSTED/);
});

test('self allocation keeps 80000 after consumption and returns to 86000 on eligible cancellation',async()=>{
 const {prepareFullCashRelease}=require('../dist/fullCashRelease');
 const f=fixture('org','owner',source);
 const table='staging-MerchantPlatform',holdTable='staging-Holds';
 const scope=budget.selfScope('b1','d1'),budgetKey=budget.keyFor(scope.policyId);
 f.change('WhizzMerchants_Products',{productId:'p1'}).price=20000;
 f.input.discount={
  snapshot:{discountId:'d1',version:1,source:'MERCHANT',target:'GOODS',amount:6000000},
  campaign:{discountId:'d1',businessId:'b1',valid_from:'2026-10-01T00:00:00.000Z',valid_to:'2026-11-01T00:00:00.000Z',
   version:1,type:'fixedAmount',value:6000,usage_limit:100,selfBudgetIqd:200000},
 };
 const getDb={send:async({input})=>({Item:structuredClone(f.change(input.TableName,input.Key))})};
 const priced=await createStagingOrderGoodsPricing({db:getDb}).price({branchId:'b1',items:f.input.items});
 f.input.discount.allocation={goodsFingerprint:priced.fingerprint,
  weights:priced.lines.map(line=>({lineId:line.lineId??line.productId,unitWeightMinor:line.unitPrice.minorAmount}))};
 const row=budget.initialize({...scope,id:scope.policyId,version:1},{merchantIqd:200000,platformIqd:0},'2026-10-01');
 row.merchant.consumedIqd=114000;
 f.put(table,budgetKey,row);
 const checkout=await f.prepare();
 const reserve=checkout.operations.find(op=>op.Put?.Item.pk===budgetKey.pk).Put.Item;
 const commitment=checkout.operations.find(op=>op.Put?.Item.sk==='FULL_CASH_FUNDING_COMMITMENT').Put.Item;
 assert.equal(commitment.campaignBudget.merchantIqd,6000);
 assert.equal(budget.read(reserve,scope).merchant.availableIqd,80000);
 const consume=budget.movement(table,reserve,scope,'CONSUME',{merchantIqd:6000,platformIqd:0},'delivery').Put.Item;
 assert.equal(budget.read(consume,scope).merchant.availableIqd,80000);
 f.put(table,budgetKey,reserve);
 const holdKey={orderId:f.input.orderId,sk:'FULL_CASH_FUNDING_COMMITMENT'};
 f.put(holdTable,holdKey,commitment);
 const order={orderId:f.input.orderId,storeId:'b1',holdAmount:0,holdStatus:'NOT_REQUIRED',status:'pending',
  financialSnapshot:checkout.financialSnapshot,commercialPricing:{funding:checkout.funding}};
 const offer={allocation:{driverWalletHold:require('../dist/money').fromWholeIqd(0),platformGoodsDiscountFunding:commitment.platformGoodsFunding}};
 const release=await prepareFullCashRelease(getDb,order,offer,'2026-10-15T12:00:03.000Z','cancel-op',true);
 const released=release.operations.find(op=>op.Put?.Item.pk===budgetKey.pk).Put.Item;
 assert.equal(budget.read(released,scope).merchant.availableIqd,86000);
 assert.equal(release.operations.find(op=>op.Update?.Key.sk===holdKey.sk).Update.ExpressionAttributeValues[':u0'],'RELEASED');
 f.put(holdTable,holdKey,{...commitment,status:'RELEASED'});
 f.put(table,budgetKey,released);
 await assert.rejects(prepareFullCashRelease(getDb,order,offer,'2026-10-15T12:00:04.000Z','cancel-op',true),/FULL_CASH_RELEASE_CONFLICT/);
 assert.equal(budget.read(f.change(table,budgetKey),scope).merchant.availableIqd,86000);
});
