'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
const {service}=require('../commercial-management');
const {fixture,save,decision,owner,editor,approver,call,P,S}=require('./helpers/commercial-fixture.cjs');
function manager(f,changes={}){f.put(P,{pk:'BRANCH#branch',sk:'MEMBER#manager',subjectId:'manager',businessId:'branch',ownerId:'owner',role:'MANAGER',status:'ACTIVE',version:1,...changes});return {kind:'OWNER',sub:'manager'};}
function share(f){f.put('WizzCentral_Platform_Discounts',{discountId:'offer',version:1,type:'fixedAmount',value:500,usageLimit:100,usage_limit:100,validFrom:'2026-10-01',validTo:'2026-11-01'});return {businessId:'branch',action:'SAVE_FUNDING',id:'share',requestId:randomUUID(),draftVersion:0,baseVersion:0,businessIds:['branch'],reason:'مشاركة الاختبار',values:{campaignId:'offer',campaignVersion:1,source:'PLATFORM',effectiveFrom:'2026-10-01T00:00:00.000Z',effectiveTo:'2026-11-01T00:00:00.000Z',merchantNumerator:20,denominator:100,merchantShareFinalRounding:{incrementIqd:1,mode:'TOWARD_ZERO'}}};}
const accept=d=>({businessId:'branch',action:'ACCEPT_FUNDING',id:'share',requestId:randomUUID(),draftVersion:d.draftVersion,baseVersion:0,hash:d.hash});
test('active assigned manager accepts sharing; actual signer is kept in consent, funding and audit',async()=>{const f=fixture(),m=manager(f),d=await call(f,editor(),share(f));await call(f,m,accept(d));const consent=f.get(S,{pk:'DISCOUNT_FUNDING#share',sk:'CONSENT#1'});assert.equal(consent.subjectId,'manager');assert.equal(consent.ownerId,'owner');assert.equal(consent.acceptedRole,'MANAGER');await call(f,approver(),{...accept(d),action:'APPROVE_FUNDING',reason:'اعتماد الاختبار'});assert.equal(f.get(S,{pk:'DISCOUNT_FUNDING#share',sk:'CURRENT'}).acceptedBy,'manager');assert.ok(f.commands.some(c=>c.input.TransactItems?.some(x=>x.ConditionCheck?.Key?.sk==='MEMBER#manager')));const view=await service(f.ctx,m,'GET',{businessId:'branch'});assert.ok(view.items.every(x=>x.draft.kind==='FUNDING'));});
test('one consent is sufficient; another authorized party cannot replace its actual signer',async()=>{const f=fixture(),m=manager(f),d=await call(f,editor(),share(f));await call(f,owner,accept(d));assert.equal((await call(f,m,accept(d))).alreadyAccepted,true);assert.equal(f.get(S,{pk:'DISCOUNT_FUNDING#share',sk:'CONSENT#1'}).subjectId,'owner');});
test('revoked, nonmanager or foreign branch membership cannot read or accept',async()=>{for(const patch of [{status:'REVOKED'},{role:'RECEPTION'},{ownerId:'other'},{businessId:'other'}]){const f=fixture(),m=manager(f,patch),d=await call(f,editor(),share(f));await assert.rejects(call(f,m,accept(d)),/BUSINESS_UNAVAILABLE/);assert.equal(f.get(S,{pk:'DISCOUNT_FUNDING#share',sk:'CONSENT#1'}),undefined);}});
test('manager cannot accept commission agreement or change the stored funding proposal',async()=>{const f=fixture(),m=manager(f),d=await call(f,editor(),save());await assert.rejects(call(f,m,decision(d,'ACCEPT_AGREEMENT')),/PERMISSION/);await assert.rejects(call(f,m,share(f)),/PERMISSION/);});
test('explicit manager grant must retain branch scope and enabled branch read',async()=>{const f=fixture(),m=manager(f,{permissionSchema:2,role:'BRANCH_MANAGER',grant:{roleId:'BRANCH_MANAGER',branchIds:['branch'],permissions:['branch.read']}});f.put(S,{pk:'OPERATIONAL_SETTINGS#MERCHANT_STAFF_PERMISSIONS',sk:'CURRENT',version:1,enabledPermissions:['branch.read']});const d=await call(f,editor(),share(f));await call(f,m,accept(d));const g=fixture(),other=manager(g,{permissionSchema:2,grant:{roleId:'MANAGER',branchIds:['other'],permissions:['branch.read']}}),x=await call(g,editor(),share(g));await assert.rejects(call(g,other,accept(x)),/BUSINESS_UNAVAILABLE/);});

