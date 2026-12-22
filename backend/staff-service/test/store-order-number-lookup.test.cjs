'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PATH, route } = require('../order-management');

const query = { branchId: 'test#branch', businessDate: '2026-12-15', storeOrderNumber: '#۰٤۲٧' };
const order = {
  orderId: 'original-id', orderNumber: 'ORD1797313506576', storeId: query.branchId,
  storeOrderNumber: '0427', storeOrderBusinessDate: query.businessDate,
};

function fixture(result = order) {
  const calls = [];
  const ctx = {
    query, allowed: (_, grant) => grant === 'orders.read',
    db: { send: async ({ input }) => {
      calls.push(input);
      return { Item: calls.length === 1 ? { targetOrderId: order.orderId } : result };
    } },
  };
  const actor = { scope: { allRegions: true } };
  return { calls, ctx, actor };
}

test('authorized short lookup checks branch, date and canonical order and returns only references', async () => {
  const { calls, ctx, actor } = fixture();
  assert.deepEqual(await route(ctx, actor, 'GET', PATH), {
    success: true, orderId: order.orderId, orderNumber: order.orderNumber,
    storeOrderNumber: '0427', businessDate: query.businessDate, branchId: query.branchId,
  });
  assert.deepEqual(calls.map(call => call.Key), [
    { operationId: 'STORE_ORDER_NUMBER#test%23branch#2026-12-15#0427' },
    { PK: 'ORDER#original-id', SK: 'META' },
  ]);
  assert.ok(calls.every(call => call.ConsistentRead));
});

test('scope and date are required before reading storage', async () => {
  const { calls, ctx, actor } = fixture();
  await assert.rejects(route(ctx, { scope: { allRegions: false } }, 'GET', PATH), { status: 403 });
  await assert.rejects(route({ ...ctx, allowed: () => false }, actor, 'GET', PATH), { status: 403 });
  await assert.rejects(route({ ...ctx, query: { ...query, businessDate: '2026-02-30' } }, actor, 'GET', PATH), { status: 400 });
  assert.equal(calls.length, 0);
});

test('a dangling, mismatched, or erased lookup cannot expose order details', async () => {
  for (const result of [null, { ...order, storeId: 'another-branch' }, { ...order, isDeleted: true },
    { ...order, storeOrderBusinessDate: '2026-12-14' }, { ...order, ttlEpoch: 1 }]) {
    const { ctx, actor } = fixture(result);
    await assert.rejects(route(ctx, actor, 'GET', PATH), { status: 404 });
  }
});
