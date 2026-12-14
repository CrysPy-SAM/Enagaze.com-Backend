# Part 1G.3 — Android incoming-call notification reliability

Scope: G-06 from [the distributed calling audit](01G-distributed-calling-audit.md). The starting trees were clean at backend `bfed4c5` and frontend `9b53598`, including Parts 1A–1G.2.

## Verified root causes and before/after behavior

| Surface | Before | After |
| --- | --- | --- |
| Server deadline | A 35-second process-local timer and a separate acceptance-age check governed ringing. Socket incoming events omitted the deadline and FCM accepted a hardcoded 45-second Android TTL. | Each call has one `expiresAt` used by the ring handler, authenticated checks and acceptance. Socket and FCM payloads carry the same call ID and deadline. FCM uses remaining time after token lookup and skips calls that have stopped ringing. |
| Android notification identity | FCM and the WebView could both write the same notification slot. Fixed PendingIntent request codes reused action identities. Cancellation and the Decline receiver cleared that slot regardless of call ID. | The FCM service owns native incoming notifications, tagged by call ID. The WebView draws its own incoming call UI and dismisses native alerts by call ID. Per-call intent data and a locally issued action token prevent old or duplicate actions from consuming a newer notification. |
| Delayed messages | Android accepted messages up to 45 seconds after the FCM payload timestamp and did not set a notification timeout. A cancellation received before its incoming push did not stop that push from presenting later. | Android calculates remaining time before building the alert, checks it again after building, and sets a timeout. A persisted latest-deadline record and up to 64 recent dismissals suppress reordered and duplicate pushes. An older cancellation targets only its own tagged notification. |
| Cold start and multiple devices | Native intent acceptance waited for Socket.IO, then acquired media before attempting acceptance. Other callee devices did not receive a dedicated ringing-ended event when one device answered. | Recognized modern native actions wait for an authenticated, bounded ringing check before media or the in-app ring. Final acceptance still rechecks server state and binds one signaling owner. Other callee sockets and device tokens are told to dismiss on first acceptance. |
| Native decline | Android's Decline action only silenced the alert, with no indication of its local scope. | The native action dismisses only that notification on that device. The custom action says Dismiss, and the native notification subtext explains local dismissal for system CallStyle. Authenticated in-app Decline sends the authoritative rejection. |

## Deadline and cancellation policy

- The existing server ringing window is 35 seconds from session creation. Expiry, cancellation, supersession and successful acceptance stop pending pushes when detectable before dispatch. FCM cancellation remains best effort if the incoming push is already in transit.
- On Android, the payload wall-clock comparison is bounded by the remaining budget at send time. After receipt, action checks use Android monotonic elapsed time, including during WebView cold start. The authenticated ringing check returns the server time and deadline. React bounds the displayed time by both remaining estimates and subtracts the check's observed round trip. Socket-only UI uses the server's relative interval and drops a payload sent at or after expiry.
- Native accept and dismiss intents are one-shot and consumed atomically against the most recent call. React suppresses duplicate pending checks and repeated acceptance commands. Terminal events remember their call ID, including when there is no matching UI, so delayed events cannot close a newer call. First acceptance tells other callee sockets to stop ringing while leaving the bound owner's WebRTC negotiation alone.
- API 26 and later use the platform notification timeout. API 24–25 use an in-process fallback that cancels the tagged alert. Open and Accept check the monotonic deadline at execution. Dismiss can still silence the alert locally.

## Backward compatibility

- Existing socket commands and FCM data keys remain compatible. Deadline and server-time fields and the ringing check are additive. Older WebViews on a new API can still send authenticated acceptance.
- The updated native app recognizes older timestamp-only FCM payloads and uses a bounded 35-second fallback. That fallback uses the existing acceptance route without requiring the new ringing check. Older native intents delivered by an older installed app retain the legacy authenticated acceptance path. With a new native install, pre-update PendingIntents lack the new local action identity and are ignored.
- Existing notification permissions and manifest registrations remain in place. Incoming OS alerts use FCM, while foreground React uses authenticated sockets. A missed FCM delivery can still leave a connected WebView able to display an in-app ring, but the removed duplicate bridge no longer posts a second OS notification.

## Exact changes and Git diff

