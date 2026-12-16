// The Tasa K at any moment, for the BTC/USD unit: each price is divided by the official Tasa K in USD of
// the 24 h up to its order. Pure (no DOM nor globals), so that web/test/ checks it with node --test. Only
// the browser uses it: the server doesn't publish BTC/USD, which is why it is here and not in shared/.

// A function ts -> volume-weighted price of the trades in (ts − window, ts], or null without any: the
// same as tasaK(trades, ts).rate of shared/rate.js, for many moments. Trades sorted oldest first
export function rateAt(trades, window) {
  // First index whose ts is greater than `ts`
  const after = ts => {
    let lo = 0, hi = trades.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (trades[mid].ts > ts) hi = mid; else lo = mid + 1; }
    return lo;
  };
  return ts => {
    let vol = 0, pv = 0;
    for (let i = after(ts - window), end = after(ts); i < end; i++) { vol += trades[i].size; pv += trades[i].price * trades[i].size; }
    return vol ? pv / vol : null;
  };
}
