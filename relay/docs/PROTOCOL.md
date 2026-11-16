# Aide relay protocol v1

Normative executable contracts: [`src/protocol/index.ts`](../src/protocol/index.ts). Cryptographic encoding: [`src/crypto/index.ts`](../src/crypto/index.ts). All peers connect outbound to `wss://<relay>/v1/ws`. TLS certificate validation is mandatory. Plain WS/HTTP is accepted by the supplied client/config only on loopback for development.

## Wire format and versioning

One JSON object per text WebSocket frame. All messages contain `v: 1` and `type`. Client messages also require an `id` (16–64 base64url characters; generate 16 random bytes, encoded without padding). Direct relay responses contain `replyTo`, echoing that ID. Unsolicited notifications do not. These relay IDs are separate from the **application** `requestId` inside ciphertext. Unknown fields are rejected. Base64 encoding everywhere is URL-safe, without padding. Binary WS messages are not supported.

A future incompatible change needs a new `v` and transcript domain. `hello.versions` advertises supported versions, with 1 required here. An unknown envelope version, or a hello that omits supported version 1, receives `UNSUPPORTED_VERSION` and closes with 1008. No downgrade is attempted. Do not use a version before negotiating its authentication transcript.

| Bound | v1 value |
| --- | --- |
| Maximum incoming WS frame | 256 KiB UTF-8, before JSON parsing |
| Clear metadata | 8 KiB after removing `payload` |
| Opaque `send.payload` | 240 Ki characters, includes the serialized E2E wire object |
| Pair handshake payload | 4,096 characters |
| Per-connection rate | 600 messages / fixed 60-second window, including auth and heartbeat |
| Per-connection handler backlog | 32 messages |
| Connected sockets / process | 2,000, including unauthenticated connections |
| Unauthenticated connection timeout | 10 seconds |
| Phones / desktop | 10; one desktop per phone identity |
| Active pairing offers / desktop | 10, subject to phone capacity at completion |
| Pairing lifetime | At most 5 minutes from offer registration |
| Transfer | 25 MiB; 96 KiB binary chunks; two transfers / peer; 60 seconds to reassemble |
| Buffered outbound socket data | `send` to a recipient with more than 512 KiB (two maximum frames) buffered is refused with retryable `BACKPRESSURE`; the recipient stays connected. For other relay-originated frames (presence, pairing, acks) more than 1 MiB (four maximum frames) buffered closes that socket with 1013 |
| Push | One request per desktop per 5 seconds, survives socket replacement |

The server's `ws.maxPayload` rejects over-limit frames before allocation of a complete oversized body. For structured frames below that limit with oversized payload/metadata, it sends `MESSAGE_TOO_LARGE` and closes 1009. For transport-level oversize, a best-effort error is sent through ws's error handler; the 1009 close is authoritative. The client must handle close without a JSON error. Invalid JSON, schema errors, binary messages and protocol state violations close 1008. Authorization or operational errors normally leave the authenticated socket open. Rate violations close 1008 at the parser/backlog boundary.

## Device identity and relay authentication

Each app generates and securely stores an Ed25519 identity using sodium. Its `deviceId` is base64url(BLAKE2b-128(raw 32-byte public key)); public keys encode to 43 characters. Private keys stay exclusively on the device. Public key changes require a new identity and pairing. `serializeIdentity` is a serialization helper, **not** secure storage; apps must put its result in the OS keystore/encrypted vault.

1. Send `hello { role: "desktop" | "phone", deviceId, publicKey, versions: [1], clientVersion }`.
2. Relay returns `challenge { replyTo, nonce, origin }`, with a fresh 32-byte nonce and the configured HTTPS origin.
3. Check the origin against the configured WSS endpoint. Sign the UTF-8 JSON array `['aide-relay-auth', 1, nonce, origin, deviceId, role]` with Ed25519, and send `auth { signature }`. The signature is 64 bytes / 86 base64url characters.
4. Relay verifies the identity hash, signature, role and revocation, upserts public registration metadata, then sends `auth_ok { peers: Peer[] }`. `Peer = { deviceId, publicKey, role }` describes an authorized relation; it is **not** a trust anchor. Only locally stored, independently verified key pins authorize a client-side E2E session.

