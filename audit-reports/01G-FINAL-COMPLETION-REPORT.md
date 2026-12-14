# Engaze.date Part G final completion report

## Executive summary

Part G is conditionally closed at the code level for the supported single-API-replica deployment, subject to the verification results below. Keep the remaining infrastructure and device checks as production release gates. Part H can proceed as isolated performance measurement and optimization within that operating envelope. Distributed call state remains deferred.

Starting revisions were backend `60cf708` and frontend `b543068`. Both Git trees were clean at intake. Parts 1A–1F.1 established the authorization, persistence, storage, JWT, migration, readiness and architecture baseline. Parts 1G.1–1G.3 implemented bounded call commands and drain, ICE recovery and TURN cache expiry, and call-specific Android ringing actions. The original audit and those reports remain the record of their individual changes.

## Confirmed defect and remediation

**PGF-01 · High · Acceptance can remain Connecting after expiry while a media permission prompt is open.** In the starting `frontend/src/contexts/DirectCallContext.jsx`, `acceptDirectCall` cleared the ringing timer before awaiting `getUserMedia()`. The peer setup timer and the bounded Socket.IO acknowledgement had yet to start. With no terminal event delivered, the UI remained Connecting and another call command could not proceed. A focused regression reproduced `Expected idle, received connecting`.

The callee now keeps the local timer until it sends `call:accept`. Cold-start notification acceptance arms the timer from the validated remaining budget before media acquisition. When the timer expires the normal reset invalidates the pending generation. If permission is granted later its tracks are stopped and no acceptance command is sent. Final server-side acceptance, socket ownership and the five-second acknowledgement remain authoritative. Browsers can still show their own permission prompt after the application resets. Legacy notification payloads lacking any deadline still rely on the server terminal event and authenticated acceptance.

**PGF-02 · High · A direct call can survive a persisted block or unmatch.** The safety service ended random-video calls when a user blocked another person but left direct calls active after either relationship change. Established peer media can continue without signaling. Both focused regressions timed out waiting for the neutral call-ended event before the fix. After a persisted block or a persisted or already-completed unmatch, the service now finalizes only the exact participant pair. The existing finalizer clears their call reservations and signaling room and notifies both peers and Android devices. Cooperative clients dispose of their peer connections. Modified clients that ignore termination can retain established peer media.

**PGF-03 · Low · Deployment documentation omitted Part 1G.2 and 1G.3 runtime contracts.** The canonical document and Render runbook covered single-replica signaling, readiness, worker and migration sequencing, but did not specify restart bounds, expiry-aware TURN caching, the server-authoritative notification deadline or mixed-version rollout. Both now describe those contracts and the API-first rollout. No deployment configuration was edited.

## Environment and actual results

| Check | Result |
| --- | --- |
| Backend | 722 passed across 215 suites, zero failed, cancelled or skipped. Two real-service files were excluded. Baseline was 720. |
| Frontend | 189 passed across 21 suites, zero failed or skipped. Baseline was 188. |
| Frontend production build | Compiled successfully and produced index.html in the temporary build directory. |
| Android native JVM | Five passed across two Gradle suites, zero failed or skipped. This includes the four deadline tests and the existing sample test. The four deadline tests also passed in a separate JVM-only run. |
| Android Gradle and packaging | Debug Java compilation, Gradle unit tests and :app:assembleDebug completed. APK signature verification passed (v2). The ZIP contains the final web build with a synthetic loopback API endpoint. |
| Real WebRTC | Passed in headless Chromium with two real browser peer connections on the same host and synthetic media. Both peers received audio bytes and decoded video. Delayed SDP delivery exercised candidate queueing. Negotiation produced two offer rounds, changed ICE username fragment on restart and gathered 16 candidates. Connected was absent immediately after the initial offer. |
| Syntax and dependency graph | Source parsed with the installed Babel parser. No static relative-import cycles across 69 backend modules and 214 edges or 35 frontend modules and 82 edges. Counted 16 frontend dynamic imports separately. |
| Compose | Both development and isolated Redis Compose files passed `docker compose --env-file NUL -f <file> config --quiet` with a synthetic loopback Mongo URI. This validates configuration structure. |
| API and worker commands | Both commands reached their expected missing-dependency refusal and exited 1 in the isolated negative check. API failed before listen with MongooseServerSelectionError. The standalone worker reported a fatal missing MongoDB or Redis configuration. Successful dependency-backed startup remains unverified outside fixtures. |
| Dependency advisories | Runtime `npm audit --omit=dev` in both repos could not reach the official npm advisory endpoint. No advisory clearance inferred. |
| Git | Whitespace checks passed in both repositories. No commits, pushes or deployment. |

Node 22.17.1, npm 11.6.0, Compose 5.5.1, JDK 21, SDK 36 and 37, Chrome and Edge were detected. Docker Engine could not be reached at `//./pipe/docker_engine`. Docker context access and WSL distro enumeration were denied. No listener was reachable on the probed MongoDB, Redis, S3 or TURN loopback ports and no corresponding server executable or approved isolated endpoint was available. The Android SDK listed a local AVD. ADB failed with `Cannot mkdir '\.android': Permission denied`. No emulator or physical device was tested and no production Firebase project was used.

