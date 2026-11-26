'use strict';

const byId = id => document.getElementById(id);
const settings = byId('call-settings').elements;
const draft = byId('draft');
const history = byId('history');
const feed = byId('transcript-list');
const voiceForm = byId('voice-upload');
const voiceDialog = byId('voice-dialog');
const termsVersion = 'pilingual-user-2026-11-17';
const allowanceBytes = 600_000;
const allowanceMinutes = 432;
const dateFormat = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium'});
const dateTimeFormat = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium', timeStyle: 'short'});
const currencyFormat = new Intl.NumberFormat('en-US', {style: 'currency', currency: 'USD'});
const sampleTypes = {mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4'};

let account = null;
let accountLoaded = false;
let accountPending = false;
let accountVersion = 0;
let accountNotice = '';
let state;
let statePending = false;
let freshState = false;
let sessionBusy = false;
let accountBusy = false;
let choiceKey = '';
let deviceKey = '';
let voiceKey = '';
let transcriptKey = '';
let historyKey = '';
let localNotice = '';
let preferLatest = false;
let currentView;
let languageNames = new Map();
let preview;
let closed = false;
let signInPending = false;
let claimBusy = false;
let balanceBlocked = '';
let lastVoiceIssue;
let modelState;
let modelsPending = false;
let modelActionPending = false;

function addControlIcon(target, path) {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('fill', 'none');
  icon.setAttribute('stroke', 'currentColor');
  icon.setAttribute('stroke-width', '2');
  icon.setAttribute('stroke-linecap', 'round');
  icon.setAttribute('stroke-linejoin', 'round');
  icon.setAttribute('aria-hidden', 'true');
  icon.classList.add('control-icon');
  const shape = document.createElementNS(icon.namespaceURI, 'path');
  shape.setAttribute('d', path);
  icon.append(shape);
  target.prepend(icon);
}

const downloadIcon = 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5';
for (const id of ['open-models', 'open-models-help']) addControlIcon(byId(id), downloadIcon);
addControlIcon(byId('quit'), 'M12 2v10M6 5a9 9 0 1 0 12 0');
addControlIcon(byId('check'), 'm9 12 2 2 4-4M12 3l8 3v6c0 5-8 9-8 9s-8-4-8-9V6z');
addControlIcon(byId('start'), 'm8 4 12 8-12 8z');

function renderModels() {
  if (!modelState) return;
  const list = byId('models-list');
  const focused = document.activeElement?.dataset.modelId;
  list.replaceChildren();
  for (const group of ['Essentials', 'Translation', 'Offline voices']) {
    const section = node('section', null, 'model-group');
    section.append(node('h3', group));
    for (const model of modelState.models.filter(item => item.group === group)) {
      const job = modelState.download?.id === model.id ? modelState.download : null;
      const downloading = job?.status === 'downloading';
      const available = model.status === 'downloaded';
      const row = node('div', null, 'model-row');
      const detail = node('div');
      detail.append(node('strong', model.name));
      const windowsVoice = model.managedBy === 'windows';
      let status = windowsVoice ? (available ? 'Installed in Windows' : 'Add a voice in Windows') :
        available ? (model.included ? 'Included with Pilingual' : 'Downloaded') : 'Not downloaded';
      if (downloading) {
        status = job.total ? 'Downloading · ' + Math.floor((job.received || 0) * 100 / job.total) + '%' :
          'Downloading' + (job.received ? ' · ' + (job.received / 1048576).toFixed(1) + ' MB' : '…');
      } else if (job?.status === 'failed') status = job.message;
      else if (job?.status === 'cancelled' && !available) status = 'Cancelled. You can download it again.';
      detail.append(node('p', status, 'small'));
      if (downloading) {
        const progress = document.createElement('progress');
        progress.setAttribute('aria-label', model.name + ' download');
        if (job.total) { progress.max = job.total; progress.value = job.received || 0; }
        detail.append(progress);
      }
      row.append(detail);
      if (!available) {
        const action = node('button', windowsVoice ? 'Open speech settings' :
          downloading ? 'Cancel' : job?.status === 'failed' ? 'Retry' : 'Download', 'secondary');
        action.type = 'button';
        action.dataset.modelId = model.id;
        action.setAttribute('aria-label', windowsVoice ? 'Open speech settings for ' + model.name :
          (downloading ? 'Cancel ' : 'Download ') + model.name);
        action.disabled = modelActionPending || Boolean(state?.active) ||
          (modelState.busy && !downloading);
        action.addEventListener('click', () => modelAction(downloading ? 'cancel' : 'download', model.id));
        row.append(action);
      }
      section.append(row);
    }
    list.append(section);
  }
  const restore = [...list.querySelectorAll('button')].find(button => button.dataset.modelId === focused);
  if (restore && !restore.disabled) restore.focus({preventScroll: true});
}

async function refreshModels() {
  if (modelsPending || closed || !byId('models-dialog').open) return;
  modelsPending = true;
  try {
    modelState = await request('models');
    renderModels();
    message('models-message', state?.active ? 'Stop translation to download models.' :
      modelState.busy ? 'Keep Pilingual open while the download finishes. You can close this dialog.' : '');
    renderCall();
  } catch {
    message('models-message', 'Couldn’t load downloads. Close this dialog and try again.');
  } finally {
    modelsPending = false;
  }
}

async function modelAction(action, id) {
  if (modelActionPending) return;
  modelActionPending = true;
  renderModels();
  try {
    await request('models/' + action, {id});
    await refreshModels();
  } catch {
    message('models-message', 'Couldn’t update this download. Stop translation and try again.');
  } finally {
    modelActionPending = false;
    renderModels();
  }
}

for (const id of ['open-models', 'open-models-help']) {
  byId(id).addEventListener('click', () => {
    byId('models-dialog').showModal();
    message('models-message', 'Checking downloaded files…');
    refreshModels();
  });
}
setInterval(refreshModels, 1000);

const errorMessages = {
  activation_limit: 'Your company has used all its PC activations. Ask your administrator to free a spot.',
  device_revoked: 'This PC’s access was revoked. Sign in again to continue.',
  desktop_request_expired: 'The sign-in request expired. Start a new one to continue.',
  desktop_request_not_found: 'The sign-in request is no longer available. Start a new one to continue.',
  desktop_request_unavailable: 'This sign-in could not finish. Start a new request in Pilingual.',
  license_expired: 'Your company license has expired. Ask your administrator to review the renewal.',
  voice_limit_reached: 'Your company has used its monthly voice allowance. Switch to offline voice to keep translating.',
  voice_inactive: 'Managed voice is unavailable. You can still use offline voice.',
  voice_unavailable: 'Managed voice is temporarily unavailable. Use offline voice or try again shortly.',
  clone_limit: 'Remove a saved voice before adding another one.',
  recording_too_large: 'Choose an audio sample up to 8 MB.',
  invalid_code: 'Check the license code and try again.',
  invalid_activation_code: 'Check the license code and try again.',
  invalid_partner_code: 'Check the partner code or leave it blank to pay the standard price.',
  network_error: 'Couldn’t reach Pilingual. Try again.',
  service_unavailable: 'Couldn’t reach Pilingual. Try again.',
};

function message(id, text) {
  const target = byId(id);
  if (target.textContent !== text) target.textContent = text;
  if (target.classList.contains('notice')) target.hidden = !text;
}

function node(tag, text, className) {
  const result = document.createElement(tag);
  if (text != null) result.textContent = text;
  if (className) result.className = className;
  return result;
}

function button(text, action, objectName) {
  const control = node('button', text, 'secondary');
  control.type = 'button';
  if (objectName) control.setAttribute('aria-label', text + ' ' + objectName);
  control.addEventListener('click', action);
  return control;
}

function getPreference(name, fallback) {
  try {
    return localStorage.getItem('pilingual.' + name) ?? fallback;
  } catch {
    return fallback;
  }
}

function setPreference(name, value) {
  try {
    localStorage.setItem('pilingual.' + name, value);
  } catch {
    // Settings can still be used for the current session when storage is unavailable.
  }
}

function chooseValue(select, value, fallback) {
  select.value = value;
  if (!select.selectedOptions.length || select.selectedOptions[0].disabled) select.value = fallback;
}

function dateLabel(value, formatter = dateFormat) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? formatter.format(date) : '';
}