New identities register without an account. Unpaired phones may authenticate but can only pair/ping; send, push registration and unpair require an active relation. A phone identity remains a revocation tombstone after unpairing; use a freshly generated identity to pair again. The optional `desktop_register` message is an authenticated desktop-only acknowledgement; hello/auth already performs registration.

Every new socket for an authenticated device replaces its old socket (close 4001). Only the current socket may act. Revoked identities receive `DEVICE_REVOKED` and close 4003, including future auth attempts. Auth timeout closes 4004. Only 4001 (replaced) and 4003 (revoked) are terminal: the client does not reconnect after them. Every other close, including 1008 (invalid frame) and 4004 (auth timeout), reconnects with backoff. Ordinary network failure retries with exponential jitter capped at 30 seconds; successful auth resets backoff.

## QR pairing and identity verification

The QR must be obtained from the user's trusted desktop screen. A photograph of it grants a brief pairing capability; never log, persist on the relay or share it in diagnostics. `createPairingOffer` returns a local object:

```ts
{
  v: 1,
  relayUrl: 'wss://relay.example.com/v1/ws',
  desktopId, desktopKey, pairingId,
  pairingSecret, // 32 random bytes, never sent to the relay
  expiresAt     // Unix epoch milliseconds
}
```

`encodePairingQr` produces `aide-pair:1:<base64url UTF-8 JSON>`. Parsing verifies the version, expiry, maximum TTL, relay URL, and desktopId ↔ key hash. The supplied phone client requires the QR relay URL to match its configured URL; UI may select the endpoint from the QR **before constructing the client**, after checking policy/user trust.

The sodium keyed BLAKE2b derivations below use 32-byte output, the raw secret as the key and the exact UTF-8 context as input. These domain labels are part of v1:

- `token = BLAKE2b-256(key=pairingSecret, input='aide/relay-token/v1')`
- Relay stores only `tokenHash = BLAKE2b-256(token)` (unkeyed hash of the raw token bytes).
- Pair proof key = `BLAKE2b-256(key=pairingSecret, input='aide/pair-proof/v1')`.

The desktop sends `pair_offer_create { pairingId, tokenHash, expiresAt }`; relay returns ack. The phone signs in with its own identity, then sends `pair_claim { pairingId, token, payload }`. Token proofs are necessarily visible to the TLS relay **in memory only** and are never logged/stored. The token cannot recover the pairing secret or proof key.

The relay validates the hash in constant time, checks TTL and phone state, and consumes the offer in a single SQLite transaction. Concurrent claims cannot both win. Wrong token → `PAIRING_INVALID`; already consumed → `PAIRING_USED` (takes precedence over expiry); expired unused → `PAIRING_EXPIRED`. Expired hashes/tombstones are retained for 24 hours to return meaningful errors and then purged; older unknown IDs return `PAIRING_INVALID`. A consumed offer stays consumed even if the desktop goes offline, pairing is rejected or the relay restarts. Create a fresh offer in those cases.

Proof exchange, routed as opaque blobs:

1. Relay sends `pair_forward { pairingId, phone: Peer, payload }` to the offering desktop. The phone's encrypted claim contains `{ pairingId, phoneKey, ephemeral, challenge }`: its authenticated long-term public key, fresh X25519 public key and random 32-byte challenge. Encryption uses XChaCha20-Poly1305 with the pair proof key, a fresh random 24-byte nonce, and AAD `claim:<pairingId>`. Blob encoding is base64url(nonce || ciphertext-with-tag).
2. Desktop requires the decrypted phone key to match the authenticated phone metadata and its still-live local offer. It generates a fresh X25519 key and constructs `{ pairingId, phoneKey, desktopKey, phoneEphemeral, desktopEphemeral, challenge }`. Transcript T is the UTF-8 JSON array `['aide-pair-proof', 1, pairingId, phoneKey, desktopKey, phoneEphemeral, desktopEphemeral, challenge]`. It signs T with its Ed25519 identity and sends `pair_reply { pairingId, payload }`, encrypting the fields plus `signature` with AAD `reply:<pairingId>`.
3. Relay forwards `pair_reply`. Phone checks every identity/challenge/ephemeral field, verifies the signature against the key **pinned from the QR**, and sends `pair_confirm { pairingId, payload }`. That encrypted proof is `{ pairingId, signature: Ed25519.sign('confirm:' + T) }` using AAD `confirm:<pairingId>`.
4. Relay forwards `pair_confirm`. Desktop verifies the phone signature with its now verified phone key and persists that pin before sending `pair_complete { pairingId, phoneId }`. Only a matching, live pending claim in the confirmation stage can complete. Relay atomically records the relation and sends `pair_complete { pairingId, peer }` to both devices, plus online presence to the phone. Phone persists its verified desktop pin. No content key is present in any relay field.

