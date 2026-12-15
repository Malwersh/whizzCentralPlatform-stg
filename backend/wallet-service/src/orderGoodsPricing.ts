import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { Money, addMoney, moneyFromMinor, multiplyMoney, parseIqd } from './money';
import { quoteEntityIdValid, quoteHash } from './deliveryQuoteRecord';
import { checkoutTables } from './checkoutTables';
import { isFinancialOrderProduction } from './walletBindings';

import {MAX_BRANCH_OPTION_UNITS,readBranchProductOptions,readBranchOptionSelection} from './branchProductOptions';

type Row = Record<string, any>;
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
  return Object.freeze({ async price(value: unknown) {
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
    const lines: Row[] = [];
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
    return copy({ ...result, fingerprint, conditions, performsWrites: false, requiresAtomicComposition: true,
      requiresBranchAndAccountGuards: true, completeFinancialSnapshot: false });
  } });
}
