'use strict';

const { createHash, randomUUID } = require('node:crypto');

const types = ['kitchen', 'customer'];
const outcomes = new Set(['SENT', 'FAILED', 'UNCERTAIN']);
const accepted = new Set([
  'confirmed', 'accepted', 'preparing', 'in_kitchen', 'ready',
  'ready_for_pickup', 'assigned', 'heading_to_store', 'arrived_at_store',
  'picked_up', 'on_the_way', 'delivered',
]);
const noLongerPreparing = new Set(['picked_up', 'on_the_way', 'delivered']);
const idPattern = /^[a-f0-9-]{36}$/i;
const digest = value => createHash('sha256').update(value).digest('hex');

function projectOrder(order, type, orderId, businessId) {
  const fields = ['orderNumber', 'storeOrderNumber', 'createdAt', 'confirmedAt', 'estimatedReadyAt', 'status', 'notes'];
  if (type === 'customer') fields.push(
    'totalAmount', 'deliveryFee', 'paymentMethod', 'paymentStatus', 'subtotal',
    'discount_legacy', 'serviceFee_legacy', 'tip_legacy', 'packagingFee_legacy', 'tax_legacy',
  );
  const result = Object.fromEntries(fields.filter(key => order[key] !== undefined).map(key => [key, order[key]]));
  const itemFields = ['id', 'itemId', 'skuId', 'dishId', 'name', 'dishName', 'productName', 'quantity', 'notes', 'specialInstructions'];
  if (type === 'customer') itemFields.push('price', 'unitPrice', 'totalPrice', 'subtotal');
  result.items = (Array.isArray(order.items) ? order.items : []).map(item => ({
    ...Object.fromEntries(itemFields.filter(key => ['string', 'number'].includes(typeof item?.[key])).map(key => [key, item[key]])),
    optionSummary: (Array.isArray(item?.optionSummary) ? item.optionSummary : []).filter(value => typeof value === 'string'),
    ...(type === 'customer' && Array.isArray(item?.optionPrices) ? {
      optionPrices: item.optionPrices.filter(row => typeof row?.label === 'string' &&
        Number.isSafeInteger(row.unitChargeMinor) && row.unitChargeMinor >= 0)
        .map(({label, unitChargeMinor}) => ({label, unitChargeMinor})),
    } : {}),
    modifiers: (Array.isArray(item?.modifiers) ? item.modifiers : [])
      .filter(value => typeof value?.name === 'string').map(({ name }) => ({ name })),
  }));
  if (type === 'customer' && Number.isSafeInteger(order.cashCollectedAmount) && order.cashCollectedAmount >= 0) {
    result.cashCollectedAmount = order.cashCollectedAmount;
  }
  if (type === 'customer' && order.pricing) {
    const amounts = ['goodsSubtotal', 'deliveryFee', 'serviceFee', 'discount', 'tip', 'packagingFee', 'tax', 'rounding', 'total'];
    result.pricing = Object.fromEntries(amounts.filter(key => Number.isFinite(order.pricing[key])).map(key => [key, order.pricing[key]]));
  }
  return { ...result, orderId, businessId };
}

