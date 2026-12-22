const {test}=require('node:test'),assert=require('node:assert/strict');
const {route,publicFeed,validate,eligible,KEY}=require('../home-slideshow');
const slide=()=>({id:'one',title:'Welcome',imageKey:'home-slideshow/admin/image.jpg',action:{type:'merchant',id:'merchant1'},audience:'all',regionIds:[],startAt:'2020-01-01T00:00:00.000Z',endAt:'2100-01-01T00:00:00.000Z',status:'published',displayOrder:0});
function fixture(){const f={current:{...KEY,version:1,slides:[]},writes:[],uploads:[],actor:{employeeId:'admin',roles:['bootstrap_admin'],status:'ACTIVE',version:1,scope:{allRegions:true,regionIds:[]}},regions:{district:{regionId:'district',parent_id:'governorate'},governorate:{regionId:'governorate'}},targets:{merchant1:{businessId:'merchant1',regionId:'district',isActive:true}}};f.ctx={table:'staff',guard:()=>({ConditionCheck:{}}),audit:()=>({Put:{TableName:'staff',Item:{pk:'AUDIT'}}}),assets:{url:async key=>'https://images.example/'+key,put:async(key,body)=>f.uploads.push({key,body}),head:async()=>({ContentType:'image/jpeg',ContentLength:1024})},db:{send:async c=>{if(c.constructor.name==='TransactWriteCommand'){if(f.conflict)throw Object.assign(Error(),{name:'TransactionCanceledException'});f.writes.push(c.input);return {};}if(c.constructor.name==='ScanCommand')return {Items:[]};const k=c.input.Key;return {Item:k.pk?f.current:k.regionId?f.regions[k.regionId]:f.targets[k.businessId||k.discountId||k.categoryId]};}}};return f;}
const save=(f,s=slide(),baseVersion=1)=>route(f.ctx,f.actor,'POST','/staff/slideshow/save',{baseVersion,slide:s});
test('approvers can publish status without editing slide content',async()=>{const f=fixture();f.actor.roles=['promotions_approver'];f.current.slides=[{...slide(),status:'draft'}];await route(f.ctx,f.actor,'POST','/staff/slideshow/status',{id:'one',status:'published',baseVersion:1,title:'Should be ignored',action:{type:'merchant',id:'foreign'}});const saved=f.writes[0].TransactItems[1].Put.Item.slides[0];assert.equal(saved.status,'published');assert.equal(saved.title,'Welcome');assert.equal(saved.action.id,'merchant1');await assert.rejects(save(f,{...slide(),status:'draft'}),/permission/);});
test('editors cannot use the slide status endpoint to bypass approval',async()=>{const f=fixture();f.actor.roles=['promotions_manager'];f.current.slides=[{...slide(),status:'draft'}];await assert.rejects(route(f.ctx,f.actor,'POST','/staff/slideshow/status',{id:'one',status:'published',baseVersion:1}),/approval/);assert.equal(f.writes.length,0);});
test('save is atomic with staff guard and audit; unrelated slides preserved',async()=>{const f=fixture();f.current.slides=[{...slide(),id:'other'}];await save(f);const tx=f.writes[0].TransactItems;assert.equal(tx.length,3);assert.equal(tx[1].Put.Item.slides.length,2);assert.equal(tx[1].Put.Item.version,2);assert.equal(tx[1].Put.ExpressionAttributeValues[':v'],1);});
test('read-only role cannot mutate slides or upload images',async()=>{const f=fixture();f.actor.roles=['platform_manager'];await assert.rejects(save(f),/permission/);await assert.rejects(route(f.ctx,f.actor,'POST','/staff/slideshow/upload',{image:'AAAA'}),/permission/);assert.equal(f.writes.length,0);});
test('editing role can save drafts but cannot publish',async()=>{const f=fixture();f.actor.roles=['promotions_manager'];await assert.rejects(save(f),/approval/);await save(f,{...slide(),status:'draft'});assert.equal(f.writes.length,1);});
test('restricted employee cannot use all regions or change a slide outside scope',async()=>{const f=fixture();f.actor.scope={allRegions:false,regionIds:['district']};await assert.rejects(save(f),/scope/);await save(f,{...slide(),regionIds:['district']});f.current.slides=[{...slide(),regionIds:['governorate']}];await assert.rejects(save(f,{...slide(),regionIds:['district']}),/scope/);});
test('missing destination and unknown region reject saving',async()=>{const f=fixture();await assert.rejects(save(f,{...slide(),action:{type:'merchant',id:'missing'}}),/destination/);await assert.rejects(save(f,{...slide(),regionIds:['missing']}),/region/);assert.equal(f.writes.length,0);});
test('category must belong to selected merchant',async()=>{const f=fixture();f.targets.cat={categoryId:'cat',businessId:'foreign'};await assert.rejects(save(f,{...slide(),action:{type:'category',id:'cat',merchantId:'merchant1'}}),/belong/);});
test('concurrent versions cannot overwrite the slideshow',async()=>{const f=fixture();await assert.rejects(save(f,slide(),0),/changed/);f.conflict=true;await assert.rejects(save(f),/changed/);});
test('date order, arbitrary links and foreign image keys are rejected',async()=>{assert.throws(()=>validate({...slide(),endAt:'2010-01-01T00:00:00.000Z'}),/End time/);assert.throws(()=>validate({...slide(),action:{type:'url',id:'evil'}}),/destination/);const f=fixture();await assert.rejects(save(f,{...slide(),imageKey:'home-slideshow/other/image.jpg'}),/own account/);});
test('audience, status, schedule and regions are all enforced',()=>{const s=slide();assert(eligible(s));for(const status of ['draft','paused'])assert(!eligible({...s,status}));assert(!eligible({...s,endAt:'2000-01-01T00:00:00Z'}));assert(!eligible({...s,startAt:'2099-01-01T00:00:00Z'}));assert(!eligible({...s,audience:'registered'}));assert(eligible({...s,audience:'registered'},{signedIn:true}));assert(!eligible({...s,audience:'guests'},{signedIn:true}));assert(!eligible({...s,regionIds:['north']},{regionIds:['south']}));});
test('public feed uses region ancestry and order and excludes paused slides',async()=>{const f=fixture();f.current.slides=[{...slide(),id:'later',displayOrder:2,regionIds:['governorate']},{...slide(),id:'first',displayOrder:1},{...slide(),id:'paused',status:'paused'},{...slide(),id:'members',audience:'registered'}];const r=await publicFeed(f.ctx,{queryStringParameters:{regionId:'district'}});assert.deepEqual(r.slides.map(s=>s.id),['first','later']);assert.equal(r.slides[0].imageKey,undefined);assert.deepEqual((await publicFeed(f.ctx,{})).slides.map(s=>s.id),['first']);});
test('invalid token never becomes a guest feed',async()=>{const f=fixture();await assert.rejects(publicFeed(f.ctx,{headers:{authorization:'Bearer invalid'}}),/UNAUTHORIZED/);});
test('invalid or oversized uploads rejected before S3',async()=>{const f=fixture();await assert.rejects(route(f.ctx,f.actor,'POST','/staff/slideshow/upload',{image:Buffer.from('<svg></svg>').toString('base64')}),/JPEG/);assert.equal(f.uploads.length,0);});
test('linked merchant discounts navigate to merchant and follow live status, dates and limits',async()=>{const f=fixture();f.targets.offer={discountId:'offer',businessId:'merchant1',type:'percentage',value:10,status:'active',valid_to:'2090-01-01T00:00:00Z',usage_limit:5,usage_count:0};const s={...slide(),action:{type:'discount',id:'offer'}};await save(f,s);f.current.slides=[s];let feed=await publicFeed(f.ctx,{});assert.equal(feed.slides[0].action.type,'campaign');assert.equal(feed.slides[0].action.id,'offer');assert.equal(feed.slides[0].action.offerSource,'merchant');assert.equal(feed.slides[0].action.merchants[0].id,'merchant1');assert.equal(feed.slides[0].endAt,'2090-01-01T00:00:00.000Z');for(const patch of [{status:'paused'},{usage_count:5},{valid_to:'2000-01-01T00:00:00Z'},{valid_from:'2099-01-01T00:00:00Z'}]){const original={...f.targets.offer};Object.assign(f.targets.offer,patch);assert.equal((await publicFeed(f.ctx,{})).slides.length,0);f.targets.offer=original;}delete f.targets.offer;assert.equal((await publicFeed(f.ctx,{})).slides.length,0);});
test('discount destination cannot escape staff merchant scope',async()=>{const f=fixture();f.actor.scope={allRegions:false,regionIds:['district']};f.targets.offer={discountId:'offer',businessId:'foreign',status:'active'};f.targets.foreign={businessId:'foreign',regionId:'elsewhere'};await assert.rejects(save(f,{...slide(),regionIds:['district'],action:{type:'discount',id:'offer'}}),/scope/);assert.equal(f.writes.length,0);});
test('platform offers expose eligible merchants, restrict regions and hide unsupported audiences',async()=>{const f=fixture();f.targets.platform={discountId:'platform',discountSource:'platform',type:'percentage',value:10,status:'active',code:'SAVE',customerSegments:['all'],targetRegionIds:['governorate'],targetRestaurants:['merchant1']};const s={...slide(),action:{type:'platform',id:'platform'}};await save(f,s);f.current.slides=[s];assert.equal((await publicFeed(f.ctx,{})).slides.length,0);const feed=await publicFeed(f.ctx,{queryStringParameters:{regionId:'district'}});assert.equal(feed.slides[0].action.type,'campaign');assert.equal(feed.slides[0].action.code,'SAVE');assert.equal(feed.slides[0].action.merchants[0].id,'merchant1');assert.equal(feed.slides[0].action.allMerchants,false);f.targets.platform.customerSegments=['inactive'];assert.equal((await publicFeed(f.ctx,{queryStringParameters:{regionId:'district'}})).slides.length,0);await save(f,s);await save(f,{...s,status:'draft'});});
test('platform offers disappear when eligible merchant is suspended and do not misclassify campaigns',async()=>{const f=fixture();f.targets.platform={discountId:'platform',status:'active',targetRestaurants:['merchant1']};f.current.slides=[{...slide(),action:{type:'platform',id:'platform'}}];f.targets.merchant1.platformSuspended=true;assert.equal((await publicFeed(f.ctx,{})).slides.length,0);f.targets.platform.discountSource='campaign';await assert.rejects(save(f,f.current.slides[0]),/Campaign/);});
test('offer detail exposes only eligible products and public offer terms',async()=>{const f=fixture();f.targets.offer={discountId:'offer',businessId:'merchant1',type:'percentage',value:10,status:'active',type:'percentage',value:20,applicability:'specificItems',applicable_item_ids:['eligible'],internalSecret:'hidden'};f.current.slides=[{...slide(),action:{type:'discount',id:'offer'}}];const send=f.ctx.db.send;f.ctx.db.send=async c=>c.constructor.name==='ScanCommand'?(c.input.TableName==='WhizzMerchants_Categories'?{Items:[{categoryId:'food',businessId:'merchant1',isActive:true}]}:{Items:[{categoryId:'food',productId:'eligible',businessId:'merchant1',isAvailable:true,name:'Burger',price:10000},{categoryId:'food',productId:'excluded',businessId:'merchant1',isAvailable:true,name:'Drink',price:3000}]}):send(c);const d=await publicFeed(f.ctx,{path:'/staff/public/home-offer',queryStringParameters:{slideId:'one',merchantId:'merchant1'}});assert.equal(d.products.length,1);assert.equal(d.products[0].id,'eligible');assert.equal(d.offer.source,'merchant');assert.equal(d.offer.internalSecret,undefined);await assert.rejects(publicFeed(f.ctx,{path:'/staff/public/home-offer',queryStringParameters:{slideId:'one',merchantId:'foreign'}}),/unavailable/);});
test('engagement events are deduplicated transactionally and cannot target hidden slides',async()=>{const f=fixture();f.current.slides=[slide()];await publicFeed(f.ctx,{path:'/staff/public/slideshow-events',body:JSON.stringify({type:'view',slideId:'one',sessionId:'session'})});const tx=f.writes[0].TransactItems;assert.equal(tx[0].Put.ConditionExpression,'attribute_not_exists(pk)');assert.equal(tx[1].Update.ExpressionAttributeNames['#metric'],'views');assert.equal(tx[1].Update.Key.pk,'STATS#one');f.current.slides[0].status='paused';await assert.rejects(publicFeed(f.ctx,{path:'/staff/public/slideshow-events',body:JSON.stringify({type:'tap',slideId:'one',sessionId:'session'})}),/Invalid/);});

