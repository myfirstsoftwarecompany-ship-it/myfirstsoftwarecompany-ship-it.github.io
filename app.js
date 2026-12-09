/* Album Reviews - phone app. Talks to the Google Sheet through its Apps Script web app. */
'use strict';

const APP_VERSION = '8.5.1';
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
      const r = indexedDB.open('album-reviews', 2);
      r.onupgradeneeded = () => {
        if (!r.result.objectStoreNames.contains('kv')) r.result.createObjectStore('kv');
        if (!r.result.objectStoreNames.contains('rel')) r.result.createObjectStore('rel');
      };
      r.onsuccess = () => { this.db = r.result; res(this.db); };
      r.onerror = () => rej(r.error);
    });
  },
  async get(k) { return this.read('kv', k); },
  async set(k, v) { return this.put('kv', k, v); },
  async read(store, k) {
    const db = await this.open();
    return new Promise((res, rej) => { const q = db.transaction(store).objectStore(store).get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  },
  async put(store, k, v) {
    const db = await this.open();
    return new Promise((res, rej) => { const t = db.transaction(store, 'readwrite'); t.objectStore(store).put(v, k); t.oncomplete = res; t.onerror = () => rej(t.error); });
  },
  async all(store) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const out = {}, q = db.transaction(store).objectStore(store).openCursor();
      q.onsuccess = () => { const c = q.result; if (c) { out[c.key] = c.value; c.continue(); } else res(out); };
      q.onerror = () => rej(q.error);
    });
  },
  async clear(store) {
    const db = await this.open();
    return new Promise((res, rej) => { const t = db.transaction(store, 'readwrite'); t.objectStore(store).clear(); t.oncomplete = res; t.onerror = () => rej(t.error); });
  }
};

/* ================================================================ Discogs (straight from the phone) */

const DISCOGS = 'https://api.discogs.com';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const account = () => LS.get('account', null);           // { token, username }
const keys = () => LS.get('keys', {});                   // { genius, audd } - stay on this phone

/** One request at a time, about 55 a minute (Discogs allows 60 with a token). Urgent requests jump the queue. */
const DG = {
  q: [], busy: false, last: 0, gap: 1100,
  write(path, value) {
    return new Promise((resolve, reject) => { this.q.push({ path, value, write: true, resolve, reject }); this.pump(); });
  },
  get(path, urgent) {
    return new Promise((resolve, reject) => {
      const job = { path, resolve, reject };
      if (urgent) this.q.unshift(job); else this.q.push(job);
      this.pump();
    });
  },
  async pump() {
    if (this.busy) return;
    this.busy = true;
    while (this.q.length) {
      const j = this.q.shift();
      try { j.resolve(j.write ? await this.post(j.path, j.value) : await this.fetch(j.path, 0)); } catch (e) { j.reject(e); }
    }
    this.busy = false;
  },
  async post(path, value) {
    const wait = this.last + this.gap - Date.now();
    if (wait > 0) await sleep(wait);
    this.last = Date.now();
    const tk = (account() || {}).token;
    await fetch(DISCOGS + path + '?' + new URLSearchParams({ value, token: tk }), { method: 'POST', mode: 'no-cors' });
  },
  async fetch(path, tries, token) {
    const wait = this.last + this.gap - Date.now();
    if (wait > 0) await sleep(wait);
    this.last = Date.now();
    const tk = token || (account() || {}).token;
    let res;
    try {
      res = await fetch(DISCOGS + path, { headers: tk ? { Authorization: 'Discogs token=' + tk } : {} });
    } catch (e) {
      if (!navigator.onLine) throw new Error('You’re offline.');
      // Discogs's "slow down" reply has no CORS header, so it looks like a network error: wait, then retry
      if (tries < 4) { await sleep(15000 * (tries + 1)); return this.fetch(path, tries + 1, token); }
      throw new Error('Couldn’t reach Discogs. Try again in a minute.');
    }
    if (res.status === 429 && tries < 4) { await sleep(20000); return this.fetch(path, tries + 1, token); }
    if (res.status === 401 || res.status === 403) throw new Error('Discogs didn’t accept the token. Check it in Settings.');
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('Discogs replied ' + res.status + '. Try again in a minute.');
    return res.json();
  }
};

/* ---------- names, formats, titles (same rules the sheet used) */

const SINGLE_ACTS_WITH_COMMAS = ['Emerson, Lake & Palmer', 'Crosby, Stills, Nash & Young', 'Earth, Wind & Fire', 'Blood, Sweat & Tears',
  'Peter, Paul And Mary', 'Sheena, Anika And Augusta', 'Defiance, Ohio', 'Tyler, The Creator', 'The World / Inferno Friendship Society',
  'I Love You, I Love You', 'Nelly F/ Paul Wall, Ali & Gipp'];

/** Turn a Discogs artist string into the list of bands on the release. */
function splitBands(artist, folder) {
  let s = String(artist || '').replace(/\s*\(\d+\)/g, '').replace(/\s+/g, ' ').trim();
  if (!s) return [];
  const isSplitFolder = /split/i.test(String(folder || ''));
  const keep = [];
  SINGLE_ACTS_WITH_COMMAS.forEach((name, i) => {
    const re = new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    s = s.replace(re, m => { keep[i] = m; return '\u0000' + i + '\u0000'; });
  });
  let parts = s.split(/\s+\/\s+|\s+\|\s+|\s+•\s+|,\s+|\s+vs\.?\s+|\s+x\s+/i);
  if (isSplitFolder) parts = [].concat(...parts.map(p => p.split(/\s+\+\s+|\s+plus\s+/i)));
  const out = [];
  parts.forEach(p => {
    p = p.replace(/\u0000(\d+)\u0000/g, (m, i) => keep[i]).split(' = ')[0].trim();
    if (p && !out.some(o => o.toLowerCase() === p.toLowerCase())) out.push(p);
  });
  return out;
}
const compRaw = (artist, folder) => /comp(il|li)ation|^comps?$/i.test(String(folder || '').trim()) || /^various\b/i.test(String(artist || '').trim());
const defaultBands = (artist, title, folder) => compRaw(artist, folder) ? [String(title || '').trim()] : splitBands(artist, folder);

/** "Artist / Artist" the way the Discogs CSV export writes it, without "(2)" suffixes. */
function artistString(artists) {
  artists = artists || [];
  let out = '';
  artists.forEach((a, i) => {
    out += String(a.name || '').replace(/\s*\(\d+\)$/, '').trim();
    if (i < artists.length - 1) {
      const j = String(a.join || ',').trim();
      out += j === ',' || j === '' ? ', ' : ' ' + j + ' ';
    }
  });
  return out.replace(/\s+/g, ' ').trim();
}
function formatString(formats) {
  return (formats || []).map(f => {
    const q = Number(f.qty) > 1 ? f.qty + 'x' : '';
    return [q + (f.name || '')].concat(f.descriptions || []).concat(f.text ? [f.text] : []).join(', ');
  }).join(' + ');
}
function uniqueTitle(labels, artist, title, folder) {
  let t = title;
  if (labels.has(artist + '\u0001' + t)) {
    t = title + ' [' + folder + ']';
    let n = 2;
    while (labels.has(artist + '\u0001' + t)) t = title + ' [' + folder + '] #' + (n++);
  }
  labels.add(artist + '\u0001' + t);
  return t;
}

/* ---------- track lists: drop the CD / download copy of the same songs */

const GENERIC_TITLES = /^(untitled|intro|outro|interlude|hidden track|silence|bonus track|\?+|-+)$/;
/** Compare titles loosely, keeping letters in every language: "Monarch" and "Monarch (한국어 버전)" are different songs. */
function normTitle(t) {
  return String(t).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/&/g, 'and').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
function medium(pos) {
  if (/^[A-Z]{1,2}\d*[A-Z]?$/.test(pos)) return 'vinyl';
  return pos.replace(/\d+[A-Z]?$/, '').replace(/[-.\s]+$/, '').replace(/\d+$/, '');
}
/** Drop a song only when it's listed again for another format (the CD or download copy).
    Same-title songs on the same record (one per side, or a version in another language) are kept. */
function dedupeTracks(list) {
  const seen = new Set(), firstMedium = {};
  return list.filter(t => {
    const k = normTitle(t.title), pos = String(t.pos).trim().toUpperCase(), med = medium(pos);
    const exact = k + '#' + pos;
    if (seen.has(exact)) return false;                                        // the very same line twice
    if (firstMedium[k] !== undefined && firstMedium[k] !== med) return false;  // the CD / download copy
    if (firstMedium[k] === undefined) firstMedium[k] = med;
    seen.add(exact); return true;
  });
}

const PARSE_V = 2;       // v2: alternate-language versions and same-title songs on one record are kept (v1 dropped them)
const relFresh = r => r && (r.v || 1) >= PARSE_V;

