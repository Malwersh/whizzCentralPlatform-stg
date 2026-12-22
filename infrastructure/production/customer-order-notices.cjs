'use strict';

const {GetCommand, PutCommand, QueryCommand} = require('@aws-sdk/lib-dynamodb');
const {createHash} = require('node:crypto');
const {content} = require('../../backend/src/handlers/order-arrival-content');
const {build} = require('../../backend/src/utils/customer-inbox');
const {withoutAlert} = require('../../backend/src/handlers/customer-notification-preferences-448');
const table = name => 'wizz-production-' + name;
const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,150}$/.test(value);

function createHandler({db, messaging, now = Date.now}) {
  const read = async (name, Key) =>
    (await db.send(new GetCommand({TableName:table(name), Key, ConsistentRead:true}))).Item;
  const active = row => row && row.isActive !== false && !row.isDeleted && !row.deletedAt && !row.deletionRequestId;

  return async event => {
    if (event?.source !== 'wizz.production-customer-order-status' ||
        event.schemaVersion !== 1 || !valid(event.orderId) ||
        Object.keys(event).sort().join(',') !== 'orderId,schemaVersion,source') throw Error('INVALID_ORDER_NOTICE_EVENT');

    const {orderId} = event;
    const order = await read('Orders', {PK:'ORDER#'+orderId, SK:'META'});
    const subjectId = order?.userSub;
    if (!active(order) || order.orderId !== orderId || !valid(subjectId) ||
        order.userId !== subjectId || order.isGuestOrder || typeof order.status !== 'string') return {sent:0};

    const owner = async () => {
      const profile = await read('Customers', {userId:subjectId});
      if (!active(profile) || profile.userId !== subjectId || (profile.cognitoSub ?? subjectId) !== subjectId ||
          await read('AccountDeletion', {pk:'ACCOUNT_LIFECYCLE#CUSTOMER#'+subjectId,sk:'META'})) return null;
      return profile;
    };
    if (!await owner()) return {sent:0};

    const tracking = content(order, now());
    const orderNumber = valid(order.orderNumber) ? order.orderNumber : orderId;
    const title = tracking.statusLabel;
    const terminalStatus = ['delivered', 'cancelled', 'expired', 'rejected', 'returned'].includes(order.status);
    const storeName = typeof tracking.storeName === 'string' && tracking.storeName.trim()
      ? tracking.storeName.trim()
      : (typeof order.businessName === 'string' ? order.businessName.trim() : '');
    const bodyParts = [];
    if (storeName) bodyParts.push(`من ${storeName}`);
    if (!terminalStatus && tracking.etaText) bodyParts.push(tracking.etaText);
    const body = bodyParts.length ? bodyParts.join(' · ') : 'افتح التطبيق لعرض التفاصيل';
    const at = new Date(now()).toISOString();
    const updatedAt = order.updatedAt ?? order.createdAt ?? at;
    const notice = build({subjectId, eventKey:JSON.stringify([orderId,order.status,order.returnStatus,updatedAt]),
      type:'order_update', title, body, orderId, orderNumber, at});
    try {
      await db.send(new PutCommand({TableName:table('WalletNotifications'),Item:notice,
        ConditionExpression:'attribute_not_exists(eventId)'}));
    } catch (error) {
      if (error.name !== 'ConditionalCheckFailedException') throw error;
      return {sent:0,duplicate:true};
    }

    const collapse = 'order:' + createHash('sha256').update(orderId).digest('hex').slice(0,48);
    let cursor, sent = 0, failed = 0;
    do {
      const page = await db.send(new QueryCommand({TableName:table('PushDeviceTokens'),IndexName:'SubjectIdIndex',
        KeyConditionExpression:'subjectId=:subject',ExpressionAttributeValues:{':subject':subjectId},
        ExclusiveStartKey:cursor,Limit:40}));
      for (const item of page.Items ?? []) {
        if (typeof item.token !== 'string' || !item.token || item.token.length > 4096) continue;
        const device = await read('PushDeviceTokens', {token:item.token});
        if (!active(device) || device.disabled || device.app !== 'user' || device.env !== 'production' ||
            device.subjectId !== subjectId || !Number.isFinite(device.ttl) || device.ttl <= now()/1000) continue;
        const profile = await owner();
        if (!profile) return {sent,failed};
        const current = await read('Orders', {PK:'ORDER#'+orderId, SK:'META'});
        if (!active(current) || current.userSub !== subjectId || current.userId !== subjectId ||
            current.status !== order.status || current.returnStatus !== order.returnStatus ||
            (current.updatedAt ?? current.createdAt ?? at) !== updatedAt) return {sent,failed};
        const data = {eventId:notice.eventId, subjectId, userId:subjectId, orderId, orderNumber,
          title, body, type:'order_update', action:'order_status_update', status:order.status, updatedAt};
        let message = {token:device.token, notification:{title,body}, data,
          android:{priority:'high',collapseKey:collapse,notification:{channelId:'order_updates',sound:'default'}},
          apns:{headers:{'apns-priority':'10','apns-push-type':'alert','apns-collapse-id':collapse},
            payload:{aps:{sound:'default'}}}};
        if (device.platform==='android' && device.orderTrackingVersion===1) {
          message = {token:device.token,data:{...data,tracking:JSON.stringify({...tracking,orderId,updatedAt})},
            android:{priority:'high',collapseKey:collapse,ttl:3600000}};
        }
        if (profile.notification_settings?.order_notifications === false) message = withoutAlert(message);
        try {
          await (await messaging()).send(message);
          sent++;
        } catch (error) {
          failed++;
          console.warn('CUSTOMER_ORDER_NOTICE_SEND_FAILED', {
            code:/^messaging\/[a-z-]+$/.test(error.code ?? '') ? error.code : 'DELIVERY_UNKNOWN',
          });
        }
      }
      cursor = page.LastEvaluatedKey;
    } while (cursor);
    return {sent,failed};
  };
}

let handler;
exports.createHandler = createHandler;
exports.handler = event => {
  if (process.env.ENVIRONMENT !== 'production' || process.env.AWS_REGION !== 'us-east-1') {
    throw Error('CUSTOMER_ORDER_NOTICE_NOT_CONFIGURED');
  }
  if (!handler) {
    const {DynamoDBClient} = require('@aws-sdk/client-dynamodb');
    const {DynamoDBDocumentClient} = require('@aws-sdk/lib-dynamodb');
    const {getMessaging} = require('../../backend/src/utils/firebase');
    handler = createHandler({db:DynamoDBDocumentClient.from(new DynamoDBClient({maxAttempts:2})),messaging:getMessaging});
  }
  return handler(event);
};