function create({ get, rows, check, put, tx, fail, table, ordersTable, now }) {
  const state = job => ({
    jobId: job.jobId,
    orderId: job.orderId,
    ...(job.orderNumber?{orderNumber:job.orderNumber}:{}),
    receiptType: job.receiptType,
    operation: job.operation,
    status: job.status,
    ...(job.resolution?{resolution:job.resolution}:{}),
    copies: job.copies,
    printerId: job.printerId,
    deviceId: job.executingDeviceId,
  });
  const orderScope = ['businessId', 'storeId', 'merchantId'];
  function orderGuard(key, order, businessId) {
    const index = orderScope.findIndex(field => order?.[field]);
    if (index < 0 || order[orderScope[index]] !== businessId) return null;
    const names = { '#scope': orderScope[index], '#status': 'status' };
    const values = { ':branch': businessId };
    let expression = '#scope=:branch';
    if (order.status === undefined) expression += ' AND attribute_not_exists(#status)';
    else {
      expression += ' AND #status=:status';
      values[':status'] = order.status;
    }
    for (let i = 0; i < index; i++) {
      const field = orderScope[i];
      names['#prior' + i] = field;
      if (order[field] === undefined) expression += ' AND attribute_not_exists(#prior' + i + ')';
      else {
        expression += ' AND #prior' + i + '=:prior' + i;
        values[':prior' + i] = order[field];
      }
    }
    return { ConditionCheck: {
      TableName: ordersTable, Key: key, ConditionExpression: expression,
      ExpressionAttributeNames: names, ExpressionAttributeValues: values,
    } };
  }

  async function run(db, { b, d, common, actor }, input) {
    const pk = d.pk, at = now();
    if (input.action === 'read_print_jobs') {
      if (!actor || typeof input.orderId !== 'string' || !input.orderId.trim() || input.orderId.length > 180) fail('INVALID_PRINT_REQUEST', 400);
      const key = { PK: 'ORDER#' + input.orderId, SK: 'META' };
      const order = await get(db, ordersTable, key);
      const guard = orderGuard(key, order, b.businessId);
      if (!guard) fail('ORDER_BUSINESS_SCOPE_INVALID');
      const jobs = (await rows(db, pk, 'PRINT_JOB#'))
        .filter(job => job.ownerId === b.ownerId && job.orderId === input.orderId)
        .sort((a, b) => a.requestedAt - b.requestedAt || a.jobId.localeCompare(b.jobId))
        .slice(-30);
      await tx(db, [...common, guard]);
      return { jobs: jobs.map(state) };
    }
    const policy = await get(db, table, { pk, sk: 'PRINT_POLICY' });
    if (input.action === 'complete_print_job') {
      const { jobId, claimId, status } = input;
      if (!/^[a-f0-9]{64}$/.test(jobId || '') || !idPattern.test(claimId || '') || !outcomes.has(status)) fail('INVALID_PRINT_JOB', 400);
      const job = await get(db, table, { pk, sk: 'PRINT_JOB#' + jobId });
      if (!job || job.ownerId !== b.ownerId || job.executingDeviceId !== d.deviceId ||
          job.executingDeviceVersion !== d.version || job.claimId !== claimId) fail('PRINT_CLAIM_UNAVAILABLE', 409);
      if (job.status === status) {
        await tx(db, [...common, check(job)]);
        return { job: state(job) };
      }
      if (job.status !== 'SENDING') fail('PRINT_CLAIM_UNAVAILABLE', 409);
      const updated = { ...job, status, version: job.version + 1, completedAt: at };
      if(status==='FAILED'&&input.beforeSend===true&&job.operation==='AUTOMATIC'&&(job.attempt??1)<3) {
        updated.retryAt=at+30*(job.attempt??1);
      } else {
        delete updated.retryAt;
      }
      await tx(db, [...common, put(updated, job)]);
      return { job: state(updated) };
    }

    if (!policy || policy.ownerId !== b.ownerId || !policy.deviceId) fail('PRINT_DEVICE_NOT_CONFIGURED', 409);
    const fenced = [...common, check(policy)];
    const manualClaim=input.action==='claim_manual_print_job';
    const manualVerify=input.action==='verify_manual_print_claim';
    if (input.action === 'verify_print_claim' || manualVerify) {
      const {jobId,claimId}=input;
      if (!/^[a-f0-9]{64}$/.test(jobId||'') || !idPattern.test(claimId||'')) fail('INVALID_PRINT_JOB',400);
      const job=await get(db,table,{pk,sk:'PRINT_JOB#'+jobId});
      const authorizedExecutor=manualVerify
        ? actor&&job?.operation!=='AUTOMATIC'&&job?.requestedBy===actor.subjectId&&job?.requestedDeviceId===d.deviceId
        : policy.deviceId===d.deviceId&&!job?.requestedDeviceId;
      if (!authorizedExecutor || !job || job.ownerId!==b.ownerId ||
          job.businessId!==b.businessId || job.status!=='SENDING' || job.claimId!==claimId ||
          job.executingDeviceId!==d.deviceId || job.executingDeviceVersion!==d.version ||
          job.claimExpiresAt<=at || policy.targets?.[job.receiptType]!==job.printerId ||
          (job.operation==='AUTOMATIC'&&(!policy.automatic||policy.printCutover?.mode!=='CENTRAL'))) {
        fail('PRINT_CLAIM_UNAVAILABLE',409);
      }
      const catalog=await get(db,table,{pk,sk:'PRINT_CATALOG#'+d.deviceId});
      if(catalog?.ownerId!==b.ownerId||catalog?.deviceVersion!==d.version||
          !catalog.printers?.some(p=>p.id===job.printerId&&[job.receiptType,'both'].includes(p.type))) {
        fail('PRINT_TARGET_NOT_CONFIGURED',409);
      }
      const key={PK:'ORDER#'+job.orderId,SK:'META'};
      const order=await get(db,ordersTable,key),guard=orderGuard(key,order,b.businessId);
      if(!guard||!accepted.has(order.status)||(job.operation==='AUTOMATIC'&&noLongerPreparing.has(order.status))) {
        fail('ORDER_STATE_CONFLICT',409);
      }
      await tx(db,[...fenced,check(job,' AND claimExpiresAt>:now',{':now':now()}),check(catalog),guard]);
      return {authorized:true};
    }
    if (input.action === 'request_print_jobs') {
      if (!actor) fail('PERMISSION_REQUIRED');
      const { requestId, orderId, receiptType, reprint, localExecution } = input;
      if (!idPattern.test(requestId || '') || typeof orderId !== 'string' ||
          !orderId.trim() || orderId.length > 180 ||
          ![...types, 'all'].includes(receiptType) || typeof reprint !== 'boolean' || (localExecution!==undefined&&localExecution!==true)) fail('INVALID_PRINT_REQUEST', 400);
      const requestKey = { pk, sk: 'PRINT_REQUEST#' + digest(actor.subjectId + ':' + requestId) };
      const fingerprint = JSON.stringify([orderId, receiptType, reprint,...(localExecution?[d.deviceId]:[])]);
      async function previous() {
        const saved = await get(db, table, requestKey);
        if (!saved) return null;
        if (saved.ownerId !== b.ownerId || saved.fingerprint !== fingerprint) fail('PRINT_REQUEST_CONFLICT', 409);
        await tx(db, [...common, check(saved)]);
        return { jobs: saved.jobIds };
      }
      const replay = await previous();
      if (replay) return replay;
      const key = { PK: 'ORDER#' + orderId, SK: 'META' };
      const order = await get(db, ordersTable, key);
      const guard = orderGuard(key, order, b.businessId);
      if (!guard) fail('ORDER_BUSINESS_SCOPE_INVALID');
      if (!accepted.has(order.status)) fail('ORDER_STATE_CONFLICT', 409);
      const selected = (receiptType === 'all' ? types : [receiptType])
        .filter(type => policy.targets?.[type]);
      if (!selected.length) fail('PRINT_TARGET_NOT_CONFIGURED', 409);
      if(localExecution){
        const catalog=await get(db,table,{pk,sk:'PRINT_CATALOG#'+d.deviceId});
        if(catalog?.ownerId!==b.ownerId||catalog?.deviceVersion!==d.version||
            selected.some(type=>!catalog.printers?.some(p=>p.id===policy.targets[type]&&[type,'both'].includes(p.type)))) {
          fail('PRINT_TARGET_NOT_CONFIGURED',409);
        }
        fenced.push(check(catalog));
      }
      const originals=reprint?(await rows(db,pk,'PRINT_JOB#'))
        .filter(job=>job.ownerId===b.ownerId&&job.orderId===orderId&&job.orderSnapshot)
        .sort((a,b)=>a.startedAt-b.startedAt||a.jobId.localeCompare(b.jobId)):[];
      const jobs = selected.map(type => {
        const jobId = digest(b.ownerId + ':' + requestKey.sk + ':' + type);
        return {
          pk, sk: 'PRINT_JOB#' + jobId, jobId, ownerId: b.ownerId, businessId: b.businessId,
          orderId, receiptType: type, printerId: policy.targets[type], requestedPrinterId: policy.targets[type],
          ...(typeof order.orderNumber==='string'?{orderNumber:order.orderNumber}:{}),
          version: 1, status: 'QUEUED',
          copies: policy.receipts[type] || 1, requestedAt: at,
          operation: reprint ? 'REPRINT' : 'MANUAL',
          requestedBy: actor.subjectId, requestedByName: actor.name,
          ...(localExecution?{requestedDeviceId:d.deviceId}:{}),
          ...(reprint?{
            orderSnapshot:originals.find(job=>job.receiptType===type)?.orderSnapshot??
              projectOrder(order,type,orderId,b.businessId),
          }:{}),
        };
      });
      const record = { ...requestKey, ownerId: b.ownerId, fingerprint, version: 1, jobIds: jobs.map(job => job.jobId) };
      try {
        await tx(db, [...fenced, guard, put(record), ...jobs.map(job => put(job))]);
      } catch (error) {
        if (error.message !== 'VERSION_OR_STATE_CONFLICT') throw error;
        const retry = await previous();
        if (retry) return retry;
        throw error;
      }
      return { jobs: record.jobIds };
    }

    if(manualClaim&&(!actor||!/^[a-f0-9]{64}$/.test(input.jobId||'')))fail('INVALID_PRINT_JOB',400);
    if (!manualClaim&&policy.deviceId !== d.deviceId) fail('PRINT_PRIMARY_DEVICE_REQUIRED');
    const catalog = await get(db, table, { pk, sk: 'PRINT_CATALOG#' + d.deviceId });
    const available = (catalog?.ownerId === b.ownerId && catalog.deviceVersion === d.version)
      ? catalog.printers : [];
    if (available.length) fenced.push(check(catalog));
    const candidates=manualClaim
      ? [await get(db,table,{pk,sk:'PRINT_JOB#'+input.jobId})]
      : await rows(db,pk,'PRINT_JOB#');
    const jobs = candidates.filter(job => job?.ownerId === b.ownerId &&
      (manualClaim ? job.operation!=='AUTOMATIC'&&job.requestedBy===actor.subjectId&&job.requestedDeviceId===d.deviceId
        : !job.requestedDeviceId) &&
      ((job.status === 'QUEUED'||(job.status==='FAILED'&&job.operation==='AUTOMATIC'&&Number.isSafeInteger(job.retryAt)&&job.retryAt<=at)) &&
       (job.operation !== 'AUTOMATIC' || policy.automatic && policy.printCutover?.mode === 'CENTRAL') &&
       available.some(printer =>
        printer.id === policy.targets?.[job.receiptType] &&
        (printer.type === job.receiptType || printer.type === 'both')) ||
       job.status === 'SENDING' && job.claimExpiresAt <= at))
      .sort((a, b) => a.requestedAt - b.requestedAt || a.jobId.localeCompare(b.jobId));
    for (const job of jobs.slice(0, 10)) {
      if (job.status === 'SENDING') {
        await tx(db, [...fenced, put({ ...job, status: 'UNCERTAIN', version: job.version + 1, completedAt: at }, job)]);
        continue;
      }
      const printerId = policy.targets?.[job.receiptType];
      const key = { PK: 'ORDER#' + job.orderId, SK: 'META' };
      const order = await get(db, ordersTable, key);
      const guard = orderGuard(key, order, b.businessId);
      if (!guard || !accepted.has(order.status) ||
          (job.operation === 'AUTOMATIC' && noLongerPreparing.has(order.status))) {
        await tx(db, [...fenced, ...(guard ? [guard] : []),
          put({ ...job, status: 'CANCELLED', version: job.version + 1, completedAt: at }, job)]);
        continue;
      }
      const claimed = {
        ...job, printerId, status: 'SENDING', version: job.version + 1, claimId: randomUUID(),
        claimExpiresAt: at + 120, executingDeviceId: d.deviceId, executingDeviceVersion: d.version,
        startedAt: at, attempt:(job.attempt??0)+1,
        orderSnapshot:job.orderSnapshot??projectOrder(order,job.receiptType,job.orderId,b.businessId),
      };
      delete claimed.retryAt;
      await tx(db, [...fenced, guard, put(claimed, job)]);
      return { job: { ...state(claimed), claimId: claimed.claimId, order: claimed.orderSnapshot } };
    }
    await tx(db, fenced);
    return { job: null };
  }

  return { run };
}

module.exports = { create };
