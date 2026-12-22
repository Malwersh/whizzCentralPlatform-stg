'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),ready=require('./helpers/full-cash-flow-fixture.cjs');
const {createStagingCodReassignment}=require('../dist/codReassignment'),{createStagingCodReturn}=require('../dist/codReturn'),{createStagingCodIntegration}=require('../dist/codIntegration');
const key={PK:'ORDER#order1',SK:'META'},d={kind:'DRIVER',subjectId:'driver1'},owner={kind:'MERCHANT_OWNER',subjectId:'owner1'};
const selector=f=>({orderId:'order1',offerId:f.get('WizzOrders',key).financialAcceptance.offerId,attempt:1});
const options=(f,actor=d)=>({db:f.db,now:()=>f.time,enableFullCash:true,enableDeliveryFunding:true,reassignmentWindowSeconds:60,authenticate:async()=>actor});
test('V3 unassignment refunds exactly its collateral and retains order funding budget',async()=>{const f=await ready();const r=await createStagingCodReassignment(options(f)).unassign({...selector(f),cashCollected:false,reason:'Emergency'});assert.equal(r.kind,'COD_UNASSIGNED');assert.equal(f.get('staging-Wallets',{walletId:'WALLET#DRIVER#driver1',sk:'META'}).availableBalance,20000);assert.equal(f.get('staging-Holds',{orderId:'order1',sk:'FULL_CASH_FUNDING_COMMITMENT'}).status,'COMMITTED');assert.equal(f.get('staging-Holds',{orderId:'order1',sk:'ASSIGNMENT_RELEASE#1'}).schemaVersion,3);await f.wave.run({orderId:'order1',branchId:'branch1',waveNumber:2,driverIds:['driver2']});assert.equal(f.sent.find(x=>x.driverId==='driver2'&&x.message.offer.waveNumber===2).message.offer.driverWalletHold.minorAmount,8700000);});
test('V3 owner cancellation releases collateral and budget without platform cash movement',async()=>{const f=await ready();await createStagingCodReassignment(options(f,owner)).cancelBeforePickup({...selector(f),cashCollected:false,branchId:'branch1',goodsRetainedByBranch:true});assert.equal(f.get('WizzOrders',key).status,'cancelled');assert.equal(f.get('staging-Holds',{orderId:'order1',sk:'FULL_CASH_FUNDING_COMMITMENT'}).status,'RELEASED');assert.equal(f.get('staging-PlatformStaff',{pk:'DELIVERY_RESERVATION#order1',sk:'META'}).status,'RELEASED');assert.equal(f.get('staging-Holds',{orderId:'order1',sk:'MERCHANT_PAYABLE'}),undefined);assert.equal(f.calls.some(c=>c.input.Key?.walletId==='WALLET#PLATFORM'),false);});
test('V3 return receipt releases original collateral and budget exactly once',async()=>{const f=await ready(),order=f.get('WizzOrders',key);order.status=order.orderStatus='arrived_at_customer';const service=createStagingCodReturn(options(f)),v=selector(f),r=await service.requestReturn({...v,reason:'CUSTOMER_UNREACHABLE',cashCollected:false});const chosen={...v,returnId:r.returnId};await service.arriveReturn(chosen);const result=await createStagingCodReturn(options(f,owner)).confirmReceipt({...chosen,branchId:'branch1',expectedVersion:2,allItemsReceived:true,condition:'INTACT',driverResponsibility:'NONE',cashCollected:false});assert.equal(result.status,'CONFIRMED');assert.equal(f.get('staging-Wallets',{walletId:'WALLET#DRIVER#driver1',sk:'META'}).availableBalance,20000);assert.equal(f.get('staging-Holds',{orderId:'order1',sk:'FINANCIAL_OUTCOME'}).schemaVersion,3);assert.equal(f.get('staging-Holds',{orderId:'order1',sk:'MERCHANT_PAYABLE'}),undefined);});
test('integration worker verifies new acceptance and updates metrics once',async()=>{const f=await ready();const event=[...f.rows.values()].find(r=>r.kind==='COD_ACCEPTANCE_OUTBOX');const service=createStagingCodIntegration({db:f.db,now:()=>f.time,enableFullCash:true,enableDeliveryFunding:true});const r=await service.processEvent(event.operationId);assert.equal(r.status,'INTEGRATED');assert.equal((await service.processEvent(event.operationId)).replayed,true);});
test('replacement driver completes against their new collateral, retaining release evidence',async()=>{
 const {createFullCashCompletion}=require('../dist/fullCashCompletion'),f=await ready();
 await createStagingCodReassignment(options(f)).unassign({...selector(f),cashCollected:false,reason:'Emergency'});
 await f.wave.run({orderId:'order1',branchId:'branch1',waveNumber:2,driverIds:['driver2']});
 const message=f.sent.find(x=>x.driverId==='driver2'&&x.message.offer.waveNumber===2).message;
 await f.accept('driver2',{waveNumber:2,offerId:message.offer.offerId});
 const order=f.get('WizzOrders',key);order.status=order.orderStatus='arrived_at_customer';
 const complete=createFullCashCompletion({db:f.db,now:()=>f.time,enabled:true,authenticateDriver:async()=>({driverId:'driver2',subjectId:'driver2'})});
 const archive=f.get('staging-Holds',{orderId:'order1',sk:'ASSIGNMENT_RELEASE#1'}),saved=archive.operationId;
 archive.operationId='tampered';await assert.rejects(complete.complete({orderId:'order1',cashCollected:true}));archive.operationId=saved;
 await complete.complete({orderId:'order1',cashCollected:true});
 assert.equal(f.get('WizzOrders',key).status,'delivered');
 assert.equal(f.get('staging-Wallets',{walletId:'WALLET#DRIVER#driver1',sk:'META'}).availableBalance,20000);
 assert.equal(f.get('staging-Wallets',{walletId:'WALLET#MERCHANT#branch1',sk:'META'}).lockedBalance,7875);
});
test('completion outbox counts delivery and creates one driver notice',async()=>{
 const {createFullCashCompletion}=require('../dist/fullCashCompletion'),f=await ready();
 const integration=createStagingCodIntegration({db:f.db,now:()=>f.time,enableFullCash:true,enableDeliveryFunding:true});
 const acceptance=[...f.rows.values()].find(x=>x.kind==='COD_ACCEPTANCE_OUTBOX');await integration.processEvent(acceptance.operationId);
 const o=f.get('WizzOrders',key);o.status=o.orderStatus='arrived_at_customer';
 await createFullCashCompletion({db:f.db,enabled:true,now:()=>f.time,authenticateDriver:async()=>({driverId:'driver1',subjectId:'driver1'})}).complete({orderId:'order1',cashCollected:true});
 const completion=[...f.rows.values()].find(x=>x.kind==='COD_COMPLETION_OUTBOX');assert.ok(completion);
 assert.equal((await integration.processEvent(completion.operationId)).status,'INTEGRATED');
 assert.equal((await integration.processEvent(completion.operationId)).replayed,true);
 assert.equal(f.get('WizzDriverPerformanceMetrics_staging',{PK:'DRIVER#driver1',SK:'METRICS'}).financialCompletedCount,1);
 assert.equal([...f.rows.values()].filter(x=>x.financialEventKind==='COD_COMPLETION_OUTBOX').length,1);
});


