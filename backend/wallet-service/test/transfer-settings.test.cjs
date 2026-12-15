const test=require('node:test'),assert=require('node:assert/strict');
const {docClient}=require('../dist/db');const s=require('../dist/transferSettings');
const config={...s.defaultTransferSettings,version:1};
test('Baghdad day changes at midnight Baghdad, not midnight UTC',()=>{assert.equal(s.baghdadDay(new Date('2026-10-11T20:59:59Z')),'2026-10-11');assert.equal(s.baghdadDay(new Date('2026-10-11T21:00:00Z')),'2026-10-12');});
test('inconsistent limits and attempts to disable verification are rejected',()=>{for(const change of [{minAmount:100001},{driverDaily:1},{reauthSeconds:0},{reauthSeconds:901},{requestTtlSeconds:0},{enabled:'true'},{maxAmount:Infinity}])assert.throws(()=>s.validateTransferSettings({...config,...change}));assert.equal(s.validateTransferSettings({...config,timeZone:'UTC'}).timeZone,'Asia/Baghdad');});
test('settings proposal is guarded by version and does not update active configuration',async()=>{let write;docClient.send=async c=>{if(c.constructor.name==='GetCommand')return {Item:{config}};write=c.input;return {};};const p=await s.proposeTransferSettings('maker',Math.floor(Date.now()/1000),{...config,maxAmount:50000});assert.equal(p.status,'PENDING');assert.ok(write.TransactItems.some(i=>i.ConditionCheck?.ConditionExpression==='config.#v = :v'));assert.ok(write.TransactItems.every(i=>i.Put?.Item.idempotencyKey!=='CONFIG#TRANSFERS'));});
test('maker cannot approve configuration and checker applies audit/config/status atomically',async()=>{const pending={changeId:'change',status:'PENDING',requestedBy:'maker',baseVersion:1,proposed:{...config,maxAmount:50000},expiresAt:Math.floor(Date.now()/1000)+1000};let write;docClient.send=async c=>{if(c.constructor.name==='GetCommand')return {Item:c.input.Key.idempotencyKey==='CONFIG#TRANSFERS'?{config}:pending};write=c.input;return {};};await assert.rejects(()=>s.approveTransferSettings('maker',Math.floor(Date.now()/1000),'change'),e=>e.code==='SECOND_APPROVER_REQUIRED');assert.equal(write,undefined);const next=await s.approveTransferSettings('checker',Math.floor(Date.now()/1000),'change');assert.equal(next.version,2);assert.equal(next.maxAmount,50000);assert.equal(write.TransactItems.length,3);});
test('versioned settings guard protects against concurrent config changes during transfer',()=>{const g=s.settingsGuard(config).ConditionCheck;assert.equal(g.ExpressionAttributeValues[':v'],1);assert.equal(g.Key.idempotencyKey,'CONFIG#TRANSFERS');});
test('Staging settings save changes active config with audit in one transaction and no pending intent',async()=>{
 process.env.PLATFORM_ENVIRONMENT='staging';process.env.PLATFORM_WRITE_MODE='DIRECT';let write;
 try{docClient.send=async c=>{if(c.constructor.name==='GetCommand')return {Item:{config}};write=c.input;return {};};const r=await s.proposeTransferSettings('maker',Math.floor(Date.now()/1000),{...config,maxAmount:50000});assert.equal(r.status,'SAVED');assert.equal(r.config.version,2);assert.ok(write.TransactItems.some(i=>i.Put?.Item.idempotencyKey==='CONFIG#TRANSFERS'));assert.ok(!write.TransactItems.some(i=>i.Put?.Item.status==='PENDING'));}
 finally{delete process.env.PLATFORM_ENVIRONMENT;delete process.env.PLATFORM_WRITE_MODE;}
});
test('production launch administrator can approve own proposal with a matching current session',async()=>{
 const restore={ENVIRONMENT:process.env.ENVIRONMENT,STAFF_TABLE:process.env.STAFF_TABLE};
 process.env.ENVIRONMENT='production';process.env.STAFF_TABLE='wizz-production-PlatformStaff';
 const staff={pk:'EMPLOYEE#maker',roles:['bootstrap_admin'],status:'ACTIVE',scope:{allRegions:true},version:7};
 const pending={changeId:'change',status:'PENDING',requestedBy:'maker',requestedByStaffVersion:7,baseVersion:1,proposed:config,expiresAt:Math.floor(Date.now()/1000)+1000};
 let write;
 try{
  docClient.send=async c=>{
   if(c.constructor.name!=='GetCommand'){write=c.input;return {};}
   return {Item:c.input.Key.pk?staff:c.input.Key.idempotencyKey==='CONFIG#TRANSFERS'?{config}:pending};
  };
  await assert.rejects(()=>s.approveTransferSettings('maker',0,'change',6),e=>e.code==='STAFF_SESSION_CHANGED');
  await s.proposeTransferSettings('maker',0,config,7);
  assert.ok(write.TransactItems.some(x=>x.Put?.Item.status==='PENDING'));
  const next=await s.approveTransferSettings('maker',0,'change',7);
  assert.equal(next.version,2);
  assert.ok(write.TransactItems.some(x=>x.Put?.Item.action==='TRANSFER_SETTINGS_APPROVED'));
  staff.roles=['finance_settings','finance_settings_approver'];
  await assert.rejects(()=>s.approveTransferSettings('maker',0,'change',7),e=>e.code==='SECOND_APPROVER_REQUIRED');
 }finally{
  for(const [k,v] of Object.entries(restore))if(v===undefined)delete process.env[k];else process.env[k]=v;
 }
});
test('app transfer controls preserve old policy behavior and stop only the selected sender', () => {
 const legacy={...config,enabled:true};
 delete legacy.customerEnabled;
 delete legacy.driverEnabled;
 delete legacy.merchantEnabled;
 const resolved=s.validateTransferSettings(legacy);
 assert.equal(s.transferSenderEnabled(resolved,'CUSTOMER'),true);
 const stopped=s.validateTransferSettings({...resolved,driverEnabled:false});
 assert.equal(s.transferSenderEnabled(stopped,'DRIVER'),false);
 assert.equal(s.transferSenderEnabled(stopped,'CUSTOMER'),true);
 assert.equal(s.transferSenderEnabled(stopped,'MERCHANT'),true);
 assert.equal(s.transferSenderEnabled({...stopped,enabled:false},'MERCHANT'),false);
 assert.throws(()=>s.validateTransferSettings({...resolved,merchantEnabled:'false'}));
});
