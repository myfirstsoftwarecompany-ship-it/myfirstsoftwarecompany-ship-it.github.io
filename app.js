/* Album Reviews - phone app. Talks to the Google Sheet through its Apps Script web app. */
'use strict';

const APP_VERSION = '7.0.0';
const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sortKey = s => s.toLowerCase().replace(/^the\s+/, '');
const fmtN = n => n.toLocaleString();

/* thumbs: the sheet still stores 0 / 0.5 / 1, the app only ever shows thumbs */
const THUMB_PATH = 'M1 21h4V9H1v12zm22-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z';
const THUMBS = [
  { v: 0, cls: 'dn', color: '#e53935', name: 'Thumbs down' },
  { v: 0.5, cls: 'sd', color: '#fdd835', name: 'Sideways thumb' },
  { v: 1, cls: 'up', color: '#43a047', name: 'Thumbs up' }
];
const thumb = (v, extra) => { const t = THUMBS.find(x => x.v === v); return `<svg viewBox="0 0 24 24" class="th ${t.cls} ${extra || ''}" style="color:${t.color}" aria-hidden="true"><path d="${THUMB_PATH}"/></svg>`; };
const thumbName = v => (THUMBS.find(x => x.v === v) || {}).name || 'No score';
function thumbCounts(a, idx) {
  const c = { 0: 0, 0.5: 0, 1: 0 }, tr = S.tracks[a.id] || [];
  (idx ? idx.map(i => tr[i]) : tr).forEach(t => { if (t && t.score !== '') c[t.score]++; });
  return c;
}
const countsHtml = (a, idx) => { const c = thumbCounts(a, idx); return `<span class="counts">${[1, 0.5, 0].map(v => `<span>${thumb(v)}${c[v]}</span>`).join('')}</span>`; };

/* ================================================================ local storage */

const LS = {
  get(k, d) { try { const v = localStorage.getItem('ar.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('ar.' + k, JSON.stringify(v)); } catch (e) {} }
};

const IDB = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((res, rej) => {
      const r = indexedDB.open('album-reviews', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => { this.db = r.result; res(this.db); };
      r.onerror = () => rej(r.error);
    });
  },
  async get(k) {
    const db = await this.open();
    return new Promise((res, rej) => { const q = db.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  },
  async set(k, v) {
    const db = await this.open();
    return new Promise((res, rej) => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = res; t.onerror = () => rej(t.error); });
  }
};

/* ================================================================ API */

const API = {
  conn() { return LS.get('conn', null); },
  async get(action, params = {}) {
    const c = this.conn(); if (!c) throw new Error('Not connected');
    const q = new URLSearchParams(Object.assign({ action, key: c.key }, params));
    return this.handle(await this.send(c.url + '?' + q.toString(), { redirect: 'follow' }));
  },
  async post(action, body) {
    const c = this.conn(); if (!c) throw new Error('Not connected');
    // text/plain keeps this a "simple" request, which Apps Script accepts cross-origin
    return this.handle(await this.send(c.url, { method: 'POST', redirect: 'follow', body: JSON.stringify(Object.assign({ action, key: c.key }, body)) }));
  },
  async send(url, opts) {
    try { return await fetch(url, opts); }
    catch (e) {
      if (!navigator.onLine) throw new Error('You\u2019re offline.');
      const dev = /\/dev(\?|$)/.test(url);
      throw new Error(dev
        ? 'This code points to the test (/dev) address. In the sheet, run Album Reviews > Connect phone app, paste the Web app URL ending in /exec, and use the new code.'
        : 'Couldn\u2019t reach your sheet. Check the web app\u2019s access is set to \u201cAnyone\u201d (Deploy > Manage deployments), then run Album Reviews > Connect phone app again and use the new code.');
    }
  },
  async handle(res) {
    if (!res.ok) throw new Error('Sheet replied ' + res.status);
    let j;
    try { j = await res.json(); } catch (e) { throw new Error('The sheet didn’t answer. Check the web app is deployed with access set to “Anyone”.'); }
    if (!j.ok) throw new Error(j.error || 'Something went wrong');
    return j;
  }
};

function parseCode(code) {
  code = String(code || '').trim().replace(/\s+/g, '');
  if (!code) throw new Error('Paste the connection code first.');
  let txt;
  try {
    const b = code.replace(/-/g, '+').replace(/_/g, '/');
    txt = atob(b + '==='.slice((b.length + 3) % 4));
  } catch (e) { throw new Error('That doesn’t look like a connection code.'); }
  const i = txt.lastIndexOf('|');
  const url = txt.slice(0, i), key = txt.slice(i + 1);
  if (!/^https:\/\/script\.google(usercontent)?\.com\//.test(url) || !key) throw new Error('That doesn’t look like a connection code.');
  return { url, key };
}

/* ================================================================ state */

const S = {
  albums: [], byRow: new Map(), tracks: {}, byBand: {}, at: 0,
  queue: LS.get('queue', []), history: LS.get('history', []),
  folder: LS.get('folder', 'All'), sort: LS.get('sort', 'az'), q: '',
  online: navigator.onLine, flushing: false, loading: false, lastError: '',
  nextPick: null, bandLimit: 120, status: LS.get('status', 'all'), credits: {}, lyrics: {}, taste: LS.get('taste', 'decade'), tasteAll: false
};

const isComp = a => a.comp != null ? !!a.comp : (/comp(il|li)ation|^comps?$/i.test(String(a.folder || '').trim()) || /^various\b/i.test(String(a.artist || '').trim()));
const isSplit = a => !isComp(a) && a.bands.length > 1;

function index() {
  S.byRow = new Map(S.albums.map(a => [a.row, a]));
  S.byBand = {};
  S.albums.forEach(a => {
    a.lib = isComp(a) ? [a.title] : a.bands;          // a compilation gets one page, named after itself
    a.lib.forEach(b => (S.byBand[b] = S.byBand[b] || []).push(a));
    recount(a);
  });
  Object.values(S.byBand).forEach(l => l.sort((x, y) => (x.year || '9999').localeCompare(y.year || '9999') || x.title.localeCompare(y.title)));
}

function recount(a) {
  const t = S.tracks[a.id] || [];
  a.n = t.length;
  a.rated = 0; a.sum = 0;
  t.forEach(x => { if (x.score !== '') { a.rated++; a.sum += x.score; } });
}

/** snapshot from the sheet -> memory, with any not-yet-synced taps applied on top */
function load(snap) {
  S.albums = snap.albums || [];
  S.tracks = {};
  Object.keys(snap.tracks || {}).forEach(id => {
    S.tracks[id] = snap.tracks[id].map(r => Array.isArray(r) ? { row: r[0], pos: r[1], title: r[2], score: r[3] === '' ? '' : Number(r[3]), artist: r[4] || '' } : r);
  });
  S.at = snap.at || 0;
  S.queue.forEach(op => {
    const t = (S.tracks[op.id] || []).find(x => x.title === op.title && x.pos === op.pos);
    if (t) t.score = op.value;
  });
  index();
  S.queue.filter(op => op.type === 'note').forEach(op => { const a = S.byRow.get(op.row); if (a && a.id === op.id) a.note = op.note; });
}

let saveTimer;
function saveSnapshot() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tracks = {};
    Object.keys(S.tracks).forEach(id => tracks[id] = S.tracks[id].map(t => t.artist ? [t.row, t.pos, t.title, t.score, t.artist] : [t.row, t.pos, t.title, t.score]));
    IDB.set('snapshot', { albums: S.albums.map(({ n, rated, sum, ...a }) => a), tracks, at: S.at }).catch(() => {});
  }, 800);
}

async function refresh(silent) {
  if (!API.conn() || S.loading) return;
  S.loading = true; status();
  try {
    await flush();
    const snap = await API.get('all');
    load(snap);
    saveSnapshot();
    S.lastError = '';
    render();
    if (!silent) toast('Up to date with your sheet');
  } catch (e) {
    S.lastError = e.message;
    if (!silent || !S.albums.length) toast(e.message);
    if (!S.albums.length) render();
  } finally {
    S.loading = false; status();
  }
}

/* ================================================================ scores + offline queue */

const albumScore = a => a.rated > 0 && a.n > 0 ? a.sum / a.n : null;

/** indexes of the tracks this band played on a split, or null when the whole record applies */
function sideIdx(a, band) {
  if (!band || !isSplit(a)) return null;
  const tr = S.tracks[a.id] || [];
  if (!tr.some(t => t.artist)) return null;               // track artists not loaded yet
  const nb = normName(band), idx = [];
  tr.forEach((t, i) => { const na = normName(t.artist); if (na && (na === nb || (nb.length > 3 && na.includes(nb)) || (na.length > 3 && nb.includes(na)))) idx.push(i); });
  return idx.length && idx.length < tr.length ? idx : null;
}
function statsFor(a, band) {
  const idx = sideIdx(a, band);
  if (!idx) return { n: a.n, rated: a.rated, sum: a.sum, idx: null };
  const tr = S.tracks[a.id], st = { n: idx.length, rated: 0, sum: 0, idx };
  idx.forEach(i => { if (tr[i].score !== '') { st.rated++; st.sum += tr[i].score; } });
  return st;
}
const scoreOf = st => st.rated > 0 && st.n > 0 ? st.sum / st.n : null;
const albumScoreFor = (a, band) => scoreOf(statsFor(a, band));
const normName = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').replace(/^the\s+/, '').trim();

function bandScore(b) {
  const xs = (S.byBand[b] || []).map(a => albumScoreFor(a, b)).filter(x => x !== null);
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
}

function setScore(a, t, value) {
  t.score = value;
  recount(a);
  S.queue = S.queue.filter(op => !(op.id === a.id && op.title === t.title && op.pos === t.pos));
  S.queue.push({ uid: Date.now() + '-' + Math.random().toString(36).slice(2, 7), id: a.id, title: t.title, pos: t.pos, value });
  LS.set('queue', S.queue);
  S.history = [{ row: a.row, ts: Date.now() }].concat(S.history.filter(h => h.row !== a.row)).slice(0, 40);
  LS.set('history', S.history);
  saveSnapshot();
  status();
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, 1200);       // group quick taps into one save
}

function queueNote(a, note) {
  if ((a.note || '') === note) return;
  a.note = note;
  S.queue = S.queue.filter(op => !(op.type === 'note' && op.id === a.id && op.row === a.row));
  S.queue.push({ uid: Date.now() + '-' + Math.random().toString(36).slice(2, 7), type: 'note', id: a.id, row: a.row, note });
  LS.set('queue', S.queue);
  saveSnapshot(); status();
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, 1200);
}

