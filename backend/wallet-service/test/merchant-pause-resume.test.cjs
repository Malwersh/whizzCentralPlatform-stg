const {test}=require('node:test'),assert=require('node:assert/strict');
const {setup}=require('./helpers/driver-financial-fixture.cjs');
const {resumeMerchantPause}=require('../dist/merchantPauseResume');
function fixture(){const f=setup(),at=new Date(f.time).toISOString();const row={operationId:'MERCHANT_RESUME#branch1#pause1',kind:'MERCHANT_RESUME',branchId:'branch1',ownerId:'owner1',pauseId:'pause1',pausedAt:new Date(f.time-900000).toISOString(),status:'PENDING',nextAttemptAt:Math.floor(f.time/1000)};f.put('staging-WalletLifecycle',row);const b=f.get('WhizzMerchants_Businesses',{businessId:'branch1'});Object.assign(b,{isActive:true,onboardingSchemaVersion:1,onboardingComplete:true,acceptingOrders:false,orderPauseId:'pause1',ordersPausedUntil:at,lastStatusUpdate:row.pausedAt});return {f,b,row,at};}
test('due pause resumes once with atomic branch and queue fences',async()=>{const {f,row,at}=fixture();assert.equal((await resumeMerchantPause(f.db,row,at)).resumed,true);const b=f.get('WhizzMerchants_Businesses',{businessId:'branch1'});assert.equal(b.acceptingOrders,true);assert.equal(b.orderPauseId,undefined);assert.equal(f.get('staging-WalletLifecycle',{operationId:row.operationId}).status,'DONE');await assert.rejects(resumeMerchantPause(f.db,row,at));});
test('manual closure, platform suspension, changed owner, or deletion never reopens branch',async()=>{for(const mutate of [b=>delete b.orderPauseId,b=>b.platformSuspended=true,b=>b.ownerId='other',b=>b.deletionRequestId='closing']){const {f,b,row,at}=fixture();mutate(b);assert.equal((await resumeMerchantPause(f.db,row,at)).resumed,false);assert.equal(b.acceptingOrders,false);}});
test('a deletion marker prevents resume and a concurrent manual action wins',async()=>{let {f,row,at}=fixture();f.put('staging-AccountDeletion',{pk:'ACCOUNT_LIFECYCLE#MERCHANT#owner1',sk:'META',state:'CLOSING'});assert.equal((await resumeMerchantPause(f.db,row,at)).resumed,false);({f,row,at}=fixture());f.beforeCommit=()=>{f.get('WhizzMerchants_Businesses',{businessId:'branch1'}).lastStatusUpdate='manual-change';};await assert.rejects(resumeMerchantPause(f.db,row,at));assert.equal(f.get('staging-WalletLifecycle',{operationId:row.operationId}).status,'PENDING');});

test('an active ownership transfer defers resume and a concurrent transfer wins',async()=>{
 const {f,b,row,at}=fixture();
 b.orderIntakeTransferRequestId='transfer';
 b.orderIntakeTransferExpiresAt=Date.parse(at)+600000;
 assert.deepEqual(await resumeMerchantPause(f.db,row,at),{deferred:true});
 assert.equal(b.acceptingOrders,false);
 delete b.orderIntakeTransferRequestId;delete b.orderIntakeTransferExpiresAt;
 f.beforeCommit=()=>{b.orderIntakeTransferRequestId='other-transfer';};
 await assert.rejects(resumeMerchantPause(f.db,row,at));
 assert.equal(b.acceptingOrders,false);
});
