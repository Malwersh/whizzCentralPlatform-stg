'use strict';

const { SignatureV4 } = require('@smithy/signature-v4');
const { Sha256 } = require('@aws-crypto/sha256-js');

const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });

async function locationRequest(method, path, query, payload) {
  const region = process.env.AWS_REGION;
  const hostname = `places.geo.${region}.amazonaws.com`;
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const signer = new SignatureV4({
    region,
    service: 'geo-places',
    sha256: Sha256,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      sessionToken: process.env.AWS_SESSION_TOKEN,
    },
  });
  const signed = await signer.sign({
    method, protocol: 'https:', hostname, path, query, body,
    headers: { host: hostname, ...(body ? { 'content-type': 'application/json' } : {}) },
  });
  const url = new URL(path, `https://${hostname}`);
  if (query) url.search = new URLSearchParams(query).toString();
  let response;
  try {
    response = await fetch(url, {
      method, body, headers: signed.headers, signal: AbortSignal.timeout(7500),
    });
  } catch (_) {
    throw fail('ADDRESS_SEARCH_UNAVAILABLE', 503);
  }
  if (response.status === 404 && method === 'GET') throw fail('PLACE_NOT_FOUND', 404);
  if (!response.ok) throw fail('ADDRESS_SEARCH_UNAVAILABLE', 503);
  try {
    return await response.json();
  } catch (_) {
    throw fail('ADDRESS_SEARCH_UNAVAILABLE', 503);
  }
}

async function search(input, request = locationRequest) {
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  const { placeId } = input;
  const details = typeof placeId === 'string' && /^[A-Za-z0-9._~=-]{1,500}$/.test(placeId);
  if (query ? query.length < 3 || query.length > 160 || placeId !== undefined : !details) {
    throw fail('INVALID_ADDRESS_SEARCH');
  }

  if (details) {
    const place = await request('GET', '/v2/place/' + encodeURIComponent(placeId), {
      language: 'ar', 'intended-use': 'Storage',
    });
    const [longitude, latitude] = place.Position || [];
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
        place.Address?.Country?.Code3 !== 'IRQ') {
      throw fail('PLACE_NOT_FOUND', 404);
    }
    return { place: { latitude, longitude, formattedAddress: place.Address.Label || place.Title || '' } };
  }

  const data = await request('POST', '/v2/suggest', undefined, {
    QueryText: query, Language: 'ar', BiasPosition: [44.3358, 32.0252],
    Filter: { IncludeCountries: ['IRQ'] }, MaxResults: 7,
  });
  const suggestions = (data.ResultItems || [])
    .filter(item => item.SuggestResultItemType === 'Place' && item.Place?.PlaceId && item.Title)
    .map(item => ({
      placeId: item.Place.PlaceId, title: item.Title, subtitle: item.Place.Address?.Label || '',
    }));
  return { suggestions };
}

module.exports = { search };
