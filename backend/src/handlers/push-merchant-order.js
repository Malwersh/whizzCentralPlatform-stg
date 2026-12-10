const { createHash } = require('node:crypto');
const { merchantOrderNotice } = require('../utils/merchant-order-notice-copy');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');

const { recordNotice } = require('../../wallet-service/notification-worker/merchant-inbox');
const { getMessaging } = require('../utils/firebase');
const { ok, badRequest, unauthorized, serverError, corsHeaders } = require('../utils/http');

const dynamodb = DynamoDBDocumentClient.from(
  new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' })
);

const TOKENS_TABLE = process.env.PUSH_TOKENS_TABLE;
const INTERNAL_API_KEY = String(process.env.NOTIFICATIONS_INTERNAL_KEY || '').trim();

function getHeader(event, name) {
  const headers = event.headers || {};
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === target) return v;
  }
  return undefined;
}

function toStringMap(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    out[String(k)] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return out;
}

exports.sendMerchantOrder = async (event) => {
  if(event?.action==='commercial_notice'&&!event.httpMethod&&!event.requestContext)return require('../utils/commercial-sharing-push').send(event,{db:dynamodb,getMessaging,tokensTable:TOKENS_TABLE});
  if(['ownership_invitation','ownership_accepted','ownership_completed'].includes(event?.action)&&!event.httpMethod&&!event.requestContext&&process.env.STAGE==='staging'){
    if(event.action==='ownership_accepted'&&event.organizationId!==process.env.OWNERSHIP_ACCEPTANCE_ORGANIZATION_ID){
      return {skipped:true};
    }
    return require('../utils/ownership-invitation-push').send(event,{db:dynamodb,getMessaging,tokensTable:TOKENS_TABLE});
  }
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: corsHeaders, body: '' };
  }

  if (!TOKENS_TABLE) return serverError('Missing PUSH_TOKENS_TABLE');
  if (!INTERNAL_API_KEY) return serverError('Missing NOTIFICATIONS_INTERNAL_KEY');

  const providedKey = String(getHeader(event, 'x-internal-key') || '').trim();
  if (!providedKey || providedKey !== INTERNAL_API_KEY) {
    return unauthorized('Invalid internal key');
  }

  try {
    const body = JSON.parse(event.body || '{}');

    let subjectId = String(body.subjectId || body.merchantUserId || '').trim();
    const businessId = body.businessId ? String(body.businessId).trim() : '';
    const action = String(body.action || body.event || '').trim().toLowerCase();
    const orderId = String(body.orderId || '').trim();

    const orderNumber = body.orderNumber ? String(body.orderNumber).trim() : '';
    const businessName = body.businessName ? String(body.businessName).trim() : '';

    if (!subjectId && !businessId) return badRequest('Missing subjectId or businessId');
    if (!action) return badRequest('Missing action');
    if (!orderId) return badRequest('Missing orderId');

    const devicePolicy=require('../utils/branch-device-push');
    let items;
    if(businessId&&process.env.STAGE==='staging'){
      const targets=await devicePolicy.merchantOrderTargets(dynamodb,TOKENS_TABLE,businessId);
      items=targets.items;
      subjectId=targets.ownerId||'';
    }else{
      const tokensResp=await dynamodb.send(new QueryCommand({
        TableName: TOKENS_TABLE,
        IndexName: businessId ? 'BusinessIdIndex' : 'SubjectIdIndex',
        KeyConditionExpression: businessId ? 'businessId = :bid' : 'subjectId = :sid',
        ExpressionAttributeValues: businessId ? { ':bid': businessId } : { ':sid': subjectId }
      }));
      items=tokensResp.Items||[];
    }
    const notification = merchantOrderNotice(action, body.status, orderNumber, {
      itemsCount: body.itemsCount ?? (Array.isArray(body.items) ? body.items.length : undefined),
      totalAmount: body.totalAmount ?? body.total,
    });
    const collapseId = createHash('sha256').update(JSON.stringify([
      orderId, action, body.eventId ?? body.cancellationRequestId ?? body.status ?? '',
    ])).digest('hex');
    if (businessId && subjectId && process.env.STAGE === 'staging' && process.env.MERCHANT_INBOX_TABLE) {
      const read = async (TableName, Key, ProjectionExpression, ExpressionAttributeNames) =>
        (await dynamodb.send(new GetCommand({TableName, Key, ConsistentRead:true,
          ProjectionExpression, ExpressionAttributeNames}))).Item;
      const [branch, accountLock, branchLock] = await Promise.all([
        read('WhizzMerchants_Businesses', {businessId},
          'ownerId,cognitoUserId,#s,deletionRequestId,isDeleted,deletedAt', {'#s':'status'}),
        read('staging-AccountDeletion', {pk:'ACCOUNT_LIFECYCLE#MERCHANT#'+subjectId,sk:'META'}, 'pk'),
        read('staging-AccountDeletion', {pk:'BUSINESS_LIFECYCLE#MERCHANT#'+businessId,sk:'META'}, 'pk'),
      ]);
      if (branch?.ownerId === subjectId && branch.cognitoUserId === subjectId && branch.status === 'approved' &&
          !branch.isDeleted && !branch.deletedAt && !branch.deletionRequestId && !accountLock && !branchLock) {
        await recordNotice(dynamodb, {branch:businessId, owner:subjectId, eventId:'order:'+collapseId,
          type:'merchant_order', ...notification, data:{action,orderId,orderNumber,
            cancellationRequestId:body.cancellationRequestId}});
      }
    }
    const merchantItems=[];
    for(const item of items.filter(it=>String(it?.app||'').toLowerCase()==='merchant')){
      try{if(await devicePolicy.allowed(dynamodb,item))merchantItems.push(item);}catch(_){/* A device whose live authorization cannot be read receives nothing. */}
    }
    const tokens = Array.from(new Set(merchantItems.map((it) => it.branchDeviceId?it.fcmToken:it.token).filter(Boolean)));

    if (tokens.length === 0) {
      return ok({
        success: false,
        error: businessId
          ? 'No merchant tokens registered for businessId'
          : 'No merchant tokens registered for subjectId',
        subjectId: subjectId || undefined,
        businessId: businessId || undefined,
        tokensCount: 0,
        totalTokensForTarget: Array.from(new Set(items.map((it) => it.token).filter(Boolean))).length
      });
    }

    const data = toStringMap({
      type: 'merchant_order',
      action,
      subjectId: subjectId || '',
      businessId,
      businessName,
      orderId,
      orderNumber,
      eventId:body.eventId, status:body.status, cancellationState:body.cancellationState, cancellationVersion:body.cancellationVersion, cancellationRequestId:body.cancellationRequestId, caseId:body.caseId,
      updatedAt: body.updatedAt || new Date().toISOString(),
    });

    const messaging = await getMessaging();

    const multicastMessage = {
      tokens,
      notification,
      data,
      android: {
        collapseKey: collapseId,
        priority: 'high',
        notification: {
          sound: 'default',
          channelId: 'merchant_orders',
        }
      },
      apns: {
        headers: {
          'apns-priority': '10',
          'apns-push-type': 'alert',
          'apns-collapse-id': collapseId,
        },
        payload: {
          aps: {
            sound: 'default'
          }
        }
      }
    };

    const { readPolicy, soundFile } = require('./notification-sound-policy');
    const soundPolicy = action === 'new_order' ? await readPolicy(dynamodb) : null;
    const deviceTokens=new Set(merchantItems.filter(it=>it.branchDeviceId).map(it=>it.fcmToken));
    const groups=[{tokens:tokens.filter(t=>!deviceTokens.has(t)),device:false},{tokens:tokens.filter(t=>deviceTokens.has(t)),device:true}];
    const result={responses:[],successCount:0,failureCount:0};
    const orderedTokens=[];
    for(const group of groups){
      if(!group.tokens.length)continue;
      const byFile=new Map();
      for (const token of group.tokens) {
        const row = merchantItems.find(it => (it.fcmToken ?? it.token) === token);
        const file = soundPolicy
          ? soundFile(soundPolicy, 'merchantNewOrder', row?.soundEnabled !== false, row?.soundReady ?? [])
          : null;
        const key = file ?? '';
        if (!byFile.has(key)) byFile.set(key, []);
        byFile.get(key).push(token);
      }
      for(const [file,chosen] of byFile){
        const base=group.device?devicePolicy.deviceMessage(multicastMessage,chosen):{...multicastMessage,tokens:chosen};
        const payload=require('../utils/notification-sound-message').applySound(base,file||null,'merchant_orders');
        const sent=await messaging.sendEachForMulticast(payload);orderedTokens.push(...chosen);result.responses.push(...sent.responses);result.successCount+=sent.successCount;result.failureCount+=sent.failureCount;
      }
    }

    const failures = [];
    result.responses.forEach((r, i) => {
      if (!r.success) {
        const err = r.error;
        failures.push({
          token: orderedTokens[i],
          code: err?.code,
          errorInfoCode: err?.errorInfo?.code,
          errorInfoMessage: err?.errorInfo?.message,
          message: err?.message || String(err)
        });
      }
    });

    return ok({
      success: true,
      subjectId,
      action,
      orderId,
      tokensCount: tokens.length,
      successCount: result.successCount,
      failureCount: result.failureCount,
      failures: failures.slice(0, 10)
    });
  } catch (e) {
    console.error('push-merchant-order.sendMerchantOrder error', e);
    return serverError('Failed to send merchant order push', { details: e?.message || String(e) });
  }
};
