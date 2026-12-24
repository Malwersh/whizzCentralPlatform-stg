import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { Money, addMoney, moneyFromMinor, multiplyMoney, parseIqd } from './money';
import { quoteEntityIdValid, quoteHash } from './deliveryQuoteRecord';
import { checkoutTables } from './checkoutTables';
import { isFinancialOrderProduction } from './walletBindings';

import {MAX_BRANCH_OPTION_UNITS,readBranchProductOptions,readBranchOptionSelection} from './branchProductOptions';

type Row = Record<string, any>;
type PricedLine = {
  productId: string;
  lineId?: string;
  quantity: number;
  selectedOptions?: Record<string, string[]>;
  optionSummary?: string[];
  optionPrices?: {label: string; unitChargeMinor: number}[];
  unitPrice: Money;
  lineTotal: Money;
};
export function planCappedUnitDiscount(
  priced: {lines: readonly PricedLine[]}, offer: Row,
): {amount: number; weights: import('./orderGoodsDiscountAllocation').DiscountWeight[]} {
  const invalid = () => { throw Object.assign(Error('OFFER_UNIT_DISCOUNT_UNAVAILABLE'), {statusCode: 409}); };
  const settings = offer.unitDiscount;
  const cap = offer.maxDiscountAmount;
  if (!settings || Object.keys(settings).sort().join(',') !== 'maxUnits,version' ||
      settings.version !== 1 || !Number.isSafeInteger(settings.maxUnits) || settings.maxUnits < 1 ||
      settings.maxUnits > 10000 || offer.type !== 'fixedAmount' || offer.calculationMode !== 'perItem' ||
      offer.applicability !== 'specificItems' || !Array.isArray(offer.applicable_item_ids) ||
      !Number.isSafeInteger(offer.value) || offer.value < 1 || offer.value > 1_000_000_000 ||
      !Number.isSafeInteger(cap) || cap < 1 || cap > 1_000_000_000) return invalid();

  const eligible = new Set(offer.applicable_item_ids);
  const candidates = priced.lines.filter(line => eligible.has(line.productId)).map(line => {
    const base = line.unitPrice.minorAmount -
      (line.optionPrices ?? []).reduce((total, option) => total + option.unitChargeMinor, 0);
    return {
      lineId: line.lineId ?? line.productId,
      quantity: line.quantity,
      unitWeightMinor: Math.floor(Math.min(base, offer.value * 1000) / 250000) * 250000,
    };
  }).filter(line => line.unitWeightMinor > 0);
  candidates.sort((a, b) => b.unitWeightMinor - a.unitWeightMinor ||
    (a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0));
  let remaining = settings.maxUnits;
  let saving = 0n;
  const weights = [];
  for (const candidate of candidates) {
    const quantity = Math.min(candidate.quantity, remaining);
    if (quantity === 0) break;
    remaining -= quantity;
    saving += BigInt(candidate.unitWeightMinor) * BigInt(quantity);
    weights.push({lineId: candidate.lineId, unitWeightMinor: candidate.unitWeightMinor,
      eligibleUnits: {firstUnit: 1, quantity}});
  }
  const roundedCap = BigInt(Math.floor(cap / 250) * 250000);
  return {amount: Number(saving < roundedCap ? saving : roundedCap), weights};
}

function invalidMealBundle(): never {
  throw Object.assign(Error('OFFER_MEAL_BUNDLE_UNAVAILABLE'), {statusCode: 409});
}

type BundleAlternative = {productId: string; upgradeIqd: number};
type BundleComponent = {productId: string; quantity: number; alternatives?: BundleAlternative[]};
type BundleCart = {lines: readonly PricedLine[]; conditions: readonly Row[]};
const compareProducts = (a: {productId: string}, b: {productId: string}) =>
  a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0;

