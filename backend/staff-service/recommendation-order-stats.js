'use strict';

const dayMs = 86400000;
const baghdadDay = new Intl.DateTimeFormat('en-CA', {
 timeZone: 'Asia/Baghdad', year: 'numeric', month: '2-digit', day: '2-digit',
});
const productIdValid = value => typeof value === 'string' && /^[-\w]{1,128}$/.test(value) && !['__proto__','constructor','prototype'].includes(value);
const epoch = value => typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);

function dayNumber(timestamp) {
 const parts = Object.fromEntries(baghdadDay.formatToParts(timestamp).map(({type, value}) => [type, value]));
 return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) / dayMs;
}

function completedCandidates(rows, now) {
 const today = dayNumber(now);
 const candidates = new Map();
 for (const row of rows) {
  if (row.SK !== 'META' || typeof row.PK !== 'string' || !row.PK.startsWith('ORDER#') ||
      row.isTestOrder === true || row.isTest === true || row.testMode === true ||
      !['DELIVERED','COMPLETED'].includes(String(row.status || row.orderStatus || '').toUpperCase()) ||
      (row.orderStatus && !['DELIVERED','COMPLETED'].includes(String(row.orderStatus).toUpperCase()))) continue;
  const branchId = row.businessId || row.branchId || row.restaurantId || row.storeId || row.merchantId;
  const deliveredAt = epoch(row.deliveredAt ?? row.completedAt);
  if (!productIdValid(branchId) || !Number.isFinite(deliveredAt) || deliveredAt > now) continue;
  const daysAgo = today - dayNumber(deliveredAt);
  if (daysAgo < 0 || daysAgo >= 30) continue;
  const orderId = row.PK.slice(6);
  if (!productIdValid(orderId) || (row.orderId && row.orderId !== orderId)) continue;
  const existing = candidates.get(orderId);
  if (existing) {
   // Divergent copies must never turn into two purchases or cross a branch.
   if (existing.branchId !== branchId || existing.daysAgo !== daysAgo ||
       JSON.stringify(existing.items) !== JSON.stringify(row.items)) existing.uncertain = true;
   continue;
  }
  candidates.set(orderId, { orderId, branchId, daysAgo, items: row.items });
 }
 return [...candidates.values()];
}

function remainingProducts(order, returned) {
 if (!Array.isArray(order.items) || order.items.length === 0 || order.uncertain ||
     !returned || returned.branchId !== order.branchId ||
     !Array.isArray(returned.lines)) return null;
 const lines = new Map();
 for (const item of order.items) {
  if (!item || !productIdValid(item.itemId) || !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 || item.quantity > 1000) return null;
  if (!item.lineId) {
   // Legacy rows can be counted only when the returns source proves zero return lines.
   if (returned.lines.length) return null;
   continue;
  }
  if (typeof item.lineId !== 'string' || lines.has(item.lineId)) return null;
  lines.set(item.lineId, item.quantity);
 }
 const totals = new Map();
 for (const line of returned.lines) {
  if (!line) return null;
  const {lineId, quantity} = line;
  if (!lines.has(lineId) || !Number.isSafeInteger(quantity) || quantity < 1 ||
      (line.lastUnit !== undefined && line.lastUnit > lines.get(lineId))) return null;
  const net = (totals.get(lineId) || 0) + quantity;
  if (net > lines.get(lineId)) return null;
  totals.set(lineId, net);
 }
 return new Set(order.items.filter(item => item.quantity > (totals.get(item.lineId) || 0))
  .map(item => item.itemId));
}

/** The source must certify complete, deduplicated return evidence (including empty orders). */
async function recommendationOrderStats(rows, now, readReturns) {
 const candidates = completedCandidates(rows, now);
 if (!candidates.length) return {};
 const evidence = await readReturns(candidates.map(({orderId, branchId}) => ({orderId, branchId})), {asOf: now});
 if (evidence?.asOf !== now || !(evidence.orders instanceof Map)) return {};

 const counts = new Map();
 const incompleteBranches = new Set();
 for (const order of candidates) {
  const products = remainingProducts(order, evidence.orders.get(order.orderId));
  if (!products) {
   incompleteBranches.add(order.branchId);
   continue;
  }
  if (!counts.has(order.branchId)) counts.set(order.branchId, new Map());
  const branch = counts.get(order.branchId);
  for (const product of products) {
   if (!branch.has(product)) branch.set(product, {days30:0,recent:0,previous:0});
   const metric = branch.get(product);
   metric.days30++;
   // Compare full local calendar days to avoid bias from a partially elapsed day.
   if (order.daysAgo >= 1 && order.daysAgo <= 7) metric.recent++;
   if (order.daysAgo >= 8 && order.daysAgo <= 14) metric.previous++;
  }
 }
 return Object.fromEntries([...counts].filter(([branch]) => !incompleteBranches.has(branch))
  .map(([branch, metrics]) => [branch, Object.fromEntries(metrics)]));
}

module.exports = {recommendationOrderStats};
