'use strict';
// UI adapter only. Existing campaign writers, versions and financial validation remain authoritative.
window.CommercialFundingPicker=(()=>{
 const baghdad=new Intl.DateTimeFormat('ar-IQ',{timeZone:'Asia/Baghdad',dateStyle:'medium',timeStyle:'short'});
 const date=value=>Number.isFinite(Date.parse(value))?baghdad.format(new Date(value)):'غير محدد';
 const money=amount=>new Intl.NumberFormat('ar-IQ').format(amount)+' د.ع';
 function invalidRatio(merchant,denominator) {
  return !Number.isSafeInteger(merchant)||!Number.isSafeInteger(denominator)||
    merchant<=0||merchant>=denominator;
 }
 function eligibility(campaign,now=Date.now()) {
  if (!campaign) return 'CAMPAIGN_VERSION_REQUIRED';
  if (campaign.isGoods===false) return 'FUNDING_GOODS_CAMPAIGN_REQUIRED';
  if (Date.parse(campaign.to)<=now) return 'COMMERCIAL_PERIOD_EXPIRED';
  if (campaign.fundingError) return campaign.fundingError;
  if (!Number.isSafeInteger(campaign.version)||campaign.version<1) return 'CAMPAIGN_VERSION_REQUIRED';
  if (!Number.isFinite(Date.parse(campaign.from))||!Number.isFinite(Date.parse(campaign.to))||
      Date.parse(campaign.from)>=Date.parse(campaign.to)) return 'INVALID_COMMERCIAL_PERIOD';
  return null;
 }
 function label(campaign) {
  const amount=campaign.exampleBasisIqd;
  return [campaign.label,'مرجع '+campaign.id,'إصدار '+(campaign.version??'غير مهيأ'),
    Number.isSafeInteger(amount)?money(amount):null,
    campaign.to?'إلى '+date(campaign.to):null].filter(Boolean).join(' · ');
 }
 function example(campaign,merchant,denominator) {
  if (invalidRatio(merchant,denominator)) return 'حصة التمويل المحفوظة غير صالحة. راجع شروط المشاركة.';
  if (!Number.isSafeInteger(campaign?.exampleBasisIqd)||campaign.exampleBasisIqd<250) {
   return 'يظهر مثال الحصص عند توفر قيمة خصم بضائع قابلة للتطبيق.';
  }
  const total=campaign.exampleBasisIqd-campaign.exampleBasisIqd%250;
  const share=Number(BigInt(total)*BigInt(merchant)/BigInt(denominator));
  return 'مثال لخصم '+money(total)+' بعد التقريب: المطعم '+money(share)+
    '، ووزز '+money(total-share)+'. المبلغ الفعلي يتحدد عند تطبيق العرض.';
 }
 async function load(businessId){
  await window.Auth.ensureSession();
  const response=await fetch(window.WIZZCENTRAL_CONFIG.STAFF_API_BASE_URL+'/staff/commercial?businessId='+encodeURIComponent(businessId)+'&view=funding-options',{method:'GET',headers:{Authorization:'Bearer '+window.Auth.getToken('accessToken')}});
  if(!response.ok)throw Error('COMMERCIAL_OPTIONS_UNAVAILABLE');
  const data=await response.json();if(data.businessId!==businessId||!Array.isArray(data.options))throw Error('COMMERCIAL_OPTIONS_UNAVAILABLE');return data.options;
 }
 const percent=(n,d)=>{if(!Number.isSafeInteger(n)||!Number.isSafeInteger(d)||d<=0||n<0||n>d)return 'غير صالح';const value=n/d*100;return Number.isInteger(value)?String(value):Number(value.toFixed(6)).toString();};
 function share(host,field,values,campaign){
  const configured=!invalidRatio(values.merchantNumerator,values.denominator);
  let touched=false;const original={merchantNumerator:values.merchantNumerator,denominator:values.denominator};
  const input=field('merchantPercent','حصة المتجر من مبلغ الخصم %',configured?percent(values.merchantNumerator,values.denominator):'');input.type='number';input.min='0.01';input.max='99.99';input.step='any';input.required=true;
  const preview=document.createElement('p');preview.setAttribute('role','note');host.append(preview);
  function read(){if(configured&&!touched)return original;const value=input.value.trim();if(!/^\d{1,2}(\.\d{1,2})?$/.test(value)||Number(value)<=0||Number(value)>=100)throw Error('أدخل حصة مشاركة أكبر من صفر وأقل من 100%، حتى منزلتين عشريتين.');return {merchantNumerator:Math.round(Number(value)*100),denominator:10000};}
  function update(){try{const v=read();preview.textContent='حصة وزز '+percent(v.denominator-v.merchantNumerator,v.denominator)+'%. '+example(campaign(),v.merchantNumerator,v.denominator);}catch(e){preview.textContent=e.message;}}
  input.oninput=()=>{touched=true;update();};
  update();
  return {read,update};
 }
 return {load:async businessId=>{try{return await load(businessId);}catch{throw Error('تعذر تحميل العروض كاملة. أعد المحاولة؛ لا توجد قائمة بديلة أو افتراضية.');}},share,percent,eligibility,label,example,date};
})();
