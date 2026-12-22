'use strict';
const fail=code=>{throw Object.assign(Error(code),{status:409});};
function assertGoodsCampaign(campaign){
 const type=String(campaign.type??campaign.discountType??'').toLowerCase();
 if(campaign.gift!==undefined||campaign.mealBundle!==undefined||campaign.benefit||!['percentage','fixedamount','fixed_amount','fixed'].includes(type))fail('FUNDING_GOODS_CAMPAIGN_REQUIRED');
}
function validate(campaign,source){
 if(campaign.gift!==undefined||campaign.mealBundle!==undefined)fail('FUNDING_GOODS_CAMPAIGN_REQUIRED');
 if(campaign.benefit)return; // Benefits are bounded by the existing per-recipient entitlement contract.
 const total=source==='MERCHANT'?campaign.usage_limit??campaign.usageLimit:campaign.usageLimit??campaign.limit;
 if(!Number.isSafeInteger(total)||total<1)fail('FUNDING_TOTAL_USAGE_LIMIT_REQUIRED');
 const customer=campaign.singleUse?1:campaign.perCustomerLimit;
 if(customer!=null&&(!Number.isSafeInteger(customer)||customer<1))fail('FUNDING_CUSTOMER_USAGE_LIMIT_INVALID');
 const type=String(campaign.type??campaign.discountType??'').toLowerCase();
 const cappedUnit=campaign.unitDiscount;
 if(cappedUnit!=null && (source!=='MERCHANT'||type!=='fixedamount'||campaign.calculationMode!=='perItem'||
  cappedUnit.version!==1||!Number.isSafeInteger(cappedUnit.maxUnits)||cappedUnit.maxUnits<1||cappedUnit.maxUnits>10000||
  !Number.isSafeInteger(campaign.maxDiscountAmount)||campaign.maxDiscountAmount<250||
  campaign.maxDiscountAmount>1_000_000_000))fail('FUNDING_ORDER_CAP_REQUIRED');
 const cap=cappedUnit!=null?campaign.maxDiscountAmount:
  ['fixedamount','fixed_amount','fixed'].includes(type)?campaign.value??campaign.discountValue:campaign.maxDiscountAmount??campaign.maxDiscount;
 if(!Number.isSafeInteger(cap)||cap<1)fail('FUNDING_DISCOUNT_CAP_REQUIRED');
 return {totalUseLimit:total,perCustomerLimit:customer??null,maximumDiscountIqd:cap};
}
function reviewBounds(campaign, terms) {
 assertGoodsCampaign(campaign);
 // Only the capped unit contract specifies an order-wide limit.
 if(campaign.calculationMode==='perItem'&&campaign.unitDiscount==null)fail('FUNDING_ORDER_CAP_REQUIRED');
 if(terms.merchantShareFinalRounding.incrementIqd!==1)fail('FUNDING_WHOLE_IQD_ROUNDING_REQUIRED');
 const {totalUseLimit,maximumDiscountIqd}=validate(campaign,terms.source);
 const explicitCap=campaign.maxDiscountAmount??campaign.maxDiscount;
 if(explicitCap!=null&&(!Number.isSafeInteger(explicitCap)||explicitCap<1||
  campaign.maxDiscountAmount!=null&&campaign.maxDiscount!=null&&campaign.maxDiscountAmount!==campaign.maxDiscount)){
  fail('FUNDING_DISCOUNT_CAP_REQUIRED');
 }
 const discount=BigInt(Math.min(maximumDiscountIqd,explicitCap??maximumDiscountIqd));
 const merchant=discount*BigInt(terms.merchantNumerator)/BigInt(terms.denominator);
 const platform=discount-merchant;
 const uses=BigInt(totalUseLimit);
 if(discount*uses>BigInt(Number.MAX_SAFE_INTEGER))fail('FUNDING_EXPOSURE_OUT_OF_RANGE');
 return {totalUseLimit,orderDiscountIqd:Number(discount),merchantPerOrderIqd:Number(merchant),
  platformPerOrderIqd:Number(platform),merchantMaximumIqd:Number(merchant*uses),platformMaximumIqd:Number(platform*uses)};
}
module.exports={validate,assertGoodsCampaign,reviewBounds};
