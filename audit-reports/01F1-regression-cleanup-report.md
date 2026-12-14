# Engaze.date Part 1F.1 · Backend regression cleanup

1 December 2026

## Root causes and exact changes

| File | Root cause and change |
| --- | --- |
| `backend/tests/eligibility.test.js:15,391` | The suite imported the removed Part 1D expiry constant. Its signed request fixture now uses `getJwtExpirySeconds()`. Existing eligibility and authorization assertions remain. |
| `backend/tests/moderation.auth.test.js:13–16,229` | The token helper now uses the validated getter. The added regression signs a moderator token, verifies its signature and expiry claims in the fixture, and requires the HTTP route to reject it with an expired-session 401. Existing malformed-token, role and moderator-credential assertions still run. |
| `backend/tests/safety.test.js:32–35` | The same obsolete import prevented suite evaluation. The signed fixtures now use the validated getter and the existing safety assertions still run. |
| `backend/tests/moderation.enforcement.test.js:15,680` | The invalid-image test expected immediate S3 deletion. Part 1C rejects confirmation immediately and records a cleanup intent for a later sweep. The replacement test exercises the real confirmation and sweep code against mocked database queries and a mock storage adapter. |

The image test still requires rejection with HTTP status 400 and now proves no profile confirmation write occurs. It verifies the owner- and key-scoped MongoDB write and exact due timestamp, checks that an early sweep makes no delete attempt, and checks that an active encoded photo reference protects the bytes when the intent is due. After removing the reference, the test injects one failed deletion and checks that the intent is retained and deferred. A later sweep must delete the object, clear the intent, and leave duplicate sweeps idle.

The four original failures came from stale test imports and stale timing assumptions. The first revised full run found one fixture mismatch because Mongoose supplies a cast embedded document to the collection boundary. The fixture now records its persisted fields as a plain object, matching the MongoDB-facing behavior. No production-code defect was established by these failures. Only the four test files changed. Part 1A through Part 1F behavior and source were preserved.

## Validation

| Check | Result |
| --- | --- |
| Complete available backend suite | **715 passed**, 0 failed, 0 cancelled, 0 skipped |
| Complete frontend Jest suite | **20 suites and 168 tests passed** |
| Frontend production build | **Passed** and emitted `index.html` in a temporary output directory. Browserslist reported stale data. |
| Git diff checks | **Passed** in both checkouts. Git printed worktree line-ending warnings. |

Backend ran with mock storage, a loopback-only MongoDB placeholder, no live Redis or BullMQ integration, and no configured Firebase credentials. No production resources were contacted.

```powershell
# Run from backend/.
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

# Run from frontend/.
$env:CI='true'
node node_modules/react-scripts/bin/react-scripts.js test --watch=false --runInBand
$env:BUILD_PATH=Join-Path $env:TEMP ('engaze-part1f1-build-' + [guid]::NewGuid().ToString('N'))
npm run build
git diff --check
```

## Excluded integrations and limitations

- `backend/tests/username.management.test.js` needs an isolated running MongoDB instance.
- `backend/tests/bullmq.real.redis.integration.test.js` is an opt-in integration suite and needs an isolated Redis instance.
- Docker CLI was present, but the Windows Docker Engine pipe was unavailable. Neither `mongod` nor `redis-server` was available on PATH. Loopback connection checks on MongoDB port 27017 and Redis ports 6379 and 6382 were refused. Neither external-service suite was run. The cleanup assertions verify the application path and mocked database operations and do not establish live MongoDB, Redis or S3 behavior.

## Diff and rollback

The backend baseline is `ecf3659`. The backend diff contains four test files, 105 insertions and 13 deletions. The frontend worktree was clean. This report lives outside both checkouts. No dependencies were added, and no commit, push or deployment was performed.

If the four files still contain only Part 1F.1 edits, restore them to the baseline below. If later edits overlap, reverse only the Part 1F.1 hunks. This restores the stale test expectations and preserves Part 1A through Part 1F. No database rollback is involved.

```powershell
git -C backend restore --source=ecf3659 --worktree -- tests/eligibility.test.js tests/moderation.auth.test.js tests/safety.test.js tests/moderation.enforcement.test.js
```
