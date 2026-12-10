'use strict';

const { randomUUID } = require('node:crypto');
const { allowed } = require('../driver-review/catalog');
const audit = require('../driver-review/audit-trail');

const DEFAULT_STAFF_TABLE = 'wizz-production-PlatformStaff';
const DEFAULT_CUSTOMERS_TABLE = 'wizz-production-Customers';
const DEFAULT_LIFECYCLE_TABLE = 'wizz-production-AccountDeletion';
const DEFAULT_ADDRESSES_TABLE = 'wizz-production-Addresses';
const DEFAULT_ORDERS_TABLE = 'wizz-production-Orders';
const DEFAULT_WALLETS_TABLE = 'wizz-production-Wallets';
const DEFAULT_SUPPORT_SESSIONS_TABLE = 'wizz-production-SupportChatSessions';
const DEFAULT_HOLDS_TABLE = 'wizz-production-Holds';
const DEFAULT_POOL = 'us-east-1_njh6vaNWj';
const DEFAULT_CLIENT = '7924qedsr5m1j1bvc3c7va8egk';

const fail = (code, status = 403) => {
  throw Object.assign(Error(code), { status });
};

const response = (statusCode, data) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  body: JSON.stringify(data),
});

const validCustomerId = (id) =>
  typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id);

function normalizeStatus(row) {
  if (row.isDeleted || row.deletedAt) return 'DELETED';
  if (row.deletionRequestId) return 'CLOSING';
  const raw = String(row.status || '').toUpperCase();
  if (raw === 'SUSPENDED' || row.isActive === false) return 'SUSPENDED';
  return 'ACTIVE';
}

function summarizeCustomer(row) {
  const id = row.userId || row.customerId || row.cognitoSub || '';
  const closing = Boolean(row.deletionRequestId);
  return {
    customerId: id,
    name: String(row.name || row.fullName || '').trim() || 'زبون دون اسم',
    phone: closing ? '' : String(row.phoneNumber || row.phone || '').trim(),
    email: closing ? '' : String(row.email || '').trim(),
    status: normalizeStatus(row),
    accountClosing: closing,
    createdAt: row.createdAt || null,
    updatedAt: row.updatedAt || null,
  };
}