function amountLabel(amount) {
  return currencyFormat.format(amount / 100) + ' USD';
}

function licenseStatus() {
  if (!account) return '';
  if (account.licenseStatus) return account.licenseStatus;
  return Date.parse(account.licenseExpiresAt) <= Date.now() ? 'expired' : 'active';
}

function canCall() {
  return Boolean(state?.local_realtime) || licenseStatus() === 'active';
}

function realtimeSelected() {
  return Boolean(state?.local_realtime ||
    (account?.realtime?.relayUrl && getPreference('engine', 'realtime') === 'realtime'));
}

function onlineVoiceAvailable() {
  return realtimeSelected() ? Boolean(state?.local_realtime || account?.realtime?.remainingMs > 0) : managedAvailable();
}

function savedVoices() {
  return state?.local_realtime ? state.voices || [] : account?.voices || [];
}

function managedAvailable() {
  if (state?.local_realtime) return true;
  return account?.voiceActive && account.remainingBytes > 0 && !balanceBlocked;
}

function usageLabel() {
  if (state?.local_realtime) return 'Live call translation';
  if (account?.realtime) {
    if (!account.realtime.relayUrl) return 'Live translation is temporarily unavailable.';
    const minutes = Math.floor(account.realtime.remainingMs / 60000);
    if (minutes > 0) return minutes + (minutes === 1 ? ' shared live minute left' : ' shared live minutes left');
    return account.realtime.remainingMs > 0 ? 'Less than one shared live minute left' : 'Monthly live minutes used';
  }
  if (!account?.voiceActive) return 'Managed voice is unavailable';
  const minutes = Math.round(Math.min(1, Math.max(0, account.remainingBytes / allowanceBytes)) * allowanceMinutes);
  if (account.remainingBytes <= 0 || balanceBlocked === 'voice_limit_reached') return 'Monthly voice allowance used';
  if (balanceBlocked === 'voice_inactive') return 'Managed voice is unavailable';
  if (!minutes) return 'Less than one voice minute left';
  return 'About ' + minutes + (minutes === 1 ? ' voice minute left' : ' voice minutes left');
}

function requestedView() {
  const route = location.hash.slice(1);
  if (route === 'help' || route === 'pricing') return route;
  if (route === 'activate') return 'activation';
  if (route === 'account' && account && licenseStatus() !== 'revoked') return 'account';
  if (!accountLoaded) return 'loading';
  return (canCall() || state?.active) ? 'call' : 'activation';
}

