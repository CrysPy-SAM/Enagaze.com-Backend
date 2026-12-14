# Engaze.date Part 1F · Architecture, documentation and legacy cleanup

1 December 2026 · ARCH-008, ARCH-010 and ARCH-011

## Verified findings and decisions

- Part 1B had already moved message-send authorization, persistence and summary repair into `chatSend.service.js`. The backend cycle still existed because `socketManager.js` imported the unread query from `chat.controller.js`, while HTTP chat imported the gateway for its Socket.IO fallback. The unread query and its database-readiness guard now live in a shared service. The controller still re-exports the query for tests and scripts that used that path. The application continues to inject Socket.IO through the Express app, and the fallback remains available to standalone consumers.
- Moderation depended on gateway session revocation in one direction. The scan found no reverse edge or additional cycle involving moderation, notifications, or safety. Their event dispatch and session revocation were kept in place.
- The frontend cycle was asynchronous. The call context attempted to prefetch the modal, which consumes the context, even though `App.js` already renders it as a lazy component. Removing the redundant context-side prefetch preserves rendering and leaves the app as the owner of loading the modal.
- `meeting.model.js` has no inbound runtime import but `tests/legacy.retirement.test.js` explicitly uses it for historical collection compatibility. The model and records are retained. `redisClient.js` has no in-tree callers across source, literal dynamic imports, scripts and tests. Its own documentation defines it as a compatibility alias, and external consumers cannot be ruled out by this scan. Retain it unless its removal can be coordinated with those consumers.
- The frontend entry point invoked the metrics wrapper without a callback. That path never reached the wrapper's dynamic import, and no other call site configured a telemetry sink. Historical Lighthouse JSON mentions are archived output. Removed the wrapper and its sole direct dependency, `web-vitals`, from the manifest and lockfile. The backend main field now points to the actual entry module. The existing `npm run prod` name is retained as a compatibility alias for `npm start`, eliminating the undeclared requirement for a global PM2 installation.

## Dependency graphs

The scan resolves literal static imports, re-exports and dynamic imports within `backend/src` and `frontend/src`, excluding test files. Unused-module verification also searched tests, scripts and documentation. The diagrams show the edges relevant to the finding.

### Before

```mermaid
flowchart LR
    HTTP["chat.controller.js"] -->|"Socket.IO fallback"| Socket["socketManager.js"]
    Socket -->|"unread query"| HTTP
    HTTP --> Send["chatSend.service.js"]
    Socket --> Send
    Mod["moderation.controller.js"] -->|"revoke sessions"| Socket
    App["App.js"] -->|"lazy render"| Modal["DirectVideoCallModal.jsx"]
    Context["DirectCallContext.jsx"] -->|"dynamic prefetch"| Modal
    Modal -->|"consume call state"| Context
```

### After

```mermaid
flowchart LR
    HTTP["chat.controller.js"] -->|"Socket.IO fallback"| Socket["socketManager.js"]
    Socket --> Unread["chatUnread.service.js"]
    HTTP --> Unread
    HTTP --> Send["chatSend.service.js"]
    Socket --> Send
    Mod["moderation.controller.js"] -->|"revoke sessions"| Socket
    App["App.js"] -->|"lazy render"| Modal["DirectVideoCallModal.jsx"]
    Modal -->|"consume call state"| Context["DirectCallContext.jsx"]
```

| Runtime graph | Before | After |
| --- | --- | --- |
| Backend | 68 modules, 209 edges, 1 cycle | 69 modules, 214 edges, 0 cycles |
| Frontend | 34 modules, 97 edges, 1 cycle | 33 modules, 95 edges, 0 cycles |

## Documentation corrections and exact files

