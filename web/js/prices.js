// Prices: the current ones (BTC/USD and currency per USD) from the nodes' mostro-rates or, as a
// fallback, Yadio's API; the hourly BTC/USD history from Coinbase; and the conversion of each price to
// the chosen unit.
import { UNITS, toUnit, hourlyClose } from '../shared/units.js';
import { referenceRates, fiatPerUsd, marketPrice } from '../shared/rates.js';
import { pricedAt } from '../shared/orders.js';
import { state, assetTicker } from './state.js';

// Newest mostro-rates of the selected nodes that the node still uses: the prices each node publishes,
// signed, every few minutes, and uses for market orders (the same ones the order book uses). With
// several nodes, those of the nodes that trade the chosen currency (referenceRates). A visitor's clock
// may be behind the node's: «now» is never earlier than the newest rates.
export function nodeRates() {
  const list = [...state.nodeRates.values()].filter(r => state.nodeSel.has(r.node));
  const trading = new Set();
  for (const o of state.orders.values()) if (o.fiat === state.fiat && state.nodeSel.has(o.node)) trading.add(o.node);
  return referenceRates(list, Math.max(Date.now() / 1000, ...list.map(r => r.ts)), state.fiat, trading);
}

// Current prices: { from: 'node' | 'api', rates?, btcUsd, fiatPerUsd(fiat) }, or null without either
export function currentPrices() {
  const r = nodeRates();
  if (r) return { from: 'node', rates: r, btcUsd: r.btc.USD, fiatPerUsd: f => fiatPerUsd(r, f) };
  const y = state.yadio;
  if (y?.BTC) return { from: 'api', btcUsd: y.BTC, fiatPerUsd: f => y.USD?.[f] ?? (f === 'USD' ? 1 : null) };
  return null;
}

// Market price for the open orders of a node in the chosen currency: the node's own mostro-rates
// (what it prices them with) or, as an estimate, Yadio's API; null without either
export function marketFor(node) {
  const own = state.nodeRates.get(node);
  const y = state.yadio, perUsd = y?.USD?.[state.fiat] ?? (state.fiat === 'USD' ? 1 : null);
  return marketPrice(own, state.fiat, Math.max(Date.now() / 1000, own?.ts ?? 0), perUsd && y?.BTC ? perUsd * y.BTC : null);
}

// Yadio's API, only as a fallback: when some selected node has no usable mostro-rates for the chosen
// currency once a relay has answered (or after 15 s without any), at most every 5 minutes
const pageStart = Date.now();
let yadioAt = 0;
const needsApi = () => !nodeRates() || [...state.nodeSel].some(n => marketFor(n)?.from !== 'node');
export async function ensurePrices() {
  if (!needsApi() || Date.now() - yadioAt < 5 * 60 * 1000) return;
  if (!state.live && Date.now() - pageStart < 15 * 1000) return;
  yadioAt = Date.now();
  try {
    // With a time limit: a blocked service must not hold the page's render
    const res = await fetch('https://api.yadio.io/exrates/USD', { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    state.yadio = await res.json();
  } catch (e) { console.warn('Yadio', e); }
}

// Coinbase hourly candles (at most 300 per request) to convert each trade to USD.
// If a request fails, that stretch is not marked as loaded: it is retried on the next render,
// at most once a minute so as not to insist against a blocked service. Always whole requests of 300 h:
// a history that goes back a little at a time (the relays paging, a snapshot being verified) asks again
// only once it passes what is loaded, not on each render
export async function loadBtcHistory(fromTs) {
  if (fromTs >= state.btcLoadedFrom || Date.now() < state.btcRetryAt) return;
  const until = Math.min(state.btcLoadedFrom, Math.floor(Date.now() / 1000));
  // 299 h: a range that starts and ends on the hour holds 300 candles, Coinbase's most (as the server)
  const step = 299 * 3600;
  // From newest to oldest: what is loaded always stays contiguous up to `until`
  for (let end = until; end > fromTs - 3600; end -= step) {
    const start = end - step;
    const url = 'https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=3600' +
      `&start=${new Date(start * 1000).toISOString()}&end=${new Date(end * 1000).toISOString()}`;
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      for (const [time, , , , close] of await res.json()) state.btcusd.set(time, close);
      state.btcLoadedFrom = start + 3600;
    } catch (e) {
      console.warn('Coinbase', e);
      state.btcRetryAt = Date.now() + 60 * 1000;
      return;
    }
  }
}

export const btcSpot = () => currentPrices()?.btcUsd ?? null;
// BTC/USD of a moment: the Coinbase hourly close; without it, the current price (approximate)
export function btcAt(ts) {
  const p = hourlyClose(state.btcusd, ts);
  if (p != null) return p;
  if (ts < Date.now() / 1000 - 3 * 3600) state.btcApprox = true;
  return btcSpot();
}
// Yadio's reference for the chosen currency: currency per USD
export const yadioFiatPerUsd = () => currentPrices()?.fiatPerUsd(state.fiat) ?? null;

// The chosen pair, base/quote as in the markets: USD/CUP, BTC/CUP or sat/CUP (how many CUP one USD, BTC
// or sat costs), or BTC/USD in any currency; on a platform's page, the asset's (QUSD/CUP)
export const unitName = (unit = state.unit) => CONFIG.platform ? `${assetTicker()}/${state.fiat}`
  : unit === 'btcusd' ? 'BTC/USD' : `${UNITS[unit]}/${state.fiat}`;

// Unit of the header (Tasa K, reference, last order, «Your selection»): the chosen one, except in BTC/USD,
// where it stays in USD/currency with the official Tasa K (see renderBtcUsd in index.js)
export const headUnit = () => state.unit === 'btcusd' ? 'usd' : state.unit;

// Converts currency per BTC to a unit (the chosen one by default); in USD with the BTC/USD of the order
// (btcOf) or, without an order, the current one. In BTC/USD, divided by the official Tasa K in USD
// (currency per USD): the one in force at the order's moment, that of the 24 h that end at the last
// official order up to it (state.rateUsdAt; none before the first official order) or, without an order,
// the current one (state.rateUsdNow), set by the render (index.js)
export const unitPrice = (fiatPerBtc, order, unit = state.unit) => {
  if (unit === 'btcusd') {
    const rate = order ? state.rateUsdAt?.(order.ts)?.rate : state.rateUsdNow;
    return rate ? fiatPerBtc / rate : null;
  }
  return unit === 'usd'
    ? toUnit(fiatPerBtc, 'usd', order ? btcOf(order) : btcSpot())
    : toUnit(fiatPerBtc, unit);
};

// BTC/USD of an order: the one the server gave it (snapshot), so the page converts it exactly as the
// published rate does; without it, Coinbase's hourly close at the moment it was taken
const btcOf = order => state.serverBtcUsd.get(order.key)?.usd ?? btcAt(pricedAt(order));
