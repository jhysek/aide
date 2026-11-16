# Aide relay

Independent Node 24+ / TypeScript package in `relay/`, alongside `application/` in the same repository. Both desktop and phone make outbound **WSS** connections. No user account, inbound desktop port, public desktop IP, Tailscale or router setup is required. Repositories, project databases and agents remain on the desktop.

The relay authenticates device identities and forwards opaque ciphertext. The shared packages expose `@aide/relay/protocol`, `@aide/relay/crypto` and `@aide/relay/client`. See [the wire protocol and integration contract](docs/PROTOCOL.md) before integrating desktop/mobile clients. This task does not modify the Electron application.

## Local build and verification

From this directory, with Node 24+, pnpm 10.12.1, Python, make and a C++ compiler for SQLite:

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
PUBLIC_ORIGIN=http://127.0.0.1:3000 DATABASE_PATH=./tmp.sqlite pnpm start
# In another terminal:
curl --fail http://127.0.0.1:3000/up
```

`pnpm dev` starts the TypeScript entrypoint. Environment variables are not implicitly loaded; copy `.env.example` to `.env` and use the explicit `--env-file` command shown there, or export variables in your shell. Bindings use no framework. `/up` performs a SQLite query; `/v1/ws` is the only upgrade path. Other HTTP routes return 404. No credentials belong in a URL.

Tests use real `ws` clients, real sodium encryption, temporary SQLite files and a fake push provider. They cover isolation, pairing proofs and replay protection, expiry/single use, revocation, restart/reconnect, resume, multiple phones, presence, payload limits, chunk reassembly, generic push and sensitive log exclusion. Live APNs/FCM delivery requires platform credentials and a registered device and is not part of the automated test suite.

## First deployment

Prerequisites: one Linux VPS (amd64 by default), SSH access, a container registry, Docker on the build machine, and Kamal 2 installed. Point the domain's DNS A record at the VPS. Open TCP 80/443 for certificate issuance and WSS, and SSH for administration. Do not expose container port 3000 publicly; `TRUST_PROXY=true` assumes the container is reachable only through the trusted kamal-proxy network. Native clients may omit Origin; explicit browser origins must match `PUBLIC_ORIGIN`. Forwarded HTTPS headers are required in production.

1. In `config/deploy.yml`, replace the example server, registry user/image and domain. Set `PUBLIC_ORIGIN` to the exact HTTPS origin (no trailing slash), matching `proxy.host`. Keep **one server and one web instance**.
2. Export `KAMAL_REGISTRY_PASSWORD` from your password manager into the deploying shell. `.kamal/secrets` only references local environment variables. Do not commit an actual token or `.env`.
3. Run all commands from `relay/`. The explicit builder context is this directory and includes the current working checkout, so inspect it before deploying.

```sh
kamal setup
curl --fail https://relay.example.com/up
kamal app logs
# Later releases:
kamal deploy
```

kamal-proxy terminates HTTPS with Let's Encrypt and passes WebSocket upgrades through to port 3000. Proxy configuration follows [Kamal's proxy reference](https://kamal-deploy.org/docs/configuration/proxy/) and [builder context reference](https://kamal-deploy.org/docs/configuration/builders/). The five-second drain prevents old WebSockets delaying a rollout indefinitely; SIGTERM closes sockets with 1012 and waits for in-flight push calls. Registrations live on the `aide-relay-data` volume, not in an image layer.

To verify WSS, instantiate the shared client against `wss://relay.example.com/v1/ws` and observe `connected`, pair a phone and perform an encrypted command/response roundtrip. A bare WS upgrade can also be inspected with `pnpm exec wscat -c wss://relay.example.com/v1/ws` if wscat is installed; send a valid hello/auth within ten seconds. Do not paste pairing QRs or credentials into terminals/logs. Health alone does not verify the E2E path.

For a manual image build:

```sh
docker build -t aide-relay .
docker run --rm -p 127.0.0.1:3000:3000 -e PUBLIC_ORIGIN=http://127.0.0.1:3000 -v aide-relay-data:/data aide-relay
```

The multi-stage image compiles native SQLite bindings on Node 24, includes only production dependencies at runtime, runs as the `node` user and has a database-backed healthcheck.

## Push credentials and rotation