test('platform notice identifies the actual manager without inventing owner approval',async()=>{const f=fixture(),m=manager(f),d=await call(f,editor(),share(f));f.put(P,{pk:'PERSON#manager',sk:'PROFILE',name:'مدير الاختبار'});await call(f,m,accept(d));const result=await service(f.ctx,editor(),'GET',{view:'platform-events'});assert.equal(result.items.length,1);assert.deepEqual(result.items[0].acceptedBy,{role:'MANAGER',name:'مدير الاختبار'});});

test('opt-in review stays pinned after the switch is disabled and needs separate owner and Platform approvals', async (t) => {
    t.mock.method(require('../write-workflow'), 'direct', () => true);
    const before = process.env.OFFERS_INDEPENDENT_FUNDING_REVIEW_ENABLED;
    t.after(() => {
        if (before === undefined) delete process.env.OFFERS_INDEPENDENT_FUNDING_REVIEW_ENABLED;
        else process.env.OFFERS_INDEPENDENT_FUNDING_REVIEW_ENABLED = before;
    });
    const f = fixture(), m = manager(f);
    const proposal = share(f);
    process.env.OFFERS_INDEPENDENT_FUNDING_REVIEW_ENABLED = 'true';
    const d = await call(f, editor(), proposal);
    delete process.env.OFFERS_INDEPENDENT_FUNDING_REVIEW_ENABLED;
    const pk = 'DISCOUNT_FUNDING#share';
    const draft = f.get(S, {pk, sk:'DRAFT'});
    assert.equal(draft.authorizationPolicy, 'OWNER_AND_PLATFORM_REVIEW_V1');
    assert.equal(draft.directPublicationAuthorized, undefined);
    assert.deepEqual(draft.fundingBounds, {totalUseLimit:100,orderDiscountIqd:500,merchantPerOrderIqd:100,
        platformPerOrderIqd:400,merchantMaximumIqd:10000,platformMaximumIqd:40000});
    assert.equal(f.get(S, {pk, sk:'CURRENT'}), undefined);
    const view = await service(f.ctx, m, 'GET', {businessId:'branch'});
    assert.equal(view.items[0].canAcceptFunding, false);
    assert.equal(view.items[0].requiresPlatformReview, true);
    const staffView = async principal => (await service(f.ctx, principal, 'GET', {businessId:'branch'})).items[0];
    assert.equal((await staffView(approver())).canApproveFunding, false);
    await assert.rejects(call(f,m,accept(d)), {message:'FUNDING_OWNER_SIGNATURE_REQUIRED'});
    const approval = {...accept(d), action:'APPROVE_FUNDING', reason:'اعتماد الاختبار'};
    await assert.rejects(call(f,approver(),approval), {message:'OWNER_ACCEPTANCE_REQUIRED'});
    assert.equal((await call(f,owner,accept(d))).publishedVersion, undefined);
    assert.equal(f.get(S, {pk, sk:'CURRENT'}), undefined);
    assert.equal(f.get(S, {pk, sk:'CONSENT#1'}).subjectId, 'owner');
    assert.equal((await staffView(editor())).canApproveFunding, false);
    assert.equal((await staffView(approver())).canApproveFunding, true);
    await assert.rejects(call(f,editor(),approval), {message:'PERMISSION_REQUIRED'});
    const row = f.get('WizzCentral_Platform_Discounts',{discountId:'offer'});
    f.put('WizzCentral_Platform_Discounts',{...row,usageLimit:101});
    await assert.rejects(call(f,approver(),approval), {message:'FUNDING_TERMS_CHANGED'});
    f.put('WizzCentral_Platform_Discounts',row);
    await call(f,approver(),approval);
    assert.equal(f.get(S, {pk, sk:'CURRENT'}).acceptedBy, 'owner');
    assert.equal(f.get(S, {pk, sk:'CURRENT'}).approvedBy, 'reviewer');
    assert.equal((await staffView(approver())).canApproveFunding, false);
});
