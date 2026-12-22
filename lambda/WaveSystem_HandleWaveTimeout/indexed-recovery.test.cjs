'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {recoveryReader, isRecoveryCandidate} = require('./indexed-recovery');

const jobs = 'WizzDispatchJobs_staging';
const env = {
  STAGE: 'staging', AWS_REGION: 'us-east-1', DISPATCH_HOST_ACCOUNT_ID: '699561669180',
  DISPATCH_JOBS_TABLE: jobs, DISPATCH_FINANCIAL_HOST_MODE: 'REQUIRED', FINANCE_GENERAL_RELEASE_MODE: 'REQUIRED',
  STAGING_WAVE_INDEXED_RECOVERY: 'INDEXED',
};
const now = '2026-12-02T10:01:00.000Z';
const cutoff = '2026-12-02T09:59:30.000Z';
const parameters = {TableName: jobs, ExpressionAttributeValues: {':now': now, ':cutoff': cutoff}};
const row = (orderId, extras) => ({orderId, SK: 'METADATA', status: 'searching', ...extras});
const quiet = {log() {}, warn() {}};
const time = () => Date.parse(now);
const response = value => ({promise: async () => value});

test('keeps legacy repeat, durable release and deadline rules across older record shapes', () => {
  const included = [
    row('pinned', {dispatchCycle: null}),
    row('restart', {financialDispatch: true, financialRedispatch: {}}),
    row('deadline', {financialDispatch: true, expiresAt: now}),
    row('aged', {updatedAt: '2026-12-02T09:59:29.000Z', currentWaveNumber: 1, maxWaves: 4}),
    row('financial-aged', {updatedAt: '2026-12-02T09:59:29.000Z', financialDispatch: true}),
  ];
  const excluded = [
    row('accepted', {dispatchCycle: {}, status: 'assigned'}),
    row('stale-offer', {dispatchCycle: {}, SK: 'FINANCIAL_WAVE#1'}),
    row('same-cutoff', {updatedAt: cutoff, currentWaveNumber: 1, maxWaves: 4}),
    row('exhausted', {updatedAt: '2026-12-02T09:59:29.000Z', currentWaveNumber: 4, maxWaves: 4}),
    row('legacy-numeric-expiry', {financialDispatch: true, expiresAt: Date.parse(now)}),
    row('undated', {financialDispatch: true}),
  ];
  assert(included.every(record => isRecoveryCandidate(record, now, cutoff)));
  assert(excluded.every(record => !isRecoveryCandidate(record, now, cutoff)));
});

test('follows index pages and strongly rechecks a driver acceptance after the index read', async () => {
  const pending = row('eligible', {dispatchCycle: {}});
  const driverAccepted = row('accepted', {dispatchCycle: {}, status: 'assigned'});
  let queries = 0;
  let batches = 0;
  const db = {
    query(input) {
      assert.equal(input.IndexName, 'DispatchReviewStatus340');
      assert.equal(input.ExpressionAttributeValues[':searching'], 'searching');
      if (queries++ === 0) return response({Items: [pending], LastEvaluatedKey: {orderId: 'eligible'}});
      assert.deepEqual(input.ExclusiveStartKey, {orderId: 'eligible'});
      return response({Items: [pending, driverAccepted, {orderId: 'offer', SK: 'OFFER'}]});
    },
    batchGet({RequestItems}) {
      const request = RequestItems[jobs];
      assert.equal(request.ConsistentRead, true);
      if (batches++ === 0) {
        assert.deepEqual(request.Keys.map(key => key.orderId), ['eligible', 'accepted']);
        return response({Responses: {[jobs]: [driverAccepted]}, UnprocessedKeys: {[jobs]: {Keys: [request.Keys[0]]}}});
      }
      assert.deepEqual(request.Keys.map(key => key.orderId), ['eligible']);
      return response({Responses: {[jobs]: [pending]}});
    },
  };
  const select = recoveryReader({db, scan: () => assert.fail('unexpected reconciliation scan'), env, time, log: quiet});
  assert.deepEqual((await select(parameters)).Items, [pending]);
  assert.equal(batches, 2);
});

test('shadow compares selectors and preserves the original outcome when the index is behind', async () => {
  const records = [row('from-scan', {dispatchCycle: {}})];
  const reports = [];
  const select = recoveryReader({
    db: {query: () => response({Items: []})}, env: {...env, STAGING_WAVE_INDEXED_RECOVERY: 'COMPARE'},
    scan: async () => ({Items: records}), log: {log: line => reports.push(JSON.parse(line))}, time,
  });
  assert.deepEqual((await select(parameters)).Items, records);
  assert.equal(reports[0].missing, 1);
});

test('uses the original reader on failures, regular reconciliation and other stages', async () => {
  const result = {Items: [row('scan', {dispatchCycle: {}})]};
  let failures = 0;
  const db = {query: () => ({promise: async () => { throw Error('test'); }})};
  const scan = async () => result;
  const log = {warn: () => failures++};
  assert.equal(await recoveryReader({db, scan, env, time, log})(parameters), result);
  assert.equal(failures, 1);
  assert.equal(await recoveryReader({db: {}, scan, env, time: () => Date.parse('2026-12-02T10:15:00Z')})(parameters), result);
  assert.equal(recoveryReader({db: {}, scan, env: {...env, STAGE: 'production'}, time}), scan);
});

test('offer query preserves mixed legacy expiry formats and rechecks a concurrent acceptance', async () => {
  const table = 'WaveOffers_staging';
  const offer = (orderId, SK, responseStatus, expiresAt) => ({orderId, SK, responseStatus, expiresAt});
  const past = '2026-12-02T09:55:00.000Z';
  const due = offer('current', 'OFFER#one', 'pending', past);
  const future = offer('current', 'OFFER#two', 'financial_pending', '2026-12-02T10:03:00.000Z');
  const numeric = offer('legacy', 'OFFER#three', 'pending', 123);
  const missing = offer('legacy', 'OFFER#four', 'pending');
  const accepted = offer('current', 'OFFER#five', 'financial_accepted', past);
  const queries = [];
  const db = {
    query(input) {
      assert.equal(input.TableName, table);
      assert.equal(input.IndexName, 'WaveOfferStatus');
      assert.equal(input.FilterExpression, 'expiresAt < :now');
      queries.push(input.ExpressionAttributeValues[':status']);
      return response({Items: queries.length === 1 ? [due, numeric, missing, accepted] : [due, future]});
    },
    batchGet({RequestItems}) {
      assert.equal(RequestItems[table].ConsistentRead, true);
      assert.equal(RequestItems[table].Keys.length, 5);
      return response({Responses: {[table]: [due, numeric, missing, accepted, future]}});
    },
  };
  const select = recoveryReader({db, scan: () => assert.fail('unexpected scan'), source: 'offer', time, log: quiet,
    env: {...env, WAVE_OFFERS_TABLE: table, STAGING_WAVE_OFFER_INDEXED_RECOVERY: 'INDEXED'}});
  assert.deepEqual((await select({TableName: table, ExpressionAttributeValues: {':now': now}})).Items, [due]);
  assert.deepEqual(queries, ['pending', 'financial_pending']);
});
