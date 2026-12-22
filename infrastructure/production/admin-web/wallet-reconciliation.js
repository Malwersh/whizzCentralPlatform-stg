'use strict';
(() => {
  const button = document.getElementById('wallet-reconciliation-run');
  const status = document.getElementById('wallet-reconciliation-status');
  const balances = document.getElementById('wallet-reconciliation-balances');
  const issues = document.getElementById('wallet-reconciliation-issues');
  const result = document.getElementById('wallet-reconciliation-result');
  const money = new Intl.NumberFormat('ar-IQ');
  const amount = value => Number.isSafeInteger(value) ? money.format(value) + ' د.ع' : '—';
  const sourceNames = {wallets:'المحافظ',holds:'الحجوزات',ledger:'القيود',payouts:'حجوزات صرف السائقين'};
  const sourceStates = {COMPLETE:'اكتملت القراءة',SOURCE_UNAVAILABLE:'تعذر الوصول',TIME_LIMIT:'انتهت المهلة',SIZE_LIMIT:'تجاوز حجم الفحص',NOT_CHECKED:'لم يُفحص'};
  const balanceStates = {MATCHED:'متطابق',UNVERIFIED:'تعذر التحقق',REVIEW_REQUIRED:'يحتاج مراجعة'};

  function append(table, values) {
    const row = table.insertRow();
    for (const value of values) row.insertCell().textContent = value ?? '—';
  }

  button.addEventListener('click', async () => {
    button.disabled = true;
    result.hidden = true;
    status.textContent = 'جارٍ فحص المحافظ والحجوزات والقيود…';
    try {
      await window.Auth.ensureSession();
      const response = await fetch('/staff/wallet-reconciliation', {
        cache:'no-store', signal:AbortSignal.timeout(29000),
        headers:{Authorization:'Bearer '+window.Auth.getToken('accessToken')},
      });
      if (response.status === 401 || response.status === 403) {
        status.textContent = response.status === 401 ? 'سجّل الدخول لإجراء المطابقة.' : 'المطابقة تتطلب صلاحية القراءة المالية لجميع المناطق.';
        return;
      }
      if (!response.ok) throw Error();
      const report = await response.json();
      if (!report.complete) {
        const coverage = Object.entries(report.coverage).map(([key, value]) =>
          (sourceNames[key] || key) + ' · ' + (sourceStates[value.status] || value.status));
        status.textContent = 'لم تكتمل المطابقة. ' + coverage.join('، ');
        return;
      }
      balances.replaceChildren();
      issues.replaceChildren();
      for (const wallet of report.wallets) {
        append(balances,[wallet.walletId,amount(wallet.available),amount(wallet.locked),
          amount(wallet.ledgerNet),amount(wallet.difference),balanceStates[wallet.balanceStatus]]);
      }
      for (const issue of report.issues) {
        append(issues,[issue.walletId,issue.orderId || issue.holdId,amount(issue.amount),issue.message]);
      }
      const date = new Date(report.completedAt).toLocaleString('ar-IQ',{timeZone:'Asia/Baghdad'});
      status.textContent = date + ' · ' + money.format(report.wallets.length) + ' محافظ · ' +
        money.format(report.issues.length) + ' ملاحظات للمراجعة';
      document.getElementById('wallet-reconciliation-issues-table').hidden = !report.issues.length;
      result.hidden = false;
    } catch {
      status.textContent = 'تعذر تحميل تقرير المطابقة. أعد المحاولة.';
    } finally {
      button.disabled = false;
    }
  });
})();
