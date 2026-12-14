# Engaze.date Part 1G.1 · Direct-call lifecycle remediation

1 December 2026 · G-02 and G-03

## Verified root causes

- Initiation could wait indefinitely for an acknowledgement. Acceptance acquired media before sending the command and handled only a successful response. A rejected or lost acknowledgement could leave local media and a connecting UI active. The generic error handler did not handle an expired or missing call.
- Decline, no-answer and end listeners applied events without checking the current call ID. The validated session and bound-socket checks from Part 1A already protected server-side ownership. The client event gap remained, and the same-caller supersession branch bypassed normal room and peer cleanup.
- Shutdown announced restart and disconnected sockets without explicitly waiting for pending direct-call history finalization. The frontend did not consume the restart notice or explicitly reconnect after server-initiated namespace disconnect.

## Changes and behavior

| File | Change |
| --- | --- |
| `backend/src/controllers/socketManager.js:54,82,1172,1285` | Centralizes local finalization for supersession, normal terminal paths, moderation and restart. Clears reservations and room membership, notifies participants and attempts cancellation push, then finalizes history. Tracks pending finalizers for shutdown. Replays an existing live call ID to the same caller socket for a same-target duplicate, without re-alerting the peer. A repeated accept from the already-bound callee returns success without repeating the acceptance event. Other devices cannot claim that binding. |
| `backend/src/controllers/call.controller.js:150` | Classifies an interrupted ringing attempt consistently with other caller-side cancellations, while recording `server_restart` as the reason. |
| `backend/src/app.js:91,621,677` | Supplies the drain state to the gateway. Notifies clients, starts call finalization, disconnects sockets and waits for pending history finalization within at most half the configured shutdown timeout and within the remaining global budget. |
| `frontend/src/contexts/DirectCallContext.jsx:114,259,398,433,674,908,977` | Bounds initiate and accept acknowledgements to five seconds. Resets failed or interrupted calls and releases tracks and peer connections. Rejects stale async work and terminal events by generation or call ID. Handles restart and schedules a fresh socket connection after forced server disconnect. |
| `backend/tests/direct.video.calling.test.js:255–314` | Covers duplicate initiation and acceptance, supersession, stale ownership and bounded drain with pending history. Existing expired acceptance, unrelated socket and Part 1A security assertions still run. |
| `frontend/src/components/directVideoCall.test.js:211,278` | Preserves the mocked native cold-start flow. Adds lost initiation acknowledgement, expired acceptance, stale events, ringing/negotiation restart, reconnect and media cleanup coverage. |

The browser sends each initiate/accept command once per user action. If an acceptance acknowledgement is lost while the socket is still connected, it attempts one owner-authorized end for the known call ID. If an initiation acknowledgement is lost, the browser may know no call ID and clears its UI locally. The server's existing ringing timer then bounds the remaining state, or an explicit same-target action from that owner can recover the existing live call ID. The code does not claim durable idempotency across a full restart or after a session has ended.

An interrupted call ends locally. The application reconnects signaling for a fresh attempt and does not restore the interrupted media session. Existing relationship rules and Android live-session acceptance are preserved. Distributed state, ICE recovery and Android notification deadlines are outside this batch.

## Validation

The supplied baseline was 715 backend and 168 frontend passes. The final isolated backend run passed **718 tests**, with zero failures, cancellations or skips among the included suites. The frontend suite passed **172 tests across 20 suites**. The frontend production build compiled and generated `index.html` in a temporary output directory. Browserslist reported stale data. Both Git diff checks passed with line-ending warnings.

```powershell
# From backend/.
$env:NODE_ENV='test'
$env:JWT_EXPIRES_IN='7d'
$env:MONGO_URI='mongodb://127.0.0.1:1/engaze_test'
$env:REDIS_ENABLED='false'
$env:BULLMQ_ENABLED='false'
$env:RUN_REDIS_INTEGRATION_TESTS='0'
$env:STORAGE_PROVIDER='mock'
$env:FIREBASE_SERVICE_ACCOUNT_KEY=' '
$env:FIREBASE_CREDENTIALS_PATH=' '
$env:GOOGLE_APPLICATION_CREDENTIALS=' '
$suites=Get-ChildItem tests -Filter '*.test.js' | Where-Object Name -NotIn @('username.management.test.js','bullmq.real.redis.integration.test.js')
node --test @($suites.FullName)
git diff --check

# From frontend/.
$env:CI='true'
node node_modules/react-scripts/bin/react-scripts.js test --watch=false --runInBand
$env:BUILD_PATH=Join-Path $env:TEMP ('engaze-part1g1-build-' + [guid]::NewGuid().ToString('N'))
npm run build
git diff --check
```

## Remaining limitations

- Backend tests used loopback sockets and mocked infrastructure. The local MongoDB-dependent username suite and opt-in real Redis/BullMQ suite were outside the available environment. Physical Android, live FCM and device media were unverified.
- If the process is killed abruptly, or history persistence fails or exceeds the drain budget, MongoDB can still lack a terminal history write. Notification delivery is best effort. The call state remains local to one API replica.
- An acknowledgement timeout bounds the socket command after it is sent. It does not impose a browser permission-prompt deadline. If a pending media request completes after interruption, its tracks are stopped instead of being installed into a newer call.

## Safe rollback

Backend baseline is `ecf3659` and frontend baseline is `704ee63`. The four uncommitted Part 1F.1 test changes were present at entry and remain separate. Review the diff before rollback. Restore only the paths below if they contain only Part 1G.1 edits. Reverse individual hunks if subsequent work overlaps.

```powershell
git -C backend restore --source=ecf3659 --worktree -- src/app.js src/controllers/call.controller.js src/controllers/socketManager.js tests/direct.video.calling.test.js
git -C frontend restore --source=704ee63 --worktree -- src/contexts/DirectCallContext.jsx src/components/directVideoCall.test.js
```

Keep the Part 1F.1 tests and the single-replica operating limit. No dependency, database, commit, push, deployment or production resource change was made.
