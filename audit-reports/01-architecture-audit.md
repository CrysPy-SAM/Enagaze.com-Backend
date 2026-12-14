# Engaze.date architecture and codebase audit

Part 1 · 1 December 2026 · Static source review

## Production assessment

The React and Capacitor client, combined Express/Socket.IO process, MongoDB and optional BullMQ worker are a viable modular-monolith baseline. Keep direct calls on one API replica while the live session is process-local. A single replica still loses active sessions on abrupt restart. Production readiness depends on the call isolation, persistence and recovery changes below and on verifying infrastructure behavior. No Critical finding was established. Severity reflects the impact under the circumstances described.

## Current architecture

```mermaid
flowchart LR
    Web["React SPA"]
    Android["Capacitor Android · bundled React"]
    Native["Android activity and notification receivers"]
    REST["Node HTTP · Express"]
    IO["Socket.IO · same process"]
    Local["Direct calls and optional local presence / random queue"]
    Mongo[("MongoDB · Mongoose")]
    Redis[("Optional Redis · routing, leases, queues, limits")]
    Worker["BullMQ media cleanup worker"]
    S3[("S3-compatible storage")]
    Peer["Remote WebRTC peer"]
    ICE["STUN discovery / optional TURN relay"]
    FCM["Firebase Cloud Messaging"]
    Google["Google identity"]
    Web -->|REST| REST
    Android -->|REST| REST
    Web <-->|JWT signaling| IO
    Android <-->|JWT signaling| IO
    IO --> Local
    REST --> Mongo
    IO --> Mongo
    IO <--> Redis
    REST --> Redis
    Redis <--> Worker
    Worker --> S3
    REST -->|sign, inspect, proxy, delete| S3
    Web -->|presigned PUT / GET where configured| S3
    Android -->|presigned PUT / GET where configured| S3
    Web <-->|direct media| Peer
    Android <-->|direct media| Peer
    Web <--> ICE
    Android <--> ICE
    ICE <-->|TURN media if selected| Peer
    REST --> Google
    REST --> FCM
    IO --> FCM
    FCM --> Native
    Native <-->|token and intent bridge| Android
```

## How the planes communicate

- **REST and persistence.** `frontend/src/index.js:5–17` mounts the SPA. `frontend/src/App.js:231–264` composes Router, AuthProvider and DirectCallProvider. Axios gets its base URL from `frontend/src/environment.js:7–38` and adds the stored JWT (`frontend/src/contexts/AuthContext.jsx:10–24`). `backend/src/app.js:215–252` mounts users/profile/device tokens, version, discovery, matches, conversations, safety, moderation, ICE, notifications and calls. Route middleware handles authentication and domain eligibility. Controllers and services use Mongoose. Google ID token verification is part of app login. Firebase push uses device tokens and a separate service. Mongo connects before the API listener opens (`app.js:554–585`).
- **Signaling and presence.** `backend/src/controllers/socketManager.js:184–267` authenticates handshakes and joins per-user rooms. Conversation rooms carry chat and typing. REST history can reconcile missed chat messages (`backend/src/controllers/chat.controller.js:512–574`). The global direct-call provider, chat route and random-video route each create a Socket.IO client. Redis feature flags separately enable the adapter, presence, random matchmaking, limits and BullMQ (`backend/.env.example:37–98`). Presence renews socket leases (`backend/src/services/presence.service.js:148–188`), or uses local state. Random matchmaking has local and Redis implementations with separate consent and media-ready transitions. Direct calls use local live state and Mongo history. Some REST and socket paths also send FCM.
- **Media and storage.** Clients get ICE configuration from an authenticated route, exchange SDP and ICE via Socket.IO and instantiate peer connections (`backend/src/routes/webrtc.routes.js:8–15`, `frontend/src/contexts/DirectCallContext.jsx:284–332`, `frontend/src/pages/randomVideo.jsx:400–470`). Media flows directly or via TURN. Photo upload is authorization, binary PUT and confirmation (`frontend/src/contexts/AuthContext.jsx:481–536`). Storage configuration determines whether the PUT goes to S3-compatible storage or the API raw-upload route. Confirmation may inspect uploaded bytes. Private delivery can redirect to signed GET, and cleanup may run inline or via BullMQ.
- **Android.** Capacitor packages CRA's `build` directory on a local HTTPS origin (`frontend/capacitor.config.json:1–9`). Gradle controls versions, signing and Firebase Messaging (`frontend/android/app/build.gradle:5–39,57–81,105–121`). `MainActivity.onCreate` installs a native JS bridge, and `onNewIntent` dispatches action payloads (`frontend/android/app/src/main/java/com/engaze/date/MainActivity.java:295–394`). `EngazeFirebaseMessagingService.onMessageReceived` routes incoming/cancelled calls and messages (`EngazeFirebaseMessagingService.java:83–102,203,325,376`). React registers FCM device tokens with the API (`AuthContext.jsx:283–323`). Native delivery and authoritative socket call control have separate lifecycles.

