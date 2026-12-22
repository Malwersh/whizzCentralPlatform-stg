'use strict';

const { createHash } = require('node:crypto');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand, ScanCommand } = require('@aws-sdk/lib-dynamodb');
const { unmarshall } = require('@aws-sdk/util-dynamodb');
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const day = 86400000;

function reviewState(row) {
  const status = String(row.status || row.registrationStatus || '').toUpperCase();
  if (['SUSPENDED', 'BANNED', 'REJECTED'].includes(status)) return status;
  if (row.isVerified === true || ['ACTIVE', 'APPROVED', 'VERIFIED'].includes(status)) return 'APPROVED';
  return 'PENDING';
}

function documents(row, activeOnly = false) {
  const registry = row.vehicleRegistry;
  const personal = [
    ['drivingLicense', 'إجازة السوق'],
    ['nationalId', 'البطاقة الوطنية'],
    ['profilePhoto', 'الصورة الشخصية'],
  ].map(([kind, label]) => ({
    id: kind,
    label,
    review: row.personalDocumentReview?.[kind],
    url: kind === 'profilePhoto' ? row.pendingProfilePhotoUrl : row[kind + 'Url'],
  }));
  const vehicles = Object.entries(registry?.items || {})
    .filter(([id, vehicle]) => !vehicle.removedAt && (!activeOnly || id === registry.activeId))
    .map(([id, vehicle]) => ({
      id: 'vehicle:' + id,
      label: 'سنوية المركبة',
      review: vehicle.review,
      url: vehicle.registrationUrl,
      replacement: vehicle.pendingRenewal,
    }));
  return [...personal, ...vehicles];
}