/** Everything the app keeps from one Discogs release: tracks (with their own artists), credits, cover. */
function parseRelease(d) {
  const raw = [];
  (d.tracklist || []).forEach(t => {
    if (t.type_ === 'heading') return;
    const ta = artistString(t.artists);
    if (t.type_ === 'index' && t.sub_tracks && t.sub_tracks.length) {
      t.sub_tracks.forEach(s => raw.push({ pos: String(s.position || ''), title: String(s.title || ''), artist: artistString(s.artists) || ta }));
    } else {
      raw.push({ pos: String(t.position || ''), title: String(t.title || ''), artist: ta });
    }
  });
  const img = (d.images || [])[0];
  return { tracks: dedupeTracks(raw), credits: buildCredits(d), cover: img ? (img.uri || img.uri150 || '') : '',
    genres: d.genres || [], styles: d.styles || [], at: Date.now(), v: PARSE_V };
}

function buildCredits(d) {
  const clean = s => String(s || '').replace(/\s*\(\d+\)$/, '').replace(/\*$/, '').trim();
  const people = {}, order = [];
  const add = (x, tracks) => {
    const name = clean(x.anv || x.name), role = String(x.role || '').trim();
    if (!name || !role) return;
    if (!people[name]) { people[name] = {}; order.push(name); }
    role.split(/,\s*(?![^[]*\])/).forEach(r => {
      r = r.trim(); if (!r) return;
      const set = people[name][r] || (people[name][r] = []);
      String(tracks || x.tracks || '').split(/,\s*/).filter(String).forEach(t => { if (set.indexOf(t) < 0) set.push(t); });
    });
  };
  (d.extraartists || []).forEach(x => add(x, x.tracks));
  (d.tracklist || []).forEach(t => {
    (t.extraartists || []).forEach(x => add(x, t.position));
    (t.sub_tracks || []).forEach(st => (st.extraartists || []).forEach(x => add(x, st.position)));
  });
  return {
    released: String(d.released_formatted || d.released || ''), country: String(d.country || ''),
    labels: (d.labels || []).map(l => clean(l.name) + (l.catno && !/^none$/i.test(l.catno) ? ' – ' + l.catno : '')),
    companies: (d.companies || []).map(c => ({ type: String(c.entity_type_name || ''), name: clean(c.name) })).filter(c => c.name),
    credits: order.map(n => ({ name: n, roles: Object.keys(people[n]).map(r => ({ role: r, tracks: people[n][r].join(', ') })) })),
    notes: String(d.notes || '').replace(/\[url=[^\]]*\]([\s\S]*?)\[\/url\]/g, '$1').replace(/\[(?:a|l|r|m)=([^\]]*)\]/g, '$1')
      .replace(/\[(?:a|l|r|m)\d+\]/g, '').replace(/\[\/?(?:b|i|u)\]/g, '').replace(/[ \t]{2,}/g, ' ').trim().slice(0, 2000),
    url: String(d.uri || '')
  };
}

/* ---------- moving your scores from the old Google Sheet (one time) */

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

async function importFromSheet(code) {
  const c = parseCode(code);
  let j;
  try {
    const res = await fetch(c.url + '?' + new URLSearchParams({ action: 'all', key: c.key }), { redirect: 'follow' });
    j = await res.json();
  } catch (e) { throw new Error('Couldn’t reach the sheet. Check the code and that the web app is still deployed.'); }
  if (!j.ok) throw new Error(j.error || 'The sheet said no.');
  let scores = 0, notes = 0;
  Object.keys(j.tracks || {}).forEach(id => j.tracks[id].forEach(r => {
    if (r[3] === '' || r[3] === null || r[3] === undefined) return;
    const k = id + '|' + r[1] + '|' + r[2];
    S.scores[k] = Number(r[3]); Store.mark('scores', k, Number(r[3])); scores++;
  }));
  (j.albums || []).forEach(a => {
    if (!a.note) return;
    const mine = S.albums.find(x => x.id === String(a.id) && !S.notes[x.row]);
    if (mine) { S.notes[mine.row] = a.note; Store.mark('notes', mine.row, a.note); notes++; }
  });
  await Store.flush();
  rebuild();
  return { scores, notes };
}

/* ---------- backups */

function exportBackup() {
  const data = { app: 'album-reviews', version: 1, username: (account() || {}).username || '', at: new Date().toISOString(), scores: S.scores, notes: S.notes, hidden: S.hidden };
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url; link.download = 'album-reviews-backup-' + new Date().toISOString().slice(0, 10) + '.json';
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  LS.set('lastBackup', Date.now());
}
async function importBackup(file) {
  const d = JSON.parse(await file.text());
  if (d.app !== 'album-reviews' || !d.scores) throw new Error('That isn’t an Album Reviews backup file.');
  Object.keys(d.scores).forEach(k => { S.scores[k] = d.scores[k]; Store.mark('scores', k, d.scores[k]); });
  Object.keys(d.notes || {}).forEach(k => { S.notes[k] = d.notes[k]; Store.mark('notes', k, d.notes[k]); });
  Object.keys(d.hidden || {}).forEach(k => { S.hidden[k] = d.hidden[k]; Store.mark('hidden', k, d.hidden[k]); });
  await Store.flush();
  rebuild();
  return Object.keys(d.scores).length;
}

/* ================================================================ state */

const S = {
  albums: [], byRow: new Map(), tracks: {}, byBand: {}, at: 0,
  all: [], hidden: {}, rel: {}, scores: {}, notes: {}, history: LS.get('history', []),
  folder: LS.get('folder', 'All'), sort: LS.get('sort', 'az'), q: '',
  loading: false, prefetching: false, loadMsg: '', lastError: '',
  nextPick: null, bandLimit: 120, status: LS.get('status', 'all'), lyrics: {}, taste: LS.get('taste', 'decade'), tasteAll: false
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

const skey = (id, t) => id + '|' + t.pos + '|' + t.title;

/** release data + your scores -> the track lists the screens use */
function applyRelease(id) {
  const r = S.rel[id]; if (!r) return;
  if (S.cloudPending && S.cloudPending[id]) applyCloudScores(id);
  S.tracks[id] = r.tracks.map(t => {
    const v = S.scores[skey(id, t)];
    return { pos: t.pos, title: t.title, artist: t.artist || '', score: v === undefined ? '' : v };
  });
}
function rebuild() {
  S.tracks = {};
  Object.keys(S.rel).forEach(applyRelease);
  S.albums = S.all.filter(a => !S.hidden[a.row]);          // hidden records stay out of every screen
  S.all.forEach(a => {
    a.note = S.notes[a.row] || '';
    const r = S.rel[a.id];
    if (r) { if (r.cover && !a.cover) a.cover = r.cover; if (r.styles && r.styles.length && !(a.styles || []).length) a.styles = r.styles; }
  });
  index();
}

/** Your whole collection from Discogs (100 records per request). */
async function loadCollection(silent) {
  const acct = account();
  if (!acct || S.loading) return;
  if (!navigator.onLine) { if (!silent) toast('You’re offline.'); return; }
  S.loading = true; S.loadMsg = 'Loading…'; status();
  try {
    const u = encodeURIComponent(acct.username);
    try { await findCloudField(); } catch (e) {}
    const fl = await DG.get(`/users/${u}/collection/folders`, true);
    const folders = {};
    ((fl && fl.folders) || []).forEach(f => folders[f.id] = f.name);
    const items = [];
    let page = 1, pages = 1;
    do {
      const d = await DG.get(`/users/${u}/collection/folders/0/releases?per_page=100&sort=artist&sort_order=asc&page=${page}`, true);
      ((d && d.releases) || []).forEach(x => items.push(x));
      pages = (d && d.pagination && d.pagination.pages) || 1;
      S.loadMsg = `Loading ${Math.min(page * 100, (d && d.pagination && d.pagination.items) || 0)}/${(d && d.pagination && d.pagination.items) || '?'}`; status();
      page++;
    } while (page <= pages);
    const labels = new Set();
    S.all = items.map(it => {
      const b = it.basic_information || {}, artist = artistString(b.artists);
      const folder = folders[it.folder_id] || 'Uncategorized';
      const title = uniqueTitle(labels, artist, String(b.title || '').trim(), folder);
      return { row: it.instance_id, id: String(it.id), folderId: it.folder_id, dnotes: it.notes || [], artist, title, year: b.year ? String(b.year) : '', folder,
        format: formatString(b.formats), bands: defaultBands(artist, title, folder), comp: compRaw(artist, folder),
        genres: b.genres || [], styles: b.styles || [], cover: b.cover_image || '', added: it.date_added || '' };
    });
    S.at = Date.now();
    await IDB.set('collection', { albums: S.all, at: S.at, username: acct.username });
    rebuild();
    const restored = restoreFromCloud();
    if (restored) { rebuild(); if (!silent) toast(`Restored ${fmtN(restored)} scores and notes from Discogs`); }
    cloudFlush();
    S.lastError = '';
    render();
    if (!silent) toast(`${fmtN(S.albums.length)} records loaded from Discogs`);
  } catch (e) {
    S.lastError = e.message;
    if (!silent || !S.albums.length) toast(e.message);
    if (!S.albums.length) render();
  } finally {
    S.loading = false; status();
  }
  prefetch();
}

/** One release's track list and credits (cached on the phone after the first time). */
async function getRelease(id, urgent) {
  if (relFresh(S.rel[id]) || (S.rel[id] && !navigator.onLine)) return S.rel[id];
  let d;
  try { d = await DG.get('/releases/' + encodeURIComponent(id), urgent); }
  catch (e) { if (S.rel[id]) return S.rel[id]; throw e; }        // keep the older copy if the refresh fails
  const r = d ? parseRelease(d) : { tracks: [], credits: null, cover: '', genres: [], styles: [], at: Date.now(), missing: true };
  S.rel[id] = r;
  IDB.put('rel', id, r).catch(() => {});
  applyRelease(id);
  S.all.filter(a => a.id === id).forEach(a => { if (r.cover && !a.cover) a.cover = r.cover; recount(a); });
  return r;
}

/** Quietly downloads every track list while the app is open (needed for song search, splits and "What's playing?"). */
async function prefetch() {
  if (S.prefetching || !account()) return;
  S.prefetching = true; status();
  try {
    const all = [...new Set(S.albums.map(a => a.id))];
    const ids = all.filter(id => !S.rel[id]).concat(all.filter(id => S.rel[id] && !relFresh(S.rel[id])));   // new first, then refresh old copies
    for (const id of ids) {
      if (!navigator.onLine || !account()) break;
      while (document.visibilityState !== 'visible') await sleep(3000);
      if (relFresh(S.rel[id])) continue;
      try {
        await getRelease(id, false);
        const open = route.album && S.byRow.get(route.album);
        if (open && open.id === id) render(false);
      } catch (e) { if (/token/.test(e.message)) break; await sleep(5000); }
      status();
    }
  } finally {
    S.prefetching = false; status();
  }
}

/* ================================================================ scores + notes (saved on this phone) */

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
const normName = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, 'and').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/^the\s+/, '').trim();