## Repository and module inventory

The working directory contains separate Git checkouts in `backend/` and `frontend/`. Both checkout status commands returned no changes before writing the report. The parent contains architecture and interview documentation and `check_pup.js`.

| Area | Inventory |
| --- | --- |
| Backend entry points | `backend/package.json`, lockfile, `src/app.js` for API/socket, `src/workers/index.js` for worker, and `scripts/` for seeds, migrations, data diagnostics and dry-run tools. |
| HTTP and domain | `src/routes/` covers users, discovery, matches, chat, calls, WebRTC, safety, moderation and notifications. `controllers/` handles REST and socket orchestration. `middlewares/` covers auth and limits, with DTOs in `serializers/` and utilities in `utils/`. |
| Persistence | `src/models/` defines users, messages, conversations, matches, requests, swipes, calls, notifications, device tokens, blocks, reports and legacy meetings. Mongo pool config is in `src/config/database.js`. |
| Backend integrations | `src/services/` contains eligibility, matching, notifications, version, FCM, image validation, storage/SigV4, Redis client, adapter, presence, distributed matchmaking, rate limits and queue producer. `src/workers/mediaCleanup.worker.js` consumes deletion jobs. |
| Backend operations | Env examples, Dockerfile, dev and Redis-test Compose, CI, README, Render runbook, storage guide, architecture guides and tests for startup, domain, calls, chat recovery, Redis, queue and storage. |
| Frontend | Package and lockfile, CRA bootstrap, app routing, API environment, auth and direct-call contexts, feature pages, shared UI, utilities and Jest suites. `public/` holds the SPA shell, static assets and crawl metadata. |
| Web and Android delivery | `vercel.json`, env example and version files. Web CI and APK workflows. Capacitor config, Android Gradle files and manifest, application Java classes and resources, keystore script and guide. |
| Workspace support | Root and checkout architecture docs, duplicated interview guides, local build/coverage/dependencies and backend backup/log directories. Generated artifacts were inventoried by role. |

The relative-import graph includes 66 backend runtime modules and 193 edges, and 34 frontend runtime modules and 97 edges. The scan includes literal dynamic imports and excludes test modules. Its two observed cycles are documented in ARCH-008.

## Confirmed findings

### ARCH-001 · High · Call-room admission lacks authoritative membership enforcement

- **Evidence and root cause.** `backend/src/controllers/socketManager.js:1417–1474`, `connectToSocket` / `call:join`. Admission can reach the room join without a verified membership decision from a current, authoritative call record. A user relationship check cannot establish membership in a particular session.
- **Impact.** Call isolation depends on local state availability. Restarts and replica splits increase the cases where the authoritative decision is unavailable.
- **Fix.** Require a current call record and verified participant identity and state for room entry. Reuse this check for signaling and terminal commands.
- **Alternative.** Enforce the local lookup on one replica for immediate coverage. Shared sessions also cover replica splits, with the rollout cost in ARCH-002.
- **Files.** `backend/src/controllers/socketManager.js`, `backend/tests/direct.video.calling.test.js`, and the proposed shared session service in ARCH-002.
- **Complexity / regression risk.** Small for local enforcement / medium due to native notification launch flows.
- **Tests.** Verify live participant admission, rejection for expired or missing sessions and nonparticipants, and authorized Android cold-start acceptance.

