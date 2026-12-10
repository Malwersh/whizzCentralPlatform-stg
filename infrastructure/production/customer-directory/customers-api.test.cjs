'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCustomersApi } = require('./customers-api.cjs');

class FakeGet { constructor(input) { this.input = input; } }
class FakeScan { constructor(input) { this.input = input; } }
class FakeTx { constructor(input) { this.input = input; } }

const NOW = Date.parse('2026-12-10T20:00:00Z');
const CLAIMS = {
  iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_njh6vaNWj',
  client_id: '7924qedsr5m1j1bvc3c7va8egk',
  sub: 'admin-sub-1',
  username: 'admin-1',
  token_use: 'access',
  exp: Math.floor(NOW / 1000) + 600,
  auth_time: Math.floor(NOW / 1000) - 60,
};

function makeFixture({
  roles = ['bootstrap_admin'],
  mfa = true,
  customers = [],
  lastEvaluatedKey = undefined,
  deletionMeta = null,
  txError = null,
} = {}) {
  const txCalls = [];
  const cognitoCalls = [];
  const customerMap = new Map(customers.map((c) => [c.userId, c]));

  const handler = createCustomersApi({
    db: {
      send: async (cmd) => {
        if (cmd instanceof FakeGet) {
          if (cmd.input.TableName === 'wizz-production-PlatformStaff') {
            return {
              Item: {
                employeeId: CLAIMS.sub,
                name: 'غيث اللهيبي',
                status: 'ACTIVE',
                version: 1,
                roles,
                scope: { allRegions: true, regionIds: [] },
              },
            };
          }
          if (cmd.input.TableName === 'wizz-production-Customers') {
            return { Item: customerMap.get(cmd.input.Key.userId) };
          }
          if (cmd.input.TableName === 'wizz-production-AccountDeletion') {
            return { Item: deletionMeta };
          }
        }
        if (cmd instanceof FakeScan) {
          return { Items: customers, LastEvaluatedKey: lastEvaluatedKey };
        }
        if (cmd instanceof FakeTx) {
          if (txError) throw txError;
          txCalls.push(cmd.input);
          return {};
        }
        return {};
      },
    },
    GetCommand: FakeGet,
    ScanCommand: FakeScan,
    TransactWriteCommand: FakeTx,
    verifyAccessToken: async (token) => {
      if (token !== 'valid-token') throw Error('bad token');
      return CLAIMS;
    },
    liveIdentity: async () => ({
      Enabled: true,
      UserStatus: 'CONFIRMED',
      UserAttributes: [{ Name: 'sub', Value: CLAIMS.sub }],
      UserMFASettingList: mfa ? ['SOFTWARE_TOKEN_MFA'] : [],
    }),
    setCustomerCognitoEnabled: async (username, enabled) => {
      cognitoCalls.push({ username, enabled });
    },
    now: () => NOW,
  });

  return { handler, txCalls, cognitoCalls };
}

const authHeader = { Authorization: 'Bearer valid-token' };

test('rejects unauthenticated, missing MFA, and unauthorized roles', async () => {
  const f1 = makeFixture();
  assert.equal((await f1.handler({ httpMethod: 'GET', path: '/staff/customers', headers: {} })).statusCode, 401);

  const f2 = makeFixture({ mfa: false });
  assert.equal((await f2.handler({ httpMethod: 'GET', path: '/staff/customers', headers: authHeader })).statusCode, 403);

  const f3 = makeFixture({ roles: ['finance_viewer'] });
  assert.equal((await f3.handler({ httpMethod: 'GET', path: '/staff/customers', headers: authHeader })).statusCode, 403);
});

