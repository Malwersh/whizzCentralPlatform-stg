const assert = require('node:assert/strict');
const {test} = require('node:test');
const {readDriverNotifications} = require('../dist/driverNotifications');
const {recordOffer} = require('../../src/utils/driver-inbox');

test('driver inbox pages by authenticated driver and exposes only scoped action references', async () => {
  const createdAt = '2026-12-01T12:00:00.000Z';
  const key = {driverId:'driver-a', eventId:'event-old', createdAt};
  const inputs = [];
  const db = {async send(command) {
    inputs.push(command.input);
    if (command.input.ExclusiveStartKey) return {Items:[{eventId:'old'}]};
    return {
      Items:[
        {eventId:'return',type:'driver_return_task_updated',orderId:'order-a',createdAt,recipientApp:'driver',internal:'private'},
        {eventId:'foreign',type:'support_reply',recipientApp:'user',sessionId:'private'},
        {eventId:'legacy',type:'wallet_topup_approved',orderId:'not-for-this-event'},
        {eventId:'offer',type:'financial_wave_offer_available',offerId:'offer-a',expiresAt:createdAt,orderId:'private'},
      ],
      LastEvaluatedKey:key,
    };
  }};
  const first = await readDriverNotifications(db,'inbox','driver-a',undefined);
  assert.deepEqual(first.notifications.map(item=>item.eventId),['return','legacy','offer']);
  assert.equal(first.notifications[0].orderId,'order-a');
  assert.equal(first.notifications[2].offerId,'offer-a');
  assert.equal(first.notifications[2].expiresAt,createdAt);
  assert.ok(!Object.hasOwn(first.notifications[0],'internal'));
  assert.ok(!Object.hasOwn(first.notifications[1],'orderId'));
  assert.ok(!Object.hasOwn(first.notifications[2],'orderId'));
  assert.equal(await readDriverNotifications(db,'inbox','driver-b',first.nextCursor),null);
  assert.equal(await readDriverNotifications(db,'inbox','driver-a','bad*'),null);
  const older = await readDriverNotifications(db,'inbox','driver-a',first.nextCursor);
  assert.equal(older.notifications[0].eventId,'old');
  assert.equal(older.nextCursor,null);
  assert.deepEqual(inputs[1].ExclusiveStartKey,key);
  assert.equal(inputs.length,2);
});

test('scheduled offer is private, deduplicated and fenced against deleting the driver', async () => {
  const now = Date.now();
  const env = {STAGE:'staging',DRIVER_INBOX_TABLE:'staging-WalletNotifications'};
  const data = {
    type:'financial_wave_offer_available',driverId:'driver-a',dispatchDriverId:'legacy-a',
    cycleId:'cycle-1',offerId:'offer-1',expiresAt:new Date(now + 30_000).toISOString(),
    customerAddress:'private',
  };
  const requests = [];
  const db = {async send(command) {
    requests.push(command.input.TransactItems);
    if (requests.length > 1) throw Object.assign(Error('duplicate'),{
      name:'TransactionCanceledException',
      CancellationReasons:[{Code:'None'},{Code:'None'},{Code:'ConditionalCheckFailed'}],
    });
  }};
  await recordOffer(db,env,data,now);
  await recordOffer(db,env,data,now+100);
  await recordOffer(db,env,data,now+40_000);
  assert.equal(requests.length,2);
  assert.deepEqual(requests[0].slice(0,2).map(entry=>entry.ConditionCheck.Key.pk),
    ['ACCOUNT_LIFECYCLE#DRIVER#driver-a','ACCOUNT_LIFECYCLE#DRIVER#legacy-a']);
  const [first,retry] = requests.map(request=>request.at(-1).Put.Item);
  assert.equal(first.eventId,retry.eventId);
  assert.equal(first.expiresAt,data.expiresAt);
  assert.equal(first.deliveryStatus,'STORED');
  assert.ok(!Object.hasOwn(first,'customerAddress'));
});
