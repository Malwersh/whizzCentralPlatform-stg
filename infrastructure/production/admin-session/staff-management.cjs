'use strict';

const shared = require('../../../backend/staff-service/staff-management');
const { allowed } = require('../../../backend/staff-service/catalog');
const companyAccounts = require('../../../backend/staff-service/company-accounts');
const auditTrail = require('../../../backend/staff-service/audit-trail');

function matches(event) {
  return shared.matches(event.httpMethod, event.path);
}

function createStaffManagement({ db, cognito, GetCommand, pool, table, regionsTable, financeAuditTable, companyAccountsEnabled = false, response, now }) {
  if (table !== 'wizz-production-PlatformStaff' || !regionsTable?.startsWith('wizz-production-')) {
    throw Error('PRODUCTION_STAFF_BINDINGS_REQUIRED');
  }

  if (financeAuditTable && financeAuditTable !== 'wizz-production-AuditLog') {
    throw Error('PRODUCTION_AUDIT_BINDING_REQUIRED');
  }

  const fail = (code, status = 403) => Object.assign(Error(code), { status });
  const key = id => ({ pk: 'EMPLOYEE#' + id, sk: 'PROFILE' });
  const validId = id => typeof id === 'string' &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
  const employee = async id =>
    (await db.send(new GetCommand({ TableName: table, Key: key(id), ConsistentRead: true }))).Item;
  const guard = person => ({
    ConditionCheck: {
      TableName: table,
      Key: key(person.employeeId),
      ConditionExpression: '#version = :version AND #status = :active',
      ExpressionAttributeNames: { '#version': 'version', '#status': 'status' },
      ExpressionAttributeValues: { ':version': person.version, ':active': 'ACTIVE' },
    },
  });
  const validateRegions = async assignment => {
    for (const regionId of assignment.scope.regionIds) {
      const { Item } = await db.send(new GetCommand({
        TableName: regionsTable, Key: { regionId }, ConsistentRead: true,
        ProjectionExpression: 'regionId',
      }));
      if (!Item) throw fail('UNKNOWN_REGION', 400);
    }
  };

  return {
    matches: event => matches(event) || (companyAccountsEnabled && event.path === companyAccounts.PATH &&
      ['GET', 'POST'].includes(event.httpMethod)),
    async route(event, actor, claims) {
      let input;
      if (event.httpMethod === 'POST') {
        try {
          input = JSON.parse(event.body || '{}');
          if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error();
        } catch {
          throw fail('INVALID_BODY', 400);
        }
      }
      const requirePermission = permission => {
        if (!allowed(actor, permission)) throw fail('PERMISSION_REQUIRED');
      };
      const recent = () => {
        if (now() / 1000 - claims.auth_time > 300) throw fail('REAUTH_REQUIRED');
      };
      const audit = (id, action, before, after, requestId) =>
        auditTrail.write(table, actor, id, action, before, after, requestId);
      if(companyAccountsEnabled && event.path===companyAccounts.PATH){
        const data=await companyAccounts.route({
          db, table, employee, guard, audit, recent, claims, allowed, enrolled:true,
          environment:'production', query:event.queryStringParameters, now, deadline:now()+17000,
        },actor,event.httpMethod,event.path,input);
        return response(200,data);
      }
      const result = await shared.route({
        db, cognito, table, regionsTable, pool, financeAuditTable, employee, key, guard, audit,
        validateRegions, recent, requirePermission, response, fail, validId,
      }, event, actor, claims, true, input);
      return result;
    },
  };
}

module.exports = { createStaffManagement };
