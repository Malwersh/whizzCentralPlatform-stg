'use strict';

const get = id => document.getElementById(id);
const path = '/staff/home-layout/recommendations';
const labels = {
  again: 'اطلبها مجددًا', picked: 'مختارات لك', popular: 'الأكثر طلبًا',
  liked: 'الأعلى تقييمًا', deals: 'عروض على الأصناف', value: 'خيارات بسعر مناسب',
  new: 'أضيف حديثًا', trending: 'رائج هذا الأسبوع', merchant: 'من مختارات المطعم',
  time: 'يناسب وقتك', favorite: 'أصنافك المفضلة', viewed: 'شاهدتها مؤخرًا', pair: 'أكمل وجبتك',
};
const signals = ['التفضيلات والتكرار', 'الشعبية', 'التقييم', 'العرض المؤكد', 'الوقت', 'حداثة الصنف'];
let state;
let busy = false;
let dirty = false;

async function api(operation, payload) {
  await window.Auth.ensureSession();
  const response = await fetch(window.WIZZCENTRAL_CONFIG.STAFF_API_BASE_URL + path + operation, {
    method: payload ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + window.Auth.getToken('accessToken'), 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined,
    cache: 'no-store',
    signal: AbortSignal.timeout(10000),
  });
  if (response.status === 403) throw Error('صلاحية الإجراء غير متاحة.');
  if (response.status === 409) throw Error('تغيّرت السياسة. حدّث الصفحة قبل الحفظ.');
  if (response.status === 400) throw Error(operation.startsWith('/analytics') ?
    'تحقق من معرّف الفرع والفترة.' : 'تحقق من الفروع والأقسام ومجموع الأوزان (١٠٠).');
  if (!response.ok) throw Error('تعذّر الاتصال بخدمة التوصيات.');
  return response.json();
}

function controls() {
  get('save').disabled = busy || !state?.permissions.edit || !dirty;
  get('publish').disabled = busy || !state?.permissions.publish || dirty;
  get('stop').disabled = busy || !state?.permissions.publish || !state?.published?.policy.enabled;
  get('refresh').disabled = busy;
}

function render() {
  const { draft, published, history, permissions, supported } = state;
  get('enabled').checked = draft.enabled;
  get('enabled').disabled = !permissions.edit;
  get('branches').value = draft.branches.join('\n');
  get('branches').disabled = !permissions.edit;
  get('max-value').value = draft.maxValueIqd;
  get('max-value').disabled = !permissions.edit;
  get('live').textContent = published
    ? 'الإصدار المنشور ' + published.revision.toLocaleString('ar') + ' · ' +
      (published.policy.enabled ? 'مفعّل في السياسة' : 'متوقف')
    : 'لا يوجد إصدار منشور.';
  get('choices').replaceChildren(...Object.entries(labels).map(([id, title]) => {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = id;
    box.checked = draft.sections.includes(id);
    box.disabled = !permissions.edit || !supported.includes(id);
    label.append(box, title + (supported.includes(id) ? '' : ' · مصدر البيانات غير موصول'));
    return label;
  }));
  get('weights').replaceChildren(...signals.map((title, index) => {
    const label = document.createElement('label');
    label.className = 'field';
    const input = document.createElement('input');
    input.type = 'number';
    input.min = 0;
    input.max = 100;
    input.required = true;
    input.value = draft.weights[index];
    input.disabled = !permissions.edit;
    label.append(title, input);
    return label;
  }));
  get('history').replaceChildren(...[...history].reverse().map(entry => {
    const row = document.createElement('div');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'استعادة كإصدار جديد';
    button.disabled = !permissions.publish;
    button.onclick = () => {
      if (window.confirm('استعادة هذا الإصدار ونشره كإصدار جديد؟')) run('/restore', { revision: entry.revision });
    };
    row.append('الإصدار ' + entry.revision.toLocaleString('ar'), button);
    return row;
  }));
  get('coverage').textContent = 'المصادر المتصلة: ' + supported.map(id => labels[id]).join('، ') +
    '.';
  dirty = false;
  controls();
}

async function run(operation = '', data) {
  if (busy) return;
  busy = true;
  controls();
  get('message').textContent = '';
  try {
    if (operation) await api(operation, { baseVersion: state.version, ...data });
    state = await api('');
    render();
    if (operation) get('message').textContent = 'تم تحديث السياسة.';
  } catch (error) {
    get('message').textContent = error.message;
  } finally {
    busy = false;
    controls();
  }
}

