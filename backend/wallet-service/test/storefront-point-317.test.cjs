const {test}=require('node:test'),assert=require('node:assert/strict');
const {fixture,m,point}=require('./helpers/delivery-quote-fixture.cjs');
const {createStagingDeliveryRouting}=require('../dist/regionCoverage');
const {createStagingPointStorefrontPreview317:create,pointSelection317,reservePublicPointPreview317:reserve}=require('../dist/storefrontPointPreview317');
const {createStagingDeliveryPricingContext}=require('../dist/deliveryPricingContext');
const {readStoreDeliveryAgreement}=require('../dist/storeDeliveryAgreement');
const catalog=require('../../staff-service/catalog');
function setup(){
 const f=fixture(),send=f.db.send;f.db.send=async c=>c.input.TableName==='staging-MerchantPlatform'&&c.constructor.name==='QueryCommand'?{Items:f.indexes??[]}:send(c);
 f.branch.orderReceptionSettings={defaultPreparationMinutes:20};f.branch.minimum_order=10000;
 const router=db=>createStagingDeliveryRouting({db,getAccessToken:async()=>'test',profile:'driving',ttlSeconds:120,timeoutMs:1000,now:()=>f.time,fetchImpl:async()=>{f.providerCalls++;f.afterProvider();return new Response(JSON.stringify({code:'Ok',routes:[{distance:2100,duration:300}]}));}});
 f.preview=(patch={},catalogPreview=false)=>create({db:f.db,createRouter:router,now:()=>f.time,catalogPreview}).preview({branchId:'b1',regionId:'zone',point:{...point},...patch});
 f.context=createStagingDeliveryPricingContext({db:f.db,authenticateCustomer:f.auth,router:router(f.db),now:()=>f.time});return f;
}
test('guest point uses actual road and minimum without address/profile/financial writes or quote IDs',async()=>{const f=setup(),r=await f.preview();assert.equal(r.customerDeliveryFee.minorAmount,3100000);assert.equal(r.roadDistanceMeters,2100);assert.equal(r.minimumOrderAmountIqd,10000);assert.equal(r.preparationMinutes,20);assert.deepEqual(r.destination,point);assert.equal(r.informationalOnly,true);assert.equal(r.requiresFinalConfirmation,true);assert.equal(f.transactions.length,0);assert.equal(f.saved.size,0);assert(!f.calls.some(c=>['WizzUser_addresses_staging','WizzUser_users_staging'].includes(c.TableName)));assert(!('quoteId'in r));assert(!('addressId'in r));assert(!JSON.stringify(r).includes('owner1'));});
test('public preview does not weaken existing owned-address pricing',async()=>{const f=setup();f.address.userId='foreign';await assert.rejects(f.context.calculate({branchId:'b1',addressId:'a1'}),/ADDRESS_UNAVAILABLE/);assert.equal((await f.preview()).informationalOnly,true);});
test('storefront previews retain the paused restaurant tariff and checkout still rejects it', async () => {
 const f=setup();
 agreement(f);
 Object.assign(f.branch,{onboardingSchemaVersion:2,onboardingComplete:true,acceptingOrders:false});
 assert.equal((await f.preview({},true)).roadDistanceMeters,2100);
 const preview=await f.preview();
 assert.equal(preview.customerDeliveryFee.minorAmount,1500000);
 assert.deepEqual(preview.arrivalMinutes,{minimum:25,maximum:30});
 assert.equal(preview.informationalOnly,true);
 await assert.rejects(f.context.calculate({branchId:'b1',addressId:'a1'}),/BRANCH_UNAVAILABLE/);
 for (const patch of [{onboardingComplete:false},{platformSuspended:true},{ordersBlocked:true},{isActive:false},{isDeleted:true}]) {
  const blocked=setup();
  Object.assign(blocked.branch,{onboardingSchemaVersion:2,onboardingComplete:true,acceptingOrders:false},patch);
  await assert.rejects(blocked.preview({},true),/BRANCH_UNAVAILABLE/);
  await assert.rejects(blocked.preview(),/BRANCH_UNAVAILABLE/);
 }
 assert.equal(f.transactions.length,0);
});
test('catalog checks actual road distance and duration even inside the same region',async()=>{
 const f=setup(), coverage=f.policy.values.deliveryRules[0].coverage;
 assert.equal((await f.preview({},true)).roadDistanceMeters,2100);
 coverage.maxRoadMeters=2000;
 await assert.rejects(f.preview({},true),/OUTSIDE_DELIVERY_RANGE/);
 coverage.maxRoadMeters=2100;
 coverage.maxDurationSeconds=299;
 await assert.rejects(f.preview({},true),/OUTSIDE_DELIVERY_RANGE/);
 coverage.maxDurationSeconds=300;
 assert.equal((await f.preview({},true)).regionId,'zone');
});
test('neighbor discovery needs an explicit cross-region rule and a valid relationship',async()=>{
 const f=setup();
 f.regions.set('neighbor',{regionId:'neighbor',level:3,parent_id:'district',is_active:1,
  geometry:{type:'Polygon',coordinates:[[[44.5,31.9],[44.6,31.9],[44.6,32],[44.5,32],[44.5,31.9]]]}});
 const target={regionId:'neighbor',point:{...point,longitude:44.52}};
 const settings=f.policy.values.deliveryRules[0].coverage;
 settings.supportedZoneIds.push('neighbor');
 await assert.rejects(f.preview(target,true),/OUTSIDE_COVERAGE/);
 assert.equal((await f.preview(target)).regionId,'neighbor');
 settings.crossRegionMode='SAME_DISTRICT';
 f.neighbor={source_region_id:'zone',target_region_id:'neighbor',source_level:3,target_level:3,relationship_type:'adjacent'};
 assert.equal((await f.preview(target,true)).regionId,'neighbor');
 assert.equal(f.transactions.length,0);
});
test('arbitrary fields, invalid coordinates and region spoof fail',async()=>{for(const patch of [{price:1},{addressId:'a1'},{point:{latitude:'31.9',longitude:44.4}},{point:{latitude:NaN,longitude:44.4}},{point:{...point,region:'zone'}}])assert.throws(()=>pointSelection317({branchId:'b1',regionId:'zone',point:{...point},...patch}),/INVALID_STOREFRONT_REQUEST/);await assert.rejects(setup().preview({regionId:'other'}),/OUTSIDE_COVERAGE/);});
test('uncovered point, suspended branch, revoked organization and policy race fail closed',async()=>{await assert.rejects(setup().preview({point:{latitude:30,longitude:43}}));for(const edit of [f=>f.branch.isActive=false,f=>f.organization.subjectId='foreign',f=>f.policy.values.deliveryRules=[]]){const f=setup();edit(f);await assert.rejects(f.preview());}const f=setup();f.afterProvider=()=>{f.policy.version++;};await assert.rejects(f.preview(),/PRICING_CONTEXT_CHANGED/);});
function agreement(f){
 f.time=Date.parse('2026-10-20T12:00:00Z');
 const policy={schemaVersion:2,id:'a',version:1,branchId:'b1',merchantId:'org1',origin:'PLATFORM',effectiveFrom:'2026-10-18T00:00:00.000Z',effectiveTo:'2026-11-18T00:00:00.000Z',customerRule:{kind:'FIXED_TARIFF',amount:m('1500')},funding:{kind:'PLATFORM'},eligibility:{regionIds:['zone'],minimumGoods:m('7000')},commission:{kind:'PERCENT',basis:'GOODS_GROSS',fixed:null,rate:{numerator:5,denominator:100},rounding:'TOWARD_ZERO',finalRounding:{incrementIqd:1,mode:'TOWARD_ZERO'}}};
 const termsHash=readStoreDeliveryAgreement(policy).termsHash;
 const current={schemaVersion:1,id:'a',version:1,status:'ACTIVE',policy,termsHash,approvedBy:'editor',approvedAt:'2026-10-18T01:00:00.000Z',acceptedBy:'owner1',acceptedAt:'2026-10-18T02:00:00.000Z',activatedAt:'2026-10-18T02:00:00.000Z',activationMode:'STAFF_SEND_MERCHANT_ACCEPT'};
 const role=Object.keys(catalog.ROLES).find(r=>catalog.allowed({status:'ACTIVE',roles:[r]},'commercial.funding.request'));
 f.indexes=[{pk:'BRANCH#b1',sk:'COMMERCIAL#DELIVERY#a',kind:'DELIVERY',ownerId:'owner1',businessId:'b1',recordPk:'DELIVERY_FUNDING#a'}];
 f.extraLookup=(table,key)=>table==='staging-PlatformStaff'&&key.pk==='DELIVERY_FUNDING#a'?{...current,pk:key.pk,sk:key.sk}:table==='staging-PlatformStaff'&&key.pk==='EMPLOYEE#editor'?{employeeId:'editor',version:1,status:'ACTIVE',roles:[role],scope:{allRegions:true}}:undefined;return current;
}
test('genuine accepted tariff and agreement minimum precede calculated fee without reservation',async()=>{const f=setup();agreement(f);const r=await f.preview();assert.equal(r.customerDeliveryFee.minorAmount,1500000);assert.equal(r.minimumOrderAmountIqd,7000);assert.equal(r.pricingMode,'FIXED_TARIFF');assert.equal(f.transactions.length,0);assert(!f.calls.some(c=>String(c.Key?.pk).startsWith('DELIVERY_USAGE#')));});
test('altered terms and duplicate agreement indexes reject',async()=>{const f=setup(),a=agreement(f);a.termsHash='0'.repeat(64);await assert.rejects(f.preview());const g=setup();agreement(g);g.indexes.push({...g.indexes[0]});await assert.rejects(g.preview(),/SCOPE_MISMATCH/);});
test('public rate is IP-hashed, capped and writes only quota row',async()=>{let old;const calls=[];const db={async send(c){calls.push(c.input);if(c.constructor.name==='GetCommand')return{Item:old};const op=c.input.TransactItems[0].Put;assert.equal(op.TableName,'staging-StorefrontPointPreviewRate');old=op.Item;return{};}};for(let i=0;i<2;i++)await reserve({db,sourceIp:'192.0.2.1',maxPerMinute:2,now:()=>100000});await assert.rejects(reserve({db,sourceIp:'192.0.2.1',maxPerMinute:2,now:()=>100000}),e=>e.code==='QUOTE_RATE_LIMITED');assert(!JSON.stringify(calls).includes('192.0.2.1'));assert.equal(old.count,2);assert(!('subjectId'in old));});
test('rate fails with missing gateway IP or unavailable database',async()=>{await assert.rejects(reserve({db:{send:async()=>assert.fail()},sourceIp:'',maxPerMinute:2}));await assert.rejects(reserve({db:{send:async()=>{throw Error('offline');}},sourceIp:'192.0.2.1',maxPerMinute:2}));});

test('production guest preview quota writes only to the production rate table', async () => {
 const previous={ENVIRONMENT:process.env.ENVIRONMENT,STAGE:process.env.STAGE,
  PLATFORM_ENVIRONMENT:process.env.PLATFORM_ENVIRONMENT,AWS_REGION:process.env.AWS_REGION};
 try {
  Object.assign(process.env,{ENVIRONMENT:'production',STAGE:'production',
    PLATFORM_ENVIRONMENT:'production',AWS_REGION:'us-east-1'});
  const calls=[];
  await reserve({sourceIp:'192.0.2.7',maxPerMinute:5,now:()=>1700000000000,
   db:{send:async command=>{calls.push(command.input);return {};}}});
  assert.equal(calls[0].TableName,'wizz-production-StorefrontPointPreviewRate');
  const put=calls[1].TransactItems[0].Put;
  assert.equal(put.TableName,calls[0].TableName);
  assert.match(put.Item.pk,/^PUBLIC_POINT_PREVIEW#[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(calls).includes('192.0.2.7'),false);
 } finally {
  for(const [key,value] of Object.entries(previous)){
   if(value===undefined)delete process.env[key];else process.env[key]=value;
  }
 }
});
