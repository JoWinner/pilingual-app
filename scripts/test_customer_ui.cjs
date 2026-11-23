// Run with Playwright installed, or set NODE_PATH to its node_modules directory.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');

async function main() {
  const browser = await chromium.launch({headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome'});
  const context = await browser.newContext({reducedMotion: 'reduce'});
  const errors = [];
  const calls = [];
  const audioError = 'Connect your AirPods and enable their microphone and speaker in Windows Sound.';
  const snapshot = {
    active: null, recent: [],
    languages: [{code: 'en', name: 'English'}, {code: 'de', name: 'German'}],
    defaults: {language: 'en', caller_language: 'de'},
    report: {session: {id: 1, task: 'session', status: 'failed'}, events: [
      {id: 1, kind: 'error', message: audioError},
    ]},
  };
  const account = {companyName: 'UI test company', licenseStatus: 'active',
    voiceActive: true, remainingBytes: 600000, devices: [], voices: []};
  const root = path.resolve(__dirname, '../board');
  const assets = {'/': 'customer.html', '/customer.js': 'customer.js',
    '/customer.css': 'customer.css', '/board.css': 'board.css', '/pilingual-logo.png': 'pilingual-logo.png'};
  const mime = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png'};
  // Every request is isolated from the installed app and all external services.
  await context.route('**/*', async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (request.method() === 'POST') {
      const body = request.postDataJSON();
      calls.push({path: pathname, body});
      if (pathname === '/api/input') snapshot.active.input_mode = body.mode;
      return route.fulfill({json: {ok: true}});
    }
    if (pathname === '/api/state') return route.fulfill({json: snapshot});
    if (pathname === '/api/account') return route.fulfill({json: account});
    if (pathname === '/api/desktop/pending') return route.fulfill({json: null});
    const asset = assets[pathname];
    if (!asset) return route.abort();
    return route.fulfill({contentType: mime[path.extname(asset)], body: fs.readFileSync(path.join(root, asset))});
  });
  try {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('http://127.0.0.1:9876/');
    await page.waitForFunction(() => document.querySelector('#call-status').textContent === 'Ready');
    await page.waitForFunction(expected => document.querySelector('#call-message').textContent === expected, audioError,
      {timeout: 4000});
    console.log('PASS: server-sanitized startup error is visible.');

    snapshot.report.events = [];
    await page.waitForFunction(() => document.querySelector('#call-message').textContent.includes('couldn’t open'));
    console.log('PASS: a missing error retains the fallback message.');

    snapshot.active = {id: 2, status: 'listening', input_mode: 'mic'};
    snapshot.report = {session: {id: 2, task: 'session', status: 'listening'}, events: []};
    await page.locator('#composer').waitFor({state: 'visible'});
    assert.equal(await page.locator('#input-mode').textContent(), 'Type a reply');
    await page.locator('#input-mode').click();
    await page.waitForFunction(() => document.querySelector('#input-mode').textContent === 'Resume microphone');
    assert.equal(await page.locator('#draft').evaluate(node => node === document.activeElement), true);
    await page.locator('#draft').fill('A fixture reply');
    await page.locator('#draft').press('Control+Enter');
    await page.waitForFunction(() => document.querySelector('#composer-message').textContent === 'Reply queued for the caller.');
    assert.deepEqual(calls.find(call => call.path === '/api/text').body,
      {session: 2, language: 'en', text: 'A fixture reply'});
    assert.equal(await page.locator('#draft').inputValue(), '');
    await page.locator('#input-mode').click();
    await page.waitForFunction(() => document.querySelector('#input-mode').textContent === 'Type a reply');
    assert.deepEqual(calls.filter(call => call.path === '/api/input').map(call => call.body.mode), ['keyboard', 'mic']);
    assert.equal(await page.locator('#keyboard-pane').isHidden(), true);
    console.log('PASS: keyboard reply, focus, Ctrl+Enter and microphone resume.');
    assert.deepEqual(errors, []);
    for (const width of [390, 1280]) {
      await page.setViewportSize({width, height: 900});
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
    console.log('PASS: no browser errors or horizontal overflow at 390px and 1280px.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