let flushTimer;
async function flush() {
  if (S.flushing || !S.queue.length || !API.conn() || !navigator.onLine) { status(); return; }
  S.flushing = true; status();
  const batch = S.queue.slice(0, 200);
  try {
    const res = await API.post('scores', { ops: batch });
    const done = new Set(res.results.map(r => r.uid));
    const lost = res.results.filter(r => !r.ok);
    S.queue = S.queue.filter(op => !done.has(op.uid));
    LS.set('queue', S.queue);
    if (lost.length) toast(lost.length + ' score' + (lost.length > 1 ? 's' : '') + ' couldn’t be matched to a track. Refresh and try again.');
    S.lastError = '';
  } catch (e) {
    S.lastError = e.message;
  } finally {
    S.flushing = false; status();
    if (S.queue.length && !S.lastError) setTimeout(flush, 300);
  }
}

function status() {
  const c = $('#syncChip');
  if (!API.conn()) { c.className = 'sync off'; c.textContent = 'Not connected'; return; }
  if (!navigator.onLine) { c.className = 'sync off'; c.textContent = S.queue.length ? `Offline · ${S.queue.length} to sync` : 'Offline'; return; }
  if (S.flushing || S.loading) { c.className = 'sync wait'; c.textContent = 'Syncing…'; return; }
  if (S.queue.length) { c.className = 'sync wait'; c.textContent = `${S.queue.length} to sync`; return; }
  if (S.lastError) { c.className = 'sync off'; c.textContent = 'Sync problem'; return; }
  c.className = 'sync ok'; c.textContent = 'Saved';
}
$('#syncChip').onclick = () => {
  if (S.lastError) toast(S.lastError);
  if (navigator.onLine) refresh(false); else toast('You’re offline. Scores are kept on this phone and sync when you’re back online.');
};
window.addEventListener('online', () => { S.online = true; flush(); status(); });
window.addEventListener('offline', () => { S.online = false; status(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { flush(); if (Date.now() - S.at > 10 * 60 * 1000) refresh(true); } });
setInterval(flush, 30000);

/* ================================================================ colors + small parts */

function mix(a, b, t) {
  const h = x => [1, 3, 5].map(i => parseInt(x.substr(i, 2), 16));
  const A = h(a), B = h(b);
  return 'rgb(' + A.map((v, i) => Math.round(v + (B[i] - v) * t)).join(',') + ')';
}
const scoreColor = p => p <= .5 ? mix('#e53935', '#fdd835', p / .5) : mix('#fdd835', '#43a047', (p - .5) / .5);
const pct = p => Math.round(p * 100) + '%';
const pill = p => p === null ? '<span class="pill none">—</span>' : `<span class="pill" style="background:${scoreColor(p)}">${pct(p)}</span>`;
function ring(p, cls, label) {
  const c = p === null ? '#3a3f47' : scoreColor(p);
  return `<div class="ring ${cls || ''}" style="--p:${p === null ? 0 : p * 100};--c:${c}"><div>${label != null ? label : (p === null ? '—' : pct(p))}</div></div>`;
}
function cover(a, eager) {
  return `<div class="cover">${a.cover ? `<img src="${esc(a.cover)}" alt="" referrerpolicy="no-referrer" decoding="async" ${eager ? '' : 'loading="lazy"'} onload="this.classList.add('ld')" onerror="this.remove()">` : ''}<div class="ph"></div></div>`;
}
const STATUS = { all: 'Any status', todo: 'To review', progress: 'In progress', done: 'Reviewed', banger: 'Certified Bangers', sell: 'Sell pile' };
function statusOk(a) {
  switch (S.status) {
    case 'todo': return a.rated === 0;
    case 'progress': return a.rated > 0 && a.rated < a.n;
    case 'done': return a.n > 0 && a.rated === a.n;
    case 'banger': return award(a) === 'banger';
    case 'sell': return award(a) === 'sell';
    default: return true;
  }
}
const shown = a => inFolder(a) && statusOk(a);
function inFolder(a) {
  if (S.folder === 'All') return true;
  if (S.folder === 'Splits') return /split/i.test(a.folder);
  return a.folder === S.folder;
}

let toastTimer;
function toast(msg, action, ms) {
  const t = $('#toast');
  t.innerHTML = `<span class="ellip">${esc(msg)}</span>` + (action ? `<button>${esc(action.label)}</button>` : '');
  if (action) t.querySelector('button').onclick = action.run;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms || (action ? 8000 : 3800));
}
const buzz = () => { try { navigator.vibrate && navigator.vibrate(12); } catch (e) {} };

/* ================================================================ navigation (Android back button works) */

let route = { tab: 'home' };
function go(r, replace) {
  if (!replace) history.replaceState(Object.assign({}, route, { y: window.scrollY }), '');   // remember where we were
  route = r;
  if (replace) history.replaceState(r, ''); else history.pushState(r, '');
  render(true);
}
window.addEventListener('popstate', e => {
  if (SP.el && !SP.el.hidden) { SP.el.hidden = true; document.body.style.overflow = ''; }
  route = e.state || { tab: 'home' };
  render(false);
  window.scrollTo(0, route.y || 0);
});
$('#tabs').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  const tab = b.dataset.tab;
  if (route.tab === tab && !route.band && !route.album) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  go({ tab }, route.tab === 'home' ? false : true);
};
$('#backBtn').onclick = () => history.back();

function render(scrollTop) {
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === route.tab));
  $('#backBtn').hidden = !(route.band || route.album);
  const v = $('#view');
  if (!API.conn() && route.tab !== 'settings') { $('#title').textContent = 'Welcome'; v.innerHTML = welcome(); bindWelcome(); }
  else if (route.album) renderAlbum(v);
  else if (route.band) renderBand(v);
  else if (route.tab === 'library') renderLibrary(v);
  else if (route.tab === 'settings') renderSettings(v);
  else renderHome(v);
  if (scrollTop) window.scrollTo(0, 0);
}

/* ================================================================ welcome / connect */

function welcome() {
  return `<div class="card" style="margin-top:8px">
    <div class="row" style="margin-bottom:12px">${ring(null, 'l', '♫')}<div><div style="font-size:20px;font-weight:800">Album Reviews</div>
    <div class="muted small">Score your records track by track.</div></div></div>
    <ol class="steps small">
      <li>Open your Album Reviews Google Sheet on a computer.</li>
      <li>Choose <b>Album Reviews &gt; Connect phone app</b>.</li>
      <li>Copy the code (or email it to yourself) and paste it here.</li>
    </ol>
    <div class="field" style="margin-top:14px"><label>Connection code</label><textarea id="code" placeholder="Paste the code here"></textarea></div>
    <button class="btn primary" id="connect" style="width:100%">Connect</button>
  </div>`;
}
function bindWelcome() {
  const btn = $('#connect');
  btn.onclick = async () => {
    let c;
    try { c = parseCode($('#code').value); } catch (e) { toast(e.message); return; }
    btn.disabled = true; btn.textContent = 'Connecting…';
    const prev = API.conn();
    LS.set('conn', c);
    try {
      await API.get('ping');
      toast('Connected. Loading your collection…');
      go({ tab: 'home' }, true);
      await refresh(true);
    } catch (e) {
      LS.set('conn', prev);
      toast(e.message);
      btn.disabled = false; btn.textContent = 'Connect';
    }
  };
}

/* ================================================================ home */

