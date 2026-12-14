# Engaze.date Master Audit 1/5 — Backend, authentication and database

## Executive summary

The audit hardened Socket.IO admission, authentication input validation, device-token ownership and moderation roles. It preserved the single API replica, Part 1A–1H changes, REST bearer contracts, Socket.IO signaling ownership and the documented migration order. Both repositories were clean and synchronized with their local upstream tracking branches at intake. This is a scoped source audit and regression run. It establishes neither production readiness nor exhaustive live authorization coverage.

The canonical architecture, deployment runbook and previous architecture reports describe the boundaries used here. [Original audit](01-architecture-audit.md) · [Part G closure](01G-FINAL-COMPLETION-REPORT.md) · [Part H findings](01H-FINAL-PERFORMANCE-OPTIMIZATION-REPORT.md)

## Findings and before/after behavior

| Finding | Severity | Source evidence, before and after |
| --- | --- | --- |
| MA1-01 | High | The previous `backend/src/controllers/socketManager.js:269–290` handshake admitted a verified token without requiring a currently verified account when MongoDB was unavailable or a lookup returned null. The handshake now rejects both cases and preserves ban and suspension checks. It evaluates expired suspensions without writing a stale Socket.IO snapshot back to MongoDB. Test-mode model fixtures still have to return an account. Existing authenticated connections are not continuously re-authenticated. |
| MA1-02 | Medium | `backend/src/controllers/user.controller.js:29–36,108–144,528–534` accepted non-string login, registration and Google fields up to downstream string/crypto calls. New passwords also had no upper bcrypt byte limit. The handlers now return 400 for malformed strings, return a generic 401 for passwordless accounts on local login and reject new passwords above 72 UTF-8 bytes. Legacy login comparison is retained for existing credentials. [bcrypt input limit](https://github.com/kelektiv/node.bcrypt.js) |
| MA1-03 | Medium | `backend/src/controllers/deviceToken.controller.js:55–60` and `backend/src/models/deviceToken.model.js:71–78` previously filtered deactivation by token alone. User-initiated deactivation now filters by the authenticated owner and token, and keeps an idempotent response. Internal invalid-token cleanup still uses the token-only operation. |
| MA1-04 | High | `backend/src/controllers/moderation.controller.js:369–401` applied the staff hierarchy to ban and suspend while reinstatement wrote account state without that check. Staff reinstatement now requires the admin role. Moderator operations on members and admin operations on staff remain available. |

Regression assertions cover absent account, unavailable account verification, malformed authentication fields, bcrypt's byte limit, the device token query filter, and moderator versus administrator reinstatement. The startup suite uses explicit account fixtures when creating authenticated sockets. Verification is isolated and defensive.

## Authentication and authorization

- Registration validates the handle, hashes the password with bcrypt and uses unique database constraints for conflict handling. Local login uses a normalized handle plus legacy fallback. The invalid-credential message is generic, although account-dependent lookup and bcrypt work can still create timing differences. Username availability is intentionally public and rate-limited.
- Google sign-in uses the provider library to verify the audience and reads the stable subject. It refuses automatic linking to a password account with a colliding email. The built-in audience fallback and the verified-email policy deserve deployment-specific review before adding more identity providers. [Google ID token verification](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)
- Part 1D controls issuance lifetime after environment loading. REST takes a bearer header, verifies the JWT and loads the account. Socket.IO accepts authenticated handshake fields and verifies the account before admission. There is no public password-reset or account-deletion route in the inspected manifest. Client logout clears browser storage and unregisters the push token. It does not revoke already issued JWTs. Browser/WebView local storage is readable by script in the same origin. [Socket.IO middleware](https://socket.io/docs/v4/middlewares/)
- Role decisions are derived from the authenticated account or configured operational moderation credential. Profile updates use an allowlist and keep ownership on the caller. The shared moderation secret is an elevated operational credential and needs rotation, restricted deployment access and separate audit controls.

### Endpoint authorization matrix

Paths are relative to `/api/v1` unless specified. Rows with multiple methods enumerate endpoints with the same authorization boundary. Route manifests are in `backend/src/routes`.

| Method and route | Admission and object scope |
| --- | --- |
| GET `/` (root), `/health`, `/livez`, `/readyz`, `/api/v1/health`, `/api/v1/health/live`, `/api/v1/health/ready`, `/api/v1/health/readyz`, `/api/v1/health/worker` (full paths) | Operationally public. Health status and dependency observations only. Review public metadata against deployment exposure. |
| GET `/app-version` | Public update manifest, API limiter. |
| POST `/users/login`, `/users/register`, `/users/google-login` | Public entry points with flow-specific limits, credential/provider validation. |
| GET `/users/check-username` | Public availability with optional identity and username limiter. |
| POST `/users/setup-username`, GET `/users/username-eligibility`, PUT `/users/username` | Authenticated account owner. Setup and cooldown enforced in controller. |
| GET `/users/search`, `/users/profile/public/:userId` | Authenticated viewer, username-completion gate on search. Controller applies visibility and public serialization. |
| GET/PUT `/users/profile/me`, `/users/privacy` | Bearer, object derived from caller. |
| POST/DELETE `/users/device-token` | Bearer, caller registration and owner-filtered deactivation. Token reassignment remains possible for legitimate device account switches. |
| POST `/users/profile/photo/upload-url`, `/users/profile/photo/confirm`; DELETE `/users/profile/photo/:photoIndex` | Bearer plus photo limiter and owner/key and profile checks. |
| PUT `/users/profile/photo/upload-payload/*`; GET `/users/profile/photo/media/*` | Upload is key- and token-bound with raw body limit. Media follows storage visibility and signed delivery rules. |
| GET/PUT `/discovery/preferences` | Bearer, caller-owned preferences. |
| GET `/discovery`, `/discovery/likes-you`; POST `/discovery/swipe`, `/discovery/reset` | Bearer and eligibility. Discoverability, existing interactions, blocks and self/target restrictions evaluated by flow. |
| GET `/matches`, `/matches/likes-you`, `/matches/requests/incoming`, `/matches/requests/outgoing`; POST `/matches/requests` | Bearer and eligibility, caller-participant queries or target policy. |
| POST `/matches/requests/:requestId/accept`, `/matches/requests/:requestId/decline`; POST `/matches/:matchId/unmatch` | Request recipient for acceptance and decline. Match participant for unmatch. |
| GET `/conversations`, `/conversations/unread-count`, `/conversations/match/:matchId` | Bearer, eligibility, caller-owned lists and participant-matched conversation creation/read. |
| GET/POST `/conversations/:conversationId/messages`; PUT `/conversations/:conversationId/read`; DELETE `/conversations/:conversationId/messages/:messageId/me` and `/everyone`; POST `/conversations/:conversationId/clear` and `/delete` | Bearer and eligibility. Conversation membership, scoped messages, sender ownership for delete-for-everyone, and applicable match/block rules. |
| GET `/notifications`, `/notifications/unread-count`; PATCH read-all, read-type and individual read | Bearer. Recipient scope on lists, counts and updates. |
| GET `/calls/history`, `/calls/missed-count`; POST `/calls/mark-seen` | Bearer and eligibility. Participant history and recipient missed counts. |
| GET `/webrtc/ice-servers`; POST diagnostics; GET/POST verify-access | Bearer. ICE for authenticated subject, diagnostics sanitized and access check uses target policy. |
| POST `/safety/block`, `/safety/unblock`, `/safety/report`, `/safety/unmatch`; GET blocked | Bearer. Authenticated actor, validated targets, applicable limits and participant check for unmatch. |
| GET `/moderation/reports`, `/moderation/reports/:reportId`; PATCH `/moderation/reports/:reportId`; POST `/moderation/users/:userId/ban`, `/suspend`, `/reinstate` | Moderator, admin or configured automation credential. Admin required for account actions against other staff. |
| Socket `presence:get` | Verified handshake plus viewer policy. |
| Socket `chat:join/send/read/delete-message/clear/delete-conversation/typing` | Verified handshake, per-event checks and conversation/message ownership. The send path shares REST persistence. |
| Socket `call:initiate/check-ringing/accept/join/signal/end/decline` | Verified handshake, eligible relationships and authoritative live session. Callee ringing check and owner socket requirements are operation-specific. |
| Socket `random:join-queue/leave-queue/consent/media-ready/media-failed/signal/end-call/next` | Verified handshake plus eligibility, reservation and participant rules in the random-call manager. |

## API and MongoDB review

- **Validation and error handling.** Express uses 40 KB JSON and form limits, with a separate bounded photo upload path. The API has a global limiter and selected route limits. Socket handlers apply event-specific validation and rate limits. Some controllers still accept inputs through coercion and offset pagination. Security headers, trusted proxy assumptions and behavior across upstream failures require deployment-chain verification. The endpoint matrix is a source trace, not an exhaustive fuzz test.
- **User, swipe, match and request records.** Username, normalized handle and relevant relationship keys have unique indexes. Explicit username migration remains bounded and conditional. Cross-document relationship operations can still partially complete and need isolated concurrency and retry tests. No index rollout or migration ran here.
- **Conversations and messages.** The partial clientTempId uniqueness constraint and shared send service support deterministic cross-transport repair. Conversation summaries use guarded ordering, and unread scopes account for read, delete and clear state. Validate physical indexes, query plans, and retry behavior on real MongoDB. Part H's fanout and offset findings remain work for isolated query-plan testing.
- **Call, Meeting and notification records.** Participant/date and receiver/status indexes support history, with separate recipient and read indexes for notifications. The legacy Meeting model was retained. Live calls remain process-local. Normal drain finalizes history within a bound. A hard stop and cross-document writes can still leave incomplete records.
- **Block, Report and DeviceToken.** Blocks use a unique directional pair and bidirectional lookups. Reports and account enforcement are distinct writes. Device-token unregister now includes ownership. Registration still assumes possession of the push token and supports moving it when the device changes accounts. Evaluate proof of device ownership without changing legitimate handoffs.
- **Photo state and deletion.** Durable intent persists with the owning profile mutation. Cleanup checks active references and ownership. Abandoned uploads and orphaned objects without intent, user-account erasure and retention rules require separate approved policies.

## Remaining risks and follow-up

- **High, concurrency qualification.** REST protection, local login and Google login still persist expired-suspension reinstatement from a loaded document. A concurrent moderation update merits a real-MongoDB compare-and-set regression and a coordinated fix across these paths. The socket path no longer writes reinstatement. Separate report and account writes can also diverge on failure.
- **Medium, session lifecycle.** Stateless JWTs lack per-session revocation, rotate-on-logout and reset recovery. Moderation disconnects known sockets locally. Previously connected sockets are not continuously rechecked during dependency loss. Define revocation and revalidation requirements before changing session architecture.
- **Medium, verification gaps.** Validate real indexing, orphan cleanup outcomes, rate-limit degradation under Redis failure, proxy forwarding, browser security headers and a route-by-route negative authorization suite against isolated services.

## Validation and environment

| Check | Result |
| --- | --- |
| Backend available suites | 727 passed across 215 suites, zero failed, cancelled or skipped. Ran `node --test --test-concurrency=2 --test-timeout=40000` over the available suite files. The initial validation exposed two shutdown fixtures without account records. The corrected fixtures exercise the stricter handshake. The final complete run supersedes the intermediate runs. |
| Frontend Jest | 190 passed across 21 suites, zero failed or skipped. Ran react-scripts in CI mode with `--watch=false --runInBand`. |
| Frontend production build | Compiled with a temporary output directory and a loopback API URL. |
| Syntax and cycles | Changed backend JavaScript passed `node --check`. Static import scan found no cycles across 69 backend modules and 35 frontend modules. Dynamic frontend imports were counted separately. |
| Git diff | Both repositories passed `git diff --check`. No commit, push or deployment. |

Docker Engine could not connect to `//./pipe/docker_engine`. The real MongoDB username management suite and opt-in real Redis/BullMQ suite remain excluded, rather than counted as passed. Backend tests use mocked models and services where necessary, loopback-only configuration, disabled Redis/BullMQ and simulated Firebase/storage. No production database or service was accessed.

## Files, Git scope and rollback

- `backend/src/controllers/socketManager.js`, `user.controller.js`, `deviceToken.controller.js`, `moderation.controller.js`
- `backend/src/models/deviceToken.model.js`
- `backend/tests/jwt.batch1.security.test.js`, `health.startup.test.js`, `fcm.initialization.test.js`, `moderation.enforcement.test.js`
- This report is outside both component Git roots. No frontend source, data migrations, dependencies or deployment configuration changed. Git diff is nine backend files, 106 insertions and 37 deletions.

Reverse only the Master Audit hunks after reviewing later edits. Preserve the existing Part 1A–1H commits. No data rollback is required. A rollback of socket admission or moderation controls would reopen the corresponding findings.

## Readiness for Master Audit 2

Proceed with Master Audit 2 as an isolated engineering review. Keep full production sign-off open for real MongoDB, concurrency qualification and the existing Part G/Part H release gates.
