// Checks a platform's page (?platform=) with and without its server snapshot (api/platforms/<key>.json):
// web/index.html in headless Chrome with a platform of PLATFORMS whose events are signed here with a test
// key, and relays that hold whatever each case says. The snapshot alone draws the page, its signatures
// are verified a batch at a time («verificando…»), a forged event is rejected, the relays are asked only
// for what is newer than its newest verified event (and a newer version of an order takes it out of the
// book), a trade of the shared hour that it lacks is warned, and without a snapshot the relays are asked
// for no more than the window's days.
//
// Usage: node tools/platform-snapshot.mjs   (Node >= 22; Chrome, or CHROME=path; after tasak build)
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
const DAYS = 7;
const sk = generateSecretKey();
const PK = getPublicKey(sk);
const NAME = 'example';

// Events of the platform as the NIP shows them: an internal balance against CUP, one payment method
let n = 0;
const asset = [['c', 'qusd'], ['layer', 'internal'], ['network', 'mainnet'], ['f', 'CUP'], ['pm', 'bank transfer'], ['y', NAME]];
const sign = (created_at, tags, kind = 35353) => finalizeEvent({ kind, created_at, content: '', tags }, sk);
const trade = (at, fa = 4000 + (n % 50) * 10) => sign(at, [['d', `t${n++}`], ['k', n % 2 ? 'sell' : 'buy'], ...asset,
  ['amt', '10'], ['fa', String(fa)], ['executed_at', String(at - 30)], ['z', 'trade']]);
const order = (at, d = `o${n++}`, s = 'pending') => sign(at, [['d', d], ['k', 'sell'], ...asset, ['s', s],
  ['amt', '0'], ['fa', '100', '5000'], ['price', '410'], ['expires_at', String(at + 9 * DAY)], ['z', 'order']]);
const deletion = (at, d) => sign(at, [['a', `35353:${PK}:${d}`], ['k', '35353']], 5);
const dOf = e => e.tags.find(t => t[0] === 'd')[1];

// A trade every 5 min for the 7 days of the window, a trade older than it, two open orders and a
// deleted trade with its deletion
const trades = [];
for (let at = NOW - DAYS * DAY + 600; at <= NOW - 300; at += 300) trades.push(trade(at));
const old = trade(NOW - 10 * DAY);
const open1 = order(NOW - 2 * DAY), open2 = order(NOW - 3 * 3600);
const withdrawn = trade(NOW - DAY);
const its = deletion(NOW - DAY + 60, dOf(withdrawn));
const GENERATED = NOW - 60;
const all = [...trades, old, open1, open2, withdrawn, its];
const newestFirst = l => [...l].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1));
// What the server would serve: the window's trades, the open orders and the deletions of its trades
const snapshot = (events = all.filter(e => e !== old)) => ({ version: 1, generated: GENERATED, days: DAYS, events: newestFirst(events) });
const NEWEST = Math.max(...snapshot().events.map(e => e.created_at));
// The trades the page should count: all but the deleted one, within the window
const shownTrades = l => l.filter(e => e.tags.some(t => t[0] === 'z' && t[1] === 'trade') && e !== withdrawn).map(e => `${PK}:${dOf(e)}`).sort();

const config = (archived = true) => ({
  mostros: ['00000235a3e904cfe1213a8a54d6f1ec1bef7cc6bfaabd6193e82931ccf1366a'], otherMostros: [],
  [archived ? 'platforms' : 'otherPlatforms']: [{ name: NAME, pubkeys: [PK] }],
  relays: ['wss://relay.example.org', 'wss://relay2.example.org'], fiat: '', hiddenPaymentMethods: ['Pruebas', 'Otros'],
  platformSnapshotDays: DAYS, siteName: 'tasaK', rateName: 'Tasa K',
});

// Each case its own configuration: config.js takes the one the case puts in the page
const server = await serve(fileURLToPath(new URL('web', root)),
  { '/config.js': 'window.TASAK_CONFIG = window.TASAK_TEST_CONFIG;\n' },
  { '/shared/': fileURLToPath(new URL('shared', root)) });