function renderHome(v) {
  $('#title').textContent = 'Album Reviews';
  if (!S.albums.length) { v.innerHTML = S.loading || API.conn() ? '<div class="empty"><div class="spinner"></div>Loading your collection…</div>' : ''; return; }

  const total = S.albums.length;
  const full = S.albums.filter(a => a.n && a.rated === a.n);
  const started = S.albums.filter(a => a.rated > 0 && a.rated < a.n);
  const tracksScored = S.albums.reduce((s, a) => s + a.rated, 0);
  const scored = S.albums.map(albumScore).filter(x => x !== null);
  const avg = scored.length ? scored.reduce((s, x) => s + x, 0) / scored.length : null;

  const progress = full.length / total;
  const recent = S.history.map(h => S.byRow.get(h.row)).filter(a => a && a.rated > 0 && a.rated < a.n).slice(0, 4);
  const cont = recent.length ? recent : started.slice(0, 4);
  const topAlbums = full.slice().sort((x, y) => albumScore(y) - albumScore(x) || y.n - x.n).slice(0, 5);
  const topBands = Object.keys(S.byBand).map(b => [b, bandScore(b), S.byBand[b].filter(a => a.rated > 0).length])
    .filter(x => x[1] !== null).sort((x, y) => y[1] - x[1] || y[2] - x[2]).slice(0, 5);

  if (!S.nextPick || !S.byRow.get(S.nextPick) || S.byRow.get(S.nextPick).rated > 0 || !inFolder(S.byRow.get(S.nextPick))) pickNext();
  const nx = S.byRow.get(S.nextPick);

  v.innerHTML = `
    <div class="card">
      <div class="hero">${ring(progress, 'xl', pct(progress))}
        <div class="grow"><div class="big">${fmtN(full.length)} <span class="muted" style="font-size:16px;font-weight:600">of ${fmtN(total)}</span></div>
        <div class="muted">albums fully reviewed</div></div></div>
      <div class="stats">
        <div class="stat"><b>${fmtN(started.length)}</b><span>in progress</span></div>
        <div class="stat"><b>${fmtN(tracksScored)}</b><span>tracks scored</span></div>
        <div class="stat"><b style="color:${avg === null ? 'inherit' : scoreColor(avg)}">${avg === null ? '—' : pct(avg)}</b><span>average album</span></div>
      </div>
    </div>

    <div class="card">
      <h2>Review next${S.folder !== 'All' ? ' · ' + esc(folderLabel(S.folder)) : ''}</h2>
      ${nx ? `<div class="next">${cover(nx, true)}<div class="grow">
          <div class="t">${esc(nx.title)}</div><div class="muted small" style="margin-top:3px">${esc(nx.bands.join(' / '))}</div>
          <div class="muted small">${esc([nx.year, nx.folder].filter(Boolean).join(' · '))}</div>
          <div class="actions"><button class="btn primary" data-open="${nx.row}">Start</button><button class="btn" id="shuffle">Shuffle</button></div>
        </div></div>`
      : '<div class="muted">Everything in this folder has been reviewed. Nice.</div>'}
    </div>

    <div id="taste">${tasteCard()}</div>
    ${awardsCard()}
    ${cont.length ? `<div class="card list"><h2>Pick up where you left off</h2>${cont.map(a => item(a, `${a.rated} of ${a.n} scored`)).join('')}</div>` : ''}
    ${topAlbums.length ? `<div class="card list"><h2>Top albums</h2>${topAlbums.map((a, i) => item(a, a.bands.join(' / '), i + 1)).join('')}</div>` : ''}
    ${topBands.length ? `<div class="card list"><h2>Top bands</h2>${topBands.map((b, i) => `
      <button class="item" style="width:100%;text-align:left" data-band="${esc(b[0])}"><span class="rank">${i + 1}</span>
      <span class="grow"><span class="ellip" style="display:block">${esc(b[0])}</span><span class="muted small">${b[2]} album${b[2] === 1 ? '' : 's'} reviewed</span></span>${pill(b[1])}</button>`).join('')}</div>` : ''}
    <p class="muted small" style="text-align:center">${S.at ? 'Last loaded from your sheet ' + timeAgo(S.at) : ''}</p>`;

  const sh = $('#shuffle'); if (sh) sh.onclick = () => { pickNext(); buzz(); renderHome(v); };
}
const TASTE = {
  decade: { label: 'Decade', keys: a => { const y = parseInt(a.year, 10); return y > 1900 ? [Math.floor(y / 10) * 10 + 's'] : []; } },
  genre: { label: 'Genre', keys: a => a.genres || [] },
  style: { label: 'Style', keys: a => a.styles || [] }
};
function tasteCard() {
  const mode = TASTE[S.taste] ? S.taste : 'decade', groups = {};
  S.albums.forEach(a => {
    const p = albumScore(a); if (p === null) return;
    TASTE[mode].keys(a).forEach(k => (groups[k] = groups[k] || []).push(p));
  });
  let rows = Object.keys(groups).map(k => { const xs = groups[k]; return { k, n: xs.length, avg: xs.reduce((s, x) => s + x, 0) / xs.length }; });
  if (mode === 'decade') rows.sort((x, y) => x.k.localeCompare(y.k));
  else rows.sort((x, y) => y.avg - x.avg || y.n - x.n);
  const limit = 10, more = mode !== 'decade' && rows.length > limit && !S.tasteAll;
  const shown = more ? rows.slice(0, limit) : rows;
  const tabs = Object.keys(TASTE).map(m => `<button class="${m === mode ? 'on' : ''}" data-taste="${m}">${TASTE[m].label}</button>`).join('');
  let body;
  if (!rows.length) {
    body = mode === 'decade' ? '<p class="muted small">Score a few albums and your averages show up here.</p>'
      : '<p class="muted small">Genres and styles come from Discogs. In the sheet, choose <b>Album Reviews &gt; Discogs username &amp; token</b> once and they fill in automatically.</p>';
  } else {
    body = shown.map(r => `<div class="dec"><span class="dl ellip" title="${esc(r.k)}">${esc(r.k)}</span><span class="db"><i style="width:${Math.max(r.avg * 100, 2)}%;background:${scoreColor(r.avg)}"></i></span>
      <span class="dv">${pct(r.avg)}</span><span class="dc muted">${r.n} album${r.n === 1 ? '' : 's'}</span></div>`).join('') +
      (more ? `<button class="btn more" data-taste-all="1">Show all ${rows.length}</button>` : '') +
      (mode !== 'decade' ? '<p class="muted small" style="margin:8px 0 0">Records with several genres count toward each.</p>' : '');
  }
  return `<div class="card"><div class="row" style="justify-content:space-between;margin-bottom:12px"><h2 style="margin:0">Your taste by</h2><div class="seg2">${tabs}</div></div>${body}</div>`;
}
function awardsCard() {
  const bangers = S.albums.filter(a => award(a) === 'banger').sort((x, y) => albumScore(y) - albumScore(x));
  const sells = S.albums.filter(a => award(a) === 'sell').sort((x, y) => albumScore(x) - albumScore(y));
  if (!bangers.length && !sells.length) return '';
  const row = (k, list, sub) => list.length ? `<div class="awrow"><div class="awh">${sealSvg(k, 40)}<div><b>${sealTitle(k)}</b><div class="muted small">${list.length} album${list.length === 1 ? '' : 's'}</div></div></div>
    <div class="list">${list.slice(0, 5).map(a => item(a, a.bands.join(' / '))).join('')}</div>${list.length > 5 ? `<div class="muted small" style="margin-top:6px">+ ${list.length - 5} more</div>` : ''}</div>` : '';
  return `<div class="card"><h2>Awards</h2>${row('banger', bangers)}${row('sell', sells)}</div>`;
}
function item(a, sub, rank) {
  return `<button class="item" style="width:100%;text-align:left" data-open="${a.row}">${rank ? `<span class="rank">${rank}</span>` : ''}${cover(a)}
    <span class="grow"><span class="ellip" style="display:block;font-weight:600">${esc(a.title)}</span><span class="muted small ellip" style="display:block">${esc(sub)}</span></span>${pill(albumScore(a))}</button>`;
}
function pickNext() {
  const pool = S.albums.filter(a => a.rated === 0 && inFolder(a));
  const fresh = pool.filter(a => a.row !== S.nextPick);
  const list = fresh.length ? fresh : pool;
  S.nextPick = list.length ? list[Math.floor(Math.random() * list.length)].row : null;
}
function timeAgo(t) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return 'just now'; if (m < 60) return m + ' min ago';
  const h = Math.round(m / 60); if (h < 24) return h + ' h ago';
  return Math.round(h / 24) + ' days ago';
}
const folderLabel = f => f === 'Splits' ? 'All splits' : f;

/* ================================================================ library */

function renderLibrary(v) {
  $('#title').textContent = 'Library';
  if (!S.albums.length) { v.innerHTML = '<div class="empty"><div class="spinner"></div>Loading…</div>'; return; }
  const count = {};
  S.albums.forEach(a => count[a.folder] = (count[a.folder] || 0) + 1);
  const splits = S.albums.filter(a => /split/i.test(a.folder)).length;
  const opts = [['All', S.albums.length]];
  if (splits) opts.push(['Splits', splits]);
  Object.keys(count).sort((a, b) => count[b] - count[a]).forEach(f => opts.push([f, count[f]]));

  v.innerHTML = `
    <div class="chips" id="chips">${opts.map(([f, n]) => `<button class="chip${S.folder === f ? ' on' : ''}" data-f="${esc(f)}">${esc(folderLabel(f))}<small>${n}</small></button>`).join('')}</div>
    <div class="chips st" id="stchips">${Object.keys(STATUS).map(k => `<button class="chip${S.status === k ? ' on' : ''}" data-st="${k}">${k === 'banger' || k === 'sell' ? sealSvg(k, 16) + ' ' : ''}${esc(STATUS[k])}</button>`).join('')}</div>
    <div class="searchrow"><input id="q" type="search" placeholder="Search bands, albums or songs" value="${esc(S.q)}" enterkeyhint="search">
      <select id="sort"><option value="az">A–Z</option><option value="hi">Top rated</option><option value="lo">Lowest</option><option value="todo">To review</option></select></div>
    <div id="bandList"></div>`;
  $('#sort').value = S.sort;
  $('#chips').onclick = e => {
    const b = e.target.closest('.chip'); if (!b) return;
    S.folder = b.dataset.f; LS.set('folder', S.folder); S.bandLimit = 120;
    document.querySelectorAll('#chips .chip').forEach(c => c.classList.toggle('on', c === b));
    bandList();
  };
  $('#stchips').onclick = e => {
    const b = e.target.closest('.chip'); if (!b) return;
    S.status = b.dataset.st; LS.set('status', S.status); S.bandLimit = 120;
    document.querySelectorAll('#stchips .chip').forEach(c => c.classList.toggle('on', c === b));
    bandList();
  };
  const chipOn = document.querySelector('.chip.on'); if (chipOn) chipOn.scrollIntoView({ inline: 'center', block: 'nearest' });
  $('#q').oninput = e => { S.q = e.target.value; S.bandLimit = 120; bandList(); };
  $('#sort').onchange = e => { S.sort = e.target.value; LS.set('sort', S.sort); bandList(); };
  bandList();
}

function bandList() {
  const q = S.q.trim().toLowerCase();
  const az = (a, b) => sortKey(a).localeCompare(sortKey(b));
  let list = Object.keys(S.byBand).filter(b => {
    const al = S.byBand[b].filter(shown);
    if (!al.length) return false;
    return !q || b.toLowerCase().includes(q) || al.some(a => a.title.toLowerCase().includes(q));
  });
  if (S.sort === 'az') list.sort(az);
  else if (S.sort === 'todo') list.sort((a, b) => (bandScore(a) !== null) - (bandScore(b) !== null) || az(a, b));
  else list.sort((a, b) => {
    const x = bandScore(a), y = bandScore(b);
    if (x === null && y === null) return az(a, b);
    if (x === null) return 1; if (y === null) return -1;
    return (S.sort === 'hi' ? y - x : x - y) || az(a, b);
  });
  const el = $('#bandList');
  const songs = songMatches(q);
  const songHtml = songs.length ? `<div class="sech">Songs</div>${songs.map(m => `<button class="item song" style="width:100%;text-align:left" data-song="${m.a.row}:${m.i}">${cover(m.a)}
      <span class="grow"><span class="ellip" style="display:block;font-weight:600">${esc(m.t.title)}</span>
      <span class="muted small ellip" style="display:block">${esc(m.t.pos)} \u00b7 ${esc(m.a.title)} \u00b7 ${esc(m.a.bands.join(' / '))}</span></span>
      ${m.t.score === '' ? '' : thumb(m.t.score)}</button>`).join('')}${list.length ? '<div class="sech">Bands</div>' : ''}` : '';
  if (!list.length && !songs.length) { el.innerHTML = '<div class="empty">No matches.</div>'; return; }
  el.innerHTML = songHtml + list.slice(0, S.bandLimit).map(b => {
    const al = S.byBand[b].filter(shown), rev = S.byBand[b].filter(a => a.rated > 0).length;
    return `<button class="band" data-band="${esc(b)}"><span class="grow"><span class="ellip" style="display:block">${esc(b)}</span>
      <span class="sub">${al.length} release${al.length === 1 ? '' : 's'} · ${rev} reviewed</span></span>${pill(bandScore(b))}</button>`;
  }).join('') + (list.length > S.bandLimit ? `<button class="btn more" id="more">Show ${fmtN(list.length - S.bandLimit)} more</button>` : '');
  const m = $('#more'); if (m) m.onclick = () => { S.bandLimit += 300; bandList(); };
}

/** songs whose title contains the search, across every loaded track list */
function songMatches(q) {
  if (q.length < 3) return [];
  const out = [];
  for (const a of S.albums) {
    if (!shown(a)) continue;
    (S.tracks[a.id] || []).forEach((t, i) => { if (out.length < 25 && t.title.toLowerCase().includes(q)) out.push({ a, i, t }); });
    if (out.length >= 25) break;
  }
  return out;
}

/* ================================================================ band */

