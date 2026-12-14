# Engaze.date Part H final performance optimization report

## Executive summary

Part H removes two measured sources of unnecessary work within the single-replica architecture. Likes You serializes only the requested page while still evaluating every candidate needed for the exact eligible total. Chat performs one recovery pass per authenticated namespace connection instead of running it from both reconnect callbacks. The optimizations reduce work without changing the API, authorization rules, subscriptions for other features, or data durability. Production capacity and cost savings remain unmeasured.

The starting backend and frontend revisions were `60cf708` and `b543068`, with uncommitted Part G final changes in both trees. Those changes were preserved. The comparison starts from the Part G final code, not from the last commit. The original ARCH-013 and ARCH-015 findings and the Part G release gates informed the scope.

## Environment and method

Windows on Intel Core i5-1135G7, eight logical processors and 8,362,713,088 bytes of RAM. Node 22.17.1 and npm 11.6.0. Benchmarks used synthetic local data and a loopback-only HTTP server. No production endpoints, accounts, storage or Firebase were contacted.

The discovery harness `%TEMP%/engaze-parth-likes.mjs` calls the actual `getLikesYou` controller through a Node HTTP response adapter. Mongoose model methods return synthetic rows. There are 2,000 valid incoming likes and 20 profiles per page, with no blocks or mutual matches in the timing fixture. Each variant warmed up with eight requests, then ran 64 requests each at concurrency 1, 4 and 8. Both variants verified response success, first result, page size and exact total. Nearest-rank latency uses client start through parsed response. Node process CPU includes both the HTTP driver and handler. CPU percentage is normalized to one core, so it can exceed 100%. Heap and RSS are end-of-stage snapshots. Event-loop delay uses a 10 ms sampling interval. Model-call counts are a proxy for calls issued by the handler. There is no MongoDB engine, storage pipeline, auth middleware, TLS, remote network or Redis in these timings.

The chat reproduction drove the Manager and namespace callbacks with Jest. The baseline failed on two `chat:join` events for one reconnect. Both old callbacks also emitted `chat:read` and ran recovery. The new regression checks all three counts independently and verifies that Manager listeners are released at unmount. A read emitted after receiving missed partner messages is a separate legitimate action.

## Findings and implementation

