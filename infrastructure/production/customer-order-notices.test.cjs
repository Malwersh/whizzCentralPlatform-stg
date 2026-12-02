'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {createHandler} = require('./customer-order-notices.cjs');

const event = {source:'wizz.production-customer-order-status',schemaVersion:1,orderId:'order1'};
const clock = Date.parse('2026-11-29T15:00:00Z');

function fixture({muted = false, closing = false} = {}) {
  const sent = [], stored = [], reads = [];
  const order = {orderId:'order1',userId:'customer1',userSub:'customer1',status:'picked_up',
    updatedAt:new Date(clock).toISOString()};
  const base = {app:'user',env:'production',subjectId:'customer1',ttl:clock/1000+1000};
  const devices = {
    ios:{...base,platform:'ios',token:'ios'},
    android:{...base,platform:'android',token:'android',orderTrackingVersion:1},
    merchant:{...base,app:'merchant'},
    stage:{...base,env:'staging'},
    foreign:{...base,subjectId:'other'},
  };
  const db = {async send(command) {
    const {TableName,Key,Item,IndexName} = command.input;
    if (Item) { stored.push(Item); return {}; }
    if (IndexName) {
      assert.equal(command.input.ExpressionAttributeValues[':subject'],'customer1');
      return {Items:Object.keys(devices).map(token=>({token}))};
    }
    reads.push(TableName);
    return {Item:({
      'wizz-production-Orders':order,
      'wizz-production-Customers':{userId:'customer1',notification_settings:{order_notifications:!muted}},
      'wizz-production-AccountDeletion':closing?{}:null,
      'wizz-production-PushDeviceTokens':devices[Key.token],
    })[TableName]};
  }};
  const handler = createHandler({db,now:()=>clock,messaging:async()=>({send:async data=>sent.push(data)})});
  return {handler,sent,stored,reads};
}

test('writes inbox and sends only to the current customer production devices',async()=>{
  const f=fixture();
  assert.deepEqual(await f.handler(event),{sent:2,failed:0});
  assert.equal(f.stored[0].type,'order_update');
  assert.equal(f.stored[0].driverId,'customer1');
  assert.deepEqual(f.sent.map(x=>x.token),['ios','android']);
  assert.equal(f.sent[0].apns.headers['apns-push-type'],'alert');
  assert.equal(JSON.parse(f.sent[1].data.tracking).status,'picked_up');
  assert.equal(f.sent[1].notification,undefined);
});

test('muted orders retain tracking and inbox without a visible alert',async()=>{
  const f=fixture({muted:true});
  await f.handler(event);
  assert.equal(f.sent[0].notification,undefined);
  assert.equal(f.sent[0].apns.headers['apns-push-type'],'background');
  assert.equal(f.stored.length,1);
});

test('lifecycle fence and strict internal envelope block delivery',async()=>{
  const f=fixture({closing:true});
  await assert.rejects(f.handler({...event,httpMethod:'POST'}),/INVALID_ORDER_NOTICE_EVENT/);
  assert.deepEqual(await f.handler(event),{sent:0});
  assert.equal(f.sent.length+f.stored.length,0);
});