function summarizeOrder(row) {
  const amount = Number(row.totalAmount ?? row.total ?? row.grandTotal ?? row.cashCollectedAmount ?? 0);
  return {
    orderId: row.orderId || String(row.PK || '').replace(/^ORDER#/, ''),
    orderNumber: row.orderNumber || row.orderId || '',
    storeName: row.storeName || row.businessName || '',
    status: row.status || 'pending',
    totalAmount: Number.isFinite(amount) ? amount : 0,
    currency: row.currency || 'IQD',
    createdAt: row.createdAt || null,
    updatedAt: row.updatedAt || null,
  };
}

function createCustomersApi({
  db,
  verifyAccessToken,
  liveIdentity,
  GetCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  setCustomerCognitoEnabled,
  tables = {},
  auth = {},
  now = () => Date.now(),
}) {
  const STAFF_TABLE = tables.staff || DEFAULT_STAFF_TABLE;
  const CUSTOMERS_TABLE = tables.customers || DEFAULT_CUSTOMERS_TABLE;
  const LIFECYCLE_TABLE = tables.lifecycle || DEFAULT_LIFECYCLE_TABLE;
  const ADDRESSES_TABLE = tables.addresses || DEFAULT_ADDRESSES_TABLE;
  const ORDERS_TABLE = tables.orders || DEFAULT_ORDERS_TABLE;
  const WALLETS_TABLE = tables.wallets || DEFAULT_WALLETS_TABLE;
  const SUPPORT_SESSIONS_TABLE = tables.supportSessions || DEFAULT_SUPPORT_SESSIONS_TABLE;
  const HOLDS_TABLE = tables.holds || DEFAULT_HOLDS_TABLE;
  const POOL = auth.poolId || DEFAULT_POOL;
  const CLIENT = auth.clientId || DEFAULT_CLIENT;

  async function queryCustomerOrders(customerId) {
    if (!QueryCommand) return [];
    try {
      const res = await db.send(
        new QueryCommand({
          TableName: ORDERS_TABLE,
          IndexName: 'GSI_User',
          KeyConditionExpression: 'userId_gsi = :uid',
          ExpressionAttributeValues: { ':uid': customerId },
          ScanIndexForward: false,
          Limit: 25,
        })
      );
      return (res.Items || []).filter((o) => !o.isDeleted && !o.deletedAt).map(summarizeOrder);
    } catch {
      return [];
    }
  }

  async function queryCustomerAddresses(customerId) {
    if (!QueryCommand) return [];
    try {
      const res = await db.send(
        new QueryCommand({
          TableName: ADDRESSES_TABLE,
          IndexName: 'userId-index',
          KeyConditionExpression: 'userId = :uid',
          ExpressionAttributeValues: { ':uid': customerId },
          Limit: 20,
        })
      );
      return (res.Items || []).map((a) => ({
        addressId: a.addressId || '',
        name: a.name || a.addressType || 'عنوان',
        fullAddress: a.fullAddress || a.detailedAddress || [a.district, a.neighborhood, a.landmark].filter(Boolean).join(' · ') || '—',
        district: a.district || '',
        neighborhood: a.neighborhood || '',
        isDefault: Boolean(a.isDefault),
      }));
    } catch {
      return [];
    }
  }

  async function queryCustomerWallet(customerId) {
    try {
      const res = await db.send(
        new GetCommand({
          TableName: WALLETS_TABLE,
          Key: { walletId: 'WALLET#CUSTOMER#' + customerId, sk: 'META' },
          ConsistentRead: true,
        })
      );
      const w = res.Item;
      if (!w) return null;
      return {
        walletId: w.walletId,
        availableBalance: Number(w.availableBalance ?? 0),
        lockedBalance: Number(w.lockedBalance ?? 0),
        currency: w.currency || 'IQD',
        status: w.status || 'ACTIVE',
        updatedAt: w.updatedAt || null,
      };
    } catch {
      return null;
    }
  }

  async function queryCustomerSupportSessions(customerId) {
    try {
      const res = await db.send(
        new ScanCommand({
          TableName: SUPPORT_SESSIONS_TABLE,
          FilterExpression: 'customerId = :uid OR userId = :uid',
          ExpressionAttributeValues: { ':uid': customerId },
          Limit: 100,
        })
      );
      return (res.Items || [])
        .map((s) => ({
          sessionId: s.sessionId || '',
          status: s.status || 'open',
          orderId: s.orderId || null,
          createdAt: s.createdAt || null,
          lastMessageAt: s.lastMessageAt || s.createdAt || null,
          unreadAgent: Number(s.unreadAgent ?? 0),
        }))
        .sort((a, b) => String(b.lastMessageAt || '').localeCompare(String(a.lastMessageAt || '')));
    } catch {
      return [];
    }
  }

  async function queryOrderCases(orders) {
    if (!QueryCommand || !orders.length) return { complaints: [], cashCases: [] };
    const complaints = [];
    const cashCases = [];
    for (const o of orders.slice(0, 15)) {
      try {
        const res = await db.send(
          new QueryCommand({
            TableName: HOLDS_TABLE,
            KeyConditionExpression: 'orderId = :oid',
            ExpressionAttributeValues: { ':oid': o.orderId },
            Limit: 20,
          })
        );
        for (const item of res.Items || []) {
          const sk = String(item.sk || '');
          if (sk.startsWith('COMPLAINT#') || item.caseType === 'CUSTOMER_POST_DELIVERY_CASE') {
            complaints.push({
              caseId: item.caseId || sk,
              orderId: o.orderId,
              orderNumber: o.orderNumber,
              state: item.state || item.status || 'OPEN',
              createdAt: item.createdAt || null,
              updatedAt: item.updatedAt || null,
            });
          } else if (sk.startsWith('CASH#') || sk.includes('REFUND') || item.kind === 'CUSTOMER_CASH_CASE') {
            cashCases.push({
              caseId: item.caseId || sk,
              orderId: o.orderId,
              orderNumber: o.orderNumber,
              state: item.state || item.status || 'OPEN',
              amount: Number(item.amount ?? item.remedyAmountIqd ?? 0),
              createdAt: item.createdAt || null,
            });
          }
        }
      } catch {
        // skip individual hold query failure
      }
    }
    return { complaints, cashCases };
  }

  return async (event) => {
    try {
      const method = event.httpMethod;
      const path = event.path || '';
      const listing = path === '/staff/customers' && method === 'GET';
      const detailMatch = path.match(/^\/staff\/customers\/([^/]+)$/);
      const subMatch = path.match(
        /^\/staff\/customers\/([^/]+)\/(account-deletion|status|profile|orders|wallet|support)$/
      );

      const isDetail = Boolean(detailMatch && method === 'GET');
      const subRoute = subMatch?.[2] || null;
      const isGetSub = Boolean(subMatch && method === 'GET' && ['account-deletion', 'orders', 'wallet', 'support'].includes(subRoute));
      const isPostSub = Boolean(subMatch && method === 'POST' && ['status', 'profile'].includes(subRoute));

      if (!listing && !isDetail && !isGetSub && !isPostSub) {
        fail('NOT_FOUND', 404);
      }

      let claims;
      try {
        const header = (event.headers?.Authorization || event.headers?.authorization || '').replace(/^Bearer\s+/i, '');
        claims = await verifyAccessToken(header);
      } catch {
        fail('UNAUTHORIZED', 401);
      }

      if (
        claims?.iss !== `https://cognito-idp.us-east-1.amazonaws.com/${POOL}` ||
        claims?.client_id !== CLIENT ||
        !claims?.sub ||
        claims.token_use !== 'access' ||
        !Number.isFinite(claims.exp) ||
        claims.exp * 1000 <= now()
      ) {
        fail('UNAUTHORIZED', 401);
      }

      const actor = (
        await db.send(
          new GetCommand({
            TableName: STAFF_TABLE,
            Key: { pk: 'EMPLOYEE#' + claims.sub, sk: 'PROFILE' },
            ConsistentRead: true,
          })
        )
      ).Item;

      if (
        !actor ||
        actor.employeeId !== claims.sub ||
        actor.status !== 'ACTIVE' ||
        !Number.isSafeInteger(actor.version) ||
        !Number.isInteger(claims.auth_time) ||
        (actor.minimumAuthTime || 0) > claims.auth_time
      ) {
        fail('EMPLOYEE_INACTIVE');
      }

      const live = await liveIdentity(claims);
      if (
        !live?.Enabled ||
        live.UserStatus !== 'CONFIRMED' ||
        live.UserAttributes?.find((x) => x.Name === 'sub')?.Value !== claims.sub ||
        !live.UserMFASettingList?.includes('SOFTWARE_TOKEN_MFA')
      ) {
        fail('ADMIN_MFA_REQUIRED');
      }

      if (!allowed(actor, 'customers.read')) {
        fail('PERMISSION_REQUIRED');
      }

      const canManageStatus =
        Array.isArray(actor.roles) && actor.roles.includes('bootstrap_admin');

      if (listing) {
        const q = event.queryStringParameters || {};
        if (Object.keys(q).some((k) => !['cursor'].includes(k))) {
          fail('INVALID_QUERY', 400);
        }
        let cursor;
        if (q.cursor) {
          try {
            if (q.cursor.length > 512) throw Error();
            cursor = JSON.parse(Buffer.from(q.cursor, 'base64url').toString());
            if (
              !cursor ||
              typeof cursor !== 'object' ||
              Object.keys(cursor).length !== 1 ||
              !validCustomerId(cursor.userId)
            ) {
              throw Error();
            }
          } catch {
            fail('INVALID_CURSOR', 400);
          }
        }

        const page = await db.send(
          new ScanCommand({
            TableName: CUSTOMERS_TABLE,
            Limit: 50,
            ExclusiveStartKey: cursor,
            ConsistentRead: true,
            ProjectionExpression:
              '#uid,#cid,#sub,#name,#full,#phone,#p2,#email,#status,#active,#deleted,#at,#req,#created,#updated',
            ExpressionAttributeNames: {
              '#uid': 'userId',
              '#cid': 'customerId',
              '#sub': 'cognitoSub',
              '#name': 'name',
              '#full': 'fullName',
              '#phone': 'phoneNumber',
              '#p2': 'phone',
              '#email': 'email',
              '#status': 'status',
              '#active': 'isActive',
              '#deleted': 'isDeleted',
              '#at': 'deletedAt',
              '#req': 'deletionRequestId',
              '#created': 'createdAt',
              '#updated': 'updatedAt',
            },
          })
        );

        const items = (page.Items || [])
          .filter((row) => !row.isDeleted && !row.deletedAt)
          .map(summarizeCustomer);

        const nextCursor = page.LastEvaluatedKey
          ? Buffer.from(JSON.stringify(page.LastEvaluatedKey)).toString('base64url')
          : null;

        return response(200, { items, nextCursor, canManageStatus });
      }

      const customerId = decodeURIComponent((detailMatch || subMatch)[1]);
      if (!validCustomerId(customerId)) {
        fail('INVALID_CUSTOMER_ID', 400);
      }

      const customer = (
        await db.send(
          new GetCommand({
            TableName: CUSTOMERS_TABLE,
            Key: { userId: customerId },
            ConsistentRead: true,
          })
        )
      ).Item;

      if (!customer || customer.isDeleted || customer.deletedAt) {
        fail('CUSTOMER_NOT_FOUND', 404);
      }

      const readDeletionRequest = async () => {
        const meta = (
          await db.send(
            new GetCommand({
              TableName: LIFECYCLE_TABLE,
              Key: { pk: 'ACCOUNT_LIFECYCLE#CUSTOMER#' + customerId, sk: 'META' },
              ConsistentRead: true,
            })
          )
        ).Item;
        if (!meta) return null;
        return {
          requestId: meta.requestId || customer.deletionRequestId || '',
          status: meta.status || 'PENDING_POLICY',
          updatedAt: meta.updatedAt || null,
          blockers: Array.isArray(meta.blockers) ? meta.blockers : [],
        };
      };

      if (subRoute === 'account-deletion') {
        return response(200, {
          customer: summarizeCustomer(customer),
          deletionRequest: await readDeletionRequest(),
        });
      }

      if (subRoute === 'orders') {
        const orders = await queryCustomerOrders(customerId);
        const deliveredOrders = orders.filter((o) => o.status === 'delivered').length;
        const cancelledOrders = orders.filter((o) => ['cancelled', 'rejected', 'expired'].includes(o.status)).length;
        const totalSpent = orders
          .filter((o) => o.status === 'delivered')
          .reduce((sum, o) => sum + (o.totalAmount || 0), 0);
        return response(200, {
          orders,
          summary: {
            totalOrders: orders.length,
            deliveredOrders,
            cancelledOrders,
            totalSpent,
            currency: orders[0]?.currency || 'IQD',
          },
        });
      }

      if (subRoute === 'wallet') {
        const [wallet, orders] = await Promise.all([
          queryCustomerWallet(customerId),
          queryCustomerOrders(customerId),
        ]);
        const { cashCases } = await queryOrderCases(orders);
        return response(200, {
          wallet,
          points: Number(customer.points ?? customer.loyaltyPoints ?? 0),
          cashCases,
        });
      }

      if (subRoute === 'support') {
        const [sessions, orders] = await Promise.all([
          queryCustomerSupportSessions(customerId),
          queryCustomerOrders(customerId),
        ]);
        const { complaints } = await queryOrderCases(orders);
        return response(200, { sessions, complaints });
      }

      if (isDetail) {
        const [deletionRequest, addresses] = await Promise.all([
          readDeletionRequest(),
          queryCustomerAddresses(customerId),
        ]);
        return response(200, {
          customer: {
            ...summarizeCustomer(customer),
            phoneVerified: Boolean(customer.phoneVerified),
            preferredLanguage: customer.preferredLanguage || 'ar',
            adminNotes: customer.adminNotes || '',
            suspensionReason: customer.suspensionReason || null,
            suspendedAt: customer.suspendedAt || null,
            suspendedBy: customer.suspendedBy || null,
          },
          addresses,
          deletionRequest,
          canManageStatus,
        });
      }

      // POST routes require admin management permission
      if (!canManageStatus) {
        fail('PERMISSION_REQUIRED', 403);
      }

      let body;
      try {
        body = JSON.parse(event.body || '{}');
      } catch {
        fail('INVALID_BODY', 400);
      }
      if (!body || Array.isArray(body) || typeof body !== 'object') {
        fail('INVALID_BODY', 400);
      }

      if (subRoute === 'profile') {
        const nextName = typeof body.name === 'string' ? body.name.trim() : '';
        const nextNotes = typeof body.adminNotes === 'string' ? body.adminNotes.trim() : '';
        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
        if (!nextName || nextName.length > 120 || nextNotes.length > 1000 || reason.length < 3 || reason.length > 500) {
          fail('INVALID_PROFILE_UPDATE', 400);
        }
        if (customer.deletionRequestId) {
          fail('ACCOUNT_CLOSING', 409);
        }
        const at = new Date(now()).toISOString();
        const beforeSummary = { ...summarizeCustomer(customer), adminNotes: customer.adminNotes || '' };
        const afterSummary = { ...beforeSummary, name: nextName, adminNotes: nextNotes, updatedAt: at };

        await db.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: CUSTOMERS_TABLE,
                  Key: { userId: customerId },
                  UpdateExpression: 'SET #name=:name, adminNotes=:notes, updatedAt=:at, updatedBy=:by',
                  ConditionExpression:
                    'attribute_exists(userId) AND attribute_not_exists(deletedAt) AND attribute_not_exists(deletionRequestId)',
                  ExpressionAttributeNames: { '#name': 'name' },
                  ExpressionAttributeValues: {
                    ':name': nextName,
                    ':notes': nextNotes,
                    ':at': at,
                    ':by': actor.employeeId,
                  },
                },
              },
              audit.write(
                STAFF_TABLE,
                actor,
                customerId,
                'CUSTOMER_PROFILE_UPDATED',
                beforeSummary,
                { ...afterSummary, reason },
                randomUUID()
              ),
            ],
          })
        );

        return response(200, { customer: afterSummary, canManageStatus });
      }

      // POST /staff/customers/{customerId}/status
      const decision = String(body.decision || '').toUpperCase();
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (!['SUSPENDED', 'ACTIVE'].includes(decision) || reason.length < 3 || reason.length > 500) {
        fail('INVALID_STATUS_DECISION', 400);
      }
      if (customer.deletionRequestId) {
        fail('ACCOUNT_CLOSING', 409);
      }

      const at = new Date(now()).toISOString();
      const isSuspend = decision === 'SUSPENDED';
      const beforeSummary = summarizeCustomer(customer);
      const afterSummary = { ...beforeSummary, status: decision, updatedAt: at };

      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: CUSTOMERS_TABLE,
                Key: { userId: customerId },
                UpdateExpression: isSuspend
                  ? 'SET #status=:status, isActive=:active, suspensionReason=:reason, suspendedAt=:at, suspendedBy=:by, updatedAt=:at'
                  : 'SET #status=:status, isActive=:active, updatedAt=:at REMOVE suspensionReason, suspendedAt, suspendedBy',
                ConditionExpression:
                  'attribute_exists(userId) AND attribute_not_exists(deletedAt) AND attribute_not_exists(deletionRequestId)',
                ExpressionAttributeNames: { '#status': 'status' },
                ExpressionAttributeValues: {
                  ':status': decision,
                  ':active': !isSuspend,
                  ':at': at,
                  ...(isSuspend ? { ':reason': reason, ':by': actor.employeeId } : {}),
                },
              },
            },
            audit.write(
              STAFF_TABLE,
              actor,
              customerId,
              isSuspend ? 'CUSTOMER_ACCOUNT_SUSPENDED' : 'CUSTOMER_ACCOUNT_REACTIVATED',
              beforeSummary,
              { ...afterSummary, reason },
              randomUUID()
            ),
          ],
        })
      );

      if (typeof setCustomerCognitoEnabled === 'function') {
        await setCustomerCognitoEnabled(customer.cognitoSub || customerId, !isSuspend);
      }

      return response(200, {
        customer: {
          ...afterSummary,
          suspensionReason: isSuspend ? reason : null,
          suspendedAt: isSuspend ? at : null,
          suspendedBy: isSuspend ? actor.employeeId : null,
        },
        canManageStatus,
      });
    } catch (e) {
      if (['TransactionCanceledException', 'ConditionalCheckFailedException'].includes(e.name)) {
        return response(409, { error: 'STATE_CHANGED' });
      }
      return response(e.status || 503, {
        error: e.status ? e.message : 'CUSTOMER_DIRECTORY_UNAVAILABLE',
      });
    }
  };
}

module.exports = { createCustomersApi, summarizeCustomer, summarizeOrder, normalizeStatus };
