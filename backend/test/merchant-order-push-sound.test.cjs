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
    const merchant = {app: 'merchant', token: 'test-device'};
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
        merchantOrderTargets: async () => ({ownerId: 'owner', items: [merchant]}),
      },
      './notification-sound-policy': {
        readPolicy: async () => { policyReads++; return {}; },
        soundFile: () => 'merchant_bell.wav',
      },
      '../utils/notification-sound-message': require('../src/utils/notification-sound-message'),
    };
    const exports = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/handlers', file), 'utf8'), {
      exports,
      require(name) {
        assert.ok(Object.hasOwn(mocks, name), name);
        return mocks[name];
      },
      process: {env: {STAGE: 'staging', PUSH_TOKENS_TABLE: 'tokens', NOTIFICATIONS_INTERNAL_KEY: 'test'}},
      console,
    });

    const send = action => exports[method]({
      httpMethod: 'POST',
      headers: {'x-internal-key': 'test'},
      body: JSON.stringify({action, businessId: 'branch', orderId: 'order', tokens: ['test-device']}),
    });

    for (const action of ['NEW_ORDER', 'order_status_update', 'customer_cancellation_requested']) {
      const response = await send(action);
      assert.equal(response.statusCode, 200);
    }

    assert.equal(messages.length, 3);
    assert.equal(messages[0].data.action, 'new_order');
    assert.ok(messages[0].apns.payload.aps.sound);
    assert.ok(messages[0].android.notification.sound);
    for (const message of messages.slice(1)) {
      assert.ok(message.notification.title);
      assert.equal(message.apns.payload.aps.sound, undefined);
      assert.equal(message.android.notification.sound, undefined);
      assert.equal(message.android.notification.channelId, 'merchant_orders_silent');
    }
    assert.equal(policyReads, method === 'sendMerchantOrder' ? 1 : 0);
  });
}