function bandScore(b) {
  const xs = (S.byBand[b] || []).map(a => albumScoreFor(a, b)).filter(x => x !== null);
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
}

/* ================================================================ safe storage (per Discogs account, never overwritten wholesale) */

/** Every change is written as a small edit on top of what's already saved, so a half-loaded app can never wipe your scores. */
const Store = {
  dirty: { scores: {}, notes: {}, hidden: {} },
  chain: Promise.resolve(),
  timer: null,
  mark(kind, key, value) {
    this.dirty[kind][key] = (value === undefined || value === '' || value === null) ? null : value;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 250);
  },
  flush() {
    this.chain = this.chain.then(() => this._flush()).catch(() => toast('Couldn’t save on this phone. Is storage full?'));
    return this.chain;
  },
  async _flush() {
    const user = S.user;
    if (!user) return;
    for (const kind of ['scores', 'notes', 'hidden']) {
      const d = this.dirty[kind], ks = Object.keys(d);
      if (!ks.length) continue;
      this.dirty[kind] = {};
      const cur = (await IDB.get(kind + ':' + user)) || {};
      ks.forEach(k => { if (d[k] === null) delete cur[k]; else cur[k] = d[k]; });
      await IDB.set(kind + ':' + user, cur);
    }
  },
  /** Load one person's saved data. Data saved by v8.0-8.3 (no account name) is adopted by the first account that opens the app. */
  async load(user) {
    const got = {};
    for (const kind of ['scores', 'notes', 'hidden']) got[kind] = (await IDB.get(kind + ':' + user)) || {};
    if (!(await IDB.get('legacyOwner'))) {
      let any = false;
      for (const kind of ['scores', 'notes', 'hidden']) {
        const old = await IDB.get(kind);
        if (old && Object.keys(old).length) { got[kind] = Object.assign({}, old, got[kind]); any = true; await IDB.set(kind + ':' + user, got[kind]); }
      }
      if (any) await IDB.set('legacyOwner', user);          // the old copy is left in place as a safety net
    }
    return got;
  }
};

/** Switch the app to one Discogs account's saved data. */
async function useAccount(user) {
  if (S.user && S.user !== user) await Store.flush();
  S.user = user;
  const d = await Store.load(user);
  S.scores = d.scores; S.notes = d.notes; S.hidden = d.hidden;
  S.cloudQ = LS.get('cloudq:' + user, {});
}

/* ================================================================ save to Discogs (custom "Album Reviews" field) */
/* Each record's scores and notes are written into a text field of your own Discogs collection, so they come back
   on any phone, after signing out, or if the phone's storage is cleared. Value: AR1|A1=1;A2=h;B1=0|your notes */

const CLOUD_FIELD = /album\s*reviews?/i;
const cloudInfo = () => LS.get('cloud:' + S.user, {});       // { fieldId, ok, checked, last }
const setCloud = o => LS.set('cloud:' + S.user, Object.assign(cloudInfo(), o));

async function findCloudField() {
  const u = encodeURIComponent(account().username);
  const d = await DG.get(`/users/${u}/collection/fields`, true);
  const f = ((d && d.fields) || []).find(x => CLOUD_FIELD.test(x.name || '') && /textarea/i.test(x.type || 'textarea'));
  setCloud({ fieldId: f ? f.id : null, checked: Date.now() });
  return f ? f.id : null;
}

function posToken(tracks, i) {
  const p = String(tracks[i].pos || '').replace(/[;=|\s]/g, '');
  return !p || tracks.filter(x => String(x.pos || '').replace(/[;=|\s]/g, '') === p).length > 1 ? '#' + (i + 1) : p;
}
function encodeCloud(a) {
  const tr = S.tracks[a.id] || [], parts = [];
  tr.forEach((t, i) => { if (t.score !== '') parts.push(posToken(tr, i) + '=' + (t.score === 0.5 ? 'h' : t.score)); });
  const note = String(S.notes[a.row] || '').replace(/\|/g, '/').slice(0, 1500);
  return ('AR1|' + parts.join(';') + (note ? '|' + note : '')).slice(0, 2000);
}
function decodeCloud(v) {
  v = String(v || '');
  if (!/^AR1\|/.test(v)) return null;
  const bits = v.split('|'), scores = {};
  (bits[1] || '').split(';').filter(Boolean).forEach(p => {
    const [k, x] = p.split('=');
    if (k && x !== undefined) scores[k] = x === 'h' ? 0.5 : Number(x);
  });
  return { scores, note: bits.slice(2).join('|') };
}

/** Scores read from Discogs fill in anything this phone doesn't have yet (this phone's own taps win). */
function restoreFromCloud() {
  const fid = cloudInfo().fieldId;
  if (!fid) return 0;
  let n = 0;
  S.cloudPending = S.cloudPending || {};
  S.all.forEach(a => {
    const f = (a.dnotes || []).find(x => x.field_id === fid);
    const c = f && decodeCloud(f.value);
    if (!c) return;
    a.cloudVal = f.value;
    if (c.note && !S.notes[a.row]) { S.notes[a.row] = c.note; Store.mark('notes', a.row, c.note); n++; }
    if (Object.keys(c.scores).length) S.cloudPending[a.id] = Object.assign(S.cloudPending[a.id] || {}, c.scores);
  });
  Object.keys(S.cloudPending).forEach(id => { n += applyCloudScores(id); });
  return n;
}
function applyCloudScores(id) {
  const pend = S.cloudPending && S.cloudPending[id], r = S.rel[id];
  if (!pend || !r) return 0;
  let n = 0;
  r.tracks.forEach((t, i) => {
    const v = pend[posToken(r.tracks, i)], k = skey(id, t);
    if (v !== undefined && !isNaN(v) && S.scores[k] === undefined) { S.scores[k] = v; Store.mark('scores', k, v); n++; }
  });
  delete S.cloudPending[id];
  return n;
}

let cloudTimer;
function queueCloud(a) {
  if (!S.user) return;
  S.cloudQ[a.row] = 1;
  LS.set('cloudq:' + S.user, S.cloudQ);
  clearTimeout(cloudTimer);
  cloudTimer = setTimeout(cloudFlush, 4000);
}
async function cloudFlush() {
  const fid = cloudInfo().fieldId, acct = account();
  if (!fid || !acct || !navigator.onLine || S.cloudBusy) return;
  S.cloudBusy = true;
  try {
    for (const row of Object.keys(S.cloudQ)) {
      const a = S.all.find(x => String(x.row) === String(row));
      if (!a || !S.tracks[a.id]) { if (!a) delete S.cloudQ[row]; continue; }
      const value = encodeCloud(a);
      if (value !== a.cloudVal) {
        await DG.write(`/users/${encodeURIComponent(acct.username)}/collection/folders/${a.folderId || 1}/releases/${a.id}/instances/${a.row}/fields/${fid}`, value);
        a.cloudVal = value;
        if (!S.cloudVerified) await cloudVerify(a, value, fid);
      }
      delete S.cloudQ[row];
      LS.set('cloudq:' + S.user, S.cloudQ);
    }
    setCloud({ last: Date.now() });
  } catch (e) {
    // try again later; the queue is kept on the phone
  } finally {
    S.cloudBusy = false; status();
  }
}
/** Read the value back once per session to be sure Discogs kept it. */
async function cloudVerify(a, value, fid) {
  const d = await DG.get(`/users/${encodeURIComponent(account().username)}/collection/releases/${a.id}`, true);
  const inst = ((d && d.releases) || []).find(x => String(x.instance_id) === String(a.row));
  const got = inst && (inst.notes || []).find(x => x.field_id === fid);
  const ok = !!got && got.value === value;
  S.cloudVerified = ok;
  setCloud({ ok, verifiedAt: Date.now() });
  if (!ok) toast('Saving to Discogs didn’t work. Your scores are still on this phone. See Settings.', null, 7000);
}
function queueAllForCloud() {
  S.all.forEach(a => { if ((S.tracks[a.id] || []).some(t => t.score !== '') || S.notes[a.row]) S.cloudQ[a.row] = 1; });
  LS.set('cloudq:' + S.user, S.cloudQ);
  return Object.keys(S.cloudQ).length;
}

