const cancellationRequested = {
  title: 'طلب إلغاء بانتظار المراجعة',
  body: 'راجع الطلب وسجّل حالة الأصناف إذا كانت ما تزال لدى الفرع.',
};
const cancellationConfirmed = {
  title: 'أُلغي الطلب',
  body: 'أوقف تجهيز الطلب أو تسليمه وراجع تفاصيل الإلغاء.',
};

const events = {
  new_order: {
    title: 'طلب جديد للفرع',
    body: 'راجع الطلب من قائمة طلبات الفرع.',
  },
  customer_cancellation_requested: cancellationRequested,
  order_cancellation_confirmed: cancellationConfirmed,
  cancelled_by_customer: cancellationConfirmed,
  canceled_by_user: cancellationConfirmed,
  cancelled_by_store: cancellationConfirmed,
  canceled_by_store: cancellationConfirmed,
  order_cancellation_updated: {
    title: 'تحديث مراجعة الإلغاء',
    body: 'راجع الحالة الجديدة لطلب الإلغاء.',
  },
};

const statuses = {
  confirmed: ['تأكّد الطلب', 'يمكن للفرع البدء بتجهيز الأصناف.'],
  preparing: ['الطلب قيد التحضير', 'تابع تجهيز الأصناف ثم حدّث حالة الطلب عند اكتمالها.'],
  ready: ['الطلب جاهز للاستلام', 'جهّز الطلب لتسليمه إلى السائق المعيّن.'],
  ready_for_pickup: ['الطلب جاهز للاستلام', 'جهّز الطلب لتسليمه إلى السائق المعيّن.'],
  driver_assigned: ['تعيّن سائق للطلب', 'يمكنك مراجعة بيانات السائق من تفاصيل الطلب.'],
  picked_up: ['استلم السائق الطلب', 'يمكنك متابعة مرحلة التوصيل من تفاصيل الطلب.'],
  delivered: ['تم تسليم الطلب', 'يمكنك مراجعة تفاصيل الطلب في سجل الفرع.'],
  cancelled: [cancellationConfirmed.title, cancellationConfirmed.body],
  canceled: [cancellationConfirmed.title, cancellationConfirmed.body],
};

function merchantOrderNotice(action, status, orderNumber, details) {
  const knownStatus = action === 'order_status_update' && Object.hasOwn(statuses, status)
    ? statuses[status]
    : null;
  const copy = knownStatus ? { title: knownStatus[0], body: knownStatus[1] }
    : Object.hasOwn(events, action) ? events[action]
      : { title: 'تحديث على طلب', body: 'راجع حالة الطلب من قائمة طلبات الفرع.' };
  const reference = typeof orderNumber === 'string' && /^ORD[0-9]{6,24}$/.test(orderNumber)
    ? orderNumber : '';
  if (action === 'new_order' && details && typeof details === 'object') {
    const parts = [];
    const itemsCount = Number(details.itemsCount);
    const totalAmount = Number(details.totalAmount);
    if (Number.isInteger(itemsCount) && itemsCount > 0) parts.push(`${itemsCount} أصناف`);
    if (Number.isFinite(totalAmount) && totalAmount > 0) parts.push(`الإجمالي ${totalAmount.toLocaleString('en-US')} د.ع`);
    if (reference) parts.push(`رقم الطلب ${reference}`);
    if (parts.length > 0) return { ...copy, body: parts.join(' · ') };
  }
  return {...copy, body: reference ? copy.body + ' رقم الطلب ' + reference + '.' : copy.body};
}

module.exports = {merchantOrderNotice};