export function mealBundleTerms(terms: unknown) {
  if (!terms || typeof terms !== 'object' || Array.isArray(terms)) return invalidMealBundle();
  const {version, priceIqd, components} = terms as Row;
  if (Object.keys(terms).sort().join(',') !== 'components,priceIqd,version' ||
      version !== 1 || !Number.isSafeInteger(priceIqd) || priceIqd < 1 || priceIqd > 1_000_000_000 ||
      !Array.isArray(components) || components.length < 2 || components.length > 12) return invalidMealBundle();

  const used = new Set<string>();
  function addProduct(productId: unknown): string {
    if (!quoteEntityIdValid(productId) || used.has(productId) || used.size >= 24) return invalidMealBundle();
    used.add(productId);
    return productId;
  }

  const normalized = components.map((component): BundleComponent => {
    const keys = component && Object.keys(component).sort().join(',');
    if (!component || !['productId,quantity','alternatives,productId,quantity'].includes(keys) ||
        !Number.isSafeInteger(component.quantity) || component.quantity < 1 ||
        component.quantity > 100) return invalidMealBundle();
    const productId = addProduct(component.productId);
    if (!Object.prototype.hasOwnProperty.call(component, 'alternatives')) return {productId, quantity: component.quantity};
    if (!Array.isArray(component.alternatives) || component.alternatives.length < 1 ||
        component.alternatives.length > 3) return invalidMealBundle();
    const alternatives = component.alternatives.map((option: Row): BundleAlternative => {
      if (!option || Object.keys(option).sort().join(',') !== 'productId,upgradeIqd' ||
          !Number.isSafeInteger(option.upgradeIqd) || option.upgradeIqd < 0 ||
          option.upgradeIqd > 1_000_000_000) return invalidMealBundle();
      return {productId: addProduct(option.productId), upgradeIqd: option.upgradeIqd};
    }).sort(compareProducts);
    return {productId, quantity: component.quantity, alternatives};
  });
  return {version: 1, priceIqd: priceIqd as number, components: normalized.sort(compareProducts)};
}

function pricedBundleVariants(cart: BundleCart, component: BundleComponent) {
  return [{productId: component.productId, upgradeIqd: 0}, ...(component.alternatives ?? [])]
    .map(option => {
      // Configured lines stay outside the bundle unless identified by an explicit contract.
      const matches = cart.lines.filter(line => line.productId === option.productId &&
        (line.lineId ?? line.productId) === option.productId && !line.selectedOptions &&
        !line.optionPrices?.some(extra => extra.unitChargeMinor > 0));
      const line = matches[0];
      if (!line) return {...option, priceMinor: 0, available: 0};
      const priceMinor = line.unitPrice.minorAmount;
      if (matches.length !== 1 || !Number.isSafeInteger(line.quantity) || line.quantity < 1 ||
          !Number.isSafeInteger(priceMinor) || priceMinor <= 0 || priceMinor % 1000 !== 0 ||
          option.upgradeIqd * 1000 >= priceMinor) return invalidMealBundle();
      return {...option, priceMinor, available: line.quantity};
    });
}

function requirePublishedBundleMenu(cart: BundleCart) {
  if (!cart.conditions.some(({ConditionCheck}) => ConditionCheck?.Key?.sk === 'MENU_VERSION#ACTIVE'))
    return invalidMealBundle();
}

export function planMealBundle(cart: BundleCart, terms: unknown) {
  const {priceIqd, components} = mealBundleTerms(terms);
  requirePublishedBundleMenu(cart);

  let grossMinor = 0;
  let upgradeMinor = 0;
  const weights = [];
  for (const component of components) {
    let remaining = component.quantity;
    // For an explicitly applied bundle, choose the lowest payable cart total.
    // Non-overlapping SKU sets keep each unit eligible in at most one component.
    const variants = pricedBundleVariants(cart, component).sort((a, b) =>
      (b.priceMinor - b.upgradeIqd * 1000) - (a.priceMinor - a.upgradeIqd * 1000) ||
      a.upgradeIqd - b.upgradeIqd || compareProducts(a, b));
    for (const variant of variants) {
      const quantity = Math.min(remaining, variant.available);
      if (quantity === 0) continue;
      grossMinor += variant.priceMinor * quantity;
      upgradeMinor += variant.upgradeIqd * 1000 * quantity;
      weights.push({lineId: variant.productId, unitWeightMinor: variant.priceMinor,
        eligibleUnits: {firstUnit: 1, quantity}});
      remaining -= quantity;
    }
    if (remaining) return {amount: 0, weights: []};
  }
  const amount = grossMinor - priceIqd * 1000 - upgradeMinor;
  if (!Number.isSafeInteger(amount)) return invalidMealBundle();
  if (amount <= 0) return {amount: 0, weights: []};
  if (amount % 250_000 !== 0) return invalidMealBundle();
  return {amount, weights, ...(upgradeMinor ? {upgradeMinor} : {})};
}

