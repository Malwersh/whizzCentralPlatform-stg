'use strict';

const { GetCommand, QueryCommand, TransactWriteCommand } = require('@aws-sdk/lib-dynamodb');
const { allowed } = require('./catalog');
const { digest } = require('./campaign-version');
const { randomUUID } = require('node:crypto');
const { decodeImage, validImageMetadata } = require('./home-slide-contract');
const seeds = require('./offer-template-seeds');

const partition = 'OFFER_TEMPLATE_CATALOG';
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const kinds = new Set(['percentage', 'fixed', 'buyGet', 'gift', 'mealBundle', 'cappedUnit', 'delivery']);
const goals = new Set(['acquisition', 'sales', 'delivery']);
const selectionFields = new Set(['items', 'categories', 'giftItem', 'bundleItems']);
const limits = {
  value: [1, 1000000000],
  minimumOrder: [0, 1000000000],
  discountCap: [1, 1000000000],
  customerUses: [1, 1000000],
  repetitions: [1, 1000000],
  buyQuantity: [1, 1000],
  freeQuantity: [1, 1000],
  bundlePrice: [1, 1000000000],
  startMinute: [0, 1439],
  endMinute: [0, 1439],
};
const audiences = new Set(['all', 'firstOrder', 'lapsed_v1', 'frequent_v1']);
const templateKey = id => ({ pk: partition, sk: 'TEMPLATE#' + id });
const versionKey = (id, version) => ({ pk: 'OFFER_TEMPLATE#' + id, sk: 'VERSION#' + version });
const requestKey = (actor, id) => ({ pk: 'OFFER_TEMPLATE_REQUEST#' + actor, sk: id });
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = value => typeof value === 'string' && idPattern.test(value);
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const integerIn = (value, [min, max]) => Number.isSafeInteger(value) && value >= min && value <= max;
const own = (object, key) => Object.hasOwn(object, key);

function validValue(field, value, kind) {
  if (own(limits, field)) {
    const range = field === 'value' && kind === 'percentage' ? [1, 100] : limits[field];
    return integerIn(value, range);
  }
  if (field === 'audience') return audiences.has(value);
  if (field === 'privateCodeRequired') return typeof value === 'boolean';
  if (field === 'days') {
    return Array.isArray(value) && value.length >= 1 && value.length <= 7 &&
      value.every(day => integerIn(day, [1, 7])) && new Set(value).size === value.length;
  }
  return false;
}

function validateDefinition(value) {
  const keys = ['title', 'description', 'goalId', 'benefitKind', 'fields', 'legacyKey', 'coverKey'];
  if (!record(value) || Object.keys(value).some(key => !keys.includes(key)) ||
      !text(value.title, 150) || !text(value.description, 600) || !goals.has(value.goalId) ||
      !kinds.has(value.benefitKind) || !record(value.fields) ||
      (own(value, 'coverKey') && !text(value.coverKey, 150)) ||
      (own(value, 'legacyKey') && !validId(value.legacyKey))) fail('TEMPLATE_DEFINITION_INVALID');

  for (const [field, policy] of Object.entries(value.fields)) {
    if (!record(policy)) fail('TEMPLATE_FIELD_INVALID');
    if (selectionFields.has(field)) {
      if (policy.mode !== 'requiredSelection' || Object.keys(policy).length !== 1) fail('TEMPLATE_FIELD_INVALID');
      continue;
    }
    if (!['fixed', 'editable', 'bounded'].includes(policy.mode) ||
        Object.keys(policy).some(key => !['mode', 'default', 'min', 'max'].includes(key)) ||
        !own(policy, 'default') || !validValue(field, policy.default, value.benefitKind)) fail('TEMPLATE_FIELD_INVALID');
    if (policy.mode === 'bounded') {
      if (!own(limits, field) || !own(policy, 'min') || !own(policy, 'max') ||
          !validValue(field, policy.min, value.benefitKind) || !validValue(field, policy.max, value.benefitKind) ||
          !integerIn(policy.default, [policy.min, policy.max])) fail('TEMPLATE_BOUNDS_INVALID');
    } else if (own(policy, 'min') || own(policy, 'max')) {
      fail('TEMPLATE_BOUNDS_INVALID');
    }
  }
  return { ...value, schemaVersion: 1 };
}

