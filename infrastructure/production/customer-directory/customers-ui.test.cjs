'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ADMIN_WEB = path.resolve(__dirname, '../admin-web');
const BUILD_SCRIPT = path.resolve(__dirname, '../build_admin_frontend.py');

class FakeEl {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.listeners = {};
    this.attributes = {};
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.textContent = '';
    this.className = '';
    this.id = '';
  }
  append(...nodes) {
    for (const n of nodes) this.children.push(n);
  }
  replaceChildren(...nodes) {
    this.children = [...nodes];
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  getAttribute(k) {
    return this.attributes[k];
  }
  click() {
    if (typeof this.onclick === 'function') return this.onclick();
    if (typeof this.listeners.click === 'function') return this.listeners.click();
  }
  allText() {
    return [this.textContent, ...this.children.map((c) => c.allText())].filter(Boolean).join(' ');
  }
  findAll(pred) {
    const out = [];
    if (pred(this)) out.push(this);
    for (const c of this.children) out.push(...c.findAll(pred));
    return out;
  }
}

test('customers.html matches Drivers layout, classes, and build_admin_frontend.py navigation', () => {
  const customersHtml = fs.readFileSync(path.join(ADMIN_WEB, 'customers.html'), 'utf8');
  const dashboardHtml = fs.readFileSync(path.join(ADMIN_WEB, 'dashboard.html'), 'utf8');
  const buildPy = fs.readFileSync(BUILD_SCRIPT, 'utf8');

  for (const token of [
    'portal.css',
    'class="platform-layout"',
    'class="platform-sidebar"',
    'class="platform-main"',
    'class="directory-table"',
    'class="directory-head"',
    'class="driver-file-views"',
    'id="customers"',
    'id="detail"',
    '/customers.js',
  ]) {
    assert.ok(customersHtml.includes(token), `customers.html missing ${token}`);
  }
  assert.ok(dashboardHtml.includes('<a href="/pages/customers.html">حسابات الزبائن</a>'));
  assert.ok(buildPy.includes("'pages/customers.html'"));
  assert.ok(buildPy.includes("('customers','حسابات الزبائن')"));
});

test('customers.js handles listing, search, detail view, validation, and suspend action', async () => {
  const ids = [
    'message', 'retry', 'directory', 'search', 'summary', 'customers', 'more',
    'detail', 'customer-name', 'close',
    'profile-view', 'orders-view', 'wallet-view', 'support-view', 'account-view',
    'detail-message', 'customer-details',
  ];
  const elements = Object.fromEntries(ids.map((id) => [id, new FakeEl('div')]));
  let statusValue = 'ACTIVE';
  let listCalls = 0;

  const customerObj = () => ({
    customerId: 'cust-1',
    name: 'غيث الاختبار',
    phone: '+9647701234567',
    email: 'test@example.com',
    status: statusValue,
    accountClosing: false,
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-10T10:00:00Z',
  });

  const sandbox = {
    document: {
      getElementById: (id) => elements[id],
      createElement: (tag) => new FakeEl(tag),
    },
    window: {
      Auth: {
        ensureSession: async () => {},
        getToken: () => 'test-token',
        clearTokens: () => {},
      },
    },
    location: { replace: () => {} },
    Intl,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: async (url, opts) => {
      if (url === '/staff/customers') {
        listCalls++;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: listCalls === 1 ? [] : [customerObj()],
            nextCursor: null,
            canManageStatus: true,
          }),
        };
      }
      if (url === '/staff/customers/cust-1' && opts.method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            customer: customerObj(),
            deletionRequest: null,
            canManageStatus: true,
          }),
        };
      }
      if (url === '/staff/customers/cust-1/status' && opts.method === 'POST') {
        const body = JSON.parse(opts.body);
        assert.equal(body.decision, 'SUSPENDED');
        assert.equal(body.reason, 'سبب اختباري');
        statusValue = 'SUSPENDED';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            customer: { ...customerObj(), suspensionReason: body.reason },
            canManageStatus: true,
          }),
        };
      }
      throw Error('Unexpected fetch: ' + url);
    },
  };

  const script = fs.readFileSync(path.join(ADMIN_WEB, 'customers.js'), 'utf8');
  vm.runInNewContext(script, sandbox);

  // Wait for initial load (empty state)
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(elements.directory.hidden, false);
  assert.match(elements.customers.allText(), /لا توجد حسابات/);

  // Retry loads customer card
  elements.retry.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.match(elements.customers.allText(), /غيث الاختبار/);
  assert.match(elements.customers.allText(), /فعّال/);

  // Search filters out non-matching and matches by name
  elements.search.value = 'لا يوجد';
  elements.search.listeners.input();
  assert.match(elements.customers.allText(), /لا توجد نتائج/);
  elements.search.value = 'غيث';
  elements.search.listeners.input();

  // Open customer detail
  const openBtn = elements.customers.findAll((n) => n.tagName === 'BUTTON')[0];
  openBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(elements.detail.hidden, false);
  assert.match(elements['customer-details'].allText(), /\+9647701234567/);

  // Switch to Account tab and test suspend action
  elements['account-view'].click();
  await new Promise((r) => setTimeout(r, 20));
  const reasonInput = elements['customer-details'].findAll((n) => n.id === 'status-reason')[0];
  const suspendBtn = elements['customer-details'].findAll((n) => n.tagName === 'BUTTON' && n.textContent.includes('تعليق'))[0];
  assert.ok(reasonInput && suspendBtn);

  // Short reason blocked
  reasonInput.value = 'ab';
  await suspendBtn.click();
  assert.match(elements['detail-message'].textContent, /3 أحرف/);

  // Valid reason suspends and updates directory badge
  reasonInput.value = 'سبب اختباري';
  await suspendBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.match(elements.customers.allText(), /معلّق/);
});
