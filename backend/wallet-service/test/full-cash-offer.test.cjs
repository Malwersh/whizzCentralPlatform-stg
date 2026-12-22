'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {input,at}=require('./helpers/driver-offer-fixture.cjs');
const {fromWholeIqd:m}=require('../dist/money');
const {prepareFullCashOrderSnapshot:snapshot,buildFullCashOffer:build,verifyFullCashOffer:verify,fullCashOfferView:view,prepareFullCashOfferAcceptance:accept,verifyFullCashAssignment:assignment}=require('../dist/fullCashOffer');
const {resolveFinancialOffer}=require('../dist/financialOfferVersion');
function source(){const base=input('2750');Object.assign(base.order.allocation,{goodsGross:m(10500),merchantGoodsDiscount:m(1050),merchantCommission:m(1575),customerDeliveryFee:m(1500),driverTip:m(500)});base.order.confirmedCustomerTotal=m(11950);return {schemaVersion:3,base,deliveryFunding:{policyPin:{policyId:'policy1',version:1,termsHash:'a'.repeat(64)},allocation:{schemaVersion:1,referenceFee:m(2500),customerFee:m(1500),subsidy:m(1000),merchantShare:m(0),platformShare:m(1000)}}};}
function decision(offered,v=source()){const b=offered.baseOffer;return {offer:offered,offerId:b.offerId,driverId:b.driverId,subjectId:b.driverSubjectId,assignmentId:b.assignmentId,assignmentVersion:b.assignmentVersion,order:v.base.order,deliveryFunding:v.deliveryFunding,at,policy:{version:b.policyVersion,enabledRuleVersions:[{id:b.calculation.rule.id,version:b.calculation.rule.version,hash:b.ruleHash}]}};}
test('immutable full-cash snapshot pins model and funding without mutating old contracts',()=>{const v=source(),before=JSON.stringify(v),s=snapshot({order:v.base.order,deliveryFunding:v.deliveryFunding}),o=build(v);assert.deepEqual(s,o.financialSnapshot);assert.equal(s.schemaVersion,3);assert.equal(o.settlement.allocation.driverWalletHold.minorAmount,8700000);assert.equal(o.baseOffer.allocation.driverWalletHold.minorAmount,9950000);assert.equal(JSON.stringify(v),before);assert.ok(Object.isFrozen(o.financialSnapshot.order));assert.deepEqual(verify(o),o);assert.throws(()=>resolveFinancialOffer(o,true));});
test('driver view shows actual collection and hold without exposing funding or commission',()=>{const o=build(source()),r=view(o,'driver1','driver-sub',at);assert.equal(r.schemaVersion,3);assert.equal(r.customerCashToCollect.minorAmount,11950000);assert.equal(r.driverCashRetained.minorAmount,3250000);assert.equal(r.driverWalletHold.minorAmount,8700000);assert.equal(r.laterWalletEarningCredit.minorAmount,0);for(const k of ['financialSnapshot','deliveryFunding','settlement','source','merchantCommission'])assert.equal(r[k],undefined);assert.throws(()=>view(o,'other','driver-sub',at));assert.throws(()=>view(o,'driver1','driver-sub','2026-10-15T12:01:00.000Z'));});
test('acceptance pins new collateral and credits, and requires an explicit new lifecycle writer',()=>{const o=build(source()),p=accept(decision(o));assert.equal(p.legacyWalletAmounts.acceptanceHoldIqd,8700);assert.equal(p.legacyWalletAmounts.completionEarningCreditIqd,0);assert.equal(p.acceptedTerms.schemaVersion,3);assert.equal(p.acceptedTerms.offerDigest,o.digest);assert.equal(p.expected.snapshotHash,o.financialSnapshot.digest);assert.equal(p.requiresFullCashLifecycle,true);assert.equal(p.performsWrites,false);const order={orderId:'order1',driverId:'driver1',assignmentWaveNumber:1,merchantId:'merchant1',storeId:'branch1',financialSnapshot:o.financialSnapshot,financialAcceptance:p.acceptedTerms};const saved={financialOffer:o,responseStatus:'financial_accepted',isWinner:true,waveNumber:1,acceptedTerms:p.acceptedTerms};assert.deepEqual(assignment(order,saved,'driver-sub'),o);for(const edit of [r=>r.driverId='other',r=>r.storeId='other',r=>r.businessId='other',r=>r.financialAcceptance.driverWalletHold.minorAmount++,r=>r.financialAcceptance.schemaVersion=2]){const r=structuredClone(order);edit(r);assert.throws(()=>assignment(r,saved,'driver-sub'));}});
test('changed funding, snapshot, model, policy, expiry or amounts cannot change accepted economics',()=>{const o=build(source());for(const edit of [r=>r.financialSnapshot.settlementModel='other',r=>r.settlement.allocation.driverWalletHold.minorAmount++,r=>r.baseOffer.allocation.driverWalletHold.minorAmount++,r=>r.digest='a'.repeat(64)]){const r=structuredClone(o);edit(r);assert.throws(()=>verify(r));}for(const edit of [r=>r.deliveryFunding.allocation.platformShare=m(0),r=>r.order.revision++,r=>r.policy.enabledRuleVersions=[],r=>r.at='2026-10-15T12:01:00.000Z']){const r=decision(o);edit(r);assert.throws(()=>accept(r));}});
test('prepaid issuing fails until a trusted payment reader exists even with plausible payment evidence',()=>{const v=source();v.base.order.allocation.paymentMethod='PREPAID';v.base.order.paymentEvidence={reference:'payment1',verifiedAt:at,amount:m(11950)};assert.throws(()=>build(v),/VERIFIED_PAYMENT_READER_REQUIRED/);});


