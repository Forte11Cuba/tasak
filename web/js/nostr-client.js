// Connection to the node's relays. Each relay is asked for the history, page by page backwards with
// `until` (relays limit the events per query) until a page comes back empty, and then for what is
// new, live; it reconnects with a growing wait. Only events of the node, of the kinds asked for and
// with a valid signature are handed over.
const PAGE = 300;

// urls, authors: relays and node pubkeys; kinds: kinds paged through (orders); metaFilters: other
// events of the node asked for in one query, as filters without authors (e.g. { kinds: [0] } or
// { kinds: [30078], '#d': ['mostro-rates'] }); verify(ev): signature check, or null if nostr-tools didn't
// load; has(id): whether the event is already known (it isn't checked again); onEvent(ev, live):
// returns true if the event changed something; onUpdate(): something changed (live, or at the end
// of the history of a relay); onStatus(): a relay went live or was lost
export function createRelayPool({ urls, authors, kinds, metaFilters, verify, has, onEvent, onUpdate, onStatus }) {
  const authorSet = new Set(authors);
  const metas = metaFilters.map(f => ({ ...f, authors }));
  // Whether an event matches a filter: its kinds and its tag conditions ('#d': […])
  const matches = (ev, f) => f.kinds.includes(ev.kind) && Object.keys(f).filter(k => k[0] === '#')
    .every(k => ev.tags.some(t => t[0] === k.slice(1) && f[k].includes(t[1])));
  const pool = {
    live: 0,       // relays with the history loaded and subscribed live
    rejected: 0,   // events with an invalid signature
    newest: 0,     // created_at of the newest event of `kinds` received
    // Ask the relays only for what is newer than this (unix s; 0 = their whole history): with the server's
    // snapshot, the older history comes from it
    historyFrom: 0,
    start: () => urls.forEach(url => connect(url)),
  };

  function accept(ev) {
    if (!ev || has(ev.id)) return false;
    if (!authorSet.has(ev.pubkey) || (!kinds.includes(ev.kind) && !metas.some(f => matches(ev, f)))) return false;
    // Without it, a relay could inject fake events with the node's pubkey
    if (verify && !verify(ev)) { pool.rejected++; return false; }
    if (kinds.includes(ev.kind)) pool.newest = Math.max(pool.newest, ev.created_at);
    return true;
  }

  function connect(url, attempt = 0) {
    let ws;
    try { ws = new WebSocket(url); } catch { return; }
    const base = { kinds, authors };
    // On reconnect we only ask for what is new; at first, from historyFrom or everything
    const since = pool.newest ? { since: pool.newest - 3600 } : pool.historyFrom ? { since: pool.historyFrom } : {};
    let page = 0, count = 0, oldest = Infinity, prevOldest = Infinity;
    let isLive = false, startedAt = 0, changed = false;
    const req = (id, extra) => ws.send(JSON.stringify(['REQ', id, { ...base, ...since, ...extra }]));

    ws.onopen = () => {
      startedAt = Math.floor(Date.now() / 1000);
      req('hist0', { limit: PAGE });
      // Profile, information and relays of the node, and the like
      ws.send(JSON.stringify(['REQ', 'meta', ...metas]));
    };
    ws.onmessage = onMessage;

    function onMessage(msg) {
      let d;
      try { d = JSON.parse(msg.data); } catch { return; }
      if (d[0] === 'EVENT') {
        // Only the page being asked counts for paging
        if (d[1] === 'hist' + page) { count++; oldest = Math.min(oldest, d[2]?.created_at ?? Infinity); }
        if (accept(d[2]) && onEvent(d[2], isLive)) {
          if (isLive) onUpdate();
          else changed = true;
        }
      } else if (d[0] === 'EOSE' && d[1] === 'meta') {
        ws.send(JSON.stringify(['CLOSE', 'meta']));
        if (isLive && changed) onUpdate();
      } else if (d[0] === 'EOSE' && d[1] === 'hist' + page) {
        ws.send(JSON.stringify(['CLOSE', d[1]]));
        if (count > 0 && oldest < prevOldest) {
          prevOldest = oldest;
          page++; count = 0;
          req('hist' + page, { limit: PAGE, until: oldest - 1 });
          return;
        }
        // Since we started asking for history, so nothing is lost if paging was slow
        ws.send(JSON.stringify(['REQ', 'live', { ...base, since: startedAt - 60 }, ...metas.map(f => ({ ...f, since: startedAt }))]));
        isLive = true;
        pool.live++;
        onStatus();
        if (changed) onUpdate();
      }
    }

    ws.onclose = () => {
      if (isLive) pool.live--;
      onStatus();
      // Back to the shortest wait only if it got to live; a relay that drops the connection before
      // (at once, or while paging) is retried less and less often
      const next = isLive ? 0 : attempt + 1;
      setTimeout(() => connect(url, next), Math.min(60000, 5000 * 2 ** next));
    };
    ws.onerror = () => ws.close();
  }

  return pool;
}

