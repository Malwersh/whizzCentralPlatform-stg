'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {fromWholeIqd: money} = require('../dist/money');
const {createOrderGoodsDiscountAllocation: allocate} = require('../dist/orderGoodsDiscountAllocation');
const {calculateOrderGoodsDiscountRefund: refund} = require('../dist/orderGoodsDiscountRefund');

test('buy-get partial returns use pinned paid and free units and conserve funding', () => {
    const allocation = allocate({
        orderId: 'order', goodsFingerprint: 'accepted', basis: 'perItem',
        lines: [{productId: 'a', unitPrice: money(1000), quantity: 3}],
        weights: [{lineId: 'a', unitWeightMinor: money(1000).minorAmount,
            eligibleUnits: {firstUnit: 3, quantity: 1}}],
        discount: money(1000), merchantShare: money(600), platformShare: money(400),
    });
    const request = {
        orderId: 'order', allocation, collectedGoods: money(2000),
        acceptedReturn: [{lineId: 'a', quantity: 1}],
    };
    const first = refund({...request, alreadyRefunded: []});
    const free = refund({...request, alreadyRefunded: [{lineId: 'a', quantity: 2}]});
    assert.equal(first.customerRefundIqd, 1000);
    assert.equal(first.merchantFundingReversedIqd, 0);
    assert.equal(free.customerRefundIqd, 0);
    assert.equal(free.merchantFundingReversedIqd, 600);
    assert.equal(free.platformFundingReversedIqd, 400);
    assert.equal(free.merchantReceivableDecreaseIqd, 400);
    const mixed = refund({...request, alreadyRefunded: [{lineId: 'a', quantity: 1}],
        acceptedReturn: [{lineId: 'a', quantity: 2}]});
    assert.deepEqual(mixed.units, [
        {lineId: 'a', firstUnit: 2, quantity: 1},
        {lineId: 'a', firstUnit: 3, quantity: 1},
    ]);
    assert.equal(mixed.customerRefundIqd, 1000);
    assert.equal(mixed.merchantFundingReversedIqd, 600);
    assert.equal(mixed.platformFundingReversedIqd, 400);
    assert.equal(mixed.merchantReceivableDecreaseIqd, 1400);
    assert.throws(() => refund({...request, alreadyRefunded: [{lineId: 'a', quantity: 3}]}),
        {code: 'GOODS_UNIT_REFUND_REVIEW_REQUIRED'});
});

test('a free unit can be resolved first while preserving later refunds for the paid units', () => {
    const allocation = allocate({
        orderId: 'order', goodsFingerprint: 'accepted', basis: 'perItem',
        lines: [{productId: 'a', unitPrice: money(1000), quantity: 3}],
        weights: [{lineId: 'a', unitWeightMinor: money(1000).minorAmount,
            eligibleUnits: {firstUnit: 3, quantity: 1}}],
        discount: money(1000), merchantShare: money(600), platformShare: money(400),
    });
    const request = {
        orderId: 'order', allocation, collectedGoods: money(2000),
        alreadyRefunded: [], acceptedReturn: [{lineId: 'a', quantity: 1}],
    };
    const free = refund({...request, freeUnitsOnly: true});
    assert.equal(free.customerRefundIqd, 0);
    assert.equal(free.merchantReceivableDecreaseIqd, 400);
    assert.deepEqual(free.units, [{lineId: 'a', firstUnit: 3, quantity: 1}]);
    assert.throws(() => refund({...request, freeUnitsOnly: true, resolvedUnits: free.units}),
        {code: 'GOODS_UNIT_REFUND_REVIEW_REQUIRED'});

    const paid = refund({...request, resolvedUnits: free.units,
        acceptedReturn: [{lineId: 'a', quantity: 2}]});
    assert.equal(paid.customerRefundIqd, 2000);
    assert.equal(paid.platformFundingReversedIqd, 0);
    assert.deepEqual(paid.units, [{lineId: 'a', firstUnit: 1, quantity: 2}]);
    assert.throws(() => refund({...request, resolvedUnits: [...free.units, ...free.units]}),
        {code: 'GOODS_UNIT_REFUND_REVIEW_REQUIRED'});
});