APK path: `C:\Users\hi\AppData\Local\Temp\engaze-gfinal-android-project-0614c276-6852-4321-a7c5-4df27ff12211\android\app\build\outputs\apk\debug\app-debug.apk`
SHA-256: `5118E498229A44EDD3A13FA02556BC4D9ED7E68B85EBC6C0F38858F6A0957761`
This debug artifact uses synthetic Firebase metadata and `REACT_APP_API_URL=https://127.0.0.1:1`. Rebuild for your isolated test API and Firebase project before device qualification.

### Reproduction commands and test boundaries

- Backend: set `NODE_ENV=test`, `JWT_EXPIRES_IN=7d`, `MONGO_URI=mongodb://127.0.0.1:1/engaze_test`, `REDIS_ENABLED=false`, `BULLMQ_ENABLED=false`, `RUN_REDIS_INTEGRATION_TESTS=0`, `STORAGE_PROVIDER=mock` and blank Firebase credential overrides. Invoke `node --test --test-concurrency=2` with all `tests/*.test.js` except the two explicitly excluded below. Successful startup and shutdown paths use the existing controlled fixtures. Build-overlapping runs reported 719/720 and 716/720 because JWT fixture subprocesses hit their timeout while initializing the app module. The quiescent run passed 720/720 with concurrency two and no change to test assertions. The post-fix result above includes the two new block and unmatch cases.
- Frontend: `CI=true node node_modules/react-scripts/bin/react-scripts.js test --watch=false --runInBand` and `npm run build` with a temporary `BUILD_PATH`. The final suite includes the new pending permission regression.
- Browser: run the temporary Node/CDP harness `%TEMP%/engaze-gfinal-browser.cjs` from the workspace root with the Chrome executable as its argument. It serves a loopback page and uses Chromium fake camera and microphone devices. It exercises the actual direct-call negotiation utility. Browser WebView, Socket.IO and TURN are outside that harness. The earlier renderer crash was resolved by launching the isolated loopback-only browser with GPU disabled and the browser sandbox disabled for the harness process.
- Android: the repository's Gradle 8.14.3 was invoked with `--offline --no-daemon :app:compileDebugJavaWithJavac :app:testDebugUnitTest :app:assembleDebug`. The first dependency-cache attempt resolved the plugins but failed during AGP initialization with `C:\.android`. The retry used an isolated Android project copy, a temporary JVM user home and Gradle home, the host's read-only dependency cache, SDK 36 and synthetic `google-services.json`. It excluded existing signing files and the workspace Firebase configuration. Existing Gradle, AGP and Google Services versions were preserved. [Gradle dependency cache reference](https://docs.gradle.org/current/userguide/dependency_caching.html)

## Real infrastructure verification matrix

| Area | Status and severity | Evidence, impact and next action |
| --- | --- | --- |
| Real MongoDB | ENVIRONMENT BLOCKED · High | `username.management.test.js` excluded. Real registration and index constraints, migration concurrency, chat deduplication and update pipelines, read/delete/clear operations, cleanup write durability, reconnect readiness and call history persistence remain unverified on a live server. Provision an isolated MongoDB database on loopback, set its URI explicitly, run the username suite, then exercise the existing chat, storage and call flows against real models with unique fixtures and injected write failures. |
| Redis and BullMQ | ENVIRONMENT BLOCKED · High | `bullmq.real.redis.integration.test.js` excluded. Existing queue and readiness fixtures cover failure handling but actual reservation atomicity, presence, worker registration, retry/consumption and recovery remain unverified. Start `docker compose -f docker-compose.test-redis.yml up -d` on an isolated host and run the suite with `RUN_REDIS_INTEGRATION_TESTS=1` and explicit `TEST_REDIS_URL`. Stop and resume Redis while recording readiness and durable cleanup progress. |
| S3-compatible storage | ENVIRONMENT BLOCKED · High | Existing storage tests cover signing, ownership, encoded URLs, cleanup retries and active references with mocks. Real object deletion and ambiguous acknowledgements can affect durable cleanup behavior. Use a scratch bucket and synthetic profiles, interrupt Redis and storage independently, inject acknowledgement loss and verify S3 inventory plus MongoDB intent state before and after a restart. Abandoned uploads that were never finalized and pre-existing orphan objects remain outside tracked cleanup. |
| TURN and transport diversity | ENVIRONMENT BLOCKED · Medium | Direct media and real ICE credential rotation passed on one host. TURN allocation expiry, relay UDP, TCP/TLS, real route loss and mixed-client recovery are outstanding. On an isolated network, provision coturn with a scratch `TURN_SECRET`; set `TURN_SERVER_URLS`, a short `TURN_CREDENTIAL_TTL` and `WEBRTC_ICE_TRANSPORT_POLICY=relay`. Establish a call using two browser profiles, inspect the selected candidate pair for relay candidates and RTP, repeat for UDP/TCP/TLS, then interrupt one route and test success, expiry and clean exhaustion. Use only isolated endpoints and certificate material. |
| Native Android and FCM | PHYSICAL TESTING REQUIRED · High | React bridge tests and JVM arithmetic pass independently of OS behavior. ADB host setup failed, no Firebase test project was supplied and device delivery is unverified. Run the checklist below with debug builds against an isolated project and dedicated device tokens. |
| Dependency advisories | ENVIRONMENT BLOCKED · Medium | Both npm advisory requests failed. Rerun `npm audit --omit=dev` with registry access on a permitted test host and triage reachable findings before release. |

## Part G closure matrix

| ID | Status | Evidence, remaining impact and action |
| --- | --- | --- |
| G-01 · Multi-replica ownership | INTENTIONALLY DEFERRED | High if the single-replica constraint is violated. Sessions, reservations and ringing timers live in one API process. Keep exactly one replica and revisit only when demand or availability requirements justify shared ownership. |
| G-02 · Acknowledgements and lifecycle | FIXED AND INTEGRATION VERIFIED | Loopback Socket.IO tests exercise live command authorization, expiry, supersession, owner/unrelated disconnect, duplicate commands, and both safety actions against an active direct call. React tests exercise lost acknowledgements, cold starts, stale events and the new permission regression. Real-device permission behavior remains part of G-06. |
| G-03 · Restart and history finalization | IMPLEMENTED AND MOCK-TESTED | Medium residual risk. Server restart notifications and bounded finalizer behavior are covered with controlled histories. The API cannot recover live sessions after process death. Verify actual MongoDB history persistence and restart behavior on an isolated deployment. |
| G-04 · Redis and proxy infrastructure | ENVIRONMENT BLOCKED | High if multiple replicas are introduced. Run isolated polling-affinity, WebSocket upgrade, Redis outage and reconnect tests. The single API replica is the current workaround. Infrastructure routing does not establish shared call ownership. |
| G-05 · WebRTC reliability | ENVIRONMENT BLOCKED | Direct browser media and an ICE restart were integration verified. Medium remaining risk from relay-only and real network-loss scenarios. Complete the TURN matrix above. |
| G-06 · Android notification reliability | PHYSICAL TESTING REQUIRED | High remaining device qualification. FCM TTL and cancellation, other-device acceptance, bridge preflight and deadline handling are covered with backend, React and JVM tests. Verify the Android OS and live test FCM paths below. |

## Deployment and device checks

The canonical architecture and Render runbook retain one API replica and process-local calls. Validate JWT expiry at startup. Run the username migration explicitly before rolling out affected legacy data. API readiness requires MongoDB and enabled mandatory Redis features. Optional Redis can report degradation separately. The BullMQ worker needs Redis, the same MongoDB database and storage namespace. Its progress is evaluated separately from readiness. Stored photo cleanup intent is authoritative and survives queue failure. A graceful API shutdown rejects new traffic and bounds outstanding history finalization.

On a dedicated Android test device and an API 24–25 device or emulator, verify:

- Normal incoming audio and video while foregrounded, backgrounded, cold-started, locked and subject to OS notification restrictions.
- Delayed and expired pushes, cancellation arriving before its incoming push, old cancellation during a newer ring, clock skew, and process termination. Confirm the old alert cannot act and the newer alert remains.
- One-shot acceptance, another device answering first, caller cancellation between preflight and acceptance, native local dismissal and authenticated in-app rejection. Verify camera and microphone permissions and cleanup.
- TURN-only calls and real Wi-Fi/mobile transitions using the isolated relay matrix. Check relay candidate selection, both media directions and resource disposal after failure.
- Mixed-version initial calling and rollback on synthetic accounts. Confirm that modern actions can use the authenticated check and legacy clients retain the existing authoritative acceptance route.

## Exact files and rollback

- `frontend/src/contexts/DirectCallContext.jsx` and `frontend/src/components/directVideoCall.test.js` contain the timer fix and its regression.
- `backend/src/controllers/socketManager.js`, `backend/src/services/safety.service.js` and `backend/tests/direct.video.calling.test.js` implement and verify pair-scoped termination after block and unmatch.
- `backend/CORE_SYSTEM_ARCHITECTURE.md` and `backend/RENDER_DEPLOYMENT_RUNBOOK.md` document the verified runtime contracts.
- This report is outside both Git repositories. Temporary build and probe artifacts are outside the tracked trees. Backend diff: five files, 57 insertions and two deletions. Frontend diff: two files, 36 insertions and two deletions.

Reverse only these Part G final hunks or restore just those paths using frontend `b543068` and backend `60cf708` after checking for later edits. Those revisions retain Parts 1A–1G.3. Rollback needs no schema, secrets or infrastructure change.

## Readiness decision

Proceed to Part H in an isolated environment with one API replica. Hold full production sign-off until the live persistence, Redis/BullMQ, storage, forced-relay, dependency advisory and physical Android/FCM checks have been completed. Keep the deferred multi-replica qualification outside the single-replica release claim.