function validCoverKey(templateId, key) {
  return typeof key === 'string' && key.startsWith(`offer-template-covers/${templateId}/`) &&
    /^[a-f0-9-]{36}\.jpg$/.test(key.split('/').at(-1)) && key.split('/').length === 3;
}

async function coverUrl(ctx, templateId, definition) {
  const key = definition?.coverKey;
  if (!ctx.assets || !validCoverKey(templateId, key)) return undefined;
  return ctx.assets.url(key).catch(() => undefined);
}

const publicDefinition = ({ schemaVersion, ...value }) => value;
const put = (table, Item, previous) => ({ Put: previous ? {
  TableName: table, Item, ConditionExpression: 'revision = :revision',
  ExpressionAttributeValues: { ':revision': previous.revision },
} : { TableName: table, Item, ConditionExpression: 'attribute_not_exists(pk)' } });

function requireGlobal(actor, permission) {
  if (actor.scope?.allRegions !== true || !allowed(actor, permission)) fail('PERMISSION_REQUIRED', 403);
}

async function seed(ctx, actor, input, get) {
  requireGlobal(actor, 'promotions.create');
  if (!ctx.enrolled) fail('ENROLLMENT_REQUIRED', 403);
  if (!validId(input.requestId) || input.requestId.length > 55 ||
      !text(input.reason, 240) || Object.keys(input).some(key =>
        !['view', 'action', 'requestId', 'reason'].includes(key))) {
    fail('TEMPLATE_REQUEST_INVALID');
  }
  const definitions = seeds.map(validateDefinition);
  const created = [];
  const existing = [];
  for (const draft of definitions) {
    const templateId = 'legacy-' + draft.legacyKey;
    const key = templateKey(templateId);
    if (await get(key)) {
      existing.push(templateId);
      continue;
    }
    const updatedAt = new Date().toISOString();
    const item = { ...key, templateId, revision: 1, state: 'draft', publishedVersion: 0, draft, updatedAt };
    try {
      await ctx.db.send(new TransactWriteCommand({ TransactItems: [
        ctx.guard(actor),
        put(ctx.catalogTable, item),
        ctx.audit(actor.employeeId, 'OFFER_TEMPLATE_SEED', null,
          { templateId, revision: 1, reason: input.reason.trim() }, input.requestId + '-' + draft.legacyKey),
      ] }));
      created.push(templateId);
    } catch (error) {
      if (error.name !== 'TransactionCanceledException' || !await get(key)) throw error;
      existing.push(templateId);
    }
  }
  return { created, existing };
}

function publicationPolicy(env) {
  if (env.OFFER_TEMPLATE_PUBLICATION_ENABLED !== 'true') return undefined;
  return draft => {
    const fields = draft?.fields;
    if (!fields) return false;
    const fixed = (name, value) => fields[name]?.mode === 'fixed' && fields[name].default === value;
    const required = name => fields[name]?.mode === 'requiredSelection';
    const only = (...names) => Object.keys(fields).every(name => names.includes(name));
    const limit = (name, min, max) => !fields[name] ||
      (integerIn(fields[name].default, [min, max]) &&
        (fields[name].mode !== 'bounded' ||
          (integerIn(fields[name].min, [min, max]) && integerIn(fields[name].max, [min, max]))));
    switch (draft.benefitKind) {
      case 'buyGet':
        return fixed('privateCodeRequired', true) && fixed('buyQuantity', 2) && fixed('freeQuantity', 1) &&
          required('items') && limit('repetitions', 1, 333) &&
          only('privateCodeRequired', 'buyQuantity', 'freeQuantity', 'items', 'repetitions');
      case 'gift':
        return fixed('privateCodeRequired', true) && required('giftItem') &&
          limit('minimumOrder', 1, 1000000000) &&
          only('privateCodeRequired', 'giftItem', 'minimumOrder');
      case 'mealBundle':
        return fixed('privateCodeRequired', true) && required('bundleItems') &&
          only('privateCodeRequired', 'bundleItems', 'bundlePrice');
      case 'cappedUnit':
        return required('items') && ['value', 'repetitions', 'discountCap'].every(name => Object.hasOwn(fields, name)) &&
          limit('value', 1, 1000000000) && limit('repetitions', 1, 10000) &&
          limit('discountCap', 250, 1000000000) &&
          only('items', 'value', 'repetitions', 'discountCap', 'privateCodeRequired');
      case 'percentage':
      case 'fixed':
        break;
      default:
        return false;
    }
    const supported = [
      'value', 'minimumOrder', 'discountCap', 'customerUses', 'audience',
      'privateCodeRequired', 'days', 'startMinute', 'endMinute', 'items', 'categories',
    ];
    return Object.keys(fields).every(field => supported.includes(field)) &&
      !(fields.items && fields.categories);
  };
}

