// Page of the rate. The logic of the rate comes from shared/ (pure, tested with node --test); this
// module connects the data (relays → event store) to the render and wires the page together.
import { getTrades as tradesOf, getBook as bookOf, pricedAt, fiatPerBtc, isTrade } from '../shared/orders.js';
import { pmStats, defaultPmSelection } from '../shared/payment-methods.js';
import { WINDOW } from '../shared/rate.js';
import { rateAt } from './rate-at.js';
import { state, store, saveView, HIDDEN_PM } from './state.js';
import { createRelayPool, fetchProfiles } from './nostr-client.js';
import { ensurePrices, loadBtcHistory, marketFor, unitPrice, btcSpot } from './prices.js';
import { chartC, view, renderChart, setEmpty, applyChartTheme } from './chart.js';
import { renderDepth, applyDepthTheme, depth } from './depth.js';
import { setStatus, renderStats, renderSelection, renderTrades, renderBook, renderFilters, renderNodeMenu, updatePair, nodeUrl } from './panels.js';
import { openEvent } from './event-dialog.js';
import { fetchSnapshot, fetchKeySnapshot, applySnapshot, verifyInBatches } from './snapshot.js';
import { pmListFor } from '../shared/payment-methods.js';
import { P, p2p, startPlatform, platformTrades, platformBook, platformMissing } from './platform.js';

// ---------- Data: the node's relays ----------
// Signatures are verified with nostr-tools (vendor/); if it didn't load, we go on unverified and say so
const verifyEvent = window.NostrTools?.verifyEvent ?? null;
state.sigs = verifyEvent ? 'ok' : 'off';

const relays = createRelayPool({
  urls: CONFIG.relays, authors: CONFIG.mostros, kinds: [38383],
  // Node information and the prices it uses for market orders (mostro-rates)
  metaFilters: [{ kinds: META_KINDS }, { kinds: [30078], '#d': ['mostro-rates'] }],
  verify: verifyEvent, has: store.has,
  onEvent(ev, live) {
    if (!store.add(ev)) return false;
    if (live && ev.tags.some(t => t[0] === 's' && t[1] === 'success')) markFresh(ev);
    return true;
  },
  onUpdate: () => scheduleRender(),
  // A relay that goes live or drops: the order book stops or starts saying it is loading
  onStatus: () => { setStatus(); scheduleRender(); },
});
// On a platform's page (?platform=), its own connection instead of the nodes' (started at the end)
let platformPool = null;
const pool = () => P ? platformPool : relays;
Object.defineProperties(state, {
  live: { get: () => pool()?.live ?? 0, enumerable: true },
  rejected: { get: () => pool()?.rejected ?? 0, enumerable: true },
  refused: { get: () => pool()?.refused ?? 0, enumerable: true },
  // Still loading the history: then an empty table or book says so, not that there are no orders. With a
  // snapshot verified a batch at a time (a platform's, a guest node's), until its last 24 h are verified;
  // on a platform without one, until the relays with its events have paged through them; with the nodes,
  // until a relay is live or the server's snapshot brought orders (a guest's may have none: then it is the
  // relays' turn)
  loading: {
    get: () => state.verifying ? !state.verifying.day
      : P ? (p2p.known.size && state.snapshotAt ? false : platformPool?.loading ?? true)
      : !relays.live && !(state.snapshotAt && state.orders.size),
    enumerable: true,
  },
});