test('expired offers reach wave five and the same driver can accept and settle the bonus once', async () => {
 const {fixture} = require('./helpers/dispatch-cycle-fixture.cjs');
 const {route} = require('./helpers/driver-offer-fixture.cjs');
 const {createStagingDispatchCycleStore} = require('../dist/dispatchCycleStore');
 const {createStagingDispatchFinancialHost} = require('../dist/dispatchLegacyHost');
 const {createStagingPinnedFinancialRunner} = require('../dist/dispatchWaveExecutor');
 const {createFullCashCompletion} = require('../dist/fullCashCompletion');
 const {ScanCommand} = require('@aws-sdk/lib-dynamodb');
 const f = fixture('FINANCIAL', {enableFullCash:true});
 const key = {PK:'ORDER#order1', SK:'META'};
 const limits = f.get('staging-PlatformStaff', {pk:'OPERATIONAL_SETTINGS#DELIVERY_OPERATIONS',sk:'CURRENT'});
 Object.assign(limits.values.dispatch.profiles.FINANCIAL.recovery, {
  enabled:true, radiusMeters:30000, boostBasisPoints:2500, maximumPickupEtaSeconds:1200,
  durationSeconds:60, budgetMinor:3000000,
 });
 f.get('WizzOrders',key).commercialPricing = {agreement:{id:'a1',version:1,termsHash:'a'.repeat(64)}};
 f.get('WizzDriverLiveState_staging',{driverId:'driver2'}).isSearching = false;
 Object.assign(f.get('WizzDriverLiveState_staging',{driverId:'driver1'}), {
  current_work_region_id:'zone1',allowed_region_ids:['zone1'],allowed_region_ids_priority0:['zone1'],metricsSnapshot_totalTrips:0,
 });
 const source = f.db.send;
 f.db.send = async cmd => cmd instanceof ScanCommand && cmd.input.TableName === 'WizzDriverLiveState_staging'
  ? {Items:[f.get('WizzDriverLiveState_staging',{driverId:'driver1'})]}
  : source(cmd);
 const common = {db:f.db,now:()=>f.time,enableFullCash:true};
 const store = createStagingDispatchCycleStore(common);
 await store.create(f.input);
 const runner = createStagingPinnedFinancialRunner({...common,
  cognito:{async send(cmd){return {Enabled:true,Username:cmd.input.Username,UserStatus:'CONFIRMED',
   UserAttributes:[{Name:'sub',Value:cmd.input.Username}]};}},
  router:{async getRoute(a,b){const r=route('live-test',a,b);
   r.route.measuredAt=new Date(f.time).toISOString();r.route.expiresAt=new Date(f.time+60000).toISOString();return r;}},
  sendOffer:async(driverId,message)=>{f.sent.push({driverId,message});},
 });
 const host = createStagingDispatchFinancialHost({...common,mode:'REQUIRED',
  start:({orderId,assignmentId})=>runner.run({orderId,assignmentId,owner:'worker',leaseSeconds:10}),
 });
 for(let number=1; number<=5; number++){
  f.get('WizzDriverLiveState_staging',{driverId:'driver1'}).locationUpdatedAt=new Date(f.time).toISOString();
  await host.processOrder('order1');
  assert.equal(f.job().currentWaveNumber,number);
  if(number<5) f.time+=60001;
 }
 const first=f.sent.find(row=>row.message.waveNumber===1);
 const recovery=f.sent.filter(row=>row.message.waveNumber===5);
 assert.equal(recovery.length,1);
 assert.equal(recovery[0].driverId,first.driverId);
 const {offer}=recovery[0].message;
 assert.equal(offer.recoveryBonus.minorAmount,750000);
 assert.deepEqual(offer.customerCashToCollect,first.message.offer.customerCashToCollect);
 const accepted=await f.accept('driver1',{waveNumber:5,offerId:offer.offerId});
 assert.equal(accepted.holdAmount,offer.driverWalletHold.minorAmount/1000);
 assert.equal((await f.accept('driver1',{waveNumber:5,offerId:offer.offerId})).replayed,true);
 f.get('WizzOrders',key).status=f.get('WizzOrders',key).orderStatus='arrived_at_customer';
 const completion=createFullCashCompletion({db:f.db,now:()=>f.time,enabled:true,
  authenticateDriver:async()=>({driverId:'driver1',subjectId:'driver1'})});
 const settled=await completion.complete({orderId:'order1',cashCollected:true});
 assert.equal(settled.cashCollectedAmount,offer.customerCashToCollect.minorAmount/1000);
 assert.equal((await completion.complete({orderId:'order1',cashCollected:true})).replayed,true);
 const journal=f.get('staging-MerchantPlatform',{pk:'FULL_CASH_JOURNAL#order1',sk:'META'});
 assert.deepEqual(journal.debit,journal.credit);
 assert.equal(journal.lines.find(line=>line.account==='DISPATCH_RECOVERY_BONUS_EXPENSE').amount.minorAmount,750000);
});
