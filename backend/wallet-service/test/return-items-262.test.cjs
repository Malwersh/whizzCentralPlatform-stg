'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{createReturnItemManifest:create,verifyReturnItemReceipt:verify}=require('../dist/returnItems');
const order={orderId:'order1',assignmentAttemptCounter:1,items:[{lineId:'line_1',name:'وجبة',quantity:2},{lineId:'line_2',name:'وجبة إضافية',quantity:1}]},m=()=>create(order,'a'.repeat(64)),at='2026-10-21T00:00:00.000Z',payload=()=>[{lineId:'line_1',receivedQty:2,condition:'SEALED_INTACT'},{lineId:'line_2',receivedQty:1,condition:'DAMAGED'}];
test('manifest is server pinned with unique order line identities and integral expected quantities',()=>{assert.equal(m().lines[0].expectedQty,2);assert.equal(create({...order,items:undefined},'a'),null);for(const items of [[{lineId:'same',name:'x',quantity:1},{lineId:'same',name:'y',quantity:2}],[{lineId:'line1',name:'x',quantity:1.5}]])assert.equal(create({...order,items},'a'),null);});
test('a gift requires a matching saved checkout line before it enters the return manifest',()=>{
 const itemId='p'.repeat(150);
 const gift={lineId:'GIFT#'+itemId,itemId,name:'عصير',quantity:1,unitPrice:0,
  benefitKind:'MERCHANT_GIFT',netMinor:0,referenceMinor:2500000};
 const giftOrder={...order,items:[gift]};
 assert.equal(create(giftOrder,'a'),null);
 const saved={...giftOrder,commercialPricing:{merchantGift:{line:{...gift}}}};
 const manifest=create(saved,'a');
 assert.equal(manifest.lines[0].name,'عصير · هدية');
 assert.equal(verify(manifest,[{lineId:gift.lineId,receivedQty:1,condition:'DAMAGED'}],'owner1',at).allItemsReceived,true);
 assert.equal(create({...saved,items:[{...gift,unitPrice:5000}]},'a'),null);
 assert.equal(create({...saved,items:[{...gift,referenceMinor:1000}]},'a'),null);
});
test('received damage is a condition of returned units and is not counted twice',()=>{const r=verify(m(),payload(),'owner1',at);assert.equal(r.allItemsReceived,true);assert.equal(r.condition,'DAMAGED');assert.equal(r.receipt.receivedTotal,3);assert.equal(r.receipt.expectedTotal,3);assert.equal(r.receipt.unresolvedTotal,0);assert.equal(r.receipt.resaleAuthorized,false);});
test('partial receipt keeps the exact remainder unresolved without asserting loss or blame',()=>{const p=payload();p[0].receivedQty=1;const r=verify(m(),p,'owner1',at);assert.equal(r.allItemsReceived,false);assert.equal(r.condition,'MISSING');assert.equal(r.receipt.unresolvedTotal,1);assert.equal(r.receipt.unreceivedMeans,'UNRESOLVED_CUSTODY_NOT_PROVEN_LOSS');assert.equal(r.receipt.recordedBy,'owner1');});
test('zero receipt requires MISSING and positive receipt cannot use MISSING',()=>{let p=payload();p[0].receivedQty=0;assert.throws(()=>verify(m(),p,'owner1',at),/RETURN_ITEMS_INVALID/);p[0].condition='MISSING';assert.equal(verify(m(),p,'owner1',at).receipt.unresolvedTotal,2);p[0].receivedQty=1;assert.throws(()=>verify(m(),p,'owner1',at),/RETURN_ITEMS_INVALID/);});
for(const mutate of [p=>p.pop(),p=>p[0].receivedQty=3,p=>p[0].receivedQty=-1,p=>p[0].receivedQty=.5,p=>p[0].receivedQty='2',p=>p[1].lineId='line_1',p=>p[1].lineId='foreign',p=>p[0].expectedQty=200,p=>p[0].condition='AUTO_DISPOSED',p=>p[0].actorId='fake'])test('invalid line receipt rejected '+mutate.toString(),()=>{const p=payload();mutate(p);assert.throws(()=>verify(m(),p,'owner1',at),/RETURN_ITEMS_INVALID/);});
test('modified manifest seal is rejected',()=>{const manifest=m();manifest.lines[0].expectedQty=100;assert.throws(()=>verify(manifest,payload(),'owner1',at),/RETURN_ITEMS_INVALID/);});
