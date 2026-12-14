# Master Audit 3/5 — Real-time communication, WebRTC and background processing

## Executive summary

This batch bounds authenticated sockets by JWT expiry, removes an asynchronous local matchmaking reservation race, repairs moderation's Redis cleanup calls, and prevents stale callbacks from touching another call or frontend session. It preserves one API replica, process-local direct calls, independent feature sockets, the shared chat send service, and existing ICE restart and notification deadlines.

Both repositories were clean and synchronized at intake. The review traced the major real-time flows using source, loopback sockets, simulated services and browser media where available. Live Redis and TURN and physical-device coverage remain release gates.

[Master Audit 1](MASTER-01-BACKEND-AUTH-DATABASE-FINAL.md) · [Master Audit 2](MASTER-02-FRONTEND-BUSINESS-LOGIC-FINAL.md) · [Part G closure](01G-FINAL-COMPLETION-REPORT.md) · [Part H baseline](01H-FINAL-PERFORMANCE-OPTIMIZATION-REPORT.md)

## Findings and fixes

| ID | Severity | Before and after |
| --- | --- | --- |
| MA3-01 | High | `backend/src/controllers/socketManager.js:259–325` used JWT expiry only at handshake. It now requires an expiration claim, rechecks it after account loading, schedules an unreferenced expiry timer and rejects packets at the deadline even if a timer is delayed. Disconnect clears the timer and uses the existing cleanup paths. The loopback test admits a short-lived token and observes server disconnect when it expires. |
| MA3-02 | High | `backend/src/controllers/randomCallManager.js:139–224` treated awaited checks as an atomic reservation. Overlapping searches could both reserve one participant. The local path now checks both sockets and user reservations immediately before its synchronous commit and restores an available displaced candidate. A deterministic test pauses the first search while a second completes and verifies exactly one active session. |
| MA3-03 | High | `backend/src/controllers/randomCallManager.js:1124–1151` used positional arguments for two Redis helpers that take objects. It now passes the user, call, reason and Socket.IO instance through the proper contract. `backend/src/services/randomMatchmakingRedis.service.js:258–266,794–833` also deletes reverse pointers only if they still name the ending call. Duplicate finalization with no keys removed stops before notification. The mocked Redis test covers queue removal, call closure and preservation of a replacement socket pointer. |
| MA3-04 | Medium | In the previous connection callback in `backend/src/controllers/socketManager.js`, an awaited presence operation delayed listener installation. On disconnect, presence I/O also preceded release of direct-call ownership. Transport handlers now bind before presence work. Disconnect releases the signaling session before awaiting presence and sequences registration before lease removal. Existing loopback disconnect and startup suites exercise the flow with isolated models. Redis-latency injection remains unverified. |
| MA3-05 | Medium | `frontend/src/contexts/AuthContext.jsx:8–29,53–192` compared bearer text only. Signing in with identical JWT text could let a late response touch the new session. An in-memory generation now advances on session reset and is stamped at request dispatch. Success, 401 handling and bootstrap work verify that generation. A Jest test signs in again with the exact token and rejects responses from the old generation. |
| MA3-06 | Medium | `frontend/src/pages/randomVideo.jsx:809–865` applied terminal events without call-ID correlation and had no disconnect media cleanup in the socket effect. It now ignores nonmatching terminal IDs, invalidates pending media work on disconnect, closes the peer and stops tracks. Teardown disconnects the effect's own socket and removes its disconnect callback. A React test drives a stale terminal event and a disconnect during a pending media request, then verifies track stop and no media-ready emit. The real browser harness covers the direct negotiator. Random-page device media remains unverified. |

An already admitted socket now has bounded authentication validity even without traffic. Persisted moderation still uses existing proactive revocation. Periodic database-backed revalidation for account deletion or out-of-band changes has no new timer. It would need a bounded load budget and fail-closed availability policy. The frontend generation is local to this browser execution and is separate from server-side JWT revocation.

## Socket.IO event security matrix

Client-to-server events are relative to the default namespace. A verified account and unexpired JWT are required for inbound packets. Rooms and peer targets are server-derived. Listed ownership checks are source-traced with existing loopback negatives where available.

