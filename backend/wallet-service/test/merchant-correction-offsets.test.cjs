'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {TransactWriteCommand}=require('@aws-sdk/lib-dynamodb');
const {setup}=require('./helpers/driver-financial-fixture.cjs');
const {reserveMerchantCorrections:reserve,finishMerchantCorrections:finish,verifyMerchantCorrectionSettlement:verify,correctionAmounts}=require('../dist/merchantCorrectionOffsets');
const P='staging-MerchantPlatform',pk='MERCHANT_CORRECTIONS#branch1',at='2026-10-23T00:00:00.000Z';
function fixture(debt=12000,credit=0){const f=setup();require('./helpers/merchant-correction-seed.cjs')(f,'owner1',{debt,credit});const original=f.db;f.db={send:async c=>{if(c.constructor.name==='QueryCommand'){const items=[...f.rows.values()].filter(r=>r.pk===pk&&r.sk.startsWith('REQUEST#'));return {Items:structuredClone(items)};}return original.send(c);}};return f;}
const request=(payoutId='payout1',baseIqd=9000)=>({branchId:'branch1',ownerId:'owner1',payoutId,baseIqd,at});
const commit=(f,ops)=>f.db.send(new TransactWriteCommand({TransactItems:ops}));
const row=r=>({payoutId:'payout1',branchId:'branch1',ownerId:'owner1',amount:{minorAmount:r.amountIqd*1000},baseAmount:{minorAmount:9000000},correctionSettlement:r.snapshot});
test('only one concurrent settlement reserves a debt and credit position',async()=>{const f=fixture(),[a,b]=await Promise.all([reserve(f.db,request()),reserve(f.db,request('payout2'))]);await commit(f,a.operations);await assert.rejects(commit(f,b.operations));await assert.rejects(reserve(f.db,request('payout3')),/ACTIVE_SETTLEMENT/);assert.equal(f.get(P,{pk,sk:'POSITION'}).debtReservedIqd,9000);});
test('residual debt carries across cycles and second cycle never recovers above remaining debt',async()=>{const f=fixture(),a=await reserve(f.db,request());await commit(f,a.operations);await commit(f,await finish(f.db,row(a),true,at));const b=await reserve(f.db,request('payout2'));assert.equal(b.snapshot.debtIqd,3000);assert.equal(b.amountIqd,6000);});
test('credit and debt are included in one arithmetic snapshot, while manual collection leaves debt outstanding',async()=>{const f=fixture(12000,2000),a=await reserve(f.db,request());assert.equal(a.snapshot.creditIqd,2000);assert.equal(a.snapshot.debtIqd,11000);assert.equal(a.amountIqd,0);const p=f.get(P,{pk:'OPERATIONAL_SETTINGS#MERCHANT_CORRECTIONS',sk:'CURRENT'});p.recoveryMode='MANUAL_COLLECTION';const b=await reserve(f.db,request());assert.equal(b.amountIqd,11000);assert.equal(b.snapshot.debtIqd,0);});
test('policy change and correction posted during preparation invalidate reservation transaction',async()=>{for(const change of ['policy','position']){const f=fixture(),a=await reserve(f.db,request());if(change==='policy')f.get(P,{pk:'OPERATIONAL_SETTINGS#MERCHANT_CORRECTIONS',sk:'CURRENT'}).version++;else f.get(P,{pk,sk:'POSITION'}).version++;await assert.rejects(commit(f,a.operations));assert.equal(f.get(P,{pk,sk:'POSITION'}).debtReservedIqd,undefined);}});
test('cancellation releases reservations; terminal settlement cannot consume them twice',async()=>{const f=fixture(),a=await reserve(f.db,request());await commit(f,a.operations);await commit(f,await finish(f.db,row(a),false,at));await assert.rejects(finish(f.db,row(a),true,at));assert.equal(f.get(P,{pk,sk:'POSITION'}).debtRecoveredIqd,0);assert.equal(f.get(P,{pk,sk:'POSITION'}).debtReservedIqd,0);});
test('unknown policy, owner transfer and tampered reservation cannot authorize deduction',async()=>{const f=fixture();await assert.rejects(reserve(f.db,{...request(),ownerId:'other'}),/POSITION_INVALID/);f.get(P,{pk:'OPERATIONAL_SETTINGS#MERCHANT_CORRECTIONS',sk:'CURRENT'}).recoveryMode='UNKNOWN';await assert.rejects(reserve(f.db,request()),/POLICY_REQUIRED/);const g=fixture(),a=await reserve(g.db,request());await commit(g,a.operations);const r=row(a);r.correctionSettlement.debtIqd--;assert.throws(()=>correctionAmounts(r),/PROOF_INVALID/);});
test('settled proof requires immutable terminal reservation and matching completion time',async()=>{const f=fixture(),a=await reserve(f.db,request()),r=row(a);await commit(f,a.operations);await assert.rejects(verify(f.db,{...r,paidAt:at}),/SETTLED_PROOF/);await commit(f,await finish(f.db,r,true,at));await verify(f.db,{...r,paidAt:at});await assert.rejects(verify(f.db,{...r,paidAt:'2026-10-24T00:00:00.000Z'}),/SETTLED_PROOF/);});

test('a 3760 correction offsets 2000 in one cycle and carries exactly 1760 to the next', async () => {
 const f = fixture(3760);
 const first = await reserve(f.db, request('payout1', 2000));
 assert.equal(first.snapshot.debtIqd, 2000);
 assert.equal(first.amountIqd, 0);
 await commit(f, first.operations);
 const settled = {...row(first), baseAmount: {minorAmount: 2000000}};
 await commit(f, await finish(f.db, settled, true, at));
 const second = await reserve(f.db, request('payout2', 8000));
 assert.equal(second.snapshot.debtIqd, 1760);
 assert.equal(second.amountIqd, 6240);
});
