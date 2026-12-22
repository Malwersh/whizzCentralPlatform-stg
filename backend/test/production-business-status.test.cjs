'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { changeBusinessSubscription, createBusinessStatusBroadcast } = require('../src/handlers/production-business-status');

const streamArn = 'arn:aws:dynamodb:us-east-1:746727375268:table/wizz-production-Merchants/stream/2026-12-22T20:00:00.000';
const scope = { role: 'customer', subjectId: 'customer1', expiresAt: 100 };
const status = { currentStatus: 'busy', statusMessage: 'Busy', acceptingOrders: false, ownerId: 'private' };

test('legacy subscribe and explicit unsubscribe persist together with the connection guard', async () => {
  const writes = [], sent = [];
  const base = { db: { send: async command => writes.push(command.input.TransactItems) },
    send: async (id, message) => sent.push([id, message]), readStatus: async () => status, connectionId: 'socket=', scope };
  const change = (action, input) => changeBusinessSubscription({ ...base, action, input });
  assert.deepEqual(await change('subscribe', { businessId: 'branch1', business_id: 'branch2' }), [400, 'INVALID_REALTIME_REQUEST']);
  assert.deepEqual(await changeBusinessSubscription({ ...base, scope: { role: 'driver' }, action: 'subscribe', input: { businessId: 'branch1' } }), [403, 'FORBIDDEN']);
  assert.equal(writes.length, 0);
  assert.equal((await change('subscribe', { business_id: 'branch1' }))[0], 200);
  assert.equal(writes[0][0].Update.ExpressionAttributeValues[':limit'], 50);
  assert.equal(writes[0][1].Put.Item.audience, 'STATUS#branch1');
  assert.equal(sent[0][1].action, 'subscribe_business_status');
  assert.equal(sent[1][1].data.canAcceptOrders, false);
  assert.equal(sent[1][1].data.ownerId, undefined);
  assert.equal((await change('unsubscribe_business_status', { id: 'branch1' }))[0], 200);
  assert.deepEqual(writes[1][1].Delete.Key, { connectionId: 'STATUS#branch1#socket=' });
});

test('broadcast uses canonical status and ignores foreign streams and inactive subscriptions', async () => {
  const sent = [];
  let reads = 0;
  const broadcast = createBusinessStatusBroadcast({ streamArn, now: () => 10, validScope: async () => true,
    db: { send: async () => ({ Items: [{ connectionId: 'liveSub' }, { connectionId: 'expiredSub' }, { connectionId: 'removedSub' }] }) },
    readStatus: async () => { reads++; return status; },
    send: async (id, message) => sent.push([id, message]),
    getConnection: async id => ({
      liveSub: { statusConnectionId: 'active', ttl: 100 },
      expiredSub: { statusConnectionId: 'expired', ttl: 10 },
      removedSub: { statusConnectionId: 'removed', ttl: 100 },
      active: { isActive: true, scope, connectionId: 'active', statusBusinessIds: new Set(['branch1']) },
      removed: { isActive: true, scope, connectionId: 'removed' },
    })[id],
  });
  const record = { eventSource: 'aws:dynamodb', eventSourceARN: streamArn, eventName: 'MODIFY',
    dynamodb: { Keys: { businessId: { S: 'branch1' } },
      OldImage: { acceptingOrders: { BOOL: true } }, NewImage: { acceptingOrders: { BOOL: false } } } };
  assert.deepEqual(await broadcast({ Records: [{ ...record, eventSourceARN: streamArn.replace('746727375268', '699561669180') }] }), { sent: 0 });
  assert.deepEqual(await broadcast({ Records: [{ ...record, dynamodb: { ...record.dynamodb, NewImage: record.dynamodb.OldImage } }] }), { sent: 0 });
  assert.equal(reads, 0);
  assert.deepEqual(await broadcast({ Records: [record, record] }), { sent: 1 });
  assert.equal(reads, 1);
  assert.equal(sent[0][0], 'active');
  assert.equal(sent[0][1].data.ownerId, undefined);
});
