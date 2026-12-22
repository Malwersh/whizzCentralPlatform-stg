'use strict';

const jobs = 'WizzDispatchJobs_staging';
const index = 'DispatchReviewStatus340';
const offers = 'WaveOffers_staging';
const offerIndex = 'WaveOfferStatus';
const pendingOfferStates = ['pending', 'financial_pending'];
const metadata = 'METADATA';
const owns = (row, field) => Object.prototype.hasOwnProperty.call(row, field);
const compare = (left, right) => {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  if (typeof left === 'string' && typeof right === 'string') return Buffer.compare(Buffer.from(left), Buffer.from(right));
  if (Buffer.isBuffer(left) && Buffer.isBuffer(right)) return Buffer.compare(left, right);
  return NaN;
};

function isRecoveryCandidate(row, now, cutoff) {
  if (row.SK !== metadata || row.status !== 'searching') return false;
  const financial = row.financialDispatch === true;
  return owns(row, 'dispatchCycle') ||
    (financial && (owns(row, 'financialRedispatch') || compare(row.financialWaveDeadline, now) <= 0 ||
      compare(row.expiresAt, now) <= 0)) ||
    (compare(row.updatedAt, cutoff) < 0 && (financial || compare(row.currentWaveNumber, row.maxWaves) < 0));
}

function keyOf(row) {
  return JSON.stringify([row.orderId, row.SK]);
}

async function readIndexKeys(db, query, accept = () => true) {
  const keys = new Map();
  let cursor;
  for (let page = 0; page < 50; page++) {
    const result = await db.query({
      ...query,
      ProjectionExpression: 'orderId, SK',
      ExclusiveStartKey: cursor,
    }).promise();
    for (const row of result.Items ?? []) {
      if (!accept(row)) continue;
      if (typeof row.orderId !== 'string' || !row.orderId || typeof row.SK !== 'string' || !row.SK) {
        throw Error('INDEXED_RECOVERY_IDENTIFIER_INVALID');
      }
      keys.set(keyOf(row), {orderId: row.orderId, SK: row.SK});
    }
    cursor = result.LastEvaluatedKey;
    if (!cursor) break;
  }
  if (cursor) throw Error('INDEXED_RECOVERY_QUERY_INCOMPLETE');
  return [...keys.values()];
}

async function readConsistentRows(db, table, keys) {
  const items = [];
  for (let start = 0; start < keys.length; start += 100) {
    let pending = keys.slice(start, start + 100);
    for (let attempt = 0; pending.length && attempt < 3; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 20 * 2 ** attempt));
      const result = await db.batchGet({
        RequestItems: {[table]: {Keys: pending, ConsistentRead: true}},
      }).promise();
      items.push(...(result.Responses?.[table] ?? []));
      pending = result.UnprocessedKeys?.[table]?.Keys ?? [];
    }
    if (pending.length) throw Error('INDEXED_RECOVERY_BATCH_INCOMPLETE');
  }
  return items;
}

async function readIndexedJobs(db, parameters) {
  if (parameters.TableName !== jobs) throw Error('INDEXED_RECOVERY_TABLE_MISMATCH');
  const keys = await readIndexKeys(db, {
    TableName: jobs, IndexName: index,
    KeyConditionExpression: '#status = :searching',
    ExpressionAttributeNames: {'#status': 'status'},
    ExpressionAttributeValues: {':searching': 'searching'},
  }, row => row.SK === metadata);
  const items = await readConsistentRows(db, jobs, keys);
  const {':now': now, ':cutoff': cutoff} = parameters.ExpressionAttributeValues;
  return {Items: items.filter(item => isRecoveryCandidate(item, now, cutoff))};
}

async function readIndexedOffers(db, parameters) {
  if (parameters.TableName !== offers) throw Error('INDEXED_RECOVERY_TABLE_MISMATCH');
  const now = parameters.ExpressionAttributeValues[':now'];
  const pages = await Promise.all(pendingOfferStates.map(status => readIndexKeys(db, {
    TableName: offers, IndexName: offerIndex,
    KeyConditionExpression: 'responseStatus = :status',
    FilterExpression: 'expiresAt < :now',
    ExpressionAttributeValues: {':status': status, ':now': now},
  })));
  // An offer can appear in both index partitions briefly during a status change.
  const keys = [...new Map(pages.flat().map(key => [keyOf(key), key])).values()];
  const items = await readConsistentRows(db, offers, keys);
  return {Items: items.filter(item =>
    pendingOfferStates.includes(item.responseStatus) && compare(item.expiresAt, now) < 0)};
}

function recoveryReader({db, scan, env = process.env, time = Date.now, log = console, source = 'job'}) {
  const forOffer = source === 'offer';
  const mode = forOffer ? env.STAGING_WAVE_OFFER_INDEXED_RECOVERY : env.STAGING_WAVE_INDEXED_RECOVERY;
  if (env.STAGE !== 'staging' || env.AWS_REGION !== 'us-east-1' ||
      env.DISPATCH_HOST_ACCOUNT_ID !== '699561669180' || env.DISPATCH_JOBS_TABLE !== jobs ||
      (forOffer && env.WAVE_OFFERS_TABLE !== offers) ||
      env.DISPATCH_FINANCIAL_HOST_MODE !== 'REQUIRED' || env.FINANCE_GENERAL_RELEASE_MODE !== 'REQUIRED' ||
      !['COMPARE', 'INDEXED'].includes(mode)) return scan;
  return async parameters => {
    const reconciliation = mode === 'INDEXED' && Math.floor(time() / 60000) % 15 === 0;
    if (reconciliation) return scan(parameters);
    let indexed;
    try {
      indexed = await (forOffer ? readIndexedOffers : readIndexedJobs)(db, parameters);
    } catch (error) {
      log.warn(JSON.stringify({event: `wave_${source}_index_fallback`, reason: error.code ?? error.name}));
      return scan(parameters);
    }
    if (mode === 'INDEXED') return indexed;
    const current = await scan(parameters);
    const legacyIds = new Set((current.Items ?? []).map(keyOf));
    const newIds = new Set(indexed.Items.map(keyOf));
    log.log(JSON.stringify({event: `wave_${source}_index_comparison`, scanCount: legacyIds.size, indexCount: newIds.size,
      missing: [...legacyIds].filter(id => !newIds.has(id)).length, extra: [...newIds].filter(id => !legacyIds.has(id)).length}));
    return current;
  };
}

module.exports = {recoveryReader, isRecoveryCandidate};