### ARCH-002 · High · Direct-call sessions are local while delivery can span replicas

- **Evidence and root cause.** `backend/src/controllers/socketManager.js:47–48,1258–1340,1370–1409,1538–1615`, direct-call initiation, acceptance, decline and end. Cross-node rooms can deliver ringing, but maps and deadlines are local. Acceptance returns `CALL_NOT_FOUND` on a map miss. `backend/src/controllers/call.controller.js:20–59,70–92,106–223` stores history separately and catches persistence failures.
- **Impact.** Different-node peers can see ringing and fail to accept. Busy reservations and deadlines disappear on process loss. History can remain incomplete.
- **Fix.** Hold to one replica pending shared state. Extract explicit transitions with atomic reservations, stored deadlines, conditional state updates and idempotent history reconciliation. Specify what a restart means for ringing and connected calls.
- **Alternative.** Redis leases fit the existing matchmaking pattern but need reconciliation. Mongo-backed state adds database traffic and simplifies durability. Polling affinity solves a transport issue and leaves cross-peer ownership unresolved. [Socket.IO Redis adapter](https://socket.io/docs/v4/redis-adapter/) · [MongoDB atomicity](https://www.mongodb.com/docs/manual/core/write-operations-atomicity/)
- **Files.** `backend/src/controllers/socketManager.js`, `backend/src/controllers/call.controller.js`, `backend/src/models/call.model.js`, proposed `backend/src/services/directCallSession.service.js`, `backend/src/app.js`, `backend/RENDER_DEPLOYMENT_RUNBOOK.md`, `backend/tests/direct.video.calling.test.js`, `backend/tests/call.history.test.js`, `backend/tests/socket.redis.adapter.test.js`.
- **Complexity / regression risk.** Large / high.
- **Tests.** Cross-node accept/decline/end, concurrent initiation, restart during ringing and connected states, stale timeout racing acceptance, and history-write failure with reconciliation.

### ARCH-003 · High · An unrelated socket disconnect can end a live call

- **Evidence and root cause.** `backend/src/controllers/socketManager.js:1634–1659`, direct-call disconnect callback, looks up by user ID and ends the call without matching the socket to the signaling owner. Independent clients exist in `frontend/src/contexts/DirectCallContext.jsx:669–684`, `frontend/src/pages/chat.jsx:285–294,577` and `frontend/src/pages/randomVideo.jsx:657–665`.
- **Impact.** Leaving chat or closing an unrelated tab on the same API node can terminate the call and misclassify history while the signaling socket is still connected.
- **Fix.** Apply disconnect policy only to the bound signaling socket. If reconnect is supported, authorize rebinding and bound the grace time.
- **Alternative.** A shared frontend connection reduces duplicate connections with a broader browser lifecycle migration. Multiple tabs and devices still require server ownership.
- **Files.** `backend/src/controllers/socketManager.js`, `backend/tests/direct.video.calling.test.js`, `frontend/src/contexts/DirectCallContext.jsx` if rebind is introduced.
- **Complexity / regression risk.** Small for ownership, medium with rebind / medium.
- **Tests.** Disconnect a second socket for the same participant and verify the call survives. Disconnect the signaling owner and confirm chosen policy and a single end notification.

### ARCH-004 · High · Separate chat writes leave conversation summaries vulnerable to partial commit

- **Evidence and root cause.** `backend/src/controllers/chat.controller.js:765–968`, `sendMessageRest`, and `backend/src/controllers/socketManager.js:419–663`, `chat:send`, independently implement authorization, persistence and dispatch. Message save precedes conversation save at `chat.controller.js:890–898` and `socketManager.js:572–580`. The unique idempotency index in `backend/src/models/message.model.js:66–72` covers message identity. Read and clear mutations also have parallel implementations.
- **Impact.** A partial failure can make history and preview/order disagree. A retry can return the already committed message without repairing the summary. Concurrent sends can race on the projection.
- **Fix.** Give both transports one send command. Preserve idempotency, update summaries atomically or via a recoverable monotonic projection, and dispatch after commit.
- **Alternative.** A Mongo transaction provides atomicity on supported topology. Conditional summary writes plus reconciliation trade immediate consistency for lower transaction coupling. [MongoDB atomicity and transactions](https://www.mongodb.com/docs/manual/core/write-operations-atomicity/)
- **Files.** `backend/src/controllers/chat.controller.js`, `backend/src/controllers/socketManager.js`, `backend/src/models/message.model.js`, `backend/src/models/conversation.model.js`, proposed `backend/src/services/chat.service.js`, `backend/tests/chat.recovery.test.js`, `backend/tests/chat.unread.test.js`, `backend/tests/chat.deletion.test.js`.
- **Complexity / regression risk.** Medium to large / high.
- **Tests.** Fail between writes, retry through the other transport, race sends, compare payloads, and verify recovery, read/clear behavior and unread counts.

### ARCH-005 · High · Photo cleanup can lose its object key or its retry intent

- **Evidence and root cause.** `backend/src/services/storage.service.js:787–798,842–863,880–909`, `confirmPhotoUpload` and `deleteProfilePhoto`. Private delivery stores `encodeURIComponent(key)`; cleanup first searches for the literal `/profile-photos/`, absent in the encoded route. User changes commit before cleanup. `dispatchMediaCleanup:650–668` falls back to inline deletion and logs terminal failure without storing retry intent.
- **Impact.** A removed or replaced photo can remain in object storage. Process loss between profile save and enqueue has the same outcome. Storage retention diverges from the user-visible profile.
- **Fix.** Persist the canonical key with new photo records, support existing URL forms, and persist a cleanup task at the profile mutation boundary. Make deletion idempotent and verify the key is no longer referenced.
- **Alternative.** Fix URL parsing first and use controlled reconciliation to repair missed cleanup. Durable intent narrows the failure window with more schema and rollout work. [BullMQ idempotent jobs](https://docs.bullmq.io/patterns/idempotent-jobs) · [Amazon S3 presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html)
- **Files.** `backend/src/services/storage.service.js`, `backend/src/models/user.model.js`, `backend/src/services/queue.service.js`, `backend/src/workers/mediaCleanup.worker.js`, `backend/tests/photo.upload.test.js`, `backend/tests/s3.storage.test.js`, `backend/tests/bullmq.queue.worker.test.js`.
- **Complexity / regression risk.** Small for parsing, large for durable intent / high around existing media.
- **Tests.** Replace/delete with CDN, encoded private and legacy URLs. Simulate process loss after persistence, unavailable Redis and S3, and duplicate jobs. Verify currently referenced and other users' objects survive.

### ARCH-006 · Medium · API startup runs an uncoordinated data backfill

- **Evidence and root cause.** `backend/src/app.js:554–585` starts `backfillLegacyUsers().catch(...)` without awaiting it. `backend/scripts/backfillUsernames.js:21–56`, `backfillLegacyUsers`, loads the candidate set and loops over updates without a shared execution claim.
- **Impact.** Each replica can repeat the scan. Readiness can become healthy while migration work proceeds, and restarts can repeat that work.
- **Fix.** Expose a deployment-time migration with bounded batches, conditional updates and restart-safe progress. Preserve compatibility for records during migration.
- **Alternative.** A startup lease limits duplicate executors while retaining operational coupling to API restarts.
- **Files.** `backend/src/app.js`, `backend/scripts/backfillUsernames.js`, `backend/package.json`, `backend/RENDER_DEPLOYMENT_RUNBOOK.md`, `backend/tests/health.startup.test.js`, `backend/tests/username.management.test.js`.
- **Complexity / regression risk.** Medium / medium.
- **Tests.** Rerun after interruption, start two API replicas, update a username concurrently, and confirm old records work throughout the rollout.

### ARCH-007 · Medium · Health probes mix traffic readiness with optional subsystem health

- **Evidence and root cause.** `backend/src/app.js:104–149,187–191`, `handleLivenessCheck` and `handleReadinessCheck`. Readiness requires all enabled Redis subsystems, including queue producer readiness, while liveness checks process availability. Compose probes `/health` (`backend/docker-compose.dev.yml:63–64`) and the Render runbook suggests either type (`backend/RENDER_DEPLOYMENT_RUNBOOK.md:283`). Producer readiness does not measure active consumption.
- **Impact.** Mongo loss may leave liveness green. Queue degradation may remove REST capacity despite inline cleanup fallback. A stopped worker may accumulate jobs behind a green producer check.
- **Fix.** Define the traffic-readiness contract and distinguish required shared state from degradable features. Track worker queue age and failures separately.
- **Alternative.** A broad dependency gate simplifies outage behavior at the cost of availability. Capability-level readiness preserves more routes and requires feature-specific degradation rules. [Express health checks and graceful shutdown](https://expressjs.com/en/advanced/healthcheck-graceful-shutdown.html)
- **Files.** `backend/src/app.js`, `backend/docker-compose.dev.yml`, `backend/DOCKER.md`, `backend/RENDER_DEPLOYMENT_RUNBOOK.md`, `backend/tests/health.startup.test.js`, `backend/tests/bullmq.queue.worker.test.js`.
- **Complexity / regression risk.** Medium / medium.
- **Tests.** Lose Mongo after startup, interrupt Redis under each supported flag combination, stop the worker, and verify readiness transitions before shutdown drains.

### ARCH-008 · Medium · Controller cycles obscure service ownership

- **Evidence and root cause.** `backend/src/controllers/socketManager.js:15` imports `calculateUserUnreadCount` from the chat controller. `backend/src/controllers/chat.controller.js:7,721,916,1032,1128,1229,1319` imports and falls back to socket singleton `getIO`. Moderation calls socket-layer revocation (`backend/src/controllers/moderation.controller.js:5,183–201`). On the frontend, `frontend/src/contexts/DirectCallContext.jsx:687–692` dynamically imports the modal, which imports the context (`frontend/src/components/DirectVideoCallModal.jsx:22,30–46`). The UI cycle is asynchronous.
- **Impact.** Backend transports have implicit shared state and are harder to test independently. The direct-call lifecycle also owns unrelated UI loading and badge responsibilities.
- **Fix.** Move chat domain queries and mutations into the service in ARCH-004, and inject event dispatch at app composition. Move modal prefetch to the UI composition boundary.
- **Alternative.** Remove the HTTP controller's `getIO` fallback after callers supply `req.app.get("io")`. That breaks the backend cycle while keeping duplicated domain logic.
- **Files.** `backend/src/controllers/chat.controller.js`, `backend/src/controllers/socketManager.js`, `backend/src/controllers/moderation.controller.js`, `backend/src/app.js`, proposed `backend/src/services/chat.service.js`, `frontend/src/App.js`, `frontend/src/contexts/DirectCallContext.jsx`.
- **Complexity / regression risk.** Medium / medium.
- **Tests.** Load each transport independently, test injected dispatch, mount the lazy modal, and verify badge and notification listeners across login/logout.

### ARCH-009 · Medium · JWT expiration depends on the environment loading order

- **Evidence and root cause.** `backend/src/config/jwt.js:112`, `JWT_EXPIRES_IN`, snapshots the environment during ESM evaluation. `backend/src/controllers/user.controller.js:10–20` consumes it when signing. The env-file load in `backend/src/app.js:68–71` happens after static dependencies evaluate.
- **Impact.** The same configured lifetime can produce different results in file-only and process-injected environments.
- **Fix.** Resolve and validate expiry after configuration is loaded through the same owner that supplies signing settings.
- **Alternative.** Introduce an ESM bootstrap that loads the environment before importing the app. This protects other import-time readers and changes the launch contract.
- **Files.** `backend/src/config/jwt.js`, `backend/src/controllers/user.controller.js`, `backend/src/app.js` if bootstrap changes, `backend/tests/jwt.batch1.security.test.js`.
- **Complexity / regression risk.** Small / medium.
- **Tests.** Compare minted lifetimes in subprocesses with file-only and injected settings. Cover missing and invalid values and existing JWT verification.

### ARCH-010 · Low · Architecture docs overstate the media and replica guarantees

- **Evidence and root cause.** The three `CORE_SYSTEM_ARCHITECTURE.md` copies are byte-identical. Lines 39–40,117–121 describe zero image bytes through Express, seamless scaling and a latency claim. `backend/src/routes/users.routes.js:87–88` and `backend/src/controllers/photoUpload.controller.js:106–176` implement binary proxying, `backend/src/config/webrtc.js:96–135` configures TURN, and direct-call state is local. Root and frontend interview guide trees contain diverging copies.
- **Impact.** Replica rollout, bandwidth budgeting and network tests can be based on unsupported assumptions.
- **Fix.** Define one canonical topology document. Record supported replica modes, upload/delivery paths and TURN behavior. Treat latency as a target or report measured results.
- **Alternative.** Retain per-checkout copies with a sync check. This improves standalone usability and adds coordination.
- **Files.** Root, backend and frontend `CORE_SYSTEM_ARCHITECTURE.md`, `backend/README.md`, `frontend/README.md`, `backend/docs/PHOTO_STORAGE_SETUP.md`, `backend/RENDER_DEPLOYMENT_RUNBOOK.md`.
- **Complexity / regression risk.** Small / low.
- **Tests.** Walk the documented matrix against code and check links in standalone checkouts. [MDN WebRTC connectivity](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Connectivity)

### ARCH-011 · Low · Legacy modules and package entry points lack active owners

- **Evidence and root cause.** `backend/src/models/meeting.model.js:4–14`, `Meeting`, and `backend/src/services/redisClient.js:7–8` have no runtime inbound imports in the scan. `backend/README.md:100` marks Meeting historical. `frontend/src/index.js:17` calls `reportWebVitals()` without a callback, while `frontend/src/reportWebVitals.js:1–3` imports telemetry only when supplied one. `backend/package.json:5–10,19–39` advertises a main different from the actual app entry and references undeclared PM2.
- **Impact.** The telemetry dependency has no configured consumer through this entry point. The production script depends on an external executable. Compatibility modules obscure the current persistence and Redis boundaries.
- **Fix.** Align declared and supported commands. Remove inactive telemetry after checking consumers. Verify historical compatibility before deleting shims.
- **Alternative.** Document external consumers, PM2 provisioning or an explicit metrics sink if these paths are intentionally retained.
- **Files.** `backend/package.json`, `backend/README.md`, `backend/src/models/meeting.model.js`, `backend/src/services/redisClient.js`, `frontend/src/index.js`, `frontend/src/reportWebVitals.js`, `frontend/package.json`, `frontend/package-lock.json`.
- **Complexity / regression risk.** Small / low for telemetry, medium for legacy modules.
- **Tests.** Check external and script imports. Smoke-test supported API and worker entry points, CRA and Android builds. Treat historic collections as existing data.

## Potential risks requiring verification

### ARCH-012 · High · Proxy affinity and Redis failure behavior determine multi-replica reliability

- **Evidence and root cause.** `frontend/src/contexts/DirectCallContext.jsx:676–683`, `frontend/src/pages/chat.jsx:285–294` and `frontend/src/pages/randomVideo.jsx:657–665` allow polling. `backend/src/services/socketRedisAdapter.service.js:34–139`, `initSocketRedisAdapter`, uses Redis Pub/Sub. Deploy-time affinity, Redis persistence and failover were unavailable for review.
- **Impact if verified.** Polling without affinity can fail when successive requests reach different replicas. Redis disruption can restrict fanout to local peers and degrade several subsystems. The adapter does not support connection state recovery.
- **Fix.** Validate proxy affinity, document recovery contracts for each event family and verify Redis persistence and eviction behavior for jobs. Retain chat history reconciliation.
- **Alternative.** WebSocket-only removes polling affinity requirements and loses fallback. A recovery-capable adapter adds some replay capability and leaves direct-call ownership unresolved. [Socket.IO Redis adapter](https://socket.io/docs/v4/redis-adapter/)
- **Files if change is needed.** `backend/RENDER_DEPLOYMENT_RUNBOOK.md`, `backend/src/services/socketRedisAdapter.service.js`, `backend/src/services/presence.service.js`, `backend/src/services/randomMatchmakingRedis.service.js` and the three frontend connection owners above.
- **Complexity / regression risk.** Medium / high for transport changes.
- **Tests.** Use two API instances, polling and upgrade through the target proxy, Redis interruption and reconnect, process loss while queued, cross-node delivery, lease expiry and queue retention.

### ARCH-013 · Medium · Query work grows with conversation and swipe histories

- **Evidence and root cause.** `backend/src/controllers/chat.controller.js:19–170`, `getConversations`, queries matches, can insert missing conversations and counts messages per conversation. `calculateUserUnreadCount:183–270` also fans out count queries. `backend/src/controllers/discovery.controller.js:41–47,128–136` builds exclusions from user history before the final bounded query. `backend/src/models/message.model.js:54–66` indexes individual query paths.
- **Impact if verified.** High-history accounts may pressure the Mongo pool and increase latency. Actual data cardinalities and query plans are unknown.
- **Fix.** Measure query count, plans and latency with synthetic high-history accounts. Batch unread counts or paginate conversation work where supported by measurements. Move legacy conversation creation to repair once compatibility is verified. Change discovery exclusions only if cost is demonstrated.
- **Alternative.** Materialize unread counts if reads dominate, with additional write consistency and backfill costs.
- **Files if change is needed.** `backend/src/controllers/chat.controller.js`, `backend/src/controllers/discovery.controller.js`, `backend/src/models/message.model.js`, `backend/src/models/conversation.model.js`, `frontend/src/pages/chat.jsx`, `frontend/src/pages/discovery.jsx`.
- **Complexity / regression risk.** Medium to large / medium.
- **Tests.** Synthetic long histories, query and p95 budgets, unread parity after clear/delete/read, legacy missing conversations and stable pagination during inserts.

### ARCH-014 · Medium · Device and relay reliability depend on environment

- **Evidence and root cause.** The ICE configuration builder in `backend/src/config/webrtc.js:96–135` excludes TURN when credentials are unavailable. `frontend/src/contexts/AuthContext.jsx:1089–1105` falls back to STUN on fetch failure. `frontend/src/pages/randomVideo.jsx:302–303` attempts ICE restart, while direct calling independently creates its peer connection in `frontend/src/contexts/DirectCallContext.jsx:284–332`. `backend/src/services/fcm.service.js:143–193,202–235` gives call and cancellation pushes short TTLs. `MainActivity.java:295–394` bridges Android intents into the WebView.
- **Impact if verified.** Calls may fail on restrictive networks, and delayed push or process cold-start can present stale call state. Relay capacity and Android delivery reliability are unknown.
- **Fix.** Verify TURN UDP and TCP/TLS and release-build API routing. Resolve push launch against authoritative live state and define handoff behavior before consolidating peer connection recovery.
- **Alternative.** Require relay for calling in supported deployments. STUN-only is cheaper and provides partial coverage. [MDN ICE restart](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/restartIce) · [Firebase message lifespan](https://firebase.google.com/docs/cloud-messaging/customize-messages/setting-message-lifespan) · [Capacitor configuration](https://capacitorjs.com/docs/config)
- **Files if change is needed.** `backend/src/config/webrtc.js`, `backend/src/services/fcm.service.js`, `frontend/src/contexts/AuthContext.jsx`, `frontend/src/contexts/DirectCallContext.jsx`, `frontend/src/pages/randomVideo.jsx`, `frontend/capacitor.config.json`, `frontend/android/app/src/main/java/com/engaze/date/MainActivity.java`, `frontend/android/app/src/main/java/com/engaze/date/EngazeFirebaseMessagingService.java`.
- **Complexity / regression risk.** Medium / medium.
- **Tests.** Relay-only calls, Wi-Fi to cellular handoff, ICE endpoint failure, Android cold/background start, expired and cancelled calls, token refresh and logout.

## Optional improvement

### ARCH-015 · Low · Give frontend socket subscriptions an explicit owner

- **Evidence and root cause.** `frontend/src/contexts/DirectCallContext.jsx:676–684,730–811,1029–1040` owns the global socket plus badge/account listeners. `frontend/src/pages/chat.jsx:285–294,577` and `frontend/src/pages/randomVideo.jsx:657–665` own their page connections. `frontend/src/App.js:233–252` supplies a composition boundary.
- **Impact.** Parallel sockets add leases and can complicate routing and reconnection. Separate lifecycles can still be intentional.
- **Fix.** After ARCH-003, consider an authenticated socket provider with explicit feature subscriptions. Keep room and WebRTC lifecycles at their feature boundary.
- **Alternative.** Preserve independent sockets and standardize connection settings and listener cleanup. This saves migration work and retains extra connections.
- **Files.** `frontend/src/App.js`, `frontend/src/contexts/DirectCallContext.jsx`, `frontend/src/pages/chat.jsx`, `frontend/src/pages/randomVideo.jsx`, proposed `frontend/src/contexts/SocketContext.jsx`.
- **Complexity / regression risk.** Medium / medium.
- **Tests.** Navigate between features during calls, verify subscription uniqueness and cleanup, rotate auth, and verify badge updates, chat catch-up, random queue exit and Android resume.

## Existing strengths to preserve

- The combined server has a clear entry point and requires Mongo before opening its listener. Shutdown explicitly drains HTTP and socket traffic and closes shared clients (`backend/src/app.js:554–585,618–784`). The worker can scale separately when needed. [BullMQ graceful shutdown](https://docs.bullmq.io/guide/workers/graceful-shutdown)
- Redis matchmaking uses atomic reservation and consent/media transitions. Presence uses renewable leases (`backend/src/services/randomMatchmakingRedis.service.js:103–258`, `backend/src/services/presence.service.js:148–188`).
- Canonical match/conversation creation handles duplicate-key races (`backend/src/services/matching.service.js:17–75`). Chat has retry identifiers, storage indexes, DTOs and history recovery.
- Authenticated ICE retrieval, direct media, storage adapters and an optional deletion worker give the code usable boundaries without a framework change.

## Prioritized implementation sequence

| Priority | Changes | Exit criteria |
| --- | --- | --- |
| P0 | ARCH-001 and ARCH-003. Enforce membership and socket ownership. Document the single-replica boundary from ARCH-002. | Call isolation, unrelated disconnect and native acceptance checks pass. |
| P1 | ARCH-004 and ARCH-005. Unify chat writes and repair storage key lookup and retry intent. | Faults and mixed-transport retries converge. Legacy media remains usable and cleanup is recoverable. |
| P1 before replica expansion | ARCH-002 and ARCH-012. Implement shared call state and verify proxy and Redis recovery. | Two-node calling, rolling restart and transport matrix pass. |
| P2 | ARCH-006, ARCH-007, ARCH-009 and ARCH-014. Coordinate migrations and verify health, config and mobile/media behavior. | Staging passes dependency loss, migration restart and mobile network scenarios. |
| P3 | ARCH-008, ARCH-010, ARCH-011 and ARCH-013. Consider optional ARCH-015 when lifecycle contracts are stable. | Module cycles and stale docs are addressed. Any performance refactor has measurement and test coverage. |

The quickest improvements are the local call membership check, signaling-socket disconnect check, JWT config timing and corrections to media and scaling documentation. Each finding lists specific existing files and identifies proposed new files where applicable.

## Audit limitations

This is a static assessment. I did not run application tests, builds, load tests or deployment probes. I did not use production credentials or runtime data. The test lists are future acceptance criteria. Live proxy configuration, replica assignments, Mongo topology and indexes, Redis persistence/eviction, bucket policies, Firebase delivery, TURN capacity and Android behavior require staging or authorized operational evidence. The dependency graph covers literal relative imports in JavaScript application source. External consumers and dynamically constructed imports may sit outside it.
