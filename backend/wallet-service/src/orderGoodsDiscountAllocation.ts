import { quoteHash } from './deliveryQuoteRecord';
import { toWholeIqdExact, type Money } from './money';

type PricedLine = {
  productId: string;
  lineId?: string;
  quantity: number;
  unitPrice: Money;
};

export type DiscountWeight = {
  lineId: string;
  unitWeightMinor: number;
  /** Omit to allocate across every unit on the line, as in legacy offers. */
  eligibleUnits?: { firstUnit: number; quantity: number };
};
type UnitGroup = {
  lineId: string;
  firstUnit: number;
  quantity: number;
  grossIqd: number;
  eligiblePriceIqd: number;
};
type DiscountGroup = UnitGroup & { discountIqd: number };
type FundedGroup = DiscountGroup & { merchantIqd: number; platformIqd: number; customerIqd: number };

function invalid(): never {
  throw Object.assign(Error('GOODS_DISCOUNT_ALLOCATION_UNAVAILABLE'), {
    code: 'GOODS_DISCOUNT_ALLOCATION_UNAVAILABLE', statusCode: 409,
  });
}

function integer(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) return invalid();
  return BigInt(value);
}

function whole(value: Money): number {
  try { return toWholeIqdExact(value); } catch { return invalid(); }
}

function compareUnits(a: UnitGroup, b: UnitGroup): number {
  if (a.lineId !== b.lineId) return a.lineId < b.lineId ? -1 : 1;
  return a.firstUnit - b.firstUnit;
}

/**
 * Largest remainder by unit, using contiguous groups of identical units.
 * Each group splits into at most two when some units receive a remainder.
 */
function apportion<T extends UnitGroup, R>(
  amount: number, groups: readonly T[], getWeight: (group: T) => number,
  project: (group: T, firstUnit: number, quantity: number, allocatedIqd: number) => R,
): R[] {
  const weights = groups.map(group => integer(getWeight(group)));
  const totalWeight = groups.reduce((sum, group, index) => sum + integer(group.quantity) * weights[index], 0n);
  const target = integer(amount);
  if (target === 0n) return groups.map(group => project(group, group.firstUnit, group.quantity, 0));
  if (target > totalWeight) return invalid();

  let extras = target;
  const ranked = groups.map((group, index) => {
    const product = target * weights[index];
    const base = product / totalWeight;
    extras -= base * integer(group.quantity);
    return { group, base, remainder: product % totalWeight };
  }).sort((a, b) => a.remainder === b.remainder
    ? compareUnits(a.group, b.group)
    : a.remainder > b.remainder ? -1 : 1);

  const result: R[] = [];
  for (const { group, base, remainder } of ranked) {
    const bonus = remainder === 0n ? 0 : Math.min(Number(extras), group.quantity);
    extras -= BigInt(bonus);
    if (bonus > 0) result.push(project(group, group.firstUnit, bonus, Number(base) + 1));
    if (bonus < group.quantity) {
      result.push(project(group, group.firstUnit + bonus, group.quantity - bonus, Number(base)));
    }
  }
  if (extras !== 0n) return invalid();
  return result;
}

export function createOrderGoodsDiscountAllocation(input: {
  orderId: string;
  goodsFingerprint: string;
  basis: 'order' | 'perItem';
  lines: readonly PricedLine[];
  weights: readonly DiscountWeight[];
  discount: Money;
  merchantShare: Money;
  platformShare: Money;
}) {
  const discountIqd = whole(input.discount);
  const merchantIqd = whole(input.merchantShare);
  const platformIqd = whole(input.platformShare);
  if (integer(merchantIqd) + integer(platformIqd) !== integer(discountIqd)) return invalid();
  const weights = new Map<string, DiscountWeight>();
  for (const weight of input.weights) {
    if (!weight || typeof weight.lineId !== 'string' || !weight.lineId || weights.has(weight.lineId)) return invalid();
    integer(weight.unitWeightMinor);
    weights.set(weight.lineId, weight);
  }
  const seen = new Set<string>();

  const lines = input.lines.flatMap(line => {
    const lineId = line.lineId ?? line.productId;
    if (!lineId || seen.has(lineId) || !Number.isSafeInteger(line.quantity) || line.quantity < 1) return invalid();
    seen.add(lineId);
    const grossIqd = whole(line.unitPrice);
    integer(grossIqd);
    const weight = weights.get(lineId);
    const unitWeightMinor = weight?.unitWeightMinor ?? 0;
    if (integer(unitWeightMinor) > integer(line.unitPrice.minorAmount) || unitWeightMinor % 1000 !== 0) return invalid();
    weights.delete(lineId);

    const group = (firstUnit: number, quantity: number, eligible: boolean) => ({
      lineId, firstUnit, quantity, grossIqd,
      eligiblePriceIqd: eligible ? grossIqd : 0,
      weightIqd: eligible ? unitWeightMinor / 1000 : 0,
    });
    const range = weight?.eligibleUnits;
    if (range === undefined) return [group(1, line.quantity, weight !== undefined)];
    if (!range || !Number.isSafeInteger(range.firstUnit) || !Number.isSafeInteger(range.quantity) ||
        range.firstUnit < 1 || range.quantity < 1 || range.firstUnit > line.quantity - range.quantity + 1) {
      return invalid();
    }
    const end = range.firstUnit - 1 + range.quantity;
    return [
      ...(range.firstUnit > 1 ? [group(1, range.firstUnit - 1, false)] : []),
      group(range.firstUnit, range.quantity, true),
      ...(end < line.quantity ? [group(end + 1, line.quantity - end, false)] : []),
    ];
  });
  if (weights.size > 0) return invalid();

  const discounts = apportion(discountIqd, lines, group => group.weightIqd,
    ({ lineId, grossIqd, eligiblePriceIqd }, firstUnit, quantity, allocatedIqd): DiscountGroup =>
      ({ lineId, firstUnit, quantity, grossIqd, eligiblePriceIqd, discountIqd: allocatedIqd }));
  const groups = apportion(merchantIqd, discounts, group => group.discountIqd,
    (group, firstUnit, quantity, restaurantIqd): FundedGroup => ({
      ...group, firstUnit, quantity, merchantIqd: restaurantIqd,
      platformIqd: group.discountIqd - restaurantIqd, customerIqd: group.grossIqd - group.discountIqd,
    })).sort(compareUnits);
  const content = {
    schemaVersion: 1, currency: 'IQD', orderId: input.orderId,
    goodsFingerprint: input.goodsFingerprint, basis: input.basis,
    discountIqd, merchantIqd, platformIqd, groups,
  } as const;
  return { ...content, digest: quoteHash(content) };
}
