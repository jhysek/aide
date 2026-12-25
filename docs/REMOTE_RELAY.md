# Desktop remote access

Remote access is disabled by default. Open **Settings → Remote access** (menu button at the top right of the title bar, or the command palette),
enable it, and scan **Pair phone** using the mobile app. The QR selects the relay
on the phone; no address entry is needed there. Codes expire after five minutes
and authorize one pairing. Cancelled, expired and disconnected offers require a
new code. Treat the displayed QR as a temporary credential.

The default endpoint is `wss://relay.sidepreneur.dev/v1/ws`.
Developers can override it with `AIDE_RELAY_URL`. Self-hosted endpoints must use
`wss://host[:port]/v1/ws`; unencrypted `ws` is accepted only on loopback for local
development. TLS verification is always enabled. Changing relays keeps old
pairings visible, marked **Paired on another relay**, without trusting their pins
on the new relay.

The connection belongs to Electron's main process. Closing the last macOS window
keeps it running. Suspend and full application quit close the socket and make
the desktop unavailable; resume and offline-to-online network transitions
reconnect. Unlocking reconnects only after suspend or when the connection is
unavailable. Peer validation errors do not disconnect other phones. The client
also uses heartbeats and exponential retry up to 30 seconds
for service restarts and broken sockets. There is no background daemon. Replaced
or revoked desktop identities stop automatic retries and require a user action.

## Trust and persistence

`vendor/` contains the protocol, crypto and client from relay commit
`91984440f369e040eb769830895595a9d7633872`, unchanged. Re-sync those files from
the relay instead of patching them here. The normative specification is the
relay repository's `docs/PROTOCOL.md`.

The Ed25519 identity is serialized only in main and encrypted with Electron
`safeStorage` into `userData/remote-identity.enc`, mode 0600. Unavailable secure
storage and Linux's `basic_text` backend are refused. Failed reads never silently
replace the identity. Resetting the identity revokes all local phone permissions
and requires pairing again. The database contains verified public pins, relay
URLs, pairing/last-seen times, permission scopes, revocation tombstones, persistent
per-phone event counters, and generic notification hints. Incomplete pins are
never loaded at startup and are purged after ten minutes.
Fresh verified QR pairing can replace an existing phone's pin after removal,
desktop identity reset, or a relay change. It resets permissions to the pairing
defaults and clears local revocation; the phone name and event counter survive.

Only a locally generated handle, expiry and PNG data URL cross pairing IPC.
Private identity material, raw QR text, tokens, pairing IDs and pairing secrets
do not cross IPC or enter logs. New code does not log raw client exceptions.
Removing a phone commits local revocation before sending any relay requests,
drops subscriptions and queued pushes, and persists a pending relay revocation
until acknowledgement. Reconnection retries outstanding revocations and
reconciles locally active phones with a successful relay device list. A failed
list request never revokes local phones.

## Encrypted application contract

The relay's authenticated `from` is the only identity supplied to the dispatcher.
The bridge accepts:

```ts
{ kind: 'command', requestId, method, params }
```

`method` is an operation in `remote/operations.ts`. `requestId` becomes the
durable `commandId` for mutations. Retrying the same operation must reuse the
same ID, including after reconnect or restart. Independent commands may execute
concurrently; the relay client serializes encrypted sends per phone. Replies
always contain the full remote API envelope:

```ts
{ kind: 'response', requestId, result: RemoteResponse }
// Includes { ok: false, error, state } for pending/interrupted commands.
```

Application errors use that response envelope. They do not use `kind: 'error'`.
The Grill me interview exposes `grill.eligible`, `grill.next`, `grill.cancel`,
and `grill.save`. `grill.next` is a long-running mutation; poll `commands.status`
with its command ID while waiting for the interview turn.
For JSON responses above 150 KiB, the desktop first sends an encrypted
`application/json` transfer, followed by:

```ts
{ kind: 'response', requestId,
  result: { transferred: { sha256, size, mime: 'application/json' } } }
```