// Check every choice without creating a Cartesian product of variant baskets.
export function mealBundleExposure(cart: BundleCart, terms: unknown) {
  const {priceIqd, components} = mealBundleTerms(terms);
  requirePublishedBundleMenu(cart);
  let minimumSavingMinor = -priceIqd * 1000;
  let maximumSavingMinor = minimumSavingMinor;
  const prices = components.flatMap(component => {
    const variants = pricedBundleVariants(cart, component);
    if (variants.some(variant => variant.available < component.quantity)) return invalidMealBundle();
    const net = variants.map(variant => variant.priceMinor - variant.upgradeIqd * 1000);
    if (net.some(price => (price - net[0]) % 250_000 !== 0)) return invalidMealBundle();
    minimumSavingMinor += Math.min(...net) * component.quantity;
    maximumSavingMinor += Math.max(...net) * component.quantity;
    return variants.map(({productId, priceMinor}) => ({productId, priceMinor}));
  });
  if (!Number.isSafeInteger(maximumSavingMinor) || minimumSavingMinor <= 0 ||
      minimumSavingMinor % 250_000 !== 0) return invalidMealBundle();
  return {maximumSavingMinor, prices};
}

// The two existing manual product writers store price in IQD in this table, not order pricing's minor units.
const knownFields = ['productId', 'businessId', 'globalProductId', 'name', 'description', 'price', 'categoryId',
  'imageUrl', 'barcode', 'isAvailable', 'searchableName', 'createdAt', 'updatedAt',
  'stock','optionGroups', 'imageUrls', 'images', 'nutritionalInfo', 'allergens', 'preparationTime', 'rating', 'reviewCount','publishedCategory','cuisineIds'];
const unsupported = [ 'inventory', 'trackInventory', 'unit', 'unitPrice', 'salePrice', 'discountPrice',
  'options', 'modifiers', 'variants', 'sizes', 'isDeleted', 'deletedAt', 'deletionStatus', 'isActive'];
const fencedFields = ['productId', 'businessId', 'price', 'categoryId', 'isAvailable', 'updatedAt', 'optionGroups','stock', ...unsupported];
export class OrderGoodsPricingError extends Error {
  constructor(public readonly code: 'INVALID_GOODS_SELECTION' | 'GOODS_UNAVAILABLE' | 'GOODS_PRICING_UNSUPPORTED' | 'GOODS_PRICING_UNAVAILABLE') {
    super(code); this.name = 'OrderGoodsPricingError';
  }
}
const fail = (code: OrderGoodsPricingError['code']): never => { throw new OrderGoodsPricingError(code); };
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v));
function exact(value: unknown, keys: string[]): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) return fail('INVALID_GOODS_SELECTION');
  return value as Row;
}
/** Internal server price source for the branch product and explicit option-group contracts. No HTTP,
 * authentication, stock reservation, discount/commission calculation, snapshot persistence or AWS writes.
 * Call before customer confirmation, never reprice an already-confirmed order at dispatch time.
 */
