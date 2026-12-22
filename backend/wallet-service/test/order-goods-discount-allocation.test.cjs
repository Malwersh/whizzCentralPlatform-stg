'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {fromWholeIqd: money} = require('../dist/money');
const {createOrderGoodsDiscountAllocation: allocate} = require('../dist/orderGoodsDiscountAllocation');
const {calculateOrderGoodsDiscountRefund: refund} = require('../dist/orderGoodsDiscountRefund');
const {createStagingCommercialSource} = require('../dist/orderCommercialSource');
const {quoteHash} = require('../dist/deliveryQuoteRecord');
const {createReturnItemManifest, verifyReturnItemReceipt} = require('../dist/returnItems');
const {fixture} = require('./helpers/commercial-source-fixture.cjs');

function line(productId, price, quantity = 1) {
    return {productId, unitPrice: money(price), quantity};
}

function input(lines, discount, merchant, eligible = lines) {
    return {
        orderId: 'order', goodsFingerprint: 'accepted', basis: 'order', lines,
        weights: eligible.map(({productId, unitPrice}) => ({lineId: productId, unitWeightMinor: unitPrice.minorAmount})),
        discount: money(discount), merchantShare: money(merchant), platformShare: money(discount - merchant),
    };
}

test('largest remainders use deterministic unit order, including ties between lines', () => {
    const lines = [line('c', 500), line('b', 500), line('a', 500)];
    const result = allocate(input(lines, 500, 300));
    assert.deepEqual(result.groups.map(g => [g.lineId, g.discountIqd, g.merchantIqd, g.platformIqd]),
        [['a', 167, 100, 67], ['b', 167, 100, 67], ['c', 166, 100, 66]]);
    assert.equal(result.digest, allocate(input([...lines].reverse(), 500, 300)).digest);
});

test('per-item and excluded merchandise allocations are exact and compact', () => {
    const lines = [line('a', 1000, 10000), line('b', 2000)];
    const terms = input(lines, 2500000, 1000000, lines.slice(0, 1));
    terms.basis = 'perItem';
    terms.weights[0].unitWeightMinor = money(250).minorAmount;
    const result = allocate(terms);
    assert.deepEqual(result.groups.map(g => [g.lineId, g.quantity, g.discountIqd, g.merchantIqd, g.platformIqd, g.customerIqd]),
        [['a', 10000, 250, 100, 150, 750], ['b', 1, 0, 0, 0, 2000]]);
    assert.throws(() => allocate({...terms, platformShare: money(1)}), {code: 'GOODS_DISCOUNT_ALLOCATION_UNAVAILABLE'});
});

test('only accepted units are reversed using the original payment and funding amounts', () => {
    const allocation = allocate(input([line('a', 12000), line('b', 8000)], 3000, 1800));
    const terms = {
        orderId: 'order', allocation, collectedGoods: money(17000),
        alreadyRefunded: [], acceptedReturn: [{lineId: 'b', quantity: 1}],
    };
    assert.deepEqual(refund(terms), {
        allocationDigest: allocation.digest, units: [{lineId: 'b', firstUnit: 1, quantity: 1}],
        customerRefundIqd: 6800, merchantFundingReversedIqd: 720, platformFundingReversedIqd: 480,
        merchantReceivableDecreaseIqd: 7280,
    });
    for (const patch of [
        {collectedGoods: money(0)}, {collectedGoods: money(6799)}, {orderId: 'foreign'},
        {alreadyRefunded: terms.acceptedReturn}, {allocation: {...allocation, discountIqd: 4000}},
    ]) {
        assert.throws(() => refund({...terms, ...patch}), {code: 'GOODS_UNIT_REFUND_REVIEW_REQUIRED'});
    }
});

test('returning two units in separate operations preserves the pinned remainder and never exceeds collection', () => {
    const allocation = allocate(input([line('a', 1000, 2)], 501, 201));
    const terms = {
        orderId: 'order', allocation, collectedGoods: money(1499),
        alreadyRefunded: [], acceptedReturn: [{lineId: 'a', quantity: 1}],
    };
    const first = refund(terms);
    const second = refund({...terms, alreadyRefunded: terms.acceptedReturn});
    const whole = refund({...terms, acceptedReturn: [{lineId: 'a', quantity: 2}]});
    assert.equal(first.units[0].firstUnit, 1);
    assert.equal(second.units[0].firstUnit, 2);
    for (const key of ['customerRefundIqd', 'merchantFundingReversedIqd', 'platformFundingReversedIqd']) {
        assert.equal(first[key] + second[key], whole[key]);
    }
});

test('configured variants preserve the same line identity for discount allocation and physical return evidence', () => {
    const optionLine = size => 'CONFIG#'+quoteHash({productId:'fish',selectedOptions:{size:[size]}});
    const large = optionLine('large');
    const small = optionLine('small');
    const lines = [
        {...line('fish',12000),lineId:large},
        {...line('fish',8000),lineId:small},
    ];
    const allocation = allocate({...input(lines,3000,1800),weights:lines.map(line => ({
        lineId:line.lineId,unitWeightMinor:line.unitPrice.minorAmount,
    }))});
    const order = {orderId:'order',assignmentAttemptCounter:1,items:lines.map(line => ({
        lineId:line.lineId,name:'وجبة سمك',quantity:line.quantity,
    }))};
    const manifest = createReturnItemManifest(order,'a'.repeat(64));
    const proof = verifyReturnItemReceipt(manifest,[
        {lineId:small,receivedQty:1,condition:'SEALED_INTACT'},
        {lineId:large,receivedQty:0,condition:'MISSING'},
    ],'merchant','2026-12-16T00:00:00.000Z');
    assert.equal(proof.receipt.receivedTotal,1);
    assert.deepEqual(new Set(proof.receipt.lines.map(line => line.lineId)),
        new Set(allocation.groups.map(unit => unit.lineId)));
    const malformed = {...order,items:[{...order.items[0],lineId:'CONFIG#invalid'}]};
    assert.equal(createReturnItemManifest(malformed,'a'.repeat(64)),null);
});

test('commercial checkout pins identical funding allocations for wallet holds and full-cash commitments', async () => {
    const manifests = [];
    for (const enableFullCash of [false, true]) {
        const f = fixture('org', 'owner', options => createStagingCommercialSource({...options, enableFullCash}));
        f.funded();
        Object.assign(f.input.discount.campaign, {usage_limit: 10, type: 'fixedAmount', value: 1000});
        const seed = await f.prepare();
        assert.equal(seed.goodsDiscountAllocation, undefined);
        f.input.discount.allocation = {
            goodsFingerprint: seed.goodsFingerprint, weights: [{lineId: 'p1', unitWeightMinor: 3500000}],
        };
        const result = await f.prepare();
        assert.notEqual(result.digest, seed.digest);
        assert.equal(result.digest, (await f.prepare()).digest);
        assert.deepEqual(result.operations, seed.operations);
        assert.deepEqual(result.financialSnapshot, seed.financialSnapshot);
        assert.equal(result.operations.some(op => op.Put?.Item.sk === 'FULL_CASH_FUNDING_COMMITMENT'), enableFullCash);
        assert.equal(result.operations.some(op => op.Put?.Item.sk === 'PROMOTION_FUNDING'), !enableFullCash);
        assert.equal(result.goodsDiscountAllocation.platformIqd, 500);
        manifests.push(result.goodsDiscountAllocation);
        f.input.discount.allocation.goodsFingerprint = 'stale';
        await assert.rejects(f.prepare(), {code: 'CART_PRICE_CHANGED'});
    }
    assert.deepEqual(manifests[0], manifests[1]);
});