The phone matches the completed transfer by SHA-256 (base64url without padding),
then parses its UTF-8 bytes into the original `RemoteResponse`. Above 25 MiB it
receives `{ ok: false, error: { code: 'busy', message: 'Response too large.' } }`.

## Documents

These read queries require access to the project:

| Method | Params | Result |
| --- | --- | --- |
| `documents.list` | `{ projectId }` | `ProjectDocument[]`, newest first; each item has `path`, `name`, `title`, `size`, `modifiedAt` (milliseconds since epoch), and `taskId` (or `null`) |
| `documents.read` | `{ projectId, path }` | Markdown content as a string |

Paths are project-relative POSIX paths. The list is empty when there are no
documents. Reads are limited to Markdown files in the documents folder or saved
plan links, and to 2 MB per file. Missing files return `not_found`, disallowed
paths return `forbidden`, and oversized files return `invalid_request`.

## Optional remote terminal

**Allow terminal access from paired phones** is off by default, including for
settings saved by older versions. Enabling it gives controlling phones a full
shell as the desktop user in an authorized project's folder. Disabling this
setting or remote access kills all remote shells immediately. Removing a phone
or project kills its shells; disconnecting a phone leaves them running.

These interactive operations use the usual command/response envelopes, bypass
the durable command ledger, and do not require `commandId`. Do not retry input
as a durable mutation: repeated writes execute again.

| Method | Params | Result |
| --- | --- | --- |
| `terminal.open` | `{ projectId, cols, rows }` | `{ terminalId, buffer, cwd, created }` |
| `terminal.write` | `{ projectId, terminalId, data }` | `null` |
| `terminal.resize` | `{ projectId, terminalId, cols, rows }` | `null` |
| `terminal.close` | `{ projectId, terminalId }` | `null` |

Dimensions are integers: columns 20–400 and rows 5–200. Input is 1–8192
characters. IDs are server-derived as `remote:<deviceId>:<projectId>` and should
be treated as opaque. Every call requires current control permission, project
scope, and the terminal opt-in. Another device or project's terminal ID returns
`forbidden`; disabled access returns `terminal_disabled` with message
`Remote terminal is disabled in aIDE settings.` Missing shells return
`not_found` for write/resize; close is idempotent.

Opening an existing shell resizes it and returns `created: false`; otherwise it
spawns in `project.path` with `created: true`. `buffer` contains the last 64 KiB
of characters of scrollback. Reopen after reconnect to refresh scrollback.
Only the owning phone receives the direct events below, using the bridge's
persistent per-device sequence. They have no epoch/event wrapper and never
enter the sync replay buffer:

```ts
{ kind: 'event', seq, name: 'terminal.output', data: { terminalId, data } }
{ kind: 'event', seq, name: 'terminal.exit', data: { terminalId, code } }
```

Output is coalesced per terminal at most every 250 ms, with up to 32 KiB of
characters per event. Larger flushes drain across successive ticks before exit
is delivered. Pending output is capped at 256 KiB, keeping the tail prefixed
with `\r\n[… output truncated …]\r\n`. Output is dropped while the phone has no
session; the shell's local scrollback remains available on reopen.

## State synchronization

Live state events are scoped and independently encrypted for each phone:

```ts
{ kind: 'event', seq, name: event.type, data: { epoch, event: AideEvent } }
```

Outer `seq` is a **per-phone persistent** monotonic delivery counter. It survives
desktop and E2E session restarts. Inner `event.seq` and status `data.seq` are the
process-wide Aide sync cursor. Keep these two cursors separate. `epoch` is opaque,
bound to the process and that phone's permission scope.

On `{ kind: 'resume', lastSeq }`, the desktop sends `name: 'desktop.status'` with
`{ online: true, desktopName, appVersion, epoch, seq }`. It does not replay relay
frames. Subscribe/buffer live events, call `sync.resume { epoch, sinceSeq }` with
the Aide cursor, or `sync.snapshot` on a gap, then apply buffered Aide events whose
inner sequence is above the response cursor. Query `desktop.status {}` returns
the same scoped status. Relay presence reports desktop online/offline; status is
also refreshed periodically for established sessions. Phone online dots indicate
an established E2E session; a silently lost phone can remain shown online until
the next status send detects the loss (normally within twenty seconds).

