"use strict";

function isOfferDeviceId(value) {
  return typeof value === 'string' && /^offer-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

function activeOfferDevice(state) {
  if (state?.status !== 'available' || state.isSearching !== true || state.isActive !== true ||
      !isOfferDeviceId(state.searchPushDeviceId)) return null;
  return state.searchPushDeviceId;
}
module.exports = { isOfferDeviceId, activeOfferDevice };
