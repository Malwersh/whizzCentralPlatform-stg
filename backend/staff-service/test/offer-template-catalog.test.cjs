'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { GetCommand, QueryCommand, TransactWriteCommand } = require('@aws-sdk/lib-dynamodb');
const catalog = require('../offer-template-catalog');
const seeds = require('../offer-template-seeds');

const actor = {
  employeeId: 'test-admin', status: 'ACTIVE',
  roles: ['promotions_manager', 'promotions_approver'], scope: { allRegions: true },
};
const definition = {
  title: 'عرض جديد', description: 'خصم على الطلب', goalId: 'sales', benefitKind: 'percentage',
  fields: { value: { mode: 'bounded', default: 15, min: 5, max: 25 } },
};
function setup() {
  const rows = new Map();
  const key = ({ pk, sk }) => JSON.stringify([pk, sk]);
  const ctx = {
    enabled: true, enrolled: true, catalogTable: 'test-catalog',
    guard: () => ({ ConditionCheck: {} }),
    audit: (_, action, before, after, id) => ({ Put: { Item: { pk: 'AUDIT', sk: id, action, before, after } } }),
    db: { async send(command) {
      const input = command.input;
      if (command instanceof GetCommand) return { Item: rows.get(key(input.Key)) };
      if (command instanceof QueryCommand) {
        return { Items: [...rows.values()].filter(row => row.pk === 'OFFER_TEMPLATE_CATALOG') };
      }
      assert.ok(command instanceof TransactWriteCommand);
      const writes = input.TransactItems.flatMap(entry => entry.Put ? [entry.Put] : []);
      for (const { Item, ConditionExpression, ExpressionAttributeValues } of writes) {
        const previous = rows.get(key(Item));
        if ((ConditionExpression === 'attribute_not_exists(pk)' && previous) ||
            (ConditionExpression === 'revision = :revision' &&
             previous?.revision !== ExpressionAttributeValues[':revision'])) {
          throw Object.assign(new Error('write conflict'), { name: 'TransactionCanceledException' });
        }
      }
      for (const { Item } of writes) rows.set(key(Item), structuredClone(Item));
      return {};
    } },
  };
  return { ctx, rows };
}

const write = (action, expectedRevision, fields = {}) => ({
  action, expectedRevision, templateId: 'new-offer', requestId: 'request-' + expectedRevision,
  reason: 'test', ...fields,
});
const post = (ctx, input, acting = actor) => catalog.route(ctx, acting, 'POST', input);
const get = (ctx, templateId) => catalog.route(ctx, actor, 'GET', { templateId });

test('rejects unknown fields, invalid bounds and percentage greater than 100', () => {
  assert.throws(() => catalog.validateDefinition({ ...definition, fields: { arbitrary: definition.fields.value } }),
    /TEMPLATE_FIELD_INVALID/);
  assert.throws(() => catalog.validateDefinition({
    ...definition, fields: { value: { mode: 'bounded', default: 15, min: 16, max: 20 } },
  }), /TEMPLATE_BOUNDS_INVALID/);
  assert.throws(() => catalog.validateDefinition({
    ...definition, fields: { value: { mode: 'editable', default: 101 } },
  }), /TEMPLATE_FIELD_INVALID/);
});

test('publishes supported advanced templates and rejects incompatible fields', async () => {
  const { ctx } = setup();
  ctx.canPublish = catalog.publicationPolicy({ OFFER_TEMPLATE_PUBLICATION_ENABLED: 'true' });
  await post(ctx, { action: 'seed', requestId: 'seed-advanced', reason: 'test' });
  for (const kind of ['buyGet', 'gift', 'mealBundle', 'cappedUnit']) {
    const templateId = 'legacy-' + kind;
    await post(ctx, write('publish', 1, { templateId, requestId: 'publish-' + kind }));
    const { template } = await get(ctx, templateId);
    assert.equal(template.published.benefitKind, kind);
    assert.equal(template.publishedVersion, 1);
  }
  const buyGet = seeds.find(seed => seed.benefitKind === 'buyGet');
  const gift = seeds.find(seed => seed.benefitKind === 'gift');
  const cappedUnit = seeds.find(seed => seed.benefitKind === 'cappedUnit');
  const fixed = value => ({ mode: 'fixed', default: value });
  const { discountCap, ...missingCap } = cappedUnit.fields;
  assert.equal(ctx.canPublish({ ...cappedUnit, fields: missingCap }), false);
  for (const [base, fields] of [
    [buyGet, { buyQuantity: fixed(3) }],
    [buyGet, { repetitions: fixed(334) }],
    [gift, { minimumOrder: fixed(0) }],
    [gift, { privateCodeRequired: fixed(false) }],
    [gift, { days: fixed([4]) }],
    [cappedUnit, { repetitions: fixed(10001) }],
    [cappedUnit, { discountCap: fixed(249) }],
  ]) {
    assert.equal(ctx.canPublish({ ...base, fields: { ...base.fields, ...fields } }), false);
  }
});