| File | Change |
| --- | --- |
| `backend/CORE_SYSTEM_ARCHITECTURE.md` | Canonical architecture. Documents one API replica, process-local calls, direct and TURN media, upload and delivery paths, shared chat services, durable cleanup and worker resources, JWT expiry, explicit migration, and readiness. Removes unverified latency and scalability guarantees. |
| `CORE_SYSTEM_ARCHITECTURE.md`, `frontend/CORE_SYSTEM_ARCHITECTURE.md` | Replace duplicated architecture specs with links to the backend canonical document. |
| `backend/README.md`, `frontend/README.md` | Point readers to the canonical description and correct the process-manager and photo-upload descriptions. |
| `backend/docs/PHOTO_STORAGE_SETUP.md` | Describe current guarded deletion, the optional worker, and the limits of cleanup for abandoned uploads. |
| `backend/ENGAZE_ARCHITECTURE_INTERVIEW_GUIDE.md` | Mark interview material historical, link to canonical operations, and correct unsupported scaling, upload and media claims in the relevant sections. |
| Each of `docs/interview-preparation/` and `frontend/docs/interview-preparation/` contains the modified `01-project-overview.md`, `02-system-architecture.md`, `07-socketio-realtime.md`, `08-webrtc-video-calling.md`, and `15-resume-explanation.md`. | Make architecture overviews point to the maintained document and remove specific misleading media, latency and replica claims in the companion notes. |
| `backend/src/services/chatUnread.service.js:7–100` | New shared unread query and database guard. |
| `backend/src/controllers/chat.controller.js:12`, `backend/src/controllers/socketManager.js:16` | Import the unread query from the service. The controller's existing export remains. |
| `backend/package.json:5,10` | Fix the entry module and supported production command. |
| `frontend/src/contexts/DirectCallContext.jsx:665` | Remove redundant modal prefetch and its idle/timer cleanup. App rendering and socket handling continue through their existing paths. |
| `frontend/src/index.js`, `frontend/src/reportWebVitals.js` | Remove the no-op startup call and its unused wrapper file. |
| `frontend/package.json`, `frontend/package-lock.json` | Remove the telemetry dependency and corresponding lockfile entry without changing other dependencies. |

The Part 1E runbook already describes the single-replica boundary, migration order and health/worker probe contract. It remains the authoritative operational companion to the architecture document.

## Actual validation

All checks ran on Node 22.17.1. Backend tests used test mode, a loopback MongoDB placeholder, stock mock storage, disabled real Redis/BullMQ integration, and blank Firebase credential overrides. Tests that depend on live MongoDB or opt-in Redis were excluded from the broad run. The baseline comparison of the four failures used a temporary Git archive of backend HEAD and the installed packages.

- **Targeted backend:** 238 passed, zero failed, cancelled or skipped. Covered chat sends, recovery, unread counts, deletion, Socket.IO authentication, direct calls, call history, notification synchronization, historical Meeting compatibility, username migration, health/startup, JWT expiry, and photo/worker behavior.
- **Broad backend:** 640 passed and 4 failed. All four failures reproduced on backend HEAD `6e2e73b` before Part 1F. `eligibility.test.js`, `moderation.auth.test.js`, and `safety.test.js` still import the old `JWT_EXPIRES_IN` export removed in Part 1D. One moderation enforcement assertion expects immediate deletion of an invalid upload, predating Part 1C's durable cleanup timing. Other tests in that moderation enforcement suite ran. The baseline reproduction returned 21 passed and 4 failed across those four suites.
- **Frontend:** All 20 Jest suites passed, 168 tests total. This includes the modal, Android notification-bridge fixture, chat, notifications, discovery and app composition.
- **Frontend build:** `npm run build` completed successfully in an isolated temporary output directory and emitted `index.html`. Browserslist printed its existing data-age warning.
- **Startup commands:** `npm run start`, `npm run prod` and `npm run worker` reached their Node entry points. Each exited 1 with the intentionally unavailable local MongoDB endpoint. Backend startup and worker lifecycle tests covered successful mocked initialization. A live service start was not verified.
- **Android:** Cached Gradle 8.14.3 was invoked offline for `:app:compileDebugJavaWithJavac`. The first attempt hit the Windows native-library cache error. A retry with an isolated Gradle cache passed native initialization and stopped because Android Gradle Plugin 8.13.0 and Google Services 4.4.4 were uncached for offline use. Android compilation remains unverified.
- The dependency scan and `git diff --check` passed. Git reported worktree line-ending warnings.

