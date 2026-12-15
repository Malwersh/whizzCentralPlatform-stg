'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createIdentity}=require('./merchant-enrollment-identity.cjs');
const {createProofStore}=require('./merchant-login-proof.cjs');
const {createStore,SETTINGS}=require('./merchant-enrollment-store.cjs');
const {PURPOSE,normalize}=require('./merchant-enrollment.cjs');
const {POOL}=require('./merchant-enrollment.cjs');
class GetCommand{constructor(input){this.input=input;}}
class PutCommand extends GetCommand{} class UpdateCommand extends GetCommand{}
class TransactWriteCommand extends GetCommand{} class ListUsersCommand extends GetCommand{}
class AdminCreateUserCommand extends GetCommand{} class AdminGetUserCommand extends GetCommand{}
class AdminSetUserPasswordCommand extends GetCommand{}
const identity={poolId:POOL,username:'generated-user',sub:'12345678-1234-1234-1234-123456789012',phone:'+9647800868280',phoneVerified:true};
function user(status='CONFIRMED'){return {Username:identity.username,Enabled:true,UserStatus:status,UserAttributes:[{Name:'sub',Value:identity.sub},{Name:'phone_number',Value:identity.phone},{Name:'phone_number_verified',Value:'true'},{Name:'name',Value:'Original'}]};}
function fixture(status='CONFIRMED',marker){const writes=[],calls=[];let current=user(status);return {writes,calls,api:createIdentity({db:{send:async c=>{if(c instanceof GetCommand&&c.constructor===GetCommand)return {Item:marker};writes.push(c);return {};}},cognito:{send:async c=>{calls.push(c);if(c instanceof ListUsersCommand)return {Users:[current]};if(c instanceof AdminGetUserCommand)return current;if(c instanceof AdminSetUserPasswordCommand){current=user();return {};}throw Error('unexpected creation');}},GetCommand,PutCommand,UpdateCommand,ListUsersCommand,AdminCreateUserCommand,AdminGetUserCommand,AdminSetUserPasswordCommand,assertIdentityOpen:async()=>{}})};}
test('confirmed merchant enrollment returns already registered without modifying the identity',async()=>{const f=fixture();await assert.rejects(f.api.provisionVerified({phone:identity.phone,name:'Replacement',challengeId:'c'}),{code:'PHONE_ALREADY_REGISTERED'});assert.equal(f.writes.length,0);assert.equal(f.calls.filter(c=>c instanceof AdminSetUserPasswordCommand||c instanceof AdminCreateUserCommand).length,0);});
test('unowned pending merchant cannot have password reset',async()=>{const f=fixture('FORCE_CHANGE_PASSWORD');await assert.rejects(f.api.provisionVerified({phone:identity.phone}),/ACCOUNT_RECOVERY_REQUIRED/);assert.equal(f.calls.filter(c=>c instanceof AdminSetUserPasswordCommand).length,0);});
test('only matching private creation marker recovers pending merchant',async()=>{const f=fixture('FORCE_CHANGE_PASSWORD',{poolId:POOL,username:identity.username,sub:identity.sub,phone:identity.phone,state:'CREATED'});assert.deepEqual(await f.api.provisionVerified({phone:identity.phone}),identity);assert.equal(f.calls.filter(c=>c instanceof AdminSetUserPasswordCommand).length,1);});
function proofFixture(){const rows=new Map();let time=100,closing=false;const store=createProofStore({GetCommand,TransactWriteCommand,now:()=>time,db:{send:async c=>{const i=c.input;if(c.constructor===GetCommand)return {Item:rows.get(i.Key.id)};const tx=i.TransactItems;if(closing)throw Object.assign(Error(),{name:'TransactionCanceledException'});const update=tx.find(x=>x.Update)?.Update;if(update){assert.equal(update.ExpressionAttributeNames['#sub'],'sub');assert.match(update.ConditionExpression,/#sub = :sub/);const r=rows.get(update.Key.id),p=rows.get(tx[1].ConditionCheck.Key.id);if(r.used||p.proofId!==r.id||r.expiresAt<=time)throw Object.assign(Error(),{name:'TransactionCanceledException'});r.used=true;}else for(const x of tx)if(x.Put)rows.set(x.Put.Item.id,{...x.Put.Item});return {};}}});return {store,rows,setTime:x=>time=x,close:()=>closing=true};}
test('login proof is single use and bound to live merchant identity',async()=>{const f=proofFixture(),p=await f.store.issue(identity,'secret'),r=await f.store.pending(identity);assert.ok(r);assert.equal(await f.store.verify(r.id,{...identity,sub:'foreign'},p.loginProof,'secret'),false);assert.equal(await f.store.verify(r.id,identity,p.loginProof,'secret'),true);assert.equal(await f.store.verify(r.id,identity,p.loginProof,'secret'),false);});
test('new proof supersedes previous proof without extending its expiry',async()=>{const f=proofFixture(),a=await f.store.issue(identity,'secret'),old=await f.store.pending(identity);await f.store.issue(identity,'secret');assert.equal(await f.store.verify(old.id,identity,a.loginProof,'secret'),false);});
test('expired proof and concurrent account closing cannot issue login',async()=>{const f=proofFixture(),p=await f.store.issue(identity,'secret'),r=await f.store.pending(identity);f.close();assert.equal(await f.store.verify(r.id,identity,p.loginProof,'secret'),false);f.setTime(191);assert.equal(await f.store.pending(identity),null);assert.equal(await f.store.verify(r.id,identity,p.loginProof,'secret'),false);});
test('Iraqi phone normalization supports Arabic input but rejects non-string identifiers',()=>{assert.equal(normalize('٠٧٨٠٠٨٦٨٢٨٠'),identity.phone);assert.equal(normalize('009647800868280'),identity.phone);assert.throws(()=>normalize(7800868280));});
test('reservation atomically writes all budgets, challenge and active pointer',async()=>{const calls=[],store=createStore({db:{send:async c=>{calls.push(c.input);return {};}},GetCommand,UpdateCommand,TransactWriteCommand,now:()=>100});await store.reserve({id:'challenge',poolId:POOL,purpose:PURPOSE,phone:identity.phone},{sourceIp:'127.0.0.1'});assert.equal(calls.length,1);assert.equal(calls[0].TransactItems.length,7);assert.ok(calls[0].TransactItems.slice(0,4).every(x=>x.Update.ConditionExpression));await assert.rejects(store.reserve({poolId:'foreign',purpose:PURPOSE},{}),/INVALID_SCOPE/);assert.equal(calls.length,1);});
test('OTP consumption checks published legal revision and active session in same transaction',async()=>{const calls=[],store=createStore({db:{send:async c=>{calls.push(c.input);return {};}},GetCommand,UpdateCommand,TransactWriteCommand,now:()=>100});const condition={ConditionCheck:{TableName:SETTINGS,Key:{pk:'OPERATIONAL_SETTINGS#MERCHANT_LEGAL',sk:'CURRENT'},ConditionExpression:'version = :version',ExpressionAttributeValues:{':version':1}}};assert.equal(await store.consume({id:'challenge',phone:identity.phone,digest:'hash',attempts:0},100,{condition,bundle:{audience:'MERCHANT'}}),true);const tx=calls[0].TransactItems;assert.deepEqual(tx[2],condition);assert.match(tx[0].ConditionCheck.Key.pk,/^MERCHANT_PHONE_CLOSURE#/);assert.match(tx[1].ConditionCheck.ConditionExpression,/sessionId/);assert.match(tx[3].Update.ConditionExpression,/attempts = :seen/);assert.equal(tx[3].Update.ExpressionAttributeValues[':yes'],true);});
test('concurrent OTP consumption fails closed and wrong legal scope cannot write',async()=>{let calls=0;const store=createStore({db:{send:async()=>{calls++;throw Object.assign(Error(),{name:'TransactionCanceledException'});}},GetCommand,UpdateCommand,TransactWriteCommand,now:()=>100});const row={id:'c',phone:identity.phone,digest:'h',attempts:0};await assert.rejects(store.consume(row,100,{condition:{ConditionCheck:{TableName:'foreign'}},bundle:{audience:'MERCHANT'}}),/INVALID_LEGAL_SCOPE/);assert.equal(calls,0);assert.equal(await store.consume(row,100,{condition:{ConditionCheck:{TableName:SETTINGS,Key:{pk:'OPERATIONAL_SETTINGS#MERCHANT_LEGAL',sk:'CURRENT'}}},bundle:{audience:'MERCHANT'}}),false);});

test('new merchant links the authoritative identity when create returns only a username',async()=>{
 const writes=[];
 let current=user('FORCE_CHANGE_PASSWORD');
 const api=createIdentity({
  db:{send:async command=>{
   if(command.constructor===GetCommand)return {Item:{...identity,state:'CREATED'}};
   writes.push(command.input);return {};
  }},
  cognito:{send:async command=>{
   if(command instanceof ListUsersCommand)return {Users:[]};
   if(command instanceof AdminCreateUserCommand)return {User:{Username:identity.username}};
   if(command instanceof AdminGetUserCommand)return current;
   if(command instanceof AdminSetUserPasswordCommand){
    assert.equal(writes.at(-1).ExpressionAttributeValues[':sub'],identity.sub);
    current=user();
    return {};
   }
   throw Error('unexpected command');
  }},
  GetCommand,PutCommand,UpdateCommand,ListUsersCommand,AdminCreateUserCommand,
  AdminGetUserCommand,AdminSetUserPasswordCommand,assertIdentityOpen:async()=>{},
 });
 assert.deepEqual(await api.provisionVerified({phone:identity.phone,name:'Merchant',challengeId:'challenge'}),identity);
 assert.equal(writes[1].ExpressionAttributeValues[':challenge'],'challenge');
 assert.equal(writes[1].ExpressionAttributeValues[':creating'],'CREATING');
});

test('registered phone is rejected by the pre-send identity check', async () => {
 const f=fixture();
 await assert.rejects(f.api.assertPhoneAvailable(identity.phone), {code:'PHONE_ALREADY_REGISTERED'});
 assert.equal(f.writes.length,0);
});
