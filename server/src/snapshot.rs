//! `web/api/snapshot.json`: what the site needs to draw at once, without waiting for the relays. Signed
//! events as they were received (the site verifies them as those of the relays: no need to trust the
//! server for them), the unsigned orders of the node's database marked as such, each order's BTC/USD
//! (so the site converts to USD exactly as the server, without asking Coinbase) and the signed Tasa K.
//! The order book is not here: open orders come live from the relays.

use serde::Serialize;
use serde_json::Value;
use sqlx::SqlitePool;
use std::collections::BTreeMap;
use tasak::logic::RawEvent;
use tasak::logic::orders::{Order, current_order, is_trade, parse_order};
use tasak::logic::payment_methods::PmLists;

pub const VERSION: u32 = 1;

/// A completed order that is only in the node's database (no signed event to send)
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NodeOrder {
    pub key: String,
    pub node: String,
    /// Its success event according to the node's database (unverifiable)
    pub id: String,
    pub ts: i64,
    pub taken_at: Option<i64>,
    pub side: String,
    pub fiat: String,
    pub fa: f64,
    pub amt: f64,
    pub premium: f64,
    pub origin: Option<Origin>,
    pub pm: Vec<String>,
    pub pm_keys: Vec<String>,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Origin {
    pub fixed: bool,
    pub premium: f64,
}

/// The BTC/USD the server gave an order
#[derive(Debug, Serialize, PartialEq)]
pub struct BtcUsd {
    pub usd: f64,
    /// node | coinbase | yadio
    pub source: String,
    pub at: i64,
    /// The mostro-rates event, when the source is the node
    #[serde(skip_serializing_if = "Option::is_none")]
    pub r#ref: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub version: u32,
    pub generated: i64,
    /// Signed events: every version of the signed completed orders, the newest mostro-rates of each node
    /// and its newest profile, information and relays
    pub events: Vec<Value>,
    pub node_orders: Vec<NodeOrder>,
    /// Order key (node:d) -> its BTC/USD
    pub btc_usd: BTreeMap<String, BtcUsd>,
    /// The newest signed Tasa K event, or null without a signing key
    pub rate: Option<Value>,
}

type Row = (
    String,
    String,
    String,
    i64,
    Option<i64>,
    String,
    String,
    f64,
    f64,
    f64,
    Option<bool>,
    Option<f64>,
    String,
    String,
);

/// The snapshot of the site's `nodes` (MOSTRO_PUBKEYS, hex). Only theirs: the archive also keeps the guest
/// nodes' events (OTHER_MOSTRO_PUBKEYS), and `orders` may still hold those of a node taken out of .env
pub async fn build(
    pool: &SqlitePool,
    nodes: &[String],
    rate: Option<Value>,
    generated: i64,
) -> Result<Snapshot, sqlx::Error> {
    // Bound as a JSON array: `pubkey IN (SELECT value FROM json_each(?))`
    let nodes = serde_json::to_string(nodes).expect("serializable");
    let jsons: Vec<String> = sqlx::query_scalar(
        // Every version of the signed completed orders; the newest mostro-rates of each node (one: ties by
        // the greater id, as newerRates, so the site picks the same); the newest metadata of each node, by
        // its created_at and not by when it was stored (a relay may send an older version later)
        "SELECT e.json FROM events e JOIN orders o ON o.signed = 1 AND o.key = e.pubkey || ':' || e.d \
         WHERE e.kind = 38383 AND o.node IN (SELECT value FROM json_each(?1)) \
         UNION ALL \
         SELECT json FROM events WHERE rowid IN \
           (SELECT (SELECT e3.rowid FROM events e3 WHERE e3.kind = 30078 AND e3.d = 'mostro-rates' AND e3.pubkey = e2.pubkey \
                    ORDER BY e3.created_at DESC, e3.id DESC LIMIT 1) \
            FROM events e2 WHERE e2.kind = 30078 AND e2.d = 'mostro-rates' \
              AND e2.pubkey IN (SELECT value FROM json_each(?1)) GROUP BY e2.pubkey) \
         UNION ALL \
         SELECT json FROM events WHERE rowid IN \
           (SELECT (SELECT e3.rowid FROM events e3 WHERE e3.kind = e2.kind AND e3.pubkey = e2.pubkey AND e3.d IS e2.d \
                    ORDER BY e3.created_at DESC, e3.id DESC LIMIT 1) \
            FROM events e2 WHERE e2.kind IN (0, 10002, 38385) \
              AND e2.pubkey IN (SELECT value FROM json_each(?1)) GROUP BY e2.kind, e2.pubkey, e2.d)",
    )
    .bind(&nodes)
    .fetch_all(pool)
    .await?;
    let events: Vec<Value> = jsons.iter().filter_map(|j| serde_json::from_str(j).ok()).collect();

    let rows: Vec<Row> = sqlx::query_as(
        "SELECT key, node, id, ts, taken_at, side, fiat, fa, amt, premium, origin_fixed, origin_premium, pm, pm_keys \
         FROM orders WHERE signed = 0 AND node IN (SELECT value FROM json_each(?)) ORDER BY ts, key",
    )
    .bind(&nodes)
    .fetch_all(pool)
    .await?;
    let list = |j: &str| serde_json::from_str::<Vec<String>>(j).unwrap_or_default();
    let node_orders = rows
        .into_iter()
        .map(
            |(key, node, id, ts, taken_at, side, fiat, fa, amt, premium, fixed, origin_premium, pm, pm_keys)| {
                NodeOrder {
                    key,
                    node,
                    id,
                    ts,
                    taken_at,
                    side,
                    fiat,
                    fa,
                    amt,
                    premium,
                    origin: fixed.map(|fixed| Origin {
                        fixed,
                        premium: origin_premium.unwrap_or(0.0),
                    }),
                    pm: list(&pm),
                    pm_keys: list(&pm_keys),
                }
            },
        )
        .collect();

    let prices: Vec<(String, f64, String, i64, Option<String>)> = sqlx::query_as(
        "SELECT key, btc_usd, btc_usd_source, btc_usd_at, btc_usd_ref FROM orders \
         WHERE btc_usd IS NOT NULL AND node IN (SELECT value FROM json_each(?))",
    )
    .bind(&nodes)
    .fetch_all(pool)
    .await?;
    let btc_usd = prices
        .into_iter()
        .map(|(key, usd, source, at, r#ref)| (key, BtcUsd { usd, source, at, r#ref }))
        .collect();

    Ok(Snapshot {
        version: VERSION,
        generated,
        events,
        node_orders,
        btc_usd,
        rate,
    })
}

/// `web/api/platforms/<pubkey>.json` and `web/api/nodes/<pubkey>.json`: the signed events of a platform's
/// key or of a guest node, for its page to draw at once and ask the relays only for what is newer. The
/// page verifies and reads them as those of the relays
#[derive(Debug)]
pub struct KeySnapshot {
    pub generated: i64,
    /// The window: PLATFORM_SNAPSHOT_DAYS or GUEST_SNAPSHOT_DAYS
    pub days: u32,
    /// The signed events as archived (NIP-01 JSON), newest first (ties by the greater id)
    pub events: Vec<String>,
}

impl KeySnapshot {
    /// `{version, generated, days, events}`. The events go as they were stored, without parsing them again
    pub fn to_json(&self) -> String {
        format!(
            r#"{{"version":{VERSION},"generated":{},"days":{},"events":[{}]}}"#,
            self.generated,
            self.days,
            self.events.join(",")
        )
    }
}

/// The newest version of an address: no other version of it is later, or as late with a greater id (as
/// newerDoc in shared/p2p.js, so the page keeps the same one)
macro_rules! newest {
    () => {
        "NOT EXISTS (SELECT 1 FROM p2p_index n WHERE n.pubkey = i.pubkey AND n.d = i.d \
         AND (n.created_at > i.created_at OR (n.created_at = i.created_at AND n.id > i.id)))"
    };
}

/// The snapshot of a platform's key (hex) at `generated`: the newest version of each trade published in
/// the last `days` days; the newest version of each order if it is pending, hasn't expired and no
/// deletion withdraws it (the order book, so it doesn't depend on one relay); and the deletions (kind 5)
/// of the trades it carries
pub async fn build_platform(
    pool: &SqlitePool,
    pubkey: &str,
    days: u32,
    generated: i64,
) -> Result<KeySnapshot, sqlx::Error> {
    let from = generated - i64::from(days) * 86_400;
    // (id, created_at, d, json)
    type Found = (String, i64, String, String);
    let trades: Vec<Found> = sqlx::query_as(concat!(
        "SELECT e.id, e.created_at, i.d, e.json FROM p2p_index i JOIN events e ON e.id = i.id \
         WHERE i.pubkey = ? AND i.z = 'trade' AND i.created_at >= ? AND ",
        newest!()
    ))
    .bind(pubkey)
    .bind(from)
    .fetch_all(pool)
    .await?;
    // Without expiration, or not yet: two ranges of the index
    let orders: Vec<Found> = sqlx::query_as(concat!(
        "SELECT e.id, e.created_at, i.d, e.json FROM p2p_index i JOIN events e ON e.id = i.id \
         WHERE i.pubkey = ? AND i.z = 'order' AND i.s = 'pending' AND i.expires > ? AND ",
        newest!(),
        " UNION ALL \
         SELECT e.id, e.created_at, i.d, e.json FROM p2p_index i JOIN events e ON e.id = i.id \
         WHERE i.pubkey = ? AND i.z = 'order' AND i.s = 'pending' AND i.expires IS NULL AND ",
        newest!()
    ))
    .bind(pubkey)
    .bind(generated)
    .bind(pubkey)
    .fetch_all(pool)
    .await?;
    // A deletion withdraws the versions up to its created_at: only those from the oldest event above on
    // matter (the archive keeps only kind 5 with k = 35353 of a platform)
    let oldest = trades.iter().chain(&orders).map(|f| f.1).min().unwrap_or(from);
    let deletions: Vec<(String, i64, String)> =
        sqlx::query_as("SELECT id, created_at, json FROM events WHERE kind = 5 AND pubkey = ? AND created_at >= ?")
            .bind(pubkey)
            .bind(oldest.min(from))
            .fetch_all(pool)
            .await?;
    // Each deletion with the addresses (d) of this key it names: a = 35353:<pubkey>:<d>
    let prefix = format!("35353:{pubkey}:");
    let named: Vec<(String, i64, String, Vec<String>)> = deletions
        .into_iter()
        .map(|(id, at, json)| {
            let ds = serde_json::from_str::<Value>(&json)
                .ok()
                .and_then(|v| v["tags"].as_array().cloned())
                .unwrap_or_default()
                .iter()
                .filter(|t| t[0] == "a")
                .filter_map(|t| t[1].as_str()?.strip_prefix(&prefix).map(str::to_string))
                .filter(|d| !d.is_empty())
                .collect();
            (id, at, json, ds)
        })
        .collect();
    let deleted = |d: &str, at: i64| named.iter().any(|(_, t, _, ds)| *t >= at && ds.iter().any(|x| x == d));

    let mut events: Vec<(i64, String, String)> = Vec::new();
    let trade_ds: std::collections::HashSet<&str> = trades.iter().map(|f| f.2.as_str()).collect();
    for (id, at, d, json) in &orders {
        if !deleted(d, *at) {
            events.push((*at, id.clone(), json.clone()));
        }
    }
    for (id, at, json, ds) in &named {
        if *at >= from && ds.iter().any(|d| trade_ds.contains(d.as_str())) {
            events.push((*at, id.clone(), json.clone()));
        }
    }
    events.extend(trades.into_iter().map(|(id, at, _, json)| (at, id, json)));
    events.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    Ok(KeySnapshot {
        generated,
        days,
        events: events.into_iter().map(|(_, _, json)| json).collect(),
    })
}

/// The snapshot of a guest node (hex) at `generated`: every version of each order completed in the last
/// `days` days (its current version, as the page picks it, is success, and a trade, as in `orders`:
/// `logic::orders`, with the same rules as shared/orders.js), and the node's newest profile, relays and information. Not its
/// mostro-rates (not archived: the page takes the current one from the relays), nor a BTC/USD of each
/// order or a signed rate: a guest is computed in the page, which converts its orders to USD with
/// Coinbase. Only what isn't in the window is left out: the open orders come from the relays
pub async fn build_guest(
    pool: &SqlitePool,
    pubkey: &str,
    days: u32,
    generated: i64,
    lists: &PmLists,
) -> Result<KeySnapshot, sqlx::Error> {
    let from = generated - i64::from(days) * 86_400;
    // The orders with a version in the window (that of its completion, if it was completed in it), and
    // every version of them: the older ones give its origin and when it was taken
    let ds: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT d FROM events WHERE kind = 38383 AND pubkey = ? AND created_at >= ? AND d IS NOT NULL",
    )
    .bind(pubkey)
    .bind(from)
    .fetch_all(pool)
    .await?;
    // (id, created_at, d, json)
    type Found = (String, i64, Option<String>, String);
    let versions: Vec<Found> = sqlx::query_as(
        "SELECT id, created_at, d, json FROM events WHERE kind = 38383 AND pubkey = ? \
         AND d IN (SELECT value FROM json_each(?))",
    )
    .bind(pubkey)
    .bind(serde_json::to_string(&ds).expect("serializable"))
    .fetch_all(pool)
    .await?;
    let mut by_d: BTreeMap<String, Vec<Found>> = BTreeMap::new();
    for v in versions {
        by_d.entry(v.2.clone().unwrap_or_default()).or_default().push(v);
    }
    let mut events: Vec<(i64, String, String)> = Vec::new();
    for found in by_d.into_values() {
        let parsed: Vec<Order> = found
            .iter()
            .filter_map(|f| serde_json::from_str::<RawEvent>(&f.3).ok())
            .filter_map(|ev| parse_order(&ev, lists))
            .collect();
        if current_order(&parsed).is_some_and(|o| o.status == "success" && is_trade(&o) && o.ts >= from) {
            events.extend(found.into_iter().map(|(id, at, _, json)| (at, id, json)));
        }
    }
    // The newest metadata of each kind (the archive stores it only when it changes), by its created_at
    // and not by when it was stored: a relay may send an older version later
    let meta: Vec<(String, i64, String)> = sqlx::query_as(
        "SELECT id, created_at, json FROM events WHERE rowid IN \
         (SELECT (SELECT e3.rowid FROM events e3 WHERE e3.kind = e2.kind AND e3.pubkey = e2.pubkey AND e3.d IS e2.d \
                  ORDER BY e3.created_at DESC, e3.id DESC LIMIT 1) \
          FROM events e2 WHERE e2.kind IN (0, 10002, 38385) AND e2.pubkey = ? GROUP BY e2.kind, e2.d)",
    )
    .bind(pubkey)
    .fetch_all(pool)
    .await?;
    events.extend(meta.into_iter().map(|(id, at, json)| (at, id, json)));
    events.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    Ok(KeySnapshot {
        generated,
        days,
        events: events.into_iter().map(|(_, _, json)| json).collect(),
    })
}

/// The snapshots of a folder (`api/platforms/`, `api/nodes/`) whose key (`<hex>.json`) isn't one of `keys` any more: a
/// key taken out of .env stops being served. Returns how many it removed
pub fn remove_stale(dir: &std::path::Path, keys: &[String]) -> std::io::Result<usize> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e),
    };
    let mut removed = 0;
    for entry in entries {
        let path = entry?.path();
        let stale = path.extension().is_some_and(|x| x == "json")
            && path
                .file_stem()
                .and_then(|s| s.to_str())
                .is_some_and(|k| !keys.iter().any(|key| key == k));
        if stale {
            std::fs::remove_file(&path)?;
            removed += 1;
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::orders::tests::{lists, version};
    use crate::orders::{Cursor, sync};
    use crate::store::tests::{memory_store, rates};
    use nostr_sdk::prelude::*;

    #[tokio::test]
    async fn signed_events_unsigned_orders_and_prices() {
        let node = Keys::generate();
        // Another key in the archive and in `orders`: a guest node, or a node taken out of .env since
        let other = Keys::generate();
        let store = memory_store(&[node.public_key(), other.public_key()]).await;
        let profile = EventBuilder::new(Kind::Metadata, r#"{"name":"Nodo"}"#)
            .finalize(&node)
            .unwrap();
        let same_second = rates(&node, "mostro-rates", 1100);
        let tie = EventBuilder::new(Kind::from_u16(30078), r#"{"BTC":{"USD":1,"CUP":2}}"#)
            .tags([Tag::identifier("mostro-rates")])
            .custom_created_at(Timestamp::from_secs(1100))
            .finalize(&node)
            .unwrap();
        for ev in [
            version(&node, "a", "pending", 1000, "0", "3"),
            version(&node, "a", "success", 1200, "5000", "3"),
            // Not completed: none of its versions go
            version(&node, "b", "pending", 1300, "0", "1"),
            rates(&node, "mostro-rates", 900),
            same_second.clone(),
            // Republished in the same second with other content: still one newest, the greater id
            tie.clone(),
            profile.clone(),
            // An older profile that a relay sends after the newer one: stored later, but not the newest
            EventBuilder::new(Kind::Metadata, r#"{"name":"Antes"}"#)
                .custom_created_at(Timestamp::from_secs(500))
                .finalize(&node)
                .unwrap(),
            // Nothing of the other key goes
            version(&other, "x", "success", 1250, "5000", "3"),
            rates(&other, "mostro-rates", 1300),
            EventBuilder::new(Kind::Metadata, r#"{"name":"Otro"}"#)
                .finalize(&other)
                .unwrap(),
        ] {
            store.store("wss://a", &ev, 1).await.unwrap();
        }
        sqlx::query(
            "INSERT INTO node_orders (node, id, event_id, kind, status, fiat_code, fiat_amount, amount, premium, \
             price_from_api, payment_method, created_at, taken_at, invoice_held_at, imported) \
             VALUES (?, 'y', 'ev-y', 'buy', 'success', 'CUP', 2000, 4000, 2, 1, 'EnZona', 500, 600, 650, 1)",
        )
        .bind(other.public_key().to_hex())
        .execute(store.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO node_orders (node, id, event_id, kind, status, fiat_code, fiat_amount, amount, premium, \
             price_from_api, payment_method, created_at, taken_at, invoice_held_at, imported) \
             VALUES (?, 'c', 'ev-c', 'buy', 'success', 'CUP', 2000, 4000, 2, 1, 'EnZona', 500, 600, 650, 1)",
        )
        .bind(node.public_key().to_hex())
        .execute(store.pool())
        .await
        .unwrap();
        sync(
            store.pool(),
            &lists(),
            &[node.public_key(), other.public_key()],
            Cursor::default(),
        )
        .await
        .unwrap();
        sqlx::query(
            "UPDATE orders SET btc_usd = 90000, btc_usd_source = 'coinbase', btc_usd_at = 1200 \
             WHERE key LIKE '%:a' OR key LIKE '%:x'",
        )
        .execute(store.pool())
        .await
        .unwrap();
        let in_orders: i64 = sqlx::query_scalar("SELECT count(*) FROM orders WHERE node = ?")
            .bind(other.public_key().to_hex())
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(in_orders, 2, "the other key's orders are in `orders`");
        let snap = build(store.pool(), &[node.public_key().to_hex()], None, 2000)
            .await
            .unwrap();
        let others = other.public_key().to_hex();
        assert!(snap.events.iter().all(|e| e["pubkey"] != others.as_str()));
        let profiles: Vec<&str> = snap
            .events
            .iter()
            .filter(|e| e["kind"] == 0)
            .map(|e| e["id"].as_str().unwrap())
            .collect();
        assert_eq!(profiles, [profile.id.to_hex()], "the newest profile by created_at");

        let kinds_and_status: Vec<(u64, String)> = snap
            .events
            .iter()
            .map(|e| {
                let s = e["tags"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|t| t[0] == "s")
                    .map(|t| t[1].as_str().unwrap().to_string());
                (e["kind"].as_u64().unwrap(), s.unwrap_or_default())
            })
            .collect();
        // Both versions of «a», the newest mostro-rates only, the profile; nothing of «b»
        assert_eq!(snap.events.len(), 4, "{kinds_and_status:?}");
        assert_eq!(kinds_and_status.iter().filter(|(k, _)| *k == 38383).count(), 2);
        let rates_ts: Vec<i64> = snap
            .events
            .iter()
            .filter(|e| e["kind"] == 30078)
            .map(|e| e["created_at"].as_i64().unwrap())
            .collect();
        assert_eq!(rates_ts, [1100]);
        // Of the two of that second, the greater id
        let newest = snap.events.iter().find(|e| e["kind"] == 30078).unwrap()["id"]
            .as_str()
            .unwrap();
        assert_eq!(newest, same_second.id.to_hex().max(tie.id.to_hex()));
        // Every event is the signed one: it verifies
        for e in &snap.events {
            assert!(Event::from_json(e.to_string()).unwrap().verify().is_ok());
        }
        // The unsigned order, merged as in `orders`
        let pk = node.public_key().to_hex();
        assert_eq!(
            snap.node_orders,
            vec![NodeOrder {
                key: format!("{pk}:c"),
                node: pk.clone(),
                id: "ev-c".into(),
                ts: 650,
                taken_at: Some(600),
                side: "buy".into(),
                fiat: "CUP".into(),
                fa: 2000.0,
                amt: 4000.0,
                premium: 2.0,
                origin: Some(super::Origin {
                    fixed: false,
                    premium: 2.0
                }),
                pm: vec!["EnZona".into()],
                pm_keys: vec!["EnZona".into()],
            }]
        );
        assert_eq!(snap.btc_usd.len(), 1);
        assert_eq!(snap.btc_usd[&format!("{pk}:a")].usd, 90000.0);
        let json = serde_json::to_value(&snap).unwrap();
        assert!(json["rate"].is_null());
        assert_eq!(json["nodeOrders"][0]["takenAt"], 600);
        assert!(json["btcUsd"][format!("{pk}:a")].get("ref").is_none());
    }

    /// A kind 35353 event of `keys` with these tags (besides d)
    fn p2p(keys: &Keys, d: &str, tags: &[(&str, &str)], at: u64) -> Event {
        EventBuilder::new(Kind::from_u16(35353), "")
            .tags(std::iter::once(Tag::identifier(d)).chain(tags.iter().map(|(k, v)| Tag::parse([*k, *v]).unwrap())))
            .custom_created_at(Timestamp::from_secs(at))
            .finalize(keys)
            .unwrap()
    }

    fn deletion(keys: &Keys, ds: &[&str], at: u64) -> Event {
        let pk = keys.public_key().to_hex();
        EventBuilder::new(Kind::from_u16(5), "")
            .tags(
                ds.iter()
                    .map(|d| Tag::parse(["a", &format!("35353:{pk}:{d}")]).unwrap())
                    .chain([Tag::parse(["k", "35353"]).unwrap()]),
            )
            .custom_created_at(Timestamp::from_secs(at))
            .finalize(keys)
            .unwrap()
    }

    const DAY: u64 = 86_400;
    const GENERATED: u64 = 100 * DAY;
    const TRADE: &[(&str, &str)] = &[("z", "trade")];
    const PENDING: &[(&str, &str)] = &[("z", "order"), ("s", "pending")];

    #[tokio::test]
    async fn platform_snapshot_trades_of_the_window_open_orders_and_their_deletions() {
        use crate::store::tests::platforms_store;
        let platform = Keys::generate();
        let other = Keys::generate();
        let store = platforms_store(&[], &[platform.public_key(), other.public_key()]).await;
        let g = GENERATED;
        // Two versions in the same second: the greater id wins, as newerDoc in shared/p2p.js
        let tie_a = p2p(&platform, "t-tie", &[("z", "trade"), ("fa", "1")], g - DAY);
        let tie_b = p2p(&platform, "t-tie", &[("z", "trade"), ("fa", "2")], g - DAY);
        let tie = if tie_a.id > tie_b.id { &tie_a } else { &tie_b };
        let trade_old_version = p2p(&platform, "t-new", TRADE, g - 2 * DAY);
        let trade_new_version = p2p(&platform, "t-new", &[("z", "trade"), ("fa", "9")], g - DAY);
        let in_window = p2p(&platform, "t-in", TRADE, g - 6 * DAY);
        let out_of_window = p2p(&platform, "t-out", TRADE, g - 8 * DAY);
        let deleted_trade = p2p(&platform, "t-del", TRADE, g - 3 * DAY);
        let its_deletion = deletion(&platform, &["t-del"], g - 3 * DAY + 10);
        let deletion_out = deletion(&platform, &["t-out"], g - 8 * DAY + 10);
        // Open orders: an old one still open (published before the window), without expiration
        let open_old = p2p(&platform, "o-open", PENDING, g - 9 * DAY);
        let open_until = p2p(
            &platform,
            "o-until",
            &[("z", "order"), ("s", "pending"), ("expires_at", &(g + 60).to_string())],
            g - DAY,
        );
        let expired_at = p2p(
            &platform,
            "o-exp1",
            &[("z", "order"), ("s", "pending"), ("expires_at", &g.to_string())],
            g - DAY,
        );
        let expired_nip40 = p2p(
            &platform,
            "o-exp2",
            &[
                ("z", "order"),
                ("s", "pending"),
                ("expires_at", &(g + 600).to_string()),
                ("expiration", &(g - 1).to_string()),
            ],
            g - DAY,
        );
        // "0" is no expiration (shared/p2p.js)
        let zero = p2p(
            &platform,
            "o-zero",
            &[("z", "order"), ("s", "pending"), ("expires_at", "0")],
            g - DAY,
        );
        // Taken: its newest version isn't pending
        let taken_pending = p2p(&platform, "o-taken", PENDING, g - 2 * DAY);
        let taken = p2p(&platform, "o-taken", &[("z", "order"), ("s", "success")], g - DAY);
        // Republished: only the newest pending version
        let first = p2p(&platform, "o-again", PENDING, g - 2 * DAY);
        let again = p2p(
            &platform,
            "o-again",
            &[("z", "order"), ("s", "pending"), ("fa", "5")],
            g - DAY,
        );
        // Deleted after it was published, and one deleted only before its newest version
        let deleted_order = p2p(&platform, "o-del", PENDING, g - 2 * DAY);
        let order_deletion = deletion(&platform, &["o-del"], g - 2 * DAY + 5);
        let back = p2p(&platform, "o-back", PENDING, g - DAY);
        let earlier_deletion = deletion(&platform, &["o-back"], g - DAY - 5);
        // Another key: nothing of it
        let others_trade = p2p(&other, "t-in", TRADE, g - DAY);
        let others_order = p2p(&other, "o-x", PENDING, g - DAY);
        for ev in [
            &tie_a,
            &tie_b,
            &trade_old_version,
            &trade_new_version,
            &in_window,
            &out_of_window,
            &deleted_trade,
            &its_deletion,
            &deletion_out,
            &open_old,
            &open_until,
            &expired_at,
            &expired_nip40,
            &zero,
            &taken_pending,
            &taken,
            &first,
            &again,
            &deleted_order,
            &order_deletion,
            &back,
            &earlier_deletion,
            &others_trade,
            &others_order,
        ] {
            assert_eq!(store.store("wss://a", ev, 1).await.unwrap(), crate::store::Stored::New);
        }
        let snap = build_platform(store.pool(), &platform.public_key().to_hex(), 7, g as i64)
            .await
            .unwrap();
        let json: Value = serde_json::from_str(&snap.to_json()).unwrap();
        assert_eq!(
            (
                json["version"].as_u64(),
                json["generated"].as_u64(),
                json["days"].as_u64()
            ),
            (Some(1), Some(g), Some(7))
        );
        let ids: Vec<String> = json["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["id"].as_str().unwrap().to_string())
            .collect();
        let mut want: Vec<&Event> = vec![
            tie,
            &trade_new_version,
            &in_window,
            &deleted_trade,
            &its_deletion,
            &open_old,
            &open_until,
            &zero,
            &again,
            &back,
        ];
        // Newest first, ties by the greater id
        want.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| b.id.cmp(&a.id)));
        let want: Vec<String> = want.iter().map(|e| e.id.to_hex()).collect();
        assert_eq!(ids, want);
        // Signed events as archived: each one verifies
        for e in json["events"].as_array().unwrap() {
            assert!(Event::from_json(e.to_string()).unwrap().verify().is_ok());
        }
        // A longer window takes the older trade, and the deletion of it
        let wide = build_platform(store.pool(), &platform.public_key().to_hex(), 30, g as i64)
            .await
            .unwrap();
        let wide = wide.to_json();
        assert!(wide.contains(&out_of_window.id.to_hex()) && wide.contains(&deletion_out.id.to_hex()));
        // Nothing archived of a key: an empty snapshot
        let none = build_platform(store.pool(), &Keys::generate().public_key().to_hex(), 7, g as i64)
            .await
            .unwrap();
        assert!(none.events.is_empty());
    }

    #[tokio::test]
    async fn guest_snapshot_every_version_of_its_orders_completed_in_the_window_and_its_metadata() {
        use crate::store::tests::sources_store;
        let guest = Keys::generate();
        let other = Keys::generate();
        let store = sources_store(&[], &[guest.public_key(), other.public_key()], &[]).await;
        let g = GENERATED;
        // Completed in the window, published before it: its pending and in-progress go too
        let old_pending = version(&guest, "a", "pending", g - 40 * DAY, "0", "3");
        let taken = version(&guest, "a", "in-progress", g - 31 * DAY, "5000", "3");
        let done = version(&guest, "a", "success", g - 29 * DAY, "5000", "3");
        // Completed before the window
        let before = version(&guest, "b", "success", g - 31 * DAY, "5000", "3");
        // Open, canceled, or completed and then replaced by a later version: not completed now
        let open = version(&guest, "c", "pending", g - DAY, "0", "3");
        let canceled_pending = version(&guest, "d", "pending", g - 2 * DAY, "0", "3");
        let canceled = version(&guest, "d", "canceled", g - DAY, "0", "3");
        // Completed without sats: not a trade, as in `orders`
        let no_sats = version(&guest, "e", "success", g - DAY, "0", "0");
        // Another node's completed order
        let others = version(&other, "a", "success", g - DAY, "5000", "3");
        let profile = EventBuilder::new(Kind::Metadata, r#"{"name":"Invitado"}"#)
            .custom_created_at(Timestamp::from_secs(g - 50 * DAY))
            .finalize(&guest)
            .unwrap();
        let others_profile = EventBuilder::new(Kind::Metadata, r#"{"name":"Otro"}"#)
            .finalize(&other)
            .unwrap();
        // An older profile that a relay sends after the newer one: stored later, but not the newest
        let older_profile = EventBuilder::new(Kind::Metadata, r#"{"name":"Antes"}"#)
            .custom_created_at(Timestamp::from_secs(g - 60 * DAY))
            .finalize(&guest)
            .unwrap();
        for ev in [
            &old_pending,
            &taken,
            &done,
            &before,
            &open,
            &canceled_pending,
            &canceled,
            &no_sats,
            &others,
            &profile,
            &others_profile,
            &older_profile,
        ] {
            assert_eq!(store.store("wss://a", ev, 1).await.unwrap(), crate::store::Stored::New);
        }
        let pk = guest.public_key().to_hex();
        let snap = build_guest(store.pool(), &pk, 30, g as i64, &lists()).await.unwrap();
        let json: Value = serde_json::from_str(&snap.to_json()).unwrap();
        assert_eq!(
            (
                json["version"].as_u64(),
                json["generated"].as_u64(),
                json["days"].as_u64()
            ),
            (Some(1), Some(g), Some(30))
        );
        let ids: Vec<String> = json["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["id"].as_str().unwrap().to_string())
            .collect();
        // Newest first; the profile, however old, because it is the newest
        let want: Vec<String> = [&done, &taken, &old_pending, &profile]
            .iter()
            .map(|e| e.id.to_hex())
            .collect();
        assert_eq!(ids, want);
        for e in json["events"].as_array().unwrap() {
            assert!(Event::from_json(e.to_string()).unwrap().verify().is_ok());
        }
        // A longer window takes the order completed before
        let wide = build_guest(store.pool(), &pk, 60, g as i64, &lists())
            .await
            .unwrap()
            .to_json();
        assert!(wide.contains(&before.id.to_hex()));
        // Nothing archived of a key: an empty snapshot
        let none = build_guest(
            store.pool(),
            &Keys::generate().public_key().to_hex(),
            30,
            g as i64,
            &lists(),
        )
        .await
        .unwrap();
        assert!(none.events.is_empty());
    }

    #[test]
    fn stale_platform_snapshots_are_removed() {
        let dir = std::env::temp_dir().join(format!("tasak-stale-{}", std::process::id()));
        assert_eq!(remove_stale(&dir, &[]).unwrap(), 0, "no folder yet: nothing to do");
        std::fs::create_dir_all(&dir).unwrap();
        for f in ["kept.json", "gone.json", "notes.txt"] {
            std::fs::write(dir.join(f), "{}").unwrap();
        }
        assert_eq!(remove_stale(&dir, &["kept".to_string()]).unwrap(), 1);
        assert!(dir.join("kept.json").exists() && !dir.join("gone.json").exists() && dir.join("notes.txt").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