function renderView() {
  const view = requestedView();
  byId('account-link').hidden = !account || licenseStatus() === 'revoked';
  if (currentView === view) return;
  for (const name of ['loading', 'activation', 'call', 'account', 'help', 'pricing']) {
    byId(name + '-view').hidden = name !== view;
  }
  for (const link of document.querySelectorAll('.customer nav a')) {
    const current = ['activation', 'loading'].includes(view) ? 'call' : view;
    if (link.hash === '#' + current) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (currentView === 'call' && view !== 'call') stopPreview();
  if (currentView === 'account' && view !== 'account') {
    hideActivationCode();
    message('account-message', '');
  }
  const shouldFocus = currentView != null;
  currentView = view;
  if (shouldFocus) byId(view + '-view').querySelector('h1').focus({preventScroll: true});
}

function renderLanguages() {
  const available = (state?.languages || []).filter(item =>
    !realtimeSelected() || state.realtime_languages?.includes(item.code));
  const key = available.map(({code}) => code).join(':');
  if (key === choiceKey) return;
  choiceKey = key;
  languageNames = new Map(available.map(({code, name}) => [code, name]));
  const previous = state.recent?.find(item => item.task === 'session')?.settings || state.defaults || {};
  for (const select of [settings.language, settings.caller_language]) {
    select.replaceChildren(...available.map(({code, name}) => new Option(name, code)));
  }
  chooseValue(settings.language, getPreference('language', previous.language), available[0]?.code);
  chooseValue(settings.caller_language, getPreference('caller_language', previous.caller_language), available[1]?.code);
  byId('save-transcripts').checked = getPreference('saveTranscripts', String(Boolean(previous.save_transcripts))) === 'true';
}

function renderVoiceOptions() {
  const voices = savedVoices();
  const ready = voices.filter(voice => voice.status === 'ready');
  const live = realtimeSelected();
  const offlineOnly = account?.realtime && !live && !account.voiceActive;
  const names = [
    ...(!live ? [['offline', 'Offline voice']] : []),
    ...(!offlineOnly ? [['standard', 'Standard voice'],
      ...ready.map(voice => [voice.id, 'Your voice · ' + voice.name]),
      ...(!ready.length ? [['add_recording', 'Your voice · Add a recording']] : [])] : []),
  ];
  const select = settings.customerVoice;
  const fallback = live ? 'standard' : 'offline';
  const preferred = getPreference('voice', fallback);
  const options = names.map(([id, name]) => {
    const option = new Option(name, id);
    option.disabled = id === 'add_recording' || (id !== 'offline' && !onlineVoiceAvailable());
    return option;
  });
  const key = JSON.stringify(options.map(option => [option.value, option.text, option.disabled]));
  if (select.dataset.key !== key) {
    select.replaceChildren(...options);
    select.dataset.key = key;
    select.value = preferred;
    // Keep the selected online voice visible when its allowance runs out.
    if (!select.selectedOptions.length || select.value === 'add_recording') select.value = fallback;
  }
  let description = 'Offline voice uses speech on this PC. The WhatsApp call still needs internet.';
  if (select.value !== 'offline') {
    description = 'Online voice sends translated text to the speech service. Voice previews use the shared allowance.';
    if (select.value !== 'standard') description += ' You’ll hear the standard voice for incoming translation.';
  }
  if (live) {
    description = select.value === 'standard' ? 'Standard voice speaks your translated words to the caller.' :
      'Your cloned voice speaks your translated words to the caller. You hear incoming translation in Standard voice.';
    if (select.value === 'standard' && !state?.local_realtime) description += ' Preview is available for saved voices.';
  }
  settings.engine.value = live ? 'realtime' : 'offline';
  byId('translation-engine').hidden = state?.local_realtime || !account?.realtime?.relayUrl;
  byId('live-consent-label').hidden = !live || Boolean(state?.local_realtime);
  message('runtime-description', state?.local_realtime ? 'Both sides of the call are processed online for live translation.' :
    'Live translation sends both sides of the call to OpenAI. Switch to offline translation to type replies.');
  byId('runtime-description').hidden = !live;
  message('voice-description', description);
  message('call-usage', usageLabel());
  byId('switch-offline').hidden = state?.local_realtime || select.value === 'offline' || onlineVoiceAvailable();
  byId('open-voices').hidden = !account && !state?.local_realtime;
  byId('open-voices').textContent = voices.length ? 'Manage my voice' : 'Add my voice';
}

function renderCall() {
  const active = state?.active;
  const listening = active?.status === 'listening';
  const stoppable = Boolean(active);
  const ready = freshState && canCall() && !closed && !sessionBusy && !active && !state?.models_downloading;
  const typing = listening && active.input_mode === 'keyboard';
  const live = realtimeSelected();
  const managedLive = live && !state?.local_realtime;
  const currentVoice = settings.customerVoice.value;
  const canPreview = ready && !preview && (currentVoice === 'offline' ||
    (managedLive ? savedVoices().some(voice => voice.id === currentVoice && voice.status === 'ready') : onlineVoiceAvailable()));
  const statuses = {starting: 'Getting ready', checking: 'Checking audio', listening: 'Translating', stopping: 'Stopping'};

  message('call-status', closed ? 'Closed' : !freshState ? 'Disconnected' : statuses[active?.status] || 'Ready');
  byId('call-status').dataset.tone = listening ? 'live' : '';
  byId('call-fields').disabled = !ready;
  byId('start').hidden = Boolean(active);
  byId('live-consent').disabled = !ready;
  byId('start').disabled = !ready || (currentVoice !== 'offline' && !onlineVoiceAvailable()) ||
    (managedLive && !byId('live-consent').checked);
  byId('stop').hidden = !stoppable;
  byId('stop').disabled = !freshState || sessionBusy || !stoppable || active?.status === 'stopping';
  byId('check').disabled = !ready;
  byId('quit').disabled = sessionBusy || Boolean(active) || Boolean(state?.models_downloading) || closed;
  byId('preview').hidden = Boolean(preview);
  byId('preview').disabled = !canPreview || Boolean(state?.models_downloading);
  byId('stop-preview').hidden = !preview;
  byId('open-voices').disabled = !ready;
  byId('composer').hidden = !listening || Boolean(history.value) || active.engine === 'realtime';
  byId('keyboard-pane').hidden = !typing;
  byId('input-mode').textContent = typing ? 'Resume microphone' : 'Type a reply';
  byId('input-mode').disabled = !freshState || sessionBusy;
  byId('send').hidden = !typing;
  byId('send').disabled = !typing || !freshState || sessionBusy || !draft.value.trim();
  draft.readOnly = sessionBusy || !freshState;
  byId('clear-history').disabled = accountBusy || sessionBusy || Boolean(active);
  byId('save-transcripts').disabled = accountBusy || sessionBusy || Boolean(active);
}

function showHistory() {
  const recent = (state.recent || []).filter(item => item.task !== 'check' && item.id !== state.active?.id);
  const key = JSON.stringify(recent.map(item => [item.id, item.started]));
  if (historyKey !== key) {
    const selected = history.value;
    history.replaceChildren(new Option('Latest session', ''), ...recent.map(item =>
      new Option(dateLabel(Number(item.started) * 1000, dateTimeFormat), item.id)
    ));
    chooseValue(history, selected, '');
    historyKey = key;
  }
  byId('history-field').hidden = !recent.length;
}

function updateJump() {
  byId('jump-latest').hidden = feed.scrollHeight - feed.clientHeight - feed.scrollTop < 12;
}

function renderTranscript() {
  const report = state?.report;
  const turns = new Map();
  for (const event of report?.events || []) {
    if (event.kind === 'phrase' || event.kind === 'typed') turns.set(event.phrase, event);
    if (event.kind === 'typed_translation') {
      const original = turns.get(event.phrase);
      turns.set(event.phrase, {...original, ...event, kind: 'typed'});
    }
  }
  const key = JSON.stringify([report?.session?.id, Array.from(turns.values())]);
  if (transcriptKey === key) return;
  transcriptKey = key;
  const atBottom = preferLatest || feed.scrollHeight - feed.clientHeight - feed.scrollTop < 12;
  const scrollTop = feed.scrollTop;
  preferLatest = false;
  if (!turns.size) {
    const blank = node('div', null, 'empty');
    blank.append(node('strong', 'Your translated conversation appears here'),
      node('p', 'Start translation to see each person’s words and replies.'));
    feed.replaceChildren(blank);
  } else {
    feed.replaceChildren(...[...turns.values()].map(item => {
      const local = item.route !== 'You hear';
      const turn = node('article', null, local ? 'turn local' : 'turn');
      const meta = node('div', null, 'turn-meta');
      const source = languageNames.get(item.source) || '';
      const target = languageNames.get(item.target) || '';
      meta.append(node('strong', local ? 'You' : 'Caller'), node('span', target ? source + ' → ' + target : source));
      if (item.kind === 'typed') meta.append(node('span', 'Typed', 'entry-type'));
      const original = node('p', item.spoken);
      original.lang = item.source || '';
      original.dir = 'auto';
      turn.append(meta, original);
      if (item.translation) {
        const translated = node('p', item.translation, 'translated');
        translated.lang = item.target || '';
        translated.dir = 'auto';
        turn.append(translated);
      }
      return turn;
    }));
  }
  feed.scrollTop = atBottom ? feed.scrollHeight : scrollTop;
  updateJump();
}

function sessionFeedback() {
  const record = state?.report?.session;
  const active = state?.active;
  const events = state?.report?.events || [];
  const failure = events.findLast(event => event.kind === 'error' && event.message);
  const warning = events.findLast(event => event.code === 'voice_limit_reached' || event.code === 'voice_inactive');
  const recentWarning = warning && !history.value && record?.status === 'failed' &&
    settings.customerVoice.value !== 'offline';
  const failed = !history.value && record?.status === 'failed' && !active && !warning;
  const transcriptStatus = !freshState ? 'Reopen Pilingual if the connection does not return.' :
    (recentWarning && errorMessages[warning.code]) ||
    (active?.status === 'starting' ? active.message || 'Opening Windows audio…' :
      active?.status === 'checking' ? 'Checking the audio devices…' :
      active?.status === 'listening' && active.input_mode === 'keyboard' ? 'Your microphone is paused while you type.' :
      record?.task === 'check' && record.status === 'passed' ? 'Audio is ready for calls.' :
      failed ? failure?.message || 'Pilingual couldn’t open this session. Check your audio setup in Help.' : '');
  message('call-message', localNotice || (state?.models_downloading ?
    'A model is downloading. Open Manage downloads to check progress or cancel.' : transcriptStatus));
  const reportLink = byId('export');
  reportLink.hidden = !record?.id;
  if (record?.id) reportLink.href = '/api/report?session=' + encodeURIComponent(record.id);
}

function renderDevices() {
  const devices = account?.devices || [];
  const admin = Boolean(account?.isAdmin);
  const limit = account?.deviceLimit;
  let summary = devices.length + (devices.length === 1 ? ' registered PC' : ' registered PCs');
  if (Number.isInteger(limit)) {
    summary = admin ? devices.length + ' of ' + limit + ' registered PCs' :
      'Company allowance: ' + limit + (limit === 1 ? ' PC' : ' PCs');
  }
  message('device-summary', summary);
  byId('new-code').hidden = !admin;
  const key = JSON.stringify([admin, devices, accountBusy]);
  if (key === deviceKey) return;
  deviceKey = key;
  byId('devices').replaceChildren(...devices.map(device => {
    const row = node('li');
    row.append(node('span', device.name + (device.current ? ' (this PC)' : '')));
    if (admin && !device.current) {
      const control = button('Revoke access', () => revokeDevice(device), device.name);
      control.disabled = accountBusy;
      row.append(control);
    }
    return row;
  }));
}

function renderVoiceLists() {
  const voices = savedVoices();
  const key = JSON.stringify([voices, accountBusy]);
  if (key === voiceKey) return;
  voiceKey = key;
  const statuses = {ready: 'Ready to use', processing: 'Creating voice', verification: 'Checking recording',
    failed: 'Couldn’t create voice', unavailable: 'Voice unavailable'};
  for (const list of [byId('saved-voices'), byId('dialog-voices')]) {
    list.replaceChildren(...voices.map(voice => {
      const row = node('li');
      const label = node('div');
      label.append(node('strong', voice.name), node('p', statuses[voice.status] || 'Status unavailable', 'small'));
      const actions = node('div', null, 'customer-actions');
      if (voice.status === 'processing' || voice.status === 'verification') {
        actions.append(button('Check status', () => editVoice('refresh', voice), voice.name));
      }
      actions.append(button('Remove', () => editVoice('delete', voice), voice.name));
      for (const control of actions.children) control.disabled = accountBusy;
      row.append(label, actions);
      return row;
    }));
    list.hidden = !voices.length;
  }
}

function renderAccount() {
  const status = licenseStatus();
  const expired = status === 'expired';
  const revoked = status === 'revoked';
  const blocked = !state?.local_realtime && (!(account?.voiceActive || account?.realtime) || !canCall());
  message('activation-details', expired ? errorMessages.license_expired :
    revoked ? errorMessages.device_revoked :
      'Sign in using your browser to connect this PC to your company. If your company hasn’t purchased a license yet, you can buy one there.');
  byId('manage-license').hidden = !account?.isAdmin || !expired;
  byId('billing').hidden = !account?.isAdmin || revoked;
  if (byId('billing').hidden) byId('billing-link').hidden = true;
  if (!account?.isAdmin || !expired) byId('activation-billing-link').hidden = true;
  byId('billing').disabled = accountBusy;
  byId('new-code').disabled = accountBusy || !canCall();
  byId('new-code-note').hidden = !account?.isAdmin;
  byId('voice-upload-fields').disabled = accountBusy || blocked;
  byId('voice-upload-fields').hidden = blocked;
  message('voice-upload-details', blocked ? 'Turn on managed voice for your company before adding a recording.' :
    'Your recording is sent to the voice service to create a voice for translated replies.');
  message('company-name', account?.companyName || 'Company');
  message('account-usage', usageLabel());
  const reset = dateLabel(account?.realtime?.resetAt || account?.resetAt);
  message('reset-at', reset ? 'Resets ' + reset : '—');
  const amount = account?.initialAmountCents;
  byId('initial-payment').parentElement.hidden = !Number.isInteger(amount);
  message('initial-payment', Number.isInteger(amount) ? amountLabel(amount) : '—');
  const voiceRenewal = dateLabel(account?.voiceRenewsAt);
  let voicePeriod = 'Inactive';
  if (account?.realtime) {
    voicePeriod = account.realtime.demo ? 'Complimentary five-minute demo' : '$170 USD monthly';
  } else if (account?.voiceActive) {
    voicePeriod = voiceRenewal ? '$39 USD on ' + voiceRenewal : 'Active';
  }
  message('voice-renewal', voicePeriod);
  const licenseRenewal = dateLabel(account?.licenseExpiresAt);
  message('license-renewal', revoked ? 'This PC was revoked' : expired ? 'Expired ' + (licenseRenewal || '') :
    licenseRenewal ? 'Active through ' + licenseRenewal : 'Active');
  renderDevices();
  renderVoiceLists();
}

function render() {
  renderView();
  renderLanguages();
  renderAccount();
  renderVoiceOptions();
  if (state) showHistory();
  renderCall();
  renderTranscript();
  sessionFeedback();
  message('board-message', closed ? 'Pilingual closed. You can close this tab.' : accountNotice);
}

async function request(path, body, responseType = 'json') {
  let response;
  try {
    response = await fetch('/api/' + path, body == null ? {} : {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
    });
  } catch {
    throw new Error('network_error');
  }
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    const code = problem?.code || (response.status >= 500 ? 'service_unavailable' : 'request_failed');
    const error = new Error(code);
    if (code === 'voice_setup_required' && typeof problem.error === 'string') error.setupMessage = problem.error;
    throw error;
  }
  return responseType === 'audio' ? response.arrayBuffer() : response.json();
}