test('requires global permissions and enrollment, and fails closed without a table', async () => {
  const { ctx } = setup();
  const create = write('save', 0, { definition });
  await assert.rejects(post(ctx, create, { ...actor, scope: { allRegions: false } }), /PERMISSION_REQUIRED/);
  await assert.rejects(post(ctx, create, { ...actor, roles: ['promotions_approver'] }), /PERMISSION_REQUIRED/);
  await assert.rejects(post({ ...ctx, enrolled: false }, create), /ENROLLMENT_REQUIRED/);
  await assert.rejects(get({ ...ctx, enabled: false }), /TEMPLATE_CATALOG_DISABLED/);
  await assert.rejects(get({ ...ctx, catalogTable: undefined }), /TEMPLATE_CATALOG_UNCONFIGURED/);
});

test('seed preserves edits and creates all ten templates as drafts on retry', async () => {
  const { ctx } = setup();
  const request = { action: 'seed', requestId: 'seed-1', reason: 'الترحيل' };
  const result = await post(ctx, request);
  assert.equal(result.created.length, seeds.length);
  assert.equal(seeds.length, 10);
  const templateId = 'legacy-firstOrder';
  const { template } = await get(ctx, templateId);
  assert.equal(template.state, 'draft');
  assert.equal(template.publishedVersion, 0);
  const { schemaVersion, ...draft } = template.draft;
  assert.equal(schemaVersion, 1);
  await post(ctx, write('save', 1, { templateId, definition: { ...draft, title: 'ترحيب محدّث' } }));
  assert.deepEqual((await post(ctx, request)).created, []);
  assert.equal((await get(ctx, templateId)).template.draft.title, 'ترحيب محدّث');
  assert.equal((await get(ctx)).templates.length, 10);
});

test('gates publication, preserves published revision on edits and handles conflicting retries', async () => {
  const { ctx, rows } = setup();
  const create = write('save', 0, { definition });
  await post(ctx, create);
  assert.equal((await post(ctx, create)).replayed, true);
  await assert.rejects(post(ctx, { ...create, reason: 'different' }), /REQUEST_ID_CONFLICT/);
  await assert.rejects(post(ctx, write('publish', 1)), /TEMPLATE_USE_UNAVAILABLE/);
  const integrated = { ...ctx, canPublish: catalog.publicationPolicy({
    OFFER_TEMPLATE_PUBLICATION_ENABLED: 'true',
  }) };
  assert.equal(catalog.publicationPolicy({}), undefined);
  assert.equal(integrated.canPublish({ ...definition, benefitKind: 'fixed' }), true);
  assert.equal(integrated.canPublish({ ...definition, benefitKind: 'gift' }), false);
  const selection = { mode: 'requiredSelection' };
  assert.equal(integrated.canPublish({
    ...definition, fields: { items: selection, categories: selection },
  }), false);
  assert.equal(integrated.canPublish({
    ...definition, fields: { giftItem: selection },
  }), false);
  assert.equal((await get(ctx)).templates[0].canPublish, false);
  assert.equal((await get(integrated)).templates[0].canPublish, true);
  const editor = { ...actor, roles: ['promotions_manager'] };
  assert.equal((await catalog.route(integrated, editor, 'GET', {})).templates[0].canPublish, false);
  await assert.rejects(post(integrated, write('publish', 1), editor), /PERMISSION_REQUIRED/);
  await post(integrated, write('publish', 1));
  const results = await Promise.allSettled(['A', 'B'].map(title =>
    post(integrated, write('save', 2, { requestId: 'edit-' + title, definition: { ...definition, title } }))));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.message, 'VERSION_OR_STATE_CONFLICT');
  const { template } = await get(integrated, 'new-offer');
  assert.equal(template.published.title, definition.title);
  assert.equal(template.publishedVersion, 1);
  assert.notEqual(template.draft.title, template.published.title);
  await post(integrated, write('publish', 3));
  assert.equal((await get(integrated, 'new-offer')).template.publishedVersion, 2);
  assert.equal([...rows.values()].find(row => row.sk === 'VERSION#1').definition.title, definition.title);
});

