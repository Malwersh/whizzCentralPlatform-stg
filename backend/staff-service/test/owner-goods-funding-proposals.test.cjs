'use strict';

const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {test}=require('node:test');
const {service}=require('../commercial-management');
const {fixture,owner,staff,editor,call,P,S}=require('./helpers/commercial-fixture.cjs');

const selector={pk:'BRANCH#branch',sk:'GOODS_FUNDING_PROPOSAL#offer'};
const manager=staff('platform-admin','platform_manager');
manager.actor.roles.push('commercial_editor','commercial_approver');
const read=(f,principal,body={})=>service(f.ctx,principal,'GET',{businessId:'branch',...body});
function scenario(t,independent=false){
 const policy='OFFERS_INDEPENDENT_FUNDING_REVIEW_ENABLED',previousPolicy=process.env[policy];
 process.env[policy]=String(independent);
 t.after(()=>{if(previousPolicy===undefined)delete process.env[policy];else process.env[policy]=previousPolicy;});
 const flag='OFFERS_OWNER_FUNDING_REQUESTS_ENABLED',before=process.env[flag];
 process.env[flag]='true';
 t.after(()=>{if(before===undefined)delete process.env[flag];else process.env[flag]=before;});
 const f=fixture();
 f.ctx.employee=async()=>manager.actor;
 f.put('WhizzMerchants_Discounts',{discountId:'offer',businessId:'branch',title:'عرض الفرع',version:1,
  type:'fixedAmount',value:500,usage_limit:100,validFrom:'2026-10-01',validTo:'2026-11-01'});
 const request=(action,overrides={})=>({businessId:'branch',action,campaignId:'offer',requestId:randomUUID(),
  expectedVersion:0,reason:'عرض افتتاح الفرع',...overrides});
 const submit=request('SUBMIT_GOODS_FUNDING_PROPOSAL',{campaignVersion:1,maximumMerchantIqd:12000});
 const draft={businessId:'branch',action:'SAVE_FUNDING',id:'share',draftVersion:0,baseVersion:0,
  businessIds:['branch'],reason:'حصة الفرع عشرون بالمئة',values:{campaignId:'offer',campaignVersion:1,
   source:'MERCHANT',effectiveFrom:'2026-10-01T00:00:00.000Z',effectiveTo:'2026-11-01T00:00:00.000Z',
   merchantNumerator:20,denominator:100,merchantShareFinalRounding:{incrementIqd:1,mode:'TOWARD_ZERO'}}};
 const save=(values=draft.values)=>call(f,manager,{...draft,values,requestId:randomUUID()});
 const decide=(action,d,extra={})=>({businessId:'branch',action,id:d.id,draftVersion:d.draftVersion,
  baseVersion:0,hash:d.hash,requestId:randomUUID(),...extra});
 return {f,request,submit,save,draft,decide};
}

test('owner submits bounded proposal; same platform manager issues terms and approves after exact owner consent',async t=>{
 const {f,submit,save,draft,decide}=scenario(t);
 const query={view:'goods-funding-proposal',campaignId:'offer'};
 const eligibility=await read(f,owner,query);
 assert.equal(eligibility.eligible.maximumOfferIqd,50000);
 assert.equal((await read(f,owner,{...query,businessId:'sibling'})).eligible,null);
 await assert.rejects(call(f,owner,{...submit,businessId:'sibling'}),/FUNDING_TERMS_CHANGED/);
 assert.equal((await call(f,owner,submit)).proposal.status,'SUBMITTED');
 assert.equal((await call(f,owner,submit)).replayed,true);
 await assert.rejects(call(f,owner,{...submit,reason:'سبب آخر للإرسال'}),/REQUEST_ID_CONFLICT/);
 const staffView=await read(f,manager);
 assert.equal(staffView.fundingProposals[0].maximumMerchantIqd,12000);
 assert.equal(staffView.canDeclineFundingProposal,true);
 await assert.rejects(save({...draft.values,merchantNumerator:25}),/FUNDING_PROPOSAL_CAP_EXCEEDED/);
 const d=await save();
 assert.equal(f.get(P,selector).status,'COUNTER_OFFERED');
 const approval=decide('APPROVE_FUNDING',d,{reason:'تم التحقق من سقف المشاركة'});
 await assert.rejects(call(f,manager,approval),/OWNER_ACCEPTANCE_REQUIRED/);
 const scoped={view:'offer-funding',campaignId:'offer'};
 assert.equal((await read(f,owner,scoped)).items.length,1);
 assert.equal((await read(f,owner,{...scoped,campaignId:'another'})).items.length,0);
 await call(f,owner,decide('ACCEPT_FUNDING',d));
 await call(f,manager,approval);
 assert.equal(f.get(P,selector).status,'APPROVED');
 const current=f.get(S,{pk:'DISCOUNT_FUNDING#share',sk:'CURRENT'});
 assert.equal(current.approvedBy,manager.actor.employeeId);
 assert.equal(current.acceptedBy,owner.sub);
});

