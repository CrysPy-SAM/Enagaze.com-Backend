# Master Audit 2/5 — Frontend and business logic

## Executive summary

Master Audit 2 fixes three issues without changing route contracts, account-age policy, socket ownership, or deployment topology. Expired suspensions are cleared conditionally and authentication re-reads the account if a moderation write wins. Frontend requests are scoped to the session that issued them, and sign-out clears account-specific state. Discovery and Likes You now omit restricted accounts under the same suspended-account expiry policy used for authentication.

Both Git working trees were clean and synchronized with their local upstream tracking branches at intake. Previous architecture and Master Audit 1 changes remain in place. The source review traced the main frontend and business flows and used existing regression suites for breadth. Live service behavior, device UX and cross-document concurrency still require isolated verification.

[Master Audit 1](MASTER-01-BACKEND-AUTH-DATABASE-FINAL.md) · [Part G closure](01G-FINAL-COMPLETION-REPORT.md) · [Part H performance baseline](01H-FINAL-PERFORMANCE-OPTIMIZATION-REPORT.md)

## Confirmed findings and fixes

| ID | Severity | Evidence and before/after behavior |
| --- | --- | --- |
| MA2-01 | High | The expired-suspension branches in `backend/src/middlewares/auth.middleware.js` and `backend/src/controllers/user.controller.js` previously changed and saved a loaded document. A later suspension or ban could be overwritten by that stale write. The shared resolver at `backend/src/models/user.model.js:269` updates only the observed account ID, suspended state and exact expiry. If the update matches nothing, it reloads the account and the caller re-evaluates access before granting it. REST protection, local login and Google login share this rule. Socket admission continues to read status without writing automatic reinstatement. |
| MA2-02 | High | In `frontend/src/contexts/AuthContext.jsx:17–189,358–373`, bootstrap responses could apply old profile or badge data, and a previous request's 401 could clear a newer token. Logout cleared the profile without resetting all account-scoped state. Requests now capture their dispatch bearer synchronously. Responses from a different token are discarded, a 401 clears only its originating active session, and bootstrap callbacks check the stored token before applying data. Sign-in and logout clear cached ICE configuration, active chat, notifications and badge state. Logout supplies the previous bearer to device unregister before clearing it locally. |
| MA2-03 | Medium | The Discovery query selected complete profiles without a moderation state predicate, and Likes You projected no account status. `backend/src/controllers/discovery.controller.js:87–94,714–731` now excludes bans and current suspensions. An expired suspension remains eligible under the existing policy. Likes You excludes restricted candidates before counting and serialization, preserving exact pagination for eligible profiles. |

### Master Audit 1 carryover verification

The regression fixture stages the expired snapshot, simulates a new moderation state before the conditional write, verifies the exact compare-and-set predicate, and makes the attempted update miss. Each authentication flow then sees an active ban or renewed suspension and returns 403 without issuing a token. Separate cases verify successful automatic reinstatement when the predicate matches. This is deterministic MongoDB model simulation, not live proof of update atomicity or consistency across a database failover.

The session change is client-side isolation. JWT logout remains local, server-side per-session revocation is still unimplemented, and previously connected Socket.IO clients do not continuously revalidate tokens. Part 1A and Master Audit 1 server-side checks still govern admission and operations. A future revocation design needs an explicit policy for expiry, logout, multiple devices and dependency outages.

## Frontend audit

| Surface | Evidence and disposition |
| --- | --- |
| Route shell and public pages | `App.js` lazily loads routes. `utils/withAuth.jsx` checks auth and username setup before mounting wrapped feature pages. Landing, terms, privacy and not-found pages remain public where routed. Protected UI navigation is a convenience; backend authorization remains authoritative. |
| Auth, username setup and profile | Authentication and setup call the API for authoritative validation. Profile actions and bootstrap are mediated by AuthContext. Account-scoped response handling above applies to Axios requests. JWTs are still stored in browser/WebView local storage and readable by same-origin script. No unsafe raw HTML render sink was found in the static React source search. This is not a browser security review of every dependency or external page. |
| Search, discovery and matches | Search and public profile use backend DTOs. Discovery and Likes You combine server-side exclusions, completeness and preference rules where applicable. UI optimistic swipe and notification updates rely on eventual API outcomes. Reset scope, legacy handles, match notifications and cursor contracts were preserved. |
| Chat and direct calls | Part 1B send deduplication and Part H reconnect ownership remain unchanged. Chat retains optimistic messages and reconciliation, per-conversation paging, read receipts and delete/clear behavior. Call ownership, bounded acknowledgement, expiry and ICE restart policies were not edited. |
| Components and utilities | Checked the navbar and account badges, update checker, safety and call dialogs, native welcome bridge, chat reconciliation, photo upload, ICE cache and negotiation utilities. The suite exercises loading/empty/interaction paths and current module ownership. Long-list rendering, assistive navigation, keyboard behavior and Android runtime still need device-level coverage. |
| Timers and async behavior | Landing carousel, calls, chat, notification hydration and page effects were scoped in the source review. The fixed defect was the account-scoped async boundary. There was no broad Context refactor. Token comparison does not implement a per-session generation when two logically distinct sessions reuse the identical JWT. |