function renderBand(v) {
  const b = route.band, all = S.byBand[b];
  if (!all) { v.innerHTML = '<div class="empty">Band not found.</div>'; return; }
  $('#title').textContent = b;
  const al = all.filter(shown), list = al.length ? al : all;
  const rev = all.filter(a => a.rated > 0).length;
  const comp = all.length === 1 && isComp(all[0]) && all[0].title === b;
  v.innerHTML = `
    <div class="bhead">${ring(bandScore(b), 'l')}<div class="grow"><h2>${esc(b)}</h2>
      <div class="muted small">${comp ? 'Compilation' + (all[0].bands.length > 1 ? ` \u00b7 ${all[0].bands.length} artists` : '') : `${all.length} release${all.length === 1 ? '' : 's'} \u00b7 ${rev} reviewed`}${al.length && al.length < all.length ? ' \u00b7 filtered' : ''}</div></div></div>
    <div class="grid">${list.map(a => acard(a, b)).join('')}</div>`;
}
function acard(a, band) {
  const st = statsFor(a, band), p = scoreOf(st), k = award(a, band);
  const others = isComp(a) ? [] : a.bands.filter(x => x !== band);
  const sub = isComp(a) ? (a.bands.length > 1 ? `${a.bands.length} artists` : 'Compilation')
    : others.length ? (st.idx ? `Split w/ ${others.join(', ')} \u00b7 ${st.n} of ${a.n} songs` : 'w/ ' + others.join(', ')) : '';
  return `<button class="acard" data-open="${a.row}">
    <div style="position:relative">${cover(a)}<span class="badge">${esc(a.folder)}</span><span class="pct">${pill(p)}</span>${k ? `<span class="cseal">${sealSvg(k, 46)}</span>` : ''}</div>
    <div class="info"><div class="t">${esc(a.title)}</div>
      <div class="y ellip">${esc([a.year, sub].filter(Boolean).join(' \u00b7 '))}</div>
      <div class="bar"><i style="width:${st.n ? st.rated / st.n * 100 : 0}%;background:${p === null ? '#555' : scoreColor(p)}"></i></div></div></button>`;
}

/* ================================================================ album */

/** On a split opened from one band's page, only that band's songs are shown (unless "Show all" is tapped). */
const viewBand = a => route.band && !route.all && sideIdx(a, route.band) ? route.band : null;

function renderAlbum(v) {
  const a = S.byRow.get(route.album);
  if (!a) { v.innerHTML = '<div class="empty">Album not found. Try refreshing.</div>'; return; }
  $('#title').textContent = a.title;
  const tracks = S.tracks[a.id];
  const vb = viewBand(a), st = statsFor(a, vb);
  v.innerHTML = `
    <div class="ahead"><div class="cwrap">${cover(a, true)}<div id="aseal">${award(a, vb) ? `<button class="sealbtn big" data-seal="${award(a, vb)}">${sealSvg(award(a, vb), 104)}</button>` : ''}</div></div>
      <div class="row"><div class="grow"><h2>${esc(a.title)}</h2>
        <div class="meta">${(isComp(a) ? ['Compilation'] : []).concat(a.bands.slice(0, isComp(a) ? 0 : 99).map(b => `<button data-band="${esc(b)}" style="text-decoration:underline;text-underline-offset:3px">${esc(b)}</button>`)).join(' / ')}</div>
        <div class="meta">${esc([a.year, a.folder, a.format].filter(Boolean).join(' · '))}</div>
        ${(a.styles && a.styles.length) || (a.genres && a.genres.length) ? `<div class="meta">${esc((a.styles && a.styles.length ? a.styles : a.genres).join(', '))}</div>` : ''}
        <button class="btn sharebtn primary" data-spin="${a.row}"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/><path d="M12 3a9 9 0 019 9"/></svg>Listen &amp; rate</button>
        <button class="btn sharebtn" data-share="${a.row}"><svg viewBox="0 0 24 24"><circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="M8.2 10.8l7.6-4.4M8.2 13.2l7.6 4.4"/></svg>Share</button></div>
        <div id="aring">${ring(scoreOf(st), 'l')}</div></div>
      ${st.idx ? `<div class="sidebar small"><span>${esc(vb)}\u2019s side \u00b7 ${st.n} of ${a.n} songs</span><button class="linkbtn" data-allsides>Show the whole split</button></div>`
        : route.band && route.all && sideIdx(a, route.band) ? `<div class="sidebar small"><span>Whole split \u00b7 ${a.n} songs</span><button class="linkbtn" data-oneside>Only ${esc(route.band)}</button></div>` : ''}
      <div><div class="row small muted" style="justify-content:space-between;margin-bottom:6px"><span id="prog"></span>
        <span id="acounts">${countsHtml(a, st.idx)}</span></div>
        <div class="bar"><i id="pbar"></i></div></div>
    </div>
    <div class="tracks" id="tracks">${tracks ? trackRows(a, tracks, st.idx) : `<div class="empty"><div class="spinner"></div>Getting the track list…</div>`}</div>
    <div id="done">${st.n && st.rated === st.n ? doneCard(a) : ''}</div>
    <div class="card notes"><h2>Your notes</h2>
      <textarea id="note" rows="3" placeholder="Standout tracks, pressing quality, where you bought it…">${esc(a.note || '')}</textarea>
      <div class="muted small" id="noteState">Saved to the Notes column in your sheet.</div></div>
    <div class="about" id="about">${S.credits[a.id] ? aboutHtml(S.credits[a.id]) : '<div class="meta">About this record: loading from Discogs\u2026</div>'}</div>`;
  if (!S.credits[a.id]) loadCredits(a);
  const ta = $('#note');
  let nt;
  const saveNote = () => { clearTimeout(nt); queueNote(a, ta.value.trim()); $('#noteState').textContent = navigator.onLine ? 'Saved to the Notes column in your sheet.' : 'Saved on this phone. Syncs when you\u2019re online.'; };
  ta.oninput = () => { clearTimeout(nt); $('#noteState').textContent = 'Typing…'; nt = setTimeout(saveNote, 1000); };
  ta.onblur = saveNote;
  progress(a);
  if (!tracks) loadTracks(a);
  else if (route.hl != null) {
    const el = document.querySelector(`.track[data-i="${route.hl}"]`);
    if (el) { el.classList.add('hl'); setTimeout(() => el.scrollIntoView({ behavior: 'smooth', block: 'center' }), 250); }
  }
}
function trackRows(a, tracks, idx) {
  if (!tracks.length) return '<div class="empty">Discogs has no track list for this release.<br>You can add tracks on the Tracks tab in the sheet.</div>';
  const showArtist = isComp(a) || isSplit(a);
  return (idx || tracks.map((t, i) => i)).map(i => trackRow(tracks[i], i, showArtist)).join('');
}
function trackRow(t, i, showArtist) {
  if (showArtist === undefined) { const a = S.byRow.get(route.album); showArtist = !!a && (isComp(a) || isSplit(a)); }
  const cls = t.score === '' ? '' : (t.score === 0 ? 'r0' : t.score === 0.5 ? 'r5' : 'r1') + ' scored';
  const on = x => t.score !== '' && t.score === x ? ' on' : '';
  return `<div class="track ${cls}" data-i="${i}"><span class="pos">${esc(t.pos)}</span><span class="tt">${esc(t.title)}${showArtist && t.artist ? `<span class="ta">${esc(t.artist)}</span>` : ''}</span>
    <button class="lyr" data-lyr="${i}" aria-label="Lyrics for ${esc(t.title)}" title="Lyrics"><svg viewBox="0 0 24 24"><path d="M4 6h16M4 10h16M4 14h10M4 18h7"/><path d="M18 13v6.2a1.8 1.8 0 11-1.6-1.8"/></svg></button>
    <span class="seg">${[0, 0.5, 1].map((v, k) => `<button class="s${['0', '5', '1'][k]}${on(v)}" data-v="${v}" aria-label="${thumbName(v)}" aria-pressed="${t.score === v}">${thumb(v)}</button>`).join('')}</span></div>`;
}
async function loadTracks(a) {
  if (!navigator.onLine) { $('#tracks').innerHTML = '<div class="empty">This track list hasn’t been downloaded yet. Connect to the internet to load it.</div>'; return; }
  try {
    const r = await API.get('tracks', { id: a.id, row: a.row });
    S.tracks[a.id] = r.tracks.map(t => ({ row: t.row, pos: String(t.pos), title: String(t.title), score: t.score === '' ? '' : Number(t.score), artist: String(t.artist || '') }));
    if (r.cover) a.cover = r.cover;
    recount(a); saveSnapshot();
    if (route.album === a.row) render();
  } catch (e) {
    if (route.album === a.row) $('#tracks').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}
function progress(a) {
  const vb = route.album === a.row ? viewBand(a) : null, st = statsFor(a, vb), p = scoreOf(st);
  const pr = $('#prog'); if (!pr) return;
  pr.textContent = st.n ? `${st.rated} of ${st.n} tracks scored` : '';
  $('#pbar').style.width = (st.n ? st.rated / st.n * 100 : 0) + '%';
  $('#pbar').style.background = p === null ? '#555' : scoreColor(p);
  $('#aring').innerHTML = ring(p, 'l');
  const ac = $('#acounts'); if (ac) ac.innerHTML = countsHtml(a, st.idx);
  const as = $('#aseal'); if (as) { const k = award(a, vb); if ((as.dataset.k || '') !== (k || '')) { as.dataset.k = k || ''; as.innerHTML = k ? `<button class="sealbtn big pop" data-seal="${k}">${sealSvg(k, 104)}</button>` : ''; } }
}

/* ================================================================ settings */

function renderSettings(v) {
  $('#title').textContent = 'Settings';
  const c = API.conn();
  const installed = window.matchMedia('(display-mode: standalone)').matches;
  v.innerHTML = `
    <div class="card"><h2>Your sheet</h2>
      ${c ? `<div class="kv"><span>Status</span><span>${S.lastError ? 'Problem' : 'Connected'}</span></div>
        <div class="kv"><span>Records</span><span>${fmtN(S.albums.length)}</span></div>
        <div class="kv"><span>Track lists loaded</span><span>${fmtN(Object.keys(S.tracks).length)}</span></div>
        <div class="kv"><span>Waiting to sync</span><span>${S.queue.length}</span></div>
        <div class="kv"><span>Last loaded</span><span>${S.at ? timeAgo(S.at) : '—'}</span></div>
        ${S.lastError ? `<p class="small" style="color:#ef9a9a">${esc(S.lastError)}</p>` : ''}
        <div class="row" style="margin-top:12px;flex-wrap:wrap"><button class="btn" id="reload">Refresh from sheet</button></div>`
      : '<p class="muted">Not connected yet.</p>'}
    </div>
    ${c ? `<div class="card"><h2>New records</h2>
      <p class="muted small" style="margin-top:0">Records you add on Discogs are picked up every night. Check now if you just bought something.</p>
      <button class="btn primary" id="discogs">Check Discogs for new records</button></div>` : ''}
    <div class="card"><h2>${c ? 'Change connection' : 'Connect'}</h2>
      <div class="field"><label>Connection code (sheet: Album Reviews &gt; Connect phone app)</label><textarea id="code" placeholder="Paste the code here"></textarea></div>
      <button class="btn" id="connect">${c ? 'Reconnect' : 'Connect'}</button></div>
    ${installed ? '' : `<div class="card"><h2>Install on your phone</h2>
      <p class="muted small" style="margin-top:0"><b>Android (Chrome):</b> menu ⋮ &gt; <b>Add to home screen</b> &gt; Install.<br>
      <b>iPhone (Safari):</b> Share button &gt; <b>Add to Home Screen</b>.</p>
      <button class="btn" id="install" hidden>Install app</button></div>`}
    <p class="muted small" style="text-align:center">Album Reviews ${APP_VERSION} · <a href="privacy.html" style="color:inherit">Privacy</a></p>`;

  const rl = $('#reload'); if (rl) rl.onclick = () => refresh(false);
  const dg = $('#discogs');
  if (dg) dg.onclick = async () => {
    if (!navigator.onLine) { toast('You’re offline.'); return; }
    dg.disabled = true; dg.textContent = 'Checking Discogs…';
    try {
      const r = await API.get('sync');
      toast(r.message);
      if (r.added) await refresh(true);
    } catch (e) { toast(e.message); }
    dg.disabled = false; dg.textContent = 'Check Discogs for new records';
  };
  bindWelcome();
  const ib = $('#install');
  if (ib && deferredInstall) { ib.hidden = false; ib.onclick = async () => { deferredInstall.prompt(); deferredInstall = null; ib.hidden = true; }; }
}

/* ================================================================ review flow */

function applyTap(a, i, value) {
  const t = S.tracks[a.id][i];
  setScore(a, t, value);
  const el = document.querySelector(`.track[data-i="${i}"]`);
  if (el && route.album === a.row) el.outerHTML = trackRow(t, i);
  if (route.album === a.row) {
    progress(a);
    const st = statsFor(a, viewBand(a));
    if (!(st.n && st.rated === st.n) && $('#done')) $('#done').innerHTML = '';
  }
}

/** after scoring a track, bring the next unscored one into view if it's hidden behind the bottom bar */
function scrollToNext(a, i) {
  const list = S.tracks[a.id];
  let j = list.findIndex((t, k) => k > i && t.score === '');
  if (j < 0) j = list.findIndex(t => t.score === '');
  if (j < 0) return;
  const el = document.querySelector(`.track[data-i="${j}"]`); if (!el) return;
  const r = el.getBoundingClientRect(), bottom = window.innerHeight - 140;
  if (r.bottom > bottom || r.top < 70) window.scrollBy({ top: r.top - window.innerHeight * 0.45, behavior: 'smooth' });
}

function doneCard(a) {
  const vb = route.album === a.row ? viewBand(a) : null, st = statsFor(a, vb), k = award(a, vb);
  return `<div class="card done"><div class="row">${ring(scoreOf(st), 'l')}
      <div class="grow"><div style="font-size:19px;font-weight:800">${k === 'banger' ? 'Certified Banger!' : k === 'sell' ? 'Time to sell this record' : vb ? 'Side finished' : 'Album finished'}</div>
      <div class="muted small" style="margin:2px 0 8px">${st.n} tracks reviewed${vb ? ' \u00b7 ' + esc(vb) : ''}</div>${countsHtml(a, st.idx)}</div></div>
    ${k ? `<div class="doneseal">${sealSvg(k, 132)}</div>` : ''}
    <div class="row" style="margin-top:14px;gap:8px"><button class="btn primary grow" data-next="${a.row}">Review next album</button>
      <button class="btn" data-share="${a.row}">Share</button></div></div>`;
}

/** same band first, then anything unreviewed in the current folder */
function nextAlbumAfter(a) {
  const mine = [];
  a.bands.forEach(b => (S.byBand[b] || []).forEach(x => { if (x !== a && x.rated === 0 && !mine.includes(x)) mine.push(x); }));
  if (mine.length) return mine[0];
  pickNext();
  return S.byRow.get(S.nextPick) || null;
}

/* ================================================================ share a review card */

async function shareAlbum(a, btn) {
  if (!a) return;
  if (btn) btn.disabled = true;
  try {
    const blob = await reviewImage(a);
    const name = (a.title || 'album').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) + '-review.png';
    const file = new File([blob], name, { type: 'image/png' });
    const p = albumScore(a);
    const text = `${a.title} \u2014 ${a.bands.join(' / ')}: ${p === null ? 'not scored yet' : pct(p)} (${a.rated} of ${a.n} tracks)`;
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: a.title, text });
    } else {
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a'); link.href = url; link.download = name; document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast('Review image saved');
    }
  } catch (e) {
    if (e && e.name !== 'AbortError') toast('Couldn\u2019t share: ' + (e.message || e));
  } finally {
    if (btn) btn.disabled = false;
  }
}

