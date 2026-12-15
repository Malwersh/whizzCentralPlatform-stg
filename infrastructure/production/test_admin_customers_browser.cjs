'use strict';
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert/strict');

const root = process.env.WIZZ_ADMIN_WEB_BUILD;
if (!root) throw Error('WIZZ_ADMIN_WEB_BUILD required');

const server = http.createServer((req, res) => {
  const f = path.join(root, req.url.split('?')[0]);
  if (!fs.existsSync(f)) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.setHeader(
    'Content-Type',
    f.endsWith('.js') ? 'application/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html'
  );
  res.end(fs.readFileSync(f));
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  let checks = 0;
  try {
    for (const width of [390, 1280]) {
      const p = await browser.newPage({ viewport: { width, height: 844 } });
      const errors = [];
      p.on('pageerror', (e) => errors.push(e.message));

      await p.route('**/assets/js/auth-utils.js', (r) =>
        r.fulfill({
          contentType: 'application/javascript',
          body: 'window.Auth={ensureSession:async()=>{},getToken:()=>"test",clearTokens:()=>{}}',
        })
      );

      let listCalls = 0;
      let statusValue = 'ACTIVE';
      const customerRow = () => ({
        customerId: '11111111-1111-4111-8111-111111111111',
        name: 'غيث الاختبار',
        phone: '+9647701234567',
        email: 'test@example.com',
        status: statusValue,
        accountClosing: false,
        createdAt: '2026-12-01T10:00:00Z',
        updatedAt: '2026-12-10T10:00:00Z',
      });

      await p.route('**/staff/customers', (r) => {
        listCalls++;
        return r.fulfill({
          json: {
            items: listCalls === 1 ? [] : [customerRow()],
            nextCursor: null,
            canManageStatus: true,
          },
        });
      });

      await p.route('**/staff/customers/11111111-1111-4111-8111-111111111111', (r) =>
        r.fulfill({
          json: {
            customer: customerRow(),
            deletionRequest: null,
            canManageStatus: true,
          },
        })
      );

      await p.route('**/staff/customers/11111111-1111-4111-8111-111111111111/status', async (r) => {
        const body = JSON.parse(r.request().postData() || '{}');
        assert.equal(body.decision, 'SUSPENDED');
        assert.equal(body.reason, 'سبب اختباري');
        statusValue = 'SUSPENDED';
        return r.fulfill({
          json: {
            customer: { ...customerRow(), suspensionReason: body.reason },
            canManageStatus: true,
          },
        });
      });

      await p.goto('http://127.0.0.1:' + server.address().port + '/pages/customers.html');
      await p.locator('#directory').waitFor({ state: 'visible' });
      assert.match(await p.locator('#customers').innerText(), /لا توجد حسابات/);

      // Reload & see customer row
      await p.evaluate(() => document.getElementById('retry').click());
      await p.locator('.driver-card').waitFor();
      assert.match(await p.locator('#customers').innerText(), /غيث الاختبار/);

      // Search filtering
      await p.locator('#search').fill('لا يوجد');
      assert.match(await p.locator('#customers').innerText(), /لا توجد نتائج/);
      await p.locator('#search').fill('غيث');
      await p.locator('.driver-card button').click();
      await p.locator('#detail').waitFor({ state: 'visible' });
      assert.match(await p.locator('#customer-details').innerText(), /\+9647701234567/);

      // Switch to account tab & suspend
      await p.locator('#account-view').click();
      await p.locator('#status-reason').waitFor({ state: 'visible' });
      await p.locator('#status-reason').fill('سبب اختباري');
      await p.locator('#customer-details button', { hasText: 'تعليق الحساب' }).click();
      await p.waitForFunction(() => document.querySelector('#customers .status')?.textContent === 'معلّق');

      // No horizontal overflow & zero page errors
      assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.deepEqual(errors, []);
      await p.close();
      checks += 6;
    }
    console.log(JSON.stringify({ browserChecksPassed: checks, liveAuthenticatedCustomerRead: false }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((e) => {
  console.error(e);
  server.close();
  process.exitCode = 1;
});