function setAccount(result) {
  const next = result && Object.hasOwn(result, 'account') ? result.account : result;
  if (account?.resetAt !== next?.resetAt || account?.companyName !== next?.companyName ||
      (balanceBlocked === 'voice_inactive' && next?.voiceActive)) balanceBlocked = '';
  account = next;
  accountLoaded = true;
  accountNotice = '';
}

function handleAccountChange(error) {
  if (error.message === 'device_revoked' || error.message === 'license_expired') {
    if (account) account = {...account, licenseStatus: error.message === 'device_revoked' ? 'revoked' : 'expired'};
    accountLoaded = true;
  }
  if (error.message === 'voice_limit_reached' || error.message === 'voice_inactive') balanceBlocked = error.message;
}

async function refreshAccount() {
  if (accountPending || accountBusy || claimBusy || closed) return;
  accountPending = true;
  const version = accountVersion;
  try {
    const result = await request('account');
    if (version === accountVersion) setAccount(result);
  } catch (error) {
    if (version !== accountVersion) return;
    handleAccountChange(error);
    accountLoaded = true;
    accountNotice = errorMessages[error.message] || 'Pilingual couldn’t load your account. Try again.';
  } finally {
    accountPending = false;
    render();
  }
}

async function refreshState(force = false) {
  if ((!force && (statePending || sessionBusy)) || closed) return;
  const session = history.value;
  const pending = Symbol();
  statePending = pending;
  try {
    const next = await request(session ? 'state?session=' + encodeURIComponent(session) : 'state');
    if (statePending !== pending) return;
    state = next;
    freshState = true;
    if (!session) {
      const report = state.report;
      const issue = report?.events?.findLast(event => event.kind === 'error' && errorMessages[event.code]);
      const key = issue && [report.session.id, issue.id].join(':');
      if (issue && key !== lastVoiceIssue) {
        lastVoiceIssue = key;
        handleAccountChange(new Error(issue.code));
        refreshAccount();
      }
    }
  } catch (error) {
    if (statePending !== pending) return;
    handleAccountChange(error);
    freshState = false;
  } finally {
    if (statePending === pending) {
      statePending = false;
      render();
    }
  }
}

