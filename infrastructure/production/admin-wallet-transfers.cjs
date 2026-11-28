'use strict';
const {CognitoIdentityProviderClient} = require('@aws-sdk/client-cognito-identity-provider');
const {docClient} = require('../../backend/wallet-service/src/db');
const {createExceptionStaffAuthority} = require('../../backend/wallet-service/src/exceptionStaffAuthority');
const {allowed} = require('../../backend/staff-service/catalog');
const {financialStaff} = require('../../backend/wallet-service/src/staffAccess');
const {listTransferRequests,requestTransfer,approveTransfer} = require('../../backend/wallet-service/src/transferService');
const {equal} = require('../../backend/wallet-service/src/driverFinancialTransaction');

const cognito = new CognitoIdentityProviderClient({region:'us-east-1'});
const actions = new Map([
  ['GET /staff/wallet-transfers','list'],
  ['POST /staff/wallet-transfers','request'],
  ['POST /staff/wallet-transfers/approve','approve'],
]);
const errors = new Map([
  ['UNAUTHORIZED',401],['EXCEPTION_PERMISSION_REQUIRED',403],['EXCEPTION_EMPLOYEE_UNAVAILABLE',403],
  ['REAUTH_REQUIRED',403],['STAFF_PERMISSION_REQUIRED',403],['STAFF_APPROVAL_LIMIT',403],
  ['SECOND_APPROVER_REQUIRED',403],['REQUESTER_PERMISSION_CHANGED',403],['NOT_FOUND',404],
  ['INVALID_TRANSFER',400],['TRANSFERS_DISABLED',409],['TRANSFER_CONFLICT',409],
  ['TRANSFER_STATE',409],['TRANSFER_SETTINGS_CHANGED',409],['WALLET_UNAVAILABLE',409],
  ['INSUFFICIENT_AVAILABLE_BALANCE',409],['BALANCE_LIMIT',409],['TRANSFER_CONCURRENT_OR_LIMIT',409],
]);
const response = (statusCode, value) => ({
  statusCode, headers:{'Content-Type':'application/json','Cache-Control':'no-store'}, body:JSON.stringify(value),
});

exports.handler = async event => {
  const action = actions.get(event.httpMethod+' '+event.path);
  if (process.env.ENVIRONMENT !== 'production' || event.requestContext?.stage !== 'production' || !action) {
    return response(404,{error:'NOT_FOUND'});
  }
  const auth = event.headers?.authorization ?? event.headers?.Authorization;
  const token = typeof auth === 'string' && auth.length <= 16007 && /^Bearer ([^\s]+)$/i.exec(auth)?.[1];
  if (!token) return response(401,{error:'UNAUTHORIZED'});
  try {
    const staff = createExceptionStaffAuthority({db:docClient,cognito,accessToken:token});
    const identity = await staff.authenticate();
    const before = await staff.readCash(identity);
    if (action === 'list') {
      const cursor = event.queryStringParameters?.cursor;
      if (cursor !== undefined && (typeof cursor !== 'string' || !/^[A-Za-z0-9_-]{1,2048}$/.test(cursor))) {
        return response(400,{error:'INVALID_TRANSFER'});
      }
      const result = await listTransferRequests(cursor);
      const after = await staff.readCash(await staff.authenticate());
      if (!equal(before.guard,after.guard)) return response(403,{error:'FORBIDDEN'});
      return response(200,{...result, executionEnabled:process.env.ADMIN_WALLET_TRANSFERS_ENABLED==='true',
        canRequest:allowed(after.employee,'finance.request'),canApprove:allowed(after.employee,'finance.approve'),
        approvalLimit:after.employee.approvalLimit ?? 0,
        canApproveOwn:after.employee.roles?.includes('bootstrap_admin')===true,
        subjectId:identity.subjectId});
    }
    const permission = action === 'request' ? 'finance.request' : 'finance.approve';
    await financialStaff(identity.subjectId,permission);
    if (process.env.ADMIN_WALLET_TRANSFERS_ENABLED !== 'true') return response(409,{error:'TRANSFERS_DISABLED'});
    let input;
    try {
      if (event.isBase64Encoded || typeof event.body !== 'string' || Buffer.byteLength(event.body)>4096) throw Error();
      input = JSON.parse(event.body);
      const keys = Object.keys(input).sort().join(',');
      if (keys !== (action === 'request' ? 'amount,reason,recipientWalletId,requestId' : 'requestId')) throw Error();
    } catch {
      return response(400,{error:'INVALID_TRANSFER'});
    }
    const {auth_time: authTime} = JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString());
    const actor = {id:identity.subjectId,type:'FINANCE',authTime,staffVersion:before.employee.version,allowOwnApproval:before.employee.roles?.includes('bootstrap_admin')===true};
    const result = action === 'request' ? await requestTransfer(actor,input) : await approveTransfer(actor,input.requestId);
    return response(200,result);
  } catch (error) {
    const status = errors.get(error.code);
    if (!status) console.warn('ADMIN_WALLET_TRANSFER_FAILURE',{name:error.name,requestId:event.requestContext?.requestId});
    return response(status || 503,{error:status ? error.code : 'TRANSFER_UNAVAILABLE'});
  }
};
