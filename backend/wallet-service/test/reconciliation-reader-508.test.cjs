const {test}=require('node:test'),assert=require('node:assert/strict'),{docClient,TABLES}=require('../dist/db'),{reconciliationReport}=require('../dist/reconciliation');
test('complete bounded read names coverage and never mutates sources',async()=>{const calls=[];docClient.send=async c=>{calls.push(c);assert.equal(c.constructor.name,'ScanCommand');return {Items:[]};};const r=await reconciliationReport();assert.equal(r.complete,true);assert.equal(r.coverage.wallets.status,'COMPLETE');assert.equal(calls.length,3);});
test('unavailable source is explicit and cannot produce partial matching balances',async()=>{docClient.send=async c=>{if(c.input.TableName===TABLES.LEDGER)throw Error('private error');return {Items:[]};};const r=await reconciliationReport();assert.equal(r.complete,false);assert.equal(r.coverage.ledger.status,'SOURCE_UNAVAILABLE');assert.deepEqual(r.wallets,[]);assert.equal(JSON.stringify(r).includes('private error'),false);});
test('size-bound exhaustion remains incomplete despite successful pages',async()=>{docClient.send=async c=>({Items:[],...(c.input.TableName===TABLES.HOLDS?{LastEvaluatedKey:{holdId:'next'}}:{})});const r=await reconciliationReport();assert.equal(r.complete,false);assert.equal(r.coverage.holds.status,'SIZE_LIMIT');assert.deepEqual(r.wallets,[]);});
test('unavailable payout evidence blocks the entire reconciliation result',async()=>{docClient.send=async c=>{if(c.constructor.name==='GetCommand')throw Error('private payout error');return {Items:c.input.TableName===TABLES.WALLETS?[{sk:'META',walletId:'WALLET#DRIVER#d',ownerType:'DRIVER',ownerId:'d',driverPayoutActiveId:'p'}]:[]};};const r=await reconciliationReport();assert.equal(r.complete,false);assert.equal(r.coverage.payouts.status,'SOURCE_UNAVAILABLE');assert.deepEqual(r.wallets,[]);});
test('late successful response cannot certify completion after deadline',async()=>{const original=Date.now;let now=original();Date.now=()=>now;try{docClient.send=async(c,options)=>{assert.ok(options.abortSignal);now+=21000;return {Items:[]};};const r=await reconciliationReport();assert.equal(r.complete,false);assert.equal(r.coverage.wallets.status,'TIME_LIMIT');assert.deepEqual(r.wallets,[]);}finally{Date.now=original;}});

test('production reads payout evidence only from the production merchant platform', async () => {
  const {reconciliationSources}=require('../dist/reconciliation');
  const {environment}=require('../../../infrastructure/production/wallet-receipt-runtime.json');
  const env={...environment,AWS_REGION:'us-east-1'};
  assert.deepEqual(reconciliationSources(env),{
    wallets:'wizz-production-Wallets',holds:'wizz-production-Holds',
    ledger:'wizz-production-LedgerEntries',payouts:'wizz-production-MerchantPlatform',
  });
  assert.throws(()=>reconciliationSources({...env,MERCHANT_PLATFORM_TABLE:'staging-MerchantPlatform'}),
    /WALLET_RECONCILIATION_BINDING_NOT_CONFIGURED/);
});
