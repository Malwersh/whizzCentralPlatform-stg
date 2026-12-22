"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// backend/wallet-service/src/orderGoodsDiscountRefund.ts
var orderGoodsDiscountRefund_exports = {};
__export(orderGoodsDiscountRefund_exports, {
  calculateOrderGoodsDiscountRefund: () => calculateOrderGoodsDiscountRefund
});
module.exports = __toCommonJS(orderGoodsDiscountRefund_exports);

// backend/wallet-service/src/deliveryQuoteRecord.ts
var import_node_crypto = require("node:crypto");

// backend/wallet-service/src/money.ts
var MoneyError = class extends Error {
  constructor(code) {
    super(code);
    this.code = code;
    this.name = "MoneyError";
  }
};
var MAX = BigInt(Number.MAX_SAFE_INTEGER);
function integer(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new MoneyError("INVALID_MONEY");
  return value;
}
function moneyFromMinor(minorAmount) {
  return Object.freeze({ currency: "IQD", scale: 1e3, moneySchemaVersion: 1, minorAmount: integer(minorAmount) === 0 ? 0 : minorAmount });
}
function readMoney(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new MoneyError("INVALID_MONEY");
  const row = value;
  if (row.currency !== "IQD" || row.scale !== 1e3 || row.moneySchemaVersion !== 1) throw new MoneyError("UNSUPPORTED_MONEY_SCHEMA");
  if (Object.keys(row).some((key) => !["currency", "scale", "moneySchemaVersion", "minorAmount"].includes(key))) throw new MoneyError("INVALID_MONEY");
  return moneyFromMinor(integer(row.minorAmount));
}
function toWholeIqdExact(value) {
  const amount = readMoney(value).minorAmount;
  if (amount % 1e3 !== 0) throw new MoneyError("PRECISION_LOSS");
  return amount / 1e3;
}

// backend/wallet-service/src/deliveryQuoteRecord.ts
function quoteCanonical(v) {
  return Array.isArray(v) ? "[" + v.map(quoteCanonical).join(",") + "]" : v && typeof v === "object" ? "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + quoteCanonical(v[k])).join(",") + "}" : JSON.stringify(v);
}
var quoteHash = (v) => (0, import_node_crypto.createHash)("sha256").update(quoteCanonical(v)).digest("hex");

// backend/wallet-service/src/orderGoodsDiscountRefund.ts
function review() {
  throw Object.assign(Error("GOODS_UNIT_REFUND_REVIEW_REQUIRED"), {
    code: "GOODS_UNIT_REFUND_REVIEW_REQUIRED",
    statusCode: 409
  });
}
function calculateOrderGoodsDiscountRefund(input) {
  const { digest, ...content } = input.allocation;
  if (content.schemaVersion !== 1 || content.orderId !== input.orderId || quoteHash(content) !== digest) return review();
  let collected;
  try {
    collected = toWholeIqdExact(input.collectedGoods);
  } catch {
    return review();
  }
  const groupLines = /* @__PURE__ */ new Map();
  for (const group of content.groups) {
    const prior = groupLines.get(group.lineId) ?? [];
    prior.push(group);
    groupLines.set(group.lineId, prior);
  }
  const quantityMap = (lines) => {
    const quantities = /* @__PURE__ */ new Map();
    for (const { lineId, quantity } of lines) {
      if (quantities.has(lineId) || !groupLines.has(lineId) || !Number.isSafeInteger(quantity) || quantity < 1) return review();
      quantities.set(lineId, quantity);
    }
    return quantities;
  };
  const previous = quantityMap(input.alreadyRefunded);
  const accepted = quantityMap(input.acceptedReturn);
  if (!accepted.size) return review();
  if (previous.size && input.resolvedUnits !== void 0) return review();
  const resolvedByLine = /* @__PURE__ */ new Map();
  const priorRanges = input.resolvedUnits ?? [...previous].map(([lineId, quantity]) => ({ lineId, firstUnit: 1, quantity }));
  for (const unit of priorRanges) {
    if (!groupLines.has(unit.lineId) || !Number.isSafeInteger(unit.firstUnit) || !Number.isSafeInteger(unit.quantity) || unit.firstUnit < 1 || unit.quantity < 1) return review();
    const ranges = resolvedByLine.get(unit.lineId) ?? [];
    ranges.push(unit);
    resolvedByLine.set(unit.lineId, ranges);
  }
  let customerRefundIqd = 0;
  let previousRefundIqd = 0;
  let merchantFundingReversedIqd = 0;
  let platformFundingReversedIqd = 0;
  const units = [];
  for (const [lineId, groups] of groupLines) {
    const lineQty = groups.reduce((total, group) => total + group.quantity, 0);
    const ranges = (resolvedByLine.get(lineId) ?? []).sort((a, b) => a.firstUnit - b.firstUnit);
    let previousEnd = 0;
    for (const range of ranges) {
      if (range.firstUnit <= previousEnd || range.firstUnit > lineQty - range.quantity + 1) return review();
      previousEnd = range.firstUnit + range.quantity - 1;
    }
    let remaining = accepted.get(lineId) ?? 0;
    for (const group of groups) {
      const groupEnd = group.firstUnit + group.quantity - 1;
      let next = group.firstUnit;
      const eligible = !input.freeUnitsOnly || group.customerIqd === 0 && group.discountIqd > 0;
      const select = (last) => {
        const quantity = Math.min(remaining, last - next + 1);
        if (!eligible || quantity <= 0) return;
        units.push({ lineId, firstUnit: next, quantity });
        remaining -= quantity;
        customerRefundIqd += quantity * group.customerIqd;
        merchantFundingReversedIqd += quantity * group.merchantIqd;
        platformFundingReversedIqd += quantity * group.platformIqd;
      };
      for (const range of ranges) {
        const first = Math.max(group.firstUnit, range.firstUnit);
        const last = Math.min(groupEnd, range.firstUnit + range.quantity - 1);
        if (first > last) continue;
        select(first - 1);
        previousRefundIqd += (last - first + 1) * group.customerIqd;
        next = last + 1;
      }
      select(groupEnd);
    }
    if (remaining) return review();
  }
  if (!Number.isSafeInteger(customerRefundIqd + previousRefundIqd) || customerRefundIqd + previousRefundIqd > collected) return review();
  return {
    allocationDigest: digest,
    units,
    customerRefundIqd,
    merchantFundingReversedIqd,
    platformFundingReversedIqd,
    merchantReceivableDecreaseIqd: customerRefundIqd + platformFundingReversedIqd
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  calculateOrderGoodsDiscountRefund
});