const chrome = await openChrome(['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']);
let failed = 0;
const pageErrors = p => p.errors.filter(e => !e.includes('net::ERR_NAME_NOT_RESOLVED'));
const check = (ok, what, got) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ` (got ${JSON.stringify(got)})`}`);
  if (!ok) failed++;
};

// Records, in the page, whether the status ever said «verificando…» and whether the header fit in one line then
const WATCH = `document.addEventListener('DOMContentLoaded', () => new MutationObserver(() => {
  const s = document.getElementById('status').innerText;
  if (!/verificando|verifying/.test(s)) return;
  const t = [...document.querySelector('header').children].filter(e => e.offsetParent).map(e => e.getBoundingClientRect().top);
  window.sawVerifying = { status: s, oneLine: Math.max(...t) - Math.min(...t) < 30 };
}).observe(document.getElementById('status'), { childList: true, characterData: true, subtree: true }));
// And every rate the header showed, in order
window.sawRates = [];
document.addEventListener('DOMContentLoaded', () => new MutationObserver(() => {
  const v = document.getElementById('sTasa').textContent;
  if (v !== '—' && window.sawRates.at(-1) !== v) window.sawRates.push(v);
}).observe(document.getElementById('sTasa'), { childList: true, characterData: true, subtree: true }));`;

async function page({ snap = null, relayEvents = [], relaysDown = false, cutPending = false, cutPendingPaged = false, archived = true, lang = 'es', ready } = {}) {
  const p = await chrome.newPage();
  await p.cmd('Emulation.setTimezoneOverride', { timezoneId: 'America/Havana' });
  await p.cmd('Emulation.setDeviceMetricsOverride', { width: 1500, height: 900, deviceScaleFactor: 1, mobile: false });
  const FIX = { events: relayEvents, relaysDown, cutPending, cutPendingPaged, now: NOW, btcusd: {}, yadio: {}, platformSnapshots: snap ? { [PK]: snap } : {} };
  await p.cmd('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.TASAK_TEST_CONFIG = ${JSON.stringify(config(archived))};(${simulation})(${JSON.stringify(FIX)});${WATCH}`,
  });
  await p.goto(`${server.url}/index.html?lang=${lang}&platform=${NAME}`);
  await p.waitFor(ready ?? 'window.tasak && !tasak.state.verifying && tasak.p2p.docs.size > 0', 60000);
  await p.evaluate('tasak.scheduleRender(), tasak.rendering');
  await new Promise(r => setTimeout(r, 300));
  await p.evaluate('tasak.rendering');
  return p;
}
// The page's state: its trades (not deleted), its book, the status and what it asked the relays
const read = p => p.evaluate(`import('/shared/p2p.js').then(m => ({
  trades: [...tasak.p2p.docs.values()].filter(d => d.doc === 'trade' && !m.isDeleted(d, tasak.p2p.deletions)).map(d => d.key).sort(),
  orders: [...tasak.p2p.docs.values()].filter(d => d.doc === 'order' && !m.isDeleted(d, tasak.p2p.deletions)).length,
  book: [...document.querySelectorAll('#book tr[data-key]')].map(tr => tr.dataset.key),
  bookText: document.getElementById('book').innerText,
  status: document.getElementById('status').innerText, statusTitle: document.getElementById('statusBox').title,
  tasa: document.getElementById('sTasa').textContent,
  snapshotAt: tasak.state.snapshotAt ?? null, rejected: tasak.state.snapshotRejected, missing: tasak.state.snapshotMissing, live: tasak.state.live,
  requests: (window.tasakRequests || []).filter(f => f.kinds?.some(k => k === 35353 || k === 5)),
  fetches: window.tasakFetches || [], saw: window.sawVerifying || null, rates: window.sawRates || [],
}))`);

