// The server's snapshot (api/snapshot.json, written by tasak every 5 minutes): what the page needs to
// draw at once instead of waiting for the relays. Nothing in it is taken on trust that can be checked:
// its events go through the same checks as those of the relays (author, kind, signature), and the Tasa K
// counts only if the key in config.js signed it. What can't be checked is marked: the orders that are
// only in the node's database (unsigned) and each order's BTC/USD (the server's sources). Without a
// server, or if it fails, the page works as before, with the relays alone.
import { pmKey, NO_METHOD } from '../shared/payment-methods.js';

export const SNAPSHOT_URL = 'api/snapshot.json';

// The snapshot, or null if there is none (static site), it doesn't answer in `ms` or it isn't one we know
export async function fetchSnapshot(url = SNAPSHOT_URL, ms = 8000) {
  try {
    const res = await fetch(url, { cache: 'no-cache', signal: AbortSignal.timeout(ms) });
    if (!res.ok) return null;
    const snap = await res.json();
    return snap?.version === 1 && Array.isArray(snap.events) ? snap : null;
  } catch { return null; }
}

// The snapshot of a key: of a platform's (api/platforms/<hex>.json, PLATFORMS only: its trades of the last
// `days` days, its open orders and the deletions of those trades) or of a guest node (api/nodes/<hex>.json,
// OTHER_MOSTRO_PUBKEYS: every version of its orders completed in the last `days` days and its profile,
// relays and information), newest first. It may be larger than the site's (a busy platform publishes
// about a thousand trades a day): more time to download it. One older than its own window isn't used:
// nothing of it is in the window any more, and nobody is writing it (a file left in web/ by a server that
// no longer runs, published with a static site)
export async function fetchKeySnapshot(folder, key) {
  if (!/^[0-9a-f]{64}$/.test(key) || !['platforms', 'nodes'].includes(folder)) return null;
  const snap = await fetchSnapshot(`api/${folder}/${key}.json`, 20000);
  if (!snap || !Number.isInteger(snap.days) || snap.days < 1 || !Number.isFinite(snap.generated)) return null;
  return snap.generated >= Date.now() / 1000 - snap.days * 86400 ? snap : null;
}

// Verifies the events of a snapshot without blocking the page: newest first, in batches of at most
// BATCH_MS, each one a task of its own (setTimeout), so the page draws and answers in between. Measured
// with performance.now(), not Date (the checks in tools/ freeze Date). `check(ev)` says whether it is
// accepted (author, kind, signature: the expensive part) and `take(ev)` keeps it; `first(ev)` is called
// once, with the first one accepted (null if none), `batch(done, total, last)` after each batch (`last`:
// the last event looked at) and `done()` at the end
const BATCH_MS = 30;
export function verifyInBatches(events, { check, take, first, batch, done }) {
  const list = events.filter(ev => ev && typeof ev === 'object')
    .sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0));
  let i = 0, firstSeen = false;
  const step = () => {
    const end = performance.now() + BATCH_MS;
    while (i < list.length) {
      const ev = list[i++];
      if (check(ev)) {
        take(ev);
        if (!firstSeen) { firstSeen = true; first(ev); }
      }
      if (performance.now() >= end) break;
    }
    if (!firstSeen && i >= list.length) { firstSeen = true; first(null); }
    batch(i, list.length, list[i - 1] ?? null);
    if (i < list.length) setTimeout(step);
    else done();
  };
  setTimeout(step);
}

// The signed Tasa K of an event, or null if it isn't one signed by `pubkey` (config.js) or is malformed
export function readRate(ev, pubkey, verify) {
  if (!ev || !pubkey || ev.kind !== 30078 || ev.pubkey !== pubkey) return null;
  if (!ev.tags?.some(t => t[0] === 'd' && t[1] === 'tasak')) return null;
  if (!verify || !verify(ev)) return null;
  let content;
  try { content = JSON.parse(ev.content); } catch { return null; }
  const r = content?.tasak;
  if (!r || typeof r.fiat !== 'string' || !Number.isInteger(r.decimals)) return null;
  const expiration = Number(ev.tags.find(t => t[0] === 'expiration')?.[1]) || 0;
  return { ...r, id: ev.id, ts: ev.created_at, expiration };
}

// Adds the snapshot to the page. `accept(ev)` checks an event as those of the relays and `add(ev)`
// stores it; `nodes` are the page's nodes (hex), `orders` is the store's map of orders and `pmList(fiat)`
// the payment methods of a currency. Returns { btcUsd, rate, generated }: each order's BTC/USD
// (key -> { usd, source, at }), the signed rate (or null) and when the server wrote it
export function applySnapshot(snap, { accept, add, nodes, orders, pmList, ratePubkey, verify }) {
  for (const ev of snap.events) if (accept(ev)) add(ev);
  // Orders only in the node's database: unsigned, only of the page's nodes, and only if no signed version
  // of them arrived
  for (const n of snap.nodeOrders || []) {
    if (!n?.key || !nodes.includes(n.node) || orders.has(n.key) || !Array.isArray(n.pm)) continue;
    const pm = n.pm.filter(Boolean);
    const keys = [...new Set(pm.map(raw => pmKey(raw, pmList(n.fiat))))];
    orders.set(n.key, {
      key: n.key, node: n.node, nodeName: null, ts: n.ts, status: 'success', side: n.side, fiat: n.fiat,
      fa: [n.fa], amt: n.amt, premium: n.premium, expiresAt: 0, pm, pmKeys: keys.length ? keys : [NO_METHOD],
      // No event: `ev` only carries the id the node's database gives it (that of its success event),
      // which the rate's ids and the ties between orders use, as the server's audit does
      origin: n.origin ?? null, takenAt: n.takenAt ?? null, ev: { id: n.id || '' }, id: n.id, unsigned: true,
    });
  }
  const btcUsd = new Map(Object.entries(snap.btcUsd || {}).filter(([, v]) => v?.usd > 0));
  return { btcUsd, rate: readRate(snap.rate, ratePubkey, verify), generated: snap.generated || 0 };
}
