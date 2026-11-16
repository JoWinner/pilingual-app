
const byId = id => document.getElementById(id);
const form = byId('settings');
const fields = form.elements;
const history = byId('history');
const feed = byId('transcript-list');
const activity = byId('activity-list');
const detail = byId('event-detail');
const meter = byId('meter');
const composer = byId('composer');
const draft = byId('draft');
const cloneDialog = byId('voice-clones');
const cloneForm = byId('clone-form');
const cloneStatus = {
  ready: 'Ready',
  processing: 'Processing at Fish Audio',
  verification: 'Verify in ElevenLabs, then refresh',
  failed: 'Creation failed',
  unavailable: 'Unavailable with this provider account',
};
const timeOfDay = new Intl.DateTimeFormat([], {hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
const sessionDate = new Intl.DateTimeFormat([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});
const meterShape = [4, 6, 9, 7, 12, 20, 15, 11, 21, 28, 35, 24, 40, 48, 36, 27, 33, 20, 30, 18, 25, 15, 20, 12, 15, 8, 11, 6, 9, 4];
const eventLabels = {
  start: 'Starting', ready: 'Streams opened', check: 'Audio check passed',
  phrase: 'Phrase recognized', playback: 'Dub played', warning: 'Warning',
  error: 'Error', stop: 'Session stopped', typed: 'Entry added', input: 'Input switched',
  typed_translation: 'Typed reply translated',
};
const statusLabels = {starting: 'Loading', checking: 'Checking', listening: 'Listening', stopping: 'Stopping'};
let state;
let requestNumber = 0;
let selectedEvent;
let full = false;
let busy = false;
let connected = false;
let closed = false;
let eventKey = '';
let historyKey = '';
let initialized = false;
let idleInput = 'keyboard';
let revealLatest = false;
let clonesKey = '';
let cloneBusy = false;

function element(name, text, className) {
  const node = document.createElement(name);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

for (let index = 0; index < meterShape.length; index++) {
  const bar = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  bar.setAttribute('x', index * 10 + 2);
  bar.setAttribute('width', 5);
  bar.setAttribute('rx', 2.5);
  meter.append(bar);
}

function note(text) {
  byId('notice').hidden = !text;
  byId('notice').textContent = text || '';
}

function empty(title, text) {
  const card = element('div', null, 'empty');
  card.append(element('strong', title), element('p', text));
  return card;
}

function showHistory() {
  const sessions = state.recent;
  const key = sessions.map(item => item.id).join(',');
  if (historyKey === key) return;
  historyKey = key;
  const selection = history.value;
  const options = sessions.map(item => {
    const mode = item.task === 'check' ? 'Audio check' : item.task === 'text' ? 'Typed transcript' :
      item.settings.mode === 'dub' ? 'Two-way dubbing' : 'Mic transcription';
    return new Option('#' + item.id + ' · ' + sessionDate.format(item.started * 1000) + ' · ' + mode, item.id);
  });
  history.replaceChildren(new Option('Latest session', ''), ...options);
  history.value = selection;
  if (history.selectedIndex < 0) history.value = '';
}

function populateLanguageChoices(settings) {
  const languages = state.languages?.map(item => ({
    ...item, name: item.code === 'zh' ? 'Chinese' : item.name,
  }));
  if (languages?.length) {
    fields.direction.replaceChildren(...languages.map(source => {
      const group = element('optgroup');
      group.label = 'From ' + source.name;
      group.append(...languages.filter(target => target.code !== source.code).map(target =>
        new Option(source.name + ' → ' + target.name, source.code + ':' + target.code)));
      return group;
    }));
    fields.speech_language.replaceChildren(...languages.map(item => new Option(item.name, item.code)));
  }
  fields.direction.value = settings.language + ':' + settings.caller_language;
  if (fields.direction.selectedIndex < 0) {
    const sameSource = Array.from(fields.direction.options).find(option =>
      option.value.startsWith(settings.language + ':'));
    fields.direction.value = sameSource?.value || fields.direction.options[0].value;
  }
  fields.speech_language.value = settings.language;
  if (fields.speech_language.selectedIndex < 0) fields.speech_language.selectedIndex = 0;
}

function selectedLanguages(mode = fields.mode.value) {
  const [source, caller] = fields.direction.value.split(':');
  return {
    language: mode === 'dub' || fields.mode.value === 'dub' ? source : fields.speech_language.value,
    caller_language: caller,
  };
}

function updateLanguageOptions() {
  const configuredDub = fields.mode.value === 'dub';
  byId('language-direction-field').hidden = !configuredDub;
  fields.direction.disabled = !configuredDub;
  byId('speech-language-field').hidden = configuredDub;
  fields.speech_language.disabled = configuredDub;
  byId('voice-provider-field').hidden = !configuredDub;
  fields.voice_provider.disabled = !configuredDub;
  byId('voice-provider-note').hidden = fields.voice_provider.value === 'local';
  const cloudDubbing = configuredDub && fields.voice_provider.value !== 'local';
  byId('voice-clone-field').hidden = !cloudDubbing;
  fields.voice_clone.disabled = !cloudDubbing;
  byId('open-voice-clones').disabled = !cloudDubbing;
  renderClones();
  const selection = selectedLanguages();
  const relevantLanguages = configuredDub ? Object.values(selection) : [selection.language];
  byId('language-variant-note').hidden = !relevantLanguages.some(code => code.startsWith('de-'));
  const report = state?.report;
  const session = report?.session;
  const active = state?.active;
  const mode = state?.recent.find(item => item.id === active?.id)?.settings.mode || fields.mode.value;
  const dubbing = mode === 'dub';
  const matches = session && session.task !== 'text' && session.settings.mode === mode;
  const live = active?.status === 'listening';
  const passed = matches && report.opened;
  const voiceFailed = report?.events.some(item => item.kind === 'error' && item.area === 'voice');
  const failed = matches && session.status === 'failed' && !voiceFailed;
  const status = byId('routes-status');
  status.textContent = live ? (dubbing ? '4 verified' : 'Mic open') : failed ? 'Check routes' :
    passed ? 'Last opened' : 'Unchecked';
  status.dataset.tone = live || (passed && !failed) ? 'live' : failed ? 'error' : '';
  for (const route of byId('routes-list').querySelectorAll('[data-dub]')) route.hidden = !dubbing;
  byId('route-help').hidden = !dubbing;
  const whatsappSetup = byId('whatsapp-setup');
  if (!dubbing && whatsappSetup.matches(':popover-open')) whatsappSetup.hidePopover();
}

function renderClones(preferred) {
  const provider = fields.voice_provider.value;
  const clones = (state?.clones || []).filter(clone => clone.provider === provider);
  const key = JSON.stringify([provider, clones]);
  if (key !== clonesKey || preferred !== undefined) {
    const selected = preferred ?? fields.voice_clone.value;
    fields.voice_clone.replaceChildren(new Option('Configured voice', ''), ...clones.map(clone => {
      const label = clone.status === 'ready' ? clone.name : clone.name + ' · ' + cloneStatus[clone.status];
      const option = new Option(label, clone.id);
      option.disabled = clone.status !== 'ready';
      return option;
    }));
    fields.voice_clone.value = clones.some(clone => clone.id === selected) ? selected : '';
    clonesKey = key;
    const list = byId('clone-list');
    list.hidden = !clones.length;
    list.replaceChildren(...clones.map(clone => {
      const row = element('li');
      const info = element('div');
      info.append(element('strong', clone.name), element('span', cloneStatus[clone.status], 'small'));
      row.append(info);
      if (clone.status !== 'failed') {
        const refreshButton = element('button', 'Refresh', 'secondary');
        refreshButton.type = 'button';
        refreshButton.setAttribute('aria-label', 'Refresh status for ' + clone.name);
        refreshButton.addEventListener('click', () => refreshClone(clone));
        row.append(refreshButton);
      }
      return row;
    }));
  }
  const selectedClone = clones.find(clone => clone.id === fields.voice_clone.value);
  const status = byId('voice-clone-status');
  const message = selectedClone && selectedClone.status !== 'ready' ? cloneStatus[selectedClone.status] : '';
  status.hidden = !message;
  if (status.textContent !== message) status.textContent = message;
}

async function cloneAction(path, options, progress, onSuccess) {
  if (cloneBusy) return;
  cloneBusy = true;
  const message = byId('clone-message');
  message.textContent = progress;
  for (const field of cloneForm.querySelectorAll('input, [type="submit"]')) field.disabled = true;
  byId('clone-list').setAttribute('aria-busy', 'true');
  try {
    const response = await fetch('/api/voice-clones' + path, {method: 'POST', ...options});
    const clone = await response.json();
    if (!response.ok) throw new Error(clone.error);
    // Ignore an in-flight poll that may predate this write.
    ++requestNumber;
    if (state) {
      const others = (state.clones || []).filter(item => item.id !== clone.id || item.provider !== clone.provider);
      state.clones = [...others, clone].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    }
    onSuccess(clone);
  } catch (error) {
    message.textContent = error.message;
  } finally {
    cloneBusy = false;
    for (const field of cloneForm.querySelectorAll('input, [type="submit"]')) field.disabled = false;
    byId('clone-list').removeAttribute('aria-busy');
    renderClones();
  }
}

function refreshClone(clone) {
  return cloneAction('/refresh', {
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({provider: clone.provider, id: clone.id}),
  }, 'Checking voice status…', updated => {
    byId('clone-message').textContent = updated.name + ' · ' + cloneStatus[updated.status];
    if (cloneDialog.open && clone.status !== updated.status) byId('clone-message').focus();
  });
}

function renderSession() {
  const active = state?.active;
  const report = state?.report;
  const live = active?.status === 'listening';
  const typing = active?.input_mode === 'keyboard';
  const record = active && state.recent.find(item => item.id === active.id);
  const dub = record?.settings.mode === 'dub';
  const status = byId('status');
  const label = closed ? 'Closed' : !connected ? 'Disconnected' :
    live && typing && !dub ? 'Mic paused' : statusLabels[active?.status] || 'Idle';
  if (status.textContent !== label) status.textContent = label;
  status.dataset.tone = live && (!typing || dub) ? 'live' : '';
  const seconds = record ? Math.max(0, Math.floor(Date.now() / 1000 - record.started)) : 0;
  const minutes = Math.floor(seconds / 60);
  byId('elapsed').textContent = String(minutes).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
  const level = live && !typing && !active.muted ? Math.min(1, Math.max(0, active.level * 8)) : 0;
  for (const [index, bar] of Array.from(meter.children).entries()) {
    const height = 3 + level * meterShape[index];
    bar.setAttribute('height', height);
    bar.setAttribute('y', (54 - height) / 2);
  }
  byId('mic-status').textContent = live && typing ? 'Paused for typing' : active?.muted && live ? 'Echo guard · mic paused' :
    live ? (level > .02 ? 'Signal detected' : 'Mic open') : 'Mic idle';

  const failure = report?.session.status === 'failed' && report.events.findLast(item => item.kind === 'error');
  const messages = {
    starting: 'Opening audio and loading local models. New models can take longer on first use.',
    checking: 'Checking the audio paths for the selected mode.',
    listening: !typing ? 'Text and activity are being saved on this PC.' :
      dub ? 'Local microphone paused. Incoming dubbing continues.' : 'Microphone paused while you type.',
    stopping: 'Waiting for the engine to release the audio devices.',
  };
  const caption = closed ? 'You can close this browser tab.' : active ? messages[active.status] :
    failure ? failure.message : 'Start a session when you’re ready.';
  byId('session-caption').textContent = caption;
  byId('start').hidden = Boolean(active);
  byId('stop').hidden = !active || active.status === 'checking';
  byId('start').disabled = !connected || busy || Boolean(active);
  byId('stop').disabled = !connected || busy || !active || active.status === 'stopping';
  byId('check').disabled = !connected || busy || Boolean(active);
  byId('quit').disabled = !connected || busy || Boolean(active);
  byId('settings-fields').disabled = !connected || busy || Boolean(active);
  byId('settings-note').textContent = active ? 'Stop this session to change settings.' : 'Changes apply to the next session.';
  renderComposer();
}

function composerNote(text) {
  const message = byId('composer-message');
  message.hidden = !text;
  message.textContent = text || '';
}

function renderComposer() {
  const active = state?.active;
  const viewingHistory = Boolean(history.value);
  const listening = active?.status === 'listening';
  const sendReply = listening && state.recent.find(item => item.id === active.id)?.settings.mode === 'dub';
  const mic = !viewingHistory && (active && active.status !== 'checking' ? active.input_mode : idleInput) === 'mic';
  const locked = !connected || busy || viewingHistory || (active && !listening);
  byId('input-mic').disabled = Boolean(locked);
  byId('input-keyboard').disabled = Boolean(locked);
  byId('input-mic').setAttribute('aria-pressed', String(mic));
  byId('input-keyboard').setAttribute('aria-pressed', String(!mic));
  byId('keyboard-pane').hidden = mic;
  byId('mic-pane').hidden = !mic;
  byId('resize-input').hidden = mic;
  byId('resize-input').disabled = Boolean(viewingHistory || !connected);
  draft.disabled = !connected || viewingHistory;
  draft.readOnly = Boolean(busy || (active && !listening));
  byId('add-entry').hidden = mic;
  byId('add-entry').disabled = Boolean(locked || !draft.value.trim());
  byId('add-entry-label').textContent = sendReply ? 'Send reply' : 'Add entry';
  byId('start-mic').hidden = !mic || Boolean(active);
  byId('start-mic').disabled = Boolean(locked);
  byId('mic-pane-title').textContent = listening ? 'Microphone is listening' :
    active?.status === 'starting' ? 'Opening microphone…' : 'Speak into your AirPods';
  byId('mic-pane-copy').textContent = listening ? 'Pause between phrases to see them in the transcript.' :
    'Start a microphone-only transcription session.';
  draft.placeholder = viewingHistory ? 'Choose Latest session to add an entry.' :
    sendReply ? 'Type a reply to dub for the caller…' : 'Type something to add to the transcript…';
}

function routeName(item) {
  return {'To caller': 'You → Caller', 'You hear': 'Caller → You', Microphone: 'AirPods microphone',
    Keyboard: 'Typed locally'}[item.route] || '';
}

function updateJumpLatest() {
  byId('jump-latest').hidden = !feed.lastElementChild?.classList.contains('turn') ||
    feed.scrollHeight <= feed.clientHeight;
}

function renderTranscript(events, record, atBottom, previousScroll) {
  const byPhrase = new Map();
  for (const item of events) {
    if (item.kind === 'phrase' || item.kind === 'typed') {
      byPhrase.set(item.phrase, item);
    } else if (item.kind === 'typed_translation') {
      const entry = byPhrase.get(item.phrase);
      byPhrase.set(item.phrase, {...item, kind: 'typed', at: entry?.at ?? item.at});
    }
  }
  const phrases = [...byPhrase.values()];
  if (!phrases.length) {
    const hint = record?.task === 'check' ? 'Find audio check results in the activity log.' :
      'Speak into your AirPods or type below. Both appear here as text.';
    feed.replaceChildren(empty('Your transcript starts here', hint));
  } else {
    const turns = phrases.map(item => {
      const turn = element('article', null, 'turn');
      turn.classList.toggle('local', item.route !== 'You hear');
      turn.dataset.phrase = item.phrase;
      const info = element('div', null, 'turn-meta');
      const speaker = item.route === 'You hear' ? 'Caller' : 'You';
      const direction = item.target ? item.source.toUpperCase() + ' → ' + item.target.toUpperCase() : item.source.toUpperCase();
      info.append(element('strong', speaker), element('span', direction),
        element('time', timeOfDay.format(item.at * 1000)));
      if (item.kind === 'typed') info.insertBefore(element('span', 'Typed', 'entry-type'), info.lastChild);
      const spoken = element('p', item.spoken);
      spoken.lang = item.source === 'zh' ? 'zh-Hans' : item.source;
      spoken.dir = 'auto';
      turn.append(info, spoken);
      if (item.translation) {
        const translation = element('p', '→ ' + item.translation, 'translated');
        translation.lang = item.target === 'zh' ? 'zh-Hans' : item.target;
        translation.dir = 'auto';
        turn.append(translation);
      }
      return turn;
    });
    feed.replaceChildren(...turns);
    feed.scrollTop = atBottom ? feed.scrollHeight : previousScroll;
  }
  updateJumpLatest();
}

function filteredEvents(events) {
  const filter = byId('filter').value;
  if (filter === 'audio') return events.filter(item => ['phrase', 'playback', 'ready', 'check'].includes(item.kind));
  if (filter === 'typed') return events.filter(item => ['typed', 'typed_translation'].includes(item.kind));
  if (filter === 'warnings') return events.filter(item => ['warning', 'error'].includes(item.kind));
  return events;
}

function renderActivity(events) {
  const visible = filteredEvents(events);
  const focusedId = activity.contains(document.activeElement) ? document.activeElement.dataset.eventId : null;
  const previousScroll = activity.scrollTop;
  if (!visible.length) {
    activity.replaceChildren(empty('No activity to show', 'Session events and audio checks are logged here.'));
  } else {
    activity.replaceChildren(...visible.toReversed().map(item => {
      const row = element('button', null, 'event');
      row.type = 'button';
      row.dataset.eventId = item.id;
      row.dataset.kind = item.kind;
      row.setAttribute('aria-pressed', String(item.id === selectedEvent));
      const description = element('span');
      description.append(element('strong', eventLabels[item.kind] || item.kind),
        element('small', routeName(item) || item.message || ''));
      row.append(element('time', timeOfDay.format(item.at * 1000)), description,
        element('span', item.delay == null ? '' : item.delay.toFixed(2) + ' s', 'event-meta'));
      return row;
    }));
    activity.scrollTop = previousScroll;
    if (focusedId) activity.querySelector('[data-event-id="' + focusedId + '"]')?.focus({preventScroll: true});
  }
}

function renderDetail(events, reveal = false, animate = false) {
  const item = filteredEvents(events).find(event => event.id === selectedEvent);
  detail.hidden = !item;
  for (const row of activity.querySelectorAll('.event')) {
    row.setAttribute('aria-pressed', String(Number(row.dataset.eventId) === item?.id));
  }
  for (const turn of feed.querySelectorAll('.highlight')) turn.classList.remove('highlight');
  if (!item) return;

  const linked = Array.from(feed.children).find(turn => item.phrase && turn.dataset.phrase === item.phrase);
  detail.replaceChildren(element('p', item.message || (eventLabels[item.kind] + ' · ' + routeName(item))));
  if (item.kind === 'playback') {
    detail.append(element('p', [
      ['Queue', item.queue], ['Recognition', item.recognition],
      ['Translation', item.translation_time],
      [item.voice_provider && item.voice_provider !== 'local' ? 'Voice stream starts' : 'Voice', item.voice],
    ].filter(([, value]) => value != null).map(([label, value]) => label + ' ' + value.toFixed(2) + ' s').join(' · ')));
  }
  if (linked) {
    linked.classList.add('highlight');
    if (reveal) {
      const top = linked.getBoundingClientRect().top - feed.getBoundingClientRect().top;
      feed.scrollTop += top - 4;
    }
  } else if (item.phrase) {
    detail.append(element('p', 'The matching transcript line is outside this view. Open the full session to see earlier lines.'));
  }
  if (animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    detail.getAnimations().forEach(animation => animation.cancel());
    detail.animate([{opacity: .55}, {opacity: 1}], {duration: 180, easing: 'cubic-bezier(.23,1,.32,1)'});
  }
}

function render() {
  if (!initialized) {
    const settings = state.recent.find(item => item.task === 'session')?.settings || state.defaults;
    for (const [name, value] of Object.entries(settings)) {
      if (name === 'denoise') fields[name].checked = value;
      else if (name !== 'language' && name !== 'caller_language' && name !== 'voice_clone' && fields[name]) {
        fields[name].value = value;
      }
    }
    populateLanguageChoices(settings);
    renderClones(settings.voice_clone);
    initialized = true;
  }
  showHistory();
  renderSession();
  updateLanguageOptions();
  const report = state.report;
  const record = report?.session;
  const events = report?.events || [];
  const key = [record?.id, events.at(-1)?.id, events.length, byId('filter').value].join(':');
  if (key !== eventKey) {
    const atBottom = revealLatest || feed.scrollHeight - feed.clientHeight - feed.scrollTop < 12;
    revealLatest = false;
    renderTranscript(events, record, atBottom, feed.scrollTop);
    renderActivity(events);
    renderDetail(events);
    eventKey = key;
  }
  const live = record && record.id === state.active?.id && state.active.status === 'listening';
  const typing = live && state.active.input_mode === 'keyboard';
  byId('transcript-tag').textContent = typing ? 'Local mic paused' : live ? 'Live' :
    record ? 'Session #' + record.id : 'Latest session';
  byId('transcript-tag').dataset.tone = typing ? 'paused' : live ? 'live' : '';
  const exportLink = byId('export');
  exportLink.hidden = !record;
  if (record) exportLink.href = '/api/report?session=' + record.id;
  byId('phrase-count').textContent = report?.metrics.phrases ?? '—';
  byId('typed-count').textContent = report?.metrics.typed ?? '—';
  const delay = report?.metrics.median_delay;
  const metric = byId('delay');
  metric.textContent = delay == null ? '—' : delay.toFixed(1);
  if (delay != null) metric.append(element('span', ' s', 'unit'));
  byId('report-note').textContent = record?.task === 'check' ? 'Audio check · ' + record.status :
    record?.task === 'text' ? 'Typed transcript · saved locally' :
    record?.settings.mode === 'transcribe' ? 'Microphone transcription · No dubbing' :
    record ? report.metrics.dubbed + ' dubs played · Delay from input to playback' :
    'Start a session to see its report.';
  byId('full-log').hidden = !report?.truncated && !full;
  byId('full-log').textContent = full ? 'Show recent events' : 'Show full session';
}

async function refresh() {
  if (closed) return;
  const request = ++requestNumber;
  const query = new URLSearchParams();
  if (history.value) query.set('session', history.value);
  if (full) query.set('full', '1');
  try {
    const response = await fetch('/api/state?' + query);
    if (!response.ok) throw new Error();
    const next = await response.json();
    if (request !== requestNumber || closed) return;
    if (!connected) note('');
    connected = true;
    state = next;
    render();
  } catch {
    if (request !== requestNumber || closed) return;
    connected = false;
    note('Connection lost. Reopen the Pilingual launcher if the board does not reconnect.');
    renderSession();
  }
}

async function action(name, body = {}, fromComposer = false) {
  if (busy) return;
  busy = true;
  if (fromComposer) composerNote('');
  else note('');
  renderSession();
  try {
    const response = await fetch('/api/' + name, {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    if (name === 'quit') {
      closed = true;
      connected = false;
      note('Pilingual closed. You can close this tab.');
    } else if (result.session) {
      history.value = '';
      if (name !== 'text' || result.session !== state?.report?.session.id) {
        full = false;
        selectedEvent = undefined;
      }
      revealLatest = name === 'text';
    }
    return result;
  } catch (error) {
    if (fromComposer) composerNote(error.message);
    else note(error.message);
  } finally {
    await refresh();
    busy = false;
    renderSession();
  }
}

function startTask(task, mode = fields.mode.value) {
  if (!form.reportValidity()) return;
  const clone = mode === 'dub' ? fields.voice_clone.value : '';
  if (task === 'start' && clone && fields.voice_clone.selectedOptions[0]?.disabled) {
    note('Choose a ready voice clone or use the configured voice.');
    fields.voice_clone.focus();
    return;
  }
  return action(task, {
    mode, ...selectedLanguages(mode), model: fields.model.value,
    voice_provider: mode === 'dub' ? fields.voice_provider.value : 'local',
    voice_clone: clone,
    pause: fields.pause.valueAsNumber, seconds: fields.seconds.valueAsNumber, denoise: fields.denoise.checked,
  });
}

form.addEventListener('submit', event => event.preventDefault());
fields.mode.addEventListener('change', updateLanguageOptions);
fields.direction.addEventListener('change', () => {
  fields.speech_language.value = selectedLanguages().language;
  updateLanguageOptions();
});
fields.speech_language.addEventListener('change', updateLanguageOptions);
fields.voice_provider.addEventListener('change', () => {
  fields.voice_clone.value = '';
  updateLanguageOptions();
});
fields.voice_clone.addEventListener('change', () => renderClones());
byId('open-voice-clones').addEventListener('click', () => {
  const provider = fields.voice_provider.selectedOptions[0].textContent.trim();
  byId('clone-provider').textContent = 'Your sample will be uploaded to ' + provider + '.';
  if (!cloneBusy) byId('clone-message').textContent = '';
  cloneDialog.showModal();
});
byId('close-voice-clones').addEventListener('click', () => cloneDialog.close());
cloneForm.addEventListener('submit', event => {
  event.preventDefault();
  const {voice_name, sample, consent} = cloneForm.elements;
  const file = sample.files[0];
  const format = file?.name.match(/\.(mp3|wav|m4a)$/i)?.[0].toLowerCase();
  if (!format || !file.size || file.size > 10 * 1024 * 1024) {
    byId('clone-message').textContent = 'Choose an MP3, WAV, or M4A file up to 10 MB.';
    sample.focus();
    return;
  }
  const query = new URLSearchParams({
    provider: fields.voice_provider.value, name: voice_name.value.trim(),
    format, consent: consent.checked ? 'yes' : '',
  });
  cloneAction('?' + query, {
    headers: {'Content-Type': 'application/octet-stream'}, body: file,
  }, 'Uploading audio and creating your clone…', clone => {
    cloneForm.reset();
    byId('clone-message').textContent = clone.name + ' · ' + cloneStatus[clone.status];
    if (clone.status === 'ready' && fields.voice_provider.value === clone.provider) renderClones(clone.id);
    if (cloneDialog.open) byId('clone-message').focus();
  });
});
async function chooseInput(mode) {
  const active = state?.active;
  if (active) {
    if (active.input_mode === mode) {
      if (mode === 'keyboard') draft.focus();
      return;
    }
    if (!await action('input', {session: active.id, mode}, true)) return;
  }
  idleInput = mode;
  composerNote('');
  renderComposer();
  if (mode === 'keyboard') draft.focus();
  else if (!active) byId('start-mic').focus();
  else byId('input-mic').focus();
}
byId('input-keyboard').addEventListener('click', () => chooseInput('keyboard'));
byId('input-mic').addEventListener('click', () => chooseInput('mic'));
byId('start-mic').addEventListener('click', async () => {
  if (await startTask('start', 'transcribe')) {
    fields.mode.value = 'transcribe';
    updateLanguageOptions();
  }
});
draft.addEventListener('input', renderComposer);
draft.addEventListener('keydown', event => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
    event.preventDefault();
    if (!byId('add-entry').disabled) composer.requestSubmit();
  }
});
composer.addEventListener('submit', async event => {
  event.preventDefault();
  if (byId('add-entry').disabled) return;
  const sendingReply = byId('add-entry-label').textContent === 'Send reply';
  if (await action('text', {
    text: draft.value, language: selectedLanguages().language, session: state?.active?.id ?? null,
  }, true)) {
    draft.value = '';
    composerNote(sendingReply ? 'Reply queued for the caller.' : 'Entry added to the transcript.');
    renderComposer();
  }
  if (!draft.disabled) draft.focus({preventScroll: true});
});
byId('resize-input').addEventListener('click', event => {
  const toggle = event.currentTarget;
  const expanded = toggle.getAttribute('aria-pressed') !== 'true';
  toggle.setAttribute('aria-pressed', String(expanded));
  const label = expanded ? 'Compact text input' : 'Expand text input';
  toggle.setAttribute('aria-label', label);
  toggle.title = label;
  draft.style.removeProperty('height');
  draft.rows = expanded ? 6 : 2;
});
function markSection() {
  for (const link of document.querySelectorAll('nav a')) {
    if (link.hash === (location.hash || '#board')) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
}
addEventListener('hashchange', markSection);
markSection();
byId('start').addEventListener('click', () => startTask('start'));
byId('check').addEventListener('click', () => startTask('check'));
byId('stop').addEventListener('click', () => action('stop'));
byId('quit').addEventListener('click', () => action('quit'));
byId('jump-latest').addEventListener('click', () => { feed.scrollTop = feed.scrollHeight; });
new ResizeObserver(updateJumpLatest).observe(feed);
byId('full-log').addEventListener('click', () => { full = !full; refresh(); });
history.addEventListener('change', () => {
  composerNote('');
  renderComposer();
  full = false;
  selectedEvent = undefined;
  feed.scrollTop = feed.scrollHeight;
  activity.scrollTop = 0;
  refresh();
});
byId('filter').addEventListener('change', () => { if (state) render(); });
activity.addEventListener('click', event => {
  const row = event.target.closest('.event');
  if (!row || !state.report) return;
  const id = Number(row.dataset.eventId);
  selectedEvent = selectedEvent === id ? undefined : id;
  renderDetail(state.report.events, true, event.detail > 0);
});
refresh();
setInterval(refresh, 800);

