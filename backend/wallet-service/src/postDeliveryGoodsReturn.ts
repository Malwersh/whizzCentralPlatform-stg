import { DynamoDBDocumentClient, QueryCommand, TransactWriteCommand, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { exactCheck, strongGet, type FinancialRow as Row } from './driverFinancialTransaction';
import { quoteEntityIdValid, quoteHash } from './deliveryQuoteRecord';
import { resolveGoodsCampaignBudget } from './goodsCampaignBudget';
import { createReturnItemManifest, validReturnLineId, verifyReturnItemReceipt } from './returnItems';
import { calculateOrderGoodsDiscountRefund } from './orderGoodsDiscountRefund';
import type { Money } from './money';
import { financialDispatchTables } from './walletBindings';
import type { MerchantOperator } from './codFlowContext';

type Db = Pick<DynamoDBDocumentClient, 'send'>;
const caseKey = 'CUSTOMER_POST_DELIVERY';
const planKey = 'POST_DELIVERY_GOODS_RETURN';
const fail = (code: string): never => { throw Object.assign(new Error(code), {code}); };
const idempotencyKey = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const queueKey = (branchId: string, orderId: string) => ({
  orderId: 'POST_DELIVERY_RETURNS#' + branchId,
  sk: 'ORDER#' + orderId,
});

function put(table: string, key: Row, item: Row, old?: Row) {
  if (!old) return {Put: {TableName: table, Item: item, ConditionExpression: 'attribute_not_exists(orderId)'}};
  const {Key: _, ...condition} = exactCheck(table, key, old, ['version', 'kind']).ConditionCheck;
  return {Put: {...condition, Item: item}};
}

function absent(table: string, key: Row) {
  return {ConditionCheck: {TableName: table, Key: key, ConditionExpression: 'attribute_not_exists(pk)'}};
}

function queueItem(plan: Row) {
  return {
    ...queueKey(plan.branchId, plan.orderId), kind: 'POST_DELIVERY_RETURN_POINTER',
    targetOrderId: plan.orderId, orderNumber: plan.orderNumber, branchId: plan.branchId,
    caseId: plan.caseId, version: plan.version, status: plan.status, updatedAt: plan.updatedAt,
  };
}

export function preparePostDeliveryGoodsReturn(order: Row, complaint: Row, input: Row, at: string) {
  const physical = input.returnMethod === 'CUSTOMER_DIRECT';
  const noPhysical = input.returnMethod === 'NO_PHYSICAL_RETURN';
  if ((!physical && !noPhysical) ||
      (physical && ['MISSING_ITEMS','NOT_DELIVERED'].includes(complaint.type)) ||
      (noPhysical && !['MISSING_ITEMS','QUALITY','WRONG_ITEMS'].includes(complaint.type)) ||
      !['delivered', 'completed'].includes(order.status) ||
      complaint.orderId !== order.orderId || complaint.branchId !== order.storeId ||
      !Array.isArray(input.lines) || !input.lines.length || input.lines.length > 100) {
    return fail('COMPLAINT_GOODS_RETURN_INVALID');
  }
  const allocation = order.commercialPricing?.goodsDiscountAllocation;
  if (!allocation) return fail('COMPLAINT_GOODS_ALLOCATION_REQUIRED');
  const {digest, ...allocationBody} = allocation;
  if (digest !== quoteHash(allocationBody) || allocation.schemaVersion !== 1 ||
      allocation.orderId !== order.orderId || !Array.isArray(allocation.groups)) {
    return fail('COMPLAINT_GOODS_ALLOCATION_REQUIRED');
  }
  const original = createReturnItemManifest(order, digest);
  if (!original) return fail('COMPLAINT_GOODS_ALLOCATION_REQUIRED');

  const selected = new Set<string>();
  const lines = input.lines.map((selection: Row) => {
    if (!selection || Object.keys(selection).sort().join(',') !== 'lineId,quantity' ||
        !validReturnLineId(selection.lineId) || selected.has(selection.lineId) ||
        !Number.isSafeInteger(selection.quantity) || selection.quantity < 1) {
      return fail('COMPLAINT_GOODS_RETURN_INVALID');
    }
    selected.add(selection.lineId);
    const frozen = original.lines.find(line => line.lineId === selection.lineId);
    const allocatedQty = allocation.groups.filter((group: Row) => group.lineId === selection.lineId)
      .reduce((total: number, group: Row) => total + group.quantity, 0);
    if (!frozen || allocatedQty !== frozen.expectedQty || selection.quantity > frozen.expectedQty) {
      return fail('COMPLAINT_GOODS_RETURN_INVALID');
    }
    const item = order.items.find((line: Row) => line.lineId === frozen.lineId);
    const options = [item?.configurationLabel, item?.variantName, item?.sizeName, item?.size]
      .filter((value): value is string => typeof value === 'string' && !!value.trim())
      .map(value => value.trim().slice(0, 160));
    return {...frozen, expectedQty: selection.quantity, receivedQty: 0, verifiedQty: 0, options: [...new Set(options)]};
  });
  const plan = {
    orderId: order.orderId, sk: planKey, kind: 'POST_DELIVERY_GOODS_RETURN', version: 1,
    branchId: order.storeId, caseId: complaint.caseId, allocationDigest: digest,
    orderNumber: String(order.orderNumber ?? order.orderId), method: input.returnMethod,
    status: physical ? 'AWAITING_RECEIPT' : 'NO_PHYSICAL_RETURN_REQUIRED', lines, approvedBy: complaint.ownerId, planRequestId: input.requestId,
    createdAt: at, updatedAt: at,
  };
  const {holds} = financialDispatchTables();
  return {
    plan,
    operations: [
      put(holds, {orderId: plan.orderId, sk: planKey}, plan),
      ...(physical ? [put(holds, queueKey(plan.branchId, plan.orderId), queueItem(plan))] : []),
    ],
  };
}

function view(plan: Row) {
  return {
    success: true, orderId: plan.orderId, orderNumber: plan.orderNumber, caseId: plan.caseId,
    method: plan.method, version: plan.version, status: plan.status,
    lines: plan.lines, lastReceipt: plan.lastReceipt ?? null, financialPosting: false,
  };
}

export function createPostDeliveryGoodsReturns(options: {
  db: Db;
  authorize: () => Promise<{actor: MerchantOperator; guards: Row[]}>;
  now?: () => number;
}) {
  const {db, authorize, now = Date.now} = options;
  const tables = financialDispatchTables();

  return async function execute(operation: string, body: Row) {
    const auth = await authorize();
    if (!auth.guards.length || auth.actor.branchId !== body.branchId) {
      return fail('POST_DELIVERY_RETURN_FORBIDDEN');
    }
    if (operation === 'list_post_delivery_returns') {
      const selector = Object.keys(body).sort().join(',');
      if (selector !== 'branchId' &&
          (selector !== 'after,branchId' || !quoteEntityIdValid(body.after))) {
        return fail('POST_DELIVERY_RETURN_INVALID');
      }
      const response = await db.send(new QueryCommand({
        TableName: tables.holds, ConsistentRead: true, Limit: 100,
        KeyConditionExpression: 'orderId=:branch AND begins_with(sk,:prefix)',
        ExpressionAttributeValues: {':branch': queueKey(body.branchId, '').orderId, ':prefix': 'ORDER#'},
        ExclusiveStartKey: body.after ? queueKey(body.branchId, body.after) : undefined,
      }));
      const items = (response.Items ?? []).filter(item =>
        item.kind === 'POST_DELIVERY_RETURN_POINTER' && item.branchId === auth.actor.branchId);
      const next = response.LastEvaluatedKey?.sk;
      const after = typeof next === 'string' && next.startsWith('ORDER#') &&
        quoteEntityIdValid(next.slice(6)) ? next.slice(6) : null;
      const current = await authorize();
      if (!current.guards.length || quoteHash(current.actor) !== quoteHash(auth.actor)) {
        return fail('POST_DELIVERY_RETURN_FORBIDDEN');
      }
      return {success: true, items, more: after !== null, after};
    }

    if (!quoteEntityIdValid(body.orderId)) return fail('POST_DELIVERY_RETURN_INVALID');
    const orderKey = {PK: 'ORDER#' + body.orderId, SK: 'META'};
    const key = {orderId: body.orderId, sk: planKey};
    const [order, plan, complaint] = await Promise.all([
      strongGet(db, tables.orders, orderKey),
      strongGet(db, tables.holds, key),
      strongGet(db, tables.holds, {orderId: body.orderId, sk: caseKey}),
    ]);
    if (!order || !plan || !complaint || order.storeId !== auth.actor.branchId ||
        order.orderId !== body.orderId || plan.branchId !== order.storeId ||
        plan.caseId !== complaint.caseId || complaint.branchId !== order.storeId ||
        complaint.goodsReturn?.planRequestId !== plan.planRequestId ||
        plan.kind !== 'POST_DELIVERY_GOODS_RETURN' || complaint.kind !== 'CUSTOMER_POST_DELIVERY_CASE' ||
        plan.allocationDigest !== order.commercialPricing?.goodsDiscountAllocation?.digest ||
        !['delivered', 'completed'].includes(order.status) ||
        order.deletedAt != null || order.deletionRequestId != null || order.isDeleted === true) {
      return fail('POST_DELIVERY_RETURN_UNAVAILABLE');
    }
    if (operation === 'read_post_delivery_return') {
      if (Object.keys(body).sort().join(',') !== 'branchId,orderId') return fail('POST_DELIVERY_RETURN_INVALID');
      const current = await authorize();
      if (!current.guards.length || quoteHash(current.actor) !== quoteHash(auth.actor)) {
        return fail('POST_DELIVERY_RETURN_FORBIDDEN');
      }
      if (plan.method !== 'CUSTOMER_DIRECT') return fail('POST_DELIVERY_RETURN_UNAVAILABLE');
      return {...view(plan), ...(complaint.state === 'CLOSED' ? {receivingClosed: true} : {})};
    }

    if (operation !== 'record_post_delivery_receipt' ||
        Object.keys(body).sort().join(',') !== 'branchId,caseId,expectedVersion,items,orderId,requestId' ||
        !idempotencyKey.test(body.requestId ?? '') || body.caseId !== plan.caseId ||
        !Number.isSafeInteger(body.expectedVersion)) return fail('POST_DELIVERY_RETURN_INVALID');
    const eventKey = {orderId: plan.orderId, sk: 'POST_DELIVERY_GOODS_RECEIPT#' + body.requestId};
    const requestDigest = quoteHash({body, operatorId: auth.actor.subjectId});
    const old = await strongGet(db, tables.holds, eventKey);
    if (old) {
      if (old.requestDigest !== requestDigest) return fail('POST_DELIVERY_RETURN_CONFLICT');
      return {...old.result, replayed: true};
    }
    if (plan.version !== body.expectedVersion || !['AWAITING_RECEIPT','PARTIALLY_RECEIVED','DISCREPANCY'].includes(plan.status) ||
        ['CLOSED', 'APPEAL_REVIEW'].includes(complaint.state)) return fail('POST_DELIVERY_RETURN_CONFLICT');

    const remaining = plan.lines.filter((line: Row) => line.receivedQty < line.expectedQty)
      .map((line: Row) => ({lineId: line.lineId, name: line.name, expectedQty: line.expectedQty - line.receivedQty}));
    const data = {schemaVersion: 1, orderId: plan.orderId, lines: remaining};
    const at = new Date(now()).toISOString();
    if (!Array.isArray(body.items)) return fail('POST_DELIVERY_RETURN_INVALID');
    const unitsByLine = new Map<string, string[]>();
    const submitted = body.items.map((item: Row) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return fail('POST_DELIVERY_RETURN_INVALID');
      }
      const {unitConditions, ...line} = item;
      if (unitConditions === undefined) return line;
      if (!Array.isArray(unitConditions) || unitConditions.length !== line.receivedQty ||
          unitConditions.length < 1 || unitConditions.length > 1000 ||
          unitConditions.some(state =>
            !['INTACT_NOT_RESALEABLE','DAMAGED','UNKNOWN'].includes(state))) {
        return fail('POST_DELIVERY_RETURN_INVALID');
      }
      unitsByLine.set(line.lineId, unitConditions);
      return {...line, condition: unitConditions.every(state => state === unitConditions[0])
        ? unitConditions[0] : 'UNKNOWN'};
    });
    const priorReceipt = verifyReturnItemReceipt(
      {...data, digest: quoteHash(data)}, submitted, auth.actor.subjectId, at,
    ).receipt;
    const {digest: _, ...receiptBody} = priorReceipt;
    const expandedReceipt = {...receiptBody, lines: priorReceipt.lines.map((line: Row) =>
      unitsByLine.has(line.lineId) ? {...line, unitConditions: unitsByLine.get(line.lineId)} : line)};
    const receipt = unitsByLine.size ? {...expandedReceipt, digest: quoteHash(expandedReceipt)} : priorReceipt;
    const receives = new Map(receipt.lines.map((line: Row) => [line.lineId, line]));
    const state = receipt.receivedTotal === 0 ? 'DISCREPANCY'
      : receipt.unresolvedTotal > 0 ? 'PARTIALLY_RECEIVED' : 'RECEIVED';
    const event = {
      ...eventKey, kind: 'POST_DELIVERY_GOODS_RECEIPT', caseId: plan.caseId,
      branchId: plan.branchId, orderId: plan.orderId, method: plan.method,
      planVersion: plan.version, operatorId: auth.actor.subjectId,
      deviceId: auth.actor.deviceId, sessionId: auth.actor.sessionId, requestDigest, receipt, at,
    };
    const next = {
      ...plan, status: state, version: plan.version + 1, updatedAt: at,
      lines: plan.lines.map((line: Row) => {
        const entry = receives.get(line.lineId);
        const verified = entry?.unitConditions
          ? entry.unitConditions.filter((condition: string) => condition !== 'UNKNOWN').length
          : entry?.condition !== 'UNKNOWN' ? entry?.receivedQty ?? 0 : 0;
        return {...line, receivedQty: line.receivedQty + (entry?.receivedQty ?? 0),
          verifiedQty: (line.verifiedQty ?? 0) + verified};
      }),
      lastReceipt: {receivedQty: receipt.receivedTotal, receiptId: body.requestId, at},
    };
    const pointerKey = queueKey(plan.branchId, plan.orderId);
    const pointer = await strongGet(db, tables.holds, pointerKey);
    if (!pointer || pointer.caseId !== plan.caseId || pointer.version !== plan.version) {
      return fail('POST_DELIVERY_RETURN_CONFLICT');
    }
    const guards = await authorize();
    if (quoteHash(guards.actor) !== quoteHash(auth.actor) || !guards.guards.length) {
      return fail('POST_DELIVERY_RETURN_FORBIDDEN');
    }
    const result = view(next);
    const ops = [
      ...guards.guards,
      exactCheck(tables.orders, orderKey, order, ['orderId','storeId','status','userSub','commercialPricing','financeRollout','deletedAt','deletionRequestId','isDeleted']),
      exactCheck(tables.holds, {orderId: order.orderId, sk: caseKey}, complaint, ['caseId','version','state','branchId','goodsReturn']),
      absent(tables.deletion, {pk: 'ACCOUNT_LIFECYCLE#MERCHANT#' + auth.actor.ownerId, sk: 'META'}),
      absent(tables.deletion, {pk: 'ACCOUNT_LIFECYCLE#CUSTOMER#' + order.userSub, sk: 'META'}),
      put(tables.holds, key, next, plan),
      state === 'RECEIVED'
        ? {Delete: {...exactCheck(tables.holds, pointerKey, pointer, ['version','caseId']).ConditionCheck}}
        : put(tables.holds, pointerKey, queueItem(next), pointer),
      put(tables.holds, eventKey, {...event, digest: quoteHash(event), result}),
    ];
    try {
      await db.send(new TransactWriteCommand({TransactItems: ops}));
    } catch (error) {
      const committed = await strongGet(db, tables.holds, eventKey);
      if (committed?.requestDigest === requestDigest) return {...committed.result, replayed: true};
      if ((error as Error).name === 'TransactionCanceledException') return fail('POST_DELIVERY_RETURN_CONFLICT');
      throw error;
    }
    return result;
  };
}

