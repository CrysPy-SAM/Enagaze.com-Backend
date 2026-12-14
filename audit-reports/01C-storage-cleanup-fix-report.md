# Engaze.date Part 1C · Photo cleanup

1 December 2026 · ARCH-005

## Verified root causes

- Upload authorization generates a user-scoped object key and a signed token. The client uploads directly with a SigV4 PUT or uses the development payload endpoint. Confirmation checks provider metadata and can inspect or sanitize bytes before storing the photo URL. Private delivery URLs contain an encoded key, while public/CDN links and the legacy private route can contain plain slashes. The original deletion and replacement paths searched for the literal substring `/profile-photos/` before decoding, so the current private form bypassed cleanup. The earlier legacy test exercised the unencoded route.
- The original profile update persisted before BullMQ dispatch or inline deletion. A process interruption, queue failure followed by S3 failure, or an exhausted job could leave no recoverable record in MongoDB. The S3 adapter reports some failures as `false`, which the worker did not check.
- The original worker performed only a conditional prefix check and did not query current photo references. Replacement and deletion saved edits derived from a prior array snapshot without a photo-specific compare condition. A confirmation error also attempted immediate deletion of the new object even when a MongoDB commit could have succeeded with a lost acknowledgment.
- The signer and queue already support bounded presigned URLs, deterministic job IDs and retry configuration. Those APIs remain in use.

## Chosen solution and behavior

| Before | After |
| --- | --- |
| Encoded private links could lose their object key. | The parser reads the URL path, excludes query/fragment data, validates the managed key shape and handles public, CDN, path-style bucket and encoded or legacy private paths. Ownership is verified at retirement and deletion. |
| The profile edit and deletion request were separated by a process boundary. | The same MongoDB document update changes the photos and appends a cleanup intent. A compare condition rejects a stale photo snapshot instead of overwriting another successful change. |
| BullMQ or request-time deletion was the only cleanup attempt. | The MongoDB intent is authoritative. The existing queue can deliver a delayed job, and the API runs a bounded recurring sweep for due intents with or without Redis. A failed S3 result retains the intent. An object is removed from the intent list only after storage confirms deletion. |
| Stale jobs could delete a referenced photo. | Each attempt requires a valid owner and a due intent and checks current references on the MongoDB primary, including legacy aliases held by another profile. Confirmations cannot attach a retired key and must satisfy the token expiry on the database write. The general profile update can retain or reorder existing managed keys and must use upload confirmation to attach a new one. |

Logical profile removal remains immediate. Physical deletion waits at least five minutes, matching the lifetime of the app-issued upload authorization, and then depends on worker or sweep scheduling. This prevents normal upload confirmation from reattaching a retired key while deletion proceeds. AWS documents that a presigned URL can be reused until expiry. The worker also treats a missing object as a successful logical deletion via the existing adapter behavior. A repeated job after the Mongo intent is cleared skips the storage call. Overlapping worker/sweep attempts or acknowledgment failures can still make repeated DELETE requests. In a versioned bucket, ordinary deletion creates a delete marker and older versions are subject to the bucket's versioning and lifecycle policy. [AWS presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html) · [AWS DeleteObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_DeleteObject.html) · [BullMQ idempotent jobs](https://docs.bullmq.io/patterns/idempotent-jobs) · [BullMQ job IDs](https://docs.bullmq.io/guide/jobs/job-ids) · [BullMQ retries](https://docs.bullmq.io/guide/retrying-failing-jobs)

The additive per-user cleanup list and sparse due-date index avoid a new collection, multi-document transaction, separate service, and data backfill. BullMQ alone cannot close the MongoDB-to-Redis write gap. A dedicated outbox would make queue throughput, claiming and metrics easier to manage at higher volume, with a larger schema and execution change. The current sweep has bounded work per interval. Its conservative legacy reference lookup can defer a deletion that need not have been deferred. Cross-user legacy reference checks may scan the users collection.

## Exact changes

| File | Change |
| --- | --- |
| `backend/src/services/photoCleanup.service.js:11,26,76,98` | Canonical key parsing, ownership, atomic photo mutation preparation, durable cleanup, retry deferral and periodic sweep. |
| `backend/src/services/storage.service.js:560,649,803,842` | S3 delete timeout, optional delayed queue submission, persistence before dispatch, and safe handling of failed confirmation writes. Rejected objects get a separate best-effort durable intent. |
| `backend/src/models/user.model.js:104` | Adds internal cleanup intent records and a sparse due-date index. Serialization omits the records. |
| `backend/src/controllers/user.controller.js:365,560` | Applies the photo mutation fence to the generic profile edit and Google photo population paths. |
| `backend/src/controllers/photoUpload.controller.js:94` | Preserves the photo delete conflict status. |
| `backend/src/app.js:595,639` | Starts the sweep after listening and stops scheduling during shutdown. |
| `backend/src/workers/mediaCleanup.worker.js:4` | Uses the durable intent and live reference guard. |
| `backend/src/workers/index.js:181` | Connects the standalone worker to MongoDB and closes that connection on worker shutdown. |
| `backend/RENDER_DEPLOYMENT_RUNBOOK.md:128` | Describes the worker's MongoDB requirement, the API sweep, and safe transition from the legacy worker. |
| `backend/tests/s3.storage.test.js:131`, `backend/tests/bullmq.queue.worker.test.js:332` | Covers delayed cleanup, alias handling, atomic write conflicts, Redis failure, S3 retries and duplicate processing with isolated fixtures. |

