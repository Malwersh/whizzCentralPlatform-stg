'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const state = {
    rows: [],
    cursor: null,
    selection: 0,
    customer: null,
    view: 'profile',
    filter: 'ALL',
    canManageStatus: false,
  };
  const statuses = {
    ACTIVE: 'فعّال',
    SUSPENDED: 'معلّق',
    CLOSING: 'قيد الحذف',
    DELETED: 'محذوف',
  };
  const orderStatuses = {
    pending: 'بانتظار المطعم',
    confirmed: 'مؤكّد',
    preparing: 'قيد التحضير',
    ready: 'جاهز للاستلام',
    ready_for_pickup: 'جاهز للاستلام',
    assigned: 'تم تعيين سائق',
    picked_up: 'بيد السائق',
    on_the_way: 'في الطريق',
    delivered: 'تم التسليم',
    cancelled: 'ملغي',
    rejected: 'مرفوض',
    expired: 'منتهي المهلة',
    returned: 'مرتجع',
  };
  const sessionStatuses = {
    waiting_for_agent: 'بانتظار الدعم',
    active: 'نشطة',
    open: 'مفتوحة',
    closed: 'مغلقة',
  };
  const label = (value) => statuses[value] || 'فعّال';
  const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  const money = (amount, currency = 'IQD') => {
    const n = Number(amount || 0);
    const fmt = new Intl.NumberFormat('ar-IQ').format(Number.isFinite(n) ? n : 0);
    return `${fmt} ${currency === 'IQD' ? 'د.ع.' : currency}`;
  };
  const formatDate = (value) => {
    if (!value) return '—';
    const ms = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);
    if (!Number.isFinite(ms)) return '—';
    return new Intl.DateTimeFormat('ar-IQ', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'Asia/Baghdad',
    }).format(ms);
  };

  async function api(path, body) {
    await window.Auth.ensureSession();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const r = await fetch(path, {
        method: body ? 'POST' : 'GET',
        ...(body ? { body: JSON.stringify(body) } : {}),
        headers: {
          Authorization: 'Bearer ' + window.Auth.getToken('accessToken'),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        cache: 'no-store',
        signal: controller.signal,
      });
      if (r.status === 401) {
        window.Auth.clearTokens();
        location.replace('/index.html');
        throw Error('انتهت الجلسة.');
      }
      if (r.status === 403) throw Error('لا تتوفر صلاحية عرض هذه البيانات لحسابك.');
      if (r.status === 404) {
        const payload = await r.json().catch(() => ({}));
        throw Object.assign(Error('تعذّر العثور على حساب الزبون ضمن صلاحياتك.'), { code: payload.code || payload.error });
      }
      if (!r.ok) {
        const payload = await r.json().catch(() => ({}));
        throw Object.assign(
          Error(body ? 'تعذر تنفيذ الإجراء. حدّث الملف للتحقق من النتيجة.' : 'تعذر تحميل البيانات. أعد المحاولة.'),
          { code: payload.code || payload.error }
        );
      }
      return await r.json();
    } catch (e) {
      if (e.name === 'AbortError') throw Error('تأخر الاتصال. أعد المحاولة.');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  function render() {
    const query = $('search').value.trim().toLocaleLowerCase();
    const rows = state.rows.filter((r) => {
      if (state.filter !== 'ALL' && r.status !== state.filter) return false;
      return `${r.name} ${r.phone} ${r.email} ${r.customerId}`.toLocaleLowerCase().includes(query);
    });
    if ($('summary')) {
      $('summary').textContent = `المعروض: ${rows.length} من أصل ${state.rows.length} حساب`;
    }
    $('customers').replaceChildren();
    for (const r of rows) {
      const card = el('article', undefined, 'driver-card');
      card.append(
        el('h2', r.name),
        el('p', [r.phone, r.email].filter(Boolean).join(' · ') || '—'),
        el('span', label(r.status), 'status')
      );
      const btn = el('button', 'فتح ملف الزبون');
      btn.type = 'button';
      btn.onclick = () => details(r, r.accountClosing ? 'account' : 'profile');
      card.append(btn);
      $('customers').append(card);
    }
    if (!rows.length) {
      $('customers').append(
        el(
          'p',
          query || state.filter !== 'ALL'
            ? 'لا توجد نتائج مطابقة في البيانات المحمّلة.'
            : state.cursor
              ? 'لا توجد حسابات في هذه الدفعة. يمكنك تحميل المزيد.'
              : 'لا توجد حسابات زبائن حتى الآن.'
        )
      );
    }
    $('more').hidden = !state.cursor;
  }

  async function load(more = false) {
    $('retry').hidden = true;
    $('more').disabled = true;
    $('message').textContent = 'جارٍ تحميل حسابات الزبائن…';
    try {
      if (!more) {
        state.rows = [];
        state.cursor = null;
      }
      const data = await api('/staff/customers' + (state.cursor ? '?cursor=' + encodeURIComponent(state.cursor) : ''));
      state.rows = [
        ...state.rows,
        ...(data.items || []).filter((x) => !state.rows.some((r) => r.customerId === x.customerId)),
      ];
      state.cursor = data.nextCursor || null;
      state.canManageStatus = Boolean(data.canManageStatus);
      $('directory').hidden = false;
      render();
      $('message').textContent = '';
    } catch (e) {
      $('message').textContent = e.message;
      $('retry').hidden = false;
    } finally {
      $('more').disabled = false;
    }
  }

  const deletionStatuses = {
    READY: 'جاهز للتنفيذ',
    PROCESSING: 'جارٍ التنفيذ',
    COMPLETED: 'اكتمل الحذف',
    CANCELLED: 'أُلغي الطلب',
    RETRY_REQUIRED: 'بانتظار إعادة المحاولة',
    PENDING_SETTLEMENT: 'بانتظار التسوية',
    PENDING_EXTERNAL_ASSET: 'بانتظار معالجة الملفات',
    PENDING_POLICY: 'بانتظار مراجعة السياسة',
  };
  const deletionBlockers = {
    ACTIVE_ORDERS: 'طلبات قائمة',
    ACTIVE_HOLDS: 'حجوزات مالية قائمة',
    LOCKED_BALANCE: 'رصيد محجوز',
    REFUND_REQUIRED: 'رصيد يحتاج إلى صرف',
    PENDING_PAYMENTS: 'دفعات معلّقة',
    PENDING_TRANSFERS: 'تحويلات معلّقة',
  };

  const VIEW_IDS = {
    profile: 'profile-view',
    orders: 'orders-view',
    wallet: 'wallet-view',
    support: 'support-view',
    account: 'account-view',
  };

  function setActiveView(view) {
    state.view = view;
    for (const [k, id] of Object.entries(VIEW_IDS)) {
      if ($(id)) $(id).setAttribute('aria-pressed', String(k === view));
    }
  }

  function renderProfile(root, data) {
    const customer = data.customer;
    const card = el('article', undefined, 'driver-card');
    card.append(
      el('h3', 'معلومات الزبون'),
      el('p', 'الاسم: ' + customer.name),
      el('p', 'الهاتف: ' + (customer.phone || 'غير متاح') + (customer.phoneVerified ? ' (موثّق)' : '')),
      el('p', 'البريد الإلكتروني: ' + (customer.email || 'غير متاح')),
      el('p', 'اللغة المفضلة: ' + (customer.preferredLanguage === 'en' ? 'الإنجليزية' : 'العربية')),
      el('p', 'المعرّف: ' + customer.customerId),
      el('p', 'حالة الحساب: ' + label(customer.status)),
      el('p', 'تاريخ التسجيل: ' + formatDate(customer.createdAt)),
      el('p', 'آخر تحديث: ' + formatDate(customer.updatedAt))
    );
    if (customer.adminNotes) card.append(el('p', 'ملاحظات إدارية: ' + customer.adminNotes));
    if (customer.suspensionReason) card.append(el('p', 'سبب التعليق: ' + customer.suspensionReason));
    root.append(card);

    const addrCard = el('article', undefined, 'driver-card');
    addrCard.append(el('h3', `العناوين المحفوظة (${(data.addresses || []).length})`));
    if (data.addresses?.length) {
      for (const a of data.addresses) {
        addrCard.append(
          el('p', `${a.name}${a.isDefault ? ' (الافتراضي)' : ''}: ${a.fullAddress}`)
        );
      }
    } else {
      addrCard.append(el('p', 'لا توجد عناوين محفوظة لهذا الزبون.'));
    }
    root.append(addrCard);
  }

  function renderOrders(root, data) {
    const s = data.summary || { totalOrders: 0, deliveredOrders: 0, cancelledOrders: 0, totalSpent: 0, currency: 'IQD' };
    const sumCard = el('article', undefined, 'driver-card');
    sumCard.append(
      el('h3', 'ملخص الطلبات'),
      el('p', `إجمالي الطلبات: ${s.totalOrders} · المسلّمة: ${s.deliveredOrders} · الملغاة: ${s.cancelledOrders}`),
      el('p', `إجمالي الإنفاق (للطلبات المسلّمة): ${money(s.totalSpent, s.currency)}`)
    );
    root.append(sumCard);

    if (!data.orders?.length) {
      root.append(el('p', 'لا توجد طلبات مسجّلة لهذا الزبون حتى الآن.'));
      return;
    }
    for (const o of data.orders) {
      const card = el('article', undefined, 'driver-card');
      card.append(
        el('h3', o.storeName || o.orderNumber || o.orderId),
        el('p', `${o.orderNumber || o.orderId} · ${money(o.totalAmount, o.currency)} · ${formatDate(o.createdAt)}`),
        el('span', orderStatuses[o.status] || o.status, 'status')
      );
      const link = el('a', 'متابعة الطلبات', 'button');
      link.href = '/pages/order-monitoring.html';
      card.append(link);
      root.append(card);
    }
  }

  function renderWallet(root, data) {
    const wCard = el('article', undefined, 'driver-card');
    wCard.append(el('h3', 'المحفظة والنقاط'));
    if (data.wallet) {
      wCard.append(
        el('p', 'الرصيد المتاح: ' + money(data.wallet.availableBalance, data.wallet.currency)),
        el('p', 'الرصيد المحجوز: ' + money(data.wallet.lockedBalance, data.wallet.currency)),
        el('p', 'حالة المحفظة: ' + label(data.wallet.status)),
        el('p', 'آخر تحديث: ' + formatDate(data.wallet.updatedAt))
      );
    } else {
      wCard.append(el('p', 'لا توجد محفظة نشطة مسجّلة لهذا الزبون بعد.'));
    }
    wCard.append(el('p', 'نقاط المزايا: ' + (data.points ?? 0)));
    const wLink = el('a', 'فتح صفحة المحافظ', 'button');
    wLink.href = '/pages/wallets.html';
    wCard.append(wLink);
    root.append(wCard);

    const cashCard = el('article', undefined, 'driver-card');
    cashCard.append(el('h3', `مراجعة النقد ورد المبالغ (${(data.cashCases || []).length})`));
    if (data.cashCases?.length) {
      for (const c of data.cashCases) {
        cashCard.append(el('p', `${c.orderNumber || c.orderId} · الحالة: ${c.state} · المبلغ: ${money(c.amount)}`));
      }
    } else {
      cashCard.append(el('p', 'لا توجد حالات رد نقد لهذا الزبون.'));
    }
    const cLink = el('a', 'فتح مراجعة النقد', 'button');
    cLink.href = '/pages/customer-cash-review.html';
    cashCard.append(cLink);
    root.append(cashCard);
  }

  function renderSupport(root, data) {
    const sCard = el('article', undefined, 'driver-card');
    sCard.append(el('h3', `محادثات الدعم (${(data.sessions || []).length})`));
    if (data.sessions?.length) {
      for (const s of data.sessions) {
        sCard.append(
          el(
            'p',
            `الحالة: ${sessionStatuses[s.status] || s.status} · آخر رسالة: ${formatDate(s.lastMessageAt)}${s.unreadAgent ? ` · غير مقروء: ${s.unreadAgent}` : ''}`
          )
        );
      }
    } else {
      sCard.append(el('p', 'لا توجد محادثات دعم لهذا الزبون.'));
    }
    const sLink = el('a', 'فتح محادثات الدعم', 'button');
    sLink.href = '/pages/support.html';
    sCard.append(sLink);
    root.append(sCard);

    const compCard = el('article', undefined, 'driver-card');
    compCard.append(el('h3', `شكاوى الطلبات (${(data.complaints || []).length})`));
    if (data.complaints?.length) {
      for (const c of data.complaints) {
        compCard.append(el('p', `الطلب: ${c.orderNumber || c.orderId} · الحالة: ${c.state} · ${formatDate(c.updatedAt || c.createdAt)}`));
      }
    } else {
      compCard.append(el('p', 'لا توجد شكاوى طلبات لهذا الزبون.'));
    }
    const compLink = el('a', 'فتح شكاوى الطلبات', 'button');
    compLink.href = '/pages/order-complaints.html';
    compCard.append(compLink);
    root.append(compCard);
  }

  function renderAccount(root, row, data) {
    const customer = data.customer;
    const request = data.deletionRequest;

    const delCard = el('article', undefined, 'driver-card');
    delCard.append(el('h3', 'طلب حذف الحساب'));
    if (request) {
      delCard.append(el('p', deletionStatuses[request.status] || 'قيد المراجعة'));
      const refLine = el('p', 'مرجع الطلب ');
      refLine.append(el('bdi', request.requestId));
      delCard.append(refLine);
      if (request.updatedAt) delCard.append(el('p', 'آخر تحديث ' + formatDate(request.updatedAt)));
      if (request.blockers?.length) {
        const list = el('ul');
        for (const code of request.blockers) list.append(el('li', deletionBlockers[code] || 'عائق يحتاج مراجعة'));
        delCard.append(list);
      }
    } else {
      delCard.append(el('p', 'لا يوجد طلب حذف لهذا الحساب.'));
    }
    root.append(delCard);

    if (data.canManageStatus && !customer.accountClosing) {
      // Edit name & internal admin notes
      const editCard = el('article', undefined, 'driver-card');
      editCard.append(el('h3', 'تعديل الاسم والملاحظات الإدارية'));
      const nameLabel = el('label', 'اسم الزبون');
      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.id = 'edit-name';
      nameInput.value = customer.name || '';
      nameLabel.htmlFor = 'edit-name';

      const notesLabel = el('label', 'ملاحظات إدارية داخلية');
      const notesInput = document.createElement('input');
      notesInput.type = 'text';
      notesInput.id = 'edit-notes';
      notesInput.value = customer.adminNotes || '';
      notesLabel.htmlFor = 'edit-notes';

      const editReasonLabel = el('label', 'سبب التعديل (إلزامي لسجل التدقيق)');
      const editReasonInput = document.createElement('input');
      editReasonInput.type = 'text';
      editReasonInput.id = 'edit-reason';
      editReasonLabel.htmlFor = 'edit-reason';

      const saveBtn = el('button', 'حفظ التعديلات');
      saveBtn.type = 'button';
      saveBtn.onclick = async () => {
        const name = nameInput.value.trim();
        const adminNotes = notesInput.value.trim();
        const reason = editReasonInput.value.trim();
        if (!name || reason.length < 3) {
          $('detail-message').textContent = 'يرجى إدخال اسم صحيح وسبب تعديل لا يقل عن 3 أحرف.';
          return;
        }
        saveBtn.disabled = true;
        $('detail-message').textContent = 'جارٍ حفظ التعديلات…';
        try {
          const updated = await api('/staff/customers/' + encodeURIComponent(customer.customerId) + '/profile', {
            name,
            adminNotes,
            reason,
          });
          const idx = state.rows.findIndex((r) => r.customerId === customer.customerId);
          if (idx >= 0) state.rows[idx] = { ...state.rows[idx], ...updated.customer };
          $('customer-name').textContent = updated.customer.name;
          render();
          $('detail-message').textContent = 'تم حفظ التعديلات وتوثيقها في سجل التدقيق.';
          await details(state.rows[idx] || row, 'account');
        } catch (e) {
          $('detail-message').textContent = e.message;
          saveBtn.disabled = false;
        }
      };
      editCard.append(nameLabel, nameInput, notesLabel, notesInput, editReasonLabel, editReasonInput, saveBtn);
      root.append(editCard);

      // Suspend / Reactivate
      const isSuspended = customer.status === 'SUSPENDED';
      const actionCard = el('article', undefined, 'driver-card');
      actionCard.append(el('h3', isSuspended ? 'إعادة تفعيل الحساب' : 'تعليق الحساب'));
      const reasonLabel = el('label', 'سبب الإجراء (إلزامي لسجل التدقيق)');
      const reasonInput = document.createElement('input');
      reasonInput.type = 'text';
      reasonInput.id = 'status-reason';
      reasonInput.autocomplete = 'off';
      reasonLabel.htmlFor = 'status-reason';
      const actionBtn = el('button', isSuspended ? 'إعادة تفعيل الحساب' : 'تعليق الحساب');
      actionBtn.type = 'button';
      actionBtn.onclick = async () => {
        const reason = reasonInput.value.trim();
        if (reason.length < 3) {
          $('detail-message').textContent = 'يرجى كتابة سبب واضح لا يقل عن 3 أحرف.';
          return;
        }
        actionBtn.disabled = true;
        $('detail-message').textContent = 'جارٍ تنفيذ الإجراء…';
        try {
          const updated = await api('/staff/customers/' + encodeURIComponent(customer.customerId) + '/status', {
            decision: isSuspended ? 'ACTIVE' : 'SUSPENDED',
            reason,
          });
          const idx = state.rows.findIndex((r) => r.customerId === customer.customerId);
          if (idx >= 0) state.rows[idx] = { ...state.rows[idx], ...updated.customer };
          render();
          $('detail-message').textContent = isSuspended
            ? 'تمت إعادة تفعيل الحساب.'
            : 'تم تعليق الحساب وتوثيقه في سجل التدقيق.';
          await details(state.rows[idx] || row, 'account');
        } catch (e) {
          $('detail-message').textContent = e.message;
          actionBtn.disabled = false;
        }
      };
      actionCard.append(reasonLabel, reasonInput, actionBtn);
      root.append(actionCard);
    }
  }

  async function details(row, view = 'profile') {
    const token = ++state.selection;
    state.customer = row;
    setActiveView(view);
    $('detail').hidden = false;
    $('customer-name').textContent = row.name;
    $('detail-message').textContent = 'جارٍ تحميل البيانات…';
    $('customer-details').replaceChildren();
    try {
      const base = '/staff/customers/' + encodeURIComponent(row.customerId);
      const url =
        view === 'orders'
          ? base + '/orders'
          : view === 'wallet'
            ? base + '/wallet'
            : view === 'support'
              ? base + '/support'
              : base;
      const data = await api(url);
      if (token !== state.selection) return;
      $('detail-message').textContent = '';
      if (view === 'orders') renderOrders($('customer-details'), data);
      else if (view === 'wallet') renderWallet($('customer-details'), data);
      else if (view === 'support') renderSupport($('customer-details'), data);
      else if (view === 'account') renderAccount($('customer-details'), row, data);
      else renderProfile($('customer-details'), data);
    } catch (e) {
      if (token !== state.selection) return;
      $('detail-message').textContent = e.message;
    }
  }

  $('search').addEventListener('input', render);
  $('retry').addEventListener('click', () => load(false));
  $('more').addEventListener('click', () => load(true));
  $('close').addEventListener('click', () => {
    $('detail').hidden = true;
    state.customer = null;
  });

  if (typeof document.querySelectorAll === 'function') {
    for (const btn of document.querySelectorAll('[data-status-filter]')) {
      btn.addEventListener('click', () => {
        state.filter = btn.getAttribute('data-status-filter') || 'ALL';
        for (const other of document.querySelectorAll('[data-status-filter]')) {
          other.setAttribute('aria-pressed', String(other === btn));
        }
        render();
      });
    }
  }

  for (const [view, id] of Object.entries(VIEW_IDS)) {
    if ($(id)) {
      $(id).addEventListener('click', () => {
        if (state.customer) details(state.customer, view);
      });
    }
  }

  load(false);
})();
