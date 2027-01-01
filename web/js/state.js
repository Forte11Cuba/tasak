// State of the page and the configuration it starts from: .env (config.js) with the URL on top.
import { pmListFor, hiddenSet } from '../shared/payment-methods.js';
import { createStore } from './event-store.js';
import { initialUnit } from './initial-unit.js';

// Methods that don't count by default (HIDDEN_PAYMENT_METHODS in .env)
export const HIDDEN_PM = hiddenSet(CONFIG.hiddenPaymentMethods);

// Payment methods: makers type them by hand; they are matched against the Mostro app's list for that
// currency (vendor/mostro-payment-methods.js) and whatever doesn't match goes to «Otros»
const PM_LISTS = window.MOSTRO_PAYMENT_METHODS || {};

// Events of the node: every version of each order and the node's information
export const store = createStore(fiat => pmListFor(PM_LISTS, fiat));

export const state = {
  orders: store.orders,   // pubkey:d -> current state of the order
  nodeNames: store.nodeNames,
  nodeMeta: store.meta,   // pubkey -> { profile, info, relays } read from its Nostr events
  nodeRates: store.rates,   // pubkey -> newest mostro-rates of the node
  // live (relays connected) and rejected (invalid signatures): from the relay pool, in index.js
  btcusd: new Map(),   // unix hour -> BTC/USD
  btcLoadedFrom: Infinity,
  btcRetryAt: 0,       // after a Coinbase failure, don't retry before this time (ms)
  btcApprox: false,
  yadio: null,         // Yadio's API, only if no node publishes mostro-rates: { BTC, USD: { CUP, ... } }
  fiat: CONFIG.fiat,
  fiatAuto: !CONFIG.fiat,   // no FIAT in .env or URL: the most used currency on the node
  unit: initialUnit(CONFIG.unit, !!CONFIG.platform),
  // In BTC/USD: the official Tasa K in USD (currency per USD) at each moment (ts -> rate) and now
  rateUsdAt: null,
  rateUsdNow: null,
  // 'line' = price, 'candles' = candles, 'avg' = weighted; by default the price of each order,
  // or the last view chosen in this browser
  mode: 'line',
  depth: false,        // «Depth» tab: the order book now, instead of the chart over time
  tf: 0,               // chart period in seconds; 0 = one point per order
  pmSel: null,         // Set of active methods; null = defaults
  nodeSel: new Set(CONFIG.mostros),
  // Profiles of the selector's nodes that aren't shown (pubkey -> { name, picture }), asked for once
  profiles: new Map(),
  profilesAsked: false,
  sigs: 'cargando',
  // The page of a P2P platform (?platform=): the chosen asset (its identity, see shared/p2p.js) and the
  // assets traded in the chosen currency
  asset: null,
  assetAuto: true,
  assets: [],
  // From the server's snapshot (api/snapshot.json), if there is one
  serverBtcUsd: new Map(),   // order key -> { usd, source, at }: the BTC/USD the server gave it
  signedRate: null,          // the Tasa K signed with the key of config.js (ratePubkey)
  snapshotAt: 0,             // when the server wrote the snapshot
  snapshotRejected: 0,       // its events with an invalid signature
  snapshotKeys: null,        // completed orders (pubkey:d) it has
  relaysFrom: 0,             // with it, the relays are asked only from this moment
  snapshotMissing: 0,        // completed orders of that period the relays have and it doesn't
  // A platform's snapshot (api/platforms/<key>.json): its days of trades, and its signatures still being
  // verified ({ done, total, day }: day once the last 24 h are), or null
  snapshotDays: 0,
  verifying: null,
};

// Last chart view chosen (mode, timeframe and whether «Depth» was open)
try {
  const v = JSON.parse(localStorage.getItem('tasak.view'));
  if (['line', 'candles', 'avg'].includes(v?.mode)) state.mode = v.mode;
  if ([0, 3600, 14400, 86400, 604800, 2592000, 31536000].includes(v?.tf)) state.tf = v.tf;
  state.depth = v?.depth === true;
} catch {}

export const saveView = () => { try { localStorage.setItem('tasak.view', JSON.stringify({ mode: state.mode, tf: state.tf, depth: state.depth })); } catch {} };

export const shortKey = k => k.slice(0, 8) + '…';
export const nodeName = k => state.nodeNames.get(k) || state.profiles.get(k)?.name || shortKey(k);
// The node's picture, if it has an https one
export const nodePicture = k => {
  const pic = state.nodeMeta.get(k)?.profile?.picture || state.profiles.get(k)?.picture;
  return pic && /^https:\/\//.test(pic) ? pic : '';
};

// Ticker of the chosen asset of a platform (QUSD, USDT…)
export const assetTicker = () => (state.assets.find(a => a.id === state.asset)?.c || '…').toUpperCase();
// Name of a platform's pubkey: its profile's name or, without one, the domain of its NIP-05 (as its
// profile says, not checked: the key comes from .env)
export const publisherName = k => {
  const p = state.profiles.get(k);
  const domain = p?.nip05?.split('@').pop();
  return p?.name || (domain && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain) ? domain.toLowerCase() : '') || shortKey(k);
};
