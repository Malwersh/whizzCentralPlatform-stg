'use strict';

const DEFAULT_TOKEN_URL = 'https://oauth-login.cloud.huawei.com/oauth2/v3/token';
const DEFAULT_PUSH_BASE = 'https://push-api.cloud.huawei.com/v1';

const APP_ID_BY_KEY = {
  user: '120326933',
  customer: '120326933',
  merchant: '120327609',
  driver: '120327689',
};

const cachedOAuthByApp = new Map(); // appId -> { accessToken, expiresAtMs }

function isHmsToken(token) {
  return typeof token === 'string' && token.startsWith('hms:') && token.length > 4;
}

/**
 * Parses either:
 *   - "hms:<appId>:<rawToken>" (preferred explicit format)
 *   - "hms:<rawToken>" (falls back to data hints / HMS_DEFAULT_APP_ID)
 */
function parseHmsToken(token, data = {}, env = process.env) {
  if (!isHmsToken(token)) return null;
  const rest = token.slice(4);
  const colonIdx = rest.indexOf(':');
  if (colonIdx > 0 && /^\d{6,15}$/.test(rest.slice(0, colonIdx))) {
    return {
      appId: rest.slice(0, colonIdx),
      rawToken: rest.slice(colonIdx + 1),
    };
  }
  const appHint = String(data?.app || data?.targetApp || '').trim().toLowerCase();
  const typeHint = String(data?.type || '').trim().toLowerCase();
  let appId = APP_ID_BY_KEY[appHint] || null;
  if (!appId) {
    if (typeHint.includes('merchant') || data?.businessId) appId = APP_ID_BY_KEY.merchant;
    else if (typeHint.includes('driver') || typeHint.includes('wave')) appId = APP_ID_BY_KEY.driver;
    else appId = String(env.HMS_DEFAULT_APP_ID || APP_ID_BY_KEY.user).trim();
  }
  return { appId, rawToken: rest };
}

function resolveClientSecret(appId, env = process.env) {
  const rawMap = String(env.HMS_APP_SECRETS_JSON || '').trim();
  if (rawMap) {
    try {
      const parsed = JSON.parse(rawMap);
      if (parsed && typeof parsed[appId] === 'string' && parsed[appId].trim()) {
        return parsed[appId].trim();
      }
    } catch (_) {
      // Ignore malformed JSON and fall back to single secret env var
    }
  }
  const perApp = String(env[`HMS_CLIENT_SECRET_${appId}`] || '').trim();
  if (perApp) return perApp;
  return String(env.HMS_CLIENT_SECRET || '').trim();
}

async function getAccessToken(appId, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const clientId = String(appId || env.HMS_CLIENT_ID || '').trim();
  const clientSecret = resolveClientSecret(clientId, env);
  if (!clientId || !clientSecret) {
    throw new Error(`HMS_PUSH_NOT_CONFIGURED:${clientId || 'unknown'}`);
  }
  const now = Date.now();
  const cached = cachedOAuthByApp.get(clientId);
  if (cached && cached.accessToken && cached.expiresAtMs - 60_000 > now) {
    return cached.accessToken;
  }

  const tokenUrl = String(env.HMS_OAUTH_TOKEN_URL || DEFAULT_TOKEN_URL).trim();
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: clientId,
    client_secret: clientSecret,
  });

  const resp = await fetchImpl(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || !json.access_token) {
    throw new Error(`HMS_OAUTH_FAILED:${resp.status}:${json.error || 'unknown'}`);
  }
  const expiresInSec = Number(json.expires_in) || 3600;
  cachedOAuthByApp.set(clientId, {
    accessToken: json.access_token,
    expiresAtMs: now + expiresInSec * 1000,
  });
  return json.access_token;
}

function buildHmsPayload(message, rawTokens) {
  const title = message?.notification?.title || message?.android?.notification?.title || '';
  const body = message?.notification?.body || message?.android?.notification?.body || '';
  const data = message?.data && typeof message.data === 'object' ? message.data : {};

  const hmsMessage = {
    token: rawTokens,
    data: JSON.stringify(data),
    android: {
      urgency: 'HIGH',
      ttl: '86400s',
      ...(title || body
        ? {
            notification: {
              title: String(title || 'وزز'),
              body: String(body || ''),
              click_action: { type: 3 },
            },
          }
        : {}),
    },
  };
  return { validate_only: false, message: hmsMessage };
}

