# Engaze.date direct-call security fix report

1 December 2026 · ARCH-001 and ARCH-003 implementation · ARCH-002 documentation

## Verified root causes

- **ARCH-001.** Source inspection confirmed that direct-call admission and signaling could proceed without an authoritative current call session. Terminal handlers did not consistently establish participant authorization or derive the recipient from the server-owned session. The original behavior is in the pre-change `backend/src/controllers/socketManager.js:1417–1615`.
- **ARCH-003.** The original disconnect handler looked up a call by user ID without checking whether the disconnecting socket owned that participant's signaling connection. The frontend creates separate sockets for chat, random video and direct calls. The original teardown was in `backend/src/controllers/socketManager.js:1617–1662`.
- **ARCH-002.** The live session, socket ownership, and ringing timer remain process-local. Socket.IO's Redis adapter handles routing, and MongoDB handles call history. Neither stores the authoritative live direct-call record.

Both nested Git checkouts were clean before work began. The parent directory contains the audit reports and has no Git checkout.

## Changes and behavior

| File | Before | After |
| --- | --- | --- |
| `backend/src/controllers/socketManager.js:1258–1365,1381–1525` | Call membership checks depended on session availability. Terminal delivery could depend on client-supplied recipient information. Disconnect teardown was keyed to a user. | Admission requires a live session and its bound socket. Signaling requires acceptance, the bound sender, the recorded peer, and an active match. Offers and ICE go to the peer's bound socket. An authenticated callee may accept or decline while ringing, including from a fresh socket. Ending a connected call requires a bound socket. The first valid terminal operation removes the session before awaiting history, and only the bound socket's disconnect can trigger disconnect teardown. |
| `backend/tests/direct.video.calling.test.js:179` | Existing happy paths and selected authorization checks. | Added admission, stale/missing/expired sessions, ringing cancellation, unrelated socket isolation, owner disconnect, duplicate terminal rejection, and late authenticated callee coverage. |
| `backend/tests/consent.matching.requests.test.js:640,787` | The consent integration test signaled before callee acceptance and expected a match error for an unknown call. | The happy path accepts before signaling. Unknown calls return a missing-session error. |
| `frontend/src/components/directVideoCall.test.js:211` | Component tests covered the call modal. | A mocked native bridge and socket exercise the React cold-start path. The test verifies that it waits for authenticated connection, emits acceptance, then joins after success. |
| `backend/RENDER_DEPLOYMENT_RUNBOOK.md:81` | No explicit direct-call replica constraint. | Documents one API replica, the restart boundary, and the separate worker process. |

Within one process, initiation reserves the participant slots before awaiting the history write. Acceptance binds the callee socket, and teardown waits for pending history writes in order. The existing ringing timeout, cancellation, rejection, and disconnect history reasons remain in use.

## Validation

Backend tests used Node 22.17.1 with ephemeral loopback Socket.IO listeners, in-memory fixtures or mocked model operations, Redis disabled, and no Firebase credential files. Mongo fallback was set to a loopback address on port 1. No production services were contacted.

From `backend/`, before application modifications, **59 passed, 0 failed**.

```powershell
$env:NODE_ENV='test'
$env:MONGO_URI='mongodb://127.0.0.1:1/engaze_test'
$env:REDIS_ENABLED='false'
node --test tests/direct.video.calling.test.js tests/call.history.test.js tests/socket.security.test.js tests/webrtc.turn.test.js
```

From `backend/`, after changes, **135 passed, 0 failed, 0 skipped**. The final command also blanked Firebase environment credential overrides. Several isolated suites logged Mongoose buffering or device-token lookup errors from background handlers with no live Mongo connection. The assertions and runner exited successfully.

```powershell
$env:NODE_ENV='test'
$env:MONGO_URI='mongodb://127.0.0.1:1/engaze_test'
$env:REDIS_ENABLED='false'
$env:FIREBASE_SERVICE_ACCOUNT_KEY=' '
$env:FIREBASE_CREDENTIALS_PATH=' '
$env:GOOGLE_APPLICATION_CREDENTIALS=' '
node --test tests/direct.video.calling.test.js tests/call.history.test.js tests/socket.security.test.js tests/webrtc.turn.test.js tests/consent.matching.requests.test.js tests/moderation.enforcement.test.js tests/random.consent.test.js tests/chat.recovery.test.js
```

From `frontend/`, **11 passed** before adding the frontend regression and **12 passed** afterward. Both runs passed both suites. The existing CallsPage tests emitted React `act` warnings.

```powershell
$env:CI='true'
node node_modules/react-scripts/bin/react-scripts.js test --watch=false --runInBand --runTestsByPath src/components/directVideoCall.test.js src/__tests__/calls.test.jsx
```

`node --check backend/src/controllers/socketManager.js` and `git diff --check` in both repositories passed. Git reported line-ending conversion warnings.

## Regression risks and remaining limitations

- Older clients that signal before the callee accepts, send terminal commands without a call ID, or rely on a second tab's socket for active media cannot use those paths. The checked-in web and Android WebView clients accept before negotiation and send the call ID.
- A real signaling-owner disconnect still ends the session. A callee may connect or reconnect to answer while the caller and ringing session are still live. The patch provides no migration of an already accepted session to another socket or restoration after a server restart.
- The frontend bridge test and loopback acceptance test verify the protocol across the JS and server boundaries. Physical Android devices are required to verify actual FCM delivery, OS notification action and cold-start intent delivery, microphone/camera permissions, media negotiation, and cancellation while the app is backgrounded or its process was killed. Include a delayed tap after the ringing deadline and a normal answer for both audio and video.
- Keep one API replica until shared direct-call state is implemented and validated. There is no data or dependency migration in this change.

## Git diff and rollback

| Checkout | Tracked files | Insertions | Deletions |
| --- | ---: | ---: | ---: |
| Backend | 4 | 233 | 258 |
| Frontend | 1 | 62 | 2 |

This report is outside both checkouts. No dependencies were added, and no commit, push or deployment was performed.

To roll back locally, review both diffs and reverse only the hunks from this change in the five files listed above. If the five files still contain only this task's edits, the following restores their baseline. Keep the single-replica operating limit after a code rollback.

```powershell
git -C backend restore --worktree -- src/controllers/socketManager.js tests/direct.video.calling.test.js tests/consent.matching.requests.test.js RENDER_DEPLOYMENT_RUNBOOK.md
git -C frontend restore --worktree -- src/components/directVideoCall.test.js
```

The rollback reinstates the pre-fix call access and disconnect behavior. It requires no database or Redis rollback.