export function createStagingOrderGoodsPricing(options: { db: Pick<DynamoDBDocumentClient, 'send'> }) {
  const stores = checkoutTables();
  const production = isFinancialOrderProduction(process.env);
  const TABLE = production ? stores.products : process.env.INVENTORY_PRODUCTS_TABLE || stores.products;
  const PLATFORM = production ? stores.platform : process.env.INVENTORY_PLATFORM_TABLE || stores.platform;
  const CATEGORY_TABLE = production ? stores.categories : process.env.INVENTORY_CATEGORIES_TABLE || stores.categories;
  async function price(value: unknown) {
    const input = exact(value, ['branchId', 'items']);
    if (!quoteEntityIdValid(input.branchId) || !Array.isArray(input.items) || input.items.length < 1 || input.items.length > 40) return fail('INVALID_GOODS_SELECTION');
    const branchId = input.branchId as string;
    // Validate and detach every selector before any I/O; async caller mutation cannot redirect later reads.
    const selections = input.items.map((raw: unknown) => {
      const hasSelection=!!raw&&typeof raw==='object'&&Object.prototype.hasOwnProperty.call(raw,'selectedOptions');
      const item = exact(raw, ['productId', 'quantity',...(hasSelection?['selectedOptions']:[])]);
      let selectedOptions:Record<string,string[]>|undefined;
      try { if(hasSelection){selectedOptions=readBranchOptionSelection(item.selectedOptions);for(const key of Object.keys(selectedOptions))if(!selectedOptions[key].length)delete selectedOptions[key];if(!Object.keys(selectedOptions).length)selectedOptions=undefined;} } catch { return fail('INVALID_GOODS_SELECTION'); }
      if (!quoteEntityIdValid(item.productId) || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 1000) return fail('INVALID_GOODS_SELECTION');
      return { productId: item.productId as string, quantity: item.quantity as number,...(selectedOptions?{selectedOptions}:{}) };
    });
    if (new Set(selections.map(i => quoteHash({productId:i.productId,selectedOptions:i.selectedOptions??{}}))).size !== selections.length) return fail('INVALID_GOODS_SELECTION');
    let activeMenu:Row|undefined;
    try { activeMenu=(await options.db.send(new GetCommand({TableName:PLATFORM,Key:{pk:'BRANCH#'+branchId,sk:'MENU_VERSION#ACTIVE'},ConsistentRead:true}))).Item; }
    catch { return fail('GOODS_PRICING_UNAVAILABLE'); }
    const publishedVersion=typeof activeMenu?.publishedVersion==='string'?activeMenu.publishedVersion:undefined;
    const lines: PricedLine[] = [];
    const products = new Map<string,Row>(), liveProducts=new Map<string,Row>(), pinnedProducts=new Set<string>();
    const quantities=new Map<string,number>();for(const s of selections)quantities.set(s.productId,(quantities.get(s.productId)||0)+s.quantity);
    const conditions: Row[] = [], categories = new Set<string>();
    let goodsGross = moneyFromMinor(0), conditionBytes = 0, usesOptionCatalog = false;
    for (const item of selections) {
      let product: Row | undefined;
      try {
        if(products.has(item.productId))product=products.get(item.productId);
        else if(publishedVersion){const live=(await options.db.send(new GetCommand({TableName:TABLE,Key:{productId:item.productId},ConsistentRead:true}))).Item;if(!live||live.businessId!==branchId||live.isAvailable!==true||live.isDeleted===true||live.deletedAt!=null)return fail('GOODS_UNAVAILABLE');liveProducts.set(item.productId,live);const snapshot=(await options.db.send(new GetCommand({TableName:PLATFORM,Key:{pk:'BRANCH#'+branchId,sk:`MENU_VERSION#${publishedVersion}#PRODUCT#${item.productId}`},ConsistentRead:true}))).Item;product=snapshot?.version===publishedVersion?snapshot.product:undefined;}
        else product=(await options.db.send(new GetCommand({ TableName: TABLE, Key: { productId: item.productId }, ConsistentRead: true }))).Item;
        if(product){products.set(item.productId,product);if(!publishedVersion)liveProducts.set(item.productId,product);}
      }
      catch (error) { if(error instanceof OrderGoodsPricingError)throw error;return fail('GOODS_PRICING_UNAVAILABLE'); }
      if (!product || product.productId !== item.productId || product.businessId !== branchId || product.isAvailable !== true) return fail('GOODS_UNAVAILABLE');
      // An unfamiliar schema may carry additional pricing or inventory constraints. Never silently drop it.
      if (Object.keys(product).some(k => !knownFields.includes(k)) || !quoteEntityIdValid(product.categoryId)) return fail('GOODS_PRICING_UNSUPPORTED');
      const liveStock=liveProducts.get(item.productId)?.stock;
      if(liveStock!==undefined&&(!Number.isSafeInteger(liveStock)||liveStock<0||liveStock>1000000))return fail('GOODS_PRICING_UNSUPPORTED');
      if(liveStock!==undefined&&liveStock<quantities.get(item.productId)!)return fail('GOODS_UNAVAILABLE');
      let unitPrice: Money, lineTotal: Money;
      const optionSummary: string[] = [];
      const optionPrices: {label: string; unitChargeMinor: number}[] = [];
      try {
        if (typeof product.price !== 'number' || !Number.isFinite(product.price) || product.price <= 0 || product.price > 1000000000) return fail('GOODS_PRICING_UNSUPPORTED');
        // Convert decimal text exactly, with at most three decimals. No floating multiplication/rounding.
        unitPrice = parseIqd(String(product.price));
        const groups=readBranchProductOptions(product.optionGroups===undefined?[]:product.optionGroups);
        usesOptionCatalog ||= groups.length>0;
        const selected=item.selectedOptions??{};
        if(Object.keys(selected).some(id=>!groups.some(g=>g.id===id)))return fail('INVALID_GOODS_SELECTION');
        for(const group of groups){
          const ids = Object.prototype.hasOwnProperty.call(selected, group.id) ? selected[group.id] : [];
          const distinct = new Set(ids);
          if ((group.required && distinct.size === 0) || distinct.size > group.maxSelections) {
            return fail('INVALID_GOODS_SELECTION');
          }
          const counts = new Map<string, number>();
          for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
          for (const [id, quantity] of counts) {
            const option = group.options.find((o: { id: string }) => o.id === id);
            if (!option || option.isAvailable !== true) return fail('GOODS_UNAVAILABLE');
            const allowsQuantity = option.extraUnitPrice !== undefined;
            const maxQuantity = option.maxQuantity ?? (allowsQuantity ? MAX_BRANCH_OPTION_UNITS : 1);
            if (quantity > maxQuantity) return fail('INVALID_GOODS_SELECTION');
            const paid = Math.max(0, quantity - (option.includedQuantity ?? 0));
            const charge = multiplyMoney(parseIqd(String(option.extraUnitPrice ?? option.extraPrice)), paid, 1, 'EXACT');
            unitPrice = addMoney(unitPrice, charge);
            const label = `${group.title}: ${option.name}${allowsQuantity ? ` × ${quantity}` : ''}`;
            optionSummary.push(label);
            optionPrices.push({label, unitChargeMinor: charge.minorAmount});
          }
        }

        lineTotal = multiplyMoney(unitPrice, item.quantity, 1, 'EXACT');
        goodsGross = addMoney(goodsGross, lineTotal);
      } catch (error) { if(error instanceof OrderGoodsPricingError)throw error;return fail('GOODS_PRICING_UNSUPPORTED'); }
      const names: Row = {}, values: Row = {}, expressions: string[] = [];
      for (const [i, field] of fencedFields.entries()) {
        const alias = '#g' + i; names[alias] = field;
        if (product[field] === undefined) expressions.push(`attribute_not_exists(${alias})`);
        else { values[':g' + i] = copy(product[field]); expressions.push(`${alias} = :g${i}`); }
      }
      const condition = publishedVersion?{ConditionCheck:{TableName:PLATFORM,Key:{pk:'BRANCH#'+branchId,sk:`MENU_VERSION#${publishedVersion}#PRODUCT#${item.productId}`},ConditionExpression:'#version=:version AND attribute_exists(#product)',ExpressionAttributeNames:{'#version':'version','#product':'product'},ExpressionAttributeValues:{':version':publishedVersion}}}:{ ConditionCheck: { TableName: TABLE, Key: { productId: item.productId },
        ConditionExpression: expressions.join(' AND '), ExpressionAttributeNames: names, ExpressionAttributeValues: values } };
      if(!pinnedProducts.has(item.productId)){
      conditionBytes += Buffer.byteLength(JSON.stringify(condition));
      if (conditionBytes > 200000) return fail('GOODS_PRICING_UNSUPPORTED');
      conditions.push(condition);
      if(publishedVersion)conditions.push({ConditionCheck:{TableName:TABLE,Key:{productId:item.productId},ConditionExpression:'businessId=:b AND isAvailable=:yes AND attribute_not_exists(deletedAt) AND (attribute_not_exists(isDeleted) OR isDeleted=:no)',ExpressionAttributeValues:{':b':branchId,':yes':true,':no':false}}});
      pinnedProducts.add(item.productId);
      }
      lines.push({ ...item,...(item.selectedOptions?{lineId:'CONFIG#'+quoteHash({productId:item.productId,selectedOptions:item.selectedOptions})}:{}), ...(optionSummary.length ? {optionSummary,optionPrices} : {}), unitPrice,lineTotal });
      if (!categories.has(product.categoryId)) {
        const categoryFields = ['categoryId', 'businessId', 'isActive', 'is_active'];
        const categoryNames = Object.fromEntries(categoryFields.map((f, i) => ['#c' + i, f]));
        let category: Row | undefined;
        try { category=(await options.db.send(new GetCommand({ TableName: CATEGORY_TABLE,
          Key: { categoryId: product.categoryId }, ConsistentRead: true, ProjectionExpression: Object.keys(categoryNames).join(', '),
          ExpressionAttributeNames: categoryNames }))).Item; }
        catch { return fail('GOODS_PRICING_UNAVAILABLE'); }
        if (!category || category.categoryId !== product.categoryId ||
            (category.businessId !== undefined && category.businessId !== branchId) ||
            ['isActive', 'is_active'].some(k => category![k] !== undefined && category![k] !== true)) return fail('GOODS_UNAVAILABLE');
        const categoryValues: Row = {}, categoryExpressions: string[] = [];
        for (const [i, f] of categoryFields.entries()) {
          if (category[f] === undefined) categoryExpressions.push(`attribute_not_exists(#c${i})`);
          else { categoryValues[':c' + i] = copy(category[f]); categoryExpressions.push(`#c${i} = :c${i}`); }
        }
        conditions.push({ ConditionCheck: { TableName: CATEGORY_TABLE, Key: { categoryId: product.categoryId },
          ConditionExpression: categoryExpressions.join(' AND '), ExpressionAttributeNames: categoryNames, ExpressionAttributeValues: categoryValues } });
        categories.add(product.categoryId);
      }
    }
    if(publishedVersion)conditions.unshift({ConditionCheck:{TableName:PLATFORM,Key:{pk:'BRANCH#'+branchId,sk:'MENU_VERSION#ACTIVE'},ConditionExpression:'publishedVersion=:version',ExpressionAttributeValues:{':version':publishedVersion}}});
    const result = { schemaVersion: 1, kind: 'SERVER_GOODS_PRICE_PROPOSAL', sourceContract: usesOptionCatalog?'BRANCH_PRODUCTS_OPTIONS_IQD_V1':'SIMPLE_MANUAL_PRODUCTS_IQD_V1', branchId, lines, goodsGross };
    // Order-independent identity: reordering selectors must not create a different economic proposal.
    const fingerprint = quoteHash({ ...result, lines: [...lines].sort((a, b) => (a.lineId??a.productId).localeCompare(b.lineId??b.productId)) });
    // Eligibility must use the same product revision as the price. Keep this
    // metadata out of the existing economic fingerprint and priced lines.
    const categoryByProduct = Object.fromEntries([...products].map(([id, product]) => [id, product.categoryId]));
    return copy({ ...result, fingerprint, conditions, categoryByProduct, performsWrites: false, requiresAtomicComposition: true,
      requiresBranchAndAccountGuards: true, completeFinancialSnapshot: false });
  }

  // The caller supplies a server-priced paid cart, never a cart containing benefit lines.
  async function quoteGift(paidCart: Awaited<ReturnType<typeof price>>, terms: {productId: string; minimumPaidIqd: number; selectedOptions?: unknown}) {
    const {branchId, lines, goodsGross} = paidCart;
    const menu = (cart: typeof paidCart) => cart.conditions.find(({ConditionCheck}) =>
      ConditionCheck.Key.sk === 'MENU_VERSION#ACTIVE')?.ConditionCheck;
    const paidMenu = menu(paidCart);
    const rejectGift = (code: string): never => { throw Object.assign(Error(code), {status: 409, statusCode: 409, code}); };
    if (!paidMenu) return rejectGift('GIFT_PUBLISHED_MENU_REQUIRED');
    const minimumMinor = terms.minimumPaidIqd * 1000;
    const paidBaseMinor = lines.reduce((sum, line) => sum + line.quantity *
      (line.unitPrice.minorAmount - (line.optionPrices || []).reduce((charges, option) => charges + option.unitChargeMinor, 0)), 0);
    const customerGoodsMinor = goodsGross.minorAmount;
    if (paidBaseMinor < minimumMinor) return {customerGoodsMinor, discountMinor: 0,
      goodsGrossMinor: customerGoodsMinor, giftPreview: {eligible: false, minimumMinor, paidBaseMinor}};

    const giftCart = await price({branchId, items: [{productId: terms.productId, quantity: 1, ...(terms.selectedOptions !== undefined ? {selectedOptions: terms.selectedOptions} : {})}]}).catch(error => {
      if (error instanceof OrderGoodsPricingError && error.code !== 'GOODS_PRICING_UNAVAILABLE')
        return rejectGift('GIFT_PRODUCT_UNAVAILABLE');
      throw error;
    });
    if (menu(giftCart)?.ExpressionAttributeValues[':version'] !== paidMenu.ExpressionAttributeValues[':version'])
      return rejectGift('GIFT_PUBLISHED_MENU_REQUIRED');
    const productId = terms.productId;
    const {Item: product} = await options.db.send(new GetCommand({
      TableName: TABLE, Key: {productId}, ConsistentRead: true,
    }));
    const requiredUnits = 1 + lines.reduce((sum, line) => sum + (line.productId === productId ? line.quantity : 0), 0);
    if (!product || product.productId !== productId || product.businessId !== branchId ||
        product.isAvailable !== true || product.isDeleted === true || product.deletedAt != null ||
        (product.stock !== undefined && (!Number.isSafeInteger(product.stock) || product.stock > 1_000_000 || product.stock < requiredUnits)))
      return rejectGift('GIFT_STOCK_UNAVAILABLE');
    const referenceMinor = giftCart.goodsGross.minorAmount;
    const {selectedOptions, optionSummary} = giftCart.lines[0];
    // Distinct from a paid line of the same product. The stock fence must be merged
    // with the existing inventory decrement in the transaction that writes the order.
    const giftLine = {lineId: 'GIFT#' + productId, itemId: productId, skuId: productId, quantity: 1,
      ...(typeof product.name === 'string' ? {name: product.name} : {}),
      benefitKind: 'MERCHANT_GIFT' as const,
      ...(selectedOptions ? {selectedOptions, optionSummary} : {}), unitPrice: 0, referenceMinor, netMinor: 0};
    const paidChecks = new Set(paidCart.conditions.map(condition => JSON.stringify(condition)));
    const conditions = [...giftCart.conditions.filter(condition =>
      condition.ConditionCheck.Key.sk !== 'MENU_VERSION#ACTIVE' && !paidChecks.has(JSON.stringify(condition))),
      {ConditionCheck: {TableName: TABLE, Key: {productId},
        ConditionExpression: 'businessId=:giftBranch AND isAvailable=:giftAvailable AND (attribute_not_exists(#stock) OR (#stock >= :giftUnits AND #stock <= :giftMaximum))',
        ExpressionAttributeNames: {'#stock': 'stock'},
        ExpressionAttributeValues: {':giftBranch': branchId, ':giftAvailable': true, ':giftUnits': requiredUnits, ':giftMaximum': 1_000_000}}}];
    return {customerGoodsMinor, discountMinor: referenceMinor, goodsGrossMinor: customerGoodsMinor + referenceMinor,
      giftPreview: {eligible: true, productId, quantity: 1, referenceMinor, minimumMinor, paidBaseMinor, ...(optionSummary ? {optionSummary} : {})},
      giftLine, conditions};
  }
  return Object.freeze({price, quoteGift});
}
