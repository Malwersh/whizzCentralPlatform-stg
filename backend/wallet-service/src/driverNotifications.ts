import {DynamoDBDocumentClient, QueryCommand, QueryCommandInput} from '@aws-sdk/lib-dynamodb';

type Cursor = {driverId: string; eventId: string; createdAt: string};
const pageSize = 50;
const validId = (value: unknown): value is string => typeof value === 'string' &&
  /^[A-Za-z0-9][A-Za-z0-9_:#.-]{0,149}$/.test(value);
const offerTypes = new Set([
  'new_wave_offer', 'wave_offer', 'priority_order_offer',
  'financial_wave_offer_available', 'dispatch_offer_closed',
]);

export async function readDriverNotifications(
  db: Pick<DynamoDBDocumentClient, 'send'>, table: string | undefined,
  driverId: string, cursor: string | undefined,
) {
  let start: Cursor | undefined;
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length > 1200 || !/^[\w-]+$/.test(cursor)) return null;
    try {
      const key = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      if (!key || Object.keys(key).length !== 3 || key.driverId !== driverId ||
          typeof key.eventId !== 'string' || !/^[A-Za-z0-9_:#.-]{1,200}$/.test(key.eventId) ||
          typeof key.createdAt !== 'string' || !Number.isFinite(Date.parse(key.createdAt))) return null;
      start = key;
    } catch {
      return null;
    }
  }

  const query: QueryCommandInput = {
    TableName: table,
    IndexName: 'ByDriver',
    KeyConditionExpression: 'driverId = :driver',
    FilterExpression: 'attribute_not_exists(recipientApp) OR recipientApp = :app',
    ExpressionAttributeValues: {':driver': driverId, ':app': 'driver'},
    ScanIndexForward: false,
    Limit: pageSize,
    ExclusiveStartKey: start,
  };
  const result = await db.send(new QueryCommand(query));
  return {
    notifications: (result.Items ?? [])
      .filter(item => item.recipientApp === undefined || item.recipientApp === 'driver')
      .map(item => ({
        eventId: item.eventId,
        type: item.type,
        title: item.title,
        body: item.body,
        createdAt: item.createdAt,
        topupId: item.topupId,
        amount: item.amount,
        ...(item.type === 'driver_return_task_updated' && validId(item.orderId)
          ? {orderId: item.orderId} : {}),
        ...(offerTypes.has(item.type) && validId(item.offerId)
          ? {offerId: item.offerId, expiresAt: item.type === 'dispatch_offer_closed' ? undefined : item.expiresAt}
          : {}),
      })),
    nextCursor: result.LastEvaluatedKey
      ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString('base64url')
      : null,
  };
}