async function sendHmsToAppGroup(appId, rawTokens, message, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const env = opts.env || process.env;
  const accessToken = await getAccessToken(appId, { fetchImpl, env });
  const pushBase = String(env.HMS_PUSH_API_BASE || DEFAULT_PUSH_BASE).replace(/\/+$/, '');
  const url = `${pushBase}/${encodeURIComponent(appId)}/messages:send`;

  const resp = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(buildHmsPayload(message, rawTokens)),
  });

  const json = await resp.json().catch(() => ({}));
  // Huawei Push Kit returns code "80000000" for full success, "80100000" for partial success
  const okCode = json.code === '80000000';
  if (resp.ok && okCode) {
    return rawTokens.map(() => ({
      success: true,
      messageId: json.requestId || `hms-${Date.now()}`,
    }));
  }

  const errCode = String(json.code || resp.status);
  const errMsg = String(json.msg || 'HMS push send failed');
  const err = Object.assign(new Error(`HMS_SEND_FAILED:${errCode}:${errMsg}`), {
    code: errCode === '80300007' ? 'messaging/registration-token-not-registered' : `hms/${errCode}`,
  });
  return rawTokens.map(() => ({ success: false, error: err }));
}

function wrapMessagingWithHms(fcmMessaging, opts = {}) {
  if (!fcmMessaging || fcmMessaging.__hmsWrapped) return fcmMessaging;

  const wrapped = Object.create(fcmMessaging);
  wrapped.__hmsWrapped = true;

  wrapped.sendEachForMulticast = async (multicastMessage, dryRun) => {
    const tokens = Array.isArray(multicastMessage?.tokens) ? multicastMessage.tokens : [];
    const hmsEntries = [];
    const fcmEntries = [];

    tokens.forEach((tok, idx) => {
      if (isHmsToken(tok)) hmsEntries.push({ idx, tok });
      else fcmEntries.push({ idx, tok });
    });

    if (hmsEntries.length === 0) {
      return fcmMessaging.sendEachForMulticast(multicastMessage, dryRun);
    }

    const responses = new Array(tokens.length);
    let successCount = 0;
    let failureCount = 0;

    if (fcmEntries.length > 0) {
      const fcmRes = await fcmMessaging.sendEachForMulticast(
        { ...multicastMessage, tokens: fcmEntries.map(e => e.tok) },
        dryRun
      );
      fcmEntries.forEach((entry, i) => {
        const r = fcmRes.responses[i] || { success: false, error: new Error('Missing FCM response') };
        responses[entry.idx] = r;
        if (r.success) successCount++;
        else failureCount++;
      });
    }

    // Group HMS tokens by appId
    const byApp = new Map();
    for (const entry of hmsEntries) {
      const parsed = parseHmsToken(entry.tok, multicastMessage?.data, opts.env);
      if (!parsed || !parsed.rawToken) {
        responses[entry.idx] = { success: false, error: new Error('Invalid HMS token') };
        failureCount++;
        continue;
      }
      if (!byApp.has(parsed.appId)) byApp.set(parsed.appId, []);
      byApp.get(parsed.appId).push({ idx: entry.idx, rawToken: parsed.rawToken });
    }

    for (const [appId, group] of byApp.entries()) {
      try {
        const groupResponses = await sendHmsToAppGroup(
          appId,
          group.map(g => g.rawToken),
          multicastMessage,
          opts
        );
        group.forEach((g, i) => {
          const r = groupResponses[i] || { success: false, error: new Error('Missing HMS response') };
          responses[g.idx] = r;
          if (r.success) successCount++;
          else failureCount++;
        });
      } catch (error) {
        group.forEach(g => {
          responses[g.idx] = { success: false, error };
          failureCount++;
        });
      }
    }

    return { responses, successCount, failureCount };
  };

  wrapped.send = async (message, dryRun) => {
    if (isHmsToken(message?.token)) {
      const parsed = parseHmsToken(message.token, message?.data, opts.env);
      const [res] = await sendHmsToAppGroup(parsed.appId, [parsed.rawToken], message, opts);
      if (!res.success) throw res.error;
      return res.messageId;
    }
    return fcmMessaging.send(message, dryRun);
  };

  return wrapped;
}

function _resetCacheForTests() {
  cachedOAuthByApp.clear();
}

module.exports = {
  APP_ID_BY_KEY,
  isHmsToken,
  parseHmsToken,
  buildHmsPayload,
  wrapMessagingWithHms,
  _resetCacheForTests,
};
