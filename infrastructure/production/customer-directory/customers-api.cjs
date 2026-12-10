'use strict';

const { randomUUID } = require('node:crypto');
const { allowed } = require('../driver-review/catalog');
const audit = require('../driver-review/audit-trail');

const DEFAULT_STAFF_TABLE = 'wizz-production-PlatformStaff';
const DEFAULT_CUSTOMERS_TABLE = 'wizz-production-Customers';
const DEFAULT_LIFECYCLE_TABLE = 'wizz-production-AccountDeletion';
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

function createCustomersApi({
  db,
  verifyAccessToken,
  liveIdentity,
  GetCommand,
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
  const POOL = auth.poolId || DEFAULT_POOL;
  const CLIENT = auth.clientId || DEFAULT_CLIENT;

  return async (event) => {
    try {
      const method = event.httpMethod;
      const path = event.path || '';
      const listing = path === '/staff/customers' && method === 'GET';
      const detailMatch = path.match(/^\/staff\/customers\/([^/]+)$/);
      const subMatch = path.match(/^\/staff\/customers\/([^/]+)\/(account-deletion|status)$/);

      const isDetail = Boolean(detailMatch && method === 'GET');
      const isDeletion = Boolean(subMatch && subMatch[2] === 'account-deletion' && method === 'GET');
      const isStatusWrite = Boolean(subMatch && subMatch[2] === 'status' && method === 'POST');

      if (!listing && !isDetail && !isDeletion && !isStatusWrite) {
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

      if (isDeletion) {
        return response(200, {
          customer: summarizeCustomer(customer),
          deletionRequest: await readDeletionRequest(),
        });
      }

      if (isDetail) {
        return response(200, {
          customer: {
            ...summarizeCustomer(customer),
            suspensionReason: customer.suspensionReason || null,
            suspendedAt: customer.suspendedAt || null,
            suspendedBy: customer.suspendedBy || null,
          },
          deletionRequest: await readDeletionRequest(),
          canManageStatus,
        });
      }

      // POST /staff/customers/{customerId}/status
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

module.exports = { createCustomersApi, summarizeCustomer, normalizeStatus };