test('standalone campaign feed and details use campaign image without reading slideshow placement', async()=>{
 const f=fixture();f.targets.hamla={discountId:'hamla',title:'HAMLA',discountSource:'campaign',status:'active',isActive:true,type:'percentage',value:30,validFrom:'2020-01-01',validTo:'2090-01-01',imageKey:'home-slideshow/admin/campaign.jpg',customerSegments:['all'],version:1};
 const send=f.ctx.db.send;f.ctx.db.send=async c=>{
  assert.notDeepEqual(c.input.Key,KEY,'campaign discovery must not read slideshow state');
  if(c.constructor.name==='ScanCommand')return {Items:c.input.TableName==='WizzCentral_Platform_Discounts'?[f.targets.hamla]:[]};return send(c);
 };
 const feed=await publicFeed(f.ctx,{queryStringParameters:{campaigns:'1'}});
 assert.equal(feed.campaigns.length,1);assert.equal(feed.campaigns[0].standalone,true);assert.match(feed.campaigns[0].imageUrl,/campaign.jpg$/);
 const detail=await publicFeed(f.ctx,{path:'/staff/public/home-offer',queryStringParameters:{campaignId:'hamla'}});
 assert.equal(detail.offer.id,'hamla');assert.equal(detail.offer.title,'HAMLA');assert.match(detail.offer.imageUrl,/campaign.jpg$/);
 for(const change of [{status:'paused'},{validTo:'2000-01-01'},{targetRegionIds:['foreign']},{customerSegments:['registered']}]){
  const old={...f.targets.hamla};Object.assign(f.targets.hamla,change);assert.equal((await publicFeed(f.ctx,{queryStringParameters:{campaigns:'1'}})).campaigns.length,0);f.targets.hamla=old;
 }
 delete f.targets.hamla.imageKey;assert.equal((await publicFeed(f.ctx,{queryStringParameters:{campaigns:'1'}})).campaigns[0].imageUrl,'');
});

