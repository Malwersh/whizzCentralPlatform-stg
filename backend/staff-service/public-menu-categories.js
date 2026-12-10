'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { ScanCommand, TransactWriteCommand } = require('@aws-sdk/lib-dynamodb');

const fail = (status, code) => Object.assign(new Error(code), { status });
const normalize = name => name.normalize('NFKC').replace(/\s+/gu, ' ').trim();
const label = row => row.name_ar || row.categoryName || row.name || '';

async function route({ db, table, allowed, guard, audit }, actor, method, input) {
  if (actor.scope?.allRegions !== true || !allowed(actor, 'products.edit')) {
    throw fail(403, 'PERMISSION_REQUIRED');
  }

  let name;
  if (method === 'POST') {
    if (typeof input?.name !== 'string') throw fail(400, 'INVALID_CATEGORY_NAME');
    name = normalize(input.name);
    if (!name || name.length > 100 || /\p{C}/u.test(name)) throw fail(400, 'INVALID_CATEGORY_NAME');
  } else if (method !== 'GET') {
    throw fail(405, 'METHOD_NOT_ALLOWED');
  }

  const categories = [];
  let cursor;
  do {
    const page = await db.send(new ScanCommand({
      TableName: table,
      ConsistentRead: true,
      FilterExpression: 'attribute_not_exists(businessId) OR businessId = :empty OR attribute_type(businessId, :null)',
      ExpressionAttributeValues: { ':empty': '', ':null': 'NULL' },
      ExclusiveStartKey: cursor,
    }));
    categories.push(...(page.Items || []));
    cursor = page.LastEvaluatedKey;
  } while (cursor);

  if (method === 'GET') {
    return { categories: categories.map(row => ({
      id: row.categoryId, name: label(row), active: row.isActive !== false && row.is_active !== false,
    })).sort((a, b) => a.name.localeCompare(b.name, 'ar')) };
  }

  const canonicalName = name.toLocaleLowerCase('ar');
  if (categories.some(row => normalize(label(row)).toLocaleLowerCase('ar') === canonicalName)) {
    throw fail(409, 'CATEGORY_EXISTS');
  }
  const categoryId = 'public-menu-' + createHash('sha256').update(canonicalName).digest('hex');
  const createdAt = new Date().toISOString();
  const row = { categoryId, categoryName: name, isActive: true, version: 1, createdAt, updatedAt: createdAt };
  await db.send(new TransactWriteCommand({ TransactItems: [
    guard(actor),
    { Put: { TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(categoryId)' } },
    audit(actor.employeeId, 'PUBLIC_MENU_CATEGORY_CREATED', null, row, randomUUID()),
  ] }));
  return { category: { id: categoryId, name, active: true } };
}

module.exports = { route };
