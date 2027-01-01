//! The archive's database (SQLite, in ARCHIVE_DIR): which events are stored and how. Every write is
//! idempotent: the same event stored twice, from the relays or from an import, leaves the same rows.

use nostr_sdk::prelude::*;
use sqlx::SqlitePool;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Duration;
use tokio::sync::Mutex;

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./migrations");

/// Orders (NIP-69): every version of every currency
pub const ORDERS: u16 = 38383;
/// The node's prices (kind 30078 with d = mostro-rates); relays drop them 10 min after publication
pub const RATES: u16 = 30078;
pub const RATES_D: &str = "mostro-rates";
/// The node's profile (0), relays (10002) and information (38385), republished every 1–5 min
pub const META: [u16; 3] = [0, 10002, 38385];
/// Orders and trades of assets other than bitcoin (NIP-XX, nostr-protocol/nips#2541): every version
pub const ASSETS: u16 = 35353;
/// Deletion requests (NIP-09): a platform withdraws a trade of kind 35353 with one, tagged k = 35353
pub const DELETION: u16 = 5;

/// File name of the database inside ARCHIVE_DIR
pub const FILE: &str = "tasak.sqlite";

pub async fn open(path: &Path) -> Result<SqlitePool, sqlx::Error> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        // Readers (the future indexer) don't block the writer; NORMAL is durable against crashes, and
        // what a power cut loses the relays still have
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(30));
    let pool = SqlitePoolOptions::new()
        .max_connections(4)
        .connect_with(options)
        .await?;
    MIGRATOR.run(&pool).await?;
    Ok(pool)
}

/// What became of an event offered to the archive
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stored {
    /// Stored for the first time
    New,
    /// Already stored: only which relay sent it is recorded
    Known,
    /// Node metadata with the same content as the last one stored (the node republishes it)
    Unchanged,
    /// Not from a configured node or platform, a kind that isn't archived, or an invalid id or signature
    Rejected,
}

/// (kind, pubkey, d) of a node's metadata event
type MetaKey = (u16, String, String);

/// The newest metadata stored of a (kind, pubkey, d): its created_at, id and fingerprint
#[derive(Debug, Clone, PartialEq)]
struct NewestMeta {
    at: u64,
    id: String,
    print: String,
}

impl NewestMeta {
    fn of(ev: &Event) -> Self {
        Self {
            at: ev.created_at.as_secs(),
            id: ev.id.to_hex(),
            print: fingerprint(ev),
        }
    }

    /// Whether it replaces `other`: later, or as late with a greater id (as the snapshots pick it)
    fn newer_than(&self, other: &NewestMeta) -> bool {
        (self.at, &self.id) > (other.at, &other.id)
    }
}

pub struct Store {
    pool: SqlitePool,
    nodes: HashSet<PublicKey>,
    /// Guest nodes (OTHER_MOSTRO_PUBKEYS): their orders and metadata, for their snapshot; not their
    /// mostro-rates (republished every 5 min and of no use without pricing their orders: the page takes
    /// the current one from the relays), and never part of the Tasa K
    guests: HashSet<PublicKey>,
    /// Other P2P platforms (PLATFORMS): only their orders and trades, never part of the Tasa K
    platforms: HashSet<PublicKey>,
    /// One write at a time, so «already stored?» and the insert don't race between the live
    /// subscription and a catch-up; it also guards the newest metadata of each node, by its created_at
    /// and not by when it was stored: an older version a relay sends later must not hide the current one
    last_meta: Mutex<HashMap<MetaKey, NewestMeta>>,
}

