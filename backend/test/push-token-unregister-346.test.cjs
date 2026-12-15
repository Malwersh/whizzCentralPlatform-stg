const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
function fixture(item, env = {STAGE:'staging',PUSH_TOKENS_TABLE:'WizzCentral_PushDeviceTokens_staging'}, pool) {
 const reads = [], writes = [];
 const names = ['GetCommand','DeleteCommand','PutCommand','TransactWriteCommand'];
 const commands = Object.fromEntries(names.map(n => [n, {[n]: class {
  constructor(input) {this.input = input;}
 }}[n]]));
 let changed = false, foreignBranch = false;
 const db = {async send(command) {
  if (command instanceof commands.GetCommand) {reads.push(command.input); return {Item:item};}
  writes.push(command.input);
  if (foreignBranch && command.input.TransactItems?.length===4) {
   throw Object.assign(Error('scope'),{name:'TransactionCanceledException',
    CancellationReasons:[{Code:'None'},{Code:'None'},{Code:'ConditionalCheckFailed'},{Code:'None'}]});
  }
  if (changed && command instanceof commands.DeleteCommand) throw Object.assign(Error('race'), {name:'ConditionalCheckFailedException'});
  return {};
 }};
 const module = {exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/handlers/push-tokens.js'),'utf8'), {
  module, exports:module.exports, Buffer, process:{env}, console:{error(){}},
  require(name) {
   if (name==='node:crypto') return require(name);
   if (name.includes('lib-dynamodb')) return {...commands,DynamoDBDocumentClient:{from:()=>db}};
   if (name.includes('client-dynamodb')) return {DynamoDBClient:class{}};
   if (name.includes('jwt-multi')) return {verifyJwtMulti:async()=>({payload:{sub:'owner'},pool})};
   if (name.endsWith('notification-provider-bindings')) return require('../src/utils/notification-provider-bindings');
   if (name.endsWith('/http')) return require('../src/utils/http');
   throw Error(name);
  }
 });
 const event = body => ({httpMethod:'POST',body:JSON.stringify(body)});
 return {
  reads, writes, race:()=>changed=true, rejectBranch:()=>foreignBranch=true,
  run:(body={})=>module.exports.unregister(event({token:'device',app:'driver',...body})),
  register: body=>module.exports.register(event({token:'device',platform:'ios',...body}))
 };
}
test('unregister atomically pins both owner and app, including an idempotent missing device',async()=>{for(const item of [undefined,{subjectId:'owner',app:'driver'}]){const f=fixture(item);assert.equal((await f.run()).statusCode,200);assert.match(f.writes[0].ConditionExpression,/#subject = :subject AND #app = :app/);assert.equal(f.writes[0].ExpressionAttributeValues[':subject'],'owner');}});
test('foreign app or owner cannot unregister another device',async()=>{for(const item of [{subjectId:'other',app:'driver'},{subjectId:'owner',app:'merchant'}]){const f=fixture(item);assert.equal((await f.run()).statusCode,403);assert.equal(f.writes.length,0);}});
test('ownership change after read is denied without pretending success',async()=>{const f=fixture({subjectId:'owner',app:'driver'});f.race();assert.equal((await f.run()).statusCode,403);});

const production = {STAGE:'production',AWS_REGION:'us-east-1',PUSH_TOKENS_TABLE:'wizz-production-PushDeviceTokens'};
test('production registration fences the current merchant and its branch in the same transaction',async()=>{
 const f=fixture(undefined,production,'merchants');
 assert.equal((await f.register({app:'merchant',businessId:'branch1'})).statusCode,200);
 const [owner,branch,merchant,item]=f.writes[0].TransactItems;
 assert.equal(owner.ConditionCheck.Key.pk,'ACCOUNT_LIFECYCLE#MERCHANT#owner');
 assert.equal(branch.ConditionCheck.Key.pk,'BUSINESS_LIFECYCLE#MERCHANT#branch1');
 assert.equal(merchant.ConditionCheck.TableName,'wizz-production-Merchants');
 assert.match(merchant.ConditionCheck.ConditionExpression,/ownerId = :subject/);
 assert.equal(item.Put.TableName,production.PUSH_TOKENS_TABLE);
 assert.equal(item.Put.Item.env,'production');
 assert.match(item.Put.ConditionExpression,/#subject = :subject AND #app = :app/);
});

test('wrong pool, non-production table and oversized token cause no production writes',async()=>{
 const otherPool=fixture(undefined,production,'users');
 assert.equal((await otherPool.run()).statusCode,403);
 assert.equal((await otherPool.register({app:'driver'})).statusCode,403);
 assert.equal(otherPool.reads.length,0);
 assert.equal(otherPool.writes.length,0);
 const wrongTable=fixture(undefined,{...production,PUSH_TOKENS_TABLE:'WizzCentral_PushDeviceTokens_staging'},'drivers');
 assert.equal((await wrongTable.register({app:'driver'})).statusCode,500);
 assert.equal(wrongTable.writes.length,0);
 const correct=fixture(undefined,production,'drivers');
 assert.equal((await correct.register({app:'driver',token:'x'.repeat(2049)})).statusCode,400);
 assert.equal(correct.writes.length,0);
});


test('personal registration cannot write a branch-device registry key',async()=>{
 const f=fixture(undefined,{STAGE:'staging',PUSH_TOKENS_TABLE:'WizzCentral_PushDeviceTokens_staging'},'merchants');
 assert.equal((await f.register({app:'merchant',token:'BRANCH_DEVICE#device1'})).statusCode,400);
 assert.equal(f.writes.length,0);
});

test('Staging personal registration pins owner and branch in the write transaction', async()=>{
 const f=fixture(undefined,{STAGE:'staging',PUSH_TOKENS_TABLE:'WizzCentral_PushDeviceTokens_staging'},'merchants');
 assert.equal((await f.register({app:'merchant',businessId:'branch1'})).statusCode,200);
 const [,,scope,registration]=f.writes[0].TransactItems;
 assert.equal(scope.ConditionCheck.TableName,'WhizzMerchants_Businesses');
 assert.match(scope.ConditionCheck.ConditionExpression,/ownerId = :subject AND cognitoUserId = :subject/);
 assert.equal(registration.Put.Item.env,'staging');
});


test('versioned logout cannot remove a later registration for the same token and subject',async()=>{
 const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 const f=fixture({subjectId:'owner',app:'driver',registrationId:id});
 f.race();
 assert.equal((await f.run({registrationId:id})).statusCode,403);
 assert.match(f.writes[1].ConditionExpression,/registrationId = :registrationId/);
 assert.equal(f.writes[1].ExpressionAttributeValues[':registrationId'],id);
});


test('the Staging token registry does not bind to the Production token table',async()=>{
 const f=fixture(undefined,{STAGE:'staging',PUSH_TOKENS_TABLE:'wizz-production-PushDeviceTokens'},'merchants');
 assert.equal((await f.register({app:'merchant'})).statusCode,500);
 assert.equal(f.writes.length,0);
});


test('older Staging staff clients keep personal delivery without acquiring an unverified branch scope',async()=>{
 const f=fixture(undefined,{STAGE:'staging',PUSH_TOKENS_TABLE:'WizzCentral_PushDeviceTokens_staging'},'merchants');
 f.rejectBranch();
 const response=await f.register({app:'merchant',businessId:'foreign'});
 assert.equal(response.statusCode,200);
 assert.equal(JSON.parse(response.body).businessId,null);
 const [account,put]=f.writes[1].TransactItems;
 assert.equal(account.ConditionCheck.Key.pk,'ACCOUNT_LIFECYCLE#MERCHANT#owner');
 assert.equal(put.Put.Item.businessId,undefined);
});


test('logout and a delayed registration address the same indexed-out revocation fence',async()=>{
 const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 const stage={STAGE:'staging',PUSH_TOKENS_TABLE:'WizzCentral_PushDeviceTokens_staging'};
 const loggedOut=fixture(undefined,stage,'drivers');
 assert.equal((await loggedOut.run({registrationId:id})).statusCode,200);
 const reg=fixture(undefined,stage,'drivers');
 assert.equal((await reg.register({app:'driver',registrationId:id})).statusCode,200);
 const [,fence]=reg.writes[0].TransactItems;
 assert.equal(fence.ConditionCheck.Key.token,loggedOut.writes[0].TransactItems[0].Put.Item.token);
 assert.match(fence.ConditionCheck.ConditionExpression,/attribute_not_exists/);
 assert.equal(loggedOut.writes[0].TransactItems[0].Put.Item.subjectId,undefined);
});