| Path | Change |
| --- | --- |
| `backend/src/controllers/socketManager.js` | Authoritative deadline, authenticated ringing check, correlated server dismissal on acceptance and decline. |
| `backend/src/services/fcm.service.js` | Deadline-aware TTL computation and correlated cancellation metadata. |
| `backend/tests/direct.video.calling.test.js` | Audio/video, post-cancellation and expired commands, duplicate acceptance, and multiple authenticated devices. |
| `backend/tests/fcm.initialization.test.js` | Remaining TTL, boundary expiry, payload identity and multicast tokens. |
| `frontend/src/contexts/DirectCallContext.jsx` | Cold-start ringing checks, deadline timers, per-call dismissal, duplicate and stale action protection. |
| `frontend/src/components/directVideoCall.test.js` | Legacy and modern cold start, cancellation before media, expired action, duplicate acceptance and older terminal events. |
| `frontend/android/app/src/main/java/com/engaze/date/EngazeFirebaseMessagingService.java` | Deadline-based FCM intake, tagged notifications and per-call PendingIntents. |
| `frontend/android/app/src/main/java/com/engaze/date/MainActivity.java` | Checks current native action before forwarding it to the WebView and exposes elapsed time and correlated dismissal. |
| `frontend/android/app/src/main/java/com/engaze/date/CallActionReceiver.java` | Call-specific, local-only dismissal. |
| `frontend/android/app/src/main/java/com/engaze/date/CallNotificationDeadline.java` | Native deadline parsing and receipt-budget calculation. |
| `frontend/android/app/src/main/java/com/engaze/date/CallNotificationState.java` | Serializes posting, replacement, dismissal and action claiming using private app state. |
| `frontend/android/app/src/test/java/com/engaze/date/CallNotificationDeadlineTest.java` | Four JVM deadline cases. |

Backend: four tracked files modified. Frontend: five tracked files modified and three new Java files. This report is outside the two Git roots.

## Validation

| Check | Actual result |
| --- | --- |
| Backend available regression suite | 720 passed across 215 suites, zero failed. Ran `node --test --test-concurrency=4` over the available test files from `backend/`. |
| Frontend regression suite | 188 passed across 21 suites, zero failed. Ran `node node_modules/react-scripts/bin/react-scripts.js test --watch=false --runInBand` with CI enabled. This includes the Part 1G.2 WebRTC suite. |
| Frontend production build | `npm.cmd run build` succeeded and produced `index.html` in a temporary build directory. |
| Android native Java compilation | JDK 21 `javac` compiled the Android app Java sources against Android SDK 36 and cached Firebase, Capacitor, AndroidX and generated resource jars. This validates source compilation only. |
| Android JVM tests | Four passed via JUnitCore with the existing cached JUnit 4.13.2 and Hamcrest jars. These exercise native deadline arithmetic without Android OS services. |
| Android Gradle build | The offline wrapper first failed to create a lock under its default cache directory. A retry with the cached Gradle 8.14.3 executable and an isolated Gradle home reached dependency resolution. `:app:compileDebugJavaWithJavac :app:testDebugUnitTest` could not run because AGP 8.13.0 and Google Services 4.4.4 could not be resolved offline. APK packaging remains unverified. |
| Git diff checks | `git diff --check` passed in both repositories. |

The backend regression suite used loopback sockets and mocked services with Redis and BullMQ disabled. The real MongoDB username suite and opt-in Redis/BullMQ integration suite were excluded because no isolated database instance or running Docker daemon was available. Frontend notification tests use a mocked WebView bridge, socket acknowledgements and media. No live FCM dispatch or physical Android test was performed.

## Remaining limitations

- FCM does not guarantee ordering or delivery. If a cancellation is lost after an incoming push is in transit, the alert can briefly remain until the deadline. The authenticated server still rejects stale acceptance. Significant device clock skew can either hide a valid alert early or overestimate its local remaining time despite the dispatch-budget cap. Existing FCM background restrictions and full-screen permission policy still apply.
- For API 24–25 the fallback visual timeout requires a live process. If the process exits first, a stale alert can remain visible, but its action checks expiry when invoked. Actual Android permission prompts, full-screen rendering, device sleep and OEM background restrictions need physical-device verification.
- The one-replica limitation and process-local live call state are outside G-06.

## Safe rollback

Review both diffs for subsequent edits. Restore the four modified backend paths from `bfed4c5` and the five modified frontend paths from `9b53598`, or reverse the G-06 hunks if those paths contain newer work. Remove only the three new Java paths and this report if unchanged since this batch. Restore frontend compatibility before rolling back the backend if installed clients still require the modern ringing check for already delivered notifications. Wait for their short ringing windows before testing mixed versions. The previous revisions already include Parts 1A–1G.2. No server or database migration is needed.

## Technical references

- FCM TTL behavior and data messages. [Firebase message lifespan](https://firebase.google.com/docs/cloud-messaging/customize-messages/setting-message-lifespan) · [Receive FCM messages on Android](https://firebase.google.com/docs/cloud-messaging/android/receive-messages)
- Intent matching, one-shot behavior and platform expiry. [Android PendingIntent](https://developer.android.com/reference/android/app/PendingIntent) · [Notification timeout](https://developer.android.com/reference/android/app/Notification.Builder#setTimeoutAfter(long))
