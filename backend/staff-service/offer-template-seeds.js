'use strict';

const fixed = value => ({ mode: 'fixed', default: value });
const editable = value => ({ mode: 'editable', default: value });
const requiredSelection = { mode: 'requiredSelection' };

module.exports = [
  ['firstOrder', 'ترحيب بأول طلب', 'خصم لأول طلب من النشاط.', 'acquisition', 'percentage',
    { value: editable(20), minimumOrder: editable(15000), discountCap: editable(4000), customerUses: fixed(1), audience: fixed('firstOrder') }],
  ['weekdayLunch', 'غداء أيام العمل', 'خصم خلال فترة الغداء في أيام العمل.', 'sales', 'percentage',
    { value: editable(15), minimumOrder: editable(12000), discountCap: editable(3000), days: editable([7, 1, 2, 3, 4]), startMinute: editable(720), endMinute: editable(960) }],
  ['buyGet', 'اشترِ اثنين والثالث مجانًا', 'قطعة مجانية من الصنف نفسه عند شراء قطعتين.', 'sales', 'buyGet',
    { items: requiredSelection, buyQuantity: fixed(2), freeQuantity: fixed(1), repetitions: editable(1), privateCodeRequired: fixed(true) }],
  ['winBack', 'عودة بطعم أحلى', 'خصم للزبون المنقطع.', 'acquisition', 'fixed',
    { value: editable(3000), minimumOrder: editable(18000), discountCap: editable(3000), customerUses: fixed(1), audience: fixed('lapsed_v1') }],
  ['gift', 'هدية مع الوجبة', 'هدية عند بلوغ حد الشراء.', 'sales', 'gift',
    { giftItem: requiredSelection, minimumOrder: editable(20000), privateCodeRequired: fixed(true) }],
  ['mealBundle', 'وجبة بسعر خاص', 'مجموعة أصناف بسعر موحّد.', 'sales', 'mealBundle',
    { bundleItems: requiredSelection, privateCodeRequired: fixed(true) }],
  ['cappedUnit', 'خصم على كل قطعة', 'خصم على كل قطعة مؤهلة.', 'sales', 'cappedUnit',
    { items: requiredSelection, value: editable(1000), discountCap: editable(4000), repetitions: editable(4) }],
  ['frequentCustomers', 'مكافأة الزبائن المتكررين', 'خصم على أصناف مختارة للزبائن المتكررين.', 'acquisition', 'percentage',
    { items: requiredSelection, value: editable(25), minimumOrder: editable(0), audience: fixed('frequent_v1') }],
  ['delivery', 'توصيل أوفر', 'توفير في أجرة التوصيل.', 'delivery', 'delivery', {}],
  ['thursdayNight', 'ليالي الخميس', 'خصم يبدأ مساء الخميس ويستمر حتى الثانية صباحًا.', 'sales', 'percentage',
    { value: editable(15), minimumOrder: editable(10000), discountCap: editable(3000), days: fixed([4]), startMinute: editable(1320), endMinute: editable(120) }],
].map(([legacyKey, title, description, goalId, benefitKind, fields]) =>
  ({ legacyKey, title, description, goalId, benefitKind, fields }));
