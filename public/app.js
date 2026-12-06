(() => {
  'use strict';

  /* No secrets live in this file. The dashboard key is typed into the sign-in form,
     exchanged for an HttpOnly session cookie, and never stored by this script. */

  const POLL_MS = 2000;
  const DEFAULT_CENTER = [17.385, 78.4867]; // Hyderabad
  const DEFAULT_ZOOM = 11;
  const TONES = ['tone-a', 'tone-b', 'tone-c'];

  const $ = (sel) => document.querySelector(sel);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  const app = {
    nodes: [],
    limits: { messageMaxBytes: 120, onlineTimeoutSec: 120, queueTtlSec: 3600 },
    selected: null,
    cards: new Map(),
    markers: new Map(),
    didFit: false,
    pollTimer: null,
    polling: false,
  };

  /* ---------------- map ---------------- */

  const map = L.map('map', { zoomControl: true }).setView(DEFAULT_CENTER, DEFAULT_ZOOM);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
  }).addTo(map);

  function pinIcon(node, index) {
    const cls = `pin ${TONES[index % TONES.length]}${node.online ? '' : ' offline'}`;
    return L.divIcon({
      className: '',
      html: `<div class="${cls}">${node.nodeId.replace(/[^A-Za-z0-9_-]/g, '')}</div>`,
      iconSize: [36, 36],
      iconAnchor: [18, 18],
    });
  }

  function updateMarker(node, index) {
    const pos = node.position;
    let marker = app.markers.get(node.nodeId);
    if (!pos) {
      if (marker) {
        marker.remove();
        app.markers.delete(node.nodeId);
      }
      return;
    }
    const latlng = [pos.lat, pos.lon];
    if (!marker) {
      marker = L.marker(latlng, { icon: pinIcon(node, index), title: node.label, keyboard: true }).addTo(map);
      marker.on('click', () => selectNode(node.nodeId));
      marker._online = node.online;
      app.markers.set(node.nodeId, marker);
    } else {
      marker.setLatLng(latlng);
      if (marker._online !== node.online) {
        marker.setIcon(pinIcon(node, index));
        marker._online = node.online;
      }
    }
  }

  function fitAll() {
    const pts = [...app.markers.values()].map((m) => m.getLatLng());
    if (pts.length === 0) map.setView(DEFAULT_CENTER, DEFAULT_ZOOM);
    else if (pts.length === 1) map.setView(pts[0], 15);
    else map.fitBounds(L.latLngBounds(pts), { padding: [60, 60], maxZoom: 16 });
  }

  $('#btnFit').addEventListener('click', fitAll);

  /* ---------------- formatting ---------------- */

  function ago(iso) {
    if (!iso) return 'never';
    const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
    if (s < 5) return 'just now';
    if (s < 60) return `${s} s ago`;
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return `${Math.floor(s / 86400)} d ago`;
  }
  const stamp = (n, iso) => {
    n.dataset.ts = iso || '';
    n.textContent = ago(iso);
    if (iso) n.title = new Date(iso).toLocaleString();
  };
  const fmt = (v, digits, unit) => (v == null ? 'no data' : `${v.toFixed(digits)}${unit ? ' ' + unit : ''}`);

  // Re-render relative times once a second without touching the server.
  setInterval(() => {
    document.querySelectorAll('[data-ts]').forEach((n) => {
      if (n.dataset.ts) n.textContent = n.dataset.prefix ? n.dataset.prefix + ago(n.dataset.ts) : ago(n.dataset.ts);
    });
  }, 1000);

  /* ---------------- API ---------------- */

  class AuthError extends Error {}

  async function api(path, options = {}) {
    const init = { credentials: 'same-origin', ...options };
    if (options.body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(options.body);
    }
    const res = await fetch(path, init);
    if (res.status === 401) {
      showLogin();
      throw new AuthError('Not signed in');
    }
    let data = {};
    try { data = await res.json(); } catch { /* empty body */ }
    if (!res.ok) {
      const err = new Error(data.message || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  /* ---------------- status chips ---------------- */

  function setChip(id, state, text) {
    const chip = $(id);
    chip.dataset.state = state;
    chip.querySelector('em').textContent = text;
  }

  function renderStation(station) {
    if (station.online) setChip('#chipStation', 'ok', `online, seen ${ago(station.lastSeen)}`);
    else if (station.lastSeen) setChip('#chipStation', 'bad', `offline, last seen ${ago(station.lastSeen)}`);
    else setChip('#chipStation', 'bad', 'has not connected yet');
  }

  /* ---------------- node cards ---------------- */

  function buildCard(node, index) {
    const card = el('article', `card ${TONES[index % TONES.length]}`);
    card.dataset.node = node.nodeId;

    const head = el('div', 'card-head');
    head.append(el('h3', '', node.label));
    const state = el('span', 'state', 'Offline');
    const locate = el('button', 'locate', 'Locate');
    locate.type = 'button';
    locate.addEventListener('click', () => {
      selectNode(node.nodeId);
      const m = app.markers.get(node.nodeId);
      if (m) map.flyTo(m.getLatLng(), Math.max(map.getZoom(), 15));
    });
    head.append(state, locate);

    const seen = el('p', 'seen');
    const seenText = el('span');
    seenText.dataset.prefix = 'Last contact ';
    seen.append(seenText);

    const stats = el('dl', 'stats');
    const field = (label, cls) => {
      const wrap = el('div', cls || '');
      const dt = el('dt', '', label);
      const dd = el('dd');
      wrap.append(dt, dd);
      stats.append(wrap);
      return dd;
    };
    const coords = field('Coordinates', 'wide');
    coords.className = 'coords';
    const sats = field('Satellites');
    const alt = field('Altitude');
    const spd = field('Speed');
    const battWrap = field('Battery');
    battWrap.className = 'batt';
    const track = el('div', 'batt-track');
    const fill = el('div', 'batt-fill');
    track.append(fill);
    const battText = el('span');
    battWrap.append(track, battText);

    card.append(head, seen, stats);
    app.cards.set(node.nodeId, { card, state, locate, seenText, coords, sats, alt, spd, fill, battText });
    return card;
  }

  function renderNode(node) {
    const c = app.cards.get(node.nodeId);
    c.state.textContent = node.online ? 'Online' : 'Offline';
    c.state.className = `state ${node.online ? 'on' : 'off'}`;
    if (node.lastSeen) {
      c.seenText.dataset.ts = node.lastSeen;
      c.seenText.textContent = 'Last contact ' + ago(node.lastSeen);
      c.seenText.title = new Date(node.lastSeen).toLocaleString();
    } else {
      c.seenText.dataset.ts = '';
      c.seenText.textContent = 'No contact yet';
    }
    const p = node.position;
    c.coords.textContent = p ? `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}` : 'No GPS fix yet';
    c.coords.title = p && p.fixAt ? 'Position from ' + new Date(p.fixAt).toLocaleString() : '';
    c.sats.textContent = node.satellites == null ? 'no data' : String(node.satellites);
    c.alt.textContent = p ? fmt(p.altitude, 1, 'm') : 'no data';
    c.spd.textContent = p ? fmt(p.speed, 1, 'km/h') : 'no data';
    const b = node.battery;
    c.fill.style.width = b == null ? '0' : `${b}%`;
    c.fill.className = 'batt-fill' + (b != null && b < 15 ? ' low' : b != null && b < 40 ? ' mid' : '');
    c.battText.textContent = b == null ? 'no data' : `${b}%`;
    c.locate.disabled = !p;
    c.card.classList.toggle('selected', app.selected === node.nodeId);
  }

  /* ---------------- composer ---------------- */

  function buildPicker() {
    const pick = $('#nodePick');
    pick.replaceChildren();
    app.nodes.forEach((n) => {
      const b = el('button', '', n.label.replace('NODE ', 'Node '));
      b.type = 'button';
      b.dataset.node = n.nodeId;
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', () => selectNode(n.nodeId));
      pick.append(b);
    });
  }

  function selectNode(nodeId) {
    app.selected = nodeId;
    document.querySelectorAll('#nodePick button').forEach((b) =>
      b.setAttribute('aria-pressed', String(b.dataset.node === nodeId))
    );
    app.cards.forEach((c, id) => c.card.classList.toggle('selected', id === nodeId));
    updateHint();
  }

  function updateHint() {
    const hint = $('#sendHint');
    const n = app.nodes.find((x) => x.nodeId === app.selected);
    if (n && !n.online) {
      hint.textContent = n.lastSeen
        ? `${n.label} last reported ${ago(n.lastSeen)}. The message may not be delivered if it is out of range.`
        : `${n.label} has not reported yet. The message may not be delivered.`;
      hint.hidden = false;
    } else {
      hint.hidden = true;
    }
  }

  const textarea = $('#msgText');
  const encoder = new TextEncoder();
  function updateCount() {
    const bytes = encoder.encode(textarea.value.trim()).length;
    const max = app.limits.messageMaxBytes;
    const c = $('#msgCount');
    c.textContent = `${bytes} / ${max} bytes`;
    c.classList.toggle('over', bytes > max);
    $('#btnSend').disabled = bytes === 0 || bytes > max || !app.selected;
  }
  textarea.addEventListener('input', updateCount);
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('#composer').requestSubmit();
  });

  $('#composer').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#sendError');
    err.hidden = true;
    const btn = $('#btnSend');
    btn.disabled = true;
    try {
      await api('/api/messages', { method: 'POST', body: { nodeId: app.selected, text: textarea.value } });
      textarea.value = '';
      await refreshMessages();
    } catch (ex) {
      if (!(ex instanceof AuthError)) {
        err.textContent = ex.message;
        err.hidden = false;
      }
    } finally {
      updateCount();
    }
  });

  /* ---------------- history ---------------- */

  function renderHistory(messages) {
    const list = $('#history');
    list.replaceChildren();
    $('#historyEmpty').hidden = messages.length > 0;
    for (const m of messages) {
      const li = el('li', `msg ${m.direction === 'IN' ? 'in' : 'out'}`);
      const top = el('div', 'msg-top');
      const who = m.direction === 'IN' ? `From node ${m.nodeId}` : `To node ${m.nodeId}`;
      const when = el('span', 'when');
      when.dataset.ts = m.createdAt;
      when.textContent = ago(m.createdAt);
      when.title = new Date(m.createdAt).toLocaleString();
      top.append(el('span', '', who), el('span', `pill ${m.status}`, labelFor(m.status)), when);
      li.append(top, el('div', 'msg-text', m.text));
      if (m.status === 'FAILED' && m.error) li.append(el('div', 'msg-err', m.error));
      list.append(li);
    }
  }
  const labelFor = (s) => ({ QUEUED: 'Queued', SENT: 'Sent', DELIVERED: 'Delivered', FAILED: 'Failed', REPLY: 'Reply' }[s] || s);

  async function refreshMessages() {
    const data = await api('/api/messages?limit=60');
    renderHistory(data.messages);
  }

  /* ---------------- polling ---------------- */

  async function poll() {
    if (app.polling) return;
    app.polling = true;
    try {
      const [state, msgs] = await Promise.all([api('/api/state'), api('/api/messages?limit=60')]);
      app.limits = state.limits;

      const first = app.nodes.length === 0;
      app.nodes = state.nodes;
      if (first) {
        const wrap = $('#nodes');
        state.nodes.forEach((n, i) => wrap.append(buildCard(n, i)));
        buildPicker();
        selectNode(state.nodes[0].nodeId);
      }
      state.nodes.forEach((n, i) => {
        renderNode(n);
        updateMarker(n, i);
      });
      if (!app.didFit && app.markers.size > 0) {
        fitAll();
        app.didFit = true;
      }
      $('#mapNote').hidden = app.markers.size > 0;
      renderStation(state.station);
      renderHistory(msgs.messages);
      updateHint();
      updateCount();
      setChip('#chipServer', 'ok', 'connected');
    } catch (ex) {
      if (ex instanceof AuthError) {
        stopPolling();
        return;
      }
      setChip('#chipServer', 'bad', 'unreachable, retrying');
    } finally {
      app.polling = false;
    }
  }

  function startPolling() {
    stopPolling();
    poll();
    app.pollTimer = setInterval(() => {
      if (!document.hidden) poll();
    }, POLL_MS);
  }
  function stopPolling() {
    clearInterval(app.pollTimer);
    app.pollTimer = null;
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && app.pollTimer) poll();
  });

  /* ---------------- sign in / out ---------------- */

  function showLogin() {
    $('#login').hidden = false;
    $('#btnLogout').hidden = true;
    setChip('#chipServer', 'unknown', 'sign in required');
    setTimeout(() => $('#loginKey').focus(), 0);
  }

  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#loginError');
    err.hidden = true;
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: $('#loginKey').value }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'Sign in failed.');
      $('#loginKey').value = '';
      $('#login').hidden = true;
      $('#btnLogout').hidden = false;
      startPolling();
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    }
  });

  $('#btnLogout').addEventListener('click', async () => {
    stopPolling();
    await fetch('/api/logout', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
    showLogin();
  });

  /* ---------------- start ---------------- */

  $('#btnLogout').hidden = false;
  startPolling();
})();