impl Store {
    pub async fn new(
        pool: SqlitePool,
        nodes: impl IntoIterator<Item = PublicKey>,
        guests: impl IntoIterator<Item = PublicKey>,
        platforms: impl IntoIterator<Item = PublicKey>,
    ) -> Result<Self, sqlx::Error> {
        // The newest metadata stored for each node and kind (ties by the greater id)
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT json FROM events WHERE rowid IN \
             (SELECT (SELECT e3.rowid FROM events e3 WHERE e3.kind = e2.kind AND e3.pubkey = e2.pubkey AND e3.d IS e2.d \
                      ORDER BY e3.created_at DESC, e3.id DESC LIMIT 1) \
              FROM events e2 WHERE e2.kind IN (0, 10002, 38385) GROUP BY e2.kind, e2.pubkey, e2.d)",
        )
        .fetch_all(&pool)
        .await?;
        let last_meta = rows
            .iter()
            .filter_map(|json| Event::from_json(json).ok())
            .map(|ev| (meta_key(&ev), NewestMeta::of(&ev)))
            .collect();
        Ok(Self {
            pool,
            nodes: nodes.into_iter().collect(),
            guests: guests.into_iter().collect(),
            platforms: platforms.into_iter().collect(),
            last_meta: Mutex::new(last_meta),
        })
    }

    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    /// Whether the event is something the archive keeps: from a configured node, guest node or platform
    /// and of a kind archived for it
    pub fn accepts(&self, ev: &Event) -> bool {
        if self.nodes.contains(&ev.pubkey) {
            match ev.kind.as_u16() {
                ORDERS => true,
                RATES => ev.tags.identifier().as_deref() == Some(RATES_D),
                k => META.contains(&k),
            }
        } else if self.guests.contains(&ev.pubkey) {
            let k = ev.kind.as_u16();
            k == ORDERS || META.contains(&k)
        } else if self.platforms.contains(&ev.pubkey) {
            match ev.kind.as_u16() {
                ORDERS | ASSETS => true,
                DELETION => ev.tags.iter().any(|t| t.as_slice() == ["k", "35353"]),
                _ => false,
            }
        } else {
            false
        }
    }

    /// Stores `ev` as sent by `relay` at `received` (unix seconds)
    pub async fn store(&self, relay: &str, ev: &Event, received: i64) -> Result<Stored, sqlx::Error> {
        // The signature too when the id is already stored: otherwise a relay could resend a stored event
        // with a forged signature and be recorded as one that had it
        if !self.accepts(ev) || !ev.verify_id() || !ev.verify_signature() {
            return Ok(Stored::Rejected);
        }
        let id = ev.id.to_hex();
        let mut last_meta = self.last_meta.lock().await;
        let known: Option<i64> = sqlx::query_scalar("SELECT 1 FROM events WHERE id = ?")
            .bind(&id)
            .fetch_optional(&self.pool)
            .await?;
        let meta = META
            .contains(&ev.kind.as_u16())
            .then(|| (meta_key(ev), NewestMeta::of(ev)));
        // The same content as the newest stored: nothing new (republished, or an older copy of it)
        if known.is_none()
            && let Some((key, newest)) = &meta
            && last_meta.get(key).is_some_and(|m| m.print == newest.print)
        {
            return Ok(Stored::Unchanged);
        }
        let mut tx = self.pool.begin().await?;
        let stored = if known.is_some() {
            Stored::Known
        } else {
            sqlx::query(
                "INSERT INTO events (id, pubkey, kind, created_at, d, received, json) VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&id)
            .bind(ev.pubkey.to_hex())
            .bind(i64::from(ev.kind.as_u16()))
            .bind(ev.created_at.as_secs() as i64)
            .bind(ev.tags.identifier())
            .bind(received)
            .bind(ev.as_json())
            .execute(&mut *tx)
            .await?;
            if let Some(row) = P2pRow::of(ev) {
                sqlx::query(
                    "INSERT OR IGNORE INTO p2p_index (id, pubkey, d, z, s, created_at, expires) VALUES (?, ?, ?, ?, ?, ?, ?)",
                )
                .bind(&id)
                .bind(ev.pubkey.to_hex())
                .bind(row.d)
                .bind(row.z)
                .bind(row.s)
                .bind(ev.created_at.as_secs() as i64)
                .bind(row.expires)
                .execute(&mut *tx)
                .await?;
            }
            // Only if it is the newest: an older version with other content is kept, but doesn't become the
            // content new events are compared with
            if let Some((key, newest)) = meta
                && last_meta.get(&key).is_none_or(|m| newest.newer_than(m))
            {
                last_meta.insert(key, newest);
            }
            Stored::New
        };
        sqlx::query("INSERT OR IGNORE INTO event_relays (id, relay, received) VALUES (?, ?, ?)")
            .bind(&id)
            .bind(relay)
            .bind(received)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(stored)
    }

    /// Where to resume `relay` after a restart (unix seconds): the earliest of the last times it sent an
    /// event of each of `authors`, or none (the whole history) if it never sent one of some author. By
    /// author: a node or platform added to an archive that already has others' recent events still gets
    /// its whole history
    pub async fn last_received(&self, relay: &str, authors: &[PublicKey]) -> Result<Option<i64>, sqlx::Error> {
        let keys = serde_json::to_string(&authors.iter().map(|a| a.to_hex()).collect::<Vec<_>>())
            .expect("a list of strings is always serializable");
        sqlx::query_scalar(
            "SELECT CASE WHEN count(*) < ? THEN NULL ELSE min(last) END FROM \
             (SELECT max(r.received) AS last FROM event_relays r JOIN events e ON e.id = r.id \
              WHERE r.relay = ? AND e.pubkey IN (SELECT value FROM json_each(?)) GROUP BY e.pubkey)",
        )
        .bind(authors.len() as i64)
        .bind(relay)
        .bind(keys)
        .fetch_one(&self.pool)
        .await
    }

    /// Stores one Yadio response (`data`, JSON) as downloaded from `url`
    pub async fn store_yadio(&self, received: i64, url: &str, data: &str) -> Result<bool, sqlx::Error> {
        let r = sqlx::query("INSERT OR IGNORE INTO yadio (received, url, data) VALUES (?, ?, ?)")
            .bind(received)
            .bind(url)
            .bind(data)
            .execute(&self.pool)
            .await?;
        Ok(r.rows_affected() > 0)
    }
}

