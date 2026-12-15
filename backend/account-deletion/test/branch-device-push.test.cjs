const test=require('node:test'),a=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),crypto=require('node:crypto');
function fixture(){class GetCommand{constructor(input){this.input=input;}}const module={exports:{}};vm.runInNewContext(fs.readFileSync('backend/src/utils/branch-device-push.js','utf8'),{module,Date,require:n=>n==='node:crypto'?crypto:{GetCommand}});const rows=new Map(),row={token:'BRANCH_DEVICE#d',fcmToken:'fcm-private-token',app:'merchant',subjectId:'BRANCH_DEVICE#d',branchDeviceId:'d',branchDeviceVersion:1,businessId:'b'};const save=(t,x)=>rows.set(t+'|'+(x.pk?x.pk+'|'+x.sk:x.businessId),x);save('staging-MerchantPlatform',{pk:'BRANCH#b',sk:'DEVICE#d',deviceId:'d',businessId:'b',ownerId:'owner',status:'ACTIVE',version:1,expiresAt:9999999999});save('staging-MerchantPlatform',{pk:'BRANCH#b',sk:'DEVICE_PUSH#d',deviceVersion:1,ownerId:'owner',tokenHash:crypto.createHash('sha256').update(row.fcmToken).digest('hex')});save('WhizzMerchants_Businesses',{businessId:'b',ownerId:'owner',cognitoUserId:'owner'});const db={send:async c=>({Item:rows.get(c.input.TableName+'|'+(c.input.Key.pk?c.input.Key.pk+'|'+c.input.Key.sk:c.input.Key.businessId))})};return {run:()=>module.exports.allowed(db,row,100),row,save,rows,api:module.exports};}
test('only live bound device receives branch push and revocation blocks old tokens',async()=>{const f=fixture();a.equal(await f.run(),true);f.save('staging-MerchantPlatform',{...f.rows.get('staging-MerchantPlatform|BRANCH#b|DEVICE#d'),status:'REVOKED',version:2});a.equal(await f.run(),false);});
test('expired device, replaced binding, owner change and deletion suppress device pushes',async()=>{for(const kind of ['expired','binding','owner','deletion']){const f=fixture();if(kind==='expired')f.rows.get('staging-MerchantPlatform|BRANCH#b|DEVICE#d').expiresAt=1;if(kind==='binding')f.rows.get('staging-MerchantPlatform|BRANCH#b|DEVICE_PUSH#d').tokenHash='other';if(kind==='owner')f.rows.get('WhizzMerchants_Businesses|b').ownerId='other';if(kind==='deletion')f.save('staging-AccountDeletion',{pk:'BUSINESS_LIFECYCLE#MERCHANT#b',sk:'META'});a.equal(await f.run(),false);}});
test('device payload excludes person identity, customer name and amounts',()=>{const f=fixture(),r=f.api.deviceMessage({notification:{title:'طلب جديد',body:'Customer 5000 IQD'},data:{type:'merchant_order',orderId:'o',businessId:'b',subjectId:'owner',totalAmount:'5000',customerName:'Customer'}},['token']);a.equal(r.data.subjectId,undefined);a.equal(r.data.customerName,undefined);a.equal(r.data.totalAmount,undefined);a.ok(!r.notification.body.includes('5000'));});

test('branch device notifications hide order details from the visible title and mark their audience',()=>{
 const f=fixture(),message=f.api.deviceMessage({
  notification:{title:'Order #999 for Customer',body:'5000 IQD'},
  data:{type:'merchant_order',action:'new_order',businessId:'b',orderId:'order',subjectId:'owner'},
 },['token']);
 a.equal(message.notification.title,'طلب جديد');
 a.equal(message.notification.body,'افتح جهاز الفرع لمتابعة الطلب.');
 a.equal(message.data.audience,'branch_device');
 a.equal(message.data.subjectId,undefined);
});