// ---------- Data: the server's snapshot, if there is one ----------
// Checked as the relays' events: the node's author, the kinds asked for, a valid signature. Not through
// the relay pool, which would then ask the relays only for what is newer than the snapshot and miss
// the open orders (the snapshot doesn't carry them)
const isRates = ev => ev.kind === 30078 && ev.tags?.some(t => t[0] === 'd' && t[1] === 'mostro-rates');
function acceptSnapshotEvent(ev) {
  if (!ev || store.has(ev.id) || !CONFIG.mostros.includes(ev.pubkey)) return false;
  if (ev.kind !== 38383 && !META_KINDS.includes(ev.kind) && !isRates(ev)) return false;
  if (verifyEvent && !verifyEvent(ev)) { state.snapshotRejected++; return false; }
  return true;
}
// With a snapshot, the relays are asked only for the last 7 days, or for longer if the node's orders
// last longer (expiration_hours): open orders and what's new, and to check the snapshot misses nothing
const RELAY_DAYS = 7;
function relaysFrom(now) {
  const hours = Math.max(0, ...CONFIG.mostros.map(n => Number(state.nodeMeta.get(n)?.info?.expiration_hours) || 0));
  return Math.floor(now - Math.max(RELAY_DAYS * 86400, (hours + 1) * 3600));
}
// Completed orders (pubkey:d) the server knew, to check it doesn't miss any the relays have
const successKeys = snap => new Set([
  ...snap.events.filter(e => e?.kind === 38383 && e.tags?.some(t => t[0] === 's' && t[1] === 'success'))
    .map(e => e.pubkey + ':' + e.tags.find(t => t[0] === 'd')?.[1]),
  ...(snap.nodeOrders || []).map(n => n?.key),
]);

async function loadSnapshot() {
  // The snapshot is about the .env nodes: with another node in the URL, the relays alone (all their history)
  if (CONFIG.urlNodes) return;
  const snap = await fetchSnapshot();
  if (!snap) return;
  const got = applySnapshot(snap, {
    accept: acceptSnapshotEvent, add: ev => store.add(ev), orders: store.orders,
    nodes: CONFIG.mostros, pmList: fiat => pmListFor(window.MOSTRO_PAYMENT_METHODS || {}, fiat), ratePubkey: CONFIG.ratePubkey, verify: verifyEvent,
  });
  state.serverBtcUsd = got.btcUsd;
  state.signedRate = got.rate;
  state.snapshotAt = got.generated;
  state.snapshotKeys = successKeys(snap);
  relays.historyFrom = state.relaysFrom = relaysFrom(Date.now() / 1000);
  scheduleRender();
}

// A guest node of the .env (OTHER_MOSTRO_PUBKEYS): the server archives it and serves every version of its
// orders completed in the last GUEST_SNAPSHOT_DAYS days and its profile, relays and information
// (api/nodes/<hex>.json). No signed rate, BTC/USD of each order nor mostro-rates: it is computed here, as
// without a snapshot, and its current prices come from the relays. Its orders are verified a batch at a
// time, newest first: nothing is drawn until those of the last 24 h are (the rate of part of them would
// show and then change), and the relays start with the first one verified (never from a date taken on
// trust: a forged one would leave the page without the relays' news)
async function loadGuestSnapshot() {
  const snap = await fetchKeySnapshot('nodes', CONFIG.guestNode);
  if (!snap) return relays.start();
  // Its profile, relays and information first, a few events: the relays' period needs how long its
  // orders last (expiration_hours)
  const isOrder = ev => ev?.kind === 38383;
  for (const ev of snap.events) if (!isOrder(ev) && acceptSnapshotEvent(ev)) store.add(ev);
  // Its name and picture already: only the node selector, nothing of the rate
  renderNodeMenu();
  const orders = snap.events.filter(isOrder);
  state.snapshotAt = snap.generated;
  state.snapshotDays = snap.days;
  state.snapshotKeys = successKeys({ events: orders });
  state.verifying = { done: 0, total: orders.length, day: false };
  setStatus();
  // The 24 h are counted from its newest order, not from its newest event (a profile republished now,
  // with the last order days ago, would open the way before the orders that make the rate)
  let newest = 0, drawn = 0;
  verifyInBatches(orders, {
    check: acceptSnapshotEvent,
    take: ev => store.add(ev),
    first(ev) {
      newest = ev?.created_at ?? 0;
      // Open orders, what's new and the check of what the server misses, as with the site's nodes; from
      // an hour before its newest order if the server's archive fell further behind. With no order to
      // verify, the relays' whole history
      state.relaysFrom = relaysFrom(Date.now() / 1000);
      if (newest) relays.historyFrom = state.relaysFrom = Math.min(state.relaysFrom, newest - 3600);
      relays.start();
    },
    batch(done, total, last) {
      state.verifying.done = done;
      const day = !state.verifying.day && (done === total || (last && last.created_at < newest - 86400));
      if (day) state.verifying.day = true;
      if (day || (state.verifying.day && performance.now() - drawn > 500)) { drawn = performance.now(); scheduleRender(); }
      setStatus();
    },
    done() { state.verifying = null; scheduleRender(); setStatus(); },
  });
}