```powershell
# Backend. Run from backend/.
$env:NODE_ENV='test'
$env:JWT_EXPIRES_IN='7d'
$env:MONGO_URI='mongodb://127.0.0.1:1/engaze_test'
$env:REDIS_ENABLED='false'
$env:BULLMQ_ENABLED='false'
$env:STORAGE_PROVIDER='mock'
$env:FIREBASE_SERVICE_ACCOUNT_KEY=' '
$env:FIREBASE_CREDENTIALS_PATH=' '
$env:GOOGLE_APPLICATION_CREDENTIALS=' '

node --test tests/chat.recovery.test.js tests/chat.unread.test.js tests/chat.deletion.test.js tests/socket.security.test.js tests/direct.video.calling.test.js tests/call.history.test.js tests/matches.notifications.sync.test.js tests/legacy.retirement.test.js tests/username.backfill.test.js tests/health.startup.test.js tests/jwt.expiry.config.test.js tests/photo.upload.test.js tests/s3.storage.test.js tests/bullmq.queue.worker.test.js
$suites=Get-ChildItem tests -Filter '*.test.js' | Where-Object Name -NotIn @('username.management.test.js','bullmq.real.redis.integration.test.js')
node --test @($suites.FullName)

# Frontend. Run from frontend/.
$env:CI='true'
node node_modules/react-scripts/bin/react-scripts.js test --watch=false --runInBand
# Set BUILD_PATH to a new temporary output directory before running:
npm run build
```

## Remaining limits and rollback

The graph does not resolve computed imports or imports from other repositories. The four pre-existing backend failures, absence of live infrastructure, and Android offline toolchain remain verification limits. No collection, production resource, deployment or secret was modified.

Backend baseline is `6e2e73b` and frontend baseline is `12de925`. Backend tracked diff has 7 files with 77 insertions and 546 deletions, plus the new 100-line unread service. Frontend tracked diff has 12 files with 15 insertions and 781 deletions. The main deletions replace duplicate architecture prose with canonical links. The parent workspace contains six modified architecture/interview notes and this report outside either Git checkout.

Review the two diffs first. If these paths still contain only this task's changes, restore only the listed paths to their recorded baseline and remove the new unread service. That retains Parts 1A–1E. Reverse individual hunks if later work overlaps. The parent documentation links can stay in place and will point to the restored backend architecture. To undo parent documentation edits too, restore those files from a workspace snapshot if available. The parent has no Git checkout, so the backend and frontend restore commands do not restore those copies.

```powershell
git -C backend restore --source=6e2e73b --worktree -- CORE_SYSTEM_ARCHITECTURE.md ENGAZE_ARCHITECTURE_INTERVIEW_GUIDE.md README.md docs/PHOTO_STORAGE_SETUP.md package.json src/controllers/chat.controller.js src/controllers/socketManager.js
Remove-Item -LiteralPath backend/src/services/chatUnread.service.js

git -C frontend restore --source=12de925 --worktree -- CORE_SYSTEM_ARCHITECTURE.md README.md docs/interview-preparation/01-project-overview.md docs/interview-preparation/02-system-architecture.md docs/interview-preparation/07-socketio-realtime.md docs/interview-preparation/08-webrtc-video-calling.md docs/interview-preparation/15-resume-explanation.md package-lock.json package.json src/contexts/DirectCallContext.jsx src/index.js src/reportWebVitals.js
```

No database rollback is required. No dependencies were installed, and no commit, push or deployment was performed.
