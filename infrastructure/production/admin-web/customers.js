'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const state = { rows: [], cursor: null, selection: 0, customer: null, view: 'profile', canManageStatus: false };
  const statuses = {
    ACTIVE: 'فعّال',
    SUSPENDED: 'معلّق',
    CLOSING: 'قيد الحذف',
    DELETED: 'محذوف',
  };
  const label = (value) => statuses[value] || 'فعّال';
  const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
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
    const rows = state.rows.filter((r) =>
      `${r.name} ${r.phone} ${r.email} ${r.customerId}`.toLocaleLowerCase().includes(query)
    );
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
          query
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

  function setActiveView(view) {
    state.view = view;
    $('profile-view').setAttribute('aria-pressed', String(view === 'profile'));
    $('account-view').setAttribute('aria-pressed', String(view === 'account'));
  }

  function renderProfile(root, customer) {
    const card = el('article', undefined, 'driver-card');
    card.append(
      el('h3', 'معلومات الزبون'),
      el('p', 'الاسم: ' + customer.name),
      el('p', 'الهاتف: ' + (customer.phone || 'غير متاح')),
      el('p', 'البريد الإلكتروني: ' + (customer.email || 'غير متاح')),
      el('p', 'المعرّف: ' + customer.customerId),
      el('p', 'حالة الحساب: ' + label(customer.status)),
      el('p', 'تاريخ التسجيل: ' + formatDate(customer.createdAt)),
      el('p', 'آخر تحديث: ' + formatDate(customer.updatedAt))
    );
    if (customer.suspensionReason) {
      card.append(el('p', 'سبب التعليق: ' + customer.suspensionReason));
    }
    root.append(card);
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
          $('detail-message').textContent = isSuspended ? 'تمت إعادة تفعيل الحساب.' : 'تم تعليق الحساب وتوثيقه في سجل التدقيق.';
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
    $('detail-message').textContent = 'جارٍ تحميل ملف الزبون…';
    $('customer-details').replaceChildren();
    try {
      const data = await api('/staff/customers/' + encodeURIComponent(row.customerId));
      if (token !== state.selection) return;
      $('detail-message').textContent = '';
      if (view === 'account') {
        renderAccount($('customer-details'), row, data);
      } else {
        renderProfile($('customer-details'), data.customer);
      }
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
  $('profile-view').addEventListener('click', () => {
    if (state.customer) details(state.customer, 'profile');
  });
  $('account-view').addEventListener('click', () => {
    if (state.customer) details(state.customer, 'account');
  });

  load(false);
})();
