-- One row per kind 35353 event with a d tag (orders and trades of other assets, the NIP proposed in
-- nostr-protocol/nips#2541): what the platform snapshot needs to find the trades of a window and the open
-- orders without reading the JSON of the whole history. Derived from `events`: Store::store writes it in
-- the same transaction, and this migration fills it with what was already archived.
CREATE TABLE p2p_index (
    id TEXT PRIMARY KEY NOT NULL REFERENCES events (id),
    pubkey TEXT NOT NULL,
    d TEXT NOT NULL,
    z TEXT,                             -- order | trade (the first z tag, as published)
    s TEXT,                             -- an order's status (the first s tag)
    created_at INTEGER NOT NULL,
    expires INTEGER                     -- the earliest of expires_at and expiration (unix s); NULL: neither
) STRICT;
-- The trades of a platform's key since a moment
CREATE INDEX p2p_by_doc ON p2p_index (pubkey, z, created_at);
-- Whether a version is the newest one of its address
CREATE INDEX p2p_by_address ON p2p_index (pubkey, d, created_at);
-- The pending versions that haven't expired yet
CREATE INDEX p2p_open ON p2p_index (pubkey, z, s, expires);

-- The tags as Store::store reads them: the first one of each name; a time only if it is a whole number
-- of digits above zero (0 = none)
INSERT INTO p2p_index (id, pubkey, d, z, s, created_at, expires)
WITH tags AS (
    SELECT e.id, e.pubkey, e.d, e.created_at,
        (SELECT json_extract(t.value, '$[1]') FROM json_each(e.json, '$.tags') t
         WHERE json_extract(t.value, '$[0]') = 'z' ORDER BY t.key LIMIT 1) AS z,
        (SELECT json_extract(t.value, '$[1]') FROM json_each(e.json, '$.tags') t
         WHERE json_extract(t.value, '$[0]') = 's' ORDER BY t.key LIMIT 1) AS s,
        (SELECT json_extract(t.value, '$[1]') FROM json_each(e.json, '$.tags') t
         WHERE json_extract(t.value, '$[0]') = 'expires_at' ORDER BY t.key LIMIT 1) AS expires_at,
        (SELECT json_extract(t.value, '$[1]') FROM json_each(e.json, '$.tags') t
         WHERE json_extract(t.value, '$[0]') = 'expiration' ORDER BY t.key LIMIT 1) AS expiration
    FROM events e WHERE e.kind = 35353 AND e.d IS NOT NULL AND e.d <> ''
), times AS (
    SELECT id, pubkey, d, created_at, z, s,
        CASE WHEN typeof(expires_at) = 'text' AND length(expires_at) BETWEEN 1 AND 18
                  AND expires_at NOT GLOB '*[^0-9]*' AND CAST(expires_at AS INTEGER) > 0
             THEN CAST(expires_at AS INTEGER) END AS a,
        CASE WHEN typeof(expiration) = 'text' AND length(expiration) BETWEEN 1 AND 18
                  AND expiration NOT GLOB '*[^0-9]*' AND CAST(expiration AS INTEGER) > 0
             THEN CAST(expiration AS INTEGER) END AS b
    FROM tags
)
SELECT id, pubkey, d,
    CASE WHEN typeof(z) = 'text' THEN z END,
    CASE WHEN typeof(s) = 'text' THEN s END,
    created_at,
    CASE WHEN a IS NULL THEN b WHEN b IS NULL THEN a ELSE min(a, b) END
FROM times;
