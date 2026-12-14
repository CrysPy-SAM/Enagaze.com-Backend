# Master Audit 4/5 — Android, storage, Firebase, privacy and application security

## Executive summary

Master Audit 4 closes a fail-open photo confirmation path, limits direct-call signaling, rechecks socket authority at delayed write and relay boundaries, and hardens native browser handoffs and FCM logging. It preserves one API replica, the established upload and delivery contracts, durable photo cleanup, native ringing deadlines, and peer ownership.

The backend and frontend were clean at `6280711` and `fff5ea7`. The review used source, mocked adapters, loopback Socket.IO, synthetic Chromium media and isolated Android build inputs. Actual cloud storage, live device notifications, and deployment controls require qualification. No production endpoint or account was used.

[Master Audit 1](MASTER-01-BACKEND-AUTH-DATABASE-FINAL.md) · [Master Audit 2](MASTER-02-FRONTEND-BUSINESS-LOGIC-FINAL.md) · [Master Audit 3](MASTER-03-REALTIME-WEBRTC-REDIS-FINAL.md) · [Part G closure](01G-FINAL-COMPLETION-REPORT.md)

## Security findings matrix

| ID | Severity and status | Evidence, before and after |
| --- | --- | --- |
| MA4-01 | High · Fixed | `backend/src/services/storage.service.js:440–489,755–789`. Previously HEAD success could be followed by a missing or failing byte read and still result in profile publication. Confirmation now requires a readable, validated nonempty buffer. A temporary failure returns 503 without changing the profile. Production S3 streams are bounded by the lesser of the signed limit and the configured photo cap and cancelled on overflow. Invalid or oversized objects use the existing durable rejection path. Regression fixtures cover transient GET failure, retry and cancellation. |
| MA4-02 | Medium · Fixed | `backend/src/controllers/socketManager.js:1381–1421`, `backend/src/utils/socketValidator.js:43–74`. Direct-call owners could relay arbitrary payloads up to the transport ceiling and repeatedly trigger match queries. A 64 KiB UTF-8 ceiling and a shape check now cover offer, answer, candidate and restart request. Optional rounds support legacy initial SDP and ICE. A per-socket budget of 200 signals per 10 seconds accommodates ICE bursts and uses existing rate-limit infrastructure. Redis-enabled buckets fail closed and are included in disconnect cleanup. |
| MA4-03 | High · Fixed for the tested paths | `backend/src/controllers/socketManager.js:307,538–549,1398–1421`, `backend/src/services/chatSend.service.js:54–85`. Admission expiry previously did not protect delayed handlers. Direct signaling rechecks the originating connection, expiry and call identity after asynchronous work. Socket chat now checks current account status at lookup and elapsed socket authority immediately before the first write. Loopback tests suspend the async work and verify that an expired session neither forwards the signal nor persists the chat message. An already issued database operation is outside this guard. |
| MA4-04 | Medium · Fixed | `frontend/android/app/src/main/java/com/engaze/date/EngazeFirebaseMessagingService.java`, `MainActivity.java:280–291` and `backend/src/services/fcm.service.js`. Raw FCM token and message-origin logging were removed. WebView token values now enter JavaScript as a JSON string literal. Provider initialization and dispatch logs omit credential paths, raw exception content and service responses. |
| MA4-05 | Medium · Fixed | `MainActivity.java:47–65,351–365` handed URLs to external intents without a common HTTPS check. `ExternalNavigationPolicy.java` requires HTTPS, a parsed host and no user info before those handoffs. JVM tests cover normal HTTPS and unsupported or ambiguous URI formats. The native update bridge retains its existing release-host and path checks. This policy governs handoff, not every WebView frame origin. |
| MA4-06 | High release gate · Open | Presigned uploads can remain writable during their validity window. Byte inspection verifies the version read. It does not establish immutable publication under a concurrent overwrite. Anonymous profile-image delivery, object staging versus finalized keys, and access after block/unmatch need a documented policy and isolated S3 verification before changing the delivery design. |
| MA4-07 | Medium qualification gap | Real Firebase, Android lock-screen behavior and device account-switch delivery were unavailable. Existing Android messages contain user-facing names, photos or text. Whether lock-screen previews should be redacted requires a product decision and OS/device qualification. |
| MA4-08 | Medium qualification gap | Registry advisory queries were blocked. Proxy trust and security headers depend on the served deployment path. Static code checks can identify controls but cannot qualify the live proxy, WebView origin restrictions or dependency advisories. |

## S3 and media lifecycle

- Upload authorization binds the user, storage key, expiry, MIME and size. Confirmation checks its claim and actual object metadata before byte validation. Server-side signature and dimension checks remain, with metadata stripping on supported formats. Validation is not a full decoder or malware scan.
- Confirmed uploads are attached to the owner through the existing profile mutation path. Indexed cleanup intent follows the same document mutation. The cleanup worker validates ownership and current references before deletion, and the API sweep can retry failed or undispatched intents.
- Public/CDN delivery and encoded back-end media URLs retain their current behavior. Private bucket storage does not itself make the application's media path an authenticated viewer boundary. Media delivery, abandoned upload reclamation, historical orphan recovery and immutable publication remain separate decisions. No bucket configuration, deletion policy or live object was changed. [AWS presigned URL behavior](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html)

## Firebase and Android

