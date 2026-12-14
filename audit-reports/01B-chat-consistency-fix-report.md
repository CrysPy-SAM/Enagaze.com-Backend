# Engaze.date Part 1B · Chat persistence consistency

1 December 2026 · ARCH-004 only

## Verified root causes

- Before this change, `backend/src/controllers/chat.controller.js:765–968` and `backend/src/controllers/socketManager.js:419–663` each handled authorization, duplicate detection, message insertion, conversation summary updates and dispatch. Both inserted the message before saving a previously loaded conversation. A failure between writes left a durable message with a stale preview or conversation ordering. Both duplicate branches could acknowledge the persisted message without repairing that summary.
- Concurrent sends each assigned `lastMessage` and `lastMessageAt` without comparing the existing values. A slower older write could replace the newer preview. Existing history reads use `createdAt` and `_id` to break ties.
- The partial unique index in `backend/src/models/message.model.js:68–77` already scopes a string `clientTempId` to conversation and sender. This prevents duplicate records when the index is present. It does not coordinate the conversation write or notification dispatch. Blank or absent IDs remain supported and have no retry identity.
- The Render runbook and env example document Atlas, and developers supply a Mongo URI to the API through Compose. The repository provides no local Mongo replica-set configuration and the app accepts a generic Mongoose URI. Actual deployment topology, server version and deployed index presence were not queried. No production services were contacted.

## Solution and trade-offs

Both transports now use the same send service for membership, eligibility, block and match checks, insertion and duplicate recovery. Request validation, REST status codes, Socket.IO acknowledgements and rate limits remain at their transport boundaries.

After obtaining a newly inserted or existing message, the service updates the conversation only when its current summary is absent or sorts before the message by `(createdAt, _id)`. The database compares that predicate at write time, and updates the preview pointer and timestamp together. The update also preserves participant hides associated with a clear at or after the message. Retrying the original key through either transport reuses the stored message and reattempts the summary work. Recovered duplicate dispatch is suppressed for messages deleted for everyone and for retries whose conversation already shows a clear cutoff at or after the message.

A new message starts with an optional internal `sendPending` flag. After the summary succeeds or is already superseded, a conditional update claims dispatch. Concurrent attempts can each acknowledge the same message, with one winning the broadcast, push and existing transport-specific unread refresh. Existing records have no flag and can dispatch on repair that actually advances the summary. The flag is excluded from the response DTO and requires no backfill or index change.