## Business logic verification

- **Discovery:** Self, blocked, swiped and existing relationship exclusions precede candidate pagination. The database filter combines completeness, adult DOB bounds, cursor/order and gender preferences with status. Likes You applies policy before exact pagination totals. Restricted profiles and query predicates were checked in fixtures. Data distribution, index plans, concurrent preference changes and strict completeness of historical records remain live-service qualifications.
- **Swipe and mutual matching:** Directional swipe uniqueness and canonical pair creation protect duplicate records. Existing tests cover matching, duplicate recovery, consent requests, notification transitions and block enforcement. Match acceptance has a conditional transition and repairs known duplicate-path writes into the canonical match/conversation. Separate swipe, request, match, conversation and notification writes do not establish a single cross-document transaction. Real block/unmatch versus acceptance winning-order, crash/retry and report/account write consistency need coordinated failure-injection scenarios in isolated MongoDB.
- **Profile and account:** The API retains normalized username uniqueness, cooldown and explicit migration. DOB and completeness remain server-side policy, even when the forms add checks. Public DTOs exclude private auth fields. Photo ordering/durable cleanup and native account flows were preserved. Account deletion, recovery and notification-preference policy were not expanded.
- **Chat and notifications:** Existing suites cover history, retry, optimistic reconciliation, read receipts, account badge counts, delete/clear, calling and reconnect. AuthContext now rejects stale-token response delivery and resets badges on identity changes. Cross-tab session synchronization and offline multi-device consistency were not independently qualified.

## Validation

| Check | Actual result |
| --- | --- |
| Backend | 731 passed across 216 suites, zero failed, cancelled or skipped in the executed set. Ran available Node tests with concurrency two and a 40-second per-test timeout. Four added cases cover the three expiry races and restricted Likes You totals. |
| Frontend | 192 passed across 22 suites, including two AuthContext interactions for stale account responses and local logout cleanup. |
| Production build | Compiled with temporary output and an isolated loopback API URL. |
| Browser | Headless Chromium served the compiled app on loopback. Direct navigation to /chat without a token redirected to /auth and displayed the authentication form. No authenticated live-service browser flow was run. |
| Syntax, dependencies and Git | Changed backend JS parsed with Node, frontend JS/JSX built, static graphs had zero cycles across 69 backend and 35 frontend source modules. Both Git diff checks passed. |

Backend configuration used loopback-only MongoDB, disabled Redis/BullMQ, mocked storage and blank Firebase credential overrides. Docker Engine could not open its Windows pipe. The real MongoDB username suite and opt-in Redis/BullMQ suite were excluded, not counted as passing. No production endpoints were contacted. Live profile queries, concurrent match/report writes and Android WebView runtime remain unverified.

## Exact files, diff and rollback

- `backend/src/models/user.model.js`, `backend/src/middlewares/auth.middleware.js` and `backend/src/controllers/user.controller.js` coordinate expiry clearing and re-evaluate account state.
- `backend/src/controllers/discovery.controller.js` applies status filters to discovery and Likes You.
- `backend/tests/discovery.preferences.test.js`, `backend/tests/matching.likes.notifications.test.js` and `backend/tests/moderation.enforcement.test.js` cover filter/pagination parity and conditional writes.
- `frontend/src/contexts/AuthContext.jsx` scopes request outcomes and account-specific state.
- `frontend/src/contexts/AuthContext.test.jsx` adds the two frontend regression cases.
- This report is outside the separate frontend and backend Git roots. Backend diff contains seven files, 97 insertions and 36 deletions. The tracked frontend provider diff has 63 insertions and 28 deletions, plus the new test. No dependencies, migrations or deployment configuration changed.

Reverse only the Master Audit 2 hunks after checking for subsequent edits, remove the newly added test if unchanged, and keep the Part 1A–1H and Master Audit 1 commits. Rollback needs no data migration.

## Readiness for Master Audit 3

Proceed to the isolated Socket.IO and WebRTC audit. Keep production sign-off open for live MongoDB concurrency and recovery, Redis integration, authenticated browser and physical Android coverage, and the previously documented release gates.
