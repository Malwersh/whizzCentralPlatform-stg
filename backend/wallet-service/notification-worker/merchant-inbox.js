'use strict';

const {createHash} = require('node:crypto');
const {
  BatchGetCommand, GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand,
} = require('@aws-sdk/lib-dynamodb');

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const keyPattern = /^N#\d{13}#[a-f0-9]{64}$/;
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9:_#.-]{1,160}$/.test(value);
const scopeKey = (branch, owner, audience) => hash([branch, owner, audience]);
const ttlSeconds = 180 * 86400;
const pageSize = 25;
const safeFields = ['action', 'orderId', 'orderNumber', 'cancellationRequestId', 'sharingId', 'requestKind', 'payoutId'];
const error = (status, code) => Object.assign(new Error(code), {status, code});

async function recordNotice(db, {branch, owner, recipient, eventId, type, title, body, data = {}},
    table = process.env.MERCHANT_INBOX_TABLE, now = Date.now()) {
  if (!table) return;
  if (![branch, owner, eventId, type].every(validId) || (recipient && !validId(recipient))) {
    throw Error('INVALID_MERCHANT_NOTICE');
  }
  const pk = scopeKey(branch, owner, recipient || 'ORDERS');
  const digest = hash([eventId, recipient || 'ORDERS']);
  const marker = {pk, sk: 'E#' + digest};
  const sk = 'N#' + String(now).padStart(13, '0') + '#' + digest;
  const expiresAt = Math.floor(now / 1000) + ttlSeconds;
  const payload = Object.fromEntries(safeFields.filter(key => validId(data[key])).map(key => [key, data[key]]));
  try {
    await db.send(new TransactWriteCommand({TransactItems: [
      {Put: {TableName: table, Item: {...marker, expiresAt}, ConditionExpression: 'attribute_not_exists(pk)'}},
      {Put: {TableName: table, Item: {pk, sk, expiresAt, title, body, type, data: payload,
        businessId: branch, createdAt: new Date(now).toISOString()}, ConditionExpression: 'attribute_not_exists(pk)'}},
    ]}));
  } catch (cause) {
    if (cause.name !== 'TransactionCanceledException' || !(await db.send(
      new GetCommand({TableName: table, Key: marker, ConsistentRead: true}),
    )).Item) throw cause;
  }
}

function createInbox({db, table, now = Date.now}) {
  const get = async (pk, sk) => (await db.send(new GetCommand({
    TableName: table, Key: {pk, sk}, ConsistentRead: true,
  }))).Item;
  const audiences = actor => [
    ...(actor.orders ? [scopeKey(actor.branch, actor.owner, 'ORDERS')] : []),
    ...(actor.personal ? [scopeKey(actor.branch, actor.owner, actor.subject)] : []),
  ];
  const readPartition = actor => hash([actor.branch, actor.owner, 'READ', actor.subject,
    Boolean(actor.orders), Boolean(actor.personal)]);
  const readKeys = async keys => {
    const found = new Set();
    if (!keys.length) return found;
    let RequestItems = {[table]: {Keys: keys, ConsistentRead: true}};
    for (let attempt = 0; attempt < 5; attempt++) {
      const result = await db.send(new BatchGetCommand({RequestItems}));
      for (const record of result.Responses?.[table] || []) found.add(record.sk);
      RequestItems = result.UnprocessedKeys;
      if (!RequestItems?.[table]?.Keys?.length) return found;
    }
    throw Error('MERCHANT_INBOX_READ_STATE_UNAVAILABLE');
  };

  async function list(actor, cursor) {
    if (cursor != null && !keyPattern.test(cursor)) throw error(400, 'INVALID_CURSOR');
    const floor = 'N#' + String(now() - ttlSeconds * 1000).padStart(13, '0');
    if (cursor && cursor < floor) return {items: [], cursor: null};
    const pk = readPartition(actor);
    const [watermark, pages] = await Promise.all([
      get(pk, 'WATERMARK'),
      Promise.all(audiences(actor).map(async scope => (await db.send(new QueryCommand({
        TableName: table, ConsistentRead: true, ScanIndexForward: false,
        KeyConditionExpression: 'pk=:pk AND sk BETWEEN :floor AND :upper',
        ExpressionAttributeValues: {':pk': scope, ':floor': floor, ':upper': cursor || 'N#~'},
        Limit: pageSize + 2,
      }))).Items || [])),
    ]);
    const rows = pages.flat().filter(row => row.sk !== cursor)
      .sort((a, b) => a.sk < b.sk ? 1 : -1);
    const selected = rows.slice(0, pageSize);
    const cutoff = watermark?.cutoff || '';
    const receipts = await readKeys(selected.filter(row => row.sk > cutoff).map(row => ({pk, sk: 'R#' + row.sk})));
    return {
      items: selected.map(row => ({
        id: row.sk, title: row.title, body: row.body, type: row.type, data: row.data,
        businessId: row.businessId, orderId: row.data.orderId, createdAt: row.createdAt,
        isRead: row.sk <= cutoff || receipts.has('R#' + row.sk),
      })),
      cursor: rows.length > pageSize ? selected.at(-1).sk : null,
    };
  }

  async function markRead(actor, input) {
    const mode = Object.keys(input);
    if (mode.length !== 1 || !['id', 'through'].includes(mode[0])) throw error(400, 'INVALID_NOTIFICATION');
    const field = mode[0];
    const sk = input[field];
    if (typeof sk !== 'string' || !keyPattern.test(sk)) throw error(400, 'INVALID_NOTIFICATION');
    const rows = await Promise.all(audiences(actor).map(pk => get(pk, sk)));
    if (!rows.some(row => row?.expiresAt > now() / 1000)) throw error(404, 'NOTIFICATION_NOT_FOUND');
    const pk = readPartition(actor);
    if (field === 'id') {
      await db.send(new UpdateCommand({TableName: table, Key: {pk, sk: 'R#' + sk},
        UpdateExpression: 'SET expiresAt = :expiry',
        ExpressionAttributeValues: {':expiry': Math.floor(now() / 1000) + ttlSeconds},
      }));
    } else {
      try {
        await db.send(new UpdateCommand({TableName: table, Key: {pk, sk: 'WATERMARK'},
          UpdateExpression: 'SET cutoff = :cutoff, expiresAt = :expiry',
          ConditionExpression: 'attribute_not_exists(cutoff) OR cutoff < :cutoff',
          ExpressionAttributeValues: {':cutoff': sk, ':expiry': Math.floor(now() / 1000) + ttlSeconds},
        }));
      } catch (cause) {
        if (cause.name !== 'ConditionalCheckFailedException') throw cause;
      }
    }
    return {success: true};
  }
  return {list, markRead};
}

module.exports = {createInbox, recordNotice, error, validId};