test('only approvers can pause and archive without rewriting the published version', async () => {
  const { ctx, rows } = setup();
  const integrated = { ...ctx, canPublish: () => true };
  const editor = { ...actor, roles: ['promotions_manager'] };
  await post(integrated, write('save', 0, { definition }));
  await post(integrated, write('publish', 1));
  const published = structuredClone([...rows.values()].find(row => row.sk === 'VERSION#1'));
  const pause = write('pause', 2);
  const editorCatalog = await catalog.route(integrated, editor, 'GET', {});
  assert.equal(editorCatalog.actions.manage, false);
  assert.equal((await get(integrated)).actions.manage, true);
  await assert.rejects(post(integrated, pause, editor), /PERMISSION_REQUIRED/);
  await post(integrated, pause);
  assert.equal((await post(integrated, pause)).replayed, true);
  assert.equal((await get(integrated, 'new-offer')).template.state, 'paused');
  await post(integrated, write('archive', 3));
  assert.equal((await get(integrated, 'new-offer')).template.state, 'archived');
  await assert.rejects(post(integrated, write('publish', 4)), /TEMPLATE_STATE_INVALID/);
  assert.deepEqual([...rows.values()].find(row => row.sk === 'VERSION#1'), published);
});


test('keeps the published cover when a draft removes it and scopes uploads to the editor', async () => {
  const { ctx } = setup();
  const objects = new Map();
  ctx.assets = {
    url: async key => 'https://assets.test/' + key,
    put: async (key, bytes) => objects.set(key, bytes),
    head: async key => objects.has(key)
      ? { ContentLength: objects.get(key).length, ContentType: 'image/jpeg' } : undefined,
  };
  ctx.canPublish = catalog.publicationPolicy({ OFFER_TEMPLATE_PUBLICATION_ENABLED: 'true' });
  const jpeg = Buffer.alloc(128);
  jpeg.set([255, 216, 255]);
  jpeg.set([255, 217], 126);
  const upload = write('uploadCover', 0, { image: jpeg.toString('base64') });
  await assert.rejects(post(ctx, upload, { ...actor, scope: { allRegions: false } }), /PERMISSION_REQUIRED/);
  await assert.rejects(post({ ...ctx, enrolled: false }, upload), /ENROLLMENT_REQUIRED/);
  await assert.rejects(post(ctx, { ...upload, image: 'R0lGODlh' }), /TEMPLATE_COVER_INVALID/);
  const { coverKey, coverUrl } = await post(ctx, upload);
  assert.equal(coverUrl, 'https://assets.test/' + coverKey);
  await assert.rejects(post(ctx, write('save', 0, {
    templateId: 'different-offer', definition: { ...definition, coverKey },
  })), /TEMPLATE_COVER_INVALID/);
  await post(ctx, write('save', 0, { definition: { ...definition, coverKey } }));
  await post(ctx, write('publish', 1));
  await assert.rejects(post(ctx, upload), /VERSION_OR_STATE_CONFLICT/);
  await post(ctx, write('save', 2, { definition }));
  const { template } = await get(ctx, 'new-offer');
  assert.equal(template.coverUrl, undefined);
  assert.equal(template.publishedCoverUrl, coverUrl);
  assert.equal(template.published.coverKey, coverKey);
  await post(ctx, write('publish', 3));
  assert.equal((await get(ctx, 'new-offer')).template.publishedCoverUrl, undefined);
  assert.ok(objects.has(coverKey));
});