A multi-document transaction would give message and summary one commit boundary on a replica set or sharded cluster. It would add a topology prerequisite and still require a separate external delivery strategy. The conditional update and retry approach works on standalone MongoDB with update-pipeline support (MongoDB 4.2+). It trades immediate cross-document atomicity for recovery with the existing message identity. [MongoDB atomicity](https://www.mongodb.com/docs/manual/core/write-operations-atomicity/) · [MongoDB transaction production considerations](https://www.mongodb.com/docs/manual/core/transactions-production-consideration/)

## Exact changes

| File | Change |
| --- | --- |
| `backend/src/services/chatSend.service.js:9,54` | New shared persistence and authorization path, conditional summary update, and room broadcast helper. |
| `backend/src/controllers/chat.controller.js:766` | REST adapter delegates send work and preserves the new-message 201 and duplicate 200 payloads. |
| `backend/src/controllers/socketManager.js:420` | Socket adapter delegates send work and preserves its ack shapes, room/push delivery and unread notification. Changes are confined to an import and the chat send handler. |
| `backend/src/models/message.model.js:28` | Adds the optional dispatch claim flag. |
| `backend/tests/chat.recovery.test.js:840` | Adds cross-transport repair, concurrent retry, clear cutoff and ordering regressions. |
| `backend/tests/helpers/chatSendPersistence.js:1` | Adds isolated in-memory summary and dispatch fixtures. |
| `backend/tests/consent.matching.requests.test.js:400` | Extends mocks to support the new writes. |
| `backend/tests/matching.dedup.test.js:255` | Extends mocks for atomic writes and resolves stored populated sender IDs correctly. |
| `backend/tests/socket.security.test.js:116` | Adds and restores isolated model stubs for the shared send path. |

Before, retry could return success with a stale summary, and an older write could replace the latest preview. After, the same retry repairs an incomplete summary and concurrent older writes cannot replace a newer one. The frontend and conversation schema were unchanged. Read receipts, deletion, clearing and Part 1A direct-call handling continue through their existing paths.

## Validation

Commands ran from `backend/` with Node 22.17.1, test mode, mocked repositories or in-memory fixtures, and ephemeral loopback listeners. Redis was disabled and Firebase environment overrides were blanked.

```powershell
$env:NODE_ENV='test'
$env:MONGO_URI='mongodb://127.0.0.1:1/engaze_test'
$env:REDIS_ENABLED='false'
$env:FIREBASE_SERVICE_ACCOUNT_KEY=' '
$env:FIREBASE_CREDENTIALS_PATH=' '
$env:GOOGLE_APPLICATION_CREDENTIALS=' '

# Before edits. 92 passed, 0 failed.
node --test tests/chat.recovery.test.js tests/chat.unread.test.js tests/chat.deletion.test.js tests/socket.security.test.js tests/consent.matching.requests.test.js tests/direct.video.calling.test.js tests/call.history.test.js

# Final. 131 passed, 0 failed, 0 skipped.
node --test tests/chat.recovery.test.js tests/chat.unread.test.js tests/chat.deletion.test.js tests/socket.security.test.js tests/consent.matching.requests.test.js tests/direct.video.calling.test.js tests/call.history.test.js tests/matching.dedup.test.js tests/rate.limiting.redis.test.js
```

The expanded first run found two failures caused by a dedup fixture comparing a populated sender object directly to an ID. After correcting the fixture, the final run passed. Coverage included success via both transports, authorization and blocked/unmatched send restrictions, unread and read receipts, deletion and clearing, the injected second-write failure, matching-scoped deduplication, and Part 1A direct calls. A separate `node --input-type=module` collection-boundary check verified Mongoose's generated ObjectId/date filter and update values, the dispatch claim update and DTO field exclusion. Syntax and `git diff --check` passed. Git printed line-ending conversion warnings.

## Risks and limitations

- No isolated MongoDB service was available. The tests exercise transport behavior and the Mongoose boundary, and the in-memory fixture models update semantics. An isolated MongoDB run is still needed to validate server-side pipeline execution and the actual partial unique index.
- If a client never retries after a partial write, the stale summary can persist until another eligible send advances it. A send without a key cannot be retried idempotently. This change adds no background reconciler.
- A crash after claiming dispatch and before emitting can lose the live event or push. Durable message history remains available for catch-up. The claim prevents repeat attempts from emitting duplicates and does not provide an outbox.
- Existing match/block and send operations remain separate database operations. This work does not serialize an entire chat command against a simultaneous moderation or clearing action. Additional database writes for new sends should be included when measuring send latency on a staging deployment.

## Git diff and safe rollback

The backend and frontend worktrees were clean at entry. Backend baseline was `0e89a4b`, which includes Part 1A. The tracked backend diff is 7 files, 220 insertions and 331 deletions. Two new backend files add 151 lines. The frontend diff is empty. This report is outside the nested checkouts. No dependencies were added, and no commit, push or deployment was performed.

Review the current diff before rollback. If the listed files still contain only this task's changes, restore them to the recorded Part 1A baseline and remove the two new files. If later edits overlap, reverse only the Part 1B hunks instead. Keep any newer work and the Part 1A report and runbook in place.

```powershell
git -C backend restore --source=0e89a4b --worktree -- src/controllers/chat.controller.js src/controllers/socketManager.js src/models/message.model.js tests/chat.recovery.test.js tests/consent.matching.requests.test.js tests/matching.dedup.test.js tests/socket.security.test.js
Remove-Item -LiteralPath backend/src/services/chatSend.service.js,backend/tests/helpers/chatSendPersistence.js
```

The previous version ignores the optional send flag. Rollback does not require changing stored messages or indexes. Preserve the single-API-replica limit documented in Part 1A.
