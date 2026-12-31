// The Tasa K in force at any moment, for the BTC/USD unit: each price is divided by the official Tasa K in
// USD of its order's moment, the one the header showed then. Pure (no DOM nor globals), so that web/test/
// checks it with node --test. Only the browser uses it: the server doesn't publish BTC/USD, which is why it
// is here and not in shared/.

// A function ts -> { rate, to } or null: the Tasa K in force at `ts`, that of the 24 h that end at the last
// trade with ts ≤ `ts` (window (to − window, to], `to` = that trade's ts), as the header and lastTasaK of
// shared/rate.js; null before the first trade. Trades sorted oldest first
export function rateAt(trades, window) {
  // First index whose ts is greater than `ts`
  const after = ts => {
    let lo = 0, hi = trades.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (trades[mid].ts > ts) hi = mid; else lo = mid + 1; }
    return lo;
  };
  return ts => {
    const end = after(ts);
    if (!end) return null;
    const to = trades[end - 1].ts;
    let vol = 0, pv = 0;
    for (let i = after(to - window); i < end; i++) { vol += trades[i].size; pv += trades[i].price * trades[i].size; }
    return vol ? { rate: pv / vol, to } : null;
  };
}
