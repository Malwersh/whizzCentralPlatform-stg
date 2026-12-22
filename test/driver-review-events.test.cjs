const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
function fixture(failure, rows=[]){const calls=[];class PutCommand{constructor(input){this.input=input;}};class ScanCommand{constructor(input){this.input=input;}};const db={send:async c=>{if(c instanceof ScanCommand)return {Items:rows};calls.push(c.input);if(failure)throw {name:failure};}};const ctx=vm.createContext({exports:{},process:{env:{NOTIFICATIONS_TABLE:'outbox',DRIVERS_TABLE:'drivers'}},console:{warn(){}},require:name=>name==='node:crypto'?require(name):name==='@aws-sdk/client-dynamodb'?{DynamoDBClient:class{}}:name==='@aws-sdk/lib-dynamodb'?{DynamoDBDocumentClient:{from:()=>db},PutCommand,ScanCommand}:{unmarshall:row=>row}});vm.runInContext(fs.readFileSync('backend/driver-review-notifications/index.js','utf8'),ctx);return {handler:ctx.exports.createHandler(db,()=>Date.parse("2026-12-09T06:00:00Z")),calls};}
function event(old,status){return {Records:[{eventID:'event-123',eventName:'MODIFY',dynamodb:{OldImage:{driverId:'driver',status:old},NewImage:{driverId:'driver',status},SequenceNumber:'seq'}}]};}
test('approval emits durable inbox event without altering driver or wallet',async()=>{const f=fixture();await f.handler(event('PENDING_REVIEW','APPROVED'));assert.equal(f.calls.length,1);assert.equal(f.calls[0].TableName,'outbox');assert.equal(f.calls[0].Item.type,'driver_review_changed');assert.equal(f.calls[0].Item.reviewStatus,'APPROVED');assert.equal(f.calls[0].ConditionExpression,'attribute_not_exists(eventId)');});
test('ordinary profile updates and repeated approved states do not notify',async()=>{const f=fixture();await f.handler(event('APPROVED','ACTIVE'));await f.handler(event('PENDING_REVIEW','PENDING_REVIEW'));assert.equal(f.calls.length,0);});
test('rejection and suspension notify; duplicate stream delivery is safely acknowledged',async()=>{for(const status of ['REJECTED','SUSPENDED']){const f=fixture('ConditionalCheckFailedException');const r=await f.handler(event('APPROVED',status));assert.equal(r.batchItemFailures.length,0);assert.equal(f.calls[0].Item.reviewStatus,status);}});
test('failed outbox writes return the sequence number for retry',async()=>{const f=fixture('InternalServerError');const r=await f.handler(event('PENDING_REVIEW','APPROVED'));assert.equal(r.batchItemFailures[0].itemIdentifier,'seq');});

test('approval and correction of individual documents notify without account transition',async()=>{
 const f=fixture(), e=event('APPROVED','APPROVED');
 e.Records[0].dynamodb.NewImage.personalDocumentReview={
  drivingLicense:{status:'APPROVED',documentUrl:'private:licence',reviewedAt:'now'},
  nationalId:{status:'REJECTED',documentUrl:null,reviewedAt:'now'}
 };
 await f.handler(e);
 assert.deepEqual(f.calls.map(c=>c.Item.reviewStatus),['DOCUMENT_APPROVED','DOCUMENT_REJECTED']);
 assert.ok(f.calls.every(c=>c.Item.type==='driver_document_review_changed'));
 assert.equal(new Set(f.calls.map(c=>c.Item.eventId)).size,2);
 e.Records[0].dynamodb.OldImage=e.Records[0].dynamodb.NewImage;
 await f.handler(e);
 assert.equal(f.calls.length,2);
});

test('daily reminders use the reviewed document and Baghdad expiry date',async()=>{
 const row={driverId:'driver',status:'APPROVED',drivingLicenseUrl:'licence',nationalIdUrl:'replacement',
  personalDocumentReview:{
   drivingLicense:{status:'APPROVED',documentUrl:'licence',expiresAt:'2026-12-09T21:00:00Z'},
   nationalId:{status:'APPROVED',documentUrl:'old',expiresAt:'2026-12-09T21:00:00Z'}
  }};
 const f=fixture(undefined,[row]);
 const scheduled={source:'aws.events','detail-type':'Scheduled Event'};
 await f.handler(scheduled);
 await f.handler(scheduled);
 assert.equal(f.calls.length,2);
 assert.equal(f.calls[0].Item.reviewStatus,'DOCUMENT_EXPIRING');
 assert.match(f.calls[0].Item.body,/2026-12-09/);
 assert.equal(f.calls[1].Item.eventId,f.calls[0].Item.eventId);
});

test('a manual extension deadline sends its own document notice while account remains approved',async()=>{
 const f=fixture(), e=event('APPROVED','APPROVED');
 const review={status:'APPROVED',documentUrl:'licence',reviewedAt:'before'};
 e.Records[0].dynamodb.OldImage.personalDocumentReview={drivingLicense:review};
 e.Records[0].dynamodb.NewImage.personalDocumentReview={drivingLicense:{
  ...review,renewalRequestedAt:'now',renewalDeadline:'2026-12-10T21:00:00Z'
 }};
 await f.handler(e);
 assert.equal(f.calls.length,1);
 assert.equal(f.calls[0].Item.reviewStatus,'DOCUMENT_RENEWAL_REQUESTED');
 assert.match(f.calls[0].Item.body,/2026-12-10/);
});