const refundKey = (orderId: string) => ({orderId, sk: 'POST_DELIVERY_UNIT_REFUNDS'});

export async function reservePostDeliveryUnits(db: Db, order: Row, input: Row, proof: {
  collectedGoods: Money;
  collectionProofDigest: string;
}, existingRefunds: Row[], operator: string, at: string) {
  const table = financialDispatchTables().holds;
  const key = refundKey(order.orderId);
  const planSelector = {orderId: order.orderId, sk: planKey};
  const complaintSelector = {orderId: order.orderId, sk: caseKey};
  const [current, plan, complaint] = await Promise.all([
    strongGet(db, table, key),
    strongGet(db, table, planSelector),
    strongGet(db, table, complaintSelector),
  ]);
  const allocation = order.commercialPricing?.goodsDiscountAllocation;
  if (!allocation || !plan || !complaint || plan.caseId !== complaint.caseId ||
      plan.kind !== 'POST_DELIVERY_GOODS_RETURN' || complaint.kind !== 'CUSTOMER_POST_DELIVERY_CASE' ||
      complaint.goodsReturn?.planRequestId !== plan.planRequestId || complaint.ownerId !== operator ||
      plan.branchId !== order.storeId || complaint.branchId !== order.storeId ||
      plan.allocationDigest !== allocation.digest || plan.version !== input.returnVersion ||
      !['PARTIALLY_RECEIVED', 'RECEIVED', 'NO_PHYSICAL_RETURN_REQUIRED'].includes(plan.status) ||
      !['IN_REVIEW','WAITING_CUSTOMER'].includes(complaint.state) ||
      !Array.isArray(input.goodsLines) || input.goodsLines.length < 1 || input.goodsLines.length > 100) {
    return fail('REFUND_GOODS_RECEIPT_REQUIRED');
  }
  if (current && (current.kind !== 'POST_DELIVERY_UNIT_REFUNDS' || current.branchId !== plan.branchId ||
      current.allocationDigest !== allocation.digest || !Array.isArray(current.refunds))) {
    return fail('POST_DELIVERY_RETURN_CONFLICT');
  }
  const refunds: Row[] = current?.refunds ?? [];
  if (refunds.length >= 100 || refunds.some(refund =>
      refund.status === 'RESERVED' || refund.refundId === input.refundId) ||
      existingRefunds.some(refund => refund.status !== 'CANCELLED' && refund.source?.kind === 'COMPANY_CASHBOX' &&
        !refunds.some(record => record.refundId === refund.refundId))) {
    return fail('POST_DELIVERY_RETURN_CONFLICT');
  }
  const resolvedUnits = refunds.filter(refund => refund.status === 'PAID' || refund.status === 'RESOLVED').flatMap(refund => refund.units);
  const previouslyPaid = new Map<string, number>();
  for (const unit of resolvedUnits) {
    previouslyPaid.set(unit.lineId, (previouslyPaid.get(unit.lineId) ?? 0) + unit.quantity);
  }
  for (const line of input.goodsLines) {
    if (!line || !validReturnLineId(line.lineId) || Object.keys(line).sort().join(',') !== 'lineId,quantity' ||
        !Number.isSafeInteger(line.quantity) || line.quantity < 1) return fail('REFUND_GOODS_RECEIPT_REQUIRED');
    const approvedLine = plan.lines.find((item: Row) => item.lineId === line.lineId);
    const eligible = plan.method === 'NO_PHYSICAL_RETURN' ? approvedLine?.expectedQty : approvedLine?.verifiedQty;
    if ((previouslyPaid.get(line.lineId) ?? 0) + line.quantity > (eligible ?? 0)) {
      return fail('REFUND_GOODS_RECEIPT_REQUIRED');
    }
  }
  const refund = calculateOrderGoodsDiscountRefund({
    orderId: order.orderId, allocation, collectedGoods: proof.collectedGoods,
    acceptedReturn: input.goodsLines,
    alreadyRefunded: [], resolvedUnits,
  });
  const next = {
    ...key, kind: 'POST_DELIVERY_UNIT_REFUNDS', version: (current?.version ?? 0) + 1,
    branchId: plan.branchId, allocationDigest: allocation.digest,
    refunds: [...refunds, {...refund, refundId: input.refundId, status: 'RESERVED',
      channel: 'CASH', approvedBy: operator, approvedAt: at, caseId: plan.caseId,
      planVersion: plan.version, collectionProofDigest: proof.collectionProofDigest}],
  };
  return {refund, operations: [
    exactCheck(table, complaintSelector, complaint, ['version','state','caseId','goodsReturn']),
    exactCheck(table, planSelector, plan, ['version','caseId','allocationDigest']),
    put(table, key, next, current ?? undefined),
  ]};
}