test('animated GIF upload retains all frames and saves with matching content type',async()=>{
 const f=fixture(),body=Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAQABAAACAkQBACH5BAAKAAAALAAAAAABAAEAAAICTAEAOw==','base64');
 const uploaded=await route(f.ctx,f.actor,'POST','/staff/slideshow/upload',{image:body.toString('base64'),contentType:'image/gif'});
 assert.match(uploaded.imageKey,/\.gif$/);assert.deepEqual(f.uploads[0].body,body);
 f.ctx.assets.head=async()=>({ContentType:'image/gif',ContentLength:body.length});
 await save(f,{...slide(),imageKey:uploaded.imageKey});
 f.ctx.assets.head=async()=>({ContentType:'image/jpeg',ContentLength:body.length});
 await assert.rejects(save(f,{...slide(),imageKey:uploaded.imageKey}),/unavailable/);
});
test('invalid GIF signatures, dimensions and oversized animations are rejected',async()=>{
 const f=fixture();for(const body of [Buffer.alloc(50),Buffer.alloc(3*1024*1024+1)])await assert.rejects(route(f.ctx,f.actor,'POST','/staff/slideshow/upload',{contentType:'image/gif',image:body.toString('base64')}));
 assert.equal(f.uploads.length,0);
});

test('GIF signature is detected when older upload clients omit contentType',async()=>{
 const f=fixture(),image='R0lGODlhAQABAIAAAAAAAP///yH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAQABAAACAkQBACH5BAAKAAAALAAAAAABAAEAAAICTAEAOw==';
 const result=await route(f.ctx,f.actor,'POST','/staff/slideshow/upload',{image});
 assert.match(result.imageKey,/\.gif$/);assert.deepEqual(f.uploads[0].body,Buffer.from(image,'base64'));
});