/* ================================================================ scores + notes */

function setScore(a, t, value) {
  t.score = value;
  const k = skey(a.id, t);
  if (value === '') delete S.scores[k]; else S.scores[k] = value;
  Store.mark('scores', k, value);
  queueCloud(a);
  S.albums.forEach(x => { if (x.id === a.id) recount(x); });     // other copies of the same release
  S.history = [{ row: a.row, ts: Date.now() }].concat(S.history.filter(h => h.row !== a.row)).slice(0, 40);
  LS.set('history', S.history);
}

/* ---------- hiding records (the app only; Discogs is never changed) */

function setHidden(rows, hide) {
  rows.forEach(r => { if (hide) S.hidden[r] = Date.now(); else delete S.hidden[r]; Store.mark('hidden', r, hide ? S.hidden[r] : null); });
  rebuild();
}
function hideAlbum(a) {
  const back = route.album === a.row;
  setHidden([a.row], true);
  if (back) history.back(); else render(false);
  setTimeout(() => toast(`Hidden: ${a.title}`, { label: 'Undo', run: () => { setHidden([a.row], false); render(false); toast('Back in your list'); } }, 6000), 50);
}
/** Extra copies of the exact same Discogs release (e.g. one in "7\"" and one in "Wall Mount"): keep the first. */
function duplicateCopies() {
  const seen = new Set(), extra = [];
  S.all.forEach(a => {
    if (S.hidden[a.row]) return;
    if (seen.has(a.id)) extra.push(a); else seen.add(a.id);
  });
  return extra;
}

function saveNote(a, note) {
  if ((a.note || '') === note) return;
  a.note = note;
  if (note) S.notes[a.row] = note; else delete S.notes[a.row];
  Store.mark('notes', a.row, note);
  queueCloud(a);
}