function createHandler(client, now = Date.now) {
  async function enqueue(row, eventId, status, title, body) {
    try {
      await client.send(new PutCommand({
        TableName: process.env.NOTIFICATIONS_TABLE,
        Item: {
          eventId, driverId: row.cognitoSub || row.driverId, recipientApp: 'driver',
          type: status.startsWith('DOCUMENT_') ? 'driver_document_review_changed' : 'driver_review_changed',
          topupId: '', amount: 0, reviewStatus: status, title, body,
          createdAt: new Date(now()).toISOString(),
          deliveryStatus: 'PENDING', nextAttemptAt: 0, attempts: 0,
        },
        ConditionExpression: 'attribute_not_exists(eventId)',
      }));
    } catch (error) {
      if (error.name !== 'ConditionalCheckFailedException') throw error;
    }
  }

  async function changes(old, row, eventId) {
    if (!row.driverId || row.isDeleted || row.deletionRequestId) return;
    const status = reviewState(row);
    if (status !== reviewState(old) && status !== 'PENDING') {
      await enqueue(row, 'DRIVER_REVIEW#' + eventId, status,
        status === 'APPROVED' ? 'تمت الموافقة على حسابك' : 'تم تحديث حالة حسابك',
        status === 'APPROVED'
          ? 'أصبح حسابك معتمدًا. افتح التطبيق للاطلاع على الحالة الجديدة.'
          : 'افتح التطبيق للاطلاع على قرار مراجعة حسابك.');
    }
    const before = new Map(documents(old).map(doc => [doc.id, doc.review]));
    for (const doc of documents(row)) {
      const { review } = doc;
      if (!review || !['APPROVED', 'REJECTED'].includes(review.status)) continue;
      const prior = before.get(doc.id);
      if (review.renewalRequestedAt && prior?.renewalRequestedAt !== review.renewalRequestedAt) {
        const lastDay = new Date(Date.parse(review.renewalDeadline) + 3 * 3600000 - 1).toISOString().slice(0, 10);
        await enqueue(row, 'DRIVER_REVIEW#' + eventId + '#renew#' + doc.id,
          'DOCUMENT_RENEWAL_REQUESTED', 'مطلوب تحديث وثيقة',
          `حدّث ${doc.label} قبل نهاية ${lastDay}.`);
        continue;
      }
      if (prior?.status === review.status && prior?.reviewedAt === review.reviewedAt &&
          prior?.documentUrl === review.documentUrl) continue;
      const approved = review.status === 'APPROVED';
      const rejectReason = !approved && typeof review.reason === 'string'
        ? review.reason.replace(/\s+/g, ' ').trim().slice(0, 140)
        : '';
      await enqueue(row, 'DRIVER_REVIEW#' + eventId + '#' + doc.id,
        'DOCUMENT_' + review.status,
        approved ? 'تم اعتماد وثيقتك' : 'وثيقة تحتاج إلى تصحيح',
        approved
          ? `تم اعتماد ${doc.label}.`
          : rejectReason
            ? `السبب: ${rejectReason} — ارفع نسخة جديدة من ${doc.label}.`
            : `راجع سبب التصحيح وارفع نسخة جديدة من ${doc.label}.`);
    }

    for (const doc of documents(row)) {
      const rejected = (doc.replacement ?? row.pendingPersonalDocuments?.[doc.id])?.review;
      if (rejected?.status !== 'REJECTED' ||
          rejected.reviewedAt === (old.pendingPersonalDocuments?.[doc.id] ?? old.vehicleRegistry?.items?.[doc.id.slice(8)]?.pendingRenewal)?.review?.reviewedAt) continue;
      const replacementReason = typeof rejected.reason === 'string'
        ? rejected.reason.replace(/\s+/g, ' ').trim().slice(0, 140)
        : '';
      await enqueue(row, 'DRIVER_REVIEW#' + eventId + '#replacement#' + doc.id,
        'DOCUMENT_REJECTED', 'الوثيقة البديلة تحتاج إلى تصحيح',
        replacementReason
          ? `السبب: ${replacementReason} — ارفع نسخة جديدة من ${doc.label}.`
          : `راجع سبب التصحيح وارفع نسخة جديدة من ${doc.label}.`);
    }
  }

  async function sendExpiryReminders() {
    let cursor;
    const today = Math.floor((now() + 3 * 3600000) / day);
    do {
      const page = await client.send(new ScanCommand({
        TableName: process.env.DRIVERS_TABLE,
        ProjectionExpression: 'driverId,cognitoSub,#status,registrationStatus,isVerified,isDeleted,deletionRequestId,personalDocumentReview,drivingLicenseUrl,nationalIdUrl,vehicleRegistry',
        ExpressionAttributeNames: { '#status': 'status' },
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }));
      for (const row of page.Items || []) {
        if (!row.driverId || row.isDeleted || row.deletionRequestId || reviewState(row) !== 'APPROVED') continue;
        for (const { id, label, review, url } of documents(row, true)) {
          if (!url || review?.status !== 'APPROVED' || review.documentUrl !== url) continue;
          const dates = [review.expiresAt, review.renewalDeadline].map(Date.parse).filter(Number.isFinite);
          const expiry = Math.min(...dates);
          if (!Number.isFinite(expiry)) continue;
          const days = Math.floor((expiry + 3 * 3600000) / day) - today;
          if (![30, 7, 1, 0].includes(days)) continue;
          const key = createHash('sha256').update(JSON.stringify([row.driverId, id, url, expiry, days])).digest('hex');
          const lastDay = new Date(expiry + 3 * 3600000 - 1).toISOString().slice(0, 10);
          await enqueue(row, 'DRIVER_DOCUMENT_EXPIRY#' + key,
            days ? 'DOCUMENT_EXPIRING' : 'DOCUMENT_EXPIRED',
            days ? 'وثيقة قاربت على الانتهاء' : 'انتهت صلاحية وثيقة',
            days ? `آخر يوم لصلاحية ${label} هو ${lastDay}. جدّدها قبل انتهاء الصلاحية.`
              : `جدّد ${label} لتتمكن من استقبال طلبات جديدة.`);
        }
      }
      cursor = page.LastEvaluatedKey;
    } while (cursor);
  }

  return async event => {
    if (event?.source === 'aws.events' && event['detail-type'] === 'Scheduled Event') {
      await sendExpiryReminders();
      return;
    }
    const failures = [];
    for (const record of event.Records || []) {
      if (record.eventName !== 'MODIFY' || !record.dynamodb.OldImage || !record.dynamodb.NewImage) continue;
      try {
        await changes(unmarshall(record.dynamodb.OldImage), unmarshall(record.dynamodb.NewImage), record.eventID);
      } catch (error) {
        console.warn('Driver review event failed', { code: error.name });
        failures.push({ itemIdentifier: record.dynamodb.SequenceNumber });
      }
    }
    return { batchItemFailures: failures };
  };
}

exports.createHandler = createHandler;
exports.reviewState = reviewState;
exports.handler = createHandler(db);