// The profiles (kind 0) of some pubkeys: pubkey -> { name, picture }, the newest of each. Only for the
// names in the node selector: one query per relay, closed at its end or after `ms`; checked like the
// rest (author, kind, signature)
export function fetchProfiles({ urls, authors, verify, ms = 8000 }) {
  return new Promise(done => {
    const found = new Map(), newest = new Map(), sockets = [];
    let left = urls.length;
    const finish = () => { clearTimeout(timer); sockets.forEach(ws => { try { ws.close(); } catch {} }); done(found); };
    const timer = setTimeout(finish, ms);
    if (!left || !authors.length) return finish();
    for (const url of urls) {
      let ws;
      try { ws = new WebSocket(url); } catch { if (--left === 0) finish(); continue; }
      sockets.push(ws);
      let ended = false;
      const end = () => { if (ended) return; ended = true; try { ws.close(); } catch {} if (--left === 0) finish(); };
      ws.onopen = () => ws.send(JSON.stringify(['REQ', 'profiles', { kinds: [0], authors }]));
      ws.onmessage = msg => {
        let d;
        try { d = JSON.parse(msg.data); } catch { return; }
        if (d[0] === 'EVENT' && d[1] === 'profiles') {
          const ev = d[2];
          if (ev?.kind !== 0 || !authors.includes(ev.pubkey) || (newest.get(ev.pubkey) || 0) >= ev.created_at) return;
          if (verify && !verify(ev)) return;
          let c;
          try { c = JSON.parse(ev.content); } catch { return; }
          newest.set(ev.pubkey, ev.created_at);
          found.set(ev.pubkey, {
            name: typeof c?.name === 'string' ? c.name : '',
            picture: typeof c?.picture === 'string' ? c.picture : '',
            nip05: typeof c?.nip05 === 'string' ? c.nip05 : '',
          });
        } else if (d[0] === 'EOSE' || d[0] === 'CLOSED') end();
      };
      ws.onerror = end;
      ws.onclose = end;
    }
  });
}

// Connection to the relays for a P2P platform (kind 35353): the whole history they keep of its trades,
// available orders and deletions, as with the nodes, and then what is new, live; its profile (kind 0)
// once. Each kind is paged backwards with `until` until a page comes back empty, at most PAGE events per
// query and with a pause between pages, since relays cut off clients that ask too fast. A relay that
// refuses the kind (CLOSED, e.g. «kind not allowed») is `refused`, not down: it isn't retried and doesn't
// count. Only events of `author`, of those kinds and with a valid signature are handed over
// (onEvent(ev, live)); `has(id)`: whether the page already has it (from the server's snapshot: not
// checked again).
// With the server's snapshot, `resumeFrom` is the created_at of its newest event (verified): every relay
// starts as on a reconnection, asking only for what is newer (with an hour of margin) and for every new
// version of the orders, so an order of the snapshot taken or canceled meanwhile leaves the book. Without
// one, `historyFrom` (unix s) bounds the history of trades and deletions; the available orders are always
// asked for whole, as they are only the pending ones.
const PAGE_PAUSE = 1000;
const LOADING_MS = 120 * 1000;
// What a relay says when it doesn't take these events at all
const REFUSAL = /kind|not allowed|blocked|restricted|auth-required/i;