test('header offers respect source, selection, region and actual active offers',async()=>{
 const f=fixture(),base=f.ctx.db.send;
 const platform={discountId:'p',title:'Platform',discountSource:'platform',type:'percentage',value:10,status:'active',isActive:true,targetRegionIds:['district']};
 const merchant={discountId:'m',title:'Merchant',businessId:'merchant1',type:'percentage',value:10,status:'active',isActive:true};
 f.targets.p=platform;f.targets.m=merchant;
 let config={enabled:true,source:'both'};
 f.ctx.db.send=async c=>{if(c.constructor.name==='GetCommand'&&c.input.Key?.pk==='HOME_LAYOUT')return {Item:{published:{promotionHeader:config}}};if(c.constructor.name==='ScanCommand')return {Items:c.input.TableName==='WizzCentral_Platform_Discounts'?[platform]:[merchant]};return base(c);};
 const event={queryStringParameters:{headerOffers:'1',regionId:'district'}};
 assert.deepEqual((await publicFeed(f.ctx,event)).campaigns.map(x=>x.id).sort(),['m','p']);
 config={enabled:true,source:'merchant',selection:{source:'merchant',id:'m'}};assert.deepEqual((await publicFeed(f.ctx,event)).campaigns.map(x=>x.id),['m']);
 config={enabled:false};const paused=await publicFeed(f.ctx,event);assert.equal(paused.campaigns.length,0);assert.equal(paused.settings.enabled,false);
 config={enabled:true};f.targets.merchant1.regionId='foreign';assert.deepEqual((await publicFeed(f.ctx,event)).campaigns.map(x=>x.id),['p']);
 merchant.status='paused';config={enabled:true,source:'merchant'};assert.equal((await publicFeed(f.ctx,event)).campaigns.length,0);
 merchant.status='active';f.targets.merchant1.regionId='district';const d=await publicFeed(f.ctx,{path:'/staff/public/home-offer',queryStringParameters:{campaignId:'m',offerSource:'merchant',regionId:'district'}});assert.equal(d.offer.source,'merchant');
});

test('private merchant offers cannot be promoted or opened through existing public placements', async()=>{
 const f=fixture();
 f.targets.offer={discountId:'offer',businessId:'merchant1',type:'percentage',value:10,status:'active',privateCode:'INVITE-123'};
 const placement={...slide(),action:{type:'discount',id:'offer'}};
 await assert.rejects(save(f,placement),/destination/);
 f.current.slides=[placement];
 assert.deepEqual((await publicFeed(f.ctx,{})).slides,[]);
 const queryStringParameters={campaignId:'offer',source:'merchant'};
 assert.deepEqual((await publicFeed(f.ctx,{queryStringParameters})).campaigns,[]);
});
