# Engaze.date · Master Audit 5/5

4 December 2026

## Closure decision

**Close the in-scope application remediation conditionally. Keep production release sign-off pending.** Cloud upload authorization now writes only to a staging key. The server validates the bytes it reads and publishes those bytes at a separate, conditionally created key. It also limits the public media proxy to the managed photo namespace. Final verification passed **942 tests** (741 backend, 194 frontend and 7 Android JVM), up from the reported 940, with successful frontend and Android debug builds. Live-provider guarantees, a full authenticated browser journey, forced relay, unresolved frontend dependency advisories and physical Android remain release gates. Keep one API replica. The audit used isolated local application resources and queried the public npm advisory registry.

Intake revisions were backend `5155400` and frontend `c9c3a58`, with clean component working trees. The workspace contains two independent Git roots. Reports in `audit-reports/` are outside both. This report consolidates the implementation and evidence in [Architecture 1](01-architecture-audit.md), [Parts G–H](01G-FINAL-COMPLETION-REPORT.md), [Part H](01H-FINAL-PERFORMANCE-OPTIMIZATION-REPORT.md), [Master 1](MASTER-01-BACKEND-AUTH-DATABASE-FINAL.md), [Master 2](MASTER-02-FRONTEND-BUSINESS-LOGIC-FINAL.md), [Master 3](MASTER-03-REALTIME-WEBRTC-REDIS-FINAL.md) and [Master 4](MASTER-04-ANDROID-STORAGE-FIREBASE-SECURITY-FINAL.md).

## Architecture

```mermaid
flowchart LR
    W["React browser"]
    A["Capacitor WebView + Android bridge"]
    V["Vercel SPA and delivery headers"]
    API["Render: one Express + Socket.IO API"]
    M[("MongoDB documents and indexes")]
    R[("Redis: optional features / required when shared modes enabled")]
    B["BullMQ photo cleanup worker"]
    ST[("S3-compatible staging and final objects")]
    CDN["CDN/public delivery or API-signed GET"]
    F["Firebase Cloud Messaging"]
    G["Google identity"]
    P["Other WebRTC peer"]
    T["STUN candidate discovery / TURN relay"]
    V --> W
    W <-->|"HTTPS JWT + Socket.IO"| API
    A <-->|"HTTPS JWT + Socket.IO"| API
    API --> G
    API --> M
    API <--> R
    R <--> B
    B --> M
    B --> ST
    API -->|"Validation, final write, signing, sweep"| ST
    W -->|"Staging PUT"| ST
    A -->|"Staging PUT"| ST
    ST --> CDN
    CDN --> W
    CDN --> A
    API --> F --> A
    W <-->|"Peer media"| P
    A <-->|"Peer media"| P
    W <--> T <--> P
    A <--> T
```

JWT REST handles identity, eligibility, discovery, relationships, profile, conversations, notifications, call history and moderation. Domain services centralize chat authorization and persistence, unread queries, safety enforcement and photo cleanup. Live direct call authorization binds a participant to a signaling socket and process-local reservations. MongoDB retains durable records. Redis supports selected presence, matchmaking, limiting, adapter and queue modes. SDP and ICE travel on the signaling plane, with media through the selected WebRTC path. Android delivers FCM call intents to the authenticated web layer. See the [canonical architecture](../backend/CORE_SYSTEM_ARCHITECTURE.md) and [deployment runbook](../backend/RENDER_DEPLOYMENT_RUNBOOK.md).

## Consolidated findings

The count represents distinct confirmed application and documentation defects. It counts the confirmed components of mixed G findings once, maps ARCH-013 and ARCH-015 to the measured Part H descendants, treats G-01 and G-04 as the existing replica and proxy limitations, and counts MA4-06 once across Masters 4 and 5. Architecture limits, dependency advisories, qualifications, product decisions and deferred optimization candidates are excluded. For G rows whose source did not assign a defect severity, closure classification uses High for command/notification authorization and Medium for restart/media recovery. The resulting ledger is **39 confirmed defects · 0 Critical · 18 High · 18 Medium · 3 Low**, with dependency advisories counted separately below.

