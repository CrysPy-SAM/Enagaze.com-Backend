# Engaze.date Part 1D · JWT expiration configuration

1 December 2026 · ARCH-009

## Verified root cause

The ESM dependency `backend/src/config/jwt.js` used to evaluate `JWT_EXPIRES_IN` during import. The app calls `dotenv.config()` later in the body of `backend/src/app.js:73`, so an expiry read from that file arrived after the constant had captured its seven-day fallback. The injected value was available during import. `backend/src/controllers/user.controller.js:18–23` used that constant for signing. REST verification and Socket.IO verification use the shared secret and the token's embedded claims.

Before editing, isolated subprocesses imported the JWT module, loaded a temporary dotenv file, signed a synthetic JWT and printed only the configured lifetime and difference between its claims.

| Source | Configured value | Observed `exp - iat` |
| --- | --- | ---: |
| Temporary dotenv file only | `2h` | 604,800 seconds |
| Process-injected with the same file present | `2h` | 7,200 seconds |

## Changes and behavior

The signing helper now calls `getJwtExpirySeconds()`. The existing startup validation calls the same getter after env loading. An unset or whitespace-only value defaults to seven days. Explicit settings accept whole-number durations from 1 second to 30 days with units `s`, `m`, `h`, `d` and `w`. Unit matching is case-insensitive. Invalid or out-of-range explicit settings fail startup with a diagnostic that omits the configured value. This batch sets the 30-day ceiling as a policy choice. Numeric seconds avoid the library's unitless-string interpretation in milliseconds. Injected configuration retains dotenv's precedence when both sources define the setting. [jsonwebtoken signing options](https://github.com/auth0/node-jsonwebtoken#jwtsignpayload-secretorprivatekey-options-callback) · [dotenv and ESM imports](https://github.com/motdotla/dotenv#how-do-i-use-dotenv-with-import)

The startup sequence, secret logic, token claims and response shapes remain the same. Existing JWTs still verify according to their embedded expiry. Authentication and app startup need no dependency changes.

| File | Change |
| --- | --- |
| `backend/src/config/jwt.js:43–59,102–108` | Adds late resolution and validation, replaces the import-time expiry export. |
| `backend/src/controllers/user.controller.js:10,18–23` | Uses validated numeric expiry in the shared issuance helper. |
| `backend/.env.example:21`, `backend/.env.docker.example:27` | Document the default and accepted range. |
| `backend/RENDER_DEPLOYMENT_RUNBOOK.md:101` | Documents optional expiry and startup failure for invalid values. |
| `backend/tests/jwt.expiry.config.test.js:62` | Tests the actual app's bootstrap with isolated subprocesses and redirected dotenv fixtures. |
| `backend/tests/jwt.batch1.security.test.js:103,198` | Asserts configured lifetime for registration, login and mocked Google signup/sign-in. |
| `backend/tests/security.test.js:9,153` | Adapts the existing signing and verification test to the getter. |

## Validation

All commands ran from `backend/` with Node 22.17.1. The environment targeted loopback only, storage and model calls used isolated fixtures, and Google token verification was mocked. The expiry subprocesses substituted temporary files for the regular dotenv path. No live Google, production database or production storage operations were used.

```powershell
$env:NODE_ENV='test'
$env:MONGO_URI='mongodb://127.0.0.1:1/engaze_test'
$env:REDIS_ENABLED='false'
$env:BULLMQ_ENABLED='false'
$env:STORAGE_PROVIDER='mock'
$env:FIREBASE_SERVICE_ACCOUNT_KEY=' '
$env:FIREBASE_CREDENTIALS_PATH=' '
$env:GOOGLE_APPLICATION_CREDENTIALS=' '

# Baseline with the additional database-dependent username suite.
node --test tests/jwt.batch1.security.test.js tests/security.test.js tests/socket.security.test.js tests/username.management.test.js tests/health.startup.test.js

# Final regression.
$env:JWT_EXPIRES_IN='7d'
node --test tests/jwt.expiry.config.test.js tests/jwt.batch1.security.test.js tests/security.test.js tests/socket.security.test.js tests/health.startup.test.js tests/direct.video.calling.test.js tests/call.history.test.js tests/chat.recovery.test.js tests/chat.unread.test.js tests/chat.deletion.test.js tests/photo.upload.test.js tests/s3.storage.test.js tests/bullmq.queue.worker.test.js
```

- Baseline returned **94 passed, 0 assertion failures and 26 cancelled**. The username suite requires a MongoDB instance in its setup. The loopback placeholder had no server.
- The first expanded run found one stale test import of the removed expiry constant. After updating that test, the final run returned **265 passed, 0 failed, 0 cancelled, 0 skipped**.
- The final run covered default and configured lifetime, file/injected precedence, invalid startup configuration, JWT `iat` and `exp`, registration, local and mocked Google sign-in, existing bearer and Socket.IO authentication, and the earlier call, chat and storage fixes.
- Syntax and `git diff --check` passed. Git printed worktree line-ending warnings.

## Other environment readers and remaining risks

The source scan found no other confirmed equivalent snapshot in the inspected runtime configuration. CORS computes environment-derived origins inside its callback (`backend/src/config/cors.js:29–60`). Redis, Mongo pool, and WebRTC configuration use call-time inputs. The storage selector caches its adapter after first access (`backend/src/services/storage.service.js:583–601`), so a new import-time caller could create a similar dependency. The worker's default dotenv lookup is working-directory-relative (`backend/src/workers/index.js:32`), while the API resolves a path relative to its module. Neither path was changed. The application still evaluates ESM dependencies before loading dotenv, so future top-level environment snapshots need the same review.

Previously accepted formats outside the new documented unit/range policy must be converted before startup. A production configuration was not inspected. The mocked Google test verifies issuance and response behavior after identity verification, while live Google validation and the Mongo-backed username suite remain unverified in this environment.

## Git diff and rollback

The backend was clean at `3c0f24c`, which includes Parts 1A, 1B and 1C. Part 1D changes seven tracked files (66 insertions, 8 deletions) and adds one 91-line test file. The frontend checkout remained clean. This report is outside both checkouts. No commit, push, deployment or production change was made.

Review the diff first. If only this batch's edits are present in the listed files, restore those paths from `3c0f24c` and remove the new test. Reverse only Part 1D hunks if later edits overlap. No data rollback or secret rotation is required.

```powershell
git -C backend restore --source=3c0f24c --worktree -- .env.example .env.docker.example RENDER_DEPLOYMENT_RUNBOOK.md src/config/jwt.js src/controllers/user.controller.js tests/jwt.batch1.security.test.js tests/security.test.js
Remove-Item -LiteralPath backend/tests/jwt.expiry.config.test.js
```
