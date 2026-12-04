'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const REASONS = {
    spam: 'Spam or advertising',
    abuse: 'Abuse or harassment',
    nudity: 'Sexual or nude content',
    scam: 'Scam or asking for money',
    minor: 'Seems under 18',
  };

  async function call(path, body) {
    const res = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  const when = (ms) => (ms ? new Date(ms).toLocaleString() : 'never');

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    Object.assign(node, props);
    node.append(...children);
    return node;
  }

  function button(label, onClick, className = '') {
    const b = el('button', { type: 'button', textContent: label, className });
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await onClick();
      } catch (err) {
        alert(err.message);
      } finally {
        b.disabled = false;
      }
    });
    return b;
  }

  async function loadStats() {
    const s = await call('/admin/api/stats');
    $('stats').textContent = `${s.online} online, ${s.users} users, ${s.openReports} open reports, ${s.banned} banned`;
  }

  async function loadReports() {
    const { reports } = await call(`/admin/api/reports?status=${$('report-status').value}`);
    const box = $('reports');
    box.textContent = '';
    if (!reports.length) box.append(el('p', { className: 'empty', textContent: 'No reports here.' }));
    for (const r of reports) {
      const act = (action, hours) => async () => {
        await call(`/admin/api/reports/${r.id}`, { action, hours });
        await refresh();
      };
      const title = el('h3', {}, `${r.reported.name || 'deleted user'} `);
      if (r.reported.banned) title.append(el('span', { className: 'tag', textContent: 'banned' }));
      const item = el(
        'div',
        { className: 'item' },
        title,
        el('p', { textContent: `Reason: ${REASONS[r.reason] || r.reason}` }),
        el('p', { textContent: r.details ? `Details: ${r.details}` : 'No details given.' }),
        el('p', { textContent: `Reported by ${r.reporter.name || 'deleted user'} on ${when(r.createdAt)}. Status: ${r.status}` })
      );
      if (r.status === 'open') {
        item.append(
          el(
            'div',
            { className: 'actions' },
            button('Dismiss', act('dismiss')),
            button('Ban 24 hours', act('ban', 24), 'danger'),
            button('Ban 7 days', act('ban', 24 * 7), 'danger'),
            button('Ban forever', act('permaban'), 'danger')
          )
        );
      }
      box.append(item);
    }
  }

  async function loadUsers() {
    const q = encodeURIComponent($('user-q').value.trim());
    const { users } = await call(`/admin/api/users?q=${q}`);
    const box = $('users');
    box.textContent = '';
    if (!users.length) box.append(el('p', { className: 'empty', textContent: 'No users found.' }));
    for (const u of users) {
      const act = (action, hours) => async () => {
        await call(`/admin/api/users/${u.id}`, { action, hours });
        await loadUsers();
        await loadStats();
      };
      const title = el('h3', {}, `${u.username} `);
      if (u.banned) title.append(el('span', { className: 'tag', textContent: u.permanent ? 'banned forever' : `banned until ${when(u.bannedUntil)}` }));
      const item = el(
        'div',
        { className: 'item' },
        title,
        el('p', { textContent: `${u.gender}, ${u.language}. Joined ${when(u.createdAt)}. Last seen ${when(u.lastSeen)}.` })
      );
      const actions = el('div', { className: 'actions' });
      if (u.banned) actions.append(button('Remove ban', act('unban')));
      else
        actions.append(
          button('Ban 24 hours', act('ban', 24), 'danger'),
          button('Ban 7 days', act('ban', 24 * 7), 'danger'),
          button('Ban forever', act('permaban'), 'danger')
        );
      item.append(actions);
      box.append(item);
    }
  }

  async function refresh() {
    await Promise.all([loadStats(), loadReports()]);
  }

  for (const tab of document.querySelectorAll('[data-tab]')) {
    tab.addEventListener('click', () => {
      for (const t of document.querySelectorAll('[data-tab]')) t.setAttribute('aria-selected', String(t === tab));
      $('tab-reports').hidden = tab.dataset.tab !== 'reports';
      $('tab-users').hidden = tab.dataset.tab !== 'users';
      if (tab.dataset.tab === 'users') loadUsers().catch((e) => alert(e.message));
    });
  }
  $('report-status').addEventListener('change', () => loadReports().catch((e) => alert(e.message)));
  $('reload-reports').addEventListener('click', () => refresh().catch((e) => alert(e.message)));
  $('user-search').addEventListener('submit', (e) => {
    e.preventDefault();
    loadUsers().catch((err) => alert(err.message));
  });

  refresh().catch((e) => ($('stats').textContent = e.message));
})();
