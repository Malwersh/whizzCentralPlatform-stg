import { quoteHash } from './deliveryQuoteRecord';
import { toWholeIqdExact, type Money } from './money';
import type { createOrderGoodsDiscountAllocation } from './orderGoodsDiscountAllocation';

type Allocation = ReturnType<typeof createOrderGoodsDiscountAllocation>;
type Quantities = readonly { lineId: string; quantity: number }[];
type UnitRange = { lineId: string; firstUnit: number; quantity: number };

function review(): never {
  throw Object.assign(Error('GOODS_UNIT_REFUND_REVIEW_REQUIRED'), {
    code: 'GOODS_UNIT_REFUND_REVIEW_REQUIRED', statusCode: 409,
  });
}

/** Calculates a whole-unit refund from pinned pricing and verified collection.
 * The caller must source previous refunds from durable records and fence them in the posting transaction.
 */
export function calculateOrderGoodsDiscountRefund(input: {
  orderId: string;
  allocation: Allocation;
  collectedGoods: Money;
  alreadyRefunded: Quantities;
  /** Durable exact ranges for returns that may have skipped earlier units. */
  resolvedUnits?: readonly UnitRange[];
  freeUnitsOnly?: boolean;
  acceptedReturn: Quantities;
}) {
  const { digest, ...content } = input.allocation;
  if (content.schemaVersion !== 1 || content.orderId !== input.orderId || quoteHash(content) !== digest) return review();
  let collected: number;
  try { collected = toWholeIqdExact(input.collectedGoods); } catch { return review(); }

  const groupLines = new Map<string, Array<Allocation['groups'][number]>>();
  for (const group of content.groups) {
    const prior = groupLines.get(group.lineId) ?? [];
    prior.push(group);
    groupLines.set(group.lineId, prior);
  }
  const quantityMap = (lines: Quantities) => {
    const quantities = new Map<string, number>();
    for (const {lineId, quantity} of lines) {
      if (quantities.has(lineId) || !groupLines.has(lineId) || !Number.isSafeInteger(quantity) || quantity < 1) return review();
      quantities.set(lineId, quantity);
    }
    return quantities;
  };
  const previous = quantityMap(input.alreadyRefunded);
  const accepted = quantityMap(input.acceptedReturn);
  if (!accepted.size) return review();

  if (previous.size && input.resolvedUnits !== undefined) return review();
  const resolvedByLine = new Map<string, UnitRange[]>();
  const priorRanges = input.resolvedUnits ??
    [...previous].map(([lineId, quantity]) => ({ lineId, firstUnit: 1, quantity }));
  for (const unit of priorRanges) {
    if (!groupLines.has(unit.lineId) || !Number.isSafeInteger(unit.firstUnit) ||
        !Number.isSafeInteger(unit.quantity) || unit.firstUnit < 1 || unit.quantity < 1) return review();
    const ranges = resolvedByLine.get(unit.lineId) ?? [];
    ranges.push(unit);
    resolvedByLine.set(unit.lineId, ranges);
  }

  let customerRefundIqd = 0;
  let previousRefundIqd = 0;
  let merchantFundingReversedIqd = 0;
  let platformFundingReversedIqd = 0;
  const units: UnitRange[] = [];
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
      const eligible = !input.freeUnitsOnly || (group.customerIqd === 0 && group.discountIqd > 0);
      const select = (last: number) => {
        const quantity = Math.min(remaining, last - next + 1);
        if (!eligible || quantity <= 0) return;
        units.push({lineId, firstUnit: next, quantity});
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
    allocationDigest: digest, units, customerRefundIqd, merchantFundingReversedIqd, platformFundingReversedIqd,
    merchantReceivableDecreaseIqd: customerRefundIqd + platformFundingReversedIqd,
  };
}
