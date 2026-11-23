// Run with Playwright installed, or set NODE_PATH to its node_modules directory.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const {chromium} = require('playwright');

const root = path.resolve(__dirname, '../website');
const origin = 'https://affiliate.test';
const config = {
  environment: 'Sandbox', convexUrl: 'https://fixture.convex.cloud',
  convexSiteUrl: 'https://fixture.convex.site',
  clerkPublishableKey: 'pk_test_' + Buffer.from('fixture.clerk.accounts.dev$').toString('base64'),
};
const mime = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.webp': 'image/webp'};

function gate() {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  return {ready, release};
}

async function fixture(browser, width = 1440, earningsError = false) {
  const context = await browser.newContext({viewport: {width, height: 1000}, reducedMotion: 'reduce'});
  const identity = gate();
  const profile = gate();
  const earnings = gate();
  const errors = [];
  let failEarnings = earningsError;
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname === 'fixture.clerk.accounts.dev') {
      if (url.pathname.includes('/@clerk/ui@')) {
        await identity.ready;
        return route.fulfill({contentType: 'text/javascript', body: 'window.__internal_ClerkUICtor = function() {}'});
      }
      return route.fulfill({contentType: 'text/javascript', body: `window.Clerk = {
        session: {id: 'test-session', getToken: async () => 'fixture-token'},
        load: async () => {}, addListener: () => {}
      }`});
    }
    if (url.hostname === 'fixture.convex.cloud') {
      const request = route.request().postDataJSON();
      if (request.path === 'affiliateState:profile') {
        await profile.ready;
        return route.fulfill({json: {status: 'success', value: {accounts: [{code: 'EXAMPLE', enabled: true}]}}});
      }
      assert.equal(request.path, 'affiliateState:earnings');
      await earnings.ready;
      if (failEarnings) {
        failEarnings = false;
        return route.fulfill({json: {status: 'error', errorData: 'service_unavailable'}});
      }
      return route.fulfill({json: {status: 'success', value: {
        ready: true, summary: {available: 4050, held: 0, paid: 0, earned: 4050, adjustments: 0},
        entries: [], payouts: [], isDone: true, continueCursor: '',
      }}});
    }
    assert.equal(url.origin, origin, 'No requests may reach live services');
    if (url.pathname === '/portal-config.js') {
      return route.fulfill({contentType: 'text/javascript', body: `export const config = ${JSON.stringify(config)};`});
    }
    const file = url.pathname === '/affiliates/' ? '/affiliates/index.html' : url.pathname;
    return route.fulfill({contentType: mime[path.extname(file)], body: fs.readFileSync(path.join(root, file))});
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/affiliates/', {waitUntil: 'domcontentloaded'});
  return {context, page, identity, profile, earnings, errors};
}

test('affiliate loading stays visible and preserves its layout', async t => {
  const browser = await chromium.launch({headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome'});
  try {
    await t.test('shows progress before the identity service responds', async () => {
      const f = await fixture(browser);
      try {
        assert.equal(await f.page.locator('#affiliate-view [role="status"]').isVisible(), true);
        assert.match(await f.page.locator('#affiliate-view').innerText(), /loading/i);
      } finally { await f.context.close(); }
    });

    for (const width of [1440, 768, 390]) {
      await t.test(`keeps columns and imagery stable at ${width}px`, async () => {
        const f = await fixture(browser, width);
        try {
          const before = await f.page.locator('.affiliate-intro').boundingBox();
          f.identity.release();
          f.profile.release();
          await f.page.locator('[data-view="earnings"]').waitFor();
          assert.equal(await f.page.locator('.affiliate-intro img').isVisible(), true);
          const after = await f.page.locator('.affiliate-intro').boundingBox();
          for (const property of ['x', 'y', 'width', 'height']) {
            assert.ok(Math.abs(before[property] - after[property]) < 1,
              `Intro ${property} moved while loading: ${before[property]} → ${after[property]}`);
          }
          const headingBefore = await f.page.getByRole('heading', {name: 'Commission activity'}).boundingBox();
          assert.equal(await f.page.locator('.metrics dd').count(), 5, 'Totals must reserve space while loading');
          assert.equal(await f.page.locator('.metrics').innerText().then(text => text.includes('$')), false,
            'Pending earnings must not look like real zero balances');
          f.earnings.release();
          await f.page.getByText('No completed payouts yet.', {exact: true}).waitFor();
          assert.match(await f.page.locator('.metrics').innerText(), /\$40\.50/);
          const headingAfter = await f.page.getByRole('heading', {name: 'Commission activity'}).boundingBox();
          assert.ok(Math.abs(headingBefore.y - headingAfter.y) < 1, 'Commission heading moved when totals arrived');
          assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
          assert.deepEqual(f.errors, []);
          await f.page.screenshot({path: path.resolve(__dirname, `../output/playwright/affiliate-${width}.png`), fullPage: true});
        } finally { await f.context.close(); }
      });
    }

    await t.test('a failed earnings request can be retried', async () => {
      const f = await fixture(browser, 1440, true);
      try {
        f.identity.release(); f.profile.release(); f.earnings.release();
        await f.page.getByRole('button', {name: 'Retry', exact: true}).click();
        await f.page.getByText('No completed payouts yet.', {exact: true}).waitFor();
        assert.match(await f.page.locator('.metrics').innerText(), /\$40\.50/);
        assert.deepEqual(f.errors, []);
      } finally { await f.context.close(); }
    });
  } finally { await browser.close(); }
});