Push is optional. To enable APNs, export all of `APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_TOPIC`; set `APNS_PRODUCTION` to match the platform build. The PEM may contain real newlines or escaped `\n`. Enable the matching secret lines in both Kamal files. The JWT is ES256 and reused for 50 minutes, following [Apple's token authentication contract](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns).

For FCM, export `FCM_SERVICE_ACCOUNT_JSON` as a single-line JSON service account with `project_id`, `client_email` and `private_key`, grant only the required messaging permission, and enable the matching Kamal secret. FCM uses OAuth2 and HTTP v1, as described in [Firebase's server environment documentation](https://firebase.google.com/docs/cloud-messaging/server-environment). Provider endpoints/audiences are fixed in code; credentials cannot redirect requests elsewhere.

Notifications always use the server-defined title `Aide` and body `A task needs your attention`. An optional base64url hint identifies something to fetch over E2E; it must be random, with no task text. Only an authenticated desktop can notify its currently linked phones. Per-desktop push throttling survives reconnects, but resets on a service restart. Invalid provider tokens are removed; transient provider errors return `PUSH_UNAVAILABLE`, with no durable queue or automatic retry. The mobile app should register its current token on each launch/token refresh.

Rotate credentials in the password manager, export new values, run `kamal deploy`, verify a generic push on a test device, then revoke the old credential with Apple/Google. For a registry password, update the shell secret and registry credential. The relay has no account password or shared device authentication secret to rotate. Device identities rotate by revoking/unpairing and pairing a new identity through a fresh QR.

## Backup

The database contains public identities, links, revocation records, expiring token hashes and push registration tokens. Treat backups as sensitive, encrypt them, restrict access and copy them off-host. Never simply copy a live SQLite file while ignoring its WAL.

The shipped backup command uses SQLite's online backup API:

```sh
kamal app exec --reuse 'node dist/server/backup.js /data/backups/relay-backup.sqlite'
```

Use a unique filename for every run and keep a bounded retention policy. To copy the backup off the host, find the running container with `kamal app details`, then on the VPS use `docker cp <container>:/data/backups/relay-backup.sqlite /secure/relay-backup.sqlite`, and use `scp` to copy `/secure/relay-backup.sqlite` to encrypted backup storage. Remove the temporary copy after confirming the off-host backup. The output path contains no credentials. A VPS cron job or your scheduler can invoke the same backup command daily; monitor exit status and regularly rehearse restore.

## Restore

1. Stop the application (`kamal app stop`) and ensure no relay container, including a previous deploy, is using the volume. Keep the proxy running.
2. Verify the backup with SQLite `PRAGMA integrity_check` in a temporary container or local SQLite client. Save a backup of the stopped database before replacing it.
3. Mount `aide-relay-data` in an administrative helper container, copy the selected backup as `/data/relay.sqlite`, and remove stale `relay.sqlite-wal`/`relay.sqlite-shm` **while all relay processes are stopped**. Set ownership to UID/GID 1000 (the Node image's `node` user), directory mode 0700 and file mode 0600. Never copy a backup over a running database.
4. Run `kamal app start`, check `https://<domain>/up`, list paired devices and verify an encrypted roundtrip. Restore on a test host first when changing image/database versions. Newer database schemas are rejected by older service versions.

Restoring an old snapshot also restores its old revocation state and tokens. Reapply any revocations performed since the backup before allowing public traffic. SQLite backups do not contain content keys; those remain in each app's secure storage.

## Restart behavior and boundaries

Clients reconnect with exponential backoff/jitter (maximum 30 seconds), or promptly after close 1012, authenticate again, and negotiate fresh signed ephemeral session keys using pinned identities. Phones send an encrypted `resume` with the last event sequence. Pending requests fail on disconnect; callers can retry using the same application request ID. Desktop integration must implement command deduplication and bounded event replay/state resync.

This version has one routing process and no offline content queue. During a deploy, two containers may briefly overlap on the same SQLite volume; sockets on different containers cannot route to one another. Old sockets are drained and clients reconnect to the new process. Transient presence/delivery errors are expected during that interval. Do not scale replicas or balance traffic across independent processes. Pairing in progress across a restart may require a new QR. An interrupted chunk transfer must restart with a new transfer ID. A sleeping desktop cannot be woken by the relay.

The relay can see public device identities, pair relationships, connection times, message sizes/timing and push registration tokens. It cannot decrypt commands, prompts, code, task details, images or diffs and holds no private device keys or QR pairing secrets. One-way token proofs are only processed in memory and never logged. There is no message table or offline payload storage. Logs are an explicit allowlist of event names, short device prefixes, sizes and error codes, with defensive pino redaction. Never add raw request/error/provider response logging or expose debug payload logs at the proxy. TLS protects metadata and pairing token proofs in transit; the QR and pinned keys protect E2E identity even against relay key substitution. The relay can still deny service or observe traffic patterns.

Follow-up desktop/mobile tasks must supply pairing UI and camera scan, OS secure key/pin storage, trusted QR provenance, explicit permissions for supported commands, user-facing revocation, platform push entitlements, background lifecycle handling, command deduplication, event history/snapshot resume and reconnect/error UI. The crypto adapter must be exercised on each target runtime; native mobile can wrap `react-native-libsodium` behind the exported `Sodium` subset. Protocol, crypto and client exports contain no Node-only imports.