| Event | Scope and controls |
| --- | --- |
| `presence:get` | Authenticated viewer and target ID. Relationship and privacy gates control the response. |
| `chat:join` | Conversation membership, eligibility, block and applicable relationship checks before room admission. |
| `chat:send` | Conversation membership and current send policy in the shared persistence service. Caller identity comes from the socket. Client-generated message ID supports retry. |
| `chat:read` | Conversation membership and applicable relationship controls. Mutates authenticated viewer read state. |
| `chat:typing` | Membership and applicable relationship/privacy checks. Does not persist typing state. |
| `chat:delete-message` | Conversation/message scope. Delete-for-everyone requires sender ownership. |
| `chat:clear`, `chat:delete-conversation` | Conversation member updates own clear/hide state. |
| `call:initiate` | Eligible matching participants with block check and process-local peer reservations. Identity and caller socket are bound by the server. |
| `call:check-ringing` | Callee identity and current unexpired ringing state. |
| `call:accept` | Callee identity and live ringing state, then one bound callee socket. Duplicate acceptance on the owner is idempotent. |
| `call:join`, `call:end` | Live session and participant signaling ownership. |
| `call:decline` | Callee and live ringing state. |
| `call:signal` | Connected session, originating owner, intended peer and active match. Direct frames use the transport limit and lack the same dedicated shape/size gate as random signaling. |
| `random:join-queue`, `random:leave-queue` | Authenticated user, queue policy and rate limits. Redis dequeue ties a normal request to its socket. Local final reservation rechecks user and socket availability. |
| `random:consent`, `random:media-ready`, `random:media-failed` | Active call membership/ownership, required state transition and per-event validation. |
| `random:signal` | Active owner, media-ready state, correct destination and size/shape validation. |
| `random:end-call`, `random:next` | Authenticated active reservation and socket-specific controls. Next uses existing queue policy. |
| Disconnect | Socket expiry, transport loss and moderation follow cleanup hooks. Unrelated sockets cannot finalize the current direct call. |

## Chat, calls and media

- **Chat:** REST and Socket.IO call the same send service. Current policy is evaluated before persistence; stable client IDs repair incomplete conversation summaries, and summary writes guard against older messages. Frontend pending messages reconcile with persisted responses, and reconnect catch-up is owned by namespace connect. Existing suites cover lost acknowledgements, cross-transport retries, blocked/unmatched states and deletion/clear behavior. Live MongoDB remains necessary for duplicate-key, pipeline and failover verification.
- **Direct calls:** Server deadlines bind ringing, authenticated Android preflight and notification TTL. Existing suites cover multi-device acceptance, stale commands, signaling ownership, termination after relationship changes and bounded history drain. Expiry now disconnects the bound socket through those same paths. A backend process restart still ends live calls. Direct/random coexistence rules were not changed or redefined.
- **Random calls:** Eligibility, queue removal, peer block checks, two-party consent and media readiness remain distinct stages. The local commit guard and conditional Redis cleanup reduce conflicting reservations. Live Redis Lua concurrency, expiration/eviction, and block or unmatch occurring between relationship lookup and reservation still need dedicated qualification. Queue scans and signaling bursts remain candidates for measurement.
- **WebRTC:** Direct media uses one offerer, candidate queues keyed by negotiation round and a connected transport before Connected UI. Existing bounded retry and TURN expiry-aware caching remain. Random media uses its own consent-driven negotiation and cleanup. Same-host testing does not cover STUN/TURN relay UDP/TCP/TLS, changing network routes, the Android WebView or camera permissions on devices.

## Redis, BullMQ and background workers

The optional and required Redis contracts are specified separately in startup and readiness. Presence Redis uses renewable socket leases and grace handling. Adapter Pub/Sub delivers transport events, while direct-call authority stays process-local. Matchmaking configured for Redis does not intentionally fall back to a second local reservation store on Redis failure. Actual outage and rejoin behavior, delayed leases and subscription recovery remain live-service checks.

Photo cleanup has one durable owner-scoped intent, idempotent worker behavior and active-reference checks before deletion. Queue producers use deterministic job IDs, bounded retries and retention, and workers report readiness separately. The MongoDB sweep can recover intents if queue dispatch fails. No object deletion, retention change, queue configuration change or schema migration was made. Retry/load behavior and graceful worker drain still require real Redis, MongoDB and isolated storage.

## Validation

