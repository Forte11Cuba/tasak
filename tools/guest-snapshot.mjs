// Checks a guest node's page (?mostro=<a node of OTHER_MOSTRO_PUBKEYS>) with and without its server snapshot
// (api/nodes/<key>.json): web/index.html in headless Chrome with a node whose events are signed here with a
// test key, and relays that hold whatever each case says. The snapshot alone draws the page, its orders are
// verified a batch at a time («verificando…») after its information (how long its orders last decides what
// is asked of the relays), a forged event is rejected, the relays are asked for the same days as with the
// site's nodes (or from an hour before its newest order if the server fell further behind), a completed
// order of those days that it lacks is warned, and without a snapshot, or for any other node, the relays
// alone as before.
//
// Usage: node tools/guest-snapshot.mjs   (Node >= 22; Chrome, or CHROME=path; after tasak build)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';
import { serve, openChrome } from './cdp.mjs';
import { simulation } from './simulation.mjs';

const root = new URL('../', import.meta.url);
runInThisContext(readFileSync(new URL('web/vendor/nostr-tools-2.25.2.bundle.min.js', root), 'utf8')
  + ';globalThis.NostrTools = NostrTools;');
const { generateSecretKey, getPublicKey, finalizeEvent } = globalThis.NostrTools;

const DAY = 86400;
const NOW = Math.floor(Date.UTC(2026, 11, 18, 12) / 1000);
const DAYS = 30;
const sk = generateSecretKey();
const PK = getPublicKey(sk);
const SITE = getPublicKey(generateSecretKey());
const OTHER = getPublicKey(generateSecretKey());
// Its orders last longer than the 7 days the relays are asked for: the period follows them
const EXPIRATION_HOURS = 200;
const RELAYS_FROM = NOW - (EXPIRATION_HOURS + 1) * 3600;

// Orders as Mostro publishes them (NIP-69): each version replaces the previous one
let n = 0;
const sign = (created_at, tags, kind = 38383, content = '') => finalizeEvent({ kind, created_at, content, tags }, sk);
const version = (d, s, at, fa = 40000 + (n % 50) * 100) => sign(at, [['d', d], ['k', n % 2 ? 'sell' : 'buy'], ['f', 'CUP'],
  ['s', s], ['amt', s === 'pending' ? '0' : '10000'], ['fa', String(fa)], ['premium', '2'], ['pm', 'Transfermovil'],
  ['expires_at', String(at + EXPIRATION_HOURS * 3600)], ['y', 'mostro']]);
// A completed order: its pending, in-progress and success versions
const completed = at => { const d = `c${n++}`; return [version(d, 'pending', at - 600), version(d, 'in-progress', at - 300), version(d, 'success', at)]; };
const dOf = e => e.tags.find(t => t[0] === 'd')[1];
const keyOf = e => `${PK}:${dOf(e)}`;
const isSuccess = e => e.tags.some(t => t[0] === 's' && t[1] === 'success');

// Its information (republished now: newer than any order) and profile
const info = sign(NOW - 120, [['d', PK], ['expiration_hours', String(EXPIRATION_HOURS)], ['fee', '0.006']], 38385);
const profile = sign(NOW - 40 * DAY, [], 0, JSON.stringify({ name: 'Invitado' }));
// An order completed every 6 h for the 30 days of the window, one open order older than the 7 days, and
// one completed before the window
const history = [];
for (let at = NOW - DAYS * DAY + 3600; at <= NOW - 1800; at += 6 * 3600) history.push(...completed(at));
const open = version(`o${n++}`, 'pending', NOW - 8 * DAY);
const GENERATED = NOW - 60;
const newestFirst = l => [...l].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1));
// What the server would serve: every version of the window's completed orders, its information and profile
const snapshot = (orders = history, extra = { generated: GENERATED }) =>
  ({ version: 1, generated: GENERATED, days: DAYS, events: newestFirst([...orders, info, profile]), ...extra });
const NEWEST = Math.max(...history.map(e => e.created_at));
const doneKeys = l => [...new Set(l.filter(isSuccess).map(keyOf))].sort();
// Coinbase: the same BTC/USD every hour
const btcusd = {};
for (let t = Math.floor((NOW - 45 * DAY) / 3600) * 3600; t <= NOW; t += 3600) btcusd[t] = 100000;

