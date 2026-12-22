const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');

const { getMessaging } = require('../utils/firebase');
const { badRequest, unauthorized, serverError, corsHeaders } = require('../utils/http');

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

exports.sendWaveOffer = async (event) => {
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

    if (Object.prototype.hasOwnProperty.call(body,'financialPushVersion')) {
      try { return await require('../utils/financial-offer-notification-runtime').createStagingFinancialPushHandler({db:dynamodb,getMessaging})(body); }
      catch (_) { return badRequest('FINANCIAL_PUSH_NOT_ALLOWED'); }
    }

    if (Object.prototype.hasOwnProperty.call(body,'legacySourceVersion') || Object.prototype.hasOwnProperty.call(body,'moneyUnit')) {
      try { return await require('../utils/pinned-wave-push-handler').createPinnedWavePushHandler({db:dynamodb,getMessaging})(body); }
      catch (_) { return badRequest('PINNED_WAVE_PUSH_NOT_ALLOWED'); }
    }

    return badRequest('GUARDED_WAVE_REFERENCE_REQUIRED');
  } catch (e) {
    console.error('push-wave-offer.sendWaveOffer error', e);
    return serverError('Failed to send wave offer push', { details: e?.message || String(e) });
  }
};