test('meal bundle refunds the original allocated amount and keeps the extra unit at full price', () => {
    const {planMealBundle} = require('../dist/orderGoodsPricing');
    const lines = [{productId:'main',unitPrice:money(20000),quantity:2},
        {productId:'side',unitPrice:money(10000),quantity:1}];
    const terms = {version:1,priceIqd:20000,components:[
        {productId:'main',quantity:1},{productId:'side',quantity:1},
    ]};
    const conditions = [{ConditionCheck:{Key:{sk:'MENU_VERSION#ACTIVE'}}}];
    assert.equal(planMealBundle({lines:lines.slice(0,1),conditions},terms).amount,0);
    assert.equal(planMealBundle({lines:[lines[0],{...lines[1],lineId:'CONFIG#test',selectedOptions:{s:['a']}}],conditions},terms).amount,0);
    assert.equal(planMealBundle({lines,conditions},{...terms,priceIqd:30000}).amount,0);
    assert.throws(() => planMealBundle({lines,conditions},{...terms,priceIqd:20001}),
        {message:'OFFER_MEAL_BUNDLE_UNAVAILABLE'});
    const plan = planMealBundle({lines,conditions},terms);
    assert.deepEqual(plan,planMealBundle({lines:[...lines].reverse(),conditions},terms));
    const allocation = allocate({orderId:'meal',goodsFingerprint:'accepted',basis:'perItem',lines,
        weights:plan.weights,discount:money(10000),merchantShare:money(10000),platformShare:money(0)});
    const request = {orderId:'meal',allocation,collectedGoods:money(40000)};
    const discounted = refund({...request,alreadyRefunded:[],acceptedReturn:[{lineId:'main',quantity:1}]});
    const extra = refund({...request,alreadyRefunded:[{lineId:'main',quantity:1}],
        acceptedReturn:[{lineId:'main',quantity:1}]});
    const side = refund({...request,alreadyRefunded:[{lineId:'main',quantity:2}],
        acceptedReturn:[{lineId:'side',quantity:1}]});
    assert.deepEqual([discounted.customerRefundIqd,extra.customerRefundIqd,side.customerRefundIqd],
        [13333,20000,6667]);
    assert.equal(discounted.merchantFundingReversedIqd+extra.merchantFundingReversedIqd+side.merchantFundingReversedIqd,10000);
});

test('upgraded meal components use one shared stock of units and refund the original upgrade allocation', () => {
    const {planMealBundle, mealBundleExposure} = require('../dist/orderGoodsPricing');
    const terms = {version:1,priceIqd:20000,components:[
        {productId:'main',quantity:1},
        {productId:'side',quantity:2,alternatives:[{productId:'premium',upgradeIqd:2000}]},
    ]};
    const conditions = [{ConditionCheck:{Key:{sk:'MENU_VERSION#ACTIVE'}}}];
    const line = (productId, price, quantity) => ({productId,unitPrice:money(price),quantity});
    const manifest = [line('main',20000,1),line('side',10000,2),line('premium',15000,2)];
    assert.equal(mealBundleExposure({lines:manifest,conditions},terms).maximumSavingMinor,26000000);
    const lines = [line('main',20000,1),line('side',10000,1),line('premium',15000,1)];
    const plan = planMealBundle({lines,conditions},terms);
    assert.equal(plan.upgradeMinor,2000000);
    assert.equal(plan.amount,23000000);
    const allocation = allocate({orderId:'upgraded-meal',goodsFingerprint:'accepted',basis:'perItem',lines,
        weights:plan.weights,discount:money(23000),merchantShare:money(23000),platformShare:money(0)});
    const result = refund({orderId:'upgraded-meal',allocation,collectedGoods:money(22000),
        alreadyRefunded:[],acceptedReturn:[{lineId:'premium',quantity:1}]});
    assert.equal(result.customerRefundIqd,7333);
    assert.equal(result.merchantFundingReversedIqd,7667);
    assert.throws(() => planMealBundle({lines,conditions},{...terms,components:[
        terms.components[0], {...terms.components[1],alternatives:[{productId:'main',upgradeIqd:0}]},
    ]}), {message:'OFFER_MEAL_BUNDLE_UNAVAILABLE'});
});
