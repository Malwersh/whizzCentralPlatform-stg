'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {notice,tick,tickDue,stagingPointer}=require('../commercial-notices');
const {send}=require('../../src/utils/commercial-sharing-push');
const pk='DISCOUNT_FUNDING#share',now=Date.parse('2026-10-17T00:00:00.000Z');
function setup(){const draft={pk,sk:'DRAFT',id:'share',kind:'FUNDING',version:1,hash:'h',ownerId:'owner',businessIds:['branch'],createdAt:'2026-10-17T00:00:00.000Z',values:{effectiveTo:'2026-10-19T00:00:00.000Z'}},row=notice(draft),branch={businessId:'branch',ownerId:'owner',cognitoUserId:'owner'},tokens=[{subjectId:'owner',app:'merchant',token:'personal'},{subjectId:'other',app:'merchant',token:'foreign'},{subjectId:'owner',app:'merchant',branchDeviceId:'d',token:'shared'},{subjectId:'owner',app:'user',token:'customer'}];let messages=[];const ctx={now:()=>now,tokensTable:'tokens',cognito:{send:async()=>({Enabled:true,UserStatus:'CONFIRMED',UserAttributes:[{Name:'sub',Value:'owner'}]})},getMessaging:async()=>({sendEachForMulticast:async m=>{messages.push(m);return {responses:m.tokens.map(()=>({success:true}))};}}),db:{send:async c=>{const q=c.input;if(c.constructor.name==='QueryCommand')return {Items:tokens};return {Item:q.TableName==='WhizzMerchants_Businesses'?branch:q.Key.sk==='DRAFT'?draft:q.Key.sk==='NOTICE#1'?row:undefined};}}};return {ctx,row,draft,branch,tokens,messages};}
test('personal owner devices only; no financial terms in push; stable event opens the sharing target',async()=>{const f=setup();const r=await send({action:'commercial_notice',pk,sk:'NOTICE#1'},f.ctx);assert.equal(r.complete,true);assert.deepEqual(f.messages[0].tokens,['personal']);assert.equal(f.messages[0].data.sharingId,'share');assert.equal(f.messages[0].data.eventId,'sharing:share:1');assert.equal(f.messages[0].data.merchantNumerator,undefined);assert.equal(f.messages[0].data.orderId,undefined);});
test('foreign/closed/stale/already-accepted requests and external HTTP envelopes send nothing',async()=>{
 for(const kind of ['owner','closed','stale','accepted','http']){const f=setup();if(kind==='owner')f.branch.ownerId='other';if(kind==='closed')f.branch.deletionRequestId='close';if(kind==='stale')f.draft.version=2;if(kind==='accepted'){const prev=f.ctx.db.send;f.ctx.db.send=async c=>c.input.Key?.sk==='CONSENT#1'?{Item:{hash:'h'}}:prev(c);}const r=await send({action:'commercial_notice',pk,sk:'NOTICE#1',...(kind==='http'?{httpMethod:'POST'}:{})},f.ctx);assert.equal(r.cancelled,true);assert.equal(f.messages.length,0);}
});
test('dry-run verifies targeting without contacting Firebase; missing tokens is retriable',async()=>{const f=setup();assert.equal((await send({action:'commercial_notice',pk,sk:'NOTICE#1'},{...f.ctx,dryRun:true})).targetCount,1);assert.equal(f.messages.length,0);f.tokens.length=0;assert.equal((await send({action:'commercial_notice',pk,sk:'NOTICE#1'},f.ctx)).noDevices,true);});
test('worker retries failures, leases concurrent claims and does not resend a completed notice',async()=>{
 const f=setup();let time=now,called=0,cursor={};const db={send:async c=>{const q=c.input;if(c.constructor.name==='GetCommand')return {Item:cursor};if(c.constructor.name==='ScanCommand')return {Items:[structuredClone(f.row)]};if(q.Key.sk==='CURSOR'){cursor={cursor:q.ExpressionAttributeValues[':c']};return {};}
 const v=q.ExpressionAttributeValues;if(q.UpdateExpression.includes('ADD attempts')){assert.equal(f.row.attempts,v[':a']);f.row.attempts++;f.row.leaseUntil=v[':lease'];return {Attributes:structuredClone(f.row)};}f.row.status=v[':s'];f.row.leaseUntil=0;f.row.nextAttemptAt=v[':next'];f.row.sentTokenHashes=v[':hashes'];return {};}};
 const run=()=>tick({db,now:()=>time,invoke:async()=>{if(++called===1)throw Error('temporary');return {complete:true,sentTokenHashes:['device-hash']};}});
 await run();assert.equal(f.row.status,'RETRY');time+=120000;await run();assert.equal(f.row.status,'SENT');await run();assert.equal(called,2);assert.equal(f.row.attempts,2);
});
test('invalid FCM registrations do not count as delivered notices',async()=>{const f=setup();f.ctx.getMessaging=async()=>({sendEachForMulticast:async()=>({responses:[{success:false,error:{code:'messaging/registration-token-not-registered'}}]})});const result=await send({action:'commercial_notice',pk,sk:'NOTICE#1'},f.ctx);assert.equal(result.complete,false);assert.equal(result.noDevices,true);assert.equal(result.delivered,0);});