`I` = **FIXED AND INTEGRATION VERIFIED** (the row states the integration boundary). `R` = **FIXED AND REGRESSION TESTED**. `PR` = **PARTIALLY RESOLVED**. `E` = **ENVIRONMENT BLOCKED**. `D` = **PHYSICAL TESTING REQUIRED**. `P` = **PRODUCT DECISION REQUIRED**. `F` = **INTENTIONALLY DEFERRED**. `O` = **OPEN DEFECT**. Rows with remaining work reference the gate register.

| Finding | Severity | State | Before → after and evidence |
|---|---|---|---|
| ARCH-001 | High | I | Unrelated sockets could enter call rooms → live-session, role, state and socket checks gate membership, tested through loopback Socket.IO. |
| ARCH-002 / G-01 | High if topology changes | F | Reservations and timers remain process-local. Keep one API replica. Gate 8. |
| ARCH-003 | High | I | Disconnecting an unrelated socket could end a call → only the bound owner can trigger disconnect finalization, exercised with multiple loopback sockets. |
| ARCH-004 | High | R | Split REST/socket persistence and stale previews → shared sends, idempotent repair, monotonic summaries and dispatch after persistence. Gate 1. |
| ARCH-005 | High | R | URI/key mismatch and lost retries → canonical owned keys, atomic cleanup intent, reference/tombstone guard, bounded API sweeps and BullMQ retry. Gates 1–3. |
| ARCH-006 | Medium | R | Backfill ran at API startup → explicit bounded, conditional migration. Gate 1. |
| ARCH-007 | Medium | R | One ambiguous health contract → liveness, readiness and worker observation, with required-dependency failure and graceful drain. Gates 1–2 and 6. |
| ARCH-008 | Medium | R | Transport cycles → shared chat services and explicit composition. Final static graph detects no cycles. |
| ARCH-009 | Medium | R | Import-time dotenv/default discrepancy → validated JWT expiry at signing and startup, with isolated subprocess fixtures. |
| ARCH-010 | Low | R | Stale scalability/media claims → canonical architecture and operational runbook. |
| ARCH-011 | Low | R | Stale entry points and inactive telemetry → maintained npm commands and removal of unreferenced modules where verified. Legacy database shapes retained. |
| ARCH-012 / G-04 | High if topology changes | E | Adapter fanout leaves polling affinity and recovery dependent on infrastructure. Gates 2, 6 and 8. |
| ARCH-013 | Medium potential | PR | Part H reduced serializer work, while several query costs still need live plans. Gates 1 and 9. |
| ARCH-014 | Medium potential | PR | G mitigates local lifecycle and delivery logic. TURN, changing networks and mobile delivery remain Gates 4–5. |
| ARCH-015 | Low improvement | F | Feature-specific sockets retain ownership. H-02 removed duplicate recovery. Gate 9. |
| G-02 | High | I | Incomplete and uncorrelated command feedback → bounded ACKs, duplicate semantics, stale-terminal rejection, media cleanup and neutral completion, exercised on loopback. |
| G-03 | Medium | R | Incomplete shutdown/history drain → restart event, socket handling and bounded history finalization. Gate 7. |
| G-05 | Medium | R | SDP could imply connected; recovery unbounded or absent → selected transport connectivity, sequenced candidates and bounded caller ICE restart. Chrome same-host media and restart passed. Gate 4. |
| G-06 | High | R | FCM could outlive ringing; actions lacked scope → server deadline, remaining TTL, per-call cancellation and authenticated cold-start preflight. Gate 5. |
| PGF-01 | High | R | Media permission could stall acceptance past expiry → ringing watchdog and stale media disposal. Gate 5. |
| PGF-02 | High | I | Direct call could remain after a persisted block/unmatch → pair-specific server termination and cooperative peer cleanup. Gate 7. |
| PGF-03 | Low | R | Recovery/deadline contracts missing from runbook → documented operation and mixed-version sequencing. |
| H-01 | Medium | R | Likes You serialized every eligible candidate → only the requested page is serialized. |
| H-02 | Medium | R | Reconnect handlers duplicated join, read and recovery → feature namespace connect owns restoration. |
| H-03 | Medium potential | E | Unread fanout needs a real plan and representative histories. Gates 1 and 9. |
| H-04 | Medium potential | E | History exclusion and increasing offsets could grow query work. Gates 1 and 9. |
| H-05 / H-06 / H-07 / H-08 | Medium potential | F | History/index changes, socket consolidation, render tuning and media tuning lack qualifying measurements. Gates 4 and 9. |
| H-09 | Medium potential | E | Queue retention, sweep/provider activity and push costs require isolated telemetry. Gates 2, 3 and 9. |
| MA1-01 | High | I | Verified JWT could admit a missing or unreadable account → socket handshake fails closed, with loopback fixtures. |
| MA1-02 | Medium | R | Malformed auth values reached downstream code → input validation, generic passwordless login handling and new-password byte cap. |
| MA1-03 | Medium | R | Token deletion filtered only by token → user action requires current owner. Gate 5 for real reassignment. |
| MA1-04 | High | R | Staff reinstatement skipped role hierarchy → staff reinstatement is admin-only. |
| MA2-01 | High | R | Expired suspension write could clear newer enforcement → match the exact observed state and re-read on a lost update. Gate 1. |
| MA2-02 | High | R | Previous-account responses or logout could leak state → originating session guards, account reset and bearer-scoped unregister. |
| MA2-03 | Medium | R | Restricted profiles could appear in discovery/Likes You → current moderation-state filtering before pagination. |
| MA3-01 | High | I | JWT checked only at handshake → expiry required during admission and bounded packet lifetime; loopback observed disconnect. Gate 7 covers revocation policy. |
| MA3-02 | High | R | Two local searches could reserve the same peer → final synchronous reservation recheck. |
| MA3-03 | High | R | Wrong Redis argument contract and stale reverse-pointer cleanup → named params and conditional deletion. Gate 2. |
| MA3-04 | Medium | R | Presence I/O delayed handler binding and call release → handlers bind first, signaling owner releases first. Gate 2. |
| MA3-05 | Medium | R | Identical JWT text could re-admit earlier session responses → request generation guard. |
| MA3-06 | Medium | R | Stale random terminal events and disconnect left media work → call-ID correlation and track/socket teardown. Gate 4 for real random media. |
| MA4-01 | High | R | Successful HEAD could publish unread bytes → require bounded GET and validated nonempty data. Gate 3. |
| MA4-02 | Medium | I | Oversized and over-budget direct signal frames reached transport → shape, byte bound and rate budget verified over loopback. Gate 2 covers real distributed counters. |
| MA4-03 | High | I | Authority could expire during asynchronous socket work → recheck before direct relay and first chat write, loopback with delayed fixtures. Gate 7. |
| MA4-04 | Medium | R | Raw token/credential context in logs and token interpolation → redaction and JSON-safe bridge values. Gate 5 for real devices. |
| MA4-05 | Medium | R | Native handoffs accepted unchecked URLs → HTTPS host/no-userinfo policy and JVM assertions. Gate 5 covers WebView frame origin. |
| MA4-06 / MA5-01 | High | R | The upload remained writable after validation at its published URL → isolated upload key and create-only final key. Gate 3 covers the actual provider and CDN. |
| MA4-07 | Medium | D | Physical lock-screen and account-switch privacy qualification. Gates 5 and 10. |
| MA4-08 | Medium | E | Dependency advisories and deployed trust path need authoritative evidence. Gate 6. |
| MA5-02 | Critical advisory severity | R | The backend lockfile pinned affected versions in the Mongoose, Express/proxy and Socket.IO dependency paths. The compatible refresh removes Critical and High entries from the npm report. Gate 6 covers the deployment path. |
| MA5-03 | Critical advisory severity | O | The compatible frontend resolution still leaves a Critical development-server dependency and High entries, including the shipped router. Gate 6 distinguishes runtime from tooling exposure. |
| MA5-04 | Medium | I | The anonymous media route previously delegated any decoded key to the cloud adapter. It now returns 404 for nonmanaged and staging keys before contacting storage. The local HTTP route test preserves signed redirects for legacy managed photos. Gate 3 covers bucket/CDN policy. |