/// What `p2p_index` keeps of a kind 35353 event, read as migrations/0004_p2p_index.sql reads the events
/// archived before it: the first tag of each name; a time only if it is a whole number of digits above
/// zero (0 = none). None for other kinds and without a d tag
struct P2pRow {
    d: String,
    z: Option<String>,
    s: Option<String>,
    expires: Option<i64>,
}

impl P2pRow {
    fn of(ev: &Event) -> Option<Self> {
        if ev.kind.as_u16() != ASSETS {
            return None;
        }
        let first = |name: &str| {
            ev.tags
                .iter()
                .map(|t| t.as_slice())
                .find(|t| t.first().map(String::as_str) == Some(name))
                .and_then(|t| t.get(1).cloned())
        };
        let time = |name: &str| {
            first(name)
                .filter(|v| (1..=18).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|v| v.parse::<i64>().ok())
                .filter(|&t| t > 0)
        };
        let d = ev.tags.identifier().filter(|d| !d.is_empty())?;
        let expires = match (time("expires_at"), time("expiration")) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        Some(Self {
            d,
            z: first("z"),
            s: first("s"),
            expires,
        })
    }
}

fn meta_key(ev: &Event) -> MetaKey {
    (
        ev.kind.as_u16(),
        ev.pubkey.to_hex(),
        ev.tags.identifier().unwrap_or_default(),
    )
}