document.querySelectorAll('[data-panel]').forEach(button => {
  button.onclick = () => {
    document.querySelectorAll('[data-panel]').forEach(tab => {
      const active = tab === button;
      tab.setAttribute('aria-pressed', String(active));
      get(tab.dataset.panel).hidden = !active;
    });
  };
});
get('policy').oninput = event => {
  if (event.target.closest('[data-metrics]')) return;
  dirty = true;
  controls();
};
get('policy').onsubmit = event => {
  event.preventDefault();
  run('/draft', { draft: {
    enabled: get('enabled').checked,
    branches: get('branches').value.trim().split(/\s+/).filter(Boolean),
    sections: Array.from(get('choices').querySelectorAll('input:checked'), item => item.value),
    maxValueIqd: get('max-value').valueAsNumber,
    weights: Array.from(get('weights').querySelectorAll('input'), item => item.valueAsNumber),
  } });
};
get('refresh').onclick = () => { if (!dirty || window.confirm('تجاهل التعديلات غير المحفوظة؟')) run(); };
get('publish').onclick = () => { if (window.confirm('نشر المسودة المحفوظة؟')) run('/publish'); };
get('stop').onclick = () => { if (window.confirm('إيقاف التوصيات الآن؟')) run('/stop'); };
const numberFormat = new Intl.NumberFormat('ar-IQ');
const percentFormat = new Intl.NumberFormat('ar-IQ',{style:'percent',maximumFractionDigits:1});
const dateFormat = new Intl.DateTimeFormat('ar-IQ',{dateStyle:'short',timeZone:'UTC'});
const rate = value => value === null ? '—' : percentFormat.format(value);
let analyticsRequest = 0;

async function loadMetrics() {
  const request = ++analyticsRequest;
  const status = get('metrics-status');
  get('metrics-cards').hidden = true;
  get('metrics-outcomes').hidden = true;
  get('metrics-breakdown').hidden = true;
  status.textContent = 'جارٍ تحميل نتائج التوصيات…';
  const query = new URLSearchParams({days:get('metrics-days').value});
  const branch = get('metrics-branch').value.trim();
  if (branch) query.set('branchId',branch);
  try {
    const result = await api('/analytics?' + query.toString());
    if (request !== analyticsRequest) return;
    if (result.lastReceivedAt === null) {
      status.textContent = 'لا توجد أحداث توصيات لهذه الفترة.';
      return;
    }
    const date = value => dateFormat.format(new Date(value+'T00:00:00Z'));
    status.textContent = date(result.from) + ' – ' + date(result.to) + ' · توقيت بغداد';
    get('metric-impressions').textContent = numberFormat.format(result.totals.impressions);
    get('metric-clicks').textContent = numberFormat.format(result.totals.clicks);
    get('metric-cart-adds').textContent = numberFormat.format(result.totals.cartAdds);
    get('metric-cart-removals').textContent = numberFormat.format(result.totals.cartRemovals ?? 0);
    get('metric-purchases').textContent = numberFormat.format(result.totals.purchases ?? 0);
    get('metric-ctr').textContent = rate(result.totals.clickThroughRate);
    get('metrics-sections').replaceChildren(...result.sections.map(section=>{
      const row = document.createElement('tr');
      for (const value of [
        section.sectionId==='picked'?'نقترح عليك':labels[section.sectionId]||section.sectionId,
        numberFormat.format(section.impressions), numberFormat.format(section.clicks), numberFormat.format(section.cartAdds), numberFormat.format(section.cartRemovals ?? 0), numberFormat.format(section.purchases ?? 0), rate(section.clickThroughRate),
      ]) {
        const cell = document.createElement('td');
        cell.textContent = value;
        row.append(cell);
      }
      return row;
    }));
    for (const [id,value] of [
      ['completed',result.totals.completed], ['cancelled',result.totals.cancelled],
      ['partially-refunded',result.totals.partiallyRefunded],
      ['fully-refunded',result.totals.fullyRefunded],
      ['net-completed',result.totals.netCompleted],
      ['unknown-outcomes',result.totals.outcomeUnknown],
    ]) {
      get('metric-'+id).textContent = value == null ? '—' : numberFormat.format(value);
    }
    get('metrics-cards').hidden = false;
    get('metrics-outcomes').hidden = !result.outcomesEnabled;
    get('metrics-breakdown').hidden = false;
  } catch (error) {
    if (request === analyticsRequest) status.textContent = error.message;
  }
}
get('refresh-metrics').onclick = loadMetrics;
get('metrics-branch').onkeydown = event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  loadMetrics();
};
run();
loadMetrics();