test('staging due worker schedules retries and retires completed pointers without scanning staff',async()=>{
 const f=setup();let time=now,calls=0,pointer=stagingPointer(f.row);
 const db={send:async command=>{
  const q=command.input,v=q.ExpressionAttributeValues;
  switch(command.constructor.name){
   case 'QueryCommand':
    assert.equal(q.IndexName,'PendingDelivery');
    assert.equal(v[':pending'],'STAGING_COMMERCIAL_PENDING');
    return {Items:pointer&&pointer.nextAttemptAt<=v[':now']?[{...pointer}]:[]};
   case 'GetCommand':
    assert.deepEqual(q.Key,{pk:f.row.pk,sk:f.row.sk});
    assert.equal(q.ConsistentRead,true);
    return {Item:{...f.row}};
   case 'UpdateCommand':
    if(q.TableName==='staging-WalletNotifications'){
     assert.equal(v[':previous'],pointer.nextAttemptAt);
     if(q.UpdateExpression.includes('REMOVE'))pointer=null;
     else pointer.nextAttemptAt=v[':next'];
    }else if(q.UpdateExpression.includes('ADD attempts')){
     assert.equal(v[':a'],f.row.attempts);
     f.row.attempts++;f.row.leaseUntil=v[':lease'];
     return {Attributes:{...f.row}};
    }else Object.assign(f.row,{status:v[':s'],nextAttemptAt:v[':next'],leaseUntil:0,sentTokenHashes:v[':hashes']});
    return {};
   default: throw Error('unexpected '+command.constructor.name);
  }
 }};
 const run=dryRun=>tickDue({db,dryRun,now:()=>time,invoke:async()=>{
  if(++calls===1)throw Error('temporarily unavailable');
  return {complete:true,sentTokenHashes:['test-device']};
 }});
 assert.equal((await run(true)).due,1);assert.equal(calls,0);
 await run();assert.equal(f.row.status,'RETRY');assert.equal(pointer.nextAttemptAt,now/1000+60);
 await run();assert.equal(calls,1);
 time+=60000;assert.equal((await run()).sent,1);assert.equal(f.row.status,'SENT');assert.equal(pointer,null);
 await run();assert.equal(calls,2);
});

test('staging due worker retires a pointer already handled by the legacy worker',async()=>{
 const f=setup(),pointer=stagingPointer(f.row);
 const commands=[];
 const db={send:async command=>{
  commands.push(command);
  if(commands.length===1)return {Items:[pointer]};
  if(commands.length===2)return {Item:{...f.row,status:'SENT'}};
  return {};
 }};
 const result=await tickDue({db,now:()=>now,invoke:async()=>{throw Error('must never send');}});
 assert.equal(result.handled,0);
 assert.equal(commands.length,3);
 assert.equal(commands[2].input.UpdateExpression,'SET #ttl=:ttl REMOVE deliveryStatus, nextAttemptAt');
});

test('owner and active branch manager receive independently scoped personal notifications',async()=>{const f=setup();f.branch.businessId='branch';const member={pk:'BRANCH#branch',sk:'MEMBER#manager',businessId:'branch',ownerId:'owner',subjectId:'manager',role:'MANAGER',status:'ACTIVE',version:1};f.tokens.push({subjectId:'manager',app:'merchant',token:'manager-personal'},{subjectId:'manager',app:'merchant',branchDeviceId:'shared',token:'manager-shared'});const original=f.ctx.db.send;f.ctx.db.send=async c=>c.constructor.name==='QueryCommand'&&c.input.TableName==='staging-MerchantPlatform'?{Items:[member,{...member,sk:'MEMBER#other',subjectId:'other',role:'RECEPTION'}]}:original(c);f.ctx.cognito.send=async c=>({Enabled:true,UserStatus:'CONFIRMED',UserAttributes:[{Name:'sub',Value:c.input.Username}]});const result=await send({action:'commercial_notice',pk,sk:'NOTICE#1'},f.ctx);assert.equal(result.delivered,2);assert.deepEqual(f.messages.map(m=>[m.data.subjectId,m.tokens]),[['owner',['personal']],['manager',['manager-personal']]]);});

test('delivery notice shares owner/manager targeting with a distinct event and no financial payload',async()=>{
 const f=setup(),deliveryPk='DELIVERY_FUNDING#share';f.draft.pk=deliveryPk;f.draft.kind='DELIVERY';Object.assign(f.row,notice(f.draft));
 const r=await send({action:'commercial_notice',pk:deliveryPk,sk:'NOTICE#1'},f.ctx);assert.equal(r.complete,true);assert.equal(f.messages[0].notification.title,'عرض توصيل بانتظار موافقتك');assert.equal(f.messages[0].data.requestKind,'DELIVERY');assert.equal(f.messages[0].data.eventId,'delivery:share:1');assert.equal(f.messages[0].data.policy,undefined);
 f.draft.kind='FUNDING';assert.equal((await send({action:'commercial_notice',pk:deliveryPk,sk:'NOTICE#1'},f.ctx)).cancelled,true);
});

test('staging agreement uses its own notice key and sends only to the owner', async () => {
 const f=setup();
 Object.assign(f.draft,{pk:'COMMERCIAL_AGREEMENT#share',kind:'AGREEMENT',values:{effectiveTo:null}});
 Object.assign(f.row,notice(f.draft,{staging:true}));
 const original=f.ctx.db.send;
 f.ctx.db.send=async c=>{
  if(c.input.Key?.sk==='DRAFT'){
   assert.equal(c.input.TableName,'staging-MerchantPlatform');
   assert.equal(c.input.Key.pk,f.draft.pk);
  }
  return original(c);
 };
 const result=await send({action:'commercial_notice',pk:f.row.pk,sk:f.row.sk},f.ctx);
 assert.equal(result.delivered,1);
 assert.deepEqual(f.messages[0].tokens,['personal']);
 assert.equal(f.messages[0].data.requestKind,'AGREEMENT');
 assert.equal(f.messages[0].data.eventId,'agreement:share:1');
});
