'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {createInbox, recordNotice} = require('../../backend/wallet-service/notification-worker/merchant-inbox');

const table = 'MerchantInbox-test';
const initialTime = Date.parse('2026-12-07T21:00:00Z');
const owner = {branch: 'branch-one', owner: 'owner', subject: 'owner', orders: true, personal: true};
const employee = {...owner, subject: 'employee', personal: false};

function memoryStore() {
  const rows = new Map();
  const key = ({pk, sk}) => JSON.stringify([pk, sk]);
  return {
    async send(command) {
      const input = command.input;
      assert.equal(input.TableName ?? Object.keys(input.RequestItems ?? {})[0]
        ?? input.TransactItems[0].Put.TableName, table);
      switch (command.constructor.name) {
        case 'GetCommand':
          return {Item: rows.get(key(input.Key))};
        case 'TransactWriteCommand': {
          const items = input.TransactItems.map(element => element.Put.Item);
          if (items.some(item => rows.has(key(item)))) {
            throw Object.assign(new Error(), {name: 'TransactionCanceledException'});
          }
          for (const item of items) rows.set(key(item), item);
          return {};
        }
        case 'QueryCommand': {
          const {':pk': pk, ':floor': floor, ':upper': upper} = input.ExpressionAttributeValues;
          const items = [...rows.values()].filter(row => row.pk === pk && row.sk >= floor && row.sk <= upper);
          items.sort((a, b) => b.sk.localeCompare(a.sk));
          return {Items: items.slice(0, input.Limit)};
        }
        case 'BatchGetCommand':
          return {Responses: {[table]: input.RequestItems[table].Keys.map(value => rows.get(key(value))).filter(Boolean)}};
        case 'UpdateCommand': {
          const value = input.ExpressionAttributeValues;
          const current = rows.get(key(input.Key));
          if (input.ConditionExpression && current?.cutoff >= value[':cutoff']) {
            throw Object.assign(new Error(), {name: 'ConditionalCheckFailedException'});
          }
          rows.set(key(input.Key), {...input.Key, expiresAt: value[':expiry'], cutoff: value[':cutoff']});
          return {};
        }
        default:
          assert.fail('Unexpected storage command ' + command.constructor.name);
      }
    },
  };
}

function fixture() {
  const db = memoryStore();
  let now = initialTime;
  const connect = () => createInbox({db, table, now: () => now});
  const write = (number, recipient) => recordNotice(db, {
    branch: owner.branch, owner: owner.owner, recipient, eventId: 'event-' + number,
    type: recipient ? 'merchant_payout_updated' : 'new_order', title: 'عنوان', body: 'وصف',
    data: {orderId: 'order-' + number, personalNote: 'private'},
  }, table, ++now);
  return {connect, write, advance: milliseconds => { now += milliseconds; }};
}

test('paginates mixed audiences without duplicates and isolates accounts and branches', async () => {
  const {connect, write} = fixture();
  for (let i = 0; i < 36; i++) await write(i, i % 3 === 0 ? owner.subject : undefined);
  await write(35);
  const inbox = connect();
  const first = await inbox.list(owner);
  const second = await inbox.list(owner, first.cursor);
  assert.equal(first.items.length, 25);
  assert.equal(second.items.length, 11);
  assert.equal(second.cursor, null);
  assert.equal(new Set([...first.items, ...second.items].map(row => row.id)).size, 36);
  const staff = await inbox.list(employee);
  assert.equal(staff.items.length, 24);
  assert.ok(staff.items.every(row => row.type === 'new_order' && !('personalNote' in row.data)));
  assert.deepEqual((await inbox.list({...owner, branch: 'branch-two'})).items, []);
  assert.deepEqual((await inbox.list({...owner, owner: 'next-owner', subject: 'next-owner'})).items, []);
  await assert.rejects(inbox.markRead(employee, {id: first.items.find(row => row.type !== 'new_order').id}), {status: 404});
  await assert.rejects(inbox.list(owner, 'wrong-cursor'), {status: 400});
});

test('separate devices share read state for the same account; later events stay unread', async () => {
  const {connect, write, advance} = fixture();
  await write(1);
  await write(2, owner.subject);
  const phone = connect();
  const tablet = connect();
  const first = await phone.list(owner);
  await phone.markRead(owner, {id: first.items[1].id});
  assert.deepEqual((await tablet.list(owner)).items.map(row => row.isRead), [false, true]);
  assert.equal((await tablet.list(employee)).items[0].isRead, false);
  await write(3);
  await tablet.markRead(owner, {through: first.items[0].id});
  await tablet.markRead(owner, {through: first.items[1].id});
  assert.deepEqual((await phone.list(owner)).items.map(row => row.isRead), [false, true, true]);
  advance(181 * 86400 * 1000);
  assert.deepEqual(await tablet.list(owner, first.items[0].id), {items: [], cursor: null});
});