function status() {
  const c = $('#syncChip');
  if (!account()) { c.className = 'sync off'; c.textContent = 'Not connected'; return; }
  if (S.loading) { c.className = 'sync wait'; c.textContent = S.loadMsg || 'Loading…'; return; }
  if (!navigator.onLine) { c.className = 'sync off'; c.textContent = 'Offline'; return; }
  if (S.prefetching) {
    const total = new Set(S.albums.map(a => a.id)).size, have = Object.keys(S.rel).filter(id => relFresh(S.rel[id])).length;
    c.className = 'sync wait'; c.textContent = `Tracks ${fmtN(have)}/${fmtN(total)}`; return;
  }
  if (S.lastError) { c.className = 'sync off'; c.textContent = 'Discogs problem'; return; }
  c.className = 'sync ok'; c.textContent = 'Saved';
}
$('#syncChip').onclick = () => {
  if (!account()) { go({ tab: 'settings' }); return; }
  if (S.lastError) { toast(S.lastError); return; }
  if (S.prefetching) { toast('Downloading track lists from Discogs in the background. Scores are saved on this phone as you tap.'); return; }
  toast('Your scores are saved on this phone. Back them up from Settings now and then.');
};
window.addEventListener('online', () => { status(); prefetch(); });
window.addEventListener('offline', status);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && account() && Date.now() - S.at > 6 * 3600 * 1000) loadCollection(true);   // new records show up on their own
});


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
  if (!account() && route.tab !== 'settings') { $('#title').textContent = 'Welcome'; v.innerHTML = welcome(); bindWelcome(); }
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
    <div class="row" style="margin-bottom:12px">${ring(null, 'l', '\u266b')}<div><div style="font-size:20px;font-weight:800">Album Reviews</div>
    <div class="muted small">Score your records track by track.</div></div></div>
    <p class="small" style="margin-top:0">Connect your Discogs account to load your collection. Everyone uses their own account, and scores stay on this phone.</p>
    <ol class="steps small">
      <li>Sign in at <a href="https://www.discogs.com/settings/developers" target="_blank" rel="noopener" style="color:var(--accent)">discogs.com/settings/developers</a>.</li>
      <li>Tap <b>Generate new token</b> and copy it.</li>
      <li>Paste it here.</li>
    </ol>
    ${canRemember() ? '<button class="btn primary" id="usesaved" style="width:100%;margin-top:14px">Use my saved Discogs sign-in</button><p class="muted small" style="text-align:center;margin:10px 0 0">or paste a token</p>' : ''}
    <form id="dform" onsubmit="return false">
    <input type="text" name="username" autocomplete="username" id="duser" hidden>
    <div class="field" style="margin-top:14px"><label>Discogs personal access token</label><input id="dtoken" name="password" type="password" autocomplete="current-password" placeholder="Paste your token"></div>
    <button class="btn ${canRemember() ? '' : 'primary'}" id="connect" style="width:100%">Connect Discogs</button></form>
  </div>`;
}
function bindWelcome() {
  const us = $('#usesaved');
  if (us) us.onclick = async () => {
    const back = await recallSignIn('optional');
    if (!back) { toast('No saved sign-in on this phone yet. Paste your token below.'); return; }
    $('#dtoken').value = back.token; $('#connect').click();
  };
  const btn = $('#connect'); if (!btn) return;
  btn.onclick = async () => {
    const token = ($('#dtoken').value || '').trim();
    if (!token) { toast('Paste your Discogs token first.'); return; }
    if (!navigator.onLine) { toast('You\u2019re offline.'); return; }
    btn.disabled = true; btn.textContent = 'Connecting\u2026';
    try {
      const me = await DG.fetch('/oauth/identity', 0, token);
      if (!me || !me.username) throw new Error('Discogs didn\u2019t accept the token.');
      const acct = { token, username: me.username };
      const sameAsBefore = S.user === me.username;
      LS.set('account', acct);
      await IDB.set('account', acct);                          // second copy, in case the browser clears the first
      const du = $('#duser'); if (du) du.value = me.username;
      rememberSignIn(acct);                                    // third copy, in the phone's password manager
      if (!sameAsBefore) {                                     // load this person's own saved scores (nothing is deleted)
        S.albums = []; S.all = []; S.tracks = {};
        await useAccount(me.username);
        const col = await IDB.get('collection');
        if (col && col.albums && col.username === me.username) { S.all = col.albums; S.at = col.at || 0; }
        rebuild();
      }
      protectStorage();
      toast('Connected as ' + me.username + '. Loading your collection\u2026');
      go({ tab: 'home' }, true);
      await loadCollection(true);
    } catch (e) {
      toast(e.message);
      btn.disabled = false; btn.textContent = 'Connect Discogs';
    }
  };
}

/* ================================================================ home */

function renderHome(v) {
  $('#title').textContent = 'Album Reviews';
  if (!S.albums.length) { v.innerHTML = S.loading || account() ? '<div class="empty"><div class="spinner"></div>Loading your collection…</div>' : ''; return; }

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

  const needKeep = canRemember() && !remembered(), needCloud = S.user && !cloudInfo().fieldId;
  const safety = (needKeep || needCloud) ? `<div class="card" id="safety" style="border-color:#ffb74d;cursor:pointer"><b>Protect your scores</b>
      <p class="small muted" style="margin:6px 0 0">${needKeep ? 'Your phone may sign you out after a few days unused. ' : ''}${needCloud ? 'Scores aren\u2019t backed up to Discogs yet. ' : ''}Tap to fix in Settings.</p></div>` : '';
  v.innerHTML = safety + `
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

    ${newCard()}
    <div id="taste">${tasteCard()}</div>
    ${awardsCard()}
    ${cont.length ? `<div class="card list"><h2>Pick up where you left off</h2>${cont.map(a => item(a, `${a.rated} of ${a.n} scored`)).join('')}</div>` : ''}
    ${topAlbums.length ? `<div class="card list"><h2>Top albums</h2>${topAlbums.map((a, i) => item(a, a.bands.join(' / '), i + 1)).join('')}</div>` : ''}
    ${topBands.length ? `<div class="card list"><h2>Top bands</h2>${topBands.map((b, i) => `
      <button class="item" style="width:100%;text-align:left" data-band="${esc(b[0])}"><span class="rank">${i + 1}</span>
      <span class="grow"><span class="ellip" style="display:block">${esc(b[0])}</span><span class="muted small">${b[2]} album${b[2] === 1 ? '' : 's'} reviewed</span></span>${pill(b[1])}</button>`).join('')}</div>` : ''}
    <p class="muted small" style="text-align:center">${S.at ? 'Collection loaded from Discogs ' + timeAgo(S.at) : ''}</p>`;

  const sf = $('#safety'); if (sf) sf.onclick = () => go({ tab: 'settings' });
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
/** The latest records added to your Discogs collection. */
function newCard() {
  const recent = S.albums.filter(a => a.added).sort((x, y) => String(y.added).localeCompare(String(x.added))).slice(0, 5);
  if (!recent.length) return '';
  const when = d => { const t = Date.parse(d); return isNaN(t) ? '' : 'added ' + timeAgo(t); };
  return `<div class="card list"><h2>New in your collection</h2>${recent.map(a => item(a, [a.bands.join(' / '), when(a.added)].filter(Boolean).join(' \u00b7 '))).join('')}</div>`;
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
  const d = Math.round(h / 24); if (d < 45) return d === 1 ? 'yesterday' : d + ' days ago';
  const mo = Math.round(d / 30.4); if (mo < 12) return mo + ' months ago';
  const y = Math.round(d / 365); return y === 1 ? 'a year ago' : y + ' years ago';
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
        <span class="row" style="gap:8px;flex-wrap:wrap"><button class="btn sharebtn" data-spalbum="${a.row}" title="Play the album on Spotify"><svg viewBox="0 0 24 24" class="spl"><circle cx="12" cy="12" r="10"/><path d="M7 9.5c3.4-1 7.2-.6 10 1M7.6 12.6c2.8-.8 5.8-.4 8.2.9M8.3 15.5c2.2-.6 4.3-.3 6.2.7"/></svg>Spotify</button><button class="btn sharebtn" data-share="${a.row}"><svg viewBox="0 0 24 24"><circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="M8.2 10.8l7.6-4.4M8.2 13.2l7.6 4.4"/></svg>Share</button><button class="btn sharebtn" data-hide="${a.row}" title="Hide this record in the app (Discogs isn\u2019t changed)"><svg viewBox="0 0 24 24"><path d="M3 3l18 18M10.6 10.6a2 2 0 002.8 2.8M9.9 5.1A9.8 9.8 0 0112 5c5 0 9 5 10 7a17 17 0 01-3.2 4.2M6.6 6.6C4.4 8 2.8 10.2 2 12c1 2 5 7 10 7a9.6 9.6 0 004.4-1"/></svg>Hide</button></span></div>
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
      <div class="muted small" id="noteState">Saved on this phone.</div></div>
    <div class="about" id="about">${S.rel[a.id] ? aboutHtml(S.rel[a.id].credits || {}) : '<div class="meta">About this record: loading from Discogs\u2026</div>'}</div>`;
  if (!S.rel[a.id] && tracks) loadCredits(a);
  const ta = $('#note');
  let nt;
  const saveNote_ = () => { clearTimeout(nt); saveNote(a, ta.value.trim()); $('#noteState').textContent = 'Saved on this phone.'; };
  ta.oninput = () => { clearTimeout(nt); $('#noteState').textContent = 'Typing\u2026'; nt = setTimeout(saveNote_, 800); };
  ta.onblur = saveNote_;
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
  return `<div class="track ${cls}" data-i="${i}"><button class="pl" data-play="${i}" aria-label="Play ${esc(t.title)} on Spotify" title="Play on Spotify"><svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z"/></svg><span>${esc(t.pos)}</span></button><span class="tt">${esc(t.title)}${showArtist && t.artist ? `<span class="ta">${esc(t.artist)}</span>` : ''}</span>
    <button class="lyr" data-lyr="${i}" aria-label="Lyrics for ${esc(t.title)}" title="Lyrics"><svg viewBox="0 0 24 24"><path d="M4 6h16M4 10h16M4 14h10M4 18h7"/><path d="M18 13v6.2a1.8 1.8 0 11-1.6-1.8"/></svg></button>
    <span class="seg">${[0, 0.5, 1].map((v, k) => `<button class="s${['0', '5', '1'][k]}${on(v)}" data-v="${v}" aria-label="${thumbName(v)}" aria-pressed="${t.score === v}">${thumb(v)}</button>`).join('')}</span></div>`;
}
async function loadTracks(a) {
  if (!navigator.onLine) { $('#tracks').innerHTML = '<div class="empty">This track list hasn\u2019t been downloaded yet. Connect to the internet to load it.</div>'; return; }
  try {
    await getRelease(a.id, true);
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

function cloudCard() {
  const c = cloudInfo(), q = Object.keys(S.cloudQ || {}).length;
  const head = '<div class="card"><h2>Save scores to Discogs</h2>';
  if (!c.fieldId) return head + `
    <p class="small" style="margin-top:0">Keep a copy of your scores and notes in your own Discogs collection, so they come back when you sign in on any
      phone, even if this one is lost or cleared. One-time setup on the Discogs website (on a computer is easiest):</p>
    <ol class="steps small">
      <li>Go to your <b>Collection</b> and open its <b>settings</b> (the gear), then <b>Custom fields</b> (sometimes called Notes fields).</li>
      <li><b>Add a field</b>: type <b>Textarea</b>, name <b>Album Reviews</b>. Save.</li>
      <li>Come back here and tap <b>Check again</b>.</li>
    </ol>
    <button class="btn primary" id="cloudcheck">Check again</button>
    <p class="muted small" style="margin-bottom:0">The app only ever writes to that one field.</p></div>`;
  return head + `
    <div class="kv"><span>Status</span><span style="color:${c.ok === false ? '#ef9a9a' : '#9ccc65'}">${c.ok === false ? 'Not saving' : c.ok ? 'Saving to Discogs' : 'Set up'}</span></div>
    <div class="kv"><span>Waiting to save</span><span>${q}</span></div>
    <div class="kv"><span>Last saved</span><span>${c.last ? timeAgo(c.last) : '\u2014'}</span></div>
    ${c.ok === false ? '<p class="small" style="color:#ef9a9a">Discogs didn\u2019t keep the last save. Your scores are safe on this phone; tap Save everything now to try again, and send me what happens.</p>' : ''}
    <p class="muted small">Scores and notes are written to the <b>Album Reviews</b> field of each record a few seconds after you change them, and read back whenever your collection loads.</p>
    <button class="btn" id="cloudall">Save everything now</button></div>`;
}

function hiddenCard() {
  const hid = S.all.filter(a => S.hidden[a.row]).sort((x, y) => S.hidden[y.row] - S.hidden[x.row]);
  const dups = duplicateCopies();
  return `<div class="card"><h2>Hidden records</h2>
    <p class="muted small" style="margin-top:0">Hide a record from its album page (the eye button). Hidden records leave every list and total
      on this phone only; your Discogs collection isn\u2019t changed.</p>
    ${dups.length ? `<p class="small" style="margin:0 0 8px">${dups.length} extra cop${dups.length === 1 ? 'y' : 'ies'} of the same Discogs release (same pressing in two folders, for example).</p>
      <button class="btn" id="hidedups">Hide ${dups.length} extra cop${dups.length === 1 ? 'y' : 'ies'}</button>` : ''}
    ${hid.length ? `<div class="list" style="margin-top:10px">${hid.map(a => `<div class="item">${cover(a)}
      <span class="grow"><span class="ellip" style="display:block;font-weight:600">${esc(a.title)}</span><span class="muted small ellip" style="display:block">${esc(a.bands.join(' / '))} \u00b7 ${esc(a.folder)}</span></span>
      <button class="btn" style="padding:7px 12px" data-unhide="${a.row}">Unhide</button></div>`).join('')}</div>`
      : '<p class="muted small" style="margin-bottom:0">Nothing hidden.</p>'}</div>`;
}

function keepCard(installed) {
  const ok = remembered();
  return `<div class="card"><h2>Stay signed in</h2>
    ${canRemember() ? `<div class="kv"><span>Sign-in saved to your phone</span><span style="color:${ok ? 'var(--good,#8bc34a)' : '#ef9a9a'}">${ok ? 'Yes' : 'Not yet'}</span></div>
      <p class="muted small">If your phone clears the app\u2019s data after a few days unused, the app signs you back in from your phone\u2019s password manager and brings your scores back from Discogs.</p>
      ${ok ? '' : '<button class="btn primary" id="keepsignin">Keep me signed in</button>'}`
    : `<p class="muted small" style="margin-top:0">This browser can\u2019t keep the sign-in outside the app. When your phone offers to save the password, tap <b>Save</b>, so the token fills itself in next time.</p>`}
    ${installed ? '' : '<p class="small" style="color:#ffcc80;margin-bottom:0">You\u2019re using the app in a browser tab. Browsers clear tabs\u2019 data much sooner. Install it to your Home Screen (browser menu \u2192 <b>Install app</b> / <b>Add to Home Screen</b>) and open it from there.</p>'}
  </div>`;
}

function renderSettings(v) {
  $('#title').textContent = 'Settings';
  const acct = account(), k = keys();
  const installed = window.matchMedia('(display-mode: standalone)').matches;
  const total = new Set(S.albums.map(a => a.id)).size, have = Object.keys(S.rel).filter(id => relFresh(S.rel[id]) && S.albums.some(a => a.id === id)).length;
  const lb = LS.get('lastBackup', 0), scored = Object.keys(S.scores).length;
  v.innerHTML = `
    <div class="card"><h2>Discogs</h2>
      ${acct ? `<div class="kv"><span>Signed in as</span><span>${esc(acct.username)}</span></div>
        <div class="kv"><span>Records</span><span>${fmtN(S.albums.length)}${S.all.length > S.albums.length ? ` <span class="muted">(${fmtN(S.all.length - S.albums.length)} hidden)</span>` : ''}</span></div>
        <div class="kv"><span>Track lists downloaded</span><span>${fmtN(have)} of ${fmtN(total)}</span></div>
        <div class="kv"><span>Collection loaded</span><span>${S.at ? timeAgo(S.at) : '\u2014'}</span></div>
        ${S.lastError ? `<p class="small" style="color:#ef9a9a">${esc(S.lastError)}</p>` : ''}
        <p class="muted small">New records you add on Discogs show up on their own (checked every few hours), or reload now.</p>
        <div class="row" style="flex-wrap:wrap;gap:8px"><button class="btn primary" id="reload">Reload collection</button></div>`
      : '<p class="muted">Not connected yet.</p>'}
      <div class="field" style="margin-top:14px"><label>${acct ? 'Switch account or change token' : 'Discogs personal access token'}</label>
        <input id="dtoken" name="password" type="password" autocomplete="current-password" placeholder="Token from discogs.com/settings/developers"></div>
      <button class="btn" id="connect">${acct ? 'Use this token' : 'Connect Discogs'}</button>
      ${acct ? '<p class="muted small" style="margin-bottom:0">Each Discogs account keeps its own scores on this phone. Switching accounts never deletes anything.</p>' : ''}</div>

    ${acct ? keepCard(installed) : ''}

    ${acct ? cloudCard() : ''}

    ${acct ? hiddenCard() : ''}

    ${spotifyCard()}

    <div class="card"><h2>Lyrics (Genius)</h2>
      <p class="muted small" style="margin-top:0">At genius.com/api-clients: <b>New API Client</b> (website and redirect URI can both be
        <span style="user-select:all">${esc(location.origin + location.pathname.replace(/[^/]*$/, ''))}</span>), then <b>Generate Access Token</b>.</p>
      <div class="field"><label>Client access token ${k.genius ? '(saved)' : ''}</label><input id="gtoken" type="password" autocomplete="off" placeholder="${k.genius ? 'Leave blank to keep it' : 'Paste the token'}"></div>
      <button class="btn" id="savegenius">Save</button></div>

    <div class="card"><h2>What\u2019s playing? (AudD)</h2>
      <p class="muted small" style="margin-top:0">Sign up at dashboard.audd.io and copy your API token. The first 300 songs are free.</p>
      <div class="field"><label>AudD API token ${k.audd ? '(saved)' : ''}</label><input id="atoken" type="password" autocomplete="off" placeholder="${k.audd ? 'Leave blank to keep it' : 'Paste the token'}"></div>
      <button class="btn" id="saveaudd">Save</button></div>

    <div class="card"><h2>Backup</h2>
      <p class="muted small" style="margin-top:0">${S.persisted ? 'This phone keeps the app\u2019s storage protected. ' : ''}Scores and notes live on this phone (${fmtN(scored)} track scores). Save a backup file now and then, and to move to a new phone.
        ${lb ? 'Last backup ' + timeAgo(lb) + '.' : 'No backup yet.'}</p>
      <div class="row" style="flex-wrap:wrap;gap:8px"><button class="btn primary" id="export">Save backup file</button>
        <label class="btn" style="cursor:pointer">Restore backup<input id="import" type="file" accept="application/json,.json" hidden></label></div></div>

    ${acct ? `<div class="card"><h2>Bring scores from the Google Sheet</h2>
      <p class="muted small" style="margin-top:0">Only for the original sheet version. In the sheet: Album Reviews &gt; Connect phone app, then paste the code here.
        Your scores and notes are copied onto this phone once; the sheet isn\u2019t needed after that.</p>
      <div class="field"><textarea id="code" placeholder="Paste the connection code"></textarea></div>
      <button class="btn" id="sheetimport">Import from sheet</button></div>` : ''}

    ${installed ? '' : `<div class="card"><h2>Install on your phone</h2>
      <p class="muted small" style="margin-top:0"><b>Android (Chrome):</b> menu \u22ee &gt; <b>Add to home screen</b> &gt; Install.<br>
      <b>iPhone (Safari):</b> Share button &gt; <b>Add to Home Screen</b>.</p>
      <button class="btn" id="install" hidden>Install app</button></div>`}
    <p class="muted small" style="text-align:center">Album Reviews ${APP_VERSION} \u00b7 <a href="privacy.html" style="color:inherit">Privacy</a></p>`;

  bindWelcome();
  bindSpotifyCard();
  const cc = $('#cloudcheck');
  if (cc) cc.onclick = async () => {
    cc.disabled = true; cc.textContent = 'Checking\u2026';
    try {
      const id = await findCloudField();
      if (id) { const n = queueAllForCloud(); toast(`Found it. Saving ${n} record${n === 1 ? '' : 's'} to Discogs\u2026`); cloudFlush(); const r = restoreFromCloud(); if (r) rebuild(); }
      else toast('No \u201cAlbum Reviews\u201d text field yet. Check the name and that it\u2019s a Textarea field.');
    } catch (e) { toast(e.message); }
    render(false);
  };
  const ca = $('#cloudall');
  if (ca) ca.onclick = () => { S.cloudVerified = false; const n = queueAllForCloud(); toast(`Saving ${n} record${n === 1 ? '' : 's'} to Discogs\u2026`); cloudFlush().then(() => render(false)); };
  const dupBtn = $('#hidedups');
  if (dupBtn) dupBtn.onclick = () => {
    const extra = duplicateCopies();
    setHidden(extra.map(a => a.row), true); render(false);
    toast(`Hid ${extra.length} extra cop${extra.length === 1 ? 'y' : 'ies'}`, { label: 'Undo', run: () => { setHidden(extra.map(a => a.row), false); render(false); } }, 8000);
  };
  document.querySelectorAll('[data-unhide]').forEach(b => b.onclick = () => { setHidden([Number(b.dataset.unhide)], false); render(false); toast('Back in your list'); });
  const rl = $('#reload'); if (rl) rl.onclick = () => loadCollection(false);
  const ks = $('#keepsignin'); if (ks) ks.onclick = async () => { const ok = await rememberSignIn(account()); toast(ok ? 'Saved. You\u2019ll stay signed in.' : 'Your phone didn\u2019t save it. Try again and tap Save.'); render(); };
  const saveKey = (name, input, label) => {
    const val = ($(input).value || '').trim();
    if (!val) { toast('Paste the token first.'); return; }
    LS.set('keys', Object.assign(keys(), { [name]: val }));
    S.lyrics = {};
    toast(label + ' token saved'); render(false);
  };
  $('#savegenius').onclick = () => saveKey('genius', '#gtoken', 'Genius');
  $('#saveaudd').onclick = () => saveKey('audd', '#atoken', 'AudD');
  $('#export').onclick = () => { exportBackup(); toast('Backup saved to your downloads'); setTimeout(() => render(false), 300); };
  $('#import').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    try { const n = await importBackup(f); toast(`Restored ${fmtN(n)} track scores`); render(false); } catch (err) { toast(err.message); }
  };
  const si = $('#sheetimport');
  if (si) si.onclick = async () => {
    si.disabled = true; si.textContent = 'Importing\u2026';
    try { const r = await importFromSheet($('#code').value); toast(`Imported ${fmtN(r.scores)} track scores and ${fmtN(r.notes)} notes`); render(false); }
    catch (err) { toast(err.message); si.disabled = false; si.textContent = 'Import from sheet'; }
  };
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
    const r = await getRelease(a.id, true);
    if (route.album === a.row) { const el = $('#about'); if (el) el.innerHTML = aboutHtml(r.credits || {}); }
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
/** Find the song with the official Genius API (from this phone, with your token). */
async function geniusFind(artists, title) {
  const tok = keys().genius;
  if (!tok) throw new Error('Add your Genius token in Settings to see lyrics.');
  const clean = x => normTitle(String(x || '').replace(/\(.*?\)|\[.*?\]/g, ' ').replace(/\s+-\s+(?:\d{4}\s+)?(?:remaster|live|single|demo|mono|stereo|version|mix|edit).*$/i, ''));
  const nt = clean(title), na = artists.map(x => normTitle(x).replace(/^the /, ''));
  const near = (x, y) => x && y && (x === y || (Math.min(x.length, y.length) > 3 && (x.includes(y) || y.includes(x))));
  const queries = artists.map(x => x + ' ' + title).concat([title]);
  let fallback = null;
  for (const q of queries) {
    let res;
    try { res = await fetch('https://api.genius.com/search?q=' + encodeURIComponent(q) + '&access_token=' + encodeURIComponent(tok)); }
    catch (e) { throw new Error(navigator.onLine ? 'Genius didn\u2019t answer this app. Try again in a minute.' : 'You\u2019re offline.'); }
    if (res.status === 401) throw new Error('Genius didn\u2019t accept the token. Check it in Settings.');
    if (res.status === 429) throw new Error('Genius is busy. Try again in a minute.');
    if (!res.ok) continue;
    const j = await res.json();
    const hits = ((j.response && j.response.hits) || []).filter(h => h.type === 'song' && h.result).map(h => h.result);
    for (const h of hits) {
      const ht = clean(h.title), ha = normTitle((h.primary_artist && h.primary_artist.name) || h.artist_names || '').replace(/^the /, '');
      const songOk = near(ht, nt);
      if (songOk && (!na.length || na.some(x => near(x, ha)))) return { found: true, id: h.id, url: h.url, title: h.title, artist: h.artist_names || '' };
      if (songOk && !fallback) fallback = h;
    }
  }
  if (fallback) return { found: true, maybe: true, id: fallback.id, url: fallback.url, title: fallback.title, artist: fallback.artist_names || '' };
  return { found: false, search: 'https://genius.com/search?q=' + encodeURIComponent(((artists[0] || '') + ' ' + title).trim()) };
}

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
    const r = S.lyrics[key] || await geniusFind(artists, t.title);
    S.lyrics[key] = r;
    if ($('#listen').hidden) return;
    if (!r.found) {
      listenUI(head + '<p class="muted">Genius doesn\u2019t seem to have this song.</p>' +
        foot(`<a class="btn grow" href="${esc(r.search || 'https://genius.com/search?q=' + encodeURIComponent((t.artist || a.bands[0] || '') + ' ' + t.title))}" target="_blank" rel="noopener">Search Genius</a>`));
    } else {
      listenUI(head + (r.maybe ? `<p class="muted small" style="margin:-4px 0 8px">Closest match on Genius: ${esc(r.artist)} \u2013 ${esc(r.title)}</p>` : '') + geniusFrame(r) + foot(`<a class="btn grow" href="${esc(r.url)}" target="_blank" rel="noopener">Open on Genius</a>`));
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
  if (!keys().audd) { toast('Add your AudD token in Settings to identify songs.'); go({ tab: 'settings' }); return; }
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
    const r = await auddIdentify(blob);
    if (L.cancelled) return;
    if (!r.found) { listenUI(resultCard('none')); return; }
    listenUI(resultHtml(r, findInCollection(r)));
    buzz();
  } catch (e) {
    if (!L.cancelled) listenUI(resultCard('error', e.message));
  }
}

async function auddIdentify(blob) {
  const mime = String(blob.type || 'audio/webm').split(';')[0];
  const ext = /mp4|aac|m4a/.test(mime) ? 'm4a' : /ogg/.test(mime) ? 'ogg' : 'webm';
  const fd = new FormData();
  fd.append('api_token', keys().audd); fd.append('return', 'spotify'); fd.append('file', blob, 'clip.' + ext);
  let res;
  try { res = await fetch('https://api.audd.io/', { method: 'POST', body: fd }); }
  catch (e) { throw new Error(navigator.onLine ? 'Couldn\u2019t reach the recognition service. Try again.' : 'You\u2019re offline.'); }
  let j;
  try { j = await res.json(); } catch (e) { throw new Error('The recognition service didn\u2019t answer. Try again.'); }
  if (j.status !== 'success') throw new Error('Recognition service: ' + ((j.error && j.error.error_message) || 'unknown error'));
  if (!j.result) return { found: false };
  const r = j.result, imgs = (r.spotify && r.spotify.album && r.spotify.album.images) || [];
  return { found: true, artist: r.artist || '', title: r.title || '', album: r.album || '', year: String(r.release_date || '').slice(0, 4), art: imgs.length ? imgs[0].url : '' };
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
  SP.a = a; SP.flip = null; SP.finished = false; SP.played = null;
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
        <button class="btn" data-sp="spotify" aria-label="Play on Spotify" title="Play on Spotify"><svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z"/></svg></button>
        <button class="btn" data-sp="lyrics">Lyrics</button>
        <button class="btn" data-sp="next" ${SP.i === tracks.length - 1 ? 'disabled' : ''}>Next \u203a</button></div>`;
  }
  SP.el.innerHTML = `<div class="sptop"><button class="iconbtn" data-sp="close" aria-label="Close"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      <div class="grow"><div class="small muted">Now spinning</div><div class="ellip" style="font-weight:700">${esc(a.title)}</div></div>
      <div id="spring">${ring(albumScore(a), '')}</div></div>
    <div class="dots">${tracks.map((x, k) => `<i class="${x.score === '' ? '' : x.score === 0 ? 'd0' : x.score === 0.5 ? 'd5' : 'd1'}${k === SP.i ? ' cur' : ''}"></i>`).join('')}</div>
    <div class="spbody">${mid}</div>`;
  spinAutoPlay();
}
/** With Spotify connected, Listen & rate follows along: each new track starts playing. */
function spinAutoPlay() {
  const s = spotify();
  if (!s || !s.access || !LS.get('spAuto', true) || SP.flip || SP.finished || SP.el.hidden) return;
  const key = SP.a.row + ':' + SP.i;
  if (SP.played === key) return;
  SP.played = key;
  playOnSpotify('track', SP.a, S.tracks[SP.a.id][SP.i], true);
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
  else if (act === 'spotify') playOnSpotify('track', SP.a, S.tracks[SP.a.id][SP.i]);
  else if (act === 'next-album') {
    const n = nextAlbumAfter(SP.a);
    SP.el.hidden = true; document.body.style.overflow = '';
    if (n) { history.replaceState(route, ''); go({ tab: route.tab, band: route.band, album: n.row }, true); } else history.back();
  }
}

/* ================================================================ Spotify */
/* Without setup, play buttons open the song's search in the Spotify app (free or Premium).
   With Spotify connected (Premium; the app owner's free developer Client ID), they start the exact track playing. */

const spotify = () => LS.get('spotify', null);            // { clientId, access, refresh, exp }
const appBase = () => location.origin + location.pathname.replace(/[^/]*$/, '');
const spSearchUrl = q => 'https://open.spotify.com/search/' + encodeURIComponent(q.trim());
const leadArtist = (a, t) => (t && t.artist ? splitArtists(t.artist)[0] : (isComp(a) ? '' : a.bands[0])) || '';
const plainTitle = a => a.title.replace(/\s*\[[^\]]*\](\s*#\d+)?$/, '');
const trackQuery = (a, t) => `${leadArtist(a, t)} ${t.title}`;
const albumQuery = a => `${isComp(a) ? '' : a.bands[0]} ${plainTitle(a)}`;

function openExternal(url) {
  const l = document.createElement('a');
  l.href = url; l.target = '_blank'; l.rel = 'noopener';
  document.body.appendChild(l); l.click(); l.remove();
}
function b64url(bytes) {
  let s = ''; bytes.forEach(b => s += String.fromCharCode(b));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Sign in with Spotify (PKCE: no secret needed in the app). */
async function spConnect(clientId) {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  LS.set('spPending', { clientId, verifier, at: Date.now() });
  location.href = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: appBase(), code_challenge_method: 'S256', code_challenge: challenge,
    scope: 'user-modify-playback-state user-read-playback-state'
  });
}
async function spTokenCall(params) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params)
  });
  return r.json();
}
/** Back from Spotify's sign-in page with ?code=... */
async function spFinishLogin() {
  const p = new URLSearchParams(location.search), code = p.get('code'), err = p.get('error');
  if (!code && !err) return false;
  history.replaceState(null, '', location.pathname);
  const pend = LS.get('spPending', null);
  LS.set('spPending', null);
  if (err || !pend) { toast('Spotify wasn’t connected' + (err ? ' (' + err + ')' : '')); return true; }
  try {
    const j = await spTokenCall({ grant_type: 'authorization_code', code, redirect_uri: appBase(), client_id: pend.clientId, code_verifier: pend.verifier });
    if (!j.access_token) throw new Error(j.error_description || j.error || 'no token');
    LS.set('spotify', { clientId: pend.clientId, access: j.access_token, refresh: j.refresh_token, exp: Date.now() + (j.expires_in - 60) * 1000 });
    toast('Spotify connected. Play buttons now start the song.');
  } catch (e) { toast('Spotify wasn’t connected: ' + e.message); }
  return true;
}
async function spToken() {
  const s = spotify();
  if (!s || !s.access) return null;
  if (Date.now() < s.exp) return s.access;
  try {
    const j = await spTokenCall({ grant_type: 'refresh_token', refresh_token: s.refresh, client_id: s.clientId });
    if (!j.access_token) throw new Error('expired');
    LS.set('spotify', Object.assign(s, { access: j.access_token, refresh: j.refresh_token || s.refresh, exp: Date.now() + (j.expires_in - 60) * 1000 }));
    return j.access_token;
  } catch (e) {
    LS.set('spotify', Object.assign(s, { access: null }));
    return null;
  }
}
async function spApi(path, opts) {
  const tok = await spToken();
  if (!tok) throw new Error('reconnect');
  opts = opts || {};
  const headers = { Authorization: 'Bearer ' + tok };
  if (opts.body) headers['Content-Type'] = 'application/json';
  return fetch('https://api.spotify.com/v1' + path, Object.assign({}, opts, { headers }));
}

/** The exact track (or album) on Spotify, matched by title and artist. */
async function spFind(kind, a, t) {
  const artist = kind === 'track' ? leadArtist(a, t) : (isComp(a) ? '' : a.bands[0]);
  const name = kind === 'track' ? t.title : plainTitle(a);
  const nn = normTitle(name.replace(/\(.*?\)|\[.*?\]/g, ' ')) || normTitle(name), na = normName(artist);
  const near = (x, y) => x && y && (x === y || (Math.min(x.length, y.length) > 3 && (x.includes(y) || y.includes(x))));
  const queries = [`${kind}:${name}` + (artist ? ` artist:${artist}` : ''), `${artist} ${name}`];
  let loose = null;
  for (const q of queries) {
    const r = await spApi(`/search?type=${kind}&limit=10&q=${encodeURIComponent(q.trim())}`);
    if (r.status === 401) throw new Error('reconnect');
    if (!r.ok) continue;
    const items = (((await r.json())[kind + 's'] || {}).items) || [];
    for (const it of items) {
      if (!it) continue;
      const titleOk = near(normTitle(it.name.replace(/\(.*?\)|\[.*?\]/g, ' ')) || normTitle(it.name), nn) || normTitle(it.name) === normTitle(name);
      const artistOk = !na || (it.artists || []).some(x => near(normName(x.name), na));
      const hit = { uri: it.uri, url: (it.external_urls || {}).spotify || '', name: it.name };
      if (titleOk && artistOk) return hit;
      if (titleOk && !loose) loose = hit;
    }
  }
  return loose;
}

/** Play button: start the song on Spotify, or open it there. */
async function playOnSpotify(kind, a, t, quiet) {
  const searchUrl = kind === 'track' ? spSearchUrl(trackQuery(a, t)) : spSearchUrl(albumQuery(a));
  const s = spotify();
  if (!s || !s.access) { if (!quiet) openExternal(searchUrl); return; }
  if (!navigator.onLine) { if (!quiet) toast('You’re offline.'); return; }
  try {
    const hit = await spFind(kind, a, t);
    if (!hit) { if (!quiet) toast('Couldn’t find it on Spotify', { label: 'Search', run: () => openExternal(searchUrl) }, 7000); return; }
    const body = JSON.stringify(kind === 'track' ? { uris: [hit.uri] } : { context_uri: hit.uri });
    let r = await spApi('/me/player/play', { method: 'PUT', body });
    if (r.status === 404) {
      // Spotify is open but idle: aim at this phone (or the first device) directly
      const d = await spApi('/me/player/devices');
      const devs = d.ok ? ((await d.json()).devices || []) : [];
      const dev = devs.find(x => /smartphone/i.test(x.type)) || devs[0];
      if (dev) r = await spApi('/me/player/play?device_id=' + encodeURIComponent(dev.id), { method: 'PUT', body });
    }
    if (r.ok) { if (!quiet) toast('Playing on Spotify: ' + hit.name); return; }
    let reason = '';
    try { reason = ((await r.json()).error || {}).reason || ''; } catch (e) {}
    const msg = reason === 'PREMIUM_REQUIRED' ? 'Starting songs from the app needs Spotify Premium.'
      : r.status === 404 ? 'Open the Spotify app once, then tap play again.' : 'Spotify couldn’t start it.';
    if (!quiet) toast(msg, { label: 'Open in Spotify', run: () => openExternal(hit.url || searchUrl) }, 8000);
  } catch (e) {
    if (!quiet) toast(e.message === 'reconnect' ? 'Reconnect Spotify in Settings.' : 'Couldn’t reach Spotify.', { label: 'Search', run: () => openExternal(searchUrl) }, 8000);
  }
}

function spotifyCard() {
  const s = spotify(), on = s && s.access, auto = LS.get('spAuto', true);
  return `<div class="card"><h2>Spotify</h2>
    <p class="muted small" style="margin-top:0">The ▶ next to each track opens that song in Spotify (free or Premium). Connect below to make it start
      playing with one tap instead. That needs Spotify Premium.</p>
    ${on ? `<div class="kv"><span>Status</span><span style="color:#1DB954">Connected</span></div>
      <label class="kv" style="cursor:pointer"><span>Listen &amp; rate plays each track</span><input type="checkbox" id="spauto" ${auto ? 'checked' : ''}></label>
      <button class="btn" id="spoff" style="margin-top:10px">Disconnect Spotify</button>`
    : `<details class="small"><summary style="cursor:pointer;color:var(--accent);font-weight:600">Set up one-tap play (Premium)</summary>
      <ol class="steps small">
        <li>At <b>developer.spotify.com/dashboard</b> (signed in with a Premium account), tap <b>Create app</b>.</li>
        <li>Redirect URI: <span style="user-select:all;color:var(--text)">${esc(appBase())}</span>. Tick <b>Web API</b>. Save.</li>
        <li>In the app's <b>User Management</b>, add the Spotify email of each person using this app (up to 5).</li>
        <li>Copy the <b>Client ID</b> and paste it here.</li>
      </ol></details>
      <div class="field" style="margin-top:10px"><label>Spotify Client ID</label><input id="spclient" autocomplete="off" value="${esc((s && s.clientId) || LS.get('spClientId', ''))}" placeholder="Paste the Client ID"></div>
      <button class="btn" id="spconnect">Connect Spotify</button>`}</div>`;
}
function bindSpotifyCard() {
  const c = $('#spconnect');
  if (c) c.onclick = () => {
    const id = ($('#spclient').value || '').trim();
    if (!/^[0-9a-f]{32}$/i.test(id)) { toast('That doesn’t look like a Spotify Client ID (32 letters and numbers).'); return; }
    LS.set('spClientId', id);
    spConnect(id);
  };
  const off = $('#spoff');
  if (off) off.onclick = () => { LS.set('spotify', null); toast('Spotify disconnected'); render(false); };
  const au = $('#spauto');
  if (au) au.onchange = () => LS.set('spAuto', au.checked);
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
  const pb = e.target.closest('[data-play]');
  if (pb) { const a = S.byRow.get(route.album); const t = a && (S.tracks[a.id] || [])[Number(pb.dataset.play)]; if (t) { buzz(); playOnSpotify('track', a, t); } return; }
  const sa = e.target.closest('[data-spalbum]');
  if (sa) { const a = S.byRow.get(Number(sa.dataset.spalbum)); if (a) playOnSpotify('album', a); return; }
  const hb = e.target.closest('[data-hide]');
  if (hb) { const a = S.byRow.get(Number(hb.dataset.hide)); if (a) hideAlbum(a); return; }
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
  const openedAt = Date.now(); let reloading = false;
  // A new version takes over on its own: reload straight away if the app was only just opened, otherwise offer it.
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading) return;
    const fresh = Date.now() - openedAt < 15000 || document.visibilityState === 'hidden';
    if (fresh) { reloading = true; Store.flush().finally(() => location.reload()); }
    else toast('A new version is ready', { label: 'Update', run: () => { reloading = true; Store.flush().finally(() => location.reload()); } });
  });
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
    reg.update().catch(() => {});                                            // look for a new version every time the app opens
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
  }).catch(() => {});
}

/* ================================================================ start */

/* The browser can wipe a web app's storage after days unused. The phone's password manager (Google Password
   Manager on Android) is kept separately, so the Discogs sign-in is also saved there and read back silently. */
const canRemember = () => !!(window.PasswordCredential && navigator.credentials);
const remembered = () => { const a = account(); return !!a && LS.get('signinSaved', '') === a.username; };
async function rememberSignIn(acct) {
  if (!canRemember() || !acct) return false;
  try {
    await navigator.credentials.store(new PasswordCredential({ id: acct.username, password: acct.token, name: 'Discogs \u2013 ' + acct.username }));
    LS.set('signinSaved', acct.username); return true;
  } catch (e) { return false; }
}
async function recallSignIn(mediation) {
  if (!canRemember()) return null;
  try {
    const c = await navigator.credentials.get({ password: true, mediation });
    if (c && c.password && c.id) { LS.set('signinSaved', c.id); return { token: c.password, username: c.id }; }
  } catch (e) {}
  return null;
}
async function adoptAccount(acct) { LS.set('account', acct); try { await IDB.set('account', acct); } catch (e) {} }

/** Ask the phone not to clear this app's storage when space runs low. */
async function protectStorage() {
  try { if (navigator.storage && navigator.storage.persist) S.persisted = await navigator.storage.persist(); } catch (e) {}
}

(async function start() {
  if (await spFinishLogin()) route = { tab: 'settings' };          // back from Spotify's sign-in page
  else if (history.state && history.state.tab) route = history.state;   // reopened on the same screen
  history.replaceState(route, '');
  let acct = account();
  if (!acct) {                                                     // the browser lost one copy of the sign-in: use the other
    try { const saved = await IDB.get('account'); if (saved && saved.token) { LS.set('account', saved); acct = saved; } } catch (e) {}
    if (!acct) {                                                   // both copies gone: ask the phone's password manager
      const back = await recallSignIn('silent');
      if (back) { await adoptAccount(back); acct = back; setTimeout(() => toast('Signed back in as ' + back.username + '. Bringing your scores back from Discogs\u2026'), 600); }
    }
  } else {
    IDB.set('account', acct).catch(() => {});
  }
  status();
  render();
  protectStorage();
  if (!acct) return;
  try {
    await useAccount(acct.username);
    const [col, rel] = await Promise.all([IDB.get('collection'), IDB.all('rel')]);
    S.rel = rel || {};
    if (col && col.albums && col.username === acct.username) { S.all = col.albums; S.at = col.at || 0; }
    rebuild(); render();
  } catch (e) {}
  cloudFlush();
  if (!S.albums.length || Date.now() - S.at > 6 * 3600 * 1000) loadCollection(true);
  else prefetch();
})();
