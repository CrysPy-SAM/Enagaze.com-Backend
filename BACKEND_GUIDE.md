# Engaze backend

The backend is a Node.js ES module application. [src/app.js](src/app.js) creates an Express 4 app and Socket.IO 4 server on one port. Mongoose 9 connects to MongoDB. Redis integrations and the BullMQ media cleanup worker are optional.

## Run locally

From this repository, use Node.js 22.x and a development instance of MongoDB.

```powershell
npm ci
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

Edit `.env` before running `npm run dev`. Set `NODE_ENV=development`, `PORT=8000`, `MONGO_URI=mongodb://127.0.0.1:27017/engaze_dev`, a private `JWT_SECRET` and `CLIENT_URL=http://localhost:3000`. The [example](.env.example) covers baseline settings. Use `npm start` to run without nodemon.

From a second terminal run `Invoke-RestMethod http://localhost:8000/readyz`. Expect HTTP 200 and `ready: true`. If the server never binds, check MongoDB connectivity, configuration validation and port availability.

## Request lifecycle

1. [app.js](src/app.js) loads configuration, sets up CORS and parses JSON and URL-encoded bodies up to 40 KB. It trusts one proxy hop. Check this against the deployment topology.
2. Health routes precede the general API limiter. Application routes use [rate limit middleware](src/middlewares/rateLimiter.middleware.js) and additional route-specific limits.
3. [Authentication middleware](src/middlewares/auth.middleware.js) reads `Authorization: Bearer <token>`, verifies the JWT and checks account and revocation state. Socket clients supply `auth.token` at connection. Logout and session revocation matter even before token expiry.
4. [Routes](src/routes) select guards and controllers. [Controllers](src/controllers) translate HTTP or socket input into [service](src/services) operations. [Models](src/models) define persistence and indexes. [Profile serialization](src/serializers/profile.serializer.js) shapes profile responses.
5. The server starts photo cleanup and Mini Date reminder timers outside tests. On SIGINT or SIGTERM it enters drain mode, broadcasts `server_restarting`, drains direct calls and closes connections. The default shutdown budget is 10 seconds, adjustable with `SHUTDOWN_TIMEOUT_MS`.

### Access rules

- Login, registration and Google login are public. Username availability accepts optional authentication. User search requires completed username setup.
- [Eligibility](src/services/eligibility.service.js) checks a trimmed name of at least two characters, a valid self-declared DOB with age 18–120, supported gender, at least one nonempty photo string and a nonempty bio. An explicitly false saved completion flag can also block access.
- Discovery preferences are registered before the discovery eligibility guard. Conversations and call history use both authentication and eligibility middleware. Check the route file before assuming a whole group uses identical guards.
- Moderation accepts authorized moderator/admin accounts or a configured operational secret. Keep `MODERATOR_API_KEY` on the server.

## REST map

Prefix the paths below with `/api/v1`. Each suffix is relative to its group. Parameters starting with `:` represent actual IDs or values. The route files define the complete guard order.

| Group | Operations |
| --- | --- |
| [users](src/routes/users.routes.js) | POST `/register`, `/login`, `/google-login`, `/logout`, `/setup-username`. GET `/check-username`, `/username-eligibility`, `/search`, `/profile/public/:userId`. PUT `/username`. GET/PUT `/profile/me`, `/privacy`. POST/DELETE `/device-token`. |
| users/profile/photo | POST `/upload-url`, `/confirm`. DELETE `/:photoIndex`. Development mock uses PUT `/upload-payload/*` and GET `/media/*`. |
| [discovery](src/routes/discovery.routes.js) | GET/PUT `/preferences`. GET `/`, `/likes-you`. POST `/swipe`, `/reset`. |
| [matches](src/routes/matches.routes.js) | GET `/`, `/likes-you`, `/requests/incoming`, `/requests/outgoing`. POST `/requests`, `/requests/:requestId/accept`, `/requests/:requestId/decline`, `/:matchId/unmatch`. |
| [conversations](src/routes/chat.routes.js) | GET `/`, `/unread-count`, `/match/:matchId`. For a thread, append `/:conversationId` and use the next row. |
| conversations/:conversationId | GET/POST `/messages`. PUT `/read`. GET/POST/PATCH `/mini-date`. DELETE `/messages/:messageId/me` or `/messages/:messageId/everyone`. POST `/clear`, `/delete`. |
| [calls](src/routes/call.routes.js) | GET `/history`, `/missed-count`. POST `/mark-seen`. |
| [webrtc](src/routes/webrtc.routes.js) | GET `/ice-servers`, `/verify-access/:targetUserId`. POST `/verify-access`, `/diagnostics`. |
| [notifications](src/routes/notification.routes.js) | GET `/`, `/unread-count`. PATCH `/read-all`, `/read-type/:type`, `/:id/read`. |
| [safety](src/routes/safety.routes.js) | GET `/blocked`. POST `/block`, `/unblock`, `/report`, `/unmatch`. |
| [moderation](src/routes/moderation.routes.js) | GET `/reports`, `/reports/:reportId`. PATCH `/reports/:reportId`. POST `/users/:userId/ban`, `/users/:userId/suspend`, `/users/:userId/reinstate`. |
| app-version | GET the Android release manifest at `/api/v1/app-version`. |

## Data consistency