async function route(ctx, actor, method, input) {
  if (!ctx.enabled) fail('TEMPLATE_CATALOG_DISABLED', 404);
  requireGlobal(actor, 'promotions.read');
  const { db, catalogTable } = ctx;
  if (!catalogTable) fail('TEMPLATE_CATALOG_UNCONFIGURED', 503);
  const get = async key => (await db.send(new GetCommand({
    TableName: catalogTable, Key: key, ConsistentRead: true,
  }))).Item;
  if (method === 'POST' && input.action === 'seed') return seed(ctx, actor, input, get);
  const { templateId } = input;
  if (method === 'POST' && input.action === 'uploadCover') {
    if (!validId(templateId) || !integerIn(input.expectedRevision, [0, Number.MAX_SAFE_INTEGER])) {
      fail('TEMPLATE_REQUEST_INVALID');
    }
    requireGlobal(actor, input.expectedRevision === 0 ? 'promotions.create' : 'promotions.edit');
    if (!ctx.enrolled) fail('ENROLLMENT_REQUIRED', 403);
    if (!ctx.assets) fail('TEMPLATE_COVER_UNAVAILABLE', 503);
    const previous = await get(templateKey(templateId));
    if ((previous?.revision ?? 0) !== input.expectedRevision || previous?.state === 'archived') {
      fail('VERSION_OR_STATE_CONFLICT', 409);
    }
    let decoded;
    try {
      decoded = decodeImage({ image: input.image, contentType: 'image/jpeg' });
      if (decoded.extension !== 'jpg') fail('TEMPLATE_COVER_INVALID');
    } catch {
      fail('TEMPLATE_COVER_INVALID');
    }
    const coverKey = `offer-template-covers/${templateId}/${randomUUID()}.jpg`;
    const url = await ctx.assets.url(coverKey);
    await ctx.assets.put(coverKey, decoded.body);
    return { coverKey, coverUrl: url };
  }
  if (method === 'GET' && templateId === undefined) {
    if (input.after !== undefined && !validId(input.after)) fail('TEMPLATE_ID_INVALID');
    const page = await db.send(new QueryCommand({
      TableName: catalogTable, ConsistentRead: true,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': partition, ':prefix': 'TEMPLATE#' },
      Limit: 30,
      ...(input.after ? { ExclusiveStartKey: templateKey(input.after) } : {}),
    }));
    return {
      templates: await Promise.all((page.Items || []).map(async ({ templateId, revision, state, publishedVersion, draft, updatedAt }) =>
        ({ templateId, revision, state, publishedVersion, updatedAt, draft,
          coverUrl: await coverUrl(ctx, templateId, draft),
          canPublish: Boolean(state !== 'archived' && ctx.enrolled &&
            allowed(actor, 'promotions.approve') && ctx.canPublish?.(draft)) }))),
      next: page.LastEvaluatedKey?.sk.slice('TEMPLATE#'.length) ?? null,
      actions: {
        create: Boolean(ctx.enrolled && allowed(actor, 'promotions.create')),
        edit: Boolean(ctx.enrolled && allowed(actor, 'promotions.edit')),
        manage: Boolean(ctx.enrolled && allowed(actor, 'promotions.approve')),
      },
    };
  }
  if (!validId(templateId)) fail('TEMPLATE_ID_INVALID');
  const key = templateKey(templateId);
  const previous = await get(key);
  if (method === 'GET') {
    if (!previous) fail('TEMPLATE_NOT_FOUND', 404);
    const { pk, sk, ...template } = previous;
    if (template.publishedVersion) {
      const version = await get(versionKey(templateId, template.publishedVersion));
      if (!version) fail('TEMPLATE_VERSION_UNAVAILABLE', 503);
      template.published = version.definition;
      template.publishedCoverUrl = await coverUrl(ctx, templateId, template.published);
    }
    template.coverUrl = await coverUrl(ctx, templateId, template.draft);
    return { template };
  }
  const { action, requestId, expectedRevision, definition, reason } = input;
  if (method !== 'POST' || !['save', 'publish', 'pause', 'archive'].includes(action) ||
      !validId(requestId) || !integerIn(expectedRevision, [0, Number.MAX_SAFE_INTEGER - 1]) ||
      !text(reason, 240) || Object.keys(input).some(field =>
        !['view', 'templateId', 'action', 'requestId', 'expectedRevision', 'definition', 'reason'].includes(field)) ||
      (action !== 'save' && definition !== undefined)) fail('TEMPLATE_REQUEST_INVALID');

  requireGlobal(actor, action === 'save' ? (expectedRevision === 0 ? 'promotions.create' : 'promotions.edit') : 'promotions.approve');
  if (!ctx.enrolled) fail('ENROLLMENT_REQUIRED', 403);

  // Keep publication gated while the merchant and platform are rolled out separately.
  if (action === 'publish' && !ctx.canPublish) fail('TEMPLATE_USE_UNAVAILABLE', 409);

  const marker = requestKey(actor.employeeId, requestId);
  const fingerprint = digest(input);
  const replay = async () => {
    const row = await get(marker);
    if (!row) return null;
    if (row.fingerprint !== fingerprint) fail('REQUEST_ID_CONFLICT', 409);
    return { ...row.receipt, replayed: true };
  };
  const saved = await replay();
  if (saved) return saved;
  if ((previous?.revision ?? 0) !== expectedRevision) fail('VERSION_OR_STATE_CONFLICT', 409);
  if ((!previous && (action !== 'save' || templateId.startsWith('legacy-'))) ||
      previous?.state === 'archived') fail('TEMPLATE_STATE_INVALID', 409);
  const now = new Date().toISOString();
  const next = {
    ...key, templateId, state: 'draft', publishedVersion: 0,
    ...(previous || {}), revision: expectedRevision + 1, updatedAt: now,
  };
  const operations = [ctx.guard(actor)];
  if (action === 'save') {
    const draft = validateDefinition(definition);
    if (previous?.draft?.legacyKey !== draft.legacyKey) fail('TEMPLATE_LEGACY_KEY_IMMUTABLE');
    if (draft.coverKey && draft.coverKey !== previous?.draft?.coverKey) {
      if (!validCoverKey(templateId, draft.coverKey)) fail('TEMPLATE_COVER_INVALID');
      if (!ctx.assets) fail('TEMPLATE_COVER_UNAVAILABLE', 503);
      const head = await ctx.assets.head(draft.coverKey);
      if (!head || !validImageMetadata(draft.coverKey, head)) fail('TEMPLATE_COVER_INVALID');
    }
    next.draft = draft;
  } else if (action === 'publish') {
    if (!next.draft) fail('TEMPLATE_STATE_INVALID', 409);
    validateDefinition(publicDefinition(next.draft));
    if (!ctx.canPublish(next.draft)) fail('TEMPLATE_USE_UNAVAILABLE', 409);
    next.publishedVersion += 1;
    next.state = 'published';
    operations.push(put(catalogTable, {
      ...versionKey(templateId, next.publishedVersion), definition: next.draft,
      publishedAt: now, publishedBy: actor.employeeId,
    }));
  } else {
    if (action === 'pause' && previous.state !== 'published') fail('TEMPLATE_STATE_INVALID', 409);
    next.state = action === 'pause' ? 'paused' : 'archived';
  }
  const receipt = {
    templateId, revision: next.revision, state: next.state, publishedVersion: next.publishedVersion,
  };
  operations.push(put(catalogTable, next, previous));
  operations.push(put(catalogTable, { ...marker, fingerprint, receipt }));
  operations.push(ctx.audit(actor.employeeId, 'OFFER_TEMPLATE_' + action.toUpperCase(),
    previous ? { templateId, revision: previous.revision, state: previous.state, publishedVersion: previous.publishedVersion } : null,
    { ...receipt, reason: reason.trim() }, requestId));
  try {
    await db.send(new TransactWriteCommand({ TransactItems: operations }));
  } catch (error) {
    if (error.name !== 'TransactionCanceledException') throw error;
    const concurrent = await replay();
    if (concurrent) return concurrent;
    if (((await get(key))?.revision ?? 0) !== expectedRevision) {
      fail('VERSION_OR_STATE_CONFLICT', 409);
    }
    throw error;
  }
  return receipt;
}

module.exports = { route, templateKey, validateDefinition, publicationPolicy };
