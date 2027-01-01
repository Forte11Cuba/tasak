// What the checks in tools/ simulate in the page, before any of its scripts: the clock (FIX.now), relays
// holding FIX.events (FIX.relaysDown: none answers; FIX.cutPending: they give up on the available orders;
// FIX.cutPendingPaged: each one gives up once, or that many times, on a later page of them; window.tasakDrop()
// drops every open connection and window.tasakAdd(ev) gives the relays one more event), Coinbase (FIX.btcusd), Yadio (FIX.yadio) and the
// server's snapshots (FIX.snapshot, FIX.platformSnapshots: platform key -> its snapshot, and FIX.nodeSnapshots:
// guest node -> its snapshot; without them, the site has no server). Nothing leaves the machine; window.tasakFetches lists what the site asked its
// own server for.
// Runs in the page, so it can't use anything outside its own body
export function simulation(FIX) {
  const NOW = FIX.now * 1000;
  const RealDate = Date;
  window.Date = class extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(NOW); }
    static now() { return NOW; }
  };

  const matches = (e, f) => (!f.kinds || f.kinds.includes(e.kind)) && (!f.authors || f.authors.includes(e.pubkey))
    && (f.since == null || e.created_at >= f.since) && (f.until == null || e.created_at <= f.until)
    && Object.keys(f).filter(k => k[0] === '#')
      .every(k => e.tags.some(t => t[0] === k.slice(1) && f[k].includes(t[1])));
  // A relay holding every fixture event: newest first, `limit` per filter
  class FakeRelay {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      if (!FIX.relaysDown) setTimeout(() => { this.readyState = 1; this.onopen?.({}); });
      (window.tasakSockets ||= []).push(this);
    }
    send(text) {
      const [type, id, ...filters] = JSON.parse(text);
      if (type !== 'REQ') return;
      // What the page asks for, for the checks
      (window.tasakRequests ||= []).push(...filters);
      // FIX.cutPending: a relay that gives up on the available orders (#s), as one whose scan times out
      // (a number: only that many times, a passing error)
      if (FIX.cutPending && filters.some(f => f['#s']) && (FIX.cutPending === true || (window.tasakCuts = (window.tasakCuts || 0) + 1) <= FIX.cutPending)) {
        setTimeout(() => this.onmessage?.({ data: JSON.stringify(['CLOSED', id, 'get event error: Scan timeout']) }));
        return;
      }
      // FIX.cutPendingPaged: each relay gives up on the available orders after their first page (a passing
      // error halfway), once (true) or that many times
      const cuts = (window.tasakPagedCuts ||= {});
      if (FIX.cutPendingPaged && (cuts[this.url] || 0) < Number(FIX.cutPendingPaged) && filters.some(f => f['#s'] && f.until != null)) {
        cuts[this.url] = (cuts[this.url] || 0) + 1;
        setTimeout(() => this.onmessage?.({ data: JSON.stringify(['CLOSED', id, 'get event error: Scan timeout']) }));
        return;
      }
      const out = new Map();
      for (const f of filters) {
        let l = FIX.events.filter(e => matches(e, f)).sort((a, b) => b.created_at - a.created_at);
        if (f.limit != null) l = l.slice(0, f.limit);
        for (const e of l) out.set(e.id, e);
      }
      setTimeout(() => {
        for (const e of out.values()) this.onmessage?.({ data: JSON.stringify(['EVENT', id, e]) });
        this.onmessage?.({ data: JSON.stringify(['EOSE', id]) });
      });
    }
    close() { this.readyState = 3; }
  }
  window.WebSocket = FakeRelay;
  // The connection drops, as a relay that goes away: the page connects again later
  window.tasakDrop = () => {
    for (const ws of window.tasakSockets || []) {
      if (ws.readyState !== 1) continue;
      ws.readyState = 3;
      ws.onclose?.({});
    }
  };
  window.tasakAdd = ev => FIX.events.push(ev);

  const realFetch = window.fetch;
  const json = d => new Response(JSON.stringify(d), { headers: { 'Content-Type': 'application/json' } });
  window.fetch = async (url, ...rest) => {
    const u = new URL(String(url), location.href);
    // The server's snapshot; without FIX.snapshot, a site without its server, whatever web/api/ holds
    if (u.origin === location.origin && u.pathname.includes('/api/')) (window.tasakFetches ||= []).push(u.pathname);
    if (u.origin === location.origin && u.pathname.endsWith('/api/snapshot.json')) {
      return FIX.snapshot ? json(FIX.snapshot) : new Response('', { status: 404 });
    }
    const keyed = u.origin === location.origin && u.pathname.match(/\/api\/(platforms|nodes)\/([0-9a-f]{64})\.json$/);
    if (keyed) {
      const snap = (keyed[1] === 'platforms' ? FIX.platformSnapshots : FIX.nodeSnapshots)?.[keyed[2]];
      return snap ? json(snap) : new Response('', { status: 404 });
    }
    if (u.hostname === 'api.yadio.io') return json(FIX.yadio);
    if (u.hostname === 'api.exchange.coinbase.com') {
      const from = new RealDate(u.searchParams.get('start')) / 1000;
      const to = new RealDate(u.searchParams.get('end')) / 1000;
      // Like Coinbase: [time, low, high, open, close, volume], newest first
      return json(Object.entries(FIX.btcusd).map(([t, c]) => [Number(t), c, c, c, c, 0])
        .filter(v => v[0] >= from && v[0] <= to).sort((a, b) => b[0] - a[0]));
    }
    if (u.origin !== location.origin) throw new TypeError(`unreachable in tests: ${u}`);
    return realFetch(url, ...rest);
  };
}
