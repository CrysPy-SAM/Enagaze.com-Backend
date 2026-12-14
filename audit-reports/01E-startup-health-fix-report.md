# Engaze.date Part 1E · Startup, migrations and health

1 December 2026 · ARCH-006 and ARCH-007

## Verified root causes

- **ARCH-006.** API startup launched an unawaited username backfill before opening the listener. Every non-test process could repeat the scan. The backfill loaded all matching records, then updated by ID alone. A concurrent rename or cooldown update could be overwritten by fields computed from an older snapshot. The migration module also loaded dotenv when imported.
- **ARCH-007.** Readiness required every enabled dependency, including the BullMQ producer, despite the durable MongoDB cleanup sweep in Part 1C. Dev Compose used a process liveness URL as its container health check. The Render runbook listed liveness and readiness as interchangeable paths. Producer connectivity was visible but provided no evidence of worker connections. With no required shared consumer, the base Redis client's initial connection was still awaited.

## Changes and trade-offs

The username backfill remains available as `npm run migrate:usernames`. It runs outside API startup, queries lean records in bounded ID-ordered pages, and updates only when the source username and affected legacy fields still match the snapshot. The CLI loads dotenv only on direct execution. The legacy normalization rules and collision fallback remain. A second collision leaves the record unchanged and generates a warning. Restarting scans the remaining eligible records from the beginning, and already completed records are skipped. Concurrent manual invocations may repeat reads, but conditional writes prevent either runner from replacing committed values. The runbook calls for one operator-run migration. This avoids adding a distributed lock to a single-replica API. Existing exact-username login and hydration defaults remain available during rollout. [MongoDB single-document atomicity](https://www.mongodb.com/docs/manual/core/write-operations-atomicity/)

The API still establishes MongoDB before listening. Configured Redis presence, matchmaking and distributed rate limiting require the shared Redis client, and the Socket.IO adapter requires its own pub/sub connections. These features can affect shared state or enforcement and remain traffic dependencies when enabled. Base Redis without a shared consumer connects asynchronously. BullMQ initializes after listening, retries normal network outages and keeps bounded per-command failure behavior. The database-backed photo sweep remains available if the queue path is degraded. Disabled or disconnected optional components do not take the API out of rotation. [Redis Pub/Sub semantics](https://redis.io/docs/latest/develop/pubsub/) · [BullMQ queues](https://docs.bullmq.io/guide/queues)

The worker probe queries BullMQ for visible worker connections with a bounded response time. It distinguishes an empty worker list from an unsupported or failed lookup. Connected workers can still be stalled or unable to process a particular job. Worker logs and successful job progress remain the operational signals for consumption. The probe stays outside the traffic gate. [Express health checks and shutdown](https://expressjs.com/en/advanced/healthcheck-graceful-shutdown.html) · [Render health checks](https://render.com/docs/health-checks)

## Health endpoint matrix

| Condition | Liveness `/`, `/health`, `/livez`, `/api/v1/health/live` | Readiness `/readyz` and existing readiness aliases | `/api/v1/health/worker` |
| --- | --- | --- | --- |
| Startup before MongoDB connects | Listener closed | Listener closed | Listener closed |
| MongoDB and required features ready | 200 | 200 | 200 if disabled or a worker connection is visible. Otherwise 503. |
| MongoDB loses connectivity after startup | 200 while listening | 503 until Mongoose reconnects | Independent queue signal |
| Enabled required Redis feature loses connectivity | 200 | 503 until it recovers | Independent queue signal |
| Optional base Redis or BullMQ producer disconnected | 200 | 200 if required dependencies are ready. Existing status fields show disconnection. | 503 and worker unknown if the producer is disconnected |
| Producer connected, worker absent or observation fails | 200 | 200 if required dependencies are ready | 503 with `absent` or `unknown` |
| Graceful shutdown | 200 while listener is reachable | 503 before listener closes | Independent until listener closes |

Readiness aliases retained are `/api/v1/health`, `/api/v1/health/ready` and `/api/v1/health/readyz`. The `bullmq` field continues to represent producer connectivity. The separate worker diagnostic is observational and is not configured as a Docker or Render traffic probe.

## Deployment and migration order

1. Validate legacy compatibility and migration behavior on an isolated representative MongoDB environment, including the unique sparse `normalizedUsername` index. Review collision warnings against the intended username policy.
2. In an authorized rollout, back up the target database and run `npm run migrate:usernames` from the backend with the intended URI, as one operator-run job. Check the exit status and review unresolved collisions. Rerun after interruption. The application does not run this command at startup.
3. Roll out the API and use `/readyz` as the Render web service health path or `/api/v1/health` as its compatible alias. Dev Compose now probes `/readyz` and permits the API to start while optional Redis starts. The worker still depends on healthy Redis and uses its existing process entry point.
4. With BullMQ enabled, check the producer field, inspect the worker diagnostic and confirm actual job progress separately.

No migration, dashboard change or deployment was executed during this task.

## Exact changes

| File | Change |
| --- | --- |
| `backend/src/app.js:137,199,339` | Removes startup migration, distinguishes optional Redis and queue status from traffic readiness, adds the worker probe. |
| `backend/scripts/backfillUsernames.js:15,51,72` | Adds paged selection, conditional raw-snapshot writes, bounded collision fallback and CLI-only env loading. |
| `backend/package.json:15` | Adds the explicit migration command. |
| `backend/src/services/redis.service.js:36,75` | Supports optional asynchronous connection while retaining the existing blocking path. |
| `backend/src/services/queue.service.js:99,155` | Tracks producer readiness, reports worker connection visibility and makes an offline producer fail enqueue promptly. |
| `backend/src/config/queue.js:57` | Keeps producer reconnect attempts at a capped interval while retaining command timeouts. |
| `backend/docker-compose.dev.yml:61–64` | Configures readiness healthcheck and permits API startup while optional Redis starts. |
| `backend/RENDER_DEPLOYMENT_RUNBOOK.md:91,225,251` | Documents migration order, Render readiness path and worker observability. |
| `backend/tests/username.backfill.test.js` | New tests for interruption, rerun, concurrent runners, concurrent rename and legacy defaults. |
| `backend/tests/health.startup.test.js`, `backend/tests/redis.foundation.test.js`, `backend/tests/socket.redis.adapter.test.js`, `backend/tests/bullmq.queue.worker.test.js` | Covers readiness transitions, optional and mandatory Redis behavior, producer/worker distinction and recovery. |

## Validation

Node 22.17.1. Tests used mocked database and service boundaries, loopback HTTP or Socket.IO, and temporary fixtures. The existing startup tests cover a successful listen after MongoDB connects, classified startup errors and graceful shutdown. No live Redis or MongoDB service was available. Docker Compose configuration parsed successfully. Docker Engine was unavailable, so Compose containers were not started.

```powershell
# Run from backend/.
$env:NODE_ENV='test'
$env:JWT_EXPIRES_IN='7d'
$env:MONGO_URI='mongodb://127.0.0.1:1/engaze_test'
$env:REDIS_ENABLED='false'
$env:BULLMQ_ENABLED='false'
$env:STORAGE_PROVIDER='mock'
$env:FIREBASE_SERVICE_ACCOUNT_KEY=' '
$env:FIREBASE_CREDENTIALS_PATH=' '
$env:GOOGLE_APPLICATION_CREDENTIALS=' '

# Baseline. 190 passed.
node --test tests/health.startup.test.js tests/database.pool.test.js tests/redis.foundation.test.js tests/socket.redis.adapter.test.js tests/presence.redis.test.js tests/random.matchmaking.redis.test.js tests/rate.limiting.redis.test.js tests/bullmq.queue.worker.test.js

# Final. 328 passed, zero failed, cancelled or skipped.
node --test tests/health.startup.test.js tests/database.pool.test.js tests/redis.foundation.test.js tests/socket.redis.adapter.test.js tests/presence.redis.test.js tests/random.matchmaking.redis.test.js tests/rate.limiting.redis.test.js tests/bullmq.queue.worker.test.js tests/username.backfill.test.js tests/direct.video.calling.test.js tests/chat.recovery.test.js tests/photo.upload.test.js tests/s3.storage.test.js tests/jwt.expiry.config.test.js tests/jwt.batch1.security.test.js

docker compose --env-file .env.example -f docker-compose.dev.yml config --quiet
```

An intermediate run exposed an unnecessary coupling between the adapter's dedicated connections and the base Redis client's status. The final check uses the adapter's own connection state and passed its disconnect/recovery regression. `git diff --check` passed with worktree line-ending warnings.

## Remaining limitations

- Mongoose readiness reflects observed driver state. A network break can precede the driver's transition. The tests simulated driver states and Redis reconnect behavior. Live failover, MongoDB query plans and concurrent writes on the target topology still need isolated integration verification.
- A collided or concurrently changed legacy row may need a later rerun. The CLI does not rename the displayed username or run continuously. Login still has the existing exact-username fallback, with its existing limitations for a missing normalization and different input casing.
- Redis providers that restrict connection introspection can leave worker status unknown. Visible connections do not establish job progress. Local mocks cannot certify provider support or prove Redis recovery on a real network.
- Render's actual dashboard setting was not inspected or changed. Use the runbook during an authorized rollout.

## Git diff and safe rollback

Backend HEAD `3c0f24c` already contains Parts 1A–1C. Part 1D was present in the worktree and was preserved, including its JWT row in the shared runbook. Excluding the shared runbook, Part 1E changes 11 tracked files (200 insertions and 125 deletions) and adds one 99-line test file. The runbook has Part 1E migration and health documentation alongside the existing Part 1D edit. The report is outside the backend checkout. No dependency, commit, push or deployment was made.

Review the current diff first. If the following paths still contain only Part 1E edits, restore them to the recorded baseline and remove the new test. In the shared runbook, reverse only the Part 1E migration section and health/worker edits. Keep the Part 1D JWT row and all earlier sections. Reverse individual hunks if later work overlaps.

```powershell
git -C backend restore --source=3c0f24c --worktree -- docker-compose.dev.yml package.json scripts/backfillUsernames.js src/app.js src/config/queue.js src/services/queue.service.js src/services/redis.service.js tests/bullmq.queue.worker.test.js tests/health.startup.test.js tests/redis.foundation.test.js tests/socket.redis.adapter.test.js
Remove-Item -LiteralPath backend/tests/username.backfill.test.js
```

A code rollback would restore automatic startup backfill and the previous readiness criteria. If the explicit migration has already been executed in a later rollout, preserve its normalized username values. The application can continue to read those records. Do not restore old database contents as part of this code rollback.