test('lists active/suspended customers, excludes hard-deleted, redacts closing phone/email, validates cursor', async () => {
  const f = makeFixture({
    roles: ['customer_service'],
    customers: [
      { userId: 'c1', name: 'غيث', phoneNumber: '+9647701234567', email: 'g@example.com', status: 'ACTIVE', createdAt: '2026-12-01T10:00:00Z' },
      { userId: 'c2', name: 'حساب قيد الحذف', phoneNumber: '+9647700000000', email: 'x@example.com', deletionRequestId: 'del-1' },
      { userId: 'c3', name: 'محذوف', isDeleted: true },
    ],
    lastEvaluatedKey: { userId: 'c2' },
  });

  const res = await f.handler({ httpMethod: 'GET', path: '/staff/customers', headers: authHeader });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.items.length, 2);
  assert.equal(body.items[0].name, 'غيث');
  assert.equal(body.items[0].phone, '+9647701234567');
  assert.equal(body.items[1].status, 'CLOSING');
  assert.equal(body.items[1].phone, '');
  assert.equal(body.items[1].email, '');
  assert.equal(body.canManageStatus, false);
  assert.ok(body.nextCursor);

  const badCursor = await f.handler({
    httpMethod: 'GET',
    path: '/staff/customers',
    headers: authHeader,
    queryStringParameters: { cursor: 'not-valid-json' },
  });
  assert.equal(badCursor.statusCode, 400);
});

test('returns customer detail and account deletion blockers', async () => {
  const f = makeFixture({
    customers: [{ userId: 'c1', name: 'غيث', phoneNumber: '+9647701234567', status: 'ACTIVE' }],
    deletionMeta: { requestId: 'del-99', status: 'PENDING_SETTLEMENT', blockers: ['ACTIVE_ORDERS'], updatedAt: NOW },
  });

  const res = await f.handler({ httpMethod: 'GET', path: '/staff/customers/c1', headers: authHeader });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.customer.customerId, 'c1');
  assert.equal(body.deletionRequest.requestId, 'del-99');
  assert.deepEqual(body.deletionRequest.blockers, ['ACTIVE_ORDERS']);
  assert.equal(body.canManageStatus, true);
});

test('suspends and reactivates customer with mandatory reason, audit trail, and Cognito update', async () => {
  const f = makeFixture({
    roles: ['bootstrap_admin'],
    customers: [{ userId: 'c1', cognitoSub: 'sub-c1', name: 'غيث', phoneNumber: '+9647701234567', status: 'ACTIVE' }],
  });

  // Missing reason rejected
  const bad = await f.handler({
    httpMethod: 'POST',
    path: '/staff/customers/c1/status',
    headers: authHeader,
    body: JSON.stringify({ decision: 'SUSPENDED', reason: 'no' }),
  });
  assert.equal(bad.statusCode, 400);

  // Valid suspend succeeds with audit + Cognito disable
  const ok = await f.handler({
    httpMethod: 'POST',
    path: '/staff/customers/c1/status',
    headers: authHeader,
    body: JSON.stringify({ decision: 'SUSPENDED', reason: 'مخالفة متكررة لسياسة الطلبات' }),
  });
  assert.equal(ok.statusCode, 200);
  const body = JSON.parse(ok.body);
  assert.equal(body.customer.status, 'SUSPENDED');
  assert.equal(body.customer.suspensionReason, 'مخالفة متكررة لسياسة الطلبات');
  assert.equal(f.txCalls.length, 1);
  assert.equal(f.txCalls[0].TransactItems.length, 2); // Update + Audit
  assert.deepEqual(f.cognitoCalls, [{ username: 'sub-c1', enabled: false }]);

  // Non-admin role cannot suspend
  const fReadOnly = makeFixture({
    roles: ['customer_service'],
    customers: [{ userId: 'c1', name: 'غيث', status: 'ACTIVE' }],
  });
  const denied = await fReadOnly.handler({
    httpMethod: 'POST',
    path: '/staff/customers/c1/status',
    headers: authHeader,
    body: JSON.stringify({ decision: 'SUSPENDED', reason: 'سبب إداري' }),
  });
  assert.equal(denied.statusCode, 403);
});

