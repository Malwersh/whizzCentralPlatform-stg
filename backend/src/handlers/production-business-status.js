'use strict';

const { QueryCommand, TransactWriteCommand, DeleteCommand } = require('@aws-sdk/lib-dynamodb');

const idPattern = /^[A-Za-z0-9_-]{1,150}$/;
const states = new Set(['acceptingOrders', 'lastStatusUpdate', 'ordersPausedUntil', 'status', 'isActive',
  'onboardingComplete', 'ordersBlocked', 'platformSuspended', 'deletedAt', 'deletionRequestId']);
const actions = new Map([
  ['subscribe', true], ['subscribe_business_status', true],
  ['unsubscribe', false], ['unsubscribe_business_status', false],
]);
const table = 'wizz-production-OrderConnections';
const merchantStreamPattern = /^arn:aws:dynamodb:us-east-1:746727375268:table\/wizz-production-Merchants\/stream\/[\w.:-]+$/;
const subscriptionKey = (connectionId, businessId) => ({ connectionId: `STATUS#${businessId}#${connectionId}` });

async function readBusinessStatus(businessId) {
  const response = await fetch('https://z3u67eqlm7.execute-api.us-east-1.amazonaws.com/production/businesses/status', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ businessIds: [businessId] }), signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) throw Error('BUSINESS_STATUS_UNAVAILABLE');
  const { statuses } = await response.json();
  return Object.hasOwn(statuses ?? {}, businessId) ? statuses[businessId] : undefined;
}

function statusMessage(businessId, status) {
  return { type: 'business_status_update', data: {
    businessId, status: status.currentStatus, statusMessage: status.statusMessage,
    canAcceptOrders: status.acceptingOrders, isBusy: status.currentStatus === 'busy',
    timestamp: new Date().toISOString(),
  }};
}

async function changeBusinessSubscription({ db, send, readStatus, connectionId, scope, action, input }) {
  if (scope.role !== 'customer') return [403, 'FORBIDDEN'];
  const ids = [input.businessId, input.business_id, input.id].filter(value => value != null);
  const businessId = ids[0];
  if (typeof businessId !== 'string' || !idPattern.test(businessId) || ids.some(id => id !== businessId)) {
    return [400, 'INVALID_REALTIME_REQUEST'];
  }
  const subscribe = actions.get(action);
  const status = subscribe ? await readStatus(businessId) : undefined;
  if (subscribe && !status) return [404, 'BUSINESS_NOT_FOUND'];
  const key = subscriptionKey(connectionId, businessId);
  try {
    await db.send(new TransactWriteCommand({ TransactItems: [
      { Update: {
        TableName: table, Key: { connectionId },
        ConditionExpression: 'isActive=:active AND #scope=:scope' +
          (subscribe ? ' AND (attribute_not_exists(statusBusinessIds) OR size(statusBusinessIds)<:limit OR contains(statusBusinessIds,:id))' : ''),
        UpdateExpression: subscribe ? 'ADD statusBusinessIds :ids' : 'DELETE statusBusinessIds :ids',
        ExpressionAttributeNames: { '#scope': 'scope' },
        ExpressionAttributeValues: { ':active': true, ':scope': scope, ':ids': new Set([businessId]),
          ...(subscribe ? { ':id': businessId, ':limit': 50 } : {}) },
      } },
      subscribe ? { Put: { TableName: table, Item: { ...key, audience: 'STATUS#' + businessId,
        statusConnectionId: connectionId, ttl: scope.expiresAt } } } : { Delete: { TableName: table, Key: key } },
    ] }));
  } catch (error) {
    if (error.name !== 'TransactionCanceledException') throw error;
    return [409, 'BUSINESS_STATUS_SUBSCRIPTION_CONFLICT'];
  }
  await send(connectionId, { type: subscribe ? 'subscription_ack' : 'unsubscribe_ack',
    action: subscribe ? 'subscribe_business_status' : 'unsubscribe_business_status', businessId });
  if (status) await send(connectionId, statusMessage(businessId, status));
  return [200, 'OK'];
}

function createBusinessStatusBroadcast({ db, send, readStatus, getConnection, validScope, streamArn, now }) {
  if (!merchantStreamPattern.test(streamArn ?? '')) throw Error('BUSINESS_STATUS_STREAM_NOT_CONFIGURED');
  return async ({ Records = [] }) => {
    const changed = new Set();
    for (const record of Records) {
      if (record.eventSource !== 'aws:dynamodb' || record.eventSourceARN !== streamArn) continue;
      const id = record.dynamodb?.Keys?.businessId?.S;
      if (typeof id !== 'string' || !idPattern.test(id) || record.eventName !== 'MODIFY') continue;
      const oldImage = record.dynamodb.OldImage;
      const newImage = record.dynamodb.NewImage;
      if (oldImage && newImage && [...states].some(field => JSON.stringify(oldImage[field]) !== JSON.stringify(newImage[field]))) {
        changed.add(id);
      }
    }
    let sent = 0;
    for (const businessId of changed) {
      const status = await readStatus(businessId);
      if (!status) continue;
      let cursor;
      do {
        const page = await db.send(new QueryCommand({ TableName: table, IndexName: 'Audience',
          KeyConditionExpression: 'audience=:audience', ExpressionAttributeValues: { ':audience': 'STATUS#' + businessId },
          ExclusiveStartKey: cursor }));
        for (const { connectionId: key } of page.Items ?? []) {
          const subscription = await getConnection(key);
          if (!subscription?.statusConnectionId || subscription.ttl <= now()) continue;
          const row = await getConnection(subscription.statusConnectionId);
          if (!row?.isActive || row.scope?.role !== 'customer' || !row.statusBusinessIds?.has(businessId) ||
              !await validScope(row.scope)) continue;
          try {
            await send(row.connectionId, statusMessage(businessId, status));
            sent++;
          } catch (error) {
            if (error.name !== 'GoneException' && error.$metadata?.httpStatusCode !== 410) throw error;
            await db.send(new DeleteCommand({ TableName: table, Key: { connectionId: key } }));
          }
        }
        cursor = page.LastEvaluatedKey;
      } while (cursor);
    }
    return { sent };
  };
}

module.exports = { actions, changeBusinessSubscription, createBusinessStatusBroadcast, readBusinessStatus };