async function sessionAction(path, body, fallback, messageId = 'call-message') {
  if (sessionBusy || closed) return false;
  sessionBusy = true;
  localNotice = '';
  message('composer-message', '');
  render();
  try {
    await request(path, body);
    if (path === 'quit') closed = true;
    return true;
  } catch (error) {
    handleAccountChange(error);
    const reply = error.setupMessage || errorMessages[error.message] || fallback;
    if (messageId === 'call-message') localNotice = reply;
    else if (messageId === 'board-message') accountNotice = reply;
    else message(messageId, reply);
    return false;
  } finally {
    if (!closed) await refreshState(true);
    sessionBusy = false;
    render();
  }
}

async function startTask(task) {
  if (settings.language.value === settings.caller_language.value) {
    localNotice = 'Choose a different language for you and the caller.';
    sessionFeedback();
    settings.caller_language.focus();
    return;
  }
  stopPreview();
  history.value = '';
  preferLatest = true;
  const started = await sessionAction(task, {settings: {
    mode: 'dub',
    language: settings.language.value,
    caller_language: settings.caller_language.value,
    customerVoice: settings.customerVoice.value,
    engine: realtimeSelected() ? 'realtime' : 'offline',
    realtime_consent: byId('live-consent').checked,
    save_transcripts: byId('save-transcripts').checked,
  }}, task === 'check' ? 'Audio check couldn’t start. See Help for setup.' :
    'Translation couldn’t start. Check your audio setup and try again.');
  if (started && task === 'start') {
    byId('live-consent').checked = false;
    if (!byId('stop').hidden) byId('stop').focus();
  }
}