| ID and status | Subsystem and evidence | Severity, benefit, and risk |
| --- | --- | --- |
| H-01 · OPTIMIZED AND MEASURED | `backend/src/controllers/discovery.controller.js:720–734`, `getLikesYou`. The old loop called `toPublicProfile` before checking page bounds. Move it inside the page decision after eligibility. `toPublicProfile` returns null only for an absent user, which the loop already excludes. | Medium. 2,000 to 20 serializer calls per request in this fixture. Pagination contract, order, total, exclusions and eligibility retained. Low regression risk, covered by page-two and serializer-count assertions. |
| H-02 · OPTIMIZED AND MEASURED | `frontend/src/pages/chat.jsx:299–337,567–570`. Manager reconnect and namespace connect both joined, marked read and requested recovery. Keep room restoration on namespace connect, retain Manager status/token handlers and explicitly remove those handlers during cleanup. | Medium. One join, initial read and recovery request per tested reconnect. Low to medium regression risk. The test covers reconnect and unmount. The socket still retries and continues to recover missed messages. [Socket.IO client lifecycle](https://socket.io/docs/v4/client-socket-instance/) |
| H-03 · ENVIRONMENT BLOCKED | `backend/src/controllers/chat.controller.js:82–119,500–509` and `backend/src/services/chatUnread.service.js:35–77`. Conversation lists and the badge endpoint fan out one count per eligible conversation. Per-user clear cutoffs, read/delete filters and eligibility constrain safe aggregation. | Medium. Query savings may be possible. No live execution plans or latency impact measured. Verify a batched query against production-shaped synthetic fixture histories before changing consistency semantics. |
| H-04 · ENVIRONMENT BLOCKED | `backend/src/controllers/discovery.controller.js:47–52,626–685`, `backend/src/models/swipe.model.js:32–35`. History exclusions are loaded up front. Incoming likes iterate increasingly large skip offsets for exact totals. The schema defines `{toUser, action}` without the suffix fields claimed in the old comment. The comment was corrected. | Medium. Live sort and offset cost is unknown. Capture examined rows, index use, sort stages and latency before evaluating a cursor or compound index. No index migration. [MongoDB skip](https://www.mongodb.com/docs/manual/reference/method/cursor.skip/) · [MongoDB explain](https://www.mongodb.com/docs/manual/reference/explain-results/) |
| H-05 · NO CHANGE JUSTIFIED | `backend/src/controllers/call.controller.js:287–302`, `moderation.controller.js:14–35`, plus notification and match routes. Review found sorted history reads, offsets and exact counts. Existing compound index definitions cover some participant, recipient, status and timestamp paths. | Medium potential at high cardinality. Defer index removal, count changes, cursor migration and projection changes until explain and contract comparisons are available. |
| H-06 · DEFERRED FOR APPROVAL | `frontend/src/contexts/DirectCallContext.jsx:700–714`, `frontend/src/pages/chat.jsx:285–295`, `frontend/src/pages/randomVideo.jsx:657–670`. Each owns a distinct lifecycle. | Medium migration risk. The measured reconnect duplication was within a single socket. Connection consolidation has no measured benefit here and would affect signaling ownership and matchmaking. |
| H-07 · NO CHANGE JUSTIFIED | `frontend/src/App.js:12–25` already splits major routes. `frontend/src/pages/discovery.jsx:684–685,814–815` requests active imagery eagerly. The Auth and call contexts publish shared state. | Low to medium potential. No evidence from an authenticated render profile that changing load priority, context architecture, list virtualization or blanket memoization pays off. |
| H-08 · NO CHANGE JUSTIFIED | `frontend/src/contexts/AuthContext.jsx:1087–1105` bounds ICE cache entries to the current token and credential expiry. Direct and random video have separate negotiation and cleanup. | Medium risk from media-quality changes. Same-host synthetic calling provides no bitrate, relay cost, battery or WAN evidence for changing encoding or ICE recovery. |
| H-09 · ENVIRONMENT BLOCKED | `backend/src/services/photoCleanup.service.js:115`, `backend/src/config/queue.js:27–34`, `backend/src/services/fcm.service.js:197,243,295`. Durable sweep, queue retention and token multicast drive background work. | Medium potential. No isolated service telemetry was available. Verify job retries, retention size, abandoned uploads and actual object operations before changing sweep frequency, retention or cleanup policy. |

## Baseline and before/after

P50, P95 and P99 are milliseconds. Values show baseline → optimized. The repeated pass had normal single-host variance and did not establish a consistent latency or throughput gain.

| Concurrency | P50 | P95 | P99 | Requests/sec | CPU ms | Heap MiB | RSS MiB | Event-loop P95 ms |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 3.00 → 4.08 | 5.09 → 7.79 | 5.71 → 11.43 | 309.1 → 214.3 | 343 → 499 | 26 → 28 | 97 → 98 | 11.72 → 13.06 |
| 4 | 10.21 → 10.87 | 15.95 → 18.20 | 21.91 → 19.85 | 364.6 → 337.3 | 188 → 204 | 32 → 36 | 102 → 102 | 13.16 → 15.38 |
| 8 | 19.52 → 18.44 | 31.57 → 29.56 | 34.61 → 34.54 | 383.4 → 398.8 | 188 → 172 | 40 → 30 | 104 → 104 | 21.00 → 22.64 |

All 192 measured requests in each variant passed. Each 64-request stage did 128,000 → 1,280 serializer calls and 2,816 → 2,816 model calls. The maximum bounded soak was 1,024 requests at concurrency eight, in four groups of 256. It produced zero errors, 262.6–335.3 requests/sec, 29.28–59.54 ms P95, 31–41 MiB heap and 105–117 MiB RSS snapshots. Builds were running during the soak. The short run neither identifies saturation nor establishes absence of a leak. No other endpoint was load-tested. Real authentication, history, uploads and coordination depend on isolated persistence and service endpoints.

Both isolated production builds emitted 32 JavaScript files. Combined raw size was 1,296,716 to 1,296,684 bytes. Combined independently gzipped size was 387,771 to 387,824 bytes. Main chunk raw size was 576,804 bytes in both builds. Main chunk gzip was 170,672 to 170,675 bytes. These changes are negligible. This is whole-build JavaScript, including lazy chunks, and does not establish the initial transfer size.

No authenticated browser render count, page-load timing or image transfer trace was collected. The chat test measures event and recovery invocations. Bundles measure compiled artifact bytes. Neither measures rendering time.

## Resources and cost

- API CPU and allocation work depends on history cardinality. The page-only serializer reduces repeated allocations. A per-conversation count, exact eligible total and history scan remain calls or loop work proportional to data.
- MongoDB read I/O and pool pressure depend on actual cardinality and plans. Probe collection plans at low and high synthetic history volumes and capture keys/documents examined, latency, and pool wait before choosing indexes or batching. Additional indexes increase write cost and storage.
- Redis carries enabled presence, adapter, reservation and queue operations. Duplicate chat reconnect work is removed at the client. The Redis command volume and number of simultaneous user connections were not measured.
- S3 stores photo bytes and serves image transfers. Retries and due-intent scans consume operations, while abandoned uploads and old untracked objects remain outside durable intent cleanup. Scratch-bucket traces are a prerequisite for estimating savings or proposing a lifecycle policy.
- FCM fanout follows device tokens. WebRTC signaling runs through the API. Direct RTP travels peer-to-peer and relayed RTP consumes TURN traffic. Estimate relay cost from measured selected-pair share, relay bytes and provider rate only after qualifying an isolated relay. No monthly bills or savings were estimated.

## Verification and release gates

| Check | Actual result |
| --- | --- |
| Backend regression | 723 passed across 215 suites, zero failed, cancelled or skipped. Two real-service suite files excluded. Ran available `tests/*.test.js` with `node --test --test-concurrency=2` and loopback-only MongoDB, disabled Redis/BullMQ and mocked storage/FCM overrides. |
| Frontend regression | 190 passed across 21 suites, zero failed or skipped. Ran react-scripts test --watch=false --runInBand with CI enabled. |
| Frontend production build | npm run build compiled and produced index.html in a temporary directory with a loopback API URL. |
| Android JVM and debug build | Five passed in two suites, zero failures, errors or skips. Gradle offline tasks :app:compileDebugJavaWithJavac, :app:testDebugUnitTest and :app:assembleDebug succeeded. APK signature v2 verified. |
| Browser calling | Real same-host headless Chromium passed with synthetic bidirectional audio and decoded video. ICE restarted with rounds 1 and 2, and 14 candidates were observed. No forced relay or network impairment was tested. |
| Syntax and dependencies | Changed backend JS passed `node --check`. Babel static scan found zero cycles across 69 backend source modules and 214 edges and 35 frontend source modules and 82 edges. Sixteen frontend dynamic imports were counted separately. |
| Compose and Git | Both Compose files passed `config --quiet` with a synthetic Mongo URI. Backend and frontend `git diff --check` passed. |
| Dependency security | npm audit --omit=dev in both repositories could not reach the official registry bulk advisory endpoint. No advisory clearance inferred. |

Isolated debug APK: `C:\Users\hi\AppData\Local\Temp\engaze-parth-android-859c9456-c900-48df-970b-d4a487918de4\android\app\build\outputs\apk\debug\app-debug.apk`  
SHA-256: `21BFBB56A8AF9DE524BDA3D9CEEA60BE3EB5F30D14DCD86B04CBE3E8E254F070`. This artifact uses synthetic Firebase metadata and a loopback API URL. It was not installed on a device.

Docker Engine returned an unavailable `//./pipe/docker_engine`. MongoDB, Redis, S3 and TURN loopback probes found no listeners. `username.management.test.js` and `bullmq.real.redis.integration.test.js` remain excluded. To reproduce safely, provision a disposable MongoDB database and set its explicit loopback URI before running the username suite and collecting explain plans. Start Redis via the repository's `docker-compose.test-redis.yml`, set `RUN_REDIS_INTEGRATION_TESTS=1` and an explicit isolated `TEST_REDIS_URL`, then run the real Redis suite. Run storage verification in a scratch bucket and configure coturn with a synthetic secret and forced relay for real relay trials. Qualify physical Android using an isolated Firebase project and test-only device tokens. [Part G final report](01G-FINAL-COMPLETION-REPORT.md)

## Exact files, Git diff and rollback

- `backend/src/controllers/discovery.controller.js` limits serialization to the requested page and corrects the index comment.
- `backend/tests/matching.likes.notifications.test.js` verifies the second page, exact total and one serialization.
- `frontend/src/pages/chat.jsx` removes Manager-side duplicate recovery and unregisters its retained Manager listeners.
- `frontend/src/pages/chatReliability.test.js` verifies a single recovery and listener teardown.
- This report is outside the component Git roots. No migrations, dependency changes or deployments.

Part H diff only: backend two files, 27 additions and five deletions. Frontend two files, 37 additions and 15 deletions. The working trees also contain their original Part G changes. To roll back Part H only, reverse the hunks in the four paths listed above and remove this report only if it has no later edits. Preserve the Part G working-tree files. A branch-wide reset would lose pre-existing work.

## Readiness

Close Part H conditionally at the code level. The available regression suites and builds passed. Maintain one API replica and process-local direct call ownership. Real query plans and service load, Redis/BullMQ and S3 behavior, forced TURN relay, physical Android and access to dependency advisories remain release gates. Capacity, hosting savings and production readiness cannot be inferred from loopback tests.
