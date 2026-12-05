const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseAnalyticsPeriod, readMerchantAnalytics } = require('../../shared/merchant-analytics.cjs');

const from = '2026-12-04T21:00:00.000Z';
const to = '2026-12-05T21:00:00.000Z';

test('analytics period requires canonical UTC and validates date and duration', () => {
  assert.deepEqual(parseAnalyticsPeriod({ from, to }), { from, to });
  assert.equal(parseAnalyticsPeriod({ from: to, to }), null);
  assert.equal(parseAnalyticsPeriod({ from: '2026-11-31T21:00:00.000Z', to }), null);
  assert.equal(parseAnalyticsPeriod({ from: '2025-11-01T21:00:00.000Z', to }), null);
});

for (const indexByStore of [true, false]) {
  test(`analytics aggregates all pages for ${indexByStore ? 'staging' : 'production'}`, async () => {
    const calls = [];
    const row = (id, fields = {}) => ({
      PK: 'ORDER#' + id, SK: 'META', orderId: id, storeId: 'toast',
      ...(!indexByStore && { businessId: 'toast' }),
      createdAt: from, status: 'delivered', userId: 'customer-1', ...fields,
    });
    const query = async input => {
      calls.push(input);
      if (input.TableName === 'orders') {
        if (input.ExclusiveStartKey) {
          return { Items: [
            row('c', { userId: 'customer-2', status: 'expired', totalAmount: 8000 }),
            row('d', { createdAt: to, totalAmount: 9000 }),
            row('e', { storeId: 'foreign', totalAmount: 1200 }),
            row('f', { isDeleted: true, totalAmount: 2000 }),
          ] };
        }
        return { Items: [
          row('a', { totalAmount: '6000' }),
          row('b', { status: 'confirmed', pricing: { total: 8000000 } }),
        ], LastEvaluatedKey: { orderId: 'b' } };
      }
      if (input.ExclusiveStartKey) return { Items: [
        { businessId: 'toast', userId: 'customer-1' },
        { businessId: 'toast', userId: 'customer-3' },
        { businessId: 'foreign', userId: 'customer-4' },
      ] };
      return { Items: [{ businessId: 'toast', userId: 'customer-1' }], LastEvaluatedKey: { favoriteId: 'old' } };
    };
    assert.deepEqual(await readMerchantAnalytics({
      query, ordersTable: 'orders', favoritesTable: 'favorites',
      businessId: 'toast', indexByStore, period: { from, to },
    }), {
      orderCount: 3, orderingCustomerCount: 2, orderValueIqd: 14000, favoriteCustomerCount: 2,
    });
    assert.equal(calls.length, 4);
    assert.equal(calls[0].IndexName, indexByStore ? 'GSI_StoreId' : 'GSI_BusinessId');
    assert.equal(calls[1].IndexName, 'businessId-userId-index');
  });
}