// Completed orders of the relays' period that the snapshot doesn't have (verifying its signatures doesn't
// prove it has them all). Not those completed in the last minutes before it: the server hadn't seen them
// yet. Not while a guest node's snapshot is being verified: its unverified orders aren't in yet. Only
// trades: the server leaves out of its snapshots the completed orders that aren't (no sats, a range)
function snapshotMissing() {
  if (!state.snapshotKeys || state.verifying) return 0;
  // A guest node's snapshot covers its own days (GUEST_SNAPSHOT_DAYS), which may be fewer than the relays'
  // period: only what both cover is compared
  const from = CONFIG.guestNode ? Math.max(state.relaysFrom, state.snapshotAt - state.snapshotDays * 86400) : state.relaysFrom;
  let n = 0;
  for (const o of state.orders.values()) {
    if (o.status === 'success' && isTrade(o) && o.ts > from && o.ts < state.snapshotAt - 120 && !state.snapshotKeys.has(o.key)) n++;
  }
  return n;
}

// An order completed while the page is open: highlighted in the table
function markFresh(ev) {
  const d = ev.tags.find(t => t[0] === 'd')?.[1];
  const o = state.orders.get(ev.pubkey + ':' + d);
  if (o) o.fresh = true;
}

// ---------- Derived data ----------
const filters = () => ({ fiat: state.fiat, nodes: state.nodeSel, pmSel: state.pmSel });

function getTrades(toPrice = unitPrice) {
  return tradesOf([...state.orders.values()], filters(), toPrice);
}
// Prices in USD/currency, whatever the unit: the header in BTC/USD and the rate it converts with
const usdPrice = (p, o) => unitPrice(p, o, 'usd');

// The official Tasa K follows the site's rules, not the visitor's filters: every node of the
// configuration and the payment methods it doesn't hide. Only the currency and the unit are chosen
function getOfficialTrades(toPrice = unitPrice) {
  const orders = [...state.orders.values()];
  const nodes = new Set(CONFIG.mostros);
  const keys = pmStats(orders, { fiat: state.fiat, nodes, now: Date.now() / 1000 }).map(s => s.key);
  return tradesOf(orders, { fiat: state.fiat, nodes, pmSel: defaultPmSelection(keys, HIDDEN_PM) }, toPrice);
}

// Market orders, each with its node's market price
function getBook() {
  return bookOf([...state.orders.values()], filters(), {
    now: Date.now() / 1000, market: marketFor, toPrice: p => unitPrice(p),
  });
}

// ---------- Render ----------
// Renders are queued so they don't overlap while the Coinbase candles load
let renderQueued = false, rendering = Promise.resolve();
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  rendering = rendering
    .then(() => new Promise(r => requestAnimationFrame(r)))
    .then(async () => {
      renderQueued = false;
      // A snapshot (a platform's, a guest node's) whose last 24 h aren't verified yet: nothing is drawn
      // with part of them (the rate would show and then change), whoever asks: a relay that answers or
      // drops, the clock. Only the status; verifying those 24 h draws it all
      if (state.verifying && !state.verifying.day) return setStatus();
      renderFilters();
      updatePair();
      if (P) return renderPlatform();
      await ensurePrices();
      if (state.unit === 'usd' || state.unit === 'btcusd') {
        // Coinbase only for the orders without the server's BTC/USD
        const ts = [...state.orders.values()].filter(o => o.status === 'success' && !state.serverBtcUsd.has(o.key)).map(pricedAt);
        if (ts.length) await loadBtcHistory(Math.min(...ts));
      }
      // Before any conversion to USD: btcAt() sets it while pricing
      state.btcApprox = false;
      if (state.unit === 'btcusd') renderBtcUsd();
      else {
        const trades = getTrades();
        renderChart(trades);
        const tasa = renderStats(getOfficialTrades(), trades);
        renderSelection(trades, tasa);
        renderTrades(trades);
        const book = getBook();
        renderBook(tasa, book);
        renderDepth(tasa, book);
      }
      state.snapshotMissing = snapshotMissing();
      setStatus();
    })
    .catch(e => console.error(e));
}

