'use strict';
const {CognitoIdentityProviderClient} = require('@aws-sdk/client-cognito-identity-provider');
const {docClient} = require('../../backend/wallet-service/src/db');
const {createExceptionStaffAuthority} = require('../../backend/wallet-service/src/exceptionStaffAuthority');
const {reconciliationReport} = require('../../backend/wallet-service/src/reconciliation');
const {equal} = require('../../backend/wallet-service/src/driverFinancialTransaction');

const cognito = new CognitoIdentityProviderClient({region:'us-east-1'});
const response = (statusCode, value) => ({
  statusCode, headers:{'Content-Type':'application/json','Cache-Control':'no-store'}, body:JSON.stringify(value),
});
exports.handler = async event => {
  if (event.requestContext?.stage !== 'production' || event.httpMethod !== 'GET' ||
      event.path !== '/staff/wallet-reconciliation') return response(404,{error:'NOT_FOUND'});
  const auth = event.headers?.authorization ?? event.headers?.Authorization;
  const token = typeof auth === 'string' && auth.length <= 16007 && /^Bearer ([^\s]+)$/i.exec(auth)?.[1];
  if (!token) return response(401,{error:'UNAUTHORIZED'});
  try {
    const staff = createExceptionStaffAuthority({db:docClient,cognito,accessToken:token});
    const actor = await staff.authenticate();
    const before = await staff.readCash(actor);
    const report = await reconciliationReport();
    const after = await staff.readCash(await staff.authenticate());
    if (!equal(before.guard,after.guard)) return response(403,{error:'FORBIDDEN'});
    return response(200,report);
  } catch (error) {
    if (error.code === 'UNAUTHORIZED') return response(401,{error:'UNAUTHORIZED'});
    if (['EXCEPTION_PERMISSION_REQUIRED','EXCEPTION_EMPLOYEE_UNAVAILABLE'].includes(error.code)) {
      return response(403,{error:'FORBIDDEN'});
    }
    return response(503,{error:'WALLET_RECONCILIATION_UNAVAILABLE'});
  }
};