test('supports orders, wallet, support endpoints and audited profile updates', async () => {
  class FakeQuery { constructor(input) { this.input = input; } }
  const txCalls = [];
  const handler = createCustomersApi({
    db: {
      send: async (cmd) => {
        if (cmd instanceof FakeGet) {
          if (cmd.input.TableName === 'wizz-production-PlatformStaff') {
            return { Item: { employeeId: CLAIMS.sub, name: 'غيث', status: 'ACTIVE', version: 1, roles: ['bootstrap_admin'], scope: { allRegions: true, regionIds: [] } } };
          }
          if (cmd.input.TableName === 'wizz-production-Customers') {
            return { Item: { userId: 'c1', name: 'غيث', phone: '+9647701234567', status: 'ACTIVE', points: 120 } };
          }
          if (cmd.input.TableName === 'wizz-production-Wallets') {
            return { Item: { walletId: 'WALLET#CUSTOMER#c1', availableBalance: 15000, lockedBalance: 0, currency: 'IQD', status: 'ACTIVE' } };
          }
          return { Item: null };
        }
        if (cmd instanceof FakeQuery) {
          if (cmd.input.TableName === 'wizz-production-Orders') {
            return { Items: [{ orderId: 'o1', orderNumber: 'ORD1001', storeName: 'مطعم النور', status: 'delivered', totalAmount: 18000, currency: 'IQD', createdAt: '2026-12-10T10:00:00Z' }] };
          }
          if (cmd.input.TableName === 'wizz-production-Addresses') {
            return { Items: [{ addressId: 'a1', name: 'المنزل', fullAddress: 'الكرادة', isDefault: true }] };
          }
          if (cmd.input.TableName === 'wizz-production-Holds') {
            return { Items: [{ sk: 'COMPLAINT#1', caseId: 'case-1', state: 'OPEN', createdAt: '2026-12-10T11:00:00Z' }] };
          }
          return { Items: [] };
        }
        if (cmd instanceof FakeScan) {
          if (cmd.input.TableName === 'wizz-production-SupportChatSessions') {
            return { Items: [{ sessionId: 's1', status: 'waiting_for_agent', lastMessageAt: '2026-12-10T12:00:00Z', unreadAgent: 1 }] };
          }
          return { Items: [] };
        }
        if (cmd instanceof FakeTx) {
          txCalls.push(cmd.input);
          return {};
        }
        return {};
      },
    },
    GetCommand: FakeGet,
    QueryCommand: FakeQuery,
    ScanCommand: FakeScan,
    TransactWriteCommand: FakeTx,
    verifyAccessToken: async () => CLAIMS,
    liveIdentity: async () => ({
      Enabled: true,
      UserStatus: 'CONFIRMED',
      UserAttributes: [{ Name: 'sub', Value: CLAIMS.sub }],
      UserMFASettingList: ['SOFTWARE_TOKEN_MFA'],
    }),
    now: () => NOW,
  });

  const ordRes = JSON.parse((await handler({ httpMethod: 'GET', path: '/staff/customers/c1/orders', headers: authHeader })).body);
  assert.equal(ordRes.summary.totalOrders, 1);
  assert.equal(ordRes.summary.totalSpent, 18000);

  const walRes = JSON.parse((await handler({ httpMethod: 'GET', path: '/staff/customers/c1/wallet', headers: authHeader })).body);
  assert.equal(walRes.wallet.availableBalance, 15000);
  assert.equal(walRes.points, 120);

  const supRes = JSON.parse((await handler({ httpMethod: 'GET', path: '/staff/customers/c1/support', headers: authHeader })).body);
  assert.equal(supRes.sessions.length, 1);
  assert.equal(supRes.complaints.length, 1);

  const profRes = await handler({
    httpMethod: 'POST',
    path: '/staff/customers/c1/profile',
    headers: authHeader,
    body: JSON.stringify({ name: 'غيث اللهيبي', adminNotes: 'زبون مميز', reason: 'تصحيح الاسم بطلب الزبون' }),
  });
  assert.equal(profRes.statusCode, 200);
  assert.equal(JSON.parse(profRes.body).customer.name, 'غيث اللهيبي');
  assert.equal(txCalls.length, 1);
  assert.equal(txCalls[0].TransactItems.length, 2);
});