function stopPreview() {
  const previous = preview;
  preview = null;
  if (!previous) return;
  if (previous.source) previous.source.stop();
  previous.context.close().catch(() => {});
  message('preview-message', '');
  renderCall();
}

async function playPreview() {
  if (preview || byId('preview').disabled) return;
  let current;
  try {
    const context = new AudioContext();
    current = {context};
    preview = current;
    message('preview-message', 'Preparing voice preview…');
    renderCall();
    byId('stop-preview').focus();
    const audio = await request('preview', {
      voiceId: settings.customerVoice.value, language: settings.caller_language.value,
      engine: realtimeSelected() ? 'realtime' : 'offline',
    }, 'audio');
    if (preview !== current) return;
    const sampleBytes = new DataView(audio);
    const wav = sampleBytes.byteLength >= 12 && sampleBytes.getUint32(0) === 0x52494646;
    let audioBuffer;
    if (wav) {
      audioBuffer = await context.decodeAudioData(audio);
    } else {
      audioBuffer = context.createBuffer(1, Math.floor(sampleBytes.byteLength / 2), 16000);
      const samples = audioBuffer.getChannelData(0);
      for (let index = 0; index < samples.length; index++) samples[index] = sampleBytes.getInt16(index * 2, true) / 32768;
    }
    if (preview !== current) return;
    current.source = context.createBufferSource();
    current.source.buffer = audioBuffer;
    current.source.connect(context.destination);
    current.source.onended = () => {
      if (preview === current) {
        current.source = null;
        stopPreview();
        message('preview-message', 'Voice preview finished.');
      }
    };
    current.source.start();
    message('preview-message', 'Playing voice preview.');
  } catch (error) {
    if (current && preview !== current) return;
    stopPreview();
    handleAccountChange(error);
    message('preview-message', errorMessages[error.message] || 'Couldn’t play the voice preview. Try again.');
    render();
  } finally {
    refreshAccount();
  }
}

async function accountAction(path, body, messageId, pending, fallback, onSuccess) {
  if (accountBusy || closed) return;
  accountBusy = true;
  accountVersion++;
  message(messageId, pending);
  render();
  try {
    const result = await request(path, body);
    await onSuccess(result);
  } catch (error) {
    handleAccountChange(error);
    message(messageId, errorMessages[error.message] || fallback);
  } finally {
    accountBusy = false;
    if (state?.local_realtime) await refreshState(true);
    render();
    refreshAccount();
  }
}

function confirmAction(title, details, label) {
  const dialog = byId('confirm-dialog');
  byId('confirm-title').textContent = title;
  byId('confirm-details').textContent = details;
  byId('confirm-action').textContent = label;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), {once: true});
  });
}

function openVoices() {
  message('voice-message', '');
  voiceDialog.showModal();
}

function voiceMessageId() {
  return voiceDialog.open ? 'voice-message' : 'account-message';
}

async function editVoice(action, voice) {
  if (action === 'delete' && !await confirmAction('Remove saved voice?',
    voice.name + ' will be removed from the voices you can select on this PC.', 'Remove voice')) return;
  const status = action === 'refresh';
  await accountAction('voices/' + action, {id: voice.id}, voiceMessageId(),
    status ? 'Checking voice status…' : 'Removing the saved voice…',
    status ? 'Couldn’t check this voice. Try again.' : 'Couldn’t remove this voice. Try again.',
    result => {
      if (!status && getPreference('voice') === voice.id) setPreference('voice', 'standard');
      const voiceStatus = result?.voice?.status || result?.status;
      const replies = {ready: 'Your voice is ready to use.', processing: 'Still creating your voice.', failed: 'Couldn’t create this voice.'};
      message(voiceMessageId(), status ? replies[voiceStatus] || 'Voice status checked.' : 'Saved voice removed.');
    });
}

function readAudio(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => resolve(reader.result.split(',')[1]));
    reader.addEventListener('error', reject);
    reader.readAsDataURL(file);
  });
}

function openBilling() {
  if (!account?.isAdmin) return;
  const activating = currentView === 'activation';
  const messageId = activating ? 'activation-message' : 'account-message';
  const link = byId(activating ? 'activation-billing-link' : 'billing-link');
  return accountAction('billing', {}, messageId,
    'Opening billing…', 'Couldn’t open billing. Try again.', result => {
      openExternal(result.url, link);
      message(messageId, 'Manage your subscription in the billing tab.');
    });
}