export async function updatePostDeliveryUnitRefund(db: Db, order: Row, refund: Row,
  status: 'PAID'|'CANCELLED', at: string, journal?: {journalId: string; digest: string}) {
  const table = financialDispatchTables().holds;
  const key = refundKey(order.orderId);
  const current = await strongGet(db, table, key);
  const entry = current?.refunds?.find((value: Row) => value.refundId === refund.refundId);
  if (!current || !entry) return null;
  if (current.kind !== 'POST_DELIVERY_UNIT_REFUNDS' || current.branchId !== order.storeId ||
      current.allocationDigest !== order.commercialPricing?.goodsDiscountAllocation?.digest ||
      entry.status !== 'RESERVED' || entry.channel !== 'CASH' || refund.source?.kind !== 'COMPANY_CASHBOX' ||
      entry.collectionProofDigest !== refund.collectionProofDigest || entry.customerRefundIqd !== refund.amountIqd ||
      (status === 'PAID' && (!journal?.journalId || !journal?.digest))) {
    return fail('POST_DELIVERY_RETURN_CONFLICT');
  }
  const operations: NonNullable<TransactWriteCommandInput["TransactItems"]> = [put(table, key, {...current, version: current.version + 1,
    refunds: current.refunds.map((value: Row) => value.refundId === refund.refundId
      ? {...value, status, at, ...(journal ? {journal} : {})} : value),
  }, current)];
  const budgetPin=order.commercialPricing?.funding?.campaignBudget;
  if(status==='PAID'&&budgetPin){
    const commitmentKey={orderId:order.orderId,sk:'FULL_CASH_FUNDING_COMMITMENT'};
    const commitment=await strongGet(db,table,commitmentKey);
    if(!commitment||commitment.status!=='CONSUMED'||
       commitment.snapshotDigest!==order.financialSnapshot?.digest)return fail('GOODS_CAMPAIGN_BUDGET_UNAVAILABLE');
    operations.push(exactCheck(table,commitmentKey,commitment,['status','snapshotDigest','campaignBudget']));
    operations.push(...await resolveGoodsCampaignBudget(db,commitment.campaignBudget,budgetPin,
      order.storeId,'REVERSE',at,{
       merchantIqd:entry.merchantFundingReversedIqd,platformIqd:entry.platformFundingReversedIqd,
      },{orderId:order.orderId,refundId:refund.refundId}));
  }
  return operations;
}
