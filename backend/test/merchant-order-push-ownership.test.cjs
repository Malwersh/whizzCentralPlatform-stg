'use strict';

const assert=require('node:assert/strict');
const test=require('node:test');
const {merchantOrderTargets}=require('../src/utils/branch-device-push');

test('order push after transfer falls back to the current owner, excluding previous registrations',async()=>{
 const previous={token:'previous',subjectId:'old-owner',app:'merchant',env:'staging',businessId:'branch'};
 const paired={token:'BRANCH_DEVICE#device',subjectId:'BRANCH_DEVICE#device',app:'merchant',env:'staging',businessId:'branch',branchDeviceId:'device'};
 const current={token:'current',subjectId:'new-owner',app:'merchant',env:'staging'};
 const reassigned={token:'reassigned',subjectId:'new-owner',app:'merchant',env:'staging'};
 const untagged={token:'untagged',subjectId:'new-owner',app:'merchant'};
 const production={token:'production',subjectId:'new-owner',app:'merchant',env:'production'};
 const db={async send({input}){
  if(input.TableName==='WhizzMerchants_Businesses')return {Item:{ownerId:'new-owner',cognitoUserId:'new-owner',status:'approved'}};
  if(input.TableName==='staging-AccountDeletion')return {};
  if(input.IndexName==='BusinessIdIndex')return {Items:[previous,paired]};
  if(input.IndexName==='SubjectIdIndex'){
   assert.equal(input.ExpressionAttributeValues[':scope'],'new-owner');
   return {Items:[current,reassigned,untagged,production]};
  }
  assert.notEqual(input.Key.token,'previous');
  if(input.Key.token===untagged.token)return {Item:untagged};
  if(input.Key.token===production.token)return {Item:production};
  return {Item:input.Key.token===paired.token?paired:input.Key.token===current.token?current:{...reassigned,subjectId:'another-account'}};
 }};
 assert.deepEqual(await merchantOrderTargets(db,'push-tokens','branch'),{ownerId:'new-owner',items:[paired,current]});
});


test('order push suppresses all branch targets when the branch or owner is closing',async()=>{
 for(const pk of ['BUSINESS_LIFECYCLE#MERCHANT#branch','ACCOUNT_LIFECYCLE#MERCHANT#owner']){
  const db={async send({input}){
   assert.equal(input.ConsistentRead,true);
   if(input.TableName==='WhizzMerchants_Businesses')return {Item:{ownerId:'owner',cognitoUserId:'owner',status:'approved'}};
   assert.equal(input.TableName,'staging-AccountDeletion');
   return input.Key.pk===pk?{Item:{pk}}:{};
  }};
  assert.deepEqual(await merchantOrderTargets(db,'push-tokens','branch'),{ownerId:null,items:[]});
 }
});