try {
  // 1. The snapshot alone, no relay answering: the trades of the window (not the deleted one), the open
  //    orders in the book without «Cargando…», «verificando…» while it verifies and then ✓
  let p = await page({ snap: snapshot(), relaysDown: true });
  let s = await read(p);
  check(JSON.stringify(s.trades) === JSON.stringify(shownTrades(snapshot().events)), `the snapshot alone: its ${shownTrades(snapshot().events).length} trades, not the deleted one`, s.trades.length);
  check(s.live === 0 && s.book.length === 2 && !/Cargando/.test(s.bookText), 'its open orders in the book, though no relay is live', { book: s.book, text: s.bookText });
  check(s.tasa !== '—' && /✓/.test(s.status) && /hace 1 min/.test(s.statusTitle) && /últimos 7 días/.test(s.statusTitle), 'the rate, ✓ and the snapshot\'s age once verified', s);
  check(!!s.saw && s.saw.oneLine, '«verificando…» while it verifies, with the header in one line at 1500 px', s.saw);
  check(s.fetches.includes(`/api/platforms/${PK}.json`), 'it asks the server for the key\'s snapshot', s.fetches);
  const title = await p.evaluate(`document.getElementById('rateLabel').title`);
  check(/últimos 7 días, del servidor de este sitio y de los relays/.test(title), 'the rate\'s tooltip says where the trades come from', title);
  check(pageErrors(p).length === 0, 'no console errors', pageErrors(p));
  p.close();

  // The same in English
  p = await page({ snap: snapshot(), relaysDown: true, lang: 'en' });
  s = await read(p);
  check(!!s.saw && /verifying/.test(s.saw.status) && s.saw.oneLine, 'in English: «verifying…», the header in one line', s.saw);
  check(pageErrors(p).length === 0, 'no console errors', pageErrors(p));
  p.close();

  // 2. Snapshot and relays: the relays are asked only from an hour before its newest event (every version
  //    of the orders, not only the pending ones); a trade published after it is added, and an order of
  //    the snapshot taken meanwhile leaves the book
  const later = trade(NOW - 30);
  const taken = order(NOW - 20, dOf(open2), 'success');
  p = await page({ snap: snapshot(), relayEvents: [...all, later, taken], ready: 'window.tasak && !tasak.state.verifying && tasak.state.live > 0' });
  s = await read(p);
  const since = s.requests.filter(f => f.limit).map(f => f.since);
  check(since.length >= 3 && since.every(x => x === NEWEST - 3600), 'the relays are asked only from an hour before the snapshot\'s newest event', since);
  check(s.requests.some(f => f.limit && f['#z']?.[0] === 'order' && !f['#s']), 'every new version of the orders, not only the pending ones', s.requests.filter(f => f['#z']));
  check(s.trades.includes(`${PK}:${dOf(later)}`), 'a trade newer than the snapshot is added', null);
  check(s.book.length === 1 && s.book[0] === `${PK}:${dOf(open1)}`, 'an order taken after the snapshot leaves the book', s.book);
  check(!/faltan/.test(s.status) && s.missing === 0, 'a complete snapshot: no warning', s.status);
  check(pageErrors(p).length === 0, 'no console errors', pageErrors(p));
  p.close();

  // 2a. A relay that brings something new while the snapshot is still being verified (the relays are asked
  //     as soon as its first event is): nothing is drawn with part of the last 24 h, so the header shows
  //     one rate, not several. With many trades in those 24 h, so that verifying them takes a while
  const dense = [];
  for (let at = NOW - DAY; at < NOW - 300; at += 20) dense.push(trade(at + 7));
  const busy = snapshot([...all.filter(e => e !== old), ...dense]);
  p = await page({ snap: busy, relayEvents: [taken], ready: 'window.tasak && !tasak.state.verifying && tasak.state.live > 0' });
  s = await read(p);
  check(s.rates.length === 1 && s.rates[0] === s.tasa, 'a relay answering while it verifies: the rate isn\'t drawn with part of the last 24 h', s.rates);
  check(s.book.length === 1, 'and what the relay brought is there', s.book);
  p.close();

  // 3. A forged event: rejected and counted; one dated in the future (also forged) doesn't decide what
  //    is asked of the relays, only verified events do
  const forged = { ...trades.at(-2), content: 'x' };
  const future = { ...trade(NOW + 30 * DAY), sig: forged.sig };
  p = await page({ snap: snapshot([...all.filter(e => e !== old && e !== trades.at(-2)), forged, future]), relayEvents: [], ready: 'window.tasak && !tasak.state.verifying && tasak.state.live > 0' });
  s = await read(p);
  check(s.rejected === 2 && /2 rechazados/.test(s.status), 'forged events of the snapshot are rejected and counted', { rejected: s.rejected, status: s.status });
  check(!s.trades.includes(`${PK}:${dOf(forged)}`) && !s.trades.includes(`${PK}:${dOf(future)}`), 'and not shown', null);
  const sinceForged = s.requests.filter(f => f.limit).map(f => f.since);
  check(sinceForged.length > 0 && sinceForged.every(x => x === NEWEST - 3600), 'the relays are asked from its newest verified event, not the forged one', sinceForged);
  p.close();

  // 4. A snapshot that lacks a trade of the hour the relays also send: warned, and shown anyway
  const lacking = trades.find(e => e.created_at > NEWEST - 3600 && e.created_at < GENERATED - 300);
  p = await page({ snap: snapshot(all.filter(e => e !== old && e !== lacking)), relayEvents: all, ready: 'window.tasak && !tasak.state.verifying && tasak.state.live > 0' });
  s = await read(p);
  check(/faltan 1/.test(s.status) && /de la hora anterior/.test(s.statusTitle), 'a snapshot missing a trade of the shared hour: warned', s.status);
  check(s.trades.includes(`${PK}:${dOf(lacking)}`), 'the missing trade is shown', null);
  p.close();

  // 5. No snapshot (404): the relays alone, the trades and deletions no further back than the window, the
  //    open orders whole; the trade older than the window isn't there
  p = await page({ snap: null, relayEvents: all, ready: 'window.tasak && tasak.state.live > 0 && !tasak.state.loading' });
  s = await read(p);
  const hist = s.requests.filter(f => f.limit);
  const windowFrom = NOW - DAYS * DAY;
  check(hist.filter(f => !f['#s']).every(f => f.since === windowFrom) && hist.some(f => f.kinds.includes(5)), 'without a snapshot: trades and deletions from the window\'s start', hist.map(f => f.since));
  check(hist.filter(f => f['#s']).length > 0 && hist.filter(f => f['#s']).every(f => f.since == null), 'and the open orders whole', hist.filter(f => f['#s']));
  check(JSON.stringify(s.trades) === JSON.stringify(shownTrades(all.filter(e => e !== old))), 'the window\'s trades, not the older one', s.trades.length);
  check(/últimos 7 días y órdenes abiertas que guardan los relays/.test(s.statusTitle) && !/verificando/.test(s.status), 'its status says what it read from the relays', s.statusTitle);
  check(pageErrors(p).filter(e => !/404/.test(e)).length === 0, 'no console errors but the 404', pageErrors(p));
  p.close();

  // 5a. No snapshot and a relay that gives up on the available orders («Scan timeout»): the trades come
  //     anyway (starting again would end at the same error, and the page would never get to them), and
  //     the orders are asked for by their state alone (two tags at once is what a relay gives up on)
  p = await page({ snap: null, relayEvents: all, cutPending: true, ready: 'window.tasak && tasak.state.live > 0 && !tasak.state.loading' });
  s = await read(p);
  check(JSON.stringify(s.trades) === JSON.stringify(shownTrades(all.filter(e => e !== old))) && s.tasa !== '—', 'a relay that cuts the open orders short: the trades and the rate come anyway', [s.trades.length, s.tasa]);
  check(s.requests.filter(f => f['#s']).every(f => !f['#z']), 'the open orders are asked for by their state alone', s.requests.filter(f => f['#s']));
  p.close();

  // 5b. No snapshot, and an open order older than the window that was withdrawn before it too, which the
  //     relay still holds: its deletion is asked for as well, so it isn't in the book
  const oldOrder = order(NOW - 8 * DAY), withdrawn = deletion(NOW - 8 * DAY + 60, dOf(oldOrder));
  p = await page({ snap: null, relayEvents: [...all, oldOrder, withdrawn], ready: 'window.tasak && tasak.state.live > 0 && !tasak.state.loading' });
  s = await read(p);
  check(!s.book.includes(`${PK}:${dOf(oldOrder)}`) && s.book.length > 0, 'an order withdrawn before the window isn\'t in the book', s.book);
  check(s.requests.filter(f => f.limit && f.kinds.includes(35353) && !f['#s']).every(f => f.since === windowFrom), 'and the trades are still asked for the window only', null);
  p.close();

  // 5c. A passing error on the open orders (each relay cuts them once): asked for again after the trades,
  //     so the book has them; and something that isn't an order but carries that state isn't taken from
  //     that query (a trade older than the window would get past it)
  const oddTrade = sign(NOW - 9 * DAY, [['d', 'odd'], ['k', 'sell'], ...asset, ['s', 'pending'],
    ['amt', '10'], ['fa', '4000'], ['executed_at', String(NOW - 9 * DAY - 30)], ['z', 'trade']]);
  p = await page({ snap: null, relayEvents: [...all, oddTrade], cutPending: 2, ready: 'window.tasak && tasak.state.live > 1 && !tasak.state.loading' });
  s = await read(p);
  check(s.book.length === 2, 'a passing error on the open orders: asked for again, the book has them', s.book);
  check(!s.trades.includes(`${PK}:odd`) && s.trades.length > 0, 'a trade with a pending state isn\'t taken from the orders\' query', s.trades.length);
  const delSince = s.requests.filter(f => f.limit && f.kinds.includes(5)).map(f => f.since);
  check(delSince.length > 0 && delSince.every(x => x === windowFrom), 'and it doesn\'t take the deletions further back than the window', delSince);
  p.close();

  // 5e. More open orders than a page, and each relay cuts them once after the first page: asked for again
  //     after the trades, whole (what the first attempt brought doesn't end the second one at its first page)
  const many = Array.from({ length: 320 }, (_, i) => order(NOW - 3 * DAY + i * 60));
  p = await page({ snap: null, relayEvents: [...all, ...many], cutPendingPaged: true, ready: 'window.tasak && tasak.state.live > 1 && !tasak.state.loading' });
  s = await read(p);
  check(s.orders === 322, 'open orders cut after a page: asked for again, all of them', s.orders);
  p.close();

  // 5f. Each relay cuts the open orders twice (so it asks for its whole history again on reconnecting),
  //     then drops; an order is taken meanwhile, more than a minute before it comes back: it leaves the book
  p = await page({ snap: null, relayEvents: all, cutPendingPaged: 2, ready: 'window.tasak && tasak.state.live > 1 && !tasak.state.loading' });
  s = await read(p);
  const openKey = `${PK}:${dOf(open2)}`;
  check(s.book.includes(openKey), 'before the relays drop, the order is in the book', s.book);
  await p.evaluate(`tasakAdd(${JSON.stringify(order(NOW - 120, dOf(open2), 'success'))}); tasakDrop()`);
  await p.waitFor('tasak.state.live > 1 && !tasak.state.loading', 60000);
  await p.evaluate('tasak.scheduleRender(), tasak.rendering');
  s = await read(p);
  check(!s.book.includes(openKey) && s.book.length === 1, 'an order taken while the relays were down leaves the book on reconnecting', s.book);
  check(pageErrors(p).filter(e => !/404/.test(e)).length === 0, 'no console errors but the 404', pageErrors(p));
  p.close();

  // 5d. A snapshot older than its own window (left in web/ by a server that no longer runs): not used
  p = await page({ snap: { ...snapshot(), generated: NOW - DAYS * DAY - 60 }, relayEvents: all, ready: 'window.tasak && tasak.state.live > 0 && !tasak.state.loading' });
  s = await read(p);
  check(s.requests.filter(f => f.limit && f.kinds.includes(35353) && !f['#s']).every(f => f.since === windowFrom) && !/verificando/.test(s.status) && !s.snapshotAt, 'a snapshot older than its window isn\'t used: the relays, for the window', s.status);
  p.close();

  // 6. A platform of OTHER_PLATFORMS: no snapshot asked for, the same window
  p = await page({ snap: snapshot(), archived: false, relayEvents: all, ready: 'window.tasak && tasak.state.live > 0 && !tasak.state.loading' });
  s = await read(p);
  check(!s.fetches.some(f => f.includes('/api/platforms/')), 'OTHER_PLATFORMS: its snapshot isn\'t asked for', s.fetches);
  check(s.requests.filter(f => f.limit && !f['#s']).every(f => f.since === windowFrom), 'and the relays are asked for the window only', null);
  check(/últimos 7 días que guardan los relays/.test(await p.evaluate(`document.getElementById('rateLabel').title`)), 'its rate\'s tooltip says the relays', null);
  check(pageErrors(p).length === 0, 'no console errors', pageErrors(p));
  p.close();
} finally {
  chrome.close();
  server.close();
}
console.log(failed ? `${failed} checks failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
