// Page of a P2P platform (?platform=, PLATFORMS and OTHER_PLATFORMS of .env): its orders and trades of
// other assets (kind 35353), verified in this browser. Those of PLATFORMS come first from the server's
// snapshot (api/platforms/<key>.json: the trades of the last days and the open orders) and then from the
// relays, only what is newer; the others, and any without a snapshot, from the relays, no further back
// than those days. The logic comes from shared/p2p.js; this module keeps the platform's events and gives
// the trades and the book with the page's filters. Its rate is per asset, currency and payment method,
// from its trades only, and this site doesn't sign it.
import { parseP2P, parseDeletion, newerDoc, isDeleted, p2pTrades, p2pBook, p2pAssets, p2pMostUsedFiat, p2pPmStats, defaultP2PMethod } from '../shared/p2p.js';
import { hiddenSet, isHidden, TESTS } from '../shared/payment-methods.js';
import { createPlatformPool } from './nostr-client.js';
import { fetchKeySnapshot, verifyInBatches } from './snapshot.js';
import { state } from './state.js';

export const P = CONFIG.platform;
// The methods that are never chosen by default (PLATFORM_HIDDEN_PAYMENT_METHODS, and always the test
// orders); the visitor can still choose them
export const P_HIDDEN = hiddenSet([...(P?.hiddenPaymentMethods || []), TESTS]);

export const p2p = {
  docs: new Map(),        // pubkey:d -> newest valid version of the order or trade
  deletions: new Map(),   // pubkey:d -> newest deletion request's created_at (NIP-09)
  ignored: new Set(),     // ids of the events that don't follow the NIP
  known: new Set(),       // ids of the events already checked and kept, from the snapshot or the relays
};

// Returns true if the event changed what can be shown
function add(ev) {
  if (ev.kind === 0) {
    let c;
    try { c = JSON.parse(ev.content); } catch { return false; }
    const prev = state.profiles.get(ev.pubkey);
    if (prev?.ts >= ev.created_at) return false;
    state.profiles.set(ev.pubkey, {
      ts: ev.created_at,
      name: typeof c?.name === 'string' ? c.name : '',
      picture: typeof c?.picture === 'string' ? c.picture : '',
      nip05: typeof c?.nip05 === 'string' ? c.nip05 : '',
    });
    return true;
  }
  if (ev.kind === 5) {
    let changed = false;
    for (const { key, ts } of parseDeletion(ev)) {
      if ((p2p.deletions.get(key) ?? -1) >= ts) continue;
      p2p.deletions.set(key, ts);
      changed = true;
    }
    return changed;
  }
  const d = parseP2P(ev);
  if (!d) { p2p.ignored.add(ev.id); return false; }
  const prev = p2p.docs.get(d.key);
  if (prev && !newerDoc(d, prev)) return false;
  p2p.docs.set(d.key, d);
  return true;
}

// Starts the platform's data: its snapshot if the server archives it (PLATFORMS), and the relays.
// `onPool(pool)` gets the relays' connection once it exists: with a snapshot, as soon as its newest event
// is verified (the relays are asked only for what is newer than a verified event, never than one taken on
// trust: a forged date would leave the page without the relays' news). `onProgress()`: another batch of
// the snapshot verified (only the status changes)
export function startPlatform({ verify, onUpdate, onStatus, onProgress, onPool }) {
  const windowFrom = () => Math.floor(Date.now() / 1000 - CONFIG.platformSnapshotDays * 86400);
  const open = opts => {
    const pool = createPlatformPool({
      urls: CONFIG.relays, author: P.key, verify, has: id => p2p.known.has(id),
      onEvent: ev => { p2p.known.add(ev.id); return add(ev); }, onUpdate, onStatus, ...opts,
    });
    onPool(pool);
    pool.start();
  };
  if (!P.archived) return open({ historyFrom: windowFrom() });
  fetchKeySnapshot('platforms', P.key).then(snap => {
    if (!snap) return open({ historyFrom: windowFrom() });
    state.snapshotAt = snap.generated;
    state.snapshotDays = snap.days;
    // The trades it has (pubkey:d), to warn if the relays bring one it lacks
    state.snapshotKeys = new Set(snap.events.filter(e => e?.kind === 35353 && e.tags?.some?.(t => t[0] === 'z' && t[1] === 'trade'))
      .map(e => e.pubkey + ':' + e.tags.find(t => t[0] === 'd')?.[1]));
    state.verifying = { done: 0, total: snap.events.length, day: false };
    let newest = 0, drawn = 0;
    onStatus();
    verifyInBatches(snap.events, {
      check(ev) {
        if (p2p.known.has(ev.id) || ev.pubkey !== P.key || (ev.kind !== 35353 && ev.kind !== 5)) return false;
        if (verify && !verify(ev)) { state.snapshotRejected++; return false; }
        return true;
      },
      take(ev) { p2p.known.add(ev.id); add(ev); },
      first(ev) {
        newest = ev?.created_at ?? 0;
        // From an hour before it, as on a reconnection; with nothing to verify, as without a snapshot
        state.relaysFrom = newest ? newest - 3600 : windowFrom();
        open(newest ? { resumeFrom: newest } : { historyFrom: windowFrom() });
      },
      batch(done, total, last) {
        state.verifying.done = done;
        // The last 24 h already give the rate: drawn once they are verified (not before, or the rate of
        // part of them would show and then change), the rest now and then while it goes on
        const day = !state.verifying.day && (done === total || (last && last.created_at < newest - 86400));
        if (day) state.verifying.day = true;
        if (day || (state.verifying.day && performance.now() - drawn > 500)) { drawn = performance.now(); onUpdate(); }
        onProgress();
      },
      done() { state.verifying = null; onUpdate(); onStatus(); },
    });
  });
}