function loadImage(src) {
  return new Promise(res => {
    if (!src) return res(null);
    const im = new Image(); im.crossOrigin = 'anonymous'; im.referrerPolicy = 'no-referrer';
    const to = setTimeout(() => res(null), 5000);
    im.onload = () => { clearTimeout(to); res(im); }; im.onerror = () => { clearTimeout(to); res(null); };
    im.src = src;
  });
}

async function reviewImage(a) {
  const W = 1080, H = 1920, c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d'), F = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif';
  const p = albumScore(a), col = p === null ? '#555' : scoreColor(p);
  g.fillStyle = '#121417'; g.fillRect(0, 0, W, H);
  const grad = g.createLinearGradient(0, 0, 0, 900); grad.addColorStop(0, col); grad.addColorStop(1, '#121417');
  g.globalAlpha = .22; g.fillStyle = grad; g.fillRect(0, 0, W, 900); g.globalAlpha = 1;

  // cover (or a record if Discogs doesn't allow drawing it)
  const S0 = 560, cx = (W - S0) / 2, cy = 110;
  const img = await loadImage(a.cover);
  g.save(); roundRect(g, cx, cy, S0, S0, 28); g.clip();
  if (img) g.drawImage(img, cx, cy, S0, S0);
  else {
    g.fillStyle = '#0d0f12'; g.fillRect(cx, cy, S0, S0);
    g.fillStyle = '#1d1d1d'; g.beginPath(); g.arc(W / 2, cy + S0 / 2, S0 * .38, 0, 7); g.fill();
    g.fillStyle = '#f9a825'; g.beginPath(); g.arc(W / 2, cy + S0 / 2, S0 * .06, 0, 7); g.fill();
  }
  g.restore();
  const k = award(a);
  if (k) {
    const sv = sealSvg(k, 240);
    const simg = await loadImage('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(sv.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ')));
    if (simg) { const sw = 250, sh = sw * (k === 'banger' ? 134 : 120) / 120; g.drawImage(simg, cx + S0 - sw * .62, cy + S0 - sh * .62, sw, sh); }
  }

  // title + band
  g.textAlign = 'center'; g.fillStyle = '#eceff3';
  let y = cy + S0 + 96;
  g.font = `800 58px ${F}`;
  wrap(g, a.title, W / 2, y, W - 140, 66, 2).forEach((ln, k) => g.fillText(ln, W / 2, y + k * 66));
  y += wrap(g, a.title, W / 2, y, W - 140, 66, 2).length * 66 + 6;
  g.font = `500 36px ${F}`; g.fillStyle = '#8b93a1';
  g.fillText(clip(g, a.bands.join(' / ') + (a.year ? ' \u00b7 ' + a.year : ''), W - 140), W / 2, y);

  // score ring + thumb counts
  y += 70;
  const R = 92, rx = W / 2 - 200, ry = y + R;
  g.lineWidth = 22; g.strokeStyle = '#23272e'; g.beginPath(); g.arc(rx, ry, R, 0, 7); g.stroke();
  if (p !== null) { g.strokeStyle = col; g.lineCap = 'round'; g.beginPath(); g.arc(rx, ry, R, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(p, .002)); g.stroke(); }
  g.fillStyle = '#eceff3'; g.font = `800 52px ${F}`; g.textBaseline = 'middle';
  g.fillText(p === null ? '\u2014' : pct(p), rx, ry + 2);
  const cnt = thumbCounts(a);
  g.textAlign = 'left';
  [1, 0.5, 0].forEach((v, k) => {
    const tx = W / 2 - 50, ty = ry - 70 + k * 70;
    drawThumb(g, v, tx, ty - 24, 48);
    g.fillStyle = '#eceff3'; g.font = `700 40px ${F}`; g.fillText(String(cnt[v]), tx + 70, ty);
    g.fillStyle = '#8b93a1'; g.font = `500 30px ${F}`; g.fillText(thumbName(v).toLowerCase(), tx + 130, ty + 2);
  });
  g.textBaseline = 'alphabetic';

  // track list
  y = ry + R + 80;
  const tracks = S.tracks[a.id] || [], rowH = 50, maxRows = Math.floor((H - 140 - y) / rowH);
  const show = tracks.length > maxRows ? tracks.slice(0, maxRows - 1) : tracks;
  show.forEach((t, k) => {
    const ty = y + k * rowH;
    if (t.score !== '') drawThumb(g, t.score, 90, ty - 30, 34);
    else { g.strokeStyle = '#3a3f47'; g.lineWidth = 3; g.beginPath(); g.arc(107, ty - 13, 12, 0, 7); g.stroke(); }
    g.fillStyle = '#8b93a1'; g.font = `500 28px ${F}`; g.fillText(String(t.pos), 150, ty);
    g.fillStyle = '#eceff3'; g.font = `500 32px ${F}`; g.fillText(clip(g, t.title, W - 330), 230, ty);
  });
  if (show.length < tracks.length) { g.fillStyle = '#8b93a1'; g.font = `500 28px ${F}`; g.fillText(`+ ${tracks.length - show.length} more`, 230, y + show.length * rowH); }

  // footer
  g.textAlign = 'center'; g.fillStyle = '#8b93a1'; g.font = `600 28px ${F}`;
  g.fillText('Album Reviews', W / 2, H - 60);
  return new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('image failed')), 'image/png'));
}
function drawThumb(g, v, x, y, size) {
  const t = THUMBS.find(z => z.v === v);
  g.save(); g.translate(x + size / 2, y + size / 2);
  g.rotate(v === 0 ? Math.PI : v === 0.5 ? -Math.PI / 2 : 0);
  if (v === 1) g.scale(-1, 1);                       // thumbs up faces left
  g.scale(size / 24, size / 24); g.translate(-12, -12);
  g.fillStyle = t.color; g.fill(new Path2D(THUMB_PATH)); g.restore();
}
function roundRect(g, x, y, w, h, r) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
function clip(g, text, max) { text = String(text); if (g.measureText(text).width <= max) return text; while (text.length && g.measureText(text + '\u2026').width > max) text = text.slice(0, -1); return text + '\u2026'; }
function wrap(g, text, x, y, max, lh, maxLines) {
  const words = String(text).split(/\s+/), lines = [];
  let cur = '';
  words.forEach(w => { const t = cur ? cur + ' ' + w : w; if (g.measureText(t).width > max && cur) { lines.push(cur); cur = w; } else cur = t; });
  if (cur) lines.push(cur);
  if (lines.length > maxLines) { const keep = lines.slice(0, maxLines); keep[maxLines - 1] = clip(g, lines.slice(maxLines - 1).join(' '), max); return keep; }
  return lines;
}

