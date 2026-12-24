/* KelpWorks ERP — vanilla JS front end */
'use strict';

const TOKEN_KEY = 'kelp_erp_token';
const State = { token: localStorage.getItem(TOKEN_KEY) || null, user: null, ref: null, tab: 'dashboard', env: { env: 'production', restoreEnabled: false } };

/* ---------------- View only (KW-115) ---------------- */
// A View only user (role `viewer`) sees what an ordinary user sees and changes nothing. The SERVER refuses every change whatever the screen does; the screens ask mayChange() so nothing is
// offered that would only be refused. Ask it on the same line as the button that opens a change (tests/test_view_only_screens.py finds the ones that forget). A window worth READING is opened
// with modal(..., { viewable: true }): the same window, every control locked, only Close.
const mayChange = () => !!State.user && State.user.role !== 'viewer';
const VIEW_ONLY_CALLS = ['/auth/login', '/auth/download-token', '/presence', '/activity', '/me/password', '/me/theme'];       // (the server's list: VIEW_ONLY_ALLOWED)
const VIEW_ONLY_TEXT = 'Your account is View only: you can look at records and print reports, but you cannot make changes.';

/* ---------------- API ---------------- */
async function api(method, path, body, extra) {
  if (method !== 'GET' && State.user && !mayChange() && !VIEW_ONLY_CALLS.includes(path)) throw new Error(VIEW_ONLY_TEXT);
  const opts = { method, headers: {} };
  if (State.token) opts.headers['Authorization'] = 'Bearer ' + State.token;
  if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const res = await fetch('/api' + path, opts);
  let data = {};
  try { data = await res.json(); } catch (e) {}
  // keepSession (KW-101, the draft autosave): an expired session does NOT sign the person out and wipe the window; the caller says so and offers reSignIn() instead
  if (res.status === 401 && extra && extra.keepSession) { const err = new Error(data.error || 'Session expired'); err.code = 'session_expired'; throw err; }
  if (res.status === 401) { if (State.token) logout(data.code === 'idle_timeout' ? data.error : null); throw new Error(data.error || 'Session expired'); }     // (already signed out: a late request must not wipe the sign-in message)
  if (!res.ok) { const err = new Error(data.error || ('HTTP ' + res.status)); err.code = data.code; if (data.duplicates) err.duplicates = data.duplicates; if (data.warnings) err.warnings = data.warnings; if (data.problems) { err.problems = data.problems; err.problemCount = data.problemCount; } throw err; }
  return data;
}

/* Sign in again without leaving the window (KW-101). When the session ended while a production run was open, the draft autosave says so and offers this instead of
   signing the person out and closing the window: the entries still on the screen are saved as soon as the new session starts. Only the SAME person can sign in here.
   Resolves true when signed in, false when the person chose Not now. One dialog at a time. */
let reSignInPromise = null;
function reSignIn() {
  if (reSignInPromise) return reSignInPromise;
  const who = State.user || State.lastUser;       // (a background request may already have signed the browser out, which clears State.user)
  reSignInPromise = new Promise(resolve => {
    const pw = el('input', { type: 'password', autocomplete: 'current-password', style: 'width:100%' });
    const err = el('div', { class: 'error' });
    const go = el('button', {}, 'Sign in');
    const later = el('button', { class: 'secondary' }, 'Not now');
    const bg = el('div', { class: 'modal-bg', style: 'z-index:90' }, el('div', { class: 'modal' }, el('h3', {}, 'You were signed out'),
      el('div', {}, 'Your session ended. What you have entered is still on this screen: sign in as ' + (who ? who.name : 'yourself') + ' to save it.'),
      field('Password', pw), err, el('div', { class: 'modal-actions' }, later, go)));
    const done = ok => { bg.remove(); resolve(ok); };
    async function attempt() {
      err.textContent = ''; go.disabled = true;
      try {
        const res = await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: who && who.email, password: pw.value }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Sign-in failed');
        if (who && data.user && data.user.id !== who.id) throw new Error('That is a different account. Sign in as ' + who.name + '.');
        State.token = data.token; localStorage.setItem(TOKEN_KEY, data.token);
        State.user = data.user || who;
        show('app');                                                                  // a background request may already have shown the sign-in page behind this window
        for (const [k, o] of (Presence.lost || [])) if (o.bg.isConnected) Presence.open.set(k, o);   // the run windows still open count as open again
        Presence.lost = null;
        refreshDlToken(); presenceStart(); idleStart();
        done(true);
      } catch (e) { err.textContent = e.message; go.disabled = false; pw.select(); }
    }
    go.addEventListener('click', attempt);
    pw.addEventListener('keydown', e => { if (e.key === 'Enter') attempt(); });
    later.addEventListener('click', () => done(false));
    $('#modalRoot').append(bg);
    setTimeout(() => pw.focus(), 0);
  }).finally(() => { reSignInPromise = null; });
  return reSignInPromise;
}

/* A link that opens a file in the browser carries a SHORT-LIVED download token (15 minutes, files only), never the session token. It is refreshed in the
   background and swapped into a link at the moment it is clicked, so a page left open for hours still downloads. */
const DL = { token: '', at: 0 };
function dlToken() { return DL.token; }
async function refreshDlToken() {
  if (!State.token) return;
  try {
    const r = await fetch('/api/auth/download-token', { method: 'POST', headers: { Authorization: 'Bearer ' + State.token } });
    if (r.ok) { DL.token = (await r.json()).token; DL.at = Date.now(); }
  } catch (e) { /* the next refresh tries again */ }
}
setInterval(() => { if (State.token) refreshDlToken(); }, 5 * 60 * 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - DL.at > 4 * 60 * 1000) refreshDlToken(); });
document.addEventListener('click', e => {
  const a = e.target.closest && e.target.closest('a[href*="token="]');
  if (a && DL.token) a.setAttribute('href', a.getAttribute('href').replace(/([?&]token=)[^&]*/, (m, p) => p + encodeURIComponent(DL.token)));
}, true);

/* ---------------- helpers ---------------- */
const $ = (sel, el = document) => el.querySelector(sel);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const k in attrs) {
    if (k === 'class') n.className = attrs[k];
    else if (k === 'html') n.innerHTML = attrs[k];
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), attrs[k]);
    else if (attrs[k] != null) n.setAttribute(k, attrs[k]);
  }
  for (const kid of kids.flat()) { if (kid != null && kid !== false) n.append(kid.nodeType ? kid : document.createTextNode(kid)); }
  return n;
};
const fmt = (n, d = 0) => (n == null ? '—' : Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }));
const speciesName = c => { const s = (State.ref?.species || []).find(x => x.code === c); return s ? (s.common || s.name) : (c || '—'); };
// KW-32: Sugar Kelp / Macrocystis Kelp Extract are finished goods whose SKU is assigned when they ship; until then the lot reads "<product> (no SKU yet)" (its FG label says so too).
const fgSkuText = f => skuName(f.sku) + (f.skuAssigned === false ? ' (no SKU yet)' : '');
// The product picker of a production run: grouped (1) no SKU yet (the products whose SKU is assigned when they ship), (2) non-organic, (3) organic. `selected` is the value
// to start on (a new run starts on Sugar Kelp Extract). `placeholder` adds an empty first choice.
const NEW_RUN_DEFAULT_SKU = 'SACC-LKE';
const isOrganicSku = s => s.organic !== undefined ? !!s.organic : (/(^|[\s-])O$/i.test((s.name || '').trim()) || /organic/i.test(s.name || '') || /-O$/i.test(s.code || ''));
function skuGroupedSelect(skus, selected, onchange, id, placeholder) {
  const opt = s => el('option', { value: s.code }, s.name);
  const noSku = skus.filter(s => !s.usesLabels).sort((a, b) => (b.code === NEW_RUN_DEFAULT_SKU) - (a.code === NEW_RUN_DEFAULT_SKU)), labelled = skus.filter(s => s.usesLabels);
  const groups = [['No SKU yet (assigned when shipped)', noSku], ['Non-organic', labelled.filter(s => !isOrganicSku(s))], ['Organic', labelled.filter(isOrganicSku)]];
  const sel = el('select', id ? { id } : {}, ...(placeholder ? [el('option', { value: '' }, placeholder)] : []),
    ...groups.filter(([, list]) => list.length).map(([label, list]) => el('optgroup', { label }, ...list.map(opt))));
  if (selected && skus.some(s => s.code === selected)) sel.value = selected;
  if (onchange) sel.addEventListener('change', onchange);
  return sel;
}
const labelSkus = () => (State.ref?.skus || []).filter(s => s.active && s.usesLabels);
const skuOptions = () => [['', 'Choose the SKU…'], ...labelSkus().map(s => [s.code, s.name])];
const skuName = c => { const s = (State.ref?.skus || []).find(x => x.code === c); return s ? s.name : (c || '—'); };
// The sites a tote can be checked in from (active, by name); an inactive site stays in State.ref.sites so old totes still show its name.
const activeSites = () => (State.ref?.sites || []).filter(s => s.active !== false && s.code !== 'MIX').sort((a, b) => a.name.localeCompare(b.name));
// Names for a site FILTER: the active sites plus any old site a tote in the list still carries.
const siteFilterNames = codesInUse => {
  const inUse = new Set(codesInUse || []);
  return (State.ref?.sites || []).filter(s => s.code !== 'MIX' && (s.active !== false || inUse.has(s.code))).sort((a, b) => a.name.localeCompare(b.name)).map(s => s.name);
};
const siteName = c => { const s = (State.ref?.sites || []).find(x => x.code === c); return s ? s.name : (c || '—'); };
// KW-113: a tote's harvest year is read from its harvest date, never typed; a tote's site is shown with it ("2026 James Island"). Printed labels keep the site alone.
const NO_HARVEST_YEAR = 'Year not recorded';
const harvestYear = t => { const m = /^(\d{4})-\d{2}-\d{2}/.exec((t && t.harvestDate) || ''); return m ? m[1] : NO_HARVEST_YEAR; };
const yearSite = t => harvestYear(t) + ' ' + siteName(t.site);
const newestYearFirst = (a, b) => (a === NO_HARVEST_YEAR) - (b === NO_HARVEST_YEAR) || b.localeCompare(a);
function toast(msg, isErr) {
  const t = el('div', { class: 'summary-line', style: 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:99;box-shadow:var(--shadow);' + (isErr ? 'background:#fbe3df;color:#c0392b' : 'background:#e2f3ef;color:#15564F') }, msg);
  document.body.append(t); setTimeout(() => t.remove(), 3200);
}

/* ---------------- Code128 barcode ---------------- */
const C128 = ["11011001100","11001101100","11001100110","10010011000","10010001100","10001001100","10011001000","10011000100","10001100100","11001001000","11001000100","11000100100","10110011100","10011011100","10011001110","10111001100","10011101100","10011100110","11001110010","11001011100","11001001110","11011100100","11001110100","11101101110","11101001100","11100101100","11100100110","11101100100","11100110100","11100110010","11011011000","11011000110","11000110110","10100011000","10001011000","10001000110","10110001000","10001101000","10001100010","11010001000","11000101000","11000100010","10110111000","10110001110","10001101110","10111011000","10111000110","10001110110","11101110110","11010001110","11000101110","11011101000","11011100010","11011101110","11101011000","11101000110","11100010110","11101101000","11101100010","11100011010","11101111010","11001000010","11110001010","10100110000","10100001100","10010110000","10010000110","10000101100","10000100110","10110010000","10110000100","10011010000","10011000010","10000110100","10000110010","11000010010","11001010000","11110111010","11000010100","10001111010","10100111100","10010111100","10010011110","10111100100","10011110100","10011110010","11110100100","11110010100","11110010010","11011011110","11011110110","11110110110","10101111000","10100011110","10001011110","10111101000","10111100010","11110101000","11110100010","10111011110","10111101110","11101011110","11110101110","11010000100","11010010000","11010011100","1100011101011"];
function code128SVG(data, opts = {}) {
  data = String(data); const mw = opts.mw || 1.5, h = opts.h || 46;
  const codes = [104];                       // Start B
  for (const ch of data) codes.push(ch.charCodeAt(0) - 32);
  let sum = 104;
  for (let i = 0; i < data.length; i++) sum += (data.charCodeAt(i) - 32) * (i + 1);
  codes.push(sum % 103); codes.push(106);    // checksum + stop
  let bits = ''; for (const c of codes) bits += C128[c];
  const quiet = 10, totalW = bits.length * mw + quiet * 2 * mw;
  let x = quiet * mw, rects = '';
  let run = 0;
  for (let i = 0; i <= bits.length; i++) {
    if (bits[i] === '1') { run++; }
    else { if (run) { rects += `<rect x="${x.toFixed(2)}" y="0" width="${(run*mw).toFixed(2)}" height="${h}"/>`; x += run * mw; run = 0; } x += mw; }
  }
  return `<svg viewBox="0 0 ${totalW.toFixed(0)} ${h}" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg"><g fill="#000">${rects}</g></svg>`;
}

/* ---------------- Presence (KW-07) ---------------- */
// Who has which run / batch / tote open. Without it two people can edit the same card and the last save wins. This browser tab tells the server every few
// seconds which cards it has open (POST /presence); the answer is who else is where. Opening a card someone else has open asks first; a banner inside the
// window then shows who is there (and updates when someone joins later). Initials badges sit on the cards, and the top bar lists who is online.
const Presence = { tab: Math.random().toString(36).slice(2, 12), open: new Map(), pending: null, data: { presence: {}, online: [] }, timer: null };
const presenceOthers = key => ((Presence.data.presence || {})[key] || []).filter(p => State.user && p.id !== State.user.id);
async function presenceBeat() {
  if (!State.token || !State.user) return;
  try {
    Presence.data = await api('POST', '/presence', { tab: Presence.tab, open: [...Presence.open].map(([key, o]) => ({ key, label: o.label })) });
    presenceRender();
  } catch (e) { /* signed out or offline: the next beat tries again */ }
}
function presenceSchedule() {
  clearTimeout(Presence.timer);
  Presence.timer = setTimeout(async () => { await presenceBeat(); presenceSchedule(); }, Math.max(8, (Presence.data.timeoutSeconds || 90) / 3) * 1000);
}
function presenceStart() { presenceBeat().then(presenceSchedule); }
function presenceLeave() {          // this tab is closing or signing out: tell the server now instead of waiting for the timeout
  if (!State.token || !State.user) return;
  try { fetch('/api/presence', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + State.token }, body: JSON.stringify({ tab: Presence.tab, leave: true }) }); } catch (e) { /* nothing to do */ }
}
function presenceStop() { clearTimeout(Presence.timer); Presence.timer = null; Presence.open.clear(); Presence.pending = null; Presence.data = { presence: {}, online: [] }; }
const presenceDots = (people, what) => people.map(p => el('span', { class: 'presence-dot', title: p.name + what }, p.initials));
function presenceBadge(key) {       // initials of the OTHER people who have this card open, kept current by presenceRender
  const sp = el('span', { class: 'presence', 'data-presence': key });
  sp.replaceChildren(...presenceDots(presenceOthers(key), ' has this open'));
  return sp;
}
function presenceRender() {
  document.querySelectorAll('[data-presence]').forEach(sp => sp.replaceChildren(...presenceDots(presenceOthers(sp.dataset.presence), ' has this open')));
  const host = $('#presenceOnline');
  if (host && State.user) host.replaceChildren(...(Presence.data.online || []).map(p => el('span', { class: 'presence-dot' + (p.id === State.user.id ? ' me' : ''), title: p.name + (p.id === State.user.id ? ' (you)' : ' is online') }, p.initials)));
  for (const [key, o] of Presence.open) {
    const who = presenceOthers(key);
    o.banner.classList.toggle('hidden', !who.length);
    o.banner.textContent = who.length ? '⚠ ' + who.map(p => p.name).join(', ') + (who.length > 1 ? ' also have' : ' also has')
      + ' this open. If you both edit it, the last save wins and the other person’s changes can be lost.' : '';
  }
}
function presenceWarn(label, others) {      // resolves true = open anyway, false = cancel
  return new Promise(resolve => {
    const done = v => { bg.remove(); resolve(v); };
    const bg = el('div', { class: 'modal-bg' }, el('div', { class: 'modal' },
      el('h3', {}, 'Someone else has this open'),
      el('div', {}, el('b', {}, others.map(p => p.name).join(', ')), others.length > 1 ? ' have ' : ' has ', label, ' open right now.'),
      el('div', { class: 'help', style: 'margin:8px 0' }, 'If you both edit it, the last save wins and the other person’s changes can be lost. Ask them first, or open it anyway.'),
      el('div', { class: 'modal-actions' }, el('button', { class: 'secondary', onclick: () => done(false) }, 'Cancel'), el('button', { onclick: () => done(true) }, 'Open anyway'))));
    $('#modalRoot').append(bg);
  });
}
// Call before opening an editor for `key` (run:12, batch:3, tote:45). Returns false if the person chose Cancel. The editor window that opens next is then tracked
// until it is closed (see the observer below), however it is closed.
async function presenceEnter(key, label) {
  if (!mayChange()) return true;               // KW-115: a reader overwrites nobody, so there is nothing to warn about or to announce
  await presenceBeat();
  const others = presenceOthers(key);
  if (others.length && !(await presenceWarn(label, others))) return false;
  Presence.pending = { key, label, at: Date.now() };
  return true;
}
function presenceBind(bg) {
  const p = Presence.pending; Presence.pending = null;
  const card = bg.querySelector('.modal'); if (!card) return;
  const banner = el('div', { class: 'presence-banner hidden' });
  const title = card.querySelector('h3'); if (title) title.after(banner); else card.prepend(banner);
  Presence.open.set(p.key, { label: p.label, bg, banner });
  presenceRender(); presenceBeat();
}
new MutationObserver(muts => {
  for (const m of muts) for (const n of m.addedNodes) {
    if (n.nodeType === 1 && n.classList.contains('modal-bg') && Presence.pending) {
      if (Date.now() - Presence.pending.at < 20000) presenceBind(n); else Presence.pending = null;
    }
  }
  let gone = false;
  for (const [key, o] of Presence.open) if (!o.bg.isConnected) { Presence.open.delete(key); gone = true; }
  if (gone) presenceBeat();
}).observe(document.getElementById('modalRoot'), { childList: true });
window.addEventListener('pagehide', presenceLeave);

/* ---------------- Idle timeout (KW-08) ---------------- */
// After `idle_timeout_minutes` (Calculations page, 0 = off) without input the person is signed out -- but first every open run / batch section is saved (the same
// Save as "Save & close"), so a tablet dropped in a tank or left on the bench loses nothing. A one-minute countdown comes first; any input cancels it. The server
// enforces the same limit (plus a short grace), so a browser that died cannot keep the session for hours; a small ping while the person is active keeps it alive.
const Idle = { last: Date.now(), timer: null, warn: null, firing: false, minutes: null, pinged: 0 };
const idleMinutes = () => Number(Idle.minutes != null ? Idle.minutes : settingValue('idle_timeout_minutes', 30)) || 0;
function idleMark() { Idle.last = Date.now(); if (Idle.warn && !Idle.firing) idleHideWarning(); }
['mousemove', 'mousedown', 'keydown', 'touchstart', 'wheel', 'scroll', 'input'].forEach(ev => window.addEventListener(ev, idleMark, { passive: true, capture: true }));
function idleHideWarning() { if (Idle.warn) { Idle.warn.bg.remove(); Idle.warn = null; } }
function idleShowWarning(seconds) {
  if (!Idle.warn) {
    const text = el('b', {});
    const bg = el('div', { class: 'modal-bg' }, el('div', { class: 'modal' }, el('h3', {}, 'Still there?'),
      el('div', {}, 'You will be signed out in ', text, ' because nothing has been touched for a while. The run and batch sections you have open are saved first.'),
      el('div', { class: 'modal-actions' }, el('button', { onclick: idleMark }, 'Stay signed in'))));
    $('#modalRoot').append(bg);
    Idle.warn = { bg, text };
  }
  Idle.warn.text.textContent = Math.max(0, Math.round(seconds)) + ' s';
}
async function idleSignOut(minutes) {
  Idle.firing = true;
  const saved = [], problems = [];
  try {
    for (const bg of mayChange() ? document.querySelectorAll('#modalRoot .modal-bg') : []) {
      if (Idle.warn && bg === Idle.warn.bg) continue;
      if (!bg.querySelector('button.section-save')) continue;
      let flushed = true;                       // (KW-101) a run window also saves its header and feedstock entries, which no section Save covers
      if (typeof bg.kwFlush === 'function') { try { flushed = (await bg.kwFlush()) === true; } catch (e) { flushed = false; } }
      const failed = await pressSectionSaves(bg);
      if (!flushed) failed.push('the run details and feedstock entries could not be saved');
      const title = (bg.querySelector('h3') || {}).textContent || 'a window';
      (failed.length ? problems : saved).push(title);
    }
  } catch (e) { /* sign out anyway: the server drops the session shortly after */ }
  idleHideWarning(); closeAllModals();
  logout('You were signed out after ' + minutes + ' minutes without activity.'
    + (saved.length ? ' Saved first: ' + saved.join('; ') + '.' : '')
    + (problems.length ? ' Could not save everything in: ' + problems.join('; ') + '.' : ''));
  Idle.firing = false; Idle.last = Date.now();
}
function idleTick() {
  if (!State.token || !State.user || Idle.firing) return;
  const minutes = idleMinutes();
  if (!(minutes > 0)) { idleHideWarning(); return; }
  const limit = minutes * 60000, left = limit - (Date.now() - Idle.last), warnAt = Math.min(60000, limit / 2);
  if (left <= 0) idleSignOut(minutes);
  else if (left <= warnAt) idleShowWarning(left / 1000);
  else idleHideWarning();
}
async function idlePing() {         // tells the server the person is using the screen (it keeps the session alive) and learns the current limit
  if (!State.token || !State.user || Date.now() - Idle.last > 35000 || Date.now() - Idle.pinged < 25000) return;
  Idle.pinged = Date.now();
  try { const r = await api('POST', '/activity', {}); Idle.minutes = r.idleTimeoutMinutes; } catch (e) { /* offline: the next ping tries again */ }
}
function idleStart() { Idle.last = Date.now(); Idle.pinged = 0; clearInterval(Idle.timer); Idle.timer = setInterval(() => { idleTick(); idlePing(); }, 1000); idlePing(); }
function idleStop() { clearInterval(Idle.timer); Idle.timer = null; idleHideWarning(); }

/* ---------------- Auth / shell ---------------- */
// Light / dark theme (KW-43): each person's own choice, kept on their account (users.theme) and mirrored in this browser so the page (and the sign-in screen) is drawn in it at once.
// A photo that was moved to SharePoint (KW-04) answers its download address with 410 and a link: a picture that then fails to load is replaced by that link.
document.addEventListener('error', async e => {
  const img = e.target;
  if (!img || img.tagName !== 'IMG' || !/\/attachments\/\d+\/download/.test(img.src || '') || img.dataset.archChecked) return;
  img.dataset.archChecked = '1';
  try {
    const r = await fetch(img.src);
    if (r.status !== 410) return;
    const j = await r.json();
    if (!j.archived) return;
    img.replaceWith(j.archiveUrl ? el('a', { href: j.archiveUrl, target: '_blank', rel: 'noopener', class: 'archived-photo' }, '📁 Photo moved to SharePoint — open')
      : el('span', { class: 'archived-photo', title: j.archivedPath || '' }, '📁 Photo moved to SharePoint' + (j.archivedPath ? ': ' + j.archivedPath : '')));
  } catch (x) { /* leave the broken picture as it is */ }
}, true);
const THEME_KEY = 'kelp_theme';
function applyTheme(theme) {
  const dark = theme === 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const b = document.getElementById('themeToggle');
  if (b) { b.textContent = dark ? '☀️' : '🌙'; b.title = dark ? 'Switch to the light theme' : 'Switch to the dark theme'; }
  try { localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light'); } catch (e) { /* private window: the account setting still applies */ }
}
function currentTheme() { return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'; }
applyTheme((() => { try { return localStorage.getItem(THEME_KEY); } catch (e) { return null; } })());
async function toggleTheme() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  if (State.token) { try { await api('PUT', '/me/theme', { theme: next }); } catch (e) { toast('The theme could not be saved to your account: ' + e.message, true); } }
}
document.getElementById('themeToggle').addEventListener('click', toggleTheme);
function logout(message) {
  presenceLeave();
  Presence.lost = new Map([...Presence.open].filter(([, o]) => o.bg.isConnected));        // (KW-101) windows still open: restored if the same person signs in again from the autosave prompt
  presenceStop(); idleStop();
  if (State.user) State.lastUser = State.user;
  State.token = null; State.user = null; localStorage.removeItem(TOKEN_KEY); show('login');
  $('#loginError').textContent = message || '';        // e.g. "You were signed out after 30 minutes without activity ..."
}
function show(which) {
  $('#login').classList.toggle('hidden', which !== 'login');
  $('#app').classList.toggle('hidden', which === 'login');
}
$('#loginForm').addEventListener('submit', async e => {
  e.preventDefault(); $('#loginError').textContent = '';
  try {
    const r = await api('POST', '/auth/login', { email: $('#email').value, password: $('#password').value });
    State.token = r.token; localStorage.setItem(TOKEN_KEY, r.token); State.user = r.user; applyTheme(r.user.theme);
    await boot();
  } catch (err) { $('#loginError').textContent = err.message; }
});
$('#logout').addEventListener('click', logout);
$('#changePw').addEventListener('click', () => changePasswordModal(false));
$('#tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) selectTab(b.dataset.tab); });
function selectTab(tab) {
  closeSidePanel();
  State.stabView = null;          // KW-105: choosing a tab starts the Feedstock Inventory view fresh; only a save keeps it
  State.prodView = null;          // KW-106: and the Production Runs view
  State.tab = tab;
  $('#tabs').querySelectorAll('button[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  render();
}

async function boot() {
  try {
    State.user = (await api('GET', '/me')); applyTheme(State.user.theme);
    if (State.user.mustChange) {
      $('#whoName').replaceChildren(State.user.name, ...(mayChange() ? [] : [' ', el('span', { class: 'badge view-only', title: VIEW_ONLY_TEXT }, 'View only')]));
      show('app');
      changePasswordModal(true);                       // its Save signs in again with the new password and calls boot()
      return;
    }
    await refreshDlToken();
    State.ref = await api('GET', '/refdata');
    $('#whoName').replaceChildren(State.user.name, ...(mayChange() ? [] : [' ', el('span', { class: 'badge view-only', title: VIEW_ONLY_TEXT }, 'View only')]));
    $('#tabs [data-tab=admin]').closest('.tab-group').classList.toggle('hidden', State.user.role !== 'admin');
    if (State.tab === 'admin' && State.user.role !== 'admin') State.tab = 'dashboard';
    show('app'); selectTab(State.tab);
    presenceStart(); idleStart();
  } catch (err) { logout(); }
}

/* ---------------- Backups not copied off the server (KW-72) ---------------- */
// Administrators see a red banner when the office PC's sync has not copied a backup off the server for longer than the setting archive_sync_warn_hours. It is read when a page is
// drawn (at most every 5 minutes) and never in the background, so it does not count as activity for the idle timeout.
const SyncWarn = { at: 0, busy: false };
async function syncWarnCheck(force) {
  if (!State.user || State.user.role !== 'admin' || SyncWarn.busy) return;
  if (!force && Date.now() - SyncWarn.at < 5 * 60 * 1000) return;
  SyncWarn.busy = true;
  try {
    const s = await api('GET', '/archive/sync');
    SyncWarn.at = Date.now();
    let b = document.getElementById('syncBanner');
    if (!b) { b = el('div', { id: 'syncBanner', class: 'sync-banner hidden', role: 'alert' }); const top = document.querySelector('#app .topbar'); if (top) top.after(b); }
    b.innerHTML = '';
    if (s.warn) b.append(el('b', {}, 'Backups are not being copied off the server. '), s.problems.join(' '), ' ',
      el('a', { href: '#', onclick: e => { e.preventDefault(); State.tab = 'admin'; selectTab('admin'); } }, 'Open Admin › Records archive & backups'));
    b.classList.toggle('hidden', !s.warn);
  } catch (e) { /* the banner is only a courtesy: a failed read shows nothing */ } finally { SyncWarn.busy = false; }
}

/* ---------------- Router ---------------- */
function render() {
  syncWarnCheck();
  // KW-105: a re-render of the Feedstock Inventory page (after a save) puts the page back where it was (see pageStabilized)
  if (State.tab === 'stabilized' && State.renderedTab === 'stabilized' && State.stabView) State.stabView.pageY = window.scrollY;
  if (State.tab === 'production' && State.renderedTab === 'production' && State.prodView) State.prodView.pageY = window.scrollY;          // KW-106: the same for the Production Runs page
  State.renderedTab = State.tab;
  const v = $('#view'); v.innerHTML = '';
  const docTab = document.querySelector('#tabs button[data-tab="documents"]');       // the number of changes waiting in the SharePoint folders, for administrators
  if (docTab) docTab.textContent = 'Documents' + (State.user && State.user.role === 'admin' && State.ref && State.ref.libraryPending ? ' (' + State.ref.libraryPending + ')' : '');
  const lossTab = document.querySelector('#tabs button[data-tab="losses"]');          // KW-99: the number of loss reports that are not closed yet
  if (lossTab) lossTab.textContent = 'Losses' + (State.ref && State.ref.lossOpenCount > 0 ? ' (' + State.ref.lossOpenCount + ')' : '');
  v.classList.toggle('wrap-wide', State.tab === 'stabilized');   // scopes the Feedstock Inventory table styling (page width stays the standard .wrap, like Inventory Items)
  ({ dashboard: pageDashboard, stabilized: pageStabilized, preproc: pagePreproc, samples: pageSamples, production: pageProduction, cip: pageCIP,
     qc: pageQC, fg: pageFG, shipping: pageShipping, consumables: pageConsumables, suppliers: pageSuppliers, reports: pageReports,
     yieldusage: pageYield, release: pageRelease, calculations: pageCalculations, admin: pageAdmin, documents: pageDocuments, losses: pageLosses }[State.tab])(v);
}

/* ---------------- Dashboard ---------------- */
async function pageDashboard(v) {
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'Dashboard')));
  const d = await api('GET', '/dashboard');
  v.append(el('div', { class: 'tiles' },
    tile('Stabilized totes', fmt(d.stabilized.totes), 'in stock', true),
    tile('Stabilized kelp', fmt(d.stabilized.kg, 0), 'kg on hand'),
    tile('Finished goods', fmt(d.finishedGoods.litres, 0), 'litres on hand'),
    tile('Low stock alerts', fmt(d.lowStock.length), 'reagents & packaging')
  ));
  const left = el('div', { class: 'card' }, el('h3', {}, 'Stabilized inventory by species'),
    table(['Species', 'Totes', 'Kg'], d.stabilized.bySpecies.map(r => [speciesName(r.species), fmt(r.totes), num(fmt(r.kg, 0))]), [false, true, true]));
  const fgRows = d.finishedGoods.lines.map(r => [skuName(r.sku), r.packageSize, fmt(r.qty), num(fmt(r.litres, 0))]);
  const right = el('div', { class: 'card' }, el('h3', {}, 'Finished goods on hand'),
    fgRows.length ? table(['SKU', 'Pack', 'Units', 'Litres'], fgRows, [false, false, true, true]) : el('div', { class: 'empty' }, 'No finished goods yet — run a production batch.'));
  v.append(el('div', { class: 'grid2' }, left, right));

  // Reagents & packaging: two groups, each sorted from the lowest on-hand quantity up
  const consRows = [];
  [['reagent', 'Reagents', 1], ['packaging', 'Packaging', 0]].forEach(([cat, title, dec]) => {
    const list = d.consumables.filter(c => c.category === cat).sort((a, b) => (a.onHand - b.onHand) || a.name.localeCompare(b.name));
    if (!list.length) return;
    consRows.push({ group: el('span', { class: 'group-title' }, el('b', {}, title), el('span', { class: 'muted' }, '  ·  lowest stock first')) });
    list.forEach(c => consRows.push([c.name, fmt(c.onHand, dec) + ' ' + c.unit, badge(c.low ? 'low' : 'ok', c.low ? 'LOW' : 'OK')]));
  });
  const cons = el('div', { class: 'card' }, el('h3', {}, 'Reagents & packaging'), table(['Item', 'On hand', ''], consRows, [false, true, false]));
  const runRows = d.recentRuns.map(r => [mono(r.processingLot), r.runDate, skuName(r.sku), fmt(r.outputLitres, 0) + ' L']);
  const runs = el('div', { class: 'card' }, el('h3', {}, 'Recent production runs'),
    runRows.length ? table(['Processing lot', 'Date', 'SKU', 'Output'], runRows, [false, false, false, true]) : el('div', { class: 'empty' }, 'No runs yet.'));
  v.append(el('div', { class: 'grid2' }, cons, runs));
}
function tile(k, val, u, accent) { return el('div', { class: 'tile' + (accent ? ' accent' : '') }, el('div', { class: 'k' }, k), el('div', { class: 'v' }, val), el('div', { class: 'u' }, u)); }

/* ---------------- Feedstock inventory ---------------- */
let stabCache = [];
const STATUS_LABELS = { in_stock: 'In stock', hold: 'Hold', wip: 'WIP', consumed: 'Consumed', disposed: 'Disposed' };
function statusLabel(s) { return STATUS_LABELS[s] || s || '—'; }
// One entry per real table column (checkbox + actions are handled separately).
// `value(t)` is what's sorted/filtered on — the human-readable form, so a
// filter/sort on "Site" or "Status" matches what's actually displayed.
// Whole weeks (nearest week) a tote stabilized: from its harvest date to today while it is still in inventory, fixed at the
// processing date once it is consumed and at the disposal date once it is disposed. null when a date it needs is missing.
function stabilizationWeeks(t) {
  // start of the clock: harvest date, or for a fine-grind blend its Pre-Processing batch date
  const startDate = t.preprocBatchId ? t.batchDate : t.harvestDate;
  if (!startDate) return null;
  const h = new Date(String(startDate).slice(0, 10) + 'T00:00:00');
  if (isNaN(h)) return null;
  let end;
  if (t.status === 'consumed') end = t.processedDate ? new Date(String(t.processedDate).slice(0, 10) + 'T00:00:00') : null;
  else if (t.status === 'disposed') end = t.disposedDate ? new Date(String(t.disposedDate).slice(0, 10) + 'T00:00:00') : null;
  else { const now = new Date(); end = new Date(now.getFullYear(), now.getMonth(), now.getDate()); }
  if (!end || isNaN(end)) return null;
  const days = Math.round((end - h) / 86400000);
  return days < 0 ? null : Math.round(days / 7);
}
const STAB_COLUMNS = [
  { key: 'lot', label: 'Lot number', value: t => t.lot,
    cell: t => el('span', {}, t.lot, el('button', { type: 'button', class: 'stab-info-btn', title: 'Feedstock details',
      onclick: e => { e.stopPropagation(); showToteDetails(t); } }, 'ⓘ')) },
  { key: 'harvestYear', label: 'Harvest year', value: t => harvestYear(t), center: true, options: () => [...new Set(stabCache.map(harvestYear))].sort(newestYearFirst), cell: t => harvestYear(t) },
  { key: 'site', label: 'Site', value: t => siteName(t.site), options: () => siteFilterNames(stabCache.map(t => t.site)),
    cell: t => yearSite(t) },
  { key: 'species', label: 'Species', value: t => speciesName(t.species),
    options: () => [...new Set((State.ref.species || []).map(s => s.common || s.name))], cell: t => speciesName(t.species) },
  { key: 'grind', label: 'Grind', value: t => t.grind || 'Coarse', options: () => ['Coarse', 'Fine', 'Whole'],
    cell: t => t.grind === 'Fine' ? badge('ok', 'Fine') : t.grind === 'Whole' ? badge('wip', 'Whole') : 'Coarse' },
  { key: 'stabMethod', label: 'Stabilization method', value: t => t.stabilizationMethod || '',
    options: () => ['Citric acid', 'Fresh'], cell: t => t.stabilizationMethod || '—', hidden: true },
  { key: 'harvestDate', label: 'Harvest date', value: t => t.harvestDate || '', cell: t => t.harvestDate || '—' },
  { key: 'stabWeeks', label: 'Stabilization period (weeks)', value: t => stabilizationWeeks(t), numeric: true, center: true,
    cell: t => { const w = stabilizationWeeks(t); return w == null ? '—' : String(w); } },
  { key: 'receivedDate', label: 'Received date', value: t => t.receivedDate || '', cell: t => t.receivedDate || '—', hidden: true },
  { key: 'avgKg', label: 'Avg harvest kg', value: t => t.avgWeightKg, numeric: true, cell: t => fmt(t.avgWeightKg, 1), hidden: true },
  { key: 'ph', label: 'pH', value: t => t.ph, numeric: true, center: true, cell: t => phCell(t) },
  { key: 'orp', label: 'ORP (mV)', value: t => t.orp, numeric: true, center: true, cell: t => orpCell(t) },
  { key: 'tds', label: 'Feedstock TDS (%)', value: t => t.tdsPct, numeric: true, center: true, hidden: true, cell: t => t.tdsPct == null ? el('span', { class: 'muted' }, '—') : String(t.tdsPct) },
  { key: 'grade', label: 'Grade', value: t => t.grade || '', center: true, options: () => [...new Set((stabCache || []).map(t => t.grade).filter(Boolean))].sort(), cell: t => gradeBadge(t) },
  { key: 'lastUpdated', label: 'Last updated', value: t => t.lastUpdated ? fmtWhen(t.lastUpdated) : '',
    cell: t => t.lastUpdated ? fmtWhen(t.lastUpdated) : '—', hidden: true },
  { key: 'location', label: 'Location', value: t => t.location || '', cell: t => t.location || '—' },
  { key: 'status', label: 'Status', value: t => statusLabel(t.status), options: () => Object.values(STATUS_LABELS),
    cell: t => badge(t.status, statusLabel(t.status)) },
];
// Which columns are shown is a per-browser preference. Stabilization method, Received date, Avg harvest kg and Last updated
// start hidden (they live in each row's ⓘ details window) and can be switched on from "Columns".
const STAB_COLS_KEY = 'kelp.stabCols';
const STAB_YEAR_KEY = 'kelp.stabCols.harvestYear';        // KW-113: a choice saved before the Harvest year column existed gets it once; un-ticking it afterwards is kept
// The Columns window lists the columns under these headings; a column named in none of them is listed under "Other".
const STAB_COL_GROUPS = [['Tote', ['lot', 'harvestYear', 'site', 'species', 'grind']], ['Harvest and stabilization', ['harvestDate', 'receivedDate', 'stabMethod', 'stabWeeks', 'avgKg']],
  ['Readings', ['ph', 'orp', 'tds', 'grade']], ['Location and status', ['location', 'status', 'lastUpdated']]];
const STAB_VIEW_KEY = 'kelp.stabGrouped';                 // '0' = the plain list
function loadStabCols() {
  try {
    const saved = JSON.parse(localStorage.getItem(STAB_COLS_KEY)), seen = localStorage.getItem(STAB_YEAR_KEY);
    localStorage.setItem(STAB_YEAR_KEY, '1');
    if (Array.isArray(saved)) {
      if (!seen) { saved.push('harvestYear'); localStorage.setItem(STAB_COLS_KEY, JSON.stringify(saved)); }
      return new Set(saved);
    }
  } catch (e) { /* default */ }
  return new Set(STAB_COLUMNS.filter(c => !c.hidden).map(c => c.key));
}
// KW-113: the one search box: every word must be in the lot number, harvest year, farm, species or location.
function stabSearchHit(t, q) {
  const text = [t.lot, yearSite(t), speciesName(t.species), t.location || ''].join(' ').toLowerCase();
  return q.toLowerCase().split(/\s+/).every(w => text.includes(w));
}
// KW-113: harvest year (newest first) > species > farm. Each group: { path, level, name, totes, kids }; the totes keep the order they came in (the chosen sort).
function stabGroups(rows) {
  const build = (totes, level, path) => {
    const by = new Map();
    totes.forEach(t => { const k = [harvestYear(t), speciesName(t.species), yearSite(t)][level]; by.has(k) ? by.get(k).push(t) : by.set(k, [t]); });
    return [...by.keys()].sort(level === 0 ? newestYearFirst : (a, b) => a.localeCompare(b)).map(name => {
      const p = path.concat(name);
      return { path: p.join(' | '), level, name, totes: by.get(name), kids: level < 2 ? build(by.get(name), level + 1, p) : null };
    });
  };
  return build(rows, 0, []);
}
// A tote can be selected, moved, put on hold or written off only while it is In stock or on Hold; WIP belongs to a run or a batch, consumed / disposed is history.
const toteSelectable = t => mayChange() && (t.status === 'in_stock' || t.status === 'hold');
// The kilograms shown above the table and on every group heading: the average harvest weights of the totes In stock.
const kgInStock = totes => totes.filter(t => t.status === 'in_stock').reduce((a, t) => a + (t.avgWeightKg || 0), 0);
// A tote's grade, from the administrator's grading rules (Admin > Feedstock grading); hover for the rule that decided it.
function gradeBadge(t) {
  const g = t.grade || '—';
  const kind = /^a/i.test(g) ? 'on_hand' : /^b/i.test(g) ? 'wip' : /^ungraded$/i.test(g) ? 'sold' : 'hold';
  return el('span', { title: t.gradeWhy || '' }, badge(kind, g));
}
// Every change of a tote's grade: when, from, to, what triggered it, the rule that decided and the readings it was based on (from the Feedstock Stability log).
async function showGradeHistory(t) {
  const data = await api('GET', '/totes/' + t.id + '/ph');
  const log = data.stabilityLog.filter(e => e.field === 'Grade');
  const body = el('div', {}, el('div', { class: 'summary-line' }, sl('Tote', t.lot), sl('Grade now', el('span', {}, gradeBadge(t)))),
    log.length ? el('div', { class: 'tablewrap stability-log-scroll', style: 'margin-top:6px' }, el('table', {},
      el('thead', {}, el('tr', {}, ...['When', 'From', 'To', 'Why and readings', 'By'].map(h => el('th', {}, h)))),
      el('tbody', {}, ...log.map(e => el('tr', {}, el('td', { class: 'muted' }, fmtWhen(e.at)), el('td', { class: 'muted' }, e.oldValue ?? '—'), el('td', {}, el('b', {}, e.newValue ?? '—')),
        el('td', {}, e.note || '—'), el('td', {}, e.by || '—'))))))
      : el('div', { class: 'help' }, 'No grade change has been recorded for this tote yet.'),
    el('div', { class: 'help' }, 'A grade changes when a reading (pH, ORP, odour) changes, when the stabilization period moves on, or when the grading rules change (Admin > Feedstock grading keeps those changes too). '
      + 'Once a tote is used (consumed or disposed) its grade is fixed.'));
  modal('Grade history — ' + t.lot, body, async () => {}, 'Close', { wide: true, noCancel: true });
}
function showToteDetails(t) {
  const rows = [
    ['Lot number', mono(t.lot)], ['Harvest year', harvestYear(t)], ['Site', yearSite(t)], ['Species', speciesName(t.species)],
    ['Grind', t.grind || 'Coarse'], ['Stabilization method', t.stabilizationMethod || '—'],
    ['Storage unit', t.storageUnit || '—'], ['Average harvest weight', t.avgWeightKg != null ? fmt(t.avgWeightKg, 1) + ' kg' : '—'],
    ['Volume', t.volumeL != null ? fmt(t.volumeL, 0) + ' L' : '—'],
    ['Harvest date', t.harvestDate || '—'],
    ['Stabilization period', stabilizationWeeks(t) != null ? stabilizationWeeks(t) + ' week' + (stabilizationWeeks(t) === 1 ? '' : 's') : '—'],
    ['Received date', t.receivedDate || '—'],
    ['pH', t.ph != null ? t.ph + (t.phUpdated ? '  (' + t.phUpdated + ')' : '') : '—'],
    ['ORP (mV)', t.orp != null ? t.orp + (t.orpUpdated ? '  (' + t.orpUpdated + ')' : '') : '—'],
    ['Feedstock TDS (%)', t.tdsPct != null ? t.tdsPct + (t.tdsUpdated ? '  (' + t.tdsUpdated + ')' : '') : '—'],
    ['Grade', el('span', {}, gradeBadge(t), t.gradeWhy ? '  ' + t.gradeWhy : '')],
    ['Solids', t.solidsPct != null ? fmt(t.solidsPct, 2) + ' %' : '—'],
    ['Location', t.location || '—'], ['Status', badge(t.status, statusLabel(t.status))],
    ['Last updated', t.lastUpdated ? fmtWhen(t.lastUpdated) : '—'], ['Notes', t.notes || '—']];
  if (t.batchLot) rows.splice(5, 0, ['Pre-processing batch', mono(t.batchLot)]);
  const body = el('div', {}, table(['Field', 'Value'], rows));
  body.append(el('div', { style: 'margin-top:10px' }, el('button', { class: 'secondary', onclick: () => showGradeHistory(t) }, 'Grade history')));
  if (t.grind === 'Fine' || (t.status === 'consumed' && !t.runId))
    body.append(el('div', { style: 'margin-top:10px' }, el('button', { class: 'secondary', onclick: () => showPreprocTrace(t) }, 'Trace to source totes')));
  modal('Feedstock details — ' + t.lot, body, async () => {}, 'Close', { noCancel: true });
}
async function pageStabilized(v) {
  v.append(el('div', { class: 'page-head' },
    el('h2', {}, 'Feedstock Inventory'),
    el('div', { class: 'actions' },
      mayChange() && el('button', { class: 'secondary', onclick: openFeedstockImport }, '📤 Bulk import CSV'),
      mayChange() && el('button', { onclick: openHarvest }, '+ Check in harvest'))));
  const r = await api('GET', '/totes');
  stabCache = r.totes;
  const countEl = el('span', { class: 'muted' });
  const searchInp = el('input', { type: 'search', class: 'stab-search', placeholder: 'Search lot, year, farm, species, location…', 'aria-label': 'Search feedstock' });
  const viewSwitch = el('div', { class: 'prod-switch', role: 'group', 'aria-label': 'Table view' });          // the look of Production's In progress / Finalized switch
  const bar = el('div', { class: 'toolbar' }, searchInp, countEl);
  const bulkBar = el('div', { class: 'bulkbar hidden' });
  const host = el('div', {});
  v.append(viewSwitch, bar, bulkBar, host);
  const selected = new Set();
  // Consumed and disposed totes are hidden by default (their status is un-ticked); tick them in the Status filter to include them.
  // KW-105: the view (filters, sort, scroll) is kept in State.stabView, so a save -- which redraws the whole page -- keeps it; choosing the tab again clears it (selectTab).
  const usualStatus = Object.entries(STATUS_LABELS).filter(([k]) => k !== 'consumed' && k !== 'disposed').map(([, label]) => label);
  const view = State.stabView || (State.stabView = { filters: { status: usualStatus.slice() },
    sortKey: null, sortDir: 1, tableTop: 0, tableLeft: 0, pageY: null, search: '', toggled: {}, narrowToggled: {}, narrowedBy: '', cardScroll: {} });
  const filters = view.filters;
  let sortKey = view.sortKey, sortDir = view.sortDir;
  let visibleSelectable = [];
  let shownCols = loadStabCols();
  const cols = () => STAB_COLUMNS.filter(c => shownCols.has(c.key));
  // "Columns" chooser: tick the columns to show (saved in this browser).
  const colBoxes = [];
  const saveCols = () => { try { localStorage.setItem(STAB_COLS_KEY, JSON.stringify([...shownCols])); } catch (e) { /* ignore */ } drawStab(); };
  const setCols = keys => {
    shownCols = new Set(keys);
    if (!shownCols.has(sortKey)) sortKey = null;
    Object.keys(filters).forEach(k => { if (!shownCols.has(k)) delete filters[k]; });
    colBoxes.forEach(([k, cb]) => { cb.checked = shownCols.has(k); });
    saveCols();
  };
  const placedCols = STAB_COL_GROUPS.flatMap(g => g[1]), otherCols = STAB_COLUMNS.filter(c => !placedCols.includes(c.key));
  const colGroups = STAB_COL_GROUPS.map(([title, keys]) => [title, keys.map(k => STAB_COLUMNS.find(c => c.key === k)).filter(Boolean)]).concat(otherCols.length ? [['Other', otherCols]] : []);
  const colMenu = el('details', { class: 'col-menu' }, el('summary', {}, '⚙ Columns'),
    el('div', { class: 'col-menu-panel cols-wide' }, el('div', { class: 'cols-head' }, el('b', {}, 'Columns to show'),
      el('button', { type: 'button', class: 'ghost', onclick: () => setCols(STAB_COLUMNS.filter(c => !c.hidden).map(c => c.key)) }, 'Usual columns'),
      el('button', { type: 'button', class: 'ghost', onclick: () => setCols(STAB_COLUMNS.map(c => c.key)) }, 'Show all')),
    ...colGroups.map(([title, list]) => el('div', { class: 'cols-group' }, el('div', { class: 'cols-title' }, title), ...list.map(c => {
      const cb = el('input', { type: 'checkbox', disabled: c.key === 'lot' ? 'disabled' : null });
      cb.checked = shownCols.has(c.key);
      cb.addEventListener('change', () => {
        cb.checked ? shownCols.add(c.key) : shownCols.delete(c.key);
        if (!shownCols.has(sortKey)) sortKey = null;
        delete filters[c.key];
        saveCols();
      });
      colBoxes.push([c.key, cb]);
      return el('label', {}, cb, el('span', {}, c.label));
    }))), el('div', { class: 'cols-note' }, 'In Grouped, the headings already show the year, site and species, so those three columns show only in the Plain list.')));
  // Always there (greyed out while there is nothing to clear), so the page does not shift when a filter is chosen; it also clears the search box
  const clearBtn = el('button', { type: 'button', class: 'secondary stab-clear', onclick: () => {
    Object.keys(filters).forEach(k => delete filters[k]);
    filters.status = usualStatus.slice(); view.search = searchInp.value = ''; closeMultiFilter(); drawStab();
  } }, 'Clear filters');
  bar.append(clearBtn, colMenu);
  searchInp.value = view.search;
  searchInp.addEventListener('input', () => { view.search = searchInp.value; drawStab(); });
  let grouped = true;
  try { grouped = localStorage.getItem(STAB_VIEW_KEY) !== '0'; } catch (e) { /* default */ }
  const viewButtons = [[true, 'Grouped'], [false, 'Plain list']].map(([on, label]) => {
    const b = el('button', { type: 'button', class: 'prod-tab', onclick: () => {
      grouped = on;
      if (on) STAB_COLUMNS.filter(c => !c.options).forEach(c => delete filters[c.key]);          // the typed column filters exist only in the plain list: never leave one filtering unseen
      try { localStorage.setItem(STAB_VIEW_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ }
      drawStab();
    } }, label);
    viewSwitch.append(b);
    return [on, b];
  });
  let checkSyncs = [];                                   // sets every box on the page (totes, cards, select all) from what is selected

  function updateBulk() {
    checkSyncs.forEach(sync => sync());
    const n = selected.size;
    bulkBar.classList.toggle('hidden', n === 0);
    bulkBar.innerHTML = '';
    if (!n) return;
    bulkBar.append(
      el('span', {}, el('b', {}, n), ' tote' + (n === 1 ? '' : 's') + ' selected'),
      mayChange() && el('button', { onclick: () => bulkMoveTotes([...selected]) }, 'Move selected'),
      mayChange() && el('button', { onclick: () => holdTotes(stabCache.filter(t => selected.has(t.id)), true) }, 'Put on hold'),
      mayChange() && el('button', { onclick: () => holdTotes(stabCache.filter(t => selected.has(t.id)), false) }, 'Release from hold'),
      mayChange() && el('button', { onclick: () => bulkSetTotes([...selected]) }, 'Set values for selected'),
      mayChange() && el('button', { class: 'danger', onclick: () => disposeSimple('tote', [...selected], 'tote') }, 'Dispose / write off'),
      el('button', { class: 'secondary', onclick: () => { selected.clear(); updateBulk(); } }, 'Clear'));
  }
  // Multi-select dropdown filters. The panel lives on <body> (position: fixed) so the scrolling table can't clip it, and
  // stays open while boxes are ticked even though every change redraws the table (placeMultiFilter re-anchors it).
  let multiPanel = null;
  function closeMultiFilter() {
    if (!multiPanel) return;
    multiPanel.el.remove(); multiPanel = null;
    document.removeEventListener('mousedown', outsideMultiFilter, true);
    window.removeEventListener('scroll', placeMultiFilter, true); window.removeEventListener('resize', placeMultiFilter);
  }
  function outsideMultiFilter(e) { if (multiPanel && !multiPanel.el.contains(e.target) && !e.target.closest('.ms-filter')) closeMultiFilter(); }
  function placeMultiFilter() {
    if (!multiPanel) return;
    const btn = host.querySelector('button.ms-filter[data-key="' + multiPanel.key + '"]');
    if (!btn) { closeMultiFilter(); return; }
    const r = btn.getBoundingClientRect();
    multiPanel.el.style.left = Math.max(4, Math.min(r.left, innerWidth - 230)) + 'px';
    multiPanel.el.style.top = (r.bottom + 2) + 'px';
    multiPanel.el.style.minWidth = Math.max(r.width, 170) + 'px';
  }
  function openMultiFilter(c) {
    if (multiPanel && multiPanel.key === c.key) { closeMultiFilter(); return; }
    closeMultiFilter();
    const panel = el('div', { class: 'ms-panel' });
    const fill = () => {
      panel.innerHTML = '';
      panel.append(el('button', { type: 'button', class: 'ghost ms-clear', onclick: () => { filters[c.key] = []; drawStab(); fill(); } }, 'Clear selection'),
        ...c.options().map(o => {
          const cb = el('input', { type: 'checkbox' });
          cb.checked = (filters[c.key] || []).includes(o);
          cb.addEventListener('change', () => {
            const cur = new Set(filters[c.key] || []);
            cb.checked ? cur.add(o) : cur.delete(o);
            filters[c.key] = [...cur]; drawStab();
          });
          return el('label', {}, cb, ' ' + o);
        }));
    };
    fill();
    document.body.append(panel);
    multiPanel = { key: c.key, el: panel };
    document.addEventListener('mousedown', outsideMultiFilter, true);
    window.addEventListener('scroll', placeMultiFilter, true); window.addEventListener('resize', placeMultiFilter);
    placeMultiFilter();
  }
  function drawStab() {
    view.sortKey = sortKey; view.sortDir = sortDir;
    viewButtons.forEach(([on, b]) => { b.classList.toggle('active', on === grouped); b.setAttribute('aria-pressed', String(on === grouped)); });
    const q = view.search.trim();
    let rows = stabCache.filter(t => (!q || stabSearchHit(t, q)) && cols().every(c => {
      if (c.options) {      // dropdown filters are multi-select: a row matches if its value is any of the ticked ones
        const sel = filters[c.key];
        return !sel || !sel.length || sel.includes(String(c.value(t) ?? ''));
      }
      const f = (filters[c.key] || '').toLowerCase();
      if (!f) return true;
      return String(c.value(t) ?? '').toLowerCase().includes(f);
    }));
    if (sortKey) {
      const col = STAB_COLUMNS.find(c => c.key === sortKey);
      rows = rows.slice().sort((a, b) => {
        const av = col.value(a), bv = col.value(b);
        const cmp = col.numeric ? (av ?? -Infinity) - (bv ?? -Infinity) : String(av ?? '').localeCompare(String(bv ?? ''));
        return cmp * sortDir;
      });
    }
    // Totes on hold are still selectable (for moving/releasing/disposing) —
    // only consumed/disposed items drop out of bulk actions.
    visibleSelectable = rows.filter(toteSelectable);
    [...selected].forEach(id => { if (!visibleSelectable.some(t => t.id === id)) selected.delete(id); });
    countEl.textContent = rows.length + ' totes shown · ' + fmt(kgInStock(rows), 0) + ' kg in stock';
    // KW-105: the whole table is rebuilt on every keystroke, so remember the filter box being typed in (and its caret) and where the table was scrolled, and put both back
    const typing = document.activeElement, keepFocus = typing && typing.tagName === 'INPUT' && typing.dataset && typing.dataset.key && host.contains(typing)
      ? { key: typing.dataset.key, from: typing.selectionStart, to: typing.selectionEnd } : null;
    const oldWrap = host.querySelector('.tablewrap'), keepScroll = oldWrap ? { l: oldWrap.scrollLeft, t: oldWrap.scrollTop } : { l: view.tableLeft, t: view.tableTop };
    const pageY = window.scrollY;
    host.innerHTML = '';
    checkSyncs = [];
    // one box for a set of totes: ticked = every one that can be selected is, a dash = some are, greyed out = none can be
    const setBox = (totes, what) => {
      if (!mayChange()) return '';
      const can = totes.filter(toteSelectable);
      const cb = el('input', { type: 'checkbox', class: 'rowcheck', 'aria-label': 'Select ' + what, disabled: can.length ? null : 'disabled',
        title: can.length ? 'Select ' + what + (can.length < totes.length ? ' (' + (totes.length - can.length) + ' in use or used up cannot be selected)' : '') : 'None of these totes can be selected' });
      cb.addEventListener('change', () => { can.forEach(t => cb.checked ? selected.add(t.id) : selected.delete(t.id)); updateBulk(); });
      const sync = () => { const n = can.filter(t => selected.has(t.id)).length; cb.checked = n > 0 && n === can.length; cb.indeterminate = n > 0 && n < can.length; };
      sync(); checkSyncs.push(sync);
      return cb;
    };
    const filterButton = (c, prefix) => {
      const chosen = filters[c.key] || [];
      return el('button', { type: 'button', class: 'ms-filter' + (chosen.length ? ' active' : ''), 'data-key': c.key,
        title: chosen.length ? chosen.join(', ') : 'Filter (pick one or more)',
        onclick: e => { e.stopPropagation(); openMultiFilter(c); } },
        el('span', {}, prefix + (() => {
          if (!chosen.length) return 'All';
          if (chosen.length <= 2) return chosen.join(', ');
          const left = c.options().filter(o => !chosen.includes(o));
          return left.length && left.length <= 2 ? 'All except ' + left.join(', ') : chosen.length + ' selected';
        })()), el('span', { class: 'ms-caret' }, '▾'));
    };
    // The table of totes: the whole plain list (with its filter row), or the totes of one card
    const toteTable = (totes, withFilters, scroll) => {
    const tcols = cols().filter(c => withFilters || !['harvestYear', 'site', 'species'].includes(c.key));          // a card's line and its headings already say the year, farm and species
    const headRow = el('tr', {}, el('th', { class: 'checkcol' }, setBox(totes, withFilters ? 'every tote shown' : 'every tote in this group')),
      ...tcols.map(c => {
        const arrow = sortKey === c.key ? (sortDir === 1 ? ' ▲' : ' ▼') : '';
        return el('th', {
          class: (c.center ? 'ctr ' : (c.numeric ? 'num ' : '')) + 'sortable', title: 'Click to sort',
          onclick: () => { sortKey === c.key ? (sortDir = -sortDir) : (sortKey = c.key, sortDir = 1); drawStab(); }
        }, c.label + arrow);
      }), el('th', { class: 'actions-head' }, 'Actions'));

    const filterRow = el('tr', { class: 'filter-row' }, el('th', {}, ''),
      ...tcols.map(c => {
        const cell = el('th', {});
        if (c.options) {
          cell.append(filterButton(c, ''));
        } else {
          const inp = el('input', { placeholder: 'Filter…', value: filters[c.key] || '', 'data-key': c.key });
          inp.addEventListener('input', () => { filters[c.key] = inp.value; drawStab(); });
          cell.append(inp);
        }
        return cell;
      }), el('th', {}));

    const tbody = el('tbody', {});
    if (!totes.length) tbody.append(el('tr', {}, el('td', { colspan: tcols.length + 2, class: 'empty' }, 'No totes match.')));
    totes.forEach(t => {
      const movable = toteSelectable(t), box = rowCheck(t, selected, updateBulk);
      if (movable) checkSyncs.push(() => { box.checked = selected.has(t.id); });
      tbody.append(el('tr', {
        class: 'clickable',
        title: 'Click for the full Feedstock Stability log',
        onclick: e => { if (!e.target.closest('.checkcol, .row-actions')) showHistory(t); }
      },
        el('td', { class: 'checkcol' }, box),
        ...tcols.map(c => el('td', { class: c.key === 'lot' ? 'mono' : (c.center ? 'ctr' : (c.numeric ? 'num' : '')) }, c.cell(t))),
        el('td', {}, presenceBadge('tote:' + t.id), rowMenu(t.lot, [
          movable && mayChange() ? ['Move', () => moveTote(t)] : null,
          mayChange() && t.status === 'in_stock' ? ['Put on hold', () => holdTotes([t], true)] : null,           // KW-108: hold is a status, the tote stays where it is
          mayChange() && t.status === 'hold' ? ['Release from hold', () => holdTotes([t], false)] : null,
          movable && mayChange() ? ['Update', () => updateCondition(t)] : null,
          ['Label', () => printLabels([toteLabel(t)])],
          mayChange() && ['Report loss', () => newLossReport({ toteId: t.id })],
          (t.grind === 'Fine' || (t.status === 'consumed' && !t.runId)) ? ['Trace', () => showPreprocTrace(t)] : null,
          movable && mayChange() ? ['Delete', () => delTote(t), 'danger'] : null,
          t.status === 'wip' && State.user && State.user.role === 'admin' ? ['Free tote…', () => freeTote(t), 'danger'] : null
        ]))));
    });
    const wrapEl = el('div', { class: 'tablewrap sticky-actions' },
      el('table', {}, el('thead', {}, headRow, withFilters ? filterRow : null), tbody));
    wrapEl.addEventListener('scroll', () => { scroll.l = wrapEl.scrollLeft; scroll.t = wrapEl.scrollTop; if (withFilters) { view.tableLeft = scroll.l; view.tableTop = scroll.t; } }, { passive: true });
    wrapEl.kwPlaced = () => {            // once it is on the page: back where it was scrolled
      const at = { l: scroll.l, t: scroll.t };
      wrapEl.scrollLeft = at.l; wrapEl.scrollTop = at.t;
      // the filter row freezes directly under the column headings: offset it by the heading row's height
      const pinFilters = () => wrapEl.style.setProperty('--stab-head-h', headRow.getBoundingClientRect().height + 'px');
      pinFilters();
      if (window.ResizeObserver) new ResizeObserver(pinFilters).observe(headRow);
    };
    return wrapEl;
    };
    // KW-113: farm cards start closed; a search or a filter opens every card it leaves, and what is opened or closed by hand stays until the search or filter changes. The Status filter never opens or closes a card: ticking Consumed only adds totes
    const usual = JSON.stringify([...usualStatus].sort());
    const narrowed = Object.entries(filters).filter(([k, f]) => k !== 'status' && f && f.length);
    const narrowedBy = q || narrowed.length ? JSON.stringify([q, narrowed]) : '';
    if (narrowedBy !== view.narrowedBy) { view.narrowedBy = narrowedBy; view.narrowToggled = {}; }
    const toggled = narrowedBy ? view.narrowToggled : view.toggled;
    clearBtn.disabled = !narrowedBy && JSON.stringify([...(filters.status || [])].sort()) === usual;
    const totals = totes => totes.length + (totes.length === 1 ? ' tote' : ' totes') + ' · ' + fmt(kgInStock(totes), 0) + ' kg in stock';
    const placed = [];
    // One farm of one species and year as a card, like a finalized production run: a line that opens to its totes (the table is built the first time it is opened)
    const farmCard = g => {
      const places = [...new Set(g.totes.map(t => t.location || '—'))].sort();
      const counts = Object.entries(STATUS_LABELS).map(([k, label]) => [k, label, g.totes.filter(t => t.status === k).length]).filter(x => x[2]);
      const card = el('details', { class: 'run-row stab-card', 'data-path': g.path },
        el('summary', {}, el('span', { class: 'sc-check', onclick: e => { if (e.target.disabled || e.target.tagName !== 'INPUT') e.preventDefault(); } }, setBox(g.totes, 'every tote of ' + g.name)),
          el('span', { class: 'rr-lot' }, g.name),
          el('span', { class: 'rr-num' }, g.totes.length + (g.totes.length === 1 ? ' tote' : ' totes')), el('span', { class: 'rr-num sc-kg' }, fmt(kgInStock(g.totes), 0) + ' kg in stock'),
          el('span', { class: 'rr-sku muted', title: places.join(', ') }, places.length > 2 ? places.length + ' locations' : places.join(', ')),
          el('span', { class: 'rr-flags' }, ...counts.map(([k, label, n]) => badge(k, n + ' ' + label)))));
      const body = el('div', { class: 'rr-body' });
      card.append(body);
      const build = () => {
        if (body.firstChild) return null;
        const wrap = toteTable(g.totes, false, view.cardScroll[g.path] || (view.cardScroll[g.path] = { l: 0, t: 0 }));
        body.append(wrap);
        return wrap;
      };
      const usualOpen = !!narrowedBy, open = usualOpen !== !!toggled[g.path];
      if (open) { card.open = true; placed.push(build()); }
      card.addEventListener('toggle', () => { toggled[g.path] = card.open !== usualOpen; syncFold(); if (card.open) { const w = build(); if (w) w.kwPlaced(); } });
      return card;
    };
    // One button: "Collapse all" while any card is open, else "Expand all" (each card's own toggle listener remembers its state and calls syncFold)
    const allCards = () => [...host.querySelectorAll('.stab-card')];
    const foldBtn = el('button', { type: 'button', class: 'ghost sc-fold', onclick: () => { const open = !allCards().some(c => c.open); allCards().forEach(c => { c.open = open; }); syncFold(); } });
    const syncFold = () => { foldBtn.textContent = allCards().some(c => c.open) ? 'Collapse all' : 'Expand all'; };
    if (grouped) {
      host.append(el('div', { class: 'viewbar stab-filters' }, mayChange() ? el('label', { class: 'sc-all' }, setBox(rows, 'every tote shown'), ' Select all shown') : null,
        foldBtn,
        ...cols().filter(c => c.options).map(c => filterButton(c, c.label + ': '))));
      if (!rows.length) host.append(el('div', { class: 'empty card' }, 'No totes match.'));
      stabGroups(rows).forEach(year => {
        host.append(el('h3', { class: 'month-head' }, year.name, el('span', { class: 'muted sc-total' }, totals(year.totes))));
        year.kids.forEach(sp => {
          host.append(el('div', { class: 'sc-species-head' }, el('b', {}, sp.name), el('span', { class: 'muted sc-total' }, totals(sp.totes))));
          sp.kids.forEach(g => host.append(farmCard(g)));
        });
      });
    } else {
      const wrap = toteTable(rows, true, keepScroll);
      host.append(wrap); placed.push(wrap);
    }
    syncFold();
    placed.forEach(w => w.kwPlaced());
    if (window.scrollY !== pageY) window.scrollTo(0, pageY);
    if (keepFocus) {
      const inp = host.querySelector('input[data-key="' + keepFocus.key + '"]');
      if (inp) { inp.focus({ preventScroll: true }); try { inp.setSelectionRange(keepFocus.from, keepFocus.to); } catch (e) { /* not a text box */ } }
    }
    updateBulk();
    placeMultiFilter();
  }
  drawStab();
  if (view.pageY != null) { window.scrollTo(0, view.pageY); view.pageY = null; }          // KW-105: back where the page was before the save
}
function rowCheck(item, selected, onChange) {
  if (!mayChange()) return '';                 // KW-115: selecting only serves the bulk changes
  if (item.status === 'consumed' || item.status === 'sold' || item.status === 'disposed') return '';
  if (item.status === 'wip') return el('input', { type: 'checkbox', class: 'rowcheck', disabled: 'disabled', title: 'In use by a production run or a pre-processing batch, so it cannot be selected' });
  const cb = el('input', {
    type: 'checkbox', class: 'rowcheck',
    // Stops a checkbox click from also firing the row's own onclick (e.g. a
    // table's rowClick, used elsewhere to open a row's history) when both
    // are present on the same row -- same reasoning as rowActions below.
    onclick: e => e.stopPropagation(),
    onchange: () => { cb.checked ? selected.add(item.id) : selected.delete(item.id); onChange(); }
  });
  cb.checked = selected.has(item.id);
  return cb;
}
function disposeSimple(type, ids, noun) {
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Writing off', ids.length + ' ' + noun + (ids.length === 1 ? '' : 's'))),
    field('Reason / description (required)', el('textarea', { id: 'dz_reason', rows: '2', placeholder: 'e.g. spoilage, failed QA, contamination, expired' })),
    field('Date', el('input', { type: 'date', id: 'dz_date', value: todayStr() })),
    el('div', { class: 'help' }, 'Permanently writes the selected ' + noun + (ids.length === 1 ? '' : 's') + ' off inventory. The reason is logged with your name.'));
  modal('Dispose / write off ' + ids.length + ' ' + noun + (ids.length === 1 ? '' : 's'), body, async () => {
    const reason = body.querySelector('#dz_reason').value.trim();
    if (!reason) throw new Error('A reason / description is required.');
    const r = await api('POST', '/dispose', { type, itemIds: ids, reason, date: body.querySelector('#dz_date').value });
    State.ref = await api('GET', '/refdata');
    toast('Wrote off ' + r.disposed + ' ' + noun + (r.disposed === 1 ? '' : 's')); render();
  }, 'Dispose');
}
function disposeConsumables(items) {
  const qty = {};
  const grid = el('div', {}, ...items.map(c => {
    const inp = el('input', { type: 'number', min: '0', max: c.onHand, step: '0.1', value: '0', style: 'width:90px' });
    qty[c.id] = inp;
    return el('div', { class: 'form-row', style: 'align-items:center' },
      field('', el('span', {}, el('b', {}, c.name), ' ', el('span', { class: 'muted' }, '(' + fmt(c.onHand, 1) + ' ' + c.unit + ' on hand)'))),
      field('Qty to write off', inp));
  }));
  const body = el('div', {},
    field('Reason / description (required)', el('textarea', { id: 'dz_reason', rows: '2', placeholder: 'e.g. expired, spilled, contaminated' })),
    field('Date', el('input', { type: 'date', id: 'dz_date', value: todayStr() })),
    el('h3', { style: 'margin:14px 0 6px;font-size:14px' }, 'Quantities to write off'), grid);
  modal('Dispose / write off items', body, async () => {
    const reason = body.querySelector('#dz_reason').value.trim();
    if (!reason) throw new Error('A reason / description is required.');
    const lines = items.map(c => ({ id: c.id, qty: +qty[c.id].value || 0 })).filter(l => l.qty > 0);
    if (!lines.length) throw new Error('Enter a quantity for at least one item.');
    const r = await api('POST', '/dispose', { type: 'consumable', items: lines, reason, date: body.querySelector('#dz_date').value });
    toast('Wrote off ' + r.disposed + ' item' + (r.disposed === 1 ? '' : 's')); render();
  }, 'Dispose');
}
function bulkMoveTotes(ids) {
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Moving', ids.length + ' tote' + (ids.length === 1 ? '' : 's'))),
    el('div', { class: 'form-row' },
      field('Move to', locationPicker('mb_loc')),
      field('Date', el('input', { type: 'date', id: 'mb_date', value: todayStr() }))),
    field('Note (optional)', el('input', { id: 'mb_note', placeholder: 'reason / carrier' })));
  modal('Move ' + ids.length + ' totes', body, async () => {
    const to = body.querySelector('#mb_loc').value.trim();
    if (!to) throw new Error('Choose a destination location.');
    const r = await api('POST', '/totes/move-bulk', { ids, toLocation: to, date: body.querySelector('#mb_date').value, note: body.querySelector('#mb_note').value || null });
    State.ref = await api('GET', '/refdata');
    toast('Moved ' + r.moved + ' tote' + (r.moved === 1 ? '' : 's') + ' to ' + to); render();
  }, 'Move');
}
function bulkSetTotes(ids) {
  const keep = '';
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Totes', ids.length + ' selected')),
    el('div', { class: 'help' }, 'Fill in only what you want to set — anything left blank is not changed.'),
    field('Average harvest weight per tote (kg)', el('input', { type: 'number', id: 'bs_kg', step: 'any', min: '0', max: '5000', placeholder: 'e.g. 180.5' })),
    el('div', { class: 'form-row' },
      field('Grind', el('select', { id: 'bs_grind' }, el('option', { value: keep }, '— no change —'), el('option', {}, 'Coarse'), el('option', {}, 'Fine'), el('option', {}, 'Whole'))),
      field('Stabilization method', el('select', { id: 'bs_stab' }, el('option', { value: keep }, '— no change —'), el('option', {}, 'Citric acid'), el('option', {}, 'Fresh')))),
    field('Note (optional)', el('input', { id: 'bs_note', placeholder: 'e.g. batch weighed 2026-10-16' })),
    el('div', { class: 'help' }, 'Each change is written to every tote’s Feedstock Stability log (old → new). Totes that are in a run or already consumed cannot be changed — '
      + 'if any are selected, nothing is changed. A blend made by Pre-Processing stays Fine.'));
  modal('Set values for ' + ids.length + ' tote' + (ids.length === 1 ? '' : 's'), body, async () => {
    const kg = body.querySelector('#bs_kg').value.trim(), grind = body.querySelector('#bs_grind').value, stab = body.querySelector('#bs_stab').value;
    if (kg === '' && !grind && !stab) throw new Error('Enter a weight, or choose a grind or stabilization method.');
    if (kg !== '' && !(+kg > 0)) throw new Error('The average harvest weight must be above 0.');
    const r = await api('POST', '/totes/set-bulk', { ids, avgWeightKg: kg === '' ? null : +kg, grind: grind || null, stabilizationMethod: stab || null, note: body.querySelector('#bs_note').value || null });
    toast('Updated ' + r.updated + ' tote' + (r.updated === 1 ? '' : 's') + (r.unchanged ? ' (' + r.unchanged + ' already had these values)' : '')); render();
  }, 'Set values');
}
// KW-108: Hold is a STATUS, never a location. Put totes on hold / release them where they are (anyone; a reason is required and goes in each tote's Feedstock Stability log).
function holdTotes(totes, hold) {
  const lots = totes.map(t => t.lot);
  const reason = el('input', { placeholder: hold ? 'e.g. odour out of spec, waiting for QA' : 'e.g. QA re-tested, pH back in range' });
  modal((hold ? 'Put on hold: ' : 'Release from hold: ') + (lots.length === 1 ? lots[0] : lots.length + ' totes'), el('div', {},
    el('div', { class: 'help' }, hold
      ? 'The tote stays where it is; its status becomes Hold, so it cannot be used in a production run or pre-processing batch until it is released.'
      : 'The tote stays where it is; its status goes back to In stock.'),
    lots.length > 1 ? el('div', { class: 'help' }, lots.join(', ')) : null,
    field('Reason (required)', reason)), async () => {
    if (reason.value.trim().length < 3) throw new Error('Enter the reason.');
    const r = await api('POST', '/totes/hold', { ids: totes.map(t => t.id), hold, reason: reason.value.trim() });
    toast((hold ? 'On hold: ' : 'Released: ') + r.changed + ' tote' + (r.changed === 1 ? '' : 's') + (r.unchanged ? ' (' + r.unchanged + ' already ' + (hold ? 'on hold' : 'in stock') + ')' : '')); render();
  }, hold ? 'Put on hold' : 'Release');
}
// KW-51 (administrators): a tote stuck as work in progress -- its run or batch no longer uses it -- is freed, in stock or on hold (where it is), with a reason that is logged.
function freeTote(t) {
  const status = selectFrom('', [['in_stock', 'Back in stock'], ['hold', 'On hold']]);
  const reason = el('input', { placeholder: 'e.g. run PR-… was discarded, the tote was never released' });
  modal('Free tote ' + t.lot, el('div', {},
    el('div', { class: 'help' }, 'This tote is locked as work in progress. Free it only when the run or batch that held it no longer uses it. A tote in a run still being logged is removed from that run. '
      + 'The change is written to the tote’s Feedstock Stability log and to the change log with your name.'),
    field('Move it to', status), field('Reason (required)', reason)), async () => {
    await api('POST', '/totes/' + t.id + '/free', { status: status.value, reason: reason.value });
    toast(t.lot + ' freed'); render();
  }, 'Free tote');
}
async function delTote(t) {
  if (!confirm('Delete tote ' + t.lot + '?')) return;
  try { await api('DELETE', '/totes/' + t.id); toast('Tote deleted'); render(); }
  catch (e) { toast(e.message, true); }
}
function phCell(t) {
  if (t.ph == null) return el('span', { class: 'muted' }, '—');
  return el('span', {}, String(t.ph));
}
function orpCell(t) {
  if (t.orp == null) return el('span', { class: 'muted' }, '—');
  return el('span', {}, String(t.orp));
}
function stabilityLogTable(log, toteId) {
  if (!log.length) return el('div', { class: 'help' }, 'No changes logged yet.');
  // Every change is kept, but the table itself only shows ~10 rows before
  // scrolling (sticky header stays visible), same pattern as the QC results
  // table -- a tote's log can grow long over its lifetime.
  return el('div', { class: 'tablewrap stability-log-scroll', style: 'margin-top:6px' },
    el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, 'When'), el('th', {}, 'Reading date'), el('th', {}, 'Field'), el('th', {}, 'From'), el('th', {}, 'To'), el('th', {}, 'Note'), el('th', {}, 'By'))),
      el('tbody', {}, ...log.map(r => {
        // A row logged with a photo attachment -- from a tote rejected during
        // a production run (runId set) or from Feedstock Inventory's own
        // Detail card (no run, just this tote's own attachments) -- links
        // straight to the image instead of showing an inert filename.
        // (KW-102) a link only while the picture is still stored: the new picture (To) and the one it replaced (From); a copy a run deleted keeps its file name as plain text
        let toCell, fromCell = r.oldValue ?? '—';
        if (r.attachmentId && r.available !== false && r.runId) toCell = el('a', { href: attDownloadUrl(r.runId, r.attachmentId, false), target: '_blank', rel: 'noopener' }, r.newValue || 'View photo');
        else if (r.attachmentId && r.available !== false && toteId) toCell = el('a', { href: toteAttDownloadUrl(toteId, r.attachmentId, false), target: '_blank', rel: 'noopener' }, r.newValue || 'View photo');
        else toCell = el('b', {}, r.newValue ?? '—');
        if (r.oldAttachmentId && r.oldAvailable && (r.oldRunId || toteId))
          fromCell = el('a', { href: r.oldRunId ? attDownloadUrl(r.oldRunId, r.oldAttachmentId, false) : toteAttDownloadUrl(toteId, r.oldAttachmentId, false), target: '_blank', rel: 'noopener' }, r.oldValue || 'View photo');
        return el('tr', {},
          el('td', { class: 'muted' }, fmtWhen(r.at)), el('td', { class: 'muted' }, r.readingDate || '—'), el('td', {}, r.field),
          el('td', { class: 'muted' }, fromCell), el('td', {}, toCell),
          el('td', { class: 'muted note-wrap' }, r.note || '—'), el('td', {}, r.by || '—'));
      }))));
}
async function showHistory(t) {
  const data = await api('GET', '/totes/' + t.id + '/ph');
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Tote', t.lot)),
    stabilityLogTable(data.stabilityLog, t.id));
  modal('Feedstock Stability log — ' + t.lot, body, async () => {}, 'Close', { noCancel: true, xwide: true });
}
async function updateCondition(t) {
  if (!(await presenceEnter('tote:' + t.id, 'tote ' + t.lot))) return;
  const data = await api('GET', '/totes/' + t.id + '/ph?photos=1');          // (the tote's newest pictures are shown in the Details card's photo slots)
  function summaryLines(d) {
    return [sl('Tote', t.lot),
      sl('Current pH', d.ph == null ? '—' : d.ph + (d.phUpdated ? '  (' + d.phUpdated + ')' : '')),
      sl('Current ORP', d.orp == null ? '—' : d.orp + ' mV' + (d.orpUpdated ? '  (' + d.orpUpdated + ')' : '')),
      sl('ORP meter range', d.orp == null ? '—' : (classifyOrp(d.orp) || '—')),
      sl('Feedstock TDS', d.tdsPct == null ? '—' : d.tdsPct + ' %' + (d.tdsUpdated ? '  (' + d.tdsUpdated + ')' : '')),
      sl('Received', d.receivedDate || '—'),
      sl('Last updated', d.lastUpdated ? fmtWhen(d.lastUpdated) : 'never')];
  }
  const summary = el('div', { class: 'summary-line' }, ...summaryLines(data));
  const history = el('div', {}, stabilityLogTable(data.stabilityLog, t.id));
  // The Details card has no Save button of its own here -- everything in
  // this window (the Details fields below plus the New pH/ORP reading
  // fields above) is saved together by the modal's own "Save & close",
  // using whatever the card's fields currently hold (tracked via onChange,
  // seeded with the prefilled values immediately so it's never empty).
  let detailVals = null;
  const detailCard = buildFeedstockCard({
    label: 'Details',
    // pH/ORP live in the summary + quick-update fields above instead of
    // here, so the same reading isn't captured twice in this modal.
    omit: ['ph', 'orp', 'orpRange'],
    showTds: true,
    // Pre-fills from whatever was captured most recently (this tote's own
    // reading for pH/ORP, its latest Feedstock Stability log entry for
    // everything else) rather than starting blank every time.
    initial: data.latestCharacterization,
    mode: 'draft',
    fromUrl: marker => photoSourceUrl(t.id, marker),            // the tote's existing pictures; a new one replaces it (and the history line says what it replaced)
    onChange: vals => { detailVals = vals; },
    uploadPhoto: async (slot, file, b64) => {
      const r = await api('POST', '/totes/' + t.id + '/photo',
        { slot, filename: file.name, contentType: file.type || 'image/jpeg', dataB64: b64 });
      return r.attachmentId;
    },
    photoUrl: attId => toteAttDownloadUrl(t.id, attId, false)
  });
  const body = el('div', {},
    summary,
    el('div', { class: 'form-row' },
      field('New pH reading', el('input', { type: 'number', step: '0.1', id: 'p_ph', placeholder: 'e.g. 3.7' })),
      field('New ORP reading', el('input', { type: 'number', step: '1', id: 'p_orp', placeholder: 'e.g. -150' }))),
    field('Reading date', el('input', { type: 'date', id: 'p_date', value: todayStr(), max: todayStr() })),
    el('div', { class: 'help', style: 'margin:-6px 0 8px' }, 'Today by default. Choose an earlier date to add a historical reading: the reading with the newest date is the value shown (and used for grading); an older one is kept in the history only.'),
    field('Note (optional)', el('input', { id: 'p_note', placeholder: 'who / instrument / observation' })),
    detailCard,
    el('h4', { style: 'margin:12px 0 4px' }, 'Received date'),
    el('div', { class: 'form-row' },
      field('Received date', el('input', { type: 'date', id: 'p_received', value: data.receivedDate || '', max: todayStr(), min: data.harvestDate || '' })),
      field('Reason for changing it', el('input', { id: 'p_received_why', placeholder: 'required only when you change a date that is already filled in' }))),
    el('label', {}, 'Feedstock Stability log'), history);
  modal('Update feedstock conditions — ' + t.lot, body, async () => {
    const ph = body.querySelector('#p_ph').value;
    const orp = body.querySelector('#p_orp').value;
    let rejected = false;
    const historical = [];
    const received = body.querySelector('#p_received').value;
    if (received && received !== (data.receivedDate || '')) {
      await api('POST', '/totes/' + t.id + '/received-date', { receivedDate: received, reason: body.querySelector('#p_received_why').value });
    }
    if (detailVals) {
      detailVals.readingDate = body.querySelector('#p_date').value;      // every reading in this window carries the reading date (TDS, odour, intensity, ...), like pH and ORP
      const r = await api('POST', '/totes/' + t.id + '/characterize', detailVals);
      rejected = r.rejected;
      historical.push(...(r.historical || []));
    }
    if (ph !== '' || orp !== '') {
      const r = await api('POST', '/totes/' + t.id + '/ph', {
        ph: ph === '' ? null : +ph, orp: orp === '' ? null : +orp,
        date: body.querySelector('#p_date').value, note: body.querySelector('#p_note').value || null
      });
      historical.push(...(r.historical || []));
    }
    const kept = [...new Set(historical)];
    toast(rejected ? t.lot + ' rejected — put on hold.'
      : kept.length ? 'Saved. ' + kept.join(', ') + ' kept as a historical reading: a newer reading is on file, so the current value stays.' : 'Feedstock conditions saved for ' + t.lot);
    render();
  }, 'Save & close', { wide: true });
}
// A date input's "today" is the browser's LOCAL calendar day (toISOString is UTC, a day ahead on a Pacific evening, and the
// server refuses a received / run / reading date after ITS today). Use these for every date pre-filled with, or capped at, today.
const localDateStr = (d = new Date()) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const todayStr = () => localDateStr();
function drawMoveHistory(host, log, showQty) {
  host.innerHTML = '';
  if (!log.length) { host.append(el('div', { class: 'help' }, 'No moves recorded yet.')); return; }
  const headers = showQty ? ['Date', 'From', 'To', 'Units', 'Note'] : ['Date', 'From', 'To', 'Note'];
  host.append(el('div', { class: 'tablewrap', style: 'margin-top:6px' }, el('table', {},
    el('thead', {}, el('tr', {}, ...headers.map(h => el('th', { class: h === 'Units' ? 'num' : '' }, h)))),
    el('tbody', {}, ...log.map(r => el('tr', {},
      el('td', {}, r.date), el('td', {}, r.from || '—'), el('td', {}, r.to || '—'),
      ...(showQty ? [el('td', { class: 'num' }, fmt(r.qty))] : []),
      el('td', { class: 'muted' }, r.note || '—')))))));
}
async function moveTote(t) {
  const data = await api('GET', '/totes/' + t.id + '/move');
  const history = el('div', {}); drawMoveHistory(history, data.moveLog, false);
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Tote', t.lot), sl('Current location', data.location || '—')),
    el('div', { class: 'form-row' },
      field('Move to', locationPicker('m_loc', data.location)),
      field('Date', el('input', { type: 'date', id: 'm_date', value: todayStr() }))),
    field('Note (optional)', el('input', { id: 'm_note', placeholder: 'reason / carrier' })),
    el('label', {}, 'Move history'), history);
  modal('Move tote — ' + t.lot, body, async () => {
    const to = body.querySelector('#m_loc').value.trim();
    if (!to) throw new Error('Choose a destination location.');
    const r = await api('POST', '/totes/' + t.id + '/move', { toLocation: to, date: body.querySelector('#m_date').value, note: body.querySelector('#m_note').value || null });
    State.ref = await api('GET', '/refdata');
    toast('Moved to ' + r.tote.location); render();
  }, 'Move');
}
async function moveFG(f) {
  const data = await api('GET', '/fg/' + f.id + '/move');
  const history = el('div', {}); drawMoveHistory(history, data.moveLog, true);
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('FG lot', f.lot), sl('Pack', f.packageSize),
      sl('On hand', fmt(f.qty) + ' units'), sl('Current location', data.location || '—')),
    el('div', { class: 'form-row' },
      field('Units to move', el('input', { type: 'number', id: 'm_qty', min: '0', max: f.qty, value: f.qty })),
      field('Move to', locationPicker('m_loc', data.location))),
    el('div', { class: 'form-row' },
      field('Date', el('input', { type: 'date', id: 'm_date', value: todayStr() })),
      field('Note (optional)', el('input', { id: 'm_note' }))),
    el('div', { class: 'help' }, 'Moving fewer than ' + fmt(f.qty) + ' units splits the lot; the remainder stays put.'),
    el('label', {}, 'Move history'), history);
  modal('Move finished goods — ' + f.lot, body, async () => {
    const to = body.querySelector('#m_loc').value.trim();
    if (!to) throw new Error('Choose a destination location.');
    const qty = +body.querySelector('#m_qty').value;
    if (!(qty > 0)) throw new Error('Enter a quantity to move.');
    await api('POST', '/fg/' + f.id + '/move', { toLocation: to, qty, date: body.querySelector('#m_date').value, note: body.querySelector('#m_note').value || null });
    State.ref = await api('GET', '/refdata');
    toast('Moved ' + fmt(qty) + ' × ' + f.packageSize + ' to ' + to); render();
  }, 'Move');
}
async function openHarvest() {
  const sites = activeSites().map(s => [s.code, s.code + ' — ' + s.name]);
  const species = State.ref.species.filter(s => s.code !== 'MIX').map(s => [s.code, s.common || s.name]);
  const locs = State.ref.locations.map(l => [l, l]);
  // Stabilization method drives a sensible default for the storage unit:
  // Citric acid → Tote; Fresh → Bag (fresh kelp is commonly bagged).
  const onStabChange = () => {
    body.querySelector('#h_unit').value = body.querySelector('#h_stab').value === 'Fresh' ? 'Bag' : 'Tote';
  };
  const body = el('div', {},
    el('div', { class: 'form-row' },
      field('Stabilization method', selectFrom('', [['Citric acid', 'Citric acid'], ['Fresh', 'Fresh']], () => onStabChange(), 'h_stab')),
      field('Farm site', selectFrom('', sites, null, 'h_site'))),
    el('div', { class: 'form-row-3' },
      field('Species', selectFrom('', species, null, 'h_species')),
      field('Harvest date', el('input', { type: 'date', id: 'h_date', value: todayStr() })),
      field('Received date', el('input', { type: 'date', id: 'h_received', value: todayStr() }))),
    el('div', { class: 'form-row' },
      field('Storage location', editableSelect(locs, 'h_loc')),
      field('Number of storage units', el('input', { type: 'number', id: 'h_count', min: '1', value: '1' }))),
    el('div', { class: 'form-row' },
      field('Total harvest (kg)', el('input', { type: 'number', id: 'h_kg', min: '0', step: '0.01', placeholder: 'averaged across storage units' })),
      field('Storage unit', selectFrom('', [['Tote', 'Tote'], ['Bag', 'Bag']], null, 'h_unit'))),
    el('div', { class: 'form-row' },
      field('Grind', selectFrom('', [['Coarse', 'Coarse'], ['Fine', 'Fine'], ['Whole', 'Whole']], null, 'h_grind')),
      field('pH', el('input', { type: 'number', id: 'h_ph', step: '0.1', placeholder: 'e.g. 3.7' }))),
    field('ORP (mV) — optional', el('input', { type: 'number', id: 'h_orp', step: '1', placeholder: 'e.g. -150' })),
    field('Notes', el('textarea', { id: 'h_notes', rows: '2', placeholder: 'Optional' })),
    el('div', { class: 'help', id: 'h_preview' }));
  const c_count = body.querySelector('#h_count'), c_kg = body.querySelector('#h_kg');
  const upd = () => {
    const n = +c_count.value || 0, kg = +c_kg.value || 0;
    body.querySelector('#h_preview').textContent = n > 0 ? `Creates ${n} storage unit(s); average harvest weight ${n ? (kg / n).toFixed(2) : 0} kg each.` : '';
  };
  c_count.addEventListener('input', upd); c_kg.addEventListener('input', upd); upd();
  onStabChange();
  modal('Check in a harvest batch', body, async () => {
    const payload = {
      site: body.querySelector('#h_site').value, species: body.querySelector('#h_species').value,
      harvestDate: body.querySelector('#h_date').value, receivedDate: body.querySelector('#h_received').value,
      location: body.querySelector('#h_loc').value,
      toteCount: +body.querySelector('#h_count').value, totalKg: +body.querySelector('#h_kg').value,
      stabilizationMethod: body.querySelector('#h_stab').value, storageUnit: body.querySelector('#h_unit').value,
      grind: body.querySelector('#h_grind').value,
      ph: body.querySelector('#h_ph').value || null, orp: body.querySelector('#h_orp').value || null,
      notes: body.querySelector('#h_notes').value || null
    };
    const r = await api('POST', '/harvest', payload);
    State.ref = await api('GET', '/refdata');
    toast(`Created ${r.count} storage unit(s) · ${r.avgWeightKg} kg each`);
    render();
  }, 'Check in');
}
// Bulk CSV import: one row per tote (unlike the single-batch Check in
// harvest form above, which shares one average weight across a count of
// totes) -- lets many already-known totes be added in one file instead of
// one form submission each. Parsing/validation/lot-numbering all happen
// server-side (POST /api/harvest/bulk); this just reads the file as text
// and shows the row-level error the backend reports if any row is bad.
function importSummary(r) {
  const parts = [];
  if (r.count) parts.push(r.count + ' new tote(s)');
  if (r.updated) parts.push(r.updated + ' row(s) updating existing totes');
  if (r.unchanged) parts.push(r.unchanged + ' row(s) with nothing to change');
  return parts.join(', ') || 'Nothing to import';
}
async function openFeedstockImport() {
  let csvText = '';
  const fileInput = el('input', { type: 'file', accept: '.csv,text/csv' });
  const status = el('div', { class: 'help' });
  const report = el('div', {});
  fileInput.addEventListener('change', () => {
    csvText = ''; status.textContent = ''; report.innerHTML = '';
    const f = fileInput.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      csvText = String(reader.result || '');
      const rows = csvText.split(/\r\n|\r|\n/).filter(l => l.trim() !== '').length - 1;
      status.textContent = f.name + ' — ' + Math.max(rows, 0) + ' row(s). Use “Check file” to see any problems before importing.';
    };
    reader.onerror = () => { status.textContent = 'Could not read ' + f.name; };
    reader.readAsText(f);
  });
  // Shows what the server found: every problem with its row and column, or what will be created.
  function show(r, ok) {
    report.innerHTML = '';
    if (ok) {
      const shownChanges = r.changes || [];
      const changeRows = [];
      shownChanges.forEach(c => c.fields.forEach(f => changeRows.push([String(c.row), c.lot, f.field, f.old || '—', f.new || '—',
        f.historical ? 'Historical reading (' + f.date + '): the current value stays' : (f.date ? 'Reading date ' + f.date : '')])));
      report.append(el('div', { class: 'sign-box' }, el('b', {}, '✔ ' + importSummary(r) + ' — this file can be imported.'),
        r.lots && r.lots.length ? el('div', { class: 'help' }, 'New lot numbers: ' + r.lots.slice(0, 6).join(', ') + (r.lots.length > 6 ? ' … and ' + (r.lots.length - 6) + ' more' : '')) : null,
        changeRows.length ? el('div', { class: 'tablewrap', style: 'max-height:260px;overflow:auto;margin-top:6px' }, table(['Row', 'Lot', 'Field', 'Was', 'Becomes', 'Note'], changeRows, [false, false, false, false, false, false])) : null,
        (r.changeCount || 0) > shownChanges.length ? el('div', { class: 'help' }, 'Showing the first ' + shownChanges.length + ' of ' + r.changeCount + ' updated totes.') : null,
        ...(r.warnings || []).map(w => el('div', { class: 'help', style: 'color:var(--fg-8a5a00)' }, '⚠ ' + w))));
      return;
    }
    const shown = r.problems || [];
    report.append(el('div', { class: 'sign-box', style: 'border-color:var(--danger,#b00020)' },
      el('b', { style: 'color:var(--danger,#b00020)' }, '✘ ' + (r.problemCount || shown.length) + ' problem' + ((r.problemCount || shown.length) === 1 ? '' : 's') + ' — nothing was imported'),
      el('div', { class: 'help' }, 'Row numbers match your spreadsheet (row 1 is the header). Fix these in the file and import it again.'),
      el('div', { class: 'tablewrap', style: 'max-height:260px;overflow:auto;margin-top:6px' }, table(['Row', 'Column', 'Problem'], shown.map(p => [String(p.row), p.column || '—', p.message]), [false, false, false])),
      (r.problemCount || 0) > shown.length ? el('div', { class: 'help' }, 'Showing the first ' + shown.length + '. Fix these and check the file again to see the rest.') : null));
  }
  const checkBtn = el('button', { type: 'button', class: 'secondary', onclick: async () => {
    if (!csvText.trim()) { status.textContent = 'Choose a CSV file first.'; return; }
    try { show(await api('POST', '/harvest/bulk', { csvText, dryRun: true }), true); }
    catch (e) { if (e.problems) show(e, false); else report.replaceChildren(el('div', { class: 'error' }, e.message)); }
  } }, 'Check file');
  const body = el('div', {},
    el('div', { class: 'help' }, 'Add many feedstock totes at once — one row per tote. Download the template, fill it in, check it, then import it.'),
    el('div', { style: 'margin:10px 0' },
      el('a', { href: 'templates/feedstock_bulk_import_template.csv', download: 'feedstock_bulk_import_template.csv' }, '⬇ Download CSV template')),
    field('CSV file', fileInput),
    el('div', { style: 'display:flex;gap:10px;align-items:center;margin:6px 0' }, checkBtn, status),
    report,
    el('div', { class: 'help' }, el('b', {}, 'Required for a new tote: '), 'site, species, harvestDate (YYYY-MM-DD).'),
    el('div', { class: 'help' }, el('b', {}, 'Optional: '), 'avgWeightKg (leave blank if the batch is not weighed yet — use “Set values for selected” later), toteNumber, receivedDate, grind (Coarse, Fine or Whole, default Coarse), stabilizationMethod (Citric acid or Fresh), storageUnit (Tote or Bag), storageSource, location, ph, phDate, orp, orpDate, tdsPct, tdsDate, status (in_stock or hold), notes, lotNumber (updates that tote), reason (why a received date changed).'),
    el('div', { class: 'help' }, 'A row with a lotNumber needs none of the required columns.'),
    el('div', { class: 'help' }, el('b', {}, 'Reading dates: '), 'phDate, orpDate and tdsDate (YYYY-MM-DD, not in the future) give the day each reading was taken; a date needs its reading. Left blank, the import day is used.'),
    el('div', { class: 'help' }, el('b', {}, 'Updating totes that exist: '), 'put the lot number in lotNumber and only the cells that hold a value change; a blank cell leaves the value alone. '
      + 'A reading newer than the one on file becomes the current value; an older one (a historical reading) is kept in the tote’s Feedstock Stability log and the current value stays. '
      + 'Weight, grind, stabilization method, storage and location cannot be changed on a tote that is in a run or consumed. Changing a received date that is already filled in needs a reason. '
      + 'Site, species, harvest date and tote number are the lot number and never change. A lot may appear on several rows (for example several historical readings); the rows are applied in order. “Check file” lists every change before you import.'),
    el('div', { class: 'help' }, el('b', {}, 'Tote numbers: '), 'the lot number is SITE-SPECIES-YYYYMMDD-NNN, where NNN is the tote number. Leave toteNumber blank to number the totes automatically. If you type one, it must be a whole number from 1 to 999 and unique: '
      + 'it cannot repeat in the file, match a tote already in Feedstock Inventory, or match a tote that was deleted (those numbers are never reused). '
      + 'Calculated columns (lot number, stabilization period, grade, last updated) are not imported. One problem anywhere blocks the whole file, so nothing is half-imported.'));
  modal('Bulk import feedstock (CSV)', body, async () => {
    if (!csvText.trim()) throw new Error('Choose a CSV file to import.');
    try {
      const r = await api('POST', '/harvest/bulk', { csvText });
      State.ref = await api('GET', '/refdata');
      toast('Imported: ' + importSummary(r) + '.');
      render();
    } catch (e) {
      if (e.problems) { show(e, false); throw new Error(e.message); }
      throw e;
    }
  }, 'Import', { wide: true });
}

/* ---------------- Production ---------------- */
// ---- Production Runs page (KW-106) ----
// Two parts behind a switch: In progress (the draft runs, full cards as always) and Finalized (a searchable list that is drawn 20 runs at a time, under month headings, as compact rows that open into
// the full card). The view -- the tab, the filters, which rows are open, how many are shown -- is kept in State.prodView, so a save (which redraws the page) keeps it; choosing the tab again clears it (selectTab).
const PROD_PAGE = 20;
const PROD_DETAIL_KEY = 'kelp.prodDetail';             // '1' = Detailed (every run as a full card, as before), else Compact; a per-browser preference
const prodDetailed = () => { try { return localStorage.getItem(PROD_DETAIL_KEY) === '1'; } catch (e) { return false; } };
const prodViewFresh = () => ({ tab: null, q: '', sku: '', from: '', to: '', species: '', farm: '', chips: [], open: new Set(), shown: PROD_PAGE, pageY: null });
// The "needs attention" chips: a run matches a ticked chip when its test holds (ticked chips are "any of these"); the count on a chip is over every finalized run.
const PROD_CHIPS = [
  ['review', 'Awaiting review', r => !!(r.release && r.release.state === 'pending_review')],
  ['amend', 'Under amendment', r => !!r.amendment],
  ['hold', 'On hold', r => (r.fgLots || []).some(f => f.status === 'hold') || !!(r.release && ['rejected', 'returned'].includes(r.release.state))],
  ['loss', 'Has a loss report', (r, sum) => !!(r.lossReportId || (sum && sum[String(r.id)] && sum[String(r.id)].count))],
  ['notes', 'Has notes', r => runNoteItems(r, []).length > 0],
];
// the site and species codes of a run's feedstock: from its run inputs, else from the tote lot numbers (SITE-SPECIES-date-no) of an older run
const runSiteCodes = run => (run.inputs && run.inputs.length ? run.inputs.map(i => i.site) : (run.inputTotes || []).map(l => String(l).split('-')[0])).filter(Boolean);
const runSpeciesCodes = run => (run.inputs && run.inputs.length ? run.inputs.map(i => i.species) : (run.inputTotes || []).map(l => String(l).split('-')[1])).filter(Boolean);
function prodMonthLabel(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(ym || '');
  return m ? new Date(+m[1], +m[2] - 1, 1).toLocaleString('en-CA', { month: 'long', year: 'numeric' }) : 'No run date';
}
// Does a finalized run pass the filters? Every filter narrows; the ticked chips are "any of these"; the search words must ALL be found.
function prodMatches(run, v, sum) {
  if (v.sku && run.sku !== v.sku) return false;
  if (v.from && (run.runDate || '') < v.from) return false;
  if (v.to && (run.runDate || '') > v.to) return false;
  if (v.species && !runSpeciesCodes(run).includes(v.species)) return false;
  if (v.farm && !runSiteCodes(run).includes(v.farm)) return false;
  if (v.chips.length && !PROD_CHIPS.some(([k, , test]) => v.chips.includes(k) && test(run, sum))) return false;
  const q = v.q.trim().toLowerCase();
  if (q) {
    const hay = [run.processingLot, run.sku, skuName(run.sku), run.operators, run.runDate, ...runSiteCodes(run).map(siteName), ...runSpeciesCodes(run).map(speciesName)].filter(Boolean).join(' ').toLowerCase();
    if (!q.split(/\s+/).every(w => hay.includes(w))) return false;
  }
  return true;
}
// "More" menu on a run card: the same look and the same outside-click closing as the Columns chooser (details.col-menu). items = [[label, handler, title?]]
function moreMenu(items, label = 'More ▾') {
  const d = el('details', { class: 'col-menu more-menu' }, el('summary', {}, label),
    el('div', { class: 'col-menu-panel' }, ...items.filter(Boolean).map(([label, fn, title]) =>
      el('button', { type: 'button', class: 'more-item', title: title || '', onclick: () => { d.open = false; fn(); } }, label))));
  return d;
}
// One finalized run as a full card (what the page showed for every run before KW-106). Process log, QC and Documents stay on the card; the other actions are under More.
function runCard(run, lossSum) {
  return el('div', { class: 'card' },
    el('div', { class: 'page-head', style: 'margin:0 0 8px' },
      el('h3', { style: 'margin:0' }, mono(run.processingLot),
        run.excludeFromStats ? el('span', { class: 'pill', style: 'margin-left:6px', title: run.excludeReason || '' }, 'Excluded from analysis') : null,
        run.historical ? el('span', { class: 'pill', style: 'margin-left:6px', title: 'Entered retrospectively by ' + (run.historical.enteredBy || '—') + '. ' + (run.historical.release === 'grandfather' ? 'Grandfathered as released. ' : '') + (run.historical.deductInventory ? '' : 'Did not move inventory. ') + (run.historical.note ? 'Log was incomplete at entry.' : '') }, 'Historical') : null,
        run.release && run.release.state && run.release.state !== 'legacy' ? [' ', releaseBadge(run.release.state)] : null,
        ' ', lossBadge(lossSum, run.id, run.processingLot), ' ', analysisInfoButton(run), ' ', presenceBadge('run:' + run.id)),
      el('div', { class: 'actions' },
        el('button', { class: 'secondary', onclick: () => openProcessLog(run) }, '📋 Process log'),
        el('button', { class: 'secondary', onclick: () => openQcForRun(run) }, '🧪 QC'),
        el('button', { class: 'secondary', onclick: () => openAttachments(run) },
          '📎 Documents' + (run.attachments && run.attachments.length ? ' (' + run.attachments.length + ')' : '')),
        moreMenu([
          mayChange() && ['Report a loss', () => newLossReport({ runId: run.id }), 'Report product lost from this run'],
          canAmendLog() ? (run.amendment ? ['✏️ Continue amendment', () => openRunLog(run.id)] : ['✏️ Amend run', () => openAmendDialog(run)]) : null,
          ['🧫 Lab results', () => openLabResults(run)],
          ['Print FG labels', () => printLabels(run.fgLots.map(f => fgLabel(f, run)))],
          ['Print sample labels', () => openSampleLabels(run)]]))),
    run.amendment ? amendBanner(run) : null,
    lossRunBanner(run),
    runSummaryGrid(run),
    runNotesPanel(run),
    stageProgress(run, { onSelect: key => openProcessLog(run, key) }),
    revisionTracker(run));
}
// A finalized run as one compact line; opening it shows the full card (built the first time it is opened). The open rows are remembered in view.open, so they stay open after a save.
function runRow(run, lossSum, view) {
  const x = runSummaryStats(run), notes = runNoteItems(run, []).length;
  const flags = el('span', { class: 'rr-flags', onclick: e => { if (e.target.closest('.loss-badge, button, a')) e.preventDefault(); } },      // a click on a badge's own action must not also open / close the row
    run.release && run.release.state && run.release.state !== 'legacy' ? releaseBadge(run.release.state) : null,
    run.excludeFromStats ? el('span', { class: 'pill', title: run.excludeReason || '' }, 'Excluded') : null,
    run.historical ? el('span', { class: 'pill' }, 'Historical') : null,
    lossBadge(lossSum, run.id, run.processingLot),
    notes ? el('span', { class: 'pill', title: notes + ' note(s) on this run' }, '📝 ' + notes) : null,
    presenceBadge('run:' + run.id));
  const det = el('details', { class: 'run-row' },
    el('summary', {}, el('span', { class: 'rr-lot' }, mono(run.processingLot)), el('span', { class: 'rr-date' }, run.runDate || '—'), el('span', { class: 'rr-sku' }, skuName(run.sku)),
      el('span', { class: 'rr-num' }, x.out ? fmt(x.out, 0) + ' L' : '—'), el('span', { class: 'rr-num' }, x.finalPh != null ? 'pH ' + fmt(x.finalPh, 2) : 'pH —'),
      el('span', { class: 'rr-num' }, x.finalTds != null ? 'TDS ' + fmt(x.finalTds, 2) + ' %' : 'TDS —'), flags));
  const body = el('div', { class: 'rr-body' });
  det.append(body);
  const build = () => { if (!body.firstChild) body.append(runCard(run, lossSum)); };
  if (view.open.has(run.id)) { det.open = true; build(); }
  det.addEventListener('toggle', () => { if (det.open) { view.open.add(run.id); build(); } else view.open.delete(run.id); });
  return det;
}
// The Finalized pane: the filter bar (built once, so typing never loses focus; only the list below it is redrawn), then the runs under month headings.
function drawFinalizedRuns(pane, runs, lossSum, view) {
  if (!runs.length) { pane.append(el('div', { class: 'empty card' }, 'No finalized runs yet.')); return; }
  const list = el('div', {}), count = el('span', { class: 'muted' });
  const bar = el('div', { class: 'viewbar prod-bar' });
  const uniq = get => [...new Set(runs.flatMap(get).filter(Boolean))];
  const onFilter = () => { view.shown = PROD_PAGE; drawList(); updateChipCounts(); clearBtn.classList.toggle('hidden', !prodFiltered()); };
  // the number on a chip counts what is on the screen: of the runs the filters (and any ticked chips) leave in the list -- every page of it, not only the 20 drawn -- how many pass that chip's test
  function updateChipCounts() {
    const base = runs.filter(r => prodMatches(r, view, lossSum));
    bar.querySelectorAll('.prod-chip').forEach(b => { b.textContent = b._label + ' (' + base.filter(r => b._test(r, lossSum)).length + ')'; });
  }
  const prodFiltered = () => !!(view.q || view.sku || view.from || view.to || view.species || view.farm || view.chips.length);
  const sel = (key, label, opts) => {
    const s = el('select', { 'aria-label': label }, el('option', { value: '' }, label), ...opts.map(([val, text]) => el('option', { value: val }, text)));
    s.value = view[key]; s.addEventListener('change', () => { view[key] = s.value; onFilter(); }); return s;
  };
  const dateBox = (key, title) => { const d = el('input', { type: 'date', title, 'aria-label': title, value: view[key] }); d.addEventListener('change', () => { view[key] = d.value; onFilter(); }); return d; };
  const clearBtn = el('button', { type: 'button', class: 'ghost', onclick: () => { Object.assign(view, { q: '', sku: '', from: '', to: '', species: '', farm: '', chips: [] }); buildBar(); onFilter(); } }, 'Clear filters');
  function buildBar() {
    const q = el('input', { type: 'search', placeholder: 'Search lot, product, operators, farm…', 'aria-label': 'Search runs', value: view.q });
    q.addEventListener('input', () => { view.q = q.value; onFilter(); });
    const chips = PROD_CHIPS.map(([key, label, test]) => {
      const b = el('button', { type: 'button', class: 'vb-opt prod-chip' + (view.chips.includes(key) ? ' on' : ''), 'aria-pressed': view.chips.includes(key) ? 'true' : 'false' }, label);
      b._label = label; b._test = test;
      b.addEventListener('click', () => {
        view.chips = view.chips.includes(key) ? view.chips.filter(k => k !== key) : [...view.chips, key];
        b.classList.toggle('on', view.chips.includes(key)); b.setAttribute('aria-pressed', view.chips.includes(key) ? 'true' : 'false'); onFilter();
      });
      return b;
    });
    const mode = el('span', { class: 'prod-switch small', title: 'Compact: one line per run. Detailed: every run as a full card.' },
      ...[['0', 'Compact'], ['1', 'Detailed']].map(([val, label]) => el('button', { type: 'button', class: 'prod-tab' + ((prodDetailed() ? '1' : '0') === val ? ' active' : ''),
        onclick: e => { try { localStorage.setItem(PROD_DETAIL_KEY, val); } catch (err) { /* not saved: the choice lasts until the page is redrawn */ }
          e.target.parentElement.querySelectorAll('.prod-tab').forEach(b => b.classList.toggle('active', b === e.target)); drawList(); } }, label)));
    bar.replaceChildren(q,
      sel('sku', 'All products', uniq(r => [r.sku]).sort((a, b) => skuName(a).localeCompare(skuName(b))).map(c => [c, skuName(c)])),
      sel('farm', 'All farms', uniq(runSiteCodes).map(c => [c, siteName(c)]).sort((a, b) => a[1].localeCompare(b[1]))),
      sel('species', 'All species', uniq(runSpeciesCodes).map(c => [c, speciesName(c)]).sort((a, b) => a[1].localeCompare(b[1]))),
      el('span', { class: 'vb-label' }, 'From'), dateBox('from', 'Run date from'), el('span', { class: 'vb-label' }, 'To'), dateBox('to', 'Run date to'),
      el('span', { class: 'vb-sep' }), ...chips, clearBtn, mode);
    updateChipCounts();
  }
  function drawList() {
    const hits = runs.filter(run => prodMatches(run, view, lossSum));          // the filters look through EVERY run; only then is the page of 20 cut
    const detailed = prodDetailed();
    count.textContent = hits.length === runs.length ? runs.length + ' finalized runs' : hits.length + ' of ' + runs.length + ' runs match';
    list.replaceChildren();
    if (!hits.length) { list.append(el('div', { class: 'empty card' }, 'No runs match these filters.')); return; }
    const shown = hits.slice(0, view.shown);
    let month = null;
    for (const run of shown) {
      const ym = (run.runDate || '').slice(0, 7);
      if (ym !== month) { month = ym; list.append(el('h3', { class: 'month-head' }, prodMonthLabel(ym))); }
      list.append(detailed ? runCard(run, lossSum) : runRow(run, lossSum, view));
    }
    if (hits.length > shown.length) list.append(el('div', { class: 'prod-more' },
      el('button', { type: 'button', class: 'secondary', onclick: () => { view.shown += PROD_PAGE; drawList(); } }, 'Show older runs (' + (hits.length - shown.length) + ' more)')));
  }
  buildBar();
  clearBtn.classList.toggle('hidden', !prodFiltered());
  drawList();
  pane.append(bar, el('div', { style: 'margin:0 0 8px' }, count), list);
}
async function pageProduction(v) {
  v.append(el('div', { class: 'page-head' },
    el('h2', {}, 'Production Runs'),
    el('div', { class: 'actions' },
      State.user.role === 'admin' && settingValue('historical_entry_enabled', 0) ? el('button', { class: 'secondary', onclick: () => openHistoricalRun(), title: 'Enter a run that already happened, with its original lot number and date' }, '+ Historical run') : null,
      mayChange() && el('button', { onclick: () => openNewRun() }, '+ New production run'))));
  const [r, dr, lossSum] = await Promise.all([api('GET', '/production'), api('GET', '/production/drafts'), lossSummary()]);       // KW-99: the loss summary is fetched once per page draw
  if (!r.runs.length && !dr.drafts.length) { v.append(el('div', { class: 'empty card' }, 'No production runs yet. Click “New production run” to process stabilized totes into finished goods.')); return; }
  const view = State.prodView || (State.prodView = prodViewFresh());
  const pane = el('div', {}), tabs = {};
  const tab = (key, label, n) => (tabs[key] = el('button', { type: 'button', class: 'prod-tab', role: 'tab', onclick: () => { view.tab = key; paint(); } }, label + ' (' + n + ')'));
  v.append(el('div', { class: 'prod-switch', role: 'tablist' }, tab('drafts', 'In progress', dr.drafts.length), tab('final', 'Finalized', r.runs.length)), pane);
  function paint() {
    const now = view.tab || (dr.drafts.length ? 'drafts' : 'final');          // no choice yet: In progress when there is anything in progress, else Finalized
    Object.entries(tabs).forEach(([k, b]) => { b.classList.toggle('active', k === now); b.setAttribute('aria-selected', k === now ? 'true' : 'false'); });
    pane.replaceChildren();
    if (now === 'drafts') {
      if (!dr.drafts.length) pane.append(el('div', { class: 'empty card' }, 'No runs in progress. Click “New production run” to start one.'));
      for (const d of dr.drafts) pane.append(draftCard(d, lossSum));
    } else drawFinalizedRuns(pane, r.runs, lossSum, view);
  }
  paint();
  if (view.pageY != null) { window.scrollTo(0, view.pageY); view.pageY = null; }          // back where the page was before a save
}
// The key production figures shown on a run's summary card, all derived from the run's
// own log: feedstock farms, IBCs (totes) consumed, weights, volume out, final QC, extraction
// efficiency and the two conversion rates (process = measured weights, harvest = stored
// average harvest weight -- the same definitions as the Yield & Usage report).
function runSummaryStats(run) {
  const inputs = (run.inputs || []).filter(i => i.decision !== 'rejected');
  const siteCodes = inputs.length ? inputs.map(i => i.site) : (run.inputTotes || []).map(l => String(l).split('-')[0]);
  const farms = [...new Set(siteCodes.filter(Boolean).map(siteName))];
  const toteCount = inputs.length || (run.inputTotes || []).length;
  const measuredKg = inputs.length && inputs.every(i => i.weightKg != null) ? inputs.reduce((a, i) => a + i.weightKg, 0) : null;
  const out = run.outputLitres || 0;
  const st = run.stages || {};
  const tdsBefore = st.homogenization && st.homogenization.tdsPct, tdsAfter = st.extraction && st.extraction.tdsPct;
  return {
    farms, toteCount, measuredKg, out,
    finalPh: st.packaging ? st.packaging.qcPh : null, finalTds: st.packaging ? st.packaging.tdsPct : null, finalOrp: st.packaging ? st.packaging.orpMv : null,
    extractionBypassed: !!(st.extraction && st.extraction.bypassed),
    extractionEff: (tdsBefore && tdsAfter != null && !(st.extraction && st.extraction.bypassed)) ? (tdsAfter - tdsBefore) / tdsBefore * 100 : null,
    processRate: measuredKg && out > 0 ? out / measuredKg : null,
    harvestRate: run.inputKg > 0 && out > 0 ? out / run.inputKg : null,
  };
}
// The finished-run summary card (KW-25): a centred row of headline numbers, then the details in headed columns (KW-65). Which of them show is configured per KPI by the settings
// run_card_show_<key> (1 shows, 0 hides; Calculations page). RUN_CARD_HEADLINE = the big numbers on top; RUN_CARD_GROUPS = the ONE list that says which column every other KPI is in
// (Lot details, then Input / Process / Output following the process flow left to right): every KPI key of runSummaryGrid is in exactly one of them (tests/test_run_card_layout.py).
const RUN_CARD_HEADLINE = ['volume_out', 'final_ph', 'final_tds', 'final_orp', 'conv_harvest'];
const RUN_CARD_GROUPS = [
  ['Lot details', ['run_date', 'operators', 'farms']],
  ['Input · feedstock', ['ibcs', 'feedstock_weight']],
  ['Process · performance', ['conv_process', 'extraction_eff']],
  ['Output · product', ['product', 'packaged']],
];
function runSummaryGrid(run) {
  const x = runSummaryStats(run);
  const fgList = (run.fgLots || []).map(f => fmt(f.qty) + ' × ' + f.packageSize).join(', ') || '—';
  const dash = '—';
  const kpis = [
    ['volume_out', 'Product volume out', x.out ? fmt(x.out, 0) + ' L' : dash],
    ['final_ph', 'Final pH', x.finalPh != null ? fmt(x.finalPh, 2) : dash],
    ['final_tds', 'Final TDS', x.finalTds != null ? fmt(x.finalTds, 2) + ' %' : dash],
    ['final_orp', 'Final ORP', x.finalOrp != null ? fmt(x.finalOrp, 0) + ' mV' : dash],
    ['extraction_eff', 'Extraction efficiency', x.extractionBypassed ? 'n/a' : (x.extractionEff != null ? fmt(x.extractionEff, 1) + ' %' : dash)],
    ['run_date', 'Run date', run.runDate || dash],
    ['operators', 'Operators', run.operators || dash],
    ['product', 'Product', skuName(run.sku)],
    ['farms', 'Feedstock farms', x.farms.join(', ') || dash],
    ['ibcs', 'IBCs consumed', x.toteCount ? fmt(x.toteCount) : dash],
    ['feedstock_weight', 'Total feedstock weight', x.measuredKg != null ? [fmt(x.measuredKg, 1) + ' kg', el('small', {}, 'measured')]
      : (run.inputKg ? [fmt(run.inputKg, 1) + ' kg', el('small', {}, 'harvest average')] : dash)],
    ['packaged', 'Packaged', fgList],
    ['conv_process', 'Conversion rate, process', x.processRate != null ? [fmt(x.processRate, 1) + ' L/kg', el('small', {}, 'measured weight')] : dash],
    ['conv_harvest', 'Conversion rate, harvest', x.harvestRate != null ? [fmt(x.harvestRate, 1) + ' L/kg', el('small', {}, 'harvest average weight')] : dash],
  ].filter(k => Number(settingValue('run_card_show_' + k[0], 1)) !== 0);
  const head = kpis.filter(k => RUN_CARD_HEADLINE.includes(k[0]));
  const rest = kpis.filter(k => !head.includes(k));
  // the smaller KPIs go in the headed columns of RUN_CARD_GROUPS; a column with nothing to show (all its KPIs hidden) is left out, so there are no gaps
  const byKey = new Map(rest.map(k => [k[0], k]));
  const columns = RUN_CARD_GROUPS.map(([title, keys]) => [title, keys.map(k => byKey.get(k)).filter(Boolean)]).filter(c => c[1].length);
  const placed = new Set(columns.flatMap(c => c[1].map(k => k[0])));
  const stray = rest.filter(k => !placed.has(k[0]));                       // a KPI nobody listed still shows (tests/test_run_card_layout.py makes sure that does not happen)
  if (stray.length) { if (columns.length) columns[columns.length - 1][1].push(...stray); else columns.push(['Details', stray]); }
  return el('div', { class: 'run-card-summary' },
    head.length ? el('div', { class: 'rs-headline' }, ...head.map(([, label, v]) => el('div', { class: 'rs-big' }, el('span', { class: 'rs-big-v' }, v), el('span', { class: 'rs-big-k' }, label)))) : null,
    columns.length ? el('div', { class: 'rs-cols n' + Math.min(columns.length, 4) },
      ...columns.map(([title, items]) => el('div', { class: 'rs-col' }, el('h4', { class: 'rs-col-h' }, title),
        el('dl', { class: 'rs-details' }, ...items.flatMap(([, label, v]) => [el('dt', {}, label), el('dd', {}, v)]))))) : null);
}
// Required-field marking. The server owns the list of required fields
// (State.ref.requiredFields, from REQUIRED_FIELDS/PROGRESS_SECTIONS in
// kelp_erp_server.py) so the asterisks, the progress chips and the finalize
// check can never disagree. A red * follows the label of every required field.
function isReq(stage, key) {
  const r = State.ref && State.ref.requiredFields;
  return !!(r && Array.isArray(r[stage]) && r[stage].includes(key));
}
function reqLabel(label) { return el('span', { class: 'req-label' }, label); }
function rfield(stage, key, label, control) { return field(isReq(stage, key) ? reqLabel(label) : label, control); }
function reqLegend() {
  return el('div', { class: 'help req-legend' }, el('span', { class: 'req-star' }, '*'),
    ' Required to finalize the run. Notes and the Homogenization, Separation and Pasteurization sample points are optional.');
}
// At-a-glance progress for the production log's 7 sections: one labelled chip each --
// green with a tick only once every required field in that section has a value,
// amber with "filled/total" while partly done, grey when not started. Hover a chip
// to see exactly which required fields are still missing.
function stageProgress(run, opts) {
  opts = opts || {};
  const prog = run.progress;
  if (!prog || !(prog.sections || []).length) return null;
  const pct = prog.requiredTotal ? Math.round(prog.requiredFilled / prog.requiredTotal * 100) : 0;
  return el('div', { class: 'stage-progress' },
    el('div', { class: 'stage-steps' }, ...prog.sections.map(sec => {
      const state = sec.done ? 'done' : (sec.started ? 'partial' : 'empty');
      const kind = sec.optional ? 'optional' : 'required';
      const tip = sec.done ? sec.label + ' — all ' + sec.total + ' ' + kind + ' fields complete'
        : sec.label + ' — ' + (sec.total - sec.filled) + ' of ' + sec.total + ' ' + kind + ' field(s) missing:\n• ' + sec.missing.join('\n• ');
      // With opts.onSelect each chip is a button that opens/jumps to its section.
      return el(opts.onSelect ? 'button' : 'span', Object.assign({ class: 'stage-step ' + state, title: tip + (opts.onSelect ? '\n(click to open this section)' : '') },
        opts.onSelect ? { type: 'button', onclick: () => opts.onSelect(sec.key) } : {}),
        el('span', { class: 'stage-dot' }, sec.done ? '✓' : (sec.started ? sec.filled + '/' + sec.total : '')),
        el('span', { class: 'stage-name' }, sec.label));
    })),
    el('div', { class: 'stage-meter' + (prog.complete ? ' complete' : '') },
      el('span', { class: 'stage-meter-track' }, el('span', { class: 'stage-meter-bar', style: 'width:' + pct + '%' })),
      el('span', {}, prog.complete ? (opts.readyText || 'All required fields complete — ready to finalize')
        : prog.requiredFilled + ' of ' + prog.requiredTotal + ' required fields complete')));
}
// ---- Amend run: a finalized run's production log is locked; changing it needs an
// amendment (reason + category). Documents and label printing never do. ----
async function openRunLog(id, section) {
  const run = (await api('GET', '/production')).runs.find(x => x.id === id);
  if (run) openProcessLog(run, section);
}
// Presses every section's own Save button inside `root`, one at a time, so anything typed but not yet saved is saved. Returns the messages of
// the sections that could not be saved (empty = all saved). Used by Save & close and Finalize so no unsaved entry is silently dropped.
async function pressSectionSaves(root) {
  const failed = [];
  for (const btn of root.querySelectorAll('button.section-save')) {
    if (btn.disabled) continue;
    btn.click();
    for (let i = 0; i < 400 && btn.disabled; i++) await new Promise(r => setTimeout(r, 50));
    const msg = btn.nextElementSibling ? btn.nextElementSibling.textContent.trim() : '';
    if (msg && msg !== 'Saved.') failed.push(msg);
  }
  return failed;
}
function closeAllModals() { document.querySelectorAll('#modalRoot .modal-bg').forEach(m => m.remove()); }
// Greys out every control in a production-log view. Progress chips, the amend
// banner and per-sample label printing stay usable; controls added later (tables
// redrawn) are locked too.
function lockLogBody(root) {
  if (!mayChange()) root.classList.add('view-locked');          // KW-115: the Save / + / - buttons are not shown at all (styles.css), the rest is greyed out
  const apply = () => root.querySelectorAll('input, select, textarea, button').forEach(c => {
    if (!c.disabled && !c.closest('.allow-locked') && !c.classList.contains('stage-step') && !c.classList.contains('sop-icon')) c.disabled = true;
  });
  apply();
  new MutationObserver(apply).observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });      // (also a control a section switches back on by itself)
}
const viewOnlyBanner = text => el('div', { class: 'lock-banner allow-locked' }, el('span', {}, '🔒 View only. ' + text + ' You can read every entry, but not change it.'));
function logLockBanner(run, extra) {
  if (run.amendment && !canAmendLog()) {
    return el('div', { class: 'lock-banner allow-locked' }, el('span', {},
      '🔒 Under amendment by ' + (run.amendment.openedBy || '—') + ' — read only. Only users with the Production Log Amender permission can edit it.'));
  }
  if (run.amendment) {
    return el('div', { class: 'amend-banner allow-locked' },
      el('b', {}, '✏️ Amendment open'), ' — ' + (run.amendment.categoryLabel || '') + ': ' + run.amendment.reason
      + ' (opened by ' + (run.amendment.openedBy || '—') + '). Edit below, then submit the amendment. Product stays on hold until it is re-reviewed.',
      el('div', { class: 'actions' }, mayChange() && el('button', { type: 'button', onclick: () => openSubmitAmendment(run) }, 'Submit amendment…')));
  }
  return el('div', { class: 'lock-banner allow-locked' },
    el('span', {}, '🔒 Finalized — read only. ' + (extra || 'To change any production-log entry, the run must be amended (a reason is required and the change is recorded as a revision). Documents and printing labels are not affected.')
      + (canAmendLog() ? '' : !mayChange() ? ' Your account is View only.' : ' You don’t have the Production Log Amender permission — ask an administrator.')),
    canAmendLog() ? el('button', { type: 'button', onclick: () => openAmendDialog(run) }, '✏️ Amend run…') : null);
}
function amendBanner(run) {
  const a = run.amendment;
  return el('div', { class: 'amend-banner' },
    el('b', {}, 'Under amendment'), ' — ' + (a.categoryLabel || '') + ': ' + a.reason + '  (opened ' + fmtWhen(a.openedAt) + ' by ' + (a.openedBy || '—') + ')',
    el('div', { class: 'help', style: 'color:inherit' }, 'The log is unlocked for editing; unsold finished goods are held (Pending Release) until the amendment is submitted and re-reviewed.'),
    canAmendLog() ? el('div', { class: 'actions' },
      el('button', { onclick: () => openRunLog(run.id) }, 'Continue editing'),
      el('button', { class: 'secondary', onclick: () => openSubmitAmendment(run) }, 'Submit amendment…'),
      el('button', { class: 'secondary', onclick: async () => {
        if (!confirm('Cancel this amendment? Only possible if nothing has been changed; the run returns to its previous status.')) return;
        try { await api('POST', '/production/' + run.id + '/amendments/' + a.id + '/cancel', {}); toast('Amendment cancelled'); render(); }
        catch (e) { toast(e.message, true); }
      } }, 'Cancel amendment')) : null);
}
async function openAmendDialog(run) {
  const info = await api('GET', '/production/' + run.id + '/amendments');
  const imp = info.impact;
  const me = State.user || {};
  const catSel = selectFrom('', [['', 'Select a category…'], ...Object.entries(info.categories)]);
  const reason = el('textarea', { rows: '3', placeholder: 'What is being changed, and why?' });
  const pw = el('input', { type: 'password', autocomplete: 'off', placeholder: 'Your password (signature)' });
  const heldUnits = imp.lots.filter(l => l.status === 'on_hand').reduce((a, l) => a + (l.qty || 0), 0);
  const effects = [
    'The production log is unlocked for editing until the amendment is submitted.',
    'Changes are recorded as ONE revision with this reason and a field-by-field before/after.',
    ['pending_release', 'released', 'legacy', 'rejected'].includes(imp.state) ? 'The current review / release sign-off no longer stands; the run is re-reviewed after you submit.' : 'The run goes back to production-log review after you submit.',
    heldUnits > 0 ? fmt(heldUnits) + ' unsold unit(s) will be held (Pending Release) until re-released.' : null,
  ].filter(Boolean);
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Run', run.processingLot), el('span', {}, 'Status: ', releaseBadge(imp.state))),
    el('ul', { style: 'margin:6px 0 10px 18px;font-size:13px' }, ...effects.map(t => el('li', {}, t))),
    imp.shipped.length ? el('div', { class: 'amend-banner' }, '⚠ ' + imp.shipped.reduce((a, x) => a + x.qty, 0) + ' unit(s) from this run have already shipped ('
      + imp.shipped.map(x => x.qty + ' × ' + x.lot + ' on ' + x.shipment).join('; ') + '). The app cannot recall them — Quality should decide whether a deviation notice is needed.') : null,
    field(reqLabel('Category'), catSel), field(reqLabel('Reason'), reason),
    imp.needsSignature ? el('div', {},
      el('div', { class: 'help' }, 'This run has been reviewed/released, so amending it is a signed act: re-enter your password. It is re-reviewed before product can be sold again.'),
      field(reqLabel('Password'), pw)) : null);
  modal('Amend run — ' + run.processingLot, body, async () => {
    if (!catSel.value) throw new Error('Choose a category.');
    if (reason.value.trim().length < 5) throw new Error('Enter the reason for the amendment.');
    await api('POST', '/production/' + run.id + '/amendments', { category: catSel.value, reason: reason.value.trim(), password: pw.value || undefined });
    toast('Amendment opened — the production log is now editable.');
    closeAllModals(); render(); openRunLog(run.id);
  }, 'Open amendment');
}
async function openSubmitAmendment(run) {
  const a = run.amendment;
  const pv = await api('GET', '/production/' + run.id + '/amendments/' + a.id + '/preview');
  const comment = el('textarea', { rows: '2', placeholder: 'Optional note for the reviewer' });
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Run', run.processingLot), sl('Category', a.categoryLabel), sl('Reason', a.reason)),
    el('h3', { style: 'margin:10px 0 4px;font-size:14px' }, 'Changes in this amendment (' + pv.changes.length + ')'),
    pv.changes.length ? el('div', { class: 'tablewrap' }, el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, 'Field'), el('th', {}, 'From'), el('th', {}, 'To'))),
      el('tbody', {}, ...pv.changes.map(c => el('tr', {}, el('td', {}, c.field), el('td', { class: 'muted' }, c.old ?? '—'), el('td', {}, el('b', {}, c.new ?? '—')))))))
      : el('div', { class: 'help' }, 'No changes have been made yet. If none are needed, cancel the amendment instead.'),
    pv.missingRequired.length ? el('div', { class: 'error' }, 'This run was complete before the amendment — required fields can’t be left blank: ' + pv.missingRequired.join('; ')) : null,
    field('Note', comment),
    el('div', { class: 'help' }, 'On submit the changes become a new revision and the run goes back for production-log review; finished goods stay on hold until it is re-released.'));
  modal('Submit amendment — ' + run.processingLot, body, async () => {
    if (!pv.changes.length) throw new Error('No changes have been made — cancel the amendment instead.');
    if (pv.missingRequired.length) throw new Error('Required fields are missing — complete them first.');
    await api('POST', '/production/' + run.id + '/amendments/' + a.id + '/submit', { comment: comment.value || null });
    toast('Amendment submitted for review.');
    closeAllModals(); render();
  }, 'Submit for review');
}
// ---- Data integrity check (admin / Quality Manager) ----
function askPassword(title, message) {
  return new Promise(resolve => {
    const pw = el('input', { type: 'password', autocomplete: 'off' });
    modal(title, el('div', {}, el('div', { class: 'help' }, message), field('Password', pw)), async () => {
      if (!pw.value) throw new Error('Enter your password.');
      resolve(pw.value);
    }, 'Confirm');
  });
}
async function openIntegrityCheck() {
  const host = el('div', {});
  async function draw(r) {
    host.innerHTML = '';
    const sev = { error: 'low', warning: 'hold', info: 'wip' };
    host.append(el('div', { class: 'summary-line' }, sl('Checked', fmtWhen(r.checkedAt)),
      sl('Errors', r.summary.error), sl('Warnings', r.summary.warning), sl('Info', r.summary.info),
      el('span', {}, 'Audit chain: ', badge(r.chain.ok ? 'on_hand' : 'low', r.chain.ok ? 'intact (' + r.chain.events + ' events)' : 'BROKEN'))));
    if (!r.issues.length) { host.append(el('div', { class: 'empty card' }, '✓ No inconsistencies found.')); return; }
    host.append(table(['', 'Area', 'Run / batch', 'Finding', ''], r.issues.map(i => [
      el('span', { class: 'int-sev' }, badge(sev[i.severity], i.severity)), i.area, i.run ? mono(i.run) : '—',
      el('div', {}, i.message, i.action ? el('div', { class: 'help' }, '→ ' + i.action) : null),
      i.repair ? el('button', { class: 'secondary', onclick: async () => {
        const pwd = await askPassword('Repair — ' + i.area, 'Applies the fix and records it in the audit trail. Enter your password to confirm.');
        try { draw(await api('POST', '/integrity/repair', { kind: i.repair, runId: i.runId, batchId: i.batchId, password: pwd })); toast('Repair applied'); }
        catch (e) { toast(e.message, true); }
      } }, 'Repair') : null]), [false, false, false, false, false]));
  }
  const body = el('div', {}, el('div', { class: 'help' }, 'Cross-checks each finalized run against the records derived from it (and each completed pre-processing batch against the inventory ledger): finished-goods lots vs packaging entries, output litres, container/label stock commits, release status vs lot status, the signed log vs the current log, open amendments and the audit chain. Documents are not part of the check.'),
    host);
  modal('Data integrity check', body, async () => {}, 'Close', { wide: true, noCancel: true });
  host.append(el('div', { class: 'help' }, 'Checking…'));
  try { await draw(await api('GET', '/integrity')); } catch (e) { host.innerHTML = ''; host.append(el('div', { class: 'error' }, e.message)); }
}
const canAmendLog = () => !!(State.user && State.user.canAmendLog);
const canIntegrity = () => !!(State.user && (State.user.role === 'admin' || State.user.isQualityManager));

// Quiet bar-chart icon in the card's title row (not an action button): hover explains the Yield & Usage
// analysis setting and shows this run's current state; click opens the Analysis window.
function analysisInfoButton(run) {
  const tip = run.excludeFromStats
    ? 'Yield & Usage analysis: this run is EXCLUDED' + (run.excludeReason ? ' (' + run.excludeReason + ')' : '') + '. Click to change.'
    : 'Yield & Usage analysis: this run is included in the statistics. Click to exclude a test, spoiled or unrepresentative run.';
  const shown = mayChange() ? tip : tip.replace(/ Click to .*$/, '');
  // bar-chart glyph = "analysis"; a slash through it when the run is excluded
  const svg = '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">'
    + '<rect x="2" y="9" width="3" height="5" rx=".6"/><rect x="6.5" y="5" width="3" height="9" rx=".6"/><rect x="11" y="2" width="3" height="12" rx=".6"/>'
    + (run.excludeFromStats ? '<path d="M1.5 14.5 14.5 1.5" stroke="#fff" stroke-width="3.2" stroke-linecap="round"/><path d="M1.5 14.5 14.5 1.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' : '')
    + '</svg>';
  return el('button', { type: 'button', class: 'info-btn' + (run.excludeFromStats ? ' on' : ''), 'data-tip': shown, 'aria-label': shown,
    onclick: () => mayChange() && editRun(run), html: svg });
}
// Opens (and scrolls to) one section of a production-log modal: sections are the
// top-level accordions, identified by their summary text.
const LOG_SECTION_TITLES = { feedstock: 'Feedstock', homogenization: 'Homogenization', extraction: 'Extraction',
  separation: 'Separation', pasteurization: 'Pasteurization', dilution: 'Dilution & Preservation', packaging: 'Packaging' };
function jumpToSection(root, key) {
  const title = LOG_SECTION_TITLES[key];
  const target = [...root.querySelectorAll(':scope > details.accordion')]
    .find(d => (d.querySelector('summary')?.textContent || '').trim() === title);
  if (!target) return;
  target.open = true;
  setTimeout(() => target.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
}
// Revision tracker for a finalized run's production log: Rev 1 is the finalized
// record; every later change (any section) adds a revision with who/when and a
// field-by-field old -> new diff.
// Every free-text note on a finalized run in one list (KW-28): machine failures and process changes are written in the Notes boxes and in amendment reasons, and the reviewer has to see
// them without opening each section. `events` (optional) adds what the signers wrote (returned for correction, release comments).
function runNoteItems(run, events) {
  const items = [];
  const add = (source, text, who, at) => { if (text && String(text).trim()) items.push({ source, text: String(text).trim(), who: who || '', at: at || '' }); };
  if (run.amendment) add('Open amendment — ' + (run.amendment.categoryLabel || ''), run.amendment.reason, run.amendment.openedBy, run.amendment.openedAt);
  (run.revisions || []).filter(r => r.kind === 'amendment').slice().reverse().forEach(r => {
    add('Rev ' + r.rev + ' amendment' + (r.category ? ' — ' + r.category : '') + ' (reason)', r.reason, r.by, r.at);
    add('Rev ' + r.rev + ' amendment (note to the reviewer)', r.comment, r.by, r.at);
  });
  add('Run notes', run.notes);
  (run.logNotes || []).forEach(n => add('Note — ' + (n.sectionLabel || n.section), n.body, n.by, n.at));
  if (run.stages && run.stages.extraction && run.stages.extraction.bypassed) add('Extraction bypassed', run.stages.extraction.bypassComment);
  (run.inputs || []).forEach(i => {
    add('Feedstock ' + i.toteLot + (i.decision === 'rejected' ? ' (rejected)' : ''), i.notes);
    if (i.decision === 'rejected') add('Feedstock ' + i.toteLot + ' — rejection reason', i.rejectionReason);
  });
  (run.dilutions || []).forEach(d => add('Dilution tank ' + (d.tank || ''), d.notes));
  (events || []).filter(e => e.comment && e.type !== 'amendment_opened' && e.type !== 'amendment_submitted')   // both are already listed above with their revision.slice().reverse()
    .forEach(e => add((RELEASE_EVENTS[e.type] || e.type) + ' (comment)', e.comment, e.user, e.at));
  return items;
}
function runNotesPanel(run, events, opts = {}) {
  const items = runNoteItems(run, events);
  if (!items.length) return opts.emptyText ? el('div', { class: 'help', style: 'margin:6px 0' }, opts.emptyText) : null;
  // KW-106: a collapsible box -- closed on a run card (the count and the first note's first line show), open under an open amendment or when the caller asks (the Product Release window)
  const first = (items[0].text.split('\n')[0] || '').trim();
  return el('details', { class: 'notes-panel', ...(opts.open === true || run.amendment ? { open: '' } : {}) },
    el('summary', {}, el('b', {}, 'Notes on this run (' + items.length + ')'), el('span', { class: 'muted np-preview' }, ' — ' + (first.length > 110 ? first.slice(0, 110) + '…' : first))),
    ...items.map(n => {
      const long = n.text.split('\n').length > 3 || n.text.length > 280;          // a long note shows three lines and a Show more
      const txt = el('div', { class: 'np-text' + (long ? ' clamped' : '') }, n.text);
      return el('div', { class: 'np-item' },
        el('b', {}, n.source), n.who || n.at ? el('span', { class: 'muted' }, ' · ' + [n.who, n.at ? fmtWhen(n.at) : ''].filter(Boolean).join(' · ')) : null,
        txt,
        long ? el('button', { type: 'button', class: 'ghost np-more', onclick: e => { e.target.textContent = txt.classList.toggle('clamped') ? 'Show more' : 'Show less'; } }, 'Show more') : null);
    }));
}
function revisionTracker(run) {
  const revs = (run.revisions || []).slice().reverse();   // newest first
  const latest = run.revision || 1;
  const head = revs[0];
  const wrap = el('details', { class: 'rev-tracker' },
    el('summary', {}, el('span', { class: 'rev-badge' }, 'Rev ' + latest), 'Revision tracker',
      el('span', { class: 'muted', style: 'font-weight:normal' },
        latest > 1 && head ? '  ·  last changed ' + fmtWhen(head.at) + ' by ' + (head.by || '—') : '  ·  no changes since finalized')));
  revs.forEach((r, i) => {
    const n = (r.changes || []).length;
    wrap.append(el('details', { class: 'rev-item' + (i === 0 ? ' current' : '') },
      el('summary', {}, el('span', { class: 'rev-badge', style: 'background:' + (i === 0 ? 'var(--teal-dark)' : '#8aa39f') }, 'Rev ' + r.rev),
        el('b', {}, fmtWhen(r.at)), ' · ', r.by || '—', ' — ', el('span', { class: 'muted' }, r.summary || (r.kind === 'finalized' ? 'Finalized' : ''))),
      n ? el('div', { class: 'rev-body' },
        el('div', { class: 'tablewrap' }, el('table', {},
        el('thead', {}, el('tr', {}, el('th', {}, 'Field'), el('th', {}, 'From'), el('th', {}, 'To'))),
        el('tbody', {}, ...r.changes.map(c => el('tr', {}, el('td', {}, c.field),
          el('td', { class: 'muted' }, c.old ?? '—'), el('td', {}, el('b', {}, c.new ?? '—')))))))) : null));
  });
  return wrap;
}
function draftCard(d, lossSum) {
  const pkgSummary = (d.packages || []).filter(p => p.qty > 0).map(p => `${fmt(p.qty)} × ${p.size}`).join(', ') || '—';
  return el('div', { class: 'card' },
    el('div', { class: 'page-head', style: 'margin:0 0 8px' },
      el('h3', { style: 'margin:0' }, mono(d.processingLot), '  ', el('span', { class: 'badge hold' }, 'Not yet submitted'), d.historical ? [' ', el('span', { class: 'pill' }, 'Historical')] : null, ' ', lossBadge(lossSum, d.id, d.processingLot), ' ', presenceBadge('run:' + d.id)),
      el('div', { class: 'actions' },
        el('button', { onclick: () => openRun(d) }, mayChange() ? 'Resume' : 'View'),
        mayChange() && el('button', { class: 'secondary', onclick: () => newLossReport({ runId: d.id }), title: 'Report product lost from this run' }, 'Report a loss'),
        el('button', { class: 'secondary', onclick: () => openSampleLabels(d) }, 'Print sample labels'),
        mayChange() && el('button', { class: 'danger', onclick: () => discardDraft(d) }, 'Discard'))),
    el('div', { class: 'summary-line' },
      sl('Run date', d.runDate), sl('SKU', d.sku ? skuName(d.sku) : '—'),
      sl('Totes selected', d.toteLots.length ? d.toteLots.join(', ') : '—'),
      sl('Packaging', pkgSummary), d.operators ? sl('Operators', d.operators) : null),
    stageProgress(d, { onSelect: key => openRun(d, { section: key }) }),
    el('div', { class: 'muted', style: 'margin-top:6px;font-size:12px' }, 'Click a section above to open it. Revision tracking starts when the run is finalized.'),
    d.notes ? el('div', { class: 'muted', style: 'margin-top:4px;font-size:12px' }, '“' + d.notes + '”') : null);
}
async function discardDraft(d) {
  if (!confirm('Discard this in-progress run? This cannot be undone.')) return;
  await api('DELETE', '/production/drafts/' + d.id);
  toast('Draft discarded');
  render();
}
// Every timestamp we display is stamped in UTC (now_iso() / Date#toISOString())
// — render it in Pacific time (DST-aware) rather than showing raw UTC, which
// otherwise reads 7-8 hrs ahead of the plant's actual local time.
const DISPLAY_TZ = 'America/Vancouver';
function fmtWhen(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.replace('T', ' ').replace('Z', '').slice(0, 16);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: DISPLAY_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(d);
  const get = t => (parts.find(p => p.type === t) || {}).value;
  return get('year') + '-' + get('month') + '-' + get('day') + ' ' + get('hour') + ':' + get('minute');
}
// "Analysis": the run's Yield & Usage analysis setting (exclude a test / spoiled / unrepresentative run).
// It is not a production-log entry, so it never needs an amendment. Amending the log is the card's
// "Amend run" button; run date / location / operators / notes live in the Process log's Initiation section.
async function editRun(run) {
  // One tidy option row (same look as the user-permission checklist); the reason field only
  // appears while the option is ticked, and is required then.
  const cb = el('input', { type: 'checkbox', id: 'e_excl' });
  cb.checked = !!run.excludeFromStats;
  const reason = el('input', { id: 'e_excl_reason', value: run.excludeReason || '', placeholder: 'e.g. test run, spoiled batch, unrepresentative yield' });
  const reasonField = field(reqLabel('Reason for excluding'), reason);
  const row = el('label', { class: 'perm-item' + (cb.checked ? ' on' : '') }, cb,
    el('span', { class: 'perm-text' }, el('b', {}, 'Exclude this run from the analysis'),
      el('small', {}, 'Leaves it out of the Yield & Usage statistics (test, spoiled or unrepresentative runs). It stays visible behind “Show excluded”.')));
  const sync = () => { row.classList.toggle('on', cb.checked); reasonField.classList.toggle('hidden', !cb.checked); };
  cb.addEventListener('change', () => { sync(); if (cb.checked) reason.focus(); });
  sync();
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Run', run.processingLot), sl('Product', skuName(run.sku))),
    el('div', { class: 'perm-box' }, el('div', { class: 'perm-title' }, 'Yield & Usage analysis'),
      el('div', { class: 'perm-list' }, row)),
    reasonField,
    el('div', { class: 'perm-note' }, 'Not a production-log entry, so no amendment is needed. The change is logged with your name.'));
  modal('Analysis — ' + run.processingLot, body, async () => {
    if (cb.checked && !reason.value.trim()) throw new Error('Enter a reason for excluding this run.');
    const r = await api('PUT', '/production/' + run.id, { excludeFromStats: cb.checked ? 1 : 0, excludeReason: cb.checked ? reason.value : '' });
    State.ref = await api('GET', '/refdata');
    toast(r.changed ? 'Analysis setting saved' : 'No changes');
    render();
  }, 'Save');
}
function fmtBytes(n) {
  if (n == null) return '—';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
function fileIcon(ct) {
  ct = ct || '';
  if (ct.includes('pdf')) return '📄';
  if (ct.startsWith('image/')) return '🖼️';
  if (ct.includes('sheet') || ct.includes('excel') || ct.includes('csv')) return '📊';
  if (ct.includes('word') || ct.includes('document')) return '📝';
  return '📎';
}
function attDownloadUrl(rid, aid, dl) {
  return '/api/production/' + rid + '/attachments/' + aid + '/download?' +
    (dl ? 'dl=1&' : '') + 'token=' + encodeURIComponent(dlToken());
}
/* Take a picture with the device's camera (KW-102). Opens a live view with a Take photo button (rear camera where there is one) and resolves with the picture as a File, or null when the
   person cancels. Where the browser has no camera API or the person refuses the camera it resolves undefined, and the caller falls back to the file input with capture="environment". */
function takePhotoFile() {
  return new Promise(async resolve => {
    if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) { resolve(undefined); return; }
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false }); }
    catch (e) { resolve(undefined); return; }
    const video = el('video', { autoplay: '', playsinline: '', muted: '', style: 'width:100%;max-height:60vh;background:#000;border-radius:8px' });
    video.muted = true; video.srcObject = stream;
    const err = el('div', { class: 'error' });
    const snap = el('button', { type: 'button' }, 'Take photo'), cancel = el('button', { type: 'button', class: 'secondary' }, 'Cancel');
    const bg = el('div', { class: 'modal-bg', style: 'z-index:95' }, el('div', { class: 'modal' },
      el('button', { type: 'button', class: 'modal-close-x', 'aria-label': 'Close', title: 'Close', onclick: () => cancel.click() }, '×'), el('h3', {}, 'Take photo'), video, err, el('div', { class: 'modal-actions' }, cancel, snap)));
    const watch = new MutationObserver(() => { if (!bg.isConnected) { stop(); watch.disconnect(); resolve(null); } });       // closed from elsewhere (sign-out, another window)
    function stop() { stream.getTracks().forEach(t => t.stop()); }
    function done(file) { watch.disconnect(); stop(); bg.remove(); resolve(file); }
    cancel.addEventListener('click', () => done(null));
    snap.addEventListener('click', () => {
      if (!video.videoWidth) { err.textContent = 'The camera is not ready yet. Wait a moment and try again.'; return; }
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth; canvas.height = video.videoHeight;
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(blob => {
        if (!blob) { err.textContent = 'The picture could not be taken. Try again.'; return; }
        const t = new Date(), p = n => String(n).padStart(2, '0');
        done(new File([blob], 'photo-' + t.getFullYear() + p(t.getMonth() + 1) + p(t.getDate()) + '-' + p(t.getHours()) + p(t.getMinutes()) + p(t.getSeconds()) + '.jpg', { type: 'image/jpeg' }));
      }, 'image/jpeg', 0.9);
    });
    $('#modalRoot').append(bg);
    watch.observe($('#modalRoot'), { childList: true });
  });
}
// (KW-102) a picture offered from a tote's own record ('tote:<id>') or from the tote's earlier run ('run:<run id>:<id>'): its download link
function photoSourceUrl(toteId, marker) { const p = String(marker).split(':'); return p[0] === 'run' ? attDownloadUrl(+p[1], +p[2], false) : toteAttDownloadUrl(toteId, +p[1], false); }
function toteAttDownloadUrl(tid, aid, dl) {
  return '/api/totes/' + tid + '/attachments/' + aid + '/download?' +
    (dl ? 'dl=1&' : '') + 'token=' + encodeURIComponent(dlToken());
}
function sopDownloadUrl(sid, dl) {
  return '/api/sop-documents/' + sid + '/download?' +
    (dl ? 'dl=1&' : '') + 'token=' + encodeURIComponent(dlToken());
}
// SOP links: an administrator chooses which SOPs are linked at each place of the production log, the CIP log, Samples and Shipping (Admin > SOPs). A spot is any element carrying
// data-sop-spot="<key>" (a section, a box) or a window whose title starts with one of SOP_WINDOW_SPOTS: a small SOP icon (KW-12) is placed next to its title automatically (and kept
// up to date as the page changes); clicking it lists the SOPs linked there, each opening its current file. The keys are SOP_SPOTS on the server; a test keeps both lists in step.
const SOP_WINDOW_SPOTS = [['Log CIP', 'cip.event_window'], ['Edit CIP —', 'cip.event_window'], ['Sample —', 'samples.sample_window'],
  ['Preview requisition —', 'samples.requisition_window'], ['Requisition REQ-', 'samples.requisition_window'], ['Requisitions created', 'samples.requisition_window'],
  ['New shipment', 'shipping.shipment_window'], ['Edit shipment —', 'shipping.shipment_window'], ['Correct shipment —', 'shipping.shipment_window']];
const SAMPLE_VIEW_SPOTS = { catalogue: 'samples.catalogue', retention: 'samples.retention', cart: 'samples.cart', requisitions: 'samples.requisitions' };
const sopLabel = s => (s.docNumber ? s.docNumber + ' ' : '') + s.name + (s.revision ? ' (rev ' + s.revision + ')' : '');
const sopsAt = spot => ((State.ref && State.ref.sopLinks && State.ref.sopLinks[spot]) || []).map(id => (State.ref.sops || []).find(s => s.id === id)).filter(Boolean);
// The list shown when an SOP icon is clicked: a small popup under the icon, closed by a click elsewhere, Escape or a scroll of the page.
function showSopPopup(anchor, sops) {
  document.querySelectorAll('.sop-popup').forEach(p => p.remove());
  const items = sops.map(s => s.status === 'withdrawn' ? el('div', { class: 'sop-popup-item muted', title: 'This SOP has been withdrawn' }, '📄 ' + sopLabel(s) + ' — withdrawn')
    : !s.hasFile ? el('div', { class: 'sop-popup-item muted' }, '📄 ' + sopLabel(s) + ' — no file yet')
    : el('a', { class: 'sop-popup-item', href: sopDownloadUrl(s.id, false), target: '_blank', rel: 'noopener' }, '📄 ' + sopLabel(s)));
  const pop = el('div', { class: 'sop-popup', role: 'menu' }, el('div', { class: 'sop-popup-head' }, sops.length === 1 ? 'SOP for this section' : 'SOPs for this section'), ...items);
  document.body.append(pop);
  const r = anchor.getBoundingClientRect();
  pop.style.top = Math.min(r.bottom + 6, window.innerHeight - pop.offsetHeight - 8) + 'px';
  pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pop.offsetWidth - 8)) + 'px';
  const close = e => { if (e && e.type === 'keydown' && e.key !== 'Escape') return; if (e && e.type === 'click' && (pop.contains(e.target) || anchor.contains(e.target))) return;
    pop.remove(); document.removeEventListener('click', close, true); document.removeEventListener('keydown', close, true); window.removeEventListener('scroll', close, true); };
  setTimeout(() => { document.addEventListener('click', close, true); document.addEventListener('keydown', close, true); window.addEventListener('scroll', close, true); });
}
function sopSlotNode(spot) {
  const sops = sopsAt(spot);
  if (!sops.length) return null;
  const btn = el('button', { type: 'button', class: 'sop-icon', title: 'SOP: ' + sops.map(sopLabel).join(' · '), 'aria-label': 'Show the SOPs for this section' }, '📄');
  btn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); showSopPopup(btn, sopsAt(spot)); });         // inside an accordion summary: do not open / close the section
  return btn;
}
function applySopSlots(root) {
  (root || document).querySelectorAll('[data-sop-spot]').forEach(host => {
    const want = sopSlotNode(host.getAttribute('data-sop-spot'));
    const have = host._sopSlot, sig = want ? want.title : '';
    if (have && want && have.isConnected && host._sopSig === sig) return;                  // already showing the same thing
    if (have) have.remove();
    host._sopSlot = want; host._sopSig = sig;
    if (!want) return;
    // where in the element: beside the title of a QC check box, of a window, or of a section (its summary line); a plain block gets a small right-aligned icon row at its top
    const title = host.classList.contains('qc-check-box') ? host.querySelector(':scope > .qc-check-title')
      : host.classList.contains('modal') ? host.querySelector(':scope > h3')
      : host.tagName === 'DETAILS' ? host.querySelector(':scope > summary') : null;
    if (title) title.append(want);
    else { const row = el('div', { class: 'sop-icon-row' }, want); host._sopSlot = row; host.prepend(row); }
  });
}
let sopSlotTimer = null;
new MutationObserver(() => { clearTimeout(sopSlotTimer); sopSlotTimer = setTimeout(() => applySopSlots(document.body), 100); })
  .observe(document.body, { childList: true, subtree: true });
// Photos are shrunk in the browser before they are uploaded (KW-03): the server keeps every image exactly as it arrives on a small disk, and a phone / tablet photo is 2-5 MB.
// JPEG / PNG / WebP photos are redrawn at most IMAGE_MAX_PX on the long side and saved as JPEG at IMAGE_QUALITY (typically 150-500 KB). Anything the browser cannot redraw (HEIC, GIF, PDF,
// Word ...) is sent as it is, and so is a photo that is already smaller than the shrunk copy.
const IMAGE_MAX_PX = 1600, IMAGE_QUALITY = 0.8;
async function shrinkImage(file) {
  if (!file || !/^image\/(jpeg|png|webp)$/.test(file.type || '') || typeof createImageBitmap !== 'function') return null;
  try {
    const bmp = await createImageBitmap(file);                       // honours the photo's rotation (EXIF) in current browsers
    const scale = Math.min(1, IMAGE_MAX_PX / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale)), h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);                // a PNG's transparent areas must not turn black
    ctx.drawImage(bmp, 0, 0, w, h);
    if (bmp.close) bmp.close();
    const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', IMAGE_QUALITY));
    if (!blob || blob.size >= file.size) return null;
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg', lastModified: file.lastModified });
  } catch (e) { return null; }
}
async function prepareUpload(file) { return (await shrinkImage(file)) || file; }
async function uploadAtt(rid, file0) {
  const file = await prepareUpload(file0);
  return new Promise((resolve, reject) => {
    if (file.size > 25 * 1024 * 1024) return reject(new Error(file0.name + ' exceeds the 25 MB limit'));
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const b64 = String(reader.result).split(',')[1];
        const resp = await api('POST', '/production/' + rid + '/attachments',
          { filename: file.name, contentType: file.type || 'application/octet-stream', dataB64: b64 });
        resolve(resp);
      } catch (e) { reject(e); }
    };
    reader.onerror = () => reject(new Error('Could not read ' + file.name));
    reader.readAsDataURL(file);
  });
}
function coaPdfUrl(rid, dl) {
  return '/api/production/' + rid + '/coa.pdf?' + (dl ? 'dl=1&' : '') + 'token=' + encodeURIComponent(dlToken());
}
function summaryPdfUrl(rid, dl) {
  return '/api/production/' + rid + '/summary.pdf?' + (dl ? 'dl=1&' : '') + 'token=' + encodeURIComponent(dlToken());
}
async function openAttachments(run) {
  const listHost = el('div', {});
  const status = el('div', { class: 'help' });
  const fileInput = el('input', { type: 'file', multiple: 'multiple',
    accept: '.pdf,image/*,.doc,.docx,.xls,.xlsx,.txt,.csv,.heic' });
  // capture="environment" hands off straight to the rear camera on phones/tablets
  // instead of the general photo/file picker; desktop browsers just ignore it.
  const cameraInput = el('input', { type: 'file', accept: 'image/*', capture: 'environment', style: 'display:none' });
  const cameraBtn = el('button', { class: 'secondary', type: 'button', onclick: async () => {           // the camera itself (KW-102), the capture input only where the browser has no camera API
    const shot = await takePhotoFile();
    if (shot === undefined) cameraInput.click(); else if (shot) handleFiles([shot]);
  } }, '📷 Take photo');
  async function refresh() { drawList((await api('GET', '/production/' + run.id + '/attachments')).attachments); }
  function drawList(atts) {
    listHost.innerHTML = '';
    if (!atts.length) { listHost.append(el('div', { class: 'help' }, 'No documents attached yet.')); return; }
    listHost.append(table(['Document', 'Size', 'Added by', 'When', ''], atts.map(a => [
      el('span', {}, fileIcon(a.contentType) + ' ', a.filename),
      fmtBytes(a.size), a.uploadedBy || '—', fmtWhen(a.uploadedAt),
      rowActions([
        ['View', () => window.open(attDownloadUrl(run.id, a.id, false), '_blank')],
        /\.(docx|xlsx)$/i.test(a.filename || '') ? ['Preview', () => previewAttachment(run.id, a.id, a.filename)] : null,
        ['Download', () => { const l = el('a', { href: attDownloadUrl(run.id, a.id, true), download: a.filename }); document.body.append(l); l.click(); l.remove(); }],
        mayChange() && ['Delete', async () => { if (!confirm('Remove “' + a.filename + '”?')) return; await api('DELETE', '/production/' + run.id + '/attachments/' + a.id); toast('Removed'); refresh(); }, 'danger']
      ])
    ]), [false, true, false, false, false]));
  }
  async function handleFiles(fileList) {
    const files = [...fileList]; if (!files.length) return;
    status.textContent = 'Uploading ' + files.length + ' file(s)…';
    try {
      for (const f of files) await uploadAtt(run.id, f);
      status.textContent = ''; await refresh(); toast('Uploaded'); State.attachmentsChanged = true;
    } catch (e) { status.textContent = ''; toast(e.message, true); await refresh(); }
  }
  fileInput.addEventListener('change', async () => { await handleFiles(fileInput.files); fileInput.value = ''; });
  cameraInput.addEventListener('change', async () => { await handleFiles(cameraInput.files); cameraInput.value = ''; });
  // The Production Log Summary is generated on demand from the current log (never stale), so it sits above the uploaded files.
  const summaryCard = run.status === 'completed' ? el('div', { class: 'card', style: 'margin:10px 0;padding:12px 14px' },
    el('div', { style: 'display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap' },
      el('div', {}, el('b', {}, '📄 Production log summary (PDF)'),
        el('div', { class: 'help' }, 'Key results for every section, a quality scorecard and a sample summary — generated from the current log each time.')),
      el('div', { style: 'display:flex;gap:8px' },
        el('button', { type: 'button', onclick: () => window.open(summaryPdfUrl(run.id, false), '_blank') }, 'View'),
        el('button', { type: 'button', class: 'secondary', onclick: () => { const l = el('a', { href: summaryPdfUrl(run.id, true), download: run.processingLot + '_Production-Log-Summary.pdf' }); document.body.append(l); l.click(); l.remove(); } }, '⬇ Download')))) : null;
  const coaCard = run.status === 'completed' ? el('div', { class: 'card', style: 'margin:10px 0;padding:12px 14px' },
    el('div', { style: 'display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap' },
      el('div', {}, el('b', {}, '🧫 Certificate of Analysis (PDF)'),
        el('div', { class: 'help' }, 'Results against the product specification, from the lab results entered for this run. ' + (mayChange() ? 'Upload the lab reports below, then enter their values under Lab results.' : ''))),
      el('div', { style: 'display:flex;gap:8px' },
        el('button', { type: 'button', onclick: () => window.open(coaPdfUrl(run.id, false), '_blank') }, 'View'),
        el('button', { type: 'button', class: 'secondary', onclick: () => { const l = el('a', { href: coaPdfUrl(run.id, true), download: run.processingLot + '_Certificate-of-Analysis.pdf' }); document.body.append(l); l.click(); l.remove(); } }, '⬇ Download'),
        el('button', { type: 'button', class: 'secondary', onclick: () => openLabResults(run) }, 'Lab results…')))) : null;
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Run', run.processingLot),
      el('span', { class: 'muted' }, 'lab results, paper logs, images — PDF, images, Office docs (max 25 MB each)')),
    summaryCard, coaCard,
    el('label', {}, 'Attached documents'), listHost,
    mayChange() && el('div', { style: 'margin-top:16px' },
      el('label', {}, 'Add documents'),
      el('div', { style: 'display:flex;gap:10px;align-items:center;flex-wrap:wrap' }, fileInput, cameraBtn, cameraInput),
      status));
  await refresh();
  modal('Documents — ' + run.processingLot, body, async () => { if (State.attachmentsChanged) { State.attachmentsChanged = false; render(); } }, 'Done');
}
function sl(k, val) { return el('span', {}, k + ': ', el('b', {}, val)); }

/* ---------------- Quality control log ---------------- */
// Restricts a Value input to digits and one decimal point, groups the integer
// part with commas as the user types, and caps decimal digits at maxDecimals
// (a number, or a function returning one — density measurements get 3, every
// other measurement 2, per QC policy). `allowNegative` (off by default, so
// every existing QC call site is unaffected) permits a leading "-", needed
// for signed readings like ORP (mV).
function attachNumericMask(input, maxDecimals, allowNegative) {
  const getMax = typeof maxDecimals === 'function' ? maxDecimals : () => maxDecimals;
  input.addEventListener('input', () => {
    const caretFromEnd = input.value.length - input.selectionStart;
    const neg = allowNegative && input.value.trim().startsWith('-');
    let raw = input.value.replace(/[^0-9.]/g, '');
    const firstDot = raw.indexOf('.');
    if (firstDot !== -1) raw = raw.slice(0, firstDot + 1) + raw.slice(firstDot + 1).replace(/\./g, '');
    let [intPart, fracPart] = raw.split('.');
    if (fracPart !== undefined) fracPart = fracPart.slice(0, getMax());
    const intGrouped = intPart ? Number(intPart).toLocaleString('en-US') : '';
    input.value = (neg ? '-' : '') + intGrouped + (fracPart !== undefined ? '.' + fracPart : '');
    const newCaret = Math.max(0, input.value.length - caretFromEnd);
    input.setSelectionRange(newCaret, newCaret);
  });
}
function qcMaxDecimals(unit) { return unit === 'g/mL' ? 3 : 2; }   // density (ρ) gets 3 places, everything else 2
function qcParseValue(s) { return parseFloat(String(s).replace(/,/g, '')); }
function formatQcValue(n, maxDecimals) {
  const num = Number(n);
  return Number.isNaN(num) ? '' : num.toLocaleString('en-US', { maximumFractionDigits: maxDecimals });
}

/* ---------------- Quality Control: control charts ---------------- */
// One measurement at a time (process QC checks, feedstock per tote, laboratory results), shown as an individuals control chart over the run
// sequence, with summary statistics, hand-set control limits (+ a recommendation that firms up as data arrives), the specification, and the
// within-run (process profile) and between-run / farm / species / SKU views. Everything is computed here from GET /api/qc-charts.
const QC_COLORS = ['#2f8f83', '#d97706', '#5b6fd6', '#c2410c', '#7c3aed', '#0e7490', '#be185d', '#65a30d', '#8b6b3e', '#6b7280'];
const QC_NEUTRAL = '#2f8f83';
const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs, ...kids) {
  const e = document.createElementNS(SVG_NS, tag);
  Object.entries(attrs || {}).forEach(([k, v]) => { if (v != null && v !== false) e.setAttribute(k, v === true ? '' : v); });
  kids.flat().forEach(c => { if (c != null) e.append(c.nodeType ? c : document.createTextNode(String(c))); });
  return e;
}
const qcSum = a => a.reduce((s, x) => s + x, 0);
const qcMean = a => qcSum(a) / a.length;
const qcSd = a => { if (a.length < 2) return null; const m = qcMean(a); return Math.sqrt(qcSum(a.map(x => (x - m) ** 2)) / (a.length - 1)); };
const qcMedian = a => { const s = [...a].sort((x, y) => x - y), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
function qcSummary(vals) {
  if (!vals.length) return null;
  const mean = qcMean(vals), sd = qcSd(vals);
  return { n: vals.length, mean, sd, median: qcMedian(vals), min: Math.min(...vals), max: Math.max(...vals), cv: sd != null && mean ? Math.abs(sd / mean) * 100 : null };
}
// number formatting that follows the size of the numbers (no more digits than the data can support)
function qcFmt(v, ref) {
  if (v == null || !isFinite(v)) return '—';
  const a = Math.abs(ref != null ? ref : v);
  const d = a >= 1000 ? 0 : a >= 100 ? 1 : a >= 10 ? 2 : a >= 1 ? 2 : a >= 0.1 ? 3 : 4;
  return Number(v.toFixed(d)).toLocaleString('en-US', { maximumFractionDigits: d });
}
function qcNiceScale(min, max, count = 5) {
  if (!(max > min)) { const p = Math.abs(max) * 0.1 || 1; min -= p; max += p; }
  const raw = (max - min) / (count - 1), mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
  const lo = Math.floor(min / step + 1e-9) * step, hi = Math.ceil(max / step - 1e-9) * step, ticks = [];
  for (let t = lo; t <= hi + step / 2; t += step) ticks.push(Number(t.toFixed(10)));
  return { min: lo, max: hi, step, ticks };
}
// Individuals chart: sigma is estimated from the average moving range (MRbar / 1.128), so one odd run does not blow the limits up
function qcImr(vals) {
  if (vals.length < 2) return null;
  const mr = vals.slice(1).map((v, i) => Math.abs(v - vals[i])), mrBar = qcMean(mr);
  return { mr, mrBar, sigma: mrBar / 1.128, mrUcl: 3.267 * mrBar };
}
function qcRecommend(vals, nonNeg, S) {
  const n = vals.length, imr = qcImr(vals);
  if (n < S.minProvisional || !imr) return { status: 'none', n, need: Math.max(0, S.minProvisional - n) };
  const center = qcMean(vals);
  let lcl = center - S.sigma * imr.sigma;
  if (nonNeg && lcl < 0) lcl = 0;
  return { status: n >= S.minEstablished ? 'established' : 'provisional', n, need: Math.max(0, S.minEstablished - n), center, lcl, ucl: center + S.sigma * imr.sigma, sigma: imr.sigma };
}
// Out-of-control signals against the control limits that were set (nothing is called "out of control" until someone has set limits):
// beyond a limit, a run of N points on one side of the centre line, a trend of N rising / falling points.
function qcSignals(pts, lim, center, S) {
  const sig = new Map(), add = (i, why) => { if (!sig.has(i)) sig.set(i, []); sig.get(i).push(why); };
  if (!lim || (lim.lcl == null && lim.ucl == null && lim.center == null)) return sig;
  const idx = pts.map((p, i) => (p.q ? -1 : i)).filter(i => i >= 0);          // detection-limit results are not judged
  idx.forEach(i => {
    const v = pts[i].v;
    if (lim.ucl != null && v > lim.ucl) add(i, 'above the upper control limit (' + qcFmt(v) + ' > ' + qcFmt(lim.ucl) + ')');
    if (lim.lcl != null && v < lim.lcl) add(i, 'below the lower control limit (' + qcFmt(v) + ' < ' + qcFmt(lim.lcl) + ')');
  });
  if (center != null) {
    let run = [], side = 0;
    idx.forEach(i => {
      const sd = Math.sign(pts[i].v - center);
      if (sd !== 0 && sd === side) run.push(i); else { run = sd === 0 ? [] : [i]; side = sd; }
      if (run.length >= S.runLength) run.forEach(j => add(j, S.runLength + ' or more points in a row on the ' + (side > 0 ? 'high' : 'low') + ' side of the centre line'));
    });
  }
  let up = [], down = [];
  idx.forEach((i, k) => {
    const prev = k ? pts[idx[k - 1]].v : null, v = pts[i].v;
    up = prev != null && v > prev ? (up.length ? up : [idx[k - 1]]).concat(i) : []; down = prev != null && v < prev ? (down.length ? down : [idx[k - 1]]).concat(i) : [];
    if (up.length >= S.trendLength) up.forEach(j => add(j, 'a trend of ' + S.trendLength + ' or more rising points'));
    if (down.length >= S.trendLength) down.forEach(j => add(j, 'a trend of ' + S.trendLength + ' or more falling points'));
  });
  return sig;
}
// 'ok' | 'fail' | 'unknown' against the specification line(s), if the measurement has any
function qcSpecState(p, ref) {
  if (!ref || (ref.min == null && ref.max == null)) return null;
  const v = p.v;
  if (p.q === '<') return ref.max != null && v <= ref.max ? 'ok' : (ref.min != null && v <= ref.min ? 'fail' : 'unknown');
  if (ref.min != null && v < ref.min) return 'fail';
  if (ref.max != null && (ref.exclusive ? v >= ref.max : v > ref.max)) return 'fail';
  return 'ok';
}
const QC_DIMS = [['species', 'Species'], ['farm', 'Farm'], ['sku', 'Product (SKU)'], ['stabilization', 'Stabilization'], ['month', 'Run month']];
function qcDim(run, dim) {
  const v = dim === 'species' ? run.species : dim === 'farm' ? run.farms : dim === 'stabilization' ? run.stabilization : dim === 'sku' ? [run.skuName] : [run.month];
  return v.length > 1 ? 'Mixed' : (v[0] || 'Not recorded');
}
const qcShortLot = lot => String(lot || '').replace(/^PR-/, '');

function qcTip(wrap) {
  const tip = el('div', { class: 'qc-tip hidden' });
  wrap.append(tip);
  return {
    show(node, lines) {
      tip.innerHTML = ''; lines.forEach((l, i) => tip.append(el(i ? 'div' : 'b', {}, l)));
      tip.classList.remove('hidden');
      const w = wrap.getBoundingClientRect(), n = node.getBoundingClientRect();
      let x = n.left - w.left + n.width / 2 + 12, y = n.top - w.top - 8;
      tip.style.left = Math.min(x, w.width - tip.offsetWidth - 4) + 'px'; tip.style.top = Math.max(0, y - tip.offsetHeight) + 'px';
    },
    hide() { tip.classList.add('hidden'); },
  };
}
// y domain from the data, the limits and the specification (a specification far off the data is left off the scale and noted instead)
function qcYDomain(values, extras, nonNeg) {
  const data = values.filter(v => v != null), lo = Math.min(...data), hi = Math.max(...data);
  const span = Math.max(hi - lo, Math.abs(qcMean(data)) * 0.1, 1e-6), keep = [...data], off = [];
  extras.forEach(e => { if (e.v == null) return; if (e.v > lo - 2.5 * span && e.v < hi + 2.5 * span) keep.push(e.v); else off.push(e); });
  let min = Math.min(...keep), max = Math.max(...keep);
  const pad = (max - min) * 0.1 || Math.abs(max) * 0.1 || 1;
  min -= pad; max += pad;
  if (nonNeg && min < 0) min = 0;
  return { scale: qcNiceScale(min, max), off };
}
function qcRefLines(lim, rec, ref, mean) {
  const L = [];
  if (lim && lim.ucl != null) L.push({ v: lim.ucl, label: 'UCL', kind: 'limit' });
  if (lim && lim.lcl != null) L.push({ v: lim.lcl, label: 'LCL', kind: 'limit' });
  if (lim && lim.center != null) L.push({ v: lim.center, label: 'Target', kind: 'center' });
  else if (mean != null) L.push({ v: mean, label: 'Mean', kind: 'mean' });
  if (!lim || (lim.ucl == null && lim.lcl == null)) {
    if (rec && rec.status !== 'none') { L.push({ v: rec.ucl, label: 'rec. UCL', kind: 'rec' }); L.push({ v: rec.lcl, label: 'rec. LCL', kind: 'rec' }); }
  }
  if (ref) { if (ref.max != null) L.push({ v: ref.max, label: 'Spec max', kind: 'spec' }); if (ref.min != null) L.push({ v: ref.min, label: 'Spec min', kind: 'spec' }); }
  return L;
}
// y positions for the labels at the right edge of the reference lines: pushed apart so two lines at (almost) the same value stay readable
function qcLabelYs(lines, Y) {
  const order = lines.map((l, i) => i).sort((a, b) => Y(lines[a].v) - Y(lines[b].v)), ys = {};
  let prev = -1e9;
  order.forEach(i => { const y = Math.max(Y(lines[i].v), prev + 12); ys[i] = y; prev = y; });
  return ys;
}
const QC_LINE_STYLE = {
  limit: { stroke: '#c0392b', dash: null, w: 1.6 }, center: { stroke: '#1f6f66', dash: null, w: 1.4 }, mean: { stroke: '#6b7f7c', dash: '2 3', w: 1.2 },
  rec: { stroke: '#d97706', dash: '6 4', w: 1.3 }, spec: { stroke: '#4b5563', dash: '1 4', w: 1.5 },
};

// The individuals control chart: x = run sequence (equal spacing, oldest to newest), y = the measurement
function qcControlChart(o) {
  const { pts, runs, unit, lim, rec, ref, colorOf, signals, nonNeg, mean } = o;
  const W = 940, H = o.height || 350, m = { l: 62, r: 78, t: 18, b: 74 };
  const lines = qcRefLines(lim, rec, ref, mean);
  const dom = qcYDomain(pts.map(p => p.v), lines, nonNeg), sc = dom.scale;
  const shown = lines.filter(l => !dom.off.includes(l));
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const step = runs.length > 1 ? Math.min(iw / (runs.length - 1), 150) : 0, x0 = m.l + (iw - step * (runs.length - 1)) / 2;
  const X = i => x0 + i * step, Y = v => m.t + ih - (v - sc.min) / (sc.max - sc.min) * ih;
  const wrap = el('div', { class: 'qc-chart' }), tip = qcTip(wrap);
  const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'qc-svg', role: 'img', 'aria-label': 'Control chart' });
  sc.ticks.forEach(t => {
    svg.append(svgEl('line', { x1: m.l, x2: W - m.r, y1: Y(t), y2: Y(t), stroke: '#e3ebe9', 'stroke-width': 1 }));
    svg.append(svgEl('text', { x: m.l - 8, y: Y(t) + 4, 'text-anchor': 'end', 'font-size': 11, fill: '#6b7f7c' }, qcFmt(t, sc.step)));
  });
  svg.append(svgEl('line', { x1: m.l, x2: m.l, y1: m.t, y2: m.t + ih, stroke: '#9fb1ae' }), svgEl('line', { x1: m.l, x2: W - m.r, y1: m.t + ih, y2: m.t + ih, stroke: '#9fb1ae' }));
  if (unit) svg.append(svgEl('text', { x: 14, y: m.t + ih / 2, transform: 'rotate(-90 14 ' + (m.t + ih / 2) + ')', 'text-anchor': 'middle', 'font-size': 11, fill: '#6b7f7c' }, unit));
  // reference lines
  const labelY = qcLabelYs(shown, Y);
  shown.forEach((l, i) => {
    const st = QC_LINE_STYLE[l.kind];
    svg.append(svgEl('line', { x1: m.l, x2: W - m.r, y1: Y(l.v), y2: Y(l.v), stroke: st.stroke, 'stroke-width': st.w, 'stroke-dasharray': st.dash }));
    svg.append(svgEl('text', { x: W - m.r + 5, y: labelY[i] + 4, 'font-size': 10.5, fill: st.stroke, 'font-weight': 600 }, l.label + ' ' + qcFmt(l.v, sc.step)));
  });
  // x labels (run lots), thinned when crowded
  const every = Math.max(1, Math.ceil(runs.length / Math.floor(iw / 62)));
  runs.forEach((r, i) => {
    if (i % every) return;
    svg.append(svgEl('text', { x: X(i), y: m.t + ih + 14, transform: 'rotate(40 ' + X(i) + ' ' + (m.t + ih + 14) + ')', 'text-anchor': 'start', 'font-size': 10.5, fill: '#4b5f5c' }, qcShortLot(r.lot)));
  });
  // points: grouped by run slot, spread sideways when a run has several (per-tote / repeated results); a thin line follows the sequence
  const byRun = new Map(); pts.forEach((p, i) => { const k = p.run.id; if (!byRun.has(k)) byRun.set(k, []); byRun.get(k).push(i); });
  const pos = pts.map(() => null);
  byRun.forEach((idxs, rid) => {
    const slot = runs.findIndex(r => r.id === rid), spread = Math.min(34, step ? step * 0.3 : 30);
    idxs.forEach((pi, k) => { pos[pi] = X(slot) + (idxs.length > 1 ? (k - (idxs.length - 1) / 2) * (spread * 2 / Math.max(idxs.length - 1, 1)) : 0); });
  });
  const ordered = pts.map((p, i) => i).filter(i => !pts[i].q || true);
  if (pts.length > 1) svg.append(svgEl('polyline', { points: ordered.map(i => pos[i] + ',' + Y(pts[i].v)).join(' '), fill: 'none', stroke: '#b9c9c6', 'stroke-width': 1.2 }));
  pts.forEach((p, i) => {
    const cx = pos[i], cy = Y(p.v), color = p.run.excluded ? '#9aa5a3' : colorOf(p), cens = p.q === '<';
    const why = signals.get(i), spec = qcSpecState(p, ref);
    const g = svgEl('g', { class: 'qc-pt' });
    if (why) g.append(svgEl('circle', { cx, cy, r: 10, fill: 'none', stroke: '#c0392b', 'stroke-width': 2 }));
    if (spec === 'fail') g.append(svgEl('rect', { x: cx - 7, y: cy - 7, width: 14, height: 14, fill: 'none', stroke: '#4b5563', 'stroke-width': 1.6, transform: 'rotate(45 ' + cx + ' ' + cy + ')' }));
    g.append(svgEl('circle', { cx, cy, r: 5.5, fill: cens || p.run.excluded ? '#fff' : color, stroke: color, 'stroke-width': 2 }));
    g.addEventListener('mouseenter', () => tip.show(g, [qcShortLot(p.run.lot) + '  ·  ' + qcFmt(p.q ? p.v : p.v) + (unit ? ' ' + unit : '') + (cens ? '  (below detection limit)' : ''),
      p.run.date + (p.when && p.when !== p.run.date ? ' · reported ' + p.when : ''), p.run.skuName + ' · ' + qcDim(p.run, 'species') + ' · ' + qcDim(p.run, 'farm'),
      p.n ? (p.n.toString().includes('-') ? 'Tote ' : 'Report ') + p.n : '', p.run.excluded ? 'Run excluded from statistics' + (p.run.excludeReason ? ': ' + p.run.excludeReason : '') : '',
      ...(why || []).map(w => '⚠ ' + w), spec === 'fail' ? '✖ outside the specification' : ''].filter(Boolean)));
    g.addEventListener('mouseleave', () => tip.hide());
    svg.append(g);
  });
  wrap.prepend(svg);
  if (dom.off.length) wrap.append(el('div', { class: 'help' }, 'Off the scale (not drawn): ' + dom.off.map(l => l.label + ' ' + qcFmt(l.v)).join(' · ')));
  return wrap;
}

// Moving-range chart (the "MR" half of an I-MR chart): how much consecutive results jump around
function qcMrChart(pts, runs, unit) {
  const vals = pts.filter(p => !p.q).map(p => p.v), imr = qcImr(vals);
  if (!imr) return null;
  const W = 940, H = 150, m = { l: 62, r: 78, t: 12, b: 24 }, iw = W - m.l - m.r, ih = H - m.t - m.b;
  const sc = qcNiceScale(0, Math.max(imr.mrUcl, ...imr.mr) * 1.1, 4), Y = v => m.t + ih - (v - sc.min) / (sc.max - sc.min) * ih;
  const step = imr.mr.length > 1 ? Math.min(iw / (imr.mr.length - 1), 150) : 0, x0 = m.l + (iw - step * (imr.mr.length - 1)) / 2;
  const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'qc-svg', role: 'img', 'aria-label': 'Moving range chart' });
  sc.ticks.forEach(t => { svg.append(svgEl('line', { x1: m.l, x2: W - m.r, y1: Y(t), y2: Y(t), stroke: '#e3ebe9' }), svgEl('text', { x: m.l - 8, y: Y(t) + 4, 'text-anchor': 'end', 'font-size': 10.5, fill: '#6b7f7c' }, qcFmt(t, sc.step))); });
  svg.append(svgEl('line', { x1: m.l, x2: m.l, y1: m.t, y2: m.t + ih, stroke: '#9fb1ae' }), svgEl('line', { x1: m.l, x2: W - m.r, y1: m.t + ih, y2: m.t + ih, stroke: '#9fb1ae' }));
  [['MR̄ ' + qcFmt(imr.mrBar, sc.step), imr.mrBar, 'mean'], ['UCL ' + qcFmt(imr.mrUcl, sc.step), imr.mrUcl, 'rec']].forEach(([lab, v, kind]) => {
    const st = QC_LINE_STYLE[kind]; svg.append(svgEl('line', { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v), stroke: st.stroke, 'stroke-dasharray': st.dash, 'stroke-width': st.w }), svgEl('text', { x: W - m.r + 5, y: Y(v) + 4, 'font-size': 10.5, fill: st.stroke, 'font-weight': 600 }, lab));
  });
  if (imr.mr.length > 1) svg.append(svgEl('polyline', { points: imr.mr.map((v, i) => (x0 + i * step) + ',' + Y(v)).join(' '), fill: 'none', stroke: '#b9c9c6', 'stroke-width': 1.2 }));
  imr.mr.forEach((v, i) => svg.append(svgEl('circle', { cx: x0 + i * step, cy: Y(v), r: 4, fill: v > imr.mrUcl ? '#c0392b' : '#6b7f7c' }, svgEl('title', {}, 'Moving range ' + qcFmt(v) + (unit ? ' ' + unit : '')))));
  return el('div', { class: 'qc-chart' }, svg);
}

// Within a run: the same measurement across the process sections, one line per run
function qcProfileChart(o) {
  const { sections, rows, colorOf, unit, nonNeg } = o;      // rows: [{ run, byStage: {sectionKey: value}}]
  const W = 940, H = 330, m = { l: 62, r: 30, t: 18, b: 56 };
  const all = rows.flatMap(r => Object.values(r.byStage));
  const dom = qcYDomain(all, [], nonNeg), sc = dom.scale, iw = W - m.l - m.r, ih = H - m.t - m.b;
  const X = i => m.l + (sections.length === 1 ? iw / 2 : i * iw / (sections.length - 1) * 0.92 + iw * 0.04), Y = v => m.t + ih - (v - sc.min) / (sc.max - sc.min) * ih;
  const wrap = el('div', { class: 'qc-chart' }), tip = qcTip(wrap);
  const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'qc-svg', role: 'img', 'aria-label': 'Process profile' });
  sc.ticks.forEach(t => svg.append(svgEl('line', { x1: m.l, x2: W - m.r, y1: Y(t), y2: Y(t), stroke: '#e3ebe9' }), svgEl('text', { x: m.l - 8, y: Y(t) + 4, 'text-anchor': 'end', 'font-size': 11, fill: '#6b7f7c' }, qcFmt(t, sc.step))));
  svg.append(svgEl('line', { x1: m.l, x2: m.l, y1: m.t, y2: m.t + ih, stroke: '#9fb1ae' }), svgEl('line', { x1: m.l, x2: W - m.r, y1: m.t + ih, y2: m.t + ih, stroke: '#9fb1ae' }));
  if (unit) svg.append(svgEl('text', { x: 14, y: m.t + ih / 2, transform: 'rotate(-90 14 ' + (m.t + ih / 2) + ')', 'text-anchor': 'middle', 'font-size': 11, fill: '#6b7f7c' }, unit));
  sections.forEach((s, i) => {
    svg.append(svgEl('line', { x1: X(i), x2: X(i), y1: m.t, y2: m.t + ih, stroke: '#eef3f2', 'stroke-dasharray': '2 3' }));
    const parts = s.label.split(/ - | & /); parts.forEach((t, k) => svg.append(svgEl('text', { x: X(i), y: m.t + ih + 16 + k * 13, 'text-anchor': 'middle', 'font-size': 11, fill: '#4b5f5c' }, t)));
  });
  rows.forEach(r => {
    const color = r.run.excluded ? '#9aa5a3' : colorOf({ run: r.run }), pts = sections.map((s, i) => (r.byStage[s.key] != null ? [X(i), Y(r.byStage[s.key]), s, r.byStage[s.key]] : null)).filter(Boolean);
    if (pts.length > 1) svg.append(svgEl('polyline', { points: pts.map(p => p[0] + ',' + p[1]).join(' '), fill: 'none', stroke: color, 'stroke-width': 1.8, opacity: 0.8 }));
    pts.forEach(p => {
      const c = svgEl('circle', { cx: p[0], cy: p[1], r: 5, fill: color, stroke: '#fff', 'stroke-width': 1.5 });
      c.addEventListener('mouseenter', () => tip.show(c, [qcShortLot(r.run.lot) + '  ·  ' + p[2].label, qcFmt(p[3]) + (unit ? ' ' + unit : ''), r.run.date + ' · ' + qcDim(r.run, 'species') + ' · ' + qcDim(r.run, 'farm')]));
      c.addEventListener('mouseleave', () => tip.hide()); svg.append(c);
    });
  });
  sections.forEach((s, i) => { const v = rows.map(r => r.byStage[s.key]).filter(x => x != null); if (v.length) svg.append(svgEl('path', { d: 'M' + (X(i) - 9) + ' ' + Y(qcMean(v)) + ' l9 -9 l9 9 l-9 9 z', fill: '#fff', stroke: '#1f3d39', 'stroke-width': 1.8 }, svgEl('title', {}, s.label + ' mean ' + qcFmt(qcMean(v))))); });
  wrap.prepend(svg);
  return wrap;
}

// Between groups (species / farm / SKU / …): every value as a dot, the group mean (◇) and ±1 SD
function qcGroupChart(o) {
  const { groups, unit, nonNeg, lim, ref } = o;      // groups: [{ name, pts:[{v,run,q}] }]
  const W = 940, H = 320, m = { l: 62, r: 78, t: 18, b: 58 };
  const lines = qcRefLines(lim, null, ref, null).filter(l => l.kind !== 'mean');
  const dom = qcYDomain(groups.flatMap(g => g.pts.map(p => p.v)), lines, nonNeg), sc = dom.scale, iw = W - m.l - m.r, ih = H - m.t - m.b;
  const step = Math.min(iw / groups.length, 190), x0 = m.l + (iw - step * groups.length) / 2 + step / 2, X = i => x0 + i * step, Y = v => m.t + ih - (v - sc.min) / (sc.max - sc.min) * ih;
  const wrap = el('div', { class: 'qc-chart' }), tip = qcTip(wrap);
  const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'qc-svg', role: 'img', 'aria-label': 'Comparison by group' });
  sc.ticks.forEach(t => svg.append(svgEl('line', { x1: m.l, x2: W - m.r, y1: Y(t), y2: Y(t), stroke: '#e3ebe9' }), svgEl('text', { x: m.l - 8, y: Y(t) + 4, 'text-anchor': 'end', 'font-size': 11, fill: '#6b7f7c' }, qcFmt(t, sc.step))));
  svg.append(svgEl('line', { x1: m.l, x2: m.l, y1: m.t, y2: m.t + ih, stroke: '#9fb1ae' }), svgEl('line', { x1: m.l, x2: W - m.r, y1: m.t + ih, y2: m.t + ih, stroke: '#9fb1ae' }));
  if (unit) svg.append(svgEl('text', { x: 14, y: m.t + ih / 2, transform: 'rotate(-90 14 ' + (m.t + ih / 2) + ')', 'text-anchor': 'middle', 'font-size': 11, fill: '#6b7f7c' }, unit));
  const gShown = lines.filter(l => !dom.off.includes(l)), gLabelY = qcLabelYs(gShown, Y);
  gShown.forEach((l, i) => { const st = QC_LINE_STYLE[l.kind]; svg.append(svgEl('line', { x1: m.l, x2: W - m.r, y1: Y(l.v), y2: Y(l.v), stroke: st.stroke, 'stroke-dasharray': st.dash, 'stroke-width': st.w }), svgEl('text', { x: W - m.r + 5, y: gLabelY[i] + 4, 'font-size': 10.5, fill: st.stroke, 'font-weight': 600 }, l.label + ' ' + qcFmt(l.v, sc.step))); });
  groups.forEach((g, i) => {
    const color = QC_COLORS[i % QC_COLORS.length], vals = g.pts.filter(p => !p.q).map(p => p.v), s = qcSummary(vals);
    svg.append(svgEl('text', { x: X(i), y: m.t + ih + 18, 'text-anchor': 'middle', 'font-size': 11.5, fill: '#2b3f3c', 'font-weight': 600 }, g.name.length > 24 ? g.name.slice(0, 23) + '…' : g.name), svgEl('text', { x: X(i), y: m.t + ih + 33, 'text-anchor': 'middle', 'font-size': 10.5, fill: '#6b7f7c' }, 'n = ' + g.pts.length));
    if (s && s.sd != null) svg.append(svgEl('rect', { x: X(i) - 26, y: Y(s.mean + s.sd), width: 52, height: Math.max(2, Y(s.mean - s.sd) - Y(s.mean + s.sd)), fill: color, opacity: 0.13 }));
    g.pts.forEach((p, k) => {
      const jx = ((k * 37) % 41 - 20) * 0.9, cx = X(i) + jx, cy = Y(p.v), c = svgEl('circle', { cx, cy, r: 5, fill: p.q || p.run.excluded ? '#fff' : color, stroke: p.run.excluded ? '#9aa5a3' : color, 'stroke-width': 2, opacity: 0.9 });
      c.addEventListener('mouseenter', () => tip.show(c, [qcShortLot(p.run.lot) + '  ·  ' + qcFmt(p.v) + (unit ? ' ' + unit : ''), p.run.date, p.run.skuName + ' · ' + qcDim(p.run, 'species') + ' · ' + qcDim(p.run, 'farm')]));
      c.addEventListener('mouseleave', () => tip.hide()); svg.append(c);
    });
    if (s) svg.append(svgEl('path', { d: 'M' + (X(i) - 11) + ' ' + Y(s.mean) + ' l11 -10 l11 10 l-11 10 z', fill: '#fff', stroke: '#1f3d39', 'stroke-width': 2 }, svgEl('title', {}, g.name + ' mean ' + qcFmt(s.mean))));
  });
  wrap.prepend(svg);
  return wrap;
}

// KW-96: what to know about a laboratory result charted without a CoA specification: it is for trend monitoring only, which spellings were put together, and what was left out.
function qcExtraNote(m) {
  if (m.group !== 'labx') return null;
  const names = (m.names || []).map(x => x.name + (x.n > 1 ? ' (x' + x.n + ')' : '')).join('; ');
  const sk = m.skipped && m.skipped.count ? ' ' + m.skipped.count + ' result' + (m.skipped.count === 1 ? '' : 's') + ' reported in a unit that cannot be charted with the others (' + m.skipped.units.join(', ') + ') ' + (m.skipped.count === 1 ? 'is' : 'are') + ' left out.' : '';
  return el('div', { class: 'help', style: 'margin-top:8px' }, el('b', {}, 'No CoA specification: '), 'trend monitoring only. There is no specification line, and these results do not affect release or the certificate. Entered as: ' + names + '.' + sk);
}
async function pageQC(v) {
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'Quality Control'),
    el('div', { class: 'actions' }, el('span', { class: 'help' }, 'Control charts for process QC checks, feedstock and laboratory results'))));
  const host = el('div', {}); v.append(host);
  const lossHost = el('div', {}); v.append(lossHost);                       // KW-99: the Losses card sits under the charts and is fetched on its own, so it shows even when there are no QC measures yet
  lossStatsCard().then(c => { if (c) lossHost.append(c); });
  let D;
  async function load() { D = await api('GET', '/qc-charts'); }
  await load();
  const S = D.settings;
  const st = State.qc = State.qc || { metric: null, section: null, from: '', to: '', sku: '', species: '', farm: '', stab: '', excluded: false, color: 'species', showMr: true, lower: 'profile' };
  const metricByKey = k => D.measures.find(m => m.key === k);
  const nPts = m => m.sections.reduce((a, s) => a + s.points.length, 0);
  if (!D.measures.length) { host.append(el('div', { class: 'empty card' }, 'No QC values or laboratory results have been recorded on completed production runs yet. Charts appear here as runs are finalized.')); return; }
  const defaultSection = m => [...m.sections].sort((a, b) => b.points.length - a.points.length || b.order - a.order)[0].key;
  if (!metricByKey(st.metric)) { const pref = metricByKey('qc:ph') || D.measures[0]; st.metric = pref.key; st.section = null; }
  const runsById = Object.fromEntries(D.runs.map(r => [r.id, r]));
  const uniq = f => [...new Set(D.runs.flatMap(f))].filter(Boolean).sort();
  const controls = el('div', {}), body = el('div', {});
  host.append(controls, body);

  function draw() {
    const m = metricByKey(st.metric);
    if (!m.sections.some(s => s.key === st.section)) st.section = defaultSection(m);
    const sec = m.sections.find(s => s.key === st.section), limKey = m.key + '|' + sec.key;
    const manual = D.limits[limKey] || null, ref = D.refs[limKey] || null;
    // ---- which points are shown (filters), in run order
    const runPass = r => (!st.from || r.date >= st.from) && (!st.to || r.date <= st.to) && (!st.sku || r.sku === st.sku) && (st.excluded || !r.excluded) &&
      (!st.species || r.species.includes(st.species)) && (!st.farm || r.farms.includes(st.farm)) && (!st.stab || r.stabilization.includes(st.stab));
    const rank = Object.fromEntries(D.runs.map((r, i) => [r.id, i]));
    const mk = (s, pass) => s.points.map(p => Object.assign({}, p, { run: runsById[p.r] })).filter(p => p.run && pass(p.run)).sort((a, b) => rank[a.r] - rank[b.r]);
    const pts = mk(sec, runPass), runs = [...new Map(pts.map(p => [p.run.id, p.run])).values()];
    const values = pts.filter(p => !p.q).map(p => p.v), sum = qcSummary(values);
    const allVals = mk(sec, r => !r.excluded).filter(p => !p.q).map(p => p.v), rec = qcRecommend(allVals, m.nonNegative, S);
    const center = manual && manual.center != null ? manual.center : (sum ? sum.mean : null);
    const signals = qcSignals(pts, manual, center, S);
    const palette = {}; const keyOf = p => (st.color === 'none' ? '' : qcDim(p.run, st.color));
    [...new Set(D.runs.map(r => (st.color === 'none' ? '' : qcDim(r, st.color))))].sort().forEach((k, i) => { palette[k] = QC_COLORS[i % QC_COLORS.length]; });
    const colorOf = p => palette[keyOf(p)] || QC_NEUTRAL;
    const unit = m.unit;

    // ---- summary tiles
    const tiles = el('div', { class: 'qc-tiles' });
    const tile_ = (label, value, sub, cls) => tiles.append(el('div', { class: 'qc-tile ' + (cls || '') }, el('div', { class: 'qc-tile-l' }, label), el('div', { class: 'qc-tile-v' }, value), sub ? el('div', { class: 'qc-tile-s' }, sub) : null));
    const cens = pts.filter(p => p.q).length, specFail = pts.filter(p => qcSpecState(p, ref) === 'fail').length, last = pts[pts.length - 1];
    tile_('Results', String(pts.length), runs.length + ' run' + (runs.length === 1 ? '' : 's') + (cens ? ' · ' + cens + ' below detection' : ''));
    tile_('Mean', sum ? qcFmt(sum.mean, sum.sd || sum.mean) : '—', unit);
    tile_('Std deviation', sum && sum.sd != null ? qcFmt(sum.sd, sum.sd) : '—', sum && sum.cv != null ? 'CV ' + qcFmt(sum.cv, 10) + ' %' : 'needs 2+ results');
    tile_('Median', sum ? qcFmt(sum.median, sum.sd || sum.median) : '—', unit);
    tile_('Range', sum ? qcFmt(sum.min, sum.max) + ' – ' + qcFmt(sum.max, sum.max) : '—', unit);
    tile_('Latest', last ? qcFmt(last.v) + (last.q ? ' (<DL)' : '') : '—', last ? qcShortLot(last.run.lot) : '', last && signals.has(pts.length - 1) ? 'bad' : '');
    tile_('Signals', manual ? String(signals.size) : '—', manual ? (signals.size ? 'out-of-control points' : 'in control') : 'set limits to enable', signals.size ? 'bad' : (manual ? 'good' : ''));
    if (ref) tile_('Beyond spec', String(specFail), 'of ' + pts.length + ' results', specFail ? 'bad' : 'good');
    // within-run vs between-run SD when a run has several results (per-tote feedstock, repeat lab results)
    const perRun = [...pts.reduce((mp, p) => { if (!p.q) { if (!mp.has(p.run.id)) mp.set(p.run.id, []); mp.get(p.run.id).push(p.v); } return mp; }, new Map()).values()];
    const multi = perRun.filter(a => a.length > 1);
    if (multi.length) {
      const dfw = qcSum(multi.map(a => a.length - 1)), within = Math.sqrt(qcSum(multi.map(a => qcSum(a.map(x => (x - qcMean(a)) ** 2)))) / dfw), between = qcSd(perRun.map(qcMean));
      tile_('Within-run SD', qcFmt(within, within), 'tote-to-tote inside a run');
      tile_('Between-run SD', between != null ? qcFmt(between, between) : '—', 'run averages');
    }

    // ---- control chart card
    const chartCard = el('div', { class: 'card qc-card' });
    const legend = el('div', { class: 'qc-legend' });
    if (st.color !== 'none') [...new Set(pts.map(keyOf))].sort().forEach(k => legend.append(el('span', { class: 'qc-leg' }, el('i', { style: 'background:' + palette[k] }), k + ' (' + pts.filter(p => keyOf(p) === k).length + ')')));
    legend.append(el('span', { class: 'qc-leg' }, el('i', { class: 'ring' }), 'hollow = below detection limit / excluded run'), el('span', { class: 'qc-leg' }, el('i', { class: 'sig' }), 'out-of-control signal'));
    chartCard.append(el('div', { class: 'qc-card-head' }, el('h3', {}, m.label + (unit ? ' (' + unit + ')' : '') + ' — ' + sec.label), el('span', { class: 'help' }, 'Individuals chart · one point per result, oldest → newest')),
      pts.length ? qcControlChart({ pts, runs, unit, lim: manual, rec, ref, colorOf, signals, nonNeg: m.nonNegative, mean: sum ? sum.mean : null }) : el('div', { class: 'empty' }, 'No results match the filters.'),
      legend);
    if (signals.size) chartCard.append(el('ul', { class: 'qc-signals' }, ...[...signals.entries()].map(([i, why]) => el('li', {}, el('b', {}, qcShortLot(pts[i].run.lot)), ' (' + qcFmt(pts[i].v) + (unit ? ' ' + unit : '') + '): ' + [...new Set(why)].join('; ')))));
    const mrWrap = el('div', {});
    const mrBtn = el('label', { class: 'vb-opt' + (st.showMr ? ' on' : ''), style: 'margin:0' }, el('input', { type: 'checkbox', checked: st.showMr ? 'checked' : null, onchange: e => { st.showMr = e.target.checked; draw(); } }), 'Show moving-range chart');
    chartCard.append(el('div', { class: 'viewbar', style: 'margin:8px 0 0' }, mrBtn));
    if (st.showMr) { const mr = qcMrChart(pts, runs, unit); mrWrap.append(mr || el('div', { class: 'help' }, 'The moving-range chart needs at least two results.')); chartCard.append(el('div', { class: 'help', style: 'margin-top:6px' }, 'Moving range = how far each result is from the one before it; a spike means the process jumped, even if the value itself is still inside the limits.'), mrWrap); }

    // ---- limits + recommendation card
    const limCard = el('div', { class: 'card qc-card' }, el('div', { class: 'qc-card-head' }, el('h3', {}, 'Control limits'), el('span', { class: 'help' }, m.label + ' · ' + sec.label)));
    const f = x => (x == null ? '' : String(Number(x.toPrecision(6))));
    const inLcl = el('input', { value: f(manual && manual.lcl), placeholder: 'LCL', inputmode: 'decimal' }), inCenter = el('input', { value: f(manual && manual.center), placeholder: 'Target (optional)', inputmode: 'decimal' }),
      inUcl = el('input', { value: f(manual && manual.ucl), placeholder: 'UCL', inputmode: 'decimal' }), inNote = el('input', { value: (manual && manual.note) || '', placeholder: 'Why these limits? (optional)', maxlength: '200' });
    const msg = el('span', { class: 'help' });
    const can = D.canSetLimits;
    [inLcl, inCenter, inUcl, inNote].forEach(i => { if (!can) i.disabled = true; });
    const doSave = async clear => {
      msg.style.color = ''; msg.textContent = '';
      try {
        await api('PUT', '/qc-charts/limits', { metric: m.key, section: sec.key, lcl: clear ? null : inLcl.value, ucl: clear ? null : inUcl.value, center: clear ? null : inCenter.value, note: clear ? null : inNote.value });
        toast(clear ? 'Control limits cleared' : 'Control limits saved'); await load(); draw();
      } catch (e) { msg.style.color = 'var(--danger)'; msg.textContent = e.message; }
    };
    limCard.append(el('div', { class: 'form-row-3' }, field('Lower control limit (LCL)', inLcl), field('Target / centre line', inCenter), field('Upper control limit (UCL)', inUcl)), field('Note', inNote),
      can ? el('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:6px' }, el('button', { onclick: () => doSave(false) }, 'Save limits'),
        manual ? el('button', { class: 'secondary', onclick: () => { if (confirm('Clear the control limits for ' + m.label + ' — ' + sec.label + '?')) doSave(true); } }, 'Clear') : null, msg)
        : el('div', { class: 'help' }, 'Only an administrator or a Quality Manager can set control limits.'),
      manual ? el('div', { class: 'help', style: 'margin-top:6px' }, 'Set by ' + (manual.setBy || '—') + ' · ' + fmtWhen(manual.setAt)) : el('div', { class: 'help', style: 'margin-top:6px' }, 'No control limits set yet — points are shown against the mean only, and no signals are raised.'));
    // recommendation
    const recBox = el('div', { class: 'qc-rec ' + rec.status }, el('b', {}, 'Recommended limits'));
    if (rec.status === 'none') {
      recBox.append(el('div', {}, 'Not enough data yet — ' + rec.n + ' of ' + S.minProvisional + ' results needed for a provisional recommendation.'),
        el('div', { class: 'qc-meter' }, el('i', { style: 'width:' + Math.min(100, rec.n / S.minProvisional * 100) + '%' })), el('div', { class: 'help' }, 'Recommendations appear on their own as runs are finalized; until then set limits by hand from your specification or experience.'));
    } else {
      recBox.append(el('div', { class: 'qc-rec-badge' }, rec.status === 'established' ? 'Established (' + rec.n + ' results)' : 'Provisional (' + rec.n + ' results — ' + rec.need + ' more for established)'),
        el('div', { class: 'qc-rec-vals' }, el('span', {}, 'LCL ', el('b', {}, qcFmt(rec.lcl, rec.sigma))), el('span', {}, 'Centre ', el('b', {}, qcFmt(rec.center, rec.sigma))), el('span', {}, 'UCL ', el('b', {}, qcFmt(rec.ucl, rec.sigma)))),
        el('div', { class: 'help' }, 'Mean ± ' + S.sigma + ' σ, with σ estimated from the average moving range (MR̄ ÷ 1.128) of all non-excluded results (' + rec.n + ').' + (rec.status === 'provisional' ? ' Treat as a starting point and review as data grows.' : '')),
        can ? el('button', { class: 'secondary', onclick: () => { inLcl.value = f(rec.lcl); inUcl.value = f(rec.ucl); inCenter.value = f(rec.center); inNote.value = inNote.value || 'Recommended from ' + rec.n + ' results'; msg.style.color = ''; msg.textContent = 'Recommendation copied into the fields — press Save limits to adopt it.'; } }, 'Use these limits') : null);
    }
    limCard.append(recBox);
    if (ref) limCard.append(el('div', { class: 'help', style: 'margin-top:8px' }, '“' + ref.label + '”: ' + [ref.min != null ? 'min ' + qcFmt(ref.min) : null, ref.max != null ? (ref.exclusive ? '< ' : 'max ') + qcFmt(ref.max) : null].filter(Boolean).join(' · ') + (unit ? ' ' + unit : '') + ' — shown as a dotted line, separate from the control limits (control limits describe what the process normally does; the specification is what the product must meet).'));
    const hist = D.history[limKey] || [];
    if (hist.length > 1) limCard.append(el('details', { style: 'margin-top:8px' }, el('summary', {}, 'Limit history (' + hist.length + ')'),
      table(['When', 'By', 'LCL', 'Target', 'UCL', 'Note'], hist.map(h => [fmtWhen(h.setAt), h.setBy || '—', h.lcl ?? '—', h.center ?? '—', h.ucl ?? '—', h.note || '—']), [false, false, true, true, true, false])));

    // ---- lower comparison card: process profile (within a run) + groups (between runs / farms / species …)
    const lowerTabs = [['profile', 'Process profile (within a run)'], ...QC_DIMS.map(([k, l]) => [k, 'By ' + l.toLowerCase()])];
    const profileSecs = m.sections.length > 1;
    if (!profileSecs && st.lower === 'profile') st.lower = 'species';
    const lowerCard = el('div', { class: 'card qc-card' });
    lowerCard.append(el('div', { class: 'qc-card-head' }, el('h3', {}, 'Where does the variation come from?'), el('span', { class: 'help' }, 'within a run · between runs, farms, species, products')),
      el('div', { class: 'viewbar', style: 'margin-top:4px' }, el('span', { class: 'vb-label' }, 'View'), ...lowerTabs.filter(([k]) => k !== 'profile' || profileSecs).map(([k, l]) => el('label', { class: 'vb-opt' + (st.lower === k ? ' on' : ''), onclick: () => { st.lower = k; draw(); } }, l))));
    if (st.lower === 'profile') {
      const secsWith = m.sections.filter(s => mk(s, runPass).length);
      const rows = runs.map(r => ({ run: r, byStage: Object.fromEntries(secsWith.map(s => { const ps = mk(s, x => x.id === r.id).filter(p => !p.q); return [s.key, ps.length ? qcMean(ps.map(p => p.v)) : null]; }).filter(([, x]) => x != null)) })).filter(r => Object.keys(r.byStage).length);
      if (secsWith.length < 2 || !rows.length) lowerCard.append(el('div', { class: 'empty' }, 'This view needs the measurement to be recorded at two or more process sections.'));
      else {
        lowerCard.append(qcProfileChart({ sections: secsWith, rows, colorOf, unit, nonNeg: m.nonNegative }), el('div', { class: 'help' }, 'Each line is one production run through the process; ◇ = the average across runs at that section. Steep jumps show where the process changes the measurement; a line that wanders from the others marks an unusual run.'));
        lowerCard.append(table(['Process section', 'Runs', 'Mean', 'Std dev', 'Min', 'Max'], secsWith.map(s => { const sm = qcSummary(mk(s, runPass).filter(p => !p.q).map(p => p.v)); return [s.label, sm ? sm.n : 0, sm ? qcFmt(sm.mean, sm.sd || sm.mean) : '—', sm && sm.sd != null ? qcFmt(sm.sd, sm.sd) : '—', sm ? qcFmt(sm.min, sm.max) : '—', sm ? qcFmt(sm.max, sm.max) : '—']; }), [false, true, true, true, true, true]));
      }
    } else {
      const groupsMap = new Map(); pts.forEach(p => { const k = qcDim(p.run, st.lower); if (!groupsMap.has(k)) groupsMap.set(k, []); groupsMap.get(k).push(p); });
      const groups = [...groupsMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, gp]) => ({ name, pts: gp }));
      if (!groups.length) lowerCard.append(el('div', { class: 'empty' }, 'No results match the filters.'));
      else {
        lowerCard.append(qcGroupChart({ groups, unit, nonNeg: m.nonNegative, lim: manual, ref }), el('div', { class: 'help' }, 'Each dot is a result, ◇ the group mean and the shaded band ±1 standard deviation. Overlapping bands mean the groups are not clearly different yet.'));
        lowerCard.append(table([QC_DIMS.find(d => d[0] === st.lower)[1], 'Runs', 'Results', 'Mean', 'Std dev', 'Min', 'Max', 'Out of control', 'Beyond spec'], groups.map(g => {
          const vals = g.pts.filter(p => !p.q).map(p => p.v), sm = qcSummary(vals);
          const sg = manual ? g.pts.filter(p => signals.has(pts.indexOf(p))).length : null, fail = ref ? g.pts.filter(p => qcSpecState(p, ref) === 'fail').length : null;
          return [g.name, new Set(g.pts.map(p => p.run.id)).size, g.pts.length, sm ? qcFmt(sm.mean, sm.sd || sm.mean) : '—', sm && sm.sd != null ? qcFmt(sm.sd, sm.sd) : '—', sm ? qcFmt(sm.min, sm.max) : '—', sm ? qcFmt(sm.max, sm.max) : '—', sg == null ? '—' : sg, fail == null ? '—' : fail];
        }), [false, true, true, true, true, true, true, true, true]));
      }
    }

    // ---- everything at a glance (which measurements have enough data for limits)
    const glance = el('details', { class: 'card qc-card', open: st.glance ? 'open' : null }, el('summary', { style: 'cursor:pointer;font-weight:700' }, 'All measurements at a glance'));
    glance.addEventListener('toggle', () => { st.glance = glance.open; });
    const grows = [];
    D.measures.forEach(mm => mm.sections.forEach(ss => {
      const vals = ss.points.filter(p => !p.q && !runsById[p.r].excluded).map(p => p.v), sm = qcSummary(vals), rc = qcRecommend(vals, mm.nonNegative, S), lm = D.limits[mm.key + '|' + ss.key];
      grows.push([mm, ss, sm, rc, lm]);
    }));
    glance.append(el('div', { class: 'help', style: 'margin:6px 0' }, 'Click a row to open its chart. “Ready” means there is enough data to recommend control limits (' + S.minProvisional + '+ results).'),
      table(['Measurement', 'Process section', 'Results', 'Mean', 'Std dev', 'Control limits'], grows.map(([mm, ss, sm, rc, lm]) => [
        mm.label + (mm.unit ? ' (' + mm.unit + ')' : ''), ss.label, sm ? sm.n : 0, sm ? qcFmt(sm.mean, sm.sd || sm.mean) : '—', sm && sm.sd != null ? qcFmt(sm.sd, sm.sd) : '—',
        lm ? badge('on_hand', 'Set') : rc.status === 'none' ? badge('sold', rc.n + ' / ' + S.minProvisional + ' results') : badge('pending_release', rc.status === 'established' ? 'Recommended' : 'Ready (provisional)')]),
      [false, false, true, true, true, false], i => { st.metric = grows[i][0].key; st.section = grows[i][1].key; drawControls(); draw(); window.scrollTo({ top: 0, behavior: 'smooth' }); }));
    body.innerHTML = ''; body.append(tiles, chartCard, el('div', { class: 'qc-two' }, limCard, lowerCard), glance);
  }

  function drawControls() {
    const m = metricByKey(st.metric);
    if (!m.sections.some(s => s.key === st.section)) st.section = defaultSection(m);
    controls.innerHTML = '';
    const groupNames = { qc: 'Process QC checks (production log)', feedstock: 'Feedstock (per tote)', lab: 'Laboratory results (CoA specification)', labx: 'Laboratory - additional analyses (no CoA specification)' };
    const metricSel = el('select', { onchange: e => { st.metric = e.target.value; st.section = null; drawControls(); draw(); } },
      ...['qc', 'feedstock', 'lab', 'labx'].map(g => { const ms = D.measures.filter(x => x.group === g); return ms.length ? el('optgroup', { label: groupNames[g] }, ...ms.map(x => el('option', { value: x.key }, x.label + (x.unit ? ' (' + x.unit + ')' : '') + ' — ' + nPts(x) + ' results'))) : null; }));
    metricSel.value = st.metric;
    const secChips = el('div', { class: 'viewbar', style: 'margin:6px 0 0' }, el('span', { class: 'vb-label' }, 'Process section'),
      ...m.sections.map(s => el('label', { class: 'vb-opt' + (st.section === s.key ? ' on' : ''), onclick: () => { st.section = s.key; drawControls(); draw(); } }, s.label + ' (' + s.points.length + ')')));
    const dateIn = (k, ph) => el('input', { type: 'date', value: st[k], title: ph, onchange: e => { st[k] = e.target.value; draw(); } });
    const sel = (k, label, opts) => { const s = el('select', { onchange: e => { st[k] = e.target.value; draw(); } }, el('option', { value: '' }, label), ...opts.map(o => el('option', { value: o[0] }, o[1]))); s.value = st[k]; return s; };
    const colorSel = el('select', { onchange: e => { st.color = e.target.value; draw(); } }, el('option', { value: 'none' }, 'No colouring'), ...QC_DIMS.map(([k, l]) => el('option', { value: k }, 'Colour by ' + l.toLowerCase()))); colorSel.value = st.color;
    const exclCb = el('input', { type: 'checkbox', checked: st.excluded ? 'checked' : null, onchange: e => { st.excluded = e.target.checked; draw(); } });
    controls.append(el('div', { class: 'card qc-card' },
      el('div', { style: 'display:flex;gap:12px;align-items:end;flex-wrap:wrap' }, el('div', { style: 'flex:1 1 320px' }, field('Measurement', metricSel)), el('div', {}, field('Colour', colorSel))), secChips, qcExtraNote(m),
      el('div', { class: 'viewbar', style: 'margin:8px 0 0' }, el('span', { class: 'vb-label' }, 'Filter'), el('label', { style: 'margin:0;font-size:12px' }, 'From'), dateIn('from', 'From'), el('label', { style: 'margin:0;font-size:12px' }, 'To'), dateIn('to', 'To'),
        sel('sku', 'All products', D.runs.map(r => [r.sku, r.skuName]).filter((x, i, a) => a.findIndex(y => y[0] === x[0]) === i)),
        sel('species', 'All species', uniq(r => r.species).map(x => [x, x])), sel('farm', 'All farms', uniq(r => r.farms).map(x => [x, x])), sel('stab', 'All stabilization', uniq(r => r.stabilization).map(x => [x, x])),
        el('label', { class: 'vb-opt', style: 'margin:0' }, exclCb, 'Include excluded runs'),
        el('span', { class: 'vb-sep' }), el('button', { class: 'secondary', onclick: () => { Object.assign(st, { from: '', to: '', sku: '', species: '', farm: '', stab: '', excluded: false }); drawControls(); draw(); } }, 'Reset filters'))));
  }
  drawControls(); draw();
}

// Two-line stacked single-select dropdown (native <select> can't render
// multi-line option text) -- shows each option's title + optional subtitle
// stacked, both in the closed button and the open list of choices.
function buildStackedSelect(options, initialValue, onChange) {
  let value = options.some(o => o.value === initialValue) ? initialValue : options[0].value;
  const btn = el('button', { type: 'button', class: 'qc-loc-select-btn' });
  const panel = el('div', { class: 'qc-loc-panel hidden' });
  const wrap = el('div', { class: 'qc-loc-select' }, btn, panel);
  function labelFor(o) {
    return el('span', { class: 'qc-group-label' },
      el('span', { class: 'qc-group-title' }, o.title),
      o.subtitle ? el('span', { class: 'qc-group-subtitle' }, o.subtitle) : null);
  }
  function onDocClick(e) { if (!wrap.contains(e.target)) close(); }
  function open() {
    panel.innerHTML = '';
    options.forEach(o => panel.append(el('div', {
      class: 'qc-loc-option' + (o.value === value ? ' selected' : ''),
      onclick: () => { value = o.value; renderBtn(); close(); onChange(value); }
    }, labelFor(o))));
    panel.classList.remove('hidden');
    document.addEventListener('click', onDocClick, true);
  }
  function close() {
    panel.classList.add('hidden');
    document.removeEventListener('click', onDocClick, true);
  }
  function renderBtn() {
    btn.innerHTML = '';
    btn.append(labelFor(options.find(o => o.value === value)), el('span', { class: 'qc-loc-caret' }, '▾'));
  }
  btn.addEventListener('click', () => { panel.classList.contains('hidden') ? open() : close(); });
  renderBtn();
  return { el: wrap, get value() { return value; } };
}

// Read-only: every "QC Check" field's current value, grouped by production-log
// section + QC Check subtitle (State.ref.qcFields, in registry order — see
// QC_FIELD_REGISTRY, kelp_erp_server.py). Editing only happens on the Process
// Log's own QC Check fields (save_stage) — this modal just displays what's
// already been recorded there, plus who/when last changed it. Labels are
// rendered as html, not text -- QC_FIELD_REGISTRY is a fixed, code-authored
// list (never user input), and a couple of labels embed a real <sub> (e.g.
// "%Moisture<sub>solids</sub>") that plain text would print literally.
async function openQcForRun(run) {
  const groups = [];
  const seen = new Set();
  for (const f of State.ref.qcFields) {
    const key = f.stage + '|' + f.subtitle;
    if (!seen.has(key)) { seen.add(key); groups.push({ key, stage: f.stage, stageLabel: f.stageLabel, subtitle: f.subtitle }); }
  }
  const groupSel = buildStackedSelect(
    [{ value: 'all', title: 'All groups' },
     ...groups.map(g => ({ value: g.key, title: g.stageLabel, subtitle: g.subtitle }))],
    'all', () => draw());
  const listHost = el('div', {});
  const { qcChecks } = await api('GET', '/production/' + run.id + '/qc-checks');
  function draw() {
    listHost.innerHTML = '';
    const filter = groupSel.value;
    groups.forEach(g => {
      if (filter !== 'all' && filter !== g.key) return;
      const fields = qcChecks.filter(e => e.stage === g.stage && e.subtitle === g.subtitle);
      const box = el('div', { class: 'qc-log-card' },
        el('div', { class: 'qc-log-head' }, el('b', {}, g.stageLabel), el('span', {}, g.subtitle)));
      fields.forEach(e => {
        const recorded = e.value != null;
        box.append(el('div', { class: 'qc-log-row' + (recorded ? '' : ' empty') },
          el('span', { class: 'qc-log-label', html: e.label }),
          el('span', { class: 'qc-log-value' }, recorded ? formatQcValue(e.value, qcMaxDecimals(e.unit)) : '—',
            recorded && e.unit ? el('small', {}, e.unit) : null),
          recorded ? el('span', { class: 'qc-log-meta' }, (e.recordedBy || 'Unknown') + ' · ' + fmtWhen(e.recordedAt)) : null));
      });
      listHost.append(box);
    });
  }
  draw();
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Run', run.processingLot), sl('SKU', skuName(run.sku))),
    field('Group', groupSel.el), listHost);
  modal('Quality Control Log — ' + run.processingLot, body, async () => {}, 'Close', { noCancel: true, closeX: true });
}

/* ---- Process-stage building blocks, shared by openRun (pre-finalize) and
   openProcessLog (post-finalize) ---- */
// Every stage (Homogenization, Extraction, Separation, Pasteurization) is
// bespoke -- each needs a QC Check/Sample Point card and/or custom per-field
// placeholders/defaults a generic field-list renderer can't do.
// ---- Tank 5A/5B -> Tank 6A/6B dilution ------------------------------------------------
// The operator pushes product from 5A/5B into 6A, 6B or both (connected = double capacity) and
// dilutes it to the SKU's target TDS. Mass balance (c1V1 = c2V2): c1 = Separation filtrate TDS,
// c2 = target TDS, so the diluted volume is V1 x c1/c2. The receiving tanks' current contents
// are part of the fit check.
const RECEIVING_TANKS = [['6A', 'Tank 6A only'], ['6B', 'Tank 6B only'], ['6AB', 'Tank 6A + 6B connected']];
const HOMOG_TANKS = [['2A', 'Tank 2A only'], ['2B', 'Tank 2B only'], ['2AB', 'Tank 2A + 2B']];
const usesTank = (receiving, t) => receiving === '6AB' || receiving === t;
function dilutionPlanCalc(p) {
  const cap = settingValue('dilution_tank_capacity_each_l', 5000);
  const n = p.receiving === '6AB' ? 2 : (p.receiving ? 1 : 0);
  const existing = (usesTank(p.receiving, '6A') ? (p.start6a || 0) : 0) + (usesTank(p.receiving, '6B') ? (p.start6b || 0) : 0);
  const out = { cap, n, existing, available: null, space: n ? Math.max(0, cap * n - existing) : null,
    maxTransfer: null, transfer: null, water: null, expectedFinal: null, remaining: null, fits: null };
  if (p.v5a != null || p.v5b != null) out.available = (p.v5a || 0) + (p.v5b || 0);
  if (!n || !p.c1 || !p.c2) return out;
  const ratio = p.c1 / p.c2;
  out.maxTransfer = ratio > 1 ? out.space / ratio : out.space;     // most product that still fits once diluted
  if (out.available == null) return out;
  out.transfer = Math.min(out.available, out.maxTransfer);
  out.water = ratio > 1 ? out.transfer * (ratio - 1) : 0;         // 0 when already at/below target
  out.expectedFinal = existing + out.transfer + out.water;
  out.remaining = out.available - out.transfer;
  out.fits = out.remaining <= 0.5;
  return out;
}
const round10 = v => Math.round(v / 10) * 10;
// The Separation filtrate TDS the dilution plan works from: what is typed in Separation right now, else what was saved (KW-19).
const separationTds = stages => { const s = stages && stages.separation; return s ? (s.liveLiquidTdsPct !== undefined ? s.liveLiquidTdsPct : s.liquidTdsPct) : undefined; };
const fmtL = v => v == null ? null : fmt(round10(v), 0) + ' L';

// Pasteurization: "Start Conditions" groups the stage's process parameters
// (Total volume (L) was removed); "Pasteurization Out" holds a Sample Point
// box subtitled "Post-pasteurization microbial check". Pasteurization In's
// Process Check is the DILUTION PLAN for pushing product from Tanks 5A/5B into
// 6A/6B: the levels in 5A/5B, which receiving tank(s), what is already in them,
// and from those the maximum product that can be transferred before the tanks
// reach capacity once diluted, plus the recommended transfer and dilution water
// (see dilutionPlanCalc). The actuals live in Dilution & Preservation.
// `getTdsTarget` / `getSeparationTds` are getters (not plain values) so a caller
// with a live-changing SKU or a just-saved Separation can call `refresh()` /
// `refreshTds()` again.
function buildPasteurizationSection(getRunId, values, samplePoints, processingLot, getTdsTarget, getSeparationTds) {
  values = values || {};
  const startedAt = el('input', { type: 'datetime-local', value: values.startedAt || '' });
  const productSetpointInp = el('input', { inputmode: 'decimal', placeholder: 'Product set-point (°C)' }); attachNumericMask(productSetpointInp, 2);
  productSetpointInp.value = values.productSetpointC != null ? formatQcValue(values.productSetpointC, 2)
    : String(settingValue('pasteurization_default_product_setpoint_c', 80));
  const boilerSetpointInp = el('input', { inputmode: 'decimal', placeholder: 'Boiler set-point (°C)' }); attachNumericMask(boilerSetpointInp, 2);
  boilerSetpointInp.value = values.boilerSetpointC != null ? formatQcValue(values.boilerSetpointC, 2)
    : String(settingValue('pasteurization_default_boiler_setpoint_c', 90));

  // ---- Dilution plan
  const levelInp = v => { const i = el('input', { inputmode: 'decimal', placeholder: 'Measured using level sensor' }); attachNumericMask(i, 2); if (v != null) i.value = formatQcValue(v, 2); return i; };
  const numOf = inp => inp.value.trim() === '' ? null : qcParseValue(inp.value);
  const tank5aInp = levelInp(values.tank5aL), tank5bInp = levelInp(values.tank5bL);
  const receivingSel = el('select', {}, el('option', { value: '' }, 'Select…'), ...RECEIVING_TANKS.map(([v, l]) => el('option', { value: v }, l)));
  receivingSel.value = values.receivingTanks || '';
  const start6aInp = levelInp(values.tank6aStartL != null ? values.tank6aStartL : 0);
  const start6bInp = levelInp(values.tank6bStartL != null ? values.tank6bStartL : 0);
  const start6aField = rfield('pasteurization', 'tank6aStartL', 'Tank 6A level before transfer (L)', start6aInp);
  const start6bField = rfield('pasteurization', 'tank6bStartL', 'Tank 6B level before transfer (L)', start6bInp);
  let currentTds = null, lastCalc = null;
  const planCbs = [];
  const tile = () => el('span', { class: 'help' });
  const T = { available: tile(), space: tile(), max: tile(), transfer: tile(), water: tile(), expected: tile() };
  const summaryHost = el('div', { class: 'summary-line' });
  const statusLine = el('div', { class: 'plan-status' });
  const resultRow = (label, node, cls) => el('div', { class: 'qc-check-result' + (cls ? ' ' + cls : '') },
    el('span', { class: 'qc-check-result-label' }, label), node);
  function getPlan() {
    return { receiving: receivingSel.value, v5a: numOf(tank5aInp), v5b: numOf(tank5bInp), start6a: numOf(start6aInp), start6b: numOf(start6bInp),
      c1: currentTds, c2: getTdsTarget(), calc: lastCalc };
  }
  const setTile = (span, text) => { span.className = text != null ? 'qc-check-result-value' : 'help'; span.textContent = text != null ? text : '—'; };
  function refreshDilutionReq() {
    start6aField.classList.toggle('hidden', !usesTank(receivingSel.value, '6A'));
    start6bField.classList.toggle('hidden', !usesTank(receivingSel.value, '6B'));
    const p = getPlan();
    const c = lastCalc = dilutionPlanCalc(p);
    summaryHost.innerHTML = '';
    summaryHost.append(sl('TDS concentrated (Separation filtrate)', p.c1 != null ? formatQcValue(p.c1, 2) + '%' : '—'),
      sl('TDS target', p.c2 != null ? formatQcValue(p.c2, 2) + '%' : '—'), sl('Capacity per tank', fmt(c.cap, 0) + ' L'));
    setTile(T.available, fmtL(c.available));
    setTile(T.space, fmtL(c.space));
    setTile(T.max, c.maxTransfer != null ? fmt(Math.floor(c.maxTransfer / 10) * 10, 0) + ' L' : null);
    setTile(T.transfer, fmtL(c.transfer));
    setTile(T.water, fmtL(c.water));
    setTile(T.expected, fmtL(c.expectedFinal));
    if (p.c1 == null) { statusLine.className = 'plan-status'; statusLine.textContent = 'Needs the Separation filtrate TDS (Separation → Filtrate QC Check).'; }
    else if (!p.c2) { statusLine.className = 'plan-status'; statusLine.textContent = 'Select a product SKU with a target TDS.'; }
    else if (!c.n) { statusLine.className = 'plan-status'; statusLine.textContent = 'Choose the receiving tank(s) to see how much can be transferred.'; }
    else if (c.fits === null) { statusLine.className = 'plan-status'; statusLine.textContent = 'Enter the Tank 5A / 5B levels to see the recommended transfer.'; }
    else if (c.fits) {
      statusLine.className = 'plan-status ok';
      statusLine.textContent = '✓ All ' + fmtL(c.available) + ' in 5A/5B fits once diluted.';
    } else {
      statusLine.className = 'plan-status warn';
      statusLine.textContent = '⚠ Only ' + fmt(Math.floor(c.maxTransfer / 10) * 10, 0) + ' L of the ' + fmt(round10(c.available), 0)
        + ' L in 5A/5B can be pushed through before the receiving tank(s) reach capacity after dilution — about ' + fmtL(c.remaining) + ' stays behind.';
    }
    planCbs.forEach(cb => cb());
  }
  function refreshTds() { currentTds = getSeparationTds ? getSeparationTds() : null; refreshDilutionReq(); }
  [tank5aInp, tank5bInp, start6aInp, start6bInp].forEach(i => i.addEventListener('input', refreshDilutionReq));
  receivingSel.addEventListener('change', refreshDilutionReq);
  const dilutionProcessCheckBox = el('div', { class: 'qc-check-box', 'data-sop-spot': 'production.pasteurization.process_check' },
    el('div', { class: 'qc-check-title' }, 'Process Check'),
    el('div', { class: 'qc-check-subtitle' }, 'Dilution plan — Tanks 5A/5B → 6A/6B'),
    summaryHost,
    el('div', { class: 'form-row' },
      rfield('pasteurization', 'tank5aL', 'Tank 5A level (L)', tank5aInp),
      rfield('pasteurization', 'tank5bL', 'Tank 5B level (L)', tank5bInp)),
    el('div', { class: 'form-row' }, rfield('pasteurization', 'receivingTanks', 'Receiving tanks', receivingSel)),
    el('div', { class: 'form-row' }, start6aField, start6bField),
    resultRow('Product available in 5A / 5B', T.available),
    resultRow('Available space in receiving tank(s)', T.space),
    resultRow('Maximum product to transfer', T.max, 'plan-key'),
    resultRow('Recommended product transfer', T.transfer),
    resultRow('Recommended dilution water', T.water),
    resultRow('Expected final volume in receiving tank(s)', T.expected),
    statusLine);

  const postCollectedInp = el('input', { type: 'datetime-local',
    value: values.postSampleCollectedAt ? values.postSampleCollectedAt.replace('Z', '').slice(0, 16) : '' });
  const postSamplePointBox = el('div', { class: 'qc-check-box theme-sample', 'data-sop-spot': 'production.pasteurization.sample_point' },
    el('div', { class: 'qc-check-title' }, 'Sample Point'),
    el('div', { class: 'qc-check-subtitle' }, 'Post-pasteurization microbial check'),
    field('Collection date and time', postCollectedInp),
    buildSamplePointsSection(samplePoints, getRunId, processingLot, () => postCollectedInp.value, 'pasteurization_post'));

  const status = el('span', { class: 'help' });
  const saveBtn = el('button', { type: 'button', class: 'secondary section-save', onclick: save }, 'Save');
  async function save() {
    status.textContent = ''; saveBtn.disabled = true;
    try {
      const rid = await getRunId();
      const p = getPlan(), c = p.calc || {};
      await api('PUT', '/production/' + rid + '/stages/pasteurization', {
        startedAt: startedAt.value || null,
        productSetpointC: numOf(productSetpointInp),
        boilerSetpointC: numOf(boilerSetpointInp),
        postSampleCollectedAt: postCollectedInp.value || null,
        tdsPct: currentTds,
        tank5aL: p.v5a, tank5bL: p.v5b, receivingTanks: p.receiving || null,
        tank6aStartL: usesTank(p.receiving, '6A') ? p.start6a : null,
        tank6bStartL: usesTank(p.receiving, '6B') ? p.start6b : null,
        maxTransferL: c.maxTransfer != null ? c.maxTransfer : null,
        recommendedTransferL: c.transfer != null ? c.transfer : null,
        recommendedWaterL: c.water != null ? c.water : null,
      });
      status.textContent = 'Saved.';
    } catch (e) { status.textContent = e.message; }
    saveBtn.disabled = false;
  }
  refreshTds();
  return {
    refreshTds,
    box: el('details', { class: 'accordion', 'data-sop-spot': 'production.pasteurization' }, el('summary', {}, 'Pasteurization'),
      el('div', { class: 'accordion-body' },
        el('div', { class: 'qc-check-section-title', style: 'margin-top:0' }, 'Start Conditions'),
        el('div', { class: 'form-row' }, rfield('pasteurization', 'startedAt', 'Started at', startedAt)),
        // Standard 2-column form-row (not the compact 108px fields) so both
        // labels fit on one line and the two input boxes stay level.
        el('div', { class: 'form-row' },
          rfield('pasteurization', 'productSetpointC', 'Product set-point (°C)', productSetpointInp),
          rfield('pasteurization', 'boilerSetpointC', 'Boiler set-point (°C)', boilerSetpointInp)),
        el('div', { class: 'qc-check-section-title' }, 'Pasteurization In'),
        dilutionProcessCheckBox,
        el('div', { class: 'qc-check-section-title' }, 'Pasteurization Out'),
        postSamplePointBox,
        el('div', { style: 'margin-top:6px' }, saveBtn, status))),
    refresh: refreshDilutionReq,
    getPlan,
    onPlanChange: cb => planCbs.push(cb)
  };
}
// "solids" renders as a subscript -- Unicode has no subscript i/d, so this
// needs a real <sub>, unlike the H/2 swap above which a plain Unicode
// subscript digit could handle. Shared by Homogenization/Extraction's Total
// Solids group (Separation's Solids characterization box has its own two
// distinctly-subscripted labels -- centrifuge_solids/screw_solids -- not
// this one). A fresh node is returned each call since a DOM node can't be
// reused across multiple boxes.
function moistureSolidsLabel() {
  return el('span', { html: '%Moisture<sub>solids</sub>' });
}
// The "QC Check" card (purple, Liquid + Slurry/Solids readings): shared
// between Homogenization Output, Extraction Out and Separation Liquid Out
// -- only the subtitle and which stage's values it reads/saves differ per
// caller. Pass `opts.omitSlurrySolids` to render/save the Liquid fields
// only (Separation's Liquid Out has no Slurry/Solids section).
function buildQualityCheckBox(subtitle, values, opts) {
  opts = opts || {};
  function pctInput() { const i = el('input', { inputmode: 'decimal', placeholder: '%' }); attachNumericMask(i, 1); return i; }
  function densityInput() { const i = el('input', { inputmode: 'decimal', placeholder: 'g/mL' }); attachNumericMask(i, 3); return i; }
  const qcPhInp = el('input', { inputmode: 'decimal', placeholder: 'pH' }); attachNumericMask(qcPhInp, 1);
  if (values.qcPh != null) qcPhInp.value = formatQcValue(values.qcPh, 1);
  const tdsInp = pctInput(); if (values.tdsPct != null) tdsInp.value = formatQcValue(values.tdsPct, 1);
  const brixInp = pctInput(); if (values.brixPct != null) brixInp.value = formatQcValue(values.brixPct, 1);
  const mannitolInp = pctInput(); if (values.mannitolPct != null) mannitolInp.value = formatQcValue(values.mannitolPct, 1);
  const tsLiquidInp = pctInput(); if (values.tsLiquidPct != null) tsLiquidInp.value = formatQcValue(values.tsLiquidPct, 1);
  const rhoLiquidInp = densityInput(); if (values.rhoLiquidGMl != null) rhoLiquidInp.value = formatQcValue(values.rhoLiquidGMl, 3);
  // ORP (mV) of the lot at homogenization and of the final product (KW-59; opts.showOrp): it can be negative
  let orpInp;
  if (opts.showOrp) {
    orpInp = el('input', { inputmode: 'decimal', placeholder: 'mV (can be negative)' }); attachNumericMask(orpInp, 0, true);
    if (values.orpMv != null) orpInp.value = formatQcValue(values.orpMv, 0);
  }
  let tsSlurryInp, rhoSlurryInp, tsSolidsInp;
  if (!opts.omitSlurrySolids) {
    tsSlurryInp = pctInput(); if (values.tsSlurryPct != null) tsSlurryInp.value = formatQcValue(values.tsSlurryPct, 1);
    rhoSlurryInp = densityInput(); if (values.rhoSlurryGMl != null) rhoSlurryInp.value = formatQcValue(values.rhoSlurryGMl, 3);
    tsSolidsInp = pctInput(); if (values.tsSolidsPct != null) tsSolidsInp.value = formatQcValue(values.tsSolidsPct, 1);
  }
  // Solids Loading (%) -- Homogenization only (opts.showSolidsLoading), sits
  // right next to %Moisturesolids in the Total Solids group.
  let solidsLoadingInp;
  if (opts.showSolidsLoading) {
    solidsLoadingInp = pctInput();
    if (values.solidsLoadingPct != null) solidsLoadingInp.value = formatQcValue(values.solidsLoadingPct, 1);
  }
  // Asterisk a field when the server's required-field registry lists it for
  // opts.reqStage (opts.keyMap renames keys, e.g. Separation's liquid* fields).
  const qf = (key, label, input) => opts.reqStage
    ? rfield(opts.reqStage, (opts.keyMap || {})[key] || key, label, input) : field(label, input);
  // Optional odour observation (KW-06, the final QC check on the pasteurized product only): note it if it is noticeable, never required.
  let odourSel, intensitySel;
  if (opts.showOdour) {
    odourSel = buildMultiSelectDropdown(REF_ODOURS.filter(o => o !== 'Other').map(o => ({ value: o, label: o })), values.odour || '',
      { placeholder: 'Only if noticeable…', otherPlaceholder: 'Other odour', otherFieldLabel: 'Other odour' });
    intensitySel = el('select', {}, ...ODOUR_INTENSITIES.map(i => el('option', { value: i }, i || '—')));
    intensitySel.value = values.odourIntensity || '';
  }
  const boxChildren = [
    el('div', { class: 'qc-check-title' }, 'QC Check'),
    el('div', { class: 'qc-check-subtitle' }, subtitle),
    el('div', { class: 'qc-check-section-title' }, 'Liquid'),
    el('div', { class: 'form-row-compact' },
      qf('qcPh', 'pH', qcPhInp), qf('tdsPct', 'TDS (%)', tdsInp), qf('brixPct', 'Brix (%)', brixInp),
      qf('mannitolPct', 'Mannitol (%)', mannitolInp), ...(opts.showOrp ? [qf('orpMv', 'ORP (mV)', orpInp)] : [])),
    el('div', { class: 'qc-check-section-title' }, 'Total Solids'),
    el('div', { class: 'form-row-compact' },
      qf('tsLiquidPct', 'TSliquid (%)', tsLiquidInp),
      ...(opts.omitSlurrySolids ? [] : [qf('tsSlurryPct', 'TSslurry (%)', tsSlurryInp), qf('tsSolidsPct', moistureSolidsLabel(), tsSolidsInp)]),
      ...(opts.showSolidsLoading ? [qf('solidsLoadingPct', 'Solids Loading (%)', solidsLoadingInp)] : [])),
    el('div', { class: 'qc-check-section-title' }, 'Density'),
    el('div', { class: 'form-row-compact' },
      ...(opts.omitSlurrySolids ? [] : [qf('rhoSlurryGMl', 'ρslurry (g/mL)', rhoSlurryInp)]),
      qf('rhoLiquidGMl', 'ρliquid (g/mL)', rhoLiquidInp)),
    ...(opts.showOdour ? [el('div', { class: 'qc-check-section-title' }, 'Odour (optional)'),
      el('div', { class: 'form-row-compact' }, field('Odour', odourSel.el), field('Odour intensity', intensitySel)),
      el('div', { class: 'help' }, 'Note the odour of the pasteurized product only if it is noticeable. Leave blank otherwise.')] : []),
  ];
  const box = el('div', { class: 'qc-check-box theme-quality', ...(opts.spot ? { 'data-sop-spot': opts.spot } : {}) }, ...boxChildren);
  function getPayload() {
    const payload = {
      qcPh: qcPhInp.value.trim() === '' ? null : qcParseValue(qcPhInp.value),
      tdsPct: tdsInp.value.trim() === '' ? null : qcParseValue(tdsInp.value),
      brixPct: brixInp.value.trim() === '' ? null : qcParseValue(brixInp.value),
      mannitolPct: mannitolInp.value.trim() === '' ? null : qcParseValue(mannitolInp.value),
      tsLiquidPct: tsLiquidInp.value.trim() === '' ? null : qcParseValue(tsLiquidInp.value),
      rhoLiquidGMl: rhoLiquidInp.value.trim() === '' ? null : qcParseValue(rhoLiquidInp.value),
    };
    if (opts.showOrp) payload.orpMv = orpInp.value.trim() === '' ? null : qcParseValue(orpInp.value);
    if (!opts.omitSlurrySolids) {
      payload.tsSlurryPct = tsSlurryInp.value.trim() === '' ? null : qcParseValue(tsSlurryInp.value);
      payload.rhoSlurryGMl = rhoSlurryInp.value.trim() === '' ? null : qcParseValue(rhoSlurryInp.value);
      payload.tsSolidsPct = tsSolidsInp.value.trim() === '' ? null : qcParseValue(tsSolidsInp.value);
    }
    if (opts.showSolidsLoading) {
      payload.solidsLoadingPct = solidsLoadingInp.value.trim() === '' ? null : qcParseValue(solidsLoadingInp.value);
    }
    if (opts.showOdour) {
      payload.odour = odourSel.value || null;
      payload.odourIntensity = intensitySel.value || null;
    }
    return payload;
  }
  // KW-104: fill the BLANK liquid readings from another section's values (Separation's Filtrate characterization takes them from Extraction). It never overwrites a value that is on
  // screen or one the person typed or cleared, and returns how many it filled. It saves nothing: the section's own Save does.
  const fillable = { qcPh: [qcPhInp, 1], tdsPct: [tdsInp, 1], brixPct: [brixInp, 1], mannitolPct: [mannitolInp, 1], tsLiquidPct: [tsLiquidInp, 1], rhoLiquidGMl: [rhoLiquidInp, 3] };
  const edited = new Set();
  for (const [k, [inp]] of Object.entries(fillable)) inp.addEventListener('input', () => edited.add(k));
  function fill(source, keys) {
    let n = 0;
    for (const k of keys) {
      const [inp, decimals] = fillable[k] || [];
      if (!inp || edited.has(k) || inp.value.trim() !== '' || !source || source[k] == null) continue;
      inp.value = formatQcValue(source[k], decimals); n++;
    }
    if (n) box.dispatchEvent(new Event('input', { bubbles: true }));
    return n;
  }
  return { box, getPayload, fill };
}
// Extraction: "Start Conditions" groups the stage's existing process
// parameters (compact, with a couple of fields given sensible defaults/
// placeholders per plant SOP); "Extraction Out" is the same QC Check card
// used in Homogenization Output, just under its own subtitle. Bespoke like
// Homogenization for the same reason -- the generic field-list renderer
// can't do custom defaults/placeholders or a QC Check card.
const EXTRACTION_BYPASS_DEFAULT = 'Extraction not optimized';      // same text as the server's default reason
function buildExtractionSection(getRunId, values, onSaved, homogenizationQc) {
  values = values || {};
  const startedAt = el('input', { type: 'datetime-local', value: values.startedAt || '' });
  const amplitudeInp = el('input', { inputmode: 'decimal', placeholder: 'Amplitude (%)' }); attachNumericMask(amplitudeInp, 2);
  amplitudeInp.value = values.amplitudePct != null ? formatQcValue(values.amplitudePct, 2)
    : String(settingValue('extraction_default_amplitude_pct', 100));
  const flowrateInp = el('input', { inputmode: 'decimal', placeholder: 'Flow rate (L/min)' }); attachNumericMask(flowrateInp, 2);
  flowrateInp.value = values.flowrateLpm != null ? formatQcValue(values.flowrateLpm, 2)
    : String(settingValue('extraction_default_flowrate_lpm', 15));
  const pressureInp = el('input', { inputmode: 'decimal', placeholder: 'Target pressure is 20-30psi without exceeding 6000W' });
  attachNumericMask(pressureInp, 2);
  if (values.pressurePsi != null) pressureInp.value = formatQcValue(values.pressurePsi, 2);
  const startingPowerInp = el('input', { inputmode: 'decimal', placeholder: 'Target power is 4000-5000W' });
  attachNumericMask(startingPowerInp, 2);
  if (values.startingPowerW != null) startingPowerInp.value = formatQcValue(values.startingPowerW, 2);

  const qcCheck = buildQualityCheckBox('Extraction Performance', values, { reqStage: 'extraction', spot: 'production.extraction.qc_check' });

  // Bypass extraction (KW-15): the product still flows through the flow cell but nothing is optimized (no amplitude / flow rate). The reason starts as
  // EXTRACTION_BYPASS_DEFAULT, can be edited, and cannot be blank. Nothing else in this section is required then, and (KW-16) the Extraction Performance
  // card is the Homogenization-out QC check: separation takes in what homogenization put out.
  // A slide toggle, Active (the default: extraction is performed) <-> Bypassed.
  const activeChk = el('input', { type: 'checkbox', role: 'switch', id: 'ex_active', 'aria-label': 'Extraction active' }); activeChk.checked = !values.bypassed;
  const toggleState = el('span', { class: 'slide-state' });
  const bypassOn = () => !activeChk.checked;
  const reasonInp = el('input', { value: values.bypassComment || EXTRACTION_BYPASS_DEFAULT, placeholder: 'Why was extraction bypassed?' });
  const normalEl = el('div', {});
  const reasonField = el('div', { class: 'hidden' }, rfield('extraction', 'bypassComment', 'Reason extraction was bypassed', reasonInp));
  const relinkBox = el('div', { class: 'qc-check-box theme-quality hidden', 'data-sop-spot': 'production.extraction.qc_check' });
  const hasEntries = () => [startedAt, amplitudeInp, flowrateInp, pressureInp, startingPowerInp].some(i => i.value && i !== amplitudeInp && i !== flowrateInp)
    || Object.values(qcCheck.getPayload()).some(v => v != null);
  async function latestHomogenization(rid) {            // the lot characterization as it is saved now, from the draft or the finalized run
    const d = (await api('GET', '/production/drafts')).drafts.find(x => x.id === rid)
      || (await api('GET', '/production')).runs.find(x => x.id === rid);
    return (d && d.stages && d.stages.homogenization) || {};
  }
  async function drawRelinked() {
    // The Homogenization section's values AS THEY ARE ON SCREEN (typed, not yet saved, included): shown at once. Only a caller without that
    // section falls back to the saved values, which means fetching the run list (slow on a server with many runs).
    let h = {};
    const onScreen = homogenizationQc ? homogenizationQc() : null;
    if (onScreen) h = onScreen;
    else { try { h = await latestHomogenization(await getRunId()); } catch (e) { /* the run is not saved yet: nothing to show */ } }
    const row = (label, v, d, unit) => [label, v != null ? fmt(v, d) + (unit ? ' ' + unit : '') : '—'];
    relinkBox.replaceChildren(el('div', { class: 'qc-check-title' }, 'QC Check'), el('div', { class: 'qc-check-subtitle' }, 'Extraction Performance'),
      el('div', { class: 'help' }, 'Extraction was bypassed, so these are the Homogenization → Lot characterization readings (read-only). Change them in Homogenization.'),
      table(['Reading', 'Value'], [row('pH', h.qcPh, 1), row('TDS', h.tdsPct, 1, '%'), row('Brix', h.brixPct, 1, '%'), row('Mannitol', h.mannitolPct, 1, '%'),
        row('TSliquid', h.tsLiquidPct, 1, '%'), row('ρliquid', h.rhoLiquidGMl, 3, 'g/mL'), row('TSslurry', h.tsSlurryPct, 1, '%'),
        row('ρslurry', h.rhoSlurryGMl, 3, 'g/mL'), row('%Moisture solids', h.tsSolidsPct, 1, '%')], [false, true]));
  }
  function refreshBypass() {
    const on = bypassOn();
    toggleState.textContent = on ? 'Bypassed' : 'Active';
    normalEl.classList.toggle('hidden', on);
    reasonField.classList.toggle('hidden', !on);
    relinkBox.classList.toggle('hidden', !on);
    if (on) drawRelinked();
  }
  activeChk.addEventListener('change', () => {
    if (bypassOn() && hasEntries() && !confirm('Bypassing extraction removes the extraction readings already entered here when you save. Continue?')) { activeChk.checked = true; return; }
    if (bypassOn() && !reasonInp.value.trim()) reasonInp.value = EXTRACTION_BYPASS_DEFAULT;
    refreshBypass();
  });

  const status = el('span', { class: 'help' });
  const saveBtn = el('button', { type: 'button', class: 'secondary section-save', onclick: save }, 'Save');
  async function save() {
    status.textContent = ''; saveBtn.disabled = true;
    try {
      const rid = await getRunId();
      const payload = bypassOn() ? { bypassed: true, bypassComment: reasonInp.value } : {
        bypassed: false,
        startedAt: startedAt.value || null,
        amplitudePct: amplitudeInp.value.trim() === '' ? null : qcParseValue(amplitudeInp.value),
        flowrateLpm: flowrateInp.value.trim() === '' ? null : qcParseValue(flowrateInp.value),
        pressurePsi: pressureInp.value.trim() === '' ? null : qcParseValue(pressureInp.value),
        startingPowerW: startingPowerInp.value.trim() === '' ? null : qcParseValue(startingPowerInp.value),
        ...qcCheck.getPayload(),
      };
      await api('PUT', '/production/' + rid + '/stages/extraction', payload);
      // Keep the shared stages.extraction object (the same object `values`
      // already is) in sync with what was just saved, then let Pasteurization
      // know its mirrored TDS display may need to change right now -- not
      // just next time the modal is reopened.
      Object.assign(values, payload);
      if (onSaved) onSaved();
      status.textContent = 'Saved.';
    } catch (e) { status.textContent = e.message; }
    saveBtn.disabled = false;
  }
  normalEl.append(
    el('div', { class: 'qc-check-section-title', style: 'margin-top:0' }, 'Start Conditions'),
    el('div', { class: 'form-row' }, rfield('extraction', 'startedAt', 'Started at', startedAt)),
    el('div', { class: 'form-row-compact' },
      rfield('extraction', 'amplitudePct', 'Amplitude (%)', amplitudeInp),
      rfield('extraction', 'flowrateLpm', 'Flow rate (L/min)', flowrateInp)),
    // Pressure/Starting power each get the full row width (not shared
    // 2-up, not the compact 108px fields above) so their long SOP-target
    // placeholder text is never clipped.
    rfield('extraction', 'pressurePsi', 'Pressure (psi)', pressureInp),
    rfield('extraction', 'startingPowerW', 'Starting power (W)', startingPowerInp),
    el('div', { class: 'qc-check-section-title' }, 'Extraction Out'),
    qcCheck.box);
  const section = el('details', { class: 'accordion', 'data-sop-spot': 'production.extraction' }, el('summary', {}, 'Extraction'),
    el('div', { class: 'accordion-body' },
      el('label', { class: 'slide-toggle', for: 'ex_active' }, activeChk, el('span', { class: 'slide-track' }, el('span', { class: 'slide-knob' })),
        el('b', {}, 'Extraction'), toggleState,
        el('span', { class: 'help' }, 'slide to Bypassed if the product still flows through the flow cell but nothing is optimized')),
      reasonField, normalEl, relinkBox,
      el('div', { style: 'margin-top:6px' }, saveBtn, status)));
  section.addEventListener('toggle', () => { if (section.open && bypassOn()) drawRelinked(); });      // pick up Homogenization changes made since
  refreshBypass();
  section.kwQc = () => ({ bypassed: bypassOn(), values: qcCheck.getPayload() });          // KW-104: Separation's Filtrate characterization starts from these
  section.kwRelink = () => { if (bypassOn()) drawRelinked(); };                            // Homogenization saved: show its new readings
  return section;
}
// Separation: "Start Conditions" groups the stage's process parameters
// (Started at, Flow rate, Mesh size -- Water addition (L) was removed);
// "Solids Out" is the Total wet-solids weight plus a %Moisture-only QC
// Check and a Sample Point box; "Liquid Out" is a QC Check with only the
// Liquid fields (no Slurry/Solids section). Same one-accordion/section-
// title/single-Save formatting as Extraction.
// KW-63: `rules2` = this run is held to the newer rules (both moisture readings, each unless that unit was not used, and the weight of the recovered liquid); false for a run finalized
// before them, which keeps the KW-18 rule (at least one of the two).
// KW-104: where Separation's Filtrate characterization takes its starting values from: Extraction's QC Check, or -- when extraction was bypassed -- the Homogenization lot characterization
// (the same link as KW-16). Reads what is on screen in those sections now; null when neither is available.
function separationQcSource(extractionSection, homogenizationSection) {
  const ex = extractionSection && extractionSection.kwQc ? extractionSection.kwQc() : null;
  if (ex && !ex.bypassed) return { label: 'Extraction', values: ex.values };
  const hom = ex && ex.bypassed && homogenizationSection && homogenizationSection.kwQc ? homogenizationSection.kwQc() : null;
  return hom ? { label: 'Homogenization (extraction was bypassed)', values: hom } : null;
}
function buildSeparationSection(getRunId, values, samplePoints, processingLot, onSaved, rules2, getQcSource) {
  values = values || {};
  const v2 = rules2 !== false;
  const ownNum = inp => inp.value.trim() === '' ? null : qcParseValue(inp.value);
  const startedAt = el('input', { type: 'datetime-local', value: values.startedAt || '' });
  const flowrateInp = el('input', { inputmode: 'decimal', placeholder: 'Flow rate (L/min)' }); attachNumericMask(flowrateInp, 2);
  flowrateInp.value = values.flowrateLpm != null ? formatQcValue(values.flowrateLpm, 2)
    : String(settingValue('separation_default_flowrate_lpm', 40));
  const meshInp = el('input', { inputmode: 'decimal', placeholder: 'Mesh size (micron)' }); attachNumericMask(meshInp, 2);
  meshInp.value = values.meshMicron != null ? formatQcValue(values.meshMicron, 2)
    : String(settingValue('separation_default_mesh_micron', 74));

  // Solids Out
  const wetSolidsWtInp = el('input', { inputmode: 'decimal', placeholder: 'kg' }); attachNumericMask(wetSolidsWtInp, 2);
  if (values.wetSolidsWtKg != null) wetSolidsWtInp.value = formatQcValue(values.wetSolidsWtKg, 2);
  const moistureInp = el('input', { inputmode: 'decimal', placeholder: '%' }); attachNumericMask(moistureInp, 1);
  if (values.pctMoisture != null) moistureInp.value = formatQcValue(values.pctMoisture, 1);
  // Two separate dewatering mechanisms, each with its own moisture reading --
  // "centrifuge" is the original/existing field (just relabeled), "screw" is
  // new, on its own line below it (two direct field() children, no
  // form-row-compact wrapper, so each stacks on its own row).
  const moistureScrewInp = el('input', { inputmode: 'decimal', placeholder: '%' }); attachNumericMask(moistureScrewInp, 1);
  if (values.pctMoistureScrew != null) moistureScrewInp.value = formatQcValue(values.pctMoistureScrew, 1);
  // KW-63: each unit can be marked "not used this run" (broken or bypassed) with a reason; otherwise both readings are required. Not both units.
  const unit = (stateKey, reasonKey, reasonLabel, name, inp, label) => {
    const chk = el('input', { type: 'checkbox', 'aria-label': name + ' not used this run' }); chk.checked = !!values[stateKey];
    const reasonInp = el('input', { value: values[reasonKey] || '', placeholder: 'Why was the ' + name + ' not used?' });
    const reasonField = el('div', { class: 'hidden' }, rfield('separation', reasonKey, reasonLabel, reasonInp));
    const valueField = v2 ? rfield('separation', stateKey === 'centrifugeUnused' ? 'pctMoisture' : 'pctMoistureScrew', label, inp) : field(label, inp);
    const sync = () => { reasonField.classList.toggle('hidden', !chk.checked); valueField.classList.toggle('hidden', chk.checked); };
    const row = el('label', { class: 'check-row' }, chk, ' The ' + name + ' was not used this run');
    sync();
    return { chk, reasonInp, reasonField, valueField, sync, row, on: () => chk.checked };
  };
  const cent = unit('centrifugeUnused', 'centrifugeUnusedReason', 'Reason the centrifuge was not used', 'centrifuge', moistureInp, el('span', { html: '%Moisture<sub>centrifuge_solids</sub>' }));
  const screw = unit('screwUnused', 'screwUnusedReason', 'Reason the screw press was not used', 'screw press', moistureScrewInp, el('span', { html: '%Moisture<sub>screw_solids</sub>' }));
  [[cent, screw, moistureInp, 'centrifuge'], [screw, cent, moistureScrewInp, 'screw press']].forEach(([me, other, inp, name]) => me.chk.addEventListener('change', () => {
    if (me.chk.checked && other.chk.checked) { me.chk.checked = false; toast('The centrifuge and the screw press cannot both be marked not used.', true); return; }
    if (me.chk.checked && inp.value.trim() !== '' && !confirm('Marking the ' + name + ' as not used removes the moisture reading already entered here when you save. Continue?')) { me.chk.checked = false; return; }
    if (me.chk.checked) inp.value = '';
    me.sync();
  }));
  const solidsQcBox = el('div', { class: 'qc-check-box theme-quality', 'data-sop-spot': 'production.separation.solids_qc' },
    el('div', { class: 'qc-check-title' }, 'QC Check'),
    el('div', { class: 'qc-check-subtitle' }, 'Solids characterization'),
    v2 ? cent.row : null, cent.valueField, cent.reasonField,
    v2 ? screw.row : null, screw.valueField, screw.reasonField,
    v2 ? el('div', { class: 'help' }, 'Both readings are required unless that unit was not used this run (then give the reason). At least one unit is used.')
      : el('div', { class: 'help' }, reqLabel('Enter at least one of the two'), ' — each is optional on its own.'));
  const solidsCollectedInp = el('input', { type: 'datetime-local',
    value: values.solidsSampleCollectedAt ? values.solidsSampleCollectedAt.replace('Z', '').slice(0, 16) : '' });
  const solidsSamplePointBox = el('div', { class: 'qc-check-box theme-sample', 'data-sop-spot': 'production.separation.sample_point' },
    el('div', { class: 'qc-check-title' }, 'Sample Point'),
    el('div', { class: 'qc-check-subtitle' }, 'Separation Characterization'),
    field('Collection date and time', solidsCollectedInp),
    buildSamplePointsSection(samplePoints, getRunId, processingLot, () => solidsCollectedInp.value, 'separation_solids'));

  // Liquid Out: Liquid fields only, no Slurry/Solids section.
  const liquidQc = buildQualityCheckBox('Filtrate characterization', {
    qcPh: values.liquidQcPh, tdsPct: values.liquidTdsPct, brixPct: values.liquidBrixPct,
    mannitolPct: values.liquidMannitolPct, tsLiquidPct: values.liquidTsLiquidPct,
    rhoLiquidGMl: values.liquidRhoLiquidGMl,
  }, { omitSlurrySolids: true, reqStage: 'separation', spot: 'production.separation.filtrate_qc', keyMap: {
    qcPh: 'liquidQcPh', tdsPct: 'liquidTdsPct', brixPct: 'liquidBrixPct', mannitolPct: 'liquidMannitolPct',
    tsLiquidPct: 'liquidTsLiquidPct', rhoLiquidGMl: 'liquidRhoLiquidGMl' } });
  // KW-19: the dilution plan (Pasteurization, extra passes) reads the filtrate TDS from the shared stages.separation object; keep a live copy of what is typed so the plan fills in
  // before this section is saved (Save then makes it the stored value)
  liquidQc.box.addEventListener('input', () => { values.liveLiquidTdsPct = liquidQc.getPayload().tdsPct; if (onSaved) onSaved(); });

  // KW-63: the measured mass balance of the liquid: weight of the recovered liquid (kg); its volume (L) = weight / rho_liquid (g/mL) from the Filtrate characterization below
  // (1 g/mL = 1 kg/L, so kg / (g/mL) = L). The server calculates and stores the same number when the section is saved.
  // KW-104: a blank weight starts at 0 (a run held to the newer rules only; a saved weight is never touched) and the optional estimate / variance check is gone
  // (what earlier runs stored stays in their data).
  const liquidWtInp = el('input', { inputmode: 'decimal', placeholder: 'kg' }); attachNumericMask(liquidWtInp, 2);
  if (values.liquidWeightKg != null) liquidWtInp.value = formatQcValue(values.liquidWeightKg, 2);
  else if (v2 && mayChange()) liquidWtInp.value = '0';
  const liquidVolT = el('span', { class: 'help' });
  const liquidTile = (span, text, cls) => { span.className = text != null ? (cls || 'qc-check-result-value') : 'help'; span.textContent = text != null ? text : '—'; };
  const liquidRow = (label, node) => el('div', { class: 'qc-check-result' }, el('span', { class: 'qc-check-result-label' }, label), node);
  function refreshRecoveredLiquid() {
    const w = ownNum(liquidWtInp), rho = liquidQc.getPayload().rhoLiquidGMl;
    const vol = (w != null && rho != null && rho > 0) ? w / rho : null;
    if (vol != null) liquidTile(liquidVolT, fmt(vol, 1) + ' L');
    else if (w != null) liquidTile(liquidVolT, 'Needs density of liquid (ρliquid), found in QC Check – Filtrate characterization', 'help var-flag');
    else liquidTile(liquidVolT, null);
  }
  const recoveredLiquidBox = el('div', { class: 'qc-check-box', 'data-sop-spot': 'production.separation.recovered_liquid' },       // the plain (grey) box of a Process Check, not the purple QC Check
    el('div', { class: 'qc-check-title' }, 'Process Check'),
    el('div', { class: 'qc-check-subtitle' }, 'Recovered liquid'),
    v2 ? rfield('separation', 'liquidWeightKg', 'Total weight of recovered liquid (kg)', liquidWtInp) : field('Total weight of recovered liquid (kg)', liquidWtInp),
    liquidRow('Total recovered liquid volume (L)', liquidVolT),
    el('div', { class: 'help' }, 'Volume = weight ÷ ρliquid (g/mL) from the Filtrate characterization below.'));
  liquidWtInp.addEventListener('input', refreshRecoveredLiquid);
  liquidQc.box.addEventListener('input', refreshRecoveredLiquid);
  refreshRecoveredLiquid();

  // KW-104: the Filtrate characterization starts from Extraction's QC Check (pH, TDS, Brix, Mannitol, density) -- never TSliquid, which is entered here. Only blank,
  // untouched fields are filled; the values are saved with this section's own Save.
  const prefillNote = el('div', { class: 'help hidden' });
  const PREFILL_KEYS = ['qcPh', 'tdsPct', 'brixPct', 'mannitolPct', 'rhoLiquidGMl'];
  function prefillFromExtraction() {
    if (!mayChange()) return;                     // KW-115: a reader is shown what was saved, never a value filled in for the next save
    const src = v2 && getQcSource ? getQcSource() : null;
    if (!src || !src.values || !liquidQc.fill(src.values, PREFILL_KEYS)) return;
    prefillNote.textContent = 'Pre-filled from ' + src.label + ' (change any value that differs). TSliquid (%) is entered here.';
    prefillNote.classList.remove('hidden');
  }
  prefillFromExtraction();

  const status = el('span', { class: 'help' });
  const saveBtn = el('button', { type: 'button', class: 'secondary section-save', onclick: save }, 'Save');
  async function save() {
    status.textContent = ''; saveBtn.disabled = true;
    try {
      const rid = await getRunId();
      const liquidPayload = liquidQc.getPayload();
      const sepPayload = {
        startedAt: startedAt.value || null,
        flowrateLpm: flowrateInp.value.trim() === '' ? null : qcParseValue(flowrateInp.value),
        meshMicron: meshInp.value.trim() === '' ? null : qcParseValue(meshInp.value),
        wetSolidsWtKg: wetSolidsWtInp.value.trim() === '' ? null : qcParseValue(wetSolidsWtInp.value),
        pctMoisture: cent.on() || moistureInp.value.trim() === '' ? null : qcParseValue(moistureInp.value),
        pctMoistureScrew: screw.on() || moistureScrewInp.value.trim() === '' ? null : qcParseValue(moistureScrewInp.value),
        liquidWeightKg: ownNum(liquidWtInp),
        liquidQcPh: liquidPayload.qcPh, liquidTdsPct: liquidPayload.tdsPct,
        liquidBrixPct: liquidPayload.brixPct, liquidMannitolPct: liquidPayload.mannitolPct,
        liquidTsLiquidPct: liquidPayload.tsLiquidPct, liquidRhoLiquidGMl: liquidPayload.rhoLiquidGMl,
        solidsSampleCollectedAt: solidsCollectedInp.value || null,
      };
      if (v2) {                                     // the unit toggles exist only for a run held to the newer rules; an older run keeps what it has
        Object.assign(sepPayload, { centrifugeUnused: cent.on(), centrifugeUnusedReason: cent.on() ? cent.reasonInp.value : null,
          screwUnused: screw.on(), screwUnusedReason: screw.on() ? screw.reasonInp.value : null });
      }
      await api('PUT', '/production/' + rid + '/stages/separation', sepPayload);
      // keep the shared stages.separation object current and let Pasteurization's dilution plan
      // re-read the filtrate TDS right now, not just next time the window is opened
      Object.assign(values, sepPayload);
      delete values.liveLiquidTdsPct;
      if (onSaved) onSaved();
      status.textContent = 'Saved.';
    } catch (e) { status.textContent = e.message; }
    saveBtn.disabled = false;
  }
  const sectionEl = el('details', { class: 'accordion', 'data-sop-spot': 'production.separation' }, el('summary', {}, 'Separation'),
    el('div', { class: 'accordion-body' },
      el('div', { class: 'qc-check-section-title', style: 'margin-top:0' }, 'Start Conditions'),
      el('div', { class: 'form-row' }, rfield('separation', 'startedAt', 'Started at', startedAt)),
      el('div', { class: 'form-row-compact' },
        rfield('separation', 'flowrateLpm', 'Flow rate (L/min)', flowrateInp),
        rfield('separation', 'meshMicron', 'Mesh size (micron)', meshInp)),
      el('div', { class: 'qc-check-section-title' }, 'Solids Out'),
      rfield('separation', 'wetSolidsWtKg', 'Total wet-solids weight (kg)', wetSolidsWtInp),
      solidsQcBox,
      el('div', { class: 'qc-check-section-title' }, 'Liquid Out'),
      recoveredLiquidBox,                        // KW-63: above the Filtrate characterization (its density is entered right below)
      liquidQc.box,
      prefillNote,
      solidsSamplePointBox,                      // KW-17: the sample can be solid, liquid or slurry, so it comes after both Solids Out and Liquid Out
      el('div', { style: 'margin-top:6px' }, saveBtn, status)));
  sectionEl.kwPrefill = prefillFromExtraction;                                // Extraction / Homogenization call this when they are saved
  sectionEl.addEventListener('toggle', () => { if (sectionEl.open) prefillFromExtraction(); });
  return sectionEl;
}
// Homogenization: "Homogenization In" groups the input fields (start time,
// water/slurry inputs, its Process Check) and "Homogenization Out" groups
// the output fields (dilution target, QC Check, Sample Point) -- one
// accordion with section-title-divided groups and a single shared Save
// button, same formatting as Extraction's Start Conditions/Extraction Out.
function buildHomogenizationSection(getRunId, values, samplePoints, processingLot, onSaved) {
  values = values || {};
  const startedAt = el('input', { type: 'datetime-local', value: values.startedAt || '' });
  const rinsingInp = el('input', { inputmode: 'decimal', placeholder: 'Measured using garden hose' }); attachNumericMask(rinsingInp, 2);
  if (values.rinsingWaterL != null) rinsingInp.value = formatQcValue(values.rinsingWaterL, 2);

  // Tank choice (KW-10): 2A, 2B or both, like the 6A / 6B receiving-tank choice. Each tank in use has its own Pre-Dilution Tank Level, solids-loading
  // Process Check and dilution entries (KW-11: the tanks can differ, e.g. liquid vs. solid totes, so the dilution is worked out per tank). The target
  // %Solids Loading is shared. QC Check and Sample Point stay one composite set. The server calculates the same numbers when it saves.
  const tanksSel = el('select', {}, el('option', { value: '' }, 'Select…'), ...HOMOG_TANKS.map(([v, l]) => el('option', { value: v }, l)));
  tanksSel.value = values.tanks || '';
  const usesHomogTank = (sel, t) => sel === '2AB' || sel === t;
  const tankCapacity = () => settingValue('homog_tank_capacity_each_l', 5000);
  const num = inp => inp.value.trim() === '' ? null : qcParseValue(inp.value);
  const fmtPct1 = ratio => ratio != null ? (ratio * 100).toFixed(1) + '%' : '—';

  // Target %Solids Loading, (w/w) -- shared by the tanks. Mass-conservation dilution (c1V1 = c2V2): c1 = a tank's Measured %Solids Loading,
  // V1 = its Pre-Dilution Tank Level, c2 = the target, so the water to add is V1 x (c1/c2 - 1), 0 when c1 <= c2.
  const targetPctInp = el('input', { inputmode: 'decimal', placeholder: '%' }); attachNumericMask(targetPctInp, 1);
  targetPctInp.value = values.targetPctWetSolids != null ? formatQcValue(values.targetPctWetSolids, 1)
    : formatQcValue(settingValue('homog_default_target_pct_wet_solids', 50.0), 1);
  const targetPctField = el('div', { style: 'display:flex;align-items:center;gap:6px' }, targetPctInp, el('span', { class: 'help' }, '%'));

  const blocks = [];
  function tankBlock(suf, name) {
    const v = k => values[k + suf];
    const tankInp = el('input', { inputmode: 'decimal', placeholder: 'Measured using level sensor' }); attachNumericMask(tankInp, 2);
    if (v('slurryL') != null) tankInp.value = formatQcValue(v('slurryL'), 2);
    const wetInp = el('input', { inputmode: 'decimal', placeholder: 'g' }); attachNumericMask(wetInp, 2);
    if (v('wetSolidsWtG') != null) wetInp.value = formatQcValue(v('wetSolidsWtG'), 2);
    const liquidInp = el('input', { inputmode: 'decimal', placeholder: 'g' }); attachNumericMask(liquidInp, 2);
    if (v('liquidWtG') != null) liquidInp.value = formatQcValue(v('liquidWtG'), 2);
    const dilutionInp = el('input', { inputmode: 'decimal', placeholder: 'Measured using dilution totalizer' }); attachNumericMask(dilutionInp, 2);
    if (v('dilutionWaterL') != null) dilutionInp.value = formatQcValue(v('dilutionWaterL'), 2);
    const postTankInp = el('input', { inputmode: 'decimal', placeholder: 'Measured using level sensor' }); attachNumericMask(postTankInp, 2);
    if (v('postDilutionTankL') != null) postTankInp.value = formatQcValue(v('postDilutionTankL'), 2);
    const resultValue = el('span', { class: 'qc-check-result-value' }, fmtPct1(v('pctWetSolids')));
    const dilutionTargetValue = el('span', { class: 'help' });
    const lotPctValue = el('span', { class: 'help' });
    const capWarn = el('div', { class: 'plan-status warn hidden' });
    // Measured %Solids Loading = Wet-solids-wt / (Wet-solids-wt + Liquid-wt), kept as the raw 0-1 ratio
    const c1 = () => { const w = num(wetInp), l = num(liquidInp); return (w != null && l != null && (w + l) > 0) ? w / (w + l) : null; };
    const target = () => { const t = num(targetPctInp); return t ? t / 100 : null; };
    const rec = () => { const c = c1(), c2 = target(), v1 = num(tankInp); if (c == null || !c2 || v1 == null) return null; return c <= c2 ? 0 : v1 * c / c2 - v1; };
    // Lot %Solids Loading: the loading after dilution; V2 = the final tank volume, V1 = V2 minus the water added, so lot % = measured x (V2 - water) / V2
    const lot = () => { const c = c1(), w = num(dilutionInp), v2 = num(postTankInp); return (c != null && w != null && v2 && w <= v2) ? c * (v2 - w) / v2 : null; };
    function refresh() {
      resultValue.textContent = fmtPct1(c1());
      const r = rec();
      dilutionTargetValue.className = r != null ? 'qc-check-result-value' : 'help';
      dilutionTargetValue.textContent = r != null ? fmt(Math.round(r / 10) * 10, 0) + ' L' : 'Needs the tank level, Process Check and target';
      const l = lot();
      lotPctValue.className = l != null ? 'qc-check-result-value' : 'help';
      lotPctValue.textContent = l != null ? (l * 100).toFixed(1) + '%' : 'Needs the Process Check, water added and final level';
      const v2 = num(postTankInp), cap = tankCapacity();
      capWarn.classList.toggle('hidden', !(v2 != null && cap > 0 && v2 > cap));
      capWarn.textContent = '⚠ ' + fmt(v2, 0) + ' L is above the capacity of one tank (' + fmt(cap, 0) + ' L, an administrator can change it on the Calculations page).';
      refreshComposite();
    }
    [tankInp, wetInp, liquidInp, dilutionInp, postTankInp].forEach(i => i.addEventListener('input', refresh));
    const processEl = el('div', { class: 'homog-tank-' + suf },
      el('div', { class: 'qc-check-section-title', style: 'margin-top:6px' }, 'Tank ' + name),
      rfield('homogenization', 'slurryL' + suf, 'Pre-Dilution Tank Level (L)', tankInp),
      el('div', { class: 'form-row' },
        rfield('homogenization', 'wetSolidsWtG' + suf, 'Wet-solids-wt (g)', wetInp),
        rfield('homogenization', 'liquidWtG' + suf, 'Liquid-wt (g)', liquidInp)),
      el('div', { class: 'qc-check-result' }, el('span', { class: 'qc-check-result-label' }, 'Measured %Solids Loading, (w/w)'), resultValue));
    const dilutionEl = el('div', { class: 'homog-tank-' + suf },
      el('div', { class: 'qc-check-section-title', style: 'margin-top:6px' }, 'Tank ' + name),
      field('Recommended Dilution Water (L)', el('div', { class: 'calc-tile' }, dilutionTargetValue)),
      el('div', { class: 'form-row' },
        rfield('homogenization', 'dilutionWaterL' + suf, 'Dilution water added (L)', dilutionInp),
        rfield('homogenization', 'postDilutionTankL' + suf, 'Post-Dilution Tank Level (L)', postTankInp)),
      capWarn,
      el('div', { class: 'qc-check-result' }, el('span', { class: 'qc-check-result-label' }, 'Lot %Solids Loading, (w/w) (calculated)'), lotPctValue));
    const b = {
      suf, name, processEl, dilutionEl, refresh,
      used: () => usesHomogTank(tanksSel.value, suf.toUpperCase()),
      // the tank's own inputs (its calculated values are worked out again by the server)
      payload: () => ({ ['slurryL' + suf]: num(tankInp), ['wetSolidsWtG' + suf]: num(wetInp), ['liquidWtG' + suf]: num(liquidInp),
        ['dilutionWaterL' + suf]: num(dilutionInp), ['postDilutionTankL' + suf]: num(postTankInp) }),
      calc: () => ({ v1: num(tankInp), c1: c1(), rec: rec(), water: num(dilutionInp), v2: num(postTankInp), lot: lot() }),
    };
    blocks.push(b);
    return b;
  }
  const tankA = tankBlock('2a', '2A'), tankB = tankBlock('2b', '2B');

  // Both tanks together: totals in litres, volume-weighted %solids (the same totals the server stores on the run)
  const compositeHost = el('div', { class: 'help', style: 'margin-top:8px' });
  function refreshComposite() {
    const used = blocks.filter(b => b.used()).map(b => b.calc());
    compositeHost.innerHTML = '';
    if (used.length < 2) return;
    const all = k => used.every(u => u[k] != null);
    const sum = k => used.reduce((a, u) => a + u[k], 0);
    const v1 = all('v1') ? sum('v1') : null, v2 = all('v2') ? sum('v2') : null;
    const measured = (v1 && all('c1')) ? used.reduce((a, u) => a + u.c1 * u.v1, 0) / v1 : null;
    const lotPct = (v2 && all('lot')) ? used.reduce((a, u) => a + u.lot * u.v2, 0) / v2 : null;
    compositeHost.append(el('b', {}, 'Both tanks: '),
      'pre-dilution ' + (v1 != null ? fmt(v1, 0) + ' L' : '—') + ' · measured ' + fmtPct1(measured)
      + ' · recommended water ' + (all('rec') ? fmt(Math.round(sum('rec') / 10) * 10, 0) + ' L' : '—')
      + ' · water added ' + (all('water') ? fmt(sum('water'), 0) + ' L' : '—') + ' · final ' + (v2 != null ? fmt(v2, 0) + ' L' : '—')
      + ' · lot ' + fmtPct1(lotPct) + ' (volume-weighted)');
  }
  function refreshTanks() {
    blocks.forEach(b => { b.processEl.classList.toggle('hidden', !b.used()); b.dilutionEl.classList.toggle('hidden', !b.used()); b.refresh(); });
    refreshComposite();
  }
  tanksSel.addEventListener('change', refreshTanks);
  targetPctInp.addEventListener('input', () => blocks.forEach(b => b.refresh()));

  const processCheck1Box = el('div', { class: 'qc-check-box', 'data-sop-spot': 'production.homogenization.process_check' },
    el('div', { class: 'qc-check-title' }, 'Process Check'),
    el('div', { class: 'qc-check-subtitle' }, 'Solids loading, per tank'),
    el('div', { class: 'help' }, 'Check each tank in use: the tanks can start at different solids loading, so each one needs its own check to work out its dilution.'),
    tankA.processEl, tankB.processEl);

  // QC Check (lot characterization): liquid-phase and slurry/solids-phase readings, each its own compact wrapping row -- one composite set for the lot.
  const qcCheck = buildQualityCheckBox('Lot characterization', values, { showSolidsLoading: true, showOrp: true, reqStage: 'homogenization', spot: 'production.homogenization.qc_check' });
  const qcCheckBox = qcCheck.box;

  // Sample Point (lot input): a repeatable table of samples taken at this point in the process -- see buildSamplePointsSection, below.
  const collectedInp = el('input', { type: 'datetime-local',
    value: values.sampleCollectedAt ? values.sampleCollectedAt.replace('Z', '').slice(0, 16) : '' });
  const samplePointBox = el('div', { class: 'qc-check-box theme-sample', 'data-sop-spot': 'production.homogenization.sample_point' },
    el('div', { class: 'qc-check-title' }, 'Sample Point'),
    el('div', { class: 'qc-check-subtitle' }, 'Lot input'),
    field('Collection date and time', collectedInp),
    buildSamplePointsSection(samplePoints, getRunId, processingLot, () => collectedInp.value, 'homogenization'));

  const status = el('span', { class: 'help' });
  const saveBtn = el('button', { type: 'button', class: 'secondary section-save', onclick: save }, 'Save');
  async function save() {
    status.textContent = ''; saveBtn.disabled = true;
    try {
      const rid = await getRunId();
      await api('PUT', '/production/' + rid + '/stages/homogenization', Object.assign({
        startedAt: startedAt.value || null,
        rinsingWaterL: num(rinsingInp),
        tanks: tanksSel.value || null,
        targetPctWetSolids: num(targetPctInp),
      }, ...blocks.filter(b => b.used()).map(b => b.payload()),
      qcCheck.getPayload(), { sampleCollectedAt: collectedInp.value || null }));
      status.textContent = 'Saved.';
      if (onSaved) onSaved();                                             // KW-104: a bypassed run's Separation starts from these values
    } catch (e) { status.textContent = e.message; }
    saveBtn.disabled = false;
  }
  refreshTanks();
  const sectionEl = el('details', { class: 'accordion', 'data-sop-spot': 'production.homogenization' }, el('summary', {}, 'Homogenization'),
    el('div', { class: 'accordion-body' },
      el('div', { class: 'qc-check-section-title', style: 'margin-top:0' }, 'Homogenization In'),
      el('div', { class: 'form-row' }, rfield('homogenization', 'startedAt', 'Started at', startedAt),
        rfield('homogenization', 'tanks', 'Homogenization tank(s)', tanksSel)),
      el('div', { class: 'form-row' }, rfield('homogenization', 'rinsingWaterL', 'Rinse water (L)', rinsingInp)),
      processCheck1Box,
      el('div', { class: 'qc-check-section-title' }, 'Homogenization Out'),
      // Dilution card: the shared target, then for each tank the water recommended for it, what was actually added and the resulting tank level, and the lot %solids that follows.
      el('div', { class: 'qc-check-box', 'data-sop-spot': 'production.homogenization.dilution' },
        el('div', { class: 'qc-check-title' }, 'Dilution'),
        el('div', { class: 'qc-check-subtitle' }, 'Target, water added and final volume, per tank'),
        el('div', { class: 'form-row' }, rfield('homogenization', 'targetPctWetSolids', 'Target %Solids Loading, (w/w)', targetPctField)),
        tankA.dilutionEl, tankB.dilutionEl, compositeHost),
      qcCheckBox,
      samplePointBox,
      el('div', { style: 'margin-top:6px' }, saveBtn, status)));
  sectionEl.kwQc = () => qcCheck.getPayload();
  return sectionEl;
}

// Notes (KW-01): what happened that the numbers do not say (a machine failure, a process change), each tagged with the log section it belongs to and optionally with
// pictures. A "Notes" section lists and edits them; each log section shows its own notes at the bottom (`attach`); they are part of the signed log, so (like any entry)
// they can be added, changed or removed while the log is open -- a draft, or an open amendment (`editable`) -- and are read-only otherwise.
const NOTE_SECTIONS_UI = [['initiation', 'Initiation'], ['feedstock', 'Feedstock'], ['homogenization', 'Homogenization'], ['extraction', 'Extraction'], ['separation', 'Separation'],
  ['pasteurization', 'Pasteurization'], ['dilution', 'Dilution & Preservation'], ['packaging', 'Packaging'], ['general', 'General']];
function buildNotesSection(getRunId, editable) {
  let notes = [], rid = null, loaded = false;
  const listHost = el('div', {}), formHost = el('div', {}), status = el('div', { class: 'help' });
  const strips = [];                                   // [{ key, host }] -- the per-section lists, redrawn with this one
  const noteMeta = n => [n.by || '—', fmtWhen(n.at)].join(' · ') + (n.editedAt ? ' (edited ' + fmtWhen(n.editedAt) + ')' : '');
  const pictures = n => n.images.length ? el('div', { class: 'note-images' }, ...n.images.map(i =>
    el('a', { href: attDownloadUrl(rid, i.id), target: '_blank', title: i.filename }, el('img', { src: attDownloadUrl(rid, i.id), alt: i.filename, loading: 'lazy' })))) : null;
  async function reload() {
    rid = await getRunId();
    notes = (await api('GET', '/production/' + rid + '/notes')).notes; loaded = true;
    draw();
  }
  async function addPictures(noteId, files) {
    for (const f0 of files) {
      const f = await prepareUpload(f0);
      await api('POST', '/production/' + rid + '/notes/' + noteId + '/images', { filename: f.name, contentType: f.type || 'image/jpeg', dataB64: await fileB64(f) });
    }
  }
  function noteForm(n, onDone) {                       // add (n = null) or edit
    const sel = el('select', {}, ...NOTE_SECTIONS_UI.map(([k, l]) => el('option', { value: k }, l))); sel.value = n ? n.section : 'general';
    const txt = el('textarea', { rows: '3', maxlength: '4000', placeholder: 'What happened? (machine failure, process change, anything the reviewer should know)' }, n ? n.body : '');
    // KW-104: pictures are added with the same two buttons as a feedstock photo (Upload photo / Take photo); they are kept here with a preview and saved with the note
    const staged = [];                                 // [{ file, url }] chosen but not saved yet
    const thumbs = el('div', { class: 'note-images' });
    const drawStaged = () => thumbs.replaceChildren(...staged.map(s => el('span', { class: 'note-thumb' }, el('img', { src: s.url, alt: s.file.name }),
      el('button', { type: 'button', class: 'secondary', onclick: () => { URL.revokeObjectURL(s.url); staged.splice(staged.indexOf(s), 1); drawStaged(); } }, 'Remove'))));
    const addFiles = files => { for (const f of files) staged.push({ file: f, url: URL.createObjectURL(f) }); drawStaged(); };
    const chooser = el('input', { type: 'file', accept: 'image/*', multiple: 'multiple', style: 'display:none' });
    const camInput = el('input', { type: 'file', accept: 'image/*', capture: 'environment', style: 'display:none' });         // only where the browser has no camera API
    chooser.addEventListener('change', () => { addFiles([...chooser.files]); chooser.value = ''; });
    camInput.addEventListener('change', () => { addFiles([...camInput.files]); camInput.value = ''; });
    const photoRow = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' },
      el('button', { type: 'button', class: 'secondary', onclick: () => chooser.click() }, 'Upload photo'),
      el('button', { type: 'button', class: 'secondary', onclick: async () => {
        const shot = await takePhotoFile();
        if (shot === undefined) camInput.click(); else if (shot) addFiles([shot]);
      } }, '📷 Take photo'), chooser, camInput);
    const removeBoxes = n ? n.images.map(i => ({ i, cb: el('input', { type: 'checkbox' }) })) : [];
    const msg = el('span', { class: 'help' });          // the button's next sibling: pressSectionSaves reads it ('Saved.' or why not)
    const save = el('button', { type: 'button', class: 'secondary section-save' }, n ? 'Save note' : 'Save');
    let pendingId = null;                              // a new note that was created but whose pictures failed: a second try adds to it instead of making another
    save.addEventListener('click', async () => {
      msg.className = 'help'; msg.textContent = ''; save.disabled = true;
      try {
        if (!n && !txt.value.trim() && !staged.length) { msg.textContent = 'Saved.'; return; }          // nothing typed: nothing to save (the run is not created for it)
        rid = await getRunId();
        let id = (n && n.id) || pendingId;
        if (id) await api('PUT', '/production/' + rid + '/notes/' + id, { section: sel.value, body: txt.value });
        else id = (await api('POST', '/production/' + rid + '/notes', { section: sel.value, body: txt.value })).id;
        if (!n) pendingId = id;
        for (const r of removeBoxes) if (r.cb.checked) await api('DELETE', '/production/' + rid + '/notes/' + id + '/images/' + r.i.id);
        await addPictures(id, staged.map(s => s.file));
        staged.forEach(s => URL.revokeObjectURL(s.url)); staged.length = 0; drawStaged();
        if (!n) { txt.value = ''; pendingId = null; }
        await reload();
        msg.textContent = 'Saved.';
        if (onDone) onDone();
      } catch (e) { msg.className = 'error'; msg.textContent = e.message; await reload().catch(() => {}); }
      finally { save.disabled = false; }
    });
    return el('div', { class: 'note-form' },
      el('div', { class: 'form-row' }, field('Log section', sel)),
      field('Note', txt),
      removeBoxes.length ? el('div', { class: 'help' }, 'Remove pictures: ', ...removeBoxes.map(r => el('label', { style: 'margin-right:10px' }, r.cb, ' ' + r.i.filename))) : null,
      field(n ? 'Add pictures' : 'Pictures (optional)', el('div', {}, photoRow, thumbs)),
      el('div', { style: 'margin-top:6px;display:flex;gap:8px;align-items:center;flex-wrap:wrap' }, save, msg, n ? el('button', { type: 'button', class: 'secondary', onclick: () => { onDone(); } }, 'Cancel') : null));
  }
  function noteCard(n) {
    const card = el('div', { class: 'note-card' });
    const show = () => {
      card.replaceChildren(
        el('div', { class: 'note-head' }, el('span', { class: 'pill' }, n.sectionLabel), el('span', { class: 'muted' }, ' ' + noteMeta(n))),
        el('div', { style: 'white-space:pre-wrap' }, n.body), pictures(n),
        editable ? el('div', { style: 'margin-top:4px' }, el('button', { type: 'button', class: 'secondary', onclick: () => card.replaceChildren(noteForm(n, show)) }, 'Edit'), ' ',
          el('button', { type: 'button', class: 'danger', onclick: async () => {
            if (!confirm('Remove this note' + (n.images.length ? ' and its ' + n.images.length + ' picture(s)' : '') + '?')) return;
            try { await api('DELETE', '/production/' + rid + '/notes/' + n.id); await reload(); } catch (e) { status.textContent = e.message; }
          } }, 'Remove')) : null);
    };
    show();
    return card;
  }
  function draw() {
    listHost.replaceChildren(...(notes.length ? NOTE_SECTIONS_UI.flatMap(([k]) => notes.filter(n => n.section === k).map(noteCard))
      : [el('div', { class: 'help' }, 'No notes on this run.')]));
    strips.forEach(s => drawStrip(s));
  }
  function drawStrip(s) {
    const mine = notes.filter(n => n.section === s.key);
    s.host.classList.toggle('hidden', !mine.length);
    s.host.replaceChildren(...(mine.length ? [el('div', { class: 'note-strip-title' }, 'Notes (' + mine.length + ')'), ...mine.map(n =>
      el('div', { class: 'note-card' }, el('div', { class: 'muted' }, noteMeta(n)), el('div', { style: 'white-space:pre-wrap' }, n.body), pictures(n)))] : []));
  }
  function attach(root) {                              // a read-only list of a section's notes at the bottom of that section's window
    for (const [key, label] of NOTE_SECTIONS_UI) {
      if (key === 'general') continue;
      const sum = [...root.querySelectorAll('details.accordion > summary')].find(s => s.textContent.trim() === label);
      const bodyEl = sum && sum.parentElement.querySelector(':scope > .accordion-body');
      if (!bodyEl) continue;
      const host = el('div', { class: 'note-strip hidden' });
      bodyEl.append(host); strips.push({ key, host });
    }
    if (loaded) strips.forEach(drawStrip); else reload().catch(() => {});
  }
  formHost.append(editable ? noteForm(null) : el('div', { class: 'help' }, 'Notes can be added while the run is a draft or under an open amendment.'));
  const box = el('details', { class: 'accordion' }, el('summary', {}, 'Notes'),
    el('div', { class: 'accordion-body' }, listHost, status, formHost));
  box.addEventListener('toggle', () => { if (box.open && !loaded) reload().catch(e => { status.textContent = e.message; }); });
  return { box, attach, reload };
}

const SAMPLE_TYPES = ['Slurry', 'Liquid', 'Solid'];
const SAMPLE_DESCRIPTIONS = ['Microbial', 'Retention', 'Metals & Nutrients', 'Proximate Analysis', 'R&D', 'Other'];
// KW-107: Sample Point container options are the admin-edited sample-container list (Admin > Sample containers): NOT inventory, nothing is
// deducted. A row keeps the container text it was written with; a name no longer on the list (renamed or switched off) stays offered for that row.
// KW-90: a record keeps the container name it was written with; a renamed container's old name shows as its current name in a picker (the stored text changes only if the person picks another value).
function containerDisplay(name) { return ((State.ref && State.ref.containerAliases) || {})[name] || name; }
function sampleContainerOptions(current) {
  const names = (State.ref.sampleContainers || []).filter(c => c.active).map(c => c.name);
  if (current && !names.includes(current)) names.push(current);
  return names.length ? names : [''];
}
// The Sample Point table itself: a repeatable list of samples (Type/
// Description/Qty/Container), each row saved immediately on add/edit/remove
// via its own run_sample_points row (mirrors buildDilutionsSection). Labels are
// not printed from here -- use the run's "Print sample labels" button on the
// Production tab. A run can have more than one
// Sample Point box (Homogenization, Separation Solids Out, ...); `stage`
// tags which one this instance is, and every mutation re-filters the
// server's full (all-stages) sample-points list back down to just this
// box's rows -- untagged legacy rows count as 'homogenization'.
// KW-14 / KW-27: how many of each container a set of sample rows needs (so nobody adds them up before collecting), and the run-wide summary shown at the end of the log.
const SAMPLE_POINT_STAGE_LABELS = { homogenization: 'Homogenization', separation_solids: 'Separation (solids)', pasteurization_pre: 'Pasteurization (pre)',
  pasteurization_post: 'Pasteurization (post)', packaging: 'Packaging' };
const SAMPLE_SUMMARY_DESCS = ['Microbial', 'Metals & Nutrients', 'Retention', 'Proximate Analysis', 'R&D', 'Other'];
function sampleContainerTotals(items) {
  const m = new Map();
  (items || []).forEach(it => { const k = it.container || 'No container chosen'; m.set(k, (m.get(k) || 0) + (+it.qty || 0)); });
  return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}
const containerTotalsText = items => sampleContainerTotals(items).map(([c, n]) => n + ' × ' + c).join(', ');
// The end-of-log card: samples per process point and type (the same grouping as the production log summary report) with the containers they need.
function buildSampleSummaryCard(initialItems) {
  const host = el('div', { class: 'sample-summary' });
  function draw(items) {
    host.innerHTML = '';
    items = (items || []).filter(it => (+it.qty || 0) > 0);
    if (!items.length) { host.append(el('div', { class: 'help' }, 'No samples added yet.')); return; }
    const descs = SAMPLE_SUMMARY_DESCS.filter(d => items.some(it => it.description === d));
    const other = items.some(it => !SAMPLE_SUMMARY_DESCS.includes(it.description));
    const stages = [...Object.keys(SAMPLE_POINT_STAGE_LABELS), ...new Set(items.map(it => it.stage || 'homogenization'))]
      .filter((s, i, a) => a.indexOf(s) === i && items.some(it => (it.stage || 'homogenization') === s));
    const count = (list, pred) => list.filter(pred).reduce((a, it) => a + (+it.qty || 0), 0);
    const rows = stages.map(st => {
      const grp = items.filter(it => (it.stage || 'homogenization') === st);
      return [el('b', {}, SAMPLE_POINT_STAGE_LABELS[st] || st), ...descs.map(d => count(grp, it => it.description === d) || ''),
        ...(other ? [count(grp, it => !SAMPLE_SUMMARY_DESCS.includes(it.description)) || ''] : []), el('b', {}, count(grp, () => true))];
    });
    rows.push([el('b', {}, 'Total'), ...descs.map(d => el('b', {}, count(items, it => it.description === d) || '')),
      ...(other ? [el('b', {}, count(items, it => !SAMPLE_SUMMARY_DESCS.includes(it.description)) || '')] : []), el('b', {}, count(items, () => true))]);
    host.append(el('div', { class: 'tablewrap' }, table(['Process point', ...descs, ...(other ? ['Other types'] : []), 'Total'], rows, [false, ...descs.map(() => true), ...(other ? [true] : []), true])),
      el('div', { class: 'sample-summary-line' }, el('b', {}, 'Containers to collect: '), containerTotalsText(items)));
  }
  draw(initialItems);
  return {
    box: el('div', { class: 'qc-check-box' }, el('div', { class: 'qc-check-title' }, 'Sample summary'),
      el('div', { class: 'qc-check-subtitle' }, 'Every sample added in this log, by process point and type: check the count and the containers before finalizing'), host),
    draw,
    async refresh(runId) { if (!runId) return; try { draw((await api('GET', '/production/' + runId + '/sample-points')).samplePoints); } catch (e) { /* non-critical */ } },
  };
}
function buildSamplePointsSection(initial, getRunId, processingLot, getCollectedAt, stage, siteMetals) {
  function filterStage(list) { return (list || []).filter(s => (s.stage || 'homogenization') === stage); }
  let items = filterStage(initial);
  const tbody = el('tbody', {});
  const status = el('div', { class: 'help' });
  function selectCell(options, value, onChange) {
    const sel = el('select', {}, ...options.map(o => el('option', { value: o }, o)));
    sel.value = options.includes(value) ? value : (options[0] || '');
    sel.addEventListener('change', onChange);
    return sel;
  }
  async function patch(id, payload) {
    try {
      const rid = await getRunId();
      const r = await api('PUT', '/production/' + rid + '/sample-points/' + id, payload);
      items = filterStage(r.samplePoints);
      status.textContent = '';
      drawSummary();
      // description / type changes set a default qty + container (Microbial: 1 x 50 mL falcon tube;
      // Metals & Nutrients: 2 x 50 mL falcon tube; Solid: 100 g sample bag) -- show what was saved
      if ('description' in payload || 'type' in payload) draw();
    } catch (e) { status.textContent = e.message; draw(); }     // the server refused: show what is actually saved, not what was typed
  }
  const summaryHost = el('div', { class: 'sample-summary' });
  function drawSummary() {
    summaryHost.innerHTML = '';
    const totals = sampleContainerTotals(items.filter(it => (+it.qty || 0) > 0));
    if (!totals.length) return;
    summaryHost.append(el('div', { class: 'sample-summary-title' }, 'Containers to collect'),
      table(['Container', 'Total qty'], totals.map(([c, n]) => [c, el('b', {}, n)]), [false, true]));
  }
  function draw() {
    drawSummary();
    tbody.innerHTML = '';
    if (!items.length) {
      tbody.append(el('tr', {}, el('td', { colspan: 6, class: 'empty' }, 'No samples added yet.')));
    }
    items.forEach(it => {
      const typeSel = selectCell(SAMPLE_TYPES, it.type, () => patch(it.id, { type: typeSel.value }));
      const descSel = selectCell(SAMPLE_DESCRIPTIONS, it.description, () => patch(it.id, { description: descSel.value }));
      const floor = it.required ? (it.minQty || 1) : 1;     // KW-13: the default samples are required: no removing, retyping or going below their minimum
      if (it.required) { typeSel.disabled = true; descSel.disabled = true; }
      const qtyInp = el('input', { type: 'number', min: String(floor), max: '10', value: String(it.qty || 1) });
      qtyInp.addEventListener('change', () => {
        const q = Math.max(floor, Math.min(10, +qtyInp.value || floor));
        qtyInp.value = String(q);
        patch(it.id, { qty: q });
      });
      const containerSel = selectCell(sampleContainerOptions(it.container), it.container, () => patch(it.id, { container: containerSel.value }));
      // KW-117: while the run is being logged the metals sample may be left out when every site + species in it is approved
      const optional = it.required && it.description === 'Metals & Nutrients' && !!(siteMetals && siteMetals.view && siteMetals.view.covered);
      const removeBtn = it.required && !optional ? el('span', { class: 'help', title: 'A required sample: it can be added to but not removed or reduced below ' + floor }, '🔒 required') : el('button', {
        type: 'button', class: 'icon-btn remove', title: 'Remove sample', onclick: async () => {
          if (!confirm('Remove this sample?')) return;
          try {
            const rid = await getRunId();
            const r = await api('DELETE', '/production/' + rid + '/sample-points/' + it.id);
            items = filterStage(r.samplePoints); status.textContent = ''; draw();
          } catch (e) { status.textContent = e.message; }
        }
      }, '−');
      tbody.append(el('tr', {},
        el('td', {}, typeSel), el('td', {}, descSel), el('td', {}, qtyInp), el('td', {}, containerSel),
        el('td', { style: 'display:flex;gap:6px;justify-content:flex-end' }, optional ? el('span', { class: 'help' }, 'optional: sites approved') : null, removeBtn)));
    });
  }
  draw();
  if (siteMetals) siteMetals.redraw = draw;
  const addBtn = el('button', {
    type: 'button', class: 'icon-btn add', title: 'Add sample', onclick: async () => {
      try {
        const rid = await getRunId();
        const r = await api('POST', '/production/' + rid + '/sample-points', { stage });
        items = filterStage(r.samplePoints); draw();
      } catch (e) { status.textContent = e.message; }
    }
  }, '+');
  return el('div', {},
    el('table', { class: 'qc-check-checklist' },
      el('thead', {}, el('tr', {}, el('th', {}, 'Type'), el('th', {}, 'Description'), el('th', {}, 'Qty'),
        el('th', {}, 'Container'), el('th', {}, ''))),
      tbody),
    el('div', { style: 'margin-top:8px' }, addBtn),
    summaryHost,
    stage === 'packaging' ? el('div', { class: 'help' }, reqLabel('At least one sample is required')) : null, status);
}

// Packaging: a run may package output across several container units and
// quantities -- same add/remove-row format as Sample Point, but with just a
// "Container unit"/Qty pair per row (no type/description, no print). The
// box's single "Packaging date and time" applies to the whole table and
// lives on production_runs (packaging_packaged_at) instead, saved alongside
// it by the Packaging accordion's own Save button. "Container unit" options
// are the container consumables (Inventory Items -> Packaging) that
// have a litres-each value, e.g. IBC = 1000 L. Freely adding/editing/
// removing rows here never touches container stock by itself -- only
// clicking the Packaging accordion's own Save button (or finalize) commits
// the *net* change per container as a single ledger entry (see the backend's
// _commit_packaging_stock); a container whose total is unchanged since the
// last save needs no entry at all. This table's entries are also what
// finalize reads to create this run's Finished Goods lots (see `hasEntries`,
// used for the "enter at least one packaged output quantity" check).
function buildPackagingEntriesSection(initial, getRunId) {
  let items = (initial || []).slice();
  const tbody = el('tbody', {});
  const status = el('div', { class: 'help' });
  function unitOptions() {
    const names = (State.ref.containers || []).filter(c => c.litresEach != null).map(c => c.name);
    return names.length ? names : [''];
  }
  async function patch(id, payload) {
    try {
      const rid = await getRunId();
      const r = await api('PUT', '/production/' + rid + '/packaging-entries/' + id, payload);
      items = r.packagingEntries;
      status.textContent = '';
    } catch (e) {
      // The server rolled the change back (e.g. not enough stock, or units already
      // shipped): show what is actually saved, not what was typed.
      status.textContent = e.message;
      try { const rid = await getRunId(); items = (await api('GET', '/production/' + rid + '/packaging-entries')).packagingEntries; draw(); } catch (_) { /* keep message */ }
    }
  }
  function draw() {
    tbody.innerHTML = '';
    if (!items.length) {
      tbody.append(el('tr', {}, el('td', { colspan: 3, class: 'empty' }, 'No packaging entries added yet.')));
    }
    items.forEach(it => {
      const options = unitOptions();
      const unitSel = el('select', {}, ...options.map(o => el('option', { value: o }, o)));
      unitSel.value = options.includes(containerDisplay(it.containerUnit)) ? containerDisplay(it.containerUnit) : (options[0] || '');
      unitSel.addEventListener('change', () => patch(it.id, { containerUnit: unitSel.value }));
      const qtyInp = el('input', { type: 'number', min: '0', step: 'any', value: String(it.qty ?? 1) });
      qtyInp.addEventListener('change', () => patch(it.id, { qty: +qtyInp.value || 0 }));
      const removeBtn = el('button', {
        type: 'button', class: 'icon-btn remove', title: 'Remove entry', onclick: async () => {
          if (!confirm('Remove this packaging entry?')) return;
          const rid = await getRunId();
          const r = await api('DELETE', '/production/' + rid + '/packaging-entries/' + it.id);
          items = r.packagingEntries; draw();
        }
      }, '−');
      tbody.append(el('tr', {}, el('td', {}, unitSel), el('td', {}, qtyInp),
        el('td', { style: 'text-align:right' }, removeBtn)));
    });
  }
  draw();
  const addBtn = el('button', {
    type: 'button', class: 'icon-btn add', title: 'Add packaging entry', onclick: async () => {
      try {
        const rid = await getRunId();
        const r = await api('POST', '/production/' + rid + '/packaging-entries', {});
        items = r.packagingEntries; draw();
      } catch (e) { status.textContent = e.message; }
    }
  }, '+');
  return {
    box: el('div', { 'data-sop-spot': 'production.packaging.entries' },
      el('div', { class: 'help' }, reqLabel('At least one packaged output quantity is required')),
      el('table', { class: 'qc-check-checklist' },
        el('thead', {}, el('tr', {}, el('th', {}, 'Container unit'), el('th', {}, 'Qty'), el('th', {}, ''))),
        tbody),
      el('div', { style: 'margin-top:8px' }, addBtn), status),
    hasEntries: () => items.some(it => (it.qty || 0) > 0)
  };
}

const ODOUR_INTENSITIES = ['', 'Mild', 'Medium', 'Strong'];
// REF_odour.pdf — the standard odour vocabulary offered in the Feedstock
// dropdown; "Other" reveals a free-text field for anything not on this list.
const REF_ODOURS = ['Marine', 'Sweet (Apple Juice)', 'Sulfuric (Rotten Eggs)', 'Butyric (Sour Milk, Parmesan Cheese)', 'Other'];
// Reads an admin-editable calculation constant (see the Calculations page)
// from State.ref.settings, falling back to a sane default if it hasn't
// loaded yet or the key is somehow missing.
function settingValue(key, fallback) {
  const s = State.ref && State.ref.settings && State.ref.settings[key];
  return s && s.value != null ? s.value : fallback;
}
// REF_ORP_classification.pdf — ORP (mV) is classified into one of these
// bands; the "ORP meter range" field is calculated from this, never typed
// by hand. The 3 boundaries between bands are admin-editable settings (see
// the Calculations page); -400/400 are hardcoded sanity bounds on a real
// meter reading, not a tunable calculation constant.
function classifyOrp(mv) {
  if (mv == null || Number.isNaN(mv)) return null;
  if (mv < -400 || mv > 400) return 'Out of range';
  const b1 = settingValue('orp_spoiled_below', -200);
  const b2 = settingValue('orp_spoilage_underway_below', -50);
  const b3 = settingValue('orp_watch_closely_below', 0);
  if (mv < b1) return 'Spoiled';
  if (mv < b2) return 'Spoilage underway';
  if (mv < b3) return 'Watch closely';
  return 'Stable / safe zone';
}
// REF_operators.pdf — the plant's operator roster, used for the Initiation
// "Operators" field and any other operator picker.
const REF_OPERATORS = [
  { last: 'Pedde', first: 'Dan', initials: 'DP' },
  { last: 'Llewellyn', first: 'Andrew', initials: 'AL' },
  { last: 'Wrana', first: 'Nathan', initials: 'NW' },
  { last: 'Boire', first: 'Dalton', initials: 'DB' },
  { last: 'Kinsman', first: 'Cam', initials: 'CK' },
  { last: 'Obee', first: 'Matt', initials: 'MO' },
  { last: 'Martin', first: 'Sean', initials: 'SM' },
  { last: 'Claxton', first: 'Adam', initials: 'AC' },
  { last: 'Ismael', first: 'Imronn', initials: 'II' },
  { last: 'Clark', first: 'Jared', initials: 'JC' },
];
// A production run's location (KW-108): the ACTIVE locations of the admin list (Admin > Locations), the processing site first and preselected.
// Every finished-goods lot of the run takes this location, and the server refuses any other text (`run_location`), so one place has one spelling.
// An older run whose stored text is not on the list keeps it as its own option (marked), so saving that run under an amendment changes nothing.
function productionLocationSelect(id, currentValue) {
  const site = (State.ref && State.ref.processingLocation) || '';
  const names = (State.ref && State.ref.stockLocations || []).filter(l => l.active).map(l => l.name);
  const ordered = (site && names.includes(site) ? [site] : []).concat(names.filter(n => n !== site));
  const opts = ordered.map(n => [n, n + (n === site ? ' (processing site)' : '')]);
  const cur = (currentValue || '').trim();
  if (cur && !ordered.includes(cur)) opts.push([cur, cur + ' (not on the location list)']);
  const sel = selectFrom('', opts, null, id);
  sel.value = cur || site || (ordered[0] || '');
  return sel;
}
// Generic multi-select checkbox dropdown (Operators, Odour, ...): a floating
// panel of checkboxes plus a free-text "Other" field, all folded into one
// comma-joined value so it round-trips through a single existing text column
// unchanged. `items` is [{value, label, aliases}] — aliases are the lowercase
// strings an existing comma-joined value may match against, so old data
// (e.g. a bare initials or a full odour name) keeps parsing correctly.
function buildMultiSelectDropdown(items, initialValue, opts) {
  opts = opts || {};
  const known = new Set();
  let otherText = '';
  (initialValue || '').split(',').map(s => s.trim()).filter(Boolean).forEach(tok => {
    const low = tok.toLowerCase();
    const match = items.find(it => (it.aliases || [it.value.toLowerCase()]).includes(low));
    if (match) known.add(match.value); else otherText = otherText ? otherText + ', ' + tok : tok;
  });
  const btn = el('button', { type: 'button', class: 'qc-loc-select-btn' });
  const panel = el('div', { class: 'qc-loc-panel hidden' });
  const wrap = el('div', { class: 'qc-loc-select' }, btn, panel);
  const otherInput = el('input', { placeholder: opts.otherPlaceholder || 'Other', value: otherText });
  function currentValue() {
    const parts = items.filter(it => known.has(it.value)).map(it => it.value);
    if (otherInput.value.trim()) parts.push(otherInput.value.trim());
    return parts.join(', ');
  }
  function renderBtn() {
    btn.innerHTML = '';
    btn.append(el('span', {}, currentValue() || opts.placeholder || 'Select…'), el('span', { class: 'qc-loc-caret' }, '▾'));
  }
  function onDocClick(e) { if (!wrap.contains(e.target)) close(); }
  function open() {
    panel.innerHTML = '';
    items.forEach(it => {
      const cb = el('input', { type: 'checkbox', style: 'width:auto;flex:none' });
      cb.checked = known.has(it.value);
      cb.addEventListener('change', () => { cb.checked ? known.add(it.value) : known.delete(it.value); renderBtn(); if (opts.onChange) opts.onChange(); });
      panel.append(el('label', { class: 'qc-loc-option', style: 'display:flex;align-items:center;gap:8px;cursor:pointer' },
        cb, it.label));
    });
    panel.append(el('div', { class: 'qc-loc-option' }, field(opts.otherFieldLabel || 'Other', otherInput)));
    panel.classList.remove('hidden');
    document.addEventListener('click', onDocClick, true);
  }
  function close() { panel.classList.add('hidden'); document.removeEventListener('click', onDocClick, true); }
  btn.addEventListener('click', () => { panel.classList.contains('hidden') ? open() : close(); });
  otherInput.addEventListener('input', () => { renderBtn(); if (opts.onChange) opts.onChange(); });
  renderBtn();
  return { el: wrap, get value() { return currentValue(); } };
}
// Multi-select operator picker (a run usually has more than one). Stores/reads
// a comma-separated string of initials (+ any free-text "Other" names) so it
// round-trips through the existing `operators` text column unchanged.
function buildOperatorsSelect(initialValue) {
  const items = REF_OPERATORS.map(o => ({
    value: o.initials, label: o.first + ' ' + o.last + ' (' + o.initials + ')',
    aliases: [o.initials.toLowerCase(), (o.first + ' ' + o.last).toLowerCase(), o.last.toLowerCase()]
  }));
  return buildMultiSelectDropdown(items, initialValue,
    { placeholder: 'Select operators…', otherPlaceholder: 'Other operator name(s)' });
}

// One tote's receiving-inspection card: photos, pH/ORP/odour readings and an
// accept/reject decision. `mode: 'draft'` keeps edits in memory (bundled into
// the outer save/finalize payload); `mode: 'completed'` saves immediately via
// its own Save button, since the run may already be finalized.
function buildFeedstockCard(opts) {
  const v = Object.assign({ loadedAt: '', ph: null, phMeasuredAt: null, orp: null, orpRange: '', odour: '',
    odourIntensity: '', weightKg: null, volumeL: null, densityKgL: null,
    decision: opts.markRequired ? '' : 'accepted', rejectionReason: '', notes: '',
    surfacePhotoId: null, striationPhotoId: null }, opts.initial || {});

  const loadedAt = el('input', { type: 'datetime-local', value: v.loadedAt ? v.loadedAt.replace('Z', '').slice(0, 16) : '' });
  const phInp = el('input', { inputmode: 'decimal', placeholder: 'pH' }); attachNumericMask(phInp, 2);
  if (v.ph != null) phInp.value = formatQcValue(v.ph, 2);
  // Automated, not operator-entered: stamped the instant the pH value changes,
  // so it always reflects when the reading was actually last taken.
  const phMeasuredNote = el('span', { class: 'help' }, v.phMeasuredAt ? 'Last measured: ' + fmtWhen(v.phMeasuredAt) : 'Not yet measured');
  const orpInp = el('input', { inputmode: 'decimal', placeholder: 'mV (can be negative)' }); attachNumericMask(orpInp, 0, true);
  if (v.orp != null) orpInp.value = formatQcValue(v.orp, 0);
  // Calculated from REF_ORP_classification.pdf — never typed by hand.
  const orpRangeNote = el('span', { class: 'help' }, v.orpRange || classifyOrp(v.orp) || 'Enter ORP to classify');
  const weightInp = el('input', { inputmode: 'decimal', placeholder: opts.showAvgHarvest ? 'measured, kg' : 'kg' }); attachNumericMask(weightInp, 1);
  if (v.weightKg != null) weightInp.value = formatQcValue(v.weightKg, 1);
  // KW-103 (a production run's card only): this tote's AVERAGE HARVEST weight as kept on the run -- separate from the measured weight above. It starts from the tote's recorded
  // average, can be corrected in a draft or by an amendment, and a change is also made on the tote itself.
  const avgInp = el('input', { inputmode: 'decimal', placeholder: 'kg' }); attachNumericMask(avgInp, 1);
  if (v.avgHarvestWeightKg != null) avgInp.value = formatQcValue(v.avgHarvestWeightKg, 1);
  const volumeInp = el('input', { inputmode: 'decimal', placeholder: 'L' }); attachNumericMask(volumeInp, 1);
  if (v.volumeL != null) volumeInp.value = formatQcValue(v.volumeL, 1);
  function calcDensity() {
    const w = weightInp.value.trim() === '' ? null : qcParseValue(weightInp.value);
    const vol = volumeInp.value.trim() === '' ? null : qcParseValue(volumeInp.value);
    return (w != null && vol) ? Math.round((w / vol) * 1000) / 1000 : null;
  }
  const densityNote = el('span', { class: 'help' }, v.densityKgL != null ? formatQcValue(v.densityKgL, 3) + ' kg/L' : 'Enter weight & volume to calculate');
  const odourMultiSelect = buildMultiSelectDropdown(
    REF_ODOURS.filter(o => o !== 'Other').map(o => ({ value: o, label: o })), v.odour,
    { placeholder: 'Select odour(s)…', otherPlaceholder: 'Other odour', otherFieldLabel: 'Other odour' });
  const intensitySel = el('select', {}, ...ODOUR_INTENSITIES.map(i => el('option', { value: i }, i || '—')));
  intensitySel.value = v.odourIntensity || '';
  // In a production log the accept/reject decision is a required, explicit choice
  // (no preselected answer); Feedstock Inventory's own card keeps its default.
  const decisionSel = el('select', {}, ...(opts.markRequired ? [el('option', { value: '' }, 'Select…')] : []),
    el('option', { value: 'accepted' }, 'Accepted'), el('option', { value: 'rejected' }, 'Rejected'));
  decisionSel.value = v.decision || (opts.markRequired ? '' : 'accepted');
  const reasonInp = el('input', { placeholder: 'Reason for rejection', value: v.rejectionReason || '' });
  const reasonField = field('Rejection reason', reasonInp);
  reasonField.classList.toggle('hidden', decisionSel.value !== 'rejected');
  const notesInp = el('textarea', { rows: '2', placeholder: 'Notes' }, v.notes || '');
  // Feedstock % TDS: optional, kept on the tote and tracked in its Feedstock Stability log like pH and ORP. Only Feedstock Inventory's update window shows it (opts.showTds);
  // a production run's characterization does not, so signed run logs are unaffected.
  const tdsInp = el('input', { type: 'number', step: 'any', min: '0', max: '100', placeholder: 'optional, e.g. 12.5', value: v.tdsPct ?? '' });

  function currentValues() {
    return {
      ...(opts.showTds ? { tdsPct: tdsInp.value.trim() === '' ? null : qcParseValue(tdsInp.value) } : {}),
      loadedAt: loadedAt.value || null,
      ph: phInp.value.trim() === '' ? null : qcParseValue(phInp.value),
      phMeasuredAt: v.phMeasuredAt,
      orp: orpInp.value.trim() === '' ? null : qcParseValue(orpInp.value),
      orpRange: classifyOrp(orpInp.value.trim() === '' ? null : qcParseValue(orpInp.value)),
      ...(opts.showAvgHarvest ? { avgHarvestWeightKg: avgInp.value.trim() === '' ? null : qcParseValue(avgInp.value) } : {}),
      weightKg: weightInp.value.trim() === '' ? null : qcParseValue(weightInp.value),
      volumeL: volumeInp.value.trim() === '' ? null : qcParseValue(volumeInp.value),
      densityKgL: calcDensity(),
      odour: odourMultiSelect.value || null,
      odourIntensity: intensitySel.value || null,
      decision: decisionSel.value || null,
      rejectionReason: reasonInp.value.trim() || null,
      notes: notesInp.value.trim() || null,
      surfacePhotoId: v.surfacePhotoId, striationPhotoId: v.striationPhotoId,
      // (KW-102) a tote's picture shown on a run's card before the run has its own copy: the server copies it when the entries are locked in
      ...(opts.fromUrl ? { surfacePhotoFrom: v.surfacePhotoId ? null : (v.surfacePhotoFrom || null), striationPhotoFrom: v.striationPhotoId ? null : (v.striationPhotoFrom || null),
        surfacePhotoSeen: v.surfacePhotoSeen || null, striationPhotoSeen: v.striationPhotoSeen || null } : {})          // …Seen: the picture last offered for the slot (a run card does not offer it again once removed)
    };
  }
  function notifyChange() { if (opts.onChange) opts.onChange(currentValues()); }
  phInp.addEventListener('change', () => {
    v.phMeasuredAt = phInp.value.trim() === '' ? null : new Date().toISOString();
    phMeasuredNote.textContent = v.phMeasuredAt ? 'Last measured: ' + fmtWhen(v.phMeasuredAt) : 'Not yet measured';
    notifyChange();
  });
  orpInp.addEventListener('input', () => {
    orpRangeNote.textContent = classifyOrp(orpInp.value.trim() === '' ? null : qcParseValue(orpInp.value)) || 'Enter ORP to classify';
  });
  orpInp.addEventListener('change', notifyChange);
  [weightInp, volumeInp].forEach(inp => inp.addEventListener('input', () => {
    const d = calcDensity();
    densityNote.textContent = d != null ? formatQcValue(d, 3) + ' kg/L' : 'Enter weight & volume to calculate';
  }));
  odourMultiSelect.el.addEventListener('change', notifyChange);
  decisionSel.addEventListener('change', () => { reasonField.classList.toggle('hidden', decisionSel.value !== 'rejected'); notifyChange(); });
  [loadedAt, weightInp, avgInp, volumeInp, intensitySel, notesInp, tdsInp, reasonInp]
    .forEach(inp => inp.addEventListener('change', notifyChange));
  // (KW-101) a value still being typed is reported too, not only once the box loses focus: the draft autosave (and the idle timeout's save) must see what is on the screen
  [phInp, orpInp, weightInp, avgInp, volumeInp, notesInp, reasonInp].forEach(inp => inp.addEventListener('input', notifyChange));

  const slotRefresh = {};
  function photoSlot(slotKey, label) {
    const fromKey = slotKey === 'surfacePhotoId' ? 'surfacePhotoFrom' : 'striationPhotoFrom';
    // the picture to show: the run's own photo, else (KW-102) the tote's, offered through opts.fromUrl until the server copies it into the run
    const shownUrl = () => v[slotKey] && opts.photoUrl ? opts.photoUrl(v[slotKey]) : (!v[slotKey] && v[fromKey] && opts.fromUrl ? opts.fromUrl(v[fromKey]) : null);
    const img = el('img', { title: 'Click to view full size', style: 'cursor:zoom-in' });
    if (shownUrl()) img.src = shownUrl(); else img.style.display = 'none';
    img.addEventListener('click', () => { const u = shownUrl(); if (u) window.open(u, '_blank', 'noopener'); });      // KW-02: full size in its own tab
    const fileInput = el('input', { type: 'file', accept: 'image/*', style: 'display:none' });
    // capture="environment" hands off to the rear camera on phones/tablets.
    const cameraInput = el('input', { type: 'file', accept: 'image/*', capture: 'environment', style: 'display:none' });
    const status = el('span', { class: 'help' });
    async function handle(file0) {
      if (!file0) return;
      const file = await prepareUpload(file0);
      const reader = new FileReader();
      reader.onload = async () => {
        img.src = String(reader.result); img.style.display = '';
        status.textContent = 'Uploading…';
        try {
          const b64 = String(reader.result).split(',')[1];
          v[slotKey] = await opts.uploadPhoto(slotKey === 'surfacePhotoId' ? 'surface' : 'striation', file, b64, v[slotKey]);      // the old photo (if any) is replaced, not left behind
          v[fromKey] = null;                                                                                                         // (KW-102) a picture taken here replaces the tote's picture offered for this slot
          status.textContent = '';
          refreshBtns();
          notifyChange();
        } catch (e) { status.textContent = e.message; }
      };
      reader.readAsDataURL(file);
    }
    fileInput.addEventListener('change', () => { handle(fileInput.files[0]); fileInput.value = ''; });
    cameraInput.addEventListener('change', () => { handle(cameraInput.files[0]); cameraInput.value = ''; });
    const photoKey = slotKey === 'surfacePhotoId' ? 'surfacePhoto' : 'striationPhoto';
    const uploadBtn = el('button', { type: 'button', class: 'secondary', onclick: () => fileInput.click() }, 'Upload photo');        // always "Upload photo": choose a file (it replaces the picture shown, if any)
    // Remove is offered only where the caller allows it (a run still being logged); a finalized run's photos are part of its signed log (KW-02)
    const removeBtn = opts.removePhoto ? el('button', { type: 'button', class: 'secondary', onclick: async () => {
      if (!v[slotKey] && v[fromKey]) {          // (KW-102) only the tote's picture is shown, the run has no copy yet: stop offering it for this run; nothing is deleted
        v[fromKey] = null; img.removeAttribute('src'); img.style.display = 'none'; refreshBtns(); notifyChange(); return;
      }
      if (!v[slotKey] || !confirm('Remove this photo? The file is deleted.')) return;
      status.textContent = 'Removing…';
      try {
        await opts.removePhoto(slotKey === 'surfacePhotoId' ? 'surface' : 'striation', v[slotKey]);
        v[slotKey] = null; img.removeAttribute('src'); img.style.display = 'none'; status.textContent = ''; refreshBtns(); notifyChange();
      } catch (e) { status.textContent = e.message; }
    } }, 'Remove') : null;
    function refreshBtns() { const has = !!(v[slotKey] || v[fromKey]); if (removeBtn) removeBtn.style.display = has ? '' : 'none'; }
    refreshBtns();
    // (KW-102) after the server copied the tote's picture into the run, the card swaps its source marker for the run's own photo without being rebuilt
    slotRefresh[slotKey] = () => { const u = shownUrl(); if (u) { img.src = u; img.style.display = ''; } else { img.removeAttribute('src'); img.style.display = 'none'; } refreshBtns(); };
    return el('div', { class: 'photo-slot', style: 'flex:1 1 160px' },
      el('div', { class: 'help' }, opts.markRequired && isReq('feedstock', photoKey) ? reqLabel(label) : label), img, fileInput, cameraInput,
      el('div', { style: 'display:flex;gap:6px;margin-top:4px;flex-wrap:wrap' },
        uploadBtn,
        el('button', { type: 'button', class: 'secondary', onclick: async () => {           // the camera itself, not a file chooser; the capture input only where the browser has no camera API
          const shot = await takePhotoFile();
          if (shot === undefined) cameraInput.click(); else if (shot) handle(shot);
        } }, '📷 Take photo'),
        removeBtn),
      status);
  }

  // Feedstock Inventory's own Details card omits pH/ORP entirely -- those
  // live in the "Current pH/ORP" summary and quick-update fields just above
  // it in that modal instead, so the same reading isn't captured twice.
  const omit = opts.omit || [];
  // opts.markRequired (production-log callers only -- not Feedstock Inventory's
  // own Details card) asterisks the fields the finalize check requires.
  const fl = (key, label, control) => opts.markRequired && isReq('feedstock', key) ? field(reqLabel(label), control) : field(label, control);
  const allFields = [
    ['loadedAt', fl('loadedAt', 'Loaded at', loadedAt)],
    ['ph', fl('ph', 'pH', el('div', {}, phInp, phMeasuredNote))],
    ['orp', fl('orp', 'ORP (mV)', orpInp)],
    ['orpRange', field('ORP meter range (calculated)', orpRangeNote)],
    ...(opts.showAvgHarvest ? [['avgHarvestWeightKg', (opts.mode === 'draft' || v.avgHarvestWeightKg != null) && isReq('feedstock', 'avgHarvestWeightKg') && opts.markRequired
      ? field(reqLabel('Average harvest weight (kg)'), el('div', {}, avgInp, el('span', { class: 'help' }, 'Harvest average per tote. A change here also changes the tote’s recorded average.')))
      : field('Average harvest weight (kg)', el('div', {}, avgInp, el('span', { class: 'help' }, 'Harvest average per tote. A change here also changes the tote’s recorded average.')))]] : []),
    ['weightKg', fl('weightKg', 'Weight (kg)', weightInp)],
    ['volumeL', fl('volumeL', 'Volume (L)', volumeInp)],
    ['densityKgL', field('Density (calculated)', densityNote)],
    ['odour', fl('odour', 'Odour', odourMultiSelect.el)],
    ['odourIntensity', fl('odourIntensity', 'Odour intensity', intensitySel)],
    ...(opts.showTds ? [['tdsPct', field('Feedstock TDS (%) — optional', tdsInp)]] : []),
    ['decision', fl('decision', 'Decision', decisionSel)],
  ];
  const fieldsRow = el('div', { class: 'form-row' },
    ...allFields.filter(([key]) => !omit.includes(key)).map(([, fieldEl]) => fieldEl));
  const bodyEls = [fieldsRow, reasonField, field('Notes', notesInp),
    el('div', { style: 'display:flex;gap:14px;flex-wrap:wrap;margin-top:8px' },
      photoSlot('surfacePhotoId', 'Surface photo'), photoSlot('striationPhotoId', 'Settling / striation photo'))];

  if (opts.onSave) {
    const status = el('span', { class: 'help' });
    // KW-104: in a production run in progress this button commits the tote to the run (it goes to WIP, as Save & close does); the result or the refusal is said plainly
    const saveBtn = el('button', {
      type: 'button', class: 'secondary', onclick: async () => {
        status.className = 'help'; status.textContent = ''; saveBtn.disabled = true;
        try { const r = await opts.onSave(currentValues()); status.textContent = (r && r.message) || 'Saved.'; }
        catch (e) { status.className = opts.commitToRun ? 'error' : 'help'; status.textContent = e.message; }
        saveBtn.disabled = false;
      }
    }, opts.commitToRun ? 'Commit tote to run' : 'Save');
    bodyEls.push(el('div', { style: 'margin-top:10px' }, saveBtn, status));
  }
  // Seed the caller's onChange with the initial (possibly prefilled) values
  // right away, not just on the first edit -- so a caller that saves from
  // its own outer button (no per-field Save here) always has a current
  // snapshot to send, even if the user never touches this card at all.
  if (opts.onChange) notifyChange();
  const cardEl = el('details', { class: 'accordion feedstock-tote', ...(opts.sopSpot ? { 'data-sop-spot': opts.sopSpot } : {}) },
    el('summary', {}, opts.label + (v.decision === 'rejected' ? '  ⚠ Rejected' : '')),
    el('div', { class: 'accordion-body' }, ...bodyEls));
  // (KW-102) the caller hands over the ids of the run's own copies of the tote's pictures once the server has made them
  cardEl.kwApplyPhotos = ids => {
    for (const [slotKey, fromKey] of [['surfacePhotoId', 'surfacePhotoFrom'], ['striationPhotoId', 'striationPhotoFrom']]) {
      if (ids && ids[slotKey] && !v[slotKey]) { v[slotKey] = ids[slotKey]; v[fromKey] = null; if (slotRefresh[slotKey]) slotRefresh[slotKey](); }
      else if (v[fromKey] && ids && !ids[slotKey]) { v[fromKey] = null; if (slotRefresh[slotKey]) slotRefresh[slotKey](); }      // the tote's picture was gone: nothing was copied
    }
  };
  return cardEl;
}

// Dilution & Preservation -> "Dilution", "Preservatives" and "pH Balancing". Dilution records
// what actually happened against the Dilution plan in Pasteurization In: the product transferred
// from 5A/5B, the dilution water added (measured, e.g. totalizer) and the final level in each
// receiving tank, with checks against the plan (final volume variance, expected TDS). Preservative
// doses are worked out PER TANK from that tank's final volume; the run totals (which drive the
// reagent deduction) are the sums. `getPlan` returns the Pasteurization plan (receiving tanks,
// starting levels, TDS) live. Everything here saves together through the "dilution" stage
// endpoint, called by the section's single Save.
// Reagent type -> inventory items. A run draws each reagent (citric acid, potassium sorbate, sodium benzoate) from the
// inventory item picked here (default: the type's original item), and every field that adds a reagent shows a note
// directly under it when the run's total would exceed what is in stock (the run still proceeds; stock goes negative).
const REAGENT_TYPES = ['Citric Acid', 'Potassium Sorbate', 'Sodium Benzoate'];
function buildReagentWatch(runId, selected) {
  const w = { runId: runId || null, types: {}, commits: {}, selected: Object.assign({}, selected), usage: {}, subs: [], loadSubs: [] };
  const items = t => (w.types[t] && w.types[t].items) || [];
  // KW-46: for an organic product (w.organicProduct, set by the production log from the chosen SKU) the pickers offer only organic items, and the default is the first organic one
  w.organicProduct = () => false;
  const offered = t => items(t).filter(i => !w.organicProduct() || i.organic || i.id === w.selected[t]);
  w.item = t => items(t).find(i => i.id === w.selected[t]) || (w.organicProduct() ? items(t).find(i => i.organic) : items(t).find(i => i.id === (w.types[t] || {}).defaultItemId)) || null;
  // the reagents this run uses that are not organic grade, when the product is organic
  w.organicConflicts = () => !w.organicProduct() ? [] : Object.keys(w.types).filter(t => w.total(t) > 0 && w.item(t) && !w.item(t).organic).map(t => ({ reagent: t, item: w.item(t).name }));
  w.refreshProduct = () => { Object.keys(w.selected).forEach(t => { const i = items(t).find(x => x.id === w.selected[t]); if (w.organicProduct() && i && !i.organic) { const o = items(t).find(x => x.organic); if (o) w.selected[t] = o.id; } }); w.loadSubs.forEach(f => f()); w.notify(); };
  w.itemId = t => { const i = w.item(t); return i ? i.id : null; };
  // what this run can still draw: the item's on-hand plus what this run already deducted from that same item
  w.available = t => { const i = w.item(t); if (!i) return null; const c = w.commits[t]; return i.onHand + (c && c.itemId === i.id ? c.kg : 0); };
  w.total = t => Object.values(w.usage[t] || {}).reduce((a, b) => a + (b || 0), 0);
  w.notify = () => w.subs.forEach(f => f());
  w.setUsage = (t, key, kg) => { (w.usage[t] = w.usage[t] || {})[key] = kg || 0; w.notify(); };
  w.clearUsage = prefix => { Object.values(w.usage).forEach(m => Object.keys(m).forEach(k => { if (k.startsWith(prefix)) delete m[k]; })); w.notify(); };
  w.load = async () => {
    try {
      const r = await api('GET', '/reagents' + (w.runId ? '?runId=' + w.runId : ''));
      w.types = {}; r.types.forEach(t => { w.types[t.type] = t; }); w.commits = r.commits || {};
      w.loadSubs.forEach(f => f()); w.notify();
    } catch (e) { /* the notes simply stay hidden */ }
  };
  w.noteEl = t => {
    const n = el('div', { class: 'stock-note hidden' });
    w.subs.push(() => {
      const it = w.item(t), avail = w.available(t), tot = w.total(t);
      const over = !!it && avail != null && tot > avail + 1e-6;
      const notOrganic = w.organicProduct() && !!it && !it.organic && tot > 0;
      n.classList.toggle('hidden', !over && !notOrganic);
      n.textContent = (notOrganic ? '⚠ This is an organic product but ' + it.name + ' is not marked Organic in Inventory Items. ' : '')
        + (over ? '⚠ Exceeds inventory: this run uses ' + fmt(tot, 2) + ' ' + it.unit + ' of ' + it.name + ' but only '
          + fmt(Math.max(avail, 0), 2) + ' ' + it.unit + ' is in stock. The run can continue; inventory will go to ' + fmt(avail - tot, 2) + ' ' + it.unit + '.' : '');
    });
    return n;
  };
  w.itemSelect = t => {
    const sel = el('select', {});
    const rebuild = () => {
      const list = offered(t).slice().sort((a, b) => (a.manufacturer || '').localeCompare(b.manufacturer || '') || a.name.localeCompare(b.name)), cur = w.itemId(t);
      sel.innerHTML = '';
      if (!list.length) sel.append(el('option', { value: '' }, w.organicProduct() ? 'No organic ' + t + ' item: mark one as Organic in Inventory Items' : 'No ' + t + ' item in Inventory Items'));
      const detail = i => { const bits = [i.manufacturer, i.grade, i.form].filter(x => x && !i.name.toLowerCase().includes(x.toLowerCase())); return bits.length ? ' [' + bits.join(' · ') + ']' : ''; };
      list.forEach(i => sel.append(el('option', { value: i.id }, i.name + (i.organic ? ' — Organic' : '') + detail(i) + (i.itemNumber ? ' (#' + i.itemNumber + ')' : '') + ' — ' + fmt(i.onHand, 1) + ' ' + i.unit + ' on hand')));
      if (cur != null) sel.value = String(cur);
    };
    sel.addEventListener('change', () => { w.selected[t] = sel.value ? +sel.value : null; w.notify(); });
    w.loadSubs.push(rebuild); rebuild();
    return sel;
  };
  return w;
}
// KW-20: a preservative amount reads as the stock solution added (L) with the preservative it holds (kg) on the line under it, instead of two bold figures side by side.
function amountTile() {
  const main = el('span', { class: 'help' }), sub = el('span', { class: 'amount-sub' });
  return { node: el('span', { class: 'amount-tile' }, main, sub),
    set(litres, kg, what) {
      main.className = litres != null ? 'qc-check-result-value' : 'help';
      main.textContent = litres != null ? formatQcValue(litres, 2) + ' L' : '—';
      sub.textContent = litres != null && kg != null ? '= ' + formatQcValue(kg, 2) + ' kg ' + what : '';
    } };
}
// KW-21: a preservative the product does not use (its SKU target is 0) starts at 0 in each tank's box, so nothing has to be typed for it. Only a blank box is filled, a value the person
// typed is never touched, and a 0 put here is taken away again if the SKU changes to one that uses the preservative.
function zeroFillIfNotUsed(inputs, target) {
  if (!mayChange()) return;
  const unused = target != null && +target === 0;
  Object.values(inputs).forEach(i => {
    if (!i._autoWired) { i._autoWired = true; i.addEventListener('input', () => { delete i.dataset.auto; }); }
    if (unused && i.value.trim() === '') { i.value = formatQcValue(0, 2); i.dataset.auto = '1'; }
    else if (!unused && i.dataset.auto === '1') { i.value = ''; delete i.dataset.auto; }
  });
}
function buildDilutionAndPreservativesBox(getRunId, values, getTargetPh, getKsorbateTarget, getPlan, getNabenzoateTarget, runId) {
  values = values || {};
  const numOf = inp => inp.value.trim() === '' ? null : qcParseValue(inp.value);
  const lvl = (v, ph) => { const i = el('input', { inputmode: 'decimal', placeholder: ph || 'Measured using level sensor' }); attachNumericMask(i, 2); if (v != null) i.value = formatQcValue(v, 2); return i; };
  const productInp = lvl(values.productTransferredL, 'From the 5A/5B level drop');
  const waterInp = lvl(values.waterAddedL, 'Measured using dilution totalizer');
  const final6aInp = lvl(values.tank6aFinalL), final6bInp = lvl(values.tank6bFinalL);
  const measuredPhInp = el('input', { inputmode: 'decimal', placeholder: 'pH' }); attachNumericMask(measuredPhInp, 1);
  if (values.measuredPh != null) measuredPhInp.value = formatQcValue(values.measuredPh, 1);
  const citricInp = el('input', { inputmode: 'decimal', placeholder: 'kg' }); attachNumericMask(citricInp, 2);
  if (values.citricKg != null) citricInp.value = formatQcValue(values.citricKg, 2);
  const reagentWatch = buildReagentWatch(runId, { 'Citric Acid': values.citricItemId, 'Potassium Sorbate': values.ksorbateItemId, 'Sodium Benzoate': values.nabenzoateItemId });
  reagentWatch.load();
  const citricNote = reagentWatch.noteEl('Citric Acid'), ksNote = reagentWatch.noteEl('Potassium Sorbate'), nbNote = reagentWatch.noteEl('Sodium Benzoate');
  const citricItemSel = reagentWatch.itemSelect('Citric Acid'), ksItemSel = reagentWatch.itemSelect('Potassium Sorbate'), nbItemSel = reagentWatch.itemSelect('Sodium Benzoate');
  citricInp.addEventListener('input', () => reagentWatch.setUsage('Citric Acid', 'main', numOf(citricInp)));
  reagentWatch.setUsage('Citric Acid', 'main', numOf(citricInp));
  const targetPhValue = el('span', { class: 'help' });
  function refreshTargetPh() {
    const targetPh = getTargetPh();
    targetPhValue.textContent = targetPh != null ? formatQcValue(targetPh, 1) : '—';
  }

  const tile = () => el('span', { class: 'help' });
  const setTile = (span, text, cls) => { span.className = text != null ? (cls || 'qc-check-result-value') : 'help'; span.textContent = text != null ? text : '—'; };
  const resultRow = (label, node, cls) => el('div', { class: 'qc-check-result' + (cls ? ' ' + cls : '') },
    el('span', { class: 'qc-check-result-label' }, label), node);
  const recapReceiving = tile(), recapTransfer = tile(), recapWater = tile();
  const totalFinalT = tile(), expectedT = tile(), varianceT = tile(), expTdsT = tile();
  const noPlanNote = el('div', { class: 'help', style: 'margin-bottom:6px' });
  const final6aField = rfield('dilution', 'tank6aFinalL', 'Final level, Tank 6A (L)', final6aInp);
  const final6bField = rfield('dilution', 'tank6bFinalL', 'Final level, Tank 6B (L)', final6bInp);

  // preservative stock concentrations
  const ksorbateStockInp = el('input', { inputmode: 'decimal', placeholder: '%' }); attachNumericMask(ksorbateStockInp, 1);
  ksorbateStockInp.value = values.ksorbateStockPct != null ? formatQcValue(values.ksorbateStockPct, 1)
    : formatQcValue(settingValue('ksorbate_stock_concentration_default_pct', 25), 1);
  const ksorbateStockField = el('div', { style: 'display:flex;align-items:center;gap:6px' }, ksorbateStockInp, el('span', { class: 'help' }, '%'));
  const nabenzoateStockInp = el('input', { inputmode: 'decimal', placeholder: '%' }); attachNumericMask(nabenzoateStockInp, 1);
  nabenzoateStockInp.value = values.nabenzoateStockPct != null ? formatQcValue(values.nabenzoateStockPct, 1)
    : formatQcValue(settingValue('nabenzoate_stock_concentration_default_pct', 25), 1);
  const nabenzoateStockField = el('div', { style: 'display:flex;align-items:center;gap:6px' }, nabenzoateStockInp, el('span', { class: 'help' }, '%'));

  // per-tank preservative rows (a row only shows for a tank being filled)
  const prInp = v => { const i = el('input', { inputmode: 'decimal', placeholder: 'L' }); attachNumericMask(i, 2); if (v != null) i.value = formatQcValue(v, 2); return i; };
  const ks = { '6A': prInp(values.ksorbateAddedL6a), '6B': prInp(values.ksorbateAddedL6b) };
  const nb = { '6A': prInp(values.nabenzoateAddedL6a), '6B': prInp(values.nabenzoateAddedL6b) };
  const rowT = {};
  ['6A', '6B'].forEach(t => {
    rowT[t] = { fin: tile(), ksCalc: tile(), nbCalc: tile() };
    rowT[t].tr = el('tr', {}, el('td', {}, el('b', {}, 'Tank ' + t)), el('td', { class: 'num' }, rowT[t].fin),
      el('td', { class: 'num' }, rowT[t].ksCalc), el('td', {}, ks[t]), el('td', { class: 'num' }, rowT[t].nbCalc), el('td', {}, nb[t]));
  });
  const ksAmt = amountTile(), nbAmt = amountTile();
  const changeCbs = [];

  const finalIn = t => numOf(t === '6A' ? final6aInp : final6bInp);
  const used = () => { const p = getPlan(); return { p, a: usesTank(p.receiving, '6A'), b: usesTank(p.receiving, '6B') }; };
  const usedList = () => { const u = used(); return ['6A', '6B'].filter(t => t === '6A' ? u.a : u.b); };
  function totalFinal() {
    const tanks = usedList();
    if (!tanks.length) return null;
    const vals = tanks.map(finalIn);
    return vals.some(v => v == null) ? null : vals.reduce((a, b) => a + b, 0);
  }
  function expectedFinal() {
    const { p } = used();
    const tr = numOf(productInp), w = numOf(waterInp);
    if (!p.receiving || tr == null || w == null) return null;
    return ((usesTank(p.receiving, '6A') ? (p.start6a || 0) : 0) + (usesTank(p.receiving, '6B') ? (p.start6b || 0) : 0)) + tr + w;
  }
  function variancePct() { const t = totalFinal(), e = expectedFinal(); return (t != null && e) ? (t - e) / e * 100 : null; }
  function expectedTds() {
    const { p } = used();
    const tr = numOf(productInp), w = numOf(waterInp);
    return (p.c1 != null && tr != null && w != null && tr + w > 0) ? p.c1 * tr / (tr + w) : null;
  }
  function sumAdded(map) {
    const tanks = usedList();
    if (!tanks.length) return null;
    const vals = tanks.map(t => numOf(map[t]));
    return vals.some(v => v == null) ? null : vals.reduce((a, b) => a + b, 0);
  }
  function calcPerTank(t, which) {
    const fin = finalIn(t);
    const stockPct = numOf(which === 'ks' ? ksorbateStockInp : nabenzoateStockInp);
    const target = which === 'ks' ? getKsorbateTarget() : (getNabenzoateTarget ? getNabenzoateTarget() : null);
    return (fin != null && stockPct && target != null) ? fin * target * 100 / stockPct : null;
  }

  function refresh() {
    refreshTargetPh();
    zeroFillIfNotUsed(ks, getKsorbateTarget()); zeroFillIfNotUsed(nb, getNabenzoateTarget ? getNabenzoateTarget() : null);
    const { p, a, b } = used();
    const c = p.calc || {};
    noPlanNote.textContent = p.receiving ? '' : 'Choose the receiving tank(s) and enter the tank levels in Pasteurization → Dilution plan first; the tank fields for this section then appear here.'
      + (values.fillLevelTank6abL != null ? ' (Earlier single-tank entry on this run: final level ' + fmt(values.fillLevelTank6abL, 0) + ' L'
        + (values.ksorbateAddedL != null ? ', Ksorbate added ' + fmt(values.ksorbateAddedL, 2) + ' L' : '')
        + (values.nabenzoateAddedL != null ? ', sodium benzoate added ' + fmt(values.nabenzoateAddedL, 2) + ' L' : '') + '.)' : '');
    noPlanNote.classList.toggle('hidden', !!p.receiving);
    final6aField.classList.toggle('hidden', !a);
    final6bField.classList.toggle('hidden', !b);
    rowT['6A'].tr.classList.toggle('hidden', !a);
    rowT['6B'].tr.classList.toggle('hidden', !b);
    const recv = RECEIVING_TANKS.find(r => r[0] === p.receiving);
    setTile(recapReceiving, recv ? recv[1] : null);
    setTile(recapTransfer, fmtL(c.transfer));
    setTile(recapWater, fmtL(c.water));
    const tf = totalFinal(), ef = expectedFinal(), vp = variancePct();
    setTile(totalFinalT, tf != null ? fmt(tf, 0) + ' L' : null);
    setTile(expectedT, ef != null ? fmt(ef, 0) + ' L' : null);
    const flag = settingValue('dilution_variance_flag_pct', 5);
    if (vp != null) {
      const over = Math.abs(vp) > flag;
      varianceT.className = 'qc-check-result-value' + (over ? ' var-flag' : '');
      varianceT.textContent = (vp > 0 ? '+' : '') + vp.toFixed(1) + '%' + (over ? '  ⚠ exceeds ' + flag + '%' : '  ✓ within ' + flag + '%');
    } else { setTile(varianceT, null); }
    const et = expectedTds(); const tgt = p.c2;
    setTile(expTdsT, et != null ? formatQcValue(et, 2) + '%' + (tgt != null ? '  (target ' + formatQcValue(tgt, 2) + '%)' : '') : null);
    ['6A', '6B'].forEach(t => {
      const fin = finalIn(t);
      setTile(rowT[t].fin, fin != null ? fmt(fin, 0) + ' L' : null);
      const k = calcPerTank(t, 'ks'), n = calcPerTank(t, 'nb');
      setTile(rowT[t].ksCalc, k != null ? formatQcValue(k, 2) + ' L' : null);
      setTile(rowT[t].nbCalc, n != null ? formatQcValue(n, 2) + ' L' : null);
    });
    const kL = sumAdded(ks), nL = sumAdded(nb);
    const ksPct = numOf(ksorbateStockInp), nbPct = numOf(nabenzoateStockInp);
    ksAmt.set(kL, kL != null && ksPct != null ? kL * ksPct / 100 : null, 'potassium sorbate');
    nbAmt.set(nL, nL != null && nbPct != null ? nL * nbPct / 100 : null, 'sodium benzoate');
    reagentWatch.setUsage('Potassium Sorbate', 'main', kL != null && ksPct != null ? kL * ksPct / 100 : 0);
    reagentWatch.setUsage('Sodium Benzoate', 'main', nL != null && nbPct != null ? nL * nbPct / 100 : 0);
    changeCbs.forEach(cb => cb());
  }
  // Product still in Tank 5A/5B after this (first) pass: what the plan saw there minus what was
  // actually transferred (or, before that is entered, minus the recommended transfer).
  function getRemaining() {
    const p = getPlan();
    if (p.v5a == null && p.v5b == null) return null;
    const avail = (p.v5a || 0) + (p.v5b || 0), c = p.calc || {};
    const moved = numOf(productInp) != null ? numOf(productInp) : (c.transfer != null ? c.transfer : null);
    return moved == null ? null : Math.max(0, avail - moved);
  }
  const getStock = () => ({ ksPct: numOf(ksorbateStockInp), nbPct: numOf(nabenzoateStockInp),
    ksTarget: getKsorbateTarget(), nbTarget: getNabenzoateTarget ? getNabenzoateTarget() : null });
  [productInp, waterInp, final6aInp, final6bInp, ksorbateStockInp, nabenzoateStockInp, ks['6A'], ks['6B'], nb['6A'], nb['6B']]
    .forEach(i => i.addEventListener('input', refresh));

  // No Save button of its own: Dilution & Preservation has ONE Save (at the bottom of
  // the section) that calls this and then saves the LKE QC Check + Sample Point.
  async function save() {
    const rid = await getRunId();
    const { p, a, b } = used();
    const payload = {
      measuredPh: numOf(measuredPhInp), citricKg: numOf(citricInp),
      ksorbateStockPct: numOf(ksorbateStockInp), nabenzoateStockPct: numOf(nabenzoateStockInp),
      citricItemId: reagentWatch.itemId('Citric Acid'), ksorbateItemId: reagentWatch.itemId('Potassium Sorbate'),
      nabenzoateItemId: reagentWatch.itemId('Sodium Benzoate'),
    };
    // Per-tank fields only exist once the receiving tank(s) are chosen; a run still on the older
    // single-total layout keeps its existing totals untouched.
    if (p.receiving) {
      Object.assign(payload, {
        productTransferredL: numOf(productInp), waterAddedL: numOf(waterInp),
        tank6aFinalL: a ? numOf(final6aInp) : null, tank6bFinalL: b ? numOf(final6bInp) : null,
        fillLevelTank6abL: totalFinal(), finalVariancePct: variancePct(),
        ksorbateAddedL6a: a ? numOf(ks['6A']) : null, ksorbateAddedL6b: b ? numOf(ks['6B']) : null,
        nabenzoateAddedL6a: a ? numOf(nb['6A']) : null, nabenzoateAddedL6b: b ? numOf(nb['6B']) : null,
        ksorbateAddedL: sumAdded(ks), nabenzoateAddedL: sumAdded(nb),
      });
    }
    await api('PUT', '/production/' + rid + '/stages/dilution', payload);
    reagentWatch.runId = rid;
    await reagentWatch.load();          // stock + what this run has now deducted
  }

  refresh();
  return {
    reagentWatch,
    box: el('div', { 'data-sop-spot': 'production.dilution.preservation' },
      el('div', { class: 'qc-check-section-title', style: 'margin-top:0' }, 'Dilution'),
      noPlanNote,
      el('div', { class: 'form-row-3' },
        field('Receiving tanks (plan)', el('div', { class: 'calc-tile' }, recapReceiving)),
        field('Recommended transfer', el('div', { class: 'calc-tile' }, recapTransfer)),
        field('Recommended dilution water', el('div', { class: 'calc-tile' }, recapWater))),
      el('div', { class: 'form-row' },
        rfield('dilution', 'productTransferredL', 'Product transferred from 5A/5B (L)', productInp),
        rfield('dilution', 'waterAddedL', 'Dilution water added (L)', waterInp)),
      el('div', { class: 'form-row' }, final6aField, final6bField),
      el('div', { class: 'qc-check-box' },
        el('div', { class: 'qc-check-title' }, 'Dilution check'),
        resultRow('Total final volume, Tanks 6A/6B', totalFinalT),
        resultRow('Expected final volume (start + product + water)', expectedT),
        resultRow('Variance vs expected', varianceT),
        resultRow('Expected TDS after dilution', expTdsT)),
      el('div', { class: 'qc-check-section-title' }, 'Preservatives'),
      el('div', { class: 'form-row' },
        rfield('dilution', 'ksorbateStockPct', 'Ksorbate stock concentration (w/v)', ksorbateStockField),
        rfield('dilution', 'nabenzoateStockPct', 'Nabenzoate stock concentration (w/v)', nabenzoateStockField)),
      el('div', { class: 'form-row' }, field('Potassium sorbate item (inventory)', ksItemSel), field('Sodium benzoate item (inventory)', nbItemSel)),
      el('div', { class: 'help' }, 'Doses are sized to the volume in each tank. Enter the stock solution added to each tank.'),
      el('div', { class: 'tablewrap' }, el('table', { class: 'qc-check-checklist tank-table' },
        el('thead', {}, el('tr', {}, el('th', {}, 'Tank'), el('th', { class: 'num' }, 'Final volume'),
          el('th', { class: 'num' }, 'Ksorbate calc.'), el('th', {}, reqLabel('Ksorbate added (L)')),
          el('th', { class: 'num' }, 'Benzoate calc.'), el('th', {}, reqLabel('Benzoate added (L)')))),
        el('tbody', {}, rowT['6A'].tr, rowT['6B'].tr))),
      el('div', { class: 'qc-check-box' },
        resultRow('Ksorbate added, total', ksAmt.node), ksNote,
        resultRow('Sodium benzoate added, total', nbAmt.node), nbNote),
      el('div', { class: 'qc-check-section-title' }, 'pH Balancing'),
      el('div', { class: 'form-row' },
        rfield('dilution', 'measuredPh', 'Measured pH', measuredPhInp), field('Target pH', targetPhValue)),
      el('div', { class: 'form-row' },
        field('Citric acid item (inventory)', citricItemSel),
        rfield('dilution', 'citricKg', 'Citric acid added (kg)', el('div', {}, citricInp, citricNote)))),
    save,
    refresh,
    getRemaining, getStock,
    onChange: cb => changeCbs.push(cb)
  };
}
// ---- Additional dilution passes (pass 2, 3, ...) -----------------------------------------------
// When product is left in Tank 5A/5B after a pass, the operator runs another pass. Each extra pass is
// one self-contained card -- its own plan (5A/5B levels, receiving tank(s), starting levels, the
// recommended transfer/water via dilutionPlanCalc), actuals (product transferred, water added, final
// level per tank, variance) and per-tank preservative additions -- saved to /dilution-passes. The run's
// reagent totals are summed across every pass on the server. The TDS, SKU target and preservative
// stock concentrations are shared with pass 1.
function buildDilutionPassCard(pass, ctx) {
  const numOf = inp => inp.value.trim() === '' ? null : qcParseValue(inp.value);
  const lvl = (v, ph) => { const i = el('input', { inputmode: 'decimal', placeholder: ph || 'Measured using level sensor' }); attachNumericMask(i, 2); if (v != null) i.value = formatQcValue(v, 2); return i; };
  const t5a = lvl(pass.tank5aL), t5b = lvl(pass.tank5bL);
  const recvSel = el('select', {}, el('option', { value: '' }, 'Select…'), ...RECEIVING_TANKS.map(([v, l]) => el('option', { value: v }, l)));
  recvSel.value = pass.receivingTanks || '';
  const s6a = lvl(pass.tank6aStartL != null ? pass.tank6aStartL : 0), s6b = lvl(pass.tank6bStartL != null ? pass.tank6bStartL : 0);
  const productInp = lvl(pass.productTransferredL, 'From the 5A/5B level drop');
  const waterInp = lvl(pass.waterAddedL, 'Measured using dilution totalizer');
  const f6a = lvl(pass.tank6aFinalL), f6b = lvl(pass.tank6bFinalL);
  const prInp = v => { const i = el('input', { inputmode: 'decimal', placeholder: 'L' }); attachNumericMask(i, 2); if (v != null) i.value = formatQcValue(v, 2); return i; };
  const ks = { '6A': prInp(pass.ksorbateAddedL6a), '6B': prInp(pass.ksorbateAddedL6b) };
  const nb = { '6A': prInp(pass.nabenzoateAddedL6a), '6B': prInp(pass.nabenzoateAddedL6b) };
  // pH balancing for this pass (each pass needs its own citric acid correction)
  const phInp = el('input', { inputmode: 'decimal', placeholder: 'pH' }); attachNumericMask(phInp, 1);
  if (pass.measuredPh != null) phInp.value = formatQcValue(pass.measuredPh, 1);
  const citricInp = el('input', { inputmode: 'decimal', placeholder: 'kg' }); attachNumericMask(citricInp, 2);
  if (pass.citricKg != null) citricInp.value = formatQcValue(pass.citricKg, 2);
  const rw = ctx.reagentWatch, pk = 'pass' + pass.id;
  const cNote = rw ? rw.noteEl('Citric Acid') : null, kNote = rw ? rw.noteEl('Potassium Sorbate') : null, bNote = rw ? rw.noteEl('Sodium Benzoate') : null;
  const targetPhTile = el('span', { class: 'help' });
  const tile = () => el('span', { class: 'help' });
  const setTile = (span, text) => { span.className = text != null ? 'qc-check-result-value' : 'help'; span.textContent = text != null ? text : '—'; };
  const resultRow = (label, node, cls) => el('div', { class: 'qc-check-result' + (cls ? ' ' + cls : '') }, el('span', { class: 'qc-check-result-label' }, label), node);
  const sA = field(reqLabel('Tank 6A level before transfer (L)'), s6a), sB = field(reqLabel('Tank 6B level before transfer (L)'), s6b);
  const fA = field(reqLabel('Final level, Tank 6A (L)'), f6a), fB = field(reqLabel('Final level, Tank 6B (L)'), f6b);
  const T = { available: tile(), space: tile(), max: tile(), transfer: tile(), water: tile(), expected: tile(),
    totalFinal: tile(), expFinal: tile(), variance: tile(), expTds: tile() };
  const summaryHost = el('div', { class: 'summary-line' }), statusLine = el('div', { class: 'plan-status' });
  const rowT = {};
  ['6A', '6B'].forEach(t => {
    rowT[t] = { fin: tile(), ksCalc: tile(), nbCalc: tile() };
    rowT[t].tr = el('tr', {}, el('td', {}, el('b', {}, 'Tank ' + t)), el('td', { class: 'num' }, rowT[t].fin),
      el('td', { class: 'num' }, rowT[t].ksCalc), el('td', {}, ks[t]), el('td', { class: 'num' }, rowT[t].nbCalc), el('td', {}, nb[t]));
  });
  const ksAmt = amountTile(), nbAmt = amountTile();
  let lastCalc = null;

  const used = () => { const r = recvSel.value; return { r, a: usesTank(r, '6A'), b: usesTank(r, '6B') }; };
  const planOf = () => ({ receiving: recvSel.value, v5a: numOf(t5a), v5b: numOf(t5b), start6a: numOf(s6a), start6b: numOf(s6b),
    c1: ctx.getTdsConc(), c2: ctx.getTdsTarget() });
  const finalIn = t => numOf(t === '6A' ? f6a : f6b);
  const usedList = () => { const u = used(); return ['6A', '6B'].filter(t => t === '6A' ? u.a : u.b); };
  const sumOf = fn => { const l = usedList(); if (!l.length) return null; const v = l.map(fn); return v.some(x => x == null) ? null : v.reduce((a, b) => a + b, 0); };
  const totalFinal = () => sumOf(finalIn);
  const addedSum = map => sumOf(t => numOf(map[t]));
  function expectedFinal() {
    const p = planOf(), tr = numOf(productInp), w = numOf(waterInp);
    if (!p.receiving || tr == null || w == null) return null;
    return (usesTank(p.receiving, '6A') ? (p.start6a || 0) : 0) + (usesTank(p.receiving, '6B') ? (p.start6b || 0) : 0) + tr + w;
  }
  const variancePct = () => { const t = totalFinal(), e = expectedFinal(); return (t != null && e) ? (t - e) / e * 100 : null; };
  function getRemaining() {
    const p = planOf();
    if (p.v5a == null && p.v5b == null) return null;
    const avail = (p.v5a || 0) + (p.v5b || 0);
    const moved = numOf(productInp) != null ? numOf(productInp) : (lastCalc && lastCalc.transfer != null ? lastCalc.transfer : null);
    return moved == null ? null : Math.max(0, avail - moved);
  }
  function calcPerTank(t, which) {
    const st = ctx.getStock(), fin = finalIn(t);
    const pct = which === 'ks' ? st.ksPct : st.nbPct, target = which === 'ks' ? st.ksTarget : st.nbTarget;
    return (fin != null && pct && target != null) ? fin * target * 100 / pct : null;
  }
  function refresh() {
    const u = used(), p = planOf(), c = lastCalc = dilutionPlanCalc(p);
    { const st0 = ctx.getStock(); zeroFillIfNotUsed(ks, st0.ksTarget); zeroFillIfNotUsed(nb, st0.nbTarget); }
    const tph = ctx.getTargetPh ? ctx.getTargetPh() : null;
    targetPhTile.textContent = tph != null ? formatQcValue(tph, 1) : '—';
    sA.classList.toggle('hidden', !u.a); sB.classList.toggle('hidden', !u.b);
    fA.classList.toggle('hidden', !u.a); fB.classList.toggle('hidden', !u.b);
    rowT['6A'].tr.classList.toggle('hidden', !u.a); rowT['6B'].tr.classList.toggle('hidden', !u.b);
    summaryHost.innerHTML = '';
    summaryHost.append(sl('TDS concentrated (Separation filtrate)', p.c1 != null ? formatQcValue(p.c1, 2) + '%' : '—'),
      sl('TDS target', p.c2 != null ? formatQcValue(p.c2, 2) + '%' : '—'), sl('Capacity per tank', fmt(c.cap, 0) + ' L'));
    setTile(T.available, fmtL(c.available)); setTile(T.space, fmtL(c.space));
    setTile(T.max, c.maxTransfer != null ? fmt(Math.floor(c.maxTransfer / 10) * 10, 0) + ' L' : null);
    setTile(T.transfer, fmtL(c.transfer)); setTile(T.water, fmtL(c.water)); setTile(T.expected, fmtL(c.expectedFinal));
    if (p.c1 == null) { statusLine.className = 'plan-status'; statusLine.textContent = 'Needs the Separation filtrate TDS.'; }
    else if (!p.c2) { statusLine.className = 'plan-status'; statusLine.textContent = 'Select a product SKU with a target TDS.'; }
    else if (!c.n) { statusLine.className = 'plan-status'; statusLine.textContent = 'Choose the receiving tank(s).'; }
    else if (c.fits === null) { statusLine.className = 'plan-status'; statusLine.textContent = 'Enter the Tank 5A / 5B levels.'; }
    else if (c.fits) { statusLine.className = 'plan-status ok'; statusLine.textContent = '✓ All ' + fmtL(c.available) + ' in 5A/5B fits once diluted.'; }
    else { statusLine.className = 'plan-status warn';
      statusLine.textContent = '⚠ Only ' + fmt(Math.floor(c.maxTransfer / 10) * 10, 0) + ' L of the ' + fmt(round10(c.available), 0) + ' L can be pushed through — about ' + fmtL(c.remaining) + ' still stays behind (another pass).'; }
    const tf = totalFinal(), ef = expectedFinal(), vp = variancePct(), flag = settingValue('dilution_variance_flag_pct', 5);
    setTile(T.totalFinal, tf != null ? fmt(tf, 0) + ' L' : null); setTile(T.expFinal, ef != null ? fmt(ef, 0) + ' L' : null);
    if (vp != null) { const over = Math.abs(vp) > flag; T.variance.className = 'qc-check-result-value' + (over ? ' var-flag' : '');
      T.variance.textContent = (vp > 0 ? '+' : '') + vp.toFixed(1) + '%' + (over ? '  ⚠ exceeds ' + flag + '%' : '  ✓ within ' + flag + '%'); }
    else setTile(T.variance, null);
    const tr = numOf(productInp), w = numOf(waterInp);
    setTile(T.expTds, (p.c1 != null && tr != null && w != null && tr + w > 0) ? formatQcValue(p.c1 * tr / (tr + w), 2) + '%' + (p.c2 != null ? '  (target ' + formatQcValue(p.c2, 2) + '%)' : '') : null);
    ['6A', '6B'].forEach(t => {
      const fin = finalIn(t), k = calcPerTank(t, 'ks'), n = calcPerTank(t, 'nb');
      setTile(rowT[t].fin, fin != null ? fmt(fin, 0) + ' L' : null);
      setTile(rowT[t].ksCalc, k != null ? formatQcValue(k, 2) + ' L' : null); setTile(rowT[t].nbCalc, n != null ? formatQcValue(n, 2) + ' L' : null);
    });
    const kL = addedSum(ks), nL = addedSum(nb), st = ctx.getStock();
    ksAmt.set(kL, kL != null && st.ksPct != null ? kL * st.ksPct / 100 : null, 'potassium sorbate');
    nbAmt.set(nL, nL != null && st.nbPct != null ? nL * st.nbPct / 100 : null, 'sodium benzoate');
    if (rw) {
      rw.setUsage('Citric Acid', pk, numOf(citricInp));
      rw.setUsage('Potassium Sorbate', pk, kL != null && st.ksPct != null ? kL * st.ksPct / 100 : 0);
      rw.setUsage('Sodium Benzoate', pk, nL != null && st.nbPct != null ? nL * st.nbPct / 100 : 0);
    }
    if (ctx.onChanged) ctx.onChanged();
  }
  [t5a, t5b, s6a, s6b, productInp, waterInp, f6a, f6b, ks['6A'], ks['6B'], nb['6A'], nb['6B'], phInp, citricInp].forEach(i => i.addEventListener('input', refresh));
  recvSel.addEventListener('change', refresh);

  const status = el('span', { class: 'help' });
  const saveBtn = el('button', { type: 'button', class: 'secondary section-save', onclick: async () => {
    status.textContent = ''; saveBtn.disabled = true;
    try {
      const u = used(), p = planOf(), c = lastCalc || {};
      const rid = await ctx.getRunId();
      const r = await api('PUT', '/production/' + rid + '/dilution-passes/' + pass.id, {
        tank5aL: p.v5a, tank5bL: p.v5b, receivingTanks: p.receiving || null, tdsPct: p.c1,
        tank6aStartL: u.a ? p.start6a : null, tank6bStartL: u.b ? p.start6b : null,
        maxTransferL: c.maxTransfer != null ? c.maxTransfer : null, recommendedTransferL: c.transfer != null ? c.transfer : null,
        recommendedWaterL: c.water != null ? c.water : null,
        productTransferredL: numOf(productInp), waterAddedL: numOf(waterInp),
        tank6aFinalL: u.a ? numOf(f6a) : null, tank6bFinalL: u.b ? numOf(f6b) : null, finalVariancePct: variancePct(),
        ksorbateAddedL6a: u.a ? numOf(ks['6A']) : null, ksorbateAddedL6b: u.b ? numOf(ks['6B']) : null,
        nabenzoateAddedL6a: u.a ? numOf(nb['6A']) : null, nabenzoateAddedL6b: u.b ? numOf(nb['6B']) : null,
        measuredPh: numOf(phInp), citricKg: numOf(citricInp),
      });
      if (ctx.onItems) ctx.onItems(r.dilutionPasses);
      if (rw) rw.load();
      status.textContent = 'Saved.';
    } catch (e) { status.textContent = e.message; }
    saveBtn.disabled = false;
  } }, 'Save pass ' + pass.passNo);
  const removeBtn = ctx.isLast ? el('button', { type: 'button', class: 'danger', onclick: () => ctx.onRemove() }, 'Remove pass ' + pass.passNo) : null;
  refresh();
  const prevRem = ctx.getPrevRemaining();
  const box = el('div', { class: 'qc-check-box pass-card', 'data-sop-spot': 'production.dilution.pass' },
    el('div', { class: 'qc-check-title' }, 'Dilution pass ' + pass.passNo),
    el('div', { class: 'qc-check-subtitle' }, 'Tanks 5A/5B → 6A/6B' + (prevRem != null ? ' · about ' + fmtL(prevRem) + ' was left in 5A/5B after the previous pass' : '')),
    el('div', { class: 'qc-check-section-title', style: 'margin-top:4px' }, 'Plan'),
    summaryHost,
    el('div', { class: 'form-row' }, field(reqLabel('Tank 5A level (L)'), t5a), field(reqLabel('Tank 5B level (L)'), t5b)),
    el('div', { class: 'form-row' }, field(reqLabel('Receiving tanks'), recvSel)),
    el('div', { class: 'form-row' }, sA, sB),
    resultRow('Product available in 5A / 5B', T.available), resultRow('Available space in receiving tank(s)', T.space),
    resultRow('Maximum product to transfer', T.max, 'plan-key'), resultRow('Recommended product transfer', T.transfer),
    resultRow('Recommended dilution water', T.water), resultRow('Expected final volume in receiving tank(s)', T.expected), statusLine,
    el('div', { class: 'qc-check-section-title' }, 'Actual'),
    el('div', { class: 'form-row' }, field(reqLabel('Product transferred from 5A/5B (L)'), productInp), field(reqLabel('Dilution water added (L)'), waterInp)),
    el('div', { class: 'form-row' }, fA, fB),
    resultRow('Total final volume', T.totalFinal), resultRow('Expected final volume (start + product + water)', T.expFinal),
    resultRow('Variance vs expected', T.variance), resultRow('Expected TDS after dilution', T.expTds),
    el('div', { class: 'qc-check-section-title' }, 'Preservatives (this pass)'),
    el('div', { class: 'tablewrap' }, el('table', { class: 'qc-check-checklist tank-table' },
      el('thead', {}, el('tr', {}, el('th', {}, 'Tank'), el('th', { class: 'num' }, 'Final volume'), el('th', { class: 'num' }, 'Ksorbate calc.'),
        el('th', {}, reqLabel('Ksorbate added (L)')), el('th', { class: 'num' }, 'Benzoate calc.'), el('th', {}, reqLabel('Benzoate added (L)')))),
      el('tbody', {}, rowT['6A'].tr, rowT['6B'].tr))),
    resultRow('Ksorbate added, this pass', ksAmt.node), kNote, resultRow('Sodium benzoate added, this pass', nbAmt.node), bNote,
    el('div', { class: 'qc-check-section-title' }, 'pH Balancing (this pass)'),
    el('div', { class: 'form-row-3' }, field(reqLabel('Measured pH'), phInp), field('Target pH', targetPhTile),
      field(reqLabel('Citric acid added (kg)'), el('div', {}, citricInp, cNote))),
    el('div', { style: 'margin-top:8px;display:flex;gap:10px;align-items:center' }, saveBtn, status, removeBtn));
  return { box, getRemaining, refresh };
}
function buildDilutionPassesSection(initial, getRunId, ctx) {
  let items = (initial || []).slice();
  const host = el('div', {}), addHost = el('div', {});
  const root = el('div', {}, host, addHost);
  let cards = [];
  function draw() {
    host.innerHTML = ''; cards = [];
    if (ctx.reagentWatch) ctx.reagentWatch.clearUsage('pass');   // cards below re-register their own amounts
    items.forEach((p, i) => {
      const card = buildDilutionPassCard(p, {
        reagentWatch: ctx.reagentWatch, getRunId, getTdsConc: ctx.getTdsConc, getTdsTarget: ctx.getTdsTarget, getStock: ctx.getStock, getTargetPh: ctx.getTargetPh,
        getPrevRemaining: () => i === 0 ? ctx.getPass1Remaining() : (cards[i - 1] ? cards[i - 1].getRemaining() : null),
        isLast: i === items.length - 1, onChanged: () => refreshAdd(), onItems: list => { items = list; },
        onRemove: async () => {
          if (!confirm('Remove dilution pass ' + p.passNo + '? Its preservative additions are refunded to stock.')) return;
          try { items = (await api('DELETE', '/production/' + await getRunId() + '/dilution-passes/' + p.id)).dilutionPasses; draw(); if (ctx.reagentWatch) ctx.reagentWatch.load(); }
          catch (e) { toast(e.message, true); }
        },
      });
      cards.push(card); host.append(card.box);
    });
    refreshAdd();
  }
  function lastRemaining() { return items.length ? (cards[items.length - 1] ? cards[items.length - 1].getRemaining() : null) : ctx.getPass1Remaining(); }
  function refreshAdd() {
    addHost.innerHTML = '';
    const r = lastRemaining();
    if (r == null || r <= 0.5) return;
    const next = items.length + 2;
    addHost.append(el('div', { class: 'plan-status warn', style: 'margin:8px 0' },
      '⚠ About ' + fmtL(r) + ' of product is still in Tank 5A/5B. ',
      el('button', { type: 'button', class: 'secondary', style: 'margin-left:8px', onclick: async () => {
        try {
          if (ctx.ensureSaved) await ctx.ensureSaved();      // pass 1's plan must be saved first
          items = (await api('POST', '/production/' + await getRunId() + '/dilution-passes', {})).dilutionPasses; draw(); }
        catch (e) { toast(e.message, true); }
      } }, '+ Add dilution pass ' + next)));
  }
  draw();
  return { box: root, refresh: refreshAdd };
}
// Dilution & Preservation: a run may split its output across several tanks.
// Existing entries can still be edited/saved/removed, but new ones can no
// longer be added from KelpWorks -- there is no "+ Add tank" control.
function buildDilutionsSection(initial, getRunId) {
  let items = (initial || []).slice();
  const listHost = el('div', {});
  const status = el('div', { class: 'help' });
  function numField(val, ph) { const i = el('input', { inputmode: 'decimal', placeholder: ph }); attachNumericMask(i, 2); if (val != null) i.value = formatQcValue(val, 2); return i; }
  function draw() {
    listHost.innerHTML = '';
    if (!items.length) { listHost.append(el('div', { class: 'help' }, 'No dilution / preservation entries yet.')); return; }
    items.forEach(it => {
      const tankInp = el('input', { placeholder: 'Tank', value: it.tank || '' });
      const volInitInp = numField(it.volumeInitialL, 'L');
      const waterInp = numField(it.waterRequiredL, 'L');
      const volFinalInp = numField(it.volumeFinalL, 'L');
      const sorbInp = numField(it.sorbateRequiredKg, 'kg');
      const benzInp = numField(it.benzoateRequiredKg, 'kg');
      const citricInp = numField(it.citricKg, 'kg');
      const presAddedChk = el('input', { type: 'checkbox', style: 'width:auto;flex:none' }); presAddedChk.checked = !!it.preservativesAdded;
      const presAtInp = el('input', { type: 'datetime-local', value: it.preservativesAddedAt ? it.preservativesAddedAt.replace('Z', '').slice(0, 16) : '' });
      const sampleChk = el('input', { type: 'checkbox', style: 'width:auto;flex:none' }); sampleChk.checked = !!it.samplesTaken;
      const sampleAtInp = el('input', { type: 'datetime-local', value: it.samplesTakenAt ? it.samplesTakenAt.replace('Z', '').slice(0, 16) : '' });
      const notesInp = el('input', { placeholder: 'Notes', value: it.notes || '' });
      const rowStatus = el('span', { class: 'help' });
      const saveBtn = el('button', {
        type: 'button', class: 'secondary', onclick: async () => {
          try {
            const rid = await getRunId();
            const r = await api('PUT', '/production/' + rid + '/dilutions/' + it.id, {
              tank: tankInp.value.trim() || null,
              volumeInitialL: volInitInp.value.trim() === '' ? null : qcParseValue(volInitInp.value),
              waterRequiredL: waterInp.value.trim() === '' ? null : qcParseValue(waterInp.value),
              volumeFinalL: volFinalInp.value.trim() === '' ? null : qcParseValue(volFinalInp.value),
              sorbateRequiredKg: sorbInp.value.trim() === '' ? null : qcParseValue(sorbInp.value),
              benzoateRequiredKg: benzInp.value.trim() === '' ? null : qcParseValue(benzInp.value),
              citricKg: citricInp.value.trim() === '' ? null : qcParseValue(citricInp.value),
              preservativesAdded: presAddedChk.checked, preservativesAddedAt: presAtInp.value || null,
              samplesTaken: sampleChk.checked, samplesTakenAt: sampleAtInp.value || null,
              notes: notesInp.value.trim() || null
            });
            items = r.dilutions; rowStatus.textContent = 'Saved.';
          } catch (e) { rowStatus.textContent = e.message; }
        }
      }, 'Save');
      const delBtn = el('button', {
        type: 'button', class: 'danger', onclick: async () => {
          if (!confirm('Remove this tank entry?')) return;
          const rid = await getRunId();
          const r = await api('DELETE', '/production/' + rid + '/dilutions/' + it.id);
          items = r.dilutions; draw();
        }
      }, 'Remove');
      listHost.append(el('div', { class: 'repeat-item' },
        el('div', { class: 'form-row' }, field('Tank', tankInp), field('Volume initial (L)', volInitInp)),
        el('div', { class: 'form-row' }, field('Water required (L)', waterInp), field('Volume final (L)', volFinalInp)),
        el('div', { class: 'form-row' }, field('Sorbate required (kg)', sorbInp), field('Benzoate required (kg)', benzInp)),
        field('Citric acid (kg)', citricInp),
        el('div', { class: 'form-row' },
          field('Preservatives added', el('label', { style: 'display:flex;align-items:center;gap:6px' }, presAddedChk, 'Yes')),
          field('Added at', presAtInp)),
        el('div', { class: 'form-row' },
          field('Samples taken', el('label', { style: 'display:flex;align-items:center;gap:6px' }, sampleChk, 'Yes')),
          field('Taken at', sampleAtInp)),
        field('Notes', notesInp),
        el('div', { style: 'display:flex;gap:10px;align-items:center;margin-top:6px' }, saveBtn, delBtn, rowStatus)));
    });
  }
  draw();
  return el('div', {}, listHost, status);
}

// Step 1 of creating a run: Initiation only. Every field but Notes is
// required — submitting reserves the run's permanent PR-... code (via the
// same draft-creation endpoint used for "Save & close" later) and hands off
// to openRun() for everything else, which only becomes reachable once a run
// actually exists.
async function openNewRun() {
  const skus = State.ref.skus.filter(s => s.active);
  const skuSel = skuGroupedSelect(skus, NEW_RUN_DEFAULT_SKU, () => renderSpecPanel(), 'nr_sku');
  const specPanel = el('div', { class: 'summary-line' });
  function renderSpecPanel() {
    const s = skus.find(x => x.code === skuSel.value);
    specPanel.innerHTML = '';
    if (!s) { specPanel.append(el('span', { class: 'muted' }, 'Select a SKU to see its spec.')); return; }
    specPanel.append(
      sl('Species', (s.species || []).map(speciesName).join(' & ') || '—'),
      sl('Target TDS', s.tdsTarget != null ? s.tdsTarget + '%' : '—'),
      sl('Target pH', s.phTarget ?? '—'),
      sl('Ksorbate (w/v)', s.ksorbateTarget != null ? (s.ksorbateTarget * 100).toFixed(2) + '%' : '—'),
      sl('Nabenzoate (w/v)', s.nabenzoateTarget != null ? (s.nabenzoateTarget * 100).toFixed(2) + '%' : '—'));
  }
  renderSpecPanel();
  const dateInp = el('input', { type: 'date', id: 'nr_date', value: todayStr() });
  const locSel = productionLocationSelect('nr_loc');
  const operatorsSelect = buildOperatorsSelect('');
  const body = el('div', {},
    el('div', { class: 'form-row' },
      field(reqLabel('Product SKU'), skuSel),
      field(reqLabel('Run date'), dateInp)),
    specPanel,
    el('div', { class: 'form-row', style: 'margin-top:8px' },
      field(reqLabel('Production Location'), locSel),
      field(reqLabel('Operators'), operatorsSelect.el)),
    field('Notes', el('textarea', { id: 'nr_notes', rows: '2', placeholder: 'Optional batch notes' })),
    el('div', { class: 'help req-legend' }, el('span', { class: 'req-star' }, '*'), ' Required.'),
    el('div', { class: 'help' },
      'Feedstock, process stages and packaging open up once the run is created and a run code is assigned.'));
  modal('New production run', body, async () => {
    if (!skuSel.value) throw new Error('Choose a product SKU.');
    if (!dateInp.value) throw new Error('Enter a run date.');
    if (!locSel.value) throw new Error('Choose a production location.');
    if (!operatorsSelect.value.trim()) throw new Error('Select at least one operator.');
    const r = await api('POST', '/production/drafts', {
      sku: skuSel.value, runDate: dateInp.value, location: locSel.value,
      operators: operatorsSelect.value, notes: body.querySelector('#nr_notes').value,
      toteIds: [], packages: [], feedstockDetails: {}
    });
    toast('Run ' + r.run.processingLot + ' created.');
    openRun(r.run, { fresh: true });
  }, 'Create run');
}
// Administrators only, while the setting "Historical run entry" is on: a run that already happened, entered with its ORIGINAL processing lot and run date.
async function openHistoricalRun() {
  const skus = State.ref.skus.filter(s => s.active);
  const lot = el('input', { placeholder: 'e.g. PR-20260506-012' });
  const skuSel = skuGroupedSelect(skus, NEW_RUN_DEFAULT_SKU);
  const dateInp = el('input', { type: 'date', max: todayStr() });
  const locSel = productionLocationSelect('hr_loc');
  const operatorsSelect = buildOperatorsSelect('');
  const inv = selectFrom('', [['count', 'Count it: deduct stock and assign manufacturer lots as of the run date'], ['skip', 'Leave inventory alone: no stock or lot effect']]);
  const rel = selectFrom('', [['review', 'Normal review and Quality release (needs lab results for the gate)'], ['grandfather', 'Grandfathered: released as entered, no review or Quality sign-off']]);
  const body = el('div', {},
    el('div', { class: 'help', style: 'margin-bottom:8px' }, 'Enter a run that already happened. It keeps the lot number and date you type, and its log does not have to be complete. Enter runs from oldest to newest.'),
    el('div', { class: 'form-row' }, field(reqLabel('Original processing lot'), lot), field(reqLabel('Run date'), dateInp)),
    el('div', { class: 'form-row' }, field(reqLabel('Product SKU'), skuSel), field('Production location', locSel)),
    field('Operators', operatorsSelect.el),
    field('Inventory', inv),
    el('div', { class: 'help', style: 'margin-top:-6px' }, 'Count it only if you have entered the deliveries (with their received dates) this run used; otherwise leave inventory alone so today’s counts are not distorted.'),
    field('Release', rel),
    el('div', { class: 'help', style: 'margin-top:-6px' }, 'Grandfathering skips the release gate and is recorded in the audit trail. Use it only for product that was already released and sold.'),
    field('Notes', el('textarea', { id: 'hr_notes', rows: '2', placeholder: 'Optional' })));
  modal('New historical run', body, async () => {
    if (!lot.value.trim()) throw new Error('Enter the original processing lot.');
    if (!dateInp.value) throw new Error('Enter the run date.');
    if (!skuSel.value) throw new Error('Choose a product SKU.');
    const r = await api('POST', '/production/drafts', {
      sku: skuSel.value, runDate: dateInp.value, location: locSel.value || '', operators: operatorsSelect.value, notes: body.querySelector('#hr_notes').value,
      toteIds: [], packages: [], feedstockDetails: {},
      historical: { processingLot: lot.value.trim(), deductInventory: inv.value === 'count', release: rel.value }
    });
    toast('Historical run ' + r.run.processingLot + ' created.');
    openRun(r.run, { fresh: true });
  }, 'Create run');
}
async function openRun(draftSummary, opts) {
  // `fresh` is only true right after openNewRun() just created this draft --
  // that's the one case that keeps its current default-open Feedstock
  // section; resuming an existing draft (or reopening any other production
  // log) always starts with every section collapsed.
  const fresh = !!(opts && opts.fresh);
  // Re-fetch a resumed draft in full (list snapshots omit stage/solids/dilution detail).
  const draft = (draftSummary && draftSummary.id) ? (await api('GET', '/production/drafts/' + draftSummary.id)).run : draftSummary;
  if (draft && draft.id && !(await presenceEnter('run:' + draft.id, 'run ' + (draft.processingLot || draft.id)))) return;
  const totes = (await api('GET', '/totes?status=in_stock'
    + (draft && draft.id ? '&includeRunId=' + draft.id : ''))).totes;
  const skus = State.ref.skus.filter(s => s.active);
  const skuSel = skuGroupedSelect(skus, draft && draft.sku,
    () => { filterTotes(); renderSpecPanel(); pasteurizationSection.refresh(); dilutionSummary.refresh(); }, 'r_sku');
  if (draft && draft.sku) skuSel.value = draft.sku;
  const specPanel = el('div', { class: 'summary-line' });
  function renderSpecPanel() {
    const s = skus.find(x => x.code === skuSel.value);
    specPanel.innerHTML = '';
    if (!s) { specPanel.append(el('span', { class: 'muted' }, 'Select a SKU to see its spec.')); return; }
    specPanel.append(
      sl('Species', (s.species || []).map(speciesName).join(' & ') || '—'),
      sl('Target TDS', s.tdsTarget != null ? s.tdsTarget + '%' : '—'),
      sl('Target pH', s.phTarget ?? '—'),
      sl('Ksorbate (w/v)', s.ksorbateTarget != null ? (s.ksorbateTarget * 100).toFixed(2) + '%' : '—'),
      sl('Nabenzoate (w/v)', s.nabenzoateTarget != null ? (s.nabenzoateTarget * 100).toFixed(2) + '%' : '—'));
  }
  const generalFilterInp = el('input', { placeholder: 'Filter by lot, year, site, or location…' });
  generalFilterInp.addEventListener('input', () => filterTotes());
  const stabFilterSel = el('select', {}, ...['Citric acid', 'Fresh', ''].map(v =>
    el('option', { value: v }, v || 'All')));
  stabFilterSel.value = 'Citric acid';
  stabFilterSel.addEventListener('change', () => filterTotes());
  const pickFilters = { site: '', location: '', grade: '' };
  const pickHost = el('div', { class: 'tote-pick' });
  // KW-117: what the site metals records say about the totes chosen so far (asked again whenever the choice changes; the sample table redraws, its metals sample may become optional)
  const siteMetals = { view: null, redraw: null, gen: 0 }, siteMetalsHost = el('div', {});
  async function refreshSiteMetals(ids) {
    const gen = ++siteMetals.gen;
    let view = null;
    try { view = ids.length ? await api('GET', '/site-metals/check?toteIds=' + ids.join(',')) : null; } catch (e) { return; }
    if (gen !== siteMetals.gen) return;
    siteMetals.view = view; siteMetalsHost.innerHTML = '';
    const banner = siteMetalsBanner(view); if (banner) siteMetalsHost.append(banner);
    if (siteMetals.redraw) siteMetals.redraw();
  }
  const summary = el('div', { class: 'summary-line' });
  let pickFilteredCount = 0;
  const feedstockHost = el('div', {});
  let selected = new Set(draft?.toteIds || []);
  let draftId = draft ? draft.id : null;
  let feedstockState = Object.assign({}, draft?.feedstockDetails || {});
  const operatorsSelect = buildOperatorsSelect(draft?.operators || '');

  // ---- Draft autosave (KW-101) ----
  // The run header, the tote selection and every tote card's entries are remembered on the server a few seconds after the last change (and before a section is saved,
  // when the window closes, when the tab is hidden and when the idle timeout signs the person out), so a time-out or a dead tablet no longer loses what was typed.
  // It only REMEMBERS: totes are locked to the run, rejected and logged by the tote card's own Save, Save & close and Finalize, never by the autosave.
  // It starts once the draft exists (the first section Save or Save & close): a brand-new run is not created behind the person's back.
  const AUTOSAVE_DELAY_MS = 3000;
  const autosaveNote = el('div', { class: 'help autosave-note', role: 'status' });
  let autosaveTimer = null, autosaveBusy = null, lastSavedJson = null, feedstockBuilding = false;
  function setAutosaveNote(text, bad) { autosaveNote.textContent = text; autosaveNote.classList.toggle('bad', !!bad); }
  function scheduleAutosave() {
    if (!draftId || !mayChange()) return;
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => autosaveNow({ interactive: true }), AUTOSAVE_DELAY_MS);
  }
  // Resolves true (saved, or nothing changed), false (could not be saved: shown in the note) or 'expired' (the session ended; with `interactive` the person is
  // offered a sign-in first and the save is tried again).
  async function autosaveNow(o) {
    o = o || {};
    clearTimeout(autosaveTimer); autosaveTimer = null;
    if (!draftId || !mayChange()) return true;
    while (autosaveBusy) { try { await autosaveBusy; } catch (e) { /* its own caller reports it */ } }
    const payload = buildPayload(), json = JSON.stringify(payload);
    if (json === lastSavedJson) return true;
    autosaveBusy = (async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await api('PUT', '/production/drafts/' + draftId + '/autosave', payload, { keepSession: true });
          lastSavedJson = json; setAutosaveNote('Draft saved ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + '.', false);
          return true;
        } catch (e) {
          if (e.code === 'session_expired') {
            setAutosaveNote('Not saved: you were signed out. Sign in to keep what you entered.', true);
            if (o.interactive && attempt === 0 && await reSignIn()) continue;
            return 'expired';
          }
          setAutosaveNote('Not saved: ' + e.message, true);
          return false;
        }
      }
      return 'expired';
    })();
    try { return await autosaveBusy; } finally { autosaveBusy = null; }
  }

  // A section that needs a real run id (photos, stages, repeatable lists) calls
  // this first — for a brand-new run it silently saves a draft to get one.
  // Once the draft exists every such call first saves the header and feedstock entries too (a section's own Save never did).
  async function ensureRunId() {
    if (draftId) {
      if ((await autosaveNow({ interactive: true })) === 'expired') throw new Error('You were signed out, so this could not be saved. Sign in again.');
      return draftId;
    }
    await saveDraft(true);
    return draftId;
  }

  // FieldKelp-style SKUs map to more than one species (e.g. FieldKelp covers
  // both Sugar Kelp and Giant Kelp) via fg_sku_species, so this can return
  // several codes -- the picker then matches a tote on any of them.
  function speciesOfSku() { const s = skus.find(x => x.code === skuSel.value); return s ? s.species : []; }
  function filterTotes() {
    const sp = speciesOfSku();
    const q = generalFilterInp.value.toLowerCase();
    // A tote already selected for this run always shows (even mid-run as
    // WIP, so it can still be unselected right up until the run finishes) —
    // otherwise it's an ordinary in-stock candidate that has to pass the
    // active filters, and any tote already WIP for some *other* run is never
    // offered here at all, same as one on hold (KW-108: hold is the status, not a location).
    const rows = totes.filter(t => {
      if (selected.has(t.id)) return true;
      if (!mayChange()) return false;                    // KW-115: a reader sees the totes on the run, not the ones that could be added
      if (t.status === 'hold') return false;
      if (t.status === 'wip') return false;
      return (!sp.length || sp.includes(t.species)) &&
        (!stabFilterSel.value || (t.stabilizationMethod || '') === stabFilterSel.value) &&
        (!q || (t.lot + ' ' + yearSite(t) + ' ' + (t.location || '')).toLowerCase().includes(q)) &&
        (!pickFilters.site || siteName(t.site) === pickFilters.site) &&
        (!pickFilters.grade || (t.grade || '') === pickFilters.grade) &&
        (!pickFilters.location || (t.location || '') === pickFilters.location);
    });
    pickFilteredCount = rows.length;
    pickHost.innerHTML = '';
    const headRow = el('tr', {}, el('th', { class: 'checkcol' }, ''), el('th', {}, 'Lot'), el('th', {}, 'Site'),
      el('th', { class: 'num' }, 'Avg harvest kg'), el('th', {}, 'pH'), el('th', {}, 'Grade'), el('th', {}, 'Location'));
    const siteOpts = siteFilterNames(totes.map(t => t.site));
    const gradeOpts = [...new Set(totes.map(t => t.grade).filter(Boolean))].sort();
    const gradeFilterSel = el('select', {}, el('option', { value: '' }, 'All'), ...gradeOpts.map(o => el('option', { value: o }, o)));
    gradeFilterSel.value = pickFilters.grade;
    gradeFilterSel.addEventListener('change', () => { pickFilters.grade = gradeFilterSel.value; filterTotes(); });
    const locOpts = State.ref.locations || [];
    const siteFilterSel = el('select', {}, el('option', { value: '' }, 'All'), ...siteOpts.map(o => el('option', { value: o }, o)));
    siteFilterSel.value = pickFilters.site;
    siteFilterSel.addEventListener('change', () => { pickFilters.site = siteFilterSel.value; filterTotes(); });
    const locFilterSel = el('select', {}, el('option', { value: '' }, 'All'), ...locOpts.map(o => el('option', { value: o }, o)));
    locFilterSel.value = pickFilters.location;
    locFilterSel.addEventListener('change', () => { pickFilters.location = locFilterSel.value; filterTotes(); });
    // Leading empty cell matches the checkbox column in headRow, so each
    // filter input lines up under its own column instead of the one to its right.
    const filterRow = el('tr', { class: 'filter-row' }, el('th', {}, ''),
      el('th', {}, ''), el('th', {}, siteFilterSel),
      el('th', {}, ''), el('th', {}, ''), el('th', {}, gradeFilterSel), el('th', {}, locFilterSel));
    const tbl = el('table', {}, el('thead', {}, headRow, filterRow));
    const tb = el('tbody', {});
    for (const t of rows) {
      const cb = el('input', {
        type: 'checkbox', onchange: async () => {
          if (cb.checked) { selected.add(t.id); recompute(); renderFeedstockCards(); return; }
          // Unselecting a tote already locked in as WIP releases it back to
          // stock (for this or any other run) instead of just forgetting it
          // locally -- otherwise it'd stay tied up until the run finishes.
          selected.delete(t.id);
          if (t.status === 'wip') {
            try {
              const rid = await ensureRunId();
              await api('DELETE', '/production/' + rid + '/feedstock/' + t.id);
              const idx = totes.findIndex(x => x.id === t.id);
              if (idx !== -1) totes[idx] = Object.assign({}, totes[idx], { status: 'in_stock' });
              delete feedstockState[t.id];
              toast(t.lot + ' removed from this run — back in stock.');
            } catch (e) {
              selected.add(t.id);
              toast(e.message, true);
            }
          }
          filterTotes();
          renderFeedstockCards();
        }
      });
      cb.checked = selected.has(t.id);
      // (KW-103) a tote with no average harvest weight cannot be added to a run until it is recorded in Feedstock Inventory; one already in this run (a draft from before the rule) and
      // a historical run are not held to it
      const noWeight = !(t.avgWeightKg > 0) && !selected.has(t.id) && t.status !== 'wip' && !(draft && draft.historical);
      if (noWeight) { cb.disabled = true; cb.title = 'No average harvest weight is recorded for this tote. Record it in Feedstock Inventory (select the tote, Set values for selected) before adding it to a run.'; }
      tb.append(el('tr', noWeight ? { class: 'no-harvest-weight', title: cb.title } : {}, el('td', { class: 'checkcol' }, cb), el('td', { class: 'mono' }, t.lot), el('td', {}, yearSite(t)),
        el('td', { class: 'num' }, noWeight ? el('span', { class: 'muted' }, 'not recorded') : fmt(t.avgWeightKg, 1)), el('td', {}, t.ph ?? '—'), el('td', {}, gradeBadge(t)), el('td', {}, t.location || '—')));
    }
    if (!rows.length) tb.append(el('tr', {}, el('td', { colspan: 7, class: 'empty' }, 'No in-stock totes match these filters.')));
    tbl.append(tb); pickHost.append(tbl); recompute();
  }
  function recompute() {
    const chosen = totes.filter(t => selected.has(t.id));
    const inputKg = chosen.reduce((a, b) => a + (b.avgWeightKg || 0), 0);
    summary.innerHTML = '';
    summary.append(sl('Totes', chosen.length), sl('Input', fmt(inputKg, 1) + ' kg'),
      sl('Totes remaining', Math.max(0, pickFilteredCount - selected.size)));
  }
  // Rebuilt only when tote selection changes (not on every keystroke elsewhere
  // in the modal) so in-progress typing inside a tote's card is never wiped.
  let feedstockRenderGen = 0;
  const cardEls = {};                                  // tote id -> its card element (KW-102: told the ids of the run's photo copies once the server has made them)
  // The server copies a tote's pictures into the run when the card's entries are locked in (the card's Save, Save & close, Finalize) and answers with the ids of the copies.
  function applyPhotoIds(toteId, ids) {
    const st = feedstockState[toteId];
    if (!ids || !st) return;
    for (const [slotKey, fromKey] of [['surfacePhotoId', 'surfacePhotoFrom'], ['striationPhotoId', 'striationPhotoFrom']]) {
      if (ids[slotKey]) { st[slotKey] = ids[slotKey]; st[fromKey] = null; } else if (st[fromKey]) st[fromKey] = null;
    }
    if (cardEls[toteId] && cardEls[toteId].kwApplyPhotos) cardEls[toteId].kwApplyPhotos(ids);
    scheduleAutosave();                                // the draft remembers the run's photo ids instead of the source markers
  }
  async function renderFeedstockCards() {
    const gen = ++feedstockRenderGen;
    const chosen = totes.filter(t => selected.has(t.id));
    if (!(draft && draft.historical)) refreshSiteMetals(chosen.map(t => t.id));
    // A tote with no in-memory characterization yet this session (never
    // edited/saved here) is pre-filled from its most recently captured
    // values, if any, so re-selecting an already-characterized tote doesn't
    // start every field blank. (KW-102: forRun = no weight / density, and the tote's pictures offered as sources.)
    const needsPrefill = chosen.filter(t => !feedstockState[t.id]);
    if (needsPrefill.length) {
      const fetched = await Promise.all(needsPrefill.map(t =>
        api('GET', '/totes/' + t.id + '/ph?forRun=1').catch(() => null)));
      if (gen !== feedstockRenderGen) return; // a newer render started meanwhile
      needsPrefill.forEach((t, i) => {
        const r = fetched[i];
        if (r && r.latestCharacterization && !feedstockState[t.id]) {
          feedstockState[t.id] = r.latestCharacterization;
          // remember which pictures were offered, so one the person drops is not offered again (below)
          if (r.latestCharacterization.surfacePhotoFrom) feedstockState[t.id].surfacePhotoSeen = r.latestCharacterization.surfacePhotoFrom;
          if (r.latestCharacterization.striationPhotoFrom) feedstockState[t.id].striationPhotoSeen = r.latestCharacterization.striationPhotoFrom;
        }
      });
    }
    // (KW-102) A tote that is already on the run (an earlier visit, a saved draft) is asked again for its pictures when a slot has none: one uploaded in Feedstock Inventory AFTER the tote
    // was added shows up. A picture is offered once: what the card last offered is remembered (…Seen), so a picture the person removed from the run is not put back, while a NEWER one is.
    const recheck = chosen.filter(t => feedstockState[t.id] && !needsPrefill.includes(t) && (!feedstockState[t.id].surfacePhotoId || !feedstockState[t.id].striationPhotoId));
    if (recheck.length) {
      const looked = await Promise.all(recheck.map(t => api('GET', '/totes/' + t.id + '/ph?forRun=1').catch(() => null)));
      if (gen !== feedstockRenderGen) return;
      recheck.forEach((t, i) => {
        const cur = looked[i] && looked[i].latestCharacterization, st = feedstockState[t.id];
        if (!cur || !st) return;
        for (const [slotKey, fromKey, seenKey] of [['surfacePhotoId', 'surfacePhotoFrom', 'surfacePhotoSeen'], ['striationPhotoId', 'striationPhotoFrom', 'striationPhotoSeen']]) {
          if (!st[slotKey] && cur[fromKey] && cur[fromKey] !== st[seenKey]) { st[fromKey] = cur[fromKey]; st[seenKey] = cur[fromKey]; }
        }
      });
    }
    if (gen !== feedstockRenderGen) return;
    feedstockHost.innerHTML = '';
    if (!chosen.length) { feedstockHost.append(el('div', { class: 'help' }, 'Select totes above to characterize the feedstock.')); return; }
    feedstockBuilding = true;                    // a card reports its starting values while it is built: that is not a change to save
    for (const t of chosen) {
      const card = buildFeedstockCard({
        sopSpot: 'production.feedstock.characterization',
        markRequired: true,
        label: t.lot + (t.site ? '  ·  ' + yearSite(t) : ''),
        // (KW-103) the run's Average harvest weight starts from the tote's recorded average
        initial: feedstockState[t.id] && feedstockState[t.id].avgHarvestWeightKg != null ? feedstockState[t.id]
          : Object.assign({}, feedstockState[t.id], t.avgWeightKg > 0 ? { avgHarvestWeightKg: t.avgWeightKg } : {}),
        showAvgHarvest: true,
        mode: 'draft',
        commitToRun: true,                           // KW-104
        fromUrl: marker => photoSourceUrl(t.id, marker),
        onChange: vals => { feedstockState[t.id] = vals; if (!feedstockBuilding) scheduleAutosave(); },
        // Locks this tote's characterization in immediately instead of only
        // bundling it into the next draft save/finalize, and updates its
        // Feedstock Inventory record the same way either way. An accepted
        // tote moves to WIP -- tied up in this run (never selectable in any
        // other run's pick table) until the run is finalized (-> Consumed)
        // or discarded (-> back to In stock). A rejected tote is pulled out
        // of the run right away instead: it drops out of both the picker and
        // this list, and everything captured for it (plus any photos) lands
        // in the tote's own Feedstock Stability log, since it won't have a
        // run_inputs row to carry that data once it's gone.
        onSave: async vals => {
          feedstockState[t.id] = vals;
          const rid = await ensureRunId();
          const r = await api('POST', '/production/' + rid + '/feedstock/' + t.id + '/save', vals);
          const idx = totes.findIndex(x => x.id === t.id);
          if (r.rejected) {
            selected.delete(t.id);
            delete feedstockState[t.id];
            if (idx !== -1) totes[idx] = Object.assign({}, totes[idx], { status: 'hold' });
            toast(t.lot + ' rejected — put on hold and removed from this run.');
            filterTotes();
            renderFeedstockCards();
          } else {
            // Just hide this tote's now-stale picker row -- other cards'
            // in-progress edits shouldn't be disturbed by this save.
            if (idx !== -1) totes[idx] = Object.assign({}, totes[idx], { status: 'wip' });
            applyPhotoIds(t.id, r.photoIds);               // (KW-102) the run's own copies of the tote's pictures
            filterTotes();
            return { message: 'Tote ' + t.lot + ' is now WIP and locked to this run.' };
          }
        },
        uploadPhoto: async (slot, file, b64, replaces) => {
          const rid = await ensureRunId();
          const r = await api('POST', '/production/' + rid + '/feedstock-photo',
            { slot, filename: file.name, contentType: file.type || 'image/jpeg', dataB64: b64, replaces: replaces || null });
          return r.attachmentId;
        },
        removePhoto: async (slot, attId) => { const rid = await ensureRunId(); await api('DELETE', '/production/' + rid + '/feedstock-photo/' + attId); },
        photoUrl: attId => attDownloadUrl(draftId, attId, false)
      });
      cardEls[t.id] = card;
      feedstockHost.append(card);
    }
    feedstockBuilding = false;
  }

  const stages = draft?.stages || {};
  let separationSectionRef;                       // KW-104: Extraction / Homogenization tell Separation to pre-fill its Filtrate characterization
  const homogenizationSection =
    buildHomogenizationSection(ensureRunId, stages.homogenization, draft?.samplePoints || [], draft?.processingLot, () => { separationSectionRef?.kwPrefill(); extractionSection?.kwRelink(); });
  // Extraction's Save needs to tell Pasteurization to refresh its mirrored
  // TDS display right away -- pasteurizationSection doesn't exist yet at
  // this point, so the callback looks it up lazily (it's only actually
  // invoked later, after Save is clicked, by which time it's assigned below).
  let pasteurizationSectionRef;
  const extractionSection = buildExtractionSection(ensureRunId, stages.extraction, () => separationSectionRef?.kwPrefill(), () => homogenizationSection.kwQc());
  const separationSection =
    buildSeparationSection(ensureRunId, stages.separation, draft?.samplePoints || [], draft?.processingLot,
      () => pasteurizationSectionRef?.refreshTds(), true, () => separationQcSource(extractionSection, homogenizationSection));
  separationSectionRef = separationSection;
  // TDS/pH/Ksorbate targets follow the currently-selected SKU (which can
  // still change in this draft), so they're refreshed alongside the spec
  // panel below.
  const pasteurizationSection = buildPasteurizationSection(
    ensureRunId, stages.pasteurization, draft?.samplePoints || [], draft?.processingLot,
    () => skus.find(x => x.code === skuSel.value)?.tdsTarget,
    () => separationTds(stages));
  pasteurizationSectionRef = pasteurizationSection;
  const dilutionSummary = buildDilutionAndPreservativesBox(
    ensureRunId, stages.dilution,
    () => skus.find(x => x.code === skuSel.value)?.phTarget,
    () => skus.find(x => x.code === skuSel.value)?.ksorbateTarget,
    () => pasteurizationSection.getPlan(),
    () => skus.find(x => x.code === skuSel.value)?.nabenzoateTarget, draft && draft.id);
  pasteurizationSection.onPlanChange(() => dilutionSummary.refresh());
  dilutionSummary.reagentWatch.organicProduct = () => { const s = skus.find(x => x.code === skuSel.value); return !!(s && isOrganicSku(s)); };         // KW-46
  skuSel.addEventListener('change', () => dilutionSummary.reagentWatch.refreshProduct());
  dilutionSummary.refresh();
  const dilutionPasses = buildDilutionPassesSection(draft?.dilutionPasses || [], ensureRunId, {
    reagentWatch: dilutionSummary.reagentWatch,
    getTdsConc: () => separationTds(stages), getTdsTarget: () => skus.find(x => x.code === skuSel.value)?.tdsTarget,
    ensureSaved: async () => {
      const b = pasteurizationSection.box.querySelector('button.section-save');
      b.click(); for (let i = 0; i < 100 && b.disabled; i++) await new Promise(r => setTimeout(r, 50));
      const msg = b.nextElementSibling ? b.nextElementSibling.textContent.trim() : '';
      if (msg && msg !== 'Saved.') throw new Error(msg);
    },
    getStock: () => dilutionSummary.getStock(), getPass1Remaining: () => dilutionSummary.getRemaining(),
    getTargetPh: () => skus.find(x => x.code === skuSel.value)?.phTarget });
  dilutionSummary.onChange(() => dilutionPasses.refresh());
  const dilutionsSection = buildDilutionsSection(draft?.dilutions || [], ensureRunId);
  const packagingEntriesSection = buildPackagingEntriesSection(draft?.packagingEntries || [], ensureRunId);
  const notesSection = buildNotesSection(ensureRunId, mayChange());
  const packagingPackagedInp = el('input', { type: 'datetime-local', value: stages.packaging?.packagedAt || '' });
  // QC Check + Sample Point ("LKE characterization") moved to the bottom of
  // Dilution & Preservation -- still packaging-stage columns/endpoints under
  // the hood (unchanged), just relocated in the UI, so they get their own
  // Save action separate from packagedAt's.
  const packagingQcCheck = buildQualityCheckBox('LKE characterization', stages.packaging || {}, { omitSlurrySolids: true, showOdour: true, showOrp: true, reqStage: 'packaging', spot: 'production.dilution.qc_check' });
  const packagingSampleCollectedInp = el('input', { type: 'datetime-local',
    value: stages.packaging?.sampleCollectedAt ? stages.packaging.sampleCollectedAt.replace('Z', '').slice(0, 16) : '' });
  const packagingSamplePointBox = el('div', { class: 'qc-check-box theme-sample', 'data-sop-spot': 'production.dilution.sample_point' },
    el('div', { class: 'qc-check-title' }, 'Sample Point'),
    el('div', { class: 'qc-check-subtitle' }, 'LKE characterization'),
    rfield('packaging', 'sampleCollectedAt', 'Collection date and time', packagingSampleCollectedInp),
    buildSamplePointsSection(draft?.samplePoints || [], ensureRunId, draft?.processingLot,
      () => packagingSampleCollectedInp.value, 'packaging', siteMetals));
  const packagingQcStatus = el('span', { class: 'help' });
  const packagingQcSaveBtn = el('button', {
    type: 'button', class: 'secondary section-save', onclick: async () => {
      packagingQcStatus.textContent = ''; packagingQcSaveBtn.disabled = true;
      try {
        await dilutionSummary.save();
        const rid = await ensureRunId();
        await api('PUT', '/production/' + rid + '/stages/packaging', {
          ...packagingQcCheck.getPayload(),
          sampleCollectedAt: packagingSampleCollectedInp.value || null,
        });
        packagingQcStatus.textContent = 'Saved.';
      } catch (e) { packagingQcStatus.textContent = e.message; }
      packagingQcSaveBtn.disabled = false;
    }
  }, 'Save');
  const packagingStatus = el('span', { class: 'help' });
  const packagingSaveBtn = el('button', {
    type: 'button', class: 'secondary section-save', onclick: async () => {
      packagingStatus.textContent = ''; packagingSaveBtn.disabled = true;
      try {
        const rid = await ensureRunId();
        await api('PUT', '/production/' + rid + '/stages/packaging', {
          packagedAt: packagingPackagedInp.value || null,
        });
        packagingStatus.textContent = 'Saved.';
      } catch (e) { packagingStatus.textContent = e.message; }
      packagingSaveBtn.disabled = false;
    }
  }, 'Save');

  // Section progress (chips + overall meter) at the top of the log; refreshed from
  // the server after saves so the chips only turn green once a section's required
  // fields are all saved.
  const sampleSummary = buildSampleSummaryCard(draft?.samplePoints);
  const progressHost = el('div', {});
  function drawProgress(prog) { progressHost.innerHTML = ''; const p = stageProgress({ progress: prog }, { onSelect: key => jumpToSection(body, key) }); if (p) progressHost.append(p); }
  drawProgress(draft?.progress);
  let progressTimer = null;
  async function refreshProgress() {
    if (!draftId) return;
    try { drawProgress((await api('GET', '/production/' + draftId + '/progress')).progress); } catch (e) { /* non-critical */ }
    sampleSummary.refresh(draftId);
  }
  const body = el('div', {},
    draft ? el('div', { class: 'summary-line', style: 'margin-bottom:10px' },
      sl('Run code', mono(draft.processingLot)), sl('SKU', skuName(draft.sku))) : null,
    progressHost, autosaveNote, reqLegend(),
    el('details', { class: 'accordion', 'data-sop-spot': 'production.initiation' }, el('summary', {}, 'Initiation'),
      el('div', { class: 'accordion-body' },
        el('div', { class: 'form-row' },
          field(reqLabel('Product SKU'), skuSel),
          field(reqLabel('Run date'), el('input', { type: 'date', id: 'r_date', value: draft?.runDate || todayStr() }))),
        specPanel,
        el('div', { class: 'form-row', style: 'margin-top:8px' },
          field(reqLabel('Production Location'), productionLocationSelect('r_loc', draft?.location)),
          field(reqLabel('Operators'), operatorsSelect.el)),
        field('Notes', el('textarea', { id: 'r_notes', rows: '2', placeholder: 'Optional batch notes' }, draft?.notes || '')))),
    el('details', { class: 'accordion', 'data-sop-spot': 'production.feedstock', ...(fresh ? { open: '' } : {}) }, el('summary', {}, 'Feedstock'),
      el('div', { class: 'accordion-body' },
        ...(mayChange() ? [field('Filter totes', generalFilterInp),
        field('Stabilization method', stabFilterSel),
        el('div', { class: 'help' }, reqLabel('Select at least one tote'))] : []), pickHost, summary, siteMetalsHost,
        el('h4', { style: 'margin:14px 0 4px;font-size:13px' }, 'Feedstock characterization'), feedstockHost)),
    homogenizationSection, extractionSection, separationSection,
    pasteurizationSection.box,
    el('details', { class: 'accordion', 'data-sop-spot': 'production.dilution' }, el('summary', {}, 'Dilution & Preservation'),
      el('div', { class: 'accordion-body' },
        dilutionSummary.box, dilutionPasses.box, dilutionsSection,
        packagingQcCheck.box,
        packagingSamplePointBox,
        el('div', { style: 'margin-top:6px' }, packagingQcSaveBtn, packagingQcStatus))),
    el('details', { class: 'accordion', 'data-sop-spot': 'production.packaging' }, el('summary', {}, 'Packaging'),
      el('div', { class: 'accordion-body' },
        rfield('packaging', 'packagedAt', 'Packaging date and time', packagingPackagedInp),
        packagingEntriesSection.box,
        el('div', { style: 'margin-top:6px' }, packagingSaveBtn, packagingStatus))),
    notesSection.box,
    sampleSummary.box,
    mayChange() && el('div', { class: 'sign-box loss-finish-box' }, el('h4', {}, 'Finish this run as a loss'),
      el('div', { class: 'help' }, 'Use this when the run produced no product (for example the feedstock was lost). Nothing is packaged and the other required fields are not needed; the run is closed against a loss report and Quality decides on it there. '
        + 'To finish the run normally, use “Finalize run” below.'),
      el('div', { style: 'margin-top:8px' }, el('button', { type: 'button', class: 'danger', onclick: () => finishAsLoss() }, 'Finish this run as a loss…'))));
  notesSection.attach(body);
  filterTotes();
  renderFeedstockCards();
  renderSpecPanel();
  ['click', 'change'].forEach(ev => body.addEventListener(ev, () => {
    clearTimeout(progressTimer); progressTimer = setTimeout(refreshProgress, 1200);
  }));
  // Any edit in the run window (header, tote ticks, tote cards) checks, a few seconds later, whether the header / feedstock entries differ from what was last saved.
  ['input', 'change', 'click'].forEach(ev => body.addEventListener(ev, scheduleAutosave));
  if (!mayChange()) autosaveNote.replaceWith(viewOnlyBanner('This run is still in progress.'));
  else if (draftId) { setAutosaveNote('Entries in this run are saved automatically as you work.', false); lastSavedJson = JSON.stringify(buildPayload()); }     // (what was loaded is what is stored)
  // A hidden tab (a tablet put to sleep, another app in front) and a window that is closed save what is pending too; neither asks for a sign-in.
  const autosaveOnHide = () => {
    if (!body.isConnected) { document.removeEventListener('visibilitychange', autosaveOnHide); return; }
    if (document.hidden) autosaveNow({ interactive: false }).catch(() => {});
  };
  document.addEventListener('visibilitychange', autosaveOnHide);
  new MutationObserver((recs, obs) => {
    if (body.isConnected) return;
    obs.disconnect(); document.removeEventListener('visibilitychange', autosaveOnHide);
    autosaveNow({ interactive: false }).catch(() => {});
  }).observe(document.getElementById('modalRoot'), { childList: true });

  function buildPayload() {
    return {
      sku: skuSel.value, toteIds: [...selected],
      runDate: body.querySelector('#r_date').value, location: body.querySelector('#r_loc').value,
      operators: operatorsSelect.value,
      notes: body.querySelector('#r_notes').value,
      feedstockDetails: feedstockState
    };
  }
  async function saveDraft(silent) {
    const payload = buildPayload();
    const r = draftId
      ? await api('PUT', '/production/drafts/' + draftId, payload)
      : await api('POST', '/production/drafts', payload);
    draftId = r.run.id;
    for (const [tid, ids] of Object.entries(r.photoIds || {})) applyPhotoIds(+tid, ids);       // (KW-102) the run's own copies of the totes' pictures
    lastSavedJson = JSON.stringify(payload);       // (KW-101) the autosave has nothing more to send until something else changes
    if (!autosaveNote.textContent) setAutosaveNote('Entries in this run are saved automatically as you work.', false);
    // "Save & close" is the prominent, most-used save action, so it also
    // commits the Packaging table's net container changes (empty body --
    // this only triggers the commit side effect, leaving packagedAt/QC/
    // Sample Point fields untouched) rather than leaving that silently
    // stuck until someone finds the Packaging accordion's own Save button.
    await api('PUT', '/production/' + draftId + '/stages/packaging', {});
    // Every selected tote gets the same lock-in treatment here as the
    // characterization card's own Save button: accepted totes move to WIP
    // (so they drop out of every pick table until this run finishes or is
    // discarded), rejected ones are pulled out of the run and relocated.
    const rejectedIds = r.rejectedToteIds || [];
    if (rejectedIds.length) {
      rejectedIds.forEach(tid => {
        selected.delete(tid);
        delete feedstockState[tid];
        const idx = totes.findIndex(x => x.id === tid);
        if (idx !== -1) totes[idx] = Object.assign({}, totes[idx], { status: 'hold' });
      });
      toast(rejectedIds.length + ' tote' + (rejectedIds.length === 1 ? '' : 's') + ' rejected during save and put on hold.');
      renderFeedstockCards();
    }
    totes.forEach((t, idx) => {
      if (selected.has(t.id) && t.status !== 'wip' && !rejectedIds.includes(t.id)) {
        totes[idx] = Object.assign({}, t, { status: 'wip' });
      }
    });
    filterTotes();
    if (!silent) { toast('Progress saved — resume it anytime from “In progress”.'); render(); }
  }
  async function finalizeRun() {
    const payload = buildPayload();
    if (!payload.toteIds.length) throw new Error('Select at least one tote.');
    if (!packagingEntriesSection.hasEntries()) throw new Error('Enter at least one packaged output quantity in the Packaging table.');
    const organicBad = dilutionSummary.reagentWatch.organicConflicts();         // KW-46: an organic product that used a reagent not marked organic is finalized only on purpose
    if (organicBad.length && !confirm('This is an organic product, but these reagents are not marked Organic:\n\n' + organicBad.map(x => '• ' + x.reagent + ': ' + x.item).join('\n')
      + '\n\nFinalize anyway? The run is flagged for Quality in its review.')) throw new Error('Not finalized: choose organic-grade reagents, or confirm to finalize anyway.');
    // Required fields are checked server-side against what is saved, so first
    // save the run header + feedstock, then press every section's own Save
    // (so anything typed but not yet saved counts), and stop if one fails.
    await saveDraft(true);
    const failed = await pressSectionSaves(body);
    await refreshProgress();
    if (failed.length) throw new Error('A section could not be saved: ' + failed[0]);
    const r = draftId
      ? await api('POST', '/production/drafts/' + draftId + '/finalize', payload)
      : await api('POST', '/production', payload);
    toast(`Run ${r.processingLot}: ${fmt(r.inputKg, 0)} kg → ${fmt(r.outputLitres, 0)} L`);
    render();
  }
  // KW-99: finish the run with no product. The draft is saved first (so the totes are locked to it and everything typed is kept), then a loss report of THIS run is picked or filed,
  // and the same finalize request goes out with `lossReportId` (no packaged quantity and none of the other required fields are asked for).
  async function finishAsLoss() {
    try {
      const payload = buildPayload();
      if (!payload.toteIds.length) throw new Error('Select at least one tote: the loss report is filed against the run and its feedstock.');
      await saveDraft(true);
      const failed = await pressSectionSaves(body);
      if (failed.length) throw new Error('A section could not be saved: ' + failed[0]);
      const run = (await api('GET', '/production/drafts/' + draftId)).run;
      await finishAsLossDialog(draftId, run.processingLot, payload);
    } catch (e) { toast(e.message, true); }
  }
  // "Save & close" = the run header + feedstock, then every section's own Save, so entries not yet saved with their section's button are kept.
  // A section that cannot be saved keeps the window open with its message instead of silently dropping the entry.
  async function saveAndClose() {
    await saveDraft(true);
    const failed = await pressSectionSaves(body);
    if (failed.length) throw new Error('Progress was saved, but a section could not be saved: ' + failed[0]);
    toast('Progress saved — resume it anytime from “In progress”.'); render();
  }
  if (draft && draft.historical) {
    const h = draft.historical;
    body.prepend(el('div', { class: 'sign-box', style: 'margin-bottom:10px' }, el('b', {}, 'Historical run. '),
      'Original lot ' + draft.processingLot + ' dated ' + draft.runDate + '. Required fields are not enforced when you finalize (what is missing is recorded). Inventory: ',
      el('b', {}, h.deductInventory ? 'counted (stock and manufacturer lots as of the run date)' : 'left alone'), '. Release: ',
      el('b', {}, h.release === 'grandfather' ? 'grandfathered, no review or Quality sign-off' : 'normal review and Quality release'), '.'));
  }
  modal(draft ? 'Production run — ' + draft.processingLot : 'New production run', body, finalizeRun, 'Finalize run',
    { extraLabel: 'Save & close', onExtra: saveAndClose, wide: true, closeX: true, onClose: () => render(), viewable: true });
  // (KW-101) the idle timeout calls this before it signs the person out, so the header and feedstock entries are saved with the sections
  const runWindow = body.closest('.modal-bg');
  if (runWindow) runWindow.kwFlush = () => autosaveNow({ interactive: false });
  if (opts && opts.section) jumpToSection(body, opts.section);
}

// Post-finalize view: feedstock characterization + process stages can still be
// filled in or corrected at any time (matching how the real paper logs are
// often completed days after the run), independent of the locked-in
// tote-consumption / packaging numbers (corrected via the separate Edit modal).
async function openProcessLog(run, section) {
  // only an open amendment makes a finished run's log editable (otherwise it is read-only and nobody can overwrite anything)
  if (run.amendment && canAmendLog() && !(await presenceEnter('run:' + run.id, 'run ' + run.processingLot))) return;
  const stages = run.stages || {};
  const feedstockHost = el('div', {});
  (run.inputs || []).forEach(inp => {
    feedstockHost.append(buildFeedstockCard({
      sopSpot: 'production.feedstock.characterization',
      markRequired: true,
      label: inp.toteLot + (inp.site ? '  ·  ' + yearSite({ site: inp.site, harvestDate: (run.harvestDates || {})[inp.toteLotId] }) : ''),
      initial: Object.assign({}, inp, { surfacePhotoId: inp.surfacePhoto, striationPhotoId: inp.striationPhoto }),      // (the card reads the photo ids under these names: without this a saved photo never showed here)
      showAvgHarvest: true,                                                                                              // KW-103: corrected here under an amendment; a run finalized before shows it blank until a value is entered
      mode: 'completed',
      onSave: async vals => { await api('PUT', '/production/' + run.id + '/inputs/' + inp.id, vals); },
      uploadPhoto: async (slot, file, b64) => {
        const r = await api('POST', '/production/' + run.id + '/inputs/' + inp.id + '/photo',
          { slot, filename: file.name, contentType: file.type || 'image/jpeg', dataB64: b64 });
        const updated = r.inputs.find(i => i.id === inp.id);
        return slot === 'surface' ? updated.surfacePhoto : updated.striationPhoto;
      },
      photoUrl: attId => attDownloadUrl(run.id, attId, false)
    }));
  });
  if (!run.inputs || !run.inputs.length) feedstockHost.append(el('div', { class: 'help' }, 'No feedstock characterization recorded.'));

  const getRunId = async () => run.id;
  let separationSectionRef;                       // KW-104 (see openRun)
  const homogenizationSection =
    buildHomogenizationSection(getRunId, stages.homogenization, run.samplePoints || [], run.processingLot, () => { separationSectionRef?.kwPrefill(); extractionSection?.kwRelink(); });
  // See openRun's identical comment: extractionSection's Save needs to poke
  // pasteurizationSection, which isn't built yet at this point.
  let pasteurizationSectionRef;
  const extractionSection = buildExtractionSection(getRunId, stages.extraction, () => separationSectionRef?.kwPrefill(), () => homogenizationSection.kwQc());
  const separationSection =
    buildSeparationSection(getRunId, stages.separation, run.samplePoints || [], run.processingLot,
      () => pasteurizationSectionRef?.refreshTds(), !(run.progress && run.progress.separationV2 === false), () => separationQcSource(extractionSection, homogenizationSection));
  separationSectionRef = separationSection;
  // SKU is fixed once a run is finalized, so TDS/pH/Ksorbate targets need no
  // refresh wiring here.
  const pasteurizationSection = buildPasteurizationSection(
    getRunId, stages.pasteurization, run.samplePoints || [], run.processingLot,
    () => run.targetTds,
    () => separationTds(stages));
  pasteurizationSectionRef = pasteurizationSection;
  const dilutionSummary = buildDilutionAndPreservativesBox(
    getRunId, stages.dilution,
    () => State.ref.skus.find(s => s.code === run.sku)?.phTarget,
    () => State.ref.skus.find(s => s.code === run.sku)?.ksorbateTarget,
    () => pasteurizationSection.getPlan(),
    () => State.ref.skus.find(s => s.code === run.sku)?.nabenzoateTarget, run.id);
  pasteurizationSection.onPlanChange(() => dilutionSummary.refresh());
  dilutionSummary.refresh();
  const dilutionPasses = buildDilutionPassesSection(run.dilutionPasses || [], getRunId, {
    reagentWatch: dilutionSummary.reagentWatch,
    getTdsConc: () => separationTds(stages), getTdsTarget: () => run.targetTds,
    ensureSaved: async () => {
      const b = pasteurizationSection.box.querySelector('button.section-save');
      b.click(); for (let i = 0; i < 100 && b.disabled; i++) await new Promise(r => setTimeout(r, 50));
      const msg = b.nextElementSibling ? b.nextElementSibling.textContent.trim() : '';
      if (msg && msg !== 'Saved.') throw new Error(msg);
    },
    getStock: () => dilutionSummary.getStock(), getPass1Remaining: () => dilutionSummary.getRemaining(),
    getTargetPh: () => State.ref.skus.find(s => s.code === run.sku)?.phTarget });
  dilutionSummary.onChange(() => dilutionPasses.refresh());
  const dilutionsSection = buildDilutionsSection(run.dilutions || [], getRunId);
  const packagingEntriesSection = buildPackagingEntriesSection(run.packagingEntries || [], getRunId);
  const notesSection = buildNotesSection(getRunId, !!run.amendment && canAmendLog());
  const packagingPackagedInp = el('input', { type: 'datetime-local', value: stages.packaging?.packagedAt || '' });
  // QC Check + Sample Point ("LKE characterization") moved to the bottom of
  // Dilution & Preservation -- still packaging-stage columns/endpoints under
  // the hood (unchanged), just relocated in the UI, so they get their own
  // Save action separate from packagedAt's.
  const packagingQcCheck = buildQualityCheckBox('LKE characterization', stages.packaging || {}, { omitSlurrySolids: true, showOdour: true, showOrp: true, reqStage: 'packaging', spot: 'production.dilution.qc_check' });
  const packagingSampleCollectedInp = el('input', { type: 'datetime-local',
    value: stages.packaging?.sampleCollectedAt ? stages.packaging.sampleCollectedAt.replace('Z', '').slice(0, 16) : '' });
  const packagingSamplePointBox = el('div', { class: 'qc-check-box theme-sample', 'data-sop-spot': 'production.dilution.sample_point' },
    el('div', { class: 'qc-check-title' }, 'Sample Point'),
    el('div', { class: 'qc-check-subtitle' }, 'LKE characterization'),
    rfield('packaging', 'sampleCollectedAt', 'Collection date and time', packagingSampleCollectedInp),
    buildSamplePointsSection(run.samplePoints || [], getRunId, run.processingLot,
      () => packagingSampleCollectedInp.value, 'packaging'));
  const packagingQcStatus = el('span', { class: 'help' });
  const packagingQcSaveBtn = el('button', {
    type: 'button', class: 'secondary section-save', onclick: async () => {
      packagingQcStatus.textContent = ''; packagingQcSaveBtn.disabled = true;
      try {
        await dilutionSummary.save();
        await api('PUT', '/production/' + run.id + '/stages/packaging', {
          ...packagingQcCheck.getPayload(),
          sampleCollectedAt: packagingSampleCollectedInp.value || null,
        });
        packagingQcStatus.textContent = 'Saved.';
      }
      catch (e) { packagingQcStatus.textContent = e.message; }
      packagingQcSaveBtn.disabled = false;
    }
  }, 'Save');
  const packagingStatus = el('span', { class: 'help' });
  const packagingSaveBtn = el('button', {
    type: 'button', class: 'secondary section-save', onclick: async () => {
      packagingStatus.textContent = ''; packagingSaveBtn.disabled = true;
      try {
        await api('PUT', '/production/' + run.id + '/stages/packaging', {
          packagedAt: packagingPackagedInp.value || null,
        });
        packagingStatus.textContent = 'Saved.';
      }
      catch (e) { packagingStatus.textContent = e.message; }
      packagingSaveBtn.disabled = false;
    }
  }, 'Save');

  // Initiation: the run-level details that used to live in the card's Edit window. Product is
  // fixed once finalized; the rest are editable under an amendment (like every other log entry).
  const plDate = el('input', { type: 'date', value: run.runDate || '' });
  const plLoc = productionLocationSelect('pl_loc', run.location);
  const plOps = buildOperatorsSelect(run.operators || '');
  const plNotes = el('textarea', { rows: '2', placeholder: 'Optional batch notes' }, run.notes || '');
  const plStatus = el('span', { class: 'help' });
  const plSave = el('button', { type: 'button', class: 'secondary', onclick: async () => {
    plStatus.textContent = ''; plSave.disabled = true;
    try {
      await api('PUT', '/production/' + run.id, { runDate: plDate.value, location: plLoc.value, operators: plOps.value, notes: plNotes.value });
      plStatus.textContent = 'Saved.';
    } catch (e) { plStatus.textContent = e.message; }
    plSave.disabled = false;
  } }, 'Save');
  const initiationSection = el('details', { class: 'accordion', 'data-sop-spot': 'production.initiation' }, el('summary', {}, 'Initiation'),
    el('div', { class: 'accordion-body' },
      el('div', { class: 'summary-line' }, sl('Product', skuName(run.sku)), el('span', { class: 'muted' }, 'fixed once the run is finalized')),
      el('div', { class: 'form-row' }, field(reqLabel('Run date'), plDate), field(reqLabel('Production Location'), plLoc)),
      field(reqLabel('Operators'), plOps.el),
      field('Notes', plNotes),
      el('div', { style: 'margin-top:6px' }, plSave, plStatus)));
  const logProgressHost = el('div', { class: 'allow-locked' });
  const drawLogProgress = prog => { logProgressHost.innerHTML = ''; const p = stageProgress({ progress: prog }, { onSelect: key => jumpToSection(body, key) }); if (p) logProgressHost.append(p); };
  drawLogProgress(run.progress);
  let logTimer = null;
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Run', run.processingLot), sl('SKU', skuName(run.sku)),
      el('span', { class: 'muted' }, 'Each section saves independently and can be filled in or corrected any time.')),
    logProgressHost, reqLegend(),
    logLockBanner(run),
    initiationSection,
    el('details', { class: 'accordion', 'data-sop-spot': 'production.feedstock' }, el('summary', {}, 'Feedstock characterization'),
      el('div', { class: 'accordion-body' }, feedstockHost)),
    homogenizationSection, extractionSection, separationSection,
    pasteurizationSection.box,
    el('details', { class: 'accordion', 'data-sop-spot': 'production.dilution' }, el('summary', {}, 'Dilution & Preservation'),
      el('div', { class: 'accordion-body' },
        dilutionSummary.box, dilutionPasses.box, dilutionsSection,
        packagingQcCheck.box,
        packagingSamplePointBox,
        el('div', { style: 'margin-top:6px' }, packagingQcSaveBtn, packagingQcStatus))),
    el('details', { class: 'accordion', 'data-sop-spot': 'production.packaging' }, el('summary', {}, 'Packaging'),
      el('div', { class: 'accordion-body' },
        rfield('packaging', 'packagedAt', 'Packaging date and time', packagingPackagedInp),
        packagingEntriesSection.box,
        el('div', { style: 'margin-top:6px' }, packagingSaveBtn, packagingStatus))),
    notesSection.box);
  notesSection.attach(body);

  ['click', 'change'].forEach(ev => body.addEventListener(ev, () => {
    clearTimeout(logTimer);
    logTimer = setTimeout(async () => {
      try { drawLogProgress((await api('GET', '/production/' + run.id + '/progress')).progress); } catch (e) { /* non-critical */ }
    }, 1200);
  }));
  const editable = !!run.amendment && canAmendLog();
  modal('Process log — ' + run.processingLot, body, async () => {
    if (editable) {          // under an amendment: save every section before closing so nothing typed is lost
      const failed = await pressSectionSaves(body);
      if (failed.length) throw new Error('A section could not be saved: ' + failed[0]);
    }
    render();
    // Saving does not send the run back for review: the amendment is only in the Product Release queue once it is submitted (KW-29), so offer to do it now.
    if (editable) {
      try {
        const fresh = (await api('GET', '/production')).runs.find(x => x.id === run.id);
        if (fresh && fresh.amendment) {
          const pv = await api('GET', '/production/' + run.id + '/amendments/' + fresh.amendment.id + '/preview');
          if (pv.changes.length && confirm('Your changes are saved, but this run is still "Under amendment" and is NOT in the Product Release queue yet.\n\nSubmit the amendment for review now?\n\n(Cancel keeps it open so you can keep editing; use "Submit amendment…" later.)')) await openSubmitAmendment(fresh);
        }
      } catch (e) { /* the amendment stays open; the banner on the run card still offers Submit */ }
    }
  }, editable ? 'Save & close' : 'Done', { wide: true, closeX: true, onClose: () => render() });
  if (!editable) lockLogBody(body);   // finalized: read-only unless an amendment is open and you may amend
  if (section) jumpToSection(body, section);
}

/* ---------------- Product release (review + Quality sign-off) ---------------- */
// Finalizing a run holds its finished goods in "Pending Release". A Production
// or Quality Manager reviews the production log and signs it off, then a Quality
// Manager signs to release for sale. Every signature re-asks for the password and
// is recorded server-side (who, when, what they attested to, hash of the log they
// saw) in an append-only, hash-chained trail; any later change to the log voids
// the sign-off.
const FG_STATUS = { pending_release: 'Pending Release', on_hand: 'On hand', hold: 'Hold', sold: 'Sold', disposed: 'Disposed' };
const fgStatusLabel = s => FG_STATUS[s] || s;
const fgStatusBadge = s => badge(s, fgStatusLabel(s));
const RELEASE_STATES = {
  pending_review: ['wip', 'Pending review'], pending_release: ['pending_release', 'Awaiting QA release'],
  released: ['on_hand', 'Released'], returned: ['low', 'Returned for correction'],
  rejected: ['low', 'Rejected — on hold'], legacy: ['sold', 'Released (pre-process)'],
  amending: ['hold', 'Under amendment'], no_output: ['low', 'No product (loss)'],
};
const releaseBadge = st => { const [c, t] = RELEASE_STATES[st] || ['sold', st || '—']; return badge(c, t); };
const RELEASE_EVENTS = {
  submitted: 'Run finalized — submitted', review_approved: 'Production log review APPROVED', review_returned: 'Returned for correction',
  resubmitted: 'Resubmitted for review', released: 'RELEASED for sale', release_rejected: 'Release REJECTED',
  reopened: 'Reopened', voided: 'Sign-off VOIDED (log changed)', legacy_release: 'Grandfathered as released',
  amendment_opened: 'Amendment OPENED (log unlocked)', amendment_submitted: 'Amendment submitted for review',
  amendment_cancelled: 'Amendment cancelled', fg_lot_sku_assigned: 'SKU assigned to finished goods', integrity_repair: 'Integrity repair applied',
  rebaseline: 'Log hash re-baselined (snapshot format change)', historical_entry: 'Entered retrospectively (historical run)',
  lab_results_added: 'Lab results entered', lab_result_voided: 'Lab result VOIDED',
  fg_lot_edited: 'Finished-goods lot edited', shipment_corrected: 'Shipment corrected (units or ship date)', lab_result_hold: 'Lots put on HOLD (results no longer pass)',
  release_for_shipment: 'CONDITIONAL RELEASE for a shipment (heavy metals pending)',
  loss_opened: 'LOSS REPORT opened', loss_confirmed: 'LOSS confirmed by Production', loss_closed: 'LOSS closed by Quality',
  site_metals_approved: 'Site metals record APPROVED', site_metals_failed: 'Site metals record FAILED', site_metals_withdrawn: 'Site metals record WITHDRAWN',
};
const shortHash = h => h ? h.slice(0, 10) + '…' : '—';
// ---- KW-94: the release workflow as one status line, a checklist and hold reasons. The server decides all of it (`releaseStatus`, `checklist`, `holdInfo` on each lot); these only draw it. ----
const STATUS_TONE = { ok: 'on_hand', warn: 'pending_release', danger: 'hold', info: 'wip' };
const releaseStageBadge = s => badge(STATUS_TONE[s.tone] || 'wip', s.stage);
// Why a lot is on hold, small and muted under its badge (the full sentence is also the tooltip). Nothing is drawn for a lot that is not on hold.
function holdWhy(info) {
  if (!info) return null;
  const gate = info.conformsNow === true ? ' · release gate met' : info.conformsNow === false ? ' · release gate NOT met' : '';
  return el('div', { class: 'hold-why ' + info.kind, title: info.summary + gate }, info.summary + gate);
}
// KW-100: ONE line per parent lot, SKU, pack, status and release basis. Sold lots show the units SOLD (a lot of 10 with 5 sold to A and 2 to B is one Sold line of 7 and one line for the 3 left); lots
// split off a parent for the same SKU are merged on screen (the data keeps each lot and its number). The original lot (the number on the IBCs) leads; `members` lists them all. Held and disposed
// lots are never merged (each has its own reason), and a sold lot with nothing sold is not listed.
function fgDisplayRows(lots) {
  const out = [], groups = new Map();
  const mergeable = ['sold', 'on_hand', 'pending_release'];
  for (const l of lots) {
    if (l.status === 'sold' && !(l.unitsSold > 0)) continue;
    if (!mergeable.includes(l.status)) { out.push(l); continue; }
    const key = [l.parentLotId || l.id, l.sku, l.packageSize, l.status, l.releaseBasis || ''].join('|');
    if (groups.has(key)) { groups.get(key).members.push(l); continue; }
    const g = Object.assign({}, l, { members: [l], key }); groups.set(key, g); out.push(g);
  }
  for (const g of groups.values()) {
    if (g.members.length < 2) continue;
    g.members.sort((x, y) => (x.parentLotId ? 1 : 0) - (y.parentLotId ? 1 : 0) || x.id - y.id);       // the original lot first
    const lead = g.members[0];
    Object.assign(g, { id: lead.id, lot: lead.lot, qty: g.members.reduce((a, m) => a + (m.qty || 0), 0), litres: g.members.reduce((a, m) => a + (m.litres || 0), 0),
      unitsSold: g.members.reduce((a, m) => a + (m.unitsSold || 0), 0) });
    const locs = [...new Set(g.members.map(m => m.location || '—'))];
    g.location = locs.length === 1 ? (locs[0] === '—' ? null : locs[0]) : locs.length + ' locations';
  }
  return out;
}
const fgUnits = l => l.status === 'sold' ? l.unitsSold : l.qty;
const fgLitres = l => l.status === 'sold' ? (l.unitsSold || 0) * (l.litresEach || 0) : (l.litres || 0);
const fgStatusWithWhy = l => el('div', {}, fgStatusBadge(l.status), l.releaseBasis === 'no_metals' ? el('div', { class: 'hold-why', title: 'Conditional release: released by a Quality Manager for a shipment to a destination that does not require heavy-metals results' }, 'Conditional release — metals not required') : null, holdWhy(l.holdInfo));
function releaseStatusBlock(s) {
  const plain = s.tone === 'ok' && !s.heldLots;
  return el('div', { class: 'release-status ' + s.tone },
    el('div', { class: 'rs-head' }, releaseStageBadge(s), s.waitingOn ? el('span', {}, 'Waiting for: ', el('b', {}, s.waitingOn)) : null),
    s.cause ? el('div', { class: 'rs-line' }, el('b', {}, 'Cause: '), s.cause) : null,
    s.next ? el('div', { class: 'rs-line' }, plain ? '' : el('b', {}, 'Next: '), s.next) : null);
}
// The checklist, drawn with the production log's stage chips: green = met, red = not met, amber = needs a comment at release, grey = not applicable yet.
const CHECK_CLASS = { ok: 'done', fail: 'fail', warn: 'partial', na: 'empty' };
function releaseChecklistView(items, onAction) {
  const applicable = items.filter(i => i.state !== 'na'), met = applicable.filter(i => i.state === 'ok').length;
  return el('div', { class: 'stage-progress' },
    el('div', { class: 'stage-steps' }, ...items.map(i => {
      const act = onAction && i.action && (i.state === 'fail' || i.state === 'warn');
      const tip = i.label + (i.reason ? ' — ' + i.reason : i.state === 'ok' ? ' — met' : '') + (act ? '\n(click to go there)' : '');
      return el(act ? 'button' : 'span', Object.assign({ class: 'stage-step ' + CHECK_CLASS[i.state], title: tip }, act ? { type: 'button', onclick: () => onAction(i) } : {}),
        el('span', { class: 'stage-dot' }, i.state === 'ok' ? '✓' : i.state === 'fail' ? '✕' : i.state === 'warn' ? '!' : ''),
        el('span', { class: 'stage-name' }, i.label));
    })),
    el('div', { class: 'stage-meter' + (met === applicable.length ? ' complete' : '') },
      el('span', {}, met + ' of ' + applicable.length + ' checks met' + (met === applicable.length ? ' — nothing is holding this run up' : ''))));
}
// Compact version for the list: one dot per check and what is left to do ("2 to do", or a tick when nothing is).
function releaseCheckDots(items) {
  const applicable = items.filter(i => i.state !== 'na'), met = applicable.filter(i => i.state === 'ok').length;
  return el('span', { class: 'chk-dots', title: items.map(i => (i.state === 'ok' ? '✓ ' : i.state === 'na' ? '– ' : i.state === 'warn' ? '! ' : '✕ ') + i.label + (i.reason && i.state !== 'ok' ? ': ' + i.reason : '')).join('\n') },
    ...items.map(i => el('span', { class: 'chk-dot ' + i.state })), el('span', { class: 'chk-n' }, met === applicable.length ? '✓' : (applicable.length - met) + ' to do'));
}
async function pageRelease(v) {
  const r = await api('GET', '/release');
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'Product Release'),
    el('div', { class: 'actions' },
      el('button', { class: 'secondary', onclick: () => openSiteMetals() }, 'Site metals'),
      canIntegrity() ? el('button', { class: 'secondary', onclick: openIntegrityCheck }, 'Data integrity check') : null,
      el('button', { class: 'secondary', onclick: async () => {
        const c = await api('GET', '/release/verify');
        toast(c.ok ? 'Audit trail verified — ' + c.events + ' events, hash chain intact.'
          : 'AUDIT TRAIL BROKEN at event #' + c.brokenAtEventId + ' (run ' + c.runId + ')', !c.ok);
      } }, 'Verify audit trail'))));
  v.append(el('div', { class: 'help', style: 'margin-bottom:10px' },
    'Finished goods stay Pending Release (cannot be shipped) until the production log is reviewed and signed by a Production Manager, '
    + 'and then released by a Quality Manager. Heavy metals and microbial tests must pass and TDS must be at or above its lower limit before a run can be released'
    + (settingValue('conditional_release_enabled', 0) ? ' (while only the heavy-metals results are still to come, a Quality Manager can release a lot, or part of a lot, for a shipment to a customer whose destination does not require them; the rest stays Pending Release)' : '')
    + '. Your permissions: '
    + ([r.me.canReview ? 'Production Manager (review)' : '', r.me.canRelease ? 'Quality Manager (release)' : ''].filter(Boolean).join(' + ') || 'none — view only')
    + (r.legacyCount ? '. ' + r.legacyCount + ' earlier run(s) pre-date this process and are treated as released.' : '.')));
  // KW-94: a released run with lots on hold is NOT "Released" as far as anyone needs to act: it gets its own group at the top, with the reason
  const held = x => x.state === 'released' && (x.heldLots || []).length > 0;
  const groups = [
    ['Released, but lots are on hold — needs attention', x => held(x)],
    ['Under amendment', x => x.state === 'amending'],
    ['Awaiting production-log review', x => x.state === 'pending_review'],
    ['Awaiting Quality release', x => x.state === 'pending_release' && (x.pendingUnits > 0 || !(x.earlyUnits > 0)), 'await'],
    ['Conditional release', x => x.state === 'pending_release' && x.earlyUnits > 0, 'cond'],
    ['Returned for correction / rejected', x => ['returned', 'rejected'].includes(x.state)],
    ['Released', x => x.state === 'released' && !held(x)],
    ['No product (loss)', x => x.state === 'no_output', 'nooutput'],           // KW-99: a run finished as a loss: nothing to review or release, its decision is the loss report's close-out
  ];
  for (const [title, pick, kind] of groups) {
    const rows = r.runs.filter(pick);
    if (!rows.length && (title.startsWith('Released, but') || title.startsWith('Conditional release') || kind === 'nooutput')) continue;
    if (kind === 'nooutput') {
      v.append(el('h3', { style: 'margin:16px 0 6px' }, title + ' (' + rows.length + ')'));
      v.append(el('div', { class: 'help', style: 'margin:-4px 0 6px' }, 'These runs were finished as a loss: no finished goods were made, so there is no sign-off to give here. The Quality Manager closes the loss report on the Losses tab.'));
      v.append(table(['Run', 'Product', 'Finalized', 'Status', 'Losses'],
        rows.map(x => [mono(x.lot), skuName(x.sku), fmtWhen(x.finalizedAt) + (x.finalizedBy ? ' · ' + x.finalizedBy : ''), releaseBadge('no_output'), lossLine(x.losses) || '—']),
        [false, false, false, false, false], i => openReleaseRun(rows[i].id)));
      continue;
    }
    // a run can be in both stages: the units that left on a release for shipment are in Conditional release, the balance stays in Awaiting Quality release
    const lotsOf = x => kind === 'await' ? x.lots.filter(l => l.status === 'pending_release') : kind === 'cond' ? fgDisplayRows(x.lots.filter(l => l.releaseBasis === 'no_metals')) : x.lots;
    v.append(el('h3', { style: 'margin:16px 0 6px' }, title + ' (' + rows.length + ')'));
    if (kind === 'cond') v.append(el('div', { class: 'help', style: 'margin:-4px 0 6px' }, 'Units a Quality Manager released for a shipment before the heavy-metals results, to a destination that does not require them. If the run has units left, they stay in Awaiting Quality release.'));
    if (!rows.length) { v.append(el('div', { class: 'help' }, 'Nothing here.')); continue; }
    v.append(table(['Run', 'Product', 'Finalized', 'Finished goods', 'Litres', 'Status', 'Checks', 'Lab results', 'Reviewed', 'Released'],
      rows.map(x => [mono(x.lot), skuName(x.sku), fmtWhen(x.finalizedAt) + (x.finalizedBy ? ' · ' + x.finalizedBy : ''),
        lotsOf(x).map(l => fmt(fgUnits(l)) + ' × ' + l.packageSize).join(', ') || '—',
        num(fmt(lotsOf(x).reduce((a, l) => a + fgLitres(l), 0), 0)),
        kind === 'cond'
          ? el('div', {}, badge('pending_release', 'Conditional release'), el('div', { class: 'hold-why', title: x.releaseStatus.text }, fmt(x.earlyUnits) + ' unit(s) shipped before heavy metals'
            + (x.pendingUnits > 0 ? ' · ' + fmt(x.pendingUnits) + ' still awaiting QA release' : '')), lossLine(x.losses))
          : el('div', {}, releaseStageBadge(x.releaseStatus), x.releaseStatus.cause && x.state !== 'released' || held(x) ? el('div', { class: 'hold-why', title: x.releaseStatus.text }, x.releaseStatus.cause) : null,
            kind === 'await' && (x.earlyShipments || []).length ? el('div', { class: 'hold-why', title: x.releaseStatus.text }, fmt(x.earlyUnits) + ' unit(s) already released for shipment (see Conditional release)') : null, lossLine(x.losses)),
        releaseCheckDots(x.checklist), labBadge(x.lab),
        x.reviewedBy ? x.reviewedBy + ' · ' + fmtWhen(x.reviewedAt) : '—',
        kind === 'cond' ? (x.conditionsBy ? x.conditionsBy + ' · ' + fmtWhen(x.conditionsAt) : '—') : x.releasedBy ? x.releasedBy + ' · ' + fmtWhen(x.releasedAt) : '—']),
      [false, false, false, false, true, false, false, false, false, false], i => openReleaseRun(rows[i].id)));
  }
  v.append(el('div', { class: 'help', style: 'margin-top:10px' }, 'Click a row to review the production log, sign, and see the full audit trail.'));
}
const humanKey = k => k.replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase());
function releaseLogSummary(run) {
  const kv = (obj) => Object.entries(obj).filter(([, x]) => x !== null && x !== undefined && x !== '' && typeof x !== 'object');
  const box = (title, rows) => el('details', { class: 'accordion' }, el('summary', {}, title),
    el('div', { class: 'accordion-body' }, rows));
  const kvTable = obj => { const e = kv(obj); return e.length ? table(['Field', 'Value'], e.map(([k, x]) => [humanKey(k), String(x === true ? 'Yes' : x === false ? 'No' : x)]), [false, false])
    : el('div', { class: 'help' }, 'Nothing recorded.'); };
  const out = el('div', {});
  out.append(box('Run summary', kvTable({ processingLot: run.processingLot, sku: skuName(run.sku), runDate: run.runDate, finalizedAt: run.finalizedAt,
    finalizedBy: run.release && run.release.finalizedBy, operators: run.operators, inputKg: run.inputKg, outputLitres: run.outputLitres,
    targetTds: run.targetTds, citricKg: run.citricKg, sorbateKg: run.sorbateKg, nabenzoateKg: run.nabenzoateKg, ibcUsed: run.ibcUsed,
    location: run.location, notes: run.notes })));
  out.append(box('Feedstock (' + (run.inputs || []).length + ' tote(s))', (run.inputs || []).length
    ? table(['Tote', 'Decision', 'Weight kg', 'pH', 'ORP', 'Odour', 'Notes'],
      run.inputs.map(i => [mono(i.toteLot), i.decision || '—', i.weightKg != null ? fmt(i.weightKg, 1) : '—', i.ph ?? '—', i.orp ?? '—', i.odour || '—', i.notes || '—']),
      [false, false, true, true, true, false, false]) : el('div', { class: 'help' }, 'No feedstock characterization recorded.')));
  for (const [key, label] of [['homogenization', 'Homogenization'], ['extraction', 'Extraction'], ['separation', 'Separation'], ['pasteurization', 'Pasteurization'], ['dilution', 'Dilution & Preservation (summary)'], ['packaging', 'Packaging / LKE characterization']]) {
    out.append(box(label, kvTable((run.stages || {})[key] || {})));
  }
  out.append(box('Dilution tanks (' + (run.dilutions || []).length + ')', (run.dilutions || []).length
    ? table(['Tank', 'Initial L', 'Water L', 'Final L', 'Sorbate kg', 'Benzoate kg', 'Citric kg', 'Preservatives added', 'Notes'],
      run.dilutions.map(d => [d.tank || '—', d.volumeInitialL ?? '—', d.waterRequiredL ?? '—', d.volumeFinalL ?? '—', d.sorbateRequiredKg ?? '—',
        d.benzoateRequiredKg ?? '—', d.citricKg ?? '—', d.preservativesAdded ? 'Yes' : 'No', d.notes || '—']), [false, true, true, true, true, true, true, false, false])
    : el('div', { class: 'help' }, 'None.')));
  out.append(box('Sample points (' + (run.samplePoints || []).length + ')', (run.samplePoints || []).length
    ? table(['Stage', 'Type', 'Description', 'Qty', 'Container'], run.samplePoints.map(s => [s.stage || '—', s.type || '—', s.description || '—', s.qty ?? '—', s.container || '—']), [false, false, false, true, false])
    : el('div', { class: 'help' }, 'None.')));
  out.append(box('Packaging entries (' + (run.packagingEntries || []).length + ')', (run.packagingEntries || []).length
    ? table(['Container', 'Qty'], run.packagingEntries.map(p => [p.containerUnit || '—', fmt(p.qty)]), [false, true]) : el('div', { class: 'help' }, 'None.')));
  out.append(box('Revision history (Rev ' + (run.revision || 1) + ')', revisionTracker(run)));
  out.append(box('Documents (' + (run.attachments || []).length + ')', (run.attachments || []).length
    ? table(['File', 'Type'], run.attachments.map(a => [a.filename || a.name || '—', a.contentType || a.type || '—']), [false, false]) : el('div', { class: 'help' }, 'None attached.')));
  return out;
}
function releaseAuditCsv(d) {
  const lines = [];
  const add = (...c) => lines.push(c.map(x => '"' + String(x == null ? '' : x).replace(/"/g, '""') + '"').join(','));
  add('Product release audit trail', d.lot, d.label);
  add('Event #', 'When (UTC)', 'Event', 'Signed by', 'Email', 'Capacity', 'Statement', 'Comment', 'Production-log hash (SHA-256)', 'Detail', 'Entry hash');
  d.events.forEach(e => add(e.id, e.at, RELEASE_EVENTS[e.type] || e.type, e.user, e.email, e.capacity, e.meaning, e.comment, e.logHash, e.detail ? JSON.stringify(e.detail) : '', e.entryHash));
  const a = el('a', { href: URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' })), download: 'release-audit-' + d.lot + '.csv' });
  document.body.append(a); a.click(); a.remove();
}
function printReleaseRecord(d) {
  const w = window.open('', '_blank');
  if (!w) return toast('Allow pop-ups to print.', true);
  const esc = escHtml;
  w.document.write('<html><head><title>Release record ' + esc(d.lot) + '</title><style>body{font-family:Segoe UI,Arial,sans-serif;margin:24px;font-size:12px}'
    + 'table{border-collapse:collapse;width:100%}td,th{border:1px solid #888;padding:4px 6px;text-align:left;vertical-align:top}.h{font-family:monospace;font-size:10px;word-break:break-all}</style></head><body>'
    + '<h2>Product release record — ' + esc(d.lot) + '</h2><p>Product: ' + esc(skuName(d.sku)) + ' · Status: <b>' + esc(d.label) + '</b> · Finalized: '
    + esc(d.finalizedAt) + ' by ' + esc(d.finalizedBy) + '</p><p>Finished goods: ' + esc(d.lots.map(l => l.lot + ' (' + l.qty + ' × ' + l.packageSize + ', ' + fgStatusLabel(l.status) + ')').join('; '))
    + '</p><p>Current production-log hash: <span class="h">' + esc(d.currentLogHash) + '</span><br>Hash at review: <span class="h">' + esc(d.reviewedLogHash || '—')
    + '</span><br>Audit chain: ' + (d.chain.ok ? 'verified (' + d.chain.events + ' events)' : 'BROKEN at event ' + d.chain.brokenAtEventId) + '</p>'
    + '<table><tr><th>#</th><th>When (UTC)</th><th>Event</th><th>Signed by</th><th>Statement / comment</th><th>Log hash</th></tr>'
    + d.events.map(e => '<tr><td>' + e.id + '</td><td>' + esc(e.at) + '</td><td>' + esc(RELEASE_EVENTS[e.type] || e.type) + '</td><td>' + esc(e.user) + (e.capacity ? '<br>' + esc(e.capacity) : '')
      + '</td><td>' + esc(e.meaning) + (e.comment ? '<br><i>' + esc(e.comment) + '</i>' : '') + '</td><td class="h">' + esc(e.logHash || '') + '</td></tr>').join('')
    + '</table><p>Generated ' + new Date().toISOString() + '</p></body></html>');
  w.document.close(); w.focus(); w.print();
}
async function openRecallReport(d) {
  const r = await api('GET', '/release/runs/' + d.id + '/recall');
  modal('Where did ' + d.lot + ' go?', recallReportBody(r, d.lot), async () => {}, 'Close', { wide: true, noCancel: true });
}
// The recall trace of a run (customers, lots, shipments, manufacturer lots), drawn by the recall window and by the loss report (KW-99).
function recallReportBody(r, lot) {
  const d = { lot };
  const body = el('div', {});
  body.append(el('div', { class: 'help' }, 'Every finished-goods lot of ' + d.lot + ', what is still on site and what shipped, so a recall or customer query can be answered in one place.'));
  body.append(el('h4', { style: 'margin:10px 0 4px' }, 'Customers who received this product (' + r.customers.length + ')'));
  body.append(r.customers.length ? table(['Customer', 'Destination', 'Contact', 'Email', 'Phone', 'Units', 'Lots'],
    r.customers.map(c => [c.name, c.destination || '—', c.contact || '—', c.email || '—', c.phone || '—', el('span', {}, num(fmt(c.units)), c.earlyUnits ? ' (' + fmt(c.earlyUnits) + ' before the heavy-metals results)' : ''), c.lots.join(', ')]), [false, false, false, false, false, true, false])
    : el('div', { class: 'help' }, 'Nothing from this run has shipped.'));
  if ((r.shippedBeforeHeavyMetals || []).length) body.append(el('div', { class: 'sign-box' }, el('h4', {}, 'Shipped before the heavy-metals results'),
    el('div', { class: 'help' }, 'If a heavy-metals result fails, these are the units to assess for recall.'),
    table(['Lot', 'Shipment', 'Date', 'Customer', 'Destination', 'Units'], r.shippedBeforeHeavyMetals.map(x => [mono(x.lotNumber), x.shipmentNo, x.date, x.customer || '—', x.destination || '—', num(fmt(x.qty))]), [false, false, false, false, false, true])));
  body.append(el('h4', { style: 'margin:12px 0 4px' }, 'By lot'));
  const rows = [];
  r.lots.forEach(l => {
    rows.push({ group: el('span', {}, el('b', {}, l.lotNumber), ' — ', fgStatusBadge(l.status), ' · on site: ' + fmt(l.qtyOnHand) + (l.location ? ' (' + l.location + ')' : '') + ' · shipped: ' + fmt(l.unitsShipped), holdWhy(l.holdInfo)) });
    l.shipments.forEach(x => rows.push([x.shipmentNo, x.date, x.customer || '—', num(fmt(x.qty)), x.status, x.reference || '—', x.carrier ? x.carrier + (x.tracking ? ' ' + x.tracking : '') : '—']));
  });
  body.append(table(['Shipment', 'Date', 'Customer', 'Units', 'Status', 'Reference', 'Carrier'], rows, [false, false, false, true, false, false, false]));
  body.append(el('h4', { style: 'margin:12px 0 4px' }, 'What went into it (manufacturer lots)'));
  const mrows = [];
  r.materials.forEach(x => (x.lots.length ? x.lots : [null]).forEach(l => mrows.push([x.item, num(fmt(l ? l.qty : x.used, 2) + ' ' + x.unit), l ? l.supplierLot : '—', l ? (l.supplier || '—') : '—', l ? (l.expiryDate || '—') : '—'])));
  body.append(mrows.length ? table(['Item', 'Used', 'Manufacturer lot', 'Supplier', 'Expiry'], mrows, [false, true, false, false, false]) : el('div', { class: 'help' }, 'No inventory usage is recorded against this run.'));
  return body;
}
async function openReleaseRun(id) {
  const d = await api('GET', '/release/runs/' + id);
  const me = d.me;
  if (d.state === 'no_output') return openNoOutputRun(d, id);              // KW-99: nothing to review or release
  const body = el('div', {});
  const refresh = async () => { body.closest('.modal-bg')?.remove(); await openReleaseRun(id); if (State.tab === 'release') { /* list refreshes on next visit */ } };
  body.append(el('div', { class: 'summary-line' }, sl('Run', d.lot), sl('Product', skuName(d.sku)), el('span', {}, 'Status: ', releaseStageBadge(d.releaseStatus)),
    sl('Finalized', fmtWhen(d.finalizedAt) + (d.finalizedBy ? ' by ' + d.finalizedBy : ''))));
  // KW-94: where the run stands, what it is waiting for, why any lot is on hold, and the checklist -- before anything else
  body.append(releaseStatusBlock(d.releaseStatus));
  body.append(await lossesBox(id));                                           // KW-99: loss reports of this run
  body.append(el('div', { class: 'sign-box' }, el('h4', {}, 'Release checklist'), releaseChecklistView(d.checklist, i => {
    if (i.action === 'lab') openLabResults(d.run);
    else if (i.action === 'log' || i.action === 'amend') openProcessLog(d.run);
    else (body.querySelector('[data-sign]') || body).scrollIntoView({ behavior: 'smooth', block: 'center' });
  })));
  if (d.state === 'released' && d.lots.some(l => l.status === 'hold') && me.canRelease) body.append(releaseFromHoldBox());
  else if (d.state === 'released' && d.lots.some(l => l.status === 'hold')) body.append(el('div', { class: 'help sign-box' }, 'Only a Quality Manager can release these lots from hold.'));
  // KW-30: what QA checks first -- every result on the Certificate of Analysis passes and has its lab report -- then the sign-off; everything else is folded away below
  if ((d.organicConflicts || []).length) body.append(el('div', { class: 'sign-box', style: 'border-color:var(--danger,#b00020)' }, el('b', { style: 'color:var(--danger,#b00020)' }, '⚠ Organic product made with a reagent that is not marked Organic: '),
    d.organicConflicts.map(x => x.reagent + ' (' + x.item + ')').join(', '), el('div', { class: 'help' }, 'Check this before signing: it may need a deviation record.')));
  const blockedGate = d.gate.filter(g => !g.ok);
  const coa = d.coaRows || [];
  const tested = coa.filter(x => x.status);
  const passing = tested.filter(x => x.status === 'pass').length;
  const noReport = coa.filter(x => x.status && x.basis !== 'run' && !x.attachmentId).length;
  const statusBadge = x => !x.status ? badge('sold', 'No result') : x.status === 'pass' ? badge('on_hand', 'PASS') : x.status === 'fail' ? badge('hold', 'FAIL') : badge('low', x.status === 'review' ? 'REVIEW' : 'Not evaluated');
  const gateByCode = Object.fromEntries(d.gate.map(g => [g.code, g]));
  const bySite = coa.filter(x => !x.status && x.viaSite);                   // KW-117: met by a site analysis, never shown as a result of this lot
  const waiting = coa.filter(x => !x.status && !x.viaSite && gateByCode[x.code]);          // no result yet, and a result is a release condition
  body.append(el('div', { class: 'sign-box' }, el('h4', {}, 'Lab results — every result on the Certificate of Analysis must pass'),
    el('div', { style: 'display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:6px' },
      el('b', {}, passing + ' of ' + tested.length + ' results pass'),
      blockedGate.length ? el('span', { style: 'color:var(--danger);font-weight:600' }, 'Release is blocked: ' + blockedGate.length + ' of ' + d.gate.length + ' required checks not met (no override)')
        : el('span', { style: 'color:var(--accent-text);font-weight:600' }, '✓ All ' + d.gate.length + ' required checks are met'),
      noReport ? el('span', { style: 'color:var(--fg-8a5a00);font-weight:600' }, noReport + ' result' + (noReport === 1 ? ' has' : 's have') + ' no lab report attached') : null),
    tested.length ? table(['Test', 'Specification', 'Result', 'Lab report', 'Status'], tested.map(x => {
      const g = gateByCode[x.code];
      return [el('span', {}, x.name, x.note ? el('div', { class: 'muted' }, x.note) : null), x.specText || '—', x.resultText || '—',
        x.basis === 'run' ? el('span', { class: 'muted' }, x.source || 'Production log') : (x.attachmentId ? el('a', { href: attDownloadUrl(id, x.attachmentId, false), target: '_blank', rel: 'noopener' }, '📎 ' + (x.reportNumber || 'report')) : el('span', { class: 'muted' }, 'none attached')),
        el('span', {}, statusBadge(x), g ? el('div', { class: 'muted' }, g.ok ? 'release gate: met' : 'release gate: NOT met') : null)];
    }), [false, false, false, false, false]) : el('div', { class: 'help' }, 'No lab results are on file yet.'),
    bySite.length ? el('details', { style: 'margin-top:6px' }, el('summary', {}, bySite.length + ' heavy metals are met by the site analysis (not results of this lot)'),
      table(['Test', 'Specification', 'Site analysis'], bySite.map(x => [x.name, x.specText || '—', x.viaSite.replace(/^Site analysis: /, '')]), [false, false, false])) : null,
    waiting.length ? el('div', { class: 'help', style: 'margin-top:6px' }, el('b', {}, 'Still needed for release (' + waiting.length + '): '), waiting.map(x => x.name).join(', ')) : null,
    el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin-top:8px' },
      el('button', { type: 'button', onclick: () => openLabResults(d.run) }, mayChange() ? 'Upload / enter lab results…' : 'Lab results'),
      el('button', { type: 'button', class: 'secondary', onclick: () => window.open(coaPdfUrl(id, false), '_blank') }, 'View CoA')),
    d.lab.failed.length ? el('div', { class: 'help', style: 'color:var(--danger);font-weight:600;margin-top:6px' },
      'Outside specification: ' + d.lab.failed.join(', ') + '. A comment is required to release this lot.') : null));
  if (coa.some(x => x.group === 'metals')) body.append(siteMetalsRunBox(d.siteMetals, d.metalsNotice));            // KW-117
  const integrity = [];
  if (d.logMatchesReview === true) integrity.push('Production log unchanged since review (hash ' + shortHash(d.reviewedLogHash) + ').');
  if (d.logMatchesReview === false) integrity.push('WARNING: the production log no longer matches the log that was reviewed.');
  integrity.push(d.chain.ok ? 'Audit trail hash chain verified (' + d.chain.events + ' events).' : 'WARNING: audit trail hash chain is BROKEN at event #' + d.chain.brokenAtEventId + '.');
  body.append(el('div', { class: 'help', style: 'margin:8px 0;' + (d.logMatchesReview === false || !d.chain.ok ? 'color:var(--danger);font-weight:600' : '') }, integrity.join(' ')));
  body.append(el('div', { style: 'margin:6px 0' },
    el('button', { type: 'button', class: 'secondary', onclick: () => openProcessLog(d.run) }, '📋 Open full process log'), ' ',
    el('span', { class: 'help' }, 'Review the log and the lab results, then sign below.')));
  const fold = (title, ...kids) => el('details', { class: 'accordion' }, el('summary', {}, title), el('div', { class: 'accordion-body' }, ...kids));

  function signBox(title, attest, decisions, endpoint, opts = {}) {
    const decSel = decisions.length > 1 ? selectFrom('', decisions) : null;
    const comment = el('textarea', { rows: '2', placeholder: opts.commentHint || 'Comment (required when returning/rejecting/reopening)' });
    const pw = el('input', { type: 'password', autocomplete: 'off', placeholder: 'Re-enter your password to sign' });
    const err = el('div', { class: 'error' });
    const btn = el('button', { type: 'button' }, opts.button || 'Sign');
    btn.addEventListener('click', async () => {
      err.textContent = ''; btn.disabled = true;
      try {
        await api('POST', '/release/runs/' + id + '/' + endpoint, {
          decision: decSel ? decSel.value : decisions[0][0], comment: comment.value || null, password: pw.value });
        toast('Signature recorded'); await refresh();
      } catch (e) { err.textContent = e.message; btn.disabled = false; }
    });
    return el('div', { class: 'sign-box', 'data-sign': '1' }, el('h4', {}, title),
      el('div', { class: 'sign-attest' }, attest),
      decSel ? field('Decision', decSel) : null,
      field('Comment', comment), field('Password', pw), err, btn);
  }
  // KW-94: a Quality Manager puts held lots of a RELEASED run back on sale. Enabled only while the release gate is met (the server enforces it too: there is no override).
  function releaseFromHoldBox() {
    const gateMet = d.releaseStatus.conformsNow === true;
    const held = d.lots.filter(l => l.status === 'hold');
    const boxes = held.map(l => { const cb = el('input', { type: 'checkbox', 'aria-label': 'Release ' + l.lot }); cb.checked = true; return [l, cb]; });
    const reason = el('textarea', { rows: '2', placeholder: 'Reason for releasing from hold (required) — it is recorded in the audit trail' });
    const err = el('div', { class: 'error' });
    const btn = el('button', { type: 'button' }, 'Release from hold');
    btn.disabled = !gateMet;
    btn.addEventListener('click', async () => {
      err.textContent = '';
      const ids = boxes.filter(([, cb]) => cb.checked).map(([l]) => l.id);
      if (!ids.length) { err.textContent = 'Tick at least one lot.'; return; }
      btn.disabled = true;
      try { await api('POST', '/release/runs/' + id + '/release-from-hold', { lotIds: ids, reason: reason.value }); toast('Released from hold'); await refresh(); }
      catch (e) { err.textContent = e.message; btn.disabled = !gateMet; }
    });
    return el('div', { class: 'sign-box', 'data-sign': '1' }, el('h4', {}, 'Release from hold (Quality Manager)'),
      el('div', { class: gateMet ? 'help' : 'help rs-blocked' }, gateMet ? 'The release gate is met. Tick the lots to put back on sale.'
        : 'Not available yet: the release gate is not met (' + d.releaseStatus.problems.join('; ') + '). Enter or correct the lab results first. There is no override.'),
      ...boxes.map(([l, cb]) => el('label', { class: 'hold-lot' }, cb, ' ', el('b', {}, l.lot), ' — ' + fmt(l.qty) + ' units', holdWhy(l.holdInfo))),
      field('Reason', reason), err, btn);
  }
  if (d.state === 'pending_review') {
    body.append(me.canReview ? signBox('Production-log review sign-off',
      'By signing I confirm I have reviewed the production log for ' + d.lot + ' and that it is complete and accurate (or I am returning it for correction).',
      [['approve', 'Approve — log reviewed'], ['return', 'Return for correction']], 'review', { button: 'Sign review' })
      : el('div', { class: 'help sign-box' }, 'Awaiting review by a Production Manager. You do not have review permission.'));
  } else if (d.state === 'returned' && !mayChange()) {
    body.append(el('div', { class: 'help sign-box' }, 'Returned for correction: waiting for the production log to be corrected and submitted again.'));
  } else if (d.state === 'returned') {
    const c = el('textarea', { rows: '2', placeholder: 'What was corrected?' }), e2 = el('div', { class: 'error' });
    const b = el('button', { type: 'button', onclick: async () => {
      e2.textContent = '';
      try { await api('POST', '/release/runs/' + id + '/resubmit', { comment: c.value }); toast('Resubmitted for review'); await refresh(); }
      catch (e) { e2.textContent = e.message; } } }, 'Resubmit for review');
    body.append(el('div', { class: 'sign-box' }, el('h4', {}, 'Returned for correction'),
      el('div', { class: 'help' }, 'The production log is locked: on the Production tab use “Amend run” (category: data entry error / late entry) to make the corrections and submit the amendment — that sends it back for review. If nothing needs changing, describe why here and resubmit.'), field('Corrections made', c), e2, b));
  } else if (d.state === 'pending_release') {
    body.append(me.canRelease ? signBox('Quality release sign-off',
      'By signing I confirm this product conforms to specification and is released for sale — or I am rejecting it and holding the lot(s).',
      [['release', 'Release for sale'], ['reject', 'Reject — hold']], 'release', { quality: true, button: 'Sign release',
        commentHint: d.lab.failed.length ? 'REQUIRED to release: why is this lot released with results outside specification (' + d.lab.failed.join(', ') + ')?' : undefined })
      : el('div', { class: 'help sign-box' }, 'Review is complete. Awaiting release by a Quality Manager. You do not have release permission.'));
    // KW-100: the QA release for a shipment is signed in Shipping > New shipment (lots of any run); this opens it with this run's lots
    if (settingValue('conditional_release_enabled', 0) && me.canRelease) body.append(el('div', { class: 'sign-box' }, el('h4', {}, 'Release units for a shipment before the heavy-metals results'),
      el('div', { class: 'help' }, 'While only the heavy-metals results are still to come, units of this run can ship to a customer whose destination does not require them. The Quality Manager signs the release on the shipment, together with lots of any other run.'),
      el('button', { type: 'button', onclick: () => { body.closest('.modal-bg')?.remove(); newShipment({ runId: id }); } }, 'Ship units of this run…')));
  }
  if (['released', 'rejected', 'pending_release', 'returned'].includes(d.state) && me.canRelease) {
    body.append(el('details', { class: 'accordion' }, el('summary', {}, 'Reopen this run (Quality Manager)'),
      el('div', { class: 'accordion-body' }, el('div', { class: 'help' }, 'Voids the existing review/release and returns unsold lots to Pending Release. Units already shipped are recorded in the trail.'),
        signBox('Reopen', 'By signing I confirm the prior review/release no longer stands and a new review is required.', [['reopen', 'Reopen']], 'reopen', { quality: true, button: 'Sign & reopen', commentHint: 'Reason for reopening (required)' }))));
  }
  // the supporting detail, folded away so the lab results and the sign-off are what is in front of the reviewer
  body.append(fold('Run notes', runNotesPanel(d.run, d.events, { emptyText: 'No notes were written on this run.', open: true })));
  const lotRows = fgDisplayRows(d.lots);
  body.append(fold('Finished goods lots (' + lotRows.length + ')', table(['FG lot', 'Pack', 'Units', 'Litres', 'Status'], lotRows.map(l => [mono(l.lot), l.packageSize, fmt(fgUnits(l)), num(fmt(fgLitres(l), 0)), fgStatusWithWhy(l)]), [false, false, true, true, false])));
  body.append(fold('Materials used and their lots', await materialsCard(id)));
  body.append(fold('Production log summary', releaseLogSummary(d.run)));
  body.append(el('h3', { style: 'margin:14px 0 6px;font-size:14px' }, 'Audit trail'));
  body.append(el('div', { class: 'tablewrap' }, el('table', {},
    el('thead', {}, el('tr', {}, ...['#', 'When', 'Event', 'Signed by', 'Statement / comment', 'Log hash'].map(h => el('th', {}, h)))),
    el('tbody', {}, ...d.events.map(e => el('tr', { class: ['lab_result_hold', 'release_rejected'].includes(e.type) ? 'hold-row' : null },
      el('td', { class: 'muted' }, e.id), el('td', { class: 'muted' }, fmtWhen(e.at)), el('td', {}, el('b', {}, RELEASE_EVENTS[e.type] || e.type)),
      el('td', {}, e.user || '—', e.capacity ? el('div', { class: 'muted' }, e.capacity) : null),
      el('td', {}, e.meaning || '', e.comment ? el('div', {}, '“' + e.comment + '”') : null,
        e.detail && e.detail.alreadyShippedLots && e.detail.alreadyShippedLots.length
          ? el('div', { class: 'muted' }, 'Already shipped: ' + e.detail.alreadyShippedLots.map(x => x.qty + ' × ' + x.lot + ' (' + x.shipment + ')').join('; ')) : null),
      el('td', { class: 'hashtxt', title: e.logHash || '' }, shortHash(e.logHash))))))));
  body.append(el('div', { style: 'margin-top:8px' },
    el('button', { type: 'button', class: 'secondary', onclick: () => releaseAuditCsv(d) }, '⬇ Audit trail CSV'), ' ',
    el('button', { type: 'button', class: 'secondary', onclick: () => printReleaseRecord(d) }, '🖨 Print release record'), ' ',
    el('button', { type: 'button', class: 'secondary', onclick: () => openRecallReport(d) }, 'Where did this product go?')));
  modal('Product release — ' + d.lot, body, async () => { render(); }, 'Close', { wide: true, noCancel: true });
}

/* ---------------- Site metals (KW-117) ---------------- */
// Heavy metals approved once per site + species + harvest year, on finished extract. The SERVER owns every rule (state, review date, what is held); these windows draw it and send a Quality Manager's signature.
// A record is never edited or deleted: a new one replaces it, and its history stays.
const SITE_METALS_TONE = { approved: 'on_hand', overdue: 'hold', not_passing: 'hold', failed: 'low', withdrawn: 'low', none: 'sold' };
const siteMetalsBadge = s => badge(s.dueSoon ? 'pending_release' : SITE_METALS_TONE[s.state] || 'sold', s.dueSoon ? 'Approved, review due soon' : s.stateLabel);
const siteReportUrl = id => '/api/site-metals/' + id + '/attachments/' + id + '/download?token=' + encodeURIComponent(dlToken());
const siteReportLink = r => r ? el('a', { href: siteReportUrl(r.id), target: '_blank', rel: 'noopener', onclick: e => e.stopPropagation() }, '📎 ' + r.reportNumber) : '—';
const redLines = list => (list || []).map(w => el('div', { style: 'color:var(--danger);font-weight:600' }, '⚠ ' + w));
// The run window: what the site records say about the totes chosen so far (nothing is drawn while no tote is chosen).
function siteMetalsBanner(view) {
  if (!view || (!view.sources.length && !view.untraced.length)) return null;
  if (view.covered) return el('div', { class: 'help', style: 'margin:8px 0;color:var(--accent-text);font-weight:600' },
    '✓ Heavy metals: ' + view.sources.map(s => s.label).join('; ') + ' approved. The “Metals & Nutrients” sample is optional for this run.');
  return el('div', { class: 'sign-box', style: 'border-color:var(--danger)' }, el('h4', {}, '⚠ Heavy metals: not every site and harvest year is approved'),
    ...view.sources.filter(s => !s.ok).map(s => el('div', {}, s.reason + '.')),
    view.untraced.length ? el('div', {}, 'The site, species and harvest year of ' + view.untraced.join(', ') + ' cannot be traced.') : null,
    el('div', { class: 'help' }, 'You can go on, but the “Metals & Nutrients” sample is required, and this run cannot be released until its own heavy-metals results pass or every site, species and harvest year in it is approved.'));
}
// Product Release and Lab results: where the metals of this run stand with the site records.
function siteMetalsRunBox(view, notice) {
  const used = view.used || [], warn = view.sources.flatMap(s => s.warnings);
  return el('div', { class: 'sign-box' }, el('h4', {}, 'Heavy metals: site analysis'),
    notice ? el('div', { style: 'font-weight:600;color:var(--fg-8a5a00);margin-bottom:4px' }, 'ℹ ' + notice) : null,
    ...view.sources.map(s => el('div', { style: 'margin:4px 0' }, el('b', {}, s.label), ' ', siteMetalsBadge(s), ' ',
      s.record ? el('span', {}, siteReportLink(s.record), ' ' + s.record.reportDate + (s.record.reviewDate ? ' · review by ' + s.record.reviewDate : '')) : null,
      s.ok ? null : el('div', { class: 'help' }, s.reason))),
    view.untraced.length ? el('div', { style: 'color:var(--danger)' }, 'Cannot be traced to a site, species and harvest year: ' + view.untraced.join(', ')) : null,
    ...redLines(warn),
    used.length ? el('div', { class: 'help' }, 'Used at release: ' + used.map(u => u.label + ', report ' + u.reportNumber + ' (' + u.reportDate + ')').join('; ')) : null,
    el('div', { class: 'help' }, 'A site analysis is not a result of this lot. The run’s own heavy-metals results come first: a failed one always blocks release.'));
}
async function openSiteMetals() {
  const body = el('div', {}), opened = new Set();          // the cards opened by hand stay open when the list is redrawn
  async function draw() {
    const d = await api('GET', '/site-metals'), isQM = d.canSign;
    body.innerHTML = '';
    body.append(el('div', { class: 'help' }, 'One heavy-metals analysis of finished extract covers all product made from the same site, species and harvest year. It counts for ' + d.reviewMonths
      + ' months from the lab report date. A run with several sites, species or harvest years needs an approved record for each one, or its own passing results.'));
    if (!(d.applicationRate > 0)) body.append(...redLines(['The product application rate is not set (Calculations page), so heavy metals cannot be judged and no record can be approved.']));
    if (isQM) body.append(el('div', { style: 'margin:8px 0' }, el('button', { type: 'button', onclick: () => newSiteMetals(d, null, draw) }, '+ New site metals record')));
    else body.append(el('div', { class: 'help' }, 'Only a Quality Manager can approve or withdraw a record.'));
    // Laid out like Feedstock Inventory's Grouped view: a heading per harvest year (newest first), a title per species, one card per site that opens to its details.
    if (!d.sources.length) { body.append(el('div', { class: 'help' }, 'No feedstock has been checked in yet.')); return; }
    const by = (rows, key) => { const m = new Map(); rows.forEach(s => m.set(key(s), (m.get(key(s)) || []).concat(s))); return [...m]; };
    const totals = rows => rows.length + (rows.length === 1 ? ' site' : ' sites') + ' · ' + rows.filter(s => s.ok).length + ' approved';
    const cards = [];
    const foldBtn = el('button', { type: 'button', class: 'ghost sc-fold', onclick: () => { const open = !cards.some(c => c.open); cards.forEach(c => { c.open = open; }); syncFold(); } });
    const syncFold = () => { foldBtn.textContent = cards.some(c => c.open) ? 'Collapse all' : 'Expand all'; };
    const siteCard = s => {
      const key = [s.year, s.species, s.site].join('|'), warns = (s.warnings || []).length;
      const card = el('details', { class: 'run-row stab-card' },
        el('summary', {}, el('span', { class: 'rr-lot' }, s.year + ' ' + siteName(s.site)), siteMetalsBadge(s),
          el('span', { class: 'rr-sku muted' }, s.record ? 'Report ' + s.record.reportNumber + (s.record.reviewDate ? ' · review by ' + s.record.reviewDate : '') : 'No report yet'),
          el('span', { class: 'rr-flags' }, warns ? el('span', { style: 'color:var(--danger);font-weight:600' }, '⚠ ' + warns + (warns === 1 ? ' warning' : ' warnings')) : null,
            s.waiting.length ? badge('pending_release', s.waiting.length + (s.waiting.length === 1 ? ' run waiting' : ' runs waiting')) : null)),
        el('div', { class: 'rr-body' }, ...redLines(s.warnings),
          el('div', { class: 'summary-line' }, el('span', {}, 'Report: ', siteReportLink(s.record)), sl('Report date', s.record ? s.record.reportDate : '—'), sl('Review by', s.record && s.record.reviewDate || '—'),
            sl('Runs waiting', s.waiting.length ? s.waiting.map(w => w.run).join(', ') : '—')),
          el('div', { style: 'margin:8px 0' }, el('button', { type: 'button', class: 'secondary', onclick: () => openSiteMetalsSource(s, d, draw) }, 'Open record'))));
      card.open = opened.has(key);
      card.addEventListener('toggle', () => { card.open ? opened.add(key) : opened.delete(key); syncFold(); });
      cards.push(card);
      return card;
    };
    body.append(el('div', { style: 'margin:8px 0' }, foldBtn));
    by(d.sources, s => String(s.year)).sort((a, b) => newestYearFirst(a[0], b[0])).forEach(([year, inYear]) => {
      body.append(el('h3', { class: 'month-head' }, year, el('span', { class: 'muted sc-total' }, totals(inYear))));
      by(inYear, s => speciesName(s.species)).sort((a, b) => a[0].localeCompare(b[0])).forEach(([name, rows]) => {
        body.append(el('div', { class: 'sc-species-head' }, el('b', {}, name), el('span', { class: 'muted sc-total' }, totals(rows))));
        rows.sort((a, b) => siteName(a.site).localeCompare(siteName(b.site))).forEach(s => body.append(siteCard(s)));
      });
    });
    syncFold();
  }
  await draw();
  modal('Site metals', body, async () => { if (State.tab === 'release') render(); }, 'Close', { wide: true, xwide: true, noCancel: true });
}
async function openSiteMetalsSource(s0, d, after) {
  const body = el('div', {}), isQM = d.canSign;
  const url = '/site-metals/source?site=' + encodeURIComponent(s0.site) + '&species=' + encodeURIComponent(s0.species) + '&year=' + s0.year;
  async function draw() {
    const s = await api('GET', url);
    const again = async () => { await draw(); await after(); };
    body.innerHTML = '';
    body.append(el('div', { class: 'summary-line' }, el('span', {}, 'Status: ', siteMetalsBadge(s)), sl('Review by', s.record && s.record.reviewDate || '—')));
    if (!s.ok) body.append(el('div', { style: 'margin:6px 0' }, s.reason + '.'));
    body.append(...redLines(s.warnings));
    if (isQM) body.append(el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:8px 0' },
      isQM && el('button', { type: 'button', onclick: () => newSiteMetals(d, { site: s.site, species: s.species, year: s.year }, again) }, '+ New record from a lab report'),
      isQM && s.record && s.record.status === 'approved' && !s.record.withdrawnAt ? el('button', { type: 'button', class: 'secondary', onclick: () => withdrawSiteMetals(s, again) }, 'Withdraw this record…') : null));
    if (s.candidates.length) body.append(el('h4', { style: 'margin:12px 0 4px' }, 'Runs with their own heavy-metals results'), table(['Run', 'Report', 'Can become a site record', ''],
      s.candidates.map(c => [mono(c.run), c.reportNumber ? c.reportNumber + ' · ' + c.reportDate : '—', c.ok ? 'Yes' : el('div', { style: 'white-space:normal;max-width:420px' }, 'No. ' + c.reason),
        c.ok && isQM ? el('button', { type: 'button', class: 'secondary', onclick: () => siteMetalsFromRun(c.runId, again) }, 'Use this run…') : '']), [false, false, false, false]));
    if (s.failedRuns.length) body.append(el('h4', { style: 'margin:12px 0 4px' }, 'Runs that failed their own heavy metals'), table(['Run', 'Failed'], s.failedRuns.map(x => [mono(x.lot), x.failed.join(', ')]), [false, false]));
    const lots = s.affected.flatMap(a => a.lots.map(l => [mono(a.run), a.releaseLabel, mono(l.lot), num(fmt(l.qty)), fgStatusBadge(l.status), a.ownResults ? 'Yes' : 'No']));
    const shipped = s.affected.flatMap(a => a.shipped.map(x => [mono(a.run), mono(x.lot), num(fmt(x.qty)), x.shipment, x.shipDate || '—', x.customer || '—', a.ownResults ? 'Yes' : 'No']));
    body.append(el('h4', { style: 'margin:12px 0 4px' }, 'Product on site made from this source'), lots.length ? table(['Run', 'Release status', 'Lot', 'Units', 'Lot status', 'Own passing metals'], lots, [false, false, false, true, false, false]) : el('div', { class: 'help' }, 'None.'));
    body.append(el('h4', { style: 'margin:12px 0 4px' }, 'Shipped product made from this source (recall list)'), shipped.length ? table(['Run', 'Lot', 'Units', 'Shipment', 'Date', 'Customer', 'Own passing metals'], shipped, [false, false, true, false, false, false, false]) : el('div', { class: 'help' }, 'None.'));
    body.append(el('h4', { style: 'margin:12px 0 4px' }, 'Every record (' + s.history.length + ')'));
    if (!s.history.length) body.append(el('div', { class: 'help' }, 'None yet.'));
    s.history.forEach(r => body.append(el('details', { class: 'accordion' }, el('summary', {}, (r.withdrawnAt ? 'WITHDRAWN' : r.status === 'failed' ? 'FAILED' : 'Approved') + ' · report ' + r.reportNumber + ' · ' + r.reportDate + ' · signed by ' + r.signedBy + ', ' + fmtWhen(r.signedAt)),
      el('div', { class: 'accordion-body' }, el('div', { class: 'summary-line' }, el('span', {}, 'Report: ', siteReportLink(r)), sl('Lab', r.labName), sl('Lab sample ID', r.sampleRef || '—'), sl('Review by', r.reviewDate || '—'), sl('From run', r.sourceRun || '—')),
        r.comment ? el('div', {}, 'Comment: ' + r.comment) : null, r.withdrawnAt ? el('div', { style: 'color:var(--danger)' }, 'Withdrawn by ' + r.withdrawnBy + ', ' + fmtWhen(r.withdrawnAt) + ': ' + r.withdrawnReason) : null,
        siteMetalsResultTable(r.results)))));
  }
  await draw();
  modal('Site metals: ' + s0.label, body, async () => {}, 'Close', { wide: true, xwide: true, noCancel: true });
}
const siteMetalsResultTable = rows => table(['Test', 'Limit', 'Result', 'Loading (kg/ha)', 'Method', 'Status today'], rows.map(x => [x.name, x.specText, x.resultText, x.loadingText || '—', x.method || '—', coaStatusBadge(x)]), [false, false, false, false, false, false]);
function withdrawSiteMetals(s, after) {
  const reason = el('textarea', { rows: 2, placeholder: 'Why can this record no longer be used?' }), pw = el('input', { type: 'password', autocomplete: 'off' });
  modal('Withdraw the site metals record of ' + s.label, el('div', {}, el('div', { class: 'help' }, 'The record stops counting at once. Unsold released product made from this site, species and harvest year goes on Hold (runs with their own passing metals are not affected), and shipped units are listed for recall. '
    + 'A new analysis must pass before the source can be used again. This cannot be undone.'), field(reqLabel('Reason'), reason), field(reqLabel('Password'), pw)),
    async () => { await api('POST', '/site-metals/' + s.record.id + '/withdraw', { reason: reason.value, password: pw.value }); toast('Record withdrawn'); await after(); }, 'Sign and withdraw');
}
// Shared by both ways in: the outcome depends on the results, and the text says so before signing.
const SITE_METALS_ATTEST = 'By signing I confirm this report is an analysis of finished extract made only from this site, species and harvest year. If every heavy metal passes, the record is approved. If any fails, it is recorded as FAILED: '
  + 'the source stops at once and unsold released product made from it goes on Hold.';
function siteMetalsDone(r) { toast(r.state === 'approved' ? 'Site metals record approved' : 'Recorded: ' + r.stateLabel, r.state !== 'approved'); }
async function siteMetalsFromRun(runId, after) {
  const p = await api('GET', '/site-metals/from-run/' + runId);
  const review = el('input', { type: 'date' }), comment = el('textarea', { rows: 2, placeholder: 'Needed when the current record failed or was withdrawn' }), pw = el('input', { type: 'password', autocomplete: 'off' });
  modal('Site metals record from ' + p.run, el('div', {}, el('div', { class: 'summary-line' }, sl('Harvest year, site and species', p.label), sl('Lab', p.labName), sl('Report', p.reportNumber), sl('Report date', p.reportDate), sl('Lab sample ID', p.sampleRef || '—')),
    table(['Test', 'Result'], p.results.map(x => [x.name, x.resultText]), [false, false]),
    el('div', { class: 'help' }, 'The results and a copy of ' + p.filename + ' are taken from the run.'),
    field('Review date (blank = the full review interval)', review), field('Comment', comment), el('div', { class: 'sign-attest' }, SITE_METALS_ATTEST), field(reqLabel('Password'), pw)),
    async () => { siteMetalsDone(await api('POST', '/site-metals', { fromRunId: runId, reviewDate: review.value, comment: comment.value, password: pw.value })); await after(); }, 'Sign', { wide: true });
}
async function newSiteMetals(d, preset, after) {
  const { labs } = await api('GET', '/labs');
  const siteSel = selectFrom('', [['', '— site —'], ...activeSites().map(s => [s.code, s.name])]), spSel = selectFrom('', [['', '— species —'], ...(State.ref.species || []).filter(s => s.code !== 'MIX').map(s => [s.code, speciesName(s.code)])]);
  if (preset) {
    if (![...siteSel.options].some(o => o.value === preset.site)) siteSel.append(el('option', { value: preset.site }, siteName(preset.site)));
    siteSel.value = preset.site; spSel.value = preset.species;
  }
  const year = el('input', { type: 'number', min: 2000, max: Number(todayStr().slice(0, 4)), step: 1, placeholder: 'Year the feedstock was harvested', value: preset ? preset.year : '' });
  const lab = el('input', { list: 'dl_site_lab', placeholder: 'Laboratory' }), labList = el('datalist', { id: 'dl_site_lab' }, ...labs.filter(l => l.active).map(l => el('option', { value: l.name })));
  const rep = el('input', {}), rdate = el('input', { type: 'date', max: todayStr() }), sref = el('input', { placeholder: 'Lab’s own sample ID (optional)' });
  const review = el('input', { type: 'date' }), comment = el('textarea', { rows: 2, placeholder: 'Needed when the current record failed or was withdrawn' }), pw = el('input', { type: 'password', autocomplete: 'off' });
  const file = el('input', { type: 'file', accept: '.pdf,image/*' }), msg = el('div', { class: 'help' });
  const lines = d.specs.map(s => ({ s, value: el('input', { placeholder: '0.5 or <0.05', style: 'width:120px', 'aria-label': s.name + ' result' }), unit: selectFrom('', [['ppm', 'ppm'], ['mg/kg', 'mg/kg'], ['ppb', 'ppb'], ['%', '%']]), method: el('input', { value: s.method || '', style: 'width:140px', 'aria-label': s.name + ' method' }) }));
  file.addEventListener('change', async () => {
    const f = file.files[0]; if (!f) return;
    msg.style.color = ''; msg.textContent = 'Reading the report…';
    try {
      const r = await api('POST', '/site-metals/scan', { filename: f.name, dataB64: await fileB64(f) });
      if (!lab.value && r.lab) lab.value = r.lab;
      if (!rep.value) rep.value = r.reportNumber || '';
      if (!rdate.value) rdate.value = r.reportDate || '';
      if (!sref.value) sref.value = r.sampleRef || '';
      let n = 0;
      r.rows.forEach(x => {
        const l = lines.find(y => y.s.code === x.specCode); if (!l) return;
        l.value.value = x.value; if (x.method) l.method.value = x.method; n++;
        const o = [...l.unit.options].find(y => y.value.toLowerCase() === (x.unit || '').toLowerCase());
        if (o) l.unit.value = o.value;
      });
      msg.textContent = 'Read ' + n + ' heavy-metals result' + (n === 1 ? '' : 's') + (r.warnings.length ? '. ' + r.warnings.join(' ') : '') + '. Check every value and unit against the report before signing.';
    } catch (e) { msg.style.color = 'var(--danger)'; msg.textContent = e.message; }
  });
  modal('New site metals record', el('div', {},
    el('div', { class: 'form-row' }, field(reqLabel('Site'), siteSel), field(reqLabel('Species'), spSel), field(reqLabel('Harvest year'), year)),
    field(reqLabel('Lab report'), file), msg,
    el('div', { class: 'form-row' }, field(reqLabel('Laboratory'), el('div', {}, lab, labList)), field(reqLabel('Report number'), rep), field(reqLabel('Report date'), rdate)),
    el('div', { class: 'form-row' }, field('Lab sample ID', sref), field('Review date (blank = ' + d.reviewMonths + ' months after the report)', review)),
    table(['Heavy metal', 'Limit', 'Result', 'Unit', 'Method'], lines.map(l => [l.s.name, l.s.specText, l.value, l.unit, l.method]), [false, false, false, false, false]),
    el('div', { class: 'help' }, 'Enter results exactly as reported. A blank test is a missing result: nothing is filled in for you, and a record with a missing metal cannot be approved.'),
    field('Comment', comment), el('div', { class: 'sign-attest' }, SITE_METALS_ATTEST), field(reqLabel('Password'), pw)),
    async () => {
      const f0 = file.files[0]; if (!f0) throw new Error('Attach the lab report.');
      const f = await prepareUpload(f0);
      siteMetalsDone(await api('POST', '/site-metals', { site: siteSel.value, species: spSel.value, harvestYear: year.value, labName: lab.value, reportNumber: rep.value, reportDate: rdate.value, sampleRef: sref.value, reviewDate: review.value,
        comment: comment.value, password: pw.value, filename: f.name, dataB64: await fileB64(f),
        results: lines.filter(l => l.value.value.trim()).map(l => ({ specCode: l.s.code, value: l.value.value, unit: l.unit.value, method: l.method.value })) }));
      await after();
    }, 'Sign', { wide: true });
}

/* ---------------- Loss reports (KW-99) ---------------- */
// A loss report records product that was lost (feedstock, in-process product or finished product): what, when, who, why, what happened to it. The SERVER owns the rules (the list of
// stages / kinds / causes in `refdata`, who may confirm and close, the repeat rule, the hash-chained audit trail); these functions only draw it and send the signatures.
// A report never moves stock: the tote / lot is written off through the usual screens.
const LOSS_STATUS = { open: ['hold', 'Open'], confirmed: ['wip', 'Confirmed'], closed: ['on_hand', 'Closed'] };
const lossStatusBadge = s => { const [c, t] = LOSS_STATUS[s] || ['sold', s || '—']; return badge(c, t); };
const lossKinds = () => (State.ref && State.ref.lossKinds) || [{ code: 'feedstock', name: 'Feedstock', unit: 'kg' }, { code: 'in_process', name: 'In-process product', unit: 'L' }, { code: 'finished', name: 'Finished product', unit: 'L' }];
const lossKindOf = code => lossKinds().find(k => k.code === code) || null;
const lossNum = n => n == null ? '—' : Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 });
const lossKindName = l => (lossKindOf(l.lostKind) || {}).name || l.lostKind || '—';
const lossQtyText = l => lossNum(l.qty) + ' ' + (l.unit || (lossKindOf(l.lostKind) || {}).unit || '');
const lossWhen = s => s ? String(s).replace('T', ' ') : '—';
const lossYesNo = x => x === true || x === 'yes' ? 'Yes' : x === false || x === 'no' ? 'No' : '—';
const lossCauseOptions = () => (State.ref && State.ref.lossCauses || []).map(c => [String(c.id), c.name]);
const LOSS_AGE_OLD_DAYS = 7, LOSS_AGE_LATE_DAYS = 30;          // colour of the age number in the list only (amber, then red); nothing is calculated from them
function lossAgeCell(l) {
  if (l.status === 'closed' || l.ageDays == null) return el('span', { class: 'muted' }, '—');
  return el('span', { class: 'loss-age' + (l.ageDays >= LOSS_AGE_LATE_DAYS ? ' late' : l.ageDays >= LOSS_AGE_OLD_DAYS ? ' old' : ''), title: 'Days since the report was opened, while it is not closed' }, String(l.ageDays));
}
function lossLinks(l) {
  const out = [];
  if (l.processingLot) out.push('Run ' + l.processingLot);
  if (l.toteLot) out.push('Tote ' + l.toteLot);
  if (l.fgLotNumber) out.push('Lot ' + l.fgLotNumber);
  if (!out.length && l.refText) out.push(l.refText);
  return out;
}
const lossSummary = () => api('GET', '/losses/summary').then(x => x.byRun || {}).catch(() => ({}));
function lossQtyParts(s) {
  const parts = [];
  if (s.feedstockKg > 0) parts.push(lossNum(s.feedstockKg) + ' kg');
  if (s.productL > 0) parts.push(lossNum(s.productL) + ' L');
  return parts.join(' + ');
}
// "Loss 3,882 kg · 1 open" on a run card; a click lists the run's reports.
function lossBadge(sum, runId, lot) {
  const s = sum && sum[String(runId)];
  if (!s || !s.count) return null;
  return el('span', { class: 'badge low loss-badge', role: 'button', tabindex: '0', title: s.count + ' loss report(s)' + (s.open ? ', ' + s.open + ' not closed yet' : '') + ' (click to list them)',
    onclick: () => openRunLosses(runId, lot) }, 'Loss ' + (lossQtyParts(s) || s.count + ' report(s)') + (s.open ? ' · ' + s.open + ' open' : ''));
}
function lossLine(s) {          // the same, as a small note under a status badge (Product Release)
  if (!s || !s.count) return null;
  return el('div', { class: 'hold-why loss-line', title: s.count + ' loss report(s)' }, 'Loss: ' + (lossQtyParts(s) || s.count + ' report(s)') + (s.open ? ' · ' + s.open + ' open' : ''));
}
function lossRunBanner(run) {
  if (!run.lossReportId) return null;
  const m = run.lossMissing, missing = Array.isArray(m) ? m.join('; ') : (m ? String(m) : '');
  return el('div', { class: 'loss-banner' }, el('b', {}, 'Finished as a loss. '), 'No product was packaged and the run has no sign-off; Quality decides on the loss report. ',
    el('button', { type: 'button', class: 'secondary', onclick: () => openLossReport(run.lossReportId) }, 'Open the loss report'),
    missing ? el('div', { class: 'help' }, 'Required fields still blank when the run was finished: ' + missing) : null);
}
// The loss reports of one run (Product Release window, run card badge).
async function lossesBox(runId) {
  let list = [];
  try { list = (await api('GET', '/losses?runId=' + runId)).losses || []; } catch (e) { return el('div', { class: 'sign-box' }, el('h4', {}, 'Losses'), el('div', { class: 'error' }, e.message)); }
  return el('div', { class: 'sign-box' }, el('h4', {}, 'Losses reported against this run (' + list.length + ')'),
    list.length ? table(['Report', 'Found', 'What', 'Cause', 'Status', ''], list.map(l => [mono(l.reportNo), lossWhen(l.foundAt), lossKindName(l) + ' · ' + lossQtyText(l), l.causeName || '—', lossStatusBadge(l.status),
      rowActions([['Open', () => openLossReport(l.id)]])]), [false, false, false, false, false, false]) : el('div', { class: 'help' }, 'No loss has been reported for this run.'),
    mayChange() && el('div', { style: 'margin-top:8px' }, el('button', { type: 'button', class: 'secondary', onclick: () => newLossReport({ runId }) }, 'Report a loss…')));
}
async function openRunLosses(runId, lot) {
  modal('Losses — ' + (lot || 'run'), await lossesBox(runId), async () => { render(); }, 'Close', { wide: true, noCancel: true });
}
// A run finished as a loss has no review or release to sign.
async function openNoOutputRun(d, id) {
  const body = el('div', {});
  body.append(el('div', { class: 'summary-line' }, sl('Run', d.lot), sl('Product', skuName(d.sku)), el('span', {}, 'Status: ', releaseBadge('no_output')),
    sl('Finalized', fmtWhen(d.finalizedAt) + (d.finalizedBy ? ' by ' + d.finalizedBy : ''))));
  body.append(el('div', { class: 'release-status danger' }, el('div', { class: 'rs-head' }, badge('low', 'No product (loss)')),
    el('div', { class: 'rs-line' }, 'This run was finished as a loss, so no finished goods were made and there is no production-log review or release to sign. The Quality Manager decides on it by closing the loss report.')));
  body.append(await lossesBox(id));
  if (d.run) body.append(el('div', { style: 'margin:6px 0' }, el('button', { type: 'button', class: 'secondary', onclick: () => openProcessLog(d.run) }, '📋 Open full process log')));
  if ((d.events || []).length) {
    body.append(el('h3', { style: 'margin:14px 0 6px;font-size:14px' }, 'Audit trail'));
    body.append(el('div', { class: 'tablewrap' }, el('table', {},
      el('thead', {}, el('tr', {}, ...['#', 'When', 'Event', 'Signed by', 'Statement / comment'].map(h => el('th', {}, h)))),
      el('tbody', {}, ...d.events.map(e => el('tr', {}, el('td', { class: 'muted' }, e.id), el('td', { class: 'muted' }, fmtWhen(e.at)), el('td', {}, el('b', {}, RELEASE_EVENTS[e.type] || e.type)),
        el('td', {}, e.user || '—', e.capacity ? el('div', { class: 'muted' }, e.capacity) : null), el('td', {}, e.meaning || '', e.comment ? el('div', {}, '“' + e.comment + '”') : null)))))));
  }
  modal('Product release — ' + d.lot, body, async () => { render(); }, 'Close', { wide: true, noCancel: true });
}

/* The Losses tab: every report, the ones not closed first with their age. */
const LOSS_FILTERS = [['notclosed', 'Not closed'], ['open', 'Open'], ['confirmed', 'Confirmed'], ['closed', 'Closed'], ['all', 'All']];
async function pageLosses(v) {
  State.lossFilter = State.lossFilter || 'notclosed';
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'Loss Reports'),
    el('div', { class: 'actions' }, mayChange() && el('button', { onclick: () => newLossReport({}) }, '+ New loss report'))));
  const d = await api('GET', '/losses');
  const thr = d.thresholds || {};
  v.append(el('div', { class: 'help', style: 'margin-bottom:10px' },
    'A loss report records product that was lost: what, when, who, why and what happened to it. A Production Manager confirms it, then a Quality Manager closes it. A report is required for a loss above '
    + lossNum(thr.feedstockKg != null ? thr.feedstockKg : settingValue('loss_report_min_feedstock_kg', 0)) + ' kg of feedstock or '
    + lossNum(thr.productL != null ? thr.productL : settingValue('loss_report_min_product_l', 0)) + ' L of product (Calculations > Loss reports); a smaller loss can still be reported. A report does not change stock.'));
  const filterSel = selectFrom('', LOSS_FILTERS, () => { State.lossFilter = filterSel.value; draw(); });
  filterSel.value = State.lossFilter;
  const countEl = el('span', { class: 'muted' });
  v.append(el('div', { class: 'toolbar' }, el('span', {}, 'Show'), filterSel, countEl));
  const host = el('div', {});
  v.append(host);
  function draw() {
    const f = State.lossFilter;
    const rows = (d.losses || []).filter(l => f === 'all' || (f === 'notclosed' ? l.status !== 'closed' : l.status === f));
    countEl.textContent = rows.length + ' report' + (rows.length === 1 ? '' : 's');
    host.replaceChildren(table(['Report', 'Found', 'Age (days)', 'Stage', 'What', 'Cause', 'Linked to', 'Status', ''],
      rows.map(l => [mono(l.reportNo), lossWhen(l.foundAt), lossAgeCell(l), l.stage || '—', lossKindName(l) + ' · ' + lossQtyText(l), l.causeName || '—', lossLinks(l).join(' · ') || '—',
        el('div', {}, lossStatusBadge(l.status), l.reportable === false ? el('div', { class: 'hold-why', title: 'The quantity was at or below the reporting threshold when the report was opened' }, 'Not required') : null),
        rowActions([['Open', () => openLossReport(l.id)]])]),
      [false, false, 'center', false, false, false, false, false, false], i => openLossReport(rows[i].id)));
  }
  draw();
}

/* One report: the details, the steps, the audit events, the recall trace of its run, and the signatures its status allows. A closed report is read-only. */
async function openLossReport(id) {
  const d = await api('GET', '/losses/' + id);
  const l = d.loss, me = d.me || {}, rep = d.repeat || {};
  const body = el('div', {});
  const refresh = async () => {
    body.closest('.modal-bg')?.remove();
    try { State.ref = await api('GET', '/refdata'); } catch (e) { /* the tab count catches up on the next load */ }
    await openLossReport(id);
  };
  body.append(el('div', { class: 'summary-line' }, sl('Report', mono(l.reportNo)), el('span', {}, 'Status: ', lossStatusBadge(l.status)),
    l.reportable === false ? el('span', { class: 'pill', title: 'The quantity was at or below the reporting threshold when the report was opened' }, 'Report not required') : null,
    l.status !== 'closed' && l.ageDays != null ? sl('Age', l.ageDays + ' day' + (l.ageDays === 1 ? '' : 's')) : null));
  const unit = l.lostKind === 'feedstock' ? 'kg' : 'L';
  const links = lossLinks(l);
  const rows = [
    ['Stage', l.stage || '—'],
    ['What was lost', lossKindName(l) + ' · ' + lossQtyText(l)],
    l.confirmedQty != null && Number(l.confirmedQty) !== Number(l.qty) ? ['Quantity confirmed by Production', lossNum(l.confirmedQty) + ' ' + (l.unit || unit)] : null,
    ['Happened', lossWhen(l.occurredAt)], ['Found', lossWhen(l.foundAt)],
    ['Cause', (l.causeName || '—') + (l.confirmedCauseName && l.confirmedCauseName !== l.causeName ? ' (confirmed as ' + l.confirmedCauseName + ')' : '')],
    ['Description', el('div', { style: 'white-space:pre-wrap' }, l.description || '—')],
    ['Disposal', (l.disposalRoute || '—') + (l.disposalOther ? ': ' + l.disposalOther : '')],
    ['Other product may be affected', lossYesNo(l.mayAffectOther)],
    ['Linked to', links.length ? links.join(' · ') : '—'],
    l.correctsNo ? ['Corrects report', el('button', { type: 'button', class: 'secondary', onclick: () => openLossReport(l.correctsId) }, l.correctsNo)] : null,
    ['Reported by', (l.openedBy || '—') + (l.openedAt ? ' · ' + fmtWhen(l.openedAt) : '')],
    ['Reporting threshold', l.thresholdUsed == null ? (l.reportable === false ? 'Not required' : 'Required')
      : (l.reportable === false ? 'At or below ' : 'Above ') + lossNum(l.thresholdUsed) + ' ' + unit + ' when opened: a report was ' + (l.reportable === false ? 'not ' : '') + 'required'],
  ].filter(Boolean);
  body.append(table(['Field', 'Value'], rows));

  const fieldsText = f => Object.entries(f || {}).filter(([, x]) => x !== null && x !== undefined && x !== '' && typeof x !== 'object').map(([k, x]) => humanKey(k) + ': ' + (lossYesNo(x) !== '—' ? lossYesNo(x) : x)).join(' · ');
  const stepName = s => s === 'confirm' ? 'Confirmed by Production' : s === 'close' ? 'Closed by Quality' : s;
  body.append(el('h4', { style: 'margin:12px 0 4px' }, 'Signatures'));
  body.append((l.steps || []).length ? table(['When', 'Step', 'By', 'Note', 'Recorded'],
    l.steps.map(s => [fmtWhen(s.at), stepName(s.step), el('span', {}, s.by || '—', s.capacity ? el('div', { class: 'muted' }, s.capacity) : null), s.note || '—', fieldsText(s.fields) || '—']), [false, false, false, false, false])
    : el('div', { class: 'help' }, 'Not confirmed yet.'));
  if (l.close) {
    const c = l.close;
    body.append(el('h4', { style: 'margin:12px 0 4px' }, 'Quality close-out'));
    body.append(table(['Field', 'Value'], [
      ['Non-conformance', lossYesNo(c.nonconformance)],
      ['Other lots affected', lossYesNo(c.otherLotsAffected) + (c.otherLotsNote ? ': ' + c.otherLotsNote : '')],
      ['Corrective action required', lossYesNo(c.capaRequired)],
      c.capaRequired ? ['Corrective action', el('div', { style: 'white-space:pre-wrap' }, c.capaText || '—')] : null,
      c.capaRequired ? ['Owner / due date', (c.capaOwner || '—') + ' · ' + (c.capaDue || '—')] : null].filter(Boolean)));
  }
  if (d.recall) {
    const open = l.status === 'confirmed' && me.canClose;
    body.append(el('details', { class: 'accordion', ...(open ? { open: '' } : {}) }, el('summary', {}, 'Where did the product of run ' + (l.processingLot || '') + ' go? (' + ((d.recall.customers || []).length) + ' customer(s))'),
      el('div', { class: 'accordion-body' }, recallReportBody(d.recall, l.processingLot || ''))));
  } else if (l.status !== 'closed') {
    body.append(el('div', { class: 'help', style: 'margin:8px 0' }, 'This loss is not linked to a production run, so there is no automatic trace: check by hand whether other product could be affected.'));
  }

  // A signature: the controls, the password (re-checked by the server) and the button. A refused signature (wrong password, wrong role, wrong state) shows the server's message and nothing changes.
  function lossSignBox(title, attest, controls, doSign, button) {
    const pw = el('input', { type: 'password', autocomplete: 'off', placeholder: 'Re-enter your password to sign' });
    const err = el('div', { class: 'error' });
    const btn = el('button', { type: 'button' }, button);
    btn.addEventListener('click', async () => {
      err.textContent = ''; btn.disabled = true;
      try { await doSign(pw.value); toast('Signature recorded'); await refresh(); }
      catch (e) { err.textContent = e.message; btn.disabled = false; }
    });
    return el('div', { class: 'sign-box', 'data-sign': '1' }, el('h4', {}, title), el('div', { class: 'sign-attest' }, attest), ...controls, field(reqLabel('Password'), pw), err, btn);
  }
  function confirmBox() {
    const qty = el('input', { type: 'number', min: '0', step: 'any', placeholder: 'Leave blank to keep ' + lossQtyText(l) });
    const cause = selectFrom('', [['', 'Keep: ' + (l.causeName || '—')], ...lossCauseOptions()]);
    const note = el('textarea', { rows: '2', placeholder: 'Note (optional)' });
    return lossSignBox('Production confirmation', 'By signing I confirm that this loss happened as described (or as corrected here) and that the quantity and cause are right. The original entry stays on record.',
      [el('div', { class: 'form-row' }, field('Corrected quantity (' + (l.unit || unit) + ')', qty), field('Corrected cause', cause)), field('Note', note)],
      async pw => {
        if (qty.value !== '' && !(Number(qty.value) > 0)) throw new Error('The corrected quantity must be a number above 0.');
        await api('POST', '/losses/' + id + '/confirm', { password: pw, qty: qty.value === '' ? undefined : Number(qty.value), causeId: cause.value ? Number(cause.value) : undefined, note: note.value.trim() || undefined });
      }, 'Sign confirmation');
  }
  function closeBox() {
    const yesNo = () => selectFrom('', [['', 'Choose…'], ['yes', 'Yes'], ['no', 'No']]);
    const nc = yesNo(), other = yesNo();
    const otherNote = el('textarea', { rows: '2', placeholder: 'Which lots or product, and what was checked' });
    const needed = !!rep.needed;
    const capa = el('input', { type: 'checkbox' }); capa.checked = needed; capa.disabled = needed;
    const capaText = el('textarea', { rows: '3', placeholder: 'The corrective action that will be taken' });
    const capaOwner = el('input', { placeholder: 'Who is responsible' });
    const capaDue = el('input', { type: 'date' });
    const capaFields = el('div', {}, field(reqLabel('Corrective action'), capaText), el('div', { class: 'form-row' }, field(reqLabel('Owner'), capaOwner), field(reqLabel('Due date'), capaDue)));
    const sync = () => capaFields.classList.toggle('hidden', !capa.checked);
    capa.addEventListener('change', sync); sync();
    const row = el('label', { class: 'perm-item' + (capa.checked ? ' on' : '') }, capa, el('span', { class: 'perm-text' }, el('b', {}, 'A corrective action is required'),
      el('small', {}, needed ? 'Forced on: this cause keeps coming back (see above).' : 'Tick when something has to change so this does not happen again.')));
    capa.addEventListener('change', () => row.classList.toggle('on', capa.checked));
    const note = el('textarea', { rows: '2', placeholder: 'Note (optional)' });
    const windowDays = rep.windowDays != null ? rep.windowDays : settingValue('loss_repeat_days', 180);
    const repeatNote = needed ? el('div', { class: 'loss-repeat' }, el('b', {}, 'Repeated cause. '), 'This is report ' + rep.count + ' with the cause “' + (rep.cause || l.causeName || '') + '” at the stage “' + (rep.stage || l.stage || '')
        + '” within ' + windowDays + ' days, so a corrective action must be recorded before it can be closed.')
      : (rep.count > 1 ? el('div', { class: 'help' }, 'Reports with this cause and stage in the last ' + windowDays + ' days, including this one: ' + rep.count + '.') : null);
    return lossSignBox('Quality close-out', 'By signing I confirm I have assessed this loss (including the trace above) and that the answers below are right. A closed report cannot be changed.',
      [repeatNote, el('div', { class: 'form-row' }, field(reqLabel('Non-conformance?'), nc), field(reqLabel('Other lots affected?'), other)), field('If other lots are affected: which, and what was checked', otherNote),
        el('div', { class: 'perm-list', style: 'margin:8px 0' }, row), capaFields, field('Note', note)],
      async pw => {
        if (!nc.value) throw new Error('Say whether this is a non-conformance.');
        if (!other.value) throw new Error('Say whether other lots are affected.');
        if (capa.checked && !capaText.value.trim()) throw new Error('Describe the corrective action.');
        if (capa.checked && !capaOwner.value.trim()) throw new Error('Say who is responsible for the corrective action.');
        if (capa.checked && !capaDue.value) throw new Error('Enter the due date of the corrective action.');
        await api('POST', '/losses/' + id + '/close', { password: pw, nonconformance: nc.value, otherLotsAffected: other.value, otherLotsNote: otherNote.value.trim() || undefined,
          capaRequired: capa.checked, capaText: capa.checked ? capaText.value.trim() : undefined, capaOwner: capa.checked ? (capaOwner.value.trim() || undefined) : undefined,
          capaDue: capa.checked ? (capaDue.value || undefined) : undefined, note: note.value.trim() || undefined });
      }, 'Sign and close the report');
  }
  if (l.status === 'open') body.append(me.canConfirm ? confirmBox() : el('div', { class: 'help sign-box' }, 'Waiting for confirmation by a Production Manager. You do not have confirm permission.'));
  else if (l.status === 'confirmed') body.append(me.canClose ? closeBox() : el('div', { class: 'help sign-box' }, 'Confirmed. Waiting for the Quality Manager to close it. You do not have close permission.'));
  else body.append(el('div', { class: 'help' }, 'This report is closed and cannot be changed. If something in it was wrong, file a correction: it is a new report that points at this one.'));

  body.append(el('h3', { style: 'margin:14px 0 6px;font-size:14px' }, 'Audit trail'));
  body.append((d.events || []).length ? el('div', { class: 'tablewrap' }, el('table', {},
    el('thead', {}, el('tr', {}, ...['When', 'Event', 'By', 'Comment', 'Entry hash'].map(h => el('th', {}, h)))),
    el('tbody', {}, ...d.events.map(e => el('tr', {}, el('td', { class: 'muted' }, fmtWhen(e.at)), el('td', {}, el('b', {}, RELEASE_EVENTS[e.type] || e.type)),
      el('td', {}, e.user || '—', e.capacity ? el('div', { class: 'muted' }, e.capacity) : null), el('td', {}, e.comment ? '“' + e.comment + '”' : ''),
      el('td', { class: 'hashtxt', title: e.entryHash || '' }, shortHash(e.entryHash)))))))
    : el('div', { class: 'help' }, 'No events yet.'));
  if (mayChange()) body.append(el('div', { style: 'margin-top:8px' }, el('button', { type: 'button', class: 'secondary', onclick: () => newLossReport({ correctsId: l.id, from: l }) }, 'File a correction…')));
  body.append(el('div', { class: 'help', style: 'margin-top:6px' }, 'A loss report does not change stock. To take a tote or a finished-goods lot out of inventory, use “Dispose / write off” on Feedstock Inventory or Finished Goods.'));
  modal('Loss report — ' + l.reportNo, body, async () => { render(); }, 'Close', { wide: true, noCancel: true });
}

/* Open a loss report. opts: runId / toteId / fgLotId pre-select what it is about; `from` (an earlier report) pre-fills a correction; onCreated(loss) replaces the default (open the new report). */
async function newLossReport(opts = {}) {
  const from = opts.from || null;
  const L = { run: null, tote: null, fg: null };
  const picker = placeholder => {
    const filter = el('input', { placeholder: 'Type to filter the list…' });
    const sel = el('select', {});
    let items = [];
    const fill = () => {
      const q = filter.value.trim().toLowerCase(), keep = sel.value;
      sel.replaceChildren(el('option', { value: '' }, placeholder), ...items.filter(i => !q || i.label.toLowerCase().includes(q) || String(i.id) === keep).map(i => el('option', { value: String(i.id) }, i.label)));
      sel.value = keep;
    };
    filter.addEventListener('input', fill);
    return { box: el('div', {}, filter, sel), set(list, pre) { items = list; fill(); if (pre != null) sel.value = String(pre); }, value: () => sel.value ? Number(sel.value) : null };
  };
  const runPick = picker('Choose the production run…'), totePick = picker('Choose the feedstock tote…'), fgPick = picker('Choose the finished-goods lot…');
  const textInp = el('input', { placeholder: 'What was lost, and where (for example "tank 3 in the wash room")', value: from && !from.processingLot && !from.toteLot && !from.fgLotNumber ? (from.refText || '') : '' });
  async function ensure(kind) {
    try {
      if (kind === 'run' && !L.run) {
        const [a, b] = await Promise.all([api('GET', '/production'), api('GET', '/production/drafts')]);
        L.run = [...(b.drafts || []).map(x => ({ id: x.id, label: x.processingLot + (x.runDate ? ' · ' + x.runDate : '') + ' (in progress)' })), ...(a.runs || []).map(x => ({ id: x.id, label: x.processingLot + (x.runDate ? ' · ' + x.runDate : '') }))];
        runPick.set(L.run, opts.runId != null ? opts.runId : from && from.runId);
      } else if (kind === 'tote' && !L.tote) {
        L.tote = (await api('GET', '/totes')).totes.slice().sort((x, y) => String(y.lot).localeCompare(String(x.lot)))
          .map(x => ({ id: x.id, label: x.lot + ' · ' + statusLabel(x.status) + (x.avgWeightKg != null ? ' · ' + fmt(x.avgWeightKg, 0) + ' kg' : '') }));
        totePick.set(L.tote, opts.toteId != null ? opts.toteId : from && from.toteId);
      } else if (kind === 'fg' && !L.fg) {
        L.fg = (await api('GET', '/fg')).fg.slice().sort((x, y) => String(y.lot).localeCompare(String(x.lot)))
          .map(x => ({ id: x.id, label: x.lot + ' · ' + x.packageSize + ' · ' + fgStatusLabel(x.status) + ' · ' + fmt(x.qty) + ' on hand' }));
        fgPick.set(L.fg, opts.fgLotId != null ? opts.fgLotId : from && from.fgLotId);
      }
    } catch (e) { toast('The list could not be loaded: ' + e.message, true); }
  }
  const linkSel = selectFrom('', [['run', 'A production run'], ['tote', 'A feedstock tote'], ['fg', 'A finished-goods lot'], ['text', 'Something else (describe it)']]);
  linkSel.value = opts.toteId != null || (from && from.toteId) ? 'tote' : opts.fgLotId != null || (from && from.fgLotId) ? 'fg' : opts.runId != null || (from && from.runId) ? 'run'
    : from && from.refText ? 'text' : 'run';
  const blocks = { run: runPick.box, tote: totePick.box, fg: fgPick.box, text: textInp };
  const showLink = async () => { Object.entries(blocks).forEach(([k, n]) => n.classList.toggle('hidden', k !== linkSel.value)); await ensure(linkSel.value); };
  linkSel.addEventListener('change', showLink);
  await showLink();

  const stageSel = selectFrom('', [['', 'Choose the stage…'], ...(State.ref.lossStages || []).map(s => [s, s])]);
  const kindSel = selectFrom('', [['', 'Choose…'], ...lossKinds().map(k => [k.code, k.name + ' (' + k.unit + ')'])]);
  const qty = el('input', { type: 'number', min: '0', step: 'any', placeholder: 'Quantity lost' });
  const unitEl = el('span', { class: 'muted' }, '');
  const thrNote = el('div', { class: 'help' });
  function syncQty() {
    const k = lossKindOf(kindSel.value);
    unitEl.textContent = k ? k.unit : '';
    const q = Number(qty.value);
    if (!k || !(q > 0)) { thrNote.textContent = ''; thrNote.className = 'help'; return; }
    const thr = Number(k.code === 'feedstock' ? settingValue('loss_report_min_feedstock_kg', 0) : settingValue('loss_report_min_product_l', 0)) || 0;
    const needed = q > thr;
    thrNote.className = 'help' + (needed ? ' loss-required' : '');
    thrNote.textContent = needed ? 'Report required for losses above ' + lossNum(thr) + ' ' + k.unit + (thr === 0 ? ' (every loss).' : '.')
      : 'Below the reporting threshold (' + lossNum(thr) + ' ' + k.unit + '): a report is not required, but you can still file one.';
  }
  kindSel.addEventListener('change', syncQty); qty.addEventListener('input', syncQty);
  const split = s => s ? [String(s).slice(0, 10), String(s).length > 10 ? String(s).slice(11, 16) : ''] : ['', ''];
  const [od, ot] = split(from && from.occurredAt), [fd, ft] = split(from && from.foundAt);
  const occDate = el('input', { type: 'date', max: todayStr(), value: od }), occTime = el('input', { type: 'time', value: ot });
  const foundDate = el('input', { type: 'date', max: todayStr(), value: fd || todayStr() }), foundTime = el('input', { type: 'time', value: ft });
  const causeSel = selectFrom('', [['', 'Choose the cause…'], ...lossCauseOptions()]);
  const description = el('textarea', { rows: '3', placeholder: 'What happened, in plain words' }, '');
  const dispSel = selectFrom('', [['', 'Choose…'], ...(State.ref.lossDisposal || []).map(x => [x, x])]);
  const dispOther = el('input', { placeholder: 'Describe the disposal route', class: 'hidden' });
  dispSel.addEventListener('change', () => dispOther.classList.toggle('hidden', dispSel.value !== 'Other'));
  const mayAffect = el('input', { type: 'checkbox' });
  const mayRow = el('label', { class: 'perm-item' }, mayAffect, el('span', { class: 'perm-text' }, el('b', {}, 'Product on hand or already shipped may be affected'),
    el('small', {}, 'Tick when the cause could also have touched other product (the same equipment, feedstock or batch). Quality looks at this when closing the report.')));
  mayAffect.addEventListener('change', () => mayRow.classList.toggle('on', mayAffect.checked));
  const correctsSel = selectFrom('', [['', 'No: this is a new loss']]);
  try {
    const all = (await api('GET', '/losses')).losses || [];
    correctsSel.append(...all.map(x => el('option', { value: String(x.id) }, x.reportNo + ' · ' + (x.stage || '') + ' · ' + lossQtyText(x))));
    if (opts.correctsId != null) correctsSel.value = String(opts.correctsId);
  } catch (e) { /* the optional link is simply not offered */ }
  const pw = el('input', { type: 'password', autocomplete: 'off', placeholder: 'Re-enter your password to sign' });
  if (from) {
    stageSel.value = from.stage || ''; kindSel.value = from.lostKind || ''; qty.value = from.qty != null ? from.qty : ''; causeSel.value = from.causeId != null ? String(from.causeId) : '';
    description.value = from.description || ''; dispSel.value = from.disposalRoute || '';
    if (from.disposalRoute === 'Other') { dispOther.classList.remove('hidden'); dispOther.value = from.disposalOther || ''; }
    mayAffect.checked = !!from.mayAffectOther; mayRow.classList.toggle('on', mayAffect.checked);
  } else if (opts.toteId != null) kindSel.value = 'feedstock';
  else if (opts.fgLotId != null) kindSel.value = 'finished';
  syncQty();
  const isPm = !!(State.user && State.user.isProductionManager);
  const body = el('div', {},
    from ? el('div', { class: 'help' }, 'This is a correction of ' + from.reportNo + '. It is a new report; the earlier one stays as it is.') : null,
    el('div', { class: 'help' }, isPm ? 'You are a Production Manager: filing this report also records your confirmation. A Quality Manager then closes it.'
      : 'A Production Manager confirms the report, then a Quality Manager closes it.'),
    field(reqLabel('What is the loss about?'), el('div', {}, linkSel, runPick.box, totePick.box, fgPick.box, textInp)),
    el('div', { class: 'form-row' }, field(reqLabel('Stage'), stageSel), field(reqLabel('What was lost'), kindSel)),
    field(reqLabel('Quantity'), el('div', { class: 'loss-qty' }, qty, unitEl)), thrNote,
    el('div', { class: 'form-row' },
      field(reqLabel('When it happened (date, time optional)'), el('div', { class: 'loss-datetime' }, occDate, occTime)),
      field(reqLabel('When it was found (date, time optional)'), el('div', { class: 'loss-datetime' }, foundDate, foundTime))),
    field(reqLabel('Cause'), causeSel), field(reqLabel('Description'), description),
    el('div', { class: 'form-row' }, field(reqLabel('What happened to the product'), el('div', {}, dispSel, dispOther)), field('Corrects an earlier report?', correctsSel)),
    el('div', { class: 'perm-list', style: 'margin:8px 0' }, mayRow),
    field(reqLabel('Password'), pw));
  modal('New loss report', body, async () => {
    const payload = {};
    const link = linkSel.value;
    if (link === 'run') { payload.runId = runPick.value(); if (!payload.runId) throw new Error('Choose the production run.'); }
    else if (link === 'tote') { payload.toteId = totePick.value(); if (!payload.toteId) throw new Error('Choose the feedstock tote.'); }
    else if (link === 'fg') { payload.fgLotId = fgPick.value(); if (!payload.fgLotId) throw new Error('Choose the finished-goods lot.'); }
    else { payload.refText = textInp.value.trim(); if (!payload.refText) throw new Error('Describe what the loss is about.'); }
    if (!stageSel.value) throw new Error('Choose the stage.');
    if (!kindSel.value) throw new Error('Choose what was lost.');
    if (!(Number(qty.value) > 0)) throw new Error('Enter the quantity lost (above 0).');
    if (!occDate.value) throw new Error('Enter the date it happened.');
    if (!foundDate.value) throw new Error('Enter the date it was found.');
    const future = (d, t) => d && new Date(d + 'T' + (t || '00:00')) > new Date();
    if (future(occDate.value, occTime.value) || future(foundDate.value, foundTime.value)) throw new Error('A date and time cannot be in the future.');
    if (foundDate.value < occDate.value) throw new Error('It cannot be found before it happened.');
    if (!causeSel.value) throw new Error('Choose the cause.');
    if (description.value.trim().length < 3) throw new Error('Describe what happened.');
    if (!dispSel.value) throw new Error('Say what happened to the product.');
    if (dispSel.value === 'Other' && !dispOther.value.trim()) throw new Error('Describe the disposal route.');
    if (!pw.value) throw new Error('Enter your password to sign.');
    Object.assign(payload, { password: pw.value, stage: stageSel.value, lostKind: kindSel.value, qty: Number(qty.value),
      occurredAt: occDate.value + (occTime.value ? 'T' + occTime.value : ''), foundAt: foundDate.value + (foundTime.value ? 'T' + foundTime.value : ''),
      causeId: Number(causeSel.value), description: description.value.trim(), disposalRoute: dispSel.value, mayAffectOther: mayAffect.checked });
    if (dispSel.value === 'Other') payload.disposalOther = dispOther.value.trim();
    if (correctsSel.value) payload.correctsId = Number(correctsSel.value);
    const r = await api('POST', '/losses', payload);
    try { State.ref = await api('GET', '/refdata'); } catch (e) { /* the tab count catches up on the next load */ }
    toast('Loss report ' + r.loss.reportNo + ' filed' + (r.requiredNote ? '. ' + r.requiredNote : ''));
    if (opts.onCreated) await opts.onCreated(r.loss);
    else { render(); openLossReport(r.loss.id); }
  }, 'Sign and file the report', { wide: true });
}

// "Finish this run as a loss": pick a loss report of this run (or file one now), then send the usual finalize request with `lossReportId`.
async function finishAsLossDialog(runId, lot, payload) {
  const sel = el('select', {});
  async function load(pre) {
    const open = ((await api('GET', '/losses?runId=' + runId)).losses || []).filter(x => x.status !== 'closed');
    sel.replaceChildren(el('option', { value: '' }, open.length ? 'Choose the loss report…' : 'No open loss report for this run yet'),
      ...open.map(x => el('option', { value: String(x.id) }, x.reportNo + ' · ' + lossKindName(x) + ' · ' + lossQtyText(x) + ' · ' + (x.causeName || ''))));
    if (pre != null) sel.value = String(pre);
  }
  await load(null);
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Run', mono(lot))),
    el('ul', { style: 'margin:6px 0 10px 18px;font-size:13px' },
      el('li', {}, 'The run is finished with no product: nothing is packaged, no finished-goods lot is made and the other required fields are not checked (what was still blank is recorded).'),
      el('li', {}, 'It gets no production-log review or release and is left out of the Yield & Usage statistics. Quality decides on the loss report.'),
      el('li', {}, 'This cannot be undone.')),
    field(reqLabel('Loss report of this run'), sel),
    el('div', { style: 'margin-top:6px' }, el('button', { type: 'button', class: 'secondary', onclick: () => newLossReport({ runId, onCreated: async l => { await load(l.id); } }) }, 'File a new loss report for this run…')),
    el('div', { class: 'help', style: 'margin-top:6px' }, 'The loss report must be for this run. The report is signed when it is filed.'));
  modal('Finish run ' + lot + ' as a loss', body, async () => {
    if (!sel.value) throw new Error('Choose the loss report, or file a new one first.');
    if (!confirm('Finish run ' + lot + ' with no product?\n\nThis cannot be undone.')) throw new Error('Not finished: the run is still in progress.');
    await api('POST', '/production/drafts/' + runId + '/finalize', Object.assign({}, payload, { lossReportId: Number(sel.value) }));
    toast('Run ' + lot + ' finished as a loss');
    closeAllModals(); render();
  }, 'Finish run as a loss');
}

/* Quality Control tab: losses by month, by cause and by stage (counts and quantities; kg and L are never added together). */
async function lossStatsCard() {
  let rows = [];
  try { rows = (await api('GET', '/losses/stats')).rows || []; } catch (e) { return null; }
  const card = el('div', { class: 'card' }, el('h3', {}, 'Losses'),
    el('div', { class: 'help', style: 'margin-bottom:8px' }, 'Loss reports by the month the loss happened: number of reports, and the quantity lost (feedstock in kg, product in L).'));
  if (!rows.length) { card.append(el('div', { class: 'empty' }, 'No losses have been reported yet.')); return card; }
  const months = [...new Set(rows.map(r => r.month))].sort();
  const agg = pred => { const c = { count: 0, qty: {} }; rows.filter(pred).forEach(r => { c.count += r.count; c.qty[r.unit] = (c.qty[r.unit] || 0) + r.qty; }); return c; };
  const cell = c => !c.count ? el('span', { class: 'muted' }, '—')
    : el('span', {}, String(c.count), el('small', { class: 'muted' }, ' · ' + Object.entries(c.qty).sort().map(([u, q]) => lossNum(q) + ' ' + u).join(' + ')));
  const build = (title, key) => {
    const val = r => r[key] || '(none)';
    const names = [...new Set(rows.map(val))].sort((a, b) => a.localeCompare(b));
    const data = names.map(n => [n, ...months.map(m => cell(agg(r => val(r) === n && r.month === m))), el('b', {}, cell(agg(r => val(r) === n)))]);
    data.push([el('b', {}, 'Total'), ...months.map(m => el('b', {}, cell(agg(r => r.month === m)))), el('b', {}, cell(agg(() => true)))]);
    return el('div', { class: 'loss-stats' }, el('h4', { style: 'margin:10px 0 4px' }, title),
      table([title.replace(/^By /, '').replace(/^./, c => c.toUpperCase()), ...months, 'Total'], data, [false, ...months.map(() => true), true]));
  };
  card.append(build('By cause', 'cause'), build('By stage', 'stage'));
  return card;
}

/* Admin: the list of loss causes people choose from. Never deleted (reports keep the name they were filed with): a cause is switched off instead. */
async function drawAdminLossCauses(v) {
  const { causes } = await api('GET', '/loss-causes');
  v.append(el('div', { class: 'page-head', style: 'margin-top:28px' }, el('h2', {}, 'Loss causes'),
    el('div', { class: 'actions' }, el('button', { onclick: () => editLossCause(null, () => render()) }, '+ Add cause'))));
  v.append(el('div', { class: 'help', style: 'margin:-6px 0 8px' }, 'The causes offered when a loss is reported. A cause that has been used is never deleted: switch it off and it is no longer offered, while earlier reports keep it. Every change is logged.'));
  v.append(table(['Cause', 'Order', 'Reports', 'Status', ''],
    causes.map(c => [c.name, c.sortOrder, c.reports, c.active ? badge('on_hand', 'Active') : badge('disposed', 'Inactive'), rowActions([['Edit', () => editLossCause(c, () => render())]])]),
    [false, true, true, false, false]));
}
function editLossCause(c, after) {
  const name = el('input', { value: c ? c.name : '', placeholder: 'e.g. Power failure' });
  const order = el('input', { type: 'number', step: '1', value: c ? c.sortOrder : '' });
  const act = el('input', { type: 'checkbox' }); act.checked = c ? !!c.active : true;
  const actRow = el('label', { class: 'perm-item' + (act.checked ? ' on' : '') }, act, el('span', { class: 'perm-text' }, el('b', {}, 'In use'), el('small', {}, 'Untick to stop offering this cause when a loss is reported. Earlier reports keep it.')));
  act.addEventListener('change', () => actRow.classList.toggle('on', act.checked));
  modal(c ? 'Edit loss cause — ' + c.name : 'Add loss cause', el('div', {}, field(reqLabel('Name'), name), c ? field('Sort order (smaller first)', order) : null, c ? el('div', { class: 'perm-list' }, actRow) : null),
    async () => {
      if (!name.value.trim()) throw new Error('Name is required.');
      if (c) await api('PUT', '/loss-causes/' + c.id, { name: name.value.trim(), active: act.checked, sortOrder: order.value === '' ? undefined : Number(order.value) });
      else await api('POST', '/loss-causes', { name: name.value.trim() });
      State.ref = await api('GET', '/refdata'); toast('Saved'); after();
    }, 'Save');
}

/* Admin (KW-107): the Sample Point containers offered in the production log. Not inventory: nothing is received, counted or deducted.
   Never deleted (a run keeps the container text it was written with): a container is switched off instead. */
// KW-108: the locations inventory stock is held at. An administrator adds one, switches one off (never deleted: stock, totes and finished goods name it) and chooses
// the processing site, where production runs, CIP and pre-processing draw stock and emptied IBCs return. Every change is logged.
async function drawAdminLocations(v) {
  const { locations } = await api('GET', '/locations');
  State.ref.stockLocations = locations;
  v.append(el('div', { class: 'page-head', style: 'margin-top:28px' }, el('h2', {}, 'Locations'),
    el('div', { class: 'actions' }, el('button', { class: 'secondary', onclick: locationLog }, 'History'), el('button', { onclick: addLocation }, '+ Add location'))));
  v.append(el('div', { class: 'help', style: 'margin:-6px 0 8px' }, 'Where inventory items are kept. Each item shows its stock at every location and the total. Receiving, counting and “used outside production” choose a location; '
    + 'production runs, CIP and pre-processing use the processing site. Switch a location off and it is no longer offered anywhere (totes, finished goods, inventory); '
    + 'a location that no record has ever named can be deleted. Hold is a tote status, not a location: a tote on hold keeps its location. Every change is logged.'));
  const set = async (body, msg) => { await api('PUT', '/locations', body); State.ref = await api('GET', '/refdata'); toast(msg); render(); };
  const del = async l => {
    if (!confirm('Delete ' + l.name + ' from the location list? No tote, lot, item or stock record names it.')) return;
    await api('POST', '/locations/delete', { name: l.name }); State.ref = await api('GET', '/refdata'); toast(l.name + ' deleted'); render();
  };
  v.append(table(['Location', 'Items held', 'Records naming it', 'Status', ''], locations.map(l => [
    el('span', {}, l.name, l.processing ? el('span', { class: 'badge pending_release', style: 'margin-left:6px' }, 'Processing site') : null), l.itemsHeld, l.records,
    l.active ? badge('on_hand', 'In use') : badge('disposed', 'Off'),
    rowActions([
      l.processing ? null : ['Make processing site', () => { if (!confirm('Make ' + l.name + ' the processing site? Production runs, CIP and pre-processing will draw stock there from now on.')) return;
        return set({ name: l.name, processing: true }, l.name + ' is now the processing site'); }],
      l.processing ? null : [l.active ? 'Switch off' : 'Switch on', () => set({ name: l.name, active: !l.active }, l.name + (l.active ? ' switched off' : ' switched on'))],
      l.processing || l.records ? null : ['Delete', () => del(l)],
    ].filter(Boolean))]), [false, true, true, false, false]));
}
function addLocation() {
  const name = el('input', { placeholder: 'e.g. Port Alberni' });
  modal('Add a location', el('div', {}, field('Name', name)), async () => {
    await api('POST', '/locations', { name: name.value });
    State.ref = await api('GET', '/refdata');
    toast('Location added'); render();
  }, 'Add');
}
async function locationLog() {
  const { log } = await api('GET', '/locations/log');
  modal('Locations: history', log.length ? table(['When', 'Location', 'Change', 'From', 'To', 'By'], log.map(l => [fmtWhen(l.at), l.key, l.field, l.old || '—', l.new || '—', l.by || '—']), [false, false, false, false, false, false])
    : el('div', { class: 'help' }, 'No changes yet.'), async () => {}, 'Close', { noCancel: true });
}
// KW-108: the reasons a finished-goods lot's units on hand may be changed (Finished Goods > Edit units). Never deleted: switched off instead. Every change is logged.
async function drawAdminFgReasons(v) {
  const { reasons } = await api('GET', '/fg-adjust-reasons');
  v.append(el('div', { class: 'page-head', style: 'margin-top:28px' }, el('h2', {}, 'Finished-goods unit changes'),
    el('div', { class: 'actions' },
      el('button', { class: 'secondary', onclick: fgReasonLog }, 'History'),
      el('button', { onclick: () => editFgReason(null) }, '+ Add reason'))));
  v.append(el('div', { class: 'help', style: 'margin:-6px 0 8px' }, 'The reasons a Production or Quality Manager may give for changing a finished-goods lot’s units on hand (Finished Goods > Edit units). '
    + 'Moves, quality holds, shipments and packaging corrections have their own buttons and are not reasons here. A reason is never deleted: switch it off and it is no longer offered; past changes keep the name they were made with.'));
  v.append(table(['Reason', 'Needs a loss report', 'Needs a note', 'Status', ''],
    reasons.map(x => [x.name, x.needsLossReport ? 'Yes' : '—', x.needsNote ? 'Yes' : '—', x.active ? badge('on_hand', 'Active') : badge('disposed', 'Inactive'),
      rowActions([['Edit', () => editFgReason(x)]])]), [false, false, false, false, false]));
}
function editFgReason(x) {
  const name = el('input', { value: x ? x.name : '', placeholder: 'e.g. Repacked into another container' });
  const box = (on, title, text) => { const cb = el('input', { type: 'checkbox' }); cb.checked = on;
    const row = el('label', { class: 'perm-item' + (on ? ' on' : '') }, cb, el('span', { class: 'perm-text' }, el('b', {}, title), el('small', {}, text)));
    cb.addEventListener('change', () => row.classList.toggle('on', cb.checked)); return [cb, row]; };
  const [loss, lossRow] = box(x ? x.needsLossReport : false, 'Needs a loss report', 'The change must name a loss report (LR-…).');
  const [note, noteRow] = box(x ? x.needsNote : false, 'Needs a note', 'The person must describe what happened.');
  const [act, actRow] = box(x ? x.active : true, 'In use', 'Untick to stop offering this reason. Past changes keep it.');
  modal(x ? 'Edit reason — ' + x.name : 'Add a reason', el('div', {}, field(reqLabel('Reason'), name),
    el('div', { class: 'perm-list' }, lossRow, noteRow, x ? actRow : null)), async () => {
    if (!name.value.trim()) throw new Error('Enter the reason.');
    const body = { name: name.value.trim(), needsLossReport: loss.checked, needsNote: note.checked };
    if (x) { body.active = act.checked; await api('PUT', '/fg-adjust-reasons/' + x.id, body); }
    else await api('POST', '/fg-adjust-reasons', body);
    State.ref = await api('GET', '/refdata'); toast('Saved'); render();
  }, 'Save');
}
async function fgReasonLog() {
  const { log } = await api('GET', '/fg-adjust-reasons/log');
  modal('History — finished-goods unit changes', log.length ? table(['When', 'Who', 'Reason', 'What', 'From', 'To'], log.map(x => [fmtWhen(x.at), x.by || '—', x.reason || '#' + x.id, x.field, x.old ?? '—', x.new ?? '—']))
    : el('div', { class: 'empty' }, 'No changes recorded yet.'), async () => {}, 'Close', { noCancel: true });
}
async function drawAdminSampleContainers(v) {
  const { containers } = await api('GET', '/sample-containers');
  v.append(el('div', { class: 'page-head', style: 'margin-top:28px' }, el('h2', {}, 'Sample containers'),
    el('div', { class: 'actions' }, el('button', { onclick: () => editSampleContainer(null, () => render()) }, '+ Add container'))));
  v.append(el('div', { class: 'help', style: 'margin:-6px 0 8px' }, 'The containers offered for a Sample Point in the production log, and what one holds (used for the total sample volume on a lab requisition). '
    + 'They are not inventory items: no stock is kept or deducted. A container is never deleted: switch it off and it is no longer offered, while runs that used it keep it. Every change is logged.'));
  v.append(table(['Container', 'Holds', 'Order', 'Status', ''],
    containers.map(c => [c.name, c.amount != null ? fmt(c.amount, c.amount % 1 ? 2 : 0) + ' ' + c.unit : '—', c.sortOrder,
      c.active ? badge('on_hand', 'Active') : badge('disposed', 'Inactive'),
      rowActions([['Edit', () => editSampleContainer(c, () => render())], ['History', () => sampleContainerLog(c)]])]),
    [false, true, true, false, false]));
}
function editSampleContainer(c, after) {
  const name = el('input', { value: c ? c.name : '', placeholder: 'e.g. 250 mL bottle' });
  const amount = el('input', { type: 'number', min: '0', step: 'any', value: c && c.amount != null ? c.amount : '' });
  const unit = selectFrom('', [['mL', 'mL'], ['g', 'g']]); unit.value = (c && c.unit) || 'mL';
  const order = el('input', { type: 'number', step: '1', value: c ? c.sortOrder : '' });
  const act = el('input', { type: 'checkbox' }); act.checked = c ? !!c.active : true;
  const actRow = el('label', { class: 'perm-item' + (act.checked ? ' on' : '') }, act, el('span', { class: 'perm-text' }, el('b', {}, 'In use'), el('small', {}, 'Untick to stop offering this container for new samples. Runs that used it keep it.')));
  act.addEventListener('change', () => actRow.classList.toggle('on', act.checked));
  modal(c ? 'Edit sample container — ' + c.name : 'Add sample container', el('div', {}, field(reqLabel('Name'), name),
    el('div', { class: 'form-row' }, field('One container holds', amount), field('Unit', unit)),
    c ? field('Sort order (smaller first)', order) : null, c ? el('div', { class: 'perm-list' }, actRow) : null,
    c ? el('div', { class: 'help' }, 'A new name is offered from now on; samples already recorded keep the name they were written with.') : null),
    async () => {
      if (!name.value.trim()) throw new Error('Name is required.');
      const body = { name: name.value.trim(), amount: amount.value.trim() === '' ? null : Number(amount.value), unit: unit.value };
      if (c) { body.active = act.checked; if (order.value !== '') body.sortOrder = Number(order.value); }
      if (c) await api('PUT', '/sample-containers/' + c.id, body);
      else await api('POST', '/sample-containers', body);
      State.ref = await api('GET', '/refdata'); toast('Saved'); after();
    }, 'Save');
}
async function sampleContainerLog(c) {
  const { log } = await api('GET', '/sample-containers/' + c.id + '/log');
  modal('History — ' + c.name, log.length ? table(['When', 'Who', 'What', 'From', 'To'], log.map(x => [fmtWhen(x.at), x.by || '—', x.field, x.old ?? '—', x.new ?? '—']))
    : el('div', { class: 'empty' }, 'No changes recorded yet.'), async () => {}, 'Close', { noCancel: true });
}

/* ---------------- Finished goods ---------------- */
async function pageFG(v) {
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'Finished Goods'),
    el('div', { class: 'actions' }, el('button', { class: 'secondary', onclick: () => printLabelsFromFG() }, 'Print all on-hand labels'))));
  const r = await api('GET', '/fg');
  window.__fg = r.fg;
  const expanded = new Set();                                          // merged lines whose lots are listed
  if (!r.fg.length) { v.append(el('div', { class: 'empty card' }, 'No finished goods yet.')); return; }
  const bulkBar = el('div', { class: 'bulkbar hidden' });
  const host = el('div', {});
  v.append(bulkBar, host);
  const selected = new Set();
  const isQM = !!(State.user && State.user.isQualityManager);                       // KW-108: hold / release is a Quality Manager's
  const isMgr = !!(State.user && (State.user.isQualityManager || State.user.isProductionManager));   // units: a Production or Quality Manager
  const lotActions = f => rowActions([
    mayChange() && f.status !== 'sold' ? ['Move', () => moveFG(f)] : null,
    ['Label', () => printLabels([fgLabel(f)])],
    isQM && f.status === 'on_hand' ? ['Put on hold', () => holdFG([f], true)] : null,
    isQM && f.status === 'hold' ? ['Release from hold', () => holdFG([f], false)] : null,
    mayChange() && ['Report loss', () => newLossReport({ fgLotId: f.id })],
    mayChange() && f.skuAssigned === false && f.status === 'on_hand' && f.qty > 0 ? ['Assign SKU', () => assignSkuModal(f)] : null,
    isMgr && f.status !== 'disposed' ? ['Edit units', () => editFG(f)] : null
  ]);
  function updateBulk() {
    const n = selected.size;
    bulkBar.classList.toggle('hidden', n === 0);
    bulkBar.innerHTML = '';
    if (!n) return;
    const picked = r.fg.filter(f => selected.has(f.id));
    bulkBar.append(...[
      el('span', {}, el('b', {}, n), ' lot' + (n === 1 ? '' : 's') + ' selected'),
      mayChange() && el('button', { onclick: () => bulkMoveFG([...selected]) }, 'Move selected'),
      isQM && picked.some(f => f.status === 'on_hand') ? el('button', { class: 'secondary', onclick: () => holdFG(picked.filter(f => f.status === 'on_hand'), true) }, 'Put on hold') : null,
      isQM && picked.some(f => f.status === 'hold') ? el('button', { class: 'secondary', onclick: () => holdFG(picked.filter(f => f.status === 'hold'), false) }, 'Release from hold') : null,
      mayChange() && el('button', { class: 'danger', onclick: () => disposeSimple('fg', [...selected], 'lot') }, 'Dispose / write off'),
      el('button', { class: 'secondary', onclick: () => { selected.clear(); draw(); } }, 'Clear')].filter(Boolean));
  }
  function draw() {
    const shown = fgDisplayRows(r.fg);
    const idsOf = f => (f.members || [f]).map(m => m.id);
    const movable = shown.filter(f => f.status !== 'sold');
    const movableIds = new Set(movable.flatMap(idsOf));
    [...selected].forEach(id => { if (!movableIds.has(id)) selected.delete(id); });
    host.innerHTML = '';
    const allCb = el('input', { type: 'checkbox', title: 'Select all', onchange: () => {
      movable.forEach(f => idsOf(f).forEach(id => allCb.checked ? selected.add(id) : selected.delete(id))); draw();
    } });
    allCb.checked = movable.length > 0 && movable.every(f => idsOf(f).every(id => selected.has(id)));
    const lotCell = (f, merged) => merged ? el('span', {}, mono(f.lot), ' ', el('span', { class: 'muted', title: f.members.map(m => m.lot + ' (' + fmt(f.status === 'sold' ? m.unitsSold : m.qty) + ')').join('\n') }, '+' + (f.members.length - 1) + ' more')) : mono(f.lot);
    const common = f => [f.tds != null ? fmt(f.tds, 2) + '%' : '—', f.ph != null ? fmt(f.ph, 2) : '—', f.producedDate || '—', f.location || '—'];
    const rows = [];
    for (const f of shown) {
      const merged = !!(f.members && f.members.length > 1), open = merged && expanded.has(f.key);
      let check = rowCheck(f, selected, updateBulk);
      if (mayChange() && merged && f.status !== 'sold') {                              // one checkbox for every lot on the line
        const ids = idsOf(f), cb = el('input', { type: 'checkbox', class: 'rowcheck', onclick: e => e.stopPropagation(), onchange: () => { ids.forEach(id => cb.checked ? selected.add(id) : selected.delete(id)); draw(); } });
        cb.checked = ids.every(id => selected.has(id)); check = cb;
      }
      rows.push([check, lotCell(f, merged), fgSkuText(f), f.packageSize, fmt(fgUnits(f)), num(fmt(fgLitres(f), 0)), ...common(f), fgStatusWithWhy(f),
        merged ? rowActions([[open ? 'Hide lots' : 'Show lots', () => { open ? expanded.delete(f.key) : expanded.add(f.key); draw(); }]]) : lotActions(f)]);
      if (open) for (const m of f.members) {
        rows.push([rowCheck(m, selected, updateBulk), el('span', { class: 'muted' }, '↳ ', mono(m.lot)), fgSkuText(m), m.packageSize, fmt(fgUnits(m)), num(fmt(fgLitres(m), 0)), ...common(m), fgStatusWithWhy(m), lotActions(m)]);
      }
    }
    host.append(table([mayChange() ? allCb : '', 'FG lot', 'SKU', 'Pack', 'Units', 'Litres', 'TDS', 'pH', 'Produced', 'Location', 'Status', ''], rows, [false, false, false, false, true, true, false, false, false, false, false]));
    updateBulk();
  }
  draw();
}
function bulkMoveFG(ids) {
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Moving', ids.length + ' lot' + (ids.length === 1 ? '' : 's')),
      el('span', { class: 'muted' }, 'entire lots relocate; use a row’s Move for partial')),
    el('div', { class: 'form-row' },
      field('Move to', locationPicker('mb_loc')),
      field('Date', el('input', { type: 'date', id: 'mb_date', value: todayStr() }))),
    field('Note (optional)', el('input', { id: 'mb_note' })));
  modal('Move ' + ids.length + ' FG lots', body, async () => {
    const to = body.querySelector('#mb_loc').value.trim();
    if (!to) throw new Error('Choose a destination location.');
    const res = await api('POST', '/fg/move-bulk', { ids, toLocation: to, date: body.querySelector('#mb_date').value, note: body.querySelector('#mb_note').value || null });
    State.ref = await api('GET', '/refdata');
    toast('Moved ' + res.moved + ' lot' + (res.moved === 1 ? '' : 's') + ' to ' + to); render();
  }, 'Move');
}
function printLabelsFromFG() {
  const fg = (window.__fg || []).filter(f => f.status === 'on_hand');
  if (!fg.length) return toast('No on-hand finished goods.', true);
  printLabels(fg.map(f => fgLabel(f)));
}
// Assign the SKU an unassigned lot (or part of it) ships as: the whole lot is renamed in place, part of it is split into a child lot; the SKU's labels are deducted. A Production or
// Quality Manager's signed act (password re-entered), recorded in the audit trail.
function assignSkuModal(f) {
  const skuSel = selectFrom('', skuOptions(), null, 'as_sku');
  const qty = el('input', { type: 'number', min: '1', max: f.qty, step: '1', value: f.qty, id: 'as_qty' });
  const note = el('input', { id: 'as_note', placeholder: 'e.g. customer order / reason (optional)' });
  const pw = el('input', { type: 'password', autocomplete: 'off', id: 'as_pw', placeholder: 'Re-enter your password to sign' });
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Lot', f.lot), sl('Made as', skuName(f.madeAs || f.sku)), sl('Pack', f.packageSize), sl('On hand', fmt(f.qty))),
    el('div', { class: 'help' }, 'The SKU decides which finished label the customer gets. Assigning part of the lot splits it: those units become their own lot (linked to this one), the rest stay without a SKU.'),
    el('div', { class: 'form-row' }, field('SKU it ships as', skuSel), field('Units to assign', qty)),
    field('Note', note), field('Password', pw));
  modal('Assign SKU — ' + f.lot, body, async () => {
    if (!skuSel.value) throw new Error('Choose the SKU.');
    await api('POST', '/fg/' + f.id + '/assign-sku', { skuCode: skuSel.value, qty: +qty.value, note: note.value || null, password: pw.value });
    toast('SKU assigned'); render();
  }, 'Sign & assign');
}
// KW-108 (decision N. Wrana 2026-12-12): Edit changes ONLY a lot's units on hand, for a reason from the administrator's list (Admin > Finished-goods unit changes).
// Location = Move, a quality problem = Put on hold / Release from hold, units sold = a shipment, a packaging error = Amend run, the SKU = Assign SKU.
function editFG(f) {
  const reasons = (State.ref && State.ref.fgAdjustReasons) || [];
  const qty = el('input', { type: 'number', id: 'f_qty', value: f.qty, min: '0', step: '1' });
  const why = selectFrom('', [['', 'Choose the reason…'], ...reasons.map(x => [String(x.id), x.name])], null, 'f_reason');
  const note = el('input', { id: 'f_note' });
  const lossNo = el('input', { id: 'f_loss', placeholder: 'LR-YYYYMMDD-NNN' });
  const noteRow = field('Note', note), lossRow = field(reqLabel('Loss report'), lossNo);
  const sync = () => {
    const x = reasons.find(r => String(r.id) === why.value);
    lossRow.style.display = x && x.needsLossReport ? '' : 'none';
    noteRow.querySelector('label') && (noteRow.querySelector('label').textContent = x && x.needsNote ? 'Note (required)' : 'Note (optional)');
    note.placeholder = x && x.needsNote ? 'What happened, e.g. 2 drums to the Kodiak field trial' : 'Optional';
  };
  why.addEventListener('change', sync);
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Lot', f.lot), sl('Pack', f.packageSize), sl('Units on hand now', fmt(f.qty)), sl('Status', fgStatusBadge(f.status))),
    el('div', { class: 'form-row' }, field('Units on hand', qty), field(reqLabel('Reason'), why)),
    lossRow, noteRow,
    el('div', { class: 'help' }, 'Change the units only for one of the listed reasons. A move to another location is Move; a quality problem is Put on hold (Quality Manager); '
      + 'units sold leave on a shipment; a packaging entry error is corrected by amending the run. Every change is recorded in the audit trail with your name and the reason.'),
    !reasons.length ? el('div', { class: 'error' }, 'No reasons are set up: an administrator adds them in Admin > Finished-goods unit changes.') : null);
  sync();
  modal('Edit units — ' + f.lot, body, async () => {
    const q = Number(qty.value);
    if (qty.value.trim() === '' || !(q >= 0)) throw new Error('Enter the units on hand (zero or more).');
    if (q === f.qty) throw new Error('The units are unchanged.');
    if (!why.value) throw new Error('Choose the reason.');
    await api('PUT', '/fg/' + f.id, { qty: q, reasonId: +why.value, note: note.value.trim() || null, lossReportNo: lossNo.value.trim() || null });
    toast('Units updated'); render();
  }, 'Save');
}
// KW-108: put finished-goods lots on hold for a quality problem, or release them (a Quality Manager; a reason is required and goes in the audit trail). The location never changes.
function holdFG(lots, hold) {
  const reason = el('input', { placeholder: hold ? 'e.g. customer complaint about odour, waiting for a re-test' : 'e.g. re-test passed, complaint closed' });
  const names = lots.map(f => f.lot);
  const f = lots.length === 1 ? lots[0] : null;
  modal((hold ? 'Put on hold: ' : 'Release from hold: ') + (names.length === 1 ? names[0] : names.length + ' lots'), el('div', {},
    !hold && f && f.holdInfo ? el('div', { class: 'release-status danger' }, el('div', { class: 'rs-line' }, el('b', {}, 'On hold: '), f.holdInfo.summary),
      f.holdInfo.conformsNow === false ? el('div', { class: 'rs-line' }, 'The release gate is not met, so this lot cannot be released from hold yet (Product Release shows what is missing).') : null) : null,
    el('div', { class: 'help' }, hold
      ? 'The lot stays where it is; its status becomes Hold, so it cannot be shipped until a Quality Manager releases it.'
      : 'The lot stays where it is and goes back On hand. A lot of a released run is released only when its release gate is met (Product Release shows what is missing).'),
    names.length > 1 ? el('div', { class: 'help' }, names.join(', ')) : null,
    field('Reason (required)', reason)), async () => {
    if (reason.value.trim().length < 3) throw new Error('Enter the reason.');
    const r = await api('POST', '/fg/hold', { ids: lots.map(f => f.id), hold, reason: reason.value.trim() });
    toast((hold ? 'On hold: ' : 'Released: ') + r.changed + ' lot' + (r.changed === 1 ? '' : 's')); render();
  }, hold ? 'Put on hold' : 'Release');
}
// KW-108: where a Move sends something -- the ACTIVE locations of the admin list, never free text (so a place has one spelling, and QAQC Hold, a status, is not offered).
function locationPicker(id, current) {
  const names = ((State.ref && State.ref.locations) || []).filter(n => n !== current);
  return selectFrom('', [['', 'Choose a location…'], ...names.map(n => [n, n])], null, id);
}

/* ---------------- Shipping ---------------- */
async function pageShipping(v) {
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'Shipping'),
    el('div', { class: 'actions' },
      el('button', { class: 'secondary', onclick: manageCustomers }, 'Customers'),
      mayChange() && el('button', { onclick: newShipment }, '+ New shipment'))));
  v.append(el('div', { 'data-sop-spot': 'shipping.page' }));
  const custF = selectFrom('', [['', 'All customers'], ...State.ref.customers.map(c => [c.id, c.name])], reload, 'sh_cust');
  v.append(el('div', { class: 'toolbar' }, el('label', { style: 'margin:0 8px 0 0' }, 'Customer'), custF));
  const host = el('div', {});
  v.append(host);
  async function reload() {
    const q = custF.value ? '?customer=' + custF.value : '';
    const r = await api('GET', '/shipments' + q);
    host.innerHTML = '';
    if (!r.shipments.length) { host.append(el('div', { class: 'empty card' }, 'No shipments yet. Click “New shipment” to ship finished goods to a customer.')); return; }
    host.append(table(
      ['Shipment', 'Ship date', 'Customer', 'Lines', 'Units', 'Litres', 'Carrier', 'Tracking', 'Status', ''],
      r.shipments.map(s => [
        el('span', {}, mono(s.shipmentNo), s.revision ? el('div', { class: 'muted', style: 'font-size:11px', title: 'See Trace for what was changed' }, s.revision > 1 ? 'corrected ' + s.revision + ' times' : 'corrected') : null),
        s.shipDate, s.customer || '—', fmt(s.lineCount), num(fmt(s.units)), num(fmt(s.litres, 0)),
        s.carrier || '—', s.trackingNo || '—', badge(shipBadge(s.status), s.status),
        rowActions([
          ['Packing slip', () => openShipment(s.id, 'slip')],
          ['Trace', () => openShipment(s.id, 'trace')],
          [mayChange() ? 'Edit' : 'View', () => openShipment(s.id, 'edit')],
          mayChange() && s.status !== 'cancelled' ? ['Correct', () => openShipment(s.id, 'correct')] : null
        ])
      ]), [false, false, false, true, true, true, false, false, false, false]));
  }
  reload();
}
function shipBadge(st) { return st === 'cancelled' ? 'low' : st === 'delivered' ? 'on_hand' : 'hold'; }

// opts.shipment = correct that shipment (its units or ship date are not what left the building): the same form, with its lines at the top and the lots that can be added below.
async function newShipment(opts = {}) {
  const fix = (opts && opts.shipment) || null;
  if (!fix && !State.ref.customers.length) { toast('Add a customer first.', true); return manageCustomers(); }
  const onlyRun = opts && opts.runId ? opts.runId : null;
  const fg = (await api('GET', '/fg?status=on_hand')).fg.filter(f => f.qty > 0 && !(fix && fix.lines.some(l => l.fgLotId === f.id)));
  let qa = await api('GET', '/shipments/awaiting-qa' + (fix ? '?customerId=' + fix.customerId : ''));                     // KW-100: Pending Release lots of any run, with whether they can go to the chosen customer
  const showQa = () => qa.enabled && qa.lots.some(l => !onlyRun || l.runId === onlyRun);
  if (!fix && !fg.length && !showQa()) { return toast('No finished goods to ship.', true); }
  const destNote = el('div', { class: 'help' });
  const custSel = selectFrom('', fix ? [[fix.customerId, fix.customer || '—']] : State.ref.customers.map(c => [c.id, c.name]), () => customerChanged(), 'sh_c');
  if (fix) custSel.disabled = true;
  const fixInputs = {}, fixHost = el('div', {});
  const fixWhy = el('textarea', { id: 'sh_fix_reason', rows: '2', placeholder: 'e.g. 18 IBCs left the building, the shipment was entered with 17' });
  const qtyInputs = {}, qaQty = {}, skuInputs = {}, qaSku = {};
  const lineHost = el('div', { class: 'tote-pick' });
  const qaHost = el('div', {});
  const summary = el('div', { class: 'summary-line' });
  const qaLots = () => qa.lots.filter(l => !onlyRun || l.runId === onlyRun);
  function recompute() {
    let units = 0, litres = 0, lines = 0;
    for (const l of fix ? fix.lines : []) { const q = +fixInputs[l.id].value || 0; if (q > 0) { lines++; units += q; litres += q * (l.litresEach || 0); } }
    for (const f of fg) { const q = +qtyInputs[f.id].value || 0; if (q > 0) { lines++; units += q; litres += q * f.litresEach; } }
    for (const l of qaLots()) { const q = qaQty[l.id] ? (+qaQty[l.id].value || 0) : 0; if (q > 0) { lines++; units += q; litres += q * (l.litresEach || 0); } }
    summary.innerHTML = ''; summary.append(sl('Lines', lines), sl('Units', (fix && units !== fix.units ? fmt(fix.units) + ' → ' : '') + fmt(units)), sl('Litres', fmt(litres, 0) + ' L'));
  }
  if (fix) {
    const rows = el('tbody', {});
    for (const l of fix.lines) {
      const inp = fixInputs[l.id] = el('input', { type: 'number', min: '0', max: l.qty + l.onHand, step: '1', value: l.qty, style: 'width:80px', 'aria-label': 'Units of ' + l.lot + ' that left', oninput: recompute });
      rows.append(el('tr', {}, el('td', { class: 'mono' }, l.lot), el('td', {}, skuName(l.sku)), el('td', {}, l.packageSize), el('td', { class: 'num' }, fmt(l.onHand)),
        el('td', { class: 'num' }, fmt(l.qty)), el('td', { class: 'num' }, inp)));
    }
    fixHost.append(el('h3', { style: 'margin:14px 0 6px;font-size:14px' }, 'On this shipment'),
      el('div', { class: 'help' }, 'Enter the units that really left. More units come off finished-goods stock, fewer go back to it; 0 takes the lot off the shipment.'),
      el('div', { class: 'tote-pick' }, el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, 'FG lot'), el('th', {}, 'Product'), el('th', {}, 'Pack'),
        el('th', { class: 'num' }, 'Still on hand'), el('th', { class: 'num' }, 'Recorded'), el('th', { class: 'num' }, 'Really left'))), rows)));
  }
  const tbl = el('table', {}, el('thead', {}, el('tr', {},
    el('th', {}, 'FG lot'), el('th', {}, 'Product'), el('th', {}, 'Pack'), el('th', {}, 'Location'),
    el('th', { class: 'num' }, 'On hand'), el('th', { class: 'num' }, 'Ship qty'))));
  const tb = el('tbody', {});
  // one password field signs everything that needs a signature: a SKU assignment (KW-32) and the QA release of lots that are not released yet (KW-100)
  const pw = el('input', { type: 'password', id: 'sh_pw', autocomplete: 'off', placeholder: 'Re-enter your password to sign' });
  const reason = el('textarea', { id: 'sh_reason', rows: '2', placeholder: 'Reason (required): why these units are released before the heavy-metals results' });
  const skuHelp = el('div', { class: 'help' }, 'Lots with no SKU yet ship as the SKU you chose: shipping assigns it (and deducts its labels). A Production or Quality Manager signs it.');
  const qaHelp = el('div', { class: 'help' }, 'QA release for this shipment (Quality Manager): the units below that are not released yet are released for THIS shipment before the heavy-metals results. The process specifications and the indicator organisms are met, '
    + 'the customer\'s destination does not require heavy metals, and the rest of each run stays Pending Release. One signature covers every lot and run on this shipment.');
  const evidence = el('div', {});
  const signBox = el('div', { class: 'sign-box hidden', 'data-sign': '1' }, el('h4', {}, 'Sign'), skuHelp, qaHelp, evidence, field('Reason', reason), field('Password', pw));
  for (const f of fg) {
    const inp = el('input', { type: 'number', min: '0', max: f.qty, value: '0', style: 'width:80px', oninput: () => { recompute(); refreshSign(); } });
    qtyInputs[f.id] = inp;
    let productCell = el('td', {}, skuName(f.sku));
    if (f.skuAssigned === false) {
      skuInputs[f.id] = selectFrom('', skuOptions());
      productCell = el('td', {}, el('div', { class: 'muted' }, skuName(f.madeAs || f.sku) + ' — ships as:'), skuInputs[f.id]);
    }
    tb.append(el('tr', {}, el('td', { class: 'mono' }, f.lot), productCell,
      el('td', {}, f.packageSize), el('td', {}, f.location || '—'),
      el('td', { class: 'num' }, fmt(f.qty)), el('td', { class: 'num' }, inp)));
  }
  tbl.append(tb); lineHost.append(fg.length ? tbl : el('div', { class: 'help' }, fix ? 'No other released finished goods are on hand.' : 'No released finished goods are on hand.'));

  // Pending Release lots of any run, grouped by run, each with whether it can go to this customer and why not
  function drawQa() {
    qaHost.innerHTML = '';
    for (const k of Object.keys(qaQty)) delete qaQty[k];
    for (const k of Object.keys(qaSku)) delete qaSku[k];
    if (!showQa()) { refreshSign(); return; }
    const lots = qaLots();
    const head = el('h3', { style: 'margin:14px 0 6px;font-size:14px' }, 'Awaiting QA release (heavy-metals results pending)');
    qaHost.append(head, el('div', { class: 'help' }, (onlyRun ? 'Showing the lots of one run (open Shipping > New shipment for the lots of every run). ' : '') + 'Pending Release lots of any reviewed run can go on this shipment when a Quality Manager signs the release below.'));
    const t = el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, 'FG lot'), el('th', {}, 'Product'), el('th', {}, 'Run'), el('th', { class: 'num' }, 'Pending Release'), el('th', { class: 'num' }, 'Release and ship'))));
    const body2 = el('tbody', {});
    for (const l of lots) {
      const inp = el('input', { type: 'number', min: '0', max: l.qty, value: '0', style: 'width:80px', oninput: () => { recompute(); refreshSign(); } });
      if (!l.eligible) { inp.disabled = true; }
      qaQty[l.id] = inp;
      let productCell = el('td', {}, skuName(l.sku) + ' · ' + l.packageSize);
      if (l.skuAssigned === false) {
        qaSku[l.id] = selectFrom('', skuOptions());
        if (!l.eligible) qaSku[l.id].disabled = true;
        productCell = el('td', {}, el('div', { class: 'muted' }, skuName(l.madeAs || l.sku) + ' — ships as:'), qaSku[l.id]);
      }
      body2.append(el('tr', { class: l.eligible ? '' : 'muted-row' }, el('td', { class: 'mono' }, l.lot), productCell, el('td', { class: 'mono' }, l.runLot || '—'), el('td', { class: 'num' }, fmt(l.qty)),
        el('td', { class: 'num' }, inp, l.eligible ? el('button', { type: 'button', class: 'secondary', style: 'margin-left:6px', onclick: () => { inp.value = l.qty; recompute(); refreshSign(); } }, 'All')
          : el('div', { class: 'hold-why', title: l.why }, l.why))));
    }
    t.append(body2); qaHost.append(el('div', { class: 'tote-pick' }, t));
    refreshSign();
  }
  function qaUnits() { return qaLots().some(l => qaQty[l.id] && (+qaQty[l.id].value || 0) > 0); }
  function refreshSign() {
    const needSku = fg.some(f => skuInputs[f.id] && (+qtyInputs[f.id].value || 0) > 0) || qaLots().some(l => qaSku[l.id] && qaQty[l.id] && (+qaQty[l.id].value || 0) > 0);
    const needQa = qaUnits();
    signBox.classList.toggle('hidden', !(needSku || needQa));
    skuHelp.classList.toggle('hidden', !needSku); qaHelp.classList.toggle('hidden', !needQa);
    reason.closest('.field') ? reason.closest('.field').classList.toggle('hidden', !needQa) : reason.classList.toggle('hidden', !needQa);
    evidence.innerHTML = '';
    if (needQa) {
      const runs = [...new Set(qaLots().filter(l => qaQty[l.id] && (+qaQty[l.id].value || 0) > 0).map(l => String(l.runId)))];
      const rows = [];
      for (const rid of runs) for (const x of (qa.recentMetals[rid] || [])) rows.push([mono(x.lot), x.runDate || '—', x.site + ' / ' + x.species,
        x.metals.map(m => m.name.replace(/ \(.*\)/, '') + ' ' + m.result + (m.status && m.status !== 'pass' ? ' (' + m.status + ')' : '')).join(', ') || '—']);
      if (rows.length) evidence.append(el('details', { class: 'accordion' }, el('summary', {}, 'Recent heavy-metals results from the same site and species (information only)'),
        el('div', { class: 'accordion-body' }, table(['Run', 'Run date', 'Site / species', 'Heavy-metals results'], rows, [false, false, false, false]))));
    }
  }
  // where the chosen customer is, and whether units not yet released may go there (the server decides; this only says so)
  function showDest() {
    const c = State.ref.customers.find(x => x.id === +custSel.value), d = c && (State.ref.destinations || []).find(x => x.id === c.destinationId);
    destNote.innerHTML = '';
    if (!c) return;
    destNote.append('Destination: ', el('b', {}, d ? d.name : 'not set'), d ? (d.requiresMetals ? ' — heavy-metals results are required before product ships here (lots awaiting QA release cannot go).' : ' — heavy-metals results are not required.')
      : ' — a customer with no destination needs the normal release (lots awaiting QA release cannot go).');
  }
  async function customerChanged() {
    showDest();
    if (qa.enabled) { qa = await api('GET', '/shipments/awaiting-qa?customerId=' + custSel.value); drawQa(); recompute(); }
  }
  const body = el('div', {},
    el('div', { class: 'form-row' }, field('Customer', custSel),
      field(fix ? 'Ship date (the day it left, as on the invoice)' : 'Ship date', el('input', { type: 'date', id: 'sh_date', value: fix ? fix.shipDate : todayStr() }))),
    destNote, fixHost,
    fix ? null : el('div', { class: 'form-row' }, field('Carrier', el('input', { id: 'sh_carrier', placeholder: 'e.g. truck / courier' })),
      field('Tracking #', el('input', { id: 'sh_track' }))),
    fix ? null : field('Customer PO / reference', el('input', { id: 'sh_ref' })),
    el('h3', { style: 'margin:14px 0 6px;font-size:14px' }, fix ? 'Add another lot from stock' : 'Finished goods to ship'), lineHost, qaHost, summary, signBox,
    fix ? field(reqLabel('Reason for the correction'), fixWhy) : field('Notes', el('textarea', { id: 'sh_notes', rows: '2' })));
  drawQa(); recompute(); showDest();
  modal(fix ? 'Correct shipment — ' + fix.shipmentNo : 'New shipment', body, async () => {
    const lines = fg.map(f => ({ fgLotId: f.id, qty: +qtyInputs[f.id].value || 0, skuCode: skuInputs[f.id] ? skuInputs[f.id].value : undefined })).filter(l => l.qty > 0);
    const qaLines = qaLots().map(l => ({ fgLotId: l.id, qty: qaQty[l.id] ? (+qaQty[l.id].value || 0) : 0, skuCode: qaSku[l.id] ? qaSku[l.id].value : undefined })).filter(l => l.qty > 0);
    if (!fix && !lines.length && !qaLines.length) throw new Error('Enter a ship quantity for at least one lot.');
    const unassigned = lines.concat(qaLines).find(l => l.skuCode === '');
    if (unassigned) throw new Error('Choose the SKU that ' + fg.concat(qa.lots).find(f => f.id === unassigned.fgLotId).lot + ' ships as.');
    if (qaLines.length && !reason.value.trim()) throw new Error('Enter the reason for releasing these units before the heavy-metals results.');
    if (fix) {
      if (fix.lines.some(l => fixInputs[l.id].value.trim() === '')) throw new Error('Enter the units that left for every lot (0 takes a lot off the shipment).');
      if (fixWhy.value.trim().length < 3) throw new Error('Enter the reason for the correction.');
      const x = await api('POST', '/shipments/' + fix.id + '/correct', {
        reason: fixWhy.value.trim(), shipDate: body.querySelector('#sh_date').value, revision: fix.revision, password: pw.value || undefined, releaseComment: qaLines.length ? reason.value : undefined,
        lines: fix.lines.map(l => ({ lineId: l.id, qty: +fixInputs[l.id].value })), add: lines.concat(qaLines)
      });
      toast('Shipment ' + x.shipment.shipmentNo + ' corrected: ' + fmt(x.shipment.units) + ' units. Print the packing slip again if it was sent.'); render();
      return;
    }
    const r = await api('POST', '/shipments', {
      password: pw.value || undefined, comment: qaLines.length ? reason.value : undefined,
      customerId: +custSel.value, shipDate: body.querySelector('#sh_date').value,
      carrier: body.querySelector('#sh_carrier').value || null, trackingNo: body.querySelector('#sh_track').value || null,
      reference: body.querySelector('#sh_ref').value || null, notes: body.querySelector('#sh_notes').value || null, lines: lines.concat(qaLines)
    });
    toast('Shipment ' + r.shipment.shipmentNo + ' created'); render();
  }, fix ? 'Save correction' : 'Create shipment', { xwide: true });
}

async function openShipment(id, mode) {
  const s = (await api('GET', '/shipments/' + id)).shipment;
  if (mode === 'slip') return printPackingSlip(s);
  if (mode === 'edit') return editShipment(s);
  if (mode === 'correct' && mayChange()) return newShipment({ shipment: s });
  // trace view
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Shipment', s.shipmentNo), sl('Customer', s.customer || '—'),
      sl('Date', s.shipDate), sl('Status', s.status)),
    el('div', { class: 'help', style: 'margin:6px 0' }, 'Full provenance — each shipped lot traced back through its production run to the source stabilized totes/IBCs.'));
  for (const ln of s.lines) {
    body.append(el('div', { class: 'card', style: 'margin:8px 0;padding:12px' },
      el('div', {}, el('b', {}, fmt(ln.qty) + ' × ' + ln.packageSize), '  ', el('span', { class: 'mono' }, ln.lot),
        '  ', el('span', { class: 'muted' }, skuName(ln.sku) + ' · ' + fmt(ln.litres, 0) + ' L')),
      el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px' },
        'Produced in run ', el('span', { class: 'mono' }, ln.processingLot || '—'),
        ln.runDate ? ' (' + ln.runDate + ')' : ''),
      el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' },
        'Source totes/IBCs: ', ln.inputTotes.length ? el('span', { class: 'mono' }, ln.inputTotes.join(', ')) : '—')));
  }
  if (s.log.length) body.append(el('h3', { style: 'margin:14px 0 6px;font-size:14px' }, 'Changes since it was created'), wrapTextTable(table(['When', 'By', 'Change', 'Reason'],
    s.log.map(x => [new Date(x.at).toLocaleString(), x.by || '—', x.changes.map(c => c.what + ': ' + c.from + ' → ' + c.to).join('; '), x.reason || '—']), [false, false, false, false]), -1, -1, [0]));
  modal('Traceability — ' + s.shipmentNo, body, async () => {}, 'Done');
}

function editShipment(s) {
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Shipment', s.shipmentNo), sl('Customer', s.customer || '—'),
      sl('Litres', fmt(s.litres, 0) + ' L')),
    el('div', { class: 'form-row' },
      field('Status', selectFrom('', [['shipped', 'Shipped'], ['delivered', 'Delivered'], ['cancelled', 'Cancelled (restock)']], null, 'se_status')),
      field('Carrier', el('input', { id: 'se_carrier', value: s.carrier || '' }))),
    el('div', { class: 'form-row' },
      field('Tracking #', el('input', { id: 'se_track', value: s.trackingNo || '' })),
      field('Customer PO / reference', el('input', { id: 'se_ref', value: s.reference || '' }))),
    field('Notes', el('textarea', { id: 'se_notes', rows: '2' }, s.notes || '')),
    el('div', { class: 'help' }, 'Cancelling a shipment returns its units to finished-goods stock. To change its units, lots or ship date, use Correct on the shipment list.'));
  body.querySelector('#se_status').value = s.status;
  modal('Edit shipment — ' + s.shipmentNo, body, async () => {
    await api('PUT', '/shipments/' + s.id, {
      status: body.querySelector('#se_status').value, carrier: body.querySelector('#se_carrier').value,
      trackingNo: body.querySelector('#se_track').value, reference: body.querySelector('#se_ref').value,
      notes: body.querySelector('#se_notes').value
    });
    toast('Shipment updated'); render();
  }, 'Save', { viewable: true });
}

function printPackingSlip(s) {
  const w = window.open('', '_blank');
  if (!w) return toast('Allow pop-ups to print the packing slip.', true);
  const cust = State.ref.customers.find(c => c.id === s.customerId) || {};
  const corrected = s.log.filter(x => x.event === 'corrected').pop();
  const rows = s.lines.map(ln => `<tr><td class="mono">${escHtml(ln.lot)}</td><td>${escHtml(skuName(ln.sku))}</td><td>${escHtml(ln.packageSize)}</td>
    <td style="text-align:right">${escHtml(fmt(ln.qty))}</td><td style="text-align:right">${escHtml(fmt(ln.litres, 0))} L</td>
    <td class="mono" style="font-size:10px">${escHtml(ln.processingLot || '—')}</td></tr>`).join('');
  const css = `body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;margin:28px;color:#0c2b27;}
    .hd{display:flex;justify-content:space-between;border-bottom:3px solid #15564F;padding-bottom:10px;}
    .co{font-size:20px;font-weight:700;color:#15564F;} .sub{font-size:11px;color:#666;}
    h1{font-size:16px;margin:16px 0 2px;} .meta{display:flex;gap:40px;margin:10px 0;font-size:12px;}
    .meta b{display:block;color:#15564F;font-size:11px;text-transform:uppercase;}
    table{width:100%;border-collapse:collapse;margin-top:12px;font-size:12px;}
    th{background:#eef3f2;text-align:left;padding:7px 9px;border-bottom:2px solid #15564F;color:#15564F;}
    td{padding:7px 9px;border-bottom:1px solid #dde7e4;} .mono{font-family:ui-monospace,Consolas,monospace;}
    .tot{margin-top:10px;text-align:right;font-size:13px;font-weight:700;}
    .sign{margin-top:48px;display:flex;gap:40px;} .sign div{flex:1;border-top:1px solid #999;padding-top:5px;font-size:11px;color:#666;}
    .foot{margin-top:8px;font-size:10px;color:#999;}`;
  const addr = escHtml(s.shipTo || cust.address || '').replace(/\n/g, '<br>');
  const logo = location.origin + '/logo.png';
  w.document.write(`<!doctype html><html><head><title>Packing Slip ${escHtml(s.shipmentNo)}</title><style>${css}
    .hd .co{display:flex;align-items:center;gap:10px;} .hd img{height:46px;width:auto;}</style></head><body>
    <div class="hd"><div><div class="co"><img src="${logo}" alt="">CASCADIA SEAWEED</div><div class="sub">Kelp Processing &middot; Liquid Kelp Extract</div></div>
      <div style="text-align:right"><h1 style="margin:0">PACKING SLIP</h1><div class="mono">${escHtml(s.shipmentNo)}</div>${corrected ? '<div class="sub">Corrected ' + escHtml(localDateStr(new Date(corrected.at))) + ' (revision ' + escHtml(s.revision) + '), replaces earlier copies</div>' : ''}</div></div>
    <div class="meta">
      <div><b>Ship to</b>${escHtml(cust.name || '—')}${addr ? '<br>' + addr : ''}${cust.contact ? '<br>Attn: ' + escHtml(cust.contact) : ''}</div>
      <div><b>Ship date</b>${escHtml(s.shipDate)}<br><b style="margin-top:8px">Status</b>${escHtml(s.status)}</div>
      <div><b>Carrier</b>${escHtml(s.carrier || '—')}<br><b style="margin-top:8px">Tracking</b>${escHtml(s.trackingNo || '—')}<br><b style="margin-top:8px">Customer PO</b>${escHtml(s.reference || '—')}</div>
    </div>
    <table><thead><tr><th>FG lot</th><th>Product</th><th>Pack</th><th style="text-align:right">Qty</th><th style="text-align:right">Volume</th><th>Processing lot</th></tr></thead><tbody>${rows}</tbody></table>
    <div class="tot">Total: ${escHtml(fmt(s.units))} units &middot; ${escHtml(fmt(s.litres, 0))} L</div>
    ${s.notes ? '<div style="margin-top:10px;font-size:12px"><b>Notes:</b> ' + escHtml(s.notes) + '</div>' : ''}
    <div class="sign"><div>Picked / packed by</div><div>Received by (signature &amp; date)</div></div>
    <div class="foot">Lot numbers above provide full traceability to production run and source harvest totes. Generated by KelpWorks ERP.</div>
    </body></html>`);
  w.document.close();
  printWhenReady(w);
}

async function manageCustomers() {
  const listHost = el('div', {});
  async function refresh() {
    const cs = (await api('GET', '/customers')).customers;
    State.ref.customers = cs;
    listHost.innerHTML = '';
    if (!cs.length) { listHost.append(el('div', { class: 'help' }, 'No customers yet.')); }
    else listHost.append(table(['Customer', 'Destination', 'Contact', 'Email', 'Phone', ''], cs.map(c => [
      c.name, c.destination || el('span', { class: 'muted', title: 'No destination: units cannot be released for a shipment to this customer before the heavy-metals results' }, 'not set'), c.contact || '—', c.email || '—', c.phone || '—',
      rowActions([[mayChange() ? 'Edit' : 'View', () => custForm(c, refresh)]])
    ]), [false, false, false, false, false, false]));
  }
  const body = el('div', {},
    el('div', { class: 'page-head', style: 'margin:0 0 8px' }, el('h3', { style: 'margin:0' }, 'Customers'),
      el('div', { class: 'actions' }, mayChange() && el('button', { onclick: () => custForm(null, refresh) }, '+ Add customer'))),
    listHost);
  await refresh();
  modal('Customers', body, async () => {}, 'Done');
}
function custForm(c, after) {
  // KW-100: where this customer is. Only an administrator or a Quality Manager sets it (the server enforces it); everyone else sees it.
  const canDest = canIntegrity();
  const destSel = selectFrom('', [['', '— not set —'], ...(State.ref.destinations || []).filter(d => d.active || (c && c.destinationId === d.id)).map(d => [d.id, d.name + (d.requiresMetals ? ' (heavy-metals results required)' : '')])], null, 'cu_dest');
  destSel.value = c && c.destinationId ? String(c.destinationId) : '';
  destSel.disabled = !canDest;
  const body = el('div', {},
    field('Name', el('input', { id: 'cu_name', value: c ? c.name : '' })),
    field('Destination', destSel),
    el('div', { class: 'help', style: 'margin:-6px 0 8px' }, 'Where this customer is. Units can be released for a shipment before the heavy-metals results only to a customer whose destination does not require them; '
      + (canDest ? 'a customer with no destination needs the full release.' : 'only an administrator or a Quality Manager can set it.')),
    el('div', { class: 'form-row' }, field('Contact', el('input', { id: 'cu_contact', value: c?.contact || '' })),
      field('Email', el('input', { id: 'cu_email', value: c?.email || '' }))),
    field('Phone', el('input', { id: 'cu_phone', value: c?.phone || '' })),
    field('Ship-to address', el('textarea', { id: 'cu_addr', rows: '3' }, c?.address || '')));
  modal(c ? 'Edit customer' : 'Add customer', body, async () => {
    const payload = { name: body.querySelector('#cu_name').value, contact: body.querySelector('#cu_contact').value,
      email: body.querySelector('#cu_email').value, phone: body.querySelector('#cu_phone').value, address: body.querySelector('#cu_addr').value };
    if (canDest) payload.destinationId = destSel.value ? +destSel.value : null;
    if (!payload.name.trim()) throw new Error('Name is required.');
    if (c) await api('PUT', '/customers/' + c.id, payload); else await api('POST', '/customers', payload);
    State.ref = await api('GET', '/refdata'); toast('Saved'); after();
  }, 'Save', { viewable: true });
}

/* ---------------- CIP (Clean In Place) log ---------------- */
// One record per cleaning event; the chemical lines on it are what deduct the
// CIP agents' stock (backend _apply_cip_stock), so this log is the single
// source of truth for both the cleaning record and reagent consumption.
const CIP_EQUIPMENT = ['Homogenization / Tank 2A/B', 'Extraction', 'Separation', 'Pasteurization',
  'Tank 5A/B', 'Tank 6A/B', 'Packaging / filling'];
const CIP_PURPOSES = ['Post-run', 'Pre-run', 'Changeover', 'Scheduled', 'Other'];
function cipWhen(s) { return s ? s.replace('T', ' ').slice(0, 16) : '—'; }
// Duration (min) = End - Start (see CALCULATIONS); blank until both are set.
function cipDurationMin(e) {
  if (!e.startedAt || !e.endedAt) return null;
  const m = Math.round((new Date(e.endedAt) - new Date(e.startedAt)) / 60000);
  return Number.isNaN(m) || m < 0 ? null : m;
}
function cipDurationText(e) {
  const m = cipDurationMin(e);
  return m == null ? '—' : (m >= 60 ? Math.floor(m / 60) + ' h ' + (m % 60) + ' min' : m + ' min');
}
function cipChemicalsText(e) {
  return (e.chemicals || []).map(c => c.name.replace(/^CIP /, '') + ' ' + fmt(c.qty, 2) + ' ' + c.unit).join(' · ') || '—';
}
async function pageCIP(v) {
  const isAdmin = State.user.role === 'admin';
  let events = [];
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'CIP Log'),
    el('div', { class: 'actions' }, mayChange() && el('button', { onclick: () => openCipModal(null, events) }, '+ Log CIP'))));
  v.append(el('div', { 'data-sop-spot': 'cip.page' }));
  events = (await api('GET', '/cip')).events;
  v.append(el('div', { class: 'help', style: 'margin-bottom:10px' },
    'Every Clean In Place on the plant’s equipment. The chemicals logged here are deducted from the CIP agents in Inventory Items.'));
  const lastHost = el('div', {});
  const search = el('input', { placeholder: 'Filter by ref, equipment, chemical, operator or run…', style: 'max-width:340px' });
  const eqSel = el('select', {});
  const listHost = el('div', {});
  v.append(lastHost,
    el('div', { class: 'form-row', style: 'margin:14px 0 8px' }, field('Search', search), field('Equipment', eqSel)),
    listHost);

  // Last cleaned, one row per equipment (the standard areas even if never
  // cleaned yet, so a gap is visible at a glance).
  function drawLast() {
    const latest = new Map();   // events are newest-first, so first seen = last cleaned
    events.forEach(e => { if (!latest.has(e.equipment)) latest.set(e.equipment, e); });
    const names = [...CIP_EQUIPMENT, ...[...latest.keys()].filter(n => !CIP_EQUIPMENT.includes(n))];
    lastHost.innerHTML = '';
    lastHost.append(el('div', { class: 'card' }, el('h3', {}, 'Last cleaned'),
      table(['Equipment', 'Last cleaned', 'Days since', 'Result', 'By'],
        names.map(n => {
          const e = latest.get(n);
          if (!e) return [n, el('span', { class: 'muted' }, 'Never logged'), '—', '—', '—'];
          const days = Math.max(0, Math.floor((Date.now() - new Date(e.startedAt)) / 86400000));
          return [n, cipWhen(e.startedAt), String(days),
            e.result ? badge(e.result === 'pass' ? 'ok' : 'low', e.result.toUpperCase()) : '—',
            e.createdBy || '—'];
        }), [false, false, true, false, false])));
  }
  function drawEqOptions() {
    const names = [...new Set(events.map(e => e.equipment))].sort();
    const cur = eqSel.value;
    eqSel.innerHTML = '';
    eqSel.append(el('option', { value: '' }, 'All equipment'), ...names.map(n => el('option', { value: n }, n)));
    eqSel.value = names.includes(cur) ? cur : '';
  }
  function drawList() {
    const q = search.value.trim().toLowerCase();
    const rows = events.filter(e => (!eqSel.value || e.equipment === eqSel.value) && (!q ||
      [e.ref, e.equipment, e.purpose, e.operators, e.processingLot, cipChemicalsText(e)].join(' ').toLowerCase().includes(q)));
    listHost.innerHTML = '';
    if (!rows.length) {
      listHost.append(el('div', { class: 'empty card' }, events.length ? 'No CIP entries match that filter.'
        : 'No CIP cleanings logged yet. Click “+ Log CIP” to record one.'));
      return;
    }
    listHost.append(table(['Ref', 'Started', 'Duration', 'Equipment', 'Purpose', 'Chemicals used', 'Result', 'Operators', 'Run', ''],
      rows.map(e => [mono(e.ref), cipWhen(e.startedAt), cipDurationText(e), e.equipment, e.purpose || '—',
        cipChemicalsText(e),
        e.result ? badge(e.result === 'pass' ? 'ok' : 'low', e.result.toUpperCase()) : '—',
        e.operators || '—', e.processingLot ? mono(e.processingLot) : '—',
        rowActions([[mayChange() ? 'Edit' : 'View', () => openCipModal(e, events)],
          isAdmin ? ['Delete', async () => {
            if (!confirm('Delete ' + e.ref + '? Its chemicals are refunded to stock.')) return;
            await api('DELETE', '/cip/' + e.id);
            toast('CIP entry deleted'); render();
          }, 'danger'] : null])]),
      [false, false, false, false, false, false, false, false, false, false]));
  }
  search.addEventListener('input', drawList);
  eqSel.addEventListener('change', drawList);
  drawLast(); drawEqOptions(); drawList();
}
// Create (ev == null) or edit a CIP entry. Chemical lines are edited in the
// form and saved together with the rest in the one submit.
async function openCipModal(ev, events) {
  const agents = (await api('GET', '/consumables')).consumables.filter(c => c.isCipAgent);
  const runs = (await api('GET', '/production')).runs.slice(0, 40);
  const nowLocal = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const startedInp = el('input', { type: 'datetime-local', value: ev ? (ev.startedAt || '').slice(0, 16) : nowLocal });
  const endedInp = el('input', { type: 'datetime-local', value: ev ? (ev.endedAt || '').slice(0, 16) : '' });
  const eqNames = [...new Set([...CIP_EQUIPMENT, ...(events || []).map(e => e.equipment)])];
  const eqField = editableSelect(eqNames.map(n => [n]), 'cip_eq');
  const purposeSel = selectFrom('', [['', '—'], ...CIP_PURPOSES.map(p => [p, p])]);
  purposeSel.value = ev?.purpose || '';
  const operatorsSelect = buildOperatorsSelect(ev?.operators || '');
  const runSel = selectFrom('', [['', 'None'], ...runs.map(r => [String(r.id), r.processingLot + ' — ' + skuName(r.sku) + ' (' + r.runDate + ')'])]);
  runSel.value = ev?.runId ? String(ev.runId) : '';
  const resultSel = selectFrom('', [['', '—'], ['pass', 'Pass'], ['fail', 'Fail']]);
  resultSel.value = ev?.result || '';
  const notesInp = el('textarea', { rows: '2', placeholder: 'Optional notes' }, ev?.notes || '');

  const rowsHost = el('div', {});
  const rowCtls = [];
  function numInp(ph, val, dec) {
    const i = el('input', { inputmode: 'decimal', placeholder: ph }); attachNumericMask(i, dec);
    if (val != null) i.value = formatQcValue(val, dec);
    return i;
  }
  function addRow(line) {
    const sel = selectFrom('', agents.map(a => [String(a.id), a.name + ' (' + fmt(a.onHand, 1) + ' ' + a.unit + ' on hand)']));
    if (line) sel.value = String(line.consumableId);
    const ctl = { sel, qty: numInp('L', line?.qty, 2), conc: numInp('%', line?.concentrationPct, 2),
      temp: numInp('°C', line?.tempC, 1), contact: numInp('min', line?.contactMin, 1) };
    // Agent gets its own full-width line (its label includes the on-hand
    // count, too long for the compact 108px fields); the readings sit below.
    const row = el('div', { class: 'qc-check-box', style: 'margin:6px 0' },
      field('CIP agent', sel),
      el('div', { class: 'form-row-compact' },
        field('Qty (L)', ctl.qty), field('Conc. (%)', ctl.conc),
        field('Temp (°C)', ctl.temp), field('Contact (min)', ctl.contact)),
      el('button', { type: 'button', class: 'icon-btn remove', title: 'Remove chemical', onclick: () => {
        row.remove(); rowCtls.splice(rowCtls.indexOf(ctl), 1);
      } }, '−'));
    rowCtls.push(ctl); rowsHost.append(row);
  }
  (ev?.chemicals || []).forEach(addRow);

  const body = el('div', {},
    el('div', { class: 'form-row' }, field('Started', startedInp), field('Ended', endedInp)),
    el('div', { class: 'form-row' }, field('Equipment cleaned', eqField), field('Purpose', purposeSel)),
    el('div', { class: 'form-row' }, field('Operators', operatorsSelect.el), field('Linked production run (optional)', runSel)),
    el('div', { class: 'qc-check-section-title' }, 'Chemicals used'),
    agents.length ? rowsHost : el('div', { class: 'help' }, 'No CIP agents are set up -- an admin can add one under Inventory Items.'),
    agents.length ? el('div', { style: 'margin:6px 0 10px' },
      el('button', { type: 'button', class: 'icon-btn add', title: 'Add chemical', onclick: () => addRow(null) }, '+')) : null,
    el('div', { class: 'qc-check-section-title' }, 'Final-rinse verification'),
    field('Result', resultSel),
    field('Notes', notesInp));
  body.querySelector('#cip_eq').value = ev?.equipment || '';
  modal(ev ? 'Edit CIP — ' + ev.ref : 'Log CIP', body, async () => {
    const chemicals = rowCtls.filter(c => c.qty.value.trim() !== '').map(c => ({
      consumableId: +c.sel.value, qty: qcParseValue(c.qty.value),
      concentrationPct: c.conc.value.trim() === '' ? null : qcParseValue(c.conc.value),
      tempC: c.temp.value.trim() === '' ? null : qcParseValue(c.temp.value),
      contactMin: c.contact.value.trim() === '' ? null : qcParseValue(c.contact.value) }));
    const payload = {
      startedAt: startedInp.value, endedAt: endedInp.value || null,
      equipment: body.querySelector('#cip_eq').value, purpose: purposeSel.value || null,
      operators: operatorsSelect.value, runId: runSel.value || null, chemicals,
      result: resultSel.value || null, notes: notesInp.value };
    const r = ev ? await api('PUT', '/cip/' + ev.id, payload) : await api('POST', '/cip', payload);
    if (r.warnings && r.warnings.length) toast(r.warnings.join(' · '), true);
    else toast(ev ? 'CIP entry updated' : 'CIP logged');
    render();
  }, ev ? 'Save changes' : 'Log CIP', { wide: true, viewable: true });
}

/* ---------------- Reagents & packaging ---------------- */
// (Internally still "consumables" -- table, route, tab key -- only the
// user-facing wording changed.) Two groups share the one inventory table:
// reagents (not a container) and packaging (isContainer). KW-107: finished-good
// labels and Sample Point vessels are no longer inventory items.
async function pageConsumables(v) {
  const isAdmin = State.user.role === 'admin';
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'Inventory Items'),
    el('div', { class: 'actions' }, el('button', { class: 'secondary', onclick: () => openLotFinder() }, 'Find / trace a lot'))));
  v.append(el('div', { class: 'help', style: 'margin:-8px 0 10px' },
    'Item # = category + sequence, assigned automatically and never reused: ',
    el('b', {}, 'RGT'), ' reagent · ', el('b', {}, 'CIP'), ' cleaning agent · ', el('b', {}, 'PKG'), ' packaging (e.g. RGT-001).'));
  const r = await api('GET', '/consumables');
  const bulkBar = el('div', { class: 'bulkbar hidden' });
  const host = el('div', {});
  v.append(bulkBar, host);
  const selected = new Set();
  function updateBulk() {
    const n = selected.size;
    bulkBar.classList.toggle('hidden', n === 0);
    bulkBar.innerHTML = '';
    if (!n) return;
    bulkBar.append(
      el('span', {}, el('b', {}, n), ' item' + (n === 1 ? '' : 's') + ' selected'),
      mayChange() && el('button', { class: 'danger', onclick: () => disposeConsumables(r.consumables.filter(c => selected.has(c.id))) }, 'Dispose / write off'),
      el('button', { class: 'secondary', onclick: () => { selected.clear(); draw(); } }, 'Clear'));
  }
  function itemsTable(items, opts) {
    opts = opts || {};
    const allCb = el('input', { type: 'checkbox', title: 'Select all', onchange: () => {
      items.forEach(c => allCb.checked ? selected.add(c.id) : selected.delete(c.id)); draw();
    } });
    allCb.checked = items.length > 0 && items.every(c => selected.has(c.id));
    const headers = [mayChange() ? allCb : '', 'Item #', 'Item'];
    const bools = headers.map(() => false);
    if (opts.showType) { headers.push('Type'); bools.push(false); }
    if (opts.showMaker) { headers.push('Manufacturer'); bools.push(false); }
    if (opts.showMaker === 'full') { headers.push('Grade / form'); bools.push(false); }
    if (opts.showSds) { headers.push('SDS'); bools.push(false); }
    if (opts.showVolume) { headers.push('Volume (L)'); bools.push(true); }
    headers.push('Stock by location', 'On hand (total)', 'Reorder at', 'Cost/unit', '', 'Actions');
    bools.push(false, true, true, true, false, false);
    const rowItems = [];                         // row index -> item (null for a group heading), for the row-click history
    const makeRow = c => {
      const row = [rowCheck(c, selected, updateBulk), c.itemNumber ? mono(c.itemNumber) : '—'];
      row.push(c.locked ? el('span', { title: 'Locked system item: it cannot be renamed or changed' }, '🔒 ', c.name) : c.name);
      if (opts.showType) row.push(el('span', {}, c.reagentType || '—', c.organic ? el('span', { class: 'badge in_stock', style: 'margin-left:6px' }, 'Organic') : null,
        c.isTypeDefault ? el('span', { class: 'badge pending_release', style: 'margin-left:6px', title: 'Preselected in the production log' }, 'Default') : null));
      if (opts.showMaker) row.push(c.manufacturer || '—');
      if (opts.showMaker === 'full') row.push([c.grade, c.form].filter(Boolean).join(' · ') || '—');
      if (opts.showSds) row.push((c.sds || []).length ? el('span', {}, ...c.sds.flatMap((x, k) => [k ? ', ' : null,
        el('a', { href: docDownloadUrl('sds', x.id), target: '_blank', rel: 'noopener', title: x.chemical + ' — ' + x.supplier, onclick: e => e.stopPropagation() }, 'SDS')])) : '—');
      if (opts.showVolume) row.push(c.litresEach != null ? fmt(c.litresEach, c.litresEach % 1 ? 2 : 0) : '—');
      // Packaging items are counted in whole units (totes, drums ...),
      // so their on-hand quantity displays with no
      // decimals; reagents (kg of Citric Acid, etc.) keep their fractional display.
      const onHandText = fmt(c.onHand, opts.wholeUnits ? 0 : 1) + ' ' + c.unit;
      row.push(stockLocationsCell(c, opts.wholeUnits ? 0 : 1), c.lastCountedAt ? el('span', { title: 'Last counted ' + fmtWhen(c.lastCountedAt) + (c.lastCountedBy ? ' by ' + c.lastCountedBy : '') }, onHandText) : onHandText, fmt(c.reorderLevel, 1),
        c.costPerUnit != null ? '$' + fmt(c.costPerUnit, 2) : '—',
        badge(c.low ? 'low' : 'ok', c.low ? 'LOW' : 'OK'),
        rowActions([mayChange() && ['Receive', () => adjustC(c, 1)], mayChange() && ['Adjust', () => adjustStock(c)], ['Lots' + (c.lotCount ? ' (' + c.lotCount + ')' : ''), () => openItemLots(c)],
          mayChange() && ['Dispose', () => disposeConsumables([c]), 'danger'], [mayChange() ? 'Edit' : 'View', () => editC(c)]]));
      return row;
    };
    const rows = [];
    items.forEach(c => { rows.push(makeRow(c)); rowItems.push(c); });
    return table(headers, rows, bools, opts.history ? (ri => { if (rowItems[ri]) showConsumableHistory(rowItems[ri]); }) : null);
  }
  function draw() {
    host.innerHTML = '';
    const containers = r.consumables.filter(c => c.isContainer);
    const reagents = r.consumables.filter(c => !c.isContainer).sort((a, b) => (a.isCipAgent ? 1 : 0) - (b.isCipAgent ? 1 : 0));          // reagents first, then the CIP agents (each by name)
    host.append(el('div', { class: 'page-head' }, el('h2', {}, 'Reagents'),
      el('div', { class: 'actions' }, mayChange() && el('button', { onclick: addConsumable }, '+ Add reagent'))));
    host.append(itemsTable(reagents, { history: true, showType: true, showMaker: 'full', showSds: true }));
    host.append(el('div', { class: 'help', style: 'margin-top:6px' },
      'Type groups items that are the same reagent (e.g. several Citric Acid grades or suppliers): the production log offers every item of a type and deducts from the one chosen. Set it with Edit.'));
    host.append(el('div', { class: 'page-head', style: 'margin-top:28px' }, el('h2', {}, 'Packaging'),
      el('div', { class: 'actions' },
        isAdmin ? el('button', { class: 'secondary', onclick: openContainerBulkImport }, '📤 Bulk import CSV') : null,
        isAdmin ? el('button', { onclick: addContainerType }, '+ Add container type') : null)));
    host.append(el('div', { class: 'help', style: 'margin-bottom:10px' },
      'Every container the Packaging table fills, and the empty-IBC pools, with its own on-hand inventory. Sample Point containers are not inventory: they are kept in Admin > Sample containers. '
      + (isAdmin ? 'Only an admin can bulk-upload counts or add a new container type; anyone can receive, adjust or edit an existing one.'
        : 'Ask an admin to bulk-upload counts or add a new container type.')));
    host.append(itemsTable(containers, { showVolume: true, wholeUnits: true, history: true, showMaker: 'short' }));
    updateBulk();
  }
  draw();
}
// KW-108: stock of one item at several locations. The item's On hand is the total; each location keeps its own balance. Receive, count and "used outside production"
// name a location (default the item's own); runs, CIP and pre-processing draw at the processing site (Admin > Locations).
const activeStockLocations = () => ((State.ref && State.ref.stockLocations) || []).filter(l => l.active).map(l => l.name);
function stockLocationSelect(c, current) {
  const names = activeStockLocations();
  const pick = current || c.homeLocation || (State.ref && State.ref.processingLocation) || '';
  if (pick && !names.includes(pick)) names.push(pick);
  const s = selectFrom('', names.map(n => [n, n + (State.ref && n === State.ref.processingLocation ? ' (processing site)' : '')]));
  s.value = pick;
  return s;
}
const stockAt = (c, loc) => ((c.stock || []).find(s => s.location === loc) || { onHand: 0 }).onHand;
function stockLocationsCell(c, digits) {
  const st = c.stock || [];
  if (!st.length) return c.homeLocation || c.location || '—';
  return el('div', { class: 'stock-locs' }, ...st.map(s => el('div', { class: s.onHand < 0 ? 'neg' : '' }, s.location + ': ', el('b', {}, fmt(s.onHand, digits) + ' ' + c.unit))));
}
const STOCK_UNITS = ['kg', 'g', 'L', 'mL', 'ea'];
const COUNT_REASONS = ['Stocktake correction', 'Damaged', 'Expired', 'Spill or loss', 'Found or returned', 'Other'];
const DOC_KINDS = [['invoice', 'Invoice'], ['delivery', 'Delivery document (BOL / packing slip)'], ['coa', 'Certificate of analysis'], ['freight', 'Freight invoice'], ['condition', 'Arrival problem picture'], ['other', 'Other']];
const docKindName = k => (DOC_KINDS.find(x => x[0] === k) || [k, k])[1];
function adjustC(c, sign) { return sign > 0 ? receiveStock(c) : adjustStock(c); }
function receiptDocUrl(rid, aid) { return '/api/receipts/' + rid + '/attachments/' + aid + '/download?token=' + encodeURIComponent(dlToken()); }
function fileB64(file) {
  return new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1]); r.onerror = () => reject(new Error('Could not read ' + file.name)); r.readAsDataURL(file); });
}
async function uploadReceiptDocs(rid, files0, kind) {
  for (const f0 of files0) { const f = await prepareUpload(f0); await api('POST', '/receipts/' + rid + '/attachments', { filename: f.name, contentType: f.type || 'application/octet-stream', dataB64: await fileB64(f), kind }); }
}
// Adjust: one button for everything that changes stock outside a delivery or a production run. COUNT sets the stock to what is on the shelf (the difference is logged with who, when and why;
// a shortage comes out of the earliest-expiry lot); USED records stock that left without being counted (a spill, lab or R&D use, a discard).
function adjustStock(c) {
  const whole = c.isContainer;
  const modeSel = selectFrom('', [['count', 'Count: set the stock to what is on the shelf'], ['used', 'Used outside production, lost or discarded'],
    ['transfer', 'Transfer: move stock to another location']]);
  const hold = el('div', {});
  const locSel = stockLocationSelect(c);                                   // KW-108: the location counted / used at
  const fromSel = stockLocationSelect(c, (c.stock || []).length ? c.stock.slice().sort((a, b) => b.onHand - a.onHand)[0].location : null);
  const toSel = stockLocationSelect(c);
  const tQty = el('input', { type: 'number', min: '0', step: whole ? '1' : 'any', value: '' });
  const tWhy = el('input', { placeholder: 'e.g. trucked to Port Edward for the next runs' });
  const tNote = el('div', { class: 'help', style: 'font-weight:600' });
  const showT = () => { tNote.textContent = 'At ' + fromSel.value + ': ' + fmt(stockAt(c, fromSel.value), whole ? 0 : 2) + ' ' + c.unit + '  ·  at ' + toSel.value + ': ' + fmt(stockAt(c, toSel.value), whole ? 0 : 2) + ' ' + c.unit; };
  [fromSel, toSel].forEach(x => x.addEventListener('change', showT));
  const packSel = c.packs && c.packs.length ? selectFrom('', [['', '— none, type the total —'], ...c.packs.map(p => [String(p.id), p.name + ' (' + fmt(p.qtyPerPack, 2) + ' ' + c.unit + ')'])]) : null;
  const packN = el('input', { type: 'number', min: '0', step: '1', placeholder: 'number of full packs' });
  const packNField = field('Full packs', packN);
  const syncPack = () => { packNField.style.display = packSel && packSel.value ? '' : 'none'; };
  const looseInp = el('input', { type: 'number', min: '0', step: whole ? '1' : 'any', placeholder: packSel ? 'loose ' + c.unit : 'counted (' + c.unit + ')' });
  const reasonSel = selectFrom('', COUNT_REASONS.map(x => [x, x]));
  const note = el('input', { placeholder: 'required for “Other”, otherwise optional' });
  const diff = el('div', { class: 'help', style: 'font-weight:600' });
  const amt = el('input', { type: 'number', min: '0', step: whole ? '1' : 'any', value: '0' });
  const why = el('input', { placeholder: 'reason' });
  const counted = () => {
    const pack = packSel && packSel.value ? c.packs.find(p => String(p.id) === packSel.value) : null;
    const loose = looseInp.value.trim() === '' ? null : +looseInp.value;
    if (pack) return (packN.value.trim() === '' ? 0 : +packN.value) * pack.qtyPerPack + (loose || 0);
    return loose;
  };
  function showDiff() {
    const n = counted(), have = stockAt(c, locSel.value);
    const head = 'On hand in KelpWorks at ' + locSel.value + ': ' + fmt(have, whole ? 0 : 2) + ' ' + c.unit;
    if (n == null || Number.isNaN(n)) { diff.textContent = head; return; }
    const d = Math.round((n - have) * 1e6) / 1e6;
    diff.textContent = head + '  ·  counted ' + fmt(n, 2) + '  ·  ' + (d === 0 ? 'no difference' : (d > 0 ? 'surplus +' : 'shortage ') + fmt(d, 2) + ' ' + c.unit);
  }
  locSel.addEventListener('change', showDiff);
  [packSel, packN, looseInp].forEach(x => x && x.addEventListener('input', showDiff));
  if (packSel) packSel.addEventListener('change', () => { syncPack(); showDiff(); });
  function draw() {
    hold.innerHTML = '';
    if (modeSel.value === 'transfer') {
      hold.append(el('div', { class: 'form-row' }, field('From', fromSel), field('To', toSel)), tNote,
        el('div', { class: 'form-row' }, field('Quantity (' + c.unit + ')', tQty), field('Reason', tWhy)),
        el('div', { class: 'help' }, 'The item’s total does not change. Two lines go to its history (out of one location, into the other) with your name, the date and the reason.'));
      showT();
    } else if (modeSel.value === 'count') {
      hold.append(field('Location counted', locSel), diff,
        packSel ? el('div', { class: 'form-row' }, field('Pack size (optional)', packSel), packNField) : null,
        field(packSel ? 'Loose, or the total if no pack size (' + c.unit + ')' : 'Counted (' + c.unit + ')', looseInp),
        el('div', { class: 'form-row' }, field('Reason for the difference', reasonSel), field('Note', note)),
        el('div', { class: 'help' }, 'The difference is written to the item’s history with your name and the date. A shortage is taken from the lot that expires first; a surplus is stock that is not in a lot.'));
      syncPack(); showDiff();
    } else {
      hold.append(el('div', { class: 'form-row' }, field('Location', locSel), field('Quantity used (' + c.unit + ')', amt)), field('Reason / reference', why),
        el('div', { class: 'help' }, 'For stock that leaves without a production run: a spill, lab or R&D use, a discard. To correct the stock to a physical count, choose Count instead.'));
    }
  }
  modeSel.addEventListener('change', draw);
  const body = el('div', {}, el('div', { class: 'summary-line' }, sl('Item', c.name), sl('On hand', fmt(c.onHand, whole ? 0 : 2) + ' ' + c.unit),
    sl('Last counted', c.lastCountedAt ? fmtWhen(c.lastCountedAt) + (c.lastCountedBy ? ' by ' + c.lastCountedBy : '') : 'never')), field('What are you recording?', modeSel), hold);
  draw();
  modal('Adjust ' + c.name, body, async () => {
    if (modeSel.value === 'transfer') {
      const q = +tQty.value || 0;
      if (q <= 0) throw new Error('Enter a quantity greater than 0.');
      await api('POST', '/consumables/' + c.id + '/transfer', { fromLocation: fromSel.value, toLocation: toSel.value, qty: q, reason: tWhy.value });
      toast('Moved ' + fmt(q, 2) + ' ' + c.unit + ' from ' + fromSel.value + ' to ' + toSel.value);
    } else if (modeSel.value === 'count') {
      const n = counted();
      if (n == null || Number.isNaN(n)) throw new Error('Enter the quantity you counted.');
      const r = await api('POST', '/consumables/' + c.id + '/count', { counted: n, reason: reasonSel.value, note: note.value, location: locSel.value });
      toast(r.delta === 0 ? 'Counted: no difference' : 'Stock at ' + r.location + ' corrected by ' + (r.delta > 0 ? '+' : '') + fmt(r.delta, 2) + ' ' + c.unit);
    } else {
      const q = +amt.value || 0;
      if (q <= 0) throw new Error('Enter a quantity greater than 0.');
      await api('POST', '/consumables/' + c.id + '/adjust', { delta: -q, reason: why.value || 'Used', location: locSel.value });
      toast('Stock updated');
    }
    render();
  }, 'Save');
}
/* ---------------- Suppliers (KW-81) ---------------- */
// A supplier's record: details, approval status with its review date, documents with expiry dates, history. It opens on the Suppliers page and from the Receive window, beside the
// window you are working in (a side panel), so the delivery being entered is never lost. Only an administrator or Production Manager changes anything (as for the approved lists,
// KW-23); everyone can read. A delivery or lot keeps the supplier name it was recorded with.
const SUPPLIER_TYPES = ['Manufacturer', 'Distributor', 'Carrier', 'Lab', 'Service'];
const SUPPLIER_STATUSES = ['Approved', 'Conditional', 'Not approved', 'Inactive'];
const SUPPLIER_DOC_KINDS = ['Certificate', 'Organic certificate', 'Insurance', 'Other'];                 // safety data sheets come from the Documents tab (KW-83)
const SUPPLIER_FLAG_INFO = { docs_expired: ['low', 'Document expired'], docs_expiring: ['hold', 'Document expiring'], sds_review_overdue: ['low', 'Safety data sheet overdue'], review_overdue: ['low', 'Review overdue'], no_review_date: ['hold', 'No review date'] };
const supplierStatusBadge = st => badge(st === 'Approved' ? 'on_hand' : st === 'Conditional' ? 'hold' : st === 'Not approved' ? 'low' : 'consumed', st);
const supplierFlagBadges = flags => el('span', {}, ...(flags || []).map(f => el('span', {}, badge(SUPPLIER_FLAG_INFO[f][0], SUPPLIER_FLAG_INFO[f][1]), ' ')));
const supplierDocBadge = d => d.status === 'expired' ? badge('low', 'Expired') : d.status === 'expiring' ? badge('hold', 'Expiring soon') : null;
const supplierDocUrl = (sid, did) => '/api/suppliers/' + sid + '/attachments/' + did + '/download?token=' + encodeURIComponent(dlToken());
function closeSidePanel() { const r = $('#sidePanelRoot'); if (r) r.innerHTML = ''; }
function addMonthsISO(iso, months) {                                // the same month arithmetic as the server: a month-end never overflows
  const [y, m, d] = iso.split('-').map(Number);
  const t = (m - 1) + Math.round(months), yy = y + Math.floor(t / 12), mm = ((t % 12) + 12) % 12;
  const last = new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
  return new Date(Date.UTC(yy, mm, Math.min(d, last))).toISOString().slice(0, 10);
}
// ref = a supplier id, a supplier's name, or null (a new supplier). opts = { name, onSaved(supplier), onChange() }.
async function openSupplierPanel(ref, opts = {}) {
  const root = $('#sidePanelRoot');
  if (!root) return;
  const may = canMaintainSuppliers();
  let s = null;
  if (typeof ref === 'number') s = await api('GET', '/suppliers/' + ref);
  else if (ref) {
    s = (await api('GET', '/suppliers/by-name?name=' + encodeURIComponent(ref))).supplier;
    if (!s) { toast('There is no supplier record called ' + ref + ' yet.', true); return; }
  }
  let allItems = [];                                              // every inventory item, to pick what the supplier supplies (administrator / Production Manager only)
  if (may) {
    try { allItems = ((await api('GET', '/consumables')).consumables || []).map(c => ({ id: c.id, label: (c.itemNumber ? c.itemNumber + '  ' : '') + c.name })).sort((a, b) => a.label.localeCompare(b.label)); }
    catch (e) { allItems = []; }
  }
  const changed = () => { if (opts.onChange) opts.onChange(); };
  async function reload() { s = await api('GET', '/suppliers/' + s.id); changed(); draw(); }
  function draw() {
    root.innerHTML = '';
    const err = el('div', { class: 'error' });
    const val = k => s ? (s[k] == null ? '' : s[k]) : (k === 'approvalStatus' ? 'Conditional' : k === 'currency' ? 'CAD' : k === 'name' ? (opts.name || '') : '');
    const lock = x => { if (!may) x.disabled = true; return x; };
    const inp = (k, attrs) => lock(el('input', Object.assign({ value: val(k) }, attrs || {})));
    const area = k => lock(el('textarea', { rows: '2' }, val(k)));
    const pick = (k, list, blank) => { const x = selectFrom('', [...(blank ? [['', '—']] : []), ...list.map(v => [v, v])]); x.value = val(k); return lock(x); };
    const F = { name: inp('name'), type: pick('type', SUPPLIER_TYPES, true), accountNumber: inp('accountNumber'), contactName: inp('contactName'), contactPhone: inp('contactPhone'),
      contactEmail: inp('contactEmail', { type: 'email' }), address: area('address'), website: inp('website'), paymentTerms: inp('paymentTerms'), currency: inp('currency'),
      taxNumber: inp('taxNumber'), approvalStatus: pick('approvalStatus', SUPPLIER_STATUSES), approvalDate: inp('approvalDate', { type: 'date' }),
      nextReviewDate: inp('nextReviewDate', { type: 'date' }), notes: area('notes') };
    const reason = lock(el('input', { placeholder: 'why the approval status is changing' }));
    const reasonField = field('Reason for the status change', reason);
    const syncReason = () => { reasonField.style.display = s && F.approvalStatus.value !== s.approvalStatus ? '' : 'none'; };
    F.approvalStatus.addEventListener('change', syncReason); syncReason();
    F.approvalDate.addEventListener('change', () => {              // the next review is suggested from the approval date (a person can change it)
      if (F.approvalDate.value && !F.nextReviewDate.value) F.nextReviewDate.value = addMonthsISO(F.approvalDate.value, settingValue('supplier_review_interval_months', 12));
    });
    const itemChecks = new Map();
    const checkList = el('div', { class: 'item-checks' }, ...allItems.map(i => { const cb = el('input', { type: 'checkbox' }); itemChecks.set(i.id, cb); return el('label', { class: 'check-row' }, cb, ' ' + i.label); }));
    const save = el('button', { type: 'button', onclick: async () => {
      err.textContent = '';
      try {
        const payload = {};
        for (const k in F) payload[k] = F[k].value;
        if (s) { payload.reason = reason.value; s = await api('PUT', '/suppliers/' + s.id, payload); }
        else {
          s = await api('POST', '/suppliers', payload);
          const ids = [...itemChecks.entries()].filter(([, cb]) => cb.checked).map(([id]) => id), failed = [];
          for (const id of ids) { try { await api('POST', '/suppliers/' + s.id + '/items', { consumableId: id }); } catch (e) { failed.push(e.message); } }
          if (ids.length) s = await api('GET', '/suppliers/' + s.id);
          if (failed.length) toast('The supplier was saved, but some items could not be added: ' + failed.join('; '), true);
        }
        toast('Supplier saved');
        if (opts.onSaved) opts.onSaved(s);
        changed(); draw();
      } catch (e) { err.textContent = e.message; }
    } }, s ? 'Save changes' : 'Add supplier');
    const panel = el('div', { class: 'side-panel' },
      el('button', { type: 'button', class: 'side-close', 'aria-label': 'Close', title: 'Close', onclick: closeSidePanel }, '×'),
      el('h3', {}, s ? s.name : 'New supplier'),
      s ? el('div', { class: 'side-badges' }, supplierStatusBadge(s.approvalStatus), ' ', supplierFlagBadges(s.flags)) : null,
      el('div', { class: 'form-row' }, field('Name *', F.name), field('Supplier type *', F.type)),
      el('div', { class: 'form-row' }, field('Our account / customer number', F.accountNumber), field('GST/HST number', F.taxNumber)),
      el('div', { class: 'form-row' }, field('Main contact', F.contactName), field('Phone', F.contactPhone)),
      el('div', { class: 'form-row' }, field('Email', F.contactEmail), field('Website', F.website)),
      field('Remit-to / address', F.address),
      el('div', { class: 'form-row' }, field('Payment terms', F.paymentTerms), field('Currency', F.currency)),
      el('h4', {}, 'Approval'),
      el('div', { class: 'form-row' }, field('Approval status', F.approvalStatus), field('Approval date', F.approvalDate)),
      el('div', { class: 'form-row' }, field('Next review date', F.nextReviewDate), reasonField),
      field('Notes', F.notes),
      !s && may && allItems.length ? [el('h4', {}, 'Items they supply (optional)'),
        el('div', { class: 'help' }, 'Tick the items this supplier may deliver: it is then offered when you receive them. You can change this later.'), checkList] : null,
      err,
      may ? el('div', { class: 'side-actions' }, save) : el('div', { class: 'help' }, 'A Production Manager or administrator maintains supplier records.'));
    if (s) {
      const linked = new Set(s.items.map(i => i.id)), free = allItems.filter(i => !linked.has(i.id));
      const itemSel = selectFrom('', [['', '— choose an item —'], ...free.map(i => [String(i.id), i.label])]);
      panel.append(el('h4', {}, 'Items they supply'),
        s.items.length ? el('div', {}, ...s.items.map(i => el('div', { class: 'item-row' }, el('span', {}, (i.itemNumber ? i.itemNumber + '  ' : '') + i.name),
          may ? el('a', { href: '#', title: 'Remove this supplier from the item’s approved list', onclick: async e => {
            e.preventDefault(); err.textContent = '';
            try { await api('DELETE', '/suppliers/' + s.id + '/items/' + i.id); toast('Item removed'); await reload(); } catch (x) { err.textContent = x.message; }
          } }, 'remove') : null)))
          : el('div', { class: 'help' }, 'Not on any item’s approved-supplier list yet, so it is not offered when receiving.'),
        may && free.length ? el('div', { class: 'form-row' }, field('Add an item', itemSel), el('div', { class: 'side-actions', style: 'align-self:end' }, el('button', { type: 'button', class: 'secondary', onclick: async () => {
          err.textContent = '';
          if (!itemSel.value) { err.textContent = 'Choose an item first.'; return; }
          try { await api('POST', '/suppliers/' + s.id + '/items', { consumableId: +itemSel.value }); toast('Item added: this supplier is now offered when receiving it'); await reload(); } catch (x) { err.textContent = x.message; }
        } }, 'Add item'))) : null);
      panel.append(el('h4', {}, 'Documents'),
        table(['Type', 'File', 'Expires', 'Note', ''], s.documents.map(d => [d.kind, el('a', { href: supplierDocUrl(s.id, d.id), target: '_blank', rel: 'noopener' }, d.filename),
          el('span', {}, d.expiryDate || '—', ' ', supplierDocBadge(d)), d.note || '',
          may ? rowActions([['Expiry', () => editDocExpiry(d)], ['Remove', () => removeDoc(d)]]) : null])));
      if (may) {
        const kind = selectFrom('', SUPPLIER_DOC_KINDS.map(k => [k, k])), exp = el('input', { type: 'date' }), file = el('input', { type: 'file' }), note = el('input', { placeholder: 'note (optional)' });
        panel.append(el('div', { class: 'form-row' }, field('Add a document', kind), field('Expires', exp)),
          el('div', { class: 'form-row' }, field('File', file), field('Note', note)),
          el('div', { class: 'side-actions' }, el('button', { type: 'button', class: 'secondary', onclick: async () => {
            err.textContent = '';
            if (!file.files[0]) { err.textContent = 'Choose a file first.'; return; }
            try {
              const f = await prepareUpload(file.files[0]);
              await api('POST', '/suppliers/' + s.id + '/documents', { filename: f.name, contentType: f.type || 'application/octet-stream', dataB64: await fileB64(f), kind: kind.value, expiryDate: exp.value || null, note: note.value });
              toast('Document added'); await reload();
            } catch (e) { err.textContent = e.message; }
          } }, 'Add document')));
      }
      panel.append(el('h4', {}, 'Safety data sheets'),
        s.sds.length ? table(['Chemical', 'Issued', 'Review due', 'File'], s.sds.map(x => [
          el('span', { class: x.status === 'withdrawn' ? 'muted' : '' }, x.chemical, x.status === 'withdrawn' ? ' (withdrawn)' : '',
            x.items.length ? el('div', { class: 'help' }, 'Used for: ' + x.items.map(i => i.name).join(', ')) : null,
            x.lastReviewedOn ? el('div', { class: 'help' }, 'Last reviewed ' + x.lastReviewedOn + (x.lastReviewedBy ? ' by ' + x.lastReviewedBy : '')) : null), x.issueDate || '—',
          el('span', {}, x.reviewDue || '—', ' ', sdsReviewBadge(x)),
          x.hasFile ? el('a', { href: docDownloadUrl('sds', x.id), target: '_blank', rel: 'noopener' }, 'Open') : el('span', { class: 'muted' }, 'No file')]))
          : el('div', { class: 'help' }, 'No safety data sheet is linked to this supplier yet.'),
        el('div', { class: 'help' }, 'Safety data sheets are loaded through the Documents tab (the SharePoint folder); an administrator links a sheet to its supplier there.'));
      panel.append(el('details', {}, el('summary', {}, 'History (' + s.history.length + ')'),
        table(['When', 'What', 'From', 'To', 'Reason', 'By'], s.history.map(h => [fmtWhen(h.at), h.field, h.old || '—', h.new || '—', h.reason || '', h.by || '']))));
    }
    root.append(panel);
  }
  function editDocExpiry(d) {
    const exp = el('input', { type: 'date', value: d.expiryDate || '' }), note = el('input', { value: d.note || '' });
    modal('Document: ' + d.filename, el('div', {}, field('Expiry date', exp), field('Note', note)), async () => {
      await api('PUT', '/suppliers/' + s.id + '/documents/' + d.id, { expiryDate: exp.value || null, note: note.value }); await reload();
    }, 'Save', { above: true });
  }
  function removeDoc(d) {
    const why = el('input', { placeholder: 'for example: replaced by the 2026 certificate' });
    modal('Remove ' + d.filename, el('div', {}, el('div', { class: 'help' }, 'The document disappears from the record; the file and this entry stay in the history.'), field('Reason *', why)), async () => {
      if (!why.value.trim()) throw new Error('Give the reason for removing this document.');
      await api('DELETE', '/suppliers/' + s.id + '/documents/' + d.id, { reason: why.value }); await reload();
    }, 'Remove', { above: true });
  }
  draw();
}
async function pageSuppliers(v) {
  const f = State.supplierFilters = State.supplierFilters || { q: '', type: '', status: '', flag: '' };
  const may = canMaintainSuppliers();
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'Suppliers'),
    el('div', { class: 'actions' }, may ? el('button', { onclick: () => openSupplierPanel(null, { onChange: load }).catch(e => toast(e.message, true)) }, '+ Add supplier') : null)));
  const q = el('input', { placeholder: 'Search name, contact, account number', value: f.q });
  const typeSel = selectFrom('', [['', 'All types'], ...SUPPLIER_TYPES.map(t => [t, t])]);
  const statusSel = selectFrom('', [['', 'All statuses'], ...SUPPLIER_STATUSES.map(t => [t, t])]);
  const flagSel = selectFrom('', [['', 'All suppliers'], ['any', 'Needs attention'], ['docs_expired', 'Documents expired'], ['docs_expiring', 'Documents expiring'], ['sds_review_overdue', 'Safety data sheet overdue'], ['review_overdue', 'Review overdue'], ['no_review_date', 'No review date']]);
  typeSel.value = f.type; statusSel.value = f.status; flagSel.value = f.flag;
  v.append(el('div', { class: 'toolbar' }, q, typeSel, statusSel, flagSel));
  const host = el('div', {}), dup = el('div', {});
  v.append(host, dup);
  let list = [], timer = null, seq = 0;
  async function load() {
    const mine = ++seq;                                            // quick filter changes: only the latest answer is drawn
    f.q = q.value; f.type = typeSel.value; f.status = statusSel.value; f.flag = flagSel.value;
    const r = await api('GET', '/suppliers?q=' + encodeURIComponent(f.q) + '&type=' + encodeURIComponent(f.type) + '&status=' + encodeURIComponent(f.status) + '&flag=' + encodeURIComponent(f.flag));
    if (mine !== seq) return;
    list = r.suppliers;
    host.innerHTML = '';
    host.append(table(['Supplier', 'Type', 'Status', 'Next review', 'Documents', 'Items', 'Contact'],
      list.map(s => [s.name, s.type || '—', supplierStatusBadge(s.approvalStatus),
        el('span', {}, s.nextReviewDate || '—', ' ', s.flags.includes('review_overdue') ? badge('low', 'Overdue') : (s.flags.includes('no_review_date') ? badge('hold', 'No date') : null)),
        el('span', {}, String(s.nDocs + (s.nSds || 0)) + (s.nSds ? ' (' + s.nSds + ' SDS)' : ''), ' ', s.flags.includes('docs_expired') ? badge('low', 'Expired') : (s.flags.includes('docs_expiring') ? badge('hold', 'Expiring') : null),
          s.flags.includes('sds_review_overdue') ? [' ', badge('low', 'SDS overdue')] : null),
        String(s.nItems), s.contactName || s.contactEmail || '—']), ['', '', '', '', '', 'num', ''],
      i => openSupplierPanel(list[i].id, { onChange: load }).catch(e => toast(e.message, true))));
    dup.innerHTML = '';
    if (r.nearMatches.length) dup.append(el('div', { style: 'margin-top:16px' }, el('h4', { style: 'margin:0 0 4px' }, 'Possible duplicates'),
      el('div', { class: 'help' }, 'These names look alike but were not merged (only exact matches were). Open each supplier and set the one you no longer use to Inactive.'),
      el('ul', {}, ...r.nearMatches.map(p => el('li', {}, p.a + '  ≈  ' + p.b)))));
  }
  [typeSel, statusSel, flagSel].forEach(x => x.addEventListener('change', load));
  q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(load, 250); });
  await load();
}
// KW-23: a delivery's supplier is chosen from the item's approved suppliers (never typed). An administrator or Production Manager maintains the list (Inventory Items > Edit, or
// "+ Add a supplier…" while receiving).
const canMaintainSuppliers = () => !!(State.user && (State.user.role === 'admin' || State.user.isProductionManager));
// A <select> of `names` (the current value is kept as a choice even if it is no longer approved, so an unchanged record can be saved). `allowNew` adds "+ Add a supplier…".
function supplierSelect(names, current, allowNew) {
  const opts = [['', '— none —'], ...names.map(n => [n, n])];
  if (current && !names.some(n => n.toLowerCase() === current.toLowerCase())) opts.push([current, current + ' (not on the approved list)']);
  if (allowNew) opts.push(['__new__', '+ Add a supplier…']);
  const s = selectFrom('', opts);
  if (current) s.value = (opts.find(o => o[0].toLowerCase() === current.toLowerCase()) || [''])[0];
  return s;
}
const supplierNames = list => (list || []).map(s => s.name);
// Wires the supplier choice of the Receive window. "Supplier details" opens the chosen supplier's record beside the window (the delivery being entered is untouched); a warning shows when the
// supplier is Not approved or Inactive or has an expired document (it never blocks a receipt). "+ Add a supplier…" opens the same form in the side panel; the supplier it saves is chosen here and
// `resolve()` returns the supplier to use (adding it to the item's approved list first when it is new).
function supplierPicker(c, current) {
  const may = canMaintainSuppliers();
  const sel = supplierSelect(supplierNames(c.suppliers), current, may);
  const nameBox = el('input', { placeholder: 'new supplier’s name', style: 'display:none;margin-top:4px', readonly: 'readonly' });
  const notice = el('div', { style: 'margin-top:4px' });
  let previous = sel.value;
  const chosen = () => sel.value === '__new__' ? nameBox.value : sel.value;
  const detailsBtn = el('button', { type: 'button', class: 'secondary', style: 'margin-top:4px', disabled: 'disabled',
    onclick: () => openSupplierPanel(chosen()).catch(e => toast(e.message, true)) }, 'Supplier details');
  async function refresh() {
    const name = chosen();
    detailsBtn.disabled = !name;
    notice.innerHTML = '';
    if (!name) return;
    try {
      const rec = (await api('GET', '/suppliers/by-name?name=' + encodeURIComponent(name))).supplier;
      if (name !== chosen()) return;                                // another supplier was chosen meanwhile
      if (!rec) { notice.append(el('div', { class: 'help' }, 'No supplier record for this name yet.')); return; }
      const msgs = [];
      if (rec.approvalStatus === 'Not approved' || rec.approvalStatus === 'Inactive') msgs.push(['low', 'This supplier is ' + rec.approvalStatus.toLowerCase() + '.']);
      else if (rec.approvalStatus === 'Conditional') msgs.push(['hold', 'This supplier is Conditional (not fully approved yet).']);
      if (rec.flags.includes('docs_expired')) msgs.push(['low', 'A supplier document has expired.']);
      else if (rec.flags.includes('docs_expiring')) msgs.push(['hold', 'A supplier document expires soon.']);
      if (rec.flags.includes('sds_review_overdue')) msgs.push(['hold', 'A safety data sheet of this supplier is overdue for review.']);
      if (rec.flags.includes('review_overdue')) msgs.push(['hold', 'The supplier review is overdue.']);
      msgs.forEach(([cls, t]) => notice.append(el('div', { style: 'margin-top:2px' }, badge(cls, t))));
    } catch (e) { /* the notice is a courtesy: the receipt does not depend on it */ }
  }
  sel.addEventListener('change', () => {
    if (sel.value === '__new__') {
      sel.value = previous;                                         // not chosen until the form has saved the new supplier
      openSupplierPanel(null, { onSaved: s => { sel.value = '__new__'; previous = '__new__'; nameBox.value = s.name; nameBox.style.display = ''; refresh(); } }).catch(e => toast(e.message, true));
      return;
    }
    previous = sel.value; nameBox.style.display = 'none'; refresh();
  });
  const note = !c.suppliers.length ? el('div', { class: 'help' }, may ? 'No approved suppliers yet: choose “+ Add a supplier…”.' : 'No approved suppliers yet for this item. Ask a Production Manager or administrator to add one (Inventory Items > Edit).')
    : (may ? null : el('div', { class: 'help' }, 'Missing a supplier? A Production Manager or administrator adds it (Inventory Items > Edit).'));
  refresh();
  return {
    node: el('div', {}, sel, nameBox, el('div', {}, detailsBtn), notice, note),
    select: sel,
    set(name) {                                                     // KW-82: choose a supplier read from a document; only one already on the approved list
      const o = [...sel.options].find(x => x.value && x.value !== '__new__' && x.value.toLowerCase() === String(name || '').toLowerCase());
      if (!o) return null;
      sel.value = o.value; previous = sel.value; nameBox.style.display = 'none'; refresh();
      return sel;
    },
    async resolve() {
      if (sel.value !== '__new__') return sel.value;
      const wanted = nameBox.value.trim().replace(/\s+/g, ' ');
      const have = (await api('GET', '/consumables/' + c.id + '/suppliers')).suppliers.find(s => s.name.toLowerCase() === wanted.toLowerCase());
      if (have) return have.name;                                  // added meanwhile (or already there)
      const r = await api('POST', '/consumables/' + c.id + '/suppliers', { name: nameBox.value });
      return (r.suppliers.find(s => s.name.toLowerCase() === wanted.toLowerCase()) || { name: wanted }).name;
    },
  };
}
// KW-109 (N. Wrana 2026-12-12): the Receive window serves the operator receiving the goods. It asks ONLY for the supplier (from the item's approved list: the approved-supplier check stays),
// the received date, where it is put away (KW-108), the PO / reference, the shipping documents (file or camera), notes, the condition on arrival (a Problem needs a description; pictures
// by camera or file) and the lots: Shipped (what the supplier sent) and Accepted (what goes into stock). Less accepted than shipped needs Condition = Problem; a lot refused in full is kept
// as a zero lot. Invoice, order, carrier, costs and the rest stay on the delivery and are filled in later from its Documents window. Lots, stock and recall tracing are unchanged.
function filePickerRow(label, opts) {
  opts = opts || {};
  const files = [], list = el('div', { class: 'help', style: 'margin-top:4px' });
  const chooser = el('input', { type: 'file', multiple: true, accept: opts.accept || '', style: 'display:none' });
  const camInput = el('input', { type: 'file', accept: 'image/*', capture: 'environment', style: 'display:none' });
  const draw = () => {
    list.innerHTML = '';
    files.forEach((f, i) => list.append(el('div', {}, '📎 ' + f.name + ' ',
      el('button', { type: 'button', class: 'secondary', style: 'padding:0 6px', onclick: () => { files.splice(i, 1); draw(); } }, 'Remove'))));
  };
  const add = fs => { files.push(...[...fs].filter(Boolean)); draw(); };
  chooser.addEventListener('change', () => { add(chooser.files); chooser.value = ''; });
  camInput.addEventListener('change', () => { add(camInput.files); camInput.value = ''; });
  const node = el('div', { class: 'field' }, el('label', {}, label),
    el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' },
      el('button', { type: 'button', class: 'secondary', onclick: () => chooser.click() }, opts.uploadLabel || 'Upload file'),
      el('button', { type: 'button', class: 'secondary', onclick: async () => {
        const shot = await takePhotoFile();
        if (shot === undefined) camInput.click(); else if (shot) add([shot]);
      } }, '📷 Take photo'), chooser, camInput), list);
  return { node, files };
}
async function receiveStock(c) {
  const today = todayStr();
  let last = null;
  try { last = ((await api('GET', '/consumables/' + c.id + '/lots')).lots || [])[0] || null; } catch (e) { /* no earlier lot */ }
  const packaging = c.isContainer;
  const inp = (attrs, v) => el('input', Object.assign({}, attrs || {}, v != null ? { value: v } : {}));
  c = Object.assign({}, c, { suppliers: ((await api('GET', '/consumables/' + c.id + '/suppliers')).suppliers) || [] });
  const supPick = supplierPicker(c, last && last.supplier || ''), rec = inp({ type: 'date', max: today }, today), recLoc = stockLocationSelect(c);
  const po = inp({ placeholder: 'PO number, or any number that ties it to the invoice' });
  const nt = el('textarea', { rows: 2, placeholder: 'optional' });
  const cond = selectFrom('', [['ok', 'OK'], ['issue', 'Problem']]);
  const condNote = el('textarea', { rows: 2, placeholder: 'what was wrong, what was refused and what happens to it (returned, destroyed…)' });
  const shipDocs = filePickerRow('Shipping documents (bill of lading, packing slip…)');
  const condPics = filePickerRow('Pictures of the problem', { accept: 'image/*', uploadLabel: 'Upload photo' });
  const problemBox = el('div', { style: 'display:none' }, field(reqLabel('What was wrong'), condNote), condPics.node);
  const packOpts = () => [['', '— in ' + c.unit + ' —'], ...(c.packs || []).map(p => [String(p.id), p.name + ' (' + fmt(p.qtyPerPack, 2) + ' ' + c.unit + ')']), ['new', '+ New pack size…']];
  const rows = [], tbody = el('tbody', {});
  const shortNote = el('div', { class: 'help', style: 'color:var(--danger);display:none' }, 'Less was accepted than was shipped: set Condition on arrival to Problem and describe what was refused.');
  const anyShort = () => rows.some(r => r.shipped.value !== '' && +r.qty.value < +r.shipped.value);
  const syncCond = () => {
    problemBox.style.display = cond.value === 'issue' ? '' : 'none';
    shortNote.style.display = anyShort() && cond.value !== 'issue' ? '' : 'none';
  };
  cond.addEventListener('change', syncCond);
  function addRow() {
    const r = {};
    r.pack = selectFrom('', packOpts());
    r.shipped = inp({ type: 'number', min: '0', step: 'any', placeholder: 'shipped' });
    r.qty = inp({ type: 'number', min: '0', step: 'any', placeholder: 'accepted' });
    r.newName = inp({ placeholder: 'pack name, e.g. Box, 50 lb', style: 'display:none;margin-top:4px' });
    r.newQty = inp({ type: 'number', min: '0', step: 'any', placeholder: c.unit + ' per pack', style: 'display:none;margin-top:4px' });
    r.lot = inp({ placeholder: packaging ? 'optional (the PO number is used)' : 'printed on the package' });
    r.exp = inp({ type: 'date' });
    r.price = inp({ type: 'number', min: '0', step: 'any', placeholder: 'price' });
    r.total = el('div', { class: 'help', style: 'margin:2px 0 0' });
    const upd = () => {
      const isNew = r.pack.value === 'new', p = (c.packs || []).find(x => String(x.id) === r.pack.value);
      r.newName.style.display = r.newQty.style.display = isNew ? 'block' : 'none';          // block: stacked under the pack choice (table cells do not wrap)
      r.qty.placeholder = (p || isNew) ? 'packs accepted' : 'accepted (' + c.unit + ')';
      r.shipped.placeholder = (p || isNew) ? 'packs shipped' : 'shipped (' + c.unit + ')';
      r.price.placeholder = p || isNew ? 'price per pack' : 'price per ' + c.unit;
      const per = isNew ? +r.newQty.value : (p ? p.qtyPerPack : null);
      const refused = r.shipped.value !== '' && +r.shipped.value > +r.qty.value ? +r.shipped.value - +r.qty.value : 0;
      const q = v => fmt(v, v % 1 ? 3 : 0);                          // a whole number shows no decimals ("1,000" would read as a thousand)
      r.total.textContent = (per && +r.qty.value ? '= ' + q(per * +r.qty.value) + ' ' + c.unit + ' into stock' : '') + (refused ? (per && +r.qty.value ? '; ' : '') + q(refused) + ' refused' : '');
      syncCond();
    };
    [r.pack, r.qty, r.shipped, r.newQty].forEach(x => { x.addEventListener('input', upd); x.addEventListener('change', upd); });
    r.tr = el('tr', {}, el('td', {}, r.pack, r.newName, r.newQty), el('td', {}, r.shipped), el('td', {}, r.qty, r.total), el('td', {}, r.lot), el('td', {}, r.exp), el('td', {}, r.price),
      el('td', {}, el('button', { type: 'button', class: 'secondary', onclick: () => { if (rows.length > 1) { rows.splice(rows.indexOf(r), 1); r.tr.remove(); syncCond(); } } }, '✕')));
    rows.push(r); tbody.append(r.tr);
    upd();
  }
  addRow();
  const body = el('div', {},
    el('div', { class: 'form-row' }, field('Supplier', supPick.node), field(reqLabel('Received date'), rec), field('Put away at', recLoc)),
    el('div', { class: 'form-row' }, field('PO / reference number (if available)', po)),
    shipDocs.node,
    el('div', { class: 'form-row' }, field(reqLabel('Condition on arrival'), cond)),
    problemBox,
    el('h4', { style: 'margin:10px 0 4px' }, 'Lots received (' + c.unit + ')'),
    el('div', { class: 'tablewrap' }, el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, 'Pack'), el('th', {}, 'Shipped'), el('th', {}, 'Accepted *'),
      el('th', {}, packaging ? 'Manufacturer lot' : 'Manufacturer lot *'), el('th', {}, 'Expiry'), el('th', {}, 'Price (excl. tax)'), el('th', {}, ''))), tbody)),
    shortNote,
    el('div', { style: 'margin:6px 0' }, el('button', { type: 'button', class: 'secondary', onclick: addRow }, '+ Another manufacturer lot')),
    field('Notes', nt),
    el('div', { class: 'help' }, 'Shipped is what the supplier sent (leave it blank when everything was accepted); Accepted is what goes into stock. Units refused at receipt never enter stock: '
      + 'say what was refused and why under Condition on arrival. A lot refused in full (Accepted 0) is still recorded. '
      + (packaging ? 'Packaging has no manufacturer lot: leave it blank and the PO number is used. ' : '')
      + 'Invoice, order and cost details can be added later from the lot’s Documents button. Stock is always counted in ' + c.unit + '; a pack size only converts what you type.'));
  modal('Receive ' + c.name, body, async () => {
    if (cond.value === 'issue' && !condNote.value.trim()) throw new Error('Describe what was wrong on arrival.');
    if (anyShort() && cond.value !== 'issue') throw new Error('Less was accepted than was shipped: set Condition on arrival to Problem and describe what was refused.');
    const lines = rows.map(r => {
      const isNew = r.pack.value === 'new', p = (c.packs || []).find(x => String(x.id) === r.pack.value);
      const base = { supplierLot: r.lot.value, expiryDate: r.exp.value || null, unitPrice: r.price.value === '' ? null : +r.price.value, shipped: r.shipped.value === '' ? null : +r.shipped.value };
      if (isNew) return Object.assign(base, { packs: +r.qty.value, newPack: { name: r.newName.value, qtyPerPack: +r.newQty.value }, priceBasis: 'pack' });
      if (p) return Object.assign(base, { packs: +r.qty.value, packId: p.id, priceBasis: 'pack' });
      return Object.assign(base, { qty: +r.qty.value, priceBasis: 'unit' });
    });
    const supplier = await supPick.resolve();
    const r = await api('POST', '/consumables/' + c.id + '/receive', { supplier, receivedDate: rec.value, poNumber: po.value, arrivalCondition: cond.value,
      conditionNote: cond.value === 'issue' ? condNote.value : '', notes: nt.value, lines, location: recLoc.value });
    const accepted = r.lots.filter(l => l.qtyReceived > 0).length;
    let msg = 'Received as ' + (r.lots.length > 1 ? r.lots.length + ' lots' : 'lot ' + r.lot.lotCode) + (accepted < r.lots.length ? ' (' + (r.lots.length - accepted) + ' refused in full)' : '');
    const attach = async (fs, kind, what) => {
      if (!fs.length) return;
      try { await uploadReceiptDocs(r.receiptId, fs, kind); msg += ', ' + fs.length + ' ' + what; }
      catch (e) { toast('Received, but a file could not be attached (' + e.message + '). Attach it from the lot’s Documents button.', true); }
    };
    await attach(shipDocs.files, 'delivery', 'shipping document' + (shipDocs.files.length === 1 ? '' : 's'));
    if (cond.value === 'issue') await attach(condPics.files, 'condition', 'problem picture' + (condPics.files.length === 1 ? '' : 's'));
    State.ref = await api('GET', '/refdata');
    closeSidePanel();                                              // KW-81: a supplier's record opened beside this window goes with it
    toast(msg); render();
  }, 'Receive', { wide: true });
}
// A delivery's window: its details (fill in or correct), its documents (attach more at any time), and the lots that came with it.
async function openDelivery(lot) {
  let rid = lot.receiptId;
  if (!rid && !mayChange()) { toast('No delivery is recorded for this lot.'); return; }          // (opening it would create one)
  if (!rid) rid = (await api('POST', '/lots/' + lot.id + '/receipt')).id;
  const d = await api('GET', '/receipts/' + rid);
  const f = {};
  const itemIds = [...new Set(d.lots.map(l => l.consumableId))];
  const approved = await Promise.all(itemIds.map(id => api('GET', '/consumables/' + id + '/suppliers').then(r => supplierNames(r.suppliers))));
  const common = approved.length ? approved[0].filter(n => approved.every(a => a.some(x => x.toLowerCase() === n.toLowerCase()))) : [];      // approved for every item on this delivery
  f.supplier = supplierSelect(common, d.supplier || '', false);
  const mk = (key, label, attrs) => { f[key] = el('input', Object.assign({ value: d[key] || '' }, attrs || {})); return field(label, f[key]); };
  const cond = selectFrom('', [['', '—'], ['ok', 'OK'], ['issue', 'Problem found']]); cond.value = d.arrivalCondition || '';
  const reason = el('input', { placeholder: 'required only when you change a value that was already filled in' });
  const kind = selectFrom('', DOC_KINDS), files = el('input', { type: 'file', multiple: true });
  const docsHost = el('div', {});
  const drawDocs = x => {
    docsHost.innerHTML = '';
    docsHost.append(x.attachments.length ? table(['Type', 'File', 'Size', 'Added by', 'When'], x.attachments.map(a => [docKindName(a.kind),
      el('a', { href: receiptDocUrl(x.id, a.id), target: '_blank', rel: 'noopener' }, a.filename), fmt(a.size / 1024, 0) + ' KB', a.uploadedBy || '—', fmtWhen(a.uploadedAt)]))
      : el('div', { class: 'help' }, 'No documents yet.'));
  };
  drawDocs(d);
  const upload = el('button', { type: 'button', onclick: async () => {
    if (!files.files.length) { toast('Choose a file first.', true); return; }
    try { await uploadReceiptDocs(d.id, [...files.files], kind.value); const x = await api('GET', '/receipts/' + d.id); drawDocs(x); files.value = ''; toast('Attached'); }
    catch (e) { toast(e.message, true); }
  } }, 'Attach');
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Received', d.receivedDate), sl('Entered by', d.createdBy || '—'), sl('Lots', d.lots.length)),
    el('div', { class: 'form-row' }, field('Supplier', f.supplier), mk('invoiceNo', 'Invoice number'), mk('invoiceDate', 'Invoice date', { type: 'date' })),
    el('div', { class: 'form-row' }, mk('poNumber', 'PO number'), mk('orderNo', 'Supplier order number'), mk('deliveryDoc', 'Delivery document no.')),
    el('div', { class: 'form-row' }, mk('carrier', 'Carrier'), mk('shipDate', 'Ship date', { type: 'date' }), field('Condition on arrival', cond)),
    el('div', { class: 'form-row' }, mk('currency', 'Currency', { maxlength: '3' }), mk('freight', 'Freight', { type: 'number', min: '0', step: 'any' }),
      mk('tax', 'Tax', { type: 'number', min: '0', step: 'any' }), mk('invoiceTotal', 'Invoice total', { type: 'number', min: '0', step: 'any' })),
    el('div', { class: 'form-row' }, mk('conditionNote', 'If a problem, what'), mk('notes', 'Notes')),
    mayChange() && field('Reason for a correction', reason),
    el('h4', { style: 'margin:12px 0 4px' }, 'Documents'), docsHost,
    mayChange() && el('div', { class: 'form-row' }, field('Type', kind), field('Add files', files), el('div', { class: 'field' }, el('label', {}, ' '), upload)),
    el('h4', { style: 'margin:12px 0 4px' }, 'Lots in this delivery'),
    table(['Lot', 'Item', 'Manufacturer lot', 'Received', 'Price / unit', 'Received as', 'On the invoice'], d.lots.map(l => [mono(l.lotCode), l.item, l.supplierLot, lotReceivedCell(l),
      l.unitPrice != null ? '$' + fmt(l.unitPrice, 4) : '—', l.receivedAs || '—', [l.invoiceDescription, l.lineTotal != null ? 'amount ' + fmt(l.lineTotal, 2) : null].filter(Boolean).join(' · ') || '—']),
      [false, false, false, true, true, false, false]),
    d.log.length ? el('details', { class: 'accordion' }, el('summary', {}, 'History (' + d.log.length + ')'), el('div', { class: 'accordion-body' },
      table(['When', 'By', 'What', 'From', 'To', 'Reason'], d.log.map(g => [fmtWhen(g.at), g.by || '—', g.field, g.oldValue || '—', g.newValue || '—', g.reason || '—'])))) : null);
  modal('Delivery' + (d.invoiceNo ? ' — invoice ' + d.invoiceNo : ''), body, async () => {
    const payload = { reason: reason.value, arrivalCondition: cond.value };
    ['supplier', 'invoiceNo', 'invoiceDate', 'poNumber', 'orderNo', 'deliveryDoc', 'carrier', 'shipDate', 'currency', 'freight', 'tax', 'invoiceTotal', 'conditionNote', 'notes'].forEach(k => { payload[k] = f[k].value; });
    await api('PUT', '/receipts/' + d.id, payload);
    toast('Saved');
  }, 'Save details', { wide: true, viewable: true });
}
function lotStatusBadge(l) {
  if (l.refusedAtReceipt) return badge('disposed', 'Refused at receipt');          // KW-109: every unit shipped was refused (a zero lot)
  if (l.onHold) return badge('hold', 'On hold');
  if (l.expired) return badge('low', 'Expired');
  if (l.expiringSoon) return badge('low', 'Expires in ' + l.daysToExpiry + ' d');
  return l.qtyRemaining > 0 ? badge('ok', 'In stock') : badge('sold', 'Used up');
}
// KW-109: what a lot shows as received -- the accepted quantity, and under it what was shipped and refused at receipt when the delivery was short (a lot refused in full reads 0).
function lotReceivedCell(l) {
  const q = v => fmt(v, v % 1 ? 2 : 0);
  return el('div', { class: 'num' }, q(l.qtyReceived) + ' ' + l.unit,
    l.qtyRefused > 0 ? el('div', { class: 'help', style: 'color:var(--danger)' }, 'shipped ' + q(l.qtyShipped) + ', ' + q(l.qtyRefused) + ' refused at receipt') : null);
}
function lotsTable(items, onTrace) {
  return table(['Lot', 'Manufacturer lot', 'Item', 'Supplier', 'Delivery', 'Received', 'Expiry', 'Received qty', 'Left', 'Status', ''],
    items.map(l => [mono(l.lotCode), el('b', {}, l.supplierLot), l.item + (l.itemNumber ? ' (' + l.itemNumber + ')' : ''), l.supplier || '—',
      [l.invoiceNo ? 'Inv ' + l.invoiceNo : '', l.poNumber ? 'PO ' + l.poNumber : ''].filter(Boolean).join(' · ') || '—', l.receivedDate, l.expiryDate || '—',
      lotReceivedCell(l), num(fmt(l.qtyRemaining, l.qtyRemaining % 1 ? 2 : 0)), lotStatusBadge(l),
      rowActions([['Trace', () => onTrace(l)], (l.receiptId || mayChange()) && ['Documents' + (l.docCount ? ' (' + l.docCount + ')' : ''), () => openDelivery(l)]])]), [false, false, false, false, false, false, false, true, true, false, false]);
}
async function openItemLots(c) {
  const r = await api('GET', '/consumables/' + c.id + '/lots');
  const body = el('div', {});
  body.append(el('div', { class: 'summary-line' }, sl('Item', c.name), sl('On hand', fmt(r.item.onHand, 1) + ' ' + c.unit), sl('In lots', fmt(r.item.onHand - r.untraced, 1) + ' ' + c.unit),
    sl('Not in a lot', fmt(r.untraced, 1) + ' ' + c.unit)));
  body.append(r.untraced > 0 ? el('div', { class: 'help' }, 'Stock that is on hand but not in a lot was counted or received before lots were recorded; it cannot be traced to a manufacturer lot. Receive new stock with its lot number to trace it.') : null);
  body.append(r.lots.length ? lotsTable(r.lots.map(l => l), l => { document.querySelectorAll('.modal-bg').forEach(m => m.remove()); openLotTrace(l.id); })
    : el('div', { class: 'help' }, 'No lots yet. Use Receive to record a delivery with its manufacturer lot number.'));
  modal('Lots of ' + c.name, body, async () => {}, 'Close', { wide: true, noCancel: true });
}
async function openLotFinder() {
  const q = el('input', { placeholder: 'manufacturer lot, KelpWorks lot, supplier or item', style: 'width:100%' });
  const host = el('div', {});
  const draw = async (expiring) => {
    host.innerHTML = '';
    const r = await api('GET', '/lots?q=' + encodeURIComponent(q.value.trim()) + (expiring ? '&expiring=1' : ''));
    host.append(r.lots.length ? lotsTable(r.lots, l => { document.querySelectorAll('.modal-bg').forEach(m => m.remove()); openLotTrace(l.id); })
      : el('div', { class: 'help' }, expiring ? 'Nothing is expired or expiring soon.' : 'No lot matches.'));
  };
  q.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); draw(false); } });
  const body = el('div', {}, el('div', { class: 'form-row' }, q),
    el('div', { style: 'margin:6px 0' }, el('button', { type: 'button', onclick: () => draw(false) }, 'Search'), ' ',
      el('button', { type: 'button', class: 'secondary', onclick: () => draw(true) }, 'Expired / expiring soon')), host);
  modal('Find a lot', body, async () => {}, 'Close', { wide: true, noCancel: true });
  draw(false);
}
async function openLotTrace(id) {
  const d = await api('GET', '/lots/' + id + '/trace');
  const l = d.lot;
  const canEdit = State.user.role === 'admin' || State.user.isQualityManager;
  const body = el('div', {});
  body.append(el('div', { class: 'summary-line' }, sl('Lot', l.lotCode), sl('Manufacturer lot', l.supplierLot), sl('Item', l.item), sl('Supplier', l.supplier || '—'),
    sl('Received', l.receivedDate), sl('Expiry', l.expiryDate || '—'), sl('Left', fmt(l.qtyRemaining, 2) + ' / ' + fmt(l.qtyReceived, 2) + ' ' + l.unit),
    l.qtyRefused > 0 ? sl('Shipped / refused at receipt', fmt(l.qtyShipped, 2) + ' / ' + fmt(l.qtyRefused, 2) + ' ' + l.unit) : null, el('span', {}, 'Status: ', lotStatusBadge(l)),
    sl('Received as', l.receivedAs || '—'), sl('Unit cost', l.unitPrice != null ? '$' + fmt(l.unitPrice, 4) + ' / ' + l.unit : '—'),
    sl('Invoice', l.invoiceNo || '—'), sl('PO', l.poNumber || '—'), sl('Order', l.orderNo || '—'), sl('Documents', l.docCount || 0)));
  if (l.receiptId || mayChange()) body.append(el('div', { style: 'margin:4px 0' }, el('button', { type: 'button', class: 'secondary', onclick: () => openDelivery(l) }, 'Delivery & documents')));
  if (l.onHold) body.append(el('div', { class: 'help', style: 'color:var(--danger);font-weight:600' }, 'On hold: ' + (l.holdReason || '') + ' — no new use is assigned to this lot.'));
  body.append(el('h4', { style: 'margin:10px 0 4px' }, 'Used by (' + d.uses.length + ')'));
  body.append(d.uses.length ? table(['Reference', 'What', 'Quantity', 'Date', canEdit ? '' : null].filter(x => x !== null),
    d.uses.map(u => [mono(u.label), u.detail || '—', num(fmt(u.qty, 2) + ' ' + l.unit), u.date ? fmtWhen(u.date) : '—',
      canEdit && u.useIds.length === 1 ? rowActions([['Move to another lot…', () => moveLotUse(l, u)]]) : (canEdit ? '' : null)].filter(x => x !== null)), [false, false, true, false])
    : el('div', { class: 'help' }, 'Nothing has used this lot yet.'));
  body.append(el('h4', { style: 'margin:12px 0 4px' }, 'Production runs reached (' + d.runs.length + ')'));
  body.append(d.runs.length ? table(['Run', 'Product', 'Run date', 'Release', 'Reached through', 'Finished goods'],
    d.runs.map(r => [mono(r.processingLot), skuName(r.sku), r.runDate || '—', r.releaseState || '—', r.via,
      r.lots.map(x => x.lotNumber + ' (' + fmt(x.qtyOnHand) + ' here, ' + fmt(x.unitsShipped) + ' shipped)').join('; ') || '—']))
    : el('div', { class: 'help' }, 'No production run is linked to this lot.'));
  body.append(el('h4', { style: 'margin:12px 0 4px' }, 'Customers who received product made with this lot (' + d.customers.length + ')'));
  body.append(d.customers.length ? table(['Customer', 'Contact', 'Email', 'Phone', 'Units', 'Lots'],
    d.customers.map(c => [c.name, c.contact || '—', c.email || '—', c.phone || '—', num(fmt(c.units)), c.lots.join(', ')]), [false, false, false, false, true, false])
    : el('div', { class: 'help' }, 'No customer has received product made with this lot.'));
  if (canEdit) {
    body.append(el('div', { style: 'margin-top:10px;display:flex;gap:8px;flex-wrap:wrap' },
      el('button', { type: 'button', class: l.onHold ? '' : 'danger', onclick: () => holdLot(l) }, l.onHold ? 'Release the hold' : 'Put this lot on hold'),
      el('button', { type: 'button', class: 'secondary', onclick: () => editLot(l) }, 'Correct details…'),
      el('button', { type: 'button', class: 'secondary', title: 'Unit cost, pack and quantity received (Quality Manager or administrator)', onclick: () => correctReceipt(l) }, 'Correct receipt…'),
      el('button', { type: 'button', class: 'secondary', onclick: () => putBackInLot(d),
        title: 'Link stock that is on hand but not in a lot back to this lot, when a stocktake count took it out by mistake (Quality Manager or administrator)' }, 'Put stock back in this lot…')));
  }
  if (d.log.length) body.append(el('details', { class: 'accordion' }, el('summary', {}, 'History (' + d.log.length + ')'), el('div', { class: 'accordion-body' },
    table(['When', 'By', 'What', 'Reason'], d.log.map(g => [fmtWhen(g.at), g.by || '—', (g.event === 'received' ? 'Received ' : '') + (g.detail || ''), g.reason || '—'])))));
  body.append(el('div', { style: 'margin-top:8px' }, el('button', { type: 'button', class: 'secondary', onclick: () => printLotTrace(d) }, '🖨 Print this trace')));
  modal('Trace of lot ' + l.supplierLot + ' (' + l.lotCode + ')', body, async () => {}, 'Close', { wide: true, noCancel: true });
}
function lotReload(id) { document.querySelectorAll('.modal-bg').forEach(m => m.remove()); return openLotTrace(id); }
function holdLot(l) {
  const reason = el('input', { placeholder: l.onHold ? 'why the hold is lifted' : 'e.g. supplier recall notice' });
  modal(l.onHold ? 'Release the hold on ' + l.lotCode : 'Put ' + l.lotCode + ' on hold', el('div', {}, field('Reason (required)', reason),
    el('div', { class: 'help' }, l.onHold ? 'New uses will be assigned to this lot again.' : 'No new use of this item will be assigned to this lot. Use already recorded stays on the record.')),
    async () => { await api('PUT', '/lots/' + l.id, { onHold: !l.onHold, reason: reason.value }); toast('Saved'); await lotReload(l.id); }, 'Save');
}
async function editLot(l) {
  const approvedList = supplierNames((await api('GET', '/consumables/' + l.consumableId + '/suppliers')).suppliers);
  const sl_ = el('input', { value: l.supplierLot }), sup = supplierSelect(approvedList, l.supplier || '', false), exp = el('input', { type: 'date', value: l.expiryDate || '' }), po = el('input', { value: l.poRef || '' }),
    nt = el('input', { value: l.notes || '' }), reason = el('input', { placeholder: 'e.g. misread the label' });
  modal('Correct lot details', el('div', {}, el('div', { class: 'form-row' }, field('Manufacturer lot number', sl_), field('Supplier', sup)),
    el('div', { class: 'form-row' }, field('Expiry date', exp), field('PO / reference', po)), field('Notes', nt), field('Reason for the correction (required)', reason)),
    async () => { await api('PUT', '/lots/' + l.id, { supplierLot: sl_.value, supplier: sup.value, expiryDate: exp.value || null, poRef: po.value, notes: nt.value, reason: reason.value });
      toast('Saved'); await lotReload(l.id); }, 'Save');
}
// KW-91: an administrator corrects what a received lot recorded (unit cost, line amount, pack, quantity). A quantity change moves the item's stock by the difference (one ledger line).
async function correctReceipt(l) {
  const item = (await api('GET', '/consumables')).consumables.find(x => x.id === l.consumableId) || {};
  const packs = item.packs || [];
  const had = /^([0-9.]+) x (.+)$/.exec(l.receivedAs || '');
  const hadPack = had ? packs.find(p => p.name === had[2]) : null;
  const used = Math.round((l.qtyReceived - l.qtyRemaining) * 1e6) / 1e6;
  const packSel = selectFrom('', [['', 'No pack (enter the quantity)'], ...packs.map(p => [String(p.id), p.name + ' (' + fmt(p.qtyPerPack, 4) + ' ' + l.unit + ' each)'])]);
  packSel.value = hadPack ? String(hadPack.id) : '';
  const packsInp = el('input', { type: 'number', min: '0', step: 'any', value: had ? had[1] : '' });
  const qtyInp = el('input', { type: 'number', min: '0', step: 'any', value: String(l.qtyReceived) });
  const priceInp = el('input', { type: 'number', min: '0', step: 'any', value: l.unitPrice ?? '', placeholder: 'blank = not recorded' });
  const basisSel = selectFrom('', [['unit', 'per ' + l.unit], ['pack', 'per pack']]);
  const totalInp = el('input', { type: 'number', min: '0', step: 'any', value: l.lineTotal ?? '', placeholder: 'blank = not recorded' });
  const reason = el('input', { placeholder: 'e.g. invoice shows 12 boxes, not 10' });
  const packsField = field('Number of packs', packsInp), qtyField = field('Quantity received (' + l.unit + ')', qtyInp);
  const note = el('div', { class: 'help' });
  const selPack = () => packs.find(p => String(p.id) === packSel.value) || null;
  const sync = () => {
    const p = selPack();
    packsField.style.display = p ? '' : 'none';
    qtyInp.disabled = !!p;
    if (p && +packsInp.value > 0) qtyInp.value = String(Math.round(+packsInp.value * p.qtyPerPack * 1e6) / 1e6);
    const q = +qtyInp.value, d = Math.round((q - l.qtyReceived) * 1e6) / 1e6;
    note.textContent = !(q > 0) ? 'Enter a quantity greater than 0.' : (d === 0 ? 'The quantity is unchanged: stock does not move.'
      : 'Stock changes by ' + (d > 0 ? '+' : '') + fmt(d, 4) + ' ' + l.unit + ' (one ledger line). ' + (q < used ? 'Not allowed: ' + fmt(used, 4) + ' ' + l.unit + ' of this lot has already been used.' : (used > 0 ? 'Used from this lot so far: ' + fmt(used, 4) + ' ' + l.unit + '.' : ''))).trim();
  };
  [packSel, packsInp, qtyInp].forEach(i => i.addEventListener('input', sync));
  packSel.addEventListener('change', sync);
  sync();
  modal('Correct what was received: ' + l.lotCode, el('div', {},
    el('div', { class: 'help' }, 'Quality Manager or administrator. Every change is logged on the lot and its delivery with your name and the reason. Use this when the receipt was entered wrongly; the item’s own cost per unit is not changed.'),
    el('div', { class: 'form-row' }, field('Pack', packSel), packsField), qtyField, note,
    el('div', { class: 'form-row' }, field('Unit cost', priceInp), field('Cost is', basisSel)), field('Line amount (invoice)', totalInp),
    field('Reason for the correction (required)', reason)),
    async () => {
      const body = { reason: reason.value, unitPrice: priceInp.value === '' ? null : +priceInp.value, priceBasis: basisSel.value, lineTotal: totalInp.value === '' ? null : +totalInp.value };
      if (selPack()) { body.packId = +packSel.value; body.packs = +packsInp.value; }
      else { body.packId = null; body.qtyReceived = +qtyInp.value; }
      await api('POST', '/lots/' + l.id + '/correct', body);
      toast('Corrected'); await lotReload(l.id); await refreshInventoryItems();
    }, 'Save the correction');
}
// KW-112: redraw the Inventory Items table behind an open window (the window and the page's scroll position stay). The change is already saved, so a failed redraw is only a message.
async function refreshInventoryItems() {
  if (State.tab !== 'consumables') return;
  const y = window.scrollY, fresh = el('div', {});
  try { await pageConsumables(fresh); } catch (e) { toast('Saved, but the Inventory Items table could not be refreshed: ' + e.message, true); return; }
  if (State.tab !== 'consumables') return;
  $('#view').replaceChildren(...fresh.childNodes);
  window.scrollTo(0, y);
}
// KW-112: link stock that is on hand but in no lot back to the lot a stocktake count took it from. Nothing moves: only the lot's Left and the count's recorded use change.
function putBackInLot(d) {
  const l = d.lot, q = v => fmt(v, v % 1 ? 2 : 0) + ' ' + l.unit, r6 = v => Math.round(v * 1e6) / 1e6;
  if (!d.countUses.length) { toast('No stocktake count took stock from this lot, so there is nothing to put back.', true); return; }
  if (!(d.notInALot > 0)) { toast('All of this item’s stock is already in a lot, so there is nothing to put back.', true); return; }
  const sel = selectFrom('', d.countUses.map(u => [String(u.useId), fmtWhen(u.date) + ' — ' + u.reason + ' — ' + q(u.qty)]));
  const qty = el('input', { type: 'number', min: '0', step: 'any' });
  const reason = el('input', { placeholder: 'e.g. counted to 0 by mistake before a transfer' });
  const use = () => d.countUses.find(u => String(u.useId) === sel.value);
  const most = () => Math.min(use().qty, d.notInALot);
  const preview = el('div', {}), note = el('div', { class: 'help' });
  const draw = () => {
    const n = +qty.value, ok = n > 0 && n <= most() + 1e-9;
    note.textContent = 'At most ' + q(most()) + ' can be put back from this count.';
    note.style.color = ok ? '' : 'var(--danger)';
    preview.innerHTML = '';
    preview.append(table(['', 'Before', 'After'], [['Left in this lot', l.qtyRemaining, 1], ['Used by this count', use().qty, -1], ['On hand, not in a lot', d.notInALot, -1]]
      .map(([label, v, sign]) => [label, num(q(v)), num(ok ? q(r6(v + sign * n)) : '—')]), [false, true, true]));
  };
  sel.addEventListener('change', () => { qty.value = String(most()); draw(); });
  qty.addEventListener('input', draw);
  qty.value = String(most()); draw();
  modal('Put stock back in lot ' + l.lotCode, el('div', {},
    el('div', { class: 'help' }, 'Use this when a stocktake count took stock out of this lot by mistake and the stock is still on hand. No stock moves: on hand, the locations and the quantity received stay the same. The change is logged with your name and the reason.'),
    field('Count to take back', sel), field('Quantity to put back (' + l.unit + ')', qty), note, preview, field('Reason (required)', reason)),
    async () => {
      await api('POST', '/lots/' + l.id + '/put-back', { useId: +sel.value, qty: qty.value, reason: reason.value });
      toast('Put back in the lot'); await lotReload(l.id); await refreshInventoryItems();
    }, 'Put back');
}
async function moveLotUse(l, u) {
  const r = await api('GET', '/consumables/' + l.consumableId + '/lots');
  const others = r.lots.filter(x => x.id !== l.id && !x.onHold && x.qtyRemaining >= u.qty);
  if (!others.length) { toast('No other lot of this item has enough left.', true); return; }
  const sel = selectFrom('', others.map(x => [String(x.id), x.supplierLot + ' (' + x.lotCode + ') — ' + fmt(x.qtyRemaining, 2) + ' left']));
  const reason = el('input', { placeholder: 'e.g. the operator used the other bag' });
  modal('Move this use to another lot', el('div', {}, el('div', { class: 'help' }, u.label + ' used ' + fmt(u.qty, 2) + ' ' + l.unit + ' from ' + l.supplierLot + '.'),
    field('Actually came from', sel), field('Reason (required)', reason)),
    async () => { await api('POST', '/lots/uses/' + u.useIds[0] + '/move', { lotId: +sel.value, reason: reason.value }); toast('Moved'); await lotReload(l.id); }, 'Move');
}
function printLotTrace(d) {
  const l = d.lot;
  const rows = (items, cols) => items.map(i => '<tr>' + cols.map(c => '<td>' + escHtml(String(c(i) ?? '')) + '</td>').join('') + '</tr>').join('');
  const html = '<h2>Lot trace: ' + escHtml(l.supplierLot) + ' (' + escHtml(l.lotCode) + ')</h2><p>' + escHtml(l.item) + ' &middot; supplier ' + escHtml(l.supplier || '-') + ' &middot; received ' + escHtml(l.receivedDate)
    + ' &middot; expiry ' + escHtml(l.expiryDate || '-') + (l.onHold ? ' &middot; ON HOLD: ' + escHtml(l.holdReason || '') : '') + '</p>'
    + '<h3>Production runs reached</h3><table><tr><th>Run</th><th>Product</th><th>Reached through</th><th>Finished goods</th></tr>'
    + rows(d.runs, [r => r.processingLot, r => skuName(r.sku), r => r.via, r => r.lots.map(x => x.lotNumber).join('; ')]) + '</table>'
    + '<h3>Customers</h3><table><tr><th>Customer</th><th>Contact</th><th>Email</th><th>Phone</th><th>Units</th><th>Lots</th></tr>'
    + rows(d.customers, [c => c.name, c => c.contact, c => c.email, c => c.phone, c => c.units, c => c.lots.join(', ')]) + '</table>';
  const w = window.open('', '_blank');
  if (!w) return;
  w.document.write('<!doctype html><title>Lot trace</title><style>body{font:13px Arial,sans-serif;margin:24px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #999;padding:4px 6px;text-align:left}</style>' + html);
  w.document.close();
  printWhenReady(w);
}
async function materialsCard(runId) {
  const m = (await api('GET', '/lots/run/' + runId)).materials;
  const rows = [];
  m.forEach(x => {
    if (!x.lots.length) rows.push([x.item, num(fmt(x.used, 2) + ' ' + x.unit), '—', '—', '—', x.untraced ? badge('low', 'No lot recorded') : '']);
    x.lots.forEach((l, i) => rows.push([i ? '' : x.item, num(fmt(l.qty, 2) + ' ' + x.unit), l.supplierLot, l.supplier || '—', l.expiryDate || '—',
      i === x.lots.length - 1 && x.untraced ? badge('low', fmt(x.untraced, 2) + ' no lot') : '']));
  });
  return el('div', { class: 'sign-box' }, el('h4', {}, 'Materials used and their lots'),
    m.length ? table(['Item', 'Used', 'Manufacturer lot', 'Supplier', 'Expiry', ''], rows, [false, true, false, false, false, false])
      : el('div', { class: 'help' }, 'No inventory usage is recorded against this run.'),
    el('div', { class: 'help' }, 'Lots are assigned when the stock is used (earliest expiry first). “No lot recorded” means stock was used that was received before lots were recorded.'));
}
// The item's approved suppliers: listed for everyone, changed (immediately, each change is logged) by an administrator or Production Manager.
function supplierEditor(c) {
  const host = el('div', { class: 'field' });
  const draw = list => {
    host.replaceChildren(el('label', {}, 'Approved suppliers (a delivery’s supplier is chosen from this list)'),
      list.length ? el('div', { class: 'chips' }, ...list.map(s => el('span', { class: 'badge', style: 'margin:2px 4px 2px 0' }, s.name, ' ',
        canMaintainSuppliers() ? el('a', { href: '#', title: 'Remove ' + s.name + ' from this item', onclick: async e => { e.preventDefault();
          try { draw((await api('DELETE', '/consumables/' + c.id + '/suppliers/' + s.id)).suppliers); } catch (x) { toast(x.message, true); } } }, '✕') : null)))
        : el('div', { class: 'help' }, 'None yet.'));
    if (!canMaintainSuppliers()) { host.append(el('div', { class: 'help' }, 'A Production Manager or administrator maintains this list.')); return; }
    const name = el('input', { placeholder: 'supplier name', style: 'max-width:260px' });
    const add = async () => { try { draw((await api('POST', '/consumables/' + c.id + '/suppliers', { name: name.value })).suppliers); } catch (x) { toast(x.message, true); } };
    name.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
    host.append(el('div', { style: 'display:flex;gap:6px;margin-top:4px' }, name, el('button', { type: 'button', class: 'secondary', onclick: add }, '+ Add')));
  };
  draw(c.suppliers || []);
  return host;
}
// KW-110 (decisions N. Wrana 2026-12-14): an item's window in headed sections that depend on the kind of item -- General, then Product identity (reagents and CIP agents) or
// Container properties (packaging), then Approved suppliers and History. The rules behind every field are unchanged (KW-86 identity reason, KW-89 / KW-90 administrator-only rename
// and IBC flag, the locked Used IBC pool, the duplicate warning). The manufacturer product code is no longer shown or sent, so a code already stored stays as it is.
const IBC_FLAG_LABEL = 'Count in a run’s “New IBCs filled”';
const IBC_FLAG_HELP = 'Tick this for 1,000 L IBC totes: each one a production run fills is counted as a new IBC. Only an administrator changes it; every change is logged.';
function itemSection(title, ...children) {
  const kids = children.flat().filter(Boolean);
  return kids.length ? el('section', { class: 'item-section' }, el('h4', {}, title), ...kids) : null;
}
function editC(c) {
  const locs = State.ref.locations.map(l => [l, l]);
  const litresInp = c.isContainer
    ? el('input', { type: 'number', min: '0', step: 'any', value: c.litresEach ?? '', placeholder: 'blank if not a finished-goods package' })
    : null;
  const isPlainReagent = !c.isContainer;
  const typeSel = isPlainReagent ? selectFrom('', [['', '— none —'], ...REAGENT_TYPES.map(t => [t, t])]) : null;
  if (typeSel) typeSel.value = c.reagentType || '';
  const organicCb = isPlainReagent ? el('input', { type: 'checkbox' }) : null;          // KW-46
  if (organicCb) organicCb.checked = !!c.organic;
  const makerInp = el('input', { value: c.manufacturer ?? '', placeholder: c.isContainer ? 'optional: the maker, not the seller' : 'the maker, not the seller' });
  const chemInp = isPlainReagent ? el('input', { value: c.chemical ?? '', placeholder: 'e.g. Potassium sorbate' }) : null;
  const gradeSel = isPlainReagent ? itemChoices(ITEM_GRADES, 'Select grade(s)…', 'Other grade(s), separated by commas', null, c.grade || '') : null;
  const formSel = isPlainReagent ? itemChoices(ITEM_FORMS, 'Select form(s)…', 'Other form or concentration', null, c.form || '') : null;
  // KW-89: only an administrator renames an item; the Used IBC pool is locked; a reagent type has one default item, chosen by item number.
  const isAdminUser = State.user.role === 'admin';
  const canRename = isAdminUser && !c.locked;                     // KW-90: containers too
  const ibcCb = c.isContainer ? el('input', { type: 'checkbox' }) : null;           // KW-90: decides the run's New IBCs filled
  if (ibcCb) { ibcCb.checked = !!c.isIbc; ibcCb.disabled = !isAdminUser || !!c.locked; }
  const nameInp = canRename ? el('input', { value: c.name }) : null, renameReason = canRename ? el('input', { placeholder: 'required when you change the name' }) : null;
  const prevNames = (c.previousNames || []).length ? el('div', { class: 'help' }, 'Previously called: ' + c.previousNames.join('; ') + '. An old name cannot be given to another item.') : null;
  const defaultCb = isAdminUser && isPlainReagent && c.reagentType ? el('input', { type: 'checkbox' }) : null;
  if (defaultCb) { defaultCb.checked = !!c.isTypeDefault; defaultCb.disabled = !!c.isTypeDefault; }
  if (c.locked && litresInp) litresInp.disabled = true;
  const reasonInp = el('input', { placeholder: 'required to change a value that is already filled in' });
  const identityHelp = isPlainReagent && c.lotCount ? el('div', { class: 'help', style: 'color:var(--danger)' },
    'This item has been received (' + c.lotCount + ' lot' + (c.lotCount === 1 ? '' : 's') + '). Changing its manufacturer, chemical, grade or form rewrites what past receipts and runs refer to: if the product is different, add a NEW item instead. A change needs a reason and is logged. Filling in a blank needs none.') : null;
  const body = el('div', {},
    c.locked ? el('div', { class: 'card', style: 'margin:0 0 10px;padding:10px' }, el('b', {}, '🔒 Locked system item. '), 'The program relies on this item (emptied totes return to it), so it cannot be renamed or changed by anyone. Stock can still be counted, received and written off.') : null,
    itemSection('General',
      nameInp ? el('div', { class: 'form-row' }, field('Name', nameInp), field('Reason for renaming', renameReason)) : null,
      nameInp && c.isContainer ? el('div', { class: 'help' }, 'Records already written keep the name they were written with; the new name is used from now on.') : null,
      el('div', { class: 'form-row' },
        field('Item #', el('input', { id: 'c_itemno', value: c.itemNumber ?? '', placeholder: 'Auto-assigned (e.g. RGT-008) — leave blank' })),
        field('Stock unit (fixed)', el('input', { value: c.unit, disabled: true }))),
      el('div', { class: 'form-row' },
        field('Reorder level', el('input', { type: 'number', id: 'c_re', value: c.reorderLevel, step: '0.1' })),
        field('Cost per unit', el('input', { type: 'number', id: 'c_cost', value: c.costPerUnit ?? '', step: '0.01' }))),
      field('Warehouse location', editableSelect(locs, 'c_loc'))),
    isPlainReagent ? itemSection('Product identity',
      field('Reagent type (items of one type are offered together in the production log)', typeSel),
      el('div', { class: 'form-row' }, field('Chemical', chemInp), field('Manufacturer', makerInp)),
      el('div', { class: 'form-row' }, field('Grade (one or more)', gradeSel.el), field('Form or concentration (one or more)', formSel.el)),
      el('div', { class: 'check-group' }, checkLine(organicCb, 'Organic grade', 'The only grade an organic product may use. Changes are logged.'),
        defaultCb ? checkLine(defaultCb, 'Default ' + c.reagentType + ' item', c.isTypeDefault ? 'This is the item the production log preselects. To change it, open the item that should be the default.' : 'Preselected in the production log for ' + c.reagentType + '. The change is logged.') : null),
      identityHelp, identityHelp ? field('Reason for the change', reasonInp) : null)
      : itemSection('Container properties',
        el('div', { class: 'form-row' }, field('Manufacturer', makerInp), field('Volume (L)', litresInp)),
        el('div', { class: 'check-group' }, checkLine(ibcCb, IBC_FLAG_LABEL, IBC_FLAG_HELP))),
    itemSection('Approved suppliers', supplierEditor(c)),
    itemSection('History', prevNames));
  body.querySelector('#c_loc').value = c.location || '';
  modal('Edit ' + c.name, body, async () => {
    const payload = { reorderLevel: +body.querySelector('#c_re').value, costPerUnit: body.querySelector('#c_cost').value || null, location: body.querySelector('#c_loc').value,
      itemNumber: body.querySelector('#c_itemno').value };
    if (c.isContainer) {
      payload.litresEach = litresInp.value.trim() === '' ? null : +litresInp.value;
      if (isAdminUser) payload.isIbc = ibcCb.checked;
    }
    if (typeSel) payload.reagentType = typeSel.value || null;
    if (organicCb) payload.organic = organicCb.checked;
    if (nameInp && nameInp.value.trim() !== c.name) { payload.name = nameInp.value; payload.renameReason = renameReason.value; }          // KW-89
    if (defaultCb && defaultCb.checked && !c.isTypeDefault) payload.isTypeDefault = true;
    payload.manufacturer = makerInp.value;                                                    // KW-86 (KW-110: the product code is not sent, so it is kept)
    if (isPlainReagent) { payload.chemical = chemInp.value; payload.grade = gradeSel.value; payload.form = formSel.value; payload.identityReason = reasonInp.value; }
    await api('PUT', '/consumables/' + c.id, payload);
    State.ref = await api('GET', '/refdata');
    toast('Updated'); render();
  }, 'Save', { viewable: true });
}
// Every receive/use/bulk-import/live Packaging-Sample Point deduction against
// a container logs a consumable_txns row -- clicking its line in the
// Packaging table opens the full trail, timestamped and attributed to
// whoever made each change (blank for the rare change made with no signed-in
// user, e.g. a very old row from before user_name was tracked).
function consumableHistoryTable(log) {
  if (!log.length) return el('div', { class: 'help' }, 'No changes logged yet.');
  // Same "~10 rows then scroll" pattern as the Feedstock Stability log.
  return el('div', { class: 'tablewrap stability-log-scroll', style: 'margin-top:6px' },
    el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, 'When'), el('th', { class: 'num' }, 'Change'), el('th', {}, 'Location'),
        el('th', {}, 'Reason'), el('th', {}, 'Reference'), el('th', {}, 'By'))),
      el('tbody', {}, ...log.map(r => el('tr', {},
        el('td', { class: 'muted' }, fmtWhen(r.createdAt)),
        el('td', { class: 'num' }, el('b', {}, (r.delta > 0 ? '+' : '') + fmt(r.delta, r.delta % 1 ? 2 : 0))),
        el('td', {}, r.location || '—'),
        el('td', {}, r.reason || '—'),
        el('td', { class: 'muted' }, r.ref || '—'),
        el('td', {}, r.userName || '—'))))));
}
async function showConsumableHistory(c) {
  const data = await api('GET', '/consumables/' + c.id + '/history');
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Item', c.name), sl('On hand', fmt(c.onHand, c.isContainer ? 0 : 1) + ' ' + c.unit)),
    consumableHistoryTable(data.history));
  modal('Transaction history — ' + c.name, body, async () => {}, 'Close', { noCancel: true });
}
// What an item IS (KW-86): a different manufacturer, grade, form / concentration, organic status or SDS is a NEW item; a different supplier is not.
// Grade and Form can each hold several choices (an acid can be anhydrous AND granular); "Organic" is its own checkbox, not a grade.
const ITEM_GRADES = ['Food', 'FCC', 'Technical', 'USP', 'Reagent'];
const ITEM_FORMS = ['anhydrous', 'monohydrate', 'granular', 'powder', 'liquid'];
const sentenceCase = s => (s || '').charAt(0).toUpperCase() + (s || '').slice(1).toLowerCase();
// A short name: "Chemical, form(s) - Manufacturer", then in brackets only what the plain name would hide: a grade that is not the usual food grade, and (Org) for organic.
// The Grade field still holds every grade, and the item tables and pickers show it beside the name.
const NAME_COMMON_GRADES = ['food', 'fcc'];
function suggestItemName(p) {
  const list = s => (s || '').split(/[,;]/).map(x => x.trim()).filter(Boolean);
  const head = [(p.chemical || '').trim(), ...list(p.form)].filter(Boolean).join(', ');
  const tags = [...list(p.grade).filter(g => !NAME_COMMON_GRADES.includes(g.toLowerCase())), ...(p.organic ? ['Org'] : [])];
  return ([head, (p.manufacturer || '').trim()].filter(Boolean).join(' - ') + (tags.length ? ' (' + tags.join(', ') + ')' : '')).trim();
}
// A tidy checkbox: the box beside its label, with an optional line of help underneath.
function checkLine(input, label, help) {
  return el('label', { class: 'check-line' }, input, el('span', {}, el('span', { class: 'check-text' }, label), help ? el('span', { class: 'help' }, help) : null));
}
const itemChoices = (list, placeholder, other, onChange, initial) => buildMultiSelectDropdown(list.map(v => ({ value: v, label: v })), initial || '', { placeholder, otherPlaceholder: other, onChange });
function addConsumable() {
  const locs = State.ref.locations.map(l => [l, l]);
  // Admin-only: a CIP cleaning agent is offered on CIP Log chemical lines.
  const cipCb = State.user.role === 'admin' ? el('input', { type: 'checkbox' }) : null;
  const typeSel = selectFrom('', [['', '— none —'], ...REAGENT_TYPES.map(t => [t, t])]);
  const organicNew = el('input', { type: 'checkbox' });
  const nameInp = el('input', { id: 'n_name' });
  const chem = el('input', { id: 'n_chem', placeholder: 'e.g. Potassium sorbate' }), maker = el('input', { id: 'n_maker', placeholder: 'the maker, not the seller' });
  const gradeSel = itemChoices(ITEM_GRADES, 'Select grade(s)…', 'Other grade(s), separated by commas', () => refreshName());
  const formSel = itemChoices(ITEM_FORMS, 'Select form(s) (optional)…', 'Other form or concentration, e.g. 15 % PAA', () => refreshName());
  const dupCb = el('input', { type: 'checkbox' });
  const dupRow = el('div', { class: 'hidden' }, checkLine(dupCb, 'Add it anyway: I checked and it is a different product.', 'This looks like an item you already have.'));
  let nameTouched = false, chemTouched = false;
  const suggested = () => suggestItemName({ chemical: chem.value, form: formSel.value, grade: gradeSel.value, manufacturer: maker.value, organic: organicNew.checked });
  const refreshName = () => { if (!nameTouched) nameInp.value = suggested(); };
  nameInp.addEventListener('input', () => { nameTouched = true; });
  chem.addEventListener('input', () => { chemTouched = true; });
  typeSel.addEventListener('change', () => { if (!chemTouched && typeSel.value) chem.value = sentenceCase(typeSel.value); refreshName(); });
  [chem, maker].forEach(x => x.addEventListener('input', refreshName));
  organicNew.addEventListener('change', refreshName);
  const useSuggested = el('a', { href: '#', onclick: e => { e.preventDefault(); nameTouched = false; refreshName(); } }, 'Use the suggested name');
  const body = el('div', {},
    el('div', { class: 'card', style: 'margin:0 0 10px;padding:10px' }, el('b', {}, 'One item = one specific product. '),
      'A different manufacturer, grade, form / concentration, organic status or safety data sheet means a NEW item. A different supplier or distributor is NOT a new item: add it as an approved supplier of the item. ',
      'The lot / batch number and the pack size are recorded when you receive.'),
    itemSection('General',
      field('Name (suggested from Product identity below; you can edit it)', nameInp),
      el('div', { class: 'help', style: 'margin:-4px 0 8px' }, useSuggested),
      el('div', { class: 'form-row' }, field('Stock unit (fixed once added)', selectFrom('', STOCK_UNITS.map(u => [u, u]), null, 'n_unit')),
        field('Item #', el('input', { id: 'n_itemno', placeholder: 'Auto-assigned (e.g. RGT-008) — leave blank' }))),
      el('div', { class: 'form-row' }, field('On hand', el('input', { type: 'number', id: 'n_oh', value: '0' })),
        field('Reorder level', el('input', { type: 'number', id: 'n_re', value: '0' }))),
      el('div', { class: 'form-row' }, field('Cost per unit', el('input', { type: 'number', id: 'n_cost', step: '0.01' })),
        field('Warehouse location', editableSelect(locs, 'n_loc')))),
    itemSection('Product identity',
      el('div', { class: 'form-row' }, field('Reagent type (items of one type are offered together in the production log)', typeSel), field('Chemical', chem)),
      field('Manufacturer *', maker),
      el('div', { class: 'form-row' }, field('Grade * (one or more)', gradeSel.el), field('Form or concentration (one or more)', formSel.el)),
      el('div', { class: 'check-group' },
        checkLine(organicNew, 'Organic grade', 'The only grade an organic product may use.'),
        cipCb ? checkLine(cipCb, 'CIP cleaning agent', 'Offered on CIP Log lines.') : null)),
    dupRow);
  modal('Add reagent', body, async () => {
    try {
      await api('POST', '/consumables', { name: nameInp.value, unit: body.querySelector('#n_unit').value, onHand: +body.querySelector('#n_oh').value, reorderLevel: +body.querySelector('#n_re').value,
        costPerUnit: body.querySelector('#n_cost').value || null, location: body.querySelector('#n_loc').value, itemNumber: body.querySelector('#n_itemno').value,
        isCipAgent: cipCb ? cipCb.checked : false, reagentType: typeSel.value || null, organic: organicNew.checked,
        chemical: chem.value, manufacturer: maker.value, grade: gradeSel.value, form: formSel.value, confirmDuplicate: dupCb.checked });
    } catch (e) {
      if (e.code === 'likely_duplicate') dupRow.classList.remove('hidden');
      throw e;
    }
    State.ref = await api('GET', '/refdata');
    toast('Added'); render();
  }, 'Add');
}
// Admin-only: introduces a brand-new container type (Packaging output unit)
// -- editing/receiving/using an existing one is
// open to everyone via editC / receiveStock / adjustStock below.
function addContainerType() {
  const locs = State.ref.locations.map(l => [l, l]);
  const litresInp = el('input', { type: 'number', min: '0', step: 'any', placeholder: 'e.g. 1000 for an IBC; blank if not a finished-goods package' });
  const ibcCb = el('input', { type: 'checkbox' });
  const body = el('div', {},
    itemSection('General',
      el('div', { class: 'form-row' }, field('Name', el('input', { id: 'n_name', placeholder: 'e.g. 4 L' })),
        field('Stock unit (fixed once added)', (() => { const s = selectFrom('', STOCK_UNITS.map(u => [u, u]), null, 'n_unit'); s.value = 'ea'; return s; })())),
      field('Item #', el('input', { id: 'n_itemno', placeholder: 'Auto-assigned (e.g. PKG-008) — leave blank' })),
      el('div', { class: 'form-row' }, field('On hand', el('input', { type: 'number', id: 'n_oh', value: '0' })),
        field('Reorder level', el('input', { type: 'number', id: 'n_re', value: '0' }))),
      el('div', { class: 'form-row' }, field('Cost per unit', el('input', { type: 'number', id: 'n_cost', step: '0.01' })),
        field('Warehouse location', editableSelect(locs, 'n_loc')))),
    itemSection('Container properties',
      el('div', { class: 'form-row' }, field('Manufacturer (optional)', el('input', { id: 'n_maker', placeholder: 'the maker, not the seller' })), field('Volume (L)', litresInp)),
      el('div', { class: 'check-group' }, checkLine(ibcCb, IBC_FLAG_LABEL, 'Tick this for 1,000 L IBC totes: each one a production run fills is counted as a new IBC (needs a volume).'))));
  modal('Add container type', body, async () => {
    await api('POST', '/consumables', {
      name: body.querySelector('#n_name').value, unit: body.querySelector('#n_unit').value,
      onHand: +body.querySelector('#n_oh').value, reorderLevel: +body.querySelector('#n_re').value,
      costPerUnit: body.querySelector('#n_cost').value || null, location: body.querySelector('#n_loc').value,
      isContainer: true, litresEach: litresInp.value.trim() === '' ? null : +litresInp.value,
      isIbc: ibcCb.checked, itemNumber: body.querySelector('#n_itemno').value,
      manufacturer: body.querySelector('#n_maker').value
    });
    State.ref = await api('GET', '/refdata');
    toast('Container type added'); render();
  }, 'Add');
}
// Admin-only bulk stock-count import (e.g. after a physical stocktake) --
// same CSV-upload UX as openFeedstockImport, but sets an absolute on-hand
// count per row rather than creating new records.
function openContainerBulkImport() {
  let csvText = '';
  const fileInput = el('input', { type: 'file', accept: '.csv,text/csv' });
  const status = el('div', { class: 'help' });
  fileInput.addEventListener('change', () => {
    csvText = ''; status.textContent = '';
    const f = fileInput.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      csvText = String(reader.result || '');
      const rows = csvText.split(/\r\n|\r|\n/).filter(l => l.trim() !== '').length - 1;
      status.textContent = f.name + ' — ' + Math.max(rows, 0) + ' row(s) ready to import.';
    };
    reader.onerror = () => { status.textContent = 'Could not read ' + f.name; };
    reader.readAsText(f);
  });
  const body = el('div', {},
    el('div', { class: 'help' },
      'Set an absolute on-hand count for many reagents/containers/labels at once, by name — e.g. after a physical stocktake. Download the template, fill it in, then upload it here.'),
    el('div', { style: 'margin:10px 0' },
      el('a', { href: 'templates/consumables_bulk_import_template.csv', download: 'consumables_bulk_import_template.csv' },
        '⬇ Download CSV template')),
    field('CSV file', fileInput),
    status,
    el('div', { class: 'help' },
      'Required columns: name (must exactly match an existing item — quote it if the name itself contains a comma), onHand. Optional: reason.'));
  modal('Bulk import inventory counts (CSV)', body, async () => {
    if (!csvText.trim()) throw new Error('Choose a CSV file to import.');
    const r = await api('POST', '/consumables/bulk', { csvText });
    State.ref = await api('GET', '/refdata');
    toast('Updated ' + r.updated + ' item(s).');
    render();
  }, 'Import');
}

/* ---------------- Reports (KW-111) ---------------- */
// The tab is a report picker. The server owns the list (GET /api/reports) and every number and its formatting (the screen, Print, PDF, Excel and CSV are drawn
// from the same answer), so a new report is a builder on the server plus its filters here: REPORT_FILTERS[key](state, changed, options) -> { node, query() } (`options` = the choices the server lists).
// `state` is kept per report for the session; `changed()` redraws the report.
const REPORT_FILTERS = {
  'ending-balance': (st, changed, options) => {
    const now = new Date(), y = now.getFullYear();
    const input = el('input', { type: 'date', id: 'rp_asof', max: todayStr(), value: st.asOf || todayStr(), style: 'width:auto', onchange: () => set(input.value) });
    const set = v => { st.asOf = v || todayStr(); input.value = st.asOf; changed(); };
    const quick = (label, v) => el('button', { type: 'button', class: 'secondary', onclick: () => set(v) }, label);
    const statuses = (name, label) => [el('label', { style: 'margin:0 4px 0 0' }, label), el('span', { 'data-filter': name },           // every box ticked = every status
      multiFilterButton(options[name], () => st[name] || [], v => { st[name] = v; }, changed, { allTicked: true }))];
    const param = name => (st[name] && st[name].length ? '&' + name + '=' + encodeURIComponent(st[name].join(',')) : '');
    return {
      node: el('div', {}, el('div', { class: 'toolbar' }, el('label', { for: 'rp_asof', style: 'margin:0 4px 0 0' }, 'As of'), input,
        quick('Today', todayStr()), quick('End of last month', localDateStr(new Date(y, now.getMonth(), 0))), quick('End of last year', localDateStr(new Date(y - 1, 11, 31)))),
        el('div', { class: 'toolbar' }, ...statuses('toteStatus', 'Feedstock status'), ...statuses('fgStatus', 'Finished goods status'))),
      query: () => 'asOf=' + encodeURIComponent(input.value) + param('toteStatus') + param('fgStatus'),
    };
  },
};
async function pageReports(v) {
  const { reports } = await api('GET', '/reports');
  const st = State.reports || (State.reports = { key: reports[0].key, filters: {} });
  const spec = reports.find(r => r.key === st.key) || reports[0];
  const host = el('div', {});
  let asked = 0;
  async function draw() {
    const mine = ++asked;                                     // a slower answer to an earlier date must not replace a newer one
    host.replaceChildren(el('div', { class: 'muted' }, 'Loading…'));
    try {
      const rep = await api('GET', '/reports/' + spec.key + '?' + filters.query());
      if (mine === asked) drawReport(host, rep);
    } catch (e) { if (mine === asked) host.replaceChildren(el('div', { class: 'report-neg' }, e.message)); }
  }
  const filters = REPORT_FILTERS[spec.key](st.filters[spec.key] || (st.filters[spec.key] = {}), draw, spec.options);
  const picker = selectFrom('', reports.map(r => [r.key, r.title]), () => { st.key = picker.value; render(); }, 'rp_report');
  picker.value = spec.key; picker.style.width = 'auto';
  const url = (format, extra) => '/api/reports/' + spec.key + '/' + format + '?' + filters.query() + (extra || '') + '&token=' + encodeURIComponent(dlToken());
  const download = format => { const a = el('a', { href: url(format, '&dl=1'), download: '' }); document.body.append(a); a.click(); a.remove(); };
  const menu = moreMenu([
    ['Print', () => { if (!window.open(url('pdf', '&print=1'), '_blank')) toast('Allow pop-ups to print the report.', true); }, 'Opens the PDF in a new tab with the print window'],
    ['PDF', () => download('pdf'), 'Downloads a PDF file'],
    ['Excel', () => download('xlsx'), 'Downloads an Excel workbook, one sheet per section'],
    ['CSV', () => download('csv'), 'Downloads a plain text table'],
  ], '⬇ Export ▾');
  menu.id = 'rp_export';
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'Reports'), el('div', { class: 'actions' }, menu)));
  v.append(el('div', { class: 'toolbar' }, el('label', { for: 'rp_report', style: 'margin:0 4px 0 0' }, 'Report'), picker));
  v.append(filters.node, host);
  draw();
}
// One report: its tiles, then a card per section (table, total line, notes). Text comes formatted from the server; a negative number is shown in red.
function drawReport(host, rep) {
  host.replaceChildren(
    el('div', { class: 'muted', style: 'margin-bottom:10px' }, el('b', {}, rep.title + ' · ' + rep.subtitle), ' · ' + rep.note),
    el('div', { class: 'tiles report-tiles' }, ...rep.tiles.map(t => tile(t.label, t.value, t.sub))),
    ...rep.sections.map(s => {
      const numeric = s.columns.map(c => c.kind !== 'text');
      const rows = s.text.map((r, ri) => r.map((t, i) => (numeric[i] && s.rows[ri][i] < 0 ? el('span', { class: 'report-neg' }, t) : t)));
      const tbl = s.available && rows.length ? table(s.columns.map(c => c.label), rows, numeric) : null;
      if (tbl && s.levels) {                                        // nested groups, one column each (harvest year > species > farm > location > status, SKU > location > status): headings bold with subtotals
        tbl.classList.add('report-tree');
        tbl.querySelectorAll('tbody tr').forEach((tr, i) => tr.classList.add('lvl-' + s.levels[i], s.levels[i] < s.depth ? 'report-head' : 'report-leaf'));
      }
      if (tbl && s.totalText) tbl.querySelector('tbody').append(el('tr', { class: 'report-total' }, ...s.totalText.map((t, i) => el('td', { class: numeric[i] ? 'num' : '' }, t))));
      return el('div', { class: 'card', 'data-report-section': s.key }, el('h3', {}, s.title),
        tbl || (s.available ? el('div', { class: 'help' }, 'None.') : null),
        ...s.notes.map(n => el('div', { class: !s.available || s.estimated ? 'report-missing' : 'help' }, n)));
    }));
}

/* ---------------- Yield & Usage ---------------- */
// Read-only view over completed runs: observed conversion rates (process =
// output L / measured input kg, harvest = output L / stored harvest-average
// input kg) and what each run consumed, grouped by any ticked combination of product / species / farm / ... --
// the observation layer a BOM is later promoted from. Excluded runs never
// count toward the stats (Edit run -> "Exclude from yield & usage analysis").
const YU_CATEGORIES = { reagent: 'Reagent', packaging: 'Packaging' };
// Usage is grouped Reagents / Packaging (KW-107: sample containers and finished-good labels are not tracked).
// Reagents show median / min / max (per the chosen basis) and totals rounded to 0.1;
// packaging is a plain whole-unit total (nearest 1) with no statistics.
const yuUsageGroup = u => u.category;
function yuUsageSections(g, basis, stat) {
  const out = [];
  const items = k => g.usage.filter(u => yuUsageGroup(u) === k);
  const reag = items('reagent');
  if (reag.length) out.push(el('div', { class: 'qc-check-section-title' }, 'Reagents — ' + YU_BASES[basis].label),
    table(['Item', 'Unit', 'Used in', 'Median', 'Min', 'Max', 'Total'],
      reag.map(u => [u.item, u.unit, u.usedIn + ' of ' + u.ofRuns + ' runs', ...stat(u[basis], 1), fmt(u.total, 1)]),
      [false, false, false, true, true, true, true]));
  [['packaging', 'Packaging — total used']].forEach(([k, title]) => {
    const rows = items(k);
    if (rows.length) out.push(el('div', { class: 'qc-check-section-title' }, title),
      table(['Item', 'Unit', 'Used in', 'Total'],
        rows.map(u => [u.item, u.unit, u.usedIn + ' of ' + u.ofRuns + ' runs', fmt(u.total, 0)]),
        [false, false, false, true]));
  });
  return out;
}
const YU_FLAGS = { mixed: 'Mixed source', missing_measured_weight: 'No measured weight', no_usage_data: 'No usage data',
  no_output: 'No output', no_source: 'No source totes' };
const YU_BASES = {
  perKLOutput: { label: 'per 1,000 L output' },
  perTonneProcess: { label: 'per 1,000 kg process input (measured)' },
  perTonneHarvest: { label: 'per 1,000 kg harvest input (average harvest weights)' },
};
const YU_DIMS = [['sku', 'Product'], ['species', 'Species'], ['farm', 'Farm'], ['stabilization', 'Stabilization method'],
  ['harvest_month', 'Harvest month'], ['processing_month', 'Processing month']];
const yuDimLabels = dims => (dims || []).map(d => (YU_DIMS.find(x => x[0] === d) || [d, d])[1]).join(', ') || 'None (all runs)';
const yuRange = (a, b) => !a ? '—' : (a === b ? a : a + ' → ' + b);
function yuQuery(s) {
  return '?groupBy=' + (s.dims.join(',') || 'none') + (s.from ? '&from=' + s.from : '') + (s.to ? '&to=' + s.to : '')
    + (s.showExcluded ? '&includeExcluded=1' : '');
}
async function pageYield(v) {
  const s = { from: '', to: '', dims: ['sku', 'species', 'farm'], showExcluded: false, basis: 'perKLOutput' };
  let data = null;
  const fromInp = el('input', { type: 'date' }), toInp = el('input', { type: 'date' });
  // Any combination of dimensions may be ticked; a run holding more than one
  // value of a ticked dimension lands in that dimension's "Mixed" bucket.
  const dimCbs = YU_DIMS.map(([k, label]) => {
    const cb = el('input', { type: 'checkbox' });
    cb.checked = s.dims.includes(k);
    cb.addEventListener('change', load);
    return { k, cb, el: el('label', { style: 'display:inline-flex;align-items:center;gap:4px;margin-right:14px;font-weight:normal;white-space:nowrap' }, cb, label) };
  });
  const groupBox = el('div', { style: 'display:flex;flex-wrap:wrap;padding:4px 0' }, ...dimCbs.map(d => d.el));
  const basisSel = selectFrom('', Object.entries(YU_BASES).map(([k, b]) => [k, b.label]));
  const exclCb = el('input', { type: 'checkbox' });
  const host = el('div', {});
  async function load() {
    s.from = fromInp.value; s.to = toInp.value; s.dims = dimCbs.filter(d => d.cb.checked).map(d => d.k); s.showExcluded = exclCb.checked;
    data = await api('GET', '/yield-usage' + yuQuery(s));
    draw();
  }
  function setRange(from, to) { fromInp.value = from; toInp.value = to; load(); }
  const today = todayStr();
  const daysAgo = n => localDateStr(new Date(Date.now() - n * 86400000));
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'Yield & Usage'),
    el('div', { class: 'actions' },
      el('button', { class: 'secondary', onclick: () => exportYieldCsv(data) }, '⬇ CSV'),
      el('button', { class: 'secondary', onclick: () => {
        const a = el('a', { href: '/api/yield-usage/xlsx' + yuQuery(s) + '&token=' + encodeURIComponent(dlToken()), download: 'kelpworks-yield-usage.xlsx' });
        document.body.append(a); a.click(); a.remove();
      } }, '⬇ Excel'))));
  v.append(el('div', { class: 'help', style: 'margin-bottom:10px' },
    'Observed conversion rates and consumption from completed runs -- the basis for a BOM. Process rate = output L / measured input kg; '
    + 'harvest rate = output L / the run’s input kg (the sum of each accepted tote’s average harvest weight). Usage comes from the consumable ledger; runs finalized before reagent deduction have no usage data.'),
    el('div', { class: 'form-row-3', style: 'margin-bottom:6px' }, field('From', fromInp), field('To', toInp), field('Group by (tick any combination)', groupBox)),
    el('div', { class: 'form-row-3', style: 'margin-bottom:10px' },
      field('Usage shown', basisSel),
      field('Show excluded runs', exclCb),
      el('div', { class: 'actions', style: 'align-self:end;display:flex;gap:6px' },
        el('button', { class: 'secondary', onclick: () => setRange('', '') }, 'All time'),
        el('button', { class: 'secondary', onclick: () => setRange(daysAgo(90), today) }, 'Last 90 days'),
        el('button', { class: 'secondary', onclick: () => setRange(today.slice(0, 4) + '-01-01', today) }, 'Year to date'))),
    host);
  [fromInp, toInp, exclCb].forEach(c => c.addEventListener('change', load));
  basisSel.addEventListener('change', () => { s.basis = basisSel.value; draw(); });

  const stat = (st, d) => st ? [fmt(st.median, d), fmt(st.min, d), fmt(st.max, d)] : ['—', '—', '—'];
  function draw() {
    host.innerHTML = '';
    if (!data.groups.length) {
      host.append(el('div', { class: 'empty card' }, 'No completed runs match this range' + (data.excludedCount ? ' (' + data.excludedCount + ' excluded).' : '.')));
    }
    data.groups.forEach(g => {
      const rate = (label, r) => [label, r ? fmt(r.n) : '0', ...stat(r, 3), r && r.pooled != null ? fmt(r.pooled, 3) : '—'];
      host.append(el('div', { class: 'card', style: 'margin-bottom:14px' },
        el('h3', {}, g.title, ' ', g.lowSample ? badge('low', 'LOW SAMPLE (n<' + data.minRuns + ')') : null),
        el('div', { class: 'summary-line' }, sl('Runs', fmt(g.runs)), sl('Harvest input', fmt(g.harvestKg, 0) + ' kg'),
          sl('Process input (' + (g.processRate ? g.processRate.n : 0) + ' runs measured)', fmt(g.processKg, 0) + ' kg'),
          sl('Output', fmt(g.outputL, 0) + ' L')),
        table(['Conversion rate (L / kg)', 'Runs', 'Median', 'Min', 'Max', 'Pooled'],
          [rate('Process (measured weight)', g.processRate), rate('Harvest (average harvest weight)', g.harvestRate)],
          [false, true, true, true, true, true]),
        ...(g.usage.length ? yuUsageSections(g, s.basis, stat)
          : [el('div', { class: 'qc-check-section-title' }, 'Usage'),
            el('div', { class: 'help' }, g.usageRuns ? 'No consumption recorded for these runs.'
              : 'No usage data yet -- runs finalized before reagent deduction have none.')])));
    });
    if (data.runs.length) {
      const body = table(['Lot', 'Processing date', 'Harvest date', 'Product', 'Farm', 'Species', 'Harvest kg', 'Process kg', 'Output L',
        'Harvest rate', 'Process rate', 'Extraction eff. (%)', 'Final pH', 'Final TDS (%)', 'Flags', ''],
        data.runs.map(r => [mono(r.lot),
          r.processingDate + (r.processingDateEstimated ? ' (est.)' : ''),
          yuRange(r.harvestDateFrom, r.harvestDateTo), r.skuName,
          r.farmNames.join(' · ') || '—', r.speciesNames.join(' · ') || '—',
          fmt(r.harvestKg, 1), r.processKg != null ? fmt(r.processKg, 1) : '—', fmt(r.outputL, 0),
          r.harvestRate != null ? fmt(r.harvestRate, 3) : '—', r.processRate != null ? fmt(r.processRate, 3) : '—',
          r.extractionBypassed ? 'bypassed' : (r.extractionEfficiency != null ? fmt(r.extractionEfficiency, 1) : '—'),
          r.finalPh != null ? fmt(r.finalPh, 2) : '—', r.finalTds != null ? fmt(r.finalTds, 2) : '—',
          (r.excluded ? ['Excluded' + (r.excludeReason ? ': ' + r.excludeReason : '')] : []).concat(r.flags.map(f => YU_FLAGS[f] || f)).join(' · ') || '—',
          rowActions([mayChange() && ['Edit', async () => {
            const run = (await api('GET', '/production')).runs.find(x => x.id === r.id);
            if (run && mayChange()) editRun(run);
          }]])]),
        [false, false, false, false, false, false, true, true, true, true, true, true, true, true, false, false]);
      [...body.querySelectorAll('tbody tr')].forEach((tr, i) => { if (data.runs[i].excluded) tr.style.opacity = '.55'; });
      host.append(el('details', { class: 'accordion', style: 'margin-top:6px' }, el('summary', {}, 'Runs (' + data.runs.length + ')'),
        el('div', { class: 'accordion-body' }, body)));
    }
  }
  await load();
}
function exportYieldCsv(d) {
  if (!d) return toast('Nothing to export yet.', true);
  const lines = [];
  const add = (...cols) => lines.push(cols.map(c => '"' + String(c == null ? '' : c).replace(/"/g, '""') + '"').join(','));
  add('Cascadia Seaweed — Yield & Usage', (d.from || 'start') + ' to ' + (d.to || 'today'), 'Grouped by', yuDimLabels(d.groupBy));
  add('');
  add('CONVERSION RATES (L output per kg input)');
  add('Group', 'Runs', 'Low sample', 'Process n', 'Process median', 'Process min', 'Process max', 'Process pooled',
    'Harvest n', 'Harvest median', 'Harvest min', 'Harvest max', 'Harvest pooled');
  d.groups.forEach(g => {
    const p = g.processRate || {}, h = g.harvestRate || {};
    add(g.title, g.runs, g.lowSample ? 'yes' : '', p.n ?? '', p.median ?? '', p.min ?? '', p.max ?? '', p.pooled ?? '',
      h.n ?? '', h.median ?? '', h.min ?? '', h.max ?? '', h.pooled ?? '');
  });
  add('');
  const r1 = v => v == null ? '' : Math.round(v * 10) / 10;
  add('REAGENTS (net consumed per run, from the ledger; rounded to 0.1)');
  add('Group', 'Item', 'Unit', 'Used in', 'Of runs', 'Total',
    'per 1000 L output median', 'min', 'max', 'per 1000 kg process median', 'min', 'max', 'per 1000 kg harvest median', 'min', 'max');
  d.groups.forEach(g => g.usage.filter(u => yuUsageGroup(u) === 'reagent').forEach(u => {
    const o = u.perKLOutput || {}, p = u.perTonneProcess || {}, h = u.perTonneHarvest || {};
    add(g.title, u.item, u.unit, u.usedIn, u.ofRuns, r1(u.total),
      r1(o.median), r1(o.min), r1(o.max), r1(p.median), r1(p.min), r1(p.max), r1(h.median), r1(h.min), r1(h.max));
  }));
  [['packaging', 'PACKAGING (total count used)']].forEach(([k, title]) => {
    add('');
    add(title);
    add('Group', 'Item', 'Unit', 'Used in', 'Of runs', 'Total');
    d.groups.forEach(g => g.usage.filter(u => yuUsageGroup(u) === k).forEach(u => add(g.title, u.item, u.unit, u.usedIn, u.ofRuns, Math.round(u.total))));
  });
  add('');
  add('RUNS');
  add('Lot', 'Processing date', 'Processing date estimated', 'Harvest date', 'Product', 'Farm', 'Species', 'Stabilization',
    'Harvest kg', 'Process kg', 'Output L', 'Harvest rate', 'Process rate', 'TDS before extraction (%)', 'TDS after extraction (%)', 'Extraction efficiency (%)', 'Final pH', 'Final TDS (%)', 'Excluded', 'Reason', 'Flags');
  d.runs.forEach(r => add(r.lot, r.processingDate, r.processingDateEstimated ? 'yes' : '', yuRange(r.harvestDateFrom, r.harvestDateTo),
    r.skuName, r.farmNames.join(' / '), r.speciesNames.join(' / '), r.stabilization.join(' / '),
    r.harvestKg, r.processKg ?? '', r.outputL, r.harvestRate ?? '', r.processRate ?? '', r.tdsBeforeExtraction ?? '', r.tdsAfterExtraction ?? '', r.extractionBypassed ? 'bypassed' : (r.extractionEfficiency ?? ''), r.finalPh ?? '', r.finalTds ?? '',
    r.excluded ? 'yes' : '', r.excludeReason || '', r.flags.join(' ')));
  const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
  const a = el('a', { href: URL.createObjectURL(blob), download: 'kelpworks-yield-usage.csv' });
  document.body.append(a); a.click(); a.remove();
}

/* ---------------- Calculations ---------------- */
// Registry of every calculated field in the app -- displayed on the
// Calculations page. Keep this in sync going forward: add an entry when a
// new calculated field is built, remove its entry if that field is ever
// deleted. `settings` lists the admin-editable constant keys (if any) the
// formula depends on -- any new "magic number" a formula needs should
// become a new settings row (backend SETTINGS_DEFAULTS) rather than a bare
// literal in the code, so it shows up in the table below automatically.
const CALCULATIONS = [
  {
    title: 'Ending Balance Report: balances and total value',
    formula: 'Packaging and reagents: on hand at the end of the day = on hand now − Σ stock ledger lines entered after that day;  Total value = on hand × unit cost (120 × $45.00 = $5,400.00);  section total = Σ total values.  Feedstock weight = Σ average tote weights (In stock, WIP, Hold);  finished-goods litres = Σ units × litres per unit (Pending release, On hand, Hold).  Shown: kilograms, litres and total values rounded DOWN to the nearest 100 after adding up (19,083 L → 19,000), an amount under 100 as <100.',
    description: 'The inventory held at the end of a chosen day (midnight Pacific). A change counts from the day it was entered, except shipments: finished goods leave on the shipment’s ship date, even when the shipment or a correction of it was entered later. Totes, finished goods and unit costs come from a history KelpWorks keeps of every change, and it started on the day this report was released. For an earlier day feedstock and finished goods are a marked ESTIMATE: the first recorded picture, worked back with the received (or harvest), run, pre-processing, shipment and disposal dates, the unit changes, the release audit trail and the move and status logs (tote weights as on file when the history started). Packaging and reagents on such days use the unit cost on file when it started. An item with no unit cost is left out of the value, never counted as $0.',
    location: 'Reports → Ending Balance Report, and its Print, PDF, Excel and CSV',
    settings: [],
  },
  {
    title: 'Harvest year',
    formula: 'Harvest year = the year of the Harvest date (2026-05-04 → 2026).  No harvest date → “Year not recorded”.',
    description: 'Never typed or edited. It is shown in front of the site wherever a tote’s site appears (2026 James Island) and groups Feedstock Inventory and the feedstock section of the Ending Balance Report. A fine-grind blend carries the earliest harvest date of the totes it was made from, so it has that year. In Feedstock Inventory the kilograms on a group heading are the average harvest weights of its totes In stock, the same rule as the total above the table.',
    location: 'Feedstock Inventory, tote details, feedstock cards and tote pick lists (production runs, Pre-Processing), Ending Balance Report',
    settings: [],
  },
  {
    title: 'Feedstock grade',
    formula: 'Rules are checked in order; the first rule that is on and holds gives the grade:  IF (condition AND condition …) OR (condition AND …) THEN grade.  A condition compares pH, ORP (mV), stabilization period (weeks), odour or odour intensity with  <  <=  =  >=  >  !=  (odour also: is, is not, contains, does not contain; any: is blank / is not blank).  Odour intensity: Mild < Medium < Strong.  A reading with no value never satisfies a comparison.  No rule holds → the “otherwise” grade.',
    description: 'Classifies the quality of every tote in Feedstock Inventory automatically from its current readings, using rules an administrator sets. The grade follows the readings as they change and the stabilization period as it grows; every change is recorded on the tote (from, to, why, readings) and a used tote keeps its grade.',
    location: 'Feedstock Inventory → Grade column and ⓘ details; rules in Admin → Feedstock grading',
    settings: [],
  },
  {
    title: 'Backups not copied off the server: warning',
    formula: 'Warn when (now − the last time the records sync contacted the server) > archive_sync_warn_hours, or (now − the last time a complete nightly backup was downloaded) > archive_sync_warn_hours.  A sync or a copy that has never been seen counts as too old.',
    description: 'The nightly backup stays on the server disk, where only the newest few fit; the office PC copies it off every night. If that stops, Admin → Records archive & backups turns red and administrators see a banner until a backup is copied. The default (36 hours) allows one missed night. It is not active on a server that makes no nightly backup and has no sync key, or when the setting is 0.',
    location: 'Admin → Records archive & backups; the banner at the top of every page for administrators',
    settings: ['archive_sync_warn_hours'],
  },
  {
    title: 'Inventory lots: stock left in a lot, and stock not in a lot',
    formula: 'Left in a lot = quantity received − everything assigned to it (assigned when stock is used: not-expired lots first by earliest expiry, no expiry last, expired lots after, never a lot on hold; a refund returns to the lot it came from);  Not in a lot = max(0, item on hand − Σ left in its lots).  Expiring soon = expiry date within the warning period and stock left.',
    description: 'Lets a recall be traced from a manufacturer lot to the runs, products and customers it reached. Stock counted or received before lots were recorded is “not in a lot” and cannot be traced to a manufacturer lot.',
    location: 'Inventory Items → Lots, Find / trace a lot; Product Release → Materials used and their lots',
    settings: ['lot_expiry_warning_days'],
  },
  {
    title: 'Quality Control: control limits and signals (individuals chart)',
    formula: 'Centre = mean of the results;  σ̂ = MR̄ ÷ 1.128, where MR = |difference between consecutive results| and MR̄ is their average;  UCL = Centre + k·σ̂;  LCL = Centre − k·σ̂ (not below 0 for measurements that cannot be negative);  Moving-range UCL = 3.267 × MR̄.  Signals (only once limits are set): a result beyond a limit; N consecutive results on one side of the centre line; M consecutive rising (or falling) results. Results below the detection limit (“<”) are charted but left out of the statistics and signals.',
    description: 'Recommended limits appear once enough results exist (provisional first, then established); a user always sets the real limits by hand. k, the point counts and the signal lengths are the constants listed here.',
    location: 'Quality Control tab → control chart, Control limits card',
    settings: ['qc_chart_sigma', 'qc_chart_min_n_provisional', 'qc_chart_min_n_established', 'qc_chart_run_length', 'qc_chart_trend_length'],
  },
  {
    title: 'Quality Control: laboratory results charted in ppm (metals and minerals)',
    formula: 'Charted value (ppm) = result × factor, with factor = 1 for ppm, mg/kg and mg/L;  10,000 for %;  1,000 for g/kg;  0.001 for ppb and µg/kg.  A result in any other unit is not charted.  Results entered as one element under different names (for example Iron, Fe, Iron (Fe)) are plotted as one series.',
    description: 'Used by the Quality Control charts of heavy metals and of other metals / minerals that appear on a lab report without a Certificate of Analysis specification (trend monitoring only: no limit, no release rule). Other analytes keep the unit they were reported in and are never converted.',
    location: 'Quality Control tab → Laboratory results (CoA specification) / Laboratory - additional analyses',
    settings: [],
  },
  {
    title: 'Quality Control: within-run and between-run standard deviation',
    formula: 'Within-run SD = √( Σ over runs of Σ (result − that run’s mean)² ÷ Σ (n_run − 1) ), using runs that have more than one result (e.g. the totes of a run);  Between-run SD = standard deviation of the run means.',
    description: 'Shows whether variation comes from inside a production run (tote to tote) or from run to run. Shown for measurements that have several results per run (feedstock pH / ORP per tote, repeat laboratory results).',
    location: 'Quality Control tab → summary tiles',
    settings: [],
  },
  {
    title: 'Certificate of Analysis: heavy-metal loading (kg/ha)',
    formula: 'Loading (kg metal / ha) = Result (mg/kg) × Application rate (kg product / ha) × Application periods ÷ 1,000,000.  Result (mg/kg) = reported value × unit factor (ppm = 1, % = 10,000, ppb = 0.001).  Passes when Loading ≤ the kg/ha specification; a “<” result is compared at its detection limit.',
    description: 'The heavy-metal specifications are loading limits in kg metal per ha. Each lab concentration is converted at the product application rate and multiplied by the number of application periods, then compared with the limit; with no application rate set, the metals are listed but not judged. Both values are admin-only constants.',
    location: 'Production → 🧫 Lab results; Product Release → Site metals; Certificate of Analysis PDF',
    settings: ['coa_application_rate_kg_ha', 'coa_application_periods'],
  },
  {
    title: 'Site metals record: review date',
    formula: 'Latest review date = Lab report date + Review interval (months).  Due soon when Review date ≤ today + Warning days.  Overdue when Review date < today.',
    description: 'One heavy-metals analysis of finished extract covers all product made from the same site, species and harvest year until its review date. A Quality Manager may set an earlier review date, never a later one. An overdue record stops counting for new releases only: product already released is not affected. Each metal is judged with the loading calculation above.',
    location: 'Product Release → Site metals',
    settings: ['site_metals_review_months', 'site_metals_warning_days'],
  },
  {
    title: 'Measured %Solids Loading, (w/w)',
    formula: 'Measured %Solids Loading = Wet-solids-wt (g) / (Wet-solids-wt (g) + Liquid-wt (g))',
    description: 'The solids loading (w/w) of a homogenized tank sample, from a Process Check split of a weighed sample into its solid and liquid portions. Each tank in use (2A, 2B or both) has its own Process Check, because the tanks can start at different loadings. For a run using both tanks the run-level value is the volume-weighted mean: Σ (Measured %Solids of the tank × its Pre-Dilution Tank Level) ÷ Σ Pre-Dilution Tank Level, blank until both tanks have it.',
    location: 'Production → Process log → Homogenization → Homogenization In → Process Check box (one block per tank)',
    settings: [],
  },
  {
    title: 'Recommended Dilution Water (L)',
    formula: 'c₁V₁ = c₂V₂, so Recommended Dilution Water (L) = V₂ − V₁ = Pre-Dilution Tank Level (L) × (Measured %Solids Loading ÷ Target %Solids Loading − 1), or 0 when Measured ≤ Target   ·   worked out for each tank separately; both tanks: the run-level value is the sum of the two',
    description: 'c₁ is the tank’s own Measured %Solids Loading, V₁ its Pre-Dilution Tank Level (L), c₂ the Target %Solids Loading (one target for the run) and V₂ the volume the tank reaches once diluted to the target. Rounded to the nearest 10 L on screen; 0 when the measured loading is already at or below the target (so with two tanks one can need water and the other none).',
    location: 'Production → Process log → Homogenization → Homogenization Out (one block per tank)',
    settings: [],
  },
  {
    title: 'Lot %Solids Loading, (w/w) (calculated)',
    formula: 'Lot %Solids Loading = Measured %Solids Loading × (Post-Dilution Tank Level (L) − Dilution water added (L)) ÷ Post-Dilution Tank Level (L)   ·   both tanks: Σ (tank lot %Solids × its Post-Dilution Tank Level) ÷ Σ Post-Dilution Tank Level',
    description: 'The solids loading of the lot after dilution, by the same c₁V₁ = c₂V₂ balance: V₂ is the final (Post-Dilution) tank volume, V₁ = V₂ − the dilution water added, c₁ the tank’s Measured %Solids Loading and c₂ the result. Calculated for each tank; for a run using both tanks the lot value is their volume-weighted mean (the two tanks are mixed into one lot). Blank until all inputs of every tank in use are entered. The run-level litre fields (Pre-Dilution Tank Level, Recommended Dilution Water, Dilution water added, Post-Dilution Tank Level) are the sums of the tanks.',
    location: 'Production → Process log → Homogenization → Homogenization Out (one block per tank)',
    settings: [],
  },
  {
    title: 'Homogenization tank capacity check (L)',
    formula: 'Warning when Post-Dilution Tank Level (L) of a tank > Tank 2A / 2B capacity, each (L)',
    description: 'Each tank in use is compared with the capacity of ONE homogenization tank (2A and 2B are the same size). Only a warning beside the field: it never stops the log being saved.',
    location: 'Production → Process log → Homogenization → Homogenization Out',
    settings: ['homog_tank_capacity_each_l'],
  },
  {
    title: 'Maximum product to transfer, Tanks 5A/5B → 6A/6B (L)',
    formula: 'Available space = (Tank 6A/6B capacity × number of receiving tanks) − current level in the receiving tank(s)   ·   Maximum product to transfer = Available space × TDS target ÷ TDS concentrated (or = Available space if TDS concentrated ≤ target)',
    description: 'The most product that can be pushed through from 5A/5B before the receiving tank(s) reach capacity once it is diluted to the SKU’s target TDS (c₁V₁ = c₂V₂). TDS concentrated is the Separation filtrate TDS. Selecting 6A + 6B connected doubles the capacity; whatever is already in the selected tanks is deducted first.',
    location: 'Production → Process log → Pasteurization → Pasteurization In → Process Check (Dilution plan)',
    settings: ['dilution_tank_capacity_each_l'],
  },
  {
    title: 'Recommended product transfer and dilution water (L)',
    formula: 'Recommended product transfer = the smaller of (Tank 5A + 5B levels) and the Maximum product to transfer   ·   Recommended dilution water = transfer × (TDS concentrated ÷ TDS target − 1), or 0 when TDS concentrated ≤ target   ·   Expected final volume = current level in receiving tank(s) + transfer + water',
    description: 'What to move from 5A/5B and how much water to add to reach the target TDS without exceeding the receiving tank(s). When more product is available than fits, the remainder is shown as staying behind in 5A/5B. Volumes display rounded to the nearest 10 L.',
    location: 'Production → Process log → Pasteurization → Pasteurization In → Process Check (Dilution plan)',
    settings: ['dilution_tank_capacity_each_l'],
  },
  {
    title: 'Pre-processing: recommended dilution water and expected blend volume',
    formula: 'Estimated weight (kg) = Σ weight of the totes in the pick list.  Recommended water (L) = Estimated weight × (Starting % solids ÷ Target % solids − 1), 0 if the starting % is not above the target.  Expected blend volume (L) = Σ tote volume (L) + dilution water (the amount added, or the recommended amount until it is entered; 1 kg water = 1 L)',
    description: 'Solids loading of a shred-and-blend batch: the shredded kelp is diluted from its measured % solids to the target % solids. The target defaults from the setting and can be changed per batch. All Blend fields are optional.',
    location: 'Pre-Processing → batch → Blend — solids loading',
    settings: ['preproc_target_solids_pct'],
  },
  {
    title: 'Pre-processing: final % solids (calculated)',
    formula: 'Final % solids = Starting % solids × Estimated weight ÷ (Estimated weight + Dilution water added)',
    description: 'What the blend solids loading works out to given the water actually added; stored on each output IBC lot.',
    location: 'Pre-Processing → batch → Blend — solids loading; Feedstock Inventory → Trace',
    settings: [],
  },
  {
    title: 'Stabilization period (weeks)',
    formula: 'Stabilization period = round((End date − Start date) ÷ 7 days) to the nearest whole week, where Start date = Harvest date (for a fine-grind blend: its Pre-Processing batch date) and End date = today (in stock / hold / WIP), the processing date (consumed) or the disposal date (disposed)',
    description: 'How long a feedstock tote stabilized. A fine-grind blend counts from the date it was blended (its batch date) rather than the harvest dates of its source totes. While a tote is still in inventory the count runs to today; once it is consumed it is fixed at the date it was processed (its production run’s finalize date, or its Pre-Processing batch’s completion date); once disposed it is fixed at the disposal date. Blank when a needed date is missing.',
    location: 'Feedstock Inventory → Stabilization period (weeks)',
    settings: [],
  },
  {
    title: 'Safety data sheet: review due date',
    formula: 'Review due = the later of the issue date and the last reviewed date, + review interval (years).   Status: Overdue when the due date has passed; Review soon when it is within the warning window; otherwise OK.',
    description: 'A safety data sheet’s issue date is read from its file name in the SharePoint folder (SDS_Chemical_Supplier_2025-03-14.pdf) and is the manufacturer’s: it never changes here. An administrator or Quality Manager records a review (Record review…) when the sheet has been checked and found current, which restarts the interval from that date; a new issue from the manufacturer starts it again from the new issue date. The review interval and the warning window are listed below; an administrator can change them.',
    location: 'Documents → Safety data sheets',
    settings: ['sds_review_years', 'sds_review_warning_days'],
  },
  {
    title: 'Supplier: next review date and review overdue',
    formula: 'Next review (suggested) = approval date + review interval (months).   Review overdue: the next review date is before today and the supplier is Approved or Conditional.   No review date: Approved or Conditional with none.',
    description: 'When a supplier is approved the next review date is filled in from the approval date and the interval below; a person can change it. Inactive and Not approved suppliers are never flagged for review.',
    location: 'Suppliers → Next review',
    settings: ['supplier_review_interval_months'],
  },
  {
    title: 'Supplier document: expired or expiring',
    formula: 'Expired: the document’s expiry date is before today.   Expiring soon: the expiry date is today or within the warning days.   A supplier is flagged when any of its documents is expired or expiring.',
    description: 'Each supplier document (certificate, organic certificate, insurance) can carry an expiry date. The flags show on the Suppliers list and as a warning in the Receive window; they never block a receipt. Safety data sheets are not supplier documents: they come from the Documents tab and raise their own flag when a linked sheet is overdue for review.',
    location: 'Suppliers → Documents',
    settings: ['supplier_doc_warning_days'],
  },
  {
    title: 'Invoice reading: line and total check',
    formula: 'Line check: quantity x unit price should equal the line amount.   Total check: lines (or the subtotal) + freight + tax + other charges should equal the invoice total.   A difference above the tolerance (and 5 cents) gives a warning.',
    description: 'When the Receive window reads an invoice, it compares what it read. A warning means a number may have been misread or an amount is missing; nothing is changed or blocked, and you check and confirm every value before it is saved.',
    location: 'Inventory Items → Receive → Fill from a document',
    settings: ['invoice_check_tolerance_pct'],
  },
  {
    title: 'Retention sample discard-by date',
    formula: 'Discard-by = Collection date + Retention shelf life (months)',
    description: 'Each Retention sample in the Samples tab’s Retention inventory is flagged as expiring within 30 days, or expired, against this date. Only Retention samples have one.',
    location: 'Samples → Retention inventory',
    settings: ['sample_retention_months'],
  },
  {
    title: 'Pre-processing: final % solids (estimated from actuals)',
    formula: 'Product volume = Final blend volume − Dilution water added.  Product mass = Product volume × (Estimated weight ÷ Σ tote volume)  (1 kg/L if tote volumes are missing).  Final % solids = Starting % solids × Product mass ÷ (Product mass + Dilution water added)',
    description: 'A check on the blend using what was actually measured: the level-sensor final volume and the dilution water really added, rather than the estimated weights alone. Shown beside the calculated final % solids; blank until the starting %, water added and blend volume are entered.',
    location: 'Pre-Processing → batch → Blend — solids loading',
    settings: [],
  },
  {
    title: 'Pre-processing: output IBC weight',
    formula: 'Output IBC weight (kg) = (Estimated weight + Dilution water added) × (that IBC fill ÷ Total packed)',
    description: 'Each output IBC lot is stored in Feedstock Inventory with its share of the blend mass as its weight, so downstream yield figures use the blend mass.',
    location: 'Pre-Processing → batch → Pack-out; Feedstock Inventory → Avg harvest kg',
    settings: [],
  },
  {
    title: 'Product remaining in Tank 5A/5B and additional dilution passes (L)',
    formula: 'Remaining product = (Tank 5A level + Tank 5B level) − Product transferred (the recommended transfer until the actual is entered)',
    description: 'When product is left in 5A/5B after a pass, the section offers another pass. Each extra pass has its own plan, actuals and per-tank preservative additions using the same maximum-transfer, recommended-water, variance and preservative-dose formulas as the first pass. The run’s Ksorbate / sodium benzoate totals (and so the reagent deduction) are the sum across all passes.',
    location: 'Production → Process log → Dilution & Preservation → Additional dilution passes',
    settings: ['dilution_tank_capacity_each_l', 'dilution_variance_flag_pct'],
  },
  {
    title: 'Dilution check: final volume variance and expected TDS',
    formula: 'Expected final volume = starting level(s) + Product transferred + Dilution water added   ·   Variance (%) = (Total final volume − Expected) ÷ Expected × 100, flagged when |Variance| exceeds the setting   ·   Expected TDS = TDS concentrated × Product transferred ÷ (Product transferred + Dilution water added)',
    description: 'Compares what the receiving tank level sensors read after dilution with what the transfer and water imply, and shows the TDS the measured amounts should produce against the target.',
    location: 'Production → Process log → Dilution & Preservation → Dilution',
    settings: ['dilution_variance_flag_pct'],
  },
  {
    title: 'Ksorbate, calculated (L)',
    formula: 'Ksorbate, calculated (L), per tank = Final level of that tank (L) × Ksorbate target (w/v) / Ksorbate stock concentration (w/v)',
    description: 'The estimated volume of stock Ksorbate solution needed to reach the product SKU’s target Ksorbate dose in the volume in each receiving tank (mass-conservation dilution math). The run total is the sum of what was added to each tank.',
    location: 'Production → Process log → Dilution & Preservation → Preservatives',
    settings: [],
  },
  {
    title: 'Ksorbate added (kg)',
    formula: 'Ksorbate added (kg) = Ksorbate added (L) × Ksorbate stock concentration (w/v) / 100',
    description: 'The mass of potassium sorbate added to the batch, from the volume of stock solution added and its %w/v concentration.',
    location: 'Production → Process log → Dilution & Preservation → Preservatives',
    settings: [],
  },
  {
    title: 'Nabenzoate, calculated (L)',
    formula: 'Nabenzoate, calculated (L), per tank = Final level of that tank (L) × Nabenzoate target (w/v) / Nabenzoate stock concentration (w/v)',
    description: 'The estimated volume of stock sodium benzoate solution needed to reach the product SKU’s target Nabenzoate dose in the volume in each receiving tank (same mass-conservation math as Ksorbate; the run total is the sum of the tanks).',
    location: 'Production → Process log → Dilution & Preservation → Preservatives',
    settings: ['nabenzoate_stock_concentration_default_pct'],
  },
  {
    title: 'Sodium benzoate added (kg)',
    formula: 'Sodium benzoate added (kg) = Sodium benzoate added (L) × Nabenzoate stock concentration (w/v) / 100',
    description: 'The mass of sodium benzoate added to the batch, from the volume of stock solution added and its %w/v concentration.',
    location: 'Production → Process log → Dilution & Preservation → Preservatives',
    settings: ['nabenzoate_stock_concentration_default_pct'],
  },
  {
    title: 'Reagent usage (inventory deduction)',
    formula: 'Citric Acid (kg) = Citric acid added (kg), plus the citric acid added in each additional dilution pass   ·   Potassium Sorbate (kg) = Ksorbate added (L) × stock (w/v) / 100   ·   Sodium Benzoate (kg) = Sodium benzoate added (L) × stock (w/v) / 100',
    description: 'What Saving Dilution & Preservation (or finalizing the run) deducts from Reagent stock, as one net-change ledger line per reagent: only the change since the last save is deducted, and discarding a draft refunds it. The same kg are added to the run’s Citric / Sorbate / Na benzoate totals.',
    location: 'Production → Process log → Dilution & Preservation (applied on Save and when a run is finalized)',
    settings: [],
  },
  {
    title: 'Density (calculated)',
    formula: 'Density (kg/L) = Weight (kg) / Volume (L), rounded to 3 decimals',
    description: 'A tote or feedstock sample’s density, from its weighed mass and measured volume.',
    location: 'Feedstock Inventory → Update → Details card · Production → Feedstock characterization card (new run and Process log)',
    settings: [],
  },
  {
    title: 'ORP meter range (calculated)',
    formula: 'ORP < B1 → "Spoiled"  ·  B1 ≤ ORP < B2 → "Spoilage underway"  ·  B2 ≤ ORP < B3 → "Watch closely"  ·  ORP ≥ B3 → "Stable / safe zone"',
    description: 'Classifies an ORP (mV) reading into an SOP-defined spoilage band (per REF_ORP_classification.pdf), using the 3 threshold values (B1/B2/B3) below.',
    location: 'Feedstock Inventory (table + Update modal) · Production → Feedstock characterization card',
    settings: ['orp_spoiled_below', 'orp_spoilage_underway_below', 'orp_watch_closely_below'],
  },
  {
    title: 'Conversion factor',
    formula: 'Conversion factor (L/kg) = Output (L) / Input (kg)',
    description: 'A finished run’s output-to-input yield ratio, shown on its own summary card.',
    location: 'Production Runs list → each run’s summary line',
    settings: [],
  },
  {
    title: 'Output (L) / New IBCs filled',
    formula: 'Output (L) = Σ over container units of (total qty of that unit × litres each)   ·   New IBCs filled = Σ qty of the units flagged “Count in a run’s New IBCs filled” (Inventory Items → Edit → Container properties; logged as “Counts as an IBC”)',
    description: 'A run’s total bottled output and IBC usage, computed from the Packaging table’s entries (rows naming the same container, under its current or an earlier name, are added up) using each container’s litres-each value (Inventory Items → Packaging). Once a finished-goods lot exists for a unit, the litres-each it was created with are used, so changing a container’s size later does not rewrite a finished run.',
    location: 'Production → Packaging section, applied when a run is finalized',
    settings: [],
  },
  {
    title: 'Run input (kg) and average harvest weight (KW-103)',
    formula: 'Run input (kg) = Σ over the accepted totes of the run’s Average harvest weight (kg) for that tote   ·   a tote with no value of its own on the run (a run finalized before the field existed) counts its recorded average harvest weight',
    description: 'Each tote on a run keeps its own Average harvest weight (kg), separate from the measured Weight (kg) of the feedstock card. It starts from the tote’s recorded average (Feedstock Inventory: Avg harvest kg, set at check-in, with Set values for selected, or by the import) and a tote cannot be added to a run until that average is recorded (historical runs are exempt). A change in a draft, or on a finalized run under an amendment, also changes the tote’s own recorded average (logged in its Feedstock Stability log) and recalculates the run’s input, so the harvest conversion rate follows. A rejected tote adds nothing.',
    location: 'Production → Feedstock card (Average harvest weight), applied when a tote is locked into a run, when the run is finalized and when a value is amended',
    settings: [],
  },
  {
    title: 'Process / Harvest conversion rate (Yield & Usage)',
    formula: 'Process rate (L/kg) = Output (L) / Σ measured tote weights (kg)   ·   Harvest rate (L/kg) = Output (L) / stored input (kg, the sum of the run’s Average harvest weight per accepted tote)   ·   Pooled = Σ output / Σ input over the group’s runs',
    description: 'Per completed, non-excluded run, with median / min / max across the group. A run missing a measured weight on any accepted tote has no process rate (no fallback). Groups with fewer runs than the minimum are tagged "Low sample".',
    location: 'Yield & Usage tab',
    settings: ['yield_report_min_runs'],
  },
  {
    title: 'Extraction efficiency (Yield & Usage)',
    formula: 'Extraction efficiency (%) = (TDS after extraction − TDS before extraction) / TDS before extraction × 100',
    description: 'TDS before extraction is the Homogenization → Lot characterization TDS (%); TDS after extraction is the Extraction → Extraction Performance TDS (%). Blank when either value is missing or the before-TDS is zero. When extraction was bypassed (KW-15) there is no TDS gain to measure: the efficiency is not applicable (shown as “bypassed”, never 0 %), the run adds no point to the Extraction charts, and its TDS after extraction is the Homogenization-out TDS (the Extraction Performance card of a bypassed run is the Homogenization → Lot characterization QC check).',
    location: 'Yield & Usage tab → Runs table',
    settings: [],
  },
  {
    title: 'Usage per 1,000 L / 1,000 kg (Yield & Usage)',
    formula: 'Usage = net units consumed on the run’s ledger lines (reagents and packaging; refunds and edits netted)   ·   per 1,000 L = usage / output (L) × 1000   ·   per 1,000 kg = usage / input (kg) × 1000',
    description: 'Statistics are over the runs that used the item; "used in a of b runs" counts b as the group’s runs that have any usage data (runs finalized before reagent deduction have none and are left out rather than counted as zero). The report groups items as Reagents (median / min / max, rounded to 0.1), Packaging and Finished goods labels (total count only, rounded to the nearest 1).',
    location: 'Yield & Usage tab',
    settings: ['yield_report_min_runs'],
  },
  {
    title: 'Loss report: when a report is required',
    formula: 'A report is required when  quantity lost > threshold,  with the threshold in kg for feedstock and in L for in-process or finished product.  Threshold 0 = every loss is reported.',
    description: 'Decides whether a loss has to be reported. A loss at or below the threshold is not required to be reported, but it can still be filed and is never refused; its report says “not required”. The threshold in force is stored on the report when it is opened, so changing the setting later does not change an earlier report. A loss report never moves stock: the tote, the lot or the run is written off through the usual screens.',
    location: 'Losses tab → New loss report (the note under the quantity) and the “Not required” note in the list',
    settings: ['loss_report_min_feedstock_kg', 'loss_report_min_product_l'],
  },
  {
    title: 'Loss report: repeated cause',
    formula: 'Repeat = (number of loss reports with the same cause and the same stage in the last  N days, counting this one) ≥ M.  M = 0 switches the rule off.',
    description: 'When the same cause is reported at the same stage this many times within the window, the report that makes it so cannot be closed by the Quality Manager without a corrective action (text, owner and due date). The close window says which cause, stage and how many reports it counted.',
    location: 'Losses tab → a report → Quality close-out',
    settings: ['loss_repeat_count', 'loss_repeat_days'],
  },
  {
    title: 'CIP duration',
    formula: 'Duration (min) = CIP end time − CIP start time',
    description: 'How long a Clean In Place took, shown as hours/minutes once both times are entered.',
    location: 'CIP Log → each entry’s Duration column',
    settings: [],
  },
  {
    title: 'CIP chemical usage (inventory deduction)',
    formula: 'Stock change per CIP agent = − Σ qty (L) on the entry’s chemical lines; edits adjust by the difference, deleting an entry refunds',
    description: 'Saving, editing or deleting a CIP Log entry adjusts the CIP Acid / Caustic / Sanitizer stock in Inventory Items, as one ledger line per agent referencing the CIP entry. A shortage never blocks logging a cleaning; it just drives stock below zero and the save says to receive stock.',
    location: 'CIP Log → Log CIP / Edit',
    settings: [],
  },
  {
    title: 'Finished Goods Litres',
    formula: 'Litres = Qty × Litres each',
    description: 'A finished-goods lot’s total litres on hand, from its unit count and its package size’s litre value.',
    location: 'Finished Goods table · Shipping → New shipment summary',
    settings: [],
  },
  {
    title: 'Separation: total recovered liquid volume',
    formula: 'Volume (L) = Total weight of recovered liquid (kg) \u00f7 \u03c1liquid (g/mL)',
    description: 'The volume of the liquid recovered in Separation, from its weight and the filtrate density measured in the Filtrate characterization (1 g/mL = 1 kg/L). A new run starts the weight at 0; the volume stays blank until the density is entered. Shown live while typing and stored when the section is saved (and again if the density is corrected later).',
    location: 'Production \u2192 Separation \u2192 Recovered liquid',
    settings: [],
  },
  {
    title: 'Ksorbate / Nabenzoate (w/v)',
    formula: 'Percent (w/v) = target ratio × 100',
    description: 'Displays a product SKU’s target preservative ratio (stored as a decimal ratio) as a percentage.',
    location: 'Production → New production run / Edit run → Product Specification panel',
    settings: [],
  },
];
// The Calculations page lists the settings in headed groups (KW-69), in this order. ONE list: every setting key is in exactly one group (tests/test_calculations_page.py fails
// otherwise); a setting that is in no group still shows, under "Other settings", so it can never be lost. Layout only: no key, value or default is defined here.
const SETTING_GROUPS = [
  { title: 'Process defaults by section', note: 'Values pre-filled in a new production run or pre-processing batch.', keys: [
    'homog_default_target_pct_wet_solids', 'extraction_default_amplitude_pct', 'extraction_default_flowrate_lpm', 'separation_default_flowrate_lpm', 'separation_default_mesh_micron',
    'pasteurization_default_product_setpoint_c', 'pasteurization_default_boiler_setpoint_c', 'ksorbate_stock_concentration_default_pct', 'nabenzoate_stock_concentration_default_pct',
    'preproc_target_solids_pct', 'preproc_target_ph'] },
  { title: 'Equipment & capacities', note: 'Tank working volumes.', keys: ['homog_tank_capacity_each_l', 'dilution_tank_capacity_each_l'] },
  { title: 'Quality limits & tolerances', note: 'Thresholds that flag a reading or a volume.', keys: ['orp_spoiled_below', 'orp_spoilage_underway_below', 'orp_watch_closely_below', 'dilution_variance_flag_pct'] },
  { title: 'Certificate of Analysis & lab results', note: 'Heavy-metal loading and lab report rules.', keys: ['coa_application_rate_kg_ha', 'coa_application_periods', 'lab_result_require_report', 'site_metals_review_months', 'site_metals_warning_days'] },
  { title: 'Quality Control charts & reports', note: 'Control-limit rules and the Yield & Usage report.', keys: [
    'qc_chart_sigma', 'qc_chart_min_n_provisional', 'qc_chart_min_n_established', 'qc_chart_run_length', 'qc_chart_trend_length', 'yield_report_min_runs'] },
  { title: 'Release & sign-off', note: 'Who may review and release a run.', keys: ['release_separate_signers', 'review_not_by_finalizer', 'conditional_release_enabled'] },
  { title: 'Loss reports', note: 'When a loss has to be reported, and when a repeated cause needs a corrective action.', keys: ['loss_report_min_feedstock_kg', 'loss_report_min_product_l', 'loss_repeat_count', 'loss_repeat_days'] },
  { title: 'Samples, lots & inventory', note: 'Retention and expiry.', keys: ['sample_retention_months', 'lot_expiry_warning_days'] },
  { title: 'Receiving: reading invoices', note: 'Whether scans and photos of invoices are read, the daily limit and the arithmetic check.', keys: ['invoice_ai_enabled', 'invoice_read_daily_limit', 'invoice_check_tolerance_pct'] },
  { title: 'Run summary card display', note: 'Which figures show on a finished run’s summary card (1 shows, 0 hides).', keys: [
    'run_card_show_volume_out', 'run_card_show_final_ph', 'run_card_show_final_tds', 'run_card_show_final_orp', 'run_card_show_extraction_eff', 'run_card_show_run_date', 'run_card_show_operators',
    'run_card_show_product', 'run_card_show_farms', 'run_card_show_ibcs', 'run_card_show_feedstock_weight', 'run_card_show_packaged', 'run_card_show_conv_process', 'run_card_show_conv_harvest'] },
  { title: 'Documents (SOPs, safety data sheets & suppliers)', note: 'Review intervals, supplier review and document warnings, and the SharePoint folder check.', keys: ['sds_review_years', 'sds_review_warning_days', 'library_scan_stale_days', 'supplier_review_interval_months', 'supplier_doc_warning_days'] },
  { title: 'Users, sessions & uploads', note: 'Sign-out, presence and upload limits.', keys: ['idle_timeout_minutes', 'presence_timeout_seconds', 'upload_user_daily_mb'] },
  { title: 'Files, photos & archive', note: 'Moving photos to SharePoint.', keys: ['image_archive_days', 'image_purge_enabled', 'archive_sync_warn_hours'] },
  { title: 'Historical run entry', note: 'Entering past runs.', keys: ['historical_entry_enabled'] },
];
const OTHER_SETTINGS = 'Other settings';
const settingChanged = s => s.default != null && s.value != null && Number(s.value) !== Number(s.default);
function settingLabel(key) {
  const s = State.ref.settings && State.ref.settings[key];
  return s ? s.label + ' = ' + fmt(s.value, Number.isInteger(s.value) ? 0 : 3) : key;
}
async function pageCalculations(v) {
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'Calculations'),
    el('div', { class: 'muted' }, 'Every calculated field in KelpWorks, and the constants behind them.')));

  const isAdmin = State.user.role === 'admin';
  const settingsHost = el('div', {});
  State.calcOpen = State.calcOpen || {};
  const search = el('input', { type: 'search', class: 'set-search', placeholder: 'Search the settings by name, key or description', value: State.calcSearch || '', 'aria-label': 'Search the settings',
    oninput: () => { State.calcSearch = search.value; drawSettings(); } });
  const allCount = Object.keys(State.ref.settings || {}).length;
  v.append(el('div', { class: 'card' },
    el('h3', {}, 'Variables and values'),
    el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:10px' },
      isAdmin ? 'Edit a value and click Save — every calculation below using it picks up the change immediately.'
        : 'These constants feed the calculations below. Only an admin can edit them.'),
    el('div', { class: 'set-tools' }, search,
      el('button', { type: 'button', class: 'secondary', onclick: () => { SETTING_GROUPS.concat([{ title: OTHER_SETTINGS }]).forEach(g => { State.calcOpen[g.title] = true; }); drawSettings(); } }, 'Expand all'),
      el('button', { type: 'button', class: 'secondary', onclick: () => { State.calcOpen = {}; drawSettings(); } }, 'Collapse all')),
    settingsHost));
  function settingRow(key, s) {
    const valInp = el('input', { type: 'number', step: 'any', value: s.value, style: 'width:110px', 'aria-label': s.label });
    if (!isAdmin) valInp.disabled = true;
    const rowStatus = el('span', { class: 'help' });
    const control = isAdmin
      ? el('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' }, valInp,
          el('button', {
            type: 'button', class: 'secondary', onclick: async () => {
              rowStatus.textContent = '';
              try {
                await api('PUT', '/settings/' + key, { value: valInp.value.trim() === '' ? null : +valInp.value });
                State.ref = await api('GET', '/refdata');
                rowStatus.textContent = 'Saved.';
                render();
              } catch (e) { rowStatus.textContent = e.message; }
            }
          }, 'Save'), rowStatus)
      : valInp;
    const changed = settingChanged(s);
    return el('tr', { class: changed ? 'set-changed-row' : '' },
      el('td', { class: 'set-name' }, el('div', {}, s.label), el('div', { class: 'mono set-key' }, key)),
      el('td', { class: 'set-val' }, control,
        s.default != null ? el('div', { class: 'help set-default' }, changed ? [el('span', { class: 'badge set-changed' }, 'Changed from default'), ' default ' + fmt(s.default, Number.isInteger(s.default) ? 0 : 3)]
          : 'At the default (' + fmt(s.default, Number.isInteger(s.default) ? 0 : 3) + ')') : null),
      el('td', { class: 'desc' }, s.description || '—'));
  }
  function drawSettings() {
    settingsHost.innerHTML = '';
    const all = State.ref.settings || {};
    const q = (State.calcSearch || '').trim().toLowerCase();
    const hit = (key, s) => !q || (s.label + ' ' + key + ' ' + (s.description || '')).toLowerCase().includes(q);
    const listed = new Set(SETTING_GROUPS.flatMap(g => g.keys));
    const groups = SETTING_GROUPS.map(g => ({ title: g.title, note: g.note, keys: g.keys.filter(k => all[k]) }));
    const others = Object.keys(all).filter(k => !listed.has(k)).sort();
    if (others.length) groups.push({ title: OTHER_SETTINGS, note: 'Settings not yet placed in a group.', keys: others });
    let shown = 0;
    groups.forEach(g => {
      const keys = g.keys.filter(k => hit(k, all[k]));
      if (!keys.length) return;
      shown += keys.length;
      const changedCount = g.keys.filter(k => settingChanged(all[k])).length;
      const box = el('details', { class: 'set-group' },
        el('summary', {}, el('span', { class: 'set-group-title' }, g.title), el('span', { class: 'set-group-count' }, keys.length + (q ? ' of ' + g.keys.length : '') + ' setting' + (g.keys.length === 1 ? '' : 's')),
          changedCount ? el('span', { class: 'badge set-changed' }, changedCount + ' changed from default') : null),
        g.note ? el('div', { class: 'help set-group-note' }, g.note) : null,
        el('div', { class: 'tablewrap' }, el('table', { class: 'settings-table' },
          el('thead', {}, el('tr', {}, el('th', {}, 'Variable'), el('th', {}, 'Value'), el('th', {}, 'Description'))),
          el('tbody', {}, ...keys.map(k => settingRow(k, all[k]))))));
      box.open = !!q || !!State.calcOpen[g.title];
      box.addEventListener('toggle', () => { if (!q) { if (box.open) State.calcOpen[g.title] = true; else delete State.calcOpen[g.title]; } });
      settingsHost.append(box);
    });
    if (!shown) settingsHost.append(el('div', { class: 'empty' }, 'No setting matches "' + (State.calcSearch || '') + '".'));
    settingsHost.prepend(el('div', { class: 'help', style: 'margin-bottom:6px' }, q ? shown + ' of ' + allCount + ' settings match.' : allCount + ' settings in ' + groups.filter(g => g.keys.length).length + ' groups.'));
  }
  drawSettings();

  CALCULATIONS.forEach(c => {
    v.append(el('div', { class: 'card' },
      el('h3', {}, c.title),
      el('div', { class: 'mono', style: 'background:var(--bg-f6faf9);border-radius:8px;padding:10px 12px;margin-bottom:10px;white-space:pre-wrap;font-size:13px' }, c.formula),
      el('div', { style: 'margin-bottom:6px' }, c.description),
      el('div', { class: 'muted', style: 'font-size:12px' }, 'Found in: ' + c.location),
      c.settings.length ? el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' },
        'Uses: ' + c.settings.map(settingLabel).join('  ·  ')) : null));
  });
}

/* ---------------- Labels ---------------- */
/* ---------------- Samples: analysis catalogue, retention inventory, lab cart, requisitions ---------------- */
const SAMPLE_REMOVE_REASONS = ['Consumed in analysis', 'Disposed', 'Expired', 'Lost / damaged', 'Sent to lab (outside the app)', 'Other'];
const SAMPLE_STATUS_LABELS = { available: 'In inventory', in_cart: 'In cart', submitted: 'Sent to lab', removed: 'Removed' };
const SAMPLE_STATUS_BADGE = { available: 'on_hand', in_cart: 'wip', submitted: 'pending_release', removed: 'consumed' };
const sampleStatusBadge = s => badge(SAMPLE_STATUS_BADGE[s.status] || 'consumed', SAMPLE_STATUS_LABELS[s.status] || s.status);
const reqDocUrl = (runId, attId, dl) => attDownloadUrl(runId, attId, dl);
// A document link pair: download + a 👁 preview (Word / Excel are rendered as simple HTML in a window)
const reqDocLink = (runId, attId, filename, fallback) => el('span', { style: 'display:inline-flex;gap:6px;align-items:baseline' },
  el('a', { href: reqDocUrl(runId, attId, true), onclick: e => e.stopPropagation() }, '⬇ ' + (filename || fallback)),
  el('a', { href: '#', title: 'Preview', onclick: e => { e.preventDefault(); e.stopPropagation(); previewAttachment(runId, attId, filename || fallback); } }, '👁 Preview'));
const reqDocLinks = q => el('span', { style: 'display:flex;gap:14px;flex-wrap:wrap' },
  q.attachmentId ? reqDocLink(q.runId, q.attachmentId, q.filename, 'Requisition') : null,
  q.sheetAttachmentId ? reqDocLink(q.runId, q.sheetAttachmentId, q.sheetFilename, 'Sample spreadsheet') : null);
const PREVIEW_SHELL = h => '<!doctype html><meta charset="utf-8"><style>body{font:13px/1.4 Arial,Helvetica,sans-serif;margin:14px;color:#111}'
  + 'table{border-collapse:collapse;margin:6px 0;max-width:100%}td{border:1px solid #bbb;padding:3px 6px;vertical-align:top}table.x td{white-space:nowrap}'
  + 'p{margin:3px 0}p.e{min-height:6px}h4{margin:12px 0 4px}</style>' + h;
// parts: [{ label, html }] shown as tabs, each in a sandboxed frame (no scripts run, all text is escaped by the server)
function previewBody(parts, note) {
  const frame = el('iframe', { sandbox: '', style: 'width:100%;height:58vh;border:1px solid var(--line);border-radius:8px;background:#fff' });
  const tabs = el('div', { style: 'display:flex;gap:8px;margin:8px 0' });
  const show = i => { frame.srcdoc = PREVIEW_SHELL(parts[i].html); [...tabs.children].forEach((b, k) => { b.className = k === i ? '' : 'secondary'; }); };
  parts.forEach((p, i) => tabs.append(el('button', { type: 'button', onclick: () => show(i) }, p.label)));
  if (parts.length < 2) tabs.classList.add('hidden');
  show(0);
  return el('div', {}, tabs, frame, el('div', { class: 'help', style: 'margin-top:6px' }, note));
}
async function previewAttachment(runId, attId, filename) {
  try {
    const r = await api('GET', '/production/' + runId + '/attachments/' + attId + '/preview');
    modal('Preview — ' + (filename || r.filename), previewBody([{ label: r.kind === 'docx' ? 'Form' : 'Spreadsheet', html: r.html }],
      'A simplified preview of the stored document — logos and exact layout appear in the downloaded file.'),
    async () => { const l = el('a', { href: reqDocUrl(runId, attId, true), download: filename || r.filename }); document.body.append(l); l.click(); l.remove(); }, '⬇ Download', { wide: true });
  } catch (e) { toast(e.message, true); }
}
const sampleWhen = iso => iso ? String(iso).replace('T', ' ').replace('Z', '').slice(0, 16) : '—';

async function pageSamples(v) {
  const views = [['catalogue', 'Analysis catalogue'], ['retention', 'Retention inventory'], ['cart', 'Cart'], ['requisitions', 'Requisitions']];
  if (!views.some(x => x[0] === State.samplesView)) State.samplesView = 'catalogue';
  const cartCount = (await api('GET', '/cart')).items.length;
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'Samples'),
    el('div', { class: 'actions' }, ...views.map(([k, label]) => el('button', {
      class: State.samplesView === k ? '' : 'secondary', onclick: () => { State.samplesView = k; render(); }
    }, k === 'cart' ? 'Cart (' + cartCount + ')' : label)))));
  v.append(el('div', { 'data-sop-spot': 'samples.page' }));
  const host = el('div', { 'data-sop-spot': SAMPLE_VIEW_SPOTS[State.samplesView] }); v.append(host);
  if (State.samplesView === 'catalogue') await drawSampleCatalogue(host);
  else if (State.samplesView === 'retention') await drawRetentionInventory(host);
  else if (State.samplesView === 'cart') await drawSampleCart(host);
  else await drawRequisitions(host);
}

// Bulk actions shared by the catalogue and retention views.
function sampleBulkBar(selected, byId) {
  const bar = el('div', { class: 'bulkbar hidden' });
  return {
    el: bar,
    update() {
      if (!mayChange()) return;
      const ids = [...selected];
      bar.classList.toggle('hidden', !ids.length); bar.innerHTML = '';
      if (!ids.length) return;
      const cartable = ids.filter(i => byId(i) && byId(i).status === 'available');
      const removable = ids.filter(i => byId(i) && ['available', 'in_cart'].includes(byId(i).status));
      bar.append(el('span', {}, el('b', {}, ids.length), ' selected'),
        cartable.length ? el('button', { onclick: async () => { await api('POST', '/cart', { sampleIds: cartable }); toast(cartable.length + ' sample(s) added to the cart'); selected.clear(); render(); } }, 'Add to cart (' + cartable.length + ')') : null,
        el('button', { class: 'secondary', onclick: () => setSampleLocationModal(ids) }, 'Set location'),
        removable.length ? el('button', { class: 'danger', onclick: () => removeSamplesModal(removable) }, 'Remove from inventory (' + removable.length + ')') : null,
        el('button', { class: 'secondary', onclick: () => { selected.clear(); render(); } }, 'Clear'));
    }
  };
}

function setSampleLocationModal(ids) {
  const inp = el('input', { placeholder: 'e.g. Freezer 2, shelf B' });
  modal('Set storage location', el('div', {}, el('div', { class: 'help' }, ids.length + ' sample(s)'), field('Location', inp)), async () => {
    await api('POST', '/samples/location', { ids, location: inp.value });
    toast('Location updated'); render();
  }, 'Save');
}

function removeSamplesModal(ids) {
  const reason = el('select', {}, ...SAMPLE_REMOVE_REASONS.map(r => el('option', { value: r }, r)));
  const note = el('input', { placeholder: 'Optional note' });
  modal('Remove from inventory', el('div', {},
    el('div', { class: 'help', style: 'margin-bottom:8px' }, ids.length + ' sample(s) will no longer be available for analysis. The removal is logged with your name and the reason.'),
    field('Reason', reason), field('Note', note)), async () => {
    for (const id of ids) await api('POST', '/samples/' + id + '/remove', { reason: reason.value, note: note.value });
    toast(ids.length + ' sample(s) removed'); render();
  }, 'Remove');
}

async function openSampleDetails(id) {
  const s = await api('GET', '/samples/' + id);
  const loc = el('input', { value: s.location || '', placeholder: 'e.g. Freezer 2, shelf B' });
  const notes = el('textarea', { rows: '2', placeholder: 'Notes' }, s.notes || '');
  const rows = [['Unique ID', mono(s.code)], ['Sample ID Detailed', mono(s.idDetailed)], ['Sample ID Simplified', mono(s.idSimplified)],
    ['Label', (s.labelType === 'simplified' ? 'Simplified' : 'Detailed') + (s.idsLocked ? '  🔒 locked — on requisition ' + (s.reqNumber || '') : '')], ['Production run', mono(s.processingLot) ], ['Run date', s.runDate], ['Product', skuName(s.sku)],
    ['Process point', s.stageLabel], ['Type', s.type || '—'], ['Description', s.description || '—'], ['Container', s.container || '—'],
    ['Collected', sampleWhen(s.collectedAt)], ['Status', sampleStatusBadge(s)]];
  if (s.isRetention) rows.push(['Retention discard-by', s.discardBy ? s.discardBy + (s.expired ? '  (expired)' : '') : '—']);
  if (s.reqNumber) rows.push(['Requisition', s.reqAttachmentId
    ? el('a', { href: reqDocUrl(s.runId, s.reqAttachmentId, true) }, s.reqNumber + ' · ' + (s.reqLab || '')) : s.reqNumber]);
  if (s.status === 'removed') rows.push(['Removed', sampleWhen(s.removedAt) + ' by ' + (s.removedBy || '—') + ' — ' + (s.removedReason || '')]);
  const actions = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin-top:12px' },
    s.status === 'available' ? el('button', { onclick: async () => { await api('POST', '/cart', { sampleIds: [s.id] }); toast('Added to the cart'); State.sampleSel?.delete(s.id); State.retentionSel?.delete(s.id); document.querySelector('.modal-bg')?.remove(); render(); } }, 'Add to cart') : null,
    ['available', 'in_cart'].includes(s.status) ? el('button', { class: 'danger', onclick: () => { document.querySelector('.modal-bg')?.remove(); removeSamplesModal([s.id]); } }, 'Remove from inventory') : null,
    s.status === 'removed' ? el('button', { class: 'secondary', onclick: async () => { await api('POST', '/samples/' + s.id + '/restore'); toast('Sample restored'); document.querySelector('.modal-bg')?.remove(); render(); } }, 'Undo removal') : null);
  const body = el('div', {}, table(['Field', 'Value'], rows),
    el('div', { class: 'form-row', style: 'margin-top:10px' }, field('Storage location', loc), field('Notes', notes)),
    mayChange() && actions, el('h4', { style: 'margin:14px 0 6px' }, 'History'),
    table(['When', 'Event', 'Detail', 'By'], s.events.map(e => [sampleWhen(e.at), e.type.replace('_', ' '), e.detail || '—', e.by || '—'])));
  modal('Sample — ' + s.code, body, async () => {
    await api('PUT', '/samples/' + s.id, { location: loc.value, notes: notes.value });
    toast('Sample updated'); render();
  }, 'Save changes', { wide: true, viewable: true });
}

// A "pick one or more" filter button (the look of the Feedstock Inventory column filters). `options` = [[value, label]]; nothing ticked = no filter.
// opts.allTicked: no filter is shown with every box ticked instead (untick what is not wanted; the last ticked box cannot be unticked).
function multiFilterButton(options, get, set, onChange, opts = {}) {
  const btn = el('button', { type: 'button', class: 'ms-filter', style: 'max-width:200px' });
  let panel = null;
  const labelOf = v => (options.find(o => o[0] === v) || [v, v])[1];
  function paint() {
    const chosen = get();
    const left = options.filter(o => !chosen.includes(o[0])).map(o => o[1]);
    btn.classList.toggle('active', chosen.length > 0 && left.length > 0);
    btn.title = chosen.length ? chosen.map(labelOf).join(', ') : 'Filter (pick one or more)';
    btn.replaceChildren(el('span', {}, !chosen.length || !left.length ? 'All statuses' : chosen.length <= 2 ? chosen.map(labelOf).join(', ')
      : left.length <= 2 ? 'All except ' + left.join(', ') : chosen.length + ' selected'), el('span', { class: 'ms-caret' }, '▾'));
  }
  function close() { if (panel) { panel.remove(); panel = null; document.removeEventListener('mousedown', outside, true); } }
  function outside(e) { if (panel && !panel.contains(e.target) && !btn.contains(e.target)) close(); }
  function open() {
    if (panel) { close(); return; }
    panel = el('div', { class: 'ms-panel' });
    const ticked = () => (opts.allTicked && !get().length ? options.map(o => o[0]) : get());
    const fill = () => {
      const keepOne = () => { if (opts.allTicked) boxes.forEach(b => { b.disabled = b.checked && ticked().length === 1; }); };
      const boxes = [];
      panel.replaceChildren(el('button', { type: 'button', class: 'ghost ms-clear', onclick: () => { set([]); paint(); fill(); onChange(); } }, 'Show all'),
        ...options.map(([v, text]) => {
          const cb = el('input', { type: 'checkbox' }); cb.checked = ticked().includes(v); boxes.push(cb);
          cb.addEventListener('change', () => { const cur = new Set(ticked()); cb.checked ? cur.add(v) : cur.delete(v);
            set(opts.allTicked && cur.size === options.length ? [] : [...cur]); keepOne(); paint(); onChange(); });
          return el('label', {}, cb, ' ' + text);
        }));
      keepOne();
    };
    fill(); document.body.append(panel);
    const r = btn.getBoundingClientRect();
    panel.style.left = Math.max(4, Math.min(r.left, innerWidth - 230)) + 'px'; panel.style.top = (r.bottom + 2) + 'px'; panel.style.minWidth = Math.max(r.width, 170) + 'px';
    document.addEventListener('mousedown', outside, true);
  }
  btn.addEventListener('click', e => { e.stopPropagation(); open(); });
  paint();
  return btn;
}
// "Columns" chooser for a samples table (a per-browser preference). Columns marked `hidden` start switched off.
function sampleColumnMenu(storeKey, cols, onChange) {
  let shown;
  try { const saved = JSON.parse(localStorage.getItem(storeKey)); if (Array.isArray(saved)) shown = new Set(saved); } catch (e) { /* default */ }
  if (!shown) shown = new Set(cols.filter(c => !c.hidden).map(c => c.key));
  const menu = el('details', { class: 'col-menu' }, el('summary', {}, '⚙ Columns'),
    el('div', { class: 'col-menu-panel' }, ...cols.map(c => {
      const cb = el('input', { type: 'checkbox' }); cb.checked = shown.has(c.key);
      cb.addEventListener('change', () => { cb.checked ? shown.add(c.key) : shown.delete(c.key);
        try { localStorage.setItem(storeKey, JSON.stringify([...shown])); } catch (e) { /* ignore */ } onChange(); });
      return el('label', {}, cb, ' ' + c.label);
    })));
  return { menu, visible: () => cols.filter(c => shown.has(c.key)) };
}
function sampleFilterBar(f, samples, onChange, extra) {
  const uniq = k => [...new Set(samples.map(s => s[k]).filter(Boolean))].sort();
  const sel = (key, label, opts) => {
    const s = el('select', {}, el('option', { value: '' }, label), ...opts.map(o => el('option', { value: o[0] }, o[1])));
    s.value = f[key] || ''; s.addEventListener('change', () => { f[key] = s.value; onChange(); }); return s;
  };
  const q = el('input', { placeholder: 'Search sample ID, run, location…', value: f.q || '' });
  q.addEventListener('input', () => { f.q = q.value; onChange(); });
  return el('div', { class: 'toolbar' }, q,
    sel('run', 'All runs', uniq('processingLot').map(x => [x, x])),
    ...(extra || []).map(k => k === 'status' ? sel('status', 'All statuses', Object.entries(SAMPLE_STATUS_LABELS))
      : k === 'statuses' ? multiFilterButton(Object.entries(SAMPLE_STATUS_LABELS), () => f.statuses || [], v => { f.statuses = v; }, onChange)
      : k === 'stage' ? sel('stage', 'All process points', [...new Set(samples.map(s => s.stageLabel))].sort().map(x => [x, x]))
      : sel('desc', 'All descriptions', uniq('description').map(x => [x, x]))));
}
function sampleMatches(s, f) {
  const q = (f.q || '').toLowerCase();
  return (!f.run || s.processingLot === f.run) && (!f.status || s.status === f.status) && (!(f.statuses && f.statuses.length) || f.statuses.includes(s.status)) && (!f.stage || s.stageLabel === f.stage) &&
    (!f.desc || s.description === f.desc) &&
    (!q || (s.idDetailed + ' ' + s.idSimplified + ' ' + s.code + ' ' + s.processingLot + ' ' + (s.location || '') + ' ' + (s.description || '')).toLowerCase().includes(q));
}

// ---- shared by the Analysis catalogue and the Retention inventory: group-by boxes, sort by collected date, one grouped/sortable table ----
const SAMPLE_DIMS = {
  stage: ['Process point', s => s.stageLabel], type: ['Type', s => s.type || '—'], description: ['Description', s => s.description || '—'],
  container: ['Container', s => s.container || '—'], run: ['Run', s => s.processingLot],
};
// each view remembers its own grouping + sort while you move around the app
const sampleViewState = k => { State.sampleViews = State.sampleViews || {}; return State.sampleViews[k] = State.sampleViews[k] || { groupBy: [], sort: '' }; };
// "Group by" (any combination, in the order given) and "Sort" (collected date) in one tidy bar
function sampleViewBar(vs, dimKeys, onChange) {
  const opts = dimKeys.map(k => {
    const cb = el('input', { type: 'checkbox' }); cb.checked = vs.groupBy.includes(k);
    const lab = el('label', { class: 'vb-opt' + (cb.checked ? ' on' : '') }, cb, SAMPLE_DIMS[k][0]);
    cb.addEventListener('change', () => { lab.classList.toggle('on', cb.checked); vs.groupBy = dimKeys.filter(x => (x === k ? cb.checked : vs.groupBy.includes(x))); onChange(); });
    return lab;
  });
  vs.sortSel = selectFrom('', [['', 'Default order'], ['desc', 'Collected — newest first'], ['asc', 'Collected — oldest first']], () => { vs.sort = vs.sortSel.value; onChange(); });
  vs.sortSel.value = vs.sort;
  return el('div', { class: 'viewbar' }, el('span', { class: 'vb-label' }, 'Group by'), ...opts,
    el('span', { class: 'vb-sep' }), el('span', { class: 'vb-label' }, 'Sort'), vs.sortSel);
}
// cols: [{ label, cell: sample => <td>, dim?: a SAMPLE_DIMS key (column hidden while grouped by it), collected?: true (sortable header) }]
function sampleTable(rows, cols, vs, selected, bulk, redraw, emptyText) {
  const selectable = s => mayChange() && ['available', 'in_cart'].includes(s.status);
  const visible = cols.filter(c => !c.dim || !vs.groupBy.includes(c.dim));
  const cmp = (a, b) => String(a.collectedAt || '').localeCompare(String(b.collectedAt || '')) || a.code.localeCompare(b.code);
  if (vs.sort) rows = rows.slice().sort((a, b) => (vs.sort === 'asc' ? cmp(a, b) : cmp(b, a)));
  const all = el('input', { type: 'checkbox', onchange: () => { rows.filter(selectable).forEach(s => all.checked ? selected.add(s.id) : selected.delete(s.id)); redraw(); bulk.update(); } });
  if (!mayChange()) all.classList.add('hidden');
  all.checked = rows.some(selectable) && rows.filter(selectable).every(s => selected.has(s.id));
  const tb = el('tbody', {});
  if (!rows.length) tb.append(el('tr', {}, el('td', { colspan: visible.length + 1, class: 'empty' }, emptyText)));
  const sampleRow = s => {
    const cb = selectable(s) ? el('input', { type: 'checkbox', onclick: e => e.stopPropagation(), onchange: () => { cb.checked ? selected.add(s.id) : selected.delete(s.id); bulk.update(); } }) : null;
    if (cb) cb.checked = selected.has(s.id);
    return el('tr', { class: 'clickable', onclick: () => openSampleDetails(s.id) }, el('td', { class: 'checkcol' }, cb), ...visible.map(c => c.cell(s)));
  };
  if (!vs.groupBy.length) rows.forEach(s => tb.append(sampleRow(s)));
  else {
    const groups = new Map();
    rows.forEach(s => { const vals = vs.groupBy.map(k => SAMPLE_DIMS[k][1](s)); const key = vals.join('\u0000'); if (!groups.has(key)) groups.set(key, { vals, list: [] }); groups.get(key).list.push(s); });
    [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0])).forEach(([, g]) => {
      const sel = g.list.filter(selectable);
      const gcb = sel.length ? el('input', { type: 'checkbox', title: 'Select every sample in this group', onchange: () => { sel.forEach(s => gcb.checked ? selected.add(s.id) : selected.delete(s.id)); redraw(); bulk.update(); } }) : null;
      if (gcb) gcb.checked = sel.every(s => selected.has(s.id));
      tb.append(el('tr', { class: 'group-row' }, el('td', { class: 'checkcol' }, gcb),
        el('td', { colspan: visible.length }, el('b', {}, g.vals.join(' · ')), el('span', { class: 'muted' }, '  ·  ' + g.list.length + ' sample' + (g.list.length === 1 ? '' : 's')
          + (sel.length !== g.list.length ? '  ·  ' + sel.length + ' in inventory' : '')))));
      g.list.forEach(s => tb.append(sampleRow(s)));
    });
  }
  const th = c => c.collected
    ? el('th', { class: 'sortable', title: 'Click to sort by collected date', onclick: () => {
      vs.sort = vs.sort === '' ? 'desc' : vs.sort === 'desc' ? 'asc' : ''; if (vs.sortSel) vs.sortSel.value = vs.sort; redraw();
    } }, c.label + (vs.sort === 'desc' ? ' ▼' : vs.sort === 'asc' ? ' ▲' : ''))
    : el('th', {}, c.label);
  return el('div', { class: 'tablewrap' }, el('table', {}, el('thead', {}, el('tr', {}, el('th', { class: 'checkcol' }, all), ...visible.map(th))), tb));
}
const sdim = k => c => el('td', {}, SAMPLE_DIMS[k][1](c));

// Analysis catalogue: every sample logged in a finalized run's Sample Point boxes EXCEPT Retention samples (those live in the Retention
// inventory). Optional grouping by process point / type / description / container; a grouped column is dropped from the rows.
async function drawSampleCatalogue(host) {
  const { samples } = await api('GET', '/samples?retention=0');
  const f = State.sampleFilters = State.sampleFilters || {};
  // KW-35: samples already sent to a lab are hidden until asked for (the status filter is multi-select), so the list is what can still be used
  if (!f.statuses) f.statuses = Object.keys(SAMPLE_STATUS_LABELS).filter(k => k !== 'submitted');
  const selected = State.sampleSel = State.sampleSel || new Set();
  const vs = sampleViewState('catalogue');
  const byId = id => samples.find(s => s.id === id);
  const bulk = sampleBulkBar(selected, byId);
  const tableHost = el('div', {}), count = el('span', { class: 'muted' });
  // KW-34: the two label ID columns start hidden (the Unique ID identifies a sample; both are in its details window); "Columns" switches them on
  const allCols = [
    { key: 'code', label: 'Unique ID', cell: s => el('td', { class: 'mono' }, s.code) },
    { key: 'idDetailed', label: 'ID Detailed', hidden: true, cell: s => el('td', { class: 'mono' }, el('b', {}, s.idDetailed)) },
    { key: 'idSimplified', label: 'ID Simplified', hidden: true, cell: s => el('td', { class: 'mono' }, el('b', {}, s.idSimplified)) },
    { key: 'runDate', label: 'Run date', cell: s => el('td', {}, s.runDate) },
    { key: 'stage', label: 'Process point', dim: 'stage', cell: sdim('stage') }, { key: 'type', label: 'Type', dim: 'type', cell: sdim('type') },
    { key: 'description', label: 'Description', dim: 'description', cell: sdim('description') }, { key: 'container', label: 'Container', dim: 'container', cell: sdim('container') },
    { key: 'collected', label: 'Collected', collected: true, cell: s => el('td', {}, sampleWhen(s.collectedAt)) }, { key: 'location', label: 'Location', cell: s => el('td', {}, s.location || '—') },
    { key: 'status', label: 'Status', cell: s => el('td', {}, sampleStatusBadge(s)) }, { key: 'req', label: 'Requisition', cell: s => el('td', {}, s.reqNumber || '—') }];
  const colMenu = sampleColumnMenu('kelp.sampleCols.catalogue', allCols, () => draw());
  function draw() {
    const rows = samples.filter(s => sampleMatches(s, f));
    count.textContent = rows.length + ' of ' + samples.length + ' samples';
    tableHost.innerHTML = '';
    tableHost.append(sampleTable(rows, colMenu.visible(), vs, selected, bulk, draw, 'No samples match.'));
  }
  host.append(sampleFilterBar(f, samples, draw, ['statuses', 'stage', 'desc']), sampleViewBar(vs, ['stage', 'type', 'description', 'container'], draw),
    el('div', { style: 'margin:6px 0;display:flex;gap:16px;align-items:center;flex-wrap:wrap' }, count, colMenu.menu), bulk.el, tableHost,
    el('div', { class: 'help', style: 'margin-top:8px' }, 'Every tube / bag logged in a finalized run’s Sample Point boxes for analysis is catalogued here with its own ID — Retention samples are kept in the Retention inventory instead. Click a row for its full history; tick samples to add them to the lab cart or set their storage location. Group the rows with the “Group by” boxes, and sort by collected date from the bar or by clicking the Collected heading.'));
  draw(); bulk.update();
}

async function drawRetentionInventory(host) {
  const { samples, retentionMonths } = await api('GET', '/samples?retention=1');
  const f = State.retentionFilters = State.retentionFilters || {};
  const selected = State.retentionSel = State.retentionSel || new Set();
  const vs = sampleViewState('retention');
  const inInv = samples.filter(s => ['available', 'in_cart'].includes(s.status));
  const soon = inInv.filter(s => s.discardBy && !s.expired && s.discardBy <= localDateStr(new Date(Date.now() + 30 * 864e5)));
  const showAll = el('input', { type: 'checkbox' }); showAll.checked = !!f.showRemoved;
  showAll.addEventListener('change', () => { f.showRemoved = showAll.checked; draw(); });
  const byId = id => samples.find(s => s.id === id);
  const bulk = sampleBulkBar(selected, byId);
  const tableHost = el('div', {}), count = el('span', { class: 'muted' });
  const cols = [
    { label: 'Unique ID', cell: s => el('td', { class: 'mono' }, s.code) }, { label: 'ID Detailed', cell: s => el('td', { class: 'mono' }, el('b', {}, s.idDetailed)) },
    { label: 'ID Simplified', cell: s => el('td', { class: 'mono' }, el('b', {}, s.idSimplified)) },
    { label: 'Run', dim: 'run', cell: sdim('run') },
    { label: 'Process point', dim: 'stage', cell: sdim('stage') }, { label: 'Type', dim: 'type', cell: sdim('type') },
    { label: 'Collected', collected: true, cell: s => el('td', {}, sampleWhen(s.collectedAt)) },
    { label: 'Discard by', cell: s => el('td', {}, s.expired ? el('span', { class: 'var-flag' }, (s.discardBy || '') + ' · expired') : (s.discardBy || '—')) },
    { label: 'Container', dim: 'container', cell: sdim('container') }, { label: 'Location', cell: s => el('td', {}, s.location || '—') },
    { label: 'Status', cell: s => el('td', {}, sampleStatusBadge(s)) },
    { label: 'Removed / sent', cell: s => el('td', {}, s.status === 'removed' ? (s.removedReason || '') : (s.status === 'submitted' ? (s.reqNumber || '') : '')) }];
  function draw() {
    const rows = samples.filter(s => (f.showRemoved || ['available', 'in_cart'].includes(s.status)) && sampleMatches(s, f));
    count.textContent = rows.length + ' sample' + (rows.length === 1 ? '' : 's') + ' shown';
    tableHost.innerHTML = '';
    tableHost.append(sampleTable(rows, cols, vs, selected, bulk, draw, 'No retention samples.'));
  }
  host.append(el('div', { class: 'tiles' },
    tile('In inventory', inInv.length, 'retention samples', true), tile('Expiring in 30 days', soon.length, 'samples'),
    tile('Past discard-by', inInv.filter(s => s.expired).length, 'samples'),
    tile('No longer available', samples.length - inInv.length, 'removed or sent to a lab')),
    sampleFilterBar(f, samples, draw, ['status']),
    sampleViewBar(vs, ['stage', 'type', 'container', 'run'], draw),
    el('div', { style: 'display:flex;gap:16px;align-items:center;flex-wrap:wrap;margin:6px 0' }, count,
      el('label', { style: 'display:flex;gap:6px;align-items:center;margin:0;font-size:13px;font-weight:normal' }, showAll, 'Show removed / sent samples')),
    bulk.el, tableHost,
    el('div', { class: 'help', style: 'margin-top:8px' }, 'A Retention sample leaves this inventory when it is removed (with a reason), or when it is put on a lab requisition. Discard-by = collection date + ' + retentionMonths + ' months (Admin → Settings: “Retention sample shelf life”).'));
  draw(); bulk.update();
}

// Installs the token-ready KelpWorks copy of a lab's requisition form (docs/requisition-templates) -- one click, admin only.
async function useReadyTemplate(lab, after) {
  if (!confirm((lab.hasTemplate ? 'Replace “' + lab.templateName + '” with the ready-made KelpWorks form for ' + lab.name + '?\n\nIts placeholders are filled in automatically. Your original file stays wherever you saved it.'
    : 'Use the ready-made KelpWorks form for ' + lab.name + '?'))) return;
  try {
    const r = await api('POST', '/labs/' + lab.id + '/template/builtin', {});
    toast('Template installed: ' + r.lab.templateName + (r.report && r.report.warnings && r.report.warnings.length ? ' — ' + r.report.warnings[0] : ''));
    await after();
  } catch (e) { toast(e.message, true); }
}
// The analyses a lab offers, as checkboxes grouped by category (a group's header ticks or unticks the whole group, e.g. "CFIA Heavy Metals").
// Minerals count toward the lab's mineral scan, which the requisition adds on its own (Up to 12 / Up to 20), so scans are never listed here.
// `chosen` is a Set of analysis ids that the picker edits; onChange(chosen) fires after every change.
function analysisPicker(lab, chosen, onChange, opts = {}) {
  const offered = lab.analyses.filter(a => a.active && a.kind !== 'scan').sort((a, b) => a.id - b.id);
  const groups = [];
  offered.forEach(a => { const k = a.category || ''; let g = groups.find(x => x.name === k); if (!g) { g = { name: k, items: [] }; groups.push(g); } g.items.push(a); });
  groups.sort((a, b) => (a.name === '') - (b.name === ''));
  const showHeads = groups.some(g => g.name);
  const root = el('div', { class: 'ap' }), hint = el('div', { class: 'help ap-hint' });
  const boxes = new Map();
  const refresh = () => {
    groups.forEach(g => { if (!g.head) return; const on = g.items.filter(a => chosen.has(a.id)).length; g.head.checked = on === g.items.length; g.head.indeterminate = on > 0 && on < g.items.length; });
    if (allBox) { const on = offered.filter(a => chosen.has(a.id)).length; allBox.checked = on === offered.length && on > 0; allBox.indeterminate = on > 0 && on < offered.length; }
    offered.forEach(a => { const cb = boxes.get(a.id); if (cb) cb.checked = chosen.has(a.id); });
    const mins = offered.filter(a => a.kind === 'mineral' && chosen.has(a.id)).length;
    hint.innerHTML = ''; hint.style.color = '';
    if (mins) {
      const scans = lab.analyses.filter(a => a.active && a.kind === 'scan' && a.capacity).sort((a, b) => a.capacity - b.capacity), scan = scans.find(x => x.capacity >= mins);
      if (scan) hint.append('→ ', el('b', {}, scan.name), ' (' + mins + ' mineral' + (mins === 1 ? '' : 's') + ') is added to the requisition; the individual minerals are listed in its Notes.');
      else { hint.style.color = 'var(--danger)'; hint.textContent = '⚠ ' + mins + ' minerals are more than the largest mineral scan this lab offers' + (scans.length ? ' (' + scans[scans.length - 1].capacity + ')' : '') + '.'; }
    }
  };
  const fire = () => { refresh(); onChange(chosen); };
  const setMany = (list, on) => { list.forEach(a => on ? chosen.add(a.id) : chosen.delete(a.id)); fire(); };
  let allBox = null;
  if (opts.all && offered.length > 1) {
    allBox = el('input', { type: 'checkbox', onchange: () => setMany(offered, allBox.checked) });
    root.append(el('label', { class: 'ap-head' }, allBox, el('b', {}, 'Select all'), el('span', { class: 'muted' }, ' (' + offered.length + ')')));
  }
  groups.forEach(g => {
    const wrap = el('div', { class: 'ap-group' });
    if (showHeads) {
      g.head = el('input', { type: 'checkbox', title: 'Select every analysis in this group', onchange: () => setMany(g.items, g.head.checked) });
      wrap.append(el('label', { class: 'ap-head' }, g.head, el('b', {}, g.name || 'Other analyses'), el('span', { class: 'muted' }, ' (' + g.items.length + ')')));
    }
    const items = el('div', { class: 'ap-items' });
    g.items.forEach(a => {
      const cb = el('input', { type: 'checkbox', onchange: () => { cb.checked ? chosen.add(a.id) : chosen.delete(a.id); fire(); } });
      boxes.set(a.id, cb); cb.checked = chosen.has(a.id);
      items.append(el('label', { class: 'ap-item', title: a.method ? 'Method: ' + a.method : '' }, cb, a.name));
    });
    wrap.append(items); root.append(wrap);
  });
  root.append(hint); refresh();
  return root;
}
// What a requisition will ask the lab for: the mineral scan sized by the minerals ticked, plus every other analysis (minerals themselves go in the Notes)
function analysisDisplayNames(lab, ids) {
  const picked = lab.analyses.filter(a => ids.includes(a.id) && a.active), mins = picked.filter(a => a.kind === 'mineral').length;
  const scan = mins ? lab.analyses.filter(a => a.active && a.kind === 'scan' && a.capacity).sort((a, b) => a.capacity - b.capacity).find(x => x.capacity >= mins) : null;
  return [...(scan ? [scan.name] : []), ...picked.filter(a => a.kind !== 'mineral' && a.kind !== 'scan').map(a => a.name)];
}
async function drawSampleCart(host) {
  const { items, labs } = await api('GET', '/cart');
  if (!mayChange()) {                                   // KW-115: what is in the cart and what each sample is waiting for, without the assigning
    if (!items.length) { host.append(el('div', { class: 'empty card' }, 'The cart is empty.')); return; }
    host.append(table(['Sample ID', 'Sample', 'Run', 'Lab', 'Analyses'], items.map(it => {
      const lab = labs.find(l => l.id === it.cartLabId);
      return [mono(it.idSimplified), (it.description || '—') + ' · ' + it.stageLabel, mono(it.processingLot), lab ? lab.name : 'Needs a lab', lab ? analysisDisplayNames(lab, it.cartAnalyses).join(', ') || 'Needs analyses' : '—'];
    }), [false, false, false, false, false]));
    return;
  }
  const contactDefaults = await api('GET', '/requisition-contact');
  if (!items.length) { host.append(el('div', { class: 'empty card' }, 'The cart is empty. Add samples from the Analysis catalogue or the Retention inventory, then choose a lab and analyses for each.')); return; }
  if (!labs.length) host.append(el('div', { class: 'card', style: 'margin-bottom:10px' }, 'No active labs yet — an administrator adds labs and their analyses under Admin → Labs & analyses.'));
  const selected = new Set();
  const redraw = async () => { host.innerHTML = ''; await drawSampleCart(host); };
  // Saves are queued per sample, so quick consecutive ticks can never land out of order (the last tick always wins on the server).
  const assignQueue = new Map();
  function assign(sampleId, labId, analysisIds) {
    const ids = [...analysisIds], prev = assignQueue.get(sampleId) || Promise.resolve();
    const next = prev.then(() => api('PUT', '/cart/' + sampleId, { labId: labId || null, analysisIds: ids })).catch(e => { toast(e.message, true); });
    assignQueue.set(sampleId, next);
    return next;
  }
  // bulk assign
  const bulkLab = el('select', {}, el('option', { value: '' }, 'Choose lab…'), ...labs.map(l => el('option', { value: l.id }, l.name)));
  const bulkChecks = el('div', { style: 'flex:1 1 420px;min-width:260px' });
  const bulkSet = new Set();
  bulkLab.addEventListener('change', () => {
    bulkSet.clear(); bulkChecks.innerHTML = '';
    const lab = labs.find(l => String(l.id) === bulkLab.value);
    if (lab) bulkChecks.append(analysisPicker(lab, bulkSet, () => {}, { all: true }));
  });
  const bulkBtn = el('button', { onclick: async () => {
    if (!selected.size) return toast('Tick the samples to assign.', true);
    if (!bulkLab.value) return toast('Choose a lab.', true);
    try { await api('POST', '/cart/assign', { sampleIds: [...selected], labId: +bulkLab.value, analysisIds: [...bulkSet] }); await redraw(); }
    catch (e) { toast(e.message, true); }
  } }, 'Apply to selected');
  host.append(el('div', { class: 'card', style: 'margin-bottom:10px' }, el('b', {}, 'Assign several samples at once'),
    el('div', { style: 'display:flex;gap:12px;flex-wrap:wrap;align-items:center;margin-top:8px' }, bulkLab, bulkChecks, bulkBtn)));
  // one row per sample
  const isAdmin = State.user.role === 'admin';
  const tb = el('tbody', {});
  const allCb = el('input', { type: 'checkbox', onchange: () => { tb.querySelectorAll('input.cartsel').forEach(c => { c.checked = allCb.checked; c.dispatchEvent(new Event('change')); }); } });
  items.forEach(it => {
    const sel = el('input', { type: 'checkbox', class: 'cartsel', onchange: () => { sel.checked ? selected.add(it.id) : selected.delete(it.id); } });
    const labSel = el('select', { style: 'min-width:190px' }, el('option', { value: '' }, 'Choose lab…'), ...labs.map(l => el('option', { value: l.id }, l.name)));
    labSel.value = it.cartLabId || '';
    const chosen = new Set(it.cartAnalyses);
    const checks = el('div', {});
    const statusCell = el('td', {});
    const setStatus = () => {
      statusCell.innerHTML = '';
      statusCell.append(!it.cartLabId ? badge('sold', 'Needs a lab') : !it.cartAnalyses.length ? badge('pending_release', 'Needs analyses') : badge('on_hand', 'Ready'));
    };
    const lab = labs.find(l => l.id === it.cartLabId);
    const offered = lab ? lab.analyses.filter(a => a.active && a.kind !== 'scan') : [];
    if (lab && offered.length) checks.append(analysisPicker(lab, chosen, () => {
      it.cartAnalyses = [...chosen]; setStatus();
      assign(it.id, lab.id, it.cartAnalyses).then(updateSummary);
    }));
    else if (lab) checks.append(el('span', { class: 'muted' }, 'No analyses are set up for ' + lab.name + ' yet. ',
      isAdmin ? el('a', { href: '#', onclick: e => { e.preventDefault(); manageLabAnalyses(lab.id); } }, 'Set them up') : 'Ask an administrator to add them (Admin → Labs & analyses).'));
    else checks.append(el('span', { class: 'muted' }, 'Pick a lab to see its analyses'));
    labSel.addEventListener('change', async () => { await assign(it.id, labSel.value ? +labSel.value : null, []); await redraw(); });
    setStatus();
    tb.append(el('tr', {}, el('td', { class: 'checkcol' }, sel), el('td', { class: 'mono' }, it.idSimplified),
      el('td', {}, el('div', {}, it.description || '—'), el('div', { class: 'help' }, it.stageLabel + ' · ' + (it.container || ''))),
      el('td', {}, labSel), el('td', { style: 'white-space:normal' }, checks), statusCell,
      el('td', {}, el('button', { class: 'secondary', title: 'Take out of the cart', onclick: async () => { await api('DELETE', '/cart/' + it.id); render(); } }, '✕'))));
  });
  host.append(el('div', { class: 'tablewrap' }, el('table', {}, el('thead', {}, el('tr', {}, el('th', { class: 'checkcol' }, allCb),
    ...['Sample ID', 'Sample', 'Lab', 'Analyses', 'Status', ''].map(h => el('th', {}, h)))), tb)));

  // requisitions: one per lab and production run, each filled from THAT lab's own template, ready as soon as its samples are assigned
  const notes = el('input', { placeholder: 'Notes for the lab (optional)', style: 'max-width:420px' });
  // PO / reference # per requisition (one per lab + run): starts as the production run number; edit it on the card if the lab needs another
  const poByKey = {};
  const poPayload = () => Object.assign({}, poByKey);
  const readyHost = el('div', {});
  // the contact details printed on the forms: the admin defaults, editable for this requisition only
  const cf = contactFields(contactDefaults);
  const contactBox = el('details', { style: 'margin:8px 0' }, el('summary', {}, 'Contact details on the requisition (submitted by, results emails)'),
    el('div', { style: 'padding:8px 0' }, cf.node,
      el('div', { class: 'help' }, 'Starts from the defaults set by an administrator (Admin → Requisition contact details); changes here apply to the requisitions you create now.')));
  const contactPayload = cf.payload;
  async function createReqs(filter, btn) {
    if (btn) btn.disabled = true;
    try {
      const r = await api('POST', '/cart/requisitions', Object.assign({ notes: notes.value, poNumbers: poPayload(), contact: contactPayload() }, filter));
      // one requisition: hand over the filled form straight away
      if (r.requisitions.length === 1 && r.requisitions[0].attachmentId) {
        const q = r.requisitions[0];
        const l = el('a', { href: reqDocUrl(q.runId, q.attachmentId, true), download: q.filename || '' }); document.body.append(l); l.click(); l.remove();
      }
      const body = el('div', {}, el('div', { class: 'help', style: 'margin-bottom:8px' }, 'The requisition forms are filled in and ready to download below. They are also saved as documents on their production runs and listed under Samples → Requisitions; the samples have left the cart.'),
        table(['Requisition', 'Run', 'Lab', 'Samples', 'Documents'], r.requisitions.map(q => [mono(q.reqNumber), mono(q.processingLot), q.labName, q.samples.length,
          reqDocLinks(q)])));
      modal('Requisitions created', body, async () => {}, 'Close', { noCancel: true, wide: true });
      await redraw(); render();
    } catch (e) { toast(e.message, true); if (btn) btn.disabled = false; }
  }
  // the filled form + sample list exactly as they would be created, without creating anything
  async function previewRequisition(filter) {
    try {
      const r = await api('POST', '/cart/requisitions/preview', Object.assign({ notes: notes.value, poNumbers: poPayload(), contact: contactPayload() }, filter));
      const pv = r.previews[0];
      if (!pv) return toast('Nothing is ready to preview.', true);
      const dup = pv.conflicts || [];
      const parts = [{ label: 'Requisition form', html: pv.form }];
      if (pv.sheet) parts.push({ label: 'Sample list (Excel)', html: pv.sheet });
      modal('Preview requisition — ' + pv.lab + ' · ' + pv.lot, el('div', {},
        el('div', { class: 'summary-line' }, sl('Lab', pv.lab), sl('Run', pv.lot), sl('Samples', String(pv.nSamples)), sl('Form', pv.templateName || 'built-in layout')),
        el('div', { class: 'help' }, 'The requisition’s Sample ID is each sample’s ID Simplified. Samples with the same ID (and the same process point and tests) are one line on the sample list, with a Container Qty and total sample volume. '
          + pv.nSamples + ' sample' + (pv.nSamples === 1 ? '' : 's') + ' → ' + pv.lines + ' line' + (pv.lines === 1 ? '' : 's') + '.'),
        dup.length ? el('div', { class: 'help', style: 'color:var(--danger);font-weight:600' }, '⚠ These IDs are shared by samples from different process points or with different tests (' + dup.join(', ')
          + '). Number the labels (Print sample labels → Number) so each has its own ID.') : null,
        previewBody(parts, 'A simplified preview — the downloaded Word form keeps the lab’s own layout and logo. The requisition number is assigned when it is created. Nothing has been created or removed from the cart yet.')),
      () => createReqs(filter, null), '⬇ Create requisition & download', { wide: true });
    } catch (e) { toast(e.message, true); }
  }
  function updateSummary() {
    const groups = {};
    let notReady = 0;
    items.forEach(it => {
      if (!it.cartLabId || !it.cartAnalyses.length) { notReady++; return; }
      const k = it.runId + '|' + it.cartLabId;
      const g = groups[k] = groups[k] || { lot: it.processingLot, runId: it.runId, lab: labs.find(l => l.id === it.cartLabId), n: 0, names: new Set() };
      g.n++;
      analysisDisplayNames(g.lab, it.cartAnalyses).forEach(n => g.names.add(n));
      if (g.lab.analyses.some(a => a.kind === 'mineral' && it.cartAnalyses.includes(a.id))) g.hasMinerals = true;
    });
    readyHost.innerHTML = '';
    const list = Object.values(groups);
    readyHost.append(el('h3', { style: 'margin:16px 0 6px' }, 'Requisitions ready (' + list.length + ')'));
    if (!list.length) readyHost.append(el('div', { class: 'help' }, 'Once a sample has a lab and at least one analysis, its requisition appears here — one per lab and production run, filled from that lab’s own template — ready to download.'));
    list.forEach(g => {
      const key = g.runId + ':' + g.lab.id;
      if (!(key in poByKey)) poByKey[key] = g.lot;              // default PO = the production run number
      const po = el('input', { value: poByKey[key], placeholder: 'PO / reference #', style: 'max-width:240px', title: 'Defaults to the production run number — change it if the lab needs another reference.' });
      po.addEventListener('input', () => { poByKey[key] = po.value; });
      const btn = el('button', { onclick: () => createReqs({ labId: g.lab.id, runId: g.runId }, btn) }, '⬇ Create requisition & download');
      readyHost.append(el('div', { class: 'card', style: 'margin-bottom:8px;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center' },
        el('div', {}, el('b', {}, g.lab.name + ' · ' + g.lot), el('span', { class: 'muted' }, '  ' + g.n + ' sample' + (g.n === 1 ? '' : 's')),
          el('div', { class: 'help' }, 'Analyses: ' + [...g.names].join(', ') + (g.hasMinerals ? '  ·  the minerals requested are listed in the requisition Notes automatically' : '')),
          el('div', { style: 'display:flex;gap:8px;align-items:center;margin:6px 0' }, el('label', { style: 'margin:0;font-size:12px' }, 'PO / reference #'), po),
          el('div', { class: 'help' }, g.lab.hasTemplate ? '📄 Form: ' + g.lab.templateName : 'No form uploaded for this lab — a plain built-in layout will be used.',
            g.lab.sampleSheet ? ' · plus a sample spreadsheet' : ''),
          // a form with no {{placeholders}} comes back exactly as it went in -- say so, and offer the fix
          (!g.lab.hasTemplate || g.lab.templateTokens === 0) ? el('div', { class: 'help', style: 'color:var(--danger)' },
            g.lab.hasTemplate ? '⚠ This form has no {{placeholders}}, so nothing can be filled in automatically. ' : '⚠ Uploading the lab’s own form lets it fill in automatically. ',
            g.lab.readyTemplate ? (isAdmin ? el('a', { href: '#', onclick: e => { e.preventDefault(); useReadyTemplate(g.lab, redraw); } }, 'Use the ready-made KelpWorks ' + g.lab.name + ' form')
              : 'Ask an administrator to install the ready-made form (Admin → Labs & analyses → Template).')
              : (isAdmin ? 'Upload a form with placeholders under Admin → Labs & analyses → Template.' : 'Ask an administrator to upload one.')) : null),
        el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' }, el('button', { class: 'secondary', onclick: () => previewRequisition({ labId: g.lab.id, runId: g.runId }) }, '👁 Preview'), btn)));
    });
    if (list.length > 1) {
      const all = el('button', { class: 'secondary', onclick: () => createReqs({}, all) }, 'Create all ' + list.length + ' requisitions');
      readyHost.append(el('div', {}, all));
    }
    if (notReady) readyHost.append(el('div', { class: 'help', style: 'margin-top:6px' }, notReady + ' sample(s) still need a lab and at least one analysis and will stay in the cart.'));
  }
  host.append(el('div', { style: 'display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:14px' }, notes,
    el('span', { class: 'help' }, 'Notes go on every requisition you create below. The PO / reference # is set on each requisition — it starts as the production run number.')), contactBox, readyHost,
    el('div', { class: 'help', style: 'margin-top:8px' }, 'A different lab means a different form and different analyses. Each requisition is saved as a document on its production run (Production → run → Documents). Samples leave the cart — and a Retention sample leaves the retention inventory — once its requisition is created.'));
  updateSummary();
}

async function drawRequisitions(host) {
  const { requisitions } = await api('GET', '/requisitions');
  host.append(table(['Requisition', 'Created', 'Run', 'Lab', 'PO #', 'Samples', 'By', 'Documents'],
    requisitions.map(q => [mono(q.reqNumber), fmtWhen(q.createdAt), mono(q.processingLot), q.labName, q.poNumber || '—', q.samples.length, q.createdBy || '—',
      reqDocLinks(q)]),
    [false, false, false, false, false, true, false, false],
    ri => {
      const q = requisitions[ri];
      modal('Requisition ' + q.reqNumber, el('div', {},
        el('div', { class: 'summary-line' }, sl('Lab', q.labName), sl('Run', q.processingLot), sl('PO #', q.poNumber || '—'), sl('Created', fmtWhen(q.createdAt) + ' by ' + (q.createdBy || '—'))),
        q.notes ? el('div', { class: 'help' }, 'Notes: ' + q.notes) : null,
        table(['Sample', 'Process point', 'Description', 'Analyses'], q.samples.map(s => [mono(s.idSimplified), s.stageLabel, s.description || '—', s.analyses.join(', ')]))),
        async () => {}, 'Close', { noCancel: true, wide: true });
    }));
  if (!requisitions.length) host.append(el('div', { class: 'help', style: 'margin-top:8px' }, 'Requisitions appear here once created from the cart.'));
}

// The contact fields shared by the Samples cart (this requisition only) and Admin (the defaults). Returns the form `node`, a `payload()` and the `inputs`.
function contactFields(c) {
  const inp = (value, placeholder) => el('input', { value: value || '', placeholder: placeholder || '' });
  const sName = inp(c.submitter.name, 'Name'), sPhone = inp(c.submitter.phone, 'Phone'), sEmail = inp(c.submitter.email, 'Email');
  const emails = c.emails.map((e, i) => inp(e, 'Email ' + (i + 1) + (i ? ' (optional)' : '')));
  const group = (title, hint, ...rows) => el('div', { class: 'perm-box' }, el('div', { class: 'perm-title' }, title), hint ? el('div', { class: 'help', style: 'margin:0 0 8px' }, hint) : null, ...rows);
  const node = el('div', {},
    group('Samples submitted by', 'The name and phone are also the contact for the results and the Client’s Authorized Signature (SGS: {{submitter_name}}, {{submitter_phone}}, {{submitter_email}}; FoodAssure: {{customer_phone}}).',
      el('div', { class: 'form-row-3' }, field('Name', sName), field('Phone', sPhone), field('Email', sEmail))),
    group('Send analysis results to (up to 5 emails)', 'Printed under “Send Analysis Results To” on the SGS form ({{results_emails}}, one per line) and as the customer emails on the FoodAssure form ({{customer_email_1}} … {{customer_email_5}}). Blank emails are left off.',
      el('div', { class: 'form-row-3' }, field('Email 1', emails[0]), field('Email 2', emails[1]), field('Email 3', emails[2])),
      el('div', { class: 'form-row' }, field('Email 4', emails[3]), field('Email 5', emails[4]))));
  return { node, inputs: [sName, sPhone, sEmail, ...emails],
    payload: () => ({ submitter: { name: sName.value, phone: sPhone.value, email: sEmail.value }, emails: emails.map(i => i.value) }) };
}

/* ---- Admin: contact details printed on lab requisitions ---- */
async function drawAdminRequisitionContact(v) {
  const cf = contactFields(await api('GET', '/requisition-contact'));
  const msg = el('span', { class: 'help' });
  const save = el('button', { onclick: async () => {
    msg.style.color = ''; msg.textContent = '';
    try { await api('PUT', '/requisition-contact', cf.payload()); msg.textContent = 'Saved.'; toast('Requisition contact details saved'); }
    catch (e) { msg.style.color = 'var(--danger)'; msg.textContent = e.message; }
  } }, 'Save');
  // collapsed by default and tucked under Labs & analyses: the name, phone and emails printed on lab requisition forms
  v.append(el('details', { class: 'accordion', style: 'margin-top:12px' },
    el('summary', {}, 'Requisition contact details'),
    el('div', { class: 'accordion-body' },
      el('div', { class: 'help', style: 'margin:0 0 8px' }, 'The defaults printed on lab requisition forms. A requisition can override any of them in the Samples cart.'),
      cf.node,
      el('div', { style: 'margin-top:8px;display:flex;gap:10px;align-items:center' }, save, msg))));
}

/* ---- Admin: feedstock grading rules ---- */
// "IF (a AND b) OR (c AND d) THEN grade", evaluated top to bottom for every tote: the first rule that holds gives the grade, otherwise the "otherwise" grade.
// Each change is saved straight away (the whole list) and logged.
function gradeCondText(c, meta) {
  const f = meta.fields.find(x => x.key === c.field) || { label: c.field, type: 'number' };
  const ops = f.type === 'text' ? meta.textOps : meta.numberOps;
  return f.label + ' ' + (ops[c.op] || c.op) + (c.op === 'blank' || c.op === 'notblank' ? '' : ' ' + c.value);
}
function gradeRuleText(rule, meta) {
  return rule.groups.map(g => { const p = g.map(c => gradeCondText(c, meta)).join(' AND '); return rule.groups.length > 1 && g.length > 1 ? '(' + p + ')' : p; }).join(' OR ');
}
async function drawAdminGradeRules(v) {
  const meta = await api('GET', '/grade-rules');
  v.append(el('div', { class: 'page-head', style: 'margin-top:28px' }, el('h2', {}, 'Feedstock grading'),
    el('div', { class: 'actions' }, el('button', { onclick: () => editGradeRule(null) }, '+ Add rule'))));
  v.append(el('div', { class: 'help', style: 'margin:-6px 0 8px' },
    'Every tote in Feedstock Inventory gets a grade (A, B, C …) from its current pH, ORP, stabilization period, odour and odour intensity, using these rules. '
    + 'Rules are checked top to bottom and the first one that holds gives the grade; a tote that matches none gets the “otherwise” grade. A reading with no value never satisfies a comparison. '
    + 'Within a set of conditions ALL must hold (AND); a rule can have several sets and any one of them is enough (OR). Odour intensity orders Mild < Medium < Strong. '
    + 'Every change is traceable: each rule change is kept below (before and after), and every tote’s grade change is recorded on that tote (ⓘ details → Grade history) with the reason and the readings; a used tote keeps its grade.'));
  const persist = async (rules, def, msg) => {
    const r = await api('PUT', '/grade-rules', { defaultGrade: def, rules: rules.map(x => ({ grade: x.grade, note: x.note, enabled: x.enabled, groups: x.groups })) });
    toast(msg || 'Grading rules saved'); render();
    return r;
  };
  const rows = meta.rules.map((rule, i) => [String(i + 1), el('span', {}, 'IF ', el('b', {}, rule.note || ''), rule.note ? ' — ' : '', gradeRuleText(rule, meta)),
    el('b', {}, rule.grade), rule.enabled ? badge('on_hand', 'On') : badge('sold', 'Off'),
    rowActions([['Edit', () => editGradeRule(rule, i)],
      i > 0 ? ['↑', () => { const a = meta.rules.slice(); [a[i - 1], a[i]] = [a[i], a[i - 1]]; persist(a, meta.defaultGrade, 'Order saved'); }] : null,
      i < meta.rules.length - 1 ? ['↓', () => { const a = meta.rules.slice(); [a[i + 1], a[i]] = [a[i], a[i + 1]]; persist(a, meta.defaultGrade, 'Order saved'); }] : null,
      ['Delete', () => { if (confirm('Delete rule ' + (i + 1) + '?')) persist(meta.rules.filter((_, k) => k !== i), meta.defaultGrade, 'Rule deleted'); }, 'danger']])]);
  rows.push(['', el('span', { class: 'muted' }, 'Otherwise (no rule above holds)'), el('b', {}, meta.defaultGrade), '',
    rowActions([['Change…', () => {
      const g = el('input', { value: meta.defaultGrade, maxlength: '16' });
      modal('Otherwise grade', el('div', {}, field('Grade for a tote that matches no rule', g)), async () => { await persist(meta.rules, g.value, 'Saved'); }, 'Save');
    }]])]);
  v.append(table(['#', 'Rule', 'Grade', 'Status', ''], rows, [false, false, false, false, false]));
  // try the rules out
  const ph = el('input', { type: 'number', step: 'any', style: 'width:90px' }), orp = el('input', { type: 'number', step: 'any', style: 'width:90px' }), wk = el('input', { type: 'number', step: 'any', style: 'width:90px' });
  const od = selectFrom('', [['', '—'], ...REF_ODOURS.filter(o => o !== 'Other').map(o => [o, o])]), it = selectFrom('', ODOUR_INTENSITIES.map(i => [i, i || '—']));
  const out = el('div', { style: 'margin-top:6px', class: 'help' });
  const run = async () => { const r = await api('POST', '/grade-rules/test', { ph: ph.value, orp: orp.value, stabWeeks: wk.value, odour: od.value, odourIntensity: it.value }); out.textContent = 'Grade ' + r.grade + ' — ' + r.why; };
  v.append(el('details', { class: 'accordion' }, el('summary', {}, 'Try the rules'), el('div', { class: 'accordion-body' },
    el('div', { class: 'form-row' }, field('pH', ph), field('ORP (mV)', orp), field('Stabilization (weeks)', wk)),
    el('div', { class: 'form-row' }, field('Odour', od), field('Odour intensity', it)),
    el('button', { type: 'button', class: 'secondary', onclick: run }, 'Grade these values'), out)));
  v.append(el('details', { class: 'accordion' }, el('summary', {}, 'Change history'), el('div', { class: 'accordion-body', id: 'grade_log' })));
  v.lastChild.addEventListener('toggle', async function () {
    if (!this.open || this.dataset.loaded) return;
    this.dataset.loaded = '1';
    const h = (await api('GET', '/grade-rules/log')).log;
    this.querySelector('#grade_log').append(h.length ? table(['When', 'By', 'Rules before', 'Rules after'], h.map(e => [fmtWhen(e.at), e.by || '—', e.old || '—', e.new || '—'])) : el('div', { class: 'help' }, 'No changes yet.'));
  });
  function editGradeRule(rule, index) {
    const draft = rule ? JSON.parse(JSON.stringify(rule)) : { grade: '', note: '', enabled: true, groups: [[{ field: 'ph', op: 'le', value: '' }]] };
    const grade = el('input', { value: draft.grade, maxlength: '16', placeholder: 'A', style: 'width:90px' }), note = el('input', { value: draft.note || '', placeholder: 'optional name' });
    const on = el('input', { type: 'checkbox' }); on.checked = draft.enabled;
    const groupsHost = el('div', {});
    const valueControl = (c, onChange) => {
      const f = meta.fields.find(x => x.key === c.field);
      if (c.op === 'blank' || c.op === 'notblank') return el('span', { class: 'muted' }, '—');
      if (f.type === 'ordinal') { const s = selectFrom('', f.values.map(x => [x, x])); s.value = f.values.includes(c.value) ? c.value : (c.value = f.values[0]); s.addEventListener('change', () => { c.value = s.value; onChange(); }); return s; }
      if (f.type === 'text') { const i = editableSelect(REF_ODOURS.filter(o => o !== 'Other').map(o => [o, o]), 'gr_' + Math.random().toString(36).slice(2)); const inp = i.querySelector('input'); inp.value = c.value || ''; inp.addEventListener('input', () => { c.value = inp.value; onChange(); }); return i; }
      const inp = el('input', { type: 'number', step: 'any', value: c.value ?? '', style: 'width:100px' }); inp.addEventListener('input', () => { c.value = inp.value; onChange(); }); return inp;
    };
    function draw() {
      groupsHost.innerHTML = '';
      draft.groups.forEach((g, gi) => {
        if (gi > 0) groupsHost.append(el('div', { style: 'text-align:center;font-weight:700;margin:6px 0' }, 'OR'));
        const box = el('div', { class: 'perm-box' });
        g.forEach((c, ci) => {
          const f = meta.fields.find(x => x.key === c.field);
          const fSel = selectFrom('', meta.fields.map(x => [x.key, x.label])); fSel.value = c.field;
          fSel.addEventListener('change', () => { c.field = fSel.value; const nf = meta.fields.find(x => x.key === c.field); c.op = nf.type === 'text' ? 'contains' : 'le'; c.value = ''; draw(); });
          const ops = f.type === 'text' ? meta.textOps : meta.numberOps;
          const oSel = selectFrom('', Object.entries(ops).map(([k, label]) => [k, label])); oSel.value = c.op;
          oSel.addEventListener('change', () => { c.op = oSel.value; draw(); });
          box.append(el('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:4px 0' },
            ci > 0 ? el('b', { style: 'width:34px' }, 'AND') : el('span', { style: 'width:34px' }, 'IF'),
            fSel, oSel, valueControl(c, () => {}),
            g.length > 1 || draft.groups.length > 1 ? el('button', { type: 'button', class: 'secondary', title: 'Remove this condition', onclick: () => { g.splice(ci, 1); if (!g.length) draft.groups.splice(gi, 1); if (!draft.groups.length) draft.groups.push([{ field: 'ph', op: 'le', value: '' }]); draw(); } }, '✕') : null));
        });
        box.append(el('button', { type: 'button', class: 'secondary', onclick: () => { g.push({ field: 'ph', op: 'le', value: '' }); draw(); } }, '+ AND condition'));
        groupsHost.append(box);
      });
      groupsHost.append(el('div', { style: 'margin-top:8px' }, el('button', { type: 'button', class: 'secondary', onclick: () => { draft.groups.push([{ field: 'ph', op: 'le', value: '' }]); draw(); } }, '+ OR another set of conditions')));
    }
    draw();
    modal(rule ? 'Edit grading rule ' + (index + 1) : 'New grading rule', el('div', {},
      el('div', { class: 'form-row' }, field('Then the grade is', grade), field('Name (optional)', note)),
      el('label', { class: 'perm-item' + (on.checked ? ' on' : ''), style: 'margin-bottom:8px' }, on, el('span', { class: 'perm-text' }, el('b', {}, 'Rule is on'), el('small', {}, 'A rule that is off is skipped.'))),
      groupsHost,
      el('div', { class: 'help' }, 'Within one set every condition must hold (AND); any one set is enough (OR). A reading with no value never satisfies a comparison, except “is blank”.')),
      async () => {
        const out = { grade: grade.value, note: note.value, enabled: on.checked, groups: draft.groups };
        const list = meta.rules.slice();
        if (rule) list[index] = out; else list.push(out);
        await persist(list, meta.defaultGrade, rule ? 'Rule saved' : 'Rule added');
      }, 'Save', { wide: true });
  }
}
/* ---- Admin: Certificate of Analysis specifications ---- */
async function drawAdminCoaSpecs(v) {
  const { specs, applicationRate, applicationPeriods } = await api('GET', '/coa-specs');
  v.append(el('div', { class: 'page-head', style: 'margin-top:28px' }, el('h2', {}, 'Certificate of Analysis specifications')));
  v.append(el('div', { class: 'help', style: 'margin:-6px 0 8px' }, 'Limits each run is judged against on its Certificate of Analysis. A test with a release rule must pass before Quality can release a run (there is no override); every change to a limit or rule is logged. '
    + 'Heavy-metal limits are loadings in kg metal per ha; each lab result is converted to kg/ha at the product application rate (' + (applicationRate ? applicationRate + ' kg/ha' : 'not set') + ') × application periods ('
    + applicationPeriods + '), both set on the Calculations page. Changing a limit re-judges every certificate as it is next generated.'));
  const names = { physical: 'Process specifications (physical & chemical)', metals: 'Heavy metals', microbial: 'Indicator organisms (microbiological)' };      // the three categories of the release gate (KW-100)
  const rows = [];
  for (const g of ['physical', 'metals', 'microbial']) {
    rows.push({ group: el('b', {}, names[g]) });
    specs.filter(x => x.group === g).forEach(x => rows.push([x.name, x.specText, x.releaseRule ? badge('on_hand', x.releaseRuleText) : badge('sold', 'None'), x.method || '—', x.active ? badge('on_hand', 'On certificate') : badge('hold', 'Lab results only'),
      rowActions([['Edit', () => editCoaSpec(x)]])]));
  }
  v.append(table(['Test', 'Specification', 'Release rule', 'Default method', 'Status', ''], rows));
}
function editCoaSpec(x) {
  const groupName = { physical: 'Process specifications', metals: 'Heavy metals', microbial: 'Indicator organisms' }[x.group] || x.group;
  const absent = x.basis === 'absent';
  const unit = x.unit ? ' (' + x.unit + ')' : '';
  const mn = el('input', { value: x.minVal ?? '', placeholder: 'No minimum', inputmode: 'decimal' });
  const mx = el('input', { value: x.maxVal ?? '', placeholder: 'No maximum', inputmode: 'decimal' });
  const meth = el('input', { value: x.method || '', placeholder: 'e.g. MFHPB-18' });
  const excl = el('input', { type: 'checkbox' }); excl.checked = x.maxExclusive;
  const rule = selectFrom('', [['', 'None — not a release condition'], ['pass', 'Must pass the specification'], ['min', 'Must be at or above the lower limit']]);
  rule.value = x.releaseRule || '';
  const act = el('input', { type: 'checkbox' }); act.checked = x.active;
  const option = (cb, title, hint) => {
    const row = el('label', { class: 'perm-item' + (cb.checked ? ' on' : '') }, cb, el('span', { class: 'perm-text' }, el('b', {}, title), el('small', {}, hint)));
    cb.addEventListener('change', () => row.classList.toggle('on', cb.checked));
    return row;
  };
  const exclRow = el('div', { class: 'perm-list', style: 'margin-top:8px' },
    option(excl, 'Strict maximum', 'The result must be below the maximum (“< limit”) rather than at or below it (“≤ limit”).'));
  const num = i => (i.value.trim() === '' ? null : Number(i.value));
  // the same wording the certificate prints (coa_spec_text on the server)
  const f = v => String(Number(v.toPrecision(6)));
  const preview = el('b', {});
  function sync() {
    const a = num(mn), b = num(mx), u = x.unit ? ' ' + x.unit : '';
    let t = '—';
    if (absent) t = x.specText;
    else if (x.code === 'ph' && a != null && b != null) t = a.toFixed(1) + ' - ' + b.toFixed(1);
    else if (a != null && b != null) t = f(a) + ' - ' + f(b) + u;
    else if (a != null) t = 'min ' + f(a) + u;
    else if (b != null) t = (excl.checked ? '< ' : '≤ ') + f(b) + u;
    preview.textContent = t;
    exclRow.classList.toggle('hidden', absent || b == null || a != null);
  }
  [mn, mx].forEach(i => i.addEventListener('input', sync)); excl.addEventListener('change', sync);
  sync();
  const section = (title, ...kids) => el('div', { class: 'perm-box' }, el('div', { class: 'perm-title' }, title), ...kids);
  const histBox = el('details', { class: 'accordion' }, el('summary', {}, 'Change history'), el('div', { class: 'accordion-body' }, 'Loading…'));
  histBox.addEventListener('toggle', async () => {
    if (!histBox.open || histBox.dataset.loaded) return;
    histBox.dataset.loaded = '1';
    const h = (await api('GET', '/coa-specs/' + x.code + '/log')).log;
    const hb = histBox.querySelector('.accordion-body'); hb.innerHTML = '';
    hb.append(h.length ? table(['When', 'Who', 'Field', 'From', 'To'], h.map(e => [fmtWhen(e.at), e.by || '—', e.field, e.old ?? '—', e.new ?? '—'])) : el('div', { class: 'help' }, 'No changes recorded yet.'));
  });
  modal('Edit specification — ' + x.name, el('div', {},
    el('div', { class: 'summary-line' }, sl('Test', x.name), sl('Group', groupName), sl('Stated in', x.unit || 'the reported unit')),
    section('Limit',
      absent ? el('div', { class: 'help' }, 'Qualitative test: the result must be Negative. There is no numeric limit to edit.')
        : el('div', { class: 'form-row' }, field('Minimum' + unit, mn), field('Maximum' + unit, mx)),
      exclRow,
      el('div', { class: 'help', style: 'margin-top:8px' }, 'Printed on the certificate as: ', preview)),
    section('Release and certificate', el('div', { class: 'perm-list' },
      field('Release rule', rule),
      el('div', { class: 'help' }, 'Quality cannot release a run until this test meets its rule. “At or above the lower limit” ignores the upper limit.'),
      option(act, 'Listed on the certificate', 'Untick to keep this test in Lab results but leave it off the Certificate of Analysis.'))),
    section('Method', field('Default method', meth),
      el('div', { class: 'help' }, 'Filled in when a result for this test is entered; a lab report’s own method replaces it.')),
    histBox),
    async () => {
      await api('PUT', '/coa-specs/' + x.code, { minVal: absent ? x.minVal : mn.value, maxVal: absent ? x.maxVal : mx.value,
        maxExclusive: excl.checked, releaseRule: rule.value, active: act.checked, method: meth.value });
      toast('Specification saved'); render();
    }, 'Save specification');
}

/* ---- Admin: labs, their analyses and requisition templates ---- */
// A lab's offered analyses as small wrapped chips under a count (instead of one long comma-separated line); long lists show the first few and "+N more".
function analysisChips(l) {
  const list = l.analyses.filter(a => a.active);
  if (!list.length) return el('span', { class: 'muted' }, 'none yet');
  const LIMIT = 6, wrap = el('div', { class: 'chips' });
  const draw = all => {
    wrap.innerHTML = '';
    list.slice(0, all ? list.length : LIMIT).forEach(a => wrap.append(el('span', { class: 'chip', title: a.method ? 'Method: ' + a.method : '' }, a.name)));
    if (list.length > LIMIT) wrap.append(el('span', { class: 'chip chip-more', role: 'button', tabindex: '0', onclick: e => { e.stopPropagation(); draw(!all); } },
      all ? 'Show fewer' : '+' + (list.length - LIMIT) + ' more'));
  };
  draw(false);
  return el('div', { class: 'chips-cell' }, el('div', { class: 'help', style: 'margin:0 0 3px' }, list.length + ' analys' + (list.length === 1 ? 'is' : 'es')), wrap);
}
async function drawAdminLabs(v) {
  v.append(el('div', { class: 'page-head', style: 'margin-top:28px' }, el('h2', {}, 'Labs & analyses'),
    el('div', { class: 'actions' }, el('button', { class: 'secondary', onclick: () => { window.location = '/api/labs/starter-template/download?token=' + encodeURIComponent(dlToken()); } }, '⬇ Starter requisition template'),
      el('button', { onclick: () => editLab(null) }, '+ Add lab'))));
  const { labs } = await api('GET', '/labs');
  if (!labs.length) { v.append(el('div', { class: 'empty card' }, 'No labs yet.')); }
  else v.append(table(['Lab', 'Contact', 'Analyses', 'Requisition template', 'Status', ''],
    labs.map(l => [el('b', {}, l.name), el('span', {}, l.contact || '—', l.email ? el('div', { class: 'help' }, l.email) : null),
      analysisChips(l),
      el('span', {}, l.hasTemplate ? el('span', {}, '📄 ' + l.templateName, l.templateTokens === 0 ? el('div', { class: 'help', style: 'color:var(--danger)' }, '⚠ no {{placeholders}} — won’t auto-fill') : null) : el('span', { class: 'muted' }, 'Built-in layout'), l.sampleSheet ? el('div', { class: 'help' }, '+ sample spreadsheet') : null),
      l.active ? badge('on_hand', 'Active') : badge('disposed', 'Inactive'),
      rowActions([['Edit', () => editLab(l)], ['Analyses', () => manageLabAnalyses(l.id)], ['Template', () => labTemplateModal(l)]])]),
    [false, false, false, false, false, false]));
  v.append(el('div', { class: 'help', style: 'margin-top:10px' }, 'Each lab lists the analyses it can perform; the Samples cart offers those as checkboxes. A lab’s requisition template is a Word (.docx) file with {{placeholders}} that the app fills in and saves on the production run.'));
}
function editLab(l) {
  const f = (k, placeholder) => el('input', { id: 'lb_' + k, value: (l && l[k]) || '', placeholder: placeholder || '' });
  const active = el('input', { type: 'checkbox' }); active.checked = l ? l.active : true;
  const sheetCb = el('input', { type: 'checkbox' }); sheetCb.checked = l ? l.sampleSheet : false;
  const mergeCb = el('input', { type: 'checkbox' }); mergeCb.checked = l ? l.mergeIds : false;
  // the checklist look used elsewhere (Users, Certificate of Analysis specifications): one titled row per option, with its explanation
  const option = (cb, title, hint) => {
    const row = el('label', { class: 'perm-item' + (cb.checked ? ' on' : '') }, cb, el('span', { class: 'perm-text' }, el('b', {}, title), el('small', {}, hint)));
    cb.addEventListener('change', () => row.classList.toggle('on', cb.checked));
    return row;
  };
  const section = (title, ...kids) => el('div', { class: 'perm-box' }, el('div', { class: 'perm-title' }, title), ...kids);
  const body = el('div', {},
    section('Laboratory',
      el('div', { class: 'form-row' }, field('Lab name', f('name')), field('Contact person', f('contact')))),
    section('Contact details',
      el('div', { class: 'form-row' }, field('Email', f('email')), field('Phone', f('phone'))),
      field('Address', f('address')), field('Notes', f('notes', 'Optional'))),
    section('Options', el('div', { class: 'perm-list' },
      option(active, 'Active', 'Offered in the Samples cart. Untick to retire a lab without deleting it.'),
      option(sheetCb, 'Generate a sample spreadsheet', 'Also create an Excel sample list (sample ID, description, tests per sample) with each requisition — for labs whose form says “see attached spreadsheet”.'),
      option(mergeCb, 'List each Sample ID once', 'Samples that share the same ID Simplified are ONE line on the form and the spreadsheet (container quantity and total volume add up; the tests requested are combined).'))));
  modal(l ? 'Edit lab — ' + l.name : 'Add lab', body, async () => {
    const p = {}; ['name', 'contact', 'email', 'phone', 'address', 'notes'].forEach(k => p[k] = body.querySelector('#lb_' + k).value);
    p.active = active.checked; p.sampleSheet = sheetCb.checked; p.mergeIds = mergeCb.checked;
    if (l) await api('PUT', '/labs/' + l.id, p); else await api('POST', '/labs', p);
    toast('Lab saved'); render();
  }, l ? 'Save lab' : 'Add lab');
}
async function manageLabAnalyses(labId) {
  const { labs } = await api('GET', '/labs'); const l = labs.find(x => x.id === labId);
  const host = el('div', {});
  const name = el('input', { placeholder: 'Analysis name, e.g. Total Plate Count' }), code = el('input', { placeholder: 'Code (optional)', style: 'max-width:110px' }),
    method = el('input', { placeholder: 'Method / spec (optional)', style: 'max-width:170px' }), category = el('input', { placeholder: 'Group (optional)', style: 'max-width:150px', list: 'an_cats' });
  const cats = el('datalist', { id: 'an_cats' }, ...[...new Set(l.analyses.map(a => a.category).filter(Boolean))].map(c => el('option', { value: c })));
  const KIND = { analysis: 'Analysis', mineral: 'Mineral', scan: 'Mineral scan (automatic)' };
  function editAnalysis(a) {
    const n = el('input', { value: a.name }), c = el('input', { value: a.code || '' }), m = el('input', { value: a.method || '' }), g = el('input', { value: a.category || '', list: 'an_cats', placeholder: 'e.g. CFIA Heavy Metals' });
    const kindSel = selectFrom('', Object.entries(KIND)); kindSel.value = a.kind || 'analysis';
    const sym = el('input', { value: a.symbol || '', placeholder: 'e.g. Pb', style: 'max-width:90px' }), cap = el('input', { type: 'number', min: '1', value: a.capacity || '', style: 'max-width:110px' });
    const capField = field('Minerals covered', cap), symField = field('Element symbol', sym);
    const noteIn = el('input', { value: a.reqNote || '', placeholder: 'e.g. Total Nitrogen expressed in percent', maxlength: '300' });
    const sync = () => { capField.classList.toggle('hidden', kindSel.value !== 'scan'); symField.classList.toggle('hidden', kindSel.value !== 'mineral'); };
    kindSel.addEventListener('change', sync); sync();
    modal('Edit analysis', el('div', {}, field('Name', n), el('div', { class: 'form-row' }, field('Code', c), field('Method / specification', m)),
      el('div', { class: 'form-row' }, field('Group', g), field('Type', kindSel)), symField, capField,
      field('Line added to the requisition Notes when requested (optional)', noteIn),
      el('div', { class: 'help' }, 'A group shows in the cart with a select-all. “Mineral” analyses are counted to choose a mineral scan; a “Mineral scan” is never ticked by hand — it is added to the requisition from the number of minerals ticked (smallest scan that covers them).')), async () => {
      await api('PUT', '/labs/' + labId + '/analyses/' + a.id, { name: n.value, code: c.value, method: m.value, category: g.value, kind: kindSel.value, symbol: sym.value, capacity: cap.value, reqNote: noteIn.value }); draw();
    }, 'Save');
  }
  async function draw() {
    const fresh = (await api('GET', '/labs')).labs.find(x => x.id === labId);
    host.innerHTML = '';
    const ord = [...fresh.analyses].sort((a, b) => ((a.category || '~') > (b.category || '~')) - ((a.category || '~') < (b.category || '~')) || a.id - b.id);
    host.append(table(['Analysis', 'Group', 'Type', 'Code', 'Method / spec', 'Status', ''], ord.map(a => [a.reqNote ? el('span', {}, a.name, el('div', { class: 'help' }, 'Notes: ' + a.reqNote)) : a.name, a.category || '—',
      a.kind === 'scan' ? 'Scan · up to ' + a.capacity : a.kind === 'mineral' ? 'Mineral' : 'Analysis', a.code || '—', a.method || '—', a.active ? badge('on_hand', 'Offered') : badge('disposed', 'Hidden'),
      rowActions([[a.active ? 'Hide' : 'Show', async () => { await api('PUT', '/labs/' + labId + '/analyses/' + a.id, { active: !a.active }); draw(); }],
        ['Edit', () => editAnalysis(a)],
        ['Delete', async () => { if (confirm('Delete “' + a.name + '”? Past requisitions keep their record of it.')) { await api('DELETE', '/labs/' + labId + '/analyses/' + a.id); draw(); } }, 'danger']])])));
  }
  const add = el('button', { onclick: async () => {
    if (!name.value.trim()) return;
    try { await api('POST', '/labs/' + labId + '/analyses', { name: name.value, code: code.value, method: method.value, category: category.value }); name.value = ''; code.value = ''; method.value = ''; category.value = ''; draw(); }
    catch (e) { toast(e.message, true); }
  } }, '+ Add');
  const fromCoa = el('button', { class: 'secondary', onclick: async () => {
    const [{ specs }, fresh] = await Promise.all([api('GET', '/coa-specs'), api('GET', '/labs')]);
    const have = new Set(fresh.labs.find(x => x.id === labId).analyses.map(a => a.name.toLowerCase()));
    const groupName = { physical: 'Physical & chemical', metals: 'Heavy metals', microbial: 'Microbiological' };
    const avail = specs.filter(x => x.basis !== 'run' && !have.has(x.name.toLowerCase()));
    if (!avail.length) return toast('Every Certificate of Analysis test is already on this lab’s list.');
    // the checklist look used elsewhere (Users, specifications): a titled group per kind of test, one row per test with its method and limit,
    // and a "Select all" per group
    const boxes = [];
    const count = el('b', {});
    const syncCount = () => { const n = boxes.filter(([cb]) => cb.checked).length; count.textContent = n + ' selected'; };
    const body = el('div', {},
      el('div', { class: 'summary-line' }, sl('Lab', l.name), sl('Available', String(avail.length)), el('span', {}, count)),
      el('div', { class: 'help' }, 'Tick the tests this lab performs. Each is added with the method from the Certificate of Analysis specification; edit it afterwards if the lab uses another method.'));
    ['microbial', 'metals', 'physical'].forEach(g => {
      const grp = avail.filter(x => x.group === g);
      if (!grp.length) return;
      const mine = [];
      const all = el('input', { type: 'checkbox', title: 'Select every ' + groupName[g].toLowerCase() + ' test' });
      all.addEventListener('change', () => { const on = all.checked; mine.forEach(cb => { cb.checked = on; cb.dispatchEvent(new Event('change')); }); all.checked = on; });
      const list = el('div', { class: 'perm-list' });
      grp.forEach(x => {
        const cb = el('input', { type: 'checkbox' });
        const row = el('label', { class: 'perm-item' }, cb, el('span', { class: 'perm-text' }, el('b', {}, x.name),
          el('small', {}, [x.method ? 'Method: ' + x.method : '', x.specText && x.specText !== '-' ? 'Limit: ' + x.specText : ''].filter(Boolean).join('  ·  ') || 'No method set')));
        cb.addEventListener('change', () => { row.classList.toggle('on', cb.checked); all.checked = mine.every(c => c.checked); syncCount(); });
        mine.push(cb); boxes.push([cb, x]); list.append(row);
      });
      body.append(el('div', { class: 'perm-box' },
        el('div', { class: 'perm-title', style: 'display:flex;justify-content:space-between;align-items:center' }, el('span', {}, groupName[g]),
          el('label', { style: 'display:inline-flex;gap:6px;align-items:center;margin:0;font-size:11px;text-transform:none;letter-spacing:0;font-weight:600' }, all, 'Select all')), list));
    });
    syncCount();
    modal('Add Certificate of Analysis tests — ' + l.name, body, async () => {
      const chosen = boxes.filter(([cb]) => cb.checked);
      if (!chosen.length) throw new Error('Tick at least one test to add.');
      for (const [, x] of chosen) await api('POST', '/labs/' + labId + '/analyses', { name: x.name, code: '', method: x.method || '' });
      toast(chosen.length + ' test' + (chosen.length === 1 ? '' : 's') + ' added');
      await draw();
    }, 'Add selected tests');
  } }, '+ From CoA tests');
  modal('Analyses — ' + l.name, el('div', {}, host, el('div', { style: 'display:flex;gap:8px;margin-top:10px;flex-wrap:wrap' }, name, code, method, category, add, fromCoa, cats),
    el('div', { class: 'help', style: 'margin-top:8px' }, 'A template checkbox column uses {{sample.check:Analysis name}} (or the code). Hiding an analysis removes it from the cart without deleting it.')),
    async () => { render(); }, 'Close', { noCancel: true, wide: true });
  draw();
}
function labTemplateModal(l) {
  const file = el('input', { type: 'file', accept: '.docx' }), out = el('div', { class: 'help', style: 'margin-top:8px' });
  const tokens = '{{req_number}} {{date}} {{date_long}} {{po_number}} {{po_check}} {{company}} {{lab_name}} {{lab_contact}} {{lab_email}} {{lab_phone}} {{lab_address}} {{customer_phone}} {{customer_email_1}} … {{customer_email_5}} {{submitter_name}} {{submitter_phone}} {{submitter_email}} {{results_name}} {{results_phone}} {{results_emails}} {{results_email_1}} … {{results_email_5}} {{br}} {{processing_lot}} {{run_date}} {{product}} {{requested_by}} {{requested_by_email}} {{sample_count}} {{analyses}} {{notes}}';
  const body = el('div', {},
    el('div', { class: 'help' }, l.hasTemplate ? 'Current template: ' + l.templateName : 'No template uploaded — requisitions use the built-in layout.'),
    l.hasTemplate ? el('div', { style: 'margin:6px 0' }, el('a', { href: '/api/labs/' + l.id + '/template/download?token=' + encodeURIComponent(dlToken()) }, '⬇ Download current template'),
      '  ', el('button', { class: 'secondary', onclick: async () => { await api('DELETE', '/labs/' + l.id + '/template'); toast('Template removed'); document.querySelector('.modal-bg')?.remove(); render(); } }, 'Remove')) : null,
    l.readyTemplate ? el('div', { style: 'margin:8px 0;padding:10px 12px;background:var(--bg-eef8f6);border-radius:10px' }, el('b', {}, 'Ready-made form available'),
      el('div', { class: 'help' }, l.readyTemplate + ' — the lab’s own form with the placeholders already in place.'),
      el('button', { type: 'button', style: 'margin-top:6px', onclick: () => useReadyTemplate(l, async () => { document.querySelector('.modal-bg')?.remove(); render(); }) }, 'Use this form for ' + l.name)) : null,
    field('Upload a Word template (.docx)', file), out,
    el('details', { style: 'margin-top:10px' }, el('summary', {}, 'Placeholders you can use in the template'),
      el('div', { class: 'help', style: 'margin-top:6px' }, 'Anywhere in the document: ' + tokens + '.'),
      el('div', { class: 'help', style: 'margin-top:6px' }, 'Put these in ONE table row — that row is repeated for every sample: {{sample.n}} {{sample.id}} {{sample.stage}} {{sample.type}} {{sample.description}} {{sample.container}} {{sample.collected}} {{sample.analyses}} {{sample.location}}. {{sample.analyses_lines}} (the same tests, one per line with a blank line between) and {{sample.methods_lines}} (each test’s method on the matching line). {{sample.report_description}} and {{sample.methods}} (the methods of that sample’s analyses) are also available. For a column of analysis checkboxes use {{sample.check:Analysis name}} (☒ / ☐).'),
      el('div', { class: 'help', style: 'margin-top:6px' }, 'A paragraph containing {{analysis.name}} (also {{analysis.code}}, {{analysis.count}}) is repeated once for each test requested on the requisition — use it for a “Tests requested” list. A value with several lines can be placed with {{analyses}} (comma separated).')));
  modal('Requisition template — ' + l.name, body, async () => {
    if (!file.files[0]) throw new Error('Choose a .docx file to upload.');
    const b64 = await readFileAsBase64(file.files[0]);
    const r = await api('POST', '/labs/' + l.id + '/template', { filename: file.files[0].name, dataB64: b64 });
    if (r.report.warnings.length) { alert('Template saved with notes:\n\n• ' + r.report.warnings.join('\n• ')); }
    else toast('Template saved');
    render();
  }, 'Upload template', { wide: true });
}

/* ---------------- Pre-Processing (shred + blend + pack back into feedstock) ---------------- */
// Recommended dilution water (L) and blend mass for a batch: bring the shredded mass from its measured
// % solids down to the target % solids (1 kg of water = 1 L). Documented on the Calculations page.
function preprocPlanCalc(shreddedKg, startPct, targetPct) {
  if (!(shreddedKg > 0) || !(startPct > 0) || !(targetPct > 0)) return null;
  const waterL = startPct > targetPct ? shreddedKg * (startPct / targetPct - 1) : 0;
  return { waterL, blendKg: shreddedKg + waterL };
}
function preNumInput(val, dec, ph) {
  const i = el('input', { inputmode: 'decimal', placeholder: ph || '' });
  attachNumericMask(i, dec);
  if (val != null) i.value = formatQcValue(val, dec);
  return i;
}
const preNumOf = inp => inp.value.trim() === '' ? null : qcParseValue(inp.value);
function preSection(title, bodyEls, saveFn) {
  const status = el('span', { class: 'help', style: 'margin-left:8px' });
  const btn = el('button', { type: 'button', class: 'secondary section-save', onclick: () => run() }, 'Save');
  async function run() {
    status.textContent = ''; btn.disabled = true;
    try { await saveFn(); status.textContent = 'Saved.'; return true; }
    catch (e) { status.textContent = e.message; return false; }
    finally { btn.disabled = false; }
  }
  const box = el('details', { class: 'accordion', open: 'open' }, el('summary', {}, title),
    el('div', { class: 'accordion-body' }, ...bodyEls, saveFn ? el('div', { style: 'margin-top:10px' }, btn, status) : null));
  return { box, save: run };
}
const preResult = (label, node) => el('div', { class: 'qc-check-result' }, el('span', { class: 'qc-check-result-label' }, label), node);
function preTile(span, text, warn) { span.className = text != null ? 'qc-check-result-value' + (warn ? ' var-flag' : '') : 'help'; span.textContent = text != null ? text : '—'; }

async function pagePreproc(v) {
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'Pre-Processing'),
    el('div', { class: 'actions' }, mayChange() && el('button', { onclick: async () => {
      const b = await api('POST', '/preproc'); await openPreprocBatch(b.id);
    } }, '+ New batch'))));
  const { batches } = await api('GET', '/preproc');
  const drafts = batches.filter(b => b.status === 'draft'), done = batches.filter(b => b.status === 'completed');
  if (!batches.length) {
    v.append(el('div', { class: 'empty card' }, 'No pre-processing batches yet. Click “New batch” to pull coarse or whole totes, shred and blend them, and pack the blend into IBCs that go back into Feedstock Inventory as fine-grind lots (traceable to the original totes).'));
    return;
  }
  if (drafts.length) {
    v.append(el('h3', { style: 'margin:0 0 8px' }, 'In progress'));
    drafts.forEach(b => v.append(preprocDraftCard(b)));
  }
  if (done.length) {
    if (drafts.length) v.append(el('h3', { style: 'margin:14px 0 8px' }, 'Completed'));
    done.forEach(b => v.append(preprocDoneCard(b)));
  }
}
function preprocDraftCard(b) {
  return el('div', { class: 'card' },
    el('div', { class: 'page-head', style: 'margin:0 0 8px' },
      el('h3', { style: 'margin:0' }, mono(b.batchLot), '  ', el('span', { class: 'badge hold' }, 'Not yet completed'), ' ', presenceBadge('batch:' + b.id)),
      el('div', { class: 'actions' },
        el('button', { onclick: () => openPreprocBatch(b.id) }, mayChange() ? 'Resume' : 'View'),
        mayChange() && el('button', { class: 'danger', onclick: async () => {
          if (!confirm('Discard this draft batch? Every tote pulled into it goes back into stock.')) return;
          await api('DELETE', '/preproc/' + b.id); toast('Draft discarded'); render();
        } }, 'Discard'))),
    el('div', { class: 'summary-line' },
      sl('Batch date', b.batchDate || '—'), sl('Operators', b.operators || '—'),
      sl('Totes pulled', b.inputCount ? b.inputCount + ' · ' + fmt(b.inputKg, 1) + ' kg' : '—'),
      sl('Output location', b.location || '—')),
    stageProgress(b, { onSelect: key => openPreprocBatch(b.id, key), readyText: 'All required fields complete — ready to complete the batch' }),
    el('div', { class: 'muted', style: 'margin-top:6px;font-size:12px' }, 'Click a section above to open it. Completing the batch adds its fine-grind IBCs to Feedstock Inventory.'));
}
function preprocDoneCard(b) {
  const cell = (k, v, cls) => el('div', { class: 'rs' + (cls ? ' ' + cls : '') }, el('span', { class: 'rs-k' }, k), el('span', { class: 'rs-v' }, v));
  const dash = '—', opt = (x, d, u) => x != null ? fmt(x, d) + ' ' + u : dash;
  const lots = b.outputCount ? (b.outputCount === 1 ? b.batchLot + '-01' : b.batchLot + '-01 … -' + String(b.outputCount).padStart(2, '0')) : dash;
  return el('div', { class: 'card' },
    el('div', { class: 'page-head', style: 'margin:0 0 8px' },
      el('h3', { style: 'margin:0' }, mono(b.batchLot), '  ', el('span', { class: 'badge in_stock' }, 'Completed')),
      el('div', { class: 'actions' },
        el('button', { class: 'secondary', onclick: () => openPreprocBatch(b.id) }, '📋 Batch record'),
        el('button', { class: 'secondary', onclick: async () => {
          const f = await api('GET', '/preproc/' + b.id); const src = f.inputs.map(i => i.lot);
          printLabels(f.outputs.map(o => blendLabel(o, src)));
        } }, 'Print labels'))),
    el('div', { class: 'run-stats' },
      cell('Batch date', b.batchDate || dash), cell('Operators', b.operators || dash), cell('Completed', b.completedAt ? fmtWhen(b.completedAt) : dash),
      cell('Source totes', b.inputCount ? fmt(b.inputCount) : dash), cell('Feedstock weight', b.inputCount ? fmt(b.inputKg, 1) + ' kg' : dash),
      cell('Dilution water', opt(b.waterAddedL, 0, 'L')),
      cell('Final solids', opt(b.finalSolidsPct, 2, '%')), cell('pH', b.measuredPh != null ? fmt(b.measuredPh, 1) + (b.targetPh != null ? ' (target ' + fmt(b.targetPh, 1) + ')' : '') : dash),
      cell('Citric acid', opt(b.citricKg, 2, 'kg')),
      cell('Fine-grind IBCs', b.outputCount ? fmt(b.outputCount) : dash), cell('Volume packed', b.packedL != null ? fmt(b.packedL, 0) + ' L' : dash),
      cell('Stored at', b.location || dash),
      cell('Output lots', lots, 'rs-wide')));
}

async function openPreprocBatch(id, section) {
  let B = await api('GET', '/preproc/' + id);
  if (B.status !== 'completed' && !(await presenceEnter('batch:' + id, 'batch ' + B.batchLot))) return;
  const v = el('div', {});            // the batch window's body (a wide window, like a production run's Process log)
  if (B.status === 'completed') {
    modal('Batch record — ' + B.batchLot, v, async () => { render(); }, 'Done', { wide: true, closeX: true, onClose: () => render() });
    return drawPreprocCompleted(v, B);
  }
  // Footer buttons call these once the sections below exist: "Save & close" saves every section; "Complete batch" saves then completes.
  let saveAllFn = async () => { throw new Error('Still loading — try again in a moment.'); }, completeFn = saveAllFn;
  modal('Pre-Processing batch — ' + B.batchLot, v, () => completeFn(), 'Complete batch',
    { wide: true, closeX: true, onClose: () => render(), extraLabel: 'Save & close', onExtra: async () => { await saveAllFn(); render(); }, viewable: true });
  if (!mayChange()) v.append(viewOnlyBanner('This batch is still in progress.'));

  const problemsHost = el('div', {});
  const drawProblems = () => {
    problemsHost.innerHTML = '';
    if (B.problems && B.problems.length)
      problemsHost.append(el('div', { class: 'help', style: 'margin:8px 0' }, el('b', {}, 'Still required to complete: '), B.problems.join(' · ')));
  };
  const apply = r => { B = r; drawProblems(); refreshAll(); };
  const put = async fields => apply(await api('PUT', '/preproc/' + id, fields));

  /* 1. Initiation */
  const dateInp = el('input', { type: 'date', value: B.batchDate || todayStr() });
  const ops = buildOperatorsSelect(B.operators || '');
  const notesInp = el('textarea', { rows: '2', placeholder: 'Notes' }, B.notes || '');
  const sInit = preSection('Initiation', [
    el('div', { class: 'form-row' }, field(reqLabel('Batch date'), dateInp), field(reqLabel('Operators'), ops.el)),
    field('Notes', notesInp)],
    () => put({ batchDate: dateInp.value, operators: ops.value || null, notes: notesInp.value }));

  /* 2. Feedstock pick list + characterization */
  const pickHost = el('div', {}), pickedHost = el('div', {}), pickSummary = el('div', { class: 'summary-line' });
  let pickTotes = [];
  const pf = { q: '', species: '', site: '' };
  const qInp = el('input', { placeholder: 'Search lot / year / site / location…' });
  const spSel = el('select', {}, el('option', { value: '' }, 'All species'),
    ...(State.ref.species || []).filter(s => s.code !== 'MIX').map(s => el('option', { value: s.code }, s.common || s.name)));
  const siteSel = el('select', {}, el('option', { value: '' }, 'All sites'),
    ...activeSites().map(s => el('option', { value: s.code }, s.name)));
  const picks = new Set();
  async function loadPickTotes() {
    if (!mayChange()) return;                       // KW-115: a reader sees the totes in the batch, not the ones that could be added
    const r = await api('GET', '/totes?status=in_stock');
    pickTotes = r.totes.filter(t => ['Coarse', 'Whole'].includes(t.grind || 'Coarse') && t.status === 'in_stock');
    drawPick();
  }
  function drawPick() {
    const q = qInp.value.trim().toLowerCase();
    const rows = pickTotes.filter(t => (!spSel.value || t.species === spSel.value) && (!siteSel.value || t.site === siteSel.value) &&
      (!q || (t.lot + ' ' + yearSite(t) + ' ' + (t.location || '')).toLowerCase().includes(q)));
    [...picks].forEach(i => { if (!pickTotes.some(t => t.id === i)) picks.delete(i); });
    pickHost.innerHTML = '';
    const tb = el('tbody', {});
    if (!rows.length) tb.append(el('tr', {}, el('td', { colspan: 8, class: 'empty' }, 'No coarse or whole totes in stock match.')));
    rows.forEach(t => {
      const cb = el('input', { type: 'checkbox', onchange: () => { cb.checked ? picks.add(t.id) : picks.delete(t.id); addBtn.textContent = 'Add selected (' + picks.size + ')'; } });
      cb.checked = picks.has(t.id);
      tb.append(el('tr', {}, el('td', { class: 'checkcol' }, cb), el('td', { class: 'mono' }, t.lot), el('td', {}, yearSite(t)),
        el('td', {}, speciesName(t.species)), el('td', {}, t.harvestDate || '—'), el('td', { class: 'num' }, fmt(t.avgWeightKg, 1)),
        el('td', { class: 'num' }, t.ph != null ? fmt(t.ph, 2) : '—'), el('td', {}, t.location || '—')));
    });
    pickHost.append(el('div', { class: 'tablewrap', style: 'max-height:260px;overflow:auto' }, el('table', {},
      el('thead', {}, el('tr', {}, el('th', { class: 'checkcol' }, ''), ...['Lot', 'Site', 'Species', 'Harvest date'].map(h => el('th', {}, h)),
        el('th', { class: 'num' }, 'Avg harvest kg'), el('th', { class: 'num' }, 'pH'), el('th', {}, 'Location'))), tb)));
  }
  [qInp, spSel, siteSel].forEach(c => c.addEventListener(c === qInp ? 'input' : 'change', drawPick));
  const addBtn = el('button', { type: 'button', onclick: async () => {
    if (!picks.size) return toast('Select at least one tote.', true);
    try { apply(await api('POST', '/preproc/' + id + '/inputs', { toteIds: [...picks] })); picks.clear(); addBtn.textContent = 'Add selected (0)'; await loadPickTotes(); drawPicked(); }
    catch (e) { toast(e.message, true); }
  } }, 'Add selected (0)');
  const charCache = {}, pickInputs = {};
  async function drawPicked() {
    pickedHost.innerHTML = '';
    Object.keys(pickInputs).forEach(k => delete pickInputs[k]);
    const kg = B.inputs.reduce((a, i) => a + (i.weightKg || 0), 0);
    pickSummary.innerHTML = '';
    pickSummary.append(sl('Totes', B.inputs.length), sl('Input', fmt(kg, 1) + ' kg'), sl('Volume', fmt(B.inputs.reduce((a, i) => a + (i.volumeL || 0), 0), 0) + ' L'));
    if (!B.inputs.length) { pickedHost.append(el('div', { class: 'help' }, mayChange() ? 'Add totes from the pick list above.' : 'No totes in this batch yet.')); return; }
    for (const i of B.inputs) {
      if (!(i.toteLotId in charCache)) {
        const r = await api('GET', '/totes/' + i.toteLotId + '/ph').catch(() => null);
        charCache[i.toteLotId] = r && r.latestCharacterization;
      }
      const wInp = preNumInput(i.weightKg, 1, 'kg');
      wInp.addEventListener('change', async () => { try { apply(await api('PUT', '/preproc/' + id + '/inputs/' + i.toteLotId, { weightKg: preNumOf(wInp) })); updatePickSummary(); } catch (e) { toast(e.message, true); } });
      const vInp = preNumInput(i.volumeL, 1, 'L');
      pickInputs[i.toteLotId] = { wInp, vInp };
      vInp.addEventListener('change', async () => { try { apply(await api('PUT', '/preproc/' + id + '/inputs/' + i.toteLotId, { volumeL: preNumOf(vInp) })); updatePickSummary(); } catch (e) { toast(e.message, true); } });
      const rm = el('button', { type: 'button', class: 'secondary', onclick: async () => {
        apply(await api('DELETE', '/preproc/' + id + '/inputs/' + i.toteLotId)); await loadPickTotes(); drawPicked();
      } }, 'Remove from batch');
      const card = buildFeedstockCard({
        label: 'Characterize — ' + i.lot, initial: charCache[i.toteLotId], mode: 'draft',
        omit: ['loadedAt', 'weightKg', 'volumeL', 'densityKgL'],
        onChange: vals => { charCache[i.toteLotId] = vals; },
        onSave: async vals => {
          charCache[i.toteLotId] = vals;
          const r = await api('POST', '/totes/' + i.toteLotId + '/characterize', vals);
          if (r.rejected) {
            apply(await api('DELETE', '/preproc/' + id + '/inputs/' + i.toteLotId));
            toast(i.lot + ' rejected — put on hold and removed from this batch.');
            await loadPickTotes(); drawPicked();
          }
        },
        uploadPhoto: async (slot, file, b64) => (await api('POST', '/totes/' + i.toteLotId + '/photo',
          { slot, filename: file.name, contentType: file.type || 'image/jpeg', dataB64: b64 })).attachmentId,
        photoUrl: attId => toteAttDownloadUrl(i.toteLotId, attId, false)
      });
      pickedHost.append(el('div', { class: 'card', style: 'margin:8px 0;padding:10px' },
        el('div', { style: 'display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap' },
          el('div', {}, el('b', { class: 'mono' }, i.lot), el('div', { class: 'help' }, yearSite(i) + ' · ' + speciesName(i.species) + ' · avg ' + fmt(i.avgWeightKg, 1) + ' kg')),
          field(reqLabel('Weight tote (kg)'), wInp), field('Volume tote (L)', vInp), mayChange() && rm), card));
    }
  }
  const updatePickSummary = () => {
    const kg = B.inputs.reduce((a, i) => a + (i.weightKg || 0), 0), vol = B.inputs.reduce((a, i) => a + (i.volumeL || 0), 0);
    pickSummary.innerHTML = ''; pickSummary.append(sl('Totes', B.inputs.length), sl('Input', fmt(kg, 1) + ' kg'), sl('Volume', fmt(vol, 0) + ' L'));
  };
  const sPick = preSection('Feedstock pick list', [
    ...(mayChange() ? [el('div', { class: 'help', style: 'margin-bottom:6px' }, 'Only coarse or whole totes in stock (not on hold) are offered. Pulled totes are locked to this batch until it is completed or discarded.'),
    el('div', { class: 'form-row' }, field('Search', qInp), field('Species', spSel), field('Site', siteSel)),
    pickHost, el('div', { style: 'margin:8px 0' }, addBtn)] : []),
    pickSummary, pickedHost],
    async () => {
      // weight / volume save as you tab out of each box; this writes every pulled tote's current values in one go
      for (const [tid, c] of Object.entries(pickInputs))
        apply(await api('PUT', '/preproc/' + id + '/inputs/' + tid, { weightKg: preNumOf(c.wInp), volumeL: preNumOf(c.vInp) }));
      updatePickSummary();
    });

  /* 3. Blend: solids loading (all fields optional; estimated weight = the pulled totes' weights) */
  const startInp = preNumInput(B.startSolidsPct, 2, '%'), targetInp = preNumInput(B.targetSolidsPct, 2, '%');
  const waterInp = preNumInput(B.waterAddedL, 1, 'L'), volInp = preNumInput(B.blendVolumeL, 1, 'Measured from level sensor');
  const shredKgT = el('span', { class: 'help' }), recWaterT = el('span', { class: 'help' }), expVolT = el('span', { class: 'help' }), finalT = el('span', { class: 'help' }),
    finalEstT = el('span', { class: 'help' });
  // total volume of the pulled totes (needs every tote's volume); expected blend volume = that + the dilution water
  const toteVolume = () => (B.inputs.length && B.inputs.every(i => i.volumeL != null)) ? B.inputs.reduce((a, i) => a + i.volumeL, 0) : null;
  const shreddedKg = () => B.inputKg > 0 ? B.inputKg : null;
  const finalSolids = () => {
    const sh = shreddedKg(), st = preNumOf(startInp), w = preNumOf(waterInp);
    return (sh > 0 && st > 0 && w != null) ? st * sh / (sh + w) : null;
  };
  // Final % solids estimated from the ACTUALS: the measured final blend volume less the water actually added is the product
  // volume; its mass follows the totes' density (estimated weight / tote volume, 1 kg/L if volumes are missing); solids are the
  // starting % of that mass, spread over (product mass + water).
  const finalSolidsEst = () => {
    const sh = shreddedKg(), st = preNumOf(startInp), w = preNumOf(waterInp), V = preNumOf(volInp), tv = toteVolume();
    if (!(sh > 0 && st > 0 && w != null && V > 0) || V - w <= 0) return null;
    const mp = (V - w) * (tv > 0 ? sh / tv : 1);
    return st * mp / (mp + w);
  };
  function calcBlend() {
    const c = preprocPlanCalc(shreddedKg(), preNumOf(startInp), preNumOf(targetInp));
    preTile(shredKgT, shreddedKg() != null ? fmt(shreddedKg(), 1) + ' kg' : null);
    preTile(recWaterT, c ? fmt(c.waterL, 0) + ' L' : null);
    const water = preNumOf(waterInp) != null ? preNumOf(waterInp) : (c ? c.waterL : null), tv = toteVolume();
    preTile(expVolT, (tv != null && water != null) ? fmt(tv + water, 0) + ' L' : null);
    const f = finalSolids(); preTile(finalT, f != null ? fmt(f, 2) + ' %' : null);
    const fe = finalSolidsEst(); preTile(finalEstT, fe != null ? fmt(fe, 2) + ' %' : null);
    return c;
  }
  [startInp, targetInp, waterInp, volInp].forEach(i => i.addEventListener('input', calcBlend));
  const sBlend = preSection('Blend — solids loading', [
    el('div', { class: 'help', style: 'margin-bottom:6px' }, 'Estimated weight is the total weight of the totes in the pick list. Recommended water = estimated kg × (starting % ÷ target % − 1), taking 1 kg of water = 1 L. Expected blend volume = total tote volume + dilution water (the amount added, or the recommended amount until it is entered). Final % solids = starting % × estimated kg ÷ (estimated kg + water added).'),
    el('div', { class: 'form-row' }, field('Starting % solids', startInp), field('Target % solids', targetInp)),
    preResult('Estimated weight', shredKgT), preResult('Recommended dilution water', recWaterT), preResult('Expected blend volume', expVolT),
    el('div', { class: 'form-row', style: 'margin-top:8px' }, field('Dilution water added (L)', waterInp), field('Blend volume (L)', volInp)),
    preResult('Final % solids (calculated)', finalT),
    preResult('Final % solids (estimated from actuals)', finalEstT),
    el('div', { class: 'help' }, 'Estimated from actuals = starting % × product mass ÷ (product mass + water added), where product volume = final blend volume − water actually added, and its mass uses the totes’ weight ÷ volume.')],
    async () => {
      const c = calcBlend(), f = finalSolids();
      await put({ startSolidsPct: preNumOf(startInp), targetSolidsPct: preNumOf(targetInp), recommendedWaterL: c ? Math.round(c.waterL * 10) / 10 : null,
        waterAddedL: preNumOf(waterInp), blendVolumeL: preNumOf(volInp), finalSolidsPct: f != null ? Math.round(f * 100) / 100 : null });
    });

  /* 4. pH balancing */
  const phInp = preNumInput(B.measuredPh, 1, 'pH'), tphInp = preNumInput(B.targetPh, 1, 'pH'), citricInp = preNumInput(B.citricKg, 2, 'kg');
  const reagentWatch = buildReagentWatch(null, { 'Citric Acid': B.citricItemId });
  reagentWatch.load();
  citricInp.addEventListener('input', () => reagentWatch.setUsage('Citric Acid', 'batch', preNumOf(citricInp)));
  reagentWatch.setUsage('Citric Acid', 'batch', preNumOf(citricInp));
  const sPh = preSection('pH balancing', [
    el('div', { class: 'form-row' }, field(reqLabel('Measured pH (final)'), phInp), field(reqLabel('Target pH'), tphInp)),
    el('div', { class: 'form-row' }, field('Citric acid item (inventory)', reagentWatch.itemSelect('Citric Acid')),
      field(reqLabel('Citric acid added (kg)'), el('div', {}, citricInp, reagentWatch.noteEl('Citric Acid')))),
    el('div', { class: 'help' }, 'Citric acid is deducted from Inventory Items when the batch is completed.')],
    () => put({ measuredPh: preNumOf(phInp), targetPh: preNumOf(tphInp), citricKg: preNumOf(citricInp), citricItemId: reagentWatch.itemId('Citric Acid') }));

  /* 5. Pack-out into IBCs */
  const containers = (await api('GET', '/consumables')).consumables.filter(c => c.isContainer);
  const locSel = el('select', {}, el('option', { value: '' }, 'Select…'), ...(State.ref.locations || []).map(l => el('option', { value: l }, l)));
  locSel.value = B.location || '';
  const packRows = el('tbody', {}), packTotals = el('div', {});
  const packedT = el('span', { class: 'help' }), ibcT = el('span', { class: 'help' });
  const rowCtl = [];
  function addPackRow(r) {
    r = r || { container: '', qty: null, litresEach: null };
    const sel = el('select', {}, el('option', { value: '' }, 'Select…'), ...containers.map(c => el('option', { value: c.name }, c.name + ' (' + fmt(c.onHand, 0) + ' on hand)')));
    sel.value = containerDisplay(r.container) || '';
    const qty = preNumInput(r.qty, 0, 'IBCs'), fill = preNumInput(r.litresEach, 1, 'L each');
    sel.addEventListener('change', () => { const c = containers.find(x => x.name === sel.value); if (c && c.litresEach && !fill.value) fill.value = formatQcValue(c.litresEach, 1); calcPack(); });
    [qty, fill].forEach(i => i.addEventListener('input', calcPack));
    const ctl = { sel, qty, fill };
    const tr = el('tr', {}, el('td', {}, sel), el('td', {}, qty), el('td', {}, fill),
      el('td', {}, el('button', { type: 'button', class: 'secondary', onclick: () => { rowCtl.splice(rowCtl.indexOf(ctl), 1); tr.remove(); calcPack(); } }, '✕')));
    rowCtl.push(ctl); packRows.append(tr);
  }
  function calcPack() {
    const n = rowCtl.reduce((a, c) => a + (preNumOf(c.qty) || 0), 0);
    const l = rowCtl.reduce((a, c) => a + (preNumOf(c.qty) || 0) * (preNumOf(c.fill) || 0), 0);
    preTile(ibcT, n ? String(n) : null); preTile(packedT, l ? fmt(l, 0) + ' L' : null);
  }
  (B.packaging.length ? B.packaging : [null]).forEach(addPackRow);
  const sPack = preSection('Pack-out into IBCs', [
    el('div', { class: 'help', style: 'margin-bottom:6px' }, 'Pulled coarse or whole totes are shredded to a fine grind, and each output IBC becomes its own fine-grind lot (' + B.batchLot + '-01, -02 …) in Feedstock Inventory. Empty IBCs are deducted from Inventory Items when the batch is completed; the source totes’ emptied IBCs return to the Used IBC pool.'),
    field(reqLabel('Output location'), locSel),
    el('div', { class: 'tablewrap' }, el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, 'Empty IBC used'), el('th', {}, 'Qty'), el('th', {}, 'Fill each (L)'), el('th', {}, ''))), packRows)),
    mayChange() && el('div', { style: 'margin:6px 0' }, el('button', { type: 'button', class: 'secondary', onclick: () => addPackRow() }, '+ Add row')),
    preResult('IBCs produced', ibcT), preResult('Total packed', packedT)],
    async () => {
      await api('PUT', '/preproc/' + id + '/packaging', { rows: rowCtl.map(c => ({ container: c.sel.value, qty: preNumOf(c.qty), litresEach: preNumOf(c.fill) })) });
      await put({ location: locSel.value || null });
    });

  const sections = [sInit, sPick, sBlend, sPh, sPack];
  saveAllFn = async () => {
    for (const sec of sections) if (sec.save && !(await sec.save())) throw new Error('A section could not be saved — see the message under its Save button.');
  };
  completeFn = async () => {
    await saveAllFn();
    const done = await api('POST', '/preproc/' + id + '/complete');
    State.ref = await api('GET', '/refdata');
    toast('Batch ' + done.batchLot + ' completed — ' + done.outputCount + ' fine-grind IBC lot(s) added to Feedstock Inventory.');
    render();
  };
  function refreshAll() { updatePickSummary(); calcBlend(); calcPack(); }
  ['initiation', 'pick', 'blend', 'ph', 'pack'].forEach((k, i) => { sections[i].box.dataset.sec = k; });
  v.append(...sections.map(s => s.box), problemsHost);
  drawProblems(); refreshAll(); await loadPickTotes(); await drawPicked();
  if (section) { const t = v.querySelector('[data-sec="' + section + '"]'); if (t) t.scrollIntoView({ block: 'start' }); }
}

function drawPreprocCompleted(v, B) {
  const sources = B.inputs.map(i => i.lot);
  v.append(el('div', { class: 'summary-line' }, sl('Status', 'Completed'), sl('Date', B.batchDate || '—'), sl('Operators', B.operators || '—'),
    sl('Completed', B.completedAt ? fmtWhen(B.completedAt) + (B.completedBy ? ' by ' + B.completedBy : '') : '—')));
  const opt = (x, d, u) => x != null ? fmt(x, d) + u : '—';
  v.append(el('div', { class: 'summary-line' }, sl('Estimated weight', opt(B.shreddedKg, 1, ' kg')), sl('Start solids', opt(B.startSolidsPct, 2, ' %')),
    sl('Target solids', opt(B.targetSolidsPct, 2, ' %')), sl('Water added', opt(B.waterAddedL, 0, ' L')), sl('Blend volume', opt(B.blendVolumeL, 0, ' L')),
    sl('Final solids (calc.)', opt(B.finalSolidsPct, 2, ' %')), sl('pH', fmt(B.measuredPh, 1) + ' (target ' + fmt(B.targetPh, 1) + ')'), sl('Citric acid', fmt(B.citricKg, 2) + ' kg')));
  v.append(el('h3', {}, 'Source totes (coarse or whole)'),
    table(['Lot', 'Site', 'Species', 'Harvest date', 'Weight tote (kg)', 'Volume tote (L)'],
      B.inputs.map(i => [mono(i.lot), yearSite(i), speciesName(i.species), i.harvestDate || '—', fmt(i.weightKg, 1), i.volumeL != null ? fmt(i.volumeL, 0) : '—']), [false, false, false, false, true, true]));
  v.append(el('div', { class: 'page-head', style: 'margin-top:14px' }, el('h3', {}, 'Fine-grind output IBCs'),
    el('div', { class: 'actions' }, el('button', { onclick: () => printLabels(B.outputs.map(o => blendLabel(o, sources))) }, '🖨 Print all labels'))));
  v.append(table(['Lot', 'Volume (L)', 'Weight (kg)', '% solids', 'pH', 'Location', 'Status', ''],
    B.outputs.map(o => [mono(o.lot), fmt(o.volumeL, 0), fmt(o.avgWeightKg, 1), o.solidsPct != null ? fmt(o.solidsPct, 2) : '—', fmt(o.ph, 1), o.location || '—',
      badge(o.status, statusLabel(o.status)), rowActions([['Label', () => printLabels([blendLabel(o, sources)])]])]),
    [false, true, true, true, true, false, false, false]));
}

async function showPreprocTrace(t) {
  const r = await api('GET', '/totes/' + t.id + '/trace');
  if (!r.role) { toast(t.lot + ' has no pre-processing history.'); return; }
  const b = r.batch;
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Lot', t.lot), sl('Batch', b.batchLot), sl('Batch date', b.batchDate || '—'), sl('Status', b.status)),
    el('div', { class: 'help', style: 'margin:6px 0' }, r.role === 'output'
      ? t.lot + ' is a fine-grind blend made in batch ' + b.batchLot + ' from these source totes:'
      : t.lot + ' was shredded in batch ' + b.batchLot + ' and now lives in these fine-grind lots:'),
    el('div', {}, el('b', {}, 'Source totes')),
    table(['Lot', 'Site', 'Species', 'Harvest date', 'Weight (kg)'], b.inputs.map(i => [mono(i.lot), yearSite(i), speciesName(i.species), i.harvestDate || '—', fmt(i.weightKg, 1)]), [false, false, false, false, true]),
    el('div', { style: 'margin-top:8px' }, el('b', {}, 'Fine-grind lots')),
    table(['Lot', 'Volume (L)', 'Location', 'Status'], b.outputs.map(o => [mono(o.lot), fmt(o.volumeL, 0), o.location || '—', badge(o.status, statusLabel(o.status))]), [false, true, false, false]));
  modal('Traceability — ' + t.lot, body, async () => {}, 'Close', { noCancel: true, wide: true });
}

/* label data builders */
// Fine-grind blend (output of a Pre-Processing batch): its own label, with the batch and the source lots.
function blendLabel(t, sources) {
  const src = sources || t.sourceLots || [];
  return { kind: 'Fine-Grind Blend', lot: t.lot, barcode: t.lot, meta: [
    ['Grind', 'Fine'], ['Batch', t.batchLot || (t.lot || '').replace(/-\d+$/, '')],
    ['Source', src.length ? (src.length <= 3 ? src.join(', ') : src.length + ' lots') : '—'],
    ['Solids', t.solidsPct != null ? fmt(t.solidsPct, 1) + ' %' : '—'], ['pH', t.ph ?? '—'],
    ['Volume', t.volumeL != null ? fmt(t.volumeL, 0) + ' L' : '—'], ['Date', t.receivedDate || '—'], ['Loc', t.location || '—']] };
}
function toteLabel(t) {
  if (t.grind === 'Fine') return blendLabel(t);
  return { kind: 'Stabilized Tote', lot: t.lot, barcode: t.lot, meta: [
    ['Species', speciesName(t.species)], ['Site', t.site], ['Avg wt', fmt(t.avgWeightKg, 1) + ' kg'],
    ['pH', t.ph ?? '—'], ['Harvest date', t.harvestDate || '—'], ['Loc', t.location || '—']] };
}
function fgLabel(f, run) {
  return { kind: 'Finished Good — LKE', lot: f.lot, barcode: f.lot, meta: [
    ['Product', fgSkuText(f)], ['Pack', f.packageSize], ['Units', fmt(f.qty)],
    ['TDS', f.tds != null ? fmt(f.tds, 2) + '%' : '—'], ['pH', f.ph != null ? fmt(f.ph, 2) : '—'], ['Produced', f.producedDate || (run && run.runDate) || '—']] };
}
/* ---------------- Sample labels (50 mL falcon tube) ---------------- */
// A deliberately plain label: lot number, "sample point - description", collection date. No barcode, no logo.
// Sized 63.5 x 25.4 mm (2.5 x 1 in): it wraps about two thirds of a 50 mL conical tube; three across fit a Letter or A4 page.
const SAMPLE_LABEL_CSS = `
  .sample-label{box-sizing:border-box;width:63.5mm;height:25.4mm;padding:2mm 3mm;display:flex;flex-direction:column;justify-content:center;gap:1.2mm;
    font-family:Arial,Helvetica,sans-serif;color:#000;overflow:hidden;break-inside:avoid;border:.2mm dashed #999;background:#fff}
  .sample-label .sl-lot{font-weight:700;font-size:11.5pt;line-height:1.1;white-space:nowrap}
  .sample-label .sl-point{font-weight:600;font-size:8.5pt;line-height:1.15;max-height:2.3em;overflow:hidden}
  .sample-label .sl-when{font-size:8.5pt;line-height:1.1;white-space:nowrap}`;
const escHtml = x => String(x == null ? '' : x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Print a window we just wrote with document.write: the app's Content-Security-Policy forbids inline script, so the opener asks for the print.
function printWhenReady(w) {
  const go = () => { try { w.focus(); w.print(); } catch (e) { /* the window was closed */ } };
  if (w.document.readyState === 'complete') setTimeout(go, 200); else w.addEventListener('load', () => setTimeout(go, 200));
}
function sampleLabelHtml(lb) {
  return '<div class="sample-label"><div class="sl-lot">' + escHtml(lb.lot) + '</div><div class="sl-point">' + escHtml(lb.point) + '</div><div class="sl-when">' + escHtml(lb.when) + '</div></div>';
}
function printSampleLabels(labels) {
  const w = window.open('', '_blank');
  if (!w) return toast('Allow pop-ups to print labels.', true);
  w.document.write('<!doctype html><html><head><title>Sample labels</title><style>@page{size:auto;margin:8mm}body{margin:0}'
    + '.sheet{display:grid;grid-template-columns:repeat(3,63.5mm);justify-content:start}' + SAMPLE_LABEL_CSS + '</style></head><body><div class="sheet">'
    + labels.map(sampleLabelHtml).join('') + '</div></body></html>');
  w.document.close();
  printWhenReady(w);
}
async function openSampleLabels(run) {
  const { lot, lotSimplified, points } = await api('GET', '/production/' + run.id + '/sample-labels');
  if (!points.length) return toast('No sample points are logged for this run yet — add them in the Process log (Sample Point boxes).', true);
  if (!document.getElementById('sampleLabelCss')) document.head.append(el('style', { id: 'sampleLabelCss' }, SAMPLE_LABEL_CSS));
  const when = x => (x ? String(x).replace('T', ' ').replace('Z', '').slice(0, 16) : '—');
  // One table row per sample point. Per row: the name printed on line 2, the label type (Detailed / Simplified), whether its labels are numbered
  // from 1, and how many labels to print (default = the point's sample count; more repeats the numbers, for spares).
  //   Detailed   : line 1 = the production run (PR-…-053),  line 2 = name - description,  line 3 = date and time
  //   Simplified : line 1 = "Lot-" + the run's last 3 digits (Lot-053), line 2 unchanged, line 3 = date only
  // Printing (or Save labels) also stores these settings on the sample point, so each sample's Sample ID Detailed / Simplified follows in every
  // table (catalogues, cart, requisitions).
  const rows = points.map(pt => {
    const on = el('input', { type: 'checkbox' }); on.checked = true;
    const type = selectFrom('', [['detailed', 'Detailed'], ['simplified', 'Simplified']]); type.value = pt.labelType; type.style.width = 'auto';
    const numbered = el('input', { type: 'checkbox', title: 'Number this point’s labels 1, 2, 3 …' }); numbered.checked = pt.numbered;
    const copies = el('input', { type: 'number', min: '1', max: '50', value: String(pt.qty), style: 'width:70px' });
    const name = el('input', { value: pt.labelName, maxlength: '60', placeholder: pt.defaultLabelName,
      title: 'The name printed on the label. Clear it to use the default (' + pt.defaultLabelName + ').' });
    return { pt, on, type, numbered, copies, name };
  });
  const remember = el('input', { type: 'checkbox' });
  const nameOf = r => r.name.value.trim() || r.pt.defaultLabelName;
  const labelsOf = r => {
    const c = Math.max(0, parseInt(r.copies.value, 10) || 0), simple = r.type.value === 'simplified';
    return Array.from({ length: c }, (_x, i) => ({ lot: (simple ? lotSimplified : lot) + (r.numbered.checked ? '-' + ((i % r.pt.qty) + 1) : ''),
      point: nameOf(r) + ' - ' + r.pt.description, when: simple ? when(r.pt.collectedAt).slice(0, 10) : when(r.pt.collectedAt) }));
  };
  const buildLabels = () => rows.flatMap(r => (r.on.checked ? labelsOf(r) : []));
  const preview = el('div', { style: 'display:flex;gap:10px;flex-wrap:wrap;margin-top:8px' });
  const totalNote = el('b', {});
  function sync() {
    preview.innerHTML = '';
    rows.filter(r => r.on.checked && labelsOf(r).length).forEach(r => { const d = el('div', {}); d.innerHTML = sampleLabelHtml(labelsOf(r)[0]); preview.append(d.firstChild); });
    if (!preview.children.length) preview.append(el('div', { class: 'help' }, 'No sample points ticked.'));
    const n = buildLabels().length;
    totalNote.textContent = n + ' label' + (n === 1 ? '' : 's') + ' will print';
  }
  rows.forEach(r => ['change', 'input'].forEach(ev => [r.on, r.type, r.numbered, r.copies, r.name].forEach(c => c.addEventListener(ev, sync))));
  const allCb = el('input', { type: 'checkbox', onchange: () => { rows.forEach(r => { r.on.checked = allCb.checked; }); sync(); } }); allCb.checked = true;
  const tbl = el('div', { class: 'tablewrap' }, el('table', {}, el('thead', {}, el('tr', {}, el('th', { class: 'checkcol' }, allCb),
    ...['Sample point', 'Name on label', 'Label', 'Number', 'Description', 'Collected', 'Labels'].map(h => el('th', {}, h)))),
    el('tbody', {}, ...rows.map(r => el('tr', {}, el('td', { class: 'checkcol' }, r.on), el('td', {}, r.pt.stageLabel, r.pt.lockedCount ? el('div', { class: 'help', title: 'These samples are already on a lab requisition, so their IDs are locked: changes here only affect the labels you print and the samples not yet sent.' },
        '🔒 ' + r.pt.lockedCount + ' on a requisition') : null), el('td', {}, r.name), el('td', {}, r.type),
      el('td', { class: 'checkcol' }, r.numbered), el('td', {}, r.pt.description + (r.pt.type ? ' · ' + r.pt.type : '')), el('td', {}, when(r.pt.collectedAt)), el('td', {}, r.copies))))));
  sync();
  const option = (cb, title, hint) => {
    const row = el('label', { class: 'perm-item' + (cb.checked ? ' on' : '') }, cb, el('span', { class: 'perm-text' }, el('b', {}, title), el('small', {}, hint)));
    cb.addEventListener('change', () => row.classList.toggle('on', cb.checked));
    return row;
  };
  const section = (title, ...kids) => el('div', { class: 'perm-box' }, el('div', { class: 'perm-title' }, title), ...kids);
  async function saveSettings() {
    if (!mayChange()) return;                       // KW-115: the labels print with what is chosen here; the settings kept on the run stay as they are
    await api('PUT', '/production/' + run.id + '/sample-label-settings', { points: rows.map(r => ({ id: r.pt.id, labelType: r.type.value, numbered: r.numbered.checked, labelName: nameOf(r) })) });
    if (remember.checked) {
      const names = {};
      rows.forEach(r => { if (!(r.pt.stage in names)) names[r.pt.stage] = r.name.value.trim(); });
      await api('PUT', '/sample-label-names', { names });
    }
  }
  const body = el('div', {}, el('div', { class: 'summary-line' }, sl('Run', lot), sl('Sample points', String(points.length))),
    section('Sample points', tbl,
      el('div', { class: 'help', style: 'margin-top:6px' }, el('b', {}, 'Detailed'), ' = run number, name, date and time · ', el('b', {}, 'Simplified'), ' = “' + lotSimplified + '”, name, date only. ',
        'Tick “Number” to count a point’s labels from 1 (' + lot + '-1, ' + lotSimplified + '-1 …). Change “Labels” for spares. Saving the labels updates each sample’s Sample ID Detailed / Simplified in the catalogues — except samples already on a requisition (🔒), whose IDs are locked.')),
    mayChange() && section('Options', el('div', { class: 'perm-list' },
      option(remember, 'Save these names as the default', 'Use the names above on every run from now on (the Packaging point is “Finished Product” by default).'))),
    section('Preview', el('div', { class: 'help' }, 'The first label of each sample point · ', totalNote, ' · 63.5 × 25.4 mm (2.5 × 1 in), sized to wrap a 50 mL falcon tube.'), preview));
  modal('Print sample labels — ' + lot, body, async () => {
    const out = buildLabels();
    if (!out.length) throw new Error('Tick at least one sample point with one or more labels.');
    await saveSettings();
    printSampleLabels(out);
  }, 'Print labels', { wide: true, extraLabel: mayChange() ? 'Save labels' : null, onExtra: async () => { await saveSettings(); toast('Sample label settings saved'); render(); } });
}

function printLabels(labels) {
  const w = window.open('', '_blank');
  if (!w) return toast('Allow pop-ups to print labels.', true);
  const css = `body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;margin:12px;}
  .labels-sheet{display:grid;grid-template-columns:repeat(2,1fr);gap:8px;}
  .kelp-label{border:1px solid #000;border-radius:6px;padding:10px 12px;display:flex;flex-direction:column;gap:4px;break-inside:avoid;}
  .ll-top{display:flex;justify-content:space-between;align-items:baseline;}
  .ll-co{font-weight:700;font-size:12px;letter-spacing:.5px;}
  .ll-kind{font-size:10px;color:#333;text-transform:uppercase;letter-spacing:1px;}
  .ll-lot{font-family:ui-monospace,Menlo,Consolas,monospace;font-weight:700;font-size:15px;}
  .ll-meta{font-size:11px;display:flex;gap:12px;flex-wrap:wrap;}
  .kelp-label svg{width:100%;height:46px;} .ll-human{text-align:center;font-family:ui-monospace,monospace;font-size:11px;letter-spacing:1px;}`;
  const logo = location.origin + '/logo.png';
  const html = labels.map(lb => `<div class="kelp-label">
    <div class="ll-top"><span class="ll-co"><img src="${logo}" alt="" style="height:16px;width:auto;margin-right:5px;vertical-align:middle">CASCADIA SEAWEED</span><span class="ll-kind">${escHtml(lb.kind)}</span></div>
    <div class="ll-lot">${escHtml(lb.lot)}</div>
    <div class="ll-meta">${lb.meta.map(([k, v]) => `<span><b>${escHtml(k)}:</b> ${escHtml(v)}</span>`).join('')}</div>
    ${code128SVG(lb.barcode)}<div class="ll-human">${escHtml(lb.barcode)}</div></div>`).join('');
  w.document.write(`<!doctype html><html><head><title>KelpWorks labels</title><style>${css}</style></head><body><div class="labels-sheet">${html}</div></body></html>`);
  w.document.close();
  printWhenReady(w);
}

/* ---------------- shared UI bits ---------------- */
function table(headers, rows, numCols = [], rowClick = null) {
  const colClass = i => numCols[i] === 'center' ? 'ctr' : numCols[i] ? 'num' : '';
  const thead = el('thead', {}, el('tr', {}, ...headers.map((h, i) => el('th', { class: colClass(i) }, h))));
  const tb = el('tbody', {});
  if (!rows.length) tb.append(el('tr', {}, el('td', { colspan: headers.length, class: 'empty' }, 'Nothing here yet.')));
  rows.forEach((r, ri) => {
    // a row of the form { group: node } is a full-width group heading (not a data row; it isn't clickable)
    // (or { groupCells: [...] }: a group heading that also carries column titles, one cell per column)
    if (r && !Array.isArray(r) && r.group != null) { tb.append(el('tr', { class: 'group-row' }, el('td', { colspan: headers.length }, r.group))); return; }
    if (r && !Array.isArray(r) && r.groupCells) { tb.append(el('tr', { class: 'group-row' }, ...r.groupCells.map((c, i) => el('td', { class: colClass(i) }, c || '')))); return; }
    const cells = r.map((c, i) => el('td', { class: colClass(i) }, c == null ? '—' : (c.nodeType ? c : String(c))));
    tb.append(el('tr', rowClick ? { class: 'clickable', onclick: () => rowClick(ri) } : {}, ...cells));
  });
  return el('div', { class: 'tablewrap' }, el('table', {}, thead, tb));
}
// KW-97: a table whose text cells wrap inside the window (long analyte names, laboratory / report numbers) instead of making the table wider than it and pushing the last columns out of sight.
// `nameCol` / `labCol` get a sensible minimum width; the columns in `keep` (short values, badges) stay on one line. Group-heading rows are left alone.
function wrapTextTable(wrap, nameCol, labCol, keep) {
  wrap.classList.add('wrap-text');
  wrap.querySelectorAll('tbody tr:not(.group-row)').forEach(tr => {
    if (tr.children[nameCol]) tr.children[nameCol].classList.add('name-col');
    if (tr.children[labCol]) tr.children[labCol].classList.add('lab-col');
    (keep || []).forEach(i => tr.children[i] && tr.children[i].classList.add('keep'));
  });
  wrap.querySelectorAll('thead th').forEach((th, i) => { if ((keep || []).includes(i)) th.classList.add('keep'); });
  return wrap;
}
function mono(s) { return el('span', { class: 'mono' }, s); }
function badge(cls, txt) { return el('span', { class: 'badge ' + cls }, txt); }
function num(s) { return el('span', { class: 'num' }, s); }
// One "Actions" button for a table row; the menu lists the same [label, handler, 'danger'?] items as rowActions, the red ones last. It is drawn on <body> at a fixed place (like the column filters), so a
// scrolling table cannot cut it off; it closes on a choice, a press elsewhere, Escape, a scroll or a resize. One menu is open at a time.
let rowMenuOpen = null;
function closeRowMenu(refocus) {
  if (!rowMenuOpen) return;
  const { panel, btn, off } = rowMenuOpen;
  rowMenuOpen = null; panel.remove(); off(); btn.setAttribute('aria-expanded', 'false');
  if (refocus) btn.focus({ preventScroll: true });
}
function rowMenu(name, items) {
  const all = items.filter(Boolean), list = [...all.filter(i => i[2] !== 'danger'), ...all.filter(i => i[2] === 'danger')];
  const btn = el('button', { type: 'button', class: 'secondary row-menu-btn', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': 'Actions for ' + name, onclick: e => {
    e.stopPropagation();
    if (rowMenuOpen && rowMenuOpen.btn === btn) { closeRowMenu(); return; }
    closeRowMenu();
    const panel = el('div', { class: 'ms-panel row-menu', role: 'menu', 'aria-label': 'Actions for ' + name }, ...list.map(([label, fn, cls], i) => el('button', { type: 'button', role: 'menuitem',
      class: 'more-item' + (cls === 'danger' ? ' danger-item' + (i && list[i - 1][2] !== 'danger' ? ' first' : '') : ''), onclick: ev => { ev.stopPropagation(); closeRowMenu(); return fn(ev); } }, label)));
    document.body.append(panel);
    const r = btn.getBoundingClientRect(), h = panel.offsetHeight, w = panel.offsetWidth;
    panel.style.left = Math.max(4, Math.min(r.right - w, innerWidth - w - 4)) + 'px';
    panel.style.top = (r.bottom + 2 + h > innerHeight ? Math.max(4, r.top - h - 2) : r.bottom + 2) + 'px';
    const outside = ev => { if (!panel.contains(ev.target) && !btn.contains(ev.target)) closeRowMenu(); };
    const moved = ev => { if (!panel.contains(ev.target)) closeRowMenu(); };
    const key = ev => {
      if (ev.key === 'Escape') { ev.stopPropagation(); closeRowMenu(true); return; }
      if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
      ev.preventDefault();
      const bs = [...panel.children], at = bs.indexOf(document.activeElement);
      bs[(at + (ev.key === 'ArrowDown' ? 1 : -1) + bs.length) % bs.length].focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', outside, true); document.addEventListener('keydown', key, true);
    window.addEventListener('scroll', moved, true); window.addEventListener('resize', moved);
    rowMenuOpen = { panel, btn, off: () => {
      document.removeEventListener('pointerdown', outside, true); document.removeEventListener('keydown', key, true);
      window.removeEventListener('scroll', moved, true); window.removeEventListener('resize', moved);
    } };
    btn.setAttribute('aria-expanded', 'true');
    panel.firstChild.focus({ preventScroll: true });
  } }, 'Actions ▾');
  return btn;
}
function rowActions(items) {
  return el('span', { class: 'row-actions' }, ...items.filter(Boolean).map(([label, fn, cls]) => el('button', {
    class: (cls || 'secondary') + ' ',
    // Stops a row-action button from also firing the row's own onclick (e.g.
    // a table's rowClick, used elsewhere to open a row's history) when both
    // are present on the same row.
    onclick: e => { e.stopPropagation(); return fn(e); }
  }, label)));
}
function field(label, control) { return el('div', { class: 'field' }, label ? el('label', {}, label) : null, control); }
function selectFrom(label, opts, onchange, id) {
  const s = el('select', id ? { id } : {}, ...opts.map(([v, t]) => el('option', { value: v }, t)));
  if (onchange) s.addEventListener('change', onchange);
  return s;
}
function editableSelect(opts, id) {
  // free-text input with known options offered via a datalist
  const list = 'dl_' + id;
  const inp = el('input', { id, list, placeholder: 'type or pick…' });
  const dl = el('datalist', { id: list }, ...opts.map(([v]) => el('option', { value: v })));
  return el('span', { style: 'display:block' }, inp, dl);
}

/* ---------------- Modal ---------------- */
function modal(title, body, onSubmit, submitLabel = 'Save', opts = {}) {
  if (opts.viewable && !mayChange()) {         // KW-115: the same window to read: every control locked, only Close
    title = String(title).replace(/^(Edit|Correct) (\S)/, (_m, _w, c) => c.toUpperCase());
    onSubmit = async () => {}; submitLabel = 'Close';
    opts = Object.assign({}, opts, { noCancel: true, closeX: undefined, extraLabel: null, onClose: null });
    lockLogBody(body);
  }
  const errBox = el('div', { class: 'error' });
  const submitBtn = el('button', {}, submitLabel);
  const actions = el('div', { class: 'modal-actions' });
  if (!opts.noCancel) actions.append(el('button', { class: 'secondary', onclick: close }, 'Cancel'));
  // Optional secondary action (e.g. "Save & close") that runs its own handler
  // and closes the modal on success, same as submit but without finalizing.
  let extraBtn = null;
  if (opts.extraLabel && opts.onExtra) {
    extraBtn = el('button', { class: 'secondary', onclick: runExtra }, opts.extraLabel);
    actions.append(extraBtn);
  }
  actions.append(submitBtn);
  const sopSpot = opts.sopSpot || (SOP_WINDOW_SPOTS.find(([p]) => String(title).startsWith(p)) || [])[1];
  // KW-105: every window has an X in its top right corner (not the one that must be answered: the forced first password, `noBackdropClose`). It does what the window's own dismiss button does: Cancel where there is one,
  // otherwise the window's Close / Done button (which may refresh the page behind it). A window opened above another closes alone; a click on the dark background still does nothing.
  const showX = opts.closeX !== false && !opts.noBackdropClose;
  const dismiss = () => { if (opts.noCancel && !opts.closeX) { submitBtn.click(); return; } close(); if (opts.onClose) opts.onClose(); };
  const card = el('div', { class: 'modal' + (opts.wide ? ' wide' : '') + (opts.xwide ? ' xwide' : ''), ...(sopSpot ? { 'data-sop-spot': sopSpot } : {}) },
    showX ? el('button', { type: 'button', class: 'modal-close-x', 'aria-label': 'Close', title: 'Close', onclick: dismiss }, '×') : null,
    el('h3', {}, title), body, errBox, actions);
  // Backdrop clicks do NOT close the dialog — only Cancel or completing the
  // action does, so a stray click off the popup can't discard your input.
  const bg = el('div', { class: 'modal-bg', ...(opts.above ? { style: 'z-index:70' } : {}) }, card);          // opts.above: a dialog opened from the KW-81 side panel stays in front of it
  function close() { bg.remove(); }
  async function runExtra() {
    errBox.textContent = ''; submitBtn.disabled = true; extraBtn.disabled = true;
    try { await opts.onExtra(); close(); }
    catch (e) { errBox.textContent = e.message; submitBtn.disabled = false; extraBtn.disabled = false; }
  }
  submitBtn.addEventListener('click', async () => {
    errBox.textContent = ''; submitBtn.disabled = true; if (extraBtn) extraBtn.disabled = true;
    try { await onSubmit(); close(); }
    catch (e) { errBox.textContent = e.message; submitBtn.disabled = false; if (extraBtn) extraBtn.disabled = false; }
  });
  $('#modalRoot').append(bg);
}
/* ---------------- Shared table / chooser behaviour (KW-105) ---------------- */
// A "Columns" chooser (<details class="col-menu">) closes on a press anywhere outside it (mouse or touch) and on Escape; a press on its own summary still toggles it and a tick inside it still works.
document.addEventListener('pointerdown', e => { document.querySelectorAll('details.col-menu[open]').forEach(d => { if (!d.contains(e.target)) d.open = false; }); }, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape') document.querySelectorAll('details.col-menu[open]').forEach(d => { d.open = false; }); }, true);

// The horizontal scroll bar of a wide table sits at the bottom of the SCREEN, not at the foot of the table (which can be far below the fold). Every `.tablewrap` gets a twin bar (`.tablewrap-sbar`, a sibling
// right after it) that is `position: sticky; bottom: 0`: it floats at the bottom of the screen (or of the window, inside a dialog) while the table's own foot is out of sight and sits directly under the table
// when that is on screen. The table's own bar is hidden (`.has-sbar`), the two scroll positions are kept the same, and the twin is hidden while nothing overflows. Tables are redrawn all the time, so a
// MutationObserver (coalesced into one frame, so there is no flash of the native bar) attaches the twin to new tables and removes the ones whose table is gone. A table whose parent is a flex / grid
// container is left alone (an extra child would change that layout): it keeps its own bar.
const SBAR = { pending: false, ro: window.ResizeObserver ? new ResizeObserver(entries => entries.forEach(en => { const w = en.target._sbarWrap || en.target; sbarSync(w); })) : null };
function sbarSync(wrap) {
  const bar = wrap._sbar; if (!bar) return;
  const over = wrap.scrollWidth > wrap.clientWidth + 1;
  bar.style.display = over ? '' : 'none';
  if (!over) return;
  bar.firstChild.style.width = wrap.scrollWidth + 'px';
  bar.style.width = wrap.clientWidth + 'px';          // the same scroll range as the table (a vertical bar of the table is not part of it)
  if (Math.abs(bar.scrollLeft - wrap.scrollLeft) > 1) bar.scrollLeft = wrap.scrollLeft;
}
function sbarEnsure(wrap) {
  const parentDisplay = wrap.parentElement ? getComputedStyle(wrap.parentElement).display : '';
  if (/flex|grid/.test(parentDisplay)) return;
  if (!wrap._sbarInit) {
    wrap._sbarInit = true; wrap._sbarWrap = wrap; wrap.classList.add('has-sbar');
    wrap.addEventListener('scroll', () => { const b = wrap._sbar; if (b && Math.abs(b.scrollLeft - wrap.scrollLeft) > 1) b.scrollLeft = wrap.scrollLeft; }, { passive: true });
    if (SBAR.ro) { SBAR.ro.observe(wrap); if (wrap.firstElementChild) { wrap.firstElementChild._sbarWrap = wrap; SBAR.ro.observe(wrap.firstElementChild); } }
  }
  if (!wrap._sbar || wrap.nextElementSibling !== wrap._sbar) {
    if (wrap._sbar) wrap._sbar.remove();
    const bar = el('div', { class: 'tablewrap-sbar', 'aria-hidden': 'true' }, el('div', { class: 'tablewrap-sbar-in' }));
    bar._wrap = wrap;
    bar.addEventListener('scroll', () => { if (Math.abs(wrap.scrollLeft - bar.scrollLeft) > 1) wrap.scrollLeft = bar.scrollLeft; }, { passive: true });
    wrap.after(bar); wrap._sbar = bar;
  }
  sbarSync(wrap);
}
function sbarSweep() {
  document.querySelectorAll('.tablewrap-sbar').forEach(bar => { if (!bar._wrap || !bar._wrap.isConnected || bar._wrap.nextElementSibling !== bar) bar.remove(); });
  document.querySelectorAll('.tablewrap').forEach(sbarEnsure);
}
new MutationObserver(() => { if (SBAR.pending) return; SBAR.pending = true; requestAnimationFrame(() => { SBAR.pending = false; sbarSweep(); }); }).observe(document.body, { childList: true, subtree: true });

function changePasswordModal(forced) {
  const body = el('div', {},
    forced ? el('div', { class: 'summary-line' }, 'For security, please set a new password before continuing.') : null,
    field('Current password', el('input', { type: 'password', id: 'pw_cur', autocomplete: 'current-password' })),
    el('div', { class: 'form-row' },
      field('New password', el('input', { type: 'password', id: 'pw_new', autocomplete: 'new-password' })),
      field('Confirm new password', el('input', { type: 'password', id: 'pw_conf', autocomplete: 'new-password' }))),
    el('div', { class: 'help' }, 'At least 8 characters.'));
  modal('Change password', body, async () => {
    const cur = body.querySelector('#pw_cur').value, nw = body.querySelector('#pw_new').value, cf = body.querySelector('#pw_conf').value;
    if (nw.length < 8) throw new Error('New password must be at least 8 characters.');
    if (nw !== cf) throw new Error('New passwords do not match.');
    const r = await api('POST', '/me/password', { currentPassword: cur, newPassword: nw });
    // changing the password ends every other session of this user; the reply carries this session's new token
    if (r.token) { State.token = r.token; localStorage.setItem(TOKEN_KEY, r.token); }
    State.user.mustChange = false;
    toast('Password updated');
    if (forced) await boot();
  }, forced ? 'Set password' : 'Update', forced ? { noCancel: true, noBackdropClose: true } : {});
}

/* ---------------- Admin ---------------- */
async function pageAdmin(v) {
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'Admin — Users'),
    el('div', { class: 'actions' },
      el('button', { class: 'secondary', onclick: openIntegrityCheck }, 'Data integrity check'),
      el('button', { class: 'secondary', onclick: downloadDbBackup }, '⬇ Download database backup'),
      el('button', { class: 'secondary', onclick: downloadFullBackup, title: 'The database plus every uploaded document, lab template and SOP: what a staging server restores' }, '⬇ Download full backup'),
      el('button', { onclick: addUser }, '+ Add user'))));
  if (State.env.restoreEnabled) v.append(restoreBox());
  const r = await api('GET', '/users');
  v.append(table(
    ['Name', 'Email', 'Role', 'Permissions', 'Status', 'Actions'],
    r.users.map(u => [
      u.name, mono(u.email),
      badge(u.role === 'admin' ? 'hold' : u.role === 'viewer' ? 'sold' : 'on_hand', u.role === 'admin' ? 'Admin' : u.role === 'viewer' ? 'View only' : 'User'),
      el('span', {}, u.isProductionManager ? badge('wip', 'Production Mgr') : null, ' ',
        u.isQualityManager ? badge('on_hand', 'Quality Mgr') : null, ' ',
        u.canAmendLog ? badge('hold', 'Log Amender') : null,
        !u.isProductionManager && !u.isQualityManager && !u.canAmendLog ? el('span', { class: 'muted' }, '—') : null),
      u.active ? badge('on_hand', u.mustChange ? 'Must reset' : 'Active') : badge('disposed', 'Inactive'),
      rowActions([
        ['Reset password', () => resetUserPassword(u)],
        ['Edit', () => editUser(u)],
        u.active ? ['Deactivate', () => setUserActive(u, false), 'danger'] : ['Activate', () => setUserActive(u, true)]
      ])
    ]), [false, false, false, false, false, false]));
  v.append(el('div', { class: 'help', style: 'margin-top:10px' },
    'New users and password resets require the person to set a new password on next sign-in. '
    + 'Permissions: only users flagged Production Manager / Quality Manager can sign product-release steps, and only users flagged Production Log Amender can amend a finalized production log (being an administrator does not grant any of them); changes to these flags are logged.'));

  await adminArchiveSection(v);

  await adminSopSection(v);
  await drawAdminLabs(v);
  await drawAdminRequisitionContact(v);
  await drawAdminCoaSpecs(v);
  await drawAdminDestinations(v);
  await drawAdminLossCauses(v);
  await drawAdminSampleContainers(v);
  await drawAdminLocations(v);
  await drawAdminFgReasons(v);
  await drawAdminGradeRules(v);
}
// KW-100: where product is sold, and whether heavy-metals results are needed before it ships there. A customer points at one (Customers > Edit); product that is only
// released for a shipment before the heavy-metals results only to a customer whose destination does not require them. Canada and Mexico start with heavy metals required; every change is logged.
async function drawAdminDestinations(v) {
  const { destinations } = await api('GET', '/destinations');
  State.ref.destinations = destinations;
  v.append(el('div', { class: 'page-head', style: 'margin-top:28px' }, el('h2', {}, 'Destinations'),
    el('div', { class: 'actions' }, el('button', { onclick: () => editDestination(null, () => render()) }, '+ Add destination'))));
  v.append(el('div', { class: 'help', style: 'margin:-6px 0 8px' }, 'Countries and states product is sold into. “Heavy-metals results required” means product for that destination cannot ship until the heavy-metals results are in and Quality has released the run. '
    + 'Untick it only where that is correct for that destination (releasing units for shipment also needs the setting “Release: allow units to be released for shipment…” on the Calculations page). A customer with no destination always needs the full release.'));
  const rows = destinations.map(d => [d.name, d.requiresMetals ? badge('hold', 'Heavy metals required') : badge('on_hand', 'Not required'), d.customers, d.active ? badge('on_hand', 'Active') : badge('disposed', 'Inactive'),
    rowActions([['Edit', () => editDestination(d, () => render())]])]);
  v.append(table(['Destination', 'Heavy-metals results', 'Customers', 'Status', ''], rows, [false, false, true, false, false]));
}
function editDestination(d, after) {
  const name = el('input', { value: d ? d.name : '', placeholder: 'e.g. Washington' });
  const req = el('input', { type: 'checkbox' }); req.checked = d ? d.requiresMetals : true;
  const act = el('input', { type: 'checkbox' }); act.checked = d ? d.active : true;
  const option = (cb, title, hint) => {
    const row = el('label', { class: 'perm-item' + (cb.checked ? ' on' : '') }, cb, el('span', { class: 'perm-text' }, el('b', {}, title), el('small', {}, hint)));
    cb.addEventListener('change', () => row.classList.toggle('on', cb.checked));
    return row;
  };
  const histBox = el('details', { class: 'accordion' }, el('summary', {}, 'Change history'), el('div', { class: 'accordion-body' }, 'Loading…'));
  histBox.addEventListener('toggle', async () => {
    if (!histBox.open || histBox.dataset.loaded || !d) return;
    histBox.dataset.loaded = '1';
    const h = (await api('GET', '/destinations/' + d.id + '/log')).log;
    const hb = histBox.querySelector('.accordion-body'); hb.innerHTML = '';
    hb.append(h.length ? table(['When', 'Who', 'Field', 'From', 'To'], h.map(e => [fmtWhen(e.at), e.by || '—', e.field, e.old ?? '—', e.new ?? '—'])) : el('div', { class: 'help' }, 'No changes recorded yet.'));
  });
  modal(d ? 'Edit destination — ' + d.name : 'Add destination', el('div', {}, field('Name', name),
    el('div', { class: 'perm-list' },
      option(req, 'Heavy-metals results required before shipping', 'Ticked (the safe default): product ships here only after the heavy-metals results are in and Quality has released the run. Untick only where that is correct for this destination.'),
      d ? option(act, 'In use', 'Untick to stop offering it for customers. Units cannot be released for a shipment to a customer whose destination is not in use.') : null),
    d ? histBox : null),
    async () => {
      if (!name.value.trim()) throw new Error('Name is required.');
      if (d) await api('PUT', '/destinations/' + d.id, { name: name.value, requiresMetals: req.checked, active: act.checked });
      else await api('POST', '/destinations', { name: name.value, requiresMetals: req.checked });
      State.ref = await api('GET', '/refdata'); toast('Saved'); after();
    }, 'Save');
}
/* ---------------- Certificate of Analysis: lab results ---------------- */
const COA_BADGE = { pass: ['on_hand', 'PASS'], fail: ['low', 'FAIL'], review: ['pending_release', 'REVIEW'], not_evaluated: ['pending_release', 'N/E'] };
function coaStatusBadge(row) {
  return COA_BADGE[row.status] ? badge(...COA_BADGE[row.status]) : badge('sold', row.required ? 'PENDING' : 'Not tested');
}
function labBadge(l) {
  if (!l) return '—';
  if (l.missingRequired.length) return badge('low', 'Micro results missing');
  if (l.failed.length) return badge('low', 'Outside spec');
  if (l.review.length) return badge('pending_release', 'Review');
  return badge('on_hand', 'Complete');
}
function labSummaryText(l) {
  return 'Required (microbial) ' + l.requiredReceived + '/' + l.requiredTotal + ' · Heavy metals ' + l.metalsReceived + '/' + l.metalsTotal
    + (l.additionalCount ? ' · ' + l.additionalCount + ' additional' : '') + (l.review.length ? ' · ' + l.review.length + ' to review' : '');
}
async function openLabResults(run) {
  const body = el('div', {});
  let changed = false;
  async function draw() {
    const d = await api('GET', '/production/' + run.id + '/lab-results');
    const s = d.coa.summary;
    body.innerHTML = '';
    // the action bar is part of every redraw (a save or void redraws the window, so it must come back each time)
    body.append(el('div', { style: 'margin-bottom:8px;display:flex;gap:8px;flex-wrap:wrap' },
      State.user.isQualityManager ? el('button', { type: 'button', onclick: () => addLabReport(run, d, async () => { changed = true; await draw(); }) }, '+ Add lab report')
        : el('span', { class: 'help', style: 'align-self:center' }, 'Only a Quality Manager can enter or void lab results.'),
      el('button', { type: 'button', class: 'secondary', onclick: () => window.open(coaPdfUrl(run.id, false), '_blank') }, 'View Certificate of Analysis'),
      el('button', { type: 'button', class: 'secondary', onclick: () => openAttachments(run) }, '📎 Documents')));
    body.append(el('div', { class: 'summary-line' }, sl('Run', run.processingLot), sl('Required', s.requiredReceived + ' of ' + s.requiredTotal),
      sl('Heavy metals', s.metalsReceived + ' of ' + s.metalsTotal), sl('Outside spec', s.failed.length ? s.failed.join(', ') : 'none')));
    body.append(siteMetalsRunBox(d.siteMetals, d.metalsNotice));                   // KW-117
    if (State.user.isQualityManager && s.metalsReceived) body.append(el('div', { style: 'margin:6px 0' }, el('button', { type: 'button', class: 'secondary', onclick: async () => {
      try { if (State.user.isQualityManager) await siteMetalsFromRun(run.id, async () => { changed = true; await draw(); }); } catch (e) { toast(e.message, true); }
    } }, 'Use these metals as the site record…')));
    if (s.missingRequired.length) body.append(el('div', { class: 'help', style: 'color:var(--danger);font-weight:600' },
      'Quality cannot release this run until these results are on file: ' + s.missingRequired.join(', ') + '.'));
    if (d.coa.rows.some(x => x.group === 'metals' && x.status === 'not_evaluated')) body.append(el('div', { class: 'help' },
      'Heavy-metal results are listed but not judged: the product application rate has not been set. An administrator sets it (with the application periods) on the Calculations page.'));
    else if (s.applicationRate && s.metalsReceived) body.append(el('div', { class: 'help' },
      'Metal loading (kg/ha) = result (mg/kg) × application rate (' + s.applicationRate + ' kg/ha) × application periods (' + s.applicationPeriods + ') ÷ 1,000,000.'));
    const rows = [];
    for (const [g, gname] of [['physical', 'Physical & chemical'], ['metals', 'Heavy metals'], ['microbial', 'Microbiological']]) {
      const grp = d.coa.rows.filter(x => x.group === g);
      if (!grp.length) continue;
      // the Loading (kg/ha) title sits in the Heavy metals heading row: only the metals have a loading
      rows.push(g === 'metals' ? { groupCells: [el('b', {}, gname), '', '', el('b', {}, 'Loading (kg/ha)'), '', ''] } : { group: el('b', {}, gname) });
      grp.forEach(x => rows.push([el('span', {}, x.name + (x.required ? ' *' : ''), x.listed ? null : el('span', { class: 'muted', style: 'font-size:11px', title: 'Shown here only; not printed on the Certificate of Analysis' }, '  · not on certificate')), x.specText, x.resultText || '—', g === 'metals' ? (x.loadingText || '—') : '',
        x.result ? [x.result.labName, x.result.reportNumber].filter(Boolean).join(' · ') : (x.source || '—'), coaStatusBadge(x)]));
    }
    if (d.coa.additional.length) {
      rows.push({ group: el('b', {}, 'Additional analyses') });
      d.coa.additional.forEach(x => rows.push([x.analyte, '—', x.resultText + (x.unit ? ' ' + x.unit : ''), '', [x.labName, x.reportNumber].filter(Boolean).join(' · '), '—']));
    }
    body.append(wrapTextTable(table(['Test', 'Specification', 'Result', '', 'Laboratory / report', 'Status'], rows, [false, false, false, 'center', false, false]), 0, 4, [2, 3, 5]));
    body.append(el('div', { class: 'help' }, '* required before Quality can release the lot. TDS and pH come from the Packaging QC check in the production log.'));
    const hist = d.results;
    body.append(el('details', { class: 'accordion', style: 'margin-top:10px' }, el('summary', {}, 'Entry history (' + hist.length + ')'),
      el('div', { class: 'accordion-body' }, hist.length ? wrapTextTable(table(['Entered', 'Test', 'Result', 'Report', 'By', ''],
        hist.map(x => [fmtWhen(x.enteredAt), x.analyte, x.voidedAt ? el('s', {}, x.resultText) : x.resultText,
          [x.labName, x.reportNumber, x.reportDate].filter(Boolean).join(' · '),
          x.enteredBy || '—', x.voidedAt ? el('span', { class: 'help' }, 'Voided by ' + (x.voidedBy || '—') + ': ' + (x.voidReason || ''))
            : (State.user.isQualityManager ? rowActions([['Void', () => voidLabResult(x)]]) : '')]), [false, false, false, false, false, false]), 1, 3, [0, 2, 4])
        : el('div', { class: 'help' }, 'Nothing entered yet.'))));
  }
  function voidLabResult(x) {
    const reason = el('input', { placeholder: 'Why is this result being voided?' });
    modal('Void ' + x.analyte + ' result', el('div', {}, el('div', { class: 'help' }, x.resultText + ' · ' + (x.reportNumber || '')), field('Reason', reason),
      el('div', { class: 'help' }, 'A voided result stays in the history and the audit trail; enter the corrected result as a new entry.')),
      async () => { await api('POST', '/production/' + run.id + '/lab-results/' + x.id + '/void', { reason: reason.value }); changed = true; await draw(); toast('Result voided'); }, 'Void result');
  }
  await draw();
  modal('Lab results — ' + run.processingLot, body, async () => { if (changed && State.tab === 'release') render(); }, 'Done', { noCancel: true, wide: true });
}
async function addLabReport(run, d, done) {
  const [{ labs }, { attachments }] = await Promise.all([api('GET', '/labs'), api('GET', '/production/' + run.id + '/attachments')]);
  const labSel = selectFrom('', [['', '— pick the laboratory —'], ...labs.filter(l => l.active).map(l => [String(l.id), l.name]), ['other', 'Other…']]);
  const labOther = el('input', { placeholder: 'Laboratory name', class: 'stack-input', style: 'display:none' });                 // KW-97: on its own line under the select
  labSel.addEventListener('change', () => { labOther.style.display = labSel.value === 'other' ? 'block' : 'none'; });
  const rep = el('input', { placeholder: 'e.g. 26-AU-223.18A or VR26-05008.007' });
  const rdate = el('input', { type: 'date' });
  const sref = el('input', { placeholder: 'Lab’s own sample ID (optional)' });
  const attSel = selectFrom('', [['', '— none —'], ...attachments.map(a => [String(a.id), a.filename])]);
  const scanMsg = el('div', { class: 'help' });
  const pdfIn = el('input', { type: 'file', accept: '.pdf,application/pdf' });
  const specs = d.specs;
  const tbody = el('tbody', {});
  const lines = [];
  function addLine(code, value, extra) {
    const testSel = selectFrom('', [['', '— test —'], ...['microbial', 'metals', 'physical'].flatMap(g => specs.filter(x => x.group === g).map(x => [x.code, x.name])), ['__other', 'Other (additional analysis)…']]);
    const nameInp = el('textarea', { rows: '2', placeholder: 'Test name', class: 'stack-input', style: 'display:none;resize:vertical' });   // KW-97: two lines on their own row under the test select, so a long metal name shows in full (new lines are removed on save)
    const valInp = el('input', { placeholder: '<20, 100, Negative', style: 'width:120px' });
    const unitSel = el('select', { style: 'display:none;width:80px' }, ...d.metalUnits.map(u => el('option', { value: u }, u)));
    const unitTxt = el('span', { class: 'help' });
    const unitFree = el('input', { placeholder: 'unit', style: 'display:none;width:80px' });
    const methInp = el('input', { placeholder: 'method', style: 'width:110px' });
    const line = { testSel, nameInp, valInp, unitSel, unitFree, methInp };
    function sync() {
      const sp = specs.find(x => x.code === testSel.value);
      nameInp.style.display = testSel.value === '__other' ? 'block' : 'none';
      nameInp.title = nameInp.value;
      unitSel.style.display = sp && sp.basis === 'metal' ? '' : 'none';
      unitFree.style.display = testSel.value === '__other' ? '' : 'none';
      unitTxt.textContent = sp && sp.basis !== 'metal' ? sp.unit : '';
      if (sp && !methInp.value) methInp.value = sp.method || '';
      if (sp) methInp.placeholder = sp.method || 'method';
    }
    testSel.addEventListener('change', () => { methInp.value = ''; sync(); });
    nameInp.addEventListener('input', () => { nameInp.title = nameInp.value; });                                            // a very long name is still readable on hover
    if (code) testSel.value = code;
    if (value) valInp.value = value;
    if (extra && extra.other) { testSel.value = '__other'; nameInp.value = extra.other; unitFree.value = extra.unit || ''; }
    sync();
    if (extra && extra.method) methInp.value = extra.method;
    if (extra && extra.unit && [...unitSel.options].some(o => o.value.toLowerCase() === extra.unit.toLowerCase())) {
      unitSel.value = [...unitSel.options].find(o => o.value.toLowerCase() === extra.unit.toLowerCase()).value;
    }
    lines.push(line);
    const tr = el('tr', {}, el('td', {}, testSel, nameInp), el('td', {}, valInp), el('td', {}, unitSel, unitTxt, unitFree), el('td', {}, methInp),
      el('td', {}, el('button', { type: 'button', class: 'secondary', onclick: () => { lines.splice(lines.indexOf(line), 1); tr.remove(); } }, '×')));
    tbody.append(tr);
  }
  // Read the chosen PDF and fill the form from it (header fields only where still empty; the result rows are replaced).
  async function scanReport(attId) {
    scanMsg.style.color = ''; scanMsg.textContent = 'Reading the report…';
    try {
      const r = await api('POST', '/production/' + run.id + '/lab-results/scan', { attachmentId: Number(attId) });
      const lab = labs.find(l => r.lab && l.name.toLowerCase().replace(/\s/g, '').includes(r.lab.toLowerCase().replace(/\s/g, '')));
      if (!labSel.value) {
        if (lab) labSel.value = String(lab.id);
        else if (r.lab) { labSel.value = 'other'; labOther.value = r.lab; }
        labSel.dispatchEvent(new Event('change'));
      }
      if (!rep.value && r.reportNumber) rep.value = r.reportNumber;
      if (!rdate.value && r.reportDate) rdate.value = r.reportDate;
      if (!sref.value && r.sampleRef) sref.value = r.sampleRef;
      lines.length = 0; tbody.innerHTML = '';
      r.rows.forEach(x => x.specCode && specs.some(sp => sp.code === x.specCode)
        ? addLine(x.specCode, x.value, { unit: x.unit, method: x.method })
        : addLine(null, x.value, { other: x.analyte || x.specCode, unit: x.unit, method: x.method }));
      scanMsg.textContent = 'Read ' + r.rows.length + ' result' + (r.rows.length === 1 ? '' : 's') + ' from the report'
        + (r.warnings.length ? ' — ' + r.warnings.join(' ') : '') + '. Check every value against the report before saving.';
    } catch (e) { scanMsg.style.color = 'var(--danger)'; scanMsg.textContent = e.message; }
  }
  attSel.addEventListener('change', () => { if (attSel.value) scanReport(attSel.value); });
  pdfIn.addEventListener('change', async () => {
    const f = pdfIn.files[0]; if (!f) return;
    scanMsg.style.color = ''; scanMsg.textContent = 'Uploading ' + f.name + '…';
    try {
      const resp = await uploadAtt(run.id, f);
      const a = resp.attachments.reduce((m, x) => (x.id > m.id ? x : m), resp.attachments[0]);
      attSel.append(el('option', { value: String(a.id) }, a.filename)); attSel.value = String(a.id);
      pdfIn.value = '';
      await scanReport(a.id);
    } catch (e) { scanMsg.style.color = 'var(--danger)'; scanMsg.textContent = e.message; }
  });
  function addPanel(codes) { codes.forEach(c => { if (specs.some(x => x.code === c) && !lines.some(l => l.testSel.value === c)) addLine(c); }); }
  const panelBar = el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:8px 0' },
    el('button', { type: 'button', class: 'secondary', onclick: () => addPanel(['apc', 'yeast', 'mold']) }, '+ APC / Yeast / Mold'),
    el('button', { type: 'button', class: 'secondary', onclick: () => addPanel(['fecal', 'salm']) }, '+ Fecal coliforms / Salmonella'),
    el('button', { type: 'button', class: 'secondary', onclick: () => addPanel(specs.filter(x => x.group === 'metals').map(x => x.code)) }, '+ Heavy-metals panel'),
    el('button', { type: 'button', class: 'secondary', onclick: () => addLine() }, '+ Other test'));
  const body = el('div', {},
    el('div', { class: 'sign-box' }, el('h4', {}, 'Lab report PDF'),
      el('div', { class: 'form-row' }, field('Upload the report', pdfIn), field('…or pick one already attached', attSel)),
      scanMsg, el('div', { class: 'help' }, 'The report is read automatically and the fields below are filled in — you review and correct them before saving.')),
    el('div', { class: 'form-row' }, field('Laboratory', el('div', {}, labSel, labOther)), field('Report number', rep), field('Report date', rdate)),
    el('div', { class: 'form-row' }, field('Lab sample ID', sref)),
    panelBar,
    el('div', { class: 'tablewrap' }, el('table', {}, el('thead', {}, el('tr', {}, ...['Test', 'Result', 'Unit', 'Method', ''].map(h => el('th', {}, h)))), tbody)),
    el('div', { class: 'help' }, 'Enter results exactly as the lab reports them: a number, a “<” value for below detection (e.g. <20), or Negative / Positive. Microbial results are per gram (Salmonella per 25 g). '
      + 'Other tests on the same form are additional analyses and appear on the certificate without a specification.'));
  // KW-117: the server asks for a reason when the report looks like another run's (dated before the run, or none of the run's sample IDs)
  const why = el('textarea', { rows: 2, placeholder: 'Why does this report belong to this run?' }), whyText = el('div', {});
  const whyBox = el('div', { class: 'sign-box', style: 'display:none;border-color:var(--danger)' }, el('h4', {}, '⚠ Does this report belong to this run?'), whyText, field(reqLabel('Reason to continue (recorded in the audit trail)'), why));
  body.append(whyBox);
  modal('Add lab report — ' + run.processingLot, body, async () => {
    const labName = labSel.value === 'other' ? labOther.value : '';
    const results = lines.filter(l => l.testSel.value).map(l => {
      const other = l.testSel.value === '__other';
      return { specCode: other ? null : l.testSel.value, analyte: other ? l.nameInp.value.replace(/\s*[\r\n]+\s*/g, ' ') : null, value: l.valInp.value,
        unit: other ? l.unitFree.value : (l.unitSel.style.display === 'none' ? null : l.unitSel.value), method: l.methInp.value };
    });
    try { await api('POST', '/production/' + run.id + '/lab-results', { labId: labSel.value && labSel.value !== 'other' ? Number(labSel.value) : null, labName,
      reportNumber: rep.value, reportDate: rdate.value, sampleRef: sref.value, attachmentId: attSel.value ? Number(attSel.value) : null, results, warningReason: why.value });
    } catch (e) {
      whyBox.style.display = e.warnings ? '' : 'none';
      if (!e.warnings) throw e;
      whyText.innerHTML = ''; e.warnings.forEach(w => whyText.append(el('div', {}, w + '.')));
      throw new Error('Not saved yet: check the warning above, then enter the reason to continue.');
    }
    toast('Lab results saved');
    await done();
  }, 'Save results', { wide: true });
  addPanel(['apc', 'yeast', 'mold']);
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    if (file.size > 25 * 1024 * 1024) return reject(new Error(file.name + ' exceeds the 25 MB limit'));
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('Could not read ' + file.name));
    reader.readAsDataURL(file);
  });
}
// Admin > SOPs: the same list as the Documents tab, with a reference key per SOP and the places where each SOP is linked.
async function adminSopSection(v) {
  const sr = await api('GET', '/sop-documents');
  v.append(el('div', { class: 'page-head', style: 'margin-top:28px' }, el('h2', {}, 'SOPs')));
  v.append(el('div', { class: 'help', style: 'margin:-8px 0 10px' },
    'The same list as the Documents tab: every SOP in the SharePoint folder appears here once it is accepted. Here you can give an SOP a reference key and choose where it is linked. '
    + 'Everything else follows SharePoint: an SOP’s name is the title in its file name, and its file, revisions and removal are controlled there (a file taken out of the Current folder shows here as Withdrawn).'));
  v.append(sopTable(sr.sops, { admin: true }));
  if ((sr.retired || []).length) v.append(el('details', { class: 'accordion', style: 'margin-top:14px' }, el('summary', {}, 'Retired SOPs (' + sr.retired.length + ')'), el('div', { class: 'accordion-body' },
    el('div', { class: 'help', style: 'margin:0 0 8px' }, 'Retired SOPs are out of use: they are not in the Documents list, the pickers or the production log. Their file and history are kept. Reinstate one to use it again (its places must be linked again).'),
    table(['SOP no.', 'Name', 'Retired', 'Reason', 'Replaced by', ''], sr.retired.map(s => [s.docNumber ? mono(s.docNumber) : '—', s.name,
      (s.retiredAt ? fmtWhen(s.retiredAt) : '—') + (s.retiredBy ? ' · ' + s.retiredBy : ''), s.retiredReason || '—', s.replacedByName || '—',
      rowActions([['History', () => showDocHistory('sop', s.id, s.name)], ['Reinstate', () => reinstateSop(s)]])]), [false, false, false, false, false, false]))));
  // The by-place table is kept minimized: each SOP's own "Link to…" window is the normal way to link it. Open this to link several places at once.
  // It is always closed when the page loads; it only stays open while you work in it (until the page is reloaded), so a bulk change does not fold it away.
  try { localStorage.removeItem('kelp.sopPlacesOpen'); } catch (e) { /* nothing saved */ }       // an earlier version remembered the open state in the browser
  const open = !!State.sopPlacesOpen;
  const placesBody = el('div', { class: 'accordion-body' });
  const places = el('details', { class: 'accordion', style: 'margin-top:22px' }, el('summary', {}, 'Where SOPs are linked (by place)'), placesBody);
  if (open) places.open = true;
  let drawn = false;
  const drawPlaces = () => {
    if (drawn) return;
    drawn = true;
    placesBody.append(el('div', { class: 'help', style: 'margin:0 0 10px' },
      'A link appears as a small “SOP” line at the top of that section, box or page, opening the SOP’s current file. Tick several places (or a whole group) and add an SOP to all of them at once, '
      + 'or use “Link to…” on an SOP above, or “Choose SOPs…” for one place.'));
    drawSopSpotsTable(placesBody);
  };
  places.addEventListener('toggle', () => {
    State.sopPlacesOpen = places.open;
    if (places.open) drawPlaces();
  });
  if (open) drawPlaces();
  v.append(places);
}
// ---- Places for SOP links: the filters and grouping shared by the "Link to…" window and the "Where SOPs are linked" table ----
const SOP_KIND_ORDER = ['Section', 'Page', 'View', 'Process Check', 'QC Check', 'Sample Point', 'Other box', 'Window'];
const SOP_KIND_PLURAL = { 'Section': 'Sections', 'Page': 'Pages', 'View': 'Views', 'Process Check': 'Process Checks', 'QC Check': 'QC Checks', 'Sample Point': 'Sample Points', 'Other box': 'Other boxes', 'Window': 'Windows' };
function loadPlaceView() {                                       // the user's own choices (area filter, grouping) are remembered in this browser
  const view = { areas: new Set(), groupBy: 'stage', search: '' };
  try {
    const x = JSON.parse(localStorage.getItem('kelp.sopPlaces') || 'null');
    if (x && Array.isArray(x.areas)) view.areas = new Set(x.areas);
    if (x && (x.groupBy === 'stage' || x.groupBy === 'kind')) view.groupBy = x.groupBy;
  } catch (e) { /* the choices simply start fresh */ }
  return view;
}
function savePlaceView(view) { try { localStorage.setItem('kelp.sopPlaces', JSON.stringify({ areas: [...view.areas], groupBy: view.groupBy })); } catch (e) { /* ignore */ } }
const placeStage = sp => sp.area === 'Production log' ? sp.stage : sp.area;
function sopPlaceControls(view, onChange, extra) {
  const areas = [...new Set((State.ref.sopSpots || []).map(x => x.area))];
  const search = el('input', { type: 'search', class: 'pick-search', placeholder: 'Search places, e.g. QC, homogenization, cart…', value: view.search });
  search.addEventListener('input', () => { view.search = search.value; onChange(); });
  const chips = el('div', { class: 'pick-chips' });
  function drawChips() {
    chips.innerHTML = '';
    const chip = (label, on, fn) => chips.append(el('button', { type: 'button', class: 'pick-chip' + (on ? ' on' : ''), onclick: fn }, label));
    chip('All', !view.areas.size, () => { view.areas.clear(); savePlaceView(view); drawChips(); onChange(); });
    areas.forEach(a => chip(a, view.areas.has(a), () => {
      if (view.areas.has(a)) view.areas.delete(a); else view.areas.add(a);
      if (view.areas.size === areas.length) view.areas.clear();
      savePlaceView(view); drawChips(); onChange();
    }));
  }
  drawChips();
  const group = selectFrom('', [['stage', 'Area and section'], ['kind', 'Type (section, QC check, …)']], () => { view.groupBy = group.value; savePlaceView(view); onChange(); });
  group.value = view.groupBy;
  return el('div', { class: 'pick-controls' }, search,
    el('div', { class: 'pick-line' }, el('span', { class: 'pick-label' }, 'Show'), chips),
    el('div', { class: 'pick-line' }, el('span', { class: 'pick-label' }, 'Group by'), group, extra || null));
}
// The places that pass the view's filters, in groups: by area and section (registry order) or by type (Section, Page, View, Process Check, QC Check, Sample Point, …).
function sopPlaceGroups(view) {
  const words = view.search.toLowerCase().split(/\s+/).filter(Boolean);
  const spots = (State.ref.sopSpots || []).filter(sp => (!view.areas.size || view.areas.has(sp.area))
    && words.every(w => (sp.area + ' ' + sp.stage + ' ' + sp.kind + ' ' + sp.label).toLowerCase().includes(w)));
  const groups = [], index = new Map();
  const add = (title, sp) => { if (!index.has(title)) { const g = { title, items: [] }; index.set(title, g); groups.push(g); } index.get(title).items.push(sp); };
  if (view.groupBy === 'kind') {
    spots.forEach(sp => add(SOP_KIND_PLURAL[sp.kind] || sp.kind, sp));
    const rank = g => { const i = SOP_KIND_ORDER.findIndex(k => (SOP_KIND_PLURAL[k] || k) === g.title); return i < 0 ? 99 : i; };
    groups.sort((a, b) => rank(a) - rank(b));
  } else spots.forEach(sp => add(sp.area === 'Production log' ? 'Production log › ' + sp.stage : sp.area, sp));
  return groups;
}
// What a place is called in a list: its name, and a small tag with the other half (the type when grouped by area, the area / section when grouped by type).
function sopPlaceCell(sp, groupBy) {
  return el('span', { class: 'pick-name' }, el('span', { class: 'pick-tag' + (groupBy === 'kind' ? ' wide' : '') }, groupBy === 'kind' ? placeStage(sp) : sp.kind), sp.label);
}
// A tidy ticklist of places for one SOP. get() returns every ticked place, also those the filters currently hide.
function sopPlacePicker(selected) {
  const view = loadPlaceView();
  const chosen = new Set(selected);
  let onlyTicked = false;
  const list = el('div', { class: 'pick-scroll' });
  const counter = el('div', { class: 'pick-counter' });
  const only = el('input', { type: 'checkbox' });
  only.addEventListener('change', () => { onlyTicked = only.checked; draw(); });
  function draw() {
    const top = list.scrollTop;
    list.innerHTML = '';
    let groups = sopPlaceGroups(view);
    if (onlyTicked) groups = groups.map(g => ({ title: g.title, items: g.items.filter(sp => chosen.has(sp.key)) })).filter(g => g.items.length);
    if (!groups.length) list.append(el('div', { class: 'pick-empty' }, onlyTicked ? 'Nothing ticked here yet.' : 'No places match. Clear the search or choose “All”.'));
    for (const g of groups) {
      const n = g.items.filter(sp => chosen.has(sp.key)).length;
      const all = el('input', { type: 'checkbox', title: 'Tick every place in this group' });
      all.checked = n === g.items.length; all.indeterminate = n > 0 && n < g.items.length;
      all.addEventListener('change', () => { g.items.forEach(sp => { if (all.checked) chosen.add(sp.key); else chosen.delete(sp.key); }); draw(); });
      list.append(el('div', { class: 'pick-group' },
        el('label', { class: 'pick-group-head' }, all, el('span', {}, g.title), el('span', { class: 'count' }, n + ' of ' + g.items.length)),
        ...g.items.map(sp => {
          const cb = el('input', { type: 'checkbox' });
          cb.checked = chosen.has(sp.key);
          cb.addEventListener('change', () => { if (cb.checked) chosen.add(sp.key); else chosen.delete(sp.key); draw(); });
          return el('label', { class: 'pick-row' + (cb.checked ? ' on' : '') }, cb, sopPlaceCell(sp, view.groupBy));
        })));
    }
    list.scrollTop = top;
    counter.textContent = chosen.size + ' place' + (chosen.size === 1 ? '' : 's') + ' ticked' + (chosen.size && view.areas.size ? ' (including any hidden by the filter)' : '');
  }
  draw();
  const controls = sopPlaceControls(view, draw, el('label', { class: 'pick-only' }, only, ' Only ticked'));
  return { node: el('div', {}, controls, list, counter), get: () => [...chosen] };
}

function drawSopSpotsTable(v) {
  const sops = new Map((State.ref.sops || []).map(x => [x.id, x]));
  const view = loadPlaceView();
  const selected = new Set();
  const bar = el('div', { class: 'bulkbar hidden' });
  const host = el('div', {});
  v.append(sopPlaceControls(view, () => draw()), bar, host);
  function updateBar() {
    bar.classList.toggle('hidden', !selected.size); bar.innerHTML = '';
    if (!selected.size) return;
    bar.append(el('span', {}, el('b', {}, selected.size), ' place' + (selected.size === 1 ? '' : 's') + ' selected'),
      el('button', { onclick: () => bulkSopLinks('add', [...selected]) }, 'Add an SOP to these places…'),
      el('button', { class: 'secondary', onclick: () => bulkSopLinks('remove', [...selected]) }, 'Remove an SOP from these places…'),
      el('button', { class: 'secondary', onclick: () => { selected.clear(); draw(); } }, 'Clear'));
  }
  function draw() {
    host.innerHTML = '';
    const rows = [];
    for (const g of sopPlaceGroups(view)) {
      const gcb = el('input', { type: 'checkbox', class: 'rowcheck', title: 'Select every place in this group' });
      gcb.checked = g.items.every(sp => selected.has(sp.key));
      gcb.addEventListener('change', () => { g.items.forEach(sp => { if (gcb.checked) selected.add(sp.key); else selected.delete(sp.key); }); draw(); });
      rows.push({ group: el('label', { style: 'display:flex;gap:10px;align-items:center;justify-content:flex-start;cursor:pointer;margin:0;text-align:left' }, gcb, el('b', {}, g.title)) });
      for (const sp of g.items) {
        const cb = el('input', { type: 'checkbox', class: 'rowcheck' });
        cb.checked = selected.has(sp.key);
        cb.addEventListener('change', () => { if (cb.checked) selected.add(sp.key); else selected.delete(sp.key); updateBar(); });
        const linked = ((State.ref.sopLinks || {})[sp.key] || []).map(id => sops.get(id)).filter(Boolean);
        rows.push([cb, sopPlaceCell(sp, view.groupBy), linked.length ? linked.map(x => (x.docNumber ? x.docNumber + ' ' : '') + x.name).join(', ') : el('span', { class: 'muted' }, '—'),
          rowActions([['Choose SOPs…', () => editSpotSops(sp)]])]);
      }
    }
    if (!rows.length) host.append(el('div', { class: 'empty card' }, 'No places match. Clear the search or choose “All”.'));
    else host.append(table(['', 'Place', 'SOPs linked', ''], rows, [false, false, false, false]));
    updateBar();
  }
  draw();
}
function bulkSopLinks(action, spots) {
  const list = (State.ref.sops || []).filter(x => action === 'add' ? true : spots.some(k => ((State.ref.sopLinks || {})[k] || []).includes(x.id)));
  if (!list.length) { toast(action === 'add' ? 'There are no SOPs yet.' : 'None of the selected places has an SOP linked.', true); return; }
  const sel = selectFrom('', list.map(x => [String(x.id), (x.docNumber ? x.docNumber + ' ' : '') + x.name]));
  const n = spots.length + ' place' + (spots.length === 1 ? '' : 's');
  modal(action === 'add' ? 'Add an SOP to ' + n : 'Remove an SOP from ' + n,
    el('div', {}, field('SOP', sel), el('div', { class: 'help' }, action === 'add' ? 'It is added to every selected place and stays linked where it already was.'
      : 'It is removed from every selected place; its other links stay.')),
    async () => { await api('POST', '/sop-links/bulk', { sopId: +sel.value, action, spots }); await sopChanged(action === 'add' ? 'SOP linked' : 'SOP unlinked'); }, action === 'add' ? 'Add' : 'Remove');
}
async function sopChanged(msg) {
  State.ref = await api('GET', '/refdata');
  toast(msg); render();
}
// An administrator takes an SOP out of use. Nothing is deleted: the file and the history stay on record.
function retireSop(s) {
  const reason = el('input', { placeholder: 'e.g. removed from the Current folder, no replacement' });
  modal('Retire ' + (s.docNumber ? s.docNumber + ' ' : '') + s.name, el('div', {},
    el('div', { class: 'help', style: 'margin-top:0' }, 'Retire an SOP that is no longer relevant. It leaves the Documents list, the pickers and every production-log link' + ((s.spots || []).length ? ' (it is linked at ' + s.spots.length + ' place' + (s.spots.length === 1 ? '' : 's') + ')' : '') + '. Its file and history are kept, and you can reinstate it later.'),
    field('Reason (required)', reason)),
    async () => { await api('POST', '/sop-documents/' + s.id + '/retire', { reason: reason.value }); await sopChanged('SOP retired'); }, 'Retire');
}
// For an SOP that has no number (loaded before the SharePoint sync): another SOP supersedes it, and takes over its places and reference key.
function replaceSop(s, all) {
  const others = (all || []).filter(x => x.id !== s.id);
  if (!others.length) { toast('There is no other SOP to replace it with.', true); return; }
  const sel = selectFrom('', others.map(x => [String(x.id), (x.docNumber ? x.docNumber + ' ' : '') + x.name]));
  const reason = el('input', { placeholder: 'e.g. entered as a new SOP by mistake' });
  modal('Replace ' + s.name, el('div', {},
    el('div', { class: 'help', style: 'margin-top:0' }, 'Use this when the SOP you want to keep was added as a new SOP instead of replacing this one. ' + ((s.spots || []).length ? 'Its ' + s.spots.length + ' place' + (s.spots.length === 1 ? '' : 's') + ' in the production log' : 'Its links') + (s.key ? ' and its reference key “' + s.key + '”' : '') + ' move to the SOP you choose, and this entry is retired (its file and history are kept).'),
    field('Replaced by', sel), field('Reason (required)', reason)),
    async () => { await api('POST', '/sop-documents/' + s.id + '/replace', { replacementId: +sel.value, reason: reason.value }); await sopChanged('SOP replaced'); }, 'Replace');
}
async function reinstateSop(s) {
  if (!confirm('Reinstate ' + s.name + '? It returns to the lists. Its places must be linked again.')) return;
  await api('POST', '/sop-documents/' + s.id + '/reinstate', {});
  await sopChanged('SOP reinstated');
}
function editSopKey(s) {
  const key = el('input', { value: s.key || '', placeholder: 'e.g. wet_solids_sop' });
  modal('Reference key — ' + s.name, el('div', {},
    field('Reference key (optional)', key),
    el('div', { class: 'help' }, 'A short code to identify this SOP (for example in reports or conversations). It can be changed or cleared. Where the SOP is linked is chosen with “Link to…”, not by the key.')),
    async () => { await api('PUT', '/sop-documents/' + s.id, { name: s.name, key: key.value.trim() }); await sopChanged('Reference key saved'); }, 'Save');
}
function editSopSpots(s) {
  const picker = sopPlacePicker(new Set(s.spots || []));
  modal('Link to… — ' + s.name, el('div', {},
    el('div', { class: 'help', style: 'margin-top:0' }, 'Tick every place where this SOP should appear as a link. Filter by area, group the list by section or by type, and use the box beside a group to tick all of it.'),
    picker.node),
    async () => { await api('PUT', '/sop-documents/' + s.id + '/links', { spots: picker.get() }); await sopChanged('Links saved'); }, 'Save', { wide: true });
}
function editSpotSops(sp) {
  const chosen = new Set(((State.ref.sopLinks || {})[sp.key]) || []);
  const rows = (State.ref.sops || []).map(x => {
    const cb = el('input', { type: 'checkbox' }); cb.checked = chosen.has(x.id);
    return { id: x.id, cb, row: el('label', { class: 'pick-row' }, cb, el('span', { class: 'pick-name' }, el('span', { class: 'pick-tag' }, x.docNumber || 'SOP'), x.name + (x.revision ? ' (rev ' + x.revision + ')' : ''))) };
  });
  modal('SOPs linked at — ' + placeStage(sp) + ': ' + sp.label, el('div', {},
    el('div', { class: 'help', style: 'margin-top:0' }, sp.kind + ' · ' + sp.area),
    rows.length ? el('div', { class: 'pick-scroll' }, el('div', { class: 'pick-group' }, ...rows.map(r => r.row))) : el('div', { class: 'help' }, 'There are no SOPs yet.')),
    async () => { await api('PUT', '/sop-links/' + sp.key, { sopIds: rows.filter(r => r.cb.checked).map(r => r.id) }); await sopChanged('Links saved'); }, 'Save');
}
async function showSopHistory(s) {
  const r = await api('GET', '/sop-documents/' + s.id + '/edits');
  const body = el('div', {},
    el('div', { class: 'summary-line' }, sl('Document', s.name)),
    !r.edits.length ? el('div', { class: 'help' }, 'No changes logged yet.') :
      el('div', { class: 'tablewrap', style: 'margin-top:6px' }, el('table', {},
        el('thead', {}, el('tr', {}, el('th', {}, 'When'), el('th', {}, 'Field'), el('th', {}, 'From'), el('th', {}, 'To'), el('th', {}, 'By'))),
        el('tbody', {}, ...r.edits.map(e => el('tr', {},
          el('td', { class: 'muted' }, fmtWhen(e.at)), el('td', {}, e.field),
          el('td', { class: 'muted' }, e.oldValue ?? '—'), el('td', {}, el('b', {}, e.newValue ?? '—')),
          el('td', {}, e.by || '—')))))));
  modal('Change history — ' + s.name, body, async () => {}, 'Close', { noCancel: true });
}
// Downloads a full, consistent snapshot of the live database (sqlite3's
// backup API server-side, not a raw file copy) straight to the browser —
// an off-server copy, since a backup sitting on the same disk as the
// original doesn't help if that disk is lost.
function downloadDbBackup() {
  const ts = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const url = '/api/admin/backup?token=' + encodeURIComponent(dlToken());
  const a = el('a', { href: url, download: 'kelpworks-backup-' + ts + '.db' });
  document.body.append(a); a.click(); a.remove();
  toast('Backup downloading…');
}
// The database AND every uploaded document / lab template / SOP as one .zip. This is the file a STAGING server restores; it holds password
// hashes and all business records, so keep it somewhere private and delete it when finished.
/* ---------------- Documents: SOPs and safety data sheets (SharePoint is the master) ---------------- */
// Quality keeps 03_SOPs/Current and 04_Safety-Data-Sheets/Current in SharePoint; the sync on the office PC reports those folders to KelpWorks, and every
// difference waits here for an administrator to accept or ignore. Everyone can read the lists and open the files.
const sdsReviewBadge = s => s.reviewStatus === 'overdue' ? badge('low', 'Overdue') : s.reviewStatus === 'soon' ? badge('hold', 'Review soon') : s.reviewStatus ? badge('ok', 'OK') : null;
function docDownloadUrl(kind, id) { return (kind === 'sop' ? '/api/sop-documents/' : '/api/sds-documents/') + id + '/download?token=' + encodeURIComponent(dlToken()); }
function docRevisionUrl(id) { return '/api/doc-revisions/' + id + '/download?dl=1&token=' + encodeURIComponent(dlToken()); }
function inboxFileUrl(id) { return '/api/library/inbox/' + id + '/file?token=' + encodeURIComponent(dlToken()); }
const LIBRARY_CHANGE = { new: ['New document', 'wip'], revision: ['New revision', 'pending_release'], missing: ['File removed', 'hold'], unreadable: ['Name not readable', 'low'] };

async function pageDocuments(v) {
  const isAdmin = State.user.role === 'admin';
  v.append(el('div', { class: 'page-head' }, el('h2', {}, 'Documents')));
  const d = await api('GET', '/documents');
  v.append(el('div', { class: 'help', style: 'margin:-8px 0 10px' },
    'Controlled documents are kept by Quality in SharePoint. KelpWorks keeps a copy of each document’s current file and every earlier one; click a row for its history. '
    + (isAdmin ? 'New and changed files appear under “Changes in the SharePoint folders” until you accept or ignore them.' : 'Changes are reviewed by an administrator.')));
  if (isAdmin) await libraryReviewCard(v);

  v.append(el('div', { class: 'page-head', style: 'margin-top:24px' }, el('h2', {}, 'Standard operating procedures')));
  v.append(sopTable(d.sops, {}));

  v.append(el('div', { class: 'page-head', style: 'margin-top:28px' }, el('h2', {}, 'Safety data sheets'), el('div', { class: 'help' }, 'Reviewed every ' + fmt(d.reviewYears, 0) + ' years')));
  const unlinked = d.sds.filter(s => !s.supplierId);
  if (isAdmin && unlinked.length) v.append(el('div', { class: 'card', style: 'margin-bottom:10px' }, el('h3', {}, 'Safety data sheets not linked to a supplier (' + unlinked.length + ')'),
    el('div', { class: 'help' }, 'A sheet is linked automatically when the supplier in its file name matches a supplier record exactly. Link the others here, or add the supplier on the Suppliers tab and they link by themselves.'),
    table(['Chemical', 'Supplier in the file name', 'Suggested record', ''], unlinked.map(s => [s.chemical, s.supplier,
      s.supplierSuggestion ? s.supplierSuggestion.name : el('span', { class: 'muted' }, 'none'), rowActions([['Link…', () => editSdsItems(s)]])]))));
  const canReview = isAdmin || !!State.user.isQualityManager;
  v.append(table(['Chemical', 'Supplier', 'Issued', 'Review due', 'Last reviewed', 'Used for', 'Status', 'File', ''],
    d.sds.map(s => [
      s.chemical,
      s.supplierId ? el('a', { href: '#', title: 'Open the supplier record (file name: ' + s.supplier + ')', onclick: e => { e.preventDefault(); e.stopPropagation(); openSupplierPanel(s.supplierId).catch(x => toast(x.message, true)); } }, s.supplierName)
        : el('span', {}, s.supplier, ' ', badge('hold', 'not linked')),
      s.issueDate || '—',
      el('span', {}, s.reviewDue || '—', ' ', sdsReviewBadge(s)),
      s.lastReviewedOn ? el('span', { title: (s.lastReviewedBy ? 'Reviewed by ' + s.lastReviewedBy : '') + (s.lastReviewNote ? ': ' + s.lastReviewNote : '') }, s.lastReviewedOn) : '—',
      s.items.length ? s.items.map(i => i.name).join(', ') : el('span', { class: 'muted' }, 'not linked yet'),
      s.status === 'withdrawn' ? badge('disposed', 'Withdrawn') : badge('on_hand', 'Current'),
      s.hasFile ? el('a', { href: docDownloadUrl('sds', s.id), target: '_blank', rel: 'noopener' }, s.filename || 'Open') : el('span', { class: 'muted' }, 'No file'),
      rowActions([['History', () => showDocHistory('sds', s.id, s.chemical + ' (' + s.supplier + ')')], canReview && s.status === 'current' ? ['Record review…', () => recordSdsReview(s, d.reviewYears)] : null,
        isAdmin ? ['Used for…', () => editSdsItems(s)] : null])]),
    [false, false, false, false, false, false, false, false, false], ri => showDocHistory('sds', d.sds[ri].id, d.sds[ri].chemical + ' (' + d.sds[ri].supplier + ')')));
  if (!d.sds.length) v.append(el('div', { class: 'help', style: 'margin-top:6px' },
    'No safety data sheets yet. Put them in the SharePoint folder 04_Safety-Data-Sheets/Current as SDS_Chemical-Name_Supplier_2025-03-14.pdf; they appear here after the next nightly sync and your approval.'));
}

// Where an SOP is linked, kept short: the number of places and the first areas ("5 places", "Homogenization, Extraction, CIP Log +1"). Click for the whole list.
function sopLinkedAt(s) {
  const spots = s.spots || [];
  if (!spots.length) return el('span', { class: 'muted' }, 'nowhere yet');
  const info = new Map((State.ref.sopSpots || []).map(x => [x.key, x]));
  const areas = [];
  spots.forEach(k => { const x = info.get(k); const g = x ? x.group.replace('Production log: ', '') : null; if (g && !areas.includes(g)) areas.push(g); });
  const shown = areas.slice(0, 2).join(', ') + (areas.length > 2 ? ' +' + (areas.length - 2) : '');
  return el('a', { href: '#', class: 'linked-at', title: 'Show every place', onclick: e => { e.preventDefault(); e.stopPropagation(); showSopPlaces(s); } },
    el('b', {}, spots.length + (spots.length === 1 ? ' place' : ' places')), el('span', { class: 'muted' }, shown));
}
function showSopPlaces(s) {
  const info = new Map((State.ref.sopSpots || []).map(x => [x.key, x]));
  const groups = new Map();
  (s.spots || []).forEach(k => { const x = info.get(k); const g = x ? x.group : 'Other'; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(x ? x.label : k); });
  const body = el('div', {}, ...[...groups].map(([g, labels]) => el('div', { style: 'margin-bottom:8px' }, el('b', {}, g.replace('Production log: ', 'Production log — ')),
    el('ul', { style: 'margin:4px 0 0 18px;padding:0' }, ...labels.map(l => el('li', {}, l))))));
  modal('Where ' + (s.docNumber ? s.docNumber + ' ' : '') + s.name + ' is linked', body, async () => {}, 'Close', { noCancel: true });
}
// The SOP list: the same table on the Documents tab and in Admin (which adds the reference key and the actions).
function sopTable(sops, opts) {
  const admin = !!(opts && opts.admin);
  const headers = ['SOP no.', 'Name', 'Revision', 'Status', 'File', 'Updated'].concat(admin ? ['Reference key'] : []).concat(['Linked at', '']);
  const rows = sops.map(s => [
    s.docNumber ? mono(s.docNumber) : '—', s.name, s.revision ? 'rev ' + s.revision : '—',
    s.status === 'withdrawn' ? badge('disposed', 'Withdrawn') : badge('on_hand', 'Current'),
    s.hasFile ? el('a', { href: docDownloadUrl('sop', s.id), target: '_blank', rel: 'noopener' }, s.filename || 'Open') : el('span', { class: 'muted' }, 'No file yet'),
    s.uploadedAt ? fmtWhen(s.uploadedAt) : '—',
    ...(admin ? [s.key ? mono(s.key) : '—'] : []),
    sopLinkedAt(s),
    rowActions([['History', () => showDocHistory('sop', s.id, s.name)],
      ...(admin ? [['Key…', () => editSopKey(s)], ['Link to…', () => editSopSpots(s)], !s.docNumber ? ['Replace…', () => replaceSop(s, sops)] : null, ['Retire…', () => retireSop(s), 'danger']] : [])])]);
  return table(headers, rows, headers.map(() => false), ri => showDocHistory('sop', sops[ri].id, sops[ri].name));
}

// The SOP NUMBER in the file name decides what a change is: a number KelpWorks does not have is a NEW SOP, a number it has is a REVISION of that SOP.
function libraryChangeBadge(i) {
  if (i.kind === 'sop' && i.change === 'new') return badge('wip', 'New SOP');
  if (i.kind === 'sop' && i.change === 'revision') return badge('pending_release', 'Revision of ' + (i.sopNumber || 'SOP'));
  return badge(LIBRARY_CHANGE[i.change][1], LIBRARY_CHANGE[i.change][0]);
}
// The name the SOP will have once accepted: a new SOP shows its name; a revision shows its current name, and "old → new" when the new file's title differs.
function libraryReviewName(i) {
  if (i.kind === 'sop' && i.change === 'new') return el('span', {}, el('b', {}, i.newName || '—'), el('div', { class: 'muted', style: 'font-size:11px' }, 'new' + (i.newRevision ? ' · rev ' + i.newRevision : '')));
  if (i.kind === 'sop' && i.change === 'revision') {
    const rev = (i.currentRevision || i.newRevision) ? 'rev ' + (i.currentRevision || '—') + ' → ' + (i.newRevision || '—') : null;
    return el('span', {}, i.renamed ? el('span', {}, el('span', { class: 'muted' }, i.currentName), ' → ', el('b', {}, i.newName)) : el('b', {}, i.currentName || i.newName || '—'),
      rev ? el('div', { class: 'muted', style: 'font-size:11px' }, rev) : null);
  }
  return i.targetName || '—';
}
async function libraryReviewCard(v) {
  let r;
  try { r = await api('GET', '/library/inbox'); } catch (e) { v.append(el('div', { class: 'empty card' }, 'Could not read the SharePoint folder status: ' + e.message)); return; }
  const checked = k => r.scans[k].at ? fmtWhen(r.scans[k].at) : 'never';
  const names = { sop: 'SOP', sds: 'safety data sheet' };
  const stale = Object.keys(names).filter(k => r.scans[k].stale);
  const card = el('div', { class: 'card' }, el('h3', {}, 'Changes in the SharePoint folders'),
    el('div', { class: 'summary-line' }, sl('SOP folder last checked', checked('sop')), sl('Safety data sheet folder last checked', checked('sds'))));
  if (stale.length) card.append(el('div', { class: 'help', style: 'color:var(--danger)' },
    'The ' + stale.map(k => names[k]).join(' and ') + ' folder' + (stale.length > 1 ? 's have' : ' has') + ' not been reported for over ' + r.staleDays
    + ' days: the nightly sync on the office PC may have stopped (see docs/controlled-documents.md).'));
  if (!r.pending.length) card.append(el('div', { class: 'help' }, 'Nothing is waiting: the lists below match the SharePoint folders.'));
  else card.append(table(['Document', 'Change', 'Name', 'File', 'Details', ''],
    r.pending.map(i => [i.kind === 'sop' ? (i.sopNumber ? mono(i.sopNumber) : 'SOP') : 'Safety data sheet', libraryChangeBadge(i), libraryReviewName(i),
      mono(i.filename || '—'), [i.kind === 'sop' ? '' : (i.targetName ? 'For ' + i.targetName + '. ' : ''), i.detail || ''].join('').trim() || '—',
      rowActions([['Review', () => reviewLibraryItem(i)], ['Ignore', () => ignoreLibraryItem(i), 'danger']])])));
  if (r.recent.length) card.append(el('details', { style: 'margin-top:10px' }, el('summary', {}, 'Recently dealt with (' + r.recent.length + ')'),
    table(['When', 'File', 'Result', 'By'], r.recent.map(i => [i.resolvedAt ? fmtWhen(i.resolvedAt) : '—', mono(i.filename || '—'),
      i.state === 'accepted' ? i.resolution : (i.state === 'ignored' ? 'Ignored: ' + (i.resolution || '') : 'Gone: ' + (i.resolution || '')), i.resolvedBy || '—']))));
  v.append(card);
}

async function acceptLibraryItem(i, body) {
  await api('POST', '/library/inbox/' + i.id + '/accept', body || {});
  State.ref = await api('GET', '/refdata');
  toast('Accepted'); render();
}

function ignoreLibraryItem(i) {
  const reason = el('input', { placeholder: 'e.g. a draft, or a duplicate' });
  modal('Ignore this change?', el('div', {},
    el('div', { class: 'summary-line' }, sl('File', i.filename || '—')),
    el('div', { class: 'help' }, 'KelpWorks will not ask about this exact file again. If the file changes in SharePoint, it will come back.'),
    field('Reason (optional)', reason)), async () => {
    await api('POST', '/library/inbox/' + i.id + '/ignore', { reason: reason.value.trim() });
    State.ref = await api('GET', '/refdata'); toast('Ignored'); render();
  }, 'Ignore');
}

function libraryFileLine(i) {
  return el('div', { class: 'help' }, i.hasFile ? el('a', { href: inboxFileUrl(i.id), target: '_blank', rel: 'noopener' }, 'Open the file to check it first')
    : 'The file has not reached KelpWorks yet: the nightly sync sends it. Accepting is possible once it has.');
}

// a checklist of inventory items (reagents and CIP agents) for linking a safety data sheet
function sdsItemChecklist(items, selected) {
  const boxes = items.map(c => {
    const cb = el('input', { type: 'checkbox' }); cb.checked = selected.has(c.id);
    return { id: c.id, cb, row: el('label', { class: 'perm-item' }, cb, el('span', { class: 'perm-text' }, el('b', {}, c.name), el('small', {}, (c.itemNumber ? c.itemNumber + ' · ' : '') + (c.reagentType || c.unit || '')))) };
  });
  return { node: el('div', { class: 'perm-box' }, el('div', { class: 'perm-title' }, 'Used for (inventory items this sheet covers)'),
    el('div', { class: 'perm-list', style: 'max-height:240px;overflow:auto' }, ...boxes.map(b => b.row))), get: () => boxes.filter(b => b.cb.checked).map(b => b.id) };
}
async function sdsLinkableItems() {
  return (await api('GET', '/consumables')).consumables.filter(c => !c.isContainer);
}

async function reviewLibraryItem(i) {
  const p = i.parsed || {};
  if (i.change === 'unreadable') {
    modal('This file’s name cannot be read', el('div', {}, el('div', { class: 'summary-line' }, sl('File', i.filename || '—')),
      el('div', { class: 'error', style: 'display:block' }, i.detail || ''),
      el('div', { class: 'help' }, 'Rename the file in SharePoint to follow the naming convention (see README_Naming-Convention.txt in the KelpWorks-Records library). It is picked up at the next nightly sync. Or use Ignore.')),
      async () => {}, 'Close', { noCancel: true });
    return;
  }
  if (i.change === 'missing') {
    modal('File removed from SharePoint', el('div', {}, el('div', { class: 'summary-line' }, sl('Document', i.targetName || '—'), sl('Was', i.filename || '—')),
      el('div', { class: 'help' }, 'It is no longer in the Current folder. Withdrawing marks the document “Withdrawn” and keeps its last file and history. Nothing is deleted.')),
      () => acceptLibraryItem(i), 'Withdraw');
    return;
  }
  if (i.kind === 'sop' && i.change === 'new') {
    const shownName = p.title || p.docNumber || '—';
    const key = el('input', { placeholder: 'optional: a short code' });
    const cands = i.candidates || [];
    const suggested = cands.find(c => c.suggested);
    // KelpWorks may hold SOPs that have NO number (loaded before the SharePoint sync). The new file might be one of them, so when there are any the choice is explicit: no default.
    const link = selectFrom('', cands.map(c => [String(c.id), c.name + (c.suggested ? '  (suggested)' : '')]));
    const radioExisting = el('input', { type: 'radio', name: 'sop_which' }), radioNew = el('input', { type: 'radio', name: 'sop_which' });
    const keyField = field('Reference key (optional)', key);
    if (suggested) { link.value = String(suggested.id); radioExisting.checked = true; }
    const syncChoice = () => { keyField.classList.toggle('hidden', radioExisting.checked); link.disabled = !radioExisting.checked; };
    [radioExisting, radioNew].forEach(r => r.addEventListener('change', syncChoice));
    link.addEventListener('focus', () => { radioExisting.checked = true; syncChoice(); });
    const choice = cands.length ? el('div', { class: 'sign-box', style: 'margin:8px 0' },
      el('div', { style: 'font-weight:700;margin-bottom:6px' }, 'Is this one of the SOPs KelpWorks already has?'),
      el('div', { class: 'help', style: 'margin-top:0' }, 'KelpWorks holds ' + cands.length + ' SOP' + (cands.length === 1 ? '' : 's') + ' without a number. If this file is one of them, choose it here: it takes the number and keeps its links. Choosing “new” instead would leave the old one behind as a duplicate.'),
      el('label', { style: 'display:block;margin:4px 0' }, radioExisting, ' Yes, this is the existing SOP: ', link),
      suggested && suggested.why ? el('div', { class: 'help', style: 'margin:0 0 4px 22px' }, suggested.why) : null,
      el('label', { style: 'display:block;margin:4px 0' }, radioNew, ' No, it is a different, new SOP')) : null;
    syncChoice();
    modal('New SOP ' + (p.docNumber || '') + ': ' + (i.newName || shownName), el('div', {},
      el('div', { class: 'summary-line' }, sl('File', i.filename || '—'), sl('Number', p.docNumber || '—'), sl('Revision', p.revision ? 'rev ' + p.revision : '—'), sl('Name in KelpWorks', i.newName || shownName)),
      el('div', { class: 'help' }, 'KelpWorks has no SOP numbered ' + (p.docNumber || '') + ', so this is added as a ', el('b', {}, 'new SOP'), '. The name comes from the file name in SharePoint (to change it, rename the file there; the next nightly sync updates it).'),
      i.nameNote ? el('div', { class: 'help' }, i.nameNote) : null,
      libraryFileLine(i),
      choice,
      keyField), async () => {
      if (cands.length && !radioExisting.checked && !radioNew.checked) throw new Error('Choose one: is this file one of the SOPs KelpWorks already has, or a new SOP?');
      if (cands.length && radioNew.checked && !confirm('KelpWorks has ' + cands.length + ' SOP' + (cands.length === 1 ? '' : 's') + ' without a number: ' + cands.map(c => c.name).join(', ')
        + '.\n\nIs ' + (p.docNumber || 'this file') + ' really a different document from all of them? (If not, cancel and choose the existing SOP.)')) throw new Error('Not accepted. If this file is one of the existing SOPs, choose it.');
      await acceptLibraryItem(i, { key: key.value.trim() || null, linkTo: radioExisting.checked && link.value ? +link.value : null });
    }, 'Accept');
    return;
  }
  if (i.kind === 'sop' && i.change === 'revision') {
    modal('Revision of ' + (i.sopNumber || p.docNumber || 'SOP') + ': ' + (i.currentName || i.targetName || ''), el('div', {}, el('div', { class: 'summary-line' }, sl('Number', i.sopNumber || p.docNumber || '—'), sl('Current name', i.currentName || i.targetName || '—'),
      i.renamed ? sl('Name after accepting', i.newName) : null, sl('New file', i.filename || '—'), sl('Revision', (i.currentRevision ? 'rev ' + i.currentRevision : '—') + ' → ' + (p.revision ? 'rev ' + p.revision : '—'))),
      el('div', { class: 'help' }, 'KelpWorks already has ' + (i.sopNumber || p.docNumber || 'this number') + ', so this file is a ', el('b', {}, 'revision of that SOP'), ', not a new one.'),
      libraryFileLine(i), i.detail ? el('div', { class: 'help' }, i.detail) : null,
      i.renamed ? el('div', { class: 'help' }, 'The name will change from “' + i.currentName + '” to “' + i.newName + '”, following the file name.') : null,
      i.nameNote ? el('div', { class: 'help' }, i.nameNote) : null,
      el('div', { class: 'help' }, 'Accepting makes this the current file. The file it replaces stays in the history. Links to this SOP keep working.')),
      () => acceptLibraryItem(i), 'Accept new revision');
    return;
  }
  if (i.kind === 'sds' && i.change === 'revision') {
    modal('Newer safety data sheet', el('div', {}, el('div', { class: 'summary-line' }, sl('Sheet', i.targetName || '—'), sl('New file', i.filename || '—'), sl('Issue date', p.issueDate || '—')),
      libraryFileLine(i), i.detail ? el('div', { class: 'help' }, i.detail) : null,
      el('div', { class: 'help' }, 'The issue date comes from the file name. The file it replaces stays in the history. The inventory items it is linked to stay linked.')),
      () => acceptLibraryItem(i), 'Accept newer issue');
    return;
  }
  // a new safety data sheet: chemical, supplier and issue date come from the file name; only the items it covers are chosen here
  const list = sdsItemChecklist(await sdsLinkableItems(), new Set());
  modal('New safety data sheet', el('div', {}, el('div', { class: 'summary-line' }, sl('File', i.filename || '—'), sl('Chemical', p.chemical || '—'), sl('Supplier', p.supplier || '—'), sl('Issue date', p.issueDate || '—')),
    el('div', { class: 'help' }, 'These come from the file name in SharePoint (to change them, rename the file there).'), libraryFileLine(i), list.node,
    el('div', { class: 'help' }, 'Linked items show an SDS link on the Inventory Items page. You can change the links later.')), async () => {
    await acceptLibraryItem(i, { itemIds: list.get() });
  }, 'Accept');
}

// Record that KelpWorks reviewed a safety data sheet and found it current (KW-88). The manufacturer's issue date is not touched; review due = the later of the two dates + the interval.
function recordSdsReview(s, years) {
  const on = el('input', { type: 'date', value: todayStr(), max: todayStr() }), note = el('input', { placeholder: 'optional, e.g. checked the manufacturer’s site: no newer revision' });
  if (s.issueDate) on.min = s.issueDate;
  const due = el('div', { class: 'help' });
  const upd = () => {
    const base = on.value && s.issueDate && on.value > s.issueDate ? on.value : s.issueDate;
    due.textContent = base ? 'Review due will be ' + addMonthsISO(base, Math.round(years * 12)) + ' (the later of the issue date and this review, plus ' + years + ' years).' : '';
  };
  on.addEventListener('input', upd); upd();
  modal('Record a review — ' + s.chemical, el('div', {}, el('div', { class: 'summary-line' }, sl('Supplier in the file name', s.supplier), sl('Issued by the manufacturer', s.issueDate || '—'), sl('Last reviewed', s.lastReviewedOn || 'never')),
    field('Reviewed on', on), field('Note', note), due,
    el('div', { class: 'help' }, 'This records that KelpWorks checked the sheet and found it current. The manufacturer’s issue date does not change. The review is logged with your name and cannot be edited or deleted.')),
    async () => { await api('POST', '/sds-documents/' + s.id + '/review', { reviewedOn: on.value, note: note.value }); toast('Review recorded'); render(); }, 'Record review');
}
async function editSdsItems(s) {
  const list = sdsItemChecklist(await sdsLinkableItems(), new Set(s.items.map(x => x.id)));
  const notes = el('input', { value: s.notes || '', placeholder: 'e.g. reviewed by QA on …' });
  const suppliers = (await api('GET', '/suppliers')).suppliers;
  const hint = s.supplierId ? null : s.supplierSuggestion;
  const supSel = selectFrom('', [['', '— not linked —'], ...suppliers.map(x => [String(x.id), x.name + (hint && hint.id === x.id ? '  (suggested)' : '')])]);
  supSel.value = String(s.supplierId || (hint ? hint.id : ''));
  modal('Safety data sheet — ' + s.chemical, el('div', {}, el('div', { class: 'summary-line' }, sl('Supplier in the file name', s.supplier), sl('Issued', s.issueDate || '—')),
    field('Supplier record', supSel),
    el('div', { class: 'help', style: 'margin:-4px 0 8px' }, hint ? 'The record whose name starts like the file name is selected; saving links it.' : 'The sheet stays linked if the supplier is renamed. Choose “not linked” to remove the link.'),
    list.node, field('Notes', notes)), async () => {
    const body = { itemIds: list.get(), notes: notes.value };
    if (String(s.supplierId || '') !== supSel.value) body.supplierId = supSel.value ? +supSel.value : null;
    await api('PUT', '/sds-documents/' + s.id, body);
    toast('Saved'); render();
  }, 'Save');
}

async function showDocHistory(kind, id, title) {
  const r = await api('GET', '/documents/' + kind + '/' + id + '/history');
  const body = el('div', {},
    el('h4', { style: 'margin:0 0 6px' }, 'Earlier files'),
    !r.revisions.length ? el('div', { class: 'help' }, 'No earlier files: the current file is the first one KelpWorks received.')
      : table(['Revision / issue', 'File', 'In force from', 'Replaced', 'By', ''], r.revisions.map(x => [
        x.revision ? 'rev ' + x.revision : (x.issueDate || '—'), x.filename || '—', x.uploadedAt ? fmtWhen(x.uploadedAt) : '—', fmtWhen(x.supersededAt), x.supersededBy || '—',
        el('a', { href: docRevisionUrl(x.id) }, 'Download')])),
    el('h4', { style: 'margin:14px 0 6px' }, 'Change log'),
    !r.edits.length ? el('div', { class: 'help' }, 'No changes logged yet.')
      : table(['When', 'Field', 'From', 'To', 'By'], r.edits.map(e => [fmtWhen(e.at), e.field, e.oldValue ?? '—', e.newValue ?? '—', e.by || '—'])));
  modal('History — ' + title, body, async () => {}, 'Close', { noCancel: true, wide: true });
}

// Photo archive (KW-04): photos of finalized runs move from the server disk to the SharePoint records library once the sync script has confirmed its copy; the server file is then deleted.
function photoArchiveCard(v, im) {
  if (!im) return;
  const modeText = im.enabled ? 'ON: confirmed photos older than ' + im.days + ' days are removed from the server once a day' : 'OFF: nothing is removed from the server';
  v.append(el('h3', { style: 'margin:18px 0 6px' }, 'Photo archive'),
    el('div', { class: 'summary-line' }, sl('Removal', modeText), sl('Photos on the server', fmt(im.onDisk) + ' (' + fmtBytes(im.bytesOnDisk) + ')'),
      sl('Copy confirmed in SharePoint', fmt(im.confirmed)), sl('Waiting for a confirmed copy', fmt(im.waiting)), sl('Moved to SharePoint', fmt(im.purged)),
      sl('Library address', im.libraryUrlSet ? 'set' : 'NOT SET: moved photos cannot link to SharePoint')),
    el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:6px 0' },
      el('button', { type: 'button', class: 'secondary', onclick: () => purgePhotos(true) }, 'Check what would be removed'),
      im.enabled ? el('button', { type: 'button', class: 'danger', onclick: () => purgePhotos(false) }, 'Remove confirmed old photos now') : null),
    el('div', { class: 'help' }, 'A photo is removed only after the sync script has saved it in the library and reported its checksum, KelpWorks has found that checksum equal to its own file, and its run was finalized more than '
      + im.days + ' days ago. Switch it on with “Photos: remove archived photos from the server” and change the days with “Photos: days on the server before they move to SharePoint” (Calculations page), after checking '
      + 'that the photos are in SharePoint. Documents and lab reports are never removed.'));
}
async function purgePhotos(dryRun) {
  if (!dryRun && !confirm('Remove every confirmed photo that is old enough from the server now? Their copies stay in SharePoint and the records keep a link.')) return;
  let r;
  try { r = await api('POST', '/archive/images/purge', { dryRun }); } catch (e) { toast(e.message, true); return; }
  const n = dryRun ? r.wouldPurge : r.purged;
  const body = el('div', {}, el('div', { class: 'summary-line' }, sl(dryRun ? 'Would be removed' : 'Removed', fmt(n) + ' photo' + (n === 1 ? '' : 's') + ' (' + fmtBytes(r.bytes) + ')'), sl('Older than', r.days + ' days')),
    r.files.length ? table(['Photo', 'Size', 'Library path'], r.files.map(f => [f.file, fmtBytes(f.size || 0), el('span', { class: 'muted' }, f.archivedPath)]), [false, true, false]) : el('div', { class: 'help' }, 'Nothing to remove.'),
    r.skipped.length ? el('div', { class: 'help', style: 'margin-top:8px' }, el('b', {}, 'Left alone: '), r.skipped.map(s => s.file + ' (' + s.reason + ')').join('; ')) : null);
  modal(dryRun ? 'Photos that would be removed' : 'Photos removed', body, async () => { if (!dryRun) render(); }, 'Close', { noCancel: true, wide: true });
}
// Records archive + nightly backups (batch 9): what the server keeps on its own disk and whether the sync script's key is set.
async function adminArchiveSection(v) {
  v.append(el('div', { class: 'page-head', style: 'margin-top:28px' }, el('h2', {}, 'Records archive & backups'),
    el('div', { class: 'actions' }, el('button', { class: 'secondary', onclick: backUpNow, title: 'Write today’s full backup to the server disk now (replaces today’s file)' }, 'Back up now'))));
  let st;
  try { st = await api('GET', '/archive/status'); } catch (e) { v.append(el('div', { class: 'empty card' }, 'Could not read the archive status: ' + e.message)); return; }
  const last = st.lastBackup ? st.lastBackup.split(' ') : null, sy = st.sync || {};
  v.append(el('div', { class: 'summary-line' },
    sl('Nightly backup', st.nightlyBackup ? 'on, after ' + String(st.backupHourUtc).padStart(2, '0') + ':00 UTC (newest ' + st.backupKeep + ' kept here)' : 'off on this server'),
    sl('Last backup', last ? fmtWhen(last[0]) + ' · ' + (last[2] ? fmtBytes(+last[2]) : '') : 'none yet'),
    sl('Sync key', st.archiveKeyConfigured ? 'set' : (st.archiveKeyTooShort ? 'too short (ignored)' : 'not set')),
    sl('Last sync contact', sy.lastContact ? fmtWhen(sy.lastContact) : 'never'),
    sl('Newest backup copied off the server', sy.lastOffsite ? fmtWhen(sy.lastOffsite.at) + ' · ' + sy.lastOffsite.name : 'never'),
    sl('Finalized runs in the archive', String(st.runsToArchive))));
  if (sy.warn) v.append(el('div', { class: 'sync-banner inline', role: 'alert' }, el('b', {}, 'Backups are not being copied off the server. '), sy.problems.join(' '), el('div', { class: 'help', style: 'margin-top:4px;color:inherit' }, sy.advice,
    ' The warning limit is the setting “Backups: warn when nothing has been copied off the server” (', fmt(sy.warnHours), ' hours) on the Calculations page.')));
  else if (!sy.applies) v.append(el('div', { class: 'help' }, 'Off-server copy monitoring is not active here: the nightly backup is off and no sync key is set (or the warning limit is 0).'));
  syncWarnCheck(true);
  if (st.lastBackupError) v.append(el('div', { class: 'help', style: 'color:var(--danger,#b00020)' }, 'Last backup problem: ' + st.lastBackupError));
  photoArchiveCard(v, st.images);
  if (!st.backups.length) v.append(el('div', { class: 'empty card' }, 'No backups on this server yet.'));
  else v.append(table(['Backup', 'Kind', 'Size', 'Written', ''],
    st.backups.map(b => [mono(b.name), b.kind === 'nightly' ? 'Nightly (database + documents)' : 'Before a software update (database)', fmtBytes(b.size), fmtWhen(b.modified),
      el('a', { href: '/api/archive/backup?name=' + encodeURIComponent(b.name) + '&token=' + encodeURIComponent(dlToken()), download: b.name }, 'Download')]),
    [false, false, true, false, false]));
  v.append(el('div', { class: 'help', style: 'margin-top:10px' },
    'These copies stay on the server disk. An office PC runs the sync script (tools/kelpworks_archive_sync.py) every night to copy them, and every finalized run’s documents, '
    + 'into the KelpWorks-Records library in SharePoint. See docs/records-archive.md. Backups hold password hashes and all business records: keep them in an administrators-only folder.'));
}
async function backUpNow() {
  toast('Backing up…');
  try {
    const r = await api('POST', '/archive/backup', {});
    toast(r.created ? 'Backup written: ' + r.created : 'Not written: ' + r.skipped, !r.created);
  } catch (e) { toast(e.message, true); return; }
  render();
}
function downloadFullBackup() {
  const ts = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const a = el('a', { href: '/api/admin/backup?full=1&token=' + encodeURIComponent(dlToken()), download: 'kelpworks-full-backup-' + ts + '.zip' });
  document.body.append(a); a.click(); a.remove();
  toast('Full backup downloading…');
}
// STAGING only: replace this server's data with a full backup taken on the live site.
function restoreBox() {
  return el('div', { class: 'restore-box' },
    el('h3', {}, 'Restore a copy of live data (staging)'),
    el('div', { class: 'help' }, 'Replaces EVERYTHING on this staging site (database and documents) with a full backup from the live site. Every password is reset to the staging password, so sign in with your live email and that password afterwards. The live site is not touched.'),
    el('div', { style: 'margin-top:8px' }, el('button', { onclick: openRestore }, 'Restore from a full backup…')));
}
function openRestore() {
  const file = el('input', { type: 'file', accept: '.zip,application/zip', id: 'restore_file' });
  const confirmIn = el('input', { id: 'restore_confirm', placeholder: 'Type RESTORE to confirm', autocomplete: 'off' });
  const body = el('div', {}, el('div', { class: 'help', style: 'margin-bottom:8px' }, 'Choose the “Download full backup” file from the live site. This deletes the current staging data first.'),
    field('Full backup (.zip)', file), field('Confirm', confirmIn));
  modal('Restore live data into staging', body, async () => {
    const f = file.files[0];
    if (!f) throw new Error('Choose the backup file first.');
    if (confirmIn.value.trim() !== 'RESTORE') throw new Error('Type RESTORE to confirm.');
    const res = await fetch('/api/admin/restore', { method: 'POST', headers: { 'Authorization': 'Bearer ' + State.token, 'Content-Type': 'application/zip' }, body: f });
    const r = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(r.error || 'Restore failed (' + res.status + ')');
    toast('Restored ' + r.users + ' users and ' + Object.values(r.files).reduce((a, b) => a + b, 0) + ' documents. Sign in again with the staging password.');
    logout();
  }, 'Restore');
}
// Permissions checklist for Add / Edit user: one tidy row per permission (checkbox, name,
// plain-language description). Admin role alone grants none of these.
const USER_PERMISSIONS = [
  ['pm', 'isProductionManager', 'Production Manager', 'Reviews and signs off finalized production logs (Product Release).'],
  ['qm', 'isQualityManager', 'Quality Manager', 'Reviews logs, releases or rejects finished goods for sale, and can run the data integrity check.'],
  ['am', 'canAmendLog', 'Production Log Amender', 'Can amend a finalized run’s production log (open an amendment, edit it, submit it for re-review).'],
];
function permissionChecklist(prefix, u) {
  const list = el('div', { class: 'perm-list' }, ...USER_PERMISSIONS.map(([id, key, name, desc]) => {
    const cb = el('input', { type: 'checkbox', id: prefix + '_' + id });
    cb.checked = !!(u && u[key]);
    const row = el('label', { class: 'perm-item' + (cb.checked ? ' on' : '') }, cb,
      el('span', { class: 'perm-text' }, el('b', {}, name), el('small', {}, desc)));
    cb.addEventListener('change', () => row.classList.toggle('on', cb.checked));
    return row;
  }));
  return el('div', { class: 'perm-box' }, el('div', { class: 'perm-title' }, 'Permissions'), list,
    el('div', { class: 'perm-note' }, 'Being an administrator does not grant any of these. Every change is logged, and signatures re-ask for the signer’s password.'));
}
const USER_ROLES = [['user', 'User'], ['admin', 'Administrator'], ['viewer', 'View only']];
// KW-115: View only stands alone: choosing it unticks and greys out the permissions (the server refuses the combination too)
function wireRole(body, prefix) {
  const role = body.querySelector('#' + prefix + '_role'), boxes = USER_PERMISSIONS.map(([id]) => body.querySelector('#' + prefix + '_' + id));
  const note = el('div', { class: 'help' }, 'View only: can look at records and documents, and print or export reports, certificates and labels. Cannot enter, change, sign, upload or delete anything, so it cannot be combined with a permission below. Changing it signs the person out.');
  body.querySelector('.perm-box').before(note);
  const sync = () => {
    const view = role.value === 'viewer';
    note.classList.toggle('hidden', !view);
    boxes.forEach(cb => { if (view && cb.checked) { cb.checked = false; cb.dispatchEvent(new Event('change')); } cb.disabled = view; });
  };
  role.addEventListener('change', sync); sync();
}
const permissionValues = (body, prefix) => Object.fromEntries(USER_PERMISSIONS.map(([id, key]) => [key, body.querySelector('#' + prefix + '_' + id).checked]));
function addUser() {
  const body = el('div', {},
    el('div', { class: 'form-row' }, field('Name', el('input', { id: 'u_name' })),
      field('Email', el('input', { id: 'u_email', type: 'email' }))),
    el('div', { class: 'form-row' }, field('Temporary password', el('input', { id: 'u_pw', value: 'Cascadia123!' })),
      field('Role', selectFrom('', USER_ROLES, null, 'u_role'))),
    permissionChecklist('u'),
    el('div', { class: 'help' }, 'They’ll be required to change this password on first sign-in.'));
  wireRole(body, 'u');
  modal('Add user', body, async () => {
    await api('POST', '/users', { name: body.querySelector('#u_name').value, email: body.querySelector('#u_email').value, password: body.querySelector('#u_pw').value, role: body.querySelector('#u_role').value,
      ...permissionValues(body, 'u') });
    toast('User created'); render();
  }, 'Create');
}
function editUser(u) {
  const body = el('div', {},
    el('div', { class: 'form-row' },
      field('Name', el('input', { id: 'ue_name', value: u.name })),
      field('Role', selectFrom('', USER_ROLES, null, 'ue_role'))),
    permissionChecklist('ue', u));
  body.querySelector('#ue_role').value = u.role;
  wireRole(body, 'ue');
  modal('Edit ' + u.email, body, async () => {
    await api('PUT', '/users/' + u.id, { name: body.querySelector('#ue_name').value, role: body.querySelector('#ue_role').value,
      ...permissionValues(body, 'ue') });
    toast('Updated'); render();
  }, 'Save');
}
function resetUserPassword(u) {
  const body = el('div', {},
    field('New password for ' + u.email, el('input', { id: 'rp_pw', value: 'Cascadia123!' })),
    el('div', { class: 'help' }, 'They’ll be required to change it on next sign-in.'));
  modal('Reset password', body, async () => {
    const pw = body.querySelector('#rp_pw').value;
    if (pw.length < 8) throw new Error('Password must be at least 8 characters.');
    await api('POST', '/users/' + u.id + '/password', { password: pw });
    toast('Password reset');
  }, 'Reset');
}
async function setUserActive(u, active) {
  if (!active && !confirm('Deactivate ' + u.email + '? They will no longer be able to sign in.')) return;
  try { await api('PUT', '/users/' + u.id, { active }); toast(active ? 'Activated' : 'Deactivated'); render(); }
  catch (e) { toast(e.message, true); }
}

/* ---------------- start ---------------- */
// Which server is this? (public endpoint) A staging server gets an unmissable banner and a tab title prefix.
(async function start() {
  try {
    State.env = await (await fetch('/api/env')).json();
    if (State.env.env === 'development') { $('#email').value = 'admin@kelp.local'; $('#password').value = 'kelp1234'; }
    if (State.env.env === 'staging') {
      $('#envBanner').textContent = 'STAGING — a test copy of live data. Nothing here affects the live site.';
      $('#envBanner').classList.remove('hidden');
      document.body.classList.add('is-staging');
      document.title = '[STAGING] ' + document.title;
    }
  } catch (e) { /* an older server without /api/env: behave as live */ }
  if (State.token) boot(); else show('login');
})();