- Server producers derive recipients from their corresponding business operations. User-triggered token removal is owner-scoped. Invalid-token cleanup remains server-driven. Reassignment supports account switching but assumes token possession. Audit delivery races with two test accounts and isolated devices before changing reassignment semantics.
- Native call alerts use the server's 35-second deadline and remaining TTL. Notifications, one-shot actions and cancellation are call-specific. Expired or replaced actions are screened locally. Modern cold-start acceptance checks the authenticated server session and signaling owner before media. Native dismissal and authoritative rejection remain distinct.
- Reviewed MainActivity, messaging service, deadline/state classes, call receiver, Capacitor settings, manifest and build configuration. MainActivity exposes the launcher, while the notification receiver, FCM service and file-provider are non-exported. Android uses the HTTPS Capacitor origin with cleartext disabled in its config. Native handoffs now check URI structure. The JavaScript bridge remains installed in the app WebView, so runtime frame and navigation trust, popup channels, permissions, redirects and TLS behavior still require device qualification. [Android native bridge guidance](https://developer.android.com/privacy-and-security/risks/insecure-webview-native-bridges)
- Tracked filenames and common secret signatures were checked without printing matched values. The candidates included Firebase client configuration, examples and credential-shaped fixtures. This did not verify Git history or external secret stores. The APK used synthetic Firebase configuration and isolated build credentials.

## Application security, privacy and abuse prevention

- REST JWT validation, role hierarchy, route-specific rate limits, declared proxy trust and configured CORS were followed from prior audits. Backend membership and ownership remain the authorization boundary even when the UI hides actions. Reviewed allowlisted profile updates and DTOs. No live header, TLS or trusted-forwarding assessment was performed. [OWASP Top 10](https://owasp.org/www-project-top-ten/)
- Block, report, moderation, age eligibility, consent and relationship cleanup were traced across client, backend and state stores. Existing tests cover negative authorization and established direct-call termination. MongoDB multi-document interleavings and immediate revocation for out-of-band identity changes remain unverified. The new in-flight guards do not implement a distributed revocation or transaction protocol.
- User and account discovery still follow current public/authorized visibility rules. Product decisions remain open for access to profile photos after blocking, private notification previews, retention and data-erasure workflows. No new retention period or account deletion policy was introduced.

## Validation

| Check | Actual result |
| --- | --- |
| Backend | 739 passed across 216 suites, zero failed, cancelled or skipped in the final full run, including direct-signal Redis bucket cleanup. Node test used concurrency two and a 40-second timeout. The focused rate-limit rerun also passed all 21 cases. |
| Frontend Jest | 194 passed across 23 Jest suites, zero failed or skipped. Ran react-scripts test with CI enabled, --watch=false and --runInBand. |
| Frontend build | Production build compiled with an isolated loopback API URL. |
| Chromium WebRTC | Same-host synthetic audio and video flowed both ways. A real ICE restart used rounds 1 and 2 with 14 candidates. The harness exercises peer negotiation, while backend loopback tests exercise the updated signaling envelope. |
| Android | Seven JVM tests passed in three suites, zero failures, errors or skips. Offline Gradle tasks :app:compileDebugJavaWithJavac, :app:testDebugUnitTest and :app:assembleDebug passed. apksigner verified the v2 debug signature. No device install or live FCM dispatch. |
| Security advisories | Both npm runtime audit requests failed to reach the npm bulk advisory endpoint. No coverage inferred. |
| Syntax, dependencies, Git | Changed backend JavaScript parsed with Node. Static dependency scan found zero cycles across 69 backend and 35 frontend modules. Both Git diff checks passed. |

Isolated debug APK: `C:\Users\hi\AppData\Local\Temp\engaze-master04-android-3f759d60-e32c-4dda-96b4-d2a94361bb84\android\app\build\outputs\apk\debug\app-debug.apk`. SHA-256: `ABB5F6D80926D3CBAB502E17D422F0C8FDB7617E027C03E8F85B3BBA4F5B3CB3`.

Docker Engine could not open its Windows daemon pipe. Loopback probes found no available MongoDB, Redis, S3-compatible or TURN service. The real MongoDB username and Redis/BullMQ integration files were excluded and were not counted as passing. S3 and FCM regression tests use mock adapters or fixtures. No isolated live Firebase project or physical device was available.

## Files, Git diff and rollback

Backend application files: `src/controllers/socketManager.js`, `src/services/chatSend.service.js`, `src/services/fcm.service.js`, `src/services/rateLimitRedis.service.js`, `src/services/storage.service.js`, `src/utils/socketValidator.js`. Backend tests: `tests/chat.recovery.test.js`, `tests/direct.video.calling.test.js`, `tests/rate.limiting.redis.test.js`, `tests/s3.storage.test.js`. Backend diff is ten files with 235 insertions and 48 deletions.

Android under `frontend/android/app/src`: modified `main/java/com/engaze/date/MainActivity.java` and `EngazeFirebaseMessagingService.java`; added `main/java/com/engaze/date/ExternalNavigationPolicy.java` and `test/java/com/engaze/date/ExternalNavigationPolicyTest.java`. The two tracked Java diffs contain seven insertions and eight deletions, in addition to the two new files. No React source, app dependencies, signing configuration or database migrations changed. The report is outside the two component Git roots.

Reverse only the Master Audit 4 hunks after verifying subsequent edits. Remove the two newly added Java files only if unchanged since this batch. The intake revisions preserve Parts 1A–1H and Master Audits 1–3. There is no database or bucket rollback.

## Release gates and Master Audit 5

Proceed to the isolated Master Audit 5 review. Hold production sign-off on immutable S3 upload/delivery qualification, actual Redis and MongoDB failure/concurrency tests, forced TURN relay, physical Android permissions and FCM tests, dependency advisories and production proxy/header verification.