/* ================================================================ award seals */

const BANGER_AT = 0.98, SELL_BELOW = 0.5;
/** 'banger' | 'sell' | null - only once every track on the album has a score */
function award(a, band) {
  if (!a) return null;
  const st = statsFor(a, band);
  if (!st.n || st.rated !== st.n) return null;
  const p = scoreOf(st);
  return p >= BANGER_AT ? 'banger' : p < SELL_BELOW ? 'sell' : null;
}

let sealSeq = 0;
function sealSvg(kind, size) {
  const id = 'sl' + (++sealSeq), C = 60, R = 50;
  const pt = (ang, r) => [C + r * Math.cos(ang * Math.PI / 180), C + r * Math.sin(ang * Math.PI / 180)];
  // scalloped rim
  let rim = '';
  for (let k = 0; k < 64; k++) { const [x, y] = pt(k * 360 / 64, k % 2 ? R - 3.5 : R + 1.5); rim += (k ? 'L' : 'M') + x.toFixed(2) + ' ' + y.toFixed(2); }
  rim += 'Z';
  const gold = kind === 'banger';
  const ring = `M ${C} ${C} m -37 0 a 37 37 0 1 1 74 0 a 37 37 0 1 1 -74 0`;
  const label = gold ? '★ CERTIFIED BANGER ★ CERTIFIED BANGER' : '• SELL THIS RECORD • SELL THIS RECORD';
  const thumbT = gold ? `translate(${C} ${C - 1}) scale(-1.25 1.25) translate(-12 -12)` : `translate(${C} ${C + 1}) rotate(180) scale(1.25) translate(-12 -12)`;
  // folded top-right corner for the tarnished seal
  const A = pt(-74, R + 1.5), B = pt(-16, R + 1.5);
  const clip = `${A[0]},${A[1]} ${B[0]},${B[1]} 130,${B[1]} 130,130 -10,130 -10,-10 ${A[0]},-10`;
  const flap = `M ${A[0].toFixed(2)} ${A[1].toFixed(2)} A ${R + 1.5} ${R + 1.5} 0 0 0 ${B[0].toFixed(2)} ${B[1].toFixed(2)} Z`;
  // small arc bulging inward = the cut-off corner folded down over the front of the seal
  const ribbons = gold ? `<path d="M38 92 L28 128 L40 120 L48 130 L54 96 Z" fill="url(#${id}r)"/><path d="M82 92 L92 128 L80 120 L72 130 L66 96 Z" fill="url(#${id}r)"/>` : '';
  return `<svg class="seal ${kind}" viewBox="0 ${gold ? -2 : 2} 120 ${gold ? 134 : 120}" width="${size}" height="${size * (gold ? 134 : 120) / 120}" style="width:${size}px;height:${(size * (gold ? 134 : 120) / 120).toFixed(1)}px;stroke:none;fill:none;overflow:visible" role="img" aria-label="${gold ? 'Certified Banger' : 'Sell this Record'}">
  <defs>
    <radialGradient id="${id}g" cx="38%" cy="32%" r="75%">${gold
      ? '<stop offset="0" stop-color="#fff6c8"/><stop offset=".45" stop-color="#f6c945"/><stop offset=".8" stop-color="#c8901a"/><stop offset="1" stop-color="#8a5a06"/>'
      : '<stop offset="0" stop-color="#b9a77a"/><stop offset=".5" stop-color="#8f7b4c"/><stop offset="1" stop-color="#5a4a28"/>'}</radialGradient>
    <linearGradient id="${id}r" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#d9a520"/><stop offset="1" stop-color="#9c6b0a"/></linearGradient>
    <linearGradient id="${id}f" x1="1" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#d3c497"/><stop offset=".55" stop-color="#a8935f"/><stop offset="1" stop-color="#6e5b33"/></linearGradient>
    <filter id="${id}s" x="-30%" y="-30%" width="160%" height="160%"><feDropShadow dx="-1.5" dy="2" stdDeviation="1.6" flood-color="#000" flood-opacity=".55"/></filter>
    <clipPath id="${id}c"><polygon points="${clip}"/></clipPath>
    <path id="${id}p" d="${ring}"/>
  </defs>
  ${ribbons}
  <g ${gold ? '' : `clip-path="url(#${id}c)"`}>
    <path d="${rim}" fill="url(#${id}g)" stroke="${gold ? '#8a5a06' : '#4a3c1f'}" stroke-width="1"/>
    <circle cx="${C}" cy="${C}" r="44" fill="none" stroke="${gold ? '#fff1b0' : '#c9b98d'}" stroke-opacity="${gold ? .8 : .35}" stroke-width="1.2"/>
    <circle cx="${C}" cy="${C}" r="29" fill="none" stroke="${gold ? '#8a5a06' : '#4a3c1f'}" stroke-opacity=".6" stroke-width="1.2"/>
    ${gold ? '' : `<g fill="#5f7d62" opacity=".38"><ellipse cx="34" cy="78" rx="11" ry="7"/><ellipse cx="78" cy="88" rx="8" ry="5"/><ellipse cx="44" cy="40" rx="6" ry="4"/><ellipse cx="88" cy="66" rx="5" ry="7"/></g>
      <g stroke="#3b301a" stroke-opacity=".45" stroke-width=".8"><path d="M26 64 L50 92"/><path d="M60 98 L90 80"/><path d="M30 46 L42 38"/></g>`}
    <text font-family="Arial Black, Arial, sans-serif" font-weight="900" font-size="9.6" fill="${gold ? '#6b4204' : '#3b301a'}" ${gold ? '' : 'opacity=".8"'}>
      <textPath href="#${id}p" textLength="226" lengthAdjust="spacing">${label}</textPath></text>
    <g transform="${thumbT}"><path d="${THUMB_PATH}" fill="${gold ? '#6b4204' : '#3b301a'}" ${gold ? '' : 'opacity=".75"'}/></g>
    ${gold ? `<path d="M30 30 Q60 6 92 34" fill="none" stroke="#fffbe6" stroke-opacity=".55" stroke-width="3" stroke-linecap="round"/>` : ''}
  </g>
  ${gold ? '' : `<g filter="url(#${id}s)"><path d="${flap}" fill="url(#${id}f)" stroke="#4a3c1f" stroke-width=".8"/>
      <g fill="#5f7d62" opacity=".3"><ellipse cx="${(A[0] + B[0]) / 2 - 5}" cy="${(A[1] + B[1]) / 2 + 5}" rx="3.5" ry="2.2"/></g></g>
    <path d="M ${A[0].toFixed(2)} ${A[1].toFixed(2)} L ${B[0].toFixed(2)} ${B[1].toFixed(2)}" stroke="#2a2214" stroke-width="1.1" stroke-opacity=".8"/>`}
</svg>`;
}
const sealTitle = k => k === 'banger' ? 'Certified Banger' : 'Sell this Record';

/* ================================================================ about this record (Discogs credits) */

const PRODUCTION = /engineer|produc|mix|master|record|lacquer|cut by|remaster|programm|edit|a&r|executive|technician|tape op|assistant/i;
const ARTWORK = /design|art|photo|layout|illustrat|painting|graphics|liner|sleeve|cover|lettering|typography/i;
const WRITING = /written|lyrics by|music by|composed|songwriter|arranged|words by/i;
const BUSINESS = /management|booking|legal|marketing|coordinator|manager|other|thanks|copyright|publicity|promotion/i;
const COMPANY_ORDER = ['Recorded At', 'Mixed At', 'Mastered At', 'Lacquer Cut At', 'Engineered At', 'Produced At', 'Overdubbed At', 'Pressed By', 'Manufactured By', 'Distributed By'];

async function loadCredits(a) {
  if (!navigator.onLine) { const el = $('#about'); if (el) el.innerHTML = '<div class="meta">About this record: available when you\u2019re online.</div>'; return; }
  try {
    const r = await API.get('credits', { id: a.id });
    S.credits[a.id] = r.credits;
    IDB.set('credits', S.credits).catch(() => {});
    if (route.album === a.row) { const el = $('#about'); if (el) el.innerHTML = aboutHtml(r.credits); }
  } catch (e) {
    if (route.album === a.row) { const el = $('#about'); if (el) el.innerHTML = `<div class="meta">About this record: ${esc(e.message)}</div>`; }
  }
}

function aboutHtml(c) {
  const line = (label, text) => text ? `<div class="meta"><span class="ml">${esc(label)}</span> ${esc(text)}</div>` : '';
  const out = ['<div class="ah">About this record</div>'];
  out.push(line('Released', [c.released, c.country].filter(Boolean).join(' \u00b7 ')));
  if (c.labels && c.labels.length) out.push(line(c.labels.length > 1 ? 'Labels' : 'Label', c.labels.join(', ')));
  // studios and companies, grouped by what they did
  const byType = {};
  (c.companies || []).forEach(x => { (byType[x.type] = byType[x.type] || []).includes(x.name) || byType[x.type].push(x.name); });
  const types = Object.keys(byType).sort((x, y) => {
    const i = COMPANY_ORDER.indexOf(x), j = COMPANY_ORDER.indexOf(y);
    return (i < 0 ? 99 : i) - (j < 0 ? 99 : j) || x.localeCompare(y);
  });
  types.forEach(t => out.push(line(t, byType[t].join(', '))));
  // people: musicians first, then production, writing, artwork, other
  const groups = { Musicians: [], Production: [], Songwriting: [], Artwork: [], Other: [] };
  (c.credits || []).forEach(p => {
    const bucket = {};
    p.roles.forEach(r => {
      const g = PRODUCTION.test(r.role) ? 'Production' : WRITING.test(r.role) ? 'Songwriting' : ARTWORK.test(r.role) ? 'Artwork' : BUSINESS.test(r.role) ? 'Other' : 'Musicians';
      (bucket[g] = bucket[g] || []).push(r.role + (r.tracks ? ` (${r.tracks})` : ''));
    });
    Object.keys(bucket).forEach(g => groups[g].push(`${p.name} \u2013 ${bucket[g].join(', ')}`));
  });
  Object.keys(groups).forEach(g => {
    if (!groups[g].length) return;
    out.push(`<div class="ah2">${g}</div>` + groups[g].map(x => `<div class="meta">${esc(x)}</div>`).join(''));
  });
  if (c.notes) out.push(`<div class="ah2">Release notes</div><div class="meta" style="white-space:pre-line">${esc(c.notes)}</div>`);
  if (out.length === 1) out.push('<div class="meta">Discogs has no credits for this release yet.</div>');
  if (c.url) out.push(`<div class="meta" style="margin-top:8px"><a href="${esc(c.url)}" target="_blank" rel="noopener">View on Discogs</a></div>`);
  return out.join('');
}

