import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

export type DispatchRecoveryKey = { orderId: string; SK: string };
export type DispatchRecovery = {
  mode: 'COMPARE' | 'INDEXED';
  read: () => Promise<DispatchRecoveryKey[]>;
};

export function productionDispatchRecovery(
  db: Pick<DynamoDBDocumentClient, 'send'>,
  table: string,
  mode: string | undefined,
): DispatchRecovery | undefined {
  if (table !== 'wizz-production-DispatchJobs' ||
      (mode !== 'COMPARE' && mode !== 'INDEXED')) return;

  async function lookup(index: string, attribute: string, value: string) {
    const isRestart = index === 'DispatchRecoveryRestartState';
    const response = await db.send(new QueryCommand({
      TableName: table,
      IndexName: index,
      KeyConditionExpression: '#key = :value',
      ExpressionAttributeNames: { '#key': attribute, ...(isRestart ? { '#kind': 'kind' } : {}) },
      ExpressionAttributeValues: { ':value': value, ...(isRestart ? { ':kind': 'DISPATCH_RESTART_START' } : {}) },
      FilterExpression: isRestart ? '#kind = :kind' : undefined,
      ProjectionExpression: 'orderId, SK',
      Limit: 50,
    }), {abortSignal: AbortSignal.timeout(2000)});
    // Larger backlogs continue through the existing cursor and time budget.
    if (response.LastEvaluatedKey) throw Error('DISPATCH_RECOVERY_INDEX_LIMIT');
    return (response.Items ?? []).filter(row => isRestart || row.SK === 'METADATA');
  }

  return {
    mode,
    async read() {
      const pages = await Promise.all([
        lookup('DispatchReviewStatus340', 'status', 'searching'),
        lookup('DispatchRecoveryRestartState', 'state', 'PENDING'),
        lookup('DispatchRecoveryRestartState', 'state', 'STARTING'),
      ]);
      const references = new Map<string, DispatchRecoveryKey>();
      for (const row of pages.flat()) {
        if (typeof row.orderId !== 'string' || !row.orderId || typeof row.SK !== 'string' || !row.SK) {
          throw Error('DISPATCH_RECOVERY_INDEX_KEY_INVALID');
        }
        references.set(JSON.stringify([row.orderId, row.SK]), {orderId: row.orderId, SK: row.SK});
      }
      if (references.size > 12) throw Error('DISPATCH_RECOVERY_INDEX_LIMIT');
      const confirmed = await Promise.all([...references.values()].map(async key => {
        const {Item: row} = await db.send(new GetCommand({
          TableName: table, Key: key, ConsistentRead: true,
        }), {abortSignal: AbortSignal.timeout(2000)});
        const active = row?.SK === 'METADATA' && row.status === 'searching' &&
          Object.prototype.hasOwnProperty.call(row, 'dispatchCycle');
        const restart = row?.kind === 'DISPATCH_RESTART_START' &&
          (row.state === 'PENDING' || row.state === 'STARTING');
        return active || restart ? key : undefined;
      }));
      return confirmed.filter((entry): entry is DispatchRecoveryKey => entry !== undefined);
    },
  };
}
