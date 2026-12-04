'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const views = ['loading', 'auth', 'lobby', 'chat', 'banned'];

  const state = {
    options: null,
    user: null,
    socket: null,
    stage: 'idle', // idle | searching | chatting | ended
    prefs: { wantGender: 'any', wantLanguage: 'any' },
    typingTimer: null,
    lastTypingSent: 0,
  };

  // ---------- small helpers ----------

  function showView(name) {
    for (const v of views) $(`view-${v}`).hidden = v !== name;
    window.scrollTo(0, 0);
  }

  let toastTimer;
  function toast(message) {
    const el = $('toast');
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  async function api(path, body) {
    const res = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
    });
    let data = {};
    try {
      data = await res.json();
    } catch {
      /* empty body */
    }
    return { status: res.status, ok: res.ok, data };
  }

  function store(key, value) {
    try {
      if (value === undefined) return JSON.parse(localStorage.getItem(key));
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* storage can be blocked */
    }
    return null;
  }

  function fillSelect(select, items, { anyLabel } = {}) {
    select.textContent = '';
    if (anyLabel) select.append(new Option(anyLabel, 'any'));
    for (const item of items) select.append(new Option(item.label, item.id));
  }

  const labelOf = (list, id) => (list.find((x) => x.id === id) || { label: id }).label;

  function formatUntil(ms) {
    return new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  }

  function setBusy(form, busy) {
    for (const el of form.querySelectorAll('button[type="submit"]')) el.disabled = busy;
  }

  // ---------- auth screens ----------

  function showAuthForm(which) {
    const forms = { signup: 'form-signup', login: 'form-login', recover: 'form-recover' };
    for (const [key, id] of Object.entries(forms)) $(id).hidden = key !== which;
    const tabs = $('tab-signup').parentElement;
    tabs.hidden = which === 'recover';
    $('tab-signup').setAttribute('aria-selected', String(which === 'signup'));
    $('tab-login').setAttribute('aria-selected', String(which === 'login'));
  }

  function buildSignupGender() {
    const wrap = $('su-gender');
    wrap.textContent = '';
    for (const g of state.options.genders) {
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'su-gender';
      input.id = `sg-${g.id}`;
      input.value = g.id;
      const label = document.createElement('label');
      label.htmlFor = input.id;
      label.textContent = g.label;
      wrap.append(input, label);
    }
  }

  function setDobLimits() {
    const input = $('su-dob');
    const now = new Date();
    const max = new Date(Date.UTC(now.getUTCFullYear() - state.options.minAge, now.getUTCMonth(), now.getUTCDate()));
    input.max = max.toISOString().slice(0, 10);
    input.min = '1920-01-01';
  }

  let recoveryResolve = null;
  function showRecoveryCode(code) {
    $('recovery-code').textContent = code;
    $('saved-code').checked = false;
    $('recovery-done').disabled = true;
    $('modal-recovery').hidden = false;
    return new Promise((resolve) => {
      recoveryResolve = resolve;
    });
  }

  async function onSignup(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const error = $('su-error');
    error.textContent = '';
    const gender = form.querySelector('input[name="su-gender"]:checked');
    if (!gender) {
      error.textContent = 'Choose your gender.';
      return;
    }
    setBusy(form, true);
    const { ok, data } = await api('/api/signup', {
      username: $('su-username').value,
      password: $('su-password').value,
      gender: gender.value,
      language: $('su-language').value,
      dob: $('su-dob').value,
      confirm18: $('su-18').checked,
      acceptTerms: $('su-terms').checked,
    });
    setBusy(form, false);
    if (!ok) {
      error.textContent = data.error || 'Could not create your account.';
      return;
    }
    $('su-password').value = '';
    state.user = data.user;
    await showRecoveryCode(data.recoveryCode);
    enterLobby();
  }

  async function onLogin(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const error = $('li-error');
    error.textContent = '';
    setBusy(form, true);
    const { ok, status, data } = await api('/api/login', {
      username: $('li-username').value,
      password: $('li-password').value,
    });
    setBusy(form, false);
    if (status === 403 && data.error === 'banned') return showBanned(data.message, data.until);
    if (!ok) {
      error.textContent = data.error || 'Could not sign in.';
      return;
    }
    $('li-password').value = '';
    state.user = data.user;
    enterLobby();
  }

  async function onRecover(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const error = $('rc-error');
    error.textContent = '';
    setBusy(form, true);
    const { ok, status, data } = await api('/api/recover', {
      username: $('rc-username').value,
      recoveryCode: $('rc-code').value,
      newPassword: $('rc-password').value,
    });
    setBusy(form, false);
    if (status === 403 && data.error === 'banned') return showBanned(data.message, data.until);
    if (!ok) {
      error.textContent = data.error || 'Could not reset your password.';
      return;
    }
    $('rc-password').value = '';
    $('rc-code').value = '';
    state.user = data.user;
    toast('Password changed. Here is your new recovery code.');
    await showRecoveryCode(data.recoveryCode);
    enterLobby();
  }

  async function logout() {
    leaveChatQuietly();
    if (state.socket) {
      state.socket.disconnect();
      state.socket = null;
    }
    await api('/api/logout', {});
    state.user = null;
    showAuthForm('login');
    showView('auth');
  }

  function showBanned(message, until) {
    if (state.socket) {
      state.socket.disconnect();
      state.socket = null;
    }
    $('banned-text').textContent = until
      ? `${message} You can come back after ${formatUntil(until)}.`
      : message || 'This account is not allowed to use Social Island.';
    showView('banned');
  }

  // ---------- lobby ----------

  function updateOnline(count) {
    const text = `${count} ${count === 1 ? 'person' : 'people'} online`;
    $('online-lobby').textContent = text;
  }

  function enterLobby() {
    state.stage = 'idle';
    $('hello').textContent = `Hi, ${state.user.username}`;
    const saved = store('si_prefs');
    if (saved) state.prefs = { ...state.prefs, ...saved };
    const radio = document.querySelector(`input[name="want-gender"][value="${state.prefs.wantGender}"]`);
    if (radio) radio.checked = true;
    $('want-language').value = state.prefs.wantLanguage;
    if ($('want-language').value !== state.prefs.wantLanguage) $('want-language').value = 'any';
    connectSocket();
    showView('lobby');
  }

  function readPrefs() {
    const gender = document.querySelector('input[name="want-gender"]:checked');
    state.prefs = {
      wantGender: gender ? gender.value : 'any',
      wantLanguage: $('want-language').value || 'any',
    };
    store('si_prefs', state.prefs);
  }

  // ---------- realtime ----------

  function connectSocket() {
    if (state.socket) return;
    const socket = io({ transports: ['websocket', 'polling'] });
    state.socket = socket;

    socket.on('online', ({ count }) => updateOnline(count));

    socket.on('queued', () => {
      setStage('searching');
    });

    socket.on('matched', ({ partner }) => {
      clearMessages();
      setStage('chatting');
      const gender = labelOf(state.options.genders, partner.gender);
      const language = labelOf(state.options.languages, partner.language);
      $('partner-title').textContent = 'Stranger';
      $('partner-status').textContent = `${gender}, speaks ${language}`;
      addNote('You are connected. Say hi!');
      $('msg-input').focus();
    });

    socket.on('message', ({ text }) => {
      addBubble(text, false);
      $('partner-status').dataset.typing = '';
      showTyping(false);
    });

    socket.on('typing', ({ on }) => showTyping(on));

    socket.on('partner_left', () => {
      addNote('Your partner left the chat.');
      setStage('ended');
    });

    socket.on('idle', () => {
      if (state.stage === 'searching') setStage('idle');
    });

    socket.on('replaced', () => {
      toast('You opened Social Island in another tab. This one is now closed.');
      state.socket = null;
      leaveChatQuietly();
      showView('lobby');
    });

    socket.on('banned', (info) => showBanned(info.message, info.until));

    socket.on('connect_error', async (err) => {
      if (err && (err.message === 'unauthorized' || err.message === 'banned')) {
        socket.disconnect();
        state.socket = null;
        const me = await api('/api/me');
        if (me.status === 403) return showBanned(me.data.message, me.data.until);
        state.user = null;
        showAuthForm('login');
        showView('auth');
      }
    });

    socket.on('disconnect', (reason) => {
      if (reason === 'io client disconnect') return;
      if (state.stage === 'chatting' || state.stage === 'searching') {
        addNote('Connection lost. Reconnecting...', true);
        setStage('ended');
      }
    });

    socket.on('connect', () => {
      if (state.stage === 'ended' && $('view-chat').hidden === false) {
        // The server dropped our chat when the connection broke.
        toast('Back online.');
      }
    });
  }

  function emit(event, payload) {
    return new Promise((resolve) => {
      if (!state.socket || !state.socket.connected) {
        resolve({ ok: false, error: 'You are offline. Check your internet and try again.' });
        return;
      }
      state.socket.timeout(8000).emit(event, payload, (err, res) => {
        resolve(err ? { ok: false, error: 'No answer from the server. Try again.' } : res || { ok: true });
      });
    });
  }

  // ---------- chat view ----------

  function setStage(stage) {
    state.stage = stage;
    const root = document.querySelector('.chat-view');
    root.dataset.state = stage;
    const chatting = stage === 'chatting';
    const searching = stage === 'searching';
    const ended = stage === 'ended';

    $('searching').hidden = !searching;
    $('messages').hidden = searching;
    $('composer').hidden = !chatting;
    $('ended-bar').hidden = !ended;
    $('skip-btn').hidden = !chatting;
    $('block-btn').hidden = !(chatting || ended);
    $('report-btn').hidden = !(chatting || ended);
    $('leave-btn').hidden = false;

    if (searching) {
      $('partner-title').textContent = 'Looking for someone';
      $('partner-status').textContent = '';
    }
    if (ended) {
      $('partner-title').textContent = 'Chat ended';
      $('partner-status').textContent = 'You can still report for 5 minutes.';
    }
    if (stage === 'idle') showView('lobby');
    else showView('chat');
    if (chatting) scrollDown();
  }

  function clearMessages() {
    $('messages').textContent = '';
  }

  function scrollDown() {
    const box = $('messages');
    box.scrollTop = box.scrollHeight;
  }

  function addBubble(text, mine) {
    const el = document.createElement('div');
    el.className = `bubble ${mine ? 'mine' : 'theirs'}`;
    el.textContent = text;
    $('messages').append(el);
    scrollDown();
  }

  function addNote(text, warn = false) {
    const el = document.createElement('div');
    el.className = `note${warn ? ' warn' : ''}`;
    el.textContent = text;
    $('messages').append(el);
    scrollDown();
  }

  function showTyping(on) {
    const el = $('partner-status');
    if (state.stage !== 'chatting') return;
    clearTimeout(state.typingTimer);
    if (on) {
      el.dataset.base = el.dataset.base || el.textContent;
      el.textContent = 'Typing...';
      state.typingTimer = setTimeout(() => showTyping(false), 4000);
    } else if (el.dataset.base) {
      el.textContent = el.dataset.base;
    }
  }

  async function startSearch() {
    readPrefs();
    clearMessages();
    $('partner-status').dataset.base = '';
    setStage('searching');
    const res = await emit('find', state.prefs);
    if (!res.ok) {
      toast(res.error);
      setStage('idle');
    }
  }

  function leaveChatQuietly() {
    if (state.socket && state.socket.connected) state.socket.emit('leave');
    state.stage = 'idle';
  }

  async function leaveChat() {
    await emit('leave');
    setStage('idle');
  }

  async function sendMessage() {
    const input = $('msg-input');
    const text = input.value.trim();
    if (!text || state.stage !== 'chatting') return;
    input.value = '';
    autosize();
    const res = await emit('message', { text });
    if (res.ok) {
      addBubble(res.text, true);
    } else {
      input.value = text;
      autosize();
      toast(res.error || 'Message not sent.');
    }
  }

  function autosize() {
    const el = $('msg-input');
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }

  function onTyping() {
    autosize();
    const now = Date.now();
    if (now - state.lastTypingSent > 2000 && state.socket && state.socket.connected) {
      state.lastTypingSent = now;
      state.socket.emit('typing', { on: true });
    }
  }

  // ---------- report / block ----------

  function openReport() {
    $('report-error').textContent = '';
    $('report-details').value = '';
    const wrap = $('report-reasons');
    wrap.textContent = '';
    for (const reason of state.options.reportReasons) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'report-reason';
      input.value = reason.id;
      const span = document.createElement('span');
      span.textContent = reason.label;
      label.append(input, span);
      wrap.append(label);
    }
    $('modal-report').hidden = false;
  }

  async function submitReport(event) {
    event.preventDefault();
    const picked = document.querySelector('input[name="report-reason"]:checked');
    if (!picked) {
      $('report-error').textContent = 'Choose a reason.';
      return;
    }
    const res = await emit('report', { reason: picked.value, details: $('report-details').value });
    if (!res.ok) {
      $('report-error').textContent = res.error || 'Could not send the report.';
      return;
    }
    $('modal-report').hidden = true;
    toast('Report sent. Thank you for keeping Social Island safe.');
    setStage('idle');
  }

  async function blockPartner() {
    const res = await emit('block');
    if (!res.ok) return toast(res.error);
    toast('Blocked. You will not be matched with them again.');
    setStage('idle');
  }

  // ---------- wiring ----------

  function wire() {
    $('tab-signup').addEventListener('click', () => showAuthForm('signup'));
    $('tab-login').addEventListener('click', () => showAuthForm('login'));
    $('show-recover').addEventListener('click', () => showAuthForm('recover'));
    $('back-to-login').addEventListener('click', () => showAuthForm('login'));
    $('form-signup').addEventListener('submit', onSignup);
    $('form-login').addEventListener('submit', onLogin);
    $('form-recover').addEventListener('submit', onRecover);

    $('copy-code').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText($('recovery-code').textContent);
        toast('Recovery code copied.');
      } catch {
        toast('Could not copy. Select the code and copy it by hand.');
      }
    });
    $('saved-code').addEventListener('change', (e) => {
      $('recovery-done').disabled = !e.target.checked;
    });
    $('recovery-done').addEventListener('click', () => {
      $('modal-recovery').hidden = true;
      if (recoveryResolve) recoveryResolve();
      recoveryResolve = null;
    });

    $('logout-btn').addEventListener('click', logout);
    $('start-btn').addEventListener('click', startSearch);
    $('again-btn').addEventListener('click', startSearch);
    $('home-btn').addEventListener('click', () => setStage('idle'));
    $('cancel-btn').addEventListener('click', async () => {
      await emit('cancel');
      setStage('idle');
    });
    $('leave-btn').addEventListener('click', leaveChat);
    $('skip-btn').addEventListener('click', startSearch);
    $('report-btn').addEventListener('click', openReport);
    $('block-btn').addEventListener('click', blockPartner);
    $('report-cancel').addEventListener('click', () => ($('modal-report').hidden = true));
    $('report-form').addEventListener('submit', submitReport);
    $('modal-report').addEventListener('click', (e) => {
      if (e.target === $('modal-report')) $('modal-report').hidden = true;
    });

    $('composer').addEventListener('submit', (e) => {
      e.preventDefault();
      sendMessage();
    });
    $('msg-input').addEventListener('input', onTyping);
    $('msg-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendMessage();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') $('modal-report').hidden = true;
    });
  }

  // ---------- boot ----------

  async function boot() {
    wire();
    const opts = await api('/api/options');
    if (!opts.ok) {
      $('view-loading').textContent = 'Could not load Social Island. Refresh the page.';
      return;
    }
    state.options = opts.data;
    buildSignupGender();
    setDobLimits();
    fillSelect($('su-language'), state.options.languages);
    fillSelect($('want-language'), state.options.languages, { anyLabel: 'Any language' });

    const me = await api('/api/me');
    if (me.status === 403) return showBanned(me.data.message, me.data.until);
    if (me.ok) {
      state.user = me.data.user;
      return enterLobby();
    }
    showAuthForm('signup');
    showView('auth');
  }

  boot();
})();