Either side may send `pair_reject { pairingId }`; the other receives the same notification. Pending claims are memory-only and are discarded on timeout/disconnection/restart. The encrypted pairing ephemeral values bind fresh contributions into the identity proof; normal content sessions always perform the separate fresh key exchange below. A relay-substituted key, modified QR key with an inconsistent desktop ID, missing secret, modified proof or replayed confirmation is rejected by the client helpers. Pairing establishes a device relation, not permission to run arbitrary desktop commands: the desktop app must enforce its own command permissions.

## Authenticated E2E sessions

All following wire objects are JSON-serialized inside opaque `send.payload`; the relay only knows sender, recipient and byte count. The supplied implementation uses established **libsodium** primitives: Ed25519, `crypto_kx` (X25519/BLAKE2b), keyed BLAKE2b and XChaCha20-Poly1305. See [sodium key exchange](https://doc.libsodium.org/key_exchange) and [AEAD documentation](https://doc.libsodium.org/secret-key_cryptography/aead/chacha20-poly1305). This is a versioned signed-transcript construction using sodium, not a claim to implement the Noise wire protocol.

Roles are fixed: phone initiates (crypto_kx client); desktop responds (crypto_kx server). Pinned identity keys are mandatory. Every phone/desktop connection/reconnect uses new ephemeral keys; do not reuse session state after a disconnect or failed send.

1. Phone sends `{ kind: 'session_start', key: phoneEphemeral }`.
2. Desktop generates a new ephemeral key. T is UTF-8 JSON `['aide-session', 1, phoneIdentityKey, desktopIdentityKey, phoneEphemeral, desktopEphemeral]`. Desktop sends `{ kind: 'session_reply', startKey: phoneEphemeral, key: desktopEphemeral, signature: sign('desktop:' + T) }`.
3. Phone verifies the reply and identity pin, derives directional keys with `crypto_kx_client_session_keys`, and sends `{ kind: 'session_finish', sessionId, signature: sign('phone:' + T) }`. Desktop verifies both transcript signatures before deriving its keys with `crypto_kx_server_session_keys`.
4. `sessionId = base64url(BLAKE2b-256(T))`. Each raw directional kx key is further bound to T: `BLAKE2b-256(key=rawDirectionalKey, input=T)`. Client TX corresponds to server RX and vice versa. No shared key travels on the wire.
5. Phone sends the first encrypted application frame, normally `resume`, after the relay acknowledges delivery of finish. WebSocket ordering guarantees the responder handles finish before encrypted application data. `session` events indicate the local session is usable; relay delivery acknowledgement is not peer execution acknowledgement.

Encrypted wire object:

```ts
{ kind: 'encrypted', sessionId, counter: 0, ciphertext }
```

Each direction has a separate monotonically increasing safe-integer counter starting at zero. The 24-byte nonce is sixteen zero bytes followed by the unsigned 64-bit **big-endian** counter. AAD is UTF-8 JSON `['aide-frame', 1, fromDeviceId, toDeviceId, sessionId, counter]`. Ciphertext includes the Poly1305 tag and is base64url encoded. The receiver requires the exact expected next counter and current session ID, verifies the tag, validates the application schema, and only then advances its receive counter. Duplicate, stale, reordered or modified frames fail. Fresh keys/transcript per session prevent counter reuse across reconnects. Exhausted counters require a new session. The exported helper limits an individual encoded plaintext to 160 KiB; larger data must be chunked.

A peer cannot decrypt a ciphertext for another pair even if a malicious relay forwards it: pinned identities, session ID, directional keys and AAD bind the intended endpoints. The relay may deny service and has no availability guarantee. The app should surface E2E validation errors, discard unusable sessions and reconnect; never fall back to plaintext or trust replacement public keys from relay metadata.

`CryptoSuite` accepts a CSPRNG and a `Sodium` adapter with Uint8Array semantics; `createCrypto()` loads `libsodium-wrappers-sumo` and awaits readiness. Mobile can wrap `react-native-libsodium` to match this subset (not every package has identical function names/return types). A native adapter must pass the crypto tests on the target runtime. `protocol`, `crypto` and `client` do not import fs/http/sqlite or other Node-only APIs. `RelayClient` also requires an injected WebSocket constructor with the documented browser event shape.

## Application contracts inside encryption

`AppMessage` is a strict discriminated union. Payload values are JSON; application methods and permissions are supplied by the desktop/mobile follow-up tasks.

| kind | Required fields | Meaning |
| --- | --- | --- |
| `command` | `requestId`, `method`, `params` | Execute an authorized method on desktop |
| `response` | `requestId`, `result` | Correlate the command result |
| `error` | `requestId`, `code`, `message` | Application error; only visible after decryption |
| `event` | `seq`, `name`, `data` | Ordered desktop state/task event |
| `resume` | `lastSeq` | Request replay or a fresh state snapshot |
| `chunk` | `transferId`, `index`, `total`, `sha256`, `mime`, `data` | One bounded binary payload segment |

Events use increasing safe-integer sequences starting at 1 for each desktop→phone event stream. Preserve this stream across cryptographic sessions so `lastSeq` remains meaningful. The helper ignores already seen event sequences and remembers the last one in memory; the app should persist its checkpoint when surviving an app restart matters. Replay history, gap detection and full-state snapshots belong on the desktop; the relay retains none. A desktop that cannot replay must send an application-defined snapshot, with sequence semantics agreed by both clients.

The desktop **must deduplicate commands by application `requestId`**, including across reconnects, and retain completed results for a bounded retry window. `RelayClient.command` correlates responses, applies a timeout and rejects pending requests on disconnect. Callers may retry with the same `requestId`; retrying automatically with a new ID could execute a side effect twice. Authorization must be enforced before executing or replaying a result. Relay ack means forwarded to a socket, never committed/executed.

Large images/diffs: use `chunkPayload`/`sendTransfer`. Hash the **whole binary payload** with SHA-256, then split it into 96 KiB chunks. Each chunk is a separate application `chunk` encrypted under a fresh counter. `index` starts at 0, `total` is constant, all but the final chunk are exactly 96 KiB. MIME, hash, transfer ID and total must match in every chunk; no duplicate/out-of-order indexes. `ChunkAssembler` rejects mismatches, oversized buffers and hash failures and expires abandoned transfers after 60 seconds. It releases buffers on completion/error/disconnect; call `expire()` during app idle if needed to eagerly free an abandoned last transfer. At most two transfers per peer and 25 MiB per transfer can exist. Restart interrupted transfers from index 0 with a new transfer ID. Transfer purpose/command correlation should be announced separately inside an encrypted application message; never encode a filename or task detail in relay metadata.

## Routing, presence and revocation

`send { to, payload }` routes to exactly one currently linked opposite-role peer. Relay inserts the authenticated `from` on `deliver { from, payload }`; clients never supply it. Phones cannot address phones, a foreign desktop, or another desktop's phones. Multiple phones get independent E2E sessions; desktop fanout encrypts an event separately for each phone. No group key is held by the relay.

Relay returns `ack { status: 'delivered' | 'not_delivered' | 'ok' }`. Phone→offline desktop returns `DESKTOP_OFFLINE`; desktop→offline phone returns `not_delivered`. No offline ciphertext queue exists. The desktop may then request a generic push. If the recipient's socket has more than 512 KiB buffered on the relay, `send` fails with the retryable `BACKPRESSURE` error: nothing is routed and the recipient is not closed. The sender retries the identical `payload` after a backoff. Senders must keep frames to one peer strictly ordered: encrypt and send the next frame only after the previous one is acked or has failed (the reference client serializes this per peer), because the receiver requires consecutive counters.

`presence { desktopId, online }` is emitted on desktop authentication/disconnection and sent to an authenticated phone for its current desktop. WS ping every 20 seconds requires a pong within two intervals; absence terminates the socket and sends offline presence. JSON `ping` receives `pong { replyTo }` and JSON `pong` receives ack; JSON heartbeat does not replace WS pong. The injected client also uses application ping for runtimes where the WebSocket implementation hides control frames.

`list_devices` (desktop only) returns `devices { replyTo, devices: Peer[] }` for active relations. `revoke_device { deviceId }` (desktop only, own phone) atomically revokes the link/phone identity and deletes all push registrations. It immediately sends `DEVICE_REVOKED` and closes that phone with 4003. Subsequent auth/send/push authorization checks read revocation metadata. `unpair` lets an authenticated linked phone revoke itself and closes with 4003. Local app pin removal must also be persisted by the embedding app when revoking or unpairing.

## Push gateway

`push_register { provider: 'apns' | 'fcm', token, environment: 'production' | 'sandbox' }` is linked-phone only. Tokens are 16–4,096 characters, stored in SQLite and never logged. Re-registration replaces that phone/provider/environment token. APNs environment must match the server's configured provider environment; a mismatched registration is unavailable. FCM uses its configured project.

`push_send { phoneId, hint? }` is desktop-only and requires a current active relation. `hint` is an optional random base64url ID (16–64 characters), never task text. The server constructs the fixed generic notification; clients cannot supply arbitrary titles/bodies. Invalid APNs tokens or typed FCM invalid-token responses remove only the matching registration, avoiding deletion of a concurrently refreshed token. Missing credentials, unavailable providers or no successful target return `PUSH_UNAVAILABLE`. An already dispatched provider request cannot be recalled by subsequent revocation; no later send is authorized after revocation.

## Errors, shutdown and persistence

Relay errors contain `v`, `type: 'error'`, a bounded enum `code` and, if a parsed request exists, `replyTo`. They never contain raw exception messages, payloads or provider responses. Enum codes: `UNAUTHENTICATED`, `FORBIDDEN`, `DESKTOP_OFFLINE`, `DEVICE_OFFLINE`, `DEVICE_REVOKED`, `PAIRING_EXPIRED`, `PAIRING_USED`, `PAIRING_INVALID`, `MESSAGE_TOO_LARGE`, `RATE_LIMITED`, `UNSUPPORTED_VERSION`, `INVALID_MESSAGE`, `INTERNAL`, `PUSH_UNAVAILABLE`, `BACKPRESSURE`. Client-local errors also include `TIMEOUT`, `DISCONNECTED`, `SESSION_UNAVAILABLE`, `CONNECTION_REJECTED`.

SIGTERM stops upgrades, closes WS connections with **1012 service restart**, finishes bounded in-flight provider operations, then closes SQLite. The client discards content keys and pending RPCs, retries promptly with jitter, authenticates and performs a fresh E2E handshake before sending `resume`. Application state and command retry decisions remain local to the desktop/mobile clients.

SQLite runs in WAL mode with foreign keys and versioned migration metadata. Only devices/public keys/timestamps/revocations, links, expiring hashed pairing offers and push registrations persist. Unpaired phone registrations idle for 24 hours are purged; revoked identity tombstones remain so revocation survives restart. There is no prompt/code/ciphertext/event/message table. Restore must preserve both revocations and public registrations; restoring an older backup can re-enable formerly revoked metadata until revocations are reapplied. Client identity keys/pins are backed up separately by the app, never through the relay.

## Flow control and reconnect policy

A `send` to a recipient whose socket has more than 512 KiB queued on the relay is refused with the retryable `BACKPRESSURE` error; nothing was routed and the recipient is never disconnected for being slow. The sender must retry the **same** `payload` (same E2E counter) after a short backoff (reference client: 10 ms doubling to 200 ms, bounded by six request timeouts). `sendTransfer` therefore completes over slow links.

`push_send` is authorized and throttled in order, then provider calls run concurrently with the connection's other requests. The ack or error (`FORBIDDEN` if the link was revoked mid-way, `PUSH_UNAVAILABLE`) arrives when the providers settle.

Clients retry with exponential backoff after every close except 4001 (replaced) and 4003 (revoked), including 1008 and 4004, so rolling deploys and slow networks do not stop reconnection.
