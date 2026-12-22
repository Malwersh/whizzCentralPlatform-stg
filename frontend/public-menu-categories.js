'use strict';

(() => {
  const panel = document.getElementById('public-menu-categories');
  const form = panel.querySelector('form');
  const list = panel.querySelector('ul');
  const status = panel.querySelector('[role="status"]');
  const name = form.elements.namedItem('name');
  const submit = form.querySelector('button');
  let loading = false;
  let loaded = false;

  const messages = {
    CATEGORY_EXISTS: 'يوجد قسم عام بهذا الاسم.',
    INVALID_CATEGORY_NAME: 'أدخل اسم قسم لا يتجاوز ١٠٠ حرف.',
    PERMISSION_REQUIRED: 'إدارة الأقسام العامة تتطلب صلاحية إدارة المنتجات لكل المناطق.',
    VERSION_OR_STATE_CONFLICT: 'تغيّرت البيانات أثناء الحفظ. أعد فتح القائمة وتحقق من القسم.',
  };

  async function request(path = '', body) {
    await window.Auth.ensureSession();
    const token = window.Auth.getToken('accessToken');
    if (!token) throw Error('سجّل الدخول لإدارة الأقسام العامة.');
    const base = panel.dataset.staging === 'true'
      ? window.WIZZCENTRAL_CONFIG.STAFF_API_BASE_URL : '';
    const response = await fetch(base + '/staff/merchants/menu-categories' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, ...(body && { 'Content-Type': 'application/json' }) },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      signal: AbortSignal.timeout(20000),
    });
    const result = await response.json();
    if (!response.ok) throw Error(messages[result.error] || 'تعذّر إكمال العملية. أعد المحاولة.');
    return result;
  }

  async function refresh(message = '') {
    const { categories } = await request();
    list.replaceChildren(...categories.map(category => {
      const item = document.createElement('li');
      item.textContent = category.name + (category.active ? '' : ' (غير مفعّل)');
      return item;
    }));
    status.textContent = message || (categories.length ? '' : 'لا توجد أقسام عامة بعد.');
    form.hidden = false;
    loaded = true;
  }

  panel.addEventListener('toggle', async () => {
    if (!panel.open || loading || loaded) return;
    loading = true;
    status.textContent = 'جارٍ تحميل الأقسام…';
    try {
      await refresh();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      loading = false;
    }
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      await request('/create', { name: name.value });
      form.reset();
      status.textContent = 'أُضيف القسم العام.';
      try {
        await refresh('أُضيف القسم العام.');
      } catch {
        loaded = false;
        status.textContent = 'أُضيف القسم العام. أعد فتح القائمة لتحديثها.';
      }
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
})();