test('recovery boosts the driver, preserves confirmed collection and balances an explicit expense', () => {
 const {prepareFullCashJournal} = require('../dist/fullCashSettlement');
 const standard = build(source());
 const input = source();
 input.base.assignment.version = 5;
 input.base.policy.rules[0].finalRounding = { incrementIqd: 250, mode: 'HALF_AWAY_FROM_ZERO' };
 input.base.dispatchRecovery = { boostBasisPoints: 2500, maximumPickupEtaSeconds: 1200, budgetMinor: 3000000 };
 const recovery = build(input);
 const visible = view(recovery, 'driver1', 'driver-sub', at);
 assert.equal(visible.recoveryBonus.minorAmount, 750000);
 assert.equal(visible.driverEarning.minorAmount, 3500000);
 assert.deepEqual(visible.customerCashToCollect, standard.settlement.allocation.customerTotal);
 assert.deepEqual(recovery.settlement.allocation.merchantPayable, standard.settlement.allocation.merchantPayable);
 assert.equal(standard.settlement.allocation.driverWalletHold.minorAmount - visible.driverWalletHold.minorAmount, 750000);
 const acceptance = accept(decision(recovery, input));
 assert.equal(acceptance.acceptedTerms.calculation.recoveryBonus.minorAmount, 750000);
 const journal = prepareFullCashJournal(recovery.settlement);
 assert.deepEqual(journal.debit, journal.credit);
 assert.deepEqual(journal.lines.find(line => line.account === 'DISPATCH_RECOVERY_BONUS_EXPENSE'), {
  account: 'DISPATCH_RECOVERY_BONUS_EXPENSE', side: 'DEBIT', amount: m(750),
 });
 assert.deepEqual(verify(recovery), recovery);
 const tampered = structuredClone(recovery);
 tampered.settlement.source.recoveryBonus = m(700);
 assert.throws(() => verify(tampered));
 input.base.dispatchRecovery.budgetMinor = 600000;
 assert.equal(build(input).baseOffer.calculation.recoveryBonus.minorAmount, 500000);
 input.base.dispatchRecovery.maximumPickupEtaSeconds = 1;
 assert.throws(() => build(input));
 input.base.dispatchRecovery.maximumPickupEtaSeconds = 1200;
 input.base.assignment.version = 4;
 assert.throws(() => build(input));
});
