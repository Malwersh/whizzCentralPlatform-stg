'use strict';
(() => {
  const element = id => document.getElementById(id);
  const load = element('admin-transfers-load');
  const more = element('admin-transfers-more');
  const status = element('admin-transfers-status');
  const rows = element('admin-transfers-rows');
  const table = element('admin-transfers-table');
  const form = element('admin-transfer-form');
  const availability = element('admin-transfer-availability');
  const actionStatus = element('admin-transfer-action-status');
  const money = new Intl.NumberFormat('ar-IQ');
  const path = '/staff/wallet-transfers';
  const states = {PENDING_APPROVAL:'بانتظار الاعتماد',COMPLETED:'مكتمل',CANCELLED:'ملغى'};
  const errors = {
    REAUTH_REQUIRED:'سجّل الدخول مجددًا لتأكيد الإجراء المالي.',
    TRANSFERS_DISABLED:'تنفيذ التحويلات الإدارية متوقف حاليًا.',
    STAFF_APPROVAL_LIMIT:'المبلغ يتجاوز سقف الاعتماد.',
    STAFF_PERMISSION_REQUIRED:'الصلاحية المطلوبة غير متاحة لحسابك.',
    SECOND_APPROVER_REQUIRED:'يلزم حساب مالي آخر لاعتماد الطلب.',
    TRANSFER_STATE:'الطلب منتهي أو تغيّرت حالته. حدّث السجل.',
    INSUFFICIENT_AVAILABLE_BALANCE:'رصيد المنصة المتاح لا يكفي.',
    WALLET_UNAVAILABLE:'محفظة المستلم أو المنصة غير متاحة.',
    TRANSFER_CONCURRENT_OR_LIMIT:'تغيّر الرصيد أو بلغ التحويل الحد اليومي. راجع السجل.',
    INVALID_TRANSFER:'راجع مرجع المحفظة والمبلغ وسبب التحويل.',
  };
  let cursor, subjectId, busy = false;

  async function api(route, body) {
    await window.Auth.ensureSession();
    const response = await fetch(route,{
      method:body ? 'POST' : 'GET',signal:AbortSignal.timeout(28000),cache:'no-store',
      headers:{Authorization:'Bearer '+window.Auth.getToken('accessToken'),'Content-Type':'application/json'},
      ...(body ? {body:JSON.stringify(body)} : {}),
    });
    const data = await response.json();
    if (!response.ok) {
      throw Object.assign(Error(errors[data.error] || (response.status===401 ? 'سجّل الدخول أولًا.' :
        response.status===403 ? 'يلزم تفويض مالي لهذا الإجراء.' : 'تعذر تأكيد النتيجة. راجع سجل التحويلات قبل إعادة المحاولة.')),
        {status:response.status});
    }
    return data;
  }

  async function mutate(route, body) {
    if (busy) return false;
    busy = true;
    form.querySelector('button').disabled = true;
    actionStatus.textContent = 'جارٍ تسجيل الإجراء…';
    try {
      const result = await api(route,body);
      actionStatus.textContent = result.status==='PENDING_APPROVAL' ? 'حُفظ الطلب بانتظار الاعتماد.' :
        'تم التحويل. راجع حالة الطلب في السجل.';
      if (body.recipientWalletId) sessionStorage.removeItem('admin-transfer-pending:'+subjectId);
      return true;
    } catch(error) {
      actionStatus.textContent = error.message;
      if (body.recipientWalletId && [400,401,403,404,409].includes(error.status)) {
        sessionStorage.removeItem('admin-transfer-pending:'+subjectId);
      }
      return false;
    } finally {
      busy = false;
      form.querySelector('button').disabled = false;
      await show(false);
    }
  }

  async function show(append) {
    load.disabled = more.disabled = true;
    status.textContent = 'جارٍ تحميل سجل التحويلات…';
    try {
      const data = await api(path+(append ? '?' + new URLSearchParams({cursor}) : ''));
      subjectId = data.subjectId;
      availability.textContent = data.executionEnabled ? '' : 'تنفيذ التحويلات الإدارية متوقف حاليًا.';
      form.hidden = !data.executionEnabled || !data.canRequest;
      if (!append) rows.replaceChildren();
      for (const transfer of data.requests) {
        const row = rows.insertRow();
        const expired = transfer.status==='PENDING_APPROVAL' && transfer.expiresAt<=Date.now()/1000;
        const values = [transfer.recipientWalletId,money.format(transfer.amount)+' د.ع',
          expired ? 'منتهي المهلة' : (states[transfer.status] || 'غير معروف'),transfer.transferId];
        for (const value of values) row.insertCell().textContent = value;
        const action = row.insertCell();
        if (data.executionEnabled && data.canApprove && !expired &&
            transfer.status==='PENDING_APPROVAL' && (transfer.requestedBy!==data.subjectId || data.canApproveOwn) &&
            transfer.amount<=data.approvalLimit) {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = 'اعتماد التحويل';
          button.onclick = async () => {
            if (confirm('اعتماد تحويل '+money.format(transfer.amount)+' د.ع إلى '+transfer.recipientWalletId+'؟')) {
              button.disabled = true;
              await mutate(path+'/approve',{requestId:transfer.transferId});
            }
          };
          action.append(button);
        }
      }
      cursor = data.nextCursor;
      more.hidden = !cursor;
      table.hidden = !rows.childElementCount;
      status.textContent = table.hidden ? (cursor ? 'تابع التحميل لعرض نتائج الصفحات التالية.' : 'لا توجد تحويلات مسجّلة.') : '';
    } catch (error) {
      if (error.status===401 || error.status===403) {
        rows.replaceChildren();
        table.hidden = more.hidden = form.hidden = true;
      }
      status.textContent = error.message;
    } finally {
      load.disabled = more.disabled = false;
    }
  }

  form.addEventListener('submit',async event => {
    event.preventDefault();
    if (busy) return;
    const body = {recipientWalletId:element('admin-transfer-recipient').value.trim(),
      amount:Number(element('admin-transfer-amount').value),reason:element('admin-transfer-reason').value.trim()};
    if (!/^WALLET#(?:DRIVER|CUSTOMER|MERCHANT)#[A-Za-z0-9_-]{1,100}$/.test(body.recipientWalletId) ||
        !Number.isSafeInteger(body.amount) || body.amount<1 || !body.reason) {
      actionStatus.textContent = errors.INVALID_TRANSFER;
      return;
    }
    if (!subjectId || form.hidden) return;
    const signature = JSON.stringify(body);
    const storageKey = 'admin-transfer-pending:'+subjectId;
    let pending = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
    if (pending && pending.signature!==signature) {
      actionStatus.textContent = 'راجع نتيجة الطلب السابق وأعد المحاولة بالبيانات نفسها.';
      return;
    }
    if (!confirm('إرسال طلب تحويل '+money.format(body.amount)+' د.ع إلى '+body.recipientWalletId+'؟')) return;
    pending ??= {signature,requestId:crypto.randomUUID()};
    sessionStorage.setItem(storageKey,JSON.stringify(pending));
    if (await mutate(path,{...body,requestId:pending.requestId})) {
      sessionStorage.removeItem(storageKey);
      form.reset();
    }
  });
  load.addEventListener('click',()=>show(false));
  more.addEventListener('click',()=>show(true));
})();