// BTC/USD in any currency: the chart, the executed orders, the order book and «Depth» divide each price
// (currency per BTC) by the official Tasa K in USD/currency in force at its moment (that of the 24 h that
// end at the last official order up to it, as the header showed then); the header stays in
// USD/currency, with the official Tasa K, because in BTC/USD it would be about the market BTC/USD by
// construction. The book converts with the header's rate, so an order at the Tasa K falls exactly at the
// current BTC/USD, where «Depth» draws the rate's line.
// The executed orders come from the header's list (usdTrades), each converted to BTC/USD: an order from
// before the first official one has no rate to convert with, so it is listed with price «—» and left out
// of the chart. The header and the table thus count the same orders in any timeframe. An order
// without its own BTC/USD (no server, Coinbase nor current price) isn't in usdTrades, so it isn't in the
// table either, consistent with the header
function renderBtcUsd() {
  const official = getOfficialTrades(usdPrice);
  state.rateUsdAt = rateAt(official, WINDOW);
  const usdTrades = getTrades(usdPrice);
  const tasa = renderStats(official, usdTrades);
  renderSelection(usdTrades, tasa);
  state.rateUsdNow = tasa;
  // Each with the Tasa K it was converted with (as unitPrice does), whose end the price's tooltip tells
  const trades = usdTrades.map(o => {
    const at = state.rateUsdAt(o.ts);
    return { ...o, price: at ? fiatPerBtc(o) / at.rate : null, rateTo: at?.to ?? null };
  });
  // With orders but none priced, the chart says so, not that there are no completed orders
  renderChart(trades.filter(o => o.price != null),
    trades.length ? t('Las órdenes con estos filtros no tienen precio en BTC/USD') : undefined);
  renderTrades(trades);
  const book = getBook();
  const center = tasa == null ? null : btcSpot();
  renderBook(center, book, tasa);
  renderDepth(center, book);
}

// A platform's page: no prices to load (its rate is currency per asset, from its trades)
function renderPlatform() {
  // The rate and the rest, of the same trades: the visitor chooses currency, asset and method
  const trades = platformTrades();
  renderChart(trades);
  const tasa = renderStats(trades, trades);
  renderTrades(trades);
  const book = platformBook();
  renderBook(tasa, book);
  renderDepth(tasa, book);
  state.snapshotMissing = platformMissing();
  setStatus();
}

document.getElementById('pms').onclick = e => {
  const b = e.target.closest('[data-pm]');
  if (!b) return;
  const k = b.dataset.pm;
  state.pmSel.has(k) ? state.pmSel.delete(k) : state.pmSel.add(k);
  scheduleRender();
};
// Back to the default methods and nodes: «Your selection» disappears
document.getElementById('selReset').onclick = () => {
  state.nodeSel = new Set(CONFIG.mostros);
  state.pmSel = null;
  state.pmKnown = null;
  scheduleRender();
};
document.getElementById('nodes').onclick = e => {
  const b = e.target.closest('[data-node]');
  if (!b) return;
  const k = b.dataset.node;
  // At least one node always stays selected
  if (state.nodeSel.has(k)) { if (state.nodeSel.size > 1) state.nodeSel.delete(k); }
  else state.nodeSel.add(k);
  scheduleRender();
};
document.getElementById('fiat').onchange = e => {
  state.fiat = e.target.value;
  state.fiatAuto = false;
  state.assetAuto = true;
  state.pmSel = null;
  state.pmKnown = null;
  scheduleRender();
};
// A platform's asset, instead of the unit
document.getElementById('asset').onchange = e => {
  state.asset = e.target.value;
  state.assetAuto = false;
  state.pmSel = null;
  state.pmKnown = null;
  scheduleRender();
};
document.getElementById('asset').setAttribute('aria-label', t('Activo'));
// A platform's payment method: one at a time, each one is a market with its own price
const pmSelect = document.getElementById('pmSelect');
pmSelect.setAttribute('aria-label', t('Método de pago'));
pmSelect.onchange = () => {
  state.pmSel = new Set([pmSelect.value]);
  state.pmChosen = true;
  scheduleRender();
};
document.querySelectorAll('[data-unit]').forEach(b => b.onclick = () => {
  document.querySelectorAll('[data-unit]').forEach(x => x.classList.toggle('on', x === b));
  state.unit = b.dataset.unit;
  scheduleRender();
});
document.querySelectorAll('[data-tf]').forEach(b => b.onclick = () => {
  state.tf = Number(b.dataset.tf);
  document.getElementById('tfMenu').open = false;
  saveView();
  scheduleRender();
});
document.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => {
  // «Depth» doesn't change the chart over time: its mode stays for when the visitor comes back
  state.depth = b.dataset.mode === 'depth';
  if (!state.depth) state.mode = b.dataset.mode;
  if (state.mode === 'candles' && !state.tf) state.tf = 86400;
  saveView();
  scheduleRender();
});