export function createPlatformPool({ urls, author, verify, has = () => false, resumeFrom = 0, historyFrom = 0, onEvent, onUpdate, onStatus }) {
  const pool = {
    live: 0,         // relays with the history loaded and subscribed live
    refused: 0,      // relays that don't accept kind 35353
    rejected: 0,     // events with an invalid signature
    total: urls.length,
    // Still loading: no relay has its history yet, or one that has events of the platform hasn't got to
    // the end of it, also while it reconnects (an empty relay finishing first doesn't mean there is
    // nothing). At most LOADING_MS: a relay that never comes back doesn't keep the page waiting
    get loading() {
      if (Date.now() - openedAt > LOADING_MS) return false;
      return pool.live === 0 || [...withData].some(url => !completed.has(url));
    },
    start: () => urls.forEach(url => connect(url)),
  };
  const openedAt = Date.now();
  const withData = new Set();   // relays whose history brought events of the platform
  const seen = new Set();
  // created_at of the newest kind 35353 accepted (author and signature checked), or of the snapshot's newest
  let newest = resumeFrom > 0 ? resumeFrom : 0;
  // Relays that got to the end of their history: on reconnecting, only what is newer. One that was cut
  // off while paging starts again from the beginning, or the older part would be lost. With a snapshot,
  // all of them from the start: its history is the snapshot's
  const completed = new Set(newest ? urls : []);
  // Where each relay's catch-up starts (the snapshot's newest event, or the newest one when it dropped),
  // until it gets to live: a catch-up cut halfway is asked again from there, not from the newer events
  // its first queries brought, or what lies between would be lost
  const catchUp = new Map();
  // Relays that never gave their available orders whole: on reconnecting, the whole history again
  const partial = new Set();
  // Relays connected before: one that asks for its whole history again (cut off while paging, or
  // `partial`) also asks for what changed in the orders meanwhile
  const connected = new Set();
  // The history, one query after another: available orders first (a page or two: the relay keeps only
  // the newest version of each, so those still pending), so the order book doesn't wait for the trades;
  // then the trades and the deletions of its trades. The available orders, by their state alone (only an
  // order has one): a relay that must match two tags at once can give up («Scan timeout») with a busy
  // platform
  const HISTORY = [
    { kinds: [35353], '#s': ['pending'] },
    { kinds: [35353], '#z': ['trade'] },
    { kinds: [5], '#k': ['35353'] },
  ];
  // Every new version of the orders, not only the pending ones: an order taken or canceled while a relay
  // was down must leave the book
  const CHANGES = { kinds: [35353], '#z': ['order'] };
  const accept = ev => {
    if (!ev || seen.has(ev.id) || has(ev.id) || ev.pubkey !== author || ![0, 5, 35353].includes(ev.kind)) return false;
    if (verify && !verify(ev)) { pool.rejected++; return false; }
    seen.add(ev.id);
    return true;
  };

  function connect(url, attempt = 0) {
    let ws;
    try { ws = new WebSocket(url); } catch { return; }
    let step = 0, page = 0, count = 0, fresh = 0, oldest = Infinity, until = null, oldestOrder = Infinity;
    let isLive = false, refused = false, changed = false, noDeletions = false, closedByRelay = false;
    const got = new Set();   // ids of the step being paged (whether a page brought anything new)
    const startedAt = Math.floor(Date.now() / 1000);
    // On reconnecting, only what is newer than what came, and every new version of the orders. One that
    // asks for the whole history again (`again`) asks for the pending orders whole as ever, and then for
    // the new versions of the orders since the same point: the pending ones alone don't take out of the
    // book an order taken meanwhile
    const resume = completed.has(url) && !partial.has(url) && newest > 0;
    const again = !resume && newest > 0 && connected.has(url);
    connected.add(url);
    if ((resume || again) && !catchUp.has(url)) catchUp.set(url, newest);
    const since = resume ? { since: catchUp.get(url) - 3600 } : {};
    let steps = resume ? [CHANGES, ...HISTORY.slice(1)]
      : again ? [HISTORY[0], { ...CHANGES, since: catchUp.get(url) - 3600 }, ...HISTORY.slice(1)]
      : HISTORY;
    let ordersCut = 0;   // times the relay cut the available orders short in this connection
    const sub = () => `h${step}-${page}`;
    // The history of trades and deletions, not further back than historyFrom (without a snapshot); the
    // available orders (#s: pending) whole, and the changes of the orders from their own point
    const bounded = () => !resume && historyFrom > 0 && !steps[step]['#s'] && steps[step].since == null;
    // The deletions, also those of the available orders older than historyFrom: an order withdrawn before
    // it that a relay still holds would otherwise stay in the book
    const lowest = () => steps[step].kinds[0] === 5 ? Math.min(historyFrom, oldestOrder) : historyFrom;
    const ask = () => {
      count = 0; fresh = 0; oldest = Infinity;
      // A step that starts (or starts again, as the available orders after an error): what earlier steps
      // or attempts brought isn't «nothing new», or its first page would end it
      if (page === 0) got.clear();
      const from = bounded() ? { since: lowest() } : since;
      ws.send(JSON.stringify(['REQ', sub(), { ...steps[step], authors: [author], ...from, limit: PAGE, ...(until ? { until } : {}) }]));
    };
    ws.onopen = () => {
      ws.send(JSON.stringify(['REQ', 'meta', { kinds: [0], authors: [author] }]));
      ask();
    };
    ws.onmessage = msg => {
      let d;
      try { d = JSON.parse(msg.data); } catch { return; }
      if (d[0] === 'EVENT') {
        if (d[1] === sub()) {
          count++;
          oldest = Math.min(oldest, d[2]?.created_at ?? Infinity);
          if (d[2]?.id && !got.has(d[2].id)) { got.add(d[2].id); fresh++; withData.add(url); }
          // The available orders are asked for by their state alone and whole: anything else with that
          // tag (a trade, which would get past historyFrom) isn't taken from this query
          if (steps[step]['#s'] && !d[2]?.tags?.some?.(t => t[0] === 'z' && t[1] === 'order')) return;
          // How far back the deletions go: only orders of the platform (not something else with that state,
          // nor another author's). Also those already seen on another relay: this one may hold their deletion
          if (steps[step]['#s'] && d[2].pubkey === author && Number.isFinite(d[2].created_at)) oldestOrder = Math.min(oldestOrder, d[2].created_at);
        }
        if (!accept(d[2])) return;
        if (d[2].kind === 35353) newest = Math.max(newest, d[2].created_at);
        if (onEvent(d[2], isLive)) {
          if (isLive) onUpdate();
          else changed = true;
        }
      } else if (d[0] === 'EOSE' && d[1] === 'meta') {
        ws.send(JSON.stringify(['CLOSE', 'meta']));
      } else if (d[0] === 'EOSE' && d[1] === sub()) {
        ws.send(JSON.stringify(['CLOSE', d[1]]));
        // What came so far is shown while the rest loads
        if (changed) { changed = false; onUpdate(); }
        // The next page. Several events can share a second (a platform publishes in batches) and a page
        // can end in the middle of them: the next one asks again up to that second, included, and goes
        // below it only once it brings nothing new. Until a page comes back empty or with nothing new
        // A relay that ignores `since` and pages past historyFrom: that step is over
        const past = bounded() && oldest < lowest();
        if (fresh > 0 && !past) { until = oldest; page++; }
        else if (count > 0 && until === oldest && !past) { until = oldest - 1; page++; }
        else { step++; page = 0; until = null; }
        if (step < steps.length) { setTimeout(() => ws.readyState === 1 && ask(), PAGE_PAUSE); return; }
        goLive();
      } else if (d[0] === 'CLOSED' && d[1] !== 'meta') {
        // Too many queries: the same one again, later
        if (d[1] === sub() && /^rate-limited/i.test(d[2] || '')) { setTimeout(() => ws.readyState === 1 && ask(), 10 * PAGE_PAUSE); return; }
        // A deletion query refused (some relays don't index #k): the rest goes on without it, also live
        if (d[1] === sub() && steps[step].kinds[0] === 5) { noDeletions = true; step++; goLive(); return; }
        // The available orders cut short by an error that isn't a refusal (a scan that times out): the
        // ones that came stay and the trades go first, then the orders once more (the error may have been
        // a passing one) and the deletions. Cut again, it goes on without them: starting the connection
        // again would end at the same error, and the page would never get to the trades
        if (d[1] === sub() && steps[step]['#s'] && !REFUSAL.test(d[2] || '')) {
          console.warn(url, 'cut the available orders short:', d[2]);
          if (changed) { changed = false; onUpdate(); }
          // Once: moved to after the trades (the steps between them keep their place, as the changes of the
          // orders); `step` is then the one that followed it
          if (++ordersCut === 1) {
            const trades = steps.findIndex(s => s['#z']?.[0] === 'trade');
            steps = [...steps.slice(0, step), ...steps.slice(step + 1, trades + 1), steps[step], ...steps.slice(trades + 1)];
          } else step++;
          page = 0; until = null;
          setTimeout(() => ws.readyState === 1 && ask(), PAGE_PAUSE);
          return;
        }
        // Refused only if the relay says it doesn't take these events («kind not allowed», blocked,
        // restricted): then it isn't retried. Any other reason (an error, too many subscriptions…) is
        // passing: the connection is closed and tried again later, as when it drops
        if (REFUSAL.test(d[2] || '')) {
          refused = true;
          pool.refused++;
          console.warn(url, 'refuses the platform events:', d[2]);
        }
        closedByRelay = true;
        ws.close();
      }
    };
    function goLive() {
      completed.add(url);
      catchUp.delete(url);
      // Without its available orders whole, a later connection asks for the whole history again
      if (ordersCut > 1) partial.add(url);
      else if (!resume) partial.delete(url);
      ws.send(JSON.stringify(['REQ', 'live', { kinds: [35353], authors: [author], since: startedAt - 60 },
        ...(noDeletions ? [] : [{ kinds: [5], authors: [author], '#k': ['35353'], since: startedAt - 60 }])]));
      isLive = true;
      pool.live++;
      onStatus();
    }
    ws.onclose = () => {
      if (isLive) pool.live--;
      onStatus();
      if (refused) return;
      // Back to the shortest wait only if it got to live and the relay didn't close it: one that keeps
      // closing it (too many subscriptions…) is retried less and less often
      const next = isLive && !closedByRelay ? 0 : attempt + 1;
      setTimeout(() => connect(url, next), Math.min(60000, 5000 * 2 ** next));
    };
    ws.onerror = () => ws.close();
  }

  return pool;
}