/// Content and tags without the publication date, the tags sorted (the node changes their order in
/// 10002 on each publication): equal fingerprints = the same metadata republished
fn fingerprint(ev: &Event) -> String {
    let mut tags: Vec<String> = ev
        .tags
        .iter()
        .filter(|t| t.as_slice().first().map(String::as_str) != Some("published_at"))
        .map(|t| serde_json::to_string(t.as_slice()).expect("strings always serialize"))
        .collect();
    tags.sort();
    serde_json::to_string(&(&ev.content, tags)).expect("strings always serialize")
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// An in-memory archive (one connection: each connection would be another empty database)
    pub async fn memory_store(nodes: &[PublicKey]) -> Store {
        platforms_store(nodes, &[]).await
    }

    /// The same, with platforms
    pub async fn platforms_store(nodes: &[PublicKey], platforms: &[PublicKey]) -> Store {
        sources_store(nodes, &[], platforms).await
    }

    /// The same, with guest nodes and platforms
    pub async fn sources_store(nodes: &[PublicKey], guests: &[PublicKey], platforms: &[PublicKey]) -> Store {
        let options = SqliteConnectOptions::new().in_memory(true).foreign_keys(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .min_connections(1)
            .idle_timeout(None)
            .max_lifetime(None)
            .connect_with(options)
            .await
            .unwrap();
        MIGRATOR.run(&pool).await.unwrap();
        Store::new(
            pool,
            nodes.iter().copied(),
            guests.iter().copied(),
            platforms.iter().copied(),
        )
        .await
        .unwrap()
    }

    pub fn order(keys: &Keys, d: &str, status: &str, at: u64) -> Event {
        EventBuilder::new(Kind::from_u16(ORDERS), "")
            .tags([
                Tag::identifier(d),
                Tag::parse(["s", status]).unwrap(),
                Tag::parse(["f", "CUP"]).unwrap(),
            ])
            .custom_created_at(Timestamp::from_secs(at))
            .finalize(keys)
            .unwrap()
    }

    pub fn rates(keys: &Keys, d: &str, at: u64) -> Event {
        EventBuilder::new(Kind::from_u16(RATES), r#"{"BTC":{"USD":100000,"CUP":44000000}}"#)
            .tags([Tag::identifier(d)])
            .custom_created_at(Timestamp::from_secs(at))
            .finalize(keys)
            .unwrap()
    }

    fn relays_info(keys: &Keys, relays: &[&str], at: u64) -> Event {
        EventBuilder::new(Kind::from_u16(10002), "")
            .tags(relays.iter().map(|r| Tag::parse(["r", r]).unwrap()))
            .custom_created_at(Timestamp::from_secs(at))
            .finalize(keys)
            .unwrap()
    }

    async fn count(store: &Store, sql: &'static str) -> i64 {
        sqlx::query_scalar(sql).fetch_one(store.pool()).await.unwrap()
    }

    #[tokio::test]
    async fn stores_each_event_once_and_every_relay_that_sent_it() {
        let node = Keys::generate();
        let store = memory_store(&[node.public_key()]).await;
        let ev = order(&node, "o1", "pending", 1000);
        assert_eq!(store.store("wss://a", &ev, 2000).await.unwrap(), Stored::New);
        assert_eq!(store.store("wss://b", &ev, 2001).await.unwrap(), Stored::Known);
        assert_eq!(store.store("wss://a", &ev, 2002).await.unwrap(), Stored::Known);
        assert_eq!(count(&store, "SELECT count(*) FROM events").await, 1);
        assert_eq!(count(&store, "SELECT count(*) FROM event_relays").await, 2);
        assert_eq!(count(&store, "SELECT received FROM events").await, 2000);
        let me = [node.public_key()];
        assert_eq!(store.last_received("wss://a", &me).await.unwrap(), Some(2000));
        assert_eq!(store.last_received("wss://c", &me).await.unwrap(), None);
        // Another author's events don't count, and an author that never sent one means the whole history
        let other = Keys::generate();
        assert_eq!(
            store.last_received("wss://a", &[other.public_key()]).await.unwrap(),
            None
        );
        let both = [node.public_key(), other.public_key()];
        assert_eq!(store.last_received("wss://a", &both).await.unwrap(), None);
        // With both: the earliest of their last ones
        let two = memory_store(&both).await;
        two.store("wss://a", &order(&node, "o1", "pending", 1000), 2000)
            .await
            .unwrap();
        two.store("wss://a", &order(&other, "o2", "pending", 1000), 1500)
            .await
            .unwrap();
        assert_eq!(two.last_received("wss://a", &both).await.unwrap(), Some(1500));
        // The stored JSON is the signed event: it verifies again
        let json: String = sqlx::query_scalar("SELECT json FROM events")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert!(Event::from_json(&json).unwrap().verify().is_ok());
        let d: String = sqlx::query_scalar("SELECT d FROM events")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert_eq!(d, "o1");
    }

    #[tokio::test]
    async fn keeps_every_version_of_an_order() {
        let node = Keys::generate();
        let store = memory_store(&[node.public_key()]).await;
        for (status, at) in [("pending", 1000), ("in-progress", 1100), ("success", 1200)] {
            assert_eq!(
                store
                    .store("wss://a", &order(&node, "o1", status, at), at as i64)
                    .await
                    .unwrap(),
                Stored::New
            );
        }
        assert_eq!(count(&store, "SELECT count(*) FROM events WHERE d = 'o1'").await, 3);
    }

    #[tokio::test]
    async fn rejects_other_authors_kinds_and_bad_signatures() {
        let node = Keys::generate();
        let other = Keys::generate();
        let store = memory_store(&[node.public_key()]).await;
        let reject = |ev: Event| {
            let store = &store;
            async move { store.store("wss://a", &ev, 1).await.unwrap() }
        };
        assert_eq!(reject(order(&other, "o1", "pending", 1000)).await, Stored::Rejected);
        let note = EventBuilder::new(Kind::TextNote, "hola").finalize(&node).unwrap();
        assert_eq!(reject(note).await, Stored::Rejected);
        // kind 30078 with another d is not mostro-rates
        assert_eq!(reject(rates(&node, "other-app", 1000)).await, Stored::Rejected);
        // Changed content: the id no longer matches
        let mut forged = order(&node, "o2", "success", 1000);
        forged.content = "x".into();
        assert_eq!(reject(forged).await, Stored::Rejected);
        // Valid id, signature from another key
        let good = order(&node, "o3", "success", 1000);
        let mut bad = good.clone();
        bad.sig = order(&other, "o3", "success", 1000).sig;
        assert_eq!(reject(bad).await, Stored::Rejected);
        assert_eq!(count(&store, "SELECT count(*) FROM events").await, 0);
        assert_eq!(reject(good.clone()).await, Stored::New);
        assert_eq!(reject(rates(&node, RATES_D, 1000)).await, Stored::New);
        // A stored event resent with a forged signature: no relay is recorded for it
        let mut resent = good.clone();
        resent.sig = order(&other, "o3", "success", 1000).sig;
        assert_eq!(store.store("wss://forger", &resent, 2).await.unwrap(), Stored::Rejected);
        assert_eq!(
            store.last_received("wss://forger", &[node.public_key()]).await.unwrap(),
            None
        );
    }

    /// An order or trade of NIP-XX (kind 35353)
    pub fn asset(keys: &Keys, d: &str, z: &str, at: u64) -> Event {
        EventBuilder::new(Kind::from_u16(ASSETS), "")
            .tags([
                Tag::identifier(d),
                Tag::parse(["c", "usdt"]).unwrap(),
                Tag::parse(["f", "USD"]).unwrap(),
                Tag::parse(["z", z]).unwrap(),
            ])
            .custom_created_at(Timestamp::from_secs(at))
            .finalize(keys)
            .unwrap()
    }

    fn deletion(keys: &Keys, k: &str, at: u64) -> Event {
        EventBuilder::new(Kind::from_u16(DELETION), "")
            .tags([
                Tag::parse(["a", &format!("{k}:{}:t1", keys.public_key().to_hex())]).unwrap(),
                Tag::parse(["k", k]).unwrap(),
            ])
            .custom_created_at(Timestamp::from_secs(at))
            .finalize(keys)
            .unwrap()
    }

    #[tokio::test]
    async fn keeps_only_the_orders_trades_and_their_deletions_of_a_platform() {
        let node = Keys::generate();
        let platform = Keys::generate();
        let store = platforms_store(&[node.public_key()], &[platform.public_key()]).await;
        let offer = |ev: Event| {
            let store = &store;
            async move { store.store("wss://a", &ev, 1).await.unwrap() }
        };
        for ev in [
            asset(&platform, "o1", "order", 1000),
            asset(&platform, "t1", "trade", 1000),
            order(&platform, "b1", "success", 1000),
            deletion(&platform, "35353", 1100),
        ] {
            assert_eq!(offer(ev).await, Stored::New);
        }
        // Not a node: no prices, metadata or other deletions
        for ev in [
            rates(&platform, RATES_D, 1000),
            relays_info(&platform, &["wss://a"], 1000),
            deletion(&platform, "1", 1100),
            EventBuilder::new(Kind::TextNote, "hola").finalize(&platform).unwrap(),
        ] {
            assert_eq!(offer(ev).await, Stored::Rejected);
        }
        // A node's kind 35353 is not archived: it is not one of the platforms
        assert_eq!(offer(asset(&node, "o2", "order", 1000)).await, Stored::Rejected);
        assert_eq!(count(&store, "SELECT count(*) FROM events").await, 4);
    }

    #[tokio::test]
    async fn an_older_metadata_version_sent_later_doesnt_hide_the_current_one() {
        let node = Keys::generate();
        let store = memory_store(&[node.public_key()]).await;
        let profile = |name: &str, at: u64| {
            EventBuilder::new(Kind::Metadata, format!(r#"{{"name":"{name}"}}"#))
                .custom_created_at(Timestamp::from_secs(at))
                .finalize(&node)
                .unwrap()
        };
        assert_eq!(
            store.store("wss://a", &profile("A", 300), 1).await.unwrap(),
            Stored::New
        );
        // An older version with other content, sent later by another relay: kept, but not the newest
        assert_eq!(
            store.store("wss://b", &profile("B", 200), 2).await.unwrap(),
            Stored::New
        );
        // The node now publishes B: new against the newest (A), not against the last stored
        let current = profile("B", 400);
        assert_eq!(store.store("wss://a", &current, 3).await.unwrap(), Stored::New);
        assert_eq!(
            store.store("wss://a", &profile("B", 460), 4).await.unwrap(),
            Stored::Unchanged
        );
        // The same after a restart: the newest comes from the database by its created_at
        let reopened = Store::new(store.pool().clone(), [node.public_key()], [], [])
            .await
            .unwrap();
        assert_eq!(
            reopened.store("wss://a", &profile("B", 520), 5).await.unwrap(),
            Stored::Unchanged
        );
        assert_eq!(
            reopened.store("wss://a", &profile("A", 580), 6).await.unwrap(),
            Stored::New
        );
    }

    #[tokio::test]
    async fn keeps_the_orders_and_metadata_of_a_guest_node_but_not_its_prices() {
        let guest = Keys::generate();
        let store = sources_store(&[], &[guest.public_key()], &[]).await;
        let offer = |ev: Event| {
            let store = &store;
            async move { store.store("wss://a", &ev, 1).await.unwrap() }
        };
        for ev in [
            order(&guest, "o1", "success", 1000),
            relays_info(&guest, &["wss://a"], 1000),
            EventBuilder::new(Kind::Metadata, r#"{"name":"Invitado"}"#)
                .finalize(&guest)
                .unwrap(),
        ] {
            assert_eq!(offer(ev).await, Stored::New);
        }
        // Its mostro-rates (every 5 min, of no use for it), other platforms' kinds and anything else: no
        for ev in [
            rates(&guest, RATES_D, 1000),
            asset(&guest, "t1", "trade", 1000),
            deletion(&guest, "35353", 1100),
            EventBuilder::new(Kind::TextNote, "hola").finalize(&guest).unwrap(),
        ] {
            assert_eq!(offer(ev).await, Stored::Rejected);
        }
        assert_eq!(count(&store, "SELECT count(*) FROM events").await, 3);
    }

    #[tokio::test]
    async fn stores_node_metadata_only_when_it_changes() {
        let node = Keys::generate();
        let store = memory_store(&[node.public_key()]).await;
        let first = relays_info(&node, &["wss://a", "wss://b"], 1000);
        assert_eq!(store.store("wss://a", &first, 1).await.unwrap(), Stored::New);
        // Republished with the tags in another order: the same metadata
        let again = relays_info(&node, &["wss://b", "wss://a"], 1060);
        assert_eq!(store.store("wss://a", &again, 2).await.unwrap(), Stored::Unchanged);
        let changed = relays_info(&node, &["wss://a"], 1120);
        assert_eq!(store.store("wss://a", &changed, 3).await.unwrap(), Stored::New);
        // After a restart the last fingerprint comes from the database
        let reopened = Store::new(store.pool().clone(), [node.public_key()], [], [])
            .await
            .unwrap();
        let same = relays_info(&node, &["wss://a"], 1180);
        assert_eq!(reopened.store("wss://a", &same, 4).await.unwrap(), Stored::Unchanged);
        assert_eq!(count(&reopened, "SELECT count(*) FROM events").await, 2);
    }

    #[tokio::test]
    async fn yadio_responses_are_stored_once() {
        let store = memory_store(&[]).await;
        assert!(store.store_yadio(1, "https://y", "[]").await.unwrap());
        assert!(!store.store_yadio(1, "https://y", "[]").await.unwrap());
        assert!(store.store_yadio(2, "https://y", "[]").await.unwrap());
    }

    #[tokio::test]
    async fn the_migration_indexes_the_archived_p2p_events_as_store_does() {
        let platform = Keys::generate();
        let tagged = |d: &str, tags: &[&[&str]], kind: u16, at: u64| {
            EventBuilder::new(Kind::from_u16(kind), "")
                .tags(
                    (!d.is_empty() || kind == ASSETS)
                        .then(|| Tag::identifier(d))
                        .into_iter()
                        .chain(tags.iter().map(|t| Tag::parse(t.iter().copied()).unwrap())),
                )
                .custom_created_at(Timestamp::from_secs(at))
                .finalize(&platform)
                .unwrap()
        };
        let events = [
            tagged("t1", &[&["z", "trade"]], ASSETS, 1000),
            // The first tag of each name; expires = the earliest time above zero
            tagged(
                "o1",
                &[
                    &["z", "order"],
                    &["z", "trade"],
                    &["s", "pending"],
                    &["s", "canceled"],
                    &["expires_at", "2000"],
                    &["expiration", "1500"],
                ],
                ASSETS,
                1001,
            ),
            tagged(
                "o2",
                &[
                    &["z", "order"],
                    &["s", "pending"],
                    &["expires_at", "0"],
                    &["expiration", "3000"],
                ],
                ASSETS,
                1002,
            ),
            // Not times: none
            tagged(
                "o3",
                &[&["z", "order"], &["expires_at", "12x"], &["expiration", "-5"]],
                ASSETS,
                1003,
            ),
            tagged(
                "o4",
                &[&["z", "order"], &["expires_at", "1234567890123456789"]],
                ASSETS,
                1004,
            ),
            // A tag without a value; another z
            tagged("o5", &[&["z"], &["s", "paused"]], ASSETS, 1005),
            tagged("o6", &[&["z", "other"]], ASSETS, 1006),
            // Without a d tag, or an empty one: no row
            tagged("", &[&["z", "trade"]], ASSETS, 1007),
            // Bitcoin orders of a platform: not kind 35353
            tagged("b1", &[&["s", "pending"]], ORDERS, 1008),
        ];
        let rows = |pool: SqlitePool| async move {
            sqlx::query_as::<_, (String, String, String, Option<String>, Option<String>, i64, Option<i64>)>(
                "SELECT id, pubkey, d, z, s, created_at, expires FROM p2p_index ORDER BY created_at",
            )
            .fetch_all(&pool)
            .await
            .unwrap()
        };
        // Stored by the archive
        let store = platforms_store(&[], &[platform.public_key()]).await;
        for ev in &events {
            assert_eq!(store.store("wss://a", ev, 1).await.unwrap(), Stored::New);
        }
        let by_store = rows(store.pool().clone()).await;
        // The same events in an archive from before the migration: 0004 fills the index the same way
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(SqliteConnectOptions::new().in_memory(true))
            .await
            .unwrap();
        for sql in [
            include_str!("../migrations/0001_events.sql"),
            include_str!("../migrations/0002_orders.sql"),
            include_str!("../migrations/0003_node_orders.sql"),
        ] {
            sqlx::raw_sql(sql).execute(&pool).await.unwrap();
        }
        for ev in &events {
            sqlx::query(
                "INSERT INTO events (id, pubkey, kind, created_at, d, received, json) VALUES (?, ?, ?, ?, ?, 1, ?)",
            )
            .bind(ev.id.to_hex())
            .bind(ev.pubkey.to_hex())
            .bind(i64::from(ev.kind.as_u16()))
            .bind(ev.created_at.as_secs() as i64)
            .bind(ev.tags.identifier())
            .bind(ev.as_json())
            .execute(&pool)
            .await
            .unwrap();
        }
        sqlx::raw_sql(include_str!("../migrations/0004_p2p_index.sql"))
            .execute(&pool)
            .await
            .unwrap();
        let by_migration = rows(pool).await;
        assert_eq!(by_migration, by_store);
        let summary: Vec<_> = by_store
            .iter()
            .map(|r| (r.2.as_str(), r.3.as_deref(), r.4.as_deref(), r.6))
            .collect();
        assert_eq!(
            summary,
            [
                ("t1", Some("trade"), None, None),
                ("o1", Some("order"), Some("pending"), Some(1500)),
                ("o2", Some("order"), Some("pending"), Some(3000)),
                ("o3", Some("order"), None, None),
                ("o4", Some("order"), None, None),
                ("o5", None, Some("paused"), None),
                ("o6", Some("other"), None, None),
            ]
        );
    }
}
