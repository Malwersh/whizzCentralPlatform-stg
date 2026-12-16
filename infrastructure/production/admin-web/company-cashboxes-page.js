'use strict';

const settlementsPath = '/staff/settlement-schedules';
async function cashboxRequest(body, query) {
  await window.Auth.ensureSession();
  const url = new URL(settlementsPath, location.origin);
  if (query) url.search = new URLSearchParams(query).toString();
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    cache: 'no-store',
    signal: AbortSignal.timeout(25000),
    headers: {
      Authorization: 'Bearer ' + window.Auth.getToken('accessToken'),
      'Content-Type': 'application/json',
    },
    ...(body ? {body: JSON.stringify(body)} : {}),
  });
  const result = await response.json();
  if (!response.ok) {
    throw Error(window.CashboxErrorMessages?.[result.error] ||
      'تعذر إكمال إجراء الصندوق. راجع الصلاحيات وحالة الحركة.');
  }
  return result;
}
const cashbook = window.MerchantCashboxes({
  host: document.getElementById('company-cashboxes'), branchId: 'COMPANY_CASHBOOK', api: cashboxRequest, standalone: true,
});

let opened = false;
function openCompanyCashboxes() {
  if (opened || location.hash !== '#company-cashboxes') return;
  opened = true;
  cashbook.load();
}
openCompanyCashboxes();
window.addEventListener('hashchange', openCompanyCashboxes);