// Trades of the hour the relays and the snapshot share (the relays are asked only from an hour before its
// newest event) that the snapshot doesn't have: verifying its signatures doesn't prove it has them all.
// Not those of the last minutes before it: the server hadn't seen them yet
export function platformMissing() {
  if (!state.snapshotKeys || state.verifying) return 0;
  let n = 0;
  for (const d of p2p.docs.values()) {
    if (d.doc === 'trade' && !isDeleted(d, p2p.deletions) && d.ts >= state.relaysFrom && d.ts < state.snapshotAt - 120
      && !state.snapshotKeys.has(d.key)) n++;
  }
  return n;
}

const docs = () => [...p2p.docs.values()];
const now = () => Date.now() / 1000;

const filters = () => ({ asset: state.asset, fiat: state.fiat, pmSel: state.pmSel });
// Trades of the chosen currency, asset and method (one only: each method is a market with its own price)
export const platformTrades = () => p2pTrades(docs(), p2p.deletions, filters());
export const platformBook = () => p2pBook(docs(), p2p.deletions, filters(), now());

// The filters' choices: the currency (the most traded one unless chosen), the asset (the most traded one
// in that currency) and one payment method (the most traded one that isn't hidden, unless chosen).
// Returns the methods' stats ({ key, done, open }) and the currencies, for the bar
export function syncPlatformFilters() {
  const all = docs();
  const fiats = [...new Set(all.filter(d => d.fiat).map(d => d.fiat))].sort();
  if (state.fiatAuto && fiats.length) {
    const best = p2pMostUsedFiat(all, p2p.deletions, now());
    if (best && best !== state.fiat) { state.fiat = best; state.pmSel = null; state.pmKnown = null; state.assetAuto = true; }
  }
  if (state.fiat && !fiats.includes(state.fiat)) fiats.unshift(state.fiat);
  const prevAsset = state.asset;
  state.assets = p2pAssets(all, p2p.deletions, state.fiat, now());
  if (state.assets.length && (state.assetAuto || !state.assets.some(a => a.id === state.asset))) {
    state.asset = state.assets[0].id;
  }
  if (state.asset !== prevAsset) state.pmChosen = false;
  // The methods by their trades and open orders, the hidden ones last
  const stats = p2pPmStats(all, p2p.deletions, { asset: state.asset, fiat: state.fiat }, now())
    .sort((a, b) => isHidden(a.key, P_HIDDEN) - isHidden(b.key, P_HIDDEN));
  const chosen = state.pmChosen && [...(state.pmSel || [])][0];
  const method = chosen && stats.some(s => s.key === chosen) ? chosen : defaultP2PMethod(stats, k => isHidden(k, P_HIDDEN));
  if (!chosen || method !== chosen) state.pmChosen = false;
  state.pmSel = new Set(method ? [method] : []);
  return { stats, fiats };
}

// The chosen method, or null
export const platformMethod = () => [...(state.pmSel || [])][0] ?? null;

// The page of a platform's pubkey, keeping only the language of the URL
export function platformUrl(name, key) {
  const q = new URLSearchParams({ platform: name });
  if (key) q.set('key', window.NostrTools?.nip19?.npubEncode(key) || key);
  const lang = new URLSearchParams(location.search).get('lang');
  if (lang) q.set('lang', lang);
  return location.pathname + '?' + q;
}
