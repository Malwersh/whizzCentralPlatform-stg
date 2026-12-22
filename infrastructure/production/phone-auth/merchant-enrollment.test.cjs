'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createService,POOL}=require('./merchant-enrollment.cjs');
function setup(){let row,code,active,now=1000,created=0;const d={enabled:true,poolId:POOL,now:()=>now,config:async()=>({apiKey:'fixture',hmacKey:'fixture-hmac'}),assertPhoneAvailable:async()=>{},reserve:async r=>{row=structuredClone(r);active=r.id;},deliver:async(p,c)=>{code=c;},invalidate:async()=>{row.invalid=true;},get:async()=>structuredClone(row),isActive:async(p,id)=>active===id,attempt:async()=>{row.attempts++;},consent:async()=>({pin:'v1'}),consume:async()=>{if(row.used)return false;row.used=true;return true;},provisionVerified:async x=>{created++;return {poolId:POOL,phone:x.phone,phoneVerified:true,sub:'subject'};},assertIdentityOpen:async()=>{},login:async()=>({authenticated:true})};return {d,service:createService(d),input:()=>({phone:'07800868280',sessionId:row.id,code,name:'محمد علي',legalAccepted:true,legalAcceptance:{version:1}}),tick:()=>{now+=180;},created:()=>created,replace:()=>{active='other';}};}
async function started(){const s=setup();await s.service.send({phone:'07800868280'},{});return s;}
test('verified enrollment consumes OTP before creating identity and does not replay',async()=>{const s=await started();assert.deepEqual(await s.service.verify(s.input()),{authenticated:true});await assert.rejects(s.service.verify(s.input()));assert.equal(s.created(),1);});
test('concurrent correct answers provision once',async()=>{const s=await started();const r=await Promise.allSettled([s.service.verify(s.input()),s.service.verify(s.input())]);assert.equal(r.filter(x=>x.status==='fulfilled').length,1);assert.equal(s.created(),1);});
test('three incorrect attempts exhaust code without creating account',async()=>{const s=await started();for(let n=0;n<3;n++)await assert.rejects(s.service.verify({...s.input(),code:s.input().code==='000000'?'111111':'000000'}));await assert.rejects(s.service.verify(s.input()));assert.equal(s.created(),0);});
test('expired challenge cannot create account',async()=>{const s=await started();s.tick();await assert.rejects(s.service.verify(s.input()));assert.equal(s.created(),0);});
test('replacement challenge invalidates older session',async()=>{const s=await started();s.replace();await assert.rejects(s.service.verify(s.input()));assert.equal(s.created(),0);});
test('phone binding prevents cross-phone verification',async()=>{const s=await started();await assert.rejects(s.service.verify({...s.input(),phone:'07831367435'}));assert.equal(s.created(),0);});
test('missing or outdated legal consent does not consume OTP',async()=>{const s=await started();s.d.consent=async()=>{throw Error('LEGAL_VERSION_CHANGED');};await assert.rejects(s.service.verify(s.input()));assert.equal(s.created(),0);s.d.consent=async()=>({});assert.deepEqual(await s.service.verify(s.input()),{authenticated:true});});
test('missing name does not create identity',async()=>{const s=await started();await assert.rejects(s.service.verify({...s.input(),name:''}));assert.equal(s.created(),0);});
test('provider failure invalidates session',async()=>{const s=setup();s.d.deliver=async()=>{throw Error('unavailable');};await assert.rejects(s.service.send({phone:'07800868280'},{}));await assert.rejects(s.service.verify(s.input()));assert.equal(s.created(),0);});
test('disabled and foreign pool fail before accessing provider',async()=>{for(const patch of [{enabled:false},{poolId:'foreign'}]){const s=setup();Object.assign(s.d,patch);s.d.config=async()=>{assert.fail('must not load secrets');};await assert.rejects(s.service.send({phone:'07800868280'},{}));}});
test('closing identity cannot obtain session',async()=>{const s=await started();s.d.assertIdentityOpen=async()=>{throw Error('ACCOUNT_CLOSING');};await assert.rejects(s.service.verify(s.input()));});
test('existing phone never reserves a challenge or sends an SMS',async()=>{
 const s=setup();
 s.d.assertPhoneAvailable=async()=>{throw Error('PHONE_ALREADY_REGISTERED');};
 s.d.reserve=async()=>assert.fail('challenge reserved');
 s.d.deliver=async()=>assert.fail('SMS sent');
 await assert.rejects(s.service.send({phone:'07800868280'},{}),/PHONE_ALREADY_REGISTERED/);
});
