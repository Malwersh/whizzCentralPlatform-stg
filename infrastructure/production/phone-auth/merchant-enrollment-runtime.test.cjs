'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createHttpHandler,EXPECTED}=require('./merchant-enrollment-runtime.cjs');
const env={...EXPECTED,MERCHANT_ENROLLMENT_ENABLED:'true',OTP_SECRET_ARN:'arn:aws:secretsmanager:us-east-1:746727375268:secret:wizz/production/merchant/otp-ABC123'};
const context={invokedFunctionArn:'arn:aws:lambda:us-east-1:746727375268:function:wizz-production-merchant-enrollment'};
const event=(path='/send',body={phone:'07800868280'})=>({path:'/auth/merchant-enrollment'+path,httpMethod:path==='/legal'?'GET':'POST',body:JSON.stringify(body),requestContext:{identity:{sourceIp:'127.0.0.1'}}});
test('disabled enrollment rejects before initializing AWS dependencies',async()=>{let calls=0;const h=createHttpHandler({env:{...env,MERCHANT_ENROLLMENT_ENABLED:'false'},initialize:()=>{calls++;}});assert.equal((await h(event(),context)).statusCode,503);assert.equal(calls,0);});
test('each foreign environment binding fails before any IO',async()=>{for(const k of Object.keys(EXPECTED)){const h=createHttpHandler({env:{...env,[k]:'foreign'},initialize:()=>{throw Error('unexpected IO');}});assert.equal((await h(event(),context)).statusCode,503);}});
test('foreign function account and secret cannot invoke production enrollment',async()=>{const initialize=()=>{throw Error('unexpected IO');};assert.equal((await createHttpHandler({env,initialize})(event(),{invokedFunctionArn:context.invokedFunctionArn.replace('746727375268','699561669180')})).statusCode,503);assert.equal((await createHttpHandler({env:{...env,OTP_SECRET_ARN:env.OTP_SECRET_ARN.replace('/merchant/','/driver/')},initialize})(event(),context)).statusCode,503);});
test('malformed and unexpected request fields are rejected before IO',async()=>{const h=createHttpHandler({env,initialize:()=>{throw Error('unexpected IO');}});for(const e of [{...event(),body:'{'},{...event(),body:'[]'},{...event(),isBase64Encoded:true},event('/send',{phone:'x',admin:true}),{...event(),body:' '.repeat(8193)}])assert.equal((await h(e,context)).statusCode,400);assert.equal((await h(event('/foreign'),context)).statusCode,404);assert.equal((await h({...event(),httpMethod:'GET'},context)).statusCode,405);});
test('send passes only input and gateway source IP and forbids caching',async()=>{let received;const h=createHttpHandler({env,initialize:async()=>({service:{send:async(...args)=>{received=args;return {sessionId:'c',expiresIn:180};}}})});const r=await h(event(),context);assert.equal(r.statusCode,200);assert.equal(r.headers['Cache-Control'],'no-store');assert.deepEqual(received,[{phone:'07800868280'},{sourceIp:'127.0.0.1'}]);});
test('legal and verification routes use their separate services',async()=>{const h=createHttpHandler({env,initialize:async()=>({published:async()=>({revision:1}),service:{verify:async input=>({verified:input.sessionId})}})});assert.deepEqual(JSON.parse((await h(event('/legal'),context)).body),{bundle:{revision:1}});assert.deepEqual(JSON.parse((await h(event('/verify',{sessionId:'c'}),context)).body),{verified:'c'});});
test('published legal version conflict is returned as actionable 409',async()=>{const h=createHttpHandler({env,initialize:async()=>({service:{verify:async()=>{throw Object.assign(Error('LEGAL_VERSION_CHANGED'),{code:'LEGAL_VERSION_CHANGED'});}}})});const r=await h(event('/verify'),context);assert.equal(r.statusCode,409);assert.equal(JSON.parse(r.body).code,'LEGAL_DOCUMENTS_CHANGED');});
test('internal exception never exposes credentials or stack',async()=>{const h=createHttpHandler({env,initialize:async()=>{throw Error('secret credential stack');}});const r=await h(event(),context);assert.equal(r.statusCode,503);assert.doesNotMatch(r.body,/credential|stack|secret/);});
test('registered phone returns a conflict without login credentials', async () => {
  const h = createHttpHandler({env, initialize: async () => ({
    service: {verify: async () => { throw Error('PHONE_ALREADY_REGISTERED'); }},
  })});
  const response = await h(event('/verify'), context);
  assert.equal(response.statusCode, 409);
  assert.equal(JSON.parse(response.body).code, 'PHONE_ALREADY_REGISTERED');
  assert.doesNotMatch(response.body, /username|loginProof/);
});
test('role verification returns only eligibility and never invokes SMS enrollment', async () => {
  const roles={hasIdentity:true,owner:false,employee:true,invitation:false};
  const h=createHttpHandler({env,initialize:async()=>({entryRoles:async phone=>{
    assert.equal(phone,'07800000000');
    return roles;
  }})});
  const response=await h(event('/send',{phone:'07800000000',action:'entry_roles'}),context);
  assert.equal(response.statusCode,200);
  assert.deepEqual(JSON.parse(response.body),{roles});
});