// On a theme change the chart takes the new colours and is drawn again
document.addEventListener('themechange', () => { applyChartTheme(); applyDepthTheme(); scheduleRender(); });

// Click on an executed order or one in the order book: its Nostr event
for (const id of ['trades', 'book']) document.getElementById(id).onclick = e => {
  const tr = e.target.closest('tr[data-key]');
  const o = tr && (P ? p2p.docs : state.orders).get(tr.dataset.key);
  if (o) openEvent(o);
};

// Splitter between the order book and the executed orders: fraction of the height of the order
// book, remembered in this browser
const rightCol = document.querySelector('.col.right');
const rightSplit = document.getElementById('rightSplit');
let bookFrac = (() => {
  try { return Number(localStorage.getItem('tasak.book')) || 0.5; } catch { return 0.5; }
})();
function applyBookFrac() {
  bookFrac = Math.min(0.85, Math.max(0.15, bookFrac));
  rightCol.style.setProperty('--book', bookFrac + 'fr');
  rightCol.style.setProperty('--trades', 1 - bookFrac + 'fr');
}
const saveBookFrac = () => { try { localStorage.setItem('tasak.book', bookFrac); } catch {} };
rightSplit.onpointerdown = e => {
  e.preventDefault();
  rightSplit.setPointerCapture(e.pointerId);
  rightSplit.classList.add('drag');
  const r = rightCol.getBoundingClientRect();
  rightSplit.onpointermove = ev => { bookFrac = (ev.clientY - r.top) / r.height; applyBookFrac(); };
  rightSplit.onpointerup = rightSplit.onpointercancel = () => {
    rightSplit.onpointermove = rightSplit.onpointerup = rightSplit.onpointercancel = null;
    rightSplit.classList.remove('drag');
    saveBookFrac();
  };
};
// Also with the keyboard (up / down arrows)
rightSplit.onkeydown = e => {
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
  e.preventDefault();
  bookFrac += e.key === 'ArrowUp' ? -0.05 : 0.05;
  applyBookFrac();
  saveBookFrac();
};
applyBookFrac();


// The node page keeps the URL parameters (same node and relays)
document.getElementById('nodeBtn2').href = 'node.html' + location.search;

