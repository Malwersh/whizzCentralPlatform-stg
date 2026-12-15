'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

for (const [file, method] of [
  ['push-merchant-order.js', 'sendMerchantOrder'],
  ['push-merchant-order-tokens.js', 'sendMerchantOrderTokens'],
]) {
  test(`${file} plays a cue only for new orders`, async () => {
    const messages = [];
    const merchant = {app: 'merchant', token: 'test-device', env:'staging'};
    const paired = {app:'merchant',branchDeviceId:'paired',token:'BRANCH_DEVICE#paired',fcmToken:'test-device',env:'staging'};
    const targets = [merchant, paired];
    let policyReads = 0;
    const mocks = {
      'node:crypto': require('node:crypto'),
      '../utils/merchant-order-notice-copy': require('../src/utils/merchant-order-notice-copy'),
      '../../wallet-service/notification-worker/merchant-inbox': {
        async recordNotice() { assert.fail('Inbox storage is disabled in this sound test'); },
      },
      '@aws-sdk/client-dynamodb': {DynamoDBClient: class {}},
      '@aws-sdk/lib-dynamodb': {
        DynamoDBDocumentClient: {from: () => ({send: async () => ({Items: [merchant]})})},
        QueryCommand: class {},
      },
      '../utils/firebase': {
        getMessaging: async () => ({
          async sendEachForMulticast(message) {
            messages.push(message);
            return {responses: [{success: true}], successCount: 1, failureCount: 0};
          },
        }),
      },
      '../utils/http': require('../src/utils/http'),
      '../utils/branch-device-push': {
        allowed: async () => true,
        deviceMessage: require('../src/utils/branch-device-push').deviceMessage,
        merchantOrderTargets: async () => ({ownerId: 'owner', items: targets}),
      },
      './notification-sound-policy': {
        readPolicy: async () => { policyReads++; return {}; },
        soundFile: (_policy, _key, enabled) => enabled ? 'merchant_bell.wav' : null,
      },
      '../utils/notification-sound-message': require('../src/utils/notification-sound-message'),
    };
    function load(file) {
      const exports = {};
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/handlers', file), 'utf8'), {
      exports,
      require(name) {
        assert.ok(Object.hasOwn(mocks, name), name);
        return mocks[name];
      },
      process: {env: {STAGE: 'staging', PUSH_TOKENS_TABLE: 'WizzCentral_PushDeviceTokens_staging', NOTIFICATIONS_INTERNAL_KEY: 'test'}},
      console,
      Set,
    });
      return exports;
    }
    mocks['./push-merchant-order'] = load('push-merchant-order.js');
    const exports=load(file);

    const send = (action, tokens=['test-device','foreign-device']) => exports[method]({
      httpMethod: 'POST',
      headers: {'x-internal-key': 'test'},
      body: JSON.stringify({action, businessId: 'branch', orderId: 'order', tokens}),
    });

    for (const action of ['NEW_ORDER', 'order_status_update', 'customer_cancellation_requested']) {
      const response = await send(action);
      assert.equal(response.statusCode, 200);
    }

    assert.equal(messages.length, 3);
    assert.deepEqual(Array.from(messages[0].tokens),['test-device']);
    assert.equal(messages[0].data.audience,'branch_device');
    assert.equal(messages[0].data.action, 'new_order');
    assert.ok(messages[0].apns.payload.aps.sound);
    assert.ok(messages[0].android.notification.sound);
    for (const message of messages.slice(1)) {
      assert.ok(message.notification.title);
      assert.equal(message.apns.payload.aps.sound, undefined);
      assert.equal(message.android.notification.sound, undefined);
      assert.equal(message.android.notification.channelId, 'merchant_orders_silent');
    }
    assert.equal(policyReads, 1);

    targets.push({app:'merchant',token:'personal-only',env:'staging'});
    paired.soundEnabled = false;
    await send('new_order', ['test-device', 'personal-only']);
    const silent = messages.slice(3);
    assert.equal(silent.length, 2);
    for (const message of silent) {
      assert.ok(message.notification.title);
      assert.equal(message.data.operationalSound, 'false');
      assert.equal(message.apns.payload.aps.sound, undefined);
      assert.equal(message.android.notification.channelId, 'merchant_orders_silent');
    }
    assert.deepEqual(silent.flatMap(message => Array.from(message.tokens)).sort(),
      ['personal-only', 'test-device']);
  });
}
