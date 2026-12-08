'use strict';

const {DynamoDBClient} = require('@aws-sdk/client-dynamodb');
const {DynamoDBDocumentClient, GetCommand} = require('@aws-sdk/lib-dynamodb');
const {AdminGetUserCommand, CognitoIdentityProviderClient} = require('@aws-sdk/client-cognito-identity-provider');
const {CognitoJwtVerifier} = require('aws-jwt-verify');
const {createDeviceAuthority} = require('../../backend/wallet-service/src/productionBranchDeviceAuthority.ts');
const {manager} = require('../../backend/staff-service/commercial-party');
const devices = require('../../backend/wallet-service/merchant-runtime/functions/auth/branch_devices');
const {createAuthenticator} = require('./merchant-profile/authenticate.cjs');
const {createInbox, error} = require('../../backend/wallet-service/notification-worker/merchant-inbox');

const branchId = /^[A-Za-z0-9_-]{1,150}$/;
const route = '/merchant-notifications';
const header = (event, name) => {
  const matches = Object.entries(event.headers || {}).filter(([key]) => key.toLowerCase() === name);
  const multiple = Object.entries(event.multiValueHeaders || {}).find(([key]) => key.toLowerCase() === name);
  if (matches.length > 1 || (multiple && multiple[1].length !== 1)) throw error(400, 'INVALID_REQUEST');
  return matches[0]?.[1];
};
const respond = (statusCode, body) => ({
  statusCode, headers: {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'},
  body: JSON.stringify(body),
});

function createHandler({db, cognito, verify, env = process.env}) {
  const {STAGE:stage, MERCHANT_INBOX_TABLE:table, MERCHANT_INBOX_API_ID:apiId,
    MERCHANT_POOL:pool, MERCHANT_CLIENT:clientId} = env;
  const production = stage === 'production';
  const businesses = production ? 'wizz-production-Merchants' : 'WhizzMerchants_Businesses';
  const prefix = production ? 'wizz-production' : 'staging';
  const lifecycle = production ? 'wizz-production-AccountDeletion' : 'staging-AccountDeletion';
  const authenticate = createAuthenticator({cognito, AdminGetUserCommand, pool, clientId});
  const paired = createDeviceAuthority(db, env);
  const inbox = createInbox({db, table});
  const read = async (TableName, Key) => (await db.send(new GetCommand({TableName, Key, ConsistentRead: true}))).Item;

  async function authorize(event, branch) {
    const token = /^Bearer (\S+)$/i.exec(header(event, 'authorization') || '')?.[1];
    if (!token || token.length > 8200) throw error(401, 'UNAUTHORIZED');
    const session = header(event, 'x-staff-session');
    if (session !== undefined) {
      if (production || env.MERCHANT_STAFF_PERMISSION_MODE === 'CENTRAL') {
        const result = await paired(event, branch, ['orders.read']);
        return {branch, owner: result.actor.ownerId, subject: result.actor.subjectId, orders: true, scope: result.scopeHash};
      }
      if (token.split(':')[0] !== branch) throw error(403, 'BRANCH_SCOPE_REQUIRED');
      const binding = await devices.reception(db, token);
      const {s, m, authorization} = await devices.employeeAccess(db, {headers: {'X-Staff-Session': session}}, binding);
      if (binding.b.businessId !== branch || binding.b.isDeleted || binding.b.deletedAt || s.ownerId !== binding.b.ownerId ||
          !(authorization ? authorization.permissions.includes('orders.read') : ['MANAGER', 'RECEPTION'].includes(m.role))) {
        throw error(403, 'PERMISSION_REQUIRED');
      }
      return {branch, owner: binding.b.ownerId, subject: s.subjectId, orders: true,
        scope: [binding.d.version, s.sessionId, m.version, authorization?.policy.version].join(':')};
    }

    let claims;
    try { claims = await verify(token); }
    catch { throw error(401, 'UNAUTHORIZED'); }
    const {sub: subject} = await authenticate({requestContext: {authorizer: {claims}}});
    const [row, accountLock, branchLock] = await Promise.all([
      read(businesses, {businessId: branch}),
      read(lifecycle, {pk: 'ACCOUNT_LIFECYCLE#MERCHANT#' + subject, sk: 'META'}),
      read(lifecycle, {pk: 'BUSINESS_LIFECYCLE#MERCHANT#' + branch, sk: 'META'}),
    ]);
    if (!row?.ownerId || row.cognitoUserId !== row.ownerId || row.status !== 'approved' ||
      row.isDeleted || row.deletedAt || row.deletionRequestId || accountLock || branchLock) {
      throw error(403, 'BRANCH_SCOPE_REQUIRED');
    }
    if (row.ownerId === subject) return {branch, owner: subject, subject, orders: true, personal: true, scope: subject};
    const [ownerLock, member] = await Promise.all([
      read(lifecycle, {pk: 'ACCOUNT_LIFECYCLE#MERCHANT#' + row.ownerId, sk: 'META'}),
      read(prefix + '-MerchantPlatform', {pk: 'BRANCH#' + branch, sk: 'MEMBER#' + subject}),
    ]);
    const policy = member?.permissionSchema === 2
      ? await read(prefix + '-PlatformStaff', {pk: 'OPERATIONAL_SETTINGS#MERCHANT_STAFF_PERMISSIONS', sk: 'CURRENT'})
      : null;
    if (ownerLock || !manager(member, row, subject, policy)) throw error(403, 'BRANCH_SCOPE_REQUIRED');
    return {branch, owner: row.ownerId, subject, personal: true,
      scope: [row.ownerId, member.version, policy?.version].join(':')};
  }

  return async event => {
    if (!['staging', 'production'].includes(stage) || !table || !apiId || !pool || !clientId)
      return respond(503, {code: 'INBOX_UNAVAILABLE'});
    if (event.requestContext?.stage !== stage || event.requestContext.apiId !== apiId || event.resource !== route)
      return respond(404, {code: 'NOT_FOUND'});
    try {
      const method = event.httpMethod;
      if (!['GET', 'POST'].includes(method)) throw error(405, 'METHOD_NOT_ALLOWED');
      const query = event.queryStringParameters || {};
      if (!branchId.test(query.businessId || '') || Object.keys(query).some(key => !['businessId', 'cursor'].includes(key)) ||
          Object.values(event.multiValueQueryStringParameters || {}).some(values => values.length !== 1))
        throw error(400, 'INVALID_REQUEST');
      const actor = await authorize(event, query.businessId);
      if (method === 'GET') {
        const result = await inbox.list(actor, query.cursor);
        const current = await authorize(event, query.businessId);
        if (current.subject !== actor.subject || current.owner !== actor.owner || current.scope !== actor.scope)
          throw error(409, 'INBOX_SCOPE_CHANGED');
        return respond(200, result);
      }
      let input;
      try {
        if (event.isBase64Encoded || typeof event.body !== 'string' || event.body.length > 1024) throw Error();
        input = JSON.parse(event.body);
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error();
      } catch { throw error(400, 'INVALID_NOTIFICATION'); }
      return respond(200, await inbox.markRead(actor, input));
    } catch (cause) {
      const status = Number(cause.status ?? cause.statusCode);
      if (status >= 400 && status < 500) return respond(status, {code: cause.code || 'INBOX_ACCESS_DENIED'});
      console.error('Merchant inbox request failed', {method: event.httpMethod, name: cause.name});
      return respond(503, {code: 'INBOX_UNAVAILABLE'});
    }
  };
}

const db = DynamoDBDocumentClient.from(new DynamoDBClient({maxAttempts: 2}));
const userPoolId = process.env.MERCHANT_POOL;
const clientId = process.env.MERCHANT_CLIENT;
const verifier = userPoolId && clientId && CognitoJwtVerifier.create({userPoolId, clientId, tokenUse: 'id'});
exports.createHandler = createHandler;
exports.handler = createHandler({db, cognito: new CognitoIdentityProviderClient({maxAttempts: 2}),
  verify: token => verifier.verify(token)});
