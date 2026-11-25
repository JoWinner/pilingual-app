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
  const models = {models: [
    {id: 'recognition', name: 'Speech recognition', group: 'Essentials', status: 'downloaded', included: true},
    {id: 'translation:en:de', name: 'English → German', group: 'Translation', status: 'missing'},
    {id: 'voice:de', name: 'German', group: 'Offline voices', status: 'missing'},
  ], download: null, busy: false};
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
      if (snapshot.local_realtime && pathname === '/api/voices') {
        const voice = {id: 'saved-customer-voice', name: body.name, status: 'processing'};
        snapshot.voices.push(voice);
        return route.fulfill({json: voice});
      }
      if (snapshot.local_realtime && pathname === '/api/voices/refresh') {
        const voice = snapshot.voices.find(voice => voice.id === body.id);
        voice.status = 'ready';
        return route.fulfill({json: voice});
      }
      if (snapshot.local_realtime && pathname === '/api/voices/delete') snapshot.voices = [];
      if (pathname === '/api/input') snapshot.active.input_mode = body.mode;
      if (pathname === '/api/stop') snapshot.active.status = 'stopping';
      if (pathname === '/api/models/download' && !models.models.some(model =>
        model.id === body.id && model.managedBy === 'windows')) {
        models.busy = true;
        models.download = {id: body.id, status: 'downloading', received: 50, total: 100};
      }
      if (pathname === '/api/models/cancel') {
        models.busy = false;
        models.download.status = 'cancelled';
      }
      return route.fulfill({json: {ok: true}});
    }
    if (pathname === '/api/state') return route.fulfill({json: snapshot});
    if (pathname === '/api/models') return route.fulfill({json: models});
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

    await page.locator('#open-models').click();
    await page.getByText('Included with Pilingual', {exact: true}).waitFor();
    await page.getByRole('button', {name: 'Download English → German', exact: true}).click();
    await page.getByText('Downloading · 50%', {exact: true}).waitFor();
    await page.getByRole('button', {name: 'Cancel English → German', exact: true}).click();
    await page.getByText('Cancelled. You can download it again.', {exact: true}).waitFor();
    await page.getByRole('button', {name: 'Download German', exact: true}).click();
    models.busy = false;
    models.download = {id: 'voice:de', status: 'failed', message: 'Download failed. Try again.'};
    await page.getByRole('button', {name: 'Download German', exact: true}).waitFor();
    await page.getByText('Download failed. Try again.', {exact: true}).waitFor();
    models.models[2].status = 'downloaded';
    models.download.status = 'complete';
    await page.getByText('Downloaded', {exact: true}).waitFor();
    for (const width of [390, 1280]) {
      await page.setViewportSize({width, height: 900});
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(await page.locator('#models-dialog').evaluate(element => element.scrollWidth <= element.clientWidth), true);
    }
    fs.mkdirSync(path.join(root, '../output/playwright'), {recursive: true});
    await page.screenshot({path: path.join(root, '../output/playwright/model-downloads.png')});
    await page.getByRole('button', {name: 'Done', exact: true}).click();
    const close = page.getByRole('button', {name: 'Close Pilingual', exact: true});
    assert.equal(await close.evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(180, 35, 50)');
    assert.equal(await close.evaluate(element => element.getBoundingClientRect().height >= 50), true);
    console.log('PASS: model inventory, progress, cancellation, retry, completion and responsive dialog. Close button is red and prominent.');

    const preparing = 'Preparing speech recognition. First use may download files.';
    snapshot.active = {id: 2, status: 'starting', input_mode: 'mic', message: preparing};
    snapshot.report = {session: {id: 2, task: 'session', status: 'starting'}, events: []};
    await page.waitForFunction(expected => document.querySelector('#call-message').textContent === expected, preparing,
      {timeout: 4000});
    await page.getByRole('button', {name: 'Stop translation', exact: true}).click();
    await page.waitForFunction(() => document.querySelector('#call-status').textContent === 'Stopping');
    snapshot.active = null;
    snapshot.report.session.status = 'stopped';
    await page.waitForFunction(() => document.querySelector('#call-status').textContent === 'Ready');
    assert.equal(calls.filter(call => call.path === '/api/stop').length, 1);
    console.log('PASS: startup stage is visible and Stop returns the interface to Ready.');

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
    snapshot.active = null;
    snapshot.report = null;
    snapshot.local_realtime = true;
    snapshot.realtime_languages = ['en', 'de'];
    snapshot.voices = [];
    account.licenseStatus = 'expired';
    await page.evaluate(() => localStorage.removeItem('pilingual.voice'));
    await page.reload();
    await page.getByRole('button', {name: 'Add my voice', exact: true}).waitFor();
    assert.equal(await page.locator('select[name="engine"]').isHidden(), true);
    assert.equal(await page.locator('select[name="customerVoice"]').inputValue(), 'standard');
    assert.equal(await page.locator('#start').isEnabled(), true);
    assert.equal(await page.locator('#preview').isEnabled(), true);
    assert.doesNotMatch(await page.locator('.call-setup').innerText(), /Fish Audio|ElevenLabs|OpenAI|voice ID|model/i);
    await page.getByRole('button', {name: 'Add my voice', exact: true}).click();
    await page.locator('#voice-upload input[name="name"]').fill('My voice');
    await page.locator('#voice-upload input[name="recording"]').setInputFiles({
      name: 'recording.wav', mimeType: 'audio/wav', buffer: Buffer.from('fixture audio'),
    });
    await page.locator('#voice-upload input[name="consent"]').check();
    await page.getByRole('button', {name: 'Create voice', exact: true}).click();
    await page.locator('#voice-dialog').getByText('Creating voice', {exact: true}).waitFor();
    await page.getByRole('button', {name: 'Check status My voice', exact: true}).click();
    await page.locator('#voice-dialog').getByText('Ready to use', {exact: true}).waitFor();
    await page.locator('#voice-dialog button[data-close="voice-dialog"]').click();
    assert.equal(await page.locator('select[name="customerVoice"]').inputValue(), 'saved-customer-voice');
    assert.equal(await page.locator('select[name="customerVoice"] option:checked').textContent(), 'Your voice · My voice');
    await page.locator('#start').click();
    const start = calls.findLast(call => call.path === '/api/start');
    assert.equal(start.body.settings.engine, 'realtime');
    assert.equal(start.body.settings.customerVoice, 'saved-customer-voice');
    snapshot.active = {id: 3, status: 'listening', input_mode: 'mic', engine: 'realtime'};
    snapshot.report = {session: {id: 3, task: 'session', status: 'listening'}, events: [
      {id: 10, kind: 'phrase', phrase: 'stream-1', route: 'To caller', source: 'en', target: 'de', spoken: 'Hello', translation: 'Hallo'},
      {id: 11, kind: 'phrase', phrase: 'stream-1', route: 'To caller', source: 'en', target: 'de', spoken: 'Hello', translation: 'Hallo!'},
    ]};
    await page.getByText('Hallo!', {exact: true}).waitFor();
    assert.equal(await page.locator('#transcript-list article').count(), 1);
    assert.equal(await page.locator('#composer').isHidden(), true);
    await page.locator('#stop').click();
    snapshot.active = null;
    snapshot.report.session.status = 'stopped';
    await page.waitForFunction(() => document.querySelector('#call-status').textContent === 'Ready');
    await page.getByRole('button', {name: 'Manage my voice', exact: true}).click();
    await page.getByRole('button', {name: 'Remove My voice', exact: true}).click();
    await page.getByRole('button', {name: 'Remove voice', exact: true}).click();
    await page.waitForFunction(() => document.querySelector('select[name="customerVoice"]').value === 'standard');
    await page.locator('#voice-dialog button[data-close="voice-dialog"]').click();
    console.log('PASS: customer Standard/Your voice, consent and recording upload, clone readiness, selection, captions, stop and removal; no provider/model/ID controls.');
    snapshot.local_realtime = false;
    account.licenseStatus = 'active';
    account.voiceActive = false;
    account.realtime = {relayUrl: 'wss://relay.example/v1/media', remainingMs: 420 * 60000,
      resetAt: '2026-12-25T00:00:00.000Z'};
    account.voices = [{id: 'managed-clone', name: 'Managed test', status: 'ready'}];
    await page.reload();
    await page.locator('select[name="engine"]').waitFor();
    assert.equal(await page.locator('select[name="engine"]').inputValue(), 'realtime');
    await page.getByText('420 shared live minutes left', {exact: true}).first().waitFor();
    assert.equal(await page.locator('#start').isDisabled(), true);
    await page.locator('select[name="customerVoice"]').selectOption('managed-clone');
    assert.equal(await page.locator('#preview').isEnabled(), true);
    await page.locator('#live-consent').check();
    await page.locator('#start').click();
    const managedStart = calls.findLast(call => call.path === '/api/start').body.settings;
    assert.equal(managedStart.engine, 'realtime');
    assert.equal(managedStart.realtime_consent, true);
    assert.equal(managedStart.customerVoice, 'managed-clone');
    await page.locator('select[name="engine"]').selectOption('offline');
    assert.equal(await page.locator('select[name="customerVoice"]').inputValue(), 'offline');
    assert.equal(await page.locator('#live-consent').isHidden(), true);
    assert.equal(await page.locator('#start').isEnabled(), true);
    console.log('PASS: paid realtime setup requires consent, exposes a clone, and keeps offline translation available.');
    Object.assign(models.models[2], {managedBy: 'windows', status: 'missing'});
    await page.locator('#open-models').click();
    await page.getByRole('button', {name: 'Open speech settings for German', exact: true}).click();
    assert.equal(calls.findLast(call => call.path === '/api/models/download').body.id, 'voice:de');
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