const config = {
  mostros: [SITE], otherMostros: [PK], relays: ['wss://relay.example.org', 'wss://relay2.example.org'], fiat: 'CUP',
  hiddenPaymentMethods: ['Pruebas', 'Otros'], platformSnapshotDays: 7, siteName: 'tasaK', rateName: 'Tasa K',
};
const server = await serve(fileURLToPath(new URL('web', root)),
  { '/config.js': `window.TASAK_CONFIG = ${JSON.stringify(config)};\n` },
  { '/shared/': fileURLToPath(new URL('shared', root)) });
const chrome = await openChrome(['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']);
let failed = 0;
const pageErrors = p => p.errors.filter(e => !e.includes('net::ERR_NAME_NOT_RESOLVED'));
const check = (ok, what, got) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ` (got ${JSON.stringify(got)})`}`);
  if (!ok) failed++;
};

// Records, in the page, whether the status ever said «verificando…» and whether the header fit in one line
// then, and every rate the header showed, in order
const WATCH = `document.addEventListener('DOMContentLoaded', () => new MutationObserver(() => {
  const s = document.getElementById('status').innerText;
  if (!/verificando|verifying/.test(s)) return;
  const t = [...document.querySelector('header').children].filter(e => e.offsetParent).map(e => e.getBoundingClientRect().top);
  window.sawVerifying = { status: s, oneLine: Math.max(...t) - Math.min(...t) < 30,
    name: document.querySelector('#nodeSummary .name')?.textContent || '' };
}).observe(document.getElementById('status'), { childList: true, characterData: true, subtree: true }));
window.sawRates = [];
document.addEventListener('DOMContentLoaded', () => new MutationObserver(() => {
  const v = document.getElementById('sTasa').textContent;
  if (v !== '—' && window.sawRates.at(-1) !== v) window.sawRates.push(v);
}).observe(document.getElementById('sTasa'), { childList: true, characterData: true, subtree: true }));`;

const VERIFIED = 'window.tasak && !tasak.state.verifying && tasak.state.orders.size > 0';
const LIVE = `${VERIFIED} && tasak.state.live > 0`;
async function page({ snap = null, relayEvents = [], relaysDown = false, node = PK, lang = 'es', ready = VERIFIED } = {}) {
  const p = await chrome.newPage();
  await p.cmd('Emulation.setTimezoneOverride', { timezoneId: 'America/Havana' });
  await p.cmd('Emulation.setDeviceMetricsOverride', { width: 1500, height: 900, deviceScaleFactor: 1, mobile: false });
  const yadio = JSON.parse(readFileSync(new URL('shared/test/fixtures/yadio.json', root), 'utf8'));
  const FIX = { events: relayEvents, relaysDown, now: NOW, btcusd, yadio, nodeSnapshots: snap ? { [PK]: snap } : {} };
  await p.cmd('Page.addScriptToEvaluateOnNewDocument', { source: `(${simulation})(${JSON.stringify(FIX)});${WATCH}` });
  await p.goto(`${server.url}/index.html?lang=${lang}${node ? `&mostro=${node}` : ''}`);
  await p.waitFor(ready, 60000);
  await p.evaluate('tasak.scheduleRender(), tasak.rendering');
  await new Promise(r => setTimeout(r, 300));
  await p.evaluate('tasak.rendering');
  return p;
}
const read = p => p.evaluate(`({
  done: [...tasak.state.orders.values()].filter(o => o.status === 'success').map(o => o.key).sort(),
  book: [...document.querySelectorAll('#book tr[data-key]')].map(tr => tr.dataset.key),
  status: document.getElementById('status').innerText, statusTitle: document.getElementById('statusBox').title,
  tasa: document.getElementById('sTasa').textContent, name: document.querySelector('.node-names')?.textContent || '',
  snapshotAt: tasak.state.snapshotAt ?? null, rejected: tasak.state.snapshotRejected, missing: tasak.state.snapshotMissing, live: tasak.state.live,
  history: (window.tasakRequests || []).filter(f => f.kinds?.includes(38383) && f.limit),
  fetches: window.tasakFetches || [], saw: window.sawVerifying || null, rates: window.sawRates || [],
})`);

try {
  // 1. The snapshot alone, no relay answering: its completed orders and the rate, «verificando…» while it
  //    verifies and then ✓, the status and the rate's tooltip say where the orders come from
  let p = await page({ snap: snapshot(), relaysDown: true });
  let s = await read(p);
  check(JSON.stringify(s.done) === JSON.stringify(doneKeys(history)), `the snapshot alone: its ${doneKeys(history).length} completed orders`, s.done.length);
  check(s.tasa !== '—' && /✓/.test(s.status), 'the rate and ✓ once verified', s);
  check(/hace 1 min: órdenes completadas de los últimos 30 días/.test(s.statusTitle), 'the status says the server\'s data and its days', s.statusTitle);
  check(!!s.saw && s.saw.oneLine, '«verificando…» while it verifies, with the header in one line at 1500 px', s.saw);
  check(s.saw?.name === 'Invitado', 'the node\'s name from its profile while it verifies', s.saw);
  check(s.fetches.includes(`/api/nodes/${PK}.json`) && !s.fetches.includes('/api/snapshot.json'), 'it asks the server for the node\'s snapshot, not the site\'s', s.fetches);
  const title = await p.evaluate(`document.getElementById('rateLabel').title`);
  check(/órdenes firmadas, del servidor de este sitio y de los relays/.test(title), 'the rate\'s tooltip says where the orders come from', title);
  check(pageErrors(p).length === 0, 'no console errors', pageErrors(p));
  p.close();

  // The same in English
  p = await page({ snap: snapshot(), relaysDown: true, lang: 'en' });
  s = await read(p);
  check(!!s.saw && /verifying/.test(s.saw.status) && s.saw.oneLine, 'in English: «verifying…», the header in one line', s.saw);
  check(pageErrors(p).length === 0, 'no console errors', pageErrors(p));
  p.close();

  // 2. Snapshot and relays: asked for the period of the site's nodes, which its information makes longer
  //    than 7 days (verified before the orders); an open order older than 7 days is in the book, and an
  //    order completed after the snapshot is added
  const later = completed(NOW - 30);
  p = await page({ snap: snapshot(), relayEvents: [...history, open, ...later], ready: LIVE });
  s = await read(p);
  const since = s.history.map(f => f.since);
  check(since.length >= 2 && since.every(x => x === RELAYS_FROM), 'the relays are asked from the period its orders last (expiration_hours)', since);
  check(s.book.includes(keyOf(open)), 'an open order older than 7 days is in the book', s.book);
  check(s.done.includes(keyOf(later[2])), 'an order completed after the snapshot is added', null);
  check(!/faltan/.test(s.status) && s.missing === 0, 'a complete snapshot: no warning', s.status);
  check(pageErrors(p).length === 0, 'no console errors', pageErrors(p));
  p.close();

  // 2a. A relay that answers while the snapshot is still being verified, with many orders in the last
  //     24 h: nothing is drawn with part of them, so the header shows one rate, not several
  const dense = [];
  for (let at = NOW - DAY; at < NOW - 600; at += 60) dense.push(...completed(at));
  p = await page({ snap: snapshot([...history, ...dense]), relayEvents: [open], ready: LIVE });
  s = await read(p);
  check(s.rates.length === 1 && s.rates[0] === s.tasa, 'a relay answering while it verifies: the rate isn\'t drawn with part of the last 24 h', s.rates);
  p.close();

  // 2b. A quiet node: its last order three days ago and its information republished now. The 24 h are
  //     counted from its newest order, so the rate is drawn once, with all of them
  const quiet = [];
  for (let at = NOW - 4 * DAY; at < NOW - 3 * DAY; at += 60) quiet.push(...completed(at));
  p = await page({ snap: snapshot(quiet), relaysDown: true });
  s = await read(p);
  check(s.rates.length === 1 && s.rates[0] === s.tasa && s.tasa !== '—', 'a quiet node: one rate, of its last 24 h of orders', s.rates);
  p.close();

  // 3. A forged event: rejected and counted; one dated in the future (also forged) doesn't decide what
  //    is asked of the relays, only verified events do
  const lastSuccess = history.filter(isSuccess).at(-1);
  const forged = { ...lastSuccess, content: 'x' };
  const future = { ...version('f', 'success', NOW + 20 * DAY), sig: forged.sig };
  const stale = completed(NOW - 10 * DAY);
  // The server's archive fell behind: its newest order ten days old, more than the period the relays are
  // asked for
  p = await page({ snap: snapshot([...stale, forged, future]), relayEvents: [], ready: LIVE });
  s = await read(p);
  check(s.rejected === 2 && /2 rechazados/.test(s.status), 'forged events of the snapshot are rejected and counted', { rejected: s.rejected, status: s.status });
  check(!s.done.includes(keyOf(future)), 'and not shown', s.done);
  const sinceStale = s.history.map(f => f.since);
  check(sinceStale.length > 0 && sinceStale.every(x => x === stale[2].created_at - 3600), 'a server behind: the relays are asked from an hour before its newest verified order, not the forged one', sinceStale);
  p.close();

  // 4. A snapshot that lacks an order completed in the period the relays also send: warned, shown anyway
  const lacking = history.filter(isSuccess).find(e => e.created_at > NOW - 2 * DAY);
  const withoutIt = history.filter(e => dOf(e) !== dOf(lacking));
  p = await page({ snap: snapshot(withoutIt), relayEvents: history, ready: LIVE });
  s = await read(p);
  check(/faltan 1/.test(s.status), 'a snapshot missing a completed order the relays have: warned', s.status);
  check(s.done.includes(keyOf(lacking)), 'the missing order is shown', null);
  p.close();

  // 4b. A snapshot of fewer days than the relays' period (GUEST_SNAPSHOT_DAYS=1): an order older than its
  //     window that the relays bring isn't missing
  const oneDay = history.filter(e => history.some(s => isSuccess(s) && dOf(s) === dOf(e) && s.created_at >= GENERATED - DAY));
  p = await page({ snap: snapshot(oneDay, { days: 1 }), relayEvents: history, ready: LIVE });
  s = await read(p);
  check(!/faltan/.test(s.status) && s.missing === 0, 'a snapshot of one day: the older orders of the relays aren\'t missing', s.status);
  p.close();

  // 4a. A snapshot without orders (a guest added lately, or quiet for the whole window), no relay
  //     answering: still loading, not «no orders»
  p = await page({ snap: snapshot([]), relaysDown: true, ready: 'window.tasak && tasak.state.snapshotAt > 0 && !tasak.state.verifying' });
  s = await read(p);
  check(await p.evaluate('tasak.state.loading') && s.tasa === '—', 'a snapshot without orders: still loading until the relays answer', s.tasa);
  p.close();

  // 5. No snapshot (404): the relays alone, their whole history, as before
  p = await page({ snap: null, relayEvents: [...history, open], ready: LIVE });
  s = await read(p);
  check(s.history.length > 0 && s.history.every(f => f.since == null), 'without a snapshot: the relays\' whole history', s.history.map(f => f.since));
  check(!s.snapshotAt && !/verificando|Datos del servidor/.test(s.status + s.statusTitle), 'and no server data in the status', s.statusTitle);
  check(pageErrors(p).filter(e => !/404/.test(e)).length === 0, 'no console errors but the 404', pageErrors(p));
  p.close();

  // 5a. A snapshot older than its own window (left in web/ by a server that no longer runs): not used
  p = await page({ snap: snapshot(history, { generated: NOW - DAYS * DAY - 60 }), relayEvents: history, ready: LIVE });
  s = await read(p);
  check(!s.snapshotAt && s.history.every(f => f.since == null), 'a snapshot older than its window isn\'t used', s.history.map(f => f.since));
  p.close();

  // 6. Another node in the URL, not a guest of the .env: no snapshot asked for
  p = await page({ snap: snapshot(), node: OTHER, relayEvents: [], ready: 'window.tasak && tasak.state.live > 0' });
  s = await read(p);
  check(!s.fetches.some(f => f.includes('/api/')), 'a node not of the .env: nothing asked of the server', s.fetches);
  check(/con sus órdenes de los relays/.test(await p.evaluate(`document.getElementById('rateLabel').title`)), 'its rate\'s tooltip says the relays', null);
  p.close();

  // 7. The site's own page: its snapshot, not the guest's
  p = await page({ snap: snapshot(), node: '', relayEvents: [], ready: 'window.tasak && tasak.state.live > 0' });
  s = await read(p);
  check(!s.fetches.some(f => f.includes('/api/nodes/')) && s.fetches.includes('/api/snapshot.json'), 'the site\'s page doesn\'t ask for a guest\'s snapshot', s.fetches);
  p.close();
} finally {
  chrome.close();
  server.close();
}
console.log(failed ? `${failed} checks failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
