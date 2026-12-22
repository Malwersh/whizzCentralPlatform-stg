'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{validate,reviewBounds}=require('../funding-campaign-limits');
const row={type:'fixedAmount',value:500,usage_limit:100,perCustomerLimit:1};
test('shared funding requires a global limit independently of the per-customer allowance',()=>{assert.equal(validate(row,'MERCHANT').totalUseLimit,100);for(const total of [null,undefined,0,-1,1.5,'100'])assert.throws(()=>validate({...row,usage_limit:total},'MERCHANT'),/FUNDING_TOTAL_USAGE_LIMIT_REQUIRED/);assert.throws(()=>validate({...row,usage_limit:null,perCustomerLimit:1},'MERCHANT'),/TOTAL_USAGE/);});
test('percentage shared campaigns require a positive whole-IQD cap; customer limits remain optional',()=>{assert.equal(validate({...row,perCustomerLimit:null},'MERCHANT').perCustomerLimit,null);assert.throws(()=>validate({...row,perCustomerLimit:0},'MERCHANT'),/CUSTOMER_USAGE/);assert.throws(()=>validate({...row,type:'percentage',value:10},'MERCHANT'),/DISCOUNT_CAP/);assert.equal(validate({...row,type:'percentage',value:10,maxDiscountAmount:1000},'MERCHANT').maximumDiscountIqd,1000);});

test('independent review displays bounded shares and rejects a cap that only limits each item', () => {
    const terms = {source:'MERCHANT', merchantNumerator:3333, denominator:10000,
        merchantShareFinalRounding:{incrementIqd:1,mode:'TOWARD_ZERO'}};
    assert.deepEqual(reviewBounds({...row,value:1000,maxDiscountAmount:750},terms), {
        totalUseLimit:100,orderDiscountIqd:750,merchantPerOrderIqd:249,platformPerOrderIqd:501,
        merchantMaximumIqd:24900,platformMaximumIqd:50100,
    });
    assert.throws(() => reviewBounds({...row,calculationMode:'perItem'},terms), /FUNDING_ORDER_CAP_REQUIRED/);
    assert.throws(() => reviewBounds({...row,value:Number.MAX_SAFE_INTEGER},terms), /FUNDING_EXPOSURE_OUT_OF_RANGE/);
});

test('capped per-unit campaigns use the whole order cap when accepting shared funding',()=>{
 const campaign={...row,value:1000,calculationMode:'perItem',unitDiscount:{version:1,maxUnits:2},maxDiscountAmount:1500};
 const terms={source:'MERCHANT',merchantNumerator:3,denominator:5,
  merchantShareFinalRounding:{incrementIqd:1,mode:'TOWARD_ZERO'}};
 assert.deepEqual(reviewBounds(campaign,terms),{totalUseLimit:100,orderDiscountIqd:1500,
  merchantPerOrderIqd:900,platformPerOrderIqd:600,merchantMaximumIqd:90000,platformMaximumIqd:60000});
 assert.throws(()=>reviewBounds({...campaign,maxDiscountAmount:undefined},terms),/FUNDING_ORDER_CAP_REQUIRED/);
 assert.throws(()=>reviewBounds({...campaign,usage_limit:null},terms),/FUNDING_TOTAL_USAGE_LIMIT_REQUIRED/);
});

test('self-funded gift cannot be funded using its compatibility discount amount', () => {
    const gift = {...row, value: 1, gift: {version: 1, productId: 'meal', minimumPaidIqd: 15000}};
    assert.throws(() => validate(gift, 'MERCHANT'), /FUNDING_GOODS_CAMPAIGN_REQUIRED/);
    assert.throws(() => reviewBounds(gift, {}), /FUNDING_GOODS_CAMPAIGN_REQUIRED/);
});