function hideActivationCode() {
  byId('copy-code').hidden = true;
  byId('hide-code').hidden = true;
  message('new-code-message', '');
}

async function revokeDevice(device) {
  if (!await confirmAction('Revoke this PC’s access?',
    device.name + ' will need to sign in again to use Pilingual.', 'Revoke access')) return;
  await accountAction('devices/revoke', {id: device.id}, 'account-message',
    'Revoking access…', 'Couldn’t revoke access. Try again.',
    () => message('account-message', 'Access revoked.'));
}

async function clearHistory() {
  if (!await confirmAction('Delete saved transcripts?',
    'This deletes the transcripts saved on this PC.', 'Delete transcripts')) return;
  await accountAction('history/clear', {}, 'account-message',
    'Deleting saved transcripts…', 'Couldn’t delete saved transcripts. Stop translation and try again.',
    async () => {
      history.value = '';
      await refreshState(true);
      message('account-message', 'Saved transcripts deleted.');
    });
}

function setExternalLink(value, link, allowLocal = false) {
  const target = new URL(value);
  const isLocal = allowLocal && target.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(target.hostname);
  if ((target.protocol !== 'https:' && !isLocal) || target.username || target.password) throw new Error('unsafe_destination');
  link.href = target.href;
  link.hidden = false;
}

function openExternal(value, link) {
  setExternalLink(value, link);
  link.click();
}

function showPendingSignIn(value) {
  const link = byId('sign-in-link');
  if (value) setExternalLink(value, link, true);
  else {
    link.hidden = true;
    link.removeAttribute('href');
  }
  signInPending = Boolean(value);
  byId('check-sign-in').hidden = !signInPending;
  byId('sign-in-fields').hidden = signInPending;
}

async function claimSignIn(manual = false) {
  if (claimBusy || accountBusy || closed) return;
  claimBusy = true;
  accountVersion++;
  byId('check-sign-in').disabled = true;
  if (manual) message('activation-message', 'Checking sign-in…');
  try {
    const result = await request('desktop/claim', {});
    if (result?.companyName) {
      showPendingSignIn(null);
      setAccount(result);
      message('activation-message', '');
      location.hash = 'call';
    } else if (manual) {
      message('activation-message', 'Waiting for you to finish sign-in in your browser.');
    }
  } catch (error) {
    if (['desktop_request_expired', 'desktop_request_not_found', 'desktop_request_unavailable',
      'activation_limit', 'license_expired', 'device_revoked'].includes(error.message)) {
      showPendingSignIn(null);
      message('activation-message', errorMessages[error.message]);
    } else if (manual) {
      message('activation-message', errorMessages[error.message] || 'Couldn’t check sign-in. Try again.');
    }
  } finally {
    claimBusy = false;
    byId('check-sign-in').disabled = false;
    render();
  }
}

async function resumeSignIn() {
  try {
    const pending = await request('desktop/pending');
    if (pending?.url && !accountBusy) {
      showPendingSignIn(pending.url);
      message('activation-message', 'Waiting for you to finish sign-in in your browser.');
      await claimSignIn();
    }
  } catch {
    // Starting sign-in remains available if the local resume check is unavailable.
  }
}

byId('sign-in').addEventListener('submit', event => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector('button[type="submit"]');
  if (submit.disabled || signInPending) return;
  submit.disabled = true;
  accountAction('desktop/start', {agreementVersion: termsVersion}, 'activation-message',
    'Preparing sign-in…', 'Couldn’t open sign-in. Try again.', result => {
      showPendingSignIn(result.url);
      byId('sign-in-link').click();
      byId('sign-in-link').focus();
      message('activation-message', 'Finish signing in through your browser. This PC will connect automatically.');
    }).finally(() => { submit.disabled = false; });
});
byId('check-sign-in').addEventListener('click', () => claimSignIn(true));

byId('activation').addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget;
  const code = form.elements.code.value.trim();
  if (!code) {
    message('recovery-message', 'Enter your recovery code.');
    form.elements.code.focus();
    return;
  }
  const submit = form.querySelector('button[type="submit"]');
  if (submit.disabled) return;
  submit.disabled = true;
  accountAction('activate', {code, agreementVersion: termsVersion}, 'recovery-message', 'Restoring access…',
    'Couldn’t restore access. Check the recovery code and try again.', result => {
      setAccount(result);
      showPendingSignIn(null);
      form.reset();
      message('recovery-message', '');
      location.hash = 'call';
    }).finally(() => { submit.disabled = false; });
});

byId('call-settings').addEventListener('submit', event => event.preventDefault());
for (const name of ['language', 'caller_language', 'customerVoice', 'engine']) {
  settings[name].addEventListener('change', event => {
    stopPreview();
    localNotice = '';
    setPreference(name === 'customerVoice' ? 'voice' : name, event.target.value);
    render();
  });
}

byId('live-consent').addEventListener('change', renderCall);
byId('switch-offline').addEventListener('click', () => {
  setPreference('engine', 'offline');
  setPreference('voice', 'offline');
  settings.customerVoice.value = 'offline';
  render();
  byId('start').focus();
});
byId('preview').addEventListener('click', playPreview);
byId('stop-preview').addEventListener('click', () => {
  stopPreview();
  byId('preview').focus();
});
byId('start').addEventListener('click', () => startTask('start'));
byId('check').addEventListener('click', () => startTask('check'));
byId('stop').addEventListener('click', async () => {
  if (await sessionAction('stop', {}, 'Couldn’t stop translation. Try again.') && !byId('start').hidden) {
    byId('start').focus();
  }
});
byId('quit').addEventListener('click', () => {
  stopPreview();
  sessionAction('quit', {}, 'Couldn’t close Pilingual. Try again.', 'board-message');
});

