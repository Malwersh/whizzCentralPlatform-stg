'use strict';

const { GetCommand, TransactWriteCommand } = require('@aws-sdk/lib-dynamodb');
const { randomUUID } = require('node:crypto');
const { allowed } = require('./catalog');

const key = { pk: 'HOME_DISCOVERY', sk: 'RECOMMENDATIONS#CURRENT' };
const supported = ['value', 'new', 'deals',
  ...(process.env.RECOMMENDATION_RETURN_STATS_ENABLED === 'true' && process.env.STAFF_TABLE === 'staging-PlatformStaff'
    ? ['popular', 'trending', 'picked'] : []),
];
const defaults = {
  enabled: false, branches: [], sections: ['value'],
  maxValueIqd: 6000, weights: [30, 25, 15, 15, 10, 5],
};
const error = (message, status = 400) => Object.assign(new Error(message), { status });

function validate(policy) {
  if (!policy || typeof policy.enabled !== 'boolean' ||
      !Array.isArray(policy.branches) || policy.branches.length > 30 ||
      new Set(policy.branches).size !== policy.branches.length ||
      policy.branches.some(branch => typeof branch !== 'string' || !/^[-a-zA-Z0-9_]{1,128}$/.test(branch)) ||
      (policy.enabled && (!policy.branches.length || !policy.sections?.length)) ||
      !Array.isArray(policy.sections) || new Set(policy.sections).size !== policy.sections.length ||
      policy.sections.some(section => !supported.includes(section)) ||
      !Number.isSafeInteger(policy.maxValueIqd) || policy.maxValueIqd < 1 || policy.maxValueIqd > 10000000 ||
      !Array.isArray(policy.weights) || policy.weights.length !== 6 ||
      policy.weights.some(weight => !Number.isSafeInteger(weight) || weight < 0 || weight > 100) ||
      policy.weights.reduce((a, b) => a + b, 0) !== 100) {
    throw error('Invalid recommendation policy.');
  }
  const { enabled, branches, sections, maxValueIqd, weights } = policy;
  return { enabled, branches, sections, maxValueIqd, weights };
}

async function route(ctx, actor, method, path, input) {
  if (actor.scope?.allRegions !== true || !allowed(actor, 'promotions.read')) {
    throw error('Global promotions permission required.', 403);
  }
  if (path === '/staff/home-layout/recommendations/analytics') {
    if (method !== 'GET') throw error('Unknown recommendation operation.', 404);
    return require('./recommendation-analytics').readMetrics(ctx,input);
  }
  const permissions = { edit: allowed(actor, 'promotions.edit'), publish: allowed(actor, 'promotions.approve') };
  const { Item: saved } = await ctx.db.send(new GetCommand({
    TableName: ctx.table, Key: key, ConsistentRead: true,
  }));
  const current = saved || { ...key, version: 0, draft: defaults, history: [] };
  const { draft, history, version, published } = current;
  if (method === 'GET') return { draft, history, version, published, permissions, supported };
  const action = path.split('/').pop();
  if (method !== 'POST' || !['draft', 'publish', 'stop', 'restore'].includes(action)) {
    throw error('Unknown recommendation operation.', 404);
  }
  if (!permissions[action === 'draft' ? 'edit' : 'publish']) throw error('Permission required.', 403);
  if (input.baseVersion !== version) throw error('Policy changed. Reload.', 409);

  const next = { ...current, version: version + 1, updatedAt: new Date().toISOString() };
  if (action === 'draft') {
    next.draft = validate(input.draft);
  } else {
    const restored = history.find(entry => entry.revision === input.revision);
    const policy = action === 'stop' ? { ...(published?.policy || defaults), enabled: false } :
      validate(action === 'restore' ? restored?.policy : draft);
    next.published = { revision: next.version, policy, publishedAt: next.updatedAt };
    next.history = [...history, ...(published ? [published] : [])].slice(-10);
  }
  try {
    await ctx.db.send(new TransactWriteCommand({
      TransactItems: [
        ctx.guard(actor),
        { Put: {
          TableName: ctx.table, Item: next,
          ConditionExpression: saved ? '#version = :version' : 'attribute_not_exists(pk)',
          ...(saved ? { ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: { ':version': version } } : {}),
        } },
        ctx.audit(actor.employeeId, 'RECOMMENDATIONS_' + action.toUpperCase(), current, next, randomUUID()),
      ],
    }));
  } catch (cause) {
    if (cause.name === 'TransactionCanceledException') throw error('Policy or permissions changed. Reload.', 409);
    throw cause;
  }
  return { saved: true, version: next.version };
}

module.exports = { route, validate };
