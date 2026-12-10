'use strict';

const {createHash} = require('node:crypto');
const {TransactWriteCommand} = require('@aws-sdk/lib-dynamodb');

const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_:#.-]{0,149}$/.test(value);

function notice(driverId, type, reference, createdAt, title, body) {
    if (!validId(driverId) || !validId(reference) || !Number.isFinite(Date.parse(createdAt))) {
        throw Error('INVALID_DRIVER_INBOX_EVENT');
    }
    const digest = createHash('sha256').update(JSON.stringify([type, driverId, reference])).digest('hex');
    return {
        eventId: 'DRIVER_INBOX#' + digest,
        driverId, recipientApp: 'driver', type, title, body, createdAt,
        deliveryStatus: 'STORED',
        ttl: Math.floor(Date.parse(createdAt) / 1000) + 30 * 86400,
    };
}

function put(TableName, Item) {
    return {Put: {TableName, Item, ConditionExpression: 'attribute_not_exists(eventId)'}};
}

function openDriver(TableName, driverId) {
    return {ConditionCheck: {
        TableName, Key: {pk: 'ACCOUNT_LIFECYCLE#DRIVER#' + driverId, sk: 'META'},
        ConditionExpression: 'attribute_not_exists(pk)',
    }};
}

function supportReply(session, message, inboxTable, lifecycleTable, sessionUpdate) {
    if (session?.userType !== 'driver' || message.senderType !== 'agent') return [];
    const driverId = session.driverId;
    if (!validId(driverId) || session.userId !== driverId) return [];
    const rawText = typeof message?.text === 'string' ? message.text.replace(/\s+/g, ' ').trim() : '';
    const replyBody = rawText
        ? (rawText.length > 160 ? rawText.slice(0, 159) + '…' : rawText)
        : (message?.attachment || message?.attachmentId ? 'أرفق فريق الدعم صورة.' : 'وصل رد على محادثتك.');
    const item = notice(driverId, 'support_reply', message.messageId, message.createdAt,
        'رد جديد من الدعم', replyBody);
    sessionUpdate.ConditionExpression += ' AND driverId=:inboxDriver AND userId=:inboxDriver AND userType=:inboxRole';
    Object.assign(sessionUpdate.ExpressionAttributeValues, {':inboxDriver': driverId, ':inboxRole': 'driver'});
    return [openDriver(lifecycleTable, driverId), put(inboxTable, item)];
}

function nameReview(inboxTable, lifecycleTable, profile, requestId, approved, reviewedAt) {
    const subject = profile.cognitoSub ?? profile.driverId;
    const item = notice(subject, 'driver_name_change_reviewed', requestId, reviewedAt,
        approved ? 'تم اعتماد تغيير اسمك' : 'لم يُعتمد تغيير اسمك',
        'افتح ملفك الشخصي للاطلاع على نتيجة المراجعة.');
    return [
        ...(subject === profile.driverId ? [] : [openDriver(lifecycleTable, subject)]),
        put(inboxTable, item),
    ];
}

async function recordOffer(db, env, data, at) {
    if (!env.DRIVER_INBOX_TABLE) return;
    const production = env.STAGE === 'production';
    const inbox = production ? 'wizz-production-WalletNotifications' : 'staging-WalletNotifications';
    const lifecycle = production ? 'wizz-production-AccountDeletion' : 'staging-AccountDeletion';
    if ((!production && env.STAGE !== 'staging') || env.DRIVER_INBOX_TABLE !== inbox ||
        ![data.dispatchDriverId, data.driverId, data.cycleId, data.offerId].every(validId)) {
        throw Error('DRIVER_INBOX_BINDING_REQUIRED');
    }
    if (!(Date.parse(data.expiresAt) > at)) return;
    const item = notice(data.driverId, data.type, data.offerId, new Date(at).toISOString(),
        'عرض توصيل جديد', 'راجع العرض في قائمة العروض.');
    item.offerId = data.offerId;
    item.expiresAt = data.expiresAt;
    const transaction = [
        ...[...new Set([data.driverId, data.dispatchDriverId])].map(id => openDriver(lifecycle, id)),
        put(inbox, item),
    ];
    try {
        await db.send(new TransactWriteCommand({TransactItems: transaction}));
    } catch (error) {
        const reasons = error.CancellationReasons ?? [];
        if (error.name === 'TransactionCanceledException' &&
            reasons.length === transaction.length &&
            reasons.some(reason => reason.Code === 'ConditionalCheckFailed') &&
            reasons.every(reason => ['None', 'ConditionalCheckFailed'].includes(reason.Code))) return;
        throw error;
    }
}

module.exports = {supportReply, nameReview, recordOffer};