| Check | Actual result |
| --- | --- |
| Backend available suites | 734 passed, zero failed, cancelled or skipped. Node test concurrency two and 40-second test timeout. Loopback Socket.IO, controlled matchmaking concurrency and mock Redis/BullMQ suites included. The focused Redis matchmaking rerun passed all 23 tests. |
| Frontend Jest | 194 passed across 23 suites, zero failed or skipped in the final full run. The first run exposed a fixture issue reading a cleared Jest mock call history. The test now captures the registered interceptor before Jest clears that history. The random-video fixture also required mocking the context to avoid loading Axios ESM in Jest. |
| Frontend production build | Production build compiled and emitted index.html in a temporary directory using the loopback API URL. |
| Browser WebRTC | Headless Chromium connected two real peer connections using synthetic audio/video. Both received audio and decoded video. ICE restarted across offer rounds 1 and 2 with 14 observed candidates. The first harness attempt attached before media APIs were available, and a navigation-aware retry passed. |
| Android JVM and debug build | Five JVM tests passed across two suites, zero failures or skips. Offline Gradle Java compile, testDebugUnitTest and assembleDebug succeeded. APK signature v2 verified. No device install was performed. |
| Syntax, graph and Git | Changed backend JavaScript parsed with Node. Static graphs found zero cycles across 69 backend and 35 frontend source modules. Both Git diff checks passed. |

Android debug APK: `C:\Users\hi\AppData\Local\Temp\engaze-master03-android-91e9b8dc-64f4-4dbb-8b17-1d0e8c5fa0ac\android\app\build\outputs\apk\debug\app-debug.apk`. SHA-256: `F06D8BB46D08CC445A2B50B4DA65CBBE0EEF3402B7606CB5B516389C8BCA6BAA`.

Docker Engine could not open the Windows daemon pipe. No MongoDB, Redis or TURN listener was reachable at the isolated loopback ports checked. The previously blocked real MongoDB username suite and opt-in Redis/BullMQ suite remain excluded from result counts. Test settings used loopback MongoDB, disabled live Redis/BullMQ, mocked storage and blank Firebase credentials. Gradle, when available, used the existing isolated Android project inputs, an offline dependency cache, a synthetic Firebase file and the loopback web bundle. No production resources were contacted.

## Remaining risks and readiness

- **High qualification gap:** Real Redis reservation atomicity, graceful shutdown and outage/recovery. Re-run with isolated MongoDB, Redis and a running Docker Engine, including delayed cleanup across a new reservation, adapter outages and BullMQ restart.
- **Medium:** Direct signaling still needs a studied size/shape and rate budget compatible with deployed clients. Post-verification work already in flight at JWT expiry can finish if the handler has no later ownership check. Immediate revocation for pre-existing connections needs a separate policy and failure model. Do not extend to multiple API replicas.
- **Medium:** Run cross-document relationship changes against real MongoDB with failure injection. Established peers can ignore a normal server termination if clients are modified. Peer teardown remains cooperative.
- **Medium:** Run forced TURN relay and route changes using isolated infrastructure, and qualify native media, delayed notifications and background behavior on Android. The browser tests are confined to same-host synthetic media.

Proceed to Master Audit 4 as an isolated review. The remaining integration and physical-device gates prevent full production qualification.

## Files, Git scope and rollback

- Backend `src/controllers/socketManager.js`, `src/controllers/randomCallManager.js`, `src/services/randomMatchmakingRedis.service.js`.
- Backend tests `tests/jwt.batch1.security.test.js`, `tests/random.consent.test.js`, `tests/random.matchmaking.redis.test.js`.
- Frontend `src/contexts/AuthContext.jsx`, `src/contexts/AuthContext.test.jsx`, `src/pages/randomVideo.jsx` and `src/pages/randomVideo.lifecycle.test.jsx`.
- This report is outside the frontend and backend Git roots. Backend diff is six files with 148 insertions and 29 deletions. Frontend has three tracked files with 49 insertions and eight deletions, plus the new lifecycle test. No dependency, topology, deployment or migration changes.

Reverse only the Master Audit 3 hunks after checking for subsequent edits. Preserve Parts 1A–1H and Master Audits 1–2. There is no schema or data rollback.

## Technical references

[Socket.IO connection middleware](https://socket.io/docs/v4/middlewares/) · [Redis Lua execution](https://redis.io/docs/latest/develop/programmability/eval-intro/) · [BullMQ retry behavior](https://docs.bullmq.io/guide/retrying-failing-jobs)
