'use strict';

const FAVORITES_INDEX = 'businessId-userId-index';
const excludedFromValue = new Set([
  'cancelled', 'canceled', 'canceled_by_user', 'canceled_by_store',
  'canceled_by_system', 'expired', 'rejected', 'returned',
]);

function parseAnalyticsPeriod(query) {
  const parse = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return NaN;
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
  };
  const { from, to } = query;
  const first = parse(from);
  const end = parse(to);
  if (!(first < end) || end - first > 366 * 24 * 60 * 60 * 1000) return null;
  return { from, to };
}

function orderValueIqd(row) {
  const value = number => {
    if (typeof number !== 'number' && (typeof number !== 'string' || !number.trim())) return undefined;
    const parsed = Number(number);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  };
  const minor = value(row.pricing?.total);
  return value(row.totalAmount) ?? value(row.total) ??
    (minor === undefined ? value(row.amount) ?? 0 : minor / 1000);
}

function customerKey(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  return id.toLowerCase() === 'unknown' ? '' : id;
}

async function readPages(query, input, visit) {
  let cursor;
  do {
    const { Items, LastEvaluatedKey } = await query({ ...input, ExclusiveStartKey: cursor });
    for (const item of Items ?? []) visit(item);
    cursor = LastEvaluatedKey;
  } while (cursor);
}

async function readMerchantAnalytics({ query, ordersTable, favoritesTable, businessId, period, indexByStore = false }) {
  const partition = indexByStore ? 'storeId' : 'businessId';
  const customers = new Set();
  const favorites = new Set();
  let orderCount = 0;
  let orderValue = 0;
  await Promise.all([
    readPages(query, {
      TableName: ordersTable,
      IndexName: indexByStore ? 'GSI_StoreId' : 'GSI_BusinessId',
      KeyConditionExpression: partition + ' = :business AND createdAt BETWEEN :from AND :to',
      ProjectionExpression: 'PK, SK, orderId, businessId, storeId, createdAt, customerId, userId, #status, orderStatus, totalAmount, #total, pricing.#total, amount, isDeleted, deletedAt, deletionRequestId',
      ExpressionAttributeNames: { '#status': 'status', '#total': 'total' },
      ExpressionAttributeValues: { ':business': businessId, ':from': period.from, ':to': period.to },
    }, row => {
      if (row[partition] !== businessId ||
          (row.businessId && row.businessId !== businessId) ||
          (row.storeId && row.storeId !== businessId) ||
          row.SK !== 'META' || !row.orderId || row.PK !== 'ORDER#' + row.orderId ||
          row.createdAt < period.from || row.createdAt >= period.to ||
          row.isDeleted || row.deletedAt || row.deletionRequestId) return;
      orderCount++;
      const customer = customerKey(row.customerId) || customerKey(row.userId);
      if (customer) customers.add(customer);
      const status = String(row.status || row.orderStatus || '').trim().toLowerCase();
      if (!excludedFromValue.has(status)) orderValue += orderValueIqd(row);
    }),
    readPages(query, {
      TableName: favoritesTable,
      IndexName: FAVORITES_INDEX,
      KeyConditionExpression: 'businessId = :business',
      ProjectionExpression: 'businessId, userId',
      ExpressionAttributeValues: { ':business': businessId },
    }, row => {
      const customer = customerKey(row.userId);
      if (row.businessId === businessId && customer) favorites.add(customer);
    }),
  ]);
  return { orderCount, orderingCustomerCount: customers.size, orderValueIqd: orderValue, favoriteCustomerCount: favorites.size };
}

module.exports = { FAVORITES_INDEX, parseAnalyticsPeriod, readMerchantAnalytics };
