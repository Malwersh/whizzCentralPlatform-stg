'use strict';

const routes = Object.freeze({
  '/driver/cash-payouts': 'driver_cash_payout',
  '/staff/driver-cash-payouts': 'staff_driver_cash_payout',
});

function response(statusCode, body) {
  return {
    statusCode,
    headers: {'Content-Type': 'application/json', 'Cache-Control': 'no-store'},
    body: JSON.stringify(body),
  };
}

function createPayoutHttp(runtime) {
  return async function payoutHttp(event) {
    if (event.requestContext?.stage !== 'production' ||
        event.httpMethod !== 'POST' || !Object.hasOwn(routes, event.path)) {
      return response(404, {error: 'NOT_FOUND'});
    }
    const auth = event.headers?.authorization ?? event.headers?.Authorization;
    const token = typeof auth === 'string' &&
      auth.length <= 16007 && /^Bearer ([^\s]+)$/i.exec(auth)?.[1];
    if (!token) return response(401, {error: 'UNAUTHORIZED'});
    let body;
    try {
      if (event.isBase64Encoded || typeof event.body !== 'string' ||
          Buffer.byteLength(event.body) > 16000) throw Error();
      body = JSON.parse(event.body);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error();
    } catch {
      return response(400, {error: 'DRIVER_PAYOUT_INVALID_REQUEST', code: 'DRIVER_PAYOUT_INVALID_REQUEST'});
    }
    const out = await runtime({action: routes[event.path], accessToken: token, body});
    const code = out.code || 'DRIVER_PAYOUT_UNAVAILABLE';
    return out.statusCode === 200 && out.result?.success === true
      ? response(200, out.result)
      : response(out.statusCode, {error: code, code});
  };
}

module.exports = {createPayoutHttp, routes};