// Node and platform selectors: the names and pictures of the nodes and accounts not shown, asked for the
// first time one opens
const nodeMenu = document.getElementById('nodeMenu');
// A platform with a single account: nothing to choose
nodeMenu.querySelector('summary').addEventListener('click', e => { if (P && P.keys.length < 2) e.preventDefault(); });
for (const menu of [nodeMenu, document.getElementById('platformMenu')]) menu.addEventListener('toggle', () => {
  if (!menu.open || state.profilesAsked) return;
  state.profilesAsked = true;
  // On a platform's page no node is loaded: all of them; the platforms' pubkeys always
  const nodes = [...CONFIG.siteMostros, ...CONFIG.otherMostros].filter(k => P || !CONFIG.mostros.includes(k));
  const authors = [...new Set([...nodes, ...CONFIG.platforms.flatMap(p => p.keys)])].filter(k => k !== P?.key);
  fetchProfiles({ urls: CONFIG.relays, authors, verify: verifyEvent }).then(found => {
    for (const [k, p] of found) state.profiles.set(k, p);
    if (found.size) scheduleRender();
  });
});
// A platform: its rate isn't the site's (its trades, computed here, not signed), on hover
if (P) {
  document.getElementById('nodeLabel').textContent = t('Cuenta');
  const label = document.getElementById('rateLabel');
  label.classList.add('guest');
  const vars = { rate: CONFIG.rateName, p: P.name, d: CONFIG.platformSnapshotDays };
  label.title = P.archived
    ? t('Otra plataforma P2P, no un nodo Mostro: la {rate} de {p} se calcula en este navegador con sus operaciones firmadas de los últimos {d} días, del servidor de este sitio y de los relays, por activo, moneda y método de pago, y este sitio no la firma', vars)
    : t('Otra plataforma P2P, no un nodo Mostro: la {rate} de {p} se calcula en este navegador con sus operaciones firmadas de los últimos {d} días que guardan los relays, por activo, moneda y método de pago, y este sitio no la firma', vars);
} else if (CONFIG.urlNodes) {
  // Another node than the site's: its rate isn't the site's (other methods, not signed), on hover
  const label = document.getElementById('rateLabel');
  label.classList.add('guest');
  label.title = CONFIG.guestNode
    ? t('Nodo que no es de este sitio: la {rate} se calcula en este navegador con sus órdenes firmadas, del servidor de este sitio y de los relays, con todos los métodos de pago salvo las pruebas, y este sitio no la firma', { rate: CONFIG.rateName })
    : t('Nodo que no es de este sitio: la {rate} se calcula en este navegador con sus órdenes de los relays, con todos los métodos de pago salvo las pruebas, y este sitio no la firma', { rate: CONFIG.rateName });
}
// Any node, by its npub (or hex public key): its page
const nodeInput = document.getElementById('nodeInput');
nodeInput.placeholder = t('Pegar npub…');
nodeInput.setAttribute('aria-label', t('npub de un nodo Mostro'));
nodeInput.oninput = () => { nodeInput.classList.remove('bad'); nodeInput.title = ''; };
document.getElementById('nodeForm').onsubmit = e => {
  e.preventDefault();
  const k = toHex(nodeInput.value);
  if (!k) { nodeInput.classList.add('bad'); nodeInput.title = t('No es una npub ni una clave pública válida'); return; }
  location.href = nodeUrl(CONFIG.siteMostros.length === 1 && CONFIG.siteMostros[0] === k ? '' : k);
};

// Frequently asked questions
const faq = document.getElementById('faq');
for (const el of document.querySelectorAll('.platform-days')) el.textContent = fmtInt(CONFIG.platformSnapshotDays);
for (const el of document.querySelectorAll('.hidden-pms')) el.textContent = CONFIG.hiddenPaymentMethods.map(m => t(m)).join(', ') || '—';
// The key that signs this site's Tasa K (config.js), as npub; also when the URL shows another node
const siteKey = /^[0-9a-f]{64}$/.test(window.TASAK_CONFIG?.ratePubkey || '') ? window.TASAK_CONFIG.ratePubkey : '';
const siteNpub = siteKey && window.NostrTools?.nip19 ? window.NostrTools.nip19.npubEncode(siteKey) : siteKey;
for (const el of document.querySelectorAll('.rate-key-on')) el.hidden = !siteKey;
for (const el of document.querySelectorAll('.rate-key-off')) el.hidden = !!siteKey;
// Shortened (npub1fkgcd4…9fcqq), whole on hover and with ⧉ to copy it
for (const el of document.querySelectorAll('.rate-npub')) {
  el.textContent = siteNpub.length > 24 ? `${siteNpub.slice(0, 12)}…${siteNpub.slice(-6)}` : siteNpub;
  el.title = siteNpub;
}
for (const b of document.querySelectorAll('.rate-copy')) b.onclick = async () => {
  try { await navigator.clipboard.writeText(siteNpub); b.textContent = '✓'; } catch { b.textContent = '✗'; }
  setTimeout(() => { b.textContent = '⧉'; }, 1500);
};
// Its rate on Nostr Inspect: the event's address (kind, key, d = tasak) always shows the newest one
if (siteKey && window.NostrTools?.nip19) {
  const href = 'https://nostrinspect.com/a/' + window.NostrTools.nip19.naddrEncode({
    kind: 30078, pubkey: siteKey, identifier: 'tasak', relays: (window.TASAK_CONFIG.relays || []).slice(0, 2),
  });
  for (const a of document.querySelectorAll('.rate-inspect')) { a.href = href; a.hidden = false; }
}
document.getElementById('faqBtn').onclick = () => faq.showModal();
document.getElementById('faqClose').onclick = () => faq.close();
faq.addEventListener('click', e => { if (e.target === faq) faq.close(); });   // click outside the box