test('withdrawal makes unsent consent unusable and a decline requires platform manager scope',async t=>{
 const {f,request,submit,save,decide}=scenario(t);
 await call(f,owner,submit);
 const decline=request('DECLINE_GOODS_FUNDING_PROPOSAL',{expectedVersion:1,reason:'لا تتوفر ميزانية'});
 await assert.rejects(call(f,editor(),decline),/PERMISSION_REQUIRED/);
 const declined=await call(f,manager,decline);
 assert.equal(declined.proposal.status,'DECLINED');
 await call(f,owner,{...submit,requestId:randomUUID(),expectedVersion:2});
 const d=await save();
 const withdraw=request('WITHDRAW_GOODS_FUNDING_PROPOSAL',{expectedVersion:4});
 assert.equal((await call(f,owner,withdraw)).proposal.status,'WITHDRAWN');
 await assert.rejects(call(f,owner,decide('ACCEPT_FUNDING',d)),/FUNDING_TERMS_CHANGED/);
 assert.equal((await read(f,owner,{view:'offer-funding',campaignId:'offer'})).items.length,0);
 f.ctx.now=()=> '2026-11-20T12:00:00.000Z';
 assert.equal((await read(f,owner,{view:'goods-funding-proposal',campaignId:'offer'})).eligible,null);
});

test('an ended campaign cannot request or receive new funding',async t=>{
 const {f,submit,save}=scenario(t);
 const table='WhizzMerchants_Discounts',key={discountId:'offer'};
 f.put(table,{...f.get(table,key),status:'ended'});
 assert.equal((await read(f,owner,{view:'goods-funding-proposal',campaignId:'offer'})).eligible,null);
 await assert.rejects(call(f,owner,submit),/FUNDING_TERMS_CHANGED/);
 await assert.rejects(save(),/CAMPAIGN_VERSION_REQUIRED/);
});

test('independent review survives a flag change and still requires a different approver',async t=>{
 const {f,submit,save,decide}=scenario(t,true);
 await call(f,owner,submit);
 const draft=await save();
 assert.equal(f.get(S,{pk:'DISCOUNT_FUNDING#share',sk:'DRAFT'}).requestedBy,manager.actor.employeeId);
 const consent=decide('ACCEPT_FUNDING',draft);
 await call(f,owner,consent);
 assert.equal((await call(f,owner,consent)).replayed,true);
 assert.equal((await read(f,owner,{view:'goods-funding-proposal',campaignId:'offer'})).proposal.ownerAccepted,true);
 assert.equal((await read(f,manager)).items[0].canApproveFunding,false);
 const approve=decide('APPROVE_FUNDING',draft,{reason:'تم التحقق من موافقة المالك'});
 await assert.rejects(call(f,manager,approve),/SELF_APPROVAL_FORBIDDEN/);
 process.env.OFFERS_INDEPENDENT_FUNDING_REVIEW_ENABLED='false';
 await assert.rejects(call(f,manager,approve),/SELF_APPROVAL_FORBIDDEN/);
 assert.equal(f.get(S,{pk:'DISCOUNT_FUNDING#share',sk:'CURRENT'}),undefined);
});
test('offer revision fences approval after consent',async t=>{
 const {f,submit,save,decide}=scenario(t);
 await call(f,owner,submit);
 const draft=await save();
 await call(f,owner,decide('ACCEPT_FUNDING',draft));
 const offer=f.get('WhizzMerchants_Discounts',{discountId:'offer'});
 f.put('WhizzMerchants_Discounts',{...offer,version:2});
 await assert.rejects(call(f,manager,decide('APPROVE_FUNDING',draft,
   {reason:'تمت مراجعة موافقة المالك'})),/CAMPAIGN_VERSION_REQUIRED/);
});