byId('input-mode').addEventListener('click', async event => {
  const control = event.currentTarget;
  const active = state?.active;
  if (active?.status !== 'listening') return;
  const mode = active.input_mode === 'keyboard' ? 'mic' : 'keyboard';
  if (await sessionAction('input', {session: active.id, mode}, 'Couldn’t switch the call input. Try again.', 'composer-message')) {
    if (mode === 'keyboard') draft.focus();
    else control.focus();
  }
});

draft.addEventListener('input', renderCall);
draft.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey) || event.isComposing || byId('send').disabled) return;
  event.preventDefault();
  byId('composer').requestSubmit();
});

byId('composer').addEventListener('submit', async event => {
  event.preventDefault();
  if (byId('send').disabled) return;
  if (await sessionAction('text', {
    session: state.active.id, language: settings.language.value, text: draft.value,
  }, 'Couldn’t send this reply. Your draft is still here.', 'composer-message')) {
    draft.value = '';
    message('composer-message', 'Reply queued for the caller.');
    renderCall();
  }
  if (!byId('keyboard-pane').hidden) draft.focus({preventScroll: true});
});

history.addEventListener('change', () => {
  preferLatest = true;
  refreshState(true);
});
feed.addEventListener('scroll', updateJump, {passive: true});
byId('jump-latest').addEventListener('click', () => { feed.scrollTop = feed.scrollHeight; });

byId('save-transcripts').addEventListener('change', event => {
  setPreference('saveTranscripts', String(event.target.checked));
});
byId('clear-history').addEventListener('click', clearHistory);
byId('billing').addEventListener('click', openBilling);
byId('manage-license').addEventListener('click', openBilling);
byId('audio-setup-check').addEventListener('click', async () => {
  const check = byId('audio-setup-check');
  check.disabled = true;
  message('audio-setup-message', 'Checking the connected audio components…');
  try {
    const status = await request('audio/setup');
    byId('audio-setup-devices').replaceChildren(...status.devices.map(device => {
      const item = document.createElement('li');
      item.textContent = device.name + (device.ready ? ' — Ready' : ' — Connect or install, then check again');
      return item;
    }));
    message('audio-setup-message', status.ready
      ? 'All audio components are available. Select the WhatsApp devices below, then run Check audio from Call.'
      : 'Complete the missing components using the links below.');
  } catch {
    message('audio-setup-message', 'Couldn’t check audio components. Connect your AirPods and try again.');
  } finally {
    check.disabled = false;
  }
});
byId('audio-settings').addEventListener('click', async () => {
  try {
    await request('audio/settings', {});
  } catch {
    message('audio-setup-message', 'Open Windows Settings and choose System, then Sound.');
  }
});
byId('hide-code').addEventListener('click', hideActivationCode);
byId('copy-code').addEventListener('click', async () => {
  const invitation = byId('new-code-message').textContent;
  if (!invitation) return;
  try {
    await navigator.clipboard.writeText(invitation);
    message('account-message', 'Invitation copied.');
  } catch {
    message('account-message', 'Select and copy the invitation shown below.');
  }
});
byId('new-code').addEventListener('click', async () => {
  if (!await confirmAction('Create a team invitation?',
    'Your teammate can use this invitation to join your company in Pilingual.', 'Create invitation')) return;
  hideActivationCode();
  await accountAction('devices/code', {}, 'new-code-message',
    'Creating invitation…', 'Couldn’t create an invitation. Try again.', result => {
      if (!result?.code) throw new Error('request_failed');
      message('new-code-message', result.code);
      byId('copy-code').hidden = false;
      byId('hide-code').hidden = false;
    });
});

byId('open-voices').addEventListener('click', openVoices);
byId('manage-voices').addEventListener('click', openVoices);
voiceForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (accountBusy) return;
  const fields = voiceForm.elements;
  const sample = fields.recording.files[0];
  const format = sample?.name.toLowerCase().split('.').at(-1);
  const contentType = sampleTypes[format];
  const name = fields.name.value.trim();
  if (!name || !sample?.size || sample.size > 8_000_000 || !contentType) {
    message('voice-message', 'Enter a name and choose an MP3, WAV or M4A recording up to 8 MB.');
    return;
  }
  let audioBase64;
  try {
    audioBase64 = await readAudio(sample);
  } catch {
    message('voice-message', 'Couldn’t read this recording. Choose the file again.');
    return;
  }
  await accountAction('voices', {name, filename: sample.name, contentType, audioBase64, consent: fields.consent.checked},
    'voice-message', 'Uploading recording…', 'Couldn’t create a voice. Check the recording and try again.', result => {
      voiceForm.reset();
      const saved = result?.voice || result;
      if (saved?.id) setPreference('voice', saved.id);
      const status = result?.voice?.status || result?.status;
      message('voice-message', status === 'ready' ? 'Your voice is ready to use.' :
        status === 'failed' ? 'Couldn’t create this voice.' : 'Your recording was received. Check voice status to see when it’s ready.');
    });
});

for (const link of document.querySelectorAll('[data-policy]')) {
  link.addEventListener('click', event => {
    event.preventDefault();
    byId(link.dataset.policy).showModal();
  });
}
for (const close of document.querySelectorAll('[data-close]')) {
  close.addEventListener('click', () => byId(close.dataset.close).close());
}

window.addEventListener('hashchange', () => {
  localNotice = '';
  render();
  if (currentView === 'account') refreshAccount();
});
window.addEventListener('focus', () => {
  refreshAccount();
  if (signInPending) claimSignIn();
});
render();
refreshAccount();
refreshState();
resumeSignIn();
setInterval(refreshState, 900);
setInterval(refreshAccount, 15000);
setInterval(() => {
  if (signInPending) claimSignIn();
}, 3500);