/* ================================================================ lyrics (Genius's own embed) */

function geniusFrame(r) {
  // lyrics.html (on this site) loads Genius's official embed for the song
  const src = 'lyrics.html?id=' + encodeURIComponent(Number(r.id)) + '&url=' + encodeURIComponent(r.url || '');
  return `<iframe class="genius" title="Lyrics from Genius" src="${esc(src)}" loading="eager" referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
}

const splitArtists = s => String(s || '').split(/\s+\/\s+|,\s+|\s+&\s+|\s+(?:feat\.?|featuring|vs\.?|x)\s+/i).map(x => x.trim()).filter(Boolean);
async function openLyrics(a, i) {
  const t = (S.tracks[a.id] || [])[i]; if (!t) return;
  const head = `<div class="lt" style="text-align:left;margin:0 0 2px">${esc(t.title)}</div>
    <div class="muted small" style="text-align:left;margin-bottom:12px">${esc(t.artist || a.bands.join(' / '))} \u00b7 ${esc(a.title)}</div>`;
  const foot = extra => `<div class="row" style="gap:8px;margin-top:14px">${extra || ''}<button class="btn grow" data-l-close>Close</button></div>`;
  listenUI(head + '<div class="spinner" style="margin:24px auto"></div>' + foot());
  const key = a.id + ':' + t.title;
  try {
    if (!navigator.onLine) throw new Error('Lyrics need an internet connection.');
    const artists = t.artist ? splitArtists(t.artist) : (isComp(a) ? [] : a.bands);
    const r = S.lyrics[key] || await API.get('lyrics', { artists: artists.join('|'), title: t.title });
    S.lyrics[key] = r;
    if ($('#listen').hidden) return;
    if (!r.found) {
      listenUI(head + '<p class="muted">Genius doesn\u2019t seem to have this song.</p>' +
        foot(`<a class="btn grow" href="${esc(r.search || 'https://genius.com/search?q=' + encodeURIComponent((t.artist || a.bands[0] || '') + ' ' + t.title))}" target="_blank" rel="noopener">Search Genius</a>`));
    } else {
      listenUI(head + geniusFrame(r) + foot(`<a class="btn grow" href="${esc(r.url)}" target="_blank" rel="noopener">Open on Genius</a>`));
    }
  } catch (e) {
    if (!$('#listen').hidden) listenUI(head + `<p class="muted">${esc(e.message)}</p>` + foot());
  }
}

/* ================================================================ what's playing? (song recognition) */

const LISTEN_SECONDS = 8;
const L = { rec: null, stream: null, timer: null, chunks: [], cancelled: false };
const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\((?:feat|ft|with)[^)]*\)|\[[^\]]*\]/g, ' ').replace(/\s+(?:feat|ft)\.?\s.*$/, '')
  .replace(/\s+-\s+(?:\d{4}\s+)?(?:remaster|live|single|demo|mono|stereo|version|mix).*$/, '')
  .replace(/\((?:\d{4}\s+)?(?:remaster|remastered|live|single|demo|mono|stereo|version|mix|edit)[^)]*\)/g, ' ')
  .replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').replace(/^the\s+/, '').trim();
const close = (a, b) => a && b && (a === b || (Math.min(a.length, b.length) > 3 && (a.includes(b) || b.includes(a))));

$('#listenBtn').onclick = () => startListening();
$('#listen').addEventListener('click', e => {
  if (e.target.id === 'listen' || e.target.closest('[data-l-close]')) { stopListening(true); closeListen(); return; }
  if (e.target.closest('[data-l-stop]')) { stopListening(false); return; }
  if (e.target.closest('[data-l-again]')) { startListening(); return; }
  const go2 = e.target.closest('[data-l-go]');
  if (go2) { closeListen(); const [row, i] = go2.dataset.lGo.split(':').map(Number); go({ tab: 'library', album: row, hl: i }); return; }
  const gb = e.target.closest('[data-l-band]');
  if (gb) { closeListen(); go({ tab: 'library', band: gb.dataset.lBand }); }
});
function closeListen() { $('#listen').hidden = true; document.body.style.overflow = ''; }
function listenUI(html) { $('#listen').hidden = false; document.body.style.overflow = 'hidden'; $('#listenBody').innerHTML = html; }

async function startListening() {
  if (!API.conn()) { toast('Connect to your sheet first (Settings).'); return; }
  if (!navigator.onLine) { toast('Song recognition needs an internet connection.'); return; }
  if (!navigator.mediaDevices || !window.MediaRecorder) { listenUI(resultCard('error', 'This browser can\u2019t record audio. Try Chrome on Android or Safari on iPhone.')); return; }
  stopListening(true);
  L.cancelled = false; L.chunks = [];
  listenUI(`<div class="pulse"><i></i><i></i><i></i><svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0014 0M12 18v3"/></svg></div>
    <div class="lt">Listening\u2026</div><div class="muted small" id="lsub">Hold your phone near the speaker</div>
    <div class="bar" style="margin:18px 0 16px"><i id="lbar" style="width:0;background:var(--accent)"></i></div>
    <div class="row" style="gap:8px"><button class="btn grow" data-l-close>Cancel</button><button class="btn primary grow" data-l-stop>Identify now</button></div>`);
  try {
    L.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch (e) {
    listenUI(resultCard('error', 'The app needs the microphone to hear the song. Allow microphone access for this app in your phone\u2019s settings, then try again.'));
    return;
  }
  const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  const mime = types.find(t => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) || '';
  L.rec = new MediaRecorder(L.stream, mime ? { mimeType: mime, audioBitsPerSecond: 64000 } : undefined);
  L.rec.ondataavailable = e => { if (e.data && e.data.size) L.chunks.push(e.data); };
  L.rec.onstop = () => identify(new Blob(L.chunks, { type: L.rec.mimeType || mime || 'audio/webm' }));
  L.rec.start(500);
  const t0 = Date.now();
  L.timer = setInterval(() => {
    const f = Math.min((Date.now() - t0) / (LISTEN_SECONDS * 1000), 1);
    const b = $('#lbar'); if (b) b.style.width = (f * 100) + '%';
    if (f >= 1) stopListening(false);
  }, 100);
}

function stopListening(cancel) {
  clearInterval(L.timer); L.timer = null;
  if (cancel) L.cancelled = true;
  if (L.rec && L.rec.state !== 'inactive') { try { L.rec.stop(); } catch (e) {} }
  if (L.stream) { L.stream.getTracks().forEach(t => t.stop()); L.stream = null; }
}

async function identify(blob) {
  if (L.cancelled) return;
  if (!blob.size) { listenUI(resultCard('error', 'Nothing was recorded. Try again.')); return; }
  listenUI(`<div class="spinner" style="margin-top:10px"></div><div class="lt" style="text-align:center">Identifying\u2026</div>`);
  try {
    const b64 = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(blob); });
    const r = await API.post('identify', { audio: b64, mime: blob.type });
    if (L.cancelled) return;
    if (!r.found) { listenUI(resultCard('none')); return; }
    listenUI(resultHtml(r, findInCollection(r)));
    buzz();
  } catch (e) {
    if (!L.cancelled) listenUI(resultCard('error', e.message));
  }
}

function findInCollection(r) {
  const na = norm(r.artist), nt = norm(r.title), nal = norm(r.album);
  const bands = Object.keys(S.byBand).filter(b => close(norm(b), na));
  const pool = new Set();
  bands.forEach(b => S.byBand[b].forEach(a => pool.add(a)));
  // compilations and various-artist records can hold the song too
  S.albums.forEach(a => { if (/compil|various/i.test(a.folder + ' ' + a.artist)) pool.add(a); });
  const hits = [];
  pool.forEach(a => (S.tracks[a.id] || []).forEach((t, i) => {
    const tt = norm(t.title);
    if (close(tt, nt)) hits.push({ a, i, t, exact: tt === nt, byArtist: a.bands.some(b => bands.includes(b)) || (!!t.artist && close(norm(t.artist), na)), sameAlbum: close(norm(a.title), nal) });
  }));
  hits.sort((x, y) => (y.byArtist - x.byArtist) || (y.sameAlbum - x.sameAlbum) || (y.exact - x.exact) || (x.a.rated - y.a.rated));
  return { bands, hits: hits.filter(h => h.byArtist || h.exact).slice(0, 6) };
}

function resultHtml(r, m) {
  const head = `<div class="row" style="gap:14px;margin-bottom:14px">
      <div class="cover" style="width:72px;flex:none">${r.art ? `<img src="${esc(r.art)}" alt="" referrerpolicy="no-referrer" onload="this.classList.add('ld')" onerror="this.remove()">` : ''}<div class="ph"></div></div>
      <div class="grow"><div class="lt" style="margin:0;text-align:left">${esc(r.title)}</div>
      <div class="muted small">${esc(r.artist)}${r.album ? ' \u00b7 ' + esc(r.album) : ''}${r.year ? ' \u00b7 ' + esc(r.year) : ''}</div></div></div>`;
  let body;
  if (m.hits.length) {
    body = `<div class="muted small" style="margin-bottom:6px">${m.hits.length === 1 ? 'On this record of yours:' : 'On these records of yours:'}</div>
      <div class="list">${m.hits.map(h => `<button class="item" style="width:100%;text-align:left" data-l-go="${h.a.row}:${h.i}">${cover(h.a)}
        <span class="grow"><span class="ellip" style="display:block;font-weight:600">${esc(h.a.title)}</span>
        <span class="muted small ellip" style="display:block">${esc(h.t.pos)} \u00b7 ${esc(h.t.title)} \u00b7 ${esc(h.a.folder)}</span></span>
        ${h.t.score === '' ? '<span class="btn primary" style="padding:7px 12px">Rate</span>' : thumb(h.t.score)}</button>`).join('')}</div>`;
  } else if (m.bands.length) {
    body = `<p class="muted small">You have ${esc(m.bands[0])} in your collection, but this song isn\u2019t on any of their track lists that have loaded.</p>
      <button class="btn primary" style="width:100%" data-l-band="${esc(m.bands[0])}">Open ${esc(m.bands[0])}</button>`;
  } else {
    body = '<p class="muted small">This one isn\u2019t in your collection.</p>';
  }
  return head + body + `<div class="row" style="gap:8px;margin-top:14px"><button class="btn grow" data-l-close>Close</button><button class="btn grow" data-l-again>Listen again</button></div>`;
}

function resultCard(kind, msg) {
  const t = kind === 'none' ? 'Couldn\u2019t recognize that song' : 'Something went wrong';
  const sub = kind === 'none' ? 'Try again with the phone closer to the speaker, during a part with vocals or a clear melody.' : msg;
  return `<div class="lt">${t}</div><p class="muted small" style="text-align:center">${esc(sub)}</p>
    <div class="row" style="gap:8px;margin-top:10px"><button class="btn grow" data-l-close>Close</button><button class="btn primary grow" data-l-again>Try again</button></div>`;
}

/* ================================================================ now spinning: listen & rate, one track at a time */

const SP = { a: null, i: 0, el: null, flip: null };
const sideOf = pos => { const m = String(pos).match(/^([A-Z])\d*$/i) || String(pos).match(/^([A-Z])\d/i); return m ? m[1].toUpperCase() : ''; };

function openSpin(a) {
  const tracks = S.tracks[a.id];
  if (!tracks || !tracks.length) { toast('Load the track list first.'); return; }
  SP.a = a; SP.flip = null; SP.finished = false;
  const first = tracks.findIndex(t => t.score === '');
  SP.i = first < 0 ? 0 : first;
  if (!SP.el) {
    SP.el = document.createElement('div'); SP.el.className = 'spin'; document.body.appendChild(SP.el);
    SP.el.addEventListener('click', spinClick);
  }
  SP.el.hidden = false; document.body.style.overflow = 'hidden';
  history.pushState(Object.assign({}, route, { spin: 1 }), '');
  renderSpin();
}
function closeSpin(fromBack) {
  if (!SP.el || SP.el.hidden) return;
  SP.el.hidden = true; document.body.style.overflow = '';
  if (!fromBack) history.back(); else render(false);
}
function renderSpin() {
  const a = SP.a, tracks = S.tracks[a.id], t = tracks[SP.i];
  const done = a.n && a.rated === a.n;
  const side = sideOf(t.pos);
  let mid;
  if (SP.flip) {
    mid = `<div class="flip"><div class="flipdisc"></div><div class="fl1">Flip the record</div><div class="muted">Side ${esc(SP.flip)} is up next</div>
      <button class="btn primary big" data-sp="continue">Side ${esc(SP.flip)} is playing</button></div>`;
  } else if (SP.finished) {
    const k = award(a), p = albumScore(a);
    mid = `<div class="flip">${k ? `<div class="doneseal">${sealSvg(k, 170)}</div>` : ring(p, 'xl')}
      <div class="fl1">${k === 'banger' ? 'Certified Banger!' : k === 'sell' ? 'Sell this record' : 'Album finished'}</div>
      <div class="muted">${pct(p)} \u00b7 ${countsHtml(a)}</div>
      <div class="row" style="gap:8px;margin-top:18px;justify-content:center"><button class="btn" data-sp="close">Back to album</button><button class="btn primary" data-sp="next-album">Next album</button></div></div>`;
  } else {
    mid = `<div class="spcover">${cover(a, true)}</div>
      <div class="spside">${side ? 'Side ' + esc(side) + ' \u00b7 ' : ''}Track ${SP.i + 1} of ${tracks.length}</div>
      <div class="sptitle">${esc(t.title)}</div>
      <div class="spthumbs">${[0, 0.5, 1].map(v => `<button class="spt${t.score === v ? ' on' : ''}" data-spv="${v}" aria-label="${thumbName(v)}">${thumb(v)}</button>`).join('')}</div>
      <div class="row spnav"><button class="btn" data-sp="prev" ${SP.i === 0 ? 'disabled' : ''}>\u2039 Previous</button>
        <button class="btn" data-sp="lyrics">Lyrics</button>
        <button class="btn" data-sp="next" ${SP.i === tracks.length - 1 ? 'disabled' : ''}>Next \u203a</button></div>`;
  }
  SP.el.innerHTML = `<div class="sptop"><button class="iconbtn" data-sp="close" aria-label="Close"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      <div class="grow"><div class="small muted">Now spinning</div><div class="ellip" style="font-weight:700">${esc(a.title)}</div></div>
      <div id="spring">${ring(albumScore(a), '')}</div></div>
    <div class="dots">${tracks.map((x, k) => `<i class="${x.score === '' ? '' : x.score === 0 ? 'd0' : x.score === 0.5 ? 'd5' : 'd1'}${k === SP.i ? ' cur' : ''}"></i>`).join('')}</div>
    <div class="spbody">${mid}</div>`;
}
function spinGo(j) {
  const tracks = S.tracks[SP.a.id];
  if (j >= tracks.length) { SP.finished = true; renderSpin(); return; }
  const from = sideOf(tracks[SP.i].pos), to = sideOf(tracks[j].pos);
  SP.i = Math.max(0, j);
  SP.flip = from && to && from !== to && j > 0 ? to : null;
  renderSpin();
}
function spinClick(e) {
  const v = e.target.closest('[data-spv]');
  if (v) {
    const a = SP.a, t = S.tracks[a.id][SP.i], val = Number(v.dataset.spv);
    const wasDone = a.n && a.rated === a.n;
    applyTap(a, SP.i, t.score === val ? '' : val);
    buzz(); renderSpin();
    if (t.score !== '') {
      clearTimeout(SP.timer);
      SP.timer = setTimeout(() => {
        if (SP.el.hidden) return;
        if (a.n && a.rated === a.n && !wasDone) { SP.finished = true; renderSpin(); return; }
        const tr = S.tracks[a.id];
        let j = tr.findIndex((x, k) => k > SP.i && x.score === '');
        if (j < 0) j = SP.i + 1;
        spinGo(j);
      }, 450);
    }
    return;
  }
  const b = e.target.closest('[data-sp]'); if (!b) return;
  const act = b.dataset.sp;
  if (act === 'close') closeSpin(false);
  else if (act === 'prev') { SP.finished = false; SP.flip = null; SP.i = Math.max(0, SP.i - 1); renderSpin(); }
  else if (act === 'next') spinGo(SP.i + 1);
  else if (act === 'continue') { SP.flip = null; renderSpin(); }
  else if (act === 'lyrics') openLyrics(SP.a, SP.i);
  else if (act === 'next-album') {
    const n = nextAlbumAfter(SP.a);
    SP.el.hidden = true; document.body.style.overflow = '';
    if (n) { history.replaceState(route, ''); go({ tab: route.tab, band: route.band, album: n.row }, true); } else history.back();
  }
}

/* ================================================================ clicks shared across screens */

$('#view').addEventListener('click', e => {
  const sb = e.target.closest('[data-seal]');
  if (sb) { toast(sb.dataset.seal === 'banger' ? 'Certified Banger: 98% or more with every track scored' : 'Sell this Record: under 50% with every track scored'); return; }
  const sp = e.target.closest('[data-spin]');
  if (sp) { openSpin(S.byRow.get(Number(sp.dataset.spin))); return; }
  const sg = e.target.closest('[data-song]');
  if (sg) { const [row, i] = sg.dataset.song.split(':').map(Number); go({ tab: 'library', album: row, hl: i }); return; }
  if (e.target.closest('[data-allsides]')) { route = Object.assign({}, route, { all: 1 }); history.replaceState(route, ''); render(false); return; }
  if (e.target.closest('[data-oneside]')) { route = Object.assign({}, route); delete route.all; history.replaceState(route, ''); render(false); return; }
  const ly = e.target.closest('[data-lyr]');
  if (ly) { openLyrics(S.byRow.get(route.album), Number(ly.dataset.lyr)); return; }
  const seg = e.target.closest('.seg button');
  if (seg) {
    const a = S.byRow.get(route.album), row = seg.closest('.track'), i = Number(row.dataset.i);
    const t = S.tracks[a.id][i], v = Number(seg.dataset.v);
    const vb = viewBand(a), before = statsFor(a, vb);
    const prev = t.score, wasDone = before.n && before.rated === before.n;
    const next = prev === v ? '' : v;                   // tap a lit thumb again to clear it
    applyTap(a, i, next);
    buzz();
    const undo = () => { applyTap(a, i, prev); toast('Undone'); };
    const after = statsFor(a, vb);
    if (after.n && after.rated === after.n && !wasDone) {
      $('#done').innerHTML = doneCard(a);
      setTimeout(() => $('#done').scrollIntoView({ behavior: 'smooth', block: 'center' }), 150);
      const k = award(a);
      toast((k ? sealTitle(k) + '! ' : 'Album finished: ') + pct(albumScore(a)), { label: 'Undo', run: undo }, 5000);
      if (k === 'banger') { try { navigator.vibrate && navigator.vibrate([30, 60, 30, 60, 80]); } catch (e) {} }
    } else {
      toast(next === '' ? 'Cleared \u00b7 ' + t.title : thumbName(next) + ' \u00b7 ' + t.title, { label: 'Undo', run: undo }, 3500);
      if (prev === '' && next !== '') scrollToNext(a, i);
    }
    return;
  }
  const tb = e.target.closest('[data-taste]');
  if (tb) { S.taste = tb.dataset.taste; S.tasteAll = false; LS.set('taste', S.taste); $('#taste').innerHTML = tasteCard(); return; }
  if (e.target.closest('[data-taste-all]')) { S.tasteAll = true; $('#taste').innerHTML = tasteCard(); return; }
  const nx = e.target.closest('[data-next]');
  if (nx) { const n = nextAlbumAfter(S.byRow.get(Number(nx.dataset.next))); if (n) go({ tab: route.tab, band: route.band, album: n.row }); else toast('Nothing left to review here. Nice.'); return; }
  const sh = e.target.closest('[data-share]');
  if (sh) { shareAlbum(S.byRow.get(Number(sh.dataset.share)), sh); return; }
  const open = e.target.closest('[data-open]');
  if (open) { go({ tab: route.tab, band: route.band, album: Number(open.dataset.open) }); return; }
  const band = e.target.closest('[data-band]');
  if (band) { go({ tab: route.tab === 'home' ? 'library' : route.tab, band: band.dataset.band }); return; }
});

/* ================================================================ install + service worker */

let deferredInstall = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredInstall = e; if (route.tab === 'settings') render(); });

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').then(reg => {
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w && w.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) toast('A new version is ready', { label: 'Update', run: () => location.reload() });
      });
    });
  }).catch(() => {});
}

/* ================================================================ start */

(async function start() {
  // connection code in the link (#connect=CODE) - handy when it's emailed
  const m = location.hash.match(/connect=([\w-]+)/);
  if (m) { try { LS.set('conn', parseCode(m[1])); } catch (e) {} history.replaceState(null, '', location.pathname); }

  if (history.state && history.state.tab) route = history.state;   // reopened on the same screen
  history.replaceState(route, '');
  status();
  render();
  if (!API.conn()) return;
  try { S.credits = (await IDB.get('credits')) || {}; } catch (e) {}
  try {
    const snap = await IDB.get('snapshot');
    if (snap && snap.albums) { load(snap); render(); }
  } catch (e) {}
  if (navigator.onLine) refresh(true);
})();