## Notifications

Task transitions into review/waiting, done, failure, or `needs_input` produce
`review_requested`, `task_completed`, `task_failed`, or `input_required`. A kind
is sent only when it newly appears.

Only phones that watch the task are notified. A phone watches a task after its
successful `tasks.create`, `tasks.start`, `tasks.requestChanges`, `tasks.steer`
or `tasks.resolveConflicts`, and watches tasks created by the chat turn that its
`chat.send` started. Subtasks inherit their ancestors' watchers. Later autonomous
chat turns (schedules and follow-ups) and desktop actions add no watches. Watches
are removed with the task and on device revocation. Watchers still need current
read permission and project access.

Nothing is stored or sent for a transition that happens while the user is active
on the desktop: an aIDE window is focused, visible and not minimized, and the
system idle state (180-second threshold) is `active`. Suppressed transitions are
not sent later.

Query `notifications.presence { foreground }` returns `{ foreground }`. The desktop
keeps it in memory until the phone's session drops, is replaced or the device is
revoked, so phones report it again after each new session. Unknown means
foreground. A watching phone with a session that is not known to be backgrounded
receives an encrypted `notification` event containing
`{ hint, kind, projectId, taskId }`. Other watching phones (including a connected
phone that reported `foreground: false`, or when the event cannot be sent) receive a gateway push with only a fresh random 16-byte base64url
hint. The relay chooses the fixed generic text; no task names or descriptions
appear in gateway requests. One desktop-wide queue spaces pushes by at least
5.2 seconds and coalesces a phone's pending notifications to its latest hint.
Gateway failures are ignored; they cannot fail agent work.

`notifications.get { hint }` is a read operation returning
`{ kind, projectId, taskId, createdAt }`. Hints are retained for seven days and
resolve only for their original phone with current project read authorization;
other callers receive `not_found`.

## Verification

Run `pnpm typecheck`, `pnpm test`, and `pnpm build`. The relay tests cover secure
identity persistence/refusal, URL policy, command mapping/deduplication, large
responses, two independently scoped phones, durable event counters, cancellation,
expiry, connection lifecycle, revocation/reconciliation and notification access
and push coalescing. An in-memory socket integration test exercises the actual
vendored E2E pairing/session implementation with two phones, restart, task create
and start, and active revocation. QR rendering and actual TLS, Keychain, push-provider and OS
sleep behaviour also need the device checks below.

1. Enable access, pair a phone, and confirm its name appears. Restart Aide and
   the phone, then confirm reconnection with the same identities and permissions.
2. Pair a second phone. Confirm both receive authorized changes independently.
3. Remove the active first phone. Its access must end immediately and its socket
   close with 4003; the other phone must still work. Restart both sides and check
   that the revoked phone remains denied. Repeat removal while offline, then
   reconnect to exercise the persisted relay-revocation retry.
4. Cancel a QR and attempt to claim it; repeat after expiry and after a relay
   disconnect. A fresh code must be required, with the appropriate UI result.
5. Switch networks, disconnect/reconnect networking, restart the relay service,
   and sleep/wake the Mac. Confirm fresh authenticated sessions resume and task
   agents continue independently of mobile transport failures.
6. Close all macOS windows and confirm phone access continues. Reopen a window;
   the status should match. Fully quit or sleep and confirm offline presence.
7. From a phone, call `tasks.create`, then `tasks.start`. Repeat each with its
   original request ID after reconnect and verify one task and one registration.
8. With aIDE unfocused or the computer idle, complete phone-submitted tasks, enter
   review, and cause an agent error with phones both connected and backgrounded.
   Check that a focused, active desktop and desktop-created tasks notify nobody. Confirm generic pushes, scoped hint lookup, and
   no task text in gateway traffic. Provider credentials are required on relay.
9. Test a custom relay, then switch back. Old phones must be marked as paired on
   another relay and cannot connect through the selected relay. Test unavailable
   Keychain, rejected desktop identity, retry, and explicit identity reset.