test('only an explicitly accepted allocation becomes a real branch campaign budget',async t=>{
 const {f,submit,draft,decide}=scenario(t);
 const flag='OFFERS_GOODS_CAMPAIGN_BUDGET_ENABLED',before=process.env[flag];
 t.after(()=>{if(before===undefined)delete process.env[flag];else process.env[flag]=before;});
 const budget=require('../goods-campaign-budget');
 const discounts='WhizzMerchants_Discounts',discountKey={discountId:'offer'};
 f.put(discounts,{...f.get(discounts,discountKey),selfBudgetIqd:10000});
 const self=budget.selfScope('branch','offer');
 const selfRow=budget.initialize({...self,id:self.policyId,version:self.policyVersion},
  {merchantIqd:10000,platformIqd:0},'2026-10-01T00:00:00.000Z');
 f.put(P,{...selfRow,merchant:{...selfRow.merchant,consumedIqd:3000}});
 await call(f,owner,submit);
 const save=(budgetAllocation)=>call(f,manager,{...draft,budgetAllocation,requestId:randomUUID()});
 const allocations={merchantIqd:8000,platformIqd:24000};
 process.env[flag]='false';
 await assert.rejects(save(allocations),/GOODS_CAMPAIGN_BUDGET_UNAVAILABLE/);
 process.env[flag]='true';
 await assert.rejects(save({...allocations,merchantIqd:12001}),/INVALID_GOODS_CAMPAIGN_BUDGET/);
 const signed=await save(allocations);
 const selector=budget.keyFor('share');
 const view={view:'offer-funding',campaignId:'offer'};
 const offered=(await read(f,owner,view)).items[0];
 assert.deepEqual(offered.draft.budgetAllocation,allocations);
 assert.equal(offered.campaignBudget,null);
 assert.equal(f.get(S,selector),undefined);
 await call(f,owner,decide('ACCEPT_FUNDING',signed));
 await call(f,manager,decide('APPROVE_FUNDING',signed,{reason:'تم اعتماد المخصص للحملة'}));
 const recorded=(await read(f,owner,view)).items[0];
 assert.equal(recorded.campaignBudget.merchant.availableIqd,8000);
 assert.equal(recorded.campaignBudget.platform.availableIqd,24000);
 assert.deepEqual(recorded.merchantLifetimeBudget,{
  allocatedIqd:10000,reservedIqd:0,consumedIqd:3000,reversedIqd:0,netIqd:3000,
  availableIqd:7000,overspentIqd:0,availableUnderAgreementIqd:7000,
 });
 const published=f.get(S,selector);
 f.put(S,{...published,merchant:{...published.merchant,consumedIqd:1800,reversedIqd:450},
  platform:{...published.platform,consumedIqd:1200,reversedIqd:300}});
 process.env[flag]='false';
 const afterReturn=(await read(f,owner,view)).items[0];
 assert.equal(afterReturn.merchantLifetimeBudget.netIqd,4350);
 assert.equal(afterReturn.merchantLifetimeBudget.availableIqd,5200);
 assert.equal(afterReturn.campaignBudget.platform.netIqd,900);
 assert.equal((await read(f,owner,{...view,businessId:'sibling'})).items.length,0);
});