## Validation

Commands ran from `backend/` with Node 22.17.1, mocked S3/Redis/database boundaries and loopback HTTP or Socket.IO. The storage suites used synthetic objects and mocked provider calls. No production configuration or objects were modified. No live Redis, MongoDB or AWS integration was run.

```powershell
$env:NODE_ENV='test'
$env:MONGO_URI='mongodb://127.0.0.1:1/engaze_test'
$env:REDIS_ENABLED='false'
$env:BULLMQ_ENABLED='false'
$env:STORAGE_PROVIDER='mock'
$env:FIREBASE_SERVICE_ACCOUNT_KEY=' '
$env:FIREBASE_CREDENTIALS_PATH=' '
$env:GOOGLE_APPLICATION_CREDENTIALS=' '

# Baseline. 141 passed, 0 failed.
node --test tests/photo.upload.test.js tests/s3.storage.test.js tests/bullmq.queue.worker.test.js tests/direct.video.calling.test.js tests/chat.recovery.test.js

# Final. 232 passed, 0 failed, 0 skipped.
node --test tests/photo.upload.test.js tests/s3.storage.test.js tests/bullmq.queue.worker.test.js tests/direct.video.calling.test.js tests/chat.recovery.test.js tests/health.startup.test.js tests/call.history.test.js tests/chat.unread.test.js tests/chat.deletion.test.js tests/matching.dedup.test.js tests/socket.security.test.js
```

An intermediate run found that a hydrated user fixture lacked required profile fields. The corrected fixture exercised the real Mongoose save boundary and inspected the combined photo update and cleanup append. The final suite verified normal uploads and removal, private and legacy alias recognition, owner mismatch, active references in another profile, concurrent replacement rejection, failed database updates, duplicate processing, Redis failure and retry after an S3 failure with no enqueue. The process-interruption case was simulated by persisting the mutation and invoking a later sweep without running dispatch. The final run included both prior remediation segments. Syntax and Git diff checks passed. Git printed worktree line-ending warnings.

## Crash windows and limitations

- **Committed profile removal.** There is no separate Mongo commit-to-enqueue gap for the intent. A crash after provider deletion and before Mongo acknowledgment leaves a retry that may repeat a DELETE.
- **Newly uploaded bytes.** If a client abandons an upload, the process dies before confirmation, or MongoDB is unavailable before rejected-upload intent can be written, there may be an object with no intent. An ambiguous confirmation error leaves the object available for retry because the profile may already reference it. A provider can also finish an upload request that began before URL expiry. No historical sweep, lifecycle rule or object migration was added. A future proposal would use isolated staging keys with a bounded lifecycle and a separate promotion step.
- **Operations.** Old queue jobs without an intent are skipped. Stop old workers before rolling out the guarded processor. A stopped API and stopped worker delay cleanup until one resumes. The worker needs access to the same MongoDB and storage namespace as the API. Out-of-band profile writers and bucket changes need coordination with pending intents. The exact MongoDB filter/index behavior and provider-specific retention still need a staging check with isolated resources.
- **Concurrency.** Supported photo writers use the same snapshot fence or attach only new keys through upload confirmation. Concurrent photo edits can return 409 and require a refresh. The guard conservatively retains records while any known reference remains.

## Git diff and rollback

Part 1A was already in backend HEAD `0e89a4b`. Part 1B was present as working-tree edits and was preserved. The Part 1C tracked backend diff comprises 10 files, 274 insertions and 242 deletions. The new cleanup service adds 128 lines. Frontend Git status remained clean. This report is outside the two checkouts. No dependencies, commits, deployment or destructive migration were made.

Before rollback, stop any cleanup worker so a legacy processor cannot consume pending jobs. Review only the Part 1C files in the table. If these files still contain only this task's changes, restore the tracked files to the recorded baseline and remove the new service. If later changes overlap, reverse only the Part 1C hunks. Keep the cleanup records in MongoDB for future replay and leave all Part 1A and Part 1B files and reports in place.

```powershell
git -C backend restore --source=0e89a4b --worktree -- RENDER_DEPLOYMENT_RUNBOOK.md src/app.js src/controllers/photoUpload.controller.js src/controllers/user.controller.js src/models/user.model.js src/services/storage.service.js src/workers/index.js src/workers/mediaCleanup.worker.js tests/bullmq.queue.worker.test.js tests/s3.storage.test.js
Remove-Item -LiteralPath backend/src/services/photoCleanup.service.js
```

That baseline already includes the Part 1A runbook changes. Keep old cleanup workers stopped until the guarded processor is restored. Rollback does not delete the added field or index or recover objects previously deleted.
