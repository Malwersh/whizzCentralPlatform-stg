'use strict';
const {createHash}=require('node:crypto');
const {GetCommand}=require('@aws-sdk/lib-dynamodb');
const stagingTables = {
  pushTokens: process.env.PUSH_TOKENS_TABLE,
  platform: 'staging-MerchantPlatform',
  merchants: 'WhizzMerchants_Businesses',
  deletion: 'staging-AccountDeletion',
};
const get = async (db, TableName, Key) =>
  (await db.send(new GetCommand({TableName, Key, ConsistentRead: true}))).Item;

async function merchantBranchNoticeAllowed(db, item, branch, tables = stagingTables) {
  if (!/^[A-Za-z0-9_-]{1,150}$/.test(branch || '') ||
      !/^[A-Za-z0-9_-]{1,150}$/.test(item.driverId || '')) return false;
  if (item.type === 'merchant_exception_financial_updated' &&
      (item.branchId !== branch || !/^EXCEPTION_FINANCIAL_NOTICE#[a-f0-9]{64}$/.test(item.eventId || ''))) return false;
  if (item.type === 'merchant_payout_updated') {
    if (item.branchId !== branch || !/^MPO:[a-f0-9]{48}$/.test(item.payoutId || '')) return false;
    const payout = await get(db, tables.platform, {pk: 'MERCHANT_PAYOUT#' + branch, sk: item.payoutId});
    if (!payout || payout.ownerId !== item.driverId || payout.branchId !== branch ||
        payout.version !== item.payoutVersion || payout.status !== item.payoutStatus) return false;
  }
  const [business, accountLock, branchLock] = await Promise.all([
    get(db, tables.merchants, {businessId: branch}),
    get(db, tables.deletion, {pk: 'ACCOUNT_LIFECYCLE#MERCHANT#' + item.driverId, sk: 'META'}),
    get(db, tables.deletion, {pk: 'BUSINESS_LIFECYCLE#MERCHANT#' + branch, sk: 'META'}),
  ]);
  return business?.ownerId === item.driverId && business.cognitoUserId === item.driverId &&
    business.status === 'approved' && !business.isDeleted && !business.deletedAt && !business.deletionRequestId &&
    !accountLock && !branchLock;
}

async function merchantFinancialDeviceAllowed(db, item, record, now, tables = stagingTables) {
  if (item.recipientApp !== 'merchant') return true;
  const active = row => row?.subjectId === item.driverId && row.app === 'merchant' &&
    Number.isFinite(row.ttl) && row.ttl > Math.floor(now / 1000);
  if (!record.token || !active(record)) return false;
  const live = await get(db, tables.pushTokens, {token: record.token});
  if (!active(live)) return false;
  const preference = await get(db, tables.platform, {pk: 'MERCHANT_FINANCIAL_PUSH#' + item.driverId,
    sk: createHash('sha256').update(record.token).digest('hex')});
  if (preference?.enabled !== true || preference.subjectId !== item.driverId) return false;
  return merchantBranchNoticeAllowed(db, item, preference.branchId, tables);
}
module.exports = {merchantFinancialDeviceAllowed, merchantBranchNoticeAllowed};