// Close the dropdown menus when clicking outside
document.addEventListener('click', e => {
  for (const menu of document.querySelectorAll('details.menu')) {
    if (menu.open && !menu.contains(e.target)) menu.open = false;
  }
});

// Full screen for the chart panel (Esc to leave)
const chartPanel = document.getElementById('chartPanel');
const fsBtn = document.getElementById('fsBtn');
const isFull = () => document.fullscreenElement === chartPanel || chartPanel.classList.contains('max');
function syncFs() {
  fsBtn.title = t(isFull() ? 'Salir de pantalla completa' : 'Pantalla completa');
  fsBtn.setAttribute('aria-label', fsBtn.title);
}
fsBtn.onclick = () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else if (chartPanel.classList.contains('max')) chartPanel.classList.remove('max');
  else if (chartPanel.requestFullscreen) chartPanel.requestFullscreen().catch(() => { chartPanel.classList.add('max'); syncFs(); });
  else chartPanel.classList.add('max');
  syncFs();
};
document.addEventListener('fullscreenchange', syncFs);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && chartPanel.classList.contains('max')) { chartPanel.classList.remove('max'); syncFs(); }
});

// The page's state and functions, for the checks in tools/ (headless Chrome) and for debugging
// from the console: module variables are not global
window.tasak = {
  state, store, relays, p2p, get platformPool() { return platformPool; }, chartC, getTrades, getBook, renderFilters, renderChart, scheduleRender,
  get view() { return view; }, get depth() { return depth; }, get rendering() { return rendering; }, get renderQueued() { return renderQueued; },
};

updatePair();
if (CONFIG.platformError) {
  const msg = t('Plataforma desconocida: {p}', { p: new URLSearchParams(location.search).get('platform') });
  setStatus(msg);
  setEmpty(chartC, true, msg);
} else if (P && !CONFIG.relays.length) {
  const msg = t('Configuración sin nodos o sin relays válidos');
  setStatus(msg);
  setEmpty(chartC, true, msg);
} else if (P) {
  // A relay that finishes or drops changes whether it is still loading: drawn again too
  startPlatform({
    verify: verifyEvent, onPool: p => { platformPool = p; }, onProgress: () => setStatus(),
    onUpdate: () => scheduleRender(), onStatus: () => { setStatus(); scheduleRender(); },
  });
  setStatus();
  scheduleRender();
  // Expires book orders and moves the 24 h window
  setInterval(scheduleRender, 60 * 1000);
} else if (!CONFIG.mostros.length || !CONFIG.relays.length) {
  const msg = CONFIG.fromEnv
    ? t('Configuración sin nodos o sin relays válidos')
    : t('Falta config.js: ejecuta «tasak build» o pasa ?mostro=…&relays=… en la URL');
  setStatus(msg);
  setEmpty(chartC, true, msg);
} else {
  setStatus();
  // The snapshot first (same server: usually milliseconds; it gives up after 8 s): with it, the relays
  // are asked only for the last days. A guest node's starts them itself, once it verifies an order
  if (CONFIG.guestNode) loadGuestSnapshot();
  else loadSnapshot().finally(() => relays.start());
  scheduleRender();
  // If no relay answers, Yadio's API is asked after 15 s (see ensurePrices)
  setTimeout(scheduleRender, 15 * 1000);
  // Expires book orders and the node's prices, and moves the 24 h window
  setInterval(scheduleRender, 60 * 1000);
}