- **Matching.** Swipe and MatchRequest capture separate user actions. [Matching service](src/services/matching.service.js) resolves the canonical user pair. [Match](src/models/match.model.js) has a unique pair constraint and active/unmatched states. [Conversation](src/models/conversation.model.js) has a unique match reference. Check both indexes when diagnosing duplicate threads.
- **Chat.** REST and sockets use [chatSend.service.js](src/services/chatSend.service.js). A partial unique index on [Message](src/models/message.model.js) covers conversation, sender and `clientTempId`. Reuse the same ID on a retry. The service can retrieve the existing message after a duplicate write. Check [unread calculations](src/services/chatUnread.service.js) when changing visibility, deletion or read behavior.
- **Calls.** Call history and MiniDate records survive the request that created them. The in-process session maps and lobby track live participants. A history record alone cannot restore a peer connection after restart.
- **Safety and delivery.** Block and Report support separate relationship and moderation actions. Notification records power the inbox. DeviceToken records support delivery through [FCM](src/services/fcm.service.js). Check both stored state and delivery when debugging missing alerts.

## Socket.IO event guide

Start in [socketManager.js](src/controllers/socketManager.js) for authentication, user/session rooms, presence, chat, Mini Dates and direct calls. [randomCallManager.js](src/controllers/randomCallManager.js) owns random sessions. These are selected events in typical execution order.

| Flow | Client sends | Client receives |
| --- | --- | --- |
| Presence and chat | `presence:get`, `chat:join`, `chat:send`, `chat:read`, `chat:typing` | `presence:update`, `chat:joined`, `chat:new-message`, `chat:unread-count`, `chat:error` |
| Chat cleanup | `chat:delete-message`, `chat:clear`, `chat:delete-conversation` | `chat:message-deleted`, `chat:cleared`, `chat:deleted` |
| Direct calls | `call:initiate`, `call:check-ringing`, `call:accept`, `call:join`, `call:signal`, `call:decline`, `call:end` | `call:incoming`, `call:accepted`, `call:signal`, `call:busy`, `call:no-answer`, `call:ringing-ended` |
| Mini Date | `mini-date:join`, `mini-date:leave`, `mini-date:media-ready`, `mini-date:continue` | `mini-date:updated`, `mini-date:clock`, `mini-date:extended` |
| Random video | `random:join-queue`, `random:consent`, `random:media-ready`, `random:signal`, `random:next`, `random:end-call`, `random:leave-queue` | `random:matched`, `random:both-consented`, `random:media-start`, `random:signal`, `random:call-ended` |

For example, join with `{ conversationId }` and send with `{ conversationId, content, clientTempId }`. Distinguish the sender acknowledgement from the broadcast to listeners. For calls, correlate signaling with `callId`. A successful signaling exchange still requires the peers to establish a media path.

## Configuration and operations

| Area | Configuration and behavior |
| --- | --- |
| [JWT](src/config/jwt.js) and [CORS](src/config/cors.js) | Production rejects missing or known placeholder secrets and values shorter than 32 characters. `JWT_EXPIRES_IN` defaults to seven days. `ALLOWED_ORIGINS` accepts comma-separated origins. Set `GOOGLE_CLIENT_ID` for Google login. |
| [Storage](src/services/storage.service.js) | Set `STORAGE_PROVIDER` to `s3` or `r2`. Configure bucket, access key, secret, public base URL, region and endpoint as applicable. See [photo setup](docs/PHOTO_STORAGE_SETUP.md). Invalid explicit provider settings or missing production storage make uploads unavailable. Development mock objects live in memory. |
| [WebRTC](src/config/webrtc.js) | Configure `STUN_SERVER_URLS` and `TURN_SERVER_URLS`. TURN can use `TURN_SECRET` with `TURN_CREDENTIAL_TTL` or a static username and credential. Test relay connectivity across networks. |
| [Redis](src/config/redis.js) | Use `REDIS_ENABLED=true` and `REDIS_URL`. Enable `SOCKET_IO_REDIS_ADAPTER_ENABLED`, `PRESENCE_REDIS_ENABLED` and `RATE_LIMIT_REDIS_ENABLED` independently. `MATCHMAKING_REDIS_ENABLED` also requires presence and the adapter. |
| [Worker](src/workers/index.js) | With Redis and `BULLMQ_ENABLED=true`, run `npm run worker` in a separate process. Check `GET /api/v1/health/worker` for cleanup worker availability. |
| Mobile integrations | Review [Firebase setup in code](src/services/fcm.service.js) for credential sources and [appVersion.service.js](src/services/appVersion.service.js) for `APP_LATEST_VERSION`, `APP_MIN_VERSION`, version codes, download URL and update policy. |

**Health checks.** Use `GET /health` for process liveness and `GET /readyz` or `GET /api/v1/health` for readiness. Readiness considers MongoDB, required Redis services and shutdown state. It returns 503 when unavailable. Queue status can be reported separately from the readiness decision.

**Scaling.** Direct calls use a Redis lease and Socket.IO adapter routing across replicas. Use a single API process without the adapter. Random matchmaking and presence have separate Redis flags. See the [deployment runbook](RENDER_DEPLOYMENT_RUNBOOK.md).

## Verification and maintenance

Use an isolated test configuration. From the backend folder run the following as needed.

```powershell
npm test
node --test tests/matching.dedup.test.js tests/chat.deletion.test.js
node --test tests/random.consent.test.js tests/call.history.test.js tests/miniDate.integration.test.js
```

For real Redis coverage, review [the integration test](tests/bullmq.real.redis.integration.test.js) and [test Compose file](docker-compose.test-redis.yml) before running `npm run test:redis-integration`. For deployment see [Docker](DOCKER.md) and [Render](RENDER_DEPLOYMENT_RUNBOOK.md). The seed, username backfill, index migration and cleanup scripts can change stored data. Review their target database and options separately from normal startup.