## MA5-01 · verified root cause and remediation

Before this change, cloud authorization signed a direct PUT for the same key that confirmation later stored as the profile image. Bounding GET and stripping metadata validated a snapshot. The still-valid PUT remained a separate client write capability for the published key. AWS documents that presigned URLs can be reused during their lifetime and that PUT replaces an existing object when the request is unconditional. [AWS presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html)

The API now signs the staging key and returns the deterministic delivery URL separately. It reads at most the existing cap, validates the staged snapshot, and signs `If-None-Match: *` with the hash of the exact validated and sanitized buffer when writing the final key. When the outcome is ambiguous or another confirmation won the write, the API compares the existing bounded read to that same buffer. It returns a retryable 503 on a mismatch and only updates MongoDB after a successful write or a byte match. Repeated confirmation of an attached key returns the existing URL. MongoDB guards token expiry and staging/final cleanup tombstones at the write. Different snapshots competing for one final key cannot overwrite it on a conforming provider. Existing URL shape and signed-token checks are preserved, including confirmation of authorized legacy in-flight uploads. Existing references remain readable. AWS S3 and R2 document atomic conditional writes. [AWS conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) · [R2 S3 API compatibility](https://developers.cloudflare.com/r2/api/s3/api/)

The isolated Map-backed HTTP fixture checks the signed upload key, signed create-only header, sanitized bytes, ambiguous response recovery, retry, and durable staging intent. A subsequent staging write leaves finalized data unchanged. Existing tests cover owner checks, unsupported content, bytes unavailable after HEAD, bounded reads, delayed cleanup, active references and failed profile writes. This fixture simulates provider semantics. Conditional final PUT adds one write for each completion and a read only when the outcome needs verification. It avoids copying a mutable source after validation. The API proxy refuses staging reads. Direct public bucket or CDN reads depend on policy outside this application. A process interruption before profile commit can leave an unreferenced final object; uploads never confirmed can also leave staging data. This review made no lifecycle changes or object deletions.

For MA5-04, `serveMedia` accepted any decoded key before probing and signing via the storage adapter. The route now checks the canonical managed key shape before performing I/O. Where IAM already fences the bucket credentials to the photo prefix, that boundary complements the route check. Existing managed URLs retain their redirect behavior. [Cloud confirmation](../backend/src/services/storage.service.js#L702) · [Media route](../backend/src/controllers/photoUpload.controller.js#L193) · [HTTP fixture](../backend/tests/photo.upload.test.js#L852)

## Dependency advisory closure

Initial public registry queries failed in the sandbox. The approved registry retry returned advisory data. The table counts packages reported by npm, which may include transitive effects and multiple advisories per package. These counts are separate from the 39 deduplicated application and documentation defects. No exploit testing occurred.

| npm audit scope | Intake | Compatible resolution |
|---|---|---|
| Backend `--omit=dev` | 23 packages · 4 Critical, 8 High, 8 Moderate, 3 Low | 6 Moderate · 0 Critical and 0 High |
| Frontend `--omit=dev` | 80 packages · 5 Critical, 42 High, 19 Moderate, 14 Low | 39 packages · 1 Critical, 20 High, 9 Moderate, 9 Low |

Generated the compatible resolution in temporary package copies with `npm audit fix --package-lock-only --ignore-scripts --omit=dev`, without `--force`. Tested clean installs in those copies with `npm ci --no-fund --no-audit`. The backend resolution updated Express 4.18.2 → 4.22.3, Mongoose 8.0.3 → 8.24.12 and Socket.IO 4.7.3 → 4.8.4 within their declared ranges, plus affected transitives. Mongoose 8.24.12 reports a duplicate single-field index declaration in `src/models/block.model.js`. Compare physical indexes in the live MongoDB gate before changing index setup. [Mongoose advisory](https://github.com/advisories/GHSA-25v4-hrwm-qj9f) · [Proxy advisory](https://github.com/advisories/GHSA-jqcg-44mw-7w3h) · [Engine.IO advisory](https://github.com/advisories/GHSA-v775-f652-7rv6)

The frontend compatible resolution advances Axios 1.6.5 → 1.22.0, React Router DOM 6.21.1 → 6.30.6 and affected transitives. CRA 5.0.1 is declared as a dependency, so `--omit=dev` includes the CRA toolchain and its dev server even in an audit of the static SPA. The remaining `websocket-driver` Critical entry comes through the CRA toolchain. Keep the CRA development server local and publish only compiled static files. This contains that server exposure for the intended deployment while the build/CI supply chain still requires qualification. React Router ships in the SPA and still has High advisories on this major. The registry recommends a major upgrade for it and a breaking change for CRA. Keep release approval open until a supported router/toolchain remediation or an explicit security disposition is verified. [WebSocket driver advisory](https://github.com/advisories/GHSA-j7r2-xppq-m353) · [React Router advisory](https://github.com/advisories/GHSA-x8j4-g9rr-8j87)

## Verification and measurements

| Surface | Executed result and boundary |
|---|---|
| Backend | 741 passed, 216 suites, zero failures, skips or cancellations in the final clean-install run. `node --test --test-concurrency=2 --test-timeout=120000` with explicit discovered test files excluding the two dependency-backed suites below. Synthetic env used loopback Mongo, disabled live Redis/BullMQ, mocked storage and simulated Firebase. An initial upgraded run hit the 40-second suite timeout in the JWT subprocess file under concurrent workloads. The four JWT cases passed on their own and as part of the final run with the larger test-runner budget. Their assertions and subprocess timeout stayed intact. |
| Frontend | `CI=true`, `node node_modules/react-scripts/bin/react-scripts.js test --watch=false --runInBand` → 194 passed in 23 suites with the compatible lockfile installed in isolation. Jest emitted React act warnings in some fixtures. |
| Frontend production build | `npm run build` with the compatible lockfile and a loopback API override → compiled successfully. Main JS 179.63 kB and main CSS 3.08 kB gzip as reported by CRA, compared with 170.48 kB and 3.09 kB on the original graph. The difference is an observed build delta across the refreshed dependency graph. |
| Socket.IO loopback | Included in backend counts. Actual local transport with fixtures for account and persistence, covering auth, deadline, direct ownership, room admission, unrelated disconnect, safety finalization, and in-flight signaling/chat authority. |
| Local Chrome route smoke | Built bundle reached the auth form and redirected a protected route to `/auth`. No live backend or signed-in workflow. |
| Local Chrome WebRTC | Real bidirectional synthetic audio and decoded video, followed by successful ICE restart with offers in rounds 1 and 2. Same host, direct negotiator. |
| Android | Offline Gradle 8.14.3 `:app:compileDebugJavaWithJavac :app:testDebugUnitTest :app:assembleDebug` succeeded. 7 JVM tests passed. The isolated project used a synthetic Firebase config and the current loopback web build. `apksigner verify --verbose` reported one signer and APK Signature Scheme v2 verification. |
| Android dependency inventory | Offline `:app:dependencies --configuration releaseRuntimeClasspath` succeeded. The graph includes Firebase Messaging 24.1.0 and AndroidX WebKit 1.14.0. Resolving the graph does not verify Android advisories or validate release signing. |
| Static graph | 69 backend runtime files / 215 local static edges and 35 frontend runtime files / 82 static edges plus 16 literal dynamic imports. Zero detected cycles. This follows local source imports, including test exclusions and no inference about reflective dependency loading. |
| Docker | Both `docker compose --env-file NUL -f backend/docker-compose.dev.yml config --quiet` and the Redis integration Compose equivalent exited 0 under synthetic settings. Client present. Engine could not open `//./pipe/docker_engine` with “The system cannot find the file specified.” |
| Entrypoints | `npm start` with unreachable loopback MongoDB exited 1 before serving. `npm run worker` with enabled worker flags and unreachable loopback dependencies exited 1. Startup, readiness and shutdown success paths are covered by fixtures. Dependency-backed startup remains unverified. |
| Storage fixture | `node --test tests/s3.storage.test.js` → 49 passed after extending the conflict case to verify the winning bytes and the unchanged profile after a different snapshot loses. |
| Full live authenticated browser journey | Blocked by missing isolated services. Component/backend coverage spans registration, Google auth fixtures, username and profile, discovery/swipe, matches, chat/unread/delete/clear, calls and matchmaking, notifications, safety and account switching. These component checks do not establish that the complete 14-step journey works across devices and real providers. |

**Android debug artifact:** `C:\Users\hi\AppData\Local\Temp\engaze-master05-patched-android-e2205023-b69c-494c-8429-50686f1b5cae\android\app\build\outputs\apk\debug\app-debug.apk`. SHA-256 `a9aad92a1b76671ff9eb70fd0253a0858f9f7b379e3ae8e649ee0950c78b98dd`. This isolated APK uses debug signing and synthetic endpoints.

Part H measured 2,000 → 20 serializations for a 20-item page with synthetic histories and one recovery sequence per tested chat reconnect. Final loopback Likes You replay kept 20 serializations per HTTP request, with mocked models. At concurrency 1/4/8, 64 requests per run recorded p95 11.19/24.29/53.82 ms, 144.4/243.1/264.3 requests/s, zero errors. The bounded replay ran alongside local checks. No capacity or cost inference follows. Database execution plans, Redis operations, provider/worker throughput, real client connections and WAN performance were not measurable in this environment.

The concurrent soak completed four groups of 256 localhost HTTP requests, eight at a time, with zero errors. It observed p95 49.14–62.16 ms, 171.3–203.0 requests/s, 109–132 MiB resident memory, and 38.5–53.84 ms event-loop p95 under this test workload. Model calls were mocked. These timings are local observations from the original installed graph and include host contention.

## Release gate register

| Gate / classification | Severity, impact and evidence | Workaround and next action |
|---|---|---|
| **1 · E · Live MongoDB and journey** | High. `tests/username.management.test.js` was excluded. Conditional Mongoose saves, unique indexes, duplicate-key retries, unread pipelines, partial relationship/moderation writes and readiness recovery need actual DB verification. See `src/config/database.js`, `scripts/backfillUsernames.js`, `scripts/migrateIndexes.js`, `src/services/chatSend.service.js`, `src/services/safetyEnforcement.service.js` and Master 1. | Keep release gated. Provision a disposable MongoDB instance, set explicit isolated `MONGO_URI`, verify indexes and run the username suite. Test migration restart and concurrent edits, readiness transitions, then run chat/match/block/unmatch interleavings and the full authenticated browser journey with test accounts. Restore a synthetic backup and rerun invariants. |
| **2 · E · Live Redis/BullMQ and worker** | High where required. `tests/bullmq.real.redis.integration.test.js` was excluded. No local listener. `src/config/redis.js`, `src/services/randomMatchmakingRedis.service.js`, `src/workers/index.js` and `/api/v1/health/worker` describe distinct gates. Mocked retries and worker counts do not establish job consumption. | Keep one replica and use only supported fallbacks where Redis is optional. Start `docker compose -f docker-compose.test-redis.yml up -d` with a live local engine. Run `npm run test:redis-integration` with `RUN_REDIS_INTEGRATION_TESTS=1` and a loopback `TEST_REDIS_URL`. Observe lease heartbeats, atomic reservations, scope of rate limits, retry and actual worker progress across network loss and shutdown. |
| **3 · E · Provider, staging visibility and reclamation** | High release qualification. `storage.service.js` signs a separate PUT and conditional finalization. `photoUpload.controller.js` protects the proxy. Public/CDN paths can bypass it if misconfigured. Staging without confirmation, or finalization followed by a failed profile commit, may lack a cleanup row. | Keep photo upload rollout gated. In a scratch bucket qualify staging PUT-only capability, conditional conflicts, ambiguous responses, byte equality, CDN/private delivery, concurrent writes, guarded cleanup, and provider-specific CORS/signing. Require anonymous staging denial and approve a scoped retention procedure. Never apply a blanket `profile-photos/` expiry. |
| **4 · E · Forced TURN and WAN** | High for calling qualification. `src/controllers/webrtc.controller.js` issues temporary ICE configuration. `frontend/src/utils/directCallNegotiation.js` bounds recovery. The same-host trial did not force relay or drive the random page. | Qualify isolated coturn with forced `relay`, UDP/TCP/TLS, two authenticated peers, both call modes, credential expiration and renewal, Wi-Fi/cellular changes, exhausted retries and camera/mic release. Use the existing retry bounds while qualifying. |
| **5 · D · Android / Firebase / WebView** | High. `MainActivity.java`, `EngazeFirebaseMessagingService.java`, `CallActionReceiver.java` and `DirectCallContext.jsx` coordinate deadline, one-shot actions and auth. Debug/JVM evidence cannot establish OS delivery or runtime origin containment. | Use a test-only Firebase project and physical endpoints. Run the device checklist below. Keep Android release gated and never instruct users to install the synthetic APK. |
| **6 · O / E · Dependency and ingress security** | Critical tooling and High frontend package findings remain in the compatible resolution. Deployment-chain and Android advisory evidence remains incomplete. `backend/src/app.js`, CORS config, `frontend/vercel.json`, manifests and Gradle config provide static evidence. The scoped secret-pattern scan found filename hits in fixtures/docs and the tracked Firebase client descriptor. | Keep CRA dev tooling off public ingress. Qualify the supported router and build-tool upgrades, Android dependency advisories, and the shipped bundle. Verify TLS, polling/upgrade, CORS, headers, forwarding trust, rate limits, credential inventory and release signing on the isolated ingress. Confirm Firebase restrictions without logging values. |
| **7 · PR / P · Authorization and state across time** | Medium. `socketManager.js`, `chatSend.service.js` and safety/moderation services cover the tested boundaries, with no atomic cancellation of a DB write already issued, distributed immediate JWT revocation, transaction across relationship documents, or remote control of a modified WebRTC peer. A hard process stop can lose local call history transitions. | Keep bounded token lifetime, authoritative recipient checks, and cooperative teardown. Define session revocation, logout, existing-device and dependency-failure requirements. Verify actual MongoDB restart/concurrency and partial order recovery before designing new state mechanisms. |
| **8 · F · Multi-replica ownership and proxy** | High if enabled. Direct calls depend on the local session and ringing timer map in `socketManager.js`, even when adapter Pub/Sub spans nodes. Polling depends on routing. | Enforce exactly one API replica. Revisit distributed reservations only if qualified availability or throughput requirements justify them, and verify proxy affinity and two-replica failure isolation before changing scale. |
| **9 · E / F · Data growth and performance** | Medium potential. Chat unread fanout, discovery histories and exact totals in controllers, and provider job/push counters still lack live measurements. | Retain measured Part H changes. Collect explain plans and bounded latency/loop/CPU/memory metrics with representative synthetic histories before changing indexes, pagination, socket ownership, encoding or worker settings. |
| **10 · P · Privacy and lifecycle policy** | Medium. Profile photo delivery persists by URL subject to underlying access policy. Native push may display account names, photos or text. Token reassignment is supported for account switching. Retention, account recovery and erasure policy remain unspecified across MongoDB, bucket/CDN and tokens. | Decide viewer-scoped photo access after block/unmatch, lock-screen redaction defaults, multi-device token reassignment/revocation, and backup/retention/erasure requirements. Compare stronger controls against delivery latency, recovery effort and legacy URL compatibility, then qualify them with isolated accounts. |

## Deployment and physical-device checklist

- [ ] Qualify gates 1–7 on a test-only stack. Capture good and degraded `/livez`, `/readyz` and worker observations. Liveness reports the process, readiness includes live MongoDB and any enabled mandatory Redis mode, and worker availability requires separate progress evidence. Verify recovery as well as shutdown.
- [ ] Back up MongoDB and verify restore on a sample. Run explicit username migration for applicable legacy records before API rollout and verify indexes. Use matching API/worker storage, database and queue namespace. Enable only agreed feature flags. Stop legacy unguarded cleanup processors.
- [ ] Use API-first compatible rollout for Web and Android, and one API instance. Verify backup/restore, release signing, S3 private/staging restrictions and disposition of abandoned objects before opening photo uploads. Rehearse rollback and observe drain, call history finalization and worker lag.
- [ ] On physical Android devices, run foreground/background/locked/cold-start audio and video; camera/mic grant and denial; expiry and click races; delayed and duplicate push; old cancellation versus a new call; caller cancel; multi-device answer; stale token/account switch; app signal loss; Wi-Fi/cellular relay and track cleanup.
- [ ] Check WebView app origin and native bridge exposure during top-level, frame, redirect, popup and external navigation. Verify TLS, permission prompts, display privacy and lock-screen behavior with agreed policy. Confirm notification acceptance is authenticated and native Dismiss remains local.
- [ ] Obtain operator approval for gate evidence and product sign-off on the decisions. Keep the conditional code closure distinct from release approval.

## Exact changes and rollback

| File | This batch |
|---|---|
| `backend/src/services/storage.service.js` | Stage cloud PUTs, derive and conditionally write final keys, compare ambiguous writes and preserve legacy and repeat confirmations. |
| `backend/src/services/photoCleanup.service.js` | Record staging intent with the profile write and preserve expiry and tombstone guards. |
| `backend/src/controllers/photoUpload.controller.js` | Reject staging and nonmanaged keys before delegating to the media adapter. |
| `backend/tests/s3.storage.test.js` | Update cloud fixtures and verify isolation, replay, exact bytes, cleanup intent and lost acknowledgement. |
| `backend/tests/photo.upload.test.js` | Verify staging and namespace denials before storage access and preserve a legacy media redirect. |
| `backend/package-lock.json` | Compatible dependency refresh, with no manifest or direct dependency range changes. |
| `frontend/package-lock.json` | Compatible dependency refresh, with no manifest or direct dependency range changes. |
| `backend/CORE_SYSTEM_ARCHITECTURE.md` | Canonical staged-media, ownership, monitoring and recovery contracts. |
| `backend/RENDER_DEPLOYMENT_RUNBOOK.md` | Provider release gates, historical-probe scope, optional-feature and staged-upload rollback. |
| `backend/docs/PHOTO_STORAGE_SETUP.md` | Updated namespace, bounded validation, conditional finalization and asynchronous cleanup instructions. |
| `audit-reports/MASTER-05-FINAL-PROJECT-AUDIT-AND-CLOSURE.md` | Consolidated audit and closure outside component Git roots. |

Backend diff: 9 tracked files, 614 insertions and 371 deletions. Frontend diff: 1 tracked file, 1,672 insertions and 976 deletions. Most churn is lockfile resolution. `git diff --check` passed in both roots and `node --check` passed on all changed JavaScript files. Both working-tree lockfiles match the isolated audited copies byte for byte. No commits, pushes, migrations or deployments were made.

Checkout-local storage rollback can apply the inverse of the Master 5 storage, test and documentation diffs against backend intake `5155400`. Keep the security lockfile updates unless independently rolling them back for compatibility, since restoring either intake lockfile reopens its advisory set. Preserve previous fixes and user edits, and leave the report as historical evidence. If the storage change reaches a provider environment, prefer a forward correction. If binary rollback is unavoidable, disable issuance and confirmation at ingress, drain outstanding credentials for their full lifetime, preserve existing final URL capabilities and keep guarded cleanup. Rehearse that an old binary cannot receive a staging authorization and that no active references are removed. Avoid destructive rollback of MongoDB, bucket and migration data.

Future maintenance should start with repeatable isolated Mongo/Redis/S3/TURN integration and device qualification, then address measured query costs and product-policy decisions. Keep existing health contracts, guarded storage cleanup, authenticated participant ownership and cross-transport chat idempotency as regression gates.
