const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isHmsToken,
  parseHmsToken,
  wrapMessagingWithHms,
  _resetCacheForTests,
} = require('../src/utils/hms-push');

test('isHmsToken and parseHmsToken handle explicit appId and inferred fallback', () => {
  assert.equal(isHmsToken('hms:120327609:abc123'), true);
  assert.equal(isHmsToken('fcm-normal-token'), false);
  assert.deepEqual(parseHmsToken('hms:120327609:abc123'), {
    appId: '120327609',
    rawToken: 'abc123',
  });
  assert.deepEqual(parseHmsToken('hms:rawtok', { type: 'merchant_order' }), {
    appId: '120327609',
    rawToken: 'rawtok',
  });
  assert.deepEqual(parseHmsToken('hms:rawtok', { type: 'driver_wave_offer' }), {
    appId: '120327689',
    rawToken: 'rawtok',
  });
  assert.deepEqual(parseHmsToken('hms:rawtok', { type: 'order_update' }), {
    appId: '120326933',
    rawToken: 'rawtok',
  });
});

test('wrapMessagingWithHms routes mixed FCM + HMS tokens in order', async () => {
  _resetCacheForTests();
  const calls = [];
  const fakeFcm = {
    async sendEachForMulticast(msg) {
      calls.push({ kind: 'fcm', tokens: msg.tokens });
      return {
        responses: msg.tokens.map((_, i) => ({ success: true, messageId: `fcm-${i}` })),
        successCount: msg.tokens.length,
        failureCount: 0,
      };
    },
    async send(msg) {
      return `fcm-single:${msg.token}`;
    },
  };

  const fakeFetch = async (url, init) => {
    calls.push({ kind: 'fetch', url, body: init.body });
    if (url.includes('oauth2/v3/token')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { access_token: 'test-hms-access-token', expires_in: 3600 };
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return { code: '80000000', msg: 'Success', requestId: 'hms-req-1' };
      },
    };
  };

  const wrapped = wrapMessagingWithHms(fakeFcm, {
    fetchImpl: fakeFetch,
    env: { HMS_CLIENT_ID: '2107485272949165888', HMS_CLIENT_SECRET: 'secret-test' },
  });

  const res = await wrapped.sendEachForMulticast({
    tokens: ['fcm-token-1', 'hms:120327609:huawei-tok-1', 'fcm-token-2'],
    notification: { title: 'طلب جديد', body: 'وصل طلب جديد للمطعم' },
    data: { type: 'merchant_order', orderId: 'ORD-1' },
  });

  assert.equal(res.successCount, 3);
  assert.equal(res.failureCount, 0);
  assert.equal(res.responses[0].messageId, 'fcm-0');
  assert.equal(res.responses[1].messageId, 'hms-req-1');
  assert.equal(res.responses[2].messageId, 'fcm-1');
  assert.ok(calls.some(c => c.kind === 'fetch' && c.url.endsWith('/120327609/messages:send')));
});
